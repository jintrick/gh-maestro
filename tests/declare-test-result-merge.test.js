'use strict';

// 申告コメントの層別合成（Issue #664）。gh は「コメントの保存領域」を持つ状態付きスタブで
// 差し替え、本文は実際の buildCommentBody が作る。合成・評価の判定そのものは差し替えない。

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { declareTestResult } = require('../scripts/declare-test-result');
const { queryTestStatus } = require('../scripts/query-test-status');
const {
  TEST_RESULT_MARKER,
  evaluateTestDeclaration,
  extractTestDeclaration,
  mergeAggregateDeclarationBodies,
} = require('../scripts/shared/test-declaration');

const SHA = 'a1b2c3d4e5f67890123456789012345678901234';
const OTHER_SHA = 'b1b2c3d4e5f67890123456789012345678901234';
const HASH = 'a'.repeat(64);

const fullLayer = (extra = {}) => ({
  layer: 'full', scope: 'full', status: 'complete', outcome: 'pass', tests: 2671, pass: 2671, fail: 0,
  executor: 'test-runner', testedContentHash: HASH, ...extra,
});
const slowLayer = (extra = {}) => ({
  layer: 'slow', scope: 'partial', status: 'complete', outcome: 'pass', tests: 3, pass: 3, fail: 0,
  executor: 'poll-pr', testedContentHash: HASH, ...extra,
});
const LINT_PASS = { status: 'complete', outcome: 'pass', findingCount: 0, testedContentHash: HASH };

function aggregate(layers, lint) {
  return { provenance: 'test-runner', scope: 'aggregate', layers, ...(lint ? { lint } : {}) };
}

// コメントの保存領域を持つ gh スタブ。PATCH は本文を実際に置換する。
function ghStore(initialBodies = []) {
  const comments = initialBodies.map((body, i) => ({
    id: 100 + i, body, html_url: `https://example.test/c/${100 + i}`,
    author: { login: 'owner' }, authorAssociation: 'OWNER',
  }));
  return {
    comments,
    deps: {
      ghListCommentsFn: () => ({ status: 0, stdout: JSON.stringify(comments), stderr: '' }),
      ghCreateCommentFn: (_pr, _repo, body) => {
        const id = 100 + comments.length;
        comments.push({ id, body, html_url: `https://example.test/c/${id}`, author: { login: 'owner' }, authorAssociation: 'OWNER' });
        return { status: 0, stdout: JSON.stringify({ html_url: `https://example.test/c/${id}` }), stderr: '' };
      },
      ghUpdateCommentFn: (id, _repo, body) => {
        comments.find(c => c.id === id).body = body;
        return { status: 0, stdout: JSON.stringify({ html_url: `https://example.test/c/${id}` }), stderr: '' };
      },
    },
  };
}

function declare(store, artifact, headSha = SHA, extraDeps = {}) {
  return declareTestResult(
    { pr: '7', repo: 'owner/repo', headSha },
    {
      gitHeadFn: () => headSha,
      readTestResultFn: () => ({ ok: true, result: artifact }),
      commitContentHashFn: () => HASH,
      testConfigFn: () => ({ source: 'declared', layers: { full: { scope: 'full' }, slow: { scope: 'partial' } } }),
      ...store.deps,
      ...extraDeps,
    },
  );
}

function status(store, headSha = SHA, declaredLayers = ['full', 'slow']) {
  return queryTestStatus({ pr: '7', repo: 'owner/repo' }, {
    testConfigFn: () => ({ source: 'declared', layers: Object.fromEntries(
      declaredLayers.map(name => [name, { scope: name === 'slow' ? 'partial' : 'full' }]),
    ) }),
    ghPrViewFn: () => ({
      status: 0,
      stdout: JSON.stringify({
        comments: store.comments.map(c => ({ body: c.body, author: c.author, authorAssociation: c.authorAssociation })),
        headRefOid: headSha,
        author: { login: 'owner' },
      }),
      stderr: '',
    }),
  });
}

