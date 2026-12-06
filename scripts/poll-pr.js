#!/usr/bin/env node
// Usage: node poll-pr.js <ISSUE> [--workspace <path>] [--base-branch <branch>] [INTERVAL_SECONDS]
// Polls until a PR for the given issue is found, then launches the reviewer
// (全観点。観点を絞り込むかどうかの判断はReview Manager自身が実際のdiffを見て行う —
// オーケストレーターや機械的ロジックが観点を絞り込むことはしない）
// and bridges into poll-reviews.js as a child process. Prints:
//   PR_BASE_MISMATCH:<PR>:<expected>:<actual>  (only when --base-branch and actual base branch mismatch)
//   PR_DETECTED:<number>
//   REVIEW_MANAGER_STARTED:<number> | REVIEW_MANAGER_ALREADY_RUNNING:<number> |
//   REVIEW_MANAGER_ALREADY_CLAIMED:<number>
//   ...poll-reviews.js の出力がそのまま続く（REVIEW_COMMENT / PR_COMMENT / PR_REVIEW / PR_PUSH / PR_MERGED / PR_CLOSED / POLL_ERROR / POLL_RECOVERED）。
//   軽量PR以外では、PR_PUSHを受け取るたびそのSHAのslow層を非同期で予約する（テスト層にslowが宣言されている場合だけ）。
//   GitHub checksは軽量PR以外で現在HEADを定期確認し、CI_CHECK_*通知を出す。
//   Review Managerの起動後のクラッシュ（エージェントCLI起動失敗等）は、本スクリプトの
//   出力ではなく、通常ワーカーと同じ終了フック経由でIssueコメントとして非同期に通知される
//   （start-review-manager.js参照）。本スクリプトはそれを待たずPR/レビュー監視を継続する。
'use strict';

const path = require('path');
const fs = require('fs');
const { spawn, spawnSync } = require('./shared/child-process');
const { startReviewManager } = require('./start-review-manager');
const { waitChildExit } = require('./shared/child-wait');
const { killProcessTree } = require('./shared/kill-tree');
const { parseFlags } = require('./shared/workspace');
const { resolveRepo } = require('./shared/repo');
const { SHA_RE, readPrHead } = require('./shared/pr-view');
const { queryPrChecks } = require('./shared/pr-checks');
const { resolveGitHead } = require('./shared/git-head');
const { atomicWriteJson } = require('./shared/atomic-write');
const { workspaceRuntimeDir } = require('./shared/storage-layout');
const { resolveWorkerName } = require('./shared/workers-registry');
const { worktreeAddDetached, worktreeRemove } = require('./shared/git-worktree');
const { createTempDirScope } = require('./shared/temp-directory');
const { linkNodeModules } = require('./shared/link-node-modules');
const { unlinkJunctionsAndVerify, isLinkGuardError } = require('./shared/unlink-junctions');
const {
  readTestResultArtifact,
  testResultPath,
  writeTestResultLayer,
  publicTestCommand,
  publicTestReason,
} = require('./shared/test-result');
const { declareTestResult } = require('./declare-test-result');
const { notifyWatchdogExit } = require('./shared/watchdog-exit-notify');
const { recordCycleEvent } = require('./shared/cycle-metrics');
const { resolveTestConfig } = require('./shared/resolve-config');
const { postCycleSnapshot } = require('./shared/cycle-snapshot');
const { ARTIFACTS, recordPath } = require('./shared/record-paths');
const {
  registerProcess,
  cleanup: lifecycleCleanup,
} = require('./process-lifecycle');
const processLiveness = require('./shared/process-liveness');

const USAGE = `poll-pr.js — Issue に対応する PR を検出し、検出時にレビュアーを起動し、
その後 poll-reviews.js に処理を橋渡ししてレビュー監視を続行し、GitHub checksも監視する

Usage: node poll-pr.js <ISSUE> [--workspace <path>] [--base-branch <branch>] [INTERVAL_SECONDS]

Arguments:
  <ISSUE>             対象の Issue 番号（必須）
  [INTERVAL_SECONDS]  ポーリング間隔（秒、デフォルト 30）

Options:
  --no-review-manager        PR検出時に Review Manager を起動せず、レビュー監視だけを再開する。
                             既にレビュー済み／再レビュー不要な状態で poll-pr.js を再起動するときに使う
                             （再起動のたびにレビューを蒸し返すのを防ぐ）。
  --no-review-events         inline review comments・formal reviews のAPI監視を行わない。軽量PRでは --no-review-manager と併用し、slow層とGitHub checks監視も行わない。
  --workspace <path>         ワークスペースパス（省略時は環境変数またはCWDから解決）
  --base-branch <branch>     期待するベースブランチ名（省略時はベースブランチ検証をスキップ）
  --plugin-monitor            Claude Code plugin monitor から起動されたことをregistryへ記録する

Output (stdout):
  PR_BASE_MISMATCH:<PR>:<expected>:<actual>  ベースブランチ不一致を検出（--base-branch指定時のみ）
  PR_DETECTED:<PR>                     PR を検出した
  REVIEW_MANAGER_STARTED:<PR>          Review Manager を起動した
  REVIEW_MANAGER_ALREADY_RUNNING:<PR>  Review Manager は既に稼働中
  REVIEW_MANAGER_ALREADY_CLAIMED:<PR>  このPRの自動Review Manager起動は既にclaim済みのためスキップした
  PR_CLOSED_RESUMED:<PR>               監視していたPRがクローズされ、新PR検出に復帰した
  SLOW_TEST_STARTED:<json>             通常PRのslow層を非同期で開始した
  SLOW_TEST_RESULT:<json>              通常PRのslow層の完了または失敗を記録した
  CI_CHECK_FAILED:<json>               現在HEADで失敗したGitHub checkを検出した
  CI_CHECKS_COMPLETE:<json>             現在HEADの全GitHub checkが完了した
  CI_CHECKS_EMPTY:<json>                現在HEADにGitHub checkが無い
  CI_CHECKS_UNAVAILABLE:<json>          GitHub checkの取得に失敗した
  以降、poll-reviews.js を子プロセスとして起動し、その標準出力（REVIEW_COMMENT/PR_COMMENT/
  PR_REVIEW/PR_PUSH/PR_MERGED/PR_CLOSED）をそのまま中継する。PR_PUSHを受け取ったHEADごとに
  slow層を非同期で予約し、同じPR/HEAD/layerはstate予約で二重実行しない。テスト層の宣言（.gh-maestro/config.json
  の test.layers）にslowが無いプロジェクトでは、slow層を予約しない。poll-reviews.js が正常終了
  （exit 0）かつ PR_CLOSED で終了したときは、新 PR の検出（findPR ループ）へ復帰して監視を
  継続する。子が非ゼロ終了・シグナル終了（SIGKILL等）した場合は PR 状態に関わらず、
  その終了コードでこのプロセスも終了して監視停止を通知する（子自身の exit 通知が実行できなくても
  親が異常終了通知で監視停止を届ける）。それ以外（MERGED 等・正常終了）も、その終了コードで
  このプロセスを終了する。
  Review Manager起動後のクラッシュはこの標準出力では通知されない（start-review-manager.js
  参照。Issueコメントとして別経路で届く）。PR/レビュー監視はそれとは独立して継続する。

PR が見つかるまでブロックし、見つけたら必要に応じて Review Manager(start-review-manager.js)を
全観点で起動し（skills/gh-maestro-reviewer/SKILL.md参照）、続けて poll-reviews.js を
子プロセスとして起動してPR状態監視を引き継ぐ。通常PRではGitHub checksを定期取得し、
PR_PUSH後は新しいHEADをすぐ照会する。Review Managerを起動しない軽量経路
（--no-review-manager と --no-review-events の併用）では、slow層とGitHub checks監視を行わない。
その他のReview Managerを起動しない経路（復旧・revert等）では、slow層とGitHub checks監視を維持する。
観点を絞り込む判断はReview Manager自身が実際のdiffを見た上で行う（本スクリプトは
ファイルパターン等による機械的な観点選定を一切行わない）。slow層は対象worktreeで非同期実行し、
通常PRではPR検出後と修正pushごとに予約し、完了時に層別成果物と申告コメントを更新する。
poll-pr-monitor.jsの子プロセスとして起動され、stdinのEOFで親の終了を検知してregistryを
解除し自動exitする。`;

