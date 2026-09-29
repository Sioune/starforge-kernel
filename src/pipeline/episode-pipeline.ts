import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { all, fromJson, get, newId, nowIso, run, toJson } from "../db.ts";
import { getAsset, getDrama, getEpisode, getShot, listShots, selectAsset, selectedAssets, updateShot, type Shot } from "../domain.ts";
import { cancelQueuedJob } from "../engine/runner.ts";
import { createJob, getJobExecution } from "../engine/runner.ts";
import { getProfile } from "../providers/registry.ts";
import { getJimengBrowserTask, normalizeJimengBrowserModel } from "../providers/adapters/jimeng-browser.ts";
import { existingVideoJob, reconcileVideoResult, supersedeQueuedVideoJobs, videoCandidateIssue, type VideoRecoveryCheckpoint } from "./video-result-recovery.ts";
import {
  approveAssetDesignBrief,
  assetBriefFeedbackIssue,
  assetPreparationWorkflow,
  composeAssetDesignFeedback,
  getAssetItem,
  listAssetItems,
  listAssetsByItem,
  listRejections,
} from "../assets/asset-items.ts";
import { addShotAssetRef, listShotAssetRefs } from "../assets/shot-refs.ts";
import { hasVisibleCharacterMention } from "../assets/character-mentions.ts";
import {
  autoTrimAssembly,
  createAssemblyFromEpisode,
  getAssembly,
  getAssemblyRender,
  queueAssemblyRender,
  resyncAssembly,
  runQc,
  saveAssembly,
} from "../assembly/assembly.ts";
import { runSafeAssemblyDirector } from "../assembly/advisor.ts";
import { getVideoIdentityQc, runVideoIdentityQc } from "../shots/video-identity-qc.ts";
import { getKeyframeImageQc, keyframeQcAccepted, runKeyframeImageQc } from "../shots/keyframe-image-qc.ts";
import { episodeSceneContinuityPlan, sceneRelation } from "../shots/scene-continuity.ts";
import { inspectKeyframeReadiness } from "../shots/keyframe-readiness.ts";
import { inspectPropContinuity, propAssetPreparationIssue } from "../shots/prop-continuity.ts";
import { planShotReferences } from "../shots/reference-plan.ts";
import { panelsFromKeyframePrompt } from "../shots/keyframe-panels.ts";
import { buildCompositeKeyframePrompt, keyframeSubtitleInstructionIssue, KEYFRAME_PROMPT_OUTPUT_SCHEMA, parseShotPromptOutput, prepareShotPromptRequest } from "../shots/prompt-writer.ts";
import { isSelfHarmExecutionImageRefusal } from "../providers/image-safety-refusal.ts";
import { currentSafetyAdaptation, directHarmPresentationIssue, IMAGE_SAFETY_CATEGORY, MAX_IMAGE_SAFETY_ADAPTATIONS,
  parseSafetyAdaptation, SAFETY_ADAPTATION_SCHEMA, safetyAdaptationInstructions, safetyAdaptationPatch,
  safetyPresentationGuard } from "../shots/image-safety-adaptation.ts";
import { activeVideoFeedback, videoFeedbackContext, videoPromptReadiness, videoSourceSignature, videoStory } from "../shots/video-prompt-contract.ts";
import { runAutoReview, type AutoReviewResult } from "../workflow/auto-review.ts";
import { videoPromptAuditTask } from "../shots/video-prompt-audit.ts";
import { recoverVideoPromptJob, videoPromptTransportFailure, videoPromptWorkflowId } from "./video-prompt-recovery.ts";
import { AUTOMATION_MODE_DEFAULTS, modeAllowsAdapter, resolveAutomationMode, type AutomationMode } from "../shared/automation-mode.ts";
import {
  generateAssemblySubtitles,
  getAssemblySubtitleTrack,
  queueAssemblySubtitleRender,
} from "../assembly/subtitles.ts";
import { ensureCharacterLabels } from "../assembly/character-labels.ts";
import {
  getRecapSegment,
  queueRecapRender,
  recapPlan,
  type RecapKind,
} from "../assembly/recap.ts";
import { assemblyBgmInfo } from "../assembly/feature-bgm.ts";
import {
  normalizePipelineExecutionMode,
  keyframePolicyWithoutVisualReview,
  shouldStopAtKeyframeGate,
  type PipelineExecutionMode,
  type PipelineRunScope,
} from "../shared/pipeline-mode.ts";

export type EpisodePipelineStatus = "running" | "paused" | "attention" | "completed" | "cancelled";
export type EpisodePipelineResetMode = "current-shots" | "from-script";
export type EpisodePipelineStage =
  | "resplit"
  | "mount-assets"
  | "prepare-assets"
  | "write-keyframe-prompts"
  | "generate-keyframes"
  | "keyframe-review"
  | "write-video-prompts"
  | "generate-videos"
  | "create-assembly"
  | "technical-trim"
  | "director-review"
  | "assembly-qc"
  | "assembly-package"
  | "render-master"
  | "generate-subtitles"
  | "render-subtitles"
  | "delivery-qc"
  | "completed";

export type EpisodePipelineConfig = {
  /** 启动时锁定；运行中的自动化不会跨模式混用供应商。 */
  automationMode?: AutomationMode;
  /** continue=继承现有分镜；rebuild=明确忽略并重新拆分。 */
  resplitPolicy?: "continue" | "rebuild";
  /** 一站到底，或在全镜关键帧出齐后暂停等待人工确认。 */
  executionMode?: PipelineExecutionMode;
  /** production=完整制作；assembly=只重跑可重复总装链。 */
  runScope?: PipelineRunScope;
  textProfileId: string;
  imageProfileId: string;
  videoProfileId: string;
  jimengModel: "Seedance 2.0 mini" | "Seedance 2.5" | "Seedance 2.5 (样片模式)";
  minSeconds: number;
  maxSeconds: number;
  targetSeconds: number;
  narrativeEnhancement: true;
  autoApproveAssets: true;
  finishTarget: "subtitled-final";
  assemblyMode: "safe-auto";
  autoSubtitles: true;
  /** 分段模式可显式开启；一站到底始终直接优选生成视频，不执行视频 QC。 */
  videoIdentityQcEnabled?: boolean;
  /** 自动审核总开关，默认开启。 */
  autoReviewEnabled?: boolean;
  /** 自动审核组合；留空时文本审核跟随 textProfileId，图片审核需要 Codex 本机组合。 */
  reviewProfileId?: string;
  /** 独立总装和一站到底总装都会执行的交付包装能力。 */
  includeRecap?: boolean;
  includePreview?: boolean;
  includeBgm?: boolean;
  includeCharacterLabels?: boolean;
};

export type EpisodePipelineResumeOptions = Partial<Pick<EpisodePipelineConfig,
  "executionMode" | "textProfileId" | "imageProfileId" | "videoProfileId" | "jimengModel">>;

type AssetPhase = "brief" | "image" | "done";
type PipelineResumeAudit = {
  scannedAt: string;
  mode: "fresh" | "continue";
  entryStage: EpisodePipelineStage;
  preserved: string[];
  missing: string[];
  counts: {
    shots: number;
    referencedShots: number;
    approvedAssets: number;
    referencedAssets: number;
    keyframePrompts: number;
    keyframes: number;
    videoPrompts: number;
    videos: number;
  };
};
type PipelineState = {
  videoPromptRepairs?: Record<string, { sourceSignature: string; attempts: number; feedback: string }>;
  videoPromptWorkflows?: Record<string, { id: string; jobId?: string; phase: "writing" | "audit" | "saving" }>;
  videoPromptTransportRetry?: { attempts: number; retryAt: string; code: string; message: string };
  activeAction?: string;
  activeTargetId?: string;
  /** 视频已生成但尚未通过人物身份 QC 时的候选产物。 */
  pendingVideoIdentityQcAssetId?: string;
  /** 原视频任务回收的持久化检查点，绝不用于重新提交生成。 */
  videoRecovery?: VideoRecoveryCheckpoint;
  videoSelectionRetryAt?: string;
  assetPhases?: Record<string, AssetPhase>;
  /** 生成前发现已挂载资产失效时，补齐后回到原检查点，不重拆、不重做已有成果。 */
  assetRepair?: { returnStage: "generate-keyframes" | "generate-videos"; shotId: string; itemIds: string[]; requestedAt: string };
  assemblyId?: string;
  directorRunKey?: string;
  directorApplied?: number;
  directorSkipped?: number;
  directorWarnings?: Array<{ shotCode: string; action: string; instruction: string; reason: string;
    status: "applied-risk" | "regenerating" | "regenerated" | "failed" | "unresolved";
    originalAssetId?: string; newAssetId?: string }>;
  directorRegeneration?: {
    tasks: Array<{ shotId: string; shotCode: string; instructions: string[]; originalAssetId: string }>;
    index: number;
  };
  directorReview?: {
    assemblyId: string;
    runKey: string;
    edlHash: string;
    pending: Array<{ id: string; action: string; shotCode: string; instruction: string; reason: string }>;
    decisions: Record<string, { choice: "keep"; note: string; decidedAt: string }>;
  };
  masterRenderId?: string;
  subtitleTrackId?: string;
  deliveryQc?: {
    checkedAt: string;
    masterReady: boolean;
    subtitleReady: boolean;
    subtitleStale: boolean;
  };
  completionTarget?: "keyframes" | "videos" | "subtitled-final";
  /** DeepSeek 无视觉审核时保留候选，等关键帧闸门人工选择。 */
  keyframeCandidates?: Record<string, string>;
  /** QC 技术故障只重试同一张已落盘候选，不重新付费生图。 */
  keyframeQcRetryAt?: string;
  keyframeHardFailure?: { shotId: string; category: string; consecutive: number; remediationSignature?: string };
  keyframeRemediationAttempts?: Record<string, { inputSignature: string; attempts: number; lastError?: string }>;
  keyframeSafetyAttempts?: Record<string, { attempts: number; lastError?: string; requiresHuman?: boolean }>;
  keyframeRemediationJob?: { shotId: string; inputSignature: string; jobId: string; kind?: "safety" };
  /** 付费前冲突或硬门禁失败的逐镜隔离项；不代表该镜通过或阶段完成。 */
  keyframeBlocks?: Record<string, { shotId: string; shotCode: string; category: string; reason: string;
    inputSignature: string; blockedAt: string; candidateAssetId?: string; sourceJobId?: string }>;
  propContinuityBlocks?: Record<string, { shotId: string; shotCode: string; reason: string; propNames: string[] }>;
  packaging?: {
    preparedAt: string;
    segmentIds: Partial<Record<RecapKind, string>>;
    skipped: string[];
    characterLabelsCreated: number;
    bgmIncluded: boolean;
  };
  resumeAudit?: PipelineResumeAudit;
  retryAttempts?: Record<string, { attempts: number; stage: string; action: string; targetId: string; code: string; message: string; updatedAt: string }>;
  stageRetryAttempts?: Record<string, number>;
  skippedTasks?: Record<string, { targetId: string; label: string; stage: string; action: string; code: string; message: string; attempts: number; skippedAt: string }>;
  partialCompletion?: boolean;
};

type PipelineRow = {
  id: string;
  episode_id: string;
  run_id: string;
  status: EpisodePipelineStatus;
  stage: EpisodePipelineStage;
  config_json: string;
  state_json: string;
  active_job_id: string | null;
  progress: number;
  message: string;
  error_json: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
};

const STAGE_LABELS: Record<EpisodePipelineStage, string> = {
  resplit: "正式重拆分镜",
  "mount-assets": "分析并挂载资产",
  "prepare-assets": "补齐并批准资产",
  "write-keyframe-prompts": "编写关键帧提示词",
  "generate-keyframes": "生成并优选关键帧",
  "keyframe-review": "关键帧质量闸门",
  "write-video-prompts": "编写视频提示词",
  "generate-videos": "生成并优选视频",
  "create-assembly": "建立并同步总装",
  "technical-trim": "安全技术修剪",
  "director-review": "AI 总装导演审片",
  "assembly-qc": "总装质量检查",
  "assembly-package": "生成回顾、预告与包装",
  "render-master": "渲染无字幕母版",
  "generate-subtitles": "生成字幕底稿",
  "render-subtitles": "渲染字幕成片",
  "delivery-qc": "成片交付终检",
  completed: "字幕成片完成",
};

const BASE_PROGRESS: Record<EpisodePipelineStage, number> = {
  resplit: 0.03,
  "mount-assets": 0.10,
  "prepare-assets": 0.18,
  "write-keyframe-prompts": 0.36,
  "generate-keyframes": 0.52,
  "keyframe-review": 0.62,
  "write-video-prompts": 0.68,
  "generate-videos": 0.82,
  "create-assembly": 0.88,
  "technical-trim": 0.90,
  "director-review": 0.92,
  "assembly-qc": 0.94,
  "assembly-package": 0.95,
  "render-master": 0.955,
  "generate-subtitles": 0.975,
  "render-subtitles": 0.985,
  "delivery-qc": 0.995,
  completed: 1,
};

const DEFAULT_CONFIG: EpisodePipelineConfig = {
  automationMode: "codex",
  resplitPolicy: "continue",
  executionMode: "end-to-end",
  runScope: "production",
  textProfileId: "text-codex-local",
  imageProfileId: "image-codex-local",
  videoProfileId: "video-jimeng-browser",
  jimengModel: "Seedance 2.0 mini",
  minSeconds: 10,
  maxSeconds: 15,
  targetSeconds: 90,
  narrativeEnhancement: true,
  autoApproveAssets: true,
  finishTarget: "subtitled-final",
  assemblyMode: "safe-auto",
  autoSubtitles: true,
  videoIdentityQcEnabled: false,
  autoReviewEnabled: true,
  includeRecap: true,
  includePreview: true,
  includeBgm: true,
  includeCharacterLabels: true,
};

function assertPipelineTextRoute(config: EpisodePipelineConfig): AutomationMode {
  const mode = config.automationMode ?? "codex";
  const profile = getProfile(config.textProfileId);
  if (!profile || !modeAllowsAdapter(mode, "text", profile.adapter)) {
    throw new PipelineApiError(
      "PIPELINE_MODE_ROUTE_MISMATCH",
      `${mode === "codex" ? "Codex" : "DeepSeek"} 模式不能使用文本通路 ${config.textProfileId}；请按当前模式恢复流水线。`,
    );
  }
  return mode;
}

function rowForEpisode(episodeId: string): PipelineRow | undefined {
  return get<PipelineRow>("SELECT * FROM episode_pipelines WHERE episode_id=?", episodeId);
}

function runningRow(): PipelineRow | undefined {
  return get<PipelineRow>(
    "SELECT * FROM episode_pipelines WHERE status='running' ORDER BY updated_at ASC LIMIT 1",
  );
}

function pipelineConfig(row: PipelineRow): EpisodePipelineConfig {
  const config = { ...DEFAULT_CONFIG, ...fromJson<Partial<EpisodePipelineConfig>>(row.config_json, {}) };
  config.executionMode = normalizePipelineExecutionMode(config.executionMode);
  config.runScope = config.runScope === "assembly" ? "assembly" : "production";
  config.automationMode = config.automationMode ?? resolveAutomationMode({ "kernel.engine.pipeline.text": config.textProfileId });
  const modeDefaults = AUTOMATION_MODE_DEFAULTS[config.automationMode];
  const textProfile = getProfile(config.textProfileId);
  if (!textProfile || !modeAllowsAdapter(config.automationMode, "text", textProfile.adapter)) config.textProfileId = modeDefaults["kernel.engine.pipeline.text"];
  const imageProfile = getProfile(config.imageProfileId);
  if (!imageProfile || !modeAllowsAdapter(config.automationMode, "image", imageProfile.adapter)) config.imageProfileId = modeDefaults["kernel.engine.pipeline.image"];
  if (config.automationMode === "deepseek" || config.executionMode === "end-to-end") config.videoIdentityQcEnabled = false;
  return config;
}

/** Latest UI selection wins; internal/legacy callers inherit the latest saved project routes. */
function resumeConfig(episodeId: string, stored: EpisodePipelineConfig, options: EpisodePipelineResumeOptions): EpisodePipelineConfig {
  const preferences = getDrama(getEpisode(episodeId)?.dramaId ?? "")?.enginePreferences ?? {};
  const mode = resolveAutomationMode(preferences);
  const defaults = AUTOMATION_MODE_DEFAULTS[mode];
  const modeChanged = mode !== stored.automationMode;
  const next: EpisodePipelineConfig = {
    ...stored,
    automationMode: mode,
    executionMode: options.executionMode ?? (preferences["kernel.engine.pipeline.execution-mode"] as PipelineExecutionMode | undefined) ?? stored.executionMode,
    textProfileId: options.textProfileId ?? preferences["kernel.engine.pipeline.text"]
      ?? (modeChanged ? defaults["kernel.engine.pipeline.text"] : stored.textProfileId),
    imageProfileId: options.imageProfileId ?? preferences["kernel.engine.pipeline.image"]
      ?? (modeChanged ? defaults["kernel.engine.pipeline.image"] : stored.imageProfileId),
    videoProfileId: options.videoProfileId ?? preferences["kernel.engine.pipeline.video"]
      ?? preferences["kernel.engine.video.generate"] ?? stored.videoProfileId,
  };
  if (next.executionMode !== "keyframe-gated" && next.executionMode !== "end-to-end")
    throw new PipelineApiError("PIPELINE_EXECUTION_MODE_INVALID", "未知的自动化方式");
  const model = normalizeJimengBrowserModel(options.jimengModel ?? preferences["kernel.engine.pipeline.jimeng-model"]
    ?? preferences["kernel.engine.video.jimeng-model"] ?? stored.jimengModel);
  if (!model) throw new PipelineApiError("JIMENG_MODEL_UNSUPPORTED", "即梦模型只能选择 Seedance 2.0 mini、Seedance 2.5 或 Seedance 2.5 (样片模式)");
  next.jimengModel = model;
  for (const capability of ["text", "image", "video"] as const) {
    const id = next[`${capability}ProfileId`];
    const profile = typeof id === "string" ? getProfile(id) : undefined;
    if (!profile || !profile.enabled || profile.capability !== capability)
      throw new PipelineApiError("PIPELINE_PROFILE_INVALID", `当前 ${capability} 通道 ${String(id)} 不存在、已停用或能力不匹配，请重新选择`);
    if (!modeAllowsAdapter(mode, capability, profile.adapter))
      throw new PipelineApiError("PIPELINE_MODE_ROUTE_MISMATCH", `当前运行模式不允许 ${capability} 通道 ${id}，请按当前模式重新选择`);
  }
  const review = getProfile(next.reviewProfileId ?? next.textProfileId);
  if (modeChanged || next.textProfileId !== stored.textProfileId || !review
    || !modeAllowsAdapter(mode, "text", review.adapter)) next.reviewProfileId = next.textProfileId;
  if (mode === "deepseek" || next.executionMode === "end-to-end") next.videoIdentityQcEnabled = false;
  return next;
}

function pipelineState(row: PipelineRow): PipelineState {
  return fromJson<PipelineState>(row.state_json, {});
}

function updatePipeline(row: PipelineRow, patch: {
  status?: EpisodePipelineStatus;
  stage?: EpisodePipelineStage;
  state?: PipelineState;
  activeJobId?: string | null;
  progress?: number;
  message?: string;
  error?: { code: string; message: string } | null;
  finishedAt?: string | null;
}): void {
  run(
    `UPDATE episode_pipelines
        SET status=?, stage=?, state_json=?, active_job_id=?, progress=?, message=?, error_json=?,
            updated_at=?, finished_at=?
      WHERE id=? AND run_id=? AND status=?`,
    patch.status ?? row.status,
    patch.stage ?? row.stage,
    toJson(patch.state ?? pipelineState(row)),
    patch.activeJobId === undefined ? row.active_job_id : patch.activeJobId,
    patch.progress ?? row.progress,
    patch.message ?? row.message,
    patch.error === undefined ? row.error_json : patch.error ? toJson(patch.error) : null,
    nowIso(),
    patch.finishedAt === undefined ? row.finished_at : patch.finishedAt,
    row.id, row.run_id, row.status,
  );
}

function advance(row: PipelineRow, stage: EpisodePipelineStage, message: string, state?: PipelineState): void {
  const merged = { ...pipelineState(row), ...(state ?? {}) };
  if (merged.stageRetryAttempts) {
    merged.stageRetryAttempts = { ...merged.stageRetryAttempts };
    delete merged.stageRetryAttempts[row.stage];
  }
  const nextState = clearActiveState(row, merged);
  updatePipeline(row, {
    stage,
    state: nextState,
    activeJobId: null,
    progress: BASE_PROGRESS[stage],
    message,
    error: null,
  });
}

class PipelineApiError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

async function apiCall<T>(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const timeoutMs = Math.max(5_000, options.timeoutMs ?? 90_000);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const cause = error instanceof Error ? error.cause as { code?: string } | undefined : undefined;
    const timedOut = error instanceof Error && /TimeoutError|AbortError/u.test(error.name);
    throw new PipelineApiError(timedOut ? "PIPELINE_API_TIMEOUT" : "PIPELINE_API_NETWORK",
      `${method} ${path} 本机接口${timedOut ? "等待超时" : "连接失败"}：${error instanceof Error ? error.message : String(error)}${cause?.code ? ` (${cause.code})` : ""}`);
  }
  const payload = await response.json().catch(() => {
    throw new PipelineApiError(response.ok ? "PIPELINE_API_INVALID_RESPONSE" : `HTTP_${response.status}`,
      `${method} ${path} 本机接口未返回完整 JSON（${response.status}）`);
  }) as {
    ok?: boolean;
    error?: { code?: string; message?: string };
  } | null;
  if (!payload || typeof payload !== "object") throw new PipelineApiError("PIPELINE_API_INVALID_RESPONSE", `${method} ${path} 本机接口返回空结果`);
  if (!response.ok || payload?.ok === false) {
    throw new PipelineApiError(
      payload?.error?.code ?? `HTTP_${response.status}`,
      payload?.error?.message ?? `流水线请求失败（${response.status}）`,
    );
  }
  return payload as T;
}

function activeJobIdFrom(payload: { job?: { id?: string } }): string {
  const id = payload.job?.id;
  if (!id) throw new PipelineApiError("PIPELINE_JOB_MISSING", "任务已提交，但没有取得后台任务编号");
  return id;
}

/**
 * 兼容旧版轮询竞态：Codex 自动修正仍在运行时，流水线可能曾被过早标成
 * CODEX_PROMPT_INVALID。只有提示词接口重新确认任务仍在推进或结果已经有效，
 * 才自动解除 attention；真正的二次校验失败继续留给人工处理，避免死循环。
 */
async function recoverPromptAttention(baseUrl: string): Promise<PipelineRow | undefined> {
  const row = get<PipelineRow>(
    `SELECT * FROM episode_pipelines
      WHERE status='attention'
        AND stage IN ('write-keyframe-prompts','write-video-prompts')
        AND active_job_id IS NOT NULL
      ORDER BY updated_at ASC
      LIMIT 1`,
  );
  if (!row) return undefined;
  const failure = fromJson<{ code?: string } | null>(row.error_json, null);
  if (failure?.code !== "CODEX_PROMPT_INVALID") return undefined;
  const state = pipelineState(row);
  if (!state.activeTargetId) return undefined;
  const shot = getShot(state.activeTargetId);
  if (!shot) return undefined;
  const target = row.stage === "write-keyframe-prompts" ? "keyframe" : "video";
  const task = await apiCall<any>(
    baseUrl,
    "GET",
    `/api/shots/${encodeURIComponent(shot.id)}/write-prompt/codex/${encodeURIComponent(row.active_job_id!)}`,
  );
  if (!["queued", "running", "retrying", "succeeded"].includes(task.status)) return undefined;
  const activeJobId = task.status === "retrying" ? activeJobIdFrom(task) : row.active_job_id;
  updatePipeline(row, {
    status: "running",
    activeJobId,
    state: { ...state, activeAction: `${target}-prompt`, activeTargetId: shot.id },
    message: task.status === "succeeded"
      ? `${shot.code} 的 Codex 修正结果已通过校验，自动接回流水线`
      : `${shot.code} 的 Codex 修正任务仍在推进，已自动恢复轮询`,
    error: null,
  });
  return rowForEpisode(row.episode_id);
}

function setActiveJob(row: PipelineRow, jobId: string, action: string, targetId: string, message: string): void {
  updatePipeline(row, {
    activeJobId: jobId,
    state: { ...pipelineState(row), activeAction: action, activeTargetId: targetId },
    progress: Math.max(row.progress, BASE_PROGRESS[row.stage]),
    message,
    error: null,
  });
}

function clearActiveState(row: PipelineRow, state: PipelineState): PipelineState {
  const next = { ...state };
  delete next.activeAction;
  delete next.activeTargetId;
  delete next.pendingVideoIdentityQcAssetId;
  delete next.videoRecovery;
  delete next.videoSelectionRetryAt;
  delete next.keyframeQcRetryAt;
  delete next.videoPromptTransportRetry;
  return next;
}

const MAX_TARGET_RETRIES = 3;
const MAX_VIDEO_PROMPT_REWRITES = 2;
const MAX_VIDEO_PROMPT_TRANSPORT_RETRIES = 8;
/** 同一轮流水线最多两次重新规划；每次必须真正改写四格输入才可再次付费生图。 */
const MAX_KEYFRAME_AUTO_REPLANS = 2;
export function keyframeQcTimeoutForRetry(configuredTimeout: number, timeoutRetries: number): number | undefined {
  if (timeoutRetries <= 0) return undefined;
  const base = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 20 * 60_000;
  return Math.min(base * 2, base + timeoutRetries * 10 * 60_000);
}
const NON_RETRYABLE_TARGET_ERRORS = new Set([
  "KEYFRAME_ASSET_COVERAGE_BLOCKED",
  "KEYFRAME_CONTINUITY_WAITING",
  "KEYFRAME_REPEAT_HARD_GATE",
  "KEYFRAME_PREVIOUSLY_SKIPPED",
  "SCENE_RELATION_REVIEW_REQUIRED",
  "KEYFRAME_UNDECLARED_NEW_CAST",
  "KEYFRAME_REMEDIATION_REQUIRED",
  "KEYFRAME_COMPOSITION_REVIEW_REQUIRED",
  "KEYFRAME_STRATEGY_CHANGE_REQUIRED",
  "KEYFRAME_HANDOFF_STALE",
  // Paid output is already preserved; local composition/contract errors must never trigger another draw.
  "KEYFRAME_FIRST_FRAME_BLOCKED",
  "KEYFRAME_FIRST_FRAME_COMPOSE_FAILED",
  "KEYFRAME_FIRST_FRAME_STALE",
  "JIMENG_SUBMITTED_RESULT_UNRESOLVED",
  "VIDEO_RESULT_UNRESOLVED",
  "ASSET_REJECTED",
  "PROP_STORY_INTRODUCTION_UNCONFIRMED",
  "PROP_STORY_CONTINUITY_BLOCKED",
  "ASSET_PREPARATION_EXHAUSTED",
  "VIDEO_PROMPT_AUDIT_UNAVAILABLE",
  "IMAGE_SAFETY_REFUSED",
  "IMAGE_SAFETY_PRESENTATION_INVALID",
]);

