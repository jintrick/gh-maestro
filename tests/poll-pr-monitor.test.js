'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runPrMonitor, spawnTarget, stopTarget } = require('../scripts/poll-pr-monitor');
const { validateReviewCursors } = require('../scripts/poll-reviews');
const { listUnprocessedResidentAuditEvents } = require('../scripts/shared/resident-audit');
const { createTestLiveness } = require('./helpers/process-liveness-test-double');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-monitor-'));
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-monitor-runtime-'));
  const previous = process.env.GH_MAESTRO_RUNTIME_DIR;
  process.env.GH_MAESTRO_RUNTIME_DIR = runtime;
  fs.mkdirSync(path.join(dir, '.gh-maestro'));
  t.after(() => {
    if (previous === undefined) delete process.env.GH_MAESTRO_RUNTIME_DIR;
    else process.env.GH_MAESTRO_RUNTIME_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(runtime, { recursive: true, force: true });
  });
  return dir;
}

test('破損した既読記録を保持し監視開始を拒否する', (t) => {
  const dir = workspace(t);
  const file = path.join(dir, '.gh-maestro', 'poll-sha-123');
  fs.writeFileSync(file, 'broken-sha');
  assert.throws(() => validateReviewCursors(dir), (error) => error.message.includes(file));
  assert.equal(fs.readFileSync(file, 'utf8'), 'broken-sha');
});

test('従来のテスト状態記録を受け入れる', (t) => {
  const dir = workspace(t);
  const file = path.join(dir, '.gh-maestro', 'poll-test-status-123');
  fs.writeFileSync(file, 'NONE::');
  assert.doesNotThrow(() => validateReviewCursors(dir));
});

test('既読記録を読めないときは記録を保持して停止する', (t) => {
  const dir = workspace(t);
  const file = path.join(dir, '.gh-maestro', 'poll-state-123');
  fs.writeFileSync(file, 'IC_1\n');
  const inaccessible = { ...fs, readFileSync: () => { throw new Error('read denied'); } };
  assert.throws(() => validateReviewCursors(dir, inaccessible), (error) => error.message.includes(file) && error.message.includes('read denied'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'IC_1\n');
});

test('切れた既読IDの記録を保持して停止する', (t) => {
  const dir = workspace(t);
  const file = path.join(dir, '.gh-maestro', 'poll-state-123');
  fs.writeFileSync(file, 'IC_1\nunfinished');
  assert.throws(() => validateReviewCursors(dir), (error) => error.message.includes(file));
  assert.equal(fs.readFileSync(file, 'utf8'), 'IC_1\nunfinished');
});

test('破損した既読記録があるとPR探索へ進まず通知する', async (t) => {
  const dir = workspace(t);
  const file = path.join(dir, '.gh-maestro', 'poll-state-123');
  fs.writeFileSync(file, 'unfinished');
  let attempts = 0;
  await runPrMonitor({ workspace: dir }, {
    maxIterations: 3,
    readTargetFn: () => ({ generation: 'g', issue: '1', noReviewManager: true, noReviewEvents: true }),
    sleepFn: () => new Promise((resolve) => setImmediate(resolve)),
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    writeStderrFn: () => {},
    recoverOrphanedSlowRunsFn: () => [],
    runPollPrDeps: {
      findPrFn: () => { attempts++; return '42'; },
      getPrStateFn: () => 'MERGED',
      recordMergeAndSnapshotFn: () => {},
      isSlowLayerDeclaredFn: () => false,
    },
    spawnPollReviewsFn: async () => 0,
  });
  assert.equal(attempts, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), 'unfinished');
  assert.ok(listUnprocessedResidentAuditEvents(dir).some(({ event }) => event.detail?.body?.includes(file)));
});

