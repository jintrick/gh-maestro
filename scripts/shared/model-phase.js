'use strict';

// model-phase.js — coder / senior-coder が計画中か実装中かを表す1つの記録を扱う。
//
// 再開時にどのモデル（planExtraArgs / extraArgs）で起動するかは、この記録だけで決まる。
// 書くのは次の3か所だけである。
//   - spawn-worker.js: 初回起動の前に planning を書く
//   - set-response-contract.js: 工程6の承認で implementation を書く
//   - worker-supervisor.js: 計画修正の依頼（kind: plan-revision）を配送し、ワーカーの生存を
//     確認した後に planning を書く
// 記録を消す操作は無い。contract.json と別ファイルにしているのは、応答契約の消費で状態が
// 消えないようにするため。
//
// 旧形式（Issue #835 以前）のワーカーは、workers.json の modelPhase と
// implementation-approved.json の2つで状態を表していた。新しい記録が無いときに限り、
// readModelPhase がその2つから状態を1度だけ導く（readLegacyModelPhase）。新しいコードは
// 旧形式の記録を書かない。旧形式のワーカーがいなくなったら、この読み替えは丸ごと消してよい。
// 理由と経緯: docs/adr/0070-coder-model-phase-single-record.md

const { atomicWriteJson } = require('./atomic-write');
const { JsonFileError, readJsonFile } = require('./json-file');
const { _validateAgainstSchema } = require('./json-schema');
const { ARTIFACTS, legacyWorkerOwner, recordPath } = require('./record-paths');

const MODEL_PHASES = Object.freeze(['planning', 'implementation']);

const MODEL_PHASE_SCHEMA = Object.freeze({
  type: 'object',
  required: ['schemaVersion', 'issue', 'workerName', 'phase', 'updatedAt'],
  additionalProperties: false,
  properties: {
    schemaVersion: { type: 'integer', minimum: 1 },
    issue: { type: 'integer', minimum: 1 },
    workerName: { type: 'string', minLength: 1 },
    phase: { type: 'string', enum: [...MODEL_PHASES] },
    updatedAt: { type: 'string', minLength: 1 },
  },
});

// 旧形式の実装承認記録（Issue #835 以前の implementation-approved.json）。読み取り専用。
const LEGACY_IMPLEMENTATION_APPROVAL_SCHEMA = Object.freeze({
  type: 'object',
  required: ['schemaVersion', 'issue', 'workerName', 'approvedAt'],
  additionalProperties: false,
  properties: {
    schemaVersion: { type: 'integer', minimum: 1 },
    issue: { type: 'integer', minimum: 1 },
    workerName: { type: 'string', minLength: 1 },
    approvedAt: { type: 'string', minLength: 1 },
  },
});

function modelPhasePath(workspace, workerName) {
  return recordPath(workspace, {
    ...legacyWorkerOwner(workerName),
    workerName,
    artifact: ARTIFACTS.MODEL_PHASE,
  });
}

function legacyImplementationApprovalPath(workspace, workerName) {
  return recordPath(workspace, {
    ...legacyWorkerOwner(workerName),
    workerName,
    artifact: ARTIFACTS.IMPLEMENTATION_APPROVAL,
  });
}

function assertIsoTimestamp(value, label, filePath) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) {
    throw new Error(`${label} が不正です: ${filePath}`);
  }
}

function validateRecord(value, schema, schemaLabel, filePath, workerName, owner) {
  const errors = _validateAgainstSchema(value, schema, schemaLabel);
  if (errors.length > 0) {
    throw new Error(`${schemaLabel} の記録が不正です: ${filePath}: ${errors.join('; ')}`);
  }
  if (value.schemaVersion !== 1) {
    throw new Error(`${schemaLabel} の記録の schemaVersion が未対応です: ${filePath}`);
  }
  if (value.issue !== Number(owner.ownerId) || value.workerName !== workerName) {
    throw new Error(`${schemaLabel} の記録の所有者が一致しません: ${filePath}`);
  }
}

