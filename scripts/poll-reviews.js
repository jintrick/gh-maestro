#!/usr/bin/env node
// PRのレビュー、コメント、push、終了状態を監視する内部モジュール。
'use strict';

const { spawnSync } = require('./shared/child-process');
const { resolveRepo, ghRepoView } = require('./shared/repo');
const fs = require('fs');
const path = require('path');
const { resolveWorkspaceTestConfig } = require('./shared/resolve-config');
const {
  extractTestDeclaration,
  evaluateTestDeclaration,
  findLatestTrustedTestDeclaration,
} = require('./shared/test-declaration');

function isValidCommentId(id) {
  return /^[0-9]+$/.test(id);
}

/**
 * `gh pr view --json comments` が返す PR 全体コメントのIDは、REST APIの数値IDではなく
 * GraphQLの不透明なグローバルノードID（例: `IC_kw...`）。commentsJsonはghのstatus確認と
 * JSON.parseを通過済みなので、ここでは空のIDだけを拒否する。REST由来の数値ID検証を
 * GraphQL由来のコメントへ流用しない。
 * @param {unknown} id
 * @returns {boolean}
 */
function isValidPrCommentId(id) {
  return typeof id === 'string' && id.trim().length > 0;
}

/**
 * 新規の PR 全体コメントを中継イベントへ変換する純粋関数。
 * REST由来のコメント/レビューとはID空間が異なるため、専用の検証を使う。
 * @param {unknown} commentsList
 * @param {Set<string>} known
 * @returns {Array<{id: string, line: string}>}
 */
function buildPrCommentRelayEvents(commentsList, known) {
  if (!Array.isArray(commentsList)) return [];

  const events = [];
  for (const c of commentsList) {
    if (!c || typeof c !== 'object') continue;
    const id = c.id;
    if (!isValidPrCommentId(id) || known.has(id)) continue;
    const author = (c.author && c.author.login) || 'unknown';
    const singleLineBody = (c.body || '').replace(/\n/g, ' ');
    events.push({ id, line: `PR_COMMENT:${author}:${singleLineBody}` });
  }
  return events;
}

/**
 * ポーリングサイクルの結果から、劣化状態の遷移と発火すべきイベントを決める純粋関数。
 * 状態遷移（正常→劣化／劣化→復旧）のときだけイベントを返し、それ以外は null（スパム防止）。
 * @param {boolean} prevDegraded 直前の劣化状態
 * @param {boolean} hadError このサイクルで GitHub アクセスに失敗があったか
 * @returns {{ degraded: boolean, emit: 'POLL_ERROR' | 'POLL_RECOVERED' | null }}
 */
function pollDegradationTransition(prevDegraded, hadError) {
  if (hadError && !prevDegraded) return { degraded: true, emit: 'POLL_ERROR' };
  if (!hadError && prevDegraded) return { degraded: false, emit: 'POLL_RECOVERED' };
  return { degraded: prevDegraded, emit: null };
}

/**
 * PR状態から、監視終了を引き起こす終端イベントを決める純粋関数。
 * マージ（MERGED）と却下・キャンセル（CLOSED）の両方を終端として扱う
 * （Issue #289: 従来は MERGED のみ終端だったため、CLOSED された PR を監視し続けて
 * 機能死を起こした）。それ以外（OPEN 等）は null を返し監視を継続する。
 * @param {string} state PRのstate
 * @param {string} pr PR番号
 * @returns {string|null} 終端イベント行（PR_MERGED:<pr> / PR_CLOSED:<pr>）、非終端なら null
 */
function reviewTerminalEvent(state, pr) {
  if (state === 'MERGED') return `PR_MERGED:${pr}`;
  if (state === 'CLOSED') return `PR_CLOSED:${pr}`;
  return null;
}

/**
 * テスト申告の評価を、orchestrator が解釈できる固定形式の通知へ変換する。
 * provenance/scope を status と同じイベントに含め、v1/unknown と v2 full/partial/aggregate を
 * 通知だけでも区別できるようにする。lint/型チェック状態も同じイベントへ含め、aggregate の層別事実は
 * query-test-status.js で照会する。lintの指摘・利用不能・欠落はテスト状態の停止条件ではないが、
 * 通知から状態を欠落させない。
 *
 * @param {{status?:string, declaredSha?:string, headSha?:string, provenance?:string, scope?:string, lint?:object, typecheck?:object, layers?:object, allLayersPresent?:boolean, allLayersComplete?:boolean}} evaluation
 * @returns {string}
 */
