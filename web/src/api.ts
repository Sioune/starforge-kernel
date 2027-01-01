import type { RecapTemplate, RecapTemplateId } from "../../src/shared/recap-template.ts";
import type { CharacterLabelStyleId } from "../../src/shared/character-label-style.ts";
export type { CharacterLabelStyleId };
import { SharedReadPool } from "./shared-read-pool.ts";
import { ApiReadDependencies } from "./api-invalidation.ts";
import { notifyPipelineSave } from "./pipeline-save-events.ts";
import type { PropState } from "../../src/shots/prop-state-evidence.ts";
import type {CheckpointMessageInfo} from "../../src/pipeline/checkpoint-messages.ts";
import type {
  CausalityIssue, CausalityNode, CausalityScene, StoryCausalityPlan,
} from "../../src/narrative/story-causality.ts";
import type { PrevisAnimatic, PrevisCanvas, PrevisManualState } from "../../src/shared/previs-model.ts";
import type { AssemblyPrevisReview, AssemblyVersionDiff, AssemblyVersionEntry } from "../../src/assembly/previs-rework.ts";
import type { BlindAudienceExport, BlindAudiencePacket, BlindAudienceReview, BlindRetellingInput } from "../../src/review/blind-audience.ts";
let base = "";
let publicToken = "";
let sessionToken = "";

/** 由启动引导脚本注入：外部托管页面把 base 指向本机内核，并附带访问令牌。 */
export function configureApi(options: { base?: string; token?: string } = {}): void {
  base = String(options.base ?? "").replace(/\/+$/u, "");
  publicToken = String(options.token ?? "").trim();
}

export function currentApiBase(): string { return base; }

export function configureSession(token: string): void { sessionToken = String(token ?? "").trim(); }

/** 启动引导里的裸 fetch 也要带上传输令牌与会话，否则会被网关/鉴权拦掉。 */
export function requestAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { ...(publicToken ? { authorization: `Bearer ${publicToken}` } : {}),
    ...(sessionToken ? { "x-starforge-session": sessionToken } : {}), ...extra };
}

const reads = new SharedReadPool();
const dependencies = new ApiReadDependencies();
type CallOptions = { cacheMs?: number; signal?: AbortSignal; timeoutMs?: number };
let pageReadSignal: AbortSignal | undefined;
export function withPageReads<T>(signal: AbortSignal, load: () => T): T {
  const previous = pageReadSignal; pageReadSignal = signal;
  try { return load(); } finally { pageReadSignal = previous; }
}

/** A server content revision can advance without a write from this browser.
 * Evict its related read group before the page reloads, including old in-flight
 * receipts. Shared subscribers retain their own cancellation and reread fence. */
export function invalidateEpisodeContentReads(episodeId: string): void {
  reads.invalidate(dependencies.affected(`/api/episodes/${episodeId}`));
}

export class WriteResultUnknownError extends Error {
  readonly code = "WRITE_RESULT_UNKNOWN";
  constructor(cause: unknown) {
    super("请求未收到完整回执，结果尚未确认。请先刷新核对已保存状态，再决定是否重新操作；系统不会自动重放。", { cause });
    this.name = "WriteResultUnknownError";
  }
}

async function request<T>(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const multipart = typeof FormData !== "undefined" && body instanceof FormData;
  const res = await fetch(base + path, { method,
    headers: { "x-starforge-request-started-at": String(Date.now()), ...(publicToken ? { authorization: `Bearer ${publicToken}` } : {}), ...(sessionToken ? { "x-starforge-session": sessionToken } : {}), ...(body === undefined || multipart ? {} : { "content-type": "application/json" }) },
    body: multipart ? body : body === undefined ? undefined : JSON.stringify(body), signal });
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = JSON.parse(text); } catch { /* Missing write receipts are not success. */ }
  const payload = parsed as { ok?: boolean; error?: { code: string; message: string; detail?: unknown } } | null;
  if (!res.ok || payload?.ok === false) {
    const detail = payload?.error?.detail;
    const suffix = Array.isArray(detail) && detail.length > 0 ? `\n· ${detail.slice(0, 8).join("\n· ")}` : "";
    const error = new Error((payload?.error?.message ?? `请求失败 ${res.status}`) + suffix) as Error & { payload?: unknown; code?: string; definiteRejection?: boolean };
    error.payload = parsed; error.code = payload?.error?.code;
    // An opaque gateway/internal failure can follow a committed write. Only a
    // structured business refusal proves that retry cannot duplicate a write.
    error.definiteRejection = method === "GET" || (res.status < 500 && typeof payload?.error?.code === "string" && typeof payload.error.message === "string");
    throw error;
  }
  if (parsed === null) throw new Error("服务器未返回有效回执");
  dependencies.remember(parsed);
  return parsed as T;
}

async function call<T>(method: string, path: string, body?: unknown, options: CallOptions = {}): Promise<T> {
  if (method === "GET") {
    const subscriber = options.signal ?? pageReadSignal;
    return reads.read(path, signal => request<T>(method, path, body,
      AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 60_000)])),
      { signal: subscriber, cacheMs: options.cacheMs });
  }
  const affected = dependencies.affected(path);
  reads.invalidate(affected);
  // A media/model operation may legitimately outlive a normal save. Preserve
  // its existing lifecycle; only explicitly bounded saves add a new deadline.
  const timeout = options.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal && timeout ? AbortSignal.any([options.signal, timeout]) : options.signal ?? timeout;
  try {
    const result = await request<T>(method, path, body, signal);
    reads.invalidate(affected);
    notifyPipelineSave(method, path);
    return result;
  }
  catch (error) {
    if ((error as { definiteRejection?: boolean }).definiteRejection) throw error;
    throw new WriteResultUnknownError(error);
  } finally { reads.invalidate(affected); }
}

export type Drama = {
  id: string; title: string; description: string;
  /** 该剧统一的画面比例 */
  aspectRatio: string;
  /** 视频提交前是否启用人脸井字预处理 */
  faceGridEnabled: boolean;
  /** 该漫剧各工作流默认使用的引擎组合。 */
  enginePreferences: Record<string, string>;
  productionContract: ProductionContract;
  productionContractVersion: number;
  productionContractHash: string;
  templateSourceDramaId: string | null;
  createdAt: string; updatedAt: string;
};
export type ProductionContract = {
  schemaVersion: 1;
  genre: string; visualLanguage: string; palette: string; worldRules: string;
  characterRules: string; promptRules: string; forbiddenContent: string;
  pacing: { minShotSeconds: number; maxShotSeconds: number; targetEpisodeSeconds: number; defaultAssemblySpeed: number };
  dialogue: { dialogueFirst: boolean; narrationPolicy: string };
  delivery: { aspectRatio: string; resolution: "720P" | "1080P"; fps: number; subtitles: boolean };
  automation: { mode: "manual" | "safe-auto"; maxConcurrentJobs: number; autoSubtitles: boolean };
};
export type ProjectDashboard = {
  dramaId: string;
  episodes: { total: number; complete: number };
  shots: { total: number; keyframes: number; videos: number };
  assets: { total: number; approved: number; pending: number };
  jobs: { total: number; active: number; completed: number; failed: number };
  pipelines: { total: number; running: number; attention: number; completed: number };
  deliveries: { assemblies: number; rendered: number; subtitled: number };
  storage: { bytes: number; files: number };
};
export type DirectorMode = "advisory" | "strict";
export type SeriesBrief = {
  goal: string;
  opening: string;
  turningPoint: string;
  ending: string;
  hook: string;
  carryover: string;
  intentionalBreak: string;
};
export type SeriesCard = {
  episodeId: string;
  code: string;
  title: string;
  ord: number;
  brief: SeriesBrief;
  revision: number;
  stale: boolean;
  previousEpisodeId: string | null;
  previousCode: string;
  previousEnding: string;
  previousHook: string;
  handoff: "first" | "missing" | "stale" | "linked" | "intentional" | "unplanned";
  handoffMessage: string;
};
export type DirectorStage = "story" | "video" | "assembly";
export type DirectorIssue = {
  stage: DirectorStage;
  code: string;
  severity: "warning" | "error";
  message: string;
  action: string;
  shotCode?: string;
  timeMs?: number;
};
export type DirectorReadiness = {
  episodeId: string;
  dramaId: string;
  mode: DirectorMode;
  card: SeriesCard;
  planStatus: string;
  shotCount: number;
  targetMs: number;
  plannedMs: number;
  keyframeCount: number;
  blindStatus: string;
  assemblyId: string | null;
  issues: DirectorIssue[];
  blocked: boolean;
};
export type DirectorReadinessOverview = {
  dramaId: string;
  mode: DirectorMode;
  episodes: DirectorReadiness[];
};
export type DirectorGate = {
  blocked: boolean;
  message: string;
  issues: DirectorIssue[];
  mode: DirectorMode;
};
export type Episode = {
  id: string; dramaId: string; code: string; title: string; ord: number;
  synopsis: string; sourceScript: string; seasonNo: number | null;
  seasonLabel: string; sourceKey: string; durationMs: number;
  /** 已成功渲染总装成片，用于剧集完成态标记。 */
  assemblyComplete: boolean;
  createdAt: string; updatedAt: string;
};
export type EpisodeSummary = Omit<Episode, "synopsis" | "sourceScript">;
export type ShotNav = Pick<Shot, "id" | "episodeId" | "code" | "title" | "ord" | "hasPreferredKeyframe" | "hasPreferredVideo">;
export type EpisodePipeline = {
  id: string;
  runId: string;
  episodeId: string;
  status: "running" | "paused" | "attention" | "completed" | "cancelled" | "waiting-upload";
  stage: "resplit" | "mount-assets" | "prepare-assets" | "write-keyframe-prompts" | "generate-keyframes" | "keyframe-review" | "write-video-prompts" | "generate-videos"
    | "create-assembly" | "technical-trim" | "director-review" | "assembly-qc" | "assembly-package" | "render-master" | "generate-subtitles" | "render-subtitles" | "delivery-qc" | "await-upscale" | "completed";
  stageLabel: string;
  config: {
    textProfileId: string; imageProfileId: string; videoProfileId: string;
    jimengModel: "Seedance 2.0 mini" | "Seedance 2.5" | "Seedance 2.6 Flash" | "Seedance 2.5 (样片模式)";
    minSeconds: number; maxSeconds: number; targetSeconds: number;
    resplitPolicy?: "continue" | "rebuild";
    executionMode?: "end-to-end" | "keyframe-gated";
    runScope?: "production" | "assembly";
    finishTarget: "subtitled-final"; assemblyMode: "safe-auto"; autoSubtitles: true;
    videoIdentityQcEnabled?: boolean;
    autoReviewEnabled?: boolean;
    reviewProfileId?: string;
    includeRecap?: boolean; includePreview?: boolean; includeBgm?: boolean; includeCharacterLabels?: boolean;
  };
  progress: number;
  message: string;
  messageInfo?:CheckpointMessageInfo;
  error: { code: string; message: string } | null;
  activeJobId: string | null;
  shotCheckpoints?: Array<{
    id: string; shotId: string; shotCode: string; status: string; stage: string; stageLabel: string;
    updatedAt: string;
    activeJobId: string | null; message: string; messageInfo?:CheckpointMessageInfo;progress: number;
    error: { code: string; message: string } | null;
    dependencyWait: { shotId: string; reason: string } | null;
    identityDecisionPending?: boolean;
    recoveryIssues: Array<{ key: string; status: string; message: string; nextCheckAt?: string }>;
  }>;
  skippedTasks: Array<{
    targetId: string;
    label: string;
    stage: string;
    action: string;
    code: string;
    message: string;
    attempts: number;
    skippedAt: string;
  }>;
  keyframeBlocks: Array<{ shotId: string; shotCode: string; category: string; reason: string;
    inputSignature: string; blockedAt: string; candidateAssetId?: string }>;
  propContinuityBlocks: Array<{ shotId: string; shotCode: string; reason: string; propNames: string[] }>;
  directorReview: null | { assemblyId: string; runKey: string; edlHash: string;
    pending: Array<{ id: string; action: string; shotCode: string; instruction: string; reason: string }>;
    decisions: Record<string, { choice: "keep"; note: string; decidedAt: string }> };
  directorWarnings: Array<{ shotCode: string; action: string; instruction: string; reason: string;
    status: "applied-risk" | "regenerating" | "regenerated" | "failed" | "unresolved" | "manual";
    originalAssetId?: string; newAssetId?: string }>;
  partialCompletion: boolean;
  view?: "summary" | "detail";
  contentVersion?: string;
  countsBasis?: string;
  sceneContinuity?: {
    total: number; continuous: number; sameLocation: number; newScene: number;
    autoReview: number; manualReview: number;
    entries: Array<SceneRelation & { shotId: string; shotCode: string }>;
  };
  keyframeReadiness?: {
    review: number; watch: number;
    entries: Array<{ shotId: string; shotCode: string; level: "watch" | "review";
      issues: string[]; priorityUids: string[]; visualContract: string }>;
  };
  keyframePhaseComplete: boolean;
  finalComplete: boolean;
  resumeAudit: {
    scannedAt: string;
    mode: "fresh" | "continue";
    entryStage: EpisodePipeline["stage"];
    preserved: string[];
    missing: string[];
    counts: {
      shots: number; referencedShots: number; approvedAssets: number; referencedAssets: number;
      keyframePrompts: number; keyframes: number; videoPrompts: number; videos: number;
    };
  } | null;
  outputs: {
    deliveryMode?: "direct" | "upscale" | null;
    assemblyId: string | null; masterRenderId: string | null; subtitleTrackId: string | null;
    directorApplied: number; directorSkipped: number;
    deliveryQc: { checkedAt: string; masterReady: boolean; subtitleReady: boolean; subtitleStale: boolean } | null;
  };
  counts: {
    shots: number; assetsReady: number; assetsTotal: number;
    keyframePrompts: number; keyframes: number; keyframeCandidates: number; videoPrompts: number; videos: number;
  };
  createdAt: string; updatedAt: string; startedAt: string | null; finishedAt: string | null;
  resetHistory: { count: number; lastResetAt: string | null };
};
export type PipelineLaneId = "planning" | "assets" | "prompt" | "image" | "video" | "assembly";
export type PipelineExecutionLane = {
  id: PipelineLaneId;
  label: string;
  active: number;
  limit: number;
  waiting: number;
};
export type PipelineExecutionItem = {
  assemblyId?: string;
  keyframeGateWaiting?: boolean;
  shotId?: string;
  shotCode?: string;
  id: string;
  dramaId: string;
  dramaTitle: string;
  episodeId: string;
  episodeCode: string;
  episodeTitle: string;
  status: "running" | "paused" | "attention" | "waiting-upload";
  stage: EpisodePipeline["stage"];
  stageLabel: string;
  lane: PipelineLaneId;
  laneLabel: string;
  progress: number;
  message: string;
  messageInfo?:CheckpointMessageInfo;
  activeJobId: string | null;
  retryCount: number;
  skippedCount: number;
  error: { code: string; message: string } | null;
  updatedAt: string;
  checkpoints?: Array<{ id: string; shotId?: string; shotCode: string; status: "running" | "paused" | "attention";
    keyframeGateWaiting?: boolean;
    stage: EpisodePipeline["stage"]; stageLabel: string; lane: PipelineLaneId; laneLabel: string;
    progress: number; message: string;messageInfo?:CheckpointMessageInfo; activeJobId: string | null;
    error: { code: string; message: string } | null; updatedAt: string }>;
};
export type PipelineFeed = {
  lanes: PipelineExecutionLane[];
  pipelines: PipelineExecutionItem[];
};

