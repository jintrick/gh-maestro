#!/usr/bin/env node
'use strict';

// run-tests.js — 宣言されたテスト層と静的検査の実行、結果成果物の生成を一体化する。
//
// このスクリプト自身が runtime root へ成果物を書き出すため、コーダーが fail/pass を
// 数えて申告コマンドへ入力する経路はない。子プロセスの終了コードを基本の結果とし、
// 起動前異常終了を示すプロセス／出力の証拠がある場合だけ unavailable として保存する。
// 読めるテスト件数は付加情報として保存する。

const { spawnSync } = require('./shared/child-process');
const fs = require('fs');
const path = require('path');
const { resolveGitHead } = require('./shared/git-head');
const { parseFlags, resolveWorkspace } = require('./shared/workspace');
const { resolveTestConfig } = require('./shared/resolve-config');
const { resolveDynamicConcurrency, dynamicConcurrencyArgs } = require('./shared/test-concurrency');
const {
  TEST_RESULT_SCHEMA_VERSION,
  TEST_RESULT_PRODUCER,
  TEST_RESULT_PROVENANCE,
  calculateWorktreeContentHash,
  parseTapSummary,
  parseTapFailures,
  parseTapFailureDetails,
  MAX_FAILURE_DETAILS,
  publicTestCommand,
  validateLintResult,
  validateStaticCheckResult,
  invalidateTestResultArtifact,
  writeTestResultLayer,
} = require('./shared/test-result');
const { runNpmScript, npmScriptCommand } = require('./shared/npm-script-check');
const processLiveness = require('./shared/process-liveness');

const SLOW_TEST_ACTORS = Object.freeze(new Set(['poll-pr', 'run-slow-tests']));

const USAGE = `run-tests.js — 宣言されたテスト層と対象worktreeの静的検査を実行し、結果成果物を生成する

Usage:
  node run-tests.js [--workspace <path>] --list
  node run-tests.js [--workspace <path>] [--changed] <layer> [path ...]

Arguments:
  layer                 宣言されたテスト層の名前
  path                  partial 層へ渡す相対テストファイル、または full 層を絞って実行する
                        相対テストファイル（任意）。full 層へ渡せるのは、その層の
                        testFilePattern（無ければ defaultTestFiles）に一致するファイルだけです。
                        絞って実行した full 層の結果は、fail が無くても申告の状態が GREEN では
                        なく PARTIAL になります。--changed 指定時は変更した相対ファイルとして
                        mapping へ渡す。対応するテストが無ければ full 層を全件実行し、
                        full 層の結果として記録します

Options:
  --workspace <path>   テスト層を読むworkspace（省略時は環境/CWDから解決）。
                       実行対象と成果物の保存先は起動元CWDのworktree
  --list               宣言された層の名前とscopeをJSONで一覧表示する。層は実行しない
  --changed             後続の path を変更ファイルとして mapping でテストへ変換する

Output:
  --list は status と層ごとの name / scope だけをJSONで出力します。
  --list の exit 0 = 宣言あり、exit 2 = 宣言なし、exit 1 = 解決失敗です。
  宣言されたコマンドの出力をそのまま標準出力/標準エラーへ中継します。
  テスト結果と毎回側の lint 結果を、scope=full では package.json の typecheck 結果も、
  storage-layout.js の runtime root に worktree 単位の同じ成果物として保存します。
  lint は未定義（package.json に lint スクリプトが無い）・指摘なし・指摘あり・起動不能を、
  typecheck は未定義・成功・失敗・起動不能を区別します。lint の指摘と型チェックの成否は
  テストの終了コードを変えません。
  任意の test.layers.<name>.dynamicConcurrency で起動時並列数を宣言できます。例:
  {"args":["--test-concurrency={value}"],"cpuReserve":1,"reviewJobCost":1,"minimum":1}
  並列数 = max(minimum, CPU数 - cpuReserve - review-job数 * reviewJobCost)。各値は調整可能です。
  CPU数または workspace の review-job 数を取得できないときは minimum で実行し、その事実を
  層別成果物へ記録します。
  GH_MAESTRO_RUNTIME_WORKSPACE が指定された場合、Review Manager のジョブ数はそのworkspace
  のPID registryから取得します（設定を読む --workspace とは別に指定できます）。
  テストが失敗しても、終了コードと成果物の生成に成功した場合はその結果を保存します。
  exit 0 = 宣言コマンド成功、exit 1以上 = 宣言コマンド失敗または起動失敗`;

const SPEC = {
  flags: { '--workspace': {} },
  booleans: ['--help', '-h', '--changed', '--list'],
  positionals: { min: 0, max: 65 },
};

