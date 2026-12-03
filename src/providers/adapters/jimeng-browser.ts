import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { AdapterContext, AdapterResult, ProviderAdapter, SyncOutput, WorkerRequest } from "../types.ts";
import { ASSET_DIR, get } from "../../db.ts";
import { assertSubmissionAttempt, assertBoundRecord, type SubmissionAttempt, type BoundRecord, type ResultSource } from "../../../tools/jimeng/scripts/generation-identity.mjs";
import { jimengPlatformFailure } from "../../../tools/jimeng/scripts/platform-failure.mjs";
export type { SubmissionAttempt, BoundRecord, ResultSource } from "../../../tools/jimeng/scripts/generation-identity.mjs";
import { assetPath, sha256Hex } from "./shared.ts";
import type { AutomationMode } from "../../shared/automation-mode.ts";
import { isJimengAutoTakeoverEnabled, localKernelApiBaseUrl } from "../../runtime.ts";
import { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE, PYTHON_EXECUTABLE } from "../../system-tools.ts";
import { FileTaskIndex } from "../../performance/file-task-index.ts";
import { captureObservedProcess, ProcessWatchdogError } from "../../runtime/process-watchdog.ts";
import { withMediaWork } from "../../runtime/media-work.ts";
import { isJimengTakeoverTaskCoolingDown, hasJimengSubmission } from "../takeover-owner.ts";
import { jimengPreparationIssue } from "../../engine/jimeng-input-eligibility.ts";
import { canResumeJimengPreparation, canRepairJimengUploadPreparation, canRepairJimengSubmissionPreparation, JIMENG_UPLOAD_REPAIR_VERSION, JIMENG_SUBMISSION_REPAIR_VERSION } from "../../shared/jimeng-recovery.ts";

export type JimengBrowserTaskState = "awaiting_browser" | "filling" | "auto_confirming" | "awaiting_confirmation" | "submitted" | "awaiting_collection" | "collecting_result" | "blocked_setup" | "blocked_interference" | "awaiting_manual" | "paused" | "cancelled" | "completed" | "failed";
export type JimengConfirmationDecision = "auto_approved" | "manual_required";
export type JimengTakeoverControllerKind = "codex-agent" | "deepseek-compatible";
/** 即梦网页通道固定最多两个隔离工作位。 */
export type JimengWorkerSlot = "A" | "B";

export type JimengTakeoverController = {
  /** 创建任务时固化，项目之后切换模式也不允许中途换接管器。 */
  mode: AutomationMode;
  kind: JimengTakeoverControllerKind;
  label: string;
  frozenAt: string;
};

export type JimengAutomationCheckpoint =
  | "task_created"
  | "page_opened"
  | "model_selected"
  | "references_uploaded"
  | "prompt_filled"
  | "submitted"
  | "conversation_renamed"
  | "result_watch_installed"
  | "result_detected"
  | "result_collected";

export type JimengAutomationLease = {
  owner: string;
  token: string;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
};

/** 网页模型选择的双重可见证据；不能只相信自动化自己回写的规范模型名。 */
export type JimengModelAudit = {
  requestedModel: string;
  /** 下拉列表中实际点击的完整选项原文。 */
  optionText: string;
  /** 关闭下拉列表后，模型选择按钮实际显示的完整原文。 */
  selectorText: string;
  verifiedAt: string;
};

/** 视频生成页全部关键参数的可见证据；缺一项都不允许确认积分或提交。 */
export type JimengGenerationSettingsAudit = {
  requestedMode: "视频生成";
  /** 页面实际显示的生成模式，必须是视频生成，禁止 Agent。 */
  modeText: string;
  requestedAspectRatio: string;
  aspectRatioText: string;
  requestedResolution: string;
  resolutionText: string;
  requestedDurationSeconds: number;
  durationText: string;
  verifiedAt: string;
};

export type JimengAutomationProgress = {
  checkpoint: JimengAutomationCheckpoint;
  checkpointAt: string;
  uploadedReferenceCount: number;
  stageAttempt: number;
  maxStageAttempts: number;
  dedicatedSessionName: string;
  selectedModel?: string;
  modelAudit?: JimengModelAudit;
  generationSettingsAudit?: JimengGenerationSettingsAudit;
  promptHash?: string;
  workPageFingerprint?: string;
  conversationWitness?: JimengConversationWitness;
  conversationWorkspace?: JimengConversationWorkspace;
  conversationLocator?: JimengConversationLocator;
  interferenceDetectedAt?: string;
  lease?: JimengAutomationLease;
  preparationResumes?: Array<{ at: string; previousError: string; previousAttempts: number; userConfirmedNoLibraryUploads?: boolean }>;
  uploadRepair?: { version: string; at: string; previousError: string; previousAttempts: number };
  referenceLayoutVersion?: string;
  submissionRepair?: { version: string; at: string; previousError: string; previousAttempts: number };
  submissionContextVersion?: string;
};

export type JimengConversationWitness = {
  version: 1; jobId: string; beforeNames: string[]; desiredName: string; createdAt: string; reused: boolean;
};
export type JimengConversationWorkspace = {
  version: 1; jobId: string; name: string; pageUrl: string; verifiedAt: string;
  recordKey?: string; submissionNonce?: string;
};
export type JimengConversationLocator = {
  version: 1; jobId: string; submissionNonce: string; name: string; observedAt: string; pageUrl?: string;
};

export const DEFAULT_JIMENG_AUTO_CONFIRM_MAX_CREDITS = 300;
export const JIMENG_BROWSER_MODELS = ["Seedance 2.0 mini", "Seedance 2.5", "Seedance 2.5 (样片模式)"] as const;
export type JimengBrowserModel = typeof JIMENG_BROWSER_MODELS[number];
export const JIMENG_UPLOAD_CONTROL_SELECTOR = '[data-content-generator-references="true"] [id*="-reference-upload-"]';
export const JIMENG_UPLOAD_BRIDGE_MARKER_SELECTOR = 'html[data-starforge-jimeng-upload-bridge="input-file-v1"]';

/** 网页可能显示“即梦”前缀、全角括号及“by Seed”署名；模式名称本身必须完整匹配。 */
export function jimengVisibleModelKey(value: unknown): string {
  return String(value ?? "").trim().toLowerCase()
    .replace(/^选择模型\s*[:：]\s*/u, "")
    .replace(/^即梦\s*/u, "")
    .replace(/^seedance\s*/u, "")
    .replace(/\s+by\s+seed\s*$/u, "")
    .replace(/[（]/gu, "(").replace(/[）]/gu, ")")
    .replace(/\s+/gu, "");
}

/** 兼容旧任务显示名；样片模式不能被误认成普通 2.5，反之亦然。 */
export function normalizeJimengBrowserModel(value: unknown): JimengBrowserModel | undefined {
  const key = jimengVisibleModelKey(value);
  return JIMENG_BROWSER_MODELS.find((model) => jimengVisibleModelKey(model) === key);
}

export function jimengResolutionForModel(model: JimengBrowserModel): "480P" | "720P" {
  return model === "Seedance 2.5 (样片模式)" ? "480P" : "720P";
}

export type JimengConfirmationPolicy = {
  mode: "auto-below-limit";
  /** 单个视频等于此上限时也允许自动确认。 */
  maxCreditsPerVideo: number;
};

export type JimengResultCallback = {
  url: string;
  token: string;
  pollIntervalMs: number;
  installedAt?: string;
};

export type JimengBrowserUploadAudit = {
  expectedCount: number;
  receivedCount: number;
  uniqueCount: number;
  duplicateCount: number;
  fingerprints: string[];
  fingerprintMode: "remote-url" | "remote-asset-id" | "manual" | "visual-ahash+dhash-v1" | "app-state" | "app-state+file-name";
  orderVerified?: boolean;
  expectedOrder?: number[];
  order?: (number | string)[];
  matching?: {
    pageIndex: number;
    dataIndex: number;
    localIndex: number;
    distance: number;
    margin: number;
    accepted: boolean;
  }[];
  maxAcceptedDistance?: number;
  uploadMode?: "human-batch" | "chunked-filechooser" | "batch" | "serial" | "none";
  batchFallbackReason?: string;
  reason?: string;
  verifiedAt: string;
};

type JimengBrowserReference = {
  index: number;
  role: string;
  path: string;
  title: string;
  /** 文件选择器实际上传的规范化文件；所有参考图位于同一个任务暂存目录。 */
  uploadPath?: string;
  /** 资产条目类型，用于决定人脸局部井字密度。 */
  itemType?: string;
  /** 旧任务兼容字段；新任务禁止再通过剪贴板粘贴。 */
  clipboardPath?: string;
  sha256?: string;
};

