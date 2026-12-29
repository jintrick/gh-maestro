'use strict';

const { installLivenessTestAdapter } = require('./helpers/process-liveness-test-double');
installLivenessTestAdapter();
const { createTestLiveness } = require('./helpers/process-liveness-test-double');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const workerLease = require('../scripts/shared/worker-lease');
const processLiveness = require('../scripts/shared/process-liveness');

const TEST_SESSION_START_TIME = '2026-07-25T00:00:00.000Z';
const msgPoll = require('../scripts/msg-poll');
const readStateLib = require('../scripts/shared/read-state');
msgPoll._setParentLiveness(processLiveness.createLiveness({
  probePid: () => 'alive',
  readStartTime: (pid) => {
    assert.equal(pid, process.pid, 'main() は実行中テストプロセスのPIDを検証対象にする');
    return TEST_SESSION_START_TIME;
  },
}));

// 直接 main()/scanOnce() を呼ぶテストでは、OS resource probeをテスト用checkerへ差し替える。
const useFastParentChecker = () => {
  const liveness = processLiveness.createLiveness({
    probePid: () => 'alive',
    readStartTime: () => TEST_SESSION_START_TIME,
  });
  workerLease._setLiveness(liveness);
  msgPoll._setParentLiveness(liveness);
};
useFastParentChecker();

const _realMain = msgPoll.main;

// 明示した --workspace は環境変数より優先されるが、workspace引数を省略する
// 経路も実workspaceへ向かわないよう、main() の間だけ env を外す。
const runMain = (args, opts) => {
  const saved = process.env.GH_MAESTRO_WORKSPACE;
  delete process.env.GH_MAESTRO_WORKSPACE;
  try {
    return _realMain(args, opts);
  } finally {
    if (saved !== undefined) process.env.GH_MAESTRO_WORKSPACE = saved;
  }
};

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-maestro-test-'));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  let result;
  try {
    result = fn(dir);
  } catch (e) {
    cleanup();
    throw e;
  }
  if (result && typeof result.then === 'function') {
    return result.finally(cleanup);
  }
  cleanup();
  return result;
}

// orchestrator の msg-state を v2 initialized 状態に初期化する。
function initOrchestratorState(workspace, { byIssue = {}, generation = 'test-gen' } = {}) {
  const ghDir = path.join(workspace, '.gh-maestro');
  fs.mkdirSync(ghDir, { recursive: true });
  const result = readStateLib.initializeState(workspace, 'orchestrator', { byIssue, generation });
  assert.equal(result.ok, true, `orchestrator state 初期化に失敗: ${result.error}`);
}

// workers.json を temp workspace に作る。
function writeWorkers(workspace, workers) {
  const ghDir = path.join(workspace, '.gh-maestro');
  fs.mkdirSync(ghDir, { recursive: true });
  fs.writeFileSync(path.join(ghDir, 'workers.json'), JSON.stringify(workers, null, 2), 'utf8');
}

// ── parseArgs（main() と CLI プリフライトが共有する解析ヘルパー） ───────────

test('parseArgs: 値欠落は validationErrors を返す', () => {
  const r = msgPoll.parseArgs(['orchestrator', '--workspace']);
  assert.equal(r.help, false);
  assert.ok(r.validationErrors && r.validationErrors.length > 0);
  assert.ok(r.validationErrors.some(e => e.message === 'フラグ --workspace には値が必要です'));
});

test('parseArgs: self/onceMode/force/pluginMonitor/workspaceArg を正しく分離する', () => {
  const r = msgPoll.parseArgs(['my-worker', '--issue', '5', '--workspace', '/ws', '--once', '--force', '--plugin-monitor']);
  assert.equal(r.self, 'my-worker');
  assert.equal(r.issueArg, '5');
  assert.equal(r.workspaceArg, '/ws');
  assert.equal(r.onceMode, true);
  assert.equal(r.force, true);
  assert.equal(r.pluginMonitor, true);
});

test('parseArgs: --once/--force が無ければ false', () => {
  const r = msgPoll.parseArgs(['orchestrator', '--workspace', '/ws']);
  assert.equal(r.onceMode, false);
  assert.equal(r.force, false);
  assert.equal(r.pluginMonitor, false);
});

test('parseArgs: --wait <sec> を waitArg として返す', () => {
  const r = msgPoll.parseArgs(['my-worker', '--issue', '5', '--workspace', '/ws', '--wait', '10']);
  assert.equal(r.waitArg, '10');
  assert.equal(r.onceMode, false);
});

test('parseArgs: --wait が無ければ waitArg は undefined', () => {
  const r = msgPoll.parseArgs(['orchestrator', '--workspace', '/ws']);
  assert.equal(r.waitArg, undefined);
});

test('parseArgs: 余剰な位置引数は validationErrors を返す', () => {
  const r = msgPoll.parseArgs(['my-worker', '--issue', '5', 'extra']);
  assert.equal(r.help, false);
  assert.ok(r.validationErrors.some(e => e.message === '予期しない位置引数です: extra'));
});

test('parseArgs: 未知のフラグは validationErrors に含まれる', () => {
  const r = msgPoll.parseArgs(['my-worker', '--issue', '5', '--bogus']);
  assert.equal(r.help, false);
  assert.ok(r.validationErrors.some(e => e.message === '未知のフラグです: --bogus'));
});

test('parseArgs: 先頭の未知フラグは self として採用されず validationErrors に含まれる', () => {
  const r = msgPoll.parseArgs(['--bogus', '--issue', '5', '--once']);
  assert.ok(r.validationErrors.some(e => e.message === '未知のフラグです: --bogus'));
  assert.equal(r.self, undefined);
});

test('parseArgs: 正常系は validationErrors が null', () => {
  const r = msgPoll.parseArgs(['my-worker', '--issue', '5', '--workspace', '/ws', '--once', '--force']);
  assert.equal(r.validationErrors, null);
});

// ── --help / -h ────────────────────────────────────────────────────────────

// ── 引数エラー ──────────────────────────────────────────────────────────────

test('self なしは code 1', () => {
  const r = runMain([]);
  assert.equal(r.code, 1);
  assert.ok(r.errLines.join('\n').includes('msg-poll.js'));
  assert.equal(r.scanOnce, null);
});

test('worker モードで --issue なしは code 1', () => {
  const r = runMain(['my-worker']);
  assert.equal(r.code, 1);
  assert.ok(r.errLines.some(l => l.includes('--issue')));
  assert.equal(r.scanOnce, null);
});

test('余剰な位置引数は code 1（黙って無視しない）', () => {
  const r = runMain(['my-worker', '--issue', '5', 'extra']);
  assert.equal(r.code, 1);
  assert.ok(r.errLines.some(l => l.includes('予期しない位置引数')));
  assert.equal(r.scanOnce, null);
});

