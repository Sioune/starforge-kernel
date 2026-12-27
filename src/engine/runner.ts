import { ASSET_DIR, ROOT, all, db, databaseVersion, fromJson, get, newId, nowIso, projectAssetDir, run, toJson } from "../db.ts";
import { measureSyncWork } from "../performance/metrics.ts";
import { cancelJimengBrowserTask, getJimengBrowserTask, repairJimengUploadPreparation, repairJimengSubmissionPreparation, suspendObsoleteJimengPreparation } from "../providers/adapters/jimeng-browser.ts";
import { isJimengVideoAdapter } from "../providers/adapters/dreamina-canvas-cli.ts";
import { isJimengPollingDormant } from "../shared/jimeng-recovery.ts";
import { jimengPlatformFailure } from "../../tools/jimeng/scripts/platform-failure.mjs";
import { getAdapter } from "../providers/adapters/index.ts";
import { getProfile, resolveProfile, resolveSecretValue } from "../providers/registry.ts";
import { publishReferenceImage } from "../reference-host.ts";
import { automationModeForDramaId, profileAllowedForMode } from "../workflow/automation-mode.ts";
import type {
  AdapterContext,
  AdapterError,
  Capability,
  ProviderProfile,
  SyncOutput,
  TransferRequirement,
  WorkerRequest,
} from "../providers/types.ts";
import type { CodexTextAttempt } from "../providers/codex-text-execution.ts";
import { mimeForPath, sha256Hex } from "../providers/adapters/shared.ts";
import { getAsset, getDrama, getEpisode, getShot } from "../domain.ts";
import { buildShotMediaPath } from "../assets/shot-media-naming.ts";
import { approveAssetDesignBrief, approveAssetItem, assetBriefFeedbackIssue, checkAssetBriefForGeneration,
  checkDependenciesForGeneration, composeAssetDesignFeedback, composeGenerationPrompt, getAssetItem } from "../assets/asset-items.ts";
import { continuousRepairEnabled } from "../shared/continuous-repair.ts";
import { parseAssetBriefOutput } from "../assets/brief-writer.ts";
import { applyShotPromptResult } from "../shots/prompt-writer.ts";
import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { packReferenceBundle, validateReferencePackingPlan, type ReferencePackingPreview } from "../shots/reference-packer.ts";
import { pasteRefinePanel, composeKeyframeHandoff } from "../shots/keyframe-refine.ts";
import { prepareFirstFrameRequest, validateFirstFrameSnapshot, type FirstFrameSnapshot } from "../shots/keyframe-first-frame.ts";
import { PYTHON_EXECUTABLE } from "../system-tools.ts";
import { jobListQuery, JOB_LIST_PROJECTION, normalizeListRow } from "./job-list.ts";
import { tryAcquireProviderLease, releaseProviderLease, renewProviderLease, withProviderLeaseContext,
  recoverDeadProviderLeases, listProviderLeases, listProviderLeaseRequests, cancelProviderLeaseRequest, providerAccountKey, type ProviderLease } from "./provider-account-lease.ts";
import { FairScheduler } from "./fair-scheduler.ts";
import { recoverCodexImageOutput, inspectOriginalCodexImageState, codexImageUnsubmittedRetry, codexImageRateLimitRetry,
  storedCodexImageRateLimitDiagnostic, type CodexThreadProbe } from "./codex-image-receipt.ts";
import { captureObservedProcess } from "../runtime/process-watchdog.ts";
import { withMediaWork } from "../runtime/media-work.ts";
import { currentJobBusinessOwner, jobBusinessOwnerDisposition } from "./job-business-owner.ts";
import { manualKeyframeRequestSignature, noteManualKeyframeQcReceiptInserted, type ManualKeyframeContinuationContext, type ManualKeyframeQcContext } from "../pipeline/manual-keyframe-request.ts";

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
type CodexImageRecoveryBlock = { code: "SOURCE_UNPROVEN"; automaticRetryAllowed: false;
  upstreamCode?: "HTTP_429"; storedCode?: "CODEX_IMAGE_RETRY_SOURCE_CHANGED" };
export const LEGACY_UNPROVEN_CODEX_ASSET_MESSAGE = "该类资产请求没有完整的输入版本围栏，请按当前设定手动重新生成；未重新提交生图。";
type JobFailure = AdapterError & { recovery?: CodexImageRecoveryBlock; rateLimit?: CodexImageRateLimitState };

/**
 * 任务按用途进入独立的执行通道。每条 Codex 通道都会由适配器创建自己的 Thread，
 * 通道分别唤醒，但同一供应商账号共享并发名额与按剧公平调度。
 */
export type WorkerLane =
  | "codex-keyframe-image"
  | "codex-asset-image"
  | "codex-asset-brief"
  | "codex-keyframe-prompt"
  | "codex-video-prompt"
  | "codex-prompt-writing"
  | "codex-episode-resplit"
  | "codex-asset-mount"
  | "codex-analysis"
  | "antigravity-text"
  | "antigravity-image"
  | "gemini-app-image"
  | "browser-automation"
  | "external-text"
  | "external-image"
  | "external-video"
  | "external-voice"
  | "external";

export const WORKER_LANES: WorkerLane[] = [
  "codex-keyframe-image",
  "codex-asset-image",
  "codex-asset-brief",
  "codex-keyframe-prompt",
  "codex-video-prompt",
  "codex-prompt-writing",
  "codex-episode-resplit",
  "codex-asset-mount",
  "codex-analysis",
  "antigravity-text",
  "antigravity-image",
  "gemini-app-image",
  "browser-automation",
  "external-text",
  "external-image",
  "external-video",
  "external-voice",
  "external",
];

export const WORKER_LANE_LABELS: Record<WorkerLane, string> = {
  "codex-keyframe-image": "关键帧生图智能体",
  "codex-asset-image": "资产候选生图智能体",
  "codex-asset-brief": "资产设定智能体",
  "codex-keyframe-prompt": "关键帧提示词智能体",
  "codex-video-prompt": "视频提示词智能体",
  "codex-prompt-writing": "提示词写作智能体",
  "codex-episode-resplit": "剧集拆镜智能体",
  "codex-asset-mount": "资产挂载智能体",
  "codex-analysis": "通用分析智能体",
  "antigravity-text": "Gemini 纯血 · 文本智能体",
  "antigravity-image": "Gemini 纯血 · 生图智能体",
  "gemini-app-image": "Gemini 纯血 · Gemini App 生图队列",
  "browser-automation": "网页自动化队列",
  "external-text": "外部文本 API 队列",
  "external-image": "外部生图 API 队列",
  "external-video": "外部生视频 API 队列",
  "external-voice": "外部语音 API 队列",
  external: "外部通用 API 队列",
};