test('軽量監視でPR検出からコメントとマージが届く', async (t) => {
  const dir = workspace(t);
  const lines = [];
  let reviewCycle = 0;
  let iterations = 0;
  await runPrMonitor({ workspace: dir }, {
    maxIterations: 5,
    readTargetFn: () => ({ generation: 'g', issue: '1', noReviewManager: true, noReviewEvents: true }),
    sleepFn: async () => { iterations++; await new Promise((resolve) => setImmediate(resolve)); },
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    recoverOrphanedSlowRunsFn: () => [],
    writeStdoutFn: (line) => lines.push(line),
    writeStderrFn: () => {},
    runPollPrDeps: {
      findPrFn: () => '42',
      getPrStateFn: () => 'MERGED',
      recordMergeAndSnapshotFn: () => {},
      isSlowLayerDeclaredFn: () => false,
    },
    reviewDeps: {
      ghCaptureFn: (args) => {
        if (args.includes('state,headRefOid,author')) return `${reviewCycle ? 'MERGED' : 'OPEN'}|${'a'.repeat(40)}|author`;
        if (args.includes('comments')) return JSON.stringify({ comments: [{ id: 'comment-1', author: { login: 'alice' }, body: 'review text' }] });
        throw new Error(`軽量監視で予期しないAPI呼び出し: ${args.join(' ')}`);
      },
      sleepFn: async () => { reviewCycle++; },
    },
  });
  assert.ok(iterations > 0);
  assert.ok(lines.includes('PR_DETECTED:42\n'));
  assert.ok(lines.includes('PR_COMMENT:alice:review text\n'));
  assert.ok(lines.includes('PR_MERGED:42\n'));
});

test('監視中の例外で対象を一度だけ停止し、次の対象を監視する', async (t) => {
  const dir = workspace(t);
  let iteration = 0;
  let firstCalls = 0;
  const output = [];
  const target = (generation, issue) => ({ generation, issue, baseBranch: null, noReviewManager: true, noReviewEvents: true });
  await runPrMonitor({ workspace: dir }, {
    maxIterations: 5,
    readTargetFn: () => iteration < 3 ? target('one', '1') : target('two', '2'),
    sleepFn: async () => { iteration++; await new Promise((resolve) => setImmediate(resolve)); },
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    writeStdoutFn: (text) => output.push(text),
    writeStderrFn: () => {},
    recoverOrphanedSlowRunsFn: () => [],
    runPollPrDeps: {
      findPrFn: () => {
        if (iteration < 3) { firstCalls++; throw new Error('first-target-error'); }
        return '42';
      },
      getPrStateFn: () => 'MERGED',
      recordMergeAndSnapshotFn: () => {},
      isSlowLayerDeclaredFn: () => false,
    },
    spawnPollReviewsFn: async () => 0,
  });
  assert.equal(firstCalls, 1);
  assert.ok(output.includes('PR_DETECTED:42\n'));
  const events = listUnprocessedResidentAuditEvents(dir);
  assert.ok(events.some(({ event }) => event.detail?.body?.includes('first-target-error')));
});

test('レビュー監視の非同期エラーを通知し、次の対象を監視する', async (t) => {
  const dir = workspace(t);
  let iteration = 0;
  let reviewCalls = 0;
  const output = [];
  await runPrMonitor({ workspace: dir }, {
    maxIterations: 5,
    readTargetFn: () => ({ generation: iteration < 3 ? 'one' : 'two', issue: iteration < 3 ? '1' : '2', noReviewManager: true, noReviewEvents: true }),
    sleepFn: async () => { iteration++; await new Promise((resolve) => setImmediate(resolve)); },
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    writeStdoutFn: (line) => output.push(line),
    writeStderrFn: () => {},
    recoverOrphanedSlowRunsFn: () => [],
    runPollPrDeps: {
      findPrFn: () => iteration < 3 ? '41' : '42',
      getPrStateFn: () => 'MERGED',
      recordMergeAndSnapshotFn: () => {},
      isSlowLayerDeclaredFn: () => false,
    },
    spawnPollReviewsFn: async () => {
      reviewCalls++;
      if (reviewCalls === 1) throw new Error('review-async-error');
      return 0;
    },
  });
  assert.equal(reviewCalls, 2);
  assert.ok(output.includes('PR_DETECTED:42\n'));
  const events = listUnprocessedResidentAuditEvents(dir);
  assert.ok(events.some(({ event }) => event.detail?.body?.includes('review-async-error')));
});