test('先頭の未知フラグは self として受理されず code 1（gh呼び出し等の副作用に到達しない）', () => {
  withTempDir(workspace => {
    let repoViewCalls = 0;
    msgPoll._setGhRepoView(() => { repoViewCalls++; return { status: 0, stdout: 'test/repo\n' }; });

    const r = runMain(['--bogus', '--issue', '5', '--once', '--workspace', workspace]);
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('未知のフラグ')));
    assert.equal(r.scanOnce, null);
    assert.equal(repoViewCalls, 0, 'gh repo view は呼ばれない');
  });
});

// ── path-safety 検証 ───────────────────────────────────────────────────────

test('.. を含む self は code 1', () => {
  withTempDir(workspace => {
    const r = runMain(['../orchestrator', '--issue', '1', '--workspace', workspace, '--once']);
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('親ディレクトリ参照')));
    assert.equal(r.scanOnce, null);
  });
});

test('パス区切り文字を含む self は code 1', () => {
  withTempDir(workspace => {
    const r = runMain(['a/b', '--issue', '1', '--workspace', workspace, '--once']);
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('不正な文字')));
    assert.equal(r.scanOnce, null);
  });
});

// ── マーカー解析 ────────────────────────────────────────────────────────────

test('parseMarker が正しいマーカーをパースする', () => {
  const meta = msgPoll.parseMarker('<!-- gh-maestro {"v":1,"to":"worker-1","from":"orchestrator"} -->\nhello world');
  assert.deepEqual(meta, { v: 1, to: 'worker-1', from: 'orchestrator' });
});

test('parseMarker が空白を含むマーカーをパースする', () => {
  const meta = msgPoll.parseMarker('<!--  gh-maestro  {"v":1,"to":"worker-1","from":"orchestrator"}  -->\nbody');
  assert.deepEqual(meta, { v: 1, to: 'worker-1', from: 'orchestrator' });
});

test('parseMarker がマーカーなしの通常コメントに null を返す', () => {
  assert.equal(msgPoll.parseMarker('This is a normal comment'), null);
  assert.equal(msgPoll.parseMarker(''), null);
  assert.equal(msgPoll.parseMarker(null), null);
});

test('parseMarker が壊れた JSON に null を返す', () => {
  assert.equal(msgPoll.parseMarker('<!-- gh-maestro {broken json -->'), null);
});

test('parseMarker が to フィールドのない JSON に null を返す', () => {
  assert.equal(msgPoll.parseMarker('<!-- gh-maestro {"v":1,"from":"x"} -->'), null);
});

test('parseMarker が異なる形式の HTML コメントを無視する', () => {
  assert.equal(msgPoll.parseMarker('<!-- regular comment -->\nbody'), null);
});

test('parseMarker がマーカーが1行目に無い場合は無視する', () => {
  assert.equal(msgPoll.parseMarker('\n<!-- gh-maestro {"v":1,"to":"x","from":"y"} -->\nbody'), null);
});

// ── parseCommentsResponse（gh api --paginate --slurp 応答のフラット化） ────

test('parseCommentsResponse: ページ配列の配列（--paginate --slurp形状）をフラット化する', () => {
  const stdout = JSON.stringify([[{ id: 1 }, { id: 2 }], [{ id: 3 }]]);
  assert.deepEqual(msgPoll.parseCommentsResponse(stdout), [{ id: 1 }, { id: 2 }, { id: 3 }]);
});

test('parseCommentsResponse: 単一ページのみでも正しくフラット化する（実測: [[c1,c2]]形状）', () => {
  const stdout = JSON.stringify([[{ id: 1 }, { id: 2 }]]);
  assert.deepEqual(msgPoll.parseCommentsResponse(stdout), [{ id: 1 }, { id: 2 }]);
});

test('parseCommentsResponse: 新着なし（実測: [[]]形状）は空配列を返す', () => {
  assert.deepEqual(msgPoll.parseCommentsResponse('[[]]'), []);
});

test('parseCommentsResponse: フラットなコメント配列（--paginate不使用の旧形状・テストモック）はそのまま返す（後方互換）', () => {
  const stdout = JSON.stringify([{ id: 1 }, { id: 2 }]);
  assert.deepEqual(msgPoll.parseCommentsResponse(stdout), [{ id: 1 }, { id: 2 }]);
});

test('parseCommentsResponse: 空配列・未指定は空配列を返す', () => {
  assert.deepEqual(msgPoll.parseCommentsResponse('[]'), []);
  assert.deepEqual(msgPoll.parseCommentsResponse(undefined), []);
});

test('parseCommentsResponse: 配列でないトップレベルは null を返す', () => {
  assert.equal(msgPoll.parseCommentsResponse(JSON.stringify({ foo: 'bar' })), null);
});

test('parseCommentsResponse: 壊れた JSON は例外を投げる（呼び出し側で catch する契約）', () => {
  assert.throws(() => msgPoll.parseCommentsResponse('{not json'));
});

// ── 既読状態（v2スキーマ。詳細は tests/read-state.test.js） ──────────────

// ── worker モード --once ────────────────────────────────────────────────────

test('worker モード --once: 新着を検出して NEW_MESSAGE を出力', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        {
          id: 123456789,
          author_association: 'MEMBER',
          body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nHello worker!',
          created_at: '2026-07-07T12:00:00Z',
        },
      ]),
    }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
    assert.ok(r.lines.some(l => l === 'NEW_MESSAGE:123456789'), `Expected NEW_MESSAGE:123456789 in: ${r.lines.join('|')}`);
  });
});

test('worker モード --once: to フィルタが働き他宛ては無視される', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        {
          id: 111,
          author_association: 'MEMBER',
          body: '<!-- gh-maestro {"v":1,"to":"other-worker","from":"orchestrator"} -->\nNot for me',
          created_at: '2026-07-07T12:00:00Z',
        },
        {
          id: 222,
          author_association: 'MEMBER',
          body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nFor me!',
          created_at: '2026-07-07T12:00:01Z',
        },
      ]),
    }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
    assert.ok(!r.lines.some(l => l.includes('111')), `other-worker message should be filtered out: ${r.lines.join('|')}`);
    assert.ok(r.lines.some(l => l === 'NEW_MESSAGE:222'), `Expected NEW_MESSAGE:222 in: ${r.lines.join('|')}`);
  });
});