/**
 * JSON の記録を読む。不在はファイルが無い（ENOENT）ときだけで、{ found: false } を返す。
 * ファイルがあれば中身が JSON の null でも { found: true, value } を返し、検証は呼び出し側で行う
 * （null を不在と取り違えて旧形式の読み替えへ進まないため）。
 * 構文エラー・ENOENT 以外の読み取り失敗は、パスを含めて例外にする（不在へ縮退させない）。
 *
 * @returns {{ found: false } | { found: true, value: unknown }}
 */
function readRecordIfExists(filePath, label) {
  try {
    return { found: true, value: readJsonFile(filePath) };
  } catch (error) {
    if (error instanceof JsonFileError && error.kind === 'read' && error.code === 'ENOENT') {
      return { found: false };
    }
    throw new Error(`${label} の記録を読み取れません: ${filePath}: ${error.message}`, { cause: error });
  }
}

/**
 * 計画中／実装中の記録を書く。
 *
 * @param {string} workspace
 * @param {string} workerName
 * @param {'planning'|'implementation'} phase
 * @param {{ updatedAt?: string }} [opts]
 * @returns {object} 書き込んだ記録
 */
function writeModelPhase(workspace, workerName, phase, opts = {}) {
  if (!MODEL_PHASES.includes(phase)) {
    throw new Error(`modelPhase の値が不正です: ${JSON.stringify(phase)}`);
  }
  const owner = legacyWorkerOwner(workerName);
  const filePath = modelPhasePath(workspace, workerName);
  const value = {
    schemaVersion: 1,
    issue: Number(owner.ownerId),
    workerName,
    phase,
    updatedAt: opts.updatedAt || new Date().toISOString(),
  };
  validateRecord(value, MODEL_PHASE_SCHEMA, 'modelPhase', filePath, workerName, owner);
  assertIsoTimestamp(value.updatedAt, 'modelPhase の記録の updatedAt', filePath);
  atomicWriteJson(filePath, value);
  return value;
}

/**
 * 旧形式のワーカー（新しい記録が無い）の状態を、旧形式の2つの記録から導く。
 * - 旧 implementation-approved.json がある → implementation
 * - 無く、workers.json の modelPhase が planning → planning
 * - どちらも無い（Issue #725 以前のワーカー） → implementation（extraArgs のまま）
 */
function readLegacyModelPhase(workspace, workerName, legacyWorkersModelPhase) {
  const owner = legacyWorkerOwner(workerName);
  const filePath = legacyImplementationApprovalPath(workspace, workerName);
  const approval = readRecordIfExists(filePath, 'implementationApproval');
  if (approval.found) {
    validateRecord(approval.value, LEGACY_IMPLEMENTATION_APPROVAL_SCHEMA, 'implementationApproval', filePath, workerName, owner);
    assertIsoTimestamp(approval.value.approvedAt, 'implementationApproval の記録の approvedAt', filePath);
    return 'implementation';
  }
  return legacyWorkersModelPhase === 'planning' ? 'planning' : 'implementation';
}

/**
 * coder / senior-coder の現在の状態を返す。モデルの選択はこの戻り値だけで決める。
 *
 * @param {string} workspace
 * @param {string} workerName
 * @param {{ legacyWorkersModelPhase?: 'planning'|null }} [opts] - workers.json の旧 modelPhase。
 *   新しい記録が無い旧形式のワーカーの読み替えにだけ使う。
 * @returns {'planning'|'implementation'}
 * @throws {Error} 記録が壊れている・読めないとき（不在扱いにしない）
 */
function readModelPhase(workspace, workerName, opts = {}) {
  const owner = legacyWorkerOwner(workerName);
  const filePath = modelPhasePath(workspace, workerName);
  const record = readRecordIfExists(filePath, 'modelPhase');
  if (!record.found) {
    return readLegacyModelPhase(workspace, workerName, opts.legacyWorkersModelPhase ?? null);
  }
  const value = record.value;
  validateRecord(value, MODEL_PHASE_SCHEMA, 'modelPhase', filePath, workerName, owner);
  assertIsoTimestamp(value.updatedAt, 'modelPhase の記録の updatedAt', filePath);
  return value.phase;
}

module.exports = {
  MODEL_PHASES,
  modelPhasePath,
  writeModelPhase,
  readModelPhase,
};
