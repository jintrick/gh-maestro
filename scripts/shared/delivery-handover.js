'use strict';
// delivery-handover.js — 配送の役割を持つ endpoint（role `worker-supervisor`）の確保と、
// 古い独立の worker-supervisor.js からの引き継ぎ。
//
// 古い worker-supervisor.js は巡回の始めに受信監視の endpoint を確かめ、無ければ配送せず、
// 15秒を超えて戻らなければ自分で終了する。終了は巡回の境目でしか起きないので、強制停止せず
// この終了を待つことで、起動してから配送状態を書くまでの間で止めることを避ける。
//
// require されるだけのモジュール（CLIエントリポイントなし）のため --help 対象外
// （skill-asset-help ルール準拠）。

const processLiveness = require('./process-liveness');
const { WORKER_SUPERVISOR_ROLE } = require('./worker-lease');
const { runningLegacyWorkerSupervisorPids } = require('./worker-supervisor-control');

const LEGACY_EXIT_DEADLINE_MS = 120000;
const POLL_MS = 500;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function observe(workspace, liveness) {
  try {
    return liveness.observeResource({ workspace, kind: 'resident', name: WORKER_SUPERVISOR_ROLE });
  } catch (error) {
    return { state: 'unknown', error };
  }
}

/**
 * 配送の endpoint が無くなるまで待つ。
 * @returns {'gone'|'timeout'|'unknown'}
 */
function waitForLegacyDelivery({
  workspace, liveness = processLiveness, sleep = sleepSync,
  deadlineMs = LEGACY_EXIT_DEADLINE_MS, now = Date.now,
}) {
  const deadline = now() + deadlineMs;
  while (true) {
    const { state } = observe(workspace, liveness);
    if (state === 'dead') return 'gone';
    if (state !== 'alive') return 'unknown';
    if (now() >= deadline) return 'timeout';
    sleep(POLL_MS);
  }
}

/**
 * 配送の endpoint を確保する。古い配送側が残っていれば確保しない。
 * lease ファイルは作らない（古い配送側の停止処理に自分を停止させないため）。
 * @returns {{claimed:true, release:()=>void}|{claimed:false, pid:number|null, reason:string}}
 */
function tryClaimDelivery({
  workspace, liveness = processLiveness,
  legacyPidsFn = runningLegacyWorkerSupervisorPids,
}) {
  const observed = observe(workspace, liveness);
  if (observed.state === 'alive') {
    return { claimed: false, pid: observed.manifest?.pid ?? null, reason: '古い worker-supervisor.js が稼働中です' };
  }
  if (observed.state !== 'dead') {
    return { claimed: false, pid: null, reason: `古い配送側の生死を判定できません${observed.error ? `: ${observed.error.message}` : ''}` };
  }
  try {
    const legacy = legacyPidsFn(workspace);
    if (legacy.length > 0) {
      return { claimed: false, pid: legacy[0], reason: '改名前の inbox-supervisor.js が稼働中です' };
    }
    const ref = liveness.createProcessRef(process.pid, {
      workspace, kind: 'resident', name: WORKER_SUPERVISOR_ROLE,
    });
    liveness.claim(ref);
    return { claimed: true, release: () => liveness.release(ref) };
  } catch (error) {
    return { claimed: false, pid: null, reason: `配送の endpoint を確保できません: ${error.message}` };
  }
}

module.exports = { LEGACY_EXIT_DEADLINE_MS, waitForLegacyDelivery, tryClaimDelivery };