function normalizeRelativeTestFile(file) {
  if (typeof file !== 'string' || !file.trim()) {
    return { ok: false, error: `テストファイルは空でない相対パスで指定してください: ${file}` };
  }
  const normalized = file.replaceAll('\\', '/');
  if (normalized.includes('\0') || /[\r\n]/.test(normalized)
      || normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
    return { ok: false, error: `テストファイルはworktree内の相対パスで指定してください: ${file}` };
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    return { ok: false, error: `テストファイルに不正なパス要素があります: ${file}` };
  }
  return { ok: true, value: normalized };
}

function normalizeTestFiles(testFiles, layer = {}) {
  if (!Array.isArray(testFiles)) return { ok: false, error: 'testFiles must be an array' };
  const files = [];
  const seen = new Set();
  for (const file of testFiles) {
    const normalized = normalizeRelativeTestFile(file);
    if (!normalized.ok) return normalized;
    if (layer.testFilePattern && !matchesTestFilePattern(layer.testFilePattern, normalized.value)) {
      return {
        ok: false,
        error: `テストファイルは${layer.testFilePattern}の形式で必要です: ${file}`,
      };
    }
    if (!seen.has(normalized.value)) {
      seen.add(normalized.value);
      files.push(normalized.value);
    }
  }
  return { ok: true, files };
}

function matchesTestFilePattern(pattern, file) {
  if (pattern.includes('<name>')) return matchChangedFile(pattern, file) !== null;
  const wildcardIndex = pattern.indexOf('*');
  if (wildcardIndex < 0) return pattern === file;
  const prefix = pattern.slice(0, wildcardIndex);
  const suffix = pattern.slice(wildcardIndex + 1);
  const middle = file.slice(prefix.length, file.length - suffix.length);
  return file.startsWith(prefix) && file.endsWith(suffix) && Boolean(middle) && !middle.includes('/');
}

function matchChangedFile(pattern, changedFile) {
  const placeholderIndex = pattern.indexOf('<name>');
  if (placeholderIndex < 0) return pattern === changedFile ? '' : null;
  const prefix = pattern.slice(0, placeholderIndex);
  const suffix = pattern.slice(placeholderIndex + '<name>'.length);
  if (!changedFile.startsWith(prefix) || !changedFile.endsWith(suffix)) return null;
  const name = changedFile.slice(prefix.length, changedFile.length - suffix.length);
  if (!name || name.includes('/')) return null;
  return name;
}

/**
 * 変更ファイル一覧を宣言済みmappingからpartialテストファイル一覧へ変換する。
 * この関数はファイルを実行せず、相対パスの検証と `<name>` 展開だけを行う。
 * @param {string[]} changedFiles
 * @param {Array<{changed:string,test:string}>} mapping
 * @returns {{ok:true,files:string[]}|{ok:false,error:string}}
 */
function mapChangedFilesToTests(changedFiles, mapping) {
  if (!Array.isArray(changedFiles)) return { ok: false, error: 'changedFiles must be an array' };
  if (!Array.isArray(mapping)) return { ok: true, files: [] };

  const files = [];
  const seen = new Set();
  for (const rawChangedFile of changedFiles) {
    const changed = normalizeRelativeTestFile(rawChangedFile);
    if (!changed.ok) return changed;
    for (const rule of mapping) {
      if (!rule || typeof rule.changed !== 'string' || typeof rule.test !== 'string') continue;
      const name = matchChangedFile(rule.changed, changed.value);
      if (name === null) continue;
      const testFile = rule.test.replace('<name>', name);
      const normalizedTest = normalizeRelativeTestFile(testFile);
      if (!normalizedTest.ok) return normalizedTest;
      if (!seen.has(normalizedTest.value)) {
        seen.add(normalizedTest.value);
        files.push(normalizedTest.value);
      }
    }
  }
  return { ok: true, files };
}

function findFullLayer(testConfig) {
  const candidates = Object.entries(testConfig?.layers || {})
    .filter(([, layer]) => layer && layer.scope === 'full');
  return candidates.length === 1
    ? { name: candidates[0][0], layer: candidates[0][1] }
    : null;
}

const STARTUP_FAILURE_PATTERNS = Object.freeze([
  { pattern: /\b(?:Cannot find module|Cannot find package|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|ModuleNotFoundError)\b/i, reason: 'module-not-found' },
  { pattern: /\bCould not find\b/i, reason: 'test-file-not-found' },
  { pattern: /\bNo such file or directory\b/i, reason: 'test-file-not-found' },
  { pattern: /\bspawn(?:Sync)?\b[^\r\n]*\bENOENT\b/i, reason: 'runner-start-failed' },
  { pattern: /\b(?:command not found|executable file not found)\b/i, reason: 'runner-start-failed' },
]);