test('任意名の full 層が未実行なら slow 申告後も対象層が示される', () => {
  const store = ghStore();
  const testConfigFn = () => ({ source: 'declared', layers: { every: { scope: 'full' }, slow: { scope: 'partial' } } });
  assert.equal(declare(store, null, SHA, { testConfigFn }).ok, true);
  assert.ok(store.comments[0].body.includes('every'));
  assert.equal(declare(store, aggregate({ slow: slowLayer() }), SHA, { testConfigFn }).ok, true);
  assert.ok(store.comments[0].body.includes('every'));
  assert.equal(status(store, SHA, ['every', 'slow']).status, 'PARTIAL');
  assert.equal(status(store, OTHER_SHA, ['every', 'slow']).status, 'STALE');
  const every = { ...fullLayer(), layer: 'every' };
  assert.equal(declare(store, aggregate({ every }), SHA, { testConfigFn }).ok, true);
  assert.equal(status(store, SHA, ['every', 'slow']).status, 'GREEN');
  const comparison = ghStore();
  const partialOnly = () => ({ source: 'declared', layers: { slow: { scope: 'partial' } } });
  assert.equal(declare(comparison, aggregate({ slow: slowLayer() }), SHA, { testConfigFn: partialOnly }).ok, true);
  assert.equal(declare(comparison, aggregate({ every }), SHA, { testConfigFn: partialOnly }).ok, true);
  assert.equal(store.comments[0].body, comparison.comments[0].body);
});

test('旧形式の絞り込み記録は全件実行の記録にならない', () => {
  const store = ghStore();
  const testConfigFn = () => ({ source: 'declared', layers: { every: { scope: 'full' } } });
  const every = { ...fullLayer(), layer: 'every', testFiles: ['tests/a.test.js'] };
  assert.equal(declare(store, aggregate({ every }), SHA, { testConfigFn }).ok, true);
  assert.equal(status(store, SHA, ['every']).status, 'PARTIAL');
  const comparison = ghStore();
  assert.equal(declare(comparison, aggregate({ every }), SHA,
    { testConfigFn: () => ({ source: 'declared', layers: {} }) }).ok, true);
  assert.ok(store.comments[0].body.length > comparison.comments[0].body.length);
});

test('任意名の full 層が失敗しても全件実行の記録は残る', () => {
  const store = ghStore();
  const testConfigFn = () => ({ source: 'declared', layers: { every: { scope: 'full' } } });
  const every = { ...fullLayer({ outcome: 'fail', pass: 2670, fail: 1 }), layer: 'every' };
  assert.equal(declare(store, aggregate({ every }), SHA, { testConfigFn }).ok, true);
  const comparison = ghStore();
  assert.equal(declare(comparison, aggregate({ every }), SHA,
    { testConfigFn: () => ({ source: 'declared', layers: {} }) }).ok, true);
  assert.equal(store.comments[0].body, comparison.comments[0].body);
  assert.equal(status(store, SHA, ['every']).status, 'RED');
});

// ── 宣言から外れた層は合成で持ち越さない ──────────────────────────────────

test('slow を宣言しないプロジェクトでは、既存申告に残った slow の unavailable 行を捨て、full の結果で GREEN になる', () => {
  const store = ghStore();
  const unavailableSlow = slowLayer({ status: 'unavailable', outcome: undefined, reason: 'runner-abnormal-exit' });
  assert.equal(declare(store, aggregate({ slow: unavailableSlow })).ok, true);
  assert.equal(declare(store, aggregate({ full: fullLayer() }, LINT_PASS), SHA, { testConfigFn: () => ({ source: 'declared', layers: { full: { scope: 'full' } } }) }).ok, true);

  const q = status(store, SHA, ['full']);
  assert.equal(q.status, 'GREEN');
  assert.deepEqual(Object.keys(q.layers), ['full']);
  assert.equal(q.allLayersComplete, true);
});

test('テスト層の宣言を解決できないときは、既存申告の層を捨てない', () => {
  const store = ghStore();
  const unavailableSlow = slowLayer({ status: 'unavailable', outcome: undefined, reason: 'runner-abnormal-exit' });
  assert.equal(declare(store, aggregate({ slow: unavailableSlow })).ok, true);
  assert.equal(declare(store, aggregate({ full: fullLayer() }, LINT_PASS), SHA, { testConfigFn: () => null }).ok, true);

  const q = status(store);
  assert.deepEqual(Object.keys(q.layers), ['full', 'slow']);
  assert.equal(q.status, 'NONE');
});

