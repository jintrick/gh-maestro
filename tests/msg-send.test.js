'use strict';

const { installLivenessTestAdapter } = require('./helpers/process-liveness-test-double');
installLivenessTestAdapter();

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const msgSend = require('../scripts/msg-send');
const workerLiveness = require('../scripts/shared/worker-liveness');
const processLifecycle = require('../scripts/process-lifecycle');
const closedPrGuard = require('../scripts/shared/closed-pr-guard');
const ensureStatusPaneCalls = [];
const mockEnsureStatusPane = (params) => {
  ensureStatusPaneCalls.push(params);
  return { ok: false, stage: 'launch', error: 'WezTerm unavailable in unit test' };
};
msgSend._setEnsureStatusPane(mockEnsureStatusPane);

// 稼働中ワーカーへの拒否ガード（Issue #263）のテストは worker-liveness を直接モックする。
// msg-send.js は worker-supervisor.js のような独自の注入ポイントを持たず、実体（シングルトン
// モジュール）を直接呼ぶため、実体側のセッターで差し替える（tests/worker-liveness.test.js と
// 同じパターン）。実プロセスには一切触れない。
afterEach(() => {
  workerLiveness._setLiveness(null);
  closedPrGuard._setListFn(() => ({ status: 0, stdout: '[]', stderr: '' }));
  ensureStatusPaneCalls.length = 0;
  msgSend._setEnsureStatusPane(mockEnsureStatusPane);
});

// msg-send.js は成功時にensureWorkerSupervisorRunning()を呼ぶ（best-effort）。
// テストでは実プロセスをspawnせず外部照会も行わないようモックする。
const ensureWorkerSupervisor = require('../scripts/shared/ensure-worker-supervisor');
ensureWorkerSupervisor._setSpawn(() => {
  const child = new EventEmitter();
  child.unref = () => {};
  return child;
});
ensureWorkerSupervisor._setFindRunningInstance(() => null);
ensureWorkerSupervisor._setIsResidentLeaseLive(() => false);
closedPrGuard._setListFn(() => ({ status: 0, stdout: '[]', stderr: '' }));


// ワーカー起動コンテキストでは GH_MAESTRO_WORKER / GH_MAESTRO_WORKSPACE が注入され、
// msg-send.js が「ワーカー扱い」になったり resolveWorkspace が --workspace 引数を
// 無視したりして、テストが明示的に渡した一時dirと期待を踏み外す。テストは実ワークスペースの
// 状態を触らない前提のため、この2変数を退避して外す（終了時に復元）。
const SAVED_MAESTRO_ENV = {};
for (const k of ['GH_MAESTRO_WORKER', 'GH_MAESTRO_WORKSPACE']) {
  if (process.env[k] !== undefined) SAVED_MAESTRO_ENV[k] = process.env[k];
  delete process.env[k];
}
process.on('exit', () => {
  for (const [k, v] of Object.entries(SAVED_MAESTRO_ENV)) process.env[k] = v;
});

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-maestro-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 本文は位置引数で渡せない（--body-file / --stdin のいずれか必須）。テストでは
// 実stdinを使わず、readStdinFn/isStdinTTYを注入して --stdin 経路を検証する。
function stdinIO(text) {
  return { readStdinFn: () => text, isStdinTTY: () => false };
}

// ── --help / -h ────────────────────────────────────────────────────────────

// ── 引数エラー ──────────────────────────────────────────────────────────────

test('msg-send は工程手順書のscript合図を受け付けない', () => {
  const r = msgSend.main(['worker-1', '--guidance-signal', 'approval']);
  assert.equal(r.code, 1);
  assert.match(r.errLines.join('\n'), /未知のフラグ.*--guidance-signal/);
});

test('--body-file も --stdin も無いとエラーになる（本文は位置引数で渡せない）', () => {
  const r = msgSend.main(['worker-1']);
  assert.equal(r.code, 1);
  assert.ok(r.errLines.some(l => l.includes('--body-file') && l.includes('--stdin')));
});

test('本文相当のトークンを位置引数で渡すとエラーになる（--stdinと併用しても拒否される）', () => {
  withTempDir(workspace => {
    const r = msgSend.main(['worker-1', 'これは本文のつもり', '--stdin', '--issue', '1', '--workspace', workspace], null, stdinIO('hello'));
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('位置引数で渡せません')));
  });
});

test('--body-file と --stdin を両方指定するとエラーになる', () => {
  withTempDir(workspace => {
    const bodyFile = path.join(workspace, 'body.txt');
    fs.writeFileSync(bodyFile, 'from file', 'utf8');
    const r = msgSend.main(['worker-1', '--body-file', bodyFile, '--stdin', '--issue', '1', '--workspace', workspace], null, stdinIO('from stdin'));
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('同時に指定できません')));
  });
});

// ── issue 解決 ──────────────────────────────────────────────────────────────

test('--issue で指定した Issue が使われる', () => {
  withTempDir(workspace => {
    let capturedIssue = null;
    let capturedBody = null;

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedIssue = issue;
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/99#issuecomment-1\n' };
    });

    const r = msgSend.main(['worker-1', '--stdin', '--issue', '99', '--workspace', workspace], null, stdinIO('hello'));
    assert.equal(r.code, 0);
    assert.equal(capturedIssue, '99');
    assert.ok(capturedBody.includes('hello'));
    assert.ok(capturedBody.includes('"v":1'));
    assert.ok(capturedBody.includes('"to":"worker-1"'));
    assert.ok(r.lines[0].includes('github.com'));
  });
});

test('--plan-comment-id はfrom/toを保った計画報告マーカーを投稿する', () => {
  withTempDir(workspace => {
    let capturedBody = null;
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/9#issuecomment-51\n' };
    });

    const r = msgSend.main(
      ['--plan-comment-id', '42', '--stdin', '--issue', '9', '--workspace', workspace],
      { GH_MAESTRO_WORKER: 'issue-9-coder' },
      stdinIO('計画: https://github.com/test/repo/issues/9#issuecomment-42'),
    );
    assert.equal(r.code, 0, r.errLines.join('\n'));
    const marker = /^<!-- gh-maestro (\{.*\}) -->$/m.exec(capturedBody);
    assert.ok(marker, '計画報告にmarkerが付く');
    assert.deepEqual(JSON.parse(marker[1]), {
      v: 1, to: 'orchestrator', from: 'issue-9-coder', kind: 'plan-report', planCommentId: 42,
    });
  });
});