export type JimengBrowserTask = {
  version: 1 | 2;
  id: string;
  jobId: string;
  /** 结果媒体所属项目目录；旧任务缺失时兼容 data/assets。 */
  dataDir?: string;
  state: JimengBrowserTaskState;
  pageUrl: string;
  /** 网页接管必须精确使用的模型；禁止接管智能体自行切换。 */
  browserModel: string;
  /** 即梦是同一条视频通道；这里仅决定由哪种本机网页接管方式推进。 */
  controller?: JimengTakeoverController;
  /** 从首次接管到结果回传固定绑定，防止两个浏览器工作页串单。 */
  workerSlot?: JimengWorkerSlot;
  /** 新任务的剧名/集号/镜号；网页独立对话再追加完整任务 ID。 */
  conversationTitle: string;
  prompt: string;
  /** 接管程序回写提示词时必须核对该哈希，防止页面被人工改动后继续提交。 */
  promptSha256: string;
  negativePrompt: string;
  referenceImages: JimengBrowserReference[];
  uploadPolicy?: {
    expectedUniqueCount: number;
    requireRemoteAudit: boolean;
    rejectDuplicates: boolean;
    /** 新任务统一通过一次原生文件选择器多选上传；旧值只用于读取历史任务。 */
    strategy: "file-picker-multiselect" | "clipboard-paste-prune-transient-duplicate";
    /** 仅包含本任务参考图、并按 01..N 排序的上传暂存目录。 */
    folderPath?: string;
    selectAllAtOnce?: boolean;
    preserveNumericOrder?: boolean;
    /** 即梦“+参考内容”自定义控件；末尾序号会随已上传附件数量变化。 */
    uploadControlSelector?: string;
    /** 上传桥把 showOpenFilePicker 降级为标准 input[type=file]，供浏览器安全上传接口接管。 */
    chooserMode?: "playwright-then-native-dialog" | "playwright-html-input-bridge";
    browserBridge?: {
      kind: "force-html-file-input";
      version: 1;
      required: true;
      markerSelector: string;
      extensionPath: string;
    };
    verifyAfterEachImage: boolean;
    maxTransientCopiesPerImage?: number;
  };
  uploadAudit?: JimengBrowserUploadAudit;
  options: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  /** 只在网页尚未接管时生效；数值保留为后续扩展多级优先级。 */
  priority: number;
  prioritizedAt?: string;
  submittedAt?: string;
  /** Persisted before the potentially paid click; never infer this from prompt equality. */
  submissionAttempt?: SubmissionAttempt;
  boundRecord?: BoundRecord;
  resultSource?: ResultSource;
  estimatedCredits?: number;
  confirmationPolicy: JimengConfirmationPolicy;
  confirmationDecision?: JimengConfirmationDecision;
  confirmationDecidedAt?: string;
  conversationRenamedAt?: string;
  resultCallback: JimengResultCallback;
  resultDetectedAt?: string;
  resultCollectionStartedAt?: string;
  remoteMediaUrl?: string;
  remoteUrl?: string;
  /** 即梦网页展示的生成进度，仅用于向用户反馈，不参与任务状态裁决。 */
  remoteProgressPercent?: number;
  remoteProgressAt?: string;
  resultPath?: string;
  archivedPath?: string;
  /** 人工已从多个网页结果中裁决，并用镜头现有优选视频完成原任务。 */
  manualResolution?: {
    assetId: string;
    resolvedAt: string;
    source: "selected-shot-video";
  };
  pausedFromState?: JimengBrowserTaskState;
  pausedAt?: string;
  cancelledAt?: string;
  cancelReason?: string;
  error?: string;
  automation: JimengAutomationProgress;
};

const TASK_DIR = join(ASSET_DIR, "jimeng-browser", "tasks");
const taskIndex = new FileTaskIndex<JimengBrowserTask>(TASK_DIR, getJimengBrowserTask);

function taskPath(id: string): string {
  if (!/^job_[A-Za-z0-9_-]+$/.test(id)) throw new Error("即梦网页任务 id 非法");
  return join(TASK_DIR, `${id}.json`);
}

function saveTask(task: JimengBrowserTask): JimengBrowserTask {
  mkdirSync(TASK_DIR, { recursive: true });
  writeFileSync(taskPath(task.id), JSON.stringify(task, null, 2), "utf8");
  taskIndex.invalidate(task.id);
  return task;
}

const CHECKPOINTS: JimengAutomationCheckpoint[] = [
  "task_created",
  "page_opened",
  "model_selected",
  "references_uploaded",
  "prompt_filled",
  "submitted",
  "conversation_renamed",
  "result_watch_installed",
  "result_detected",
  "result_collected",
];

function checkpointRank(value: JimengAutomationCheckpoint): number {
  return CHECKPOINTS.indexOf(value);
}

function defaultAutomation(task: Pick<JimengBrowserTask, "conversationTitle" | "createdAt">): JimengAutomationProgress {
  return {
    checkpoint: "task_created",
    checkpointAt: task.createdAt,
    uploadedReferenceCount: 0,
    stageAttempt: 0,
    maxStageAttempts: 3,
    referenceLayoutVersion: JIMENG_UPLOAD_REPAIR_VERSION,
    submissionContextVersion: JIMENG_SUBMISSION_REPAIR_VERSION,
    dedicatedSessionName: `🤖 ${task.conversationTitle}`.slice(0, 60),
  };
}

export function isJimengLeaseActive(task: JimengBrowserTask, at = Date.now()): boolean {
  return Boolean(task.automation.lease && Date.parse(task.automation.lease.expiresAt) > at);
}

/** 任务包已经落盘、但网页尚未开始操作，才属于可安全调整顺序的内部队列。 */
export function isJimengTaskQueuePending(task: JimengBrowserTask): boolean {
  return task.state === "awaiting_browser"
    && !task.submissionAttempt
    && task.automation.checkpoint === "task_created"
    && !task.automation.workPageFingerprint
    && !isJimengLeaseActive(task);
}

/** 已开始的任务保持原 FIFO；置顶只改变尚未接管任务之间的先后。 */
export function compareJimengAutomationQueue(a: JimengBrowserTask, b: JimengBrowserTask): number {
  const aPending = isJimengTaskQueuePending(a);
  const bPending = isJimengTaskQueuePending(b);
  if (aPending && bPending) {
    const priorityDelta = Number(b.priority > 0) - Number(a.priority > 0);
    if (priorityDelta !== 0) return priorityDelta;
    if (a.priority > 0 || b.priority > 0) {
      const pinnedDelta = Date.parse(b.prioritizedAt ?? b.createdAt) - Date.parse(a.prioritizedAt ?? a.createdAt);
      if (pinnedDelta !== 0) return pinnedDelta;
    }
  }
  return Date.parse(a.createdAt) - Date.parse(b.createdAt);
}

export type PrioritizeJimengTaskResult =
  | { ok: true; task: JimengBrowserTask }
  | { ok: false; reason: "not_found" | "already_started"; task?: JimengBrowserTask };

export function prioritizeJimengBrowserTask(id: string, pinned: boolean): PrioritizeJimengTaskResult {
  const current = getJimengBrowserTask(id);
  if (!current) return { ok: false, reason: "not_found" };
  if (!isJimengTaskQueuePending(current)) return { ok: false, reason: "already_started", task: current };
  const now = new Date().toISOString();
  return {
    ok: true,
    task: saveTask({
      ...current,
      priority: pinned ? 1 : 0,
      prioritizedAt: pinned ? now : undefined,
      updatedAt: now,
    }),
  };
}

export function cancelQueuedJimengBrowserTask(id: string, reason = "用户在网页接管前取消了排队任务。"): PrioritizeJimengTaskResult {
  const current = getJimengBrowserTask(id);
  if (!current) return { ok: false, reason: "not_found" };
  if (!isJimengTaskQueuePending(current)) return { ok: false, reason: "already_started", task: current };
  const now = new Date().toISOString();
  return {
    ok: true,
    task: saveTask({
      ...current,
      state: "cancelled",
      priority: 0,
      prioritizedAt: undefined,
      error: reason,
      cancelledAt: now,
      cancelReason: reason,
      updatedAt: now,
    }),
  };
}

export type JimengTaskControlResult =
  | { ok: true; task: JimengBrowserTask }
  | { ok: false; reason: "not_found" | "terminal" | "not_paused" | "cannot_pause" | "stale" | "locked"; task?: JimengBrowserTask };

const JIMENG_TERMINAL_STATES: JimengBrowserTaskState[] = ["completed", "failed", "cancelled"];
const JIMENG_PAUSABLE_STATES: JimengBrowserTaskState[] = [
  "awaiting_browser",
  "filling",
  "auto_confirming",
  "awaiting_confirmation",
  "blocked_setup",
  "blocked_interference",
];

export function pauseJimengBrowserTask(id: string): JimengTaskControlResult {
  const current = getJimengBrowserTask(id);
  if (!current) return { ok: false, reason: "not_found" };
  if (current.state === "paused") return { ok: true, task: current };
  if (JIMENG_TERMINAL_STATES.includes(current.state)) return { ok: false, reason: "terminal", task: current };
  if (!JIMENG_PAUSABLE_STATES.includes(current.state)) return { ok: false, reason: "cannot_pause", task: current };
  const now = new Date().toISOString();
  return {
    ok: true,
    task: saveTask({
      ...current,
      state: "paused",
      pausedFromState: current.state,
      pausedAt: now,
      error: "",
      automation: { ...current.automation, lease: undefined },
      updatedAt: now,
    }),
  };
}

export function resumeJimengBrowserTask(id: string, expectedUpdatedAt?: string, userConfirmedNoLibraryUploads = false): JimengTaskControlResult {
  const current = getJimengBrowserTask(id);
  if (!current) return { ok: false, reason: "not_found" };
  const preparation = canResumeJimengPreparation(current);
  if (current.state !== "paused" && !preparation) return { ok: false, reason: "not_paused", task: current };
  if (userConfirmedNoLibraryUploads && (!preparation || !/JIMENG_LIBRARY_MATCH_UNCERTAIN/u.test(current.error ?? ''))) return { ok: false, reason: 'not_paused', task: current };
  if (preparation && (!expectedUpdatedAt || current.updatedAt !== expectedUpdatedAt)) return { ok: false, reason: "stale", task: current };
  if (isJimengLeaseActive(current) || (get("SELECT name FROM sqlite_master WHERE type='table' AND name='jimeng_takeover_attempts'")
    && get("SELECT id FROM jimeng_takeover_attempts WHERE (task_id=? OR slot=?) AND status IN ('reserved','running')", current.id, current.workerSlot ?? '')))
    return { ok: false, reason: "locked", task: current };
  const resumeState = current.pausedFromState && !JIMENG_TERMINAL_STATES.includes(current.pausedFromState)
    ? current.pausedFromState
    : "awaiting_browser";
  const now = new Date().toISOString();
  return {
    ok: true,
    task: saveTask({
      ...current,
      // 原会话和持久接管归属仍绑定原工作位；续跑排队，不跨 Profile 迁移。
      state: preparation ? "awaiting_browser" : resumeState,
      pausedFromState: undefined,
      pausedAt: undefined,
      error: "",
      ...(preparation ? { automation: { ...current.automation, stageAttempt: 0, lease: undefined,
        preparationResumes: [...(current.automation.preparationResumes ?? []), { at: now, previousError: current.error ?? '', previousAttempts: current.automation.stageAttempt, ...(userConfirmedNoLibraryUploads ? { userConfirmedNoLibraryUploads: true } : {}) }] } } : {}),
      updatedAt: now,
    }),
  };
}

