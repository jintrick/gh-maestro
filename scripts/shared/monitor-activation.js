'use strict';

// monitor-activation.js — plugin monitor の起動・切替シグナルと稼働中記録を読み書きする共有ヘルパー。
// /gh-maestro 実行時（gh-maestro-session-hook.js）と SessionStart（resume / clear）時
// （orchestrator-resume-hook.js）にシグナルを書き込み、msg-poll.js --plugin-monitor が読む。
// 実際に受信・PR監視を開始した配送 monitor だけが稼働中記録を書く。
//
// require されるだけのモジュール（CLIエントリポイントなし）のため --help 対象外。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ensureWorkspaceRuntimeDir, workspaceRuntimeDir } = require('./storage-layout');
const { atomicWriteJson } = require('./atomic-write');
const { readJsonFile } = require('./json-file');

const ACTIVATION_SIGNAL_FILE = 'orchestrator-monitor-activation.json';
const ACTIVE_MONITOR_FILE = 'orchestrator-active-monitor.json';
const VALID_STATES = new Set(['active', 'standby']);
const VALID_REASONS = new Set(['session-start', 'resume', 'switch-away']);

function activationSignalPath(workspace, runtimeRootOverride) {
  return path.join(workspaceRuntimeDir(workspace, runtimeRootOverride), ACTIVATION_SIGNAL_FILE);
}

function activeMonitorPath(workspace, runtimeRootOverride) {
  return path.join(workspaceRuntimeDir(workspace, runtimeRootOverride), ACTIVE_MONITOR_FILE);
}

function ensureRuntimeDirForFile(workspace, file, runtimeRoot) {
  if (runtimeRoot === undefined) ensureWorkspaceRuntimeDir(workspace, { register: false });
  else fs.mkdirSync(path.dirname(file), { recursive: true });
}

function isOptionalNonEmptyString(value) {
  return value === null || (typeof value === 'string' && value !== '');
}

/**
 * 待機中・稼働中の plugin monitor へ起動・切替シグナルを書き込む。
 *
 * @param {string} workspace resolveWorkspace() 済みの workspace
 * @param {object} params
 * @param {'active'|'standby'} [params.state='active']
 * @param {string} params.sessionId
 * @param {'session-start'|'resume'|'switch-away'} params.reason
 * @param {string|null} [params.paneId]
 * @param {string} [params.runtimeRoot]
 * @param {() => Date} [params.now]
 * @param {() => string} [params.randomUUID]
 * @returns {object} 書き込んだシグナル
 */
function writeActivationSignal(workspace, params = {}) {
  const { sessionId, reason, runtimeRoot, now, randomUUID } = params;
  const state = params.state ?? (reason === 'switch-away' ? 'standby' : 'active');
  if (!VALID_STATES.has(state)) {
    throw new Error(`起動シグナルの state が不正です: ${String(state)}`);
  }
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error('起動シグナルに記録する sessionId がありません');
  }
  if (!VALID_REASONS.has(reason)) {
    throw new Error(`起動シグナルの reason が不正です: ${String(reason)}`);
  }
  let paneId = params.paneId;
  if (paneId === undefined) {
    paneId = process.env.WEZTERM_PANE || null;
  }
  if (!isOptionalNonEmptyString(paneId)) {
    throw new Error('起動シグナルの paneId は非空文字列または null である必要があります');
  }

  const file = activationSignalPath(workspace, runtimeRoot);
  ensureRuntimeDirForFile(workspace, file, runtimeRoot);

  const payload = {
    schemaVersion: 1,
    state,
    sessionId,
    nonce: (randomUUID || crypto.randomUUID)(),
    activatedAt: (now || (() => new Date()))().toISOString(),
    paneId,
    reason,
  };
  atomicWriteJson(file, payload);
  return payload;
}

/**
 * 起動・切替シグナルを読む。
 * ファイル不在は正常な不在として null を返し、破損時は修復せず例外にする。
 *
 * @param {string} filePath
 * @returns {object|null}
 */