export type ShotPanel = {
  position: string; role: string; description: string;
};
export type Shot = {
  id: string; episodeId: string; code: string; title: string; ord: number;
  durationMs: number; prompt: string; negativePrompt: string; specJson: string;
  keyframePrompt: string; keyframePanels: ShotPanel[]; videoPrompt: string; videoPromptModel: string;
  focusCharacters: string[];
  cognitionTasks: CharacterCognitionTask[];
  /** 剧集接口附加：该分镜是否已有优选视频，用于左侧导航状态点。 */
  hasPreferredVideo?: boolean;
  /** 剧集接口附加：该分镜是否已有优选关键帧总图。无优选视频时显示橙点。 */
  hasPreferredKeyframe?: boolean;
};
export type PropContinuityFinding = {
  id: string; shotId: string; shotCode: string; propName: string;
  kind: "fall-without-origin" | "ground-without-handoff";
  reason: string; sourceScriptMentioned: boolean; confirmedShotMentioned: boolean;
  previousShotId: string | null; previousShotCode: string | null;
  previousPreferredAssetId: string | null; currentPreferredAssetId: string | null;
  dependentShotIds: string[]; recommendation: "remove" | "establish-or-remove";
};
export type PropContinuityApproval = {
  approved: boolean; decisionId: string | null; note: string; decidedAt: string | null;
};
export type PropRemovalPlan = {
  fingerprint: string; propName: string;
  changes: Array<{ shotId: string; shotCode: string; field: string; before: string; after: string }>;
  invalidatedAssets: string[]; removedMounts: Array<{ shotId: string; shotCode: string; refId: string }>;
};
export type PropContinuityLedger = {
  propName: string; sourceScriptMentioned: boolean;
  entries: Array<{ shotId: string; shotCode: string; confirmedShotMentioned: boolean;
    keyframePromptMentioned: boolean; videoPromptMentioned: boolean; preferredAssetId: string | null;
    states: Array<{ propName: string; state: PropState;
      holder: string; panel: "first" | "transition-1" | "transition-2" | "last";
      note: string; checkedAt: string; active: boolean }> }>;
};
export type CharacterCognitionTask = {
  characterName: string;
  type: "introduce" | "reinforce" | "differentiate" | "relationship" | "payoff";
  priority: "primary" | "secondary";
  audienceTakeaway: string;
  recognitionCue: string;
  familiarityBefore: number;
  familiarityAfter: number;
};
export type CognitionQcIssue = {
  level: "error" | "warning" | "info";
  code: string;
  message: string;
  shotId?: string;
  characterName?: string;
};
export type EpisodeCognitionPlan = {
  version: string;
  episodeId: string;
  episodeCode: string;
  enabled: boolean;
  sourceHash: string;
  generatedAt: string;
  characters: Array<{
    characterName: string;
    roleTier: "main" | "supporting" | "one-off" | "group";
    familiarityBefore: number;
    familiarityAfter: number;
    appearanceCount: number;
    firstShotCode: string;
  }>;
  shots: Array<{
    shotId: string;
    shotCode: string;
    shotTitle: string;
    focusCharacters: string[];
    tasks: CharacterCognitionTask[];
  }>;
  qc: {
    mode: "advisory";
    status: "pass" | "warning" | "fail";
    checkedAt: string;
    issues: CognitionQcIssue[];
    summary: { profiles: number; characters: number; plannedShots: number; introductionTasks: number; reinforcementTasks: number };
  };
};
export type CharacterCognitionResponse = {
  enabled: boolean;
  plan: EpisodeCognitionPlan | null;
  profiles: Array<{
    characterName: string;
    roleTier: "main" | "supporting" | "one-off" | "group";
    identityHook: string;
    behaviorHook: string;
  }>;
  familiarity: Array<{
    characterName: string;
    familiarityBefore: number;
    familiarityAfter: number;
    levelBefore: string;
    levelAfter: string;
    exposureCount: number;
  }>;
};
export type Asset = {
  id: string; jobId: string | null; kind: string; mime: string; path: string;
  bytes: number; width: number | null; height: number | null; durationMs: number | null;
  selected: boolean; createdAt: string;
  manualEditId?: string | null;
  externalUpload?: boolean;
  identityQc?: VideoIdentityQc | null;
  keyframeQc?: KeyframeImageQc | null;
};
export type ManualVideoSegment = { assetId: string; startMs: number; endMs: number };
export type ManualVideoEdit = {
  id: string; shotId: string | null; status: "queued" | "running" | "succeeded" | "failed";
  segments: ManualVideoSegment[]; outputAssetId: string; progressText: string; errorText: string;
  createdAt: string; updatedAt: string; startedAt: string | null; finishedAt: string | null;
};
export type StructuredReviewReport = {
  reviewContractVersion?: string;
  findings?: import("../../src/workflow/review-rules.ts").ReviewFinding[];
};
export type KeyframeImageQc = {
  assetId: string;
  shotId: string;
  status: "pending" | "running" | "passed" | "warning" | "failed" | "error" | "stale";
  report: null | StructuredReviewReport & {
    version: string;
    overall: "pass" | "warning" | "fail";
    score: number;
    summary: string;
    hardIssues: string[];
    warnings: string[];
    feedback: string;
    checkedAt: string;
    referenceManifest: string;
    continuitySignature?: string;
    previousShot?: string | null;
  };
  error: { code: string; message: string;
    manualAutoQc?: { jobId: string; attempts: number; nextCheckAt?: string };
    rateLimit?: { nextCheckAt: string };
  } | null;
  references: Array<{ index: number; title: string; role: string; path: string }>;
  profileId: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  reviewSignature: string;
  manualReview: null | {
    id: string; assetId: string; shotId: string; decision: "approve" | "revoke";
    reason: string; actor: string; createdAt: string; signature: string; valid: boolean;
    reviewedQc: { status: string; report: KeyframeImageQc["report"]; error: KeyframeImageQc["error"] };
  };
};
export type VideoIdentityQc = {
  assetId: string;
  shotId: string;
  status: "pending" | "running" | "passed" | "failed" | "error";
  report: null | StructuredReviewReport & {
    version: string;
    overall: "pass" | "fail" | "inconclusive";
    summary: string;
    checkedAt: string;
    sampleTimesMs: number[];
    characters: Array<{
      name: string;
      status: "pass" | "fail" | "inconclusive";
      visibleSamples: string[];
      genderConsistent: boolean | null;
      identityConsistent: boolean | null;
      duplicateFree: boolean | null;
      evidence: string;
      issues: string[];
    }>;
  };
  error: { code: string; message: string } | null;
  profileId: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
};
export type Job = {
  attempt?: number;
  id: string; dramaId: string | null; dramaTitle: string | null; capability: string; profileLabel: string; adapter: string; status: "queued" | "running" | "succeeded" | "failed" | "cancelled"; progress: number | null;
  workerLane: "codex-keyframe-image" | "codex-asset-image" | "codex-asset-brief" | "codex-keyframe-prompt" | "codex-video-prompt" | "codex-prompt-writing" | "codex-episode-resplit" | "codex-asset-mount" | "codex-analysis" | "browser-automation" | "external";
  workerLaneLabel: string;
  targetType: string; targetId: string; targetLabel: string | null;
  reviewKind: "keyframe-prompt" | "video-prompt" | "asset-brief" | "episode-resplit" | "asset-mount" | null;
  retryOfJobId: string | null;
  output: { kind: string; text?: string; path?: string; assetId?: string; raw?: unknown } | null;
  error: { code: string; message: string; retryable?: boolean;
    recovery?: { code: "SOURCE_UNPROVEN"; automaticRetryAllowed: false; upstreamCode?: "HTTP_429"; storedCode?: "CODEX_IMAGE_RETRY_SOURCE_CHANGED" };
    rateLimit?: {
    receiptAttempt: number; attempts: number; maxAttempts: 3;
    nextCheckAt?: string | null; model: string;
  } } | null; costMicros: number;
  pinned: boolean; prioritizedAt: string | null;
  /** 即梦任务包已创建但网页尚未接管；此时数据库层可能已经显示 running。 */
  queuePending?: boolean; queueLabel?: string | null;
  browserAttention?: boolean; browserError?: string;
  createdAt: string; finishedAt: string | null;
};
export type JimengBrowserTask = {
  id: string;
  jobId: string;
  state: "awaiting_browser" | "filling" | "auto_confirming" | "awaiting_confirmation" | "submitted" | "awaiting_collection" | "collecting_result" | "blocked_setup" | "blocked_interference" | "awaiting_manual" | "paused" | "cancelled" | "completed" | "failed";
  pageUrl: string;
  browserModel: string;
  controller?: {
    mode: "codex" | "deepseek" | "gemini";
    kind: "codex-agent" | "deepseek-compatible";
    label: string;
    frozenAt: string;
  };
  workerSlot?: "A" | "B";
  conversationTitle: string;
  priority: number;
  prioritizedAt?: string;
  promptSha256: string;
  referenceImages: { index: number; role: string; title: string; sha256?: string }[];
  uploadPolicy?: {
    expectedUniqueCount: number;
    requireRemoteAudit: boolean;
    rejectDuplicates: boolean;
    strategy: "file-picker-multiselect" | "clipboard-paste-prune-transient-duplicate";
    verifyAfterEachImage: boolean;
    maxTransientCopiesPerImage: number;
  };
  uploadAudit?: { expectedCount: number; receivedCount: number; uniqueCount: number; duplicateCount: number; orderVerified?: boolean; verifiedAt: string };
  createdAt: string;
  updatedAt: string;
  submittedAt?: string;
  estimatedCredits?: number;
  confirmationPolicy?: { mode: "auto-below-limit"; maxCreditsPerVideo: number };
  confirmationDecision?: "auto_approved" | "manual_required";
  confirmationDecidedAt?: string;
  conversationRenamedAt?: string;
  resultCallback?: { url: string; pollIntervalMs: number; installedAt?: string };
  resultDetectedAt?: string;
  resultCollectionStartedAt?: string;
  remoteMediaUrl?: string;
  remoteUrl?: string;
  remoteProgressPercent?: number;
  remoteProgressAt?: string;
  manualResolution?: { assetId: string; resolvedAt: string; source: "selected-shot-video" };
  pausedFromState?: JimengBrowserTask["state"];
  pausedAt?: string;
  cancelledAt?: string;
  cancelReason?: string;
  error?: string;
  automation: {
    checkpoint: "task_created" | "page_opened" | "model_selected" | "references_uploaded" | "prompt_filled" | "submitted" | "conversation_renamed" | "result_watch_installed" | "result_detected" | "result_collected";
    checkpointAt: string;
    uploadedReferenceCount: number;
    stageAttempt: number;
    maxStageAttempts: number;
    dedicatedSessionName: string;
    selectedModel?: string;
    modelAudit?: {
      requestedModel: string;
      optionText: string;
      selectorText: string;
      verifiedAt: string;
    };
    generationSettingsAudit?: {
      requestedMode: "视频生成";
      modeText: string;
      requestedAspectRatio: string;
      aspectRatioText: string;
      requestedResolution: string;
      resolutionText: string;
      requestedDurationSeconds: number;
      durationText: string;
      verifiedAt: string;
    };
    workPageFingerprint?: string;
    interferenceDetectedAt?: string;
    lease?: { owner: string; acquiredAt: string; heartbeatAt: string; expiresAt: string };
  };
};
export type CostCurrencyAmount = {
  currency: string; committedMicros: number; succeededMicros: number; failedMicros: number; activeMicros: number;
};
export type CostMetrics = {
  jobs: number; succeededJobs: number; failedJobs: number; activeJobs: number; queuedJobs: number;
  pricedJobs: number; unpricedJobs: number; amounts: CostCurrencyAmount[];
};
export type CostGroup = CostMetrics & { key: string; label: string; capability?: string };
export type CostSummary = {
  generatedAt: string; overall: CostMetrics; byCapability: CostGroup[]; byProfile: CostGroup[];
};
export type ImportPreview = {
  summary: {
    episodes: number; shots: number; alreadyExists: string[]; repairableExisting: string[]; warnings: string[]; totalDurationMs: number;
  };
  episodes: {
    code: string; title: string; ord: number; shotCount: number;
    durationMs: number; seasonLabel: string; sourceStatus: "script" | "structured-shots" | "outline" | "missing";
    sourceLength: number; exists: boolean; willRepairSource: boolean;
  }[];
};
export type ImportResult = {
  episodesCreated: number;
  episodesRepaired: { code: string; fields: string[] }[];
  shotsCreated: number;
  skippedEpisodes: string[];
};

