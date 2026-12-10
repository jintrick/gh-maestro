'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

// run-review-manager.js の CLI 実行部は require.main === module でガードされているため、
// require するだけでは実プロセスをspawnしない
//
//
// レビュー観点の選択（旧 heavy/directed モード、MODE=/ASPECTS=/--brief-file、
// review-manager-<PR>.meta.json）は廃止した。ファイルパターンでの機械的な観点自動判定が
// 一部の観点だけに絞り込んでしまい他の観点のレビューが丸ごと欠落する実障害があったため、
// 観点を絞り込むかどうかの判断はオーケストレーター側からは完全に排除し、Review Manager
// 自身がPR diffを見た上で判断する方式に一本化した（skills/gh-maestro-reviewer/SKILL.md参照）。
const {
  buildPrompt, buildFinalizePrompt, generateStagingPath,
  validateArtifactContent, atomicCopyStaging,
  boundedCleanup, pollForArtifact,
  loadReviewInstructionsSnapshot,
  superviseReviewManager, clearStaleIncompleteSentinel, resetRetryCount,
  findIncompleteSentinel, readIncompleteSentinel, incompleteSentinelOutcome,
  persistReviewManifest, runJobsDeterministically, mapAgentPhaseFailure,
  _validateFindingShape, _validateAgainstSchema,
  _setPollForArtifact, _setRunReviewJobsOnce,
} = require('../../scripts/run-review-manager');

const SKILL_MD = 'C:\\canonical\\skills\\gh-maestro-reviewer\\SKILL.md';
const { reviewArtifactPath } = require('../../scripts/shared/review-manager-paths');
const reviewCheckpoint = require('../../scripts/shared/review-checkpoint');
const { readReviewManagerGeneration } = require('../../scripts/shared/review-manager-generation');
const { reviewManagerStartingPath } = require('../../scripts/shared/running-review-managers');
const { spawnSync } = require('child_process');
const { cleanSpawnEnv } = require('../_spawn-env');
const { resolveSkillMdPath } = require('../../scripts/shared/skill-install-path');
const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'run-review-manager.js');

const tmpBase = path.join(os.tmpdir(), 'gh-maestro-test-run-rm-' + Date.now());

before(() => {
  fs.mkdirSync(tmpBase, { recursive: true });
});

after(() => {
  try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
});

// ── buildPrompt（フェーズ1: 計画） ────────────────────────────────────────







// ── buildFinalizePrompt（フェーズ2: 統合・完否判断） ──────────────────────



// ── runJobsDeterministically / judgeJobRun（決定論的ジョブ実行・モデル介入なし） ──
// 実プロセス（run-review-jobs.js）はspawnせず、注入した終了結果 {status,error} 分岐を検証する
//
//
// judgeJobRun は終了コードと副作用を組み合わせて監督結果を判定する:
//   - status 1 + 結果JSON存在 → results-ready（ジョブが回って失敗が残った）
//   - 不完全センチネル存在 → incomplete（manifest検証失敗・再試行上限）
//   - どちらも無い（or status 2/null/error）→ exec-failed（フェーズ2へ進めてはならない）

// 一時ディレクトリに ghDir/reviewWtDir/results/センチネル用パスを作る。
function makeJobFixtures() {
  const dir = fs.mkdtempSync(path.join(tmpBase, 'job-'));
  const ghDir = path.join(dir, 'gh'); // findIncompleteSentinel は ghDir をワークスペースルートとみなし .gh-maestro を付ける
  const reviewWtDir = path.join(dir, 'wt');
  const pr = '5';
  fs.mkdirSync(reviewWtDir, { recursive: true });
  const resultsPath = path.join(reviewWtDir, 'review-results-5.json');
  const sentinelPath = reviewArtifactPath(dir, pr, '.incomplete');
  fs.mkdirSync(path.dirname(sentinelPath), { recursive: true });
  return { dir, ghDir, reviewWtDir, pr, resultsPath, sentinelPath };
}











// ── mapAgentPhaseFailure（フェーズ結果 → 監督結果の写像） ───────────────────
// superviseReviewManager が2フェーズ化でエージェントを複数回起動するようになり、
// 各フェーズの失敗を旧来の成果物未検出系 outcome へ写像する。この写像は純関数。




// ── generateStagingPath ──────────────────────────────────────────────────


// ── CLI引数パース（scripts/shared/workspace.js の parseFlags に委譲） ─────────

test('サブプロセス経由: --help は終了コード0でUsageを表示する', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /run-review-manager\.js/);
});