/** Caller must verify the original Job and business owner are still runnable.
 * No submission evidence is cleared and no existing attempt counter is reset. */
export function repairJimengUploadPreparation(id: string): boolean {
  return repairJimengPreparationVersion(id, 'upload');
}

export function repairJimengSubmissionPreparation(id: string): boolean {
  return repairJimengPreparationVersion(id, 'submission');
}

function repairJimengPreparationVersion(id: string, kind: 'upload' | 'submission'): boolean {
  const current = getJimengBrowserTask(id);
  const eligible = kind === 'upload' ? canRepairJimengUploadPreparation : canRepairJimengSubmissionPreparation;
  if (!isJimengAutoTakeoverEnabled() || !current || !eligible(current) || isJimengLeaseActive(current)) return false;
  if (jimengPreparationIssue(id, 'repair')) return false;
  if (get("SELECT name FROM sqlite_master WHERE type='table' AND name='jimeng_takeover_attempts'")
    && get("SELECT id FROM jimeng_takeover_attempts WHERE (task_id=? OR slot=?) AND status IN ('reserved','running')", id, current.workerSlot ?? '')) return false;
  const now = new Date().toISOString();
  const repair = { version: kind === 'upload' ? JIMENG_UPLOAD_REPAIR_VERSION : JIMENG_SUBMISSION_REPAIR_VERSION,
    at: now, previousError: current.error ?? '', previousAttempts: current.automation.stageAttempt };
  saveTask({ ...current, state: 'awaiting_browser', error: '', updatedAt: now,
    automation: { ...current.automation, ...(kind === 'upload' ? {uploadRepair:repair} : {submissionRepair:repair}) } });
  return true;
}

/** Retire only obsolete, still-unpaid input, never a paused user decision or
 * paid receipt. Old requests remain inspectable and do not hold the queue head. */
export function suspendObsoleteJimengPreparation(id: string): boolean {
  const task = getJimengBrowserTask(id);
  if (!task || task.submissionAttempt || task.submittedAt || task.boundRecord || isJimengLeaseActive(task)
    || ['paused','cancelled','completed','failed','awaiting_manual'].includes(task.state)) return false;
  const issue = jimengPreparationIssue(id, 'repair');
  // A current request may be waiting for its child checkpoint to adopt it or
  // for a quality decision. Those dependencies can become ready again; only
  // permanently replaced input is retired here.
  if (!issue || !/^JIMENG_(INPUT_SUPERSEDED|INPUT_CHANGED):/.test(issue)) return false;
  if (get("SELECT name FROM sqlite_master WHERE type='table' AND name='jimeng_takeover_attempts'")
    && get("SELECT id FROM jimeng_takeover_attempts WHERE task_id=? AND status IN ('reserved','running')", id)) return false;
  saveTask({ ...task, state: 'awaiting_manual', error: issue, updatedAt: new Date().toISOString() });
  return true;
}

export function cancelJimengBrowserTask(id: string, reason = "用户取消了网页自动化任务"): JimengTaskControlResult {
  const current = getJimengBrowserTask(id);
  if (!current) return { ok: false, reason: "not_found" };
  if (current.state === "cancelled") return { ok: true, task: current };
  if (current.state === "completed") return { ok: false, reason: "terminal", task: current };
  const now = new Date().toISOString();
  return {
    ok: true,
    task: saveTask({
      ...current,
      state: "cancelled",
      error: "",
      cancelReason: reason,
      cancelledAt: now,
      pausedFromState: undefined,
      pausedAt: undefined,
      automation: { ...current.automation, lease: undefined },
      updatedAt: now,
    }),
  };
}

export function verifyJimengLease(task: JimengBrowserTask, token: string): boolean {
  if (!isJimengLeaseActive(task) || !task.automation.lease?.token || !token) return false;
  const expected = Buffer.from(task.automation.lease.token);
  const received = Buffer.from(token);
  return expected.byteLength === received.byteLength && timingSafeEqual(expected, received);
}

export type JimengClaimResult =
  | { ok: true; task: JimengBrowserTask; leaseToken: string }
  | { ok: false; reason: "not_found" | "terminal" | "locked" | "manual_attention" | "paused" | "attempts_exhausted" | "not_next" | "wrong_worker"; task?: JimengBrowserTask };

/**
 * 调度器在启动浏览器进程前持久化工作位。函数是同步读写；Node 单进程事件循环内，
 * 两个调度回合无法同时把同一任务分给不同工作位。
 */
export function assignJimengWorkerSlot(id: string, workerSlot: JimengWorkerSlot): JimengBrowserTask | undefined {
  const current = getJimengBrowserTask(id);
  if (!current || JIMENG_TERMINAL_STATES.includes(current.state) || current.state === "awaiting_manual" || current.state === "paused") {
    return undefined;
  }
  // Expired HTTP leases do not prove the old browser controller is gone. Keep
  // the durable binding even while queued, recovering or temporarily disabled.
  if (current.workerSlot && current.workerSlot !== workerSlot) return undefined;
  if (current.workerSlot === workerSlot) return current;
  return saveTask({ ...current, workerSlot, updatedAt: new Date().toISOString() });
}

/** 一个即梦任务同一时刻只能由一个网页接管回合持有。 */
export function claimJimengBrowserTask(
  id: string,
  owner: string,
  leaseSeconds = 300,
  workerSlot?: JimengWorkerSlot,
): JimengClaimResult {
  const current = getJimengBrowserTask(id);
  if (!current) return { ok: false, reason: "not_found" };
  if (JIMENG_TERMINAL_STATES.includes(current.state)) {
    return { ok: false, reason: "terminal", task: current };
  }
  if (current.state === "paused") {
    return { ok: false, reason: "paused", task: current };
  }
  if (current.state === "awaiting_manual") {
    return { ok: false, reason: "manual_attention", task: current };
  }
  if (!current.submissionAttempt && !current.submittedAt && !current.boundRecord && jimengPreparationIssue(id))
    return { ok: false, reason: "manual_attention", task: current };
  if (current.workerSlot && workerSlot !== current.workerSlot) {
    return { ok: false, reason: "wrong_worker", task: current };
  }
  if (isJimengLeaseActive(current)) return { ok: false, reason: "locked", task: current };
  if (current.workerSlot && listJimengBrowserTasks().some(task => task.id !== current.id
    && task.workerSlot === current.workerSlot && isJimengLeaseActive(task))) {
    return { ok: false, reason: "locked", task: current };
  }
  if (isJimengTaskQueuePending(current)) {
    const next = listJimengBrowserTasks()
      .filter((task) => task.state !== "completed" && task.state !== "failed" && task.state !== "cancelled" && task.state !== "awaiting_manual" && task.state !== "paused")
      // 双工作位各自维护 FIFO。A 正在执行时，不能阻止 B 领取自己的队首任务。
      .filter((task) => current.workerSlot ? task.workerSlot === current.workerSlot : !task.workerSlot)
      // The scheduler may reuse an idle slot while its old task backs off.
      // The claim-time FIFO must apply the same rule or it rejects that head.
      .filter((task) => !isJimengTakeoverTaskCoolingDown(task.id))
      .filter((task) => task.submissionAttempt || task.submittedAt || task.boundRecord || !jimengPreparationIssue(task.id))
      .sort(compareJimengAutomationQueue)[0];
    if (next && next.id !== current.id) return { ok: false, reason: "not_next", task: current };
  }

  // 只有提交前的网页填写/确认属于“执行尝试”。视频提交后的周期性结果监听
  // 可能跨越很多个心跳，不能因为正常轮询而耗尽重试次数。
  // 同一阶段可能跨越多个心跳回合；普通 claim 不是失败重试，不能每分钟消耗一次额度。
  // 只有自动化明确报告 blocked_interference 后再次接管，才记为一次恢复尝试。
  const countsAsExecutionAttempt = current.state === "blocked_interference";
  const stageAttempt = current.automation.stageAttempt + (countsAsExecutionAttempt ? 1 : 0);
  if (countsAsExecutionAttempt && stageAttempt > current.automation.maxStageAttempts) {
    const failed = saveTask({
      ...current,
      state: "failed",
      error: `网页自动化在明确受阻后已自动恢复 ${current.automation.maxStageAttempts} 次，仍无法继续，已停止重试。`,
      automation: { ...current.automation, lease: undefined },
      updatedAt: new Date().toISOString(),
    });
    return { ok: false, reason: "attempts_exhausted", task: failed };
  }

  const now = new Date();
  const boundedLeaseSeconds = Math.min(600, Math.max(60, Math.floor(leaseSeconds)));
  const token = randomBytes(24).toString("base64url");
  const nowIso = now.toISOString();
  const task = saveTask({
    ...current,
    state: current.state === "awaiting_browser" || current.state === "blocked_setup" || current.state === "blocked_interference" ? "filling" : current.state,
    error: "",
    automation: {
      ...current.automation,
      stageAttempt,
      interferenceDetectedAt: undefined,
      lease: {
        owner,
        token,
        acquiredAt: nowIso,
        heartbeatAt: nowIso,
        expiresAt: new Date(now.getTime() + boundedLeaseSeconds * 1000).toISOString(),
      },
    },
    updatedAt: nowIso,
  });
  return { ok: true, task, leaseToken: token };
}

export function heartbeatJimengBrowserTask(id: string, token: string, leaseSeconds = 300): JimengBrowserTask | undefined {
  const current = getJimengBrowserTask(id);
  if (!current || !verifyJimengLease(current, token)) return undefined;
  const now = new Date();
  const boundedLeaseSeconds = Math.min(600, Math.max(60, Math.floor(leaseSeconds)));
  return saveTask({
    ...current,
    automation: {
      ...current.automation,
      lease: {
        ...current.automation.lease!,
        heartbeatAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + boundedLeaseSeconds * 1000).toISOString(),
      },
    },
    updatedAt: now.toISOString(),
  });
}

