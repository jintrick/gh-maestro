'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('fs');
const path = require('path');
const { _setGraphqlExec } = require('../scripts/shared/graphql-client');
const { reviewFindingMarker } = require('../scripts/shared/review-finding-marker');
const { reviewArtifactPath } = require('../scripts/shared/review-manager-paths');
const { withTempDir } = require('../scripts/shared/temp-directory');
const threads = require('../scripts/review-threads');
const { queryStructuralErrors } = require('./_graphql-query-validate');

afterEach(() => _setGraphqlExec(undefined));

function graphqlResult(data) {
  return { status: 0, stdout: JSON.stringify({ data }), stderr: '' };
}

function threadNode({ id = 'PRRT_thread1', marker, isResolved = false, subjectType = 'LINE', commentId = 501 } = {}) {
  return {
    id,
    isResolved,
    subjectType,
    path: 'src/file.js',
    line: 8,
    comments: { nodes: [{
      databaseId: commentId,
      url: `https://github.com/acme/repo/pull/7#discussion_r${commentId}`,
      body: `[Correctness] 🔴 **BLOCKER**: finding summary\n\nbody\n\n${marker}`,
    }] },
  };
}

test('reviewThreads GraphQL query declares its variables and requests reply, URL, pagination, and resolution data', () => {
  for (const query of Object.values(threads.QUERIES)) {
    assert.deepEqual(queryStructuralErrors(query), []);
  }
  assert.match(threads.QUERIES.reviewThreads, /reviewThreads\(first:100,after:\$after\)/);
  assert.match(threads.QUERIES.reviewThreads, /isResolved subjectType path/);
  assert.match(threads.QUERIES.reviewThreads, /comments\(first:1\)\{nodes\{databaseId url body\}\}/);
  assert.match(threads.QUERIES.resolveReviewThread, /resolveReviewThread\(input:\{threadId:\$threadId\}\)/);
});

test('list fetches every reviewThreads page and returns exact marker, reply target, and thread identity', () => {
  const bytes = Buffer.from('{"pr":7,"findings":[{}]}');
  const marker = reviewFindingMarker(7, bytes, 1);
  const calls = [];
  const pages = [
    {
      repository: { pullRequest: { reviewThreads: {
        nodes: [threadNode({ marker })],
        pageInfo: { hasNextPage: true, endCursor: 'CURSOR-1' },
      } } },
    },
    {
      repository: { pullRequest: { reviewThreads: {
        nodes: [threadNode({ id: 'PRRT_other', marker: '<!-- unrelated -->', commentId: 502 })],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } },
    },
  ];
  const result = threads.reviewManagerThreads(7, 'acme/repo', {
    graphqlExec(args) { calls.push(args); return graphqlResult(pages.shift()); },
  });

  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes(`query=${threads.QUERIES.reviewThreads}`));
  assert.ok(calls[0].includes('owner=acme'));
  assert.ok(calls[0].includes('name=repo'));
  assert.ok(calls[0].includes('number=7'));
  assert.ok(calls[1].includes('after=CURSOR-1'));
  assert.deepEqual(result, [{
    reviewManager: true,
    finding: 1,
    generation: marker.match(/sha256=([a-f0-9]+)/)[1],
    marker,
    threadId: 'PRRT_thread1',
    subjectType: 'LINE',
    commentId: 501,
    url: 'https://github.com/acme/repo/pull/7#discussion_r501',
    path: 'src/file.js',
    summary: 'finding summary',
    isResolved: false,
  }]);
});

