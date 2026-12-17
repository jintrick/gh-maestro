#!/usr/bin/env node
// declare-test-result.js — PR に対するテスト実行結果（事実）を申告・更新するスクリプト
//
// fail/pass はコマンドラインから受け取らず、同じ worktree で test runner が runtime root
// に生成した成果物だけから取得する。対象コミットも手入力せず、実行時のHEADを使う。
// 成果物が無い・壊れている場合は通常の単体申告では unknown へ縮退する。
// 必須層を明示された場合だけ、照合後に層の欠落をエラーとして返す。
//
// Usage:
//   node declare-test-result.js --pr <PR> [--repo <owner/repo>] [--workspace <path>]

'use strict';

const { parseFlags, resolveWorkspace } = require('./shared/workspace');
const { resolveTestConfig, getTestLayerDeclarationStatus } = require('./shared/resolve-config');
const { resolveRepo } = require('./shared/repo');
const { resolveGitHead } = require('./shared/git-head');
const { listComments, createComment, updateComment, ghErrorDetail, parseCommentsResponse } = require('./shared/gh-comments');
const {
  TEST_CONTENT_HASH_RE,
  calculateCommitContentHash,
  publicTestCommand,
  publicTestReason,
  readTestResultArtifact,
} = require('./shared/test-result');
const {
  TEST_RESULT_MARKER,
  hasTestDeclarationMarker,
  extractTestDeclaration,
  layerCompleteness,
  mergeAggregateDeclarationBodies,
} = require('./shared/test-declaration');

const USAGE = `declare-test-result.js — PR に対するテスト実行結果（事実）を申告・更新する

Usage:
  node declare-test-result.js --pr <PR> [--repo <owner/repo>] [--workspace <path>]

Options:
  --pr <PR>             対象 PR 番号（必須、正の整数）
  --repo <owner/repo>   リポジトリ指定（省略可、workspaceからgh repo viewで特定）
  --workspace <path>    ワークスペースのルートパス（--repo省略時に使用）

動作:
  1. 同じ worktree の runtime root にあるテスト結果成果物を読み取る（値の手入力は不可）
  2. worktree の現在のHEADを対象コミットとして解決する
  3. 対象 PR の既存申告コメントを更新、または新規投稿する。既存コメントが同一コミットの
     aggregate 申告なら、自分の成果物に無い層と lint/typecheck の記録（missing/unavailable
     のときだけ）を既存コメントから引き継いで合成し、結果行は全層から再計算する。
     更新後に1回読み直し、引き継いだ層が欠落していたらエラーにする（再試行はしない）
  4. 成果物が欠落・破損している場合は通常経路では unknown として申告する
  5. 宣言された full 層に全件記録が無ければ層を示す。設定を解決できない場合は判定不能とする

Output (stdout):
  投稿または更新されたコメントの URL を1行出力
  exit 0 = 成功、exit 1 = 引数・HEAD・GitHubアクセス・コメント処理のエラー`;

const SPEC = {
  flags: {
    '--pr': { required: true },
    '--repo': {},
    '--workspace': {},
  },
  booleans: ['--help', '-h'],
  positionals: { min: 0, max: 0 },
};

// ── gh / git 呼び出し（テストで注入可能） ────────────────────────────────────

let _ghListComments = (pr, repo, opts = {}) => {
  return listComments(repo, pr, opts);
};

let _ghCreateComment = (pr, repo, body, opts = {}) => {
  return createComment(repo, pr, body, opts);
};

let _ghUpdateComment = (commentId, repo, body, opts = {}) => {
  return updateComment(repo, commentId, body, opts);
};

function isKnownTestResult(testResult) {
  if (testResult && testResult.scope === 'aggregate' && testResult.layers) {
    const layers = Object.values(testResult.layers);
    return layers.length > 0 && layers.every(layer => (
      layer && layer.status === 'complete'
      && (layer.outcome === 'pass' || layer.outcome === 'fail')
      && typeof layer.testedContentHash === 'string'
      && TEST_CONTENT_HASH_RE.test(layer.testedContentHash)
    ));
  }
  if (!testResult
      || testResult.provenance !== 'test-runner'
      || (testResult.scope !== 'full' && testResult.scope !== 'partial')
      || typeof testResult.testedContentHash !== 'string'
      || !TEST_CONTENT_HASH_RE.test(testResult.testedContentHash)) {
    return false;
  }
  if (testResult.outcome !== undefined && testResult.outcome !== 'pass' && testResult.outcome !== 'fail') {
    return false;
  }
  const hasCounts = Number.isSafeInteger(testResult.fail) && Number.isSafeInteger(testResult.pass);
  const hasOutcome = testResult.outcome === 'pass' || testResult.outcome === 'fail';
  return hasOutcome || hasCounts;
}

