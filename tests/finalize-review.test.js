const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const { cleanSpawnEnv } = require('./_spawn-env');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'finalize-review.js');

const {
  checkCompleteness,
  aggregateFindings,
  buildIncompleteComment,
  writeSentinel,
  finalizeReview,
  _setGhForTest,
} = require('../scripts/finalize-review');

const { ALL_LEAF_IDS, TRUNK_TO_LEAVES } = require('../scripts/shared/review-aspects');
const { _validateAgainstSchema } = require('../scripts/shared/json-schema');
const { createTempDirScope, withTempDir } = require('../scripts/shared/temp-directory');

const tempDirScope = createTempDirScope();
test.after(() => tempDirScope.cleanup());


test('checkCompleteness: all adopted leaves success passes', () => {
  const coverageLedger = {
    leaves: ALL_LEAF_IDS.map(id => ({
      id,
      trunk: Object.entries(TRUNK_TO_LEAVES).find(([, lvs]) => lvs.includes(id))[0],
      decision: 'adopted',
      rationale: null,
    })),
  };
  const jobResults = ALL_LEAF_IDS.map((id, i) => ({
    id: 'job-' + i,
    status: 'success',
    leaf_ids: [id],
    findings: [],
  }));
  const result = checkCompleteness(coverageLedger, jobResults);
  assert.equal(result.passed, true, 'failures: ' + result.failures.join('; '));
});

test('checkCompleteness: missing leaf from ledger fails', () => {
  const coverageLedger = {
    leaves: [{ id: 'correctness/logic-invariants', trunk: 'Correctness', decision: 'adopted', rationale: null }],
  };
  const result = checkCompleteness(coverageLedger, []);
  assert.equal(result.passed, false);
  assert.ok(result.failures.some(f => f.includes('missing from coverage ledger')));
});

test('checkCompleteness: adopted leaf with only failed job fails', () => {
  const coverageLedger = {
    leaves: [{ id: 'correctness/logic-invariants', trunk: 'Correctness', decision: 'adopted', rationale: null }],
  };
  const jobResults = [{ id: 'job-1', status: 'failed', leaf_ids: ['correctness/logic-invariants'], error: 'timeout' }];
  const result = checkCompleteness(coverageLedger, jobResults);
  assert.equal(result.passed, false);
  assert.ok(result.failures.some(f => f.includes('not assigned to any job') || f.includes('only failed')));
});

test('checkCompleteness: excluded leaf with rationale is ok', () => {
  const coverageLedger = {
    leaves: ALL_LEAF_IDS.map(id => ({
      id,
      trunk: Object.entries(TRUNK_TO_LEAVES).find(([, lvs]) => lvs.includes(id))[0],
      decision: id === 'test-quality/test-quality' ? 'excluded' : 'adopted',
      rationale: id === 'test-quality/test-quality' ? 'no test changes in diff' : null,
    })),
  };
  const adoptedLeaves = ALL_LEAF_IDS.filter(id => id !== 'test-quality/test-quality');
  const jobResults = adoptedLeaves.map((id, i) => ({
    id: 'job-' + i,
    status: 'success',
    leaf_ids: [id],
    findings: [],
  }));
  const result = checkCompleteness(coverageLedger, jobResults);
  assert.equal(result.passed, true, 'failures: ' + result.failures.join('; '));
});

test('checkCompleteness: excluded leaf without rationale fails', () => {
  const coverageLedger = {
    leaves: ALL_LEAF_IDS.map(id => ({
      id,
      trunk: Object.entries(TRUNK_TO_LEAVES).find(([, lvs]) => lvs.includes(id))[0],
      decision: id === 'test-quality/test-quality' ? 'excluded' : 'adopted',
      rationale: null,
    })),
  };
  const adoptedLeaves = ALL_LEAF_IDS.filter(id => id !== 'test-quality/test-quality');
  const jobResults = adoptedLeaves.map((id, i) => ({
    id: 'job-' + i,
    status: 'success',
    leaf_ids: [id],
    findings: [],
  }));
  const result = checkCompleteness(coverageLedger, jobResults);
  assert.equal(result.passed, false);
});

