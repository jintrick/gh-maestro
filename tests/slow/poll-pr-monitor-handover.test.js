'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { cleanSpawnEnv } = require('../_spawn-env');
const { runPrMonitor } = require('../../scripts/poll-pr-monitor');
const { killProcessTree } = require('../../scripts/shared/kill-tree');

test('後発PR monitorは旧monitorと子の停止後に引き継ぐ', { timeout: 18000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-monitor-handover-'));
  const runtime = path.join(dir, 'runtime');
  const previousRuntime = process.env.GH_MAESTRO_RUNTIME_DIR;
  process.env.GH_MAESTRO_RUNTIME_DIR = runtime;
  const leasePath = require.resolve('../../scripts/shared/worker-lease');
  const lifecyclePath = require.resolve('../../scripts/process-lifecycle');
  const livenessPath = require.resolve('../../scripts/shared/process-liveness');
  const script = [
    'const { spawn } = require("node:child_process");',
    'const liveness = require(process.argv[1]);',
    'const lease = require(process.argv[2]);',
    'const lifecycle = require(process.argv[3]);',
    'const workspace = process.argv[4];',
    'const ref = liveness.prepareSelf({ workspace, kind: "resident", name: lease.POLL_PR_MONITOR_ROLE });',
    'lease.acquireResidentLease({ workspace, role: lease.POLL_PR_MONITOR_ROLE, processRef: ref });',
    'lifecycle.registerProcess(workspace, { processRef: ref, script: "poll-pr-monitor.js", args: ["--plugin-monitor"] });',
    'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });',
    'process.stdout.write(JSON.stringify({ parent: process.pid, child: child.pid }) + "\\n");',
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const parent = spawn(process.execPath, ['-e', script, livenessPath, leasePath, lifecyclePath, dir], {
    detached: true,
    windowsHide: true,
    env: { ...cleanSpawnEnv(), GH_MAESTRO_RUNTIME_DIR: runtime },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childPid;
  t.after(() => {
    if (parent.exitCode === null && parent.signalCode === null) {
      try { killProcessTree(parent.pid, { timeoutMs: 1000, sameGroupTreeOnly: true }); } catch {}
    }
    if (childPid) {
      try { process.kill(childPid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    if (previousRuntime === undefined) delete process.env.GH_MAESTRO_RUNTIME_DIR;
    else process.env.GH_MAESTRO_RUNTIME_DIR = previousRuntime;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const fixture = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('旧monitorの起動がタイムアウトしました')), 5000);
    let buffer = '';
    parent.stdout.on('data', (chunk) => {
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      clearTimeout(timer);
      try {
        const fixture = JSON.parse(buffer.trim());
        childPid = fixture.child;
        resolve(fixture);
      } catch (error) { reject(error); }
    });
    parent.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  await runPrMonitor({ workspace: dir, pluginMonitor: true }, {
    maxIterations: 1,
    readTargetFn: () => null,
    sleepFn: async () => {},
  });
  for (const pid of [fixture.parent, fixture.child]) {
    assert.throws(() => process.kill(pid, 0), (error) => error.code === 'ESRCH');
  }
});