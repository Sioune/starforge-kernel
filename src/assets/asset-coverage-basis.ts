import { createHash } from "node:crypto";
import { all, get, run, nowIso } from "../db.ts";
import { getEpisode, getShot } from "../domain.ts";
import { readAssetContinuity } from "./continuity-contract.ts";
import { localSceneBindings } from "./scene-asset-binding.ts";
import { mountedReconciliationBindings } from "./mounted-asset-reconciliation.ts";
import { propAppearanceBindings } from "./prop-appearance.ts";

/** Semantic inventory depends on confirmed story and mounted identities, not image
 * approval heartbeats, derived prompt edits or unrelated episode/library changes. */
export function assetCoverageBasisSignature(shotId: string): string {
  const shot = getShot(shotId);
  if (!shot) throw new Error("资产覆盖来源分镜不存在");
  let spec: Record<string, unknown> = {};
  try { spec = JSON.parse(shot.specJson || "{}"); } catch { /* legacy */ }
  return createHash("sha256").update(JSON.stringify({
    dramaId: getEpisode(shot.episodeId)?.dramaId, episodeId: shot.episodeId,
    prompt: shot.prompt, focusCharacters: shot.focusCharacters,
    narrative: ["logline", "beats", "dialogue", "narration", "firstFrame", "lastFrame", "focusCharacters"].map(key => spec?.[key] ?? null),
    sceneBinding: spec.sceneAssetBinding ? localSceneBindings(shotId) : undefined,
    mountedReconciliation: spec.mountedReconciliation ? mountedReconciliationBindings(shotId) : undefined,
    propAppearance: spec.propAppearance ? propAppearanceBindings(shotId) : undefined,
    // Identity/alias changes invalidate coverage, approval progress does not.
    // Query identity metadata directly; inventory does not need file readiness probes.
    mounted: all<{ item_id: string; role: string; entity_name: string; kind: string; item_type: string;
      status: string; spec_json: string }>(`SELECT r.item_id,r.role,i.entity_name,i.kind,i.item_type,i.status,i.spec_json
        FROM shot_asset_refs r JOIN asset_items i ON i.id=r.item_id WHERE r.shot_id=? ORDER BY r.item_id,r.role`, shotId)
      .map(ref => [ref.item_id, ref.role, ref.entity_name, ref.kind, ref.item_type, ref.status === "archived",
        [...readAssetContinuity(ref.spec_json).aliases].sort()]),
  })).digest("hex");
}

export function assetCoverageBasis(shotId: string): "unknown" | "current" | "stale" {
  const row = get<{ input_signature: string }>("SELECT input_signature FROM shot_asset_coverage WHERE shot_id=?", shotId);
  return !row ? "unknown" : row.input_signature === assetCoverageBasisSignature(shotId) ? "current" : "stale";
}

/** Call only after a full mounting plan or full inventory review was applied. A
 * narrow missing-entity repair must not certify the rest of a changed shot. */
export function recordAssetCoverageBasis(shotId: string, source: string): void {
  run(`INSERT INTO shot_asset_coverage(shot_id,input_signature,source,checked_at) VALUES(?,?,?,?)
    ON CONFLICT(shot_id) DO UPDATE SET input_signature=excluded.input_signature,source=excluded.source,checked_at=excluded.checked_at`,
    shotId, assetCoverageBasisSignature(shotId), source, nowIso());
}
