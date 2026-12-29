'use strict';
// worker-delivery.js — ワーカーの Issue に届いたメッセージの配送と、ワーカー／Review Manager の
// 状態の見回り。msg-poll.js の orchestrator plugin monitor が1回の巡回ごとに呼ぶ。
//
// 1回の巡回は2段に分かれる:
//   prepare(): 配送状態とワーカーの生死を調べ、必要なコメントの範囲を返す
//   execute(): 取得済みのコメントで配送と検知を行う
// コメントの取得は呼び出し元が Issue ごとに1回だけ行う（issue-comment-snapshot.js）。
// 生死を取得の前に調べるのは、取得と判定の間に報告して終了したワーカーを
// 「未報告の停止」と誤って通知しないためである。
//
// 信頼性:
//   - 配送状態（cursor.json: since / seenIds / deliveredIds / pendingDeliveries）の永続化
//   - 起動の前に予定（inFlightDelivery）を保存し、起動の事実は shim が起動記録へ書く。
//     予定が残ったまま止められても、指示を失わず二重に配送しない（launch-receipt.js）
//   - 配送失敗時の指数バックオフリトライ（最大5回）と、断念時の orchestrator 通知
//   - resume直後の生存確認
//
// require されるだけのモジュール（CLIエントリポイントなし）のため --help 対象外
// （skill-asset-help ルール準拠）。

const fs = require('fs');
const path = require('path');
const { normalizeWorkerEntry } = require('./worker-entry');
const { resolveAgentConfig } = require('./resolve-config');
const { resolveAdapter } = require('./inbox-adapters');
const { buildAgentResumeCommandArgs, selectAgentConfigForModelPhase } = require('./agent-launch');
const { launchAgentHeadless, workerLogPath } = require('./headless-launch');
const { buildWorkerEnv } = require('./worker-env');
const { readWorkersRaw, updateWorkerProcess } = require('./workers-registry');
const { deriveRoleFromSkill, buildReviewManagerLaunchSpec } = require('./worker-factory');
const { recordCycleEvent, readCycleEvents, workerProjection, sameStartInstant } = require('./cycle-metrics');
const { observeWorker } = require('./worker-liveness');
const processLiveness = require('./process-liveness');
const { recordResidentNotification } = require('./resident-audit');
const { parseMarker } = require('./message-marker');
const { getReportStatusSinceStart, formatElapsedTime } = require('./worker-report-check');
const { atomicWriteJson } = require('./atomic-write');
const { readContract, clearContract } = require('./response-contract');
const { readModelPhase, writeModelPhase, modelPhasePath } = require('./model-phase');
const { createWriteFailureMonitor } = require('./write-failure-warning');
const closedPrGuard = require('./closed-pr-guard');
const { ARTIFACTS, legacyWorkerOwner, recordPath, recordRoot } = require('./record-paths');
const { inspectRunningReviewManager, reviewManagerStartingPath } = require('./running-review-managers');
const { reviewArtifactPath } = require('./review-manager-paths');
const { inspectReviewManagerResult } = require('./review-manager-generation');
const { addRequirement, filterSince } = require('./issue-comment-snapshot');
const { readReceipt, cancelOrRead } = require('./launch-receipt');
const { isMigrationInProgress } = require('./migration-marker');

// テスト注入。既定は実装。
let _parentLiveness = processLiveness;
let _recordCycleEvent = recordCycleEvent;

// ── 定数 ──────────────────────────────────────────────────────────────────

const MAX_SEEN_IDS = 200;
const MAX_RETRIES = 5;
const RETRY_BASE_DELAY_MS = 10000;
const DEFAULT_HANG_THRESHOLD_MS = 20 * 60 * 1000; // 20分
const STALE_REPORT_GRACE_MS = 10 * 1000;
// ── ワーカー生存確認（テストで注入可能） ──────────────────────────────────

let _observeWorker = observeWorker;

// resume直後の生存確認までの待機（テストで注入可能）。
let _sleep = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

// resume 直後にプロセスが即死していないかを確認するまでの猶予。
const RESUME_LIVENESS_GRACE_MS = 2000;

function observeWorkerState(entry, workerName = null) {
  const source = workerName ? `workers.json#${workerName}` : null;
  const state = _observeWorker(entry.rawProcessEntry ?? entry, { source });
  if (state !== 'alive' && state !== 'dead' && state !== 'unknown') {
    throw new Error(`worker-liveness returned an invalid state: ${String(state)}`);
  }
  return state;
}

// orchestrator への通知（テストで注入可能）。監査イベントに記録し、受信監視が次の巡回で
// RESIDENT_NOTIFICATION として出力する。
let _notifyOrchestrator = ({ workspace, issue, body }) => {
  recordResidentNotification({ workspace, source: 'worker-delivery', issue, body });
  return { status: 0, stdout: '', stderr: '' };
};

function isValidTimestampString(value) {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}

function findLatestMatchingProjectedRun(events, { workerName, pid, startTime }) {
  const runs = workerProjection(events);
  const validStartTime = isValidTimestampString(startTime) ? startTime : null;
  let matched = null;
  for (const run of runs) {
    if (run.workerName !== workerName) continue;
    if (run.pid == null || Number(run.pid) !== Number(pid)) continue;
    if (validStartTime && (!run.startTime || !sameStartInstant(run.startTime, validStartTime))) continue;
    matched = run;
  }
  return matched;
}

function recordDetectedWorkerStop({ workspace, issue, workerName, entry, reported, stoppedAt }) {
  if (!workspace || !issue || !workerName || !entry || !entry.pid) return { ok: true, skipped: true };
  let readError = null;
  const events = readCycleEvents(workspace, issue, {
    onError: (err) => {
      if (!readError) readError = err;
    },
  });
  if (readError) return { ok: false, error: readError };

  const matchedRun = findLatestMatchingProjectedRun(events, {
    workerName,
    pid: entry.pid,
    startTime: entry.startTime,
  });
  // 既に停止記録（worker-exit-hook等）があるrunや、開始記録の無いrunには書き込まない。
  if (!matchedRun || matchedRun.stopTime != null) return { ok: true, skipped: true };

  const validStartTime = isValidTimestampString(entry.startTime) ? entry.startTime : undefined;
  let role;
  if (entry.skill) {
    try { role = deriveRoleFromSkill(entry.skill); } catch { /* ignore invalid skill */ }
  }
  const result = _recordCycleEvent(workspace, issue, 'worker-stopped', {
    workerName,
    role,
    skill: entry.skill || undefined,
    agentId: entry.agentId || undefined,
    pid: entry.pid,
    startTime: validStartTime,
    at: stoppedAt,
    abnormal: reported !== true,
  }, { warnFn: null });
  if (!result || result.ok === false) {
    return {
      ok: false,
      error: (result && result.error) || new Error('worker-stopped の記録に失敗しました'),
    };
  }
  return result;
}

// ── 状態管理 ──────────────────────────────────────────────────────────────

/**
 * Supervisor の状態ディレクトリを返す。
 * @param {string} workspace
 * @returns {string}
 */
function stateDir(workspace) {
  return recordRoot(workspace);
}

/**
 * 特定ワーカーのカーソルファイルパスを返す。
 * @param {string} workspace
 * @param {string} workerName
 * @returns {string}
 */
function cursorPath(workspace, workerName) {
  const owner = legacyWorkerOwner(workerName);
  return recordPath(workspace, { ...owner, artifact: ARTIFACTS.CURSOR });
}

const isStringArrayOfIds = (value) => Array.isArray(value) && value.every((x) => Number.isFinite(x));
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isPid = (value) => Number.isSafeInteger(value) && value > 0;
const isString = (value) => typeof value === 'string';

// pending の1件を検証する。キーはコメントID。本文（lastBody）は古い記録には無く、無くてよい。
function checkPendingDelivery([commentId, entry]) {
  const invalid = (reason) => new Error(`pendingDeliveries のキー "${commentId}": ${reason}`);
  if (!/^[1-9]\d*$/.test(commentId) || !Number.isSafeInteger(Number(commentId))) throw invalid('コメントIDではありません');
  if (!isObject(entry)) throw invalid('値がオブジェクトではありません');
  if (!Number.isSafeInteger(entry.retries) || entry.retries < 0) throw invalid('retries が0以上の整数ではありません');
  for (const field of ['lastAttempt', 'lastError', 'lastMethod', 'lastFrom', 'lastBody']) {
    if (entry[field] !== undefined && entry[field] !== null && !isString(entry[field])) throw invalid(`${field} が文字列ではありません`);
  }
  return true;
}

// cursor.json の項目ごとの型。項目が無い（または null の）場合は既定値を使う。
const CURSOR_FIELDS = Object.freeze({
  since: isString,
  seenIds: isStringArrayOfIds,
  deliveredIds: isStringArrayOfIds,
  pendingDeliveries: (value) => isObject(value) && Object.entries(value).every(checkPendingDelivery),
  hangNotifiedPid: isPid,
  hangNotifiedStartTime: isString,
  hangNotifiedAt: isString,
  staleReportPendingPid: isPid,
  staleReportPendingStartTime: isString,
  staleReportPendingCreatedAt: isString,
  staleReportNotifiedPid: isPid,
  staleReportNotifiedStartTime: isString,
  staleReportNotifiedAt: isString,
  stoppedNotifiedPid: isPid,
  stoppedNotifiedStartTime: isString,
  stoppedNotifiedAt: isString,
  reportedPid: isPid,
  reportedStartTime: isString,
  reportedCreatedAt: isString,
  inFlightDelivery: (value) => isObject(value) && Number.isFinite(value.commentId)
    && /^[A-Za-z0-9-]{1,128}$/.test(value.instanceId || '') && isString(value.startedAt),
});

function emptyCursor() {
  return {
    since: null, seenIds: [], deliveredIds: [], pendingDeliveries: {},
    hangNotifiedPid: null, hangNotifiedStartTime: null, hangNotifiedAt: null,
    staleReportPendingPid: null, staleReportPendingStartTime: null, staleReportPendingCreatedAt: null,
    staleReportNotifiedPid: null, staleReportNotifiedStartTime: null, staleReportNotifiedAt: null,
    stoppedNotifiedPid: null, stoppedNotifiedStartTime: null, stoppedNotifiedAt: null,
    reportedPid: null, reportedStartTime: null, reportedCreatedAt: null,
    inFlightDelivery: null,
  };
}

/**
 * ワーカーのカーソル状態を読み込む。ファイルが無い場合だけ初期状態を返す。
 *
 * @param {string} workspace
 * @param {string} workerName
 * @returns {object} 配送状態
 * @throws {Error} 読めない・壊れている。空として扱うと過去の指示をすべて再配送する
 */
