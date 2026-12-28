'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync, spawn } = require('child_process');
const processLiveness = require('../../scripts/shared/process-liveness');
const { killProcessTree } = require('../../scripts/shared/kill-tree');
const stopWorkerCli = require('../../scripts/stop-worker');
const { cleanSpawnEnv } = require('../_spawn-env');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'stop-worker.js');

// 停止対象の実プロセスツリーとtaskkill境界は実際に通す。一方、子CLI内部の
// 起動時刻取得は、親テストが対象PIDについて一度だけ取得した値を環境経由で
// 渡して再利用する。これによりWMIのプロセス起動コストを削減しつつ、通常系は
// 実PIDの起動時刻一致、拒否系は同じ実PIDと過去時刻の不一致を検証できる。
const TEST_START_TIME_ENV = 'GHM_TEST_WORKER_START_TIME';
const FAST_WORKER_CLI_PRELOAD = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-stop-worker-preload-'));
  const file = path.join(dir, 'preload.js');
  const childProcessPath = require.resolve('../../scripts/shared/child-process');
  const source = [
    "'use strict';",
    "const fs = require('fs');",
    'const realReadFileSync = fs.readFileSync;',
    'fs.readFileSync = (file, ...args) => {',
    "  if (/^\\/proc\\/\\d+\\/stat$/.test(String(file)) && !process.env.GHM_TEST_WORKER_START_TIME) {",
    "    throw new Error('test fixture: process start time unavailable');",
    '  }',
    '  return realReadFileSync(file, ...args);',
    '};',
    `const childProcess = require(${JSON.stringify(childProcessPath)});`,
    'const realExecSync = childProcess.execSync;',
    'const isAlive = (pid) => {',
    '  try { process.kill(Number(pid), 0); return true; }',
    "  catch (e) { return e && e.code !== 'ESRCH'; }",
    '};',
    'childProcess.execSync = (command, opts) => {',
    "  if (String(command).includes('Get-CimInstance Win32_Process')) {",
    '    const match = /ProcessId=(\\d+)/.exec(String(command));',
    '    const startTime = process.env.GHM_TEST_WORKER_START_TIME;',
    '    return match && startTime && isAlive(Number(match[1])) ? `${startTime}\\n` : "";',
    '  }',
    '  return realExecSync(command, opts);',
    '};',
  ].join('\n');
  fs.writeFileSync(file, source, 'utf8');
  process.once('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return file;
})();

