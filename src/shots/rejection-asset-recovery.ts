import { existsSync } from "node:fs";
import { internalApiHeaders } from "../internal-api.ts";
import { all, nowIso } from "../db.ts";
import { checkAssetBriefForGeneration, getAssetItem, listAssetsByItem, listRejections } from "../assets/asset-items.ts";
import { getShot } from "../domain.ts";
import { getJobExecution } from "../engine/runner.ts";
import { currentJobBusinessOwner, jobBusinessOwnerDisposition, withJobBusinessOwner, type JobBusinessOwner } from "../engine/job-business-owner.ts";
import { getProfile } from "../providers/registry.ts";
import { autoReviewAllowsProgress } from "../workflow/auto-review.ts";
import { auditAssetImage, getEpisodePipeline } from "../pipeline/episode-pipeline.ts";
import { isTransientTechnicalFailure, technicalRecoveryDelayMs } from "../pipeline/recovery-policy.ts";
import { imageAttemptLimitForDrama } from "../pipeline/image-attempt-limit.ts";
import {
  createRejectionAuditRetryJob,
  getRejectionRemediationCycle,
  invalidateSupersededReadyRemediation,
  listLegacyRejectionAssetRecoveries,
  listPendingRejectionAssetRecoveries,
  remediationAssetReady,
  rejectionRemediationSuperseded,
  resumeLegacyRejectionAssetRecovery,
  updateRejectionAssetRecovery,
  type PromptRemediationCycle,
  type RejectionAudit,
} from "./rejection-remediation.ts";

class RecoveryError extends Error {
  code: string;
  technical: boolean;
  constructor(code: string, message: string, technical = false) { super(message); this.code = code; this.technical = technical; }
}
const activeCycles = new Map<string, Promise<void>>();
const activeItemIds = new Set<string>();
type Recovery = NonNullable<RejectionAudit["assetRecovery"]>;

function cycleOwner(cycle: PromptRemediationCycle): unknown {
  return cycle.jobId ? getJobExecution(cycle.jobId)?.request.options?.pipelineOwner : undefined;
}

