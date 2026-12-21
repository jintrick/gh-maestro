#!/usr/bin/env node
// worker-supervisor.js — 全ワーカーのGitHub Issueインボックスを監視し、
// 新着メッセージを検出して各エージェントに配送する常駐プロセス
//
// Usage:
//   node worker-supervisor.js --workspace <path> [--interval <sec>]
//
// アーキテクチャ:
//   - 各ワーカーのIssueをポーリングし、自分宛ての新着コメントを検出する
//   - スキャンロジックは msg-poll.js の parseMarker / parseCommentsResponse を再利用
//   - カーソルは .gh-maestro/records/<owner>/<id>/workers/<worker>/cursor.json に永続化
//   - 配送は Adapter 層（scripts/shared/inbox-adapters/）経由でエージェント種別に応じた方法で行う
//   - 稼働中のエージェントには一切書き込まず、休止するのを待って resume する
//   - 休止中のエージェントは pending キューに保持し、再開時に配送
//
// 信頼性:
//   - カーソル永続化（since + seenIds）による再起動後の継続
//   - 配送済みID管理による重複配送防止
//   - 配送失敗時の指数バックオフリトライ（最大5回）
//   - PID registry と orchestrator msg-poll lease の世代監視によるライフサイクル管理
//   - resume直後の生存確認（spawnの成功=プロセス生存し続けることではないため、短い猶予後に
//     PIDで再確認する。消えていればDELIVEREDにせずresume-failedとして扱う）
//   - リトライ断念時のorchestrator通知（stderrへのログだけでは誰も気づけないため、
//     resident-audit経由でorchestratorの監視へ届ける）
//   - 未報告のまま居座るワーカーの通知（Issue #263。ワーカーが直近の起動以降に既に報告を
//     投稿しているのにプロセスが生存し続けている異常を、経過時間ではなく報告コメントの
//     有無で検知しorchestratorへ通知する。msg-send.js側の追伸拒否ガードと対になる）
//
// 既存ポーリングとの関係:
//   - ワーカーの自己ポーリング（msg-poll.js Monitor経由）を置き換える
//   - orchestrator inbox監視（msg-poll.js orchestratorモード）とは独立（別の監視対象）
//   - poll-pr.js / poll-reviews.js とは監視対象が異なり競合しない

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('./shared/child-process');
const { resolveWorkspace, parseFlags } = require('./shared/workspace');
const { isExistingWorkspaceDirectory } = require('./shared/storage-layout');
const { normalizeWorkerEntry } = require('./shared/worker-entry');
const { resolveAgentConfig } = require('./shared/resolve-config');
const { resolveAdapter } = require('./shared/inbox-adapters');
const { buildAgentResumeCommandArgs, selectAgentConfigForModelPhase } = require('./shared/agent-launch');
const { launchAgentHeadless, workerLogPath } = require('./shared/headless-launch');
const { buildWorkerEnv } = require('./shared/worker-env');
const { readWorkersRaw, updateWorkerProcess } = require('./shared/workers-registry');
const { deriveRoleFromSkill, buildReviewManagerLaunchSpec } = require('./shared/worker-factory');
const { recordCycleEvent, readCycleEvents, workerProjection, sameStartInstant } = require('./shared/cycle-metrics');
const { observeWorker } = require('./shared/worker-liveness');
const {
  registerProcess,
  findRunningInstance,
  cleanup: lifecycleCleanup,
} = require('./process-lifecycle');
const processLiveness = require('./shared/process-liveness');
const {
  acquireResidentLease,
  msgPollRole,
  WORKER_SUPERVISOR_ROLE,
} = require('./shared/worker-lease');
const { notifyWatchdogExit } = require('./shared/watchdog-exit-notify');
const { recordResidentNotification } = require('./shared/resident-audit');
const { checkResidentForceGuard } = require('./shared/resident-force-guard');
const { runningLegacyWorkerSupervisorPids } = require('./shared/worker-supervisor-control');

// テスト注入。既定は実装。
let _parentLiveness = processLiveness;
const defaultParentDeathExit = (code) => process.exit(code);
let _parentDeathExit = defaultParentDeathExit;
let _recordCycleEvent = recordCycleEvent;

const { listComments, parseCommentsResponse } = require('./shared/gh-comments');
// msg-poll.js のスキャンロジックを再利用（マーカーパースのみ）
const { parseMarker } = require('./msg-poll');
const {
  getReportStatusSinceStart,
  formatElapsedTime,
} = require('./shared/worker-report-check');
const { atomicWriteJson } = require('./shared/atomic-write');
const { readContract, clearContract } = require('./shared/response-contract');
const { readModelPhase, writeModelPhase, modelPhasePath } = require('./shared/model-phase');
const { createWriteFailureMonitor } = require('./shared/write-failure-warning');
const closedPrGuard = require('./shared/closed-pr-guard');
const { ARTIFACTS, legacyWorkerOwner, recordPath, recordRoot } = require('./shared/record-paths');
const { inspectRunningReviewManager, reviewManagerStartingPath } = require('./shared/running-review-managers');
const { reviewArtifactPath } = require('./shared/review-manager-paths');
const { inspectReviewManagerResult } = require('./shared/review-manager-generation');

// ── 定数 ──────────────────────────────────────────────────────────────────

const DEFAULT_INTERVAL_SEC = 20;
const GH_TIMEOUT_MS = 30000;
const MAX_SEEN_IDS = 200;
const MAX_RETRIES = 5;
const RETRY_BASE_DELAY_MS = 10000;
const DEFAULT_HANG_THRESHOLD_MS = 20 * 60 * 1000; // 20分
const STALE_REPORT_GRACE_MS = 10 * 1000;
const MSG_POLL_RECONNECT_GRACE_MS = 15 * 1000;

