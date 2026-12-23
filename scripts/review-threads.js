#!/usr/bin/env node
'use strict';

// Review Manager のレビュースレッドを一覧し、返信・Resolve する。
// GraphQL の実行と成功判定は shared/graphql-client.js に集約する。

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('./shared/child-process');
const { graphqlExec, parseGraphqlJson, isGraphqlSuccess } = require('./shared/graphql-client');
const { parseFlags, resolveWorkspace } = require('./shared/workspace');
const { reviewArtifactPath } = require('./shared/review-manager-paths');
const { loadReviewFindings } = require('./read-review-findings');
const { reviewFindingMarker, parseReviewFindingMarker, parseReviewFindingAnchorMarker } = require('./shared/review-finding-marker');
const { atomicWriteJson } = require('./shared/atomic-write');
const { isTrustedCommentAuthor } = require('./shared/comment-author-trust');
const { buildPriorFindingsSchema } = require('./shared/prior-findings');
const { _validateAgainstSchema } = require('./shared/json-schema');
const { toWinPath } = require('./shared/win-path');
const { listComments, parseCommentsResponse } = require('./shared/gh-comments');

const USAGE = `review-threads.js — Review Manager のスレッドを照会・返信・Resolve する

Usage:
  node review-threads.js list --pr <N> --repo <owner/repo> [--workspace <path>]
  node review-threads.js status --pr <N> --repo <owner/repo>
  node review-threads.js reply --pr <N> --repo <owner/repo> --comment-id <N> --body-file <path>
  node review-threads.js resolve --thread-id <GraphQL-ID>
  node review-threads.js prior-findings --pr <N> --repo <owner/repo> --output <path>

Options:
  --pr <N>               対象 PR 番号（list/status/reply で必須）
  --repo <owner/repo>    GitHub リポジトリ（list/status/reply で必須）
  --workspace <path>     manager.json と現世代の指摘を照合する workspace（list で任意）
  --comment-id <N>       返信対象スレッドの先頭コメントID（reply で必須）
  --body-file <path>     返信本文の UTF-8 ファイル（reply で必須）
  --thread-id <ID>       Resolve 対象の GraphQL review thread ID（resolve で必須）
  --output <path>        前回の指摘ファイルの書き出し先（prior-findings で必須）
  --help, -h             このヘルプを表示する

list は Review Manager finding マーカー付きスレッドと返信先を JSON で出力する。
--workspace 付きの list は、PRで変更していないファイルへの指摘（PR全体へのコメントとして投稿されたもの）も
threadId: null、subjectType: "PR" の行として出す。これには reply / resolve を使えない。
status は PR 全体と Review Manager 指摘の未解決数を JSON で出力する。
返信・Resolve が失敗した場合は非0終了し、後続処理を成功扱いしない。

list --workspace は投稿できなかった指摘を rejectedReasons と共に出力し、未投稿なら subjectType は NOT_POSTED。

prior-findings は再レビュー（start-review-manager.js --prior-findings-file）に渡す前回の指摘ファイルを、
その PR のすべての回の Review Manager の指摘（レビュースレッドと PR 全体へのコメント）と、
それへの決定の返信から組み立てて --output へ書く。形式の正本は scripts/prior-findings-schema.json。
各指摘は url・comment（投稿本文）と、取れれば path・headRefOid（その指摘をレビューした HEAD）・
line_anchor・aspect（観点）・decision（決定の返信本文）・disposition を持つ。
決定として読むのは、リポジトリの OWNER / MEMBER / COLLABORATOR の返信だけ（authorAssociation で判定）。
disposition は最後の決定の返信から決める:
「修正コミット:」の返信、または「決定:」が修正依頼・計画の立て直しを含めば fixed、
保留を含めば deferred、無視を含めば ignored。読み取れなければ付けない。
標準出力に件数の要約 JSON（findings / fixed / ignored / deferred / undecided / withoutAnchor）を出す。
undecided は決定を読めなかった指摘、withoutAnchor は headRefOid・line_anchor・aspect のどれかが無く
スクリプトでは除けない指摘の数。
取得に失敗したら非0終了し、--output を書かない。`;