test('対象切替後は新しい対象だけの通知が届く', async (t) => {
  const dir = workspace(t);
  let iteration = 0;
  let currentPr = '';
  let newCycles = 0;
  const output = [];
  await runPrMonitor({ workspace: dir }, {
    maxIterations: 6,
    readTargetFn: () => {
      return { generation: iteration < 2 ? 'old' : 'new', issue: iteration < 2 ? '1' : '2', noReviewManager: true, noReviewEvents: true };
    },
    sleepFn: async () => { iteration++; await new Promise((resolve) => setImmediate(resolve)); },
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    recoverOrphanedSlowRunsFn: () => [],
    writeStdoutFn: (line) => output.push(line),
    writeStderrFn: () => {},
    runPollPrDeps: {
      findPrFn: () => iteration < 2 ? '41' : '42',
      getPrStateFn: () => 'MERGED',
      recordMergeAndSnapshotFn: () => {},
      isSlowLayerDeclaredFn: () => false,
    },
    reviewDeps: {
      ghCaptureFn: (args) => {
        currentPr = args[2];
        if (args.includes('state,headRefOid,author')) return `${currentPr === '42' && newCycles ? 'MERGED' : 'OPEN'}|${'a'.repeat(40)}|author`;
        if (args.includes('comments')) return JSON.stringify({ comments: [{ id: `comment-${currentPr}`, author: { login: 'alice' }, body: `message-${currentPr}` }] });
        throw new Error('unexpected request');
      },
      sleepFn: () => {
        if (currentPr === '41') return new Promise((resolve) => setImmediate(resolve));
        newCycles++;
        return Promise.resolve();
      },
    },
  });
  const newTarget = output.indexOf('PR_DETECTED:42\n');
  assert.ok(newTarget > 0);
  assert.ok(output.slice(newTarget).includes('PR_COMMENT:alice:message-42\n'));
  assert.ok(!output.slice(newTarget).some((line) => line.includes('message-41')));
});

test('停止後に完了したslowから旧対象の通知を出さない', async (t) => {
  const dir = workspace(t);
  const output = [];
  let finishSlow;
  let finishReview;
  const active = spawnTarget({ generation: 'old', issue: '1', noReviewManager: true, noReviewEvents: false }, dir, {
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    writeStdoutFn: (line) => output.push(line),
    writeStderrFn: () => {},
    runPollPrDeps: {
      findPrFn: () => '41',
      getPrHeadFn: () => 'a'.repeat(40),
      isSlowLayerDeclaredFn: () => true,
      queryPrChecksFn: () => ({ ok: true, headSha: 'a'.repeat(40), checks: [] }),
      runSlowTestFn: async (_params, deps) => {
        await new Promise((resolve) => { finishSlow = resolve; });
        deps.writeStdoutFn('SLOW_TEST_RESULT:old\n');
      },
    },
    spawnPollReviewsFn: () => new Promise((resolve) => { finishReview = resolve; }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finishSlow, 'function');
  assert.equal(typeof finishReview, 'function');
  active.controller.abort();
  finishSlow();
  finishReview(0);
  await active.promise;
  assert.ok(output.includes('PR_DETECTED:41\n'));
  assert.ok(!output.includes('SLOW_TEST_RESULT:old\n'));
});

test('対象終了で生存を確認したslow子を停止する', async (t) => {
  const dir = workspace(t);
  const checker = createTestLiveness({ probePid: () => 'alive' });
  const ref = checker.captureProcess(12345, { workspace: dir, kind: 'slow-test', name: '41:head' });
  const killed = [];
  const active = { controller: new AbortController(), children: new Map([[12345, { ref }]]), promise: Promise.resolve() };
  await stopTarget(active, { liveness: checker, killProcessTreeFn: (pid) => killed.push(pid) });
  assert.equal(active.controller.signal.aborted, true);
  assert.deepEqual(killed, [12345]);
});

test('slow子の同一性を確認できないとき停止を報告し、PIDへ送信しない', async (t) => {
  const dir = workspace(t);
  const checker = createTestLiveness({ probePid: () => 'unknown' });
  const ref = checker.captureProcess(12345, { workspace: dir, kind: 'slow-test', name: '41:head' });
  const killed = [];
  const active = { controller: new AbortController(), children: new Map([[12345, { ref }]]), promise: Promise.resolve() };
  await assert.rejects(stopTarget(active, { liveness: checker, killProcessTreeFn: (pid) => killed.push(pid) }), /12345/);
  assert.deepEqual(killed, []);
});

test('poll-pr-monitor の引数エラーは CLI 境界で拒否される', () => {
  const result = spawnSync(process.execPath, [
    path.join(__dirname, '..', 'scripts', 'poll-pr-monitor.js'), '--unknown',
  ], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /未知のフラグ/);
});
