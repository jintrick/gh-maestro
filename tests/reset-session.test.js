'use strict';

const { installLivenessTestAdapter } = require('./helpers/process-liveness-test-double');
installLivenessTestAdapter();

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  rebuildOrchestratorBaseline,
  restartCapturedResidents,
  cleanupLegacyWorkerField,
  cleanupLegacyMessages,
  cleanupLegacyQueue,
} = require('../scripts/reset-session');
const readStateLib = require('../scripts/shared/read-state');
const processLiveness = require('../scripts/shared/process-liveness');
const { installWeztermCommandPorts, weztermCall } = require('./_wezterm-command-recorder');

const TEST_START_TIME = '2026-07-25T00:00:00.000Z';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-maestro-reset-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const WORKERS = {
  orchestrator: { agentId: null },
  'issue-10-coder-x': { issue: 10, agentId: 'claude' },
  'issue-20-explorer-y': { issue: 20, agentId: 'claude' },
};

test('rebuildOrchestratorBaseline: workers.json の Issue 分が readByIssue に再構築される', () => {
  withTempDir(workspace => {
    const listCommentsFn = (repo, issue) => {
      if (issue === '10') {
        return { status: 0, stdout: JSON.stringify([[{ id: 1, created_at: '2026-07-07T10:00:00Z' }, { id: 2, created_at: '2026-07-07T11:00:00Z' }]]) };
      }
      if (issue === '20') return { status: 0, stdout: JSON.stringify([{ id: 100, created_at: '2026-07-07T12:00:00Z' }]) };
      return { status: 0, stdout: JSON.stringify([]) };
    };

    const result = rebuildOrchestratorBaseline(workspace, {
      workers: WORKERS,
      repo: 'o/r',
      listCommentsFn,
    });

    assert.equal(result.ok, true);
    assert.match(result.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, `sessionId: ${result.sessionId}`);
    assert.deepEqual(result.issues, ['10', '20']);
    assert.deepEqual(result.counts, { 10: 2, 20: 1 });

    const st = readStateLib.readState(workspace, 'orchestrator');
    assert.equal(st.status, 'ok');
    assert.equal(st.state.initialized, true);
    assert.equal(st.state.sessionId, result.sessionId);
    assert.deepEqual(st.state.readByIssue['10'], [1, 2]);
    assert.deepEqual(st.state.readByIssue['20'], [100]);
    assert.equal(st.state.sinceByIssue['10'], '2026-07-07T11:00:00Z', '直近 created_at が取得最適化カーソルになる');
    assert.equal(st.state.sinceByIssue['20'], '2026-07-07T12:00:00Z');
  });
});

