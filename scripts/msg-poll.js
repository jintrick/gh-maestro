#!/usr/bin/env node
// msg-poll.js — GitHub Issue コメントをポーリングして新着メッセージを stdout に通知する
//
// Usage: node msg-poll.js <self> [--issue <N>] [--workspace <path>] [--interval <sec>] [--once | --wait <sec>]
//
// Output (stdout):
//   worker mode:       NEW_MESSAGE:<commentId>
//   orchestrator mode: NEW_MESSAGE:<issue>:<commentId>
//
// poll-reviews.js と同型の設計。エージェント自身のターン内で
// blocking poll として実行され、detached sidecar にはならない。
//
// 既読状態は .gh-maestro/msg-state/<self>.json に永続化される（v2スキーマ、Issue #207）。
// 既読の正本は「明示的に既読化されたコメントID集合（readByIssue）」であり、時刻カーソル
// （since）による既読推測は行わない。sinceByIssue は取得範囲の絞り込み（パフォーマンス
// 最適化）にのみ使う（ウォーターマークの1秒前から差分取得し、境界秒の取りこぼしを防ぐ）。
// orchestrator モードでは state が欠落・破損・旧形式（未初期化）の場合、空状態を暗黙作成
// せず走査を停止して「reset-session.js での初期化が必要」と報告する。

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('./shared/child-process');
const { resolveWorkspace, parseFlags } = require('./shared/workspace');
const { resolveRepo, ghRepoView } = require('./shared/repo');
const { validateField } = require('./shared/validate');
const { isRetryableGhFailure, graphqlListComments } = require('./shared/gh-fallback');
const { listComments, parseCommentsResponse } = require('./shared/gh-comments');
const { MARKER_RE, parseMarker } = require('./shared/message-marker');
const { addSeconds, addRequirement, filterSince, fetchSnapshot } = require('./shared/issue-comment-snapshot');
const { createDeliveryEngine, DEFAULT_HANG_THRESHOLD_MS } = require('./shared/worker-delivery');
const { runPluginMonitor } = require('./shared/plugin-monitor');
const { waitForLegacyDelivery, tryClaimDelivery } = require('./shared/delivery-handover');
const { readWorkersRaw } = require('./shared/workers-registry');
const { isTrustedCommentAuthor } = require('./shared/comment-author-trust');
const readStateLib = require('./shared/read-state');
const {
  registerProcess,
  findRunningInstances,
  cleanup: lifecycleCleanup,
} = require('./process-lifecycle');
const processLiveness = require('./shared/process-liveness');
const {
  acquireResidentLease,
  isResidentLeaseLive,
  createResidentLeaseStore,
  roleLeaseKey,
  msgPollRole,
  MSGPOLL_ORCHESTRATOR_ROLE,
} = require('./shared/worker-lease');
const { readMarkedSessionId, markerPath } = require('./orchestrator-stop-hook');
const {
  readActivationSignal,
  activationSignalPath,
  writeActiveMonitor,
  clearActiveMonitorIfMatches,
} = require('./shared/monitor-activation');
const {
  listUnprocessedResidentAuditEvents,
  removeResidentAuditEvent,
  recordResidentNotification,
  formatResidentNotification,
} = require('./shared/resident-audit');
const { createWriteFailureMonitor } = require('./shared/write-failure-warning');
const { notifyWatchdogExit } = require('./shared/watchdog-exit-notify');

// テスト注入。既定は実装。
let _waitForLegacyDelivery = waitForLegacyDelivery;
let _tryClaimDelivery = tryClaimDelivery;
let _parentLiveness = processLiveness;

const DEFAULT_INTERVAL_SEC = 20;

const USAGE = `msg-poll.js — GitHub Issue コメントを定期スキャンし新着メッセージを stdout に通知する

Usage: node msg-poll.js <self> [--issue <N>] [--workspace <path>] [--interval <sec>] [--once | --wait <sec>] [--force] [--plugin-monitor] [--hang-threshold-sec <sec>]

Arguments:
  <self>                 自分の名前（worker 名、または "orchestrator"）

Options:
  --issue <N>            監視対象の Issue 番号（worker モードでは必須、orchestrator モードでは指定不要）
  --workspace <path>     ワークスペースパス（省略時は環境変数またはCWDから解決）
  --interval <sec>       ポーリング間隔（秒、既定: ${DEFAULT_INTERVAL_SEC}）
  --once                 1回だけスキャンして終了する（継続ポーリングしない）
  --wait <sec>           新着メッセージを1件検出するか、指定秒数が経過するまでフォアグラウンドで
                          待機する（内部的には --interval 秒間隔でリトライする）。新着を1件検出した
                          時点、またはタイムアウト時点のいずれか早い方で exit code 0 で終了する。
                          新着が複数件たまっていても、1回の呼び出しで出力・既読化されるのは
                          最も古い1件のみ。残りは次回の --wait 呼び出しで改めて返される。
                          --once と同時指定はできない（エラー終了する）。
                          継続モードと同様にPID registryへ自己登録し、終了時に解除する。
  --force                同じ role を既に保持している生存プロセスがいても、既存所有者へ
                          停止要求を送ってから起動する（継続モード・--wait モードのみ有効。
                          lease判定を無効化せず、引き継げなければ exit 1 する。既定では
                          多重起動を検知して exit 1 する）。
  --plugin-monitor       Claude Code plugin monitor から起動されたことをregistryへ記録する。
                          orchestrator の継続モードでこれを指定したときだけ、ワーカーへの配送と
                          PR監視も同じプロセスで行う。CLAUDE_CODE_SESSION_ID が設定されている場合は
                          orchestrator セッションの一致または /resume・/gh-maestro の起動シグナルを
                          待機してから監視を開始し、/resume 経由のときは通知安定のため
                          25秒待機後に初回スキャンを開始する。workspace を解決できない場合は
                          何も出力せず終了コード 0 で終了する。
  --hang-threshold-sec <sec>
                          ワーカーのログ更新がこの秒数を超えて止まったらハングの疑いを通知する
                          （正の整数。既定: ${DEFAULT_HANG_THRESHOLD_MS / 1000}）。配送を行う起動でだけ指定できる。

ワーカーへの配送（orchestrator plugin monitor のみ）:
  workers.json の各ワーカー宛てのメッセージを、休止を待って resume で配送し、ハング・居座り・
  停止・Review Manager の停止を見回る。コメントの取得は Issue ごとに1回で、orchestrator への
  通知と共有する。通知は配送より先に出力する。配送の出来事（DETECTED / DELIVERED /
  DELIVERY_FAILED / RETRYING / HANG_* / STALE_REPORT_DETECTED / STOP_DETECTED /
  REVIEW_MANAGER_*）と診断は <workspace>/.gh-maestro/worker-delivery.log へ追記し、
  stdout には出さない。
  古い独立の worker-supervisor.js が稼働中なら、その終了を待ってから引き継ぐ。期限内に
  終了しない・生死を判定できない場合は強制停止せず、配送せずに受信だけを行い、
  セッションの起動し直しが必要であることを通知する。

PR監視（orchestrator plugin monitor のみ）:
  activate-pr-monitor.js が設定した対象の PR・レビュー・コメント・CI を監視し、slow 層と
  Review Manager を起動する。出力は PR_DETECTED / SLOW_TEST_STARTED / SLOW_TEST_RESULT などの行。
  起動時に残っている旧 PR 監視（poll-pr-monitor.js / poll-pr.js / poll-reviews.js）を止めて
  引き継ぐ。引き継げない（停止を確認できない、既読の記録が壊れているなど）ときや監視が例外で
  終わったときは、PR監視だけを止め、RESIDENT_NOTIFICATION（source: poll-pr-monitor.js）で理由を
  通知する。受信と配送は続き、PR監視はセッションを起動し直すまで再開しない。
  受信の巡回が例外を投げても RESIDENT_NOTIFICATION（source: msg-poll.js）を出して続ける。
  GitHub への照会は同期呼び出しのため、片方の照会中はもう片方が待つ。
  workers.json が壊れている間も PR 監視は続く。リポジトリを解決できないときは終了せず、
  受信・配送・PR監視のどれも、解決できしだい自動で始める。PR監視は対象を始めるときに
  30秒間隔で解決し直し、理由を RESIDENT_NOTIFICATION（source: poll-pr-monitor.js）で
  通知する。監視の排他（role lease）を取得できないときは
  monitor 全体が終了する。終了時（SIGINT / SIGTERM）は PR 監視を止めてから lease を解放する。

Output (stdout):
  新着メッセージを1行ずつ出力:
    worker モード:       NEW_MESSAGE:<commentId>
    orchestrator モード: NEW_MESSAGE:<issue>:<commentId>
    orchestrator モード: PLAN_REPORTED:<issue>:<planCommentId>（計画URL報告。報告コメントを既読化し、NEW_MESSAGEは重複出力しない）
    orchestrator モード: LOCK_DENIED:<role>[:<ownerPid>][:<reason>] / HANDOFF_WAIT:<role>[:<ownerPid>]
                          （常駐プロセスの role lease で起動が拒否された・引き継ぎ待機に
                          入った監査イベント。LOCK_DENIED の reason は live-lease または
                          handoff-timeout。各巡回で未処理分を処理済み化して出力する。
                          GitHub への投稿は行わない）
                          監査イベントのファイルが壊れている（構文エラー・読み取り失敗・項目の型が
                          違う）ときは、そのファイルを削除せず残し、パスと理由を
                          RESIDENT_NOTIFICATION（source: msg-poll）と stderr に出して、残りのイベントの
                          処理を続ける。同じファイルの同じ理由は1回だけ出す（起動し直すと再度1回出る）。
    orchestrator モード: RESIDENT_NOTIFICATION:<JSON>
                          （常駐プロセスと配送の内部通知。workers.json が読めない・壊れて
                          いるときもこれで知らせ、直るまで巡回を止める。各巡回で未処理分を処理済み化して出力し、
                          GitHub への投稿は行わない）

このスクリプトはエージェントのターン内で blocking 実行される。detached 起動しない。
既読状態は .gh-maestro/msg-state/<self>.json（v2スキーマ）に永続化され、--once/--wait の
繰り返し実行でも二重通知しない。既読の正本は明示既読コメントID集合（readByIssue）であり、
時刻カーソル（since）による既読推測・初回サイレント catch-up は行わない。sinceByIssue は
取得範囲の絞り込みのみに使い、ウォーターマークの1秒前から差分取得する（取りこぼし防止）。
orchestrator モードでは state が欠落・破損・旧形式（未初期化）の場合、空状態を暗黙作成せず
走査を停止し、stderr に「reset-session.js での初期化が必要」と報告する。
gh 呼び出し失敗（ネットワーク断・rate limit 等）はそのサイクルをスキップし次サイクルへ継続する。

ライフサイクル管理:
  plugin monitorの通常終了はClaude Codeが管理する。--plugin-monitor起動では次回の同役割monitorが
  残存instanceを停止して引き継ぐ。その他の親子起動ではstdinのEOFで親終了を検知する。
  継続モード・--wait モードは起動時にPID registryへ
  自己登録し、role lease（role = msgpoll-<self>、<workspace>/.gh-maestro/leases/）を
  プロセス寿命中保持する。正常終了・シグナル・初期化失敗の全経路で解放する。`;

