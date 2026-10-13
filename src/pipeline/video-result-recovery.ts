import { statSync } from "node:fs";
import { all, fromJson, get, nowIso, run, toJson } from "../db.ts";
import { getAsset, getEpisode, type Shot } from "../domain.ts";
import { listRejections } from "../assets/asset-items.ts";
import { cancelQueuedJob, cancelReservedJimengJob, getJob, type JobRecord } from "../engine/runner.ts";
import { getProfile } from "../providers/registry.ts";
import { jimengPlatformFailure } from "../../tools/jimeng/scripts/platform-failure.mjs";
import { cancelQueuedJimengBrowserTask, getJimengBrowserTask, isJimengTaskQueuePending, updateJimengBrowserTask } from "../providers/adapters/jimeng-browser.ts";

export type VideoRecoveryCheckpoint = {
  jobId: string;
  firstSeenAt: string;
  attempts: number;
  nextRetryAt?: string;
};
type RecoveryResult =
  | { status: "ready"; assetId: string }
  | { status: "waiting"; message: string; checkpoint: VideoRecoveryCheckpoint }
  | { status: "blocked"; message: string; code?: string; retryable?: boolean };

/** File presence/ownership only, not creative or AI quality review. */
export function videoCandidateIssue(shot: Shot, assetId: string, jobId?: string): string | undefined {
  const asset = getAsset(assetId);
  if (!asset || asset.kind !== "video" || asset.shotId !== shot.id
    || asset.dramaId !== getEpisode(shot.episodeId)?.dramaId || (jobId && asset.jobId !== jobId))
    return "原任务的视频产物不存在或归属不匹配";
  if (listRejections("shot", shot.id).some((item) => !item.resolved && item.assetId === assetId))
    return "原任务的视频已被人工驳回，不能覆盖人工决定";
  try {
    if (!statSync(asset.path).isFile() || statSync(asset.path).size < 1024) return "原任务视频文件未完整落档";
  } catch { return "原任务视频文件尚未落档或已丢失"; }
  return undefined;
}