test('--abnormal-exit は終了フック通知を機械識別できるkind付きマーカーで投稿する', () => {
  withTempDir(workspace => {
    let capturedBody = null;
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/9#issuecomment-52\n' };
    });

    const r = msgSend.main(
      ['orchestrator', '--abnormal-exit', '--abnormal-exit-generation', '2026-08-01T10:00:00.000Z', '--stdin', '--issue', '9', '--workspace', workspace],
      { GH_MAESTRO_WORKER: 'issue-9-review-manager-pr-42' },
      stdinIO('終了理由の説明文は識別子として使わない'),
    );
    assert.equal(r.code, 0, r.errLines.join('\n'));
    const marker = /^<!-- gh-maestro (\{.*\}) -->$/m.exec(capturedBody);
    assert.ok(marker, '異常終了コメントにmachine markerが付く');
    assert.deepEqual(JSON.parse(marker[1]), {
      v: 1, to: 'orchestrator', from: 'issue-9-review-manager-pr-42', kind: 'abnormal-exit',
      generation: '2026-08-01T10:00:00.000Z',
    });
  });
});

test('--abnormal-exit-generation は異常終了通知にのみ、有効な起動時刻を付けられる', () => {
  withTempDir(workspace => {
    const withoutAbnormalExit = msgSend.main(
      ['orchestrator', '--abnormal-exit-generation', '2026-08-01T10:00:00.000Z', '--stdin', '--issue', '9', '--workspace', workspace],
      { GH_MAESTRO_WORKER: 'issue-9-review-manager-pr-42' }, stdinIO('body'),
    );
    assert.equal(withoutAbnormalExit.code, 1);
    assert.match(withoutAbnormalExit.errLines.join('\n'), /--abnormal-exit と同時に指定/);

    const invalidGeneration = msgSend.main(
      ['orchestrator', '--abnormal-exit', '--abnormal-exit-generation', 'not-a-time', '--stdin', '--issue', '9', '--workspace', workspace],
      { GH_MAESTRO_WORKER: 'issue-9-review-manager-pr-42' }, stdinIO('body'),
    );
    assert.equal(invalidGeneration.code, 1);
    assert.match(invalidGeneration.errLines.join('\n'), /有効な起動時刻/);
  });
});

test('--abnormal-exit はorchestrator・raw・plan-reportとの併用を拒否する', () => {
  withTempDir(workspace => {
    const orchestrator = msgSend.main(
      ['orchestrator', '--abnormal-exit', '--stdin', '--issue', '9', '--workspace', workspace],
      { GH_MAESTRO_WORKER: 'orchestrator' }, stdinIO('body'),
    );
    assert.equal(orchestrator.code, 1);
    assert.match(orchestrator.errLines.join('\n'), /ワーカー通知専用/);

    const raw = msgSend.main(
      ['orchestrator', '--abnormal-exit', '--raw', '--stdin', '--issue', '9', '--workspace', workspace],
      { GH_MAESTRO_WORKER: 'issue-9-review-manager-pr-42' }, stdinIO('body'),
    );
    assert.equal(raw.code, 1);
    assert.match(raw.errLines.join('\n'), /マーカー付きの通常コメント専用/);

    const planReport = msgSend.main(
      ['issue-9-coder', '--abnormal-exit', '--plan-comment-id', '42', '--stdin', '--issue', '9', '--workspace', workspace],
      { GH_MAESTRO_WORKER: 'issue-9-coder' }, stdinIO('body'),
    );
    assert.equal(planReport.code, 1);
    assert.match(planReport.errLines.join('\n'), /--raw \/ --plan-comment-id と同時に指定できません/);
  });
});

test('--plan-comment-idはorchestrator・raw投稿では拒否される', () => {
  withTempDir(workspace => {
    const orchestrator = msgSend.main(
      ['orchestrator', '--plan-comment-id', '42', '--stdin', '--issue', '9', '--workspace', workspace],
      { GH_MAESTRO_WORKER: 'orchestrator' }, stdinIO('body'),
    );
    assert.equal(orchestrator.code, 1);
    assert.match(orchestrator.errLines.join('\n'), /ワーカーからorchestratorへの計画報告専用/);

    const raw = msgSend.main(
      ['--plan-comment-id', '42', '--raw', '--stdin', '--issue', '9', '--workspace', workspace],
      { GH_MAESTRO_WORKER: 'issue-9-coder' }, stdinIO('body'),
    );
    assert.equal(raw.code, 1);
    assert.match(raw.errLines.join('\n'), /--raw と同時に指定できません/);
  });
});

