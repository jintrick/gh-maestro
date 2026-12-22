'use strict';
// headless-launch.js — ワーカーを画面を使わずにバックグラウンド起動する共通ロジック
//
// pane-launch.js（WezTermペイン起動）の後継。ワーカーは全て非対話1回実行であり、
// 画面表示は動作に不要である一方、動作記録は必須である。そこで標準出力/標準エラーを
// **ファイル記述子として直接リダイレクト**し、実行中から逐次ログファイルへ書き込む。
//
// パイプ（Tee-Object / tee）は一切使わない。パイプ経由の複製はエージェントの非対話
// execモードと非互換で、本番でexit 1即クラッシュを起こした実績がある（Issue #150）。
// fd リダイレクトはシェルの文字列パイプライン層を通らないため、この障害も
// マルチバイト文字の文字化けも構造的に起こらない（日本語Windowsで実機確認済み）。
//
// 起動は detached な中継プロセス（headless-shim.js）を1段挟む。その理由はシム側の
// ファイル冒頭に記載（Windowsのdetachedではpwshが起動しないという実機制約）。
//
// require されるだけのモジュール（CLIエントリポイントなし）のため --help 対象外
// （skill-asset-help ルール準拠）。

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync, realSpawnDisabledReason } = require('./child-process');
const { buildLoginShellExecArgs } = require('./agent-exec');
const { ARTIFACTS, legacyWorkerLogPath, recordPath } = require('./record-paths');
const processLiveness = require('./process-liveness');
const { RESOURCE_KEY_ENV, INSTANCE_ID_ENV } = processLiveness;
let liveness = processLiveness;

const SHIM_PATH = path.join(__dirname, 'headless-shim.js');
const RELAY_PATH = path.join(__dirname, 'headless-relay.js');
const RELAY_TIMEOUT_MS = 10000;

// headless実行の出力先はログファイルであり端末ではない。ANSIカラーコードは可読性を下げ、
// resume応答の代理送信でGitHubへ転記されたときには制御文字がそのまま本文に混ざる。
// NO_COLOR（https://no-color.org/）は多くのCLIが尊重する事実上の標準で、
// 対応しないCLIは単に無視するため、全ワーカー共通で設定して差し支えない。
//
// 実機検証（2026-07-25、ログの生バイトでESC数を計測）:
//   codex / claude / agy … ESC 0。非TTYを検出して自前で無色化している
//   reasonix          … ESC あり。NO_COLOR=1 でも TERM=dumb でも非TTYでも消えない
//                        （thinking表示にはカラー判定を適用しない意図的な設計。v1.17.20で確認）
// reasonix 側は `--show-thinking` を外すことで実害を潰した（agent-defaults.json）。
// この設定は残りのCLI・将来追加されるCLIに対して「正しい信号を出しておく」ためのもの。
const HEADLESS_ENV = Object.freeze({ NO_COLOR: '1' });

// テスト中に実ワーカー（エージェントCLI）を起動してしまう事故を構造的に防ぐガード。
// 実障害: 引数バリデーションを検証するだけのテストが、ガードの無い状態では worktree 作成と
// エージェント起動まで到達し、実際に claude.exe が4本起動してトークンを消費した
// （WEZTERM_PANE 必須チェックが偶然の安全弁になっており、headless化で失われたため）。
// 抑止判定の正本は child-process.js::realSpawnDisabledReason を利用する。

// テストで注入可能にする（実プロセスを spawn しない）。
let _spawn = spawn;
let _relaySpawnSync = spawnSync;

/**
 * ワーカーのログファイルパスを返す。
 *
 * 1ワーカー1ファイルに固定し、新規起動もresumeも同じファイルへ追記する
 * （時系列が1本に繋がり、後から一貫した方法で追跡できる）。
 *
 * @param {string} workspace
 * @param {string} workerName
 * @param {{ownerKind:string, ownerId:string|number, workerName?:string}} [owner]
 * @returns {string}
 */