function runnerDiagnostic({ displayCommand, reason }) {
  return `command: ${displayCommand}; cause: ${reason}`;
}

function startupFailureReason(output) {
  const match = STARTUP_FAILURE_PATTERNS.find(({ pattern }) => pattern.test(output));
  return match ? match.reason : null;
}

/**
 * 子プロセスがテストを実行する前に異常終了したことを示す場合だけ、
 * complete/fail の分類を unavailable へ倒す。TAP以外のランナーについては、
 * 非空の独自失敗出力を実行後の失敗として保持し、出力形式を仮定しない。
 */
function classifyRunnerUnavailable({ child, childExitCode, stdout, stderr, summary, summaryFields, displayCommand }) {
  if (child && child.error) {
    return `runner-start-failed: ${runnerDiagnostic({ displayCommand, reason: 'runner-start-failed' })}`;
  }
  if (childExitCode === null) {
    return `runner-start-failed: ${runnerDiagnostic({ displayCommand, reason: 'runner-start-failed' })}`;
  }
  if (childExitCode === 0) return null;

  const combinedOutput = `${stdout}\n${stderr}`;
  const hasTestExecutionEvidence = summary.ok && summaryFields.tests > 0;
  if (hasTestExecutionEvidence) return null;
  const knownStartupFailure = startupFailureReason(combinedOutput);
  const hasZeroTestSummary = summary.ok && summaryFields.tests === 0;
  if (!combinedOutput.trim()) {
    return `runner-abnormal-exit: ${runnerDiagnostic({ displayCommand, reason: 'no-test-output' })}`;
  }
  if (knownStartupFailure) {
    return `runner-abnormal-exit: ${runnerDiagnostic({ displayCommand, reason: knownStartupFailure })}`;
  }
  if (hasZeroTestSummary) {
    return `runner-abnormal-exit: ${runnerDiagnostic({ displayCommand, reason: 'no-tests-executed' })}`;
  }
  return null;
}

function clearPreviousArtifact(worktree) {
  // 層別成果物の他層を壊さない。古い成果物の無効化は、実行結果を原子的に書けた
  // writeTestResultLayer 側でのみ解除する。
  void worktree;
}

function isSlowLayer(layerName) {
  return layerName === 'slow';
}

function authorizeLayerExecution(layerName, env) {
  if (!isSlowLayer(layerName)) return null;
  const actor = env && env.GH_MAESTRO_TEST_ACTOR;
  if (!SLOW_TEST_ACTORS.has(actor)) {
    return 'slow 層はコーダーの通常経路から実行できません。認可された実行主体だけが実行できます';
  }
  return null;
}

function exitCodeForChild(result) {
  if (result && Number.isInteger(result.status) && result.status >= 0) return result.status;
  return 1;
}

function outputText(value) {
  return value === undefined || value === null ? '' : String(value);
}

function runLint({ cwd, env, spawnSyncFn = spawnSync }) {
  const definition = readNpmScriptDefinition(cwd, 'lint');
  if (definition.status !== 'defined') {
    return {
      status: definition.status,
      command: npmScriptCommand('lint'),
      recordedAt: new Date().toISOString(),
      ...(definition.reason ? { reason: definition.reason } : {}),
    };
  }
  const execution = runNpmScript({ script: 'lint', cwd, env, spawnSyncFn, envOverrides: { GH_MAESTRO_LINT_FORMAT: 'json' } });
  const command = execution.command;
  if (execution.error && execution.status === null) {
    return {
      status: 'unavailable',
      command,
      recordedAt: new Date().toISOString(),
      reason: `lint-runner-start-failed: ${execution.error.message}`,
    };
  }

  const stdout = execution.stdout;
  const childExitCode = execution.status;
  let report;
  try {
    report = JSON.parse(stdout);
  } catch (error) {
    return {
      status: 'unavailable',
      command,
      recordedAt: new Date().toISOString(),
      reason: execution.error
        ? `lint-runner-start-failed: ${execution.error.message}`
        : `lint-output-invalid: ${error.message}`,
    };
  }
  if (!Array.isArray(report)) {
    return {
      status: 'unavailable',
      command,
      recordedAt: new Date().toISOString(),
      reason: 'lint-output-invalid: result must be an array',
    };
  }
  const findingCount = report.reduce((total, file) => (
    total + (Array.isArray(file && file.messages) ? file.messages.length : 0)
  ), 0);
  if (childExitCode === null) {
    return {
      status: 'unavailable',
      command,
      recordedAt: new Date().toISOString(),
      reason: 'lint-runner-start-failed',
    };
  }
  return {
    status: 'complete',
    command,
    recordedAt: new Date().toISOString(),
    outcome: findingCount === 0 ? 'pass' : 'findings',
    findingCount,
  };
}

