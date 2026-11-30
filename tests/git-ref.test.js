'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileEntryAtRef } = require('../scripts/shared/git-ref');

const commitOid = 'a'.repeat(40);
const blobOid = 'b'.repeat(40);

function readWith(results) {
  const calls = [];
  const result = readFileEntryAtRef('/repo', commitOid, 'REVIEW.md', {
    spawnSyncFn: (command, args, options) => {
      calls.push({ command, args, options });
      return results.shift();
    },
  });
  return { result, calls };
}

test('readFileEntryAtRef returns the base blob OID and content for a regular file', () => {
  const { result, calls } = readWith([
    { status: 0, stdout: `100644 blob ${blobOid}\tREVIEW.md\0` },
    { status: 0, stdout: `${commitOid}\n` },
    { status: 0, stdout: 'Report API contract breaks.\n' },
  ]);

  assert.deepEqual(result, {
    status: 'present',
    content: 'Report API contract breaks.\n',
    objectId: blobOid,
  });
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.command === 'git'));
  assert.deepEqual(calls[0].args, ['ls-tree', '-z', '--end-of-options', commitOid, '--', 'REVIEW.md']);
});

test('readFileEntryAtRef treats only an empty successful tree lookup as absent', () => {
  const missing = readWith([{ status: 0, stdout: '' }]);
  assert.equal(missing.result.status, 'absent');

  const failedLookup = readWith([{ status: 1, stdout: '', stderr: 'object unavailable' }]);
  assert.equal(failedLookup.result.status, 'unknown');
  assert.match(failedLookup.result.reason, /git ls-tree/);
});

test('readFileEntryAtRef rejects symlinks and a read failure after a tree entry', () => {
  const symlink = readWith([
    { status: 0, stdout: `120000 blob ${blobOid}\tREVIEW.md\0` },
  ]);
  assert.equal(symlink.result.status, 'unknown');
  assert.match(symlink.result.reason, /通常ファイルではありません/);

  const readFailure = readWith([
    { status: 0, stdout: `100644 blob ${blobOid}\tREVIEW.md\0` },
    { status: 0, stdout: `${commitOid}\n` },
    { status: 1, stdout: '', stderr: 'fatal: path REVIEW.md does not exist in ...' },
  ]);
  assert.equal(readFailure.result.status, 'unknown');
  assert.match(readFailure.result.reason, /tree entryを確認した後/);
});
