'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { runPrMonitor, spawnTarget, stopTarget, takeOverPrMonitor } = require('../scripts/poll-pr-monitor');
const { validateReviewCursors } = require('../scripts/poll-reviews');
const { recoverOrphanedSlowRuns } = require('../scripts/poll-pr');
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

test('旧監視の停止後、PIDのないslow予約を回収して監視する', async (t) => {
  const dir = workspace(t);
  const head = 'a'.repeat(40);
  const file = path.join(dir, '.gh-maestro', 'poll-slow-test-41.json');
  fs.writeFileSync(file, JSON.stringify({ runs: { [head]: { status: 'running', testedHead: head, startedAt: '2026-01-01T00:00:00.000Z' } } }));
  const output = [];
  takeOverPrMonitor(dir);
  await runPrMonitor({ workspace: dir }, {
    maxIterations: 3,
    readTargetFn: () => ({ generation: 'g', issue: '1', noReviewManager: true, noReviewEvents: true }),
    sleepFn: () => new Promise((resolve) => setImmediate(resolve)),
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    writeStdoutFn: (line) => output.push(line), writeStderrFn: () => {},
    runPollPrDeps: { findPrFn: () => '42', isSlowLayerDeclaredFn: () => false,
      getPrStateFn: () => 'MERGED', recordMergeAndSnapshotFn: () => {} },
    monitorReviewsFn: async () => 0,
  });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).runs[head].status, 'unavailable');
  assert.ok(output.includes('PR_DETECTED:42\n'));
});

for (const [description, entry] of [
  ['生死不明のPID', { status: 'running', pid: 12345 }],
  ['PIDが欠けた識別情報', { status: 'running', startedAt: '2026-01-01T00:00:00.000Z', resourceKey: 'damaged' }],
  ['開始日時が欠けた予約', { status: 'running' }],
]) {
  test(`旧slowの${description}は監視開始を拒否し記録を保持する`, async (t) => {
    const dir = workspace(t);
    const head = 'b'.repeat(40);
    const pr = '41';
    const file = path.join(dir, '.gh-maestro', `poll-slow-test-${pr}.json`);
    const checker = createTestLiveness({ probePid: () => 'unknown' });
    checker.prepareSelf = require('../scripts/shared/process-liveness').prepareSelf;
    const stored = entry.pid ? checker.writeRef(entry, checker.captureProcess(entry.pid, { workspace: dir, kind: 'slow-test', name: pr })) : entry;
    const original = JSON.stringify({ runs: { [head]: stored } });
    fs.writeFileSync(file, original);
    assert.throws(() => recoverOrphanedSlowRuns(dir, { liveness: checker, writeStdoutFn: () => {} }));
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.throws(() => takeOverPrMonitor(dir, { liveness: checker }),
      (error) => error.message.includes(pr) && error.message.includes(head));
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  });
}

test('旧PR監視の生死を判定できないときは何も止めず、引き継がない', (t) => {
  const dir = workspace(t);
  const kills = [];
  assert.throws(() => takeOverPrMonitor(dir, {
    liveness: { observeResource: () => ({ state: 'unknown' }) },
    killProcessTreeFn: (pid) => kills.push(pid),
  }));
  assert.deepEqual(kills, []);
});

test('旧PR監視の停止に失敗したら引き継がない', (t) => {
  const dir = workspace(t);
  assert.throws(() => takeOverPrMonitor(dir, {
    liveness: { observeResource: () => ({ state: 'alive', ref: 'ref', manifest: { pid: 4242 } }) },
    killProcessTreeFn: () => { throw new Error('descendant alive'); },
  }), /descendant alive/);
});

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
    monitorReviewsFn: async () => 0,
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