function writeWorkersJson(workspace, workers) {
  fs.mkdirSync(path.join(workspace, '.gh-maestro'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.gh-maestro', 'workers.json'), JSON.stringify(workers), 'utf8');
}

function sendPlanRevisionAsOrchestrator(workspace, recipient, { issue = '9', postStatus = 0 } = {}) {
  let posted = false;
  msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
  msgSend._setGhIssueComment(() => {
    posted = true;
    return postStatus === 0
      ? { status: 0, stdout: `https://github.com/test/repo/issues/${issue}#issuecomment-61\n` }
      : { status: postStatus, stdout: '', stderr: 'HTTP 502' };
  });
  try {
    const r = msgSend.main(
      [recipient, '--plan-revision', '--stdin', '--issue', issue, '--workspace', workspace],
      { GH_MAESTRO_WORKER: 'orchestrator' }, stdinIO('レビューの指摘で設計を見直す'),
    );
    return { ...r, posted };
  } finally {
    msgSend._resetGhIssueComment();
  }
}

// 記録を計画中に変えるのは配送時（worker-supervisor）。送信側で変えると、依頼が宛先に届かない
// 場合（投稿の失敗・別 Issue への投稿）に記録だけが変わり、承認済みの実装が計画中の扱いになる。
test('--plan-revision は投稿に失敗しても宛先の記録を実装中のまま残す', () => {
  withTempDir(workspace => {
    const { writeModelPhase, readModelPhase } = require('../scripts/shared/model-phase');
    const workerName = 'issue-9-coder';
    writeWorkersJson(workspace, { [workerName]: { agentId: 'claude', issue: 9, skill: 'gh-maestro-coder' } });
    writeModelPhase(workspace, workerName, 'implementation');
    const r = sendPlanRevisionAsOrchestrator(workspace, workerName, { postStatus: 1 });
    assert.equal(r.code, 1);
    assert.equal(r.posted, true);
    assert.equal(readModelPhase(workspace, workerName), 'implementation', '届いていない依頼で記録を計画中に変えてはならない');
  });
});

test('orchestrator の --plan-revision は宛先ワーカーの Issue と違う Issue へは投稿しない', () => {
  withTempDir(workspace => {
    const { writeModelPhase, readModelPhase } = require('../scripts/shared/model-phase');
    const workerName = 'issue-9-coder';
    writeWorkersJson(workspace, { [workerName]: { agentId: 'claude', issue: 9, skill: 'gh-maestro-coder' } });
    writeModelPhase(workspace, workerName, 'implementation');
    // worker-supervisor はワーカーの Issue だけを走査するため、Issue 999 への依頼は届かない
    const r = sendPlanRevisionAsOrchestrator(workspace, workerName, { issue: '999' });
    assert.equal(r.code, 1);
    assert.equal(r.posted, false, '届かない Issue へ依頼を投稿してはならない');
    assert.match(r.errLines.join('\n'), /#999/);
    assert.equal(readModelPhase(workspace, workerName), 'implementation');
  });
});

test('orchestrator の --plan-revision は宛先ワーカーの Issue が未登録なら投稿しない', () => {
  withTempDir(workspace => {
    const workerName = 'issue-9-coder';
    writeWorkersJson(workspace, { [workerName]: { agentId: 'claude', skill: 'gh-maestro-coder' } });
    const r = sendPlanRevisionAsOrchestrator(workspace, workerName, { issue: '9' });
    assert.equal(r.code, 1);
    assert.equal(r.posted, false, '届くか確かめられない依頼を投稿してはならない');
  });
});

test('orchestrator の --plan-revision は coder / senior-coder 以外を宛先にすると投稿しない', () => {
  withTempDir(workspace => {
    const workerName = 'issue-9-explorer';
    writeWorkersJson(workspace, { [workerName]: { agentId: 'claude', issue: 9, skill: 'gh-maestro-explorer' } });
    const r = sendPlanRevisionAsOrchestrator(workspace, workerName);
    assert.equal(r.code, 1);
    assert.equal(r.posted, false, '計画用のモデルへ戻す仕組みの無い宛先へ、依頼できたように見せてはならない');
  });
});

test('コメント投稿成功時は送信先を問わず監視ペイン保証を呼び、保証失敗を送信失敗に変換しない', () => {
  withTempDir(workspace => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
      msgSend._setGhIssueComment(() => ({
        status: 0,
        stdout: 'https://github.com/test/repo/issues/1#issuecomment-pane-1\n',
      }));

      const orchestratorSend = msgSend.main(
        ['worker-1', '--stdin', '--issue', '1', '--workspace', workspace],
        null,
        stdinIO('hello'),
      );
      assert.equal(orchestratorSend.code, 0);
      assert.equal(ensureStatusPaneCalls.length, 1);
      assert.equal(ensureStatusPaneCalls[0].workspace, workspace);
      assert.equal(ensureStatusPaneCalls[0].issue, '1');
      assert.ok(ensureStatusPaneCalls[0].scriptsPath.endsWith(`${path.sep}scripts`));

      // 先行する orchestrator 経路の診断を混ぜず、worker 経路だけのログを検証する。
      warnings.length = 0;
      ensureStatusPaneCalls.length = 0;
      const prevSocket = process.env.WEZTERM_UNIX_SOCKET;
      const prevPane = process.env.WEZTERM_PANE;
      process.env.WEZTERM_UNIX_SOCKET = 'caller-env-sock';
      process.env.WEZTERM_PANE = '999';
      msgSend._setEnsureStatusPane((params) => {
        ensureStatusPaneCalls.push(params);
        return { ok: false, stage: 'launch', unixSocket: 'recorded-sock', targetPaneId: '0', error: 'WezTerm unavailable in unit test' };
      });
      try {
        const workerSend = msgSend.main(
          ['--stdin', '--workspace', workspace],
          { GH_MAESTRO_WORKER: 'issue-1-worker' },
          stdinIO('報告'),
        );
        assert.equal(workerSend.code, 0);
        assert.equal(ensureStatusPaneCalls.length, 1);
        assert.equal(ensureStatusPaneCalls[0].workspace, workspace);
        assert.equal(ensureStatusPaneCalls[0].issue, '1');
        assert.match(warnings.join('\n'), /msg-send: 監視ペイン保証に失敗しました/);
        assert.match(warnings.join('\n'), /stage=launch/);
        assert.match(warnings.join('\n'), /unixSocket="recorded-sock"/);
        assert.match(warnings.join('\n'), /targetPaneId="0"/);
        assert.doesNotMatch(warnings.join('\n'), /caller-env-sock/);
        assert.doesNotMatch(warnings.join('\n'), /targetPaneId="999"/);
      } finally {
        if (prevSocket === undefined) delete process.env.WEZTERM_UNIX_SOCKET;
        else process.env.WEZTERM_UNIX_SOCKET = prevSocket;
        if (prevPane === undefined) delete process.env.WEZTERM_PANE;
        else process.env.WEZTERM_PANE = prevPane;
      }
    } finally {
      console.warn = originalWarn;
    }
  });
});

test('クローズ済みPRのブランチ宛て送信はコメント投稿前に拒否する', () => {
  withTempDir(workspace => {
    let postCalls = 0;
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    closedPrGuard._setListFn((repo, branch) => {
      assert.equal(repo, 'test/repo');
      assert.equal(branch, 'issue-42-coder-fix');
      return { status: 0, stdout: JSON.stringify([{ number: 376, state: 'CLOSED' }]) };
    });
    msgSend._setGhIssueComment(() => { postCalls++; return { status: 0, stdout: 'unexpected' }; });

    const r = msgSend.main(
      ['issue-42-coder-fix', '--stdin', '--issue', '42', '--workspace', workspace],
      null,
      stdinIO('追加指示'),
    );
    assert.equal(r.code, 1);
    assert.equal(postCalls, 0);
    assert.match(r.errLines.join('\n'), /issue-42-coder-fix/);
    assert.match(r.errLines.join('\n'), /#376/);
  });
});

// ── --skill による送信先解決（〈issue + 役割〉→ workerName 逆引き） ──────────

function writeWorkersForSkill(workspace) {
  const ghDir = path.join(workspace, '.gh-maestro');
  fs.mkdirSync(ghDir, { recursive: true });
  fs.writeFileSync(
    path.join(ghDir, 'workers.json'),
    JSON.stringify({
      orchestrator: { paneId: '1' },
      'issue-42-investigate': { paneId: '10', agentId: 'reasonix', issue: 42, skill: 'gh-maestro-diagnostician' },
      'issue-42-implement': { paneId: '11', agentId: 'claude-ds', issue: 42, skill: 'gh-maestro-coder' },
    }, null, 2),
    'utf8'
  );
}

test('--skill: issue+役割で送信先workerNameを解決しマーカーの to に入れる', () => {
  withTempDir(workspace => {
    writeWorkersForSkill(workspace);
    let capturedBody = null;
    let capturedIssue = null;
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedIssue = issue;
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/42#issuecomment-1\n' };
    });

    const r = msgSend.main(['--issue', '42', '--skill', 'gh-maestro-coder', '--workspace', workspace, '--stdin'], null, stdinIO('修正してください'));
    assert.equal(r.code, 0);
    assert.equal(capturedIssue, '42');
    assert.ok(capturedBody.includes('"to":"issue-42-implement"'), '解決された workerName が to に入る');
    assert.ok(capturedBody.includes('修正してください'));
  });
});

