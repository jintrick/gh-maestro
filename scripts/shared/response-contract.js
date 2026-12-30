'use strict';
// response-contract.js — 応答契約の読み書きを担当する共有モジュール
//
// 責務:
//   契約ファイル（.gh-maestro/records/<owner>/<id>/workers/<worker>/contract.json）の
//   読み書きと削除。契約のビジネスロジック（充足判定）は持たない（それは worker-exit-hook.js の責務）。
//   契約のライフサイクル管理（いつクリアするか）も持たない（それは worker-delivery.js の責務）。
//
// 契約型:
//   message-required（既定）: msg-send.js による明示的返信のみで充足
//   artifact-or-message:      指定成果物（PR）の成立または msg-send.js 返信で充足
//
// 契約ファイルの有効期限チェックは行わない。契約のライフサイクルは呼び出し側が確定的な
// 終着点で clearContract() を呼ぶことで管理する（stale expiration ガードは不要）。
//
// require されるだけのモジュール（CLIエントリポイントなし）のため --help 対象外
// （skill-asset-help ルール準拠）。

const fs = require('fs');
const path = require('path');
const { ARTIFACTS, legacyWorkerOwner, recordPath } = require('./record-paths');
const { readRecordIfExists } = require('./json-file');

// ── 定数 ──────────────────────────────────────────────────────────────────

const CONTRACT_TYPES = Object.freeze({
  MESSAGE_REQUIRED: 'message-required',
  ARTIFACT_OR_MESSAGE: 'artifact-or-message',
});

/** artifact-or-message の artifact に指定できる値（worker-exit-hook.js が充足を判定できるもの）。 */
const SUPPORTED_ARTIFACTS = Object.freeze(['pr']);

// ── パス計算 ──────────────────────────────────────────────────────────────

/**
 * 契約ディレクトリのパスを返す。
 * @param {string} workspace
 * @returns {string}
 */
function contractDir(workspace) {
  return require('./record-paths').recordRoot(workspace);
}

/**
 * 特定ワーカーの契約ファイルパスを返す。
 * @param {string} workspace
 * @param {string} workerName
 * @returns {string}
 */
function contractPath(workspace, workerName, owner = null) {
  const resolvedOwner = owner || legacyWorkerOwner(workerName);
  return recordPath(workspace, {
    ...resolvedOwner,
    workerName,
    artifact: ARTIFACTS.CONTRACT,
  });
}

// ── 操作 ──────────────────────────────────────────────────────────────────

/**
 * 契約をファイルに書き込む。
 * ディレクトリが存在しない場合は自動作成する。
 * アトミック書き込み（tmp → rename）で破損を防ぐ。
 *
 * @param {string} workspace
 * @param {string} workerName
 * @param {object} contract - { type: string, artifact?: string, issue?: number|string }
 */
function writeContract(workspace, workerName, contract) {
  const cp = contractPath(workspace, workerName);
  const dir = path.dirname(cp);
  fs.mkdirSync(dir, { recursive: true });

  const tmp = cp + '.' + Math.random().toString(36).slice(2, 8);
  fs.writeFileSync(tmp, JSON.stringify(contract, null, 2), 'utf8');
  fs.renameSync(tmp, cp);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 過去の migrate-records.js の不具合で、配送カーソルの内容が contract.json へ移されたファイルか。
 * 契約ではないので契約なしとして扱う（壊れているとみなすと、そのワーカーへの配送が止まる）。
 */
function isMisplacedCursor(value) {
  return value.type === undefined
    && Array.isArray(value.seenIds)
    && Array.isArray(value.deliveredIds)
    && isPlainObject(value.pendingDeliveries);
}

/**
 * 契約の内容がどの契約型の形にも合わなければ理由を返す。
 * @returns {string|null}
 */
function invalidContractReason(value) {
  if (!Object.values(CONTRACT_TYPES).includes(value.type)) {
    return `type が未知の値か欠けています: ${JSON.stringify(value.type)}`;
  }
  if (value.type === CONTRACT_TYPES.ARTIFACT_OR_MESSAGE && !SUPPORTED_ARTIFACTS.includes(value.artifact)) {
    return `artifact が未知の値か欠けています: ${JSON.stringify(value.artifact)}`;
  }
  return null;
}

/**
 * 契約ファイルを読み込む。
 * null を返すのは、ファイルが無いときと、中身が移行の不具合で紛れた配送カーソルのときだけ
 * （どちらも契約なし。ファイルは変えない）。壊れている・読めないときは、契約なしとして扱うと
 * 応答の義務が黙って消えるため、パスと理由を付けて throw する。有効期限チェックは行わない。
 *
 * @param {string} workspace
 * @param {string} workerName
 * @returns {object|null}
 * @throws {Error} 読み取り失敗・JSON構文エラー・契約の形に合わない
 */
function readContract(workspace, workerName) {
  const cp = contractPath(workspace, workerName);
  const record = readRecordIfExists(cp, '応答契約');
  if (!record.found) return null;
  const { value } = record;
  if (!isPlainObject(value)) {
    throw new Error(`応答契約の形式が不正です: ${cp}: JSONオブジェクトではありません`);
  }
  if (isMisplacedCursor(value)) return null;
  const reason = invalidContractReason(value);
  if (reason) throw new Error(`応答契約の形式が不正です: ${cp}: ${reason}`);
  return value;
}

/**
 * 契約ファイルを削除する（消費）。
 * ファイルが存在しない場合は何もしない（冪等）。
 *
 * @param {string} workspace
 * @param {string} workerName
 */
function clearContract(workspace, workerName) {
  const cp = contractPath(workspace, workerName);
  try {
    if (fs.existsSync(cp)) fs.unlinkSync(cp);
  } catch {
    // 削除失敗は無視（次回の writeContract で上書きされる）
  }
}

module.exports = {
  CONTRACT_TYPES,
  SUPPORTED_ARTIFACTS,
  contractDir,
  contractPath,
  writeContract,
  readContract,
  clearContract,
};