function readNpmScriptDefinition(cwd, script) {
  let packageJson;
  try {
    packageJson = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return { status: 'undefined' };
    return { status: 'unavailable', reason: `${script}-package-json-unreadable: ${error.message}` };
  }
  if (!packageJson || typeof packageJson !== 'object' || Array.isArray(packageJson)) {
    return { status: 'unavailable', reason: `${script}-package-json-invalid` };
  }
  if (!packageJson.scripts || typeof packageJson.scripts !== 'object' || Array.isArray(packageJson.scripts)
      || !Object.prototype.hasOwnProperty.call(packageJson.scripts, script)) {
    return { status: 'undefined' };
  }
  if (typeof packageJson.scripts[script] !== 'string' || !packageJson.scripts[script].trim()) {
    return { status: 'unavailable', reason: `${script}-script-invalid` };
  }
  return { status: 'defined' };
}

function runTypecheck({ cwd, env, spawnSyncFn = spawnSync, testedHead, testedContentHash }) {
  const command = npmScriptCommand('typecheck');
  const recordedAt = new Date().toISOString();
  const target = {
    ...(testedHead ? { testedHead } : {}),
    ...(testedContentHash ? { testedContentHash } : {}),
  };
  const definition = readNpmScriptDefinition(cwd, 'typecheck');
  if (definition.status === 'undefined') return { status: 'undefined', command, recordedAt, ...target };
  if (definition.status === 'unavailable') return { status: 'unavailable', command, recordedAt, reason: definition.reason, exitCode: null, ...target };
  const execution = runNpmScript({ script: 'typecheck', cwd, env, spawnSyncFn });
  if (execution.status === null) {
    return { status: 'unavailable', command, recordedAt, reason: `typecheck-runner-start-failed${execution.error ? `: ${execution.error.message}` : ''}`, exitCode: null, ...target };
  }
  if (!testedContentHash) {
    return { status: 'unavailable', command, recordedAt, reason: 'content-snapshot-failed', exitCode: execution.status, ...target };
  }
  return {
    status: 'complete',
    command,
    recordedAt,
    outcome: execution.status === 0 ? 'pass' : 'fail',
    exitCode: execution.status,
    testedHead,
    testedContentHash,
  };
}

function configuredTestArgs(layer, testFiles, dynamicConcurrency) {
  if (testFiles.length > 0 && layer.scope !== 'partial') {
    // full 層の絞り込みは、その層が全件実行で対象にするファイルの範囲に限る。
    // ここを緩めると、slow 層のテストファイルを full 層経由で実行できてしまう。
    const patterns = layer.testFilePattern
      ? [layer.testFilePattern]
      : (Array.isArray(layer.defaultTestFiles) ? layer.defaultTestFiles : []);
    const outside = testFiles.find(file => !patterns.some(pattern => matchesTestFilePattern(pattern, file)));
    if (outside !== undefined) throw new Error(`この層に絞り込めないファイルです: ${outside}`);
  }
  const files = testFiles.length > 0
    ? testFiles
    : (Array.isArray(layer.defaultTestFiles) ? layer.defaultTestFiles : []);
  const concurrencyArgs = layer.dynamicConcurrency && dynamicConcurrency
    ? dynamicConcurrencyArgs(layer.dynamicConcurrency, dynamicConcurrency)
    : [];
  return [...(layer.command || []).slice(1), ...concurrencyArgs, ...(layer.fileArgs || []), ...files];
}

function resolveConfigWorkspace(cwd, workspace, env = process.env) {
  if (workspace !== undefined) return resolveWorkspace(workspace);
  if (env && env.GH_MAESTRO_WORKSPACE) return resolveWorkspace(env.GH_MAESTRO_WORKSPACE);
  return cwd;
}

function resolveRuntimeWorkspace(configWorkspace, env = process.env) {
  if (!env || !Object.prototype.hasOwnProperty.call(env, 'GH_MAESTRO_RUNTIME_WORKSPACE')) {
    return configWorkspace;
  }
  const runtimeWorkspace = env.GH_MAESTRO_RUNTIME_WORKSPACE;
  if (typeof runtimeWorkspace !== 'string' || runtimeWorkspace.trim() === '') return null;
  return resolveWorkspace(runtimeWorkspace);
}

/**
 * テスト・lint・HEAD・内容指紋・成果物が対象にする作業ツリーを解決する。
 *
 * `--workspace` と GH_MAESTRO_WORKSPACE はテスト層の宣言を読む設定workspaceの
 * 解決に使うが、ワーカーから継承した本体workspaceを実行対象へ流用してはならない。
 * 実行対象は常にこのプロセスを起動したCWD（通常はcoderのworktree）であり、明示的な
 * 引数として渡すことで resolveWorkspace() のmanaged root/homeガードも適用する。
 *
 * @param {string} cwd
 * @returns {string|null}
 */