function run(args, env = {}) {
  const workspaceIndex = args.indexOf('--workspace');
  const workspace = workspaceIndex >= 0 ? args[workspaceIndex + 1] : undefined;
  return spawnSync(process.execPath, ['-r', FAST_WORKER_CLI_PRELOAD, SCRIPT, ...args], {
    encoding: 'utf8',
    env: {
      ...cleanSpawnEnv(),
      ...(workspace ? { GH_MAESTRO_RUNTIME_DIR: path.join(workspace, '.test-runtime') } : {}),
      ...env,
    },
  });
}
function isProcessAlive(pid) {
  try { process.kill(Number(pid), 0); return true; }
  catch (error) { return error && error.code !== 'ESRCH'; }
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-maestro-test-stop-'));
  try { return fn(dir); } finally {
    // fixtureプロセスのcwdをdirへ固定しているため、Windowsではkill直後の
    // current-directoryハンドル解放がrmdirより遅れることがある。bounded retryで
    // teardownを同期し、失敗を次のテストへ持ち越さない。
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

/**
 * 実際のワーカー構造（親プロセス＋子プロセス）を模したプロセスツリーを起動する。
 * 親プロセス（シム役）の下に子プロセス（エージェント役）がぶら下がる木構造を作る。
 */
function spawnProcessTree(dir, workerName, claimLiveness = true) {
  const childInfoFile = path.join(dir, `child-pid-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`);
  const livenessPath = require.resolve('../../scripts/shared/process-liveness');
  const ownerSetup = claimLiveness
    ? `const liveness = require(${JSON.stringify(livenessPath)}); const ref = liveness.captureSelf({ workspace: process.env.GH_MAESTRO_WORKSPACE, kind: 'worker', name: process.env.GHM_TEST_WORKER_NAME });`
    : '';
  const parent = spawn(process.execPath, ['-e', `
    const { spawn } = require('child_process');
    const fs = require('fs');
    ${ownerSetup}
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore', windowsHide: true });
    const info = ${claimLiveness ? "JSON.stringify({ ...liveness.writeRef({}, ref), childPid: child.pid })" : "JSON.stringify({ childPid: child.pid })"};
    fs.writeFileSync(process.argv[1], info, 'utf8');
    setInterval(() => {}, 1000);
  `, childInfoFile], {
    cwd: dir,
    detached: true,
    env: {
      ...cleanSpawnEnv(),
      GH_MAESTRO_WORKSPACE: dir,
      GH_MAESTRO_RUNTIME_DIR: path.join(dir, '.test-runtime'),
      GHM_TEST_WORKER_NAME: workerName,
    },
    stdio: 'ignore',
    windowsHide: true,
  });

  const parentPid = parent.pid;
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(childInfoFile) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  if (!fs.existsSync(childInfoFile)) {
    try { killProcessTree(parentPid); } catch {}
    throw new Error('子プロセスの起動・PID取得に失敗しました');
  }
  const processRecord = JSON.parse(fs.readFileSync(childInfoFile, 'utf8'));
  return { parentPid, childPid: processRecord.childPid, processRecord };
}

test('stop-worker: --help と -h はUsageを表示して終了コード0（必須の項目を含む）', () => {
  for (const flag of ['--help', '-h']) {
    const r = run([flag]);
    assert.equal(r.status, 0, flag);
    assert.match(r.stdout, /Usage: node stop-worker\.js/, flag);
    assert.match(r.stdout, /<workerName>/, flag);
    assert.match(r.stdout, /--issue/, flag);
    assert.match(r.stdout, /--skill/, flag);
  }
});

test('killProcessTree: Windowsでtaskkillが自然終了を報告しても全PID停止後は成功する', () => {
  const calls = [];
  const spawnSyncFn = (command, args) => {
    calls.push({ command, args });
    if (command === 'powershell') return { status: 0, stdout: JSON.stringify([
      { pid: 7101, parentPid: 1, startedAt: '639000000000000500' },
      { pid: 7102, parentPid: 7101, startedAt: '639000000000000600' },
    ]), stderr: '' };
    if (command === 'taskkill') return { status: 1, stdout: '', stderr: 'process already exited' };
    throw new Error(`unexpected command: ${command}`);
  };

  const result = killProcessTree(7101, {
    platform: 'win32',
    spawnSyncFn,
    hasNotExitedFn: () => false,
    timeoutMs: 5,
    pollIntervalMs: 1,
    sleepFn: () => {},
  });

  assert.deepEqual(result, { ok: true, pids: [7101, 7102] });
  assert.deepEqual(calls.map(({ command }) => command), ['powershell', 'taskkill']);
});

test('killProcessTree: Windowsでtaskkill成功後も子PIDが残れば期限超過として例外になる', () => {
  const spawnSyncFn = (command) => {
    if (command === 'powershell') return { status: 0, stdout: JSON.stringify([
      { pid: 7201, parentPid: 1, startedAt: '639000000000000500' },
      { pid: 7202, parentPid: 7201, startedAt: '639000000000000600' },
    ]), stderr: '' };
    if (command === 'taskkill') return { status: 0, stdout: '', stderr: 'taskkill warning' };
    throw new Error(`unexpected command: ${command}`);
  };

  assert.throws(() => killProcessTree(7201, {
    platform: 'win32',
    spawnSyncFn,
    hasNotExitedFn: (pid) => pid === 7202,
    timeoutMs: 5,
    pollIntervalMs: 1,
    sleepFn: () => {},
  }), (error) => {
    assert.match(error.message, /残存PID: 7202/);
    assert.match(error.message, /taskkill: taskkill warning/);
    return true;
  });
});

test('killProcessTree: Unixでもプロセスグループと子孫PIDを停止確認し、子PID残存時は例外になる', () => {
  const signals = [];
  const spawnSyncFn = (command) => {
    if (command === 'ps') {
      return {
        status: 0,
        stdout: '7301 0 7301\n7302 7301 7301\n7303 7302 7301\n',
        stderr: '',
      };
    }
    throw new Error(`unexpected command: ${command}`);
  };

  assert.throws(() => killProcessTree(7301, {
    platform: 'linux',
    spawnSyncFn,
    killFn: (pid, signal) => signals.push([pid, signal]),
    hasNotExitedFn: (pid) => pid === 7302,
    timeoutMs: 5,
    pollIntervalMs: 1,
    sleepFn: () => {},
  }), /残存PID: 7302/);
  assert.deepEqual(signals, [[-7301, 'SIGTERM'], [7301, 'SIGTERM']]);
});

test('killProcessTree: Unixのプロセス列挙不能時は成功へ縮退しない', () => {
  assert.throws(() => killProcessTree(7401, {
    platform: 'linux',
    spawnSyncFn: () => ({ status: null, error: new Error('ps unavailable') }),
    killFn: () => { throw new Error('kill must not be called'); },
    timeoutMs: 5,
    sleepFn: () => {},
  }), /Unixプロセスツリーの列挙に失敗しました/);
});

test('stop-worker: killProcessTreeの停止確認失敗はCLI境界で非0 statusになる', () => {
  const errors = [];
  const status = stopWorkerCli.main(['test-worker', '--workspace', process.cwd()], {
    stopWorkerProcessFn: () => { throw new Error('子プロセスの停止確認に失敗しました'); },
    errorFn: (message) => errors.push(message),
  });

  assert.equal(status, 1);
  assert.deepEqual(errors, ['stop-worker: 子プロセスの停止確認に失敗しました']);
});

test('stop-worker: 引数なしはUsageエラーで終了コード1', () => {
  const r = run([]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Usage: node stop-worker\.js/);
});

test('stop-worker: workerName位置引数と〈--issue+--skill〉の併用はエラー終了する', () => {
  const r = run(['issue-5-x', '--issue', '5', '--skill', 'gh-maestro-coder']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /併用できません/);
});

test('stop-worker: 余剰な位置引数はエラー終了する', () => {
  const r = run(['issue-5-x', 'extra']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /予期しない位置引数/);
});

test('stop-worker: 未知のフラグはエラー終了する', () => {
  const r = run(['issue-5-x', '--bogus']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /未知のフラグ/);
});

test('stop-worker: --issue のみ（--skill 欠落）はUsageエラーで終了コード1', () => {
  const r = run(['--issue', '5']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Usage: node stop-worker\.js/);
});

test('stop-worker: workers.json 不在時はエラー終了する', () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, '.gh-maestro'), { recursive: true });
    const r = run(['issue-1-x', '--workspace', dir]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /workers\.json が見つかりません/);
  });
});