/** 一站到底也必须把可通过重规划修复的视觉硬门禁交给自动修复，而不是直接停在 attention。 */
export function isAutoRepairableKeyframeFailure(code: string): boolean {
  return code === "KEYFRAME_REPEAT_HARD_GATE"
    || code === "KEYFRAME_STRATEGY_CHANGE_REQUIRED"
    || code === "KEYFRAME_REMEDIATION_REQUIRED"
    || code === "IMAGE_SAFETY_REFUSED"
    || code === "IMAGE_SAFETY_PRESENTATION_INVALID";
}

export function keyframeInputSignature(shot: Shot): string {
  const relation = sceneRelation(shot.id);
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  delete spec.autoReview;
  return createHash("sha256").update(JSON.stringify({
    prompt: shot.prompt,
    keyframePrompt: shot.keyframePrompt.replace(/\n?【系统自动审核修正·开始】[\s\S]*?【系统自动审核修正·结束】\n?/gu, "").trim(),
    panels: shot.keyframePanels, spec,
    references: listShotAssetRefs(shot.id).map((ref) => [ref.itemId, ref.resolvedAssetId]),
    relation: relation && [relation.mode, relation.previousShotId, relation.previousAssetId],
  })).digest("hex");
}

/** 同一生成输入的硬失败累计不因质检问题分类变化而归零；真正改动方案后才重新计数。 */
export function keyframeConsecutiveHardFailures(
  previous: PipelineState["keyframeHardFailure"], shotId: string, inputSignature: string,
): number {
  return previous?.shotId === shotId && previous.remediationSignature === inputSignature
    ? previous.consecutive + 1 : 1;
}

/** 旧版任务无签名时仍可用物理参考图清单核对资产条目，禁止引用已换却优选旧候选。 */
export function keyframeGenerationInputStale(input: {
  options?: { keyframeSourceSignature?: string; referencePacking?: {
    slots?: Array<{ members?: Array<{ logicalId?: string }> }> } };
}, currentSignature: string, currentRefItemIds: string[]): boolean {
  const saved = input.options?.keyframeSourceSignature;
  if (typeof saved === "string" && saved) return saved !== currentSignature;
  const recorded = new Set(input.options?.referencePacking?.slots?.flatMap((slot) => slot.members ?? [])
    .map((member) => member.logicalId ?? "").filter((id) => id.startsWith("ait_")) ?? []);
  if (recorded.size === 0) return false;
  const current = new Set(currentRefItemIds);
  return recorded.size !== current.size || [...recorded].some((id) => !current.has(id));
}

function keyframeFailureCategory(issues: string[]): string {
  const text = issues.join("；");
  if (/接触|承托|托住|托在|船腹|连接关系|归属关系|两船并排/.test(text)) return "空间关系";
  if (/通风口|风口|叶片|闭合|张开|开启|关闭|逐格状态|状态持续|遮蔽风道/.test(text)) return "状态演化";
  if (/身份|人物|角色|脸|发型|性别|持有人|分身/.test(text)) return "人物身份";
  if (/道具|尺寸|形制|密钥|材质/.test(text)) return "道具连续性";
  if (/场景|空间|地点|布景/.test(text)) return "场景连续性";
  if (/版式|四宫格|分格/.test(text)) return "画面版式";
  return "剧情状态";
}

function currentKeyframeBlocks(state: PipelineState, shots: Shot[]): NonNullable<PipelineState["keyframeBlocks"]> {
  const blocks = { ...(state.keyframeBlocks ?? {}) };
  const legacy = state.keyframeHardFailure;
  const legacyShot = legacy && shots.find((shot) => shot.id === legacy.shotId);
  if (legacyShot && !usableSelectedAsset(legacyShot.id, "image")
    && legacy.remediationSignature === keyframeInputSignature(legacyShot)
    && (legacy.consecutive >= 2 || ["空间关系", "状态演化"].includes(legacy.category))) {
    blocks[legacyShot.id] ??= { ...keyframeBlock(legacyShot, legacy.category,
      `此前${legacy.category}硬门禁连续 ${legacy.consecutive} 次未通过；输入未实质变化，禁止重复付费生图。`), blockedAt: "legacy" };
  }
  for (const shot of shots) {
    if (blocks[shot.id] && (usableSelectedAsset(shot.id, "image")
      || blocks[shot.id]!.inputSignature !== keyframeInputSignature(shot))) {
      delete blocks[shot.id];
    }
    // Reconnect an explicit refusal even after restart / a lost active pointer. An input
    // revision or a newer successful generation must never inherit this old refusal.
    if (!blocks[shot.id] && !usableSelectedAsset(shot.id, "image")) {
      const job = get<{ id: string; status: string; error_json: string | null; input_json: string }>(
        "SELECT id,status,error_json,input_json FROM jobs WHERE target_type='shot' AND target_id=? AND capability='image' ORDER BY created_at DESC,rowid DESC LIMIT 1", shot.id);
      const error = fromJson<{ code?: string; message?: string }>(job?.error_json ?? "{}", {});
      const request = fromJson<{ prompt?: string; options?: { keyframeSourceSignature?: string } }>(job?.input_json ?? "{}", {});
      const refused = error.code === "IMAGE_SAFETY_REFUSED" || (["CODEX_IMAGE_FILE_MISSING", "CODEX_IMAGE_RUN_FAILED"].includes(error.code ?? "")
        && isSelfHarmExecutionImageRefusal(error.message ?? ""));
      const sameInput = request.options?.keyframeSourceSignature
        ? request.options.keyframeSourceSignature === keyframeInputSignature(shot)
        : Boolean(shot.keyframePrompt.trim() && request.prompt?.includes(shot.keyframePrompt.trim()));
      if (job?.status === "failed" && refused && sameInput) blocks[shot.id] = {
        ...keyframeBlock(shot, IMAGE_SAFETY_CATEGORY, error.message ?? "生图明确安全拒绝"), sourceJobId: job.id,
      };
    }
  }
  return blocks;
}

function keyframeBlock(shot: Shot, category: string, reason: string, candidateAssetId?: string) {
  return { shotId: shot.id, shotCode: shot.code, category, reason,
    inputSignature: keyframeInputSignature(shot), blockedAt: nowIso(), candidateAssetId };
}

function keyframeRemediationEvidence(shotId: string, fallback: string): string {
  const latest = get<{ report_json: string }>(
    `SELECT q.report_json FROM keyframe_image_qc q JOIN assets a ON a.id=q.asset_id
      WHERE q.shot_id=? AND q.status='failed' ORDER BY q.updated_at DESC LIMIT 1`, shotId);
  const report = fromJson<{ feedback?: string; hardIssues?: string[]; summary?: string }>(latest?.report_json ?? "{}", {});
  return [fallback, report.feedback, ...(report.hardIssues ?? []), report.summary].filter(Boolean).join("；");
}

/** 付费生图被硬门禁挡住时，先限次重写四格机位/状态，而不是原样续跑或只追加审核文字。 */
function tickKeyframeStrategyRemediation(row: PipelineRow, config: EpisodePipelineConfig,
  blocks: NonNullable<PipelineState["keyframeBlocks"]>): boolean {
  const state = pipelineState(row);
  const active = state.keyframeRemediationJob;
  const attempts = { ...(state.keyframeRemediationAttempts ?? {}) };
  const safetyAttempts = { ...(state.keyframeSafetyAttempts ?? {}) };
  if (active) {
    const preferred = usableSelectedAsset(active.shotId, "image");
    if (preferred && getKeyframeImageQc(preferred.id)?.manualReview?.valid) {
      cancelQueuedJob(active.jobId);
      const nextBlocks = { ...blocks }; delete nextBlocks[active.shotId];
      updatePipeline(row, { activeJobId: null, state: {
        ...clearActiveState(row, state), keyframeBlocks: nextBlocks, keyframeRemediationJob: undefined,
        keyframeHardFailure: state.keyframeHardFailure?.shotId === active.shotId ? undefined : state.keyframeHardFailure,
      }, message: "关键帧已由人工复核并优选，旧自动重规划结果不再回写，也不重复付费生图" });
      return true;
    }
    const execution = getJobExecution(active.jobId);
    const shot = getShot(active.shotId);
    if (execution && (execution.job.status === "queued" || execution.job.status === "running")) {
      updatePipeline(row, { message: `${shot?.code ?? "分镜"} 正在自动重规划四格关键帧；尚未再次付费生图` });
      return true;
    }
    let failure = "";
    let requiresHuman = false;
    if (!execution || !shot) failure = "修复任务或分镜不存在";
    else if (execution.job.status !== "succeeded") failure = execution.job.error?.message ?? "修复任务未成功";
    else if (active.kind === "safety") {
      const output = execution.job.output?.kind === "text" ? execution.job.output.text ?? "" : "";
      const parsed = parseSafetyAdaptation(output, shot.durationMs);
      if (!parsed.ok) { failure = parsed.message; requiresHuman = parsed.requiresHuman === true; }
      else if (keyframeInputSignature(shot) !== active.inputSignature) failure = "安全改编期间输入已改变，旧方案不得覆盖当前分镜";
      else if (JSON.stringify(parsed.plan.panels) === JSON.stringify(shot.keyframePanels)
        || parsed.plan.visualDescription.trim() === shot.prompt.trim()) failure = "未实质改变镜头表达，不能原样重试";
      else if (parsed.plan.panels.some((panel) => keyframeSubtitleInstructionIssue(panel.description))) failure = "安全改编四格不得包含字幕";
      else {
        const prepared = prepareShotPromptRequest(shot.id, "keyframe");
        if (!prepared.ok) failure = prepared.error.message;
        else {
          const source = blocks[shot.id];
          const patch = safetyAdaptationPatch(shot, parsed.plan, source?.sourceJobId ?? "", source?.reason ?? "", nowIso());
          const nextShot = { ...shot, ...patch };
          const prompt = buildCompositeKeyframePrompt(prepared.request.aspectRatio, parsed.plan.panels)
            + "\n" + prepared.request.imageReferenceContract + "\n" + safetyPresentationGuard(nextShot);
          const saved = updateShot(shot.id, { ...patch, keyframePrompt: prompt });
          if (!saved) failure = "安全改编保存失败";
          else {
            // Old media remain available for comparison, but are not the new adapted version.
            run("UPDATE assets SET selected=0 WHERE shot_id=? AND kind='video' AND selected=1", shot.id);
            const nextBlocks = { ...blocks }; delete nextBlocks[shot.id];
            const candidates = { ...state.keyframeCandidates }; delete candidates[shot.id];
            const retryAttempts = { ...state.retryAttempts };
            delete retryAttempts[retryKeyFor("generate-keyframes", "keyframe-image", shot.id)];
            updatePipeline(row, { activeJobId: null, state: { ...state, keyframeBlocks: nextBlocks,
              keyframeCandidates: candidates, keyframeSafetyAttempts: safetyAttempts, retryAttempts,
              keyframeRemediationJob: undefined,
              keyframeHardFailure: state.keyframeHardFailure?.shotId === shot.id ? undefined : state.keyframeHardFailure,
            }, message: `${shot.code} 已改为非直接伤害的画面表达：${parsed.plan.reason}。原版本已留档；视频提示词待独立重写，新图仍须自检后优选` });
            return true;
          }
        }
      }
    }
    else {
      const output = execution.job.output?.kind === "text" ? execution.job.output.text ?? "" : "";
      const parsed = parseShotPromptOutput(shot.id, "keyframe", output, execution.job.profileLabel);
      if (!parsed.ok) failure = parsed.error.message;
      else {
        const panels = parsed.result.panels ?? [];
        const changedPanels = JSON.stringify(panels.map((panel) => panel.description.trim()))
          !== JSON.stringify(shot.keyframePanels.map((panel) => panel.description.trim()));
        if (currentSafetyAdaptation(shot) && directHarmPresentationIssue(panels.map((panel) => panel.description).join("。"))) failure = "重规划恢复了被拒绝的直接伤害表达，保留安全改编闸门";
        else if (!changedPanels || panels.length !== 4) failure = "新方案未实质改变四格画面规划，拒绝重复付费生图";
        else if (keyframeInputSignature(shot) !== active.inputSignature) failure = "修复任务执行期间分镜输入已改变；旧结果不再适用";
        else {
          const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
          delete spec.autoReview;
          const saved = updateShot(shot.id, { keyframePrompt: parsed.result.prompt,
            keyframePanels: panels.map((panel, index) => ({
              position: panel.position ?? ["左上", "右上", "左下", "右下"][index]!,
              role: panel.role ?? ["First", "过渡1", "过渡2", "Last"][index]!,
              description: panel.description,
            })), specJson: toJson(spec) });
          if (!saved || keyframeInputSignature(saved) === active.inputSignature) failure = "新方案未改变生成输入";
          else {
            const nextBlocks = { ...blocks };
            delete nextBlocks[shot.id];
            const retryAttempts = { ...(state.retryAttempts ?? {}) };
            delete retryAttempts[retryKeyFor("generate-keyframes", "keyframe-image", shot.id)];
            updatePipeline(row, { activeJobId: null, state: {
              ...state, keyframeBlocks: nextBlocks, keyframeRemediationAttempts: attempts,
              retryAttempts,
              keyframeRemediationJob: undefined,
              keyframeHardFailure: state.keyframeHardFailure?.shotId === shot.id ? undefined : state.keyframeHardFailure,
            }, message: `${shot.code} 已自动重规划四格机位与剧情状态；输入实质改变，开始重新预检，合格后才允许生图` });
            return true;
          }
        }
      }
    }
    if (active.kind === "safety") safetyAttempts[active.shotId] = {
      attempts: safetyAttempts[active.shotId]?.attempts ?? 1, lastError: failure, requiresHuman,
    };
    else attempts[active.shotId] = { ...attempts[active.shotId]!, lastError: failure };
    const failedBlock = blocks[active.shotId];
    const nextBlocks = failedBlock ? { ...blocks, [active.shotId]: { ...failedBlock,
      reason: `${failedBlock.reason}；自动重规划未通过：${failure}` } } : blocks;
    updatePipeline(row, { activeJobId: null, state: { ...state, keyframeBlocks: nextBlocks, keyframeRemediationAttempts: attempts, keyframeSafetyAttempts: safetyAttempts,
      keyframeRemediationJob: undefined }, message: `${shot?.code ?? "分镜"} 自动重规划未通过：${failure}；保留原输入与关键帧阻断` });
    return true;
  }

  const target = Object.values(blocks).find((block) =>
    !["资产覆盖", "场景承接"].includes(block.category)
    && (block.category === IMAGE_SAFETY_CATEGORY
      ? (safetyAttempts[block.shotId]?.attempts ?? 0) < MAX_IMAGE_SAFETY_ADAPTATIONS
        && !safetyAttempts[block.shotId]?.requiresHuman
      : (attempts[block.shotId]?.attempts ?? 0) < MAX_KEYFRAME_AUTO_REPLANS));
  if (!target) return false;
  const shot = getShot(target.shotId);
  if (!shot) return false;
  const prepared = prepareShotPromptRequest(shot.id, "keyframe");
  const safety = target.category === IMAGE_SAFETY_CATEGORY;
  const attemptNumber = (safety ? safetyAttempts[shot.id]?.attempts ?? 0 : attempts[shot.id]?.attempts ?? 0) + 1;
  const recordFailure = (reason: string) => {
    if (safety) safetyAttempts[shot.id] = { attempts: attemptNumber, lastError: reason };
    else attempts[shot.id] = { inputSignature: target.inputSignature, attempts: attemptNumber, lastError: reason };
    updatePipeline(row, { state: { ...state, keyframeBlocks: { ...blocks, [shot.id]: { ...target,
      reason: `${target.reason}；自动重规划无法启动：${reason}` } }, keyframeRemediationAttempts: attempts, keyframeSafetyAttempts: safetyAttempts },
      message: `${shot.code} 自动重规划无法启动：${reason}；保留质量闸门` });
  };
  if (!prepared.ok) { recordFailure(prepared.error.message); return true; }
  const neighbours = listShots(shot.episodeId).filter((candidate) => Math.abs(candidate.ord - shot.ord) === 1);
  const request = safety ? [prepared.request.prompt,
    safetyAdaptationInstructions(),
    `# 模型实际拒绝记录（只作诊断，不得放入新画面）\n${target.reason}`,
    `# 原先四格（只作改编对照，禁止照抄）\n${JSON.stringify(shot.keyframePanels)}`,
    `# 前后镜状态（已优选的画面不能擅自推翻）\n${neighbours.map((candidate) => `${candidate.code}：${candidate.prompt}；已优选图=${Boolean(usableSelectedAsset(candidate.id, "image"))}；四格=${JSON.stringify(candidate.keyframePanels)}`).join("\n")}`,
  ].join("\n\n") : [prepared.request.prompt,
    "# 关键帧硬门禁自动修复（必须真正改变四格内容、机位或状态安排）",
    `${target.shotCode} 上一版已被否决：${keyframeRemediationEvidence(shot.id, target.reason)}`,
    "请重新规划四格的可见主体、机位和逐格状态，使原先冲突的剧情目标都能看见。",
    "画布必须是上下两行、左右两列的等分 2×2 四宫格，不得画成竖排四条、横排四条或独立图片；提示词逐一明确左上、右上、左下、右下。",
    "上一镜 Last 中直接交接的人物、道具形制和材质必须在本镜 First 原样延续；最后一格优先清楚表现剧情结果，次要口型和表情不得遮挡核心动作。",
    "不要只在原提示词末尾追加警告，也不要复述审核意见；输出完整、可直接生成的四格 JSON。",
    "保持人物/道具正式资产身份与尺寸、原始剧情和 2×2 版式。若两项视觉目标争夺同一格，应重新分配四格机位与主体。",
  ].join("\n\n");
  const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id,
    profileId: config.textProfileId,
    idempotencyKey: `${safety ? "image-safety" : "keyframe-strategy"}:${row.run_id}:${shot.id}:${target.inputSignature}:${attemptNumber}`,
    request: { prompt: request, options: { taskRole: "keyframe-prompt-writing",
      codexSystemPrompt: safety
        ? "你是剧情镜头改编员。将已被安全系统拒绝的直接伤害画面实质改为非直接伤害表达，保留主线事实；无法保留时要求人工。不得规避安全系统。严格按给定 schema 输出 JSON。"
        : prepared.request.systemPrompt,
      codexOutputSchema: safety ? SAFETY_ADAPTATION_SCHEMA : KEYFRAME_PROMPT_OUTPUT_SCHEMA,
      promptTarget: "keyframe", autoApplyPrompt: false } },
  });
  if (!created.ok) { recordFailure(created.error.message); return true; }
  if (safety) safetyAttempts[shot.id] = { attempts: attemptNumber };
  else attempts[shot.id] = { inputSignature: target.inputSignature, attempts: attemptNumber };
  updatePipeline(row, { activeJobId: created.job.id, state: { ...state, keyframeRemediationAttempts: attempts, keyframeSafetyAttempts: safetyAttempts,
    keyframeRemediationJob: { shotId: shot.id, inputSignature: target.inputSignature, jobId: created.job.id, ...(safety ? { kind: "safety" as const } : {}) } },
  message: `${shot.code} 已触发第 ${attemptNumber}/${safety ? MAX_IMAGE_SAFETY_ADAPTATIONS : MAX_KEYFRAME_AUTO_REPLANS} 次${safety ? "非直接伤害镜头改编" : "自动机位/状态重规划"}；先执行文本任务，不会原样重复付费生图` });
  return true;
}

function skippedTargetIds(state: PipelineState): Set<string> {
  return new Set(Object.keys(state.skippedTasks ?? {}));
}

function pipelineTargetLabel(targetId?: string): string {
  if (!targetId) return "当前任务";
  const shot = getShot(targetId);
  if (shot) return shot.code + " " + shot.title;
  const item = getAssetItem(targetId);
  if (item) return item.title;
  return targetId;
}

function retryKeyFor(stage: string, action: string, targetId: string): string {
  return stage + ":" + action + ":" + targetId;
}

function safeStageFallback(row: PipelineRow): { stage: EpisodePipelineStage; message: string } | undefined {
  if (row.stage === "resplit" && listShots(row.episode_id).length > 0) {
    return {
      stage: "mount-assets",
      message: "正式重拆连续失败，已跳过重拆并保留现有分镜，继续分析资产",
    };
  }
  if (row.stage === "mount-assets") {
    return {
      stage: "prepare-assets",
      message: "自动挂载连续失败，已跳过挂载分析并沿用现有引用，继续准备资产",
    };
  }
  return undefined;
}

type PipelineJob = {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  progress?: number | null;
  output?: { assetId?: string | null } | null;
  error?: { code?: string; message?: string } | null;
};

/** A remote submission is a paid side effect. A local timeout does not prove that Jimeng failed. */
export function submittedJimengJobWithoutVideo(shotId: string): string | undefined {
  if (usableSelectedAsset(shotId, "video")) return undefined;
  const jobs = all<{ id: string }>(
    "SELECT id FROM jobs WHERE target_type='shot' AND target_id=? AND capability='video' ORDER BY created_at DESC",
    shotId,
  );
  return jobs.find(({ id }) => Boolean(getJimengBrowserTask(id)?.submittedAt))?.id;
}

/** Repair old premature attention states automatically, but never a user pause/cancellation. */
function recoverVideoAttention(): void {
  const rows = all<PipelineRow>(`SELECT * FROM episode_pipelines WHERE status='attention'
    AND stage='generate-videos' AND json_extract(error_json,'$.code')='JIMENG_SUBMITTED_RESULT_UNRESOLVED'
    ORDER BY updated_at ASC LIMIT 40`);
  for (const row of rows) {
    if (pipelineLaneById.has(row.id)) continue;
    const state = pipelineState(row);
    const shot = listShots(row.episode_id).find((candidate) => !skippedTargetIds(state).has(candidate.id)
      && !usableSelectedAsset(candidate.id, "video") && submittedJimengJobWithoutVideo(candidate.id));
    if (!shot) continue;
    const jobId = existingVideoJob(shot.id) ?? submittedJimengJobWithoutVideo(shot.id)!;
    const result = reconcileVideoResult(shot, jobId, state.videoRecovery);
    if (result.status === "blocked") continue;
    updatePipeline(row, { status: "running", activeJobId: jobId,
      state: { ...state, activeAction: "video", activeTargetId: shot.id,
        ...(result.status === "waiting" ? { videoRecovery: result.checkpoint } : {}) },
      message: `${shot.code} 原任务结果已自动接回，继续回收与优选`, error: null });
  }
}

async function automaticallySelectVideo(baseUrl: string, row: PipelineRow, shot: Shot, assetId: string): Promise<void> {
  const issue = videoCandidateIssue(shot, assetId);
  if (issue) throw new PipelineApiError("VIDEO_RESULT_UNRESOLVED", `${shot.code}：${issue}`);
  const latest = rowForEpisode(row.episode_id);
  if (!latest || latest.status !== "running" || latest.run_id !== row.run_id) return;
  updatePipeline(latest, { state: { ...pipelineState(latest), activeAction: "video", activeTargetId: shot.id,
    pendingVideoIdentityQcAssetId: assetId } });
  try {
    await apiCall(baseUrl, "POST", `/api/shots/${shot.id}/assets/${assetId}/select`);
  } catch (error) {
    if (error instanceof PipelineApiError && error.code === "ASSET_REJECTED") throw error;
    throw new PipelineApiError("VIDEO_RESULT_SELECTION_FAILED", error instanceof Error ? error.message : String(error));
  }
  const next = clearActiveState(row, pipelineState(latest));
  next.retryAttempts = { ...next.retryAttempts };
  delete next.retryAttempts[retryKeyFor("generate-videos", "video", shot.id)];
  updatePipeline(latest, { activeJobId: null, state: next,
    message: `${shot.code} 原视频已落档并自动优选；未执行视频质量核验，继续后续流程`, error: null });
}

function ensureSucceededJob(job: PipelineJob): void {
  if (job.status === "cancelled") {
    throw new PipelineApiError("PIPELINE_JOB_CANCELLED", "流水线等待的后台任务已被取消，流水线已暂停等待处理");
  }
  if (job.status === "failed") {
    if (getJimengBrowserTask(job.id)?.submittedAt) {
      throw new PipelineApiError("JIMENG_SUBMITTED_RESULT_UNRESOLVED",
        `即梦任务 ${job.id} 已提交，回收失败不代表生成失败。请只读核对网页结果并回收原文件；禁止自动重投。${job.error?.message ? `详情：${job.error.message}` : ""}`);
    }
    const safetyRefusal = ["CODEX_IMAGE_FILE_MISSING", "CODEX_IMAGE_RUN_FAILED"].includes(job.error?.code ?? "")
      && isSelfHarmExecutionImageRefusal(job.error?.message ?? "");
    throw new PipelineApiError(safetyRefusal ? "IMAGE_SAFETY_REFUSED" : job.error?.code ?? "PIPELINE_JOB_FAILED", job.error?.message ?? "后台任务失败");
  }
}

function usableSelectedAsset(shotId: string, kind: "image" | "video") {
  const asset = selectedAssets(shotId, kind);
  const qc = asset && kind === "image" ? getKeyframeImageQc(asset.id) : null;
  if (qc && ["failed", "error", "stale"].includes(qc.status) && !keyframeQcAccepted(qc)) return undefined;
  return asset && asset.path && existsSync(asset.path) ? asset : undefined;
}

function usableKeyframeCandidate(state: PipelineState, shotId: string) {
  const assetId = state.keyframeCandidates?.[shotId];
  const asset = assetId ? getAsset(assetId) : undefined;
  return asset?.kind === "image" && !asset.selected && asset.shotId === shotId && asset.path && existsSync(asset.path) ? asset : undefined;
}

function approvedAssetItemReady(item: NonNullable<ReturnType<typeof getAssetItem>>): boolean {
  if (item.status !== "approved" || !item.approvedAssetId) return false;
  const approved = listAssetsByItem(item.id).find((asset) => asset.id === item.approvedAssetId);
  return Boolean(approved?.path && existsSync(approved.path));
}

