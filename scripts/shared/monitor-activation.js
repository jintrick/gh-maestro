'use strict';

// monitor-activation.js — plugin monitor の起動・復旧シグナルを読み書きする共有ヘルパー。
// /gh-maestro 実行時（gh-maestro-session-hook.js）とセッション内 /resume 時
// （orchestrator-resume-hook.js）に書き込み、待機中の msg-poll.js --plugin-monitor が読む。
//
// require されるだけのモジュール（CLIエントリポイントなし）のため --help 対象外。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ensureWorkspaceRuntimeDir, workspaceRuntimeDir } = require('./storage-layout');
const { atomicWriteJson } = require('./atomic-write');
const { readJsonFile } = require('./json-file');

const ACTIVATION_SIGNAL_FILE = 'orchestrator-monitor-activation.json';
const VALID_REASONS = new Set(['session-start', 'resume']);

function activationSignalPath(workspace, runtimeRootOverride) {
  return path.join(workspaceRuntimeDir(workspace, runtimeRootOverride), ACTIVATION_SIGNAL_FILE);
}

/**
 * 待機中の plugin monitor を稼働状態へ遷移させるシグナルを書き込む。
 *
 * @param {string} workspace resolveWorkspace() 済みの workspace
 * @param {object} params
 * @param {string} params.sessionId
 * @param {'session-start'|'resume'} params.reason
 * @param {string|null} [params.paneId]
 * @param {string} [params.runtimeRoot]
 * @param {() => Date} [params.now]
 * @param {() => string} [params.randomUUID]
 * @returns {object} 書き込んだシグナル
 */
function writeActivationSignal(workspace, params = {}) {
  const { sessionId, reason, runtimeRoot, now, randomUUID } = params;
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
  if (paneId !== null && (typeof paneId !== 'string' || paneId === '')) {
    throw new Error('起動シグナルの paneId は非空文字列または null である必要があります');
  }

  const file = activationSignalPath(workspace, runtimeRoot);
  if (runtimeRoot === undefined) ensureWorkspaceRuntimeDir(workspace, { register: false });
  else fs.mkdirSync(path.dirname(file), { recursive: true });

  const payload = {
    schemaVersion: 1,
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
 * 起動シグナルを読む。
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
    || typeof data.sessionId !== 'string'
    || data.sessionId === ''
    || typeof data.nonce !== 'string'
    || data.nonce === ''
    || !VALID_REASONS.has(data.reason)
    || (data.paneId !== null && (typeof data.paneId !== 'string' || data.paneId === ''))
  ) {
    throw new Error(`orchestrator起動シグナルが不正です: ${filePath}`);
  }
  return data;
}

module.exports = {
  ACTIVATION_SIGNAL_FILE,
  activationSignalPath,
  writeActivationSignal,
  readActivationSignal,
};
