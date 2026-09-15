const base = "";

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const payload = parsed as
    | { ok?: boolean; error?: { code: string; message: string; detail?: unknown } }
    | null;
  if (!res.ok || payload?.ok === false) {
    const base = payload?.error?.message ?? `请求失败 ${res.status}`;
    const detail = payload?.error?.detail;
    const suffix = Array.isArray(detail) && detail.length > 0 ? `\n· ${detail.slice(0, 8).join("\n· ")}` : "";
    const error = new Error(base + suffix) as Error & { payload?: unknown };
    // 把原始响应体挂上，界面需要拿 blocked / current 之类的结构化附带信息
    error.payload = parsed;
    throw error;
  }
  return parsed as T;
}

export type Drama = {
  id: string; title: string; description: string;
  /** 该剧统一的画面比例 */
  aspectRatio: string;
  /** 视频提交前是否启用人脸井字预处理 */
  faceGridEnabled: boolean;
  updatedAt: string;
};
export type Episode = {
  id: string; dramaId: string; code: string; title: string; ord: number;
  synopsis: string; sourceScript: string; seasonNo: number | null;
  seasonLabel: string; sourceKey: string; durationMs: number;
  /** 已成功渲染总装成片，用于剧集完成态标记。 */
  assemblyComplete: boolean;
  createdAt: string; updatedAt: string;
};
export type EpisodePipeline = {
  id: string;
  episodeId: string;
  status: "running" | "paused" | "attention" | "completed";
  stage: "resplit" | "mount-assets" | "prepare-assets" | "write-keyframe-prompts" | "generate-keyframes" | "write-video-prompts" | "generate-videos"
    | "create-assembly" | "technical-trim" | "director-review" | "assembly-qc" | "render-master" | "generate-subtitles" | "render-subtitles" | "delivery-qc" | "completed";
  stageLabel: string;
  config: {
    textProfileId: string; imageProfileId: string; videoProfileId: string;
    jimengModel: "Seedance 2.0 mini" | "Seedance 2.5";
    minSeconds: number; maxSeconds: number; targetSeconds: number;
    finishTarget: "subtitled-final"; assemblyMode: "safe-auto"; autoSubtitles: true;
  };
  progress: number;
  message: string;
  error: { code: string; message: string } | null;
  activeJobId: string | null;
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
    assemblyId: string | null; masterRenderId: string | null; subtitleTrackId: string | null;
    directorApplied: number; directorSkipped: number;
    deliveryQc: { checkedAt: string; masterReady: boolean; subtitleReady: boolean; subtitleStale: boolean } | null;
  };
  counts: {
    shots: number; assetsReady: number; assetsTotal: number;
    keyframePrompts: number; keyframes: number; videoPrompts: number; videos: number;
  };
  createdAt: string; updatedAt: string; startedAt: string | null; finishedAt: string | null;
};
export type ShotPanel = {
  position: string; role: string; description: string;
};
export type Shot = {
  id: string; episodeId: string; code: string; title: string; ord: number;
  durationMs: number; prompt: string; negativePrompt: string; specJson: string;
  keyframePrompt: string; keyframePanels: ShotPanel[]; videoPrompt: string; videoPromptModel: string;
  /** 剧集接口附加：该分镜是否已有优选视频，用于左侧导航状态点。 */
  hasPreferredVideo?: boolean;
};
export type Asset = {
  id: string; jobId: string | null; kind: string; mime: string; path: string;
  bytes: number; width: number | null; height: number | null; durationMs: number | null;
  selected: boolean; createdAt: string;
};
export type Job = {
  id: string; capability: string; profileLabel: string; adapter: string; status: "queued" | "running" | "succeeded" | "failed" | "cancelled"; progress: number | null;
  workerLane: "codex-keyframe-image" | "codex-asset-image" | "codex-asset-brief" | "codex-prompt-writing" | "codex-episode-resplit" | "codex-asset-mount" | "codex-analysis" | "browser-automation" | "external";
  workerLaneLabel: string;
  targetType: string; targetId: string; targetLabel: string | null;
  reviewKind: "keyframe-prompt" | "video-prompt" | "asset-brief" | "episode-resplit" | "asset-mount" | null;
  retryOfJobId: string | null;
  output: { kind: string; text?: string; path?: string; assetId?: string; raw?: unknown } | null;
  error: { code: string; message: string } | null; costMicros: number;
  pinned: boolean; prioritizedAt: string | null;
  /** 即梦任务包已创建但网页尚未接管；此时数据库层可能已经显示 running。 */
  queuePending?: boolean; queueLabel?: string | null;
  createdAt: string; finishedAt: string | null;
};
export type JimengBrowserTask = {
  id: string;
  jobId: string;
  state: "awaiting_browser" | "filling" | "auto_confirming" | "awaiting_confirmation" | "submitted" | "awaiting_collection" | "collecting_result" | "blocked_setup" | "blocked_interference" | "awaiting_manual" | "paused" | "cancelled" | "completed" | "failed";
  pageUrl: string;
  browserModel: string;
  conversationTitle: string;
  priority: number;
  prioritizedAt?: string;
  promptSha256: string;
  referenceImages: { index: number; role: string; title: string; sha256?: string }[];
  uploadPolicy?: {
    expectedUniqueCount: number;
    requireRemoteAudit: boolean;
    rejectDuplicates: boolean;
    strategy: "clipboard-paste-prune-transient-duplicate";
    verifyAfterEachImage: boolean;
    maxTransientCopiesPerImage: number;
  };
  uploadAudit?: { expectedCount: number; receivedCount: number; uniqueCount: number; duplicateCount: number; verifiedAt: string };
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
    episodes: number; shots: number; alreadyExists: string[]; warnings: string[]; totalDurationMs: number;
  };
  episodes: {
    code: string; title: string; ord: number; shotCount: number;
    durationMs: number; seasonLabel: string; exists: boolean;
  }[];
};
export type ImportResult = {
  episodesCreated: number;
  shotsCreated: number;
  skippedEpisodes: string[];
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
};
export type CodexPromptTask = {
  status: "queued" | "running" | "retrying" | "succeeded" | "failed";
  target?: "keyframe" | "video";
  job: Job;
  result?: WrittenPrompt;
  note?: string;
  error?: { code: string; message: string; detail?: string[] } | null;
};