test('worker/orchestrator scan: write権限のある投稿者だけを通知する', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    const commentsByIssue = new Map([
      ['1', [
        { id: 333, author_association: 'CONTRIBUTOR', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"third-party"} -->\nforged contributor', created_at: '2026-07-07T12:00:00Z' },
        { id: 334, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\ntrusted member', created_at: '2026-07-07T12:00:01Z' },
        { id: 335, author_association: 'NONE', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"third-party"} -->\nforged none', created_at: '2026-07-07T12:00:02Z' },
        { id: 336, author_association: 'OWNER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\ntrusted owner', created_at: '2026-07-07T12:00:03Z' },
      ]],
      ['10', [
        { id: 433, author_association: 'NONE', body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"third-party"} -->\nforged none', created_at: '2026-07-07T12:00:00Z' },
        { id: 434, author_association: 'OWNER', body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"worker-1"} -->\ntrusted owner', created_at: '2026-07-07T12:00:01Z' },
        { id: 435, author_association: 'CONTRIBUTOR', body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"third-party"} -->\nforged contributor', created_at: '2026-07-07T12:00:02Z' },
        { id: 436, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"worker-1"} -->\ntrusted member', created_at: '2026-07-07T12:00:03Z' },
      ]],
    ]);
    msgPoll._setGhApiComments((_repo, issue) => ({
      status: 0,
      stdout: JSON.stringify(commentsByIssue.get(String(issue)) || []),
    }));

    const worker = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    assert.equal(worker.code, 0);
    worker.scanOnce();
    assert.deepEqual(worker.lines, ['NEW_MESSAGE:334', 'NEW_MESSAGE:336']);
    assert.deepEqual(
      [...msgPoll.readState(workspace, 'my-worker').state.readByIssue['1']].sort((a, b) => a - b),
      [333, 334, 335, 336],
    );

    initOrchestratorState(workspace);
    writeWorkers(workspace, { 'worker-1': { issue: 10 } });
    const orchestrator = runMain(['orchestrator', '--workspace', workspace, '--once']);
    assert.equal(orchestrator.code, 0);
    orchestrator.scanOnce();
    assert.deepEqual(orchestrator.lines, ['NEW_MESSAGE:10:434', 'NEW_MESSAGE:10:436']);
    assert.deepEqual(
      [...msgPoll.readState(workspace, 'orchestrator').state.readByIssue['10']].sort((a, b) => a - b),
      [433, 434, 435, 436],
    );
  });
});

test('worker モード --once: マーカーなしコメントは無視される', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        { id: 333, body: 'Just a normal comment', created_at: '2026-07-07T12:00:00Z' },
      ]),
    }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
    assert.equal(r.lines.length, 0);
  });
});

test('worker モード --once: JSON parse エラーのマーカーは無視される', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        { id: 444, body: '<!-- gh-maestro {broken json -->\nbody', created_at: '2026-07-07T12:00:00Z' },
      ]),
    }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
    assert.equal(r.lines.length, 0);
  });
});

// ── 既読の永続化（--once の2回実行で二重通知しない） ─────────────────────

test('--once 2回実行で2回目は通知されない（既読IDの永続化）', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));

    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        {
          id: 999,
          author_association: 'MEMBER',
          body: '<!-- gh-maestro {"v":1,"to":"worker-2","from":"orchestrator"} -->\nHello again',
          created_at: '2026-07-07T12:00:00Z',
        },
      ]),
    }));

    // 1回目: 新着あり
    const r1 = runMain(['worker-2', '--issue', '1', '--workspace', workspace, '--once']);
    assert.equal(r1.code, 0);
    r1.scanOnce();
    assert.ok(r1.lines.some(l => l === 'NEW_MESSAGE:999'), `1回目: ${r1.lines.join('|')}`);

    // 2回目: 同じコメントは readByIssue に含まれるので通知されない
    const r2 = runMain(['worker-2', '--issue', '1', '--workspace', workspace, '--once']);
    assert.equal(r2.code, 0);
    r2.scanOnce();
    assert.ok(!r2.lines.some(l => l.includes('999')), `2回目は通知されないべき: ${r2.lines.join('|')}`);
  });
});

test('worker モード: 通知しなかったコメント（他宛て・マーカーなし）も既読として記録される', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        { id: 100, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"other","from":"x"} -->\nnope', created_at: '2026-07-07T12:00:00Z' },
        { id: 101, body: 'plain comment', created_at: '2026-07-07T12:00:00Z' },
      ]),
    }));

    const r = runMain(['worker-3', '--issue', '1', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.equal(r.lines.length, 0);
    const st = msgPoll.readState(workspace, 'worker-3');
    assert.equal(st.status, 'ok');
    assert.deepEqual(st.state.readByIssue['1'], [100, 101], '他宛て・マーカーなしコメントも既読記録される');
  });
});

// ── gh エラー耐性 ──────────────────────────────────────────────────────────

test('gh api 失敗時にスキップして code 0（エラーは errLines に）', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 1,
      stderr: 'gh: rate limit exceeded',
    }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
    assert.ok(r.errLines.some(l => l.includes('gh api エラー')), `Expected error in errLines: ${r.errLines.join('|')}`);
    assert.equal(r.lines.length, 0);
  });
});

test('gh api の JSON が壊れている場合にスキップ', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: 'not json at all',
    }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
    assert.ok(r.errLines.some(l => l.includes('JSON parse エラー')));
    assert.equal(r.lines.length, 0);
  });
});

// ── 書き込み失敗耐性（Issue #250） ─────────────────────────────────────────
// markReadMany（既読の永続化）が他プロセスに msg-state を掴まれている等で EPERM を
// throw しても、常駐プロセスをクラッシュさせず次サイクルで再試行する。NEW_MESSAGE は
// 出力済みなので「重複通知」側に倒れる（握り潰しはしない）。

test('markReadMany が EPERM で throw しても scanOnce はクラッシュせず NEW_MESSAGE を出力済みのまま終わる', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        { id: 555, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nHello', created_at: '2026-07-07T12:00:00Z' },
      ]),
    }));
    // 警告は本物の msg-send.js を spawn させないようスタブする
    msgPoll._setNotifyOrchestrator(() => ({ status: 0, stdout: '', stderr: '' }));

    const originalMarkReadMany = readStateLib.markReadMany;
    readStateLib.markReadMany = () => {
      const err = new Error('simulated rename EPERM (Issue #250)');
      err.code = 'EPERM';
      throw err;
    };
    try {
      const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
      assert.equal(r.code, 0);
      // throw しても scanOnce は例外を外に漏らさない（常駐プロセスが落ちない）
      assert.doesNotThrow(() => r.scanOnce());
      // NEW_MESSAGE は出力済み（出力→記録の順、重複側に倒れる）
      assert.ok(r.lines.some(l => l === 'NEW_MESSAGE:555'), `Expected NEW_MESSAGE:555 in: ${r.lines.join('|')}`);
      // 失敗は stderr に記録される
      assert.ok(r.errLines.some(l => l.includes('既読状態の更新で例外')), `Expected write failure log in: ${r.errLines.join('|')}`);
    } finally {
      readStateLib.markReadMany = originalMarkReadMany;
    }
  });
});

// ── 監査イベント処理のI/O失敗耐性（Issue #289） ─────────────────────────────
// 常駐モードの orchestrator 監査イベント読み出し（resident-audit）が I/O 失敗で throw しても、
// scanOnce はクラッシュせず stderr に出して継続する。従来は未捕捉例外が setInterval まで
// 漏れて常駐プロセスが exit 1 で崩壊し、inbox 監視が静かに止まった。

