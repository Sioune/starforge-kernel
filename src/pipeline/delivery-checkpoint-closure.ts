import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { all, db, fromJson, get, nowIso, run, toJson, withRequestReads } from "../db.ts";
import { getAssembly, getAssemblyRender } from "../assembly/assembly.ts";
import { getAssemblySubtitleTrack } from "../assembly/subtitles.ts";
import { assemblyFormalDeliveryReady } from "../assembly/upscale.ts";
import { getShot, listShots, selectedAssets } from "../domain.ts";
import { recordAutomationEvent } from "./automation-observability.ts";
import { observePipelineExecution } from "./execution-metrics.ts";

type Parent = { id: string; episode_id: string; run_id: string; status: string; stage: string;
  config_json: string; state_json: string; active_job_id: string | null; finished_at: string | null };
type Child = Parent & { parent_pipeline_id: string; scope_shot_id: string; error_json: string | null };
type State = Record<string, unknown> & {
  completionTarget?: string; assemblyId?: string; masterRenderId?: string; subtitleTrackId?: string;
  deliveryQc?: { checkedAt?: string; masterReady?: boolean; subtitleReady?: boolean; subtitleStale?: boolean };
  directorWarnings?: Array<{ status: string }>; directorRegeneration?: unknown;
  keyframeBlocks?: Record<string, unknown>; propContinuityBlocks?: Record<string, unknown>;
};
const fileReady = (path: string | null | undefined): boolean => {
  if (!path) return false;
  try { const stat = statSync(path); return stat.isFile() && stat.size > 0; } catch { return false; }
};

/** Bookkeeping only, after real delivery. Never calls a model, selects media, approves
 * a review, wakes a checkpoint, or treats a cancelled/paused child as completed. */
export function reconcileDeliveredShotCheckpoints(pipelineId: string, isExecuting: (id: string) => boolean = () => false): string[] {
  return withRequestReads(() => {
    db.exec("SAVEPOINT delivered_checkpoint_closure");
    try {
      const closed = closeDeliveredChildren(pipelineId, isExecuting);
      db.exec("RELEASE delivered_checkpoint_closure");
      return closed;
    } catch (error) {
      db.exec("ROLLBACK TO delivered_checkpoint_closure; RELEASE delivered_checkpoint_closure");
      throw error;
    }
  });
}

