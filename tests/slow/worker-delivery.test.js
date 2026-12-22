'use strict';

// 実プロセスでしか確かめられない配送の性質。エージェントは node の待機プロセスで代える。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { killProcessTree } = require('../../scripts/shared/kill-tree');
const { readReceipt, cancelOrRead } = require('../../scripts/shared/launch-receipt');
const { waitForLegacyDelivery, tryClaimDelivery } = require('../../scripts/shared/delivery-handover');
const processLiveness = require('../../scripts/shared/process-liveness');
const { cleanSpawnEnv } = require('../_spawn-env');
const { startLivenessOwner, stopLivenessOwner, waitForLivenessOwnerExit } = require('../helpers/liveness-owner');

const HEADLESS_LAUNCH = require.resolve('../../scripts/shared/headless-launch');

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-delivery-slow-'));
}

async function waitFor(predicate, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const isAlive = (pid) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
};

test('中継を挟んで起動したワーカーは、受信監視のプロセスツリーを停止しても生き残る', async () => {
  const dir = makeDir();
  const logPath = path.join(dir, 'worker.log');
  const receiptPath = path.join(dir, 'receipts', 'one.json');
  const pidPath = path.join(dir, 'worker.pid');
  // 受信監視の代わり。中継で起動した後も動き続ける。
  const monitorSource = [
    `const { launchAgentHeadless } = require(${JSON.stringify(HEADLESS_LAUNCH)});`,
    "const fs = require('fs');",
    'const launched = launchAgentHeadless({',
    `  argv: [process.execPath, '-e', "console.log('agent-started'); setInterval(() => {}, 1000)"],`,
    `  cwd: ${JSON.stringify(dir)},`,
    `  logPath: ${JSON.stringify(logPath)},`,
    `  env: { GH_MAESTRO_WORKSPACE: ${JSON.stringify(dir)}, GH_MAESTRO_WORKER: 'issue-1-coder-slow' },`,
    '  viaRelay: true,',
    `  receiptPath: ${JSON.stringify(receiptPath)},`,
    '});',
    `fs.writeFileSync(${JSON.stringify(pidPath)}, String(launched.pid));`,
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const env = { ...cleanSpawnEnv(), GH_MAESTRO_RUNTIME_DIR: path.join(dir, 'runtime') };
  delete env.NODE_TEST_CONTEXT;
  delete env[require('../../scripts/shared/child-process').REAL_SPAWN_DISABLED_ENV];
  // Unix の killProcessTree はプロセスグループ単位なので、テスト自身と別のグループにする。
  const monitor = spawn(process.execPath, ['-e', monitorSource], {
    env, stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32',
  });
  let workerPid = null;
  try {
    await waitFor(() => fs.existsSync(pidPath) && fs.existsSync(logPath)
      && fs.readFileSync(logPath, 'utf8').includes('agent-started'), 'worker start');
    workerPid = Number(fs.readFileSync(pidPath, 'utf8'));
    assert.equal(readReceipt(receiptPath).state, 'launched');

    killProcessTree(monitor.pid);
    await waitFor(() => !isAlive(monitor.pid), 'monitor exit');

    assert.equal(isAlive(workerPid), true);
  } finally {
    try {
      if (isAlive(monitor.pid)) killProcessTree(monitor.pid);
    } finally {
      try {
        // 起動待ちが失敗した場合も、切り離されたワーカーを起動記録から特定して止める。
        // まだ起動していなければ cancelOrRead が取り消すので、遅れて起動することもない。
        const receipt = cancelOrRead(receiptPath);
        const pids = new Set([workerPid, receipt.pid]);
        if (fs.existsSync(pidPath)) pids.add(Number(fs.readFileSync(pidPath, 'utf8')));
        for (const pid of pids) if (pid && isAlive(pid)) killProcessTree(pid);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  }
});

test('古い配送側の endpoint がある間は配送を確保せず、終了した後に確保する', async () => {
  const dir = makeDir();
  const owner = startLivenessOwner({
    workspace: dir, runtimeRoot: process.env.GH_MAESTRO_RUNTIME_DIR, kind: 'resident', name: 'worker-supervisor',
  });
  try {
    assert.equal(tryClaimDelivery({ workspace: dir, liveness: processLiveness }).claimed, false);
    assert.equal(waitForLegacyDelivery({ workspace: dir, deadlineMs: 200 }), 'timeout');

    stopLivenessOwner(owner);
    await waitForLivenessOwnerExit(owner);

    assert.equal(waitForLegacyDelivery({ workspace: dir }), 'gone');
    const claim = tryClaimDelivery({ workspace: dir });
    assert.equal(claim.claimed, true);
    claim.release();
  } finally {
    stopLivenessOwner(owner);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