test('resident-audit が I/O 失敗で throw しても scanOnce はクラッシュせず継続する', () => {
    const storageLayout = require('../scripts/shared/storage-layout');
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: '[]' }));
    msgPoll._setNotifyOrchestrator(() => ({ status: 0, stdout: '', stderr: '' }));

    // 監査イベント保存先を「ファイル」にして readdirSync を ENOTDIR/EISDIR で throw させる
    // （real fs 経由で、実コードの I/O 失敗経路を再現する。ENOENT 以外は例外を伝播するため）。
    const auditDir = path.join(storageLayout.workspaceRuntimeDir(workspace), 'resident-audit');
    fs.mkdirSync(path.dirname(auditDir), { recursive: true });
    fs.writeFileSync(auditDir, 'not a directory', 'utf8');

    let r = null;
    try {
      // orchestrator 常駐（継続）モード。--once ではなく role lease を保持するため、
      // scanOnce が監査イベント処理ブロックに入る。
      r = runMain(['orchestrator', '--workspace', workspace]);
      assert.equal(r.code, 0);
      assert.ok(r.residentLease !== null, '常駐モードで role lease を保持していること');

      // I/O 失敗を throw しても scanOnce は例外を外に漏らさない（常駐プロセスが落ちない）
      assert.doesNotThrow(() => r.scanOnce());
      // 失敗は stderr に記録される（黙殺しない）
      assert.ok(r.errLines.some(l => l.includes('監査イベントの処理に失敗')), `Expected audit failure log in: ${r.errLines.join('|')}`);
    } finally {
      // main() が保持した lease を解放して後続テストへリークしない
      if (r && r.residentLease && typeof r.residentLease.release === 'function') {
        r.residentLease.release();
      }
    }
  });
});

test('workerモードの _notifyOrchestrator はIssueコメントやworker stdoutではなく監査へ通知する', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        { id: 555, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nHello', created_at: '2026-07-07T12:00:00Z' },
      ]),
    }));

    msgPoll._setNotifyOrchestrator(msgPoll._notifyOrchestrator);
    const residentAudit = require('../scripts/shared/resident-audit');

    const originalMarkReadMany = readStateLib.markReadMany;
    readStateLib.markReadMany = () => {
      const err = new Error('simulated rename EPERM (Issue #250)');
      err.code = 'EPERM';
      throw err;
    };
    try {
      const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
      assert.equal(r.code, 0);
      // 連続失敗が閾値(5)に達するまで scanOnce を繰り返す（markReadMany 失敗はディスク未永続化のため
      // 次回も同じコメントを再検出し、毎回 onFailure に到達する）
      for (let i = 0; i < 5; i++) r.scanOnce();

      const events = residentAudit.listUnprocessedResidentAuditEvents(workspace);
      assert.equal(events.length, 1, `監査通知が1回: ${JSON.stringify(events)}`);
      assert.equal(events[0].event.type, 'notification');
      assert.equal(events[0].event.role, 'msg-poll');
      assert.ok(events[0].event.detail.body.includes('連続で失敗しています'), '監査本文に警告が含まれること');
    } finally {
      readStateLib.markReadMany = originalMarkReadMany;
      msgPoll._setNotifyOrchestrator(() => ({ status: 0, stdout: '', stderr: '' }));
    }
  });
});

// ── orchestrator モード ────────────────────────────────────────────────────

test('orchestrator モード: 複数 issue をスキャンする', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    writeWorkers(workspace, { 'worker-1': { issue: 10 }, 'worker-2': { issue: 20 } });

    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));

    const seenIssues = [];
    msgPoll._setGhApiComments((repo, issue, since) => {
      seenIssues.push(issue);
      assert.equal(since, null, 'since は使わず全件取得する（ID正本）');
      return { status: 0, stdout: JSON.stringify([]) };
    });

    const r = runMain(['orchestrator', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
    assert.deepEqual(seenIssues.sort(), ['10', '20']);
  });
});

// Plugin monitor lifetime is owned by Claude Code; parent stdin/liveness does not end its scan.
test('plugin monitor keeps scanning and retains its lease when parent liveness is dead', () => {
  withTempDir((workspace) => {
    initOrchestratorState(workspace);
    writeWorkers(workspace, { 'worker-1': { issue: 10 } });
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    let scanCount = 0;
    msgPoll._setGhApiComments(() => {
      scanCount += 1;
      return { status: 0, stdout: JSON.stringify([]) };
    });
    const liveness = processLiveness.createLiveness({ probePid: () => 'alive', readStartTime: () => TEST_SESSION_START_TIME });
    liveness.watchParent = () => () => false;
    msgPoll._setParentLiveness(liveness);
    workerLease._setLiveness(liveness);

    const originalExit = process.exit;
    const exitCodes = [];
    process.exit = (code) => {
      exitCodes.push(code);
      throw new Error(`unexpected process.exit(${code})`);
    };
    try {
      const result = runMain(['orchestrator', '--workspace', workspace, '--plugin-monitor']);
      assert.equal(result.code, 0);
      assert.doesNotThrow(() => result.scanOnce());
      assert.equal(scanCount, 1, 'plugin monitor completes a GitHub scan after parent liveness reports dead');
      assert.deepEqual(exitCodes, []);
      assert.ok(fs.existsSync(path.join(workspace, '.gh-maestro', 'leases', 'resident-role-msgpoll-orchestrator.json')));
    } finally {
      process.exit = originalExit;
      useFastParentChecker();
    }
  });
});
test('main: 常駐leaseへ渡したself identityをregistry用の結果へ保持する', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify([]) }));
    const liveness = createTestLiveness({ probePid: () => 'alive' });
    msgPoll._setParentLiveness(liveness);
    workerLease._setLiveness(liveness);

    const result = runMain(['orchestrator', '--workspace', workspace]);
    try {
      assert.equal(result.code, 0);
      assert.equal(typeof result.residentIdentity, 'string');
      const leasePath = path.join(workspace, '.gh-maestro', 'leases', 'resident-role-msgpoll-orchestrator.json');
      const leaseRecord = JSON.parse(fs.readFileSync(leasePath, 'utf8'));
      assert.equal(leaseRecord.pid, process.pid);
      assert.equal(typeof leaseRecord.resourceKey, 'string');
      assert.equal(liveness.sameRef(result.residentIdentity, liveness.readRef(leaseRecord)), true);
    } finally {
      result.residentLease.release();
      useFastParentChecker();
    }
  });
});

test('orchestrator モード: workers.json が無い場合もエラーにならず継続', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));

    let called = false;
    msgPoll._setGhApiComments(() => {
      called = true;
      return { status: 0, stdout: JSON.stringify([]) };
    });

    const r = runMain(['orchestrator', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
    assert.equal(called, false, 'workers.json が無いので gh api は呼ばれない');
    assert.equal(r.lines.length, 0);
  });
});