function unknownTestResult(reason) {
  const normalizedReason = typeof reason === 'string' && reason ? reason : 'unavailable';
  const lint = normalizedReason === 'missing' || normalizedReason === 'lint-result-missing'
    ? { status: 'missing', reason: 'lint-result-missing' }
    : { status: 'unavailable', reason: normalizedReason };
  return {
    provenance: 'unknown',
    scope: 'unknown',
    reason: normalizedReason,
    lint,
    typecheck: { status: 'missing', reason: 'typecheck-result-missing' },
  };
}

function aggregateLayerStatus(layer) {
  if (!layer || layer.status !== 'complete') return 'unknown';
  if (layer.outcome === 'pass' || layer.outcome === 'fail') return layer.outcome;
  if (Number.isSafeInteger(layer.fail)) return layer.fail === 0 ? 'pass' : 'fail';
  return 'unknown';
}

function aggregateResultForCommit(result, commitSha, commitContentHash) {
  if (!result || result.scope !== 'aggregate' || !result.layers) return null;
  const layers = Object.fromEntries(Object.entries(result.layers).map(([name, layer]) => {
    // テストはpush-and-declare.jsのcommit前に実行されるため、testedHeadは申告対象の
    // 新しいcommitと一致しないことが正常。内容指紋だけを実体の照合に使う。
    const contentMatches = layer && typeof layer.testedContentHash === 'string'
      && layer.testedContentHash === commitContentHash;
    return [name, contentMatches ? layer : {
      ...(layer || {}),
      status: 'unavailable',
      reason: contentMatches ? (layer.reason || 'unavailable') : 'content-mismatch',
    }];
  }));
  const lint = result.lint;
  // lint が undefined（スクリプト未定義）の記録も指紋を持ち、complete と同じく照合する。
  const lintContentMatches = lint && typeof lint.testedContentHash === 'string'
    && lint.testedContentHash === commitContentHash;
  const checkedLint = lint
    ? (lintContentMatches ? lint : { ...lint, status: 'unavailable', reason: 'content-mismatch' })
    : { status: 'missing', reason: 'lint-result-missing' };
  const typecheck = result.typecheck;
  const typecheckContentMatches = typecheck
    && typeof typecheck.testedContentHash === 'string' && typecheck.testedContentHash === commitContentHash;
  const checkedTypecheck = !typecheck
    ? { status: 'missing', reason: 'typecheck-result-missing' }
    : (typecheckContentMatches
      ? typecheck
      : { ...typecheck, status: 'unavailable', reason: 'content-mismatch' });
  const statuses = Object.values(layers).map(aggregateLayerStatus);
  const outcome = statuses.includes('fail') ? 'fail'
    : (statuses.length > 0 && statuses.every(status => status === 'pass') ? 'pass' : undefined);
  return {
    ...result,
    layers,
    lint: checkedLint,
    typecheck: checkedTypecheck,
    ...(outcome ? { outcome } : {}),
  };
}

function requiredLintError(testResult, artifactRead, requireLintResult) {
  if (!requireLintResult) return null;
  if (!artifactRead || !artifactRead.ok) {
    if (artifactRead && artifactRead.reason === 'missing') {
      return 'lint結果がない古いテスト成果物です。run-tests.js を再実行してから申告してください (lint-result-missing)';
    }
    if (artifactRead && artifactRead.reason === 'invalid-json') {
      return 'テスト成果物のJSONが壊れています。成果物を修正してから再実行してください (invalid-json)';
    }
    if (artifactRead && artifactRead.reason === 'invalid-artifact') {
      return 'テスト成果物の型または構造が不正です。成果物を修正してから再実行してください (invalid-artifact)';
    }
    return `テスト成果物を読み取れません。run-tests.js を再実行してください (${artifactRead && artifactRead.reason ? artifactRead.reason : 'unreadable'})`;
  }
  if (!testResult || testResult.scope !== 'aggregate' || !testResult.lint) {
    return 'lint結果がない古いテスト成果物です。run-tests.js を再実行してから申告してください (lint-result-missing)';
  }
  if (testResult.lint.reason === 'lint-result-missing') {
    return 'lint結果がない古いテスト成果物です。run-tests.js を再実行してから申告してください (lint-result-missing)';
  }
  if (testResult.lint.status !== 'complete' && testResult.lint.status !== 'undefined') {
    const reason = testResult.lint.reason || 'lint-result-unavailable';
    return `lint結果を利用できません。run-tests.js を再実行してから申告してください (${reason})`;
  }
  return null;
}