// ── gh 呼び出し（テストで注入可能） ────────────────────────────────────────

const GH_TIMEOUT_MS = 30000;

let _ghRepoView = (opts = {}) => ghRepoView(opts, spawnSync);

let _ghApiComments = (repo, issue, since, opts = {}) => {
  const callOpts = { ...opts, per_page: 100 };
  if (since) callOpts.since = since;
  const restResult = listComments(repo, issue, callOpts);

  if (restResult.status === 0 || !isRetryableGhFailure(restResult)) {
    return restResult;
  }

  process.stderr.write('msg-poll: REST API失敗のためGraphQLにフォールバックします\n');
  return graphqlListComments({ repo, issue, since, opts: { timeout: GH_TIMEOUT_MS, ...opts } });
};

// ── ヘルパー ──────────────────────────────────────────────────────────────
//
// 既読状態（msg-state/<self>.json）の読み書きは scripts/shared/read-state.js に集約した。
// v2 スキーマ（{ schemaVersion, initialized, sessionId, readByIssue }）で、既読判定は
// 時刻カーソルではなく「明示的に既読化されたコメントID集合」を使う（Issue #207）。
// statePath / readState / writeState はテスト互換のため共有モジュールを再エクスポートする。

const statePath = readStateLib.statePath;
const readState = readStateLib.readState;
const writeState = readStateLib.writeState;

/**
 * 今回の走査で既読として記録するIDを Issue ごとに Set で集める。
 * @param {Map<string, Set<number>>} map
 * @param {string} issue
 * @param {number} cid
 */
function addRecord(map, issue, cid) {
  if (!map.has(issue)) map.set(issue, new Set());
  map.get(issue).add(cid);
}

// ── 引数解析（main() と CLI プリフライトの両方から共有） ──────────────────

/**
 * CLI引数を解析する。main() と CLI エントリポイントの多重起動プリフライトチェックが
 * 別々に parseFlags を呼び直すと解析ロジックが乖離するため、ここに一本化する。
 *
 * @param {string[]} args
 * @returns {{
 *   help: boolean,
 *   validationErrors?: Array<{ message: string }>|null,  // 検証エラー時のみ設定（help・成功時は null）
 *   self?: string, issueArg?: string|null, workspaceArg?: string|null,
 *   intervalArg?: string|null,
 *   onceMode?: boolean, force?: boolean, pluginMonitor?: boolean, waitArg?: string|null,
 * }}
 */
function parseArgs(args) {
  let values, rest;
  try {
    ({ values, rest } = parseFlags(args, {
      flags: { '--workspace': {}, '--issue': {}, '--interval': {}, '--wait': {}, '--hang-threshold-sec': {} },
      booleans: ['--once', '--force', '--plugin-monitor', '--help', '-h'],
      // self（ワーカー名/recipient）は最大1つの位置引数。未知フラグ（-- 始まり）は
      // パーサ側で拒否される（Issue #14 / argv-parsing-pitfalls。先頭に来て self として
      // 採用されるとポーリング・状態更新・PID registry操作まで進んでしまうため）。
      positionals: { min: 0, max: 1 },
    }));
  } catch (err) {
    if (err.name !== 'ArgsValidationError') throw err;
    if (err.helpRequested) {
      return { help: true, validationErrors: null };
    }
    return { help: false, validationErrors: err.errors };
  }

  if (values['--help'] || values['-h']) {
    return { help: true, validationErrors: null };
  }

  return {
    help: false,
    validationErrors: null,
    self: rest[0],
    issueArg: values['--issue'],
    workspaceArg: values['--workspace'],
    intervalArg: values['--interval'],
    onceMode: values['--once'] === true,
    force: values['--force'] === true,
    pluginMonitor: values['--plugin-monitor'] === true,
    waitArg: values['--wait'],
    hangThresholdArg: values['--hang-threshold-sec'],
  };
}

// ── メインロジック ────────────────────────────────────────────────────────

/**
 * 引数バリデーションと初期化を行い、poll 実行に必要なオブジェクトを返す。
 * scanOnce() は初回のスキャン実行前には呼ばれない（呼び出し側が制御する）。
 *
 * @param {string[]} [argsOverride]  省略時は process.argv.slice(2)
 * @param {{ streamOutput?: boolean }} [opts]  streamOutput=true で scanOnce
 *   内の出力をリアルタイムに process.stdout へも流す（継続モード CLI 用）
 * @returns {{
 *   code: number, lines: string[], errLines: string[],
 *   scanOnce: (() => void) | null,   // code !== 0 のときは null
 *   onceMode: boolean,
 *   intervalMs: number,
 *   residentLease: object|null,
 *   residentIdentity: string|null,
 * }}
 */
