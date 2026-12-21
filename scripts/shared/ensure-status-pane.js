'use strict';
// ensure-status-pane.js — ワークスペースの監視ペインを冪等に存在保証する。
//
// worker-status.js の手動 pane 経路と、spawn-worker.js / msg-send.js の自動保証経路が
// 同じ status-pane.json を扱う。確認から split-pane 起動・記録更新までを
// process-lifecycle.js の専用 startup lock で囲み、同一ワークスペースの並行呼び出しが
// 監視ペインを二重作成しないようにする。
//
// WezTerm は任意の実行環境に存在しないため、このモジュールは運用上の失敗を例外にせず
// 構造化された失敗結果へ変換する。呼び出し側は worker の起動・メッセージ送信を継続できる。
//
// require されるだけのモジュール（CLIエントリポイントなし）のため --help 対象外
// （skill-asset-help ルール準拠）。

const path = require('path');

const STATUS_PANE_LOCK_SCRIPT = 'status-pane';
const STATUS_PANE_LOCK_WORKER = null;
const DEFAULT_INTERVAL_SEC = 3;
const DEFAULT_DIRECTION = 'bottom';
const DEFAULT_PERCENT = 15;

function defaultLoadStatusPane(workspace) {
  return require('./status-pane-registry').loadStatusPane(workspace);
}

function defaultSaveStatusPane(workspace, entry) {
  return require('./status-pane-registry').saveStatusPane(workspace, entry);
}

function defaultSaveStatusPaneRecovery(workspace, entry) {
  return require('./status-pane-registry').saveStatusPaneRecovery(workspace, entry);
}

function defaultRemoveStatusPane(workspace) {
  return require('./status-pane-registry').removeStatusPane(workspace);
}

function defaultIsPaneAlive(paneId, connection) {
  return require('./pane-launch').isPaneAlive(paneId, undefined, connection);
}

function defaultLaunchInSplitPane(params) {
  return require('./pane-launch').launchInSplitPane(params);
}

function defaultKillPane(paneId, connection) {
  return require('./pane-launch').killPane(paneId, connection);
}

function defaultGetCurrentPaneTarget() {
  return require('./pane-launch').getCurrentPaneTarget();
}

function isStaleConnectionError(error) {
  return error && error.code === require('./pane-launch').WEZTERM_CONNECTION_GONE_CODE;
}

function defaultAcquireLock(workspace) {
  return require('../process-lifecycle').acquireStartupLock(
    workspace,
    STATUS_PANE_LOCK_SCRIPT,
    STATUS_PANE_LOCK_WORKER,
  );
}

function defaultReleaseLock(workspace) {
  return require('../process-lifecycle').releaseStartupLock(
    workspace,
    STATUS_PANE_LOCK_SCRIPT,
    STATUS_PANE_LOCK_WORKER,
  );
}

function failure(stage, error, context = null) {
  const message = error instanceof Error ? error.message : String(error || 'unknown error');
  const result = { ok: false, stage, error: message };
  if (context && typeof context === 'object') {
    if (typeof context.unixSocket === 'string' && context.unixSocket !== '') {
      Object.defineProperty(result, 'unixSocket', {
        value: context.unixSocket,
        enumerable: false,
        configurable: true,
      });
    }
    if (validPaneId(context.targetPaneId)) {
      Object.defineProperty(result, 'targetPaneId', {
        value: String(context.targetPaneId),
        enumerable: false,
        configurable: true,
      });
    }
  }
  return result;
}

/**
 * best-effort 呼び出し元が stderr へ残すための機械可読な失敗情報を整形する。
 *
 * @param {{ok?: boolean, stage?: string, error?: string, unixSocket?: string, targetPaneId?: string}} result
 * @returns {string|null}
 */
function formatEnsureStatusPaneFailure(result) {
  if (!result || result.ok !== false) return null;
  const socket = typeof result.unixSocket === 'string' && result.unixSocket !== ''
    ? result.unixSocket
    : '(unset)';
  const targetPaneId = validPaneId(result.targetPaneId)
    ? String(result.targetPaneId)
    : '(unset)';
  return `stage=${String(result.stage || 'unknown')} `
    + `unixSocket=${JSON.stringify(socket)} targetPaneId=${JSON.stringify(targetPaneId)} `
    + `error=${JSON.stringify(String(result.error || 'unknown error'))}`;
}

