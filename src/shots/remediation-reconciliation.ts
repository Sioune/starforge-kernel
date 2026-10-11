import { all, db, fromJson, withReadContext } from "../db.ts";
import { createRecoveryRecheck, recoveryInputVersion } from "../performance/recovery-recheck.ts";
import { getShot } from "../domain.ts";
import { jobBusinessOwnerDisposition } from "../engine/job-business-owner.ts";
import { getRejectionRemediationCycle, markRejectionRemediationApplied, rejectionRemediationSuperseded,
  repairOptionalAssetGapAudit } from "./rejection-remediation.ts";

let afterId = "";
const recheck = createRecoveryRecheck();
/** Bounded metadata reconciliation, not a generation/review worker. No page visit required.
 * Rotate across ineligible rows so paused or unsaved cycles cannot starve other projects. */
export function reconcileSavedRemediations(limit = 20): { inspected: number; changed: number } {
  return withReadContext(() => reconcileSavedRemediationsWork(limit));
}
function reconcileSavedRemediationsWork(limit: number): { inspected: number; changed: number } {
  const batch = all<{ id: string; input_json: string | null }>(`
    SELECT c.id,j.input_json FROM prompt_remediation_cycles c LEFT JOIN jobs j ON j.id=c.job_id
    WHERE c.status IN ('ready','audit_failed','failed') AND c.target='keyframe' AND c.id>?
      AND NOT EXISTS (SELECT 1 FROM prompt_remediation_cycles n WHERE n.shot_id=c.shot_id AND n.target=c.target
        AND (n.created_at>c.created_at OR (n.created_at=c.created_at AND n.id>c.id)))
    ORDER BY c.id LIMIT ?`, afterId, Math.max(1, Math.min(100, Math.floor(limit) || 20)));
  if (!batch.length) { afterId = ""; return { inspected: 0, changed: 0 }; }
  afterId = batch.at(-1)!.id;
  let changed = 0;
  for (const row of batch) {
    const version = recoveryInputVersion(db);
    if (!recheck.needed(row.id, version)) continue;
    const input = fromJson<{ options?: { pipelineOwner?: unknown } }>(row.input_json ?? "{}", {});
    if (jobBusinessOwnerDisposition(input.options?.pipelineOwner) !== "runnable") continue;
    const cycle = getRejectionRemediationCycle(row.id);
    if (!cycle || rejectionRemediationSuperseded(cycle)) continue;
    const repaired = repairOptionalAssetGapAudit(cycle.id);
    const shot = getShot(cycle.shotId);
    const applied = repaired?.status === "ready" && shot?.keyframePrompt
      ? markRejectionRemediationApplied(shot.id, shot.keyframePrompt, cycle.id) : undefined;
    if (applied || repaired?.status !== cycle.status) changed++;
    recheck.settled(row.id, version, recoveryInputVersion(db));
  }
  return { inspected: batch.length, changed };
}