// ── AC1: full 申告のあとに slow を申告しても full と lint が残る ──────────────

for (const [label, slow, shown] of [
  ['pass', slowLayer(), 'pass'],
  ['fail', slowLayer({ outcome: 'fail', pass: 2, fail: 1, failedTests: ['slow case'] }), 'fail'],
  ['unavailable', slowLayer({ status: 'unavailable', outcome: undefined, reason: 'worktree-missing' }), 'unknown'],
]) {
  test(`AC1: full 申告後の slow(${label}) 申告で full の件数と lint が残る`, () => {
    const store = ghStore();
    assert.equal(declare(store, aggregate({ full: fullLayer() }, LINT_PASS)).ok, true);
    // slow 側の worktree には lint の成果物が無い（missing）
    assert.equal(declare(store, aggregate({ slow }), SHA).ok, true);

    assert.equal(store.comments.length, 1);
    const body = store.comments[0].body;
    assert.match(body, /\*\*full\*\*: pass \(fail: 0, pass: 2671\)/);
    assert.match(body, new RegExp(`\\*\\*slow\\*\\*: ${shown}`));
    assert.match(body, /- \*\*lint\*\*: pass/);
    const q = status(store);
    assert.equal(q.ok, true);
    assert.deepEqual(Object.keys(q.layers), ['full', 'slow']);
    assert.equal(q.layers.full.pass, 2671);
    assert.equal(q.lint.status, 'complete');
    assert.equal(q.allLayersPresent, true);
    // unavailable な slow は結果行が unknown になるが、層・lint は query に返る。status は NONE。
    assert.equal(q.status, { pass: 'GREEN', fail: 'RED', unavailable: 'NONE' }[label]);
    assert.equal(q.allLayersComplete, label !== 'unavailable');
    assert.equal(q.scope, 'aggregate');
    assert.equal(q.provenance, 'test-runner');
  });
}

test('AC1: slow の層行（失敗テスト名）は合成後も原文のまま保たれる', () => {
  const store = ghStore();
  declare(store, aggregate({ slow: slowLayer({ outcome: 'fail', pass: 2, fail: 1, failedTests: ['t1', 't2'] }) }));
  const slowLine = store.comments[0].body.split('\n').find(l => l.includes('**slow**'));
  assert.match(slowLine, /失敗: `t1`, `t2`/);
  declare(store, aggregate({ full: fullLayer() }, LINT_PASS));
  assert.ok(store.comments[0].body.split('\n').includes(slowLine));
});

// ── AC2: slow 先 → full 後 ──────────────────────────────────────────────────

test('AC2: slow 先に申告され full が後から来ても両層が残り、lint は full 側の実測が入る', () => {
  const store = ghStore();
  declare(store, aggregate({ slow: slowLayer() }));
  declare(store, aggregate({ full: fullLayer() }, LINT_PASS));
  const q = status(store);
  assert.deepEqual(Object.keys(q.layers), ['full', 'slow']);
  assert.equal(q.status, 'GREEN');
  assert.equal(q.lint.status, 'complete');
});

// ── AC3: full fail + slow pass は RED ───────────────────────────────────────

test('AC3: full fail の後に slow pass を申告しても RED のまま', () => {
  const store = ghStore();
  declare(store, aggregate({ full: fullLayer({ outcome: 'fail', pass: 2670, fail: 1 }) }, LINT_PASS));
  declare(store, aggregate({ slow: slowLayer() }));
  assert.match(store.comments[0].body, /- \*\*結果\*\*: fail/);
  assert.equal(status(store).status, 'RED');
});

test('AC3: 結果行が pass のまま層に fail がある壊れた旧コメントも RED（evaluate 直接）', () => {
  const body = [
    TEST_RESULT_MARKER,
    `- **対象コミット**: \`${SHA}\``,
    '- **結果**: pass',
    '- **実行元**: `test-runner`',
    '- **実行範囲**: `aggregate`',
    '- **lint**: pass',
    '- **層別結果**:',
    '  - **full**: fail (fail: 1, pass: 9), tests: 10',
    '  - **slow**: pass (fail: 0, pass: 3), tests: 3',
  ].join('\n');
  const declaration = extractTestDeclaration(body);
  assert.equal(declaration.outcome, 'pass');
  assert.equal(evaluateTestDeclaration(declaration, SHA).status, 'RED');
});