test('orchestrator モード: 未処理の lock-denied/handoff-wait 監査イベントを出力して処理済み化する（Issue #240）', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify([]) }));

    const residentAudit = require('../scripts/shared/resident-audit');
    residentAudit.recordResidentAuditEvent({ workspace, type: 'lock-denied', role: 'worker-supervisor', detail: { ownerPid: 111, reason: 'live-lease' } });
    residentAudit.recordResidentAuditEvent({ workspace, type: 'handoff-wait', role: 'msgpoll-orchestrator', detail: { ownerPid: 222 } });
    residentAudit.recordResidentAuditEvent({ workspace, type: 'lock-denied', role: 'msgpoll-orchestrator', detail: { ownerPid: 333, reason: 'handoff-timeout' } });

    // 監査キューを消費できるのは role lease 保持モードのみ（--once は lease を取得せず、
    // 共有キューを読み取ると他プロセスと重複出力しうる。Issue #240 レビュー指摘）。
    const r = runMain(['orchestrator', '--workspace', workspace, '--wait', '30']);
    assert.equal(r.code, 0);
    r.scanOnce();

    assert.ok(r.lines.includes('LOCK_DENIED:worker-supervisor:111:live-lease'), `lines: ${JSON.stringify(r.lines)}`);
    assert.ok(r.lines.includes('HANDOFF_WAIT:msgpoll-orchestrator:222'), `lines: ${JSON.stringify(r.lines)}`);
    assert.ok(r.lines.includes('LOCK_DENIED:msgpoll-orchestrator:333:handoff-timeout'), `lines: ${JSON.stringify(r.lines)}`);
    // 処理済み化（削除）されている
    assert.deepEqual(residentAudit.listUnprocessedResidentAuditEvents(workspace), []);
  });
});

test('orchestrator モード: 壊れた監査イベントは残し、理由を1回だけ通知し、後続の正常なイベントは処理する', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify([]) }));

    const residentAudit = require('../scripts/shared/resident-audit');
    const dir = residentAudit.auditDir(workspace);
    fs.mkdirSync(dir, { recursive: true });
    // 名前順で正常なイベントより前に並ぶ壊れたファイル。
    const broken = path.join(dir, '0000-broken.json');
    fs.writeFileSync(broken, '{broken', 'utf8');
    const badRole = path.join(dir, '0001-bad-role.json');
    const badRoleContent = JSON.stringify({ type: 'lock-denied', role: [], detail: {} });
    fs.writeFileSync(badRole, badRoleContent, 'utf8');
    residentAudit.recordResidentAuditEvent({ workspace, type: 'lock-denied', role: 'worker-supervisor', detail: { ownerPid: 444 } });

    const r = runMain(['orchestrator', '--workspace', workspace, '--wait', '30']);
    assert.equal(r.code, 0);
    r.scanOnce();
    r.scanOnce();

    assert.ok(r.lines.includes('LOCK_DENIED:worker-supervisor:444'), '正常なイベントは出力される');
    // 通知本文は JSON 文字列なので、パスの区切り文字はエスケープされる。本文を読んで照合する。
    const bodies = r.lines
      .filter((l) => l.startsWith('RESIDENT_NOTIFICATION:'))
      .map((l) => JSON.parse(l.slice('RESIDENT_NOTIFICATION:'.length)).body);
    let parseError;
    try { JSON.parse('{broken'); } catch (error) { parseError = error.message; }
    for (const [file, reason] of [[broken, parseError], [badRole, 'role']]) {
      const notices = bodies.filter((body) => body.includes(file));
      assert.equal(notices.length, 1, '壊れたファイルの通知は1回だけ');
      assert.ok(notices[0].includes(reason), '理由を示す');
      assert.equal(r.errLines.filter((l) => l.includes(file)).length, 1, 'stderr も1回だけ');
    }
    assert.equal(fs.readFileSync(badRole, 'utf8'), badRoleContent);
    assert.equal(fs.readFileSync(broken, 'utf8'), '{broken');
  });
});

test('orchestrator モード: 監査イベントは ownerPid が無ければ role のみ出力する', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify([]) }));

    const residentAudit = require('../scripts/shared/resident-audit');
    residentAudit.recordResidentAuditEvent({ workspace, type: 'lock-denied', role: 'worker-supervisor', detail: {} });

    const r = runMain(['orchestrator', '--workspace', workspace, '--wait', '30']);
    assert.equal(r.code, 0);
    r.scanOnce();

    assert.ok(r.lines.includes('LOCK_DENIED:worker-supervisor'), `lines: ${JSON.stringify(r.lines)}`);
  });
});

test('orchestrator モード: 内部通知監査イベントを専用行で出力し処理済み化する', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify([]) }));

    const residentAudit = require('../scripts/shared/resident-audit');
    residentAudit.recordResidentNotification({
      workspace,
      source: 'worker-supervisor',
      issue: 5,
      body: '配送断念\n詳細',
    });

    const r = runMain(['orchestrator', '--workspace', workspace, '--wait', '30']);
    assert.equal(r.code, 0);
    r.scanOnce();

    assert.deepEqual(r.lines, [
      'RESIDENT_NOTIFICATION:{"source":"worker-supervisor","body":"配送断念\\n詳細"}',
    ]);
    assert.deepEqual(residentAudit.listUnprocessedResidentAuditEvents(workspace), []);
  });
});

test('orchestrator モード: 未知の監査イベントは誤ってHANDOFF_WAITとして消費しない', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify([]) }));

    const residentAudit = require('../scripts/shared/resident-audit');
    const dir = residentAudit.auditDir(workspace);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'unknown.json');
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, type: 'future', role: 'x', detail: {} }));

    const r = runMain(['orchestrator', '--workspace', workspace, '--wait', '30']);
    assert.equal(r.code, 0);
    r.scanOnce();

    assert.ok(r.errLines.some(line => line.includes(file) && line.includes('future')));
    assert.equal(fs.existsSync(file), true);
    assert.ok(!r.lines.some(line => line.includes('HANDOFF_WAIT')));
  });
});

test('orchestrator モード: --wait の singleMessage 走査では監査行を出力しない', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify([]) }));

    const residentAudit = require('../scripts/shared/resident-audit');
    residentAudit.recordResidentAuditEvent({ workspace, type: 'lock-denied', role: 'worker-supervisor', detail: { ownerPid: 111 } });

    // --wait モードは監査行の出力を「新着検出」と誤判定しないよう出力しない
    const r = runMain(['orchestrator', '--workspace', workspace, '--wait', '30']);
    msgPoll._setSleep(async () => {});
    r.scanOnce({ singleMessage: true });
    assert.deepEqual(r.lines, [], `lines: ${JSON.stringify(r.lines)}`);
    // イベントは残る（次回の !singleMessage 走査で処理される）
    assert.equal(residentAudit.listUnprocessedResidentAuditEvents(workspace).length, 1);
  });
});

test('orchestrator モード: 重複 issue は排除される', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    writeWorkers(workspace, {
      'worker-1': { issue: 10 },
      'worker-2': { issue: 10 },
      'worker-3': { issue: 20 },
    });

    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));

    const seenIssues = [];
    msgPoll._setGhApiComments((repo, issue) => {
      seenIssues.push(issue);
      return { status: 0, stdout: JSON.stringify([]) };
    });

    const r = runMain(['orchestrator', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
    assert.deepEqual(seenIssues.sort(), ['10', '20']);
  });
});