function uniqueReferencedItems(episodeId: string, shotIds?: Set<string>) {
  const byId = new Map<string, NonNullable<ReturnType<typeof getAssetItem>>>();
  for (const shot of listShots(episodeId)) {
    if (shotIds && !shotIds.has(shot.id)) continue;
    for (const ref of listShotAssetRefs(shot.id)) {
      const item = getAssetItem(ref.itemId);
      if (item) byId.set(item.id, item);
    }
  }
  const rank: Record<string, number> = {
    "identity-face": 0,
    "location-master": 1,
    "prop-master": 2,
    "style-master": 3,
    "stage-outfit": 4,
  };
  return [...byId.values()].sort((a, b) => (rank[a.itemType] ?? 9) - (rank[b.itemType] ?? 9));
}

function shotsNeedingVideo(episodeId: string) {
  return listShots(episodeId).filter((shot) => !usableSelectedAsset(shot.id, "video"));
}

function progressFor(stage: EpisodePipelineStage, complete: number, total: number): number {
  if (total <= 0) return BASE_PROGRESS[stage];
  const nextStageBase = stage === "prepare-assets" ? BASE_PROGRESS["write-keyframe-prompts"]
    : stage === "write-keyframe-prompts" ? BASE_PROGRESS["generate-keyframes"]
    : stage === "generate-keyframes" ? BASE_PROGRESS["keyframe-review"]
    : stage === "write-video-prompts" ? BASE_PROGRESS["generate-videos"]
    : stage === "generate-videos" ? BASE_PROGRESS["create-assembly"]
    : BASE_PROGRESS[stage];
  return Math.min(nextStageBase, BASE_PROGRESS[stage] + (nextStageBase - BASE_PROGRESS[stage]) * (complete / total));
}

/**
 * 关键帧提示词是否已经就绪。
 *
 * 早期版本人工改写关键帧提示词时会把 keyframe_panels_json 覆盖成空数组，
 * 但正文里的四格结构仍然完整。这里以正文为准兜底判定，
 * 避免流水线把这些分镜当成「缺提示词」重做、覆盖人工成果。
 */
function keyframePanelsReady(shot: Shot): boolean {
  if (shot.keyframePanels.length === 4) return true;
  return Boolean(panelsFromKeyframePrompt(shot.keyframePrompt));
}

function auditEpisodeProgress(
  episodeId: string,
  mode: PipelineResumeAudit["mode"],
  options: { ignoreExistingShots?: boolean } = {},
) {
  const existingShots = listShots(episodeId);
  const shots = options.ignoreExistingShots ? [] : existingShots;
  const allItems = options.ignoreExistingShots ? [] : uniqueReferencedItems(episodeId);
  const keyframePrompts = shots.filter((shot) => shot.keyframePrompt.trim() && keyframePanelsReady(shot)).length;
  const keyframes = shots.filter((shot) => Boolean(usableSelectedAsset(shot.id, "image"))).length;
  const videoPrompts = shots.filter((shot) => shot.videoPrompt.trim()).length;
  const videos = shots.filter((shot) => Boolean(usableSelectedAsset(shot.id, "video"))).length;
  const referencedShots = shots.filter((shot) => listShotAssetRefs(shot.id).some((ref) => Boolean(getAssetItem(ref.itemId)))).length;
  const approvedAssets = allItems.filter(approvedAssetItemReady).length;
  const preserved: string[] = [];
  const missing: string[] = [];
  if (options.ignoreExistingShots && existingShots.length > 0) {
    missing.push(`${existingShots.length} 个现有分镜将由正式拆镜重建`);
  } else if (shots.length) {
    preserved.push(`${shots.length} 个已有分镜`);
  }
  if (approvedAssets) preserved.push(`${approvedAssets} 个正式资产`);
  if (keyframePrompts) preserved.push(`${keyframePrompts} 份关键帧提示词`);
  if (keyframes) preserved.push(`${keyframes} 张优选关键帧`);
  if (videoPrompts) preserved.push(`${videoPrompts} 份视频提示词`);
  if (videos) preserved.push(`${videos} 条优选视频`);

  let entryStage: EpisodePipelineStage = "resplit";
  let state: PipelineState = { completionTarget: "videos" };
  let progress = BASE_PROGRESS.resplit;

  if (shots.length === 0) {
    missing.push("分镜拆分");
  } else {
    const pending = shots.filter((shot) => !usableSelectedAsset(shot.id, "video"));
    if (pending.length > 0) {
      const pendingIds = new Set(pending.map((shot) => shot.id));
      const pendingRefs = pending.flatMap((shot) => listShotAssetRefs(shot.id));
      const danglingRefs = pendingRefs.filter((ref) => !getAssetItem(ref.itemId));
      const unreferenced = pending.filter((shot) => !listShotAssetRefs(shot.id).some((ref) => Boolean(getAssetItem(ref.itemId))));
      const pendingItems = uniqueReferencedItems(episodeId, pendingIds);
      const readyPendingItems = pendingItems.filter(approvedAssetItemReady).length;
      const pendingKeyframes = pending.filter((shot) => !usableSelectedAsset(shot.id, "image"));
      const missingKeyframePrompts = pendingKeyframes.filter((shot) => !shot.keyframePrompt.trim() || !keyframePanelsReady(shot));
      const missingVideoPrompts = pending.filter((shot) => !shot.videoPrompt.trim());

      if (unreferenced.length > 0 || danglingRefs.length > 0) {
        entryStage = "mount-assets";
        progress = BASE_PROGRESS[entryStage];
        missing.push(`${unreferenced.length || danglingRefs.length} 个分镜的有效资产引用`);
      } else if (readyPendingItems < pendingItems.length) {
        entryStage = "prepare-assets";
        progress = progressFor(entryStage, readyPendingItems, pendingItems.length);
        missing.push(`${pendingItems.length - readyPendingItems} 个正式资产`);
      } else if (missingKeyframePrompts.length > 0) {
        entryStage = "write-keyframe-prompts";
        progress = progressFor(entryStage, pendingKeyframes.length - missingKeyframePrompts.length, pendingKeyframes.length);
        missing.push(`${missingKeyframePrompts.length} 份关键帧提示词`);
      } else if (pendingKeyframes.length > 0) {
        entryStage = "generate-keyframes";
        progress = progressFor(entryStage, shots.length - pendingKeyframes.length, shots.length);
        missing.push(`${pendingKeyframes.length} 张优选关键帧`);
      } else if (missingVideoPrompts.length > 0) {
        entryStage = "write-video-prompts";
        progress = progressFor(entryStage, pending.length - missingVideoPrompts.length, pending.length);
        missing.push(`${missingVideoPrompts.length} 份视频提示词`);
      } else {
        entryStage = "generate-videos";
        progress = progressFor(entryStage, videos, shots.length);
        missing.push(`${pending.length} 条优选视频`);
      }
    } else {
      const assemblyRow = get<{ id: string; edl_json: string }>("SELECT id, edl_json FROM assemblies WHERE episode_id=?", episodeId);
      if (!assemblyRow) {
        entryStage = "create-assembly";
        progress = BASE_PROGRESS[entryStage];
        missing.push("总装时间线");
      } else {
        const assembly = getAssembly(assemblyRow.id);
        state = { ...state, assemblyId: assemblyRow.id };
        const currentAssetByShot = new Map(shots.map((shot) => [shot.id, usableSelectedAsset(shot.id, "video")?.id]));
        const coveredShots = new Set(assembly?.clips.filter((clip) =>
          clip.assetExists && currentAssetByShot.get(clip.shotId) === clip.assetId
        ).map((clip) => clip.shotId) ?? []);
        const clipsCurrent = Boolean(assembly) && shots.every((shot) => coveredShots.has(shot.id));
        if (!clipsCurrent) {
          entryStage = "create-assembly";
          progress = BASE_PROGRESS[entryStage];
          missing.push("同步最新优选视频到总装");
        } else {
          preserved.push("现有总装 EDL");
          const assemblyUpdated = Date.parse(assembly!.updatedAt) || 0;
          const currentEdlHash = createHash("sha256").update(assemblyRow.edl_json).digest("hex");
          const currentRenders = assembly!.renders.filter((render) =>
            render.sourceEdlHash
              ? render.sourceEdlHash === currentEdlHash
              : (Date.parse(render.finishedAt ?? render.startedAt ?? render.createdAt) || 0) >= assemblyUpdated - 2_000
          );
          const activeRender = currentRenders.find((render) => render.status === "queued" || render.status === "running");
          const masterRender = currentRenders.find((render) =>
            render.status === "succeeded" && Boolean(render.outputPath && existsSync(render.outputPath))
          );
          if (activeRender) {
            entryStage = "render-master";
            state = { ...state, masterRenderId: activeRender.id };
            progress = BASE_PROGRESS[entryStage];
            missing.push("完成正在进行的无字幕母版");
          } else if (!masterRender) {
            entryStage = assembly!.qc?.ok ? "render-master" : "assembly-qc";
            progress = BASE_PROGRESS[entryStage];
            missing.push(assembly!.qc?.ok ? "无字幕母版" : "总装质量检查");
          } else {
            preserved.push("无字幕母版");
            state = { ...state, masterRenderId: masterRender.id };
            const subtitle = getAssemblySubtitleTrack(assemblyRow.id);
            const subtitleMatches = subtitle?.sourceRenderId === masterRender.id && !subtitle.stale;
            if (!subtitleMatches || !subtitle || subtitle.cues.length === 0) {
              entryStage = "generate-subtitles";
              progress = BASE_PROGRESS[entryStage];
              missing.push("当前母版对应的字幕稿");
            } else if (subtitle.status !== "succeeded" || !subtitle.files.video) {
              entryStage = "render-subtitles";
              state = { ...state, subtitleTrackId: subtitle.id };
              progress = BASE_PROGRESS[entryStage];
              preserved.push(`${subtitle.cues.length} 条字幕`);
              missing.push("字幕成片");
            } else {
              entryStage = "delivery-qc";
              state = { ...state, subtitleTrackId: subtitle.id };
              progress = BASE_PROGRESS[entryStage];
              preserved.push("字幕成片");
              missing.push("最终交付检查");
            }
          }
        }
      }
    }
  }

  const audit: PipelineResumeAudit = {
    scannedAt: nowIso(),
    mode,
    entryStage,
    preserved,
    missing,
    counts: {
      shots: shots.length,
      referencedShots,
      approvedAssets,
      referencedAssets: allItems.length,
      keyframePrompts,
      keyframes,
      videoPrompts,
      videos,
    },
  };
  state = { ...state, resumeAudit: audit };
  const preservedText = preserved.length ? `保留 ${preserved.join("、")}` : "未发现可继承的制作成果";
  const missingText = missing.length ? `将从「${STAGE_LABELS[entryStage]}」开始，只补 ${missing.join("、")}` : "没有缺失项";
  return { stage: entryStage, state, progress, audit, message: `进度扫描完成：${preservedText}；${missingText}` };
}

/** 只读预检：供启动前展示续跑入口，不写流水线或制作数据。 */
export function previewEpisodePipelineResume(
  episodeId: string,
  resplitPolicy: "continue" | "rebuild" = "continue",
) {
  if (!getEpisode(episodeId)) throw new PipelineApiError("EPISODE_NOT_FOUND", "剧集不存在");
  const ignoreExistingShots = resplitPolicy === "rebuild";
  const scanned = auditEpisodeProgress(
    episodeId,
    ignoreExistingShots ? "fresh" : listShots(episodeId).length > 0 ? "continue" : "fresh",
    { ignoreExistingShots },
  );
  return {
    audit: scanned.audit,
    stage: scanned.stage,
    stageLabel: STAGE_LABELS[scanned.stage],
    progress: scanned.progress,
    message: scanned.message,
  };
}

async function tickResplit(baseUrl: string, row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  const mode = assertPipelineTextRoute(config);
  // 运行模式是路由的唯一真相；不再根据一个可能残留的下拉框值猜测通路。
  if (mode === "deepseek") {
    const episode = getEpisode(row.episode_id);
    const preview = await apiCall<{ plan: unknown }>(baseUrl, "POST", `/api/episodes/${row.episode_id}/resplit/preview`, {
      minSeconds: config.minSeconds,
      maxSeconds: config.maxSeconds,
      targetSeconds: config.targetSeconds,
      narrativeEnhancement: true,
      profileId: config.textProfileId,
    }, { timeoutMs: 15 * 60 * 1000 });
    const applied = await apiCall<any>(baseUrl, "POST", `/api/episodes/${row.episode_id}/resplit/apply`, {
      minSeconds: config.minSeconds,
      maxSeconds: config.maxSeconds,
      targetSeconds: config.targetSeconds,
      narrativeEnhancement: true,
      plan: preview.plan,
      force: config.resplitPolicy === "rebuild",
    });
    if (applied.applied === false) {
      throw new PipelineApiError("RESPLIT_NEEDS_CONFIRMATION", applied.message ?? "已有分镜产物，自动流水线不会强制覆盖");
    }
    advance(row, "mount-assets", `正式拆镜已应用，共 ${applied.shots?.length ?? 0} 镜；开始分析资产`);
    return;
  }
  if (!row.active_job_id) {
    const episode = getEpisode(row.episode_id);
    const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/episodes/${row.episode_id}/resplit/codex`, {
      minSeconds: config.minSeconds,
      maxSeconds: config.maxSeconds,
      targetSeconds: config.targetSeconds,
      narrativeEnhancement: true,
      profileId: config.textProfileId,
    });
    setActiveJob(row, activeJobIdFrom(queued), "resplit", row.episode_id, `Codex 正在按正式对白优先规则拆分${episode?.code ?? "本集"}`);
    return;
  }
  const task = await apiCall<any>(baseUrl, "GET", `/api/episodes/${row.episode_id}/resplit/codex/${row.active_job_id}`);
  if (task.status === "queued" || task.status === "running") {
    updatePipeline(row, { message: task.status === "queued" ? "正式拆镜任务排队中" : "正在生成正式拆镜方案" });
    return;
  }
  if (task.status === "retrying") {
    setActiveJob(row, activeJobIdFrom(task), "resplit", row.episode_id, task.note ?? "拆镜首轮未通过校验，正在自动修正");
    return;
  }
  if (task.status !== "succeeded" || !task.plan) {
    throw new PipelineApiError(task.error?.code ?? "RESPLIT_FAILED", task.error?.message ?? "拆镜没有返回可用方案");
  }
  const applied = await apiCall<any>(baseUrl, "POST", `/api/episodes/${row.episode_id}/resplit/apply`, {
    minSeconds: config.minSeconds,
    maxSeconds: config.maxSeconds,
    targetSeconds: config.targetSeconds,
    narrativeEnhancement: true,
    plan: task.plan,
    force: config.resplitPolicy === "rebuild",
  });
  if (applied.applied === false) {
    throw new PipelineApiError("RESPLIT_NEEDS_CONFIRMATION", applied.message ?? "已有分镜产物，自动流水线不会强制覆盖");
  }
  advance(row, "mount-assets", `正式拆镜已应用，共 ${applied.shots?.length ?? task.plan.shots.length} 镜；开始分析资产`);
}

async function tickMount(baseUrl: string, row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  const mode = assertPipelineTextRoute(config);
  if (mode === "deepseek") {
    const preview = await apiCall<{ plan: unknown }>(baseUrl, "POST", `/api/episodes/${row.episode_id}/mount-assets/preview`, {
      profileId: config.textProfileId,
    }, { timeoutMs: 15 * 60 * 1000 });
    const applied = await apiCall<any>(baseUrl, "POST", `/api/episodes/${row.episode_id}/mount-assets/apply`, { plan: preview.plan });
    advance(
      row,
      "prepare-assets",
      `资产挂载完成：新增 ${applied.result?.createdItems ?? 0} 个条目、${applied.result?.addedRefs ?? 0} 条引用；开始补齐缺失资产`,
      { assetPhases: {} },
    );
    return;
  }
  if (!row.active_job_id) {
    const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/episodes/${row.episode_id}/mount-assets/codex`, {
      profileId: config.textProfileId,
    });
    setActiveJob(row, activeJobIdFrom(queued), "mount-assets", row.episode_id, "Codex 正在逐镜分析人物、场景和道具");
    return;
  }
  const task = await apiCall<any>(baseUrl, "GET", `/api/episodes/${row.episode_id}/mount-assets/codex/${row.active_job_id}`);
  if (task.status === "queued" || task.status === "running") {
    updatePipeline(row, { message: task.status === "queued" ? "资产挂载分析排队中" : "正在核对资产库与分镜实体" });
    return;
  }
  if (task.status === "retrying") {
    setActiveJob(row, activeJobIdFrom(task), "mount-assets", row.episode_id, task.note ?? "资产分析首轮未通过校验，正在自动修正");
    return;
  }
  if (task.status !== "succeeded" || !task.plan) {
    throw new PipelineApiError(task.error?.code ?? "MOUNT_FAILED", task.error?.message ?? "资产分析没有返回可用方案");
  }
  const applied = await apiCall<any>(baseUrl, "POST", `/api/episodes/${row.episode_id}/mount-assets/apply`, { plan: task.plan });
  advance(
    row,
    "prepare-assets",
    `资产挂载完成：新增 ${applied.result?.createdItems ?? 0} 个条目、${applied.result?.addedRefs ?? 0} 条引用；开始补齐缺失资产`,
    { assetPhases: {} },
  );
}

function hasAiDesignBrief(item: NonNullable<ReturnType<typeof getAssetItem>>): boolean {
  try {
    const spec = JSON.parse(item.specJson || "{}") as { aiDesignBrief?: unknown };
    const workflow = assetPreparationWorkflow(item);
    // 新建资产必须明确进入 approved；没有门禁字段的是历史资产，继续兼容旧判定。
    return workflow ? workflow.status === "brief-approved" && Boolean(spec.aiDesignBrief) : Boolean(spec.aiDesignBrief);
  } catch {
    return false;
  }
}

function reviewProfileFor(config: EpisodePipelineConfig, visual = false): string {
  const mode = config.automationMode ?? "codex";
  if (visual && mode === "deepseek") return "";
  if (config.reviewProfileId) {
    const reviewProfile = getProfile(config.reviewProfileId);
    if (reviewProfile && modeAllowsAdapter(mode, "text", reviewProfile.adapter)) return reviewProfile.id;
  }
  if (mode === "codex") return "text-codex-local";
  return config.textProfileId;
}
function reviewedPrompt(base: string, review: AutoReviewResult, label = "自动审核修正要求"): string {
  if (review.status !== "fail") return base;
  const details = [review.feedback, ...review.issues].filter(Boolean).join("；");
  if (!details) return base;
  const managed = /\n?【系统自动审核修正·开始】[\s\S]*?【系统自动审核修正·结束】\n?/gu;
  const legacy = /\n?【自动审核修正要求（必须落实）】[\s\S]*$/gu;
  const clean = base.replace(managed, "\n").replace(legacy, "").trim();
  return `${clean}\n【系统自动审核修正·开始】\n【${label}（必须落实）】\n${details}\n【系统自动审核修正·结束】`;
}

export function keyframeAssetCoverageIssue(shot: NonNullable<ReturnType<typeof getShot>>): string | null {
  const episode = getEpisode(shot.episodeId);
  if (!episode) return "分镜所属剧集不存在";
  const refs = listShotAssetRefs(shot.id);
  const unready = refs.filter((ref) => !ref.ready);
  if (unready.length > 0) {
    return `已挂载资产尚未就绪：${unready.map((ref) => ref.item?.title ?? ref.itemId).join("、")}`;
  }
  const mountedCharacterItems = refs
    .filter((ref) => ref.item?.kind === "character" && ref.ready)
    .map((ref) => getAssetItem(ref.itemId))
    .filter((item): item is NonNullable<ReturnType<typeof getAssetItem>> => Boolean(item));
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  // 只从原始分镜叙事判断出场。关键帧提示词及自动审核可能引用界面名称或泛称，
  // 不能让这些派生文本反向创造新人物并污染本镜参考图。
  const source = [shot.prompt, spec.firstFrame, spec.lastFrame, spec.beats, ...shot.focusCharacters]
    .map((value) => typeof value === "string" ? value : JSON.stringify(value ?? "")).join("\n");
  const characterItems = listAssetItems({ dramaId: episode.dramaId, kind: "character" });
  const knownNames = [...new Set(
    characterItems
      .map((item) => item.entityName.trim())
      .filter((name) => name.length >= 2 && hasVisibleCharacterMention(name, source)),
  )];
  const readyApproved = (item: (typeof characterItems)[number]) => {
    if (item.status !== "approved" || !item.approvedAssetId) return false;
    const asset = listAssetsByItem(item.id).find((candidate) => candidate.id === item.approvedAssetId);
    return Boolean(asset?.path && existsSync(asset.path));
  };
  // 挂载分析可能漏掉背景或配角。只补同剧、同角色、同版本且正式图片确实在盘的
  // 面部/全身配对资产；没有合格配对时仍由下方质量闸门阻断生图。
  for (const name of knownNames) {
    const directMounted = mountedCharacterItems.filter((item) => item.entityName === name);
    const coveredByComposite = mountedCharacterItems.some((item) => item.entityName !== name &&
      [item.entityName, item.title].some((value) => String(value ?? "").includes(name)));
    if (coveredByComposite && directMounted.length === 0) continue;
    const variants = [...new Set(characterItems.filter((item) => item.entityName === name).map((item) => item.variant))]
      .sort((a, b) => (directMounted.some((item) => item.variant === a) ? -1 : 0)
        - (directMounted.some((item) => item.variant === b) ? -1 : 0)
        || (a === "A" ? -1 : 0) - (b === "A" ? -1 : 0)
        || a.localeCompare(b));
    const pair = variants.map((variant) => {
      const candidates = characterItems.filter((item) => item.entityName === name && item.variant === variant && readyApproved(item));
      return [candidates.find((item) => item.itemType === "identity-face"), candidates.find((item) => item.itemType === "stage-outfit")];
    }).find((items) => items.every(Boolean));
    if (!pair) continue;
    for (const item of pair) {
      if (!item || refs.some((ref) => ref.itemId === item.id)) continue;
      const attached = addShotAssetRef({ shotId: shot.id, itemId: item.id });
      if (!attached.ok && attached.error.code !== "REF_EXISTS") return `人物「${name}」自动补挂失败：${attached.error.message}`;
    }
  }
  const currentRefs = listShotAssetRefs(shot.id);
  const newlyUnready = currentRefs.filter((ref) => !ref.ready || (ref.resolvedPath && !existsSync(ref.resolvedPath)));
  if (newlyUnready.length > 0) {
    return `已挂载资产尚未就绪：${newlyUnready.map((ref) => ref.item?.title ?? ref.itemId).join("、")}`;
  }
  const currentCharacters = currentRefs
    .filter((ref) => ref.item?.kind === "character" && ref.ready)
    .map((ref) => getAssetItem(ref.itemId))
    .filter((item): item is NonNullable<ReturnType<typeof getAssetItem>> => Boolean(item));
  // 只认资产实体名或标题中的明确角色身份。提示词和 spec 可能提及其他人物的关系，
  // 不能把“林见星资产说明里提到螺丝”误判成螺丝本人已经挂载。
  const missing = knownNames.filter((name) => !currentCharacters.some((item) =>
    [item.entityName, item.title].some((value) => String(value ?? "").includes(name)),
  ));
  return missing.length > 0 ? `提示词明确出现人物「${missing.join("、")}」，但本镜没有挂载并就绪的人物资产` : null;
}

/** 只修复已确认挂载、仍有效且有合法剧情用途的资产，不自动杜撰资产或撤销人工作废。 */
export function repairableMountedAssets(shot: Shot): string[] {
  const episode = getEpisode(shot.episodeId);
  if (!episode || inspectPropContinuity(shot.id).length) return [];
  const missing = listShotAssetRefs(shot.id).filter((ref) => !ref.ready || !ref.resolvedPath || !existsSync(ref.resolvedPath));
  if (!missing.length || missing.some((ref) => {
    const item = getAssetItem(ref.itemId);
    return !item || item.status === "archived" || (item.dramaId && item.dramaId !== episode.dramaId)
      || propAssetPreparationIssue(item.id, new Set([shot.id]));
  })) return [];
  return [...new Set(missing.map((ref) => ref.itemId))];
}

function returnToAssetPreparation(row: PipelineRow, shot: Shot, itemIds: string[]): void {
  const state = pipelineState(row);
  const phases = { ...state.assetPhases };
  for (const id of itemIds) delete phases[id];
  updatePipeline(row, { stage: "prepare-assets",
    activeJobId: null, error: null,
    state: { ...clearActiveState(row, state), assetPhases: phases,
      assetRepair: { returnStage: row.stage as "generate-keyframes" | "generate-videos", shotId: shot.id, itemIds, requestedAt: nowIso() } },
    message: `${shot.code} 检测到 ${itemIds.length} 个已挂载资产未就绪，自动返回设定、候选生成和审核批准；补齐后继续原检查点，不提交本镜付费任务。` });
}

function reviewWarning(review: AutoReviewResult): string[] {
  if (review.status === "pass") return [];
  if (review.status === "fail") return ["自动审核未通过：" + [review.feedback, ...review.issues].filter(Boolean).join("；")];
  return [review.skippedReason || "自动审核已跳过"];
}

async function auditAssetBrief(config: EpisodePipelineConfig, item: NonNullable<ReturnType<typeof getAssetItem>>, brief: any): Promise<AutoReviewResult> {
  if (config.autoReviewEnabled === false) {
    return { status: "skipped", score: 0, issues: [], feedback: "", skippedReason: "自动审核已关闭" };
  }
  return runAutoReview({
    kind: "asset-brief",
    profileId: reviewProfileFor(config),
    content: JSON.stringify({ item: { title: item.title, kind: item.kind, category: item.category, itemType: item.itemType }, brief,
      designFeedback: composeAssetDesignFeedback(item.id).block }, null, 2),
    rubric: [
      "资产设计稿必须继承项目视觉母系统的画风、材质、色彩和世界观。",
      "人物与服装必须保持唯一身份，不得随意改变脸型、年龄、性别、发型或既有服装。",
      "道具必须是独立物件展示，不得出现人物、手部或无关场景。",
      "场景必须描述稳定空间结构，不能绑定只在单镜出现的短暂事件。",
      "生图提示词必须足够完整，包含主体、形体或空间、材质、配色、世界观、画风、构图与展示方式。",
      "负向提示词不得与正向提示词矛盾，不能出现待补充、自行发挥等占位语。",
      "具体撤下和未解决驳回的造型反馈须落实到设定正文，最新反馈优先，不得恢复已被用户否定的旧造型。含义不明或仅操作性的理由不擅自推断造型。",
    ].join("\n"),
  });
}

function shotSpecWithReview(specJson: string, key: string, review: AutoReviewResult): string {
  let spec: Record<string, unknown> = {};
  try { spec = JSON.parse(specJson || "{}") as Record<string, unknown>; } catch { spec = {}; }
  const autoReview = typeof spec.autoReview === "object" && spec.autoReview ? spec.autoReview as Record<string, unknown> : {};
  return JSON.stringify({ ...spec, autoReview: { ...autoReview, [key]: { ...review, checkedAt: nowIso() } } });
}