export type EpisodeManagementImpact = {
  episode: { id: string; dramaId: string; code: string; title: string };
  shots: number; assets: number; assemblies: number; renders: number; subtitles: number;
  distributionTasks: number; jobs: number; activeTasks: number;
  blockers: string[]; canReset: boolean; canDelete: boolean;
};

export type DramaManagementImpact = {
  drama: { id: string; title: string };
  episodes: number; shots: number; assets: number; assemblies: number; renders: number; subtitles: number;
  distributionTasks: number; jobs: number; activeTasks: number;
  blockers: string[]; canReset: boolean; canDelete: boolean;
};

export type AssetCategory =
  | "visual-system"
  | "character-main" | "character-supporting" | "character-one-off"
  | "location-core" | "location-recurring" | "location-one-off"
  | "prop-key" | "prop-recurring" | "prop-one-off";

export type AssetItem = {
  id: string; dramaId: string | null;
  kind: "visual-system" | "character" | "location" | "prop";
  category: AssetCategory;
  entityCode: string; entityName: string;
  itemType: "style-master" | "identity-face" | "stage-outfit" | "location-master" | "prop-master";
  variant: string; seq: number; uid: string; title: string;
  prompt: string; negativePrompt: string; aspectRatio: string; specJson: string;
  status: "draft" | "generating" | "generated" | "approved" | "archived";
  approvedAssetId: string | null;
  dependencies?: AssetDependency[];
  rejectionCount?: number;
};
export type AssetNavEntity = {
  kind: string; category: AssetCategory; entityCode: string; entityName: string;
  total: number; approved: number; itemIds: string[];
};
export type AssetNavOverview = { dramaId: string;
  branches: Array<{ kind: string; category: AssetCategory; total: number; approved: number; entityCount: number }>;
  active: Array<{ kind: string; category: AssetCategory; entityKey: string }>;
};
export type AssetNavPage = { dramaId: string; kind: string; category: string; query: string;
  entities: Array<{ entityKey: string; entityName: string; total: number; approved: number }>;
  page: number; pages: number; filteredTotal: number; entityCount: number;
};
export type AssetListItem = Omit<AssetItem,"prompt"|"negativePrompt"|"specJson">;
export type AssetDependency = {
  id: string; role: string; required: boolean; dependsOnId: string;
  upstream?: { uid: string; title: string; status: string; approvedAssetId: string | null };
};
export type AssetCandidate = {
  id: string; kind: string; path: string; bytes: number;
  width: number | null; height: number | null; selected: boolean; createdAt: string;
};
export type MountedEntity = {
  kind: string; category?: AssetCategory; name: string; itemType?: string;
  matchedItemId?: string; matchedUid?: string; matchedTitle?: string; matchedStatus?: string;
  needsCreate: boolean; visual?: string;
};
export type ShotMountPlan = {
  shotId: string; code: string; title: string;
  entities: MountedEntity[]; newRefCount: number;
};
export type EpisodeMountPlan = {
  episodeId: string; episodeCode: string; episodeTitle: string;
  inputSignature?: string;
  shots: ShotMountPlan[];
  newEntities: { kind: string; category: AssetCategory; name: string; visual: string; itemType: string; prompt: string; aspectRatio: string; consistency?: string; reason?: string }[];
  summary: { shots: number; totalEntities: number; matched: number; toCreate: number; newRefs: number; skippedExistingRefs: number };
  warnings: string[];
  profileLabel?: string;
};

export type PromptPanel = { label?: string; position?: string; role?: string; description: string };
export type WrittenPrompt = {
  target: "keyframe" | "video";
  prompt: string;
  panels?: PromptPanel[];
  keyframeCount?: number;
  profileLabel?: string;
  sourceSignature?: string;
  referenceManifest?: string;
};
export type CodexPromptTask = {
  status: "queued" | "running" | "retrying" | "assets_pending" | "succeeded" | "failed" | "cancelled" | "pending" | "stale";
  target?: "keyframe" | "video";
  job: Job;
  result?: WrittenPrompt;
  note?: string;
  error?: { code: string; message: string; detail?: string[] } | null;
  remediation?: RejectionRemediationCycle | null;
  audit?: RejectionRemediationCycle["audit"];
  auditRetryJobId?: string;
};

export type AssetDesignBrief = {
  visualIdentity: string; artDirection: string; materialsAndPalette: string;
  atmosphere: string; usageContext: string; consistencyRules: string[];
  prompt: string; negativePrompt: string; warnings: string[]; profileLabel?: string;
};
export type AssetBriefTask = {
  status: "queued" | "running" | "retrying" | "succeeded" | "failed" | "cancelled" | "pending";
  job: Job; result?: AssetDesignBrief; note?: string; autoApproved?: boolean;
  error?: { code: string; message: string; detail?: string[] } | null;
};

export type ShotAssetRef = {
  id: string; shotId: string; itemId: string; role: string; createdAt: string;
  item?: { uid: string; title: string; kind: string; category: AssetCategory; entityName: string; itemType: string; status: string };
  ready: boolean;
  resolvedAssetId: string | null;
  resolvedPath: string | null;
  blockedReason?: string;
};

export type AssetEvent = {
  id: string; itemId: string;
  action: "approved" | "unapproved" | "rejected" | "candidate_deleted" | "rejection_cancelled" | "rejection_restored";
  assetId: string | null; previousAssetId: string | null;
  reason: string; actor: string; createdAt: string;
};

export type Rejection = {
  id: string; reason: string; resolved: boolean; assetId: string | null;
  mediaKind: string | null; createdAt: string;
};

export type RejectionAuditCheck = {
  rejectionId: string;
  covered: boolean;
  evidence: string;
  missingInstruction: string;
};

export type RejectionRemediationCycle = {
  id: string;
  shotId: string;
  triggerAssetId: string | null;
  triggerMediaKind: "image" | "video" | "other";
  target: "keyframe";
  status: "queued" | "running" | "audit_retry" | "assets_pending" | "ready" | "applied" | "audit_failed" | "failed";
  rejectionIds: string[];
  rejectionSnapshot: { id: string; reason: string; mediaKind: "image" | "video" | "other" }[];
  jobId: string | null;
  profileId: string;
  audit: {
    covered?: boolean;
    summary?: string;
    checks?: RejectionAuditCheck[];
    missing?: RejectionAuditCheck[];
    promptSha256?: string;
    checkedAt?: string;
    assetCooperation?: {
      requested: number;
      createdItems: number;
      createdUids: string[];
      addedRefs: number;
      mounted: { itemId: string; uid: string; title: string; created: boolean }[];
      skipped: { name: string; reason: string }[];
      complete: boolean;
    };
    assetRecovery?: { itemId?: string; phase?: "brief" | "image"; jobId?: string; wave: number };
  };
  createdAt: string;
  updatedAt: string;
};

export type RejectionRemediationResult =
  | { cycle: RejectionRemediationCycle | null; job: Job; target?: "keyframe" | "video" }
  | { cycle: RejectionRemediationCycle | null; error: { code: string; message: string } };

export type ReplaceBlocked = {
  shots: { code: string; title: string; assets: number }[];
  totalAssets: number;
};

export type ResplitBeat = { startSec: number; endSec: number; action: string };
export type ResplitDialogue = { speaker: string; line: string; startSec: number; endSec: number };
export type ResplitNarration = {
  line: string; startSec: number; endSec: number;
  purpose: "context" | "causality" | "stakes" | "transition" | "hook";
};
export type ResplitShot = {
  title: string; durationSec: number; logline: string; firstFrame: string;
  beats: ResplitBeat[]; performance: string; camera: string;
  dialogue: ResplitDialogue[]; lastFrame: string;
  narration: ResplitNarration[];
  focusCharacters: string[];
  cognitionTasks: CharacterCognitionTask[];
  imagePrompt?: string; videoPrompt?: string; prompt?: string;
};
export type ResplitPlan = {
  shots: ResplitShot[]; totalSeconds: number; warnings: string[]; profileLabel?: string; variantLabel?: string;
  storyPlan?: StoryCausalityPlan;
  narrativeAudit?: {
    dialogueSeconds: number; narrationSeconds: number; speechSeconds: number;
    speechCoveragePercent: number; dialogueCoveragePercent: number; narrationCoveragePercent: number;
    narrationSharePercent: number; narrationCount: number; silentShotCount: number;
  };
};
export type {
  CausalityIssue, CausalityNode, CausalityScene, StoryCausalityPlan,
  PrevisAnimatic, PrevisCanvas, PrevisManualState,
  AssemblyPrevisReview, AssemblyVersionDiff, AssemblyVersionEntry,
  BlindAudienceExport, BlindAudiencePacket, BlindAudienceReview, BlindRetellingInput,
};
export type EpisodeCausalityState = {
  plan: StoryCausalityPlan;
  status: "missing" | "pending" | "confirmed" | "stale";
  stale: boolean;
  staleReasons: string[];
  derived: boolean;
  sourceHash: string;
  shotsHash: string;
  issues: CausalityIssue[];
  sourceScriptAvailable: boolean;
  shotCount: number;
  revision: number;
  updatedAt: string | null;
};
export type CodexResplitTask = {
  status: "queued" | "running" | "retrying" | "succeeded" | "failed" | "cancelled" | "pending";
  job: Job;
  plan?: ResplitPlan;
  options?: { minSeconds: number; maxSeconds: number; targetSeconds: number; narrativeEnhancement?: boolean };
  note?: string;
  error?: { code: string; message: string; detail?: string[] } | null;
};
export type CodexMountTask = {
  status: "queued" | "running" | "retrying" | "succeeded" | "failed" | "cancelled" | "pending";
  job: Job;
  plan?: EpisodeMountPlan;
  note?: string;
  error?: { code: string; message: string; detail?: string[] } | null;
};

