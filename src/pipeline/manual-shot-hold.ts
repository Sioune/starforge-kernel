import { fromJson, get, nowIso, run, toJson } from "../db.ts";
import { shotResumeScopeAllows } from "../engine/shot-resume-scope.ts";

export type ManualShotHold = { kind: "image" | "video"; assetId: string; heldAt: string; reason: string };

/** Withdrawing a selected result is a hold on this checkpoint, not permission
 * to regenerate it or to stop unrelated shots. Legacy/explicit episode pauses
 * retain their existing semantics. Resolution is checked by the normal scheduler. */
export function holdAutomaticShot(episodeId: string, shotId: string, hold: Omit<ManualShotHold, "heldAt">): boolean {
  const parent = get<{ id: string; run_id: string; status: string; stage: string; config_json: string; state_json: string }>(
    "SELECT * FROM episode_pipelines WHERE episode_id=?", episodeId);
  if (!parent || !["running", "attention"].includes(parent.status)) return false;
  const config = fromJson<{ executionMode?: string; runScope?: string }>(parent.config_json, {});
  const state = fromJson<{ shotSchedulerVersion?: number; shotResumeFence?: unknown }>(parent.state_json, {});
  if (config.executionMode !== "end-to-end" || config.runScope !== "production" || state.shotSchedulerVersion !== 1) return false;
  if (!["prepare-assets", "write-keyframe-prompts", "generate-keyframes", "write-video-prompts", "generate-videos"].includes(parent.stage)) return false;
  const child = get<{ id: string; status: string; stage: string; state_json: string }>(
    "SELECT * FROM episode_shot_pipelines WHERE parent_pipeline_id=? AND run_id=? AND scope_shot_id=?", parent.id, parent.run_id, shotId);
  if (!child || !["running", "attention", "completed"].includes(child.status)
    || !shotResumeScopeAllows(state, parent.run_id, child.id)) return false;
  const at = nowIso();
  run(`UPDATE episode_shot_pipelines SET status='paused',state_json=?,message=?,updated_at=?,finished_at=NULL
    WHERE id=? AND status=?`, toJson({ ...fromJson(child.state_json, {}), manualShotHold: { ...hold, heldAt: at } }),
    `${hold.reason}；仅本镜等待重新优选，合格成果保存后自动接续，未追加生成预算`, at, child.id, child.status);
  return true;
}
