#!/usr/bin/env node
'use strict';

// gh-maestro plugin の SessionStart（matcher: resume / clear）hook から呼ばれる。
// orchestrator 会話への /resume、および稼働中・settle 待機中ペインからの別会話への
// 切替（/resume <other>, /clear）を検知して待機中・稼働中 plugin monitor へ合図を書く。
// stdout には何も出力しない。

const fs = require('fs');
const { parseFlags, resolveWorkspace } = require('./shared/workspace');
const { parseHookInput, readMarkedSessionId, markerPath } = require('./orchestrator-stop-hook');
const { isWorkerIdentity } = require('./shared/resident-force-guard');
const {
  writeActivationSignal,
  readActivationSignal,
  activationSignalPath,
  readActiveMonitor,
  activeMonitorPath,
} = require('./shared/monitor-activation');

const USAGE = `orchestrator-resume-hook.js — SessionStart(resume/clear)時に監視の切替・復旧合図を書くhook

Usage:
  node orchestrator-resume-hook.js            SessionStart（resume / clear）hook
  node orchestrator-resume-hook.js --help | -h

hook の入力JSON（session_id, cwd）を標準入力から読む（TTYならエラー）。
GH_MAESTRO_WORKER がワーカー名（ヘッドレスワーカー・Review Manager 等）のときは何も書かず終了コード0。
orchestrator セッション記録が無い、または workspace を解決できないときは何も書かず終了コード0。
session_id が記録と一致するときは state: "active", reason: "resume" を書く。
一致しないときは、稼働中または settle 待機中の監視と同じペインから切り替えた場合だけ
state: "standby", reason: "switch-away" を書く（別ペインの会話は無視する）。
stdout には何も出力しない（orchestrator のコンテキストを増やさない）。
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
  const env = deps.env || process.env;
  if (isWorkerIdentity(env.GH_MAESTRO_WORKER)) return null;

  const resolveWorkspaceFn = deps.resolveWorkspaceFn || resolveWorkspace;
  const workspace = resolveWorkspaceFn(env.CLAUDE_PROJECT_DIR || input.cwd);
  if (!workspace) return null;

  const markedSessionId = readMarkedSessionId(markerPath(workspace, deps.runtimeRoot));
  if (!markedSessionId) return null;

  const paneId = env.WEZTERM_PANE || null;
  const writeSignal = deps.writeActivationSignalFn || writeActivationSignal;

  if (input.session_id === markedSessionId) {
    return writeSignal(workspace, {
      state: 'active',
      sessionId: input.session_id,
      reason: 'resume',
      paneId,
      runtimeRoot: deps.runtimeRoot,
      now: deps.now,
      randomUUID: deps.randomUUID,
    });
  }

  const readActiveFn = deps.readActiveMonitorFn || readActiveMonitor;
  const readSignalFn = deps.readActivationSignalFn || readActivationSignal;
  const matchesPane = (targetPane) => targetPane === null || targetPane === paneId;

  const activeMonitor = readActiveFn(activeMonitorPath(workspace, deps.runtimeRoot));
  const currentSignal = readSignalFn(activationSignalPath(workspace, deps.runtimeRoot));

  const isActivePane = Boolean(activeMonitor && matchesPane(activeMonitor.paneId));
  const isSettlingPane = Boolean(
    currentSignal && currentSignal.state === 'active' && matchesPane(currentSignal.paneId),
  );

  if (!isActivePane && !isSettlingPane) return null;

  return writeSignal(workspace, {
    state: 'standby',
    sessionId: input.session_id,
    reason: 'switch-away',
    paneId,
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