export function releaseJimengBrowserTask(id: string, token: string): JimengBrowserTask | undefined {
  const current = getJimengBrowserTask(id);
  if (!current || !verifyJimengLease(current, token)) return undefined;
  return saveTask({
    ...current,
    automation: { ...current.automation, lease: undefined },
    updatedAt: new Date().toISOString(),
  });
}

export type JimengResetResult =
  | { ok: true; task: JimengBrowserTask }
  | { ok: false; reason: "not_found" | "locked" | "not_resettable"; task?: JimengBrowserTask };

/**
 * 放弃一次尚未提交的网页填写尝试，重新建立干净工作页。
 *
 * 这不会新建或重复提交视频 Job，也不会触碰已经提交/已扣积分的任务；它只清除
 * 浏览器页签、附件审计和填写检查点，让接管程序可以在全新页面安全地上传一次。
 */
/**
 * 是否允许人工用「已上传并设为优选的分镜视频」为这条即梦任务结案。
 *
 * awaiting_manual 是原本的人工裁决态；failed 覆盖 900 秒超时等自动化放弃的情况——
 * 视频作业层本就允许 running/failed/queued 收尾，这里不放行会让已经出片的任务永远
 * 卡在失败态，只能重新生成再扣一次积分。
 */
export function canManuallyResolveJimengTask(state: JimengBrowserTaskState): boolean {
  return state === "awaiting_manual" || state === "failed";
}

export function resetJimengBrowserTask(id: string): JimengResetResult {
  const current = getJimengBrowserTask(id);
  if (!current) return { ok: false, reason: "not_found" };
  if (isJimengLeaseActive(current)) return { ok: false, reason: "locked", task: current };
  const submitted = Boolean(
    current.submissionAttempt || current.submittedAt
    || checkpointRank(current.automation.checkpoint) >= checkpointRank("submitted")
    || ["submitted", "awaiting_collection", "collecting_result", "completed"].includes(current.state),
  );
  if (submitted) return { ok: false, reason: "not_resettable", task: current };

  const now = new Date().toISOString();
  const task = saveTask({
    ...current,
    // 重置准备步骤不等于迁移会话；保留原工作位及其进程互斥。
    state: "awaiting_browser",
    error: "",
    submittedAt: undefined,
    estimatedCredits: undefined,
    confirmationDecision: undefined,
    confirmationDecidedAt: undefined,
    conversationRenamedAt: undefined,
    resultDetectedAt: undefined,
    resultCollectionStartedAt: undefined,
    remoteMediaUrl: undefined,
    remoteUrl: undefined,
    remoteProgressPercent: undefined,
    remoteProgressAt: undefined,
    resultPath: undefined,
    archivedPath: undefined,
    uploadAudit: undefined,
    resultCallback: { ...current.resultCallback, installedAt: undefined },
    automation: defaultAutomation({ conversationTitle: current.conversationTitle, createdAt: now }),
    updatedAt: now,
  });
  return { ok: true, task };
}

function taskUploadFolder(taskId: string): string {
  return join(TASK_DIR, `${taskId}-upload`);
}

function browserUploadPolicy(taskId: string, referenceCount: number): NonNullable<JimengBrowserTask["uploadPolicy"]> {
  return {
    expectedUniqueCount: referenceCount,
    requireRemoteAudit: referenceCount > 0,
    rejectDuplicates: true,
    strategy: "file-picker-multiselect",
    folderPath: taskUploadFolder(taskId),
    selectAllAtOnce: true,
    preserveNumericOrder: true,
    uploadControlSelector: JIMENG_UPLOAD_CONTROL_SELECTOR,
    chooserMode: "playwright-html-input-bridge",
    browserBridge: {
      kind: "force-html-file-input",
      version: 1,
      required: true,
      markerSelector: JIMENG_UPLOAD_BRIDGE_MARKER_SELECTOR,
      extensionPath: resolve("tools", "jimeng-upload-bridge"),
    },
    verifyAfterEachImage: true,
  };
}

