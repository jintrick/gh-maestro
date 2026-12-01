'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  beginReviewManagerGeneration,
  recordReviewManagerResult,
  readReviewManagerGeneration,
  inspectReviewManagerResult,
} = require('../scripts/shared/review-manager-generation');
const { reviewArtifactPath } = require('../scripts/shared/review-manager-paths');

function withTempDir(fn) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-maestro-rm-generation-'));
  try {
    return fn(workspace);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('新しいReview Manager世代は旧成果物の状態をrunningに置き換え、結果記録を更新する', () => {
  withTempDir((workspace) => {
    const previous = { version: 1, startTime: '2026-08-01T10:00:00.000Z', state: 'complete' };
    const currentStart = '2026-08-02T10:00:00.000Z';
    const file = reviewArtifactPath(workspace, '42', '.generation.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(previous), 'utf8');

    assert.deepEqual(beginReviewManagerGeneration(workspace, '42', currentStart), {
      version: 1, startTime: currentStart, state: 'running',
    });
    assert.deepEqual(recordReviewManagerResult(workspace, '42', currentStart, 'complete'), {
      version: 1, startTime: currentStart, state: 'complete',
    });
    assert.deepEqual(readReviewManagerGeneration(workspace, '42'), {
      version: 1, startTime: currentStart, state: 'complete',
    });
  });
});

test('破損したReview Manager世代記録は新規起動で上書きせずエラーにする', () => {
  withTempDir((workspace) => {
    const file = reviewArtifactPath(workspace, '42', '.generation.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{broken generation', 'utf8');

    assert.throws(() => beginReviewManagerGeneration(workspace, '42', '2026-08-02T10:00:00.000Z'), /世代記録を解析できません/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken generation');
  });
});

test('Review Manager結果は別世代のgeneration記録へ書き込めない', () => {
  withTempDir((workspace) => {
    beginReviewManagerGeneration(workspace, '42', '2026-08-02T10:00:00.000Z');

    assert.throws(
      () => recordReviewManagerResult(workspace, '42', '2026-08-03T10:00:00.000Z', 'complete'),
      /現在のmanager\.runningと一致しません/,
    );
    assert.deepEqual(readReviewManagerGeneration(workspace, '42'), {
      version: 1, startTime: '2026-08-02T10:00:00.000Z', state: 'running',
    });
  });
});

test('共有結果確認は同世代のincompleteとcomplete成果物だけを確定扱いする', () => {
  withTempDir((workspace) => {
    const currentStart = '2026-08-02T10:00:00.000Z';
    beginReviewManagerGeneration(workspace, '42', currentStart);
    assert.deepEqual(inspectReviewManagerResult(workspace, '42', currentStart), {
      status: 'unconfirmed', state: 'running',
    });
    assert.equal(inspectReviewManagerResult(workspace, '42', '2026-08-01T10:00:00.000Z').status, 'unconfirmed');

    recordReviewManagerResult(workspace, '42', currentStart, 'incomplete');
    assert.deepEqual(inspectReviewManagerResult(workspace, '42', currentStart), {
      status: 'confirmed', state: 'incomplete',
    });

    beginReviewManagerGeneration(workspace, '43', currentStart);
    recordReviewManagerResult(workspace, '43', currentStart, 'complete');
    assert.equal(inspectReviewManagerResult(workspace, '43', currentStart).status, 'complete-without-artifact');
    fs.writeFileSync(reviewArtifactPath(workspace, '43', '.json'), '{}', 'utf8');
    assert.deepEqual(inspectReviewManagerResult(workspace, '43', currentStart), {
      status: 'confirmed', state: 'complete',
    });
  });
});

test('failed世代は未確認のまま残り、次の起動で新世代になり確定済み結果をfailedで上書きしない', () => {
  withTempDir((workspace) => {
    const firstStart = '2026-08-02T10:00:00.000Z';
    const nextStart = '2026-08-03T10:00:00.000Z';
    beginReviewManagerGeneration(workspace, '42', firstStart);
    assert.deepEqual(recordReviewManagerResult(workspace, '42', firstStart, 'failed'), {
      version: 1, startTime: firstStart, state: 'failed',
    });
    assert.deepEqual(inspectReviewManagerResult(workspace, '42', firstStart), {
      status: 'unconfirmed', state: 'failed',
    });

    beginReviewManagerGeneration(workspace, '42', nextStart);
    recordReviewManagerResult(workspace, '42', nextStart, 'complete');
    assert.deepEqual(recordReviewManagerResult(workspace, '42', nextStart, 'failed'), {
      version: 1, startTime: nextStart, state: 'complete',
    });
    assert.equal(readReviewManagerGeneration(workspace, '42').state, 'complete');
  });
});

test('manifest検査で失敗した世代は検査エラーを保持し、次の世代の確認結果には影響しない', () => {
  withTempDir((workspace) => {
    const startTime = '2026-08-02T10:00:00.000Z';
    const validationError = 'unknown leaf id: "unregistered/leaf"';
    beginReviewManagerGeneration(workspace, '42', startTime);

    assert.deepEqual(
      recordReviewManagerResult(workspace, '42', startTime, 'failed', validationError),
      { version: 1, startTime, state: 'failed', manifestValidationError: validationError },
    );
    assert.deepEqual(readReviewManagerGeneration(workspace, '42'), {
      version: 1, startTime, state: 'failed', manifestValidationError: validationError,
    });
    assert.deepEqual(inspectReviewManagerResult(workspace, '42', startTime), {
      status: 'unconfirmed', state: 'failed',
    });

    const nextStart = '2026-08-03T10:00:00.000Z';
    assert.deepEqual(beginReviewManagerGeneration(workspace, '42', nextStart), {
      version: 1, startTime: nextStart, state: 'running',
    });
    assert.deepEqual(readReviewManagerGeneration(workspace, '42'), {
      version: 1, startTime: nextStart, state: 'running',
    });
  });
});

test('manifest検査エラーはfailed状態の非空文字列だけを世代記録として受理する', () => {
  withTempDir((workspace) => {
    const file = reviewArtifactPath(workspace, '42', '.generation.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      startTime: '2026-08-02T10:00:00.000Z',
      state: 'running',
      manifestValidationError: 'unknown leaf id',
    }), 'utf8');

    assert.throws(() => readReviewManagerGeneration(workspace, '42'), /manifest検査エラーが不正です/);

    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      startTime: '2026-08-02T10:00:00.000Z',
      state: 'failed',
      manifestValidationError: '',
    }), 'utf8');
    assert.throws(() => readReviewManagerGeneration(workspace, '42'), /manifest検査エラーが不正です/);
  });
});
