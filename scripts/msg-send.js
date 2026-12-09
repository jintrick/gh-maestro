#!/usr/bin/env node
// msg-send.js — GitHub Issue コメントを経由してメッセージを送信する
//
// Usage:
//   node msg-send.js <recipient> [--from <name>] [--issue <N>] [--workspace <path>] (--body-file <path> | --stdin)
//
// workspace resolution order:
//   --workspace arg > GH_MAESTRO_WORKSPACE env > CWD upward search
//
// from resolution order:
//   --from arg > GH_MAESTRO_WORKER env > 'orchestrator'
//
// 本文は位置引数では渡せない（--body-file / --stdin のいずれか必須）。生成された
// 自由文をbashの位置引数へインライン展開すると、本文中のバッククォート/`$`が
// コマンド置換として解釈され内容が黙って消える事故（不可逆かつ事後検出不可能）が
// 起きるため、本文はシェルの引数展開を経由しない経路だけをサポートする。

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('./shared/child-process');
const { resolveWorkspace, parseFlags } = require('./shared/workspace');
const { toWinPath } = require('./shared/win-path');
const { resolveTextInput, StdinTTYError } = require('./shared/text-input');
const { markCommentResult, readRegistry } = require('./shared/execution-registry');
const { isRetryableGhFailure, graphqlAddComment } = require('./shared/gh-fallback');
const { ensureWorkerSupervisorRunning } = require('./shared/ensure-worker-supervisor');
const {
  ensureStatusPane: ensureStatusPaneLib,
  formatEnsureStatusPaneFailure,
} = require('./shared/ensure-status-pane');
const { resolveWorkerName, readWorkersRaw } = require('./shared/workers-registry');
const { normalizeWorkerEntry } = require('./shared/worker-entry');
const { isWorkerAlive } = require('./shared/worker-liveness');
const { listComments, parseCommentsResponse } = require('./shared/gh-comments');
const { getReportStatusSinceStart } = require('./shared/worker-report-check');
const { main: writeDraftMain } = require('./write-draft');
const closedPrGuard = require('./shared/closed-pr-guard');
const { isWorkerIdentity } = require('./shared/resident-force-guard');

const defaultEnsureStatusPane = ensureStatusPaneLib;
let _ensureStatusPane = defaultEnsureStatusPane;

/**
 * ワークスペースの監視ペインをbest-effortで存在保証する。
 *
 * 監視ペインはメッセージ送信の付随設備なので、WezTermが利用できない場合もコメント投稿の
 * 成否へ影響させない。予期しない例外もこの境界で吸収する。
 *
 * @param {string} workspace
 * @returns {object} ensure-status-pane.js の結果
 */
function ensureStatusPaneForWorkspace(workspace, issue = undefined) {
  let result;
  try {
    const params = { workspace, scriptsPath: __dirname };
    if (issue !== undefined && issue !== null && String(issue) !== '') params.issue = issue;
    result = _ensureStatusPane(params);
  } catch (error) {
    result = { ok: false, stage: 'unknown', error: error.message };
  }
  const diagnostic = formatEnsureStatusPaneFailure(result);
  if (diagnostic) {
    console.warn(`msg-send: 監視ペイン保証に失敗しました ${diagnostic}`);
  }
  return result;
}

