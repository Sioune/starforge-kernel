import { existsSync } from "node:fs";
import { all, fromJson, get, run, toJson } from "../db.ts";
import { getAsset, getShot, selectedAssets } from "../domain.ts";
import { listRejections } from "../assets/asset-items.ts";
import { getJobExecution } from "../engine/runner.ts";
import { withJobBusinessOwner } from "../engine/job-business-owner.ts";
import { getProfile } from "../providers/registry.ts";
import { GEMINI_KEYFRAME_REVIEW_PROFILE_ID, keyframeReviewProfileIdForMode, modeAllowsAdapter } from "../shared/automation-mode.ts";
import { automationModeForShotId } from "../workflow/automation-mode.ts";
import { getKeyframeImageQc, runKeyframeImageQc } from "../shots/keyframe-image-qc.ts";
import { keyframeInputSignature } from "./episode-pipeline.ts";
import { isTransientTechnicalFailure, technicalRecoveryDelayMs } from "./recovery-policy.ts";
import { manualKeyframeRequestSignature, manualKeyframeQcReceiptRevision,
  type ManualKeyframeQcContext, type ManualKeyframeQcReceipt } from "./manual-keyframe-request.ts";

const MAX_IN_FLIGHT = 2;
const MAX_SCAN = 64;
const MAX_ATTEMPTS = 3;
type Retry = { jobId: string; attempts: number; nextCheckAt?: string };
type QcRow = { status: string; error_json: string | null; report_json: string | null; updated_at: string };
const inFlight = new Map<string, { jobId: string; promise: Promise<void> }>();
let scanAfter = 0;
let receiptFloor: number | undefined;
let receiptFloorRevision = -1;

function firstReceiptRow(): number {
  const revision = manualKeyframeQcReceiptRevision();
  if (receiptFloor !== undefined && receiptFloorRevision === revision) return receiptFloor;
  // One initial discovery scan, then only on a receipt insertion signal,
  // not on every timer or GET. The marker is written when a new job is inserted.
  // Recompute on an insertion signal
  // because SQLite can reuse lower rowids after project/job deletion. This is a search boundary,
  // never cached source/ownership/quality authorization.
  const first = get<{ first: number | null }>(`SELECT MIN(rowid) AS first FROM jobs
    WHERE capability='image' AND target_type='shot' AND json_valid(input_json)
      AND json_type(input_json,'$.options.manualKeyframeQc')='object'`)?.first;
  receiptFloor = first ?? ((get<{ last: number }>("SELECT COALESCE(MAX(rowid),0) AS last FROM jobs")?.last ?? 0) + 1);
  receiptFloorRevision = revision;
  scanAfter = receiptFloor - 1;
  return receiptFloor;
}

/** A manual image is an explicit request to review that image, independent of
 * whether its episode is allowed to run, paused, cancelled, or outside a fence.
 * This context authorizes QC only; it never selects a picture or resumes work. */
export function manualKeyframeQcContext(shotId: string): ManualKeyframeQcContext | undefined {
  const shot = getShot(shotId);
  const automationMode = shot ? automationModeForShotId(shotId) : "deepseek";
  if (!shot || automationMode === "deepseek") return;
  const parent = get<{ id: string; run_id: string; config_json: string }>(
    "SELECT id,run_id,config_json FROM episode_pipelines WHERE episode_id=?", shot.episodeId);
  const config = fromJson<{ reviewProfileId?: string; autoReviewEnabled?: boolean }>(parent?.config_json, {});
  if (config.autoReviewEnabled === false) return;
  const fallbackProfileId = config.reviewProfileId ?? (automationMode === "gemini" ? "text-antigravity-local" : "text-codex-local");
  const profileId = keyframeReviewProfileIdForMode(automationMode, fallbackProfileId);
  const profile = getProfile(profileId);
  const geminiDeepSeekReview = automationMode === "gemini" && profileId === GEMINI_KEYFRAME_REVIEW_PROFILE_ID;
  if (!profile?.enabled || profile.capability !== "text"
    || (!geminiDeepSeekReview && !modeAllowsAdapter(automationMode, "text", profile.adapter))) return;
  return { shotId, sourceSignature: keyframeInputSignature(shot), profileId,
    ...(parent ? { pipelineId: parent.id, runId: parent.run_id } : {}),
    preferredAssetId: selectedAssets(shotId, "image")?.id ?? null };
}

