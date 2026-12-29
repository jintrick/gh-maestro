#!/usr/bin/env node
// assistant-watch.js — assistant向け、issueの進行状況を検知する読み取り専用ポーリング
//
// Usage: node assistant-watch.js --issue <N> [--workspace <path>] [--repo <owner/repo>]
//                                 [--wait <sec>] [--interval <sec>]
//
// 検知する5種のイベント（Issue #166, #187）:
//   worker_report — ワーカー→オーケストレーターへのIssueコメント報告（msg-send.jsマーカー）
//   hanseikai     — 【反省会】で始まるIssueコメント
//   review_done   — Review Managerの .running ロックファイルの消失
//   pr_merged     — 既知PRがマージ済みへ遷移
//   pr_created    — コーダーによる新規PRの作成を検出
//
// 副作用ゼロ（gh の参照系コマンドとローカルファイルの読み取りのみ）。
// scripts/poll-pr.js・scripts/msg-poll.js は呼び出さない・内部でも流用しない
// （前者はPR検出時にReview Managerを自動起動する副作用を持ち、後者はorchestrator専用の
// 単一起動規約・プロセスレジストリ登録を持つ。どちらも独立に叩くとオーケストレーター
// 本体の状態と衝突しうる）。gh呼び出しの一時的な失敗（ネットワーク断等）は、通知が
// 1サイクル遅れるだけで実害が無い「お知らせフィード」の性質上、gh-fallback.jsの
// GraphQLフォールバックは持たせない（そのサイクルをスキップし次サイクルで再試行する）。

'use strict';

const fs = require('fs');
const path = require('path');
const { atomicWriteJson } = require('./shared/atomic-write');
const { JsonFileError, readJsonFile } = require('./shared/json-file');
const { createWriteFailureMonitor } = require('./shared/write-failure-warning');
const { spawnSync } = require('./shared/child-process');
const { resolveWorkspace, parseFlags } = require('./shared/workspace');
const { listComments, parseCommentsResponse } = require('./shared/gh-comments');
const { resolveRepo, ghRepoView } = require('./shared/repo');
// parseMarker は副作用の無い純粋なパース関数（gh呼び出し・state永続化・
// プロセスレジストリ登録は一切含まない）なので、上記の「msg-poll.js を流用しない」制約とは
// 矛盾しない。DRYのため共有モジュールを再利用する。
const { parseMarker } = require('./shared/message-marker');
const { listRunningReviewManagers } = require('./shared/running-review-managers');
const { ARTIFACTS, recordPath } = require('./shared/record-paths');

const DEFAULT_INTERVAL_SEC = 20;
const DEFAULT_WAIT_SEC = 1200;
const GH_TIMEOUT_MS = 30000;
const ISSUE_RE = /^[1-9]\d*$/;

const processLiveness = require('./shared/process-liveness');
let injectedLiveness = null;

const USAGE = `assistant-watch.js — assistant向け、issueの進行状況を検知する読み取り専用ポーリング

Usage: node assistant-watch.js --issue <N> [--workspace <path>] [--repo <owner/repo>]
                                [--wait <sec>] [--interval <sec>]

Arguments:
  --issue <N>          監視対象のアンカーIssue番号（必須）

Options:
  --workspace <path>   ワークスペースパス（省略時は環境変数またはCWDから解決）
  --repo <owner/repo>  対象リポジトリ（省略時はワークスペースのgit remoteから解決）
  --wait <sec>         新着イベントを検知するか、指定秒数が経過するまでフォアグラウンドで
                        待機する（既定: ${DEFAULT_WAIT_SEC}秒）。内部的には --interval 秒間隔でリトライする。
  --interval <sec>     ポーリング間隔（秒、既定: ${DEFAULT_INTERVAL_SEC}）

Output (stdout):
  新規イベントを検知した場合、1行以上の \`EVENT <json>\` を出力してexit 0。
    json.type: "worker_report" | "hanseikai" | "review_done" | "pr_merged" | "pr_created"
  タイムアウトまで何も見つからなければ \`TIMEOUT\` を1行出力してexit 0。

副作用: 読み取り専用。gh issue view / gh pr list 等の参照コマンドとローカルファイルの
存在確認のみを行う。コメント投稿・ワーカー起動・Review Manager起動等は一切行わない。

カーソル（最後に確認したコメントID・既知PRごとの状態）は
<workspace>/.gh-maestro/records/issue/<issue>/assistant-watch.json に永続化する。
state ファイルが存在しない場合は、現在の状態を基準として静かにベースラインを確立し、
以後の変化だけを報告する（過去イベントの再通知はしない）。
state ファイルが壊れている・読めない場合は、パスと理由を stderr に出して終了コード1で止まる。
その場合ファイルは変更しない（削除・初期化・上書きをしない）。直すのは人間の判断で行う。`;