test('既定のレビュー監視でpushを検出するとslowとCIが新HEADを扱う', async (t) => {
  const dir = workspace(t);
  const initial = 'a'.repeat(40);
  const pushed = 'b'.repeat(40);
  const slowHeads = [];
  const output = [];
  let cycle = 0;
  const active = spawnTarget({ generation: 'g', issue: '1', noReviewManager: true, noReviewEvents: false }, dir, 'example/repo', {
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    writeStdoutFn: (line) => output.push(line),
    runPollPrDeps: {
      findPrFn: () => '42', getPrHeadFn: () => initial,
      isSlowLayerDeclaredFn: () => true,
      runSlowTestFn: async ({ headSha }) => { slowHeads.push(headSha); },
      queryPrChecksFn: () => ({ ok: true, headSha: cycle ? pushed : initial, checks: [] }),
      getPrStateFn: () => 'MERGED', recordMergeAndSnapshotFn: () => {},
    },
    reviewDeps: {
      ghCaptureFn: (args) => {
        if (args.includes('state,headRefOid,author')) return `${cycle > 1 ? 'MERGED' : 'OPEN'}|${cycle ? pushed : initial}|author`;
        if (args.includes('comments')) return JSON.stringify({ comments: [] });
        return '';
      },
      sleepFn: async () => { cycle++; await new Promise((resolve) => setImmediate(resolve)); },
    },
  });
  await active.promise;
  assert.deepEqual(slowHeads, [initial, pushed]);
  assert.ok(output.includes(`PR_PUSH:${pushed}\n`));
  assert.ok(output.some((line) => line.startsWith('CI_CHECKS_EMPTY:') && line.includes(pushed)));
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
    monitorReviewsFn: async () => 0,
  });
  assert.equal(firstCalls, 1);
  assert.ok(output.includes('PR_DETECTED:42\n'));
  const events = listUnprocessedResidentAuditEvents(dir);
  assert.ok(events.some(({ event }) => event.detail?.body?.includes('first-target-error')));
});

test('監視の例外ではReview Managerを停止せず、次の対象へ進む', async (t) => {
  const dir = workspace(t);
  const checker = createTestLiveness({ probePid: () => 'alive' });
  const ref = checker.captureProcess(12345, { workspace: dir, kind: 'worker', name: 'review-manager' });
  const killed = [];
  const output = [];
  let iteration = 0;
  await runPrMonitor({ workspace: dir }, {
    maxIterations: 5, platform: 'win32', liveness: checker,
    readTargetFn: () => ({ generation: iteration < 3 ? 'one' : 'two', issue: iteration < 3 ? '1' : '2', noReviewManager: iteration >= 3, noReviewEvents: true }),
    sleepFn: async () => { iteration++; await new Promise((resolve) => setImmediate(resolve)); },
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    writeStdoutFn: (line) => output.push(line), writeStderrFn: () => {},
    recoverOrphanedSlowRunsFn: () => [],
    killProcessTreeFn: (pid) => killed.push(pid),
    runPollPrDeps: {
      findPrFn: () => iteration < 3 ? '41' : '42',
      startReviewManagerFn: (_pr, _repo, _workspace, _issue, _resume, _args, onStarted) => {
        onStarted({ pid: 12345, processRef: ref });
        return 'REVIEW_MANAGER_STARTED';
      },
      getPrStateFn: () => 'MERGED', recordMergeAndSnapshotFn: () => {}, isSlowLayerDeclaredFn: () => false,
    },
    monitorReviewsFn: async (pr) => { if (pr === '41') throw new Error('review-failure'); return 0; },
  });
  assert.deepEqual(killed, []);
  assert.ok(output.includes('PR_DETECTED:42\n'));
  assert.ok(listUnprocessedResidentAuditEvents(dir).some(({ event }) => event.detail?.body?.includes('review-failure')));
});

test('Windowsの対象切替で登録したReview Managerを停止する', async (t) => {
  const dir = workspace(t);
  const checker = createTestLiveness({ probePid: () => 'alive' });
  const ref = checker.captureProcess(12345, { workspace: dir, kind: 'worker', name: 'review-manager' });
  const killed = [];
  const output = [];
  let iteration = 0;
  let finishReview;
  await runPrMonitor({ workspace: dir }, {
    maxIterations: 4, platform: 'win32', liveness: checker,
    readTargetFn: () => ({ generation: iteration < 2 ? 'one' : 'two', issue: iteration < 2 ? '1' : '2', noReviewManager: iteration >= 2, noReviewEvents: true }),
    sleepFn: async () => { iteration++; if (iteration === 2) finishReview(0); await new Promise((resolve) => setImmediate(resolve)); },
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    writeStdoutFn: (line) => output.push(line), writeStderrFn: () => {},
    recoverOrphanedSlowRunsFn: () => [],
    killProcessTreeFn: (pid) => killed.push(pid),
    runPollPrDeps: {
      findPrFn: () => iteration < 2 ? '41' : '42',
      queryPrChecksFn: () => ({ ok: true, headSha: 'a'.repeat(40), checks: [] }),
      startReviewManagerFn: (_pr, _repo, _workspace, _issue, _resume, _args, onStarted) => {
        onStarted({ pid: 12345, processRef: ref });
        return 'REVIEW_MANAGER_STARTED';
      },
      getPrStateFn: () => 'MERGED', recordMergeAndSnapshotFn: () => {}, isSlowLayerDeclaredFn: () => false,
    },
    monitorReviewsFn: (pr) => pr === '41' ? new Promise((resolve) => { finishReview = resolve; }) : Promise.resolve(0),
  });
  assert.deepEqual(killed, [12345]);
  assert.ok(output.includes('PR_DETECTED:42\n'));
});