function validPaneId(paneId) {
  return paneId !== null && paneId !== undefined && String(paneId) !== '';
}

function resolveCurrentPaneTarget(getCurrentPaneTargetFn, failureContext = null) {
  let currentTarget;
  try {
    currentTarget = getCurrentPaneTargetFn();
  } catch (error) {
    return { ok: false, failureResult: failure('target', error, failureContext) };
  }
  if (!currentTarget || !validPaneId(currentTarget.targetPaneId) ||
      typeof currentTarget.unixSocket !== 'string' || currentTarget.unixSocket === '') {
    return {
      ok: false,
      failureResult: failure('target', '現在のWezTerm接続先または基準pane-idを取得できません', failureContext),
    };
  }
  return {
    ok: true,
    context: {
      unixSocket: currentTarget.unixSocket,
      targetPaneId: String(currentTarget.targetPaneId),
    },
  };
}

function killPaneSucceeded(result) {
  return result === true || Boolean(result && result.ok === true);
}

function describeCleanupFailure(result, error) {
  if (error) return error instanceof Error ? error.message : String(error);
  if (result && typeof result.stderr === 'string' && result.stderr) return result.stderr;
  if (result && result.status !== undefined) return `kill-pane status=${result.status}`;
  return 'kill-pane が成功結果を返しませんでした';
}

/**
 * 作成済みペインの保存失敗を補償する。
 *
 * kill が成功した場合は孤立ペインを残さない。kill も失敗した場合は、通常記録とは
 * 別の回復記録へ paneId を保存し、次回の保証呼び出しが同じペインを再利用できる
 * ようにする。回復記録の保存も失敗した場合だけ、原因を元の保存失敗へ付加する。
 *
 * @returns {{ok:false,stage:string,error:string}}
 */
function compensatePersistenceFailure({
  workspace,
  paneId,
  entry,
  connection,
  saveError,
  killPaneFn,
  saveStatusPaneRecoveryFn,
}) {
  let killResult;
  let killError = null;
  try {
    killResult = killPaneFn(paneId, connection);
  } catch (error) {
    killError = error;
  }

  if (killError === null && killPaneSucceeded(killResult)) {
    return failure('save', saveError, connection);
  }

  const cleanupError = describeCleanupFailure(killResult, killError);
  try {
    saveStatusPaneRecoveryFn(workspace, entry);
    // saveStatusPane の失敗は呼び出し元の契約どおり返す。補償終了に失敗した事実は
    // 回復記録により次回へ渡されるため、ここで別の起動成功扱いにはしない。
    return failure('save', saveError, connection);
  } catch (recoveryError) {
    const saveMessage = saveError instanceof Error ? saveError.message : String(saveError);
    const recoveryMessage = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
    return failure(
      'save',
      new Error(
        `${saveMessage}（監視ペインの補償終了に失敗しました: ${cleanupError}; ` +
        `回復記録にも失敗しました: ${recoveryMessage}）`,
      ),
      connection,
    );
  }
}

/**
 * 監視ペインの存在を保証する。
 *
 * @param {object} params
 * @param {string} params.workspace ワークスペース絶対パス
 * @param {string} params.scriptsPath worker-status.js が置かれたディレクトリ
 * @param {number} [params.interval=3] watch の更新間隔
 * @param {string|number} [params.issue] 表示対象Issue（省略時はworkers.jsonから推測）
 * @param {string} [params.direction='bottom'] ペインの分割方向
 * @param {number} [params.percent=15] ペインの画面占有率
 * @param {object} [deps] テスト用依存注入
 * @param {Function} [deps.loadStatusPaneFn]
 * @param {Function} [deps.saveStatusPaneFn]
 * @param {Function} [deps.saveStatusPaneRecoveryFn]
 * @param {Function} [deps.removeStatusPaneFn]
 * @param {Function} [deps.isPaneAliveFn] `(paneId, connection) => boolean`
 * @param {Function} [deps.launchInSplitPaneFn]
 * @param {Function} [deps.killPaneFn] `(paneId, connection) => result`
 * @param {Function} [deps.acquireLockFn] `(workspace) => boolean`
 * @param {Function} [deps.releaseLockFn] `(workspace) => void`
 * @param {Function} [deps.nowFn]
 * @param {Function} [deps.getCurrentPaneTargetFn]
 * @returns {{ok:true,paneId:string,reused:boolean}|{ok:false,stage:string,error:string}}
 */
