import { all, fromJson, get, requestMemo } from "../db.ts";
import { planShotReferences } from "../shots/reference-plan.ts";
import { getShot, selectedAssets } from "../domain.ts";
import { listShotAssetRefs } from "../assets/shot-refs.ts";
import { keyframeQcEvidenceDependencies } from "../shots/keyframe-image-qc.ts";
import { sceneRelation } from "../shots/scene-continuity.ts";
import { propCheckpointEvidenceSource } from "../shots/prop-continuity.ts";
import { sceneBindingDependencies } from "../assets/scene-asset-binding.ts";
import { mountedStoryEvidenceDependencies } from "../assets/mounted-story-evidence.ts";
import { mountedReconciliationDependencies } from "../assets/mounted-asset-reconciliation.ts";

/** Only selected media, actual entity anchors and actual predecessor evidence. Collection
 * tokens cover new anchors and reordering; unrelated same-drama progress is not a dependency. */
export function shotSchedulingDependencies(shotId: string, purpose: "checkpoint" | "frontier" = "checkpoint"): string[] {
  return requestMemo(`scheduling-dependencies:${purpose}:${shotId}`, () => {
  const graph = continuityGraph();
  graph.add(videoReadDependencies(shotId));
  graph.selectedQc(shotId);
  if (purpose === "checkpoint") {
    graph.scene(shotId);
    const prop = propCheckpointEvidenceSource(shotId);
    if (prop.catalogDramaId) graph.add([`prop-catalog:${prop.catalogDramaId}`]);
    if (prop.previousShotId) graph.selectedQc(prop.previousShotId);
  }
  return graph.keys();
  });
}

export function episodeSchedulingDependencies(episodeId: string): string[] {
  const graph = continuityGraph();
  graph.add([`row:episodes:${episodeId}`, `episode-shots:${episodeId}`]);
  for (const shot of all<{ id: string }>("SELECT id FROM shots WHERE episode_id=?", episodeId)) graph.selectedQc(shot.id);
  return graph.keys();
}

function continuityGraph() {
  const keys = new Set<string>(), reviewed = new Set<string>(), scenes = new Set<string>();
  const add = (values: readonly string[]) => { for (const key of values) keys.add(key); };
  function base(shotId: string) {
    const facts = requestMemo(`continuity-dependency-base:${shotId}`, () => {
    const dependencies = [`shot:${shotId}`];
    const shot = getShot(shotId);
    if (!shot) return { dependencies, shot: undefined };
    dependencies.push(`row:episodes:${shot.episodeId}`, ...sceneBindingDependencies(shotId),
      ...mountedStoryEvidenceDependencies(shotId), ...mountedReconciliationDependencies(shotId));
    for (const ref of listShotAssetRefs(shot.id)) {
      dependencies.push(`item:${ref.itemId}`);
      if (ref.resolvedAssetId) dependencies.push(`row:assets:${ref.resolvedAssetId}`);
    }
    return { dependencies, shot };
    });
    add(facts.dependencies);
    return facts.shot;
  }
  function selectedQc(shotId: string) {
    if (reviewed.has(shotId)) return;
    reviewed.add(shotId);
    const shot = base(shotId), asset = selectedAssets(shotId, "image");
    if (!shot || !asset) return;
    keys.add(`row:assets:${asset.id}`);
    if (!get("SELECT asset_id FROM keyframe_image_qc WHERE asset_id=?", asset.id)) return;
    add(keyframeQcEvidenceDependencies(shotId));
    if (!asset.jobId) return;
    keys.add(`row:jobs:${asset.jobId}`);
    const origin = get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", asset.jobId);
    const handoff = fromJson<{ options?: { keyframeFirstFrameReuse?: { sourceShotId?: string } } }>(origin?.input_json, {}).options?.keyframeFirstFrameReuse;
    if (handoff) {
      // The recorded source and the current predecessor may differ after a reorder.
      if (handoff.sourceShotId) base(handoff.sourceShotId);
      scene(shotId);
    }
  }
  function scene(shotId: string) {
    if (scenes.has(shotId)) return;
    scenes.add(shotId);
    const shot = base(shotId);
    if (!shot) return;
    const episode = get<{ drama_id: string }>("SELECT drama_id FROM episodes WHERE id=?", shot.episodeId);
    if (episode) keys.add(`shot-order:${episode.drama_id}`);
    const relation = sceneRelation(shotId);
    if (!relation?.previousShotId) return;
    const previous = getShot(relation.previousShotId);
    keys.add(`row:shots:${relation.previousShotId}`);
    if (previous) keys.add(`row:episodes:${previous.episodeId}`);
    if (relation.mode !== "continuous") return;
    const spec = fromJson<{ keyframeFirstFrame?: { mode?: string; previousShotId?: string } }>(shot.specJson, {});
    const manual = relation.source === "manual" || (spec.keyframeFirstFrame?.mode === "copy-last"
      && spec.keyframeFirstFrame.previousShotId === previous?.id && previous?.episodeId === shot.episodeId);
    if (manual) {
      base(relation.previousShotId);
      if (relation.previousAssetId) keys.add(`row:assets:${relation.previousAssetId}`);
    } else selectedQc(relation.previousShotId);
  }
  return { add, selectedQc, scene, keys: () => [...keys] };
}

/** Video writing deliberately does not depend on other shots, image review prose or
 * unrelated library entities. Track collection changes plus the actual selected media,
 * and entity families so a newly approved face/outfit companion also invalidates. */
export function videoReadDependencies(shotId: string): string[] {
  return requestMemo(`video-read-dependencies:${shotId}`, () => {
  const row = get<{ episode_id: string; drama_id: string }>(`SELECT s.episode_id,e.drama_id
    FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE s.id=?`, shotId);
  const keys = [`shot:${shotId}`, ...mountedStoryEvidenceDependencies(shotId), ...mountedReconciliationDependencies(shotId)];
  if (!row) return keys;
  keys.push(`row:episodes:${row.episode_id}`, `row:dramas:${row.drama_id}`);
  const items = all<{ id: string; drama_id: string | null; kind: string | null; entity_name: string; entity_code: string }>(
    `SELECT r.item_id AS id,i.drama_id,i.kind,i.entity_name,i.entity_code
      FROM shot_asset_refs r LEFT JOIN asset_items i ON i.id=r.item_id WHERE r.shot_id=?`, shotId);
  for (const item of items) {
    keys.push(`item:${item.id}`);
    if (item.kind === "character") for (const dramaId of new Set([row.drama_id, item.drama_id ?? "*"])) {
      keys.push(`entity-name:${dramaId}:${item.entity_name}`);
      if (item.entity_code) keys.push(`entity-code:${dramaId}:${item.entity_code}`);
    }
  }
  const plan = planShotReferences(shotId, "video");
  for (const ref of plan.references) {
    if (ref.path) keys.push(`asset-path:${ref.path}`);
    if (ref.logicalId?.startsWith("ait_")) keys.push(`item:${ref.logicalId}`);
  }
  if (plan.keyframe) keys.push(`row:assets:${plan.keyframe.id}`);
  // A manual reference can currently be unresolved, and become available on an asset
  // update without modifying the reference row itself.
  for (const ref of all<{ asset_id: string | null }>("SELECT asset_id FROM shot_references WHERE shot_id=?", shotId))
    if (ref.asset_id) keys.push(`row:assets:${ref.asset_id}`);
  return [...new Set(keys)];
  });
}
