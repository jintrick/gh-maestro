'use strict';
// kill-tree.js
// pid とその子孫プロセスをまとめて終了する。
// Windows は親子関係を辿らない SIGTERM 相当（process.kill）では子孫が孤児化するため
// taskkill /T を使い、kill前に取得したPID集合の停止を確認する。Unix は detached spawn
// によるプロセスグループを前提に負のpidでグループ全体へ送ったうえで、psで取得した
// グループ／子孫PIDの停止を確認する。

const { spawnSync } = require('./child-process');

const DEFAULT_STOP_TIMEOUT_MS = 5000;
const DEFAULT_POLL_INTERVAL_MS = 50;

const defaultSleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// This probe is used only by the teardown barrier immediately after tree kill.
function hasNotExited(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !(error && error.code === 'ESRCH'); }
}

function validPid(pid) {
  return Number.isInteger(pid) && pid > 0;
}

/**
 * 停止するツリーのPIDを列挙する。
 *
 * Windows は終了したプロセスの番号を使い回すため、ParentProcessId の一致だけでは、とうに
 * 終了した別の親から起動したプロセスを子と取り違える（Issue #871）。親より前に起動した
 * プロセスは子ではありえないので除く。起動時刻を比べられないものは子として残し、停止を
 * 確認できなければエラーにする。taskkill /T も親より前に起動したプロセスは止めない（実測）。
 */
function processTreePidsWindows(rootPid, spawnSyncFn = spawnSync) {
  // Ticks は Number で正確に表せない大きさなので文字列で受け取る。
  const command = 'ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | ForEach-Object { '
    + '[pscustomobject]@{ pid = [long]$_.ProcessId; parentPid = [long]$_.ParentProcessId; '
    + 'startedAt = if ($_.CreationDate) { [string]$_.CreationDate.ToUniversalTime().Ticks } else { $null } } })';

  let result;
  try {
    result = spawnSyncFn('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      command,
    ], { encoding: 'utf8', stdio: 'pipe', timeout: 5000 });
  } catch (error) {
    throw new Error(`Windowsプロセスツリーの列挙に失敗しました: ${error.message}`, { cause: error });
  }

  if (!result || result.error || result.status !== 0) {
    const detail = result?.error?.message || String(result?.stderr || '').trim() || `exit ${result?.status}`;
    throw new Error(`Windowsプロセスツリーの列挙に失敗しました: ${detail}`);
  }

  let parsed;
  try {
    const output = String(result.stdout || '').trim();
    parsed = output ? JSON.parse(output) : [];
  } catch (error) {
    throw new Error(`Windowsプロセスツリーの列挙結果を解析できません: ${error.message}`, { cause: error });
  }

  if (!Array.isArray(parsed)) throw new Error('Windowsプロセスツリーの列挙結果が配列ではありません');
  const startedAt = new Map();
  const childrenOf = new Map();
  for (const row of parsed) {
    const validStart = row?.startedAt === null || /^\d+$/.test(row?.startedAt);
    if (!row || !Number.isInteger(row.pid) || !Number.isInteger(row.parentPid) || !validStart) {
      throw new Error(`Windowsプロセスツリーの列挙結果に不正な行があります: ${JSON.stringify(row)}`);
    }
    startedAt.set(row.pid, row.startedAt === null ? null : BigInt(row.startedAt));
    if (!childrenOf.has(row.parentPid)) childrenOf.set(row.parentPid, []);
    childrenOf.get(row.parentPid).push(row.pid);
  }

  const startedBefore = (pid, parentPid) => {
    const own = startedAt.get(pid) ?? null;
    const parent = startedAt.get(parentPid) ?? null;
    return own !== null && parent !== null && own < parent;
  };
  const tree = new Set([rootPid]);
  // Set は反復中に追加した要素も巡回する。
  for (const parentPid of tree) {
    for (const pid of childrenOf.get(parentPid) || []) {
      if (validPid(pid) && !startedBefore(pid, parentPid)) tree.add(pid);
    }
  }
  return [...tree];
}

function processTreePidsUnix(rootPid, spawnSyncFn = spawnSync, sameGroupTreeOnly = false) {
  let result;
  try {
    result = spawnSyncFn('ps', [
      '-o', 'pid=,ppid=,pgid=',
      '-e',
    ], { encoding: 'utf8', stdio: 'pipe', timeout: 5000 });
  } catch (error) {
    throw new Error(`Unixプロセスツリーの列挙に失敗しました: ${error.message}`, { cause: error });
  }

  if (!result || result.error || result.status !== 0) {
    const detail = result?.error?.message || String(result?.stderr || '').trim() || `exit ${result?.status}`;
    throw new Error(`Unixプロセスツリーの列挙に失敗しました: ${detail}`);
  }

  const rows = [];
  const output = String(result.stdout || '');
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 3 || fields.some((field) => !/^\d+$/.test(field))) {
      throw new Error(`Unixプロセスツリーの列挙結果を解析できません: ${line.trim()}`);
    }
    const [pid, ppid, pgid] = fields.map(Number);
    if (!validPid(pid) || !Number.isInteger(ppid) || ppid < 0 || !validPid(pgid)) {
      throw new Error(`Unixプロセスツリーの列挙結果に不正なPIDがあります: ${line.trim()}`);
    }
    rows.push({ pid, ppid, pgid });
  }

  const root = rows.find((row) => row.pid === rootPid);
  if (!root) {
    throw new Error(`Unixプロセスツリーの列挙結果にroot PID ${rootPid} がありません`);
  }

  // detached rootのプロセスグループと、そこから外れても親子関係を維持する
  // 子孫の両方を追跡する。kill対象をrootだけに縮退させない。
  const targets = new Set(sameGroupTreeOnly ? [] : rows
    .filter((row) => row.pgid === root.pgid)
    .map((row) => row.pid));
  const pending = [rootPid];
  const descendants = new Set([rootPid]);
  while (pending.length > 0) {
    const parentPid = pending.shift();
    for (const row of rows) {
      if (row.ppid !== parentPid || descendants.has(row.pid)
          || (sameGroupTreeOnly && row.pgid !== root.pgid)) continue;
      descendants.add(row.pid);
      pending.push(row.pid);
    }
  }
  for (const pid of descendants) targets.add(pid);
  if (!targets.has(rootPid)) targets.add(rootPid);
  return [...targets];
}