function main(argsOverride, opts = {}) {
  const { streamOutput = false } = opts;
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
  const parsed = parseArgs(args);

  if (parsed.help) {
    writeOut(USAGE);
    return { code: 0, lines: out, errLines: err, scanOnce: null, onceMode: true, intervalMs: 0 };
  }

  if (parsed.validationErrors) {
    for (const e of parsed.validationErrors) writeErr(`msg-poll: ${e.message}`);
    writeErr(USAGE);
    return { code: 1, lines: out, errLines: err, scanOnce: null, onceMode: false, intervalMs: 0 };
  }

  const { self, issueArg, onceMode, force, pluginMonitor, waitArg, hangThresholdArg } = parsed;

  if (onceMode && waitArg != null) {
    writeErr('msg-poll: --once と --wait は同時指定できません。');
    writeErr(USAGE);
    return { code: 1, lines: out, errLines: err, scanOnce: null, onceMode: false, intervalMs: 0 };
  }

  const waitMode = !onceMode && waitArg != null;
  let waitMs = 0;
  if (waitMode) {
    const parsedWait = parseInt(waitArg, 10);
    if (!Number.isFinite(parsedWait) || parsedWait <= 0) {
      writeErr(`msg-poll: --wait には正の整数（秒）を指定してください: ${waitArg}`);
      writeErr(USAGE);
      return { code: 1, lines: out, errLines: err, scanOnce: null, onceMode: false, intervalMs: 0 };
    }
    waitMs = parsedWait * 1000;
  }

  if (!self) {
    writeErr(USAGE);
    return { code: 1, lines: out, errLines: err, scanOnce: null, onceMode: false, intervalMs: 0 };
  }

  // path-safety 検証（queue-path-safety.md 準拠）
  try {
    validateField('self', self);
  } catch (e) {
    writeErr(`msg-poll: ${e.message}`);
    return { code: 1, lines: out, errLines: err, scanOnce: null, onceMode: false, intervalMs: 0 };
  }

  // orchestrator かどうか
  const isOrchestrator = self === 'orchestrator';

  // worker モードでは --issue 必須
  if (!isOrchestrator && !issueArg) {
    writeErr('msg-poll: worker モードでは --issue <N> が必須です。');
    writeErr(USAGE);
    return { code: 1, lines: out, errLines: err, scanOnce: null, onceMode: false, intervalMs: 0 };
  }

  const isOrchestratorPluginMonitor = isOrchestrator && pluginMonitor && !onceMode && !waitMode;

  const workspace = resolveWorkspace(parsed.workspaceArg);
  if (!workspace) {
    if (isOrchestratorPluginMonitor) {
      return { code: 0, lines: out, errLines: err, scanOnce: null, onceMode: true, intervalMs: 0 };
    }
    writeErr('msg-poll: ワークスペースを解決できません。--workspace を指定するか、.gh-maestro/ のあるディレクトリで実行してください。');
    return { code: 1, lines: out, errLines: err, scanOnce: null, onceMode: false, intervalMs: 0 };
  }

  const deliveryEnabled = isOrchestratorPluginMonitor;
  let hangThresholdMs = DEFAULT_HANG_THRESHOLD_MS;
  if (hangThresholdArg != null) {
    if (!deliveryEnabled || !/^[1-9]\d*$/.test(hangThresholdArg)) {
      writeErr(deliveryEnabled
        ? `msg-poll: --hang-threshold-sec には正の整数（秒）を指定してください: ${hangThresholdArg}`
        : 'msg-poll: --hang-threshold-sec は orchestrator の --plugin-monitor 継続モードでだけ指定できます。');
      writeErr(USAGE);
      return { code: 1, lines: out, errLines: err, scanOnce: null, onceMode: false, intervalMs: 0 };
    }
    hangThresholdMs = Number(hangThresholdArg) * 1000;
  }

  const intervalMs = (parseInt(parsed.intervalArg || String(DEFAULT_INTERVAL_SEC)) || DEFAULT_INTERVAL_SEC) * 1000;

  // ── 書き込み連続失敗の警告（Issue #250） ─────────────────────────────
  // markReadMany の失敗（他プロセスが msg-state を掴んでいる等の EPERM）は次のサイクルで
  // 再試行されるが、連続失敗が続くと既読がディスクに永続化されないまま通知が重複しうる。
  // 閾値（5回≒約100秒）に達したら orchestrator へ警告する。失敗が1回でも成功すれば
  // カウンタはリセットされ、警告は再び閾値分の連続失敗が積もるまで再送されない。
  // 送信先 Issue は worker モードでは監視対象（--issue）、orchestrator モードでは
  // orchestrator 自身は Issue を持たないため workers.json の先頭ワーカーを使う。
  const writeFailureMonitor = createWriteFailureMonitor({
    notify: ({ count, detail }) => {
    const issue = resolveNotifyIssue();
    const body = `⚠️ msg-poll の既読状態の書き込みが ${count} 回連続で失敗しています（他プロセスが msg-state を掴んでいる可能性）。最新のエラー: ${detail}`;
      let res;
      try {
        res = _notifyOrchestrator({ workspace, issue, body, isOrchestrator });
      } catch (e) {
        writeErr(`msg-poll: 書き込み連続失敗の警告の送信に失敗: ${e.message}`);
        return;
      }
      if (res.status !== 0) {
        writeErr(`msg-poll: 書き込み連続失敗の警告の送信に失敗: ${(res.stderr || '').trim()}`);
      }
    },
  });

  function resolveNotifyIssue() {
    if (issueArg) return String(issueArg);
    if (!isOrchestrator) return null;
    try {
      const workersPath = path.join(workspace, '.gh-maestro', 'workers.json');
      if (fs.existsSync(workersPath)) {
        const workers = JSON.parse(fs.readFileSync(workersPath, 'utf8'));
        const first = Object.values(workers || {}).find((w) => w && w.issue);
        if (first && first.issue) return String(first.issue);
      }
    } catch {}
    return null;
  }

  // ── 常駐プロセス用 role lease（Issue #240） ───────────────────────────
  // 継続モード・--wait モードのみ排他する（--once は読み取り専用の一回実行のため）。
  // 取得は resolveWorkspace 直後・gh 呼び出しより前に行い、多重起動時は無駄な外部呼び出しを
  // 避けて即拒否する。workspace 表記の差異（大文字小文字・末尾スラッシュ等）でもすり抜けない
  // よう、role lease は workspace を canonicalWorkspace で正規化して排他する（Issue #240）。
  // role は --once でも算出する（lease 未取得なら解放は no-op）。
  const role = msgPollRole(self);
  let residentLease = null;
  let residentIdentity = null;
  let residentInstanceId = null;
  // plugin monitor の起動失敗は、stderr だけでは orchestrator に届かない。
  const notifyStartupFailure = (message) => {
    if (deliveryEnabled) writeOut(formatResidentNotification('msg-poll.js', message));
  };
  if (!onceMode) {
    // leaseとPID registryへ同じOS資源参照を保存する。
    const handoffTargets = () => {
      const workerNameForRegistry = self !== 'orchestrator' ? self : null;
      return findRunningInstances(workspace, {
        script: 'msg-poll.js', workerName: workerNameForRegistry, failOnReadError: true,
      });
    };
    try {
      residentIdentity = _parentLiveness.prepareSelf({ workspace, kind: 'resident', name: role });
      const res = acquireResidentLease({
        workspace,
        role,
        handoff: force || pluginMonitor,
        takeover: pluginMonitor,
        handoffStopTargets: handoffTargets,
        processRef: residentIdentity,
        // 古い配送側は受信監視が居ない間に自分で終了するので、確保の前に待つ。
        beforeClaim: deliveryEnabled
          ? () => _waitForLegacyDelivery({ workspace })
          : null,
        stopOwnerTree: deliveryEnabled,
      });
      if (!res.acquired) {
        // 引き継ぎ期限超過（--force で既存所有者が終了しなかった）
        notifyStartupFailure(`⚠️ 監視の排他を取得できないため monitor を終了します（${res.reason}${res.ownerPid ? `、pid ${res.ownerPid}` : ''}）。`);
        writeErr(
          `msg-poll: role "${role}" を引き継げませんでした（${res.reason}）` +
          (res.ownerPid ? `。既存プロセス pid=${res.ownerPid} が終了しません` : '') +
          (pluginMonitor
            ? '。plugin monitor管理下の既存プロセスを停止・手動再接続せず、そのセッションの監視状態を確認してください。'
            : '。既存のMonitorを使い回すか、--force を再指定してください。')
        );
        return { code: 1, lines: out, errLines: err, scanOnce: null, onceMode, intervalMs, residentLease: null };
      }
      residentLease = res;
      const leaseEntry = createResidentLeaseStore(workspace).read(roleLeaseKey(role));
      residentInstanceId = leaseEntry && leaseEntry.instanceId ? leaseEntry.instanceId : null;
    } catch (e) {
      notifyStartupFailure(`⚠️ 監視の排他を取得できないため monitor を終了します: ${e.message}`);
      writeErr(`msg-poll: 監視の排他を取得できません。${e.message}`);
      return { code: 1, lines: out, errLines: err, scanOnce: null, onceMode, intervalMs, residentLease: null };
    }
  }

  // ── リポジトリ解決 ──────────────────────────────────────────────────

  const ghOpts = { cwd: workspace };
  let repo = null;
  let reportedRepoError = null;
  // 解決できたら repo を確定して true。失敗の理由は writeErr する。
  const resolveRepository = () => {
    // 配送は空のリポジトリ名で作ると作り直されないため、PR監視と同じ判定を使う。
    if (deliveryEnabled) {
      const resolved = resolveRepo({ workspace }, { ghRepoViewFn: _ghRepoView });
      if (resolved.ok) {
        repo = resolved.repo;
        return true;
      }
      const reason = `リポジトリを解決できません: ${resolved.error}`;
      writeErr(`msg-poll: ${reason}`);
      // plugin monitor は PR 監視も動かすので終了せず、次の巡回で解決し直す。
      if (reportedRepoError !== reason) {
        writeOut(formatResidentNotification('msg-poll.js', `⚠️ ${reason}。解決できるまで受信と配送を始めません。`));
        reportedRepoError = reason;
      }
      return false;
    }
    const resolved = resolveRepo({ cwd: workspace }, { ghRepoViewFn: _ghRepoView });
    if (!resolved.ok) {
      writeErr(`msg-poll: リポジトリを解決できません: ${resolved.error}`);
      return false;
    }
    repo = resolved.repo;
    return true;
  };
  if (!resolveRepository() && !deliveryEnabled) {
    return { code: 1, lines: out, errLines: err, scanOnce: null, onceMode: false, intervalMs: 0, residentLease };
  }

  // ── カーソル読み込み ─────────────────────────────────────────────────

  const state = readState(workspace, self);

  // plugin monitor の寿命は Claude Code が管理する。親子起動の場合だけstdin EOFを見る。
  const checkParent = pluginMonitor ? () => true : _parentLiveness.watchParent();

  // ── ワーカーへの配送（orchestrator plugin monitor のみ） ─────────────
  const deliveryLogPath = path.join(workspace, '.gh-maestro', 'worker-delivery.log');
  const deliveryLog = (line) => {
    const entry = `${new Date().toISOString()} ${line}\n`;
    try {
      fs.mkdirSync(path.dirname(deliveryLogPath), { recursive: true });
      fs.appendFileSync(deliveryLogPath, entry, 'utf8');
    } catch {
      process.stderr.write(entry);
    }
  };
  // 配送の処理は repo が確定してから作る。
  let delivery = null;
  const ensureDelivery = () => {
    if (!deliveryEnabled || delivery) return;
    delivery = createDeliveryEngine({
      workspace,
      repo,
      homedir: process.env.HOME || process.env.USERPROFILE || '',
      hangThresholdMs,
      writeOut: deliveryLog,
      writeErr: deliveryLog,
    });
  };
  let deliveryClaim = null;
  let deliveryBlockedNotified = false;
  const claimDelivery = () => {
    if (deliveryClaim) return true;
    const claim = _tryClaimDelivery({ workspace });
    if (claim.claimed) {
      deliveryClaim = claim;
      return true;
    }
    if (!deliveryBlockedNotified) {
      recordResidentNotification({
        workspace,
        source: 'worker-delivery',
        body: `⚠️ ワーカーへの配送を引き継げていません: ${claim.reason}${claim.pid ? `（PID ${claim.pid}）` : ''}。強制停止はしません。このワークスペースの Claude Code セッションを起動し直してください。`,
      });
      deliveryBlockedNotified = true;
    }
    return false;
  };
  const releaseDelivery = () => {
    if (!deliveryClaim) return;
    deliveryClaim.release();
    deliveryClaim = null;
  };
  // workers.json の破損は、内容が変わるか直るまで1回だけ知らせる。
  let reportedWorkersError = null;
  // 壊れた監査イベントは、ファイルごとに理由が変わるまで1回だけ知らせる（巡回のたびに繰り返さない）。
  const reportedAuditFailures = new Map(); // file -> reason
  const reportBrokenAuditEvent = (file, reason) => {
    if (reportedAuditFailures.get(file) === reason) return;
    writeErr(`msg-poll: 監査イベントを読めません: ${file}: ${reason}`);
    writeOut(formatResidentNotification('msg-poll', `⚠️ 監査イベントのファイルが壊れています: ${file}: ${reason}。ファイルは残し、残りのイベントの処理を続けます。`));
    reportedAuditFailures.set(file, reason);
  };

  /**
   * 1回のスキャン。
   *
   * 既読判定は時刻カーソルではなく、明示的に既読化されたコメントID集合
   * （readState の readByIssue）で行う（Issue #207）。gh api の since は取得範囲の
   * 絞り込み（パフォーマンス最適化）にのみ使い、ウォーターマーク（sinceByIssue）の
   * 1秒前から差分取得する。取りこぼしは「1秒の安全マージン」「持ち越しがある間は
   * ウォーターマークを進めない」「取得失敗時は進めない（フェイルクローズ）」で構造的に
   * 防ぐ。既読判定は常に ID 集合との照合で行う。
   *
   * @param {{ maxGhTimeoutMs?: number, singleMessage?: boolean }} [opts]
   *   maxGhTimeoutMs: gh 呼び出しの上限タイムアウト（ms）。
   *   --wait モードで締切間際に呼ばれた場合、既定の GH_TIMEOUT_MS（30秒）を待つと
   *   --wait で指定した秒数を大幅に超過しうるため、残り時間に応じて上限を絞り込む。
   *   （最低 1000ms は確保する。0 以下を spawnSync の timeout に渡すとタイムアウトが
   *   無効化されてしまうため）
   *   singleMessage: true の場合、新着が複数件あっても最も古い1件のみを
   *   NEW_MESSAGE として出力・既読化する（--wait モード専用）。残り（持ち越し）は
   *   既読記録せず、次回呼び出しで改めて検出される（全件再取得のため消失しない）。
   */
  function scanOnce(opts = {}) {
    const { maxGhTimeoutMs, singleMessage = false } = opts;
    const callOpts = maxGhTimeoutMs != null
      ? { cwd: workspace, timeout: Math.min(GH_TIMEOUT_MS, Math.max(1000, maxGhTimeoutMs)) }
      : ghOpts;

    if (!checkParent()) {
      lifecycleCleanup(workspace);
      releaseDelivery();
      if (residentLease && typeof residentLease.release === 'function') residentLease.release();
      process.exit(0);
    }

    // ── 監査イベントの処理（orchestrator のみ） ────────────────────────
    // 常駐プロセスの role lease で発生した lock-denied / handoff-wait を読み出し、
    // 処理済み化（削除）してから stdout に出力する。GitHub への投稿はしない
    // （投稿判断は orchestrator 側）。出力 → 削除の順で、クラッシュ時は重複出力側に倒れる。
    // 消費は role lease 保持モード（継続 / --wait）だけに限定する。--once は lease を
    // 取得せず、共有キューを読むと削除前に同じイベントを他プロセスと読み合って
    // 重複出力しうる（Issue #240 レビュー指摘）。
    // --wait（singleMessage）では監査行の出力を「新着検出」と誤判定させないため除外する。
    if (isOrchestrator && !singleMessage && residentLease !== null) {
      // 監査イベントの読み出し・削除はファイルI/Oを伴うため失敗しうる（Issue #289）。
      // ここで例外が未捕捉だと setInterval コールバックまで漏れて常駐プロセスが exit 1 で
      // 崩壊し、orchestrator の inbox 監視が静かに停止する。捕捉して stderr に出し、
      // このサイクルをスキップして継続する（次サイクルで再試行される）。
      try {
        const entries = listUnprocessedResidentAuditEvents(workspace);
        const brokenFiles = new Set();
        for (const { file, event, error } of entries) {
          if (error) {
            // 壊れたイベントは削除せず残す。残りのイベントは続けて処理する。
            brokenFiles.add(file);
            reportBrokenAuditEvent(file, error);
            continue;
          }
          let line;
          if (event.type === 'notification') {
            line = formatResidentNotification(event.role, event.detail.body);
          } else {
            const eventType = event.type === 'lock-denied' ? 'LOCK_DENIED' : 'HANDOFF_WAIT';
            const ownerPid = event.detail.ownerPid != null ? `:${event.detail.ownerPid}` : '';
            const reason = eventType === 'LOCK_DENIED' && event.detail.reason
              ? `:${event.detail.reason}`
              : '';
            line = `${eventType}:${event.role}${ownerPid}${reason}`;
          }
          writeOut(line);
          removeResidentAuditEvent(workspace, file);
        }
        // 直ったファイル・消えたファイルは次に壊れたとき改めて通知できるよう外す。
        for (const file of [...reportedAuditFailures.keys()]) {
          if (!brokenFiles.has(file)) reportedAuditFailures.delete(file);
        }
      } catch (e) {
        writeErr(`msg-poll: 監査イベントの処理に失敗しました（次サイクルで再試行）: ${e.message}`);
      }
    }

    // ── workers.json（orchestrator のみ） ──────────────────────────────
    let workers = null;
    if (isOrchestrator) {
      try {
        workers = readWorkersRaw(workspace);
        reportedWorkersError = null;
      } catch (e) {
        writeErr(`msg-poll: ${e.message}。このファイルが直るまで巡回を止めます。`);
        if (residentLease !== null && !singleMessage && reportedWorkersError !== e.message) {
          writeOut(formatResidentNotification('msg-poll', `⚠️ ${e.message}。このファイルが直るまで、受信と配送を止めます。`));
          reportedWorkersError = e.message;
        }
        return;
      }
    }

    if (!repo && !resolveRepository()) return;
    ensureDelivery();

    // ── 配送の準備（コメントの取得より前に生死を調べる） ────────────────
    let plan = null;
    if (delivery) {
      try {
        if (claimDelivery()) plan = delivery.prepare(workers);
      } catch (e) {
        deliveryLog(`worker-delivery: 配送の準備に失敗しました: ${e.stack || e.message}`);
        reportDeliveryFailure(`配送の準備に失敗しました: ${e.message}`);
      }
    }
    const requirements = new Map(plan ? plan.requirements : []);

    // ── 既読状態の読み込み（v2・ID正本） ────────────────────────────────
    const stateResult = readState(workspace, self);
    let state;
    if (isOrchestrator) {
      // orchestrator は空状態を暗黙作成しない。欠落・破損・旧形式は走査を停止して
      // 「明示初期化（reset-session.js）が必要」と報告する（Issue #207）。
      if (stateResult.status === 'missing' || stateResult.status === 'corrupt') {
        writeErr(`msg-poll: orchestrator msg-state が未初期化です（${stateResult.status}）。reset-session.js で初期化してください。`);
      } else if (stateResult.status === 'legacy') {
        writeErr('msg-poll: orchestrator msg-state が旧形式(v1)です。reset-session.js で移行（再ベースライン）してください。');
      } else {
        state = stateResult.state;
      }
      // 通知を止めるときも、配送は msg-state に依存しないので続ける。
    } else {
      // worker モード（レガシー経路。ワーカーへの配送は orchestrator monitor が行う）:
      // 欠落・破損時は空状態で初期化して再通知する従来挙動を維持する（Q3承認）。
      // 後段の markReadMany が state の初期化を要求するため、ここで明示的に初期化する。
      if (stateResult.status === 'ok') {
        state = stateResult.state;
      } else {
        let initState;
        if (stateResult.status === 'legacy') {
          // 旧形式の既通知ID（seenIds）を既読集合へ引き継ぐ
          const legacySeen = Array.isArray(stateResult.state && stateResult.state.seenIds) ? stateResult.state.seenIds : [];
          initState = readStateLib.initializeState(workspace, self, {
            byIssue: { [String(issueArg)]: legacySeen.filter((x) => typeof x === 'number' && Number.isFinite(x)) },
            sessionId: 'legacy-migration',
          });
        } else {
          initState = readStateLib.initializeState(workspace, self, {
            byIssue: {},
            sessionId: 'worker-init',
          });
        }
        if (!initState.ok) {
          writeErr(`msg-poll: worker msg-state の初期化に失敗しました: ${initState.error}`);
          return;
        }
        state = initState.state;
      }
    }

    // 通知対象の Issue。workers.json に無い Issue は配送のためだけに取得しても通知しない。
    const notifyIssues = new Map(); // issue -> 開始点
    if (isOrchestrator && state) {
      for (const entry of Object.values(workers || {})) {
        if (entry && typeof entry === 'object' && entry.issue) {
          const issue = String(entry.issue);
          const watermark = typeof state.sinceByIssue[issue] === 'string' ? state.sinceByIssue[issue] : null;
          notifyIssues.set(issue, watermark);
          addRequirement(requirements, issue, watermark);
        }
      }
    }

    // 既読集合を Issue ごとの Set として引き出しておく（O(1) 照合用）
    const readIdsByIssue = new Map();
    for (const [issue, ids] of Object.entries((state && state.readByIssue) || {})) {
      readIdsByIssue.set(issue, new Set(ids));
    }

    // ── コメントの全件取得 ──────────────────────────────────────────────
    // since は使わない（既読判定から外す。Issue #207）
    let allIssuesAndComments = [];

    let snapshot = new Map();
    if (isOrchestrator) {
      snapshot = fetchSnapshot({ repo, requirements, fetch: _ghApiComments, callOpts });
      for (const fetched of snapshot.values()) {
        if (!fetched.ok) writeErr(`msg-poll: ${fetched.error}`);
      }
      for (const [issue, watermark] of notifyIssues) {
        const fetched = snapshot.get(issue);
        if (!fetched || !fetched.ok) continue;
        // 1人で取得したときと同じく、ウォーターマークの1秒前から見る。
        const from = watermark ? addSeconds(watermark, -1) : null;
        for (const c of filterSince(fetched.comments, from)) {
          allIssuesAndComments.push({ issue, comment: c });
        }
      }
    } else {
      // worker モードも取得最適化カーソル（1秒前から）で絞り込む
      const workerKey = String(issueArg);
      const workerWatermark = typeof state.sinceByIssue[workerKey] === 'string' ? state.sinceByIssue[workerKey] : null;
      const workerFetchSince = workerWatermark ? addSeconds(workerWatermark, -1) : null;
      const result = _ghApiComments(repo, issueArg, workerFetchSince, callOpts);
      if (result.status !== 0) {
        const errMsg = result.error && result.error.code === 'ETIMEDOUT'
          ? 'gh api タイムアウト'
          : `gh api エラー: ${result.stderr || result.error?.message || '(empty)'}`;
        writeErr(`msg-poll: ${errMsg}`);
        return;
      }
      let comments;
      try {
        comments = parseCommentsResponse(result.stdout);
      } catch {
        writeErr('msg-poll: JSON parse エラー');
        return;
      }
      if (comments === null) {
        writeErr('msg-poll: gh api の応答が配列ではありません');
        return;
      }
      for (const c of comments) {
        allIssuesAndComments.push({ issue: issueArg, comment: c });
      }
    }

    // 通知と既読の確定。配送より先に行う。
    const notifyAndMarkRead = () => {
    // ── 新着候補の抽出（ID正本。時刻・初回スキャンによる既読推測はしない） ──
    // 各コメントの ID を既読集合と照合し、未記録のものは「なぜ通知しないか」を
    // 分類した上で既読として明示記録する。これにより毎走査の再処理を避ける。

    const candidatesByIssue = new Map(); // issue -> [{ cid, created_at, issue }]
    const recordReadByIssue = new Map(); // issue -> Set<number>（今回記録する既読ID）
    const maxCreatedByIssue = new Map(); // 診断用 sinceByIssue（既読判定には使わない）

    for (const { issue, comment: c } of allIssuesAndComments) {
      const issueKey = String(issue);
      const cid = c.id;
      if (cid == null) continue; // ID 欠落は記録不能（GitHub では発生しない想定）

      // 診断用の max created_at（全コメント対象）
      if (c.created_at) {
        const cur = maxCreatedByIssue.get(issueKey);
        if (!cur || c.created_at > cur) maxCreatedByIssue.set(issueKey, c.created_at);
      }

      const readIds = readIdsByIssue.get(issueKey);
      if (readIds && readIds.has(cid)) continue; // 既読 → 重複として無視

      // created_at 欠落は候補から除外し、既読として記録（毎走査の再処理を避ける）
      if (!c.created_at) {
        addRecord(recordReadByIssue, issueKey, cid);
        continue;
      }

      if (!isTrustedCommentAuthor(c)) {
        addRecord(recordReadByIssue, issueKey, cid); // write権限を確認できない投稿者は無視
        continue;
      }

      const meta = parseMarker(c.body);
      if (!meta) {
        addRecord(recordReadByIssue, issueKey, cid); // マーカーなし → 既読記録
        continue;
      }
      if (meta.to !== self) {
        addRecord(recordReadByIssue, issueKey, cid); // 自分宛てでない → 既読記録
        continue;
      }

      if (isOrchestrator && meta.kind === 'plan-revision' && meta.from !== 'orchestrator') {
        // 計画修正の依頼はワーカーへの配送が送ったワーカー自身へ配送する。
        // orchestrator の出番は修正後の PLAN_REPORTED からなので、ここでは通知しない。
        addRecord(recordReadByIssue, issueKey, cid);
        continue;
      }

      const planCommentId = isOrchestrator
        && meta.from !== 'orchestrator'
        && meta.kind === 'plan-report'
        && Number.isSafeInteger(meta.planCommentId)
        && meta.planCommentId > 0
        ? meta.planCommentId
        : null;
      if (!candidatesByIssue.has(issueKey)) candidatesByIssue.set(issueKey, []);
      candidatesByIssue.get(issueKey).push({ cid, created_at: c.created_at, issue: issueKey, planCommentId });
    }

    const allCandidates = [];
    for (const arr of candidatesByIssue.values()) allCandidates.push(...arr);
    allCandidates.sort((a, b) => {
      if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
      return a.cid - b.cid;
    });

    // singleMessage: 最も古い1件のみを出力・既読化する。残り（持ち越し）は既読記録しない。
    const emitted = singleMessage ? allCandidates.slice(0, 1) : allCandidates;
    const emittedIds = new Set(emitted.map((e) => e.cid));

    for (const e of emitted) {
      if (isOrchestrator) {
        if (e.planCommentId) writeOut(`PLAN_REPORTED:${e.issue}:${e.planCommentId}`);
        else writeOut(`NEW_MESSAGE:${e.issue}:${e.cid}`);
      } else {
        writeOut(`NEW_MESSAGE:${e.cid}`);
      }
    }

    // 持ち越し候補（未出力）がある Issue は、ウォーターマークを進めない。
    // 進めると since ベースの取得範囲から持ち越し分が消え、永久に再取得できなくなる
    // （--wait / singleMessage 契約を壊す）。次サイクルで同じ範囲を再取得する。
    const issuesWithDeferred = new Set();
    for (const [issue, arr] of candidatesByIssue) {
      if (arr.some((e) => !emittedIds.has(e.cid))) {
        issuesWithDeferred.add(issue);
      }
    }

    // ── 既読の永続化 ───────────────────────────────────────────────────
    // 通知（出力）した ID と、通知しないことが明示されている ID を記録する。
    // 出力 → 記録の順で、クラッシュ時は「重複通知」側に倒れる（握り潰しはしない）。
    // 持ち越し候補（singleMessage で未出力のもの）は記録しない。
    for (const e of emitted) {
      addRecord(recordReadByIssue, e.issue, e.cid);
    }

    const byIssue = {};
    for (const [issue, ids] of recordReadByIssue) {
      byIssue[issue] = [...ids];
    }
    const sinceByIssue = {};
    for (const [issue, ts] of maxCreatedByIssue) {
      if (issuesWithDeferred.has(issue)) continue;
      sinceByIssue[issue] = ts;
    }
    // 既読の永続化は他プロセスが msg-state を掴んでいる等で EPERM 失敗しうる（Issue #250）。
    // 例外はここで捕捉して常駐プロセスを止めず、次サイクルで再試行する。NEW_MESSAGE は
    // 既に出力済みなので、失敗時は「重複通知」側に倒れる（握り潰しはしない）。
    let markErrorDetail = null;
    try {
      const markResult = readStateLib.markReadMany(workspace, self, { byIssue, sinceByIssue });
      if (!markResult.ok) {
        markErrorDetail = markResult.error;
      }
    } catch (e) {
      writeErr(`msg-poll: 既読状態の更新で例外が発生しました: ${e.message}`);
      markErrorDetail = e.message;
      writeFailureMonitor.onFailure(markErrorDetail);
      return;
    }
    if (markErrorDetail != null) {
      writeErr(`msg-poll: 既読状態の更新に失敗しました: ${markErrorDetail}`);
      writeFailureMonitor.onFailure(markErrorDetail);
    } else {
      writeFailureMonitor.onSuccess();
    }
    };

    if (!isOrchestrator) {
      notifyAndMarkRead();
      return;
    }
    if (state) notifyAndMarkRead();
    if (plan) {
      try {
        delivery.execute(plan, snapshot);
        reportedDeliveryFailure = null;
      } catch (e) {
        deliveryLog(`worker-delivery: 配送に失敗しました: ${e.stack || e.message}`);
        reportDeliveryFailure(`配送に失敗しました: ${e.message}`);
      }
    }
  }

  let reportedDeliveryFailure = null;
  function reportDeliveryFailure(message) {
    if (reportedDeliveryFailure === message) return;
    try {
      recordResidentNotification({ workspace, source: 'worker-delivery', body: `⚠️ ${message}` });
      reportedDeliveryFailure = message;
    } catch (e) {
      writeErr(`msg-poll: 配送の失敗を記録できません: ${e.message}`);
    }
  }

  return {
    code: 0,
    lines: out,
    errLines: err,
    scanOnce,
    onceMode,
    intervalMs,
    workspace,
    self,
    force,
    waitMode,
    waitMs,
    residentLease,
    residentIdentity,
    residentInstanceId,
    issueArg,
    releaseDelivery,
    deliveryEnabled,
    previousStopError: residentLease?.ownerTreeStopError ?? null,
  };
}

