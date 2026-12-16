'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  readTestResultArtifact,
  testResultPath,
  writeTestResultLayer,
} = require('../scripts/shared/test-result');
const { workspaceRuntimeDir } = require('../scripts/shared/storage-layout');
const { listTestLayers } = require('../scripts/run-tests');
const { createTempDirScope } = require('../scripts/shared/temp-directory');

const RUN_TESTS = path.join(__dirname, '..', 'scripts', 'run-tests.js');

// push-and-declare.js は「ステージング・コミット・push・PR取得/作成・テスト結果申告」を
// 一つの操作にまとめた収束型の単一入口（Issue #374）。テストは child-process.js の
// spawnSync をモックし、実プロセス（git / gh）を0個spawnする
//
//
// モックするのは child-process.spawnSync の1点だけ。createPr（gh-create-pr.js）と
// declareTestResult（declare-test-result.js）は依存注入せず実物を通し、argvと実際の受理を
// 一緒に固定する（.claude/rules/test-child-process-argv-boundary.md: 子プロセス境界のargvを
// 注入モックで飛ばしたままにしない）。テスト結果は push 側へ数値を渡さず、
// runner成果物が無い場合の unknown 縮退も実経路で確認する。Issue #577 の回帰テストだけは、
// 隔離した一時fixtureで実際の run-tests.js CLIも起動する（push/ghの外部副作用は引き続き
// child-process.jsのモックで遮断する）。
//
// pushAndDeclare の NODE_TEST_CONTEXT ガードは「テスト実行中の外部副作用（git操作・gh操作・
// 投稿）を機械的に拒否する」構造的対策（Issue #202）。ガード自体の動作は「NODE_TEST_CONTEXT
// 設定時はブロックされる」テストで明示的に確認し、実経路の検証はガードを一時除去する
// （withGuardBypassed。実行時限定で、モジュール読み込み時に除去しない）。
//
// 注: モジュール読み込み時に NODE_TEST_CONTEXT を除去してはいけない（node --test は
// ファイル読み込み時点でこの環境変数の状態を見て子プロセス分離するか決めるため、
// 読み込み時の除去は集計数を壊す。Issue #269）。

const pushAndDeclarePath = require.resolve('../scripts/push-and-declare');

// spawnSync をキャプチャして再ロードが必要なモジュール（spawnSync を load 時に捕捉する）。
// child-process.js 自体は require.cache にモックを挿入して制御するためこの一覧に含めない
// （含めると挿入したモックが delete で消える）。
const SPAWN_CAPTURING_MODULES = [
  '../scripts/push-and-declare',
  '../scripts/run-tests',
  '../scripts/gh-create-pr',
  '../scripts/declare-test-result',
  '../scripts/shared/git-head',
  '../scripts/shared/git-branch',
  '../scripts/shared/gh-pr',
  '../scripts/shared/gh-comments',
  '../scripts/shared/pr-declaration',
];

/**
 * child-process.js の spawnSync をモックした状態で push-and-declare.js を再ロードする。
 * @param {Function} spawnSyncImpl (cmd, args, opts, callIndex) => result
 */
function loadModule(spawnSyncImpl) {
  const calls = [];
  let callIndex = 0;
  const fakeSpawnSync = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const impl = spawnSyncImpl ? spawnSyncImpl(cmd, args, opts, callIndex) : { status: 0, stdout: '' };
    callIndex++;
    return impl;
  };

  const childProcessPath = require.resolve('../scripts/shared/child-process');
  delete require.cache[childProcessPath];
  require.cache[childProcessPath] = {
    id: childProcessPath,
    filename: childProcessPath,
    loaded: true,
    exports: {
      spawn: () => { throw new Error('spawn should not be called in this test'); },
      spawnSync: fakeSpawnSync,
      execSync: () => '',
    },
  };

  for (const mod of SPAWN_CAPTURING_MODULES) {
    delete require.cache[require.resolve(mod)];
  }
  const mod = require(pushAndDeclarePath);

  // 既存の収束テストは宣言なしworkspaceの挙動を対象にする。実際の宣言解決を
  // 検証するケースだけ、呼び出し時に listTestLayersFn を明示して実装を通す。
  const originalPushAndDeclare = mod.pushAndDeclare;
  mod.pushAndDeclare = (params, deps = {}) => originalPushAndDeclare(params, {
    listTestLayersFn: () => ({ exitCode: 2, stdout: '{"status":"missing","layers":[]}\n', stderr: '' }),
    ...deps,
  });

  delete require.cache[childProcessPath];
  return { mod, calls };
}

/**
 * createPr / pushAndDeclare の NODE_TEST_CONTEXT ガード（実副作用の機械的拒否）を、
 * このコールバック内だけで除去する。実行時に限定する理由はヘッダーコメント参照。
 */
function withGuardBypassed(fn) {
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = saved;
  }
}

const tempDirScope = createTempDirScope();

test.after(() => tempDirScope.cleanup());

/** 一時ワークスペースのパスを作り、ファイル終了時に共有スコープで回収する。 */
function tempWorkspace() {
  return tempDirScope.mkdtemp('ghm-pad-test-');
}

function runGit(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result;
}

function cleanChildEnv(overrides = {}) {
  const env = { ...process.env, ...overrides };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function clearTestArtifact(workspace) {
  try { fs.rmSync(testResultPath(workspace), { force: true }); } catch {}
  try { fs.rmSync(workspaceRuntimeDir(workspace), { recursive: true, force: true }); } catch {}
}

function createRunTestsDeclarationFixture() {
  const mainWorkspace = tempWorkspace();
  const worktree = tempWorkspace();
  const markerWorkspace = tempWorkspace();
  const runnerMarker = path.join(markerWorkspace, 'runner.log');
  const lintMarker = path.join(markerWorkspace, 'lint.log');
  const runnerSource = (label) => `
const fs = require('fs');
fs.appendFileSync(process.env.RUNNER_MARKER, ${JSON.stringify(label)} + '\\n', 'utf8');
process.stdout.write('# tests 1\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n');
`.trimStart();
  const lintSource = (label) => `
const fs = require('fs');
fs.appendFileSync(process.env.LINT_MARKER, ${JSON.stringify(label)} + '\\n', 'utf8');
process.stdout.write('[]');
`.trimStart();

  writeTestLayerConfig(mainWorkspace, {
    full: {
      scope: 'full',
      command: [process.execPath, 'runner.js'],
    },
  });
  fs.writeFileSync(path.join(mainWorkspace, 'runner.js'), runnerSource('main-workspace'), 'utf8');
  fs.writeFileSync(path.join(worktree, 'runner.js'), runnerSource('execution-worktree'), 'utf8');
  for (const [workspace, label] of [[mainWorkspace, 'main-workspace'], [worktree, 'execution-worktree']]) {
    fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({
      scripts: { lint: 'node lint-runner.js' },
    }, null, 2), 'utf8');
    fs.writeFileSync(path.join(workspace, 'lint-runner.js'), lintSource(label), 'utf8');
    runGit(workspace, ['init', '-q']);
    runGit(workspace, ['config', 'user.email', 'test@example.invalid']);
    runGit(workspace, ['config', 'user.name', 'gh-maestro test']);
    runGit(workspace, ['add', '-A']);
    runGit(workspace, ['commit', '-qm', 'fixture']);
  }

  return { mainWorkspace, worktree, runnerMarker, lintMarker };
}

function runCoderFull({ mainWorkspace, worktree, runnerMarker, lintMarker }, explicitWorkspace) {
  const args = [RUN_TESTS];
  if (explicitWorkspace) args.push('--workspace', mainWorkspace);
  args.push('full');
  return spawnSync(process.execPath, args, {
    cwd: worktree,
    env: cleanChildEnv({
      GH_MAESTRO_WORKSPACE: mainWorkspace,
      RUNNER_MARKER: runnerMarker,
      LINT_MARKER: lintMarker,
    }),
    encoding: 'utf8',
  });
}