/**
 * poll-reviews.js を子プロセスとして起動し、その標準出力/標準エラーを自プロセスへ
 * 中継しながら終了を待つ。シェルのパイプ+ループではなくNode内の子プロセスとして
 * 起動することで、サブシェルの変数スコープ問題を避ける（Issue #111）。
 *
 * @param {string} pr
 * @param {string} workspace
 * @param {string|number} [intervalSeconds]
 * @param {(line:string)=>void} [onOutputLine] poll-reviews.jsのstdoutを受け取るcallback
 * @param {{noReviewEvents?:boolean}} [options]
 * @returns {Promise<number>} poll-reviews.js の終了コード（不明な場合は1）
 */
function spawnPollReviews(pr, workspace, intervalSeconds = 30, onOutputLine, options = {}) {
  const args = [path.join(__dirname, 'poll-reviews.js'), String(pr), workspace, String(intervalSeconds)];
  if (options && options.noReviewEvents) {
    args.push('--no-review-events');
  }
  let child;
  try {
    const childLiveness = processLiveness.createChildLivenessEnv({
      env: process.env,
      workspace,
      kind: 'pr-job-child',
      name: `poll-reviews:${pr}`,
    });
    child = spawn(process.execPath, args, {
      env: childLiveness.env,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
  } catch {
    return Promise.resolve(1);
  }

  if (child && child.stdout && typeof child.stdout.on === 'function') {
    let buffer = '';
    const relayLine = (line) => {
      process.stdout.write(`${line}\n`);
      if (onOutputLine) onOutputLine(line);
    };
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex >= 0) {
        relayLine(buffer.slice(0, newlineIndex).replace(/\r$/, ''));
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf('\n');
      }
    });
    child.stdout.on('end', () => {
      if (buffer) relayLine(buffer.replace(/\r$/, ''));
      buffer = '';
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve(typeof code === 'number' ? code : 1);
    };
    child.on('close', finish);
    child.on('error', () => finish(1));
  });
}

/**
 * Review Manager を起動してよい PR 番号を返す（無ければ空文字列）。下書き（isDraft）は除外する。
 * push-and-declare.js は申告表を載せるPRを下書きで作り、申告表コメントを投稿してから
 * 公開する（gh pr ready）。下書きを検出しないことで、申告表の無いHEADでレビューが始まらない。
 *
 * @param {{repo: string, issue: string|number}} params
 * @param {Function} [spawnSyncFn]
 * @returns {string}
 */
function findReviewablePr({ repo, issue }, spawnSyncFn = spawnSync) {
  const listOpenPrs = (extraArgs) => {
    const r = spawnSyncFn('gh', ['pr', 'list', '--repo', repo, '--state', 'open', ...extraArgs,
      '--json', 'number,body,isDraft'], { encoding: 'utf8' });
    if (!r || r.error || r.status !== 0) return [];
    try {
      const parsed = JSON.parse(String(r.stdout || '[]'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  // 下書きを除外してから照合する（gh の jq 式ではなく、取得したデータをここで判定する）。
  const reviewable = (prs) => prs.filter((pr) => pr && pr.isDraft === false && Number.isInteger(pr.number));

  const byBranch = reviewable(listOpenPrs(['--search', `head:issue-${issue}`]));
  if (byBranch.length > 0) return String(byBranch[0].number);

  const byBody = reviewable(listOpenPrs([]))
    .filter((pr) => typeof pr.body === 'string' && pr.body.includes(`#${issue}`));
  return byBody.length > 0 ? String(byBody[0].number) : '';
}

function parsePrPushLine(line) {
  if (typeof line !== 'string' || !line.startsWith('PR_PUSH:')) return null;
  const headSha = line.slice('PR_PUSH:'.length).trim();
  return /^[0-9a-fA-F]{7,40}$/.test(headSha) ? headSha : null;
}

function getPrHead(pr, repo, deps = {}) {
  return readPrHead(pr, repo, deps);
}

const SLOW_TEST_TIMEOUT_MS = 30 * 60 * 1000;
const SLOW_UNKNOWN_HEAD_KEY = 'head-unavailable';
const SLOW_WORKTREE_PREFIX = 'gh-maestro-slow-pr-';

function slowStatePath(workspace, pr) {
  if (!/^[0-9]+$/.test(String(pr))) throw new Error(`PR番号が不正です: ${pr}`);
  return path.join(workspace, '.gh-maestro', `poll-slow-test-${String(pr)}.json`);
}

function reviewManagerClaimPath(workspace, pr) {
  return recordPath(workspace, {
    ownerKind: 'pr',
    ownerId: pr,
    artifact: ARTIFACTS.REVIEW_MANAGER_CLAIM,
  });
}

/**
 * PR単位の自動Review Manager起動を一度だけ予約する。
 * claim自体がwxによる排他的なセンチネル作成であり、存在確認と作成を分離しない。
 * claimは解除しないため、起動処理が失敗しても自動経路から暗黙に再試行しない。
 *
 * @param {string} workspace
 * @param {string|number} pr
 * @returns {{claimed:boolean, claimPath:string}}
 */
function claimReviewManagerLaunch(workspace, pr) {
  const claimPath = reviewManagerClaimPath(workspace, pr);
  fs.mkdirSync(path.dirname(claimPath), { recursive: true });
  let fd;
  let created = false;
  try {
    fd = fs.openSync(claimPath, 'wx');
    created = true;
    fs.closeSync(fd);
    fd = undefined;
    return { claimed: true, claimPath };
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    if (error && error.code === 'EEXIST') return { claimed: false, claimPath };
    if (created) {
      try { fs.unlinkSync(claimPath); } catch {}
    }
    throw error;
  }
}

function readSlowState(statePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || !parsed.runs || typeof parsed.runs !== 'object' || Array.isArray(parsed.runs)) {
      throw new Error('slow state format is invalid');
    }
    return parsed;
  } catch (error) {
    if (error && error.code === 'ENOENT') return { schemaVersion: 1, runs: {} };
    throw error;
  }
}

function withSlowStateLock(statePath, action) {
  const lockPath = `${statePath}.lock`;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  let fd;
  try { fd = fs.openSync(lockPath, 'wx'); } catch (error) { throw new Error(`slow state lock is unavailable: ${error.message}`); }
  try { return action(); } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
  }
}

function reserveSlowRun(workspace, pr, headSha, now = new Date().toISOString(), metadata = {}) {
  const statePath = slowStatePath(workspace, pr);
  const runKey = headSha || SLOW_UNKNOWN_HEAD_KEY;
  return withSlowStateLock(statePath, () => {
    const state = readSlowState(statePath);
    const existing = state.runs[runKey];
    if (existing) return { statePath, runKey, existing, reserved: false };
    state.schemaVersion = 1;
    state.pr = String(pr);
    state.layer = 'slow';
    if (metadata && metadata.issue !== undefined) state.issue = String(metadata.issue);
    if (metadata && metadata.repo !== undefined) state.repo = String(metadata.repo);
    state.runs[runKey] = {
      status: 'running',
      startedAt: now,
      ...(headSha ? { testedHead: headSha } : {}),
    };
    atomicWriteJson(statePath, state);
    return { statePath, runKey, existing: state.runs[runKey], reserved: true };
  });
}

function updateSlowRun(statePath, runKey, update) {
  return withSlowStateLock(statePath, () => {
    const state = readSlowState(statePath);
    if (!state.runs[runKey]) throw new Error(`slow state run is missing: ${runKey}`);
    state.runs[runKey] = { ...state.runs[runKey], ...update };
    atomicWriteJson(statePath, state);
    return state.runs[runKey];
  });
}

function orphanedSlowRunReason(entry, deps = {}) {
  const checker = deps.liveness || processLiveness;
  const state = checker.observe(checker.readRef(entry));
  if (state === 'alive') return null;
  if (state === 'unknown') throw new Error('slow worker の生死を判定できません');
  return 'slow-worker-exited-without-result';
}

/**
 * 親 poll-pr が停止した後に残った slow state の running レコードを回収する。
 * slow worker は poll-pr の子プロセスとして生存期間を共有するため、endpointがdead、
 * またはendpointを持たない旧形式（持ち主のいない記録）の running は再実行せず unavailable
 * へ確定する。endpointがunknownの場合は停止せず報告し、別プロセスをkillしない。
 */
function recoverOrphanedSlowRuns(workspace, deps = {}) {
  const slowDir = path.join(workspace, '.gh-maestro');
  const readdirFn = deps.readdirFn || fs.readdirSync;
  const readStateFn = deps.readSlowStateFn || readSlowState;
  const updateRunFn = deps.updateSlowRunFn || updateSlowRun;
  const writeStdoutFn = deps.writeStdoutFn || ((text) => process.stdout.write(text));
  const nowFn = deps.nowFn || (() => new Date().toISOString());
  let files;
  try {
    files = readdirFn(slowDir);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return [];
    throw new Error(`slow state ディレクトリを読み取れません: ${slowDir}: ${error.message}`, { cause: error });
  }

  const recovered = [];
  for (const file of files.filter((name) => /^poll-slow-test-[1-9][0-9]*\.json$/.test(name))) {
    const match = file.match(/^poll-slow-test-([1-9][0-9]*)\.json$/);
    const pr = match[1];
    const statePath = path.join(slowDir, file);
    let state;
    try {
      state = readStateFn(statePath);
    } catch (error) {
      throw new Error(`slow state を読み取れません: ${statePath}: ${error.message}`, { cause: error });
    }
    for (const [runKey, entry] of Object.entries(state.runs)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`slow state run の形式が不正です: ${statePath}#${runKey}`);
      }
      if (entry.status !== 'running') continue;
      const reason = orphanedSlowRunReason(entry, deps);
      if (!reason) continue;

      const headSha = entry.testedHead || (runKey === SLOW_UNKNOWN_HEAD_KEY ? null : runKey);
      const logPath = entry.logPath || slowLogPath(workspace, pr, headSha);
      let target = null;
      if (typeof entry.worktree === 'string' && entry.worktree !== '') {
        try {
          if (fs.statSync(entry.worktree).isDirectory()) target = { worktree: entry.worktree };
        } catch {}
      }
      let logError;
      try { appendSlowFailureLog(logPath, reason); } catch (error) { logError = error.message; }
      const result = {
        status: 'unavailable',
        ...(headSha ? { testedHead: headSha } : {}),
        command: publicTestCommand('slow', 'partial'),
        reason: publicTestReason(reason),
        executionLogPath: logPath,
        artifactPath: writeUnavailableLayer(target, headSha, logPath, reason, deps) || statePath,
        statePath,
        error: reason,
        ...(logError ? { logError } : {}),
      };
      const completedAt = nowFn();
      updateRunFn(statePath, runKey, {
        status: 'unavailable',
        completedAt,
        logPath,
        result,
        ...(logError ? { logError } : {}),
      });
      let declaration = { status: 'not-attempted' };
      if (target && headSha && typeof state.repo === 'string' && state.repo !== ''
        && (typeof state.issue === 'string' || typeof state.issue === 'number')) {
        declaration = declareSlowResult({
          pr,
          repo: state.repo,
          workspace,
          target,
          headSha,
          statePath,
          runKey,
        }, deps);
        const declaredResult = {
          ...result,
          declaration: declaration.status,
          ...(declaration.error ? { declarationError: declaration.error } : {}),
        };
        updateRunFn(statePath, runKey, { result: declaredResult });
        Object.assign(result, declaredResult);
      }
      const event = { pr: String(pr), layer: 'slow', ...result };
      writeStdoutFn(`SLOW_TEST_RESULT:${JSON.stringify(event)}\n`);
      recovered.push(event);
    }
  }
  return recovered;
}

