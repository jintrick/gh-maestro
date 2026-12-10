'use strict';
// review-phase1-manifest.js — Review Manager フェーズ1が書いた実行manifestの検査。
//
// 同じ検査を2か所から呼ぶ（Issue #825）:
//   - check-review-manifest.js: Review Manager が終了する前に、自分の下書きを検査する
//   - run-review-manager.js: Review Manager の終了後に、最後の防御として同じ検査をする
// 検査基準を一方だけ変えると、自己検査に通った manifest が終了後に弾かれる（またはその逆）ため、
// 基準はこのモジュールにだけ置く。
//
// require されるだけのモジュール（CLIエントリポイントなし）のため --help 対象外。

const { validateManifest, validateReviewInstructionRanges } = require('../run-review-jobs');

/**
 * Issue本文を取得できなかったとき、受け入れ条件葉を取得不能の理由付きで除外し、
 * ジョブ割当からも外す。manifest をその場で書き換える。
 */
function applyUnavailableIssueBody(manifest, evidence) {
  if (!evidence || evidence.status !== 'unavailable'
      || !manifest.coverage_ledger || !Array.isArray(manifest.coverage_ledger.leaves)) return;

  const acceptanceLeaf = manifest.coverage_ledger.leaves.find(leaf => (
    leaf && leaf.id === 'correctness/acceptance-criteria'
  ));
  if (acceptanceLeaf) {
    acceptanceLeaf.decision = 'excluded';
    acceptanceLeaf.rationale = `対象Issue本文を取得できないため照合を行いません。取得エラー: ${evidence.reason}`;
  }
  if (Array.isArray(manifest.jobs)) {
    manifest.jobs = manifest.jobs
      .map(job => ({
        ...job,
        leaf_ids: Array.isArray(job.leaf_ids)
          ? job.leaf_ids.filter(id => id !== 'correctness/acceptance-criteria')
          : job.leaf_ids,
      }))
      .filter(job => !Array.isArray(job.leaf_ids) || job.leaf_ids.length > 0);
  }
}

/**
 * フェーズ1の manifest を検査し、合格ならスーパーバイザの入力記録を付加した manifest を返す。
 *
 * 入力 manifest は変更しない。付加済みの値は戻り値の manifest にだけ入るため、
 * 保存や checkpoint には必ず戻り値を使うこと。
 *
 * @param {unknown} manifest JSONとして読み取った値
 * @param {{pr: string|number, repo: string, headRefOid: string, startedAt: string,
 *   reviewInstructions: object, reviewInstructionsContent: string, issueBodyEvidence: object}} ctx
 * @returns {{ok: true, manifest: object} | {ok: false, stage: 'manifest'|'attached'|'ranges', errors: string[], reason: string}}
 *   reason は終了後の検査が従来から報告してきた文言と同じ（1段目だけは呼び出し側がファイルパスを前置する）。
 */
function checkPhase1Manifest(manifest, ctx) {
  const candidate = manifest && typeof manifest === 'object' && !Array.isArray(manifest)
    ? JSON.parse(JSON.stringify(manifest))
    : manifest;
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    delete candidate.acceptanceCriteria;
  }
  const validation = validateManifest(candidate);
  if (!validation.valid || !Array.isArray(candidate.jobs) || String(candidate.pr) !== String(ctx.pr)
      || candidate.repo !== ctx.repo || candidate.headRefOid !== ctx.headRefOid) {
    const errors = [...validation.errors];
    // 形の検査に不合格でも、PR/REPO/HEAD の食い違いは併せて示す（一度の書き直しで両方を直せるように）。
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      if (validation.valid && !Array.isArray(candidate.jobs)) errors.push('jobs must be an array');
      if (String(candidate.pr) !== String(ctx.pr)) errors.push(`pr ${JSON.stringify(candidate.pr)} does not match ${ctx.pr}`);
      if (candidate.repo !== ctx.repo) errors.push(`repo ${JSON.stringify(candidate.repo)} does not match ${ctx.repo}`);
      if (candidate.headRefOid !== ctx.headRefOid) errors.push(`headRefOid ${JSON.stringify(candidate.headRefOid)} does not match ${ctx.headRefOid}`);
    }
    return { ok: false, stage: 'manifest', errors, reason: `manifest 不正またはPR/HEAD不一致: ${errors.join('; ')}` };
  }
  candidate.reviewInstructions = ctx.reviewInstructions;
  candidate.issueBodyEvidence = ctx.issueBodyEvidence;
  candidate.reviewGenerationStartTime = ctx.startedAt;
  applyUnavailableIssueBody(candidate, ctx.issueBodyEvidence);
  const attachedValidation = validateManifest(candidate);
  if (!attachedValidation.valid) {
    return { ok: false, stage: 'attached', errors: attachedValidation.errors, reason: `入力記録付きmanifestが不正です: ${attachedValidation.errors.join('; ')}` };
  }
  const reviewRangeErrors = validateReviewInstructionRanges(candidate, ctx.reviewInstructionsContent);
  if (reviewRangeErrors.length > 0) {
    return { ok: false, stage: 'ranges', errors: reviewRangeErrors, reason: `manifest内REVIEW.md担当範囲が不正です: ${reviewRangeErrors.join('; ')}` };
  }
  return { ok: true, manifest: candidate };
}

module.exports = { applyUnavailableIssueBody, checkPhase1Manifest };