test('checkCompleteness: trunk に未追跡の葉があれば不合格（幹ごとの検査、ledger 全体は通す）', () => {
  // 全葉を ledger に入れ、Correctness 幹の葉のうち1つだけを採用して job に割り当てる。
  // 残りの Correctness の葉は採用でも除外でもなく（decision: undecided）、どの job にも無い。
  // 採用葉の割り当て検査（step 3）は対象外なので、幹ごとの検査（step 4）だけが落とす。
  const correctnessLeaves = TRUNK_TO_LEAVES.Correctness;
  assert.ok(correctnessLeaves.length >= 2, 'precondition: Correctness 幹は複数の葉を持つ');
  const assigned = correctnessLeaves[0];
  const unaccounted = correctnessLeaves.filter(id => id !== assigned);
  const coverageLedger = {
    leaves: ALL_LEAF_IDS.map(id => ({
      id,
      trunk: Object.entries(TRUNK_TO_LEAVES).find(([, lvs]) => lvs.includes(id))[0],
      decision: unaccounted.includes(id) ? 'undecided' : 'adopted',
      rationale: null,
    })),
  };
  const jobLeaves = ALL_LEAF_IDS.filter(id => !unaccounted.includes(id));
  const jobResults = jobLeaves.map((id, i) => ({
    id: 'job-' + i,
    status: 'success',
    leaf_ids: [id],
    findings: [],
  }));
  const result = checkCompleteness(coverageLedger, jobResults);
  assert.equal(result.passed, false);
  for (const id of unaccounted) {
    assert.ok(
      result.failures.some(f => f.includes(`trunk "Correctness" leaf ${id} is neither excluded nor successfully reviewed`)),
      `幹の未追跡の葉 ${id} が失敗として報告される`,
    );
  }
  // 幹以外の失敗（ledger 欠落・job 未割当）は出ない＝幹の検査が単独で落としている
  assert.equal(result.failures.some(f => f.includes('missing from coverage ledger')), false);
  assert.equal(result.failures.some(f => f.includes('not assigned to any job result')), false);
});

test('aggregateFindings merges findings from all success jobs', () => {
  const results = {
    manifest_ref: { pr: 1, repo: 'o/r', headRefOid: 'abc' },
    jobs: [
      { id: 'job-1', status: 'success', leaf_ids: ['l1'], findings: [{ aspect: 'Correctness', path: 'a.ts', line_anchor: 'x', summary: 's1', severity: 'MAJOR', severity_rationale: 'r', body: 'b', verified_references: ['a.ts'] }] },
      { id: 'job-2', status: 'success', leaf_ids: ['l2'], findings: [{ aspect: 'Maintainability', path: 'b.ts', line_anchor: 'y', summary: 's2', severity: 'SUGGESTION', severity_rationale: 'r', body: 'b', verified_references: ['b.ts'] }] },
      { id: 'job-3', status: 'failed', leaf_ids: ['l3'], error: 'timeout' },
    ],
  };
  const payload = aggregateFindings(results);
  assert.equal(payload.pr, 1);
  assert.equal(payload.findings.length, 2);
});

test('buildIncompleteComment includes success, failure, and excluded sections', () => {
  const results = {
    manifest_ref: { pr: 5, repo: 'o/r', headRefOid: 'abc' },
    coverage_ledger: {
      leaves: [
        { id: 'correctness/logic-invariants', trunk: 'Correctness', decision: 'adopted', rationale: null },
        { id: 'correctness/api-contract', trunk: 'Correctness', decision: 'excluded', rationale: 'API no change' },
      ],
    },
    jobs: [
      { id: 'job-1', status: 'success', leaf_ids: ['correctness/logic-invariants'], findings: [] },
    ],
  };
  const gateResult = {
    passed: false,
    failures: ['leaf correctness/api-contract missing'],
    successLeaves: ['correctness/logic-invariants'],
    failedLeaves: ['correctness/api-contract'],
    excludedLeaves: [],
  };
  const comment = buildIncompleteComment(results, gateResult);
  assert.match(comment, /不完全/);
  assert.match(comment, /logic-invariants/);
  assert.match(comment, /0件の所見/);
  assert.match(comment, /leaf correctness\/api-contract missing/);
});

test('buildIncompleteComment records the PR HEAD and Review Manager generation', () => {
  const results = {
    manifest_ref: {
      pr: 5,
      repo: 'o/r',
      headRefOid: 'a'.repeat(40),
      reviewGenerationStartTime: '2026-08-01T10:00:00.000Z',
    },
    coverage_ledger: { leaves: [] },
    jobs: [],
  };
  const comment = buildIncompleteComment(results, {
    passed: false,
    failures: ['job failed'],
    successLeaves: [],
    failedLeaves: [],
    excludedLeaves: [],
  });

  assert.match(comment, /PR HEAD: a{40}/);
  assert.match(comment, /Review Manager 世代: 2026-08-01T10:00:00\.000Z/);
});