const USAGE = `msg-send.js — GitHub Issue コメント経由でメッセージを送信する

Usage (ワーカーから orchestrator へ報告):
  node msg-send.js --stdin <<'EOF'
  <本文>
  EOF
Usage (orchestrator からワーカーへ送信):
  node msg-send.js --issue <N> --skill <role> [--workspace <path>] --stdin <<'EOF'
  <本文>
  EOF
  node msg-send.js <recipient> --body-file <path> [--from <name>] [--issue <N>] [--workspace <path>] [--raw] [--execution-id <id>]
Usage (orchestrator から承認済みの coder / senior-coder へ計画の立て直しを依頼):
  node msg-send.js --issue <N> --skill <gh-maestro-coder|gh-maestro-senior-coder> --plan-revision [--workspace <path>] --stdin <<'EOF'
  <立て直す理由と、計画で決め直すこと>
  EOF

Arguments:
  <recipient>           送信先（worker 名、または "orchestrator"）。--skill 使用時は指定しない。
                        ワーカーコンテキスト（GH_MAESTRO_WORKER がワーカー名）では常に orchestrator 宛に固定され、
                        recipient を書く必要はない。

Options:
  --skill <role>        （orchestrator 専用）送信先ワーカーを〈--issue + 役割（gh-maestro-coder等）〉で指定する。
                        workers.json から一意に解決する。ワーカーコンテキストでは使用不可（エラー）。
                        該当が複数ある場合は候補を表示してエラー終了するので recipient（位置引数）で明示する。
  --from <name>         送信元名。ワーカーコンテキストでは無視され、常に GH_MAESTRO_WORKER の値になる。
  --issue <N>           投稿先の Issue 番号。--skill 使用時は必須。ワーカーコンテキストでは
                        ワーカー名 issue-<N>-<desc> から自動導出されるため通常は不要。
  --workspace <path>    ワークスペースパス（省略時は環境変数またはCWDから解決）
  --body-file <path>    メッセージ本文を記載したファイルのパス（UTF-8）。
  --stdin               標準入力から本文を読み込む。ヒアドキュメントの終端記号は必ずクォート付き
                        （<<'EOF'）にすること。クォート無しだと本文中のドル記号/バッククォートが
                        ヒアドキュメント内でも展開されてしまい、位置引数と同じ事故が再現する。
  --raw                 メッセージ用のマーカー・引用ヘッダーを付けず、本文をそのまま Issue コメントに投稿する。
  --execution-id <id>  実行記録と紐付けるID。投稿成功時だけ completed として記録する。
  --plan-comment-id <id> 計画URL報告用（ワーカー専用）。msg-pollは通常のNEW_MESSAGEではなくPLAN_REPORTEDとして通知する。
  --plan-revision      計画修正の依頼用。マーカーに kind: plan-revision を付けて投稿する（実装承認記録には触らない）。
                        worker-supervisor がこの依頼を配送するとき、起動の前に受け取ったワーカーの承認記録を消し、
                        計画用の引数（agents.<id>.planExtraArgs。未設定なら extraArgs）で再開する。
                        記録を消せなければ起動せず、配送失敗として再試行に乗せる。起動または起動後の生存確認に
                        失敗したときは記録を元の内容で書き戻して再試行に乗せ、書き戻せなければ orchestrator に知らせる。
                        起動後に workers.json の更新だけが失敗したときは、ワーカーは計画用の引数で動いているので書き戻さない。
                        --raw / --plan-comment-id / --abnormal-exit と同時に指定できない。
                        ・ワーカー（coder / senior-coder）が使うと、依頼は自分自身へ配送される。orchestratorへは通知しない。
                        ・orchestrator が使うと、宛先へ配送される。宛先は workers.json に登録された coder / senior-coder
                          に限る（それ以外・未登録・workers.json が無い／読めない／壊れているときは投稿しない）。
                          投稿先の Issue が宛先ワーカーの workers.json の Issue と一致しないとき、確かめられないときも投稿しない。
  --abnormal-exit      worker-exit-hook専用。非ゼロ終了通知をkind付きマーカーで識別できるようにする。
  --abnormal-exit-generation <ISO> Review Manager異常終了通知に起動世代を記録する（worker-exit-hook専用）。

本文は --body-file と --stdin のどちらか一方を必ず指定する（同時指定・両方省略はエラー）。
本文を位置引数で渡すことはできない（渡すとエラーになる）。

Output (stdout):
  投稿されたコメントの URL を1行出力

コンテキスト判定: GH_MAESTRO_WORKER 環境変数の値（ワーカー名か orchestrator/human か）で判別する
  （spawn-worker.js / worker-supervisor.js が起動時にワーカーへ注入し、orchestrator は orchestrator を名乗る）。
workspace 解決順: --workspace 引数 > GH_MAESTRO_WORKSPACE env > CWD から上方探索
コメント投稿成功後の監視ペイン保証はbest-effortで、失敗時はstageと接続先をログへ残すが、
コメント送信の結果は変更しない。

拒否ガード（orchestrator からワーカー宛ての送信のみ）: 宛先ワーカーが稼働中（作業中）で、
  直近の起動以降まだ orchestrator へ報告していないと確定的に判定できた場合、GitHub には
  一切投稿せず、その場で送信を拒否し code 1 で理由を返す。送ろうとした本文は /tmp 配下へ
  退避され、そのパスが拒否メッセージに含まれる。判定に必要な事実（起動時刻・GitHub APIの
  応答）を確認できない場合は拒否せず通す（フェイルオープン。通常どおり休止待ちキューへ積む）。
  既に報告済みのまま稼働中（居座り）の場合も拒否しない（worker-supervisor が異常として通知する）。`;

// ── gh 呼び出し（テストで注入可能） ────────────────────────────────────────

let _ghRepoView = (opts = {}) => {
  return spawnSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'],
    { encoding: 'utf8', ...opts });
};

// テスト実行中（node --test）の実投稿を構造的に防ぐガード。
// node --test は NODE_TEST_CONTEXT をテストファイルへ自動設定し、そこから spawn された
// 子プロセスにも継承される。実障害: worker-exit-hook.js の実spawnテストがワーカー文脈の
// 環境変数を子へ継承し、この msg-send.js が実ワークスペース・実Issueへ偽の異常終了通知を
// 投稿した（Issue #202）。テスト側の envクリーン漏れに依存しない多層防御として、
// msg-send.js 本体が本物の投稿を機械的にブロックする
// （Issue #151 で launchAgentHeadless に入れた NODE_TEST_CONTEXT ガードと同じ検出方式）。
function testContextPostBlockReason() {
  if (process.env.NODE_TEST_CONTEXT) {
    return 'テスト実行中（NODE_TEST_CONTEXT）のため、実際のGitHub投稿は行いません';
  }
  return null;
}

