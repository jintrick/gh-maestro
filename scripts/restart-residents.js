#!/usr/bin/env node
'use strict';

// restart-residents.js — install後の常駐を一括で入れ替えるCLI。

const { parseFlags, resolveWorkspace } = require('./shared/workspace');
const { restartResidents, sessionRestartReason, formatResidentResult, formatStatusPaneResult } = require('./shared/restart-residents');

const USAGE = `restart-residents.js — 常駐プロセスを現行コードへ入れ替える

Usage:
  node restart-residents.js [--workspace <path>] [--restart-status-pane]

Options:
  --workspace <path>  ワークスペース（省略時は GH_MAESTRO_WORKSPACE env または
                      CWDからの .gh-maestro/ 上方探索で解決）
  --restart-status-pane 対象の窓から監視ペインを現行worker-status.jsで張り直す。記録socketの
                      消滅を確実に判定できる場合は旧接続先を閉じず、現在環境へrebindする。
  --help, -h          このヘルプを表示する

対象:
  msg-poll.js（orchestrator。plugin monitor はPR監視も行う）と、
  旧PR監視（poll-pr-monitor.js / poll-pr.js / poll-reviews.js）のregistry
  旧版の worker-supervisor.js（inbox-supervisor.js）は検出だけ行い、停止しない。
  稼働中の場合は、--plugin-monitor の無い msg-poll.js も停止しない。
  --restart-status-pane指定時は、status-pane registryに記録された監視ペインも対象。
  旧socketの消滅を確実に判定できない、または現在環境を取得できない場合は、registryを保持して停止する。

Output (stdout):
  RESIDENT script=<name> status=plugin-managed|monitor-required|not-running|session-restart-required|failed ...
  STATUS_PANE status=replaced|not-running|unavailable|failed oldPaneId=<id> newPaneId=<id> verified=<bool>
  MONITOR_REATTACH_REQUIRED script=<name> command=<command>
  SESSION_RESTART_REQUIRED workspace=<path> reason=<理由>
                      旧版の配送常駐、plugin 管理の msg-poll.js、または旧PR監視を検出したときに出力する。
                      そのワークスペースのセッションを起動し直すと現行コードになる。
                      終了コードには影響しない。
  旧形式の受信監視は停止後にdetached起動せず、上記の再接続指示を実行する。
  --plugin-monitorを含む現行endpoint常駐はplugin monitorが管理するため停止・再起動しない。
  旧PR監視は停止せず、対話型セッションの再起動を要求する。

副作用:
  PIDとOS資源参照の同一性を確認できた対象だけを停止する。常駐は起動せず、旧形式の
  受信監視はMonitorからの再接続を、旧PR監視はセッションの再起動を要求する。
  registryの読み取り・停止に失敗した場合は、未確認のプロセスを削除せず終了コード1を返す。`;

/**
 * CLIを実行する。
 *
 * @param {string[]} [argv]
 * @param {object} [opts] テスト用依存注入
 * @returns {{code:number, lines:string[], errLines:string[]}}
 */
function main(argv = process.argv.slice(2), opts = {}) {
  const lines = [];
  const errLines = [];
  let values;
  try {
    ({ values } = parseFlags(argv, {
      flags: { '--workspace': {} },
      booleans: ['--help', '-h', '--restart-status-pane'],
      positionals: { min: 0, max: 0 },
    }));
  } catch (err) {
    if (err.name !== 'ArgsValidationError') throw err;
    if (err.helpRequested) return { code: 0, lines: [USAGE], errLines: [] };
    for (const item of err.errors) errLines.push(`restart-residents: ${item.message}`);
    errLines.push(USAGE);
    return { code: 1, lines, errLines };
  }

  if (values['--help'] || values['-h']) return { code: 0, lines: [USAGE], errLines };

  const workspace = resolveWorkspace(values['--workspace']);
  if (!workspace) {
    errLines.push('restart-residents: ワークスペースを解決できません。--workspace を指定するか、.gh-maestro/ のあるディレクトリで実行してください。');
    return { code: 1, lines, errLines };
  }

  let result;
  try {
    result = restartResidents(workspace, {
      scriptsPath: opts.scriptsPath || __dirname,
      hooks: opts.hooks,
      maxAttempts: opts.maxAttempts,
      waitMs: opts.waitMs,
      restartStatusPane: values['--restart-status-pane'] === true,
      runStatusPaneCommandFn: opts.runStatusPaneCommandFn,
      loadStatusPaneFn: opts.loadStatusPaneFn,
      statusPaneConfirmAttempts: opts.statusPaneConfirmAttempts,
      statusPaneWaitMs: opts.statusPaneWaitMs,
      statusPaneSleepFn: opts.statusPaneSleepFn,
    });
  } catch (e) {
    errLines.push(`restart-residents: ${e.message}`);
    return { code: 1, lines, errLines };
  }

  for (const resident of result.results) {
    lines.push(formatResidentResult(resident));
    const monitorCommands = resident.commands || [];
    if (resident.monitorRequired) {
      for (const command of monitorCommands) {
        lines.push(`MONITOR_REATTACH_REQUIRED script=${resident.monitorScript || resident.script} command=${command}`);
      }
    }
  }
  const restartReason = sessionRestartReason(result.results);
  if (restartReason) lines.push(`SESSION_RESTART_REQUIRED workspace=${workspace} reason=${restartReason}`);
  if (result.statusPane) lines.push(formatStatusPaneResult(result.statusPane));
  for (const error of result.errors) errLines.push(`restart-residents: ${error}`);

  return { code: result.errors.length > 0 ? 1 : 0, lines, errLines };
}

function writeResult(result, stdout = process.stdout, stderr = process.stderr) {
  for (const line of result.errLines) stderr.write(line + '\n');
  for (const line of result.lines) stdout.write(line + '\n');
  return result.code;
}

module.exports = { main, USAGE, writeResult };

if (require.main === module) {
  const result = main();
  process.exitCode = writeResult(result);
}
