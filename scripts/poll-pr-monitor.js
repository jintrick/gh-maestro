#!/usr/bin/env node
'use strict';

// plugin monitor が監視対象を読み、PRとレビューを同じプロセスで監視する。
// 同じ generation を再試行せず、対象切替時はその世代の作業を停止する。

const fs = require('fs');
const { resolveRepo } = require('./shared/repo');
const { runPollPr, listRunningSlowRuns, isUnstartedSlowRun } = require('./poll-pr');
const { runPollReviews, pollReviewsStateFiles, validateReviewCursors } = require('./poll-reviews');
const { recordResidentNotification } = require('./shared/resident-audit');
const { killProcessTree } = require('./shared/kill-tree');
const { resolveWorkspace, parseFlags } = require('./shared/workspace');
const { readPrMonitorTarget } = require('./shared/pr-monitor-target');
const { recoverOrphanedSlowRuns } = require('./poll-pr');
const processLiveness = require('./shared/process-liveness');
const {
  findRunningInstances,
  registerProcess,
  unregisterProcess,
} = require('./process-lifecycle');
const {
  acquireResidentLease,
  POLL_PR_MONITOR_ROLE,
} = require('./shared/worker-lease');

const DEFAULT_INTERVAL_MS = 1000;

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

const USAGE = `poll-pr-monitor.js — plugin monitor の固定コマンド（通常は直接起動しない）

Usage: node poll-pr-monitor.js --plugin-monitor --workspace <path>

Options:
  --plugin-monitor      plugin monitor からの起動を明示する
  --workspace <path>    ワークスペースパス
  --help, -h            このヘルプを表示する`;

function spawnTarget(target, workspace, deps = {}) {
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
    const resolved = (deps.resolveRepoFn || resolveRepo)({ workspace });
    if (!resolved.ok) throw new Error(resolved.error);
    return runPollPr({
      issue: target.issue,
      repo: resolved.repo,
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
            repo: resolved.repo,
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
    const timer = setTimeout(() => finish(false), timeoutMs);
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

async function runPrMonitor({ workspace, intervalMs = DEFAULT_INTERVAL_MS, pluginMonitor = false } = {}, deps = {}) {
  if (typeof workspace !== 'string' || workspace === '') throw new Error('poll-pr-monitor: workspace が必要です');
  const readTargetFn = deps.readTargetFn || readPrMonitorTarget;
  const sleepFn = deps.sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const recoverFn = deps.recoverOrphanedSlowRunsFn || recoverOrphanedSlowRuns;
  const writeStdoutFn = deps.writeStdoutFn || ((chunk) => process.stdout.write(chunk));
  const writeStderrFn = deps.writeStderrFn || ((chunk) => process.stderr.write(chunk));
  const maxIterations = deps.maxIterations === undefined ? Infinity : deps.maxIterations;
  const checker = deps.liveness || processLiveness;
  let residentLease = null;
  let residentIdentity = null;
  let registered = false;
  if (pluginMonitor) {
    residentIdentity = checker.prepareSelf({ workspace, kind: 'resident', name: POLL_PR_MONITOR_ROLE });
    try {
      const targets = () => findRunningInstances(workspace, {
        script: 'poll-pr-monitor.js', workerName: null, failOnReadError: true,
      });
      residentLease = acquireResidentLease({
        workspace,
        role: POLL_PR_MONITOR_ROLE,
        handoff: true,
        takeover: true,
        strictTreeStop: true,
        beforeClaim: () => {
          stopLegacyPrMonitors(workspace, checker);
          validateReviewCursors(workspace);
        },
        handoffStopTargets: targets,
        processRef: residentIdentity,
      });
      if (!residentLease.acquired) {
        throw new Error(`role "${POLL_PR_MONITOR_ROLE}" を引き継げませんでした (${residentLease.reason})`);
      }
      registerProcess(workspace, {
        processRef: residentIdentity,
        script: 'poll-pr-monitor.js',
        args: process.argv.slice(2),
        pluginMonitor: true,
      });
      registered = true;
    } catch (error) {
      if (residentLease && typeof residentLease.release === 'function') residentLease.release();
      try {
        recordResidentNotification({ workspace, source: 'poll-pr-monitor.js', body: `PR監視の引き継ぎに失敗しました: ${error.message}` });
      } catch (auditError) {
        writeStderrFn(`poll-pr-monitor: 引き継ぎ失敗の通知を記録できません: ${auditError.message}\n`);
      }
      throw error;
    }
  }
  let active = null;
  let finishedGeneration = null;
  let stopping = false;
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

  const onSignal = () => { stopping = true; };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    while (!stopping && iterations < maxIterations) {
      iterations += 1;
      recoveredThisIteration = false;

      const target = readTargetFn(workspace);
      if (!target) {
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
        try {
          active = spawnTarget(target, workspace, { ...deps, writeStdoutFn, writeStderrFn });
        } catch (error) {
          writeStderrFn(`poll-pr-monitor: PR監視の開始に失敗しました: ${error.message}\n`);
          finishedGeneration = target.generation;
        }
      }
      if (!active && recoveryPending && !recoveredThisIteration) recover(silentOutput);
      await sleepFn(intervalMs);
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    try {
      if (active) await stopActive();
    } finally {
      if (registered && residentIdentity) {
        try {
          unregisterProcess(workspace, process.pid, {
            resourceKey: checker.writeRef({}, residentIdentity).resourceKey,
            instanceId: checker.writeRef({}, residentIdentity).instanceId,
            script: 'poll-pr-monitor.js',
          });
        } catch {}
      }
      if (residentLease && typeof residentLease.release === 'function') residentLease.release();
    }
  }
  return { exitCode: 0, reason: stopping ? 'stopped' : 'test-limit' };
}

function parseCli(argv) {
  try {
    const parsed = parseFlags(argv, {
      flags: { '--workspace': {} },
      booleans: ['--plugin-monitor', '--help', '-h'],
      positionals: { min: 0, max: 0 },
    });
    return { values: parsed.values, rest: parsed.rest, errors: [] };
  } catch (error) {
    if (error.name !== 'ArgsValidationError') throw error;
    return error.helpRequested ? { help: true, errors: [] } : { errors: error.errors };
  }
}

function run(argv = process.argv.slice(2), deps = {}) {
  const parsed = parseCli(argv);
  if (parsed.help || parsed.values?.['--help'] || parsed.values?.['-h']) {
    (deps.writeOut || console.log)(USAGE);
    return Promise.resolve(0);
  }
  if (parsed.errors && parsed.errors.length > 0) {
    for (const error of parsed.errors) (deps.writeErr || console.error)(`poll-pr-monitor: ${error.message}`);
    (deps.writeErr || console.error)(USAGE);
    return Promise.resolve(1);
  }
  const workspace = (deps.resolveWorkspaceFn || resolveWorkspace)(parsed.values['--workspace']);
  if (!workspace) {
    (deps.writeErr || console.error)('poll-pr-monitor: ワークスペースを解決できません。--workspace を指定してください');
    return Promise.resolve(1);
  }
  return runPrMonitor({ workspace, pluginMonitor: parsed.values['--plugin-monitor'] === true }, deps).then(() => 0).catch((error) => {
    (deps.writeErr || console.error)(`poll-pr-monitor: ${error.message}`);
    return 1;
  });
}

module.exports = {
  USAGE,
  parseCli,
  spawnTarget,
  stopTarget,
  runPrMonitor,
  run,
};

if (require.main === module) run().then((code) => { process.exitCode = code; });
