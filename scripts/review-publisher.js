#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('./shared/child-process');
const { ghApiWithBody, ghErrorDetail } = require('./shared/gh-comments');
const { parseJsonText } = require('./shared/json-file');
const { reviewResultMarker } = require('./shared/review-result-marker');
const { reviewFindingMarker, reviewFindingAnchorMarker } = require('./shared/review-finding-marker');
const { parseFlags } = require('./shared/workspace');

const USAGE = `review-publisher.js — RM finding JSONを検証し、PRレビューとして投稿する

Usage: node review-publisher.js <findings-json> [--dry-run] [--help]

Arguments:
  <findings-json>  gh-maestro-reviewer RM が出力したJSON

Options:
  --dry-run        GitHubへ投稿せず、行／ファイル／PR全体に分類した結果JSONをstdoutへ出力する
  --help, -h       このヘルプを表示する

PRで変更していないファイルへの指摘は、PR全体へのコメントとして投稿する（status: outside_pr）。`;

const {
  VALID_ASPECTS,
  VALID_SEVERITIES,
  FINDING_REQUIRED_FIELDS: REQUIRED_FINDING_FIELDS,
} = require('./shared/review-aspects');

// PRで変更していないファイルへの指摘の分類。行・ファイル単位のレビューコメントは付けられない。
const OUTSIDE_PR_STATUS = 'outside_pr';

const SEVERITY_LABELS = {
  BLOCKER: '\u{1F534} **BLOCKER**',
  MAJOR: '\u{1F7E1} **MAJOR**',
  SUGGESTION: '\u{1F7E2} **SUGGESTION**',
};

function isBlankLike(value) {
  if (typeof value !== 'string') return true;
  const s = value.trim();
  if (!s) return true;
  return s === '...' || /^<.*>$/.test(s) || /^todo$/i.test(s) || /^n\/a$/i.test(s);
}

function validatePayload(payload) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, errors: ['payload must be an object'] };
  }
  if (!Number.isInteger(payload.pr) || payload.pr < 1) errors.push('pr must be a positive integer');
  if (isBlankLike(payload.repo)) errors.push('repo is required');
  if (isBlankLike(payload.headRefOid)) errors.push('headRefOid is required');
  if (!Array.isArray(payload.findings)) errors.push('findings must be an array');
  return { ok: errors.length === 0, errors };
}

function validateFinding(finding) {
  const errors = [];
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
    return ['finding must be an object'];
  }

  for (const field of REQUIRED_FINDING_FIELDS) {
    if (!(field in finding)) errors.push(`${field} is required`);
  }
  if (!VALID_ASPECTS.has(finding.aspect)) errors.push('aspect is invalid');
  if (!VALID_SEVERITIES.has(finding.severity)) errors.push('severity is invalid (must be BLOCKER, MAJOR, or SUGGESTION)');
  for (const field of REQUIRED_FINDING_FIELDS.filter(f => f !== 'verified_references')) {
    if (field === 'line_anchor'
      ? typeof finding[field] !== 'string' || !finding[field].trim()
      : isBlankLike(finding[field])) errors.push(`${field} is blank`);
  }
  if (!Array.isArray(finding.verified_references) || finding.verified_references.length === 0) {
    errors.push('verified_references must be a non-empty array');
  } else if (finding.verified_references.some(isBlankLike)) {
    errors.push('verified_references contains a blank value');
  }
  for (const field of ['context_before', 'context_after']) {
    if (field in finding && typeof finding[field] !== 'string') errors.push(`${field} must be a string`);
  }
  return errors;
}

