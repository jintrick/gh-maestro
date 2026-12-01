'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  GH_TIMEOUT_MS,
  parseIssueViewResponse,
  ghIssueViewBody,
  readIssueBody,
} = require('../scripts/shared/issue-view');

test('ghIssueViewBody uses gh issue view with the shared timeout', () => {
  let call;
  ghIssueViewBody('823', 'owner/repo', {
    spawnSyncFn: (...args) => {
      call = args;
      return { status: 0, stdout: '{"body":"body"}' };
    },
  });

  assert.equal(call[0], 'gh');
  assert.deepEqual(call[1], ['issue', 'view', '823', '--repo', 'owner/repo', '--json', 'body']);
  assert.equal(call[2].encoding, 'utf8');
  assert.equal(call[2].timeout, GH_TIMEOUT_MS);
  assert.equal(GH_TIMEOUT_MS, 30000);
});

test('parseIssueViewResponse distinguishes JSON parsing errors from response shape errors', () => {
  const body = '  ### first\r\n\r\n- one\n### second\n  ';
  assert.deepEqual(parseIssueViewResponse(JSON.stringify({ body })), { ok: true, body });
  assert.deepEqual(parseIssueViewResponse(JSON.stringify({ body: '' })), { ok: true, body: '' });

  const invalidJson = parseIssueViewResponse('{broken');
  assert.equal(invalidJson.ok, false);
  assert.match(invalidJson.error, /JSONパース/);

  const invalidShape = parseIssueViewResponse(JSON.stringify({ body: null }));
  assert.equal(invalidShape.ok, false);
  assert.match(invalidShape.error, /bodyフィールド/);
});

test('readIssueBody returns distinct reasons for invalid arguments, gh failures, and malformed responses', () => {
  assert.match(readIssueBody(0, 'owner/repo').error, /Issue番号/);
  assert.match(readIssueBody(1, '').error, /リポジトリ名/);

  const spawnFailure = readIssueBody(823, 'owner/repo', {
    ghIssueViewFn: () => ({ status: null, error: { message: 'timed out' } }),
  });
  assert.equal(spawnFailure.ok, false);
  assert.match(spawnFailure.error, /timed out/);

  const nonzero = readIssueBody(823, 'owner/repo', {
    ghIssueViewFn: () => ({ status: 1, stderr: 'API unavailable' }),
  });
  assert.match(nonzero.error, /API unavailable/);

  const jsonFailure = readIssueBody(823, 'owner/repo', {
    ghIssueViewFn: () => ({ status: 0, stdout: '{broken' }),
  });
  assert.match(jsonFailure.error, /JSONパース/);

  const typeFailure = readIssueBody(823, 'owner/repo', {
    ghIssueViewFn: () => ({ status: 0, stdout: '{"body":42}' }),
  });
  assert.match(typeFailure.error, /bodyフィールド/);
});
