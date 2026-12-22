'use strict';
// issue-comment-snapshot.js — 1回の巡回で Issue のコメントを1回だけ取得し、
// orchestrator への通知と各ワーカーへの配送が同じ結果を使うための部品。
//
// require されるだけのモジュール（CLIエントリポイントなし）のため --help 対象外
// （skill-asset-help ルール準拠）。

const { parseCommentsResponse } = require('./gh-comments');

/** ISO8601 時刻に deltaSec 秒を足して秒精度で返す。解析できなければ null。 */
function addSeconds(iso, deltaSec) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + deltaSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * 取得の要求を Issue ごとにまとめる。since が null（開始点なし）の要求が1つでもあれば全件。
 * @param {Map<string,string|null>} requirements
 */
function addRequirement(requirements, issue, since) {
  const key = String(issue);
  const value = typeof since === 'string' && Number.isFinite(Date.parse(since)) ? since : null;
  if (!requirements.has(key)) {
    requirements.set(key, value);
    return;
  }
  const current = requirements.get(key);
  if (current === null) return;
  if (value === null || Date.parse(value) < Date.parse(current)) requirements.set(key, value);
}

/**
 * 1人で取得したときと同じ集合に絞る。REST の since は更新時刻で絞るため updated_at を見る。
 * 時刻の無いコメントは落とさず、受け手の判定に任せる。
 */
function filterSince(comments, since) {
  const from = since ? Date.parse(since) : NaN;
  if (!Number.isFinite(from)) return comments;
  return comments.filter((comment) => {
    const at = Date.parse(comment.updated_at || comment.created_at);
    return !Number.isFinite(at) || at >= from;
  });
}

/**
 * @param {object} params
 * @param {string} params.repo
 * @param {Map<string,string|null>} params.requirements
 * @param {(repo:string, issue:string, since:string|null, opts:object)=>object} params.fetch
 * @param {object} [params.callOpts]
 * @returns {Map<string,{ok:true,comments:object[],truncated:boolean}|{ok:false,error:string}>}
 */
function fetchSnapshot({ repo, requirements, fetch, callOpts = {} }) {
  const snapshot = new Map();
  for (const [issue, since] of requirements) {
    const fetchSince = since ? addSeconds(since, -1) : null;
    let entry;
    try {
      const result = fetch(repo, issue, fetchSince, callOpts);
      if (!result || result.status !== 0) {
        entry = {
          ok: false,
          error: result?.error?.code === 'ETIMEDOUT'
            ? `gh api タイムアウト (issue ${issue})`
            : `gh api エラー (issue ${issue}): ${result?.stderr || result?.error?.message || '(empty)'}`,
        };
      } else {
        let comments;
        try {
          comments = parseCommentsResponse(result.stdout);
        } catch {
          comments = undefined;
        }
        if (comments === undefined) entry = { ok: false, error: `JSON parse エラー (issue ${issue})` };
        else if (comments === null) entry = { ok: false, error: `gh api の応答が配列ではありません (issue ${issue})` };
        else entry = { ok: true, comments, truncated: result.truncated === true };
      }
    } catch (error) {
      entry = { ok: false, error: `コメントの取得に失敗しました (issue ${issue}): ${error.message}` };
    }
    snapshot.set(issue, entry);
  }
  return snapshot;
}

module.exports = { addSeconds, addRequirement, filterSince, fetchSnapshot };