test('子の停止失敗を通知し、次の対象の監視を続ける', async (t) => {
  const dir = workspace(t);
  const checker = createTestLiveness({ probePid: () => 'alive' });
  const ref = checker.captureProcess(12345, { workspace: dir, kind: 'slow-test', name: '41:head' });
  const child = new EventEmitter();
  child.pid = 12345; child.exitCode = null; child.signalCode = null;
  const output = [];
  let iteration = 0;
  let finishSlow;
  await runPrMonitor({ workspace: dir }, {
    maxIterations: 5, liveness: checker,
    readTargetFn: () => ({ generation: iteration < 2 ? 'one' : 'two', issue: iteration < 2 ? '1' : '2', noReviewManager: true, noReviewEvents: false }),
    sleepFn: async () => { iteration++; await new Promise((resolve) => setImmediate(resolve)); },
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    writeStdoutFn: (line) => output.push(line), writeStderrFn: () => {},
    recoverOrphanedSlowRunsFn: () => [],
    killProcessTreeFn: () => { finishSlow(); throw new Error('child-stop-failure'); },
    runPollPrDeps: {
      findPrFn: () => iteration < 2 ? '41' : '42', getPrHeadFn: () => 'a'.repeat(40),
      isSlowLayerDeclaredFn: () => iteration < 2,
      runSlowTestFn: async (_params, deps) => { deps.onSlowChild(child, ref); await new Promise((resolve) => { finishSlow = resolve; }); },
      queryPrChecksFn: () => ({ ok: true, headSha: 'a'.repeat(40), checks: [] }),
      getPrStateFn: () => 'MERGED', recordMergeAndSnapshotFn: () => {},
    },
    monitorReviewsFn: async () => 0,
  });
  assert.ok(output.includes('PR_DETECTED:42\n'));
  assert.ok(listUnprocessedResidentAuditEvents(dir).some(({ event }) => event.detail?.body?.includes('child-stop-failure') && event.detail?.body?.includes('12345')));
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
    monitorReviewsFn: async () => {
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
  let switched = false;
  const output = [];
  await runPrMonitor({ workspace: dir }, {
    maxIterations: 6,
    readTargetFn: () => {
      if (iteration >= 2) switched = true;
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
        if (args.includes('comments')) {
          const late = currentPr === '41' && switched;
          return JSON.stringify({ comments: [{ id: late ? 'old-late' : `comment-${currentPr}`, author: { login: 'alice' }, body: late ? 'old-late' : `message-${currentPr}` }] });
        }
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
  assert.ok(!output.some((line) => line.includes('old-late')));
  assert.ok(newTarget > 0);
  assert.ok(output.slice(newTarget).includes('PR_COMMENT:alice:message-42\n'));
  const stateDir = path.join(dir, '.gh-maestro');
  assert.ok(fs.readFileSync(path.join(stateDir, 'poll-state-41'), 'utf8').includes('comment-41'));
  assert.equal(fs.readFileSync(path.join(stateDir, 'poll-sha-41'), 'utf8'), 'a'.repeat(40));
  assert.ok(fs.readFileSync(path.join(stateDir, 'poll-test-status-41'), 'utf8'));
  assert.equal(fs.existsSync(path.join(stateDir, 'poll-state-42')), false);
});

test('停止後に完了したslowから旧対象の通知を出さない', async (t) => {
  const dir = workspace(t);
  const output = [];
  let finishSlow;
  let finishReview;
  const active = spawnTarget({ generation: 'old', issue: '1', noReviewManager: true, noReviewEvents: false }, dir, 'example/repo', {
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
    monitorReviewsFn: () => new Promise((resolve) => { finishReview = resolve; }),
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

async function targetWithSlowChild(dir, checker) {
  const child = new EventEmitter();
  child.pid = 12345;
  child.exitCode = null;
  child.signalCode = null;
  const ref = checker.captureProcess(child.pid, { workspace: dir, kind: 'slow-test', name: '41:head' });
  let finishSlow;
  let finishReview;
  const active = spawnTarget({ generation: 'old', issue: '1', noReviewManager: true, noReviewEvents: false }, dir, 'example/repo', {
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    writeStdoutFn: () => {},
    runPollPrDeps: {
      findPrFn: () => '41', getPrHeadFn: () => 'a'.repeat(40),
      isSlowLayerDeclaredFn: () => true,
      queryPrChecksFn: () => ({ ok: true, headSha: 'a'.repeat(40), checks: [] }),
      runSlowTestFn: async (_params, deps) => {
        deps.onSlowChild(child, ref);
        await new Promise((resolve) => { finishSlow = resolve; });
      },
    },
    monitorReviewsFn: () => new Promise((resolve) => { finishReview = resolve; }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  return { active, child, finishSlow, finishReview };
}

test('登録されたslow子を対象終了で停止する', async (t) => {
  const dir = workspace(t);
  const checker = createTestLiveness({ probePid: () => 'alive' });
  const fixture = await targetWithSlowChild(dir, checker);
  const killed = [];
  fixture.finishReview(0);
  await stopTarget(fixture.active, { liveness: checker, killProcessTreeFn: (pid) => {
    killed.push(pid);
    fixture.child.exitCode = 0;
    fixture.child.emit('close', 0);
    fixture.finishSlow();
  } });
  assert.deepEqual(killed, [fixture.child.pid]);
});

test('同期処理が期限を跨いで子の終了と重なっても停止失敗にしない', async (t) => {
  const dir = workspace(t);
  const checker = createTestLiveness({ probePid: () => 'alive' });
  const fixture = await targetWithSlowChild(dir, checker);
  fixture.finishReview(0);
  await stopTarget(fixture.active, { liveness: checker, platform: 'linux', childExitWaitMs: 1,
    killProcessTreeFn: () => {
      // 終了イベントは次の check フェーズに届き、その前に期限が切れる。
      setImmediate(() => {
        fixture.child.exitCode = 0;
        fixture.child.emit('exit', 0);
        fixture.child.emit('close', 0);
        fixture.finishSlow();
      });
      process.nextTick(() => { const until = Date.now() + 20; while (Date.now() < until); });
    } });
});

test('Unixでは登録されたslow子のexitをイベントループを動かして待つ', async (t) => {
  const dir = workspace(t);
  const checker = createTestLiveness({ probePid: () => 'alive' });
  const fixture = await targetWithSlowChild(dir, checker);
  fixture.finishReview(0);
  let exited = false;
  await stopTarget(fixture.active, { liveness: checker, platform: 'linux', childExitWaitMs: 200,
    killProcessTreeFn: () => {
      setImmediate(() => {
        exited = true;
        fixture.child.exitCode = 0;
        fixture.child.emit('exit', 0);
        fixture.child.emit('close', 0);
        fixture.finishSlow();
      });
    },
  });
  assert.equal(exited, true);
});

test('登録されたslow子の同一性が不明ならPIDへ送信しない', async (t) => {
  const dir = workspace(t);
  const checker = createTestLiveness({ probePid: () => 'unknown' });
  const fixture = await targetWithSlowChild(dir, checker);
  const killed = [];
  const stopping = stopTarget(fixture.active, { liveness: checker, killProcessTreeFn: (pid) => killed.push(pid) });
  fixture.finishSlow();
  fixture.finishReview(0);
  await assert.rejects(stopping, /12345/);
  await fixture.active.promise;
  assert.deepEqual(killed, []);
});

test('終了済みslow子のexitイベントを待って正常に停止する', async (t) => {
  const dir = workspace(t);
  const checker = createTestLiveness({ probePid: () => 'dead' });
  checker.waitUntilAlive = () => 'dead';
  const fixture = await targetWithSlowChild(dir, checker);
  const killed = [];
  fixture.finishReview(0);
  setImmediate(() => {
    fixture.child.exitCode = 0;
    fixture.child.emit('exit', 0);
    fixture.child.emit('close', 0);
    fixture.finishSlow();
  });
  await stopTarget(fixture.active, { liveness: checker, childExitWaitMs: 200, killProcessTreeFn: (pid) => killed.push(pid) });
  assert.deepEqual(killed, []);
});

test('対象削除後に実際の回収でslow結果を確定して申告する', async (t) => {
  const dir = workspace(t);
  const head = 'a'.repeat(40);
  const stateFile = path.join(dir, '.gh-maestro', 'poll-slow-test-41.json');
  const checker = createTestLiveness({ probePid: () => 'dead' });
  const ref = checker.captureProcess(12345, { workspace: dir, kind: 'slow-test', name: '41:head' });
  let iteration = 0;
  let declarations = 0;
  const lines = [];
  await runPrMonitor({ workspace: dir }, {
    maxIterations: 3,
    readTargetFn: () => iteration === 0 ? { generation: 'g', issue: '1', noReviewManager: true, noReviewEvents: true } : null,
    sleepFn: async () => {
      if (iteration++ === 0) fs.writeFileSync(stateFile, JSON.stringify({ repo: 'example/repo', issue: '1', runs: { [head]: { status: 'running', testedHead: head, worktree: dir, ...checker.writeRef({}, ref) } } }));
      await new Promise((resolve) => setImmediate(resolve));
    },
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    writeStdoutFn: (line) => lines.push(line),
    recoveryDeps: { liveness: checker, getPrHeadFn: () => head, declareTestResultFn: () => { declarations++; return { ok: true }; } },
    runPollPrDeps: { findPrFn: () => '', isSlowLayerDeclaredFn: () => false },
  });
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.runs[head].status, 'unavailable');
  assert.equal(state.runs[head].declaration, 'updated');
  assert.equal(declarations, 1);
  assert.ok(!lines.some((line) => line.startsWith('SLOW_TEST_RESULT:')));
});

test('回収中の破損は通知し、記録を残して次の対象を監視する', async (t) => {
  const dir = workspace(t);
  const stateFile = path.join(dir, '.gh-maestro', 'poll-slow-test-41.json');
  let iteration = 0;
  const lines = [];
  await runPrMonitor({ workspace: dir }, {
    maxIterations: 5,
    readTargetFn: () => iteration === 0 ? { generation: 'one', issue: '1', noReviewManager: true, noReviewEvents: true }
      : iteration < 3 ? null : { generation: 'two', issue: '2', noReviewManager: true, noReviewEvents: true },
    sleepFn: async () => {
      if (iteration++ === 0) fs.writeFileSync(stateFile, '{broken');
      await new Promise((resolve) => setImmediate(resolve));
    },
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    writeStdoutFn: (line) => lines.push(line),
    writeStderrFn: () => {},
    runPollPrDeps: { findPrFn: () => iteration < 3 ? '' : '42', getPrStateFn: () => 'MERGED', recordMergeAndSnapshotFn: () => {}, isSlowLayerDeclaredFn: () => false },
    monitorReviewsFn: async () => 0,
  });
  assert.equal(fs.readFileSync(stateFile, 'utf8'), '{broken');
  assert.ok(lines.includes('PR_DETECTED:42\n'));
  assert.ok(listUnprocessedResidentAuditEvents(dir).some(({ event }) => event.detail?.body?.includes(stateFile)));
});

test('監視開始時と停止後の両方で回収が失敗しても停止を通知する', async (t) => {
  const dir = workspace(t);
  const stateFile = path.join(dir, '.gh-maestro', 'poll-slow-test-41.json');
  fs.writeFileSync(stateFile, '{broken');
  let iteration = 0;
  const lines = [];
  await runPrMonitor({ workspace: dir }, {
    maxIterations: 5,
    readTargetFn: () => iteration < 3
      ? { generation: 'one', issue: '1', noReviewManager: true, noReviewEvents: false }
      : { generation: 'two', issue: '2', noReviewManager: true, noReviewEvents: true },
    sleepFn: async () => { iteration++; await new Promise((resolve) => setImmediate(resolve)); },
    resolveRepoFn: () => ({ ok: true, repo: 'example/repo' }),
    writeStdoutFn: (line) => lines.push(line),
    writeStderrFn: () => {},
    runPollPrDeps: { findPrFn: () => '42', getPrStateFn: () => 'MERGED', recordMergeAndSnapshotFn: () => {}, isSlowLayerDeclaredFn: () => false },
    monitorReviewsFn: async () => 0,
  });
  const bodies = listUnprocessedResidentAuditEvents(dir).map(({ event }) => event.detail?.body || '');
  assert.ok(bodies.filter((body) => body.includes(stateFile)).length >= 2);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), '{broken');
  assert.ok(lines.includes('PR_DETECTED:42\n'));
});

const retryTarget = (generation, issue) => ({ generation, issue, baseBranch: null, noReviewManager: true, noReviewEvents: true });

// 1周を10秒として時刻を進め、周回ごとの対象と解決結果を差し替える。
async function runRepoRetry(t, { iterations, targetAt = () => retryTarget('g', '7'), resolveAt, abortAfter }) {
  const dir = workspace(t);
  const output = [];
  const attempts = [];
  const issues = [];
  const controller = new AbortController();
  let iteration = 0;
  await runPrMonitor({ workspace: dir, signal: controller.signal }, {
    maxIterations: iterations,
    nowFn: () => iteration * 10000,
    readTargetFn: () => targetAt(iteration),
    sleepFn: async () => {
      iteration++;
      if (iteration === abortAfter) controller.abort();
      await new Promise((resolve) => setImmediate(resolve));
    },
    resolveRepoFn: () => { attempts.push(iteration); return resolveAt(attempts.length); },
    writeStdoutFn: (line) => output.push(line), writeStderrFn: () => {},
    recoverOrphanedSlowRunsFn: () => [],
    runPollPrDeps: {
      findPrFn: () => { issues.push(targetAt(iteration)?.issue); return '42'; },
      getPrStateFn: () => 'MERGED', recordMergeAndSnapshotFn: () => {}, isSlowLayerDeclaredFn: () => false,
    },
    monitorReviewsFn: async () => 0,
  });
  const notices = listUnprocessedResidentAuditEvents(dir).filter((item) => item.event.type === 'notification');
  return { output, attempts, issues, notices };
}
const unresolved = { ok: false, error: 'no-remote' };
const resolvedRepo = { ok: true, repo: 'example/repo' };

test('リポジトリを解決できない対象は30秒ごとに試し直し、通知は1回で、解決後に一度だけ監視する', async (t) => {
  const result = await runRepoRetry(t, { iterations: 12, resolveAt: (n) => (n < 3 ? unresolved : resolvedRepo) });
  assert.deepEqual(result.attempts, [0, 3, 6]);
  assert.equal(result.notices.length, 1);
  assert.equal(result.notices[0].event.detail.issue, '7');
  assert.match(result.notices[0].event.detail.body, /no-remote/);
  assert.equal(result.output.filter((line) => line === 'PR_DETECTED:42\n').length, 1);
});

test('リポジトリ解決が例外を投げても、次の試行で監視を始める', async (t) => {
  const result = await runRepoRetry(t, { iterations: 6, resolveAt: (n) => {
    if (n === 1) throw new Error('spawn-failed');
    return resolvedRepo;
  } });
  assert.match(result.notices[0].event.detail.body, /spawn-failed/);
  assert.ok(result.output.includes('PR_DETECTED:42\n'));
});

test('開始待ちの間に対象が切り替わると、待たずに新しい対象だけを始める', async (t) => {
  const result = await runRepoRetry(t, {
    iterations: 4,
    targetAt: (i) => (i < 1 ? retryTarget('old', '7') : retryTarget('new', '8')),
    resolveAt: (n) => (n === 1 ? unresolved : resolvedRepo),
  });
  assert.deepEqual(result.attempts, [0, 1]);
  assert.deepEqual(result.issues, ['8']);
});

test('開始待ちの間に対象が消えると、解決を試みない', async (t) => {
  const result = await runRepoRetry(t, {
    iterations: 8, targetAt: (i) => (i < 1 ? retryTarget('g', '7') : null), resolveAt: () => unresolved,
  });
  assert.deepEqual(result.attempts, [0]);
});

test('開始待ちの間に停止すると、PRを探さずに終わる', async (t) => {
  const result = await runRepoRetry(t, { iterations: 100, abortAfter: 2, resolveAt: () => unresolved });
  assert.deepEqual(result.attempts, [0]);
  assert.deepEqual(result.issues, []);
});