function resolveSlowWorktree(workspace, issue) {
  for (const candidate of ['gh-maestro-senior-coder', 'gh-maestro-coder']) {
    let workerName;
    try {
      workerName = resolveWorkerName(workspace, { issue, skill: candidate });
    } catch {
      // workers.json is only an optional hint for preserving the existing
      // coder path. Missing, stale, or ambiguous entries fall through to the
      // SHA-pinned detached-worktree path owned by runSlowTest().
      continue;
    }
    const worktree = path.join(workspace, '.gh-maestro', 'worktrees', workerName);
    if (fs.existsSync(worktree) && fs.statSync(worktree).isDirectory()) {
      return { workerName, worktree };
    }
  }
  return null;
}

function sameHead(actual, expected) {
  return Boolean(actual && expected && (actual.toLowerCase() === expected.toLowerCase()
    || actual.toLowerCase().startsWith(expected.toLowerCase())
    || expected.toLowerCase().startsWith(actual.toLowerCase())));
}

function currentPrHead(pr, repo, getPrHeadFn) {
  try {
    const value = getPrHeadFn(pr, repo);
    if (value && value.ok === true && typeof value.headSha === 'string' && SHA_RE.test(value.headSha)) {
      return { ok: true, headSha: value.headSha };
    }
    // 文字列は既存の依存注入境界との互換用。実際のgetPrHeadは常に識別可能な結果を返す。
    if (typeof value === 'string' && SHA_RE.test(value.trim())) {
      return { ok: true, headSha: value.trim() };
    }
    if (value && value.ok === false && typeof value.error === 'string') return value;
    return { ok: false, error: 'PR HEAD取得の応答形式が不正です' };
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : 'PR HEAD取得に失敗しました' };
  }
}

function emitSlowResult(pr, result) {
  process.stdout.write(`SLOW_TEST_RESULT:${JSON.stringify({ pr: String(pr), layer: 'slow', ...result })}\n`);
}

function unavailableSlowLayer(headSha, logPath, reason) {
  return {
    layer: 'slow',
    scope: 'partial',
    status: 'unavailable',
    command: publicTestCommand('slow', 'partial'),
    recordedAt: new Date().toISOString(),
    testedHead: headSha,
    executor: 'poll-pr',
    executionLogPath: logPath,
    reason: publicTestReason(reason),
  };
}

function slowLogPath(workspace, pr, headSha) {
  const token = headSha || SLOW_UNKNOWN_HEAD_KEY;
  return path.join(workspaceRuntimeDir(workspace), 'test-results', `slow-pr-${String(pr)}-${token}.log`);
}

function appendSlowFailureLog(logPath, reason) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `[gh-maestro slow unavailable] ${new Date().toISOString()}\n${reason}\n`, 'utf8');
  return logPath;
}

function closeLogFd(logFd) {
  if (logFd === null || logFd === undefined) return;
  try { fs.closeSync(logFd); } catch {}
}

function writeUnavailableLayer(target, headSha, logPath, reason, deps = {}) {
  if (!target || !target.worktree) return null;
  const writeLayerFn = deps.writeTestResultLayerFn || writeTestResultLayer;
  const testResultPathFn = deps.testResultPathFn || testResultPath;
  try {
    writeLayerFn(target.worktree, unavailableSlowLayer(headSha, logPath, reason));
    return testResultPathFn(target.worktree);
  } catch {
    return null;
  }
}