function workerLogPath(workspace, workerName, owner = null) {
  if (owner) {
    return recordPath(workspace, {
      ...owner,
      workerName: owner.workerName || workerName,
      artifact: ARTIFACTS.WORKER_LOG,
    });
  }
  return legacyWorkerLogPath(workspace, workerName);
}

/**
 * argv を headless（画面なし）で起動し、標準出力/標準エラーを logPath へ直接リダイレクトする。
 *
 * 起動したプロセスは detach され、呼び出し元（使い捨てのCLIプロセス）が終了しても生き続ける。
 * 呼び出し元は返り値の不透明な参照を workers.json に記録し、以降の生存確認に使う。
 *
 * 返る pid は中継プロセス（headless-shim.js）のもの。シムは子（ログインシェル→エージェント）の
 * 終了コードでそのまま終了するため、**シムの生死 = ワーカーの生死** であり、生存確認にそのまま
 * 使える。終了させる場合はプロセスツリー全体を落とすこと（kill-tree.js::killProcessTree）。
 *
 * @param {object} params
 * @param {string[]} params.argv       - エージェントコマンド + 全引数
 * @param {string} params.cwd          - 作業ディレクトリ（worktree）
 * @param {string} params.logPath      - 標準出力/標準エラーの書き込み先（追記。親ディレクトリは自動作成）
 * @param {object} [params.env={}]     - 起動プロセスに注入する環境変数
 * @param {object|null} [params.onExit=null] - 子終了後にshimがログfd閉鎖後に実行する終了フック
 * @param {boolean} [params.viaRelay=false] - 短命な中継（headless-relay.js）を挟み、shim を
 *   呼び出し元のプロセスツリーから外す。呼び出し元が長く動き続ける場合に使う
 * @param {string} [params.instanceId] - 起動前に決めたプロセス世代ID
 * @param {string|null} [params.receiptPath] - shim がエージェントの起動前に書く起動記録
 * @returns {{ pid: number, processRef: string, logPath: string }}
 * @throws {Error} ログを準備できない場合、または spawn に失敗した場合
 */
