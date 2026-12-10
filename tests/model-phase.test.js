'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { readModelPhase, writeModelPhase, modelPhasePath } = require('../scripts/shared/model-phase');
const { clearContract, writeContract } = require('../scripts/shared/response-contract');
const { withTempDir } = require('../scripts/shared/temp-directory');

const WORKER = 'issue-725-senior-coder-plan-model';

function withWorkspace(fn) {
  return withTempDir('ghm-model-phase-', workspace => {
    fs.mkdirSync(path.join(workspace, '.gh-maestro'), { recursive: true });
    return fn(workspace);
  });
}

// 旧形式（Issue #835 以前）の実装承認記録。新しいコードは書かないので、テストで直接置く。
function legacyApprovalPath(workspace) {
  return path.join(workspace, '.gh-maestro', 'records', 'issue', '725', 'workers', WORKER, 'implementation-approved.json');
}

function writeLegacyApproval(workspace, value = {
  schemaVersion: 1, issue: 725, workerName: WORKER, approvedAt: '2026-10-21T03:04:05.000Z',
}) {
  const filePath = legacyApprovalPath(workspace);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

test('記録した状態がそのまま読め、応答契約の消費では変わらない', () => {
  withWorkspace(workspace => {
    writeModelPhase(workspace, WORKER, 'planning');
    assert.equal(readModelPhase(workspace, WORKER), 'planning');

    writeModelPhase(workspace, WORKER, 'implementation');
    writeContract(workspace, WORKER, { type: 'artifact-or-message', artifact: 'pr', issue: 725 });
    clearContract(workspace, WORKER);
    assert.equal(readModelPhase(workspace, WORKER), 'implementation');
  });
});

test('新しい記録があれば、旧形式の記録や workers.json の modelPhase を読まない', () => {
  withWorkspace(workspace => {
    writeLegacyApproval(workspace);
    writeModelPhase(workspace, WORKER, 'planning');
    assert.equal(readModelPhase(workspace, WORKER, { legacyWorkersModelPhase: 'planning' }), 'planning');

    writeModelPhase(workspace, WORKER, 'implementation');
    fs.rmSync(legacyApprovalPath(workspace));
    assert.equal(readModelPhase(workspace, WORKER, { legacyWorkersModelPhase: 'planning' }), 'implementation');
  });
});

test('新しい記録が無い旧形式のワーカーを読み替える', () => {
  withWorkspace(workspace => {
    // #725 以前のワーカー（modelPhase も承認記録も無い）は extraArgs のまま
    assert.equal(readModelPhase(workspace, WORKER), 'implementation');
    assert.equal(readModelPhase(workspace, WORKER, { legacyWorkersModelPhase: null }), 'implementation');
    // 承認前の旧ワーカー
    assert.equal(readModelPhase(workspace, WORKER, { legacyWorkersModelPhase: 'planning' }), 'planning');
    // 承認済みの旧ワーカー
    writeLegacyApproval(workspace);
    assert.equal(readModelPhase(workspace, WORKER, { legacyWorkersModelPhase: 'planning' }), 'implementation');
  });
});

test('新しい記録の JSON 構文エラーは不在扱いにせず例外にする', () => {
  withWorkspace(workspace => {
    const filePath = modelPhasePath(workspace, WORKER);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{ broken', 'utf8');
    assert.throws(
      () => readModelPhase(workspace, WORKER, { legacyWorkersModelPhase: 'planning' }),
      error => error.message.includes(filePath),
    );
  });
});

test('新しい記録の phase が2値以外なら例外にする', () => {
  withWorkspace(workspace => {
    const filePath = modelPhasePath(workspace, WORKER);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({
      schemaVersion: 1, issue: 725, workerName: WORKER, phase: 'review', updatedAt: '2026-12-10T00:00:00.000Z',
    }), 'utf8');
    assert.throws(() => readModelPhase(workspace, WORKER), error => error.message.includes(filePath));
  });
});

test('新しい記録が読めない（ENOENT 以外）なら例外にする', () => {
  withWorkspace(workspace => {
    const filePath = modelPhasePath(workspace, WORKER);
    fs.mkdirSync(filePath, { recursive: true });
    assert.throws(
      () => readModelPhase(workspace, WORKER),
      error => error.message.includes(filePath),
    );
  });
});

// ファイルが在れば中身が JSON の null でも不在ではない。不在と取り違えると旧形式の読み替えへ進む。
test('新しい記録の中身が JSON の null なら、不在扱いにせず例外にする', () => {
  withWorkspace(workspace => {
    const filePath = modelPhasePath(workspace, WORKER);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'null', 'utf8');
    assert.throws(
      () => readModelPhase(workspace, WORKER, { legacyWorkersModelPhase: 'planning' }),
      error => error.message.includes(filePath),
    );
  });
});

test('新しい記録が無く旧承認記録の中身が JSON の null なら、承認前扱いにせず例外にする', () => {
  withWorkspace(workspace => {
    writeLegacyApproval(workspace, 'null');
    assert.throws(
      () => readModelPhase(workspace, WORKER, { legacyWorkersModelPhase: 'planning' }),
      error => error.message.includes(legacyApprovalPath(workspace)),
    );
  });
});

test('新しい記録が無く旧承認記録が壊れていれば例外にする', () => {
  withWorkspace(workspace => {
    writeLegacyApproval(workspace, '{ broken');
    assert.throws(
      () => readModelPhase(workspace, WORKER, { legacyWorkersModelPhase: 'planning' }),
      error => error.message.includes(legacyApprovalPath(workspace)),
    );
  });
});

test('不正な phase は書き込まない', () => {
  withWorkspace(workspace => {
    assert.throws(() => writeModelPhase(workspace, WORKER, 'review'));
    assert.equal(fs.existsSync(modelPhasePath(workspace, WORKER)), false);
  });
});