function formatTestStatusEvent(evaluation = {}) {
  const lint = evaluation.lint;
  let lintToken = 'missing';
  if (lint && lint.status === 'undefined') {
    lintToken = 'undefined';
  } else if (lint && lint.status === 'complete') {
    if (lint.outcome === 'findings') {
      const count = Number.isSafeInteger(lint.findingCount) ? lint.findingCount : 'unknown';
      lintToken = `complete/findings(${count})`;
    } else {
      lintToken = 'complete/pass';
    }
  } else if (lint && lint.status === 'unavailable') {
    const reason = typeof lint.reason === 'string' && lint.reason.trim()
      ? lint.reason.trim().replace(/[^A-Za-z0-9_-]/g, '_')
      : 'lint-result-unavailable';
    lintToken = `unavailable/${reason}`;
  }
  const typecheck = evaluation.typecheck;
  let typecheckToken = 'missing';
  if (typecheck && typecheck.status === 'undefined') typecheckToken = 'undefined';
  else if (typecheck && typecheck.status === 'complete') {
    typecheckToken = `${typecheck.outcome === 'pass' ? 'complete/pass' : 'complete/fail'}${Number.isSafeInteger(typecheck.exitCode) ? `(${typecheck.exitCode})` : ''}`;
  } else if (typecheck && typecheck.status === 'unavailable') {
    const reason = typeof typecheck.reason === 'string' && typecheck.reason.trim()
      ? typecheck.reason.trim().replace(/[^A-Za-z0-9_-]/g, '_') : 'typecheck-result-unavailable';
    typecheckToken = `unavailable/${reason}`;
  }
  return [
    'TEST_STATUS',
    evaluation.status || 'NONE',
    evaluation.declaredSha || 'none',
    evaluation.headSha || 'none',
    evaluation.provenance || 'unknown',
    evaluation.scope || 'unknown',
    `lint=${lintToken}`,
    `typecheck=${typecheckToken}`,
  ].join(':');
}

/**
 * poll-reviews で使用する状態ファイルのパス定義。
 * ポーリングループと終了時クリーンアップとで定義が分散して残骸が残るのを防ぐため、ここに集約する。
 * @param {string} workspace
 * @param {string|number} pr
 * @returns {{ stateDir: string, stateFile: string, shaFile: string, testStatusFile: string, files: string[] }}
 */
function pollReviewsStateFiles(workspace, pr) {
  const stateDir = path.join(workspace, '.gh-maestro');
  const stateFile = path.join(stateDir, `poll-state-${pr}`);
  const shaFile = path.join(stateDir, `poll-sha-${pr}`);
  const testStatusFile = path.join(stateDir, `poll-test-status-${pr}`);
  return {
    stateDir,
    stateFile,
    shaFile,
    testStatusFile,
    files: [stateFile, shaFile, testStatusFile],
  };
}

// 旧版が保存した3項目および7項目の形式も読み取れるようにする。
const LEGACY_TEST_STATUS_FIELD_COUNTS = [3, 7];

function formatTestStatusKey(evaluation) {
  return [
    evaluation.status,
    evaluation.declaredSha || '',
    evaluation.headSha || '',
    evaluation.provenance || 'unknown',
    evaluation.scope || 'unknown',
    evaluation.fail === undefined ? '' : evaluation.fail,
    evaluation.pass === undefined ? '' : evaluation.pass,
    formatTestStatusEvent(evaluation).split(':').at(-1),
  ].join(':');
}

function isValidTestStatusKey(content) {
  const fields = content.split(':');
  const currentFieldCount = formatTestStatusKey({ status: 'NONE' }).split(':').length;
  return [...LEGACY_TEST_STATUS_FIELD_COUNTS, currentFieldCount].includes(fields.length)
    && /^(GREEN|PARTIAL|RED|STALE|NONE)$/.test(fields[0])
    && !content.includes('\n') && !content.includes('\x00');
}

function validateReviewCursors(workspace, fsMod = fs) {
  const dir = path.join(workspace, '.gh-maestro');
  let names;
  try { names = fsMod.readdirSync(dir); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw new Error(`監視記録を列挙できません: ${dir}: ${error.message}`, { cause: error });
  }
  for (const name of names) {
    const match = /^(poll-state|poll-sha|poll-test-status)-([1-9][0-9]*)$/.exec(name);
    if (!match) continue;
    const file = path.join(dir, name);
    let content;
    try { content = fsMod.readFileSync(file, 'utf8'); } catch (error) {
      throw new Error(`監視記録を読み取れません: ${file}: ${error.message}`, { cause: error });
    }
    if (!content) continue;
    let valid = false;
    if (match[1] === 'poll-state') {
      const lines = content.split('\n');
      valid = lines.pop() === '' && lines.every((line) => line.trim() !== '' && !/[\r\x00]/.test(line));
    } else if (match[1] === 'poll-sha') {
      valid = /^[0-9a-f]{7,64}\s*$/i.test(content);
    } else {
      valid = isValidTestStatusKey(content);
    }
    if (!valid) throw new Error(`監視記録の形式が不正です: ${file}`);
  }
}