// ── gh 呼び出し（テストで注入可能） ────────────────────────────────────────

let _ghRepoView = (opts = {}) => ghRepoView(opts, spawnSync);

let _ghIssueComments = (repo, issue, opts = {}) => {
  return listComments(repo, issue, { ...opts, per_page: 100 });
};

// issueに紐づくPRの新規発見。poll-pr.js の findPR() と全く同じ2段構え（PR #167レビュー指摘）:
//   1. head:issue-<N>（worktreeのブランチ命名規約による厳密一致。worker-entry.js参照）
//   2. フォールバック: bodyに"#<N>"を厳密に含むもの（部分文字列の完全一致。GitHubの全文検索の
//      あいまい一致は使わない——例えば生の数字 "166" だけで検索すると、無関係PRの本文中の
//      バージョン番号・別issueへの言及・テスト件数等にも誤マッチしうる）
// poll-pr.js と同じく --state open のみを対象にする（新規発見はPRがまだ開いている間に
// 起きる前提。一度発見したPRは以後 _ghPrView で番号指定して状態を追い続ける）。
let _ghFindPr = (repo, issue, opts = {}) => {
  const headResult = spawnSync('gh', [
    'pr', 'list', '--repo', repo,
    '--search', `head:issue-${issue}`, '--state', 'open',
    '--json', 'number',
  ], { encoding: 'utf8', timeout: GH_TIMEOUT_MS, ...opts });
  if (headResult.status === 0) {
    try {
      const found = JSON.parse(headResult.stdout || '[]');
      if (Array.isArray(found) && found.length > 0) {
        return found.map((p) => p.number).filter((n) => n != null);
      }
    } catch { /* フォールバックへ */ }
  }

  const bodyResult = spawnSync('gh', [
    'pr', 'list', '--repo', repo, '--state', 'open',
    '--json', 'number,body',
  ], { encoding: 'utf8', timeout: GH_TIMEOUT_MS, ...opts });
  if (bodyResult.status !== 0) return [];
  try {
    const all = JSON.parse(bodyResult.stdout || '[]');
    if (!Array.isArray(all)) return [];
    return all
      .filter((p) => typeof p.body === 'string' && p.body.includes(`#${issue}`))
      .map((p) => p.number)
      .filter((n) => n != null);
  } catch {
    return [];
  }
};

// 既知PR（番号確定済み）の状態確認。番号指定なので検索の曖昧性は原理的に無い。
let _ghPrView = (repo, prNumber, opts = {}) => {
  return spawnSync('gh', [
    'pr', 'view', String(prNumber), '--repo', repo,
    '--json', 'state,mergedAt',
  ], { encoding: 'utf8', timeout: GH_TIMEOUT_MS, ...opts });
};

// ── state永続化 ──────────────────────────────────────────────────────────

function statePath(workspace, issue) {
  return recordPath(workspace, {
    ownerKind: 'issue', ownerId: issue, artifact: ARTIFACTS.ASSISTANT_WATCH,
  });
}

/**
 * 状態ファイルの形が、この実装が書く形と合うかを確かめる。合わなければ理由を返す。
 * @returns {string|null} 合わなければ理由、合えば null
 */
function invalidStateReason(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'JSONオブジェクトではありません';
  }
  if (typeof parsed.lastCommentId !== 'number' || !Number.isFinite(parsed.lastCommentId)) {
    return 'lastCommentId が有限の数値ではありません';
  }
  if (parsed.prs === null || typeof parsed.prs !== 'object' || Array.isArray(parsed.prs)) {
    return 'prs がオブジェクトではありません';
  }
  for (const [key, value] of Object.entries(parsed.prs)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return `prs.${key} がオブジェクトではありません`;
    }
    for (const field of ['merged', 'reviewSeenRunning', 'reviewReported']) {
      if (field in value && typeof value[field] !== 'boolean') {
        return `prs.${key}.${field} が真偽値ではありません`;
      }
    }
  }
  return null;
}