test('workspace list matches manager.json raw bytes and finding order exactly', () => {
  withTempDir('gh-maestro-review-threads-', (workspace) => {
    fs.mkdirSync(path.join(workspace, '.gh-maestro'), { recursive: true });
    const payload = {
      pr: 7,
      repo: 'acme/repo',
      headRefOid: '0123456789abcdef0123456789abcdef01234567',
      findings: [{
        aspect: 'Correctness',
        path: 'src/file.js',
        line_anchor: 'save()',
        summary: 'current summary',
        severity: 'BLOCKER',
        severity_rationale: 'data may be lost',
        body: 'await the save operation',
        verified_references: ['src/file.js'],
      }],
    };
    const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`);
    const artifact = reviewArtifactPath(workspace, 7, '.json');
    fs.mkdirSync(path.dirname(artifact), { recursive: true });
    fs.writeFileSync(artifact, bytes);
    const artifactHash = crypto.createHash('sha256').update(bytes).digest('hex');
    const marker = `<!-- gh-maestro:review-manager-finding:v1:pr=7:sha256=${artifactHash}:finding=1 -->`;
    const result = threads.currentReviewManagerThreads(7, 'acme/repo', workspace, {
      graphqlExec: () => graphqlResult({ repository: { pullRequest: { reviewThreads: {
        nodes: [threadNode({ marker, subjectType: 'FILE' })],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } } }),
    });

    assert.equal(result.length, 1);
    assert.equal(result[0].marker, marker);
    assert.equal(result[0].subjectType, 'FILE');
    assert.equal(result[0].summary, 'current summary');
  });
});

test('workspace list returns a PR-level comment for a finding posted outside any review thread', () => {
  withTempDir('gh-maestro-review-threads-', (workspace) => {
    fs.mkdirSync(path.join(workspace, '.gh-maestro'), { recursive: true });
    const base = {
      aspect: 'Correctness', line_anchor: 'save()', severity: 'BLOCKER',
      severity_rationale: 'data may be lost', body: 'await the save operation',
    };
    const payload = {
      pr: 7, repo: 'acme/repo', headRefOid: '0123456789abcdef0123456789abcdef01234567',
      findings: [
        { ...base, path: 'src/file.js', summary: 'in thread', verified_references: ['src/file.js'] },
        { ...base, path: 'app/unchanged.py', summary: 'outside pr', verified_references: ['app/unchanged.py'] },
      ],
    };
    const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`);
    const artifact = reviewArtifactPath(workspace, 7, '.json');
    fs.mkdirSync(path.dirname(artifact), { recursive: true });
    fs.writeFileSync(artifact, bytes);
    const marker1 = reviewFindingMarker(7, bytes, 1);
    const marker2 = reviewFindingMarker(7, bytes, 2);
    const listCalls = [];
    const result = threads.currentReviewManagerThreads(7, 'acme/repo', workspace, {
      graphqlExec: () => graphqlResult({ repository: { pullRequest: { reviewThreads: {
        nodes: [threadNode({ marker: marker1 })],
        pageInfo: { hasNextPage: false, endCursor: null },
      } } } }),
      listComments: (repo, issue) => {
        listCalls.push({ repo, issue });
        // gh api --paginate --slurp と同じ、ページの配列で返す
        return { status: 0, stderr: '', stdout: JSON.stringify([[
          { id: 900, html_url: 'https://github.com/acme/repo/pull/7#issuecomment-900', body: 'human comment' },
          { id: 901, html_url: 'https://github.com/acme/repo/pull/7#issuecomment-901', body: `[Correctness] 🔴 **BLOCKER**: outside pr\n\n${marker2}` },
        ]]) };
      },
    });

    assert.deepEqual(listCalls, [{ repo: 'acme/repo', issue: 7 }]);
    assert.equal(result.length, 2);
    assert.equal(result[0].threadId, 'PRRT_thread1');
    assert.equal(result[1].marker, marker2);
    assert.equal(result[1].threadId, null);
    assert.equal(result[1].subjectType, 'PR');
    assert.equal(result[1].commentId, 901);
    assert.equal(result[1].url, 'https://github.com/acme/repo/pull/7#issuecomment-901');
    assert.equal(result[1].path, 'app/unchanged.py');
  });
});

