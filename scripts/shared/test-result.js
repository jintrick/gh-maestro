'use strict';

// test-result.js — test runner が作成する実行結果成果物の共通契約。
// v1 は従来の単一結果として読み書きを維持し、通常経路は v2 の層別集合を使う。

const fs = require('fs');
const path = require('path');
const { atomicWriteJson } = require('./atomic-write');
const { calculateWorktreeContentHash, calculateCommitContentHash } = require('./test-content');
const {
  workspaceRuntimeDir,
  assertValidWorkspace,
  assertDisjointRoots,
} = require('./storage-layout');

const TEST_RESULT_SCHEMA_VERSION = 1;
const TEST_RESULT_AGGREGATE_SCHEMA_VERSION = 2;
const TEST_RESULT_PRODUCER = 'gh-maestro-test-runner';
const TEST_RESULT_PROVENANCE = 'test-runner';
const TEST_RESULT_FILE_NAME = 'test-result.json';
const TEST_RESULT_INVALIDATION_FILE_NAME = 'test-result.invalidated';
const TEST_RESULT_LOCK_FILE_NAME = `${TEST_RESULT_FILE_NAME}.lock`;
const TEST_RESULT_SCOPES = Object.freeze(new Set(['full', 'partial']));
const TEST_RESULT_STATUSES = Object.freeze(new Set(['complete', 'unavailable']));
const TEST_RESULT_OUTCOMES = Object.freeze(new Set(['pass', 'fail']));
const LINT_RESULT_STATUSES = Object.freeze(new Set(['complete', 'unavailable', 'undefined']));
const LINT_RESULT_OUTCOMES = Object.freeze(new Set(['pass', 'findings']));
const STATIC_CHECK_STATUSES = Object.freeze(new Set(['complete', 'unavailable', 'undefined']));
const STATIC_CHECK_OUTCOMES = Object.freeze(new Set(['pass', 'fail']));
const TAP_COUNT_FIELDS = Object.freeze(['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']);
const TEST_CONTENT_HASH_RE = /^[0-9a-f]{64}$/;
const PUBLIC_TEST_COMMANDS = Object.freeze({
  full: 'npm test',
  slow: 'npm run test:slow',
  fallback: 'test runner',
});

const PUBLIC_TEST_REASON_CODES = Object.freeze(new Set([
  'content-mismatch',
  'content-snapshot-failed',
  'module-not-found',
  'test-file-not-found',
  'no-test-output',
  'no-tests-executed',
  'runner-start-failed',
  'runner-abnormal-exit',
  'slow-result-missing',
  'unavailable',
]));

function publicTestCommand(layerOrName, scope) {
  const name = typeof layerOrName === 'string'
    ? layerOrName
    : layerOrName && typeof layerOrName.layer === 'string' ? layerOrName.layer : '';
  const layerScope = typeof layerOrName === 'object' && layerOrName
    ? layerOrName.scope
    : scope;
  if (name === 'slow') return PUBLIC_TEST_COMMANDS.slow;
  if (name === 'full' || layerScope === 'full') return PUBLIC_TEST_COMMANDS.full;
  return PUBLIC_TEST_COMMANDS.fallback;
}

function publicTestReason(reason, fallback = 'unavailable') {
  const text = typeof reason === 'string' ? reason : '';
  const known = [...PUBLIC_TEST_REASON_CODES].find((code) => text === code);
  if (known) return known;
  if (/\b(?:Cannot find module|Cannot find package|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|ModuleNotFoundError)\b/i.test(text)) return 'module-not-found';
  if (/\b(?:Could not find|No such file or directory)\b/i.test(text)) return 'test-file-not-found';
  if (/\bno[- ]test[- ]output\b/i.test(text)) return 'no-test-output';
  if (/\bno[- ]tests[- ]executed\b/i.test(text)) return 'no-tests-executed';
  if (/\brunner-start-failed\b/i.test(text)) return 'runner-start-failed';
  if (/\brunner-abnormal-exit\b/i.test(text)) return 'runner-abnormal-exit';
  if (/\bslow-result-missing\b/i.test(text)) return 'slow-result-missing';
  return PUBLIC_TEST_REASON_CODES.has(fallback) ? fallback : 'unavailable';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizedWorktree(worktree = process.cwd()) {
  const base = typeof worktree === 'string' && worktree.trim() ? worktree : process.cwd();
  return path.resolve(base);
}

function testResultPath(worktree = process.cwd()) {
  const base = normalizedWorktree(worktree);
  assertValidWorkspace(base);
  assertDisjointRoots();
  const resultPath = path.join(workspaceRuntimeDir(base), TEST_RESULT_FILE_NAME);
  const relative = path.relative(base, resultPath);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
    throw new Error(`test result artifact path must be outside the worktree: ${resultPath}`);
  }
  return resultPath;
}