test('orchestrator モード: 出力形式が NEW_MESSAGE:<issue>:<commentId>', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace, { byIssue: { 10: [111] } });
    writeWorkers(workspace, { 'worker-1': { issue: 10 } });

    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        { id: 111, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"w"} -->\nalready read', created_at: '2026-07-07T12:00:00Z' },
        { id: 777, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"worker-1"} -->\nReport!', created_at: '2026-07-07T12:00:01Z' },
      ]),
    }));

    const r = runMain(['orchestrator', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
    assert.ok(r.lines.some(l => l === 'NEW_MESSAGE:10:777'), `Expected NEW_MESSAGE:10:777 in: ${r.lines.join('|')}`);
    assert.ok(!r.lines.some(l => l.includes('111')), '既読IDは通知されない');
  });
});

test('orchestrator モード: 計画URL報告はPLAN_REPORTEDだけを出力しcarrierを既読化する', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    writeWorkers(workspace, { 'issue-10-coder': { issue: 10 } });
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        {
          id: 778,
          author_association: 'MEMBER',
          body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"issue-10-coder","kind":"plan-report","planCommentId":777} -->\n> https://github.com/test/repo/issues/10#issuecomment-777',
          created_at: '2026-07-07T12:00:00Z',
        },
      ]),
    }));

    const first = runMain(['orchestrator', '--workspace', workspace, '--once']);
    assert.equal(first.code, 0);
    first.scanOnce();
    assert.deepEqual(first.lines, ['PLAN_REPORTED:10:777']);
    const state = msgPoll.readState(workspace, 'orchestrator');
    assert.equal(state.status, 'ok');
    assert.ok(state.state.readByIssue['10'].includes(778), 'carrierコメントIDを既読記録する');

    const second = runMain(['orchestrator', '--workspace', workspace, '--once']);
    second.scanOnce();
    assert.deepEqual(second.lines, [], '同じ計画報告を再通知しない');
  });
});

test('orchestrator モード: 計画修正の依頼は通知せず、同じ走査の通常の報告は通知する', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    writeWorkers(workspace, { 'issue-10-coder': { issue: 10 } });
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        {
          id: 790,
          author_association: 'MEMBER',
          body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"issue-10-coder","kind":"plan-revision"} -->\n> 計画の前提が違った',
          created_at: '2026-07-07T12:00:00Z',
        },
        {
          id: 791,
          author_association: 'MEMBER',
          body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"issue-10-coder"} -->\n> 通常の報告',
          created_at: '2026-07-07T12:00:01Z',
        },
      ]),
    }));

    const r = runMain(['orchestrator', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
    assert.deepEqual(r.lines, ['NEW_MESSAGE:10:791']);
  });
});

test('orchestrator モード: 通知後は readByIssue に既読記録される', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    writeWorkers(workspace, { 'worker-1': { issue: 10 } });

    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        { id: 777, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"worker-1"} -->\nReport!', created_at: '2026-07-07T12:00:00Z' },
      ]),
    }));

    const r = runMain(['orchestrator', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.ok(r.lines.some(l => l === 'NEW_MESSAGE:10:777'));

    const st = msgPoll.readState(workspace, 'orchestrator');
    assert.equal(st.status, 'ok');
    assert.ok(st.state.readByIssue['10'].includes(777), '通知したIDが既読記録される');
  });
});

test('orchestrator モード: not-for-me / マーカーなしコメントも既読記録される', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    writeWorkers(workspace, { 'worker-1': { issue: 10 } });

    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        { id: 200, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"worker-1","from":"orchestrator"} -->\nfor worker', created_at: '2026-07-07T12:00:00Z' },
        { id: 201, body: 'just a note', created_at: '2026-07-07T12:00:00Z' },
      ]),
    }));

    const r = runMain(['orchestrator', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.equal(r.lines.length, 0, '自分宛て以外は通知しない');

    const st = msgPoll.readState(workspace, 'orchestrator');
    assert.equal(st.status, 'ok');
    assert.deepEqual(st.state.readByIssue['10'], [200, 201], '他宛て・マーカーなしコメントも既読記録される');
  });
});

test('orchestrator モード: 取得最適化カーソルが設定され、2回目以降はウォーターマークの1秒前から差分取得する', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    writeWorkers(workspace, { 'w': { issue: 10 } });
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));

    const allComments = [
      { id: 1, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"w"} -->\nA', created_at: '2026-07-07T12:00:00Z' },
    ];
    let callCount = 0;
    msgPoll._setGhApiComments((repo, issue, since) => {
      callCount++;
      if (callCount === 1) {
        assert.equal(since, null, '初回は全件取得（カーソル未設定）');
      } else {
        assert.equal(since, '2026-07-07T11:59:59Z', '2回目はウォーターマークの1秒前から取得（取りこぼし防止）');
      }
      return { status: 0, stdout: JSON.stringify(allComments) };
    });

    const r1 = runMain(['orchestrator', '--workspace', workspace, '--once']);
    r1.scanOnce();
    assert.ok(r1.lines.some(l => l === 'NEW_MESSAGE:10:1'));

    // ウォーターマーク（sinceByIssue）が max created_at まで進んでいる
    const st = msgPoll.readState(workspace, 'orchestrator');
    assert.equal(st.state.sinceByIssue['10'], '2026-07-07T12:00:00Z');

    // 2回目: 差分取得（1秒前から）。既読IDなので通知されない
    const r2 = runMain(['orchestrator', '--workspace', workspace, '--once']);
    r2.scanOnce();
    assert.equal(callCount, 2);
    assert.equal(r2.lines.length, 0, '既読IDは再通知しない');
  });
});

test('orchestrator モード: singleMessage で持ち越し候補がある間はウォーターマークを進めない', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    writeWorkers(workspace, { 'w': { issue: 10 } });
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));

    const allComments = [
      { id: 1, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"w"} -->\nA', created_at: '2026-07-07T12:00:00Z' },
      { id: 2, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"w"} -->\nB', created_at: '2026-07-07T12:01:00Z' },
    ];
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify(allComments) }));

    const r = runMain(['orchestrator', '--workspace', workspace, '--wait', '30']);
    r.scanOnce({ singleMessage: true });
    assert.deepEqual(r.lines, ['NEW_MESSAGE:10:1']);

    // 持ち越し（2）がある間はウォーターマークを進めない
    const st = msgPoll.readState(workspace, 'orchestrator');
    assert.equal(st.state.sinceByIssue['10'] || null, null, '持ち越しがある間はウォーターマークを進めない');

    // 2回目: 持ち越しを出力
    r.lines.length = 0;
    r.scanOnce({ singleMessage: true });
    assert.deepEqual(r.lines, ['NEW_MESSAGE:10:2']);
  });
});

