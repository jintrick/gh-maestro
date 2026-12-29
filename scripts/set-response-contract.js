#!/usr/bin/env node
// set-response-contract.js — orchestratorが応答契約を設定するCLI
//
// 責務:
//   orchestratorがコーダー/シニアコーダーの計画を承認し実装フェーズに進める際に、
//   応答契約（artifact-or-message）を設定する。これにより、実装完了後に
//   msg-send.jsが呼ばれなくてもPR作成をもって完了とみなされ、
//   誤った自動代理送信が発生しなくなる。
//
// Usage:
//   node set-response-contract.js --issue <N> --skill <role> --type artifact-or-message \
//       --artifact pr --workspace <path>
//
//   契約解除（既定値に戻す。通常は不要——契約は配送の終着点で自動的に消費されるため）:
//   node set-response-contract.js --issue <N> --skill <role> --type message-required --workspace <path>
//
// Output (stdout):
//   設定した契約の要約を1行出力

'use strict';

const { resolveWorkerName } = require('./shared/workers-registry');
const { resolveWorkspace, parseFlags } = require('./shared/workspace');
const { CONTRACT_TYPES, SUPPORTED_ARTIFACTS, writeContract, readContract, clearContract } = require('./shared/response-contract');
const { readModelPhase, writeModelPhase } = require('./shared/model-phase');
const { recordCycleEvent } = require('./shared/cycle-metrics');
const { prepareScriptGuidance } = require('./shared/orchestrator-guidance');

const SPEC = {
  flags: { '--issue': {}, '--skill': {}, '--type': {}, '--artifact': {}, '--workspace': {}, '--guidance-signal': {} },
  booleans: ['--help', '-h'],
  positionals: { min: 0, max: 0 },
};

const USAGE = `set-response-contract.js — orchestratorが応答契約を設定する

Usage:
  node set-response-contract.js --issue <N> --skill <role> --type <type> [--artifact <name>] [--workspace <path>] [--guidance-signal <name>]

Arguments:
  --issue <N>            対象のIssue番号（必須）
  --skill <role>         ワーカー役割（必須。gh-maestro-coder / gh-maestro-senior-coder 等）
  --type <type>          契約型（必須）:
                           message-required      — メッセージ送信のみで充足（既定）
                           artifact-or-message   — 指定成果物の成立またはメッセージ送信で充足
  --artifact <name>      artifact-or-message 時の成果物種別（現在は "pr" のみ対応）
  --workspace <path>     ワークスペースパス（省略時は環境変数またはCWDから解決）
  --guidance-signal <name> 宣言済みの場面に限り、対応するorchestrator手順書を標準出力へ追加する

Output (stdout):
  設定した契約の要約を1行出力。例:
    CONTRACT_SET:issue-5-coder-implement -> artifact-or-message(pr)

Description:
  orchestratorがコーダー/シニアコーダーの計画を承認し実装フェーズに進める際に、
  msg-send.js で承認指示を送る前にこのスクリプトで応答契約を設定する。
  coder / senior-coder の artifact-or-message 契約では、応答契約とは別の計画中／実装中の記録を実装中にする。
  記録が壊れている・読めない、または書き込めない場合は非ゼロ終了し、記録も契約も変えない。
  既存の contract.json が壊れている・読めない場合は、どちらの --type でも、パスと理由を示して
  非ゼロ終了し、contract.json も計画中／実装中の記録も変えない。
  配送カーソルの内容が入った contract.json は契約なしとして扱う（artifact-or-message では
  契約で置き換え、message-required ではファイルを残す）。
  契約は worker-delivery.js が resume 時に読み取り、設定された完了シグナル
  （メッセージ送信 または PR作成）に基づいて代理送信の要否を判定する。`;