function testResultInvalidationPath(worktree = process.cwd()) {
  return path.join(path.dirname(testResultPath(worktree)), TEST_RESULT_INVALIDATION_FILE_NAME);
}

function testResultLockPath(worktree = process.cwd()) {
  return path.join(path.dirname(testResultPath(worktree)), TEST_RESULT_LOCK_FILE_NAME);
}

function clearTestResultInvalidation(worktree) {
  try {
    fs.unlinkSync(testResultInvalidationPath(worktree));
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
}

function invalidateTestResultArtifact(worktree, reason = 'artifact-refresh-failed') {
  const markerPath = testResultInvalidationPath(worktree);
  return atomicWriteJson(markerPath, {
    schemaVersion: TEST_RESULT_SCHEMA_VERSION,
    reason: typeof reason === 'string' && reason.trim() ? reason : 'artifact-refresh-failed',
    recordedAt: new Date().toISOString(),
  });
}

function readTestResultInvalidation(markerPath) {
  let raw;
  try {
    raw = fs.readFileSync(markerPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    return 'artifact-invalidated';
  }
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) && typeof parsed.reason === 'string' && parsed.reason.trim()
      ? parsed.reason : 'artifact-invalidated';
  } catch {
    return 'artifact-invalidated';
  }
}

function parseNonNegativeInteger(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    return { ok: false, error: `${field} must be a non-negative safe integer` };
  }
  return { ok: true, value };
}

function parseTapSummary(output) {
  if (typeof output !== 'string' || !output) return { ok: false, error: 'test runner output is empty' };
  const summary = {};
  const seen = new Set();
  const re = /^#\s+(tests|pass|fail|cancelled|skipped|todo)\s+([0-9]+)\s*$/gm;
  let match;
  while ((match = re.exec(output)) !== null) {
    const field = match[1];
    if (seen.has(field)) return { ok: false, error: `duplicate TAP summary field: ${field}` };
    seen.add(field);
    const value = Number(match[2]);
    const parsed = parseNonNegativeInteger(value, field);
    if (!parsed.ok) return parsed;
    summary[field] = value;
  }
  for (const field of ['tests', 'pass', 'fail']) {
    if (!Object.prototype.hasOwnProperty.call(summary, field)) {
      return { ok: false, error: `missing TAP summary field: ${field}` };
    }
  }
  for (const field of ['cancelled', 'skipped', 'todo']) {
    if (!Object.prototype.hasOwnProperty.call(summary, field)) summary[field] = 0;
  }
  return { ok: true, summary };
}

const TAP_FAILURE_LINE_RE = /^\s*not ok(?:\s+[0-9]+)?\s+-\s+(.+?)\s*$/;
const TAP_FAILURE_DETAIL_LIMITS = Object.freeze({ location: 200, error: 300, expected: 200, actual: 200 });
// slow 層の申告に載せる失敗の中身の件数上限。申告の表示上限と揃える。
const MAX_FAILURE_DETAILS = 5;