function declareSlowResult({ pr, repo, workspace, target, headSha, statePath, runKey }, deps = {}) {
  if (!target || !target.worktree || !headSha) return { status: 'not-attempted' };
  const declareFn = deps.declareTestResultFn || declareTestResult;
  const getPrHeadFn = deps.getPrHeadFn || getPrHead;
  const prHead = currentPrHead(pr, repo, getPrHeadFn);
  if (!prHead.ok) {
    const reason = `PR HEADを確認できないため申告をスキップしました: ${prHead.error}`;
    try {
      updateSlowRun(statePath, runKey, {
        declaration: 'failed',
        declarationError: reason,
      });
    } catch {}
    return { status: 'unavailable', reason };
  }
  if (!sameHead(prHead.headSha, headSha)) {
    const reason = `PR HEADが実行対象SHAと一致しないため申告をスキップしました: ${prHead.headSha} != ${headSha}`;
    try {
      updateSlowRun(statePath, runKey, {
        declaration: 'skipped',
        declarationError: reason,
      });
    } catch {}
    return { status: 'stale', reason };
  }
  try {
    const declared = declareFn({ pr, repo, workspace, worktree: target.worktree, headSha });
    updateSlowRun(statePath, runKey, {
      declaration: declared.ok ? 'updated' : 'failed',
      ...(declared.ok ? {} : { declarationError: declared.error }),
    });
    return { status: declared.ok ? 'updated' : 'failed' };
  } catch (error) {
    try { updateSlowRun(statePath, runKey, { declaration: 'failed', declarationError: error.message }); } catch {}
    return { status: 'failed', error: error.message };
  }
}

function finishSlowFailure({ pr, repo, workspace, target, headSha, statePath, runKey, logPath, child, reason, closeLog }, deps = {}) {
  if (child && child.pid) {
    try { killProcessTree(child.pid); } catch {}
  }
  if (closeLog) closeLog();
  const resolvedLogPath = logPath || slowLogPath(workspace, pr, headSha);
  const fallbackLayer = unavailableSlowLayer(headSha, resolvedLogPath, reason);
  let logError;
  try { appendSlowFailureLog(resolvedLogPath, reason); } catch (error) { logError = error.message; }
  const artifactPath = writeUnavailableLayer(target, headSha, resolvedLogPath, reason, deps)
    || (statePath && fs.existsSync(statePath) ? statePath : resolvedLogPath);
  const result = {
    status: 'unavailable',
    ...(headSha ? { testedHead: headSha } : {}),
    command: fallbackLayer.command,
    reason: publicTestReason(reason),
    executionLogPath: resolvedLogPath,
    artifactPath,
    statePath,
    error: reason,
    ...(logError ? { logError } : {}),
  };
  if (statePath && runKey) {
    try {
      updateSlowRun(statePath, runKey, {
        status: 'unavailable',
        completedAt: new Date().toISOString(),
        logPath: resolvedLogPath,
        result,
        ...(logError ? { logError } : {}),
      });
    } catch (error) {
      result.stateError = error.message;
    }
  }
  emitSlowResult(pr, result);
  declareSlowResult({ pr, repo, workspace, target, headSha, statePath, runKey }, deps);
  return result;
}

function finishSlowStale({ pr, workspace, target, headSha, statePath, runKey, logPath, reason }) {
  let artifactPath = statePath || logPath;
  if (target && target.worktree) {
    try { artifactPath = testResultPath(target.worktree); } catch {}
  }
  const result = {
    status: 'unavailable',
    ...(headSha ? { testedHead: headSha } : {}),
    command: publicTestCommand('slow', 'partial'),
    reason: publicTestReason(reason),
    executionLogPath: logPath,
    artifactPath,
    statePath,
    error: reason,
  };
  if (statePath && runKey) {
    try {
      updateSlowRun(statePath, runKey, {
        status: 'unavailable',
        completedAt: new Date().toISOString(),
        logPath,
        result,
      });
    } catch (error) {
      result.stateError = error.message;
    }
  }
  emitSlowResult(pr, result);
  return result;
}

function finishSlowRun({ pr, repo, workspace, target, headSha, statePath, runKey, logPath, exitCode }, deps = {}) {
  const readArtifactFn = deps.readTestResultArtifactFn || readTestResultArtifact;
  const writeLayerFn = deps.writeTestResultLayerFn || writeTestResultLayer;
  let read = readArtifactFn(target.worktree);
  const layer = read.ok && read.result.scope === 'aggregate' ? read.result.layers.slow : null;
  if (!layer || !sameHead(layer.testedHead, headSha)) {
    const fallbackReason = exitCode === 0 ? 'slow-result-missing' : 'runner-abnormal-exit';
    try {
      writeLayerFn(target.worktree, unavailableSlowLayer(
        headSha,
        logPath,
        fallbackReason,
      ));
    } catch {}
  }
  read = readArtifactFn(target.worktree);
  const finalLayer = read.ok && read.result.scope === 'aggregate' && read.result.layers.slow
    ? read.result.layers.slow : unavailableSlowLayer(headSha, logPath, 'slow-result-unavailable');
  const status = finalLayer.status === 'complete' ? finalLayer.outcome : 'unavailable';
  const result = {
    status,
    ...(finalLayer.outcome !== undefined ? { outcome: finalLayer.outcome } : {}),
    exitCode,
    testedHead: headSha,
    ...(finalLayer.tests !== undefined ? { tests: finalLayer.tests } : {}),
    ...(finalLayer.pass !== undefined ? { pass: finalLayer.pass } : {}),
    ...(finalLayer.fail !== undefined ? { fail: finalLayer.fail } : {}),
    ...(finalLayer.dynamicConcurrency ? { dynamicConcurrency: finalLayer.dynamicConcurrency } : {}),
    command: publicTestCommand(finalLayer),
    ...(finalLayer.reason ? { reason: publicTestReason(finalLayer.reason) } : {}),
    executionLogPath: finalLayer.executionLogPath || logPath,
    artifactPath: read.path || testResultPath(target.worktree),
    statePath,
  };
  try {
    updateSlowRun(statePath, runKey, { status, completedAt: new Date().toISOString(), exitCode, result });
  } catch (error) {
    result.stateError = error.message;
  }
  const declaration = declareSlowResult({ pr, repo, workspace, target, headSha, statePath, runKey }, deps);
  if (declaration.status === 'stale' || declaration.status === 'unavailable') {
    return finishSlowStale({
      pr,
      workspace,
      target,
      headSha,
      statePath,
      runKey,
      logPath,
      reason: declaration.reason,
    });
  }
  emitSlowResult(pr, result);
  return result;
}

function cleanupDetachedSlowWorktree({ scope, worktree, workspace, worktreeAdded }, deps = {}) {
  if (!scope) return;
  const unlinkJunctionsFn = deps.unlinkJunctionsFn || unlinkJunctionsAndVerify;
  const worktreeRemoveFn = deps.worktreeRemoveFn || worktreeRemove;
  const errors = [];

  // Junctions must be removed before Git or the temp-directory scope recursively
  // removes the worktree. The Git registration is removed before the owning
  // temp scope is closed so a failed test cannot leave stale worktree metadata.
  // リンクを外せたと確認できなければ、Git登録も一時ディレクトリも削除しない（Issue #737）。
  let linksVerified = !worktreeAdded;
  if (worktreeAdded) {
    try { unlinkJunctionsFn(worktree); linksVerified = true; } catch (error) { errors.push(error); }
    if (linksVerified) {
      try { worktreeRemoveFn(worktree, workspace); } catch (error) {
        errors.push(error);
        // worktreeRemove 内の再検証が失敗したら、一時ルートの再帰削除（scope.cleanup）も行わない（Issue #737）。
        if (isLinkGuardError(error)) linksVerified = false;
      }
    }
  }

  if (linksVerified) {
    try { scope.cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'slow worktree cleanup failed');
}

function recordSlowCleanupFailure(statePath, runKey, error) {
  if (!statePath || !runKey) return;
  try {
    updateSlowRun(statePath, runKey, {
      cleanup: {
        status: 'failed',
        error: error && error.message ? error.message : String(error),
      },
    });
  } catch {}
}

async function executeSlowChild({ target, logPath, childEnv, onSpawn }, deps = {}) {
  const spawnFn = deps.spawnFn || spawn;
  const waitChildExitFn = deps.waitChildExitFn || waitChildExit;
  let logFd;
  let child;
  const closeLog = () => {
    closeLogFd(logFd);
    logFd = null;
  };
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    logFd = fs.openSync(logPath, 'a');
    child = spawnFn(process.execPath, [path.join(__dirname, 'run-tests.js'), '--workspace', target.worktree, 'slow'], {
      cwd: target.worktree,
      env: childEnv,
      stdio: ['pipe', logFd, logFd],
    });
    if (onSpawn) onSpawn(child);
    const exitCode = await waitChildExitFn({
      child,
      timeoutMs: SLOW_TEST_TIMEOUT_MS,
      onCleanup: closeLog,
    });
    closeLog();
    return { exitCode, child: null, closeLog };
  } catch (error) {
    closeLog();
    error.child = child;
    throw error;
  }
}

