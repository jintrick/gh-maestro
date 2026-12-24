'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { cleanSpawnEnv } = require('../_spawn-env');
const { takeOverPrMonitor } = require('../../scripts/poll-pr-monitor');
const { killProcessTree } = require('../../scripts/shared/kill-tree');
const lease = require('../../scripts/shared/worker-lease');
const liveness = require('../../scripts/shared/process-liveness');

test('後発monitorは旧受信監視・旧PR監視とそれぞれの子を止めて引き継ぐ', { timeout: 18000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-monitor-handover-'));
  const runtime = path.join(dir, 'runtime');
  const previousRuntime = process.env.GH_MAESTRO_RUNTIME_DIR;
  process.env.GH_MAESTRO_RUNTIME_DIR = runtime;
  const leasePath = require.resolve('../../scripts/shared/worker-lease');
  const lifecyclePath = require.resolve('../../scripts/process-lifecycle');
  const livenessPath = require.resolve('../../scripts/shared/process-liveness');
  // 親は役割の endpoint を持って子を1つ起動する、旧 monitor の代わり。
  const script = [
    'const { spawn } = require("node:child_process");',
    'const liveness = require(process.argv[1]);',
    'const lease = require(process.argv[2]);',
    'const lifecycle = require(process.argv[3]);',
    'const workspace = process.argv[4];',
    'const role = process.argv[5];',
    'const ref = liveness.prepareSelf({ workspace, kind: "resident", name: role });',
    'lease.acquireResidentLease({ workspace, role, processRef: ref });',
    'lifecycle.registerProcess(workspace, { processRef: ref, script: process.argv[6], args: ["--plugin-monitor"] });',
    'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });',
    'process.stdout.write(JSON.stringify({ parent: process.pid, child: child.pid }) + "\\n");',
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const parents = [];
  const childPids = [];
  t.after(() => {
    for (const parent of parents) {
      if (parent.exitCode === null && parent.signalCode === null) {
        try { killProcessTree(parent.pid, { timeoutMs: 1000, sameGroupTreeOnly: true }); } catch {}
      }
    }
    for (const pid of childPids) {
      try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    if (previousRuntime === undefined) delete process.env.GH_MAESTRO_RUNTIME_DIR;
    else process.env.GH_MAESTRO_RUNTIME_DIR = previousRuntime;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const startOld = (role, scriptName) => new Promise((resolve, reject) => {
    const parent = spawn(process.execPath,
      ['-e', script, livenessPath, leasePath, lifecyclePath, dir, role, scriptName], {
        detached: true,
        windowsHide: true,
        env: { ...cleanSpawnEnv(), GH_MAESTRO_RUNTIME_DIR: runtime },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    parents.push(parent);
    const timer = setTimeout(() => reject(new Error('旧monitorの起動がタイムアウトしました')), 5000);
    let buffer = '';
    parent.stdout.on('data', (chunk) => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      clearTimeout(timer);
      try {
        const started = JSON.parse(buffer.trim());
        childPids.push(started.child);
        resolve(started);
      } catch (error) { reject(error); }
    });
    parent.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  const inboxRole = lease.msgPollRole('orchestrator');
  const oldInbox = await startOld(inboxRole, 'msg-poll.js');
  const oldPr = await startOld(lease.POLL_PR_MONITOR_ROLE, 'poll-pr-monitor.js');

  const processRef = liveness.prepareSelf({ workspace: dir, kind: 'resident', name: inboxRole });
  const acquired = lease.acquireResidentLease({
    workspace: dir, role: inboxRole, handoff: true, takeover: true, stopOwnerTree: true, processRef,
  });
  t.after(() => acquired.release?.());
  takeOverPrMonitor(dir);

  assert.equal(acquired.acquired, true);
  for (const pid of [oldInbox.parent, oldInbox.child, oldPr.parent, oldPr.child]) {
    assert.throws(() => process.kill(pid, 0), (error) => error.code === 'ESRCH');
  }
});