export type JobRecord = {
  id: string;
  drama_id: string | null;
  capability: Capability;
  profile_id: string;
  profile_snapshot_json: string;
  target_type: string;
  target_id: string;
  input_json: string;
  status: JobStatus;
  attempt: number;
  remote_task_id: string | null;
  progress: number | null;
  output_json: string | null;
  error_json: string | null;
  cost_micros: number;
  priority: number;
  prioritized_at: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

export type PublicJob = {
  id: string;
  dramaId: string | null;
  dramaTitle: string | null;
  capability: Capability;
  profileId: string;
  profileLabel: string;
  adapter: string;
  workerLane: WorkerLane;
  workerLaneLabel: string;
  targetType: string;
  targetId: string;
  /** 便于全局任务通知直接显示“剧集 / 分镜”，不要求前端再逐条查询。 */
  targetLabel: string | null;
  /** 浏览器可据此恢复需要人工确认的业务结果，不暴露原始提示词。 */
  reviewKind: "keyframe-prompt" | "video-prompt" | "asset-brief" | "episode-resplit" | "asset-mount" | null;
  /** 自动修正任务所属的首轮任务；任务中心据此只展示一个业务任务。 */
  retryOfJobId: string | null;
  status: JobStatus;
  attempt: number;
  progress: number | null;
  output: SyncOutput | null;
  error: { code: string; message: string; retryable?: boolean; recovery?: CodexImageRecoveryBlock; raw?: { codexServiceTier?: "default"; codexTextExecution: {
    version: 1; attemptCount: number; attempts: CodexTextAttempt[];
  } }; rateLimit?: {
    receiptAttempt: number; attempts: number; maxAttempts: number; model: string; nextCheckAt: string;
  } } | null;
  costMicros: number;
  pinned: boolean;
  prioritizedAt: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export function classifyWorkerLane(
  profile: Pick<ProviderProfile, "adapter" | "capability"> | null,
  request: Pick<WorkerRequest, "options">,
): WorkerLane {
  const options = request.options as {
    taskRole?: unknown;
    taskKind?: unknown;
    assetBriefTask?: unknown;
    promptTarget?: unknown;
    resplit?: unknown;
    mountingAttempt?: unknown;
  } | undefined;
  if (profile?.adapter === "codex-image-agent") {
    return options?.taskRole === "asset-candidate-image" || options?.taskKind === "asset-candidate"
      ? "codex-asset-image"
      : "codex-keyframe-image";
  }
  if (profile?.adapter === "antigravity-agent") return "antigravity-text";
  if (profile?.adapter === "antigravity-image-agent") return "antigravity-image";
  if (profile?.adapter === "gemini-app-image-agent") return "gemini-app-image";
  if (isJimengVideoAdapter(profile?.adapter)) return "browser-automation";
  if (profile?.adapter !== "codex-agent") {
    if (profile?.capability === "text") return "external-text";
    if (profile?.capability === "image") return "external-image";
    if (profile?.capability === "video") return "external-video";
    if (profile?.capability === "voice") return "external-voice";
    return "external";
  }
  if (options?.taskRole === "asset-brief" || options?.assetBriefTask === true) return "codex-asset-brief";
  if (options?.taskRole === "keyframe-prompt-writing") return "codex-keyframe-prompt";
  if (options?.taskRole === "video-prompt-writing") return "codex-video-prompt";
  if (options?.taskRole === "video-prompt-audit") return "codex-analysis";
  if (options?.taskRole === "prompt-writing" && options?.promptTarget === "keyframe") return "codex-keyframe-prompt";
  if (options?.taskRole === "prompt-writing" && options?.promptTarget === "video") return "codex-video-prompt";
  if (options?.taskRole === "prompt-writing") return "codex-prompt-writing";
  if (options?.promptTarget === "keyframe") return "codex-keyframe-prompt";
  if (options?.promptTarget === "video") return "codex-video-prompt";
  if (options?.taskRole === "episode-resplit" || options?.resplit) return "codex-episode-resplit";
  if (options?.taskRole === "asset-mount" || options?.mountingAttempt !== undefined) return "codex-asset-mount";
  return "codex-analysis";
}

function workerLaneForJob(row: JobRecord): WorkerLane {
  return classifyWorkerLane(
    fromJson<ProviderProfile | null>(row.profile_snapshot_json, null),
    fromJson<WorkerRequest>(row.input_json, { prompt: "" }),
  );
}

type BusinessRetry = {
  field: "mountingAttempt" | "resplitAttempt" | "assetBriefAttempt" | "promptAttempt";
  attempt: number;
};

function businessRetryFor(options: Record<string, unknown> | undefined): BusinessRetry | null {
  if (!options) return null;
  for (const field of ["mountingAttempt", "resplitAttempt", "assetBriefAttempt", "promptAttempt"] as const) {
    const attempt = options[field];
    if (typeof attempt === "number" && attempt > 0) return { field, attempt };
  }
  return null;
}

/** 兼容修复前的任务：按同目标、同专属通道及相邻修正轮次找回首轮父任务。 */
type PublicJobListContext = {
  dramaTitles: Map<string, string>;
  targetLabels: Map<string, string>;
  retryCandidates: JobRecord[];
};

function inferLegacyRetryParent(row: JobRecord, request: WorkerRequest, context?: PublicJobListContext): string | null {
  const options = request.options as Record<string, unknown> | undefined;
  const retry = businessRetryFor(options);
  if (!retry) return null;
  const candidates = context ? context.retryCandidates.filter(candidate => candidate.target_type === row.target_type
    && candidate.target_id === row.target_id && candidate.profile_id === row.profile_id
    && candidate.created_at < row.created_at).slice(0, 30) : all<JobRecord>(
    `SELECT * FROM jobs
       WHERE target_type=? AND target_id=? AND profile_id=? AND created_at<?
       ORDER BY created_at DESC LIMIT 30`,
    row.target_type,
    row.target_id,
    row.profile_id,
    row.created_at,
  );
  const lane = workerLaneForJob(row);
  const parent = candidates.find((candidate) => {
    if (workerLaneForJob(candidate) !== lane) return false;
    const candidateRequest = fromJson<WorkerRequest>(candidate.input_json, { prompt: "" });
    const candidateOptions = candidateRequest.options as Record<string, unknown> | undefined;
    return Number(candidateOptions?.[retry.field] ?? -1) === retry.attempt - 1;
  });
  return parent?.id ?? null;
}

export function publicJob(row: JobRecord, context?: PublicJobListContext): PublicJob {
  const profile = fromJson<ProviderProfile | null>(row.profile_snapshot_json, null);
  const request = fromJson<WorkerRequest>(row.input_json, { prompt: "" });
  const requestOptions = request.options as {
    promptTarget?: unknown;
    assetBriefTask?: unknown;
    resplit?: unknown;
    taskRole?: unknown;
    mountingAttempt?: unknown;
    retryOfJobId?: unknown;
  } | undefined;
  const promptTarget = requestOptions?.promptTarget;
  const workerLane = classifyWorkerLane(profile, request);
  const reviewKind = row.target_type === "asset-item" && requestOptions?.assetBriefTask === true
    ? "asset-brief"
    : row.target_type === "episode" && requestOptions?.resplit
      ? "episode-resplit"
    : row.target_type === "episode" && (requestOptions?.taskRole === "asset-mount" || requestOptions?.mountingAttempt !== undefined)
      ? "asset-mount"
    : row.target_type === "shot" && (profile?.adapter === "codex-agent" || promptTarget !== undefined)
    ? promptTarget === "keyframe"
      ? "keyframe-prompt"
      : promptTarget === "video"
        ? "video-prompt"
        : null
    : null;
  const storedError = fromJson<PublicJob["error"]>(row.error_json, null);
  // The old unsupported-target branch overwrote a positively recorded 429 with
  // SOURCE_CHANGED. Correct only its display; the original row and every
  // receipt remain untouched, and the projected error cannot authorize replay.
  const error = row.status === "failed" && row.capability === "image" && row.target_type === "asset-item"
    && profile?.adapter === "codex-image-agent" && !row.output_json && !row.remote_task_id
    && storedError?.code === "CODEX_IMAGE_RETRY_SOURCE_CHANGED" && storedError.message === LEGACY_UNPROVEN_CODEX_ASSET_MESSAGE
    && storedCodexImageRateLimitDiagnostic({ profile, jobId: row.id, jobAttempt: row.attempt }, request) === "HTTP_429"
    ? { code: "CODEX_IMAGE_RETRY_SOURCE_UNPROVEN", retryable: false,
      message: "原生图请求返回 HTTP 429。此任务未保存可核验的原始来源记录，原任务和回执已保留；未再次提交生图。",
      recovery: { code: "SOURCE_UNPROVEN" as const, automaticRetryAllowed: false as const,
        upstreamCode: "HTTP_429" as const, storedCode: "CODEX_IMAGE_RETRY_SOURCE_CHANGED" as const } }
    : storedError;
  return {
    id: row.id,
    dramaId: row.drama_id,
    dramaTitle: row.drama_id ? (context ? context.dramaTitles.get(row.drama_id) ?? null : getDrama(row.drama_id)?.title ?? null) : null,
    capability: row.capability,
    profileId: row.profile_id,
    profileLabel: profile?.label ?? row.profile_id,
    adapter: profile?.adapter ?? "",
    workerLane,
    workerLaneLabel: WORKER_LANE_LABELS[workerLane],
    targetType: row.target_type,
    targetId: row.target_id,
    targetLabel: context ? context.targetLabels.get(`${row.target_type}:${row.target_id}`) ?? null : publicTargetLabel(row),
    reviewKind,
    retryOfJobId: typeof requestOptions?.retryOfJobId === "string"
      ? requestOptions.retryOfJobId
      : inferLegacyRetryParent(row, request, context),
    status: row.status,
    attempt: row.attempt,
    progress: row.progress,
    output: fromJson<SyncOutput | null>(row.output_json, null),
    error,
    costMicros: row.cost_micros,
    pinned: row.status === "queued" && row.priority > 0,
    prioritizedAt: row.prioritized_at,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}


function publicTargetLabel(row: JobRecord): string | null {
  if (row.target_type === "episode") {
    const episode = getEpisode(row.target_id);
    if (!episode) return null;
    const drama = getDrama(episode.dramaId);
    return [drama?.title, `${episode.code} ${episode.title}`].filter(Boolean).join(" · ");
  }
  if (row.target_type === "shot") {
    const shot = getShot(row.target_id);
    if (!shot) return null;
    const episode = getEpisode(shot.episodeId);
    const drama = episode ? getDrama(episode.dramaId) : undefined;
    const episodeLabel = episode ? `E${String(episode.ord).padStart(2, "0")} ${episode.title}` : "未知剧集";
    const shotLabel = `${shot.code} ${shot.title}`.trim();
    return [drama?.title, episodeLabel, shotLabel].filter(Boolean).join(" · ");
  }
  if (row.target_type === "asset-item") {
    const item = getAssetItem(row.target_id);
    if (!item) return null;
    const drama = item.dramaId ? getDrama(item.dramaId) : undefined;
    return [drama?.title, item.entityName, item.title, item.uid].filter(Boolean).join(" · ");
  }
  return null;
}

export type CreateJobInput = {
  capability: Capability;
  targetType: "shot" | "episode" | "asset-item";
  targetId: string;
  request: WorkerRequest;
  profileId?: string;
  transfer?: TransferRequirement;
  /** 永久幂等键：同一自动修正无论被轮询多少次，都只创建一条任务。 */
  idempotencyKey?: string;
  /** 活跃期幂等键：仅 queued/running 时复用，任务结束后仍允许用户主动重做。 */
  activeTaskKey?: string;
  /** 记录自动修正与首轮任务的业务关系。 */
  retryOfJobId?: string;
  /** Server-captured manual handoff; clients cannot inject this through options. */
  manualKeyframeContinuation?: ManualKeyframeContinuationContext;
  manualKeyframeQc?: ManualKeyframeQcContext;
};

export type CreateJobResult =
  | { ok: true; job: PublicJob; referencePacking?: ReferencePackingPreview }
  | { ok: false; error: { code: string; message: string; skipped?: unknown } };

type InternalJobOptions = {
  idempotencyKey?: unknown;
  activeTaskKey?: unknown;
};

function findReusableJob(input: CreateJobInput): JobRecord | undefined {
  const idempotencyKey = input.idempotencyKey?.trim();
  const activeTaskKey = input.activeTaskKey?.trim();
  if (!idempotencyKey && !activeTaskKey) return undefined;

  const rows = all<JobRecord>(
    "SELECT * FROM jobs WHERE target_type=? AND target_id=? ORDER BY created_at DESC",
    input.targetType,
    input.targetId,
  );
  return rows.find((row) => {
    const options = fromJson<WorkerRequest>(row.input_json, { prompt: "" }).options as InternalJobOptions | undefined;
    if (idempotencyKey && options?.idempotencyKey === idempotencyKey) return true;
    return Boolean(
      activeTaskKey
      && options?.activeTaskKey === activeTaskKey
      && (row.status === "queued" || row.status === "running"),
    );
  });
}

/** 建任务：先选型，再把选中的组合快照进任务，保证历史可复现 */
export function createJob(input: CreateJobInput): CreateJobResult {
  db.exec("SAVEPOINT create_job_business_owner");
  try {
    const owner = currentJobBusinessOwner();
    const result = owner && jobBusinessOwnerDisposition(owner) !== "runnable"
      ? { ok: false as const, error: { code: "PIPELINE_JOB_CANCELLED", message: "创建任务前父流水线已暂停、取消或更换代次，未建立生成任务。" } }
      : createOwnedJob(input);
    db.exec("RELEASE SAVEPOINT create_job_business_owner");
    return result;
  } catch (error) {
    db.exec("ROLLBACK TO SAVEPOINT create_job_business_owner");
    db.exec("RELEASE SAVEPOINT create_job_business_owner");
    throw error;
  }
}

function createOwnedJob(input: CreateJobInput): CreateJobResult {
  // createJob 全程同步；查重与 INSERT 之间不会被同一 Node 进程中的另一轮询请求插入。
  const reusable = findReusableJob(input);
  if (reusable) return { ok: true, job: publicJob(reusable) };

  // 不仅 HTTP /generate：所有内部调用、重试和脚本创建候选任务也必须先完成 AI 设定。
  if (input.targetType === "asset-item" && input.capability === "image") {
    const item = getAssetItem(input.targetId);
    if (!item) return { ok: false, error: { code: "ITEM_NOT_FOUND", message: "资产条目不存在" } };
    const gate = checkAssetBriefForGeneration(item);
    if (!gate.ok) return { ok: false, error: { code: "ASSET_BRIEF_APPROVAL_REQUIRED", message: gate.error } };
  }

  const selection = resolveProfile({
    capability: input.capability,
    profileId: input.profileId,
    transfer: input.transfer,
    needs: input.request.options,
  });
  if (!selection.ok) {
    return {
      ok: false,
      error: {
        code: selection.error.code,
        message: selection.error.message,
        skipped: selection.error.skipped,
      },
    };
  }

  const profile = selection.profile;
  const adapter = getAdapter(profile.adapter);
  let request: WorkerRequest = {
    ...input.request,
    options: {
      ...(input.request.options ?? {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.activeTaskKey ? { activeTaskKey: input.activeTaskKey } : {}),
      ...(input.retryOfJobId ? { retryOfJobId: input.retryOfJobId } : {}),
      ...(currentJobBusinessOwner() ? { pipelineOwner: currentJobBusinessOwner() } : {}),
    },
  };
  delete request.options!.manualKeyframeContinuation;
  delete request.options!.manualKeyframeQc;
  const dramaId = (() => {
    if (input.targetType === "episode") return getEpisode(input.targetId)?.dramaId ?? null;
    if (input.targetType === "shot") {
      const shot = getShot(input.targetId);
      return shot ? (getEpisode(shot.episodeId)?.dramaId ?? null) : null;
    }
    return getAssetItem(input.targetId)?.dramaId ?? null;
  })();
  if (!dramaId) {
    return { ok: false, error: { code: "PROJECT_SCOPE_REQUIRED", message: "任务目标没有归属漫剧，已阻止创建以避免跨项目串用" } };
  }
  if (input.targetType === "shot" && input.capability === "image") {
    try { request = prepareFirstFrameRequest(input.targetId, request); }
    catch (error) { return { ok: false, error: { code: "KEYFRAME_FIRST_FRAME_BLOCKED", message: error instanceof Error ? error.message : String(error) } }; }
  }
  let referencePacking: ReferencePackingPreview | undefined;
  if ((input.capability === "image" || input.capability === "video") && (request.referenceImages?.length ?? 0) > 0) {
    const validated = validateReferencePackingPlan(request, profile);
    if (!validated.ok) return { ok: false, error: validated.error };
    referencePacking = validated.plan;
  }
  const estimate = adapter?.estimate?.(profile, request);
  const id = newId("job");
  if (input.capability === "image" && input.targetType === "shot" && !currentJobBusinessOwner()
    && !request.options?.pipelineOwner && input.manualKeyframeQc?.shotId === input.targetId) {
    request.options = { ...request.options, manualKeyframeQc: {
      ...input.manualKeyframeQc, jobId: id, requestSignature: manualKeyframeRequestSignature(request),
    } };
  }
  if (input.capability === "image" && input.targetType === "shot" && !currentJobBusinessOwner()
    && !request.options?.pipelineOwner && input.manualKeyframeContinuation?.shotId === input.targetId) {
    request.options = { ...request.options, manualKeyframeContinuation: {
      ...input.manualKeyframeContinuation, jobId: id, requestSignature: manualKeyframeRequestSignature(request),
    } };
  }
  const now = nowIso();
  run(
    `INSERT INTO jobs
       (id, drama_id, capability, profile_id, profile_snapshot_json, target_type, target_id, input_json,
        status, attempt, remote_task_id, progress, output_json, error_json, cost_micros,
        created_at, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, NULL, NULL, NULL, NULL, ?, ?, NULL, NULL)`,
    id,
    dramaId,
    input.capability,
    profile.id,
    toJson(profile),
    input.targetType,
    input.targetId,
    toJson(request),
    estimate?.micros ?? 0,
    now,
  );
  const row = get<JobRecord>("SELECT * FROM jobs WHERE id = ?", id)!;
  if (request.options?.manualKeyframeQc) noteManualKeyframeQcReceiptInserted();
  return { ok: true, job: publicJob(row), referencePacking };
}

function archiveShotImage(
  job: JobRecord,
  output: SyncOutput,
  bytes: Uint8Array,
  assetId: string,
): { path: string; originalPath?: string; error?: string } {
  if (job.target_type !== "shot" || job.capability !== "image" || output.kind !== "file" || !output.path) {
    return { path: output.path ?? "" };
  }
  const shot = getShot(job.target_id);
  const episode = shot ? getEpisode(shot.episodeId) : undefined;
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  if (!shot || !episode || !drama) return { path: output.path };

  const destination = buildShotMediaPath({
    assetDir: projectAssetDir(drama.id),
    dramaId: drama.id,
    dramaTitle: drama.title,
    seasonNo: episode.seasonNo,
    episodeCode: episode.code,
    shotCode: shot.code,
    assetType: "KF",
    createdAt: nowIso(),
    sha256: sha256Hex(bytes),
    assetId,
    path: output.path,
  });
  if (destination === output.path) return { path: output.path };
  try {
    mkdirSync(dirname(destination), { recursive: true });
    renameSync(output.path, destination);
    return { path: destination, originalPath: output.path };
  } catch (error) {
    return { path: output.path, error: String(error) };
  }
}

/** Hold a write transaction through synchronous business writes: cancellation/new attempts cannot race the check. */
function withCurrentAttempt(job: JobRecord, operation: () => void): boolean {
  db.exec("SAVEPOINT runner_attempt_finish");
  try {
    const claimed = run("UPDATE jobs SET status='running' WHERE id=? AND status=? AND attempt=? AND input_json=? AND error_json IS ?",
      job.id, job.status, job.attempt, job.input_json, job.error_json);
    if (Number(claimed.changes) === 1) operation();
    db.exec("RELEASE SAVEPOINT runner_attempt_finish");
    return Number(claimed.changes) === 1;
  } catch (error) {
    db.exec("ROLLBACK TO SAVEPOINT runner_attempt_finish");
    db.exec("RELEASE SAVEPOINT runner_attempt_finish");
    throw error;
  }
}

async function finishSuccess(job: JobRecord, output: SyncOutput, costMicros: number, meta?: Record<string, unknown>): Promise<boolean> {
  const stillCurrent = () => {
    const current = get<JobRecord>("SELECT * FROM jobs WHERE id=?", job.id);
    return current?.status === job.status && current.attempt === job.attempt && current.input_json === job.input_json && current.error_json === job.error_json;
  };
  if (!["running", "failed"].includes(job.status) || !stillCurrent()) return false;
  // Never hold a SQLite write transaction across local media work or file IO.
  output = { ...output, ...(output.raw ? { raw: { ...output.raw } } : {}) };
  let firstFrameError: string | null = null;
  if (output.kind === "file" && output.path) {
    // 单格精修：模型只重画了目标格，这里把它原位贴回底图，得到「只有该格变化」的整版总图。
    const panelRefine = (fromJson<WorkerRequest>(job.input_json, { prompt: "" }).options?.panelRefine ?? null) as
      | {
          panel?: string;
          label?: string;
          baseAssetId?: string;
          basePath?: string;
          rect?: { left: number; top: number; width: number; height: number };
          outputWidth?: number;
          outputHeight?: number;
        }
      | null;
    if (job.capability === "image" && panelRefine?.basePath && panelRefine.rect) {
      const panelPath = output.path;
      const compositePath = join(dirname(panelPath), `${basename(panelPath, extname(panelPath))}-composite.png`);
      const composed = await pasteRefinePanel(panelRefine.basePath, panelPath, compositePath, panelRefine.rect);
      if (!stillCurrent()) return false;
      if (!composed.ok) {
        return withCurrentAttempt(job, () => failJob({ ...job, status: "running" }, "PANEL_REFINE_COMPOSE_FAILED", `单格精修回贴失败：${composed.error}`));
      }
      output.path = compositePath;
      output.width = panelRefine.outputWidth ?? output.width;
      output.height = panelRefine.outputHeight ?? output.height;
      output.raw = {
        ...(output.raw ?? {}),
        panelRefine: { panel: panelRefine.panel, label: panelRefine.label, panelPath },
      };
    }
    const handoff = fromJson<WorkerRequest>(job.input_json, { prompt: "" }).options?.keyframeFirstFrameReuse as FirstFrameSnapshot | undefined;
    if (job.capability === "image" && job.target_type === "shot" && handoff) {
      try {
        firstFrameError = validateFirstFrameSnapshot(job.target_id, handoff);
        if (!firstFrameError) {
          const originalPath = output.path;
          const compositePath = join(dirname(originalPath), `${basename(originalPath, extname(originalPath))}-handoff-${job.id}.png`);
          const composed = await composeKeyframeHandoff(handoff.sourcePath, originalPath, compositePath);
          if (!stillCurrent()) return false;
          firstFrameError = validateFirstFrameSnapshot(job.target_id, handoff);
          if (!composed.ok) firstFrameError = composed.error;
          else if (!firstFrameError) {
            output.path = composed.outputPath; output.mime = "image/png";
            output.width = composed.width; output.height = composed.height;
            output.raw = { ...(output.raw ?? {}), keyframeFirstFrameReuse: { ...handoff, ...composed.handoff, generatedOriginalPath: originalPath } };
          }
        }
      } catch (error) { firstFrameError = error instanceof Error ? error.message : String(error); }
      if (firstFrameError) output.raw = { ...(output.raw ?? {}), firstFrameReuseError: firstFrameError };
      // Still archive the paid output as an unselected candidate; local repair can reuse it without another draw.
    }
  }
  const bytes = output.kind === "file" && output.path ? await readFile(output.path).catch(() => Buffer.alloc(0)) : Buffer.alloc(0);
  if (!stillCurrent()) return false;
  if (output.kind === "file" && (!output.path || bytes.byteLength === 0)) {
    return withCurrentAttempt(job, () => failJob({ ...job, status: "running" }, "OUTPUT_FILE_UNAVAILABLE", "供应商产物文件缺失或为空；没有将空文件登记为成功成果。"));
  }
  return withCurrentAttempt(job, () => finishCurrentSuccess({ ...job, status: "running" }, output, bytes, costMicros, meta, firstFrameError));
}

function finishCurrentSuccess(job: JobRecord, output: SyncOutput, bytes: Buffer, costMicros: number,
  meta?: Record<string, unknown>, firstFrameError: string | null = null) {
  const now = nowIso();
  let assetId: string | null = null;
  let storage: { path: string; originalPath?: string; error?: string } | undefined;
  const mayApply = businessOwnerDisposition(job) === "runnable";
  if (output.kind === "file" && output.path) {
    assetId = newId("ast");
    storage = archiveShotImage(job, output, bytes, assetId);
    const storedPath = storage.path || output.path;
    const storedSha256 = sha256Hex(bytes);

    // 资产条目的产出挂到 asset_item_id；分镜的产出挂到 shot_id。两者互斥。
    const isAssetItem = job.target_type === "asset-item";
    run(
      `INSERT INTO assets
         (id, drama_id, job_id, shot_id, asset_item_id, kind, mime, path, bytes, width, height, duration_ms, sha256, selected, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      assetId,
      job.drama_id,
      job.id,
      isAssetItem ? null : job.target_type === "shot" ? job.target_id : null,
      isAssetItem ? job.target_id : null,
      job.capability === "image" ? "image" : job.capability === "video" ? "video" : "text",
      output.mime ?? mimeForPath(storedPath),
      storedPath,
      bytes.byteLength || (output.bytes ?? 0),
      output.width ?? null,
      output.height ?? null,
      output.durationMs ?? null,
      storedSha256,
      now,
    );
    if (isAssetItem) {
      const request = fromJson<WorkerRequest>(job.input_json, { prompt: "" });
      const autoApprove = (request.options as { autoApprove?: unknown } | undefined)?.autoApprove === true;
      if (autoApprove && assetId && mayApply) {
        approveAssetItem(job.target_id, assetId, { reason: "自动化流程批准", actor: "automation" });
      } else {
        run(
          "UPDATE asset_items SET status = 'generated', updated_at = ? WHERE id = ? AND status <> 'approved'",
          now,
          job.target_id,
        );
      }
    }
  }

  const outputForHistory = storage
    ? { ...output, path: storage.path, originalPath: storage.originalPath, namingError: storage.error }
    : output;
  if (firstFrameError) {
    run("UPDATE jobs SET output_json=?, cost_micros=? WHERE id=?", toJson({ ...outputForHistory, assetId, meta: meta ?? null }), costMicros, job.id);
    failJob(job, "KEYFRAME_FIRST_FRAME_COMPOSE_FAILED", `首帧承接未完成；原生成图已保留为未优选候选，可本地修复，不必重新生图：${firstFrameError}`);
    return;
  }

  // 日常资产设定任务在完成瞬间就默认审批落库，不依赖用户是否仍停留在资产页、
  // 是否点开任务通知。结果接口仍会再次校验，但 approvalJobId 保证重复读取幂等。
  if (output.kind === "text" && job.target_type === "asset-item") {
    const request = fromJson<WorkerRequest>(job.input_json, { prompt: "" });
    const options = request.options as {
      assetBriefTask?: unknown;
      assetBriefFeedbackSignature?: unknown;
      assetBriefDeferredApproval?: boolean;
    } | undefined;
    if (options?.assetBriefTask === true) {
      const issue = assetBriefFeedbackIssue(job.target_id, options.assetBriefFeedbackSignature, request.prompt);
      if (issue) {
        failJob(job, issue.code, issue.message);
        return;
      }
      const snapshot = fromJson<ProviderProfile>(job.profile_snapshot_json, {
        id: job.profile_id,
        label: job.profile_id,
        adapter: "codex-agent",
        capability: "text",
        priority: 0,
        enabled: true,
        config: {},
        transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" },
        features: {},
      });
      const parsed = parseAssetBriefOutput(output.text ?? "", snapshot.label);
      if (parsed.ok && !options.assetBriefDeferredApproval && mayApply) {
        approveAssetDesignBrief(job.target_id, parsed.result, {
          approvedBy: "daily-workflow",
          approvalJobId: job.id,
          feedbackSignature: composeAssetDesignFeedback(job.target_id).signature,
        });
      }
    }
  }
  // 单镜提示词写作（外部 API 通路）在完成瞬间写回分镜：用户切走页面、任务中心重开都不会丢成果。
  if (output.kind === "text" && job.target_type === "shot") {
    const request = fromJson<WorkerRequest>(job.input_json, { prompt: "" });
    const options = request.options as {
      autoApplyPrompt?: unknown;
      promptTarget?: unknown;
      videoReferenceManifest?: unknown;
      videoPromptModel?: unknown;
      keyframeQcFeedbackBlock?: unknown;
      videoSourceSignature?: unknown;
    } | undefined;
    const promptTarget = options?.promptTarget === "video" ? "video" : options?.promptTarget === "keyframe" ? "keyframe" : null;
    if (options?.autoApplyPrompt === true && promptTarget && mayApply) {
      const snapshot = fromJson<ProviderProfile>(job.profile_snapshot_json, {
        id: job.profile_id,
        label: job.profile_id,
        adapter: "codex-agent",
        capability: "text",
        priority: 0,
        enabled: true,
        config: {},
        transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" },
        features: {},
      });
      // 校验不通过时保持任务成功但结果不落库：结果接口会给出具体问题并自动修正一次。
      applyShotPromptResult(job.target_id, promptTarget, output.text ?? "", {
        profileLabel: snapshot.label,
        videoReferenceManifest: typeof options.videoReferenceManifest === "string" ? options.videoReferenceManifest : undefined,
        videoPromptModel: typeof options.videoPromptModel === "string" ? options.videoPromptModel : undefined,
        keyframeQcFeedbackBlock: typeof options.keyframeQcFeedbackBlock === "string" ? options.keyframeQcFeedbackBlock : undefined,
        videoSourceSignature: typeof options.videoSourceSignature === "string" ? options.videoSourceSignature : undefined,
      });
    }
  }
  run(
    "UPDATE jobs SET status='succeeded', output_json=?, error_json=NULL, cost_micros=?, finished_at=?, progress=1 WHERE id=? AND status='running' AND attempt=?",
    toJson({ ...outputForHistory, assetId, meta: meta ?? null }),
    costMicros,
    now,
    job.id,
    job.attempt,
  );
}

/** Persist only the bounded, text-free Codex execution receipt, never arbitrary adapter raw data. */
function safeCodexTextFailureRaw(raw: unknown): NonNullable<PublicJob["error"]>["raw"] {
  if (!raw || typeof raw !== "object") return;
  const value = (raw as { codexTextExecution?: unknown }).codexTextExecution;
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.attempts) || record.attempts.length > 3
    || record.attemptCount !== record.attempts.length) return;
  const codes = new Set(["AUTHENTICATION", "QUOTA", "CONFIGURATION", "INTERRUPTED", "HTTP_429", "UPSTREAM_UNAVAILABLE", "NATIVE_EXIT_FAILED", "UNKNOWN"]);
  const code = (value: unknown): value is string | null => value === null || typeof value === "string" && codes.has(value);
  const attempts: CodexTextAttempt[] = [];
  for (const [index, item] of record.attempts.entries()) {
    if (!item || typeof item !== "object") return;
    const attempt = item as Record<string, unknown>;
    if (attempt.attempt !== index + 1
      || !(attempt.threadId === null || typeof attempt.threadId === "string" && /^[\w-]{1,200}$/u.test(attempt.threadId))
      || !(attempt.model === null || typeof attempt.model === "string" && /^[\w.:/-]{1,200}$/u.test(attempt.model))
      || typeof attempt.executableMode !== "string" || !["explicit", "bundled"].includes(attempt.executableMode)
      || typeof attempt.executableKey !== "string" || !/^[a-f\d]{64}$/u.test(attempt.executableKey)
      || typeof attempt.status !== "string" || !["succeeded", "failed", "aborted", "incomplete"].includes(attempt.status)
      || !code(attempt.terminalCode) || !code(attempt.executionCode)
      || !Array.isArray(attempt.reconnectCodes) || attempt.reconnectCodes.length > codes.size
      || !attempt.reconnectCodes.every((value) => typeof value === "string" && codes.has(value))
      || new Set(attempt.reconnectCodes).size !== attempt.reconnectCodes.length
      || !["rateLimited", "noOutput", "streamSettled", "retryEligible"].every((key) => typeof attempt[key] === "boolean")
      || !["assistantItems", "reasoningItems", "toolItems", "otherItems", "unknownEvents"].every((key) =>
        typeof attempt[key] === "number" && Number.isSafeInteger(attempt[key]) && attempt[key] >= 0)) return;
    // Rebuild every field so headers, prompts, tokens, native errors and future unknown fields cannot leak.
    attempts.push({ attempt: index + 1, threadId: attempt.threadId as string | null, model: attempt.model as string | null,
      executableMode: attempt.executableMode as CodexTextAttempt["executableMode"], executableKey: attempt.executableKey,
      status: attempt.status as CodexTextAttempt["status"], terminalCode: attempt.terminalCode as string | null,
      executionCode: attempt.executionCode as string | null, reconnectCodes: [...attempt.reconnectCodes] as string[],
      rateLimited: attempt.rateLimited as boolean, noOutput: attempt.noOutput as boolean,
      assistantItems: attempt.assistantItems as number, reasoningItems: attempt.reasoningItems as number,
      toolItems: attempt.toolItems as number, otherItems: attempt.otherItems as number, unknownEvents: attempt.unknownEvents as number,
      streamSettled: attempt.streamSettled as boolean, retryEligible: attempt.retryEligible as boolean });
  }
  return { ...((raw as { codexServiceTier?: unknown }).codexServiceTier === "default" ? { codexServiceTier: "default" as const } : {}),
    codexTextExecution: { version: 1, attemptCount: attempts.length, attempts } };
}

function failJob(job: JobRecord, failure: JobFailure): boolean;
function failJob(job: JobRecord, code: string, message: string): boolean;
function failJob(job: JobRecord, failure: string | JobFailure, detail?: string) {
  const { code, message } = typeof failure === "string" ? { code: failure, message: detail! } : failure;
  const profile = fromJson<ProviderProfile | null>(job.profile_snapshot_json, null);
  const raw = typeof failure !== "string" && profile?.adapter === "codex-agent" && job.capability === "text"
    ? safeCodexTextFailureRaw(failure.raw) : undefined;
  const recovery = typeof failure !== "string" && profile?.adapter === "codex-image-agent" && job.capability === "image"
    && failure.recovery?.code === "SOURCE_UNPROVEN" && failure.recovery.automaticRetryAllowed === false
    ? { code: "SOURCE_UNPROVEN" as const, automaticRetryAllowed: false as const } : undefined;
  const rate = typeof failure !== "string" ? failure.rateLimit : undefined;
  const rateLimit = recovery && rate && Number.isSafeInteger(rate.receiptAttempt) && rate.receiptAttempt > 0
    && Number.isSafeInteger(rate.attempts) && rate.attempts > 0 && rate.attempts <= 3 && rate.maxAttempts === 3
    && typeof rate.model === "string" && /^[\w.:/-]{1,200}$/u.test(rate.model) && Number.isFinite(Date.parse(rate.nextCheckAt))
    ? { receiptAttempt: rate.receiptAttempt, attempts: rate.attempts, maxAttempts: rate.maxAttempts,
      model: rate.model, nextCheckAt: rate.nextCheckAt } : undefined;
  const error = { code, message, ...(typeof failure !== "string" && typeof failure.retryable === "boolean"
    ? { retryable: failure.retryable } : {}), ...(raw ? { raw } : {}), ...(recovery ? { recovery } : {}), ...(rateLimit ? { rateLimit } : {}) };
  const now = nowIso();
  const changed = run(
    "UPDATE jobs SET status='failed', error_json=?, finished_at=? WHERE id=? AND status='running' AND attempt=?",
    toJson(error),
    now,
    job.id,
    job.attempt,
  );
  if (!Number(changed.changes)) return false;
  // 资产生成失败退回草稿；过期文字结果不改变目标状态，避免打断后续新生图。
  if (job.target_type === "asset-item" && code !== "ASSET_BRIEF_FEEDBACK_CHANGED") {
    run(
      "UPDATE asset_items SET status = CASE WHEN status = 'generating' THEN 'draft' ELSE status END, updated_at = ? WHERE id = ?",
      now,
      job.target_id,
    );
  }
  return true;
}

/** A proven terminal browser receipt needs no provider execution slot to settle. */
export function reconcileJimengPlatformFailure(jobId: string): boolean {
  const job = get<JobRecord>("SELECT * FROM jobs WHERE id=?", jobId);
  if (!job || job.status !== "running" || job.capability !== "video" || job.target_type !== "shot"
    || job.remote_task_id !== job.id) return false;
  const profile = fromJson<ProviderProfile | null>(job.profile_snapshot_json, null);
  if (profile?.adapter !== "jimeng-browser") return false;
  const failure = jimengPlatformFailure(getJimengBrowserTask(job.id));
  if (!failure) return false;
  if (!failJob(job, failure.code, failure.message)) return false;
  cancelProviderLeaseRequest(job.id);
  return true;
}

function makeContext(
  profile: ProviderProfile,
  jobId: string,
  jobAttempt: number,
  dramaId: string,
  log: (m: string, e?: unknown) => void,
): { context: AdapterContext; dispose: () => void } {
  const controller = new AbortController();
  const timeoutMs = Number(profile.config.timeoutMs ?? 15 * 60 * 1000);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  return {
    context: {
      profile,
      jobId,
      jobAttempt,
      secret: resolveSecretValue(profile),
      dataDir: projectAssetDir(dramaId),
      fetch,
      signal: controller.signal,
      log: (message, extra) => log(`[${jobId}] ${message}`, extra),
    },
    dispose: () => clearTimeout(timer),
  };
}

/**
 * 按适配器声明的投递方式准备参考图。
 * 需要公网 URL 的供应商（如 GPTsAPI 的 gpt-image-2 / Gemini 图像模型），
 * 这里会把本地文件自动上传到参考图外链，再替换成可下载的直链；
 * 已经有 url 的参考图原样保留。同一个文件只上传一次（有缓存）。
 */
async function prepareRequest(
  adapter: { referenceDelivery?: string },
  request: WorkerRequest,
  log: (message: string, extra?: unknown) => void,
  signal?: AbortSignal,
): Promise<
  { ok: true; request: WorkerRequest } | { ok: false; error: { code: string; message: string } }
> {
  const refs = request.referenceImages ?? [];
  if (refs.length === 0 || adapter.referenceDelivery !== "public-url") {
    return { ok: true, request };
  }
  const resolved: NonNullable<WorkerRequest["referenceImages"]> = [];
  for (const ref of refs) {
    if (ref.url) {
      resolved.push(ref);
      continue;
    }
    if (!ref.path) {
      return {
        ok: false,
        error: { code: "REFERENCE_SOURCE_MISSING", message: "参考图既没有本地文件路径，也没有公网 URL" },
      };
    }
    const published = await publishReferenceImage(ref.path, log, signal);
    if (!published.ok) {
      return {
        ok: false,
        error: {
          code: `REFERENCE_PUBLISH_FAILED_${published.error.code}`,
          message: `参考图外链失败：${published.error.message}`,
        },
      };
    }
    log("参考图已取得公网直链", { role: ref.role, provider: published.provider });
    resolved.push({ ...ref, url: published.url });
  }
  return { ok: true, request: { ...request, referenceImages: resolved } };
}

async function applyFaceGridPreprocess(
  job: JobRecord,
  request: WorkerRequest,
  log: (message: string, extra?: unknown) => void,
  signal?: AbortSignal,
): Promise<{ ok: true; request: WorkerRequest } | { ok: false; error: { code: string; message: string } }> {
  const references = request.referenceImages ?? [];
  if (references.length === 0) return { ok: true, request };
  const outputDir = join(projectAssetDir(job.drama_id!), "face-grid-preprocess", job.id);
  await mkdir(outputDir, { recursive: true });
  const payloadPath = join(outputDir, "request.json");
  const payload = {
    outputDir,
    references: references.map((ref, index) => ({
      index,
      path: ref.path,
      role: ref.role,
      itemType: (ref as { itemType?: string }).itemType ?? "",
    })),
  };
  let result: { stdout: string; stderr: string };
  try {
    result = await withMediaWork("face-grid-preprocess", job.id, `${job.attempt}:${JSON.stringify(payload)}`, async (progress) => {
      progress("处理视频参考图人脸", 0.1);
      await writeFile(payloadPath, JSON.stringify(payload), "utf8");
      return captureObservedProcess(PYTHON_EXECUTABLE, [join(ROOT, "scripts", "face-grid-preprocess.py"), payloadPath],
        { cwd: ROOT, env: { ...process.env, PYTHONIOENCODING: "utf-8" }, timeoutMs: 180_000, signal,
          onActivity: () => progress("处理视频参考图人脸") });
    });
  } catch (error) {
    return { ok: false, error: { code: "FACE_GRID_PROCESS_FAILED", message: String(error).slice(0, 800) } };
  }
  let parsed: { ok?: boolean; references?: { index: number; processedPath?: string | null; faceCount?: number }[] };
  try {
    parsed = JSON.parse(result.stdout.trim()) as typeof parsed;
  } catch (error) {
    return { ok: false, error: { code: "FACE_GRID_INVALID_OUTPUT", message: String(error) } };
  }
  const byIndex = new Map((parsed.references ?? []).map((item) => [item.index, item]));
  const processedRefs = references.map((ref, index) => {
    const mapped = byIndex.get(index);
    return mapped?.processedPath ? { ...ref, path: mapped.processedPath } : ref;
  });
  const changed = processedRefs.filter((ref, index) => ref.path !== references[index]?.path).length;
  log("视频参考图已完成人脸井字预处理", { jobId: job.id, processed: changed, total: references.length });
  return { ok: true, request: { ...request, referenceImages: processedRefs } };
}

export type TickResult =
  | { did: false; reason: string }
  | { did: true; jobId: string; status: JobStatus; detail?: string };

function currentAttempt(job: JobRecord): boolean {
  const current = get<{ status: string; attempt: number }>("SELECT status,attempt FROM jobs WHERE id=?", job.id);
  return current?.status === "running" && current.attempt === job.attempt;
}

function businessOwnerDisposition(job: JobRecord) {
  return jobBusinessOwnerDisposition(fromJson<WorkerRequest>(job.input_json, { prompt: "" }).options?.pipelineOwner,
    { type: job.target_type, id: job.target_id });
}

function queuedBusinessOwnerReady(job: JobRecord): boolean {
  const disposition = businessOwnerDisposition(job);
  if (disposition !== "runnable") cancelProviderLeaseRequest(job.id);
  if (disposition === "cancelled") run(`UPDATE jobs SET status='cancelled',finished_at=?,error_json=? WHERE id=? AND status='queued'`,
    nowIso(), toJson({ code: "PIPELINE_JOB_CANCELLED", message: "原业务流水线已取消或更换代次，未执行排队生成。" }), job.id);
  return disposition === "runnable";
}

/** Packing can outlive a pause/cancel; check again immediately before the provider side effect. */
function canSubmitForBusinessOwner(job: JobRecord): boolean {
  const disposition = businessOwnerDisposition(job);
  if (disposition === "runnable") return true;
  if (disposition === "waiting") run(`UPDATE jobs SET status='queued',attempt=MAX(0,attempt-1),started_at=NULL
    WHERE id=? AND status='running' AND attempt=?`, job.id, job.attempt);
  else run(`UPDATE jobs SET status='cancelled',finished_at=?,error_json=? WHERE id=? AND status='running' AND attempt=?`,
    nowIso(), toJson({ code: "PIPELINE_JOB_CANCELLED", message: "准备期间父流水线已取消或更换代次，未提交供应商。" }), job.id, job.attempt);
  return false;
}

function tickStatus(job: JobRecord, detail?: string): TickResult {
  const current = get<{ status: JobStatus; attempt: number; error_json: string | null }>("SELECT status,attempt,error_json FROM jobs WHERE id=?", job.id);
  return { did: true, jobId: job.id, status: current?.status ?? "cancelled",
    detail: current?.attempt !== job.attempt ? "旧轮次执行已结束；未覆盖当前轮次状态或产物。"
      : current?.status === "cancelled" ? "任务已取消；晚到结果未写回业务产物。"
        : fromJson<{ message?: string } | null>(current?.error_json, null)?.message ?? detail };
}

const inFlightJobIds = new Set<string>();
const inFlightLanes = new Map<string, WorkerLane>();
/** Read-only admission fence for an explicit recovery of a settled execution. */
export function hasActiveJobExecution(jobId: string): boolean {
  return inFlightJobIds.has(jobId) || listProviderLeases().some(lease => lease.task_id === jobId);
}
let configuredLaneCapacity: Partial<Record<WorkerLane, number>> = {};
/** Server supplies its actual lane limits so a busy fair head doesn't leave other lanes idle. */
export function configureWorkerLaneCapacity(limits: Partial<Record<WorkerLane, number>>): void {
  configuredLaneCapacity = { ...limits };
}
function laneHasCapacity(lane: WorkerLane): boolean {
  const limit = configuredLaneCapacity[lane];
  if (limit === undefined) return true;
  return [...inFlightLanes.values()].filter((active) => active === lane).length < limit;
}
// 异步任务可能长期等待网页或远端结果。记录本进程内最近轮询时间，采用轮转顺序，
// 避免最早的一条人工阻塞任务被每个 tick 反复选中、饿死同通道后续任务。
const asyncPollAt = new Map<string, number>();
const fairScheduler = new FairScheduler();

const CODEX_IMAGE_RATE_LIMIT_MAX_ATTEMPTS = 3;
type CodexImageRateLimitState = {
  receiptAttempt: number; attempts: number; maxAttempts: number; model: string; nextCheckAt: string;
};
type RateLimitedError = { code: string; message: string; retryable: boolean; rateLimit: CodexImageRateLimitState };
type EpisodePipelineModule = typeof import("../pipeline/episode-pipeline.ts");
type CodexImageRateLimitProof = NonNullable<Awaited<ReturnType<typeof codexImageRateLimitRetry>>>;
export type CodexImageRetryCheckpoint = { runId: string; checkpointId: string; checkpointUpdatedAt: string };
type CodexImageSourceIssue = { code: "CODEX_IMAGE_RETRY_SOURCE_CHANGED" | "CODEX_IMAGE_RETRY_SOURCE_UNPROVEN"; message: string };
const sourceUnproven = (): CodexImageRecoveryBlock => ({ code: "SOURCE_UNPROVEN", automaticRetryAllowed: false });
const sourceChanged = (message: string): CodexImageSourceIssue => ({ code: "CODEX_IMAGE_RETRY_SOURCE_CHANGED", message });
const sourceMissing = (message: string): CodexImageSourceIssue => ({ code: "CODEX_IMAGE_RETRY_SOURCE_UNPROVEN", message });

/** A retry is still the user's original image request. Edits, a replacement
 * request or a different preferred image end that permission. No pipeline is
 * resumed here, and no new image job or image-round entry is created. */
async function codexImageRetrySourceIssue(job: JobRecord, request: WorkerRequest): Promise<CodexImageSourceIssue | undefined> {
  // Resolve the cyclic module before reading any mutable business facts.
  // All following source/newest/preference reads share one synchronous turn.
  const pipeline = job.target_type === "shot" ? await import("../pipeline/episode-pipeline.ts") : undefined;
  return codexImageRetrySourceIssueCurrent(job, request, pipeline);
}

function codexImageRetrySourceIssueCurrent(job: JobRecord, request: WorkerRequest, pipeline: EpisodePipelineModule | undefined): CodexImageSourceIssue | undefined {
  const snapshot = fromJson<ProviderProfile | null>(job.profile_snapshot_json, null);
  const profile = snapshot && getProfile(snapshot.id);
  if (!snapshot || !profile?.enabled || profile.adapter !== snapshot.adapter || profile.capability !== "image"
    || !profileAllowedForMode(automationModeForDramaId(job.drama_id), "image", snapshot)) return sourceChanged("生成通道已停用或运行模式已改变");
  if (["model", "codexExecutable"].some(key => String(profile.config[key] ?? "").trim() !== String(snapshot.config[key] ?? "").trim()))
    return sourceChanged("生成组合的模型或运行时已改变");
  const newest = get<{ id: string }>(`SELECT id FROM jobs WHERE target_type=? AND target_id=? AND capability='image'
    ORDER BY created_at DESC,rowid DESC LIMIT 1`, job.target_type, job.target_id);
  if (newest?.id !== job.id) return sourceChanged("已有更新的生图任务，旧任务不再自动提交");
  if (job.target_type === "asset-item") {
    // 资产候选图也使用 codex-image-agent。连续修复模式只做与 shot 相同的
    // 来源核验：当前条目仍可生成，且提示词、参考依赖与原任务完全一致。
    // 非连续模式保留原有保守行为（未证明来源时不自动重试）。
    if (!continuousRepairEnabled()) return sourceMissing("该类请求缺少可核验的原始来源记录；保留原错误和回执，没有自动重新提交生图");
    const item = getAssetItem(job.target_id);
    if (!item || item.dramaId !== job.drama_id) return sourceChanged("原资产条目已移除或不再属于当前剧目");
    if (item.status === "archived") return sourceChanged("原资产条目已停用");
    // request may already have reference packing applied (manifest appended to
    // prompt, refs expanded). The immutable stored request is the source the
    // original submission consumed; compare current item inputs against it.
    const originalRequest = fromJson<WorkerRequest>(job.input_json, { prompt: "" });
    if (originalRequest.options?.taskRole !== "asset-candidate-image" || originalRequest.options?.taskKind !== "asset-candidate")
      return sourceMissing("原请求不是可核验的资产候选图任务；没有自动重新提交生图");
    const brief = checkAssetBriefForGeneration(item);
    if (!brief.ok) return sourceChanged("资产设定或审批已变化，旧任务不再自动提交");
    const dependencies = checkDependenciesForGeneration(item.id);
    if (!dependencies.ok) return sourceChanged("资产参考依赖已变化或暂不可用，旧任务不再自动提交");
    const composed = composeGenerationPrompt(item);
    if (originalRequest.prompt !== composed.prompt || originalRequest.negativePrompt !== item.negativePrompt
      || originalRequest.options?.aspectRatio !== item.aspectRatio || originalRequest.options?.assetKind !== item.kind
      || originalRequest.options?.assetTitle !== item.title
      || JSON.stringify(originalRequest.referenceImages ?? []) !== JSON.stringify(dependencies.references))
      return sourceChanged("资产设定、说明或参考图已变化，旧任务不再自动提交");
    return undefined;
  }
  if (job.target_type !== "shot") return sourceMissing("该类请求缺少可核验的原始来源记录；保留原错误和回执，没有自动重新提交生图");
  const shot = getShot(job.target_id);
  if (!shot) return sourceChanged("原分镜已被移除");
  if (request.options?.pipelineOwner !== undefined && request.options.pipelineOwner !== null) {
    const issue = pipeline!.automaticKeyframeRetrySourceIssue(job.id, shot.id, request);
    return issue ? sourceChanged(issue) : undefined;
  }
  const manual = (request.options?.manualKeyframeQc ?? request.options?.manualKeyframeContinuation) as
    ManualKeyframeQcContext | ManualKeyframeContinuationContext | undefined;
  if (!manual) return sourceMissing("原请求缺少完整的人工输入、优选与运行版本记录；没有自动重新提交生图");
  const saved = manual.sourceSignature;
  if (typeof saved !== "string" || !saved) return sourceMissing("原请求没有可核验的分镜版本；没有自动重新提交生图");
  if (pipeline!.keyframeInputSignature(shot) !== saved) return sourceChanged("分镜、提示词或参考资产已改变");
  if (manual) {
    const selected = get<{ id: string }>("SELECT id FROM assets WHERE shot_id=? AND kind='image' AND selected=1", shot.id)?.id ?? null;
    if (selected !== manual.preferredAssetId) return sourceChanged("人工优选图片已改变");
    if (manual.pipelineId && get<{ run_id: string }>("SELECT run_id FROM episode_pipelines WHERE id=?", manual.pipelineId)?.run_id !== manual.runId)
      return sourceChanged("剧集已切换到新的运行轮次");
  }
  return undefined;
}

function sameRateLimitJob(job: JobRecord): boolean {
  const current = get<JobRecord>("SELECT * FROM jobs WHERE id=?", job.id);
  return !!current && current.status === job.status && current.attempt === job.attempt && current.input_json === job.input_json
    && current.profile_snapshot_json === job.profile_snapshot_json && current.error_json === job.error_json
    && current.remote_task_id === null;
}

/** Recheck after reference preparation and the original-thread read, just
 * before the image adapter starts the next execution. */
export async function codexImageRateLimitSourceCurrent(ctx: AdapterContext, request: WorkerRequest): Promise<boolean> {
  const job = ctx.jobId && get<JobRecord>("SELECT * FROM jobs WHERE id=?", ctx.jobId);
  if (!job || job.status !== "running" || job.attempt !== ctx.jobAttempt || job.remote_task_id || ctx.signal.aborted) return false;
  const issue = await codexImageRetrySourceIssue(job, request);
  return !issue && !ctx.signal.aborted && sameRateLimitJob(job) && businessOwnerDisposition(job) === "runnable";
}

async function queueCodexImageRateLimitRetry(job: JobRecord, ctx: AdapterContext, request: WorkerRequest,
  probe?: CodexThreadProbe): Promise<CodexImageReconcileResult> {
  const proof = await codexImageRateLimitRetry(ctx, request, probe);
  if (!proof || ctx.signal.aborted || !sameRateLimitJob(job)) return { status: "blocked", jobId: job.id,
    code: "CODEX_IMAGE_RETRY_UNPROVEN", message: "未能核实原线程尚未调用工具；保留原任务，不重复生图。" };
  const issue = await codexImageRetrySourceIssue(job, request);
  if (ctx.signal.aborted || !sameRateLimitJob(job) || businessOwnerDisposition(job) !== "runnable")
    return { status: "blocked", jobId: job.id, code: "CODEX_IMAGE_RETRY_SOURCE_CHANGED",
      message: "原任务已暂停、取消或改变；未重新提交生图。" };
  if (issue) return { status: "blocked", jobId: job.id, code: issue.code, message: `${issue.message}；未重新提交生图。`,
    ...(issue.code === "CODEX_IMAGE_RETRY_SOURCE_UNPROVEN" ? { recovery: sourceUnproven() } : {}) };
  return commitCodexImageRateLimitRetry(job, proof);
}

/** Caller has synchronously rechecked source, owner and original-job identity. */
function commitCodexImageRateLimitRetry(job: JobRecord, proof: CodexImageRateLimitProof): CodexImageReconcileResult {
  const previousError = fromJson<Partial<RateLimitedError>>(job.error_json, {}), previous = previousError.rateLimit;
  if (proof.attempts >= CODEX_IMAGE_RATE_LIMIT_MAX_ATTEMPTS && job.status === "failed"
    && previousError.code === "CODEX_IMAGE_RATE_LIMIT_EXHAUSTED" && previous?.receiptAttempt === proof.receiptAttempt
    && previous.attempts === proof.attempts && previous.model === proof.model)
    return { status: "blocked", jobId: job.id, code: previousError.code, message: previousError.message };
  const nextCheckAt = previous?.receiptAttempt === proof.receiptAttempt && previous.attempts === proof.attempts
    && previous.model === proof.model && Number.isFinite(Date.parse(previous.nextCheckAt))
    ? previous.nextCheckAt : new Date(Date.now() + 60_000 * 2 ** Math.min(proof.attempts - 1, 3)).toISOString();
  const exhausted = proof.attempts >= CODEX_IMAGE_RATE_LIMIT_MAX_ATTEMPTS;
  const error: RateLimitedError = { code: exhausted ? "CODEX_IMAGE_RATE_LIMIT_EXHAUSTED" : "CODEX_IMAGE_RATE_LIMITED",
    retryable: !exhausted, message: exhausted
      ? "上游持续限流，原任务已达到 3 次执行上限。未取得图片，请稍后按当前输入手动重试。"
      : `上游限流；原线程已核实没有工具调用回执。原任务将在冷却后重试（已执行 ${proof.attempts}/3 次）。`,
    rateLimit: { ...proof, maxAttempts: CODEX_IMAGE_RATE_LIMIT_MAX_ATTEMPTS, nextCheckAt } };
  const changed = run(`UPDATE jobs SET status=?,error_json=?,finished_at=?,started_at=NULL,progress=NULL
    WHERE id=? AND status=? AND attempt=? AND input_json=? AND profile_snapshot_json=? AND error_json IS ? AND remote_task_id IS NULL`,
    exhausted ? "failed" : "queued", toJson(error), exhausted ? nowIso() : null,
    job.id, job.status, job.attempt, job.input_json, job.profile_snapshot_json, job.error_json);
  if (Number(changed.changes) !== 1) return { status: "stale", jobId: job.id, code: "JOB_CHANGED_DURING_RETRY" };
  return { status: exhausted ? "blocked" : "requeued", jobId: job.id, code: error.code, message: error.message };
}

/** Explicit repair of one failed original request; startup and GET never revive
 * historical jobs. A fresh original-thread proof precedes the durable permit. */
export async function retryRateLimitedCodexImageJob(jobId: string, options: {
  probe?: CodexThreadProbe; checkpoint?: CodexImageRetryCheckpoint;
} = {}): Promise<CodexImageReconcileResult> {
  const job = get<JobRecord>("SELECT * FROM jobs WHERE id=?", jobId);
  if (!job) return { status: "blocked", jobId, code: "JOB_NOT_FOUND" };
  const profile = fromJson<ProviderProfile | null>(job.profile_snapshot_json, null);
  if (profile?.adapter !== "codex-image-agent" || job.capability !== "image" || !job.drama_id)
    return { status: "blocked", jobId, code: "JOB_NOT_CODEX_IMAGE" };
  if (job.status === "queued" || job.status === "running") return { status: "pending", jobId, code: "ORIGINAL_EXECUTION_ACTIVE" };
  if (job.status !== "failed" || job.remote_task_id || inFlightJobIds.has(jobId)
    || listProviderLeases().some(lease => lease.task_id === jobId)) return { status: "stale", jobId, code: "JOB_NOT_RETRYABLE" };
  if (job.attempt < 1)
    return { status: "blocked", jobId, code: "JOB_NOT_CODEX_IMAGE" };
  const context: AdapterContext = { profile, jobId, jobAttempt: job.attempt, dataDir: projectAssetDir(job.drama_id),
    signal: new AbortController().signal, fetch: async () => { throw new Error("Retry proof cannot make network requests"); }, log: () => {} };
  let request = fromJson<WorkerRequest>(job.input_json, { prompt: "" });
  // Unsupported old asset requests cannot gain source authority from another
  // thread read. This is a refusal only: retain the stored native failure and
  // every receipt; do not initialize a retry permit or reclassify it as drift.
  if (job.target_type !== "shot") {
    const issue = codexImageRetrySourceIssueCurrent(job, request, undefined);
    if (issue) return { status: "blocked", jobId, code: issue.code, message: issue.message,
      ...(issue.code === "CODEX_IMAGE_RETRY_SOURCE_UNPROVEN" ? { recovery: sourceUnproven() } : {}) };
  }
  // Match the original worker's preparation exactly. An empty reference list
  // must not gain a packing manifest during recovery and change input_key.
  if (request.referenceImages?.length) {
    const packed = await packReferenceBundle(request, profile, context.dataDir);
    if (!packed.ok) return { status: "blocked", jobId, ...packed.error };
    request = packed.request;
  }
  if (!options.checkpoint) return queueCodexImageRateLimitRetry(job, context, request, options.probe);

  const checkpoint = options.checkpoint, owner = request.options?.pipelineOwner as {
    pipelineId?: unknown; runId?: unknown; shotNodeId?: unknown;
  } | undefined;
  if (job.target_type !== "shot" || !owner || typeof owner.pipelineId !== "string" || !owner.pipelineId
    || [checkpoint.runId, checkpoint.checkpointId, checkpoint.checkpointUpdatedAt].some(value => typeof value !== "string" || !value.trim() || value.length > 100)
    || owner.runId !== checkpoint.runId || owner.shotNodeId !== checkpoint.checkpointId)
    return { status: "blocked", jobId, code: "SHOT_CHECKPOINT_RESUME_INVALID", message: "原生图任务与当前逐镜检查点不匹配，未恢复或重新提交。" };

  // Original-thread inspection and module loading can wait. Keep the checkpoint
  // stopped throughout them, then commit resume + the SAME job's permit without
  // an asynchronous gap in which the scheduler could consume the old failure.
  const pipeline = await import("../pipeline/episode-pipeline.ts");
  const proof = await codexImageRateLimitRetry(context, request, options.probe);
  if (!proof || context.signal.aborted || !sameRateLimitJob(job)) return { status: "blocked", jobId,
    code: "CODEX_IMAGE_RETRY_UNPROVEN", message: "未能核实原线程尚未调用工具；保留原任务，不重复生图。" };

  const blocked = (code: string, message: string): CodexImageReconcileResult => ({ status: "blocked", jobId, code, message });
  db.exec("SAVEPOINT original_image_checkpoint_retry");
  try {
    const parent = get<{ episode_id: string; run_id: string; status: string; state_json: string }>(
      "SELECT episode_id,run_id,status,state_json FROM episode_pipelines WHERE id=?", owner.pipelineId);
    const child = get<{ episode_id: string; state_json: string; status: string; updated_at: string }>(`SELECT episode_id,state_json,status,updated_at
      FROM episode_shot_pipelines WHERE id=? AND parent_pipeline_id=? AND run_id=? AND scope_shot_id=?`,
    checkpoint.checkpointId, owner.pipelineId, checkpoint.runId, job.target_id);
    const shot = getShot(job.target_id);
    let result: CodexImageReconcileResult;
    if (!sameRateLimitJob(job) || inFlightJobIds.has(jobId) || listProviderLeases().some(lease => lease.task_id === jobId))
      result = blocked("JOB_CHANGED_DURING_RETRY", "原任务在核对期间已改变，未恢复或重新提交。");
    else if (!parent || !child || !shot || parent.run_id !== checkpoint.runId || parent.episode_id !== shot.episodeId
      || child.episode_id !== shot.episodeId || child.updated_at !== checkpoint.checkpointUpdatedAt)
      result = blocked("SHOT_CHECKPOINT_CHANGED", "本镜检查点或运行轮次已更新，请重新加载后确认继续。");
    else if (!['running', 'attention'].includes(parent.status) || child.status !== "attention"
      || fromJson<{ manualShotHold?: unknown }>(parent.state_json, {}).manualShotHold
      || fromJson<{ manualShotHold?: unknown }>(child.state_json, {}).manualShotHold)
      result = blocked("SHOT_CHECKPOINT_RESUME_UNAVAILABLE", "人工暂停、取消或保留检查点不会被原任务重试解除。");
    else {
      pipeline.resumeEpisodeShotPipeline(shot.episodeId, shot.id, checkpoint);
      const issue = codexImageRetrySourceIssueCurrent(job, request, pipeline);
      result = issue || context.signal.aborted || !sameRateLimitJob(job) || businessOwnerDisposition(job) !== "runnable"
        ? blocked(issue?.code ?? "CODEX_IMAGE_RETRY_SOURCE_CHANGED", `${issue?.message ?? "原任务已暂停、取消或改变"}；未重新提交生图。`)
        : commitCodexImageRateLimitRetry(job, proof);
    }
    if (result.status !== "requeued") db.exec("ROLLBACK TO original_image_checkpoint_retry");
    db.exec("RELEASE original_image_checkpoint_retry");
    return result;
  } catch (error) {
    db.exec("ROLLBACK TO original_image_checkpoint_retry; RELEASE original_image_checkpoint_retry");
    const code = (error as { code?: unknown })?.code;
    if (error instanceof Error && typeof code === "string" && ["SHOT_CHECKPOINT_RESUME_INVALID", "PIPELINE_NOT_FOUND", "SHOT_CHECKPOINT_CHANGED",
      "SHOT_CHECKPOINT_RESUME_UNAVAILABLE", "SHOT_CHECKPOINT_NOT_FOUND", "PIPELINE_CHECKPOINT_BUSY"].includes(code))
      return blocked(code, error.message);
    throw error;
  }
}

/** A retry date belongs to its original image job, never the whole account.
 * Other requests and QC use the ordinary provider lease/concurrency rules. */
function waitsForOriginalCodexImageRetry(job: JobRecord): boolean {
  if (job.status !== "queued" || job.capability !== "image" || job.attempt < 1
    || fromJson<ProviderProfile | null>(job.profile_snapshot_json, null)?.adapter !== "codex-image-agent") return false;
  const error = fromJson<Partial<RateLimitedError> & { recovery?: CodexImageRecoveryBlock }>(job.error_json, {});
  const permit = error.rateLimit;
  if (error.code !== "CODEX_IMAGE_RATE_LIMITED" || error.recovery?.automaticRetryAllowed === false
    || !permit || permit.receiptAttempt !== job.attempt || !Number.isSafeInteger(permit.attempts)
    || permit.attempts < 1 || permit.attempts >= CODEX_IMAGE_RATE_LIMIT_MAX_ATTEMPTS
    || permit.maxAttempts !== CODEX_IMAGE_RATE_LIMIT_MAX_ATTEMPTS) return false;
  const until = Date.parse(permit.nextCheckAt);
  return Number.isFinite(until) && until > Date.now();
}

export type CodexImageReconcileResult = { status: "recovered" | "requeued" | "pending" | "blocked" | "stale"; jobId: string;
  code?: string; message?: string; recovery?: CodexImageRecoveryBlock };
/** Default is collection-only: no generation adapter or requeue. The running
 * pipeline may explicitly allow a proven pre-tool failure through a corrected
 * runtime, preserving the same job/model/input and its normal worker ownership. */
export async function reconcileOriginalCodexImageJob(jobId: string, options: { probe?: CodexThreadProbe; allowUnsubmittedRetry?: boolean } = {}): Promise<CodexImageReconcileResult> {
  const job = get<JobRecord>("SELECT * FROM jobs WHERE id=?", jobId);
  if (!job) return { status: "blocked", jobId, code: "JOB_NOT_FOUND" };
  if (job.status === "succeeded") return { status: "recovered", jobId };
  if (job.status === "cancelled" || job.status === "queued") return { status: "stale", jobId, code: "JOB_NOT_COLLECTIBLE" };
  const profile = fromJson<ProviderProfile | null>(job.profile_snapshot_json, null);
  if (profile?.adapter !== "codex-image-agent" || job.capability !== "image" || !job.drama_id || job.attempt < 1) {
    return { status: "blocked", jobId, code: "JOB_NOT_CODEX_IMAGE" };
  }
  const error = fromJson<{ code?: string }>(job.error_json, {});
  if (job.status === "failed" && !["CODEX_IMAGE_RECOVERY_PENDING", "CODEX_IMAGE_RECOVERY_IO_FAILED", "CODEX_IMAGE_RECOVERY_INVALID_FILE",
    "CODEX_MODEL_UNAVAILABLE", "CODEX_RUNTIME_UNAVAILABLE"].includes(error.code ?? "")) {
    return { status: "blocked", jobId, code: error.code ?? "JOB_NOT_COLLECTION_PENDING" };
  }
  recoverDeadProviderLeases();
  if (inFlightJobIds.has(jobId) || listProviderLeases().some((lease) => lease.task_id === jobId)) {
    return { status: "pending", jobId, code: "ORIGINAL_EXECUTION_ACTIVE" };
  }
  let request = fromJson<WorkerRequest>(job.input_json, { prompt: "" });
  const context: AdapterContext = { profile, jobId, jobAttempt: job.attempt,
    dataDir: projectAssetDir(job.drama_id), signal: new AbortController().signal,
    fetch: async () => { throw new Error("Collection-only recovery cannot make network requests"); }, log: () => {} };
  const packOriginalReferences = async () => {
    if (!request.referenceImages?.length) return null;
    const packed = await packReferenceBundle(request, profile, context.dataDir);
    if (!packed.ok) return packed.error;
    request = packed.request;
    return null;
  };
  let recovered = await inspectOriginalCodexImageState(context, options.probe);
  if (!recovered) {
    const packingError = await packOriginalReferences();
    if (packingError) return { status: "blocked", jobId, ...packingError };
    recovered = await recoverCodexImageOutput(context, request, options.probe);
  }
  if (!recovered) return { status: "blocked", jobId, code: "CODEX_IMAGE_RECOVERY_UNCERTAIN",
    message: "缺少可核验的原任务回执，未重新生成。" };
  if (!recovered.ok) {
    const activeOwner = () => Boolean(get(`SELECT c.id FROM episode_shot_pipelines c
      JOIN episode_pipelines p ON p.id=c.parent_pipeline_id
      WHERE c.active_job_id=? AND c.status='running' AND p.status='running' AND c.run_id=p.run_id
      AND (json_extract(c.state_json,'$.activeTargetId') IS NULL OR json_extract(c.state_json,'$.activeTargetId')=?)`, jobId, job.target_id))
      && businessOwnerDisposition(job) === "runnable";
    if (options.allowUnsubmittedRetry && activeOwner()
      && (profile.config.codexExecutable || process.env.KERNEL_CODEX_IMAGE_EXECUTABLE)
      && ["CODEX_MODEL_UNAVAILABLE", "CODEX_RUNTIME_UNAVAILABLE"].includes(recovered.error.code)) {
      const packingError = await packOriginalReferences();
      if (packingError) return { status: "blocked", jobId, ...packingError };
      const retry = await codexImageUnsubmittedRetry(context, request, options.probe);
      if (retry && activeOwner() && !inFlightJobIds.has(jobId) && !listProviderLeases().some(lease => lease.task_id === jobId)) {
        const queued = run(`UPDATE jobs SET status='queued',error_json=NULL,finished_at=NULL,progress=NULL
          WHERE id=? AND status='failed' AND attempt=? AND input_json=? AND profile_snapshot_json=?`,
          jobId, job.attempt, job.input_json, job.profile_snapshot_json);
        if (Number(queued.changes) === 1) return { status: "requeued", jobId, code: "CODEX_IMAGE_UNSUBMITTED_RUNTIME_RETRY",
          message: "原线程已确认在任何工具执行前失败；原任务已按明确配置的新运行时重新排队，保留原模型与输入。尚未取得图片，未记为恢复成功。" };
      }
    }
    // Keep the actual terminal cause visible instead of looping on an obsolete
    // pending label. CAS fences cancel/attempt changes during the read-only probe.
    run("UPDATE jobs SET error_json=? WHERE id=? AND status='failed' AND attempt=? AND error_json IS ?",
      toJson(recovered.error), jobId, job.attempt, job.error_json);
    return { status: ["CODEX_IMAGE_RECOVERY_PENDING", "CODEX_IMAGE_RECOVERY_IO_FAILED", "CODEX_IMAGE_RECOVERY_INVALID_FILE"].includes(recovered.error.code)
      ? "pending" : "blocked", jobId, ...recovered.error };
  }
  const applied = await finishSuccess(job, recovered.output, job.cost_micros, recovered.meta);
  const latest = get<JobRecord>("SELECT * FROM jobs WHERE id=?", jobId);
  return { status: !applied ? "stale" : latest?.status === "succeeded" ? "recovered" : "blocked", jobId,
    ...(!applied ? { code: "JOB_CHANGED_DURING_COLLECTION" } : fromJson<{ code?: string; message?: string }>(latest?.error_json, {})) };
}

type ReservedJob = { job: JobRecord; startedNow: boolean; lease?: ProviderLease };
let admissionBatch: Map<string, { version: string; rows: unknown[]; until?: number }> | undefined;
/** Share queue metadata only during one synchronous dispatch turn. Claims,
 * business ownership and provider/paid submission fences still read current
 * state. A claim or another connection's commit invalidates this tiny snapshot;
 * no cache survives the first await or an idle timer round. */
export function withJobAdmissionBatch<T>(work: () => T): T {
  const previous = admissionBatch;
  admissionBatch = new Map();
  try { return measureSyncWork("runner:admission-batch", work); }
  finally { admissionBatch = previous; }
}
function admissionRows(sql: string): JobRecord[] {
  if (!admissionBatch || db.isTransaction) return all<JobRecord>(sql);
  const version = databaseVersion(), hit = admissionBatch.get(sql);
  if (hit?.version === version) return hit.rows as JobRecord[];
  const rows = all<JobRecord>(sql);
  admissionBatch.set(sql, { version, rows });
  return rows;
}
function admissionLeaseRequests(): ReturnType<typeof listProviderLeaseRequests> {
  if (!admissionBatch || db.isTransaction) return listProviderLeaseRequests();
  const key = "provider-lease-waiters", hit = admissionBatch.get(key), version = databaseVersion();
  if (hit?.version === version && Date.now() < (hit.until ?? Infinity)) return hit.rows as ReturnType<typeof listProviderLeaseRequests>;
  // This call retains the original expired/paused/dead waiter cleanup. A claim
  // still performs its own fresh acquisition checks; only ordering metadata is
  // shared, and a deadline/commit invalidates it within this synchronous turn.
  const rows = listProviderLeaseRequests();
  admissionBatch.set(key, { version: databaseVersion(), rows, until: Math.min(Infinity, ...rows.map(row => row.expires_at)) });
  return rows;
}

/**
 * 同步完成任务占用，必须发生在第一个 await 之前。SQLite 的条件 UPDATE 让多个通道
 * 即使同时唤醒，也只有一个能把 queued 改成 running。
 */
const SUPERSEDED_CANCEL_REASON = '旧视频请求已被同镜头已优选的较新结果替代，原请求未提交';

/** Reconcile only a proven, never-started obsolete preparation. The package is
 * fenced first; if interrupted before the Job update, the same check resumes it. */
export function reconcileSupersededJimengJob(id: string): boolean {
  const task = getJimengBrowserTask(id);
  if (!task || !((task.state === 'awaiting_manual' && task.error?.startsWith('JIMENG_INPUT_SUPERSEDED:'))
    || (task.state === 'cancelled' && task.cancelReason === SUPERSEDED_CANCEL_REASON))) return false;
  const job = get<JobRecord>('SELECT * FROM jobs WHERE id=?', id);
  if (!job || job.status !== 'running' || job.capability !== 'video' || job.target_type !== 'shot'
    || job.remote_task_id !== id || job.output_json || job.cost_micros || inFlightJobIds.has(id)
    || fromJson<ProviderProfile | null>(job.profile_snapshot_json, null)?.adapter !== 'jimeng-browser'
    || listProviderLeases().some(lease => lease.task_id === id)
    || get('SELECT id FROM assets WHERE job_id=? LIMIT 1', id)) return false;
  if (task.id !== id || task.jobId !== id || task.version !== 2
    || task.automation.checkpoint !== 'task_created' || task.automation.stageAttempt !== 0
    || task.automation.uploadedReferenceCount !== 0 || task.automation.lease
    || task.automation.conversationWitness || task.automation.conversationWorkspace || task.automation.conversationLocator
    || task.automation.selectedModel || task.automation.modelAudit || task.automation.generationSettingsAudit
    || task.automation.promptHash || task.automation.workPageFingerprint || task.automation.interferenceDetectedAt
    || task.automation.preparationResumes?.length || task.automation.uploadRepair || task.automation.submissionRepair || task.uploadAudit
    || task.confirmationDecision || task.confirmationDecidedAt || task.conversationRenamedAt
    || task.submissionAttempt || task.submittedAt || task.boundRecord || task.resultSource
    || task.remoteUrl || task.remoteMediaUrl || task.resultPath || task.archivedPath
    || task.remoteProgressPercent != null || task.remoteProgressAt || task.resultDetectedAt
    || task.resultCollectionStartedAt || task.manualResolution) return false;
  if (existsSync(join(task.dataDir ?? ASSET_DIR, 'jimeng-browser', 'results', id))) return false;
  // A historical takeover is itself uncertain evidence even if its lease expired.
  if (get('SELECT id FROM jimeng_takeover_attempts WHERE task_id=? LIMIT 1', id)) return false;
  const replacement = get<{path:string; bytes:number}>(`SELECT a.path,a.bytes FROM jobs newer
    JOIN jobs older ON older.id=?
    JOIN assets a ON a.job_id=newer.id AND a.shot_id=older.target_id AND a.kind='video' AND a.selected=1
    WHERE newer.target_type='shot' AND newer.target_id=older.target_id AND newer.capability='video'
      AND newer.drama_id=older.drama_id AND newer.status='succeeded'
      AND (newer.created_at>older.created_at OR (newer.created_at=older.created_at AND newer.rowid>older.rowid))
    LIMIT 1`, id);
  if (!replacement || replacement.bytes <= 0) return false;
  try { if (!statSync(replacement.path).isFile() || statSync(replacement.path).size !== replacement.bytes) return false; }
  catch { return false; }
  if (task.state !== 'cancelled' && !cancelJimengBrowserTask(id, SUPERSEDED_CANCEL_REASON).ok) return false;
  return cancelReservedJimengJob(id).ok;
}

function reserveJob(lane?: WorkerLane): ReservedJob | undefined {
  const laneKey = lane ?? "all";
  // Requests for full local lanes cannot keep otherwise usable account seats reserved.
  const requests = admissionLeaseRequests();
  for (const request of requests) {
    if (request.task_kind !== "job" || request.process_id !== process.pid) continue;
    const waitingJob = get<JobRecord>("SELECT * FROM jobs WHERE id=?", request.task_id);
    if (waitingJob && (!laneHasCapacity(workerLaneForJob(waitingJob))
      || waitsForOriginalCodexImageRetry(waitingJob))) cancelProviderLeaseRequest(request.task_id);
  }
  const leaseSequence = new Map(admissionLeaseRequests().map((request) => [request.task_id, request.sequence]));
  const reserveQueued = (): ReservedJob | undefined => {
    const candidates = admissionRows("SELECT * FROM jobs WHERE status='queued' ORDER BY created_at,id")
      .filter((job) => !inFlightJobIds.has(job.id) && queuedBusinessOwnerReady(job) && laneHasCapacity(workerLaneForJob(job))).map((job) => {
        const profile = fromJson<ProviderProfile | null>(job.profile_snapshot_json, null);
        const workerLane = workerLaneForJob(job);
        const needsLease = !!profile && !!getAdapter(profile.adapter);
        return { id: job.id, group: needsLease ? providerAccountKey(profile!) : `lane:${workerLane}`,
          dramaId: job.drama_id, priority: job.priority ?? 0, prioritizedAt: job.prioritized_at,
          createdAt: job.created_at, leaseSequence: leaseSequence.get(job.id), job, profile, needsLease, workerLane };
      }).filter(candidate => !waitsForOriginalCodexImageRetry(candidate.job));
    // Compare ALL queued lanes within a shared account. Otherwise the first server timer
    // could refill its own lane every time and starve another drama's text/image work.
    for (const candidate of fairScheduler.heads(candidates)) {
      if (lane && candidate.workerLane !== lane) continue;
      const lease = candidate.needsLease
        ? tryAcquireProviderLease(candidate.profile!, { ownerId: `worker:${process.pid}`, taskId: candidate.id, taskKind: "job" }) : undefined;
      if (candidate.needsLease && !lease) continue;
      const claimed = run("UPDATE jobs SET status='running',started_at=?,finished_at=NULL,progress=NULL,attempt=attempt+1 WHERE id=? AND status='queued'",
        nowIso(), candidate.id);
      if (Number(claimed.changes) !== 1) { if (lease) releaseProviderLease(lease); continue; }
      const claimedJob = get<JobRecord>("SELECT * FROM jobs WHERE id=?", candidate.id);
      if (!claimedJob) { if (lease) releaseProviderLease(lease); continue; }
      inFlightJobIds.add(candidate.id); inFlightLanes.set(candidate.id, candidate.workerLane);
      fairScheduler.dispatched(candidate); fairScheduler.noteKind(laneKey, "queued");
      return { job: claimedJob, startedNow: true, lease: lease ?? undefined };
    }
    return undefined;
  };
  const reservePoll = (): ReservedJob | undefined => {
    const remoteJobs = admissionRows("SELECT * FROM jobs WHERE status='running' AND remote_task_id IS NOT NULL ORDER BY started_at,id");
    const running = remoteJobs.filter(job => {
      // Lanes are disjoint. Do the expensive per-job reconciliation only on
      // the lane that can actually poll this job; otherwise all 18 lanes
      // re-inspect the same browser tasks on every scheduler pass.
      if (lane && workerLaneForJob(job) !== lane) return false;
      if (reconcileJimengPlatformFailure(job.id)) return false;
      const profile = fromJson<ProviderProfile | null>(job.profile_snapshot_json, null);
      if (profile?.adapter !== 'jimeng-browser' || job.remote_task_id !== job.id) return true;
      let task = getJimengBrowserTask(job.id);
      if (task && !inFlightJobIds.has(job.id) && suspendObsoleteJimengPreparation(job.id)) task = getJimengBrowserTask(job.id);
      if (task && reconcileSupersededJimengJob(job.id)) return false;
      // awaiting_browser is a persistent browser-queue wait, not a remote
      // execution to poll. The dedicated takeover pump owns it; treating it
      // as pollable here makes every lane tick scan all queued tasks (and
      // re-run their owner/lease checks), stealing CPU without doing work.
      // Keeping it running in the DB also preserves its FIFO place.
      if (task && task.state === "awaiting_browser") {
        cancelProviderLeaseRequest(job.id);
        return false;
      }
      if (task && job.capability === 'video' && job.target_type === 'shot'
        && businessOwnerDisposition(job) === 'runnable' && !inFlightJobIds.has(job.id)
        && !listProviderLeases().some(lease => lease.task_id === job.id)
        && (repairJimengUploadPreparation(job.id) || repairJimengSubmissionPreparation(job.id))) task = getJimengBrowserTask(job.id);
      if (task && isJimengPollingDormant(task)) {
        cancelProviderLeaseRequest(job.id);
        return false;
      }
      return true;
    });
    const runningIds = new Set(running.map((job) => job.id));
    for (const id of asyncPollAt.keys()) if (!runningIds.has(id)) asyncPollAt.delete(id);
    const candidates = running.filter((job) => !inFlightJobIds.has(job.id) && laneHasCapacity(workerLaneForJob(job)) && (!lane || workerLaneForJob(job) === lane))
      .map((job) => ({ id: job.id, group: `poll:${workerLaneForJob(job)}`, dramaId: job.drama_id,
        priority: 0, prioritizedAt: null, leaseSequence: leaseSequence.get(job.id),
        createdAt: asyncPollAt.has(job.id) ? new Date(asyncPollAt.get(job.id)!).toISOString() : job.started_at ?? job.created_at, job }));
    for (const candidate of fairScheduler.heads(candidates)) {
      const profile = fromJson<ProviderProfile | null>(candidate.job.profile_snapshot_json, null);
      const lease = profile ? tryAcquireProviderLease(profile, { ownerId: `worker:${process.pid}`, taskId: candidate.id, taskKind: "job" }) : undefined;
      if (profile && !lease) continue;
      inFlightJobIds.add(candidate.id); inFlightLanes.set(candidate.id, workerLaneForJob(candidate.job)); asyncPollAt.set(candidate.id, Date.now());
      fairScheduler.dispatched(candidate); fairScheduler.noteKind(laneKey, "poll");
      return { job: candidate.job, startedNow: false, lease: lease ?? undefined };
    }
    return undefined;
  };
  // Alternate admission and collection while both have work. Neither an endless queue
  // nor a long-running remote task may permanently block the other half.
  return fairScheduler.prefersPoll(laneKey) ? reservePoll() ?? reserveQueued() : reserveQueued() ?? reservePoll();
}

/**
 * 服务重启后，同步任务对应的 Promise 已经不存在。把它们重新排队；已经拿到
 * remote_task_id 的外部异步任务则保留 running，继续轮询而不是重复提交。
 */
export function recoverInterruptedLocalJobs(): number {
  recoverDeadProviderLeases();
  const owned = new Set(listProviderLeases().map((lease) => lease.task_id));
  let recovered = 0;
  for (const job of all<{ id: string }>("SELECT id FROM jobs WHERE status='running' AND remote_task_id IS NULL")) {
    if (owned.has(job.id) || inFlightJobIds.has(job.id)) continue;
    recovered += Number(run("UPDATE jobs SET status='queued', started_at=NULL, progress=NULL WHERE id=? AND status='running' AND remote_task_id IS NULL", job.id).changes);
  }
  return recovered;
}

function isAutomaticBusinessRetry(request: WorkerRequest): boolean {
  return businessRetryFor(request.options as Record<string, unknown> | undefined) !== null;
}

/**
 * 清理由旧版并发轮询留下、尚未开始的完全相同自动修正任务。
 * 只碰 queued + 自动修正 + input_json 完全相同的记录；正常重做和已执行历史都保留。
 */
export function pruneQueuedDuplicateAutoRetries(): number {
  const rows = all<JobRecord>("SELECT * FROM jobs ORDER BY created_at ASC");
  const seen = new Set<string>();
  let removed = 0;
  for (const row of rows) {
    const request = fromJson<WorkerRequest>(row.input_json, { prompt: "" });
    if (!isAutomaticBusinessRetry(request)) continue;
    const key = [row.capability, row.profile_id, row.target_type, row.target_id, row.input_json].join("\u0000");
    if (!seen.has(key)) {
      seen.add(key);
      continue;
    }
    if (row.status !== "queued") continue;
    const deleted = run("DELETE FROM jobs WHERE id=? AND status='queued'", row.id);
    removed += Number(deleted.changes);
  }
  return removed;
}

/**
 * 推进一个任务。同步供应商一步跑完；异步供应商先提交、后续 tick 轮询。
 * 由 server 里的定时器周期性调用，因此不依赖任何外部 worker 来"领任务"。
 */
export async function tick(
  log: (m: string, e?: unknown) => void = () => {},
  lane?: WorkerLane,
  options: { originalImageThreadProbe?: CodexThreadProbe } = {},
): Promise<TickResult> {
  const reserved = measureSyncWork("runner:admission", () => reserveJob(lane));
  if (!reserved) return { did: false, reason: lane ? `${WORKER_LANE_LABELS[lane]}没有待推进的任务` : "没有待推进的任务" };

  const { job, startedNow, lease } = reserved;
  const heartbeat = lease ? setInterval(() => renewProviderLease(lease), 5_000) : undefined;
  heartbeat?.unref();
  let disposeContext = () => {};
  try {
    // 执行前再核对一次，保护旧版本遗留的未提交任务；已提交任务仍回收原结果，不重投。
    if (startedNow && job.target_type === "asset-item" && job.capability === "image") {
      const item = getAssetItem(job.target_id);
      const gate = item && checkAssetBriefForGeneration(item);
      if (!gate || !gate.ok) {
        const message = gate ? gate.error : "资产条目不存在";
        failJob(job, gate ? "ASSET_BRIEF_APPROVAL_REQUIRED" : "ITEM_NOT_FOUND", message);
        return { did: true, jobId: job.id, status: "failed", detail: message };
      }
    }
    const profile = fromJson<ProviderProfile | null>(job.profile_snapshot_json, null);
    if (!profile) {
      failJob(job, "PROFILE_SNAPSHOT_MISSING", "任务里的组合快照损坏，无法复现当时的接入方式");
      return { did: true, jobId: job.id, status: "failed", detail: "组合快照损坏" };
    }
    const adapter = getAdapter(profile.adapter);
    if (startedNow && (profile.capability === "text" || profile.capability === "image")) {
      const mode = automationModeForDramaId(job.drama_id);
      if (!profileAllowedForMode(mode, profile.capability, profile)) {
        failJob(job, "AUTOMATION_MODE_CHANGED", `项目已切换到 ${mode === "codex" ? "Codex 纯血" : mode === "gemini" ? "Gemini纯血" : "DeepSeek 模式"}，该任务使用的 ${profile.label} 已不再属于当前通道组合。`);
        return { did: true, jobId: job.id, status: "failed", detail: "运行模式已变更" };
      }
    }
    if (!adapter) {
      failJob(job, "ADAPTER_NOT_FOUND", `找不到适配器 ${profile.adapter}`);
      return { did: true, jobId: job.id, status: "failed", detail: "适配器缺失" };
    }

    let request = fromJson<WorkerRequest>(job.input_json, { prompt: "" });
    if (job.target_type === "asset-item" && request.options?.assetBriefTask === true) {
      const issue = assetBriefFeedbackIssue(job.target_id, request.options.assetBriefFeedbackSignature, request.prompt);
      if (issue) {
        failJob(job, issue.code, issue.message);
        return { did: true, jobId: job.id, status: "failed", detail: issue.message };
      }
    }
    const contextHandle = makeContext(profile, job.id, job.attempt, job.drama_id!, log);
    const ctx = contextHandle.context;
    disposeContext = contextHandle.dispose;
    if (startedNow) {
      if (!currentAttempt(job)) return tickStatus(job);
      if ((profile.capability === "image" || profile.capability === "video") && (request.referenceImages?.length ?? 0) > 0) {
        const packed = await packReferenceBundle(request, profile, projectAssetDir(job.drama_id!));
        if (!currentAttempt(job)) return tickStatus(job);
        if (!packed.ok) { failJob(job, packed.error.code, packed.error.message); return tickStatus(job); }
        request = packed.request;
      }
      if (
        profile.capability === "video"
        && request.options?.faceGridPreprocess === true
        && !isJimengVideoAdapter(profile.adapter)
        && profile.config.faceGridPreprocess !== false
      ) {
        const preprocessed = await applyFaceGridPreprocess(job, request, log, ctx.signal);
        if (!currentAttempt(job)) return tickStatus(job);
        if (!preprocessed.ok) {
          failJob(job, preprocessed.error.code, preprocessed.error.message);
          return { did: true, jobId: job.id, status: "failed", detail: preprocessed.error.message };
        }
        request = preprocessed.request;
      }
      const prepared = await prepareRequest(adapter, request, log, ctx.signal);
      if (!currentAttempt(job)) return tickStatus(job);
      if (!prepared.ok) {
        failJob(job, prepared.error.code, prepared.error.message);
        return { did: true, jobId: job.id, status: "failed", detail: prepared.error.message };
      }
      request = prepared.request;
    }
    const estimated = adapter.estimate?.(profile, request)?.micros ?? job.cost_micros;

    if (startedNow) {
      if (!canSubmitForBusinessOwner(job)) return tickStatus(job);
      if (profile.adapter === "codex-image-agent" && fromJson<{code?:string}>(job.error_json, {}).code === "CODEX_IMAGE_RATE_LIMITED") {
        const issue = await codexImageRetrySourceIssue(job, request);
        if (issue || ctx.signal.aborted || !sameRateLimitJob(job) || businessOwnerDisposition(job) !== "runnable") {
          if (issue?.code === "CODEX_IMAGE_RETRY_SOURCE_UNPROVEN" && !ctx.signal.aborted && sameRateLimitJob(job)
            && businessOwnerDisposition(job) === "runnable") {
            const original = fromJson<JobFailure>(job.error_json, { code: "CODEX_IMAGE_RATE_LIMITED", message: "" });
            failJob(job, { ...original, retryable: false, recovery: sourceUnproven() });
          } else failJob(job, "CODEX_IMAGE_RETRY_SOURCE_CHANGED", "原任务的输入、优选或所属检查点已改变；已停止旧任务的重试。");
          return tickStatus(job);
        }
      }
      if (adapter.execution === "sync" && adapter.run) {
        const result = await (lease ? withProviderLeaseContext(lease, () => adapter.run!(ctx, request)) : adapter.run(ctx, request));
        if (result.ok) {
          await finishSuccess(job, result.output, estimated, result.meta);
          const completed = tickStatus(job);
          if (completed.did && completed.status === "succeeded") log(`任务完成 ${job.id}`, { profile: profile.id });
          return completed;
        }
        if (profile.adapter === "codex-image-agent"
          && ["CODEX_IMAGE_RATE_LIMITED", "CODEX_IMAGE_RATE_LIMIT_EXHAUSTED"].includes(result.error.code)) {
          const retry = await queueCodexImageRateLimitRetry(job, ctx, request, options.originalImageThreadProbe);
          if (retry.status !== "requeued" && retry.code !== "CODEX_IMAGE_RATE_LIMIT_EXHAUSTED")
            failJob(job, retry.recovery?.code === "SOURCE_UNPROVEN"
              ? { ...result.error, retryable: false, recovery: sourceUnproven() }
              : { ...result.error, code: retry.code ?? result.error.code, message: retry.message ?? result.error.message });
          return tickStatus(job, retry.message);
        }
        failJob(job, result.error);
        return tickStatus(job, result.error.message);
      }

      if (adapter.execution === "async-poll" && adapter.submit) {
        const submitted = await (lease ? withProviderLeaseContext(lease, () => adapter.submit!(ctx, request)) : adapter.submit(ctx, request));
        if (!submitted.ok) {
          failJob(job, submitted.error);
          return tickStatus(job, submitted.error.message);
        }
        // A submit accepted just before cancellation must retain its receipt, without
        // resurrecting the cancelled job. A late previous attempt cannot replace a newer receipt.
        run(
          "UPDATE jobs SET remote_task_id=?, progress=CASE WHEN status='running' THEN 0 ELSE progress END WHERE id=? AND attempt=? AND remote_task_id IS NULL",
          submitted.output.taskId,
          job.id,
          job.attempt,
        );
        return tickStatus(job, `已提交 ${submitted.output.taskId}`);
      }

      failJob(job, "UNSUPPORTED_EXECUTION", `适配器 ${adapter.id} 不支持 ${adapter.execution}`);
      return { did: true, jobId: job.id, status: "failed", detail: "执行形态不受支持" };
    }

    // running + 异步：轮询
    if (adapter.execution === "async-poll" && adapter.poll && job.remote_task_id) {
      const polled = await (lease ? withProviderLeaseContext(lease, () => adapter.poll!(ctx, job.remote_task_id!)) : adapter.poll(ctx, job.remote_task_id));
      if (!polled.ok) {
        failJob(job, polled.error);
        return tickStatus(job, polled.error.message);
      }
      if (!polled.output.done) {
        run("UPDATE jobs SET progress=? WHERE id=? AND status='running' AND attempt=?", polled.output.progress ?? job.progress ?? 0, job.id, job.attempt);
        return tickStatus(job, "仍在生成中");
      }
      const out = polled.output.output!;
      await finishSuccess(job, out, estimated, { ...polled.meta, ...(polled.output.raw ? {} : {}) });
      const completed = tickStatus(job);
      if (completed.did && completed.status === "succeeded") log(`任务完成 ${job.id}`, { profile: profile.id });
      return completed;
    }

    failJob(job, "UNSUPPORTED_EXECUTION", `适配器 ${adapter.id} 无法继续推进`);
    return { did: true, jobId: job.id, status: "failed", detail: "执行形态不受支持" };
  } catch (error) {
    failJob(job, "RUNNER_ERROR", String(error));
    return tickStatus(job, String(error));
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (lease) releaseProviderLease(lease);
    disposeContext();
    inFlightJobIds.delete(job.id);
    inFlightLanes.delete(job.id);
  }
}

export type JobListScope = "all" | "active" | "completed";

export function listJobs(limit = 50, targetId?: string, scope: JobListScope = "all", dramaId?: string, view: "full" | "summary" = "full", before?: { time: string; id: string }): PublicJob[] {
  // 任务中心需要把进行中和历史完成记录分开取数。若只按 created_at 截取一个全局窗口，
  // 大批新建的排队任务会把“刚刚完成、但创建较早”的长耗时视频挤出完成列表。
  const query = jobListQuery({limit,targetId,scope,dramaId,summary:view === "summary",before});
  const rows = all<JobRecord>(query.sql, ...query.params).map(row => view === "summary" ? normalizeListRow(row) : row);
  const context: PublicJobListContext = { dramaTitles: new Map(), targetLabels: new Map(), retryCandidates: [] };
  if (!rows.length) return [];
  const placeholders = (ids: string[]) => ids.map(() => "?").join(",");
  const idsFor = (type: string) => [...new Set(rows.filter(row => row.target_type === type).map(row => row.target_id))];
  // Batch lightweight labels, never getDrama()/getShot(): those parse full contracts/specs and create directories.
  const dramas = [...new Set(rows.map(row => row.drama_id).filter((id): id is string => Boolean(id)))];
  if (dramas.length) for (const row of all<{id:string;title:string}>(`SELECT id,title FROM dramas WHERE id IN (${placeholders(dramas)})`, ...dramas)) context.dramaTitles.set(row.id,row.title);
  const shots = idsFor("shot");
  if (shots.length) for (const row of all<{id:string;code:string;title:string;ord:number;episode_title:string;drama_title:string}>(
    `SELECT s.id,s.code,s.title,e.ord,e.title AS episode_title,d.title AS drama_title
      FROM shots s JOIN episodes e ON e.id=s.episode_id LEFT JOIN dramas d ON d.id=e.drama_id WHERE s.id IN (${placeholders(shots)})`, ...shots)) {
    context.targetLabels.set(`shot:${row.id}`, [row.drama_title, `E${String(row.ord).padStart(2,"0")} ${row.episode_title}`, `${row.code} ${row.title}`.trim()].filter(Boolean).join(" · "));
  }
  const episodes = idsFor("episode");
  if (episodes.length) for (const row of all<{id:string;code:string;title:string;drama_title:string}>(
    `SELECT e.id,e.code,e.title,d.title AS drama_title FROM episodes e LEFT JOIN dramas d ON d.id=e.drama_id WHERE e.id IN (${placeholders(episodes)})`, ...episodes)) {
    context.targetLabels.set(`episode:${row.id}`, [row.drama_title, `${row.code} ${row.title}`].filter(Boolean).join(" · "));
  }
  const items = idsFor("asset-item");
  if (items.length) for (const row of all<{id:string;entity_name:string;title:string;uid:string;drama_title:string}>(
    `SELECT i.id,i.entity_name,i.title,i.uid,d.title AS drama_title FROM asset_items i LEFT JOIN dramas d ON d.id=i.drama_id WHERE i.id IN (${placeholders(items)})`, ...items)) {
    context.targetLabels.set(`asset-item:${row.id}`, [row.drama_title,row.entity_name,row.title,row.uid].filter(Boolean).join(" · "));
  }
  const retryTargets = [...new Set(rows.filter(row => {
    const options = fromJson<WorkerRequest>(row.input_json,{prompt:""}).options as Record<string,unknown> | undefined;
    return typeof options?.retryOfJobId !== "string" && businessRetryFor(options);
  }).map(row => row.target_id))];
  if (retryTargets.length) context.retryCandidates = all<JobRecord>(
    `SELECT ${JOB_LIST_PROJECTION} FROM jobs WHERE target_id IN (${placeholders(retryTargets)}) ORDER BY created_at DESC`, ...retryTargets).map(normalizeListRow);
  return rows.map(row => publicJob(row, context));
}

export function getJob(id: string): PublicJob | undefined {
  const row = get<JobRecord>("SELECT * FROM jobs WHERE id=?", id);
  return row ? publicJob(row) : undefined;
}

export type CompleteJimengJobManuallyResult =
  | { ok: true; job: PublicJob }
  | { ok: false; reason: "not_found" | "not_running" | "wrong_job" | "asset_invalid"; job?: PublicJob };

/**
 * 将已经人工回传并优选的视频作为网页自动化 Job 的最终产物。
 *
 * 这里不复制文件、不新建素材，只把原 Job 指向已有 asset。条件 UPDATE 防止后台轮询
 * 与人工确认同时发生时重复完成；同一 asset 的重复确认是幂等的。
 */
export function completeJimengJobWithExistingAsset(
  jobId: string,
  assetId: string,
): CompleteJimengJobManuallyResult {
  const before = get<JobRecord>("SELECT * FROM jobs WHERE id=?", jobId);
  if (!before) return { ok: false, reason: "not_found" };
  const publicBefore = publicJob(before);
  const asset = getAsset(assetId);
  if (
    before.capability !== "video"
    || before.target_type !== "shot"
    || publicBefore.adapter !== "jimeng-browser"
  ) {
    return { ok: false, reason: "wrong_job", job: publicBefore };
  }
  if (
    !asset
    || asset.kind !== "video"
    || asset.shotId !== before.target_id
    || !asset.selected
    || asset.bytes < 1_024
    || !asset.path
    || !existsSync(asset.path)
  ) {
    return { ok: false, reason: "asset_invalid", job: publicBefore };
  }

  const existingOutput = fromJson<(SyncOutput & { assetId?: string }) | null>(before.output_json, null);
  if (before.status === "succeeded" && existingOutput?.assetId === asset.id) {
    return { ok: true, job: publicBefore };
  }
  // 失败/排队中的任务也允许人工结案：人工已经把可用视频回传并设为优选时，
  // 应当能把这条即梦任务正常收尾，而不是永远停在 failed。
  if (!["running", "failed", "queued"].includes(before.status)) {
    return { ok: false, reason: "not_running", job: publicBefore };
  }

  const finishedAt = nowIso();
  const output = {
    kind: "file" as const,
    path: asset.path,
    mime: asset.mime,
    bytes: asset.bytes,
    width: asset.width ?? undefined,
    height: asset.height ?? undefined,
    durationMs: asset.durationMs ?? undefined,
    assetId: asset.id,
    raw: {
      manualResolution: true,
      source: "selected-shot-video",
      resolvedAt: finishedAt,
    },
  };
  const changed = run(
    "UPDATE jobs SET status='succeeded', output_json=?, error_json=NULL, finished_at=?, progress=1 WHERE id=? AND status IN ('running','failed','queued')",
    toJson(output),
    finishedAt,
    before.id,
  );
  const after = get<JobRecord>("SELECT * FROM jobs WHERE id=?", before.id);
  if (!after) return { ok: false, reason: "not_found" };
  if (Number(changed.changes) !== 1) {
    const currentOutput = fromJson<(SyncOutput & { assetId?: string }) | null>(after.output_json, null);
    return after.status === "succeeded" && currentOutput?.assetId === asset.id
      ? { ok: true, job: publicJob(after) }
      : { ok: false, reason: "not_running", job: publicJob(after) };
  }
  return { ok: true, job: publicJob(after) };
}

export type CancelQueuedJobResult =
  | { ok: true; job: PublicJob }
  | { ok: false; reason: "not_found" | "not_queued"; job?: PublicJob };

/**
 * 只取消还没有被执行器占用的任务。条件 UPDATE 与 reserveJob 使用相同的 queued
 * 前置条件，因此点击取消与后台取任务即使紧邻发生，也不会出现“已执行又显示取消”。
 */
export function cancelQueuedJob(id: string): CancelQueuedJobResult {
  const before = get<JobRecord>("SELECT * FROM jobs WHERE id=?", id);
  if (!before) return { ok: false, reason: "not_found" };
  if (before.status !== "queued") return { ok: false, reason: "not_queued", job: publicJob(before) };
  const cancelledAt = nowIso();
  const result = run(
    "UPDATE jobs SET status='cancelled', progress=NULL, cost_micros=CASE WHEN attempt=0 THEN 0 ELSE cost_micros END, finished_at=? WHERE id=? AND status='queued'",
    cancelledAt,
    id,
  );
  const after = get<JobRecord>("SELECT * FROM jobs WHERE id=?", id);
  if (!after) return { ok: false, reason: "not_found" };
  if (Number(result.changes) !== 1) return { ok: false, reason: "not_queued", job: publicJob(after) };
  cancelProviderLeaseRequest(id);
  return { ok: true, job: publicJob(after) };
}

/**
 * 网页适配器提交任务包后，内核 Job 已被 reserve 为 running，但网页尚未接管时仍是业务排队态。
 * 调用方必须先核对公开 Job 的适配器，并用即梦任务包状态确认尚未开始；这里再用 status 条件更新避免误取消。
 */
export function cancelReservedJimengJob(id: string): CancelQueuedJobResult {
  const before = get<JobRecord>("SELECT * FROM jobs WHERE id=?", id);
  if (!before) return { ok: false, reason: "not_found" };
  if (before.status !== "running") {
    return { ok: false, reason: "not_queued", job: publicJob(before) };
  }
  const cancelledAt = nowIso();
  const result = run(
    "UPDATE jobs SET status='cancelled', progress=NULL, cost_micros=0, finished_at=? WHERE id=? AND status='running'",
    cancelledAt,
    id,
  );
  const after = get<JobRecord>("SELECT * FROM jobs WHERE id=?", id);
  if (!after) return { ok: false, reason: "not_found" };
  if (Number(result.changes) !== 1) return { ok: false, reason: "not_queued", job: publicJob(after) };
  cancelProviderLeaseRequest(id);
  return { ok: true, job: publicJob(after) };
}

export type PrioritizeQueuedJobResult =
  | { ok: true; job: PublicJob }
  | { ok: false; reason: "not_found" | "not_queued"; job?: PublicJob };

/** 置顶仅对 queued 生效；与 reserveJob 使用相同条件，避免已经开跑后仍显示提权成功。 */
export function prioritizeQueuedJob(id: string, pinned: boolean): PrioritizeQueuedJobResult {
  const before = get<JobRecord>("SELECT * FROM jobs WHERE id=?", id);
  if (!before) return { ok: false, reason: "not_found" };
  if (before.status !== "queued") return { ok: false, reason: "not_queued", job: publicJob(before) };
  const changed = run(
    "UPDATE jobs SET priority=?, prioritized_at=? WHERE id=? AND status='queued'",
    pinned ? 1 : 0,
    pinned ? nowIso() : null,
    id,
  );
  const after = get<JobRecord>("SELECT * FROM jobs WHERE id=?", id);
  if (!after) return { ok: false, reason: "not_found" };
  if (Number(changed.changes) !== 1) return { ok: false, reason: "not_queued", job: publicJob(after) };
  return { ok: true, job: publicJob(after) };
}

/**
 * 只给内核业务端读取任务原始请求。对外仍只暴露 PublicJob，避免把提示词或参考路径
 * 直接下发到浏览器。
 */
export function getJobExecution(id: string): { job: PublicJob; request: WorkerRequest } | undefined {
  const row = get<JobRecord>("SELECT * FROM jobs WHERE id=?", id);
  if (!row) return undefined;
  return { job: publicJob(row), request: fromJson<WorkerRequest>(row.input_json, { prompt: "" }) };
}