function resolveExecutionWorkspace(cwd) {
  return resolveWorkspace(cwd);
}

function layerListResult(status, layers, exitCode, stderr = '') {
  return {
    exitCode,
    stdout: `${JSON.stringify({ status, layers })}\n`,
    stderr,
  };
}

/**
 * 宣言されたテスト層を、実行に必要な最小限の情報だけで一覧表示する。
 *
 * 組み込み既定値だけが解決された場合は、コーダーが宣言済み層と誤認しないよう
 * 層を返さず missing とする。層の実行主体認可は実行入口の runTests() に限り、
 * この読み取り専用入口では行わない。
 *
 * @param {{cwd?:string, workspace?:string, homedir?:string, env?:object}} params
 * @param {{resolveTestConfigFn?:Function}} deps
 * @returns {{exitCode:number, stdout:string, stderr:string}}
 */
function listTestLayers({ cwd = process.cwd(), workspace, homedir, env = process.env } = {}, deps = {}) {
  const resolveTestConfigFn = deps.resolveTestConfigFn || resolveTestConfig;
  let configWorkspace;
  try {
    configWorkspace = resolveConfigWorkspace(cwd, workspace, env);
  } catch {
    return layerListResult('invalid', [], 1, 'テスト層を解決できません');
  }
  if (!configWorkspace) {
    return layerListResult('invalid', [], 1, 'テスト層を解決するworkspaceを特定できません');
  }

  let testConfig;
  try {
    testConfig = resolveTestConfigFn({ workspace: configWorkspace, homedir });
  } catch {
    testConfig = null;
  }
  if (!testConfig) return layerListResult('invalid', [], 1, 'テスト層の宣言を解決できません');
  if (testConfig.source !== 'declared') return layerListResult('missing', [], 2);

  const layers = Object.entries(testConfig.layers || {})
    .map(([name, layer]) => ({ name, scope: layer.scope }));
  return layerListResult('declared', layers, 0);
}

/**
 * 宣言されたテスト層を1回実行し、終了コードを結果の正本として成果物を作る。
 *
 * @param {{suite?:string, layer?:string, testFiles?:string[], changedFiles?:string[], cwd?:string, workspace?:string, env?:object, homedir?:string}} params
 * @param {string} params.cwd 実際にテストrunner・lintを起動し、成果物を保存するworktree
 * @param {string} params.workspace テスト層宣言を読むworkspace（省略可）
 * @param {object} [deps]
 * @param {Function} [deps.spawnSyncFn]
 * @param {Function} [deps.resolveTestConfigFn]
 * @param {Function} [deps.resolveGitHeadFn]
 * @param {Function} [deps.calculateWorktreeContentHashFn]
 * @param {Function} [deps.clearArtifactFn]
 * @param {Function} [deps.writeArtifactFn] (worktree, artifact) => void
 * @param {Function} [deps.writeStdoutFn]
 * @param {Function} [deps.writeStderrFn]
 * @param {Function} [deps.lintSpawnSyncFn]
 * @returns {{exitCode:number, artifact:object|null, artifactWritten:boolean, stdout:string, stderr:string}}
 */
