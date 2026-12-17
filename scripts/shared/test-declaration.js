'use strict';

// テスト申告コメントの形式・信頼性・HEAD照合を共有する純粋関数群。
// poll-reviews.js と query-test-status.js が同じ v1/v2 解釈を使い、申告入口が生成した
// provenance/scope と aggregate の層別事実を失わずに扱えるようにする。

const TEST_RESULT_MARKER = '<!-- gh-maestro-test-result:v2 -->';
const LEGACY_TEST_RESULT_MARKER = '<!-- gh-maestro-test-result:v1 -->';
const {
  TRUSTED_ASSOCIATIONS,
  isTrustedCommentAuthor,
} = require('./comment-author-trust');

const KNOWN_PROVENANCE = 'test-runner';
const FULL_SCOPE = 'full';
const PARTIAL_SCOPE = 'partial';
const AGGREGATE_SCOPE = 'aggregate';

function missingLintResult(reason = 'lint-result-missing') {
  return {
    status: 'missing',
    reason: typeof reason === 'string' && reason.trim() ? reason.trim() : 'lint-result-missing',
  };
}

function missingTypecheckResult(reason = 'typecheck-result-missing') {
  return { status: 'missing', reason };
}

function matchCommit(body) {
  const match = body.match(/-\s+\*\*対象コミット\*\*:\s*`([0-9a-fA-F]{7,40})`/);
  return match ? match[1] : null;
}

function matchCount(body, name) {
  // v2 の実行件数は Markdown の太字ラベル（`実行件数**:`）で出力される一方、
  // fail/pass は結果欄の素のテキスト。両方の形式を同じ抽出関数で扱う。
  const match = body.match(new RegExp(`${name}(?:\\*\\*)?:\\s*` + '`?' + `([0-9]+)` + '`?'));
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : undefined;
}

function matchNullableCount(body, name) {
  const match = body.match(new RegExp(`${name}\\s*:\\s*(unknown|[0-9]+)`, 'i'));
  if (!match) return undefined;
  if (match[1].toLowerCase() === 'unknown') return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : undefined;
}

function matchBacktickField(body, label) {
  const match = body.match(new RegExp(
    '-\\s+\\*\\*' + label + '\\*\\*:\\s*`([^`]+)`'
  ));
  return match ? match[1].trim() : undefined;
}

function matchInlineBacktickField(body, label) {
  const match = body.match(new RegExp(`${label}\\s*:\\s*` + '`([^`]*)`'));
  return match ? match[1].trim() : undefined;
}

function parseStaticCheckDeclaration(body, name) {
  const marker = new RegExp(`^\\s*-\\s+\\*\\*${name}\\*\\*:`, 'i');
  const line = body.split(/\r?\n/).find(candidate => marker.test(candidate));
  if (!line) return null;
  const value = line.replace(marker, '').trim();
  const statusMatch = value.match(/^(pass|fail|findings|unavailable|undefined|missing|unknown)\b/i);
  const reasonMatch = value.match(/,\s*reason\s*:\s*(.+)$/i);
  return {
    value,
    status: statusMatch ? statusMatch[1].toLowerCase() : 'unavailable',
    ...(reasonMatch ? { reason: reasonMatch[1].trim() } : {}),
  };
}

function parseLintDeclaration(body) {
  const parsed = parseStaticCheckDeclaration(body, 'lint');
  if (!parsed) return missingLintResult();
  const { value, status, reason } = parsed;

  if (status === 'pass') {
    const findingCount = matchCount(value, 'findings');
    return {
      status: 'complete',
      outcome: 'pass',
      findingCount: findingCount === undefined ? 0 : findingCount,
    };
  }
  if (status === 'findings') {
    const findingCount = matchCount(value, 'findings');
    return {
      status: 'complete',
      outcome: 'findings',
      ...(findingCount === undefined ? {} : { findingCount }),
    };
  }
  if (status === 'undefined') return { status: 'undefined' };
  if (status === 'missing' || (status === 'unknown' && reason === 'lint-result-missing')) {
    return missingLintResult(reason || 'lint-result-missing');
  }
  return {
    status: 'unavailable',
    ...(reason ? { reason } : { reason: 'lint-result-unavailable' }),
  };
}