// ── --wait モード ────────────────────────────────────────────────────────

// msg-poll自身の内部通知。orchestratorモードのstdoutはMonitorへ届くが、workerモードの
// stdoutはorchestratorへ接続されていないため、workerモードはresident-auditへ記録する。
let _notifyOrchestrator = ({ workspace, issue, body, isOrchestrator = false }) => {
  if (isOrchestrator) {
    process.stdout.write(`${formatResidentNotification('msg-poll', body)}\n`);
  } else {
    recordResidentNotification({ workspace, source: 'msg-poll', issue, body });
  }
  return { status: 0, stdout: '', stderr: '' };
};

let _sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * --wait モード: 新着メッセージを検出するか waitMs が経過するまで、
 * scanOnce を intervalMs 間隔でリトライする。
 *
 * @param {{ scanOnce: (opts?: { maxGhTimeoutMs?: number, singleMessage?: boolean }) => void, lines: string[], intervalMs: number, waitMs: number }} result
 *   main() の戻り値（waitMode: true のもの）
 * @returns {Promise<boolean>} 新着を検出すれば true、タイムアウトなら false
 */
async function runWaitMode(result) {
  const { scanOnce, lines, intervalMs, waitMs } = result;
  const nowFn = result.nowFn || Date.now;
  const start = nowFn();
  while (true) {
    const before = lines.length;
    // gh 呼び出しの上限を残り時間に絞り、--wait の締切超過を最小化する
    const remainingForGh = Math.max(0, waitMs - (nowFn() - start));
    // --wait は1回の呼び出しで常に高々1件しか返さない契約（Issue #99）
    scanOnce({ maxGhTimeoutMs: remainingForGh, singleMessage: true });
    if (lines.length > before) return true;
    const elapsed = nowFn() - start;
    if (elapsed >= waitMs) return false;
    const remaining = waitMs - elapsed;
    await _sleep(Math.min(intervalMs, remaining));
  }
}