function runTests({ suite, layer, testFiles = [], changedFiles = [], cwd = process.cwd(), workspace, env = process.env, homedir } = {}, deps = {}) {
  const layerName = layer || suite;
  const authorizationError = authorizeLayerExecution(layerName, env);
  if (authorizationError) {
    return {
      exitCode: 1,
      artifact: null,
      artifactWritten: false,
      stdout: '',
      stderr: authorizationError,
    };
  }
  const resolveTestConfigFn = deps.resolveTestConfigFn || resolveTestConfig;
  let executionWorkspace;
  let configWorkspace;
  try {
    executionWorkspace = resolveExecutionWorkspace(cwd);
  } catch {
    executionWorkspace = null;
  }
  if (!executionWorkspace) {
    return {
      exitCode: 1,
      artifact: null,
      artifactWritten: false,
      stdout: '',
      stderr: 'テストを実行するworkspaceを解決できません',
    };
  }

  let testConfig;
  try {
    configWorkspace = resolveConfigWorkspace(cwd, workspace, env);
    if (!configWorkspace) {
      return {
        exitCode: 1,
        artifact: null,
        artifactWritten: false,
        stdout: '',
        stderr: 'テスト設定を読むworkspaceを解決できません',
      };
    }
    testConfig = resolveTestConfigFn({ workspace: configWorkspace, homedir });
  } catch {
    testConfig = null;
  }
  let selected = testConfig && testConfig.layers && testConfig.layers[layerName];
  // 実際に実行する層の名前。--changed で full 層へ切り替えた場合は要求した層名と異なる。
  let executedLayerName = layerName;
  if (!selected) {
    return {
      exitCode: 1,
      artifact: null,
      artifactWritten: false,
      stdout: '',
      stderr: `未知のテストスイートまたはテスト層です: ${layerName}`,
    };
  }

  let normalizedFiles;
  try {
    if (testFiles.length === 0 && changedFiles.length > 0 && selected.scope === 'partial') {
      const mapped = mapChangedFilesToTests(changedFiles, selected.mapping);
      if (!mapped.ok) throw new Error(mapped.error);
      if (mapped.files.length > 0) {
        const normalizedMapped = normalizeTestFiles(mapped.files, selected);
        if (!normalizedMapped.ok) throw new Error(normalizedMapped.error);
        normalizedFiles = normalizedMapped.files;
      } else {
        const fallback = findFullLayer(testConfig);
        if (!fallback) {
          throw new Error('変更に対応するテストがなく、利用可能な唯一のfull層も解決できません');
        }
        selected = fallback.layer;
        executedLayerName = fallback.name;
        normalizedFiles = [];
      }
    } else {
      const normalized = normalizeTestFiles(testFiles, selected);
      if (!normalized.ok) throw new Error(normalized.error);
      normalizedFiles = normalized.files;
    }
  } catch (error) {
    return {
      exitCode: 1,
      artifact: null,
      artifactWritten: false,
      stdout: '',
      stderr: error.message,
    };
  }

  let command;
  let commandArgs;
  let dynamicConcurrency;
  try {
    command = selected.command[0];
    if (selected.dynamicConcurrency) {
      let runtimeWorkspace = null;
      try {
        runtimeWorkspace = resolveRuntimeWorkspace(configWorkspace, env);
      } catch {
        runtimeWorkspace = null;
      }
      const resolveDynamicConcurrencyFn = deps.resolveDynamicConcurrencyFn || resolveDynamicConcurrency;
      dynamicConcurrency = resolveDynamicConcurrencyFn({
        declaration: selected.dynamicConcurrency,
        workspace: runtimeWorkspace,
      }, {
        availableParallelismFn: deps.availableParallelismFn,
        findRunningInstancesFn: deps.findRunningInstancesFn,
      });
    }
    commandArgs = configuredTestArgs(selected, normalizedFiles, dynamicConcurrency);
  } catch (error) {
    return {
      exitCode: 1,
      artifact: null,
      artifactWritten: false,
      stdout: '',
      stderr: error.message,
    };
  }

  const spawnSyncFn = deps.spawnSyncFn || spawnSync;
  const resolveGitHeadFn = deps.resolveGitHeadFn || resolveGitHead;
  const calculateWorktreeContentHashFn = deps.calculateWorktreeContentHashFn || calculateWorktreeContentHash;
  const clearArtifactFn = deps.clearArtifactFn || clearPreviousArtifact;
  const invalidateArtifactFn = deps.invalidateArtifactFn || invalidateTestResultArtifact;
  const writeArtifactFn = deps.writeArtifactFn || writeTestResultLayer;
  const writeStdoutFn = deps.writeStdoutFn || ((text) => process.stdout.write(text));
  const writeStderrFn = deps.writeStderrFn || ((text) => process.stderr.write(text));
  const parseTapFailuresFn = deps.parseTapFailuresFn || parseTapFailures;
  const parseTapFailureDetailsFn = deps.parseTapFailureDetailsFn || parseTapFailureDetails;
  const lintSpawnSyncFn = deps.lintSpawnSyncFn || spawnSync;

  try {
    clearArtifactFn(executionWorkspace);
  } catch (error) {
    try {
      invalidateArtifactFn(executionWorkspace, 'artifact-clear-failed');
    } catch (markerError) {
      writeStderrFn(`テスト結果成果物の失敗マーカーを書き出せません: ${markerError.message}\n`);
    }
    writeStderrFn(`テスト結果成果物の旧ファイルを削除できません: ${error.message}\n`);
    return {
      exitCode: 1,
      artifact: null,
      artifactWritten: false,
      stdout: '',
      stderr: `テスト結果成果物の旧ファイルを削除できません: ${error.message}`,
    };
  }

  let testedHead = null;
  try {
    testedHead = resolveGitHeadFn(executionWorkspace);
  } catch {
    // テストの成否にHEAD解決は不要。対象SHAは申告入口が現在のHEADから解決する。
  }

  let testedContentHash = null;
  let contentSnapshotError = null;
  try {
    // コマンド起動前の内容を記録する。テスト中に worktree が変更された場合、その変更を
    // 後続の git add -A がコミットしても、申告時の内容照合で unknown になる。
    testedContentHash = calculateWorktreeContentHashFn(executionWorkspace);
  } catch (error) {
    contentSnapshotError = error;
    writeStderrFn(`テスト対象内容の指紋を取得できません: ${error.message}\n`);
  }

  let child;
  try {
    child = spawnSyncFn(command, commandArgs, {
      cwd: executionWorkspace,
      env,
      encoding: 'utf8',
      shell: false,
    }) || {};
  } catch (error) {
    child = { status: null, error, stdout: '', stderr: '' };
  }
  const stdout = outputText(child.stdout);
  const stderr = outputText(child.stderr);
  if (stdout) writeStdoutFn(stdout);
  if (stderr) writeStderrFn(stderr);

  const lintResult = runLint({
    cwd: executionWorkspace,
    env,
    spawnSyncFn: lintSpawnSyncFn,
  });
  const checks = { lint: lintResult };
  if (selected.scope === 'full') {
    checks.typecheck = runTypecheck({
      cwd: executionWorkspace,
      env,
      spawnSyncFn: deps.typecheckSpawnSyncFn || spawnSync,
      testedHead,
      testedContentHash,
    });
    const typecheck = checks.typecheck;
    writeStderrFn(`typecheck: ${typecheck.status === 'complete' ? typecheck.outcome : typecheck.status}${typecheck.reason ? ` (${typecheck.reason})` : ''}\n`);
  }
  if (lintResult.status === 'complete') {
    writeStderrFn(`lint: ${lintResult.findingCount} finding(s)\n`);
  } else if (lintResult.status === 'undefined') {
    writeStderrFn('lint: undefined\n');
  } else {
    writeStderrFn(`lint: unavailable (${lintResult.reason})\n`);
  }

  const combinedOutput = `${stdout}${stderr ? `\n${stderr}` : ''}`;
  const summary = parseTapSummary(combinedOutput);
  const failedTests = parseTapFailuresFn(combinedOutput);
  // 失敗の中身（場所・エラー・期待値・実際値）は slow 層の成果物だけに残す。full 層の成果物とログは増やさない。
  const failureDetails = executedLayerName === 'slow'
    ? parseTapFailureDetailsFn(combinedOutput).slice(0, MAX_FAILURE_DETAILS)
    : [];
  // TAPの必須欄が揃っていても、framework固有の集計が成果物契約に収まらない場合は
  // 件数だけを捨てる。テスト実行後の非0終了は、summaryが不正でも終了コード由来の
  // failとして保持する。
  const summaryFields = summary.ok
    && summary.summary.pass + summary.summary.fail <= summary.summary.tests
    ? summary.summary
    : {};
  const childExitCode = child && Number.isInteger(child.status) && child.status >= 0
    ? child.status : null;
  const recordedAt = new Date().toISOString();
  const displayCommand = publicTestCommand(executedLayerName, selected.scope);
  // full 層をファイル指定で実行したことは、申告が全件成功と区別するための記録。
  const narrowedFields = selected.scope === 'full' && normalizedFiles.length > 0
    ? { testFiles: normalizedFiles } : {};
  const runnerUnavailableReason = classifyRunnerUnavailable({
    child,
    childExitCode,
    stdout,
    stderr,
    summary,
    summaryFields,
    displayCommand,
  });
  let artifact;
  if (childExitCode !== null && testedContentHash && !runnerUnavailableReason) {
    const outcome = childExitCode === 0 ? 'pass' : 'fail';
    artifact = {
      schemaVersion: TEST_RESULT_SCHEMA_VERSION,
      producer: TEST_RESULT_PRODUCER,
      provenance: TEST_RESULT_PROVENANCE,
      scope: selected.scope,
      status: 'complete',
      outcome,
      layer: executedLayerName,
      ...narrowedFields,
      command: displayCommand,
      recordedAt,
      executor: env.GH_MAESTRO_TEST_ACTOR || env.GH_MAESTRO_WORKER || 'local',
      testedHead,
      testedContentHash,
      ...(dynamicConcurrency ? { dynamicConcurrency } : {}),
      ...summaryFields,
      ...(outcome === 'fail' && failedTests.length > 0 ? { failedTests } : {}),
      ...(outcome === 'fail' && failureDetails.length > 0 ? { failureDetails } : {}),
    };
  } else {
    artifact = {
      schemaVersion: TEST_RESULT_SCHEMA_VERSION,
      producer: TEST_RESULT_PRODUCER,
      provenance: TEST_RESULT_PROVENANCE,
      scope: selected.scope,
      status: 'unavailable',
      layer: executedLayerName,
      ...narrowedFields,
      command: displayCommand,
      recordedAt,
      executor: env.GH_MAESTRO_TEST_ACTOR || env.GH_MAESTRO_WORKER || 'local',
      testedHead,
      ...(dynamicConcurrency ? { dynamicConcurrency } : {}),
      reason: contentSnapshotError
        ? 'content-snapshot-failed'
        : (runnerUnavailableReason || 'tap-summary-invalid'),
    };
  }
  if (env.GH_MAESTRO_TEST_LOG_PATH) artifact.executionLogPath = env.GH_MAESTRO_TEST_LOG_PATH;

  let artifactWritten = false;
  try {
    // complete と undefined は申告時に内容照合するため、対象の指紋を持たせる。
    let validatedLint = lintResult;
    if (lintResult.status === 'complete' || (lintResult.status === 'undefined' && testedContentHash)) {
      validatedLint = { ...lintResult, testedHead, testedContentHash };
    } else if (lintResult.status === 'undefined') {
      validatedLint = { ...lintResult, status: 'unavailable', reason: 'content-snapshot-failed' };
    }
    const lintValidation = validateLintResult(validatedLint);
    if (!lintValidation.ok) throw new Error(lintValidation.error);
    checks.lint = validatedLint;
    if (checks.typecheck) {
      const typecheckValidation = validateStaticCheckResult(checks.typecheck, 'typecheck result');
      if (!typecheckValidation.ok) throw new Error(typecheckValidation.error);
    }
    writeArtifactFn(executionWorkspace, artifact, checks);
    artifactWritten = true;
  } catch (error) {
    try {
      invalidateArtifactFn(executionWorkspace, 'artifact-write-failed');
    } catch (markerError) {
      writeStderrFn(`テスト結果成果物の失敗マーカーを書き出せません: ${markerError.message}\n`);
    }
    writeStderrFn(`テスト結果成果物を書き出せません: ${error.message}\n`);
  }

  return {
    exitCode: exitCodeForChild(child),
    artifact,
    artifactWritten,
    stdout,
    stderr,
  };
}