const USAGE = `worker-supervisor.js — 全ワーカーのGitHub Issueインボックスを監視し新着メッセージを配送する

Usage: node worker-supervisor.js --workspace <path> [--interval <sec>] [--force] [--once]

Options:
  --workspace <path>     ワークスペースパス（必須。存在するディレクトリであること。無ければ何も作らず code 1）
  --interval <sec>       ポーリング間隔（秒、既定: ${DEFAULT_INTERVAL_SEC}）
  --hang-threshold-sec <sec>
                         ハング判定の閾値（秒、ログ更新がこの時間以上止まったら通知。既定: 1200=20分）
  --force                既に同じworkspaceで稼働中のSupervisorがいても、既存プロセスへ停止要求を
                          送ってから起動する（role lease の判定を無効化せず、引き継げなければ
                          exit 1 する。既定では多重起動を検知して exit 1 する）
  --once                 1回だけスキャンして終了する（継続ポーリングしない。テスト・手動実行用）

Output (stdout):
  検出・配送イベントを1行ずつ出力:
    SCAN_START source=worker-supervisor.js scope=worker-delivery-scan orchestrator-inbox=separate-msg-poll.js
    DETECTED:<workerName>:<commentId>
    DELIVERED:<workerName>:<commentId>
    DELIVERY_FAILED:<workerName>:<commentId>:<reason>
    RETRYING:<workerName>:<commentId>:<attempt>
    HANG_DETECTED:<workerName>:<pid> elapsed=<duration>
    HANG_RESUMED:<workerName>:<pid>
    STALE_REPORT_DETECTED:<workerName>:<pid> elapsed=<duration>
    STOP_DETECTED:<workerName>:<pid>
    REVIEW_MANAGER_STOP_DETECTED:<PR>:<pid>
    REVIEW_MANAGER_STATE_UNKNOWN:<PR>
    SCAN_END:<workers>:<detected> source=worker-supervisor.js scope=worker-delivery-scan workers=<workers> detected=<detected> orchestrator-inbox=separate-msg-poll.js

Description:
  workers.json に登録された全ワーカーのIssueを定期ポーリングし、
  各ワーカー宛ての新着メッセージを検出・配送する。
  カーソル・配送状態は .gh-maestro/records/ 配下に永続化され、
  プロセス再起動後も未配送メッセージを失わずに再開できる。旧配置からの移行は
  migrate-records.js が単一の責務として扱う。
  ハング検知: ワーカーのログファイル更新（ただし現在のプロセスの起動時刻より前の
    更新は基準にしない）が一定時間（--hang-threshold-sec）以上止まっている場合、
    HANG_DETECTEDを出力しorchestratorへ通知する。その後、通知した本人（同一PID+
    起動時刻）が復帰した場合のみHANG_RESUMEDを出力する。通知抑止にはworkers.jsonのPIDとworker起動時刻をカーソルキーとして使う。これは通知世代の補助情報であり、生死の判定は決定論的OS endpointを使う。
  居座り検知: ワーカーが自分の直近の起動以降に既に報告を投稿済みで、報告から10秒以上経過してもendpointがaliveの場合、STALE_REPORT_DETECTEDを出力しorchestratorへ通知する（ハング検知とは独立）。通知抑止はPIDとworker起動時刻をカーソルキーとして使う。
  停止検知: workers.json に登録されたワーカーのendpointがdeadと判定された場合、起動後のorchestrator宛て報告が確認できた停止では通知を省き、それ以外（未報告または判定不能）はSTOP_DETECTEDを出力してorchestratorへ停止の事実を通知する。該当起動回の停止記録（worker-stopped）が cycle-metrics.jsonl に未記録であれば停止時刻を記録する。プロセスの停止・再起動・削除等の自動介入は行わない。
  Review Manager停止検知: records/pr/<PR>/review/manager.running を既存の同一性確認で調べる。結果artifactも終了フックの異常終了通知も無い停止だけを通知し、既存cursorで同じプロセスへの重複通知を抑える。判定不能もPR付きで知らせ、Review Managerの停止・再起動・workers.json登録は行わない。
  orchestrator msg-poll の決定論的endpointと世代を確認し、monitor takeover中は新しいmsg-pollへの接続を待つ。
  一定時間以内に再接続できなければ、通常終了して自分のleaseを解放する。`;

/**
 * orchestrator msg-poll の生死と世代を、その role の決定論的 endpoint から観測する。
 *
 * role lease ファイルは停止用の補助メタデータであり、保存に失敗しても msg-poll の
 * 所有は失われない（worker-lease.js の acquireResidentEndpointLease）。lease を読んで
 * 判定すると、生きている msg-poll を「戻らない」と誤認して終了してしまうため、
 * endpoint と、claim と同時に書かれる manifest だけを正本にする。
 *
 * @returns {{ state: 'alive'|'dead'|'unknown', processRef: string|null, pid: number|null, error: Error|null }}
 */
function observeOrchestratorMsgPoll(workspace, checker = processLiveness) {
  let observed;
  try {
    observed = checker.observeResource({ workspace, kind: 'resident', name: msgPollRole('orchestrator') });
  } catch (error) {
    // manifest 破損（LIVENESS_CORRUPT）を含む。破損は修復せず unknown として報告する。
    return { state: 'unknown', processRef: null, pid: null, error };
  }
  if (observed.state === 'alive') {
    return { state: 'alive', processRef: observed.ref, pid: observed.manifest?.pid ?? null, error: null };
  }
  if (observed.state === 'dead') return { state: 'dead', processRef: null, pid: null, error: null };
  return { state: 'unknown', processRef: null, pid: null, error: observed.error || null };
}

// ── gh 呼び出し（テストで注入可能） ────────────────────────────────────────

let _ghRepoView = (opts = {}) => {
  return spawnSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'],
    { encoding: 'utf8', timeout: GH_TIMEOUT_MS, ...opts });
};

let _ghApiComments = (repo, issue, since, opts = {}) => {
  const callOpts = { ...opts, per_page: 100 };
  if (since) callOpts.since = since;
  return listComments(repo, issue, callOpts);
};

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