const QUERIES = {
  reviewThreads: 'query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){nodes{id isResolved subjectType path line comments(first:1){nodes{databaseId url body}}}pageInfo{hasNextPage endCursor}}}}}',
  // prior-findings 用。スレッドの全コメント（決定の返信を含む）と、先頭コメントのコミットを取る。
  reviewThreadsWithReplies: 'query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){nodes{id path comments(first:100){nodes{databaseId url body authorAssociation originalCommit{oid}} pageInfo{hasNextPage}}} pageInfo{hasNextPage endCursor}}}}}',
  resolveReviewThread: 'mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}',
};

function splitRepo(repo) {
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`--repo は owner/repo 形式で指定してください: ${JSON.stringify(repo)}`);
  }
  const [owner, name] = repo.split('/');
  return { owner, name };
}

function assertPr(pr) {
  const value = String(pr);
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`--pr は正の整数で指定してください: ${JSON.stringify(pr)}`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`--pr が安全な整数の範囲を超えています: ${JSON.stringify(pr)}`);
  return number;
}

function graphqlData(result, operation) {
  if (!isGraphqlSuccess(result)) {
    const parsed = parseGraphqlJson(result && result.stdout);
    const detail = parsed?.errors?.map((error) => error.message).join('; ')
      || result?.stderr
      || `終了コード ${result?.status ?? 'unknown'} または不正なJSON応答`;
    throw new Error(`${operation} の GitHub GraphQL API 呼び出しに失敗しました: ${detail}`);
  }
  const parsed = parseGraphqlJson(result.stdout);
  if (!parsed || !parsed.data) throw new Error(`${operation} の GraphQL 応答に data がありません`);
  return parsed.data;
}

function parseReviewThread(thread, pr) {
  if (!thread || typeof thread.id !== 'string' || typeof thread.isResolved !== 'boolean'
    || !['FILE', 'LINE'].includes(thread.subjectType)
    || typeof thread.path !== 'string' || !Array.isArray(thread.comments?.nodes)
    || thread.comments.nodes.length < 1) {
    throw new Error('reviewThreads に必須フィールドが欠けた thread があります');
  }
  const comment = thread.comments.nodes[0];
  if (!comment || !Number.isSafeInteger(comment.databaseId) || comment.databaseId < 1
    || typeof comment.url !== 'string' || typeof comment.body !== 'string') {
    throw new Error(`thread ${thread.id} の先頭コメントが不正です`);
  }
  const marker = parseReviewFindingMarker(comment.body);
  const identity = marker && marker.pr === String(pr) ? marker : null;
  const firstLine = comment.body.split(/\r?\n/, 1)[0];
  const separator = firstLine.indexOf(': ');
  return {
    reviewManager: Boolean(identity),
    finding: identity?.finding ?? null,
    generation: identity?.sha256 ?? null,
    marker: identity?.marker ?? null,
    threadId: thread.id,
    subjectType: thread.subjectType,
    commentId: comment.databaseId,
    url: comment.url,
    path: thread.path,
    summary: separator >= 0 ? firstLine.slice(separator + 2) : firstLine,
    isResolved: thread.isResolved,
  };
}

/**
 * reviewThreads を全ページ取得し、スレッドの生ノードを返す。クエリは引数で受ける
 * （list と prior-findings で取る欄が違うため）。クエリは $owner/$name/$number/$after を受け、
 * repository.pullRequest.reviewThreads{nodes pageInfo{hasNextPage endCursor}} を返すこと。
 */
