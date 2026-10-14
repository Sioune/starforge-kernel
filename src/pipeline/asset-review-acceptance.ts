import { existsSync } from "node:fs";
import { get } from "../db.ts";
import { getAsset } from "../domain.ts";
import { getJobExecution } from "../engine/runner.ts";
import { listRejections, type AssetItem } from "../assets/asset-items.ts";
import { assetGenerationJobs, assetImageAttemptLimit, hasUnreviewedHumanRejection } from "./asset-preparation-policy.ts";

/** Adopt only an actual candidate from this asset's current automatic run. */
export function ownedAssetReviewCandidate(item: AssetItem, pipelineId: string, runId: string) {
  if (item.status === "archived" || hasUnreviewedHumanRejection(item)
    || get("SELECT id FROM jobs WHERE target_type='asset-item' AND target_id=? AND (capability='image' OR json_extract(input_json,'$.options.assetBriefTask')=1) AND status IN ('queued','running') LIMIT 1", item.id)) return;
  const jobs = assetGenerationJobs(item.id, pipelineId, runId), latest = jobs[0];
  if (!latest || latest.status !== "succeeded") return;
  const execution = getJobExecution(latest.id), output = execution?.job.output;
  const assetId = output && "assetId" in output && typeof output.assetId === "string" ? output.assetId : undefined;
  const asset = assetId ? getAsset(assetId) : undefined;
  if (!asset || get<{asset_item_id:string}>("SELECT asset_item_id FROM assets WHERE id=?",asset.id)?.asset_item_id !== item.id
    || asset.jobId !== latest.id || asset.kind !== "image"
    || !asset.path || !existsSync(asset.path)) return;
  // A human withdrawal/rejection is a distinct instruction; automatic failed
  // reviews may be superseded by the explicitly authorized final acceptance.
  if (get("SELECT id FROM asset_events WHERE item_id=? AND asset_id=? AND action='unapproved' AND actor<>'episode-automation' LIMIT 1", item.id, asset.id)) return;
  for (const rejection of listRejections("asset-item", item.id).filter(r => !r.resolved && r.assetId === asset.id)) {
    if (!get("SELECT id FROM asset_events WHERE item_id=? AND action='rejected' AND actor='episode-automation' AND json_extract(detail_json,'$.rejectionId')=? LIMIT 1", item.id, rejection.id)) return;
  }
  const limit = assetImageAttemptLimit(item.dramaId);
  return { asset, jobId: latest.id, paidAttempts: jobs.length, limit, final: jobs.length >= limit };
}