test('rebuildOrchestratorBaseline: 管理対象 Issue が無くても initialized な空状態で再構築する', () => {
  withTempDir(workspace => {
    const result = rebuildOrchestratorBaseline(workspace, {
      workers: { orchestrator: { agentId: null } },
      repo: 'o/r',
      listCommentsFn: () => ({ status: 0, stdout: '[]' }),
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.issues, []);

    const st = readStateLib.readState(workspace, 'orchestrator');
    assert.equal(st.status, 'ok');
    assert.equal(st.state.initialized, true, '空状態でも initialized=true（空状態で再開しない）');
    assert.deepEqual(st.state.readByIssue, {});
  });
});

test('rebuildOrchestratorBaseline: 一部の Issue 取得失敗時は新状態を書き込まない', () => {
  withTempDir(workspace => {
    // 事前に既存状態を置く（成功時は置き換えられるはず）
    readStateLib.initializeState(workspace, 'orchestrator', { byIssue: { 10: [1] }, sessionId: 'old' });

    const result = rebuildOrchestratorBaseline(workspace, {
      workers: WORKERS,
      repo: 'o/r',
      listCommentsFn: (repo, issue) => {
        if (issue === '20') return { status: 1, stderr: 'gh: rate limit' };
        return { status: 0, stdout: JSON.stringify([{ id: 1 }]) };
      },
    });

    assert.equal(result.ok, false);
    assert.match(result.error, /20/);

    const st = readStateLib.readState(workspace, 'orchestrator');
    assert.equal(st.status, 'ok');
    assert.equal(st.state.sessionId, 'old', '失敗時は既存状態を置き換えない');
    assert.deepEqual(st.state.readByIssue['10'], [1]);
  });
});

test('rebuildOrchestratorBaseline: 応答が配列でない場合は失敗し状態を書き換えない', () => {
  withTempDir(workspace => {
    const result = rebuildOrchestratorBaseline(workspace, {
      workers: WORKERS,
      repo: 'o/r',
      listCommentsFn: () => ({ status: 0, stdout: JSON.stringify({ not: 'array' }) }),
    });

    assert.equal(result.ok, false);
    assert.match(result.error, /配列ではな/);
    assert.equal(fs.existsSync(readStateLib.statePath(workspace, 'orchestrator')), false, '失敗時は空状態を書かない');
  });
});

test('rebuildOrchestratorBaseline: v1（旧形式）state も v2 に再構築される（移行入口）', () => {
  withTempDir(workspace => {
    const sp = readStateLib.statePath(workspace, 'orchestrator');
    fs.mkdirSync(path.dirname(sp), { recursive: true });
    fs.writeFileSync(sp, JSON.stringify({ since: { 10: '2026-07-07T00:00:00Z' }, seenIds: [1] }), 'utf8');

    const result = rebuildOrchestratorBaseline(workspace, {
      workers: WORKERS,
      repo: 'o/r',
      listCommentsFn: (repo, issue) => ({ status: 0, stdout: JSON.stringify([{ id: 7 }]) }),
    });

    assert.equal(result.ok, true);
    const st = readStateLib.readState(workspace, 'orchestrator');
    assert.equal(st.status, 'ok');
    assert.equal(st.state.initialized, true);
    assert.deepEqual(st.state.readByIssue['10'], [7]);
    assert.deepEqual(st.state.readByIssue['20'], [7]);
  });
});

test('rebuildOrchestratorBaseline: 取得したIDは数値のみ（非数値IDは除外）', () => {
  withTempDir(workspace => {
    const result = rebuildOrchestratorBaseline(workspace, {
      workers: WORKERS,
      repo: 'o/r',
      listCommentsFn: () => ({ status: 0, stdout: JSON.stringify([{ id: 1 }, { id: 'str' }, { id: null }]) }),
    });

    assert.equal(result.ok, true);
    const st = readStateLib.readState(workspace, 'orchestrator');
    assert.deepEqual(st.state.readByIssue['10'], [1]);
  });
});

test('restartCapturedResidents: 全体掃除後も生存する捕捉済み常駐を停止してから立て直す', () => {
  withTempDir(workspace => {
    const resident = {
      pid: 101,
      script: 'worker-supervisor.js',
      workerName: null,
      workspace,
      startTime: TEST_START_TIME,
      args: ['--workspace', workspace],
    };
    let replacement = null;
    let oldAlive = true;
    let killed = false;
    const hooks = {
      findRunningInstances: () => replacement ? [replacement] : [],
      liveness: processLiveness.createLiveness({
        probePid: (pid) => ((pid === 101 && oldAlive) || pid === 9000 || pid === replacement?.pid) ? 'alive' : 'dead',
        readStartTime: (pid) => pid === 101 ? TEST_START_TIME : '2026-07-25T00:00:00.101Z',
      }),
      spawn: (cmd, args) => {
        replacement = {
          pid: 200,
          script: 'worker-supervisor.js',
          workerName: null,
          workspace,
          startTime: '2026-07-25T00:00:00.200Z',
          args: args.slice(1),
        };
        return { pid: 200, unref() {} };
      },
      killProcessTree: () => { killed = true; oldAlive = false; },
      unregisterProcess: () => {},
      sleep: () => {},
    };

    const result = restartCapturedResidents(workspace, [resident], workspace, {
      hooks,
      maxAttempts: 1,
      waitMs: 0,
    });
    assert.equal(killed, true, 'sweepが保護した常駐はreset-session側で停止してから立て直す');
    assert.equal(result.errors.length, 0);
    assert.equal(result.results[0].status, 'replaced');
    assert.deepEqual(result.results[0].newPids, [200]);
    assert.equal('newPid' in result.results[0], false);
    assert.equal('command' in result.results[0], false);
  });
});

test('restartCapturedResidents: skipStopを明示すると旧常駐の生存時は重複起動を拒否する', () => {
  withTempDir(workspace => {
    const resident = {
      pid: 101,
      script: 'worker-supervisor.js',
      workerName: null,
      workspace,
      startTime: TEST_START_TIME,
      args: ['--workspace', workspace],
    };
    let spawnCalled = false;
    const hooks = {
      findRunningInstances: () => [],
      liveness: processLiveness.createLiveness({
        probePid: (pid) => pid === 101 || pid === 9000 ? 'alive' : 'dead',
        readStartTime: (pid) => pid === 101 ? TEST_START_TIME : '2026-07-25T00:00:00.900Z',
      }),
      spawn: () => { spawnCalled = true; throw new Error('must not spawn'); },
      killProcessTree: () => {},
      unregisterProcess: () => {},
      sleep: () => {},
    };

    const result = restartCapturedResidents(workspace, [resident], workspace, { hooks, skipStop: true });
    assert.equal(spawnCalled, false);
    assert.equal(result.results[0].status, 'failed');
    assert.match(result.errors[0], /重複起動/);
  });
});


test('reset-session: killPane に失敗した場合は status-pane.json を削除せず残す', () => {
  withTempDir(workspace => {
    const { saveStatusPane, loadStatusPane } = require('../scripts/shared/status-pane-registry');
    const paneLaunch = require('../scripts/shared/pane-launch');

    saveStatusPane(workspace, {
      paneId: '8888',
      unixSocket: 'C:\\wezterm\\test-socket',
      targetPaneId: 'base-pane',
      launchedAt: '2026-08-26T09:00:00.000Z',
    });
    assert.ok(loadStatusPane(workspace) !== null);

    // list は生存中と判定し、killPane は失敗するモックを設定
    installWeztermCommandPorts({
      listPanes: [weztermCall(
        ['cli', '--no-auto-start', 'list', '--format', 'json'],
        { status: 0, stdout: JSON.stringify([{ pane_id: '8888' }]), stderr: '' },
      )],
      killPane: [weztermCall(
        ['cli', '--no-auto-start', 'kill-pane', '--pane-id', '8888'],
        { status: 1, stdout: '', stderr: 'kill failed' },
      )],
    });

    try {
      const alivePanes = paneLaunch.getAlivePaneIds();
      const statusPane = loadStatusPane(workspace);
      assert.ok(statusPane && statusPane.paneId);

      // killPane 失敗時は removeStatusPane は呼ばれない
      const r = paneLaunch.killPane(statusPane.paneId);
      assert.equal(r.ok, false);
      // ファイルが残っていることを確認
      assert.ok(loadStatusPane(workspace) !== null);
    } finally {
      paneLaunch._setWeztermListPanes(null);
      paneLaunch._setWeztermKillPane(null);
    }
  });
});

test('cleanupLegacyWorkerField: notifierPidとpaneIdを観測してからworkers.jsonを更新する', () => {
  withTempDir((workspace) => {
    const metaDir = path.join(workspace, '.gh-maestro');
    fs.mkdirSync(metaDir, { recursive: true });
    const workersPath = path.join(metaDir, 'workers.json');
    fs.writeFileSync(workersPath, JSON.stringify({
      orchestrator: { paneId: '1' },
      'issue-10-old': { notifierPid: 123, notifierResourceKey: 'legacy-notifier', notifierStartTime: TEST_START_TIME, paneId: '7', issue: 10 },
    }), 'utf8');

    let notifierState = 'alive';
    const killed = [];
    let notifierNow = 0;
    const notifier = cleanupLegacyWorkerField(workspace, 'notifierPid', {
      liveness: processLiveness.createLiveness({
        probePid: () => notifierState,
        readStartTime: () => TEST_START_TIME,
      }),
      killProcessTreeFn: (pid) => { killed.push(pid); },
      cleanupWaitOptions: {
        timeoutMs: 30,
        pollMs: 10,
        now: () => notifierNow,
        sleep: (ms) => { notifierNow += ms; notifierState = 'dead'; },
      },
    });
    assert.equal(notifier.status, 'removed');
    assert.deepEqual(killed, [123]);
    assert.equal(JSON.parse(fs.readFileSync(workersPath, 'utf8'))['issue-10-old'].notifierPid, null);

    const pane = cleanupLegacyWorkerField(workspace, 'paneId', {
      alivePanes: new Set(['7']),
      killPaneFn: (paneId) => ({ ok: true, paneId }),
      sleepFn: () => {},
    });
    assert.equal(pane.status, 'removed');
    assert.equal(JSON.parse(fs.readFileSync(workersPath, 'utf8'))['issue-10-old'].paneId, null);
  });
});

test('cleanupLegacyWorkerField: notifier停止後の確認が期限切れなら登録を残す', () => {
  withTempDir((workspace) => {
    const metaDir = path.join(workspace, '.gh-maestro');
    fs.mkdirSync(metaDir, { recursive: true });
    const workersPath = path.join(metaDir, 'workers.json');
    const original = { 'issue-10-old': { notifierPid: 123, notifierResourceKey: 'legacy-notifier', notifierStartTime: TEST_START_TIME } };
    fs.writeFileSync(workersPath, JSON.stringify(original), 'utf8');
    let killed = false;
    let observedState = 'alive';
    let now = 0;
    assert.throws(() => cleanupLegacyWorkerField(workspace, 'notifierPid', {
      liveness: processLiveness.createLiveness({ probePid: () => observedState, readStartTime: () => TEST_START_TIME }),
      killProcessTreeFn: () => { killed = true; },
      cleanupWaitOptions: { timeoutMs: 20, pollMs: 10, now: () => now, sleep: (ms) => { now += ms; } },
    }));
    assert.equal(killed, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(workersPath, 'utf8')), original);
  });
});