// TAP の not ok ブロックを、テスト名と直後の診断ブロック（--- から ... まで）の行に分けて返す。
// SKIP/TODO とスイート集約行は失敗として数えない。
function scanTapFailures(output) {
  if (typeof output !== 'string' || !output) return [];
  const lines = output.split(/\r?\n/);
  const failures = [];

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(TAP_FAILURE_LINE_RE);
    if (!match) continue;

    const testName = match[1].trim();
    if (/#\s*(?:TODO|SKIP)\b/i.test(testName)) {
      continue;
    }

    const block = [];
    let isSuite = false;
    for (let j = i + 1; j < lines.length; j++) {
      const nextLine = lines[j];
      if (/^\s*(?:ok|not ok|[0-9]+\.\.[0-9]+|# Subtest:)/.test(nextLine)) {
        break;
      }
      if (/^\s*type:\s*['"]?suite['"]?/.test(nextLine) || /^\s*failureType:\s*['"]?subtestsFailed['"]?/.test(nextLine)) {
        isSuite = true;
      }
      if (/^\s*\.\.\.\s*$/.test(nextLine)) {
        break;
      }
      block.push(nextLine);
    }

    if (!isSuite && testName) {
      failures.push({ name: testName, block });
    }
  }

  return failures;
}

function parseTapFailures(output) {
  return scanTapFailures(output).map(failure => failure.name);
}

function unquoteYamlScalar(text) {
  const trimmed = text.trim();
  const quoted = trimmed.match(/^'(.*)'$/) || trimmed.match(/^"(.*)"$/);
  return quoted ? quoted[1].replace(/''/g, "'") : trimmed;
}

function truncateText(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// node:test の TAP 診断ブロック（YAML風）から、トップレベルのキーごとの値を読む。
// 複数行の値（| の block scalar、インデントされた複数行の map）は、空行を除いて ' ⏎ ' で連結する。
// stack など読まないキーの値は捨てる。
function parseTapDiagnostics(lines) {
  const fields = {};
  const keyRe = /^(\s*)([A-Za-z_][A-Za-z0-9_]*):(?:\s+(.*))?$/;
  const indentOf = line => line.match(/^\s*/)[0].length;
  let baseIndent = null;
  let i = 0;
  while (i < lines.length) {
    const match = lines[i].match(keyRe);
    if (!match) { i++; continue; }
    const indent = match[1].length;
    if (baseIndent === null) baseIndent = indent;
    if (indent !== baseIndent) { i++; continue; }

    const key = match[2];
    const rest = (match[3] || '').trim();
    const continuation = [];
    let j = i + 1;
    while (j < lines.length && (lines[j].trim() === '' || indentOf(lines[j]) > baseIndent)) {
      if (lines[j].trim() !== '') continuation.push(lines[j].trim());
      j++;
    }
    const isBlockScalar = /^[|>][-+]?$/.test(rest);
    if (isBlockScalar || rest === '') {
      if (continuation.length > 0) fields[key] = continuation.join(' ⏎ ');
    } else {
      fields[key] = unquoteYamlScalar(rest);
    }
    i = j;
  }
  return fields;
}

// 失敗テストごとに、場所・エラー・期待値・実際値を取り出す。取れない項目は省く。
// 名前は failedTests と同じ文字列。件数の上限はここでは掛けず、呼び出し側が掛ける。
function parseTapFailureDetails(output) {
  return scanTapFailures(output).map(({ name, block }) => {
    const fields = parseTapDiagnostics(block);
    const detail = { name };
    for (const key of Object.keys(TAP_FAILURE_DETAIL_LIMITS)) {
      if (typeof fields[key] === 'string' && fields[key] !== '') {
        detail[key] = truncateText(fields[key], TAP_FAILURE_DETAIL_LIMITS[key]);
      }
    }
    return detail;
  });
}

function validateCountFields(value, required) {
  for (const field of required) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) {
      return { ok: false, error: `missing test result field: ${field}` };
    }
  }
  for (const field of TAP_COUNT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(value, field)) continue;
    const parsed = parseNonNegativeInteger(value[field], field);
    if (!parsed.ok) return parsed;
  }
  return { ok: true };
}

function validateDynamicConcurrencyResult(value, fieldPrefix) {
  if (!isPlainObject(value)) return { ok: false, error: `${fieldPrefix} must be a JSON object` };
  if (!Number.isSafeInteger(value.value) || value.value < 1) {
    return { ok: false, error: `${fieldPrefix}.value must be a positive safe integer` };
  }
  if (value.cpuCount !== null
      && (!Number.isSafeInteger(value.cpuCount) || value.cpuCount < 1)) {
    return { ok: false, error: `${fieldPrefix}.cpuCount must be null or a positive safe integer` };
  }
  if (value.reviewJobCount !== null
      && (!Number.isSafeInteger(value.reviewJobCount) || value.reviewJobCount < 0)) {
    return { ok: false, error: `${fieldPrefix}.reviewJobCount must be null or a non-negative safe integer` };
  }
  if (value.status !== 'complete' && value.status !== 'unavailable') {
    return { ok: false, error: `${fieldPrefix}.status is invalid` };
  }
  if (!Array.isArray(value.unavailableInputs)
      || value.unavailableInputs.some(input => !['cpuCount', 'reviewJobCount'].includes(input))) {
    return { ok: false, error: `${fieldPrefix}.unavailableInputs is invalid` };
  }
  const unavailableInputs = [...new Set(value.unavailableInputs)].sort();
  if (unavailableInputs.length !== value.unavailableInputs.length) {
    return { ok: false, error: `${fieldPrefix}.unavailableInputs contains duplicates` };
  }
  const expectedUnavailableInputs = [
    ...(value.cpuCount === null ? ['cpuCount'] : []),
    ...(value.reviewJobCount === null ? ['reviewJobCount'] : []),
  ].sort();
  if (unavailableInputs.join('|') !== expectedUnavailableInputs.join('|')) {
    return { ok: false, error: `${fieldPrefix}.unavailableInputs does not match missing inputs` };
  }
  const hasUnavailableInput = expectedUnavailableInputs.length > 0;
  if (value.status === 'complete'
      && (hasUnavailableInput || value.unavailableInputs.length > 0)) {
    return { ok: false, error: `${fieldPrefix} complete status requires all inputs` };
  }
  if (value.status === 'unavailable'
      && (!hasUnavailableInput || value.unavailableInputs.length === 0)) {
    return { ok: false, error: `${fieldPrefix} unavailable status requires a missing input` };
  }
  return { ok: true };
}