function resetTaskUploadFolder(taskId: string): void {
  const outputDir = taskUploadFolder(taskId);
  mkdirSync(outputDir, { recursive: true });
  for (const entry of readdirSync(outputDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    unlinkSync(join(outputDir, entry.name));
  }
}

/**
 * 为原生文件选择器准备一个只包含本任务素材的目录。
 * 统一转为 JPEG 可绕开网页端对部分 PNG/WebP 解码不稳定的问题；文件名前缀保证多选后的顺序。
 */
async function prepareUploadReference(taskId: string, index: number, sourcePath: string, signal?: AbortSignal): Promise<string> {
  const outputDir = join(TASK_DIR, `${taskId}-upload`);
  const outputPath = join(outputDir, `${String(index).padStart(2, "0")}-reference.jpg`);
  const temporary = join(outputDir, `${String(index).padStart(2, "0")}-${randomBytes(8).toString("hex")}.jpg`);
  try {
    await mkdir(outputDir, { recursive: true });
    if (existsSync(outputPath) && statSync(outputPath).size > 0) return outputPath;
    await captureObservedProcess(
      FFMPEG_EXECUTABLE,
      [
        "-hide_banner", "-loglevel", "error", "-y", "-i", sourcePath,
        "-vf", "scale=1536:1536:force_original_aspect_ratio=decrease",
        "-frames:v", "1", "-q:v", "4", temporary,
      ],
      { timeoutMs: 60_000, signal },
    );
    if (!(await stat(temporary)).size) throw new Error("即梦参考图转码未产生有效文件");
    await rename(temporary, outputPath);
    return outputPath;
  } finally { await rm(temporary, { force: true }); }
}

/**
 * 即梦通道只向浏览器暴露内容唯一的物理参考图。
 * 先按文件内容哈希去重，读取失败时再回落到规范化路径。
 */
/**
 * 对任务上传副本做人脸局部井字预处理。只处理派生文件，不修改原始资产。
 * 没有检测到人脸的图片继续使用原上传副本。
 */
async function preprocessFaceGrid(taskId: string, references: JimengBrowserReference[]): Promise<JimengBrowserReference[]> {
  if (references.length === 0) return references;
  const outputDir = join(TASK_DIR, `${taskId}-facegrid`);
  await mkdir(outputDir, { recursive: true });
  const payloadPath = join(outputDir, "payload.json");
  await writeFile(payloadPath, JSON.stringify({
    outputDir,
    references: references.map((reference, index) => ({
      index,
      path: reference.uploadPath,
      itemType: reference.itemType || "",
    })),
  }, null, 2), "utf8");
  const result = await captureObservedProcess(
    PYTHON_EXECUTABLE,
    [resolve("scripts", "face-grid-preprocess.py"), payloadPath],
    { timeoutMs: 300_000 },
  );
  let parsed: { ok?: boolean; references?: { index?: number; processedPath?: string | null; faceCount?: number }[] };
  try {
    parsed = JSON.parse(result.stdout || "{}") as typeof parsed;
  } catch {
    throw new Error("人脸井字预处理没有返回有效 JSON");
  }
  if (parsed.ok !== true || !Array.isArray(parsed.references)) {
    throw new Error("人脸井字预处理返回结构无效");
  }
  const processed = new Map(parsed.references.map((item) => [Number(item.index), item]));
  return references.map((reference, index) => {
    const item = processed.get(index);
    if (!item?.processedPath || !existsSync(item.processedPath)) return reference;
    return { ...reference, uploadPath: item.processedPath };
  });
}

async function buildTaskReferences(
  taskId: string,
  references: NonNullable<WorkerRequest["referenceImages"]>,
  signal?: AbortSignal,
): Promise<JimengBrowserReference[]> {
  return withMediaWork("jimeng-references", taskId, JSON.stringify(references), async (progress) => {
  if (signal?.aborted) throw new ProcessWatchdogError("PROCESS_CANCELLED", "即梦任务准备已取消");
  // 文件选择器会在该目录内全选，因此每次重建任务包前先清空旧素材，避免夹带历史附件。
  resetTaskUploadFolder(taskId);
  const seen = new Set<string>();
  const unique: JimengBrowserReference[] = [];
  for (const ref of references) {
    if (!ref.path) continue;
    const sourcePath = resolve(ref.path);
    let sourceSha256: string | undefined;
    try {
      sourceSha256 = sha256Hex(await readFile(sourcePath));
    } catch {
      // 路径仍保留在任务包中，由浏览器接管时给出可读的素材错误。
    }
    const fingerprint = sourceSha256 ? `sha256:${sourceSha256}` : `path:${sourcePath.toLowerCase()}`;
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    const index = unique.length + 1;
    progress(`准备上传参考 ${index}/${references.length}`, (index - 1) / Math.max(1, references.length));
    unique.push({
      index,
      role: ref.role,
      path: sourcePath,
      title: ref.title || ref.uid || `参考图${index}`,
      uploadPath: await prepareUploadReference(taskId, index, sourcePath, signal),
      itemType: ref.itemType,
      sha256: sourceSha256,
    });
  }
  return unique;
  });
}

function existingUploadReference(taskId: string, index: number): string | undefined {
  const path = join(TASK_DIR, `${taskId}-upload`, `${String(index).padStart(2, "0")}-reference.jpg`);
  return existsSync(path) && statSync(path).size > 0 ? path : undefined;
}

/** Explicit claim preparation for legacy tasks. Reading a task never starts media work. */
export async function prepareJimengBrowserTaskReferences(id: string, leaseToken: string): Promise<JimengBrowserTask> {
  const current = getJimengBrowserTask(id);
  if (!current || !verifyJimengLease(current, leaseToken)) throw new Error("即梦参考准备没有有效工作位租约");
  // Submitted jobs are collection-only; do not touch their original upload directory.
  if (current.submissionAttempt || current.submittedAt || ["submitted", "awaiting_collection", "collecting_result"].includes(current.state)
    || current.referenceImages.every((ref) => ref.uploadPath && existsSync(ref.uploadPath))) return current;
  return withMediaWork("jimeng-legacy-references", id, leaseToken, async (progress) => {
    const references: JimengBrowserReference[] = [];
    for (const ref of current.referenceImages) {
      const live = getJimengBrowserTask(id);
      if (!live || !verifyJimengLease(live, leaseToken) || live.state === "paused" || JIMENG_TERMINAL_STATES.includes(live.state))
        throw new Error("JIMENG_INPUT_CHANGED：参考准备期间租约或任务状态已变化");
      progress(`准备历史参考 ${ref.index}/${current.referenceImages.length}`, references.length / Math.max(1, current.referenceImages.length));
      references.push({ ...ref, uploadPath: ref.uploadPath && existsSync(ref.uploadPath)
        ? ref.uploadPath : await prepareUploadReference(id, ref.index, ref.path) });
    }
    const latest = getJimengBrowserTask(id);
    if (!latest || !verifyJimengLease(latest, leaseToken) || latest.state === "paused" || JIMENG_TERMINAL_STATES.includes(latest.state)
      || latest.submissionAttempt || latest.submittedAt || JSON.stringify(latest.referenceImages.map(({ uploadPath, ...ref }) => ref)) !== JSON.stringify(current.referenceImages.map(({ uploadPath, ...ref }) => ref)))
      throw new Error("JIMENG_INPUT_CHANGED：参考准备期间任务已变化，不覆盖新任务");
    return saveTask({ ...latest, referenceImages: references, updatedAt: new Date().toISOString() });
  });
}

export function getJimengBrowserTask(id: string): JimengBrowserTask | undefined {
  try {
    const path = taskPath(id);
    if (!existsSync(path)) return undefined;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as JimengBrowserTask;
    // 旧任务在策略上线前没有该字段；读取时补齐，保证在途任务也立即遵守 300 积分规则。
    const fallbackCallback: JimengResultCallback = {
      url: `${localKernelApiBaseUrl()}/api/browser-automation/jimeng/tasks/${parsed.id}/result-callback`,
      token: "",
      pollIntervalMs: 5_000,
    };
    const browserModel = normalizeJimengBrowserModel(parsed.browserModel)
      ?? normalizeJimengBrowserModel(parsed.options?.browserModel)
      ?? JIMENG_BROWSER_MODELS[0];
    const referenceImages = (parsed.referenceImages ?? []).map((reference) => ({
      ...reference,
      // 历史任务已经生成的 clipboardPath 本身也是同目录 JPG，可直接由文件选择器选取。
      uploadPath: reference.uploadPath
        ?? reference.clipboardPath
        ?? existingUploadReference(parsed.id, reference.index),
    }));
    const automation = parsed.automation ?? defaultAutomation({
      conversationTitle: parsed.conversationTitle ?? parsed.id,
      createdAt: parsed.createdAt,
    });
    const storedMode = parsed.controller?.mode
      ?? (parsed.options?.jimengAutomationMode === "deepseek" ? "deepseek" : parsed.options?.jimengAutomationMode === "codex" ? "codex" : undefined);
    const controller = parsed.controller ?? (storedMode ? {
      mode: storedMode,
      kind: storedMode === "codex" ? "codex-agent" : "deepseek-compatible",
      label: storedMode === "codex" ? "Codex 智能接管" : "DeepSeek 兼容规则接管",
      frozenAt: parsed.createdAt,
    } satisfies JimengTakeoverController : undefined);
    // 旧版本把“任务在 FIFO 队列等待超过 15 分钟”误记成了页面干扰。
    // 这类任务尚未打开工作页、未上传、未提交，读取时直接恢复为正常排队，
    // 避免误导用户，也避免下一次 claim 白白消耗一次真正的恢复额度。
    const legacyUnclaimedQueueTimeout = parsed.state === "blocked_interference"
      && automation.checkpoint === "task_created"
      && !automation.workPageFingerprint
      && !automation.lease
      && automation.uploadedReferenceCount === 0
      && !parsed.submittedAt
      && /超过\s*15\s*分钟无人接管/.test(parsed.error ?? "");
    return {
      ...parsed,
      state: legacyUnclaimedQueueTimeout ? "awaiting_browser" : parsed.state,
      error: legacyUnclaimedQueueTimeout ? "" : parsed.error,
      referenceImages,
      browserModel,
      controller,
      promptSha256: parsed.promptSha256 || sha256Hex(Buffer.from(parsed.prompt ?? "", "utf8")),
      uploadPolicy: referenceImages.length > 0
        ? { ...(parsed.uploadPolicy ?? {}), ...browserUploadPolicy(parsed.id, referenceImages.length) }
        : undefined,
      conversationTitle: parsed.conversationTitle
        ?? (typeof parsed.options?.jimengConversationTitle === "string" ? parsed.options.jimengConversationTitle : parsed.id),
      confirmationPolicy: parsed.confirmationPolicy ?? {
        mode: "auto-below-limit",
        maxCreditsPerVideo: DEFAULT_JIMENG_AUTO_CONFIRM_MAX_CREDITS,
      },
      resultCallback: {
        ...(parsed.resultCallback ?? fallbackCallback),
        // 旧任务可能在开发端创建、生产端恢复，或来自硬编码 8787 的历史版本。
        // 令牌保持不变，只把回调 origin 纠正为当前正在运行的内核服务。
        url: fallbackCallback.url,
      },
      priority: Number(parsed.priority ?? 0) > 0 ? 1 : 0,
      prioritizedAt: parsed.prioritizedAt,
      automation: legacyUnclaimedQueueTimeout
        ? { ...automation, interferenceDetectedAt: undefined }
        : automation,
    };
  } catch {
    return undefined;
  }
}

/**
 * 为升级前创建、尚未记录接管器的在途任务补写一次性快照。
 * 一旦写入便不再随项目运行模式变化，避免同一任务执行途中更换“驾驶员”。
 */
export function freezeJimengTakeoverController(
  id: string,
  controller: JimengTakeoverController,
): JimengTakeoverController | undefined {
  const current = getJimengBrowserTask(id);
  if (!current) return undefined;
  if (current.controller) return current.controller;
  saveTask({
    ...current,
    controller,
    updatedAt: new Date().toISOString(),
  });
  return controller;
}

export function listJimengBrowserTasks(fresh = true, predicate?: (task: JimengBrowserTask) => boolean): JimengBrowserTask[] {
  // Default remains fresh for queue/lease/takeover callers. Only display feeds
  // opt into the index; they may never become execution inputs.
  return taskIndex.list(fresh, predicate);
}

export function updateJimengBrowserTask(
  id: string,
  patch: Partial<Pick<JimengBrowserTask, "state" | "conversationTitle" | "remoteUrl" | "remoteProgressPercent" | "remoteProgressAt" | "resultPath" | "error" | "submittedAt" | "estimatedCredits" | "confirmationDecision" | "confirmationDecidedAt" | "conversationRenamedAt" | "resultDetectedAt" | "resultCollectionStartedAt" | "remoteMediaUrl" | "uploadAudit" | "manualResolution">> & {
    resultWatchInstalledAt?: string;
    automationCheckpoint?: JimengAutomationCheckpoint;
    uploadedReferenceCount?: number;
    referenceLayoutVersion?: string;
    submissionContextVersion?: string;
    selectedModel?: string;
    modelAudit?: JimengModelAudit;
    generationSettingsAudit?: JimengGenerationSettingsAudit;
    promptHash?: string;
    workPageFingerprint?: string;
    conversationWitness?: JimengConversationWitness;
    conversationWorkspace?: JimengConversationWorkspace;
    conversationLocator?: JimengConversationLocator;
    interferenceDetectedAt?: string;
    submissionAttempt?: SubmissionAttempt;
    boundRecord?: BoundRecord;
    resultSource?: ResultSource;
  },
  options: { recoveryPageUrl?: string } = {},
): JimengBrowserTask | undefined {
  const current = getJimengBrowserTask(id);
  if (!current) return undefined;
  validateJimengGenerationPatch(current, patch, options);
  const definedPatch = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  ) as typeof patch;
  const resultCallback = definedPatch.resultWatchInstalledAt
    ? { ...current.resultCallback, installedAt: definedPatch.resultWatchInstalledAt }
    : current.resultCallback;
  const nextCheckpoint = definedPatch.automationCheckpoint
    && checkpointRank(definedPatch.automationCheckpoint) >= checkpointRank(current.automation.checkpoint)
    ? definedPatch.automationCheckpoint
    : current.automation.checkpoint;
  const checkpointChanged = nextCheckpoint !== current.automation.checkpoint;
  const automation: JimengAutomationProgress = {
    ...current.automation,
    dedicatedSessionName: definedPatch.conversationWorkspace?.name ?? current.automation.dedicatedSessionName,
    checkpoint: nextCheckpoint,
    checkpointAt: checkpointChanged ? new Date().toISOString() : current.automation.checkpointAt,
    uploadedReferenceCount: definedPatch.uploadedReferenceCount ?? current.automation.uploadedReferenceCount,
    referenceLayoutVersion: definedPatch.referenceLayoutVersion ?? current.automation.referenceLayoutVersion,
    submissionContextVersion: definedPatch.submissionContextVersion ?? current.automation.submissionContextVersion,
    selectedModel: definedPatch.selectedModel ?? current.automation.selectedModel,
    modelAudit: definedPatch.modelAudit ?? current.automation.modelAudit,
    generationSettingsAudit: definedPatch.generationSettingsAudit ?? current.automation.generationSettingsAudit,
    promptHash: definedPatch.promptHash ?? current.automation.promptHash,
    workPageFingerprint: definedPatch.workPageFingerprint ?? current.automation.workPageFingerprint,
    conversationWitness: definedPatch.conversationWitness ?? current.automation.conversationWitness,
    conversationWorkspace: definedPatch.conversationWorkspace ?? current.automation.conversationWorkspace,
    conversationLocator: definedPatch.conversationLocator ?? current.automation.conversationLocator,
    interferenceDetectedAt: definedPatch.interferenceDetectedAt ?? current.automation.interferenceDetectedAt,
  };
  delete definedPatch.resultWatchInstalledAt;
  delete definedPatch.automationCheckpoint;
  delete definedPatch.uploadedReferenceCount;
  delete definedPatch.referenceLayoutVersion;
  delete definedPatch.submissionContextVersion;
  delete definedPatch.selectedModel;
  delete definedPatch.modelAudit;
  delete definedPatch.generationSettingsAudit;
  delete definedPatch.promptHash;
  delete definedPatch.workPageFingerprint;
  delete definedPatch.conversationWitness;
  delete definedPatch.conversationWorkspace;
  delete definedPatch.conversationLocator;
  delete definedPatch.interferenceDetectedAt;
  return saveTask({ ...current, ...definedPatch, resultCallback, automation, updatedAt: new Date().toISOString() });
}