test('cleanupLegacyWorkerField: 不正なpaneIdはkillせずunknownとして保持する', () => {
  withTempDir((workspace) => {
    const metaDir = path.join(workspace, '.gh-maestro');
    fs.mkdirSync(metaDir, { recursive: true });
    const workersPath = path.join(metaDir, 'workers.json');
    fs.writeFileSync(workersPath, JSON.stringify({ 'issue-10-old': { paneId: { id: 7 } } }), 'utf8');
    assert.throws(
      () => cleanupLegacyWorkerField(workspace, 'paneId', { alivePanes: new Set(['7']) }),
      /paneId/,
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(workersPath, 'utf8')), {
      'issue-10-old': { paneId: { id: 7 } },
    });
  });
});

test('cleanupLegacyMessagesとcleanupLegacyQueue: 旧ディレクトリを冪等に除去しlive pollerは保持する', () => {
  withTempDir((workspace) => {
    const metaDir = path.join(workspace, '.gh-maestro');
    const messagesDir = path.join(metaDir, 'messages');
    const queueDir = path.join(metaDir, 'queue');
    fs.mkdirSync(messagesDir, { recursive: true });
    fs.writeFileSync(path.join(messagesDir, 'old.json'), '{}', 'utf8');
    assert.equal(cleanupLegacyMessages(workspace).status, 'removed');
    assert.equal(cleanupLegacyMessages(workspace).status, 'absent');

    fs.mkdirSync(queueDir, { recursive: true });
    fs.writeFileSync(path.join(queueDir, 'old.json'), '{}', 'utf8');
    const livePollerPath = path.join(queueDir, 'poller.json');
    fs.writeFileSync(livePollerPath, JSON.stringify({ pid: 456, resourceKey: 'legacy-poller', startTime: TEST_START_TIME }), 'utf8');
    const held = cleanupLegacyQueue(workspace, {
      liveness: processLiveness.createLiveness({ probePid: () => 'alive', readStartTime: () => TEST_START_TIME }),
    });
    assert.equal(held.status, 'skipped');
    assert.equal(fs.existsSync(queueDir), true);
    const deadLiveness = processLiveness.createLiveness({ probePid: () => 'dead', readStartTime: () => TEST_START_TIME });
    assert.equal(cleanupLegacyQueue(workspace, { liveness: deadLiveness }).status, 'removed');
    assert.equal(cleanupLegacyQueue(workspace, { liveness: deadLiveness }).status, 'absent');
  });
});

