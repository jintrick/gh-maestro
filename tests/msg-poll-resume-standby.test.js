'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const msgPoll = require('../scripts/msg-poll');
const { markOrchestratorSession } = require('../scripts/orchestrator-stop-hook');
const { runResumeHook } = require('../scripts/orchestrator-resume-hook');
const {
  writeActivationSignal,
  activeMonitorPath,
  readActiveMonitor,
} = require('../scripts/shared/monitor-activation');
const { recordOrchestratorSession } = require('../scripts/gh-maestro-session-hook');
const { createPrMonitorTarget, writePrMonitorTarget, readPrMonitorTarget } = require('../scripts/shared/pr-monitor-target');
const { withTempDir } = require('../scripts/shared/temp-directory');

test('gh-maestro を使っていないプロジェクト（workspace 解決不可）では --plugin-monitor は無出力で終了コード 0', () => {
  const res = msgPoll.main(['orchestrator', '--workspace', os.homedir(), '--plugin-monitor']);
  assert.equal(res.code, 0);
  assert.deepEqual(res.lines, []);
  assert.deepEqual(res.errLines, []);
  assert.equal(res.scanOnce, null);
});

test('claude --resume 経路・会話 ID 変更後の /gh-maestro・セッション内 /resume 経路の活性化判定', () => {
  withTempDir('ghm-eval-activation-', (root) => {
    const workspace = path.join(root, 'ws');
    const runtimeRoot = path.join(root, 'rt');
    fs.mkdirSync(workspace, { recursive: true });

    // 未初期化では standby
    assert.equal(msgPoll.evaluateActivationStep({
      workspace,
      claudeSessionId: 'sess-other',
      paneId: '1',
      runtimeRoot,
    }).activated, false);

    markOrchestratorSession(workspace, 'sess-orch', { runtimeRoot });

    // claude --resume <O>: 直接一致で settleMs=0
    const direct = msgPoll.evaluateActivationStep({
      workspace,
      claudeSessionId: 'sess-orch',
      paneId: '1',
      runtimeRoot,
      resumeSettleMs: 25000,
    });
    assert.equal(direct.activated, true);
    assert.equal(direct.reason, 'direct');
    assert.equal(direct.settleMs, 0);

    // switch-away 後は allowDirectMatch=false となり直接一致で再稼働しない
    assert.equal(msgPoll.evaluateActivationStep({
      workspace,
      claudeSessionId: 'sess-orch',
      paneId: '1',
      allowDirectMatch: false,
      runtimeRoot,
    }).activated, false);

    // 会話 ID 変更後の /gh-maestro: session-start で settleMs=0
    const warning = recordOrchestratorSession(workspace, {
      isStdinTTY: () => false,
      readStdinFn: () => JSON.stringify({ session_id: 'sess-new', cwd: workspace }),
      markSessionFn: (ws, id) => markOrchestratorSession(ws, id, { runtimeRoot }),
      writeActivationSignalFn: (ws, params) => writeActivationSignal(ws, { ...params, runtimeRoot }),
      env: { WEZTERM_PANE: '7' },
    });
    assert.equal(warning, '');
    const switchedStart = msgPoll.evaluateActivationStep({
      workspace,
      claudeSessionId: 'sess-old',
      paneId: '7',
      allowDirectMatch: false,
      runtimeRoot,
      resumeSettleMs: 25000,
    });
    assert.equal(switchedStart.activated, true);
    assert.equal(switchedStart.reason, 'session-start');
    assert.equal(switchedStart.settleMs, 0);
  });
});