test('orchestrator モード: --issue 指定も受け付ける（orchestrator の場合は必須でない）', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify([]) }));

    const r = runMain(['orchestrator', '--issue', '5', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
  });
});

// ── orchestrator: 未初期化・旧形式 state では走査停止（Issue #207） ────

test('orchestrator モード: state 欠落時は走査を停止し空状態を暗黙作成しない', () => {
  withTempDir(workspace => {
    writeWorkers(workspace, { 'w': { issue: 100 } });
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    let called = false;
    msgPoll._setGhApiComments(() => { called = true; return { status: 0, stdout: JSON.stringify([]) }; });

    const r = runMain(['orchestrator', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.equal(called, false, 'state 未初期化では gh api を呼ばない');
    assert.equal(r.lines.length, 0);
    assert.ok(r.errLines.some(l => l.includes('未初期化')), `未初期化報告: ${r.errLines.join('|')}`);
    assert.equal(fs.existsSync(msgPoll.statePath(workspace, 'orchestrator')), false, '空状態を暗黙作成しない');
  });
});

test('orchestrator モード: state 破損時は走査を停止して報告する', () => {
  withTempDir(workspace => {
    const sp = msgPoll.statePath(workspace, 'orchestrator');
    fs.mkdirSync(path.dirname(sp), { recursive: true });
    fs.writeFileSync(sp, 'broken{{{', 'utf8');
    writeWorkers(workspace, { 'w': { issue: 100 } });
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    let called = false;
    msgPoll._setGhApiComments(() => { called = true; return { status: 0, stdout: JSON.stringify([]) }; });

    const r = runMain(['orchestrator', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.equal(called, false);
    assert.ok(r.errLines.some(l => l.includes('未初期化')));
  });
});

test('orchestrator モード: v1（旧形式since/seenIds）は停止し移行を案内する', () => {
  withTempDir(workspace => {
    const sp = msgPoll.statePath(workspace, 'orchestrator');
    fs.mkdirSync(path.dirname(sp), { recursive: true });
    fs.writeFileSync(sp, JSON.stringify({ since: { 10: '2026-07-07T00:00:00Z' }, seenIds: [1] }), 'utf8');
    writeWorkers(workspace, { 'w': { issue: 10 } });
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    let called = false;
    msgPoll._setGhApiComments(() => { called = true; return { status: 0, stdout: JSON.stringify([]) }; });

    const r = runMain(['orchestrator', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.equal(called, false);
    assert.ok(r.errLines.some(l => l.includes('旧形式')), `移行案内: ${r.errLines.join('|')}`);
  });
});

// ── worker モードの旧形式（v1）state は seenIds を引き継ぐ ─────────────

test('worker モード: v1 state の seenIds を既読として引き継ぎ再通知しない', () => {
  withTempDir(workspace => {
    const sp = msgPoll.statePath(workspace, 'my-worker');
    fs.mkdirSync(path.dirname(sp), { recursive: true });
    fs.writeFileSync(sp, JSON.stringify({ since: '2026-07-07T12:00:00Z', seenIds: [1, 999] }), 'utf8');

    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        { id: 1, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nalready notified', created_at: '2026-07-07T11:59:59Z' },
        { id: 999, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nalready notified', created_at: '2026-07-07T12:00:00Z' },
        { id: 1000, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nnew one', created_at: '2026-07-07T12:00:01Z' },
      ]),
    }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.deepEqual(r.lines, ['NEW_MESSAGE:1000'], '既通知IDは再通知せず新着のみ');
    assert.deepEqual(msgPoll.readState(workspace, 'my-worker').state.readByIssue['1'], [1, 999, 1000]);
  });
});

// ── 空レスポンス ───────────────────────────────────────────────────────────

test('gh api が空配列を返した場合に空出力で exit 0', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify([]) }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
    assert.equal(r.lines.length, 0);
  });
});

// ── workers.json 安全性 ────────────────────────────────────────────────────

test('workers.json の配列rootはworkers registryとして扱わない', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    writeWorkers(workspace, [{ issue: 10 }]);

    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    const queriedIssues = [];
    msgPoll._setGhApiComments((_repo, issue) => {
      queriedIssues.push(String(issue));
      return { status: 0, stdout: JSON.stringify([]) };
    });

    const r = runMain(['orchestrator', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.deepEqual(queriedIssues, [], '配列要素のissueはGitHub queryへ流さない');
  });
});

test('workers.json のエントリが null の場合にクラッシュしない', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    writeWorkers(workspace, { 'w1': null, 'w2': { issue: 10 } });

    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    const seenIssues = [];
    msgPoll._setGhApiComments((repo, issue) => {
      seenIssues.push(issue);
      return { status: 0, stdout: JSON.stringify([]) };
    });

    const r = runMain(['orchestrator', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.deepEqual(seenIssues, ['10'], 'null エントリはスキップされ w2 だけ処理される');
  });
});

test('workers.json が null にパースされる場合にクラッシュしない', () => {
  withTempDir(workspace => {
    initOrchestratorState(workspace);
    writeWorkers(workspace, null);

    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    let called = false;
    msgPoll._setGhApiComments(() => { called = true; return { status: 0, stdout: JSON.stringify([]) }; });

    const r = runMain(['orchestrator', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.equal(called, false);
  });
});

// ── gh api 応答安全 ────────────────────────────────────────────────────────

test('gh api が配列でない JSON を返した場合にクラッシュしない', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify({ error: 'something went wrong' }) }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    assert.equal(r.code, 0);
    r.scanOnce();
    assert.ok(r.errLines.some(l => l.includes('配列ではありません')));
    assert.equal(r.lines.length, 0);
  });
});

test('gh api が null を返した場合にクラッシュしない', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: 'null' }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.equal(r.lines.length, 0);
  });
});

// ── 継続モードの多重起動検知（サブプロセス経由） ────────────────────────────
// scanOnce() を呼ばないため gh 呼び出しは発生しない。重複検知で即 exit(1) するため
// interval ループには入らず、実ポーリングプロセスは生成されない
//
// GH_MAESTRO_WORKSPACE を外した env で起動し、必ず --workspace の一時dirを使う。

// ── --wait モード ───────────────────────────────────────────────────────────

test('--once と --wait の同時指定は code 1', () => {
  withTempDir(workspace => {
    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once', '--wait', '5']);
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('--once') && l.includes('--wait')));
    assert.equal(r.scanOnce, null);
  });
});

test('--wait に不正な値（0以下・非数値）を渡すと code 1', () => {
  withTempDir(workspace => {
    const r1 = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--wait', '0']);
    assert.equal(r1.code, 1);
    assert.equal(r1.scanOnce, null);

    const r2 = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--wait', 'abc']);
    assert.equal(r2.code, 1);
    assert.equal(r2.scanOnce, null);
  });
});

