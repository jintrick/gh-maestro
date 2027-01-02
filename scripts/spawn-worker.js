#!/usr/bin/env node
// spawn-worker.js
// worktreeを準備し、ワーカーをheadless（画面なし）で起動する
//
// ⚠️  このファイルでフロー変更（環境変数・自動前処理・プロンプト配信方法）をコミットするとき、
//    コミット前に /audit-worker-skills を実行すること（AGENTS.md「スキルとスクリプトの整合性ルール」参照）
//
// Usage:
//   node spawn-worker.js \
//     --skill <skill-name> \
//     [--short-prompt "<short-message>" | --prompt-file <path>]  # gh-maestro-base は --prompt-file 必須
//     --issue <N> \               # 必須。ワーカーのアンカー Issue
//     --description <desc> \
//     --repo <owner/repo> \
//     --workspace <path> \
//     [--base-branch <branch>] \
//     [--agent <id>]              # エージェントID。config.json > agent-defaults.json で解決（省略時はスキルに応じたデフォルト）
//     [--execution-id <id>]       # 外部成果物と紐付ける実行ID
//
// 任意の指示は必ず --prompt-file で渡す。--short-prompt は、改行・シェル特殊文字を含まない
// 短い補足メッセージだけの例外であり、--prompt-file と同時指定不可。
//
// 標準出力: ワーカー名（例: issue-5-coder-implement）

const { spawnSync } = require('./shared/child-process');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('fs');
const { resolve, relative } = require('path');
const fs = require('fs');
// link-node-modules は常に同一ディレクトリに同居する（リポジトリの scripts/ もインストール先 ~/.gh-maestro/scripts/ も）。
const { linkNodeModules } = require('./shared/link-node-modules');
const { normalizeWorkerEntry } = require('./shared/worker-entry');
const { buildWorkerEnv } = require('./shared/worker-env');
const { buildAgentCommandArgs, selectAgentConfigForModelPhase } = require('./shared/agent-launch');
const { writeModelPhase, modelPhasePath } = require('./shared/model-phase');
const { checkAgentExists } = require('./shared/agent-exec');
const { launchAgentHeadless } = require('./shared/headless-launch');
const { buildNormalWorkerLaunchSpec } = require('./shared/worker-factory');
const { isWorkerAlive, observeWorker } = require('./shared/worker-liveness');
const workerLease = require('./shared/worker-lease');
const { createNormalWorkerStore, acquireLease: acquireWorkerLease, isLeaseLive,
        activateLease: activateWorkerLease, releaseLease: releaseWorkerLease,
        acquireLeaseLock, releaseLeaseLock } = workerLease;
const { killProcessTree } = require('./shared/kill-tree');
const { worktreeAdd } = require('./shared/git-worktree');
const { removeWorktreeWithLinkGuard } = require('./shared/worktree-removal');
const { resolveAgentConfig, resolveSkillAgentMap, validateNonInteractiveTokens } = require('./shared/resolve-config');
const { resolveSkillMdPath } = require('./shared/skill-install-path');
const {
  ensureStatusPane: ensureStatusPaneLib,
  formatEnsureStatusPaneFailure,
} = require('./shared/ensure-status-pane');
const { atomicWriteJson } = require('./shared/atomic-write');
const { parseFlags, resolveWorkspace } = require('./shared/workspace');
const { resolveTextInput } = require('./shared/text-input');
const { toWinPath } = require('./shared/win-path');
const { startExecution, markLaunchFailure } = require('./shared/execution-registry');
const { listComments, parseCommentsResponse } = require('./shared/gh-comments');
const readStateLib = require('./shared/read-state');
const { checkClosedPr } = require('./shared/closed-pr-guard');
const { getCurrentBranch } = require('./shared/git-branch');
const { runGit, OBJECT_ID_RE } = require('./shared/git-ref');
const { recordCycleEvent } = require('./shared/cycle-metrics');
const { readWorkersRaw } = require('./shared/workers-registry');
const processLiveness = require('./shared/process-liveness');
const {
  DEFAULT_ROLELESS_WORKER_NAME_PATTERN,
  isRolelessWorkerName,
} = require('./shared/roleless-worker');
const { prepareScriptGuidance } = require('./shared/orchestrator-guidance');
const {
  activeMonitorPath,
  readActiveMonitor,
  activationSignalPath,
  readActivationSignal,
} = require('./shared/monitor-activation');

const defaultEnsureStatusPane = ensureStatusPaneLib;
let _ensureStatusPane = defaultEnsureStatusPane;
let _recordCycleEvent = recordCycleEvent;

/**
 * ワークスペースの監視ペインをbest-effortで存在保証する。
 *
 * ペイン保証はワーカー起動の付随設備であり、WezTermが無い・停止している環境でも
 * ワーカー本体の起動結果を失敗にしてはならない。実際の保証処理の失敗は共有ヘルパーの
 * 戻り値に残すが、CLIの主処理はその値で分岐しない。
 *
 * @param {string} workspace
 * @returns {object} ensure-status-pane.js の結果
 */
function ensureStatusPaneForWorkspace(workspace, issue = undefined) {
  let result;
  try {
    const params = { workspace, scriptsPath: __dirname };
    if (issue !== undefined && issue !== null && String(issue) !== '') params.issue = issue;
    result = _ensureStatusPane(params);
  } catch (error) {
    // 共有ヘルパーは通常すべての運用エラーを結果へ変換する。ここは予期しない
    // 注入・実装エラーがワーカー起動へ波及しないための最終境界である。
    result = { ok: false, stage: 'unknown', error: error.message };
  }
  const diagnostic = formatEnsureStatusPaneFailure(result);
  if (diagnostic) {
    console.warn(`spawn-worker: 監視ペイン保証に失敗しました ${diagnostic}`);
  }
  return result;
}

const SPEC = {
  flags: {
    '--skill': {}, '--short-prompt': {}, '--prompt-file': {}, '--issue': {}, '--description': {},
    '--repo': {}, '--workspace': {}, '--base-branch': {}, '--agent': {}, '--execution-id': {},
    '--session-id': {}, '--guidance-signal': {},
  },
  booleans: ['--help', '-h'],
  positionals: { min: 0, max: 0 },
};

const USAGE = `spawn-worker.js — worktreeを準備し、ワーカーをheadless（画面なし）で起動する

Usage: node spawn-worker.js --skill <skill-name> --issue <N> --description <desc> --repo <owner/repo>
                            --session-id <id>
                            [--short-prompt <text> | --prompt-file <path>] [--workspace <path>]
                            [--base-branch <branch>] [--agent <id>] [--execution-id <id>]
                            [--guidance-signal <name>]

Arguments:
  orchestrator の監視（msg-poll --plugin-monitor）が稼働していない場合、または
  生存確認ができない場合はワーカーを起動せず終了コード 1 で拒否する。
  --skill <name>          起動するワーカースキル名
  --issue <N>             ワーカーのアンカー Issue（正の整数）
  --description <desc>    ワーカーの説明。workerName（worktreeディレクトリ名・gitブランチ名・
                          workers.jsonのキー）の一部として issue-<N>-<role>-<desc> の形で使われる。
                          role はスキルから導出される（例: coder, senior-coder, explorer）。
	                          英数字・ハイフン・アンダースコアのみ、1〜50文字（例: explore-auth）。
  --repo <owner/repo>     対象リポジトリ
  --session-id <id>       orchestrator のセッションID（必須）。/gh-maestro 起動時に
                          [gh-maestro session context] で発行された値を指定する。
  --prompt-file <path>    任意の役割・作業指示をファイルで指定する。
                          gh-maestro-base 使用時は必須。--short-prompt と同時指定不可。
  --short-prompt <text>   例外的な短い補足メッセージ。1行・200文字以内。シェルが解釈する
                          文字（$ \` " ' \\ ; | &）と改行は使用不可。任意の指示には
                          --prompt-file を使用する。
  --workspace <path>      ワークスペースパス（省略時は GH_MAESTRO_WORKSPACE env または
                          CWD から上方探索で解決）
  --base-branch <branch>  worktree のベースブランチ
  --agent <id>            エージェントID（省略時はスキルに応じたデフォルト）
  --execution-id <id>     外部成果物と紐付ける実行ID。指定時だけ実行状態を追跡する。
  --guidance-signal <name> 宣言済みの場面に限り、対応するorchestrator手順書を標準出力へ追加する

Output (stdout):
  ワーカー名（例: issue-5-coder-implement）

ワーカーは画面を持たないバックグラウンドプロセスとして起動し、標準出力/標準エラーは
<workspace>/.gh-maestro/records/issue/<N>/workers/<worker>/worker.log へ実行中から逐次書き込まれる。
ワーカー登録後の監視ペイン保証はbest-effortで、失敗時はstageと接続先をログへ残すが、
ワーカーの起動結果は変更しない。
worktree 作成に失敗した場合、同名のローカルブランチに --base-branch（未指定時は HEAD）へ
含まれないコミットが無いと確認できたときだけ既存の作業場所とブランチを削除して作り直す。
含まれないコミットが残っている場合、または残っているか判定できない場合は、ブランチを削除せず
worktree の作り直しも行わずにエラー終了する。`;