const FAILURE_DETAIL_TEXT_FIELDS = ['location', 'error', 'expected', 'actual'];

// 型が不正な失敗の中身を、黙って捨てず拒否する（読み取り側が中身なしへ縮退しないため）。
function validateFailureDetails(value) {
  if (!Array.isArray(value)) return { ok: false, error: 'failureDetails must be an array' };
  if (value.length > MAX_FAILURE_DETAILS) return { ok: false, error: `failureDetails must have at most ${MAX_FAILURE_DETAILS} items` };
  for (const item of value) {
    if (!isPlainObject(item)) return { ok: false, error: 'failureDetails items must be JSON objects' };
    if (typeof item.name !== 'string' || !item.name) return { ok: false, error: 'failureDetails item name is required' };
    for (const field of FAILURE_DETAIL_TEXT_FIELDS) {
      if (item[field] !== undefined && typeof item[field] !== 'string') {
        return { ok: false, error: `failureDetails item ${field} must be a string` };
      }
    }
  }
  return { ok: true };
}

function validateResultFields(value, fieldPrefix, { requireLayer = false } = {}) {
  if (!isPlainObject(value)) return { ok: false, error: `${fieldPrefix} must be a JSON object` };
  if (requireLayer && (typeof value.layer !== 'string' || !value.layer.trim())) return { ok: false, error: `${fieldPrefix} layer is required` };
  if (typeof value.scope !== 'string' || !TEST_RESULT_SCOPES.has(value.scope)) return { ok: false, error: `${fieldPrefix} scope is invalid` };
  if (typeof value.status !== 'string' || !TEST_RESULT_STATUSES.has(value.status)) return { ok: false, error: `${fieldPrefix} status is invalid` };
  if (typeof value.command !== 'string' || !value.command.trim()) return { ok: false, error: `${fieldPrefix} command is required` };
  if (typeof value.recordedAt !== 'string' || !value.recordedAt.trim()) return { ok: false, error: `${fieldPrefix} recordedAt is required` };
  if (value.failedTests !== undefined) {
    if (!Array.isArray(value.failedTests) || value.failedTests.some(t => typeof t !== 'string')) {
      return { ok: false, error: `${fieldPrefix} failedTests must be an array of strings` };
    }
  }
  if (value.testFiles !== undefined) {
    if (!Array.isArray(value.testFiles) || value.testFiles.length === 0
        || value.testFiles.some(file => typeof file !== 'string' || !file.trim())) {
      return { ok: false, error: `${fieldPrefix} testFiles must be a non-empty array of strings` };
    }
  }
  if (value.failureDetails !== undefined) {
    const details = validateFailureDetails(value.failureDetails);
    if (!details.ok) return { ok: false, error: `${fieldPrefix} ${details.error}` };
  }
  if (value.status === 'complete') {
    if (value.outcome !== undefined && (typeof value.outcome !== 'string' || !TEST_RESULT_OUTCOMES.has(value.outcome))) return { ok: false, error: `${fieldPrefix} complete outcome is invalid` };
    const counts = validateCountFields(value, []);
    if (!counts.ok) return counts;
    const hasFail = Object.prototype.hasOwnProperty.call(value, 'fail');
    const hasPass = Object.prototype.hasOwnProperty.call(value, 'pass');
    if (hasFail !== hasPass) return { ok: false, error: `${fieldPrefix} fail and pass must be provided together` };
    if (value.outcome === undefined && !hasFail) return { ok: false, error: `${fieldPrefix} complete must include outcome or fail/pass counts` };
    if (hasFail && Object.prototype.hasOwnProperty.call(value, 'tests') && value.fail + value.pass > value.tests) return { ok: false, error: `${fieldPrefix} counts exceed tests count` };
    if (typeof value.testedContentHash !== 'string' || !TEST_CONTENT_HASH_RE.test(value.testedContentHash)) return { ok: false, error: `${fieldPrefix} complete must include a testedContentHash` };
  } else {
    if (typeof value.reason !== 'string' || !value.reason.trim()) return { ok: false, error: `${fieldPrefix} unavailable must include a reason` };
    const counts = validateCountFields(value, []);
    if (!counts.ok) return counts;
  }
  if (value.testedHead !== undefined && value.testedHead !== null && (typeof value.testedHead !== 'string' || !/^[0-9a-fA-F]{7,40}$/.test(value.testedHead))) return { ok: false, error: `${fieldPrefix} testedHead is invalid` };
  if (value.executionLogPath !== undefined && (typeof value.executionLogPath !== 'string' || !value.executionLogPath.trim())) return { ok: false, error: `${fieldPrefix} executionLogPath is invalid` };
  if (value.executor !== undefined && (typeof value.executor !== 'string' || !value.executor.trim())) return { ok: false, error: `${fieldPrefix} executor is invalid` };
  if (value.dynamicConcurrency !== undefined) {
    const concurrency = validateDynamicConcurrencyResult(value.dynamicConcurrency, `${fieldPrefix} dynamicConcurrency`);
    if (!concurrency.ok) return concurrency;
  }
  return { ok: true, value };
}