test('--skill: 同一issueでも役割で区別して別ワーカーに解決する', () => {
  withTempDir(workspace => {
    writeWorkersForSkill(workspace);
    let capturedBody = null;
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/42#issuecomment-1\n' };
    });

    const r = msgSend.main(['--issue', '42', '--skill', 'gh-maestro-diagnostician', '--workspace', workspace, '--stdin'], null, stdinIO('追加調査を'));
    assert.equal(r.code, 0);
    assert.ok(capturedBody.includes('"to":"issue-42-investigate"'));
  });
});

test('--skill: --issue が無いとエラー', () => {
  withTempDir(workspace => {
    writeWorkersForSkill(workspace);
    const r = msgSend.main(['--skill', 'gh-maestro-coder', '--workspace', workspace, '--stdin'], null, stdinIO('本文'));
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('--issue が必要')));
  });
});

test('--skill: 該当ワーカーが無いと候補解決エラーで code 1', () => {
  withTempDir(workspace => {
    writeWorkersForSkill(workspace);
    const r = msgSend.main(['--issue', '99', '--skill', 'gh-maestro-coder', '--workspace', workspace, '--stdin'], null, stdinIO('本文'));
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('見つかりません')));
  });
});

test('--skill と recipient位置引数の併用は本文ではなく宛先のエラーになる', () => {
  withTempDir(workspace => {
    writeWorkersForSkill(workspace);
    const r = msgSend.main(
      ['issue-42-implement', '--issue', '42', '--skill', 'gh-maestro-coder', '--workspace', workspace, '--stdin'],
      null,
      stdinIO('本文'),
    );
    assert.equal(r.code, 1);
    const error = r.errLines.join('\n');
    assert.match(error, /宛先/);
    assert.match(error, /併用できません/);
    assert.doesNotMatch(error, /本文は位置引数で渡せません/);
  });
});

test('env ISSUE で Issue が解決される', () => {
  withTempDir(workspace => {
    let capturedIssue = null;

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedIssue = issue;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/42#issuecomment-1\n' };
    });

    const r = msgSend.main(['worker-1', '--stdin', '--workspace', workspace], { ISSUE: '42' }, stdinIO('hello'));
    assert.equal(r.code, 0);
    assert.equal(capturedIssue, '42');
  });
});

test('--issue が env ISSUE より優先される', () => {
  withTempDir(workspace => {
    let capturedIssue = null;

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedIssue = issue;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/99#issuecomment-1\n' };
    });

    const r = msgSend.main(['worker-1', '--stdin', '--issue', '99', '--workspace', workspace], { ISSUE: '42' }, stdinIO('hello'));
    assert.equal(r.code, 0);
    assert.equal(capturedIssue, '99');
  });
});

test('workers.json から issue を解決する', () => {
  withTempDir(workspace => {
    const ghDir = path.join(workspace, '.gh-maestro');
    fs.mkdirSync(ghDir, { recursive: true });
    fs.writeFileSync(
      path.join(ghDir, 'workers.json'),
      JSON.stringify({ 'worker-1': { issue: 55 } }, null, 2),
      'utf8'
    );

    let capturedIssue = null;

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedIssue = issue;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/55#issuecomment-1\n' };
    });

    const r = msgSend.main(['worker-1', '--stdin', '--workspace', workspace], null, stdinIO('hello'));
    assert.equal(r.code, 0);
    assert.equal(capturedIssue, '55');
  });
});

test('workers.json に該当 worker が無い場合は code 1（フェイルクローズ）', () => {
  withTempDir(workspace => {
    const ghDir = path.join(workspace, '.gh-maestro');
    fs.mkdirSync(ghDir, { recursive: true });
    fs.writeFileSync(
      path.join(ghDir, 'workers.json'),
      JSON.stringify({ 'other-worker': { issue: 1 } }, null, 2),
      'utf8'
    );

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));

    const r = msgSend.main(['worker-1', '--stdin', '--workspace', workspace], null, stdinIO('hello'));
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('Issue番号を解決できません')));
  });
});

test('orchestrator 宛で --issue も env ISSUE も無ければ code 1', () => {
  withTempDir(workspace => {
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));

    const r = msgSend.main(['orchestrator', '--stdin', '--workspace', workspace], {}, stdinIO('hello'));
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('Issue番号を解決できません')));
  });
});

// ── from フィールド ─────────────────────────────────────────────────────────