test('stop-worker: 対象ワーカーエントリ不在時はエラー終了する', () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, '.gh-maestro'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.gh-maestro', 'workers.json'),
      JSON.stringify({ 'other-worker': { pid: 1234 } }),
      'utf8'
    );
    const r = run(['target-worker', '--workspace', dir]);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /見つかりません/);
  });
});

test('stop-worker: プロセスが既に停止している場合は終了コード0で正常終了する', () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, '.gh-maestro'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.gh-maestro', 'workers.json'),
      JSON.stringify({ 'stopped-worker': { pid: 999999999, startTime: '2026-01-01T00:00:00.000Z' } }),
      'utf8'
    );
    const r = run(['stopped-worker', '--workspace', dir]);
    assert.equal(r.status, 0);
    assert.match(r.stderr, /既に停止しています/);
  });
});

test('stop-worker: 正常系: 同一性が一致するプロセスツリー（親＋子）を停止し、worktreeとworkers.jsonを保持する', () => {
  withTempDir((dir) => {
    const worktreeDir = path.join(dir, '.gh-maestro', 'worktrees', 'test-worker');
    fs.mkdirSync(worktreeDir, { recursive: true });
    fs.writeFileSync(path.join(worktreeDir, 'sample.txt'), 'hello', 'utf8');

    // 親子関係を持つプロセスツリーを起動
    const { parentPid, childPid, processRecord } = spawnProcessTree(dir, 'test-worker');
    assert.ok(parentPid > 0);
    assert.ok(childPid > 0);

    try {
      fs.writeFileSync(
        path.join(dir, '.gh-maestro', 'workers.json'),
        JSON.stringify({
          'test-worker': {
            ...processRecord,
            issue: 10,
            skill: 'gh-maestro-coder',
          },
        }),
        'utf8'
      );

      const r = run(['test-worker', '--workspace', dir]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /終了しました/);

      // 親プロセスだけでなく配下の子プロセスまで終了していることを検証（プロセスツリー全体の停止）
      assert.equal(isProcessAlive(parentPid), false, '親プロセスが終了していること');
      assert.equal(isProcessAlive(childPid), false, '子プロセス（配下のエージェント）が終了していること');

      // worktreeディレクトリと中身が残っていることを確認
      assert.ok(fs.existsSync(worktreeDir), 'worktreeディレクトリが残っていること');
      assert.ok(fs.existsSync(path.join(worktreeDir, 'sample.txt')), 'worktree内のファイルが残っていること');

      // workers.json のエントリが残っていることを確認
      const workers = JSON.parse(fs.readFileSync(path.join(dir, '.gh-maestro', 'workers.json'), 'utf8'));
      assert.ok('test-worker' in workers, 'workers.jsonにエントリが残っていること');
    } finally {
      try { killProcessTree(parentPid); } catch {}
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  });
});

test('stop-worker: endpointは生存中でもinstanceId不一致なら停止せずdeadとして扱う', () => {
  withTempDir((dir) => {
    const worktreeDir = path.join(dir, '.gh-maestro', 'worktrees', 'mismatch-worker');
    fs.mkdirSync(worktreeDir, { recursive: true });

    // 親子関係を持つプロセスツリーを起動
    const { parentPid, childPid, processRecord } = spawnProcessTree(dir, 'mismatch-worker');
    assert.ok(parentPid > 0);
    assert.ok(childPid > 0);

    try {
      // 同じresource endpointを指す別世代のinstanceIdを登録する。
      const mismatchedInstanceId = processLiveness.newInstanceId();

      fs.writeFileSync(
        path.join(dir, '.gh-maestro', 'workers.json'),
        JSON.stringify({
          'mismatch-worker': {
            ...processRecord,
            instanceId: mismatchedInstanceId,
            issue: 20,
            skill: 'gh-maestro-coder',
          },
        }),
        'utf8'
      );

      const r = run(['mismatch-worker', '--workspace', dir]);
      assert.equal(r.status, 0, '同一性不一致はdeadとして扱い、停止せず正常終了する');
      assert.match(r.stderr, /既に停止しています/);

      // 親・子ともに kill されず生存し続けていることを検証（巻き添え防止の検証）
      assert.equal(isProcessAlive(parentPid), true, '同一性不一致の親プロセスはkillされず生存し続けること');
      assert.equal(isProcessAlive(childPid), true, '同一性不一致の子プロセスはkillされず生存し続けること');

      // worktree と workers.json も残っていること
      assert.ok(fs.existsSync(worktreeDir), 'worktreeディレクトリが残っていること');
      const workers = JSON.parse(fs.readFileSync(path.join(dir, '.gh-maestro', 'workers.json'), 'utf8'));
      assert.ok('mismatch-worker' in workers, 'workers.jsonにエントリが残っていること');
    } finally {
      try { killProcessTree(parentPid); } catch {}
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  });
});

test('stop-worker: PR1形式でPIDが存在しても持ち主なしとして扱い、そのPIDをkillしない', () => {
  withTempDir((dir) => {
    const worktreeDir = path.join(dir, '.gh-maestro', 'worktrees', 'unknown-start-time-worker');
    fs.mkdirSync(worktreeDir, { recursive: true });

    const { parentPid, childPid } = spawnProcessTree(dir, 'unknown-start-time-worker', false);
    assert.ok(parentPid > 0);
    assert.ok(childPid > 0);

    try {
      fs.writeFileSync(
        path.join(dir, '.gh-maestro', 'workers.json'),
        JSON.stringify({
          'unknown-start-time-worker': {
            pid: parentPid,
            startTime: '2025-01-01T00:00:00.000Z',
            issue: 21,
            skill: 'gh-maestro-coder',
          },
        }),
        'utf8'
      );

      const r = run(['unknown-start-time-worker', '--workspace', dir]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /旧形式の記録を持ち主なしとして扱いました/);

      // 旧形式のPIDは再利用されうるので、持ち主なしとして扱い kill しない。
      assert.equal(isProcessAlive(parentPid), true, '旧形式記録のPIDの親プロセスはkillされず生存し続けること');
      assert.equal(isProcessAlive(childPid), true, '旧形式記録のPIDの子プロセスはkillされず生存し続けること');
    } finally {
      try { killProcessTree(parentPid); } catch {}
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  });
});

test('stop-worker: 〈--issue + --skill〉指定で解決して停止できる', () => {
  withTempDir((dir) => {
    const { parentPid, childPid, processRecord } = spawnProcessTree(dir, 'issue-30-coder');
    try {
      fs.mkdirSync(path.join(dir, '.gh-maestro'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.gh-maestro', 'workers.json'),
        JSON.stringify({
          'issue-30-coder': {
            ...processRecord,
            issue: 30,
            skill: 'gh-maestro-coder',
          },
        }),
        'utf8'
      );

      const r = run(['--issue', '30', '--skill', 'gh-maestro-coder', '--workspace', dir]);
      assert.equal(r.status, 0);
      assert.equal(isProcessAlive(parentPid), false, '親プロセスが終了していること');
      assert.equal(isProcessAlive(childPid), false, '子プロセスが終了していること');
    } finally {
      try { killProcessTree(parentPid); } catch {}
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  });
});