export type AssetDesignBrief = {
  visualIdentity: string; artDirection: string; materialsAndPalette: string;
  atmosphere: string; usageContext: string; consistencyRules: string[];
  prompt: string; negativePrompt: string; warnings: string[]; profileLabel?: string;
};
export type AssetBriefTask = {
  status: "queued" | "running" | "retrying" | "succeeded" | "failed";
  job: Job; result?: AssetDesignBrief; note?: string;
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
  imagePrompt?: string; videoPrompt?: string; prompt?: string;
};
export type ResplitPlan = {
  shots: ResplitShot[]; totalSeconds: number; warnings: string[]; profileLabel?: string; variantLabel?: string;
  narrativeAudit?: {
    dialogueSeconds: number; narrationSeconds: number; speechSeconds: number;
    speechCoveragePercent: number; dialogueCoveragePercent: number; narrationCoveragePercent: number;
    narrationSharePercent: number; narrationCount: number; silentShotCount: number;
  };
};
export type CodexResplitTask = {
  status: "queued" | "running" | "retrying" | "succeeded" | "failed";
  job: Job;
  plan?: ResplitPlan;
  options?: { minSeconds: number; maxSeconds: number; targetSeconds: number; narrativeEnhancement?: boolean };
  note?: string;
  error?: { code: string; message: string; detail?: string[] } | null;
};
export type CodexMountTask = {
  status: "queued" | "running" | "retrying" | "succeeded" | "failed";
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
  assemblyTitle: string; dramaTitle: string; episodeCode: string; episodeTitle: string;
};
export type AssemblySubtitleCue = {
  id: string; kind: "dialogue" | "narration"; speaker: string; text: string;
  startMs: number; endMs: number; shotId: string; shotCode: string;
};
export type AssemblySubtitleStyle = {
  fontName: string; fontSize: number; primaryColor: string; narrationColor: string;
  outlineColor: string; outlineWidth: number; marginBottom: number; maxCharsPerLine: number; showSpeaker: boolean;
};
export type AssemblySubtitleTrack = {
  id: string; assemblyId: string; sourceRenderId: string | null; alignmentMode: "structured" | "speech-aligned";
  status: "draft" | "queued" | "running" | "succeeded" | "failed"; progress: number | null;
  cues: AssemblySubtitleCue[]; style: AssemblySubtitleStyle; stale: boolean;
  sourceRenderCurrent: boolean; sourceRenderRepairable: boolean;
  files: { srt: boolean; ass: boolean; video: boolean };
  fileName: string | null;
  pinned: boolean; prioritizedAt: string | null;
  error: { code: string; message: string } | null;
  createdAt: string; updatedAt: string; startedAt: string | null; finishedAt: string | null;
};