export type ShotReference = {
  id: string; shotId: string; role: string; label: string;
  assetId: string | null; path: string | null; mime: string;
  publicUrl: string; createdAt: string;
};
export type SceneRelation = {
  mode: "continuous" | "same-location" | "new-scene" | "review";
  source: "inferred" | "manual";
  previousShotId: string | null;
  previousShotCode: string | null;
  evidence: string[];
  previousAssetId: string | null;
  ready: boolean;
  reason: string;
};
export type FirstFramePlan = {
  mode: "auto" | "reference-only" | "copy-last";
  action: "copy" | "reference" | "blocked";
  previousShotId: string | null; previousShotCode: string | null;
  sourceAssetId: string | null; signature: string; reason: string;
};
export type AssemblyTransition = { type: "hard-cut" | "fade"; durationMs: number };
export type AssemblyClip = {
  id: string; shotId: string; assetId: string; sourceInMs: number; sourceOutMs: number;
  transitionIn: AssemblyTransition; audioEnabled: boolean; speed: number;
  shotCode?: string; shotTitle?: string; assetPath?: string | null; assetExists?: boolean;
  sourceDurationMs?: number | null; width?: number | null; height?: number | null; effectiveDurationMs?: number;
};
export type AssemblyQcIssue = {
  level: "error" | "warning"; code: string; message: string; shotId?: string; clipId?: string;
};
export type AssemblyQcReport = {
  ok: boolean; generatedAt: string; totalDurationMs: number; clipCount: number;
  missingShots: { id: string; code: string; title: string }[];
  excludedShots?: { id: string; code: string; title: string }[];
  issues: AssemblyQcIssue[];
};
export type AssemblyRender = {
  id: string; assemblyId: string; status: string; progress: number | null; outputPath: string | null;
  fileName: string | null;
  width: number | null; height: number | null; durationMs: number | null;
  error: { code: string; message: string } | null;
  pinned: boolean; prioritizedAt: string | null;
  createdAt: string; startedAt: string | null; finishedAt: string | null;
};
export type AssemblyAdvice = {
  clipId?: string; shotId?: string; shotCode?: string;
  action: "trim" | "remove-range" | "transition" | "reorder" | "speed" | "regenerate" | "manual";
  instruction: string; reason: string; parameters?: Record<string, unknown>;
};
export type AssemblyAdvisorAnswer = {
  reply: string; severity: "info" | "warning" | "critical"; suggestions: AssemblyAdvice[];
  reviewCoverage?: {
    continuity: AssemblyReviewCheck;
    paceAndRepetition: AssemblyReviewCheck;
  };
  application?: { runKey: string; appliedCount: number; skippedCount: number; completedAt: string };
};
export type AssemblySpeechConflict = {
  kind: "dialogue" | "narration"; speaker: string; text: string;
  startSourceMs: number; endSourceMs: number;
};
export type AssemblyReviewCheck = {
  checked: boolean; status: "passed" | "issues" | "not-checked"; summary: string;
  checkedClipCount: number; checkedBoundaryCount: number; affectedShotCodes: string[];
};
export type SafeDirectorRunSummary = {
  runKey: string; reply: string; severity: "info" | "warning" | "critical";
  reviewCoverage?: AssemblyAdvisorAnswer["reviewCoverage"];
  applied: { action: AssemblyAdvice["action"]; shotCode: string; instruction: string }[];
  skipped: { action: AssemblyAdvice["action"]; shotCode: string; instruction: string; reason: string }[];
};
export type AssemblyAiMessage = {
  id: string; assemblyId: string; role: "user" | "assistant"; content: string;
  payload: AssemblyAdvisorAnswer | null; createdAt: string;
};

export type AssemblyRenderFeedItem = AssemblyRender & {
  dramaId: string; assemblyTitle: string; dramaTitle: string; episodeCode: string; episodeTitle: string;
};
export type DistributionPlatform = "kuaishou" | "xiaohongshu" | "douyin" | "bilibili";
export type DistributionTaskStatus = "draft" | "awaiting_manual_publish" | "queued_prepare" | "preparing" | "awaiting_confirmation" | "queued_publish" | "publishing" | "queued_reconcile" | "reconciling" | "platform_reviewing" | "platform_scheduled" | "published" | "rejected" | "needs_revision" | "failed" | "cancelled";
export type DistributionInteraction = { allowDuet: boolean; allowDownload: boolean; showInLocal: boolean };
export type DistributionPlatformOptions = {
  configurationVersion?: number;
  collectionPolicy?: "required" | "omit";
  partitionPrimary?: string; partitionSecondary?: string; syncDynamic?: boolean;
  commentsEnabled?: boolean; danmakuEnabled?: boolean; allowRepost?: boolean;
  coverIndependent?: boolean; aiDisclosure?: string; originality?: string;
  creationStatement?: string; activityName?: string; participatingTopic?: string; synopsis?: string; fanDynamicText?: string;
  commercialPromotion?: boolean; addWatermark?: boolean; cardEnabled?: boolean; chaptersEnabled?: boolean;
  externalSubtitles?: boolean; dolbyAudio?: boolean; hiResAudio?: boolean; panorama?: boolean; hideFromProfile?: boolean;
};
export type DistributionChannel = {
  id: string; dramaId: string; platform: DistributionPlatform; accountLabel: string; enabled: boolean;
  config: Record<string, unknown>; createdAt: string; updatedAt: string;
};
export type DistributionPoster = {
  path: string; fileName: string; exists: boolean; width: number | null; height: number | null;
  ratio: string | null; requiredRatio: "3:4" | "4:3" | "16:9"; valid: boolean;
};
export type DistributionCandidate = {
  renderId: string; subtitleTrackId: string; mediaKind: "subtitle-burned"; assemblyId: string; fileName: string; fileExists: boolean;
  width: number | null; height: number | null; durationMs: number | null; finishedAt: string;
  dramaTitle: string; episodeCode: string; episodeTitle: string; taskId: string | null; taskStatus: string | null;
  cover: DistributionPoster | null; coverLandscape: DistributionPoster | null;
};
export type DistributionTask = {
  id: string; dramaId: string; platform: DistributionPlatform; renderId: string; status: DistributionTaskStatus;
  subtitleTrackId: string | null; mediaKind: "subtitle-burned" | "master";
  title: string; description: string; hashtags: string[]; coverPath: string | null; cover: DistributionPoster | null;
  coverLandscapePath: string | null; coverLandscape: DistributionPoster | null; platformOptions: DistributionPlatformOptions;
  publishMode: "immediate" | "scheduled"; scheduledAt: string | null; visibility: "public" | "friends" | "private";
  authorDeclaration: string; collectionName: string; interaction: DistributionInteraction;
  browser: Record<string, unknown>; platformPostId: string | null; platformPostUrl: string | null;
  error: { code: string; message: string } | null;
  media: { fileName: string; exists: boolean; outputPath: string | null; durationMs: number | null };
  dramaTitle: string; episodeCode: string; episodeTitle: string; assemblyId: string;
  createdAt: string; updatedAt: string; preparedAt: string | null; publishedAt: string | null;
  pinned: boolean; prioritizedAt: string | null;
};
export type DistributionTaskSummary = Pick<DistributionTask, "id" | "dramaId" | "platform" | "status" | "dramaTitle" | "episodeCode" | "episodeTitle"
  | "createdAt" | "updatedAt" | "publishedAt" | "error" | "pinned" | "prioritizedAt"> & { coverBound: boolean; coverLandscapeBound: boolean };
export type CharacterLabelAnchor =
  | "top-left" | "top-center" | "top-right"
  | "middle-left" | "middle-center" | "middle-right"
  | "bottom-left" | "bottom-center" | "bottom-right";
export type CharacterLabel = {
  id: string; dramaId: string; characterName: string; subtitle: string;
  enabled: boolean; styleId: CharacterLabelStyleId; anchor: CharacterLabelAnchor;
  holdMs: number; fadeMs: number; sortOrder: number; createdAt: string; updatedAt: string;
};
export type RecapKind = "recap" | "preview";
export type AssemblyBgmInfo = {
  mode: "default" | "custom"; defaultDirectory: string; defaultFileName: string | null; expectedDefaultName: string;
  customFileName: string | null; customAvailable: boolean; activeFileName: string | null; available: boolean;
};
export type RecapSegment = {
  id: string; dramaId: string; episodeId: string; kind: RecapKind;
  sourceEpisodeId: string | null; sourceEpisodeCode: string; sourceEpisodeTitle: string;
  status: "draft" | "queued" | "running" | "succeeded" | "failed" | "paused" | "cancelled";
  progress: number | null;
  config: { beatMs: number; coverMs: number; fadeMs: number };
  template: RecapTemplate;
  cover: { fileName: string; source: "poster" | "keyframe" } | null;
  frameCount: number; fileName: string | null; exists: boolean; durationMs: number;
  stale: boolean; sourceIssue: string | null;
  error: { code: string; message: string } | null;
  createdAt: string; updatedAt: string;
};
export type AssemblySubtitleCue = {
  id: string; kind: "dialogue" | "narration" | "character"; speaker: string; text: string;
  startMs: number; endMs: number; shotId: string; shotCode: string;
  anchor?: CharacterLabelAnchor; styleId?: CharacterLabelStyleId; fadeMs?: number; characterLabelId?: string;
};
export type AssemblySubtitleStyle = {
  fontName: string; fontSize: number; primaryColor: string; narrationColor: string;
  outlineColor: string; outlineWidth: number; marginBottom: number; maxCharsPerLine: number; showSpeaker: boolean;
};
export type AssemblySubtitleTrack = {
  id: string; assemblyId: string; sourceRenderId: string | null; alignmentMode: "structured" | "speech-aligned";
  alignment?: { id:string;status:string;progress:number;phase:string|null;matched:number;total:number;
    unresolved:Array<{cueId:string;reason?:string}>;error:{code:string;message:string}|null } | null;
  outputRole?: "feature" | "final";
  status: "draft" | "queued" | "running" | "succeeded" | "failed" | "paused" | "cancelled"; progress: number | null;
  cues: AssemblySubtitleCue[]; style: AssemblySubtitleStyle; stale: boolean;
  sourceRenderCurrent: boolean; sourceRenderRepairable: boolean;
  renderStale?: boolean;
  files: { srt: boolean; ass: boolean; video: boolean };
  fileName: string | null;
  pinned: boolean; prioritizedAt: string | null;
  error: { code: string; message: string } | null;
  createdAt: string; updatedAt: string; startedAt: string | null; finishedAt: string | null;
};

export type AssemblySubtitleFeedItem = Omit<AssemblySubtitleTrack,"cues"|"style"|"stale"|"files"|"sourceRenderCurrent"|"sourceRenderRepairable"|"fileName"> & {
  cues?: AssemblySubtitleCue[];
  cueCount?: number;
  dramaId: string;
  assemblyTitle: string;
  dramaTitle: string;
  episodeCode: string;
  episodeTitle: string;
};

export type ReferencePackingMember = {
  logicalId: string; label: string; title: string; uid: string; role: string;
};
export type ReferencePackingSlot = {
  key: string; label: string; kind: "standalone" | "board"; role: string;
  members: ReferencePackingMember[];
};
export type ReferencePackingPreview = {
  version: 1; profileId: string; profileLabel: string; maxReferences: number;
  logicalCount: number; physicalCount: number; strategy: "individual" | "merged";
  manifest: string; slots: ReferencePackingSlot[]; warnings: string[];
};
export type ReferencePackingResponse = {
  preview: ReferencePackingPreview;
  blocked: { uid: string; title: string; reason: string }[];
  readiness?: { level: "normal" | "watch" | "review"; issues: string[]; priorityUids: string[];
    visualContract: string } | null;
};

export type AssemblyCandidate = {
  dramaId: string; dramaTitle: string; episodeId: string; episodeCode: string; episodeTitle: string;
  episodeOrd: number; shotCount: number; selectedVideoCount: number; missingCodes: string[];
  assemblyId: string | null; assemblyStatus: string | null;
};
export type AssemblySummary = {
  id: string; episodeId: string; title: string; status: string;
  dramaTitle: string; episodeCode: string; episodeTitle: string; clipCount: number; totalDurationMs: number;
  canvas: { width: number; height: number; fps: number }; updatedAt: string;
};
export type AssemblyDetail = {
  id: string; episodeId: string; dramaId: string; dramaTitle: string; episodeCode: string; episodeTitle: string;
  title: string; status: string; canvas: { width: number; height: number; fps: number };
  deliveryMode: "direct" | "upscale"; sampleVideo: boolean;
  clips: AssemblyClip[];
  excludedShotIds: string[];
  excludedShots: { id: string; code: string; title: string }[];
  qc: AssemblyQcReport | null; renders: AssemblyRender[];
  canUndo: boolean;
  createdAt: string; updatedAt: string;
};

export type AssemblyUpscaleInfo = {
  mode: "direct" | "upscale";
  feature: { id: string; fileName: string; width: number; height: number; durationMs: number; createdAt: string } | null;
  featureStale: boolean;
  featureSoundtrackStale: boolean;
  featureConfigStale: boolean;
  featureExport: {status:string;phase:string;progress:number;error:string|null} | null;
  upload: { fileName: string; width: number; height: number; durationMs: number; createdAt: string } | null;
  uploadStale: boolean; finalReady: boolean;
};

export type ReferenceHostConfig = {
  adapter: "auto" | "tmpfiles" | "uguu" | "x0" | "self" | "custom" | "none";
  /** 自建图床的公网访问地址（Cloudflare Tunnel 等） */
  publicBaseUrl?: string;
  customEndpoint?: string;
  customField?: string;
};
export type ReferenceHostProbe = {
  ok: boolean; url?: string; expiresAt?: string; provider?: string;
  error?: { code: string; message: string };
};

export type ConfigField = {
  key: string; label: string; kind?: "text" | "password" | "number" | "select";
  options?: { value: string; label: string }[];
  placeholder?: string; help?: string;
};
export type ProfileHealth = {
  ok: boolean; problems: string[]; secretSet: boolean;
  secretSource: "stored" | "env" | "none"; secretHint: string;
};
export type Profile = {
  id: string; label: string; capability: string; adapter: string; enabled: boolean; priority: number;
  config: Record<string, unknown>; secretRef?: string;
  transfer: { dataClasses: string[]; payloadShape: string; region?: string; note?: string };
  features: Record<string, unknown>;
  health?: ProfileHealth;
  configFields?: ConfigField[];
  modelSuggestions?: string[];
  pricing?: { unit: string; microsPerUnit: number; currency: string };
};
export type TestConnectionResult = {
  ok: boolean; models: string[]; note?: string; suggestions: string[];
  error?: { code: string; message: string };
};