export function validateJimengGenerationPatch(current: JimengBrowserTask, patch: { submissionAttempt?: SubmissionAttempt; boundRecord?: BoundRecord; resultSource?: ResultSource; conversationWitness?: JimengConversationWitness; conversationWorkspace?: JimengConversationWorkspace; conversationLocator?: JimengConversationLocator }, options: { recoveryPageUrl?: string } = {}): void {
  for (const key of ['conversationWitness', 'conversationWorkspace', 'conversationLocator'] as const) {
    if (patch[key] !== undefined && (!patch[key] || typeof patch[key] !== 'object' || Array.isArray(patch[key])))
      throw new Error('JIMENG_CONVERSATION_WORKSPACE_INVALID: 不能清除已保存的对话身份');
  }
  const witness = patch.conversationWitness;
  if (witness && (witness.version !== 1 || witness.jobId !== current.id || !Array.isArray(witness.beforeNames)
    || witness.beforeNames.length > 10000 || witness.beforeNames.some(name => typeof name !== 'string' || name.length > 256)
    || typeof witness.desiredName !== 'string' || !witness.desiredName.endsWith(` · ${current.id}`)
    || witness.desiredName.length > 50 || !Number.isFinite(Date.parse(witness.createdAt))
    || typeof witness.reused !== 'boolean'
    || ((current.submissionAttempt || current.submittedAt) && JSON.stringify(witness) !== JSON.stringify(current.automation.conversationWitness))))
    throw new Error('JIMENG_CONVERSATION_WITNESS_INVALID: 不得替换已提交任务的对话来源');
  const workspace = patch.conversationWorkspace;
  const locator = patch.conversationLocator;
  if (locator) {
    const attempt = current.submissionAttempt;
    const original = current.automation.conversationLocator;
    const observedAt = Date.parse(locator.observedAt);
    let validUrl = locator.pageUrl === undefined;
    try { if (locator.pageUrl) { const url = new URL(locator.pageUrl); validUrl = url.origin === 'https://jimeng.jianying.com'
      && Boolean(url.searchParams.get('workspace')) && url.searchParams.get('workspace') !== '0'; } } catch { /* reject foreign/malformed URL */ }
    if (!attempt || locator.version !== 1 || locator.jobId !== current.id || locator.submissionNonce !== attempt.nonce
      || typeof locator.name !== 'string' || !locator.name.trim() || locator.name !== locator.name.trim() || locator.name.length > 256 || locator.name === '默认创作'
      || !Number.isFinite(observedAt) || observedAt < Date.parse(attempt.startedAt) || observedAt > Date.now() + 60000 || !validUrl
      || (original && (locator.name !== original.name || locator.observedAt !== original.observedAt
        || (original.pageUrl && locator.pageUrl !== original.pageUrl
          && options?.recoveryPageUrl !== locator.pageUrl))))
      throw new Error('JIMENG_CONVERSATION_LOCATOR_INVALID: 原提交会话定位回执不可替换或移至其他任务');
  }
  if (workspace) {
    let validUrl = false;
    try { const url = new URL(workspace.pageUrl); validUrl = url.origin === 'https://jimeng.jianying.com' && Boolean(url.searchParams.get('workspace')) && url.searchParams.get('workspace') !== '0'; } catch { /* reject malformed receipt */ }
    const bound = patch.boundRecord ?? current.boundRecord;
    const original = current.automation.conversationWorkspace;
    if (workspace.version !== 1 || workspace.jobId !== current.id || typeof workspace.name !== 'string'
      || !workspace.name.endsWith(` · ${current.id}`) || workspace.name.length > 50
      || !Number.isFinite(Date.parse(workspace.verifiedAt)) || !validUrl
      || (original && (original.name !== workspace.name || original.pageUrl !== workspace.pageUrl))
      || ((current.submissionAttempt || current.submittedAt) && (!bound || workspace.recordKey !== bound.recordKey
        || workspace.submissionNonce !== current.submissionAttempt?.nonce)))
      throw new Error('JIMENG_CONVERSATION_WORKSPACE_INVALID: 独立对话回执必须属于本任务原结果');
  }
  for (const key of ["submissionAttempt", "boundRecord", "resultSource"] as const) {
    if (Object.hasOwn(patch, key) && patch[key] !== undefined && (!patch[key] || typeof patch[key] !== "object" || Array.isArray(patch[key])))
      throw new Error("JIMENG_SUBMISSION_IDENTITY_INVALID: 不能清除或伪造已保存的提交/结果身份");
  }
  if (patch.submissionAttempt) {
    // Check again at durable intent, even if the browser already held a lease
    // when a new request / QA result arrived. Existing receipts stay immutable
    // and collectible; this cannot authorize a second paid click.
    if (!current.submissionAttempt && !hasJimengSubmission(current)) {
      const issue = jimengPreparationIssue(current.id);
      if (issue) throw new Error(issue);
    }
    assertSubmissionAttempt(current, patch.submissionAttempt);
  }
  const next = { ...current, submissionAttempt: patch.submissionAttempt ?? current.submissionAttempt };
  if (patch.boundRecord) {
    assertBoundRecord(next, patch.boundRecord);
    const reused = listJimengBrowserTasks(false, task => task.id !== current.id && task.boundRecord?.recordKey === patch.boundRecord!.recordKey);
    if (reused.length) throw new Error("JIMENG_RESULT_ALREADY_OWNED: 此网页结果已属于另一生成任务");
  }
  if (patch.resultSource) {
    const bound = patch.boundRecord ?? current.boundRecord;
    if (!bound || patch.resultSource.recordKey !== bound.recordKey || patch.resultSource.submissionNonce !== bound.submissionNonce
      || !/^[a-f0-9]{64}$/u.test(patch.resultSource.sha256))
      throw new Error("JIMENG_RESULT_IDENTITY_MISMATCH: 回收来源与本任务绑定结果不一致");
  }
}

export function verifyJimengResultCallbackToken(task: JimengBrowserTask, token: string): boolean {
  if (!task.resultCallback.token || !token) return false;
  const expected = Buffer.from(task.resultCallback.token);
  const received = Buffer.from(token);
  return expected.byteLength === received.byteLength && timingSafeEqual(expected, received);
}

function isAllowedJimengMediaUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return url.protocol === "https:" && /(^|\.)vlabvod\.com$/i.test(url.hostname);
  } catch {
    return false;
  }
}

function expectedResolutionShortEdge(value: unknown): number | undefined {
  const match = String(value ?? "").trim().toUpperCase().match(/^(\d{3,4})P$/);
  return match ? Number(match[1]) : undefined;
}

export function expectedJimengVideoPixels(options: Record<string, unknown>): number {
  const shortEdge = expectedResolutionShortEdge(options.resolution ?? "720P");
  if (!shortEdge) return 0;
  // 样片版只交付 480P：按所选画幅计算，不能沿用高清版 16:9 原片的像素门槛。
  if (shortEdge === 480) {
    const ratio = String(options.aspectRatio ?? "3:4").match(/^(\d+):(\d+)$/);
    const sides = ratio ? [Number(ratio[1]), Number(ratio[2])] : [3, 4];
    const longToShort = Math.max(...sides) / Math.max(1, Math.min(...sides));
    return shortEdge * shortEdge * longToShort;
  }
  return 1280 * 720 * (shortEdge / 720) ** 2;
}

export type JimengVideoValidation = {
  ok: boolean;
  width?: number;
  height?: number;
  durationMs?: number;
  error?: string;
};

/** 对实际落盘文件做最终质量闸门，防止播放器 360×480 预览流冒充 720P 原片。 */
export async function validateJimengVideoFile(
  filePath: string,
  options: Record<string, unknown>,
): Promise<JimengVideoValidation> {
  const probed = await probeVideo(filePath);
  if (!probed.width || !probed.height || !probed.durationMs) {
    return { ok: false, ...probed, error: "ffprobe 无法读取有效的视频尺寸或时长" };
  }
  const requiredShortEdge = expectedResolutionShortEdge(options.resolution ?? "720P");
  const actualShortEdge = Math.min(probed.width, probed.height);
  if (requiredShortEdge && actualShortEdge < requiredShortEdge) {
    return {
      ok: false,
      ...probed,
      error: `任务要求 ${requiredShortEdge}P，但取得的是 ${probed.width}×${probed.height} 播放器预览流；请点击结果卡“下载”获取原文件`,
    };
  }
  // 即梦“720P”原文件按总像素量交付；播放器预览流虽然短边可能同为 720，
  // 但像素量明显偏低（例如 3:4 的 720×960），不能作为交付原片。
  const requiredPixelCount = expectedJimengVideoPixels(options);
  const actualPixelCount = probed.width * probed.height;
  if (requiredPixelCount && actualPixelCount < requiredPixelCount * 0.9) {
    return {
      ok: false,
      ...probed,
      error: `任务要求 ${requiredShortEdge}P，但取得的是 ${probed.width}×${probed.height} 播放器预览流；请点击结果卡“下载”获取原文件`,
    };
  }
  const expectedDurationMs = Math.max(1, Number(options.durationSeconds ?? 10)) * 1000;
  if (Math.abs(probed.durationMs - expectedDurationMs) > 2_500) {
    return {
      ok: false,
      ...probed,
      error: `下载视频时长 ${Math.round(probed.durationMs / 100) / 10} 秒，与任务要求 ${Math.round(expectedDurationMs / 100) / 10} 秒不符`,
    };
  }
  return { ok: true, ...probed };
}