test('buildIncompleteComment: 成功ジョブの指摘内容を含む（Issue #273）', () => {
  const finding = {
    aspect: 'Correctness',
    path: 'src/foo.ts',
    line_anchor: 'await save(user)',
    summary: '永続化が成功を返す前に失われる',
    severity: 'MAJOR',
    severity_rationale: 'API成功後に永続化失敗するとデータ損失',
    body: '## 観測した事実\n\n永続化前に成功を返す。\n\n## 放置すると何が起きるか\n\nデータ損失。',
    verified_references: ['src/foo.ts', 'src/userRepo.ts'],
  };
  const results = {
    manifest_ref: { pr: 5, repo: 'o/r', headRefOid: 'abc' },
    coverage_ledger: {
      leaves: [
        { id: 'correctness/logic-invariants', trunk: 'Correctness', decision: 'adopted', rationale: null },
        { id: 'correctness/api-contract', trunk: 'Correctness', decision: 'adopted', rationale: null },
      ],
    },
    jobs: [
      { id: 'job-1', status: 'success', leaf_ids: ['correctness/logic-invariants'], findings: [finding] },
      { id: 'job-2', status: 'failed', leaf_ids: ['correctness/api-contract'], error: 'timeout' },
    ],
  };
  const gateResult = {
    passed: false,
    failures: ['adopted leaf correctness/api-contract has only failed job results'],
    successLeaves: ['correctness/logic-invariants'],
    failedLeaves: ['correctness/api-contract'],
    excludedLeaves: [],
  };
  const comment = buildIncompleteComment(results, gateResult);
  assert.match(comment, /最後の実行で成功したジョブの指摘/);
  assert.match(comment, /MAJOR/);
  assert.match(comment, /Correctness/);
  assert.match(comment, /src\/foo\.ts/);
  assert.match(comment, /永続化が成功を返す前に失われる/);
  assert.match(comment, /await save\(user\)/);
  assert.match(comment, /データ損失/);
  assert.match(comment, /src\/userRepo\.ts/);
});

test('buildIncompleteComment: 成功ジョブのfindingsが無ければ指摘セクションを出さない', () => {
  const results = {
    manifest_ref: { pr: 5, repo: 'o/r', headRefOid: 'abc' },
    coverage_ledger: {
      leaves: [
        { id: 'correctness/logic-invariants', trunk: 'Correctness', decision: 'adopted', rationale: null },
      ],
    },
    jobs: [
      { id: 'job-1', status: 'success', leaf_ids: ['correctness/logic-invariants'], findings: [] },
    ],
  };
  const gateResult = {
    passed: false,
    failures: [],
    successLeaves: ['correctness/logic-invariants'],
    failedLeaves: [],
    excludedLeaves: [],
  };
  const comment = buildIncompleteComment(results, gateResult);
  assert.doesNotMatch(comment, /最後の実行で成功したジョブの指摘/);
});