test('ワーカーコンテキスト: 本文だけで from=ワーカー名 / to=orchestrator / issueはワーカー名から導出', () => {
  withTempDir(workspace => {
    let capturedBody = null;
    let capturedIssue = null;

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedIssue = issue;
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/1#issuecomment-1\n' };
    });

    // ゼロノブ: 本文だけ渡す。identity/宛先/Issueは環境から確定される。
    const r = msgSend.main(
      ['--stdin', '--workspace', workspace],
      { GH_MAESTRO_WORKER: 'issue-1-fix' },
      stdinIO('hello'),
    );
    assert.equal(r.code, 0);
    assert.ok(capturedBody.includes('"from":"issue-1-fix"'));
    assert.ok(capturedBody.includes('"to":"orchestrator"'));
    assert.equal(String(capturedIssue), '1');
    assert.ok(capturedBody.includes('> hello'));
  });
});

test('from は GH_MAESTRO_WORKER 未設定時は orchestrator', () => {
  withTempDir(workspace => {
    let capturedBody = null;

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/1#issuecomment-1\n' };
    });

    const r = msgSend.main(['worker-1', '--stdin', '--issue', '1', '--workspace', workspace], {}, stdinIO('hello'));
    assert.equal(r.code, 0);
    assert.ok(capturedBody.includes('"from":"orchestrator"'));
  });
});

test('--from フラグで from が設定される', () => {
  withTempDir(workspace => {
    let capturedBody = null;

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/1#issuecomment-1\n' };
    });

    const r = msgSend.main(
      ['worker-1', '--stdin', '--from', 'issue-52-worker', '--issue', '1', '--workspace', workspace],
      {},
      stdinIO('hello'),
    );
    assert.equal(r.code, 0);
    assert.ok(capturedBody.includes('"from":"issue-52-worker"'));
  });
});

test('ワーカーコンテキスト: --from を渡しても無視され from はワーカー識別に固定される（成りすまし防止）', () => {
  withTempDir(workspace => {
    let capturedBody = null;

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/1#issuecomment-1\n' };
    });

    const r = msgSend.main(
      ['--stdin', '--from', 'orchestrator', '--issue', '1', '--workspace', workspace],
      { GH_MAESTRO_WORKER: 'issue-1-worker' },
      stdinIO('hello'),
    );
    assert.equal(r.code, 0);
    // --from orchestrator を渡しても、ワーカーは orchestrator に化けられない
    assert.ok(capturedBody.includes('"from":"issue-1-worker"'));
    assert.ok(!capturedBody.includes('"from":"orchestrator"'));
  });
});


// ── マーカー ────────────────────────────────────────────────────────────────

test('マーカーが正しい形式で本文の前に付与される', () => {
  withTempDir(workspace => {
    let capturedBody = null;

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/1#issuecomment-1\n' };
    });

    msgSend.main(['worker-1', '--stdin', '--issue', '1', '--workspace', workspace], null, stdinIO('hello world'));

    const lines = capturedBody.split('\n');
    // 1行目がマーカー
    assert.ok(lines[0].startsWith('<!-- gh-maestro '));
    assert.ok(lines[0].includes('"v":1'));
    assert.ok(lines[0].includes('"to":"worker-1"'));
    assert.ok(lines[0].includes('"from":"orchestrator"'));
    // 人間用ヘッダーと本文（引用形式）が含まれる
    assert.ok(lines[1].includes('From:'));
    assert.ok(lines[3].includes('hello world'));
  });
});

// ── 稼働中で未報告のワーカーへの送信拒否（Issue #263） ────────────────────────

function writeBusyWorker(workspace, { workerName = 'issue-9-fix', issue = 9, pid = 42424 } = {}) {
  const ghDir = path.join(workspace, '.gh-maestro');
  fs.mkdirSync(ghDir, { recursive: true });
  fs.writeFileSync(
    path.join(ghDir, 'workers.json'),
    JSON.stringify({
      [workerName]: { pid, startTime: '2026-01-01T00:00:00.000Z', agentId: 'agy', issue },
    }, null, 2),
    'utf8'
  );
}

function mockCommentsResponse(comments) {
  return () => ({ status: 0, stdout: JSON.stringify(comments), stderr: '' });
}

test('稼働中で未報告のワーカー宛て送信は投稿前に拒否され、GitHubに何も投稿されない（本文は退避され迂回路も明示される）', () => {
  withTempDir(workspace => {
    writeBusyWorker(workspace);
    workerLiveness._setLiveness(require('../scripts/shared/process-liveness').createLiveness({ probePid: () => 'alive', readStartTime: () => '2026-01-01T00:00:00.000Z' }));

    let postCalls = 0;
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhListComments(mockCommentsResponse([])); // まだ何も報告していない
    msgSend._setGhIssueComment(() => { postCalls++; return { status: 0, stdout: 'https://github.com/test/repo/issues/9#issuecomment-1\n' }; });

    const r = msgSend.main(['issue-9-fix', '--stdin', '--issue', '9', '--workspace', workspace], null, stdinIO('追加で直して'));
    // write-draft.js は実OSの一時ディレクトリへ書き込むため、workspace の withTempDir とは
    // 別に後始末する（draftPath を特定できた場合のみ削除）。
    let draftPath = null;
    try {
      assert.equal(r.code, 1);
      assert.equal(postCalls, 0, 'GitHubへの投稿が一切発生しないこと');
      const joined = r.errLines.join('\n');
      assert.ok(joined.includes('issue-9-fix'), 'ワーカー名が含まれること');
      assert.ok(joined.includes('報告'), '未報告である旨が含まれること');
      // (a) 迂回路を名指しで塞ぐ
      assert.ok(joined.includes('gh issue comment'), 'gh issue comment 迂回の禁止が含まれること');
      assert.ok(joined.includes('終了させて'), 'ワーカー終了による迂回の禁止が含まれること');
      // (b) 送ろうとした本文を退避先パスとともに残す
      const pathMatch = /本文は (\S+\.md) に退避しました/.exec(joined);
      assert.ok(pathMatch, `退避先パスが含まれること: ${joined}`);
      draftPath = pathMatch[1];
      assert.equal(fs.readFileSync(draftPath, 'utf8'), '追加で直して', '退避ファイルに元の本文がそのまま書かれていること');
      // (c) 統合して一度に送るよう促す（「送り直せ」だけで終わらせない）
      assert.ok(joined.includes('統合'), '報告と統合して一度に送る旨が含まれること');
      assert.ok(joined.includes('Issue #9'), 'ワーカーの報告先Issueが示されること');
    } finally {
      if (draftPath) fs.rmSync(draftPath, { force: true });
    }
  });
});