export type AssemblySubtitleFeedItem = AssemblySubtitleTrack & {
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
  clips: AssemblyClip[];
  excludedShotIds: string[];
  excludedShots: { id: string; code: string; title: string }[];
  qc: AssemblyQcReport | null; renders: AssemblyRender[];
  canUndo: boolean;
  createdAt: string; updatedAt: string;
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
  dramas: () => call<{ dramas: Drama[] }>("GET", "/api/dramas"),
  createDrama: (title: string, aspectRatio?: string) =>
    call<{ drama: Drama }>("POST", "/api/dramas", { title, aspectRatio }),
  updateDrama: (id: string, patch: { title?: string; description?: string; aspectRatio?: string; faceGridEnabled?: boolean }) =>
    call<{ drama: Drama }>("PATCH", `/api/dramas/${id}`, patch),
  drama: (id: string) => call<{ drama: Drama; episodes: Episode[] }>("GET", `/api/dramas/${id}`),
  createEpisode: (dramaId: string, title: string) =>
    call<{ episode: Episode }>("POST", `/api/dramas/${dramaId}/episodes`, { title }),
  episode: (id: string) => call<{ episode: Episode; shots: Shot[] }>("GET", `/api/episodes/${id}`),
  episodePipeline: (id: string) =>
    call<{ pipeline: EpisodePipeline | null }>("GET", `/api/episodes/${id}/pipeline`),
  episodePipelinePreview: (id: string) =>
    call<{
      preview: {
        audit: NonNullable<EpisodePipeline["resumeAudit"]>;
        stage: EpisodePipeline["stage"];
        stageLabel: string;
        progress: number;
        message: string;
      };
    }>("GET", `/api/episodes/${id}/pipeline/preview`),
  startEpisodePipeline: (id: string, body: {
    textProfileId: string; imageProfileId: string; videoProfileId: string;
    jimengModel: "Seedance 2.0 mini" | "Seedance 2.5";
    minSeconds?: number; maxSeconds?: number; targetSeconds?: number;
    finishTarget?: "subtitled-final"; assemblyMode?: "safe-auto"; autoSubtitles?: true;
  }) => call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${id}/pipeline/start`, body),
  pauseEpisodePipeline: (id: string) =>
    call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${id}/pipeline/pause`),
  resumeEpisodePipeline: (id: string) =>
    call<{ pipeline: EpisodePipeline }>("POST", `/api/episodes/${id}/pipeline/resume`),
  updateEpisode: (id: string, patch: { title?: string; code?: string; ord?: number; synopsis?: string; sourceScript?: string }) =>
    call<{ episode: Episode }>("PATCH", `/api/episodes/${id}`, patch),
  createShot: (episodeId: string, title: string) =>
    call<{ shot: Shot }>("POST", `/api/episodes/${episodeId}/shots`, { title }),
  shot: (id: string) => call<{
    shot: Shot; assets: Asset[]; references: ShotReference[];
    assetRefs: ShotAssetRef[]; rejections: Rejection[]; jobs: Job[];
    dramaAspect: string; dramaTitle: string; dramaFaceGridEnabled: boolean;
  }>("GET", `/api/shots/${id}`),
  mountPreview: (episodeId: string, body: { profileId?: string } = {}) =>
    call<{ plan: EpisodeMountPlan }>("POST", `/api/episodes/${episodeId}/mount-assets/preview`, body),
  queueCodexMount: (episodeId: string, body: { profileId?: string }) =>
    call<{ job: Job }>("POST", `/api/episodes/${episodeId}/mount-assets/codex`, body),
  codexMountTask: (episodeId: string, jobId: string) =>
    call<CodexMountTask>("GET", `/api/episodes/${episodeId}/mount-assets/codex/${jobId}`),
  mountApply: (episodeId: string, plan: EpisodeMountPlan) =>
    call<{ result: { createdItems: number; addedRefs: number; createdUids: string[]; skipped: { shotCode: string; name: string; reason: string }[] } }>(
      "POST", `/api/episodes/${episodeId}/mount-assets/apply`, { plan },
    ),
  writePrompt: (shotId: string, target: "keyframe" | "video", profileId?: string, videoModel?: string, videoProfileId?: string) =>
    call<WrittenPrompt>("POST", `/api/shots/${shotId}/write-prompt`, { target, profileId, videoModel, videoProfileId }),
  queueCodexPrompt: (shotId: string, target: "keyframe" | "video", profileId?: string, videoModel?: string, videoProfileId?: string) =>
    call<{ job: Job }>("POST", `/api/shots/${shotId}/write-prompt/codex`, { target, profileId, videoModel, videoProfileId }),
  codexPromptTask: (shotId: string, jobId: string) =>
    call<CodexPromptTask>("GET", `/api/shots/${shotId}/write-prompt/codex/${jobId}`),
  addShotAssetRef: (shotId: string, body: { itemId: string; role: string }) =>
    call<{ ref: ShotAssetRef }>("POST", `/api/shots/${shotId}/asset-refs`, body),
  removeShotAssetRef: (shotId: string, refId: string) =>
    call<{ ok: boolean }>("DELETE", `/api/shots/${shotId}/asset-refs/${refId}`),
  updateShot: (id: string, patch: Partial<Shot>) => call<{ shot: Shot }>("PATCH", `/api/shots/${id}`, patch),
  generate: (shotId: string, body: { capability: string; profileId?: string; prompt?: string; options?: Record<string, unknown> }) =>
    call<{ job: Job; referencePacking?: ReferencePackingPreview }>("POST", `/api/shots/${shotId}/generate`, body),
  referencePacking: (shotId: string, capability: "image" | "video", profileId?: string, model?: string) => {
    const query = new URLSearchParams({ capability });
    if (profileId) query.set("profileId", profileId);
    if (model) query.set("model", model);
    return call<ReferencePackingResponse>("GET", `/api/shots/${shotId}/reference-packing?${query.toString()}`);
  },
  jobs: (targetId?: string, limit = 50, scope: "all" | "active" | "completed" = "all") => {
    const query = new URLSearchParams({ limit: String(limit) });
    if (targetId) query.set("targetId", targetId);
    if (scope !== "all") query.set("scope", scope);
    return call<{ jobs: Job[] }>("GET", `/api/jobs?${query.toString()}`);
  },
  job: (id: string) => call<{ job: Job }>("GET", `/api/jobs/${id}`),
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
  resumeJimengTask: (id: string) =>
    call<{ ok: boolean; task: JimengBrowserTask }>("POST", `/api/browser-automation/jimeng/tasks/${id}/resume`),
  cancelJimengTask: (id: string, reason?: string) =>
    call<{ ok: boolean; task: JimengBrowserTask; job: Job | null }>("POST", `/api/browser-automation/jimeng/tasks/${id}/cancel`, { reason }),
  selectAsset: (shotId: string, assetId: string) =>
    call<{ ok: boolean }>("POST", `/api/shots/${shotId}/assets/${assetId}/select`),
  rejectShotAsset: (shotId: string, assetId: string, reason: string) =>
    call<{ rejection: Rejection }>("POST", `/api/shots/${shotId}/assets/${assetId}/reject`, { reason }),
  profiles: () => call<{ profiles: Profile[] }>("GET", "/api/profiles"),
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
  uploadImage: async (file: File) => {
    const form = new FormData();
    form.set("file", file);
    const res = await fetch("/api/uploads", { method: "POST", body: form });
    const parsed = (await res.json()) as { ok?: boolean; asset?: Asset; error?: { message: string } };
    if (!res.ok || parsed.ok === false) throw new Error(parsed.error?.message ?? "上传失败");
    return parsed.asset!;
  },
  uploadShotVideo: async (shotId: string, file: File, select = true) => {
    const form = new FormData();
    form.set("file", file);
    form.set("select", select ? "true" : "false");
    const res = await fetch(`/api/shots/${shotId}/video-uploads`, { method: "POST", body: form });
    const parsed = (await res.json()) as { ok?: boolean; asset?: Asset; duplicate?: boolean; error?: { message: string } };
    if (!res.ok || parsed.ok === false) throw new Error(parsed.error?.message ?? "视频回传失败");
    return { asset: parsed.asset!, duplicate: Boolean(parsed.duplicate) };
  },
  references: (shotId: string) =>
    call<{ references: ShotReference[] }>("GET", `/api/shots/${shotId}/references`),
  addReference: (shotId: string, body: { assetId: string; role: string; label?: string }) =>
    call<{ reference: ShotReference }>("POST", `/api/shots/${shotId}/references`, body),
  removeReference: (shotId: string, refId: string) =>
    call<{ ok: boolean }>("DELETE", `/api/shots/${shotId}/references/${refId}`),
  resplitPreview: (episodeId: string, body: { minSeconds: number; maxSeconds: number; targetSeconds?: number; profileId?: string; narrativeEnhancement?: boolean }) =>
    call<{ plan: ResplitPlan; current: { shots: number; codes: string[] } }>(
      "POST", `/api/episodes/${episodeId}/resplit/preview`, body,
    ),
  queueCodexResplit: (episodeId: string, body: { minSeconds: number; maxSeconds: number; targetSeconds?: number; profileId?: string; narrativeEnhancement?: boolean }) =>
    call<{ job: Job }>("POST", `/api/episodes/${episodeId}/resplit/codex`, body),
  codexResplitTask: (episodeId: string, jobId: string) =>
    call<CodexResplitTask>("GET", `/api/episodes/${episodeId}/resplit/codex/${jobId}`),
  resplitApply: (episodeId: string, body: {
    minSeconds: number; maxSeconds: number; targetSeconds?: number;
    profileId?: string; narrativeEnhancement?: boolean; plan?: ResplitPlan; force?: boolean;
  }) =>
    call<
      | { applied: true; result: { created: number; removed: number; detachedAssets?: number }; shots: Shot[] }
      | { applied: false; blocked: ReplaceBlocked | null; message: string }
    >("POST", `/api/episodes/${episodeId}/resplit/apply`, body),
  profilesByCapability: (capability: string) =>
    call<{ profiles: Profile[] }>("GET", `/api/profiles?capability=${capability}`),
  assetItems: (dramaId: string, filter?: { kind?: string; category?: string; itemType?: string; status?: string }) => {
    const q = new URLSearchParams({ dramaId });
    if (filter?.kind) q.set("kind", filter.kind);
    if (filter?.category) q.set("category", filter.category);
    if (filter?.itemType) q.set("itemType", filter.itemType);
    if (filter?.status) q.set("status", filter.status);
    return call<{ items: AssetItem[] }>("GET", `/api/asset-items?${q}`);
  },
  assetItem: (id: string) =>
    call<{
      item: AssetItem; dependencies: AssetDependency[]; candidates: AssetCandidate[];
      rejections: Rejection[]; events: AssetEvent[];
      referencedBy: { shotId: string; code: string; title: string; role: string }[];
      generation: { ok: boolean; error?: string; references?: { role: string; path: string }[] };
      isolationBlock: string;
    }>("GET", `/api/asset-items/${id}`),
  createAssetItem: (body: Record<string, unknown>) =>
    call<{ item: AssetItem }>("POST", "/api/asset-items", body),
  updateAssetItem: (id: string, body: Record<string, unknown>) =>
    call<{ item: AssetItem }>("PATCH", `/api/asset-items/${id}`, body),
  deleteAssetItem: (id: string) => call<{ ok: boolean }>("DELETE", `/api/asset-items/${id}`),
  addDependency: (id: string, body: { dependsOnId: string; role?: string }) =>
    call<{ dependency: AssetDependency }>("POST", `/api/asset-items/${id}/dependencies`, body),
  removeDependency: (id: string, depId: string) =>
    call<{ ok: boolean }>("DELETE", `/api/asset-items/${id}/dependencies/${depId}`),
  generateAssetItem: (id: string, body: { profileId?: string }) =>
    call<{ job?: Job; avoidCount?: number; referenceCount?: number; referencePacking?: ReferencePackingPreview; error?: { message: string }; missing?: unknown[] }>(
      "POST", `/api/asset-items/${id}/generate`, body,
    ),
  designAssetBrief: (id: string, profileId?: string) =>
    call<
      | { mode: "immediate"; result: AssetDesignBrief }
      | { mode: "background"; job: Job }
    >("POST", `/api/asset-items/${id}/design-brief`, { profileId }),
  assetBriefTask: (id: string, jobId: string) =>
    call<AssetBriefTask>("GET", `/api/asset-items/${id}/design-brief/${jobId}`),
  approveAssetItem: (id: string, assetId: string) =>
    call<{ item: AssetItem }>("POST", `/api/asset-items/${id}/approve`, { assetId }),
  unapproveAssetItem: (id: string, reason: string) =>
    call<{ item: AssetItem }>("POST", `/api/asset-items/${id}/unapprove`, { reason }),
  rejectAssetItem: (id: string, assetId: string, reason: string) =>
    call<{ rejection: Rejection }>("POST", `/api/asset-items/${id}/reject`, { assetId, reason }),
  resolveRejection: (id: string, resolved: boolean) =>
    call<{ ok: boolean }>("PATCH", `/api/rejections/${id}`, { resolved }),
  deleteRejection: (id: string) => call<{ ok: boolean }>("DELETE", `/api/rejections/${id}`),
  assemblyCandidates: () => call<{ candidates: AssemblyCandidate[] }>("GET", "/api/assemblies/candidates"),
  assemblies: () => call<{ assemblies: AssemblySummary[] }>("GET", "/api/assemblies"),
  createAssembly: (episodeId: string) => call<{ assembly: AssemblyDetail }>("POST", "/api/assemblies", { episodeId }),
  assembly: (id: string) => call<{ assembly: AssemblyDetail }>("GET", `/api/assemblies/${id}`),
  saveAssembly: (id: string, body: { title?: string; clips?: AssemblyClip[]; excludedShotIds?: string[]; historyReason?: string }) =>
    call<{ assembly: AssemblyDetail }>("PATCH", `/api/assemblies/${id}`, body),
  removeAssemblyClipRange: (id: string, clipId: string, body: { startSourceMs: number; endSourceMs: number; confirmSpeech?: boolean }) =>
    call<{
      applied: boolean; requiresConfirmation: boolean; assembly?: AssemblyDetail;
      conflicts: AssemblySpeechConflict[]; removedDurationMs: number; mode?: "head" | "tail" | "middle";
    }>("POST", `/api/assemblies/${id}/clips/${clipId}/remove-range`, body),
  undoAssembly: (id: string) =>
    call<{ assembly: AssemblyDetail; undoneReason: string }>("POST", `/api/assemblies/${id}/undo`, {}),
  autoTrimAssembly: (id: string) => call<{ assembly: AssemblyDetail; changes: { clipId: string; reasons: string[] }[] }>("POST", `/api/assemblies/${id}/auto-trim`),
  resyncAssembly: (id: string) => call<{ assembly: AssemblyDetail }>("POST", `/api/assemblies/${id}/resync`),
  qcAssembly: (id: string) => call<{ report: AssemblyQcReport; assembly: AssemblyDetail }>("POST", `/api/assemblies/${id}/qc`),
  renderAssembly: (id: string) => call<{ render: AssemblyRender }>("POST", `/api/assemblies/${id}/render`),
  assemblyRenders: (id: string) => call<{ renders: AssemblyRender[] }>("GET", `/api/assemblies/${id}/renders`),
  assemblySubtitles: (id: string) => call<{ track: AssemblySubtitleTrack | null }>("GET", `/api/assemblies/${id}/subtitles`),
  assemblySubtitleFeed: (limit = 50) => call<{ tracks: AssemblySubtitleFeedItem[] }>("GET", `/api/assembly-subtitles?limit=${limit}`),
  generateAssemblySubtitles: (id: string, renderId?: string) =>
    call<{ track: AssemblySubtitleTrack }>("POST", `/api/assemblies/${id}/subtitles/generate`, { renderId }),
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
  assemblyRenderFeed: (limit = 50) => call<{ renders: AssemblyRenderFeedItem[] }>("GET", `/api/assembly-renders?limit=${limit}`),
  assemblyRender: (id: string) => call<{ render: AssemblyRender }>("GET", `/api/assembly-renders/${id}`),
  prioritizeAssemblyRender: (id: string, pinned: boolean) =>
    call<{ render: AssemblyRender }>("POST", `/api/assembly-renders/${id}/priority`, { pinned }),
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