function fetchReviewThreadNodes(pr, repo, query, deps = {}) {
  const number = assertPr(pr);
  const { owner, name } = splitRepo(repo);
  const exec = deps.graphqlExec || graphqlExec;
  const nodes = [];
  const cursors = new Set();
  let after = null;
  let pageCount = 0;

  while (true) {
    pageCount++;
    if (pageCount > 1000) throw new Error(`PR #${number} の reviewThreads が1000ページを超えました`);
    const args = [
      '-f', `query=${query}`,
      '-f', `owner=${owner}`,
      '-f', `name=${name}`,
      '-F', `number=${number}`,
    ];
    if (after !== null) args.push('-f', `after=${after}`);
    const data = graphqlData(exec(args), 'reviewThreads');
    const connection = data.repository?.pullRequest?.reviewThreads;
    if (!connection || !Array.isArray(connection.nodes)
      || typeof connection.pageInfo?.hasNextPage !== 'boolean') {
      throw new Error(`PR #${number} の reviewThreads を完全な形で取得できません`);
    }
    nodes.push(...connection.nodes);
    if (!connection.pageInfo.hasNextPage) break;
    const cursor = connection.pageInfo.endCursor;
    if (typeof cursor !== 'string' || cursor.length === 0 || cursors.has(cursor)) {
      throw new Error(`PR #${number} の reviewThreads ページカーソルが不正です`);
    }
    cursors.add(cursor);
    after = cursor;
  }
  return nodes;
}

function allReviewThreads(pr, repo, deps = {}) {
  const number = assertPr(pr);
  const threads = fetchReviewThreadNodes(pr, repo, QUERIES.reviewThreads, deps)
    .map((thread) => parseReviewThread(thread, number));

  const seen = new Set();
  for (const entry of threads.filter((thread) => thread.reviewManager)) {
    if (seen.has(entry.marker)) throw new Error(`finding マーカーに対応するスレッドが複数あります: ${entry.marker}`);
    seen.add(entry.marker);
  }
  return threads;
}

function reviewManagerThreads(pr, repo, deps = {}) {
  return allReviewThreads(pr, repo, deps).filter((thread) => thread.reviewManager);
}

function reviewThreadStatus(pr, repo, deps = {}) {
  const threads = allReviewThreads(pr, repo, deps);
  const reviewManager = threads.filter((thread) => thread.reviewManager);
  return {
    pr: Number(pr),
    totalReviewThreads: threads.length,
    unresolvedReviewThreads: threads.filter((thread) => !thread.isResolved).length,
    totalReviewManagerThreads: reviewManager.length,
    unresolvedReviewManagerThreads: reviewManager.filter((thread) => !thread.isResolved).length,
  };
}

// PRで変更していないファイルへの指摘は、review-publisher.js がスレッドではなく PR 全体へのコメントとして投稿する。
// そのコメントを finding マーカーで探す。スレッドが無いため threadId は null、返信は comment-issue.js で PR へ書く。
function fetchPrIssueComments(pr, repo, listCommentsFn = listComments) {
  const number = assertPr(pr);
  const { owner, name } = splitRepo(repo);
  const result = listCommentsFn(`${owner}/${name}`, number, { per_page: 100 });
  if (!result || result.error || result.status !== 0) {
    throw new Error(`PR #${number} のコメントを取得できません: ${(result?.stderr || result?.error?.message || '').trim()}`);
  }
  let fetched;
  try {
    fetched = parseCommentsResponse(result.stdout);
  } catch (error) {
    throw new Error(`PR #${number} のコメント応答を読めません: ${error.message}`);
  }
  if (!fetched) throw new Error(`PR #${number} のコメント応答が配列ではありません`);
  for (const comment of fetched) {
    if (!comment || !Number.isSafeInteger(comment.id) || typeof comment.html_url !== 'string'
      || typeof comment.body !== 'string') {
      throw new Error(`PR #${number} のコメント応答に必須フィールドが欠けています`);
    }
  }
  return fetched;
}