async function auditShotPrompt(
  config: EpisodePipelineConfig,
  shot: NonNullable<ReturnType<typeof getShot>>,
  target: "keyframe" | "video",
  prompt: string,
  panels: unknown,
): Promise<AutoReviewResult> {
  if (config.autoReviewEnabled === false) {
    return { status: "skipped", score: 0, issues: [], feedback: "", skippedReason: "自动审核已关闭" };
  }
  const refs = listShotAssetRefs(shot.id).map((ref) => {
    const item = getAssetItem(ref.itemId);
    return { role: ref.role, uid: item?.uid, title: item?.title, type: item?.itemType };
  });
  const review = await runAutoReview({
    kind: target === "keyframe" ? "keyframe-prompt" : "video-prompt",
    profileId: reviewProfileFor(config),
    content: JSON.stringify({ shot: target === "video" ? videoStory(shot)
      : { code: shot.code, title: shot.title, prompt: shot.prompt, durationMs: shot.durationMs }, prompt,
      panels: target === "keyframe" ? panels : undefined, references: refs,
      videoFeedback: target === "video" ? videoFeedbackContext(shot) : undefined }, null, 2),
    imagePaths: target === "video" && getProfile(reviewProfileFor(config))?.adapter === "codex-agent"
      ? planShotReferences(shot.id, "video").references.flatMap((ref) => ref.path ? [ref.path] : []) : undefined,
    rubric: target === "keyframe"
      ? [
        "关键帧提示词必须把剧情拆成 First、过渡1、过渡2、Last 四个连续状态，且每格描述完整。",
        "所有人物的面部、发型、服装、体型与道具必须与已挂载资产一致，不得串脸、换装或引入未挂载人物。",
        "场景、光线、画风和空间连续性必须明确；必须保留合法的 2×2 四宫格与细分隔线，但不能出现字幕、面板标签、装饰性参考图框、画中画或四宫格内部的额外分屏。",
        "镜头、动作、对白时间和画面信息不得遗漏。",
      ].join("\n")
      : [
        "视频正文只写动态执行；参考图角色映射由系统另行提供，不要求在正文重复附件说明、外貌、资产属性或生图修正。",
        "2–4个自然因果动作阶段连续覆盖完整时长，四格只表示先后视觉状态，不要求等分或逐格标签；不擅自改变确认分镜的机位与切换。",
        "必须保持人物身份、服装、场景、道具连续，禁止角色互换、分身、换脸和未挂载人物。",
        "对白、旁白、动作、镜头运动和尾帧交接必须完整。",
        "不能出现无法由参考图和分镜支持的新剧情、新角色或新物件。",
        "有效视频驳回应转成正文中的可执行指令；不能只在末尾附加投诉、旧图修正或审核意见。没有图像输入时不猜测像素。",
      ].join("\n"),
  });
  if (target === "video" && review.status === "skipped") {
    throw new PipelineApiError("VIDEO_PROMPT_AUDIT_UNAVAILABLE", review.skippedReason ?? "视频提示词审核暂不可用，未放行付费生成。");
  }
  return review;
}

export async function auditAssetImage(config: EpisodePipelineConfig, item: NonNullable<ReturnType<typeof getAssetItem>>, assetPath: string): Promise<AutoReviewResult> {
  if (config.autoReviewEnabled === false) {
    return { status: "skipped", score: 0, issues: [], feedback: "", skippedReason: "自动审核已关闭" };
  }
  const typeRule = item.itemType === "prop-master"
    ? "画面中只能出现该物件本身，不得出现人物、手部、其他道具或无关场景。"
    : item.itemType === "location-master"
      ? "画面应展示稳定空间结构，不得出现无关人物或单镜事件。"
      : "人物或服装资产应保持唯一身份，展示完整造型，不得串脸、换装或混入其他人物。";
  const reviewProfileId = reviewProfileFor(config, true);
  if (!reviewProfileId) {
    return { status: "skipped", score: 0, issues: [], feedback: "", skippedReason: "DeepSeek 模式没有图片视觉审核通道，已跳过 AI 图片审核" };
  }
  return runAutoReview({
    kind: "asset-image",
    profileId: reviewProfileId,
    imagePaths: [assetPath],
    content: JSON.stringify({ item: { title: item.title, kind: item.kind, category: item.category, itemType: item.itemType, prompt: item.prompt, negativePrompt: item.negativePrompt } }, null, 2),
    rubric: [
      "生成图必须与资产设计稿和项目视觉母系统一致。",
      typeRule,
      "画面必须干净、主体完整，不能出现文字、编号、拼贴、网格、画中画或低质量伪影。",
      "不得出现与当前资产无关的额外主体。",
    ].join("\n"),
  });
}

async function applyAssetBrief(baseUrl: string, itemId: string, result: any, review?: AutoReviewResult, feedbackSignature?: string): Promise<void> {
  const issue = assetBriefFeedbackIssue(itemId, feedbackSignature);
  if (issue) throw new PipelineApiError(issue.code, issue.message);
  const item = getAssetItem(itemId);
  let currentSpec: Record<string, unknown> = {};
  try { currentSpec = JSON.parse(item?.specJson || "{}") as Record<string, unknown>; } catch { currentSpec = {}; }
  const approved = approveAssetDesignBrief(itemId, result, {
    approvedBy: "episode-automation",
    feedbackSignature,
    extraSpec: {
      autoReview: review ? { brief: { ...review, checkedAt: nowIso() } } : currentSpec.autoReview,
    },
  });
  if (!approved) throw new PipelineApiError("ASSET_BRIEF_APPROVAL_FAILED", "AI 资产设定生成成功，但自动审批落库失败");
}

async function tickPrepareAssets(baseUrl: string, row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  const pendingShots = shotsNeedingVideo(row.episode_id);
  if (pendingShots.length === 0) {
    advance(row, "create-assembly", "现有优选视频已经覆盖全镜；跳过上游补全，继续安全自动总装");
    return;
  }
  const state = pipelineState(row);
  const skipped = skippedTargetIds(state);
  const pendingIds = new Set(pendingShots.map((shot) => shot.id));
  const referencedItems = uniqueReferencedItems(row.episode_id, pendingIds);
  const storyBlocked = referencedItems.filter((item) => propAssetPreparationIssue(item.id, pendingIds));
  const items = referencedItems.filter((item) => !skipped.has(item.id) && !storyBlocked.some((blocked) => blocked.id === item.id));
  const ready = items.filter(approvedAssetItemReady).length;
  const activeTarget = row.active_job_id && state.activeTargetId ? getAssetItem(state.activeTargetId) : undefined;
  const target = activeTarget ?? items.find((item) => !approvedAssetItemReady(item));
  updatePipeline(row, { progress: progressFor(row.stage, ready + skipped.size, ready + skipped.size + items.length - ready) });
  if (!target) {
    if (state.assetRepair) {
      const repairShot = getShot(state.assetRepair.shotId);
      if (repairShot && listShotAssetRefs(repairShot.id).some((ref) => !ref.ready || !ref.resolvedPath || !existsSync(ref.resolvedPath))) {
        throw new PipelineApiError("ASSET_PREPARATION_EXHAUSTED", `${repairShot.code} 的挂载资产仍未就绪，不能把未完成资产计成完成。请核对作废、跳过或剧情冲突项。`);
      }
      advance(row, state.assetRepair.returnStage, "已挂载资产补齐完成，继续原生成检查点；已有成果全部保留", { assetRepair: undefined });
      return;
    }
    const skippedNote = skipped.size > 0 ? `；已跳过 ${skipped.size} 个失败资产` : "";
    const storyNote = storyBlocked.length ? `；另有 ${storyBlocked.length} 个资产因剧情用途争议暂未生成，相关镜头仍须通过逐镜闸门` : "";
    advance(row, "write-keyframe-prompts", `本集引用的 ${items.length} 个可用资产均已批准${skippedNote}${storyNote}；开始逐镜编写关键帧提示词`);
    return;
  }

  const phases = { ...(state.assetPhases ?? {}) };
  if (target.status === "archived") throw new PipelineApiError("ASSET_PREPARATION_EXHAUSTED", `「${target.title}」已经作废，请先修正挂载；自动化不会恢复作废资产。`);
  const rejected = new Set(listRejections("asset-item", target.id).filter((entry) => !entry.resolved).map((entry) => entry.assetId));
  const withdrawn = new Set(all<{ asset_id: string }>("SELECT asset_id FROM asset_events WHERE item_id=? AND action='unapproved' AND asset_id IS NOT NULL", target.id).map((entry) => entry.asset_id));
  const existingCandidate = listAssetsByItem(target.id).find((candidate) => candidate.kind === "image"
    && !rejected.has(candidate.id) && !withdrawn.has(candidate.id) && candidate.path && existsSync(candidate.path));
  const hasBrief = hasAiDesignBrief(target);
  const workflow = assetPreparationWorkflow(target);
  const reusableCandidate = existingCandidate && (!workflow || workflow.status === "brief-approved");
  // 挂载阶段会写入一条粗提示词，不能因此跳过 AI 设计优化。
  // 只有已有 AI 设计稿，或已经有可用候选图时，才直接进入生图。
  const phase = row.active_job_id ? (state.activeAction === "asset-brief" ? "brief" : "image")
    : (hasBrief || reusableCandidate)
    ? (phases[target.id] === "done" ? "image" : phases[target.id] ?? "image")
    : "brief";
  if (!row.active_job_id) {
    const existingJob = get<{ id: string; capability: string }>(`SELECT id,capability FROM jobs
      WHERE target_type='asset-item' AND target_id=? AND status IN ('queued','running')
      AND (capability='image' OR (capability='text' AND json_extract(input_json,'$.options.assetBriefTask')=1))
      ORDER BY created_at DESC,rowid DESC LIMIT 1`, target.id);
    if (existingJob) {
      setActiveJob(row, existingJob.id, existingJob.capability === "text" ? "asset-brief" : "asset-image", target.id,
        `自动接回「${target.title}」现有资产任务，不重复提交`);
      return;
    }
  }
  if (phase === "brief") {
    if (!row.active_job_id) {
      updatePipeline(row, { state: { ...state, activeAction: "asset-brief", activeTargetId: target.id }, message: `正在完善资产设定：${target.title}` });
      const result = await apiCall<any>(baseUrl, "POST", `/api/asset-items/${target.id}/design-brief`, {
        profileId: config.textProfileId,
        autoApprove: false,
      });
      if (result.mode === "immediate" && result.result) {
        const review = await auditAssetBrief(config, target, result.result);
        await applyAssetBrief(baseUrl, target.id, {
          ...result.result,
          prompt: reviewedPrompt(result.result.prompt, review),
          negativePrompt: reviewedPrompt(result.result.negativePrompt, review, "自动审核负向要求"),
          warnings: [...(result.result.warnings ?? []), ...reviewWarning(review)],
        }, review, result.feedbackSignature);
        phases[target.id] = "image";
        updatePipeline(row, { state: { ...clearActiveState(row, state), assetPhases: phases }, message: review.status === "fail" ? `「${target.title}」设计稿已审核并补充修正要求，准备生成候选图` : `已完善「${target.title}」设定，准备生成候选图` });
        return;
      }
      setActiveJob(row, activeJobIdFrom(result), "asset-brief", target.id, `正在完善资产设定：${target.title}`);
      return;
    }
    const task = await apiCall<any>(baseUrl, "GET", `/api/asset-items/${target.id}/design-brief/${row.active_job_id}`);
    if (task.status === "queued" || task.status === "running") {
      updatePipeline(row, { message: `正在完善资产设定：${target.title}` });
      return;
    }
    if (task.status === "retrying") {
      setActiveJob(row, activeJobIdFrom(task), "asset-brief", target.id, task.note ?? `正在修正「${target.title}」资产设定`);
      return;
    }
    if (task.status !== "succeeded" || !task.result) {
      throw new PipelineApiError(task.error?.code ?? "ASSET_BRIEF_FAILED", task.error?.message ?? `「${target.title}」资产设定失败`);
    }
    const review = await auditAssetBrief(config, target, task.result);
    await applyAssetBrief(baseUrl, target.id, {
      ...task.result,
      prompt: reviewedPrompt(task.result.prompt, review),
      negativePrompt: reviewedPrompt(task.result.negativePrompt, review, "自动审核负向要求"),
      warnings: [...(task.result.warnings ?? []), ...reviewWarning(review)],
    }, review, task.feedbackSignature);
    phases[target.id] = "image";
    updatePipeline(row, {
      activeJobId: null,
      state: { ...clearActiveState(row, state), assetPhases: phases },
      message: review.status === "fail" ? `「${target.title}」设计稿已审核并补充修正要求，准备生成候选图` : `已完善「${target.title}」设定，准备生成候选图`,
    });
    return;
  }

  if (phase === "image") {
    if (!row.active_job_id) {
      if (existingCandidate?.id) {
        updatePipeline(row, { state: { ...state, activeAction: "asset-image", activeTargetId: target.id }, message: `正在审核现有候选：${target.title}` });
        const review = await auditAssetImage(config, target, existingCandidate.path);
        if (review.status === "fail") {
          const reason = [review.feedback, ...review.issues].filter(Boolean).join("；") || "自动审核未通过";
          await apiCall(baseUrl, "POST", `/api/asset-items/${target.id}/reject`, { assetId: existingCandidate.id, reason });
          throw new PipelineApiError("ASSET_IMAGE_REVIEW_FAILED", `「${target.title}」现有候选审核未通过：${reason}`);
        }
        await apiCall(baseUrl, "POST", `/api/asset-items/${target.id}/approve`, { assetId: existingCandidate.id });
        phases[target.id] = "done";
        updatePipeline(row, { state: { ...clearActiveState(row, state), assetPhases: phases }, message: `已自动批准现有候选：${target.title}` });
        return;
      }
      updatePipeline(row, { state: { ...state, activeAction: "asset-image", activeTargetId: target.id }, message: `正在生成资产候选：${target.title}` });
      const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/asset-items/${target.id}/generate`, {
        profileId: config.imageProfileId,
      });
      setActiveJob(row, activeJobIdFrom(queued), "asset-image", target.id, `正在生成资产候选：${target.title}`);
      return;
    }
    const { job } = await apiCall<{ job: PipelineJob }>(baseUrl, "GET", `/api/jobs/${row.active_job_id}`);
    ensureSucceededJob(job);
    if (job.status === "queued" || job.status === "running") {
      updatePipeline(row, { message: `正在生成资产候选：${target.title}` });
      return;
    }
    const assetId = job.output?.assetId;
    if (!assetId) throw new PipelineApiError("ASSET_OUTPUT_MISSING", `「${target.title}」生成完成但没有候选图编号`);
    const candidate = getAsset(assetId);
    if (!candidate?.path || !existsSync(candidate.path)) {
      throw new PipelineApiError("ASSET_OUTPUT_FILE_MISSING", `「${target.title}」候选图没有成功落盘`);
    }
    const imageReview = await auditAssetImage(config, target, candidate.path);
    if (imageReview.status === "fail") {
      const reason = [imageReview.feedback, ...imageReview.issues].filter(Boolean).join("；") || "自动审核未通过";
      await apiCall(baseUrl, "POST", `/api/asset-items/${target.id}/reject`, { assetId, reason });
      throw new PipelineApiError("ASSET_IMAGE_REVIEW_FAILED", `「${target.title}」自动审核未通过：${reason}`);
    }
    await apiCall(baseUrl, "POST", `/api/asset-items/${target.id}/approve`, { assetId });
    phases[target.id] = "done";
    updatePipeline(row, {
      activeJobId: null,
      state: { ...clearActiveState(row, state), assetPhases: phases },
      message: imageReview.status === "skipped"
        ? `已生成并自动批准资产：${target.title}；图片 AI 审核已跳过（${imageReview.skippedReason ?? "审核组合不支持图片"}）`
        : `已生成并通过自动审核资产：${target.title}`,
    });
  }
}

/** Video text review is a rewrite/review loop, never an append-and-submit shortcut. */
async function tickVideoPromptStage(baseUrl: string, row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  const state = pipelineState(row);
  if (state.videoPromptTransportRetry && Date.parse(state.videoPromptTransportRetry.retryAt) > Date.now()) return;
  const shots = listShots(row.episode_id).filter((shot) => !usableSelectedAsset(shot.id, "video"));
  const repairs = { ...(state.videoPromptRepairs ?? {}) };
  const sourceOf = (shot: Shot) => videoSourceSignature(shot, config.jimengModel ?? "");
  const exhausted = (shot: Shot) => {
    const record = repairs[shot.id];
    return record?.sourceSignature === sourceOf(shot) && record.attempts > MAX_VIDEO_PROMPT_REWRITES && !videoPromptReadiness(shot).ready;
  };
  const blockedBasis = (shot: Shot) => activeVideoFeedback(shot).some((item) => item.scope === "story" || item.scope === "reference");
  const shot = row.active_job_id && state.activeTargetId ? getShot(state.activeTargetId)
    : shots.find((item) => !blockedBasis(item) && !exhausted(item) && (!item.videoPrompt.trim() || !videoPromptReadiness(item).ready));
  if (!shot) {
    const blocked = shots.filter((item) => blockedBasis(item) || exhausted(item));
    if (blocked.length) {
      updatePipeline(row, { status: "attention", activeJobId: null, state: clearActiveState(row, state),
        error: { code: "VIDEO_PROMPT_REPAIR_REQUIRED", message: "未通过的视频提示词不会提交付费生成，也不会计为完成。" },
        message: `${blocked.map((item) => item.code).join("、")} 视频提示词或剧情依据待修复；其他独立镜头的文字已处理。` });
    } else advance(row, "generate-videos", "视频独立提示词已完成审核；开始逐镜生成视频");
    return;
  }
  const feedback = repairs[shot.id]?.sourceSignature === sourceOf(shot) ? repairs[shot.id].feedback : "";
  const prepared = prepareShotPromptRequest(shot.id, "video", {
    videoModel: config.jimengModel, videoProfileId: config.videoProfileId, reviewFeedback: feedback,
  });
  if (!prepared.ok) throw new PipelineApiError(prepared.error.code, prepared.error.message);
  const workflowId = videoPromptWorkflowId(row.run_id, shot.id, prepared.request.videoSourceSignature,
    repairs[shot.id]?.sourceSignature === sourceOf(shot) ? repairs[shot.id].attempts : 0);
  const checkpoint = (phase: "writing" | "audit" | "saving", jobId = row.active_job_id): boolean => {
    const latest = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", row.id);
    if (!latest || latest.status !== "running" || latest.run_id !== row.run_id) return false;
    const fresh = pipelineState(latest);
    updatePipeline(latest, { activeJobId: jobId, state: { ...fresh,
      activeAction: "video-prompt", activeTargetId: shot.id,
      videoPromptWorkflows: { ...fresh.videoPromptWorkflows, [shot.id]: { id: workflowId, jobId: jobId ?? undefined, phase } },
    } });
    row = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", row.id)!;
    return true;
  };
  const finish = async (result: { prompt: string; sourceSignature?: string; referenceManifest?: string }) => {
    if (!checkpoint("audit")) return;
    const current = getShot(shot.id)!;
    // An asynchronous audit must not accept a result for replaced references/story.
    const source = sourceOf(current);
    const audit = config.autoReviewEnabled !== false && row.active_job_id
      ? videoPromptAuditTask(row.active_job_id, shot.id, result.prompt, reviewProfileFor(config)) : undefined;
    if (audit?.status === "pending") {
      updatePipeline(row, { message: `${shot.code} ${audit.note}` });
      return;
    }
    const review = audit?.status === "completed" ? audit.review
      : await auditShotPrompt(config, current, "video", result.prompt, []);
    if (config.autoReviewEnabled !== false && review.status === "skipped") {
      throw new PipelineApiError("VIDEO_PROMPT_AUDIT_UNAVAILABLE", review.skippedReason ?? "文字审核不可用，候选保留，未放行生视频");
    }
    if (source !== sourceOf(getShot(shot.id)!)) {
      updatePipeline(row, { activeJobId: null, state: clearActiveState(row, pipelineState(row)), message: `${shot.code} 审核期间依据变化，将按新版本重写` });
      return;
    }
    const latest = getShot(shot.id)!;
    if (!checkpoint("saving")) return;
    await apiCall(baseUrl, "PATCH", `/api/shots/${shot.id}`, {
      videoPrompt: result.prompt, videoPromptModel: config.jimengModel ?? "",
      videoPromptSourceSignature: result.sourceSignature, videoPromptReferenceManifest: result.referenceManifest,
      specJson: shotSpecWithReview(latest.specJson, "video", review),
    });
    if (review.status === "fail") {
      const previous = repairs[shot.id];
      repairs[shot.id] = { sourceSignature: source, attempts: previous?.sourceSignature === source ? previous.attempts + 1 : 1,
        feedback: [review.feedback, ...review.issues].filter(Boolean).join("；") };
    } else delete repairs[shot.id];
    const workflows = { ...pipelineState(row).videoPromptWorkflows };
    delete workflows[shot.id];
    updatePipeline(row, { activeJobId: null,
      state: { ...clearActiveState(row, pipelineState(row)), videoPromptRepairs: repairs, videoPromptWorkflows: workflows },
      message: review.status === "fail" ? `${shot.code} 审核未通过，将吸收意见重写并复审，不追加意见直接生视频`
        : `${shot.code} 视频动态提示词已完成${review.status === "pass" ? "并通过复审" : "（自动审核已关闭）"}` });
  };
  if (!row.active_job_id) {
    const mode = assertPipelineTextRoute(config);
    const existing = recoverVideoPromptJob({ shotId: shot.id, profileId: config.textProfileId, workflowId,
      sourceSignature: prepared.request.videoSourceSignature, manifest: prepared.request.videoReferenceManifest,
      model: prepared.request.videoModel, feedback, notBefore: row.created_at });
    if (existing) {
      if (!checkpoint("writing", existing)) return;
      updatePipeline(row, { message: `${shot.code} 已接回原视频提示词任务，将继续原审核/保存，不重新写作` });
    } else {
      // POST已执行但响应丢失时，这个永久工作流键及本地检索都会复用原结果。
      if (!checkpoint("writing", null)) return;
      const queued = await apiCall<any>(baseUrl, "POST", `/api/shots/${shot.id}/write-prompt${mode === "codex" ? "/codex" : ""}`, {
        target: "video", profileId: config.textProfileId, videoModel: config.jimengModel,
        videoProfileId: config.videoProfileId, pipelineTextReview: true,
        videoPromptWorkflowId: workflowId, reviewFeedback: feedback || undefined,
      });
      if (queued.prompt) { await finish(queued); return; }
      if (!checkpoint("writing", activeJobIdFrom(queued))) return;
      updatePipeline(row, { message: `正在独立编写 ${shot.code} 视频提示词` });
      return;
    }
  }
  const task = await apiCall<any>(baseUrl, "GET", `/api/shots/${shot.id}/write-prompt/codex/${row.active_job_id}`);
  if (pipelineState(row).videoPromptTransportRetry) {
    const fresh = pipelineState(row); delete fresh.videoPromptTransportRetry;
    updatePipeline(row, { state: fresh, message: `${shot.code} 本机连接已恢复；继续原写作/审核任务` });
    row = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", row.id)!;
  }
  if (task.status === "queued" || task.status === "running") return;
  if (task.status === "retrying") { setActiveJob(row, activeJobIdFrom(task), "video-prompt", shot.id, task.note); return; }
  if (task.status !== "succeeded" || !task.result?.prompt) {
    if (task.error?.code === "VIDEO_PROMPT_SOURCE_CHANGED" || task.error?.message?.includes("写作期间")) {
      updatePipeline(row, { activeJobId: null, state: clearActiveState(row, state), message: `${shot.code} 依据变化，重新发起文字写作` });
      return;
    }
    throw new PipelineApiError(task.error?.code ?? "PROMPT_FAILED", task.error?.message ?? "视频提示词没有返回可用结果");
  }
  await finish(task.result);
}

async function tickPromptStage(
  baseUrl: string,
  row: PipelineRow,
  config: EpisodePipelineConfig,
  target: "keyframe" | "video",
): Promise<void> {
  if (target === "video") return tickVideoPromptStage(baseUrl, row, config);
  const shots = listShots(row.episode_id);
  const state = pipelineState(row);
  const skipped = skippedTargetIds(state);
  const relevantShots = shots.filter((shot) => !skipped.has(shot.id) && !usableSelectedAsset(shot.id, "video") && (
    !usableSelectedAsset(shot.id, "image")
  ));
  const complete = shots.length - relevantShots.length;
  updatePipeline(row, { progress: progressFor(row.stage, complete, shots.length) });
  const activeShot = row.active_job_id && state.activeTargetId ? getShot(state.activeTargetId) : undefined;
  if (activeShot && !relevantShots.some((candidate) => candidate.id === activeShot.id)) {
    updatePipeline(row, {
      activeJobId: null,
      state: clearActiveState(row, state),
      message: `${activeShot.code} 已有更后序的有效成果，保留现有成果并跳过该补全任务`,
    });
    return;
  }
  const shot = activeShot ?? relevantShots.find((candidate) => target === "keyframe"
    ? !candidate.keyframePrompt.trim() || !keyframePanelsReady(candidate)
    : !candidate.videoPrompt.trim());
  if (!shot) {
    advance(
      row,
      target === "keyframe" ? "generate-keyframes" : "generate-videos",
      target === "keyframe" ? "全镜关键帧提示词已写入；开始生成关键帧总图" : "全镜视频提示词已写入；开始逐镜生成视频",
    );
    return;
  }
  const mode = assertPipelineTextRoute(config);
  if (mode === "deepseek") {
    updatePipeline(row, {
      state: { ...state, activeAction: target + "-prompt", activeTargetId: shot.id },
      message: `正在编写 ${shot.code} ${target === "keyframe" ? "关键帧" : "视频"}提示词`,
    });
    const result = await apiCall<{ prompt?: string; panels?: unknown }>(baseUrl, "POST", `/api/shots/${shot.id}/write-prompt`, {
      target,
      profileId: config.textProfileId,
    });
    if (!result.prompt) {
      throw new PipelineApiError("PROMPT_FAILED", `${shot.code} 提示词没有返回可用结果`);
    }
    const review = await auditShotPrompt(config, shot, target, result.prompt, result.panels ?? []);
    const finalPrompt = reviewedPrompt(result.prompt, review);
    await apiCall(baseUrl, "PATCH", `/api/shots/${shot.id}`, target === "keyframe"
      ? { keyframePrompt: finalPrompt, keyframePanels: result.panels ?? [], specJson: shotSpecWithReview(shot.specJson, target, review) }
      : { videoPrompt: finalPrompt, specJson: shotSpecWithReview(shot.specJson, target, review) });
    updatePipeline(row, {
      activeJobId: null,
      state: clearActiveState(row, pipelineState(row)),
      message: review.status === "fail"
        ? `${shot.code} ${target === "keyframe" ? "关键帧" : "视频"}提示词已自动审核并补充修正要求`
        : `${shot.code} ${target === "keyframe" ? "关键帧" : "视频"}提示词已写入并通过自动审核`,
    });
    return;
  }
  if (!row.active_job_id) {
    updatePipeline(row, {
      state: { ...state, activeAction: target + "-prompt", activeTargetId: shot.id },
      message: `正在编写 ${shot.code} ${target === "keyframe" ? "关键帧" : "视频"}提示词`,
    });
    const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/shots/${shot.id}/write-prompt/codex`, {
      target,
      profileId: config.textProfileId,
    });
    setActiveJob(row, activeJobIdFrom(queued), `${target}-prompt`, shot.id, `正在编写 ${shot.code} ${target === "keyframe" ? "关键帧" : "视频"}提示词`);
    return;
  }
  const task = await apiCall<any>(baseUrl, "GET", `/api/shots/${shot.id}/write-prompt/codex/${row.active_job_id}`);
  if (task.status === "queued" || task.status === "running") {
    updatePipeline(row, { message: `正在编写 ${shot.code} ${target === "keyframe" ? "关键帧" : "视频"}提示词` });
    return;
  }
  if (task.status === "retrying") {
    setActiveJob(row, activeJobIdFrom(task), `${target}-prompt`, shot.id, task.note ?? `${shot.code} 提示词正在自动修正`);
    return;
  }
  if (task.status !== "succeeded" || !task.result?.prompt) {
    throw new PipelineApiError(task.error?.code ?? "PROMPT_FAILED", task.error?.message ?? `${shot.code} 提示词没有返回可用结果`);
  }
  const review = await auditShotPrompt(config, shot, target, task.result.prompt, task.result.panels ?? []);
  const finalPrompt = reviewedPrompt(task.result.prompt, review);
  await apiCall(baseUrl, "PATCH", `/api/shots/${shot.id}`, target === "keyframe"
    ? { keyframePrompt: finalPrompt, keyframePanels: task.result.panels ?? [], specJson: shotSpecWithReview(shot.specJson, target, review) }
    : { videoPrompt: finalPrompt, specJson: shotSpecWithReview(shot.specJson, target, review) });
  updatePipeline(row, {
    activeJobId: null,
    state: clearActiveState(row, pipelineState(row)),
    message: review.status === "fail"
      ? `${shot.code} ${target === "keyframe" ? "关键帧" : "视频"}提示词已自动审核并补充修正要求`
      : `${shot.code} ${target === "keyframe" ? "关键帧" : "视频"}提示词已写入并通过自动审核`,
  });
}

