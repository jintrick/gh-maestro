'use strict';
// push-and-declare.js — ステージング・コミット・push・PR取得/作成・テスト結果申告を
// 分離できない一つの操作として提供する収束型の単一入口（Issue #374）。
//
// コーダーの「修正push」を、push と申告を分離できない一つの操作に置き換えることで、
// 申告（declare-test-result.js）を省く経路を無くす。素の git commit / git push / gh pr create
// をコーダーが直接実行する必要はない（実行しないこと）。
//
// この一連の操作は「終状態への収束」として定義する（順に実行する命令列ではない）。
// 終状態 = 「作業内容がリモートのブランチに載っており、対応するPRが存在し、そのHEADに
// 対する申告が最新である」。各段は「まだ満たされていなければ実行する」条件付きの手段であり、
// 同じコマンドの再実行だけで回復する（「コミットすべき変更が無い」は失敗ではなく
// 「その段は既に満たされている」）。
//
// Usage:
//   node push-and-declare.js --issue <N> [--workspace <path>] [--declaration-file <path>]
//
// 実行ディレクトリは作業用worktree（$WORKTREE）。ブランチ名 ^issue-<N> との一致を検証する。
//
// コミットメッセージは `impl(issue-<N>): <Issueタイトル>` で固定（モデル推論を挟まない）。
// PRは get-or-create（既存PRがあれば使用、無ければ作成）。PRタイトルは Issueタイトル、
// PR本文は `関連Issue: #<N>`（GitHubのマージ時自動クローズキーワードを含めない。Issueの
// クローズは finalize-issue.js だけが行う）。

const fs = require('fs');
const { spawnSync } = require('./shared/child-process');
const { resolveWorkspace, parseFlags } = require('./shared/workspace');
const { resolveGitHead } = require('./shared/git-head');
const { getCurrentBranch } = require('./shared/git-branch');
const { listPrsByBranch, parsePrListResponse } = require('./shared/gh-pr');
const { createPr } = require('./gh-create-pr');
const { declareTestResult } = require('./declare-test-result');
const { recordCycleEvent } = require('./shared/cycle-metrics');
const { listTestLayers } = require('./run-tests');
const { upsertDeclarationComment, readPrDeclarationEvidence, DRAFT_OWNER_MARKER } = require('./shared/pr-declaration');