function validateLayerResult(value, fieldPrefix = 'test result') {
  return validateResultFields(value, fieldPrefix, { requireLayer: true });
}

function validateLintResult(value, fieldPrefix = 'lint result') {
  if (!isPlainObject(value)) return { ok: false, error: `${fieldPrefix} must be a JSON object` };
  if (typeof value.status !== 'string' || !LINT_RESULT_STATUSES.has(value.status)) return { ok: false, error: `${fieldPrefix} status is invalid` };
  if (typeof value.command !== 'string' || !value.command.trim()) return { ok: false, error: `${fieldPrefix} command is required` };
  if (typeof value.recordedAt !== 'string' || !value.recordedAt.trim()) return { ok: false, error: `${fieldPrefix} recordedAt is required` };
  if (value.status === 'complete') {
    if (typeof value.outcome !== 'string' || !LINT_RESULT_OUTCOMES.has(value.outcome)) return { ok: false, error: `${fieldPrefix} complete outcome is invalid` };
    if (!Number.isSafeInteger(value.findingCount) || value.findingCount < 0) return { ok: false, error: `${fieldPrefix} findingCount is invalid` };
    if (typeof value.testedContentHash !== 'string' || !TEST_CONTENT_HASH_RE.test(value.testedContentHash)) return { ok: false, error: `${fieldPrefix} complete must include a testedContentHash` };
  } else if (value.status === 'undefined') {
    for (const field of ['outcome', 'findingCount', 'reason']) {
      if (value[field] !== undefined) return { ok: false, error: `${fieldPrefix} undefined cannot have ${field}` };
    }
    if (typeof value.testedContentHash !== 'string' || !TEST_CONTENT_HASH_RE.test(value.testedContentHash)) return { ok: false, error: `${fieldPrefix} undefined must include a testedContentHash` };
  } else if (typeof value.reason !== 'string' || !value.reason.trim()) {
    return { ok: false, error: `${fieldPrefix} unavailable must include a reason` };
  }
  if (value.testedHead !== undefined && value.testedHead !== null && (typeof value.testedHead !== 'string' || !/^[0-9a-fA-F]{7,40}$/.test(value.testedHead))) return { ok: false, error: `${fieldPrefix} testedHead is invalid` };
  return { ok: true, value };
}

function validateStaticCheckResult(value, fieldPrefix = 'static check result') {
  if (!isPlainObject(value)) return { ok: false, error: `${fieldPrefix} must be a JSON object` };
  if (!STATIC_CHECK_STATUSES.has(value.status)) return { ok: false, error: `${fieldPrefix} status is invalid` };
  if (typeof value.command !== 'string' || !value.command.trim()) return { ok: false, error: `${fieldPrefix} command is required` };
  if (typeof value.recordedAt !== 'string' || !value.recordedAt.trim()) return { ok: false, error: `${fieldPrefix} recordedAt is required` };
  if (value.status === 'complete') {
    if (!STATIC_CHECK_OUTCOMES.has(value.outcome)) return { ok: false, error: `${fieldPrefix} outcome is invalid` };
    if (!Number.isSafeInteger(value.exitCode) || value.exitCode < 0) return { ok: false, error: `${fieldPrefix} exitCode is invalid` };
    if (typeof value.testedContentHash !== 'string' || !TEST_CONTENT_HASH_RE.test(value.testedContentHash)) return { ok: false, error: `${fieldPrefix} complete must include a testedContentHash` };
    if (value.outcome === 'pass' && value.exitCode !== 0) return { ok: false, error: `${fieldPrefix} pass requires exitCode 0` };
    if (value.outcome === 'fail' && value.exitCode === 0) return { ok: false, error: `${fieldPrefix} fail requires a nonzero exitCode` };
  } else if (value.status === 'unavailable') {
    if (typeof value.reason !== 'string' || !value.reason.trim()) return { ok: false, error: `${fieldPrefix} unavailable must include a reason` };
    if (value.exitCode !== null && value.exitCode !== undefined && (!Number.isSafeInteger(value.exitCode) || value.exitCode < 0)) return { ok: false, error: `${fieldPrefix} exitCode is invalid` };
  }
  if (value.status === 'undefined' && value.outcome !== undefined) return { ok: false, error: `${fieldPrefix} undefined cannot have an outcome` };
  if (value.testedHead !== undefined && value.testedHead !== null && (typeof value.testedHead !== 'string' || !/^[0-9a-fA-F]{7,40}$/.test(value.testedHead))) return { ok: false, error: `${fieldPrefix} testedHead is invalid` };
  return { ok: true, value };
}

