'use strict';

// 監視対象を読み、PRとレビューを監視する内部モジュール。orchestrator の plugin monitor
// （msg-poll.js）が、受信監視と同じプロセスで動かす。
// 同じ generation を再試行せず、対象切替時はその世代の作業を停止する。

const fs = require('fs');
const { resolveRepo } = require('./shared/repo');
const { runPollPr, listRunningSlowRuns, isUnstartedSlowRun } = require('./poll-pr');
const { runPollReviews, pollReviewsStateFiles, validateReviewCursors } = require('./poll-reviews');
const { recordResidentNotification } = require('./shared/resident-audit');
const { killProcessTree } = require('./shared/kill-tree');
const { readPrMonitorTarget } = require('./shared/pr-monitor-target');
const { recoverOrphanedSlowRuns } = require('./poll-pr');
const processLiveness = require('./shared/process-liveness');
const { findRunningInstances } = require('./process-lifecycle');
const { POLL_PR_MONITOR_ROLE } = require('./shared/worker-lease');

const DEFAULT_INTERVAL_MS = 1000;
// PR の検出を照会する間隔と同じ。ループの間隔で照会すると、同期照会が受信監視を止め続ける。
const REPO_RETRY_MS = 30 * 1000;

function stopLegacyPrMonitors(workspace, checker = processLiveness) {
  for (const script of ['poll-pr.js', 'poll-reviews.js']) {
    const entries = findRunningInstances(workspace, { script, workerName: null, failOnReadError: true });
    for (const entry of entries) {
      const ref = checker.readRef(entry);
      const state = checker.observe(ref);
      if (state === 'unknown') throw new Error(`旧監視 PID ${entry.pid} の同一性を確認できません`);
      if (state === 'alive') killProcessTree(entry.pid, { sameGroupTreeOnly: true });
    }
  }
  for (const { pr, runKey, entry } of listRunningSlowRuns(workspace)) {
    if (isUnstartedSlowRun(entry)) continue;
    const status = checker.observe(checker.readRef(entry));
    if (status === 'unknown') throw new Error(`slow worker の生死を確認できません: PR ${pr} HEAD ${runKey}`);
    if (status === 'alive') throw new Error(`旧 slow worker が稼働中です: PR ${pr} HEAD ${runKey}`);
  }
}

/**
 * 残っている旧PR監視を止め、PR監視を始められる状態かを確かめる。
 * 独立プロセスだった旧 poll-pr-monitor.js は、その役割の endpoint で見つける。
 * 停止を確認できない、生死を判定できない、既読の記録が壊れている場合は例外を投げる。
 *
 * @param {string} workspace
 * @param {{liveness?:object, killProcessTreeFn?:Function}} [deps]
 */
function takeOverPrMonitor(workspace, deps = {}) {
  const checker = deps.liveness || processLiveness;
  const kill = deps.killProcessTreeFn || killProcessTree;
  const observed = checker.observeResource({ workspace, kind: 'resident', name: POLL_PR_MONITOR_ROLE });
  if (observed.state === 'unknown') throw new Error('旧PR監視の生死を判定できません');
  if (observed.state === 'alive') {
    const pid = observed.manifest?.pid;
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
      throw new Error('旧PR監視の所有PIDが停止対象として不正です');
    }
    kill(pid, { sameGroupTreeOnly: true });
    if (checker.waitUntilDead(observed.ref) !== 'dead') {
      throw new Error(`旧PR監視 PID ${pid} の停止を確認できません`);
    }
  }
  stopLegacyPrMonitors(workspace, checker);
  validateReviewCursors(workspace);
}