test('CLI: Review Manager setup失敗後にgenerationと保留チェックポイントをfailedで終端する', () => {
  const testDir = path.join(tmpBase, 'cli-failure-finalization');
  const ghDir = path.join(testDir, '.gh-maestro');
  fs.mkdirSync(ghDir, { recursive: true });
  const startTime = '2026-08-02T10:00:00.000Z';
  reviewCheckpoint.begin(testDir, '999');

  const result = spawnSync(process.execPath, [SCRIPT, '999', 'o/r', testDir, '715'], {
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, GH_MAESTRO_REVIEW_MANAGER_START_TIME: startTime },
  });

  assert.equal(result.status, 1, result.error?.message || `${result.stdout || ''}\n${result.stderr || ''}`);
  assert.deepEqual(readReviewManagerGeneration(testDir, '999'), {
    version: 1, startTime, state: 'failed',
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ghDir, 'records', 'pr', '999', 'review', 'runs', 'latest.json'), 'utf8')), {
    version: 1, failed: true,
  });
});

// ── setupReviewWorktree / teardownReviewWorktree の node_modules 取り扱い ─────
// 実障害: RM専用worktreeに node_modules が無く、プロジェクトのツール（tsx等）起動時に
// MODULE_NOT_FOUND になった（Issue #155）。通常ワーカー（spawn-worker.js）は
// linkNodeModules でメインワークスペースへjunctionリンクしているが、RM側に未移植だった。



// ── validateArtifactContent ──────────────────────────────────────────────










// ── _validateFindingShape ────────────────────────────────────────────────



// ── _validateAgainstSchema ───────────────────────────────────────────────



// ── atomicCopyStaging ────────────────────────────────────────────────────




// ── pollForArtifact ──────────────────────────────────────────────────────

test('pollForArtifact: ファイルが最初から存在すれば即座に検出する', async () => {
  const artifactPath = path.join(tmpBase, 'poll-immediate.json');
  fs.writeFileSync(artifactPath, '{"ok":true}', 'utf8');

  const result = await pollForArtifact(artifactPath, 5000, 50, { aborted: false });
  assert.equal(result.found, true);
  assert.equal(result.content, '{"ok":true}');
});


test('pollForArtifact: deadlineを過ぎると見つからずに終了する', async () => {
  const artifactPath = path.join(tmpBase, 'poll-deadline.json');
  try { fs.unlinkSync(artifactPath); } catch {}

  const result = await pollForArtifact(artifactPath, 200, 30, { aborted: false });
  assert.equal(result.found, false);
  assert.equal(result.reason, 'deadline');
});


test('pollForArtifact: 空ファイルは未完成とみなし検出しない', async () => {
  const artifactPath = path.join(tmpBase, 'poll-empty.json');
  // 空ファイルを即座に作成
  fs.writeFileSync(artifactPath, '', 'utf8');

  const result = await pollForArtifact(artifactPath, 200, 30, { aborted: false });
  // 空ファイルは検出されず、deadlineで終了する
  assert.equal(result.found, false);
});


test('pollForArtifact: 後から出現するファイルを検出する（atomic renameシミュレーション）', async () => {
  const artifactPath = path.join(tmpBase, 'poll-delayed.json');
  // 事前に削除しておく
  try { fs.unlinkSync(artifactPath); } catch {}

  // 300ms後にファイルを作成（atomic renameのシミュレーション）
  const timer = setTimeout(() => {
    fs.writeFileSync(artifactPath, '{"delayed":true}', 'utf8');
  }, 300);

  const result = await pollForArtifact(artifactPath, 5000, 50, { aborted: false });
  clearTimeout(timer);

  assert.equal(result.found, true);
  assert.equal(result.content, '{"delayed":true}');
});


test('pollForArtifact: シグナルでabortされると即座に終了する', async () => {
  const artifactPath = path.join(tmpBase, 'poll-abort.json');
  try { fs.unlinkSync(artifactPath); } catch {}

  const signal = { aborted: false };
  // 100ms後にabort
  setTimeout(() => { signal.aborted = true; }, 100);

  const result = await pollForArtifact(artifactPath, 5000, 30, signal);
  assert.equal(result.found, false);
  assert.equal(result.reason, 'aborted');
});


// ── boundedCleanup ───────────────────────────────────────────────────────




// ── superviseReviewManager: spawn error 即時検出 ─────────────────────────
// Issue: 非同期spawn失敗（ENOENT等）でerrorイベントが発火しても、監督ループが
// processExitedを知らず30分deadlineを待ち続けていた。errorハンドラが
// markProcessDoneでsignal.abortedを設定することで即座に戻ることを検証する。


// ── superviseReviewManager: pollForArtifact 呼び出し検証 ─────────────────
// Issue: supervisorがpollForArtifactを使わず重複実装していた。
// 注入されたpollForArtifactが呼ばれ、テストと同じ実装が本番でも使われることを検証する。


// ── superviseReviewManager: 無効な成果物の削除と再ポーリング ────────────
// 検証不合格の成果物は削除され、pollForArtifactが再呼び出しされることを検証する。


// ── Issue #248 項目4: clearStaleIncompleteSentinel ─────────────────────────
// 再レビュー周回の開始（superviseReviewManager ステップ1）で、前周回の古い
// .incomplete センチネルを消す。残っていると新周回の途中結果を「不完全完了」と
// 誤判定してしまう。