const USAGE = `push-and-declare.js — ステージング・コミット・push・PR取得/作成・テスト結果申告を一つの操作にまとめる

Usage:
  node push-and-declare.js --issue <N> [--workspace <path>] [--declaration-file <path>]

Arguments:
  --issue <N>                 Issue番号（必須、正の整数。実行ブランチ名 ^issue-<N> と一致する必要がある）
  --workspace <path>          ワークスペースのルートパス（省略時は GH_MAESTRO_WORKSPACE、次に
                              CWD上方探索で解決）
  --declaration-file <path>   テスト申告表のファイル（UTF-8。空は不可）。毎回、push のたびに付ける。
                              表は PR の差分全体のテストについて書く（追加・書き直し・削除・統合のどれも含む）。
                              PR の差分にテストの変更が無い回は、表の代わりに「テストの変更なし」と書く。
                              指定時、対象コミット（HEAD）の申告表を PR コメントとして投稿する（同じHEADの
                              コメントは更新する）。PR本文には触れない。レビューは自分がレビューする HEAD と
                              一致する申告表だけを使う。指定が無い回は申告表を投稿しない（push は止めない）。
                              下書きの公開は、このスクリプトが作った下書き（所有マーカー付き）で、このHEADの
                              申告表を確認できたときだけ行う（手順は coder-workflow.md の手順6）

動作（終状態への収束。同じコマンドの再実行だけで回復する）:
  1. ブランチ検証（^issue-<N>）・リポジトリ特定・Issueタイトル取得
  2. git add -A で worktree 内の全変更をステージ（常に実行）
  3. ステージ済み変更があればコミット（無ければ空コミットを作らずスキップ）
  3a. --declaration-file 指定時のみ: 既存PRがあれば push の前に、このHEADの申告表コメントを
      投稿・更新する（失敗は exit 2。この時点でリモートは未変更）
  4. git push -u origin <ブランチ>（up-to-date なら no-op 成功。upstream を自ブランチへ固定）
  5. 現在のHEADを解決
  6. PRは get-or-create（既存PRがあれば使用、無ければ作成。タイトル=Issueタイトル、
     本文=関連Issue: #<N>）
  6a. --declaration-file 指定時: 新規PRは下書き（draft。所有マーカーを本文に付ける）で作り、
      このHEADの申告表コメントを投稿・更新する（冪等。失敗は exit 3）。
      公開（gh pr ready）は、所有マーカー付きの下書きで、このHEADの申告表コメントを読み直して
      確認できた場合だけ行う。確認できなければ exit 3 で下書きのまま残す（poll-pr は検出しない）。
      所有マーカーの無い下書き（人間が作ったもの）には触れない。
      申告表の無い実行は、所有マーカー付きの下書きを公開せず exit 3 で止まる（公開しない）
  7. 宣言された毎回側（scope=full）の層名を解決し、runtime root のテスト成果物を
     読んで解決したHEADに対するテスト結果を申告。必須層の結果が欠落・unavailable
     の場合は申告を失敗として返す。同じ成果物に lint 実行記録が無い、または lint を
     実行できなかった場合も、再実行を促し申告を失敗させる。lint の指摘と lint の未定義
     （package.json に lint スクリプトが無い）は停止条件にしない。
     型チェック記録も必須とし、欠落時は再実行を促す。型チェックの失敗・起動不能・未定義は
     記録して申告し、停止条件にしない。
     PR の差分全体（origin/$GH_MAESTRO_BASE_BRANCH...HEAD）が文書だけのときは、層・lint・
     型チェックの結果を要求しない（存在する成果物の照合は行い、一致しなければ unknown と
     申告する）。差分を判定できないときは文書だけとして扱わない。
     テスト層未宣言の場合は必須層を要求しない

コミットメッセージは \`impl(issue-<N>): <Issueタイトル>\` で固定（モデル推論を挟まない）。
素の git commit / git push / gh pr create を直接実行しないこと（このスクリプトが一括で行う）。

Output (stdout):
  作業ブランチ / コミット対象ファイル一覧 / 申告対象コミット / PR番号と作成・既存使用の別 /
  申告の所在 / コミットが作られなかった場合はその事実

終了コード:
  0 = 終状態に到達（テストが赤でも0）
  1 = 用途エラー（引数不正・ブランチ名不一致・テスト実行中。副作用ゼロ）
  2 = 申告に到達する前の失敗（push失敗等。リモート未変更）
  3 = pushは成功したが申告に到達しなかった、または必須テスト層の結果が揃わない
      （リモートは進んだ。再実行で回復）`;

const SPEC = {
  flags: {
    '--issue': { required: true },
    '--workspace': {},
    '--declaration-file': {},
  },
  booleans: ['--help', '-h'],
  positionals: { min: 0, max: 0 },
};

// GitHubのマージ時自動クローズキーワード（close/closes/closed/fix/fixes/fixed/resolve/
// resolves/resolved）に続いて #番号 が並ぶ形。PR本文にこれを含めると、マージの瞬間に
// Issueが自動クローズされる（Issueをクローズする唯一の手段は finalize-issue.js。orchestrator
// SKILL.md の不変条件に反する）。機械生成する本文はこれを満たしてはならない。
const AUTO_CLOSE_KEYWORD_RE = /\b(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)\s*#\d+\b/i;

/**
 * PR本文を組み立てる純粋関数。対象Issueへの参照に留め、マージ時にIssueのクローズを
 * 誘発する自動クローズキーワードを含めない（制約11）。gh-maestro-assistant の
 * `in:body` 検索（Issue番号検索）は満たす。
 * @param {number|string} issue
 * @returns {string}
 */
function buildPrBody(issue) {
  return `関連Issue: #${issue}`;
}

// gh 呼び出しの有限 timeout（shared/gh-comments.js の GH_TIMEOUT_MS と同じ値）
const GH_TIMEOUT_MS = 30000;

/** 下書きPRを公開する（gh pr ready）。timeout は spawnSync の error として返る。 */
function markPrReady({ repo, prNumber, cwd }) {
  return spawnSync('gh', ['pr', 'ready', String(prNumber), '--repo', repo], {
    cwd, encoding: 'utf8', timeout: GH_TIMEOUT_MS,
  });
}

