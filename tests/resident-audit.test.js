'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const audit = require('../scripts/shared/resident-audit');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-maestro-audit-test-'));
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

test('recordResidentAuditEvent: 1イベント1ファイルをworkspace runtimeへ同期記録する', () => {
  withTempDir(workspace => {
    const file = audit.recordResidentAuditEvent({ workspace, type: 'lock-denied', role: 'worker-supervisor', detail: { ownerPid: 1 } });
    const event = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(event.schemaVersion, 1);
    assert.equal(event.type, 'lock-denied');
    assert.equal(event.role, 'worker-supervisor');
    assert.equal(event.detail.ownerPid, 1);
    assert.ok(event.createdAt);

    // workspace runtime 配下に置かれる（GH_MAESTRO_RUNTIME_DIR = テスト隔離領域）
    const storageLayout = require('../scripts/shared/storage-layout');
    assert.ok(file.startsWith(path.join(storageLayout.workspaceRuntimeDir(workspace), 'resident-audit')));

    // 同一プロセス内で連続記録してもファイル名が衝突しない
    const file2 = audit.recordResidentAuditEvent({ workspace, type: 'handoff-wait', role: 'msgpoll-orchestrator', detail: { ownerPid: 2 } });
    assert.notEqual(file, file2);
    assert.equal(fs.existsSync(file2), true);
  });
});

test('recordResidentNotification: 本文と送信元を監査イベントへ記録する', () => {
  withTempDir(workspace => {
    const file = audit.recordResidentNotification({
      workspace,
      source: 'worker-supervisor',
      issue: 42,
      body: '内部エラー\n詳細',
    });
    const event = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(event.type, 'notification');
    assert.equal(event.role, 'worker-supervisor');
    assert.deepEqual(event.detail, { issue: '42', body: '内部エラー\n詳細' });
  });
});

test('recordResidentNotification: 本文が空なら記録しない', () => {
  withTempDir(workspace => {
    assert.throws(
      () => audit.recordResidentNotification({ workspace, source: 'worker-supervisor', body: '' }),
      /通知本文が必要/
    );
    assert.deepEqual(audit.listUnprocessedResidentAuditEvents(workspace), []);
  });
});

test('recordResidentAuditEvent: 未知のイベント種別は fail closed で throw する', () => {
  withTempDir(workspace => {
    assert.throws(
      () => audit.recordResidentAuditEvent({ workspace, type: 'mystery', role: 'worker-supervisor' }),
      /未知のイベント種別/
    );
  });
});

test('recordResidentAuditEvent: workspace がホームディレクトリに解決される場合は throw する（fail closed）', () => {
  // assertValidWorkspace が home 衝突を検知して throw する
  assert.throws(
    () => audit.recordResidentAuditEvent({ workspace: os.homedir(), type: 'lock-denied', role: 'worker-supervisor' }),
    /assertValidWorkspace/
  );
});

test('listUnprocessedResidentAuditEvents: 生成順（ファイル名順）で一覧を返す', () => {
  withTempDir(workspace => {
    audit.recordResidentAuditEvent({ workspace, type: 'lock-denied', role: 'msgpoll-a', detail: {} });
    audit.recordResidentAuditEvent({ workspace, type: 'handoff-wait', role: 'msgpoll-b', detail: {} });
    const events = audit.listUnprocessedResidentAuditEvents(workspace);
    assert.equal(events.length, 2);
    assert.deepEqual(events.map(e => e.event.type), ['lock-denied', 'handoff-wait']);
  });
});

test('listUnprocessedResidentAuditEvents: ディレクトリが無ければ空を返す', () => {
  withTempDir(workspace => {
    assert.deepEqual(audit.listUnprocessedResidentAuditEvents(workspace), []);
  });
});

test('listUnprocessedResidentAuditEvents: 破損JSONは理由付きで返し、削除もしない', () => {
  withTempDir(workspace => {
    const dir = audit.auditDir(workspace);
    fs.mkdirSync(dir, { recursive: true });
    const corrupt = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corrupt, 'not json', 'utf8');
    audit.recordResidentAuditEvent({ workspace, type: 'lock-denied', role: 'msgpoll-c', detail: {} });
    const entries = audit.listUnprocessedResidentAuditEvents(workspace);
    assert.equal(entries.length, 2);
    const broken = entries.find((e) => e.file === corrupt);
    assert.ok(broken, '破損ファイルも一覧に含まれる');
    assert.equal(broken.event, null);
    assert.match(broken.error, /JSON構文エラー/);
    const good = entries.find((e) => e.file !== corrupt);
    assert.equal(good.event.role, 'msgpoll-c');
    assert.equal(good.error, null);
    assert.equal(fs.existsSync(corrupt), true, '破損ファイルは削除しない');
  });
});

test('listUnprocessedResidentAuditEvents: JSONオブジェクトでない内容は理由付きで返す', () => {
  withTempDir(workspace => {
    const dir = audit.auditDir(workspace);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'array.json'), '[1,2]', 'utf8');
    const entries = audit.listUnprocessedResidentAuditEvents(workspace);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].event, null);
    assert.match(entries[0].error, /オブジェクトではありません/);
  });
});

test('recordResidentAuditEvent: 記録後は完成した内容の1件だけが見え、途中の一時ファイルは残らない', () => {
  withTempDir(workspace => {
    const file = audit.recordResidentAuditEvent({ workspace, type: 'lock-denied', role: 'msgpoll-e', detail: { ownerPid: 7 } });
    const dir = audit.auditDir(workspace);
    assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
    const entries = audit.listUnprocessedResidentAuditEvents(workspace);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].error, null);
    assert.equal(entries[0].event.role, 'msgpoll-e');
    assert.equal(entries[0].event.detail.ownerPid, 7);
  });
});

test('removeResidentAuditEvent: 監査ディレクトリ配下のみ削除でき、既に無ければ何もしない', () => {
  withTempDir(workspace => {
    const file = audit.recordResidentAuditEvent({ workspace, type: 'lock-denied', role: 'msgpoll-d', detail: {} });
    audit.removeResidentAuditEvent(workspace, file);
    assert.equal(fs.existsSync(file), false);

    // 二重削除してもエラーにならない
    audit.removeResidentAuditEvent(workspace, file);

    // 監査ディレクトリ外のファイルは削除を拒否する（path traversal 防止）
    const outside = path.join(path.dirname(audit.auditDir(workspace)), 'other.json');
    fs.writeFileSync(outside, '{}', 'utf8');
    assert.throws(
      () => audit.removeResidentAuditEvent(workspace, outside),
      /監査ディレクトリ外/
    );
    assert.equal(fs.existsSync(outside), true);
  });
});
