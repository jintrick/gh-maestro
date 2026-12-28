'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { killProcessTree } = require('../scripts/shared/kill-tree');

test('rootと同じグループの子孫を止め、兄弟と別グループの Review Manager に送信しない', () => {
  const killed = [];
  const result = killProcessTree(100, {
    platform: 'linux',
    sameGroupTreeOnly: true,
    spawnSyncFn: () => ({ status: 0, stdout: '100 50 50\n101 100 50\n102 101 50\n103 50 50\n104 100 104\n' }),
    killFn: (pid) => killed.push(pid),
    hasNotExitedFn: () => false,
    timeoutMs: 1,
  });
  assert.deepEqual(new Set(killed), new Set([100, 101, 102]));
  assert.deepEqual(new Set(result.pids), new Set([100, 101, 102]));
});

test('子孫の停止を確認できなければ失敗する', () => {
  assert.throws(() => killProcessTree(100, {
    platform: 'linux',
    sameGroupTreeOnly: true,
    spawnSyncFn: () => ({ status: 0, stdout: '100 50 50\n101 100 50\n' }),
    killFn: () => {},
    hasNotExitedFn: (pid) => pid === 101,
    timeoutMs: 0,
  }), /101/);
});

function windowsRows(rows) {
  return JSON.stringify(rows.map(([pid, parentPid, startedAt]) => ({ pid, parentPid, startedAt })));
}

test('Windows: 停止対象より前に起動したプロセスは親の番号が一致しても停止確認の対象にしない', () => {
  // 200 は番号100が使い回される前の親から起動した無関係なプロセス、201 はその子。
  const result = killProcessTree(100, {
    platform: 'win32',
    spawnSyncFn: (command) => (command === 'powershell'
      ? { status: 0, stdout: windowsRows([
        [100, 1, '639000000000000500'],
        [101, 100, '639000000000000500'],
        [102, 101, '639000000000000900'],
        [200, 100, '639000000000000499'],
        [201, 200, '639000000000000950'],
      ]) }
      : { status: 0, stdout: '', stderr: '' }),
    hasNotExitedFn: (pid) => pid >= 200,
    timeoutMs: 0,
  });
  assert.deepEqual(new Set(result.pids), new Set([100, 101, 102]));
});

test('Windows: 起動時刻を比べられない子が残っていれば停止済みと扱わない', () => {
  for (const rows of [
    [[101, 100, '639000000000000600']], // root が列挙前に終了
    [[100, 1, '639000000000000500'], [101, 100, null]],
  ]) {
    assert.throws(() => killProcessTree(100, {
      platform: 'win32',
      spawnSyncFn: (command) => (command === 'powershell'
        ? { status: 0, stdout: windowsRows(rows) }
        : { status: 0, stdout: '', stderr: '' }),
      hasNotExitedFn: (pid) => pid === 101,
      timeoutMs: 0,
    }), /残存PID: 101/);
  }
});

test('Windows: 列挙結果の形が不正なら停止を実行せず失敗する', () => {
  for (const stdout of ['{broken', '[7]', '[{"pid":101,"parentPid":100,"startedAt":"yesterday"}]', '[{"parentPid":100}]']) {
    const commands = [];
    assert.throws(() => killProcessTree(100, {
      platform: 'win32',
      spawnSyncFn: (command) => { commands.push(command); return { status: 0, stdout }; },
      hasNotExitedFn: () => false,
      timeoutMs: 0,
    }), /列挙結果/, stdout);
    assert.deepEqual(commands, ['powershell'], stdout);
  }
});
