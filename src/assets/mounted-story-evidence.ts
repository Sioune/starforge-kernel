import { createHash } from "node:crypto";
import { all, fromJson, get, requestMemo, withReadContext } from "../db.ts";
import { getEpisode, getShot, updateShot } from "../domain.ts";
import { readAssetContinuity } from "./continuity-contract.ts";
import { confirmedAssetStory } from "./scene-asset-binding.ts";
import { mountedEvidenceAuditReceiptMatches, parseMountedEvidenceAudit } from "./mounted-evidence-audit.ts";
import { assetDiscoveryInput, type AssetDiscoveryInput, type AssetDiscoveryReport } from "./runtime-asset-discovery.ts";
import type { WorkerRequest } from "../providers/types.ts";

type Approval = { signature: string; input: AssetDiscoveryInput; proposal: AssetDiscoveryReport; auditJobId: string };

/** Identity and confirmed story, not draft/approved progress or derived prompts.
 * Approval of a prepared image must not invalidate its already verified use. */
function sourceSignature(shotId: string): string {
  const shot = getShot(shotId);
  return createHash("sha256").update(JSON.stringify({ episodeId: shot?.episodeId,
    dramaId: shot ? getEpisode(shot.episodeId)?.dramaId : null, confirmed: shot ? confirmedAssetStory(shot) : null,
    mounted: all<{ id: string; drama_id: string; kind: string; entity_name: string; item_type: string; status: string; spec_json: string }>(
      `SELECT i.id,i.drama_id,i.kind,i.entity_name,i.item_type,i.status,i.spec_json FROM shot_asset_refs r
       JOIN asset_items i ON i.id=r.item_id WHERE r.shot_id=? ORDER BY i.id,r.role`, shotId)
      .map(({ spec_json, status, ...item }) => ({ ...item, archived: status === "archived", continuity: readAssetContinuity(spec_json) })),
  })).digest("hex");
}

function approvedItemIds(shotId: string, approval: Approval): Set<string> {
  const job = get<{ capability: string; target_type: string; target_id: string; status: string; input_json: string; output_json: string }>(
    "SELECT capability,target_type,target_id,status,input_json,output_json FROM jobs WHERE id=?", approval.auditJobId);
  const request = fromJson<WorkerRequest>(job?.input_json ?? "{}", { prompt: "" });
  const output = fromJson<{ kind?: string; text?: string }>(job?.output_json ?? "{}", {});
  if (!job || job.capability !== "text" || job.target_type !== "shot" || job.target_id !== shotId || job.status !== "succeeded"
    || !mountedEvidenceAuditReceiptMatches(request, approval.input, approval.proposal)
    || output.kind !== "text" || !parseMountedEvidenceAudit(output.text ?? "", approval.input, approval.proposal).approved)
    throw new Error("本镜实体出场没有匹配的独立成功核验回执");
  return new Set(approval.proposal.entities.filter(entity => entity.kind === "prop")
    .flatMap(entity => approval.input.mounted?.filter(item => item.kind === entity.kind && item.name === entity.name)
      .map(item => item.itemId) ?? []));
}

/** A scoped introduction proof only. Never a global alias, image QC pass or
 * evidence of holding/releasing/falling; those gates remain independent. */
export function recordMountedStoryEvidence(input: AssetDiscoveryInput, proposal: AssetDiscoveryReport, auditJobId: string): void {
  const shot = getShot(input.shotId);
  if (!shot || confirmedAssetStory(shot) !== input.confirmed
    || assetDiscoveryInput(input.shotId, input.trigger, input.purpose, input.formal?.candidate.id,
      input.formal?.visualAvailable, input.mountedTargetIds).inputSignature !== input.inputSignature)
    throw new Error("确认剧情或实体来源已变化，旧出场核验不得写入");
  const approval = { signature: sourceSignature(shot.id), input, proposal, auditJobId };
  approvedItemIds(shot.id, approval);
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  updateShot(shot.id, { specJson: JSON.stringify({ ...spec, mountedStoryEvidence: approval }) });
}

export function mountedPropIntroductionApproved(shotId: string, itemId: string): boolean {
  return withReadContext(() => requestMemo(`mounted-story-evidence:${shotId}`, () => {
    const shot = getShot(shotId);
    const approval = shot && fromJson<{ mountedStoryEvidence?: Approval }>(shot.specJson, {}).mountedStoryEvidence;
    if (!approval || approval.signature !== sourceSignature(shotId)) return new Set<string>();
    try { return approvedItemIds(shotId, approval); } catch { return new Set<string>(); }
  }).has(itemId));
}

/** Historical computation evidence for closing its original machine error.
 * A later story/ref change may invalidate current use without undoing a genuine
 * completed audit. This function never grants current prop introduction. */
export function historicalMountedStoryAudit(shotId: string, inputSignature: string): string | undefined {
  const shot = getShot(shotId);
  const approval = shot && fromJson<{ mountedStoryEvidence?: Approval }>(shot.specJson, {}).mountedStoryEvidence;
  if (!approval || approval.input.shotId !== shotId || approval.input.episodeId !== shot!.episodeId
    || approval.input.purpose !== "mounted" || approval.input.inputSignature !== inputSignature
    || !approval.input.mountedTargetIds?.length) return;
  try {
    const ids = approvedItemIds(shotId, approval);
    return approval.input.mountedTargetIds.every(id => ids.has(id)) ? approval.auditJobId : undefined;
  } catch { return; }
}

export function mountedStoryEvidenceDependencies(shotId: string): string[] {
  const shot = getShot(shotId);
  const approval = shot && fromJson<{ mountedStoryEvidence?: Approval }>(shot.specJson, {}).mountedStoryEvidence;
  return approval && typeof approval.auditJobId === "string" ? [`row:jobs:${approval.auditJobId}`] : [];
}