function requiredTypecheckError(testResult, artifactRead, requireTypecheckResult) {
  if (!requireTypecheckResult) return null;
  if (!artifactRead || !artifactRead.ok || !testResult || testResult.scope !== 'aggregate' || !testResult.typecheck) {
    return '型チェック結果がない古いテスト成果物です。run-tests.js を再実行してから申告してください (typecheck-result-missing)';
  }
  if (testResult.typecheck.status === 'missing') {
    return '型チェック結果がない古いテスト成果物です。run-tests.js を再実行してから申告してください (typecheck-result-missing)';
  }
  if (testResult.typecheck.status === 'unavailable' && testResult.typecheck.reason === 'content-mismatch') {
    return '型チェック結果が対象HEADと一致しません。run-tests.js を再実行してから申告してください (content-mismatch)';
  }
  return null;
}

function staticCheckLabel(result, kind) {
  if (!result || result.status === 'missing') return 'missing';
  if (result.status === 'undefined') return 'undefined';
  if (result.status === 'unavailable') return `unavailable${result.reason ? `, reason: ${result.reason}` : ''}`;
  if (kind === 'lint') {
    const status = result.outcome === 'findings' ? 'findings' : result.outcome === 'pass' ? 'pass' : 'unavailable';
    return `${status}${Number.isSafeInteger(result.findingCount) ? ` (findings: ${result.findingCount})` : ''}`;
  }
  return `${result.outcome === 'pass' ? 'pass' : 'fail'}${Number.isSafeInteger(result.exitCode) ? ` (exit code: ${result.exitCode})` : ''}`;
}

/**
 * 既存のHEAD・内容指紋照合後の結果から、呼び出し元が要求した層が
 * completeなpass/failとして揃っているかを判定する。ここでは成果物の読み取りや
 * 指紋計算を行わず、aggregateResultForCommit() が unavailable へ変換した結果を使う。
 *
 * @param {object} testResult
 * @param {string[]} requiredLayers
 * @returns {string[]} 欠落・unavailableな層名
 */
function missingRequiredLayers(testResult, requiredLayers) {
  if (!Array.isArray(requiredLayers) || requiredLayers.length === 0) return [];
  const names = [...new Set(requiredLayers.filter((name) => typeof name === 'string' && name.trim()))];
  if (names.length === 0) return [];

  if (testResult && testResult.scope === 'aggregate' && testResult.layers) {
    return names.filter(name => aggregateLayerStatus(testResult.layers[name]) === 'unknown');
  }

  // 旧形式の単一成果物は層名を持たないため、full層が1つだけ要求される場合だけ
  // その成果物を対応する層として扱う。複数層の要求はaggregateでなければ満たせない。
  if (names.length === 1
      && testResult
      && testResult.scope === 'full'
      && isKnownTestResult(testResult)) {
    return [];
  }
  return names;
}

// ── コメント本文生成 ────────────────────────────────────────────────────────

// 申告に載せるとき、worktree の絶対パスを出さない（#477）。
// 場所は worktree からの相対パス、worktree の外ならファイル名だけにする。成果物はローカルなのでそのままにする。
function worktreePathPattern(worktree) {
  if (typeof worktree !== 'string' || !worktree.trim()) return null;
  const parts = worktree.replace(/\\+/g, '/').replace(/\/+$/, '').split('/').filter(Boolean);
  if (parts.length === 0) return null;
  return new RegExp(parts.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\\\/]+'), 'i');
}

function isAbsolutePath(value) {
  return /^(?:[A-Za-z]:)?[\\/]/.test(value);
}

function displayLocation(location, worktree) {
  const match = String(location).match(/^(.*?)((?::\d+){1,2})?$/);
  const pathPart = match[1];
  const suffix = match[2] || '';
  const pattern = worktreePathPattern(worktree);
  if (pattern) {
    const under = new RegExp(`^${pattern.source}[\\\\/]+`, 'i');
    if (under.test(pathPart)) return `${pathPart.replace(under, '').replace(/\\+/g, '/')}${suffix}`;
  }
  if (isAbsolutePath(pathPart)) return `${pathPart.replace(/\\+/g, '/').split('/').pop()}${suffix}`;
  return `${pathPart.replace(/\\+/g, '/')}${suffix}`;
}

