'use strict';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { CONTRACT_TYPES, writeContract, readContract, clearContract, contractDir, contractPath } = require('../scripts/shared/response-contract');

function parseErrorOf(text) {
  try { JSON.parse(text); } catch (error) { return error.message; }
  throw new Error('構文エラーになる入力を指定する');
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-maestro-response-contract-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

describe('response-contract', () => {
  describe('writeContract / readContract', () => {
    test('書き込んだ契約を読み込める', () => {
      withTempDir((dir) => {
        const contract = { type: CONTRACT_TYPES.ARTIFACT_OR_MESSAGE, artifact: 'pr', issue: 194 };
        writeContract(dir, 'issue-194-senior-coder-test', contract);
        const read = readContract(dir, 'issue-194-senior-coder-test');
        assert.deepEqual(read, contract);
      });
    });

    test('存在しない契約は null を返す', () => {
      withTempDir((dir) => {
        assert.equal(readContract(dir, 'issue-1-nonexistent-worker'), null);
      });
    });

    test('contractDirの配下にファイルが作成される', () => {
      withTempDir((dir) => {
        writeContract(dir, 'issue-1-worker-x', { type: CONTRACT_TYPES.MESSAGE_REQUIRED });
        const expectedDir = contractDir(dir);
        const expectedPath = contractPath(dir, 'issue-1-worker-x');
        assert.ok(fs.existsSync(expectedDir));
        assert.ok(fs.existsSync(expectedPath));
      });
    });

    const brokenContracts = {
      'JSON構文エラー': { content: '{broken', reason: parseErrorOf('{broken') },
      '配列': { content: '[1,2,3]', reason: 'オブジェクト' },
      'type の欠落': { content: '{"since":null}', reason: 'type' },
      'type が数値': { content: '{"type":123}', reason: '123' },
      '未知の type': { content: '{"type":"unknown-type"}', reason: 'unknown-type' },
      'artifact の欠落': { content: '{"type":"artifact-or-message","issue":1}', reason: 'artifact' },
      '未知の artifact': { content: '{"type":"artifact-or-message","artifact":"branch"}', reason: 'branch' },
    };
    for (const [kind, { content, reason }] of Object.entries(brokenContracts)) {
      test(`${kind}の契約は、パスと理由を含む例外にして内容を変えない`, () => {
        withTempDir((dir) => {
          const cp = contractPath(dir, 'issue-1-broken-contract');
          fs.mkdirSync(path.dirname(cp), { recursive: true });
          fs.writeFileSync(cp, content, 'utf8');
          assert.throws(() => readContract(dir, 'issue-1-broken-contract'),
            (error) => error.message.includes(cp) && error.message.includes(reason));
          assert.equal(fs.readFileSync(cp, 'utf8'), content);
        });
      });
    }

    // 過去の migrate-records.js の不具合で contract.json へ移された配送カーソルの、実在する2つの形。
    const misplacedCursors = {
      '基本の項目': { since: '2026-07-29T05:25:35Z', seenIds: [1], deliveredIds: [1], pendingDeliveries: {} },
      'ハング通知の項目あり': {
        since: '2026-07-29T05:25:35Z', seenIds: [], deliveredIds: [], pendingDeliveries: {},
        hangNotifiedPid: null, hangNotifiedAt: null,
      },
    };
    for (const [kind, value] of Object.entries(misplacedCursors)) {
      test(`配送カーソルの内容（${kind}）は契約なしとして扱い、ファイルを変えない`, () => {
        withTempDir((dir) => {
          const cp = contractPath(dir, 'issue-1-misplaced-cursor');
          fs.mkdirSync(path.dirname(cp), { recursive: true });
          fs.writeFileSync(cp, JSON.stringify(value), 'utf8');
          assert.equal(readContract(dir, 'issue-1-misplaced-cursor'), null);
          assert.equal(fs.readFileSync(cp, 'utf8'), JSON.stringify(value));
        });
      });
    }

    test('契約ファイルが読めない（ディレクトリになっている）ときは、null ではなく例外にする', () => {
      withTempDir((dir) => {
        const cp = contractPath(dir, 'issue-1-dir-contract');
        fs.mkdirSync(cp, { recursive: true });
        assert.throws(() => readContract(dir, 'issue-1-dir-contract'), (error) => error.message.includes(cp) && error.message.includes('EISDIR'));
      });
    });

    test('再書き込みで内容が更新される', () => {
      withTempDir((dir) => {
        writeContract(dir, 'issue-1-worker-y', { type: CONTRACT_TYPES.MESSAGE_REQUIRED });
        assert.equal(readContract(dir, 'issue-1-worker-y').type, CONTRACT_TYPES.MESSAGE_REQUIRED);
        writeContract(dir, 'issue-1-worker-y', { type: CONTRACT_TYPES.ARTIFACT_OR_MESSAGE, artifact: 'pr', issue: 42 });
        const updated = readContract(dir, 'issue-1-worker-y');
        assert.equal(updated.type, CONTRACT_TYPES.ARTIFACT_OR_MESSAGE);
        assert.equal(updated.issue, 42);
      });
    });
  });

  describe('clearContract', () => {
    test('契約を削除できる', () => {
      withTempDir((dir) => {
        writeContract(dir, 'issue-1-worker-z', { type: CONTRACT_TYPES.MESSAGE_REQUIRED });
        assert.notEqual(readContract(dir, 'issue-1-worker-z'), null);
        clearContract(dir, 'issue-1-worker-z');
        assert.equal(readContract(dir, 'issue-1-worker-z'), null);
      });
    });

    test('存在しない契約の削除はエラーにならない（冪等）', () => {
      withTempDir((dir) => {
        clearContract(dir, 'issue-1-nonexistent-worker');
        // エラーが投げられなければOK
      });
    });
  });

  describe('CONTRACT_TYPES', () => {
  });
});
