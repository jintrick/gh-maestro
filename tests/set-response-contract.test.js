'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { main } = require('../scripts/set-response-contract');
const { readModelPhase, writeModelPhase, modelPhasePath } = require('../scripts/shared/model-phase');
const { contractPath } = require('../scripts/shared/response-contract');
const { withTempDir } = require('../scripts/shared/temp-directory');

function withWorkspace(fn) {
  return withTempDir('ghm-set-contract-', workspace => {
    const meta = path.join(workspace, '.gh-maestro');
    fs.mkdirSync(meta, { recursive: true });
    fs.writeFileSync(path.join(meta, 'workers.json'), JSON.stringify({
      orchestrator: { agentId: 'codex' },
      'issue-725-senior-coder-plan-model': {
        pid: 100, agentId: 'codex', issue: 725, skill: 'gh-maestro-senior-coder', modelPhase: 'planning',
      },
      'issue-725-base-docs': { pid: 101, agentId: 'claude', issue: 725, skill: 'gh-maestro-base' },
    }, null, 2));
    return fn(workspace, path.join(meta, 'workers.json'));
  });
}

function args(workspace, skill) {
  return [
    '--issue', '725', '--skill', skill,
    '--type', 'artifact-or-message', '--artifact', 'pr', '--workspace', workspace,
  ];
}

const deps = {
  prepareScriptGuidanceFn: () => '',
  recordCycleEventFn: () => ({ ok: true }),
};

test('set-response-contract: coder approval switches the model phase to implementation without changing workers.json', () => {
  withWorkspace((workspace, workersFile) => {
    writeModelPhase(workspace, 'issue-725-senior-coder-plan-model', 'planning');
    const before = fs.readFileSync(workersFile, 'utf8');
    const result = main(args(workspace, 'gh-maestro-senior-coder'), deps);
    assert.equal(result.code, 0);
    assert.equal(readModelPhase(workspace, 'issue-725-senior-coder-plan-model'), 'implementation');
    assert.equal(fs.existsSync(contractPath(workspace, 'issue-725-senior-coder-plan-model')), true);
    assert.equal(fs.readFileSync(workersFile, 'utf8'), before);
  });
});

test('set-response-contract: model phase write failure prevents contract and approval success', () => {
  withWorkspace((workspace, workersFile) => {
    const before = fs.readFileSync(workersFile, 'utf8');
    const result = main(args(workspace, 'gh-maestro-senior-coder'), {
      ...deps,
      writeModelPhaseFn: () => { throw new Error('marker disk failure'); },
    });
    assert.equal(result.code, 1);
    assert.match(result.errLines.join('\n'), /marker disk failure/);
    assert.equal(fs.existsSync(contractPath(workspace, 'issue-725-senior-coder-plan-model')), false);
    assert.equal(fs.existsSync(modelPhasePath(workspace, 'issue-725-senior-coder-plan-model')), false);
    assert.equal(fs.readFileSync(workersFile, 'utf8'), before);
  });
});

// 承認で壊れた記録を上書きすると、破損が消えて誰も気づけなくなる。
test('set-response-contract: corrupt model phase record is neither overwritten nor followed by a contract', () => {
  withWorkspace((workspace, workersFile) => {
    const workerName = 'issue-725-senior-coder-plan-model';
    const phaseFile = modelPhasePath(workspace, workerName);
    fs.mkdirSync(path.dirname(phaseFile), { recursive: true });
    fs.writeFileSync(phaseFile, '{broken', 'utf8');
    const before = fs.readFileSync(workersFile, 'utf8');
    const result = main(args(workspace, 'gh-maestro-senior-coder'), deps);
    assert.equal(result.code, 1);
    assert.equal(fs.readFileSync(phaseFile, 'utf8'), '{broken');
    assert.equal(fs.existsSync(contractPath(workspace, workerName)), false);
    assert.equal(fs.readFileSync(workersFile, 'utf8'), before);
  });
});

test('set-response-contract: non-coder artifact contract does not write a model phase', () => {
  withWorkspace((workspace, workersFile) => {
    const before = fs.readFileSync(workersFile, 'utf8');
    const result = main(args(workspace, 'gh-maestro-base'), {
      ...deps,
      writeModelPhaseFn: () => { throw new Error('must not be called'); },
    });
    assert.equal(result.code, 0);
    assert.equal(fs.existsSync(modelPhasePath(workspace, 'issue-725-base-docs')), false);
    assert.equal(fs.existsSync(contractPath(workspace, 'issue-725-base-docs')), true);
    assert.equal(fs.readFileSync(workersFile, 'utf8'), before);
  });
});