test('workspace list keeps rejected finding identity before and after a PR comment is posted', () => {
  withTempDir('gh-maestro-rejected-findings-', (workspace) => {
    const base = {
      aspect: 'Correctness', path: 'src/file.js', line_anchor: 'save()', severity: 'BLOCKER',
      severity_rationale: 'data may be lost', body: 'await save', verified_references: ['src/file.js'],
    };
    const payload = {
      pr: 7, repo: 'acme/repo', headRefOid: 'abc123',
      findings: [{ ...base, summary: 'first' }, { ...base, summary: '...' }, { ...base, summary: 'third' }],
    };
    const bytes = Buffer.from(JSON.stringify(payload));
    const artifact = reviewArtifactPath(workspace, 7, '.json');
    fs.mkdirSync(path.dirname(artifact), { recursive: true });
    fs.writeFileSync(artifact, bytes);
    const marker1 = reviewFindingMarker(7, bytes, 1);
    const marker2 = reviewFindingMarker(7, bytes, 2);
    const marker3 = reviewFindingMarker(7, bytes, 3);
    const graphqlExec = () => graphqlResult({ repository: { pullRequest: { reviewThreads: {
      nodes: [threadNode({ marker: marker1 })], pageInfo: { hasNextPage: false, endCursor: null },
    } } } });
    const third = { id: 903, html_url: 'https://example.test/903', body: `[Correctness] BLOCKER: third\n${marker3}` };
    const list = (comments) => threads.currentReviewManagerThreads(7, 'acme/repo', workspace, {
      graphqlExec,
      listComments: () => ({ status: 0, stderr: '', stdout: JSON.stringify(comments) }),
    });
    const before = list([third]);
    assert.deepEqual(before.map((item) => item.finding), [1, 2, 3]);
    assert.equal(before[0].threadId, 'PRRT_thread1');
    assert.equal(before[1].subjectType, 'NOT_POSTED');
    assert.equal(before[1].url, null);
    assert.ok(before[1].rejectedReasons.includes('summary is blank'));
    assert.equal(before[2].url, third.html_url);
    const posted = { id: 902, html_url: 'https://example.test/902', body: `[Correctness] BLOCKER: ...\n${marker2}` };
    const after = list([posted, third]);
    assert.equal(after[1].subjectType, 'PR');
    assert.equal(after[1].url, posted.html_url);
    assert.ok(after[1].rejectedReasons.includes('summary is blank'));
  });
});

test('workspace list still fails when a finding has neither a thread nor a PR-level comment', () => {
  withTempDir('gh-maestro-review-threads-', (workspace) => {
    fs.mkdirSync(path.join(workspace, '.gh-maestro'), { recursive: true });
    const payload = {
      pr: 7, repo: 'acme/repo', headRefOid: '0123456789abcdef0123456789abcdef01234567',
      findings: [{
        aspect: 'Correctness', path: 'src/file.js', line_anchor: 'save()', summary: 's', severity: 'BLOCKER',
        severity_rationale: 'r', body: 'b', verified_references: ['src/file.js'],
      }],
    };
    const artifact = reviewArtifactPath(workspace, 7, '.json');
    fs.mkdirSync(path.dirname(artifact), { recursive: true });
    fs.writeFileSync(artifact, Buffer.from(JSON.stringify(payload)));
    assert.throws(() => threads.currentReviewManagerThreads(7, 'acme/repo', workspace, {
      graphqlExec: () => graphqlResult({ repository: { pullRequest: { reviewThreads: {
        nodes: [], pageInfo: { hasNextPage: false, endCursor: null },
      } } } }),
      listComments: () => ({ status: 0, stderr: '', stdout: '[]' }),
    }), /finding 1 に対応するスレッドもPR全体へのコメントもありません/);
    assert.throws(() => threads.currentReviewManagerThreads(7, 'acme/repo', workspace, {
      graphqlExec: () => graphqlResult({ repository: { pullRequest: { reviewThreads: {
        nodes: [], pageInfo: { hasNextPage: false, endCursor: null },
      } } } }),
      listComments: () => ({ status: 1, stderr: 'HTTP 502', stdout: '' }),
    }), /コメントを取得できません/);
  });
});