function prLevelReviewManagerComments(pr, repo, listCommentsFn = listComments) {
  const number = assertPr(pr);
  const comments = [];
  for (const comment of fetchPrIssueComments(pr, repo, listCommentsFn)) {
    const identity = parseReviewFindingMarker(comment.body);
    if (!identity || identity.pr !== String(number)) continue;
    const firstLine = comment.body.split(/\r?\n/, 1)[0];
    const separator = firstLine.indexOf(': ');
    comments.push({
      reviewManager: true,
      finding: identity.finding,
      generation: identity.sha256,
      marker: identity.marker,
      threadId: null,
      subjectType: 'PR',
      commentId: comment.id,
      url: comment.html_url,
      summary: separator >= 0 ? firstLine.slice(separator + 2) : firstLine,
      isResolved: null,
    });
  }
  return comments;
}

function currentReviewManagerThreads(pr, repo, workspace, deps = {}) {
  const { payload, rejected } = loadReviewFindings(workspace, pr);
  const artifactPath = reviewArtifactPath(workspace, pr, '.json');
  const bytes = fs.readFileSync(artifactPath);
  const allThreads = reviewManagerThreads(pr, repo, deps);
  const byMarker = new Map(allThreads.map((thread) => [thread.marker, thread]));
  const markers = payload.findings.map((_finding, index) => reviewFindingMarker(pr, bytes, index + 1));
  if (markers.some((marker) => !byMarker.has(marker))) {
    for (const comment of prLevelReviewManagerComments(pr, repo, deps.listComments || listComments)) {
      if (byMarker.has(comment.marker)) throw new Error(`finding マーカーに対応するスレッドまたはコメントが複数あります: ${comment.marker}`);
      byMarker.set(comment.marker, comment);
    }
  }
  const rejectedByNumber = new Map(rejected.map((item) => [item.finding, item.errors]));
  return payload.findings.map((finding, index) => {
    const marker = markers[index];
    const thread = byMarker.get(marker);
    const rejectedReasons = rejectedByNumber.get(index + 1);
    if (!thread && !rejectedReasons) throw new Error(`manager.json の finding ${index + 1} に対応するスレッドもPR全体へのコメントもありません`);
    return {
      ...(thread || {
        reviewManager: true,
        finding: index + 1,
        generation: parseReviewFindingMarker(marker).sha256,
        marker,
        threadId: null,
        subjectType: 'NOT_POSTED',
        commentId: null,
        url: null,
        isResolved: null,
      }),
      finding: index + 1,
      path: finding?.path ?? null,
      summary: finding?.summary ?? null,
      ...(rejectedReasons ? { rejectedReasons } : {}),
    };
  });
}

// ── prior-findings: 再レビューに渡す前回の指摘ファイルを、すべての回のスレッドから組み立てる ──
//
// 決定の返信の書式は skills/gh-maestro-orchestrator/triage.md に従う:
//   - 人間の回答に従った実行: `決定: <コーダーに修正依頼／コーダーに計画の立て直しを依頼／無視／保留Issueに積む>`
//   - 修正push後の返信: `修正コミット: <SHA>`
// PR全体へのコメントとして投稿された指摘への返信は、元コメントの URL を本文に含む PR コメントとして書かれる。
//
// リポジトリは公開されうるので、第三者が「決定: 無視」と返信しても指摘が除かれないよう、
// 決定として読むのはリポジトリの権限を持つ人の返信だけにする（判定は shared/comment-author-trust.js の
// isTrustedCommentAuthor。OWNER / MEMBER / COLLABORATOR。欄が無ければ読まない）。
// 根拠: https://github.com/jintrick/gh-maestro/issues/836#issuecomment-7579194527

/**
 * 1件の返信本文から扱いを読む。
 * @returns {undefined|null|'fixed'|'ignored'|'deferred'} undefined は決定の返信ではない、
 *   null は決定の返信だが扱いを読み取れない。
 */
function dispositionFromReply(body) {
  const lines = String(body).split(/\r?\n/);
  if (lines.some((line) => /^\s*修正コミット\s*[:：]/.test(line))) return 'fixed';
  const decisionLine = lines.find((line) => /^\s*決定\s*[:：]/.test(line));
  if (decisionLine === undefined) return undefined;
  const value = decisionLine.replace(/^\s*決定\s*[:：]/, '');
  // 「修正依頼＋保留Issueに積む」は修正したかを今回確かめさせるため fixed にする。
  if (/修正依頼|計画の立て直し/.test(value)) return 'fixed';
  if (/保留/.test(value)) return 'deferred';
  if (/無視/.test(value)) return 'ignored';
  return null;
}