function retryFor(row: QcRow | undefined, jobId: string): Retry | undefined {
  if (!row) return;
  const error = fromJson<{ manualAutoQc?: Retry }>(row.error_json, {}).manualAutoQc;
  const running = fromJson<{ _execution?: { manualAutoQc?: Retry } }>(row.report_json, {})._execution?.manualAutoQc;
  const counts = [error, running].filter((retry): retry is Retry => retry?.jobId === jobId
    && Number.isSafeInteger(retry.attempts) && retry.attempts > 0);
  const maximum = counts.sort((a, b) => b.attempts - a.attempts)[0];
  return maximum ? { ...maximum, ...(error?.jobId === jobId && error.nextCheckAt ? { nextCheckAt: error.nextCheckAt } : {}) } : undefined;
}

function retryReady(row: QcRow | undefined, jobId: string): boolean {
  const retry = retryFor(row, jobId);
  if (retry && retry.attempts >= MAX_ATTEMPTS) return false;
  if (!row || row.status !== "error") return true;
  const error = fromJson<{ code?: string; retryable?: boolean }>(row.error_json, {});
  if (!isTransientTechnicalFailure(error.code ?? "KEYFRAME_IMAGE_QC_ERROR", error.retryable)) return false;
  if (!retry) return true;
  return Number.isSafeInteger(retry.attempts) && retry.attempts > 0 && retry.attempts < MAX_ATTEMPTS
    && typeof retry.nextCheckAt === "string" && Number.isFinite(Date.parse(retry.nextCheckAt))
    && Date.parse(retry.nextCheckAt) <= Date.now();
}

/** Reads current receipt, source, mode and human decisions. The saved run and
 * preferred selection are deliberately not QC permissions: they belong to the
 * stricter, separate pipeline continuation path. */
function eligible(jobId: string) {
  const execution = getJobExecution(jobId);
  const receipt = execution?.request.options?.manualKeyframeQc as ManualKeyframeQcReceipt | undefined;
  const assetId = (execution?.job.output as { assetId?: string } | undefined)?.assetId;
  const asset = typeof assetId === "string" ? getAsset(assetId) : undefined;
  if (!execution || !receipt || execution.job.status !== "succeeded" || execution.job.capability !== "image"
    || execution.job.targetType !== "shot" || receipt.shotId !== execution.job.targetId || receipt.jobId !== jobId
    || execution.request.options?.pipelineOwner || typeof receipt.requestSignature !== "string"
    || manualKeyframeRequestSignature(execution.request) !== receipt.requestSignature
    || !asset || asset.shotId !== receipt.shotId || asset.jobId !== jobId || asset.kind !== "image"
    || !asset.path || !existsSync(asset.path)) return;
  const context = manualKeyframeQcContext(receipt.shotId);
  if (!context || context.sourceSignature !== receipt.sourceSignature || context.profileId !== receipt.profileId
    || listRejections("shot", receipt.shotId).some(rejection => !rejection.resolved
      && (rejection.assetId === asset.id || !rejection.assetId))
    || get<{ decision: string }>(`SELECT decision FROM keyframe_manual_reviews WHERE asset_id=?
      ORDER BY created_at DESC,rowid DESC LIMIT 1`, asset.id)?.decision === "revoke") return;
  return { receipt, asset };
}

function qcNeedsDispatch(assetId: string, jobId: string): boolean {
  const row = get<QcRow>("SELECT status,error_json,report_json,updated_at FROM keyframe_image_qc WHERE asset_id=?", assetId);
  return (!row || ["pending", "running", "error"].includes(row.status)) && retryReady(row, jobId);
}

function markRetry(assetId: string, jobId: string, previousAttempts: number): void {
  if (!eligible(jobId)) return;
  const row = get<QcRow>("SELECT status,error_json,report_json,updated_at FROM keyframe_image_qc WHERE asset_id=?", assetId);
  if (!row || row.status !== "error") return;
  const error = fromJson<Record<string, unknown>>(row.error_json, {});
  const previous = retryFor(row, jobId);
  const attempts = Math.max(previousAttempts + 1, Number.isSafeInteger(previous?.attempts) ? previous!.attempts : 0);
  const retry: Retry = { jobId, attempts,
    ...(attempts < MAX_ATTEMPTS && isTransientTechnicalFailure(String(error.code ?? "KEYFRAME_IMAGE_QC_ERROR"),
      typeof error.retryable === "boolean" ? error.retryable : undefined)
      ? { nextCheckAt: new Date(Date.now() + technicalRecoveryDelayMs(attempts)).toISOString() } : {}) };
  // A simultaneous explicit recheck or another process's owner must retain its
  // newer row. Only append bookkeeping to the exact error just observed.
  run(`UPDATE keyframe_image_qc SET error_json=? WHERE asset_id=? AND status='error'
    AND updated_at=? AND error_json IS ?`, toJson({ ...error, manualAutoQc: retry }), assetId, row.updated_at, row.error_json);
}