test('status counts all unresolved PR threads and separately reports Review Manager thread state', () => {
  const marker1 = reviewFindingMarker(7, Buffer.from('one'), 1);
  const marker2 = reviewFindingMarker(7, Buffer.from('two'), 1);
  _setGraphqlExec(() => graphqlResult({
    repository: { pullRequest: { reviewThreads: {
      nodes: [
        threadNode({ id: 'PRRT_open', marker: marker1, commentId: 601 }),
        threadNode({ id: 'PRRT_closed', marker: marker2, isResolved: true, commentId: 602 }),
        threadNode({ id: 'PRRT_external', marker: '<!-- external -->', commentId: 603 }),
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    } } },
  }));

  assert.deepEqual(threads.reviewThreadStatus(7, 'acme/repo'), {
    pr: 7,
    totalReviewThreads: 3,
    unresolvedReviewThreads: 2,
    totalReviewManagerThreads: 2,
    unresolvedReviewManagerThreads: 1,
  });
});

test('list fails closed on GraphQL errors, malformed connections, repeated cursors, and duplicate finding markers', () => {
  assert.throws(() => threads.reviewManagerThreads(7, 'acme/repo', {
    graphqlExec: () => ({ status: 0, stdout: JSON.stringify({ errors: [{ message: 'denied' }] }) }),
  }), /denied/);

  assert.throws(() => threads.reviewManagerThreads(7, 'acme/repo', {
    graphqlExec: () => graphqlResult({ repository: { pullRequest: { reviewThreads: { nodes: [] } } } }),
  }), /完全な形で取得できません/);

  const marker = reviewFindingMarker(7, Buffer.from('same'), 1);
  assert.throws(() => threads.reviewManagerThreads(7, 'acme/repo', {
    graphqlExec: () => graphqlResult({ repository: { pullRequest: { reviewThreads: {
      nodes: [threadNode({ marker }), threadNode({ id: 'PRRT_duplicate', marker, commentId: 503 })],
      pageInfo: { hasNextPage: false, endCursor: null },
    } } } }),
  }), /複数あります/);

  let call = 0;
  assert.throws(() => threads.reviewManagerThreads(7, 'acme/repo', {
    graphqlExec: () => {
      call++;
      return graphqlResult({ repository: { pullRequest: { reviewThreads: {
        nodes: [], pageInfo: { hasNextPage: true, endCursor: 'same-cursor' },
      } } } });
    },
  }), /カーソルが不正です/);
  assert.equal(call, 2);
});

test('reply sends the PR-scoped GitHub REST reply endpoint, POST body over stdin, and rejects failed or malformed responses', () => {
  const calls = [];
  const result = threads.postReply(7, 'acme/repo', '501', '決定: 無視\n理由: 推奨どおり', (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, stdout: JSON.stringify({ id: 901, html_url: 'https://github.com/acme/repo/pull/7#discussion_r901' }), stderr: '' };
  });

  assert.deepEqual(result, { commentId: 901, url: 'https://github.com/acme/repo/pull/7#discussion_r901' });
  assert.equal(calls[0].command, 'gh');
  assert.deepEqual(calls[0].args, [
    'api', 'repos/acme/repo/pulls/7/comments/501/replies', '-X', 'POST', '-F', 'body=@-',
  ]);
  assert.equal(calls[0].options.input, '決定: 無視\n理由: 推奨どおり');
  assert.throws(() => threads.postReply(7, 'acme/repo', '501', 'body', () => ({ status: 1, stderr: 'denied' })), /返信に失敗/);
  assert.throws(() => threads.postReply(7, 'acme/repo', '501', 'body', () => ({ status: 0, stdout: '{}' })), /コメントIDまたはURL/);
});

