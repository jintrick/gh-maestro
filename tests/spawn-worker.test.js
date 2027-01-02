'use strict';

const { installLivenessTestAdapter } = require('./helpers/process-liveness-test-double');
installLivenessTestAdapter();

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');

const TEST_PROCESS_START_TIME = '2026-07-25T00:00:00.000Z';
const workerLiveness = require('../scripts/shared/worker-liveness');
const { createLiveness } = require('../scripts/shared/process-liveness');
const SCRIPT = path.join(__dirname, '..', 'scripts', 'spawn-worker.js');
const {
  shouldPruneStaleWorker,
  cleanupRolelessWorkers,
  isRolelessWorkerName,
  establishOrchestratorBaseline,
  parseWorkerArgs,
  ensureStatusPaneForWorkspace,
  inspectLocalBranchForWorktreeRetry,
  ensureMonitorRunning,
  _setEnsureStatusPane,
} = require(SCRIPT);
const readStateLib = require('../scripts/shared/read-state');
const { createTempDirScope } = require('../scripts/shared/temp-directory');
const { isRolelessWorkerName: sharedIsRolelessWorkerName } = require('../scripts/shared/roleless-worker');
const { createFakeGh } = require('./helpers/fake-gh');
const { readModelPhase, modelPhasePath } = require('../scripts/shared/model-phase');
const fs = require('fs');
const os = require('os');

const tempDirScope = createTempDirScope();
test.after(() => tempDirScope.cleanup());

const TEST_WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-test-ws-'));
const TEST_SESSION_ID = 'test-valid-session-uuid';
readStateLib.initializeState(TEST_WORKSPACE, 'orchestrator', { sessionId: TEST_SESSION_ID });

// 実CLIのargv境界は維持しつつ、各子プロセスのモジュール初期化で発生する
// WindowsのWMI照会だけを固定値へ差し替える。PID再利用を含む実照合は
// tests/process-lifecycle.test.js の専用ケースで実行する。
const FAST_CLI_PRELOAD = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-spawn-cli-preload-'));
  const file = path.join(dir, 'preload.js');
  const childProcessPath = require.resolve('../scripts/shared/child-process');
  const lifecyclePath = require.resolve('../scripts/process-lifecycle');
  const leasePath = require.resolve('../scripts/shared/worker-lease');
  const processLivenessPath = require.resolve('../scripts/shared/process-liveness');
  const workerLivenessPath = require.resolve('../scripts/shared/worker-liveness');
  const statusPanePath = require.resolve('../scripts/shared/ensure-status-pane');
  const monitorActivationPath = require.resolve('../scripts/shared/monitor-activation');
  const closedPrGuardPath = require.resolve('../scripts/shared/closed-pr-guard');
  const source = [
    "'use strict';",
    `const childProcess = require(${JSON.stringify(childProcessPath)});`,
    `const fixedStartTime = ${JSON.stringify(TEST_PROCESS_START_TIME)};`,
    'const realExecSync = childProcess.execSync;',
    'const isAlive = (pid) => {',
    '  try { process.kill(Number(pid), 0); return true; }',
    "  catch (e) { return e && e.code !== 'ESRCH'; }",
    '};',
    'childProcess.execSync = (command, opts) => {',
    "  if (String(command).includes('Get-CimInstance Win32_Process')) {",
    '    const match = /ProcessId=(\\d+)/.exec(String(command));',
    '    return match && isAlive(Number(match[1])) ? `${fixedStartTime}\\n` : "";',
    '  }',
    '  return realExecSync(command, opts);',
    '};',
    `const lifecycle = require(${JSON.stringify(lifecyclePath)});`,
    `const processLiveness = require(${JSON.stringify(processLivenessPath)});`,
    'const checker = processLiveness.createLiveness({ probePid: (pid) => isAlive(pid) ? "alive" : "dead", readStartTime: (_pid, expected) => expected || fixedStartTime });',
    'Object.assign(processLiveness, checker);',
    `const workerLiveness = require(${JSON.stringify(workerLivenessPath)});`,
    'workerLiveness._setLiveness(checker);',
    'lifecycle._setLiveness(checker);',
    `const lease = require(${JSON.stringify(leasePath)});`,
    'lease._setLiveness(checker);',
    `const monitorActivation = require(${JSON.stringify(monitorActivationPath)});`,
    'if (process.env.GHM_TEST_ISOLATE_DOWNSTREAM === "1") {',
    `  const closedPrGuard = require(${JSON.stringify(closedPrGuardPath)});`,
    '  closedPrGuard.checkClosedPr = () => { throw new Error("PASSED_MONITOR_GUARD"); };',
    '}',
    'if (process.env.GHM_TEST_MONITOR_STATE === "down") {',
    '  lease.isResidentLeaseLive = () => false;',
    '  monitorActivation.readActiveMonitor = () => ({ schemaVersion: 1, instanceId: "inst-1", pid: process.pid, sessionId: "s", paneId: null, activatedNonce: null });',
    '} else if (process.env.GHM_TEST_MONITOR_STATE === "unknown") {',
    '  lease.isResidentLeaseLive = () => { const e = new Error("endpoint unknown"); e.code = "LIVENESS_UNKNOWN"; throw e; };',
    '  monitorActivation.readActiveMonitor = () => ({ schemaVersion: 1, instanceId: "inst-1", pid: process.pid, sessionId: "s", paneId: null, activatedNonce: null });',
    '} else if (process.env.GHM_TEST_MONITOR_STATE === "real") {',
    '  lease.isResidentLeaseLive = () => true;',
    '} else {',
    '  lease.isResidentLeaseLive = () => true;',
    '  lease.createResidentLeaseStore = () => ({ read: () => ({ instanceId: "test-inst", pid: process.pid }) });',
    '  monitorActivation.readActiveMonitor = () => ({ schemaVersion: 1, instanceId: "test-inst", pid: process.pid, sessionId: "s", paneId: null, activatedNonce: null });',
    '  monitorActivation.readActivationSignal = () => null;',
    '}',
    `const statusPane = require(${JSON.stringify(statusPanePath)});`,
    "statusPane.ensureStatusPane = () => ({ ok: false, stage: 'test', error: 'injected' });",
    'if (process.env.GHM_TEST_CAPTURE_AGENT_ARGV) {',
    `  const agentExec = require(${JSON.stringify(require.resolve('../scripts/shared/agent-exec'))});`,
    '  agentExec.checkAgentExists = () => true;',
    `  const skillInstallPath = require(${JSON.stringify(require.resolve('../scripts/shared/skill-install-path'))});`,
    '  skillInstallPath.resolveSkillMdPath = () => process.env.GHM_TEST_SKILL_FILE;',
    `  const headless = require(${JSON.stringify(require.resolve('../scripts/shared/headless-launch'))});`,
    `  const lease = require(${JSON.stringify(require.resolve('../scripts/shared/worker-lease'))});`,
    '  lease.activateLease = () => {};',
    '  headless.launchAgentHeadless = ({ argv, cwd, logPath, env }) => {',
    '    require("node:fs").appendFileSync(process.env.GHM_TEST_CAPTURE_AGENT_ARGV, `${JSON.stringify(argv)}\\n`, "utf8");',
    '    const processRef = processLiveness.captureSelf({ workspace: env.GH_MAESTRO_WORKSPACE, kind: "worker", name: env.GH_MAESTRO_WORKER });',
    '    return { pid: process.pid, processRef, logPath };',
    '  };',
    '}',
  ].join('\n');
  fs.writeFileSync(file, source, 'utf8');
  process.once('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return file;
})();