function recordHeadUnavailable({ pr, repo, workspace, reason }, deps = {}) {
  const statePath = slowStatePath(workspace, pr);
  let reservation;
  try {
    reservation = reserveSlowRun(workspace, pr, null);
  } catch (error) {
    return finishSlowFailure({
      pr, repo, workspace, statePath, reason: `${reason}; state reservation failed: ${error.message}`,
    }, deps);
  }
  if (!reservation.reserved) {
    const result = reservation.existing.result || {
      status: reservation.existing.status,
      artifactPath: statePath,
      statePath,
      executionLogPath: reservation.existing.logPath || slowLogPath(workspace, pr, null),
    };
    emitSlowResult(pr, result);
    return result;
  }
  return finishSlowFailure({
    pr,
    repo,
    workspace,
    statePath: reservation.statePath,
    runKey: reservation.runKey,
    reason,
  }, deps);
}

async function runSlowTest({ pr, issue, repo, workspace, headSha }, deps = {}) {
  let statePath;
  const runKey = headSha || SLOW_UNKNOWN_HEAD_KEY;
  let target;
  let worktreeDir;
  let worktreeAdded = false;
  let tempScope;
  let logPath;
  let child;
  let closeLog;
  let result;
  try {
    statePath = slowStatePath(workspace, pr);
    const reservation = reserveSlowRun(workspace, pr, headSha, undefined, { issue, repo });
    if (!reservation.reserved) {
      const result = reservation.existing.result || {
        status: reservation.existing.status,
        ...(headSha ? { testedHead: headSha } : {}),
        artifactPath: statePath,
        statePath,
        executionLogPath: reservation.existing.logPath,
      };
      process.stdout.write(`SLOW_TEST_ALREADY_RECORDED:${JSON.stringify({ pr: String(pr), layer: 'slow', ...(headSha ? { testedHead: headSha } : {}), status: reservation.existing.status })}\n`);
      return result;
    }
    if (deps.onReserved) deps.onReserved({ pr: String(pr), layer: 'slow', testedHead: headSha });
    const resolveWorktreeFn = deps.resolveSlowWorktreeFn || resolveSlowWorktree;
    const resolveHeadFn = deps.resolveGitHeadFn || resolveGitHead;
    let existingTarget = null;
    try { existingTarget = resolveWorktreeFn(workspace, issue); } catch {}
    if (existingTarget && existingTarget.worktree) {
      let localHead = '';
      try { localHead = resolveHeadFn(existingTarget.worktree); } catch {}
      if (sameHead(localHead, headSha)) target = existingTarget;
    }

    if (!target) {
      const createTempDirScopeFn = deps.createTempDirScopeFn || createTempDirScope;
      const worktreeAddDetachedFn = deps.worktreeAddDetachedFn || worktreeAddDetached;
      const linkNodeModulesFn = deps.linkNodeModulesFn || linkNodeModules;
      tempScope = createTempDirScopeFn();
      const tempRoot = tempScope.mkdtemp(SLOW_WORKTREE_PREFIX);
      worktreeDir = path.join(tempRoot, 'worktree');
      worktreeAddDetachedFn(worktreeDir, headSha, workspace);
      worktreeAdded = true;
      // Keep the created worktree as the failure target before dependency
      // preparation. A setup failure must still produce an unavailable layer
      // and declaration from this same SHA-pinned worktree.
      target = { worktree: worktreeDir };
      const localHead = resolveHeadFn(worktreeDir);
      if (!sameHead(localHead, headSha)) {
        throw new Error(`PR HEADとslow対象detached worktreeのHEADが不一致です: ${localHead || '(empty)'} != ${headSha}`);
      }
      let nmResult;
      try { nmResult = linkNodeModulesFn(worktreeDir, workspace); } catch (error) {
        throw new Error(`node_modules の junction 作成に失敗しました: ${error.message}`);
      }
      if (!nmResult || !Array.isArray(nmResult.missing)) {
        throw new Error('node_modules の junction 作成結果が不正です');
      }
      if (nmResult.missing.length > 0) {
        throw new Error(`node_modules の junction 作成に失敗しました: ${nmResult.missing.join(', ')}`);
      }
    }

    logPath = slowLogPath(target.worktree, pr, headSha);
    updateSlowRun(statePath, runKey, { worktree: target.worktree, logPath });
    const childLiveness = processLiveness.createChildLivenessEnv({
      env: {
        ...process.env,
        GH_MAESTRO_WORKSPACE: target.worktree,
      GH_MAESTRO_RUNTIME_WORKSPACE: workspace,
      GH_MAESTRO_TEST_ACTOR: 'poll-pr',
      GH_MAESTRO_TEST_LOG_PATH: logPath,
      },
      workspace,
      kind: 'slow-test',
      name: `${pr}:${headSha}`,
    });
    const childEnv = childLiveness.env;
    const childResult = await executeSlowChild({
      target,
      logPath,
      childEnv,
      onSpawn: (spawned) => {
        child = spawned;
        let identity = { pid: null, resourceKey: null, instanceId: null };
        if (spawned && spawned.pid) {
          const checker = deps.liveness || processLiveness;
          identity = checker.writeRef({}, checker.captureProcess(spawned.pid, childLiveness));
        }
        updateSlowRun(statePath, runKey, { ...identity, logPath });
      },
    }, deps);
    child = childResult.child;
    closeLog = childResult.closeLog;
    let finalLocalHead = '';
    try { finalLocalHead = resolveHeadFn(target.worktree); } catch {}
    if (!sameHead(finalLocalHead, headSha)) {
      result = finishSlowStale({
        pr,
        workspace,
        target,
        headSha,
        statePath,
        runKey,
        logPath,
        reason: `slow対象worktreeのHEADが実行中に変更されました: ${finalLocalHead || '(empty)'} != ${headSha}`,
      });
    } else {
      const getPrHeadFn = deps.getPrHeadFn || getPrHead;
      const prHead = currentPrHead(pr, repo, getPrHeadFn);
      if (!prHead.ok) {
        result = finishSlowStale({
          pr,
          workspace,
          target,
          headSha,
          statePath,
          runKey,
          logPath,
          reason: `PR HEADを再確認できません: ${prHead.error}`,
        });
      } else if (!sameHead(prHead.headSha, headSha)) {
        result = finishSlowStale({
          pr,
          workspace,
          target,
          headSha,
          statePath,
          runKey,
          logPath,
          reason: `PRのHEADが実行中に変更されました: ${prHead.headSha} != ${headSha}`,
        });
      } else {
        result = finishSlowRun({
          pr, repo, workspace, target, headSha, statePath, runKey, logPath, exitCode: childResult.exitCode,
        }, deps);
      }
    }
  } catch (error) {
    result = finishSlowFailure({
      pr,
      repo,
      workspace,
      target,
      headSha,
      statePath,
      runKey,
      logPath,
      child: error.child || child,
      closeLog,
      reason: error && error.message ? error.message : 'slow-run-failed',
    }, deps);
  } finally {
    if (tempScope) {
      try {
        cleanupDetachedSlowWorktree({
          scope: tempScope,
          worktree: worktreeDir,
          workspace,
          worktreeAdded,
        }, deps);
      } catch (error) {
        recordSlowCleanupFailure(statePath, runKey, error);
      }
    }
  }
  return result;
}