/** spawnSync 結果のエラー文言を組み立てる。 */
function errText(r) {
  const stderr = String(r.stderr || '').trim();
  if (stderr) return stderr;
  const stdout = String(r.stdout || '').trim();
  if (stdout) return stdout;
  return (r.error && r.error.message) || 'unknown error';
}

const DOCUMENTATION_EXTENSIONS = Object.freeze(new Set(['.md', '.mdx', '.txt', '.rst', '.adoc']));

function isDocumentationPath(file) {
  if (typeof file !== 'string' || !file.trim()) return false;
  const normalized = file.replaceAll('\\', '/');
  const lower = normalized.toLowerCase();
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  if (/^(?:readme|agents|glossary)(?:\.[^/]*)?$/.test(base)) return true;
  return [...DOCUMENTATION_EXTENSIONS].some((extension) => lower.endsWith(extension));
}

/**
 * PR の差分全体（基底ブランチとの merge base から HEAD まで）が文書だけかを返す。
 * この push でステージしたファイルは見ない。コードを含む PR への文書だけの push を
 * 素通りさせず、申告に失敗した後の再実行（ステージなし）でも同じ判定になるようにするため。
 * 基底ブランチが不明、git が失敗、差分が空のときは、文書だけと判定できないので false。
 */
function isDocumentationOnlyPr({ worktree, env }) {
  const base = String((env && env.GH_MAESTRO_BASE_BRANCH) || '').trim();
  if (!base) return false;
  // --no-renames: コードから文書への改名で、消えた側のパスを判定から落とさない。
  const res = spawnSync('git', [
    '-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', `origin/${base}...HEAD`,
  ], { cwd: worktree, encoding: 'utf8' });
  if (!res || res.error || res.status !== 0) return false;
  const files = String(res.stdout || '').split(/\r?\n/).filter(Boolean);
  return files.length > 0 && files.every(isDocumentationPath);
}

/**
 * push後の申告で必須にする、宣言済みの毎回側層を解決する。
 * テスト結果の読み取り・内容照合は declare-test-result.js に委譲する。
 *
 * @param {{workspace:string, worktree:string, env:object}} params
 * @returns {{ok:true, requiredLayers:string[]}|{ok:false, error:string}}
 */
function resolveRequiredTestLayers({ workspace, worktree, env }, listTestLayersFn = listTestLayers) {
  if (isDocumentationOnlyPr({ worktree, env })) return { ok: true, requiredLayers: [] };

  let listed;
  try {
    listed = listTestLayersFn({ cwd: worktree, workspace, env });
  } catch (error) {
    return { ok: false, error: `宣言されたテスト層を解決できません: ${error.message}` };
  }
  if (!listed || listed.exitCode === 2) {
    return { ok: true, requiredLayers: [] };
  }
  if (listed.exitCode !== 0) {
    return { ok: false, error: `宣言されたテスト層を解決できません: ${listed.stderr || '(no stderr)'}` };
  }

  let parsed;
  try {
    parsed = JSON.parse(String(listed.stdout || ''));
  } catch (error) {
    return { ok: false, error: `宣言されたテスト層のJSONを解釈できません: ${error.message}` };
  }
  if (!parsed || parsed.status !== 'declared' || !Array.isArray(parsed.layers)) {
    return { ok: false, error: '宣言されたテスト層の一覧が不正です' };
  }

  const requiredLayers = parsed.layers
    .filter((layer) => layer && layer.scope === 'full' && typeof layer.name === 'string' && layer.name.trim())
    .map((layer) => layer.name.trim());
  return {
    ok: true,
    requiredLayers: [...new Set(requiredLayers)],
  };
}