// 配送を断念した際に orchestrator へ通知する（テストで注入可能）。worker-supervisor.js は
// ワーカーではないため GH_MAESTRO_WORKER は設定せず、--from/--issue を明示して投稿する。
// msg-send.js は本文を位置引数で受け付けない（--stdin / --body-file のみ）ため、
// spawnSync の input で stdin 経由に渡す。
// 非ワーカーコンテキストの msg-send.js は宛先を位置引数（recipient）で受け取る。
// 省略すると recipient が undefined になり usage エラーで必ず送信失敗する（PR #251 レビュー指摘）。
let _notifyOrchestrator = ({ workspace, issue, body }) => {
  recordResidentNotification({ workspace, source: 'worker-supervisor', issue, body });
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

/**
 * ワーカーのカーソル状態を読み込む。
 * ファイルが無い・壊れている場合は初期状態を返す。
 *
 * @param {string} workspace
 * @param {string} workerName
 * @returns {{ since: string|null, seenIds: number[], deliveredIds: number[], pendingDeliveries: object, hangNotifiedPid: number|null, hangNotifiedStartTime: string|null, hangNotifiedAt: string|null, staleReportPendingPid: number|null, staleReportPendingStartTime: string|null, staleReportPendingCreatedAt: string|null, staleReportNotifiedPid: number|null, staleReportNotifiedStartTime: string|null, staleReportNotifiedAt: string|null, stoppedNotifiedPid: number|null, stoppedNotifiedStartTime: string|null, stoppedNotifiedAt: string|null, reportedPid: number|null, reportedStartTime: string|null, reportedCreatedAt: string|null }}
 */
function emptyCursor() {
  return {
    since: null, seenIds: [], deliveredIds: [], pendingDeliveries: {},
    hangNotifiedPid: null, hangNotifiedStartTime: null, hangNotifiedAt: null,
    staleReportPendingPid: null, staleReportPendingStartTime: null, staleReportPendingCreatedAt: null,
    staleReportNotifiedPid: null, staleReportNotifiedStartTime: null, staleReportNotifiedAt: null,
    stoppedNotifiedPid: null, stoppedNotifiedStartTime: null, stoppedNotifiedAt: null,
    reportedPid: null, reportedStartTime: null, reportedCreatedAt: null,
  };
}

function readCursor(workspace, workerName, { strict = false } = {}) {
  const cp = cursorPath(workspace, workerName);
  let raw;
  try {
    raw = fs.readFileSync(cp, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyCursor();
    if (strict) throw new Error(`worker cursor の読み取りに失敗しました: ${cp}: ${error.message}`);
    return emptyCursor();
  }

  try {
    const parsed = JSON.parse(raw);
    if (strict && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
      throw new Error('cursorのトップレベルがオブジェクトではありません');
    }
    if (strict && ((parsed.stoppedNotifiedPid != null
      && (!Number.isSafeInteger(parsed.stoppedNotifiedPid) || parsed.stoppedNotifiedPid <= 0))
      || (parsed.stoppedNotifiedStartTime != null && typeof parsed.stoppedNotifiedStartTime !== 'string')
      || (parsed.stoppedNotifiedAt != null && typeof parsed.stoppedNotifiedAt !== 'string'))) {
      throw new Error('停止通知カーソルの形式が不正です');
    }
    return {
      since: typeof parsed.since === 'string' ? parsed.since : null,
      seenIds: Array.isArray(parsed.seenIds) ? parsed.seenIds : [],
      deliveredIds: Array.isArray(parsed.deliveredIds) ? parsed.deliveredIds : [],
      pendingDeliveries:
        parsed.pendingDeliveries && typeof parsed.pendingDeliveries === 'object' && !Array.isArray(parsed.pendingDeliveries)
          ? parsed.pendingDeliveries : {},
      hangNotifiedPid: typeof parsed.hangNotifiedPid === 'number' ? parsed.hangNotifiedPid : null,
      hangNotifiedStartTime: typeof parsed.hangNotifiedStartTime === 'string' ? parsed.hangNotifiedStartTime : null,
      hangNotifiedAt: typeof parsed.hangNotifiedAt === 'string' ? parsed.hangNotifiedAt : null,
      staleReportPendingPid: typeof parsed.staleReportPendingPid === 'number' ? parsed.staleReportPendingPid : null,
      staleReportPendingStartTime: typeof parsed.staleReportPendingStartTime === 'string' ? parsed.staleReportPendingStartTime : null,
      staleReportPendingCreatedAt: typeof parsed.staleReportPendingCreatedAt === 'string' ? parsed.staleReportPendingCreatedAt : null,
      staleReportNotifiedPid: typeof parsed.staleReportNotifiedPid === 'number' ? parsed.staleReportNotifiedPid : null,
      staleReportNotifiedStartTime: typeof parsed.staleReportNotifiedStartTime === 'string' ? parsed.staleReportNotifiedStartTime : null,
      staleReportNotifiedAt: typeof parsed.staleReportNotifiedAt === 'string' ? parsed.staleReportNotifiedAt : null,
      stoppedNotifiedPid: typeof parsed.stoppedNotifiedPid === 'number' ? parsed.stoppedNotifiedPid : null,
      stoppedNotifiedStartTime: typeof parsed.stoppedNotifiedStartTime === 'string' ? parsed.stoppedNotifiedStartTime : null,
      stoppedNotifiedAt: typeof parsed.stoppedNotifiedAt === 'string' ? parsed.stoppedNotifiedAt : null,
      reportedPid: typeof parsed.reportedPid === 'number' ? parsed.reportedPid : null,
      reportedStartTime: typeof parsed.reportedStartTime === 'string' ? parsed.reportedStartTime : null,
      reportedCreatedAt: typeof parsed.reportedCreatedAt === 'string' ? parsed.reportedCreatedAt : null,
    };
  } catch (error) {
    if (strict) throw new Error(`worker cursor の解析に失敗しました: ${cp}: ${error.message}`);
    return emptyCursor();
  }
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
  });
}

// ── workers.json 読み込み ─────────────────────────────────────────────────

/**
 * workers.json を読み込み、正規化情報と元の process identity record を Map に返す。
 * orchestrator エントリは除外する。
 *
 * @param {string} workspace
 * @returns {Map<string, { pid: number|null, startTime: string|null, agentId: string|null, issue: number|null }>}
 */