test('resolve submits resolveReviewThread with the opaque GraphQL thread ID and verifies the returned state', () => {
  const threadId = 'PRRT_kwDOopaque';
  const calls = [];
  _setGraphqlExec((args) => {
    calls.push(args);
    return graphqlResult({ resolveReviewThread: { thread: { id: threadId, isResolved: true } } });
  });

  assert.deepEqual(threads.resolveReviewThread(threadId), { threadId, isResolved: true });
  assert.deepEqual(calls[0], [
    '-f', `query=${threads.QUERIES.resolveReviewThread}`,
    '-f', `threadId=${threadId}`,
  ]);

  _setGraphqlExec(() => graphqlResult({ resolveReviewThread: { thread: { id: threadId, isResolved: false } } }));
  assert.throws(() => threads.resolveReviewThread(threadId), /Resolve 済みとして返りません/);
});



// ── prior-findings: すべての回の指摘と決定を、スレッドと PR 全体へのコメントから組み立てる（Issue #836） ──

const { reviewFindingAnchorMarker } = require('../scripts/shared/review-finding-marker');
const { loadPriorFindings } = require('../scripts/shared/prior-findings');

const HEAD1 = '1111111111111111111111111111111111111111';
const HEAD2 = '2222222222222222222222222222222222222222';

/** 回（artifact のバイト列）ごとに違う finding マーカーと、アンカーのマーカーを持つ指摘本文。 */
function postedBody({ round, finding, head, path: p = 'src/file.js', anchor }) {
  const lines = [`[Correctness] 🔴 **BLOCKER**: round${round} finding${finding}`, '', 'body', '',
    reviewFindingMarker(7, Buffer.from(`round-${round}`), finding)];
  if (anchor) lines.push(reviewFindingAnchorMarker({ headRefOid: head, path: p, line_anchor: anchor, aspect: 'Correctness' }));
  return lines.join('\n');
}

/** replies の要素は本文（OWNER の返信）か {body, authorAssociation}。 */
function priorThread({ id, body, replies = [], originalCommit = HEAD1, hasNextPage = false }) {
  const url = `https://github.com/acme/repo/pull/7#discussion_r${id}`;
  return {
    id: `PRRT_${id}`,
    path: 'src/file.js',
    comments: {
      nodes: [
        { databaseId: id, url, body, originalCommit: { oid: originalCommit } },
        ...replies.map((reply, i) => ({
          databaseId: id * 100 + i,
          url: `${url}-r${i}`,
          body: typeof reply === 'string' ? reply : reply.body,
          authorAssociation: typeof reply === 'string' ? 'OWNER' : reply.authorAssociation,
          originalCommit: { oid: originalCommit },
        })),
      ],
      pageInfo: { hasNextPage },
    },
  };
}

function priorDeps(pages, issueComments = []) {
  const calls = [];
  return {
    calls,
    graphqlExec(args) {
      calls.push(args);
      const [nodes, next] = pages.shift();
      return graphqlResult({ repository: { pullRequest: { reviewThreads: {
        nodes,
        pageInfo: next ? { hasNextPage: true, endCursor: next } : { hasNextPage: false, endCursor: null },
      } } } });
    },
    listComments: () => ({ status: 0, stderr: '', stdout: JSON.stringify([issueComments]) }),
  };
}

