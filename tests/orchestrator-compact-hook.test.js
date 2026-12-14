'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { markOrchestratorSession } = require('../scripts/orchestrator-stop-hook');
const { buildCompactContext } = require('../scripts/orchestrator-compact-hook');
const { withTempDir } = require('../scripts/shared/temp-directory');

test('コンパクション後の再読込の指示は、orchestrator として記録したセッションにだけ返す', () => {
  withTempDir('ghm-compact-hook-', (root) => {
    const workspace = path.join(root, 'workspace');
    const runtimeRoot = path.join(root, 'runtime');
    fs.mkdirSync(workspace, { recursive: true });
    const deps = {
      env: { CLAUDE_PROJECT_DIR: workspace },
      resolveWorkspaceFn: (value) => (value ? path.resolve(value) : null),
      runtimeRoot,
    };
    assert.equal(buildCompactContext({ session_id: 'session-A' }, deps), '');
    markOrchestratorSession(workspace, 'session-A', { runtimeRoot });
    assert.match(buildCompactContext({ session_id: 'session-A' }, deps), /gh-maestro-orchestrator/);
    assert.equal(buildCompactContext({ session_id: 'session-B' }, deps), '');
  });
});
