'use strict';
// message-marker.js — メッセージ本文の1行目にある gh-maestro マーカーを読む。
//
// require されるだけのモジュール（CLIエントリポイントなし）のため --help 対象外
// （skill-asset-help ルール準拠）。

const MARKER_RE = /^<!--\s*gh-maestro\s+(\{.*\})\s*-->/;

/**
 * @param {string} body コメント本文
 * @returns {object|null} `to` が文字列のマーカー。無い・解析できないときは null
 */
function parseMarker(body) {
  if (!body) return null;
  const firstLine = body.split('\n')[0];
  const m = firstLine.match(MARKER_RE);
  if (!m) return null;
  try {
    const meta = JSON.parse(m[1]);
    if (meta && typeof meta.to === 'string') {
      return meta;
    }
    return null;
  } catch {
    return null;
  }
}

module.exports = { MARKER_RE, parseMarker };