async function tickGenerationStage(
  baseUrl: string,
  row: PipelineRow,
  config: EpisodePipelineConfig,
  capability: "image" | "video",
): Promise<void> {
  const shots = listShots(row.episode_id);
  const state = pipelineState(row);
  // Reconcile recovered media BEFORE pre-submission checks. Lost pointers / late callbacks
  // must not turn a completed paid task into attention, another submission, or a skipped shot.
  if (capability === "video") {
    if (state.videoSelectionRetryAt && Date.now() < Date.parse(state.videoSelectionRetryAt)) return;
    const missing = shots.filter((shot) => !usableSelectedAsset(shot.id, "video") && !skippedTargetIds(state).has(shot.id));
    const active = state.activeTargetId ? missing.find((shot) => shot.id === state.activeTargetId) : undefined;
    const recovered = active && (row.active_job_id || state.pendingVideoIdentityQcAssetId) ? active
      : missing.find((shot) => existingVideoJob(shot.id) || submittedJimengJobWithoutVideo(shot.id));
    if (recovered) {
      const jobId = row.active_job_id && active === recovered ? row.active_job_id
        : existingVideoJob(recovered.id) ?? submittedJimengJobWithoutVideo(recovered.id);
      const preSubmissionFailure = jobId && get<{ status: string }>("SELECT status FROM jobs WHERE id=?", jobId)?.status === "failed"
        && !getJimengBrowserTask(jobId)?.submittedAt;
      if (jobId && !preSubmissionFailure) {
        const result = reconcileVideoResult(recovered, jobId, state.videoRecovery);
        if (result.status === "blocked") throw new PipelineApiError(
          getJimengBrowserTask(jobId)?.submittedAt ? "JIMENG_SUBMITTED_RESULT_UNRESOLVED" : "VIDEO_RESULT_UNRESOLVED",
          `${recovered.code} 原任务 ${jobId}：${result.message}`);
        if (result.status === "waiting") {
          updatePipeline(row, { activeJobId: jobId,
            state: { ...state, activeAction: "video", activeTargetId: recovered.id, videoRecovery: result.checkpoint },
            message: `${recovered.code}：${result.message}`, error: null });
          return;
        }
        if (config.videoIdentityQcEnabled !== true) {
          await automaticallySelectVideo(baseUrl, row, recovered, result.assetId);
          return;
        }
        if (!state.pendingVideoIdentityQcAssetId) {
          updatePipeline(row, { activeJobId: null,
            state: { ...state, activeAction: "video-identity-qc", activeTargetId: recovered.id,
              pendingVideoIdentityQcAssetId: result.assetId },
            message: `${recovered.code} 原视频已落档，按分段配置执行身份 QC` });
          return;
        }
      }
    }
  }
  if (capability === "image" && state.keyframeQcRetryAt && Date.now() < Date.parse(state.keyframeQcRetryAt)) return;
  const keyframeBlocks = capability === "image" ? currentKeyframeBlocks(state, shots) : {};
  const propContinuityBlocks = Object.fromEntries(shots.flatMap((shot) => {
    if (usableSelectedAsset(shot.id, "video") || (capability === "image" && usableSelectedAsset(shot.id, "image"))) return [];
    const findings = inspectPropContinuity(shot.id);
    return findings.length ? [[shot.id, { shotId: shot.id, shotCode: shot.code,
      reason: findings.map((finding) => finding.reason).join("；"),
      propNames: [...new Set(findings.map((finding) => finding.propName))] }]] : [];
  })) as NonNullable<PipelineState["propContinuityBlocks"]>;
  if (JSON.stringify(propContinuityBlocks) !== JSON.stringify(state.propContinuityBlocks ?? {})) {
    updatePipeline(row, { state: { ...state, propContinuityBlocks },
      message: Object.keys(propContinuityBlocks).length
        ? "已先于资产补齐隔离道具剧情连续性冲突；其他无依赖镜头继续"
        : "道具剧情连续性已重新核验，先前隔离已解除" });
    return;
  }
  if (capability === "image" && JSON.stringify(keyframeBlocks) !== JSON.stringify(state.keyframeBlocks ?? {})) {
    updatePipeline(row, { state: { ...state, keyframeBlocks }, message: "检测到分镜输入或优选关键帧已变化，已重新评估待修复镜头" });
    return;
  }
  if (capability === "image" && state.keyframeRemediationJob) {
    tickKeyframeStrategyRemediation(row, config, keyframeBlocks);
    return;
  }
  const oldSkippedKeyframe = capability === "image"
    ? Object.values(state.skippedTasks ?? {}).find((task) => task.stage === "generate-keyframes" && shots.some((shot) => shot.id === task.targetId && !usableSelectedAsset(shot.id, "image")))
    : undefined;
  if (oldSkippedKeyframe) throw new PipelineApiError("KEYFRAME_PREVIOUSLY_SKIPPED",
    `${oldSkippedKeyframe.label} 曾因「${oldSkippedKeyframe.code}」被跳过，但没有通过质检的优选关键帧。现在禁止将其计为阶段完成；请在任务清单中解除跳过，或人工优选合格关键帧后续跑。`);
  const skipped = skippedTargetIds(state);
  const blockedDependency = (shot: Shot) => {
    const relation = sceneRelation(shot.id);
    // 不只检查前镜是否直接被隔离：SH005 被挡住时，SH006 等它、SH007 又等 SH006。
    // 沿整条承接链逐镜确认前镜已有可用 Last，避免隔两镜抢跑并误报人工接管。
    return relation?.mode === "continuous" && !relation.ready;
  };
  const relevantShots = capability === "image"
    ? shots.filter((shot) => !skipped.has(shot.id) && (!propContinuityBlocks[shot.id] || (row.active_job_id && state.activeTargetId === shot.id)) && !keyframeBlocks[shot.id] && !blockedDependency(shot)
      && !usableSelectedAsset(shot.id, "video") && !usableSelectedAsset(shot.id, "image") && !usableKeyframeCandidate(state, shot.id))
    : shots.filter((shot) => !skipped.has(shot.id) && (!propContinuityBlocks[shot.id] || (row.active_job_id && state.activeTargetId === shot.id)) && !usableSelectedAsset(shot.id, "video"));
  if (capability === "image" && !row.active_job_id) {
    const manualReviews = episodeSceneContinuityPlan(row.episode_id).entries
      .filter((entry) => entry.mode === "review" && entry.source === "manual" && relevantShots.some((shot) => shot.id === entry.shotId));
    if (config.executionMode === "keyframe-gated" && manualReviews.length) {
      const nextBlocks = { ...keyframeBlocks };
      for (const entry of manualReviews) {
        const candidate = relevantShots.find((shot) => shot.id === entry.shotId);
        if (candidate) nextBlocks[candidate.id] = keyframeBlock(candidate, "场景承接",
          "此镜已被人工标记为场景承接待复核；确认无缝承接、同场景非连续或新场景后再生成。");
      }
      updatePipeline(row, { state: { ...state, keyframeBlocks: nextBlocks },
        message: `${manualReviews.length} 镜场景承接待复核（${manualReviews.map((entry) => entry.shotCode).join("、")}）已隔离；其余独立镜头继续。` });
      return;
    }
    if (manualReviews.length) throw new PipelineApiError("SCENE_RELATION_REVIEW_REQUIRED",
      `整集场景承接预检发现 ${manualReviews.length} 处人工标记的待复核镜头（${manualReviews.map((entry) => entry.shotCode).join("、")}）。请确认后从检查点继续。`);
    const compositionReviews = relevantShots.map((candidate) => ({ shot: candidate,
      readiness: inspectKeyframeReadiness(candidate, planShotReferences(candidate.id, "image").references) }))
      .filter((entry) => entry.readiness.level === "review");
    if (config.executionMode === "keyframe-gated" && compositionReviews.length) {
      const nextBlocks = { ...keyframeBlocks };
      for (const entry of compositionReviews) nextBlocks[entry.shot.id] = keyframeBlock(entry.shot,
        entry.readiness.stateTransition ? "状态构图" : "空间构图", entry.readiness.issues.join("；"));
      updatePipeline(row, {
        state: { ...state, keyframeBlocks: nextBlocks },
        message: `付费前发现 ${compositionReviews.length} 镜构图冲突（${compositionReviews.map((entry) => entry.shot.code).join("、")}），已逐镜隔离；其余独立镜头继续，不会把隔离镜头计为完成。`,
      });
      return;
    }
  }
  const complete = capability === "image"
    ? shots.filter((candidate) => usableSelectedAsset(candidate.id, "video") || usableSelectedAsset(candidate.id, "image")
      || usableKeyframeCandidate(state, candidate.id)).length
    : shots.length - relevantShots.length;
  updatePipeline(row, { progress: progressFor(row.stage, complete, shots.length) });
  const activeShot = (row.active_job_id || state.pendingVideoIdentityQcAssetId) && state.activeTargetId
    ? getShot(state.activeTargetId)
    : undefined;
  if (activeShot && !relevantShots.some((candidate) => candidate.id === activeShot.id)) {
    updatePipeline(row, {
      activeJobId: null,
      state: clearActiveState(row, state),
      message: `${activeShot.code} 已有有效${capability === "image" ? "关键帧" : "视频"}，保留并跳过重复生成`,
    });
    return;
  }
  const shot = activeShot ?? relevantShots[0];
  if (!shot) {
    const propBlocked = Object.values(propContinuityBlocks);
    if (propBlocked.length) {
      updatePipeline(row, { status: "attention", activeJobId: null, state: clearActiveState(row, state),
        message: `${propBlocked.map((entry) => entry.shotCode).join("、")} 道具剧情连续性待确认；其他独立镜头已处理。请查看逐镜删改差异或回溯建立优选画面证据后从检查点续跑。`,
        error: { code: "PROP_STORY_CONTINUITY_BLOCKED", message: propBlocked.map((entry) => `${entry.shotCode}：${entry.reason}`).join("；") } });
      return;
    }
    if (capability === "image") {
      const blocked = Object.values(keyframeBlocks);
      const waiting = shots.filter((candidate) => blockedDependency(candidate) && !usableSelectedAsset(candidate.id, "image"));
      if (blocked.length || waiting.length) {
        if (blocked.length && tickKeyframeStrategyRemediation(row, config, keyframeBlocks)) return;
        const exhausted = blocked.filter((entry) =>
          entry.category === IMAGE_SAFETY_CATEGORY
            ? (state.keyframeSafetyAttempts?.[entry.shotId]?.attempts ?? 0) >= MAX_IMAGE_SAFETY_ADAPTATIONS
            : (state.keyframeRemediationAttempts?.[entry.shotId]?.attempts ?? 0) >= MAX_KEYFRAME_AUTO_REPLANS);
        updatePipeline(row, {
          status: "attention", activeJobId: null, state: clearActiveState(row, state),
          message: `${blocked.length} 镜待修复（${blocked.map((entry) => entry.shotCode).join("、")}）${waiting.length ? `；${waiting.length} 镜等待前镜优选` : ""}。${exhausted.length ? `${exhausted.map((entry) => entry.shotCode).join("、")} 已达到每轮 ${MAX_KEYFRAME_AUTO_REPLANS} 次自动重规划上限；` : ""}其余独立镜头已处理；请检查候选图并修改分镜机位/状态参考后从检查点继续。`,
          error: { code: blocked.some((entry) => entry.category === IMAGE_SAFETY_CATEGORY) ? "IMAGE_SAFETY_ADAPTATION_REQUIRED" : "KEYFRAME_REPAIR_REQUIRED",
            message: "仍有未通过的关键帧镜头；关键帧阶段不得判为完成，也不会进入生视频。" },
        });
        return;
      }
      if (shouldStopAtKeyframeGate(config.executionMode ?? "end-to-end", config.runScope ?? "production")) {
        const selected = shots.filter((candidate) => usableSelectedAsset(candidate.id, "image")).length;
        const candidates = shots.filter((candidate) => usableKeyframeCandidate(state, candidate.id)).length;
        updatePipeline(row, {
          status: "paused",
          stage: "keyframe-review",
          state: { ...clearActiveState(row, state), completionTarget: "keyframes" },
          activeJobId: null,
          progress: BASE_PROGRESS["keyframe-review"],
          message: `阶段一完成：${shots.length} 个分镜的关键帧总图均已产出（已优选 ${selected}，待人工确认 ${candidates}）。请检查跨集人物、场景和道具连续性，确认每镜优选关键帧后再继续后半程。`,
          error: null,
          finishedAt: nowIso(),
        });
      } else {
        advance(row, "write-video-prompts", "全镜关键帧已生成并优选；开始编写视频提示词");
      }
    } else {
      advance(row, "create-assembly", `本集 ${shots.length} 个分镜均已有优选视频；开始安全自动总装`);
    }
    return;
  }
  if (capability === "image" && !row.active_job_id && state.keyframeHardFailure?.shotId === shot.id
    && (state.keyframeHardFailure.consecutive >= 2 || ["空间关系", "状态演化"].includes(state.keyframeHardFailure.category))) {
    if (state.keyframeHardFailure.remediationSignature === keyframeInputSignature(shot)) {
       throw new PipelineApiError(["空间关系", "状态演化"].includes(state.keyframeHardFailure.category)
        ? "KEYFRAME_STRATEGY_CHANGE_REQUIRED" : "KEYFRAME_REMEDIATION_REQUIRED",
        `${shot.code} ${state.keyframeHardFailure.category}硬错误已出现 ${state.keyframeHardFailure.consecutive} 次；分镜机位、关系参考或正式资产尚未实质改变，拒绝再次付费生图。仅追加自动质检文字不算策略改变。`);
    }
    const retryAttempts = { ...(state.retryAttempts ?? {}) };
    delete retryAttempts[retryKeyFor("generate-keyframes", "keyframe-image", shot.id)];
    updatePipeline(row, { state: { ...state, retryAttempts, keyframeHardFailure: undefined }, message: `${shot.code} 输入已调整，允许重新生成并重新质检` });
  }
  if (capability === "video" && state.pendingVideoIdentityQcAssetId) {
    const assetId = state.pendingVideoIdentityQcAssetId;
    if (config.videoIdentityQcEnabled !== true) {
      await automaticallySelectVideo(baseUrl, row, shot, assetId);
      return;
    }
    updatePipeline(row, { message: `正在检查 ${shot.code} 的人物身份、性别连续性与分身问题` });
    const qc = await runVideoIdentityQc(shot.id, assetId, { profileId: config.textProfileId });
    if (qc.status !== "passed") {
      const detail = qc.report?.summary ?? qc.error?.message ?? "人物身份 QC 未通过";
      throw new PipelineApiError(
        qc.status === "error" ? "VIDEO_IDENTITY_QC_ERROR" : "VIDEO_IDENTITY_QC_FAILED",
        `${shot.code} 视频未自动优选：${detail}`,
      );
    }
    await apiCall(baseUrl, "POST", `/api/shots/${shot.id}/assets/${assetId}/select`);
    updatePipeline(row, {
      activeJobId: null,
      state: clearActiveState(row, pipelineState(row)),
      message: `${shot.code} 视频身份 QC 通过并已自动优选`,
    });
    return;
  }
  if (!row.active_job_id) {
    if (capability === "video") {
      const submittedJobId = submittedJimengJobWithoutVideo(shot.id);
      if (submittedJobId) {
        setActiveJob(row, submittedJobId, "video", shot.id, `${shot.code} 正在自动接回原即梦结果`);
        return;
      }
      if (!shot.videoPrompt.trim() || !videoPromptReadiness(shot).ready) {
        advance(row, "write-video-prompts", `${shot.code} 视频提示词依据已变化或尚未通过审核，返回独立重写与复审；不提交付费任务`);
        return;
      }
    }
    if (capability === "image") {
      const coverageIssue = keyframeAssetCoverageIssue(shot);
      if (coverageIssue) {
        const repairable = repairableMountedAssets(shot);
        if (repairable.length) {
          returnToAssetPreparation(row, shot, repairable);
          return;
        }
        if (config.executionMode === "keyframe-gated") {
          updatePipeline(row, { state: { ...state, keyframeBlocks: {
            ...keyframeBlocks, [shot.id]: keyframeBlock(shot, "资产覆盖", coverageIssue),
          } }, message: `${shot.code} 资产覆盖未通过，已隔离此镜；其他独立镜头继续。` });
          return;
        }
        throw new PipelineApiError("KEYFRAME_ASSET_COVERAGE_BLOCKED",
          `${shot.code} 生成前资产覆盖检查未通过：${coverageIssue}。请先补齐挂载资产，再从检查点继续。`);
      }
    }
    if (capability === "video" && config.autoReviewEnabled !== false) {
      const keyframe = selectedAssets(shot.id, "image");
      const reviewProfileId = reviewProfileFor(config, true);
      if (keyframe && reviewProfileId) {
        const currentQc = getKeyframeImageQc(keyframe.id);
        if (!currentQc?.manualReview?.valid && (!currentQc || currentQc.status === "stale" || currentQc.report?.version !== "keyframe-image-qc-v3")) {
          updatePipeline(row, { message: `生视频前重新核对 ${shot.code} 与上一镜的关键帧连续性` });
          const qc = await runKeyframeImageQc(shot.id, keyframe.id, { profileId: reviewProfileId, force: true });
          if (!keyframeQcAccepted(qc)) {
            throw new PipelineApiError("KEYFRAME_CONTINUITY_BLOCKED",
              `${shot.code} 生视频前关键帧连续性未通过：${qc.report?.summary ?? qc.error?.message ?? "请人工检查并重新质检"}`);
          }
        } else if (!keyframeQcAccepted(currentQc)) {
          throw new PipelineApiError("KEYFRAME_CONTINUITY_BLOCKED",
            `${shot.code} 已优选关键帧的质检未通过：${currentQc.report?.summary ?? currentQc.error?.message ?? "请重新质检"}`);
        }
      }
    }
    const options = capability === "video" && getProfile(config.videoProfileId)?.adapter === "jimeng-browser"
      ? { browserModel: config.jimengModel }
      : capability === "image" ? { enforceKeyframeReadiness: config.executionMode === "keyframe-gated" } : {};
    updatePipeline(row, {
      state: { ...state, activeAction: capability === "image" ? "keyframe-image" : "video", activeTargetId: shot.id },
      message: capability === "image" ? `正在生成 ${shot.code} 关键帧总图` : `正在生成 ${shot.code} 视频（${config.jimengModel}）`,
    });
    const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/shots/${shot.id}/generate`, {
      capability,
      profileId: capability === "image" ? config.imageProfileId : config.videoProfileId,
      options,
    });
    setActiveJob(
      row,
      activeJobIdFrom(queued),
      capability === "image" ? "keyframe-image" : "video",
      shot.id,
      capability === "image"
        ? `正在生成 ${shot.code} 关键帧总图`
        : `正在生成 ${shot.code} 视频（${config.jimengModel}）`,
    );
    return;
  }
  const { job } = await apiCall<{ job: PipelineJob }>(baseUrl, "GET", `/api/jobs/${row.active_job_id}`);
  ensureSucceededJob(job);
  if (job.status === "queued" || job.status === "running") {
    updatePipeline(row, {
      progress: Math.max(row.progress, progressFor(row.stage, complete + Math.max(0, Math.min(0.95, job.progress ?? 0)), shots.length)),
      message: capability === "image" ? `正在生成 ${shot.code} 关键帧总图` : `正在生成 ${shot.code} 视频（${config.jimengModel}）`,
    });
    return;
  }
  const assetId = job.output?.assetId;
  if (!assetId) throw new PipelineApiError("GENERATION_OUTPUT_MISSING", `${shot.code} 生成完成但没有产物编号`);
  if (capability === "image") {
    const input = fromJson<Parameters<typeof keyframeGenerationInputStale>[0]>(
      get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", row.active_job_id)?.input_json ?? "{}", {});
    if (keyframeGenerationInputStale(input, keyframeInputSignature(shot),
      listShotAssetRefs(shot.id).map((ref) => ref.itemId))) {
      const nextState = clearActiveState(row, pipelineState(row));
      delete nextState.keyframeHardFailure;
      updatePipeline(row, { activeJobId: null, state: nextState,
        message: `${shot.code} 生图期间分镜输入或正式资产引用已变化；旧候选已保留但不再质检或优选，改按当前输入重新生成。` });
      return;
    }
  }
  if (capability === "video" && config.videoIdentityQcEnabled === true) {
    const previousQc = getVideoIdentityQc(assetId);
    updatePipeline(row, {
      activeJobId: null,
      state: {
        ...pipelineState(row),
        activeAction: "video-identity-qc",
        activeTargetId: shot.id,
        pendingVideoIdentityQcAssetId: assetId,
      },
      message: previousQc?.status === "passed"
        ? `${shot.code} 视频已有身份 QC 通过记录，正在确认优选`
        : `${shot.code} 视频已生成，开始人物身份 QC`,
    });
    return;
  }
  if (capability === "video") {
    await automaticallySelectVideo(baseUrl, row, shot, assetId);
    return;
  }
  if (capability === "image") {
    const candidate = getAsset(assetId);
    if (!candidate?.path || !existsSync(candidate.path)) {
      throw new PipelineApiError("KEYFRAME_OUTPUT_FILE_MISSING", `${shot.code} 关键帧总图没有成功落盘`);
    }
    const relation = sceneRelation(shot.id);
    if (relation?.mode === "continuous") {
      const previous = relation.previousAssetId ? getAsset(relation.previousAssetId) : undefined;
      const request = fromJson<{ referenceImages?: Array<{ role?: string; logicalId?: string }> }>(
        get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", job.id)?.input_json ?? "{}", {},
      );
      const expected = previous ? `scene-handoff:${previous.id}:${previous.sha256}` : "";
      if (!relation.ready || !request.referenceImages?.some((ref) => ref.role === "scene-handoff" && ref.logicalId === expected)) {
        throw new PipelineApiError("KEYFRAME_HANDOFF_STALE",
          `${shot.code} 候选图生成时未使用当前 ${relation.previousShotCode} Last 参考，或上一镜优选图已变化；候选已保留但不能自动优选。请从检查点重新生成。`);
      }
    }
    if (config.autoReviewEnabled !== false) {
      const reviewProfileId = reviewProfileFor(config, true);
      if (!reviewProfileId) {
        if (keyframePolicyWithoutVisualReview(config.executionMode ?? "end-to-end", config.runScope ?? "production") === "manual-gate") {
          updatePipeline(row, {
            activeJobId: null,
            state: {
              ...clearActiveState(row, pipelineState(row)),
              keyframeCandidates: { ...(pipelineState(row).keyframeCandidates ?? {}), [shot.id]: candidate.id },
            },
            message: `${shot.code} 关键帧候选已生成；当前模式没有图片视觉审核通道，已留到关键帧质量闸门人工确认。`,
          });
          return;
        }
        await apiCall(baseUrl, "POST", `/api/shots/${shot.id}/assets/${assetId}/select`, { selectionSource: "automation" });
        updatePipeline(row, {
          activeJobId: null,
          state: clearActiveState(row, pipelineState(row)),
          message: `${shot.code} 当前模式没有图片视觉审核通道；按“一站到底”策略已明确跳过视觉 QC 并自动优选。`,
        });
        return;
      }
      const priorQcRetry = pipelineState(row).retryAttempts?.[retryKeyFor(row.stage, "keyframe-image", shot.id)];
      const timeoutRetries = priorQcRetry?.code === "KEYFRAME_IMAGE_QC_ERROR" ? priorQcRetry.attempts : 0;
      const configuredTimeout = Number(getProfile(reviewProfileId)?.config.timeoutMs) || 20 * 60_000;
      const timeoutMs = keyframeQcTimeoutForRetry(configuredTimeout, timeoutRetries);
      const qc = await runKeyframeImageQc(shot.id, candidate.id, { profileId: reviewProfileId, timeoutMs });
      const humanPreferred = usableSelectedAsset(shot.id, "image");
      if (humanPreferred?.id !== candidate.id && humanPreferred && getKeyframeImageQc(humanPreferred.id)?.manualReview?.valid) {
        updatePipeline(row, { activeJobId: null, state: clearActiveState(row, pipelineState(row)),
          message: `${shot.code} 已人工复核并优选另一候选，保留人工决定；本次自动审核不再覆盖` });
        return;
      }
      if (qc.status === "error" && !keyframeQcAccepted(qc)) {
        throw new PipelineApiError(
          qc.error?.code === "KEYFRAME_IMAGE_QC_INVALID" ? "KEYFRAME_IMAGE_QC_INVALID" : "KEYFRAME_IMAGE_QC_ERROR",
          `${shot.code} 关键帧候选已保留，但图片 QC 异常：${qc.error?.message ?? "未知错误"}`,
        );
      }
      if (qc.status === "failed" && !keyframeQcAccepted(qc)) {
        const hardIssues = qc.report?.hardIssues ?? [];
        const category = keyframeFailureCategory(hardIssues);
        const previousFailure = pipelineState(row).keyframeHardFailure;
        const consecutive = keyframeConsecutiveHardFailures(previousFailure, shot.id, keyframeInputSignature(shot));
        updatePipeline(row, { state: {
          ...pipelineState(row),
          keyframeHardFailure: { shotId: shot.id, category, consecutive },
        } });
        const reason = [qc.report?.feedback, ...hardIssues].filter(Boolean).join("；") || "关键帧总图硬门禁未通过";
        const review: AutoReviewResult = {
          status: "fail",
          score: qc.report?.score ?? 0,
          issues: hardIssues,
          feedback: qc.report?.feedback || qc.report?.summary || "关键帧总图硬门禁未通过",
        };
        await apiCall(baseUrl, "PATCH", `/api/shots/${shot.id}`, {
          keyframePrompt: reviewedPrompt(shot.keyframePrompt, review),
          specJson: shotSpecWithReview(shot.specJson, "keyframe-image", review),
        });
        const latestShot = getShot(shot.id);
        if (latestShot) updatePipeline(row, { state: {
          ...pipelineState(row),
          keyframeHardFailure: { shotId: shot.id, category, consecutive, remediationSignature: keyframeInputSignature(latestShot) },
        } });
        const needsStrategyChange = category === "空间关系" || category === "状态演化";
        throw new PipelineApiError(needsStrategyChange ? "KEYFRAME_STRATEGY_CHANGE_REQUIRED"
          : consecutive >= 2 ? "KEYFRAME_REPEAT_HARD_GATE" : "KEYFRAME_IMAGE_REVIEW_FAILED",
          `${shot.code} 关键帧总图${category}硬门禁连续 ${consecutive} 次未通过；${needsStrategyChange || consecutive >= 2
            ? "已停止继续付费生图，请修改机位规划或关系参考后续跑" : "将按审核意见重新尝试一次"}：${reason}`);
      }
      if (qc.status === "warning") {
        updatePipeline(row, { message: `${shot.code} 关键帧硬门禁通过，存在非阻断构图提醒，正在自动优选` });
      }
    }
  }
  await apiCall(baseUrl, "POST", `/api/shots/${shot.id}/assets/${assetId}/select`, { selectionSource: "automation" });
  const nextCandidates = { ...(pipelineState(row).keyframeCandidates ?? {}) };
  delete nextCandidates[shot.id];
  const nextState = { ...clearActiveState(row, pipelineState(row)), keyframeCandidates: nextCandidates };
  if (nextState.keyframeHardFailure?.shotId === shot.id) delete nextState.keyframeHardFailure;
  updatePipeline(row, {
    activeJobId: null,
    state: nextState,
    message: `${shot.code} ${capability === "image"
      ? getKeyframeImageQc(selectedAssets(shot.id, "image")?.id ?? "")?.manualReview?.valid
        ? "关键帧总图已人工复核并优选，保留人工决定" : "关键帧总图已通过自动审核并优选"
      : "视频已自动优选"}`,
  });
}

async function tickCreateAssembly(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  const created = createAssemblyFromEpisode(row.episode_id);
  if (!created.ok) throw new PipelineApiError("ASSEMBLY_CREATE_FAILED", created.error);
  const synced = resyncAssembly(created.assembly.id);
  if (!synced) throw new PipelineApiError("ASSEMBLY_SYNC_FAILED", "总装建立后无法同步优选视频");
  const shots = listShots(row.episode_id);
  const skipped = skippedTargetIds(state);
  const skippedShotCount = shots.filter((shot) => skipped.has(shot.id)).length;
  const expectedClips = Math.max(0, shots.length - skippedShotCount);
  if (synced.clips.length < expectedClips) {
    throw new PipelineApiError(
      "ASSEMBLY_SHOTS_MISSING",
      `总装只有 ${synced.clips.length}/${expectedClips} 个应处理分镜片段；未完成但未标记跳过的任务仍需补齐`,
    );
  }
  advance(
    row,
    "technical-trim",
    `总装已建立并同步 ${synced.clips.length} 个片段${skipped.size > 0 ? `；已跳过 ${skipped.size} 个失败分镜，先交付其余可用片段` : ""}；开始检测片头片尾黑帧和冻结帧`,
    { ...state, assemblyId: synced.id, partialCompletion: skipped.size > 0 ? true : state.partialCompletion },
  );
}

async function tickTechnicalTrim(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  const result = autoTrimAssembly(state.assemblyId);
  if (!result) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "总装不存在");
  advance(
    row,
    "director-review",
    result.changes.length > 0
      ? `已安全修剪 ${result.changes.length} 个片段；开始 AI 总装导演审片`
      : "未发现需要删除的片头片尾黑帧或冻结帧；开始 AI 总装导演审片",
    state,
  );
}

async function tickDirectorRegeneration(baseUrl: string, row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  const state = pipelineState(row);
  const plan = state.directorRegeneration!;
  const task = plan.tasks[plan.index];
  if (!task) {
    const failed = (state.directorWarnings ?? []).filter((item) => item.status === "failed" || item.status === "unresolved").length;
    advance(row, "assembly-qc", `导演建议已自动处理；${failed} 项未能自动落地，已列入人工验收提醒，继续总装 QC`,
      { ...state, directorRegeneration: undefined });
    return;
  }
  const mark = (status: "regenerated" | "failed", reason: string, newAssetId?: string) => {
    const warnings = (pipelineState(row).directorWarnings ?? []).map((item) => item.shotCode === task.shotCode
      && item.status === "regenerating" ? { ...item, status, reason: `${item.reason}；${reason}`, newAssetId } : item);
    updatePipeline(row, { activeJobId: null, state: { ...pipelineState(row), directorWarnings: warnings,
      directorRegeneration: { ...plan, index: plan.index + 1 } },
    message: `${task.shotCode} ${status === "regenerated" ? "已自动重生成并替换总装片段" : "自动重生成未成功，保留原优选视频"}；${reason}` });
  };
  if (!row.active_job_id) {
    const shot = getShot(task.shotId);
    if (!shot || !state.assemblyId || !selectedAssets(task.shotId, "image")) {
      mark("failed", "分镜或优选关键帧不存在，无法发起视频重生成");
      return;
    }
    const prompt = `${shot.videoPrompt}\n\n【AI 总装导演返工指令｜本次生成必须解决】\n${task.instructions.map((item, index) => `${index + 1}. ${item}`).join("\n")}\n保持原分镜剧情、角色与道具设定，并在新视频中实际修正上述问题。`;
    try {
      const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/shots/${shot.id}/generate`, {
        capability: "video", profileId: config.videoProfileId, prompt,
        options: getProfile(config.videoProfileId)?.adapter === "jimeng-browser" ? { browserModel: config.jimengModel } : {},
      });
      updatePipeline(row, { activeJobId: activeJobIdFrom(queued), message: `${task.shotCode} 正在按总装导演建议重生成视频（每镜最多一次）` });
    } catch (error) {
      mark("failed", error instanceof Error ? error.message : String(error));
    }
    return;
  }
  try {
    const { job } = await apiCall<{ job: PipelineJob }>(baseUrl, "GET", `/api/jobs/${row.active_job_id}`);
    if (job.status === "queued" || job.status === "running") {
      updatePipeline(row, { message: `${task.shotCode} 导演返工视频生成中` });
      return;
    }
    ensureSucceededJob(job);
    const asset = job.output?.assetId ? getAsset(job.output.assetId) : undefined;
    if (!asset?.path || !existsSync(asset.path)) throw new Error("重生成任务缺少有效视频文件");
    if (config.videoIdentityQcEnabled === true) {
      const qc = await runVideoIdentityQc(task.shotId, asset.id, { profileId: config.textProfileId });
      if (qc.status !== "passed") throw new Error(`新视频身份 QC 未通过：${qc.report?.summary ?? qc.error?.message ?? qc.status}`);
    }
    const assembly = state.assemblyId ? getAssembly(state.assemblyId) : undefined;
    if (!assembly) throw new Error("总装不存在，未替换原优选片");
    if (selectedAssets(task.shotId, "video")?.id === asset.id
      && assembly.clips.filter((clip) => clip.shotId === task.shotId).every((clip) => clip.assetId === asset.id)) {
      mark("regenerated", "已恢复重启前完成的总装替换，请对照原片验收", asset.id);
      return;
    }
    const clips = assembly.clips.map((clip) => {
      if (clip.shotId !== task.shotId) return clip;
      const sourceOutMs = Math.max(400, Math.min(asset.durationMs ?? clip.sourceOutMs, clip.sourceOutMs));
      const sourceInMs = Math.min(clip.sourceInMs, sourceOutMs - 400);
      return { ...clip, assetId: asset.id, sourceInMs, sourceOutMs };
    });
    run("BEGIN IMMEDIATE");
    try {
      if (!selectAsset(task.shotId, asset.id)) throw new Error("新视频无法设为优选");
      const saved = saveAssembly(assembly.id, { clips, historyReason: `AI 总装导演自动重生成 ${task.shotCode}` });
      if (!saved.ok) throw new Error(saved.error);
      run("COMMIT");
    } catch (error) {
      run("ROLLBACK");
      throw error;
    }
    mark("regenerated", "新视频已写入总装，请对照原片验收", asset.id);
  } catch (error) {
    mark("failed", error instanceof Error ? error.message : String(error));
  }
}