function writeTestLayerConfig(workspace, layers = {
  full: { scope: 'full', command: ['test-runner'] },
}) {
  const configDir = path.join(workspace, '.gh-maestro');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ test: { layers } }), 'utf8');
}

function writeAggregateResult(workspace, {
  fail = 0,
  contentHash = CONTENT_HASH,
  lintOutcome = 'pass',
  lintFindingCount = 0,
} = {}) {
  writeTestResultLayer(workspace, {
        layer: 'full',
        scope: 'full',
        status: 'complete',
        outcome: fail === 0 ? 'pass' : 'fail',
        command: 'npm test',
        recordedAt: '2026-08-29T00:00:00.000Z',
        testedHead: SHA,
        tests: 12,
        pass: 12 - fail,
        fail,
        cancelled: 0,
        skipped: 0,
        todo: 0,
        testedContentHash: contentHash,
  }, {
      lint: {
        status: 'complete', outcome: lintOutcome, findingCount: lintFindingCount,
        command: 'npm run lint', recordedAt: '2026-08-29T00:00:00.000Z', testedHead: SHA, testedContentHash: contentHash,
      },
      typecheck: { status: 'undefined', command: 'npm run typecheck', recordedAt: '2026-08-29T00:00:00.000Z', testedHead: SHA, testedContentHash: contentHash },
  });
}

const SHA = '0123456789abcdef0123456789abcdef01234567'; // 40桁の16進数
const CONTENT_HASH = 'a'.repeat(64);
const BRANCH = 'issue-374-senior-coder-test-declaration';
const REPO = 'owner/repo';
const TITLE = '修正pushのたびにテスト結果の申告を既定で行えるようにする';
const PR_URL = 'https://github.com/owner/repo/pull/5';
const DECL_URL = 'https://github.com/owner/repo/pull/5#issuecomment-1';

/** ハンドラ群から、呼ばれた cmd/args に応じて結果を返す dispatcher を作る。 */
function dispatcher(handlers) {
  return (cmd, args, opts, callIndex) => {
    for (const h of handlers) {
      if (h.matches({ cmd, args })) {
        return typeof h.result === 'function' ? h.result({ cmd, args, opts, callIndex }) : h.result;
      }
    }
    // 想定外の呼び出しは失敗させる（黙って成功と解釈しない）
    return { status: 2, stdout: '', stderr: `unexpected spawnSync: ${cmd} ${args.join(' ')}` };
  };
}

const m = {
  branch: () => ({ cmd, args }) => cmd === 'git' && args[0] === 'branch' && args[1] === '--show-current',
  repoView: () => ({ cmd, args }) => cmd === 'gh' && args[0] === 'repo' && args[1] === 'view',
  issueTitle: () => ({ cmd, args }) => cmd === 'gh' && args[0] === 'issue' && args[1] === 'view',
  add: () => ({ cmd, args }) => cmd === 'git' && args[0] === 'add',
  nameOnly: () => ({ cmd, args }) => cmd === 'git' && args[0] === 'diff' && args[1] === '--cached' && args[2] === '--name-only',
  quietDiff: () => ({ cmd, args }) => cmd === 'git' && args[0] === 'diff' && args[1] === '--cached' && args[2] === '--quiet',
  commit: () => ({ cmd, args }) => cmd === 'git' && args[0] === 'commit',
  push: () => ({ cmd, args }) => cmd === 'git' && args[0] === 'push',
  head: () => ({ cmd, args }) => cmd === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD',
  prList: () => ({ cmd, args }) => cmd === 'gh' && args[0] === 'pr' && args[1] === 'list',
  prCreate: () => ({ cmd, args }) => cmd === 'gh' && args[0] === 'pr' && args[1] === 'create',
  commentList: () => ({ cmd, args }) => cmd === 'gh' && args[0] === 'api' && args[1] === '--method' && args[2] === 'GET',
  commentCreate: () => ({ cmd, args }) => cmd === 'gh' && args[0] === 'api' && args[1] === `repos/${REPO}/issues/${'5'}/comments` && args[2] === '-X' && args[3] === 'POST' && args[4] === '-F' && args[5] === 'body=@-',
  commentUpdate: () => ({ cmd, args }) => cmd === 'gh' && args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/.test(args[1] || '') && args[2] === '-X' && args[3] === 'PATCH' && args[4] === '-F' && args[5] === 'body=@-',
};

/** 変更あり → コミット → push → PR新規作成 → 申告 のフルパス用ハンドラ。 */
function fullPathHandlers(overrides = {}) {
  return [
    { matches: m.branch(), result: { status: 0, stdout: BRANCH + '\n' } },
    { matches: m.repoView(), result: { status: 0, stdout: REPO + '\n' } },
    { matches: m.issueTitle(), result: { status: 0, stdout: TITLE + '\n' } },
    { matches: m.add(), result: { status: 0, stdout: '' } },
    { matches: m.nameOnly(), result: overrides.nameOnly || { status: 0, stdout: 'a.js\nb.js\n' } },
    // quietDiff: 既定は status 1（ステージ済み変更あり）。overrides.quietDiff で変更なしを注入できる
    { matches: m.quietDiff(), result: overrides.quietDiff || { status: 1, stdout: '' } },
    { matches: m.commit(), result: { status: 0, stdout: '' } },
    { matches: m.push(), result: overrides.push || { status: 0, stdout: '' } },
    { matches: m.head(), result: overrides.head || { status: 0, stdout: SHA + '\n' } },
    { matches: m.prList(), result: overrides.prList || { status: 0, stdout: '[]' } }, // 既存PRなし
    { matches: m.prCreate(), result: overrides.prCreate || { status: 0, stdout: PR_URL + '\n' } },
    { matches: m.commentList(), result: overrides.commentList || { status: 0, stdout: '[]' } },
    { matches: m.commentCreate(), result: overrides.commentCreate || { status: 0, stdout: `{"html_url":"${DECL_URL}"}` } },
  ];
}

