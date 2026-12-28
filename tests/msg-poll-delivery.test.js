'use strict';

// orchestrator の plugin monitor が、受信とワーカーへの配送を1巡回で行うことを確かめる。

const { installLivenessTestAdapter } = require('./helpers/process-liveness-test-double');
installLivenessTestAdapter();

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const msgPoll = require('../scripts/msg-poll');
const readStateLib = require('../scripts/shared/read-state');
const headlessLaunch = require('../scripts/shared/headless-launch');
const workerDelivery = require('../scripts/shared/worker-delivery');
const closedPrGuard = require('../scripts/shared/closed-pr-guard');
const processLiveness = require('../scripts/shared/process-liveness');
const workerLease = require('../scripts/shared/worker-lease');
const { cleanSpawnEnv } = require('./_spawn-env');

const START = '2026-07-25T00:00:00.000Z';
delete process.env.GH_MAESTRO_WORKSPACE;
delete process.env.GH_MAESTRO_WORKER;

const fakeLiveness = processLiveness.createLiveness({ probePid: () => 'alive', readStartTime: () => START });
msgPoll._setParentLiveness(fakeLiveness);
workerLease._setLiveness(fakeLiveness);
// 再開直後の生存確認の待ち時間は検証に関係しない。
workerDelivery._setSleep(() => {});

afterEach(() => {
  msgPoll._setTryClaimDelivery(null);
  msgPoll._setWaitForLegacyDelivery(null);
  headlessLaunch._setRelaySpawnSync(null);
  workerDelivery._setObserveWorker(null);
});

const comment = (id, to, createdAt, from) => ({
  id,
  created_at: createdAt,
  author_association: 'MEMBER',
  body: `<!-- gh-maestro ${JSON.stringify({ v: 1, to, from })} -->\n> ${id}`,
});

function setup(dir, { workers, since = null }) {
  const meta = path.join(dir, '.gh-maestro');
  fs.mkdirSync(meta, { recursive: true });
  for (const name of Object.keys(workers || {})) {
    fs.mkdirSync(path.join(meta, 'worktrees', name), { recursive: true });
  }
  assert.equal(readStateLib.initializeState(dir, 'orchestrator', { byIssue: {}, generation: 'test' }).ok, true);
  if (since) {
    const { state } = readStateLib.readState(dir, 'orchestrator');
    msgPoll.writeState(dir, 'orchestrator', { ...state, sinceByIssue: { 5: since } });
  }
  if (workers) fs.writeFileSync(path.join(meta, 'workers.json'), JSON.stringify(workers));
}

const WORKERS = {
  'issue-5-coder-a': { pid: 456, agentId: 'agy', issue: 5 },
  'issue-5-coder-b': { pid: 457, agentId: 'agy', issue: 5 },
};

function start(dir, {
  comments = [], claim = { claimed: true, release() {} }, extraArgs = [], waitForLegacy = () => 'gone',
  repoView = () => ({ status: 0, stdout: 'test/repo\n' }),
} = {}) {
  const fetches = [];
  const launches = [];
  msgPoll._setGhRepoView(repoView);
  msgPoll._setGhApiComments((repo, issue) => {
    fetches.push(issue);
    return { status: 0, stdout: JSON.stringify(comments) };
  });
  msgPoll._setTryClaimDelivery(() => claim);
  msgPoll._setWaitForLegacyDelivery(waitForLegacy);
  closedPrGuard._setListFn(() => ({ status: 0, stdout: '[]', stderr: '' }));
  headlessLaunch._setRelaySpawnSync(() => {
    launches.push(1);
    return { status: 0, stdout: JSON.stringify({ pid: 999 }), stderr: '' };
  });
  workerDelivery._setObserveWorker((entry) => (entry.pid === 999 ? 'alive' : 'dead'));
  const result = msgPoll.main(['orchestrator', '--workspace', dir, '--plugin-monitor', ...extraArgs]);
  assert.equal(result.code, 0, result.errLines.join('\n'));
  return {
    result, fetches, launches,
    scan() {
      result.scanOnce();
      return result.lines;
    },
    close() {
      result.releaseDelivery();
      result.residentLease.release();
    },
  };
}