/**
 * 返信の並び（古い順。各要素は GitHub のコメント。REST の author_association か GraphQL の
 * authorAssociation を持つ）から、decision（決定の返信本文を順に
 * 連ねたもの）と、最後の決定の disposition を決める。権限を持つ人以外の返信は決定として読まない。
 */
function decisionFromReplies(replies) {
  const decisions = [];
  let disposition = null;
  for (const reply of replies) {
    if (!isTrustedCommentAuthor(reply)) continue;
    const { body } = reply;
    const d = dispositionFromReply(body);
    if (d === undefined) continue;
    decisions.push(body.trim());
    disposition = d;
  }
  const entry = {};
  if (decisions.length > 0) entry.decision = decisions.join('\n\n---\n\n');
  if (disposition) entry.disposition = disposition;
  return entry;
}

/** body が url を（後ろに数字が続かない形で）含むか。`#issuecomment-12` が `#issuecomment-123` に一致しないように。 */
function mentionsUrl(body, url) {
  let from = 0;
  while (true) {
    const at = body.indexOf(url, from);
    if (at < 0) return false;
    if (!/[0-9]/.test(body.charAt(at + url.length))) return true;
    from = at + 1;
  }
}

function priorFindingEntry({ url, comment, path: threadPath, originalCommit, replies }) {
  const anchor = parseReviewFindingAnchorMarker(comment);
  const entry = { url };
  const entryPath = anchor?.path || threadPath;
  if (entryPath) entry.path = entryPath;
  const head = anchor?.headRefOid || originalCommit;
  if (head) entry.headRefOid = head;
  if (anchor) {
    entry.line_anchor = anchor.line_anchor;
    entry.aspect = anchor.aspect;
  }
  entry.comment = comment;
  return { ...entry, ...decisionFromReplies(replies) };
}

/**
 * PR のレビュースレッドと PR 全体へのコメントから、すべての回の Review Manager の指摘と、
 * それへの決定を集める。
 * @returns {{pr: number, repo: string, findings: object[]}} scripts/prior-findings-schema.json の形
 */
function collectPriorFindings(pr, repo, deps = {}) {
  const number = assertPr(pr);
  splitRepo(repo);
  const findings = [];
  const seenMarkers = new Set();
  const claimMarker = (marker) => {
    if (seenMarkers.has(marker)) throw new Error(`finding マーカーに対応するスレッドまたはコメントが複数あります: ${marker}`);
    seenMarkers.add(marker);
  };

  for (const thread of fetchReviewThreadNodes(pr, repo, QUERIES.reviewThreadsWithReplies, deps)) {
    const nodes = thread?.comments?.nodes;
    if (!thread || typeof thread.id !== 'string' || typeof thread.path !== 'string' || !Array.isArray(nodes)
      || nodes.length < 1 || typeof thread.comments.pageInfo?.hasNextPage !== 'boolean') {
      throw new Error('reviewThreads に必須フィールドが欠けた thread があります');
    }
    const first = nodes[0];
    if (!first || typeof first.url !== 'string' || typeof first.body !== 'string') {
      throw new Error(`thread ${thread.id} の先頭コメントが不正です`);
    }
    const identity = parseReviewFindingMarker(first.body);
    if (!identity || identity.pr !== String(number)) continue;
    if (thread.comments.pageInfo.hasNextPage) {
      throw new Error(`thread ${thread.id} のコメントが100件を超えており、決定の返信を取りこぼすため組み立てられません`);
    }
    claimMarker(identity.marker);
    const replies = nodes.slice(1).map((node) => {
      if (!node || typeof node.body !== 'string') throw new Error(`thread ${thread.id} の返信が不正です`);
      return node;
    });
    findings.push(priorFindingEntry({
      url: first.url,
      comment: first.body,
      path: thread.path,
      originalCommit: typeof first.originalCommit?.oid === 'string' ? first.originalCommit.oid : null,
      replies,
    }));
  }

  const issueComments = fetchPrIssueComments(pr, repo, deps.listComments || listComments);
  for (const comment of issueComments) {
    const identity = parseReviewFindingMarker(comment.body);
    if (!identity || identity.pr !== String(number)) continue;
    claimMarker(identity.marker);
    const replies = issueComments
      .filter((other) => other.id !== comment.id && !parseReviewFindingMarker(other.body)
        && mentionsUrl(other.body, comment.html_url));
    findings.push(priorFindingEntry({
      url: comment.html_url,
      comment: comment.body,
      path: null,
      originalCommit: null,
      replies,
    }));
  }

  const payload = { pr: number, repo, findings };
  const errors = _validateAgainstSchema(payload, buildPriorFindingsSchema());
  if (errors.length > 0) throw new Error(`組み立てた前回の指摘がスキーマに合いません: ${errors.join('; ')}`);
  return payload;
}