test('Issue #577: coder手順のrun-tests後にpush-and-declareがfullとlintを受理する', () => {
  const fixture = createRunTestsDeclarationFixture();
  const executionHead = String(runGit(fixture.worktree, ['rev-parse', 'HEAD']).stdout).trim();
  const savedWorkspace = process.env.GH_MAESTRO_WORKSPACE;
  process.env.GH_MAESTRO_WORKSPACE = fixture.mainWorkspace;

  try {
    for (const explicitWorkspace of [true, false]) {
      fs.rmSync(fixture.runnerMarker, { force: true });
      fs.rmSync(fixture.lintMarker, { force: true });
      clearTestArtifact(fixture.worktree);

      const runResult = runCoderFull(fixture, explicitWorkspace);
      assert.equal(
        runResult.status,
        0,
        `${explicitWorkspace ? '--workspace指定' : '省略'}のrun-tests.jsが失敗しました: ${runResult.stderr}`,
      );
      assert.deepEqual(
        fs.readFileSync(fixture.runnerMarker, 'utf8').trim().split(/\r?\n/),
        ['execution-worktree'],
      );
      assert.deepEqual(
        fs.readFileSync(fixture.lintMarker, 'utf8').trim().split(/\r?\n/),
        ['execution-worktree'],
      );

      const artifact = readTestResultArtifact(fixture.worktree);
      assert.equal(artifact.ok, true);
      assert.equal(artifact.result.layers.full.status, 'complete');
      assert.equal(artifact.result.layers.full.outcome, 'pass');
      assert.equal(artifact.result.layers.full.testedHead, executionHead);
      assert.equal(artifact.result.lint.status, 'complete');
      assert.equal(artifact.result.lint.outcome, 'pass');
      assert.equal(artifact.result.lint.findingCount, 0);
      assert.equal(artifact.result.lint.testedHead, executionHead);

      const { mod, calls } = loadModule(dispatcher(fullPathHandlers({
        head: { status: 0, stdout: `${executionHead}\n` },
      })));
      const declaration = withGuardBypassed(() => mod.pushAndDeclare({
        issue: 374,
        workspace: explicitWorkspace ? fixture.mainWorkspace : undefined,
        worktree: fixture.worktree,
        env: {
          GH_MAESTRO_WORKSPACE: fixture.mainWorkspace,
          GH_MAESTRO_BASE_BRANCH: 'dev',
        },
      }, {
        listTestLayersFn: listTestLayers,
        commitContentHashFn: () => artifact.result.layers.full.testedContentHash,
      }));

      assert.equal(
        declaration.exitCode,
        0,
        `${explicitWorkspace ? '--workspace指定' : '省略'}のpush-and-declareが失敗しました: ${declaration.stderr}`,
      );
      const comment = call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'api' && args[4] === '-F' && args[5] === 'body=@-');
      assert.ok(comment, 'full/lintの申告コメントが投稿される');
      assert.match(comment.opts.input, /\*\*結果\*\*: pass/);
      assert.match(comment.opts.input, /\*\*lint\*\*: pass \(findings: 0\)/);
      assert.match(comment.opts.input, /\*\*full\*\*: pass/);
    }
  } finally {
    if (savedWorkspace === undefined) delete process.env.GH_MAESTRO_WORKSPACE;
    else process.env.GH_MAESTRO_WORKSPACE = savedWorkspace;
    clearTestArtifact(fixture.mainWorkspace);
    clearTestArtifact(fixture.worktree);
    fs.rmSync(fixture.runnerMarker, { force: true });
    fs.rmSync(fixture.lintMarker, { force: true });
  }
});

/** 再実行（同じ状態での2回目）を検証するためのステートフルなハンドラ群。
 *  1回目の実行の副作用（コミット済み・PR作成済み・申告コメント投稿済み）を state に残し、
 *  2回目の実行が同じ状態から収束する（新たなコミットを作らない・PRを再利用する・申告を
 *  更新する）ことを再現する。実リポジトリでは 2回目の git add -A は何もステージせず、
 *  quietDiff が status 0（変更なし）になることに対応する。 */
function statefulHandlers(initial = {}) {
  const state = {
    changesPending: true,          // git diff --cached --quiet が status 1（変更あり）か
    pr: null,                      // 既存PR（get-or-create の再利用判定）
    comments: [],                  // 申告コメント一覧（declareTestResult の更新判定）
    nextCommentId: 1,
    declListFailuresRemaining: 0,  // 申告コメント一覧取得を一時的に失敗させる残回数（回復経路の検証用）
    ...initial,
  };
  const handlers = [
    { matches: m.branch(), result: { status: 0, stdout: BRANCH + '\n' } },
    { matches: m.repoView(), result: { status: 0, stdout: REPO + '\n' } },
    { matches: m.issueTitle(), result: { status: 0, stdout: TITLE + '\n' } },
    { matches: m.add(), result: { status: 0, stdout: '' } },
    { matches: m.nameOnly(), result: () => state.changesPending ? { status: 0, stdout: 'a.js\nb.js\n' } : { status: 0, stdout: '' } },
    { matches: m.quietDiff(), result: () => ({ status: state.changesPending ? 1 : 0, stdout: '' }) },
    { matches: m.commit(), result: () => { state.changesPending = false; return { status: 0, stdout: '' }; } },
    { matches: m.push(), result: () => ({ status: 0, stdout: '' }) },
    { matches: m.head(), result: { status: 0, stdout: SHA + '\n' } },
    { matches: m.prList(), result: () => state.pr ? { status: 0, stdout: JSON.stringify([state.pr]) } : { status: 0, stdout: '[]' } },
    { matches: m.prCreate(), result: () => {
        state.pr = { number: 5, url: PR_URL };
        return { status: 0, stdout: PR_URL + '\n' };
      } },
    { matches: m.commentList(), result: () => {
        if (state.declListFailuresRemaining > 0) {
          state.declListFailuresRemaining--;
          return { status: 1, stdout: '', stderr: 'gh api failed (transient)' };
        }
        return { status: 0, stdout: JSON.stringify(state.comments) };
      } },
    { matches: m.commentCreate(), result: (c) => {
        const id = state.nextCommentId++;
        const htmlUrl = `https://github.com/owner/repo/pull/5#issuecomment-${id}`;
        const body = String((c.opts && c.opts.input) || '');
        state.comments.push({ id, body, html_url: htmlUrl });
        return { status: 0, stdout: JSON.stringify({ html_url: htmlUrl }) };
      } },
    { matches: m.commentUpdate(), result: (c) => {
        const last = state.comments[state.comments.length - 1];
        if (c.opts && c.opts.input !== undefined) last.body = String(c.opts.input);
        return { status: 0, stdout: JSON.stringify({ html_url: last.html_url }) };
      } },
  ];
  return { state, handlers };
}

function call(calls, predicate) {
  return calls.find(c => predicate(c.cmd, c.args));
}

// ── buildPrBody / 自動クローズガード（制約11） ─────────────────────────────────

test('buildPrBody: 関連Issue参照に留め、マージ時自動クローズキーワードを含まない', () => {
  const { mod } = loadModule();
  const body = mod.buildPrBody(374);
  assert.equal(body, '関連Issue: #374');
  // 機械生成する本文が自動クローズキーワードを含まないこと（Issueクローズは finalize-issue.js のみ）
  assert.doesNotMatch(body, mod.AUTO_CLOSE_KEYWORD_RE);
});

test('AUTO_CLOSE_KEYWORD_RE: close/fix/resolve + #番号 を実際に検出する（ガードが空虚でない）', () => {
  const { mod } = loadModule();
  for (const bad of ['Closes #374', 'fixes #374', 'Resolved #374', 'close #374']) {
    assert.match(bad, mod.AUTO_CLOSE_KEYWORD_RE, `自動クローズキーワードを見逃す: ${bad}`);
  }
  assert.doesNotMatch('関連Issue: #374', mod.AUTO_CLOSE_KEYWORD_RE);
  assert.doesNotMatch('ref #374', mod.AUTO_CLOSE_KEYWORD_RE);
});

// ── 収束の各段 ────────────────────────────────────────────────────────────────