/**
 * 収束型の単一入口。終状態に到達するまで各段を「まだ満たされていなければ実行」で進める。
 * 申告段が成功するまで exit 0 を返さない（最重要不変条件）。
 *
 * @param {object} params
 * @param {number|string} params.issue   Issue番号
 * @param {string} [params.workspace]    workspace解決の引数（--workspace の値）
 * @param {string} params.worktree       作業用worktree（git操作の実行ディレクトリ）
 * @param {object} [params.env]          環境変数（createPr の base 解決に使う。既定 process.env）
 * @param {string} [params.declaration] 対象HEADのテスト申告表（PRコメントに投稿。undefined なら投稿しない）
 * @param {object} [deps]                 テスト用の依存注入
 * @param {Function} [deps.declareTestResultFn]
 * @param {Function} [deps.commitContentHashFn]
 * @param {Function} [deps.listTestLayersFn]
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
function pushAndDeclare({ issue, workspace, worktree, env = process.env, declaration }, deps = {}) {
  const declareTestResultFn = deps.declareTestResultFn || declareTestResult;
  const recordCycleEventFn = deps.recordCycleEventFn || recordCycleEvent;
  const listTestLayersFn = deps.listTestLayersFn || listTestLayers;
  const declareDeps = deps.commitContentHashFn
    ? { commitContentHashFn: deps.commitContentHashFn }
    : undefined;
  // テスト実行中は実副作用（git操作・gh操作・投稿）を機械的に拒否する（Issue #202 の構造的対策）。
  // ワーカーenvがテスト配下の子プロセスへ漏れた場合でも、実リポジトリへ誤ってpush/申告されるのを防ぐ。
  if (process.env.NODE_TEST_CONTEXT) {
    return { exitCode: 1, stdout: '', stderr: 'テスト実行中（NODE_TEST_CONTEXT）のため、実際のpush/申告は行いません' };
  }

  const stdoutLines = [];

  // ── 起動時検証（すべて副作用ゼロ。引数不正は exit 1） ──────────────────────────
  const issueNum = parseInt(issue, 10);
  if (isNaN(issueNum) || issueNum <= 0 || String(issueNum) !== String(issue).trim()) {
    return { exitCode: 1, stdout: '', stderr: `--issue は正の整数で指定してください: ${issue}` };
  }
  const ws = resolveWorkspace(workspace);
  if (!ws) {
    return { exitCode: 1, stdout: '', stderr: 'ワークスペースを解決できません（--workspace、GH_MAESTRO_WORKSPACE、またはCWDを確認してください）' };
  }
  if (declaration !== undefined) {
    if (!declaration.trim()) {
      return { exitCode: 1, stdout: '', stderr: '--declaration-file の内容が空です（申告表を書いてから実行してください）' };
    }
  }

  // ── 作業ツリー検証 ─────────────────────────────────────────────────────────────
  // このスクリプトは作業用worktree（cwd）から実行される前提。cwd のブランチ名が ^issue-<N>
  // と一致することを検証し、誤ったディレクトリ・誤ったIssue番号での実行を防ぐ。
  let branch;
  try {
    branch = getCurrentBranch(worktree);
  } catch (e) {
    return { exitCode: 2, stdout: '', stderr: `現在のブランチを特定できません: ${e.message}` };
  }
  if (!branch) {
    return { exitCode: 2, stdout: '', stderr: '現在のブランチを特定できません: detached HEAD です' };
  }
  // ブランチ名規約: worker-exit-hook.js と同じ `issue-<N>-<スラッグ>` 形式（例:
  // issue-374-senior-coder-test-declaration）。スラッグ部分の有無を許容する。
  const branchMatch = /^issue-(\d+)(?:-.*)?$/.exec(branch);
  if (!branchMatch || branchMatch[1] !== String(issueNum)) {
    return { exitCode: 1, stdout: '', stderr: `ブランチ名がIssue番号と一致しません: ブランチ="${branch}"、--issue=${issueNum}（^issue-<N> 形式のブランチ上で実行してください）` };
  }

  // リポジトリ特定
  const repoRes = spawnSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd: ws, encoding: 'utf8' });
  if (repoRes.error || repoRes.status !== 0) {
    return { exitCode: 2, stdout: '', stderr: `リポジトリを特定できません: ${errText(repoRes)}` };
  }
  const repo = String(repoRes.stdout || '').trim();
  if (!repo) {
    return { exitCode: 2, stdout: '', stderr: 'リポジトリ名が空です' };
  }

  // Issueタイトル（コミットメッセージ・新規PRタイトルに使う。決定論的な取得でモデル推論を挟まない）
  const titleRes = spawnSync('gh', ['issue', 'view', String(issueNum), '--json', 'title', '--jq', '.title'], { cwd: ws, encoding: 'utf8' });
  if (titleRes.error || titleRes.status !== 0) {
    return { exitCode: 2, stdout: '', stderr: `Issue #${issueNum} のタイトルを取得できません: ${errText(titleRes)}` };
  }
  const issueTitle = String(titleRes.stdout || '').trim();

  // ── ステージング段（常に実行） ─────────────────────────────────────────────────
  const addRes = spawnSync('git', ['add', '-A'], { cwd: worktree, encoding: 'utf8' });
  if (addRes.error || addRes.status !== 0) {
    return { exitCode: 2, stdout: '', stderr: `git add -A に失敗しました: ${errText(addRes)}` };
  }

  // ステージ済みファイル一覧（出力用。コミット前に記録）
  const nameRes = spawnSync('git', ['diff', '--cached', '--name-only'], { cwd: worktree, encoding: 'utf8' });
  const stagedFiles = nameRes.status === 0
    ? String(nameRes.stdout || '').split(/\r?\n/).filter(Boolean)
    : [];

  // ── コミット段（ステージ済み変更がある場合のみ。空コミットは作らない） ─────────
  const diffRes = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: worktree, encoding: 'utf8' });
  if (diffRes.error || (diffRes.status !== 0 && diffRes.status !== 1)) {
    return { exitCode: 2, stdout: '', stderr: `ステージ状態の確認に失敗しました: ${errText(diffRes)}` };
  }
  const hasStagedChanges = diffRes.status === 1;

  let commitCreated = false;
  if (hasStagedChanges) {
    const commitMsg = `impl(issue-${issueNum}): ${issueTitle}`;
    const commitRes = spawnSync('git', ['commit', '-m', commitMsg], { cwd: worktree, encoding: 'utf8' });
    if (commitRes.error || commitRes.status !== 0) {
      return { exitCode: 2, stdout: '', stderr: `git commit に失敗しました: ${errText(commitRes)}` };
    }
    commitCreated = true;
  }

  // ── 申告表コメントの投稿段（push前。既存PRのみ。--declaration-file 指定時のみ） ──────
  // 既存PRのHEADを進める push の前に、対象HEADの申告表コメントを投稿する。レビューは新しいHEADの
  // push を検出して push 直後に始まりうるため、その時点で申告表が PR に載っている必要がある。
  // PR本文には触れない。失敗はここで止める（リモート未変更）。新規PRは後段（下書きで作成→
  // 申告表投稿→公開）で扱う。
  if (declaration !== undefined) {
    const prePushRes = listPrsByBranch(repo, branch, { state: 'OPEN', json: 'number,url,isDraft,body', cwd: worktree });
    if (prePushRes.error || prePushRes.status !== 0) {
      return { exitCode: 2, stdout: '', stderr: `既存PRの検索に失敗しました（push前）: ${errText(prePushRes)}` };
    }
    const prePushPrs = parsePrListResponse(prePushRes.stdout);
    if (!prePushPrs) {
      return { exitCode: 2, stdout: '', stderr: '既存PRの検索結果のJSON parseに失敗しました（push前）' };
    }
    if (prePushPrs.length > 0 && prePushPrs[0].number) {
      let preSha;
      try {
        preSha = resolveGitHead(worktree);
      } catch (e) {
        return { exitCode: 2, stdout: '', stderr: `HEADの解決に失敗しました（push前）: ${e.message}` };
      }
      const preUpsert = upsertDeclarationComment({
        pr: prePushPrs[0].number, repo, headSha: preSha, table: declaration, cwd: worktree,
      });
      if (!preUpsert.ok) {
        return { exitCode: 2, stdout: '', stderr: `${preUpsert.error}（push前。リモートは未変更）` };
      }
    }
  }

  // ── push段 ─────────────────────────────────────────────────────────────────────
  // worktree作成時（spawn-worker.js 経由）の upstream は origin/<base> に設定されているため、
  // 素の git push（simpleモード）はブランチ名不一致で拒否される。明示的に
  // `git push -u origin <branch>` で押すことで、upstream を自ブランチへ固定しながらpushする。
  const pushRes = spawnSync('git', ['push', '-u', 'origin', branch], { cwd: worktree, encoding: 'utf8' });
  if (pushRes.error || pushRes.status !== 0) {
    const detail = errText(pushRes);
    const hint = /non-fast-forward|\[rejected\]|fetch first/i.test(detail)
      ? '（non-fast-forward: リモートが進んでいます。整合を取ってから再実行してください）'
      : '';
    return { exitCode: 2, stdout: '', stderr: `git push に失敗しました: ${detail}${hint}` };
  }
  // 以降の失敗は「pushは成功したが申告に到達していない」= exit 3（リモートは進んだ）

  // ── SHA解決段 ─────────────────────────────────────────────────────────────────
  let sha;
  try {
    sha = resolveGitHead(worktree);
  } catch (e) {
    return { exitCode: 3, stdout: '', stderr: `HEADの解決に失敗しました: ${e.message}` };
  }

  const requiredLayersResult = resolveRequiredTestLayers({
    workspace: ws,
    worktree,
    env,
  }, listTestLayersFn);
  if (!requiredLayersResult.ok) {
    return { exitCode: 3, stdout: '', stderr: `テスト結果の申告に失敗しました: ${requiredLayersResult.error}` };
  }

  // ── PR段（get-or-create。初回か修正かをコーダーは判定しない） ─────────────────
  const prListRes = listPrsByBranch(repo, branch, {
    state: 'OPEN',
    json: 'number,url,isDraft,body',
    cwd: worktree,
  });
  if (prListRes.error || prListRes.status !== 0) {
    return { exitCode: 3, stdout: '', stderr: `既存PRの検索に失敗しました: ${errText(prListRes)}` };
  }
  let existingPr = null;
  const prs = parsePrListResponse(prListRes.stdout);
  if (!prs) {
    return { exitCode: 3, stdout: '', stderr: '既存PRの検索結果のJSON parseに失敗しました' };
  }
  if (prs.length > 0) {
    existingPr = prs[0];
  }

  let prNumber;
  let prUrl;
  let prAction;
  if (existingPr && existingPr.number) {
    prNumber = existingPr.number;
    prUrl = existingPr.url || '';
    prAction = 'reused';
  } else {
    let createResult;
    try {
      // 申告表を載せるPRは下書きで作り、申告表コメントの投稿後に公開する（下の申告表段）。
      // 申告表を投稿する前に Review Manager（poll-pr は公開済みPRだけを検出する）が始まらないため。
      // 下書きは本スクリプトが作ったことを所有マーカーで示す（後で人間の下書きと区別する）。
      const draftOwned = declaration !== undefined;
      createResult = createPr({
        title: issueTitle,
        body: draftOwned ? `${buildPrBody(issueNum)}\n\n${DRAFT_OWNER_MARKER}` : buildPrBody(issueNum),
        repo, cwd: worktree, env,
        draft: draftOwned,
      });
    } catch (e) {
      return { exitCode: 3, stdout: '', stderr: `PRの作成に失敗しました: ${e.message}` };
    }
    if (createResult.status !== 0) {
      return { exitCode: 3, stdout: '', stderr: `PRの作成に失敗しました: ${createResult.stderr || '(no stderr)'}` };
    }
    const urlText = String(createResult.url || '').trim();
    const urlMatch = /\/pull\/(\d+)$/.exec(urlText);
    prNumber = urlMatch ? urlMatch[1] : '';
    prUrl = urlText;
    prAction = 'created';
    if (prNumber) {
      try {
        recordCycleEventFn(ws, issueNum, 'pr-created', { pr: prNumber });
      } catch { /* best-effort; PR remains authoritative */ }
    }
  }

  // ── 申告表コメント段＋公開段（--declaration-file 指定時のみ。冪等） ──────────────
  // 1. このHEADの申告表コメントを投稿・更新する（push前に投稿済みでも更新する）。
  // 2. このスクリプトが申告表のために下書きで作ったPR（本文に所有マーカーがあるもの）だけを、
  //    このHEADの申告表コメントが確認できた場合に限って公開する。それ以外の下書きには触れない。
  const ownedDraft = prAction === 'created'
    ? declaration !== undefined
    : Boolean(existingPr && existingPr.isDraft && String(existingPr.body || '').includes(DRAFT_OWNER_MARKER));
  if (declaration !== undefined) {
    if (!prNumber) {
      return { exitCode: 3, stdout: '', stderr: 'PR番号を解決できないため申告表を投稿できません（pushは成功。再実行で回復）' };
    }
    const postUpsert = upsertDeclarationComment({
      pr: prNumber, repo, headSha: sha, table: declaration, cwd: worktree,
    });
    if (!postUpsert.ok) {
      return { exitCode: 3, stdout: '', stderr: `${postUpsert.error}（pushは成功。PRは下書きのまま。再実行で回復）` };
    }
  }
  if (ownedDraft) {
    if (declaration === undefined) {
      return { exitCode: 3, stdout: '', stderr: 'このスクリプトが申告表のために作った下書きのPRは、申告表（--declaration-file）を付けて再実行するまで公開しません（pushは成功）' };
    }
    const evidence = readPrDeclarationEvidence({ pr: prNumber, repo, headSha: sha });
    if (evidence.status !== 'present') {
      const why = evidence.status === 'unavailable' ? evidence.reason : 'このHEADの申告表コメントが確認できません';
      return { exitCode: 3, stdout: '', stderr: `PRを公開しません（${why}。PRは下書きのまま。再実行で回復）` };
    }
    const readyRes = markPrReady({ repo, prNumber, cwd: worktree });
    if (readyRes.error || readyRes.status !== 0) {
      return { exitCode: 3, stdout: '', stderr: `PRを公開できません（pushは成功。PRは下書きのまま。再実行で回復）: ${errText(readyRes)}` };
    }
  }

  // ── 申告段（これが成功するまで exit 0 を返さない） ───────────────────────────
  const declResult = declareTestResultFn({
    pr: prNumber,
    headSha: sha,
    repo,
    workspace: ws,
    worktree,
    requiredLayers: requiredLayersResult.requiredLayers,
    requireLintResult: requiredLayersResult.requiredLayers.length > 0,
    requireTypecheckResult: requiredLayersResult.requiredLayers.length > 0,
  }, declareDeps);
  if (!declResult.ok) {
    return { exitCode: 3, stdout: '', stderr: `テスト結果の申告に失敗しました: ${declResult.error}` };
  }

  // ── 出力 ───────────────────────────────────────────────────────────────────────
  stdoutLines.push(`ブランチ: ${branch}`);
  stdoutLines.push(commitCreated
    ? `コミット: ${sha}（新規作成）`
    : 'コミット: なし（ステージ済み変更が無いため、コミットは作成されませんでした）');
  stdoutLines.push(`PR: #${prNumber}（${prAction === 'created' ? '新規作成' : '既存を使用'}） ${prUrl}`);
  stdoutLines.push(`申告: ${declResult.url || ''}（対象コミット ${sha}）`);
  stdoutLines.push(`テスト証跡: ${declResult.provenance || 'unknown'} / ${declResult.scope || 'unknown'}`);
  if (stagedFiles.length > 0) {
    stdoutLines.push('コミット対象ファイル:');
    for (const f of stagedFiles) stdoutLines.push(`  ${f}`);
  }

  return { exitCode: 0, stdout: stdoutLines.join('\n'), stderr: '' };
}