function dispatch(jobId: string): boolean {
  const current = eligible(jobId);
  if (!current || inFlight.has(current.asset.id) || !qcNeedsDispatch(current.asset.id, jobId)) return false;
  const { asset, receipt } = current;
  const row = get<QcRow>("SELECT status,error_json,report_json,updated_at FROM keyframe_image_qc WHERE asset_id=?", asset.id);
  const attempts = retryFor(row, jobId)?.attempts ?? 0;
  // QC has an existing persistent execution owner and process-wide singleflight.
  // Clear any ambient pipeline owner so a pause/fence cannot block this explicit
  // manual review or make it an authorization to advance the episode.
  const promise = Promise.resolve().then(() => {
    if (!eligible(jobId)) return;
    return withJobBusinessOwner(undefined,
      () => runKeyframeImageQc(receipt.shotId, asset.id, { profileId: receipt.profileId,
        manualAutoQc: { jobId, attempts: attempts + 1 } }));
  })
    .then(result => { if (result?.status === "error") markRetry(asset.id, jobId, attempts); })
    .catch(() => { markRetry(asset.id, jobId, attempts); })
    .finally(() => { if (inFlight.get(asset.id)?.promise === promise) inFlight.delete(asset.id); });
  inFlight.set(asset.id, { jobId, promise });
  return true;
}

/** Launch at most two reviews and return immediately. Round-robin bounded reads
 * ensure old, stale or disabled receipts cannot starve later manual images. */
export function dispatchManualKeyframeQc(): { started: number; inFlight: number } {
  let started = 0;
  if (inFlight.size >= MAX_IN_FLIGHT) return { started, inFlight: inFlight.size };
  const floor = firstReceiptRow();
  scanAfter = Math.max(scanAfter, floor - 1);
  const rows = all<{ sequence: number; id: string }>(`SELECT j.rowid AS sequence,j.id FROM jobs j
    LEFT JOIN keyframe_image_qc q ON q.asset_id=CASE WHEN json_valid(j.output_json) THEN json_extract(j.output_json,'$.assetId') END
    WHERE j.rowid>? AND j.capability='image' AND j.target_type='shot' AND j.status='succeeded'
      AND json_valid(j.input_json) AND json_type(j.input_json,'$.options.manualKeyframeQc')='object'
      AND (q.asset_id IS NULL OR q.status IN ('pending','running','error'))
    ORDER BY j.rowid LIMIT ?`, scanAfter, MAX_SCAN);
  if (!rows.length) scanAfter = floor - 1;
  for (const row of rows) {
    scanAfter = row.sequence;
    if (dispatch(row.id)) started++;
    if (inFlight.size >= MAX_IN_FLIGHT) break;
  }
  return { started, inFlight: inFlight.size };
}

export function manualKeyframeQcDispatchSnapshot() {
  return { active: [...inFlight].map(([assetId, work]) => ({ assetId, jobId: work.jobId })) };
}

/** GET/UI visibility only. Backoff remains pending, while exhausted/terminal,
 * rejected, stale, disabled and unbound pictures cannot keep polling forever. */
export function manualKeyframeQcPending(shotId: string): boolean {
  for (const row of all<{ id: string }>(`SELECT j.id FROM jobs j
    LEFT JOIN keyframe_image_qc q ON q.asset_id=CASE WHEN json_valid(j.output_json) THEN json_extract(j.output_json,'$.assetId') END
    WHERE j.rowid>=? AND j.target_type='shot' AND j.target_id=? AND j.capability='image' AND j.status='succeeded'
      AND json_valid(j.input_json) AND json_type(j.input_json,'$.options.manualKeyframeQc')='object'
      AND (q.asset_id IS NULL OR q.status IN ('pending','running','error'))
      AND (q.status IS NOT 'error' OR NOT json_valid(q.error_json)
        OR COALESCE(json_extract(q.error_json,'$.manualAutoQc.attempts'),0)<?)
    ORDER BY j.created_at DESC,j.rowid DESC`, firstReceiptRow(), shotId, MAX_ATTEMPTS)) {
    const current = eligible(row.id);
    if (!current) continue;
    const qc = getKeyframeImageQc(current.asset.id);
    if (!qc || ["pending", "running"].includes(qc.status)) return true;
    if (qc.status !== "error" || !isTransientTechnicalFailure(qc.error?.code ?? "KEYFRAME_IMAGE_QC_ERROR", qc.error?.retryable)) continue;
    const raw = get<QcRow>("SELECT status,error_json,report_json,updated_at FROM keyframe_image_qc WHERE asset_id=?", current.asset.id);
    const retry = retryFor(raw, row.id);
    if (!retry || Number.isSafeInteger(retry.attempts) && retry.attempts > 0 && retry.attempts < MAX_ATTEMPTS
      && typeof retry.nextCheckAt === "string" && Number.isFinite(Date.parse(retry.nextCheckAt))) return true;
  }
  return false;
}