function redactWorktreeText(text, worktree) {
  const pattern = worktreePathPattern(worktree);
  return pattern ? String(text).replace(new RegExp(pattern.source, 'gi'), '<worktree>') : String(text);
}

// 失敗の中身（場所・エラー・期待値・実際値）を、層行の直下のネスト行にする。
// ネスト行は `  - **層名**:` の形にしない。層行の解析（parseAggregateLayers）に層として拾われないため。
// 申告コメントの長さを抑えるため、詳細は合計 FAILURE_DETAIL_BUDGET 字までに切る。
// 省いた件数は、件数の上限で省いた分（failedTests の件数との差）と文字数の上限で省いた分を合わせた残りで示す。
const FAILURE_DETAIL_BUDGET = 2000;
function failureDetailLines(layer, recordName, worktree) {
  if (!Array.isArray(layer.failureDetails) || layer.failureDetails.length === 0) return [];
  const code = value => `\`${String(value).replaceAll('`', "'")}\``;
  const text = value => code(redactWorktreeText(value, worktree));
  const total = Math.max(Array.isArray(layer.failedTests) ? layer.failedTests.length : 0, layer.failureDetails.length);
  const lines = [];
  let used = 0;
  for (const detail of layer.failureDetails) {
    const parts = [`失敗詳細: ${text(detail.name)}`];
    if (detail.location !== undefined) parts.push(`場所: ${code(displayLocation(detail.location, worktree))}`);
    if (detail.error !== undefined) parts.push(`エラー: ${text(detail.error)}`);
    if (detail.expected !== undefined) parts.push(`期待値: ${text(detail.expected)}`);
    if (detail.actual !== undefined) parts.push(`実際値: ${text(detail.actual)}`);
    const line = `    - ${parts.join(' / ')}`;
    if (used + line.length > FAILURE_DETAIL_BUDGET) break;
    lines.push(line);
    used += line.length;
  }
  const omitted = total - lines.length;
  if (omitted > 0) {
    const pointer = recordName ? `、詳細は実行記録 ${code(recordName)} を参照` : '';
    lines.push(`    - （残り${omitted}件の詳細は省略${pointer}）`);
  }
  return lines;
}

