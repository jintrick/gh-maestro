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
    const originalLaunch = headlessLaunch.launchAgentHeadless;
    headlessLaunch.launchAgentHeadless = ({ argv, cwd, logPath }) => {
      launchArgs.push({ argv: [...argv], cwd, logPath });
      const processRef = processLiveness.captureSelf({ workspace, kind: 'worker', name: workerName });
      return { pid: process.pid, processRef, logPath };
    };
    closedPrGuard._setListFn(() => ({ status: 0, stdout: '[]', stderr: '' }));

    try {
      const supervisor = require('../scripts/worker-supervisor');
      supervisor._setSleep(() => {});

      const deliver = (body) => supervisor.tryResumeAndDeliver({
        workerName,
        agentId,
        skill,
        issue: '725',
        modelPhase: 'planning',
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
      // 依頼のあとの再開は計画用のモデルに戻り、もう一度承認されると実装用のモデルに戻る。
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
      assert.equal(readImplementationApproval(workspace, workerName), null);

      const afterRevisionRequest = deliver('revise plan');
      assert.equal(afterRevisionRequest.success, true, afterRevisionRequest.error);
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
      // 依頼は宛先の承認記録を消してから宛先へ送られ、宛先は計画用のモデルで再開する。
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
      assert.equal(readImplementationApproval(workspace, workerName), null);
      const replanMarker = parseMarker(orchestratorBodies[0]);
      assert.equal(replanMarker.to, workerName, 'worker-supervisor は宛先がこのワーカーのコメントを配送する');

      const afterReplanRequest = deliver('replan requested by orchestrator');
      assert.equal(afterReplanRequest.success, true, afterReplanRequest.error);
      assert.ok(launchArgs[4].argv.includes('model=planning-model'));
      assert.equal(launchArgs[4].argv.includes('model=implementation-model'), false);
      assert.ok(launchArgs[4].argv.includes('resume'), 'the plan is rebuilt in the same conversation');
    } finally {
      headlessLaunch.launchAgentHeadless = originalLaunch;
      closedPrGuard._resetListFn();
    }
  });
});
