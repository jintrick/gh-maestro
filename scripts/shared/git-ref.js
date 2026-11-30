'use strict';
// git-ref.js — fetch済みのrefからファイルを読み取る非破壊ヘルパー
//
// 遺物検査はネットワークへ出ない。refの存在確認とref内ファイルの読み取りを
// `git show` だけで行い、未取得ref・読み取り失敗・対象ファイル不在を呼び出し側が
// 区別できる形で返す。fetchやremote APIはこのモジュールの責務に含めない。

const { spawnSync } = require('./child-process');

const MISSING_PATH_RE = /(?:does not exist|exists on disk, but not in|path .* does not exist)/i;
const OBJECT_ID_RE = /^[0-9a-f]{40,64}$/i;

function normalizeGitPath(value) {
  return value.replace(/\\/g, '/');
}

function parseTreeEntries(output) {
  const entries = [];
  for (const record of output.split('\0').filter(Boolean)) {
    const separator = record.indexOf('\t');
    if (separator < 0) throw new Error('git ls-tree returned a malformed entry');
    const header = record.slice(0, separator).split(' ');
    const mode = header[0];
    const type = header[1];
    const objectId = header[2];
    const relativePath = normalizeGitPath(record.slice(separator + 1));
    if (!mode || !type || !relativePath || !objectId || !OBJECT_ID_RE.test(objectId)) {
      throw new Error('git ls-tree returned an invalid entry');
    }
    entries.push({ mode, type, path: relativePath, objectId });
  }
  return entries;
}

function runGit(args, cwd, spawnSyncFn = spawnSync) {
  let result;
  try {
    result = spawnSyncFn('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  } catch (error) {
    return { status: 'unknown', error: error.message };
  }
  if (!result || result.error || result.status === null || result.status === undefined) {
    return {
      status: 'unknown',
      error: result?.error?.message || 'git process did not provide an exit status',
    };
  }
  return {
    status: result.status === 0 ? 'ok' : 'failed',
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
    exitCode: result.status,
  };
}

/**
 * fetch済みのref内にあるファイルを読み取る。
 *
 * @param {string} cwd リポジトリのルート
 * @param {string} ref 検証済みまたはローカルに存在するref
 * @param {string} filePath ref内の相対ファイルパス
 * @param {{spawnSyncFn?: Function}} [options]
 * @returns {{status:'present'|'absent'|'unknown', content?:string, reason?:string}}
 */
function readFileAtRef(cwd, ref, filePath, { spawnSyncFn = spawnSync } = {}) {
  const refResult = runGit(['show', '--quiet', '--format=%H', ref], cwd, spawnSyncFn);
  if (refResult.status !== 'ok') {
    return {
      status: 'unknown',
      reason: `ref ${ref} を読み取れません: ${refResult.error || refResult.stderr.trim() || `exit ${refResult.exitCode}`}`,
    };
  }

  const fileResult = runGit(['show', `${ref}:${filePath}`], cwd, spawnSyncFn);
  if (fileResult.status === 'ok') {
    return { status: 'present', content: fileResult.stdout };
  }

  if (fileResult.status === 'failed' && MISSING_PATH_RE.test(fileResult.stderr)) {
    return { status: 'absent', reason: `${ref}:${filePath} is not present` };
  }

  return {
    status: 'unknown',
    reason: `${ref}:${filePath} の読み取りに失敗しました: ${fileResult.stderr.trim() || `exit ${fileResult.exitCode}`}`,
  };
}

/**
 * ref内の通常ファイルをtreeで特定してから内容を読む。
 * tree entryが無い場合だけabsentを返し、シンボリックリンクや読取不整合はunknownにする。
 *
 * @param {string} cwd リポジトリのルート
 * @param {string} ref 検証済みまたはローカルに存在するref
 * @param {string} filePath ref内の相対ファイルパス
 * @param {{spawnSyncFn?: Function}} [options]
 * @returns {{status:'present',content:string,objectId:string}|{status:'absent',reason:string}|{status:'unknown',reason:string}}
 */
function readFileEntryAtRef(cwd, ref, filePath, { spawnSyncFn = spawnSync } = {}) {
  const treeResult = runGit(
    ['ls-tree', '-z', '--end-of-options', ref, '--', filePath],
    cwd,
    spawnSyncFn,
  );
  if (treeResult.status !== 'ok') {
    return {
      status: 'unknown',
      reason: `git ls-tree (${ref}:${filePath}) に失敗しました: ${treeResult.error || treeResult.stderr.trim() || `exit ${treeResult.exitCode}`}`,
    };
  }

  let entries;
  try {
    entries = parseTreeEntries(treeResult.stdout);
  } catch (error) {
    return { status: 'unknown', reason: `git ls-tree (${ref}:${filePath}) の解析に失敗しました: ${error.message}` };
  }
  const entry = entries.find(item => item.path === normalizeGitPath(filePath));
  if (!entry) return { status: 'absent', reason: `${ref}:${filePath} is not present` };
  if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) {
    return { status: 'unknown', reason: `${ref}:${filePath} は通常ファイルではありません (mode ${entry.mode}, type ${entry.type})` };
  }

  const fileResult = readFileAtRef(cwd, ref, filePath, { spawnSyncFn });
  if (fileResult.status !== 'present') {
    return {
      status: 'unknown',
      reason: `${ref}:${filePath} のtree entryを確認した後の読み取りに失敗しました: ${fileResult.reason || fileResult.status}`,
    };
  }
  return { status: 'present', content: fileResult.content, objectId: entry.objectId };
}

module.exports = { runGit, readFileAtRef, readFileEntryAtRef, parseTreeEntries, normalizeGitPath, OBJECT_ID_RE };
