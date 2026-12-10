'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { withTempDir } = require('../scripts/shared/temp-directory');

const { main, notifyHuman, USAGE } = require('../scripts/notify-human');
const { resolveHumanNotificationConfig } = require('../scripts/shared/resolve-config');

function withConfigDirs(fn) {
  withTempDir('ghm-notify-', root => {
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(path.join(home, '.gh-maestro'), { recursive: true });
    fs.mkdirSync(path.join(workspace, '.gh-maestro'), { recursive: true });
    fn({ home, workspace });
  });
}

function writeConfig(dir, value) {
  fs.writeFileSync(path.join(dir, '.gh-maestro', 'config.json'), JSON.stringify(value), 'utf8');
}

function expectNotificationConfigFailure(home, workspace, configPath) {
  const result = main(['--repo', 'owner/project'], {
    resolveWorkspaceFn: () => workspace,
    resolveRepoFn: ({ repo }) => ({ ok: true, repo, workspacePath: null }),
    homedir: home,
    spawnSyncFn: () => assert.fail('invalid config must not send a notification'),
  });
  assert.equal(result.exitCode, 1);
  assert.ok(result.stderr.includes(configPath), result.stderr);
  return result.stderr;
}

test('human notification config uses defaults and global then workspace overrides', () => {
  withConfigDirs(({ home, workspace }) => {
    writeConfig(home, { humanNotification: { url: 'https://ntfy.sh/global', method: 'PUT' } });
    writeConfig(workspace, { humanNotification: { url: 'https://ntfy.sh/workspace' } });
    assert.deepEqual(resolveHumanNotificationConfig({ home, homedir: home, workspace }), {
      url: 'https://ntfy.sh/workspace', method: 'PUT',
    });
  });
});

test('human notification config rejects an invalid method', () => {
  withConfigDirs(({ home, workspace }) => {
    writeConfig(workspace, { humanNotification: { method: 'POST;bad' } });
    assert.equal(resolveHumanNotificationConfig({ homedir: home, workspace }), null);
  });
});

test('notification config JSON syntax errors fail with the offending file path', () => {
  withConfigDirs(({ home, workspace }) => {
    const configPath = path.join(workspace, '.gh-maestro', 'config.json');
    fs.writeFileSync(configPath, '{invalid json', 'utf8');
    assert.match(expectNotificationConfigFailure(home, workspace, configPath), /JSON構文/);
  });
});

test('notification config top-level type errors fail with the offending file path', () => {
  withConfigDirs(({ home, workspace }) => {
    const configPath = path.join(workspace, '.gh-maestro', 'config.json');
    fs.writeFileSync(configPath, '[]', 'utf8');
    assert.match(expectNotificationConfigFailure(home, workspace, configPath), /トップレベル/);
  });
});

test('notification config read errors fail with the offending file path', () => {
  withConfigDirs(({ home, workspace }) => {
    const configPath = path.join(workspace, '.gh-maestro', 'config.json');
    fs.mkdirSync(configPath);
    assert.match(expectNotificationConfigFailure(home, workspace, configPath), /読み取り/);
  });
});

test('CLI help succeeds without resolving a repository or sending', () => {
  const result = main(['--help'], {
    resolveRepoFn: () => { throw new Error('must not resolve'); },
    spawnSyncFn: () => { throw new Error('must not send'); },
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Usage:/);
  assert.equal(USAGE, result.stdout);
});

test('notification sends repository name as one curl data argument', () => {
  let called;
  const result = main(['--repo', 'owner/project'], {
    resolveRepoFn: ({ repo }) => ({ ok: true, repo }),
    resolveConfigFn: () => ({ url: 'https://ntfy.sh/topic', method: 'POST' }),
    spawnSyncFn: (...args) => { called = args; return { status: 0, stderr: '' }; },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(called[0], 'curl');
  assert.deepEqual(called[1], [
    '--fail', '--silent', '--show-error', '--request', 'POST',
    '--data-binary', 'owner/project', 'https://ntfy.sh/topic',
  ]);
});

test('explicit --repo still resolves workspace and reads its notification config', () => {
  const workspace = path.join('C:', 'isolated', 'workspace');
  let configWorkspace;
  const result = main(['--repo', 'owner/project'], {
    resolveWorkspaceFn: () => workspace,
    resolveRepoFn: ({ repo, workspace: resolvedWorkspace }) => {
      assert.equal(repo, 'owner/project');
      assert.equal(resolvedWorkspace, workspace);
      return { ok: true, repo, workspacePath: null };
    },
    resolveConfigFn: ({ workspace: resolvedWorkspace }) => {
      configWorkspace = resolvedWorkspace;
      return { url: 'https://ntfy.sh/topic', method: 'POST' };
    },
    spawnSyncFn: () => ({ status: 0, stderr: '' }),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(configWorkspace, workspace);
});

test('notification reports curl missing and HTTP/network failures without retrying', () => {
  let calls = 0;
  const missingCurl = notifyHuman({ repo: 'owner/project' }, {
    resolveRepoFn: () => ({ ok: true, repo: 'owner/project' }),
    resolveConfigFn: () => ({ url: 'https://ntfy.sh/topic', method: 'POST' }),
    spawnSyncFn: () => { calls++; return { error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }; },
  });
  assert.equal(missingCurl.exitCode, 1);
  assert.match(missingCurl.stderr, /ENOENT/);
  assert.equal(calls, 1);

  const httpFailure = notifyHuman({ repo: 'owner/project' }, {
    resolveRepoFn: () => ({ ok: true, repo: 'owner/project' }),
    resolveConfigFn: () => ({ url: 'https://ntfy.sh/topic', method: 'POST' }),
    spawnSyncFn: () => ({ status: 22, stderr: 'The requested URL returned error: 500' }),
  });
  assert.equal(httpFailure.exitCode, 1);
  assert.match(httpFailure.stderr, /500/);
});

test('parse errors reject positionals and do not fall through to sending', () => {
  const result = main(['unexpected'], { spawnSyncFn: () => assert.fail('must not send') });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /位置引数/);
});


test('--message はリポジトリ名の次の行に付けて、1つの curl data 引数で送る', () => {
  let called;
  const result = main(['--repo', 'owner/project', '--message', '説明 with space'], {
    resolveRepoFn: ({ repo }) => ({ ok: true, repo }),
    resolveConfigFn: () => ({ url: 'https://ntfy.sh/topic', method: 'POST' }),
    spawnSyncFn: (...args) => { called = args; return { status: 0, stderr: '' }; },
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(called[1], [
    '--fail', '--silent', '--show-error', '--request', 'POST',
    '--data-binary', 'owner/project\n説明 with space', 'https://ntfy.sh/topic',
  ]);
});

test('空の --message は送信せずエラーにする', () => {
  for (const message of ['', '  ']) {
    const result = main(['--repo', 'owner/project', '--message', message], {
      resolveRepoFn: ({ repo }) => ({ ok: true, repo }),
      resolveConfigFn: () => ({ url: 'https://ntfy.sh/topic', method: 'POST' }),
      spawnSyncFn: () => assert.fail('must not send'),
    });
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /--message/);
  }
});

test('Usage が --message を説明している', () => {
  assert.match(USAGE, /--message <text>/);
});