// ── CLI エントリポイント ──────────────────────────────────────────────────

const STANDBY_POLL_MS = 1000;
const RESUME_SETTLE_MS = 25000;

function sleepWithAbort(ms, abortSignal) {
  if (ms <= 0 || (abortSignal && abortSignal.aborted)) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * standby 中の plugin monitor が稼働へ遷移すべきか1回分を判定する。
 *
 * @param {object} params
 * @param {string} params.workspace
 * @param {string|null} params.claudeSessionId 起動時に受け取った CLAUDE_CODE_SESSION_ID
 * @param {string|null} params.paneId 自身の WEZTERM_PANE（無ければ null）
 * @param {string|null} params.initialNonce standby 開始時点で既にあったシグナルの nonce
 * @param {string} [params.runtimeRoot]
 * @param {number} [params.resumeSettleMs]
 * @returns {{ activated: boolean, reason?: string, settleMs?: number }}
 */
function evaluateActivationStep({
  workspace,
  claudeSessionId,
  paneId = null,
  initialNonce = null,
  allowDirectMatch = true,
  runtimeRoot,
  resumeSettleMs = RESUME_SETTLE_MS,
  readActivationSignalFn = readActivationSignal,
  readMarkedSessionIdFn = readMarkedSessionId,
}) {
  const signal = readActivationSignalFn(activationSignalPath(workspace, runtimeRoot));
  if (
    signal
    && signal.nonce !== initialNonce
    && (signal.paneId === null || signal.paneId === paneId)
  ) {
    if (signal.state === 'active') {
      return {
        activated: true,
        reason: signal.reason,
        settleMs: signal.reason === 'resume' ? resumeSettleMs : 0,
        nonce: signal.nonce,
        sessionId: signal.sessionId,
      };
    }
    return {
      activated: false,
      standbySignalNonce: signal.nonce,
    };
  }
  const markedSessionId = readMarkedSessionIdFn(markerPath(workspace, runtimeRoot));
  if (allowDirectMatch && markedSessionId && claudeSessionId && markedSessionId === claudeSessionId) {
    return {
      activated: true,
      reason: 'direct',
      settleMs: 0,
      nonce: signal ? signal.nonce : null,
      sessionId: claudeSessionId,
    };
  }
  return { activated: false };
}

/**
 * orchestrator のセッション一致または起動・復旧シグナルを待機する。
 *
 * @param {object} params
 * @returns {Promise<{ activated: boolean, aborted?: boolean, reason?: string, settleMs?: number, nonce?: string|null, sessionId?: string|null, allowDirectMatch?: boolean }>}
 */
async function waitForOrchestratorActivation({
  workspace,
  claudeSessionId,
  paneId = null,
  runtimeRoot,
  pollMs = STANDBY_POLL_MS,
  resumeSettleMs = RESUME_SETTLE_MS,
  allowDirectMatch: initialAllowDirectMatch = true,
  initialNonce: providedInitialNonce,
  signal: abortSignal,
  sleepFn = sleepWithAbort,
  readActivationSignalFn = readActivationSignal,
  readMarkedSessionIdFn = readMarkedSessionId,
}) {
  let initialNonce = providedInitialNonce;
  if (initialNonce === undefined) {
    const initialSignal = readActivationSignalFn(activationSignalPath(workspace, runtimeRoot));
    initialNonce = initialSignal ? initialSignal.nonce : null;
  }
  let allowDirectMatch = initialAllowDirectMatch;
  while (true) {
    if (abortSignal && abortSignal.aborted) {
      return { activated: false, aborted: true, allowDirectMatch };
    }
    const step = evaluateActivationStep({
      workspace,
      claudeSessionId,
      paneId,
      initialNonce,
      allowDirectMatch,
      runtimeRoot,
      resumeSettleMs,
      readActivationSignalFn,
      readMarkedSessionIdFn,
    });
    if (step.standbySignalNonce) {
      initialNonce = step.standbySignalNonce;
      allowDirectMatch = false;
    }
    if (step.activated) {
      return { ...step, allowDirectMatch };
    }
    await sleepFn(pollMs, abortSignal);
  }
}

function releaseResultLease(result) {
  if (!result) return;
  if (typeof result.releaseDelivery === 'function') result.releaseDelivery();
  if (result.residentLease && typeof result.residentLease.release === 'function') {
    result.residentLease.release();
  }
}

/**
 * orchestrator の plugin monitor を同一プロセス内で standby ⇄ active 循環させる。
 * 終了シグナル（abortSignal）が来るまで終了せず、停止完了後に次の合図を受け付ける。
 *
 * @param {object} opts
 */
async function runPluginMonitorLifecycle({
  rawArgs,
  workspace,
  claudeSessionId,
  paneId = null,
  runtimeRoot,
  pollMs = STANDBY_POLL_MS,
  resumeSettleMs = RESUME_SETTLE_MS,
  signal: abortSignal,
  sleepFn = sleepWithAbort,
  startMonitorFn = (args) => main(args, { streamOutput: true }),
  registerProcessFn = registerProcess,
  lifecycleCleanupFn = lifecycleCleanup,
  runPluginMonitorFn = runPluginMonitor,
  writeActiveMonitorFn = writeActiveMonitor,
  clearActiveMonitorFn = clearActiveMonitorIfMatches,
  readActivationSignalFn = readActivationSignal,
  readMarkedSessionIdFn = readMarkedSessionId,
  writeOut = (line) => process.stdout.write(`${line}\n`),
  writeErr = (line) => process.stderr.write(`${line}\n`),
  pid = process.pid,
}) {
  const initialSig = readActivationSignalFn(activationSignalPath(workspace, runtimeRoot));
  let lastHandledNonce = initialSig ? initialSig.nonce : null;
  let allowDirectMatch = true;

  const isAborted = () => Boolean(abortSignal && abortSignal.aborted);

  while (!isAborted()) {
    const activation = await waitForOrchestratorActivation({
      workspace,
      claudeSessionId,
      paneId,
      runtimeRoot,
      pollMs,
      resumeSettleMs,
      allowDirectMatch,
      initialNonce: lastHandledNonce,
      signal: abortSignal,
      sleepFn,
      readActivationSignalFn,
      readMarkedSessionIdFn,
    });
    if (activation.aborted) break;
    allowDirectMatch = activation.allowDirectMatch;
    if (activation.nonce !== undefined && activation.nonce !== null) {
      lastHandledNonce = activation.nonce;
    }

    const result = startMonitorFn(rawArgs);
    for (const l of (result.errLines || [])) writeErr(l);

    if (result.code !== 0) {
      releaseResultLease(result);
      return { exitCode: result.code };
    }
    if (result.scanOnce === null) {
      releaseResultLease(result);
      for (const l of (result.lines || [])) writeOut(l);
      return { exitCode: 0 };
    }

    registerProcessFn(result.workspace, {
      processRef: result.residentIdentity,
      script: 'msg-poll.js',
      workerName: null,
    });
    const instanceId = result.residentInstanceId || `pid-${pid}`;

    let settleInterruptedBySwitchAway = false;
    let settleInterruptedByNewActive = false;
    if ((activation.settleMs || 0) > 0) {
      let remaining = activation.settleMs;
      while (remaining > 0 && !isAborted()) {
        const stepMs = Math.min(pollMs, remaining);
        await sleepFn(stepMs, abortSignal);
        remaining -= stepMs;
        if (isAborted()) break;
        const nextSignal = readActivationSignalFn(activationSignalPath(workspace, runtimeRoot));
        if (
          nextSignal
          && nextSignal.nonce !== lastHandledNonce
          && (nextSignal.paneId === null || nextSignal.paneId === paneId)
        ) {
          if (nextSignal.state === 'standby') {
            lastHandledNonce = nextSignal.nonce;
            allowDirectMatch = false;
            settleInterruptedBySwitchAway = true;
          } else {
            settleInterruptedByNewActive = true;
          }
          break;
        }
      }
    }

    if (isAborted() || settleInterruptedBySwitchAway || settleInterruptedByNewActive) {
      lifecycleCleanupFn(result.workspace);
      releaseResultLease(result);
      if (isAborted()) break;
      continue;
    }

    const pluginMonitor = runPluginMonitorFn({
      workspace: result.workspace,
      scan: result.scanOnce,
      intervalMs: result.intervalMs,
      writeOut,
      previousStopError: result.previousStopError,
    });
    writeActiveMonitorFn(result.workspace, {
      instanceId,
      pid,
      sessionId: activation.sessionId || claudeSessionId || null,
      paneId,
      activatedNonce: activation.nonce ?? null,
      runtimeRoot,
    });

    while (!isAborted()) {
      await sleepFn(pollMs, abortSignal);
      if (isAborted()) break;
      const nextSignal = readActivationSignalFn(activationSignalPath(workspace, runtimeRoot));
      if (
        nextSignal
        && nextSignal.nonce !== lastHandledNonce
        && (nextSignal.paneId === null || nextSignal.paneId === paneId)
      ) {
        if (nextSignal.state === 'standby') {
          lastHandledNonce = nextSignal.nonce;
          allowDirectMatch = false;
        }
        break;
      }
    }

    await pluginMonitor.stop().catch((e) => {
      writeErr(`msg-poll: PR監視の停止に失敗しました: ${e.message}`);
    });
    clearActiveMonitorFn(result.workspace, instanceId, runtimeRoot);
    lifecycleCleanupFn(result.workspace);
    releaseResultLease(result);
  }

  return { exitCode: 0 };
}

async function runCliEntry(rawArgs = process.argv.slice(2)) {
  // main() と同じ parseArgs() を再利用する（解析ロジックを2箇所に分けない）。
  const parsedForCli = parseArgs(rawArgs);
  // 検証エラー（未知引数・値欠落等）がある場合は main() がエラー終了するため、
  // 多重起動プリフライトのロック取得・gh解決などの副作用を走らせない（不正引数で
  // 素早く fail-fast する）。
  const hasValidationErrors = !parsedForCli.help && parsedForCli.validationErrors != null;
  const isWait = !parsedForCli.help && !hasValidationErrors && !parsedForCli.onceMode && parsedForCli.waitArg != null;
  const isContinuous = !parsedForCli.help && !hasValidationErrors && !parsedForCli.onceMode && !isWait;

  if (
    isContinuous
    && parsedForCli.self === 'orchestrator'
    && parsedForCli.pluginMonitor
    && process.env.CLAUDE_CODE_SESSION_ID
  ) {
    const ws = resolveWorkspace(parsedForCli.workspaceArg);
    if (!ws) process.exit(0);

    const lifecycleAbort = new AbortController();
    const onStopSignal = () => lifecycleAbort.abort();
    process.on('SIGINT', onStopSignal);
    process.on('SIGTERM', onStopSignal);

    try {
      const outcome = await runPluginMonitorLifecycle({
        rawArgs,
        workspace: ws,
        claudeSessionId: process.env.CLAUDE_CODE_SESSION_ID,
        paneId: process.env.WEZTERM_PANE || null,
        signal: lifecycleAbort.signal,
      });
      process.exit(outcome.exitCode || 0);
    } catch (e) {
      process.stderr.write(`msg-poll: ${e.message}\n`);
      process.exit(1);
    } finally {
      process.off('SIGINT', onStopSignal);
      process.off('SIGTERM', onStopSignal);
    }
    return;
  }

  // 継続モード・--wait モードでは scanOnce の出力をリアルタイムに stdout へ流す
  const result = main(rawArgs, { streamOutput: isContinuous || isWait });

  // role lease の解放は main() の成功・失敗を問わず、全 exit 経路で行う。
  // main() が lease を取得していない（help・エラー・--once）場合は null で no-op。
  function releaseResidentLease() {
    releaseResultLease(result);
  }

  // 初期エラー／help はここで出力
  for (const l of result.errLines) process.stderr.write(l + '\n');

  if (result.code !== 0) {
    releaseResidentLease();
    // 継続モード・--wait モードの行は出力済み。
    if (!isContinuous && !isWait) {
      for (const l of result.lines) process.stdout.write(l + '\n');
    }
    process.exit(result.code);
  }

  if (result.scanOnce === null) {
    // --help または非 gh-maestro プロジェクトでの静かな終了
    releaseResidentLease();
    for (const l of result.lines) process.stdout.write(l + '\n');
    process.exit(0);
  }

  const sc = result.scanOnce;

  if (result.onceMode) {
    releaseResidentLease();
    sc();
    // streamOutput が false なので lines/errLines に収集されている。
    // scanOnce 内のエラー（未初期化報告等）も stderr に出して黙殺しない。
    for (const l of result.errLines) process.stderr.write(l + '\n');
    for (const l of result.lines) process.stdout.write(l + '\n');
    process.exit(0);
  }

  // 常駐監視（継続モード・--wait モード）の異常終了（非ゼロexit）を orchestrator へ通知する
  // （Issue #289 受け入れ条件3）。起動時エラー・--help・--once の早期 exit は上で既に
  // return/exit 済みのため、ここに到達するのは resident な監視だけ。正常終了（exit 0 =
  // SIGINT/SIGTERM/親セッション消滅/--wait 完了）では何もしない。
  // 通知先は worker モードの監視対象 Issue（issueArg）を明示する。workers.json の先頭ワーカー
  // 推測フォールバックに落とすと、別 Issue へ誤配送されたり宛先不明で破棄されたりして
  // 監視停止が待機側へ届かない（Issue #289 レビュー指摘）。orchestrator 専用モードなど
  // Issue が本当に無い場合だけ、ヘルパー側のフォールバックが使われる。
  process.on('exit', () => {
    notifyWatchdogExit({
      workspace: result.workspace,
      scriptName: 'msg-poll.js',
      issue: result.issueArg,
      isOrchestrator: result.self === 'orchestrator',
    });
  });

  // ── PID registry に自己登録（継続モード・--wait モード） ────────────
  // worker モードの場合は workerName を含めて登録する。
  // これにより remove-worker.js の sweep が entry.workerName でマッチできる。
  // （registry は表示・診断用途。排他の正本は role lease であり、これは二重化しない）

  registerProcess(result.workspace, {
    processRef: result.residentIdentity,
    script: 'msg-poll.js',
    workerName: result.self !== 'orchestrator' ? result.self : null,
  });

  if (result.waitMode) {
    // --wait モード: 新着検出 or タイムアウトのいずれか早い方で exit 0 する。
    // streamOutput が true なので scanOnce の出力は直接 stdout へ出る。
    function cleanupWait() {
      lifecycleCleanup(result.workspace);
      releaseResidentLease();
    }

    process.on('SIGINT', () => { cleanupWait(); process.exit(0); });
    process.on('SIGTERM', () => { cleanupWait(); process.exit(0); });

    runWaitMode(result).then(() => {
      cleanupWait();
      process.exit(0);
    });

    return;
  }

  // 継続モード: streamOutput が true なので scanOnce の出力は直接 stdout へ出る
  let intervalHandle = null;
  let pluginMonitor = null;
  let stopping = false;

  function finishCleanup() {
    lifecycleCleanup(result.workspace);
    releaseResidentLease();
    process.exit(0);
  }

  function cleanup() {
    if (stopping) return;
    stopping = true;
    if (intervalHandle) clearInterval(intervalHandle);
    if (!pluginMonitor) return finishCleanup();
    // lease は最後に放す。PR監視の停止中に、次の monitor が PR 監視を始めないようにする。
    pluginMonitor.stop()
      .catch((e) => process.stderr.write(`msg-poll: PR監視の停止に失敗しました: ${e.message}\n`))
      .then(finishCleanup);
  }

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  if (result.deliveryEnabled) {
    pluginMonitor = runPluginMonitor({
      workspace: result.workspace,
      scan: sc,
      intervalMs: result.intervalMs,
      writeOut: (line) => process.stdout.write(line + '\n'),
      previousStopError: result.previousStopError,
    });
  } else {
    sc();
    intervalHandle = setInterval(sc, result.intervalMs);
    // interval は unref しない — イベントループを維持する
  }
}

if (require.main === module) {
  runCliEntry();
}

// ── テスト用 export ──────────────────────────────────────────────────────

module.exports = {
  _setGhRepoView: (fn) => { _ghRepoView = fn; },
  _setGhApiComments: (fn) => { _ghApiComments = fn; },
  _setSleep: (fn) => { _sleep = fn; },
  _setWaitForLegacyDelivery: (fn) => { _waitForLegacyDelivery = fn || waitForLegacyDelivery; },
  _setTryClaimDelivery: (fn) => { _tryClaimDelivery = fn || tryClaimDelivery; },
  _setNotifyOrchestrator: (fn) => { _notifyOrchestrator = fn; },
  // 実装を直接参照（テストが注入を戻す際の復元用。PR #251 の引数検証テストから使う）
  _notifyOrchestrator,
  _setParentLiveness: (value) => { _parentLiveness = value || processLiveness; },
  main,
  runWaitMode,
  STANDBY_POLL_MS,
  RESUME_SETTLE_MS,
  evaluateActivationStep,
  waitForOrchestratorActivation,
  runPluginMonitorLifecycle,
  sleepWithAbort,
  // 内部ロジックの単体テスト用
  parseArgs,
  parseMarker,
  parseCommentsResponse,
  readState,
  writeState,
  statePath,
  MARKER_RE,
  USAGE,
};
