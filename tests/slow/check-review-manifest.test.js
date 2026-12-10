'use strict';

// check-review-manifest.js を子プロセスとして起動し、CLI 境界（引数解析から main への結線、
// 終了コード、標準エラー）を確かめる。検査の中身は tests/check-review-manifest.test.js が持つ。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'check-review-manifest.js');
const { USAGE } = require('../../scripts/check-review-manifest');

test('check-review-manifest CLI: --help は終了コード0、位置引数は終了コード2', () => {
  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.equal(help.stdout, `${USAGE}\n`);

  const extra = spawnSync(process.execPath, [SCRIPT, '--context', 'x.json', 'extra'], { encoding: 'utf8' });
  assert.equal(extra.status, 2);
  assert.ok(extra.stderr.includes('extra'), extra.stderr);
});

test('check-review-manifest CLI: 不正な下書きのエラー文を標準エラーへ出し、終了コード1で MANIFEST を書かない', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-maestro-check-manifest-cli-'));
  try {
    const draftPath = path.join(dir, 'manifest.draft.json');
    const manifestPath = path.join(dir, 'manifest.json');
    const contextPath = path.join(dir, 'context.json');
    fs.writeFileSync(draftPath, JSON.stringify({ pr: 7, repo: 'owner/repo', headRefOid: 'e'.repeat(40), jobs: [] }), 'utf8');
    fs.writeFileSync(contextPath, JSON.stringify({
      version: 1,
      pr: '7',
      repo: 'owner/repo',
      headRefOid: 'a'.repeat(40),
      startedAt: '2026-12-10T00:00:00.000Z',
      draftPath,
      manifestPath,
      reviewInstructions: { baseRefOid: 'b'.repeat(40), status: 'absent' },
      reviewInstructionsContent: '',
      issueBodyEvidence: { status: 'available', body: 'body' },
    }), 'utf8');

    const result = spawnSync(process.execPath, [SCRIPT, '--context', contextPath], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes('e'.repeat(40)), result.stderr);
    assert.equal(fs.existsSync(manifestPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