test('収束: 変更あり→コミット→push→PR新規作成→申告で exit 0', () => {
  const { mod, calls } = loadModule(dispatcher(fullPathHandlers()));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  // コミットメッセージは定型（モデル推論を挟まない）
  const commitCall = call(calls, (cmd, args) => cmd === 'git' && args[0] === 'commit');
  assert.deepEqual(commitCall.args, ['commit', '-m', `impl(issue-374): ${TITLE}`]);
  // pushは upstream を明示して押す
  const pushCall = call(calls, (cmd, args) => cmd === 'git' && args[0] === 'push');
  assert.deepEqual(pushCall.args, ['push', '-u', 'origin', BRANCH]);
  // PRは get-or-create: 既存が無いので createPr を呼ぶ
  const prCreateCall = call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'pr' && args[1] === 'create');
  assert.ok(prCreateCall, 'createPr（gh pr create）が呼ばれるべき');
  assert.ok(prCreateCall.args.includes('--title'));
  assert.ok(prCreateCall.args.includes(TITLE));
  assert.ok(prCreateCall.args.includes('--body'));
  assert.ok(prCreateCall.args.includes('関連Issue: #374'));
  assert.ok(prCreateCall.args.includes('--repo'));
  assert.ok(prCreateCall.args.includes(REPO));
  // 出力にファイル一覧・コミットSHA・PR番号・申告の所在・新規作成の別を含む
  assert.match(result.stdout, /ブランチ: issue-374-senior-coder-test-declaration/);
  assert.match(result.stdout, /コミット: 0123456789/);
  assert.match(result.stdout, /PR: #5（新規作成）/);
  assert.match(result.stdout, /申告: https:\/\/github.com\/owner\/repo\/pull\/5#issuecomment-1/);
  assert.match(result.stdout, /テスト証跡: unknown \/ unknown/);
  assert.match(result.stdout, /コミット対象ファイル:/);
  assert.match(result.stdout, /  a\.js/);
  assert.match(result.stdout, /  b\.js/);
});

test('収束: 破損した成果物でも unknown 申告まで到達し、push/PRを止めない', () => {
  const { mod, calls } = loadModule(dispatcher(fullPathHandlers()));
  const ws = tempWorkspace();
  const resultPath = testResultPath(ws);
  fs.mkdirSync(path.dirname(resultPath), { recursive: true });
  fs.writeFileSync(resultPath, '{not-json', 'utf8');

  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: ws, env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  assert.ok(call(calls, (cmd, args) => cmd === 'git' && args[0] === 'push'));
  assert.equal(
    calls.some(({ cmd }) => cmd === process.execPath),
    false,
    '成果物が壊れていてもテストrunnerを補完実行しない',
  );
  const createCall = call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'api' && args[4] === '-F' && args[5] === 'body=@-');
  assert.ok(createCall, '破損成果物でも申告コメントを投稿する');
  assert.match(createCall.opts.input, /結果.*unknown/);
  assert.match(result.stdout, /テスト証跡: unknown \/ unknown/);
});

test('収束: 成果物が無い場合もunknown申告だけを行い、テストrunnerを起動しない', () => {
  const { mod, calls } = loadModule(dispatcher(fullPathHandlers()));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: ws, env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  assert.equal(calls.some(({ cmd }) => cmd === process.execPath), false);
  const createCall = call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'api' && args[4] === '-F' && args[5] === 'body=@-');
  assert.ok(createCall);
  assert.match(createCall.opts.input, /結果.*unknown/);
});

test('収束: 宣言済みfull層の成果物が無い場合はpush後にexit 3で申告を拒否する', () => {
  const { mod, calls } = loadModule(dispatcher(fullPathHandlers()));
  const ws = tempWorkspace();
  writeTestLayerConfig(ws);

  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: ws, env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }, { listTestLayersFn: listTestLayers }));

  assert.equal(result.exitCode, 3, `stderr: ${result.stderr}`);
  assert.match(result.stderr, /必須テスト層の結果が揃っていません.*full/);
  assert.ok(call(calls, (cmd, args) => cmd === 'git' && args[0] === 'push'), '成果物が無くてもpushは完了する');
  assert.equal(
    calls.some(({ cmd, args }) => cmd === 'gh' && args[0] === 'api' && args[2] === '-f'),
    false,
    '不足した成果物をunknownとして申告しない',
  );
});

// PR の差分全体（origin/<base>...HEAD）の応答を注入する。
function prDiffHandler(files) {
  return {
    matches: ({ cmd, args }) => cmd === 'git' && args.includes('diff') && args.includes('origin/dev...HEAD'),
    result: { status: 0, stdout: files.map(file => `${file}\n`).join('') },
  };
}

function declarationComment(calls) {
  return call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'api' && args[4] === '-F' && args[5] === 'body=@-');
}

test('収束: PRの差分が文書だけなら、成果物なしでもunknownを申告してexit 0', () => {
  const { mod, calls } = loadModule(dispatcher([prDiffHandler(['README.md']), ...fullPathHandlers()]));
  const ws = tempWorkspace();
  writeTestLayerConfig(ws);

  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: ws, env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }, { listTestLayersFn: listTestLayers }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  assert.match(declarationComment(calls).opts.input, /結果.*unknown/);
});

test('収束: PRの差分が文書だけなら、ステージするものが無い再実行でもexit 0で回復する', () => {
  const { mod, calls } = loadModule(dispatcher([prDiffHandler(['README.md']), ...fullPathHandlers({
    nameOnly: { status: 0, stdout: '' },
    quietDiff: { status: 0, stdout: '' },
  })]));
  const ws = tempWorkspace();
  writeTestLayerConfig(ws);

  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: ws, env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }, { listTestLayersFn: listTestLayers }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  assert.ok(declarationComment(calls));
});

test('収束: コードを含むPRでは、今回のpushが文書だけでも必須層の欠落をexit 3で拒否する', () => {
  const { mod, calls } = loadModule(dispatcher([prDiffHandler(['README.md', 'scripts/a.js']), ...fullPathHandlers({
    nameOnly: { status: 0, stdout: 'README.md\n' },
  })]));
  const ws = tempWorkspace();
  writeTestLayerConfig(ws);

  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: ws, env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }, { listTestLayersFn: listTestLayers }));

  assert.equal(result.exitCode, 3, `stderr: ${result.stderr}`);
  assert.match(result.stderr, /必須テスト層の結果が揃っていません.*full/);
  assert.equal(declarationComment(calls), undefined);
});

test('収束: 文書だけのPRでも、内容の違う成果物のpassは載せずcontent-mismatchのunknownとして申告する', () => {
  const { mod, calls } = loadModule(dispatcher([prDiffHandler(['README.md']), ...fullPathHandlers()]));
  const ws = tempWorkspace();
  writeTestLayerConfig(ws);
  writeAggregateResult(ws, { contentHash: CONTENT_HASH });

  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: ws, env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }, {
    commitContentHashFn: () => 'b'.repeat(64),
    listTestLayersFn: listTestLayers,
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  assert.match(declarationComment(calls).opts.input, /full\*\*: unknown.*content-mismatch/);
});

test('収束: 基底ブランチが分からなければ、文書だけのPRとして扱わずexit 3で拒否する', () => {
  const { mod } = loadModule(dispatcher([prDiffHandler(['README.md']), ...fullPathHandlers({
    prList: { status: 0, stdout: JSON.stringify([{ number: 5, url: PR_URL }]) },
  })]));
  const ws = tempWorkspace();
  writeTestLayerConfig(ws);

  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: ws, env: {},
  }, { listTestLayersFn: listTestLayers }));

  assert.equal(result.exitCode, 3, `stderr: ${result.stderr}`);
  assert.match(result.stderr, /必須テスト層の結果が揃っていません.*full/);
});

for (const [name, lintHash, expectedExit] of [
  ['内容が一致すれば申告する', CONTENT_HASH, 0],
  ['内容が違えば再実行を促して拒否する', 'b'.repeat(64), 3],
]) {
  test(`収束: lint未定義の記録は、${name}`, () => {
    const { mod, calls } = loadModule(dispatcher(fullPathHandlers()));
    const ws = tempWorkspace();
    writeTestLayerConfig(ws);
    const recordedAt = '2026-08-29T00:00:00.000Z';
    writeTestResultLayer(ws, {
      layer: 'full', scope: 'full', status: 'complete', outcome: 'pass',
      command: 'npm test', recordedAt, testedHead: SHA, testedContentHash: CONTENT_HASH,
    }, {
      lint: { status: 'undefined', command: 'npm run lint', recordedAt, testedContentHash: lintHash },
      typecheck: { status: 'undefined', command: 'npm run typecheck', recordedAt, testedContentHash: CONTENT_HASH },
    });

    const result = withGuardBypassed(() => mod.pushAndDeclare({
      issue: 374, workspace: ws, worktree: ws, env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    }, { commitContentHashFn: () => CONTENT_HASH, listTestLayersFn: listTestLayers }));

    assert.equal(result.exitCode, expectedExit, `stderr: ${result.stderr}`);
    if (expectedExit === 0) assert.match(declarationComment(calls).opts.input, /lint\*\*: undefined/);
    else assert.match(result.stderr, /content-mismatch/);
  });
}