/**
 * 状態ファイルを読む。
 * ファイルが無いときだけ null を返す（呼び出し側がベースラインを確立する）。壊れている・
 * 読めないときは、欠けた値を既定値で埋めて続けると既読の判定が狂うため、パスと理由を付けて throw する。
 *
 * @returns {{ lastCommentId: number, prs: Record<string, { merged: boolean, reviewSeenRunning: boolean, reviewReported: boolean }> } | null}
 * @throws {Error} 読み取り失敗・JSON構文エラー・形が合わない
 */
function readState(workspace, issue) {
  const sp = statePath(workspace, issue);
  let parsed;
  try {
    parsed = readJsonFile(sp);
  } catch (error) {
    if (error instanceof JsonFileError && error.kind === 'read' && error.code === 'ENOENT') return null;
    throw new Error(`状態ファイルを読めません: ${sp}: ${error.message}`, { cause: error });
  }
  const reason = invalidStateReason(parsed);
  if (reason) throw new Error(`状態ファイルが壊れています: ${sp}: ${reason}`);
  const prs = {};
  for (const [k, v] of Object.entries(parsed.prs)) {
    prs[k] = {
      merged: v.merged === true,
      reviewSeenRunning: v.reviewSeenRunning === true,
      reviewReported: v.reviewReported === true,
    };
  }
  return { lastCommentId: parsed.lastCommentId, prs };
}

function writeState(workspace, issue, state) {
  const sp = statePath(workspace, issue);
  atomicWriteJson(sp, state);
}

// ── ヘルパー ──────────────────────────────────────────────────────────────

/**
 * msg-send.js のマーカー付き本文から、人間可読部分（引用ヘッダー以下）だけを取り出し、
 * 長すぎる場合は切り詰める。
 */
function extractPreview(body, maxLen = 300) {
  const withoutMarker = (body || '').replace(/^<!--[\s\S]*?-->\n?/, '').trim();
  return withoutMarker.length > maxLen ? withoutMarker.slice(0, maxLen) + '…' : withoutMarker;
}

function firstLine(body) {
  return (body || '').split(/\r?\n/)[0] || '';
}

// ── 1サイクル分のスキャン ────────────────────────────────────────────────

/**
 * @param {{ workspace: string, ghDir: string, repo: string, issue: string, state: object,
 *   isBaseline: boolean, ghOpts: object, liveness?: object }} params
 * @returns {{ events: object[], errors: string[] }}
 */