test('識別情報が壊れていて生死unknownなら配送を拒否しGitHubへ投稿しない', () => {
  withTempDir(workspace => {
    const ghDir = path.join(workspace, '.gh-maestro');
    fs.mkdirSync(ghDir, { recursive: true });
    fs.writeFileSync(
      path.join(ghDir, 'workers.json'),
      JSON.stringify({ 'issue-9-fix': { pid: 42424, instanceId: 'identity-without-resource', agentId: 'agy', issue: 9 } }, null, 2),
      'utf8'
    );
    workerLiveness._setLiveness(require('../scripts/shared/process-liveness').createLiveness({ probePid: () => 'alive', readStartTime: () => '2026-01-01T00:00:00.000Z' }));

    let listCommentsCalled = false;
    let postCalled = false;
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhListComments(() => { listCommentsCalled = true; return { status: 0, stdout: '[]' }; });
    msgSend._setGhIssueComment(() => {
      postCalled = true;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/9#issuecomment-5\n' };
    });

    const r = msgSend.main(['issue-9-fix', '--stdin', '--issue', '9', '--workspace', workspace], null, stdinIO('hello'));
    assert.equal(r.code, 1, `判定不能は送信を止めること: ${r.errLines.join('\n')}`);
    assert.match(r.errLines.join('\n'), /生死を確認できない/);
    assert.equal(listCommentsCalled, false, '生死不明なら報告確認へ進まない');
    assert.equal(postCalled, false, '生死不明ならコメントを投稿しない');
  });
});

test('不正なPIDを含むworker記録は休止扱いにせず配送を拒否する', () => {
  withTempDir(workspace => {
    const ghDir = path.join(workspace, '.gh-maestro');
    fs.mkdirSync(ghDir, { recursive: true });
    fs.writeFileSync(path.join(ghDir, 'workers.json'), JSON.stringify({
      'issue-9-fix': { pid: 'not-a-pid', agentId: 'agy', issue: 9 },
    }), 'utf8');
    workerLiveness._setLiveness(require('../scripts/shared/process-liveness').createLiveness({
      probePid: () => 'alive', readStartTime: () => '2026-01-01T00:00:00.000Z',
    }));

    let postCalled = false;
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment(() => {
      postCalled = true;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/9#issuecomment-9\n' };
    });

    const r = msgSend.main(['issue-9-fix', '--stdin', '--issue', '9', '--workspace', workspace], null, stdinIO('hello'));
    assert.equal(r.code, 1);
    assert.match(r.errLines.join('\n'), /生死を確認できない/);
    assert.equal(postCalled, false, '不正なPIDの記録ではコメントを投稿しない');
    workerLiveness._setLiveness(null);
  });
});

test('判定不能（GitHub APIの取得に失敗）なら拒否せず通常どおり配送される', () => {
  withTempDir(workspace => {
    writeBusyWorker(workspace);
    workerLiveness._setLiveness(require('../scripts/shared/process-liveness').createLiveness({ probePid: () => 'alive', readStartTime: () => '2026-01-01T00:00:00.000Z' }));

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhListComments(() => ({ status: 1, stdout: '', stderr: 'gh: rate limit' }));
    let capturedBody = null;
    msgSend._setGhIssueComment((issue, body) => {
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/9#issuecomment-6\n' };
    });

    const r = msgSend.main(['issue-9-fix', '--stdin', '--issue', '9', '--workspace', workspace], null, stdinIO('hello'));
    assert.equal(r.code, 0, `判定不能は拒否しないこと: ${r.errLines.join('\n')}`);
    assert.ok(capturedBody && capturedBody.includes('hello'));
  });
});

test('workers.json が解析不能なら配送を拒否し状態を空扱いしない', () => {
  withTempDir(workspace => {
    const ghDir = path.join(workspace, '.gh-maestro');
    fs.mkdirSync(ghDir, { recursive: true });
    // workers.json を解析不能にする。破損状態を「宛先の記録なし」と解釈してはならない。
    fs.writeFileSync(path.join(ghDir, 'workers.json'), '{ broken json');

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    let postCalled = false;
    msgSend._setGhIssueComment(() => {
      postCalled = true;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/9#issuecomment-8\n' };
    });

    const r = msgSend.main(['issue-9-fix', '--stdin', '--issue', '9', '--workspace', workspace], null, stdinIO('hello'));
    assert.equal(r.code, 1, `解析不能は送信を止めること: ${r.errLines.join('\n')}`);
    assert.match(r.errLines.join('\n'), /状態を読めない/);
    assert.equal(postCalled, false, '破損状態ならコメントを投稿しない');
  });
});

test('稼働中でも計画報告済みワーカー宛て送信は拒否されない', () => {
  withTempDir(workspace => {
    writeBusyWorker(workspace);
    workerLiveness._setLiveness(require('../scripts/shared/process-liveness').createLiveness({ probePid: () => 'alive', readStartTime: () => '2026-01-01T00:00:00.000Z' }));

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    // 起動時刻(2026-01-01T00:00:00.000Z)より後にワーカー自身が報告済み
    msgSend._setGhListComments(mockCommentsResponse([
      {
        id: 1, author_association: 'MEMBER', created_at: '2026-01-01T00:05:00Z',
        body: '<!-- gh-maestro {"v":1,"to":"orchestrator","from":"issue-9-fix","kind":"plan-report","planCommentId":44} -->\n> https://github.com/test/repo/issues/9#issuecomment-44',
      },
    ]));
    let capturedBody = null;
    msgSend._setGhIssueComment((issue, body) => {
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/9#issuecomment-2\n' };
    });

    const r = msgSend.main(['issue-9-fix', '--stdin', '--issue', '9', '--workspace', workspace], null, stdinIO('次の指示'));
    assert.equal(r.code, 0, `居座りは拒否されないこと: ${r.errLines.join('\n')}`);
    assert.ok(capturedBody && capturedBody.includes('次の指示'));
  });
});

