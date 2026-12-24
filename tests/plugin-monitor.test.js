'use strict';

// 1つの plugin monitor で、受信監視（配送を含む）と PR 監視が互いを止めないことを確かめる。

const { installLivenessTestAdapter } = require('./helpers/process-liveness-test-double');
installLivenessTestAdapter();

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const msgPoll = require('../scripts/msg-poll');
const readStateLib = require('../scripts/shared/read-state');
const headlessLaunch = require('../scripts/shared/headless-launch');
const workerDelivery = require('../scripts/shared/worker-delivery');
const closedPrGuard = require('../scripts/shared/closed-pr-guard');
const processLiveness = require('../scripts/shared/process-liveness');
const workerLease = require('../scripts/shared/worker-lease');
const { runPluginMonitor } = require('../scripts/shared/plugin-monitor');

delete process.env.GH_MAESTRO_WORKSPACE;
delete process.env.GH_MAESTRO_WORKER;

const fakeLiveness = processLiveness.createLiveness({ probePid: () => 'alive', readStartTime: () => '2026-07-25T00:00:00.000Z' });
msgPoll._setParentLiveness(fakeLiveness);
workerLease._setLiveness(fakeLiveness);
workerDelivery._setSleep(() => {});

afterEach(() => {
  msgPoll._setTryClaimDelivery(null);
  msgPoll._setWaitForLegacyDelivery(null);
  headlessLaunch._setRelaySpawnSync(null);
  workerDelivery._setObserveWorker(null);
});

const comment = (id, to, from) => ({
  id,
  created_at: `2026-07-25T00:00:0${id}Z`,
  author_association: 'MEMBER',
  body: `<!-- gh-maestro ${JSON.stringify({ v: 1, to, from })} -->\n> ${id}`,
});
const REPORT = comment(3, 'orchestrator', 'issue-5-coder-a');

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, '期待した出力が届きません');
    await nextTurn();
  }
}