test('prior-findings collects findings and decisions from every round across thread pages, keyed to each finding\'s own HEAD and anchor', () => {
  const deps = priorDeps([
    [[
      priorThread({ id: 1, body: postedBody({ round: 1, finding: 1, head: HEAD1, anchor: 'a1()' }), replies: ['決定: 無視\n理由: 実害度1'] }),
      priorThread({ id: 2, body: postedBody({ round: 1, finding: 2, head: HEAD1, anchor: 'a2()' }), replies: ['決定: 保留Issueに積む\n対応先: #9'] }),
    ], 'CURSOR-1'],
    [[
      priorThread({ id: 3, originalCommit: HEAD2, body: postedBody({ round: 2, finding: 1, head: HEAD2, anchor: 'b1()' }),
        replies: ['決定: コーダーに修正依頼\n対応先: #836', '修正コミット: abcdef0'] }),
      priorThread({ id: 4, originalCommit: HEAD2, body: postedBody({ round: 2, finding: 2, head: HEAD2, anchor: 'b2()' }) }),
      priorThread({ id: 5, body: 'human thread without marker', replies: ['決定: 無視'] }),
    ], null],
  ]);
  const payload = threads.collectPriorFindings(7, 'acme/repo', deps);

  assert.equal(deps.calls.length, 2, '2ページ目まで取りに行く');
  assert.ok(deps.calls[1].includes('after=CURSOR-1'));
  assert.equal(payload.pr, 7);
  assert.equal(payload.repo, 'acme/repo');
  assert.deepEqual(payload.findings.map((f) => [f.headRefOid, f.line_anchor, f.path, f.aspect, f.disposition]), [
    [HEAD1, 'a1()', 'src/file.js', 'Correctness', 'ignored'],
    [HEAD1, 'a2()', 'src/file.js', 'Correctness', 'deferred'],
    [HEAD2, 'b1()', 'src/file.js', 'Correctness', 'fixed'],
    [HEAD2, 'b2()', 'src/file.js', 'Correctness', undefined],
  ]);
  assert.equal(payload.findings[0].url, 'https://github.com/acme/repo/pull/7#discussion_r1');
  assert.match(payload.findings[0].comment, /round1 finding1/);
  assert.match(payload.findings[0].decision, /決定: 無視/);
  assert.equal('decision' in payload.findings[3], false);
});

test('prior-findings uses the latest decision reply in a thread and leaves unknown decisions without a disposition', () => {
  const deps = priorDeps([[[
    priorThread({ id: 1, body: postedBody({ round: 1, finding: 1, head: HEAD1, anchor: 'a()' }),
      replies: ['決定: 無視', 'ただのコメント', '決定: コーダーに修正依頼＋保留Issueに積む'] }),
    priorThread({ id: 2, body: postedBody({ round: 1, finding: 2, head: HEAD1, anchor: 'b()' }),
      replies: ['決定: 保留Issueに積む', '決定: よく分からない対応'] }),
    priorThread({ id: 3, body: postedBody({ round: 1, finding: 3, head: HEAD1, anchor: 'c()' }),
      replies: ['決定: コーダーに計画の立て直しを依頼'] }),
  ], null]]);
  const payload = threads.collectPriorFindings(7, 'acme/repo', deps);
  assert.deepEqual(payload.findings.map((f) => f.disposition), ['fixed', undefined, 'fixed']);
  assert.match(payload.findings[1].decision, /よく分からない対応/);
});

test('prior-findings falls back to the thread commit when a finding was posted without an anchor marker', () => {
  const deps = priorDeps([[[
    priorThread({ id: 1, originalCommit: HEAD2, body: postedBody({ round: 1, finding: 1 }), replies: ['決定: 無視'] }),
  ], null]]);
  const [entry] = threads.collectPriorFindings(7, 'acme/repo', deps).findings;
  assert.equal(entry.headRefOid, HEAD2);
  assert.equal(entry.path, 'src/file.js');
  assert.equal('line_anchor' in entry, false);
  assert.equal(entry.disposition, 'ignored');
});

test('prior-findings reads PR-level findings and their decisions posted as PR comments that cite the finding URL', () => {
  const findingUrl = 'https://github.com/acme/repo/pull/7#issuecomment-12';
  const findingBody = postedBody({ round: 1, finding: 1, head: HEAD1, path: 'app/unchanged.py', anchor: 'x = 1' });
  const deps = priorDeps([[[], null]], [
    { id: 12, html_url: findingUrl, body: findingBody },
    // URL の後ろに数字が続く別コメントへの返信は、この指摘の決定として扱わない。
    { id: 13, html_url: 'https://github.com/acme/repo/pull/7#issuecomment-13', body: `${findingUrl}3\n決定: コーダーに修正依頼`, author_association: 'OWNER' },
    { id: 14, html_url: 'https://github.com/acme/repo/pull/7#issuecomment-14', body: `${findingUrl}\n決定: 無視\n理由: 実害度1`, author_association: 'MEMBER' },
    // 権限の無い人の決定は読まない（後ろにあっても上書きしない）。
    { id: 15, html_url: 'https://github.com/acme/repo/pull/7#issuecomment-15', body: `${findingUrl}\n決定: コーダーに修正依頼`, author_association: 'NONE' },
  ]);
  const payload = threads.collectPriorFindings(7, 'acme/repo', deps);
  assert.deepEqual(payload.findings, [{
    url: findingUrl,
    path: 'app/unchanged.py',
    headRefOid: HEAD1,
    line_anchor: 'x = 1',
    aspect: 'Correctness',
    comment: findingBody,
    decision: `${findingUrl}\n決定: 無視\n理由: 実害度1`,
    disposition: 'ignored',
  }]);
});

