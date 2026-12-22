'use strict';

// 起動記録は「起動した／していない」を一方に確定させる。実物の shim を動かして確かめる。
// エージェントは node の1行で代える。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const processLiveness = require('../scripts/shared/process-liveness');
const { createReceipt, readReceipt, cancelOrRead } = require('../scripts/shared/launch-receipt');
const { cleanSpawnEnv } = require('./_spawn-env');

const SHIM = require.resolve('../scripts/shared/headless-shim');

function runShim(dir, receiptPath) {
  const marker = path.join(dir, 'agent-ran');
  const argv = [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`];
  const { env } = processLiveness.createChildLivenessEnv({
    env: cleanSpawnEnv(), workspace: dir, kind: 'worker', name: 'issue-1-coder-receipt',
  });
  const result = spawnSync(process.execPath,
    [SHIM, JSON.stringify(argv), path.join(dir, 'worker.log'), 'null', receiptPath],
    { env: { ...cleanSpawnEnv(), ...env }, encoding: 'utf8', timeout: 15000 });
  return { status: result.status, ran: fs.existsSync(marker) };
}

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-shim-receipt-'));
  try { fn(dir, path.join(dir, 'receipts', 'one.json')); }
  finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

test('shim は起動記録を作ってからエージェントを起動し、後からの取り消しは成立しない', () => {
  withDir((dir, receiptPath) => {
    assert.deepEqual(runShim(dir, receiptPath), { status: 0, ran: true });
    assert.equal(cancelOrRead(receiptPath).state, 'launched');
  });
});

test('取り消された起動では、shim はエージェントを起動しない', () => {
  withDir((dir, receiptPath) => {
    createReceipt(receiptPath, { state: 'cancelled' });
    assert.deepEqual(runShim(dir, receiptPath), { status: 1, ran: false });
    assert.equal(readReceipt(receiptPath).state, 'cancelled');
  });
});

const RELAY = require.resolve('../scripts/shared/headless-relay');

const runRelay = (input) => spawnSync(process.execPath, [RELAY], {
  env: cleanSpawnEnv(), input, encoding: 'utf8', timeout: 15000,
});

test('中継は渡された引数で node を起動し、その pid を返して終了する', () => {
  withDir((dir) => {
    const marker = path.join(dir, 'started');
    const source = `require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid))`;
    const result = runRelay(JSON.stringify({ shimArgs: ['-e', source], cwd: os.tmpdir() }));
    assert.equal(result.status, 0, result.stderr);

    const deadline = Date.now() + 10000;
    while (!(fs.existsSync(marker) && fs.readFileSync(marker, 'utf8')) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    assert.equal(Number(fs.readFileSync(marker, 'utf8')), JSON.parse(result.stdout).pid);
  });
});

test('中継は形式が不正な入力では起動せず終了コード1', () => {
  const result = runRelay(JSON.stringify({ shimArgs: [], cwd: os.tmpdir() }));
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
});
