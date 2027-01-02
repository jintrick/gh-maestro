'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { markOrchestratorSession, markerPath } = require('../scripts/orchestrator-stop-hook');
const { main } = require('../scripts/orchestrator-resume-hook');
const {
  activationSignalPath,
  readActivationSignal,
  writeActivationSignal,
  writeActiveMonitor,
} = require('../scripts/shared/monitor-activation');
const { withTempDir } = require('../scripts/shared/temp-directory');

function createHarness(root) {
  const workspace = path.join(root, 'workspace');
  const runtimeRoot = path.join(root, 'runtime');
  fs.mkdirSync(workspace, { recursive: true });
  const stdout = [];
  const stderr = [];
  const run = (argv, { stdinText = '', isTTY = false, env = {} } = {}) => {
    stdout.length = 0;
    stderr.length = 0;
    const code = main(argv, {
      env: { CLAUDE_PROJECT_DIR: workspace, ...env },
      resolveWorkspaceFn: (value) => (value ? path.resolve(value) : null),
      runtimeRoot,
      isStdinTTY: () => isTTY,
      readStdinFn: () => stdinText,
      writeStdoutFn: (v) => stdout.push(v),
      writeStderrFn: (v) => stderr.push(v),
    });
    return { code, stdout: stdout.join(''), stderr: stderr.join('') };
  };
  return { workspace, runtimeRoot, run };
}

test('orchestrator セッションの /resume では stdout 無出力で state=active, reason=resume の合図を書く', () => {
  withTempDir('ghm-resume-hook-', (root) => {
    const { workspace, runtimeRoot, run } = createHarness(root);
    markOrchestratorSession(workspace, 'sess-1', { runtimeRoot });

    const res = run([], {
      stdinText: JSON.stringify({ session_id: 'sess-1', cwd: workspace }),
      env: { WEZTERM_PANE: '42' },
    });

    assert.equal(res.code, 0);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
    const signal = readActivationSignal(activationSignalPath(workspace, runtimeRoot));
    assert.equal(signal.state, 'active');
    assert.equal(signal.sessionId, 'sess-1');
    assert.equal(signal.reason, 'resume');
    assert.equal(signal.paneId, '42');
    assert.ok(typeof signal.nonce === 'string' && signal.nonce.length > 0);
  });
});

test('稼働中または settle 待機中の同じペインで別セッションへ切り替えたときだけ switch-away を書く', () => {
  withTempDir('ghm-resume-hook-switch-', (root) => {
    const { workspace, runtimeRoot, run } = createHarness(root);
    markOrchestratorSession(workspace, 'sess-orch', { runtimeRoot });

    writeActiveMonitor(workspace, {
      instanceId: 'inst-1',
      pid: process.pid,
      sessionId: 'sess-orch',
      paneId: '42',
      activatedNonce: null,
      runtimeRoot,
    });

    // 別ペインの切替では合図を書かない
    const otherPane = run([], {
      stdinText: JSON.stringify({ session_id: 'sess-other', cwd: workspace }),
      env: { WEZTERM_PANE: '99' },
    });
    assert.equal(otherPane.code, 0);
    assert.equal(fs.existsSync(activationSignalPath(workspace, runtimeRoot)), false);

    // 稼働中と同じペインの切替では standby / switch-away を書く
    const samePaneActive = run([], {
      stdinText: JSON.stringify({ session_id: 'sess-other', cwd: workspace }),
      env: { WEZTERM_PANE: '42' },
    });
    assert.equal(samePaneActive.code, 0);
    assert.equal(samePaneActive.stdout, '');
    const sig1 = readActivationSignal(activationSignalPath(workspace, runtimeRoot));
    assert.equal(sig1.state, 'standby');
    assert.equal(sig1.reason, 'switch-away');
    assert.equal(sig1.paneId, '42');

    // activeMonitor が無くても、settle 待機中（signal.state === 'active'）の同ペイン切替なら switch-away を書く
    const workspace2 = path.join(root, 'workspace2');
    const runtimeRoot2 = path.join(root, 'runtime2');
    fs.mkdirSync(workspace2, { recursive: true });
    markOrchestratorSession(workspace2, 'sess-orch', { runtimeRoot: runtimeRoot2 });
    writeActivationSignal(workspace2, {
      state: 'active',
      sessionId: 'sess-orch',
      reason: 'resume',
      paneId: '7',
      runtimeRoot: runtimeRoot2,
    });
    const samePaneSettling = main([], {
      env: { CLAUDE_PROJECT_DIR: workspace2, WEZTERM_PANE: '7' },
      resolveWorkspaceFn: (v) => (v ? path.resolve(v) : null),
      runtimeRoot: runtimeRoot2,
      isStdinTTY: () => false,
      readStdinFn: () => JSON.stringify({ session_id: 'sess-clear', cwd: workspace2 }),
      writeStdoutFn: () => {},
      writeStderrFn: () => {},
    });
    assert.equal(samePaneSettling, 0);
    const sig2 = readActivationSignal(activationSignalPath(workspace2, runtimeRoot2));
    assert.equal(sig2.state, 'standby');
    assert.equal(sig2.reason, 'switch-away');
    assert.equal(sig2.paneId, '7');
  });
});

