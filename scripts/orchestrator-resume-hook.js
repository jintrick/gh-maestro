#!/usr/bin/env node
'use strict';

// gh-maestro plugin の SessionStart（matcher: resume）hook から呼ばれる。
// 起動済みの Claude Code の中で /resume したとき、戻した会話が orchestrator なら
// 待機中の plugin monitor へ復旧シグナルを書く。stdout には何も出さない。

const fs = require('fs');
const { parseFlags } = require('./shared/workspace');
const { parseHookInput, resolveOrchestratorWorkspace } = require('./orchestrator-stop-hook');
const { writeActivationSignal } = require('./shared/monitor-activation');

const USAGE = `orchestrator-resume-hook.js — /resume 時に orchestrator の監視復旧シグナルを書くhook

Usage:
  node orchestrator-resume-hook.js            SessionStart（resume）hook
  node orchestrator-resume-hook.js --help | -h

hook の入力JSON（session_id, cwd）を標準入力から読む（TTYならエラー）。
session_id が /gh-maestro のセッション初期化で記録されたIDと一致するときだけ、
runtime 領域の orchestrator-monitor-activation.json へ復旧シグナル（reason: "resume"）を書く。
stdout には何も出力しない（orchestrator のコンテキストを増やさない）。
一致しないとき・記録が無いとき・workspace を解決できないときは何もせず終了コード0。
記録ファイルが破損している場合や入力不正時は修復せず終了コード1。`;

const SPEC = {
  flags: {},
  booleans: ['--help', '-h'],
  positionals: { min: 0, max: 0 },
};

/**
 * @param {object} input hook入力（session_id, cwd）
 * @param {object} [deps]
 * @returns {object|null} 書き込んだシグナル。対象外なら null
 */
function runResumeHook(input, deps = {}) {
  const workspace = resolveOrchestratorWorkspace(input, deps);
  if (!workspace) return null;
  const env = deps.env || process.env;
  const writeSignal = deps.writeActivationSignalFn || writeActivationSignal;
  return writeSignal(workspace, {
    sessionId: input.session_id,
    reason: 'resume',
    paneId: env.WEZTERM_PANE || null,
    runtimeRoot: deps.runtimeRoot,
    now: deps.now,
    randomUUID: deps.randomUUID,
  });
}

function main(argv = process.argv.slice(2), deps = {}) {
  const writeStdout = deps.writeStdoutFn || ((v) => process.stdout.write(v));
  const writeStderr = deps.writeStderrFn || ((v) => process.stderr.write(v));
  const isStdinTTY = deps.isStdinTTY || (() => process.stdin.isTTY);
  const readStdin = deps.readStdinFn || (() => fs.readFileSync(0, 'utf8'));

  try {
    const { values } = parseFlags(argv, SPEC);
    if (values['--help'] || values['-h']) {
      writeStdout(`${USAGE}\n`);
      return 0;
    }
    if (isStdinTTY()) {
      throw new Error('標準入力がTTYです。hook入力のJSONをパイプで渡してください');
    }
    const input = parseHookInput(readStdin());
    runResumeHook(input, deps);
    return 0;
  } catch (error) {
    if (error && error.helpRequested) {
      writeStdout(`${USAGE}\n`);
      return 0;
    }
    writeStderr(`orchestrator-resume-hook: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { USAGE, runResumeHook, main };
