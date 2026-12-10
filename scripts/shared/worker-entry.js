'use strict';
// workers.json のエントリを正規化・構築する。
//
// 新形式: { pid, resourceKey, instanceId, startTime, logPath, agentId, issue, skill, baseBranch, modelPhase }。
//   pid/resourceKey/instanceId — headless起動したプロセスの識別。生存確認は決定論的OS資源への接続で行い、
//     PIDは停止先の指定にだけ使う（scripts/shared/worker-liveness.js 参照）。
//   startTime — workerの起動日時。応答コメントの起動後判定と経過時間表示に使う。
//   logPath — ワーカーの標準出力/標準エラーの記録先。1ワーカー1ファイルで追記される。
//   agentId — エージェントごとに異なる挙動を後段で切り替えるための情報。
//   issue/skill — orchestrator が workerName を覚えずに〈issue + skill〉でワーカーを
//     指せるようにするための識別子（resolveWorkerName 参照）。agentId は役割と1対1で
//     ないため判別に使えない。
//   baseBranch — このワーカーのPRのベースブランチ。初回起動（spawn-worker.js）が登録し、
//     resume配送（worker-supervisor.js）が GH_MAESTRO_BASE_BRANCH 環境変数として再注入する
//     ために使う（Issue #269）。本変更以前に起動したレガシーレコードには無い。
//   modelPhase — 旧形式（Issue #835 以前）。coder / senior-coder の初回起動時に planning が
//     書かれていた。新規登録では書かない。計画中／実装中の記録（scripts/shared/model-phase.js）が
//     無い旧形式のワーカーの読み替えにだけ使う。未設定は null へ正規化する。
//
// レガシー: paneId / notifierPid は、WezTermペイン運用時代（Issue #151 以前）に
// 起動されたワーカーのエントリを読むためだけに残している。新規登録では設定されない。
// 移行前セッションが残したペイン・プロセスを掃除する経路が、これらを読んで動く。
// 旧形式（pane_id文字列のみ）で書かれた既存の workers.json とも後方互換に読める。
//
// spawn-worker.js が新規ワーカーを登録する際も、この関数に候補値を渡して
// 正規化済みエントリを構築する（生成用の別関数を持たず、正規化ロジックを一本化する）。

/**
 * PIDとして妥当な正の整数なら Number を、そうでなければ null を返す。
 * 文字列・浮動小数・0以下・NaN はすべて不正として弾く（不正PIDでのkill/生存判定を防ぐ）。
 * @param {unknown} v
 * @returns {number|null}
 */
function normalizePid(v) {
  // 型を先に絞る。boolean は Number(true) === 1 となり、素通しすると PID 1 として
  // 扱われてしまう（Windowsでは System Idle Process、Unixでは init）。
  if (typeof v !== 'number' && typeof v !== 'string') return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function normalizeModelPhase(v) {
  if (v === undefined || v === null) return null;
  if (v === 'planning') return v;
  throw new Error(`workers.json の modelPhase が不正です: ${JSON.stringify(v)}`);
}

function normalizeWorkerEntry(v) {
  if (v && typeof v === 'object') {
    return {
      pid: normalizePid(v.pid),
      resourceKey: typeof v.resourceKey === 'string' && v.resourceKey !== '' ? v.resourceKey : null,
      instanceId: typeof v.instanceId === 'string' && v.instanceId !== '' ? v.instanceId : null,
      startTime: typeof v.startTime === 'string' ? v.startTime : null,
      logPath: typeof v.logPath === 'string' ? v.logPath : null,
      agentId: v.agentId ?? null,
      issue: v.issue != null ? Number(v.issue) : null,
      skill: v.skill ?? null,
      baseBranch: typeof v.baseBranch === 'string' && v.baseBranch !== '' ? v.baseBranch : null,
      modelPhase: normalizeModelPhase(v.modelPhase),
      // ── レガシー（移行前セッションの掃除にのみ使う） ──
      paneId: v.paneId != null ? String(v.paneId) : null,
      notifierPid: v.notifierPid ?? null,
    };
  }
  // 最旧形式: pane_id 文字列そのものがエントリだった時代
  return {
    pid: null, resourceKey: null, instanceId: null, startTime: null, logPath: null,
    agentId: null, issue: null, skill: null, baseBranch: null, modelPhase: null,
    paneId: v != null ? String(v) : null, notifierPid: null,
  };
}

module.exports = { normalizeWorkerEntry, normalizePid };