// 実装の既定値。_resetGhIssueComment で復元可能にするため名前付き const で保持する。
const defaultGhIssueComment = (issue, body, repo, opts = {}) => {
  const blockReason = testContextPostBlockReason();
  if (blockReason) {
    // gh を一切呼ばずに拒否する（フェイルクローズ）。main() が stderr として報告する。
    return { status: 1, stdout: '', stderr: `投稿を拒否しました: ${blockReason}` };
  }

  const restResult = spawnSync('gh', ['issue', 'comment', String(issue), '--body-file', '-'], {
    input: body, encoding: 'utf8', ...opts,
  });

  if (restResult.status === 0 || !isRetryableGhFailure(restResult)) {
    return restResult;
  }

  process.stderr.write('msg-send: REST API失敗のためGraphQLにフォールバックします\n');
  return graphqlAddComment({ repo, issue, body, opts });
};

let _ghIssueComment = defaultGhIssueComment;

// テストで注入可能（実gh呼び出しを避けるため）。既定は shared/gh-comments.js の実装。
let _ghListComments = (repo, issue, opts = {}) => listComments(repo, issue, opts);

/**
 * 送信しようとした本文を /tmp 配下の一時ファイルへ退避する。
 *
 * 拒否時に本文をその場で失わせると、送り手（orchestrator＝LLM）は書き直しを強いられ、
 * 内容が劣化するか面倒がって省略される。write-draft.js と同じ経路（win-path解決＋
 * 許可ルート(/tmp)封じ込め）で保存し、実体パスを拒否メッセージに含める。
 *
 * @param {string} workerName
 * @param {string} body
 * @returns {{ ok: true, path: string } | { ok: false, error: string }}
 */