/**
 * gh 経由でPRのベースブランチ名を取得する。
 * @param {string} pr
 * @param {string} repo
 * @returns {string} ベースブランチ名、取得失敗時は空文字列
 */
function getPrBaseBranch(pr, repo) {
  const r = spawnSync('gh', ['pr', 'view', pr, '--repo', repo,
    '--json', 'baseRefName', '-q', '.baseRefName'], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.error('poll-pr: PR #' + pr + ' のベースブランチ取得に失敗しました（gh pr view）: ' + (r.stderr || '').toString().trim());
    return '';
  }
  return (r.stdout || '').trim();
}

/**
 * gh 経由でPRの state を取得する。
 * @param {string} pr
 * @param {string} repo
 * @returns {string} PR状態（'OPEN'|'CLOSED'|'MERGED' 等）。取得失敗時は空文字列（fail-closed）
 */
function getPrState(pr, repo) {
  const r = spawnSync('gh', ['pr', 'view', pr, '--repo', repo,
    '--json', 'state', '-q', '.state'], { encoding: 'utf8' });
  if (r.status !== 0) {
    console.error('poll-pr: PR #' + pr + ' の状態取得に失敗しました（gh pr view）: ' + (r.stderr || '').toString().trim());
    return '';
  }
  return (r.stdout || '').trim();
}

/**
 * poll-reviews.js 終了後の続行判断（純粋関数）。
 *
 * 却下・キャンセルで CLOSED された PR はマージ待ちではないため、新 PR 検出（findPR）へ復帰する。
 * ただし復帰できるのは、子プロセス（poll-reviews.js）が正常終了（exit 0）した場合に限る。
 * 子が非ゼロ終了・シグナル終了（SIGKILL等）した場合は、SIGKILLでは子自身の exit 通知が実行
 * できず監視停止が誰にも届かないため、PR状態に関わらず親も exit に倒して異常を表面化させる
 * （Issue #289 受け入れ条件3）。親が非ゼロで終了することで、親自身の exit 通知
 * （notifyWatchdogExit）が監視停止を待機側へ届ける。
 * それ以外（MERGED 含む）はプロセスを終了する。状態が取得できない空文字列は fail-closed で
 * exit に倒す（poll-reviews の異常終了を勝手に新PR監視で隠蔽しない。異常は exit 通知で表面化する）。
 *
 * @param {string} prState PRのstate（空文字列は取得失敗）
 * @param {number} exitCode poll-reviews.js の終了コード（0 は正常終了）
 * @returns {'resume' | 'exit'}
 */
function resolvePostReviewDecision(prState, exitCode) {
  if (exitCode !== 0) return 'exit';
  return prState === 'CLOSED' ? 'resume' : 'exit';
}

/**
 * MERGED確認時の打刻とスナップショット投稿。両方ともbest-effortで、
 * poll-pr本体の終了判断・終了コードには影響させない。
 */
function recordMergeAndSnapshot({ prState, issue, pr, repo, workspace, exitCode }, deps = {}) {
  if (prState !== 'MERGED') return { merged: false };
  const recordCycleEventFn = deps.recordCycleEventFn || recordCycleEvent;
  const postCycleSnapshotFn = deps.postCycleSnapshotFn || postCycleSnapshot;
  const writeStderrFn = deps.writeStderrFn || null;
  const warnings = [];
  try {
    const eventResult = writeStderrFn
      ? recordCycleEventFn(workspace, issue, 'merged', { pr }, {
        warnFn: (error) => {
          const reason = error && error.message ? error.message : String(error);
          writeStderrFn(`poll-pr: cycle-metrics の記録に失敗しました (issue=${issue}, event=merged): ${reason}\n`);
        },
      })
      : recordCycleEventFn(workspace, issue, 'merged', { pr });
    if (eventResult && eventResult.ok === false) {
      const reason = eventResult.error && eventResult.error.message
        ? eventResult.error.message
        : String(eventResult.error || 'unknown error');
      warnings.push(`merged event: ${reason}`);
    }
  } catch (error) {
    warnings.push(`merged event: ${error.message}`);
    if (writeStderrFn) {
      writeStderrFn(`poll-pr: cycle-metrics の記録に失敗しました (issue=${issue}, event=merged): ${error.message}\n`);
    }
  }
  try {
    const snapshotResult = postCycleSnapshotFn({ issue, pr, repo, workspace }, deps.snapshotDeps || {});
    if (snapshotResult && snapshotResult.ok === false) {
      const reason = snapshotResult.error || 'unknown error';
      warnings.push(`cycle snapshot: ${reason}`);
      if (writeStderrFn) {
        writeStderrFn(`poll-pr: cycle snapshot の投稿に失敗しました (issue=${issue}, pr=${pr}): ${reason}\n`);
      }
    }
  } catch (error) {
    warnings.push(`cycle snapshot: ${error.message}`);
    if (writeStderrFn) {
      writeStderrFn(`poll-pr: cycle snapshot の投稿に失敗しました (issue=${issue}, pr=${pr}): ${error.message}\n`);
    }
  }
  return { merged: true, exitCode, warnings };
}

/**
 * PR検出時にベースブランチの不一致を検出する（純粋関数）。
 * @param {string} expectedBaseBranch --base-branch で指定された想定ブランチ
 * @param {string} actualBaseBranch   PRの実際のベースブランチ
 * @param {string} pr                 PR番号
 * @returns {string|null} 不一致時は PR_BASE_MISMATCH 行、一致時は null
 */
function formatBaseBranchMismatch(expectedBaseBranch, actualBaseBranch, pr) {
  if (!expectedBaseBranch) return null;
  // 実際のベースブランチが取得できない場合は (unknown) として報告（fail-closed）
  if (!actualBaseBranch) return 'PR_BASE_MISMATCH:' + pr + ':' + expectedBaseBranch + ':(unknown)';
  if (expectedBaseBranch === actualBaseBranch) return null;
  return 'PR_BASE_MISMATCH:' + pr + ':' + expectedBaseBranch + ':' + actualBaseBranch;
}

function checkSummarySignature(checks) {
  return JSON.stringify(checks.map(({ kind, name, state, detailsUrl }) => ({
    kind, name, state, detailsUrl,
  })).sort((a, b) => `${a.kind}\0${a.name}\0${a.state}\0${a.detailsUrl}`
    .localeCompare(`${b.kind}\0${b.name}\0${b.state}\0${b.detailsUrl}`)));
}