function buildCommentBody({ commit, testResult, worktree }) {
  if (testResult && testResult.scope === 'aggregate' && testResult.layers) {
    const layers = Object.entries(testResult.layers);
    const statuses = layers.map(([, layer]) => aggregateLayerStatus(layer));
    const outcome = statuses.includes('fail') ? 'fail'
      : (statuses.length > 0 && statuses.every(status => status === 'pass') ? 'pass' : 'unknown');
    const lines = [
      TEST_RESULT_MARKER,
      '### 🧪 テスト結果申告',
      `- **対象コミット**: \`${commit}\``,
      `- **結果**: ${outcome}`,
      '- **実行元**: `test-runner`',
      '- **実行範囲**: `aggregate`',
      `- **lint**: ${staticCheckLabel(testResult.lint, 'lint')}`,
      `- **typecheck**: ${staticCheckLabel(testResult.typecheck, 'typecheck')}`,
      '- **層別結果**:',
    ];
    for (const [name, layer] of layers) {
      const status = aggregateLayerStatus(layer);
      const countSuffix = Number.isSafeInteger(layer.fail) && Number.isSafeInteger(layer.pass)
        ? ` (fail: ${layer.fail}, pass: ${layer.pass})` : '';
      const count = Number.isSafeInteger(layer.tests) ? `, tests: ${layer.tests}` : '';
      const executor = layer.executor ? `, executor: \`${layer.executor}\`` : '';
      const scope = layer.scope ? `, scope: \`${layer.scope}\`` : '';
      const concurrency = layer.dynamicConcurrency;
      const concurrencyFields = concurrency ? [
        `並列数: ${concurrency.value}`,
        `CPU数: ${concurrency.cpuCount === null ? 'unknown' : concurrency.cpuCount}`,
        `Review Managerジョブ数: ${concurrency.reviewJobCount === null ? 'unknown' : concurrency.reviewJobCount}`,
        `並列数状態: ${concurrency.status}`,
        ...(concurrency.unavailableInputs.length > 0
          ? [`並列数取得失敗: ${concurrency.unavailableInputs.join('|')}`]
          : []),
      ] : [];
      const concurrencySuffix = concurrencyFields.length > 0
        ? `, ${concurrencyFields.join(', ')}`
        : '';
      // 公開先はGitHubであり、ローカルの絶対パスは他の環境から辿れずユーザー名を含む。
      // 実行記録を特定できるファイル名だけを載せる（正本はローカルのファイル側にある）。
      const recordName = layer.executionLogPath
        ? String(layer.executionLogPath).split(/[\\/]/).filter(Boolean).pop() || ''
        : '';
      const record = recordName ? `, 実行記録: \`${recordName}\`` : '';
      let narrowedSuffix = '';
      if (Array.isArray(layer.testFiles) && layer.testFiles.length > 0) {
        const MAX_TEST_FILES = 5;
        const shown = layer.testFiles.slice(0, MAX_TEST_FILES);
        const overflow = layer.testFiles.length - MAX_TEST_FILES;
        narrowedSuffix = `, 絞り込み実行: ${shown.map(f => `\`${String(f).replaceAll('`', "'")}\``).join(', ')}${overflow > 0 ? `（他${overflow}件）` : ''}`;
      }
      const command = status === 'unknown' ? `, command: \`${publicTestCommand(name, layer && layer.scope)}\`` : '';
      const reason = status === 'unknown' && layer.reason ? `, reason: ${publicTestReason(layer.reason)}` : '';
      let failuresSuffix = '';
      if (status === 'fail' && Array.isArray(layer.failedTests) && layer.failedTests.length > 0) {
        const MAX_FAILED_TESTS = 5;
        const shown = layer.failedTests.slice(0, MAX_FAILED_TESTS);
        const overflow = layer.failedTests.length - MAX_FAILED_TESTS;
        const overflowText = overflow > 0 ? `（他${overflow}件）` : '';
        failuresSuffix = `, 失敗: ${shown.map(t => `\`${String(t).replaceAll('`', "'")}\``).join(', ')}${overflowText}`;
      }
      lines.push(`  - **${name}**: ${status}${countSuffix}${count}${executor}${scope}${record}${concurrencySuffix}${narrowedSuffix}${command}${reason}${failuresSuffix}`);
      if (status === 'fail') lines.push(...failureDetailLines(layer, recordName, worktree));
    }
    return lines.join('\n');
  }
  const known = isKnownTestResult(testResult);
  const lines = [
    TEST_RESULT_MARKER,
    '### 🧪 テスト結果申告',
    `- **対象コミット**: \`${commit}\``,
  ];

  if (known) {
    const statusLabel = testResult.outcome || (testResult.fail === 0 ? 'pass' : 'fail');
    const hasCounts = Number.isSafeInteger(testResult.fail) && Number.isSafeInteger(testResult.pass);
    const countSuffix = hasCounts ? ` (fail: ${testResult.fail}, pass: ${testResult.pass})` : '';
    lines.push(`- **結果**: ${statusLabel}${countSuffix}`);
    if (Number.isSafeInteger(testResult.tests)) {
      lines.push(`- **実行件数**: \`${testResult.tests}\``);
    }
    lines.push(`- **実行元**: \`${testResult.provenance}\``);
    lines.push(`- **実行範囲**: \`${testResult.scope}\``);
    lines.push(`- **lint**: ${staticCheckLabel(testResult.lint, 'lint')}`);
    lines.push(`- **typecheck**: ${staticCheckLabel(testResult.typecheck, 'typecheck')}`);
  } else {
    lines.push('- **結果**: unknown');
    lines.push('- **実行元**: `unknown`');
    lines.push('- **実行範囲**: `unknown`');
    lines.push(`- **lint**: ${staticCheckLabel(testResult && testResult.lint, 'lint')}`);
    lines.push(`- **typecheck**: ${staticCheckLabel(testResult && testResult.typecheck, 'typecheck')}`);
    lines.push(`- **実行記録**: unavailable (${publicTestReason(testResult && testResult.reason)})`);
  }

  return lines.join('\n');
}

// ── コアロジック ──────────────────────────────────────────────────────────

