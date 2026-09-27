import { existsSync } from "node:fs";
import { checkAssetBriefForGeneration, getAssetItem, listAssetsByItem, listRejections } from "../assets/asset-items.ts";
import { getShot } from "../domain.ts";
import { getJobExecution } from "../engine/runner.ts";
import { auditAssetImage, getEpisodePipeline } from "../pipeline/episode-pipeline.ts";
import {
  createRejectionAuditRetryJob,
  invalidateSupersededReadyRemediation,
  listLegacyRejectionAssetRecoveries,
  listPendingRejectionAssetRecoveries,
  remediationAssetReady,
  rejectionRemediationSuperseded,
  resumeLegacyRejectionAssetRecovery,
  updateRejectionAssetRecovery,
  type PromptRemediationCycle,
} from "./rejection-remediation.ts";

async function apiCall<T>(baseUrl: string, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json() as T & { ok?: boolean; error?: { message?: string } };
  if (!response.ok || result.ok === false) throw new Error(result.error?.message || `${method} ${path} 失败（${response.status}）`);
  return result;
}

function stop(cycle: PromptRemediationCycle, reason: string): void {
  updateRejectionAssetRecovery(cycle.id, {
    status: "audit_failed",
    summary: `资产自动补齐停止：${reason}。未放行关键帧生成，请检查资产后重试驳回修复。`,
  });
}

/**
 * 驳回审计在流水线准备资产阶段之后发现新缺口时，独立推进持久化恢复检查点。
 * 一次 tick 只做一步；服务重启后从 cycle.audit.assetRecovery 继续。
 */