function validateLegacyTestResultArtifact(value) {
  if (!isPlainObject(value)) return { ok: false, error: 'test result artifact must be a JSON object' };
  if (value.schemaVersion !== TEST_RESULT_SCHEMA_VERSION) return { ok: false, error: `unsupported test result schemaVersion: ${JSON.stringify(value.schemaVersion)}` };
  if (value.producer !== TEST_RESULT_PRODUCER) return { ok: false, error: 'test result artifact producer is invalid' };
  if (value.provenance !== TEST_RESULT_PROVENANCE) return { ok: false, error: 'test result artifact provenance is invalid' };
  return validateResultFields(value, 'test result artifact');
}

function validateAggregateTestResultArtifact(value) {
  if (!isPlainObject(value)) return { ok: false, error: 'test result aggregate must be a JSON object' };
  if (value.schemaVersion !== TEST_RESULT_AGGREGATE_SCHEMA_VERSION) return { ok: false, error: 'unsupported aggregate schemaVersion' };
  if (value.producer !== TEST_RESULT_PRODUCER) return { ok: false, error: 'test result aggregate producer is invalid' };
  if (value.provenance !== TEST_RESULT_PROVENANCE) return { ok: false, error: 'test result aggregate provenance is invalid' };
  if (typeof value.recordedAt !== 'string' || !value.recordedAt.trim()) return { ok: false, error: 'test result aggregate recordedAt is required' };
  if (!isPlainObject(value.layers) || Object.keys(value.layers).length === 0) return { ok: false, error: 'test result aggregate layers are required' };
  for (const [name, rawLayer] of Object.entries(value.layers)) {
    const layer = isPlainObject(rawLayer) ? { ...rawLayer, layer: rawLayer.layer || name } : rawLayer;
    const validated = validateLayerResult(layer, `layer ${name}`);
    if (!validated.ok) return validated;
    if (validated.value.layer !== name) return { ok: false, error: `layer ${name} has a mismatched name` };
  }
  if (value.lint !== undefined) {
    const lint = validateLintResult(value.lint);
    if (!lint.ok) return lint;
  }
  if (value.checks !== undefined) {
    if (!isPlainObject(value.checks)) return { ok: false, error: 'test result aggregate checks must be an object' };
    for (const [name, check] of Object.entries(value.checks)) {
      const validated = name === 'lint'
        ? validateLintResult(check, `${name} result`)
        : validateStaticCheckResult(check, `${name} result`);
      if (!validated.ok) return validated;
    }
    if (value.checks.lint && value.lint && JSON.stringify(value.checks.lint) !== JSON.stringify(value.lint)) return { ok: false, error: 'lint compatibility field does not match checks.lint' };
  }
  if (value.testedHead !== undefined && value.testedHead !== null && (typeof value.testedHead !== 'string' || !/^[0-9a-fA-F]{7,40}$/.test(value.testedHead))) return { ok: false, error: 'test result aggregate testedHead is invalid' };
  return { ok: true, value };
}

function validateTestResultArtifact(value) {
  return value && value.schemaVersion === TEST_RESULT_AGGREGATE_SCHEMA_VERSION
    ? validateAggregateTestResultArtifact(value)
    : validateLegacyTestResultArtifact(value);
}

function writeTestResultArtifact(worktree, artifact) {
  const validated = validateLegacyTestResultArtifact(artifact);
  if (!validated.ok) throw new Error(validated.error);
  const base = normalizedWorktree(worktree);
  const resultPath = testResultPath(base);
  fs.mkdirSync(path.dirname(resultPath), { recursive: true });
  const writtenPath = atomicWriteJson(resultPath, artifact);
  clearTestResultInvalidation(base);
  return writtenPath;
}

function acquireResultLock(worktree) {
  const lockPath = testResultLockPath(worktree);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let fd;
  try { fd = fs.openSync(lockPath, 'wx'); } catch (error) { throw new Error(`test result aggregate lock is unavailable: ${error.message}`); }
  return { fd, lockPath };
}

