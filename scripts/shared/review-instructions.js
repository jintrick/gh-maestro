'use strict';

const { readFileEntryAtRef } = require('./git-ref');

/**
 * Check a saved REVIEW.md snapshot against its immutable base commit.
 * Callers decide how to report the structured mismatch to users.
 */
function verifyReviewInstructionsSnapshot(workspace, snapshot, readFileAtRef = readFileEntryAtRef) {
  if (!snapshot || typeof snapshot !== 'object'
      || !['present', 'absent'].includes(snapshot.status)
      || typeof snapshot.baseRefOid !== 'string') {
    return { ok: false, kind: 'invalid-snapshot' };
  }

  let file;
  try {
    file = readFileAtRef(workspace, snapshot.baseRefOid, 'REVIEW.md');
  } catch (error) {
    return { ok: false, kind: 'read-failed', fileStatus: 'unknown', detail: error.message };
  }

  if (snapshot.status === 'absent') {
    if (file.status === 'absent') return { ok: true, content: '' };
    if (file.status === 'unknown') {
      return { ok: false, kind: 'read-failed', fileStatus: file.status, detail: file.reason || '原因不明' };
    }
    return { ok: false, kind: 'presence-mismatch', expected: 'absent', actual: file.status };
  }

  if (file.status === 'absent') {
    return { ok: false, kind: 'presence-mismatch', expected: 'present', actual: 'absent' };
  }
  if (file.status !== 'present') {
    return { ok: false, kind: 'read-failed', fileStatus: file.status, detail: file.reason || '原因不明' };
  }
  if (file.objectId !== snapshot.blobOid) {
    return {
      ok: false,
      kind: 'blob-mismatch',
      expectedBlobOid: snapshot.blobOid,
      actualBlobOid: file.objectId,
    };
  }
  return { ok: true, content: file.content };
}

module.exports = { verifyReviewInstructionsSnapshot };