test('--wait は main() の結果に waitMode:true と waitMs を設定する', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify([]) }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--wait', '10', '--interval', '3']);
    assert.equal(r.code, 0);
    assert.equal(r.waitMode, true);
    assert.equal(r.waitMs, 10000);
    assert.equal(r.intervalMs, 3000);
    assert.equal(r.onceMode, false);
  });
});

test('runWaitMode: 新着を即座に検出すればリトライせず true を返す', async () => {
  await withTempDir(async workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        {
          id: 42,
          author_association: 'MEMBER',
          body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nHi',
          created_at: '2026-07-07T12:00:00Z',
        },
      ]),
    }));

    let sleepCalls = 0;
    msgPoll._setSleep(async () => { sleepCalls++; });

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--wait', '30']);
    const found = await msgPoll.runWaitMode(r);
    assert.equal(found, true);
    assert.equal(sleepCalls, 0);
    assert.ok(r.lines.some(l => l === 'NEW_MESSAGE:42'));

    msgPoll._setSleep(async (ms) => {});
  });
});


test('runWaitMode: 新着が無ければ waitMs 経過後に false を返す（リトライを重ねる）', async () => {
  let now = 0;
  let sleepCalls = 0;
  let scanCalls = 0;
  msgPoll._setSleep(async (ms) => { sleepCalls++; now += ms; });
  try {
    const lines = [];
    const found = await msgPoll.runWaitMode({
      scanOnce: () => { scanCalls++; },
      lines,
      intervalMs: 10,
      waitMs: 25,
      nowFn: () => now,
    });
    assert.equal(found, false);
    assert.equal(lines.length, 0);
    assert.ok(scanCalls > 1, `scanCalls should be > 1, got ${scanCalls}`);
    assert.ok(sleepCalls > 0, `sleepCalls should be > 0, got ${sleepCalls}`);
  } finally {
    msgPoll._setSleep(async () => {});
  }
});


test('scanOnce: maxGhTimeoutMs を渡すと gh 呼び出しの timeout オプションが残り時間に絞り込まれる', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    let capturedOpts = null;
    msgPoll._setGhApiComments((repo, issue, since, opts) => {
      capturedOpts = opts;
      return { status: 0, stdout: JSON.stringify([]) };
    });

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--wait', '30']);
    r.scanOnce({ maxGhTimeoutMs: 2000 });
    assert.equal(capturedOpts.timeout, 2000);
  });
});

test('scanOnce: maxGhTimeoutMs が小さすぎても最低1000msは確保される', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    let capturedOpts = null;
    msgPoll._setGhApiComments((repo, issue, since, opts) => {
      capturedOpts = opts;
      return { status: 0, stdout: JSON.stringify([]) };
    });

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--wait', '30']);
    r.scanOnce({ maxGhTimeoutMs: 10 });
    assert.equal(capturedOpts.timeout, 1000);
  });
});

test('scanOnce: maxGhTimeoutMs 未指定時は既定の GH_TIMEOUT_MS 相当（timeoutキーなし）', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    let capturedOpts = null;
    msgPoll._setGhApiComments((repo, issue, since, opts) => {
      capturedOpts = opts;
      return { status: 0, stdout: JSON.stringify([]) };
    });

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.equal(capturedOpts.timeout, undefined);
    assert.equal(capturedOpts.cwd, workspace);
  });
});

// ── --wait モード: 1回1件返却の契約（Issue #99） ────────────────────────────

test('scanOnce({singleMessage:true}): 新着が複数件あっても最も古い1件のみ出力・既読化する', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    const allComments = [
      { id: 1, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nA', created_at: '2026-07-07T12:00:00Z' },
      { id: 2, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nB', created_at: '2026-07-07T12:01:00Z' },
      { id: 3, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nC', created_at: '2026-07-07T12:02:00Z' },
    ];
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify(allComments) }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--wait', '30']);

    r.scanOnce({ singleMessage: true });
    assert.deepEqual(r.lines, ['NEW_MESSAGE:1']);

    r.lines.length = 0;
    r.scanOnce({ singleMessage: true });
    assert.deepEqual(r.lines, ['NEW_MESSAGE:2']);

    r.lines.length = 0;
    r.scanOnce({ singleMessage: true });
    assert.deepEqual(r.lines, ['NEW_MESSAGE:3']);

    r.lines.length = 0;
    r.scanOnce({ singleMessage: true });
    assert.deepEqual(r.lines, []);
  });
});

test('runWaitMode: 複数件の新着があっても1回の呼び出しでは1件しか返らない', async () => {
  await withTempDir(async workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    const allComments = [
      { id: 10, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nA', created_at: '2026-07-07T12:00:00Z' },
      { id: 11, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nB', created_at: '2026-07-07T12:01:00Z' },
    ];
    msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify(allComments) }));
    msgPoll._setSleep(async () => {});

    const r1 = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--wait', '30']);
    const found1 = await msgPoll.runWaitMode(r1);
    assert.equal(found1, true);
    assert.deepEqual(r1.lines, ['NEW_MESSAGE:10']);
    // --wait モードは role lease を保持したまま main() が返るため、同一 workspace で
    // 2回連続起動するには前回の lease を解放しておく（重複起動は正当に拒否される）。
    r1.residentLease.release();

    const r2 = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--wait', '30']);
    const found2 = await msgPoll.runWaitMode(r2);
    assert.equal(found2, true);
    assert.deepEqual(r2.lines, ['NEW_MESSAGE:11']);

    msgPoll._setSleep(async () => {});
  });
});

test('scanOnce({singleMessage:false}): --once/継続モードは従来どおり複数件をまとめて返す', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        { id: 1, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nA', created_at: '2026-07-07T12:00:00Z' },
        { id: 2, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nB', created_at: '2026-07-07T12:01:00Z' },
      ]),
    }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.deepEqual(r.lines, ['NEW_MESSAGE:1', 'NEW_MESSAGE:2']);
  });
});

test('scanOnce: created_at が欠落したコメントは新着候補から除外され既読記録される', () => {
  withTempDir(workspace => {
    msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgPoll._setGhApiComments(() => ({
      status: 0,
      stdout: JSON.stringify([
        { id: 1, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nA', created_at: undefined },
        { id: 2, author_association: 'MEMBER', body: '<!-- gh-maestro {"v":1,"to":"my-worker","from":"orchestrator"} -->\nB', created_at: '2026-07-07T12:00:00Z' },
      ]),
    }));

    const r = runMain(['my-worker', '--issue', '1', '--workspace', workspace, '--once']);
    r.scanOnce();
    assert.deepEqual(r.lines, ['NEW_MESSAGE:2']);

    const st = msgPoll.readState(workspace, 'my-worker');
    assert.equal(st.status, 'ok');
    assert.ok(st.state.readByIssue['1'].includes(1), 'created_at 欠落コメントも既読記録される');
  });
});

// ── reset mocks ─────────────────────────────────────────────────────────────

msgPoll._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
msgPoll._setGhApiComments(() => ({ status: 0, stdout: JSON.stringify([]) }));