function summarizePriorFindings(payload, outputFile) {
  const count = (pred) => payload.findings.filter(pred).length;
  return {
    output: outputFile,
    findings: payload.findings.length,
    fixed: count((f) => f.disposition === 'fixed'),
    ignored: count((f) => f.disposition === 'ignored'),
    deferred: count((f) => f.disposition === 'deferred'),
    undecided: count((f) => !f.disposition),
    withoutAnchor: count((f) => !f.line_anchor || !f.headRefOid || !f.aspect),
  };
}

function postReply(pr, repo, commentId, body, spawnFn = spawnSync) {
  const pullNumber = assertPr(pr);
  const { owner, name } = splitRepo(repo);
  if (!/^[1-9]\d*$/.test(String(commentId)) || !Number.isSafeInteger(Number(commentId))) {
    throw new Error('--comment-id は正の整数で指定してください');
  }
  if (typeof body !== 'string' || body.trim().length === 0) throw new Error('返信本文が空です');
  const endpoint = `repos/${owner}/${name}/pulls/${pullNumber}/comments/${commentId}/replies`;
  const result = spawnFn('gh', [
    'api', endpoint,
    '-X', 'POST',
    '-F', 'body=@-',
  ], { encoding: 'utf8', input: body });
  if (result.error || result.status !== 0) {
    throw new Error(`レビュースレッドへの返信に失敗しました: ${(result.stderr || result.stdout || result.error?.message || '').trim()}`);
  }
  let response;
  try {
    response = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`返信APIのJSON応答を読めません: ${error.message}`);
  }
  const url = response && (response.html_url || response.url);
  if (!response || !Number.isSafeInteger(response.id) || response.id < 1 || typeof url !== 'string' || !url) {
    throw new Error('返信APIがコメントIDまたはURLを返しませんでした');
  }
  return { commentId: response.id, url };
}

function resolveReviewThread(threadId, deps = {}) {
  if (typeof threadId !== 'string' || !threadId.trim() || threadId !== threadId.trim()) throw new Error('--thread-id を指定してください');
  const exec = deps.graphqlExec || graphqlExec;
  const data = graphqlData(exec([
    '-f', `query=${QUERIES.resolveReviewThread}`,
    '-f', `threadId=${threadId}`,
  ]), 'resolveReviewThread');
  const thread = data.resolveReviewThread?.thread;
  if (!thread || thread.id !== threadId || thread.isResolved !== true) {
    throw new Error(`thread ${threadId} が Resolve 済みとして返りませんでした`);
  }
  return { threadId: thread.id, isResolved: true };
}

