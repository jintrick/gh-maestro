'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { withTempDir } = require('../scripts/shared/temp-directory');
const { installLivenessTestAdapter } = require('./helpers/process-liveness-test-double');

installLivenessTestAdapter();

const processLiveness = require('../scripts/shared/process-liveness');
const headlessLaunch = require('../scripts/shared/headless-launch');
const closedPrGuard = require('../scripts/shared/closed-pr-guard');
const { clearContract } = require('../scripts/shared/response-contract');
const { readModelPhase, writeModelPhase, modelPhasePath } = require('../scripts/shared/model-phase');
const { main: setResponseContract } = require('../scripts/set-response-contract');

test('model phase integration: 計画中の再開・工程6の承認・計画修正の依頼の配送・失敗時の記録', () => {
  withTempDir('ghm-model-phase-integration-', workspace => {
    const workerName = 'issue-725-senior-coder-model-phase-integration';
    const skill = 'gh-maestro-senior-coder';
    const agentId = 'codex-model-phase-test';
    const home = path.join(workspace, 'home');
    const worktree = path.join(workspace, '.gh-maestro', 'worktrees', workerName);
    const meta = path.join(workspace, '.gh-maestro');
    fs.mkdirSync(path.join(home, '.gh-maestro'), { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(home, '.gh-maestro', 'config.json'), JSON.stringify({
      agents: {
        [agentId]: {
          extends: 'codex',
          extraArgs: ['--config', 'model=implementation-model'],
          planExtraArgs: ['--config', 'model=planning-model'],
        },
      },
    }), 'utf8');

    const originalWorkers = {
      orchestrator: { agentId: null },
      [workerName]: {
        pid: process.pid,
        resourceKey: 'a'.repeat(64),
        instanceId: 'worker-phase-generation',
        startTime: '2026-11-02T00:00:00.000Z',
        logPath: path.join(meta, 'worker.log'),
        agentId,
        issue: 725,
        skill,
      },
    };
    fs.mkdirSync(meta, { recursive: true });
    fs.writeFileSync(path.join(meta, 'workers.json'), JSON.stringify(originalWorkers, null, 2), 'utf8');

    const launchArgs = [];
    // 起動の失敗を差し込むための口。worker-supervisor は読み込み時に起動関数を取り込むため、
    // 差し替えた関数そのものは入れ替えず、この口で失敗させる。
    let failNextLaunch = null;
    const originalLaunch = headlessLaunch.launchAgentHeadless;
    headlessLaunch.launchAgentHeadless = ({ argv, cwd, logPath }) => {
      if (failNextLaunch) {
        const fail = failNextLaunch;
        failNextLaunch = null;
        fail();
      }
      launchArgs.push({ argv: [...argv], cwd, logPath });
      const processRef = processLiveness.captureSelf({ workspace, kind: 'worker', name: workerName });
      return { pid: process.pid, processRef, logPath };
    };
    closedPrGuard._setListFn(() => ({ status: 0, stdout: '[]', stderr: '' }));

    try {
      const supervisor = require('../scripts/worker-supervisor');
      supervisor._setSleep(() => {});

      const deliver = (body, { modelPhase = null } = {}) => supervisor.tryResumeAndDeliver({
        workerName,
        agentId,
        skill,
        issue: '725',
        modelPhase,
        message: { from: 'orchestrator', body },
        workspace,
        homedir: home,
      });

      const approve = () => {
        const result = setResponseContract([
          '--issue', '725', '--skill', skill, '--type', 'artifact-or-message', '--artifact', 'pr',
          '--workspace', workspace,
        ], {
          prepareScriptGuidanceFn: () => '',
          recordCycleEventFn: () => ({ ok: true }),
        });
        assert.equal(result.code, 0, result.errLines.join('\n'));
        // 契約は配送の確定で消費される。消費されても記録は変わらないことを毎回確かめる。
        clearContract(workspace, workerName);
      };
      const lastArgv = () => launchArgs[launchArgs.length - 1].argv;
      const assertLaunchedWith = (phase, label) => {
        const other = phase === 'planning' ? 'implementation' : 'planning';
        assert.ok(lastArgv().includes(`model=${phase}-model`), label);
        assert.equal(lastArgv().includes(`model=${other}-model`), false, label);
        assert.ok(lastArgv().includes('resume'), `${label}: 同じ会話を再開する`);
      };

      // spawn-worker.js は起動前に計画中を記録する（workers.json には modelPhase を書かない）。
      writeModelPhase(workspace, workerName, 'planning');

      // 承認前の追加指示は計画用のモデルで再開する。
      const beforeApproval = deliver('計画に追記してください');
      assert.equal(beforeApproval.success, true, beforeApproval.error);
      assertLaunchedWith('planning', '承認前の再開');
      assert.deepEqual(launchArgs[0].argv.slice(1, 5), [
        'exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '--config',
      ]);

      // 工程6の承認で実装中になる。workers.json は書き換えない。
      const workersBeforeApproval = fs.readFileSync(path.join(meta, 'workers.json'), 'utf8');
      approve();
      assert.equal(fs.readFileSync(path.join(meta, 'workers.json'), 'utf8'), workersBeforeApproval);
      assert.equal(readModelPhase(workspace, workerName), 'implementation');

      // 承認後の普通の指示（実装・レビュー修正）は実装用のモデルで再開する。
      for (const body of ['implement approved plan', 'fix review findings']) {
        const result = deliver(body);
        assert.equal(result.success, true, result.error);
        assertLaunchedWith('implementation', body);
      }
      assert.deepEqual(
        launchArgs.map(({ argv }) => argv.slice(argv.indexOf('resume'), argv.indexOf('resume') + 2)),
        [['resume', '--last'], ['resume', '--last'], ['resume', '--last']],
        'every launch continues the same CLI session rather than starting a new conversation',
      );
      assert.equal(readModelPhase(workspace, workerName), 'implementation');

      // 実装担当が計画修正の依頼を送る。記録を変えるのは送信時ではなく配送時。
      const msgSend = require('../scripts/msg-send');
      const postedBodies = [];
      msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
      msgSend._setGhIssueComment((issue, body) => {
        postedBodies.push(body);
        return { status: 0, stdout: 'https://github.com/test/repo/issues/725#issuecomment-1\n' };
      });
      msgSend._setEnsureStatusPane(() => ({ ok: false, stage: 'launch', error: 'not in test' }));
      try {
        const revision = msgSend.main(
          ['--plan-revision', '--stdin', '--workspace', workspace],
          { GH_MAESTRO_WORKER: workerName },
          { readStdinFn: () => '計画にある関数 foo が実物には無い', isStdinTTY: () => false },
        );
        assert.equal(revision.code, 0, revision.errLines.join('\n'));
        assert.equal(postedBodies.length, 1);
      } finally {
        msgSend._resetGhIssueComment();
      }
      assert.equal(readModelPhase(workspace, workerName), 'implementation', '送信しただけでは記録を変えない');

      const afterRevisionRequest = deliver(postedBodies[0]);
      assert.equal(afterRevisionRequest.success, true, afterRevisionRequest.error);
      assertLaunchedWith('planning', '計画修正の依頼の配送');
      assert.equal(readModelPhase(workspace, workerName), 'planning');

      // 計画中に届く差し戻しも計画用のモデル。もう一度承認されると実装用のモデルに戻る。
      assert.equal(deliver('差し戻し: ここを直して').success, true);
      assertLaunchedWith('planning', '計画修正中の差し戻し');
      approve();
      assert.equal(deliver('implement revised plan').success, true);
      assertLaunchedWith('implementation', '再承認後の再開');

      // 承認後に orchestrator が計画の立て直しを依頼する（人間の依頼・レビューの指摘など）。
      const { parseMarker } = require('../scripts/msg-poll');
      const orchestratorBodies = [];
      // 宛先は稼働中として登録されているため、送信拒否ガードが報告状況を GitHub へ照会する。
      // 実際の gh を呼ばず、照会できなかったとき（拒否しない）の応答に固定する。
      msgSend._setGhListComments(() => ({ status: 1, stdout: '', stderr: 'not in test' }));
      msgSend._setGhIssueComment((issue, body) => {
        orchestratorBodies.push(body);
        return { status: 0, stdout: 'https://github.com/test/repo/issues/725#issuecomment-2\n' };
      });
      try {
        const replan = msgSend.main(
          ['--issue', '725', '--skill', skill, '--plan-revision', '--stdin', '--workspace', workspace],
          { GH_MAESTRO_WORKER: 'orchestrator' },
          { readStdinFn: () => 'レビューの指摘で設計を見直す', isStdinTTY: () => false },
        );
        assert.equal(replan.code, 0, replan.errLines.join('\n'));
      } finally {
        msgSend._resetGhIssueComment();
      }
      assert.equal(orchestratorBodies.length, 1);
      assert.equal(readModelPhase(workspace, workerName), 'implementation', '送信しただけでは記録を変えない');
      assert.equal(parseMarker(orchestratorBodies[0]).to, workerName, 'worker-supervisor は宛先がこのワーカーのコメントを配送する');
      const replanBody = orchestratorBodies[0];

      const afterReplanRequest = deliver(replanBody);
      assert.equal(afterReplanRequest.success, true, afterReplanRequest.error);
      assertLaunchedWith('planning', 'orchestrator からの計画の立て直し');
      assert.equal(readModelPhase(workspace, workerName), 'planning');

      // 旧形式（Issue #835 以前）の承認済みワーカー: 新しい記録が無く、workers.json の modelPhase が
      // planning で、旧承認記録がある。普通の指示は実装用、計画修正の依頼は計画用のモデルで再開し、
      // 依頼の配送で新しい記録が計画中として書かれる。
      fs.rmSync(modelPhasePath(workspace, workerName));
      const legacyApprovalFile = path.join(meta, 'records', 'issue', '725', 'workers', workerName, 'implementation-approved.json');
      fs.writeFileSync(legacyApprovalFile, JSON.stringify({
        schemaVersion: 1, issue: 725, workerName, approvedAt: '2026-12-01T00:00:00.000Z',
      }), 'utf8');
      assert.equal(deliver('legacy: continue implementation', { modelPhase: 'planning' }).success, true);
      assertLaunchedWith('implementation', '旧形式の承認済みワーカーの普通の指示');
      assert.equal(deliver(replanBody, { modelPhase: 'planning' }).success, true);
      assertLaunchedWith('planning', '旧形式の承認済みワーカーへの計画修正の依頼');
      assert.equal(readModelPhase(workspace, workerName, { legacyWorkersModelPhase: 'planning' }), 'planning');
      assert.equal(deliver('legacy: 差し戻し', { modelPhase: 'planning' }).success, true);
      assertLaunchedWith('planning', '旧形式のワーカーも以後は新しい記録で選ぶ');

      // (a) 起動に失敗したら記録は変わらない（依頼は再試行される）。
      approve();
      const launchesBeforeFailedLaunch = launchArgs.length;
      failNextLaunch = () => { throw new Error('spawn failed in test'); };
      const failedLaunch = deliver(replanBody);
      assert.equal(failedLaunch.success, false);
      assert.equal(failedLaunch.method, 'resume-failed');
      assert.equal(launchArgs.length, launchesBeforeFailedLaunch);
      assert.equal(readModelPhase(workspace, workerName), 'implementation', '届かなかった依頼で記録を変えてはならない');

      // (b) 起動後に workers.json の更新だけが失敗したときは、ワーカーは計画用のモデルで
      // 動いているので、記録も計画中になっている。
      const workersJsonPath = path.join(meta, 'workers.json');
      const workersJsonBeforeUpdateFailure = fs.readFileSync(workersJsonPath, 'utf8');
      failNextLaunch = () => {
        // 起動は成功させ、その後の workers.json 更新でエントリが見つからないようにする
        const workers = JSON.parse(workersJsonBeforeUpdateFailure);
        delete workers[workerName];
        fs.writeFileSync(workersJsonPath, JSON.stringify(workers, null, 2), 'utf8');
      };
      let updateFailure;
      try {
        updateFailure = deliver(replanBody);
      } finally {
        fs.writeFileSync(workersJsonPath, workersJsonBeforeUpdateFailure, 'utf8');
      }
      assert.equal(updateFailure.success, false);
      assert.equal(updateFailure.method, 'resume-failed');
      assert.equal(launchArgs.length, launchesBeforeFailedLaunch + 1);
      assertLaunchedWith('planning', 'workers.json 更新失敗時の起動');
      assert.equal(readModelPhase(workspace, workerName), 'planning', '記録は動いているモデルと一致する');

      // (c) 起動後に記録を書けなければ、依頼は届いているので配送は成功とし、orchestrator に1回知らせる。
      approve();
      const notifications = [];
      supervisor._setNotifyOrchestrator((params) => {
        notifications.push(params);
        return { status: 0, stdout: '', stderr: '' };
      });
      const phaseFile = modelPhasePath(workspace, workerName);
      failNextLaunch = () => {
        // 記録を読んだ後・書く前に、記録の位置をディレクトリにして書き込みを必ず失敗させる
        fs.rmSync(phaseFile);
        fs.mkdirSync(phaseFile);
      };
      let writeFailure;
      try {
        writeFailure = deliver(replanBody);
      } finally {
        supervisor._setNotifyOrchestrator(supervisor._notifyOrchestrator);
      }
      assert.equal(writeFailure.success, true, writeFailure.error);
      assertLaunchedWith('planning', '記録の書き込み失敗時の起動');
      assert.equal(notifications.length, 1, '記録と動いているモデルの食い違いを orchestrator に知らせる');
      assert.ok(notifications[0].body.includes(workerName));
      assert.ok(notifications[0].body.includes(phaseFile));

      // (d) 記録が壊れていたら、計画修正の依頼でも起動せず、上書きもしない。
      fs.rmSync(phaseFile, { recursive: true });
      fs.writeFileSync(phaseFile, '{broken', 'utf8');
      const launchesBeforeCorrupt = launchArgs.length;
      const corrupt = deliver(replanBody);
      assert.equal(corrupt.success, false);
      assert.equal(corrupt.method, 'resume-failed');
      assert.equal(launchArgs.length, launchesBeforeCorrupt, '壊れた記録のまま起動してはならない');
      assert.equal(fs.readFileSync(phaseFile, 'utf8'), '{broken', '壊れた記録を上書きしてはならない');
    } finally {
      headlessLaunch.launchAgentHeadless = originalLaunch;
      closedPrGuard._resetListFn();
    }
  });
});