function closeDeliveredChildren(pipelineId: string, isExecuting: (id: string) => boolean): string[] {
  const parent = get<Parent>("SELECT * FROM episode_pipelines WHERE id=?", pipelineId);
  if (!parent || parent.status !== "completed" || parent.stage !== "completed" || parent.active_job_id || isExecuting(parent.id)) return [];
  if (!get("SELECT name FROM sqlite_master WHERE type='table' AND name='episode_shot_pipelines'")) return [];
  const state = fromJson<State>(parent.state_json, {}), qc = state.deliveryQc;
  if (state.completionTarget !== "subtitled-final" || !qc?.checkedAt || !Number.isFinite(Date.parse(qc.checkedAt))
    || qc.masterReady !== true || qc.subtitleReady !== true || qc.subtitleStale !== false
    || state.directorRegeneration || state.directorWarnings?.some(item => ["failed", "unresolved", "regenerating"].includes(item.status))
    || !state.assemblyId || !state.masterRenderId || !state.subtitleTrackId) return [];
  const assembly = getAssembly(state.assemblyId), master = getAssemblyRender(state.masterRenderId);
  if (!assemblyFormalDeliveryReady(state.assemblyId)) return [];
  const subtitle = getAssemblySubtitleTrack(state.assemblyId);
  const source = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=? AND episode_id=?", state.assemblyId, parent.episode_id);
  const subtitleFile = get<{ output_path: string | null }>("SELECT output_path FROM assembly_subtitle_tracks WHERE id=?", state.subtitleTrackId);
  if (!source || !assembly?.qc?.ok || master?.assemblyId !== assembly.id || master.status !== "succeeded"
    || !fileReady(master.outputPath) || subtitle?.id !== state.subtitleTrackId || subtitle.status !== "succeeded"
    || subtitle.stale || subtitle.sourceRenderId !== master.id || !subtitle.files.video || !fileReady(subtitleFile?.output_path)) return [];
  const edlHash = createHash("sha256").update(source.edl_json).digest("hex");
  if (master.sourceEdlHash !== edlHash || !assembly.clips.length || assembly.clips.some(clip => !clip.assetExists)) return [];
  const deliveredAt = Date.parse(qc.checkedAt);
  const shots = listShots(parent.episode_id);
  if (!shots.length || assembly.clips.some(clip => getShot(clip.shotId)?.episodeId !== parent.episode_id)
    || shots.some(shot => !assembly.excludedShotIds.includes(shot.id)
      && (!assembly.clips.some(clip => clip.shotId === shot.id) || Date.parse(shot.updatedAt) > deliveredAt))) return [];

  const closed: string[] = [];
  for (const child of all<Child>(`SELECT * FROM episode_shot_pipelines WHERE parent_pipeline_id=? AND run_id=?
    AND status='running' AND stage='generate-videos' AND active_job_id IS NULL`, parent.id, parent.run_id)) {
    if (isExecuting(child.id)) continue;
    const shot = getShot(child.scope_shot_id), video = selectedAssets(child.scope_shot_id, "video");
    const clips = assembly.clips.filter(clip => clip.shotId === child.scope_shot_id);
    if (!shot || shot.episodeId !== parent.episode_id || child.episode_id !== parent.episode_id
      || assembly.excludedShotIds.includes(shot.id) || !video || video.dramaId !== assembly.dramaId || !fileReady(video.path)
      || !clips.length || clips.some(clip => clip.assetId !== video.id)) continue;
    try {
      const videoFile = statSync(video.path);
      if (videoFile.mtimeMs > deliveredAt || (video.bytes > 0 && videoFile.size !== video.bytes)) continue;
    } catch { continue; }
    // A lost pointer is not evidence that the original execution has stopped.
    if (get("SELECT id FROM jobs WHERE target_type='shot' AND target_id=? AND status IN ('queued','running') LIMIT 1", shot.id)) continue;
    if (get("SELECT name FROM sqlite_master WHERE type='table' AND name='durable_text_invocations'")
      && get(`SELECT id FROM durable_text_invocations WHERE status IN ('queued','running') AND json_valid(scope_json)
        AND json_extract(scope_json,'$.targetType')='shot' AND json_extract(scope_json,'$.targetId')=? LIMIT 1`, shot.id)) continue;
    const oldState = fromJson<State>(child.state_json, {}), next = { ...oldState };
    const archived: Record<string, unknown> = { status: child.status, stage: child.stage, error: fromJson(child.error_json ?? "null", null) };
    // Archive obsolete warnings rather than erase their reasons or retry budgets.
    for (const key of ["keyframeBlocks", "propContinuityBlocks"] as const) {
      if (!next[key]?.[shot.id]) continue;
      archived[key] = next[key]![shot.id];
      next[key] = { ...next[key] }; delete next[key]![shot.id];
    }
    if ((next.keyframeHardFailure as { shotId?: string } | undefined)?.shotId === shot.id) {
      archived.keyframeHardFailure = next.keyframeHardFailure; delete next.keyframeHardFailure;
    }
    for (const key of ["dependencyWait", "blockedInputSignature", "activeRecoveryKey"]) {
      if (next[key] !== undefined) { archived[key] = next[key]; delete next[key]; }
    }
    const reconciledAt = nowIso();
    next.completionTarget = "videos";
    next.deliveryCheckpointClosure = { version: 1, runId: parent.run_id, assemblyId: assembly.id, edlHash,
      videoAssetId: video.id, masterRenderId: master.id, subtitleTrackId: subtitle.id,
      deliveryCheckedAt: qc.checkedAt, reconciledAt, archived };
    const saved = run(`UPDATE episode_shot_pipelines SET status='completed',stage='create-assembly',progress=1,
      state_json=?,error_json=NULL,message=?,updated_at=?,finished_at=COALESCE(finished_at,?)
      WHERE id=? AND run_id=? AND status='running' AND stage='generate-videos' AND active_job_id IS NULL
        AND state_json=? AND EXISTS(SELECT 1 FROM episode_pipelines p WHERE p.id=? AND p.run_id=?
          AND p.status='completed' AND p.stage='completed' AND p.state_json=?)`,
      toJson(next), "当前优选视频已用于通过交付终检的成片；已核对子镜收尾状态，不重新生成或改选", reconciledAt,
      parent.finished_at ?? qc.checkedAt, child.id, parent.run_id, child.state_json, parent.id, parent.run_id, parent.state_json);
    if (!Number(saved.changes)) continue;
    closed.push(shot.id);
    recordAutomationEvent({ episodeId: parent.episode_id, runId: parent.run_id, targetId: shot.id, kind: "progress",
      detail: { action: "delivered-checkpoint-closure", stage: "create-assembly", status: "completed",
        videoAssetId: video.id, edlHash, deliveryCheckedAt: qc.checkedAt, contentReviewPerformed: false } });
  }
  if (closed.length) {
    const next = { ...state }, archive: Record<string, unknown> = {};
    for (const key of ["keyframeBlocks", "propContinuityBlocks"] as const) {
      next[key] = { ...state[key] };
      for (const shotId of closed) if (next[key]![shotId]) {
        archive[`${key}:${shotId}`] = next[key]![shotId]; delete next[key]![shotId];
      }
    }
    if ((next.keyframeHardFailure as { shotId?: string } | undefined)?.shotId
      && closed.includes((next.keyframeHardFailure as { shotId: string }).shotId)) {
      archive.keyframeHardFailure = next.keyframeHardFailure; delete next.keyframeHardFailure;
    }
    // The stored flag was derived from merged blockers. Remove only that stale
    // completeness claim; real skipped/excluded/unresolved checkpoints remain partial.
    archive.partialCompletion = state.partialCompletion ?? false;
    next.partialCompletion = Boolean(Object.keys((next.skippedTasks ?? {}) as object).length
      || Object.keys(next.keyframeBlocks ?? {}).length || Object.keys(next.propContinuityBlocks ?? {}).length
      || assembly.excludedShotIds.length || get(`SELECT id FROM episode_shot_pipelines WHERE parent_pipeline_id=? AND run_id=?
        AND status<>'completed' LIMIT 1`, parent.id, parent.run_id));
    const previous = (state.deliveryCheckpointClosures ?? {}) as Record<string, { shotIds?: string[]; archived?: Record<string, unknown> }>;
    next.deliveryCheckpointClosures = { ...previous, [edlHash]: { reconciledAt: nowIso(),
      shotIds: [...new Set([...(previous[edlHash]?.shotIds ?? []), ...closed])],
      archived: { ...previous[edlHash]?.archived, ...archive } } };
    const saved = run("UPDATE episode_pipelines SET state_json=?,updated_at=? WHERE id=? AND run_id=? AND status='completed' AND state_json=?",
      toJson(next), nowIso(), parent.id, parent.run_id, parent.state_json);
    if (Number(saved.changes)) observePipelineExecution({ ...parent, state_json: toJson(next) });
  }
  return closed;
}

let scanAfter = "", nextScanAt = 0;
/** Eight qualified parents per 30-second rotation. No startup/GET migration or full
 * historical model replay; expensive media proof runs only for stale running children. */
export function reconcileDeliveredPipelineBatch(isExecuting: (id: string) => boolean): void {
  if (Date.now() < nextScanAt) return;
  nextScanAt = Date.now() + 30_000;
  const query = `SELECT p.id FROM episode_pipelines p WHERE p.status='completed' AND p.stage='completed' AND p.id>?
    AND EXISTS(SELECT 1 FROM episode_shot_pipelines c WHERE c.parent_pipeline_id=p.id AND c.run_id=p.run_id
      AND c.status='running' AND c.stage='generate-videos' AND c.active_job_id IS NULL) ORDER BY p.id LIMIT 8`;
  let rows = all<{ id: string }>(query, scanAfter);
  if (!rows.length && scanAfter) { scanAfter = ""; rows = all<{ id: string }>(query, scanAfter); }
  for (const row of rows) reconcileDeliveredShotCheckpoints(row.id, isExecuting);
  scanAfter = rows.at(-1)?.id ?? "";
}
