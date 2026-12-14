#!/usr/bin/env node
'use strict';

// gh-maestro plugin の SessionStart（matcher: compact）hook から呼ばれる。
// コンパクション後の orchestrator に、手順書を読み込み直させる。

const fs = require('fs');
const path = require('path');
const { parseFlags } = require('./shared/workspace');
const { parseHookInput, resolveOrchestratorWorkspace } = require('./orchestrator-stop-hook');

const USAGE = `orchestrator-compact-hook.js — コンパクション後に orchestrator へ手順書の再読込を指示するhook

Usage:
  node orchestrator-compact-hook.js            SessionStart（compact）hook
  node orchestrator-compact-hook.js --help | -h

hook の入力JSON（session_id, cwd）を標準入力から読む（TTYならエラー）。
session_id が /gh-maestro のセッション初期化で記録されたIDと一致するときだけ、
compact-reload-message.md の内容をstdoutへ出力する（SessionStart hook の stdout は
コンテキストに加わる）。一致しないとき・記録が無いときは何も出力せず終了コード0。
失敗時は終了コード1。`;

const SPEC = {
  flags: {},
  booleans: ['--help', '-h'],
  positionals: { min: 0, max: 0 },
};

const MESSAGE_FILE = path.join(__dirname, 'compact-reload-message.md');

/**
 * @param {object} input hook入力（session_id, cwd）
 * @param {object} [deps] resolveOrchestratorWorkspace に渡す差し替え
 * @returns {string} コンテキストへ加える文。対象外のセッションなら空文字
 */
function buildCompactContext(input, deps = {}) {
  if (!resolveOrchestratorWorkspace(input, deps)) return '';
  return fs.readFileSync(MESSAGE_FILE, 'utf8');
}

function main(argv = process.argv.slice(2)) {
  try {
    const { values } = parseFlags(argv, SPEC);
    if (values['--help'] || values['-h']) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (process.stdin.isTTY) {
      throw new Error('標準入力がTTYです。hook入力のJSONをパイプで渡してください');
    }
    process.stdout.write(buildCompactContext(parseHookInput(fs.readFileSync(0, 'utf8'))));
    return 0;
  } catch (error) {
    if (error && error.helpRequested) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    process.stderr.write(`orchestrator-compact-hook: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { USAGE, buildCompactContext, main };
