'use strict';
// plugin-monitor.js — orchestrator の plugin monitor で、受信監視（配送を含む）と PR 監視を
// 1つのプロセスで動かす。片方の例外がもう片方を止めないように、ここで受け止める。
//
// require されるだけのモジュール（CLIエントリポイントなし）のため --help 対象外
// （skill-asset-help ルール準拠）。

const { takeOverPrMonitor, runPrMonitor } = require('../poll-pr-monitor');
const { formatResidentNotification } = require('./resident-audit');

const PR_SOURCE = 'poll-pr-monitor.js';
const INBOX_SOURCE = 'msg-poll.js';

/**
 * PR監視を引き継いでから受信の巡回を始め、引き継げた場合は PR 監視のループも始める。
 *
 * ここで出す通知は監査キューを通さず writeOut へ直接出す（キューの読み書きが壊れていても届く）。
 *
 * @param {object} params
 * @param {string} params.workspace
 * @param {() => void} params.scan 受信の巡回1回分
 * @param {number} params.intervalMs 受信の巡回間隔
 * @param {(line:string) => void} params.writeOut 改行なしの1行を出力する
 * @param {string|null} [params.previousStopError] 旧 monitor のツリーを停止できなかった理由。
 *   指定されたら PR 監視を始めない
 * @param {object} [deps] テスト用。prDeps は PR 監視の2関数へ渡す
 * @returns {{ stop: () => Promise<void> }}
 */
function runPluginMonitor({ workspace, scan, intervalMs, writeOut, previousStopError = null }, deps = {}) {
  const takeOverFn = deps.takeOverPrMonitorFn || takeOverPrMonitor;
  const runPrFn = deps.runPrMonitorFn || runPrMonitor;
  const setIntervalFn = deps.setIntervalFn || setInterval;
  const clearIntervalFn = deps.clearIntervalFn || clearInterval;
  const notify = (source, body) => writeOut(formatResidentNotification(source, body));

  let prReady = false;
  try {
    if (previousStopError) throw new Error(previousStopError);
    takeOverFn(workspace, deps.prDeps);
    prReady = true;
  } catch (error) {
    notify(PR_SOURCE, `PR監視の引き継ぎに失敗したため、PR監視を開始しません: ${error.message}`);
  }

  // 同じ例外は、一度成功するまで重ねて通知しない。
  let reportedScanError = null;
  const tick = () => {
    try {
      scan();
      reportedScanError = null;
    } catch (error) {
      if (reportedScanError === error.message) return;
      reportedScanError = error.message;
      notify(INBOX_SOURCE, `受信監視の巡回で例外が発生しました: ${error.message}`);
    }
  };
  tick();
  const timer = setIntervalFn(tick, intervalMs);

  const controller = new AbortController();
  const prDone = prReady
    ? Promise.resolve()
      .then(() => runPrFn({ workspace, signal: controller.signal }, deps.prDeps))
      .catch((error) => notify(PR_SOURCE, `PR監視が停止しました: ${error.message}`))
    : Promise.resolve();

  return {
    stop() {
      clearIntervalFn(timer);
      controller.abort();
      return prDone.then(() => {});
    },
  };
}

module.exports = { runPluginMonitor };