function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghm-msg-poll-delivery-'));
  try { fn(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}

test('同じ Issue の取得は1回で、通知と全ワーカーへの配送に使い、stdout には通知だけを出す', () => {
  withDir((dir) => {
    setup(dir, { workers: WORKERS });
    const monitor = start(dir, {
      comments: [
        comment(1, 'issue-5-coder-a', '2026-07-25T00:00:01Z', 'orchestrator'),
        comment(2, 'issue-5-coder-b', '2026-07-25T00:00:02Z', 'orchestrator'),
        comment(3, 'orchestrator', '2026-07-25T00:00:03Z', 'issue-5-coder-a'),
      ],
    });
    const lines = monitor.scan();
    monitor.close();

    assert.deepEqual(monitor.fetches, ['5']);
    assert.equal(monitor.launches.length, 2);
    assert.deepEqual(lines, ['NEW_MESSAGE:5:3']);
  });
});

test('配送のために古いコメントまで取得しても、ウォーターマークより前は通知しない', () => {
  withDir((dir) => {
    setup(dir, { workers: WORKERS, since: '2026-07-25T01:00:00Z' });
    const monitor = start(dir, {
      comments: [
        comment(3, 'orchestrator', '2026-07-25T00:00:03Z', 'issue-5-coder-a'),
        comment(4, 'orchestrator', '2026-07-25T02:00:00Z', 'issue-5-coder-a'),
      ],
    });
    const lines = monitor.scan();
    monitor.close();

    assert.deepEqual(lines, ['NEW_MESSAGE:5:4']);
  });
});

test('配送を引き継げない間は受信だけを行い、起動し直しの通知を1回だけ出す', () => {
  withDir((dir) => {
    setup(dir, { workers: WORKERS });
    const monitor = start(dir, {
      claim: { claimed: false, pid: 4242, reason: 'legacy' },
      comments: [
        comment(1, 'issue-5-coder-a', '2026-07-25T00:00:01Z', 'orchestrator'),
        comment(3, 'orchestrator', '2026-07-25T00:00:03Z', 'issue-5-coder-a'),
      ],
    });
    monitor.scan();
    monitor.scan();
    const lines = monitor.scan();
    monitor.close();

    assert.equal(monitor.launches.length, 0);
    assert.equal(lines.filter((line) => line === 'NEW_MESSAGE:5:3').length, 1);
    assert.equal(lines.filter((line) => line.startsWith('RESIDENT_NOTIFICATION:') && line.includes('4242')).length, 1);
  });
});

test('workers.json が壊れていれば取得も配送もせず、同じ内容の通知は1回にする', () => {
  withDir((dir) => {
    setup(dir, {});
    const file = path.join(dir, '.gh-maestro', 'workers.json');
    fs.writeFileSync(file, '{broken');
    const monitor = start(dir);
    monitor.scan();
    const lines = monitor.scan();
    monitor.close();

    assert.deepEqual(monitor.fetches, []);
    assert.equal(monitor.launches.length, 0);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^RESIDENT_NOTIFICATION:.*workers\.json/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
  });
});

test('--hang-threshold-sec は配送しない起動では終了コード1', () => {
  withDir((dir) => {
    fs.mkdirSync(path.join(dir, '.gh-maestro'), { recursive: true });
    const result = spawnSync(process.execPath, [
      require.resolve('../scripts/msg-poll'), 'orchestrator', '--workspace', dir, '--once', '--hang-threshold-sec', '60',
    ], { env: cleanSpawnEnv(), encoding: 'utf8', timeout: 15000 });

    assert.equal(result.status, 1);
    assert.match(result.stderr, /--hang-threshold-sec/);
  });
});

test('--hang-threshold-sec を超えてログが止まったワーカーをハングとして通知する', () => {
  withDir((dir) => {
    const name = 'issue-5-coder-a';
    setup(dir, { workers: { [name]: { pid: 999, agentId: 'agy', issue: 5 } } });
    const log = path.join(dir, '.gh-maestro', 'records', 'issue', '5', 'workers', name, 'worker.log');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, 'quiet\n');
    const twoMinutesAgo = new Date(Date.now() - 120000);
    fs.utimesSync(log, twoMinutesAgo, twoMinutesAgo);

    const monitor = start(dir, { extraArgs: ['--hang-threshold-sec', '60'] });
    monitor.scan();
    const lines = monitor.scan();
    monitor.close();

    assert.ok(lines.some((line) => line.startsWith('RESIDENT_NOTIFICATION:') && line.includes(name)),
      lines.join('\n'));
  });
});