function ensureStatusPane(params = {}, deps = {}) {
  const workspace = params.workspace;
  const scriptsPath = params.scriptsPath;
  if (typeof workspace !== 'string' || !workspace || typeof scriptsPath !== 'string' || !scriptsPath) {
    return failure('input', 'workspace と scriptsPath は必須です');
  }

  const interval = params.interval ?? DEFAULT_INTERVAL_SEC;
  const direction = params.direction ?? DEFAULT_DIRECTION;
  const percent = params.percent ?? DEFAULT_PERCENT;
  const loadStatusPaneFn = deps.loadStatusPaneFn || defaultLoadStatusPane;
  const saveStatusPaneFn = deps.saveStatusPaneFn || defaultSaveStatusPane;
  const saveStatusPaneRecoveryFn = deps.saveStatusPaneRecoveryFn || defaultSaveStatusPaneRecovery;
  const removeStatusPaneFn = deps.removeStatusPaneFn || defaultRemoveStatusPane;
  const isPaneAliveFn = deps.isPaneAliveFn || defaultIsPaneAlive;
  const launchInSplitPaneFn = deps.launchInSplitPaneFn || defaultLaunchInSplitPane;
  const killPaneFn = deps.killPaneFn || defaultKillPane;
  const getCurrentPaneTargetFn = deps.getCurrentPaneTargetFn || defaultGetCurrentPaneTarget;
  const acquireLockFn = deps.acquireLockFn || defaultAcquireLock;
  const releaseLockFn = deps.releaseLockFn || defaultReleaseLock;
  const nowFn = deps.nowFn || Date.now;

  let locked = false;
  try {
    try {
      locked = Boolean(acquireLockFn(workspace));
    } catch (error) {
      return failure('lock', error);
    }
    if (!locked) {
      return failure('lock', '監視ペインの保証ロックを取得できませんでした');
    }

    let existingPane;
    try {
      existingPane = loadStatusPaneFn(workspace);
    } catch (error) {
      return failure('load', error);
    }

    let launchContext = existingPane;
    if (existingPane && validPaneId(existingPane.paneId)) {
      if (!launchContext || !validPaneId(launchContext.targetPaneId) ||
          typeof launchContext.unixSocket !== 'string' || launchContext.unixSocket === '') {
        return failure('lookup', '監視ペイン記録の接続先または基準pane-idを取得できません', launchContext);
      }
      launchContext = {
        unixSocket: launchContext.unixSocket,
        targetPaneId: launchContext.targetPaneId,
      };
      let alive = false;
      let rebound = false;
      try {
        alive = Boolean(isPaneAliveFn(existingPane.paneId, launchContext));
      } catch (error) {
        if (isStaleConnectionError(error)) {
          const resolved = resolveCurrentPaneTarget(getCurrentPaneTargetFn, launchContext);
          if (!resolved.ok) return resolved.failureResult;
          launchContext = resolved.context;
          rebound = true;
        } else {
          return failure('lookup', error, launchContext);
        }
      }
      if (alive) {
        const requestedIssue = params.issue === undefined || params.issue === null || String(params.issue) === ''
          ? null
          : String(params.issue);
        const existingIssue = /^[1-9]\d*$/.test(String(existingPane.issue))
          ? String(existingPane.issue)
          : null;
        if (requestedIssue === null || requestedIssue === existingIssue) {
          return { ok: true, paneId: String(existingPane.paneId), reused: true };
        }

        // A workspace has one shared status pane.  Once the caller supplies an
        // Issue, reusing an alive pane whose launch Issue is different would
        // silently keep displaying the old Issue.  The lock covers this
        // close-and-relaunch sequence so concurrent ensure calls cannot both
        // decide to replace the same pane.
        let killResult;
        try {
          killResult = killPaneFn(existingPane.paneId, launchContext);
        } catch (error) {
          return failure('close', error, launchContext);
        }
        if (!killPaneSucceeded(killResult)) {
          return failure('close', new Error(describeCleanupFailure(killResult)), launchContext);
        }
        try {
          removeStatusPaneFn(workspace);
        } catch (error) {
          return failure('close', error, launchContext);
        }
      } else if (!rebound) {
        let targetAlive = false;
        if (String(launchContext.targetPaneId) !== String(existingPane.paneId)) {
          try {
            targetAlive = Boolean(isPaneAliveFn(launchContext.targetPaneId, launchContext));
          } catch (error) {
            if (isStaleConnectionError(error)) {
              const resolved = resolveCurrentPaneTarget(getCurrentPaneTargetFn, launchContext);
              if (!resolved.ok) return resolved.failureResult;
              launchContext = resolved.context;
              rebound = true;
            } else {
              return failure('lookup', error, launchContext);
            }
          }
        }
        if (!rebound && !targetAlive) {
          const resolved = resolveCurrentPaneTarget(getCurrentPaneTargetFn, launchContext);
          if (!resolved.ok) return resolved.failureResult;
          const currentTarget = resolved.context;
          if (String(currentTarget.unixSocket) !== String(launchContext.unixSocket)) {
            return failure(
              'target',
              '現在のWezTerm接続先が記録された接続先と一致しないため、分割元ペインを再設定できません',
              currentTarget,
            );
          }
          let currentTargetAlive = false;
          try {
            currentTargetAlive = Boolean(isPaneAliveFn(currentTarget.targetPaneId, currentTarget));
          } catch (targetError) {
            return failure('target', targetError, currentTarget);
          }
          if (!currentTargetAlive) {
            return failure('target', '呼び出し元の基準pane-idが接続先の一覧に存在しません', currentTarget);
          }
          launchContext = currentTarget;
        }
      }
    } else {
      const resolved = resolveCurrentPaneTarget(getCurrentPaneTargetFn);
      if (!resolved.ok) return resolved.failureResult;
      launchContext = resolved.context;
    }

    const watchArgs = [
      process.execPath,
      path.join(scriptsPath, 'worker-status.js'),
      'watch',
      '--workspace', workspace,
      '--interval', String(interval),
    ];
    if (params.issue !== undefined && params.issue !== null && String(params.issue) !== '') {
      watchArgs.push('--issue', String(params.issue));
    }

    let paneResult;
    try {
      paneResult = launchInSplitPaneFn({
        argv: watchArgs,
        cwd: workspace,
        direction,
        percent,
        targetPaneId: launchContext.targetPaneId,
        connection: launchContext,
      });
    } catch (error) {
      return failure('launch', error, launchContext);
    }

    if (!paneResult || !validPaneId(paneResult.paneId)) {
      return failure('launch', 'split-pane の結果から pane-id を取得できませんでした', launchContext);
    }

    const paneId = String(paneResult.paneId);
    const entry = {
      paneId,
      unixSocket: launchContext.unixSocket,
      targetPaneId: launchContext.targetPaneId,
    };
    if (params.issue !== undefined && params.issue !== null && String(params.issue) !== '') {
      entry.issue = String(params.issue);
    }
    let launchedAt;
    try {
      launchedAt = new Date(nowFn()).toISOString();
    } catch (error) {
      return compensatePersistenceFailure({
        workspace,
        paneId,
        entry,
        connection: launchContext,
        saveError: error,
        killPaneFn,
        saveStatusPaneRecoveryFn,
      });
    }
    entry.launchedAt = launchedAt;

    try {
      saveStatusPaneFn(workspace, entry);
    } catch (error) {
      return compensatePersistenceFailure({
        workspace,
        paneId,
        entry,
        connection: launchContext,
        saveError: error,
        killPaneFn,
        saveStatusPaneRecoveryFn,
      });
    }

    return { ok: true, paneId, reused: false };
  } catch (error) {
    return failure('unknown', error);
  } finally {
    if (locked) {
      // process-lifecycle.js の releaseStartupLock は自PIDのロックだけを解放し、通常は
      // 例外を投げない。解放時の一時的なI/O失敗で本来の起動結果を覆さないため、
      // 呼び出し元の処理は継続する。
      try { releaseLockFn(workspace); } catch {}
    }
  }
}

module.exports = {
  ensureStatusPane,
  formatEnsureStatusPaneFailure,
  STATUS_PANE_LOCK_SCRIPT,
  STATUS_PANE_LOCK_WORKER,
};
