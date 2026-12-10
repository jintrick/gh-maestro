'use strict';

// check-review-manifest.js — Review Manager が終了前に manifest 下書きを検査する CLI（Issue #825）。
// main() を同じプロセスで呼び、終了コード・エラー文・MANIFEST の有無を確かめる。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { main, USAGE } = require('../scripts/check-review-manifest');

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const BLOB = 'c'.repeat(40);

// 9葉はレビュー観点の配置規約どおりリテラルで書く（本番の定義から導出しない）。
const LEDGER = [
  ['correctness/acceptance-criteria', 'Correctness'],
  ['correctness/logic-invariants', 'Correctness'],
  ['correctness/api-contract', 'Correctness'],
  ['correctness/concurrency', 'Correctness'],
  ['resilience-security/failure-recovery', 'Resilience & Security'],
  ['resilience-security/hostile-input', 'Resilience & Security'],
  ['maintainability/structure-naming', 'Maintainability'],
  ['maintainability/design-quality', 'Maintainability'],
  ['test-quality/test-quality', 'Test Quality'],
];

function validDraft(overrides = {}) {
  return {
    pr: 42,
    repo: 'owner/repo',
    headRefOid: HEAD,
    changedFiles: ['a.txt'],
    coverage_ledger: {
      leaves: LEDGER.map(([id, trunk]) => ({ id, trunk, decision: 'adopted', rationale: null })),
    },
    jobs: [
      { id: 'job-1', aspect: 'Correctness', leaf_ids: LEDGER.slice(0, 4).map(([id]) => id) },
      { id: 'job-2', aspect: 'Resilience & Security', leaf_ids: LEDGER.slice(4, 6).map(([id]) => id) },
      { id: 'job-3', aspect: 'Maintainability', leaf_ids: LEDGER.slice(6, 8).map(([id]) => id) },
      { id: 'job-4', aspect: 'Test Quality', leaf_ids: ['test-quality/test-quality'] },
    ],
    parallelism: 'parallel',
    ...overrides,
  };
}

function setup({ draft, context = {}, reviewInstructions } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-maestro-check-manifest-'));
  const draftPath = path.join(dir, 'manifest.draft.json');
  const manifestPath = path.join(dir, 'manifest.json');
  const contextPath = path.join(dir, 'manifest-check-context.json');
  if (draft !== undefined) {
    fs.writeFileSync(draftPath, typeof draft === 'string' ? draft : JSON.stringify(draft), 'utf8');
  }
  const ctx = {
    version: 1,
    pr: '42',
    repo: 'owner/repo',
    headRefOid: HEAD,
    startedAt: '2026-12-10T00:00:00.000Z',
    draftPath,
    manifestPath,
    reviewInstructions: reviewInstructions || { baseRefOid: BASE, status: 'absent' },
    reviewInstructionsContent: '',
    issueBodyEvidence: { status: 'available', body: 'issue body' },
    ...context,
  };
  fs.writeFileSync(contextPath, typeof context === 'string' ? context : JSON.stringify(ctx), 'utf8');
  return { dir, draftPath, manifestPath, contextPath };
}

test('check-review-manifest: 正しい下書きは終了コード0で、下書きの内容がそのまま MANIFEST に置かれる', () => {
  const draft = validDraft();
  const fx = setup({ draft });
  try {
    const result = main(['--context', fx.contextPath]);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, `OK: ${fx.manifestPath}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(fx.manifestPath, 'utf8')), draft);
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

test('check-review-manifest: ジョブに未知の葉IDがある下書きは終了コード1でエラー文を返し、MANIFEST を書かない', () => {
  const draft = validDraft();
  draft.jobs[0].leaf_ids = [...draft.jobs[0].leaf_ids, 'correctness/made-up-leaf'];
  const fx = setup({ draft });
  try {
    const result = main(['--context', fx.contextPath]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /job job-1: unknown leaf id: "correctness\/made-up-leaf"/);
    assert.equal(fs.existsSync(fx.manifestPath), false);
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

test('check-review-manifest: HEAD が対象PRと一致しない下書きは、どの値が食い違ったかを示して終了コード1', () => {
  const fx = setup({ draft: validDraft({ headRefOid: 'd'.repeat(40) }) });
  try {
    const result = main(['--context', fx.contextPath]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, new RegExp(`headRefOid "${'d'.repeat(40)}" does not match ${HEAD}`));
    assert.equal(fs.existsSync(fx.manifestPath), false);
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

test('check-review-manifest: 入力記録を付加した後の検査（REVIEW.md の行範囲）でも不合格なら終了コード1', () => {
  const draft = validDraft();
  draft.jobs[0].reviewInstructionRanges = [{ startLine: 1, endLine: 5 }];
  const fx = setup({
    draft,
    reviewInstructions: { baseRefOid: BASE, status: 'present', blobOid: BLOB },
    context: { reviewInstructionsContent: 'line1\nline2' },
  });
  try {
    const result = main(['--context', fx.contextPath]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /reviewInstructionRanges line 1-5 exceeds REVIEW\.md line count 2/);
    assert.equal(fs.existsSync(fx.manifestPath), false);
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

test('check-review-manifest: 下書きのJSONが壊れていれば終了コード1（直せる誤り）', () => {
  const fx = setup({ draft: '{"pr": 42,' });
  try {
    const result = main(['--context', fx.contextPath]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /manifest下書きを読めません/);
    assert.equal(fs.existsSync(fx.manifestPath), false);
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

test('check-review-manifest: 入力記録が壊れているときは終了コード2で、下書きは正しくても MANIFEST を書かない', () => {
  const fx = setup({ draft: validDraft(), context: '{broken' });
  try {
    const result = main(['--context', fx.contextPath]);
    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /下書きの修正では解決しません/);
    assert.equal(fs.existsSync(fx.manifestPath), false);
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

test('check-review-manifest: 入力記録に必須の値が欠けているときは終了コード2', () => {
  const fx = setup({ draft: validDraft(), context: { headRefOid: undefined } });
  try {
    const result = main(['--context', fx.contextPath]);
    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /headRefOid が文字列ではありません/);
    assert.equal(fs.existsSync(fx.manifestPath), false);
  } finally { fs.rmSync(fx.dir, { recursive: true, force: true }); }
});

test('check-review-manifest: --help は終了コード0でUsageを返し、位置引数と --context 欠落は拒否する', () => {
  assert.deepEqual(main(['--help']), { exitCode: 0, stdout: USAGE });
  assert.equal(main(['--context', 'x.json', 'extra']).exitCode, 2);
  assert.equal(main([]).exitCode, 2);
});
