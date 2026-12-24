'use strict';

const { installLivenessTestAdapter } = require('./helpers/process-liveness-test-double');
installLivenessTestAdapter();

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const processLiveness = require('../scripts/shared/process-liveness');

const {
  RESIDENT_SPECS,
  buildRestartArgs,
  captureResidentEntries,
  formatResidentResult,
  restartResidents,
  sessionRestartReason,
  restartStatusPane,
  formatStatusPaneResult,
  stopResidentEntry,
  cleanupLegacyResidentLease,
} = require('../scripts/shared/restart-residents');
const { main, USAGE, writeResult } = require('../scripts/restart-residents');
const {
  createNormalWorkerStore,
  releaseResidentLeaseForProcess,
  roleLeaseKey,
} = require('../scripts/shared/worker-lease');

function makeWorkspace() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-maestro-resident-restart-'));
  fs.mkdirSync(path.join(workspace, '.gh-maestro'), { recursive: true });
  return workspace;
}

function fakeStartTime(pid) {
  return new Date(Date.UTC(2026, 0, 1) + pid * 1000).toISOString();
}

const STATUS_PANE_CONTEXT = Object.freeze({
  unixSocket: __filename,
  targetPaneId: 'base-pane',
});

function makeHarness(workspace, options = {}) {
  const oldEntries = options.entries || [];
  const live = new Set([...oldEntries.map((entry) => entry.pid), 9000]);
  const liveness = processLiveness.createLiveness({
    probePid: (pid) => live.has(pid) ? 'alive' : 'dead',
  });
  const residentRole = (entry) => entry.script === 'worker-supervisor.js'
    ? 'worker-supervisor'
    : entry.script === 'msg-poll.js'
      ? `msgpoll-${entry.workerName || 'orchestrator'}`
      : entry.script === 'poll-pr-monitor.js'
        ? 'poll-pr-monitor'
        : entry.script === 'poll-pr.js'
          ? `poll-pr:${entry.args?.[0] || entry.pid}`
          : entry.script === 'poll-reviews.js'
            ? `poll-reviews:${entry.args?.[0] || entry.pid}`
            : `${entry.script}:${entry.workerName || 'orchestrator'}`;
  const withResourceRef = (entry) => {
    const ref = liveness.captureProcess(entry.pid, {
      workspace,
      kind: 'resident',
      name: residentRole(entry),
      instanceId: `resident-test-${entry.pid}`,
    });
    return liveness.writeRef(entry, ref);
  };
  const entries = oldEntries.map((entry) => withResourceRef({
    ...entry,
    startTime: fakeStartTime(entry.pid),
    args: entry.args ? [...entry.args] : entry.args,
  }));
  const unregistered = [];
  const hooks = {
    liveness,
    findRunningInstances: (ws, opts = {}) => entries.filter((entry) => (
      live.has(entry.pid)
      && entry.workspace === ws
      && (!opts.script || entry.script === opts.script)
      && (entry.workerName ?? null) === (opts.workerName ?? null)
    )),
    unregisterProcess: (ws, pid) => {
      unregistered.push(pid);
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].workspace === ws && entries[i].pid === pid) entries.splice(i, 1);
      }
    },
    verifyProcessIdentity: (pid) => ({ match: live.has(pid), reason: live.has(pid) ? undefined : 'not alive' }),
    isProcessAlive: (pid) => live.has(pid),
    killProcessTree: (pid) => {
      if (options.kill) options.kill(pid, live);
      else live.delete(pid);
    },
    sleep: () => {},
  };
  return { hooks, entries, live, unregistered };
}