async function apiCall<T>(baseUrl: string, method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 90_000): Promise<T> {
  try {
    const owner = currentJobBusinessOwner();
    if (jobBusinessOwnerDisposition(owner) !== "runnable") throw new RecoveryError("RECOVERY_OWNER_WAIT", "原流水线已暂停、取消或换轮次");
    const response = await fetch(`${baseUrl}${path}`, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { ...internalApiHeaders(), ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(owner ? { "x-kernel-pipeline-id": owner.pipelineId, "x-kernel-pipeline-run": owner.runId,
          ...(owner.shotNodeId ? { "x-kernel-shot-node-id": owner.shotNodeId } : {}) } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json() as T & { ok?: boolean; error?: { code?: string; message?: string; retryable?: boolean } };
    if (!response.ok || result.ok === false) throw new RecoveryError(result.error?.code ?? `HTTP_${response.status}`,
      result.error?.message || `${method} ${path} 失败（${response.status}）`,
      typeof result.error?.retryable === "boolean" ? result.error.retryable
        : isTransientTechnicalFailure(result.error?.code ?? "") || isTransientTechnicalFailure(`HTTP_${response.status}`));
    return result;
  } catch (error) {
    if (error instanceof RecoveryError) throw error;
    throw new RecoveryError(error instanceof Error && /TimeoutError|AbortError/u.test(error.name)
      ? "RECOVERY_HTTP_TIMEOUT" : "RECOVERY_HTTP_UNAVAILABLE", error instanceof Error ? error.message : String(error), true);
  }
}

function stop(cycle: PromptRemediationCycle, reason: string, recovery?: Recovery): void {
  updateRejectionAssetRecovery(cycle.id, {
    status: "audit_failed",
    recovery: { ...(recovery ?? cycle.audit.assetRecovery ?? { wave: 1 }), action: "manual", nextCheckAt: undefined },
    summary: `资产自动补齐停止：${reason}。未放行关键帧生成，请检查资产后重试驳回修复。`,
  });
}

function waitOriginal(cycle: PromptRemediationCycle, recovery: Recovery): void {
  updateRejectionAssetRecovery(cycle.id, { recovery: { ...recovery, action: "wait-original",
    lastCheckedAt: nowIso(), nextCheckAt: new Date(Date.now() + 2000).toISOString() } });
}

function technicalRetry(cycle: PromptRemediationCycle, code: string, message: string, recovery?: Recovery): void {
  const latest = getRejectionRemediationCycle(cycle.id);
  if (!latest || latest.status !== "assets_pending") return;
  const prior = recovery ?? latest.audit.assetRecovery ?? { wave: 1 };
  const attempts = (prior.technicalAttempts ?? 0) + 1;
  const next: Recovery = { ...prior, technicalAttempts: attempts, lastCheckedAt: nowIso(),
    lastError: { code, message, kind: "technical" },
    action: prior.phase === "review" ? "retry-review" : prior.action === "rewrite-design" ? "rewrite-design" : "wait-original",
    nextCheckAt: new Date(Date.now() + technicalRecoveryDelayMs(attempts)).toISOString() };
  updateRejectionAssetRecovery(cycle.id, { recovery: next,
    summary: `资产补齐技术恢复第 ${attempts} 次${attempts >= 3 ? "，已转低频等待服务恢复" : ""}：${message}；候选和原任务保留，稍后只重试当前步骤。` });
}

function requestCycleId(cycle: PromptRemediationCycle, recovery: Recovery): string {
  return recovery.qualityAttempts ? `${cycle.id}:quality:${recovery.qualityAttempts}` : cycle.id;
}

async function applyPendingRejection(baseUrl: string, cycle: PromptRemediationCycle, itemId: string, recovery: Recovery): Promise<void> {
  const pending = recovery.pendingRejection!;
  if (!listRejections("asset-item", itemId).some((entry) => !entry.resolved && entry.assetId === pending.assetId && entry.reason === pending.reason))
    await apiCall(baseUrl, "POST", `/api/asset-items/${itemId}/reject`, pending);
  const next: Recovery = { ...recovery, pendingRejection: undefined, technicalAttempts: 0,
    action: "rewrite-design", nextCheckAt: undefined,
    lastError: { code: "ASSET_IMAGE_QUALITY_FAILED", message: pending.reason, kind: "quality" } };
  const limit = imageAttemptLimitForDrama(getAssetItem(itemId)?.dramaId);
  if ((next.qualityAttempts ?? 0) >= limit)
    stop(cycle, `本轮 ${limit} 张候选仍未通过图片质检：${pending.reason}`, next);
  else updateRejectionAssetRecovery(cycle.id, { recovery: next,
    summary: `图片未通过；已保存驳回理由，自动修正设计后再生成候选（${next.qualityAttempts}/${limit} 张）。` });
}

/**
 * 驳回审计在流水线准备资产阶段之后发现新缺口时，独立推进持久化恢复检查点。
 * 一次 tick 只做一步；服务重启后从 cycle.audit.assetRecovery 继续。
 */
export async function tickRejectionAssetRecoveries(baseUrl: string, options: { wait?: boolean } = {}): Promise<boolean> {
  const available = Math.max(0, 4 - activeCycles.size);
  const pendingItemId = (cycle: PromptRemediationCycle) => cycle.audit.assetCooperation?.mounted
    .find(({ itemId }) => !remediationAssetReady(itemId))?.itemId;
  const candidates = listPendingRejectionAssetRecoveries(100).filter((cycle) => !activeCycles.has(cycle.id)
    && !activeItemIds.has(pendingItemId(cycle) ?? "") && jobBusinessOwnerDisposition(cycleOwner(cycle)) === "runnable");
  // Round-robin across projects before taking another cycle from the same project.
  const projects = new Map<string, PromptRemediationCycle[]>();
  for (const cycle of candidates) {
    const shot = getShot(cycle.shotId);
    const key = shot ? all<{ drama_id: string }>("SELECT drama_id FROM episodes WHERE id=?", shot.episodeId)[0]?.drama_id : cycle.id;
    const queue = projects.get(key ?? cycle.id) ?? [];
    queue.push(cycle); projects.set(key ?? cycle.id, queue);
  }
  const selected: PromptRemediationCycle[] = [];
  const reservedItemIds = new Set<string>();
  while (selected.length < available && [...projects.values()].some((queue) => queue.length)) {
    for (const queue of projects.values()) {
      if (selected.length >= available) break;
      const cycle = queue.shift();
      if (cycle) {
        const itemId = pendingItemId(cycle);
        if (itemId && reservedItemIds.has(itemId)) continue;
        if (itemId) reservedItemIds.add(itemId);
        selected.push(cycle);
      }
    }
  }
  if (selected.length === 0 && activeCycles.size === 0) {
    if (invalidateSupersededReadyRemediation()) return true;
    for (const legacy of listLegacyRejectionAssetRecoveries(20)) {
      if (jobBusinessOwnerDisposition(cycleOwner(legacy)) !== "runnable") continue;
      if (!legacy.jobId || !legacy.audit.assetCooperation?.mounted.every(({ itemId }) => remediationAssetReady(itemId))) continue;
      const execution = getJobExecution(legacy.jobId);
      if (!execution || execution.job.status !== "succeeded") continue;
      const previousAttempt = Number((execution.request.options as { remediationAttempt?: number } | undefined)?.remediationAttempt ?? 0);
      if (!Number.isInteger(previousAttempt) || previousAttempt >= 3) continue;
      if (resumeLegacyRejectionAssetRecovery(legacy.id, previousAttempt + 1)) return true;
    }
    return false;
  }
  const pending: Promise<void>[] = [];
  for (const cycle of selected) {
    const itemId = pendingItemId(cycle);
    if (itemId) activeItemIds.add(itemId);
    // Touch before awaiting: a long-lived child job cannot monopolize the oldest queue position.
    updateRejectionAssetRecovery(cycle.id, { recovery: { ...(cycle.audit.assetRecovery ?? { wave: 1 }), lastCheckedAt: nowIso() } });
    const owner = cycleOwner(cycle);
    const work = (owner ? withJobBusinessOwner(owner as JobBusinessOwner, () => advanceRecovery(baseUrl, cycle))
      : advanceRecovery(baseUrl, cycle)).then(() => {}).catch((error) => {
      if (error instanceof RecoveryError && ["RECOVERY_OWNER_WAIT", "PIPELINE_OWNER_NOT_RUNNING"].includes(error.code)) return;
      if (error instanceof RecoveryError && !error.technical) stop(cycle, error.message,
        { ...(getRejectionRemediationCycle(cycle.id)?.audit.assetRecovery ?? { wave: 1 }),
          lastError: { code: error.code, message: error.message, kind: "input" } });
      else technicalRetry(cycle, error instanceof RecoveryError ? error.code : "RECOVERY_STEP_FAILED",
        error instanceof Error ? error.message : String(error));
    }).finally(() => { activeCycles.delete(cycle.id); if (itemId) activeItemIds.delete(itemId); });
    activeCycles.set(cycle.id, work);
    pending.push(work);
  }
  // Server uses wait:false so a slow review never occupies the entire recovery pump.
  if (options.wait !== false) await Promise.all(pending);
  return selected.length > 0;
}

async function advanceRecovery(baseUrl: string, cycle: PromptRemediationCycle): Promise<boolean> {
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
  let recovery: Recovery = cycle.audit.assetRecovery?.itemId && cycle.audit.assetRecovery.itemId !== item.id
    ? { wave: cycle.audit.assetRecovery.wave, itemId: item.id }
    : { ...(cycle.audit.assetRecovery ?? { wave: 1 }), itemId: item.id, nextCheckAt: undefined };
  if (recovery.pendingRejection) { await applyPendingRejection(baseUrl, cycle, item.id, recovery); return true; }
  // Lowering the setting does not cancel an in-flight job, but cannot queue another image.
  const imageLimit = imageAttemptLimitForDrama(item.dramaId);
  if (!recovery.jobId && (recovery.qualityAttempts ?? 0) >= imageLimit) {
    stop(cycle, `本轮 ${recovery.qualityAttempts} 张候选未通过，已达到本剧 ${imageLimit} 张上限`, recovery);
    return true;
  }
  if (recovery?.itemId === item.id && recovery.jobId) {
    if (recovery.phase === "brief") {
      const result = await apiCall<{
        status: string; job: { id: string }; error?: { code?: string; message: string; retryable?: boolean };
      }>(baseUrl, "POST", `/api/asset-items/${item.id}/design-brief/${recovery.jobId}`);
      if (result.status === "retrying") {
        updateRejectionAssetRecovery(cycle.id, { recovery: { ...recovery, jobId: result.job.id } });
      } else if (result.status === "failed") {
        const code = result.error?.code ?? "ASSET_BRIEF_FAILED", message = result.error?.message ?? "未知错误";
        if (isTransientTechnicalFailure(code, result.error?.retryable)) {
          technicalRetry(cycle, code, message, { ...recovery, jobId: undefined, phase: "brief",
            briefRetryAttempt: (recovery.briefRetryAttempt ?? 0) + 1, action: "rewrite-design" });
        } else stop(cycle, `${item.title} 资产设定失败：${message}`, { ...recovery,
          lastError: { code, message, kind: "input" } });
      } else if (result.status === "cancelled") {
        stop(cycle, `${item.title} 资产设定任务已取消，不自动复活取消的任务`, { ...recovery,
          lastError: { code: "ASSET_BRIEF_CANCELLED", message: "资产设定任务已取消", kind: "input" } });
      } else if (result.status === "succeeded") {
        updateRejectionAssetRecovery(cycle.id, { recovery: { ...recovery, phase: undefined, jobId: undefined, technicalAttempts: 0, action: "generate-candidate" } });
      } else waitOriginal(cycle, recovery);
      return true;
    }
    const execution = getJobExecution(recovery.jobId);
    if (!execution) {
      stop(cycle, `${item.title} 生图任务丢失`);
      return true;
    }
    if (execution.job.status === "queued" || execution.job.status === "running") { waitOriginal(cycle, recovery); return true; }
    if (execution.job.status !== "succeeded") {
      // A timed-out paid image may already exist. Recover its candidate before considering another draw.
      const recovered = listAssetsByItem(item.id).some((asset) => asset.jobId === recovery.jobId && asset.path && existsSync(asset.path));
      if (execution.job.status !== "cancelled" && recovered) {
        recovery = { ...recovery, phase: "review", jobId: undefined, technicalAttempts: 0 };
        updateRejectionAssetRecovery(cycle.id, { recovery });
      } else {
        stop(cycle, `${item.title} 原生图任务 ${recovery.jobId} ${execution.job.status}：${execution.job.error?.message ?? "没有可恢复的落档图片"}；请先核对原产物，系统不会自动重复付费提交`,
          { ...recovery, lastError: { code: execution.job.error?.code ?? "ASSET_IMAGE_UNRESOLVED",
            message: execution.job.error?.message ?? "原任务没有落档图片", kind: "technical" } });
        return true;
      }
    }
    if (recovery.jobId && !listAssetsByItem(item.id).some((asset) => asset.jobId === recovery.jobId && asset.path && existsSync(asset.path))) {
      stop(cycle, `${item.title} 生图任务成功但没有可用落盘文件`);
      return true;
    }
    recovery = { ...recovery, phase: "review", jobId: undefined, technicalAttempts: 0 };
    updateRejectionAssetRecovery(cycle.id, { recovery });
  }

  if (recovery.action === "rewrite-design" || !checkAssetBriefForGeneration(getAssetItem(item.id)!).ok) {
    const result = await apiCall<{ mode: "immediate" | "background"; job?: { id: string } }>(
      baseUrl, "POST", `/api/asset-items/${item.id}/design-brief`,
      { profileId: pipeline.config.textProfileId, recoveryCycleId: requestCycleId(cycle, recovery)
        + (recovery.briefRetryAttempt ? `:brief-retry:${recovery.briefRetryAttempt}` : "") },
      Math.max(90_000, Number(getProfile(pipeline.config.textProfileId)?.config.timeoutMs) || 20 * 60_000) + 30_000,
    );
    if (result.mode === "background" && result.job) {
      updateRejectionAssetRecovery(cycle.id, {
        recovery: { ...recovery, itemId: item.id, phase: "brief", jobId: result.job.id, action: "wait-original" },
      });
    } else if (result.mode === "immediate") updateRejectionAssetRecovery(cycle.id, {
      recovery: { ...recovery, phase: undefined, jobId: undefined, technicalAttempts: 0, action: "generate-candidate" },
    });
    return true;
  }

  const rejected = new Set(listRejections("asset-item", item.id).filter((entry) => !entry.resolved).map((entry) => entry.assetId));
  const withdrawn = new Set(all<{ asset_id: string }>("SELECT asset_id FROM asset_events WHERE item_id=? AND action='unapproved' AND asset_id IS NOT NULL", item.id).map((event) => event.asset_id));
  const candidate = listAssetsByItem(item.id).find((asset) => asset.path && existsSync(asset.path) && !rejected.has(asset.id) && !withdrawn.has(asset.id));
  if (candidate) {
    recovery = { ...recovery, phase: "review", jobId: undefined };
    updateRejectionAssetRecovery(cycle.id, { recovery });
    const review = await auditAssetImage(pipeline.config, getAssetItem(item.id)!, candidate.path);
    // A user may cancel/replace the cycle or approve an asset while the review is in flight.
    if (getRejectionRemediationCycle(cycle.id)?.status !== "assets_pending"
      || rejectionRemediationSuperseded(cycle) || remediationAssetReady(item.id)
      || jobBusinessOwnerDisposition(currentJobBusinessOwner()) !== "runnable") return true;
    if (review.status === "skipped" && !autoReviewAllowsProgress(review, {
      allowPolicySkip: pipeline.config.autoReviewEnabled === false,
      allowCapabilitySkip: pipeline.config.automationMode === "deepseek",
    })) {
      const code = review.errorCode ?? "ASSET_REVIEW_UNAVAILABLE";
      const message = review.skippedReason ?? "资产图片审核暂不可用";
      if (review.retryable === false) stop(cycle, `${item.title} 审核明确不可重试：${message}`, {
        ...recovery, lastError: { code, message, kind: "input" },
      });
      else technicalRetry(cycle, code, message, recovery);
      return true;
    }
    if (review.status === "fail") {
      const rejectedAssetIds = [...new Set([...(recovery.rejectedAssetIds ?? []), candidate.id])];
      const attempts = rejectedAssetIds.length;
      const message = [review.feedback, ...review.issues].filter(Boolean).join("；") || "自动资产图片审核未通过";
      const next: Recovery = { ...recovery, phase: "brief", jobId: undefined, qualityAttempts: attempts,
        technicalAttempts: 0, rejectedAssetIds, action: "rewrite-design",
        pendingRejection: { assetId: candidate.id, reason: message },
        lastError: { code: "ASSET_IMAGE_QUALITY_FAILED", message, kind: "quality" } };
      updateRejectionAssetRecovery(cycle.id, { recovery: next });
      await applyPendingRejection(baseUrl, cycle, item.id, next);
      return true;
    }
    await apiCall(baseUrl, "POST", `/api/asset-items/${item.id}/approve`, { assetId: candidate.id });
    updateRejectionAssetRecovery(cycle.id, { recovery: { wave: recovery?.wave ?? 1 } });
    return true;
  }

  const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/asset-items/${item.id}/generate`, {
    profileId: pipeline.config.imageProfileId,
    recoveryCycleId: requestCycleId(cycle, recovery),
    autoApprove: false,
  });
  updateRejectionAssetRecovery(cycle.id, {
    recovery: { ...recovery, itemId: item.id, phase: "image", jobId: queued.job.id, technicalAttempts: 0, action: "wait-original" },
  });
  return true;
}