// ── Issue #273: resetRetryCount（再試行カウンタの周回開始リセット） ─────────
// 新レビュー周回の開始（superviseReviewManager ステップ1）で、前周回の再試行カウンタを消す。
// 残っていると新周回が最初から「上限到達」と誤判定される（受け入れ条件「新しいレビューが
// 始まるときには回数がリセットされ、前のレビューの回数を引きずらない」）。





// ── Issue #271: センチネル検出（main/worktree両方）と manifest 永続化 ─────────
// 検証失敗時に run-review-jobs.js が worktree 側へ書く .incomplete センチネルも
// 検出できること（main側だけ見ると黙って process-exit-no-artifact になる）、および
// boundedCleanup が worktree を破壊する前に manifest を main の record へ退避できることを
// 検証する。







// ── PR #272 レビュー指摘: notify-failedセンチネルは失敗として観測する ──────
// 欠陥Aの監督側: run-review-jobs.js が検証失敗通知のPR投稿に失敗したとき、
// 投稿成功センチネル（incomplete-review）を exit 0 の「不完全完了」として扱うと、
// オーケストレーターが通知済みと誤認する。notify-failed は exit 1 の失敗にする。





// ── SKILL.md 絶対パス指定（PR #350 実障害対策） ─────────────────────────────

// ── worktree の node_modules junction と破棄（実 git・実 junction を使う） ──────
// 実障害: RM専用worktreeに node_modules が無く、プロジェクトのツール起動時に
// MODULE_NOT_FOUND になった（Issue #155）。setupReviewWorktree が実際に junction を張り、
// worktree から workspace の node_modules を参照できることを検証する。
// 文字列の存在ではなく、作成された worktree の振る舞いで確認する。

const {
  setupReviewWorktree, teardownReviewWorktree,
} = require('../../scripts/run-review-manager');
const { reviewWorktreeDir } = require('../../scripts/shared/review-manager-paths');
const processLiveness = require('../../scripts/shared/process-liveness');

function gitInitRepoWithCommit(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const git = (args) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
  assert.equal(git(['init']).status, 0);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a', 'utf8');
  assert.equal(git(['add', 'a.txt']).status, 0);
  assert.equal(git(['commit', '-m', 'init']).status, 0);
  return git;
}