function loadWorkers(workspace) {
  const map = new Map();
  const raw = readWorkersRaw(workspace);
  if (!raw) return map;

  for (const [name, entry] of Object.entries(raw)) {
    if (name === 'orchestrator') continue;
    const normalized = normalizeWorkerEntry(entry);
    map.set(name, { ...normalized, rawProcessEntry: entry });
  }

  return map;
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
 * @returns {{ success: boolean, method: string, error?: string, newPaneId?: string }}
 */
function tryResumeAndDeliver({ workerName, agentId, skill, issue, message, workspace, homedir, baseBranch, repo, modelPhase }) {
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
  const contract = _readContract(workspace, workerName);
  let contractArg = '';
  if (contract && contract.type === 'artifact-or-message') {
    contractArg = JSON.stringify({ ...contract, sinceTimestamp });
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
          path.join(__dirname, 'worker-exit-hook.js'),
          workspace, '', logPath, sinceTimestamp, String(logOffset),
          contractArg,
        ],
      },
    });
  } catch (e) {
    return { success: false, method: 'resume-failed', error: `プロセス起動失敗: ${e.message}` };
  }

  // spawn が pid を返したことは、起動先プロセスが生存し続けていることを保証しない
  // （実障害: resumeが成功と誤認識され、起動直後に消滅したワーカーが誰にも気づかれず
  // 放置された）。短い猶予を置いてから生存確認する。
  _sleep(RESUME_LIVENESS_GRACE_MS);
  if (_parentLiveness.observe(launched.processRef) !== 'alive') {
    return { success: false, method: 'resume-failed', error: `resume直後に pid ${launched.pid} が消失しました（起動直後のクラッシュの可能性）。ログ: ${logPath}` };
  }

  // ワーカーが計画用の引数で動き出したので、記録を計画中に変える。workers.json の更新より
  // 前に行うのは、更新だけが失敗したとき（ワーカーは計画用のモデルで動いている）にも記録を
  // 動いているモデルに合わせるため。
  if (isPlanRevisionDelivery) {
    markPlanningAfterPlanRevisionDelivered({ workspace, workerName, issue });
  }

  // 登録（workers.json）と開始の記録に同じ時刻を使う。別々に採ると数ミリ秒ずれ、
  // 停止の記録と対応付かなくなる（Issue #692）。
  const resumedAt = new Date().toISOString();
  try {
    const updated = updateWorkerProcess(workspace, workerName, { ...launched, startedAt: resumedAt });
    if (!updated) {
      // updateWorkerProcess の false はエントリ不在のみ（破損は throw でここに来ない）。
      return { success: false, method: 'resume-failed', error: `workers.json に worker "${workerName}" のエントリがありません` };
    }
  } catch (e) {
    // レジストリ破損・読み取り不能（readWorkersRaw の throw）。「エントリ不在」とは区別して
    // 報告しないと、破損が「ワーカーが見つからない」に化けて診断を誤誘導する（Issue #275
    // 項目1）。resume-failed としてバックオフに乗せる。
    return { success: false, method: 'resume-failed', error: `workers.json の読み取り・解析に失敗しました: ${e.message}` };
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

  return { success: true, method: 'resume', pid: launched.pid };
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
function deliverMessage({ workerName, entry, message, workspace, homedir, issue, repo }) {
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

// ── メインロジック ────────────────────────────────────────────────────────

/**
 * 引数バリデーションと初期化を行い、poll 実行に必要なオブジェクトを返す。
 *
 * @param {string[]} [argsOverride]  省略時は process.argv.slice(2)
 * @param {{ streamOutput?: boolean }} [opts]
 * @returns {{
 *   code: number, lines: string[], errLines: string[],
 *   runOnce: (() => void) | null,
 *   onceMode: boolean,
 *   intervalMs: number,
 *   workspace: string,
 *   residentIdentity: string, 不透明なProcessRef
 * }}
 */
function main(argsOverride, opts = {}) {
  const { streamOutput = false, env = process.env } = opts;
  const out = [];
  const err = [];

  const writeOut = (s) => {
    out.push(s);
    if (streamOutput) process.stdout.write(s + '\n');
  };
  const writeErr = (s) => {
    err.push(s);
    if (streamOutput) process.stderr.write(s + '\n');
  };

  const args = argsOverride || process.argv.slice(2);

  let values;
  try {
    ({ values } = parseFlags(args, {
    flags: { '--workspace': {}, '--interval': {}, '--hang-threshold-sec': {} },
      booleans: ['--once', '--force', '--help', '-h'],
      // 未知フラグ・位置引数はパーサ側で拒否される（argv-parsing-pitfalls参照）。
      positionals: { min: 0, max: 0 },
    }));
  } catch (e) {
    if (e.name !== 'ArgsValidationError') throw e;
    if (e.helpRequested) {
      writeOut(USAGE);
      return { code: 0, lines: out, errLines: err, runOnce: null, onceMode: false, intervalMs: 0, workspace: '' };
    }
    for (const ve of e.errors) writeErr(`worker-supervisor: ${ve.message}`);
    writeErr(USAGE);
    return { code: 1, lines: out, errLines: err, runOnce: null, onceMode: false, intervalMs: 0, workspace: '' };
  }

  if (values['--help'] || values['-h']) {
    writeOut(USAGE);
    return { code: 0, lines: out, errLines: err, runOnce: null, onceMode: false, intervalMs: 0, workspace: '' };
  }

  const onceMode = values['--once'] === true;
  const force = values['--force'] === true;

  // ── 強制置き換えガード（Issue #384） ──────────────────────────────────
  // 本番の常駐プロセスはワーカーの作業対象ではない。オーケストレーターまたは人間
  // （GH_MAESTRO_WORKER=orchestrator / human）の名乗りがある場合のみ許可し、
  // 名乗りが無い場合やワーカー名乗りは role lease 取得や停止要求の前に即座に拒否する。
  if (force) {
    const guardRes = checkResidentForceGuard(env);
    if (!guardRes.allowed) {
      writeErr(guardRes.message);
      return { code: 1, lines: out, errLines: err, runOnce: null, onceMode: false, intervalMs: 0, workspace: '', residentLease: null };
    }
  }

  const workspace = resolveWorkspace(values['--workspace']);
  if (!workspace) {
    writeErr('worker-supervisor: ワークスペースを解決できません。--workspace を指定するか、.gh-maestro/ のあるディレクトリで実行してください。');
    return { code: 1, lines: out, errLines: err, runOnce: null, onceMode: false, intervalMs: 0, workspace: '' };
  }

  // 存在しない作業フォルダでは lease 取得（mkdir -p）や gh 呼び出しへ進ませない。
  // 確認できないときも安全と判定できないため、起動を中止する（フェイルクローズ）。
  try {
    if (!isExistingWorkspaceDirectory(workspace)) {
      writeErr(`worker-supervisor: ワークスペースのディレクトリが存在しません: ${workspace}`);
      return { code: 1, lines: out, errLines: err, runOnce: null, onceMode: false, intervalMs: 0, workspace: '', residentLease: null };
    }
  } catch (error) {
    writeErr(`worker-supervisor: ワークスペースの存在を確認できないため起動を中止しました: ${error.message}`);
    return { code: 1, lines: out, errLines: err, runOnce: null, onceMode: false, intervalMs: 0, workspace: '', residentLease: null };
  }

  // intervalMs/hangThresholdMs は lease 拒否・例外時の早期 return でも参照するため、
  // role lease 取得より前に確定させる（TDZ 回避）。
  const intervalMs = (parseInt(values['--interval'] || String(DEFAULT_INTERVAL_SEC)) || DEFAULT_INTERVAL_SEC) * 1000;
  const hangThresholdMs = (parseInt(values['--hang-threshold-sec'] || String(Math.round(DEFAULT_HANG_THRESHOLD_MS / 1000))) || DEFAULT_HANG_THRESHOLD_MS / 1000) * 1000;

  // Upgrade bridge: the old process uses a different script/role identity,
  // so acquiring the new lease alone cannot prevent overlap.
  let legacyPids = [];
  try {
    legacyPids = runningLegacyWorkerSupervisorPids(workspace);
  } catch (error) {
    writeErr(`worker-supervisor: 改名前の常駐プロセス状態を確認できないため起動を中止しました: ${error.message}`);
    return { code: 1, lines: out, errLines: err, runOnce: null, onceMode, intervalMs, workspace, residentLease: null };
  }
  if (legacyPids.length > 0 && !force) {
    writeErr(`worker-supervisor: 改名前の常駐プロセスを検出したため起動を拒否しました（pid: ${legacyPids.join(', ')}）。`);
    return { code: 1, lines: out, errLines: err, runOnce: null, onceMode, intervalMs, workspace, residentLease: null };
  }

  // ── 常駐プロセス用 role lease（Issue #240） ─────────────────────────────
  // 外部副作用（新着配送）を持つため --once でも排他する。取得は workspace 解決直後・
  // gh 呼び出しより前に行い、多重起動時は無駄な外部呼び出しを避けて即拒否する。
  // workspace 表記の差異（大文字小文字・末尾スラッシュ等）でもすり抜けないよう、
  // role lease は workspace を canonicalWorkspace で正規化して排他する（Issue #240）。
  // leaseとPID registryへ同じプロセスidentityを保存するため、OS endpoint参照はここで
  // 一度だけ捕捉する。workerのstartTimeは経過時間と報告境界用の記録であり、生死判定には使わない。
  const residentIdentity = _parentLiveness.prepareSelf({
    workspace,
    kind: 'resident',
    name: WORKER_SUPERVISOR_ROLE,
  });
  let residentLease = null;
  {
    const role = WORKER_SUPERVISOR_ROLE;
    const handoffTargets = () => {
      const dup = findRunningInstance(workspace, {
        script: 'worker-supervisor.js', workerName: null, failOnReadError: true,
      });
      return [...new Set([...(dup ? [dup.pid] : []), ...legacyPids])];
    };
    try {
      const res = acquireResidentLease({
        workspace,
        role,
        handoff: force,
        handoffStopTargets: handoffTargets,
        env,
        processRef: residentIdentity,
      });
      if (!res.acquired) {
        // 引き継ぎ期限超過（--force で既存所有者が終了しなかった）
        writeErr(
          `worker-supervisor: role "${role}" を引き継げませんでした（${res.reason}）` +
          (res.ownerPid ? `。既存プロセス pid=${res.ownerPid} が終了しません` : '') +
          `。既存プロセスを終了させてから再試行してください。`
        );
        return { code: 1, lines: out, errLines: err, runOnce: null, onceMode, intervalMs, workspace, residentLease: null };
      }
      residentLease = res;
    } catch (e) {
      writeErr(`worker-supervisor: 重複起動を検出しました。${e.message}`);
      writeErr('既存プロセスを終了させてから再起動するか、--force で引き継いでください。');
      return { code: 1, lines: out, errLines: err, runOnce: null, onceMode, intervalMs, workspace, residentLease: null };
    }
  }

  // リポジトリ解決
  const ghOpts = { cwd: workspace };
  const repoResult = _ghRepoView(ghOpts);
  if (repoResult.status !== 0) {
    writeErr(`worker-supervisor: リポジトリを解決できません: ${repoResult.stderr || '(empty)'}`);
    return { code: 1, lines: out, errLines: err, runOnce: null, onceMode: false, intervalMs: 0, workspace: '', residentLease };
  }
  const repo = repoResult.stdout.trim();
  if (!repo) {
    writeErr('worker-supervisor: リポジトリを解決できません（空のレスポンス）。');
    return { code: 1, lines: out, errLines: err, runOnce: null, onceMode: false, intervalMs: 0, workspace: '', residentLease };
  }

  // ホームディレクトリ（エージェント設定解決用）
  const homedir = process.env.HOME || process.env.USERPROFILE || '';

  // ── 書き込み連続失敗の警告（Issue #250） ─────────────────────────────
  // カーソル永続化（writeCursor）の失敗（他プロセスがカーソルファイルを掴んでいる等の
  // EPERM）は次のサイクルで再試行されるが、連続失敗が続くと配送済み状態がディスクに
  // 永続化されない。連続失敗が閾値（5回≒約100秒）に達したら orchestrator へ警告する。
  // カウンタはプロセス全体でなくワーカー単位で持つ（あるワーカーの成功が別ワーカーの
  // 連続失敗をリセットしないようにするため）。
  const writeFailureMonitors = new Map(); // workerName → monitor
  const getWriteFailureMonitor = (workerName, issue) => {
    let monitor = writeFailureMonitors.get(workerName);
    if (!monitor) {
      monitor = createWriteFailureMonitor({
        notify: ({ count, detail }) => {
          const body = `⚠️ ワーカー "${workerName}" のカーソル書き込みが ${count} 回連続で失敗しています（他プロセスが cursor ファイルを掴んでいる可能性）。最新のエラー: ${detail}`;
          let res;
          try {
            res = _notifyOrchestrator({ workspace, issue, body });
          } catch (e) {
            writeErr(`worker-supervisor: 書き込み連続失敗の警告の送信に失敗: ${e.message}`);
            return;
          }
          if (res.status !== 0) {
            writeErr(`worker-supervisor: 書き込み連続失敗の警告の送信に失敗: ${(res.stderr || '').trim()}`);
          }
        },
      });
      writeFailureMonitors.set(workerName, monitor);
    }
    return monitor;
  };
  const persistCursor = (workerName, issue, cursor) => {
    cursor.seenIds = cursor.seenIds.slice(-MAX_SEEN_IDS);
    cursor.deliveredIds = cursor.deliveredIds.slice(-MAX_SEEN_IDS);
    try {
      writeCursor(workspace, workerName, cursor);
      getWriteFailureMonitor(workerName, issue).onSuccess();
      return true;
    } catch (error) {
      writeErr(`worker-supervisor: ${workerName} のカーソル保存に失敗しました: ${error.message}`);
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
        `worker-supervisor: worker "${workerName}" (pid ${entry.pid ?? 'unknown'}) の生死が不明なため、この周回では処理をスキップします`
      );
    }
    if (notification.notified) return;

    const body = `⚠️ ワーカー "${workerName}" (PID ${entry.pid ?? 'unknown'}) の生死を判定できないため、worker-supervisor はこの周回で再開せずスキップしました。停止・削除も行いません。`;
    try {
      const result = _notifyOrchestrator({ workspace, issue, body });
      if (result && result.status === 0) {
        notification.notified = true;
      } else {
        writeErr(`worker-supervisor: worker "${workerName}" の生死不明通知に失敗: ${(result?.stderr || '').trim() || '通知コマンドが成功を返しませんでした'}`);
      }
    } catch (notifyError) {
      writeErr(`worker-supervisor: worker "${workerName}" の生死不明通知に失敗: ${notifyError.message}`);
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
        writeErr(`worker-supervisor: PR #${pr} の Review Manager 判定不能通知に失敗: ${(result?.stderr || '').trim() || '通知コマンドが成功を返しませんでした'}`);
      }
    } catch (notifyError) {
      writeErr(`worker-supervisor: PR #${pr} の Review Manager 判定不能通知に失敗: ${notifyError.message}`);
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

  const findAbnormalExitNotification = ({ issue, workerName, startTime }) => {
    if (!startTime || !Number.isFinite(Date.parse(startTime))) {
      return { status: 'unknown', error: '起動時刻が無いため異常終了通知の世代を照合できません' };
    }
    const apiResult = _ghApiComments(repo, String(issue), null, { cwd: workspace });
    if (!apiResult || apiResult.status !== 0) {
      return { status: 'unknown', error: `Issue コメントを取得できません: ${apiResult?.stderr || apiResult?.error?.message || '(empty)'}` };
    }

    let comments;
    try {
      comments = parseCommentsResponse(apiResult.stdout);
    } catch (error) {
      return { status: 'unknown', error: `Issue コメントのJSONを解析できません: ${error.message}` };
    }
    if (!Array.isArray(comments)) {
      return { status: 'unknown', error: 'Issue コメントの応答が配列ではありません' };
    }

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

  const scanReviewManagers = () => {
    const prRoot = path.join(recordRoot(workspace), 'pr');
    let prEntries;
    try {
      prEntries = fs.readdirSync(prRoot, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') {
        unknownReviewManagerNotifications.clear();
        return;
      }
      reportUnknownReviewManager({ pr: 'unknown', reason: `records/pr を走査できません: ${error.message}` });
      return;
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
        cursor = readCursor(workspace, owner.workerName, { strict: true });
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

      const abnormalExit = findAbnormalExitNotification(owner);
      if (abnormalExit.status === 'unknown') {
        reportUnknownReviewManager({ pr, pid: manager.pid, startTime: owner.startTime, issue: owner.issue, reason: abnormalExit.error });
        continue;
      }
      if (abnormalExit.status === 'reported') {
        cursor.stoppedNotifiedPid = manager.pid;
        cursor.stoppedNotifiedStartTime = owner.startTime ?? null;
        cursor.stoppedNotifiedAt = new Date().toISOString();
        const persisted = persistCursor(owner.workerName, owner.issue, cursor);
        if (!persisted) {
          stoppedReviewManagerNotificationsAwaitingCursor.set(owner.workerName, stopGeneration);
          writeErr(`worker-supervisor: PR #${pr} の異常終了通知は確認済みですがカーソル保存に失敗しました。プロセス内でこの世代を通知済みに保持します`);
        }
        unknownReviewManagerNotifications.delete(pr);
        continue;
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
          writeErr(`worker-supervisor: PR #${pr} の Review Manager 停止通知に失敗: ${(result?.stderr || '').trim() || '通知コマンドが成功を返しませんでした'}`);
        }
      } catch (error) {
        writeErr(`worker-supervisor: PR #${pr} の Review Manager 停止通知に失敗: ${error.message}`);
      }
      if (notified) {
        cursor.stoppedNotifiedPid = manager.pid;
        cursor.stoppedNotifiedStartTime = owner.startTime ?? null;
        cursor.stoppedNotifiedAt = new Date().toISOString();
        const persisted = persistCursor(owner.workerName, owner.issue, cursor);
        if (!persisted) {
          stoppedReviewManagerNotificationsAwaitingCursor.set(owner.workerName, stopGeneration);
          writeErr(`worker-supervisor: PR #${pr} の停止通知は届きましたがカーソル保存に失敗しました。プロセス内でこの世代を通知済みに保持します`);
        }
        writeOut(`REVIEW_MANAGER_STOP_DETECTED:${pr}:${manager.pid}`);
      }
    }
  };

  const observeMsgPollFn = opts.observeMsgPollFn || observeOrchestratorMsgPoll;
  let connectedMsgPollRef = null;
  let msgPollMissingSince = null;
  let msgPollUnknownReported = false;

  /**
   * 1回のポーリングサイクル。
   * 全ワーカーをスキャンし、新着メッセージの検出・配送を行う。
   */
  function runOnce() {
    if (!onceMode) {
      const observedMsgPoll = observeMsgPollFn(workspace, _parentLiveness);
      if (observedMsgPoll.state === 'alive') {
        const changed = !connectedMsgPollRef
          || !_parentLiveness.sameRef(connectedMsgPollRef, observedMsgPoll.processRef);
        if (changed) {
          writeOut(`${connectedMsgPollRef ? 'MSG_POLL_RECONNECTED' : 'MSG_POLL_CONNECTED'}:${observedMsgPoll.pid}`);
          connectedMsgPollRef = observedMsgPoll.processRef;
        }
        msgPollMissingSince = null;
        msgPollUnknownReported = false;
      } else {
        if (msgPollMissingSince === null) msgPollMissingSince = Date.now();
        if (observedMsgPoll.state === 'unknown' && !msgPollUnknownReported) {
          writeErr(`worker-supervisor: orchestrator msg-poll の生死を判定できません${observedMsgPoll.error ? `: ${observedMsgPoll.error.message}` : ''}`);
          msgPollUnknownReported = true;
        }
        if (Date.now() - msgPollMissingSince >= MSG_POLL_RECONNECT_GRACE_MS) {
          writeErr('worker-supervisor: orchestrator msg-poll が再接続猶予内に戻らなかったため終了します');
          lifecycleCleanup(workspace);
          if (residentLease && typeof residentLease.release === 'function') residentLease.release();
          _parentDeathExit(0);
          return { status: 'msg-poll-reconnect-timeout' };
        }
        return { status: 'waiting-for-msg-poll' };
      }
    }

    writeOut('SCAN_START source=worker-supervisor.js scope=worker-delivery-scan orchestrator-inbox=separate-msg-poll.js');

    const workers = loadWorkers(workspace);
    let totalDetected = 0;

    for (const [workerName, entry] of workers) {
      if (!entry.issue) continue;

      const issue = String(entry.issue);
      const cursor = readCursor(workspace, workerName);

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
      const initialLiveness = checkWorkerLiveness(workerName, entry, issue);
      if (initialLiveness === 'unknown') continue;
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
                  writeErr(`worker-supervisor: hang通知の投稿に失敗: ${(notifyResult.stderr || '').trim()}`);
                }
              } catch (e) {
                writeErr(`worker-supervisor: hang通知の投稿に失敗: ${e.message}`);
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
                  writeCursor(workspace, workerName, cursor);
                } catch (e) {
                  writeErr(`worker-supervisor: ${workerName} のカーソル保存に失敗しました: ${e.message}`);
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
              writeCursor(workspace, workerName, cursor);
            } catch (e) {
              writeErr(`worker-supervisor: ${workerName} のカーソル保存に失敗しました: ${e.message}`);
              getWriteFailureMonitor(workerName, issue).onFailure(e.message);
            }
          }
        }
      }

      // ── pending 再試行 ───────────────────────────────────────────────
      const nowMs = Date.now();
      const pendingEntries = Object.entries(cursor.pendingDeliveries || {});
      for (const [commentIdStr, pending] of pendingEntries) {
        const commentId = parseInt(commentIdStr, 10);
        if (!Number.isFinite(commentId)) {
          delete cursor.pendingDeliveries[commentIdStr];
          continue;
        }

        if (!shouldRetry(pending, nowMs)) continue;

        writeOut(`RETRYING:${workerName}:${commentId}:${pending.retries + 1}`);

        // メッセージ本文を再取得（pending 時に lastBody が保存されなかった古いエントリ対策）
        let messageBody = pending.lastBody || '';
        if (!messageBody) {
          const bodyResult = _ghApiComments(repo, issue, null, { cwd: workspace });
          if (bodyResult.status === 0) {
            try {
              const bodyComments = parseCommentsResponse(bodyResult.stdout);
              if (bodyComments) {
                const target = bodyComments.find(c => c.id === commentId);
                if (target && target.body) {
                  messageBody = target.body;
                  cursor.pendingDeliveries[commentIdStr].lastBody = target.body;
                }
              }
            } catch {
              // body 再取得の parse 失敗 → 空で続行
            }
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
        });
        recordWorkerLiveness(workerName, entry, issue, deliveryResult.workerState);

        if (deliveryResult.success) {
          cursor.deliveredIds.push(commentId);
          markDeliveredInMemory(workerName, commentId);
          delete cursor.pendingDeliveries[commentIdStr];
          writeOut(`DELIVERED:${workerName}:${commentId}`);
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

          if (deliveryResult.method !== 'pending' && pending.retries + 1 >= MAX_RETRIES) {
            writeErr(`worker-supervisor: ${workerName} comment ${commentId} — max retries (${MAX_RETRIES}) exceeded, giving up`);
            // 断念を stderr に書くだけでは誰も読まない（detachedプロセスのstderrは通常誰も
            // 監視していない）。orchestrator自身のinboxに投稿し、確実に気づけるようにする。
            const giveUpBody = `⚠️ ワーカー "${workerName}" へのメッセージ配送に${MAX_RETRIES}回失敗し断念しました（comment ${commentId}）。最後のエラー: ${deliveryResult.error || 'unknown'}。ワーカーが応答不能になっている可能性があります。状態を確認し、必要なら再起動を検討してください。`;
            try {
              const notifyResult = _notifyOrchestrator({ workspace, issue, body: giveUpBody });
              if (notifyResult.status !== 0) {
                writeErr(`worker-supervisor: 配送断念のorchestrator通知に失敗: ${(notifyResult.stderr || '').trim()}`);
              }
            } catch (e) {
              writeErr(`worker-supervisor: 配送断念のorchestrator通知に失敗: ${e.message}`);
            }
            // 5回のリトライを尽くした配送断念は確定的な終着点 → 契約を消費する。
            // これにより、別の新着メッセージで次回resumeされるときに不要な契約が残留しない。
            try {
              _clearContract(workspace, workerName);
            } catch {
              // クリア失敗は無視（次回のresumeでreadContractが最新契約を読むため）
            }
          }
        }
      }

      // ── 新着コメントのスキャン ─────────────────────────────────────
      // カーソルが無い初回は since を指定せず全件取得（seenIds で重複防止）
      const workerSince = cursor.since || null;
      const apiResult = _ghApiComments(repo, issue, workerSince, { cwd: workspace });

      if (apiResult.status !== 0) {
        writeErr(`worker-supervisor: gh api エラー (worker ${workerName}, issue ${issue}): ${apiResult.stderr || apiResult.error?.message || '(empty)'}`);
        continue;
      }

      let comments;
      try {
        comments = parseCommentsResponse(apiResult.stdout);
      } catch {
        writeErr(`worker-supervisor: JSON parse エラー (worker ${workerName}, issue ${issue})`);
        continue;
      }
      if (comments === null) {
        writeErr(`worker-supervisor: gh api の応答が配列ではありません (worker ${workerName}, issue ${issue})`);
        continue;
      }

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
        continue;
      }
      const isAlive = staleCheckLiveness === 'alive';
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
              writeErr(`worker-supervisor: 居座り通知の投稿に失敗: ${(notifyResult.stderr || '').trim()}`);
            }
          } catch (e) {
            writeErr(`worker-supervisor: 居座り通知の投稿に失敗: ${e.message}`);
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
      } else {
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
                writeErr(`worker-supervisor: ワーカー "${workerName}" (PID ${entry.pid}) の停止記録に失敗: ${reason}`);
              }
            } catch (e) {
              writeErr(`worker-supervisor: ワーカー "${workerName}" (PID ${entry.pid}) の停止記録に失敗: ${e.message}`);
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
                  writeErr(`worker-supervisor: 停止通知の投稿に失敗: ${(notifyResult.stderr || '').trim()}`);
                }
              } catch (e) {
                writeErr(`worker-supervisor: 停止通知の投稿に失敗: ${e.message}`);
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
      for (const candidate of candidates) {
        totalDetected++;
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
        });
        recordWorkerLiveness(workerName, entry, issue, deliveryResult.workerState);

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
      }

      // ── カーソルを進める ──────────────────────────────────────────
      // candidates がいても既に配送済み（または配送失敗）の場合はカーソルを進める。
      // msg-poll.js と同様、since の境界に関する仮定を置かず seenIds で重複防止する。
      if (maxCreated && maxCreated !== workerSince) {
        cursor.since = maxCreated;
      }

      // カーソル永続化は他プロセスがカーソルファイルを掴んでいる等で EPERM 失敗しうる
      // （Issue #250）。例外はここで捕捉してこのワーカーの処理を終え、次サイクルで再試行
      // する。ディスクが巻き戻っても deliveredIds はメモリキャッシュで重複配送を防ぐ。
      persistCursor(workerName, issue, cursor);
    }

    scanReviewManagers();

    writeOut(`SCAN_END:${workers.size}:${totalDetected} source=worker-supervisor.js scope=worker-delivery-scan workers=${workers.size} detected=${totalDetected} orchestrator-inbox=separate-msg-poll.js`);
  }

  return {
    code: 0,
    lines: out,
    errLines: err,
    runOnce,
    onceMode,
    intervalMs,
    workspace,
    residentLease,
    residentIdentity,
  };
}

