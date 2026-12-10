#!/usr/bin/env node
'use strict';

// check-review-manifest.js — Review Manager フェーズ1が、終了する前に自分の manifest 下書きを検査する。
//
// スーパーバイザ（run-review-manager.js）は MANIFEST にファイルが出現した時点でフェーズ1完了とみなす。
// そのため Review Manager は MANIFEST へ直接書かず、下書きをこのCLIで検査し、合格したときだけ
// このCLIが MANIFEST へ原子的に置く。不合格のときはエラー文を返し、MANIFEST は書かない。
// 検査基準は終了後の検査と同じ（shared/review-phase1-manifest.js の checkPhase1Manifest）。
//
// 自分の成果物を検査して書き直すことは、禁止された再試行に当たらない
// （docs/adr/0071-worker-self-validation-is-not-retry.md）。このCLIは回数を数えず、
// Review Manager 全体の期限はスーパーバイザの deadline が持つ。

const { parseFlags } = require('./shared/workspace');
const { readJsonFile } = require('./shared/json-file');
const { atomicWriteJson } = require('./shared/atomic-write');
const { checkPhase1Manifest } = require('./shared/review-phase1-manifest');

const USAGE = `check-review-manifest.js — Review Manager フェーズ1の manifest 下書きを検査し、合格したら MANIFEST へ置く

Usage:
  node check-review-manifest.js --context <path>

Options:
  --context <path>  スーパーバイザが書いた検査の入力記録（起動プロンプトの MANIFEST_CHECK に含まれる）
  --help, -h        このUsageを表示する

検査基準は、Review Manager の終了後に run-review-manager.js が行う検査と同じ。
合格時は下書きの内容を MANIFEST へ原子的に書く。不合格時は MANIFEST を書かない。

Output:
  終了コード0: 合格。標準出力に "OK: <MANIFESTのパス>"
  終了コード1: 下書きが不正（読めない・JSON不正・検査に不合格）。標準エラーにエラー文。
               下書きを直して再度実行する
  終了コード2: 引数不正、または入力記録を読めない・形式が不正・MANIFESTを書けない。
               下書きを直しても解決しない`;

const SPEC = {
  flags: { '--context': { required: true, hint: '検査の入力記録のパス' } },
  booleans: ['--help', '-h'],
  positionals: { min: 0, max: 0 },
};

const CONTEXT_STRING_KEYS = ['pr', 'repo', 'headRefOid', 'startedAt', 'draftPath', 'manifestPath', 'reviewInstructionsContent'];

/**
 * 入力記録の形を検査する。不正なら理由の配列を返す。
 * @param {unknown} context
 * @returns {string[]}
 */
function validateContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    return ['入力記録がJSONオブジェクトではありません'];
  }
  const errors = [];
  if (context.version !== 1) errors.push(`version が 1 ではありません: ${JSON.stringify(context.version)}`);
  for (const key of CONTEXT_STRING_KEYS) {
    if (typeof context[key] !== 'string') errors.push(`${key} が文字列ではありません`);
  }
  for (const key of ['reviewInstructions', 'issueBodyEvidence']) {
    if (!context[key] || typeof context[key] !== 'object' || Array.isArray(context[key])) {
      errors.push(`${key} がオブジェクトではありません`);
    }
  }
  return errors;
}

/**
 * @param {string[]} argv
 * @returns {{exitCode: number, stdout?: string, stderr?: string}}
 */
function main(argv) {
  let values;
  try {
    ({ values } = parseFlags(argv, SPEC));
  } catch (error) {
    if (error.name !== 'ArgsValidationError') throw error;
    if (error.helpRequested) return { exitCode: 0, stdout: USAGE };
    return { exitCode: 2, stderr: `check-review-manifest: ${error.errors.map(e => e.message).join('\n')}\n${USAGE}` };
  }
  if (values['--help'] || values['-h']) return { exitCode: 0, stdout: USAGE };

  const contextPath = values['--context'];
  let context;
  try {
    context = readJsonFile(contextPath);
  } catch (error) {
    return { exitCode: 2, stderr: `check-review-manifest: 検査の入力記録を読めません（下書きの修正では解決しません）: ${error.message}` };
  }
  const contextErrors = validateContext(context);
  if (contextErrors.length > 0) {
    return { exitCode: 2, stderr: `check-review-manifest: 検査の入力記録が不正です（下書きの修正では解決しません）: ${contextPath}: ${contextErrors.join('; ')}` };
  }

  let draft;
  try {
    draft = readJsonFile(context.draftPath);
  } catch (error) {
    return { exitCode: 1, stderr: `check-review-manifest: manifest下書きを読めません: ${error.message}` };
  }

  const result = checkPhase1Manifest(draft, {
    pr: context.pr,
    repo: context.repo,
    headRefOid: context.headRefOid,
    startedAt: context.startedAt,
    reviewInstructions: context.reviewInstructions,
    reviewInstructionsContent: context.reviewInstructionsContent,
    issueBodyEvidence: context.issueBodyEvidence,
  });
  if (!result.ok) {
    return { exitCode: 1, stderr: `check-review-manifest: ${context.draftPath}: ${result.reason}` };
  }

  // 入力記録の付加はスーパーバイザが終了後に行う。ここでは下書きの内容をそのまま置く。
  try {
    atomicWriteJson(context.manifestPath, draft);
  } catch (error) {
    return { exitCode: 2, stderr: `check-review-manifest: MANIFESTを書けません: ${context.manifestPath}: ${error.message}` };
  }
  return { exitCode: 0, stdout: `OK: ${context.manifestPath}` };
}

module.exports = { USAGE, SPEC, validateContext, main };

if (require.main === module) {
  const result = main(process.argv.slice(2));
  if (result.stdout !== undefined) process.stdout.write(`${result.stdout}\n`);
  if (result.stderr !== undefined) process.stderr.write(`${result.stderr}\n`);
  process.exit(result.exitCode);
}