/**
 * 合成して書き込んだコメントを1回読み直し、書き込んだ本文にあった層が残っているかを返す。
 * 合成で既存の層を引き継いだ場合（writtenBody が自分の本文と異なる場合）にだけ呼ぶ。
 * 読み直せない・コメントが見つからない場合は検証できないため、全層を欠落として返す
 * （フェイルクローズ。申告の再実行は冪等なので、誤検出の代償は再実行だけで済む）。
 *
 * @returns {string[]} 読み直したコメントに無かった層名
 */
function verifyMergedLayers(listFn, repo, prNum, commentId, writtenBody) {
  const written = extractTestDeclaration(writtenBody);
  const expected = written && written.layers ? Object.keys(written.layers) : [];
  let reread;
  try {
    const res = listFn(String(prNum), repo);
    if (!res || res.status !== 0) return expected;
    const list = parseCommentsResponse(res.stdout || '[]');
    reread = list && list.find(comment => comment && comment.id === commentId);
  } catch {
    return expected;
  }
  if (!reread) return expected;
  const after = extractTestDeclaration(String(reread.body || ''));
  const present = after && after.layers ? Object.keys(after.layers) : [];
  return expected.filter(name => !present.includes(name));
}

/**
 * PR にテスト結果コメントがあれば更新、なければ新規投稿する。
 *
 * @param {{pr:string, repo?:string, workspace?:string, worktree?:string, headSha?:string, requiredLayers?:string[]}} params
 * @param {object} [deps] テスト用の依存注入
 * @param {function} [deps.ghRepoViewFn]
 * @param {function} [deps.ghListCommentsFn]
 * @param {function} [deps.ghCreateCommentFn]
 * @param {function} [deps.ghUpdateCommentFn]
 * @param {function} [deps.gitHeadFn]
 * @param {function} [deps.readTestResultFn]
 * @param {function} [deps.commitContentHashFn]
 * @returns {{ok:boolean, url?:string, error?:string, action?:'created'|'updated', provenance?:string, scope?:string}}
 */