let _readContract = readContract;
let _clearContract = clearContract;

// ── CLI エントリポイント ──────────────────────────────────────────────────

if (require.main === module) {
  const rawArgs = process.argv.slice(2);

  // --help/-h は role lease 取得等の副作用より前に判定する。
  if (rawArgs.includes('--help') || rawArgs.includes('-h')) {
    process.stdout.write(USAGE + '\n');
    process.exit(0);
  }

  const result = main(undefined, { streamOutput: true });

  // role lease の解放は main() の成功・失敗を問わず、全 exit 経路で行う。
  // main() が lease を取得していない（help・引数エラー）場合は null で no-op。
  function releaseResidentLease() {
    if (result.residentLease && typeof result.residentLease.release === 'function') {
      result.residentLease.release();
    }
  }

  for (const l of result.errLines) process.stderr.write(l + '\n');

  if (result.code !== 0) {
    releaseResidentLease();
    for (const l of result.lines) process.stdout.write(l + '\n');
    process.exit(result.code);
  }

  if (result.runOnce === null) {
    // --help（main() が USAGE を返す場合）
    releaseResidentLease();
    for (const l of result.lines) process.stdout.write(l + '\n');
    process.exit(0);
  }

  // PID registry に自己登録（表示・診断用途。排他の正本は role lease であり、二重化しない）
  registerProcess(result.workspace, {
    processRef: result.residentIdentity,
    script: 'worker-supervisor.js',
  });

  const ru = result.runOnce;

  function cleanup() {
    lifecycleCleanup(result.workspace);
    releaseResidentLease();
    process.exit(0);
  }

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  if (result.onceMode) {
    // --once: 1回だけスキャンして終了
    ru();
    cleanup();
  } else {
    // 継続モード: 初回スキャンを即実行し、以降 intervalMs 間隔で継続
    // 常駐監視の異常終了（非ゼロexit）を orchestrator へ通知する（Issue #301）。
    // これまで worker-supervisor は異常終了時に一切通知していなかった。
    // 正常終了（exit 0 = SIGINT / SIGTERM）では何もしない。
    // --once 完了も exit 0 のため通知されない。
    process.on('exit', () => { notifyWatchdogExit({ workspace: result.workspace, scriptName: 'worker-supervisor.js' }); });
    ru();
    setInterval(ru, result.intervalMs);
  }
}

// ── テスト用 export ──────────────────────────────────────────────────────

module.exports = {
  _setGhRepoView: (fn) => { _ghRepoView = fn; },
  _setGhApiComments: (fn) => { _ghApiComments = fn; },
  _setObserveWorker: (fn) => { _observeWorker = fn; },
  _setSleep: (fn) => { _sleep = fn; },
  _setNotifyOrchestrator: (fn) => { _notifyOrchestrator = fn; },
  // 実装を直接参照（テストが注入を戻す際の復元用。PR #251 の引数検証テストから使う）
  _notifyOrchestrator,
  _setReadContract: (fn) => { _readContract = fn || readContract; },
  _setClearContract: (fn) => { _clearContract = fn || clearContract; },
  _setParentLiveness: (value) => { _parentLiveness = value || processLiveness; },
  _setParentDeathExit: (fn) => { _parentDeathExit = fn || defaultParentDeathExit; },
  _setRecordCycleEvent: (fn) => { _recordCycleEvent = fn || recordCycleEvent; },
  main,
  observeOrchestratorMsgPoll,
  readCursor,
  writeCursor,
  cursorPath,
  stateDir,
  loadWorkers,
  tryResumeAndDeliver,
  deliverMessage,
  shouldRetry,
  USAGE,
};