function main(argsOverride, deps = {}) {
  const out = [];
  const err = [];

  const writeOut = (s) => out.push(s);
  const writeErr = (s) => err.push(s);

  const args = argsOverride || process.argv.slice(2);
  const recordCycleEventFn = deps.recordCycleEventFn || recordCycleEvent;
  const readModelPhaseFn = deps.readModelPhaseFn || readModelPhase;
  const writeModelPhaseFn = deps.writeModelPhaseFn || ((ws, name) => writeModelPhase(ws, name, 'implementation'));

  let values, rest;
  try {
    ({ values, rest } = parseFlags(args, SPEC));
  } catch (e) {
    if (e.name !== 'ArgsValidationError') throw e;
    if (e.helpRequested) {
      writeOut(USAGE);
      return { code: 0, lines: out, errLines: err };
    }
    for (const ve of e.errors) writeErr(`set-response-contract: ${ve.message}`);
    writeErr(USAGE);
    return { code: 1, lines: out, errLines: err };
  }

  if (values['--help'] || values['-h']) {
    writeOut(USAGE);
    return { code: 0, lines: out, errLines: err };
  }

  const issue = values['--issue'];
  const skill = values['--skill'];
  const type = values['--type'];
  const artifact = values['--artifact'];
  const workspace = resolveWorkspace(values['--workspace']);

  if (!issue) {
    writeErr('set-response-contract: --issue が必要です。');
    return { code: 1, lines: out, errLines: err };
  }
  if (!skill) {
    writeErr('set-response-contract: --skill が必要です。');
    return { code: 1, lines: out, errLines: err };
  }
  if (!type) {
    writeErr('set-response-contract: --type が必要です。');
    return { code: 1, lines: out, errLines: err };
  }
  if (!workspace) {
    writeErr('set-response-contract: ワークスペースを解決できません。--workspace を指定するか、.gh-maestro/ のあるディレクトリで実行してください。');
    return { code: 1, lines: out, errLines: err };
  }

  let guidance = '';
  try {
    guidance = (deps.prepareScriptGuidanceFn || prepareScriptGuidance)({
      workspace,
      scriptName: 'set-response-contract.js',
      signal: values['--guidance-signal'],
      env: deps.env || process.env,
      skillDirectory: deps.skillDirectory,
    });
  } catch (e) {
    writeErr(`set-response-contract: ${e.message}`);
    return { code: 1, lines: out, errLines: err };
  }

  // 契約型のバリデーション
  if (type !== CONTRACT_TYPES.MESSAGE_REQUIRED && type !== CONTRACT_TYPES.ARTIFACT_OR_MESSAGE) {
    writeErr(`set-response-contract: 未知の契約型です: "${type}"。${CONTRACT_TYPES.MESSAGE_REQUIRED} または ${CONTRACT_TYPES.ARTIFACT_OR_MESSAGE} を指定してください。`);
    return { code: 1, lines: out, errLines: err };
  }

  // artifact-or-message の場合は artifact も必須
  if (type === CONTRACT_TYPES.ARTIFACT_OR_MESSAGE && !artifact) {
    writeErr(`set-response-contract: --type ${CONTRACT_TYPES.ARTIFACT_OR_MESSAGE} の場合は --artifact が必要です（現在は "pr" のみ対応）。`);
    return { code: 1, lines: out, errLines: err };
  }

  // artifact のバリデーション
  if (artifact && !SUPPORTED_ARTIFACTS.includes(artifact)) {
    writeErr(`set-response-contract: 未知の成果物種別です: "${artifact}"。現在対応しているのは "pr" のみです。`);
    return { code: 1, lines: out, errLines: err };
  }

  // workerName を解決
  let workerName;
  try {
    workerName = resolveWorkerName(workspace, { issue, skill });
  } catch (e) {
    if (guidance) writeOut(guidance);
    writeErr(`set-response-contract: ワーカーを解決できません: ${e.message}`);
    return { code: 1, lines: out, errLines: err };
  }

  // 変更の前に既存の契約を読む。壊れた契約を黙って上書き・削除しないため。
  let existing;
  try {
    existing = readContract(workspace, workerName);
  } catch (error) {
    writeErr(`set-response-contract: 既存の応答契約を確認できません: ${error.message}`);
    return { code: 1, lines: out, errLines: err };
  }

  // message-required は契約の削除と同じ
  if (type === CONTRACT_TYPES.MESSAGE_REQUIRED) {
    // 契約が無いと読めたファイル（移行で紛れた配送カーソル）は消さない
    if (existing) clearContract(workspace, workerName);
    writeOut(`CONTRACT_CLEARED:${workerName}`);
    if (guidance) writeOut(guidance);
    return { code: 0, lines: out, errLines: err };
  }

  // artifact-or-message 契約を書き込み
  const contract = { type, artifact, issue: parseInt(issue, 10) };
  const isCoderRole = skill === 'gh-maestro-coder' || skill === 'gh-maestro-senior-coder'
    || skill === 'coder' || skill === 'senior-coder';
  if (isCoderRole) {
    // 書く前に今の記録を読む。壊れた記録を黙って上書き（自動修復）しないため。
    try {
      readModelPhaseFn(workspace, workerName);
    } catch (error) {
      writeErr(`set-response-contract: 計画中／実装中の記録を確認できません: ${error.message}`);
      return { code: 1, lines: out, errLines: err };
    }
    try {
      writeModelPhaseFn(workspace, workerName);
    } catch (error) {
      writeErr(`set-response-contract: 実装中の記録を書き込めません: ${error.message}`);
      return { code: 1, lines: out, errLines: err };
    }
  }
  writeContract(workspace, workerName, contract);
  if (isCoderRole) {
    try {
      recordCycleEventFn(workspace, issue, 'implementation-approved', {
        workerName,
        role: skill.replace(/^gh-maestro-/, ''),
        skill,
      });
    } catch { /* best-effort */ }
  }
  writeOut(`CONTRACT_SET:${workerName} -> ${type}(${artifact})`);
  if (guidance) writeOut(guidance);

  return { code: 0, lines: out, errLines: err };
}

module.exports = { main, USAGE };

if (require.main === module) {
  const { code, lines, errLines } = main();
  for (const l of errLines) process.stderr.write(l + '\n');
  for (const l of lines) process.stdout.write(l + '\n');
  process.exit(code);
}