function readActivationSignal(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const data = readJsonFile(filePath);
  if (
    !data
    || typeof data !== 'object'
    || Array.isArray(data)
    || data.schemaVersion !== 1
    || !VALID_STATES.has(data.state)
    || typeof data.sessionId !== 'string'
    || data.sessionId === ''
    || typeof data.nonce !== 'string'
    || data.nonce === ''
    || !VALID_REASONS.has(data.reason)
    || !isOptionalNonEmptyString(data.paneId)
  ) {
    throw new Error(`orchestrator起動シグナルが不正です: ${filePath}`);
  }
  return data;
}

/**
 * 実際に受信・PR監視を開始した配送 plugin monitor の稼働中記録を書く。
 *
 * @param {string} workspace
 * @param {object} params
 * @param {string} params.instanceId
 * @param {number} params.pid
 * @param {string|null} [params.sessionId]
 * @param {string|null} [params.paneId]
 * @param {string|null} [params.activatedNonce]
 * @param {string} [params.runtimeRoot]
 * @param {() => Date} [params.now]
 * @returns {object}
 */
function writeActiveMonitor(workspace, params = {}) {
  const { instanceId, pid, runtimeRoot, now } = params;
  const sessionId = params.sessionId ?? null;
  const paneId = params.paneId === undefined ? (process.env.WEZTERM_PANE || null) : params.paneId;
  const activatedNonce = params.activatedNonce ?? null;

  if (typeof instanceId !== 'string' || instanceId === '') {
    throw new Error('稼働中monitor記録に instanceId がありません');
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('稼働中monitor記録の pid が不正です');
  }
  if (!isOptionalNonEmptyString(sessionId)) {
    throw new Error('稼働中monitor記録の sessionId が不正です');
  }
  if (!isOptionalNonEmptyString(paneId)) {
    throw new Error('稼働中monitor記録の paneId が不正です');
  }
  if (!isOptionalNonEmptyString(activatedNonce)) {
    throw new Error('稼働中monitor記録の activatedNonce が不正です');
  }

  const file = activeMonitorPath(workspace, runtimeRoot);
  ensureRuntimeDirForFile(workspace, file, runtimeRoot);

  const payload = {
    schemaVersion: 1,
    instanceId,
    pid,
    sessionId,
    paneId,
    activatedNonce,
    startedAt: (now || (() => new Date()))().toISOString(),
  };
  atomicWriteJson(file, payload);
  return payload;
}

/**
 * 稼働中配送 monitor の記録を読む。
 * ファイル不在は null を返し、破損時は修復せず例外にする。
 *
 * @param {string} filePath
 * @returns {object|null}
 */
function readActiveMonitor(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const data = readJsonFile(filePath);
  if (
    !data
    || typeof data !== 'object'
    || Array.isArray(data)
    || data.schemaVersion !== 1
    || typeof data.instanceId !== 'string'
    || data.instanceId === ''
    || !Number.isInteger(data.pid)
    || data.pid <= 0
    || !isOptionalNonEmptyString(data.sessionId)
    || !isOptionalNonEmptyString(data.paneId)
    || !isOptionalNonEmptyString(data.activatedNonce)
  ) {
    throw new Error(`orchestrator稼働中monitor記録が不正です: ${filePath}`);
  }
  return data;
}

/**
 * 自身の instanceId と一致する場合だけ稼働中配送 monitor の記録を削除する。
 *
 * @param {string} workspace
 * @param {string} instanceId
 * @param {string} [runtimeRoot]
 * @returns {boolean} 削除したら true
 */
function clearActiveMonitorIfMatches(workspace, instanceId, runtimeRoot) {
  const file = activeMonitorPath(workspace, runtimeRoot);
  if (!fs.existsSync(file)) return false;
  const data = readActiveMonitor(file);
  if (!data || data.instanceId !== instanceId) return false;
  try {
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

module.exports = {
  ACTIVATION_SIGNAL_FILE,
  ACTIVE_MONITOR_FILE,
  activationSignalPath,
  activeMonitorPath,
  writeActivationSignal,
  readActivationSignal,
  writeActiveMonitor,
  readActiveMonitor,
  clearActiveMonitorIfMatches,
};