function declareTestResult(params = {}, deps = {}) {
  const {
    pr,
    repo,
    workspace,
    worktree = process.cwd(),
    headSha,
    requiredLayers = [],
    requireLintResult = false,
    requireTypecheckResult = false,
  } = params;
  const {
    ghRepoViewFn,
    ghListCommentsFn = _ghListComments,
    ghCreateCommentFn = _ghCreateComment,
    ghUpdateCommentFn = _ghUpdateComment,
    gitHeadFn = resolveGitHead,
    readTestResultFn = readTestResultArtifact,
    commitContentHashFn = calculateCommitContentHash,
    testConfigFn = defaultTestConfig,
  } = deps;

  // API利用者が旧形式の数字やSHAを渡しても、それを申告へ流さない。CLIでは parseFlags
  // が未知フラグとして拒否するが、require経由の呼び出しにも同じ境界を置く。
  for (const obsolete of ['fail', 'pass', 'commit']) {
    if (Object.prototype.hasOwnProperty.call(params, obsolete)) {
      return { ok: false, error: `旧形式の ${obsolete} 指定は受け付けません。テスト成果物と現在のHEADを使用してください` };
    }
  }

  // 1. PR番号と対象HEADのバリデーション
  const prNum = parseInt(pr, 10);
  if (isNaN(prNum) || prNum <= 0 || String(prNum) !== String(pr).trim()) {
    return { ok: false, error: `--pr は正の整数で指定してください: ${pr}` };
  }

  const cwd = typeof worktree === 'string' && worktree.trim() ? worktree : process.cwd();
  let trimmedHead;
  if (headSha !== undefined && headSha !== null && String(headSha).trim()) {
    trimmedHead = String(headSha).trim();
    if (!/^[0-9a-fA-F]{7,40}$/.test(trimmedHead)) {
      return { ok: false, error: `対象HEADのSHAが不正です: ${headSha}` };
    }
  } else {
    try {
      trimmedHead = String(gitHeadFn(cwd) || '').trim();
    } catch (error) {
      return { ok: false, error: `対象コミットのHEAD解決に失敗しました: ${error.message}` };
    }
    if (!/^[0-9a-fA-F]{7,40}$/.test(trimmedHead)) {
      return { ok: false, error: `対象コミットのHEAD解決結果が不正です: ${trimmedHead || '(empty)'}` };
    }
  }

  // 通常の単体申告では成果物の失敗を unknown の本文へ変換する。必須層を指定した
  // push-and-declare 経路では、この照合後に欠落・unavailableを申告前に拒否する。
  let artifactRead;
  try {
    artifactRead = readTestResultFn(cwd);
  } catch {
    artifactRead = { ok: false, reason: 'unreadable' };
  }
  let testResult = unknownTestResult(artifactRead && artifactRead.reason);
  if (artifactRead && artifactRead.ok && artifactRead.result && artifactRead.result.scope === 'aggregate') {
    try {
      const commitContentHash = commitContentHashFn(cwd, trimmedHead);
      testResult = aggregateResultForCommit(artifactRead.result, trimmedHead, commitContentHash)
        || unknownTestResult('invalid-artifact');
    } catch {
      // コミット内容を検証できない場合も、申告自体は unknown として継続する。
      testResult = unknownTestResult('content-verification-unavailable');
    }
  } else if (artifactRead && artifactRead.ok && isKnownTestResult(artifactRead.result)) {
    try {
      const commitContentHash = commitContentHashFn(cwd, trimmedHead);
      if (commitContentHash === artifactRead.result.testedContentHash) testResult = artifactRead.result;
      else testResult = unknownTestResult('content-mismatch');
    } catch {
      testResult = unknownTestResult('content-verification-unavailable');
    }
  } else if (artifactRead && artifactRead.ok) {
    testResult = unknownTestResult('invalid-artifact');
  }

  const lintError = requiredLintError(testResult, artifactRead, requireLintResult);
  const typecheckError = requiredTypecheckError(testResult, artifactRead, requireTypecheckResult);
  if (lintError && artifactRead && !artifactRead.ok
      && ['invalid-json', 'invalid-artifact'].includes(artifactRead.reason)) {
    return { ok: false, error: lintError };
  }

  const missingLayers = missingRequiredLayers(testResult, requiredLayers);
  if (missingLayers.length > 0) {
    return {
      ok: false,
      error: `必須テスト層の結果が揃っていません: ${missingLayers.join(', ')}`,
    };
  }

  if (lintError) return { ok: false, error: lintError };
  if (typecheckError) return { ok: false, error: typecheckError };

  // 2. リポジトリ特定
  const repoResult = resolveRepo({ repo, workspace }, { ghRepoViewFn });
  if (!repoResult.ok) return repoResult;
  const targetRepo = repoResult.repo;

  // 3. コメント一覧取得
  const listRes = ghListCommentsFn(String(prNum), targetRepo);
  if (!listRes || listRes.status !== 0) {
    return { ok: false, error: `PR コメント一覧の取得に失敗しました: ${ghErrorDetail(listRes)}` };
  }

  let comments;
  try {
    comments = parseCommentsResponse(listRes.stdout || '[]');
  } catch (error) {
    return { ok: false, error: `コメント一覧のJSONパースに失敗しました: ${error.message}` };
  }
  if (!comments) return { ok: false, error: 'コメント一覧のJSON形式が不正です' };

  const ownBody = buildCommentBody({ commit: trimmedHead, testResult, worktree: cwd });
  let testConfig;
  try { testConfig = testConfigFn(workspace); } catch { testConfig = null; }

  // 4. 既存の申告コメント検索（最新のコメントを対象にするため末尾から検索）
  const existingComment = [...comments].reverse()
    .find(comment => comment && hasTestDeclarationMarker(comment.body));

  if (existingComment) {
    // coder（full+lint）と poll-pr 配下の slow は別 worktree の成果物しか持たないため、
    // 同一コミットの aggregate 申告は既存コメントの他の層・lint を残して合成する。
    // 合成できない既存コメント（別コミット・v1・壊れた本文）は従来どおり置換する。
    // 宣言から外れた層（例: slow を宣言しないプロジェクトに残った slow の unavailable 行）は
    // 合成で持ち越さない。宣言を解決できないときは既存の層をすべて残す。
    const mergedBody = mergeAggregateDeclarationBodies(String(existingComment.body || ''), ownBody, {
      declaredLayers: testConfig && testConfig.layers ? Object.keys(testConfig.layers) : undefined,
    });
    const fullBody = addFullRunNotice(mergedBody, testConfig);
    const updateRes = ghUpdateCommentFn(existingComment.id, targetRepo, fullBody);
    if (!updateRes || updateRes.status !== 0) {
      return { ok: false, error: `申告コメントの更新に失敗しました: ${ghErrorDetail(updateRes)}` };
    }
    // GET→PATCH の間に別の書き手が更新していた場合、その層を上書きして消している。
    // 再試行はせず（ADR 0006）、書き込み後に1回だけ読み直して欠落を失敗として報告する。
    const lostLayers = mergedBody === ownBody ? [] : verifyMergedLayers(ghListCommentsFn, targetRepo, prNum, existingComment.id, fullBody);
    if (lostLayers.length > 0) {
      return {
        ok: false,
        error: `申告コメントの更新後、層が欠落していました（並行書き込みの可能性）: ${lostLayers.join(', ')}`,
      };
    }
    let url = existingComment.html_url;
    try {
      const parsed = JSON.parse(updateRes.stdout || '{}');
      if (parsed && parsed.html_url) url = parsed.html_url;
    } catch {
      // 更新成功後のURL応答だけが壊れている場合は、既存コメントのURLを返す。
    }
    return { ok: true, url, action: 'updated', provenance: testResult.provenance, scope: testResult.scope };
  }

  const createRes = ghCreateCommentFn(String(prNum), targetRepo, addFullRunNotice(ownBody, testConfig));
  if (!createRes || createRes.status !== 0) {
    return { ok: false, error: `申告コメントの投稿に失敗しました: ${ghErrorDetail(createRes)}` };
  }
  let url;
  try {
    const parsed = JSON.parse(createRes.stdout || '{}');
    if (parsed && parsed.html_url) url = parsed.html_url;
  } catch {
    // 投稿成功後にURL JSONだけが壊れていても、投稿自体を失敗へ戻さない。
  }
  return { ok: true, url, action: 'created', provenance: testResult.provenance, scope: testResult.scope };
}