/**
 * 指定されたPIDが全て停止するまで、上限付きで確認する。
 *
 * @param {number[]} pids
 * @param {object} [options]
 * @param {number} [options.timeoutMs=5000]
 * @param {number} [options.pollIntervalMs=50]
 * @param {(pid:number) => boolean} [options.hasNotExitedFn]
 * @param {(ms:number) => void} [options.sleepFn]
 * @returns {{ok:boolean, alivePids:number[]}}
 */
function waitForPidsToExit(pids, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const isAlive = options.hasNotExitedFn || hasNotExited;
  const sleep = options.sleepFn || defaultSleep;
  const targets = [...new Set(pids.filter(validPid))];
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const alivePids = targets.filter((pid) => isAlive(pid));
    if (alivePids.length === 0) return { ok: true, alivePids: [] };
    if (Date.now() >= deadline) return { ok: false, alivePids };
    sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
  }
}

/**
 * pid とその子孫プロセスを終了し、終了完了を確認してから返す。
 *
 * Windows の taskkill はコマンド自体の終了と、子孫プロセスの終了反映が別のため、
 * taskkill の status だけを成功根拠にしない。kill 前に取得したツリー全体を bounded
 * polling し、親または子孫が残っている場合は例外として成功扱いしない。
 *
 * @param {number} pid
 * @param {object} [options]
 * @param {number} [options.timeoutMs=5000]
 * @param {number} [options.pollIntervalMs=50]
 * @param {(ms:number) => void} [options.sleepFn]
 * @param {(pid:number) => boolean} [options.hasNotExitedFn]
 * @param {(cmd:string,args:string[],options:object) => object} [options.spawnSyncFn]
 * @param {(pid:number, signal:string) => void} [options.killFn]
 * @param {boolean} [options.sameGroupTreeOnly=false] Unixのみ、rootと、同じグループにいるその子孫を停止する。Windowsでは無視する。
 * @param {boolean} [options.excludeRootFromWait=false] Unixのみ、rootの終了確認を呼び出し元に委ねる。
 * @param {string} [options.platform=process.platform] テスト用の対象プラットフォーム
 * @returns {{ok:boolean, pids:number[]}}
 */
function killProcessTree(pid, options = {}) {
  const rootPid = Number(pid);
  if (!validPid(rootPid)) return { ok: true, pids: [] };
  const platform = options.platform ?? process.platform;

  if (platform === 'win32') {
    const spawnSyncFn = options.spawnSyncFn || spawnSync;
    const treePids = processTreePidsWindows(rootPid, spawnSyncFn);
    let result;
    let taskkillError = null;
    try {
      result = spawnSyncFn('taskkill', [
        '/F', '/T', '/PID', String(rootPid),
      ], { stdio: 'pipe', encoding: 'utf8' });
    } catch (error) {
      taskkillError = error;
    }

    const taskkillFailed = taskkillError
      || !result
      || result.error
      || result.status !== 0;
    const stopped = waitForPidsToExit(treePids, options);
    if (stopped.ok) return { ok: true, pids: treePids };

    const taskkillStderr = String(result?.stderr || '').trim();
    const taskkillDetail = [
      taskkillError?.message,
      result?.error?.message,
      taskkillStderr,
      result ? `exit ${result.status}` : 'spawn failed',
    ].filter(Boolean).join('; ');
    const taskkillMessage = taskkillFailed || taskkillStderr
      ? `; taskkill: ${taskkillDetail}`
      : '';
    throw new Error(
      `プロセスツリーの停止確認が期限内に完了しませんでした `
      + `(pid ${rootPid}, 残存PID: ${stopped.alivePids.join(',')}${taskkillMessage})`,
    );
  }

  const treePids = processTreePidsUnix(rootPid, options.spawnSyncFn || spawnSync, options.sameGroupTreeOnly === true);
  const killFn = options.killFn || process.kill.bind(process);
  const killErrors = [];
  if (options.sameGroupTreeOnly) {
    for (const targetPid of [...treePids].reverse()) {
      try { killFn(targetPid, 'SIGTERM'); } catch (error) { killErrors.push(`${targetPid}: ${error.message}`); }
    }
  } else {
    try { killFn(-rootPid, 'SIGTERM'); } catch (error) { killErrors.push(`group: ${error.message}`); }
    try { killFn(rootPid, 'SIGTERM'); } catch (error) { killErrors.push(`root: ${error.message}`); }
  }

  const stopped = waitForPidsToExit(options.excludeRootFromWait ? treePids.filter((pid) => pid !== rootPid) : treePids, options);
  if (stopped.ok) return { ok: true, pids: treePids };
  const killMessage = killErrors.length > 0 ? `; SIGTERM: ${killErrors.join('; ')}` : '';
  throw new Error(
    `プロセスツリーの停止確認が期限内に完了しませんでした `
    + `(pid ${rootPid}, 残存PID: ${stopped.alivePids.join(',')}${killMessage})`,
  );
}

module.exports = {
  DEFAULT_STOP_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  killProcessTree,
};