function lineNumberAtIndex(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function findAnchorMatches(fileText, anchor) {
  const matches = [];
  let start = 0;
  while (true) {
    const index = fileText.indexOf(anchor, start);
    if (index === -1) break;
    matches.push({ index, line: lineNumberAtIndex(fileText, index) });
    start = index + Math.max(anchor.length, 1);
  }
  return matches;
}

function filterMatchesByContext(fileText, matches, finding) {
  if (matches.length <= 1) return matches;
  const lines = fileText.split(/\r?\n/);
  return matches.filter(match => {
    const lineIndex = match.line - 1;
    if (finding.context_before) {
      const before = lines[lineIndex - 1];
      if ((before ?? '').trim() !== finding.context_before.trim()) return false;
    }
    if (finding.context_after) {
      const anchorLineCount = finding.line_anchor.split(/\r?\n/).length;
      const after = lines[lineIndex + anchorLineCount];
      if ((after ?? '').trim() !== finding.context_after.trim()) return false;
    }
    return true;
  });
}

function resolveLineAnchor(fileText, finding) {
  const rawMatches = findAnchorMatches(fileText, finding.line_anchor);
  const matches = filterMatchesByContext(fileText, rawMatches, finding);
  if (matches.length === 1) return { status: 'resolved', line: matches[0].line };
  if (matches.length === 0) return { status: 'unresolved_anchor' };
  return { status: 'ambiguous_anchor', matchCount: matches.length };
}

const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const MAX_PULL_FILES_JQ_FILTER_LENGTH = 16000;

function stepPatchLine(line, rightLine, rightLines) {
  const hunk = line.match(HUNK_HEADER_RE);
  if (hunk) {
    return Number(hunk[1]);
  }
  if (rightLine === null) return null;
  if (line.startsWith('+') || line.startsWith(' ')) {
    rightLines.add(rightLine);
    return rightLine + 1;
  }
  return rightLine;
}

function parsePatchRightLines(patchText) {
  const rightLines = new Set();
  if (typeof patchText !== 'string' || !patchText) return rightLines;
  let rightLine = null;
  for (const line of patchText.split(/\r?\n/)) {
    rightLine = stepPatchLine(line, rightLine, rightLines);
  }
  return rightLines;
}

function parseRightLinesByPath(diffText) {
  const result = new Map();
  let currentPath = null;
  let rightLine = null;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      currentPath = null;
      rightLine = null;
      continue;
    }
    if (rightLine === null && line.startsWith('+++ b/')) {
      currentPath = line.slice('+++ b/'.length);
      if (!result.has(currentPath)) result.set(currentPath, new Set());
      continue;
    }
    if (!currentPath) continue;
    rightLine = stepPatchLine(line, rightLine, result.get(currentPath));
  }

  return result;
}

function isLineInDiff(rightLinesByPath, filePath, line) {
  return Boolean(rightLinesByPath.get(filePath)?.has(line));
}

function buildPullFilesJqFilter(targetPaths) {
  const targetsJson = JSON.stringify(targetPaths);
  return `(${targetsJson} as $targets | .[] | select(.filename as $f | $targets | index($f) != null) | {filename, patch} | @json | @base64)`;
}