// 受信側は実際の scanOnce、PR側は実際の runPrMonitor を使い、gh とプロセス起動だけを差し替える。
async function withMonitor(t, {
  comments = [REPORT], workersText, prepare, findPr = () => '42', readTarget, previousStopError = null,
  wrapScan = (scan) => scan, intervalMs = 60000, run,
  repoView = () => ({ status: 0, stdout: 'test/repo\n' }), prDeps = {},
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-plugin-monitor-'));
  const meta = path.join(dir, '.gh-maestro');
  const workers = { 'issue-5-coder-a': { pid: 456, agentId: 'agy', issue: 5 } };
  fs.mkdirSync(path.join(meta, 'worktrees', 'issue-5-coder-a'), { recursive: true });
  assert.equal(readStateLib.initializeState(dir, 'orchestrator', { byIssue: {}, generation: 'test' }).ok, true);
  fs.writeFileSync(path.join(meta, 'workers.json'), workersText ?? JSON.stringify(workers));
  if (prepare) prepare(meta);

  const counts = { fetches: 0, launches: 0, prLookups: 0 };
  const output = [];
  msgPoll._setGhRepoView(repoView);
  msgPoll._setGhApiComments(() => { counts.fetches++; return { status: 0, stdout: JSON.stringify(comments) }; });
  msgPoll._setTryClaimDelivery(() => ({ claimed: true, release() {} }));
  msgPoll._setWaitForLegacyDelivery(() => 'gone');
  closedPrGuard._setListFn(() => ({ status: 0, stdout: '[]', stderr: '' }));
  headlessLaunch._setRelaySpawnSync(() => { counts.launches++; return { status: 0, stdout: JSON.stringify({ pid: 999 }), stderr: '' }; });
  workerDelivery._setObserveWorker((entry) => (entry.pid === 999 ? 'alive' : 'dead'));

  const main = msgPoll.main(['orchestrator', '--workspace', dir, '--plugin-monitor']);
  assert.equal(main.code, 0, main.errLines.join('\n'));
  // 受信側の出力も PR 側・通知と同じ配列へ集める。
  let drained = 0;
  const scan = () => {
    main.scanOnce();
    output.push(...main.lines.slice(drained));
    drained = main.lines.length;
  };
  let tick = null;
  const monitor = runPluginMonitor({
    workspace: dir, scan: wrapScan(scan), intervalMs, writeOut: (line) => output.push(line), previousStopError,
  }, {
    ...(intervalMs === 60000 ? { setIntervalFn: (fn) => { tick = fn; return 0; }, clearIntervalFn: () => {} } : {}),
    prDeps: {
      readTargetFn: readTarget || (() => ({ generation: 'g', issue: '1', noReviewManager: true, noReviewEvents: true })),
      sleepFn: nextTurn,
      resolveRepoFn: () => ({ ok: true, repo: 'test/repo' }),
      writeStdoutFn: (chunk) => output.push(chunk.trimEnd()),
      writeStderrFn: () => {},
      recoverOrphanedSlowRunsFn: () => [],
      runPollPrDeps: {
        findPrFn: () => { counts.prLookups++; return findPr(comments); },
        getPrStateFn: () => 'MERGED',
        recordMergeAndSnapshotFn: () => {},
        isSlowLayerDeclaredFn: () => false,
      },
      monitorReviewsFn: async () => 0,
      ...prDeps,
    },
  });
  t.after(async () => {
    await monitor.stop();
    main.releaseDelivery();
    main.residentLease.release();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await run({ output, counts, tick: () => tick(), dir });
}

const count = (output, line) => output.filter((item) => item === line).length;
const notifications = (output, text) => output.filter((line) => line.startsWith('RESIDENT_NOTIFICATION:') && line.includes(text));

test('1つの monitor が受信通知と PR 通知を1回ずつ出す', (t) => withMonitor(t, {
  run: async ({ output, tick }) => {
    await until(() => output.includes('PR_DETECTED:42'));
    tick();
    assert.equal(count(output, 'NEW_MESSAGE:5:3'), 1);
    assert.equal(count(output, 'PR_DETECTED:42'), 1);
  },
}));

test('PR 監視が例外で終わると理由を通知し、受信は続く', (t) => {
  const comments = [];
  return withMonitor(t, {
    comments,
    readTarget: () => { throw new Error('target-broken'); },
    run: async ({ output, tick }) => {
      await until(() => notifications(output, 'target-broken').length === 1);
      comments.push(REPORT);
      tick();
      assert.equal(count(output, 'NEW_MESSAGE:5:3'), 1);
    },
  });
});

test('受信の巡回の例外は1回だけ通知し、PR 監視は続く', (t) => {
  let failures = 2;
  return withMonitor(t, {
    wrapScan: (scan) => () => {
      if (failures-- > 0) throw new Error('scan-broken');
      scan();
    },
    run: async ({ output, tick }) => {
      tick();
      tick();
      await until(() => output.includes('PR_DETECTED:42'));
      assert.equal(notifications(output, 'scan-broken').length, 1);
      assert.equal(count(output, 'NEW_MESSAGE:5:3'), 1);
    },
  });
});

test('PR の照会が受信の間隔より長引いても、受信の通知は失われず二重にも出ない', (t) => {
  const comments = [];
  return withMonitor(t, {
    comments,
    intervalMs: 5,
    findPr: (list) => {
      list.push(REPORT);
      const end = Date.now() + 30;
      while (Date.now() < end);
      return '42';
    },
    run: async ({ output, counts }) => {
      await until(() => output.includes('NEW_MESSAGE:5:3'));
      const fetched = counts.fetches;
      await until(() => counts.fetches >= fetched + 3);
      assert.equal(count(output, 'NEW_MESSAGE:5:3'), 1);
    },
  });
});

test('既読の記録が壊れていれば PR 監視だけを始めず、受信と配送は始める', (t) => withMonitor(t, {
  comments: [REPORT, comment(1, 'issue-5-coder-a', 'orchestrator')],
  prepare: (meta) => fs.writeFileSync(path.join(meta, 'poll-state-123'), 'unfinished'),
  run: async ({ output, counts }) => {
    await nextTurn();
    assert.equal(notifications(output, 'poll-state-123').length, 1);
    assert.equal(counts.prLookups, 0);
    assert.equal(count(output, 'NEW_MESSAGE:5:3'), 1);
    assert.equal(counts.launches, 1);
  },
}));

test('旧 monitor のツリーを止められなかったときは理由を通知し、PR 監視を始めない', (t) => withMonitor(t, {
  previousStopError: 'tree-stop-failed',
  run: async ({ output, counts }) => {
    await nextTurn();
    assert.equal(notifications(output, 'tree-stop-failed').length, 1);
    assert.equal(counts.prLookups, 0);
    assert.equal(count(output, 'NEW_MESSAGE:5:3'), 1);
  },
}));

test('workers.json が壊れていても PR 監視は続く', (t) => withMonitor(t, {
  workersText: '{broken',
  run: async ({ output, counts }) => {
    await until(() => output.includes('PR_DETECTED:42'));
    assert.equal(notifications(output, 'workers.json').length, 1);
    assert.equal(counts.fetches, 0);
  },
}));

test('受信側と PR 側がどちらも解決できない状態から回復すると、両方の通知が届く', (t) => {
  let recovered = false;
  let now = 0;
  return withMonitor(t, {
    repoView: () => (recovered ? { status: 0, stdout: 'test/repo\n' } : { status: 1, stderr: 'no-remote' }),
    prDeps: {
      nowFn: () => now,
      resolveRepoFn: () => (recovered ? { ok: true, repo: 'test/repo' } : { ok: false, error: 'no-remote' }),
    },
    run: async ({ output, tick }) => {
      await until(() => { tick(); return notifications(output, 'poll-pr-monitor.js').length > 0; });
      recovered = true;
      now = 30000;
      await until(() => { tick(); return output.includes('NEW_MESSAGE:5:3') && output.includes('PR_DETECTED:42'); });
      assert.equal(notifications(output, '"source":"msg-poll.js"').length, 1);
      assert.equal(notifications(output, '"source":"poll-pr-monitor.js"').length, 1);
      assert.equal(count(output, 'NEW_MESSAGE:5:3'), 1);
      assert.equal(count(output, 'PR_DETECTED:42'), 1);
    },
  });
});

test('stop は PR 監視の停止が終わるまで解決せず、巡回の予約を取り消す', async () => {
  let finishStop;
  let aborted = false;
  let cleared = null;
  const monitor = runPluginMonitor({ workspace: 'unused', scan: () => {}, intervalMs: 1000, writeOut: () => {} }, {
    takeOverPrMonitorFn: () => {},
    runPrMonitorFn: ({ signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { aborted = true; });
      finishStop = resolve;
    }),
    setIntervalFn: () => 'timer',
    clearIntervalFn: (timer) => { cleared = timer; },
  });
  await nextTurn();
  let stopped = false;
  const stopping = monitor.stop().then(() => { stopped = true; });
  await nextTurn();
  assert.equal(aborted, true);
  assert.equal(cleared, 'timer');
  assert.equal(stopped, false);
  finishStop();
  await stopping;
});