test('superviseReviewManager: phase1 manifest validation failure stops the live agent before removing its worktree', async () => {
  const testDir = path.join(tmpBase, 'phase1-manifest-cleanup');
  const workspace = path.join(testDir, 'workspace');
  const home = path.join(testDir, 'home');
  const runtimeRoot = path.join(testDir, 'runtime');
  const agentScript = path.join(testDir, 'fake-reviewer.js');
  const agentPidFile = path.join(testDir, 'fake-reviewer.pid');
  const pr = '715';
  const worktreeDir = reviewWorktreeDir(workspace, pr);
  const git = gitInitRepoWithCommit(workspace);
  const workspaceConfig = path.join(workspace, '.gh-maestro', 'config.json');
  fs.mkdirSync(path.dirname(workspaceConfig), { recursive: true });
  fs.writeFileSync(workspaceConfig, JSON.stringify({ skillAgentMap: { 'gh-maestro-reviewer': 'codex' } }), 'utf8');
  assert.equal(git(['add', '.gh-maestro/config.json']).status, 0);
  assert.equal(git(['commit', '-m', 'configure isolated review agent']).status, 0);

  const origin = path.join(testDir, 'origin.git');
  assert.equal(spawnSync('git', ['init', '--bare', origin], { encoding: 'utf8' }).status, 0);
  assert.equal(git(['remote', 'add', 'origin', origin]).status, 0);
  assert.equal(git(['push', 'origin', `HEAD:refs/pull/${pr}/head`]).status, 0);

  fs.mkdirSync(path.join(home, '.gh-maestro'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gh-maestro', 'config.json'), JSON.stringify({
    agents: {
      codex: {
        command: process.execPath,
        extraArgs: [agentScript, '--print'],
        nonInteractiveTokens: ['--print'],
        promptDelivery: 'positional',
      },
    },
  }), 'utf8');
  fs.writeFileSync(agentScript, [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const instruction = process.argv.slice(2).find(arg => arg.startsWith('Read ') && arg.endsWith(' and execute it.'));",
    "if (!instruction) throw new Error('prompt file instruction missing');",
    "const promptPath = instruction.slice('Read '.length, -' and execute it.'.length);",
    "const prompt = fs.readFileSync(promptPath, 'utf8');",
    "const match = prompt.match(/^MANIFEST=(.+)$/m);",
    "if (!match) throw new Error('manifest path missing');",
    "fs.mkdirSync(path.dirname(match[1]), { recursive: true });",
    "fs.writeFileSync(match[1], JSON.stringify({ jobs: [] }), 'utf8');",
    `fs.writeFileSync(${JSON.stringify(agentPidFile)}, String(process.pid), 'utf8');`,
    'setInterval(() => {}, 1000);',
  ].join('\n'), 'utf8');

  const isolatedEnvKeys = ['HOME', 'USERPROFILE', 'GH_MAESTRO_RUNTIME_DIR', 'GH_MAESTRO_WORKSPACE', 'GH_MAESTRO_WORKER', 'GH_MAESTRO_ISSUE', 'ISSUE'];
  const previousEnv = new Map(isolatedEnvKeys.map(key => [key, process.env[key]]));
  const originalEnv = cleanSpawnEnv();
  for (const key of isolatedEnvKeys) {
    if (Object.prototype.hasOwnProperty.call(originalEnv, key)) process.env[key] = originalEnv[key];
    else delete process.env[key];
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.GH_MAESTRO_RUNTIME_DIR = runtimeRoot;
  process.env.GH_MAESTRO_WORKSPACE = workspace;

  let phaseResult;
  let cleanupResult;
  let lockOwner;
  const lockFile = reviewArtifactPath(workspace, pr, '.running');
  try {
    const skillPath = resolveSkillMdPath('codex', process.execPath, 'gh-maestro-reviewer');
    assert.ok(skillPath, 'the repository agent map resolves the isolated Codex skill path');
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, 'isolated test skill\n', 'utf8');
    lockOwner = processLiveness.captureSelf({ workspace, kind: 'review-manager', name: `test-${pr}` });
    phaseResult = await superviseReviewManager({
      pr,
      repo: 'owner/repo',
      workspace,
      ghDir: path.join(workspace, '.gh-maestro'),
      lockFile,
      lockOwner,
      logFile: reviewArtifactPath(workspace, pr, '.log'),
      outputFile: reviewArtifactPath(workspace, pr, '.json'),
      deadlineMs: 10000,
      issue: 796,
      startedAt: '2026-11-19T00:00:00.000Z',
      log: () => {},
      signal: { aborted: false },
      readPrBaseFn: () => ({ ok: true, baseSha: git(['rev-parse', 'HEAD']).stdout.trim() }),
    });

    assert.equal(phaseResult.outcome, 'setup-failed');
    assert.match(phaseResult.reason, /manifest 不正/);
    assert.ok(Number.isInteger(phaseResult.agentPid));
    assert.equal(typeof phaseResult.agentRef, 'string');
    assert.ok(fs.existsSync(agentPidFile), 'fake phase1 agent wrote the invalid manifest before staying alive');
    assert.equal(processLiveness.observe(phaseResult.agentRef), 'alive');
    assert.ok(fs.existsSync(worktreeDir), 'worktree remains present while the phase1 agent is live');

    let worktreePresentWhenStopWasConfirmed = false;
    const observingLiveness = {
      observe(ref) {
        const state = processLiveness.observe(ref);
        if (ref === phaseResult.agentRef && state === 'dead') {
          worktreePresentWhenStopWasConfirmed = fs.existsSync(worktreeDir);
        }
        return state;
      },
    };
    cleanupResult = await boundedCleanup({
      pid: phaseResult.agentPid,
      processRef: phaseResult.agentRef,
      worktreeDir: phaseResult.reviewWtDir,
      workspace,
      pr,
      lockFile,
      lockOwner,
      liveness: observingLiveness,
      gracefulShutdownMs: 0,
      log: () => {},
    });
    assert.equal(cleanupResult.processStopped, true);
    assert.equal(worktreePresentWhenStopWasConfirmed, true, 'boundedCleanup confirms the agent stopped before removing its worktree');
    assert.equal(cleanupResult.worktreeCleaned, true);
    assert.equal(fs.existsSync(worktreeDir), false);
  } finally {
    if (phaseResult?.agentPid && !cleanupResult?.processStopped) {
      await boundedCleanup({
        pid: phaseResult.agentPid,
        processRef: phaseResult.agentRef,
        worktreeDir: phaseResult.reviewWtDir,
        workspace,
        pr,
        lockFile,
        lockOwner,
        gracefulShutdownMs: 0,
        log: () => {},
      });
    }
    if (lockOwner) processLiveness.release(lockOwner);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// Issue #825: Review Manager は終了前に自分の manifest 下書きを検査し、エラー文を読んで直してから終える。
// フェイクのエージェントCLIがプロンプトの MANIFEST_DRAFT / MANIFEST_CHECK だけを頼りに、
// 1回目は未知の葉IDを含む下書きを書いて検査し、返ったエラー文を記録してから正しい下書きで再検査する。
test('superviseReviewManager: phase1 self-check returns the validation error to the agent before it exits, and the corrected manifest is saved with the supervisor inputs', async () => {
  const testDir = path.join(tmpBase, 'phase1-manifest-self-check');
  const workspace = path.join(testDir, 'workspace');
  const home = path.join(testDir, 'home');
  const runtimeRoot = path.join(testDir, 'runtime');
  const agentScript = path.join(testDir, 'fake-reviewer.js');
  const checkLogFile = path.join(testDir, 'fake-reviewer-checks.json');
  const doneFile = path.join(testDir, 'fake-reviewer.done');
  const agentPidFile = path.join(testDir, 'fake-reviewer.pid');
  const pr = '716';
  const startedAt = '2026-12-10T01:00:00.000Z';
  const issueBody = 'fixture issue body for #825';
  const git = gitInitRepoWithCommit(workspace);
  const workspaceConfig = path.join(workspace, '.gh-maestro', 'config.json');
  fs.mkdirSync(path.dirname(workspaceConfig), { recursive: true });
  fs.writeFileSync(workspaceConfig, JSON.stringify({ skillAgentMap: { 'gh-maestro-reviewer': 'codex' } }), 'utf8');
  assert.equal(git(['add', '.gh-maestro/config.json']).status, 0);
  assert.equal(git(['commit', '-m', 'configure isolated review agent']).status, 0);
  const baseOid = git(['rev-parse', 'HEAD']).stdout.trim();

  const origin = path.join(testDir, 'origin.git');
  assert.equal(spawnSync('git', ['init', '--bare', origin], { encoding: 'utf8' }).status, 0);
  assert.equal(git(['remote', 'add', 'origin', origin]).status, 0);
  assert.equal(git(['push', 'origin', `HEAD:refs/pull/${pr}/head`]).status, 0);

  fs.mkdirSync(path.join(home, '.gh-maestro'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gh-maestro', 'config.json'), JSON.stringify({
    agents: {
      codex: {
        command: process.execPath,
        extraArgs: [agentScript, '--print'],
        nonInteractiveTokens: ['--print'],
        promptDelivery: 'positional',
      },
    },
  }), 'utf8');
  const ledger = [
    ['correctness/acceptance-criteria', 'Correctness'],
    ['correctness/logic-invariants', 'Correctness'],
    ['correctness/api-contract', 'Correctness'],
    ['correctness/concurrency', 'Correctness'],
    ['resilience-security/failure-recovery', 'Resilience & Security'],
    ['resilience-security/hostile-input', 'Resilience & Security'],
    ['maintainability/structure-naming', 'Maintainability'],
    ['maintainability/design-quality', 'Maintainability'],
    ['test-quality/test-quality', 'Test Quality'],
  ];
  fs.writeFileSync(agentScript, [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { spawnSync } = require('node:child_process');",
    "const instruction = process.argv.slice(2).find(arg => arg.startsWith('Read ') && arg.endsWith(' and execute it.'));",
    "if (!instruction) throw new Error('prompt file instruction missing');",
    "const promptPath = instruction.slice('Read '.length, -' and execute it.'.length);",
    "const prompt = fs.readFileSync(promptPath, 'utf8');",
    "const draftPath = (prompt.match(/^MANIFEST_DRAFT=(.+)$/m) || [])[1];",
    "const check = (prompt.match(/^MANIFEST_CHECK=node \"(.+)\" --context \"(.+)\"$/m) || []);",
    "if (!draftPath || !check[1]) throw new Error('MANIFEST_DRAFT or MANIFEST_CHECK missing from the prompt');",
    "const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();",
    `const ledger = ${JSON.stringify(ledger)};`,
    "const draft = {",
    `  pr: ${Number(pr)}, repo: 'owner/repo', headRefOid: head, changedFiles: ['a.txt'],`,
    "  coverage_ledger: { leaves: ledger.map(([id, trunk]) => ({ id, trunk, decision: 'adopted', rationale: null })) },",
    "  jobs: [",
    "    { id: 'job-1', aspect: 'Correctness', leaf_ids: ledger.slice(0, 4).map(([id]) => id).concat(['correctness/made-up-leaf']) },",
    "    { id: 'job-2', aspect: 'Resilience & Security', leaf_ids: ledger.slice(4, 6).map(([id]) => id) },",
    "    { id: 'job-3', aspect: 'Maintainability', leaf_ids: ledger.slice(6, 8).map(([id]) => id) },",
    "    { id: 'job-4', aspect: 'Test Quality', leaf_ids: ['test-quality/test-quality'] },",
    "  ],",
    "  parallelism: 'parallel',",
    "};",
    "const runCheck = () => {",
    "  const r = spawnSync(process.execPath, [check[1], '--context', check[2]], { encoding: 'utf8' });",
    "  return { status: r.status, stderr: r.stderr, stdout: r.stdout };",
    "};",
    "fs.mkdirSync(path.dirname(draftPath), { recursive: true });",
    "fs.writeFileSync(draftPath, JSON.stringify(draft), 'utf8');",
    "const first = runCheck();",
    "draft.jobs[0].leaf_ids = draft.jobs[0].leaf_ids.filter(id => id !== 'correctness/made-up-leaf');",
    "fs.writeFileSync(draftPath, JSON.stringify(draft), 'utf8');",
    "const second = runCheck();",
    `fs.writeFileSync(${JSON.stringify(checkLogFile)}, JSON.stringify([first, second]), 'utf8');`,
    `fs.writeFileSync(${JSON.stringify(agentPidFile)}, String(process.pid), 'utf8');`,
    `fs.writeFileSync(${JSON.stringify(doneFile)}, 'done', 'utf8');`,
    // 実際のエージェントは検査の後も最終応答を返すまで動いている。検査直後に終了させると、
    // スーパーバイザのポーリング間隔より先に終了してしまい、この再現から外れる。
    'setTimeout(() => process.exit(0), 2000);',
  ].join('\n'), 'utf8');

  const isolatedEnvKeys = ['HOME', 'USERPROFILE', 'GH_MAESTRO_RUNTIME_DIR', 'GH_MAESTRO_WORKSPACE', 'GH_MAESTRO_WORKER', 'GH_MAESTRO_ISSUE', 'ISSUE'];
  const previousEnv = new Map(isolatedEnvKeys.map(key => [key, process.env[key]]));
  const originalEnv = cleanSpawnEnv();
  for (const key of isolatedEnvKeys) {
    if (Object.prototype.hasOwnProperty.call(originalEnv, key)) process.env[key] = originalEnv[key];
    else delete process.env[key];
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.GH_MAESTRO_RUNTIME_DIR = runtimeRoot;
  process.env.GH_MAESTRO_WORKSPACE = workspace;

  let phaseResult;
  let lockOwner;
  let manifestSeenByJobs = null;
  const lockFile = reviewArtifactPath(workspace, pr, '.running');
  try {
    const skillPath = resolveSkillMdPath('codex', process.execPath, 'gh-maestro-reviewer');
    assert.ok(skillPath, 'the repository agent map resolves the isolated Codex skill path');
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, 'isolated test skill\n', 'utf8');
    lockOwner = processLiveness.captureSelf({ workspace, kind: 'review-manager', name: `test-${pr}` });
    // ジョブは実行しない。フェーズ1を抜けてジョブ実行に渡った manifest だけを観測する。
    _setRunReviewJobsOnce(({ manifestPath }) => {
      manifestSeenByJobs = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      return { status: 2, error: null };
    });
    phaseResult = await superviseReviewManager({
      pr,
      repo: 'owner/repo',
      workspace,
      ghDir: path.join(workspace, '.gh-maestro'),
      lockFile,
      lockOwner,
      logFile: reviewArtifactPath(workspace, pr, '.log'),
      outputFile: reviewArtifactPath(workspace, pr, '.json'),
      deadlineMs: 15000,
      issue: 825,
      startedAt,
      log: () => {},
      signal: { aborted: false },
      readPrBaseFn: () => ({ ok: true, baseSha: baseOid }),
      readIssueBodyFn: () => ({ ok: true, body: issueBody }),
    });

    const waitUntil = Date.now() + 10000;
    while (!fs.existsSync(doneFile) && Date.now() < waitUntil) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(fs.existsSync(doneFile), 'the fake agent finished both checks');
    const [first, second] = JSON.parse(fs.readFileSync(checkLogFile, 'utf8'));
    assert.equal(first.status, 1, 'the invalid draft is rejected before the agent exits');
    assert.ok(first.stderr.includes('correctness/made-up-leaf'), first.stderr);
    assert.equal(second.status, 0, second.stderr);

    assert.ok(manifestSeenByJobs, 'the corrected manifest passed the post-exit check and reached the job run');

    const expectedInputs = {
      reviewInstructions: { baseRefOid: baseOid, status: 'absent' },
      issueBodyEvidence: { status: 'available', body: issueBody },
      reviewGenerationStartTime: startedAt,
    };
    for (const [key, value] of Object.entries(expectedInputs)) {
      assert.deepEqual(manifestSeenByJobs[key], value, `saved manifest carries ${key}`);
    }
    const saved = reviewCheckpoint.load(workspace, pr, () => ({ valid: true, errors: [] }));
    assert.ok(saved, 'a checkpoint was created');
    for (const [key, value] of Object.entries(expectedInputs)) {
      assert.deepEqual(saved.state.manifest[key], value, `checkpoint manifest carries ${key}`);
    }
    assert.deepEqual(saved.state.manifest.jobs[0].leaf_ids, ledger.slice(0, 4).map(([id]) => id));
  } finally {
    _setRunReviewJobsOnce(null);
    // worktree を消す前に、フェイクのエージェント（cwd が worktree）の終了を待つ。
    if (fs.existsSync(agentPidFile)) {
      const agentPid = Number(fs.readFileSync(agentPidFile, 'utf8'));
      const exitDeadline = Date.now() + 10000;
      const exists = () => { try { process.kill(agentPid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
      while (exists() && Date.now() < exitDeadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    await boundedCleanup({
      pid: null,
      processRef: null,
      worktreeDir: phaseResult ? phaseResult.reviewWtDir : reviewWorktreeDir(workspace, pr),
      workspace,
      pr,
      lockFile,
      lockOwner,
      gracefulShutdownMs: 0,
      log: () => {},
    });
    if (lockOwner) processLiveness.release(lockOwner);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('setupReviewWorktree: 作成した worktree から workspace の node_modules を参照できる（junction 経由）', () => {
  const ws = path.join(tmpBase, 'setup-link-ws');
  const git = gitInitRepoWithCommit(ws);
  fs.mkdirSync(path.join(ws, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'node_modules', 'marker.txt'), 'marker', 'utf8');

  // PR head を refs/pull/77/head として持つ origin（ローカルの bare リポジトリ）を用意する
  const origin = path.join(tmpBase, 'setup-link-origin.git');
  assert.equal(spawnSync('git', ['init', '--bare', origin], { encoding: 'utf8' }).status, 0);
  assert.equal(git(['remote', 'add', 'origin', origin]).status, 0);
  assert.equal(git(['push', 'origin', 'HEAD:refs/pull/77/head']).status, 0);

  const dir = setupReviewWorktree(ws, '77', () => {});
  try {
    // linkNodeModules が junction を張っていなければ、この参照は失敗する
    assert.equal(fs.readFileSync(path.join(dir, 'node_modules', 'marker.txt'), 'utf8'), 'marker');
  } finally {
    teardownReviewWorktree(ws, '77', () => {});
  }
});

test('setupReviewWorktree fetches a base commit OID that is not reachable from the PR head', () => {
  const fixture = path.join(tmpBase, 'setup-base-fetch');
  const builder = path.join(fixture, 'builder');
  const origin = path.join(fixture, 'origin.git');
  const workspace = path.join(fixture, 'workspace');
  fs.mkdirSync(fixture, { recursive: true });
  const builderGit = gitInitRepoWithCommit(builder);
  const common = builderGit(['rev-parse', 'HEAD']).stdout.trim();
  assert.equal(builderGit(['branch', '-M', 'main']).status, 0);
  assert.equal(spawnSync('git', ['init', '--bare', origin], { encoding: 'utf8' }).status, 0);
  assert.equal(builderGit(['remote', 'add', 'origin', origin]).status, 0);
  assert.equal(builderGit(['push', '-u', 'origin', 'main']).status, 0);

  assert.equal(builderGit(['checkout', '-b', 'review-head', common]).status, 0);
  fs.writeFileSync(path.join(builder, 'head.txt'), 'head', 'utf8');
  assert.equal(builderGit(['add', 'head.txt']).status, 0);
  assert.equal(builderGit(['commit', '-m', 'PR head']).status, 0);
  const headOid = builderGit(['rev-parse', 'HEAD']).stdout.trim();
  assert.equal(builderGit(['push', 'origin', 'HEAD:refs/pull/77/head']).status, 0);
  assert.equal(builderGit(['push', 'origin', 'HEAD:refs/heads/review-head']).status, 0);

  assert.equal(builderGit(['checkout', 'main']).status, 0);
  fs.writeFileSync(path.join(builder, 'REVIEW.md'), 'Base review policy\n', 'utf8');
  assert.equal(builderGit(['add', 'REVIEW.md']).status, 0);
  assert.equal(builderGit(['commit', '-m', 'base policy']).status, 0);
  const baseOid = builderGit(['rev-parse', 'HEAD']).stdout.trim();
  assert.equal(builderGit(['push', 'origin', 'main']).status, 0);

  assert.equal(spawnSync('git', ['clone', '--no-local', '--single-branch', '--branch', 'review-head', origin, workspace], { encoding: 'utf8' }).status, 0);
  const workspaceGit = (args) => spawnSync('git', ['-C', workspace, ...args], { encoding: 'utf8' });
  assert.notEqual(workspaceGit(['cat-file', '-e', `${baseOid}^{commit}`]).status, 0);

  const reviewWorktree = setupReviewWorktree(workspace, '77', () => {}, baseOid);
  try {
    assert.equal(workspaceGit(['cat-file', '-e', `${baseOid}^{commit}`]).status, 0);
    const blobOid = builderGit(['rev-parse', `${baseOid}:REVIEW.md`]).stdout.trim();
    fs.writeFileSync(path.join(builder, 'REVIEW.md'), 'Advanced base policy\n', 'utf8');
    assert.equal(builderGit(['add', 'REVIEW.md']).status, 0);
    assert.equal(builderGit(['commit', '-m', 'advance base policy']).status, 0);
    assert.equal(builderGit(['push', 'origin', 'main']).status, 0);

    const loaded = loadReviewInstructionsSnapshot(workspace, {
      baseRefOid: baseOid, status: 'present', blobOid,
    });
    assert.equal(loaded.content, 'Base review policy\n');
    assert.equal(spawnSync('git', ['-C', reviewWorktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), headOid);
  } finally {
    teardownReviewWorktree(workspace, '77', () => {});
  }
});

test('teardownReviewWorktree: junction を除去しても、リンク先の node_modules は残る', () => {
  // 検証対象は「リンク先を巻き込まない」という結果であり、呼び出し順は固定しない。
  const ws = path.join(tmpBase, 'teardown-junction-ws');
  fs.mkdirSync(ws, { recursive: true });
  const external = path.join(tmpBase, 'teardown-junction-external', 'node_modules');
  fs.mkdirSync(external, { recursive: true });
  fs.writeFileSync(path.join(external, 'keep.txt'), 'keep', 'utf8');

  const dir = reviewWorktreeDir(ws, '78');
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(external, path.join(dir, 'node_modules'), 'junction');

  teardownReviewWorktree(ws, '78', () => {});

  assert.equal(fs.existsSync(path.join(external, 'keep.txt')), true, 'リンク先の node_modules を消さない');
  assert.equal(fs.existsSync(dir), false, 'worktree ディレクトリは破棄される');
});

// ── boundedCleanup: worktree 破棄の条件（退行経路3） ─────────────────────────
// 検証対象: プロセスが停止確認できた（processStopped）か、起動前の pid が無い（pid == null）ときだけ
// worktree を破棄する。停止を確認できなければ（unknown）worktree を残す。
// 担当テストは worktreeDir・workspace・pr を渡して worktree 経路を通す。
// 生死の判定だけを注入し、プロセスは実際には停止させない（unknown と dead のみを返す）。

// resource key は 64 桁の16進数（process-liveness の RESOURCE_KEY_RE）
const KEY_STOPPED = 'a'.repeat(64);
const KEY_UNKNOWN = 'b'.repeat(64);

test('boundedCleanup: 停止を確認できたら worktree を破棄し、停止できなければ残す', async () => {
  const ws = path.join(tmpBase, 'bounded-wt-ws');
  fs.mkdirSync(ws, { recursive: true });
  const dir = reviewWorktreeDir(ws, '79');
  // endpoint の照会結果だけを注入する（resource key を持つ参照でのみ生死判定が走る）
  const liveness = processLiveness.createLiveness({
    probeEndpoint: (endpoint) => (endpoint.includes(KEY_STOPPED.slice(0, 16)) ? 'dead' : 'unknown'),
    readStartTime: () => '2026-08-28T00:00:00.000Z',
  });

  // 1. 停止を確認（dead）→ worktree を破棄する
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'f.txt'), 'x', 'utf8');
  const stopped = await boundedCleanup({
    pid: 4242, processRef: liveness.captureProcess(4242, KEY_STOPPED), worktreeDir: dir, workspace: ws, pr: '79',
    lockFile: null, liveness, log: () => {}, gracefulShutdownMs: 0,
  });
  assert.equal(stopped.processStopped, true);
  assert.equal(stopped.worktreeCleaned, true);
  assert.equal(fs.existsSync(dir), false, '停止確認後は worktree を破棄する');

  // 2. 生死を判定できない（unknown）→ worktree を残す（kill も行われない）
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'f.txt'), 'x', 'utf8');
  // 自分が書いた lease（manager.running）を置く。生死を判定できないときは lease も残す。
  const lockFile = path.join(ws, 'manager.running');
  const lockOwner = liveness.captureProcess(4243, KEY_UNKNOWN);
  fs.writeFileSync(lockFile, JSON.stringify(liveness.writeRef({}, lockOwner)), 'utf8');
  const unknown = await boundedCleanup({
    pid: 4243, processRef: liveness.captureProcess(4243, KEY_UNKNOWN), worktreeDir: dir, workspace: ws, pr: '79',
    lockFile, lockOwner, liveness, log: () => {}, gracefulShutdownMs: 0,
  });
  assert.equal(unknown.processStopped, false);
  assert.equal(unknown.worktreeCleaned, false);
  assert.equal(unknown.leaseReleased, false);
  assert.equal(fs.existsSync(path.join(dir, 'f.txt')), true, '生死を判定できないときは worktree を残す');
  assert.equal(fs.existsSync(lockFile), true, '生死を判定できないときは lease（manager.running）を残す');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(lockFile, { force: true });

  // 3. 起動前の pid が無い（pid == null）→ worktree を破棄する
  fs.mkdirSync(dir, { recursive: true });
  const noPid = await boundedCleanup({
    pid: null, worktreeDir: dir, workspace: ws, pr: '79',
    lockFile: null, liveness, log: () => {}, gracefulShutdownMs: 0,
  });
  assert.equal(noPid.worktreeCleaned, true);
  assert.equal(fs.existsSync(dir), false);
});