/**
 * workspace のテスト層宣言から層名を返す。解決できなければ null。
 * @param {string|undefined} workspace
 * @returns {string[]|null}
 */
function defaultTestConfig(workspace) {
  try {
    const resolved = resolveWorkspace(workspace);
    if (!resolved) return null;
    const status = getTestLayerDeclarationStatus({ workspace: resolved });
    if (status === 'invalid') return null;
    const config = resolveTestConfig({ workspace: resolved });
    if (!config || (status === 'declared') !== (config.source === 'declared')) return null;
    return config;
  } catch {
    return null;
  }
}

function addFullRunNotice(body, config) {
  const reference = '個別実行の有無と対象は同じHEADの申告表を参照してください。';
  if (!config || !config.layers) {
    return `${body}\n- テスト層の設定を解決できず、全件実行の有無は判定不能です。${reference}`;
  }
  if (config.source !== 'declared') return body;
  const fullNames = Object.entries(config.layers)
    .filter(([, layer]) => layer && layer.scope === 'full')
    .map(([name]) => name);
  const declaration = extractTestDeclaration(body);
  const layers = declaration && declaration.layers ? declaration.layers : {};
  const missing = fullNames.filter(name => {
    const layer = layers[name];
    return !layer || layer.scope !== 'full' || !layerCompleteness(layers, [name]).allLayersComplete;
  });
  return missing.length
    ? `${body}\n- 全件実行の記録なし: ${missing.join(', ')}。${reference}`
    : body;
}

// ── CLI エントリポイント ──────────────────────────────────────────────────

function main(argv) {
  let values;
  try {
    ({ values } = parseFlags(argv, SPEC));
  } catch (err) {
    if (err.name !== 'ArgsValidationError') throw err;
    if (err.helpRequested) return { exitCode: 0, stdout: USAGE };
    return { exitCode: 1, stderr: `declare-test-result: ${err.errors.map(e => e.message).join('\n')}\n${USAGE}` };
  }

  if (values['--help'] || values['-h']) return { exitCode: 0, stdout: USAGE };

  const result = declareTestResult({
    pr: values['--pr'],
    repo: values['--repo'],
    workspace: values['--workspace'],
    worktree: process.cwd(),
  });
  if (!result.ok) return { exitCode: 1, stderr: `declare-test-result: ${result.error}` };
  return { exitCode: 0, stdout: result.url || '' };
}

module.exports = {
  TEST_RESULT_MARKER,
  USAGE,
  SPEC,
  buildCommentBody,
  staticCheckLabel,
  aggregateResultForCommit,
  requiredLintError,
  requiredTypecheckError,
  missingRequiredLayers,
  declareTestResult,
  main,
};

if (require.main === module) {
  const result = main(process.argv.slice(2));
  if (result.stdout) console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  process.exit(result.exitCode);
}