function spawnTarget(target, workspace, repo, deps = {}) {
  const controller = new AbortController();
  const writeOut = deps.writeStdoutFn || ((chunk) => process.stdout.write(chunk));
  const writeErr = deps.writeStderrFn || ((chunk) => process.stderr.write(chunk));
  const children = new Map();
  const state = { target, controller, children, done: false, exitCode: null, error: null };
  const emit = (text) => { if (!controller.signal.aborted) writeOut(text); };
  const fail = (error) => {
    if (controller.signal.aborted) return;
    state.error = error;
    controller.abort();
  };
  const sleep = (ms) => new Promise((resolve) => {
    if (controller.signal.aborted) return resolve();
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', finish);
      resolve();
    }
    controller.signal.addEventListener('abort', finish, { once: true });
  });
  const rememberChild = (child, ref) => {
    children.set(child.pid, { ref, child });
    child.once('close', () => children.delete(child.pid));
  };
  state.promise = Promise.resolve().then(async () => {
    validateReviewCursors(workspace);
    return runPollPr({
      issue: target.issue,
      repo,
      workspace,
      baseBranch: target.baseBranch,
      noReviewManager: target.noReviewManager,
      noReviewEvents: target.noReviewEvents,
    }, {
      signal: controller.signal,
      onError: fail,
      sleepFn: sleep,
      writeStdoutFn: emit,
      writeStderrFn: writeErr,
      onReviewManagerStarted: (launched) => {
        if ((deps.platform || process.platform) === 'win32') children.set(launched.pid, { ref: launched.processRef, reviewManager: true });
      },
      slowTestDeps: { onSlowChild: rememberChild },
      ...deps.runPollPrDeps,
      monitorReviewsFn: deps.monitorReviewsFn || (async (pr, reviewWorkspace, interval, onPush, options) => {
        const stateFiles = pollReviewsStateFiles(reviewWorkspace, pr);
        const result = await runPollReviews({
            pr, workspace: reviewWorkspace, intervalSec: Number(interval), noReviewEvents: options.noReviewEvents,
          }, {
            repo,
            sleepFn: sleep,
            signal: controller.signal,
            writeStdoutFn: emit,
            onPush: (headSha) => { if (!controller.signal.aborted && onPush) onPush(headSha); },
            writeStderrFn: writeErr,
            ...deps.reviewDeps,
          });
        if (result.terminalEvent) {
          for (const file of stateFiles.files) {
            try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          }
        }
        return result.exitCode;
      }),
    });
  }).then((result) => {
    state.exitCode = state.error ? 1 : result.exitCode;
  }, (error) => {
    state.error = error;
    state.exitCode = 1;
    controller.abort();
  }).finally(() => { state.done = true; });
  return state;
}

function waitForChildExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    // 同じプロセスの同期照会が期限を跨ぐと、終了済みでも期限切れのタイマーが先に動く。
    // イベントを1回処理させてから判定する。
    const timer = setTimeout(() => setImmediate(
      () => finish(child.exitCode !== null || child.signalCode !== null)), timeoutMs);
    function finish(exited) {
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      child.removeListener('close', onExit);
      resolve(exited);
    }
    function onExit() { finish(true); }
    child.once('exit', onExit);
    child.once('close', onExit);
  });
}

async function stopTarget(active, deps = {}) {
  if (!active) return;
  active.controller.abort();
  const checker = deps.liveness || processLiveness;
  const kill = deps.killProcessTreeFn || killProcessTree;
  const errors = [];
  for (const [pid, entry] of active.children) {
    if (entry.reviewManager && deps.preserveReviewManager) continue;
    const { ref, child } = entry;
    let observed = checker.observe(ref);
    if (observed === 'dead' && child && child.exitCode === null && child.signalCode === null) {
      observed = checker.waitUntilAlive(ref);
      if (observed === 'dead' && child.exitCode === null && child.signalCode === null) {
        await waitForChildExit(child, deps.childExitWaitMs ?? 100);
      }
      if (observed === 'dead' && child.exitCode === null && child.signalCode === null) {
        errors.push('PID ' + pid + ' の生存資源を確認できません');
        continue;
      }
    }
    if (observed === 'dead') continue;
    if (observed !== 'alive') {
      errors.push('PID ' + pid + ' の同一性を確認できません');
      continue;
    }
    try {
      const waitAsChild = child && (deps.platform || process.platform) !== 'win32';
      kill(pid, { sameGroupTreeOnly: true, excludeRootFromWait: Boolean(waitAsChild) });
      if (waitAsChild && !await waitForChildExit(child, deps.childExitWaitMs ?? 5000)) {
        errors.push('PID ' + pid + ' の終了を確認できません');
      }
    } catch (error) { errors.push('PID ' + pid + ': ' + error.message); }
  }
  if (errors.length) throw new Error(errors.join('; '));
  await active.promise;
}

/**
 * PR監視のループ。signal が中断されるまで監視対象を読み続け、終了時に対象を停止して回収する。
 * 呼び出し元は先に takeOverPrMonitor() を成功させておく。
 */