/** Reconnect even after losing active_job_id. Never choose arbitrary uploaded candidates. */
export function existingVideoJob(shotId: string, supersededCompletedJobId?: string): string | undefined {
  const latest = get<JobRecord>(
    `SELECT * FROM jobs WHERE target_type='shot' AND target_id=? AND capability='video'
      AND NOT (status='cancelled' AND COALESCE(json_extract(error_json,'$.code'),'')='PIPELINE_CONFIG_SUPERSEDED')
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    shotId,
  );
  if (!latest) return undefined;
  if (latest.id === supersededCompletedJobId && latest.status === "succeeded") return undefined;
  // A user's cancellation must not resurrect an earlier candidate/submission.
  if (latest.status === "cancelled") return latest.id;
  if (["queued", "running", "succeeded"].includes(latest.status)
    || getJimengBrowserTask(latest.id)?.submittedAt || getJimengBrowserTask(latest.id)?.submissionAttempt) return latest.id;
  return undefined;
}

/** Retire only local/unclaimed jobs. Paid submissions, uploaded references and takeover leases remain frozen. */
export function supersedeQueuedVideoJobs(episodeId: string, profileId: string, model: string): string[] {
  const superseded: string[] = [];
  const browser = getProfile(profileId)?.adapter === "jimeng-browser";
  const jobs = all<JobRecord>(`SELECT j.* FROM jobs j JOIN shots s ON s.id=j.target_id
    WHERE j.target_type='shot' AND s.episode_id=? AND j.capability='video' AND j.status IN ('queued','running')`, episodeId);
  for (const job of jobs) {
    const task = getJimengBrowserTask(job.id);
    const snapshot = fromJson<{ adapter?: string; config?: { model?: string } }>(job.profile_snapshot_json, {});
    if (task) {
      if (snapshot.adapter !== "jimeng-browser" || task.submissionAttempt || task.submittedAt || task.automation.uploadedReferenceCount > 0
        || !isJimengTaskQueuePending(task) || (job.remote_task_id && job.remote_task_id !== task.id)) continue;
    } else if (job.status !== "queued" || job.remote_task_id) continue;
    const input = fromJson<{ options?: { browserModel?: string } }>(job.input_json, {});
    if (job.profile_id === profileId && (!browser || (task?.browserModel ?? input.options?.browserModel ?? snapshot.config?.model) === model)) continue;
    const reason = `续跑通道已切换为 ${profileId} / ${model}；旧任务尚未接管，已安全撤销，不代表人工取消`;
    if (task && !cancelQueuedJimengBrowserTask(job.id, reason).ok) continue;
    const cancelled = job.status === "queued" ? cancelQueuedJob(job.id) : cancelReservedJimengJob(job.id);
    if (!cancelled.ok) continue;
    run("UPDATE jobs SET error_json=? WHERE id=? AND status='cancelled'", toJson({
      code: "PIPELINE_CONFIG_SUPERSEDED",
      message: reason,
    }), job.id);
    superseded.push(job.id);
  }
  return superseded;
}

/** Only restore polling/collection of the ORIGINAL paid submission; never call submit/createJob. */
export function reconcileVideoResult(
  shot: Shot, jobId: string, previous?: VideoRecoveryCheckpoint,
): RecoveryResult {
  const job = getJob(jobId);
  if (!job || job.capability !== "video" || job.targetType !== "shot" || job.targetId !== shot.id)
    return { status: "blocked", message: "原任务不存在或分镜归属不匹配" };
  if (job.status === "cancelled") return { status: "blocked", message: "原视频任务已被取消，请人工决定是否重新制作" };
  const task = getJimengBrowserTask(jobId);
  const platformFailure = jimengPlatformFailure(task);
  if (platformFailure) return { status: "blocked", ...platformFailure };
  if (task?.state === "awaiting_manual") return { status: "blocked", code: "JIMENG_PREPARATION_ATTENTION", retryable: false,
    message: task.error || "原即梦任务等待人工处理；请在任务详情核对原错误和恢复操作，不新建收费任务" };
  if (task && ["paused", "cancelled"].includes(task.state))
    return { status: "blocked", message: "原即梦任务已暂停、取消或要求人工处理，不自动覆盖该决定" };
  const assetId = (job.output as { assetId?: string } | null)?.assetId;
  const asset = assetId ? getAsset(assetId) : undefined;
  if (asset && (asset.kind !== "video" || asset.shotId !== shot.id || asset.jobId !== jobId
    || asset.dramaId !== getEpisode(shot.episodeId)?.dramaId))
    return { status: "blocked", message: "已登记的视频归属不匹配，不能自动重挂或优选" };
  if (job.status === "succeeded" && assetId && !videoCandidateIssue(shot, assetId, jobId))
    return { status: "ready", assetId };
  if (assetId && listRejections("shot", shot.id).some((item) => !item.resolved && item.assetId === assetId))
    return { status: "blocked", message: "原视频已被人工驳回，不能自动优选" };
  const checkpoint = previous?.jobId === jobId ? { ...previous }
    : { jobId, firstSeenAt: nowIso(), attempts: 0 };
  if (!task?.submittedAt && !task?.submissionAttempt) {
    if (["queued", "running"].includes(job.status))
      return { status: "waiting", checkpoint, message: "原视频任务仍在执行，继续等待原结果" };
    return { status: "blocked", message: assetId ? videoCandidateIssue(shot, assetId, jobId)! : "生成任务缺少可回收的原视频产物" };
  }
  if (task.jobId !== jobId || job.adapter !== "jimeng-browser")
    return { status: "blocked", message: "原即梦任务与供应商快照不匹配，不能安全自动回收" };
  const record = get<JobRecord>("SELECT * FROM jobs WHERE id=?", jobId)!;
  if (record.remote_task_id && record.remote_task_id !== task.id)
    return { status: "blocked", message: "原任务远端编号不一致，停止自动回收以避免串单" };
  // Leave normal platform generation alone; it is not a local failure or a reason to pay again.
  if (job.status === "running" && !["failed", "completed"].includes(task.state)) {
    if (Date.now() - Date.parse(checkpoint.firstSeenAt) > 24 * 60 * 60_000)
      return { status: "blocked", message: "原即梦任务连续等待超过 24 小时仍无可回收视频，请核对平台；不会重新提交" };
    return { status: "waiting", checkpoint, message: "即梦已提交，正在等待或回收原结果；不会重复付费提交" };
  }
  if (job.status === "running" && task.state === "completed")
    return { status: "waiting", checkpoint, message: "原文件已回收，后台正在登记原任务产物" };
  if (checkpoint.nextRetryAt && Date.now() < Date.parse(checkpoint.nextRetryAt))
    return { status: "waiting", checkpoint, message: "原任务回收暂时失败，稍后自动重试只读回收" };
  if (checkpoint.attempts >= 3)
    return { status: "blocked", message: "原任务自动回收连续失败 3 次，请核对登录、结果卡或原文件；不会重新付费提交" };
  if (["failed", "completed"].includes(task.state) && task.state !== "completed" && !task.remoteUrl)
    return { status: "blocked", message: "原任务未保存可定位的网页结果，无法安全自动回收" };
  // A late callback may complete a locally failed job. Running+remote_task_id executes poll ONLY.
  if (task.state === "failed") updateJimengBrowserTask(jobId, {
    state: "awaiting_collection", error: "流水线自动恢复原任务的只读回收；禁止再次提交生成",
  });
  run("UPDATE jobs SET status='running',remote_task_id=?,started_at=COALESCE(started_at,?),finished_at=NULL,error_json=NULL WHERE id=? AND status IN ('failed','queued','succeeded')",
    task.id, nowIso(), jobId);
  checkpoint.attempts++;
  checkpoint.nextRetryAt = new Date(Date.now() + checkpoint.attempts * 60_000).toISOString();
  return { status: "waiting", checkpoint, message: "已接回原即梦任务，只轮询、回收原文件，完成后自动优选" };
}