function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseFlags(argv, {
      flags: {
        '--pr': {},
        '--repo': {},
        '--workspace': {},
        '--comment-id': {},
        '--body-file': {},
        '--thread-id': {},
        '--output': {},
      },
      booleans: ['--help', '-h'],
      positionals: { min: 1, max: 1 },
    });
  } catch (error) {
    if (error.name !== 'ArgsValidationError') throw error;
    if (error.helpRequested) return { mode: 'help' };
    throw new Error(error.errors.map((entry) => entry.message).join('; '));
  }
  if (parsed.values['--help'] || parsed.values['-h']) return { mode: 'help' };
  return { mode: 'run', command: parsed.rest[0], values: parsed.values };
}

function main(argv = process.argv.slice(2), deps = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    return { code: 1, stderr: `review-threads: ${error.message}\n${USAGE}` };
  }
  if (args.mode === 'help') return { code: 0, stdout: USAGE };
  const values = args.values;
  try {
    const allowedFlags = {
      list: new Set(['--pr', '--repo', '--workspace']),
      status: new Set(['--pr', '--repo']),
      reply: new Set(['--pr', '--repo', '--comment-id', '--body-file']),
      resolve: new Set(['--thread-id']),
      'prior-findings': new Set(['--pr', '--repo', '--output']),
    }[args.command];
    if (!allowedFlags) throw new Error(`未知のコマンドです: ${args.command}`);
    const unexpected = Object.keys(values).filter((flag) => !allowedFlags.has(flag));
    if (unexpected.length) throw new Error(`${args.command} では使えないオプションです: ${unexpected.join(', ')}`);
    let result;
    if (args.command === 'list' || args.command === 'status') {
      if (!values['--pr'] || !values['--repo']) throw new Error(`${args.command} には --pr と --repo が必要です`);
      const pr = assertPr(values['--pr']);
      if (args.command === 'list' && values['--workspace']) {
        const workspace = resolveWorkspace(values['--workspace']);
        if (!workspace) throw new Error('--workspace を解決できません');
        result = currentReviewManagerThreads(pr, values['--repo'], workspace, deps);
      } else if (args.command === 'list') result = reviewManagerThreads(pr, values['--repo'], deps);
      else result = reviewThreadStatus(pr, values['--repo'], deps);
    } else if (args.command === 'reply') {
      if (!values['--pr'] || !values['--repo'] || !values['--comment-id'] || !values['--body-file']) {
        throw new Error('reply には --pr、--repo、--comment-id、--body-file が必要です');
      }
      const pr = assertPr(values['--pr']);
      const bodyFile = path.resolve(toWinPath(values['--body-file']));
      const body = fs.readFileSync(bodyFile, 'utf8');
      result = postReply(pr, values['--repo'], values['--comment-id'], body, deps.spawnSync || spawnSync);
    } else if (args.command === 'prior-findings') {
      if (!values['--pr'] || !values['--repo'] || !values['--output']) {
        throw new Error('prior-findings には --pr、--repo、--output が必要です');
      }
      const outputFile = path.resolve(toWinPath(values['--output']));
      // 取得・組み立てがすべて済んでから1回だけ書く（途中で失敗したら --output に触れない）。
      const payload = collectPriorFindings(values['--pr'], values['--repo'], deps);
      atomicWriteJson(outputFile, payload);
      result = summarizePriorFindings(payload, outputFile);
    } else if (args.command === 'resolve') {
      if (!values['--thread-id']) throw new Error('resolve には --thread-id が必要です');
      result = resolveReviewThread(values['--thread-id'], deps);
    }
    return { code: 0, stdout: `${JSON.stringify(result, null, 2)}\n` };
  } catch (error) {
    return { code: 1, stderr: `review-threads: ${error.message}` };
  }
}

module.exports = {
  QUERIES,
  USAGE,
  splitRepo,
  assertPr,
  reviewManagerThreads,
  allReviewThreads,
  currentReviewManagerThreads,
  prLevelReviewManagerComments,
  fetchReviewThreadNodes,
  collectPriorFindings,
  dispositionFromReply,
  reviewThreadStatus,
  postReply,
  resolveReviewThread,
  parseArgs,
  main,
};

if (require.main === module) {
  const result = main();
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) console.error(result.stderr);
  process.exit(result.code);
}