test('prior-findings fails closed when a thread has more than 100 comments or GraphQL fails, and does not write --output', () => {
  withTempDir('gh-maestro-prior-findings-', (dir) => {
    const output = path.join(dir, 'prior.json');
    const tooMany = priorDeps([[[
      priorThread({ id: 1, body: postedBody({ round: 1, finding: 1, head: HEAD1, anchor: 'a()' }), hasNextPage: true }),
    ], null]]);
    const r1 = threads.main(['prior-findings', '--pr', '7', '--repo', 'acme/repo', '--output', output], tooMany);
    assert.equal(r1.code, 1);
    assert.match(r1.stderr, /100件/);
    const failing = { graphqlExec: () => ({ status: 1, stdout: '', stderr: 'boom' }), listComments: () => ({ status: 0, stdout: '[[]]', stderr: '' }) };
    const r2 = threads.main(['prior-findings', '--pr', '7', '--repo', 'acme/repo', '--output', output], failing);
    assert.equal(r2.code, 1);
    assert.equal(fs.existsSync(output), false);
  });
});

test('prior-findings CLI writes a file that loadPriorFindings accepts and prints a count summary', () => {
  withTempDir('gh-maestro-prior-findings-', (dir) => {
    const output = path.join(dir, 'prior.json');
    const deps = priorDeps([[[
      priorThread({ id: 1, body: postedBody({ round: 1, finding: 1, head: HEAD1, anchor: 'a()' }), replies: ['決定: 無視'] }),
      priorThread({ id: 2, body: postedBody({ round: 1, finding: 2 }) }),
    ], null]]);
    const r = threads.main(['prior-findings', '--pr', '7', '--repo', 'acme/repo', '--output', output], deps);
    assert.equal(r.code, 0, r.stderr);
    const loaded = loadPriorFindings(output);
    assert.equal(loaded.findings.length, 2);
    assert.deepEqual(JSON.parse(r.stdout), {
      output, findings: 2, fixed: 0, ignored: 1, deferred: 0, undecided: 1, withoutAnchor: 1,
    });
  });
});

test('prior-findings reads decisions only from repository OWNER / MEMBER / COLLABORATOR replies', () => {
  const deps = priorDeps([[[
    priorThread({ id: 1, body: postedBody({ round: 1, finding: 1, head: HEAD1, anchor: 'a()' }),
      replies: [{ body: '決定: 無視', authorAssociation: 'NONE' }] }),
    priorThread({ id: 2, body: postedBody({ round: 1, finding: 2, head: HEAD1, anchor: 'b()' }),
      replies: [{ body: '決定: 無視', authorAssociation: 'NONE' }, { body: '決定: 保留Issueに積む', authorAssociation: 'COLLABORATOR' }] }),
    priorThread({ id: 3, body: postedBody({ round: 1, finding: 3, head: HEAD1, anchor: 'c()' }),
      replies: [{ body: '決定: 無視', authorAssociation: 'OWNER' }, { body: '決定: コーダーに修正依頼', authorAssociation: 'CONTRIBUTOR' }] }),
  ], null]]);
  const payload = threads.collectPriorFindings(7, 'acme/repo', deps);
  assert.deepEqual(payload.findings.map((f) => f.disposition), [undefined, 'deferred', 'ignored']);
  assert.equal('decision' in payload.findings[0], false, '権限の無い人の返信は decision にも入れない');
  assert.doesNotMatch(payload.findings[2].decision, /修正依頼/);
});
