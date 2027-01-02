'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { markOrchestratorSession, markerPath } = require('../scripts/orchestrator-stop-hook');
const { main } = require('../scripts/orchestrator-resume-hook');
const { activationSignalPath, readActivationSignal } = require('../scripts/shared/monitor-activation');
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

test('orchestrator セッションの /resume では stdout 無出力で reason=resume の起動シグナルを書く', () => {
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
    assert.equal(signal.sessionId, 'sess-1');
    assert.equal(signal.reason, 'resume');
    assert.equal(signal.paneId, '42');
    assert.ok(typeof signal.nonce === 'string' && signal.nonce.length > 0);
  });
});

test('非 orchestrator セッションまたは記録なしでは起動シグナルを書かず終了コード 0', () => {
  withTempDir('ghm-resume-hook-non-orch-', (root) => {
    const { workspace, runtimeRoot, run } = createHarness(root);
    const signalFile = activationSignalPath(workspace, runtimeRoot);

    const noRecord = run([], { stdinText: JSON.stringify({ session_id: 'sess-1', cwd: workspace }) });
    assert.equal(noRecord.code, 0);
    assert.equal(noRecord.stdout, '');
    assert.equal(fs.existsSync(signalFile), false);

    markOrchestratorSession(workspace, 'sess-1', { runtimeRoot });
    const otherSession = run([], { stdinText: JSON.stringify({ session_id: 'sess-other', cwd: workspace }) });
    assert.equal(otherSession.code, 0);
    assert.equal(otherSession.stdout, '');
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
