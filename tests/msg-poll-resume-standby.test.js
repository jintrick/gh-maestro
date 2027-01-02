'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const msgPoll = require('../scripts/msg-poll');
const { markOrchestratorSession } = require('../scripts/orchestrator-stop-hook');
const { writeActivationSignal, activationSignalPath } = require('../scripts/shared/monitor-activation');
const { recordOrchestratorSession } = require('../scripts/gh-maestro-session-hook');
const { withTempDir } = require('../scripts/shared/temp-directory');

test('gh-maestro を使っていないプロジェクト（workspace 解決不可）では --plugin-monitor は無出力で終了コード 0', () => {
  const os = require('node:os');
  const res = msgPoll.main(['orchestrator', '--workspace', os.homedir(), '--plugin-monitor']);
  assert.equal(res.code, 0);
  assert.deepEqual(res.lines, []);
  assert.deepEqual(res.errLines, []);
  assert.equal(res.scanOnce, null);
});

test('/gh-maestro 未実行または非 orchestrator セッションでは standby に留まり active 化しない', () => {
  withTempDir('ghm-standby-', (root) => {
    const workspace = path.join(root, 'ws');
    const runtimeRoot = path.join(root, 'rt');
    fs.mkdirSync(workspace, { recursive: true });

    const beforeInit = msgPoll.evaluateActivationStep({
      workspace,
      claudeSessionId: 'sess-other',
      paneId: '1',
      initialNonce: null,
      runtimeRoot,
    });
    assert.equal(beforeInit.activated, false);

    markOrchestratorSession(workspace, 'sess-orch', { runtimeRoot });
    const nonOrch = msgPoll.evaluateActivationStep({
      workspace,
      claudeSessionId: 'sess-other',
      paneId: '1',
      initialNonce: null,
      runtimeRoot,
    });
    assert.equal(nonOrch.activated, false);
  });
});

test('claude --resume 経路（CLAUDE_CODE_SESSION_ID 一致）では settle 待機なしで即座に active 化する', () => {
  withTempDir('ghm-direct-resume-', (root) => {
    const workspace = path.join(root, 'ws');
    const runtimeRoot = path.join(root, 'rt');
    fs.mkdirSync(workspace, { recursive: true });
    markOrchestratorSession(workspace, 'sess-orch', { runtimeRoot });

    const res = msgPoll.evaluateActivationStep({
      workspace,
      claudeSessionId: 'sess-orch',
      paneId: '1',
      initialNonce: null,
      runtimeRoot,
      resumeSettleMs: 25000,
    });
    assert.deepEqual(res, { activated: true, reason: 'direct', settleMs: 0 });
  });
});

test('会話 ID が変わった後の /gh-maestro では CLAUDE_CODE_SESSION_ID 不一致でも即座に active 化する', () => {
  withTempDir('ghm-session-switch-start-', (root) => {
    const workspace = path.join(root, 'ws');
    const runtimeRoot = path.join(root, 'rt');
    fs.mkdirSync(workspace, { recursive: true });

    const warning = recordOrchestratorSession(workspace, {
      isStdinTTY: () => false,
      readStdinFn: () => JSON.stringify({ session_id: 'sess-new', cwd: workspace }),
      markSessionFn: (ws, id) => markOrchestratorSession(ws, id, { runtimeRoot }),
      writeActivationSignalFn: (ws, params) => writeActivationSignal(ws, { ...params, runtimeRoot }),
      env: { WEZTERM_PANE: '7' },
    });
    assert.equal(warning, '');

    const res = msgPoll.evaluateActivationStep({
      workspace,
      claudeSessionId: 'sess-old',
      paneId: '7',
      initialNonce: null,
      runtimeRoot,
      resumeSettleMs: 25000,
    });
    assert.deepEqual(res, { activated: true, reason: 'session-start', settleMs: 0 });
  });
});

test('セッション内 /resume 経路では同ペインの待機 monitor だけが active 化し、settleMs が返る', () => {
  withTempDir('ghm-in-session-resume-', (root) => {
    const workspace = path.join(root, 'ws');
    const runtimeRoot = path.join(root, 'rt');
    fs.mkdirSync(workspace, { recursive: true });
    markOrchestratorSession(workspace, 'sess-orch', { runtimeRoot });

    const initial = writeActivationSignal(workspace, {
      sessionId: 'sess-orch',
      reason: 'session-start',
      paneId: '7',
      runtimeRoot,
      randomUUID: () => 'nonce-old',
    });
    assert.equal(initial.nonce, 'nonce-old');

    writeActivationSignal(workspace, {
      sessionId: 'sess-orch',
      reason: 'resume',
      paneId: '7',
      runtimeRoot,
      randomUUID: () => 'nonce-new',
    });

    const otherPane = msgPoll.evaluateActivationStep({
      workspace,
      claudeSessionId: 'sess-other',
      paneId: '99',
      initialNonce: 'nonce-old',
      runtimeRoot,
      resumeSettleMs: 25000,
    });
    assert.equal(otherPane.activated, false);

    const samePane = msgPoll.evaluateActivationStep({
      workspace,
      claudeSessionId: 'sess-other',
      paneId: '7',
      initialNonce: 'nonce-old',
      runtimeRoot,
      resumeSettleMs: 25000,
    });
    assert.deepEqual(samePane, { activated: true, reason: 'resume', settleMs: 25000 });
  });
});

test('waitForOrchestratorActivation は待機後に新しいシグナルを検知し、既存状態ファイルを削除しない', async () => {
  await withTempDir('ghm-wait-activation-', async (root) => {
    const workspace = path.join(root, 'ws');
    const runtimeRoot = path.join(root, 'rt');
    const workersFile = path.join(workspace, '.gh-maestro', 'workers.json');
    const targetFile = path.join(runtimeRoot, 'pr-monitor-target.json');
    fs.mkdirSync(path.dirname(workersFile), { recursive: true });
    fs.mkdirSync(runtimeRoot, { recursive: true });
    fs.writeFileSync(workersFile, '{"w":{"issue":1}}', 'utf8');
    fs.writeFileSync(targetFile, '{"issue":1}', 'utf8');

    let polls = 0;
    const result = await msgPoll.waitForOrchestratorActivation({
      workspace,
      claudeSessionId: 'sess-old',
      paneId: '7',
      runtimeRoot,
      pollMs: 1,
      resumeSettleMs: 50,
      sleepFn: async () => {
        polls += 1;
        if (polls === 2) {
          writeActivationSignal(workspace, {
            sessionId: 'sess-orch',
            reason: 'resume',
            paneId: '7',
            runtimeRoot,
          });
        }
      },
    });

    assert.equal(polls, 2);
    assert.deepEqual(result, { activated: true, reason: 'resume', settleMs: 50 });
    assert.equal(fs.readFileSync(workersFile, 'utf8'), '{"w":{"issue":1}}');
    assert.equal(fs.readFileSync(targetFile, 'utf8'), '{"issue":1}');
    assert.ok(fs.existsSync(activationSignalPath(workspace, runtimeRoot)));
  });
});