function createPrChecksMonitor({ pr, repo, intervalMs }, deps = {}) {
  const queryPrChecksFn = deps.queryPrChecksFn || queryPrChecks;
  const writeStdoutFn = deps.writeStdoutFn || ((text) => process.stdout.write(text));
  const setIntervalFn = deps.setIntervalFn || setInterval;
  const clearIntervalFn = deps.clearIntervalFn || clearInterval;
  const failedNotifications = new Map();
  const completedNotifications = new Map();
  const emptyNotifications = new Set();
  let lastUnavailable = '';
  let inFlight = null;
  let queuedHeadSha = '';
  let latestExpectedHeadSha = '';
  let timer = null;
  let stopped = false;

  function emitUnavailable(error, expectedHeadSha) {
    const detail = typeof error === 'string' && error ? error : 'チェック結果の取得に失敗しました';
    const signature = `${expectedHeadSha || ''}\0${detail}`;
    if (signature === lastUnavailable) return;
    lastUnavailable = signature;
    writeStdoutFn(`CI_CHECKS_UNAVAILABLE:${JSON.stringify({
      pr: String(pr),
      headSha: expectedHeadSha || null,
      error: detail,
    })}\n`);
  }

  function reportResult(result, expectedHeadSha) {
    if (!result || result.ok !== true) {
      emitUnavailable(result && result.error, expectedHeadSha);
      return;
    }
    if (typeof result.headSha !== 'string' || !SHA_RE.test(result.headSha)
        || !Array.isArray(result.checks)) {
      emitUnavailable('チェック結果の形式が不正です', expectedHeadSha);
      return;
    }
    if (expectedHeadSha && !sameHead(result.headSha, expectedHeadSha)) return;
    lastUnavailable = '';

    const headKey = result.headSha.toLowerCase();
    if (result.checks.length === 0) {
      if (!emptyNotifications.has(headKey)) {
        emptyNotifications.add(headKey);
        writeStdoutFn(`CI_CHECKS_EMPTY:${JSON.stringify({ pr: String(pr), headSha: result.headSha })}\n`);
      }
      return;
    }

    const failures = result.checks.filter(check => check && check.state === 'failure');
    const knownFailures = failedNotifications.get(headKey) || new Set();
    const newFailures = failures.filter((check) => {
      const key = `${check.kind || ''}\0${check.name}\0${check.detailsUrl}`;
      if (knownFailures.has(key)) return false;
      knownFailures.add(key);
      return true;
    });
    failedNotifications.set(headKey, knownFailures);
    if (newFailures.length > 0) {
      writeStdoutFn(`CI_CHECK_FAILED:${JSON.stringify({
        pr: String(pr),
        headSha: result.headSha,
        checks: newFailures.map(({ kind, name, state, detailsUrl }) => ({ kind, name, state, detailsUrl })),
      })}\n`);
    }

    const allCompleted = result.allCompleted === true
      && result.hasRunning !== true
      && !result.checks.some(check => check && check.state === 'running');
    if (!allCompleted) return;
    const signature = checkSummarySignature(result.checks);
    if (completedNotifications.get(headKey) === signature) return;
    completedNotifications.set(headKey, signature);
    writeStdoutFn(`CI_CHECKS_COMPLETE:${JSON.stringify({
      pr: String(pr),
      headSha: result.headSha,
      checks: result.checks.map(({ kind, name, state, detailsUrl }) => ({ kind, name, state, detailsUrl })),
    })}\n`);
  }

  function request(expectedHeadSha = '') {
    if (stopped) return Promise.resolve();
    if (expectedHeadSha) latestExpectedHeadSha = expectedHeadSha;
    if (inFlight) {
      if (expectedHeadSha) queuedHeadSha = expectedHeadSha;
      return inFlight;
    }

    const requestHeadSha = expectedHeadSha || latestExpectedHeadSha;
    const task = Promise.resolve()
      .then(() => queryPrChecksFn({ pr, repo }))
      .then(result => reportResult(result, latestExpectedHeadSha || requestHeadSha))
      .catch((error) => {
        // PR_PUSH後に前のHEAD向け照会が失敗しても、新HEADの取得失敗とは報告しない。
        if (latestExpectedHeadSha && latestExpectedHeadSha !== requestHeadSha) return;
        emitUnavailable(error && error.message, latestExpectedHeadSha || requestHeadSha);
      });
    const tracked = task.finally(() => {
      if (inFlight === tracked) inFlight = null;
      const nextHeadSha = queuedHeadSha;
      queuedHeadSha = '';
      if (!stopped && nextHeadSha) void request(nextHeadSha);
    });
    inFlight = tracked;
    return tracked;
  }

  function start() {
    void request();
    timer = setIntervalFn(() => { void request(); }, intervalMs);
  }

  async function stop() {
    stopped = true;
    queuedHeadSha = '';
    if (timer !== null) clearIntervalFn(timer);
    timer = null;
    if (inFlight) await inFlight;
  }

  return { start, request, stop };
}

/**
 * PR検出からレビュー監視終了までの制御ループ。
 *
 * CLIのライフサイクル／外部境界を依存性として受け取れるようにし、PR検出・
 * PR_PUSH・slowの重複抑止・完了待ちを、実際の制御接続のままテストできるようにする。
 * @param {{issue:string|number,repo:string,workspace:string,baseBranch?:string,noReviewManager?:boolean,noReviewEvents?:boolean,intervalMs?:number,intervalArg?:string,enablePrChecksMonitoring?:boolean}} params
 * @param {object} [deps]
 * @returns {Promise<{exitCode:number}>}
 */
/**
 * workspace のテスト層宣言に slow 層があるかを返す。
 * 宣言を解決できない（config が壊れている等）ときは true を返す。slow を起動して
 * unavailable として結果に残し、宣言の不備を人間に見える形で表に出すため。
 * @param {string} workspace
 * @param {{resolveTestConfigFn?:Function}} [deps]
 * @returns {boolean}
 */
function isSlowLayerDeclared(workspace, deps = {}) {
  const resolveTestConfigFn = deps.resolveTestConfigFn || resolveTestConfig;
  let config;
  try { config = resolveTestConfigFn({ workspace }); } catch { return true; }
  if (!config || !config.layers) return true;
  return Object.prototype.hasOwnProperty.call(config.layers, 'slow');
}

