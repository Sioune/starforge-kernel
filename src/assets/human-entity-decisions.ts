import { createHash } from "node:crypto";
import { all, fromJson, get } from "../db.ts";
import { getEpisode, getShot } from "../domain.ts";
import { getAssetItem } from "./asset-items.ts";
import { readAssetContinuity } from "./continuity-contract.ts";
import { confirmedAssetStory } from "./confirmed-asset-story.ts";
import { sceneVisibleQuote } from "./scene-asset-binding.ts";

export type HumanEntityDecision = {
  kind: "character" | "location" | "prop"; name: string; quote: string; itemIds: string[];
  originalName: string; originalItemIds: string[]; action: "confirm" | "replace";
};
export type HumanEntityDecisionReceipt = {
  id: string; token: string; runId: string; checkpointId: string; auditJobId: string; decidedAt: string;
  originalInputSignature: string;
  originalFailureSignature: string;
  submittedChoices: IdentityDecisionSubmission["choices"];
  confirmed: string; decisions: Array<HumanEntityDecision & { identitySignature: string }>;
};
export type IdentityDecisionCard = {
  token: string; runId: string; checkpointId: string; checkpointUpdatedAt: string; auditJobId: string;
  shotId: string; shotCode: string; title: string;
  questions: Array<{ key: string; kind: HumanEntityDecision["kind"]; name: string; quote: string; reason: string;
    currentItemIds: string[]; canConfirm: boolean; previouslyConfirmed: boolean; requiredTypes: string[]; quoteOptions?: string[];
    assets: Array<{ id: string; name: string; title: string; itemType: string; variant: string; status: string; identitySignature: string; previewUrl?: string }> }>;
};
export type IdentityDecisionSubmission = { token: string; choices: Array<{ key: string; action: "confirm" | "replace"; itemIds: string[]; identitySignatures?: string[]; quote?: string }> };

/** Identity choices remain local to the exact authored story and selected IDs.
 * Adding another required asset or approving an image does not erase a choice. */
export function entityIdentitySignature(itemIds: string[]): string {
  return createHash("sha256").update(JSON.stringify([...itemIds].sort().map(id => {
    const item = getAssetItem(id);
    return item ? { id, dramaId: item.dramaId, kind: item.kind, name: item.entityName, type: item.itemType,
      variant: item.variant, archived: item.status === "archived", continuity: readAssetContinuity(item.specJson) } : { id, missing: true };
  }))).digest("hex");
}

export function currentHumanEntityDecisions(shotId: string): HumanEntityDecisionReceipt | undefined {
  const shot = getShot(shotId), episode = shot && getEpisode(shot.episodeId);
  if (!shot || !episode) return;
  const receipt = fromJson<{ humanEntityDecision?: HumanEntityDecisionReceipt }>(shot.specJson, {}).humanEntityDecision;
  if (!receipt || receipt.confirmed !== confirmedAssetStory(shot) || !receipt.decisions?.length) return;
  if (!get("SELECT name FROM sqlite_master WHERE type='table' AND name='shot_identity_decisions'")) return;
  const saved = get<{ receipt_json: string }>("SELECT receipt_json FROM shot_identity_decisions WHERE id=? AND shot_id=?", receipt.id, shotId);
  if (!saved || saved.receipt_json !== JSON.stringify(receipt)) return;
  const current = all<{ id: string; run_id: string }>("SELECT id,run_id FROM episode_shot_pipelines WHERE scope_shot_id=? AND episode_id=?", shotId, episode.id);
  if (!current.some(row => row.id === receipt.checkpointId && row.run_id === receipt.runId)) return;
  const parent = all<{ run_id: string }>("SELECT run_id FROM episode_pipelines WHERE episode_id=?", episode.id);
  if (!parent.some(row => row.run_id === receipt.runId)) return;
  const mounted = new Set(all<{ item_id: string }>("SELECT item_id FROM shot_asset_refs WHERE shot_id=?", shotId).map(row => row.item_id));
  if (!receipt.decisions.every(choice => sceneVisibleQuote(receipt.confirmed, choice.quote)
    && choice.itemIds.length > 0 && new Set(choice.itemIds).size === choice.itemIds.length
    && choice.itemIds.every(id => {
      const item = getAssetItem(id);
      return mounted.has(id) && item?.dramaId === episode.dramaId && item.kind === choice.kind
        && item.entityName === choice.name && item.status !== "archived";
    }) && entityIdentitySignature(choice.itemIds) === choice.identitySignature)) return;
  return receipt;
}