/**
 * poll-reviews のポーリング実行ループ。
 *
 * @param {{pr:string|number,workspace:string,intervalSec?:number,noReviewEvents?:boolean,maxCycles?:number}} params
 * @param {object} [deps]
 * @returns {Promise<{exitCode:number,reason?:string,terminalEvent?:string}>}
 */
async function runPollReviews(params, deps = {}) {
  const {
    pr,
    workspace,
    intervalSec = 30,
    noReviewEvents = false,
    maxCycles,
  } = params;

  const fsMod = deps.fs || fs;
  const writeStdoutFn = deps.writeStdoutFn || ((text) => process.stdout.write(text));
  const writeStderrFn = deps.writeStderrFn || ((text) => process.stderr.write(text));
  const sleepFn = deps.sleepFn || ((ms) => new Promise(r => setTimeout(r, ms)));
  const signal = deps.signal;

  const ghCapture = deps.ghCaptureFn || ((args) => {
    const r = (deps.spawnSyncFn || spawnSync)('gh', args, { encoding: 'utf8', timeout: 30000 });
    if (r.status !== 0) {
      writeStderrFn(`poll-reviews: gh ${args.join(' ')} 失敗 (status ${r.status}): ${(r.stderr || '').toString().trim()}\n`);
      return null;
    }
    return r.stdout;
  });

  // リポジトリを特定できないなら、状態ファイルを作らず GitHub も照会せずに終了する（空の名前で続けない）。
  let repo = deps.repo;
  if (!repo) {
    const resolved = resolveRepo({ cwd: process.cwd() }, {
      ghRepoViewFn: (opts) => ghRepoView(opts, deps.spawnSyncFn || spawnSync),
    });
    if (!resolved.ok) {
      writeStderrFn(`poll-reviews: リポジトリを解決できません: ${resolved.error}\n`);
      return { exitCode: 1, reason: 'repo_unresolved' };
    }
    repo = resolved.repo;
  }

  const {
    stateDir,
    stateFile,
    shaFile,
    testStatusFile,
  } = (deps.pollReviewsStateFilesFn || pollReviewsStateFiles)(workspace, pr);
  fsMod.mkdirSync(stateDir, { recursive: true });
  if (!fsMod.existsSync(stateFile)) fsMod.writeFileSync(stateFile, '');

  function knownIds() {
    return new Set(fsMod.readFileSync(stateFile, 'utf8').split('\n').filter(Boolean));
  }

  function recordId(id) {
    fsMod.appendFileSync(stateFile, id + '\n');
  }

  const inlineJq = `.[] | [(.id | tostring), .path, ((.original_line // "?") | tostring), .user.login, (.body | gsub("\\n"; " "))] | join("|")`;
  const reviewsJq = `.[] | [(.id | tostring), .user.login, .state, (.body | gsub("\\n"; " "))] | join("|")`;

  let degraded = false;
  function noteCycleResult(hadError) {
    const t = pollDegradationTransition(degraded, hadError);
    degraded = t.degraded;
    if (t.emit === 'POLL_ERROR') {
      writeStdoutFn('POLL_ERROR:review監視のGitHubアクセスが失敗しています（一時的な可能性。復旧まで再試行を継続します）\n');
    } else if (t.emit === 'POLL_RECOVERED') {
      writeStdoutFn('POLL_RECOVERED\n');
    }
  }

  let cycle = 0;
  while (true) {
    if (typeof maxCycles === 'number' && cycle >= maxCycles) {
      return { exitCode: 0, reason: 'max_cycles_reached' };
    }
    cycle++;

    if (signal?.aborted) return { exitCode: 0, reason: 'stopped' };

    const prJson = ghCapture(['pr', 'view', String(pr), '--repo', repo,
      '--json', 'state,headRefOid,author', '-q', '[.state, .headRefOid, (.author.login // "")] | join("|")']);
    // PR状態が取れないサイクルは以降を丸ごとスキップ（誤った差分検知・中継を防ぐ）。
    if (prJson === null) {
      noteCycleResult(true);
      await sleepFn(intervalSec * 1000);
      continue;
    }
    const [state, headSha, prAuthor] = prJson.trim().split('|');

    // 終端イベント（MERGED / CLOSED）を検出したら監視を終了する。
    // CLOSED（却下・キャンセル）も終端として扱う（Issue #289: 従来は MERGED のみ終端だった
    // ため、CLOSED された PR を監視し続けて poll-pr.js が新 PR を検出できず機能死を起こした）。
    const terminalEvent = reviewTerminalEvent(state, String(pr));
    if (terminalEvent) {
      writeStdoutFn(`${terminalEvent}\n`);
      return { exitCode: 0, terminalEvent };
    }

    let isPushEvent = false;
    const prevSha = fsMod.existsSync(shaFile) ? fsMod.readFileSync(shaFile, 'utf8').trim() : '';
    if (headSha && headSha !== prevSha) {
      fsMod.writeFileSync(shaFile, headSha);
      if (prevSha) {
        writeStdoutFn(`PR_PUSH:${headSha}\n`);
        if (deps.onPush) deps.onPush(headSha);
        isPushEvent = true;
      }
    }

    const known = knownIds();
    let hadError = false;

    if (!noReviewEvents) {
      const inlineOut = ghCapture(['api', `repos/${repo}/pulls/${pr}/comments`,
        '--paginate', '-q', inlineJq]);
      if (inlineOut !== null) {
        for (const line of inlineOut.split('\n').filter(Boolean)) {
          const sep = line.indexOf('|');
          const id = line.slice(0, sep);
          if (!isValidCommentId(id) || known.has(id)) continue;
          recordId(id);
          writeStdoutFn(`REVIEW_COMMENT:${line.slice(sep + 1)}\n`);
        }
      } else {
        hadError = true;
      }
    }

    // PR コメント（テスト結果申告マーカーの抽出・判定もここで行う）
    const commentsJson = ghCapture(['pr', 'view', String(pr), '--repo', repo,
      '--json', 'comments']);
    if (commentsJson !== null) {
      let commentsList = [];
      try {
        const parsed = JSON.parse(commentsJson);
        commentsList = parsed.comments || [];
      } catch {}

      // 第三者による偽の申告捏造（Issue #209）を防ぐため、PR作成者または権限保持者の
      // 最新の有効なコメントだけを共有ヘルパー経由で採用する。
      const latestDecl = findLatestTrustedTestDeclaration(commentsList, prAuthor);
      const testConfig = resolveWorkspaceTestConfig(workspace);
      const testEvaluation = evaluateTestDeclaration(latestDecl, headSha, {
        expectedLayers: testConfig ? Object.keys(testConfig.layers) : undefined,
        fullLayers: testConfig && testConfig.source === 'declared'
          ? Object.keys(testConfig.layers).filter(name => testConfig.layers[name].scope === 'full') : undefined,
      });
      const evalKey = formatTestStatusKey(testEvaluation);
      const prevEvalKey = fsMod.existsSync(testStatusFile) ? fsMod.readFileSync(testStatusFile, 'utf8').trim() : '';

      if (evalKey !== prevEvalKey || isPushEvent) {
        fsMod.writeFileSync(testStatusFile, evalKey);
        writeStdoutFn(formatTestStatusEvent(testEvaluation) + '\n');
      }

      for (const event of buildPrCommentRelayEvents(commentsList, known)) {
        recordId(event.id);
        writeStdoutFn(`${event.line}\n`);
      }
    } else {
      hadError = true;
    }

    if (!noReviewEvents) {
      const reviewsOut = ghCapture(['api', `repos/${repo}/pulls/${pr}/reviews`,
        '--paginate', '-q', reviewsJq]);
      if (reviewsOut !== null) {
        for (const line of reviewsOut.split('\n').filter(Boolean)) {
          const sep = line.indexOf('|');
          const id = line.slice(0, sep);
          if (!isValidCommentId(id) || known.has(id)) continue;
          recordId(id);
          const rest = line.slice(sep + 1); // user|state|body
          const [user, reviewState, ...bodyParts] = rest.split('|');
          const body = bodyParts.join('|');
          // APPROVED/CHANGES_REQUESTED は body が空でも emit（マージ判断に必要）
          if (body.trim() || reviewState === 'APPROVED' || reviewState === 'CHANGES_REQUESTED') {
            writeStdoutFn(`PR_REVIEW:${user}:${reviewState}:${body}\n`);
          }
        }
      } else {
        hadError = true;
      }
    }

    noteCycleResult(hadError);
    await sleepFn(intervalSec * 1000);
  }
}

module.exports = {
  isValidCommentId,
  isValidPrCommentId,
  buildPrCommentRelayEvents,
  extractTestDeclaration,
  evaluateTestDeclaration,
  pollDegradationTransition,
  reviewTerminalEvent,
  formatTestStatusEvent,
  pollReviewsStateFiles,
  validateReviewCursors,
  runPollReviews,
};