test('runPluginMonitorLifecycle: switch-away で停止後は直接一致で再稼働せず、新しい active 合図で再開し常に1つだけ動く', async () => {
  await withTempDir('ghm-lifecycle-switch-', async (root) => {
    const workspace = path.join(root, 'ws');
    const runtimeRoot = path.join(root, 'rt');
    fs.mkdirSync(workspace, { recursive: true });
    markOrchestratorSession(workspace, 'sess-orch', { runtimeRoot });

    const abort = new AbortController();
    let activeMonitors = 0;
    let maxConcurrentMonitors = 0;
    let starts = 0;
    let stops = 0;
    let tick = 0;
    let leaseReleased = 0;

    const lifecyclePromise = msgPoll.runPluginMonitorLifecycle({
      rawArgs: ['orchestrator', '--workspace', workspace, '--plugin-monitor'],
      workspace,
      claudeSessionId: 'sess-orch', // orchestrator-claude-session.json と一致したまま
      paneId: '7',
      runtimeRoot,
      pollMs: 1,
      resumeSettleMs: 2,
      signal: abort.signal,
      sleepFn: async () => {
        tick += 1;
        if (tick === 2) {
          // 稼働中に同ペインで別会話へ切替
          runResumeHook(
            { session_id: 'sess-other', cwd: workspace },
            { env: { CLAUDE_PROJECT_DIR: workspace, WEZTERM_PANE: '7' }, resolveWorkspaceFn: () => workspace, runtimeRoot },
          );
        } else if (tick === 6) {
          // switch-away 後しばらくしても直接一致で再稼働していないこと
          assert.equal(starts, 1);
          assert.equal(activeMonitors, 0);
          // 新しい active 合図（/resume）で再開
          runResumeHook(
            { session_id: 'sess-orch', cwd: workspace },
            { env: { CLAUDE_PROJECT_DIR: workspace, WEZTERM_PANE: '7' }, resolveWorkspaceFn: () => workspace, runtimeRoot },
          );
        } else if (tick === 12) {
          abort.abort();
        }
      },
      startMonitorFn: () => ({
        code: 0,
        errLines: [],
        lines: [],
        scanOnce: () => {},
        intervalMs: 1000,
        workspace,
        residentIdentity: { pid: process.pid },
        residentInstanceId: `inst-${starts + 1}`,
        residentLease: { release: () => { leaseReleased += 1; } },
      }),
      registerProcessFn: () => {},
      lifecycleCleanupFn: () => {},
      runPluginMonitorFn: () => {
        starts += 1;
        activeMonitors += 1;
        maxConcurrentMonitors = Math.max(maxConcurrentMonitors, activeMonitors);
        return {
          stop: async () => {
            stops += 1;
            activeMonitors -= 1;
          },
        };
      },
    });

    await lifecyclePromise;
    assert.equal(starts, 2);
    assert.equal(stops, 2);
    assert.equal(maxConcurrentMonitors, 1);
    assert.equal(leaseReleased, 2);
    assert.equal(readActiveMonitor(activeMonitorPath(workspace, runtimeRoot)), null);
  });
});

test('runPluginMonitorLifecycle: /resume 直後の settle 待機中に hook が switch-away を書いたら監視を始めない', async () => {
  await withTempDir('ghm-settle-switch-away-', async (root) => {
    const workspace = path.join(root, 'ws');
    const runtimeRoot = path.join(root, 'rt');
    fs.mkdirSync(workspace, { recursive: true });
    markOrchestratorSession(workspace, 'sess-orch', { runtimeRoot });

    const abort = new AbortController();
    let monitorStarted = 0;
    let tick = 0;

    // 最初は非 orchestrator で起動し、/resume で settle に入る
    writeActivationSignal(workspace, {
      state: 'active',
      sessionId: 'sess-orch',
      reason: 'resume',
      paneId: '7',
      runtimeRoot,
    });

    await msgPoll.runPluginMonitorLifecycle({
      rawArgs: ['orchestrator', '--workspace', workspace, '--plugin-monitor'],
      workspace,
      claudeSessionId: 'sess-other',
      paneId: '7',
      runtimeRoot,
      pollMs: 1,
      resumeSettleMs: 5,
      signal: abort.signal,
      sleepFn: async () => {
        tick += 1;
        if (tick === 2) {
          // settle 待機中に hook 経由で別会話へ切替
          runResumeHook(
            { session_id: 'sess-clear', cwd: workspace },
            { env: { CLAUDE_PROJECT_DIR: workspace, WEZTERM_PANE: '7' }, resolveWorkspaceFn: () => workspace, runtimeRoot },
          );
        } else if (tick === 10) {
          abort.abort();
        }
      },
      startMonitorFn: () => ({
        code: 0,
        errLines: [],
        lines: [],
        scanOnce: () => {},
        intervalMs: 1000,
        workspace,
        residentIdentity: { pid: process.pid },
        residentInstanceId: 'inst-settle',
        residentLease: { release: () => {} },
      }),
      registerProcessFn: () => {},
      lifecycleCleanupFn: () => {},
      runPluginMonitorFn: () => {
        monitorStarted += 1;
        return { stop: async () => {} };
      },
    });

    assert.equal(monitorStarted, 0);
    assert.equal(readActiveMonitor(activeMonitorPath(workspace, runtimeRoot)), null);
  });
});