function readCursor(workspace, workerName) {
  const cp = cursorPath(workspace, workerName);
  let raw;
  try {
    raw = fs.readFileSync(cp, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyCursor();
    throw new Error(`worker cursor の読み取りに失敗しました: ${cp}: ${error.message}`);
  }

  try {
    const parsed = JSON.parse(raw);
    if (!isObject(parsed)) throw new Error('cursorのトップレベルがオブジェクトではありません');
    const state = emptyCursor();
    for (const [field, isValid] of Object.entries(CURSOR_FIELDS)) {
      const value = parsed[field];
      if (value === undefined || value === null) continue;
      if (!isValid(value)) throw new Error(`項目 ${field} の形式が不正です`);
      state[field] = value;
    }
    return state;
  } catch (error) {
    throw new Error(`worker cursor の解析に失敗しました: ${cp}: ${error.message}`);
  }
}

function receiptPathFor(workspace, workerName, instanceId) {
  const dir = recordPath(workspace, { ...legacyWorkerOwner(workerName), artifact: ARTIFACTS.LAUNCH_RECEIPTS });
  return path.join(dir, `${instanceId}.json`);
}

/** 役目を終えた `launched` の記録を消す。`cancelled` は遅れて来る shim を止めるため残す。 */
function removeLaunchedReceipt(receiptPath) {
  try {
    if (readReceipt(receiptPath).state === 'launched') fs.unlinkSync(receiptPath);
  } catch { /* 残っても配送の判定には使われない */ }
}

/**
 * ワーカーのカーソル状態を永続化する。
 * アトミック書き込み（tmp → rename）で破損を防ぐ。
 *
 * @param {string} workspace
 * @param {string} workerName
 * @param {object} state
 */
function writeCursor(workspace, workerName, state) {
  const cp = cursorPath(workspace, workerName);
  const seenIds = state.seenIds.slice(-MAX_SEEN_IDS);
  const deliveredIds = (state.deliveredIds || []).slice(-MAX_SEEN_IDS);
  atomicWriteJson(cp, {
    since: state.since,
    seenIds,
    deliveredIds,
    pendingDeliveries: state.pendingDeliveries || {},
    hangNotifiedPid: typeof state.hangNotifiedPid === 'number' ? state.hangNotifiedPid : null,
    hangNotifiedStartTime: typeof state.hangNotifiedStartTime === 'string' ? state.hangNotifiedStartTime : null,
    hangNotifiedAt: typeof state.hangNotifiedAt === 'string' ? state.hangNotifiedAt : null,
    staleReportPendingPid: typeof state.staleReportPendingPid === 'number' ? state.staleReportPendingPid : null,
    staleReportPendingStartTime: typeof state.staleReportPendingStartTime === 'string' ? state.staleReportPendingStartTime : null,
    staleReportPendingCreatedAt: typeof state.staleReportPendingCreatedAt === 'string' ? state.staleReportPendingCreatedAt : null,
    staleReportNotifiedPid: typeof state.staleReportNotifiedPid === 'number' ? state.staleReportNotifiedPid : null,
    staleReportNotifiedStartTime: typeof state.staleReportNotifiedStartTime === 'string' ? state.staleReportNotifiedStartTime : null,
    staleReportNotifiedAt: typeof state.staleReportNotifiedAt === 'string' ? state.staleReportNotifiedAt : null,
    stoppedNotifiedPid: typeof state.stoppedNotifiedPid === 'number' ? state.stoppedNotifiedPid : null,
    stoppedNotifiedStartTime: typeof state.stoppedNotifiedStartTime === 'string' ? state.stoppedNotifiedStartTime : null,
    stoppedNotifiedAt: typeof state.stoppedNotifiedAt === 'string' ? state.stoppedNotifiedAt : null,
    reportedPid: typeof state.reportedPid === 'number' ? state.reportedPid : null,
    reportedStartTime: typeof state.reportedStartTime === 'string' ? state.reportedStartTime : null,
    reportedCreatedAt: typeof state.reportedCreatedAt === 'string' ? state.reportedCreatedAt : null,
    inFlightDelivery: state.inFlightDelivery || null,
  });
}

// ── workers.json 読み込み ─────────────────────────────────────────────────

/**
 * workers.json の内容を、正規化情報と元の process identity record の Map にする。
 * orchestrator エントリは除外する。
 *
 * @param {object|null} raw
 * @returns {Map<string, object>}
 */
function toWorkerMap(raw) {
  const map = new Map();
  if (!raw) return map;
  for (const [name, entry] of Object.entries(raw)) {
    if (name === 'orchestrator') continue;
    const normalized = normalizeWorkerEntry(entry);
    map.set(name, { ...normalized, rawProcessEntry: entry });
  }
  return map;
}

function loadWorkers(workspace) {
  return toWorkerMap(readWorkersRaw(workspace));
}

// ── 配送 ──────────────────────────────────────────────────────────────────
//
// 稼働中のプロセスへ外から入力を注入する経路は持たない。届いたかどうかを確認できない
// 不確実な手段であり、「起動基盤としてのみ使う」という設計原則にも反する。
// 配送は常にプロセスの起動/再開（resume。launchAgentHeadlessによるプロセス生成）
// のみを経路とする。稼働中（isWorkerAlive）のワーカーには一切書き込まず、
// 休止するのを待って次のスキャンサイクルでresumeする。

/**
 * 計画修正の依頼を届けてワーカーが計画用の引数で動き出した後、記録を計画中に変える。
 * 書けなければ、記録（実装中のまま）と動いているモデルが食い違うことを orchestrator に1回知らせる。
 * 依頼は届いているので、書けなくても配送の結果は変えない。通知の失敗も配送の結果を変えない。
 */
function markPlanningAfterPlanRevisionDelivered({ workspace, workerName, issue }) {
  try {
    writeModelPhase(workspace, workerName, 'planning');
    return;
  } catch (error) {
    let recordPath;
    try {
      recordPath = modelPhasePath(workspace, workerName);
    } catch (pathError) {
      recordPath = `(パスを解決できません: ${pathError.message})`;
    }
    const body = `⚠️ ワーカー "${workerName}" へ計画修正の依頼を届け、ワーカーは計画用の引数で計画を直していますが、計画中の記録を書き込めませんでした（記録ファイル: ${recordPath}、エラー: ${error.message}）。記録は実装中のままなので、このワーカーへの次の通常のメッセージは実装用の引数で再開されます。計画を直させ続けるなら、差し戻しも msg-send.js --plan-revision で送ってください。`;
    const notifyIssue = issue || (/^issue-(\d+)-/.exec(workerName)?.[1] || null);
    try {
      _notifyOrchestrator({ workspace, issue: notifyIssue, body });
    } catch {
      // 通知の失敗は配送の結果を変えない（依頼は届いている）
    }
  }
}

/**
 * 休止中（プロセス非生存）のセッション再開系ワーカーを resume() で復帰させ、メッセージを配送する。
 *
 * 全エージェントがセッション再開方式のため、configが解決できれば必ず resume を試みる。
 * config を解決できないエージェントは method: 'config-unresolvable' を返す
 * （恒久的失敗であり'pending'＝相手が稼働中で順番待ちとは区別する。Issue #173）。
 *
 * @param {object} params
 * @param {string} params.workerName
 * @param {string|null} params.agentId
 * @param {'planning'|null} [params.modelPhase] - workers.json の旧形式の modelPhase。
 *   計画中／実装中の記録（scripts/shared/model-phase.js）が無い旧形式のワーカーの読み替えにだけ使う。
 * @param {object} params.message    - { from, body }
 * @param {string} params.workspace
 * @param {string} params.homedir
 * @param {string} [params.repo] - main() が解決済みのリポジトリ名
 * @param {string|null} params.baseBranch - workers.json に永続化されたこのワーカーのPRベースブランチ。
 *   初回起動（spawn-worker.js）が登録し、resume 時に GH_MAESTRO_BASE_BRANCH として再注入する
 *   （Issue #269）。レガシーレコードでは null。
 * @param {object|null} [params.journal] - 起動の予定を保存する口。
 *   begin(record) が false を返したら起動しない
 * @returns {{ success: boolean, method: string, error?: string, receiptPath?: string }}
 */
function tryResumeAndDeliver({ workerName, agentId, skill, issue, message, workspace, homedir, baseBranch, repo, modelPhase, journal = null }) {
  let agentConfig;
  try {
    agentConfig = agentId ? resolveAgentConfig(agentId, { workspace, homedir }) : null;
  } catch {
    agentConfig = null;
  }
  if (!agentConfig) {
    // config解決の恒久的失敗は'pending'（相手が稼働中で順番待ち＝正常）と区別する。
    // 'pending'のままだとshouldRetry()のisAwaitingIdleがtrueになり無限リトライ＋通知未発火になる。
    return { success: false, method: 'config-unresolvable', error: `agentId "${agentId}" のconfigを解決できません` };
  }

  let launchAgentConfig = agentConfig;
  const isCoderRole = skill === 'gh-maestro-coder' || skill === 'gh-maestro-senior-coder';
  // coder / senior-coder のモデルは、計画中／実装中の記録（scripts/shared/model-phase.js）
  // だけで選ぶ。計画修正の依頼（msg-send.js --plan-revision。ワーカー自身または orchestrator が
  // 送る）を配送するときは計画用の引数で再開し、ワーカーの生存を確認した後に記録を計画中に
  // 変える（起動に失敗したら記録は変わらない）。記録を変えるのを送信側でなく配送側にしているのは、
  // 投稿の失敗や別 Issue への投稿で、依頼が届かないまま記録だけが変わることを防ぐため。
  // 依頼の配送でも記録を先に読むのは、壊れた記録を黙って上書き（自動修復）しないため。
  const isPlanRevisionDelivery = isCoderRole && parseMarker(message.body || '')?.kind === 'plan-revision';
  if (isCoderRole) {
    let currentPhase;
    try {
      currentPhase = readModelPhase(workspace, workerName, { legacyWorkersModelPhase: modelPhase });
    } catch (error) {
      return {
        success: false,
        method: 'resume-failed',
        error: `計画中／実装中の記録を確認できないため resume を中止しました: ${error.message}`,
      };
    }
    const launchPhase = isPlanRevisionDelivery ? 'planning' : currentPhase;
    launchAgentConfig = selectAgentConfigForModelPhase(agentConfig, launchPhase);
  }

  if (repo) {
    const closedPr = closedPrGuard.checkClosedPr({ repo, branch: workerName, cwd: workspace });
    if (closedPr.blocked) {
      const detail = closedPr.number
        ? `ブランチ "${workerName}" にはクローズ済みPR #${closedPr.number} があります。`
        : `ブランチ "${workerName}" のPR状態を確認できませんでした。`;
      return { success: false, method: 'resume-failed', error: `${detail} ${closedPr.reason || ''}`.trim() };
    }
  }

  const worktreeDir = path.join(workspace, '.gh-maestro', 'worktrees', workerName);
  if (!fs.existsSync(worktreeDir)) {
    return { success: false, method: 'resume-failed', error: `worktree ${worktreeDir} が存在しません（resume不可能）` };
  }

  let adapter;
  try {
    adapter = resolveAdapter(agentConfig);
  } catch (e) {
    return { success: false, method: 'resume-failed', error: `Adapter解決失敗: ${e.message}` };
  }

  let resumeResult;
  try {
    resumeResult = adapter.resume();
  } catch (e) {
    return { success: false, method: 'resume-failed', error: `resume()失敗: ${e.message}` };
  }

  let argv, afterLaunchText;
  try {
    ({ argv, afterLaunchText } = buildAgentResumeCommandArgs(launchAgentConfig, resumeResult.args, {
      shortPrompt: message.body || '(本文なし)',
    }));
  } catch (e) {
    return { success: false, method: 'resume-failed', error: `resume起動argv構築失敗: ${e.message}` };
  }

  // send-text-after-launch は画面への入力注入が前提であり headless では実現できない。
  // 黙って本文抜きで起動するとワーカーが指示を受け取れないままGitHubに無関係な応答を
  // 投げうるため、フェイルクローズで配送を止める。
  if (afterLaunchText) {
    return {
      success: false,
      method: 'resume-failed',
      error: `エージェント "${agentConfig.id}" は send-text-after-launch 方式ですが、headless実行では本文を渡せません`,
    };
  }

  // resumeへの応答（msg-send.js経由でのGitHub投稿）が実際に届いたかを、worker-exit-hook.js が
  // 終了後に確認できるようにする。ワーカーの標準出力はログファイルへ直接リダイレクトされて
  // いるので、そのパスと「今回のresume分がどこから始まるか」のオフセットを渡す。
  // オフセットを渡さないと、今回の実行が何も出力せずに終わったとき、前回の実行の出力を
  // 今回の応答として代理送信してしまう。
  const logPath = workerLogPath(workspace, workerName);
  let logOffset = 0;
  try {
    logOffset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
  } catch {
    logOffset = 0;
  }
  const sinceTimestamp = new Date().toISOString();

  // ── 応答契約の読み取り ──────────────────────────────────────────────────
  // orchestrator が set-response-contract.js で設定した契約があれば読み取り、
  // sinceTimestamp を注入した完全なspecをJSON文字列で onExit args 第7引数に追加する。
  // 契約のクリアは、配送試行が確定的な終着点に達したときだけ行う:
  //   - 生存確認まで成功（本関数末尾）
  //   - 5回のリトライを尽くした配送断念（runOnce の pending 再試行パス）
  // リトライ中（一時的な失敗でバックオフ中）は契約をそのまま残す。
  // 契約が壊れているときは、契約なしとして起動すると応答の義務が黙って消えるため起動しない。
  // 契約ファイルは消さず、この配送だけを止める（他のワーカーへの配送は続く）。
  let contract;
  try {
    contract = _readContract(workspace, workerName);
  } catch (error) {
    return { success: false, method: 'contract-unreadable', stopsDelivery: true, error: error.message };
  }
  let contractArg = '';
  if (contract && contract.type === 'artifact-or-message') {
    contractArg = JSON.stringify({ ...contract, sinceTimestamp });
  }

  // 起動の前に予定を保存する。保存できなければ起動しない（起動してから止められると、
  // 配送したことがどこにも残らず二重に配送する）。
  let instanceId;
  let receiptPath = null;
  if (journal) {
    instanceId = processLiveness.newInstanceId();
    receiptPath = receiptPathFor(workspace, workerName, instanceId);
    if (!journal.begin({ instanceId, startedAt: sinceTimestamp, contract: contract || null })) {
      return { success: false, method: 'cursor-unwritable', error: '配送状態を保存できないため起動しません' };
    }
  }

  let launched;
  try {
    launched = launchAgentHeadless({
      argv,
      cwd: worktreeDir,
      logPath,
      // resume 時もワーカー識別・ベースブランチを環境の事実として再注入する
      // （初回起動と同じ scripts/shared/worker-env.js。これが無いと resume 後のワーカーが
      // 自分を識別できず msg-send.js を誤用しうる）。GH_MAESTRO_BASE_BRANCH は初回起動時に
      // workers.json へ永続化した値を引く（Issue #269）。レガシーレコード（baseBranch null）は
      // 注入されず、後段の gh-create-pr.js がフェイルクローズする。
      env: buildWorkerEnv({ workerName, workspace, baseBranch }),
      // resume 後の異常終了は orchestrator へ通知する（初回起動と同じ終了フック）。
      // 第3〜第6引数（log-path・since-timestamp・log-offset）は resume 応答の
      // 代理送信判定に使う（worker-exit-hook.js参照）。新規起動（spawn-worker.js）は
      // これらを渡さず、異常終了通知だけが働く。
      // 第7引数 contractArg: 応答契約のJSON文字列（空文字列="契約なし"=message-required）
      onExit: {
        command: process.execPath,
        args: [
          path.join(__dirname, '..', 'worker-exit-hook.js'),
          workspace, '', logPath, sinceTimestamp, String(logOffset),
          contractArg,
        ],
      },
      // 受信監視が止められてもワーカーが止まらないように、中継を挟んで起動する。
      viaRelay: true,
      instanceId,
      receiptPath,
    });
  } catch (e) {
    // 中継の失敗後でも shim が起動していることがある。起動記録を先に取り消せなければ起動済み。
    const receipt = receiptPath ? settleReceipt(receiptPath) : null;
    if (receipt?.state === 'undetermined') return launchUndetermined(receiptPath, receipt.error);
    if (receipt?.state !== 'launched') {
      return { success: false, method: 'resume-failed', error: `プロセス起動失敗: ${e.message}`, receiptPath };
    }
    launched = {
      pid: receipt.pid,
      processRef: _parentLiveness.captureProcess(receipt.pid, {
        resourceKey: receipt.resourceKey, instanceId: receipt.instanceId,
      }),
      logPath,
    };
  }

  // spawn が pid を返したことは、起動先プロセスが生存し続けていることを保証しない
  // （実障害: resumeが成功と誤認識され、起動直後に消滅したワーカーが誰にも気づかれず
  // 放置された）。短い猶予を置いてから生存確認する。
  _sleep(RESUME_LIVENESS_GRACE_MS);
  const observed = _parentLiveness.observe(launched.processRef);
  let receipt = null;
  if (observed !== 'alive' && receiptPath) {
    // 起動が遅れただけの shim が、再試行の後に動き出さないようにする。
    receipt = settleReceipt(receiptPath);
    if (receipt.state === 'undetermined') return launchUndetermined(receiptPath, receipt.error);
  }
  // 起動記録があり、消失を確認できない（unknown）ワーカーは起動済みとする。再試行すると二重起動になりうる。
  if (observed !== 'alive' && !(observed === 'unknown' && receipt?.state === 'launched')) {
    return { success: false, method: 'resume-failed', error: `resume直後に pid ${launched.pid} が消失しました（起動直後のクラッシュの可能性）。ログ: ${logPath}`, receiptPath };
  }

  // ワーカーが計画用の引数で動き出したので、記録を計画中に変える。workers.json の更新より
  // 前に行うのは、更新だけが失敗したとき（ワーカーは計画用のモデルで動いている）にも記録を
  // 動いているモデルに合わせるため。
  if (isPlanRevisionDelivery) {
    markPlanningAfterPlanRevisionDelivered({ workspace, workerName, issue });
  }

  // 登録（workers.json）と開始の記録に同じ時刻を使う。別々に採ると数ミリ秒ずれ、
  // 停止の記録と対応付かなくなる（Issue #692）。
  const resumedAt = sinceTimestamp;
  // 起動済みなので、記録できなくても再試行しない。inFlightDelivery と起動記録を残し、
  // 次の巡回の settleInFlight が台帳を更新してから配送を確定する。
  const unregistered = (error, cause) => (receiptPath
    ? { success: false, method: 'launch-unrecorded', stopsDelivery: true, error: unrecordedReason(cause), receiptPath }
    : { success: false, method: 'resume-failed', error, receiptPath });
  try {
    const updated = updateWorkerProcess(workspace, workerName, { ...launched, startedAt: resumedAt });
    if (!updated) {
      // updateWorkerProcess の false はエントリ不在のみ（破損は throw でここに来ない）。
      return unregistered(`workers.json に worker "${workerName}" のエントリがありません`, NO_WORKER_ENTRY);
    }
  } catch (e) {
    // レジストリ破損・読み取り不能（readWorkersRaw の throw）。「エントリ不在」とは区別して
    // 報告しないと、破損が「ワーカーが見つからない」に化けて診断を誤誘導する（Issue #275
    // 項目1）。
    return unregistered(`workers.json の読み取り・解析に失敗しました: ${e.message}`, e.code || e.message);
  }

  // 配送試行が生存確認まで成功した確定的な終着点 → 契約を消費する。
  // リトライ中（本関数が success: false で return したケース）では契約をクリアしない。
  if (contract) {
    _clearContract(workspace, workerName);
  }

  const inferredIssue = issue || (/^issue-(\d+)-/.exec(workerName)?.[1] || null);
  if (inferredIssue) {
    try {
      _recordCycleEvent(workspace, inferredIssue, 'worker-started', {
        workerName,
        role: skill ? deriveRoleFromSkill(skill) : undefined,
        skill,
        agentId,
        pid: launched.pid,
        startTime: resumedAt,
      });
    } catch { /* best-effort */ }
  }

  return { success: true, method: 'resume', pid: launched.pid, receiptPath };
}

function launchUndetermined(receiptPath, error) {
  return { success: false, method: 'launch-undetermined', stopsDelivery: true, error, receiptPath };
}

const NO_WORKER_ENTRY = 'エントリがありません';

// 通知を1回に抑えるため、巡回ごとに変わる内容（一時ファイル名など）を含めない。
function unrecordedReason(cause) {
  return `起動したワーカーを workers.json に記録できません: ${cause}`;
}

// 次の巡回の settleInFlight が同じ理由で失敗するので、同じ文を使う。
function deliveryStopError(reason) {
  return Object.assign(new Error(reason), { stopsDelivery: true });
}

function settleReceipt(receiptPath) {
  try { return cancelOrRead(receiptPath); } catch (error) { return { state: 'undetermined', error: error.message }; }
}

/**
 * メッセージをエージェントに配送する。
 *
 * 全エージェントがセッション再開方式である。
 * 稼働中（プロセス生存 = タスク処理中）のワーカーには一切書き込まず、休止するのを
 * 待って次のスキャンサイクルで resume() 経由で配送する。稼働中のプロセスへの
 * 入力注入は行わない（配送経路はプロセスの起動/再開のみ）。
 *
 * @param {object} params
 * @param {string} params.workerName
 * @param {object} params.entry      - workers.json のエントリ（生存確認に pid/resourceKey を使う）
 * @param {object} params.message    - { from, body }
 * @param {string} params.workspace
 * @param {string} params.homedir
 * @param {string} params.issue      - Issue 番号（文字列）
 * @param {string} [params.repo]     - main() が解決済みのリポジトリ名
 * @returns {{ success: boolean, method: string, workerState: 'alive'|'dead'|'unknown', error?: string }}
 */
function deliverMessage({ workerName, entry, message, workspace, homedir, issue, repo, journal = null }) {
  const workerState = observeWorkerState(entry, workerName);
  if (workerState === 'unknown') {
    return {
      success: false,
      method: 'pending',
      workerState,
      error: `worker pid ${entry.pid || 'unknown'} liveness is unknown; refusing resume`,
    };
  }
  if (workerState === 'alive') {
    return {
      success: false,
      method: 'pending',
      workerState,
      error: `worker pid ${entry.pid} is alive (worker busy) — waiting for it to become idle for resume delivery`,
    };
  }
  if (workerState !== 'dead') {
    throw new Error(`worker-liveness returned an invalid state: ${String(workerState)}`);
  }

  const resumeResult = tryResumeAndDeliver({
    workerName,
    agentId: entry.agentId,
    skill: entry.skill,
    modelPhase: entry.modelPhase,
    issue,
    message,
    workspace,
    homedir,
    baseBranch: entry.baseBranch,
    repo,
    journal,
  });
  if (resumeResult.method !== 'pending') {
    // resumeを試みた結果（成功 or 明確な失敗）。既存のpendingDeliveries/バックオフ機構にそのまま乗る。
    return { ...resumeResult, workerState };
  }

  return {
    success: false,
    method: 'pending',
    workerState,
    error: `worker process (pid ${entry.pid || 'none'}) is not alive — queued for resume`,
  };
}

// ── 再試行判定 ────────────────────────────────────────────────────────────

/**
 * pending エントリが再試行可能か判定する。
 * 指数バックオフ: RETRY_BASE_DELAY_MS * 2^(retries-1)（MAX_RETRIES到達分で頭打ち）
 *
 * lastMethod === 'pending'（相手のプロセスが稼働中＝作業中で、resumeを試みる前に見送った状態。
 * deliverMessage() 参照）はMAX_RETRIESの対象外とする。これは配送の失敗ではなく、
 * 相手が休止するのを待っているだけの正常な状態であり、回数で恒久的に諦めてはならない
 * （実障害: busyのまま5回を消費し、その後ワーカーが休止してもメッセージが永久に
 * 再試行されなくなっていた）。真の失敗（lastMethod === 'resume-failed'等）のみ、
 * 従来通りMAX_RETRIES到達で諦める。
 *
 * @param {object} pendingEntry  - { retries: number, lastAttempt: string, lastError: string, lastMethod?: string }
 * @param {number} nowMs         - 現在時刻（Unix ms）
 * @returns {boolean}
 */
function shouldRetry(pendingEntry, nowMs) {
  if (!pendingEntry || typeof pendingEntry.retries !== 'number') return true;

  // lastMethod未設定の既存cursorエントリ（この修正より前に書かれたもの）は、
  // lastError文言からdeliverMessage()の'pending'系エラーだったかを推定する
  // （後方互換: 修正前にMAX_RETRIESを使い切って恒久停止していたエントリも救済する）。
  const isAwaitingIdle = pendingEntry.lastMethod === 'pending'
    || (typeof pendingEntry.lastError === 'string'
        && (pendingEntry.lastError.includes('idle for resume delivery') || pendingEntry.lastError.includes('queued for resume')));
  if (!isAwaitingIdle && pendingEntry.retries >= MAX_RETRIES) return false;

  const lastAttempt = pendingEntry.lastAttempt
    ? new Date(pendingEntry.lastAttempt).getTime()
    : 0;

  if (Number.isNaN(lastAttempt) || lastAttempt <= 0) return true;

  // backoffの指数はMAX_RETRIES相当で頭打ちにする。isAwaitingIdleはretriesが際限なく
  // 増え続けうるため、キャップしないと待機間隔が指数的に膨れ上がってしまう。
  const backoffExponent = Math.min(pendingEntry.retries, MAX_RETRIES) - 1;
  const delay = RETRY_BASE_DELAY_MS * Math.pow(2, Math.max(0, backoffExponent));
  return (nowMs - lastAttempt) >= delay;
}

// ── 巡回 ──

/**
 * 配送処理を作る。状態（通知の抑止・連続失敗の計数など）はこのオブジェクトが持つ。
 *
 * @param {object} params
 * @param {string} params.workspace
 * @param {string} params.repo
 * @param {string} params.homedir
 * @param {number} [params.hangThresholdMs]
 * @param {(line:string)=>void} params.writeOut - 配送の出来事の記録先
 * @param {(line:string)=>void} params.writeErr - 診断の記録先
 * @returns {{ prepare: (rawWorkers:object|null)=>object, execute: (plan:object, snapshot:Map)=>void }}
 */
function createDeliveryEngine({
  workspace, repo, homedir, hangThresholdMs = DEFAULT_HANG_THRESHOLD_MS, writeOut, writeErr,
}) {
  // ── 書き込み連続失敗の警告（Issue #250） ─────────────────────────────
  // カーソル永続化の失敗が連続して閾値に達したら orchestrator へ警告する。
  // カウンタはワーカー単位（あるワーカーの成功が別ワーカーの連続失敗をリセットしないため）。
  const writeFailureMonitors = new Map(); // workerName → monitor
  const getWriteFailureMonitor = (workerName, issue) => {
    let monitor = writeFailureMonitors.get(workerName);
    if (!monitor) {
      monitor = createWriteFailureMonitor({
        notify: ({ count, detail }) => {
          const body = `⚠️ ワーカー "${workerName}" のカーソル書き込みが ${count} 回連続で失敗しています（他プロセスが cursor ファイルを掴んでいる可能性）。保存できるようになるまで、このワーカーへは配送しません。最新のエラー: ${detail}`;
          notify(issue, body, '書き込み連続失敗の警告');
        },
      });
      writeFailureMonitors.set(workerName, monitor);
    }
    return monitor;
  };

  const notify = (issue, body, label) => {
    try {
      const res = _notifyOrchestrator({ workspace, issue, body });
      if (res.status === 0) return true;
      writeErr(`worker-delivery: ${label}の送信に失敗: ${(res.stderr || '').trim()}`);
    } catch (e) {
      writeErr(`worker-delivery: ${label}の送信に失敗: ${e.message}`);
    }
    return false;
  };

  // 同じ対象の同じ失敗は1回だけ通知し、成功したら抑止を解く。
  const reportedFailures = new Map(); // key → message
  const reportFailure = (key, issue, message) => {
    writeErr(`worker-delivery: ${message}`);
    if (reportedFailures.get(key) === message) return;
    if (notify(issue, `⚠️ ${message}`, '配送の失敗の通知')) reportedFailures.set(key, message);
  };

  const persistCursor = (workerName, issue, cursor) => {
    cursor.seenIds = cursor.seenIds.slice(-MAX_SEEN_IDS);
    cursor.deliveredIds = cursor.deliveredIds.slice(-MAX_SEEN_IDS);
    try {
      _writeCursor(workspace, workerName, cursor);
      getWriteFailureMonitor(workerName, issue).onSuccess();
      return true;
    } catch (error) {
      writeErr(`worker-delivery: ${workerName} のカーソル保存に失敗しました: ${error.message}`);
      getWriteFailureMonitor(workerName, issue).onFailure(error.message);
      return false;
    }
  };

  // writeCursor の失敗でディスクのカーソルが巻き戻っても、同一プロセス内では重複配送
  // しないためのメモリ内配送済みキャッシュ（Issue #250）。サイズはディスク側と同じ
  // MAX_SEEN_IDS に制限する。プロセスが再起動すれば消える（その場合の正本はディスク）。
  const deliveredIdsCache = new Map(); // workerName → number[]
  const markDeliveredInMemory = (workerName, cid) => {
    const arr = deliveredIdsCache.get(workerName) || [];
    arr.push(cid);
    deliveredIdsCache.set(workerName, arr.slice(-MAX_SEEN_IDS));
  };
  const wasDeliveredInMemory = (workerName, cid) => {
    const arr = deliveredIdsCache.get(workerName) || [];
    return arr.includes(cid);
  };

  // Keep unknown workers out of every resume path, but report the condition once per
  // worker identity so a persistent uncertainty does not flood the orchestrator inbox.
  const unknownWorkerNotifications = new Map();
  const reportUnknownWorker = (workerName, entry, issue) => {
    const identity = `${entry.pid ?? 'unknown'}:${entry.startTime ?? 'unknown'}`;
    let notification = unknownWorkerNotifications.get(workerName);
    if (!notification || notification.identity !== identity) {
      notification = { identity, notified: false };
      unknownWorkerNotifications.set(workerName, notification);
      writeErr(
        `worker-delivery: worker "${workerName}" (pid ${entry.pid ?? 'unknown'}) の生死が不明なため、この周回では処理をスキップします`
      );
    }
    if (notification.notified) return;

    const body = `⚠️ ワーカー "${workerName}" (PID ${entry.pid ?? 'unknown'}) の生死を判定できないため、配送処理はこの周回で再開せずスキップしました。停止・削除も行いません。`;
    try {
      const result = _notifyOrchestrator({ workspace, issue, body });
      if (result && result.status === 0) {
        notification.notified = true;
      } else {
        writeErr(`worker-delivery: worker "${workerName}" の生死不明通知に失敗: ${(result?.stderr || '').trim() || '通知コマンドが成功を返しませんでした'}`);
      }
    } catch (notifyError) {
      writeErr(`worker-delivery: worker "${workerName}" の生死不明通知に失敗: ${notifyError.message}`);
    }
  };
  const recordWorkerLiveness = (workerName, entry, issue, state) => {
    if (state === 'unknown') {
      reportUnknownWorker(workerName, entry, issue);
    } else if (state === 'dead') {
      unknownWorkerNotifications.delete(workerName);
    }
    // A single alive observation does not clear a prior notification: a later probe in
    // the same or next cycle can still be unknown for this same process identity.
    return state;
  };
  const checkWorkerLiveness = (workerName, entry, issue) => {
    return recordWorkerLiveness(workerName, entry, issue, observeWorkerState(entry, workerName));
  };

  const unknownReviewManagerNotifications = new Map();
  const reportUnknownReviewManager = ({ pr, pid = null, startTime = null, issue = null, reason }) => {
    const key = String(pr);
    const identity = `${pid ?? 'unknown'}:${startTime ?? 'unknown'}`;
    let notification = unknownReviewManagerNotifications.get(key);
    if (!notification || notification.identity !== identity) {
      notification = { identity, notified: false };
      unknownReviewManagerNotifications.set(key, notification);
    }
    if (notification.notified) return;

    const body = `⚠️ PR #${pr} の Review Manager の状態を判定できません: ${reason}。記録は保持し、自動再起動はしていません。`;
    try {
      const result = _notifyOrchestrator({ workspace, issue, body });
      if (result && result.status === 0) {
        notification.notified = true;
        writeOut(`REVIEW_MANAGER_STATE_UNKNOWN:${pr}`);
      } else {
        writeErr(`worker-delivery: PR #${pr} の Review Manager 判定不能通知に失敗: ${(result?.stderr || '').trim() || '通知コマンドが成功を返しませんでした'}`);
      }
    } catch (notifyError) {
      writeErr(`worker-delivery: PR #${pr} の Review Manager 判定不能通知に失敗: ${notifyError.message}`);
    }
  };

  // The existing stoppedNotified cursor remains the durable source of truth. Keep only
  // generations whose notification was delivered but whose cursor could not be saved.
  const stoppedReviewManagerNotificationsAwaitingCursor = new Map();

  const resolveReviewManagerOwner = (manager) => {
    if (manager.issue !== null && manager.issue !== undefined) {
      const launchSpec = buildReviewManagerLaunchSpec({ issue: manager.issue, pr: manager.pr, repo, workspace });
      return {
        issue: Number(manager.issue),
        workerName: launchSpec.workerName,
        startTime: manager.startTime || null,
      };
    }

    const issueRoot = path.join(recordRoot(workspace), 'issue');
    let issueEntries;
    try {
      issueEntries = fs.readdirSync(issueRoot, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return { error: 'アンカーIssue記録がありません' };
      return { error: `アンカーIssue記録を走査できません: ${error.message}` };
    }

    const matches = [];
    const readErrors = [];
    for (const entry of issueEntries) {
      if (!entry.isDirectory() || !/^[1-9]\d*$/.test(entry.name)) continue;
      const issue = Number(entry.name);
      const events = readCycleEvents(workspace, issue, {
        onError: (error) => readErrors.push(error),
      });
      for (const event of events) {
        if (event.event !== 'worker-started'
          || event.role !== 'review-manager'
          || Number(event.pr) !== Number(manager.pr)) continue;
        const sameStart = manager.startTime && event.startTime === manager.startTime;
        const sameLegacyPid = !manager.startTime && event.pid === manager.pid;
        if (!sameStart && !sameLegacyPid) continue;
        const launchSpec = buildReviewManagerLaunchSpec({ issue, pr: manager.pr, repo, workspace });
        if (event.workerName !== launchSpec.workerName) continue;
        matches.push({ issue, workerName: launchSpec.workerName, startTime: event.startTime || null });
      }
    }

    if (readErrors.length > 0) {
      return { error: `Review Manager のアンカーIssue記録を読み取れません: ${readErrors[0].message}` };
    }
    if (matches.length !== 1) {
      return { error: matches.length === 0
        ? 'manager.running にアンカーIssueがなく、対応する cycle metrics も特定できません'
        : 'manager.running にアンカーIssueがなく、対応する cycle metrics が複数あります' };
    }
    return matches[0];
  };

  const findAbnormalExitNotification = ({ issue, workerName, startTime }, snapshot) => {
    if (!startTime || !Number.isFinite(Date.parse(startTime))) {
      return { status: 'unknown', error: '起動時刻が無いため異常終了通知の世代を照合できません' };
    }
    const fetched = snapshot.get(String(issue));
    if (!fetched || !fetched.ok || fetched.truncated) {
      return { status: 'unknown', error: `Issue コメントを取得できません: ${fetched?.error || '取得結果が欠けています'}` };
    }
    const { comments } = fetched;

    const notified = comments.some((comment) => {
      const marker = parseMarker(comment.body);
      return marker?.v === 1
        && marker.kind === 'abnormal-exit'
        && marker.from === workerName
        && marker.to === 'orchestrator'
        && marker.generation === startTime;
    });
    return { status: notified ? 'reported' : 'not-reported' };
  };

  // 停止の疑いがある Review Manager を、コメントを見ないで分かるところまで調べる。
  const collectStoppedReviewManagers = () => {
    const stopped = [];
    const prRoot = path.join(recordRoot(workspace), 'pr');
    let prEntries;
    try {
      prEntries = fs.readdirSync(prRoot, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') {
        unknownReviewManagerNotifications.clear();
        return stopped;
      }
      reportUnknownReviewManager({ pr: 'unknown', reason: `records/pr を走査できません: ${error.message}` });
      return stopped;
    }

    const visiblePrs = new Set(prEntries
      .filter((entry) => entry.isDirectory() && /^[1-9]\d*$/.test(entry.name))
      .map((entry) => entry.name));
    for (const key of unknownReviewManagerNotifications.keys()) {
      if (key === 'unknown' || !visiblePrs.has(key)) unknownReviewManagerNotifications.delete(key);
    }

    for (const entry of prEntries) {
      if (!entry.isDirectory() || !/^[1-9]\d*$/.test(entry.name)) continue;
      const pr = entry.name;
      const runningPath = reviewArtifactPath(workspace, pr, '.running');
      let manager;
      try {
        manager = inspectRunningReviewManager(runningPath, { pr, cleanupStale: false, onError: 'throw' });
      } catch (error) {
        let fileIdentity = error.message;
        try {
          const stat = fs.statSync(runningPath);
          fileIdentity = `${stat.size}:${stat.mtimeMs}:${error.message}`;
        } catch (statError) {
          if (statError.code !== 'ENOENT') fileIdentity = `${fileIdentity}:${statError.message}`;
        }
        reportUnknownReviewManager({ pr, reason: error.message, startTime: fileIdentity });
        continue;
      }

      if (manager.status === 'live') {
        unknownReviewManagerNotifications.delete(pr);
        continue;
      }
      if (manager.status !== 'missing' && manager.status !== 'stale') {
        reportUnknownReviewManager({ pr, pid: manager.pid, startTime: manager.startTime, issue: manager.issue, reason: manager.error?.message || `状態が不正です: ${manager.status}` });
        continue;
      }

      // manager.running may be absent before the manager starts or become stale before
      // the shim has finished its exit hook. The reservation carries the same PR and
      // generation identity and remains live until notification/result confirmation.
      let startup;
      try {
        startup = inspectRunningReviewManager(reviewManagerStartingPath(runningPath), {
          pr, cleanupStale: false, onError: 'throw',
        });
      } catch (error) {
        reportUnknownReviewManager({ pr, pid: manager.pid, startTime: manager.startTime, issue: manager.issue, reason: `終了フックの完了状態を確認できません: ${error.message}` });
        continue;
      }
      if (startup.status === 'live') {
        unknownReviewManagerNotifications.delete(pr);
        continue;
      }
      if (startup.status !== 'missing' && startup.status !== 'stale') {
        reportUnknownReviewManager({ pr, pid: manager.pid, startTime: manager.startTime, issue: manager.issue, reason: `終了フックの完了状態が不明です: ${startup.error?.message || startup.status}` });
        continue;
      }

      if (manager.status === 'missing') {
        if (startup.status === 'missing') {
          unknownReviewManagerNotifications.delete(pr);
          continue;
        }
        if (startup.reservationPr !== Number(pr) || !startup.startTime || !startup.issue) {
          reportUnknownReviewManager({
            pr, pid: startup.pid, startTime: startup.startTime, issue: startup.issue,
            reason: 'manager.runningが無く、起動予約にPR・アンカーIssue・世代時刻の全てがありません',
          });
          continue;
        }
        // 起動予約はmanager.runningより先に作成される。本体がmanager.runningを
        // 書く前に消えた場合も、このstale予約の世代を使って停止を判定する。
        manager = { ...startup, pr, status: 'stale' };
      } else if (startup.status === 'stale'
        && startup.startTime && manager.startTime
        && startup.startTime !== manager.startTime) {
        reportUnknownReviewManager({
          pr, pid: manager.pid, startTime: manager.startTime, issue: manager.issue,
          reason: 'manager.runningと起動予約の世代が一致しません',
        });
        continue;
      }

      let resultConfirmation;
      try {
        resultConfirmation = inspectReviewManagerResult(workspace, pr, manager.startTime);
      } catch (error) {
        reportUnknownReviewManager({ pr, pid: manager.pid, startTime: manager.startTime, issue: manager.issue, reason: error.message });
        continue;
      }

      if (resultConfirmation.status === 'confirmed') {
        unknownReviewManagerNotifications.delete(pr);
        continue;
      }
      if (resultConfirmation.status === 'complete-without-artifact') {
        reportUnknownReviewManager({
          pr, pid: manager.pid, startTime: manager.startTime, issue: manager.issue,
          reason: resultConfirmation.reason || '世代記録は完了を示していますがmanager.jsonがありません',
        });
        continue;
      }

      const owner = resolveReviewManagerOwner(manager);
      if (owner.error) {
        reportUnknownReviewManager({ pr, pid: manager.pid, startTime: manager.startTime, reason: owner.error });
        continue;
      }

      const stopGeneration = `${manager.pid}:${owner.startTime ?? 'unknown'}`;
      const pendingCursorGeneration = stoppedReviewManagerNotificationsAwaitingCursor.get(owner.workerName);
      if (pendingCursorGeneration === stopGeneration) {
        unknownReviewManagerNotifications.delete(pr);
        continue;
      }
      if (pendingCursorGeneration && pendingCursorGeneration !== stopGeneration) {
        stoppedReviewManagerNotificationsAwaitingCursor.delete(owner.workerName);
      }

      let cursor;
      try {
        cursor = readCursor(workspace, owner.workerName);
      } catch (error) {
        reportUnknownReviewManager({ pr, pid: manager.pid, startTime: owner.startTime, issue: owner.issue, reason: error.message });
        continue;
      }
      const alreadyNotified = cursor.stoppedNotifiedPid === manager.pid
        && cursor.stoppedNotifiedStartTime === (owner.startTime ?? null);
      if (alreadyNotified) {
        unknownReviewManagerNotifications.delete(pr);
        continue;
      }

      stopped.push({ pr, manager, owner, stopGeneration });
    }
    return stopped;
  };

  const finishStoppedReviewManager = ({ pr, manager, owner, stopGeneration }, snapshot) => {
      let cursor;
      try {
        cursor = readCursor(workspace, owner.workerName);
      } catch (error) {
        reportUnknownReviewManager({ pr, pid: manager.pid, startTime: owner.startTime, issue: owner.issue, reason: error.message });
        return;
      }
      const abnormalExit = findAbnormalExitNotification(owner, snapshot);
      if (abnormalExit.status === 'unknown') {
        reportUnknownReviewManager({ pr, pid: manager.pid, startTime: owner.startTime, issue: owner.issue, reason: abnormalExit.error });
        return;
      }
      if (abnormalExit.status === 'reported') {
        cursor.stoppedNotifiedPid = manager.pid;
        cursor.stoppedNotifiedStartTime = owner.startTime ?? null;
        cursor.stoppedNotifiedAt = new Date().toISOString();
        const persisted = persistCursor(owner.workerName, owner.issue, cursor);
        if (!persisted) {
          stoppedReviewManagerNotificationsAwaitingCursor.set(owner.workerName, stopGeneration);
          writeErr(`worker-delivery: PR #${pr} の異常終了通知は確認済みですがカーソル保存に失敗しました。プロセス内でこの世代を通知済みに保持します`);
        }
        unknownReviewManagerNotifications.delete(pr);
        return;
      }

      // All state, cursor, and GitHub checks succeeded. A prior unknown-state notice
      // can now be cleared before attempting the actionable stop notification.
      unknownReviewManagerNotifications.delete(pr);

      const body = `⚠️ PR #${pr} の Review Manager（PID ${manager.pid}）が停止しています。レビュー結果（manager.json）がなく、終了フックの異常終了通知も確認できませんでした。Review Manager の再起動はしていません。`;
      let notified = false;
      try {
        const result = _notifyOrchestrator({ workspace, issue: String(owner.issue), body });
        notified = result && result.status === 0;
        if (!notified) {
          writeErr(`worker-delivery: PR #${pr} の Review Manager 停止通知に失敗: ${(result?.stderr || '').trim() || '通知コマンドが成功を返しませんでした'}`);
        }
      } catch (error) {
        writeErr(`worker-delivery: PR #${pr} の Review Manager 停止通知に失敗: ${error.message}`);
      }
      if (notified) {
        cursor.stoppedNotifiedPid = manager.pid;
        cursor.stoppedNotifiedStartTime = owner.startTime ?? null;
        cursor.stoppedNotifiedAt = new Date().toISOString();
        const persisted = persistCursor(owner.workerName, owner.issue, cursor);
        if (!persisted) {
          stoppedReviewManagerNotificationsAwaitingCursor.set(owner.workerName, stopGeneration);
          writeErr(`worker-delivery: PR #${pr} の停止通知は届きましたがカーソル保存に失敗しました。プロセス内でこの世代を通知済みに保持します`);
        }
        writeOut(`REVIEW_MANAGER_STOP_DETECTED:${pr}:${manager.pid}`);
      }
  };

  // ── 中断された配送の後始末 ────────────────────────────────────────────
  // 予定が残っていれば、起動記録で「起動した／していない」を確定する。
  const settleInFlight = (workerName, entry, issue, cursor) => {
    const pending = cursor.inFlightDelivery;
    const receiptPath = receiptPathFor(workspace, workerName, pending.instanceId);
    const receipt = cancelOrRead(receiptPath);
    if (receipt.state === 'cancelled') {
      cursor.inFlightDelivery = null;
      if (!persistCursor(workerName, issue, cursor)) return null;
      return entry;
    }

    const previous = entry.rawProcessEntry?.instanceId ?? null;
    let current = entry;
    if (previous === (pending.previousInstanceId ?? null)) {
      const processRef = _parentLiveness.captureProcess(receipt.pid, {
        resourceKey: receipt.resourceKey, instanceId: receipt.instanceId,
      });
      let updated;
      try {
        updated = updateWorkerProcess(workspace, workerName, {
          processRef, logPath: workerLogPath(workspace, workerName), startedAt: pending.startedAt,
        });
      } catch (error) {
        throw new Error(unrecordedReason(error.code || error.message));
      }
      if (!updated) throw new Error(unrecordedReason(NO_WORKER_ENTRY));
      current = loadWorkers(workspace).get(workerName) || entry;
    }
    const events = readCycleEvents(workspace, issue, { onError: () => {} });
    if (!findLatestMatchingProjectedRun(events, { workerName, pid: receipt.pid })) {
      _recordCycleEvent(workspace, issue, 'worker-started', {
        workerName,
        role: entry.skill ? deriveRoleFromSkill(entry.skill) : undefined,
        skill: entry.skill,
        agentId: entry.agentId,
        pid: receipt.pid,
        startTime: pending.startedAt,
      });
    }
    if (parseMarker(pending.body || '')?.kind === 'plan-revision'
        && (entry.skill === 'gh-maestro-coder' || entry.skill === 'gh-maestro-senior-coder')) {
      markPlanningAfterPlanRevisionDelivered({ workspace, workerName, issue });
    }
    // 契約が読めないときは消さない（壊れた記録を消して証拠を失わないため）。後始末は完了させ、
    // 以後の配送はこのワーカーだけ止まる（契約の読み取りが同じ理由で止める）。
    let currentContract;
    let contractReadError = null;
    try {
      currentContract = _readContract(workspace, workerName);
    } catch (error) {
      contractReadError = error;
    }
    if (contractReadError) {
      reportFailure(`contract:${workerName}`, issue, `ワーカー "${workerName}" の応答契約を読めないため、契約は残します: ${contractReadError.message}`);
    } else if (pending.contract && JSON.stringify(currentContract) === JSON.stringify(pending.contract)) {
      _clearContract(workspace, workerName);
    }

    cursor.deliveredIds.push(pending.commentId);
    if (!cursor.seenIds.includes(pending.commentId)) cursor.seenIds.push(pending.commentId);
    delete cursor.pendingDeliveries[String(pending.commentId)];
    markDeliveredInMemory(workerName, pending.commentId);
    cursor.inFlightDelivery = null;
    if (persistCursor(workerName, issue, cursor)) removeLaunchedReceipt(receiptPath);
    writeOut(`DELIVERED:${workerName}:${pending.commentId}`);
    return current;
  };

  const journalFor = (workerName, entry, issue, cursor, { commentId, from, body }) => ({
    begin: (record) => {
      cursor.inFlightDelivery = {
        ...record, commentId, from, body,
        previousInstanceId: entry.rawProcessEntry?.instanceId ?? null,
      };
      if (persistCursor(workerName, issue, cursor)) return true;
      cursor.inFlightDelivery = null;
      return false;
    },
  });

  // 配送の結果が出たら、次の処理を待たずに確定する。
  const commitDelivery = (workerName, issue, cursor, receiptPath) => {
    cursor.inFlightDelivery = null;
    if (persistCursor(workerName, issue, cursor) && receiptPath) removeLaunchedReceipt(receiptPath);
  };

  /**
   * 配送状態・ワーカーの生死・Review Manager の停止候補を調べ、必要なコメントの範囲を返す。
   *
   * @param {object|null} rawWorkers workers.json の内容
   * @returns {{ requirements: Map<string,string|null>, workers: object[], reviewManagers: object[] }}
   */
  function prepare(rawWorkers) {
    const plan = { requirements: new Map(), workers: [], reviewManagers: [] };
    if (isMigrationInProgress(workspace)) return plan;

    for (const [workerName, loaded] of toWorkerMap(rawWorkers)) {
      if (!loaded.issue) continue;
      const issue = String(loaded.issue);
      const key = `worker:${workerName}`;
      try {
        const cursor = readCursor(workspace, workerName);
        const entry = cursor.inFlightDelivery
          ? settleInFlight(workerName, loaded, issue, cursor)
          : loaded;
        if (!entry) continue;
        const initialLiveness = checkWorkerLiveness(workerName, entry, issue);
        if (initialLiveness === 'unknown') continue;
        const needsAll = Object.values(cursor.pendingDeliveries).some((p) => !p.lastBody);
        addRequirement(plan.requirements, issue, needsAll ? null : cursor.since);
        plan.workers.push({ workerName, entry, issue, cursor, initialLiveness });
      } catch (error) {
        reportFailure(key, issue, `ワーカー "${workerName}" への配送を止めています: ${error.message}`);
      }
    }

    try {
      plan.reviewManagers = collectStoppedReviewManagers();
      for (const { owner } of plan.reviewManagers) addRequirement(plan.requirements, owner.issue, null);
      reportedFailures.delete('review-managers');
    } catch (error) {
      reportFailure('review-managers', null, `Review Manager の確認に失敗しました: ${error.message}`);
    }
    return plan;
  }

  function execute(plan, snapshot) {
    for (const item of plan.workers) {
      const key = `worker:${item.workerName}`;
      try {
        if (isMigrationInProgress(workspace)) return;
        processWorker(item, snapshot.get(item.issue));
        reportedFailures.delete(key);
      } catch (error) {
        // 配送を止める失敗は、prepare と同じ文にして通知を1回にする。
        const what = error.stopsDelivery ? 'への配送を止めています' : 'の配送処理で例外が発生しました';
        reportFailure(key, item.issue, `ワーカー "${item.workerName}" ${what}: ${error.message}`);
      }
    }
    for (const item of plan.reviewManagers) {
      const key = `review-manager:${item.pr}`;
      try {
        finishStoppedReviewManager(item, snapshot);
        reportedFailures.delete(key);
      } catch (error) {
        reportFailure(key, item.owner.issue, `PR #${item.pr} の Review Manager の確認で例外が発生しました: ${error.message}`);
      }
    }
  }

  function processWorker({ workerName, entry, issue, cursor, initialLiveness }, fetched) {
      const usable = Boolean(fetched && fetched.ok && !fetched.truncated);
      const allComments = usable ? fetched.comments : [];

      // ── ハング検知 ──────────────────────────────────────────────────
      // ワーカーが生存しているがログファイルの更新が一定時間止まっていれば「ハングの疑い」
      // として orchestrator へ通知する。同じ通知世代（PID+startTimeカーソルキー）には1回のみ通知し、
      // ログが再び動いたらリセットする。
      //
      // 重複通知防止キーは pid 単独ではなく pid + startTime（workerの起動記録）で通知世代を
      // 区別する（居座り検知の staleReportNotifiedPid/StartTime と同じ理由、Issue #265）。
      // resumeで新プロセスが起動すると entry.startTime が更新され、baselineMs もそれに
      // 追随して新しくなる（下記）ため、resume直後は非ハング判定に落ちる。この非ハング分岐
      // は「ログが再び動いた」ことを表す HANG_RESUMED を出すが、旧PIDに対する通知済み状態が
      // 残っているだけで新プロセス自体は一度もハング通知されていない場合、これを
      // HANG_RESUMED として報告するのは誤り（ログが実際に動いたわけではない）。
      // pid+startTime の通知キーが現在のエントリと一致する場合のみ「復帰」として報告し、一致しない
      // （＝別プロセスの通知済み状態が残留しているだけの）場合は無言でクリアする。
      if (initialLiveness === 'alive') {
        const logPath = workerLogPath(workspace, workerName);
        let mtimeMs = null;
        try {
          if (fs.existsSync(logPath)) {
            mtimeMs = fs.statSync(logPath).mtimeMs;
          }
        } catch {
          // ログファイルが存在しない・statできない → ハング判定はスキップ
        }

        if (mtimeMs !== null) {
          // 無反応時間の基準は「ログmtime」と「現在のプロセスの起動時刻」のうち
          // 新しい方とする（Issue #265）。resumeで新プロセスが起動した直後は
          // まだログを書いておらず、mtimeは前セッション終了時点のまま引き継がれる。
          // それをそのまま基準にすると、今動き始めたばかりのプロセスが前回の
          // 空白期間ぶん無反応だったと誤判定される。startTimeが無い/不正な
          // エントリでは同一性を確認できないため、従来どおりmtimeのみで判定する
          // （worker-liveness.js の isWorkerAlive と同じ「判定不能はfail-safe側」方針）。
          let baselineMs = mtimeMs;
          if (entry.startTime) {
            const startTimeMs = new Date(entry.startTime).getTime();
            if (!Number.isNaN(startTimeMs) && startTimeMs > baselineMs) {
              baselineMs = startTimeMs;
            }
          }
          const nowMs = Date.now();
          const staleMs = nowMs - baselineMs;
          if (staleMs > hangThresholdMs) {
            // ハング状態 — 同一プロセス（pid+startTime）には1回だけ通知
            const alreadyNotified = cursor.hangNotifiedPid === entry.pid
              && cursor.hangNotifiedStartTime === entry.startTime;
            if (!alreadyNotified) {
              const minutes = Math.floor(staleMs / 60000);
              const body = `⚠️ ワーカー "${workerName}" がハングしている疑いがあります（ログ最終更新から ${minutes} 分以上経過、PID ${entry.pid}）。状態を確認し、必要ならプロセスを終了して再起動を検討してください。`;
              let notified = false;
              try {
                const notifyResult = _notifyOrchestrator({ workspace, issue, body });
                notified = notifyResult.status === 0;
                if (!notified) {
                  writeErr(`worker-delivery: hang通知の投稿に失敗: ${(notifyResult.stderr || '').trim()}`);
                }
              } catch (e) {
                writeErr(`worker-delivery: hang通知の投稿に失敗: ${e.message}`);
              }
              // 通知成功時のみ通知済み状態を更新・永続化する。
              if (notified) {
                cursor.hangNotifiedPid = entry.pid;
                cursor.hangNotifiedStartTime = entry.startTime;
                cursor.hangNotifiedAt = new Date().toISOString();
                const elapsed = formatElapsedTime(baselineMs, nowMs);
                writeOut(`HANG_DETECTED:${workerName}:${entry.pid} elapsed=${elapsed}`);
                // 後続処理（gh apiコメント取得等）が失敗してループがcontinueしても通知済み
                // 状態が失われないよう、ここで先に永続化する。他プロセスがカーソルを掴んで
                // いる等の EPERM でも停止せず、次サイクルの writeCursor 成功時にまとめて
                // 永続化される（HANG_RESUMED と同じ扱い、Issue #250）。
                try {
                  _writeCursor(workspace, workerName, cursor);
                } catch (e) {
                  writeErr(`worker-delivery: ${workerName} のカーソル保存に失敗しました: ${e.message}`);
                  getWriteFailureMonitor(workerName, issue).onFailure(e.message);
                }
              }
            }
          } else if (cursor.hangNotifiedPid !== null) {
            // 通知済み状態が残っているが、いまは非ハング判定 → クリアする。
            // 「ログが再び動いた」と報告してよいのは、通知した本人（pid+startTime一致）が
            // 復帰した場合だけ。pid/startTimeが今のエントリと食い違う場合は、resumeで
            // 新プロセスに切り替わった結果、旧プロセスの通知済み状態が残留しているだけ
            // （その旧プロセスはもう存在しない）なので、HANG_RESUMEDは出さず黙って
            // クリアする（Issue #265）。
            const isSameProcess = cursor.hangNotifiedPid === entry.pid
              && cursor.hangNotifiedStartTime === entry.startTime;
            cursor.hangNotifiedPid = null;
            cursor.hangNotifiedStartTime = null;
            cursor.hangNotifiedAt = null;
            if (isSameProcess) {
              writeOut(`HANG_RESUMED:${workerName}:${entry.pid}`);
            }
            // クリア状態を後続処理より先に永続化する（上記HANG_DETECTEDと同じ理由）。
            // 他プロセスがカーソルを掴んでいる等の EPERM でも停止せず、次サイクルの
            // writeCursor 成功時にまとめて永続化される（Issue #250）。
            try {
              _writeCursor(workspace, workerName, cursor);
            } catch (e) {
              writeErr(`worker-delivery: ${workerName} のカーソル保存に失敗しました: ${e.message}`);
              getWriteFailureMonitor(workerName, issue).onFailure(e.message);
            }
          }
        }
      }

      // ── pending 再試行 ───────────────────────────────────────────────
      const nowMs = Date.now();
      const pendingEntries = Object.entries(cursor.pendingDeliveries || {});
      for (const [commentIdStr, pending] of pendingEntries) {
        const commentId = Number(commentIdStr);

        if (!shouldRetry(pending, nowMs)) continue;

        // 本文が保存されていない古い pending は、取得済みのコメントから本文を引く。
        let messageBody = pending.lastBody || '';
        if (!messageBody) {
          const target = allComments.find(c => c.id === commentId);
          if (target && target.body) {
            messageBody = target.body;
            cursor.pendingDeliveries[commentIdStr].lastBody = target.body;
          } else if (!usable) {
            continue;
          }
        }

        const deliveryResult = deliverMessage({
          workerName,
          entry,
          message: { from: pending.lastFrom || '(unknown)', body: messageBody },
          workspace,
          homedir,
          issue,
          repo,
          journal: journalFor(workerName, entry, issue, cursor, {
            commentId, from: pending.lastFrom, body: messageBody,
          }),
        });
        recordWorkerLiveness(workerName, entry, issue, deliveryResult.workerState);
        if (deliveryResult.method === 'cursor-unwritable') continue;
        // inFlightDelivery を残す。次の巡回の settleInFlight が確定させる。
        if (deliveryResult.stopsDelivery) {
          persistCursor(workerName, issue, cursor);
          throw deliveryStopError(deliveryResult.error);
        }
        writeOut(`RETRYING:${workerName}:${commentId}:${pending.retries + 1}`);

        if (deliveryResult.success) {
          cursor.deliveredIds.push(commentId);
          markDeliveredInMemory(workerName, commentId);
          delete cursor.pendingDeliveries[commentIdStr];
          writeOut(`DELIVERED:${workerName}:${commentId}`);
          commitDelivery(workerName, issue, cursor, deliveryResult.receiptPath);
        } else {
          cursor.pendingDeliveries[commentIdStr] = {
            retries: pending.retries + 1,
            lastAttempt: new Date().toISOString(),
            lastError: deliveryResult.error || 'unknown',
            lastMethod: deliveryResult.method,
            lastFrom: pending.lastFrom,
            lastBody: pending.lastBody,
          };
          writeOut(`DELIVERY_FAILED:${workerName}:${commentId}:${deliveryResult.error || 'unknown'}`);
          commitDelivery(workerName, issue, cursor, deliveryResult.receiptPath);

          if (deliveryResult.method !== 'pending' && pending.retries + 1 >= MAX_RETRIES) {
            writeErr(`worker-delivery: ${workerName} comment ${commentId} — max retries (${MAX_RETRIES}) exceeded, giving up`);
            // 断念を stderr に書くだけでは誰も読まない（detachedプロセスのstderrは通常誰も
            // 監視していない）。orchestrator自身のinboxに投稿し、確実に気づけるようにする。
            const giveUpBody = `⚠️ ワーカー "${workerName}" へのメッセージ配送に${MAX_RETRIES}回失敗し断念しました（comment ${commentId}）。最後のエラー: ${deliveryResult.error || 'unknown'}。ワーカーが応答不能になっている可能性があります。状態を確認し、必要なら再起動を検討してください。`;
            try {
              const notifyResult = _notifyOrchestrator({ workspace, issue, body: giveUpBody });
              if (notifyResult.status !== 0) {
                writeErr(`worker-delivery: 配送断念のorchestrator通知に失敗: ${(notifyResult.stderr || '').trim()}`);
              }
            } catch (e) {
              writeErr(`worker-delivery: 配送断念のorchestrator通知に失敗: ${e.message}`);
            }
            // 5回のリトライを尽くした配送断念は確定的な終着点 → 契約を消費する。
            // これにより、別の新着メッセージで次回resumeされるときに不要な契約が残留しない。
            // 壊れた契約は消さない（証拠を残す）。読めた契約だけ消費する。
            try {
              _readContract(workspace, workerName);
              _clearContract(workspace, workerName);
            } catch (error) {
              // 読めない・消せない場合は残す。次回の配送で契約の読み取りが止めて通知する
              writeErr(`worker-delivery: ${workerName} の応答契約を消費できませんでした（残します）: ${error.message}`);
            }
          }
        }
      }

      if (!usable) {
        persistCursor(workerName, issue, cursor);
        return;
      }
      // 自分だけで取得したときと同じ範囲に絞る。
      const workerSince = cursor.since || null;
      const comments = filterSince(allComments, workerSince);

      // ── 未報告のまま居座るワーカーの検知（Issue #263） ─────────────────
      // ハング検知（ログ更新時刻ベース）とは独立の判定軸。ワーカーが自分の直近の起動
      // （entry.startTime）以降に既に orchestrator へ報告を投稿しているのに、プロセスが
      // 終了せず生存し続けている状態を「居座り」として異常通知する。正常な終了処理の
      // 猶予として、報告コメントの投稿から10秒経過するまでは判定しない。
      //
      // 重複通知防止キーは pid 単独ではなく pid + startTime（workerの起動記録）で通知世代を
      // 区別する。生存判定は別に決定論的OS endpointで行う。
      // 理由: PIDだけをキーにすると、通知後にワーカーが終了し、OSがそのPIDを無関係な別
      // プロセスへ再利用した場合、再利用先が同じPIDで別の（未報告の）ワーカーとして
      // resume されても「既に通知済みのPID」と誤認して再通知を抑止してしまう。
      //
      // gh api の呼び出しは上の「新着コメントのスキャン」で取得済みの comments をそのまま
      // 再利用し、この判定専用の追加取得は行わない。ワーカーごとに毎周期2回目の全件取得を
      // 行うと、配送処理と同じ周期でAPI呼び出し数が倍になり、レート制限に達すると本Issueが
      // 直そうとしている「配送が止まる」事態を招く（本末転倒）。comments は since=cursor.since
      // で絞られているが、報告コメントが初めて出現するサイクルでは必ずこの取得結果に含まれる
      // （cursor.since はこのサイクルの終わりに comments の最大 created_at まで進むため、
      // 同一サイクル内であれば取りこぼさない。一度検知した後は pid+startTime ベースの重複
      // 排除で再通知しないため、翌サイクル以降 since がその報告コメントを過ぎても問題ない）。
      const staleCheckLiveness = checkWorkerLiveness(workerName, entry, issue);
      if (staleCheckLiveness === 'unknown') {
        // Pending配送の再試行が先にカーソルを更新している場合がある。since は進めず、
        // その更新だけを残してからこのworkerの残りを飛ばす。
        persistCursor(workerName, issue, cursor);
        return;
      }
      const isAlive = staleCheckLiveness === 'alive' && initialLiveness === 'alive';
      if (isAlive && entry.startTime) {
        // 新プロセスが起動した場合は旧プロセスの停止通知キーをクリアする（同一プロセスなら保持し再通知を防ぐ）
        if (cursor.stoppedNotifiedPid !== null) {
          const isSameProcess = cursor.stoppedNotifiedPid === entry.pid
            && cursor.stoppedNotifiedStartTime === entry.startTime;
          if (!isSameProcess) {
            cursor.stoppedNotifiedPid = null;
            cursor.stoppedNotifiedStartTime = null;
            cursor.stoppedNotifiedAt = null;
          }
        }

        const reportResult = getReportStatusSinceStart(comments, workerName, entry.startTime);
        const commentReport = reportResult.status === 'reported' ? reportResult.report : null;
        if (commentReport) {
          cursor.reportedPid = entry.pid;
          cursor.reportedStartTime = entry.startTime;
          cursor.reportedCreatedAt = commentReport.created_at;
        }

        const pendingReportMatches = cursor.staleReportPendingPid === entry.pid
          && cursor.staleReportPendingStartTime === entry.startTime
          && cursor.staleReportPendingCreatedAt;
        const recordedReportMatches = cursor.reportedPid === entry.pid
          && cursor.reportedStartTime === entry.startTime
          && cursor.reportedCreatedAt;
        const latestReport = commentReport || (pendingReportMatches
          ? { created_at: cursor.staleReportPendingCreatedAt }
          : (recordedReportMatches ? { created_at: cursor.reportedCreatedAt } : null));
        const reported = latestReport !== null;
        const alreadyNotified = cursor.staleReportNotifiedPid === entry.pid
          && cursor.staleReportNotifiedStartTime === entry.startTime;
        const reportAgeMs = latestReport ? Date.now() - new Date(latestReport.created_at).getTime() : 0;
        if (reported === true && reportAgeMs < STALE_REPORT_GRACE_MS && !alreadyNotified) {
          // 報告コメントが cursor.since を追い越しても、猶予後の巡回で再評価できるよう
          // 報告時刻をカーソルとは独立して保存する（Issue #386）。
          cursor.staleReportPendingPid = entry.pid;
          cursor.staleReportPendingStartTime = entry.startTime;
          cursor.staleReportPendingCreatedAt = latestReport.created_at;
        } else if (reported === true && reportAgeMs >= STALE_REPORT_GRACE_MS && !alreadyNotified) {
          const elapsed = formatElapsedTime(latestReport.created_at);
          const body = `⚠️ ワーカー "${workerName}" は既に報告を投稿済み（投稿から ${elapsed} 経過）ですが、プロセス（PID ${entry.pid}）が生存しています。終了処理中・作業継続中・プロセスの終了漏れの可能性があります。この状態の間、新しい指示は配送されず待機し続けます。作業状況（未コミット変更・ログ等）を確認し、不要な残留プロセスの場合は終了してください。`;
          let notified = false;
          try {
            const notifyResult = _notifyOrchestrator({ workspace, issue, body });
            notified = notifyResult.status === 0;
            if (!notified) {
              writeErr(`worker-delivery: 居座り通知の投稿に失敗: ${(notifyResult.stderr || '').trim()}`);
            }
          } catch (e) {
            writeErr(`worker-delivery: 居座り通知の投稿に失敗: ${e.message}`);
          }
          // 通知成功時のみ通知済み状態を更新する（HANG_DETECTEDと同じ扱い）。永続化は
          // このワーカーの処理末尾にある共通の writeCursor に任せる（このブロックの後、
          // 新着メッセージのスキャン・配送でも同じ cursor オブジェクトを書き換えるため、
          // ここで個別に保存すると二重書き込みになる）。
          if (notified) {
            cursor.staleReportPendingPid = null;
            cursor.staleReportPendingStartTime = null;
            cursor.staleReportPendingCreatedAt = null;
            cursor.staleReportNotifiedPid = entry.pid;
            cursor.staleReportNotifiedStartTime = entry.startTime;
            cursor.staleReportNotifiedAt = new Date().toISOString();
            writeOut(`STALE_REPORT_DETECTED:${workerName}:${entry.pid} elapsed=${elapsed}`);
          }
        }
      } else if (isAlive) {
        // startTime が無い生存中プロセスで別PIDが動いた場合のみ停止通知キーをクリア
        if (cursor.stoppedNotifiedPid !== null && cursor.stoppedNotifiedPid !== entry.pid) {
          cursor.stoppedNotifiedPid = null;
          cursor.stoppedNotifiedStartTime = null;
          cursor.stoppedNotifiedAt = null;
        }
      } else if (staleCheckLiveness === 'dead' && initialLiveness === 'alive') {
        // 取得の後で終了した。この取得に無い報告がありうるので、停止の判定は次の巡回で行う。
        const report = entry.startTime
          ? getReportStatusSinceStart(comments, workerName, entry.startTime).report
          : null;
        if (report) {
          cursor.reportedPid = entry.pid;
          cursor.reportedStartTime = entry.startTime;
          cursor.reportedCreatedAt = report.created_at;
        }
      } else if (staleCheckLiveness === 'dead') {
        // プロセスが終了した保留報告は次のPIDへ持ち越さない。
        cursor.staleReportPendingPid = null;
        cursor.staleReportPendingStartTime = null;
        cursor.staleReportPendingCreatedAt = null;

        // ── 停止したワーカーの検知（Issue #411） ─────────────────────────
        // ワーカーのプロセスが生存していないことを検知し、報告済みなら通知を省く。
        // 未報告・判定不能は通知して、報告なしで停止したワーカーを見落とさない。
        //
        // 停止記録の異常終了判定には報告状況を使う。cursor.since 以降の新着コメントと、
        // 生存中に観測・永続化した報告（reportedPid+reportedStartTime）を参照し、
        // cursor.since が報告を追い越した後に停止しても正しく「報告済み」と判定する。
        //
        // entry.startTime が null/未記録の場合でも、entry.pid があれば通知する（判定不能として報告）。
        // 重複通知防止キーは pid と worker startTime の組で照合する（同じPIDでも起動記録が異なれば
        // 新しい通知世代として扱う）。
        // プロセスの停止・再起動・削除等の自動介入は一切行わない。
        if (entry.pid) {
          const alreadyNotified = cursor.stoppedNotifiedPid === entry.pid
            && cursor.stoppedNotifiedStartTime === (entry.startTime ?? null);
          if (!alreadyNotified) {
            let reported = null;
            if (entry.startTime) {
              const reportResult = getReportStatusSinceStart(comments, workerName, entry.startTime);
              if (reportResult.status === 'reported') {
                reported = true;
                cursor.reportedPid = entry.pid;
                cursor.reportedStartTime = entry.startTime;
                cursor.reportedCreatedAt = reportResult.report.created_at;
              } else if (reportResult.status === 'unknown') {
                reported = null;
              } else if (cursor.reportedPid === entry.pid && cursor.reportedStartTime === entry.startTime && cursor.reportedCreatedAt) {
                reported = true;
              } else {
                reported = false;
              }
            }

            const stoppedAt = new Date().toISOString();
            try {
              const recordResult = recordDetectedWorkerStop({
                workspace,
                issue,
                workerName,
                entry,
                reported,
                stoppedAt,
              });
              if (recordResult && recordResult.ok === false) {
                const reason = recordResult.error?.message || String(recordResult.error || 'unknown error');
                writeErr(`worker-delivery: ワーカー "${workerName}" (PID ${entry.pid}) の停止記録に失敗: ${reason}`);
              }
            } catch (e) {
              writeErr(`worker-delivery: ワーカー "${workerName}" (PID ${entry.pid}) の停止記録に失敗: ${e.message}`);
            }

            if (reported === true) {
              cursor.stoppedNotifiedPid = entry.pid;
              cursor.stoppedNotifiedStartTime = entry.startTime ?? null;
              cursor.stoppedNotifiedAt = stoppedAt;
            } else {
              const body = `⚠️ ワーカー "${workerName}" のプロセス（PID ${entry.pid}）が停止しています。`;
              let notified = false;
              try {
                const notifyResult = _notifyOrchestrator({ workspace, issue, body });
                notified = notifyResult.status === 0;
                if (!notified) {
                  writeErr(`worker-delivery: 停止通知の投稿に失敗: ${(notifyResult.stderr || '').trim()}`);
                }
              } catch (e) {
                writeErr(`worker-delivery: 停止通知の投稿に失敗: ${e.message}`);
              }
              if (notified) {
                cursor.stoppedNotifiedPid = entry.pid;
                cursor.stoppedNotifiedStartTime = entry.startTime ?? null;
                cursor.stoppedNotifiedAt = stoppedAt;
                writeOut(`STOP_DETECTED:${workerName}:${entry.pid}`);
              }
            }
          }
        }
      }

      // ── 新着候補の抽出 ─────────────────────────────────────────────
      const candidates = [];
      let maxCreated = workerSince;

      for (const c of comments) {
        const cid = c.id;
        if (cid == null) continue;
        if (!c.created_at) continue;

        // 未処理のコメントか
        if (cursor.seenIds.includes(cid)) continue;

        // このワーカー宛てか。計画修正の依頼（msg-send.js --plan-revision）は2通りある。
        // ワーカー自身が送ったものは orchestrator 宛ての報告として投稿されるが、送ったワーカー
        // 自身へ配送する。orchestrator が送ったものは宛先がこのワーカーなので通常の判定で配送する。
        // どちらも配送時（tryResumeAndDeliver）に承認記録を消し、計画用のモデルで再開する。
        const meta = parseMarker(c.body);
        if (!meta) continue;
        const isOwnPlanRevision = meta.kind === 'plan-revision' && meta.from === workerName;
        if (meta.to !== workerName && !isOwnPlanRevision) continue;

        candidates.push({
          cid,
          created_at: c.created_at,
          from: meta.from || '(unknown)',
          body: c.body || '',
        });

        // カーソル追跡用
        if (!maxCreated || c.created_at > maxCreated) {
          maxCreated = c.created_at;
        }
      }

      // カーソルを進める（全コメントの最大 created_at まで）
      for (const c of comments) {
        if (!c.created_at) continue;
        if (!maxCreated || c.created_at > maxCreated) {
          maxCreated = c.created_at;
        }
      }

      // ── 配送 ───────────────────────────────────────────────────────
      let deferred = false;
      for (const candidate of candidates) {
        writeOut(`DETECTED:${workerName}:${candidate.cid}`);

        // 配送前に deliveredIds をチェック（重複防止）。writeCursor の失敗でディスクが
        // 巻き戻っても同一プロセス内で重複配送しないよう、メモリ上の配送済みキャッシュ
        // も併せて確認する（Issue #250）。
        if (cursor.deliveredIds.includes(candidate.cid) || wasDeliveredInMemory(workerName, candidate.cid)) {
          cursor.seenIds.push(candidate.cid);
          continue;
        }

        const deliveryResult = deliverMessage({
          workerName,
          entry,
          message: { from: candidate.from, body: candidate.body },
          workspace,
          homedir,
          issue,
          repo,
          journal: journalFor(workerName, entry, issue, cursor, {
            commentId: candidate.cid, from: candidate.from, body: candidate.body,
          }),
        });
        recordWorkerLiveness(workerName, entry, issue, deliveryResult.workerState);
        if (deliveryResult.method === 'cursor-unwritable') {
          // 保存できるようになった巡回で改めて検出する。
          deferred = true;
          continue;
        }
        if (deliveryResult.stopsDelivery) {
          persistCursor(workerName, issue, cursor);
          throw deliveryStopError(deliveryResult.error);
        }

        cursor.seenIds.push(candidate.cid);

        if (deliveryResult.success) {
          cursor.deliveredIds.push(candidate.cid);
          markDeliveredInMemory(workerName, candidate.cid);
          writeOut(`DELIVERED:${workerName}:${candidate.cid}`);
        } else {
          // 配送失敗 → pending に記録
          cursor.pendingDeliveries[String(candidate.cid)] = {
            retries: 1,
            lastAttempt: new Date().toISOString(),
            lastError: deliveryResult.error || 'unknown',
            lastMethod: deliveryResult.method,
            lastFrom: candidate.from,
            lastBody: candidate.body,
          };
          writeOut(`DELIVERY_FAILED:${workerName}:${candidate.cid}:${deliveryResult.error || 'unknown'}`);
        }
        commitDelivery(workerName, issue, cursor, deliveryResult.receiptPath);
      }

      // ── カーソルを進める ──────────────────────────────────────────
      // candidates がいても既に配送済み（または配送失敗）の場合はカーソルを進める。
      // msg-poll.js と同様、since の境界に関する仮定を置かず seenIds で重複防止する。
      if (!deferred && maxCreated && maxCreated !== workerSince) {
        cursor.since = maxCreated;
      }

      // 保存の失敗は次の巡回で再試行する。
      persistCursor(workerName, issue, cursor);
  }

  return { prepare, execute };
}

let _writeCursor = writeCursor;
let _readContract = readContract;
let _clearContract = clearContract;

module.exports = {
  _setObserveWorker: (fn) => { _observeWorker = fn || observeWorker; },
  _setSleep: (fn) => { _sleep = fn; },
  _setNotifyOrchestrator: (fn) => { _notifyOrchestrator = fn; },
  // 実装を直接参照（テストが注入を戻す際の復元用。PR #251 の引数検証テストから使う）
  _notifyOrchestrator,
  _setReadContract: (fn) => { _readContract = fn || readContract; },
  _setClearContract: (fn) => { _clearContract = fn || clearContract; },
  _setParentLiveness: (value) => { _parentLiveness = value || processLiveness; },
  _setRecordCycleEvent: (fn) => { _recordCycleEvent = fn || recordCycleEvent; },
  _setWriteCursor: (fn) => { _writeCursor = fn || writeCursor; },
  DEFAULT_HANG_THRESHOLD_MS,
  createDeliveryEngine,
  readCursor,
  writeCursor,
  cursorPath,
  stateDir,
  receiptPathFor,
  loadWorkers,
  tryResumeAndDeliver,
  deliverMessage,
  shouldRetry,
};
