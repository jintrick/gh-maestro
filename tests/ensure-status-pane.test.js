'use strict';

const { installLivenessTestAdapter } = require('./helpers/process-liveness-test-double');
installLivenessTestAdapter();

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ensureStatusPaneLib = require('../scripts/shared/ensure-status-pane');
const paneLaunch = require('../scripts/shared/pane-launch');
const statusPaneRegistry = require('../scripts/shared/status-pane-registry');
const { installWeztermCommandPorts, weztermCall } = require('./_wezterm-command-recorder');

const { ensureStatusPane } = ensureStatusPaneLib;

const PANE_CONTEXT = Object.freeze({
  unixSocket: 'C:\\wezterm\\test-socket',
  targetPaneId: 'base-pane',
});

function paneEntry(paneId, extra = {}) {
  return { paneId, ...PANE_CONTEXT, ...extra };
}

function withTempWorkspace(fn) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-maestro-ensure-status-pane-'));
  fs.mkdirSync(path.join(workspace, '.gh-maestro'), { recursive: true });
  try {
    return fn(workspace);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

function baseParams(workspace = 'C:\\workspace') {
  return {
    workspace,
    scriptsPath: 'C:\\gh-maestro\\scripts',
  };
}

function listCall(result, connection) {
  const options = connection
    ? { env: { ...process.env, WEZTERM_UNIX_SOCKET: connection.unixSocket } }
    : {};
  return weztermCall(
    ['cli', '--no-auto-start', 'list', '--format', 'json'],
    result,
    options,
  );
}

function injectedDeps(overrides = {}) {
  const calls = {
    acquire: 0,
    release: 0,
    load: 0,
    alive: 0,
    launch: 0,
    save: 0,
  };
  const deps = {
    acquireLockFn: () => {
      calls.acquire++;
      return true;
    },
    releaseLockFn: () => { calls.release++; },
    loadStatusPaneFn: () => {
      calls.load++;
      return null;
    },
    isPaneAliveFn: () => {
      calls.alive++;
      return false;
    },
    launchInSplitPaneFn: () => {
      calls.launch++;
      return { paneId: '123' };
    },
    killPaneFn: () => ({ ok: true }),
    saveStatusPaneFn: () => { calls.save++; },
    getCurrentPaneTargetFn: () => ({ ...PANE_CONTEXT }),
    nowFn: () => 1760000000000,
  };
  return { calls, deps: { ...deps, ...overrides } };
}

test('ensureStatusPane: workspace または scriptsPath が無ければ副作用なしで拒否する', () => {
  const { calls, deps } = injectedDeps();

  const missingWorkspace = ensureStatusPane({ scriptsPath: 'scripts' }, deps);
  assert.deepEqual(missingWorkspace, {
    ok: false,
    stage: 'input',
    error: 'workspace と scriptsPath は必須です',
  });
  const missingScriptsPath = ensureStatusPane({ workspace: 'C:\\workspace' }, deps);
  assert.equal(missingScriptsPath.ok, false);
  assert.equal(missingScriptsPath.stage, 'input');
  assert.deepEqual(calls, { acquire: 0, release: 0, load: 0, alive: 0, launch: 0, save: 0 });
});

test('ensureStatusPane: 生存中の記録済みペインを再利用し起動・保存しない', () => {
  const { calls, deps } = injectedDeps({
    loadStatusPaneFn: () => {
      calls.load++;
      return paneEntry('42', { launchedAt: '2026-08-31T00:00:00.000Z' });
    },
    isPaneAliveFn: () => {
      calls.alive++;
      return true;
    },
  });

  const result = ensureStatusPane(baseParams(), deps);

  assert.deepEqual(result, { ok: true, paneId: '42', reused: true });
  assert.equal(calls.acquire, 1);
  assert.equal(calls.release, 1);
  assert.equal(calls.load, 1);
  assert.equal(calls.alive, 1);
  assert.equal(calls.launch, 0);
  assert.equal(calls.save, 0);
});

test('ensureStatusPane: 既存記録の接続先と基準ペインを使い、現在環境を参照しない', () => {
  // 記録の接続先と現在環境の接続先は別の値にする。同じ値だと、どちらを使ったか区別できない。
  const RECORDED = Object.freeze({ unixSocket: 'C:\\wezterm\\recorded-socket', targetPaneId: 'recorded-base' });
  const CURRENT = Object.freeze({ unixSocket: 'C:\\wezterm\\current-socket', targetPaneId: 'current-base' });
  let observedConnection = null;
  let launchParams = null;
  const { deps } = injectedDeps({
    loadStatusPaneFn: () => ({ paneId: 'old', ...RECORDED }),
    getCurrentPaneTargetFn: () => ({ ...CURRENT }),
    isPaneAliveFn: (paneId, connection) => {
      observedConnection = connection;
      return String(paneId) === RECORDED.targetPaneId;
    },
    launchInSplitPaneFn: (params) => {
      launchParams = params;
      return { paneId: 'new' };
    },
  });

  const result = ensureStatusPane(baseParams(), deps);

  assert.deepEqual(result, { ok: true, paneId: 'new', reused: false });
  assert.deepEqual(observedConnection, { unixSocket: 'C:\\wezterm\\recorded-socket', targetPaneId: 'recorded-base' });
  assert.deepEqual(launchParams.connection, { unixSocket: 'C:\\wezterm\\recorded-socket', targetPaneId: 'recorded-base' });
  assert.equal(launchParams.targetPaneId, 'recorded-base');
});

test('ensureStatusPane: 要求Issueと異なる生存ペインは終了して対象Issueで張り直す', () => {
  const calls = [];
  let saved = null;
  const { deps } = injectedDeps({
    loadStatusPaneFn: () => paneEntry('old', { issue: '470' }),
    isPaneAliveFn: () => true,
    killPaneFn: (paneId) => {
      calls.push(['kill', paneId]);
      return { ok: true, status: 0, stderr: '' };
    },
    removeStatusPaneFn: (workspace) => calls.push(['remove', workspace]),
    launchInSplitPaneFn: (params) => {
      calls.push(['launch', params.argv]);
      return { paneId: 'new' };
    },
    saveStatusPaneFn: (workspace, entry) => { saved = { workspace, entry }; },
  });

  const result = ensureStatusPane({ ...baseParams(), issue: 471 }, deps);

  assert.deepEqual(result, { ok: true, paneId: 'new', reused: false });
  assert.deepEqual(calls.map(([kind, value]) => [kind, typeof value === 'string' ? value : undefined]), [
    ['kill', 'old'],
    ['remove', 'C:\\workspace'],
    ['launch', undefined],
  ]);
  assert.equal(calls[2][1].at(-1), '471');
  assert.deepEqual(saved.entry, {
    paneId: 'new',
    ...PANE_CONTEXT,
    issue: '471',
    launchedAt: '2025-10-09T08:53:20.000Z',
  });
});

test('ensureStatusPane: Issue不一致ペインの終了に失敗した場合は再起動しない', () => {
  let launchCalled = false;
  const { deps } = injectedDeps({
    loadStatusPaneFn: () => paneEntry('old', { issue: '470' }),
    isPaneAliveFn: () => true,
    killPaneFn: () => ({ ok: false, status: 1, stderr: 'permission denied' }),
    launchInSplitPaneFn: () => {
      launchCalled = true;
      return { paneId: 'must-not-launch' };
    },
  });

  const result = ensureStatusPane({ ...baseParams(), issue: 471 }, deps);

  assert.deepEqual(result, {
    ok: false,
    stage: 'close',
    error: 'permission denied',
  });
  assert.equal(launchCalled, false);
});

test('ensureStatusPane: 未記録ペインを起動し status-pane.json の記録を更新する', () => {
  let launchParams = null;
  let saved = null;
  const { calls, deps } = injectedDeps({
    launchInSplitPaneFn: (params) => {
      calls.launch++;
      launchParams = params;
      return { paneId: 77 };
    },
    saveStatusPaneFn: (workspace, entry) => {
      calls.save++;
      saved = { workspace, entry };
    },
  });

  const result = ensureStatusPane({
    ...baseParams(),
    issue: 471,
    interval: 5,
    direction: 'right',
    percent: 20,
  }, deps);

  assert.deepEqual(result, { ok: true, paneId: '77', reused: false });
  assert.equal(launchParams.cwd, 'C:\\workspace');
  assert.equal(launchParams.direction, 'right');
  assert.equal(launchParams.percent, 20);
  assert.equal(launchParams.targetPaneId, PANE_CONTEXT.targetPaneId);
  assert.deepEqual(launchParams.connection, PANE_CONTEXT);
  assert.deepEqual(launchParams.argv, [
    process.execPath,
    path.join('C:\\gh-maestro\\scripts', 'worker-status.js'),
    'watch',
    '--workspace',
    'C:\\workspace',
    '--interval',
    '5',
    '--issue',
    '471',
  ]);
  assert.deepEqual(saved, {
    workspace: 'C:\\workspace',
    entry: {
      paneId: '77',
      ...PANE_CONTEXT,
      issue: '471',
      launchedAt: '2025-10-09T08:53:20.000Z',
    },
  });
  assert.equal(calls.acquire, 1);
  assert.equal(calls.release, 1);
});

test('ensureStatusPane: 初回の接続先または基準ペインを取得できなければ起動しない', () => {
  const { calls, deps } = injectedDeps({
    getCurrentPaneTargetFn: () => null,
  });

  const result = ensureStatusPane(baseParams(), deps);

  assert.deepEqual(result, {
    ok: false,
    stage: 'target',
    error: '現在のWezTerm接続先または基準pane-idを取得できません',
  });
  assert.equal(calls.launch, 0);
  assert.equal(calls.save, 0);
  assert.equal(calls.release, 1);
});

test('ensureStatusPane: 既存記録に接続先または基準ペインが無ければ起動しない', () => {
  const { calls, deps } = injectedDeps({
    loadStatusPaneFn: () => ({ paneId: 'legacy-pane' }),
  });

  const result = ensureStatusPane(baseParams(), deps);

  assert.deepEqual(result, {
    ok: false,
    stage: 'lookup',
    error: '監視ペイン記録の接続先または基準pane-idを取得できません',
  });
  assert.equal(calls.launch, 0);
  assert.equal(calls.save, 0);
});

test('ensureStatusPane: 死亡した記録済みペインは新規起動して記録を置き換える', () => {
  let launchCalls = 0;
  let savedPaneId = null;
  const { deps } = injectedDeps({
    loadStatusPaneFn: () => paneEntry('old'),
    isPaneAliveFn: (paneId) => String(paneId) === PANE_CONTEXT.targetPaneId,
    launchInSplitPaneFn: () => {
      launchCalls++;
      return { paneId: 'new' };
    },
    saveStatusPaneFn: (workspace, entry) => { savedPaneId = entry.paneId; },
  });

  const result = ensureStatusPane(baseParams(), deps);

  assert.deepEqual(result, { ok: true, paneId: 'new', reused: false });
  assert.equal(launchCalls, 1);
  assert.equal(savedPaneId, 'new');
});

test('ensureStatusPane: ロックを取得できなければ状態確認・起動・保存を行わない', () => {
  const { calls, deps } = injectedDeps({
    acquireLockFn: () => {
      calls.acquire++;
      return false;
    },
  });

  const result = ensureStatusPane(baseParams(), deps);

  assert.deepEqual(result, {
    ok: false,
    stage: 'lock',
    error: '監視ペインの保証ロックを取得できませんでした',
  });
  assert.deepEqual(calls, { acquire: 1, release: 0, load: 0, alive: 0, launch: 0, save: 0 });
});

test('ensureStatusPane: split-pane失敗は launch の失敗結果になりロックを解放する', () => {
  const { calls, deps } = injectedDeps({
    launchInSplitPaneFn: () => {
      calls.launch++;
      throw new Error('WezTerm not found');
    },
  });

  const result = ensureStatusPane(baseParams(), deps);

  assert.deepEqual(result, { ok: false, stage: 'launch', error: 'WezTerm not found' });
  assert.equal(calls.release, 1);
  assert.equal(calls.save, 0);
});

test('ensureStatusPane: 接続先が存在するpane一覧取得失敗は新規起動せず lookup の失敗結果を返す', () => {
  withTempWorkspace((workspace) => {
    const transientSocket = path.join(workspace, 'existing-socket');
    fs.writeFileSync(transientSocket, 'placeholder', 'utf8');
    installWeztermCommandPorts({
      listPanes: [listCall(
        { status: 1, stdout: '', stderr: 'wezterm unavailable' },
        { unixSocket: transientSocket },
      )],
    });
    let launchCalled = false;
    try {
      const result = ensureStatusPane({
        workspace,
        scriptsPath: path.join(__dirname, '..', 'scripts'),
      }, {
        acquireLockFn: () => true,
        releaseLockFn: () => {},
        loadStatusPaneFn: () => paneEntry('existing', { unixSocket: transientSocket }),
        launchInSplitPaneFn: () => {
          launchCalled = true;
          return { paneId: 'duplicate' };
        },
        saveStatusPaneFn: () => {},
      });

      assert.equal(result.ok, false);
      assert.equal(result.stage, 'lookup');
      assert.match(result.error, /外部コマンドの照会失敗/);
      assert.match(result.error, /wezterm cli list --format json/);
      assert.equal(launchCalled, false);
    } finally {
      paneLaunch._setWeztermListPanes(null);
    }
  });
});

test('ensureStatusPane: 消滅した記録接続先は現在の接続先へrebindし新しい記録を保存する', () => {
  withTempWorkspace((workspace) => {
    const oldSocket = path.join(workspace, 'deleted-socket');
    const currentContext = {
      unixSocket: path.join(workspace, 'current-socket'),
      targetPaneId: 'current-pane',
    };
    let launchParams = null;
    let savedEntry = null;
    installWeztermCommandPorts({
      listPanes: [listCall(
        { status: 1, stdout: '', stderr: 'failed to connect' },
        { unixSocket: oldSocket },
      )],
    });
    try {
      const result = ensureStatusPane({
        workspace,
        scriptsPath: path.join(__dirname, '..', 'scripts'),
        issue: 569,
      }, {
        acquireLockFn: () => true,
        releaseLockFn: () => {},
        loadStatusPaneFn: () => paneEntry('old-pane', {
          unixSocket: oldSocket,
          targetPaneId: 'old-target',
        }),
        getCurrentPaneTargetFn: () => currentContext,
        launchInSplitPaneFn: (params) => {
          launchParams = params;
          return { paneId: 'new-pane' };
        },
        saveStatusPaneFn: (savedWorkspace, entry) => {
          savedEntry = { savedWorkspace, entry };
        },
        nowFn: () => 1760000000000,
      });

      assert.deepEqual(result, { ok: true, paneId: 'new-pane', reused: false });
      assert.deepEqual(launchParams.connection, currentContext);
      assert.equal(launchParams.targetPaneId, currentContext.targetPaneId);
      assert.deepEqual(savedEntry, {
        savedWorkspace: workspace,
        entry: {
          paneId: 'new-pane',
          ...currentContext,
          issue: '569',
          launchedAt: '2025-10-09T08:53:20.000Z',
        },
      });
    } finally {
      paneLaunch._setWeztermListPanes(null);
    }
  });
});

test('ensureStatusPane: stale接続先でも現在環境を取得できなければ起動せず旧記録を保持する', () => {
  withTempWorkspace((workspace) => {
    const oldSocket = path.join(workspace, 'deleted-socket');
    installWeztermCommandPorts({
      listPanes: [listCall(
        { status: 1, stdout: '', stderr: 'failed to connect' },
        { unixSocket: oldSocket },
      )],
    });
    let launchCalled = false;
    try {
      const result = ensureStatusPane({
        workspace,
        scriptsPath: path.join(__dirname, '..', 'scripts'),
      }, {
        acquireLockFn: () => true,
        releaseLockFn: () => {},
        loadStatusPaneFn: () => paneEntry('old-pane', { unixSocket: oldSocket }),
        getCurrentPaneTargetFn: () => null,
        launchInSplitPaneFn: () => {
          launchCalled = true;
          return { paneId: 'must-not-launch' };
        },
        saveStatusPaneFn: () => { throw new Error('must-not-save'); },
      });

      assert.deepEqual(result, {
        ok: false,
        stage: 'target',
        error: '現在のWezTerm接続先または基準pane-idを取得できません',
      });
      assert.equal(launchCalled, false);
    } finally {
      paneLaunch._setWeztermListPanes(null);
    }
  });
});

test('ensureStatusPane: stale接続先でlaunchに失敗した場合は旧記録を置き換えない', () => {
  withTempWorkspace((workspace) => {
    const oldSocket = path.join(workspace, 'deleted-socket');
    const oldEntry = paneEntry('old-pane', { unixSocket: oldSocket, targetPaneId: 'old-target' });
    statusPaneRegistry.saveStatusPane(workspace, oldEntry);
    const storedOldEntry = statusPaneRegistry.loadStatusPane(workspace);
    installWeztermCommandPorts({
      listPanes: [listCall(
        { status: 1, stdout: '', stderr: 'failed to connect' },
        { unixSocket: oldSocket },
      )],
    });
    try {
      const result = ensureStatusPane({
        workspace,
        scriptsPath: path.join(__dirname, '..', 'scripts'),
        issue: 569,
      }, {
        getCurrentPaneTargetFn: () => ({ ...PANE_CONTEXT, unixSocket: path.join(workspace, 'current-socket') }),
        launchInSplitPaneFn: () => { throw new Error('split failed'); },
      });

      assert.deepEqual(result, { ok: false, stage: 'launch', error: 'split failed' });
      assert.deepEqual(statusPaneRegistry.loadStatusPane(workspace), storedOldEntry);
    } finally {
      paneLaunch._setWeztermListPanes(null);
    }
  });
});

test('ensureStatusPane: stale接続先でsaveに失敗した場合は旧記録を保持する', () => {
  withTempWorkspace((workspace) => {
    const oldSocket = path.join(workspace, 'deleted-socket');
    const oldEntry = paneEntry('old-pane', { unixSocket: oldSocket, targetPaneId: 'old-target' });
    statusPaneRegistry.saveStatusPane(workspace, oldEntry);
    const storedOldEntry = statusPaneRegistry.loadStatusPane(workspace);
    installWeztermCommandPorts({
      listPanes: [listCall(
        { status: 1, stdout: '', stderr: 'failed to connect' },
        { unixSocket: oldSocket },
      )],
    });
    let killed = null;
    try {
      const result = ensureStatusPane({
        workspace,
        scriptsPath: path.join(__dirname, '..', 'scripts'),
        issue: 569,
      }, {
        getCurrentPaneTargetFn: () => ({ ...PANE_CONTEXT, unixSocket: path.join(workspace, 'current-socket') }),
        launchInSplitPaneFn: () => ({ paneId: 'new-pane' }),
        saveStatusPaneFn: () => { throw new Error('disk full'); },
        killPaneFn: (paneId, connection) => {
          killed = { paneId, connection };
          return { ok: true, status: 0, stderr: '' };
        },
        nowFn: () => 1760000000000,
      });

      assert.deepEqual(result, { ok: false, stage: 'save', error: 'disk full' });
      assert.deepEqual(killed, {
        paneId: 'new-pane',
        connection: { ...PANE_CONTEXT, unixSocket: path.join(workspace, 'current-socket') },
      });
      assert.deepEqual(statusPaneRegistry.loadStatusPane(workspace), storedOldEntry);
    } finally {
      paneLaunch._setWeztermListPanes(null);
    }
  });
});

test('ensureStatusPane: 記録された接続先の別window/tabにあるペインを再利用する', () => {
  withTempWorkspace((workspace) => {
    statusPaneRegistry.saveStatusPane(workspace, paneEntry('existing-pane'));
    installWeztermCommandPorts({
      listPanes: [listCall(
        {
          status: 0,
          stdout: JSON.stringify([{
            pane_id: 'existing-pane',
            window_id: 17,
            tab_id: 23,
          }]),
          stderr: '',
        },
        PANE_CONTEXT,
      )],
    });
    let launchCalled = false;
    try {
      const result = ensureStatusPane({
        workspace,
        scriptsPath: path.join(__dirname, '..', 'scripts'),
      }, {
        acquireLockFn: () => true,
        releaseLockFn: () => {},
        launchInSplitPaneFn: () => {
          launchCalled = true;
          return { paneId: 'duplicate' };
        },
      });

      assert.deepEqual(result, { ok: true, paneId: 'existing-pane', reused: true });
      assert.equal(launchCalled, false);
    } finally {
      paneLaunch._setWeztermListPanes(null);
    }
  });
});

test('ensureStatusPane: primaryだけが壊れていればrecoveryを警告付きで再利用し二重起動しない', () => {
  withTempWorkspace((workspace) => {
    const primary = statusPaneRegistry.statusPanePath(workspace);
    fs.mkdirSync(path.dirname(primary), { recursive: true });
    fs.writeFileSync(primary, '{not json', 'utf8');
    statusPaneRegistry.saveStatusPaneRecovery(workspace, paneEntry('recovery-pane'));
    const warnings = [];
    let launchCalled = false;

    const result = ensureStatusPane({
      workspace,
      scriptsPath: path.join(__dirname, '..', 'scripts'),
    }, {
      acquireLockFn: () => true,
      releaseLockFn: () => {},
      loadStatusPaneFn: (ws) => statusPaneRegistry.loadStatusPane(ws, (message) => warnings.push(message)),
      isPaneAliveFn: () => true,
      launchInSplitPaneFn: () => {
        launchCalled = true;
        return { paneId: 'must-not-launch' };
      },
      saveStatusPaneFn: () => {},
    });

    assert.deepEqual(result, { ok: true, paneId: 'recovery-pane', reused: true });
    assert.equal(launchCalled, false);
    assert.match(warnings.join('\n'), /JSON構文エラー/);
    assert.match(warnings.join('\n'), new RegExp(primary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });
});

test('ensureStatusPane: primaryの読み取り失敗でもrecoveryを警告付きで再利用し二重起動しない', () => {
  withTempWorkspace((workspace) => {
    const primary = statusPaneRegistry.statusPanePath(workspace);
    fs.mkdirSync(primary, { recursive: true });
    statusPaneRegistry.saveStatusPaneRecovery(workspace, {
      paneId: 'recovery-readable',
      ...PANE_CONTEXT,
      launchedAt: '2026-08-26T09:00:00.000Z',
    });
    const warnings = [];
    let aliveCalled = false;
    let launchCalled = false;

    const result = ensureStatusPane({
      workspace,
      scriptsPath: path.join(__dirname, '..', 'scripts'),
    }, {
      acquireLockFn: () => true,
      releaseLockFn: () => {},
      loadStatusPaneFn: (ws) => statusPaneRegistry.loadStatusPane(ws, (message) => warnings.push(message)),
      isPaneAliveFn: () => {
        aliveCalled = true;
        return true;
      },
      launchInSplitPaneFn: () => {
        launchCalled = true;
        return { paneId: 'must-not-launch' };
      },
      saveStatusPaneFn: () => {},
    });

    assert.deepEqual(result, { ok: true, paneId: 'recovery-readable', reused: true });
    assert.equal(aliveCalled, true);
    assert.equal(launchCalled, false);
    assert.match(warnings.join('\n'), /読み取り失敗/);
    assert.match(warnings.join('\n'), new RegExp(primary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });
});

test('ensureStatusPane: primary破損とrecovery不在なら起動せずload失敗を返す', () => {
  withTempWorkspace((workspace) => {
    const primary = statusPaneRegistry.statusPanePath(workspace);
    fs.mkdirSync(path.dirname(primary), { recursive: true });
    fs.writeFileSync(primary, '{not json', 'utf8');
    let aliveCalled = false;
    let launchCalled = false;

    const result = ensureStatusPane({
      workspace,
      scriptsPath: path.join(__dirname, '..', 'scripts'),
    }, {
      acquireLockFn: () => true,
      releaseLockFn: () => {},
      isPaneAliveFn: () => {
        aliveCalled = true;
        return true;
      },
      launchInSplitPaneFn: () => {
        launchCalled = true;
        return { paneId: 'must-not-launch' };
      },
      saveStatusPaneFn: () => {},
    });

    assert.equal(result.ok, false);
    assert.equal(result.stage, 'load');
    assert.match(result.error, /有効な記録を取得できません/);
    assert.match(result.error, /JSON構文エラー/);
    assert.match(result.error, new RegExp(primary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(aliveCalled, false);
    assert.equal(launchCalled, false);
  });
});

test('ensureStatusPane: primaryとrecoveryの両方が壊れていれば起動せずload失敗を返す', () => {
  withTempWorkspace((workspace) => {
    const primary = statusPaneRegistry.statusPanePath(workspace);
    const recovery = statusPaneRegistry.statusPaneRecoveryPath(workspace);
    fs.mkdirSync(path.dirname(primary), { recursive: true });
    fs.writeFileSync(primary, '{not json', 'utf8');
    fs.writeFileSync(recovery, '{also not json', 'utf8');
    let launchCalled = false;

    const result = ensureStatusPane({
      workspace,
      scriptsPath: path.join(__dirname, '..', 'scripts'),
    }, {
      acquireLockFn: () => true,
      releaseLockFn: () => {},
      launchInSplitPaneFn: () => {
        launchCalled = true;
        return { paneId: 'must-not-launch' };
      },
      saveStatusPaneFn: () => {},
    });

    assert.equal(result.ok, false);
    assert.equal(result.stage, 'load');
    assert.match(result.error, /有効な記録を取得できません/);
    assert.match(result.error, /JSON構文エラー/);
    assert.equal(launchCalled, false);
  });
});

test('ensureStatusPane: 保存失敗は save の失敗結果になり作成後も成功扱いにしない', () => {
  const { calls, deps } = injectedDeps({
    saveStatusPaneFn: () => {
      calls.save++;
      throw new Error('disk full');
    },
  });

  const result = ensureStatusPane(baseParams(), deps);

  assert.deepEqual(result, { ok: false, stage: 'save', error: 'disk full' });
  assert.equal(calls.launch, 1);
  assert.equal(calls.release, 1);
});

test('ensureStatusPane: 保存失敗時は作成済みペインを補償的に終了する', () => {
  let killedPaneId = null;
  const { deps } = injectedDeps({
    killPaneFn: (paneId) => {
      killedPaneId = paneId;
      return { ok: true, status: 0 };
    },
    saveStatusPaneFn: () => {
      throw new Error('disk full');
    },
  });

  const result = ensureStatusPane(baseParams(), deps);

  assert.deepEqual(result, { ok: false, stage: 'save', error: 'disk full' });
  assert.equal(killedPaneId, '123');
});

test('ensureStatusPane: 補償終了失敗時は回復記録を残し、次回呼び出しでペインを再利用する', () => {
  withTempWorkspace((workspace) => {
    let launchCalls = 0;
    const firstResult = ensureStatusPane({
      workspace,
      scriptsPath: path.join(__dirname, '..', 'scripts'),
    }, {
      loadStatusPaneFn: () => null,
      isPaneAliveFn: () => false,
      launchInSplitPaneFn: () => {
        launchCalls++;
        return { paneId: 'recovery-pane' };
      },
      saveStatusPaneFn: () => {
        throw new Error('status record unavailable');
      },
      killPaneFn: () => ({ ok: false, status: 1, stderr: 'kill failed' }),
      getCurrentPaneTargetFn: () => ({ ...PANE_CONTEXT }),
      nowFn: () => 1760000000000,
    });

    assert.deepEqual(firstResult, {
      ok: false,
      stage: 'save',
      error: 'status record unavailable',
    });

    const { loadStatusPane } = require('../scripts/shared/status-pane-registry');
    assert.deepEqual(loadStatusPane(workspace), {
      paneId: 'recovery-pane',
      ...PANE_CONTEXT,
      launchedAt: '2025-10-09T08:53:20.000Z',
    });

    const secondResult = ensureStatusPane({
      workspace,
      scriptsPath: path.join(__dirname, '..', 'scripts'),
    }, {
      isPaneAliveFn: () => true,
      launchInSplitPaneFn: () => {
        launchCalls++;
        return { paneId: 'unexpected-duplicate' };
      },
      nowFn: () => 1760000000000,
    });

    assert.deepEqual(secondResult, { ok: true, paneId: 'recovery-pane', reused: true });
    assert.equal(launchCalls, 1);
  });
});

test('ensureStatusPane: 補償終了と回復記録がともに失敗しても保存失敗として返す', () => {
  const { deps } = injectedDeps({
    saveStatusPaneFn: () => {
      throw new Error('disk full');
    },
    killPaneFn: () => ({ ok: false, status: 1, stderr: 'kill denied' }),
    saveStatusPaneRecoveryFn: () => {
      throw new Error('recovery disk full');
    },
  });

  const result = ensureStatusPane(baseParams(), deps);

  assert.equal(result.ok, false);
  assert.equal(result.stage, 'save');
  assert.match(result.error, /disk full/);
  assert.match(result.error, /補償終了に失敗しました/);
  assert.match(result.error, /回復記録にも失敗しました/);
});

test('ensureStatusPane: 保持中ロックへの再入entrant呼び出しは二重起動せず拒否する', () => {
  let held = false;
  let nestedResult = null;
  let launchCalls = 0;
  const deps = {
    acquireLockFn: () => {
      if (held) return false;
      held = true;
      return true;
    },
    releaseLockFn: () => { held = false; },
    loadStatusPaneFn: () => null,
    isPaneAliveFn: () => false,
    launchInSplitPaneFn: () => {
      launchCalls++;
      nestedResult = ensureStatusPane(baseParams(), deps);
      return { paneId: 'only-one' };
    },
    saveStatusPaneFn: () => {},
    getCurrentPaneTargetFn: () => ({ ...PANE_CONTEXT }),
  };

  const result = ensureStatusPane(baseParams(), deps);

  assert.deepEqual(result, { ok: true, paneId: 'only-one', reused: false });
  assert.deepEqual(nestedResult, {
    ok: false,
    stage: 'lock',
    error: '監視ペインの保証ロックを取得できませんでした',
  });
  assert.equal(launchCalls, 1);
  assert.equal(held, false);
});

test('ensureStatusPane: 不正なstartup lockの保持者を回収せず起動を拒否する', () => {
  withTempWorkspace((workspace) => {
    const processLifecycle = require('../scripts/process-lifecycle');
    const lockPath = processLifecycle.startupLockPath(
      workspace,
      ensureStatusPaneLib.STATUS_PANE_LOCK_SCRIPT,
      ensureStatusPaneLib.STATUS_PANE_LOCK_WORKER,
    );
    const legacyLockPath = processLifecycle.legacyStartupLockPath(
      workspace,
      ensureStatusPaneLib.STATUS_PANE_LOCK_SCRIPT,
      ensureStatusPaneLib.STATUS_PANE_LOCK_WORKER,
    );
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.mkdirSync(path.dirname(legacyLockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: -1, startTime: '2020-01-01T00:00:00.000Z' }));
    fs.writeFileSync(legacyLockPath, JSON.stringify({ pid: -1, startTime: '2020-01-01T00:00:00.000Z' }));

    let launchCalls = 0;
    try {
      const result = ensureStatusPane({
        workspace,
        scriptsPath: path.join(__dirname, '..', 'scripts'),
      }, {
        loadStatusPaneFn: () => null,
        isPaneAliveFn: () => false,
        launchInSplitPaneFn: () => {
          launchCalls++;
          return { paneId: 'stale-reclaimed' };
        },
        saveStatusPaneFn: () => {},
        getCurrentPaneTargetFn: () => ({ ...PANE_CONTEXT }),
      });

      assert.equal(result.ok, false);
      assert.equal(result.stage, 'lock');
      assert.equal(launchCalls, 0);
      assert.equal(fs.existsSync(lockPath), true);
      assert.equal(fs.existsSync(legacyLockPath), true);
    } finally {
      try { fs.unlinkSync(lockPath); } catch {}
      try { fs.unlinkSync(legacyLockPath); } catch {}
    }
  });
});

test('ensureStatusPane: 既存 process-lifecycle のstartup lockを専用キーで再利用する', () => {
  withTempWorkspace((workspace) => {
    const processLifecycle = require('../scripts/process-lifecycle');
    const lockPath = processLifecycle.startupLockPath(
      workspace,
      ensureStatusPaneLib.STATUS_PANE_LOCK_SCRIPT,
      ensureStatusPaneLib.STATUS_PANE_LOCK_WORKER,
    );
    let launched = false;

    const result = ensureStatusPane({
      workspace,
        scriptsPath: path.join(__dirname, '..', 'scripts'),
    }, {
      loadStatusPaneFn: () => null,
      isPaneAliveFn: () => false,
      launchInSplitPaneFn: () => {
        launched = true;
        assert.ok(fs.existsSync(lockPath), '起動中は専用startup lockを保持する');
        return { paneId: 'lock-test' };
      },
      saveStatusPaneFn: () => {},
      getCurrentPaneTargetFn: () => ({ ...PANE_CONTEXT }),
    });

    assert.equal(result.ok, true);
    assert.equal(launched, true);
    assert.equal(fs.existsSync(lockPath), false, '完了時にstartup lockを解放する');
  });
});

test('ensureStatusPane: 記録のpaneIdとtargetPaneIdが両方不在のとき同一接続先の呼び出し元ペインへrebindしwezterm cli split-paneのargvを組み立てる', () => {
  withTempWorkspace((workspace) => {
    const scriptsPath = path.join(__dirname, '..', 'scripts');
    const liveSocket = path.join(workspace, 'live-socket');
    fs.writeFileSync(liveSocket, 'placeholder', 'utf8');
    statusPaneRegistry.saveStatusPane(workspace, {
      paneId: '9',
      unixSocket: liveSocket,
      targetPaneId: '0',
      launchedAt: '2026-12-08T00:00:00.000Z',
    });

    const listStdout = JSON.stringify([{ pane_id: 7 }]);
    let capturedSplit = null;
    paneLaunch._setWeztermListPanes(paneLaunch._createWeztermPort('list-panes', (_args, options) => {
      assert.equal(options?.env?.WEZTERM_UNIX_SOCKET, liveSocket);
      return { status: 0, stdout: listStdout, stderr: '' };
    }));
    paneLaunch._setWeztermSplitPane(paneLaunch._createWeztermPort('split-pane', (args, options) => {
      capturedSplit = { args, options };
      return { status: 0, stdout: '12\n', stderr: '' };
    }));

    try {
      const result = ensureStatusPane({ workspace, scriptsPath }, {
        getCurrentPaneTargetFn: () => ({ unixSocket: liveSocket, targetPaneId: '7' }),
        nowFn: () => 1760000000000,
      });

      assert.deepEqual(result, { ok: true, paneId: '12', reused: false });
      assert.ok(capturedSplit, 'split-pane が呼ばれること');
      assert.ok(capturedSplit.args.includes('split-pane'));
      const paneIdFlagIndex = capturedSplit.args.indexOf('--pane-id');
      assert.notEqual(paneIdFlagIndex, -1);
      assert.equal(capturedSplit.args[paneIdFlagIndex + 1], '7');
      assert.equal(capturedSplit.options?.env?.WEZTERM_UNIX_SOCKET, liveSocket);
      assert.deepEqual(statusPaneRegistry.loadStatusPane(workspace), {
        paneId: '12',
        unixSocket: liveSocket,
        targetPaneId: '7',
        launchedAt: '2025-10-09T08:53:20.000Z',
      });
    } finally {
      paneLaunch._setWeztermListPanes(null);
      paneLaunch._setWeztermSplitPane(null);
    }
  });
});

test('ensureStatusPane: 記録のpaneIdが不在でもtargetPaneIdが生存していれば呼び出し元と異なっても記録のtargetPaneIdでwezterm cli split-paneのargvを組み立てる', () => {
  withTempWorkspace((workspace) => {
    const scriptsPath = path.join(__dirname, '..', 'scripts');
    const liveSocket = path.join(workspace, 'live-socket');
    fs.writeFileSync(liveSocket, 'placeholder', 'utf8');
    statusPaneRegistry.saveStatusPane(workspace, {
      paneId: '9',
      unixSocket: liveSocket,
      targetPaneId: '0',
      launchedAt: '2026-12-08T00:00:00.000Z',
    });

    const listStdout = JSON.stringify([{ pane_id: 0 }, { pane_id: 7 }]);
    let capturedSplit = null;
    paneLaunch._setWeztermListPanes(paneLaunch._createWeztermPort('list-panes', (_args, options) => {
      assert.equal(options?.env?.WEZTERM_UNIX_SOCKET, liveSocket);
      return { status: 0, stdout: listStdout, stderr: '' };
    }));
    paneLaunch._setWeztermSplitPane(paneLaunch._createWeztermPort('split-pane', (args, options) => {
      capturedSplit = { args, options };
      return { status: 0, stdout: '15\n', stderr: '' };
    }));

    try {
      const result = ensureStatusPane({ workspace, scriptsPath }, {
        getCurrentPaneTargetFn: () => ({ unixSocket: liveSocket, targetPaneId: '7' }),
        nowFn: () => 1760000000000,
      });

      assert.deepEqual(result, { ok: true, paneId: '15', reused: false });
      assert.ok(capturedSplit, 'split-pane が呼ばれること');
      assert.ok(capturedSplit.args.includes('split-pane'));
      const paneIdFlagIndex = capturedSplit.args.indexOf('--pane-id');
      assert.notEqual(paneIdFlagIndex, -1);
      assert.equal(capturedSplit.args[paneIdFlagIndex + 1], '0');
      assert.equal(capturedSplit.options?.env?.WEZTERM_UNIX_SOCKET, liveSocket);
      assert.deepEqual(statusPaneRegistry.loadStatusPane(workspace), {
        paneId: '15',
        unixSocket: liveSocket,
        targetPaneId: '0',
        launchedAt: '2025-10-09T08:53:20.000Z',
      });
    } finally {
      paneLaunch._setWeztermListPanes(null);
      paneLaunch._setWeztermSplitPane(null);
    }
  });
});

test('ensureStatusPane: targetPaneId不在時に呼び出し元の接続先が異なるかペイン不在ならfail-closedで停止する', () => {
  const { calls: diffSocketCalls, deps: diffSocketDeps } = injectedDeps({
    loadStatusPaneFn: () => ({ paneId: '9', unixSocket: 'sock-recorded', targetPaneId: '0' }),
    isPaneAliveFn: () => false,
    getCurrentPaneTargetFn: () => ({ unixSocket: 'sock-other', targetPaneId: '7' }),
  });
  const diffSocketResult = ensureStatusPane(baseParams(), diffSocketDeps);
  assert.equal(diffSocketResult.ok, false);
  assert.equal(diffSocketResult.stage, 'target');
  assert.equal(diffSocketCalls.launch, 0);
  assert.equal(diffSocketCalls.save, 0);
  assert.equal(diffSocketCalls.release, 1);

  const { calls: deadCallerCalls, deps: deadCallerDeps } = injectedDeps({
    loadStatusPaneFn: () => ({ paneId: '9', unixSocket: 'sock-recorded', targetPaneId: '0' }),
    isPaneAliveFn: () => false,
    getCurrentPaneTargetFn: () => ({ unixSocket: 'sock-recorded', targetPaneId: '7' }),
  });
  const deadCallerResult = ensureStatusPane(baseParams(), deadCallerDeps);
  assert.equal(deadCallerResult.ok, false);
  assert.equal(deadCallerResult.stage, 'target');
  assert.equal(deadCallerCalls.launch, 0);
  assert.equal(deadCallerCalls.save, 0);
  assert.equal(deadCallerCalls.release, 1);

  const { calls: lookupErrCalls, deps: lookupErrDeps } = injectedDeps({
    loadStatusPaneFn: () => ({ paneId: '9', unixSocket: 'sock-recorded', targetPaneId: '0' }),
    isPaneAliveFn: (paneId) => {
      if (String(paneId) === '9') return false;
      throw new Error('list timeout');
    },
    getCurrentPaneTargetFn: () => ({ unixSocket: 'sock-recorded', targetPaneId: '7' }),
  });
  const lookupErrResult = ensureStatusPane(baseParams(), lookupErrDeps);
  assert.equal(lookupErrResult.ok, false);
  assert.equal(lookupErrResult.stage, 'lookup');
  assert.match(lookupErrResult.error, /list timeout/);
  assert.equal(lookupErrCalls.launch, 0);
  assert.equal(lookupErrCalls.save, 0);
  assert.equal(lookupErrCalls.release, 1);
});

test('formatEnsureStatusPaneFailure: 環境変数ではなく実際に使った接続先と分割元ペインを出力する', () => {
  const prevSocket = process.env.WEZTERM_UNIX_SOCKET;
  const prevPane = process.env.WEZTERM_PANE;
  process.env.WEZTERM_UNIX_SOCKET = 'env-socket-99';
  process.env.WEZTERM_PANE = 'env-pane-99';
  try {
    const { deps } = injectedDeps({
      loadStatusPaneFn: () => ({ paneId: '9', unixSocket: 'recorded-socket-1', targetPaneId: 'recorded-pane-0' }),
      isPaneAliveFn: (paneId) => String(paneId) === 'recorded-pane-0',
      launchInSplitPaneFn: () => {
        throw new Error('pane_id 0 invalid');
      },
    });

    const result = ensureStatusPane(baseParams(), deps);
    const formatted = ensureStatusPaneLib.formatEnsureStatusPaneFailure(result);

    assert.ok(formatted.includes('recorded-socket-1'));
    assert.ok(formatted.includes('recorded-pane-0'));
    assert.equal(formatted.includes('env-socket-99'), false);
    assert.equal(formatted.includes('env-pane-99'), false);
  } finally {
    if (prevSocket === undefined) delete process.env.WEZTERM_UNIX_SOCKET;
    else process.env.WEZTERM_UNIX_SOCKET = prevSocket;
    if (prevPane === undefined) delete process.env.WEZTERM_PANE;
    else process.env.WEZTERM_PANE = prevPane;
  }
});