// ── 拒否側 ──────────────────────────────────────────────────────────────────

test('別コミットの既存コメントの層は持ち越さず置換する', () => {
  const store = ghStore();
  declare(store, aggregate({ full: fullLayer() }, LINT_PASS), OTHER_SHA);
  declare(store, aggregate({ slow: slowLayer() }), SHA);
  const body = store.comments[0].body;
  assert.ok(!body.includes('**full**'));
  assert.match(body, new RegExp(SHA));
});

for (const [label, existing] of [
  ['v1 形式', '<!-- gh-maestro-test-result:v1 -->\n- **対象コミット**: `a1b2c3d`\n- **結果**: fail (fail: 1)'],
  ['層行なしの壊れた v2', `${TEST_RESULT_MARKER}\n- **対象コミット**: \`${SHA}\`\n- **結果**: pass\n- **実行範囲**: \`aggregate\``],
  ['コミット行なしの v2', `${TEST_RESULT_MARKER}\n- **結果**: pass\n  - **full**: pass (fail: 0, pass: 1)`],
  ['unknown 範囲の v2', `${TEST_RESULT_MARKER}\n- **対象コミット**: \`${SHA}\`\n- **結果**: unknown\n- **実行元**: \`unknown\`\n- **実行範囲**: \`unknown\``],
]) {
  test(`既存コメントが ${label} でも例外にならず新しい本文で置換する`, () => {
    const store = ghStore([existing]);
    const result = declare(store, aggregate({ slow: slowLayer() }));
    assert.equal(result.ok, true);
    assert.equal(result.action, 'updated');
    assert.match(store.comments[0].body, /\*\*slow\*\*: pass/);
    assert.ok(!store.comments[0].body.includes('**full**'));
  });
}

test('lint が実測 complete の新申告は既存 lint を上書きする', () => {
  const store = ghStore();
  declare(store, aggregate({ full: fullLayer() }, LINT_PASS));
  declare(store, aggregate({ full: fullLayer() }, { status: 'complete', outcome: 'findings', findingCount: 4, testedContentHash: HASH }));
  assert.match(store.comments[0].body, /- \*\*lint\*\*: findings \(findings: 4\)/);
});

test('同じ層の再実行は新が勝ち、結果行も再計算される', () => {
  const store = ghStore();
  declare(store, aggregate({ full: fullLayer({ outcome: 'fail', pass: 2670, fail: 1 }) }, LINT_PASS));
  declare(store, aggregate({ full: fullLayer() }, LINT_PASS));
  assert.match(store.comments[0].body, /- \*\*結果\*\*: pass/);
  assert.match(store.comments[0].body, /\*\*full\*\*: pass \(fail: 0, pass: 2671\)/);
});

test('PATCH 後の読み直しで引き継いだ層が欠落していたら ok:false（再試行しない）', () => {
  const store = ghStore();
  declare(store, aggregate({ full: fullLayer() }, LINT_PASS));
  let listCalls = 0;
  let updates = 0;
  const raced = declare(store, aggregate({ slow: slowLayer() }), SHA, {
    ghUpdateCommentFn: (id, repo, body) => { updates += 1; return store.deps.ghUpdateCommentFn(id, repo, body); },
    ghListCommentsFn: () => {
      listCalls += 1;
      // 1回目（更新前）は通常、2回目（検証）では別の書き手が full 層を消した本文を返す
      if (listCalls === 1) return store.deps.ghListCommentsFn();
      const stripped = store.comments.map(c => ({ ...c, body: c.body.split('\n').filter(l => !l.includes('**full**')).join('\n') }));
      return { status: 0, stdout: JSON.stringify(stripped), stderr: '' };
    },
  });
  assert.equal(raced.ok, false);
  assert.match(raced.error, /層が欠落/);
  assert.match(raced.error, /full/);
  assert.equal(updates, 1);
  assert.equal(listCalls, 2);
});