test('休止中（非生存）のワーカー宛て送信は影響を受けず通常どおり配送される', () => {
  withTempDir(workspace => {
    writeBusyWorker(workspace);
    workerLiveness._setLiveness(require('../scripts/shared/process-liveness').createLiveness({ probePid: () => 'dead' })); // 休止中

    let listCommentsCalled = false;
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhListComments(() => { listCommentsCalled = true; return { status: 0, stdout: '[]' }; });
    msgSend._setGhIssueComment(() => ({ status: 0, stdout: 'https://github.com/test/repo/issues/9#issuecomment-3\n' }));

    const r = msgSend.main(['issue-9-fix', '--stdin', '--issue', '9', '--workspace', workspace], null, stdinIO('hello'));
    assert.equal(r.code, 0);
    assert.equal(listCommentsCalled, false, '休止中は報告確認自体を行わない（既存動作に影響しない）');
  });
});

test('ワーカーからorchestrator宛の報告はこのガードの対象外（常に許可される）', () => {
  withTempDir(workspace => {
    writeBusyWorker(workspace, { workerName: 'issue-9-fix' });
    // ワーカー自身が稼働中（自プロセス）でも、報告送信そのものは拒否されない
    workerLiveness._setLiveness(require('../scripts/shared/process-liveness').createLiveness({ probePid: () => 'alive', readStartTime: () => '2026-01-01T00:00:00.000Z' }));

    let postCalls = 0;
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhListComments(() => { throw new Error('worker→orchestrator の報告では報告確認を呼んではならない'); });
    msgSend._setGhIssueComment(() => { postCalls++; return { status: 0, stdout: 'https://github.com/test/repo/issues/9#issuecomment-4\n' }; });

    const r = msgSend.main(['--stdin', '--workspace', workspace], { GH_MAESTRO_WORKER: 'issue-9-fix' }, stdinIO('完了しました'));
    assert.equal(r.code, 0);
    assert.equal(postCalls, 1);
  });
});

// ── gh エラー ───────────────────────────────────────────────────────────────

test('gh repo view 失敗時に code 1', () => {
  withTempDir(workspace => {
    msgSend._setGhRepoView(() => ({ status: 1, stderr: 'gh: command not found' }));

    const r = msgSend.main(['worker-1', '--stdin', '--issue', '1', '--workspace', workspace], null, stdinIO('hello'));
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('リポジトリを解決できません')));
  });
});

test('gh issue comment 失敗時に code 1', () => {
  withTempDir(workspace => {
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment(() => ({ status: 1, stderr: 'gh: rate limit' }));

    const r = msgSend.main(['worker-1', '--stdin', '--issue', '1', '--workspace', workspace], null, stdinIO('hello'));
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('コメント投稿に失敗')));
  });
});

test('gh issue comment が空URLを返した場合 code 1', () => {
  withTempDir(workspace => {
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment(() => ({ status: 0, stdout: '' }));

    const r = msgSend.main(['worker-1', '--stdin', '--issue', '1', '--workspace', workspace], null, stdinIO('hello'));
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('URLが取得できません')));
  });
});

test('--raw は本文をそのまま投稿し、投稿成功時だけ実行を完了にする', () => {
  withTempDir(workspace => {
    const executions = require('../scripts/shared/execution-registry');
    executions.startExecution(workspace, { executionId: 'architect-1', issue: 1, workerName: 'worker-1', skill: 'gh-maestro-architect' });
    let capturedBody = null;
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/1#issuecomment-1\n' };
    });

    const r = msgSend.main(
      ['worker-1', '--raw', '--stdin', '--execution-id', 'architect-1', '--issue', '1', '--workspace', workspace],
      null,
      stdinIO('# Plan\n\nKeep this Markdown'),
    );
    assert.equal(r.code, 0);
    assert.equal(capturedBody, '# Plan\n\nKeep this Markdown');
    assert.equal(executions.readRegistry(workspace)['architect-1'].status, 'completed');
  });
});

test('完了済み execution-id の再試行は Issue コメントを重複投稿しない', () => {
  withTempDir(workspace => {
    const executions = require('../scripts/shared/execution-registry');
    executions.startExecution(workspace, { executionId: 'architect-1', issue: 1, workerName: 'worker-1', skill: 'gh-maestro-architect' });
    executions.markCommentResult(workspace, 'architect-1', { commentUrl: 'https://example.test/existing-comment' });
    let calls = 0;
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment(() => { calls++; return { status: 0, stdout: 'unexpected\n' }; });

    const r = msgSend.main(
      ['worker-1', '--raw', '--stdin', '--execution-id', 'architect-1', '--issue', '1', '--workspace', workspace],
      null,
      stdinIO('same plan'),
    );
    assert.equal(r.code, 0);
    assert.equal(r.lines[0], 'https://example.test/existing-comment');
    assert.equal(calls, 0);
  });
});

// ── --body-file ──────────────────────────────────────────────────────────


test('--body-file と本文相当の位置引数を両方指定するとエラーになる', () => {
  withTempDir(workspace => {
    const bodyFile = path.join(workspace, 'body.txt');
    fs.writeFileSync(bodyFile, 'body-file content', 'utf8');

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));

    const r = msgSend.main(['worker-1', '--body-file', bodyFile, 'positional body', '--issue', '1', '--workspace', workspace]);
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('位置引数で渡せません')));
  });
});

test('--body-file のファイルが存在しない場合にエラーになる', () => {
  withTempDir(workspace => {
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));

    const r = msgSend.main(['worker-1', '--body-file', '/nonexistent/path.txt', '--issue', '1', '--workspace', workspace]);
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('--body-file の読み込みに失敗')));
  });
});

test('改行・クォート・バックスラッシュを含む本文が --body-file 経由で正しく渡る', () => {
  withTempDir(workspace => {
    const specialBody = "line1\nline2\nit's \"quoted\"\npath\\to\\file";
    const bodyFile = path.join(workspace, 'body.txt');
    fs.writeFileSync(bodyFile, specialBody, 'utf8');

    let capturedBody = null;

    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/1#issuecomment-1\n' };
    });

    const r = msgSend.main(['worker-1', '--body-file', bodyFile, '--issue', '1', '--workspace', workspace]);
    assert.equal(r.code, 0);
    // 改行が > 引用形式に変換された全文が正しく渡っている
    const transformedBody = "line1\n> line2\n> it's \"quoted\"\n> path\\to\\file";
    assert.ok(capturedBody.includes(transformedBody));
  });
});

