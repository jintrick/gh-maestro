'use strict';
// issue-view.js — gh issue view応答の共有パーサーとIssue本文取得

const { spawnSync } = require('./child-process');

const GH_TIMEOUT_MS = 30000;

function parseIssueViewResponse(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout || '');
  } catch (error) {
    return { ok: false, error: `Issue情報のJSONパースに失敗しました: ${error.message}` };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Issue情報のJSON形式が不正です' };
  }
  if (typeof parsed.body !== 'string') {
    return { ok: false, error: 'Issue情報のbodyフィールドが文字列ではありません' };
  }
  return { ok: true, body: parsed.body };
}

function ghIssueViewBody(issue, repo, opts = {}) {
  const spawnSyncFn = opts.spawnSyncFn || spawnSync;
  const spawnOptions = { ...opts };
  delete spawnOptions.spawnSyncFn;
  return spawnSyncFn('gh', ['issue', 'view', String(issue), '--repo', repo, '--json', 'body'], {
    encoding: 'utf8',
    timeout: GH_TIMEOUT_MS,
    ...spawnOptions,
  });
}

function readIssueBody(issue, repo, deps = {}) {
  const issueNumber = String(issue === undefined || issue === null ? '' : issue).trim();
  if (!/^\d+$/.test(issueNumber) || Number(issueNumber) <= 0) {
    return { ok: false, error: `Issue番号が不正です: ${issue}` };
  }
  const targetRepo = typeof repo === 'string' ? repo.trim() : '';
  if (!targetRepo) return { ok: false, error: 'リポジトリ名が空です' };

  const ghIssueViewFn = deps.ghIssueViewFn || ghIssueViewBody;
  let result;
  try {
    result = ghIssueViewFn(issueNumber, targetRepo);
  } catch (error) {
    return {
      ok: false,
      error: `Issue #${issueNumber} の本文取得に失敗しました: ${error && error.message ? error.message : String(error)}`,
    };
  }
  if (!result || result.error || result.status !== 0) {
    const detail = (result && result.error && result.error.message)
      || (result && result.stderr)
      || '(no stderr)';
    return { ok: false, error: `Issue #${issueNumber} の本文取得に失敗しました: ${detail}` };
  }
  return parseIssueViewResponse(result.stdout);
}

module.exports = {
  GH_TIMEOUT_MS,
  parseIssueViewResponse,
  ghIssueViewBody,
  readIssueBody,
};