async function runPrMonitor({ workspace, intervalMs = DEFAULT_INTERVAL_MS, signal } = {}, deps = {}) {
  if (typeof workspace !== 'string' || workspace === '') throw new Error('poll-pr-monitor: workspace が必要です');
  const readTargetFn = deps.readTargetFn || readPrMonitorTarget;
  const sleepFn = deps.sleepFn || ((ms) => new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    }
    signal?.addEventListener('abort', finish, { once: true });
  }));
  const recoverFn = deps.recoverOrphanedSlowRunsFn || recoverOrphanedSlowRuns;
  const writeStdoutFn = deps.writeStdoutFn || ((chunk) => process.stdout.write(chunk));
  const writeStderrFn = deps.writeStderrFn || ((chunk) => process.stderr.write(chunk));
  const maxIterations = deps.maxIterations === undefined ? Infinity : deps.maxIterations;
  const resolveRepoFn = deps.resolveRepoFn || resolveRepo;
  const nowFn = deps.nowFn || Date.now;
  let active = null;
  // リポジトリを解決できず、まだ始めていない対象。完了扱いにはしない。
  let waiting = null;
  let finishedGeneration = null;
  let recoveryPending = false;
  let recoveredThisIteration = false;
  let iterations = 0;

  const recover = (emit = writeStdoutFn) => {
    recoveredThisIteration = true;
    recoveryPending = true;
    try {
      return recoverFn(workspace, { ...deps.recoveryDeps, writeStdoutFn: emit });
    } catch (error) {
      recordResidentNotification({ workspace, source: 'poll-pr-monitor.js',
        body: `slow記録の回収に失敗しました: ${error.message}` });
      recoveryPending = false;
      return [];
    }
  };
  function silentOutput() {}
  // 解決できなければ null を返し、REPO_RETRY_MS が経つまで照会しない。
  const resolveTargetRepo = (target) => {
    if (waiting?.generation !== target.generation) {
      waiting = { generation: target.generation, retryAt: 0, reportedReason: null };
    }
    if (nowFn() < waiting.retryAt) return null;
    let resolved;
    try {
      resolved = resolveRepoFn({ workspace });
    } catch (error) {
      resolved = { ok: false, error: error.message };
    }
    if (resolved.ok) {
      waiting = null;
      return resolved.repo;
    }
    waiting.retryAt = nowFn() + REPO_RETRY_MS;
    if (waiting.reportedReason !== resolved.error) {
      recordResidentNotification({ workspace, source: 'poll-pr-monitor.js', issue: target.issue,
        body: `リポジトリを解決できないためPR監視を始められません。解決できしだい自動で始めます: ${resolved.error}` });
      waiting.reportedReason = resolved.error;
    }
    return null;
  };
  const stopActive = async (preserveReviewManager = false) => {
    if (!active) return;
    const old = active;
    const existingError = old.error;
    active = null;
    finishedGeneration = old.target.generation;
    try {
      await stopTarget(old, { ...deps, writeStderrFn, preserveReviewManager });
    } catch (error) {
      recordResidentNotification({ workspace, source: 'poll-pr-monitor.js', issue: old.target.issue,
        body: `PR監視の停止を確認できません: ${error.message}` });
    }
    if (!existingError && old.error) {
      recordResidentNotification({ workspace, source: 'poll-pr-monitor.js', issue: old.target.issue,
        body: `PR監視の停止中にエラーが発生しました: ${old.error.message}` });
    }
    recover(silentOutput);
  };

  try {
    while (!signal?.aborted && iterations < maxIterations) {
      iterations += 1;
      recoveredThisIteration = false;

      const target = readTargetFn(workspace);
      if (!target) {
        waiting = null;
        await stopActive();
        if (recoveryPending && !recoveredThisIteration) recover(silentOutput);
        await sleepFn(intervalMs);
        continue;
      }

      if (active && active.target.generation !== target.generation) {
        await stopActive();
      }
      if (active && active.error) {
        const failed = active;
        recordResidentNotification({ workspace, source: 'poll-pr-monitor.js', issue: failed.target.issue,
          body: `PR監視が停止しました: ${failed.error.message}` });
        await stopActive(true);
      }
      if (active && active.done) {
        if (active.exitCode !== 0) {
          recordResidentNotification({ workspace, source: 'poll-pr-monitor.js', issue: active.target.issue,
            body: `PR監視が停止しました: ${active.error?.message || 'unknown error'}` });
          writeStderrFn(
            `poll-pr-monitor: PR監視が終了しました（code=${active.exitCode}; generation=${active.target.generation}）。` +
            '同じtargetでは自動再試行しません。\n'
          );
        }
        finishedGeneration = active.target.generation;
        active = null;
        recover();
      }
      if (!active && finishedGeneration !== target.generation) {
        const repo = resolveTargetRepo(target);
        if (repo) {
          try {
            active = spawnTarget(target, workspace, repo, { ...deps, writeStdoutFn, writeStderrFn });
          } catch (error) {
            writeStderrFn(`poll-pr-monitor: PR監視の開始に失敗しました: ${error.message}\n`);
            finishedGeneration = target.generation;
          }
        }
      }
      if (!active && recoveryPending && !recoveredThisIteration) recover(silentOutput);
      await sleepFn(intervalMs);
    }
  } finally {
    if (active) await stopActive();
  }
  return { exitCode: 0, reason: signal?.aborted ? 'stopped' : 'test-limit' };
}

module.exports = {
  takeOverPrMonitor,
  spawnTarget,
  stopTarget,
  runPrMonitor,
};