// ── --stdin（本件バグ修正の核）────────────────────────────────────────────


test('--stdin指定時、標準入力がTTYだとエラーで即終了する（ハング防止）', () => {
  withTempDir(workspace => {
    const r = msgSend.main(['worker-1', '--stdin', '--issue', '1', '--workspace', workspace], null, {
      readStdinFn: () => { throw new Error('readStdinFn should not be called when stdin is a TTY'); },
      isStdinTTY: () => true,
    });
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('TTY')));
  });
});

test('--stdin経由ならバッククォート・ドル記号を含む本文もそのまま投稿できる（本件インシデントの再現防止）', () => {
  withTempDir(workspace => {
    let capturedBody = null;
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment((issue, body) => {
      capturedBody = body;
      return { status: 0, stdout: 'https://github.com/test/repo/issues/1#issuecomment-1\n' };
    });

    const dangerousBody = '`AUTHORITY_TO_COLUMN` を参照し、$ISSUE を使う';
    const r = msgSend.main(['worker-1', '--stdin', '--issue', '1', '--workspace', workspace], null, stdinIO(dangerousBody));
    assert.equal(r.code, 0);
    assert.ok(capturedBody.includes('`AUTHORITY_TO_COLUMN`'));
    assert.ok(capturedBody.includes('$ISSUE'));
  });
});

// ── 戻り値の注入リセット（後続テストのため） ───────────────────────────────


// ── テスト実行中の実投稿防止ガード（Issue #202） ─────────────────────────────
// 実障害: worker-exit-hook.js の実spawnテストがワーカー文脈の環境変数を子へ継承し、
// msg-send.js が実ワークスペース・実Issueへ偽の異常終了通知を投稿した。テスト側の
// envクリーン漏れに依存しない多層防御として、実 _ghIssueComment が NODE_TEST_CONTEXT
// 検出時に gh を一切呼ばずに投稿を拒否することを検証する。

test('testContextPostBlockReason: NODE_TEST_CONTEXT 有無で null / 理由文字列を返す', () => {
  const saved = process.env.NODE_TEST_CONTEXT;
  try {
    delete process.env.NODE_TEST_CONTEXT;
    assert.equal(msgSend.testContextPostBlockReason(), null);
    process.env.NODE_TEST_CONTEXT = 'child-v8';
    assert.match(msgSend.testContextPostBlockReason(), /NODE_TEST_CONTEXT/);
  } finally {
    if (saved === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = saved;
  }
});

test('NODE_TEST_CONTEXT 下では実投稿を拒否する（構造的ガード）', () => {
  // このテスト自体は node --test 配下で走るため NODE_TEST_CONTEXT が立っているが、
  // ランナーに依存せず明示的に設定する（後で復元）。
  const saved = process.env.NODE_TEST_CONTEXT;
  process.env.NODE_TEST_CONTEXT = 'child-v8';
  try {
    withTempDir(workspace => {
      msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
      // モックを外して実実装（ガード入り）を使う。ガードが発火するため gh は呼ばれず、
      // main() は拒否メッセージ付きで code 1 になる（= 実投稿へ到達しない）。
      msgSend._resetGhIssueComment();
      const r = msgSend.main(['orchestrator', '--stdin', '--issue', '5', '--workspace', workspace], null, stdinIO('hello'));
      assert.equal(r.code, 1);
      assert.ok(r.errLines.some(l => l.includes('拒否')), `拒否メッセージが必要: ${r.errLines.join('\n')}`);
    });
  } finally {
    if (saved === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = saved;
    // 後続テストへ実装を安全なモックへ戻す（ガード入りの実実装を残さない）
    msgSend._setGhIssueComment(() => ({ status: 1, stdout: '', stderr: 'reset' }));
  }
});

test('GH_MAESTRO_WORKER=orchestrator のときは --skill が許可される（Issue #384）', () => {
  withTempDir(workspace => {
    const ghDir = path.join(workspace, '.gh-maestro');
    fs.mkdirSync(ghDir, { recursive: true });
    fs.writeFileSync(
      path.join(ghDir, 'workers.json'),
      JSON.stringify({
        orchestrator: { agentId: null },
        'issue-5-coder-impl': { issue: 5, skill: 'coder' },
      }, null, 2),
      'utf8'
    );
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));
    msgSend._setGhIssueComment(() => ({ status: 0, stdout: 'https://github.com/test/repo/issues/5#issuecomment-123\n' }));

    const r = msgSend.main(
      ['--issue', '5', '--skill', 'coder', '--workspace', workspace, '--stdin'],
      { GH_MAESTRO_WORKER: 'orchestrator' },
      stdinIO('orchestrator instruction')
    );
    assert.equal(r.code, 0, `エラーが発生しないこと: ${r.errLines.join('\n')}`);
  });
});

test('GH_MAESTRO_WORKER=issue-xxx のときは --skill が拒否される（Issue #384）', () => {
  withTempDir(workspace => {
    const ghDir = path.join(workspace, '.gh-maestro');
    fs.mkdirSync(ghDir, { recursive: true });
    fs.writeFileSync(
      path.join(ghDir, 'workers.json'),
      JSON.stringify({
        orchestrator: { agentId: null },
        'issue-5-coder-impl': { issue: 5, skill: 'gh-maestro-coder' },
      }, null, 2),
      'utf8'
    );
    msgSend._setGhRepoView(() => ({ status: 0, stdout: 'test/repo\n' }));

    const r = msgSend.main(
      ['--issue', '5', '--skill', 'coder', '--workspace', workspace, '--stdin'],
      { GH_MAESTRO_WORKER: 'issue-5-coder-impl' },
      stdinIO('worker body')
    );
    assert.equal(r.code, 1);
    assert.ok(r.errLines.some(l => l.includes('--skill は orchestrator 専用です')));
  });
});



