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
const { clearContract, contractPath } = require('../scripts/shared/response-contract');
const { readImplementationApproval } = require('../scripts/shared/implementation-approval');
const { main: setResponseContract } = require('../scripts/set-response-contract');

test('model phase integration: 計画中の再開・工程6の承認記録・承認後の同一会話再開', () => {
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
        modelPhase: 'planning',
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

      const deliver = (body, { modelPhase = 'planning' } = {}) => supervisor.tryResumeAndDeliver({
        workerName,
        agentId,
        skill,
        issue: '725',
        modelPhase,
        message: { from: 'orchestrator', body },
        workspace,
        homedir: home,
      });

      const beforeApproval = deliver('plan revision');
      assert.equal(beforeApproval.success, true, beforeApproval.error);
      assert.ok(launchArgs[0].argv.includes('model=planning-model'));
      assert.equal(launchArgs[0].argv.includes('model=implementation-model'), false);
      assert.deepEqual(launchArgs[0].argv.slice(1, 5), [
        'exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '--config',
      ]);
      assert.ok(launchArgs[0].argv.includes('resume'));
      assert.ok(launchArgs[0].argv.includes('--last'));

      const workersBeforeApproval = fs.readFileSync(path.join(meta, 'workers.json'), 'utf8');
      const approvalResult = setResponseContract([
        '--issue', '725', '--skill', skill, '--type', 'artifact-or-message', '--artifact', 'pr',
        '--workspace', workspace,
      ], {
        prepareScriptGuidanceFn: () => '',
        recordCycleEventFn: () => ({ ok: true }),
      });
      assert.equal(approvalResult.code, 0, approvalResult.errLines.join('\n'));
      assert.equal(fs.readFileSync(path.join(meta, 'workers.json'), 'utf8'), workersBeforeApproval);
      assert.ok(fs.existsSync(contractPath(workspace, workerName)));

      clearContract(workspace, workerName);
      assert.ok(readImplementationApproval(workspace, workerName));

      const afterApproval = deliver('implement approved plan');
      assert.equal(afterApproval.success, true, afterApproval.error);
      assert.ok(launchArgs[1].argv.includes('model=implementation-model'));
      assert.equal(launchArgs[1].argv.includes('model=planning-model'), false);
      assert.ok(launchArgs[1].argv.includes('resume'));
      assert.ok(launchArgs[1].argv.includes('--last'));
      assert.deepEqual(
        launchArgs.map(({ argv }) => argv.slice(argv.indexOf('resume'), argv.indexOf('resume') + 2)),
        [['resume', '--last'], ['resume', '--last']],
        'both launches continue the same CLI session rather than starting a new conversation',
      );
      assert.ok(readImplementationApproval(workspace, workerName), 'approval remains after contract cleanup and resume');

      // 実装中に計画に無い判断が要ると分かったら、実装担当が計画修正の依頼を送る。
      // 依頼を配送すると計画用のモデルで再開して承認記録が消え、もう一度承認されると実装用のモデルに戻る。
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
      assert.ok(readImplementationApproval(workspace, workerName), '記録を消すのは送信時ではなく配送時');

      const afterRevisionRequest = deliver(postedBodies[0]);
      assert.equal(afterRevisionRequest.success, true, afterRevisionRequest.error);
      assert.equal(readImplementationApproval(workspace, workerName), null);
      assert.ok(launchArgs[2].argv.includes('model=planning-model'));
      assert.equal(launchArgs[2].argv.includes('model=implementation-model'), false);
      assert.ok(launchArgs[2].argv.includes('resume'), 'the plan is revised in the same conversation');

      const reapproval = setResponseContract([
        '--issue', '725', '--skill', skill, '--type', 'artifact-or-message', '--artifact', 'pr',
        '--workspace', workspace,
      ], {
        prepareScriptGuidanceFn: () => '',
        recordCycleEventFn: () => ({ ok: true }),
      });
      assert.equal(reapproval.code, 0, reapproval.errLines.join('\n'));
      clearContract(workspace, workerName);
      const afterReapproval = deliver('implement revised plan');
      assert.equal(afterReapproval.success, true, afterReapproval.error);
      assert.ok(launchArgs[3].argv.includes('model=implementation-model'));
      assert.equal(launchArgs[3].argv.includes('model=planning-model'), false);

      // 承認後に orchestrator が計画の立て直しを依頼する（人間の依頼・レビューの指摘など）。
      // 依頼は宛先へ配送され、配送時に宛先の承認記録が消えて計画用のモデルで再開する。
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
      assert.ok(readImplementationApproval(workspace, workerName), '記録を消すのは送信時ではなく配送時');
      const replanMarker = parseMarker(orchestratorBodies[0]);
      assert.equal(replanMarker.to, workerName, 'worker-supervisor は宛先がこのワーカーのコメントを配送する');

      const afterReplanRequest = deliver(orchestratorBodies[0]);
      assert.equal(afterReplanRequest.success, true, afterReplanRequest.error);
      assert.equal(readImplementationApproval(workspace, workerName), null);
      assert.ok(launchArgs[4].argv.includes('model=planning-model'));
      assert.equal(launchArgs[4].argv.includes('model=implementation-model'), false);
      assert.ok(launchArgs[4].argv.includes('resume'), 'the plan is rebuilt in the same conversation');

      // 計画状態の記録（modelPhase）が無い旧形式のワーカーでも、計画修正の依頼は計画用のモデルで再開する。
      const legacyApproval = setResponseContract([
        '--issue', '725', '--skill', skill, '--type', 'artifact-or-message', '--artifact', 'pr',
        '--workspace', workspace,
      ], {
        prepareScriptGuidanceFn: () => '',
        recordCycleEventFn: () => ({ ok: true }),
      });
      assert.equal(legacyApproval.code, 0, legacyApproval.errLines.join('\n'));
      clearContract(workspace, workerName);
      const legacyReplan = deliver(orchestratorBodies[0], { modelPhase: null });
      assert.equal(legacyReplan.success, true, legacyReplan.error);
      assert.equal(readImplementationApproval(workspace, workerName), null);
      assert.ok(launchArgs[5].argv.includes('model=planning-model'));
      assert.equal(launchArgs[5].argv.includes('model=implementation-model'), false);

      // 起動に失敗したら、配送の前に消した承認記録を元の内容で書き戻す（依頼は再試行される）。
      const { implementationApprovalPath } = require('../scripts/shared/implementation-approval');
      const approvalForFailures = setResponseContract([
        '--issue', '725', '--skill', skill, '--type', 'artifact-or-message', '--artifact', 'pr',
        '--workspace', workspace,
      ], {
        prepareScriptGuidanceFn: () => '',
        recordCycleEventFn: () => ({ ok: true }),
      });
      assert.equal(approvalForFailures.code, 0, approvalForFailures.errLines.join('\n'));
      clearContract(workspace, workerName);
      const approvalBeforeFailedLaunch = readImplementationApproval(workspace, workerName);
      assert.ok(approvalBeforeFailedLaunch);
      const launchesBeforeFailedLaunch = launchArgs.length;
      failNextLaunch = () => { throw new Error('spawn failed in test'); };
      const failedLaunch = deliver(orchestratorBodies[0]);
      assert.equal(launchArgs.length, launchesBeforeFailedLaunch);
      assert.equal(failedLaunch.success, false);
      assert.equal(failedLaunch.method, 'resume-failed');
      assert.deepEqual(
        readImplementationApproval(workspace, workerName),
        approvalBeforeFailedLaunch,
        '届かなかった依頼で承認記録を失ってはならない',
      );

      // 起動後に workers.json の更新だけが失敗したときは、ワーカーは計画用のモデルで動いているので
      // 承認記録を書き戻さない（書き戻すと、その後の差し戻しが実装用のモデルで届く）。
      const workersJsonPath = path.join(meta, 'workers.json');
      const workersJsonBeforeUpdateFailure = fs.readFileSync(workersJsonPath, 'utf8');
      const launchesBeforeUpdateFailure = launchArgs.length;
      failNextLaunch = () => {
        // 起動は成功させ、その後の workers.json 更新でエントリが見つからないようにする
        const workers = JSON.parse(workersJsonBeforeUpdateFailure);
        delete workers[workerName];
        fs.writeFileSync(workersJsonPath, JSON.stringify(workers, null, 2), 'utf8');
      };
      let updateFailure;
      try {
        updateFailure = deliver(orchestratorBodies[0]);
      } finally {
        fs.writeFileSync(workersJsonPath, workersJsonBeforeUpdateFailure, 'utf8');
      }
      assert.equal(updateFailure.success, false);
      assert.equal(updateFailure.method, 'resume-failed');
      assert.equal(launchArgs.length, launchesBeforeUpdateFailure + 1);
      assert.ok(launchArgs[launchArgs.length - 1].argv.includes('model=planning-model'));
      assert.equal(
        readImplementationApproval(workspace, workerName),
        null,
        '計画用のモデルで動いているワーカーの承認記録を書き戻してはならない',
      );

      // 書き戻しの失敗を確かめるため、承認記録を作り直す。
      const approvalForRestoreFailure = setResponseContract([
        '--issue', '725', '--skill', skill, '--type', 'artifact-or-message', '--artifact', 'pr',
        '--workspace', workspace,
      ], {
        prepareScriptGuidanceFn: () => '',
        recordCycleEventFn: () => ({ ok: true }),
      });
      assert.equal(approvalForRestoreFailure.code, 0, approvalForRestoreFailure.errLines.join('\n'));
      clearContract(workspace, workerName);

      // 書き戻しにも失敗したら、resume-failed のまま orchestrator に1回知らせる。
      const notifications = [];
      supervisor._setNotifyOrchestrator((params) => {
        notifications.push(params);
        return { status: 0, stdout: '', stderr: '' };
      });
      failNextLaunch = () => {
        // 記録の位置をディレクトリにして、書き戻しを必ず失敗させる
        fs.mkdirSync(implementationApprovalPath(workspace, workerName), { recursive: true });
        throw new Error('spawn failed in test');
      };
      let failedRestore;
      try {
        failedRestore = deliver(orchestratorBodies[0]);
      } finally {
        supervisor._setNotifyOrchestrator(supervisor._notifyOrchestrator);
      }
      assert.equal(failedRestore.success, false);
      assert.equal(failedRestore.method, 'resume-failed');
      assert.equal(notifications.length, 1, '承認記録を失ったことを orchestrator に知らせる');
      assert.ok(notifications[0].body.includes(workerName));
      assert.ok(notifications[0].body.includes(implementationApprovalPath(workspace, workerName)));

      // 承認記録を消せないときは起動しない（配送失敗として再試行に乗る）。
      fs.mkdirSync(implementationApprovalPath(workspace, workerName), { recursive: true });
      const launchesBeforeFailure = launchArgs.length;
      const removalFailure = deliver(orchestratorBodies[0]);
      assert.equal(removalFailure.success, false);
      assert.equal(removalFailure.method, 'resume-failed');
      assert.equal(launchArgs.length, launchesBeforeFailure, '記録を残したまま計画用のモデルで再開してはならない');
    } finally {
      headlessLaunch.launchAgentHeadless = originalLaunch;
      closedPrGuard._resetListFn();
    }
  });
});