test('runPluginMonitorLifecycle: 停止中に次の active 合図が来ても取りこぼさず、workers.json と pr-monitor-target.json を保持する', async () => {
  await withTempDir('ghm-stop-next-signal-', async (root) => {
    const workspace = path.join(root, 'ws');
    const runtimeRoot = path.join(root, 'rt');
    fs.mkdirSync(path.join(workspace, '.gh-maestro'), { recursive: true });
    fs.mkdirSync(runtimeRoot, { recursive: true });
    const prevRuntimeDir = process.env.GH_MAESTRO_RUNTIME_DIR;
    process.env.GH_MAESTRO_RUNTIME_DIR = runtimeRoot;
    try {
      const workersFile = path.join(workspace, '.gh-maestro', 'workers.json');
      fs.writeFileSync(workersFile, '{"w":{"issue":878}}', 'utf8');
      writePrMonitorTarget(workspace, createPrMonitorTarget({ issue: 878, baseBranch: 'dev' }));
      markOrchestratorSession(workspace, 'sess-orch', { runtimeRoot });

      const abort = new AbortController();
      let starts = 0;
      let tick = 0;

      await msgPoll.runPluginMonitorLifecycle({
        rawArgs: ['orchestrator', '--workspace', workspace, '--plugin-monitor'],
        workspace,
        claudeSessionId: 'sess-orch',
        paneId: '7',
        runtimeRoot,
        pollMs: 1,
        resumeSettleMs: 1,
        signal: abort.signal,
        sleepFn: async () => {
          tick += 1;
          if (tick === 2) {
            runResumeHook(
              { session_id: 'sess-other', cwd: workspace },
              { env: { CLAUDE_PROJECT_DIR: workspace, WEZTERM_PANE: '7' }, resolveWorkspaceFn: () => workspace, runtimeRoot },
            );
          } else if (tick === 8) {
            abort.abort();
          }
        },
        startMonitorFn: () => ({
          code: 0,
          errLines: [],
          lines: [],
          scanOnce: () => {},
          intervalMs: 1000,
          workspace,
          residentIdentity: { pid: process.pid },
          residentInstanceId: `inst-${starts + 1}`,
          residentLease: { release: () => {} },
        }),
        registerProcessFn: () => {},
        lifecycleCleanupFn: () => {},
        runPluginMonitorFn: () => {
          starts += 1;
          return {
            stop: async () => {
              if (starts === 1) {
                // 停止完了前に次の active 合図（/resume）が到着するケース
                runResumeHook(
                  { session_id: 'sess-orch', cwd: workspace },
                  { env: { CLAUDE_PROJECT_DIR: workspace, WEZTERM_PANE: '7' }, resolveWorkspaceFn: () => workspace, runtimeRoot },
                );
              }
            },
          };
        },
      });

      assert.equal(starts, 2);
      assert.equal(fs.readFileSync(workersFile, 'utf8'), '{"w":{"issue":878}}');
      const target = readPrMonitorTarget(workspace);
      assert.equal(target.issue, '878');
      assert.equal(target.baseBranch, 'dev');
    } finally {
      if (prevRuntimeDir === undefined) delete process.env.GH_MAESTRO_RUNTIME_DIR;
      else process.env.GH_MAESTRO_RUNTIME_DIR = prevRuntimeDir;
    }
  });
});