function saveRejectedBody(workerName, body) {
  const logicalPath = `/tmp/msg-send-rejected-${workerName}-${Date.now()}.md`;
  let result;
  try {
    result = writeDraftMain([logicalPath, '--stdin'], { readStdinFn: () => body, isStdinTTY: () => false });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  if (result.code !== 0) return { ok: false, error: result.stderr || '(unknown error)' };
  const m = /^DRAFT_WRITTEN:(.+)$/m.exec(result.stdout || '');
  if (!m) return { ok: false, error: '書き込み結果から実体パスを取得できませんでした' };
  return { ok: true, path: m[1] };
}

/**
 * 拒否メッセージを組み立てる。
 *
 * 読み手は orchestrator（LLM）であり、この文面だけが次の行動を決める唯一の指導文になる。
 * 「送るな」とだけ言うと、賢いモデルほど迂回路（gh issue comment での直接投稿、ワーカーを
 * 終了させて休止状態にしてから送る）を自力で見つけてしまうため、両方を名指しで禁止する。
 * 「後で送り直せ」ではなく「報告を受けてから統合して一度に送れ」と書くのは、単なる
 * 再送指示だと本Issueが解決しようとしている「指示の分断」がそのまま再発するため。
 */
function buildBusyRejectionMessage({ workerName, entry, issue, draftPath }) {
  const draftLine = draftPath
    ? `送ろうとした本文は ${draftPath} に退避しました。`
    : '送ろうとした本文の退避に失敗しました。内容を控えてから、報告受領後に送り直してください。';
  return [
    `ワーカー "${workerName}"（pid ${entry.pid}）は作業中で、まだ報告を出していません。この指示は送信していません（GitHubにも残していません）。`,
    draftLine,
    `このワーカーの報告は Issue #${issue} のコメントとして届きます。報告を受け取ってから、その内容と退避した本文を統合して一度に送ってください。`,
    '次のことはしないでください: gh issue comment でマーカー付きコメントを直接投稿する / ワーカーを終了させてから送る。どちらも指示の分断とセッションの破壊を招きます。',
  ].join('\n');
}

/**
 * 作業中（生存中）で、直近の起動以降にまだ orchestrator へ報告していないワーカー宛ての
 * 送信を、投稿前に拒否する（Issue #263）。
 *
 * 「作業中に思いついた追伸」を無条件にキューへ積むと、送り手はそれが届いていないことに
 * 気づけない。相手が休止中（isWorkerAlive===false）なら通常どおり配送経路（resume）に
 * 任せるためここでは何もしない。相手が生存中でも、既に報告済みなら「居座り」であり
 * 送り手の誤りではないため拒否しない（worker-supervisor が異常として通知する）。
 *
 * 判定に必要な事実（起動時刻・報告コメントの有無）を確認できない場合は拒否せず通す
 * （フェイルオープン）。ここで通しても起きるのは「メッセージが休止待ちキューへ積まれ、
 * 相手が休止した時点で配送される」という従来どおりの動作であり損害はない。逆に拒否すると
 * GitHubが一時的に不調な間はワーカーへ一切指示を送れなくなり、起動時刻を記録できなかった
 * エントリには恒久的に送信不能になる——主要ワークフローが止まる方が損害が大きい。
 * これは AGENTS.md「安全ガードはフェイルクローズにする」の例外である
 * （docs/adr/0052-busy-worker-guard-fails-open.md）。「報告が届かないまま誰も気づけない」という本Issueの
 * 核心は、この送信ガードではなく worker-supervisor 側の居座り通知（STALE_REPORT_DETECTED）
 * が担う。
 *
 * @param {object} params
 * @param {string} params.workspace
 * @param {string} params.workerName  - 送信先ワーカー名
 * @param {string} params.repo
 * @param {string} params.issue
 * @param {object} params.ghOpts
 * @param {string} params.body        - 送信しようとしていた本文（拒否時に退避する）
 * @returns {string|null}  拒否メッセージ（拒否する場合）。拒否しない場合は null。
 */
function checkWorkerBusyRejection({ workspace, workerName, repo, issue, ghOpts, body }) {
  // workers.json の破損や生存確認不能は、宛先が休止中だと確認できないため配送を止める。
  let raw;
  try { raw = readWorkersRaw(workspace); } catch (error) {
    return `worker ${workerName} の状態を読めないため送信を拒否しました: ${error.message}`;
  }
  if (!raw || !(workerName in raw)) return null; // 未登録の宛先はこのガードの対象外（issue解決等が別途扱う）

  const rawEntry = raw[workerName];
  const entry = normalizeWorkerEntry(rawEntry);
  let alive;
  try {
    alive = isWorkerAlive(rawEntry);
  } catch (error) {
    return `worker ${workerName} の生死を確認できないため送信を拒否しました: ${error.message}`;
  }
  if (!alive) return null; // dead → 通常どおり配送に任せる

  const commentsResult = _ghListComments(repo, issue, ghOpts);
  if (commentsResult.status !== 0) return null; // 判定不能（GitHub API取得失敗）→ 通す

  let comments;
  try {
    comments = parseCommentsResponse(commentsResult.stdout);
  } catch {
    comments = null;
  }
  if (!comments) return null; // 判定不能（応答解釈失敗）→ 通す

  const reportStatus = getReportStatusSinceStart(comments, workerName, entry.startTime);
  if (reportStatus.status !== 'not-reported') return null; // 'reported'(居座り) / 'unknown'(判定不能) は拒否しない

  const draft = saveRejectedBody(workerName, body);
  return buildBusyRejectionMessage({ workerName, entry, issue, draftPath: draft.ok ? draft.path : null });
}

// ── 計画の立て直しの依頼の宛先 ─────────────────────────────────────────────

const PLAN_REVISION_TARGET_SKILLS = new Set(['gh-maestro-coder', 'gh-maestro-senior-coder']);

/**
 * orchestrator が計画の立て直しを依頼できる宛先かを確かめる。
 * @returns {{ error: string|null, entry: object|null }} error は依頼できない理由（依頼できるときは null）。
 *   entry は依頼できるときの宛先の正規化済み workers.json エントリ。
 */
function checkPlanRevisionRecipient(workspace, recipient) {
  const fail = (error) => ({ error, entry: null });
  if (!recipient || recipient === 'orchestrator') {
    return fail('宛先に coder / senior-coder のワーカーを指定してください。');
  }
  let workers;
  let entry;
  try {
    workers = readWorkersRaw(workspace);
    if (workers === null) {
      return fail('workers.json がありません。宛先が coder / senior-coder か確かめられません。');
    }
    if (!Object.prototype.hasOwnProperty.call(workers, recipient)) {
      return fail(`workers.json に "${recipient}" が登録されていません。`);
    }
    entry = normalizeWorkerEntry(workers[recipient]);
  } catch (e) {
    return fail(`workers.json から宛先を確かめられません: ${e.message}`);
  }
  if (!PLAN_REVISION_TARGET_SKILLS.has(entry.skill)) {
    return fail(`"${recipient}" の役割（${entry.skill ?? '未記録'}）は coder / senior-coder ではありません。`);
  }
  return { error: null, entry };
}

/**
 * 計画の立て直しの依頼を投稿する Issue が、宛先ワーカーの Issue と一致するかを確かめる。
 * worker-supervisor はワーカーの Issue だけを走査するため、別の Issue への依頼は届かない。
 * @returns {string|null} 投稿できない理由。投稿できるときは null
 */
function checkPlanRevisionIssue(recipient, entry, issue) {
  if (!Number.isSafeInteger(entry.issue) || entry.issue <= 0) {
    return `"${recipient}" の Issue が workers.json に登録されていないため、投稿先の Issue と一致するか確かめられません。`;
  }
  if (Number(issue) !== entry.issue) {
    return `投稿先の Issue #${issue} は、"${recipient}" が workers.json に登録された Issue #${entry.issue} と一致しません。`;
  }
  return null;
}

// ── メインロジック ──────────────────────────────────────────────────────

/**
 * @param {string[]} [argsOverride]  省略時は process.argv.slice(2)
 * @param {object}   [envOverride]   省略時は process.env
 * @param {{ readStdinFn?: () => string, isStdinTTY?: () => boolean }} [ioOverride]  --stdin用の注入（テスト用）
 * @returns {{ code: number, lines: string[], errLines: string[] }}
 */
function main(argsOverride, envOverride, ioOverride) {
  const out = [];
  const err = [];

  const writeOut = (s) => out.push(s);
  const writeErr = (s) => err.push(s);

  const args = argsOverride || process.argv.slice(2);
  const env = envOverride || process.env;
  const { readStdinFn, isStdinTTY } = ioOverride || {};

  const rawIndex = args.indexOf('--raw');
  const raw = rawIndex !== -1;
  // --raw はマーカー無し投稿モードのため、パーサには渡さず手動で除去する（移行時も温存）。
  const parsedArgs = raw ? args.filter((_, index) => index !== rawIndex) : args;
  let values, rest;
  try {
    ({ values, rest } = parseFlags(parsedArgs, {
      flags: { '--workspace': {}, '--issue': {}, '--from': {}, '--body-file': {}, '--execution-id': {}, '--skill': {}, '--plan-comment-id': {}, '--abnormal-exit-generation': {} },
      booleans: ['--stdin', '--abnormal-exit', '--plan-revision', '--help', '-h'],
      // 宛先（recipient）は位置引数で受け取る。個数の妥当性は下の extraPositionals 判定で
      // 専用メッセージ（--stdin / --body-file 案内）と共に検証するため、パーサ側では上限を設けない。
      positionals: { min: 0, max: Infinity },
    }));
  } catch (e) {
    if (e.name !== 'ArgsValidationError') throw e;
    if (e.helpRequested) {
      writeOut(USAGE);
      return { code: 0, lines: out, errLines: err };
    }
    for (const ve of e.errors) writeErr(`msg-send: ${ve.message}`);
    writeErr(USAGE);
    return { code: 1, lines: out, errLines: err };
  }

  if (values['--help'] || values['-h']) {
    writeOut(USAGE);
    return { code: 0, lines: out, errLines: err };
  }

  const workspace = resolveWorkspace(values['--workspace']);
  if (!workspace) {
    writeErr('msg-send: ワークスペースを解決できません。--workspace を指定するか、.gh-maestro/ のあるディレクトリで実行してください。');
    return { code: 1, lines: out, errLines: err };
  }

  // ── コンテキスト判定 ────────────────────────────────────────────────────
  // GH_MAESTRO_WORKER がワーカー名であれば「ワーカーとして実行中」。ワーカーは常に orchestrator へ
  // 自分の名を from として報告するだけであり、orchestrator 専用の宛先解決機構（--skill）は
  // 使えない。この判定で成りすまし（from が silent に orchestrator へ化ける）と誤配送
  // （自分自身や他ワーカーを宛先にする）を構造的に不可能にする。
  // orchestrator や human の名乗りでは isWorker は false になり、--skill や送信元解決が
  // 従来どおり正常に機能する（Issue #384）。
  const workerIdentity = env.GH_MAESTRO_WORKER || null;
  const isWorker = isWorkerIdentity(workerIdentity);
  const planCommentId = values['--plan-comment-id'];
  const abnormalExit = values['--abnormal-exit'] === true;
  const abnormalExitGeneration = values['--abnormal-exit-generation'];
  const hasPlanCommentId = planCommentId !== undefined;
  const planRevision = values['--plan-revision'] === true;
  if (planRevision && (raw || hasPlanCommentId || abnormalExit)) {
    writeErr('msg-send: --plan-revision は --raw / --plan-comment-id / --abnormal-exit と同時に指定できません。');
    return { code: 1, lines: out, errLines: err };
  }
  if (abnormalExitGeneration !== undefined && !abnormalExit) {
    writeErr('msg-send: --abnormal-exit-generation は --abnormal-exit と同時に指定してください。');
    return { code: 1, lines: out, errLines: err };
  }
  if (abnormalExitGeneration !== undefined
    && (typeof abnormalExitGeneration !== 'string' || !Number.isFinite(Date.parse(abnormalExitGeneration)))) {
    writeErr('msg-send: --abnormal-exit-generation は有効な起動時刻で指定してください。');
    return { code: 1, lines: out, errLines: err };
  }
  if (abnormalExit && !isWorker) {
    writeErr('msg-send: --abnormal-exit は worker-exit-hook のワーカー通知専用です。');
    return { code: 1, lines: out, errLines: err };
  }
  if (abnormalExit && (raw || hasPlanCommentId)) {
    writeErr('msg-send: --abnormal-exit はマーカー付きの通常コメント専用です。--raw / --plan-comment-id と同時に指定できません。');
    return { code: 1, lines: out, errLines: err };
  }
  if (hasPlanCommentId && !/^[1-9][0-9]*$/.test(planCommentId)) {
    writeErr('msg-send: --plan-comment-id は正の整数で指定してください。');
    return { code: 1, lines: out, errLines: err };
  }
  if (hasPlanCommentId && !isWorker) {
    writeErr('msg-send: --plan-comment-id はワーカーからorchestratorへの計画報告専用です。');
    return { code: 1, lines: out, errLines: err };
  }
  if (hasPlanCommentId && raw) {
    writeErr('msg-send: --plan-comment-id はマーカー付きの計画URL報告専用です。--raw と同時に指定できません。');
    return { code: 1, lines: out, errLines: err };
  }

  // ── 送信先の解決 ────────────────────────────────────────────────────────
  // recipient（宛先）の位置引数解釈は本文入力方式の変更と無関係に維持する。
  // extraPositionals（宛先解釈後に余った位置引数）はもはや本文として使わない —
  // 1つでも残っていれば「本文を位置引数で渡そうとした」誤用として下で一律拒否する。
  const skillFlag = values['--skill'];
  let recipient;
  let extraPositionals;

  if (isWorker) {
    if (skillFlag) {
      writeErr('msg-send: --skill は orchestrator 専用です。ワーカーからの報告は宛先を指定せず本文だけで送ってください（例: node msg-send.js --stdin <<\'EOF\' ... EOF）。');
      writeErr(USAGE);
      return { code: 1, lines: out, errLines: err };
    }
    if (raw) {
      // --raw（マーカー無しでIssueへ直接投稿。architectの設計コメント等）は宛先をマーカーに
      // 使わないため、位置引数の扱いは従来通り（先頭を宛先プレースホルダ）に保つ。
      recipient = rest[0] || workerIdentity;
      extraPositionals = rest.length > 0 ? rest.slice(1) : rest;
    } else {
      // マーカー付き報告は常に orchestrator 宛。旧テンプレの先頭 'orchestrator' は冗長なので剥がす。
      recipient = 'orchestrator';
      extraPositionals = (rest[0] === 'orchestrator') ? rest.slice(1) : rest;
    }
  } else if (skillFlag) {
    // （orchestrator が）--skill 指定時は〈--issue + 役割〉から workerName を逆引きする。
    // --skill モードでは位置引数に recipient を置かない。
    if (rest.length > 0) {
      writeErr('msg-send: 宛先は --skill（--issue + --skill）または位置引数のどちらか一方で指定してください。併用できません。');
      writeErr(USAGE);
      return { code: 1, lines: out, errLines: err };
    }
    const skillIssue = values['--issue'] || env.ISSUE || null;
    if (!skillIssue) {
      writeErr('msg-send: --skill 使用時は --issue が必要です（送信先ワーカーを issue+役割で特定するため）。');
      return { code: 1, lines: out, errLines: err };
    }
    try {
      recipient = resolveWorkerName(workspace, { issue: skillIssue, skill: skillFlag });
    } catch (e) {
      writeErr(`msg-send: ${e.message}`);
      return { code: 1, lines: out, errLines: err };
    }
    extraPositionals = rest;
  } else {
    recipient = rest[0];
    extraPositionals = rest.slice(1);
  }

  // ── orchestrator からの計画の立て直しの依頼: 宛先を確かめる ─────────────────
  // 承認記録を消して計画用のモデルへ戻す仕組みは coder / senior-coder にしか無い。
  // 他の役割や未登録の宛先へ送ると、効果が無いのに依頼できたように見えるため止める。
  // workers.json が無い・読めないときも宛先を確かめられないので止める（フェイルクローズ）。
  let planRevisionEntry = null;
  if (planRevision && !isWorker) {
    const target = checkPlanRevisionRecipient(workspace, recipient);
    if (target.error) {
      writeErr(`msg-send: 計画の立て直しを依頼できません。${target.error}`);
      return { code: 1, lines: out, errLines: err };
    }
    planRevisionEntry = target.entry;
  }

  if (extraPositionals.length > 0) {
    writeErr('msg-send: 本文は位置引数で渡せません。--body-file <path> または --stdin を使ってください（詳細は --help）。');
    writeErr(USAGE);
    return { code: 1, lines: out, errLines: err };
  }

  // ── 本文解決: --body-file と --stdin のどちらか一方が必須 ─────────────────
  // 生成された自由文をbashの位置引数へインライン展開すると、本文中のバッククォート/`$`が
  // コマンド置換として解釈され内容が黙って消える（しかもNodeがargvを受け取る前に消えるため
  // 事後検出は原理的に不可能）。この事故を構造的に防ぐため、本文は必ずシェルの引数展開を
  // 経由しない経路（ファイル読み込み／標準入力）だけで受け取る。
  const bodyFileArg = values['--body-file'];
  const useStdin = values['--stdin'] === true;

  if (!bodyFileArg && !useStdin) {
    writeErr('msg-send: 本文は --body-file <path> または --stdin で渡してください。');
    writeErr(USAGE);
    return { code: 1, lines: out, errLines: err };
  }
  if (bodyFileArg && useStdin) {
    writeErr('msg-send: --body-file と --stdin は同時に指定できません。');
    writeErr(USAGE);
    return { code: 1, lines: out, errLines: err };
  }

  let body;
  try {
    body = resolveTextInput({
      filePath: bodyFileArg ? toWinPath(bodyFileArg) : null,
      stdin: useStdin,
      readStdinFn,
      isStdinTTY,
    });
  } catch (e) {
    if (e instanceof StdinTTYError) {
      writeErr(`msg-send: --stdin が指定されましたが${e.message}`);
    } else {
      writeErr(`msg-send: --body-file の読み込みに失敗しました: ${e.message}`);
    }
    return { code: 1, lines: out, errLines: err };
  }

  if (!recipient) {
    writeErr(USAGE);
    return { code: 1, lines: out, errLines: err };
  }

  if (!body) {
    writeErr('msg-send: メッセージ本文が必要です。');
    writeErr(USAGE);
    return { code: 1, lines: out, errLines: err };
  }

  // ── from の解決 ────────────────────────────────────────────────────────
  // ワーカーコンテキストでは常に自分の識別名（--from の誤指定・省略に関わらず）。
  // これにより「--from 省略時に silent に orchestrator へ化ける」成りすましを構造的に排除する。
  const from = isWorker ? workerIdentity : (values['--from'] || 'orchestrator');

  // ── issue の解決 ────────────────────────────────────────────────────────
  // 優先順: --issue > env ISSUE > ワーカー名から導出 > workers.json（worker 宛のみ）
  // orchestrator 宛で解決できなければ exit 1（フェイルクローズ）

  let issue = values['--issue'] || env.ISSUE || null;

  // ワーカーコンテキストでは、ワーカー名 issue-<N>-<desc> から Issue番号を導出できる。
  // これによりワーカーの報告は本文だけ（node msg-send.js --stdin <<'EOF' ... EOF）で完結する。
  if (!issue && isWorker) {
    const m = /^issue-(\d+)-/.exec(workerIdentity);
    if (m) issue = m[1];
  }

  if (!issue && recipient !== 'orchestrator') {
    // worker 宛: workers.json から解決を試みる
    const workersPath = path.join(workspace, '.gh-maestro', 'workers.json');
    try {
      if (fs.existsSync(workersPath)) {
        const workers = JSON.parse(fs.readFileSync(workersPath, 'utf8'));
        const entry = workers[recipient];
        if (entry && entry.issue) {
          issue = String(entry.issue);
        }
      }
    } catch {
      // workers.json が読めない/parse できない → issue 未解決のまま
    }
  }

  if (!issue) {
    writeErr('msg-send: Issue番号を解決できません。--issue で指定するか、ISSUE 環境変数を設定してください。');
    return { code: 1, lines: out, errLines: err };
  }

  if (planRevisionEntry) {
    const issueError = checkPlanRevisionIssue(recipient, planRevisionEntry, issue);
    if (issueError) {
      writeErr(`msg-send: 計画の立て直しを依頼できません。${issueError}`);
      return { code: 1, lines: out, errLines: err };
    }
  }

  // ── リポジトリ解決 ──────────────────────────────────────────────────────

  const ghOpts = { cwd: workspace };
  const repoResult = _ghRepoView(ghOpts);
  if (repoResult.status !== 0) {
    writeErr(`msg-send: リポジトリを解決できません: ${repoResult.stderr || '(empty)'}`);
    return { code: 1, lines: out, errLines: err };
  }
  const repo = repoResult.stdout.trim();
  if (!repo) {
    writeErr('msg-send: リポジトリを解決できません（空のレスポンス）。');
    return { code: 1, lines: out, errLines: err };
  }

  // クローズ済みPRのブランチへ指示を送ると、配送側で止めてもこのコメント自体は残り、
  // 送信者は「送れた」と誤認する。GitHub投稿の直前に送信側で確定的に止める。
  if (!isWorker && recipient !== 'orchestrator') {
    const closedPr = closedPrGuard.checkClosedPr({ repo, branch: recipient, cwd: workspace });
    if (closedPr.blocked) {
      const detail = closedPr.number
        ? `ブランチ "${recipient}" にはクローズ済みPR #${closedPr.number} があります。`
        : `ブランチ "${recipient}" のPR状態を確認できませんでした。`;
      writeErr(`msg-send: 送信を拒否しました。${detail} ${closedPr.reason || ''}`.trim());
      return { code: 1, lines: out, errLines: err };
    }
  }

  // ── 作業中で未報告のワーカーへの送信を拒否する（Issue #263） ────────────────
  // orchestrator コンテキスト（!isWorker）から「ワーカー」宛て（recipient !== 'orchestrator'）
  // の送信にのみ適用する。ワーカー→orchestrator の報告（isWorker時は recipient が常に
  // 'orchestrator' に固定される）、worker-supervisor からの通知（recipient='orchestrator'
  // 固定）はこの条件に入らず影響を受けない。
  if (!isWorker && recipient !== 'orchestrator') {
    const rejectionMessage = checkWorkerBusyRejection({ workspace, workerName: recipient, repo, issue, ghOpts, body });
    if (rejectionMessage) {
      writeErr('msg-send: 送信を拒否しました。');
      for (const line of rejectionMessage.split('\n')) writeErr(line);
      return { code: 1, lines: out, errLines: err };
    }
  }

  // ── マーカー生成 ────────────────────────────────────────────────────────

  const markerData = { v: 1, to: recipient, from };
  if (planCommentId) {
    markerData.kind = 'plan-report';
    markerData.planCommentId = Number(planCommentId);
  } else if (planRevision) {
    markerData.kind = 'plan-revision';
  } else if (abnormalExit) {
    markerData.kind = 'abnormal-exit';
    if (abnormalExitGeneration !== undefined) markerData.generation = abnormalExitGeneration;
  }
  const marker = JSON.stringify(markerData);
  const directionIcon = from === 'orchestrator' ? '📤' : '📥';
  const humanHeader = `> ${directionIcon} **From:** \`${from}\` ➔ **To:** \`${recipient}\`\n>\n> ` + body.replace(/\n/g, '\n> ');
  const fullBody = raw ? body : `<!-- gh-maestro ${marker} -->\n${humanHeader}`;
  const executionId = values['--execution-id'];
  if (executionId) {
    try {
      const execution = readRegistry(workspace)[executionId];
      if (execution?.status === 'completed') {
        writeOut(execution.commentUrl);
        return { code: 0, lines: out, errLines: err };
      }
    } catch (e) {
      writeErr(`msg-send: 実行記録を読み込めません: ${e.message}`);
      return { code: 1, lines: out, errLines: err };
    }
  }

  // ── 送信 ────────────────────────────────────────────────────────────────

  const result = _ghIssueComment(issue, fullBody, repo, ghOpts);

  if (result.status !== 0) {
    if (executionId) {
      try { markCommentResult(workspace, executionId, { error: result.stderr || '(empty)' }); } catch (_) {}
    }
    writeErr(`msg-send: コメント投稿に失敗しました: ${result.stderr || '(empty)'}`);
    return { code: 1, lines: out, errLines: err };
  }

  const commentUrl = result.stdout.trim();
  if (!commentUrl) {
    if (executionId) {
      try { markCommentResult(workspace, executionId, { error: 'URLが取得できませんでした' }); } catch (_) {}
    }
    writeErr('msg-send: コメント投稿は成功しましたがURLが取得できませんでした。');
    return { code: 1, lines: out, errLines: err };
  }

  if (executionId) {
    try {
      markCommentResult(workspace, executionId, { commentUrl });
    } catch (e) {
      writeErr(`msg-send: コメント投稿は成功しましたが実行記録を更新できませんでした: ${e.message}`);
      return { code: 1, lines: out, errLines: err };
    }
  }

  // --- 監視ペインの自動存在保証（best-effort） ---
  // 宛先を問わず、成功したメッセージ送信のたびに保証を試みる。結果で送信成否を
  // 分岐しないため、WezTermが利用できないheadless環境でもコメント送信は成立する。
  ensureStatusPaneForWorkspace(workspace, issue);

  // --- worker-supervisor.js の自動起動保証（best-effort） ---
  // ワーカー宛て送信時のみ。orchestratorが手動起動を忘れても配送経路が失われないようにする
  // （ensure-worker-supervisor.js 参照）。稼働中なら二重起動にはならない。
  if (recipient !== 'orchestrator') {
    try { ensureWorkerSupervisorRunning({ workspace, scriptsPath: __dirname }); } catch {}
  }

  writeOut(commentUrl);
  return { code: 0, lines: out, errLines: err };
}

// ── テスト用 export ──────────────────────────────────────────────────────

module.exports = {
  _setGhRepoView: (fn) => { _ghRepoView = fn; },
  _setGhIssueComment: (fn) => { _ghIssueComment = fn; },
  _resetGhIssueComment: () => { _ghIssueComment = defaultGhIssueComment; },
  _setGhListComments: (fn) => { _ghListComments = fn; },
  _setEnsureStatusPane: (fn) => { _ensureStatusPane = fn || defaultEnsureStatusPane; },
  testContextPostBlockReason,
  checkWorkerBusyRejection,
  main,
  USAGE,
};

if (require.main === module) {
  const { code, lines, errLines } = main();
  for (const l of errLines) process.stderr.write(l + '\n');
  for (const l of lines) process.stdout.write(l + '\n');
  process.exit(code);
}