// ── CLI エントリポイント ─────────────────────────────────────────────────────────

function main(argv) {
  let values;
  try {
    ({ values } = parseFlags(argv, SPEC));
  } catch (err) {
    if (err.name !== 'ArgsValidationError') throw err;
    if (err.helpRequested) {
      return { exitCode: 0, stdout: USAGE };
    }
    return { exitCode: 1, stderr: `push-and-declare: ${err.errors.map(e => e.message).join('\n')}\n${USAGE}` };
  }

  if (values['--help'] || values['-h']) {
    return { exitCode: 0, stdout: USAGE };
  }

  // 申告表は副作用より前に読む（読めない・不正な入力は副作用ゼロで exit 1）。
  let declaration;
  const declarationFile = values['--declaration-file'];
  if (declarationFile !== undefined) {
    try {
      declaration = fs.readFileSync(declarationFile, 'utf8');
    } catch (err) {
      return { exitCode: 1, stdout: '', stderr: `--declaration-file を読めません: ${err.message}` };
    }
  }

  // resolveWorkspace が --workspace > GH_MAESTRO_WORKSPACE > CWD探索の順で解決する。
  const workspace = values['--workspace'];
  const result = pushAndDeclare({
    issue: values['--issue'],
    workspace,
    worktree: process.cwd(),
    env: process.env,
    declaration,
  });
  return result;
}

module.exports = { USAGE, SPEC, AUTO_CLOSE_KEYWORD_RE, buildPrBody, pushAndDeclare, main };

if (require.main === module) {
  const result = main(process.argv.slice(2));
  if (result.stdout) console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  process.exit(result.exitCode);
}