test('収束: 宣言済みfull層のcompleteなfail結果は既存照合を通過して申告する', () => {
  const { mod, calls } = loadModule(dispatcher(fullPathHandlers()));
  const ws = tempWorkspace();
  writeTestLayerConfig(ws);
  writeAggregateResult(ws, { fail: 3, contentHash: CONTENT_HASH });

  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: ws, env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }, { commitContentHashFn: () => CONTENT_HASH, listTestLayersFn: listTestLayers }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  const createCall = call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'api' && args[4] === '-F' && args[5] === 'body=@-');
  assert.ok(createCall, '既存の内容照合を通過した結果を申告する');
  assert.match(createCall.opts.input, /結果[\s\S]*full\*\*: fail \(fail: 3, pass: 9\)/);
});

test('収束: ステージ済み変更が無ければ空コミットを作らず、コミット段をスキップして push→申告で exit 0', () => {
  // quietDiff が status 0（ステージ済み変更なし）→ コミットを呼ばない
  const handlers = fullPathHandlers({ quietDiff: { status: 0, stdout: '' } });
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  const commitCall = call(calls, (cmd, args) => cmd === 'git' && args[0] === 'commit');
  assert.equal(commitCall, undefined, '変更なしでは空コミットを作らない');
  assert.match(result.stdout, /コミット: なし（ステージ済み変更が無いため、コミットは作成されませんでした）/);
  // pushと申告は実行される（前回pushし損ねたコミットの積み残しもここで載る）
  assert.ok(call(calls, (cmd, args) => cmd === 'git' && args[0] === 'push'));
  assert.ok(call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'api'));
});

test('収束: 既存PRがあれば再利用し、createPr（gh pr create）を呼ばない', () => {
  const handlers = fullPathHandlers({
    prList: { status: 0, stdout: JSON.stringify([{ number: 5, url: PR_URL }]) },
  });
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  const prCreateCall = call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'pr' && args[1] === 'create');
  assert.equal(prCreateCall, undefined, '既存PRがある場合は gh pr create を呼ばない');
  assert.match(result.stdout, /PR: #5（既存を使用）/);
});

// ── 同じ状態での再実行（回復・冪等性） ────────────────────────────────────────
// 受け入れ条件の中核: 「pushは成功したが申告だけ失敗した（exit 3）」状態から、同じコマンドの
// 再実行だけで収束すること。同じ状態に対して2回実行しても新たなコミットが作られず、申告が
// 壊れないこと。1回目の実行と同一のモジュール・同一の呼び出し記録・同一のPR/HEAD/コメント
// 状態（ステートフルモック）を引き継いだ2回目を実行して検証する。

test('再実行で回復: 申告失敗（exit 3）の状態から同じコマンドの再実行だけで収束する', () => {
  const { state, handlers } = statefulHandlers({ declListFailuresRemaining: 1 });
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const opts = { issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' } };

  // 1回目: pushは成功したが申告のコメント一覧取得が一時的に失敗 → exit 3（リモートは進んだ）
  const first = withGuardBypassed(() => mod.pushAndDeclare(opts));
  assert.equal(first.exitCode, 3, '申告失敗を成功として終了しない（最重要不変条件）');
  assert.match(first.stderr, /テスト結果の申告に失敗しました/);
  assert.ok(call(calls, (cmd, args) => cmd === 'git' && args[0] === 'push'), 'pushは成功している（exit 2 と区別する境界）');
  const commitCallsAfterFirst = calls.filter(c => c.cmd === 'git' && c.args[0] === 'commit').length;
  assert.equal(commitCallsAfterFirst, 1, '1回目でコミットが作られている');
  // コミット済みの状態が引き継がれる（2回目の quietDiff は status 0）
  assert.equal(state.changesPending, false, '1回目のコミットでステージ済み変更が解消している');

  // 2回目: 同じ状態・同じ引数のまま再実行 → 新たなコミットを作らず収束して exit 0
  const second = withGuardBypassed(() => mod.pushAndDeclare(opts));
  assert.equal(second.exitCode, 0, '同じ状態から同じコマンドの再実行だけで収束する');
  assert.equal(state.changesPending, false, '2回目で新たな変更が発生しない');
  const commitCallsTotal = calls.filter(c => c.cmd === 'git' && c.args[0] === 'commit').length;
  assert.equal(commitCallsTotal, 1, '再実行で空コミットを作らない（git commit は全体で1回だけ）');
  // PRは get-or-create: 1回目に作ったPRを使い、2回目は作成しない（全体で1回だけ）
  const prCreateCount = calls.filter(c => c.cmd === 'gh' && c.args[0] === 'pr' && c.args[1] === 'create').length;
  assert.equal(prCreateCount, 1, 'PR作成は1回目のみ（再実行では gh pr create を呼ばない）');
  assert.match(second.stdout, /PR: #5（既存を使用）/);
  // 申告は成功している
  assert.match(second.stdout, /コミット: なし（ステージ済み変更が無いため、コミットは作成されませんでした）/);
  assert.match(second.stdout, /申告: https:\/\/github.com\/owner\/repo\/pull\/5#issuecomment-\d+（対象コミット 0123456789/);
});

test('冪等性: 同じ状態に対して2回実行しても新たなコミットを作らず申告が壊れない', () => {
  const { state, handlers } = statefulHandlers();
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const opts = { issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' } };

  const first = withGuardBypassed(() => mod.pushAndDeclare(opts));
  assert.equal(first.exitCode, 0, `stderr: ${first.stderr}`);
  assert.match(first.stdout, /コミット: 0123456789/);
  assert.match(first.stdout, /PR: #5（新規作成）/);

  const second = withGuardBypassed(() => mod.pushAndDeclare(opts));
  assert.equal(second.exitCode, 0, `stderr: ${second.stderr}`);
  // git commit は2回合わせて1回だけ（2回目で新たなコミットを作らない）
  const commitCount = calls.filter(c => c.cmd === 'git' && c.args[0] === 'commit').length;
  assert.equal(commitCount, 1, '同じ状態への2回目で空コミットを作らない');
  assert.match(second.stdout, /コミット: なし（ステージ済み変更が無いため、コミットは作成されませんでした）/);
  // PRは1回目の作成のみ。2回目は既存PRを再利用する
  const prCreateCount = calls.filter(c => c.cmd === 'gh' && c.args[0] === 'pr' && c.args[1] === 'create').length;
  assert.equal(prCreateCount, 1, 'PR作成は1回だけ（2回目は gh pr create を呼ばない）');
  assert.match(second.stdout, /PR: #5（既存を使用）/);
  // 申告は壊れない: 1回目は新規投稿、2回目は同じHEADに対して既存申告の更新（PATCH）が行われる
  assert.equal(state.comments.length, 1, '申告コメントが重複して増えない');
  const createCount = calls.filter(c => c.cmd === 'gh' && c.args[0] === 'api' && c.args[1] === `repos/${REPO}/issues/${'5'}/comments` && c.args[2] === '-X' && c.args[3] === 'POST' && c.args[4] === '-F' && c.args[5] === 'body=@-').length;
  const updateCount = calls.filter(c => c.cmd === 'gh' && c.args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/.test(c.args[1] || '') && c.args[2] === '-X' && c.args[3] === 'PATCH' && c.args[4] === '-F' && c.args[5] === 'body=@-').length;
  assert.equal(createCount, 1, '申告コメントは1回目で1回新規投稿される');
  assert.equal(updateCount, 1, '2回目は既存申告を更新する（重複投稿しない）');
  assert.match(second.stdout, /申告: https:\/\/github.com\/owner\/repo\/pull\/5#issuecomment-\d+（対象コミット 0123456789/);
});

// ── 終了コード契約 ────────────────────────────────────────────────────────────

test('終了コード: push失敗は exit 2（リモート未変更）', () => {
  const handlers = fullPathHandlers({
    push: { status: 1, stdout: '', stderr: '! [rejected] non-fast-forward' },
  });
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }));

  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /git push に失敗しました/);
  // 申告以降の呼び出し（gh pr / gh api）に到達していない
  assert.ok(call(calls, (cmd, args) => cmd === 'git' && args[0] === 'push'));
  assert.equal(call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'pr'), undefined);
  assert.equal(call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'api'), undefined);
});

test('終了コード: pushは成功したが申告が失敗したら exit 3（リモートは進んだ）', () => {
  // 申告段のコメント一覧取得を失敗させる → declareTestResult が ok:false
  const handlers = fullPathHandlers({
    commentList: { status: 1, stdout: '', stderr: 'gh api failed' },
  });
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }));

  assert.equal(result.exitCode, 3, '申告失敗を成功として終了しない（最重要不変条件）');
  assert.match(result.stderr, /テスト結果の申告に失敗しました/);
  // pushは成功している（exit 2 と区別する境界）
  assert.ok(call(calls, (cmd, args) => cmd === 'git' && args[0] === 'push'));
});