function resultDestination(id: string, dataDir = ASSET_DIR): string {
  const outputDir = join(dataDir, "jimeng-browser", "results", id);
  mkdirSync(outputDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(outputDir, `${id}-${stamp}-${randomBytes(6).toString("hex")}.mp4`);
}

async function finishJimengDownloadedResult(
  current: JimengBrowserTask,
  resultPath: string,
  remoteMediaUrl?: string,
): Promise<JimengBrowserTask> {
  if (current.submissionAttempt) {
    validateJimengGenerationPatch(current, { resultSource: current.resultSource });
    if (!current.resultSource || !current.boundRecord) throw new Error("JIMENG_RESULT_IDENTITY_REQUIRED: 本次回收缺少结果归属证据");
    const hash = sha256Hex(await readFile(resultPath));
    if (hash !== current.resultSource.sha256) throw new Error("JIMENG_RESULT_HASH_MISMATCH: 下载文件与回收证据不符");
    // A manually uploaded candidate removed from this exact shot is retained as
    // an archive for EDL/audit, but is no longer an active candidate. It must
    // not by itself reject the bound original task's download. All other assets
    // (including another shot, generated assets and still-attached uploads)
    // remain duplicate blockers; completed task receipts are checked below.
    const previous = get<{ id: string }>(`SELECT a.id FROM assets a WHERE a.kind='video' AND a.sha256=?
      AND NOT (a.shot_id IS NULL AND a.job_id IS NULL AND EXISTS (
        SELECT 1 FROM shot_video_upload_removals r JOIN jobs j ON j.id=? AND j.target_type='shot'
          AND j.target_id=r.shot_id AND j.capability='video' AND j.status='running' AND j.remote_task_id=j.id
        WHERE r.asset_id=a.id AND a.created_at>=j.created_at AND a.created_at>=?
          AND r.removed_at>=a.created_at
      )) LIMIT 1`, hash, current.jobId, current.submittedAt ?? '9999');
    const completed = listJimengBrowserTasks(false, task => task.id !== current.id && task.state === "completed" && task.resultSource?.sha256 === hash);
    if (previous || completed.length) throw new Error("JIMENG_STALE_RESULT: 本次文件与已有视频完全相同，拒绝把旧片登记为新生成；只重试原任务回收，不重新付费提交");
  }
  const validation = await withMediaWork("jimeng-result-validation", current.id, resultPath,
    async (progress) => { progress("核验落盘视频规格"); return validateJimengVideoFile(resultPath, current.options); });
  if (!validation.ok) {
    try { unlinkSync(resultPath); } catch { /* 失败文件不参与落档，清理失败不覆盖主错误 */ }
    throw new Error(validation.error ?? "即梦视频质量校验失败");
  }
  const latest = getJimengBrowserTask(current.id);
  if (!latest || latest.state !== "collecting_result" || latest.resultCollectionStartedAt !== current.resultCollectionStartedAt
    || JSON.stringify(latest.resultSource) !== JSON.stringify(current.resultSource))
    throw new Error("JIMENG_RESULT_SUPERSEDED：回收期间任务状态已变化，原文件已保留，不覆盖新状态");
  const completed = updateJimengBrowserTask(current.id, {
    state: "completed",
    resultPath,
    remoteMediaUrl,
    remoteProgressPercent: 100,
    remoteProgressAt: new Date().toISOString(),
    automationCheckpoint: "result_collected",
    error: "",
  });
  if (!completed) throw new Error("即梦任务完成状态写入失败");
  return completed;
}

/** 即梦页只回传媒体 URL；实际下载、校验与落盘全部由本机内核完成。 */
export async function collectJimengBrowserResult(id: string, remoteMediaUrl: string): Promise<JimengBrowserTask> {
  return withMediaWork("jimeng-result-collection", id, "existing-job-result", async (progress) => {
  const current = getJimengBrowserTask(id);
  if (!current) throw new Error("即梦网页任务不存在");
  if (current.state === "completed" && current.resultPath && existsSync(current.resultPath)) return current;
  if (current.state === "cancelled" || current.state === "paused") throw new Error("即梦任务已取消或暂停，不在回收中改变状态");
  if (!isAllowedJimengMediaUrl(remoteMediaUrl)) throw new Error("即梦结果地址不在允许的视频域名内");

  const now = new Date().toISOString();
  updateJimengBrowserTask(id, {
    state: "collecting_result",
    remoteMediaUrl,
    resultDetectedAt: current.resultDetectedAt ?? now,
    resultCollectionStartedAt: now,
    error: "",
  });
  try {
    progress("下载原任务已有视频");
    const response = await fetch(remoteMediaUrl, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`下载响应 ${response.status}`);
    const declaredBytes = Number(response.headers.get("content-length") ?? 0);
    if (declaredBytes > 250 * 1024 * 1024) throw new Error("视频文件超过 250MB 安全上限");
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength < 1_024) throw new Error("下载结果不是有效视频文件");
    if (bytes.byteLength > 250 * 1024 * 1024) throw new Error("视频文件超过 250MB 安全上限");
    const resultPath = resultDestination(id, current.dataDir);
    await writeFile(resultPath, bytes);
    return await finishJimengDownloadedResult({ ...current, resultCollectionStartedAt: now }, resultPath, remoteMediaUrl);
  } catch (error) {
    const latest = getJimengBrowserTask(id);
    if (latest?.state === "collecting_result" && latest.resultCollectionStartedAt === now) updateJimengBrowserTask(id, {
      state: "awaiting_collection",
      remoteMediaUrl,
      error: `结果已出现但自动回收失败：${error instanceof Error ? error.message : String(error)}`,
    });
    throw error;
  }
  });
}

/**
 * 浏览器点击即梦结果卡“下载”后，把下载管理器返回的本机原文件交给内核归档。
 * 源文件只读复制，不移动、不删除。
 */
export async function collectJimengBrowserResultFile(id: string, localPath: string): Promise<JimengBrowserTask> {
  return withMediaWork("jimeng-result-collection", id, "existing-job-result", async (progress) => {
  const current = getJimengBrowserTask(id);
  if (!current) throw new Error("即梦网页任务不存在");
  if (current.state === "completed" && current.resultPath && existsSync(current.resultPath)) return current;
  if (current.state === "cancelled" || current.state === "paused") throw new Error("即梦任务已取消或暂停，不在回收中改变状态");
  const sourcePath = resolve(String(localPath ?? "").trim());
  if (!sourcePath || !existsSync(sourcePath)) throw new Error("即梦下载文件不存在");
  const source = statSync(sourcePath);
  if (!source.isFile()) throw new Error("即梦下载结果不是文件");
  if (source.size < 1_024) throw new Error("即梦下载结果不是有效视频文件");
  if (source.size > 250 * 1024 * 1024) throw new Error("视频文件超过 250MB 安全上限");
  const ext = sourcePath.toLowerCase().split(".").pop();
  if (ext !== "mp4" && ext !== "mov" && ext !== "m4v") throw new Error("即梦下载结果不是支持的视频格式");

  const now = new Date().toISOString();
  updateJimengBrowserTask(id, {
    state: "collecting_result",
    resultDetectedAt: current.resultDetectedAt ?? now,
    resultCollectionStartedAt: now,
    error: "",
  });
  const resultPath = resultDestination(id, current.dataDir);
  try {
    progress("落档原任务已有视频");
    await copyFile(sourcePath, resultPath);
    return await finishJimengDownloadedResult({ ...current, resultCollectionStartedAt: now }, resultPath);
  } catch (error) {
    const latest = getJimengBrowserTask(id);
    if (latest?.state === "collecting_result" && latest.resultCollectionStartedAt === now) updateJimengBrowserTask(id, {
      state: "awaiting_collection",
      error: `原文件回收失败：${error instanceof Error ? error.message : String(error)}`,
    });
    throw error;
  }
  });
}

function positiveCreditLimit(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0
    ? Math.floor(parsed)
    : DEFAULT_JIMENG_AUTO_CONFIRM_MAX_CREDITS;
}

/** 积分确认由内核统一裁决，所有网页接管实现只执行这个结果。 */
export function evaluateJimengConfirmation(
  task: JimengBrowserTask,
  estimatedCredits: number,
): { decision: JimengConfirmationDecision; nextState: JimengBrowserTaskState; maxCreditsPerVideo: number } {
  const maxCreditsPerVideo = positiveCreditLimit(
    task.confirmationPolicy?.maxCreditsPerVideo ?? DEFAULT_JIMENG_AUTO_CONFIRM_MAX_CREDITS,
  );
  const decision: JimengConfirmationDecision = estimatedCredits <= maxCreditsPerVideo
    ? "auto_approved"
    : "manual_required";
  return {
    decision,
    nextState: decision === "auto_approved" ? "auto_confirming" : "awaiting_confirmation",
    maxCreditsPerVideo,
  };
}

export async function replaceJimengBrowserTaskReferences(
  id: string,
  references: NonNullable<WorkerRequest["referenceImages"]>,
): Promise<JimengBrowserTask | undefined> {
  const current = getJimengBrowserTask(id);
  if (!current) return undefined;
  if (current.submissionAttempt || current.submittedAt) throw new Error("JIMENG_ALREADY_SUBMITTED: 提交意图已保存，不允许替换原参考图");
  const referenceImages = await buildTaskReferences(id, references);
  const latest = getJimengBrowserTask(id);
  if (!latest || latest.updatedAt !== current.updatedAt) throw new Error("JIMENG_INPUT_CHANGED：参考准备期间任务已更新，不覆盖新配置");
  return saveTask({
    ...current,
    referenceImages,
    uploadPolicy: browserUploadPolicy(id, referenceImages.length),
    uploadAudit: undefined,
    updatedAt: new Date().toISOString(),
  });
}

async function probeVideo(filePath: string): Promise<{ durationMs?: number; width?: number; height?: number }> {
  try {
    const result = await captureObservedProcess(
      FFPROBE_EXECUTABLE,
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-show_entries", "format=duration", "-of", "json", filePath],
      { timeoutMs: 20_000 },
    );
    const parsed = JSON.parse(result.stdout || "{}") as { streams?: { width?: number; height?: number }[]; format?: { duration?: string } };
    const seconds = Number(parsed.format?.duration ?? 0);
    return {
      width: parsed.streams?.[0]?.width,
      height: parsed.streams?.[0]?.height,
      durationMs: seconds > 0 ? Math.round(seconds * 1000) : undefined,
    };
  } catch {
    return {};
  }
}