async function runPollPr(params, deps = {}) {
  const {
    issue,
    repo,
    workspace,
    baseBranch,
    noReviewManager = false,
    noReviewEvents = false,
    pluginMonitor = false,
    intervalMs = 30 * 1000,
    intervalArg,
    enablePrChecksMonitoring = true,
  } = params;
  const checkParentFn = deps.checkParentFn || (() => true);
  const findPrFn = deps.findPrFn || (() => findReviewablePr({ repo, issue }));
  const getPrHeadFn = deps.getPrHeadFn || getPrHead;
  const queryPrChecksFn = deps.queryPrChecksFn || queryPrChecks;
  const getPrBaseBranchFn = deps.getPrBaseBranchFn || getPrBaseBranch;
  const startReviewManagerFn = deps.startReviewManagerFn || startReviewManager;
  const spawnPollReviewsFn = deps.spawnPollReviewsFn || spawnPollReviews;
  const getPrStateFn = deps.getPrStateFn || getPrState;
  const recordMergeAndSnapshotFn = deps.recordMergeAndSnapshotFn || recordMergeAndSnapshot;
  const cleanupFn = deps.cleanupFn || (() => {});
  const runSlowTestFn = deps.runSlowTestFn || runSlowTest;
  const recordHeadUnavailableFn = deps.recordHeadUnavailableFn || recordHeadUnavailable;
  const writeStdoutFn = deps.writeStdoutFn || ((text) => process.stdout.write(text));
  const writeStderrFn = deps.writeStderrFn || ((text) => process.stderr.write(text));
  const sleepFn = deps.sleepFn || ((ms) => new Promise(resolve => setTimeout(resolve, ms)));
  const slowTestDeps = deps.slowTestDeps || {};
  const lightweightPr = noReviewManager && noReviewEvents;
  const isSlowLayerDeclaredFn = deps.isSlowLayerDeclaredFn || (() => isSlowLayerDeclared(workspace));
  // slow を宣言していないプロジェクトで起動すると run-tests.js が未知の層として失敗し、
  // その unavailable がテスト申告に混ざって full だけで GREEN の PR を NONE に見せる。
  const runsSlowLayer = !lightweightPr && isSlowLayerDeclaredFn();

  // 前回の poll-pr が監視の途中で失われた場合、slow worker の PIDが既に無い
  // running レコードを開始直後に確定する。軽量経路ではslow結果を生成・通知しない。
  if (!lightweightPr) {
    recoverOrphanedSlowRuns(workspace, {
      ...slowTestDeps,
      writeStdoutFn,
    });
  }

  const pendingSlowTests = new Set();
  const slowQueues = new Map();

  function queueSlowTask(pr, operation) {
    const queueKey = String(pr);
    const previous = slowQueues.get(queueKey) || Promise.resolve();
    const task = previous.catch(() => {}).then(operation);
    slowQueues.set(queueKey, task);
    pendingSlowTests.add(task);
    const remove = () => {
      pendingSlowTests.delete(task);
      if (slowQueues.get(queueKey) === task) slowQueues.delete(queueKey);
    };
    task.then(remove, remove);
    return task;
  }

  function launchSlowTest(pr, suppliedHeadSha) {
    const headResult = suppliedHeadSha
      ? { ok: true, headSha: suppliedHeadSha }
      : currentPrHead(pr, repo, getPrHeadFn);
    if (!headResult.ok) {
      queueSlowTask(pr, () => recordHeadUnavailableFn({
        pr,
        repo,
        workspace,
        reason: `pr-head-unavailable: ${headResult.error}`,
      }, slowTestDeps));
      return;
    }
    queueSlowTask(pr, () => runSlowTestFn(
      { pr, issue, repo, workspace, headSha: headResult.headSha },
      {
        ...slowTestDeps,
        onReserved: (event) => {
          writeStdoutFn(`SLOW_TEST_STARTED:${JSON.stringify({ pr: String(pr), layer: 'slow', testedHead: event.testedHead })}\n`);
          if (slowTestDeps.onReserved) slowTestDeps.onReserved(event);
        },
      },
    ));
  }

  while (true) {
    if (!checkParentFn()) {
      writeStderrFn('poll-pr: parent stdin reached EOF — exiting\n');
      cleanupFn();
      return { exitCode: 0 };
    }

    const pr = findPrFn();
    if (!pr) {
      await sleepFn(intervalMs);
      continue;
    }

    if (baseBranch) {
      const actualBase = getPrBaseBranchFn(pr, repo);
      const mismatch = formatBaseBranchMismatch(baseBranch, actualBase, pr);
      if (mismatch) writeStdoutFn(mismatch + '\n');
    }

    writeStdoutFn(`PR_DETECTED:${pr}\n`);
    if (runsSlowLayer) launchSlowTest(pr);
    const checksMonitor = enablePrChecksMonitoring && !lightweightPr
      ? createPrChecksMonitor({ pr, repo, intervalMs }, {
        queryPrChecksFn,
        writeStdoutFn,
        setIntervalFn: deps.setIntervalFn,
        clearIntervalFn: deps.clearIntervalFn,
      })
      : { start() {}, request() { return Promise.resolve(); }, async stop() {} };

    if (!noReviewManager) {
      const claim = claimReviewManagerLaunch(workspace, pr);
      if (!claim.claimed) {
        writeStdoutFn(`REVIEW_MANAGER_ALREADY_CLAIMED:${pr}\n`);
      } else {
        const reviewStatus = startReviewManagerFn(pr, repo, workspace, issue);
        writeStdoutFn(`${reviewStatus}:${pr}\n`);
      }
    }

    checksMonitor.start();

    let exitCode;
    try {
      exitCode = await spawnPollReviewsFn(
        pr,
        workspace,
        intervalArg || String(Math.round(intervalMs / 1000)),
        (line) => {
          const pushedHead = parsePrPushLine(line);
          if (pushedHead && !lightweightPr) {
            if (runsSlowLayer) launchSlowTest(pr, pushedHead);
            void checksMonitor.request(pushedHead);
          }
        },
        { noReviewEvents },
      );
    } finally {
      await checksMonitor.stop();
    }
    if (pendingSlowTests.size > 0) await Promise.all([...pendingSlowTests]);

    const prState = getPrStateFn(pr, repo);
    recordMergeAndSnapshotFn({ prState, issue, pr, repo, workspace, exitCode }, { writeStderrFn });
    if (resolvePostReviewDecision(prState, exitCode) === 'resume') {
      writeStdoutFn(`PR_CLOSED_RESUMED:${pr}\n`);
      continue;
    }
    cleanupFn(exitCode);
    return { exitCode };
  }
}

module.exports = {
  cleanupDetachedSlowWorktree,
  findReviewablePr,
  getPrHead,
  getPrBaseBranch,
  formatBaseBranchMismatch,
  checkSummarySignature,
  createPrChecksMonitor,
  getPrState,
  resolvePostReviewDecision,
  recordMergeAndSnapshot,
  spawnPollReviews,
  parsePrPushLine,
  slowStatePath,
  isSlowLayerDeclared,
  reserveSlowRun,
  resolveSlowWorktree,
  recoverOrphanedSlowRuns,
  runSlowTest,
  recordHeadUnavailable,
  reviewManagerClaimPath,
  claimReviewManagerLaunch,
  runPollPr,
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  let values, rest;
  try {
    ({ values, rest } = parseFlags(argv, {
      flags: { '--workspace': {}, '--base-branch': {} },
      booleans: ['--no-review-manager', '--no-review-events', '--plugin-monitor', '--help', '-h'],
      // issue（必須）と interval（任意）の2つまで。未知フラグ・余剰位置引数はパーサ側で拒否される
      // （Issue #14 / argv-parsing-pitfalls）。
      positionals: { min: 1, max: 2 },
    }));
  } catch (err) {
    if (err.name !== 'ArgsValidationError') throw err;
    if (err.helpRequested) {
      console.log(USAGE);
      process.exit(0);
    }
    for (const e of err.errors) console.error(`poll-pr: ${e.message}`);
    console.error(USAGE);
    process.exit(1);
  }

  if (values['--help'] || values['-h']) {
    console.log(USAGE);
    process.exit(0);
  }

  const workspaceArg = values['--workspace'];
  const baseBranch = values['--base-branch'];
  const noReviewManager = values['--no-review-manager'] === true;
  const noReviewEvents = values['--no-review-events'] === true;
  const pluginMonitor = values['--plugin-monitor'] === true;

  const [issue, intervalArg] = rest;

  const interval = parseInt(intervalArg || '30') * 1000;

  const repoResult = resolveRepo({ workspace: workspaceArg });
  if (!repoResult.ok) {
    console.error(`poll-pr: ${repoResult.error}`);
    process.exit(1);
  }
  const { workspacePath: workspace, repo } = repoResult;

  // ── ライフサイクル管理 ─────────────────────────────────────────────────

  const checkParent = processLiveness.watchParent();

  // PID registry に自己登録
  registerProcess(workspace, { script: 'poll-pr.js' });

  // cleanup: registry 解除 + exit
  function cleanup(code = 0) {
    lifecycleCleanup(workspace);
    process.exit(code);
  }

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  // 異常終了（非ゼロexit）を orchestrator へ通知する（Issue #289 受け入れ条件3）。
  // 正常終了（exit 0: SIGINT/SIGTERM/親セッション消滅/MERGED/CLOSED）では何もしない。
  // process.on('exit') は同期コードしか実行できないため、共有ヘルパーは spawnSync で
  // 同期投稿する（best-effort・throwしない）。
  // 通知先は手元にあるこの監視対象 Issue を明示する。workers.json の先頭ワーカー推測
  // フォールバックに落とすと、別 Issue へ誤配送されたり宛先不明で破棄されたりして
  // 監視停止が待機側へ届かない（Issue #289 レビュー指摘）。orchestrator に確実に届ける。
  process.on('exit', () => { notifyWatchdogExit({ workspace, scriptName: 'poll-pr.js', issue }); });
  runPollPr({
    issue,
    repo,
    workspace,
    baseBranch,
    noReviewManager,
    noReviewEvents,
    pluginMonitor,
    intervalMs: interval,
    intervalArg: intervalArg || '30',
  }, {
    checkParentFn: checkParent,
    cleanupFn: cleanup,
  }).catch((error) => {
    console.error(`poll-pr: ${error.message}`);
    cleanup(1);
  });
}