test('終了コード: ブランチ名規約不一致は exit 1 で副作用ゼロ（git add 以降に到達しない）', () => {
  const handlers = [
    { matches: m.branch(), result: { status: 0, stdout: 'main\n' } }, // --issue 374 と不一致
  ];
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }));

  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /ブランチ名がIssue番号と一致しません/);
  assert.equal(calls.length, 1, 'ブランチ検証以降の副作用（git add 等）を実行しない');
});

test('終了コード: detached HEAD 時は exit 2 で副作用ゼロ', () => {
  const handlers = [
    { matches: m.branch(), result: { status: 0, stdout: '\n' } }, // detached HEAD
  ];
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }));

  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /現在のブランチを特定できません/);
  assert.equal(calls.length, 1, 'ブランチ検証以降の副作用（git add 等）を実行しない');
});

test('終了コード: ブランチ取得失敗（git エラー）時は exit 2 で副作用ゼロ', () => {
  const handlers = [
    { matches: m.branch(), result: { status: 128, stdout: '', stderr: 'fatal: not a git repo' } },
  ];
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }));

  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /現在のブランチを特定できません/);
  assert.equal(calls.length, 1, 'ブランチ検証以降の副作用（git add 等）を実行しない');
});

test('終了コード: 引数不正（--issue が整数でない）は exit 1 で副作用ゼロ', () => {
  const { mod, calls } = loadModule(dispatcher(fullPathHandlers()));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 'abc', workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }));

  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /--issue は正の整数/);
  assert.equal(calls.length, 0, '検証失敗時は何も実行しない');
});

test('終了コード: テストが赤（fail>0）でも exit 0 で完走し、赤として申告される', () => {
  const { mod, calls } = loadModule(dispatcher(fullPathHandlers()));
  const ws = tempWorkspace();
  writeAggregateResult(ws, { fail: 3, contentHash: CONTENT_HASH });
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: ws, env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }, { commitContentHashFn: () => CONTENT_HASH }));

  assert.equal(result.exitCode, 0, '赤でも一連は完走して赤を申告する（関門を設けない）');
  // 申告本体（declareTestResult のコメント投稿）が失敗件数を載せている
  const createCall = call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'api' && args[4] === '-F' && args[5] === 'body=@-');
  assert.ok(createCall, '申告コメント投稿が呼ばれる');
  assert.match(createCall.opts.input, /結果[\s\S]*full\*\*: fail \(fail: 3, pass: 9\)/);
  assert.match(createCall.opts.input, /実行元.*test-runner/);
  assert.match(createCall.opts.input, /実行範囲.*aggregate/);
});

test('終了コード: lint findings があっても push と申告を完了する', () => {
  const { mod, calls } = loadModule(dispatcher(fullPathHandlers()));
  const ws = tempWorkspace();
  writeAggregateResult(ws, { lintOutcome: 'findings', lintFindingCount: 2 });
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: ws, env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }, { commitContentHashFn: () => CONTENT_HASH }));

  assert.equal(result.exitCode, 0, 'lint findings は push/申告の停止条件ではない');
  const createCall = call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'api' && args[4] === '-F' && args[5] === 'body=@-');
  assert.ok(createCall, '申告コメント投稿が呼ばれる');
  assert.match(createCall.opts.input, /\*\*lint\*\*: findings \(findings: 2\)/);
});

// ── NODE_TEST_CONTEXT ガード（Issue #202 の構造的対策） ────────────────────────

test('NODE_TEST_CONTEXT 設定時は実副作用を実行せず拒否する（フェイルクローズ）', () => {
  const { mod, calls } = loadModule();
  const ws = tempWorkspace();
  process.env.NODE_TEST_CONTEXT = '1';
  try {
    const result = mod.pushAndDeclare({
      issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    });
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /NODE_TEST_CONTEXT/);
  } finally {
    delete process.env.NODE_TEST_CONTEXT;
  }
  assert.equal(calls.length, 0, 'ガード時は git/gh を1回も呼ばない');
});

// ── main（CLIエントリポイント） ──────────────────────────────────────────────

test('main: --help で usage を出力し exit 0（skill-asset-help ルール）', () => {
  const { mod } = loadModule();
  const result = mod.main(['--help']);
  assert.equal(result.exitCode, 0);
  assert.ok(result.stdout.includes('Usage'));
  assert.ok(result.stdout.includes('push-and-declare.js'));
});

test('main: -h でも usage を出力し exit 0', () => {
  const { mod } = loadModule();
  const result = mod.main(['-h']);
  assert.equal(result.exitCode, 0);
  assert.ok(result.stdout.includes('Usage'));
});

test('main: 必須引数欠落は exit 1（usage は stderr）', () => {
  const { mod } = loadModule();
  const result = mod.main([]);
  assert.equal(result.exitCode, 1);
  assert.ok(result.stderr.includes('--issue'));
  assert.doesNotMatch(result.stderr, /--(?:fail|pass)\b/);
});

test('main: 未知フラグ・余分な位置引数は exit 1', () => {
  const { mod } = loadModule();
  const result = mod.main(['--issue', '374', '--bogus']);
  assert.equal(result.exitCode, 1);
  assert.ok(result.stderr.includes('未知のフラグ'));
});

test('main: NODE_TEST_CONTEXT 環境下では実副作用を実行せず拒否する', () => {
  const { mod, calls } = loadModule();
  const ws = tempWorkspace();
  process.env.NODE_TEST_CONTEXT = '1';
  try {
    const result = mod.main(['--issue', '374', '--workspace', ws]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /NODE_TEST_CONTEXT/);
  } finally {
    delete process.env.NODE_TEST_CONTEXT;
  }
  assert.equal(calls.length, 0);
});

// ── テスト申告表のPRコメント投稿（--declaration-file。Issue #671 レビュー指摘1・2・PR#672再指摘） ──
// 申告表は PR 本文ではなく、対象HEADのSHAをマーカーに持つ PR コメントに投稿する（PR本文は触らない）。
// 既存PRは push の前に投稿して、レビューが新しいHEADを見る時点で申告表が揃うようにする。