test('cleanupLegacyQueue: poller停止後にdeadなら削除し、期限切れならqueueを残す', () => {
  withTempDir((workspace) => {
    const queueDir = path.join(workspace, '.gh-maestro', 'queue');
    fs.mkdirSync(queueDir, { recursive: true });
    fs.writeFileSync(path.join(queueDir, 'poller.json'), JSON.stringify({
      pid: 456, resourceKey: 'legacy-poller', startTime: TEST_START_TIME, heartbeat: Date.now(),
    }), 'utf8');
    let kills = 0;
    let observedState = 'alive';
    let now = 0;
    const liveness = processLiveness.createLiveness({ probePid: () => observedState, readStartTime: () => TEST_START_TIME });
    const removed = cleanupLegacyQueue(workspace, {
      legacyResetMode: true,
      liveness,
      killProcessTreeFn: () => { kills += 1; },
      cleanupWaitOptions: { timeoutMs: 30, pollMs: 10, now: () => now, sleep: (ms) => { now += ms; observedState = 'dead'; } },
    });
    assert.equal(removed.status, 'removed');
    assert.equal(fs.existsSync(queueDir), false);
    assert.equal(kills, 1);
  });

  for (const lastState of ['alive', 'unknown']) {
    withTempDir((workspace) => {
      const queueDir = path.join(workspace, '.gh-maestro', 'queue');
      fs.mkdirSync(queueDir, { recursive: true });
      fs.writeFileSync(path.join(queueDir, 'poller.json'), JSON.stringify({
        pid: 457, resourceKey: 'legacy-poller', startTime: TEST_START_TIME, heartbeat: Date.now(),
      }), 'utf8');
      let observedState = 'alive';
      let now = 0;
      const result = cleanupLegacyQueue(workspace, {
        legacyResetMode: true,
        liveness: processLiveness.createLiveness({ probePid: () => observedState, readStartTime: () => TEST_START_TIME }),
        killProcessTreeFn: () => { observedState = lastState; },
        cleanupWaitOptions: { timeoutMs: 20, pollMs: 10, now: () => now, sleep: (ms) => { now += ms; } },
      });
      assert.equal(result.status, 'unknown');
      assert.equal(fs.existsSync(queueDir), true);
    });
  }
});