function main(argv, deps = {}) {
  let values, rest;
  try {
    ({ values, rest } = parseFlags(argv, SPEC));
  } catch (err) {
    if (err.name !== 'ArgsValidationError') throw err;
    if (err.helpRequested) return { exitCode: 0, stdout: USAGE };
    return { exitCode: 1, stderr: `run-tests: ${err.errors.map(e => e.message).join('\n')}\n${USAGE}` };
  }

  if (values['--help'] || values['-h']) return { exitCode: 0, stdout: USAGE };

  if (process.env.GH_MAESTRO_TEST_ACTOR === 'poll-pr') {
    try {
      processLiveness.captureSelf();
    } catch (error) {
      const stderr = `run-tests: slow worker の生存資源を確立できません: ${error.message}`;
      (deps.writeStderrFn || ((text) => process.stderr.write(text)))(`${stderr}\n`);
      return { exitCode: 1, artifact: null, artifactWritten: false, stdout: '', stderr };
    }
  }

  if (values['--list']) {
    if (values['--changed'] || rest.length > 0) {
      return {
        exitCode: 1,
        stderr: `run-tests: --list は --changed や層名と併用できません\n${USAGE}`,
      };
    }
    const result = listTestLayers({
      workspace: values['--workspace'],
      cwd: process.cwd(),
      env: process.env,
      homedir: deps.homedir,
    }, deps);
    return result;
  }

  if (rest.length === 0) {
    return { exitCode: 1, stderr: `run-tests: 層名が必要です\n${USAGE}` };
  }

  const result = runTests({
    suite: rest[0],
    testFiles: values['--changed'] ? [] : rest.slice(1),
    changedFiles: values['--changed'] ? rest.slice(1) : [],
    workspace: values['--workspace'],
    cwd: process.cwd(),
    env: process.env,
  }, deps);
  return {
    exitCode: result.exitCode,
    stdout: '',
    stderr: result.artifact === null ? result.stderr : '',
  };
}

module.exports = {
  USAGE,
  SPEC,
  SLOW_TEST_ACTORS,
  authorizeLayerExecution,
  listTestLayers,
  normalizeRelativeTestFile,
  normalizeTestFiles,
  mapChangedFilesToTests,
  resolveExecutionWorkspace,
  resolveConfigWorkspace,
  resolveRuntimeWorkspace,
  runLint,
  runTypecheck,
  runTests,
  main,
};

if (require.main === module) {
  const result = main(process.argv.slice(2));
  if (result.stdout) console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  process.exit(result.exitCode);
}