function parseTypecheckDeclaration(body) {
  const parsed = parseStaticCheckDeclaration(body, 'typecheck');
  if (!parsed) return missingTypecheckResult();
  const { value, reason } = parsed;
  const normalized = parsed.status;
  if (!/^(?:pass|fail|unavailable|undefined|missing)$/.test(normalized)) return { status: 'unavailable', reason: 'typecheck-result-invalid' };
  if (normalized === 'undefined') return { status: 'undefined' };
  if (normalized === 'missing') return missingTypecheckResult(reason || 'typecheck-result-missing');
  if (normalized === 'pass' || normalized === 'fail') {
    const exitCode = (value.match(/\(exit code:\s*(\d+)\)/i) || [])[1];
    return { status: 'complete', outcome: normalized, ...(exitCode !== undefined ? { exitCode: Number(exitCode) } : {}) };
  }
  return { status: 'unavailable', ...(reason ? { reason: reason.trim() } : { reason: 'typecheck-result-unavailable' }) };
}

function parseAggregateLayerLine(line, provenance) {
  const header = line.match(/^\s{2,}-\s+\*\*([^*]+)\*\*:\s*(pass|fail|unknown)\b/i);
  if (!header) return null;

  const layer = header[1].trim();
  if (!layer) return null;
  const outcome = header[2].toLowerCase();

  const failureSeparatorIndex = line.indexOf(', 失敗: ');
  const metaLine = failureSeparatorIndex >= 0 ? line.slice(0, failureSeparatorIndex) : line;
  const failurePart = failureSeparatorIndex >= 0 ? line.slice(failureSeparatorIndex + ', 失敗: '.length) : null;

  const fail = matchCount(metaLine, 'fail');
  const pass = matchCount(metaLine, 'pass');
  const tests = matchCount(metaLine, 'tests');
  const executor = matchInlineBacktickField(metaLine, 'executor') || provenance || 'unknown';
  const explicitScope = matchInlineBacktickField(metaLine, 'scope');
  const scope = explicitScope || (layer === 'full' ? FULL_SCOPE : layer === 'slow' ? PARTIAL_SCOPE : 'unknown');
  const recordMatch = metaLine.match(/実行記録\s*:\s*`([^`]*)`/);
  const reasonMatch = metaLine.match(/reason\s*:\s*(.+)$/);
  const concurrencyValue = matchCount(metaLine, '並列数');
  const concurrencyStatusMatch = metaLine.match(/並列数状態\s*:\s*(complete|unavailable)\b/i);
  const dynamicConcurrency = concurrencyValue !== undefined && concurrencyStatusMatch
    ? {
      value: concurrencyValue,
      cpuCount: matchNullableCount(metaLine, 'CPU数'),
      reviewJobCount: matchNullableCount(metaLine, 'Review Managerジョブ数'),
      status: concurrencyStatusMatch[1].toLowerCase(),
      unavailableInputs: (() => {
        const unavailableMatch = metaLine.match(/並列数取得失敗\s*:\s*([A-Za-z|]+)/);
        return unavailableMatch ? unavailableMatch[1].split('|') : [];
      })(),
    }
    : undefined;

  // 絞り込み実行の記録は metaLine（失敗名より前）からだけ読む。失敗したテスト名を取り違えない。
  let testFiles;
  let otherTestFileCount = 0;
  const narrowedMatch = metaLine.match(/,\s*絞り込み実行\s*:\s*((?:`[^`]+`(?:,\s*)?)+)(?:[（(]他(\d+)件[）)])?/);
  if (narrowedMatch) {
    testFiles = [...narrowedMatch[1].matchAll(/`([^`]+)`/g)].map(match => match[1]);
    otherTestFileCount = narrowedMatch[2] ? parseInt(narrowedMatch[2], 10) : 0;
  }

  let failedTests;
  let otherFailedCount = 0;
  if (failurePart) {
    const names = [];
    const re = /`([^`]+)`/g;
    let m;
    while ((m = re.exec(failurePart)) !== null) {
      names.push(m[1]);
    }
    failedTests = names;
    const lastBacktickIndex = failurePart.lastIndexOf('`');
    const tail = lastBacktickIndex >= 0 ? failurePart.slice(lastBacktickIndex + 1) : failurePart;
    const overflowMatch = tail.match(/[（(]他(\d+)件[）)]/);
    otherFailedCount = overflowMatch ? parseInt(overflowMatch[1], 10) : 0;
  }

  return {
    layer,
    outcome,
    ...(fail !== undefined ? { fail } : {}),
    ...(pass !== undefined ? { pass } : {}),
    ...(tests !== undefined ? { tests } : {}),
    executor,
    scope,
    ...(recordMatch ? { executionLogPath: recordMatch[1] } : {}),
    ...(reasonMatch ? { reason: reasonMatch[1].trim() } : {}),
    ...(dynamicConcurrency ? { dynamicConcurrency } : {}),
    ...(failedTests !== undefined ? { failedTests, otherFailedCount } : {}),
    ...(testFiles !== undefined ? { testFiles, otherTestFileCount } : {}),
  };
}

// scope=full の層を、一部のテストファイルに絞って実行した記録か。
function isNarrowedFullLayer(layer) {
  return Boolean(layer && layer.scope === FULL_SCOPE && Array.isArray(layer.testFiles));
}

function parseAggregateLayers(body, provenance) {
  const layers = {};
  for (const line of body.split(/\r?\n/)) {
    const parsed = parseAggregateLayerLine(line, provenance);
    if (!parsed || Object.prototype.hasOwnProperty.call(layers, parsed.layer)) continue;
    layers[parsed.layer] = parsed;
  }
  return { layers };
}

/**
 * aggregate 申告の層が、プロジェクトが宣言した層をすべて含み、すべて全件を実行した結果を
 * 持つか（partial 層は宣言どおりの範囲）を返す。
 * そろうべき層はプロジェクトごとに違う（full だけの宣言もある）ため、申告本文からは決めず、
 * 呼び出し元がテスト層の宣言から渡す。
 * @param {object} layers
 * @param {string[]} expectedLayers
 * @returns {{allLayersPresent:boolean, allLayersComplete:boolean}}
 */
function layerCompleteness(layers, expectedLayers) {
  const has = name => Object.prototype.hasOwnProperty.call(layers, name);
  const allLayersPresent = expectedLayers.every(has);
  const allLayersComplete = allLayersPresent && expectedLayers.every((name) => {
    const layer = layers[name];
    return layer && (layer.outcome === 'pass' || layer.outcome === 'fail')
      && !isNarrowedFullLayer(layer);
  });
  return { allLayersPresent, allLayersComplete };
}

function missingFullLayers(layers, fullNames) {
  return fullNames.filter(name => {
    const layer = layers && layers[name];
    return !layer || layer.scope !== FULL_SCOPE
      || !layerCompleteness(layers, [name]).allLayersComplete;
  });
}

/**
 * 申告コメント本文に v1/v2 のマーカーがあるかを判定する。
 * @param {unknown} body
 * @returns {boolean}
 */
function hasTestDeclarationMarker(body) {
  return typeof body === 'string'
    && (body.includes(TEST_RESULT_MARKER) || body.includes(LEGACY_TEST_RESULT_MARKER));
}

function extractV2Declaration(body) {
  const commit = matchCommit(body);
  if (!commit) return null;

  const resultLine = body.split(/\r?\n/).find(line => /^\s*-\s+\*\*結果\*\*:/i.test(line)) || '';
  const resultMatch = resultLine.match(/-\s+\*\*結果\*\*:\s*(pass|fail|unknown)\b/i);
  if (!resultMatch) return null;

  const provenance = matchBacktickField(body, '実行元');
  const scope = matchBacktickField(body, '実行範囲');
  const fail = matchCount(resultLine, 'fail');
  const pass = matchCount(resultLine, 'pass');
  const tests = matchCount(body, '実行件数');
  const resultLabel = resultMatch[1].toLowerCase();
  const aggregate = scope === AGGREGATE_SCOPE ? parseAggregateLayers(body, provenance) : null;
  const lint = parseLintDeclaration(body);
  const typecheckLine = body.split(/\r?\n/).some(line => /^\s*-\s+\*\*typecheck\*\*:/i.test(line));
  const typecheck = typecheckLine ? parseTypecheckDeclaration(body) : undefined;

  // 層のどれかが unavailable だと結果行は unknown になる。構文と層行が有効な aggregate は、
  // 結果行が unknown でも provenance/scope/layers/lint を保持する（status は outcome が無いので NONE）。
  const hasAggregateLayers = aggregate !== null && Object.keys(aggregate.layers).length > 0;
  const hasCounts = fail !== undefined && pass !== undefined;
  const hasPartialCounts = (fail === undefined) !== (pass === undefined);
  // known として扱うのは、ランナー由来・範囲既知・結果ラベル既知に加えて、
  // 両カウントまたは「件数なし」のどちらかが揃う v2。終了コードだけを記録した
  // 宣言は件数が無くても known として扱う。片方だけ残った件数は、手入力や壊れた
  // コメントと区別できないため unknown に縮退させる。
  const isKnown = provenance === KNOWN_PROVENANCE
    && (scope === FULL_SCOPE || scope === PARTIAL_SCOPE || scope === AGGREGATE_SCOPE)
    && (resultLabel === 'pass' || resultLabel === 'fail' || hasAggregateLayers)
    && !hasPartialCounts
    && (!aggregate || Object.keys(aggregate.layers).length > 0);

  if (!isKnown) {
    return {
      version: 2,
      commit,
      provenance: 'unknown',
      scope: 'unknown',
      lint,
      ...(typecheck ? { typecheck } : {}),
      ...(aggregate ? aggregate : {}),
      fail: undefined,
      pass: undefined,
    };
  }

  return {
    version: 2,
    commit,
    provenance,
    scope,
    lint,
    ...(typecheck ? { typecheck } : {}),
    ...(resultLabel === 'pass' || resultLabel === 'fail' ? { outcome: resultLabel } : {}),
    ...(hasCounts ? { fail, pass } : {}),
    ...(tests !== undefined ? { tests } : {}),
    ...(aggregate ? aggregate : {}),
  };
}

function extractV1Declaration(body) {
  const commit = matchCommit(body);
  if (!commit) return null;
  const fail = matchCount(body, 'fail');
  if (fail === undefined) return null;
  return {
    version: 1,
    commit,
    fail,
    pass: matchCount(body, 'pass'),
    provenance: 'unknown',
    scope: 'unknown',
    lint: parseLintDeclaration(body),
  };
}

/**
 * 申告コメントから対象コミット、結果、実行元、実行範囲を抽出する純粋関数。
 * v1 は値を読めても実行記録を持たないため provenance/scope を unknown とする。
 *
 * @param {string} body コメント本文
 * @returns {{version:number, commit:string, outcome?:'pass'|'fail', fail?:number, pass?:number, tests?:number, provenance:string, scope:string, lint?:object, layers?:object}|null}
 */
function extractTestDeclaration(body) {
  if (!hasTestDeclarationMarker(body)) return null;
  if (body.includes(TEST_RESULT_MARKER)) return extractV2Declaration(body);
  return extractV1Declaration(body);
}

function cleanHeadSha(headSha) {
  return typeof headSha === 'string' ? headSha.trim() : '';
}

function declarationMetadata(declaration) {
  return {
    provenance: declaration && typeof declaration.provenance === 'string'
      ? declaration.provenance : 'unknown',
    scope: declaration && typeof declaration.scope === 'string'
      ? declaration.scope : 'unknown',
  };
}

function declarationCounts(declaration) {
  const counts = {};
  if (declaration && Number.isSafeInteger(declaration.fail)) counts.fail = declaration.fail;
  if (declaration && Number.isSafeInteger(declaration.pass)) counts.pass = declaration.pass;
  return counts;
}

function declarationLayers(declaration, expectedLayers) {
  if (!declaration || declaration.scope !== AGGREGATE_SCOPE || !declaration.layers) return {};
  return {
    layers: declaration.layers,
    ...(Array.isArray(expectedLayers) && expectedLayers.length > 0
      ? layerCompleteness(declaration.layers, expectedLayers) : {}),
  };
}

function declarationLint(declaration) {
  if (!declaration || !declaration.lint || typeof declaration.lint !== 'object') {
    return { lint: missingLintResult() };
  }
  return { lint: declaration.lint };
}

function declarationTypecheck(declaration) {
  return declaration && declaration.typecheck ? { typecheck: declaration.typecheck } : {};
}

/**
 * テスト申告の事実とPRのheadShaを突き合わせてステータスを判定する純粋関数。
 * provenance/scope はステータスとは独立した事実として常に返す。したがって、旧 v1 の
 * fail=0 は GREEN でも scope=unknown となり、v2 full の GREEN と区別できる。
 * fail が無く、scope=full の層が一部のテストファイルに絞った実行で pass した場合は、
 * 全件成功ではないため GREEN ではなく PARTIAL を返す。
 *
 * @param {{commit:string, outcome?:'pass'|'fail', fail?:number, pass?:number, provenance?:string, scope?:string, lint?:object, layers?:object, allLayersPresent?:boolean, allLayersComplete?:boolean}|null} declaration
 * @param {string} headSha PRの現在のHEADコミットSHA
 * @param {{expectedLayers?:string[]}} [options] expectedLayers はプロジェクトが宣言したテスト層名。
 *   渡したときだけ aggregate の allLayersPresent / allLayersComplete を返す。
 * @returns {{status:'GREEN'|'PARTIAL'|'RED'|'STALE'|'NONE', declaredSha?:string, headSha?:string, fail?:number, pass?:number, provenance:string, scope:string, lint:object, layers?:object, allLayersPresent?:boolean, allLayersComplete?:boolean}}
 */
function evaluateTestDeclaration(declaration, headSha, options = {}) {
  const cleanHead = cleanHeadSha(headSha);
  if (!declaration) {
    return {
      status: 'NONE',
      headSha: cleanHead || undefined,
      provenance: 'none',
      scope: 'none',
        lint: missingLintResult(),
    };
  }

  const metadata = declarationMetadata(declaration);
  const counts = declarationCounts(declaration);
  const result = {
    declaredSha: declaration.commit,
    headSha: cleanHead || undefined,
    ...counts,
    ...metadata,
    ...declarationLint(declaration),
    ...declarationTypecheck(declaration),
    ...declarationLayers(declaration, options.expectedLayers),
  };

  // headSha が空の場合は照合不能のため STALE ではなく NONE として扱う。
  if (!cleanHead) return { status: 'NONE', ...result };

  const declaredSha = typeof declaration.commit === 'string' ? declaration.commit : '';
  const isMatch = declaredSha && (
    cleanHead.toLowerCase() === declaredSha.toLowerCase()
    || cleanHead.toLowerCase().startsWith(declaredSha.toLowerCase())
    || declaredSha.toLowerCase().startsWith(cleanHead.toLowerCase())
  );

  if (!isMatch) return { status: 'STALE', ...result };
  // aggregate は全層から結果が決まる。宣言の結果行が pass でも、層に fail が1つでも
  // あれば（壊れた・合成前の旧コメントが残っていても）GREEN にしない。
  if (declaration.scope === AGGREGATE_SCOPE && declaration.layers
      && Object.values(declaration.layers).some(layer => layer && layer.outcome === 'fail')) {
    return { status: 'RED', ...result };
  }
  if (declaration.scope === AGGREGATE_SCOPE && declaration.layers && declaration.outcome !== 'fail'
      && Object.values(declaration.layers).some(layer => isNarrowedFullLayer(layer) && layer.outcome === 'pass')) {
    return { status: 'PARTIAL', ...result };
  }
  if (declaration.scope === AGGREGATE_SCOPE && declaration.layers && declaration.outcome !== 'fail'
      && Object.values(declaration.layers).some(layer => layer && layer.outcome === 'pass')
      && Array.isArray(options.fullLayers) && missingFullLayers(declaration.layers, options.fullLayers).length > 0) {
    return { status: 'PARTIAL', ...result };
  }
  if (declaration.outcome === 'pass' || declaration.outcome === 'fail') {
    return { status: declaration.outcome === 'pass' ? 'GREEN' : 'RED', ...result };
  }
  // 旧形式を直接渡す呼び出し元との互換性のため、outcomeが無い場合だけfailへ
  // フォールバックする。v2の申告ではrunnerの終了コードを表すoutcomeを正本とし、
  // frameworkの件数が食い違ってもGREEN/REDを反転させない。
  if (Number.isSafeInteger(declaration.fail)) {
    return { status: declaration.fail === 0 ? 'GREEN' : 'RED', ...result };
  }
  return { status: 'NONE', ...result };
}

const AGGREGATE_LAYER_ORDER = Object.freeze(['full', 'slow']);

function sameCommit(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
}

// v2 の aggregate 申告で、対象コミットと層行を持つときだけコミットを返す。
function aggregateCommitOf(body) {
  if (!body.includes(TEST_RESULT_MARKER)) return null;
  if (matchBacktickField(body, '実行範囲') !== AGGREGATE_SCOPE) return null;
  const commit = matchCommit(body);
  if (!commit || Object.keys(parseAggregateLayers(body, undefined).layers).length === 0) return null;
  return commit;
}

function layerLinesOf(body) {
  const map = new Map();
  for (const line of body.split(/\r?\n/)) {
    const parsed = parseAggregateLayerLine(line, undefined);
    if (parsed && !map.has(parsed.layer)) map.set(parsed.layer, { line, outcome: parsed.outcome });
  }
  return map;
}

function staticCheckLineOf(body, name) {
  const re = new RegExp(`^\\s*-\\s+\\*\\*${name}\\*\\*:`, 'i');
  return body.split(/\r?\n/).find(line => re.test(line));
}

/**
 * 同一コミットの v2 aggregate 申告どうしを層単位で合成する純粋関数。
 * 層行・lint/typecheck 行は原文のまま保持し（failedTests や並列数を再構成で落とさない）、
 * 読み取りは extractTestDeclaration / parseAggregateLayerLine を再利用する。
 * - 新本文にある層は新が勝つ。新本文に無い層は既存の行を残す。
 * - lint / typecheck は新本文が missing / unavailable のときだけ既存行を残す。
 * - 結果行は合成後の全層から再計算する（fail があれば fail、全 pass なら pass、他は unknown）。
 * 合成できない組み合わせ（別コミット、v1、unknown、aggregate でない）は newBody をそのまま返す。
 *
 * - declaredLayers を渡したとき、既存コメントにだけある層のうち宣言に無いものは捨てる
 *   （宣言から外れた層の古い unavailable 行が残り、結果行を unknown にし続けないように）。
 *
 * @param {string} existingBody
 * @param {string} newBody
 * @param {{declaredLayers?:string[]}} [options]
 * @returns {string}
 */
function mergeAggregateDeclarationBodies(existingBody, newBody, options = {}) {
  if (typeof existingBody !== 'string' || typeof newBody !== 'string') return newBody;
  // 結果行が unknown の申告（slow が unavailable など）も合成の対象にするため、
  // extractTestDeclaration の known 判定ではなく、v2・aggregate・層行の有無を見る。
  const existingCommit = aggregateCommitOf(existingBody);
  const incomingCommit = aggregateCommitOf(newBody);
  if (!existingCommit || !incomingCommit || !sameCommit(existingCommit, incomingCommit)) {
    return newBody;
  }
  const declaredLayers = Array.isArray(options.declaredLayers) && options.declaredLayers.length > 0
    ? options.declaredLayers : null;
  const existingLayers = [...layerLinesOf(existingBody)]
    .filter(([name]) => !declaredLayers || declaredLayers.includes(name));
  const merged = new Map([...existingLayers, ...layerLinesOf(newBody)]);
  const ordered = [
    ...AGGREGATE_LAYER_ORDER.filter(name => merged.has(name)),
    ...[...merged.keys()].filter(name => !AGGREGATE_LAYER_ORDER.includes(name)),
  ];
  const outcomes = ordered.map(name => merged.get(name).outcome);
  const outcome = outcomes.includes('fail') ? 'fail'
    : (outcomes.every(o => o === 'pass') ? 'pass' : 'unknown');

  const keepExisting = status => status === 'missing' || status === 'unavailable';
  const keepLint = keepExisting(parseLintDeclaration(newBody).status)
    ? staticCheckLineOf(existingBody, 'lint') : undefined;
  const keepTypecheck = staticCheckLineOf(newBody, 'typecheck') && keepExisting(parseTypecheckDeclaration(newBody).status)
    ? staticCheckLineOf(existingBody, 'typecheck') : undefined;

  const out = [];
  let emitted = false;
  for (const line of newBody.split(/\r?\n/)) {
    if (parseAggregateLayerLine(line, undefined)) {
      if (!emitted) {
        for (const name of ordered) out.push(merged.get(name).line);
        emitted = true;
      }
      continue;
    }
    if (/^\s*-\s+\*\*結果\*\*:/.test(line)) out.push(`- **結果**: ${outcome}`);
    else if (keepLint && /^\s*-\s+\*\*lint\*\*:/i.test(line)) out.push(keepLint);
    else if (keepTypecheck && /^\s*-\s+\*\*typecheck\*\*:/i.test(line)) out.push(keepTypecheck);
    else out.push(line);
  }
  return out.join('\n');
}

/**
 * PR作成者または権限保持者による最新の有効な申告を選択する純粋関数。
 * 第三者が投稿した同じマーカーのコメントはテスト結果の正本として採用しない。
 *
 * @param {Array<object>} commentsList PRコメント一覧（古い順）
 * @param {string} prAuthor PR作成者のログイン名
 * @returns {object|null}
 */
function findLatestTrustedTestDeclaration(commentsList, prAuthor) {
  if (!Array.isArray(commentsList)) return null;

  for (let i = commentsList.length - 1; i >= 0; i--) {
    const comment = commentsList[i];
    if (!comment || typeof comment !== 'object') continue;

    const commentAuthor = comment.author && comment.author.login;
    const isPrAuthor = prAuthor && commentAuthor && commentAuthor === prAuthor;
    const isPrivileged = isTrustedCommentAuthor(comment);
    if (!isPrAuthor && !isPrivileged) continue;

    const declaration = extractTestDeclaration(comment.body);
    if (declaration) return declaration;
  }

  return null;
}

module.exports = {
  TEST_RESULT_MARKER,
  LEGACY_TEST_RESULT_MARKER,
  TRUSTED_ASSOCIATIONS,
  hasTestDeclarationMarker,
  extractTestDeclaration,
  evaluateTestDeclaration,
  layerCompleteness,
  missingFullLayers,
  mergeAggregateDeclarationBodies,
  findLatestTrustedTestDeclaration,
};