function residentEntries(workspace) {
  return [
    {
      pid: 101,
      script: 'worker-supervisor.js',
      workerName: null,
      workspace,
      startTime: fakeStartTime(101),
      args: ['--workspace', workspace, '--session-pid', '9000'],
    },
    {
      pid: 102,
      script: 'msg-poll.js',
      workerName: null,
      workspace,
      startTime: fakeStartTime(102),
      args: ['orchestrator', '--workspace', workspace, '--session-pid', '9000'],
    },
    {
      pid: 103,
      script: 'poll-pr.js',
      workerName: null,
      workspace,
      startTime: fakeStartTime(103),
      args: ['334', '--workspace', workspace, '--base-branch', 'dev', '--session-pid', '9000'],
    },
    {
      pid: 104,
      script: 'poll-reviews.js',
      workerName: null,
      workspace,
      startTime: fakeStartTime(104),
      args: ['77', workspace, '30', '--session-pid', '9000'],
    },
  ];
}


test('restartResidents: plugin monitor管理の常駐は停止・再起動しない', () => {
  const workspace = makeWorkspace();
  try {
    const entries = residentEntries(workspace);
    entries[1].args.push('--plugin-monitor');
    entries[2].args.push('--plugin-monitor');
    const harness = makeHarness(workspace, { entries });
    const result = restartResidents(workspace, {
      scriptsPath: path.join(workspace, 'scripts'),
      preCapturedEntries: harness.entries,
      hooks: harness.hooks,
      maxAttempts: 1,
      waitMs: 0,
    });
    const byScript = new Map(result.results.map((item) => [item.script, item]));
    assert.equal(byScript.get('msg-poll.js').status, 'plugin-managed');
    assert.equal(byScript.get('poll-pr.js').status, 'session-restart-required');
    assert.equal(byScript.get('poll-reviews.js').status, 'session-restart-required');
    assert.ok(!harness.unregistered.some((pid) => [102, 103, 104].includes(pid)));
    assert.match(sessionRestartReason(result.results), /msg-poll\.js/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartResidents: 同じscriptにplugin管理と旧形式が混在しても旧形式だけ張り直しを要求する', () => {
  const workspace = makeWorkspace();
  try {
    const pluginEntry = residentEntries(workspace)[1];
    pluginEntry.args.push('--plugin-monitor');
    const legacyEntry = {
      ...residentEntries(workspace)[1],
      pid: 202,
      startTime: 'old-202',
    };
    const entries = [pluginEntry, legacyEntry];
    const harness = makeHarness(workspace, { entries });
    const result = restartResidents(workspace, {
      scriptsPath: path.join(workspace, 'scripts'),
      preCapturedEntries: harness.entries,
      hooks: harness.hooks,
      maxAttempts: 1,
      waitMs: 0,
    });
    const msgPoll = result.results.find((item) => item.script === 'msg-poll.js');
    assert.equal(msgPoll.status, 'monitor-required');
    assert.equal(msgPoll.monitorRequired, true);
    assert.equal(msgPoll.pluginManaged, true);
    assert.deepEqual(msgPoll.pluginManagedPids, [102]);
    assert.deepEqual(msgPoll.oldPids.sort((a, b) => a - b), [102, 202]);
    assert.equal(msgPoll.commands.length, 1, '旧形式の常駐1件だけを張り直す');
    assert.deepEqual(harness.unregistered, [202]);
    assert.equal(harness.live.has(102), true, 'plugin管理の常駐は停止しない');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('buildRestartArgs: msg-pollの引数を維持し親セッションPIDを引き継がない', () => {
  const workspace = makeWorkspace();
  try {
    const harness = makeHarness(workspace);
    const result = buildRestartArgs(
      { script: 'msg-poll.js', workerName: null },
      residentEntries(workspace)[1],
      workspace,
      harness.hooks,
    );
    assert.deepEqual(result.args, ['orchestrator', '--workspace', workspace]);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartResidents: 旧版の配送常駐が稼働中なら、それも旧形式のmsg-pollも停止しない', () => {
  const workspace = makeWorkspace();
  try {
    const harness = makeHarness(workspace, { entries: residentEntries(workspace) });
    const result = restartResidents(workspace, { scriptsPath: workspace, hooks: harness.hooks });
    const status = Object.fromEntries(result.results.map((item) => [item.script, item.status]));

    assert.deepEqual(result.errors, []);
    assert.equal(status['worker-supervisor.js'], 'session-restart-required');
    assert.equal(status['msg-poll.js'], 'session-restart-required');
    assert.equal(status['poll-pr.js'], 'session-restart-required');
    assert.equal(harness.live.has(101), true);
    assert.equal(harness.live.has(102), true);
    assert.equal(harness.live.has(103), true);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartResidents: 改名前の inbox-supervisor.js も停止せず報告する', () => {
  const workspace = makeWorkspace();
  try {
    const old = [{ ...residentEntries(workspace)[0], script: 'inbox-supervisor.js' }];
    const harness = makeHarness(workspace, { entries: old });
    const result = restartResidents(workspace, { scriptsPath: workspace, hooks: harness.hooks });

    assert.equal(result.results[0].status, 'session-restart-required');
    assert.equal(harness.live.has(101), true);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartResidents: 旧PR監視は維持し、セッション再起動を要求する', () => {
  const workspace = makeWorkspace();
  try {
    const harness = makeHarness(workspace, { entries: residentEntries(workspace).slice(1) });
    const result = restartResidents(workspace, { scriptsPath: workspace, hooks: harness.hooks });

    assert.deepEqual(result.errors, []);
    const byScript = new Map(result.results.map((item) => [item.script, item]));
    assert.equal(byScript.get('msg-poll.js').status, 'monitor-required');
    assert.equal(byScript.get('msg-poll.js').commands.length, 1);
    for (const script of ['poll-pr.js', 'poll-reviews.js']) {
      assert.equal(byScript.get(script).status, 'session-restart-required');
      assert.equal(byScript.get(script).commands, undefined);
    }
    assert.equal(harness.live.has(103), true);
    assert.equal(harness.live.has(104), true);
    assert.ok(!harness.unregistered.includes(104));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restart-residents CLI: 旧 poll-pr-monitor.js は停止せず起動し直しを要求する', () => {
  const workspace = makeWorkspace();
  try {
    const old = [{ ...residentEntries(workspace)[2], script: 'poll-pr-monitor.js', args: ['--plugin-monitor'] }];
    const harness = makeHarness(workspace, { entries: old });
    const result = main(['--workspace', workspace], { hooks: harness.hooks });

    assert.equal(result.code, 0);
    assert.ok(result.lines.some((line) => line.startsWith('SESSION_RESTART_REQUIRED workspace=')));
    assert.equal(harness.live.has(103), true);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restart-residents CLI: 旧版の配送常駐があれば終了コード0で起動し直しを要求する', () => {
  const workspace = makeWorkspace();
  try {
    const harness = makeHarness(workspace, { entries: residentEntries(workspace).slice(0, 1) });
    const result = main(['--workspace', workspace], { hooks: harness.hooks });

    assert.equal(result.code, 0);
    assert.ok(result.lines.some((line) => line.startsWith('SESSION_RESTART_REQUIRED workspace=')));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartResidents: registryが読めない場合はkillせず全対象をfailedにする', () => {
  const workspace = makeWorkspace();
  try {
    const result = restartResidents(workspace, {
      scriptsPath: workspace,
      hooks: {
        findRunningInstances: () => { throw new Error('registry unreadable'); },
      },
    });
    assert.equal(result.results.every((item) => item.status === 'failed'), true);
    assert.match(result.errors[0], /registry unreadable/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartResidents: 停止確認に失敗した場合は再接続を要求せず、残存プロセスを維持する', () => {
  const workspace = makeWorkspace();
  try {
    const old = residentEntries(workspace).slice(1, 2);
    const harness = makeHarness(workspace, { entries: old, kill: () => {} });
    const result = restartResidents(workspace, {
      scriptsPath: workspace,
      hooks: harness.hooks,
      maxAttempts: 1,
      waitMs: 0,
    });
    assert.equal(result.results[0].status, 'failed');
    assert.match(result.results[0].reason, /停止確認/);
    assert.equal(harness.live.has(old[0].pid), true);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('stopResidentEntry: 停止済み常駐のregistryとmsg-pollのrole leaseを解放確認する', () => {
  const workspace = makeWorkspace();
  const registryPath = path.join(workspace, 'pid-registry.json');
  const legacyRegistryPath = path.join(workspace, 'legacy-pid-registry.json');
  try {
    fs.writeFileSync(registryPath, '{}', 'utf8');
    fs.writeFileSync(legacyRegistryPath, '{}', 'utf8');
    const entry = {
      pid: 4242,
      script: 'msg-poll.js',
      workerName: null,
      workspace,
      startTime: '2026-07-29T00:00:00.424Z',
      args: [],
    };
    const releasedRoles = [];
    const hooks = {
      liveness: processLiveness.createLiveness({
        probePid: () => 'dead',
      }),
      unregisterProcess: () => {
        fs.unlinkSync(registryPath);
      },
      pidFilePath: () => registryPath,
      legacyPidFilePath: () => legacyRegistryPath,
      releaseResidentLeaseForProcess: ({ role, processRef }) => {
        releasedRoles.push({ role, ...processLiveness.writeRef({}, processRef) });
        return { released: true, remaining: false };
      },
    };

    const result = stopResidentEntry(workspace, entry, hooks);

    assert.deepEqual(result, { ok: true });
    assert.equal(fs.existsSync(registryPath), false);
    assert.equal(fs.existsSync(legacyRegistryPath), true);
    assert.deepEqual(releasedRoles, [
      {
        role: 'msgpoll-orchestrator', pid: 4242,
        ...processLiveness.writeRef({}, processLiveness.readRef(entry)),
      },
    ]);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('stopResidentEntry: registry解除が残存する場合は解除未確認エラーとして失敗する', () => {
  const workspace = makeWorkspace();
  const registryPath = path.join(workspace, 'pid-registry.json');
  const legacyRegistryPath = path.join(workspace, 'legacy-pid-registry.json');
  try {
    fs.writeFileSync(registryPath, '{}', 'utf8');
    fs.writeFileSync(legacyRegistryPath, '{}', 'utf8');
    const entry = {
      pid: 4242,
      script: 'msg-poll.js',
      workerName: null,
      workspace,
      startTime: '2026-07-29T00:00:00.424Z',
      args: [],
    };
    const hooks = {
      liveness: processLiveness.createLiveness({
        probePid: () => 'dead',
      }),
      unregisterProcess: () => {},
      pidFilePath: () => registryPath,
      legacyPidFilePath: () => legacyRegistryPath,
      releaseResidentLeaseForProcess: () => ({ released: true, remaining: false }),
    };

    const result = stopResidentEntry(workspace, entry, hooks);

    assert.equal(result.ok, false);
    assert.match(result.error, /PID registryの解除を確認できませんでした/);
    assert.equal(fs.existsSync(registryPath), true);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('stopResidentEntry: 同じPIDのresident lease identity不一致を成功扱いにしない', () => {
  const workspace = makeWorkspace();
  const leaseStore = createNormalWorkerStore(workspace);
  const role = 'msgpoll-orchestrator';
  try {
    leaseStore.write(roleLeaseKey(role), {
      pid: 4242,
      resourceKey: processLiveness.resourceKeyFor({ workspace, kind: 'resident', name: role }),
      instanceId: 'old-resident-generation',
      startTime: '2026-07-29T00:00:02.525Z',
      workerName: role,
      phase: 'active',
    });
    const entry = {
      pid: 4242,
      resourceKey: processLiveness.resourceKeyFor({ workspace, kind: 'resident', name: role }),
      instanceId: 'new-resident-generation',
      script: 'msg-poll.js',
      workerName: null,
      workspace,
      startTime: '2026-07-29T00:00:00.424Z',
    };

    const result = stopResidentEntry(workspace, entry, {
      liveness: processLiveness.createLiveness({
        probePid: () => 'dead',
      }),
      unregisterProcess: () => {},
      releaseResidentLeaseForProcess,
    });

    assert.equal(result.ok, false);
    assert.match(result.error, /resident lease \(msgpoll-orchestrator\) の解放を確認できませんでした/);
    assert.equal(leaseStore.read(roleLeaseKey(role)).pid, entry.pid);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartResidents: 無関係なstale resident leaseがあってもteardownを中断しない', () => {
  const workspace = makeWorkspace();
  const leaseStore = createNormalWorkerStore(workspace);
  const role = 'msgpoll-orchestrator';
  try {
    leaseStore.write(roleLeaseKey(role), {
      pid: 999999,
      startTime: '2026-07-29T00:00:00.999Z',
      workerName: role,
      phase: 'active',
    });
    const old = residentEntries(workspace).slice(1, 2);
    const harness = makeHarness(workspace, { entries: old });
    harness.hooks.releaseResidentLeaseForProcess = releaseResidentLeaseForProcess;

    const result = restartResidents(workspace, {
      scriptsPath: path.join(workspace, 'scripts'),
      hooks: harness.hooks,
      maxAttempts: 1,
      waitMs: 0,
    });

    assert.deepEqual(result.errors, []);
    assert.equal(result.results[0].status, 'monitor-required');
    assert.deepEqual(leaseStore.read(roleLeaseKey(role)), {
      pid: 999999,
      startTime: '2026-07-29T00:00:00.999Z',
      workerName: role,
      phase: 'active',
    });
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('cleanupLegacyResidentLease: typo roleのstale leaseだけを除去し、正しいrole leaseは保持する', () => {
  const workspace = makeWorkspace();
  const leaseDir = path.join(workspace, '.gh-maestro', 'leases');
  fs.mkdirSync(leaseDir, { recursive: true });
  const legacyPath = path.join(leaseDir, roleLeaseKey('inbose-supervisor') + '.json');
  const currentPath = path.join(leaseDir, roleLeaseKey('inbox-supervisor') + '.json');
  try {
    const staleLiveness = processLiveness.createLiveness({
      probePid: () => 'dead',
      readStartTime: () => '2026-01-01T00:00:00.000Z',
    });
    fs.writeFileSync(legacyPath, JSON.stringify(staleLiveness.writeRef({
      startTime: '2026-01-01T00:00:00.000Z', role: 'inbose-supervisor',
    }, staleLiveness.captureProcess(999999))), 'utf8');
    fs.writeFileSync(currentPath, JSON.stringify(staleLiveness.writeRef({
      startTime: '2026-01-01T00:00:00.000Z', role: 'inbox-supervisor',
    }, staleLiveness.captureProcess(999998))), 'utf8');
    const result = cleanupLegacyResidentLease(workspace, {
      liveness: staleLiveness,
      acquireLeaseLockFn: () => true,
      releaseLeaseLockFn: () => {},
    });
    assert.equal(result.status, 'removed');
    assert.equal(fs.existsSync(legacyPath), false);
    assert.equal(fs.existsSync(currentPath), true);
    assert.equal(cleanupLegacyResidentLease(workspace, {
      liveness: staleLiveness,
      acquireLeaseLockFn: () => true,
      releaseLeaseLockFn: () => {},
    }).status, 'absent');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('cleanupLegacyResidentLease: 稼働中で同一性確認済みの所有者はskippedにして保持する', () => {
  const workspace = makeWorkspace();
  const leasePath = path.join(workspace, '.gh-maestro', 'leases', roleLeaseKey('inbose-supervisor') + '.json');
  try {
    fs.mkdirSync(path.dirname(leasePath), { recursive: true });
    const liveLiveness = processLiveness.createLiveness({ probePid: () => 'alive' });
    fs.writeFileSync(leasePath, JSON.stringify(liveLiveness.writeRef({
      startTime: '2026-01-01T00:00:00.000Z', role: 'inbose-supervisor',
    }, liveLiveness.captureProcess(999997))), 'utf8');
    const result = cleanupLegacyResidentLease(workspace, { liveness: liveLiveness });
    assert.equal(result.status, 'skipped');
    assert.equal(fs.existsSync(leasePath), true);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartResidents: session-pidのないMonitor常駐は停止しMonitorからの再起動を要求する', () => {
  const workspace = makeWorkspace();
  try {
    const old = residentEntries(workspace).slice(1, 2).map((entry) => ({ ...entry, args: ['orchestrator', '--workspace', workspace] }));
    const harness = makeHarness(workspace, { entries: old });
    const result = restartResidents(workspace, {
      scriptsPath: workspace,
      hooks: harness.hooks,
      maxAttempts: 1,
      waitMs: 0,
    });
    assert.equal(result.results[0].status, 'monitor-required');
    assert.equal(result.results[0].commands.length, 1);
    assert.equal(harness.live.has(old[0].pid), false, '旧常駐は停止して新しいMonitorから張り直す');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartResidents: 同一スクリプトの複数の旧PR監視を維持する', () => {
  const workspace = makeWorkspace();
  try {
    const entries = [0, 1].map((index) => ({
      ...residentEntries(workspace)[2],
      pid: 103 + index * 10,
      args: [String(334 + index), '--workspace', workspace, '--session-pid', '9000'],
    }));
    const harness = makeHarness(workspace, { entries });
    const result = restartResidents(workspace, {
      scriptsPath: path.join(workspace, 'scripts'),
      hooks: harness.hooks,
      maxAttempts: 1,
      waitMs: 0,
    });
    assert.equal(result.errors.length, 0);
    assert.equal(result.results[1].status, 'session-restart-required');
    assert.equal(result.results[1].oldPids.length, 2);
    assert.equal(result.results[1].commands, undefined);
    assert.equal('command' in result.results[1], false);
    assert.ok(harness.live.has(103) && harness.live.has(113));
    assert.ok(!harness.unregistered.some((pid) => [103, 113].includes(pid)));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('formatResidentResult: statusと検証結果を機械可読な1行へ整形する', () => {
  const singleLine = formatResidentResult({
    script: 'msg-poll.js', status: 'replaced', oldPids: [10], newPids: [20], verified: true,
  });
  assert.match(singleLine, /^RESIDENT script=msg-poll\.js status=replaced oldPid=10 newPid=20 verified=true$/);

  const multipleLine = formatResidentResult({
    script: 'msg-poll.js', status: 'replaced', oldPids: [10, 11], newPids: [20, 21], verified: true,
  });
  assert.match(multipleLine, /^RESIDENT script=msg-poll\.js status=replaced oldPid=10,11 newPid=20,21 verified=true$/);
});

test('restartStatusPane: 既存ペインをclose-pane後に同じIssueでpane起動しpaneId変更を確認する', () => {
  const workspace = makeWorkspace();
  try {
    let registry = { paneId: 'old-pane', ...STATUS_PANE_CONTEXT, issue: '471' };
    const calls = [];
    const result = restartStatusPane(workspace, path.join(workspace, 'scripts'), {
      loadStatusPaneFn: () => registry,
      isPaneAliveFn: () => true,
      spawnSyncFn: (command, args, options) => {
        calls.push({ command, args, options });
        const subcommand = args[1];
        if (subcommand === 'close-pane') registry = null;
        if (subcommand === 'pane') {
          const issue = args[args.indexOf('--issue') + 1];
          registry = { paneId: 'new-pane', ...STATUS_PANE_CONTEXT, issue };
        }
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
      statusPaneConfirmAttempts: 1,
      statusPaneWaitMs: 0,
    });

    assert.deepEqual(calls.map(({ command, args }) => ({ command, args })), [
      {
        command: process.execPath,
        args: [path.join(workspace, 'scripts', 'worker-status.js'), 'close-pane', '--workspace', workspace],
      },
      {
        command: process.execPath,
        args: [path.join(workspace, 'scripts', 'worker-status.js'), 'pane', '--workspace', workspace, '--issue', '471'],
      },
    ]);
    for (const call of calls) {
      assert.equal(call.options.cwd, workspace);
      assert.equal(call.options.encoding, 'utf8');
      assert.equal(call.options.env.WEZTERM_UNIX_SOCKET, STATUS_PANE_CONTEXT.unixSocket);
      assert.equal(call.options.env.WEZTERM_PANE, STATUS_PANE_CONTEXT.targetPaneId);
    }
    assert.deepEqual(result, {
      status: 'replaced',
      oldPaneIds: ['old-pane'],
      newPaneIds: ['new-pane'],
      verified: true,
    });
    assert.equal(formatStatusPaneResult(result), 'STATUS_PANE status=replaced oldPaneId=old-pane newPaneId=new-pane verified=true');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartStatusPane: 消滅した接続先ではcloseせず現在環境を継承してrebindする', () => {
  const workspace = makeWorkspace();
  try {
    const staleSocket = path.join(workspace, 'deleted-socket');
    let registry = { paneId: 'old-pane', unixSocket: staleSocket, targetPaneId: 'old-target', issue: '471' };
    const calls = [];
    const result = restartStatusPane(workspace, path.join(workspace, 'scripts'), {
      loadStatusPaneFn: () => registry,
      runStatusPaneCommandFn: (params) => {
        calls.push(params);
        assert.equal(params.subcommand, 'pane');
        assert.equal(params.statusPaneContext, null);
        registry = { paneId: 'new-pane', ...STATUS_PANE_CONTEXT, issue: params.issue };
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
      statusPaneConfirmAttempts: 1,
      statusPaneWaitMs: 0,
    });

    assert.deepEqual(result, {
      status: 'replaced',
      oldPaneIds: ['old-pane'],
      newPaneIds: ['new-pane'],
      verified: true,
    });
    assert.equal(calls.length, 1);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartStatusPane: 旧paneIdのままの場合はfailedになりrestartResidentsのerrorsへ伝播する', () => {
  const workspace = makeWorkspace();
  try {
    const statusPane = restartStatusPane(workspace, workspace, {
      loadStatusPaneFn: () => ({ paneId: 'old-pane', ...STATUS_PANE_CONTEXT, issue: '471' }),
      isPaneAliveFn: () => true,
      runStatusPaneCommandFn: ({ subcommand }) => {
        if (subcommand === 'pane') return { ok: true, status: 0, stdout: '', stderr: '' };
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
      statusPaneConfirmAttempts: 1,
      statusPaneWaitMs: 0,
    });
    assert.deepEqual(statusPane, {
      status: 'failed',
      oldPaneIds: ['old-pane'],
      newPaneIds: ['old-pane'],
      verified: false,
      reason: '新しい監視ペインのpaneIdが旧paneIdから変わりませんでした',
    });

    const residents = restartResidents(workspace, {
      scriptsPath: workspace,
      preCapturedEntries: [],
      restartStatusPane: true,
      loadStatusPaneFn: () => ({ paneId: 'old-pane', ...STATUS_PANE_CONTEXT, issue: '471' }),
      isPaneAliveFn: () => true,
      runStatusPaneCommandFn: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
      statusPaneConfirmAttempts: 1,
      statusPaneWaitMs: 0,
    });
    assert.equal(residents.statusPane.status, 'failed');
    assert.match(residents.errors.join('\n'), /status-pane: 新しい監視ペインのpaneIdが旧paneIdから変わりませんでした/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartStatusPane: 新paneIdを確認できない場合はfailedを返す', () => {
  const workspace = makeWorkspace();
  try {
    let loadCount = 0;
    const result = restartStatusPane(workspace, workspace, {
      loadStatusPaneFn: () => {
        loadCount += 1;
        return loadCount === 1 ? { paneId: 'old-pane', issue: '471' } : null;
      },
      isPaneAliveFn: () => true,
      runStatusPaneCommandFn: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
      statusPaneConfirmAttempts: 1,
      statusPaneWaitMs: 0,
    });

    assert.deepEqual(result, {
      status: 'failed',
      oldPaneIds: ['old-pane'],
      newPaneIds: [],
      verified: false,
      reason: '監視ペインの旧paneIdまたは新paneIdを確認できませんでした',
    });
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartStatusPane: WezTermの終了失敗はunavailableとして返し、installの常駐結果を壊さない', () => {
  const workspace = makeWorkspace();
  try {
    const result = restartStatusPane(workspace, workspace, {
      loadStatusPaneFn: () => ({ paneId: 'old-pane', ...STATUS_PANE_CONTEXT, issue: '471' }),
      isPaneAliveFn: () => true,
      runStatusPaneCommandFn: () => ({ ok: false, status: 1, stderr: 'wezterm unavailable' }),
    });
    assert.equal(result.status, 'unavailable');
    assert.deepEqual(result.oldPaneIds, ['old-pane']);
    assert.match(result.reason, /wezterm unavailable/);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartStatusPane: 接続先が生存し監視ペインが既に不在のときはclose-paneを呼ばずpaneで再作成する', () => {
  const workspace = makeWorkspace();
  try {
    let registry = { paneId: 'old-pane', ...STATUS_PANE_CONTEXT, issue: '471' };
    const calls = [];
    const result = restartStatusPane(workspace, path.join(workspace, 'scripts'), {
      loadStatusPaneFn: () => registry,
      isPaneAliveFn: () => false,
      runStatusPaneCommandFn: (params) => {
        calls.push(params);
        assert.equal(params.subcommand, 'pane');
        assert.equal(params.statusPaneContext, null);
        registry = { paneId: 'new-pane', ...STATUS_PANE_CONTEXT, issue: params.issue };
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
      statusPaneConfirmAttempts: 1,
      statusPaneWaitMs: 0,
    });

    assert.deepEqual(result, {
      status: 'replaced',
      oldPaneIds: ['old-pane'],
      newPaneIds: ['new-pane'],
      verified: true,
    });
    assert.equal(calls.length, 1);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restartStatusPane: 監視ペインの生存照会が非staleエラーで失敗したときはunavailableで停止する', () => {
  const workspace = makeWorkspace();
  try {
    let commandCalled = false;
    const result = restartStatusPane(workspace, path.join(workspace, 'scripts'), {
      loadStatusPaneFn: () => ({ paneId: 'old-pane', ...STATUS_PANE_CONTEXT, issue: '471' }),
      isPaneAliveFn: () => {
        throw new Error('list failed');
      },
      runStatusPaneCommandFn: () => {
        commandCalled = true;
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
    });

    assert.equal(result.status, 'unavailable');
    assert.deepEqual(result.oldPaneIds, ['old-pane']);
    assert.match(result.reason, /list failed/);
    assert.equal(commandCalled, false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restart-residents CLI: 結果行はstdout、診断行はstderrへ書き分ける', () => {
  const stdout = [];
  const stderr = [];
  const code = writeResult({
    code: 1,
    lines: ['RESIDENT script=worker-supervisor.js status=failed'],
    errLines: ['restart-residents: 起動確認に失敗しました'],
  }, { write: (line) => stdout.push(line) }, { write: (line) => stderr.push(line) });

  assert.equal(code, 1);
  assert.deepEqual(stdout, ['RESIDENT script=worker-supervisor.js status=failed\n']);
  assert.deepEqual(stderr, ['restart-residents: 起動確認に失敗しました\n']);
});