async function submit(ctx: AdapterContext, request: WorkerRequest): Promise<AdapterResult<{ taskId: string }>> {
  const now = new Date().toISOString();
  const automationMode: AutomationMode = request.options?.jimengAutomationMode === "deepseek" ? "deepseek" : "codex";
  if (!ctx.jobId) {
    return { ok: false, error: { code: "JIMENG_JOB_ID_MISSING", message: "即梦网页适配器缺少本机任务 id" } };
  }
  const existing = getJimengBrowserTask(ctx.jobId);
  if (existing) {
    if (existing.promptSha256 !== sha256Hex(Buffer.from(request.prompt, "utf8")))
      return { ok: false, error: { code: "JIMENG_INPUT_CHANGED", message: "同一任务已存在不可变输入，不能覆盖原提交；修改内容须创建新任务", retryable: false } };
    return { ok: true, output: { taskId: existing.id } }; // Lost adapter acknowledgement is not a fresh generation.
  }
  if (!isJimengAutoTakeoverEnabled()) {
    return {
      ok: false,
      error: {
        code: "JIMENG_AUTO_TAKEOVER_DISABLED",
        message: "即梦浏览器自动接管未启用；任务未上传、未提交。请启用生产接管 worker 后重试。",
        retryable: false,
      },
    };
  }
  const builtReferences = await buildTaskReferences(ctx.jobId, request.referenceImages ?? [], ctx.signal);
  if (ctx.signal.aborted) return { ok: false, error: { code: "JIMENG_PREPARATION_CANCELLED", message: "即梦任务准备已取消，未提交", retryable: false } };
  // 即梦网页通道始终使用原图/轻量上传副本，不做人脸井字遮盖。
  const referenceImages = builtReferences;
  const requestedConversationTitle = typeof request.options?.jimengConversationTitle === "string"
    ? request.options.jimengConversationTitle.trim()
    : "";
  const requestedModel = normalizeJimengBrowserModel(
    request.options?.browserModel ?? ctx.profile.config.model ?? JIMENG_BROWSER_MODELS[0],
  );
  if (!requestedModel) {
    return {
      ok: false,
      error: {
        code: "JIMENG_MODEL_UNSUPPORTED",
        message: `即梦网页任务仅支持：${JIMENG_BROWSER_MODELS.join(" / ")}`,
      },
    };
  }
  const task: JimengBrowserTask = {
    version: 2,
    id: ctx.jobId,
    jobId: ctx.jobId,
    dataDir: ctx.dataDir,
    state: "awaiting_browser",
    pageUrl: String(ctx.profile.config.pageUrl || "https://jimeng.jianying.com/ai-tool/generate"),
    browserModel: requestedModel,
    controller: {
      mode: automationMode,
      kind: automationMode === "codex" ? "codex-agent" : "deepseek-compatible",
      label: automationMode === "codex" ? "Codex 智能接管" : "DeepSeek 兼容规则接管",
      frozenAt: now,
    },
    conversationTitle: requestedConversationTitle || `视频任务 ${ctx.jobId}`,
    prompt: request.prompt,
    promptSha256: sha256Hex(Buffer.from(request.prompt, "utf8")),
    negativePrompt: request.negativePrompt ?? "",
    referenceImages,
    uploadPolicy: browserUploadPolicy(ctx.jobId, referenceImages.length),
    options: {
      ...(request.options ?? {}),
      browserModel: requestedModel,
      generationMode: "视频生成",
      resolution: jimengResolutionForModel(requestedModel),
    },
    confirmationPolicy: {
      mode: "auto-below-limit",
      maxCreditsPerVideo: positiveCreditLimit(ctx.profile.config.autoConfirmMaxCredits),
    },
    resultCallback: {
      url: `${localKernelApiBaseUrl()}/api/browser-automation/jimeng/tasks/${ctx.jobId}/result-callback`,
      token: randomBytes(24).toString("base64url"),
      pollIntervalMs: 5_000,
    },
    createdAt: now,
    updatedAt: now,
    priority: 0,
    prioritizedAt: undefined,
    automation: defaultAutomation({
      conversationTitle: requestedConversationTitle || `视频任务 ${ctx.jobId}`,
      createdAt: now,
    }),
  };
  if (getJimengBrowserTask(ctx.jobId)) return { ok: true, output: { taskId: ctx.jobId } };
  saveTask(task);
  ctx.log("即梦网页任务包已就绪，等待浏览器自动化接管", { taskId: task.id, references: task.referenceImages.length });
  return { ok: true, output: { taskId: task.id } };
}

async function poll(ctx: AdapterContext, taskId: string): Promise<AdapterResult<{ done: boolean; progress?: number; output?: SyncOutput }>> {
  let task = getJimengBrowserTask(taskId);
  if (!task) return { ok: false, error: { code: "JIMENG_TASK_MISSING", message: "即梦网页任务包不存在" } };
  if (task.state === "filling" && !isJimengLeaseActive(task)) {
    // awaiting_browser 只是持久化 FIFO 排队：排多久都不等于失败，更不等于页面被改动。
    // 只有已经被接管并进入 filling 的工作页长时间失去活动，才需要安全暂停。
    if (Date.now() - Date.parse(task.updatedAt) > 20 * 60_000) {
      const now = new Date().toISOString();
      task = updateJimengBrowserTask(task.id, {
        state: "blocked_interference",
        error: `网页自动化在“${task.automation.checkpoint}”阶段超过 20 分钟没有活动，已暂停并等待自动恢复。`,
        interferenceDetectedAt: now,
      }) ?? task;
    }
  }
  if (task.state === "submitted" && task.submittedAt) {
    const expectedSeconds = Math.max(1, Number(task.options.durationSeconds ?? 10));
    const collectionDueAt = Date.parse(task.submittedAt) + Math.max(3 * 60_000, expectedSeconds * 20_000);
    if (Date.now() > collectionDueAt) {
      task = updateJimengBrowserTask(task.id, {
        state: "awaiting_collection",
        error: task.resultCallback.installedAt
          ? "即梦生成监听已超时，等待浏览器接管程序重新检查并回收结果。"
          : "结果监听器未安装，等待浏览器接管程序检查即梦并回收结果。",
      }) ?? task;
    }
  }
  if (task.state === "failed") {
    return { ok: false, error: jimengPlatformFailure(task) ?? { code: "JIMENG_BROWSER_FAILED", message: task.error || "即梦网页自动化失败" } };
  }
  if (task.state !== "completed") {
    const progress = task.state === "collecting_result" ? 0.9
      : task.state === "awaiting_collection" ? 0.8
        : task.state === "submitted" ? (task.resultCallback.installedAt ? 0.65 : 0.55)
      : task.state === "auto_confirming" ? 0.4
      : task.state === "awaiting_confirmation" ? 0.35
        : task.state === "blocked_setup" || task.state === "blocked_interference" || task.state === "awaiting_manual" ? 0.15
        : task.state === "filling" ? 0.2 : 0.05;
    return { ok: true, output: { done: false, progress } };
  }
  const source = task.archivedPath && existsSync(task.archivedPath) ? task.archivedPath : task.resultPath;
  if (!source || !existsSync(source)) {
    return { ok: false, error: { code: "JIMENG_RESULT_MISSING", message: "即梦任务已标记完成，但下载的视频文件不存在" } };
  }
  let archivedPath = task.archivedPath;
  if (!archivedPath || !existsSync(archivedPath)) {
    archivedPath = assetPath(task.dataDir || ctx.dataDir || ASSET_DIR, "jimeng-browser", ".mp4");
    mkdirSync(dirname(archivedPath), { recursive: true });
    await copyFile(source, archivedPath);
    const latest = getJimengBrowserTask(taskId);
    if (!latest || latest.state !== "completed" || latest.resultPath !== task.resultPath)
      return { ok: false, error: { code: "JIMENG_RESULT_CHANGED", message: "归档期间任务已变化，未覆盖新状态", retryable: false } };
    saveTask({ ...latest, archivedPath, updatedAt: new Date().toISOString() });
  }
  const bytes = await readFile(archivedPath);
  const probed = await probeVideo(archivedPath);
  if (getJimengBrowserTask(taskId)?.state !== "completed")
    return { ok: false, error: { code: "JIMENG_RESULT_CHANGED", message: "读取产物期间任务已变化，未优选旧状态结果", retryable: false } };
  return {
    ok: true,
    output: {
      done: true,
      output: {
        kind: "file",
        path: archivedPath,
        mime: "video/mp4",
        bytes: bytes.byteLength,
        ...probed,
        raw: {
          jimengTaskId: task.id,
          remoteUrl: task.remoteUrl,
          browserModel: typeof task.options.browserModel === "string" ? task.options.browserModel : undefined,
        },
      },
    },
    meta: { sha256: sha256Hex(bytes), source: "jimeng-browser" },
  };
}

export const jimengBrowserAdapter: ProviderAdapter = {
  id: "jimeng-browser",
  label: "即梦网页自动化（本机浏览器）",
  capability: "video",
  execution: "async-poll",
  referenceDelivery: "multipart",
  validate() { return []; },
  submit,
  poll,
  async testConnection() {
    return { ok: true, output: { models: [...JIMENG_BROWSER_MODELS], note: "本通道复用本机浏览器登录态，不使用 API 密钥。" } };
  },
  modelSuggestions: [...JIMENG_BROWSER_MODELS],
  configFields: [
    { key: "pageUrl", label: "即梦创作页", placeholder: "https://jimeng.jianying.com/ai-tool/generate" },
    { key: "model", label: "网页模型", placeholder: "Seedance 2.0 mini" },
    {
      key: "autoConfirmMaxCredits",
      label: "单视频自动确认上限（积分）",
      kind: "number",
      placeholder: String(DEFAULT_JIMENG_AUTO_CONFIRM_MAX_CREDITS),
      help: "预计积分不超过此值时自动点击确认；超过后暂停等待人工确认。",
    },
  ],
};
