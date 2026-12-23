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