function releaseResultLock(lock) {
  try { if (lock && Number.isInteger(lock.fd)) fs.closeSync(lock.fd); } catch {}
  try { if (lock && lock.lockPath) fs.unlinkSync(lock.lockPath); } catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
}

function readAggregateFromDisk(resultPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    const validated = validateAggregateTestResultArtifact(parsed);
    return validated.ok ? validated.value : null;
  } catch { return null; }
}

/** 内容指紋が一致する（または判定不能な）他層を保持したまま、1層だけを原子的に更新する。 */
function writeTestResultLayer(worktree, layerArtifact, checksOrLint) {
  const layer = { ...layerArtifact };
  if (typeof layer.layer !== 'string' || !layer.layer.trim()) throw new Error('test result layer is required');
  layer.layer = layer.layer.trim();
  const validatedLayer = validateLayerResult(layer, `layer ${layer.layer}`);
  if (!validatedLayer.ok) throw new Error(validatedLayer.error);
  const base = normalizedWorktree(worktree);
  const resultPath = testResultPath(base);
  const lock = acquireResultLock(base);
  try {
    const current = readAggregateFromDisk(resultPath);
    // トップレベル testedHead は最後に書き込んだプロセスの HEAD を記録する参考値であり、
    // 層の保持判定や妥当性判定などの判断ロジックには使用されない。
    // 層の同一性保持判定および妥当性判定はいずれも testedContentHash で判定する。
    const incomingHead = layer.testedHead || null;
    const incomingHash = typeof layer.testedContentHash === 'string' && layer.testedContentHash.trim()
      ? layer.testedContentHash.trim().toLowerCase()
      : null;
    const layers = {};
    if (current && isPlainObject(current.layers)) {
      for (const [name, existingLayer] of Object.entries(current.layers)) {
        if (!isPlainObject(existingLayer)) continue;
        const existingHash = typeof existingLayer.testedContentHash === 'string' && existingLayer.testedContentHash.trim()
          ? existingLayer.testedContentHash.trim().toLowerCase()
          : null;
        // 既存の層を捨てるのは、既存と今回の層の testedContentHash が両方存在し、
        // かつ異なると積極的に判定できたときだけとする。片方でも指紋を持たない場合
        // （poll-pr が書く unavailable 層など）や指紋が一致する場合は保持する。
        const discard = Boolean(incomingHash && existingHash && incomingHash !== existingHash);
        if (!discard) {
          layers[name] = existingLayer;
        }
      }
    }
    layers[layer.layer] = layer;
    const aggregate = {
      schemaVersion: TEST_RESULT_AGGREGATE_SCHEMA_VERSION,
      producer: TEST_RESULT_PRODUCER,
      provenance: TEST_RESULT_PROVENANCE,
      recordedAt: new Date().toISOString(),
      testedHead: incomingHead,
      layers,
    };
    const incomingChecks = checksOrLint && (checksOrLint.lint || checksOrLint.typecheck)
      ? checksOrLint
      : (checksOrLint !== undefined ? { lint: checksOrLint } : {});
    const checks = {};
    if (current && current.checks) {
      for (const [name, check] of Object.entries(current.checks)) {
        if (incomingHash && (!check || check.testedContentHash !== incomingHash)) continue;
        checks[name] = check;
      }
    }
    Object.assign(checks, incomingChecks);
    if (!Object.keys(checks).length && current && current.lint && (!incomingHash || current.lint.testedContentHash === incomingHash)) checks.lint = current.lint;
    if (checks) {
      aggregate.checks = checks;
      if (checks.lint !== undefined) aggregate.lint = checks.lint;
    } else if (current && current.lint !== undefined) aggregate.lint = current.lint;
    const validated = validateAggregateTestResultArtifact(aggregate);
    if (!validated.ok) throw new Error(validated.error);
    fs.mkdirSync(path.dirname(resultPath), { recursive: true });
    const writtenPath = atomicWriteJson(resultPath, aggregate);
    clearTestResultInvalidation(base);
    return writtenPath;
  } finally {
    releaseResultLock(lock);
  }
}

function layerForRead(layer) {
  return {
    layer: layer.layer,
    scope: layer.scope,
    status: layer.status,
    ...(layer.outcome !== undefined ? { outcome: layer.outcome } : {}),
    ...Object.fromEntries(TAP_COUNT_FIELDS.filter(field => Object.prototype.hasOwnProperty.call(layer, field)).map(field => [field, layer[field]])),
    ...(Array.isArray(layer.failedTests) ? { failedTests: layer.failedTests } : {}),
    ...(Array.isArray(layer.failureDetails) ? { failureDetails: layer.failureDetails } : {}),
    ...(Array.isArray(layer.testFiles) ? { testFiles: layer.testFiles } : {}),
    command: layer.command,
    recordedAt: layer.recordedAt,
    testedHead: layer.testedHead || undefined,
    ...(layer.testedContentHash ? { testedContentHash: layer.testedContentHash } : {}),
    ...(layer.reason ? { reason: layer.reason } : {}),
    ...(layer.executor ? { executor: layer.executor } : {}),
    ...(layer.executionLogPath ? { executionLogPath: layer.executionLogPath } : {}),
    ...(layer.dynamicConcurrency ? { dynamicConcurrency: layer.dynamicConcurrency } : {}),
  };
}