test('writeSentinel creates .incomplete file', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmsl-'));
  try {
    const ghDir = path.join(tmpDir, '.gh-maestro');
    fs.mkdirSync(ghDir, { recursive: true });
    const sentinelPath = path.join(ghDir, 'records', 'pr', '5', 'review', 'manager.incomplete');
    const result = writeSentinel(tmpDir, 5);
    assert.ok(result);
    assert.ok(fs.existsSync(sentinelPath));
    const content = JSON.parse(fs.readFileSync(sentinelPath, 'utf8'));
    assert.equal(content.pr, 5);
    assert.equal(content.reason, 'incomplete-review');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('finalizeReview(incomplete): 投稿失敗時に notify-failed センチネルを書く（Issue #273 レビュー指摘）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-nf-'));
  try {
    const resultsPath = path.join(tmpDir, 'results.json');
    const results = {
      manifest_ref: { pr: 5, repo: 'o/r', headRefOid: 'abc' },
      coverage_ledger: {
        leaves: [
          { id: 'correctness/logic-invariants', trunk: 'Correctness', decision: 'adopted', rationale: null },
        ],
      },
      jobs: [
        { id: 'job-1', status: 'success', leaf_ids: ['correctness/logic-invariants'], findings: [] },
      ],
    };
    fs.writeFileSync(resultsPath, JSON.stringify(results), 'utf8');

    _setGhForTest(() => ({ status: 1, stdout: '', stderr: 'auth failed: token expired' }));
    try {
      const res = await finalizeReview(resultsPath, 'incomplete', null, tmpDir);
      assert.equal(res.ok, false);
      assert.match(res.summary.error, /plane comment post failed/);
      // センチネルは「通知済みの不完全完了」ではなく notify-failed（監督側が exit 1 で扱う）
      const sentinelPath = path.join(tmpDir, '.gh-maestro', 'records', 'pr', '5', 'review', 'manager.incomplete');
      assert.ok(fs.existsSync(sentinelPath), 'notify-failed センチネルが書かれる');
      const sentinel = JSON.parse(fs.readFileSync(sentinelPath, 'utf8'));
      assert.equal(sentinel.reason, 'notify-failed');
      assert.match(sentinel.postError, /auth failed/);
      assert.equal(sentinel.failureLabel, '不完全レビュー通知');
    } finally {
      _setGhForTest(null);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('finalizeReview(incomplete): 投稿成功時は incomplete-review センチネルを書く', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-ok-'));
  try {
    const resultsPath = path.join(tmpDir, 'results.json');
    const results = {
      manifest_ref: { pr: 5, repo: 'o/r', headRefOid: 'abc' },
      coverage_ledger: {
        leaves: [
          { id: 'correctness/logic-invariants', trunk: 'Correctness', decision: 'adopted', rationale: null },
        ],
      },
      jobs: [
        { id: 'job-1', status: 'success', leaf_ids: ['correctness/logic-invariants'], findings: [] },
      ],
    };
    fs.writeFileSync(resultsPath, JSON.stringify(results), 'utf8');

    _setGhForTest(() => ({ status: 0, stdout: 'https://github.com/comment-url\n', stderr: '' }));
    try {
      const res = await finalizeReview(resultsPath, 'incomplete', null, tmpDir);
      assert.equal(res.ok, true);
      const sentinelPath = path.join(tmpDir, '.gh-maestro', 'records', 'pr', '5', 'review', 'manager.incomplete');
      const sentinel = JSON.parse(fs.readFileSync(sentinelPath, 'utf8'));
      assert.equal(sentinel.reason, 'incomplete-review');
    } finally {
      _setGhForTest(null);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ── finalizeReview(complete) with --integrated（RMフェーズ2の重複統合ドラフト） ──

function completeGateResults() {
  return {
    manifest_ref: { pr: 5, repo: 'o/r', headRefOid: 'abc' },
    coverage_ledger: {
      leaves: ALL_LEAF_IDS.map(id => ({
        id,
        trunk: Object.entries(TRUNK_TO_LEAVES).find(([, lvs]) => lvs.includes(id))[0],
        decision: 'adopted',
        rationale: null,
      })),
    },
    jobs: ALL_LEAF_IDS.map((id, i) => ({
      id: 'job-' + i,
      status: 'success',
      leaf_ids: [id],
      findings: [],
    })),
  };
}

test('finalizeReview(complete): workspaceにスキーマが無くても同梱スキーマで検証して出力する', async () => {
  const tmpDir = tempDirScope.mkdtemp('fr-no-schema-');
  try {
    const resultsPath = path.join(tmpDir, 'results.json');
    const outputPath = path.join(tmpDir, 'manager.json');
    fs.writeFileSync(resultsPath, JSON.stringify(completeGateResults()), 'utf8');

    assert.equal(fs.existsSync(path.join(tmpDir, 'scripts', 'review-findings-schema.json')), false);
    const res = await finalizeReview(resultsPath, 'complete', outputPath, tmpDir);

    assert.equal(res.ok, true);
    assert.equal(res.summary.totalFindings, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(outputPath, 'utf8')).findings, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('finalizeReview(complete, --integrated): 統合ドラフトのfindingsを出力に書き出す', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-int-'));
  try {
    const resultsPath = path.join(tmpDir, 'results.json');
    fs.writeFileSync(resultsPath, '\uFEFF' + JSON.stringify(completeGateResults()), 'utf8');

    // RMフェーズ2が重複を畳んだ統合ドラフト
    const draftPath = path.join(tmpDir, 'draft.json');
    const integratedFindings = [
      {
        aspect: 'Correctness', path: 'src/foo.ts', line_anchor: 'await save(u)',
        summary: '永続化が成功を返す前に失われる', severity: 'MAJOR', severity_rationale: 'r',
        body: 'b', verified_references: ['src/foo.ts'],
      },
    ];
    fs.writeFileSync(draftPath, '\uFEFF' + JSON.stringify({ findings: integratedFindings }), 'utf8');

    const outputPath = path.join(tmpDir, 'manager.json');
    const res = await finalizeReview(resultsPath, 'complete', outputPath, tmpDir, draftPath);
    assert.equal(res.ok, true);
    assert.equal(res.summary.totalFindings, 1);
    const out = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    assert.equal(out.pr, 5);
    assert.equal(out.repo, 'o/r');
    assert.equal(out.headRefOid, 'abc');
    // 統合ドラフトのfindingsがそのまま使われる
    assert.equal(out.findings.length, 1);
    assert.equal(out.findings[0].summary, '永続化が成功を返す前に失われる');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('finalizeReview(complete, --integrated): ドラフトがfindings配列を持たなければエラーで書き出さない', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-int-bad-'));
  try {
    const resultsPath = path.join(tmpDir, 'results.json');
    fs.writeFileSync(resultsPath, JSON.stringify(completeGateResults()), 'utf8');

    const draftPath = path.join(tmpDir, 'draft.json');
    fs.writeFileSync(draftPath, JSON.stringify({ nope: true }), 'utf8'); // findings配列なし

    const outputPath = path.join(tmpDir, 'manager.json');
    const res = await finalizeReview(resultsPath, 'complete', outputPath, tmpDir, draftPath);
    assert.equal(res.ok, false);
    assert.match(res.summary.error, /findings array/);
    assert.ok(!fs.existsSync(outputPath), '不正ドラフトでは出力を書かない');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('finalizeReview(complete, --integrated): ドラフトがJSONパース不能ならエラーで書き出さない', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-int-parse-'));
  try {
    const resultsPath = path.join(tmpDir, 'results.json');
    fs.writeFileSync(resultsPath, JSON.stringify(completeGateResults()), 'utf8');

    const draftPath = path.join(tmpDir, 'draft.json');
    fs.writeFileSync(draftPath, 'not json{{{', 'utf8');

    const outputPath = path.join(tmpDir, 'manager.json');
    const res = await finalizeReview(resultsPath, 'complete', outputPath, tmpDir, draftPath);
    assert.equal(res.ok, false);
    assert.match(res.summary.error, /draft JSON parse failed/);
    assert.ok(!fs.existsSync(outputPath));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('finalizeReview: resultsの読み取り失敗は後段へ進まず明示する', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-results-read-'));
  try {
    const outputPath = path.join(tmpDir, 'manager.json');
    const res = await finalizeReview(path.join(tmpDir, 'missing-results.json'), 'complete', outputPath, tmpDir);
    assert.equal(res.ok, false);
    assert.match(res.summary.error, /results read failed/);
    assert.ok(!fs.existsSync(outputPath), 'resultsが読めなければ出力を書かない');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('aggregateFindings accepts Test Quality aspect findings and validates schema', () => {
  const schemaPath = path.join(__dirname, '../scripts/review-findings-schema.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));

  const results = {
    manifest_ref: { pr: 10, repo: 'o/r', headRefOid: 'def' },
    jobs: [
      {
        id: 'job-tq',
        status: 'success',
        leaf_ids: ['test-quality/test-quality'],
        findings: [
          {
            aspect: 'Test Quality',
            path: 'tests/sample.test.js',
            line_anchor: 'assert.ok(true)',
            summary: '異常系の拒否分岐をテストしておらず偽りの緑になっている',
            severity: 'MAJOR',
            severity_rationale: 'フェイルクローズが破られた際に検出できないため',
            body: '## 観測した事実\n\n正常系のみテストされている。\n\n## 放置すると何が起きるか\n\n異常時に安全に停止しない。',
            verified_references: ['tests/sample.test.js'],
          },
        ],
      },
    ],
  };
  const payload = aggregateFindings(results);
  assert.equal(payload.pr, 10);
  assert.equal(payload.findings.length, 1);
  assert.equal(payload.findings[0].aspect, 'Test Quality');

  const schemaErrors = _validateAgainstSchema(payload, schema);
  assert.deepEqual(schemaErrors, [], 'payload should pass schema validation');
});

function loadFinalizeReviewWithSpawn(fakeSpawnSync) {
  const cpPath = require.resolve('../scripts/shared/child-process');
  const gcPath = require.resolve('../scripts/shared/gh-comments');
  const frPath = require.resolve('../scripts/finalize-review');
  const savedCp = require.cache[cpPath];
  const savedGc = require.cache[gcPath];
  const savedFr = require.cache[frPath];
  require.cache[cpPath] = { id: cpPath, filename: cpPath, loaded: true, exports: { spawnSync: fakeSpawnSync } };
  delete require.cache[gcPath];
  delete require.cache[frPath];
  try {
    return require(frPath);
  } finally {
    if (savedCp) require.cache[cpPath] = savedCp; else delete require.cache[cpPath];
    if (savedGc) require.cache[gcPath] = savedGc; else delete require.cache[gcPath];
    if (savedFr) require.cache[frPath] = savedFr; else delete require.cache[frPath];
  }
}

test('finalizeReview(incomplete): 注入した child-process モック境界で 32KB超の日本語コメントの argv/stdin 組み立てを検証する', async () => {
  await withTempDir('fr-large-', async (tmpDir) => {
    const savedTestCtx = process.env.NODE_TEST_CONTEXT;
    try {
      const findings = Array.from({ length: 120 }, (_, i) => ({
        aspect: 'Correctness',
        path: `src/file-${i}.js`,
        line_anchor: `anchor_${i}()`,
        summary: `日本語の指摘要約-${i}: 境界条件の検証が不足している`,
        severity: 'MAJOR',
        severity_rationale: `理由-${i}: 異常系でフォールバックせずクラッシュするため`,
        body: `詳細説明-${i}: `.repeat(8) + '日本語テキスト',
        verified_references: [`src/file-${i}.js`],
      }));
      const results = {
        manifest_ref: { pr: 5, repo: 'o/r', headRefOid: 'abc' },
        coverage_ledger: {
          leaves: [
            { id: 'correctness/logic-invariants', trunk: 'Correctness', decision: 'adopted', rationale: null },
            { id: 'correctness/api-contract', trunk: 'Correctness', decision: 'adopted', rationale: null },
          ],
        },
        jobs: [
          { id: 'job-1', status: 'success', leaf_ids: ['correctness/logic-invariants'], findings },
          { id: 'job-2', status: 'failed', leaf_ids: ['correctness/api-contract'], error: 'timeout', findings: [] },
        ],
      };
      const resultsPath = path.join(tmpDir, 'results.json');
      fs.writeFileSync(resultsPath, JSON.stringify(results), 'utf8');

      const calls = [];
      const fresh = loadFinalizeReviewWithSpawn((cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return { status: 0, stdout: 'https://github.com/o/r/pull/5#issuecomment-774\n', stderr: '' };
      });

      delete process.env.NODE_TEST_CONTEXT;
      const res = await fresh.finalizeReview(resultsPath, 'incomplete', null, tmpDir);
      assert.equal(res.ok, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].cmd, 'gh');
      assert.deepEqual(calls[0].args, ['pr', 'comment', '5', '--repo', 'o/r', '--body-file', '-']);
      assert.ok(calls[0].args.join(' ').length < 256, 'argv に長文コメントを含めない');
      assert.equal(calls[0].opts.encoding, 'utf8');
      assert.ok(Buffer.byteLength(calls[0].opts.input, 'utf8') > 32768, '32KB超の日本語コメントが stdin に渡る');
      assert.ok(calls[0].opts.input.includes('日本語の指摘要約-119'));
    } finally {
      if (savedTestCtx !== undefined) process.env.NODE_TEST_CONTEXT = savedTestCtx;
    }
  });
});

test('finalizeReview(incomplete): stderr が空で spawn error だけがある場合も error.message を commentError とセンチネルへ残す', async () => {
  await withTempDir('fr-err-', async (tmpDir) => {
    const resultsPath = path.join(tmpDir, 'results.json');
    fs.writeFileSync(resultsPath, JSON.stringify({
      manifest_ref: { pr: 6, repo: 'o/r', headRefOid: 'abc' },
      coverage_ledger: {
        leaves: [{ id: 'correctness/api-contract', trunk: 'Correctness', decision: 'adopted', rationale: null }],
      },
      jobs: [{ id: 'job-1', status: 'failed', leaf_ids: ['correctness/api-contract'], error: 'timeout', findings: [] }],
    }), 'utf8');

    _setGhForTest(() => ({ status: null, stdout: '', stderr: '', error: new Error('spawnSync gh EPIPE') }));
    try {
      const res = await finalizeReview(resultsPath, 'incomplete', null, tmpDir);
      assert.equal(res.ok, false);
      assert.match(res.summary.error, /spawnSync gh EPIPE/);
      const sentinel = JSON.parse(fs.readFileSync(res.summary.sentinelPath, 'utf8'));
      assert.equal(sentinel.postError, 'spawnSync gh EPIPE');
    } finally {
      _setGhForTest(null);
    }
  });
});