async function tickDirectorReview(baseUrl: string, row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  let state = pipelineState(row);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  if (state.directorRegeneration) return tickDirectorRegeneration(baseUrl, row, config);
  if (pipelineConfig(row).automationMode === "deepseek") {
    advance(row, "assembly-qc", "DeepSeek 模式不启用需要视觉证据的 Codex 总装导演；已跳过 AI 审片并继续总装 QC。", state);
    return;
  }
  if (!state.directorRunKey || !state.directorRunKey.includes(":auto-director-v3:")) {
    // started_at 每次“重新启动整条流水线”都会更新；同一运行中断恢复时保持不变，
    // 因而既不会重复应用同一轮剪辑，也不会错误复用上一次生产运行的导演结果。
    const edlJson = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", state.assemblyId)?.edl_json;
    if (!edlJson) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "总装 EDL 不存在，无法建立导演审片任务");
    const edlHash = createHash("sha256").update(edlJson).digest("hex").slice(0, 12);
    state = { ...state, directorRunKey: `${row.id}:auto-director-v3:${row.started_at ?? row.created_at}:${edlHash}` };
    updatePipeline(row, { state, message: "已建立幂等导演审片任务，等待 Codex 安全分析" });
    return;
  }
  updatePipeline(row, { message: "AI 总装导演正在逐镜检查连贯性、节奏拖沓、精神重复与语音保护" });
  assertPipelineTextRoute(config);
  const directorAssembly = getAssembly(state.assemblyId);
  if (!directorAssembly) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "总装不存在，无法选择导演组合");
  const profileId = getDrama(directorAssembly.dramaId)?.enginePreferences["kernel.engine.assembly-director.text"]
    ?? config.textProfileId;
  const result = await runSafeAssemblyDirector(state.assemblyId, state.directorRunKey, { profileId, allowRisky: true });
  if (!result.ok) throw new PipelineApiError("ASSEMBLY_DIRECTOR_FAILED", result.error);
  const nextState: PipelineState = {
    ...state,
    directorApplied: result.summary.applied.length,
    directorSkipped: result.summary.skipped.length,
  };
  const assembly = getAssembly(state.assemblyId);
  if (!assembly) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "导演建议落档后找不到总装 EDL");
  const tasks = new Map<string, { shotId: string; shotCode: string; instructions: string[]; originalAssetId: string }>();
  const warnings: NonNullable<PipelineState["directorWarnings"]> = (result.summary.reviewWarnings ?? []).map((item) => ({
    ...item, status: "applied-risk" as const,
  }));
  for (const item of result.summary.skipped) {
    const clip = assembly.clips.find((candidate) => candidate.shotCode === item.shotCode);
    const original = clip ? selectedAssets(clip.shotId, "video") : undefined;
    if (!clip || !original) {
      warnings.push({ ...item, status: "unresolved" });
      continue;
    }
    const task = tasks.get(clip.shotId) ?? { shotId: clip.shotId, shotCode: item.shotCode,
      instructions: [], originalAssetId: original.id };
    task.instructions.push(item.instruction);
    tasks.set(clip.shotId, task);
    warnings.push({ ...item, status: "regenerating", originalAssetId: original.id });
  }
  nextState.directorWarnings = warnings;
  if (tasks.size > 0) {
    updatePipeline(row, { state: { ...nextState, directorRegeneration: { tasks: [...tasks.values()], index: 0 } },
      message: `AI 导演已应用 ${result.summary.applied.length} 项；${tasks.size} 镜无法直接剪辑，正在限次自动重生成，风险留待人工验收。` });
    return;
  }
  advance(
    row,
    "assembly-qc",
    `AI 导演检查完成：已应用 ${result.summary.applied.length} 项，另有 ${warnings.length} 项风险/未落地提醒；继续总装 QC`,
    nextState,
  );
}

async function tickAssemblyQc(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  const report = runQc(state.assemblyId);
  if (!report) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "总装不存在");
  if (!report.ok) {
    const errors = report.issues.filter((issue) => issue.level === "error").map((issue) => issue.message);
    throw new PipelineApiError("ASSEMBLY_QC_FAILED", errors.join("；") || "总装 QC 未通过");
  }
  const warnings = report.issues.filter((issue) => issue.level === "warning").length;
  advance(
    row,
    "assembly-package",
    `总装 QC 通过${warnings ? `（${warnings} 项警告已记录）` : ""}；开始生成前情回顾、下集预告、BGM 与人物首次出场包装`,
    state,
  );
}

async function tickAssemblyPackage(row: PipelineRow): Promise<void> {
  let state = pipelineState(row);
  const config = pipelineConfig(row);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  const episode = getEpisode(row.episode_id);
  if (!episode) throw new PipelineApiError("EPISODE_NOT_FOUND", "总装对应的剧集不存在");

  if (!state.packaging) {
    const skipped: string[] = [];
    const segmentIds: Partial<Record<RecapKind, string>> = {};
    let characterLabelsCreated = 0;
    if (config.includeCharacterLabels !== false) {
      const labels = ensureCharacterLabels(episode.dramaId);
      if (labels.ok) characterLabelsCreated = labels.created;
      else skipped.push(`人物首次出场标记：${labels.error}`);
    }

    for (const kind of ["recap", "preview"] as const) {
      const enabled = kind === "recap" ? config.includeRecap !== false : config.includePreview !== false;
      if (!enabled) continue;
      const plan = recapPlan(episode.id, kind);
      if (!plan.ok) {
        skipped.push(`${kind === "recap" ? "前情回顾" : "下集预告"}：${plan.error}`);
        continue;
      }
      const queued = queueRecapRender(episode.id, kind);
      if (queued.ok) segmentIds[kind] = queued.segment.id;
      else skipped.push(`${kind === "recap" ? "前情回顾" : "下集预告"}：${queued.error}`);
    }

    const bgm = assemblyBgmInfo(state.assemblyId);
    const bgmIncluded = config.includeBgm !== false && bgm.available;
    if (config.includeBgm !== false && !bgmIncluded) skipped.push(bgm.mode === "custom"
      ? "正片 BGM：自选文件缺失，不会擅自改用默认 BGM"
      : "正片 BGM：未找到约定的 bgm1 / bgm2 音频文件");
    run(
      `UPDATE assemblies SET include_recap=?, include_preview=?, include_bgm=?, bgm_ducking=1, updated_at=? WHERE id=?`,
      segmentIds.recap ? 1 : 0,
      segmentIds.preview ? 1 : 0,
      bgmIncluded ? 1 : 0,
      nowIso(),
      state.assemblyId,
    );
    state = {
      ...state,
      packaging: { preparedAt: nowIso(), segmentIds, skipped, characterLabelsCreated, bgmIncluded },
    };
    updatePipeline(row, {
      state,
      message: Object.keys(segmentIds).length > 0
        ? `总装包装已排队：${segmentIds.recap ? "前情回顾 " : ""}${segmentIds.preview ? "下集预告 " : ""}${bgmIncluded ? "BGM " : ""}人物首次出场标记`
        : `没有需要等待的回顾/预告片段；${bgmIncluded ? "BGM 与" : ""}人物首次出场标记已准备`,
    });
    return;
  }

  let packaging = state.packaging;
  if (!packaging) throw new PipelineApiError("ASSEMBLY_PACKAGE_STATE_MISSING", "总装包装状态没有正确保存");
  const pending: string[] = [];
  const failed: string[] = [];
  for (const [kind, id] of Object.entries(packaging.segmentIds) as [RecapKind, string][]) {
    const segment = getRecapSegment(episode.id, kind);
    if (!segment || segment.id !== id) failed.push(`${kind === "recap" ? "前情回顾" : "下集预告"}任务丢失`);
    else if (segment.status === "queued" || segment.status === "running") pending.push(kind === "recap" ? "前情回顾" : "下集预告");
    else if (segment.status !== "succeeded" || !segment.exists) failed.push(`${kind === "recap" ? "前情回顾" : "下集预告"}生成失败：${segment.error?.message ?? "文件未落盘"}`);
  }
  if (pending.length > 0) {
    updatePipeline(row, { message: `正在生成总装包装：${pending.join("、")}` });
    return;
  }
  if (failed.length > 0) {
    run(
      `UPDATE assemblies SET include_recap=?, include_preview=?, updated_at=? WHERE id=?`,
      failed.some((item) => item.startsWith("前情回顾")) ? 0 : packaging.segmentIds.recap ? 1 : 0,
      failed.some((item) => item.startsWith("下集预告")) ? 0 : packaging.segmentIds.preview ? 1 : 0,
      nowIso(), state.assemblyId,
    );
    packaging = { ...packaging, skipped: [...packaging.skipped, ...failed] };
    state = { ...state, packaging };
  }
  const included = [
    packaging.segmentIds.recap && !failed.some((item) => item.startsWith("前情回顾")) ? "前情回顾" : "",
    packaging.segmentIds.preview && !failed.some((item) => item.startsWith("下集预告")) ? "下集预告" : "",
    packaging.bgmIncluded ? "BGM 自动压低" : "",
    "人物首次出场标记",
  ].filter(Boolean).join("、");
  advance(row, "render-master", `总装包装准备完成（${included}）；开始渲染最新无字幕母版`, state);
}

async function tickRenderMaster(row: PipelineRow): Promise<void> {
  let state = pipelineState(row);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  if (!state.masterRenderId) {
    const queued = queueAssemblyRender(state.assemblyId);
    if (!queued.ok) throw new PipelineApiError("ASSEMBLY_RENDER_BLOCKED", queued.error);
    state = { ...state, masterRenderId: queued.render.id };
    updatePipeline(row, { state, message: `无字幕母版已进入渲染队列：${queued.render.id}` });
    return;
  }
  const render = getAssemblyRender(state.masterRenderId);
  if (!render) throw new PipelineApiError("ASSEMBLY_RENDER_MISSING", "无字幕母版渲染任务不存在");
  if (render.status === "failed") {
    throw new PipelineApiError(render.error?.code ?? "ASSEMBLY_RENDER_FAILED", render.error?.message ?? "无字幕母版渲染失败");
  }
  if (render.status === "queued" || render.status === "running") {
    const local = Math.max(0, Math.min(1, render.progress ?? 0));
    updatePipeline(row, {
      progress: BASE_PROGRESS["render-master"] + 0.018 * local,
      message: render.status === "queued" ? "无字幕母版排队中" : `正在渲染无字幕母版 ${Math.round(local * 100)}%`,
    });
    return;
  }
  if (!render.outputPath) throw new PipelineApiError("ASSEMBLY_RENDER_FILE_MISSING", "无字幕母版完成但文件没有落盘");
  advance(row, "generate-subtitles", "无字幕母版已生成并通过解码校验；开始生成字幕底稿", state);
}

async function tickGenerateSubtitles(row: PipelineRow): Promise<void> {
  let state = pipelineState(row);
  if (!state.assemblyId || !state.masterRenderId) {
    throw new PipelineApiError("ASSEMBLY_OUTPUT_MISSING", "生成字幕前缺少总装或母版编号");
  }
  const assemblyId = state.assemblyId;
  const existing = getAssemblySubtitleTrack(assemblyId);
  if (existing && existing.sourceRenderId === state.masterRenderId && !existing.stale) {
    state = { ...state, subtitleTrackId: existing.id };
    updatePipeline(row, { state, message: `已恢复字幕轨 ${existing.id}` });
  } else {
    const generated = generateAssemblySubtitles(assemblyId, state.masterRenderId);
    if (!generated.ok) throw new PipelineApiError("SUBTITLE_GENERATE_BLOCKED", generated.error);
    state = { ...state, subtitleTrackId: generated.track.id };
    updatePipeline(row, { state, message: `字幕底稿已生成：${generated.track.cues.length} 条` });
  }
  const track = getAssemblySubtitleTrack(assemblyId);
  if (!track || track.cues.length === 0) {
    throw new PipelineApiError("SUBTITLE_CUES_EMPTY", "本集没有可烧录的结构化对白或旁白字幕");
  }
  advance(row, "render-subtitles", `字幕底稿已就绪，共 ${track.cues.length} 条；准备生成字幕成片`, state);
}

async function tickRenderSubtitles(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  if (!state.assemblyId || !state.subtitleTrackId) {
    throw new PipelineApiError("SUBTITLE_TRACK_MISSING", "流水线缺少字幕轨编号");
  }
  let track = getAssemblySubtitleTrack(state.assemblyId);
  if (!track || track.id !== state.subtitleTrackId) throw new PipelineApiError("SUBTITLE_TRACK_MISSING", "字幕轨不存在");
  if (track.stale) throw new PipelineApiError("SUBTITLE_TRACK_STALE", "总装 EDL 已变化，字幕轨需要重新生成");
  if (track.status === "draft" || track.status === "failed") {
    const queued = queueAssemblySubtitleRender(state.assemblyId);
    if (!queued.ok) throw new PipelineApiError("SUBTITLE_RENDER_BLOCKED", queued.error);
    track = queued.track;
    updatePipeline(row, { message: `字幕成片已进入渲染队列：${track.id}` });
    return;
  }
  if (track.status === "queued" || track.status === "running") {
    const local = Math.max(0, Math.min(1, track.progress ?? 0));
    updatePipeline(row, {
      progress: BASE_PROGRESS["render-subtitles"] + 0.009 * local,
      message: track.status === "queued" ? "字幕成片排队中" : `正在烧录字幕 ${Math.round(local * 100)}%`,
    });
    return;
  }
  if (track.status !== "succeeded" || !track.files.video) {
    throw new PipelineApiError("SUBTITLE_RENDER_FILE_MISSING", "字幕成片完成但文件没有落盘");
  }
  advance(row, "delivery-qc", "字幕成片已生成；开始最终交付校验", state);
}

async function tickDeliveryQc(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  if (!state.assemblyId || !state.masterRenderId || !state.subtitleTrackId) {
    throw new PipelineApiError("DELIVERY_OUTPUT_MISSING", "交付终检缺少总装、母版或字幕成片编号");
  }
  const assembly = getAssembly(state.assemblyId);
  const master = getAssemblyRender(state.masterRenderId);
  const subtitle = getAssemblySubtitleTrack(state.assemblyId);
  const masterReady = master?.status === "succeeded" && Boolean(master.outputPath);
  const subtitleReady = subtitle?.id === state.subtitleTrackId && subtitle.status === "succeeded" && subtitle.files.video;
  const subtitleStale = subtitle?.stale ?? true;
  if (!assembly || !assembly.qc?.ok || !masterReady || !subtitleReady || subtitleStale) {
    throw new PipelineApiError(
      "DELIVERY_QC_FAILED",
      `终检未通过：总装QC=${Boolean(assembly?.qc?.ok)}，母版=${masterReady}，字幕成片=${subtitleReady}，字幕过期=${subtitleStale}`,
    );
  }
  const finishedAt = nowIso();
  updatePipeline(row, {
    status: "completed",
    stage: "completed",
    state: {
      ...state,
      deliveryQc: { checkedAt: finishedAt, masterReady, subtitleReady, subtitleStale },
      completionTarget: "subtitled-final",
    },
    activeJobId: null,
    progress: 1,
    message: `安全自动总装完成：无字幕母版与字幕成片均已落盘，${assembly.clips.length} 个片段通过终检${Object.keys(state.skippedTasks ?? {}).length > 0 ? `；另有 ${Object.keys(state.skippedTasks ?? {}).length} 个任务已跳过，可在任务清单中单独重做` : ""}`,
    error: null,
    finishedAt,
  });
}