/**
 * CLI引数の構文・値だけを検証する。worktree、git、agent、外部プロセスには触れない。
 * 起動前の入力契約をCLIと単体テストで共有するための純粋な境界。
 */
function parseWorkerArgs(argv) {
  let values;
  try {
    ({ values } = parseFlags(argv, SPEC));
  } catch (err) {
    if (err.name !== 'ArgsValidationError') throw err;
    return { help: Boolean(err.helpRequested), values: null, errors: err.errors };
  }
  if (values['--help'] || values['-h']) return { help: true, values, errors: [] };

  const errors = [];
  const skill = values['--skill'];
  const description = values['--description'];
  const repo = values['--repo'];
  const issue = values['--issue'];
  const shortPromptText = values['--short-prompt'];
  const promptFileArg = values['--prompt-file'];
  const sessionId = values['--session-id'];
  if (!skill) errors.push({ message: '--skill が必要です' });
  if (!description) errors.push({ message: '--description が必要です' });
  if (description && !/^[A-Za-z0-9_-]{1,50}$/.test(description)) {
    errors.push({ message: '--description は英数字・ハイフン・アンダースコアのみ、1〜50文字である必要があります（例: explore-auth）。この値は worktreeディレクトリ名・gitブランチ名にそのまま使われるため、スペース・スラッシュ・ドット等は使用できません' });
  }
  if (!repo) errors.push({ message: '--repo が必要です' });
  if (!sessionId) errors.push({ message: '--session-id が必要です（/gh-maestro を実行してセッションを開始し直してください）' });
  if (shortPromptText != null && promptFileArg != null) {
    errors.push({ message: '--short-prompt と --prompt-file は同時に指定できません' });
  }
  if (shortPromptText != null && !/^[^\r\n$`"'\\;|&]{1,200}$/.test(shortPromptText)) {
    errors.push({ message: '--short-prompt は1行・200文字以内で、シェルが解釈する文字（$ ` " \' \\ ; | &）と改行は使用できません。任意の指示はファイルに書き出し、--prompt-file <path> を使用してください' });
  }
  if (!issue) errors.push({ message: '--issue が必要です（ワーカーのアンカー Issue）' });
  if (issue && !/^[1-9][0-9]*$/.test(issue)) errors.push({ message: '--issue は正の整数である必要があります' });
  return { help: false, values, errors };
}

/**
 * ワーカーエントリをworkers.jsonから除去すべき（stale）か判定する。
 *
 * プロセスが生存していれば除去しない。生存していなくても、エージェント設定が解決できる限り
 * 除去しない——全エージェントはセッション再開方式であり、プロセス不在は1ターン完了ごとの
 * 正常な休止状態だからである（tryResumeAndDeliverの判定条件と同一）。
 * 除去するのは agentId が解決できないエントリ（設定破損・削除済みエージェント）だけで、
 * これは resume 経路が二度と成立しないことを意味する。
 *
 * @param {object} entry workers.json のエントリ
 * @param {(agentId: string) => object|null} resolveAgent
 * @param {(entry: object) => boolean} [aliveFn=isWorkerAlive] テスト用の注入口
 * @returns {boolean}
 */
function shouldPruneStaleWorker(entry, resolveAgent, aliveFn) {
  let state;
  try {
    state = aliveFn ? (aliveFn(entry) ? 'alive' : 'dead') : observeWorker(entry);
  } catch (error) {
    throw new Error(`worker process liveness is unknown: ${error.message}`, { cause: error });
  }
  if (state === 'unknown') throw new Error('worker process liveness is unknown');
  if (state === 'alive') return false;
  if (state !== 'dead') throw new Error('worker process liveness returned an invalid state');
  let agentConfig;
  try {
    agentConfig = entry.agentId ? resolveAgent(entry.agentId) : null;
  } catch {
    agentConfig = null;
  }
  if (agentConfig) return false;
  return true;
}

/**
 * roleを含まない旧worker名の workers.json / 通常leaseを整理する。
 * 生存中のworker・leaseはスキップし、worktree・branch・プロセス停止は行わない。
 * @param {string} workspace
 * @param {object} [options]
 */
function cleanupRolelessWorkers(workspace, options = {}) {
  const workersPath = resolve(workspace, '.gh-maestro', 'workers.json');
  const readWorkersFn = options.readWorkersFn || ((target) => {
    const targetPath = resolve(target, '.gh-maestro', 'workers.json');
    let stat;
    try {
      stat = fs.lstatSync(targetPath);
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('workers.json が通常ファイルではありません');
    }
    return readWorkersRaw(target);
  });
  const workers = readWorkersFn(workspace);
  if (workers !== null && (!workers || typeof workers !== 'object' || Array.isArray(workers))) {
    throw new Error('workers.json はオブジェクトである必要があります');
  }
  const workerAliveFn = options.isWorkerAliveFn || isWorkerAlive;
  const rolelessPattern = options.namePattern || DEFAULT_ROLELESS_WORKER_NAME_PATTERN;
  const staleWorkerNames = [];
  const liveWorkerNames = new Set();
  const liveLeaseWorkerNames = new Set();
  let skipped = false;
  if (workers) {
    for (const [name, entry] of Object.entries(workers)) {
      if (name === 'orchestrator' || !isRolelessWorkerName(name, entry, { namePattern: rolelessPattern })) continue;
      let alive;
      try { alive = workerAliveFn(entry); } catch (error) {
        throw new Error(`roleless worker ${name} の生存確認に失敗しました: ${error.message}`);
      }
      if (typeof alive !== 'boolean') throw new Error(`roleless worker ${name} の生存確認がbooleanを返しませんでした`);
      if (alive) {
        skipped = true;
        liveWorkerNames.add(name);
      }
      else staleWorkerNames.push(name);
    }
  }

  const leaseDir = options.leaseDir || resolve(workspace, '.gh-maestro', 'leases');
  const readDirFn = options.readDirFn || ((dir) => fs.readdirSync(dir));
  const leaseLstatFn = options.lstatFn || fs.lstatSync;
  const readFileFn = options.readFileFn || ((filePath) => fs.readFileSync(filePath, 'utf8'));
  const unlinkFn = options.unlinkFn || fs.unlinkSync;
  const staleLeases = [];
  let leaseNames = [];
  try {
    leaseNames = readDirFn(leaseDir);
  } catch (error) {
    if (!(error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) throw error;
  }
  const liveness = options.liveness || processLiveness;
  for (const nameEntry of leaseNames) {
    const name = typeof nameEntry === 'string' ? nameEntry : nameEntry.name;
    if (typeof name !== 'string' || !name.endsWith('.json')) continue;
    const workerName = name.slice(0, -'.json'.length);
    if (!isRolelessWorkerName(workerName, null, { namePattern: rolelessPattern })) continue;
    const leasePath = resolve(leaseDir, name);
    let stat;
    try {
      stat = leaseLstatFn(leasePath);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('leaseが通常ファイルではありません');
    } catch (error) {
      throw new Error(`${leasePath} の確認に失敗しました: ${error.message}`);
    }
    let lease;
    try { lease = JSON.parse(readFileFn(leasePath, 'utf8')); } catch (error) {
      throw new Error(`${leasePath} のJSON読み取りに失敗しました: ${error.message}`);
    }
    if (!lease || typeof lease !== 'object' || Array.isArray(lease)
      || typeof lease.pid !== 'number' || !Number.isInteger(lease.pid) || lease.pid <= 0
      || typeof lease.startTime !== 'string' || lease.startTime === '') {
      throw new Error(`${leasePath} のlease形式が不正です`);
    }
    if (liveWorkerNames.has(workerName)) {
      skipped = true;
      continue;
    }
    let state;
    try { state = liveness.observe(liveness.readRef(lease)); } catch (error) {
      throw new Error(`${leasePath} のlease生存確認に失敗しました: ${error.message}`);
    }
    if (state === 'unknown') throw new Error(`${leasePath} のlease保持者の生死を判定できません`);
    if (state === 'alive') {
      skipped = true;
      liveLeaseWorkerNames.add(workerName);
      continue;
    }
    staleLeases.push({ leasePath, workerName, lease });
  }

  // lease の stale 判定から削除までを同じ per-worker lock の下で再確認する。
  // 先に読んだ stale lease を、別プロセスが再取得した直後に無条件削除すると、
  // 新しい worker の排他を壊すため、ロック後の再読込みと resourceKey/instanceId の一致を
  // 必須にする。
  const removedLeasePaths = [];
  const createWorkerStoreFn = options.createNormalWorkerStoreFn || createNormalWorkerStore;
  const acquireLeaseLockFn = options.acquireLeaseLockFn || acquireLeaseLock;
  const releaseLeaseLockFn = options.releaseLeaseLockFn || releaseLeaseLock;
  for (const { leasePath, workerName, lease } of staleLeases) {
    let store;
    let locked = false;
    try {
      store = createWorkerStoreFn(workspace);
      locked = acquireLeaseLockFn(store, workerName);
      if (!locked) throw new Error('roleless worker leaseのロックを取得できませんでした');
      const current = JSON.parse(readFileFn(leasePath, 'utf8'));
      if (!current || typeof current !== 'object' || Array.isArray(current)
        || JSON.stringify(current) !== JSON.stringify(lease)
        || !liveness.sameRef(liveness.readRef(current), liveness.readRef(lease))) {
        throw new Error('roleless worker leaseが確認後に変更されました');
      }
      const currentState = liveness.observe(liveness.readRef(current));
      if (currentState === 'unknown') throw new Error('roleless worker lease保持者の生死を判定できません');
      if (currentState === 'alive') {
        skipped = true;
        liveLeaseWorkerNames.add(workerName);
        continue;
      }
      try { unlinkFn(leasePath); } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error;
      }
      removedLeasePaths.push(leasePath);
    } catch (error) {
      throw new Error(`${leasePath} のstale lease整理に失敗しました: ${error.message}`);
    } finally {
      if (locked) releaseLeaseLockFn(store, workerName);
    }
  }

  const removableWorkerNames = staleWorkerNames.filter((name) => !liveLeaseWorkerNames.has(name));
  const hasChanges = removableWorkerNames.length > 0 || removedLeasePaths.length > 0;
  if (removableWorkerNames.length > 0) {
    const nextWorkers = { ...workers };
    for (const name of removableWorkerNames) delete nextWorkers[name];
    (options.atomicWriteFn || atomicWriteJson)(workersPath, nextWorkers);
  }
  return {
    status: hasChanges ? 'removed' : skipped ? 'skipped' : 'absent',
    path: workersPath,
    removedWorkers: removableWorkerNames,
    removedLeases: removedLeasePaths,
    reason: skipped && !hasChanges ? '稼働中のroleless workerまたはleaseを保護しました' : undefined,
  };
}

/**
 * orchestrator 用の「Issue ベースライン既読化」（Issue #207）。
 *
 * ワーカーを起動可能にする前に、対象 Issue の既存コメントIDのスナップショットを
 * orchestrator の既読集合（msg-state/orchestrator.json の readByIssue）へ追加する。
 * 重要な境界は「ベースラインが永続化されるまでワーカーを起動しない」こと。ワーカー自身の
 * 計画コメント投稿は起動後なのでスナップショットに含まれず、後続の通常走査で必ず新着になる。
 *
 * 冪等（集合和）なので、クラッシュ復旧時に stale lease（phase='initializing'）が回収されて
 * この関数が再実行されても「再実行＝完了確認」として安全に進められる。
 *
 * @param {string} workspace
 * @param {{ repo: string, issue: string|number, listCommentsFn?: Function, markReadFn?: Function }} params
 * @returns {{ ok: boolean, count?: number, error?: string }}
 */
function establishOrchestratorBaseline(workspace, { repo, issue, listCommentsFn = listComments, markReadFn = readStateLib.markRead }) {
  const pre = readStateLib.readState(workspace, 'orchestrator');
  if (pre.status !== 'ok') {
    return {
      ok: false,
      error: `orchestrator msg-state が ${pre.status} のため、Issue ${issue} のベースライン既読化を実行できません。` +
        `reset-session.js で初期化してください。`,
    };
  }

  const commentsResult = listCommentsFn(repo, issue, { cwd: workspace });
  if (commentsResult.status !== 0) {
    return {
      ok: false,
      error: `ベースライン取得（Issue ${issue} のコメント一覧）に失敗しました: ${commentsResult.stderr || commentsResult.error?.message || '(empty)'}`,
    };
  }

  let comments;
  try {
    comments = parseCommentsResponse(commentsResult.stdout);
  } catch {
    return { ok: false, error: `ベースライン取得のJSONパースに失敗しました (Issue ${issue})` };
  }
  if (comments === null) {
    return { ok: false, error: `ベースライン取得の応答が配列ではありません (Issue ${issue})` };
  }

  const ids = comments
    .map((c) => c.id)
    .filter((x) => typeof x === 'number' && Number.isFinite(x));

  // スナップショットの直近 created_at を取得最適化カーソル（sinceByIssue）として設定する。
  // これにより、ベースライン後はポーラーが全件取得せず、この時刻から差分だけを取得できる
  // （既読判定には使わない。Issue #207）。
  let maxCreated = null;
  for (const c of comments) {
    if (typeof c.created_at === 'string' && (!maxCreated || c.created_at > maxCreated)) {
      maxCreated = c.created_at;
    }
  }

  const markResult = markReadFn(workspace, 'orchestrator', { issue, ids, since: maxCreated });
  if (!markResult.ok) {
    return { ok: false, error: `ベースラインの既読記録に失敗しました: ${markResult.error}` };
  }

  return { ok: true, count: ids.length };
}

/** 起動したワーカーが自分の決定論的 endpoint を確立するまで待つ上限時間（ms）。 */
const WORKER_ENDPOINT_WAIT_MS = 10000;

/**
 * 起動直後のワーカーの endpoint 確立を待ってから lease をワーカー参照へ移す。
 *
 * 子は spawn 後に別プロセスとして endpoint を開くため、確立前に launcher が終了すると
 * launcher とワーカーの両 endpoint が dead になり、起動中の予約が回収されうる。
 * activateLease が endpoint を確認するまで launcher は initializing lease を保持し続ける。
 * 確認できなければ、追跡されないワーカーを残さないよう子のツリーを停止して失敗を返す。
 *
 * @param {object} opt
 * @param {object} opt.store lease store
 * @param {string} opt.workerName
 * @param {{ pid: number, processRef: string }} opt.launched launchAgentHeadless の戻り値
 * @param {number} [opt.waitMs]
 * @param {Function} [opt.activate] テスト用の注入口
 * @param {Function} [opt.kill] テスト用の注入口
 * @returns {{ ok: true } | { ok: false, error: Error, stopError: Error|null }}
 */
function activateLaunchedWorkerLease({
  store, workerName, launched,
  waitMs = WORKER_ENDPOINT_WAIT_MS,
  activate = activateWorkerLease,
  kill = killProcessTree,
}) {
  try {
    activate(store, workerName, launched.processRef, { waitMs });
    return { ok: true };
  } catch (error) {
    let stopError = null;
    try { kill(launched.pid); } catch (e) { stopError = e; }
    return { ok: false, error, stopError };
  }
}

/**
 * worktree作成失敗時に、同名ローカルブランチを削除して作り直してよいか判定する。
 *
 * 残骸とみなして削除してよいのは、ローカルブランチが存在しないか、ベース参照
 * （baseBranch 指定時は refs/remotes/origin/<baseBranch>、未指定時は HEAD）に
 * 含まれないコミットを持たない場合だけとする。git 実行失敗などで判定できない場合は
 * フェイルクローズとして unknown を返し、呼び出し元に削除・再作成を中止させる。
 *
 * @param {{ workspace: string, branchName: string, baseBranch?: string|null, spawnSyncFn?: Function }} params
 * @returns {{ status: 'absent'|'clean'|'has_unmerged_commits'|'unknown', baseRef?: string, aheadCount?: number, reason?: string }}
 */
function inspectLocalBranchForWorktreeRetry({
  workspace,
  branchName,
  baseBranch = null,
  spawnSyncFn = spawnSync,
}) {
  const branchRef = `refs/heads/${branchName}`;
  const refCheck = runGit(
    ['for-each-ref', '--format=%(refname) %(objectname)', '--', branchRef],
    workspace,
    spawnSyncFn,
  );
  if (refCheck.status !== 'ok') {
    return {
      status: 'unknown',
      reason: `ローカルブランチ "${branchName}" の存在確認に失敗しました: ${refCheck.error || refCheck.stderr.trim() || `exit ${refCheck.exitCode}`}`,
    };
  }
  const lines = refCheck.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let branchSha = null;
  for (const line of lines) {
    const sep = line.indexOf(' ');
    if (sep < 0) {
      return {
        status: 'unknown',
        reason: `git for-each-ref の出力形式が不正です: ${JSON.stringify(line)}`,
      };
    }
    if (line.slice(0, sep) === branchRef) {
      branchSha = line.slice(sep + 1).trim();
      break;
    }
  }
  if (branchSha === null) {
    return { status: 'absent' };
  }
  if (!OBJECT_ID_RE.test(branchSha)) {
    return {
      status: 'unknown',
      reason: `ローカルブランチ "${branchName}" のコミットSHAを確認できません: ${JSON.stringify(branchSha)}`,
    };
  }

  const baseRef = baseBranch ? `refs/remotes/origin/${baseBranch}` : 'HEAD';
  const baseCheck = runGit(
    ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`],
    workspace,
    spawnSyncFn,
  );
  if (baseCheck.status !== 'ok') {
    return {
      status: 'unknown',
      baseRef,
      reason: `ベースブランチ (${baseRef}) を解決できません: ${baseCheck.error || baseCheck.stderr.trim() || `exit ${baseCheck.exitCode}`}`,
    };
  }
  const baseSha = baseCheck.stdout.trim();
  if (!OBJECT_ID_RE.test(baseSha)) {
    return {
      status: 'unknown',
      baseRef,
      reason: `ベースブランチ (${baseRef}) のコミットSHAが不正です: ${JSON.stringify(baseSha)}`,
    };
  }

  const revList = runGit(
    ['rev-list', '--count', '--end-of-options', branchRef, `^${baseSha}`],
    workspace,
    spawnSyncFn,
  );
  if (revList.status !== 'ok') {
    return {
      status: 'unknown',
      baseRef,
      reason: `未統合コミット数の確認に失敗しました: ${revList.error || revList.stderr.trim() || `exit ${revList.exitCode}`}`,
    };
  }
  const countText = revList.stdout.trim();
  if (!/^\d+$/.test(countText)) {
    return {
      status: 'unknown',
      baseRef,
      reason: `git rev-list --count が不正な値を返しました: ${JSON.stringify(countText)}`,
    };
  }
  const aheadCount = Number(countText);
  if (!Number.isSafeInteger(aheadCount)) {
    return {
      status: 'unknown',
      baseRef,
      reason: `git rev-list --count の値が安全整数範囲外です: ${JSON.stringify(countText)}`,
    };
  }
  if (aheadCount === 0) {
    return { status: 'clean', baseRef, aheadCount: 0 };
  }
  return { status: 'has_unmerged_commits', baseRef, aheadCount };
}

function ensureMonitorRunning(targetWorkspace, opts = {}) {
  const resolvedOpts = typeof opts === 'function' ? { isResidentLeaseLiveFn: opts } : opts;
  const env = resolvedOpts.env || process.env;
  const isResidentLeaseLiveFn = resolvedOpts.isResidentLeaseLiveFn || workerLease.isResidentLeaseLive;
  const readResidentLeaseFn = resolvedOpts.readResidentLeaseFn
    || ((ws, role) => workerLease.createResidentLeaseStore(ws).read(workerLease.roleLeaseKey(role)));
  const readActiveMonitorFn = resolvedOpts.readActiveMonitorFn || readActiveMonitor;
  const readActivationSignalFn = resolvedOpts.readActivationSignalFn || readActivationSignal;
  const runtimeRoot = resolvedOpts.runtimeRoot;

  const failGuard = (message) => {
    const error = new Error(message);
    error.code = 'MONITOR_NOT_RUNNING';
    throw error;
  };

  const activeMonitor = readActiveMonitorFn(activeMonitorPath(targetWorkspace, runtimeRoot));
  if (!activeMonitor) {
    failGuard('orchestrator の稼働中監視記録が見つかりません。/resume または Claude Code を再起動して監視を復旧してください');
  }

  const live = isResidentLeaseLiveFn({
    workspace: targetWorkspace,
    role: workerLease.MSGPOLL_ORCHESTRATOR_ROLE,
  });
  if (!live) {
    failGuard(
      'orchestrator の監視（msg-poll --plugin-monitor）が稼働していないためワーカーを起動できません。'
      + '/resume または Claude Code を再起動して監視を復旧してください',
    );
  }

  const leaseEntry = readResidentLeaseFn(targetWorkspace, workerLease.MSGPOLL_ORCHESTRATOR_ROLE);
  if (!leaseEntry || leaseEntry.instanceId !== activeMonitor.instanceId) {
    failGuard('稼働中監視記録と resident lease の instanceId が一致しません');
  }

  const callerPane = env.WEZTERM_PANE || null;
  if (callerPane && activeMonitor.paneId && callerPane !== activeMonitor.paneId) {
    failGuard('稼働中監視記録のペインが現在のペインと一致しません');
  }

  const signal = readActivationSignalFn(activationSignalPath(targetWorkspace, runtimeRoot));
  if (signal && (signal.state !== 'active' || activeMonitor.activatedNonce !== signal.nonce)) {
    failGuard('orchestrator の監視が現在の会話状態と一致していません（待機中または切替済み）');
  }
}

module.exports = {
  shouldPruneStaleWorker,
  cleanupRolelessWorkers,
  isRolelessWorkerName,
  establishOrchestratorBaseline,
  parseWorkerArgs,
  ensureStatusPaneForWorkspace,
  activateLaunchedWorkerLease,
  inspectLocalBranchForWorktreeRetry,
  ensureMonitorRunning,
  WORKER_ENDPOINT_WAIT_MS,
  _setEnsureStatusPane: (fn) => { _ensureStatusPane = fn || defaultEnsureStatusPane; },
  _setRecordCycleEvent: (fn) => { _recordCycleEvent = fn || recordCycleEvent; },
};

if (require.main === module) {

const argv = process.argv.slice(2);
const parsedArgs = parseWorkerArgs(argv);
if (parsedArgs.help) {
  console.log(USAGE);
  process.exit(0);
}
if (parsedArgs.errors.length > 0) {
  for (const e of parsedArgs.errors) console.error(`spawn-worker: ${e.message}`);
  console.error(USAGE);
  process.exit(1);
}
const { values } = parsedArgs;

const skill       = values['--skill'];
const shortPromptText = values['--short-prompt'];
const promptFileArg   = values['--prompt-file'];
const issue       = values['--issue'];
const description = values['--description'];
const repo        = values['--repo'];
const workspaceArg = values['--workspace'];
const workspace   = resolveWorkspace(workspaceArg);
const baseBranch  = values['--base-branch'];
const explicitAgentId = values['--agent'];
const executionId = values['--execution-id'] || null;
const sessionId   = values['--session-id'];

// --- バリデーション ---
const resetCmd = `node "${resolve(__dirname, 'reset-session.js')}" --workspace "${workspace || workspaceArg || '<workspace>'}"`;
let fail = (msg) => {
  console.error(`spawn-worker: ${msg}`);
  console.error(`  → セッション状態が壊れている可能性があります。次のコマンドでリセットしてください:`);
  console.error(`    ${resetCmd}`);
  process.exit(1);
};
if (!workspace) fail('ワークスペースを解決できません。--workspace を指定するか、GH_MAESTRO_WORKSPACE または .gh-maestro/ のあるディレクトリで実行してください');

let orchestratorGuidance = '';
try {
  orchestratorGuidance = prepareScriptGuidance({
    workspace,
    scriptName: 'spawn-worker.js',
    signal: values['--guidance-signal'],
    env: process.env,
  });
} catch (error) {
  console.error(`spawn-worker: ${error.message}`);
  process.exit(1);
}
if (orchestratorGuidance) console.log(orchestratorGuidance);

// --- セッション同一性検証（Issue #444） ---
// スキル未ロードのセッションからの直接実行や古いセッションIDの使い回しを防ぐため、
// 外部コマンド実行（checkAgentExists）や lease 獲得、worktree 作成などの一切の副作用の前に
// msg-state/orchestrator.json の sessionId と厳密照合する。
const orchestratorState = readStateLib.readState(workspace, 'orchestrator');
const validSession = orchestratorState.status === 'ok' &&
  Boolean(orchestratorState.state.sessionId) &&
  orchestratorState.state.sessionId === sessionId;
if (!validSession) {
  console.error('spawn-worker: セッションIDが無効または一致しません。');
  console.error('  → /gh-maestro を実行してセッションを開始し直してください。');
  process.exit(1);
}
if (shortPromptText != null && promptFileArg != null) fail('--short-prompt と --prompt-file は同時に指定できません');
let prompt;
try {
  prompt = resolveTextInput({ inlineValue: shortPromptText ?? null, filePath: promptFileArg ? toWinPath(promptFileArg) : null });
} catch (e) {
  fail(`--prompt-file の読み込みに失敗しました: ${e.message}`);
}
if (skill === 'gh-maestro-base' && !promptFileArg) fail('gh-maestro-base を使う場合は --prompt-file が必要です。任意の役割指示をファイルに書き出して指定してください');
if (!issue) fail('--issue が必要です（ワーカーのアンカー Issue）');
if (!/^[1-9][0-9]*$/.test(issue)) fail('--issue は正の整数である必要があります');

// --- エージェントID決定（--agent フラグ > skillAgentMap > フォールバック 'agy'） ---
const skillMap = resolveSkillAgentMap({ workspace });
const agentId = explicitAgentId ?? skillMap[skill] ?? 'agy';

// --- エージェント設定を解決（config.json > agent-defaults.json） ---
const homedir = process.env.HOME || process.env.USERPROFILE || '';
let agentConfig = resolveAgentConfig(agentId, { workspace, homedir });
if (!agentConfig) {
  if (explicitAgentId) {
    fail(`エージェント "${agentId}" が設定に見つかりません。~/.gh-maestro/config.json または <workspace>/.gh-maestro/config.json で定義されているか確認してください。`);
  }
  // フォールバック 'agy' も見つからないのは設定破損
  fail(`エージェント "${agentId}" の設定を解決できません。agent-defaults.json が破損していないか確認してください。`);
}

const usesPlanModel = skill === 'gh-maestro-coder' || skill === 'gh-maestro-senior-coder';
const launchAgentConfig = usesPlanModel
  ? selectAgentConfigForModelPhase(agentConfig, 'planning')
  : agentConfig;
const launchArgsField = usesPlanModel
  ? '計画用引数（extraArgs / planExtraArgs を extends ごとに解決）'
  : 'extraArgs';

// --- 非対話化トークン検証（フェイルクローズ、Issue #163） ---
// 設定解決がレイヤーごとに組み立てた実使用引数を検証する。非対話化に必須のトークン
// （claude系: --print、reasonix: run、codex系: exec 等）が欠落している場合、headless 起動は
// 対話モードでハングし誰にも気づけない。欠落検出は worktree 作成・プロセス起動より前に
// 行い、副作用を残さずに起動を拒否する（fail-closed-safety-guards: 検出できた異常は放置しない）。
// 検証自体が例外を投げることはなく、nonInteractiveTokens 未宣言のエージェント（agy 等）は
// 常に valid を返すため、正当なカスタマイズまで止めることはない。
// 通常ワーカー起動は役割・phaseごとに選んだ引数列を使う（Review Manager 系は extraArgs と経路固有の
// execArgs を合成し、run-review-manager.js / run-review-jobs.js 側で検証する）。
const tokenCheck = validateNonInteractiveTokens(agentConfig, launchAgentConfig.extraArgs);
if (!tokenCheck.valid) {
  fail(
    `エージェント "${agentId}" の ${launchArgsField} が非対話化トークン（${tokenCheck.missing.join(', ')}）を保持していません。` +
    `トークン欠落のまま起動すると headless 実行で対話モードに入りハングします。` +
    `~/.gh-maestro/config.json の agents["${agentId}"].${launchArgsField} を確認してください。`,
  );
}

// --- エージェントがログインシェルで解決可能か確認 ---
// 実起動と同じ解決方法（ログインシェル経由）で存在確認を行う。
// PATH 実行ファイル・pwsh 関数・シェルエイリアスのいずれでも一貫して判定する。
if (!checkAgentExists(agentConfig.command)) {
  fail(`エージェント "${agentId}" のコマンド "${agentConfig.command}" が見つかりません。CLIがインストールされているか、pwsh関数/シェルエイリアスが定義されているか確認してください。`);
}

// --- send-text-after-launch は headless では実現できない（フェイルクローズ） ---
// この方式は起動argvにプロンプトを渡せないエージェント向けの後方互換経路で、画面への
// 入力注入を前提としている。黙ってプロンプト無しで起動するとワーカーが指示を受け取れない
// まま走り出すため拒否する。worktree作成・プロンプト書き出しより前に落として副作用を残さない。
if (agentConfig.promptDelivery === 'send-text-after-launch') {
  fail(
    `エージェント "${agentConfig.id}" の promptDelivery が "send-text-after-launch" ですが、` +
    `この方式は画面への入力注入を前提としており headless 実行では使えません。` +
    `agent-defaults.json / config.json で flag・positional・system-prompt-file のいずれかに変更してください。`
  );
}

// --- agy系ワーカーのSKILL.md絶対パスを解決する（決定論的な発動、Issue #344対策） ---
// agy（Antigravity CLI）のネイティブなスキル発見は決定論的でなく（Progressive Disclosure、
// 自己判断でActivationするかを決める方式）、自然言語の「スキルを発動してください」だけの
// 指示では稀に自分の役割を認識できず誤動作する（gh-maestro-assistantで実障害を確認済み。
// scripts/spawn-assistant.js の同名コメント参照）。agy以外のランタイム（claude/codex/reasonix）
// はこの問題を持たないため対象外とし、プロンプト文言も一切変更しない。
let agySkillPath = null;
if (agentConfig.runtime === 'agy') {
  agySkillPath = resolveSkillMdPath(agentConfig.id, agentConfig.command, skill);
  if (!agySkillPath || !existsSync(agySkillPath)) {
    fail(`${skill} の SKILL.md を解決できません（${agySkillPath || '未解決'}）。node scripts/install.js を実行してagyのスキルをインストールしてください。`);
  }
}

// --- [レガシーガード] pwsh -Command 経由エージェントの空白パスガード ---
// 新しい agent-exec.js は -EncodedCommand（Windows）/ exec "$@"（Unix）を使用するため
// 引数内の空白は安全に扱える。ただし、選択された起動引数に -Command を含む旧来のカスタム設定が
// config.json に残っている場合のためにこのガードを残す（新構成では発動しない想定）。
if (launchAgentConfig.extraArgs?.includes('-Command') && /\s/.test(workspace)) {
  console.error(`spawn-worker: ワークスペースのパスに空白が含まれています: "${workspace}"`);
  console.error(`  エージェント "${agentId}" は pwsh -Command 経由で起動するため、空白を含むパスは`);
  console.error(`  PowerShell の再パースで引数が分割され、起動が壊れます。`);
  console.error(`  → 空白を含まないパスにワークスペースを移すか、argv をそのまま渡すエージェント（claude / agy 等）を使ってください。`);
  process.exit(1);
}

// --- 起動仕様をfactoryから確定（Phase 3: 共通パイプライン） ---
// workerName・worktreeキー・ブランチ名・ログキーの一貫性を保証するため、
// scripts/shared/worker-factory.js の buildNormalWorkerLaunchSpec に一元化する。
// これにより「識別子がファイルごとに別々に手書きされる」不具合パターンを防ぐ。
const workersJson  = resolve(workspace, '.gh-maestro', 'workers.json');
let spec;
try {
  spec = buildNormalWorkerLaunchSpec({ skill, issue, description, repo, workspace });
} catch (e) {
  fail(`起動仕様の生成に失敗しました: ${e.message}`);
}
const workerName   = spec.workerName;
const worktreeDir  = spec.worktreeDir;
const logPath      = spec.logPath;

try {
  ensureMonitorRunning(workspace);
} catch (e) {
  if (e && e.code) console.error(`spawn-worker: [${e.code}] ${e.message}`);
  fail(e.message);
}

// 同名のクローズ済みPRが残るブランチは再提出先にならないため、リース取得や
// worktree作成などの副作用より前に起動を止める。照会不能も安全側へ倒す。
const closedPr = checkClosedPr({ repo, branch: workerName, cwd: workspace });
if (closedPr.blocked) {
  const detail = closedPr.number
    ? `ブランチ "${workerName}" にはクローズ済みPR #${closedPr.number} があります。`
    : `ブランチ "${workerName}" のPR状態を確認できませんでした。`;
  fail(`${detail} ${closedPr.reason || ''}`.trim());
}

// --- 移行安全策: 旧形式（issue-<issue>-<description>、role無し）のワーカー重複チェック ---
// Phase 3 で workerName 形式が issue-<issue>-<role>-<description> に変わった。
// 更新前に旧形式で起動され生存中のワーカーは、新しい lease キーと照合されないため
// 重複起動を許してしまう。旧形式の lease と workers.json も確認して防ぐ。
// このチェックは旧形式が不要になった時点で削除できる（移行期間限定）。
{
  const oldKey = `issue-${issue}-${description}`;
  if (oldKey !== workerName) {
    // 旧形式 lease チェック（Phase 2 以降のワーカーは全員 lease を持つ）
    const leaseStoreForCheck = createNormalWorkerStore(workspace);
    const oldLease = leaseStoreForCheck.read(oldKey);
    if (oldLease && isLeaseLive(oldLease)) {
      fail(
        `旧形式（role無し）のワーカー "${oldKey}" が既に稼働中です（pid ${oldLease.pid}）。` +
        `このワーカーを停止してから再試行してください。` +
        `識別子形式が issue-<issue>-<role>-<description> へ変更されたための移行措置です。`
      );
    }
    // 旧形式 workers.json チェック（Phase 2 以前の lease 非保持ワーカー向け）
    let previousWorkers;
    try {
      previousWorkers = readWorkersRaw(workspace);
    } catch (error) {
      fail(`workers.json の読み取り・検証に失敗しました: ${error.message}`);
    }
    const oldEntry = previousWorkers ? previousWorkers[oldKey] : undefined;
    if (oldEntry !== undefined) {
      const state = observeWorker(oldEntry);
      if (state === 'unknown') {
        fail(`旧形式（role無し）のワーカー "${oldKey}" の生死を確認できないため起動を拒否しました。`);
      }
      if (state === 'alive') {
        const normalizedOldEntry = normalizeWorkerEntry(oldEntry);
        fail(
          `旧形式（role無し）のワーカー "${oldKey}" が workers.json に登録され生存中です（pid ${normalizedOldEntry.pid}）。` +
          `このワーカーを停止してから再試行してください。`
        );
      }
    }
  }
}

// --- リース獲得（重複起動防止。Phase 2: 通常ワーカーのみ） ---
// lease獲得はworktreeの除去・再作成より先に行う。
// live lease（生存中のワーカー）があれば起動を明示的に拒否する。
// stale leaseの場合だけ回収して起動を継続する。
// workers.json（resume台帳）とは責務を分離。
const leaseStore = createNormalWorkerStore(workspace);
let leaseAcquired = false;
const launcherRef = processLiveness.captureSelf({
  workspace,
  kind: 'worker-launcher',
  name: workerName,
});
try {
  const leaseResult = acquireWorkerLease(leaseStore, workerName, {
    processRef: launcherRef,
    workerName,
  });
  leaseAcquired = true;
  if (leaseResult.staleReclaimed) {
    console.warn(`spawn-worker: stale lease を回収しました: "${workerName}"`);
  }
} catch (e) {
  fail(`起動を拒否しました: ${e.message}`);
}

// 以降の fail 呼び出しではリースも解放する
const _originalFail = fail;
fail = (msg) => {
  if (leaseAcquired) {
    try { releaseWorkerLease(leaseStore, workerName, launcherRef); } catch {}
  }
  _originalFail(msg);
};

// --- orchestrator 用 Issue ベースライン既読化（Issue #207） ---
// ワーカーを起動可能にする前に、対象 Issue の既存コメントIDを orchestrator の既読集合へ
// 追加する（明示スナップショット）。重要な境界は「ベースラインが永続化されるまでワーカーを
// 起動しない」こと。ワーカー自身の計画コメント投稿は起動後なのでスナップショットに含まれず、
// 後続の通常走査で必ず新着として通知される。
// クラッシュ復旧時は stale lease（phase='initializing'）が回収され、この再実行（集合和のため
// 冪等）が「ベースライン完了の確認」を兼ねる。
const baselineResult = establishOrchestratorBaseline(workspace, { repo, issue });

if (!baselineResult.ok) {
  // worktree 作成より前のためロールバック不要。リースは fail 内で解放される。
  fail(`orchestrator 用ベースライン既読化に失敗しました: ${baselineResult.error}`);
}
console.warn(`spawn-worker: Issue ${issue} の既存コメント ${baselineResult.count} 件を orchestrator 既読として記録しました`);

// --- workers.json を読み込み（不在のみ空として扱い、破損時は起動を止める） ---
let workers;
try {
  workers = readWorkersRaw(workspace) || {};
} catch (e) {
  fail(`workers.json の読み取り・検証に失敗しました: ${e.message}`);
}
if (!workers.orchestrator) {
  // orchestrator エントリ自体はワーカー走査時に一律スキップされる予約キー。
  // WezTerm脱却によりペインIDを持たなくなったため、存在だけを保持する。
  workers.orchestrator = { agentId: null };
}

// --- 生存確認: 死んだワーカーのエントリをworkers.jsonから除去 ---
{
  let dirty = false;
  for (const [k, v] of Object.entries(workers)) {
    if (k === 'orchestrator') continue;
    const entry = normalizeWorkerEntry(v);
    if (!shouldPruneStaleWorker(v, (id) => resolveAgentConfig(id, { workspace, homedir }))) continue;

    console.warn(`spawn-worker: stale worker "${k}" (pid ${entry.pid ?? '-'}) を workers.json から除去します`);
    delete workers[k];
    dirty = true;
  }
  // 並行書き込み競合（複数プロセスが同時に workers.json を更新）でも、破損JSONを
  // 作らないようアトミック書き込み（staging→rename）に統一する（Issue #248 項目11）。
  if (dirty) atomicWriteJson(workersJson, workers);
}

// --- baseBranch をリモートと同期（worktreeが常に最新ベースから分岐するよう保証） ---
// spawnSync の引数配列でシェル注入を回避する
if (baseBranch) {
  try {
    // -- でブランチ名が - 始まりでもオプション扱いされないようにする（引数注入対策）
    const fetchR = spawnSync('git', ['fetch', 'origin', '--', baseBranch], { cwd: workspace, stdio: 'pipe' });
    if (fetchR.status !== 0) {
      throw new Error(`git fetch origin ${baseBranch} 失敗: ${(fetchR.stderr || '').toString().trim()}`);
    }
    let cur = '';
    try {
      cur = getCurrentBranch(workspace);
    } catch (_) {}
    if (cur === baseBranch) {
      try {
        const mergeR = spawnSync('git', ['merge', '--ff-only', '--', `origin/${baseBranch}`], { cwd: workspace, stdio: 'pipe' });
        if (mergeR.status !== 0) throw new Error(`merge failed: ${(mergeR.stderr || '').toString().trim()}`);
      } catch (_) { console.warn(`spawn-worker: ローカル ${baseBranch} のff-only更新失敗 — worktreeはorigin/${baseBranch}から分岐します`); }
    }
  } catch (e) {
    console.warn(`spawn-worker: git fetch origin ${baseBranch} 失敗（続行します）: ${e.message.split('\n')[0]}`);
  }
}

// --- worktree を作成（staleな残骸があれば先に除去してリトライ） ---
mkdirSync(resolve(workspace, '.gh-maestro', 'worktrees'), { recursive: true });
try {
  worktreeAdd(worktreeDir, workerName, baseBranch || null, workspace);
} catch (e) {
  // 同名ローカルブランチにベースブランチ未含のコミットがあるか判定できない場合は、
  // 作業場所・ブランチを削除せずリトライもせずに中止する（Issue #811、フェイルクローズ）。
  const branchCheck = inspectLocalBranchForWorktreeRetry({
    workspace,
    branchName: workerName,
    baseBranch: baseBranch || null,
  });
  if (branchCheck.status === 'has_unmerged_commits') {
    const baseLabel = baseBranch ? `ベースブランチ "${baseBranch}" (${branchCheck.baseRef})` : 'ベース (HEAD)';
    fail(
      `ローカルブランチ "${workerName}" には ${baseLabel} に含まれないコミットが ${branchCheck.aheadCount} 件あるため、ブランチを削除せず起動を中止しました`,
    );
  }
  if (branchCheck.status !== 'clean' && branchCheck.status !== 'absent') {
    fail(
      `ローカルブランチ "${workerName}" にベースブランチへ含まれないコミットがあるか判定できないため、ブランチを削除せず起動を中止しました: ${branchCheck.reason || branchCheck.status}`,
    );
  }
  console.warn(`spawn-worker: worktree作成失敗: ${e.message.split('\n')[0]} — 残骸を除去してリトライします`);
  // 残骸除去。リンクを外せたと確認できるまで、一切削除しない（Issue #737: 残ったjunctionは
  // git worktree remove / rmSync がリンク先（本体の node_modules）まで消す）。
  // リンク検証の失敗は共有関数が throw する。その場合は prune・rmSync へ進まず中止する（Issue #737）。
  try {
    removeWorktreeWithLinkGuard(worktreeDir, workspace, {
      fallback: 'always',
      order: 'pruneFirst',
      forceRemove: 'rmSync',
      log: (m) => console.warn(`  ${m}`),
    });
  } catch (e2) {
    fail(`前回の作業場所からリンクを外せないため、削除せずに起動を中止しました: ${e2.message.split('\n')[0]}`);
  }
  if (branchCheck.status === 'clean') {
    try {
      const delR = spawnSync('git', ['branch', '-D', '--', workerName], { cwd: workspace, stdio: 'pipe' });
      if (delR.status !== 0) throw new Error(`git branch -D 失敗: ${(delR.stderr || '').toString().trim()}`);
    } catch (e2) { console.warn(`  git branch -D: ${e2.message.split('\n')[0]}`); }
  }
  // リトライ
  try {
    worktreeAdd(worktreeDir, workerName, baseBranch || null, workspace);
  } catch (e2) {
    fail(`git worktree の作成に失敗しました（残骸除去後もリトライ失敗）: ${e2.message.split('\n')[0]}`);
  }
}

// --- worktree のロールバック関数（以降の処理が失敗したときに使う） ---
const rollbackWorktree = () => {
  console.warn('spawn-worker: worktreeをロールバックします...');
  // junction除去。外せたと確認できなければ、作業場所もブランチも消さずに戻る（Issue #737）。
  // リンク検証の失敗は共有関数が throw し、作業場所もブランチも消さずに戻る（Issue #737）。
  try {
    removeWorktreeWithLinkGuard(worktreeDir, workspace, {
      fallback: 'onGitFailure',
      order: 'pruneFirst',
      forceRemove: 'rmSync',
      log: (m) => console.warn(`  rollback: ${m}`),
    });
  } catch (e) {
    console.warn(`  rollback: リンクを外せないため作業場所を削除しません: ${e.message.split('\n')[0]}`);
    return;
  }
  try {
    const delR = spawnSync('git', ['branch', '-d', '--', workerName], { cwd: workspace, stdio: 'pipe' });
    if (delR.status !== 0) throw new Error(`git branch -d 失敗: ${(delR.stderr || '').toString().trim()}`);
  } catch (e) { console.warn(`  rollback: git branch -d 失敗: ${e.message.split('\n')[0]}`); }
};

// --- node_modules junctionを作成（最大3階層） ---
let nmResult;
try {
  nmResult = linkNodeModules(worktreeDir, workspace);
} catch (e) {
  console.error(`spawn-worker: junction作成処理で予期しない例外が発生しました: ${e.message}`);
  rollbackWorktree();
  fail(`node_modules の junction 作成に失敗したため、ワーカーの起動を中止しました: ${e.message}`);
}
for (const p of nmResult.linked)   console.warn(`spawn-worker: junction作成: ${p}`);
if (nmResult.missing.length > 0) {
  for (const p of nmResult.missing) console.error(`spawn-worker: junction作成失敗: ${p}`);
  rollbackWorktree();
  fail(`node_modules の junction 作成に失敗したため、ワーカーの起動を中止しました (${nmResult.missing.join(', ')})`);
}

// --- 初期プロンプトをファイルに書き出す ---
// WindowsのspawnSyncは改行を含むargvを正しく渡せないため、argvではなく
// --append-system-prompt-file でファイル経由で渡す（claude/claude-ds向け）。
// agyは -i フラグでargv経由（agyが stdin からの読み取りをサポートしていないため）。
const toUnix = (p) => p.replace(/\\/g, '/');
const contextLines = [
  `WORKER_NAME=${workerName}`,
  `WORKER_ROLE=${skill}`,
  `REPO=${repo}`,
  `WORKSPACE=${toUnix(workspace)}`,
  `WORKTREE=${toUnix(worktreeDir)}`,
];
if (executionId) contextLines.push(`EXECUTION_ID=${executionId}`);
contextLines.push(`ISSUE=${issue}`);
if (baseBranch) contextLines.push(`BASE_BRANCH=${baseBranch}`);
const initialPrompt = `${prompt ? `${prompt}\n\n` : ''}以下の変数が与えられています：\n${contextLines.join('\n')}`;

const promptDir = resolve(worktreeDir, '.gh-maestro');
mkdirSync(promptDir, { recursive: true });
const promptFile = resolve(promptDir, 'prompt.md');
writeFileSync(promptFile, initialPrompt, 'utf8');
console.warn(`spawn-worker: プロンプトを ${promptFile} に書き出しました`);

// スキル本文の受け渡しは、全エージェント共通でinstall.js（skill_files_install_destination_directory）
// による事前インストール済みコピーをエージェント自身のネイティブなスキル発見機構に読ませる方式に統一する。
// reasonixもこの一覧に含まれ（skills/agents.yaml参照）、ワーカー起動のたびにworktreeへ
// スキル文書を書き出す専用処理は持たない（過去、reasonixだけAGENTS.mdへ手動合成しており
// --prompt-file/--short-promptの内容が届かないバグの温床だった）。

// shortPromptはargv上の1行文字列として渡るため改行を含めない（spawn-assistant.jsの
// buildShortPromptと同じ制約）。
const skillPathShortNotice = agySkillPath
  ? `他の判断より先に、まず次のファイルを読んでください: ${toUnix(agySkillPath)}（あなたの役割定義。${skill}）。読了後、`
  : '';
const shortPrompt = `${skillPathShortNotice}orchestratorです。${skill}スキルを発動し、指示に従って作業を開始してください。詳細は ${toUnix(promptFile)} を参照してください。`;

// --- プロンプト配送メカニズム ---
// エージェントごとの起動argv組み立ては、agent-defaults.json の promptDelivery（宣言的データ）で選び、
// 実装（この4パターン）だけを spawn-worker.js に集約する。エージェント追加時に触るのは
// agent-defaults.json 側のデータだけで済み、ここに新しい if 分岐を足す必要は無いのが望ましい状態。
// docs/agent-launch-mechanism-plan.md 参照。
let agentCmdArgs;
try {
  agentCmdArgs = buildAgentCommandArgs(launchAgentConfig, {
    promptFile,
    shortPrompt,
    systemPromptText: `orchestratorです。${skill}スキルを発動し、指示に従って作業を開始してください。`,
  });
} catch (e) {
  fail(`エージェント "${agentConfig.id}" の起動引数を組み立てられません: ${e.message}`);
}

// --- 計画中の記録（coder / senior-coder のみ） ---
// 再開時のモデル選択は scripts/shared/model-phase.js の記録だけで決まる。記録が無いまま
// 起動すると、旧形式のワーカーとして実装用の引数で再開されてしまうため、起動より前に書き、
// 書けなければ起動しない。同じ workerName の前回の記録が残っていても新しい会話なので上書きする。
if (usesPlanModel) {
  try {
    writeModelPhase(workspace, workerName, 'planning');
  } catch (e) {
    rollbackWorktree();
    fail(`計画中の記録を書き込めません: ${modelPhasePath(workspace, workerName)}: ${e.message}`);
  }
}

// --- headless 起動（画面を使わず、標準出力は専用ログファイルへ直接リダイレクト） ---
// 全エージェントをログインシェル経由にラップする（scripts/shared/headless-launch.js に集約）。
// これにより PATH 実行ファイル・pwsh 関数・エイリアスのすべてが起動可能になる。
// argv の完全性は各プラットフォームのエンコード方式で保証される（agent-exec.js 参照）。
//
let launched;
let execution;
try {
  if (executionId) {
    execution = startExecution(workspace, { executionId, issue, workerName, skill });
    if (execution.status === 'completed') {
      fail(`実行 "${executionId}" は既に完了しています（${execution.commentUrl}）。同じ成果物は再投稿しません`);
    }
  }
  launched = launchAgentHeadless({
    argv: agentCmdArgs,
    cwd: worktreeDir,
    logPath,
    // ワーカー識別・ベースブランチを「環境の事実」として渡す（scripts/shared/worker-env.js）。
    // msg-send.js は GH_MAESTRO_WORKER を見て自分がワーカーだと判定し、送信元を自動確定して
    // orchestrator 専用の宛先指定機構（--skill）を拒否する（成りすまし・誤配送の防止）。
    // GH_MAESTRO_BASE_BRANCH は PR作成時（gh-create-pr.js）のベースブランチ解決に使う
    // （Issue #269）。resume配送（worker-delivery.js）も workers.json の baseBranch から
    // 同じ値を注入するため、初回とresumeで env が一致する。
    env: buildWorkerEnv({ workerName, workspace, baseBranch }),
    // 全ワーカーに終了フックを付ける。非ゼロ終了（起動失敗・クラッシュ）を orchestrator へ通知し、
    // サイレント失敗（orchestratorが人間に言われるまで気づけない）を潰す。executionId が無い
    // ワーカーは空文字を渡す（execution記録はスキップされ、異常終了通知だけが働く）。
    onExit: {
      command: process.execPath,
      args: [resolve(__dirname, 'worker-exit-hook.js'), workspace, executionId ?? ''],
    },
  });
} catch (e) {
  if (executionId) {
    try { markLaunchFailure(workspace, executionId, e.message); } catch (_) {}
  }
  rollbackWorktree();
  fail(e.message);
}

// --- ワーカーの endpoint 確立を待ってリースをアクティベート ---
// 予約リース（launcher 参照）は、ワーカーが自分の endpoint を確立したことを確認してから
// ワーカー参照へ移す。確認前に launcher が終了すると予約が回収されうるため。
// 確認できなければ子を停止し、worktree をロールバックして起動失敗とする。
{
  const activation = activateLaunchedWorkerLease({ store: leaseStore, workerName, launched });
  if (!activation.ok) {
    const reason = `ワーカー（pid ${launched.pid}）の起動を確認できません: ${activation.error.message}`
      + (activation.stopError
        ? `。子プロセスの停止にも失敗しました（${activation.stopError.message}）。pid ${launched.pid} が残っている可能性があります`
        : '。子プロセスを停止しました');
    if (executionId) {
      try { markLaunchFailure(workspace, executionId, reason); } catch (_) {}
    }
    rollbackWorktree();
    fail(reason);
  }
}

// --- workers.json にワーカーを登録（失敗時はプロセスもロールバック） ---
try {
  const workerEntry = processLiveness.writeRef({
    startTime: new Date().toISOString(),
    logPath: launched.logPath,
    agentId: agentConfig.id,
    issue,
    skill,
    // resume配送（worker-delivery.js）が GH_MAESTRO_BASE_BRANCH として再注入できるよう、
    // ベースブランチをワーカーレコードに永続化する（Issue #269）。
    baseBranch,
  }, launched.processRef);
  workers[workerName] = normalizeWorkerEntry(workerEntry);
  atomicWriteJson(workersJson, workers);
  try {
    _recordCycleEvent(workspace, issue, 'worker-started', {
      workerName,
      role: spec.role,
      skill,
      agentId: agentConfig.id,
      pid: launched.pid,
      startTime: workerEntry.startTime,
    });
  } catch { /* best-effort; the launched worker remains authoritative */ }
  console.warn(`spawn-worker: worker "${workerName}" を pid ${launched.pid} として workers.json に登録しました`);
  console.warn(`spawn-worker: 実行ログ: ${launched.logPath}`);
} catch (e) {
  // 登録できなかったワーカーは誰からも追跡・終了できなくなるため、プロセスごと落とす。
  // 中継シム配下にログインシェルとエージェント本体がぶら下がるのでツリー全体を対象にする。
  try { killProcessTree(launched.pid); } catch (_) {}
  rollbackWorktree();
  fail(`workers.json への書き込みに失敗しました: ${e.message}`);
}

// --- 監視ペインの自動存在保証（best-effort） ---
// ワーカー起動時に必ず試みる。WezTermが利用できなくても、保証結果でワーカー起動を
// 分岐・失敗させない（ensure-status-pane.js 参照）。
ensureStatusPaneForWorkspace(workspace, issue);

// --- ワーカー名を出力（orchestratorが受け取る） ---
console.log(workerName);

} // require.main === module