function launchAgentHeadless({
  argv, cwd, logPath, env = {}, onExit = null, viaRelay = false, instanceId = undefined, receiptPath = null,
}) {
  // spawn が注入済み（テストが明示的に差し替えた）なら実プロセスは起きないので通す。
  const injected = viaRelay ? _relaySpawnSync !== spawnSync : _spawn !== spawn;
  const disabledReason = injected ? null : realSpawnDisabledReason();
  if (disabledReason) {
    throw new Error(
      `実ワーカーを起動しません: ${disabledReason}。` +
      `起動経路をテストから検証する場合は _setSpawn / _setRelaySpawnSync で注入してください。`
    );
  }

  // headless共通の環境変数を土台に、呼び出し元指定を上書きとして重ねる
  // （呼び出し元が明示的に指定した値が勝つ）。
  const launchEnv = { ...HEADLESS_ENV, ...env };
  const workspace = launchEnv.GH_MAESTRO_WORKSPACE || cwd;
  const workerName = launchEnv.GH_MAESTRO_WORKER;
  const childLiveness = processLiveness.createChildLivenessEnv({
    env: launchEnv,
    workspace,
    kind: 'worker',
    name: workerName || `headless-shim:${path.basename(argv[0] || 'agent')}:${process.pid}`,
    instanceId,
  });
  const shimEnv = childLiveness.env;
  const agentEnv = { ...launchEnv };
  // The resource identity belongs to the shim process. The launched agent CLI may itself
  // run gh-maestro code and must create its own process resource.
  delete agentEnv[RESOURCE_KEY_ENV];
  delete agentEnv[INSTANCE_ID_ENV];

  // ログインシェル経由のラップは維持する。$PROFILE の pwsh 関数として定義された
  // エージェント（claude-ds 等）は、これを通さないと解決できない（agent-exec.js 参照）。
  // 終了フックはログfdを保持するシェル内で実行せず、shimが子終了後に起動する。
  const shellArgs = buildLoginShellExecArgs(argv, process.platform, null, agentEnv);

  // ログの準備に失敗したらプロセスを起動しない。記録の残らないワーカーを走らせると、
  // 本Issueが解消しようとしている「後から追跡できない実行」がそのまま再発する。
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    // 実際に書けることをここで確認しておく（シムは標準出力を持たないため、
    // シム内で初めて失敗すると原因が一切残らない）。
    fs.closeSync(fs.openSync(logPath, 'a'));
  } catch (e) {
    throw new Error(`ログファイルを開けません: ${logPath} — ${e.message}`);
  }

  const shimArgs = [SHIM_PATH, JSON.stringify(shellArgs), logPath];
  if (onExit || receiptPath) shimArgs.push(JSON.stringify(onExit));
  if (receiptPath) shimArgs.push(receiptPath);
  const shimProcessEnv = { ...process.env, ...shimEnv };

  if (viaRelay) {
    const result = _relaySpawnSync(process.execPath, [RELAY_PATH], {
      env: shimProcessEnv,
      input: JSON.stringify({ shimArgs, cwd }),
      encoding: 'utf8',
      timeout: RELAY_TIMEOUT_MS,
      windowsHide: true,
    });
    let pid = null;
    if (result && result.status === 0) {
      try { pid = JSON.parse(String(result.stdout).trim()).pid; } catch {}
    }
    if (!Number.isInteger(pid) || pid <= 0) {
      const detail = result?.error?.message || String(result?.stderr || '').trim() || `exit ${result?.status}`;
      throw new Error(`エージェントプロセスの起動に失敗しました: ${detail}`);
    }
    return { pid, processRef: liveness.captureProcess(pid, childLiveness), logPath };
  }

  let child;
  try {
    child = _spawn(process.execPath, shimArgs, {
      cwd,
      env: shimProcessEnv,
      // 起動元の使い捨てCLIが終了してもワーカーを生かすために detached が要る。
      // node は detached でも正常に動く（pwsh は動かない。だからシムを挟んでいる）。
      detached: true,
      windowsHide: true,
      // シム自身の標準入出力は使わない。ログへの書き込みはシムが開くfdが担う。
      // ワーカーへのstdin EOFはシムが child.stdin.end() で送るため（Issue #244）、
      // シム自身のstdin は 'ignore' のままでよい（シムはstdinを読まない）。
      stdio: 'ignore',
    });
  } catch (e) {
    throw new Error(`エージェントプロセスの起動に失敗しました: ${e.message}`);
  }

  // 'error' リスナーが未登録のまま EventEmitter が 'error' を発火すると、Node は例外を
  // 送出して**呼び出し元プロセスごと落とす**。ここは非同期 spawn なので、返り値を返した後に
  // 発火しうる（リソース枯渇時など）。起動元は既に次の処理へ進んでいて例外を受け取れないため、
  // ログへ書き残すことが唯一の追跡手段になる。
  child.on('error', (e) => {
    try {
      fs.appendFileSync(logPath, `\n[gh-maestro] ワーカープロセスの起動でエラーが発生しました: ${e.message}\n`);
    } catch { /* ログにも書けない場合は諦める（ここで再throwすると同じ事故になる） */ }
  });

  if (!child.pid) {
    throw new Error('エージェントプロセスのPIDを取得できませんでした');
  }

  // 呼び出し元（使い捨てCLI）の終了を子がブロックしないよう切り離す。
  child.unref();

  return { pid: child.pid, processRef: liveness.captureProcess(child.pid, childLiveness), logPath };
}

module.exports = {
  launchAgentHeadless,
  workerLogPath,
  SHIM_PATH,
  RELAY_PATH,
  _setRelaySpawnSync: (fn) => { _relaySpawnSync = fn || spawnSync; },
  _setSpawn: (fn) => { _spawn = fn; },
  _setLiveness: (value) => { liveness = value || processLiveness; },
};