// Issue #425 のCLI統合テストは各ケースのworkspaceを分離したまま、同じ最小Git fixtureを
// コピーして使う。ケースごとの git init/config/add/commit は、検証対象ではない固定準備であり、
// Windowsでは子プロセス待ちを積み上げる。実プロセス・実argv・失敗時のrollback検証は維持する。
let gitTemplate;
function ensureGitTemplate() {
  if (gitTemplate) return;
  gitTemplate = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-spawn-git-template-'));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: gitTemplate, encoding: 'utf8' });
    assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  };
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(gitTemplate, 'README.md'), '# test\n', 'utf8');
  git('add', '.');
  git('commit', '-qm', 'initial commit');
  process.once('exit', () => {
    try { fs.rmSync(gitTemplate, { recursive: true, force: true }); } catch {}
  });
}

function copyGitTemplate(workspace) {
  ensureGitTemplate();
  fs.cpSync(gitTemplate, workspace, { recursive: true });
}

process.on('exit', () => {
  try {
    fs.rmSync(TEST_WORKSPACE, { recursive: true, force: true });
  } catch {}
});

function run(args, env = {}) {
  const hasSessionId = args.includes('--session-id');
  const wsIdx = args.indexOf('--workspace');
  const targetWs = wsIdx !== -1 && args[wsIdx + 1] ? args[wsIdx + 1] : TEST_WORKSPACE;
  const effectiveArgs = [...args];
  if (wsIdx === -1 && !args.includes('--help') && !args.includes('-h')) {
    effectiveArgs.push('--workspace', TEST_WORKSPACE);
  }
  if (!hasSessionId && !args.includes('--help') && !args.includes('-h')) {
    // Ensure the target workspace has valid orchestrator session initialized
    if (!readStateLib.readState(targetWs, 'orchestrator').state?.sessionId) {
      readStateLib.initializeState(targetWs, 'orchestrator', { sessionId: TEST_SESSION_ID });
    }
    effectiveArgs.push('--session-id', TEST_SESSION_ID);
  }
  return spawnSync(process.execPath, ['-r', FAST_CLI_PRELOAD, SCRIPT, ...effectiveArgs], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function parseRejects(args, pattern) {
  const result = parseWorkerArgs(args);
  assert.ok(result.errors.length > 0, `expected parse error for ${args.join(' ')}`);
  assert.match(result.errors.map(e => e.message).join('\n'), pattern);
}

// headless起動になったため WEZTERM_PANE は不要。引数バリデーションの検証には追加の環境変数は要らない。
const BASE_ENV = {};

function spawnPlanModelCoder({ beforeRun } = {}) {
  const workspace = tempDirScope.mkdtemp('ghm-spawn-plan-model-');
  copyGitTemplate(workspace);
  const home = path.join(workspace, 'home');
  const fakeRoot = path.join(workspace, 'fake-gh');
  const captureFile = path.join(workspace, 'agent-argv.jsonl');
  const skillFile = path.join(workspace, 'test-skill.md');
  const runtimeDir = path.join(workspace, 'runtime');
  fs.mkdirSync(path.join(workspace, '.gh-maestro'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gh-maestro'), { recursive: true });
  readStateLib.initializeState(workspace, 'orchestrator', { sessionId: TEST_SESSION_ID });
  fs.writeFileSync(path.join(home, '.gh-maestro', 'config.json'), JSON.stringify({
    agents: {
      'agy-flash': {
        extends: 'agy',
        extraArgs: ['--model', 'gemini-3.8-flash-medium'],
        planExtraArgs: ['--model', 'gemini-4-argon-low'],
      },
    },
  }), 'utf8');
  fs.writeFileSync(skillFile, '# argv fixture\n', 'utf8');
  const fakeGh = createFakeGh({
    binDir: path.join(fakeRoot, 'bin'),
    logPath: path.join(fakeRoot, 'calls.jsonl'),
    fixtures: [
      { match: { prefix: ['pr', 'list'] }, stdout: '[]' },
      { match: { prefix: ['api', '--method', 'GET', 'repos/test/maestro/issues/725/comments'] }, stdout: '[[]]' },
    ],
  });
  if (beforeRun) beforeRun(workspace);
  const result = run([
    '--skill', 'gh-maestro-senior-coder', '--issue', '725', '--description', 'model-check',
    '--repo', 'test/maestro', '--workspace', workspace, '--agent', 'agy-flash',
    '--short-prompt', 'return the test marker', '--session-id', TEST_SESSION_ID,
  ], {
    ...fakeGh.env,
    HOME: home,
    GH_MAESTRO_RUNTIME_DIR: runtimeDir,
    GHM_TEST_CAPTURE_AGENT_ARGV: captureFile,
    GHM_TEST_SKILL_FILE: skillFile,
  });
  return { workspace, result, captureFile, fakeGh };
}

test('spawn-worker: coderの初回argvはagy基底引数を保ち、planExtraArgsのモデルを使う', () => {
  const { workspace, result, captureFile, fakeGh } = spawnPlanModelCoder();
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const [argvLine] = fs.readFileSync(captureFile, 'utf8').trim().split(/\r?\n/);
  const argv = JSON.parse(argvLine);
  assert.equal(argv[0], 'agy');
  assert.deepEqual(argv.slice(1, 2), ['--dangerously-skip-permissions']);
  assert.equal(argv.includes('--print-timeout'), false);
  assert.deepEqual(argv.slice(2, 4), ['--model', 'gemini-4-argon-low']);
  assert.equal(argv.includes('gemini-3.8-flash-medium'), false);
  assert.equal(argv.at(-2), '--print', 'agy promptFlag remains present after extraArgs resolution');

  assert.equal(readModelPhase(workspace, 'issue-725-senior-coder-model-check'), 'planning');
  assert.ok(fakeGh.readCalls().length >= 2);
  assert.ok(fakeGh.readCalls().every(call => path.resolve(call.executable) === path.resolve(fakeGh.executablePath)));
});

// 計画中の記録が無いまま起動すると、旧形式のワーカーとして実装用の引数で再開されてしまう。
test('spawn-worker: coderの計画中の記録を書けなければエージェントを起動しない', () => {
  const workerName = 'issue-725-senior-coder-model-check';
  const { workspace, result, captureFile } = spawnPlanModelCoder({
    beforeRun: ws => fs.mkdirSync(modelPhasePath(ws, workerName), { recursive: true }),
  });

  assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(fs.existsSync(captureFile), false, 'エージェントを起動してはならない');
  const workersFile = path.join(workspace, '.gh-maestro', 'workers.json');
  const workers = fs.existsSync(workersFile) ? JSON.parse(fs.readFileSync(workersFile, 'utf8')) : {};
  assert.equal(workerName in workers, false);
});

// 生存判定を注入して、実プロセスに触れずに stale 判定だけを検証する
const ALIVE = () => true;
const DEAD = () => false;

test('ensureStatusPaneForWorkspace: 起動時に保証ヘルパーを呼び、失敗結果を起動失敗へ変換しない', () => {
  let captured = null;
  const warnings = [];
  const originalWarn = console.warn;
  const prevSocket = process.env.WEZTERM_UNIX_SOCKET;
  const prevPane = process.env.WEZTERM_PANE;
  process.env.WEZTERM_UNIX_SOCKET = 'caller-env-sock';
  process.env.WEZTERM_PANE = 'caller-env-pane-999';
  console.warn = (...args) => warnings.push(args.join(' '));
  _setEnsureStatusPane((params) => {
    captured = params;
    return { ok: false, stage: 'launch', unixSocket: 'recorded-sock', targetPaneId: 'recorded-pane-0', error: 'WezTerm unavailable' };
  });
  try {
    const result = ensureStatusPaneForWorkspace('C:\\workspace');
    assert.deepEqual(result, { ok: false, stage: 'launch', unixSocket: 'recorded-sock', targetPaneId: 'recorded-pane-0', error: 'WezTerm unavailable' });
    assert.deepEqual(captured, {
      workspace: 'C:\\workspace',
      scriptsPath: path.dirname(SCRIPT),
    });
    const warningText = warnings.join('\n');
    assert.ok(warningText.includes('recorded-sock'));
    assert.ok(warningText.includes('recorded-pane-0'));
    assert.equal(warningText.includes('caller-env-sock'), false);
    assert.equal(warningText.includes('caller-env-pane-999'), false);
  } finally {
    if (prevSocket === undefined) delete process.env.WEZTERM_UNIX_SOCKET;
    else process.env.WEZTERM_UNIX_SOCKET = prevSocket;
    if (prevPane === undefined) delete process.env.WEZTERM_PANE;
    else process.env.WEZTERM_PANE = prevPane;
    _setEnsureStatusPane(null);
    console.warn = originalWarn;
  }
});

test('ensureStatusPaneForWorkspace: 予期しない例外も吸収する', () => {
  _setEnsureStatusPane(() => { throw new Error('unexpected'); });
  try {
    assert.deepEqual(ensureStatusPaneForWorkspace('C:\\workspace'), {
      ok: false,
      stage: 'unknown',
      error: 'unexpected',
    });
  } finally {
    _setEnsureStatusPane(null);
  }
});

// ── shouldPruneStaleWorker（stale worker除去判定） ────────────────────────────
// 実障害: 新規ワーカー起動のたびに、たまたま休止中（正常）だったセッション再開系
// ワーカーがworkers.jsonから消え、二度とresumeされなくなっていた。

test('shouldPruneStaleWorker: プロセスが生存していれば除去しない', () => {
  const result = shouldPruneStaleWorker({ pid: 5, agentId: 'agy' }, () => ({ id: 'agy' }), ALIVE);
  assert.equal(result, false);
});

test('shouldPruneStaleWorker: プロセス不在でもagentConfigが解決できれば除去しない（正常な休止）', () => {
  // 全エージェントがセッション再開方式のため、プロセス不在は1ターン完了ごとの正常な状態。
  const result = shouldPruneStaleWorker({ pid: 5, agentId: 'agy' }, () => ({ id: 'agy' }), DEAD);
  assert.equal(result, false);
});

test('shouldPruneStaleWorker: agentConfigが解決できない場合はfail-safeで除去する', () => {
  const result = shouldPruneStaleWorker({ pid: 5, agentId: 'unknown-agent' }, () => null, DEAD);
  assert.equal(result, true);
});

test('shouldPruneStaleWorker: 生死unknownのプロセスは除去せず起動を止める', () => {
  workerLiveness._setLiveness(createLiveness({ probeEndpoint: () => 'unknown' }));
  try {
    let resolved = false;
    assert.throws(() => shouldPruneStaleWorker({ pid: 5, resourceKey: 'unknown-worker-resource', agentId: 'unknown-agent' }, () => {
      resolved = true;
      return null;
    }), /liveness is unknown/);
    assert.equal(resolved, false);
    assert.throws(() => shouldPruneStaleWorker({ pid: 'not-a-pid', agentId: 'unknown-agent' }, () => {
      resolved = true;
      return null;
    }), /liveness is unknown/);
    assert.equal(resolved, false, 'malformed PID does not get pruned as an absent worker');
  } finally {
    workerLiveness._setLiveness(null);
  }
});

test('shouldPruneStaleWorker: resolveAgentが例外を投げてもfail-safeで除去する', () => {
  const result = shouldPruneStaleWorker(
    { pid: 5, agentId: 'broken' },
    () => { throw new Error('boom'); },
    DEAD,
  );
  assert.equal(result, true);
});

test('shouldPruneStaleWorker: agentIdが無ければfail-safeで除去する', () => {
  const result = shouldPruneStaleWorker(
    { pid: 5, agentId: null },
    () => { throw new Error('should not be called'); },
    DEAD,
  );
  assert.equal(result, true);
});

test('shouldPruneStaleWorker: pidが無くagentIdも解決できなければ除去する', () => {
  const result = shouldPruneStaleWorker({ pid: null, agentId: 'gone' }, () => null, DEAD);
  assert.equal(result, true);
});

test('--skill がないとエラー終了する', () => {
  parseRejects(['--issue', '1', '--description', 'test', '--repo', 'o/r'], /--skill/);
});

test('--description がないとエラー終了する', () => {
  parseRejects(['--skill', 'gh-maestro-coder', '--issue', '1', '--repo', 'o/r'], /--description/);
});

// ── --description のバリデーション ────────────────────────────────────────────
// 実障害: --description はworkerName（worktreeディレクトリ名・gitブランチ名の一部）に
// そのまま使われるにもかかわらず、空でないことしか検証していなかった。
// "../../../"のようなパストラバーサル値でworktreeDirがpath.resolve()により
// 意図した.gh-maestro/worktrees/配下から脱出しうる、スペース・gitの特殊文字混入で
// git branch作成が壊れる等の危険があった。

test('--description にパストラバーサル文字列(../)を含むとエラー終了する', () => {
  parseRejects(['--skill', 'gh-maestro-coder', '--issue', '1', '--description', '../../../etc', '--repo', 'o/r'], /--description/);
});

test('--description にスラッシュを含むとエラー終了する', () => {
  parseRejects(['--skill', 'gh-maestro-coder', '--issue', '1', '--description', 'foo/bar', '--repo', 'o/r'], /--description/);
});

test('--description にスペースを含むとエラー終了する', () => {
  parseRejects(['--skill', 'gh-maestro-coder', '--issue', '1', '--description', 'foo bar', '--repo', 'o/r'], /--description/);
});

test('--description が51文字以上だとエラー終了する', () => {
  const tooLong = 'a'.repeat(51);
  parseRejects(['--skill', 'gh-maestro-coder', '--issue', '1', '--description', tooLong, '--repo', 'o/r'], /--description/);
});


test('--issue がないとエラー終了する', () => {
  parseRejects(['--skill', 'gh-maestro-coder', '--description', 'test', '--repo', 'o/r'], /--issue/);
});

test('--issue が非数値だとエラー終了する', () => {
  parseRejects(['--skill', 'gh-maestro-coder', '--issue', 'abc', '--description', 'test', '--repo', 'o/r'], /正の整数/);
});

test('--issue が 0 だとエラー終了する', () => {
  parseRejects(['--skill', 'gh-maestro-coder', '--issue', '0', '--description', 'test', '--repo', 'o/r'], /正の整数/);
});

test('--issue が負数だとエラー終了する', () => {
  parseRejects(['--skill', 'gh-maestro-coder', '--issue', '-1', '--description', 'test', '--repo', 'o/r'], /正の整数/);
});

test('--repo がないとエラー終了する', () => {
  parseRejects(['--skill', 'gh-maestro-coder', '--issue', '1', '--description', 'test'], /--repo/);
});

// [無効化] このテストは実リポジトリを workspace として使い、実ワークスペースの
// .gh-maestro/msg-state/orchestrator.json を上書き・削除する（既読状態が失われ
// msg-poll が過去コメントを再送する実害が発生した）。安全な形に書き直すまで無効化する。
// test('クローズ済みPRのブランチは新規起動せず、副作用も発生させない（実リポジトリ状態）', () => {
//   // PR #350 はこのリポジトリで CLOSED のまま残る既知のブランチ。
//   // 実際の gh pr list --state all を使い、spawn-worker.js のガード位置そのものを検証する。
//   const workerName = 'issue-349-senior-coder-split-review-aspects';
//   const workspace = path.resolve(__dirname, '..');
//   const worktreeDir = path.join(workspace, '.gh-maestro', 'worktrees', workerName);
//   const workersPath = path.join(workspace, '.gh-maestro', 'workers.json');
//   const workersBefore = fs.existsSync(workersPath) ? fs.readFileSync(workersPath, 'utf8') : null;
// 
//   readStateLib.initializeState(workspace, 'orchestrator', { sessionId: 'valid-test-session' });
//   try {
//     const r = run([
//       '--skill', 'gh-maestro-senior-coder', '--short-prompt', 'test',
//       '--issue', '349', '--description', 'split-review-aspects', '--repo', 'jintrick/gh-maestro',
//       '--workspace', workspace, '--agent', 'agy',
//       '--session-id', 'valid-test-session',
//     ], BASE_ENV);
// 
//     assert.notEqual(r.status, 0);
//     assert.match(r.stderr, /issue-349-senior-coder-split-review-aspects/);
//     assert.match(r.stderr, /クローズ済みPR #350/);
//     assert.equal(fs.existsSync(worktreeDir), false, '遮断時はworktreeを作成しない');
//     const workersAfter = fs.existsSync(workersPath) ? fs.readFileSync(workersPath, 'utf8') : null;
//     assert.equal(workersAfter, workersBefore, '遮断時はリース・workers.jsonを書き換えない');
//   } finally {
//     try {
//       fs.rmSync(path.join(workspace, '.gh-maestro', 'msg-state', 'orchestrator.json'), { force: true });
//     } catch {}
//   }
// });


// ── --help ──────────────────────────────────────────────────────────────────


test('-h はUsageを表示して終了コード0', () => {
  const r = parseWorkerArgs(['-h']);
  assert.equal(r.help, true);
  assert.deepEqual(r.errors, []);
});

// ── --prompt-file ─────────────────────────────────────────────────────────


test('--short-prompt と --prompt-file を同時指定するとエラー終了する', () => {
  const r = parseWorkerArgs([
    '--skill', 'gh-maestro-base',
    '--issue', '1', '--description', 'test', '--repo', 'o/r',
    '--short-prompt', 'inline prompt',
    '--prompt-file', 'C:\\tmp\\prompt.md',
    '--session-id', TEST_SESSION_ID,
  ]);
  assert.equal(r.help, false);
  assert.match(r.errors.map(e => e.message).join('\n'), /--short-prompt と --prompt-file は同時に指定できません/);
});



test('--short-prompt は改行またはシェル特殊文字を拒否して --prompt-file へ誘導する', () => {
  for (const prompt of ['first\nsecond', 'run `command`', 'value $HOME', 'quote "text"', 'path\\name']) {
    const r = parseWorkerArgs([
      '--skill', 'gh-maestro-coder',
      '--issue', '1', '--description', 'test', '--repo', 'o/r',
      '--short-prompt', prompt,
      '--session-id', TEST_SESSION_ID,
    ], BASE_ENV);
    assert.equal(r.help, false, prompt);
    assert.match(r.errors.map(e => e.message).join('\n'), /--short-prompt は1行/, prompt);
    assert.match(r.errors.map(e => e.message).join('\n'), /--prompt-file/, prompt);
  }
});

test('廃止した --prompt は未知のフラグとして拒否する', () => {
  const r = parseWorkerArgs([
    '--skill', 'gh-maestro-coder',
    '--issue', '1', '--description', 'test', '--repo', 'o/r',
    '--prompt', 'legacy prompt',
    '--session-id', TEST_SESSION_ID,
  ], BASE_ENV);
  assert.equal(r.help, false);
  assert.match(r.errors.map(e => e.message).join('\n'), /未知のフラグ/);
  assert.match(r.errors.map(e => e.message).join('\n'), /--prompt/);
});
// ── 未知フラグの拒否 ──────────────────────────────────────────────────────────

test('未知のフラグを指定するとエラー終了する（黙って無視しない）', () => {
  const r = parseWorkerArgs([
    '--skill', 'gh-maestro-coder',
    '--issue', '1', '--description', 'test', '--repo', 'o/r',
    '--typo-flag', 'value',
    '--session-id', TEST_SESSION_ID,
  ], BASE_ENV);
  assert.equal(r.help, false);
  assert.match(r.errors.map(e => e.message).join('\n'), /未知のフラグ/);
  assert.match(r.errors.map(e => e.message).join('\n'), /--typo-flag/);
});


// ── agent 解決 ────────────────────────────────────────────────────────────────

// ── ワーカーエントリ構築 ────────────────────────────────────────────────────────
// spawn-worker.js は新規ワーカー登録時に worker-entry.js::normalizeWorkerEntry を
// 使ってエントリを構築する（buildWorkerEntry という別実装は持たない）。
// ここでは workers.json に実際に書き込まれる形（観測可能な振る舞い）を検証する。

test('新規ワーカー登録エントリは pid/startTime/logPath/agentId/issue を含む', () => {
  const { normalizeWorkerEntry } = require('../scripts/shared/worker-entry');
  const entry = normalizeWorkerEntry({
    pid: 123, startTime: '2026-07-25T00:00:00.000Z', logPath: 'C:/ws/w.log', agentId: 'claude', issue: 51,
  });
  assert.equal(entry.pid, 123);
  assert.equal(entry.startTime, '2026-07-25T00:00:00.000Z');
  assert.equal(entry.logPath, 'C:/ws/w.log');
  assert.equal(entry.agentId, 'claude');
  assert.equal(entry.issue, 51);
  assert.equal(typeof entry.issue, 'number');
});

test('新規ワーカー登録エントリは issue を数値に変換する（文字列で渡されても Number() される）', () => {
  const { normalizeWorkerEntry } = require('../scripts/shared/worker-entry');
  const entry = normalizeWorkerEntry({ pid: 456, agentId: 'agy', issue: '99' });
  assert.equal(entry.issue, 99);
  assert.equal(typeof entry.issue, 'number');
});

test('新規ワーカー登録エントリは paneId を持たない（null）ためレガシーkill-pane経路が誤発火しない', () => {
  const { normalizeWorkerEntry } = require('../scripts/shared/worker-entry');
  const entry = normalizeWorkerEntry({ pid: 1, agentId: 'claude', issue: 7 });
  assert.equal(entry.paneId, null);
});

test('新規ワーカー登録エントリは notifierPid を持たない（null）ため remove-worker等がレガシーnotifierをkillしようとしない', () => {
  const { normalizeWorkerEntry } = require('../scripts/shared/worker-entry');
  const entry = normalizeWorkerEntry({ pid: 1, agentId: 'claude', issue: 7 });
  assert.equal(entry.notifierPid, null);
});

test('cleanupRolelessWorkers: deadなroleless workerとleaseだけを除去し、canonical workerは保持する', () => {
  const workspace = tempDirScope.mkdtemp('ghm-roleless-cleanup-');
  const metaDir = path.join(workspace, '.gh-maestro');
  const leaseDir = path.join(metaDir, 'leases');
  const roleless = 'issue-1-old-worker';
  try {
    fs.mkdirSync(leaseDir, { recursive: true });
    fs.writeFileSync(path.join(metaDir, 'workers.json'), JSON.stringify({
      [roleless]: { pid: 101, startTime: '2026-01-01T00:00:00.000Z' },
      'issue-1-coder-worker': { pid: 102, startTime: '2026-01-01T00:00:00.000Z' },
    }), 'utf8');
    fs.writeFileSync(path.join(leaseDir, `${roleless}.json`), JSON.stringify({
      pid: 101, startTime: '2026-01-01T00:00:00.000Z',
    }), 'utf8');

    assert.equal(isRolelessWorkerName(roleless), true);
    const result = cleanupRolelessWorkers(workspace, {
      isWorkerAliveFn: () => false,
      isLeaseLiveFn: () => false,
      isProcessAliveFn: () => false,
    });
    assert.equal(result.status, 'removed');
    const workers = JSON.parse(fs.readFileSync(path.join(metaDir, 'workers.json'), 'utf8'));
    assert.equal(workers[roleless], undefined);
    assert.ok(workers['issue-1-coder-worker']);
    assert.equal(fs.existsSync(path.join(leaseDir, `${roleless}.json`)), false);
    assert.equal(cleanupRolelessWorkers(workspace, {
      isWorkerAliveFn: () => false,
      isLeaseLiveFn: () => false,
      isProcessAliveFn: () => false,
    }).status, 'absent');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('cleanupRolelessWorkers: live workerは停止もregistry削除もしない', () => {
  const workspace = tempDirScope.mkdtemp('ghm-roleless-live-');
  const metaDir = path.join(workspace, '.gh-maestro');
  const leaseDir = path.join(metaDir, 'leases');
  const roleless = 'issue-2-legacy';
  try {
    fs.mkdirSync(leaseDir, { recursive: true });
    fs.writeFileSync(path.join(metaDir, 'workers.json'), JSON.stringify({
      [roleless]: { pid: 201, startTime: '2026-01-01T00:00:00.000Z' },
    }), 'utf8');
    const leasePath = path.join(leaseDir, `${roleless}.json`);
    fs.writeFileSync(leasePath, JSON.stringify({
      pid: 202, startTime: '2026-01-01T00:00:00.000Z',
    }), 'utf8');
    const result = cleanupRolelessWorkers(workspace, {
      isWorkerAliveFn: () => true,
      isProcessAliveFn: () => false,
    });
    assert.equal(result.status, 'skipped');
    assert.ok(JSON.parse(fs.readFileSync(path.join(metaDir, 'workers.json'), 'utf8'))[roleless]);
    assert.equal(fs.existsSync(leasePath), true);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('roleless判定はworkerのskillから導出したroleと共有utilityを使う', () => {
  assert.equal(isRolelessWorkerName, sharedIsRolelessWorkerName);
  assert.equal(isRolelessWorkerName('issue-3-coder-old', {
    issue: 3,
    skill: 'gh-maestro-coder',
  }), false);
  assert.equal(isRolelessWorkerName('issue-3-coder-old', {
    issue: 3,
    skill: 'gh-maestro-explorer',
  }), true);
});

// ── agent 解決 ────────────────────────────────────────────────────────────────


// ── 引数パースは scripts/shared/workspace.js の parseFlags に委譲している。
// parseFlags 自体の網羅的なエッジケースは tests/workspace.test.js でカバー済みのため、
// ここではフラグ/値衝突が実際のCLI起動でも安全に処理されることだけを確認する。

test('--description の値が"--issue"文字列と一致する場合、値欠落として安全にエラー終了する（フラグ誤認しない）', () => {
  // parseFlags は '--'始まりの値を許容しない設計（safe-by-default）。
  // 誤ってフラグとして解釈されるのではなく、値欠落エラーとして扱われることを確認する。
  const r = parseWorkerArgs([
    '--skill', 'gh-maestro-coder', '--issue', '1', '--description', '--issue', '--repo', 'o/r',
    '--session-id', TEST_SESSION_ID,
  ]);
  assert.equal(r.help, false);
  assert.match(r.errors.map(e => e.message).join('\n'), /--description/);
});


// ── フェイルクローズ: send-text-after-launch は headless では使えない ──────────
// 画面への入力注入を前提とする方式のため、headless実行では本文を渡せない。
// 黙ってプロンプト無しで起動するとワーカーが指示を受け取れないまま走り出す。
// 将来 promptDelivery: send-text-after-launch のエージェントが追加されたとき、
// このガードが無言で壊れていないことを保証する。



// ── establishOrchestratorBaseline（Issue #207: ワーカー生成時のベースライン既読化） ──
// ワーカー起動前に、対象 Issue の既存コメントIDを orchestrator の既読集合へ追加する。
// 実プロセス spawn はせず、gh-comments の取得と markRead を注入して検証する
//

test('establishOrchestratorBaseline: 既存コメントIDが orchestrator 既読集合に記録され、取得最適化カーソルも設定される', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-baseline-'));
  try {
    const init = readStateLib.initializeState(ws, 'orchestrator', { sessionId: 'valid-test-session' });
    assert.equal(init.ok, true);

    const listCommentsFn = () => ({
      status: 0,
      stdout: JSON.stringify([
        [{ id: 1, created_at: '2026-07-07T10:00:00Z' }, { id: 2, created_at: '2026-07-07T11:00:00Z' }],
        [{ id: 3, created_at: '2026-07-07T12:00:00Z' }],
      ]),
    });
    const result = establishOrchestratorBaseline(ws, { repo: 'o/r', issue: '207', listCommentsFn });

    assert.equal(result.ok, true);
    assert.equal(result.count, 3);
    const st = readStateLib.readState(ws, 'orchestrator');
    assert.deepEqual(st.state.readByIssue['207'], [1, 2, 3], '全ページ分のIDが既読集合に入る');
    assert.equal(st.state.sinceByIssue['207'], '2026-07-07T12:00:00Z', '直近 created_at が取得最適化カーソルになる');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('establishOrchestratorBaseline: 冪等（再実行しても重複しない）', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-baseline2-'));
  try {
    readStateLib.initializeState(ws, 'orchestrator', { sessionId: 'valid-test-session' });
    const listCommentsFn = () => ({ status: 0, stdout: JSON.stringify([{ id: 1 }]) });

    const r1 = establishOrchestratorBaseline(ws, { repo: 'o/r', issue: '207', listCommentsFn });
    const r2 = establishOrchestratorBaseline(ws, { repo: 'o/r', issue: '207', listCommentsFn });

    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    const st = readStateLib.readState(ws, 'orchestrator');
    assert.deepEqual(st.state.readByIssue['207'], [1], '再実行でも重複しない（集合和）');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('establishOrchestratorBaseline: orchestrator state 未初期化なら失敗し取得も呼ばない', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-baseline3-'));
  try {
    let listCalled = false;
    const listCommentsFn = () => { listCalled = true; return { status: 0, stdout: '[]' }; };

    const result = establishOrchestratorBaseline(ws, { repo: 'o/r', issue: '207', listCommentsFn });
    assert.equal(result.ok, false);
    assert.match(result.error, /reset-session\.js/);
    assert.equal(listCalled, false, '未初期化ではコメント取得を呼ばない');
    assert.equal(fs.existsSync(readStateLib.statePath(ws, 'orchestrator')), false, '空状態を暗黙作成しない');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('establishOrchestratorBaseline: v1（旧形式）state でも失敗する（移行が必要）', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-baseline4-'));
  try {
    const sp = readStateLib.statePath(ws, 'orchestrator');
    fs.mkdirSync(path.dirname(sp), { recursive: true });
    fs.writeFileSync(sp, JSON.stringify({ since: { 10: 'x' }, seenIds: [] }), 'utf8');

    const result = establishOrchestratorBaseline(ws, { repo: 'o/r', issue: '207', listCommentsFn: () => ({ status: 0, stdout: '[]' }) });
    assert.equal(result.ok, false);
    assert.match(result.error, /legacy/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('establishOrchestratorBaseline: コメント一覧の取得失敗時は失敗し状態を変更しない', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-baseline5-'));
  try {
    readStateLib.initializeState(ws, 'orchestrator', { byIssue: { 207: [99] }, sessionId: 'valid-test-session' });

    const result = establishOrchestratorBaseline(ws, {
      repo: 'o/r', issue: '207',
      listCommentsFn: () => ({ status: 1, stderr: 'gh: rate limit' }),
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /に失敗しました/);

    const st = readStateLib.readState(ws, 'orchestrator');
    assert.deepEqual(st.state.readByIssue['207'], [99], '失敗時は既読集合を変更しない');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('establishOrchestratorBaseline: 応答が配列でない場合に失敗する', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-baseline6-'));
  try {
    readStateLib.initializeState(ws, 'orchestrator', { sessionId: 'valid-test-session' });
    const result = establishOrchestratorBaseline(ws, {
      repo: 'o/r', issue: '207',
      listCommentsFn: () => ({ status: 0, stdout: JSON.stringify({ not: 'array' }) }),
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /配列ではありません/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('establishOrchestratorBaseline: markRead が失敗すれば失敗として報告される', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-baseline7-'));
  try {
    readStateLib.initializeState(ws, 'orchestrator', { sessionId: 'valid-test-session' });
    const result = establishOrchestratorBaseline(ws, {
      repo: 'o/r', issue: '207',
      listCommentsFn: () => ({ status: 0, stdout: JSON.stringify([{ id: 1 }]) }),
      markReadFn: () => ({ ok: false, error: 'injected failure' }),
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /injected failure/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ── 非対話化トークン検証（Issue #163） ─────────────────────────────────────────
// config.json の extraArgs 上書きで非対話化トークン（--print / run / exec 等）が欠落すると、
// headless 起動が対話モードでハングする。起動をフェイルクローズで拒否する。

// 注: 正のケース（トークン保持なら判定が valid）は tests/resolve-config.test.js の
// validateNonInteractiveTokens 単体テストで確認する。この節は欠落時に起動を拒否する経路を扱う。

// ── linkNodeModules のフェイルクローズ（Issue #425） ─────────────────────────
// worktree への node_modules junction 作成に失敗（missing が空でない）した場合、
// 動かない環境でワーカーを起動せず、worktree をロールバックして非ゼロ終了する。





// ── セッション同一性検証（Issue #444） ─────────────────────────────────────────
// スキル未ロードのセッションからの直接実行や古いセッションIDの使い回しを防ぐため、
// 副作用の前に msg-state/orchestrator.json の sessionId と厳密照合する。

// ── ワーカー endpoint 確立前の lease 有効化（PR #658 BLOCKER） ──────────────────
// launcher は子が自分の決定論的 endpoint を開いたことを確認してから lease を移す。
// 確認できなければ、追跡されないワーカーを残さないよう子を停止して失敗を返す。

const { activateLaunchedWorkerLease } = require(SCRIPT);
const workerLeaseLib = require('../scripts/shared/worker-lease');
const { createTestLiveness } = require('./helpers/process-liveness-test-double');
const { resourceKeyFor } = require('../scripts/shared/process-liveness');

function withLaunchFixture(probePid, fn) {
  const ws = tempDirScope.mkdtemp('ghm-spawn-activate-');
  const checker = createTestLiveness({ probePid });
  workerLeaseLib._setLiveness(checker);
  try {
    const store = workerLeaseLib.createNormalWorkerStore(ws);
    const workerName = 'issue-1-coder-activate';
    const launcherRef = checker.captureSelf({ workspace: store.workspace, kind: 'worker-launcher', name: workerName });
    workerLeaseLib.acquireLease(store, workerName, { processRef: launcherRef, workerName });
    const reserved = store.read(workerName);
    const shimRef = checker.captureProcess(4242, { workspace: store.workspace, kind: 'worker', name: workerName });
    return fn({ store, workerName, reserved, launched: { pid: 4242, processRef: shimRef } });
  } finally {
    workerLeaseLib._setLiveness(null);
  }
}

test('activateLaunchedWorkerLease: 子の endpoint が確立しなければ子を停止し予約を launcher のまま残す', () => {
  withLaunchFixture((pid) => (pid === 4242 ? 'dead' : 'alive'), ({ store, workerName, reserved, launched }) => {
    const killed = [];
    const result = activateLaunchedWorkerLease({
      store, workerName, launched, waitMs: 20, kill: (pid) => { killed.push(pid); },
    });
    assert.equal(result.ok, false);
    assert.match(result.error.message, /生存を確認できません/);
    assert.equal(result.stopError, null);
    assert.deepEqual(killed, [4242]);
    assert.deepEqual(store.read(workerName), reserved);
    assert.equal(store.read(workerName).phase, 'initializing');
  });
});

test('activateLaunchedWorkerLease: 子の停止に失敗したら stopError として報告する', () => {
  withLaunchFixture((pid) => (pid === 4242 ? 'dead' : 'alive'), ({ store, workerName, launched }) => {
    const result = activateLaunchedWorkerLease({
      store, workerName, launched, waitMs: 0, kill: () => { throw new Error('injected kill failure'); },
    });
    assert.equal(result.ok, false);
    assert.match(result.stopError.message, /injected kill failure/);
  });
});

test('activateLaunchedWorkerLease: 子の endpoint が確立していれば lease をワーカー参照の active へ移し、子を止めない', () => {
  withLaunchFixture(() => 'alive', ({ store, workerName, launched }) => {
    const killed = [];
    const result = activateLaunchedWorkerLease({
      store, workerName, launched, waitMs: 0, kill: (pid) => { killed.push(pid); },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(killed, []);
    const entry = store.read(workerName);
    assert.equal(entry.pid, 4242);
    assert.equal(entry.phase, 'active');
    assert.equal(entry.resourceKey, resourceKeyFor({ workspace: store.workspace, kind: 'worker', name: workerName }));
  });
});

// ── inspectLocalBranchForWorktreeRetry（Issue #811: 未マージローカルブランチ保護） ──

const SHA_BRANCH = '1111111111111111111111111111111111111111';
const SHA_BASE = '2222222222222222222222222222222222222222';

test('inspectLocalBranchForWorktreeRetry: 同名ローカルブランチが無ければ absent を返し、以降のgitを呼ばない', () => {
  const calls = [];
  const spawnSyncFn = (cmd, args) => {
    calls.push([cmd, args]);
    return { status: 0, stdout: '', stderr: '' };
  };
  const result = inspectLocalBranchForWorktreeRetry({
    workspace: '/tmp/ws',
    branchName: 'issue-811-coder-absent',
    baseBranch: 'dev',
    spawnSyncFn,
  });
  assert.deepEqual(result, { status: 'absent' });
  assert.deepEqual(calls, [
    ['git', ['for-each-ref', '--format=%(refname) %(objectname)', '--', 'refs/heads/issue-811-coder-absent']],
  ]);
});

test('inspectLocalBranchForWorktreeRetry: サブブランチのみ存在して完全一致が無ければ absent を返す', () => {
  const calls = [];
  const spawnSyncFn = (cmd, args) => {
    calls.push([cmd, args]);
    return { status: 0, stdout: `refs/heads/issue-811-coder-prefix/sub ${SHA_BRANCH}\n`, stderr: '' };
  };
  const result = inspectLocalBranchForWorktreeRetry({
    workspace: '/tmp/ws',
    branchName: 'issue-811-coder-prefix',
    baseBranch: 'dev',
    spawnSyncFn,
  });
  assert.deepEqual(result, { status: 'absent' });
  assert.equal(calls.length, 1);
});

test('inspectLocalBranchForWorktreeRetry: --base-branch に含まれないコミットが0件なら clean を返し、期待した argv を使う', () => {
  const calls = [];
  const spawnSyncFn = (cmd, args) => {
    calls.push([cmd, args]);
    if (args[0] === 'for-each-ref') {
      return { status: 0, stdout: `refs/heads/issue-811-coder-clean ${SHA_BRANCH}\n`, stderr: '' };
    }
    if (args[0] === 'rev-parse') {
      return { status: 0, stdout: `${SHA_BASE}\n`, stderr: '' };
    }
    if (args[0] === 'rev-list') {
      return { status: 0, stdout: '0\n', stderr: '' };
    }
    throw new Error(`unexpected git args: ${args.join(' ')}`);
  };
  const result = inspectLocalBranchForWorktreeRetry({
    workspace: '/tmp/ws',
    branchName: 'issue-811-coder-clean',
    baseBranch: 'dev',
    spawnSyncFn,
  });
  assert.deepEqual(result, {
    status: 'clean',
    baseRef: 'refs/remotes/origin/dev',
    aheadCount: 0,
  });
  assert.deepEqual(calls, [
    ['git', ['for-each-ref', '--format=%(refname) %(objectname)', '--', 'refs/heads/issue-811-coder-clean']],
    ['git', ['rev-parse', '--verify', '--end-of-options', 'refs/remotes/origin/dev^{commit}']],
    ['git', ['rev-list', '--count', '--end-of-options', 'refs/heads/issue-811-coder-clean', `^${SHA_BASE}`]],
  ]);
});

test('inspectLocalBranchForWorktreeRetry: --base-branch 未指定時は HEAD を基準にして0件なら clean を返す', () => {
  const calls = [];
  const spawnSyncFn = (cmd, args) => {
    calls.push([cmd, args]);
    if (args[0] === 'for-each-ref') {
      return { status: 0, stdout: `refs/heads/issue-811-coder-head ${SHA_BRANCH}\n`, stderr: '' };
    }
    if (args[0] === 'rev-parse') {
      return { status: 0, stdout: `${SHA_BASE}\n`, stderr: '' };
    }
    return { status: 0, stdout: '0\n', stderr: '' };
  };
  const result = inspectLocalBranchForWorktreeRetry({
    workspace: '/tmp/ws',
    branchName: 'issue-811-coder-head',
    baseBranch: null,
    spawnSyncFn,
  });
  assert.deepEqual(result, { status: 'clean', baseRef: 'HEAD', aheadCount: 0 });
  assert.deepEqual(calls[1], ['git', ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']]);
});

test('inspectLocalBranchForWorktreeRetry: ベースに含まれないコミットが1件以上あれば has_unmerged_commits を返す', () => {
  const spawnSyncFn = (_cmd, args) => {
    if (args[0] === 'for-each-ref') {
      return { status: 0, stdout: `refs/heads/issue-811-coder-dirty ${SHA_BRANCH}\n`, stderr: '' };
    }
    if (args[0] === 'rev-parse') {
      return { status: 0, stdout: `${SHA_BASE}\n`, stderr: '' };
    }
    return { status: 0, stdout: '3\n', stderr: '' };
  };
  const result = inspectLocalBranchForWorktreeRetry({
    workspace: '/tmp/ws',
    branchName: 'issue-811-coder-dirty',
    baseBranch: 'dev',
    spawnSyncFn,
  });
  assert.deepEqual(result, {
    status: 'has_unmerged_commits',
    baseRef: 'refs/remotes/origin/dev',
    aheadCount: 3,
  });
});

test('inspectLocalBranchForWorktreeRetry: 判定できない各失敗種別はすべて unknown（フェイルクローズ）になる', () => {
  const cases = [
    {
      name: 'for-each-ref が spawn error',
      fn: () => ({ error: new Error('ENOENT'), status: null }),
    },
    {
      name: 'for-each-ref が非ゼロ終了',
      fn: () => ({ status: 128, stdout: '', stderr: 'fatal: not a git repository' }),
    },
    {
      name: 'for-each-ref の出力行がスペース区切りでない',
      fn: () => ({ status: 0, stdout: 'malformed-line\n', stderr: '' }),
    },
    {
      name: 'for-each-ref の objectname が SHA でない',
      fn: () => ({ status: 0, stdout: 'refs/heads/issue-811-coder-bad not-a-sha\n', stderr: '' }),
    },
    {
      name: 'rev-parse が spawn error',
      fn: (_cmd, args) => args[0] === 'for-each-ref'
        ? { status: 0, stdout: `refs/heads/issue-811-coder-bad ${SHA_BRANCH}\n`, stderr: '' }
        : { error: new Error('EIO'), status: null },
    },
    {
      name: 'rev-parse が非ゼロ終了（origin/<baseBranch> 不在等）',
      fn: (_cmd, args) => args[0] === 'for-each-ref'
        ? { status: 0, stdout: `refs/heads/issue-811-coder-bad ${SHA_BRANCH}\n`, stderr: '' }
        : { status: 128, stdout: '', stderr: 'fatal: Needed a single revision' },
    },
    {
      name: 'rev-parse が SHA でない値を返す',
      fn: (_cmd, args) => args[0] === 'for-each-ref'
        ? { status: 0, stdout: `refs/heads/issue-811-coder-bad ${SHA_BRANCH}\n`, stderr: '' }
        : { status: 0, stdout: 'not-a-sha\n', stderr: '' },
    },
    {
      name: 'rev-list が spawn error',
      fn: (_cmd, args) => {
        if (args[0] === 'for-each-ref') return { status: 0, stdout: `refs/heads/issue-811-coder-bad ${SHA_BRANCH}\n`, stderr: '' };
        if (args[0] === 'rev-parse') return { status: 0, stdout: `${SHA_BASE}\n`, stderr: '' };
        return { error: new Error('ETIMEDOUT'), status: null };
      },
    },
    {
      name: 'rev-list が非ゼロ終了',
      fn: (_cmd, args) => {
        if (args[0] === 'for-each-ref') return { status: 0, stdout: `refs/heads/issue-811-coder-bad ${SHA_BRANCH}\n`, stderr: '' };
        if (args[0] === 'rev-parse') return { status: 0, stdout: `${SHA_BASE}\n`, stderr: '' };
        return { status: 128, stdout: '', stderr: 'fatal: bad revision' };
      },
    },
    {
      name: 'rev-list が非整数を返す',
      fn: (_cmd, args) => {
        if (args[0] === 'for-each-ref') return { status: 0, stdout: `refs/heads/issue-811-coder-bad ${SHA_BRANCH}\n`, stderr: '' };
        if (args[0] === 'rev-parse') return { status: 0, stdout: `${SHA_BASE}\n`, stderr: '' };
        return { status: 0, stdout: 'NaN\n', stderr: '' };
      },
    },
  ];

  for (const tc of cases) {
    const result = inspectLocalBranchForWorktreeRetry({
      workspace: '/tmp/ws',
      branchName: 'issue-811-coder-bad',
      baseBranch: 'dev',
      spawnSyncFn: tc.fn,
    });
    assert.equal(result.status, 'unknown', `${tc.name} は unknown になること`);
  }
});

test('ensureMonitorRunning: 稼働中記録・lease一致・ペイン一致・状態一致の全条件を検証し、不整合は MONITOR_NOT_RUNNING で拒否する', () => {
  const baseActive = {
    schemaVersion: 1,
    instanceId: 'inst-1',
    pid: process.pid,
    sessionId: 'sess-1',
    paneId: '7',
    activatedNonce: 'n1',
  };
  const baseSignal = {
    schemaVersion: 1,
    state: 'active',
    sessionId: 'sess-1',
    nonce: 'n1',
    paneId: '7',
    reason: 'resume',
  };
  const runGuard = (overrides = {}) => ensureMonitorRunning('/tmp/ws', {
    env: { WEZTERM_PANE: '7' },
    readActiveMonitorFn: () => baseActive,
    isResidentLeaseLiveFn: () => true,
    readResidentLeaseFn: () => ({ instanceId: 'inst-1', pid: process.pid }),
    readActivationSignalFn: () => baseSignal,
    ...overrides,
  });

  // 全一致なら通過
  assert.doesNotThrow(() => runGuard());

  // 1. activeMonitor 不在（25秒待機中 / 非配送 msg-poll）
  assert.throws(() => runGuard({ readActiveMonitorFn: () => null }), { code: 'MONITOR_NOT_RUNNING' });
  // 2. lease 死亡 / 非配送 instanceId 不一致
  assert.throws(() => runGuard({ isResidentLeaseLiveFn: () => false }), { code: 'MONITOR_NOT_RUNNING' });
  assert.throws(() => runGuard({ readResidentLeaseFn: () => ({ instanceId: 'other-inst', pid: process.pid }) }), { code: 'MONITOR_NOT_RUNNING' });
  // 3. 強制終了の残骸（ペイン不一致）
  assert.throws(() => runGuard({ env: { WEZTERM_PANE: '99' } }), { code: 'MONITOR_NOT_RUNNING' });
  // 4. 切替済み（standby）または新合図と nonce 不一致（残骸 / 待機中）
  assert.throws(() => runGuard({ readActivationSignalFn: () => ({ ...baseSignal, state: 'standby', reason: 'switch-away' }) }), { code: 'MONITOR_NOT_RUNNING' });
  assert.throws(() => runGuard({ readActivationSignalFn: () => ({ ...baseSignal, nonce: 'n2' }) }), { code: 'MONITOR_NOT_RUNNING' });
  // 5. 生死判定不能例外はそのままフェイルクローズ
  assert.throws(() => runGuard({
    isResidentLeaseLiveFn: () => { const e = new Error('endpoint unknown'); e.code = 'LIVENESS_UNKNOWN'; throw e; },
  }), { code: 'LIVENESS_UNKNOWN' });
});

test('CLI: 監視未稼働または生死判定不能のときは監視ガードで拒否され、後続処理へ進まず worktree を作らない', () => {
  ensureGitTemplate();
  for (const state of ['down', 'unknown']) {
    const dir = tempDirScope.mkdtemp('ghm-spawn-no-mon-');
    const ws = path.join(dir, 'ws');
    fs.cpSync(gitTemplate, ws, { recursive: true });
    readStateLib.initializeState(ws, 'orchestrator', { sessionId: TEST_SESSION_ID });

    const r = spawnSync(process.execPath, [
      '--require', FAST_CLI_PRELOAD,
      SCRIPT,
      '--skill', 'gh-maestro-coder',
      '--issue', '5',
      '--description', 'implement',
      '--repo', 'owner/repo',
      '--workspace', ws,
      '--session-id', TEST_SESSION_ID,
      '--short-prompt', 'do work',
    ], {
      encoding: 'utf8',
      env: { ...process.env, GHM_TEST_MONITOR_STATE: state, GHM_TEST_ISOLATE_DOWNSTREAM: '1' },
    });

    assert.equal(r.status, 1, `monitor=${state} で拒否されること: stderr=${r.stderr}`);
    const expectedCode = state === 'down' ? /\[MONITOR_NOT_RUNNING\]/ : /\[LIVENESS_UNKNOWN\]/;
    assert.match(r.stderr, expectedCode, '監視確認による拒否コードが出力されること');
    assert.doesNotMatch(r.stderr, /PASSED_MONITOR_GUARD/, '監視ガードより後ろへ進まないこと');
    assert.equal(fs.existsSync(path.join(ws, '.gh-maestro', 'worktrees')), false, 'worktree を作らない');
  }

  // 監視ガードを通過した場合は隔離した下流（PASSED_MONITOR_GUARD）まで到達することを対照確認
  const passDir = tempDirScope.mkdtemp('ghm-spawn-pass-mon-');
  const passWs = path.join(passDir, 'ws');
  fs.cpSync(gitTemplate, passWs, { recursive: true });
  readStateLib.initializeState(passWs, 'orchestrator', { sessionId: TEST_SESSION_ID });
  const passRes = spawnSync(process.execPath, [
    '--require', FAST_CLI_PRELOAD,
    SCRIPT,
    '--skill', 'gh-maestro-coder',
    '--issue', '5',
    '--description', 'implement',
    '--repo', 'owner/repo',
    '--workspace', passWs,
    '--session-id', TEST_SESSION_ID,
    '--short-prompt', 'do work',
  ], {
    encoding: 'utf8',
    env: { ...process.env, GHM_TEST_ISOLATE_DOWNSTREAM: '1' },
  });
  assert.match(passRes.stderr, /PASSED_MONITOR_GUARD/, '監視稼働時はガードを通過して下流へ進むこと');
});