// 対象ファイル一覧が1回の argv に収まらない場合はバッチへ分割し、どの経路でも指摘外ファイルの patch を stdout へ流さない。
function partitionTargetPathsForJq(targetPaths, maxFilterLength = MAX_PULL_FILES_JQ_FILTER_LENGTH) {
  if (!Array.isArray(targetPaths) || targetPaths.length === 0) return [];
  const batches = [];
  let current = [];
  for (const filePath of targetPaths) {
    const candidate = [...current, filePath];
    if (current.length > 0 && buildPullFilesJqFilter(candidate).length > maxFilterLength) {
      batches.push(current);
      current = [filePath];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

// `gh api --paginate --jq '... | @json | @base64'` の行出力をデコードする（finalize-issue.js と同形式）。
function decodePrFilesBase64Lines(output) {
  if (typeof output !== 'string') {
    throw new Error('pulls/files response must be a string');
  }
  const lines = output.split(/\r?\n/).filter((line) => line.trim() !== '');
  return lines.map((line, index) => {
    let encoded = line.trim();
    try {
      const parsedLine = JSON.parse(encoded);
      if (typeof parsedLine === 'string') encoded = parsedLine;
    } catch { /* gh --jq may emit a scalar either raw or JSON-quoted */ }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      throw new Error(`pulls/files response item ${index + 1} is not valid base64`);
    }
    let item;
    try {
      item = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    } catch (error) {
      throw new Error(`pulls/files response item ${index + 1} is not valid JSON: ${error.message}`);
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || typeof item.filename !== 'string' || !item.filename) {
      throw new Error(`pulls/files response item ${index + 1} is missing a valid filename`);
    }
    if (item.patch !== undefined && item.patch !== null && typeof item.patch !== 'string') {
      throw new Error(`pulls/files response item ${index + 1} (${item.filename}) has invalid patch type`);
    }
    return item;
  });
}

function buildDiffIndexFromPrFiles(prFiles) {
  if (!Array.isArray(prFiles)) {
    throw new Error('prFiles must be an array');
  }
  const rightLinesByPath = new Map();
  const omittedPatchPaths = new Set();
  for (const [index, entry] of prFiles.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || typeof entry.filename !== 'string' || !entry.filename) {
      throw new Error(`prFiles entry ${index + 1} is missing a valid filename`);
    }
    if (entry.patch === undefined || entry.patch === null) {
      omittedPatchPaths.add(entry.filename);
      rightLinesByPath.delete(entry.filename);
      continue;
    }
    if (typeof entry.patch !== 'string') {
      throw new Error(`prFiles entry ${index + 1} (${entry.filename}) has invalid patch type`);
    }
    omittedPatchPaths.delete(entry.filename);
    rightLinesByPath.set(entry.filename, parsePatchRightLines(entry.patch));
  }
  return { rightLinesByPath, omittedPatchPaths };
}

function formatFindingHeading(finding) {
  const labels = (finding.aspects || [finding.aspect]).map(a => `[${a}]`).join('');
  const severityLabel = SEVERITY_LABELS[finding.severity] || finding.severity;
  return `${labels} ${severityLabel}: ${finding.summary}`;
}

function formatFindingBody(finding, marker) {
  const lines = [formatFindingHeading(finding), `判定根拠: ${finding.severity_rationale}`, '', finding.body];
  if (marker) lines.push('', marker);
  return lines.join('\n');
}

function formatFileFinding({ finding, status, resolved_line }, marker) {
  const reason = status === OUTSIDE_PR_STATUS
    ? `このPRで変更していないファイル（${finding.path}）への指摘のため、PR全体へのコメントとして投稿しました（${status}）。`
    : `位置に結び付けられなかったため、ファイル単位で投稿しました（${status}）。`;
  const lines = [
    formatFindingBody(finding),
    '',
    reason,
  ];
  if (resolved_line !== undefined) lines.push(`アンカー解決行: ${resolved_line}`);
  if (marker) lines.push('', marker);
  return lines.join('\n');
}

function formatFinalReviewBody({ posted, unresolved, rejected }) {
  const prLevel = unresolved.filter((item) => item.status === OUTSIDE_PR_STATUS).length;
  const lines = [
    `Review Manager completed.`,
    `Posted inline findings: ${posted.length}`,
    `Posted file-level findings: ${unresolved.length - prLevel}`,
    `Rejected malformed findings: ${rejected.length}`,
  ];
  if (prLevel > 0) lines.splice(3, 0, `Posted PR-level findings: ${prLevel}`);
  if (posted.length === 0 && unresolved.length === 0 && rejected.length === 0) {
    lines.push('');
    lines.push('3観点とも機械的な指摘なし。');
  }
  return lines.join('\n');
}

function assertZeroExit(commandDesc, result) {
  if (!result) {
    throw new Error(`${commandDesc} failed: no spawn result`);
  }
  if (result.status === 0 && !result.error && !result.signal) {
    return;
  }
  const parts = [`status=${result.status ?? 'null'}`];
  if (result.signal) parts.push(`signal=${result.signal}`);
  if (result.error && result.error.message) parts.push(`error=${result.error.message}`);
  const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
  if (stderr) {
    parts.push(`stderr=${stderr}`);
  } else if (!result.error && !result.signal) {
    const stdoutDetail = ghErrorDetail(result, { includeStdout: true, fallback: '' });
    if (stdoutDetail) parts.push(`stdout=${stdoutDetail}`);
  }
  throw new Error(`${commandDesc} failed: ${parts.join(', ')}`);
}

function runRequired(command, args, opts = {}, spawnFn = spawnSync) {
  const result = spawnFn(command, args, { encoding: 'utf8', ...opts });
  assertZeroExit(`${command} ${args.join(' ')}`, result);
  return result.stdout;
}

function loadFileAtCommit(headRefOid, filePath, cwd, spawnFn = spawnSync) {
  return runRequired('git', ['show', `${headRefOid}:${filePath}`], { cwd }, spawnFn);
}

/**
 * 長文の本文が Windows の argv 上限に当たらないよう、共有ヘルパー `ghApiWithBody`（`-F body=@-` + stdin + 共通 timeout）へ委譲する。
 */
function postGhApiWithBody(endpoint, body, extraArgs, spawnFn = spawnSync) {
  const result = ghApiWithBody(endpoint, body, extraArgs, { spawnSyncFn: spawnFn });
  assertZeroExit(`gh api ${endpoint} -X POST -F body=@-${extraArgs.length ? ` ${extraArgs.join(' ')}` : ''}`, result);
}

function postInlineComment(payload, finding, spawnFn = spawnSync) {
  postGhApiWithBody(
    `repos/${payload.repo}/pulls/${payload.pr}/comments`,
    formatFindingBody(finding, finding.review_finding_marker),
    [
      '-f', `commit_id=${payload.headRefOid}`,
      '-f', `path=${finding.path}`,
      '-F', `line=${finding.resolved_line}`,
      '-f', 'side=RIGHT',
    ],
    spawnFn
  );
}

function postFileComment(payload, item, spawnFn = spawnSync) {
  postGhApiWithBody(
    `repos/${payload.repo}/pulls/${payload.pr}/comments`,
    formatFileFinding(item, item.finding.review_finding_marker),
    [
      '-f', `commit_id=${payload.headRefOid}`,
      '-f', `path=${item.finding.path}`,
      '-f', 'subject_type=file',
    ],
    spawnFn
  );
}

// PRで変更していないファイルには、行にもファイルにもレビューコメントを付けられない（GitHub が 422 で拒否する）。
// その指摘は PR 全体へのコメント（Issue コメント API）として投稿する。
function postPrLevelComment(payload, item, spawnFn = spawnSync) {
  postGhApiWithBody(
    `repos/${payload.repo}/issues/${payload.pr}/comments`,
    formatFileFinding(item, item.finding.review_finding_marker),
    [],
    spawnFn
  );
}

function postFinalReview(payload, body, spawnFn = spawnSync) {
  postGhApiWithBody(
    `repos/${payload.repo}/pulls/${payload.pr}/reviews`,
    body,
    ['-f', 'event=COMMENT'],
    spawnFn
  );
}

function fetchPrFiles(payload, targetPaths, spawnFn = spawnSync, maxFilterLength = MAX_PULL_FILES_JQ_FILTER_LENGTH) {
  const uniquePaths = [...new Set(targetPaths)];
  const batches = partitionTargetPathsForJq(uniquePaths, maxFilterLength);
  const files = [];
  for (const batch of batches) {
    const jqFilter = buildPullFilesJqFilter(batch);
    const stdout = runRequired(
      'gh',
      [
        'api',
        '--method', 'GET',
        `repos/${payload.repo}/pulls/${payload.pr}/files`,
        '-f', 'per_page=100',
        '--paginate',
        '--jq', jqFilter,
      ],
      {},
      spawnFn
    );
    files.push(...decodePrFilesBase64Lines(stdout));
  }
  return files;
}

function processFindings(payload, options = {}) {
  const payloadValidation = validatePayload(payload);
  if (!payloadValidation.ok) {
    throw new Error(payloadValidation.errors.join('; '));
  }

  const rejected = [];
  const candidates = [];
  for (const [index, finding] of payload.findings.entries()) {
    const errors = validateFinding(finding);
    if (errors.length) rejected.push({ finding, errors });
    else candidates.push({ finding, finding_number: index + 1 });
  }

  const spawnFn = options.spawnFn || spawnSync;
  const targetPaths = [...new Set(candidates.map(({ finding }) => finding.path))];
  // 取得・デコード失敗は候補単位の file_unavailable / diff_outside_anchor へ落とさず例外として失敗させる。
  const prFiles = options.prFiles !== undefined
    ? options.prFiles
    : (targetPaths.length > 0 ? fetchPrFiles(payload, targetPaths, spawnFn) : []);
  const { rightLinesByPath, omittedPatchPaths } = buildDiffIndexFromPrFiles(prFiles);
  const cwd = options.cwd || process.cwd();
  const resolved = [];
  const unresolved = [];

  const fileCache = new Map();
  for (const { finding, finding_number } of candidates) {
    if (!rightLinesByPath.has(finding.path) && !omittedPatchPaths.has(finding.path)) {
      unresolved.push({ finding, status: OUTSIDE_PR_STATUS, finding_number });
      continue;
    }
    try {
      if (!fileCache.has(finding.path)) {
        fileCache.set(finding.path, options.files?.[finding.path] ?? loadFileAtCommit(payload.headRefOid, finding.path, cwd, spawnFn));
      }
      const lineResult = resolveLineAnchor(fileCache.get(finding.path), finding);
      if (lineResult.status !== 'resolved') {
        unresolved.push({ finding, status: lineResult.status, finding_number });
        continue;
      }
      if (omittedPatchPaths.has(finding.path)) {
        unresolved.push({ finding, status: 'patch_unavailable', resolved_line: lineResult.line, finding_number });
        continue;
      }
      if (!isLineInDiff(rightLinesByPath, finding.path, lineResult.line)) {
        unresolved.push({ finding, status: 'diff_outside_anchor', resolved_line: lineResult.line, finding_number });
        continue;
      }
      resolved.push({ ...finding, resolved_line: lineResult.line, finding_number });
    } catch (e) {
      unresolved.push({ finding, status: 'file_unavailable', error: e.message, finding_number });
    }
  }

  return {
    posted: resolved,
    unresolved,
    rejected,
  };
}

// 最終レビュー本文は、行／ファイル単位の finding スレッドをすべて投稿した後にだけ投稿される。
// resultMarker を渡したときは末尾に掲載の印を付ける（finalize-issue.js が掲載を照合する）。
function buildFinalReviewBody(result, resultMarker) {
  const body = formatFinalReviewBody(result);
  return resultMarker ? `${body}\n\n${resultMarker}` : body;
}

function publish(payload, options = {}) {
  const result = processFindings(payload, options);
  if (!options.dryRun) {
    const postInline = options.postInlineReviewFn || postInlineComment;
    const postFile = options.postFileReviewFn || postFileComment;
    const postPrLevel = options.postPrLevelReviewFn || postPrLevelComment;
    const postFinal = options.postFinalReviewFn || postFinalReview;
    // finding マーカーの次の行に、レビューした HEAD・path・line_anchor・観点のマーカーを置く
    // （再レビューで前回の指摘をスレッドから組み立てるため。review-threads.js prior-findings）。
    const withMarker = (finding, findingNumber = finding.finding_number) => options.artifactBytes
      ? {
        ...finding,
        review_finding_marker: [
          reviewFindingMarker(payload.pr, options.artifactBytes, findingNumber),
          reviewFindingAnchorMarker({
            headRefOid: payload.headRefOid, path: finding.path, line_anchor: finding.line_anchor, aspect: finding.aspect,
          }),
        ].join('\n'),
      }
      : finding;
    for (const finding of result.posted) postInline(payload, withMarker(finding));
    for (const item of result.unresolved) {
      const post = item.status === OUTSIDE_PR_STATUS ? postPrLevel : postFile;
      post(payload, { ...item, finding: withMarker(item.finding, item.finding_number) });
    }
    postFinal(payload, buildFinalReviewBody(result, options.resultMarker));
  }
  return result;
}

// 成果物ファイル（manager.json）を読んで投稿する。掲載の印はファイルのバイト列そのものから作る
// （JSON解析後に再直列化した値から作らない）。CLIはこの関数だけを呼ぶ。
function publishArtifactFile(artifactFile, options = {}) {
  const artifactBytes = fs.readFileSync(path.resolve(artifactFile));
  const payload = parseJsonText(artifactBytes.toString('utf8'));
  return publish(payload, {
    ...options,
    artifactBytes,
    resultMarker: reviewResultMarker(payload && payload.pr, artifactBytes),
  });
}

function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseFlags(argv, {
      flags: {},
      booleans: ['--dry-run', '--help', '-h'],
      positionals: { min: 0, max: 1 },
    });
  } catch (error) {
    if (error.name !== 'ArgsValidationError') throw error;
    if (error.helpRequested) return { mode: 'help' };
    throw new Error(error.errors.map((entry) => entry.message).join('; '));
  }
  if (parsed.values['--help'] || parsed.values['-h']) return { mode: 'help' };
  if (parsed.rest.length !== 1) throw new Error('findings-json を1つ指定してください');
  return { mode: 'run', file: parsed.rest[0], dryRun: Boolean(parsed.values['--dry-run']) };
}

module.exports = {
  validatePayload,
  validateFinding,
  resolveLineAnchor,
  parsePatchRightLines,
  parseRightLinesByPath,
  isLineInDiff,
  buildPullFilesJqFilter,
  partitionTargetPathsForJq,
  decodePrFilesBase64Lines,
  buildDiffIndexFromPrFiles,
  fetchPrFiles,
  formatFindingHeading,
  formatFindingBody,
  formatFileFinding,
  formatFinalReviewBody,
  buildFinalReviewBody,
  processFindings,
  publish,
  publishArtifactFile,
  postInlineComment,
  postFileComment,
  postPrLevelComment,
  OUTSIDE_PR_STATUS,
  postFinalReview,
  assertZeroExit,
  parseArgs,
  USAGE,
};

if (require.main === module) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.mode === 'help') {
      console.log(USAGE);
      process.exit(0);
    }
    const result = publishArtifactFile(args.file, { dryRun: args.dryRun });
    if (args.dryRun) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (e) {
    console.error(`review-publisher: ${e.message}`);
    console.error(USAGE);
    process.exit(1);
  }
}
