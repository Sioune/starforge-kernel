import { resolve } from "node:path";
import { fromJson, get } from "../db.ts";
import { jobBusinessOwnerDisposition } from "./job-business-owner.ts";
// Keep the low-level browser adapter free of the QA -> provider registry
// dependency cycle. The API installs the existing QA rules before admission;
// when a QA row exists but no evaluator is installed, fail closed.
let keyframeAccepted: ((assetId: string) => boolean) | undefined;
export function installJimengKeyframeEligibility(evaluate: (assetId: string) => boolean): void { keyframeAccepted = evaluate; }

/** Whole-episode 2.6 regeneration intentionally uses just the selected
 * keyframe board; its QC bypass must also apply at the final browser-input
 * fence, otherwise queued jobs sit in awaiting_browser forever. */
function activeWholeEpisodeVideoRegeneration(shotId: string): boolean {
  const row = get<{ status: string; state_json: string }>(
    "SELECT p.status,p.state_json FROM episode_pipelines p JOIN shots s ON s.episode_id=p.episode_id WHERE s.id=?", shotId);
  if (!row || !["running", "attention"].includes(row.status)) return false;
  const state = fromJson<{ videoRegeneration?: { shotIds?: string[] } }>(row.state_json, {});
  return Boolean(state.videoRegeneration?.shotIds?.includes(shotId));
}

/** The frozen browser package is not authority to spend after its source or
 * business checkpoint changes. Collection of an existing paid receipt remains
 * independent; this fence applies only BEFORE the first submission intent. */
export function jimengPreparationIssue(id: string, phase: "execute" | "repair" = "execute"): string | null {
  const job = get<{ capability: string; target_type: string; target_id: string; status: string; input_json: string }>(
    "SELECT capability,target_type,target_id,status,input_json FROM jobs WHERE id=?", id);
  // Standalone/manual browser packages without an engine Job keep their own
  // controls. Never implicitly bind them to a currently running episode.
  if (!job) return null;
  if (job.status !== "running") return "JIMENG_JOB_NOT_RUNNING: 原任务已停止，不能继续准备或提交";
  if (job.capability !== "video" || job.target_type !== "shot") return null;
  const newest = get<{ id: string }>(`SELECT id FROM jobs WHERE target_type='shot' AND target_id=? AND capability='video'
    ORDER BY created_at DESC,rowid DESC LIMIT 1`, job.target_id);
  if (newest?.id !== id) return "JIMENG_INPUT_SUPERSEDED: 本镜已有较新视频请求，旧请求保留但不再付费提交";
  const request = fromJson<{ referenceImages?: { role?: string; path: string }[]; options?: { pipelineOwner?: unknown } }>(job.input_json, {});
  const owner = request.options?.pipelineOwner;
  if (owner !== undefined && owner !== null) {
    if (typeof owner !== "object") return "JIMENG_OWNER_CHANGED: 原流程归属无效";
    const { pipelineId, runId, shotNodeId } = owner as { pipelineId?: string; runId?: string; shotNodeId?: string };
    const parent = get<{ status: string; run_id: string }>("SELECT status,run_id FROM episode_pipelines WHERE id=?", pipelineId ?? "");
    if (!parent || parent.run_id !== runId || !["running", ...(phase === "repair" ? ["attention"] : [])].includes(parent.status))
      return "JIMENG_OWNER_CHANGED: 原自动化已暂停、结束或切换运行批次";
    if (shotNodeId) {
      const child = get<{ status: string; stage: string; active_job_id: string | null; scope_shot_id: string }>(
        "SELECT status,stage,active_job_id,scope_shot_id FROM episode_shot_pipelines WHERE id=? AND parent_pipeline_id=? AND run_id=?",
        shotNodeId, pipelineId!, runId!);
      if (!child || child.scope_shot_id !== job.target_id || child.stage !== "generate-videos" || child.active_job_id !== id
        || !["running", ...(phase === "repair" ? ["attention"] : [])].includes(child.status))
        return "JIMENG_CHECKPOINT_CHANGED: 本镜当前检查点不再由这个视频请求持有";
    }
    if (phase === "execute" && jobBusinessOwnerDisposition(owner, { type: job.target_type, id: job.target_id }) !== "runnable")
      return "JIMENG_OWNER_CHANGED: 原自动化当前不允许提交";
  }
  // Use exactly the existing QA/manual-review rules, including stale continuity
  // signatures. A failed sibling candidate does not invalidate a passed selection.
  const selected = get<{ id: string; path: string }>("SELECT id,path FROM assets WHERE shot_id=? AND kind='image' AND selected=1", job.target_id);
  const frozen = request.referenceImages?.find(ref => ref.role === "keyframe") ?? request.referenceImages?.[0];
  if (frozen && selected && resolve(frozen.path).toLowerCase() !== resolve(selected.path).toLowerCase())
    return "JIMENG_INPUT_CHANGED: 当前优选关键帧已变化，旧参考请求不再提交";
  if (frozen && !selected && get("SELECT id FROM shots WHERE id=?", job.target_id))
    return "JIMENG_INPUT_CHANGED: 本镜已无优选关键帧，需恢复合格参考后继续";
  const qc = selected ? get<{ status: string }>("SELECT status FROM keyframe_image_qc WHERE asset_id=?", selected.id) : null;
  if (qc && !activeWholeEpisodeVideoRegeneration(job.target_id) && (!keyframeAccepted || !keyframeAccepted(selected!.id))) {
    // An in-flight audit is a dependency wait, not a failed preparation. Keep
    // the original request queued so normal completion can admit it next round.
    if (['pending','running'].includes(qc.status))
      return "JIMENG_KEYFRAME_WAITING: 当前优选关键帧正在质检，完成后按原请求接续";
    return "JIMENG_KEYFRAME_NOT_READY: 当前优选关键帧质检未通过或已失效，不能付费提交";
  }
  return null;
}