export function startEpisodePipeline(
  episodeId: string,
  input: Partial<EpisodePipelineConfig> = {},
): ReturnType<typeof getEpisodePipeline> {
  const episode = getEpisode(episodeId);
  if (!episode) throw new PipelineApiError("EPISODE_NOT_FOUND", "剧集不存在");
  const projectPacing = getDrama(episode.dramaId)?.productionContract.pacing;
  const projectDefaults = {
    minSeconds: projectPacing?.minShotSeconds ?? DEFAULT_CONFIG.minSeconds,
    maxSeconds: projectPacing?.maxShotSeconds ?? DEFAULT_CONFIG.maxSeconds,
    targetSeconds: projectPacing?.targetEpisodeSeconds ?? DEFAULT_CONFIG.targetSeconds,
  };
  const current = rowForEpisode(episodeId);
  if (current?.status === "running") return getEpisodePipeline(episodeId);
  const config: EpisodePipelineConfig = {
    ...DEFAULT_CONFIG,
    ...input,
    minSeconds: Math.max(1, Number(input.minSeconds ?? projectDefaults.minSeconds)),
    maxSeconds: Math.max(Number(input.minSeconds ?? projectDefaults.minSeconds), Number(input.maxSeconds ?? projectDefaults.maxSeconds)),
    targetSeconds: Math.max(1, Number(input.targetSeconds ?? projectDefaults.targetSeconds)),
    narrativeEnhancement: true,
    autoApproveAssets: true,
    finishTarget: "subtitled-final",
    assemblyMode: "safe-auto",
    autoSubtitles: true,
    executionMode: normalizePipelineExecutionMode(input.executionMode),
    runScope: "production",
  };
  const automationMode = resolveAutomationMode(getDrama(episode.dramaId)?.enginePreferences);
  const modeDefaults = AUTOMATION_MODE_DEFAULTS[automationMode];
  config.automationMode = automationMode;
  config.textProfileId = modeDefaults["kernel.engine.pipeline.text"];
  config.imageProfileId = modeDefaults["kernel.engine.pipeline.image"];
  config.reviewProfileId = automationMode === "codex" ? "text-codex-local" : "text-deepseek";
  if (automationMode === "deepseek" || config.executionMode === "end-to-end") {
    // 一站到底直接优选已回收视频；DeepSeek 也不能暗中回退到 Codex 做视觉 QC。
    config.videoIdentityQcEnabled = false;
  }
  if (config.jimengModel !== "Seedance 2.0 mini" && config.jimengModel !== "Seedance 2.5" && config.jimengModel !== "Seedance 2.5 (样片模式)") {
    throw new PipelineApiError("JIMENG_MODEL_UNSUPPORTED", "即梦模型只能选择 Seedance 2.0 mini、Seedance 2.5 或 Seedance 2.5 (样片模式)");
  }
  const now = nowIso();
  const runId = newId("prun");
  const ignoreExistingShots = config.resplitPolicy === "rebuild";
  const scanned = auditEpisodeProgress(
    episodeId,
    ignoreExistingShots ? "fresh" : listShots(episodeId).length > 0 ? "continue" : "fresh",
    { ignoreExistingShots },
  );
  if (current) {
    run(
      `UPDATE episode_pipelines
          SET run_id=?, status='running', stage=?, config_json=?, state_json=?, active_job_id=NULL,
              progress=?, message=?, error_json=NULL, updated_at=?, started_at=?, finished_at=NULL
        WHERE id=?`,
      runId, scanned.stage, toJson(config), toJson(scanned.state), scanned.progress, scanned.message, now, now, current.id,
    );
  } else {
    run(
      `INSERT INTO episode_pipelines
        (id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at,started_at,finished_at)
       VALUES (?,?,?,'running',?,?,?,NULL,?,?,NULL,?,?,?,NULL)`,
      newId("pipe"), episodeId, runId, scanned.stage, toJson(config), toJson(scanned.state), scanned.progress, scanned.message, now, now, now,
    );
  }
  return getEpisodePipeline(episodeId);
}

/**
 * 可重复总装入口：不碰拆镜、资产、关键帧和视频生成，只从当前优选视频重建交付链。
 * 每次启动都会重新同步 EDL，并重新生成可用的回顾/预告、人物标记、BGM 混音和字幕成片。
 */
export function startAssemblyAutomation(
  episodeId: string,
  input: Partial<EpisodePipelineConfig> = {},
): ReturnType<typeof getEpisodePipeline> {
  const episode = getEpisode(episodeId);
  if (!episode) throw new PipelineApiError("EPISODE_NOT_FOUND", "剧集不存在");
  const mode = resolveAutomationMode(getDrama(episode.dramaId)?.enginePreferences);
  for (const capability of ["text", "image"] as const) {
    const id = input[`${capability}ProfileId`];
    if (id === undefined) continue;
    const profile = getProfile(id);
    if (!profile || !profile.enabled || profile.capability !== capability || !modeAllowsAdapter(mode, capability, profile.adapter))
      throw new PipelineApiError("PIPELINE_MODE_ROUTE_MISMATCH", `总装通道 ${id} 不符合当前运行模式`);
  }
  const shots = listShots(episodeId);
  if (shots.length === 0) throw new PipelineApiError("ASSEMBLY_SHOTS_MISSING", "本集还没有分镜，不能启动总装自动化");
  const missingVideos = shots.filter((shot) => !usableSelectedAsset(shot.id, "video"));
  if (missingVideos.length > 0) {
    throw new PipelineApiError(
      "ASSEMBLY_VIDEOS_MISSING",
      `还有 ${missingVideos.length} 个分镜没有优选视频（${missingVideos.slice(0, 6).map((shot) => shot.code).join("、")}），请补齐后再启动总装自动化。`,
    );
  }
  const current = rowForEpisode(episodeId);
  if (current?.status === "running") throw new PipelineApiError("PIPELINE_ALREADY_RUNNING", "当前仍有自动化在运行，请先暂停或等待完成");
  if (current?.active_job_id) {
    const active = get<{ status: string }>("SELECT status FROM jobs WHERE id=?", current.active_job_id);
    if (active?.status === "running") throw new PipelineApiError("PIPELINE_ACTIVE_JOB_RUNNING", "当前后台任务仍在执行，不能切换到总装；请等待任务结束");
    if (active?.status === "queued") cancelQueuedJob(current.active_job_id);
  }
  const activeDelivery = get<{ kind: string }>(
    `SELECT kind FROM (
       SELECT '母版渲染' AS kind FROM assembly_renders r JOIN assemblies a ON a.id=r.assembly_id
        WHERE a.episode_id=? AND r.status IN ('queued','running')
       UNION ALL
       SELECT '字幕渲染' AS kind FROM assembly_subtitle_tracks s JOIN assemblies a ON a.id=s.assembly_id
        WHERE a.episode_id=? AND s.status IN ('queued','running')
       UNION ALL
       SELECT '回顾/预告渲染' AS kind FROM assembly_recaps WHERE episode_id=? AND status IN ('queued','running')
     ) LIMIT 1`,
    episodeId, episodeId, episodeId,
  );
  if (activeDelivery) {
    throw new PipelineApiError("ASSEMBLY_DELIVERY_ACTIVE", `${activeDelivery.kind}仍在执行，完成后才能按最新内容重新总装`);
  }
  if (current) archivePipelineBeforeReset(current, "assembly-rerun", "用户启动可重复总装自动化");

  const automationMode = resolveAutomationMode(getDrama(episode.dramaId)?.enginePreferences);
  const modeDefaults = AUTOMATION_MODE_DEFAULTS[automationMode];
  const base = current ? pipelineConfig(current) : DEFAULT_CONFIG;
  const config: EpisodePipelineConfig = {
    ...base,
    ...input,
    automationMode,
    textProfileId: input.textProfileId ?? modeDefaults["kernel.engine.pipeline.text"],
    imageProfileId: input.imageProfileId ?? modeDefaults["kernel.engine.pipeline.image"],
    reviewProfileId: input.reviewProfileId ?? input.textProfileId ?? (automationMode === "codex" ? "text-codex-local" : "text-deepseek"),
    runScope: "assembly",
    executionMode: normalizePipelineExecutionMode(input.executionMode ?? base.executionMode),
    finishTarget: "subtitled-final",
    assemblyMode: "safe-auto",
    autoSubtitles: true,
    videoIdentityQcEnabled: automationMode === "codex" ? base.videoIdentityQcEnabled : false,
  };
  const now = nowIso();
  const runId = newId("prun");
  const state: PipelineState = { completionTarget: "videos" };
  if (current) {
    run(
      `UPDATE episode_pipelines
          SET run_id=?, status='running', stage='create-assembly', config_json=?, state_json=?, active_job_id=NULL,
              progress=?, message=?, error_json=NULL, updated_at=?, started_at=?, finished_at=NULL
        WHERE id=?`,
      runId, toJson(config), toJson(state), BASE_PROGRESS["create-assembly"],
      `已锁定 ${shots.length} 个最新优选视频；开始可重复总装`, now, now, current.id,
    );
  } else {
    run(
      `INSERT INTO episode_pipelines
        (id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at,started_at,finished_at)
       VALUES (?,?,?,'running','create-assembly',?,?,NULL,?,?,NULL,?,?,?,NULL)`,
      newId("pipe"), episodeId, runId, toJson(config), toJson(state), BASE_PROGRESS["create-assembly"],
      `已锁定 ${shots.length} 个最新优选视频；开始可重复总装`, now, now, now,
    );
  }
  return getEpisodePipeline(episodeId);
}

export function pauseEpisodePipeline(episodeId: string): ReturnType<typeof getEpisodePipeline> {
  const row = rowForEpisode(episodeId);
  if (!row) return null;
  updatePipeline(row, { status: "paused", message: `已暂停在：${STAGE_LABELS[row.stage]}` });
  return getEpisodePipeline(episodeId);
}

export function cancelEpisodePipeline(episodeId: string): ReturnType<typeof getEpisodePipeline> {
  const row = rowForEpisode(episodeId);
  if (!row) return null;
  if (row.active_job_id) cancelQueuedJob(row.active_job_id);
  updatePipeline(row, {
    status: "cancelled",
    activeJobId: null,
    message: `已取消自动化；当前成果和检查点已保留。可调整配置后直接重新启动。`,
    error: null,
    finishedAt: nowIso(),
  });
  return getEpisodePipeline(episodeId);
}

type AssemblyArchiveRow = {
  id: string;
  title: string;
  status: string;
  edl_json: string;
  qc_json: string;
};

function archiveAssemblyBeforePipelineReset(episodeId: string, reason: string): string | null {
  const assembly = get<AssemblyArchiveRow>("SELECT id,title,status,edl_json,qc_json FROM assemblies WHERE episode_id=?", episodeId);
  if (!assembly) return null;
  run(
    "INSERT INTO assembly_edl_history (id,assembly_id,title,edl_json,status,qc_json,reason,created_at) VALUES (?,?,?,?,?,?,?,?)",
    newId("aed"), assembly.id, assembly.title, assembly.edl_json, assembly.status, assembly.qc_json, reason, nowIso(),
  );
  run(
    `DELETE FROM assembly_edl_history WHERE assembly_id=? AND id NOT IN (
       SELECT id FROM assembly_edl_history WHERE assembly_id=? ORDER BY created_at DESC LIMIT 30
     )`,
    assembly.id, assembly.id,
  );
  return assembly.id;
}