export async function tickRejectionAssetRecoveries(baseUrl: string): Promise<boolean> {
  const cycle = listPendingRejectionAssetRecoveries(1)[0];
  if (!cycle) {
    if (invalidateSupersededReadyRemediation()) return true;
    for (const legacy of listLegacyRejectionAssetRecoveries(20)) {
      if (!legacy.jobId || !legacy.audit.assetCooperation?.mounted.every(({ itemId }) => remediationAssetReady(itemId))) continue;
      const execution = getJobExecution(legacy.jobId);
      if (!execution || execution.job.status !== "succeeded") continue;
      const previousAttempt = Number((execution.request.options as { remediationAttempt?: number } | undefined)?.remediationAttempt ?? 0);
      if (!Number.isInteger(previousAttempt) || previousAttempt >= 3) continue;
      if (resumeLegacyRejectionAssetRecovery(legacy.id, previousAttempt + 1)) return true;
    }
    return false;
  }
  if (rejectionRemediationSuperseded(cycle)) {
    stop(cycle, "本镜已有更新的优选关键帧或视频，旧修复周期不再适用");
    return true;
  }
  const shot = getShot(cycle.shotId);
  const pipeline = shot ? getEpisodePipeline(shot.episodeId) : null;
  if (!shot || !pipeline) {
    stop(cycle, "分镜或流水线不存在");
    return true;
  }
  const mounted = cycle.audit.assetCooperation?.mounted ?? [];
  const skipped = cycle.audit.assetCooperation?.skipped ?? [];
  if (skipped.length > 0) {
    stop(cycle, `仍有未能挂载的资产：${skipped.map((item) => `${item.name}（${item.reason}）`).join("；")}`);
    return true;
  }
  const pending = mounted.find(({ itemId }) => !remediationAssetReady(itemId));
  if (!pending) {
    const execution = cycle.jobId ? getJobExecution(cycle.jobId) : undefined;
    if (!execution) {
      stop(cycle, "找不到上一版提示词任务");
      return true;
    }
    const wave = cycle.audit.assetRecovery?.wave ?? 1;
    if (wave > 3) {
      stop(cycle, "连续三轮资产缺口仍未收敛");
      return true;
    }
    const retry = createRejectionAuditRetryJob({
      cycleId: cycle.id,
      basePrompt: execution.request.prompt,
      attempt: wave,
      missing: cycle.audit.missing ?? [],
      assetCooperation: cycle.audit.assetCooperation,
    });
    if (!retry.ok) stop(cycle, retry.error.message);
    return true;
  }

  const item = getAssetItem(pending.itemId);
  if (!item) {
    stop(cycle, `缺口资产 ${pending.itemId} 不存在`);
    return true;
  }
  const recovery = cycle.audit.assetRecovery;
  if (recovery?.itemId === item.id && recovery.jobId) {
    if (recovery.phase === "brief") {
      const result = await apiCall<{
        status: string; job: { id: string }; error?: { message: string };
      }>(baseUrl, "GET", `/api/asset-items/${item.id}/design-brief/${recovery.jobId}`);
      if (result.status === "retrying") {
        updateRejectionAssetRecovery(cycle.id, { recovery: { ...recovery, jobId: result.job.id } });
      } else if (result.status === "failed") {
        stop(cycle, `${item.title} 资产设定失败：${result.error?.message ?? "未知错误"}`);
      } else if (result.status === "succeeded") {
        updateRejectionAssetRecovery(cycle.id, { recovery: { wave: recovery.wave } });
      }
      return true;
    }
    const execution = getJobExecution(recovery.jobId);
    if (!execution) {
      stop(cycle, `${item.title} 生图任务丢失`);
      return true;
    }
    if (execution.job.status === "queued" || execution.job.status === "running") return true;
    if (execution.job.status !== "succeeded") {
      stop(cycle, `${item.title} 生图失败：${execution.job.error?.message ?? execution.job.status}`);
      return true;
    }
    if (!listAssetsByItem(item.id).some((asset) => asset.jobId === recovery.jobId && asset.path && existsSync(asset.path))) {
      stop(cycle, `${item.title} 生图任务成功但没有可用落盘文件`);
      return true;
    }
    updateRejectionAssetRecovery(cycle.id, { recovery: { wave: recovery.wave } });
  }

  if (!checkAssetBriefForGeneration(getAssetItem(item.id)!).ok) {
    const result = await apiCall<{ mode: "immediate" | "background"; job?: { id: string } }>(
      baseUrl, "POST", `/api/asset-items/${item.id}/design-brief`,
      { profileId: pipeline.config.textProfileId, recoveryCycleId: cycle.id },
    );
    if (result.mode === "background" && result.job) {
      updateRejectionAssetRecovery(cycle.id, {
        recovery: { itemId: item.id, phase: "brief", jobId: result.job.id, wave: recovery?.wave ?? 1 },
      });
    }
    return true;
  }

  const rejected = new Set(listRejections("asset-item", item.id).filter((entry) => !entry.resolved).map((entry) => entry.assetId));
  const candidate = listAssetsByItem(item.id).find((asset) => asset.path && existsSync(asset.path) && !rejected.has(asset.id));
  if (candidate) {
    const review = await auditAssetImage(pipeline.config, getAssetItem(item.id)!, candidate.path);
    if (review.status === "fail") {
      await apiCall(baseUrl, "POST", `/api/asset-items/${item.id}/reject`, {
        assetId: candidate.id,
        reason: [review.feedback, ...review.issues].filter(Boolean).join("；") || "自动资产图片审核未通过",
      });
      stop(cycle, `${item.title} 图片质检未通过：${review.feedback || review.issues.join("；")}`);
      return true;
    }
    await apiCall(baseUrl, "POST", `/api/asset-items/${item.id}/approve`, { assetId: candidate.id });
    updateRejectionAssetRecovery(cycle.id, { recovery: { wave: recovery?.wave ?? 1 } });
    return true;
  }

  const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/asset-items/${item.id}/generate`, {
    profileId: pipeline.config.imageProfileId,
    recoveryCycleId: cycle.id,
    autoApprove: false,
  });
  updateRejectionAssetRecovery(cycle.id, {
    recovery: { itemId: item.id, phase: "image", jobId: queued.job.id, wave: recovery?.wave ?? 1 },
  });
  return true;
}