const DECLARATION_TABLE = '| テスト | 何が壊れたら失敗するか | 期待値の出所 | 変異確認（実施結果／未実施の欠陥・理由） |\n|---|---|---|---|\n| t1 | 欠陥X | Issue要件 | 未実施（範囲外）: 欠陥X; 直接比較しており、欠陥Xならアサーションが失敗するため |';
const DECLARATION_MARKER_LINE = `<!-- gh-maestro:pr-declaration head=${SHA} -->`;
const isCommentCreate = (cmd, args) => cmd === 'gh' && args[0] === 'api' && args[1] === `repos/${REPO}/issues/5/comments` && args[2] === '-X' && args[3] === 'POST' && args[4] === '-F' && args[5] === 'body=@-';
const isCommentPatch = (cmd, args) => cmd === 'gh' && args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/.test(args[1] || '') && args[2] === '-X' && args[3] === 'PATCH' && args[4] === '-F' && args[5] === 'body=@-';

test('buildPrBody は申告表に関係なく関連Issue行のみを返す（PR本文は変更しない）', () => {
  const { mod } = loadModule();
  assert.equal(mod.buildPrBody(671), '関連Issue: #671');
  assert.equal(mod.buildPrBodyWithDeclaration, undefined, '申告表をPR本文へ組み立てる経路は廃止している');
});

test('--declaration-file: 未実施の変異確認を記した表も push 前にPRコメントとして投稿し、PR本文は編集しない', () => {
  const handlers = [
    ...fullPathHandlers({ prList: { status: 0, stdout: JSON.stringify([{ number: 5, url: PR_URL }]) } }),
    { matches: ({ cmd, args }) => isCommentCreate(cmd, args), result: { status: 0, stdout: `{"html_url":"${DECL_URL}"}` } },
  ];
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    declaration: DECLARATION_TABLE,
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  const postIndex = calls.findIndex(c => isCommentCreate(c.cmd, c.args));
  const pushIndex = calls.findIndex(c => c.cmd === 'git' && c.args[0] === 'push');
  assert.ok(postIndex >= 0 && postIndex < pushIndex, '申告表コメントは push より前に投稿されるべき');
  const body = calls[postIndex].opts.input;
  assert.equal(body, `${DECLARATION_MARKER_LINE}\n${DECLARATION_TABLE}\n`);
  assert.match(body, /未実施（範囲外）: 欠陥X;.*アサーションが失敗する/);
  assert.equal(call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'pr' && args[1] === 'edit'), undefined, 'PR本文を編集しない');
});

test('--declaration-file: 同じHEADの信頼される既存申告表コメントは新規投稿せず更新する（冪等）', () => {
  const existing = [{ id: 77, body: `${DECLARATION_MARKER_LINE}\n旧表`, author_association: 'OWNER', html_url: DECL_URL }];
  const handlers = fullPathHandlers({
    prList: { status: 0, stdout: JSON.stringify([{ number: 5, url: PR_URL }]) },
    commentList: { status: 0, stdout: JSON.stringify(existing) },
  });
  handlers.push({ matches: ({ cmd, args }) => isCommentPatch(cmd, args), result: { status: 0, stdout: `{"html_url":"${DECL_URL}"}` } });
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    declaration: DECLARATION_TABLE,
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  const patch = call(calls, (cmd, args) => isCommentPatch(cmd, args));
  assert.ok(patch, '既存コメントを PATCH で更新する');
  assert.equal(patch.args[1], 'repos/owner/repo/issues/comments/77');
  assert.equal(calls.find(c => isCommentCreate(c.cmd, c.args) && String((c.opts && c.opts.input) || '').includes('gh-maestro:pr-declaration')), undefined, '申告表を新規投稿しない');
});

test('--declaration-file: 申告表コメントの投稿に失敗したら push 前なら exit 2（リモート未変更）', () => {
  const handlers = [
    { matches: ({ cmd, args }) => isCommentCreate(cmd, args), result: { status: 1, stdout: '', stderr: 'boom' } },
    ...fullPathHandlers({ prList: { status: 0, stdout: JSON.stringify([{ number: 5, url: PR_URL }]) } }),
  ];
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    declaration: DECLARATION_TABLE,
  }));

  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /申告表コメントの投稿に失敗/);
  assert.equal(call(calls, (cmd, args) => cmd === 'git' && args[0] === 'push'), undefined, '投稿に失敗したら push しない');
});

test('--declaration-file: push 後の申告表コメント投稿に失敗したら exit 3（リモートは進んだ）', () => {
  const handlers = [
    { matches: ({ cmd, args }) => isCommentCreate(cmd, args), result: { status: 1, stdout: '', stderr: 'boom' } },
    ...fullPathHandlers({ prCreate: { status: 0, stdout: PR_URL + '\n' } }),
  ];
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    declaration: DECLARATION_TABLE,
  }));

  assert.equal(result.exitCode, 3);
  assert.match(result.stderr, /申告表コメントの投稿に失敗/);
  assert.ok(call(calls, (cmd, args) => cmd === 'git' && args[0] === 'push'), 'push は行われている');
});

test('--declaration-file: 空の申告表は副作用ゼロで exit 1', () => {
  const { mod, calls } = loadModule(dispatcher(fullPathHandlers()));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    declaration: '  \n',
  }));

  assert.equal(result.exitCode, 1);
  assert.equal(calls.length, 0);
});

test('main: --declaration-file のファイルが読めなければ副作用ゼロで exit 1', () => {
  const { mod, calls } = loadModule(dispatcher(fullPathHandlers()));
  const ws = tempWorkspace();
  const missing = path.join(ws, 'no-such-declaration.md');
  const result = mod.main(['--issue', '374', '--workspace', ws, '--declaration-file', missing]);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /読めません/);
  assert.equal(calls.length, 0);
});

// ── 下書きPRの公開（Issue #671 PR#672 3回目・5回目指摘） ──────────────────────────
// 申告表を載せるPRは下書きで作り、申告表コメントが確認できてから公開する。公開するのは、このスクリプトが
// 申告表のために作った下書き（PR本文に所有マーカーがあるもの）だけ。人間の下書きには触れない。

const isPrReady = (cmd, args) => cmd === 'gh' && args[0] === 'pr' && args[1] === 'ready';
const isPrCreate = (cmd, args) => cmd === 'gh' && args[0] === 'pr' && args[1] === 'create';
const MARKER = `<!-- gh-maestro:pr-declaration head=${SHA} -->`;
const OWNED_DRAFT_BODY = '関連Issue: #374\n\n<!-- gh-maestro:declaration-draft -->';

/**
 * 申告表コメントの投稿と一覧取得を状態として持つハンドラ群。投稿後の一覧に、そのHEADの申告表が現れる
 * （GitHub と同じ読み直しの順序）。confirmed=false なら投稿しても一覧に現れない。
 */
function commentStateHandlers({ confirmed = true, createOk = true } = {}) {
  let posted = false;
  return [
    {
      matches: ({ cmd, args }) => isCommentCreate(cmd, args),
      result: () => {
        if (!createOk) return { status: 1, stdout: '', stderr: 'boom' };
        posted = true;
        return { status: 0, stdout: `{"html_url":"${DECL_URL}"}` };
      },
    },
    {
      matches: ({ cmd, args }) => cmd === 'gh' && args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/.test(args[1] || '') && args[2] === '-X' && args[3] === 'PATCH' && args[4] === '-F' && args[5] === 'body=@-',
      result: () => {
        posted = true;
        return { status: 0, stdout: `{"html_url":"${DECL_URL}"}` };
      },
    },
    {
      matches: ({ cmd, args }) => cmd === 'gh' && args[0] === 'api' && args[1] === '--method' && args[2] === 'GET',
      result: () => ({
        status: 0,
        stdout: JSON.stringify(posted && confirmed
          ? [{ id: 1, body: `${MARKER}\n${DECLARATION_TABLE}`, author_association: 'OWNER' }]
          : []),
      }),
    },
  ];
}