function scanOnce({ workspace, ghDir, repo, issue, state, isBaseline, ghOpts, liveness }) {
  const events = [];
  const errors = [];

  // manager.running は存在だけでなく、OS endpointとinstanceIdの同一性まで確認する。ここは
  // assistant-watch の読み取り専用契約を守るため stale 回収を行わない。旧PID-onlyや
  // 同一性確認不能のファイルは稼働中と断定せず、次のPR状態更新へ進む。
  const reviewRunningPrs = new Set(
    listRunningReviewManagers(workspace, {
      liveness: liveness || injectedLiveness || processLiveness,
      onError: 'throw',
      cleanupStale: false,
    }).map((manager) => String(manager.pr))
  );

  // ── Issueコメント（worker_report / hanseikai） ──────────────────────────
  const commentsResult = _ghIssueComments(repo, issue, ghOpts);
  if (commentsResult.status !== 0) {
    errors.push(`gh api エラー（コメント取得）: ${commentsResult.stderr || '(empty)'}`);
  } else {
    let comments = [];
    try {
      comments = parseCommentsResponse(commentsResult.stdout) || [];
    } catch {
      errors.push('コメント応答のJSON parseに失敗しました');
    }
    comments.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));

    let maxSeenId = state.lastCommentId;
    for (const c of comments) {
      if (c.id == null || c.id <= state.lastCommentId) continue;
      if (c.id > maxSeenId) maxSeenId = c.id;
      if (isBaseline) continue; // 初回はベースライン確立のみ。イベント化しない。

      const body = c.body || '';
      if (body.startsWith('【反省会】')) {
        events.push({ type: 'hanseikai', commentId: c.id, preview: firstLine(body) });
        continue;
      }
      const meta = parseMarker(body);
      if (meta && meta.from && meta.from !== 'orchestrator') {
        events.push({ type: 'worker_report', commentId: c.id, from: meta.from, preview: extractPreview(body) });
      }
    }
    state.lastCommentId = maxSeenId;
  }

  // ── 既知PRの状態更新（review_done / pr_merged） ─────────────────────────
  // 番号が確定済みのPRを個別に gh pr view で確認する（一覧の全文検索を経由しないため
  // 誤マッチの余地が無い。PR #167レビュー指摘）。
  for (const [key, prState] of Object.entries(state.prs)) {
    const prNumber = Number(key);
    const viewResult = _ghPrView(repo, prNumber, ghOpts);
    if (viewResult.status !== 0) {
      errors.push(`gh pr view エラー（PR #${prNumber}）: ${viewResult.stderr || '(empty)'}`);
      continue;
    }
    let prData;
    try {
      prData = JSON.parse(viewResult.stdout || '{}');
    } catch {
      errors.push(`PR #${prNumber} の応答のJSON parseに失敗しました`);
      continue;
    }
    const merged = prData.state === 'MERGED' || !!prData.mergedAt;
    const reviewRunning = reviewRunningPrs.has(String(prNumber));

    if (isBaseline) {
      prState.merged = merged;
      prState.reviewSeenRunning = reviewRunning || prState.reviewSeenRunning;
      continue;
    }

    if (reviewRunning) {
      // 新しいレビュー周回（close→reopenでの再トリガ等）が始まった。前回分の
      // reviewReportedを引きずると、2回目以降のreview_doneが永久に発火しなくなる
      // （PR #167レビュー指摘）。
      if (prState.reviewReported) prState.reviewReported = false;
      prState.reviewSeenRunning = true;
    } else if (prState.reviewSeenRunning && !prState.reviewReported) {
      events.push({ type: 'review_done', pr: prNumber });
      prState.reviewReported = true;
    }

    if (merged && !prState.merged) {
      events.push({ type: 'pr_merged', pr: prNumber, mergedAt: prData.mergedAt || null });
    }
    prState.merged = merged;
  }

  // ── 新規PRの発見 ─────────────────────────────────────────────────────────
  const discovered = _ghFindPr(repo, issue, ghOpts);
  for (const prNumber of discovered) {
    const key = String(prNumber);
    if (state.prs[key]) continue; // 既知

    const viewResult = _ghPrView(repo, prNumber, ghOpts);
    if (viewResult.status !== 0) {
      errors.push(`gh pr view エラー（新規PR #${prNumber}）: ${viewResult.stderr || '(empty)'}`);
      continue;
    }
    let prData;
    try {
      prData = JSON.parse(viewResult.stdout || '{}');
    } catch {
      errors.push(`新規PR #${prNumber} の応答のJSON parseに失敗しました`);
      continue;
    }
    const merged = prData.state === 'MERGED' || !!prData.mergedAt;
    const reviewRunning = reviewRunningPrs.has(String(prNumber));
    // 新規PR発見時にpr_createdイベントを発行する（コーダーは完了報告を投稿しないため、
    // このイベントが唯一の通知経路となる。#187）。
    if (!isBaseline) {
      events.push({ type: 'pr_created', pr: prNumber });
    }
    // 現在の状態をそのままベースラインにする。
    state.prs[key] = { merged, reviewSeenRunning: reviewRunning, reviewReported: false };
  }

  return { events, errors };
}

// ── 引数解析 ──────────────────────────────────────────────────────────────

function parseArgs(args) {
  let values;
  try {
    ({ values } = parseFlags(args, {
      flags: { '--issue': {}, '--workspace': {}, '--repo': {}, '--wait': {}, '--interval': {} },
      booleans: ['--help', '-h'],
      // 未知フラグ・位置引数はパーサ側で拒否される（argv-parsing-pitfalls参照）。
      positionals: { min: 0, max: 0 },
    }));
  } catch (err) {
    if (err.name !== 'ArgsValidationError') throw err;
    if (err.helpRequested) return { help: true };
    return { help: false, validationErrors: err.errors };
  }
  if (values['--help'] || values['-h']) return { help: true };

  return {
    help: false,
    validationErrors: null,
    issueArg: values['--issue'],
    workspaceArg: values['--workspace'],
    repoArg: values['--repo'],
    waitArg: values['--wait'],
    intervalArg: values['--interval'],
  };
}