test('ワーカー会話（GH_MAESTRO_WORKER）は WEZTERM_PANE が同じでも合図を書かない', () => {
  withTempDir('ghm-resume-hook-worker-', (root) => {
    const { workspace, runtimeRoot, run } = createHarness(root);
    markOrchestratorSession(workspace, 'sess-orch', { runtimeRoot });
    writeActiveMonitor(workspace, {
      instanceId: 'inst-1',
      pid: process.pid,
      sessionId: 'sess-orch',
      paneId: '42',
      activatedNonce: null,
      runtimeRoot,
    });

    const res = run([], {
      stdinText: JSON.stringify({ session_id: 'sess-worker', cwd: workspace }),
      env: { WEZTERM_PANE: '42', GH_MAESTRO_WORKER: 'issue-878-coder-impl' },
    });
    assert.equal(res.code, 0);
    assert.equal(res.stdout, '');
    assert.equal(fs.existsSync(activationSignalPath(workspace, runtimeRoot)), false);
  });
});

test('/gh-maestro 未実行（記録なし）では起動シグナルを書かず終了コード 0', () => {
  withTempDir('ghm-resume-hook-no-record-', (root) => {
    const { workspace, runtimeRoot, run } = createHarness(root);
    const signalFile = activationSignalPath(workspace, runtimeRoot);

    const noRecord = run([], { stdinText: JSON.stringify({ session_id: 'sess-1', cwd: workspace }) });
    assert.equal(noRecord.code, 0);
    assert.equal(noRecord.stdout, '');
    assert.equal(fs.existsSync(signalFile), false);
  });
});

test('orchestrator セッション記録が破損している場合は修復せず終了コード 1 を返す', () => {
  for (const broken of ['{invalid json', JSON.stringify({ schemaVersion: 1 })]) {
    withTempDir('ghm-resume-hook-corrupt-', (root) => {
      const { workspace, runtimeRoot, run } = createHarness(root);
      const file = markerPath(workspace, runtimeRoot);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, broken, 'utf8');

      const res = run([], { stdinText: JSON.stringify({ session_id: 'sess-1', cwd: workspace }) });
      assert.equal(res.code, 1);
      assert.equal(res.stdout, '');
      assert.notEqual(res.stderr, '');
      assert.equal(fs.readFileSync(file, 'utf8'), broken);
    });
  }
});

test('--help は終了コード 0、TTY 入力は終了コード 1 を返す', () => {
  withTempDir('ghm-resume-hook-cli-', (root) => {
    const { run } = createHarness(root);
    const help = run(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage:/);

    const tty = run([], { isTTY: true });
    assert.equal(tty.code, 1);
    assert.notEqual(tty.stderr, '');
  });
});