test('--declaration-file: 新規PRは作成後に申告表コメントを投稿し、PR本文は関連Issue行と所有マーカーにする', () => {
  const handlers = [
    ...fullPathHandlers({}),
    { matches: ({ cmd, args }) => isPrReady(cmd, args), result: { status: 0, stdout: '' } },
  ];
  const { mod, calls } = loadModule(dispatcher([...commentStateHandlers(), ...handlers]));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    declaration: DECLARATION_TABLE,
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  const createCall = call(calls, (cmd, args) => isPrCreate(cmd, args));
  const createIndex = calls.indexOf(createCall);
  const postIndex = calls.findIndex(c => isCommentCreate(c.cmd, c.args));
  assert.ok(createIndex >= 0 && postIndex > createIndex, 'PR作成の後に投稿する（PR番号が必要）');
  assert.equal(createCall.args[createCall.args.indexOf('--body') + 1], OWNED_DRAFT_BODY);
  assert.equal(call(calls, (cmd, args) => cmd === 'gh' && args[0] === 'pr' && args[1] === 'edit'), undefined);
});

test('下書き公開: 新規PRは下書きで作成し、申告表の投稿を確認してから公開する', () => {
  const handlers = [
    ...fullPathHandlers({}),
    { matches: ({ cmd, args }) => isPrReady(cmd, args), result: { status: 0, stdout: '' } },
  ];
  const { mod, calls } = loadModule(dispatcher([...commentStateHandlers(), ...handlers]));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    declaration: DECLARATION_TABLE,
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  const createCall = call(calls, (cmd, args) => isPrCreate(cmd, args));
  assert.ok(createCall.args.includes('--draft'), '申告表を載せる新規PRは下書きで作る');
  const postIndex = calls.findIndex(c => isCommentCreate(c.cmd, c.args));
  const readyIndex = calls.findIndex(c => isPrReady(c.cmd, c.args));
  assert.ok(readyIndex > postIndex, '公開は申告表の投稿の後');
  assert.deepEqual(calls[readyIndex].args, ['pr', 'ready', '5', '--repo', REPO]);
});

test('下書き公開: 申告表の投稿に失敗したら公開せず exit 3（PRは下書きのまま）', () => {
  const handlers = [
    ...fullPathHandlers({}),
    { matches: ({ cmd, args }) => isPrReady(cmd, args), result: { status: 0, stdout: '' } },
  ];
  const { mod, calls } = loadModule(dispatcher([...commentStateHandlers({ createOk: false }), ...handlers]));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    declaration: DECLARATION_TABLE,
  }));

  assert.equal(result.exitCode, 3);
  assert.match(result.stderr, /下書きのまま/);
  assert.equal(call(calls, (cmd, args) => isPrReady(cmd, args)), undefined, '投稿に失敗したら公開しない');
});

test('下書き公開: 投稿したはずの申告表がこのHEADで確認できなければ公開しない（exit 3）', () => {
  const handlers = [
    ...fullPathHandlers({}),
    { matches: ({ cmd, args }) => isPrReady(cmd, args), result: { status: 0, stdout: '' } },
  ];
  const { mod, calls } = loadModule(dispatcher([...commentStateHandlers({ confirmed: false }), ...handlers]));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    declaration: DECLARATION_TABLE,
  }));

  assert.equal(result.exitCode, 3);
  assert.match(result.stderr, /確認できません/);
  assert.equal(call(calls, (cmd, args) => isPrReady(cmd, args)), undefined);
});

test('下書き公開: 自分が作った下書き（所有マーカーあり）は、申告表を付けた再実行で確認の後に公開する', () => {
  const handlers = [
    ...fullPathHandlers({ prList: { status: 0, stdout: JSON.stringify([{ number: 5, url: PR_URL, isDraft: true, body: OWNED_DRAFT_BODY }]) } }),
    { matches: ({ cmd, args }) => isPrReady(cmd, args), result: { status: 0, stdout: '' } },
  ];
  const { mod, calls } = loadModule(dispatcher([...commentStateHandlers(), ...handlers]));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    declaration: DECLARATION_TABLE,
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  assert.equal(call(calls, (cmd, args) => isPrCreate(cmd, args)), undefined, '既存PRを作り直さない');
  assert.ok(call(calls, (cmd, args) => isPrReady(cmd, args)), '自分の下書きは公開する');
});

test('下書き公開: 人間が作った下書き（所有マーカーなし）には触れない（申告表があっても公開しない）', () => {
  const handlers = [
    ...fullPathHandlers({ prList: { status: 0, stdout: JSON.stringify([{ number: 5, url: PR_URL, isDraft: true, body: '関連Issue: #374' }]) } }),
    { matches: ({ cmd, args }) => isPrReady(cmd, args), result: { status: 0, stdout: '' } },
  ];
  const { mod, calls } = loadModule(dispatcher([...commentStateHandlers(), ...handlers]));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    declaration: DECLARATION_TABLE,
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  assert.equal(call(calls, (cmd, args) => isPrReady(cmd, args)), undefined, '人間の下書きを公開しない');
});

test('下書き公開: 自分が作った下書きでも、申告表ファイルなしの再実行では公開せず exit 3', () => {
  const handlers = [
    ...fullPathHandlers({ prList: { status: 0, stdout: JSON.stringify([{ number: 5, url: PR_URL, isDraft: true, body: OWNED_DRAFT_BODY }]) } }),
    { matches: ({ cmd, args }) => isPrReady(cmd, args), result: { status: 0, stdout: '' } },
  ];
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }));

  assert.equal(result.exitCode, 3);
  assert.match(result.stderr, /--declaration-file/);
  assert.equal(call(calls, (cmd, args) => isPrReady(cmd, args)), undefined, '申告表なしで公開しない');
});

test('下書き公開: 既に公開済みのPRは申告表の有無にかかわらず公開を呼ばない', () => {
  const handlers = [
    ...fullPathHandlers({ prList: { status: 0, stdout: JSON.stringify([{ number: 5, url: PR_URL, isDraft: false, body: OWNED_DRAFT_BODY }]) } }),
    { matches: ({ cmd, args }) => isPrReady(cmd, args), result: { status: 0, stdout: '' } },
  ];
  const { mod, calls } = loadModule(dispatcher([...commentStateHandlers(), ...handlers]));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    declaration: DECLARATION_TABLE,
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  assert.equal(call(calls, (cmd, args) => isPrReady(cmd, args)), undefined);
});

test('下書き公開: 申告表なしの新規PRは下書きにせず、公開も呼ばない', () => {
  const handlers = [
    ...fullPathHandlers({}),
    { matches: ({ cmd, args }) => isPrReady(cmd, args), result: { status: 0, stdout: '' } },
  ];
  const { mod, calls } = loadModule(dispatcher(handlers));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
  }));

  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}`);
  assert.equal(call(calls, (cmd, args) => isPrCreate(cmd, args)).args.includes('--draft'), false);
  assert.equal(call(calls, (cmd, args) => isPrReady(cmd, args)), undefined);
});

test('下書き公開: 公開に失敗したら exit 3（申告表は投稿済み。再実行で回復）', () => {
  const handlers = [
    ...fullPathHandlers({}),
    { matches: ({ cmd, args }) => isPrReady(cmd, args), result: { status: 1, stdout: '', stderr: 'ready failed' } },
  ];
  const { mod } = loadModule(dispatcher([...commentStateHandlers(), ...handlers]));
  const ws = tempWorkspace();
  const result = withGuardBypassed(() => mod.pushAndDeclare({
    issue: 374, workspace: ws, worktree: '/worktree', env: { GH_MAESTRO_BASE_BRANCH: 'dev' },
    declaration: DECLARATION_TABLE,
  }));

  assert.equal(result.exitCode, 3);
  assert.match(result.stderr, /PRを公開できません/);
});