function readTestResultArtifact(worktree = process.cwd()) {
  const resultPath = testResultPath(worktree);
  const invalidationReason = readTestResultInvalidation(testResultInvalidationPath(worktree));
  if (invalidationReason) return { ok: false, kind: 'unavailable', reason: invalidationReason, path: resultPath };
  let raw;
  try {
    raw = fs.readFileSync(resultPath, 'utf8');
  } catch (error) {
    return { ok: false, kind: error && error.code === 'ENOENT' ? 'missing' : 'unreadable', reason: error && error.code === 'ENOENT' ? 'missing' : 'unreadable', path: resultPath };
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { ok: false, kind: 'invalid', reason: 'invalid-json', path: resultPath }; }
  const validated = validateTestResultArtifact(parsed);
  if (!validated.ok) return { ok: false, kind: 'invalid', reason: 'invalid-artifact', path: resultPath };
  if (parsed.schemaVersion === TEST_RESULT_AGGREGATE_SCHEMA_VERSION) {
    return {
      ok: true,
      path: resultPath,
      result: {
        provenance: parsed.provenance,
        scope: 'aggregate',
        command: 'layered test execution',
        recordedAt: parsed.recordedAt,
        testedHead: parsed.testedHead || undefined,
        layers: Object.fromEntries(Object.entries(parsed.layers).map(([name, layer]) => [name, layerForRead(layer)])),
        ...(parsed.lint !== undefined ? { lint: parsed.lint } : {}),
        ...(parsed.checks !== undefined ? { checks: parsed.checks } : {}),
        ...(parsed.checks && parsed.checks.typecheck !== undefined ? { typecheck: parsed.checks.typecheck } : {}),
      },
    };
  }
  if (parsed.status !== 'complete') return { ok: false, kind: 'unavailable', reason: parsed.reason, path: resultPath };
  return {
    ok: true,
    path: resultPath,
    result: {
      provenance: parsed.provenance,
      scope: parsed.scope,
      ...(parsed.outcome !== undefined ? { outcome: parsed.outcome } : {}),
      ...Object.fromEntries(TAP_COUNT_FIELDS.filter(field => Object.prototype.hasOwnProperty.call(parsed, field)).map(field => [field, parsed[field]])),
      ...(Array.isArray(parsed.failedTests) ? { failedTests: parsed.failedTests } : {}),
      ...(Array.isArray(parsed.failureDetails) ? { failureDetails: parsed.failureDetails } : {}),
      command: parsed.command,
      recordedAt: parsed.recordedAt,
      testedHead: parsed.testedHead || undefined,
      testedContentHash: parsed.testedContentHash,
    },
  };
}

module.exports = {
  TEST_RESULT_SCHEMA_VERSION,
  TEST_RESULT_AGGREGATE_SCHEMA_VERSION,
  TEST_RESULT_PRODUCER,
  TEST_RESULT_PROVENANCE,
  TEST_RESULT_FILE_NAME,
  TEST_RESULT_INVALIDATION_FILE_NAME,
  TEST_RESULT_LOCK_FILE_NAME,
  TEST_RESULT_SCOPES,
  TEST_RESULT_STATUSES,
  TEST_RESULT_OUTCOMES,
  LINT_RESULT_STATUSES,
  LINT_RESULT_OUTCOMES,
  TAP_COUNT_FIELDS,
  TEST_CONTENT_HASH_RE,
  PUBLIC_TEST_COMMANDS,
  PUBLIC_TEST_REASON_CODES,
  publicTestCommand,
  publicTestReason,
  calculateWorktreeContentHash,
  calculateCommitContentHash,
  testResultPath,
  testResultInvalidationPath,
  testResultLockPath,
  clearTestResultInvalidation,
  invalidateTestResultArtifact,
  parseTapSummary,
  parseTapFailures,
  parseTapFailureDetails,
  MAX_FAILURE_DETAILS,
  validateLayerResult,
  validateLintResult,
  validateStaticCheckResult,
  validateTestResultArtifact,
  writeTestResultArtifact,
  writeTestResultLayer,
  readTestResultArtifact,
};