export const api = {
  health: () => call<{
    at: string;
    runtime: {
      backgroundAutomationEnabled: boolean;
      distributionAutomationEnabled: boolean;
      jimengAutoTakeoverEnabled: boolean;
    };
    systemTools: Record<"powershell" | "ffmpeg" | "ffprobe" | "python", {
      executable: string;
      configured: boolean;
      absolute: boolean;
      available: boolean;
      version?: string;
      error?: string;
    }>;
  }>("GET", "/api/health"),
  dramas: () => call<{ dramas: Drama[] }>("GET", "/api/dramas", undefined, { cacheMs: 15_000 }),
  createDrama: (body: { title: string; description?: string; aspectRatio?: string; productionContract?: Partial<ProductionContract>; templateDramaId?: string; copyEnginePreferences?: boolean }) =>
    call<{ drama: Drama }>("POST", "/api/dramas", body),
  updateDrama: (id: string, patch: { title?: string; description?: string; aspectRatio?: string; faceGridEnabled?: boolean; enginePreferences?: Record<string, string>; productionContract?: ProductionContract }) =>
    call<{ drama: Drama }>("PATCH", `/api/dramas/${id}`, patch),
  updateDramaAutomationMode: (id: string, mode: "codex" | "deepseek" | "gemini") =>
    call<{ drama: Drama }>("PATCH", `/api/dramas/${id}/automation-mode`, { mode }),
  updateDramaEnginePreferences: (id: string, patch: Record<string, string>) =>
    call<{ drama: Drama }>("PATCH", `/api/dramas/${id}/engine-preferences`, { patch }),
  drama: (id: string) => call<{ drama: Drama; episodes: EpisodeSummary[] }>("GET", `/api/dramas/${id}`, undefined, { cacheMs: 15_000 }),
  dramaDashboard: (id: string) => call<{ dashboard: ProjectDashboard }>("GET", `/api/dramas/${id}/dashboard`),
  directorReadiness: (dramaId: string) =>
    call<{ ok: true; overview: DirectorReadinessOverview }>("GET", `/api/dramas/${dramaId}/director-readiness`),
  episodeDirectorReadiness: (episodeId: string) =>
    call<{ ok: true; readiness: DirectorReadiness }>("GET", `/api/episodes/${episodeId}/director-readiness`),
  setDirectorMode: (dramaId: string, mode: DirectorMode) =>
    call<{ ok: true; mode: DirectorMode }>("PATCH", `/api/dramas/${dramaId}/director-mode`, { mode }),
  saveSeriesBrief: (episodeId: string, brief: SeriesBrief, expectedRevision: number) =>
    call<{ ok: true; card: SeriesCard }>("PUT", `/api/episodes/${episodeId}/series-brief`, { brief, expectedRevision }),
  dramaManagementImpact: (id: string) =>
    call<{ impact: DramaManagementImpact }>("GET", `/api/dramas/${id}/management-impact`),
  resetDramaForManagement: (id: string, confirmTitle: string) =>
    call<{ result: { impact: DramaManagementImpact; detachedAssets: number } }>("POST", `/api/dramas/${id}/management-reset`, { confirmTitle }),
  deleteDrama: (id: string, confirmTitle: string) =>
    call<{ result: { impact: DramaManagementImpact; detachedAssets: number } }>("DELETE", `/api/dramas/${id}`, { confirmTitle }),
  createEpisode: (dramaId: string, title: string) =>
    call<{ episode: Episode }>("POST", `/api/dramas/${dramaId}/episodes`, { title }),
  episode: (id: string) => call<{ episode: Episode; shots: Shot[] }>("GET", `/api/episodes/${id}`, undefined, { cacheMs: 4_000 }),
  episodeNav: (id: string) => call<{ episode: EpisodeSummary; shots: ShotNav[] }>("GET", `/api/episodes/${id}/nav`, undefined, { cacheMs: 30_000 }),
  episodePipeline: (id: string, detail = false) =>
    call<{ pipeline: EpisodePipeline | null }>("GET", `/api/episodes/${id}/pipeline${detail ? "" : "?view=summary"}`),
  pipelineFeed: (dramaId?: string, options: CallOptions = {}) => {
    const query = dramaId ? `?dramaId=${encodeURIComponent(dramaId)}` : "";
    return call<PipelineFeed>("GET", `/api/pipeline-feed${query}`, undefined, { cacheMs: 1_500, ...options });
  },
  episodePipelinePreview: (id: string, resplitPolicy: "continue" | "rebuild" = "continue") =>
    call<{
      preview: {
        audit: NonNullable<EpisodePipeline["resumeAudit"]>;
        stage: EpisodePipeline["stage"];
        stageLabel: string;
        progress: number;
        message: string;
      };
    }>("GET", `/api/episodes/${id}/pipeline/preview?resplitPolicy=${resplitPolicy}`),
  startEpisodePipeline: (id: string, body: {
    textProfileId: string; imageProfileId: string; videoProfileId: string;
    jimengModel: "Seedance 2.0 mini" | "Seedance 2.5" | "Seedance 2.6 Flash" | "Seedance 2.5 (样片模式)";
    minSeconds?: number; maxSeconds?: number; targetSeconds?: number;
    resplitPolicy?: "continue" | "rebuild";
    executionMode?: "end-to-end" | "keyframe-gated";
    finishTarget?: "subtitled-final"; assemblyMode?: "safe-auto"; autoSubtitles?: true;
    videoIdentityQcEnabled?: boolean;
    autoReviewEnabled?: boolean;
    reviewProfileId?: string;
  }) => call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${id}/pipeline/start`, body),
  startAssemblyAutomation: (id: string, body: {
    includeRecap?: boolean; includePreview?: boolean; includeBgm?: boolean; includeCharacterLabels?: boolean;
  } = {}) => call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${id}/pipeline/start-assembly`, body),
  pauseEpisodePipeline: (id: string) =>
    call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${id}/pipeline/pause`),
  cancelEpisodePipeline: (id: string) =>
    call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${id}/pipeline/cancel`),
  resumeEpisodeShotPipeline: (id: string, shotId: string, checkpoint: { runId: string; checkpointId: string; checkpointUpdatedAt: string }) =>
    call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${id}/pipeline/shots/${shotId}/resume`, checkpoint),
  shotIdentityDecision: (id: string, shotId: string) =>
    call<{ decision: import("../../src/assets/human-entity-decisions.ts").IdentityDecisionCard | null;
      handoff?: { receiptId: string; state: "pending" | "validating" | "continued"; message: string } | null }>("GET", `/api/episodes/${id}/pipeline/shots/${shotId}/identity-decision`),
  checkpointMessages:(url:string,offset=0,version?:string,signal?:AbortSignal)=>
    call<{text:string;totalChars:number;nextOffset:number|null;version:string}>("GET",`${url}?${new URLSearchParams({offset:String(offset),...(version?{version}:{})})}`,undefined,{signal}),
  resolveShotIdentityDecision: (id: string, shotId: string, body: import("../../src/assets/human-entity-decisions.ts").IdentityDecisionSubmission) =>
    call<{ pipeline: EpisodePipeline; receiptId: string; resumed: boolean; pending?: boolean }>("POST", `/api/episodes/${id}/pipeline/shots/${shotId}/identity-decision`, body,
      {signal:AbortSignal.timeout(30_000)}),
  resumeEpisodePipeline: (id: string, config: Partial<Pick<EpisodePipeline["config"],
    "executionMode" | "textProfileId" | "imageProfileId" | "videoProfileId" | "jimengModel">> = {}) =>
    call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${id}/pipeline/resume`, config),
  resolveDirectorAdvice: (episodeId: string, adviceId: string, choice: "keep", note: string) =>
    call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${episodeId}/pipeline/director-advice/${adviceId}/resolve`, { choice, note }),
  resolveDirectorWarnings: (episodeId: string, shotCodes: string[]) =>
    call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${episodeId}/pipeline/director-warnings/resolve`, { shotCodes }),
  retrySkippedKeyframe: (episodeId: string, shotId: string) =>
    call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${episodeId}/pipeline/skipped-keyframes/${shotId}/retry`),
  acceptKeyframeBlock: (episodeId: string, shotId: string) =>
    call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${episodeId}/pipeline/keyframe-blocks/${shotId}/accept`),
  resetEpisodePipeline: (id: string, body: {
    mode: "current-shots" | "from-script";
    reason?: string;
    config?: Partial<EpisodePipeline["config"]> & { videoProfileId?: string; jimengModel?: "Seedance 2.0 mini" | "Seedance 2.5" | "Seedance 2.6 Flash" | "Seedance 2.5 (样片模式)" };
  }) => call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${id}/pipeline/reset`, body),
  regenerateEpisodeVideos: (id: string, jimengModel: EpisodePipeline["config"]["jimengModel"]) =>
    call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${id}/pipeline/regenerate-videos`, { jimengModel }),
  regenerateDramaVideos: (id: string, jimengModel: EpisodePipeline["config"]["jimengModel"] = "Seedance 2.6 Flash") =>
    call<{ result: { dramaId: string; model: string; started: number;
      episodes: Array<{ episodeId: string; code: string; ok: boolean; error?: string }> } }>(
      "POST", `/api/dramas/${id}/pipeline/regenerate-videos`, { jimengModel }),
  updateEpisode: (id: string, patch: { title?: string; code?: string; ord?: number; synopsis?: string; sourceScript?: string }) =>
    call<{ episode: Episode }>("PATCH", `/api/episodes/${id}`, patch),
  episodeManagementImpact: (id: string) =>
    call<{ impact: EpisodeManagementImpact }>("GET", `/api/episodes/${id}/management-impact`),
  resetEpisodeForManagement: (id: string, confirmCode: string) =>
    call<{ result: { impact: EpisodeManagementImpact; detachedAssets: number } }>("POST", `/api/episodes/${id}/management-reset`, { confirmCode }),
  deleteEpisode: (id: string, confirmCode: string) =>
    call<{ result: { impact: EpisodeManagementImpact; detachedAssets: number } }>("DELETE", `/api/episodes/${id}`, { confirmCode }),
  createShot: (episodeId: string, title: string) =>
    call<{ shot: Shot }>("POST", `/api/episodes/${episodeId}/shots`, { title }),
  shot: (id: string) => call<{
    shot: Shot; assets: Asset[]; references: ShotReference[];
    assetRefs: ShotAssetRef[]; rejections: Rejection[]; remediations: RejectionRemediationCycle[]; jobs: Job[];
    dramaAspect: string; dramaTitle: string; dramaFaceGridEnabled: boolean;
    videoPromptReadiness?: { ready: boolean; legacy: boolean; reason: string };
    manualKeyframeQcPending?: boolean;
  }>("GET", `/api/shots/${id}`, undefined, { cacheMs: 3_000 }),
  propContinuity: (shotId: string) => call<{ findings: PropContinuityFinding[]; warnings: PropContinuityFinding[];
    approval: PropContinuityApproval; introductionIssues: { itemId: string; propName: string; reason: string }[];
    ledger: PropContinuityLedger[] }>("GET", `/api/shots/${shotId}/prop-continuity`),
  setPropContinuityApproval: (shotId: string, approved: boolean) => call<{ approval: PropContinuityApproval }>("POST", `/api/shots/${shotId}/prop-continuity/approval`, { approved }),
  propRemovalPreview: (shotId: string, propName: string) => call<{ plan: PropRemovalPlan }>("GET", `/api/shots/${shotId}/prop-continuity/removal?propName=${encodeURIComponent(propName)}`),
  applyPropRemoval: (shotId: string, propName: string, fingerprint: string) => call<{ plan: PropRemovalPlan }>("POST", `/api/shots/${shotId}/prop-continuity/removal`, { propName, fingerprint }),
  verifyPropState: (shotId: string, input: { propName: string; state: PropState;
    holder?: string; assetId: string; panel: "first" | "transition-1" | "transition-2" | "last"; note: string }) =>
    call<{ evidence: unknown }>("POST", `/api/shots/${shotId}/prop-continuity/verify`, input),
  mountPreview: (episodeId: string, body: { profileId?: string } = {}) =>
    call<{ plan: EpisodeMountPlan }>("POST", `/api/episodes/${episodeId}/mount-assets/preview`, body),
  queueCodexMount: (episodeId: string, body: { profileId?: string }) =>
    call<{ job: Job }>("POST", `/api/episodes/${episodeId}/mount-assets/codex`, body),
  codexMountTask: (episodeId: string, jobId: string, readOnly = true) =>
    call<CodexMountTask>(readOnly ? "GET" : "POST", `/api/episodes/${episodeId}/mount-assets/codex/${jobId}`),
  mountApply: (episodeId: string, plan: EpisodeMountPlan) =>
    call<{ result: { createdItems: number; addedRefs: number; createdUids: string[]; skipped: { shotCode: string; name: string; reason: string }[] } }>(
      "POST", `/api/episodes/${episodeId}/mount-assets/apply`, { plan },
    ),
  writePrompt: (shotId: string, target: "keyframe" | "video", profileId?: string, videoModel?: string, videoProfileId?: string) =>
    call<({ mode: "immediate" } & WrittenPrompt) | { mode: "background"; job: Job }>(
      "POST", `/api/shots/${shotId}/write-prompt`, { target, profileId, videoModel, videoProfileId },
    ),
  queueCodexPrompt: (shotId: string, target: "keyframe" | "video", profileId?: string, videoModel?: string, videoProfileId?: string) =>
    call<{ job: Job }>("POST", `/api/shots/${shotId}/write-prompt/codex`, { target, profileId, videoModel, videoProfileId }),
  codexPromptTask: (shotId: string, jobId: string, readOnly = true) =>
    call<CodexPromptTask>(readOnly ? "GET" : "POST", `/api/shots/${shotId}/write-prompt/codex/${jobId}`),
  retryVideoPromptAudit: (shotId: string, jobId: string) =>
    call<{ job: Job; note?: string }>("POST", `/api/shots/${shotId}/write-prompt/codex/${jobId}/retry-audit`),
  addShotAssetRef: (shotId: string, body: { itemId: string; role: string }) =>
    call<{ ref: ShotAssetRef }>("POST", `/api/shots/${shotId}/asset-refs`, body),
  removeShotAssetRef: (shotId: string, refId: string) =>
    call<{ ok: boolean }>("DELETE", `/api/shots/${shotId}/asset-refs/${refId}`),
  updateShot: (id: string, patch: Partial<Shot> & { remediationId?: string; videoPromptSourceSignature?: string; videoPromptReferenceManifest?: string }) => call<{ shot: Shot; remediation?: RejectionRemediationCycle }>("PATCH", `/api/shots/${id}`, patch),
  generate: (shotId: string, body: { capability: string; profileId?: string; prompt?: string; options?: Record<string, unknown> }) =>
    call<{ job: Job; referencePacking?: ReferencePackingPreview }>("POST", `/api/shots/${shotId}/generate`, body),
  referencePacking: (shotId: string, capability: "image" | "video", profileId?: string, model?: string) => {
    const query = new URLSearchParams({ capability });
    if (profileId) query.set("profileId", profileId);
    if (model) query.set("model", model);
    return call<ReferencePackingResponse>("GET", `/api/shots/${shotId}/reference-packing?${query.toString()}`);
  },
  jobs: (targetId?: string, limit = 50, scope: "all" | "active" | "completed" = "all", dramaId?: string) => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (targetId) query.set("targetId", targetId);
    if (dramaId) query.set("dramaId", dramaId);
    if (scope !== "all") query.set("scope", scope);
    return call<{ jobs: Job[] }>("GET", `/api/jobs?${query.toString()}`);
  },
  jobSummaries: (limit = 50, scope: "all" | "active" | "completed" = "all", dramaId?: string, options: CallOptions = {}) => {
    const query = new URLSearchParams({ limit: String(limit), scope, view: "summary" });
    if (dramaId) query.set("dramaId", dramaId);
    return call<{ jobs: Job[] }>("GET", `/api/jobs?${query.toString()}`, undefined, options);
  },
  job: (id: string) => call<{ job: Job }>("GET", `/api/jobs/${id}`),
  jobHistoryPage: (dramaId?: string, cursor?: string, options: CallOptions = {}) => {
    const query = new URLSearchParams({ view: "summary", scope: "completed", paged: "true", limit: "100" });
    if (dramaId) query.set("dramaId", dramaId);
    if (cursor) query.set("cursor", cursor);
    return call<{ jobs: Job[]; nextCursor: string | null }>("GET", `/api/jobs?${query}`, undefined, options);
  },
  cancelJob: (id: string) => call<{ job: Job }>("POST", `/api/jobs/${id}/cancel`),
  prioritizeJob: (id: string, pinned: boolean) => call<{ job: Job }>("POST", `/api/jobs/${id}/priority`, { pinned }),
  jimengBrowserTask: (id: string) =>
    call<{ pending: boolean; task: JimengBrowserTask | null; queuePosition: number | null; queueDepth: number | null }>("GET", `/api/browser-automation/jimeng/tasks/${id}`),
  resolveJimengManualTask: (id: string, assetId: string) =>
    call<{ ok: boolean; task: JimengBrowserTask; job: Job; asset: Asset; pipeline: EpisodePipeline | null; duplicate: boolean }>(
      "POST",
      `/api/browser-automation/jimeng/tasks/${id}/resolve-manual`,
      { assetId },
    ),
  pauseJimengTask: (id: string) =>
    call<{ ok: boolean; task: JimengBrowserTask }>("POST", `/api/browser-automation/jimeng/tasks/${id}/pause`),
  resumeJimengTask: (id: string, expectedUpdatedAt?: string) =>
    call<{ ok: boolean; task: JimengBrowserTask }>("POST", `/api/browser-automation/jimeng/tasks/${id}/resume`, { expectedUpdatedAt }),
  cancelJimengTask: (id: string, reason?: string) =>
    call<{ ok: boolean; task: JimengBrowserTask; job: Job | null }>("POST", `/api/browser-automation/jimeng/tasks/${id}/cancel`, { reason }),
  selectAsset: (shotId: string, assetId: string) =>
    call<{ ok: boolean }>("POST", `/api/shots/${shotId}/assets/${assetId}/select`),
  runVideoIdentityQc: (shotId: string, assetId: string, force = false) =>
    call<{ qc: VideoIdentityQc }>("POST", `/api/shots/${shotId}/assets/${assetId}/identity-qc`, { force }),
  runKeyframeImageQc: (shotId: string, assetId: string, force = false) =>
    call<{ qc: KeyframeImageQc }>("POST", `/api/shots/${shotId}/assets/${assetId}/keyframe-qc`, { force }),
  reviewKeyframeManually: (shotId: string, assetId: string, body: {
    decision: "approve" | "revoke"; reason: string; confirmed: boolean; expectedSignature: string;
  }) => call<{ qc: KeyframeImageQc; pipelinePaused: boolean; shotHeld?: boolean }>("POST", `/api/shots/${shotId}/assets/${assetId}/keyframe-manual-review`, body),
  shotContinuity: (shotId: string) =>
    call<{ continuity: { previousShot: string | null; previousAssetId: string | null; adjacent: boolean; sharedEntities: string[];
      comparisons: { shot: string; assetId: string; entities: string[]; adjacent: boolean }[]; locks: string[];
      sceneRelation: SceneRelation; firstFrame: FirstFramePlan } }>(
      "GET", `/api/shots/${shotId}/continuity`),
  setShotSceneContinuity: (shotId: string, mode: SceneRelation["mode"] | "auto", note = "") =>
    call<{ relation: SceneRelation }>("PATCH", `/api/shots/${shotId}/scene-continuity`, { mode, note }),
  setFirstFrameMode: (shotId: string, mode: FirstFramePlan["mode"]) =>
    call<{ plan: FirstFramePlan }>("PATCH", `/api/shots/${shotId}/first-frame`, { mode }),
  copyFirstFrame: (shotId: string, assetId: string, expectedSignature: string) =>
    call<{ asset: Asset; reused: boolean; note: string }>("POST", `/api/shots/${shotId}/assets/${assetId}/copy-first-frame`, { expectedSignature }),
  rejectShotAsset: (shotId: string, assetId: string, reason: string, profileId?: string, repairScope?: "motion" | "reference" | "story" | "technical") =>
    call<{ rejection: Rejection; remediation: RejectionRemediationResult | null; remediationSkipped?: string | null }>(
      "POST", `/api/shots/${shotId}/assets/${assetId}/reject`, { reason, profileId, repairScope },
    ),
  keyframeRefinePlan: (shotId: string) =>
    call<{
      candidates: { assetId: string; width?: number; height?: number; createdAt: string; selected: boolean; rejected: boolean; reason?: string }[];
      history: { assetId: string; version: number; referenceIndex: number; label: string; reasons: string[]; isBase: boolean }[];
      archivedWithoutImage: { version: number; reasons: string[] }[];
      suggestedPanel: string;
      ready: boolean;
      error: { code: string; message: string } | null;
    }>("GET", `/api/shots/${shotId}/refine-keyframe`),
  refineKeyframe: (shotId: string, body: { assetId?: string; profileId?: string; historyLimit?: number; panel?: string } = {}) =>
    call<{
      job: Job;
      panel: string;
      panelLabel: string;
      panelRect?: { left: number; top: number; width: number; height: number } | null;
      referenceCount: number;
      referencePacking?: ReferencePackingPreview;
      plan: {
        history: { assetId: string; version: number; referenceIndex: number; label: string; reasons: string[]; isBase: boolean }[];
        archivedWithoutImage: { version: number; reasons: string[] }[];
      };
    }>("POST", `/api/shots/${shotId}/refine-keyframe`, body),
  retryRejectionRemediation: (shotId: string, profileId?: string) =>
    call<{ remediation: Extract<RejectionRemediationResult, { job: Job }> }>(
      "POST", `/api/shots/${shotId}/rejection-remediation/retry`, { profileId },
    ),
  profiles: () => call<{ profiles: Profile[] }>("GET", "/api/profiles", undefined, { cacheMs: 15_000 }),
  adapters: () => call<{ adapters: Array<{ id: string; label: string; capability: string; execution: string }> }>("GET", "/api/adapters"),
  costs: () => call<{ summary: CostSummary }>("GET", "/api/costs"),
  updateProfile: (id: string, patch: Partial<Profile>) =>
    call<{ profile: Profile; health: ProfileHealth }>("PATCH", `/api/profiles/${id}`, patch),
  setProfileSecret: (id: string, value: string) =>
    call<{ health: ProfileHealth }>("PUT", `/api/profiles/${id}/secret`, { value }),
  clearProfileSecret: (id: string) =>
    call<{ health: ProfileHealth }>("DELETE", `/api/profiles/${id}/secret`),
  testConnection: (body: { adapter: string; profileId?: string; config?: Record<string, unknown>; secret?: string; capability?: string }) =>
    call<{ result: TestConnectionResult }>("POST", "/api/profiles/test-connection", body),
  createProfile: (body: Record<string, unknown>) =>
    call<{ profile: Profile }>("POST", "/api/profiles", body),
  deleteProfile: (id: string) =>
    call<{ deleted: { id: string; label: string } }>("DELETE", `/api/profiles/${id}`),
  uploadImage: async (file: File, shotId: string) => {
    const form = new FormData();
    form.set("file", file);
    form.set("shotId", shotId);
    const parsed = await call<{asset:Asset}>("POST", "/api/uploads", form);
    return parsed.asset!;
  },
  uploadShotVideo: async (shotId: string, file: File, select = true) => {
    const form = new FormData();
    form.set("file", file);
    form.set("select", select ? "true" : "false");
    const parsed = await call<{asset:Asset;duplicate?:boolean}>("POST", `/api/shots/${shotId}/video-uploads`, form);
    return { asset: parsed.asset!, duplicate: Boolean(parsed.duplicate) };
  },
  deleteShotVideoUpload: (shotId: string, assetId: string) =>
    call<{ removed: { assetId: string; wasSelected: boolean; duplicate: boolean; filePreserved: boolean;
      assemblyAffected: boolean; pipelinePaused: boolean; shotHeld?: boolean } }>("DELETE", `/api/shots/${shotId}/video-uploads/${assetId}`),
  manualVideoEdits: (shotId: string) =>
    call<{ edits: ManualVideoEdit[] }>("GET", `/api/shots/${shotId}/manual-video-edits`),
  manualVideoEdit: (shotId: string, editId: string) =>
    call<{ edit: ManualVideoEdit }>("GET", `/api/shots/${shotId}/manual-video-edits/${editId}`),
  createManualVideoEdit: (shotId: string, segments: ManualVideoSegment[]) =>
    call<{ edit: ManualVideoEdit }>("POST", `/api/shots/${shotId}/manual-video-edits`, { segments }),
  references: (shotId: string) =>
    call<{ references: ShotReference[] }>("GET", `/api/shots/${shotId}/references`, undefined, { cacheMs: 3_000 }),
  addReference: (shotId: string, body: { assetId: string; role: string; label?: string }) =>
    call<{ reference: ShotReference }>("POST", `/api/shots/${shotId}/references`, body),
  removeReference: (shotId: string, refId: string) =>
    call<{ ok: boolean }>("DELETE", `/api/shots/${shotId}/references/${refId}`),
  episodeCausality: (episodeId: string) =>
    call<{ causality: EpisodeCausalityState; shots: Array<{ id: string; code: string; title: string; durationMs: number }> }>(
      "GET", `/api/episodes/${episodeId}/causality`),
  saveEpisodeCausality: (episodeId: string, plan: StoryCausalityPlan, confirm = false) =>
    call<{ causality: EpisodeCausalityState }>("POST", `/api/episodes/${episodeId}/causality/plan`, { plan, confirm }),
  deriveEpisodeCausality: (episodeId: string, force = false) =>
    call<{ causality: EpisodeCausalityState }>("POST", `/api/episodes/${episodeId}/causality/derive`, { force }),
  reviseEpisodeCausality: (episodeId: string, revision: {
    scene?: Partial<CausalityScene> & { id: string };
    nodes?: Array<Partial<CausalityNode> & { id: string }>;
    removeNodeIds?: string[];
    confirm?: boolean;
  }) => call<{ causality: EpisodeCausalityState }>("POST", `/api/episodes/${episodeId}/causality/revise`, revision),
  episodePrevis: (episodeId: string) =>
    call<{ canvas: PrevisCanvas }>("GET", `/api/episodes/${episodeId}/previs`),
  saveEpisodePrevisManual: (episodeId: string, patch: Partial<PrevisManualState>) =>
    call<{ canvas: PrevisCanvas }>("POST", `/api/episodes/${episodeId}/previs/manual`, patch, { timeoutMs: 30_000 }),
  episodeAnimatic: (episodeId: string) =>
    call<{ animatic: PrevisAnimatic }>("GET", `/api/episodes/${episodeId}/animatic`),
  episodeBlindReviews: (episodeId: string, mode?: "previs" | "final") =>
    call<{ reviews: BlindAudienceReview[]; latest: BlindAudienceReview | null }>(
      "GET", `/api/episodes/${episodeId}/blind-reviews${mode ? `?mode=${mode}` : ""}`),
  createBlindReview: (episodeId: string, body: { mode: "previs" | "final"; runStep1?: boolean; profileId?: string }) =>
    call<{ review: BlindAudienceReview }>("POST", `/api/episodes/${episodeId}/blind-reviews`, body, { timeoutMs: 10 * 60 * 1000 }),
  getBlindReview: (reviewId: string) =>
    call<{ review: BlindAudienceReview }>("GET", `/api/blind-reviews/${reviewId}`),
  submitBlindRetelling: (reviewId: string, retelling: BlindRetellingInput | string) =>
    call<{ review: BlindAudienceReview }>("POST", `/api/blind-reviews/${reviewId}/retelling`, { retelling }),
  compareBlindReview: (reviewId: string) =>
    call<{ review: BlindAudienceReview }>("POST", `/api/blind-reviews/${reviewId}/compare`, {}),
  exportBlindReview: (reviewId: string) =>
    call<BlindAudienceExport>("GET", `/api/blind-reviews/${reviewId}/export`),
  assemblyPrevisRework: (assemblyId: string) =>
    call<{ review: AssemblyPrevisReview }>("GET", `/api/assemblies/${assemblyId}/previs-rework`),
  prepareLocalShotRepair: (assemblyId: string, shotId: string, instructions?: string) =>
    call<{ plan: {
      assemblyId: string; shotId: string; shotCode: string; title: string; instructions: string; protected: boolean;
      currentVideoAssetId: string | null; currentKeyframeAssetId: string | null; existingPrompt: string; href: string;
      requiresExplicitConfirmation: true; willSpend: false; willOverwriteConfirmedAsset: false; note: string;
    } }>("POST", `/api/assemblies/${assemblyId}/previs-rework/repair-plan`, { shotId, instructions }),
  assemblyVersions: (assemblyId: string, from?: string, to?: string) =>
    call<{ versions: AssemblyVersionEntry[]; diff: AssemblyVersionDiff | null }>(
      "GET", `/api/assemblies/${assemblyId}/versions${from || to ? `?${new URLSearchParams({ ...(from ? { from } : {}), ...(to ? { to } : {}) })}` : ""}`),
  episodeCognition: (episodeId: string) =>
    call<CharacterCognitionResponse>("GET", `/api/episodes/${episodeId}/cognition`),
  buildEpisodeCognition: (episodeId: string, enabled = true) =>
    call<CharacterCognitionResponse & { safety: string }>(
      "POST", `/api/episodes/${episodeId}/cognition/plan`, { enabled, applyToShots: true },
    ),
  resplitPreview: (episodeId: string, body: { minSeconds?: number; maxSeconds?: number; targetSeconds?: number; profileId?: string; narrativeEnhancement?: boolean }) =>
    call<{ plan: ResplitPlan; current: { shots: number; codes: string[] } }>(
      "POST", `/api/episodes/${episodeId}/resplit/preview`, body,
    ),
  queueCodexResplit: (episodeId: string, body: { minSeconds?: number; maxSeconds?: number; targetSeconds?: number; profileId?: string; narrativeEnhancement?: boolean }) =>
    call<{ job: Job }>("POST", `/api/episodes/${episodeId}/resplit/codex`, body),
  codexResplitTask: (episodeId: string, jobId: string, readOnly = true) =>
    call<CodexResplitTask>(readOnly ? "GET" : "POST", `/api/episodes/${episodeId}/resplit/codex/${jobId}`),
  resplitApply: (episodeId: string, body: {
    minSeconds?: number; maxSeconds?: number; targetSeconds?: number;
    profileId?: string; narrativeEnhancement?: boolean; plan?: ResplitPlan; force?: boolean;
  }) =>
    call<
      | { applied: true; result: { created: number; removed: number; detachedAssets?: number }; shots: Shot[] }
      | { applied: false; blocked: ReplaceBlocked | null; message: string }
    >("POST", `/api/episodes/${episodeId}/resplit/apply`, body),
  profilesByCapability: (capability: string) =>
    call<{ profiles: Profile[] }>("GET", `/api/profiles?capability=${capability}`, undefined, { cacheMs: 15_000 }),
  assetItems: (dramaId: string, filter?: { kind?: string; category?: string; itemType?: string; status?: string; entityKey?: string }) => {
    const q = new URLSearchParams({ dramaId, view: "summary", paged: "false" });
    if (filter?.kind) q.set("kind", filter.kind);
    if (filter?.category) q.set("category", filter.category);
    if (filter?.itemType) q.set("itemType", filter.itemType);
    if (filter?.status) q.set("status", filter.status);
    if (filter?.entityKey !== undefined) q.set("entityKey", filter.entityKey);
    return call<{ items: AssetListItem[] }>("GET", `/api/asset-items?${q}`, undefined, { cacheMs: 5_000 });
  },
  assetPage: (dramaId: string, filter: { kind?: string; category?: string; pending?: boolean; q?: string; entityKey?: string; cursor?: string }) =>
    call<{ items: AssetListItem[]; nextCursor: string | null; filteredTotal: number; filteredApproved: number; totals: { total: number; approved: number }; categories: Array<{category:string;n:number}> }>("GET",
      `/api/asset-items?${new URLSearchParams({ dramaId, view: "summary", limit: "60", ...Object.fromEntries(Object.entries(filter).filter(([,v]) => v !== undefined).map(([k,v]) => [k,String(v)])) })}`),
  assetNavigation: (dramaId: string) => call<{ entities: AssetNavEntity[] }>("GET", `/api/asset-items?view=nav&dramaId=${encodeURIComponent(dramaId)}`),
  assetNavigationOverview: (dramaId: string, active: { kind?: string; activeKey?: string; activeItemId?: string } = {}) =>
    call<AssetNavOverview>("GET", `/api/asset-items?${new URLSearchParams({ dramaId, view: "nav-overview",
      ...Object.fromEntries(Object.entries(active).filter(([, value]) => value !== undefined)) })}`),
  assetNavigationPage: (dramaId: string, filter: { kind: string; category: string; q?: string; page?: number; activeKey?: string }) =>
    call<AssetNavPage>("GET", `/api/asset-items?${new URLSearchParams({ dramaId, view: "nav-page",
      ...Object.fromEntries(Object.entries(filter).filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)])) })}`),
  shotNav: (id: string) => call<{shot: Pick<Shot,"id"|"episodeId"|"code"|"title"|"ord">}>("GET",`/api/shots/${id}?view=nav`),
  assetItem: (id: string) =>
    call<{
      item: AssetItem; dependencies: AssetDependency[]; candidates: AssetCandidate[];
      rejections: Rejection[]; events: AssetEvent[];
      designFeedback: { block: string; count: number; truncated: boolean };
      referencedBy: { shotId: string; code: string; title: string; role: string }[];
      storyPreparationIssue: null | { code: string; reason: string; shots: { shotId: string; code: string; title: string }[] };
      generation: { ok: boolean; error?: string; references?: { role: string; path: string }[] };
      preparationWorkflow: null | {
        required: true; status: "brief-required" | "brief-approved";
        createdAt: string; approvedAt?: string; approvedBy?: string; profileLabel?: string;
      };
      isolationBlock: string;
    }>("GET", `/api/asset-items/${id}`),
  createAssetItem: (body: Record<string, unknown>) =>
    call<{ item: AssetItem }>("POST", "/api/asset-items", body),
  updateAssetItem: (id: string, body: Record<string, unknown>) =>
    call<{ item: AssetItem }>("PATCH", `/api/asset-items/${id}`, body),
  updateAssetContinuity: (id: string, body: { aliases: string[]; locks: string[]; distinctFrom: string[] }) =>
    call<{ item: AssetItem; continuity: { aliases: string[]; locks: string[]; distinctFrom: string[] } }>("PATCH", `/api/asset-items/${id}/continuity`, body),
  deleteAssetItem: (id: string) => call<{ ok: boolean }>("DELETE", `/api/asset-items/${id}`),
  addDependency: (id: string, body: { dependsOnId: string; role?: string }) =>
    call<{ dependency: AssetDependency }>("POST", `/api/asset-items/${id}/dependencies`, body),
  removeDependency: (id: string, depId: string) =>
    call<{ ok: boolean }>("DELETE", `/api/asset-items/${id}/dependencies/${depId}`),
  generateAssetItem: (id: string, body: { profileId?: string; autoApprove?: boolean }) =>
    call<{ job?: Job; avoidCount?: number; referenceCount?: number; referencePacking?: ReferencePackingPreview; error?: { message: string }; missing?: unknown[] }>(
      "POST", `/api/asset-items/${id}/generate`, body,
    ),
  designAssetBrief: (id: string, profileId?: string) =>
    call<
      | { mode: "immediate"; result: AssetDesignBrief; autoApproved?: boolean }
      | { mode: "background"; job: Job }
    >("POST", `/api/asset-items/${id}/design-brief`, { profileId, autoApprove: true }),
  assetBriefTask: (id: string, jobId: string, readOnly = true) =>
    call<AssetBriefTask>(readOnly ? "GET" : "POST", `/api/asset-items/${id}/design-brief/${jobId}`),
  approveAssetItem: (id: string, assetId: string) =>
    call<{ item: AssetItem }>("POST", `/api/asset-items/${id}/approve`, { assetId }),
  unapproveAssetItem: (id: string, reason: string) =>
    call<{ item: AssetItem }>("POST", `/api/asset-items/${id}/unapprove`, { reason }),
  rejectAssetItem: (id: string, assetId: string, reason: string) =>
    call<{ rejection: Rejection }>("POST", `/api/asset-items/${id}/reject`, { assetId, reason }),
  resolveRejection: (id: string, resolved: boolean) =>
    call<{ ok: boolean }>("PATCH", `/api/rejections/${id}`, { resolved }),
  deleteRejection: (id: string) => call<{ ok: boolean }>("DELETE", `/api/rejections/${id}`),
  assemblyCandidates: (dramaId?: string) => call<{ candidates: AssemblyCandidate[] }>("GET", `/api/assemblies/candidates${dramaId ? `?dramaId=${encodeURIComponent(dramaId)}` : ""}`),
  assemblies: (dramaId?: string) => call<{ assemblies: AssemblySummary[] }>("GET", `/api/assemblies${dramaId ? `?dramaId=${encodeURIComponent(dramaId)}` : ""}`),
  createAssembly: (episodeId: string) => call<{ assembly: AssemblyDetail }>("POST", "/api/assemblies", { episodeId }),
  assembly: (id: string) => call<{ assembly: AssemblyDetail }>("GET", `/api/assemblies/${id}`),
  saveAssembly: (id: string, body: { title?: string; clips?: AssemblyClip[]; excludedShotIds?: string[]; historyReason?: string }) =>
    call<{ assembly: AssemblyDetail }>("PATCH", `/api/assemblies/${id}`, body),
  removeAssemblyClipRange: (id: string, clipId: string, body: { startSourceMs: number; endSourceMs: number; confirmSpeech?: boolean }) =>
    call<{
      applied: boolean; requiresConfirmation: boolean; assembly?: AssemblyDetail;
      conflicts: AssemblySpeechConflict[]; removedDurationMs: number; mode?: "head" | "tail" | "middle";
    }>("POST", `/api/assemblies/${id}/clips/${clipId}/remove-range`, body),
  splitAssemblyClip: (id: string, clipId: string, atSourceMs: number) =>
    call<{ assembly: AssemblyDetail; leftClipId: string; rightClipId: string; splitSourceMs: number }>("POST", `/api/assemblies/${id}/clips/${clipId}/split`, { atSourceMs }),
  deleteAssemblyClip: (id: string, clipId: string) =>
    call<{ assembly: AssemblyDetail; removedClipId: string; removedDurationMs: number; removedLastShotFragment: boolean; nextSelectedClipId: string | null }>("DELETE", `/api/assemblies/${id}/clips/${clipId}`),
  undoAssembly: (id: string) =>
    call<{ assembly: AssemblyDetail; undoneReason: string }>("POST", `/api/assemblies/${id}/undo`, {}),
  autoTrimAssembly: (id: string) => call<{ assembly: AssemblyDetail; changes: { clipId: string; reasons: string[] }[] }>("POST", `/api/assemblies/${id}/auto-trim`),
  resyncAssembly: (id: string) => call<{ assembly: AssemblyDetail }>("POST", `/api/assemblies/${id}/resync`),
  qcAssembly: (id: string) => call<{ report: AssemblyQcReport; assembly: AssemblyDetail }>("POST", `/api/assemblies/${id}/qc`),
  renderAssembly: (id: string) => call<{ render: AssemblyRender }>("POST", `/api/assemblies/${id}/render`),
  assemblyRenders: (id: string) => call<{ renders: AssemblyRender[] }>("GET", `/api/assemblies/${id}/renders`),
  assemblySubtitles: (id: string) => call<{ track: AssemblySubtitleTrack | null }>("GET", `/api/assemblies/${id}/subtitles`),
  recaps: (assemblyId: string) => call<{ dramaId: string; template: RecapTemplate; segments: RecapSegment[]; includeRecap: boolean; includePreview: boolean; includeBgm: boolean; bgmVolumeDb: number; bgmDucking: boolean; bgm: AssemblyBgmInfo }>("GET", `/api/assemblies/${assemblyId}/recaps`),
  setDramaRecapTemplate: (dramaId: string, templateId: RecapTemplateId) =>
    call<{ template: RecapTemplate; changed: boolean; affectedSegments: number }>("PATCH", `/api/dramas/${dramaId}/recap-template`, { templateId }),
  dramaRecapTemplate: (dramaId: string) => call<{ template: RecapTemplate }>("GET", `/api/dramas/${dramaId}/recap-template`),
  uploadAssemblyBgm: async (assemblyId: string, file: File) => {
    const form = new FormData(); form.append("file",file);
    return call<{ok:true; bgm:AssemblyBgmInfo}>("POST", `/api/assemblies/${assemblyId}/bgm/upload`, form);
  },
  assemblyUpscale: (id: string) => call<{upscale:AssemblyUpscaleInfo}>("GET", `/api/assemblies/${id}/upscale`),
  assemblyAutoUpscale: (id: string) => call<{configured:boolean;running:boolean;run:{id:string;status:string;error:string|null;output_path:string|null;started_at:string;finished_at:string|null}|null}>("GET", `/api/assemblies/${id}/upscale/auto`),
  startAssemblyAutoUpscale: (id: string) => call<{configured:boolean;running:boolean;run:{id:string;status:string;error:string|null}|null}>("POST", `/api/assemblies/${id}/upscale/auto`),
  cancelAssemblyAutoUpscale: (id: string) => call<{configured:boolean;running:boolean;run:unknown|null}>("POST", `/api/assemblies/${id}/upscale/auto/cancel`),
  assemblyStatus: (id: string) => call<{subtitles: AssemblySubtitleTrack | null; upscale: AssemblyUpscaleInfo}>("GET", `/api/assemblies/${id}/status`),
  refreshAssemblyFeatureSoundtrack: (id: string, featureId: string) => call<{upscale:AssemblyUpscaleInfo}>("POST", `/api/assemblies/${id}/upscale/feature/refresh`, {featureId}),
  exportLatestAssemblyFeature: (id: string, preview = false) => call<{upscale:AssemblyUpscaleInfo}>("POST", `/api/assemblies/${id}/upscale/feature/export`, preview?{preview:true}:{}),
  setAssemblyDeliveryMode: (id: string, mode: "direct" | "upscale") => call<{upscale:AssemblyUpscaleInfo}>("PATCH", `/api/assemblies/${id}/delivery-mode`, {mode}),
  uploadAssemblyUpscale: async (id: string, featureId: string, file: File) => {
    const form=new FormData(); form.append("file",file); form.append("featureId",featureId);
    form.append("assembleFinal","true");
    return call<{ok:true;upscale:AssemblyUpscaleInfo;message:string}>("POST", `/api/assemblies/${id}/upscale/upload`, form);
  },
  generateRecap: (assemblyId: string, kind: RecapKind, config?: { beatMs?: number; coverMs?: number; fadeMs?: number }) =>
    call<{ segment: RecapSegment }>("POST", `/api/assemblies/${assemblyId}/recaps/${kind}/generate`, config ?? {}),
  setRecapOptions: (assemblyId: string, body: { includeRecap?: boolean; includePreview?: boolean; includeBgm?: boolean; bgmVolumeDb?: number; bgmDucking?: boolean; bgmMode?: "default" | "custom" }) =>
    call<{ ok: boolean }>("PATCH", `/api/assemblies/${assemblyId}/recap-options`, body),
  characterLabels: (assemblyId: string) => call<{ labels: CharacterLabel[] }>("GET", `/api/assemblies/${assemblyId}/character-labels`),
  ensureCharacterLabels: (assemblyId: string) =>
    call<{ created: number; labels: CharacterLabel[] }>("POST", `/api/assemblies/${assemblyId}/character-labels/ensure`),
  saveCharacterLabel: (assemblyId: string, label: Partial<CharacterLabel> & { id?: string; createOnly?: boolean }) =>
    call<{ label: CharacterLabel }>("POST", `/api/assemblies/${assemblyId}/character-labels`, label),
  saveCharacterLabels: async (assemblyId: string, input: { labels: (Partial<CharacterLabel> & { id: string })[]; expectedUpdatedAt: Record<string, string> }) => {
    const result = await call<{ saved: number; labels: CharacterLabel[] }>("PATCH", `/api/assemblies/${assemblyId}/character-labels/batch`, input, { timeoutMs: 30_000 });
    if (!Number.isInteger(result.saved) || result.saved < 0 || result.saved > input.labels.length || !Array.isArray(result.labels)
      || !result.labels.every(label => label && typeof label.id === "string" && typeof label.updatedAt === "string" && typeof label.characterName === "string")
      || new Set(result.labels.map(label => label.id)).size !== result.labels.length
      || !input.labels.every(edit => result.labels.some(label => label.id === edit.id)))
      throw new WriteResultUnknownError(new Error("人物标注保存回执不完整"));
    return result;
  },
  deleteCharacterLabel: (assemblyId: string, labelId: string) =>
    call<{ ok: boolean }>("DELETE", `/api/assemblies/${assemblyId}/character-labels/${labelId}`),
  syncCharacterLabelCues: (assemblyId: string) =>
    call<{ added: number; track: AssemblySubtitleTrack }>("POST", `/api/assemblies/${assemblyId}/subtitles/sync-character-labels`),
  assemblySubtitleFeed: (limit = 50, dramaId?: string, options: CallOptions = {}) => call<{ tracks: AssemblySubtitleFeedItem[] }>("GET", `/api/assembly-subtitles?view=summary&limit=${limit}${dramaId ? `&dramaId=${encodeURIComponent(dramaId)}` : ""}`, undefined, options),
  generateAssemblySubtitles: (id: string, renderId?: string) =>
    call<{ track: AssemblySubtitleTrack }>("POST", `/api/assemblies/${id}/subtitles/generate`, { renderId }),
  alignAssemblySubtitles: (id:string) =>
    call<{track:AssemblySubtitleTrack}>("POST",`/api/assemblies/${id}/subtitles/align`,{}),
  saveAssemblySubtitles: (id: string, body: { cues: AssemblySubtitleCue[]; style: AssemblySubtitleStyle }) =>
    call<{ track: AssemblySubtitleTrack }>("PATCH", `/api/assemblies/${id}/subtitles`, body),
  renderAssemblySubtitles: (id: string) =>
    call<{ track: AssemblySubtitleTrack }>("POST", `/api/assemblies/${id}/subtitles/render`, {}),
  prioritizeAssemblySubtitle: (id: string, pinned: boolean) =>
    call<{ track: AssemblySubtitleTrack }>("POST", `/api/assembly-subtitles/${id}/priority`, { pinned }),
  assemblyAiMessages: (id: string) => call<{ messages: AssemblyAiMessage[] }>("GET", `/api/assemblies/${id}/ai-messages`),
  askAssemblyAdvisor: (id: string, message: string, profileId?: string) =>
    call<{ answer: AssemblyAdvisorAnswer; profileLabel?: string; messages: AssemblyAiMessage[] }>("POST", `/api/assemblies/${id}/ai-ask`, { message, profileId }),
  runAssemblyDirector: (id: string, profileId?: string) =>
    call<{ assembly: AssemblyDetail; summary: SafeDirectorRunSummary; messages: AssemblyAiMessage[] }>("POST", `/api/assemblies/${id}/director-run`, { profileId }),
  assemblyRenderFeed: (limit = 50, dramaId?: string, options: CallOptions = {}) => call<{ renders: AssemblyRenderFeedItem[] }>("GET", `/api/assembly-renders?limit=${limit}${dramaId ? `&dramaId=${encodeURIComponent(dramaId)}` : ""}`, undefined, options),
  assemblyRender: (id: string) => call<{ render: AssemblyRender }>("GET", `/api/assembly-renders/${id}`),
  prioritizeAssemblyRender: (id: string, pinned: boolean) =>
    call<{ render: AssemblyRender }>("POST", `/api/assembly-renders/${id}/priority`, { pinned }),
  distributionChannels: (dramaId: string) =>
    call<{ channels: DistributionChannel[] }>("GET", `/api/distribution/channels?dramaId=${encodeURIComponent(dramaId)}`),
  updateDistributionChannel: (dramaId: string, platform: DistributionPlatform, body: { accountLabel?: string; enabled?: boolean; config?: Record<string, unknown> }) =>
    call<{ channel: DistributionChannel }>("PATCH", `/api/distribution/channels/${platform}?dramaId=${encodeURIComponent(dramaId)}`, body),
  distributionCandidates: (dramaId: string, platform: DistributionPlatform = "kuaishou") =>
    call<{ candidates: DistributionCandidate[] }>("GET", `/api/distribution/candidates?dramaId=${encodeURIComponent(dramaId)}&platform=${platform}`),
  distributionTasks: (dramaId?: string, platform?: DistributionPlatform, options: CallOptions = {}) =>
    call<{ tasks: DistributionTask[] }>("GET", `/api/distribution/tasks?${dramaId ? `dramaId=${encodeURIComponent(dramaId)}&` : ""}${platform ? `platform=${platform}` : ""}`, undefined, options),
  distributionTaskFeed: (options: CallOptions = {}) =>
    call<{ tasks: DistributionTaskSummary[] }>("GET", "/api/distribution/tasks?view=summary", undefined, options),
  createDistributionTask: (body: { dramaId: string; platform: DistributionPlatform; renderId: string }) =>
    call<{ task: DistributionTask }>("POST", "/api/distribution/tasks", body),
  updateDistributionTask: (id: string, body: Partial<Pick<DistributionTask, "title" | "description" | "hashtags" | "coverPath" | "coverLandscapePath" | "platformOptions" | "publishMode" | "scheduledAt" | "visibility" | "authorDeclaration" | "collectionName" | "interaction">>) =>
    call<{ task: DistributionTask }>("PATCH", `/api/distribution/tasks/${id}`, body),
  distributionTaskAction: (id: string, action: "prepare-assisted" | "manual-published" | "manual-rejected" | "manual-needs-revision" | "queue-prepare" | "preparing" | "prepared" | "confirm-publish" | "publishing" | "reconcile-manual" | "reconciling" | "platform-reviewing" | "platform-scheduled" | "published" | "rejected" | "needs-revision" | "failed" | "reset-remote-deleted" | "cancel" | "pin" | "unpin", detail: Record<string, unknown> = {}) =>
    call<{ task: DistributionTask }>("POST", `/api/distribution/tasks/${id}/actions/${action}`, detail),
  referenceHost: () => call<{ config: ReferenceHostConfig }>("GET", "/api/reference-host"),
  saveReferenceHost: (config: ReferenceHostConfig) =>
    call<{ config: ReferenceHostConfig }>("PUT", "/api/reference-host", config),
  probeReferenceHost: () =>
    call<{ result: ReferenceHostProbe }>("POST", "/api/reference-host/probe"),
  previewEpisodeImport: (dramaId: string, document: unknown, options: { createShots: boolean }) =>
    call<{ preview: ImportPreview }>("POST", `/api/dramas/${dramaId}/import/episodes/preview`, { document, options }),
  importEpisodes: (dramaId: string, document: unknown, options: { createShots: boolean }) =>
    call<{ result: ImportResult; episodes: Episode[] }>("POST", `/api/dramas/${dramaId}/import/episodes`, { document, options }),
};
