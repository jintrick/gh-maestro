'use strict';

// Review Manager finding ごとに安定したスレッド識別子を作る。
// marker は manager.json の元バイト列と 1 始まりの finding 番号に結び付ける。

const crypto = require('crypto');

const MARKER_RE = /<!-- gh-maestro:review-manager-finding:v1:pr=([1-9]\d*):sha256=([a-f0-9]{64}):finding=([1-9]\d*) -->/;

function reviewFindingMarker(pr, artifactBytes, findingNumber) {
  const prNumber = String(pr);
  const number = Number(findingNumber);
  if (!/^[1-9]\d*$/.test(prNumber)) throw new Error(`invalid PR number: ${JSON.stringify(pr)}`);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`invalid finding number: ${JSON.stringify(findingNumber)}`);
  const sha256 = crypto.createHash('sha256').update(artifactBytes).digest('hex');
  return `<!-- gh-maestro:review-manager-finding:v1:pr=${prNumber}:sha256=${sha256}:finding=${number} -->`;
}

function parseReviewFindingMarker(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(MARKER_RE);
  if (!match) return null;
  return { pr: match[1], sha256: match[2], finding: Number(match[3]), marker: match[0] };
}

// 指摘をレビューした HEAD・path・line_anchor・観点（aspect）を、finding マーカーとは別の行に埋め込む。
// 観点は、同じ行の別の問題を同じ問題と取り違えないために使う（prior-findings.js の除外）。
// 再レビューで前回の指摘をスレッドから組み立てるとき（review-threads.js prior-findings）に使う。
// GitHub のスレッドからは line_anchor も、PR全体へのコメントではレビューした HEAD も取れないため。
//
// finding マーカーに欄を足さないのは、既存の照合（review-threads.js の currentReviewManagerThreads）が
// manager.json から作り直した finding マーカーと投稿本文のマーカー文字列を完全一致で突き合わせるため。
// 接頭辞 `review-manager-finding-anchor:v1:` は MARKER_RE（`review-manager-finding:v1:pr=`）に一致しない。
// 中身は標準 base64（`+/=`）にした JSON。base64url の `-` は HTML コメント内に `--` を作りうるので使わない。
const ANCHOR_MARKER_RE = /<!-- gh-maestro:review-manager-finding-anchor:v1:([A-Za-z0-9+/=]+) -->/;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function reviewFindingAnchorMarker({ headRefOid, path, line_anchor: lineAnchor, aspect }) {
  if (!isNonEmptyString(headRefOid) || !isNonEmptyString(path) || !isNonEmptyString(lineAnchor)
    || !isNonEmptyString(aspect)) {
    throw new Error('anchor marker requires non-empty headRefOid, path, line_anchor, and aspect');
  }
  const encoded = Buffer.from(JSON.stringify({ headRefOid, path, line_anchor: lineAnchor, aspect }), 'utf8').toString('base64');
  return `<!-- gh-maestro:review-manager-finding-anchor:v1:${encoded} -->`;
}

/** @returns {{headRefOid: string, path: string, line_anchor: string, aspect: string}|null} 読めないときは null */
function parseReviewFindingAnchorMarker(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(ANCHOR_MARKER_RE);
  if (!match) return null;
  let data;
  try {
    data = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || !isNonEmptyString(data.headRefOid)
    || !isNonEmptyString(data.path) || !isNonEmptyString(data.line_anchor) || !isNonEmptyString(data.aspect)) return null;
  return { headRefOid: data.headRefOid, path: data.path, line_anchor: data.line_anchor, aspect: data.aspect };
}

module.exports = {
  reviewFindingMarker,
  parseReviewFindingMarker,
  MARKER_RE,
  reviewFindingAnchorMarker,
  parseReviewFindingAnchorMarker,
  ANCHOR_MARKER_RE,
};