// ── メインロジック ──────────────────────────────────────────────────────

// orchestrator への書き込み連続失敗の警告（Issue #250）。テストで注入可能。
// worker-delivery.js の _notifyOrchestrator と同型。msg-send.js は本文を位置引数で
// 受け付けない（--stdin / --body-file のみ）ため、spawnSync の input で stdin 経由に渡す。
let _notifySpawn = spawnSync;
let _notifyOrchestrator = ({ workspace, issue, body }) => {
  // 非ワーカーコンテキストの msg-send.js は宛先を位置引数（recipient）で受け取る。
  // 省略すると recipient が undefined になり usage エラーで必ず送信失敗する（PR #251 レビュー指摘）。
  return _notifySpawn(process.execPath, [
    path.join(__dirname, 'msg-send.js'),
    'orchestrator',
    '--stdin',
    '--from', 'assistant-watch',
    '--issue', issue,
    '--workspace', workspace,
  ], { encoding: 'utf8', input: body });
};

let _sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let _now = () => Date.now();
let _writeState = writeState;

/**
 * @param {string[]} [argsOverride]
 * @returns {Promise<{ code: number, lines: string[], errLines: string[] }>}
 */
async function main(argsOverride) {
  const out = [];
  const err = [];
  const args = argsOverride || process.argv.slice(2);

  const parsed = parseArgs(args);
  if (parsed.help) {
    out.push(USAGE);
    return { code: 0, lines: out, errLines: err };
  }
  if (parsed.validationErrors) {
    for (const e of parsed.validationErrors) err.push(`assistant-watch: ${e.message}`);
    err.push(USAGE);
    return { code: 1, lines: out, errLines: err };
  }
  if (!parsed.issueArg || !ISSUE_RE.test(parsed.issueArg)) {
    err.push('assistant-watch: --issue には正の整数を指定してください。');
    err.push(USAGE);
    return { code: 1, lines: out, errLines: err };
  }

  const workspace = resolveWorkspace(parsed.workspaceArg);
  if (!workspace) {
    err.push('assistant-watch: ワークスペースを解決できません。--workspace を指定するか、.gh-maestro/ のあるディレクトリで実行してください。');
    return { code: 1, lines: out, errLines: err };
  }

  const waitSec = parsed.waitArg != null ? parseInt(parsed.waitArg, 10) : DEFAULT_WAIT_SEC;
  if (!Number.isFinite(waitSec) || waitSec <= 0) {
    err.push(`assistant-watch: --wait には正の整数（秒）を指定してください: ${parsed.waitArg}`);
    return { code: 1, lines: out, errLines: err };
  }
  const intervalSec = parsed.intervalArg != null ? parseInt(parsed.intervalArg, 10) : DEFAULT_INTERVAL_SEC;
  if (!Number.isFinite(intervalSec) || intervalSec <= 0) {
    err.push(`assistant-watch: --interval には正の整数（秒）を指定してください: ${parsed.intervalArg}`);
    return { code: 1, lines: out, errLines: err };
  }

  const ghOpts = { cwd: workspace };
  let repo = parsed.repoArg;
  if (!repo) {
    const resolved = resolveRepo({ cwd: workspace }, { ghRepoViewFn: _ghRepoView });
    if (!resolved.ok) {
      err.push(`assistant-watch: リポジトリを解決できません: ${resolved.error}`);
      return { code: 1, lines: out, errLines: err };
    }
    repo = resolved.repo;
  }

  const issue = parsed.issueArg;
  const ghDir = path.join(workspace, '.gh-maestro');
  let existingState;
  try {
    existingState = readState(workspace, issue);
  } catch (e) {
    // 壊れた状態を既定値で埋めると既読の判定が狂う。ファイルは変えずに止める。
    err.push(`assistant-watch: ${e.message}。状態ファイルは変更していません。`);
    return { code: 1, lines: out, errLines: err };
  }
  const isFirstEverRun = existingState === null;
  const state = existingState || { lastCommentId: 0, prs: {} };

  // ── 書き込み連続失敗の警告（Issue #250） ─────────────────────────────
  // writeState の失敗（他プロセスが state ファイルを掴んでいる等の EPERM）は次のサイクル
  // で再試行されるが、連続失敗が続くと state がディスクに永続化されないまま時間が経過
  // する。閾値（5回≒約100秒）に達したら orchestrator へ警告する。
  const writeFailureMonitor = createWriteFailureMonitor({
    notify: ({ count, detail }) => {
      const body = `⚠️ assistant-watch の状態書き込みが ${count} 回連続で失敗しています（他プロセスが state ファイルを掴んでいる可能性）。最新のエラー: ${detail}`;
      let res;
      try {
        res = _notifyOrchestrator({ workspace, issue, body });
      } catch (e) {
        err.push(`assistant-watch: 書き込み連続失敗の警告の送信に失敗: ${e.message}`);
        return;
      }
      if (res.status !== 0) {
        err.push(`assistant-watch: 書き込み連続失敗の警告の送信に失敗: ${(res.stderr || '').trim()}`);
      }
    },
  });

  const waitMs = waitSec * 1000;
  const intervalMs = intervalSec * 1000;
  const start = _now();
  let isBaseline = isFirstEverRun;

  while (true) {
    const { events, errors } = scanOnce({ workspace, ghDir, repo, issue, state, isBaseline, ghOpts });
    for (const e of errors) err.push(`assistant-watch: ${e}`);

    // 待機中に状態ファイルが壊れたときは、上書きせずに止める。検出済みのイベントは出す。
    try {
      readState(workspace, issue);
    } catch (e) {
      err.push(`assistant-watch: ${e.message}。状態ファイルは変更していません。`);
      for (const ev of events) out.push(`EVENT ${JSON.stringify(ev)}`);
      return { code: 1, lines: out, errLines: err };
    }

    // 状態の永続化は他プロセスが state ファイルを掴んでいる等で EPERM 失敗しうる
    // （Issue #250）。例外はここで捕捉してプロセスを止めず、次サイクルで再試行する。
    try {
      _writeState(workspace, issue, state);
      writeFailureMonitor.onSuccess();
    } catch (e) {
      err.push(`assistant-watch: 状態の保存に失敗しました: ${e.message}`);
      writeFailureMonitor.onFailure(e.message);
    }
    isBaseline = false; // ベースライン確立はループ最初の1サイクルのみ

    if (events.length > 0) {
      // 永続化に失敗しても、検出済みイベントは握り潰さずに出力して返す（msg-poll.js の
      // 「出力→記録」と同様、クラッシュ時は重複側に倒れる）。state は in-place 更新される
      // ため、ここで返さず continue すると次サイクルの scanOnce は同じイベントを再検出
      // できず喪失する。未保存のため次回起動時に再検出され重複 EVENT になり得るが、
      // それは握り潰しより望ましい。
      for (const e of events) out.push(`EVENT ${JSON.stringify(e)}`);
      return { code: 0, lines: out, errLines: err };
    }

    const elapsed = _now() - start;
    if (elapsed >= waitMs) {
      out.push('TIMEOUT');
      return { code: 0, lines: out, errLines: err };
    }
    await _sleep(Math.min(intervalMs, waitMs - elapsed));
  }
}

// ── CLI エントリポイント ──────────────────────────────────────────────────

if (require.main === module) {
  main().then(({ code, lines, errLines }) => {
    for (const l of errLines) process.stderr.write(l + '\n');
    for (const l of lines) process.stdout.write(l + '\n');
    process.exit(code);
  });
}

module.exports = {
  _setGhRepoView: (fn) => { _ghRepoView = fn; },
  _setGhIssueComments: (fn) => { _ghIssueComments = fn; },
  _setGhFindPr: (fn) => { _ghFindPr = fn; },
  _setGhPrView: (fn) => { _ghPrView = fn; },
  _setSleep: (fn) => { _sleep = fn; },
  _setNow: (fn) => { _now = fn; },
  _setWriteState: (fn) => { _writeState = fn; },
  _setNotifyOrchestrator: (fn) => { _notifyOrchestrator = fn; },
  // 実装を直接参照（テストが注入を戻す際の復元用。PR #251 の引数検証テストから使う）
  _notifyOrchestrator,
  _setNotifySpawn: (fn) => { _notifySpawn = fn; },
  main,
  parseArgs,
  scanOnce,
  readState,
  writeState,
  statePath,
  extractPreview,
  USAGE,
  _setLiveness: (value) => { injectedLiveness = value; },
};