test('配送を行う起動では、受信監視の lease を確保する前に古い配送側の終了を待つ', () => {
  withDir((dir) => {
    setup(dir, { workers: {} });
    const lease = path.join(dir, '.gh-maestro', 'leases', 'resident-role-msgpoll-orchestrator.json');
    const seen = [];
    const monitor = start(dir, { waitForLegacy: () => { seen.push(fs.existsSync(lease)); return 'gone'; } });
    monitor.close();

    assert.deepEqual(seen, [false]);
  });
});

test('plugin monitor はリポジトリを解決できなくても終了せず、通知は1回で、解決後に受信を始める', () => {
  withDir((dir) => {
    setup(dir, { workers: WORKERS });
    let attempts = 0;
    const monitor = start(dir, {
      comments: [comment(3, 'orchestrator', '2026-07-25T00:00:03Z', 'issue-5-coder-a')],
      repoView: () => (++attempts < 3
        ? { status: 1, stderr: 'no-remote' }
        : { status: 0, stdout: 'test/repo\n' }),
    });
    monitor.scan();
    assert.deepEqual(monitor.fetches, []);
    const lines = monitor.scan();
    monitor.close();

    assert.equal(lines.filter((line) => line.startsWith('RESIDENT_NOTIFICATION:') && line.includes('no-remote')).length, 1);
    assert.equal(lines.filter((line) => line === 'NEW_MESSAGE:5:3').length, 1);
  });
});

test('plugin monitor は gh の出力が空なら配送を作らず、解決できたリポジトリ名で配送する', () => {
  withDir((dir) => {
    setup(dir, { workers: WORKERS });
    let attempts = 0;
    const monitor = start(dir, {
      comments: [comment(3, 'issue-5-coder-a', '2026-07-25T00:00:03Z')],
      repoView: () => ({ status: 0, stdout: ++attempts < 3 ? '\n' : 'test/repo\n' }),
    });
    const checkedRepos = [];
    closedPrGuard._setListFn((repo) => {
      checkedRepos.push(repo);
      return { status: 0, stdout: '[]', stderr: '' };
    });
    monitor.scan();
    assert.deepEqual(monitor.fetches, []);
    const lines = monitor.scan();
    monitor.close();

    assert.equal(lines.filter((line) => line.startsWith('RESIDENT_NOTIFICATION:') && line.includes('リポジトリ名が空です')).length, 1);
    assert.equal(monitor.launches.length, 1);
    assert.deepEqual(checkedRepos, ['test/repo']);
  });
});

test('plugin monitor 以外の起動は、リポジトリを解決できなければ終了コード1', () => {
  withDir((dir) => {
    setup(dir, { workers: WORKERS });
    msgPoll._setGhRepoView(() => ({ status: 1, stderr: 'no-remote' }));
    assert.equal(msgPoll.main(['orchestrator', '--workspace', dir, '--once']).code, 1);
  });
});

test('plugin monitor 以外の起動は、gh の出力が空なら終了コード1で、コメントを取りに行かない', () => {
  withDir((dir) => {
    setup(dir, { workers: WORKERS });
    let commentCalls = 0;
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: '\n', stderr: '' }));
    msgPoll._setGhApiComments(() => { commentCalls += 1; return { status: 0, stdout: '[]', stderr: '' }; });
    assert.equal(msgPoll.main(['orchestrator', '--workspace', dir, '--once']).code, 1);
    assert.equal(commentCalls, 0);
  });
});

test('plugin monitor は排他の準備が例外を投げたら、理由を通知して終了する', () => {
  withDir((dir) => {
    setup(dir, { workers: WORKERS });
    msgPoll._setParentLiveness({ ...fakeLiveness, prepareSelf: () => { throw new Error('endpoint-broken'); } });
    try {
      const result = msgPoll.main(['orchestrator', '--workspace', dir, '--plugin-monitor']);
      assert.equal(result.code, 1);
      assert.equal(result.lines.filter((line) => line.startsWith('RESIDENT_NOTIFICATION:') && line.includes('endpoint-broken')).length, 1);
    } finally {
      msgPoll._setParentLiveness(fakeLiveness);
    }
  });
});