function archivePipelineBeforeReset(row: PipelineRow, mode: EpisodePipelineResetMode | "assembly-rerun", reason: string): void {
  const assemblyId = archiveAssemblyBeforePipelineReset(row.episode_id, `自动化重置（${mode}）：${reason}`);
  run(
    `INSERT INTO episode_pipeline_archives
      (id,pipeline_id,episode_id,run_id,reset_mode,reason,snapshot_json,created_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    newId("par"), row.id, row.episode_id, row.run_id, mode, reason,
    toJson({
      status: row.status,
      stage: row.stage,
      config: pipelineConfig(row),
      state: pipelineState(row),
      activeJobId: row.active_job_id,
      progress: row.progress,
      message: row.message,
      error: fromJson(row.error_json, null),
      assemblyId,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      archivedAt: nowIso(),
    }),
    nowIso(),
  );
}

/**
 * 主动重置与普通续跑严格分开：
 * - current-shots 保留当前分镜正文，解除旧引用/提示词/媒体选择，从资产挂载重做；
 * - from-script 保留当前分镜到归档，下一代流水线从剧本重新拆分。
 * 旧文件、Job、总装 EDL 和发行记录都不会删除。
 */
export function resetEpisodePipeline(
  episodeId: string,
  mode: EpisodePipelineResetMode,
  input: Partial<EpisodePipelineConfig> = {},
  reason = "用户主动重置自动化",
): ReturnType<typeof getEpisodePipeline> {
  const row = rowForEpisode(episodeId);
  if (!row) throw new PipelineApiError("PIPELINE_NOT_FOUND", "这集还没有流水线记录");
  if (row.status === "running") {
    throw new PipelineApiError("PIPELINE_RESET_REQUIRES_PAUSE", "流水线仍在运行；请先暂停，确认当前任务停止推进后再重置");
  }
  if (row.active_job_id) {
    const active = get<{ status: string }>("SELECT status FROM jobs WHERE id=?", row.active_job_id);
    if (active?.status === "running") {
      throw new PipelineApiError("PIPELINE_ACTIVE_JOB_RUNNING", "当前后台任务仍在执行，不能安全重置；请等待该任务结束后重试");
    }
    if (active?.status === "queued") cancelQueuedJob(row.active_job_id);
  }

  const cleanReason = reason.trim() || "用户主动重置自动化";
  archivePipelineBeforeReset(row, mode, cleanReason);

  if (mode === "current-shots") {
    const shots = listShots(episodeId);
    const now = nowIso();
    run("BEGIN IMMEDIATE");
    try {
      for (const shot of shots) {
        // 文件和历史 Job 保留；只解除它们作为当前分镜成果的资格。
        run("UPDATE assets SET shot_id=NULL, selected=0 WHERE shot_id=?", shot.id);
        run("DELETE FROM shot_asset_refs WHERE shot_id=?", shot.id);
        run("UPDATE asset_rejections SET resolved=1 WHERE target_type='shot' AND target_id=?", shot.id);
        run(
          "UPDATE shots SET keyframe_prompt='',keyframe_panels_json='[]',video_prompt='',video_prompt_model='',updated_at=? WHERE id=?",
          now, shot.id,
        );
      }
      run("COMMIT");
    } catch (error) {
      run("ROLLBACK");
      throw error;
    }
  }

  return startEpisodePipeline(episodeId, {
    ...pipelineConfig(row),
    ...input,
    resplitPolicy: mode === "from-script" ? "rebuild" : "continue",
  });
}

export function resumeEpisodePipeline(
  episodeId: string,
  options: EpisodePipelineResumeOptions = {},
): ReturnType<typeof getEpisodePipeline> {
  const row = rowForEpisode(episodeId);
  if (!row) return null;
  if (pipelineLaneById.has(row.id)) throw new PipelineApiError("PIPELINE_CHECKPOINT_BUSY",
    "当前检查点正在完成后台更新，请稍后再点继续；不会提交重复任务。");
  const storedConfig = pipelineConfig(row);
  const nextConfig = resumeConfig(episodeId, storedConfig, options);
  const requestedMode = nextConfig.executionMode;
  if (row.stage === "keyframe-review" && requestedMode === "keyframe-gated") {
    const shots = listShots(episodeId);
    const missing = shots.filter((shot) => !usableSelectedAsset(shot.id, "image"));
    if (missing.length > 0) {
      throw new PipelineApiError(
        "PIPELINE_KEYFRAME_APPROVAL_REQUIRED",
        `关键帧质量闸门尚未通过：还有 ${missing.length} 个分镜没有人工优选关键帧（${missing.slice(0, 8).map((shot) => shot.code).join("、")}）。`,
      );
    }
  }
  if (storedConfig.runScope === "assembly"
    && !(["attention", "paused"].includes(row.status) && row.stage === "director-review"
      && (pipelineState(row).directorReview || pipelineState(row).directorRegeneration))) {
    return startAssemblyAutomation(episodeId, nextConfig);
  }
  let activeJobId = row.active_job_id;
  let reconciledMessage = "";
  if (requestedMode !== storedConfig.executionMode) {
    reconciledMessage = `自动化方式已切换为${requestedMode === "keyframe-gated" ? "关键帧分段" : "一站到底"}；从检查点继续。`;
  }
  const routesChanged = (["automationMode", "textProfileId", "imageProfileId", "videoProfileId", "jimengModel"] as const)
    .some((key) => storedConfig[key] !== nextConfig[key]);
  // Compare each queued job's real snapshot too: an earlier interrupted resume may already
  // have saved the new pipeline config while leaving an old unclaimed job in the queue.
  const superseded = supersedeQueuedVideoJobs(episodeId, nextConfig.videoProfileId, nextConfig.jimengModel);
  if (activeJobId && superseded.includes(activeJobId)) activeJobId = null;
  if (routesChanged || superseded.length) {
    // Never detach an in-flight provider task when switching modes. Its immutable snapshot
    // remains the authority for collection; only not-yet-dispatched tasks can be replaced.
    if (activeJobId) {
      const active = get<{ capability: "text" | "image" | "video"; profile_id: string }>("SELECT capability,profile_id FROM jobs WHERE id=?", activeJobId);
      if (active && active.capability !== "video" && active.profile_id !== nextConfig[`${active.capability}ProfileId`]
        && cancelQueuedJob(activeJobId).ok) activeJobId = null;
    }
    reconciledMessage = `续跑通道已同步当前选择：${getProfile(nextConfig.videoProfileId)?.label ?? nextConfig.videoProfileId} / ${nextConfig.jimengModel}；已有成果及已开始的任务保留，后续新任务使用最新配置。`;
  }
  run("UPDATE episode_pipelines SET config_json=?, updated_at=? WHERE id=? AND run_id=? AND status=?",
    toJson(nextConfig), nowIso(), row.id, row.run_id, row.status);
  let state = pipelineState(row);
  // 续跑时立即清掉已失效的剧情隔离标记，不等数分钟的资产准备结束后再刷新界面。
  state = { ...state, propContinuityBlocks: Object.fromEntries(Object.entries(state.propContinuityBlocks ?? {})
    .filter(([shotId]) => inspectPropContinuity(shotId).length > 0)) };
  const attentionError = row.error_json ? fromJson<{ code?: string }>(row.error_json, {}) : {};
  if (row.status === "attention" && activeJobId && ["KEYFRAME_IMAGE_QC_ERROR", "KEYFRAME_IMAGE_QC_INVALID"].includes(attentionError.code ?? "")) {
    const retryAttempts = { ...(state.retryAttempts ?? {}) };
    if (state.activeTargetId) delete retryAttempts[retryKeyFor(row.stage, state.activeAction ?? row.stage, state.activeTargetId)];
    state = { ...state, retryAttempts };
    delete state.keyframeQcRetryAt;
  }
  if (["attention", "paused"].includes(row.status) && row.stage === "director-review" && state.directorRegeneration) {
    updatePipeline(row, { status: "running", stage: "director-review", state, activeJobId,
      message: "已从检查点继续 AI 总装导演自动返工；不会重复提交已排队的生视频任务。", error: null, finishedAt: null });
    return getEpisodePipeline(episodeId);
  }
  if (["attention", "paused"].includes(row.status) && row.stage === "director-review" && state.directorReview) {
    const review = state.directorReview;
    const edlJson = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", review.assemblyId)?.edl_json;
    if (!edlJson) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "总装 EDL 不存在，无法继续导演审片");
    const changed = createHash("sha256").update(edlJson).digest("hex") !== review.edlHash;
    if (changed) {
      const scanned = auditEpisodeProgress(episodeId, "continue");
      const stage = BASE_PROGRESS[scanned.stage] < BASE_PROGRESS["director-review"] ? scanned.stage : "director-review";
      updatePipeline(row, { status: "running", stage,
        state: { ...state, directorRunKey: undefined, directorReview: undefined, resumeAudit: scanned.audit },
        activeJobId: null, progress: BASE_PROGRESS[stage],
        message: "总装 EDL 已修改；旧导演建议不再有效，正在基于新剪辑重新审片。", error: null, finishedAt: null });
      return getEpisodePipeline(episodeId);
    }
    const unresolved = review.pending.filter((item) => !review.decisions[item.id]);
    if (unresolved.length > 0) throw new PipelineApiError("DIRECTOR_ADVICE_PENDING",
      `还有 ${unresolved.length} 项导演建议未处理（${unresolved.map((item) => item.shotCode).join("、")}）。请逐项处理或明确保留；也可修改总装 EDL 后重新审片。`);
    updatePipeline(row, { status: "running", stage: "assembly-qc", state,
      activeJobId: null, progress: BASE_PROGRESS["assembly-qc"],
      message: `导演建议已逐项确认：自动应用 ${state.directorApplied ?? 0} 项，明确保留 ${review.pending.length} 项；继续总装 QC。`,
      error: null, finishedAt: null });
    return getEpisodePipeline(episodeId);
  }
  // 每次恢复都重新扫描真实产物。上游分镜被替换后，旧的“总装”检查点不再可信，
  // 必须自动回退到最早缺口；这也是安全续跑与主动重置的边界。
  const scanned = auditEpisodeProgress(episodeId, "continue");
  // The generation stage reconnects the original task, including a recovered unselected
  // result. Resume must not reject it just because active_job_id was lost.
  const currentShots = listShots(episodeId);
  const preservedBlocks = currentKeyframeBlocks(state, currentShots);
  const manuallyAcceptedIds = new Set(currentShots.filter((shot) => {
    const image = usableSelectedAsset(shot.id, "image");
    return image && getKeyframeImageQc(image.id)?.manualReview?.valid;
  }).map((shot) => shot.id));
  const obsoleteRemediation = state.keyframeRemediationJob && manuallyAcceptedIds.has(state.keyframeRemediationJob.shotId);
  if (obsoleteRemediation) cancelQueuedJob(state.keyframeRemediationJob!.jobId);
  // 只解绑人工已替代的关键帧任务，不取消运行任务，也不碰已提交的生视频任务。
  if (row.stage === "generate-keyframes" && activeJobId
    && ((state.activeAction === "keyframe-image" && manuallyAcceptedIds.has(state.activeTargetId ?? ""))
      || (obsoleteRemediation && activeJobId === state.keyframeRemediationJob!.jobId))) {
    cancelQueuedJob(activeJobId);
    activeJobId = null;
  }
  const resumedState: PipelineState = { ...scanned.state,
    keyframeBlocks: preservedBlocks, keyframeCandidates: state.keyframeCandidates,
    keyframeHardFailure: state.keyframeHardFailure && manuallyAcceptedIds.has(state.keyframeHardFailure.shotId)
      ? undefined : state.keyframeHardFailure,
    keyframeRemediationAttempts: state.keyframeRemediationAttempts,
    keyframeSafetyAttempts: state.keyframeSafetyAttempts,
    keyframeRemediationJob: obsoleteRemediation ? undefined : state.keyframeRemediationJob,
    videoRecovery: state.videoRecovery,
  };
  if (activeJobId) {
    const active = get<{ status: string; remote_task_id: string | null }>("SELECT status,remote_task_id FROM jobs WHERE id=?", activeJobId);
    if (!active || active.status === "failed" || active.status === "cancelled"
      || (active.status === "succeeded" && !(row.stage === "generate-keyframes" && state.activeAction === "keyframe-image")
        && !(row.stage === "generate-videos" && state.activeAction === "video"))) activeJobId = null;
    else if (scanned.stage !== row.stage) {
      if (active.status === "queued" && !active.remote_task_id && !getJimengBrowserTask(activeJobId)) {
        cancelQueuedJob(activeJobId);
        activeJobId = null;
      } else {
        throw new PipelineApiError("PIPELINE_UPSTREAM_CHANGED_WITH_ACTIVE_JOB", "检测到上游成果已经变化，但旧检查点仍有任务执行中；请等待任务结束后再安全续跑");
      }
    }
  }
  const keepActive = Boolean(activeJobId && scanned.stage === row.stage);
  updatePipeline(row, {
    status: "running",
    stage: keepActive ? row.stage : scanned.stage,
    state: keepActive ? { ...state, keyframeBlocks: preservedBlocks } : resumedState,
    activeJobId: keepActive ? activeJobId : null,
    progress: keepActive ? row.progress : scanned.progress,
    message: reconciledMessage || (keepActive ? `从检查点继续：${STAGE_LABELS[row.stage]}` : scanned.message),
    error: null,
    finishedAt: null,
  });
  return getEpisodePipeline(episodeId);
}

/** 旧版“重试后跳过”不能算作关键帧阶段完成；由用户逐镜显式解除。 */
export function retrySkippedKeyframe(episodeId: string, shotId: string): ReturnType<typeof getEpisodePipeline> {
  const row = rowForEpisode(episodeId);
  if (!row) throw new PipelineApiError("PIPELINE_NOT_FOUND", "这集还没有流水线记录");
  if (row.status === "running") throw new PipelineApiError("PIPELINE_ALREADY_RUNNING", "请先暂停流水线再解除跳过");
  const shot = getShot(shotId);
  if (!shot || shot.episodeId !== episodeId) throw new PipelineApiError("SHOT_NOT_FOUND", "分镜不属于本集");
  const state = pipelineState(row);
  const skipped = state.skippedTasks?.[shotId];
  if (!skipped || skipped.stage !== "generate-keyframes") throw new PipelineApiError("KEYFRAME_NOT_SKIPPED", "该镜没有待解除的关键帧跳过记录");
  const skippedTasks = { ...(state.skippedTasks ?? {}) };
  delete skippedTasks[shotId];
  const retryAttempts = { ...(state.retryAttempts ?? {}) };
  for (const key of Object.keys(retryAttempts)) if (key.startsWith(`generate-keyframes:`) && key.endsWith(`:${shotId}`)) delete retryAttempts[key];
  updatePipeline(row, {
    status: "paused",
    state: { ...state, skippedTasks, retryAttempts,
      keyframeHardFailure: state.keyframeHardFailure?.shotId === shotId ? undefined : state.keyframeHardFailure },
    message: `${shot.code} 已解除旧版自动跳过；请先核对上一镜 Last 与人物资产，再从检查点继续。`,
    error: null,
  });
  return getEpisodePipeline(episodeId);
}

export function resolveDirectorAdvice(episodeId: string, adviceId: string,
  choice: "keep", note: string): ReturnType<typeof getEpisodePipeline> {
  const row = rowForEpisode(episodeId);
  if (!row || row.stage !== "director-review" || !["attention", "paused"].includes(row.status)) {
    throw new PipelineApiError("DIRECTOR_REVIEW_NOT_PENDING", "当前没有等待确认的总装导演建议");
  }
  const state = pipelineState(row);
  const review = state.directorReview;
  if (!review || !review.pending.some((item) => item.id === adviceId)) {
    throw new PipelineApiError("DIRECTOR_ADVICE_NOT_FOUND", "导演建议不存在或已过期");
  }
  const edlJson = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", review.assemblyId)?.edl_json;
  if (!edlJson || createHash("sha256").update(edlJson).digest("hex") !== review.edlHash) {
    throw new PipelineApiError("DIRECTOR_REVIEW_STALE", "总装已修改，请续跑以重新审片，旧建议不能直接确认");
  }
  const cleanNote = note.trim();
  if (cleanNote.length < 4) throw new PipelineApiError("DIRECTOR_DECISION_NOTE_REQUIRED", "请至少写 4 个字说明如何处理或为何保留");
  const decisions = { ...review.decisions, [adviceId]: { choice, note: cleanNote, decidedAt: nowIso() } };
  updatePipeline(row, { state: { ...state, directorReview: { ...review, decisions } },
    message: `导演建议已确认 ${Object.keys(decisions).length}/${review.pending.length} 项；全部处理后可从检查点继续。` });
  return getEpisodePipeline(episodeId);
}

export function getEpisodePipeline(episodeId: string, summary = false) {
  const row = rowForEpisode(episodeId);
  if (!row) return null;
  const archiveSummary = get<{ total: number; last_reset_at: string | null }>(
    "SELECT COUNT(*) AS total, MAX(created_at) AS last_reset_at FROM episode_pipeline_archives WHERE episode_id=?",
    episodeId,
  );
  const shots = listShots(episodeId);
  const items = summary ? [] : uniqueReferencedItems(episodeId);
  const selected = summary ? get<{ images: number; videos: number; ready: number; total: number }>(`
    SELECT
      (SELECT COUNT(*) FROM shots s WHERE s.episode_id=? AND EXISTS (SELECT 1 FROM assets a WHERE a.shot_id=s.id AND a.kind='image' AND a.selected=1)) images,
      (SELECT COUNT(*) FROM shots s WHERE s.episode_id=? AND EXISTS (SELECT 1 FROM assets a WHERE a.shot_id=s.id AND a.kind='video' AND a.selected=1)) videos,
      (SELECT COUNT(DISTINCT i.id) FROM asset_items i JOIN shot_asset_refs r ON r.item_id=i.id JOIN shots s ON s.id=r.shot_id WHERE s.episode_id=? AND i.status='approved' AND i.approved_asset_id IS NOT NULL) ready,
      (SELECT COUNT(DISTINCT r.item_id) FROM shot_asset_refs r JOIN shots s ON s.id=r.shot_id WHERE s.episode_id=?) total`,
    episodeId, episodeId, episodeId, episodeId)! : undefined;
  const keyframePrompts = shots.filter((shot) => shot.keyframePrompt.trim() && keyframePanelsReady(shot)).length;
  const keyframes = summary ? selected!.images : shots.filter((shot) => usableSelectedAsset(shot.id, "image")).length;
  const videoPrompts = shots.filter((shot) => shot.videoPrompt.trim()).length;
  const videos = summary ? selected!.videos : shots.filter((shot) => usableSelectedAsset(shot.id, "video")).length;
  const assetsReady = summary ? selected!.ready : items.filter(approvedAssetItemReady).length;
  const readinessEntries = (summary ? [] : shots).map((shot) => ({ shotId: shot.id, shotCode: shot.code,
    ...inspectKeyframeReadiness(shot, planShotReferences(shot.id, "image").references) }));
  const state = pipelineState(row);
  const keyframeBlocks = Object.values(summary ? state.keyframeBlocks ?? {} : currentKeyframeBlocks(state, shots)).sort((a, b) => a.shotCode.localeCompare(b.shotCode));
  const legacyVideoCompletion = row.stage === "completed" && state.completionTarget !== "subtitled-final";
  const allVideosReady = shots.length > 0 && videos >= shots.length;
  const reportedProgress = legacyVideoCompletion
    ? progressFor("generate-videos", videos, shots.length)
    : row.progress;
  return {
    view: summary ? "summary" : "detail",
    countsBasis: summary ? "registered-selections-not-qc" : "fresh-qc",
    id: row.id,
    runId: row.run_id,
    episodeId: row.episode_id,
    status: row.status,
    stage: row.stage,
    stageLabel: legacyVideoCompletion
      ? allVideosReady ? "等待安全自动总装" : "等待补齐分镜视频"
      : STAGE_LABELS[row.stage],
    config: pipelineConfig(row),
    progress: reportedProgress,
    message: legacyVideoCompletion
      ? allVideosReady
        ? `已确认 ${videos}/${shots.length} 个分镜均有优选视频；继续后进入安全总装与字幕成片`
        : `历史流水线记录与当前素材不一致：仅找到 ${videos}/${shots.length} 个优选视频；继续后会先补齐缺失视频，不会直接进入总装`
      : row.message,
    error: fromJson<{ code: string; message: string } | null>(row.error_json, null),
    activeJobId: row.active_job_id,
    skippedTasks: Object.values(state.skippedTasks ?? {}).sort((a, b) => a.skippedAt.localeCompare(b.skippedAt)),
    keyframeBlocks,
    propContinuityBlocks: Object.values(state.propContinuityBlocks ?? {}).sort((a, b) => a.shotCode.localeCompare(b.shotCode)),
    directorReview: state.directorReview ?? null,
    directorWarnings: state.directorWarnings ?? [],
    partialCompletion: Boolean(state.partialCompletion || Object.keys(state.skippedTasks ?? {}).length > 0 || keyframeBlocks.length > 0 || Object.keys(state.propContinuityBlocks ?? {}).length > 0),
    sceneContinuity: summary ? undefined : episodeSceneContinuityPlan(episodeId),
    keyframeReadiness: summary ? undefined : {
      review: readinessEntries.filter((entry) => entry.level === "review").length,
      watch: readinessEntries.filter((entry) => entry.level === "watch").length,
      entries: readinessEntries.filter((entry) => entry.level !== "normal"),
    },
    keyframePhaseComplete: state.completionTarget === "keyframes" || row.stage === "keyframe-review",
    finalComplete: state.completionTarget === "subtitled-final",
    resumeAudit: state.resumeAudit ?? null,
    outputs: {
      assemblyId: state.assemblyId ?? null,
      masterRenderId: state.masterRenderId ?? null,
      subtitleTrackId: state.subtitleTrackId ?? null,
      directorApplied: state.directorApplied ?? 0,
      directorSkipped: state.directorSkipped ?? 0,
      deliveryQc: state.deliveryQc ?? null,
    },
    counts: {
      shots: shots.length,
      assetsReady,
      assetsTotal: summary ? selected!.total : items.length,
      keyframePrompts,
      keyframes,
      keyframeCandidates: summary ? Object.keys(state.keyframeCandidates ?? {}).length : shots.filter((shot) => Boolean(usableKeyframeCandidate(state, shot.id))).length,
      videoPrompts,
      videos,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    resetHistory: {
      count: Number(archiveSummary?.total ?? 0),
      lastResetAt: archiveSummary?.last_reset_at ?? null,
    },
  };
}

type PipelineLane = "planning" | "assets" | "prompt" | "image" | "video" | "assembly";
const pipelineLaneById = new Map<string, PipelineLane>();
const pipelineLaneActive = new Map<PipelineLane, number>([
  ["planning", 0], ["assets", 0], ["prompt", 0], ["image", 0], ["video", 0], ["assembly", 0],
]);
let promptRecoveryInFlight = false;

function pipelineLaneForStage(stage: EpisodePipelineStage): PipelineLane {
  if (stage === "resplit" || stage === "mount-assets") return "planning";
  if (stage === "prepare-assets") return "assets";
  if (stage === "write-keyframe-prompts" || stage === "write-video-prompts") return "prompt";
  if (stage === "generate-keyframes") return "image";
  if (stage === "generate-videos") return "video";
  return "assembly";
}

function pipelineLaneLimit(lane: PipelineLane): number {
  const envKey: Record<PipelineLane, string> = {
    planning: "KERNEL_PIPELINE_PLANNING_CONCURRENCY",
    assets: "KERNEL_PIPELINE_ASSETS_CONCURRENCY",
    prompt: "KERNEL_PIPELINE_PROMPT_CONCURRENCY",
    image: "KERNEL_PIPELINE_IMAGE_CONCURRENCY",
    video: "KERNEL_PIPELINE_VIDEO_CONCURRENCY",
    assembly: "KERNEL_PIPELINE_ASSEMBLY_CONCURRENCY",
  };
  const fallback: Record<PipelineLane, number> = {
    planning: 2, assets: 2, prompt: 4, image: 4, video: 4, assembly: 2,
  };
  const value = Number(process.env[envKey[lane]] ?? fallback[lane]);
  return Number.isFinite(value) ? Math.max(1, Math.min(16, Math.floor(value))) : fallback[lane];
}

export type PipelineExecutionLane = {
  id: PipelineLane;
  label: string;
  active: number;
  limit: number;
  waiting: number;
};

export type PipelineExecutionItem = {
  id: string;
  dramaId: string;
  dramaTitle: string;
  episodeId: string;
  episodeCode: string;
  episodeTitle: string;
  status: EpisodePipelineStatus;
  stage: EpisodePipelineStage;
  stageLabel: string;
  lane: PipelineLane;
  laneLabel: string;
  progress: number;
  message: string;
  activeJobId: string | null;
  retryCount: number;
  skippedCount: number;
  error: { code: string; message: string } | null;
  updatedAt: string;
};

const PIPELINE_LANES: PipelineLane[] = ["planning", "assets", "prompt", "image", "video", "assembly"];
const PIPELINE_LANE_LABELS: Record<PipelineLane, string> = {
  planning: "规划",
  assets: "资产",
  prompt: "提示词",
  image: "生图",
  video: "视频",
  assembly: "总装",
};

export function getPipelineExecutionSnapshot(dramaId?: string): {
  lanes: PipelineExecutionLane[];
  pipelines: PipelineExecutionItem[];
} {
  const rows = all<PipelineRow>(
    "SELECT * FROM episode_pipelines WHERE status IN ('running','paused','attention') ORDER BY updated_at DESC",
  ).filter((row) => {
    if (!dramaId) return true;
    return getEpisode(row.episode_id)?.dramaId === dramaId;
  });

  const runningByLane = new Map<PipelineLane, number>();
  const pipelines = rows.map((row): PipelineExecutionItem => {
    const episode = getEpisode(row.episode_id);
    const drama = episode ? getDrama(episode.dramaId) : undefined;
    const state = pipelineState(row);
    const lane = pipelineLaneForStage(row.stage);
    if (row.status === "running") runningByLane.set(lane, (runningByLane.get(lane) ?? 0) + 1);
    const retryCount = Math.max(0, ...Object.values(state.retryAttempts ?? {}).map((item) => item.attempts));
    return {
      id: row.id,
      dramaId: episode?.dramaId ?? "",
      dramaTitle: drama?.title ?? "",
      episodeId: row.episode_id,
      episodeCode: episode?.code ?? "",
      episodeTitle: episode?.title ?? "",
      status: row.status,
      stage: row.stage,
      stageLabel: STAGE_LABELS[row.stage],
      lane,
      laneLabel: PIPELINE_LANE_LABELS[lane],
      progress: row.progress,
      message: row.message,
      activeJobId: row.active_job_id,
      retryCount,
      skippedCount: Object.keys(state.skippedTasks ?? {}).length,
      error: fromJson<{ code: string; message: string } | null>(row.error_json, null),
      updatedAt: row.updated_at,
    };
  });

  const lanes = PIPELINE_LANES.map((lane): PipelineExecutionLane => {
    const active = pipelineLaneActive.get(lane) ?? 0;
    const waiting = Math.max(0, (runningByLane.get(lane) ?? 0) - active);
    return {
      id: lane,
      label: PIPELINE_LANE_LABELS[lane],
      active,
      limit: pipelineLaneLimit(lane),
      waiting,
    };
  });

  return { lanes, pipelines };
}

async function tickOnePipeline(baseUrl: string, row: PipelineRow): Promise<{ did: boolean; pipelineId?: string; detail?: string }> {
  try {
    const config = pipelineConfig(row);
    if (row.stage === "resplit") await tickResplit(baseUrl, row, config);
    else if (row.stage === "mount-assets") await tickMount(baseUrl, row, config);
    else if (row.stage === "prepare-assets") await tickPrepareAssets(baseUrl, row, config);
    else if (row.stage === "write-keyframe-prompts") await tickPromptStage(baseUrl, row, config, "keyframe");
    else if (row.stage === "generate-keyframes") await tickGenerationStage(baseUrl, row, config, "image");
    else if (row.stage === "write-video-prompts") await tickPromptStage(baseUrl, row, config, "video");
    else if (row.stage === "generate-videos") await tickGenerationStage(baseUrl, row, config, "video");
    else if (row.stage === "create-assembly") await tickCreateAssembly(row);
    else if (row.stage === "technical-trim") await tickTechnicalTrim(row);
    else if (row.stage === "director-review") await tickDirectorReview(baseUrl, row, config);
    else if (row.stage === "assembly-qc") await tickAssemblyQc(row);
    else if (row.stage === "assembly-package") await tickAssemblyPackage(row);
    else if (row.stage === "render-master") await tickRenderMaster(row);
    else if (row.stage === "generate-subtitles") await tickGenerateSubtitles(row);
    else if (row.stage === "render-subtitles") await tickRenderSubtitles(row);
    else if (row.stage === "delivery-qc") await tickDeliveryQc(row);
    return { did: true, pipelineId: row.id, detail: row.stage };
  } catch (error) {
    const code = error instanceof PipelineApiError ? error.code : "PIPELINE_ERROR";
    const message = error instanceof Error ? error.message : String(error);
    const latest = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", row.id) ?? row;
    // 用户在异步生图/质检期间点了暂停或取消时，旧 tick 不得把流水线重新置为运行。
    if (latest.status !== "running") return { did: false, pipelineId: latest.id, detail: `ignored after ${latest.status}` };
    const state = pipelineState(latest);
    const targetId = state.activeTargetId;
    const action = state.activeAction ?? latest.stage;
    const label = pipelineTargetLabel(targetId);
    const key = targetId ? retryKeyFor(latest.stage, action, targetId) : "";
    const previousAttempts = key ? state.retryAttempts?.[key]?.attempts ?? 0 : 0;
    const nextAttempts = previousAttempts + 1;

    // 视频文字链的技术恢复不能丢弃父任务、重写正文或进入通用“重试后跳过”。
    // 内容/取消/审核耗尽等终态保留检查点交待处理；只有真实内容失败才由本阶段改写。
    if (latest.stage === "write-video-prompts") {
      if (videoPromptTransportFailure(code)) {
        const attempts = (state.videoPromptTransportRetry?.attempts ?? 0) + 1;
        const exhausted = attempts >= MAX_VIDEO_PROMPT_TRANSPORT_RETRIES;
        updatePipeline(latest, { status: exhausted ? "attention" : "running",
          state: { ...state, videoPromptTransportRetry: { attempts, code, message,
            retryAt: new Date(Date.now() + Math.min(60_000, 2_000 * 2 ** (attempts - 1))).toISOString() } },
          message: `${label} 原提示词与审核检查点保留；${exhausted ? "本机接口持续不可用，请修复连接后继续" : "正在恢复本机连接，只重试当前步骤"}，不会重写或跳过：${message}`,
          error: exhausted ? { code, message } : null });
        return { did: true, pipelineId: latest.id, detail: `video prompt transport retry ${attempts}` };
      }
      updatePipeline(latest, { status: "attention",
        message: `${label} 视频提示词检查点保留，处理后继续原任务；未跳过、未重新提交视频：${message}`,
        error: { code, message } });
      return { did: true, pipelineId: latest.id, detail: `video prompt attention: ${code}` };
    }

    if (code === "VIDEO_RESULT_SELECTION_FAILED") {
      const attempts = state.retryAttempts?.[key]?.code === code ? nextAttempts : 1;
      updatePipeline(latest, { status: attempts >= 3 ? "attention" : "running",
        state: { ...state, videoSelectionRetryAt: new Date(Date.now() + attempts * 20_000).toISOString(),
          retryAttempts: { ...state.retryAttempts, [key]: {
            attempts, stage: latest.stage, action, targetId: targetId ?? "", code, message, updatedAt: nowIso(),
          } } },
        message: `${label} 原视频保留；自动优选接口暂时失败，${attempts >= 3 ? "请修复接口后续跑" : "稍后重试优选"}，不会重新生成或跳过此镜：${message}`,
        error: attempts >= 3 ? { code, message } : null });
      return { did: true, pipelineId: latest.id, detail: "retry original video selection" };
    }

    if (code === "KEYFRAME_IMAGE_QC_ERROR" || code === "KEYFRAME_IMAGE_QC_INVALID") {
      const qcAttempts = state.retryAttempts?.[key]?.code === code ? nextAttempts : 1;
      const nextState: PipelineState = {
        ...state,
        keyframeQcRetryAt: new Date(Date.now() + Math.min(120_000, qcAttempts * 20_000)).toISOString(),
        retryAttempts: { ...(state.retryAttempts ?? {}), [key]: {
          attempts: qcAttempts, stage: latest.stage, action, targetId: targetId ?? "", code, message, updatedAt: nowIso(),
        } },
      };
      updatePipeline(latest, {
        status: qcAttempts >= MAX_TARGET_RETRIES ? "attention" : "running",
        state: nextState,
        message: qcAttempts >= MAX_TARGET_RETRIES
          ? `${label} 图片已保留；质检连续 ${qcAttempts} 次技术异常。修复质检通道后从检查点继续，只重审原图，不会重新生图：${message}`
          : `${label} 图片已保留；质检技术异常，稍后第 ${qcAttempts + 1} 次只重审原图：${message}`,
        error: qcAttempts >= MAX_TARGET_RETRIES ? { code, message } : null,
      });
      return { did: true, pipelineId: latest.id, detail: `qc retry ${qcAttempts}: ${code}` };
    }

    if (NON_RETRYABLE_TARGET_ERRORS.has(code)) {
      const config = pipelineConfig(latest);
      const blockedShot = targetId ? getShot(targetId) : undefined;
      if (latest.stage === "generate-keyframes"
        && (config.executionMode === "keyframe-gated" || isAutoRepairableKeyframeFailure(code))
        && blockedShot && !usableSelectedAsset(blockedShot.id, "image")) {
        const nextBlocks = { ...currentKeyframeBlocks(state, listShots(latest.episode_id)),
          [blockedShot.id]: { ...keyframeBlock(blockedShot, ["IMAGE_SAFETY_REFUSED", "IMAGE_SAFETY_PRESENTATION_INVALID"].includes(code) ? IMAGE_SAFETY_CATEGORY : state.keyframeHardFailure?.category ?? code, message),
            ...(code === "IMAGE_SAFETY_REFUSED" ? { sourceJobId: latest.active_job_id ?? undefined } : {}) } };
        updatePipeline(latest, {
          status: "running", activeJobId: null,
          state: { ...clearActiveState(latest, state), keyframeBlocks: nextBlocks },
          message: `${blockedShot.code} 已隔离待修复；候选图保留但未优选，其余独立镜头继续，之后限次自动重规划。${message}`,
          error: null,
        });
        return { did: true, pipelineId: latest.id, detail: `keyframe quarantined: ${code}` };
      }
      updatePipeline(latest, {
        status: "attention",
        ...(["KEYFRAME_REPEAT_HARD_GATE", "KEYFRAME_HANDOFF_STALE"].includes(code)
          ? { activeJobId: null, state: clearActiveState(latest, state) } : {}),
        message: `已停在「${STAGE_LABELS[latest.stage]}」：${message}`,
        error: { code, message },
      });
      return { did: true, pipelineId: latest.id, detail: `attention: ${code}` };
    }

    if (targetId && code !== "PIPELINE_JOB_CANCELLED" && nextAttempts <= MAX_TARGET_RETRIES) {
      const nextState = clearActiveState(latest, {
        ...state,
        retryAttempts: {
          ...(state.retryAttempts ?? {}),
          [key]: {
            attempts: nextAttempts,
            stage: latest.stage,
            action,
            targetId,
            code,
            message,
            updatedAt: nowIso(),
          },
        },
      });
      updatePipeline(latest, {
        status: "running",
        activeJobId: null,
        state: nextState,
        message: `${label}处理失败，正在进行第 ${nextAttempts}/${MAX_TARGET_RETRIES} 次重试：${message}`,
        error: null,
      });
      return { did: true, pipelineId: latest.id, detail: `retry ${nextAttempts}/${MAX_TARGET_RETRIES}: ${code}` };
    }

    if (targetId && latest.stage === "prepare-assets" && code !== "PIPELINE_JOB_CANCELLED") {
      updatePipeline(latest, { status: "attention", activeJobId: null, state: clearActiveState(latest, state),
        message: `「${label}」资产准备连续失败，已停止重试并保留成果；不会跳过缺失资产进入生图：${message}`,
        error: { code: "ASSET_PREPARATION_EXHAUSTED", message } });
      return { did: true, pipelineId: latest.id, detail: `asset preparation exhausted: ${code}` };
    }
    if (targetId && code !== "PIPELINE_JOB_CANCELLED") {
      const retryAttempts = { ...(state.retryAttempts ?? {}) };
      delete retryAttempts[key];
      const skippedAt = nowIso();
      const nextState = clearActiveState(latest, {
        ...state,
        retryAttempts,
        skippedTasks: {
          ...(state.skippedTasks ?? {}),
          [targetId]: {
            targetId,
            label,
            stage: latest.stage,
            action,
            code,
            message,
            attempts: nextAttempts,
            skippedAt,
          },
        },
        partialCompletion: true,
      });
      updatePipeline(latest, {
        status: "running",
        activeJobId: null,
        state: nextState,
        message: `${label}重试 ${MAX_TARGET_RETRIES} 次仍失败，已跳过并继续下一个任务：${message}`,
        error: null,
      });
      return { did: true, pipelineId: latest.id, detail: `skipped ${targetId}: ${code}` };
    }

    const stageAttempts = (state.stageRetryAttempts?.[latest.stage] ?? 0) + 1;
    if (code !== "PIPELINE_JOB_CANCELLED" && stageAttempts <= MAX_TARGET_RETRIES) {
      const nextState = {
        ...state,
        stageRetryAttempts: {
          ...(state.stageRetryAttempts ?? {}),
          [latest.stage]: stageAttempts,
        },
      };
      updatePipeline(latest, {
        status: "running",
        state: nextState,
        activeJobId: null,
        message: `${STAGE_LABELS[latest.stage]}失败，正在进行第 ${stageAttempts}/${MAX_TARGET_RETRIES} 次重试：${message}`,
        error: null,
      });
      return { did: true, pipelineId: latest.id, detail: `stage retry ${stageAttempts}/${MAX_TARGET_RETRIES}: ${code}` };
    }

    const fallback = code === "PIPELINE_JOB_CANCELLED" ? undefined : safeStageFallback(latest);
    if (fallback) {
      const skippedKey = "stage:" + latest.stage;
      const nextState: PipelineState = {
        ...state,
        partialCompletion: true,
        skippedTasks: {
          ...(state.skippedTasks ?? {}),
          [skippedKey]: {
            targetId: skippedKey,
            label: STAGE_LABELS[latest.stage],
            stage: latest.stage,
            action: latest.stage,
            code,
            message,
            attempts: stageAttempts,
            skippedAt: nowIso(),
          },
        },
      };
      advance(latest, fallback.stage, fallback.message, nextState);
      return { did: true, pipelineId: latest.id, detail: `stage skipped ${latest.stage}: ${code}` };
    }

    updatePipeline(latest, {
      status: "attention",
      message: `已停在「${STAGE_LABELS[latest.stage]}」，处理后可从这里继续`,
      error: { code, message },
    });
    return { did: true, pipelineId: latest.id, detail: `${code}: ${message}` };
  } finally {
    const lane = pipelineLaneById.get(row.id);
    pipelineLaneById.delete(row.id);
    if (lane) pipelineLaneActive.set(lane, Math.max(0, (pipelineLaneActive.get(lane) ?? 1) - 1));
  }
}

/** 已保存当前版本且审核通过的正文，不能继续显示旧通用错误造成的“跳过”。 */
function reconcileCompletedVideoPromptState(row: PipelineRow): PipelineRow {
  const state = pipelineState(row);
  const skipped = { ...state.skippedTasks }, retries = { ...state.retryAttempts };
  let changed = false;
  const completed = new Map<string, boolean>();
  const ready = (id: string) => {
    if (completed.has(id)) return completed.get(id)!;
    const shot = getShot(id);
    const spec = shot ? fromJson<{ autoReview?: { video?: { status?: string } } }>(shot.specJson, {}) : {};
    const readiness = shot ? videoPromptReadiness(shot) : undefined;
    const valid = Boolean(shot?.videoPrompt.trim() && readiness?.ready && !readiness.legacy
      && (spec.autoReview?.video?.status === "pass" || pipelineConfig(row).autoReviewEnabled === false));
    completed.set(id, valid);
    return valid;
  };
  for (const [id, record] of Object.entries(skipped)) {
    if (record.stage === "write-video-prompts" && ready(record.targetId)) { delete skipped[id]; changed = true; }
  }
  for (const [key, record] of Object.entries(retries)) {
    if (record.stage === "write-video-prompts" && ready(record.targetId)) { delete retries[key]; changed = true; }
  }
  if (!changed) return row;
  const next = { ...state, skippedTasks: skipped, retryAttempts: retries,
    partialCompletion: Boolean(Object.keys(skipped).length || Object.keys(state.keyframeBlocks ?? {}).length
      || Object.keys(state.propContinuityBlocks ?? {}).length) };
  updatePipeline(row, { state: next });
  return { ...row, state_json: toJson(next) };
}

export async function tickEpisodePipelines(baseUrl: string): Promise<{ did: boolean; pipelineId?: string; detail?: string }> {
  // 发布前已转入待处理/暂停的流水线也可清理已完成正文的旧误跳过。
  // 只修正可验证的状态，不改变运行状态，不复活取消任务或人工驳回视频。
  for (const row of all<PipelineRow>(`SELECT * FROM episode_pipelines
    WHERE status IN ('running','attention','paused') AND state_json LIKE '%write-video-prompts%'`)) {
    reconcileCompletedVideoPromptState(row);
  }
  recoverVideoAttention();
  const rows = all<PipelineRow>(
    "SELECT * FROM episode_pipelines WHERE status='running' ORDER BY updated_at ASC LIMIT 40",
  );
  const started: string[] = [];
  for (const snapshot of rows) {
    const row = reconcileCompletedVideoPromptState(snapshot);
    if (pipelineLaneById.has(row.id)) continue;
    const lane = pipelineLaneForStage(row.stage);
    const active = pipelineLaneActive.get(lane) ?? 0;
    if (active >= pipelineLaneLimit(lane)) continue;
    pipelineLaneActive.set(lane, active + 1);
    pipelineLaneById.set(row.id, lane);
    started.push(row.id);
    void tickOnePipeline(baseUrl, row);
  }

  // 提示词修正恢复独立执行，不能阻塞其它剧集的调度。
  if (!promptRecoveryInFlight) {
    promptRecoveryInFlight = true;
    void recoverPromptAttention(baseUrl).then((recovered) => {
      if (!recovered || pipelineLaneById.has(recovered.id)) return;
      const lane = pipelineLaneForStage(recovered.stage);
      const active = pipelineLaneActive.get(lane) ?? 0;
      if (active >= pipelineLaneLimit(lane)) return;
      pipelineLaneActive.set(lane, active + 1);
      pipelineLaneById.set(recovered.id, lane);
      void tickOnePipeline(baseUrl, recovered);
    }).catch(() => {}).finally(() => {
      promptRecoveryInFlight = false;
    });
  }

  return {
    did: started.length > 0,
    pipelineId: started[0],
    detail: started.length > 0
      ? `已启动 ${started.length} 条流水线检查`
      : rows.length > 0 ? "相关流水线通道已满载或正在执行" : "没有运行中的剧集流水线",
  };
}

export function listRunningEpisodePipelines() {
  return all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status='running' ORDER BY updated_at ASC")
    .map((row) => getEpisodePipeline(row.episode_id));
}