test('PATCH 後の読み直しに失敗した場合も検証できないとして ok:false', () => {
  const store = ghStore();
  declare(store, aggregate({ full: fullLayer() }, LINT_PASS));
  let listCalls = 0;
  const result = declare(store, aggregate({ slow: slowLayer() }), SHA, {
    ghListCommentsFn: () => {
      listCalls += 1;
      return listCalls === 1 ? store.deps.ghListCommentsFn() : { status: 1, stdout: '', stderr: 'boom' };
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /層が欠落/);
});

// ── mergeAggregateDeclarationBodies 単体 ────────────────────────────────────

test('mergeAggregateDeclarationBodies: 合成できない入力は newBody をそのまま返す', () => {
  assert.equal(mergeAggregateDeclarationBodies(undefined, 'new'), 'new');
  assert.equal(mergeAggregateDeclarationBodies('plain', 'new'), 'new');
});

// ── full 層の絞り込み実行は全件成功と読まない（Issue #852） ────────────────

test('full 層を絞って実行した pass は、slow が pass でも GREEN ではなく PARTIAL になる', () => {
  const store = ghStore();
  const narrowed = fullLayer({ testFiles: ['tests/a.test.js'] });
  assert.equal(declare(store, aggregate({ full: narrowed, slow: slowLayer() }, LINT_PASS)).ok, true);

  const q = status(store);
  assert.equal(q.status, 'PARTIAL');
  assert.deepEqual(q.layers.full.testFiles, ['tests/a.test.js']);
  assert.equal(q.layers.slow.testFiles, undefined);
  assert.equal(q.allLayersPresent, true);
  assert.equal(q.allLayersComplete, false);
});

test('full 層を絞って実行した fail は RED のままで、失敗名は絞り込んだファイルに混ざらない', () => {
  const store = ghStore();
  const narrowed = fullLayer({
    outcome: 'fail', pass: 2670, fail: 1, failedTests: ['x'], testFiles: ['tests/a.test.js'],
  });
  assert.equal(declare(store, aggregate({ full: narrowed, slow: slowLayer() }, LINT_PASS)).ok, true);

  const q = status(store);
  assert.equal(q.status, 'RED');
  assert.deepEqual(q.layers.full.testFiles, ['tests/a.test.js']);
  assert.deepEqual(q.layers.full.failedTests, ['x']);
});

test('絞り込んだファイルが表示上限を超えても PARTIAL になり、省いた件数を読める', () => {
  const store = ghStore();
  const files = ['a', 'b', 'c', 'd', 'e', 'f'].map(name => `tests/${name}.test.js`);
  assert.equal(declare(store, aggregate({ full: fullLayer({ testFiles: files }) }, LINT_PASS)).ok, true);

  const q = status(store, SHA, ['full']);
  assert.equal(q.status, 'PARTIAL');
  assert.deepEqual(q.layers.full.testFiles, files.slice(0, 5));
  assert.equal(q.layers.full.otherTestFileCount, 1);
});

test('絞り込みの記録は slow の合成後も残り、同じ HEAD で full を全件実行し直すと GREEN になる', () => {
  const store = ghStore();
  assert.equal(declare(store, aggregate({ full: fullLayer({ testFiles: ['tests/a.test.js'] }) }, LINT_PASS)).ok, true);
  assert.equal(declare(store, aggregate({ slow: slowLayer() })).ok, true);
  assert.equal(status(store).status, 'PARTIAL');

  assert.equal(declare(store, aggregate({ full: fullLayer() }, LINT_PASS)).ok, true);
  const q = status(store);
  assert.equal(q.status, 'GREEN');
  assert.equal(q.allLayersComplete, true);
});

test('lint の未定義は、申告を書いて読み戻しても undefined のまま', () => {
  const store = ghStore();
  const lint = { status: 'undefined', testedContentHash: HASH };
  assert.equal(declare(store, aggregate({ full: fullLayer() }, lint)).ok, true);
  assert.deepEqual(extractTestDeclaration(store.comments[0].body).lint, { status: 'undefined' });
});
