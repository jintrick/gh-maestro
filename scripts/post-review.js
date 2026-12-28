#!/usr/bin/env node
// Usage: node post-review.js <PR> <json-file>
'use strict';

const { spawnSync } = require('child_process');
const { resolveRepo, ghRepoView } = require('./shared/repo');

const USAGE = `post-review.js — レビュー結果(JSON)を GitHub PR レビューとして投稿する

Usage: node post-review.js <PR> <json-file>

Arguments:
  <PR>         投稿先の PR 番号
  <json-file>  GitHub の pulls/{pr}/reviews API に渡す JSON ファイルのパス

リポジトリは gh repo view から自動解決する。`;

// CLI として実行されたときだけ動く。このスクリプトは GitHub へレビューを投稿するため、
// require されただけで外向きの副作用が起きてはならない。
// （install.js と同じイディオム。CommonJS のモジュールスコープでは top-level return が使える）
if (require.main !== module) return;

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
const [pr, file] = argv;

if (!pr || !file) {
  console.error(USAGE);
  process.exit(1);
}

const resolved = resolveRepo({ cwd: process.cwd() }, { ghRepoViewFn: (opts) => ghRepoView(opts, spawnSync) });
if (!resolved.ok) {
  console.error(`Error: could not determine repo from gh repo view: ${resolved.error}`);
  process.exit(1);
}
const repo = resolved.repo;

const result = spawnSync('gh', ['api', `repos/${repo}/pulls/${pr}/reviews`, '--input', file],
  { encoding: 'utf8', stdio: 'inherit' });

process.exit(result.status ?? 0);
