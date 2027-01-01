import { Hono, type Context } from "hono";
import { localTokenRequestAllowed, originAllowed, protectedApiPath, resolvePublicAccess, tokenMatches } from "./security/public-access.ts";
import { accounts, authRequired, bootstrapInvite, clearedSessionCookie, createSession, currentUser, isAuthWhitelisted, resolveRequestAuth, sessionCookie, SESSION_COOKIE_NAME, sessionTokenFrom, withRequestAuth, workspaceByKey } from "./auth/service.ts";
import { runInWorkspace } from "./db.ts";
import { authenticate, createInvite, publicUserView, registerWithInvite, revokeSession } from "./auth/accounts.ts";
import { adminOverview } from "./admin/overview.ts";
import { manualAssetRefConflict } from "./assets/asset-coverage-basis.ts";
import { withJobBusinessOwner, currentJobBusinessOwner, jobBusinessOwnerDisposition } from "./engine/job-business-owner.ts";
import { jimengPreparationIssue, installJimengKeyframeEligibility } from "./engine/jimeng-input-eligibility.ts";
import { listDurableTextInvocations, cancelDurableTextInvocation, authorizeDurableTextRetry } from "./engine/durable-invoke.ts";
import { readResultReceipt, reconcileResultOnce, resultReceiptVersion } from "./engine/result-receipts.ts";
import { currentPromptResult } from "./engine/prompt-result-handoff.ts";
import { listMediaWork } from "./runtime/media-work.ts";
import { mediaResourceSnapshot, mediaResourceDiagnostics } from "./runtime/media-resource-budget.ts";
import { listJimengTakeoverOwners } from "./providers/takeover-owner.ts";
import { automationRuntimeSnapshot, recordAutomationEvent } from "./pipeline/automation-observability.ts";
import { readExecutionMetrics, readCostSummary } from "./performance/statistics-reader.ts";
import { manualMutationTarget, beginManualIntervention, settleManualIntervention } from "./pipeline/manual-interventions.ts";
import { currentSafetyAdaptation, directHarmPresentationIssue, safetyPresentationGuard } from "./shots/image-safety-adaptation.ts";
import { annotateExisting, executeEpisodeImport, planEpisodeImport } from "./import/episode-import.ts";
import {
  buildSystemPrompt, buildUserPrompt, DIRECTOR_CONTEXT_CLOSE, DIRECTOR_CONTEXT_OPEN, directorContextVersionFor, extractJson,
  extractSourceCharacterNames, extractSourceGenericCharacterNames, RESPLIT_OUTPUT_SCHEMA,
  resplitEpisode, resplitSourceProblem, sourceDirectorContext, summarizeNarrative, validateResplitPlan,
  type ResplitOptions, type ResplitSource,
} from "./import/shot-resplit.ts";
import {
  buildEpisodeCognitionPlan, cognitionBriefForEpisode, getEpisodeCognitionPlan,
  listCharacterCognitionProfiles, listEpisodeFamiliarity,
} from "./cognition/character-cognition.ts";
import {
  addDependency, addRejection, approveAssetDesignBrief, approveAssetItem, assetPreparationWorkflow,
  checkAssetBriefForGeneration, checkDependenciesForGeneration,
  assetBriefFeedbackIssue, composeAssetDesignFeedback,
  composeAvoidBlock, composeGenerationPrompt, composeIsolationBlock, createAssetItem, deleteAssetItem, deleteRejection,
  stripAvoidBlock,
  getAssetItem, listAssetItems, listAssetsByItem, listDependencies, listRejections,
  listAssetEvents, markGenerating, referencingShots, removeDependency, setAssetStatus,
  setRejectionResolved, unapproveAssetItem, updateAssetItem,
} from "./assets/asset-items.ts";
import { readFile, stat, unlink } from "node:fs/promises";
import { assetContinuityLines, normalizeEntityName, readAssetContinuity, writeAssetContinuity } from "./assets/continuity-contract.ts";
import { listAssetSummaries, assetNavigation, AssetCursorError } from "./assets/asset-list.ts";
import { assetNavigationOverview, assetNavigationPage } from "./assets/asset-navigation.ts";
import { mediaResponse } from "./media/serve.ts";
import { thumbnail } from "./media/thumbnails.ts";
import { measureApi, performanceSnapshot } from "./performance/metrics.ts";
import { captureObservedProcess } from "./runtime/process-watchdog.ts";
import { FFPROBE_EXECUTABLE, inspectSystemTools } from "./system-tools.ts";
import { reconcileJimengPlatformFailure, cancelQueuedJob, cancelReservedJimengJob, completeJimengJobWithExistingAsset, createJob, getJob, getJobExecution, listJobs, prioritizeQueuedJob, retryRateLimitedCodexImageJob, tick } from "./engine/runner.ts";
import {
  isBackgroundAutomationEnabled,
  isDistributionAutomationEnabled,
  isJimengAutoTakeoverEnabled,
} from "./runtime.ts";
import {
  addShotAssetRef, listShotAssetRefs, removeShotAssetRef,
} from "./assets/shot-refs.ts";
import { hasVisibleCharacterMention } from "./assets/character-mentions.ts";
import {
  ASSET_BRIEF_OUTPUT_SCHEMA, ASSET_BRIEF_SYSTEM_PROMPT, parseAssetBriefOutput,
  prepareAssetBriefRequest, repairAssetBriefPrompt, writeAssetBrief,
} from "./assets/brief-writer.ts";
import {
  applyEpisodeMounting, buildEpisodeMountingPrompt, MOUNTING_OUTPUT_SCHEMA, MOUNTING_SYSTEM_PROMPT,
  planEpisodeMounting, planEpisodeMountingFromOutput, episodeMountingInputSignature,
} from "./assets/asset-mounting.ts";
import {
  createKeyframeRefineJob, detectPanelFromReasons, listKeyframeRefineCandidates, panelLabel, planKeyframeRefine,
  type KeyframePanelChoice,
} from "./shots/keyframe-refine.ts";
import { sanitizeStyleAgainstContract } from "./shots/style-guard.ts";
import { compactVideoSafety, recordVideoRepairScope, validVideoRepairScope, videoPromptReadiness, videoPromptStamp, videoSourceSignature, type VideoRepairScope } from "./shots/video-prompt-contract.ts";
import { withSceneBackgroundPrompt } from "./shots/scene-background.ts";
import { readPassedVideoPromptAudit, videoPromptAuditTask } from "./shots/video-prompt-audit.ts";
import { isExternalUploadedVideo, removeExternalUploadedVideo, VideoUploadRemovalError } from "./shots/video-upload-management.ts";
import {
  KEYFRAME_PROMPT_OUTPUT_SCHEMA, parseShotPromptOutput, prepareShotPromptRequest,
  keyframeSubtitleInstructionIssue, stripKeyframeSubtitleInstructions, stripManagedVideoPrompt,
  syncManualShotPrompt, VIDEO_PROMPT_OUTPUT_SCHEMA, writeShotPrompt, type PromptTarget,
} from "./shots/prompt-writer.ts";
import { askAssemblyAdvisor, directorEvidenceFile, listAssemblyAiMessages, runSafeAssemblyDirector } from "./assembly/advisor.ts";
import { panelsFromKeyframePrompt } from "./shots/keyframe-panels.ts";
import {
  applyRejectionAssetCooperation,
  applyRejectionRemediation,
  auditKeyframeRemediation,
  createRejectionAuditRetryJob,
  getRejectionRemediationCycle,
  listRejectionRemediationCycles,
  markRejectionRemediationApplied,
  parseRejectionAssetGaps,
  recordRejectionAudit,
  rejectionRemediationSuperseded,
  setRejectionRemediationStatus,
  startKeyframeRejectionRemediation,
  type RejectionAssetCooperation,
  type RejectionAudit,
} from "./shots/rejection-remediation.ts";
import {
  assemblyRenderDownloadName, autoTrimAssembly, createAssemblyFromEpisode, getAssembly, getAssemblyRender, listAssemblies,
  listAssemblyCandidates, listAssemblyRenderFeed, listAssemblyRenders, prioritizeQueuedAssemblyRender, queueAssemblyRender,
  applyDramaDefaultSpeed, deleteAssemblyClip, removeAssemblyClipRange, resyncAssembly, runQc, saveAssembly, splitAssemblyClip, undoAssemblyEdit, type AssemblyClip,
} from "./assembly/assembly.ts";
import {
  assemblySubtitleDownloadName, assemblySubtitleFile, prepareAssemblySubtitlePlayback, generateAssemblySubtitles, getAssemblySubtitleTrack,
  listAssemblySubtitleFeed, prioritizeQueuedAssemblySubtitle, queueAssemblySubtitleRender, saveAssemblySubtitles, syncCharacterLabelCues, type AssemblySubtitleCue, type AssemblySubtitleStyle,
} from "./assembly/subtitles.ts";
import {
  deleteCharacterLabel, ensureCharacterLabels, getCharacterLabel, listCharacterLabels, saveCharacterLabelBatch, upsertCharacterLabel, type CharacterLabelEdit,
} from "./assembly/character-labels.ts";
import {
  clearRecapSegment, listRecapSegments, queueRecapRender, RECAP_KINDS, type RecapKind,
} from "./assembly/recap.ts";
import { assemblyBgmInfo, assemblyBgmPath, assertBgmEditable, BgmError, uploadAssemblyBgm } from "./assembly/feature-bgm.ts";
import { withAssemblyStatusReads } from "./assembly/status-read-context.ts";
import { apiProcessPrioritySnapshot } from "./runtime/api-process-priority.ts";
import { rememberBgmVolumeDb } from "./assembly/bgm-preferences.ts";
import { assemblyBgmSettings, rememberUpscaleSoundtrackEdit } from "./assembly/upscale-soundtrack.ts";
import { clampBgmVolumeDb, DEFAULT_BGM_VOLUME_DB } from "./shared/bgm-volume.ts";
import { assemblyFeatureFile, assemblyUpscaleInfo, refreshAssemblyFeatureSoundtrack, exportLatestAssemblyFeature, setAssemblyDeliveryMode, uploadAssemblyUpscale, UpscaleError } from "./assembly/upscale.ts";
import { UpscaleAutoError, autoUpscaleStatus, cancelAutoUpscale, startAutoUpscale } from "./assembly/upscale-auto.ts";
import { acceptKeyframeBlock } from "./pipeline/episode-pipeline.ts";
import { resumeAwaitingAssemblyUpscale } from "./pipeline/episode-pipeline.ts";
import { dramaRecapTemplate, setDramaRecapTemplate, RecapTemplateError } from "./assembly/recap-template.ts";
import {
  buildImageReferenceContract,
  buildVideoCharacterIdentityNegative, planShotReferences,
  VIDEO_CHARACTER_DUPLICATION_NEGATIVE,
} from "./shots/reference-plan.ts";
import { getVideoIdentityQc, runVideoIdentityQc } from "./shots/video-identity-qc.ts";
import { getShotIdentityDecision, getShotIdentityHandoff, resolveShotIdentityDecision } from "./pipeline/identity-decisions.ts";
import {checkpointMessagePage} from "./pipeline/checkpoint-messages.ts";
import type { IdentityDecisionSubmission } from "./assets/human-entity-decisions.ts";
import { getKeyframeImageQc, keyframeContinuityPreview, keyframeQcAccepted, KeyframeManualReviewError,
  listKeyframeManualReviews, reviewKeyframeManually, runKeyframeImageQc } from "./shots/keyframe-image-qc.ts";
import { applyPropRemoval, inspectPropContinuity, planPropRemoval, propAssetPreparationIssue, propIntroductionIssues, propContinuityLedger, propContinuityApproval, setPropContinuityApproval, recordPreferredPropState, type PropPanel, type PropState } from "./shots/prop-continuity.ts";
import { lastPanelReference, sceneRelation, setSceneRelation, type SceneRelationMode } from "./shots/scene-continuity.ts";
import { applyFirstFrameToCandidate, firstFramePlan, setFirstFrameMode, type FirstFrameMode } from "./shots/keyframe-first-frame.ts";
import {
  automationModeForAssetItemId, automationModeForDramaId, automationModeForEpisodeId, automationModeForShotId,
  normalizeAutomationPreferences, patchAutomationPreferences, resolveAutomationMode, switchAutomationPreferences,
  workflowProfileForMode,
} from "./workflow/automation-mode.ts";
import { isLocalAgentMode, keyframeReviewProfileIdForMode, type AutomationMode } from "./shared/automation-mode.ts";
import { AUTOMATIC_IMAGE_LIMIT_KEY, parseAutomaticImageLimit } from "./shared/automatic-image-limit.ts";
import { planReferencePacking } from "./shots/reference-packer.ts";
import { inspectKeyframeReadiness } from "./shots/keyframe-readiness.ts";
import {
  addShotReference, createDrama, createEpisode, createShot, createShotAsset, createUploadedAsset,
  deleteShot, getAsset, getDrama,
  getEpisode, getShot, hasSelectedAsset, listAssets, listDramas, listEpisodes, listShotReferences, replaceEpisodeShots,
  listShots, preferredKeyframeShotIds, removeShotReference, selectAsset, selectedAssets, updateDrama, updateEpisode, updateShot,
} from "./domain.ts";
import {
  deleteDramaForManagement, deleteEpisodeForManagement, DramaManagementError, EpisodeManagementError,
  getDramaManagementImpact, getEpisodeManagementImpact, resetDramaForManagement, resetEpisodeForManagement,
} from "./episodes/episode-management.ts";
import { getReferenceHostConfig, probeReferenceHost, saveReferenceHostConfig } from "./reference-host.ts";
import { imageSize, sha256Hex } from "./providers/adapters/shared.ts";
import { ASSET_DIR, ensureProjectDirectories, fromJson, get, newId, projectAssetDir, run, withRequestReads } from "./db.ts";
import { writeFile, mkdir } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { buildShotMediaPath } from "./assets/shot-media-naming.ts";
import { getManualVideoEdit, listManualVideoEdits, ManualVideoEditError, queueManualVideoEdit } from "./shots/manual-video-edit.ts";
import { adapterConfigFields, getAdapter, listAdapters, validateProfile } from "./providers/adapters/index.ts";
import {
  collectJimengBrowserResult,
  collectJimengBrowserResultFile,
  cancelJimengBrowserTask,
  cancelQueuedJimengBrowserTask,
  claimJimengBrowserTask,
  prepareJimengBrowserTaskReferences,
  evaluateJimengConfirmation,
  getJimengBrowserTask,
  heartbeatJimengBrowserTask,
  isJimengLeaseActive,
  isJimengTaskQueuePending,
  JIMENG_BROWSER_MODELS,
  jimengVisibleModelKey,
  listJimengBrowserTasks,
  compareJimengAutomationQueue,
  normalizeJimengBrowserModel,
  pauseJimengBrowserTask,
  prioritizeJimengBrowserTask,
  releaseJimengBrowserTask,
  canManuallyResolveJimengTask,
  resetJimengBrowserTask,
  resumeJimengBrowserTask,
  updateJimengBrowserTask,
  verifyJimengLease,
  verifyJimengResultCallbackToken,
  type JimengAutomationCheckpoint,
  type JimengBrowserTaskState,
  type JimengWorkerSlot,
  type JimengGenerationSettingsAudit,
  type SubmissionAttempt,
  type BoundRecord,
  type ResultSource,
  validateJimengGenerationPatch,
  type JimengModelAudit,
  type JimengBrowserUploadAudit,
} from "./providers/adapters/jimeng-browser.ts";
import { isJimengVideoAdapter } from "./providers/adapters/dreamina-canvas-cli.ts";
import { clearProfileSecret, deleteProfile, getProfile, listProfiles, profileHealth, resolveProfile, resolveSecretValue, setProfileSecret, upsertProfile } from "./providers/registry.ts";
import type { Capability, ProviderProfile } from "./providers/types.ts";
import {
  cancelEpisodePipeline, getEpisodePipeline, getPipelineExecutionSnapshot, pauseEpisodePipeline, selectManualPipelineVideo, handBackManualIntervention,
  episodePlanningRunId, recordEpisodePlanningCompletion,
  keyframeInputSignature, manualKeyframeContinuationContext, previewEpisodePipelineResume, regenerateEpisodeVideos, regenerateDramaVideos, resetEpisodePipeline, resolveDirectorAdvice, resolveDirectorWarnings, resumeEpisodePipeline, resumeEpisodeShotPipelineWithQuiescence, retrySkippedKeyframe, startAssemblyAutomation, startEpisodePipeline, activeVideoRegenerationForShot,
  type EpisodePipelineConfig,
  type EpisodePipelineResumeOptions,
} from "./pipeline/episode-pipeline.ts";
import { getProjectDashboard } from "./projects/project-dashboard.ts";
import { manualKeyframeQcContext, manualKeyframeQcPending } from "./pipeline/manual-keyframe-qc.ts";
import {
  createDistributionTask, DISTRIBUTION_PLATFORMS, getDistributionTask, listDistributionCandidates,
  listDistributionChannels, listDistributionTasks, listDistributionTaskSummaries, transitionDistributionTask,
  updateDistributionChannel, updateDistributionTask, type DistributionPlatform,
} from "./distribution/distribution.ts";
import { distributionPoster, findBilibiliPosters, findKuaishouPoster } from "./distribution/posters.ts";
import { DISTRIBUTION_TASK_STATUSES, type DistributionTaskStatus } from "./distribution/status.ts";
import { JIMENG_UPLOAD_REPAIR_VERSION, JIMENG_SUBMISSION_REPAIR_VERSION } from "./shared/jimeng-recovery.ts";
import { resolveEpisodePacing } from "./shared/episode-pacing.ts";
import {
  deriveEpisodeCausalityPlan, getEpisodeCausality, reviseCausalitySegment, saveEpisodeCausalityPlan,
} from "./narrative/story-causality.ts";
import {
  saveSeriesBrief, seriesPromptContext, setDirectorMode,
} from "./narrative/series-director.ts";
import { getDirectorReadiness, getSeriesReadiness } from "./narrative/director-readiness.ts";
import { buildEpisodePrevisCanvas, saveEpisodePrevisManual } from "./previs/director-previs.ts";
import {
  buildAssemblyPrevisReview, compareAssemblyVersionDiff, listAssemblyVersionEntries, prepareLocalShotRepair,
} from "./assembly/previs-rework.ts";
import {
  compareBlindAudienceReview, createBlindAudienceReview, exportBlindAudiencePacket,
  getBlindAudienceReview, listEpisodeBlindReviews, submitBlindRetelling,
} from "./review/blind-audience.ts";

const CAPABILITIES: Capability[] = ["text", "image", "video", "voice"];

/**
 * 一部漫剧统一使用的画面比例。默认 3:4 竖屏——发布到短视频平台时
 * 上下要留出评论/点赞等功能区，纯粹 9:16 会被平台 UI 压掉内容。
 */
const ALLOWED_ASPECTS = ["3:4", "9:16", "1:1", "4:3", "16:9"];

installJimengKeyframeEligibility(assetId => {
  const qc = getKeyframeImageQc(assetId);
  return !qc || keyframeQcAccepted(qc);
});
// 本机页面（公网域名）播放视频时，直接找 127.0.0.1 的内核取文件：地址里带会话令牌，
// 因为 <video>/<img> 发不了自定义请求头，只能靠查询参数。
const MEDIA_PATH = /^\/api\/(?:assets\/[^/]+\/(?:file|thumbnail)|assembly-(?:renders|subtitles)\/[^/]+\/file|assemblies\/[^/]+\/(?:bgm\/file|recaps\/[^/]+\/file|director-evidence\/[^/]+\/[^/]+)|distribution\/(?:renders|tasks)\/[^/]+\/cover)$/u;
function isMediaPath(path: string): boolean {
  return MEDIA_PATH.test(String(path ?? "").split("?")[0]);
}

export const api = new Hono();

// 公网界面模式：页面托管在外部（如 Cloudflare Pages / Vercel），执行仍在本机内核。
// 只有配置了 KERNEL_PUBLIC_TOKEN 才启用；健康检查保持匿名，其余接口一律校验令牌。
const publicAccess = resolvePublicAccess();
if (publicAccess) {
  api.use("*", async (c, next) => {
    const origin = c.req.header("origin") ?? "";
    if (origin && !originAllowed(origin, publicAccess.origins)) {
      return c.json({ ok: false, error: { code: "ORIGIN_NOT_ALLOWED", message: "该页面来源未被允许访问本机内核" } }, 403);
    }
    if (origin) {
      c.header("access-control-allow-origin", origin);
      c.header("vary", "origin");
      c.header("access-control-allow-headers", "content-type,authorization,x-starforge-token,x-starforge-session,x-starforge-request-started-at");
      c.header("access-control-allow-methods", "GET,HEAD,POST,PATCH,PUT,DELETE,OPTIONS");
      c.header("access-control-max-age", "600");
    }
    if (c.req.method === "OPTIONS") return c.body(null, 204);
    // 本机子进程与已登录会话携带 x-starforge-session；传输令牌由会话层另行校验。
    const transportCookie = /(?:^|;\s*)starforge_token=([^;]+)/u.exec(c.req.header("cookie") ?? "")?.[1] ?? "";
    const querySession = isMediaPath(c.req.path) ? String(c.req.query("session") ?? "").trim() : "";
    const hasSession = Boolean(c.req.header("x-starforge-session") ?? querySession);
    if (!hasSession && protectedApiPath(c.req.path, c.req.method)
      && !tokenMatches({ authorization: c.req.header("authorization"), "x-starforge-token": c.req.header("x-starforge-token") ?? decodeURIComponent(transportCookie) }, publicAccess.token)) {
      return c.json({ ok: false, error: { code: "UNAUTHORIZED", message: "需要访问令牌；请在页面「连接设置」填入本机内核令牌" } }, 401);
    }
    await next();
  });
  // 本机直接打开页面时自动取令牌，避免本地界面被自己的鉴权挡住。
  // 只有 Host 是回环地址且没有外部 Origin 才返回；隧道域名访问一律 403。
  api.get("/local-token", c => {
    if (!localTokenRequestAllowed(c.req.header("host"), c.req.header("origin")))
      return c.json({ ok: false, error: { code: "LOCAL_TOKEN_DENIED", message: "只能在本机通过回环地址获取访问令牌" } }, 403);
    return c.json({ ok: true, token: publicAccess.token });
  });
  console.log("[内核] 公网界面模式已启用：健康检查匿名，其余接口需要令牌");
}

// 用户会话：x-starforge-session（公网页面）或 Authorization（本机直连）。
// 解析出身份后立刻切到该用户的工作区，后续所有 db 访问都在自己的工作区里。
api.use("*", async (c, next) => {
  const mediaQuerySession = isMediaPath(c.req.path) ? String(c.req.query("session") ?? "").trim() : "";
  const auth = resolveRequestAuth({
    authorization: c.req.header("authorization"),
    "x-starforge-token": c.req.header("x-starforge-token"),
    "x-starforge-session": c.req.header("x-starforge-session") ?? mediaQuerySession,
    cookie: c.req.header("cookie"),
    origin: c.req.header("origin"),
  });
  // 内部子进程（即梦接管等）可以声明自己服务的工作区；只接受 usr_ 形式的 key。
  const internalWorkspace = auth.kind === "system" ? c.req.header("x-starforge-workspace") : undefined;
  if (auth.kind === "anonymous" && !isAuthWhitelisted(c.req.path)) {
    return c.json({ ok: false, error: { code: "AUTH_REQUIRED", message: "请先登录后再操作" } }, 401);
  }
  if (internalWorkspace) {
    let workspace;
    try { workspace = workspaceByKey(internalWorkspace); }
    catch { return c.json({ ok: false, error: { code: "INVALID_WORKSPACE", message: "工作区标识无效" } }, 400); }
    await runInWorkspace(workspace, async () => { await next(); });
    return;
  }
  await withRequestAuth(auth, async () => { await next(); });
});

const loginFailures = new Map<string, { count: number; first: number }>();
function loginBlocked(key: string): boolean {
  const entry = loginFailures.get(key);
  if (!entry) return false;
  if (Date.now() - entry.first > 10 * 60_000) { loginFailures.delete(key); return false; }
  return entry.count >= 10;
}
function noteLoginFailure(key: string): void {
  const entry = loginFailures.get(key);
  if (!entry) loginFailures.set(key, { count: 1, first: Date.now() });
  else entry.count += 1;
}

api.get("/auth/status", (c) => {
  const db = accounts();
  const hasUsers = Number((db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n) > 0;
  const host = c.req.header("host") ?? "";
  const loopbackHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/iu.test(host);
  return c.json({ ok: true, requireAuth: authRequired(), hasUsers,
    bootstrapInvite: hasUsers || !loopbackHost ? null : bootstrapInvite() });
});

api.post("/auth/register", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { email?: string; password?: string; displayName?: string; invite?: string };
  try {
    const user = registerWithInvite(accounts(), { email: String(body.email ?? ""), password: String(body.password ?? ""),
      displayName: body.displayName, invite: String(body.invite ?? "") });
    const session = createSession(accounts(), user.id);
    c.header("set-cookie", sessionCookie(session.token, Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000)));
    return c.json({ ok: true, user: publicUserView(user), token: session.token, expiresAt: session.expiresAt }, 201);
  } catch (error) {
    const code = String((error as { code?: string }).code ?? "REGISTER_FAILED");
    const status = ["INVITE_INVALID", "INVITE_USED", "INVITE_EXPIRED", "EMAIL_TAKEN", "INVALID_CREDENTIALS"].includes(code) ? 400 : 500;
    return c.json({ ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } }, status);
  }
});

api.post("/auth/login", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { email?: string; password?: string };
  const email = String(body.email ?? "").trim().toLowerCase();
  const key = email + "|" + (c.req.header("x-forwarded-for") ?? "");
  if (loginBlocked(key)) return c.json({ ok: false, error: { code: "TOO_MANY_ATTEMPTS", message: "登录失败次数过多，请稍后再试" } }, 429);
  const user = authenticate(accounts(), email, String(body.password ?? ""));
  if (!user) { noteLoginFailure(key); return c.json({ ok: false, error: { code: "INVALID_LOGIN", message: "邮箱或密码不正确" } }, 401); }
  loginFailures.delete(key);
  const session = createSession(accounts(), user.id);
    c.header("set-cookie", sessionCookie(session.token, Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000)));
  return c.json({ ok: true, user: publicUserView(user), token: session.token, expiresAt: session.expiresAt });
});

// 管理后台：只有管理员能看全局账号与制作统计；接口只返回计数，不含内容正文。
api.get("/admin/overview", (c) => {
  const user = currentUser();
  if (!user || user.role !== "admin") {
    return c.json({ ok: false, error: { code: "ADMIN_ONLY", message: "只有管理员能查看管理后台" } }, 403);
  }
  return c.json(adminOverview());
});

api.get("/auth/me", (c) => {
  const user = currentUser();
  if (!user) return c.json({ ok: false, error: { code: "AUTH_REQUIRED", message: "未登录" } }, 401);
  // 老会话只有请求头、没有 cookie：这里补发，<video>/<img> 才能跟着带上身份
  const token = sessionTokenFrom({ "x-starforge-session": c.req.header("x-starforge-session"), cookie: c.req.header("cookie") });
  if (token && token !== process.env.KERNEL_PUBLIC_TOKEN?.trim()) {
    c.header("set-cookie", sessionCookie(token, 7 * 24 * 60 * 60));
  }
  return c.json({ ok: true, user: publicUserView(user) });
});

api.post("/auth/logout", (c) => {
  const token = sessionTokenFrom({ "x-starforge-session": c.req.header("x-starforge-session"),
    authorization: c.req.header("authorization"), cookie: c.req.header("cookie") });
  if (token && token !== process.env.KERNEL_PUBLIC_TOKEN?.trim()) revokeSession(accounts(), token);
  c.header("set-cookie", clearedSessionCookie());
  return c.json({ ok: true });
});

api.post("/auth/invites", async (c) => {
  const user = currentUser();
  if (!user || user.role !== "admin") return c.json({ ok: false, error: { code: "ADMIN_ONLY", message: "只有管理员能生成邀请码" } }, 403);
  const body = (await c.req.json().catch(() => ({}))) as { role?: "admin" | "member"; expiresInDays?: number };
  const days = Math.min(90, Math.max(1, Number(body.expiresInDays ?? 7)));
  const code = createInvite(accounts(), { role: body.role === "admin" ? "admin" : "member", createdBy: user.id,
    expiresAt: new Date(Date.now() + days * 24 * 60 * 60_000).toISOString() });
  return c.json({ ok: true, invite: { code, role: body.role === "admin" ? "admin" : "member", expiresInDays: days } }, 201);
});

api.get("/auth/invites", (c) => {
  const user = currentUser();
  if (!user || user.role !== "admin") return c.json({ ok: false, error: { code: "ADMIN_ONLY", message: "只有管理员能查看邀请码" } }, 403);
  const rows = accounts().prepare("SELECT code, role, created_at, used_by, used_at, expires_at FROM invites ORDER BY created_at DESC LIMIT 100").all();
  return c.json({ ok: true, invites: rows });
});
api.use("*", (c, next) => {
  const pipelineId = c.req.header("x-kernel-pipeline-id"), runId = c.req.header("x-kernel-pipeline-run");
  if (c.req.method === "GET" || c.req.method === "HEAD" || (!pipelineId && !runId)) return next();
  if (!pipelineId || !runId || pipelineId.length > 100 || runId.length > 100)
    return fail(c as never, 400, "PIPELINE_OWNER_INVALID", "流水线业务归属标记无效");
  const owner = { pipelineId, runId, shotNodeId: c.req.header("x-kernel-shot-node-id") };
  if (jobBusinessOwnerDisposition(owner) !== "runnable")
    return fail(c as never, 409, "PIPELINE_OWNER_NOT_RUNNING", "原流水线已暂停、取消或换轮次；本次迟到操作未执行");
  return withJobBusinessOwner(owner, next);
});
api.use("*", async (c, next) => {
  if (currentJobBusinessOwner() || !["POST", "PATCH", "PUT", "DELETE"].includes(c.req.method)) return next();
  const path = c.req.path.replace(/^\/api(?=\/)/u, "");
  let body: Record<string, unknown> = {};
  // Only root creation/upload routes need a body to identify ownership. Hono
  // caches parsed bodies, so downstream handlers receive the same original data.
  if (path === "/assemblies" || path === "/asset-items") body = await c.req.json().catch(() => ({}));
  if (path === "/uploads") body = await c.req.parseBody().catch(() => ({}));
  let target = manualMutationTarget(c.req.method, path, body && typeof body === "object" ? body : {});
  const resume = /^\/episodes\/([^/]+)\/pipeline\/(start|resume)$/u.exec(path);
  if (resume && get("SELECT id FROM episode_pipelines WHERE episode_id=? AND status IN ('paused','attention','cancelled')", resume[1]!))
    target = { type: "episode", id: resume[1]! }; // Repeated Start is really Resume, not a fresh run.
  if (target?.type === "jimeng-task") {
    const task = getJimengBrowserTask(target.id);
    if (task && c.req.method === "PATCH") {
      const transport = await c.req.json().catch(() => ({}));
      if (verifyJimengLease(task, typeof transport?.leaseToken === "string" ? transport.leaseToken : "")) return next();
    }
    target = task ? { type: "job", id: task.jobId } : undefined;
  }
  const tail = path.split("/").at(-1) ?? "";
  const action = `${c.req.method}:${target?.type ?? "unknown"}:${/^[a-z][a-z-]{0,60}$/u.test(tail) ? tail : "edit"}`;
  const receipt = target ? beginManualIntervention(target, action, { resumeCancelled: Boolean(resume) }) : undefined;
  try { await next(); settleManualIntervention(receipt, c.res.ok); if (c.res.ok) handBackManualIntervention(receipt); }
  catch (error) { settleManualIntervention(receipt, false); throw error; }
});
api.use("/episodes/:id/pipeline/*", async (c, next) => {
  await next();
  if (c.req.method !== "POST" || !c.res.ok || currentJobBusinessOwner()) return;
  const action = c.req.path.split("/").at(-1);
  const kinds = { start: "manual-start", "start-assembly": "manual-start", resume: "manual-resume", pause: "manual-pause", cancel: "manual-cancel" } as const;
  const kind = kinds[action as keyof typeof kinds];
  const pipeline = kind ? getEpisodePipeline(c.req.param("id")!, true) : null;
  if (kind && pipeline) recordAutomationEvent({ episodeId: pipeline.episodeId, runId: pipeline.runId, kind,
    detail: { stage: pipeline.stage, status: pipeline.status } });
});

// Audit links are aliases of the writer, not a second result workflow. Validate
// both targets before sharing its receipt or the advancing command's single-flight.
function promptResultExecution(jobId: string, shotId: string) {
  const requested = getJobExecution(jobId);
  if (!requested || requested.job.targetType !== "shot" || requested.job.targetId !== shotId) return;
  const parentId = requested.request.options?.videoPromptAuditParentJobId;
  if (!parentId) return requested;
  if (requested.request.options?.taskRole !== "video-prompt-audit" || typeof parentId !== "string") return;
  const parent = getJobExecution(parentId);
  return parent?.job.targetType === "shot" && parent.job.targetId === shotId
    && parent.request.options?.promptTarget === "video" ? parent : undefined;
}

for (const path of ["/shots/:id/write-prompt/codex/:jobId", "/asset-items/:id/design-brief/:jobId",
  "/episodes/:id/mount-assets/codex/:jobId", "/episodes/:id/resplit/codex/:jobId"]) {
  const expectedType = path.startsWith("/asset-items/") ? "asset-item" : path.startsWith("/episodes/") ? "episode" : "shot";
  const taskRole = path.includes("/mount-assets/") ? "asset-mount" : path.includes("/resplit/") ? "episode-resplit" : undefined;
  const promptResult = path.startsWith("/shots/");
  const resultJob = (jobId: string, targetId: string) => promptResult
    ? promptResultExecution(jobId, targetId)?.job : getJob(jobId);
  const matchesTaskRole = (jobId: string) => {
    if (!taskRole) return true;
    const stored = getJobExecution(jobId), options = stored?.request.options;
    if (stored?.job.adapter !== "codex-agent" && stored?.job.adapter !== "antigravity-agent" || stored.job.capability !== "text") return false;
    if (options?.taskRole) return options.taskRole === taskRole;
    // Old jobs predate taskRole, but their distinct structured options still prove the workflow.
    return taskRole === "asset-mount" ? options?.mountingAttempt !== undefined : options?.resplit !== undefined;
  };
  api.use(path, async (c, next) => {
    if (c.req.method !== "POST") return next();
    const job = resultJob(c.req.param("jobId")!, c.req.param("id")!);
    if (!job || job.targetType !== expectedType || job.targetId !== c.req.param("id") || !matchesTaskRole(job.id))
      return fail(c as never, 404, "JOB_NOT_FOUND", "该对象的任务不存在");
    if (taskRole && ["queued", "running", "cancelled", "failed"].includes(job.status))
      return c.json({ ok: true, status: job.status, job, error: job.error });
    return reconcileResultOnce(job.id, async () => { await next(); return c.res; });
  });
  api.get(path, (c) => {
    const job = resultJob(c.req.param("jobId")!, c.req.param("id")!);
    if (!job || job.targetType !== expectedType || job.targetId !== c.req.param("id") || !matchesTaskRole(job.id))
      return fail(c as never, 404, "JOB_NOT_FOUND", "该对象的任务不存在");
    if (["queued", "running", "cancelled", "failed"].includes(job.status))
      return c.json({ ok: true, status: job.status, job, error: job.error });
    let receipt = readResultReceipt(job.id);
    if (promptResult) {
      const options = getJobExecution(job.id)?.request.options as CodexPromptJobOptions | undefined;
      if (!receipt && options?.remediationCycleId) {
        const cycle = getRejectionRemediationCycle(options.remediationCycleId), shot = getShot(job.targetId);
        if (cycle && ["ready", "applied"].includes(cycle.status)) {
          const parsed = job.output?.kind === "text" ? parseShotPromptOutput(job.targetId, "keyframe", job.output.text ?? "", job.profileLabel,
            undefined, undefined, options.keyframeQcFeedbackBlock) : undefined;
          if (cycle.jobId === job.id && !rejectionRemediationSuperseded(cycle) && parsed?.ok
            && (shot?.keyframePrompt === parsed.result.prompt || (shot && cycle.audit.checkedAt && shot.updatedAt <= cycle.audit.checkedAt
              && cycle.audit.promptSha256 === sha256Hex(parsed.result.prompt))))
            return c.json({ ok: true, status: "succeeded", target: "keyframe", job, result: parsed.result, remediation: cycle });
          return c.json({ ok: true, status: "stale", job, note: "原审计已完成并保留，当前输入或成果已更新，无需手动重新交接旧结果。" });
        }
      }
      if (!receipt && options?.promptRevision && !options.remediationCycleId && !currentPromptResult(job.id))
        return c.json({ ok: true, status: "stale", job, note: "这是历史提示词结果，当前输入或任务已更新；无需处理或重新交接。" });
      if (!receipt && options?.promptRevision && options.promptTarget === "keyframe" && !options.remediationCycleId) {
        const raw = get<{ response_json: string }>("SELECT response_json FROM job_result_receipts WHERE job_id=?", job.id);
        const completed = fromJson<{ status?: string; job?: { output?: unknown }; error?: unknown }>(raw?.response_json, {});
        if (JSON.stringify(completed.job?.output) === JSON.stringify(job.output)) {
          if (completed.status === "failed") return c.json({ ok: true, status: "failed", target: "keyframe", job, error: completed.error });
          if (completed.status === "succeeded" && job.output?.kind === "text") {
            const parsed = parseShotPromptOutput(job.targetId, "keyframe", job.output.text ?? "", job.profileLabel,
              undefined, undefined, options.keyframeQcFeedbackBlock);
            if (parsed.ok) return c.json({ ok: true, status: "succeeded", target: "keyframe", job, result: parsed.result });
          }
        }
      }
      // A passed manual candidate is a read result, not permission to save or
      // generate. Recover it even when the last command receipt said running.
      if (options?.promptTarget === "video" && options.videoFeedbackAudit && job.output?.kind === "text") {
        const parsed = parseShotPromptOutput(job.targetId, "video", job.output.text ?? "", job.profileLabel,
          options.videoReferenceManifest, options.videoPromptModel, undefined, options.videoSourceSignature);
        if (parsed.ok && readPassedVideoPromptAudit(job.id, job.targetId, parsed.result.prompt, job.profileId))
          return c.json({ ok: true, status: "succeeded", target: "video", job, result: parsed.result });
        // Profile or child audit changes can invalidate a pass without changing
        // the writer/shot receipt version. Do not fall back to that old success.
        if (receipt?.status === "succeeded") receipt = undefined;
      }
    }
    return c.json(receipt ?? { ok: true, status: "pending", job, needsReconciliation: true,
      note: "结果尚未推进；只读查询不会启动审核、批准或创建新任务。" });
  });
}
api.use("*", async (c, next) => {
  await measureApi(`${c.req.method} ${c.req.path}`, () => ["GET", "HEAD"].includes(c.req.method) ? withRequestReads(next) : next(),
    c.req.header("x-starforge-request-started-at"));
});
api.get("/diagnostics/performance", c => c.json({ok:true,...performanceSnapshot()}));

// 本地开发：允许 Vite dev server 跨端口访问
api.use("*", async (c, next) => {
  const origin = c.req.header("origin") ?? "";
  const localOrigin = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
  const jimengResultCallback = origin === "https://jimeng.jianying.com"
    && c.req.path.includes("/browser-automation/jimeng/tasks/")
    && c.req.path.endsWith("/result-callback");
  if (localOrigin || jimengResultCallback) {
    c.header("Access-Control-Allow-Origin", origin);
    c.header("Access-Control-Allow-Headers", "content-type,x-starforge-request-started-at");
    c.header("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  }
  if (c.req.method === "OPTIONS") return c.body(null, 204);
  await next();
});

function fail(c: never, status: number, code: string, message: string) {
  return Response.json({ ok: false, error: { code, message } }, { status }) as never;
}

async function probeUploadedVideo(filePath: string): Promise<{
  ok: boolean;
  width?: number;
  height?: number;
  durationMs?: number;
  error?: string;
}> {
  let result: { stdout: string; stderr: string };
  try { result = await captureObservedProcess(
    FFPROBE_EXECUTABLE,
    [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=codec_type,width,height:format=duration",
      "-of", "json",
      filePath,
    ],
    { timeoutMs: 30_000 },
  ); } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  try {
    const parsed = JSON.parse(result.stdout || "{}") as {
      streams?: { codec_type?: string; width?: number; height?: number }[];
      format?: { duration?: string };
    };
    const stream = parsed.streams?.find((item) => item.codec_type === "video") ?? parsed.streams?.[0];
    const width = Number(stream?.width ?? 0);
    const height = Number(stream?.height ?? 0);
    const durationSeconds = Number(parsed.format?.duration ?? 0);
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
      return { ok: false, error: "文件中没有可读取的视频画面" };
    }
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
      return { ok: false, error: "无法读取视频时长" };
    }
    return { ok: true, width, height, durationMs: Math.round(durationSeconds * 1000) };
  } catch {
    return { ok: false, error: "ffprobe 返回了无法解析的视频信息" };
  }
}

/** 视频必须支持 HTTP Range，否则浏览器修改 currentTime 后无法取得目标帧。 */
async function serveMediaRange(c: Context, filePath: string, mime: string, downloadName?: string): Promise<Response> {
  return mediaResponse(c.req.raw, filePath, mime, downloadName);
}

const LOCAL_DOWNLOAD_ONLY_MESSAGE =
  "成品下载必须走执行机本机直连。当前请求仍经过公网；请刷新页面让下载链接改走本机（或直接打开 http://127.0.0.1:8788）。";

/** Keep finished-file downloads off the public server/tunnel path. Inline media previews stay available. */
function publicDownloadDenied(c: Context, downloadRequested: boolean): Response | null {
  if (!downloadRequested) return null;
  // In-process api.request() tests have no Host header; their absolute URL
  // still carries localhost. Real server requests get the same host from
  // both the URL and Host header.
  let host = c.req.header("host") ?? "";
  try { host = new URL(c.req.url).host || host; } catch { /* use Host header fallback */ }
  if (localTokenRequestAllowed(host, c.req.header("origin"))) return null;
  // Downloads initiated from the public page now navigate to a localhost media
  // URL (the session is in the query for media paths). A browser may send the
  // public Origin on that navigation; the loopback host plus the kernel's own
  // session check is the boundary. Never allow a non-loopback request here.
  if (localTokenRequestAllowed(host, "")) return null;
  return c.json({ ok: false, error: { code: "LOCAL_DOWNLOAD_ONLY", message: LOCAL_DOWNLOAD_ONLY_MESSAGE } }, 403);
}

const systemTools = inspectSystemTools();

api.get("/health", (c) => c.json({
  ok: true,
  at: new Date().toISOString(),
  processPriority: apiProcessPrioritySnapshot(),
  runtime: {
    backgroundAutomationEnabled: isBackgroundAutomationEnabled(),
    distributionAutomationEnabled: isDistributionAutomationEnabled(),
    jimengAutoTakeoverEnabled: isJimengAutoTakeoverEnabled(),
    pipelineContinuousRepairEnabled: process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR === "1",
    distributionRequiresDeliveryReceipt: process.env.KERNEL_DELIVERY_RECEIPT_REQUIRED === "1",
  },
  systemTools,
}));

// ── 适配器与组合 ──────────────────────────────────────────────────
api.get("/adapters", (c) =>
  c.json({
    ok: true,
    adapters: listAdapters().map((a) => ({
      id: a.id, label: a.label, capability: a.capability, execution: a.execution,
    })),
  }),
);

api.get("/profiles", (c) => {
  const capability = c.req.query("capability") as Capability | undefined;
  if (capability && !CAPABILITIES.includes(capability)) {
    return fail(c as never, 400, "INVALID_CAPABILITY", `能力域只能是 ${CAPABILITIES.join(" / ")}`);
  }
  // 注意：绝不回传密钥原值，只回传是否已设置与掩码
  const profiles = listProfiles(capability).map((p) => ({
    ...p,
    health: profileHealth(p),
    configFields: adapterConfigFields(p.adapter),
    modelSuggestions: getAdapter(p.adapter)?.modelSuggestions ?? [],
  }));
  return c.json({ ok: true, profiles });
});

api.post("/profiles", async (c) => {
  const body = (await c.req.json().catch(() => null)) as (Partial<ProviderProfile> & {
    label?: string; capability?: Capability; adapter?: string;
  }) | null;
  if (!body?.label || !body.capability || !body.adapter) {
    return fail(c as never, 400, "INVALID_BODY", "需要 label、capability、adapter");
  }
  const check = validateProfile({
    adapter: body.adapter, capability: body.capability,
    transfer: body.transfer ?? { dataClasses: [], payloadShape: "json-inline" },
    secretRef: body.secretRef, config: body.config ?? {},
  });
  const saved = upsertProfile(body as never);
  return c.json({ ok: true, profile: saved, health: profileHealth(saved), validation: check }, 201);
});

api.patch("/profiles/:id", async (c) => {
  const id = c.req.param("id");
  const existing = getProfile(id);
  if (!existing) return fail(c as never, 404, "PROFILE_NOT_FOUND", "组合不存在");
  const body = (await c.req.json().catch(() => ({}))) as Partial<ProviderProfile>;
  const saved = upsertProfile({ ...existing, ...body, id });
  return c.json({ ok: true, profile: saved, health: profileHealth(saved) });
});

api.delete("/profiles/:id", (c) => {
  const id = c.req.param("id");
  const profile = getProfile(id);
  if (!profile) return fail(c as never, 404, "PROFILE_NOT_FOUND", "配置方案不存在或已经删除");
  const deleted = deleteProfile(id);
  if (!deleted) return fail(c as never, 409, "PROFILE_DELETE_FAILED", "配置方案未能删除，请刷新后重试");
  return c.json({ ok: true, deleted: { id: profile.id, label: profile.label } });
});

api.get("/profiles/:id/validate", (c) => {
  const profile = getProfile(c.req.param("id"));
  if (!profile) return fail(c as never, 404, "PROFILE_NOT_FOUND", "组合不存在");
  return c.json({ ok: true, health: profileHealth(profile) });
});

/**
 * 测试连接：用界面上当前填的地址与密钥做一次只读探测，并尽量取回模型列表。
 * 密钥优先级：请求里带的 → 该组合已存的 → 环境变量。不会写入数据库，也不产生计费。
 */
api.post("/profiles/test-connection", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    adapter?: string;
    capability?: string;
    config?: Record<string, unknown>;
    secret?: string;
    profileId?: string;
  };
  if (!body.adapter) return fail(c as never, 400, "INVALID_BODY", "缺少 adapter");
  const adapter = getAdapter(body.adapter);
  if (!adapter) return fail(c as never, 404, "ADAPTER_NOT_FOUND", `未知适配器 ${body.adapter}`);
  if (!adapter.testConnection) {
    return c.json({ ok: true, result: { ok: false, models: [], note: "该适配器不支持连通性测试" } });
  }

  const base = body.profileId ? getProfile(body.profileId) : undefined;
  const secret =
    (body.secret ?? "").trim() ||
    (base ? resolveSecretValue(base) : "") ||
    undefined;

  const profile: ProviderProfile = {
    id: base?.id ?? "probe",
    label: base?.label ?? "测试",
    capability: (body.capability as ProviderProfile["capability"]) ?? adapter.capability,
    adapter: adapter.id,
    enabled: true,
    priority: 0,
    config: { ...(base?.config ?? {}), ...(body.config ?? {}) },
    secretRef: base?.secretRef,
    transfer: base?.transfer ?? { dataClasses: [], payloadShape: "json-inline" },
    features: base?.features ?? {},
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const result = await adapter.testConnection({
      profile,
      secret,
      dataDir: "",
      fetch,
      signal: controller.signal,
      log: () => {},
    });
    if (!result.ok) {
      return c.json({
        ok: true,
        result: {
          ok: false,
          models: [],
          suggestions: adapter.modelSuggestions ?? [],
          error: result.error,
        },
      });
    }
    return c.json({
      ok: true,
      result: {
        ok: true,
        models: result.output.models,
        note: result.output.note,
        suggestions: adapter.modelSuggestions ?? [],
      },
    });
  } finally {
    clearTimeout(timer);
  }
});
/** 界面里填写密钥：只进本地库，接口永不回传原值 */
api.put("/profiles/:id/secret", async (c) => {
  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as { value?: string };
  const value = (body.value ?? "").trim();
  if (!value) return fail(c as never, 400, "SECRET_EMPTY", "密钥不能为空；要清除请用删除接口");
  if (!setProfileSecret(id, value)) return fail(c as never, 404, "PROFILE_NOT_FOUND", "组合不存在");
  const profile = getProfile(id)!;
  return c.json({ ok: true, health: profileHealth(profile) });
});

api.delete("/profiles/:id/secret", (c) => {
  const id = c.req.param("id");
  if (!clearProfileSecret(id)) return fail(c as never, 404, "PROFILE_NOT_FOUND", "组合不存在");
  const profile = getProfile(id)!;
  return c.json({ ok: true, health: profileHealth(profile) });
});

// ── 漫剧 / 剧集 / 分镜 ────────────────────────────────────────────
api.get("/dramas", (c) => c.json({ ok: true, dramas: listDramas() }));

api.post("/dramas", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    title?: string; description?: string; aspectRatio?: string; faceGridEnabled?: boolean;
    enginePreferences?: Record<string, string>; productionContract?: unknown;
    templateDramaId?: string; copyEnginePreferences?: boolean;
  };
  if (!body.title?.trim()) return fail(c as never, 400, "TITLE_REQUIRED", "请填写漫剧标题");
  if (body.aspectRatio && !ALLOWED_ASPECTS.includes(body.aspectRatio)) {
    return fail(c as never, 400, "INVALID_ASPECT", `画面比例只能是 ${ALLOWED_ASPECTS.join(" / ")}`);
  }
  const template = body.templateDramaId ? getDrama(body.templateDramaId) : undefined;
  if (body.templateDramaId && !template) {
    return fail(c as never, 404, "TEMPLATE_NOT_FOUND", "作为模板的项目不存在");
  }
  return c.json({
    ok: true,
    drama: createDrama({
      title: body.title.trim(),
      description: body.description,
      aspectRatio: body.aspectRatio,
      faceGridEnabled: body.faceGridEnabled,
      enginePreferences: normalizeAutomationPreferences(body.enginePreferences ?? (body.copyEnginePreferences !== false ? template?.enginePreferences : undefined)),
      productionContract: body.productionContract ?? template?.productionContract,
      templateSourceDramaId: template?.id ?? null,
    }),
  }, 201);
});

function episodeSummary(episode: NonNullable<ReturnType<typeof getEpisode>>) {
  const { synopsis, sourceScript, ...summary } = episode;
  return summary;
}

api.get("/dramas/:id", (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  return c.json({ ok: true, drama, episodes: listEpisodes(drama.id).map(episodeSummary) });
});

api.get("/dramas/:id/dashboard", (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  return c.json({ ok: true, dashboard: getProjectDashboard(drama.id) });
});

api.patch("/dramas/:id", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    title?: string; description?: string; aspectRatio?: string; faceGridEnabled?: boolean;
    enginePreferences?: Record<string, string>; productionContract?: unknown;
  };
  if (body.aspectRatio && !ALLOWED_ASPECTS.includes(body.aspectRatio)) {
    return fail(c as never, 400, "INVALID_ASPECT", `画面比例只能是 ${ALLOWED_ASPECTS.join(" / ")}`);
  }
  const dramaId = c.req.param("id");
  const before = getDrama(dramaId)?.productionContract.pacing.defaultAssemblySpeed;
  const updated = updateDrama(dramaId, body.enginePreferences ? { ...body, enginePreferences: normalizeAutomationPreferences(body.enginePreferences) } : body);
  if (!updated) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  const after = updated.productionContract.pacing.defaultAssemblySpeed;
  // 剧集默认倍速改了就同步"还没被手工改过速度"的总装，避免老剧集仍按旧倍速出片。
  const syncedAssemblies = Number.isFinite(before) && Number.isFinite(after) && before !== after
    ? applyDramaDefaultSpeed(dramaId, Number(before), Number(after))
    : [];
  return c.json({ ok: true, drama: updated, syncedAssemblies });
});

api.patch("/dramas/:id/automation-mode", async (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  const body = (await c.req.json().catch(() => ({}))) as { mode?: AutomationMode };
  if (body.mode !== "codex" && body.mode !== "deepseek" && body.mode !== "gemini") {
    return fail(c as never, 400, "AUTOMATION_MODE_INVALID", "运行模式只能是 codex、deepseek 或 gemini");
  }
  const updated = updateDrama(drama.id, {
    enginePreferences: switchAutomationPreferences(drama.enginePreferences, body.mode),
  });
  return c.json({ ok: true, drama: updated });
});

api.get("/dramas/:id/recap-template", (c) => {
  try { return c.json({ ok: true, template: dramaRecapTemplate(c.req.param("id")) }); }
  catch (error) {
    if (error instanceof RecapTemplateError) return fail(c as never, error.status, error.code, error.message);
    throw error;
  }
});
api.patch("/dramas/:id/recap-template", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { templateId?: unknown };
  try { return c.json({ ok: true, ...setDramaRecapTemplate(c.req.param("id"), body?.templateId) }); }
  catch (error) {
    if (error instanceof RecapTemplateError) return fail(c as never, error.status, error.code, error.message);
    throw error;
  }
});

api.patch("/dramas/:id/engine-preferences", async (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  const body = (await c.req.json().catch(() => ({}))) as { patch?: Record<string, string> };
  if (!body.patch || typeof body.patch !== "object" || Array.isArray(body.patch)) {
    return fail(c as never, 400, "ENGINE_PREFERENCES_PATCH_REQUIRED", "请提供要更新的引擎偏好");
  }
  const cleanPatch = Object.fromEntries(
    Object.entries(body.patch).filter(([key, value]) => key.trim() && typeof value === "string"),
  );
  if (AUTOMATIC_IMAGE_LIMIT_KEY in body.patch && (typeof body.patch[AUTOMATIC_IMAGE_LIMIT_KEY] !== "string"
    || parseAutomaticImageLimit(body.patch[AUTOMATIC_IMAGE_LIMIT_KEY]) === undefined))
    return fail(c as never, 400, "AUTOMATIC_IMAGE_LIMIT_INVALID", "自动生图上限必须是 1–12 的整数（含首次生图）");
  const updated = updateDrama(drama.id, {
    enginePreferences: patchAutomationPreferences(drama.enginePreferences, cleanPatch),
  });
  return c.json({ ok: true, drama: updated });
});

api.get("/dramas/:id/management-impact", (c) => {
  const impact = getDramaManagementImpact(c.req.param("id"));
  if (!impact) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  return c.json({ ok: true, impact });
});

api.post("/dramas/:id/management-reset", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { confirmTitle?: string };
  try {
    return c.json({ ok: true, result: resetDramaForManagement(c.req.param("id"), body.confirmTitle ?? "") });
  } catch (error) {
    if (!(error instanceof DramaManagementError)) throw error;
    const status = error.code === "DRAMA_NOT_FOUND" ? 404 : error.code === "DRAMA_MANAGEMENT_BLOCKED" ? 409 : 400;
    return fail(c as never, status, error.code, error.message);
  }
});

api.delete("/dramas/:id", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { confirmTitle?: string };
  try {
    return c.json({ ok: true, result: deleteDramaForManagement(c.req.param("id"), body.confirmTitle ?? "") });
  } catch (error) {
    if (!(error instanceof DramaManagementError)) throw error;
    const status = error.code === "DRAMA_NOT_FOUND" ? 404 : error.code === "DRAMA_MANAGEMENT_BLOCKED" ? 409 : 400;
    return fail(c as never, status, error.code, error.message);
  }
});

api.get("/dramas/:id/episodes", (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  return c.json({ ok: true, episodes: listEpisodes(drama.id).map(episodeSummary) });
});

api.post("/dramas/:id/episodes", async (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  const body = (await c.req.json().catch(() => ({}))) as { code?: string; title?: string; ord?: number };
  if (!body.title?.trim()) return fail(c as never, 400, "TITLE_REQUIRED", "请填写剧集标题");
  return c.json({
    ok: true,
    episode: createEpisode({ dramaId: drama.id, code: body.code, title: body.title.trim(), ord: body.ord }),
  }, 201);
});

api.get("/episodes/:id/nav", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const keyframeShotIds = preferredKeyframeShotIds(episode.id);
  return c.json({
    ok: true,
    episode: episodeSummary(episode),
    shots: listShots(episode.id).map((shot) => ({
      id: shot.id,
      episodeId: shot.episodeId,
      code: shot.code,
      title: shot.title,
      ord: shot.ord,
      hasPreferredKeyframe: keyframeShotIds.has(shot.id),
      hasPreferredVideo: hasSelectedAsset(shot.id, "video"),
    })),
  });
});

api.get("/episodes/:id", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const keyframeShotIds = preferredKeyframeShotIds(episode.id);
  return c.json({
    ok: true,
    episode,
    shots: listShots(episode.id).map((shot) => ({
      ...shot,
      hasPreferredKeyframe: keyframeShotIds.has(shot.id),
      hasPreferredVideo: hasSelectedAsset(shot.id, "video"),
    })),
  });
});

api.patch("/episodes/:id", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    title?: string; code?: string; ord?: number; synopsis?: string; sourceScript?: string;
  };
  const updated = updateEpisode(c.req.param("id"), body);
  if (!updated) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  return c.json({ ok: true, episode: updated });
});

/** 剧集导入 · 预览：只解析并回报将要创建什么，不写库 */
api.post("/dramas/:id/import/episodes/preview", async (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  const body = (await c.req.json().catch(() => ({}))) as {
    document?: unknown;
    options?: { createShots?: boolean };
  };
  const planned = planEpisodeImport(body.document, { createShots: body.options?.createShots ?? true });
  if (!planned.ok) return fail(c as never, 400, planned.error.code, planned.error.message);

  const annotated = annotateExisting(drama.id, planned.plan);
  const existing = new Set(annotated.summary.alreadyExists);
  return c.json({
    ok: true,
    preview: {
      summary: annotated.summary,
      episodes: annotated.episodes.map((e) => ({
        code: e.code,
        title: e.title,
        ord: e.ord,
        shotCount: e.shots.length,
        durationMs: e.durationMs,
        seasonLabel: e.seasonLabel,
        sourceStatus: e.sourceStatus,
        sourceLength: e.sourceScript.length,
        exists: existing.has(e.code),
        willRepairSource: annotated.summary.repairableExisting.includes(e.code),
      })),
    },
  });
});

/** 剧集导入 · 执行：已存在的集号默认跳过，不覆盖已产出内容 */
api.post("/dramas/:id/import/episodes", async (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  const body = (await c.req.json().catch(() => ({}))) as {
    document?: unknown;
    options?: { createShots?: boolean };
  };
  const planned = planEpisodeImport(body.document, { createShots: body.options?.createShots ?? true });
  if (!planned.ok) return fail(c as never, 400, planned.error.code, planned.error.message);
  try {
    const result = executeEpisodeImport(drama.id, planned.plan);
    return c.json({
      ok: true,
      result,
      summary: planned.plan.summary,
      episodes: listEpisodes(drama.id).map((e) => ({ id: e.id, code: e.code, title: e.title, ord: e.ord })),
    });
  } catch (error) {
    return fail(c as never, 500, "IMPORT_FAILED", `导入失败：${String(error)}`);
  }
});

/**
 * AI 重新拆分镜 · 预览
 * 按正式 EP 方法论（默认单镜 10–15 秒、整集目标 90 秒、对白优先）重拆，只返回方案不写库。
 */
// ── 从分镜内容推导并挂载资产 ──────────────────────────────────────
/**
 * 预览：分析本集每个分镜里实际出现的实体，对照资产库给出挂载方案。
 * 只分析、不写库，也不触发生图。
 */
api.post("/episodes/:id/mount-assets/preview", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = (await c.req.json().catch(() => ({}))) as { profileId?: string };
  const result = await planEpisodeMounting(episode.id, { profileId: workflowProfileForMode({ mode: automationModeForEpisodeId(episode.id), key: "kernel.engine.asset-mount.text", capability: "text", requestedProfileId: body.profileId }) });
  if (!result.ok) return c.json({ ok: false, error: result.error }, 502);
  return c.json({ ok: true, plan: result.plan });
});

/** 执行：新建缺失的资产条目（只补提示词，不生图）+ 建立占位引用 */
api.post("/episodes/:id/mount-assets/apply", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const planningRunId = episodePlanningRunId(episode.id);
  const body = (await c.req.json().catch(() => ({}))) as { plan?: unknown };
  const plan = body.plan as Parameters<typeof applyEpisodeMounting>[0] | undefined;
  if (!plan?.shots || !Array.isArray(plan.shots)) {
    return fail(c as never, 400, "PLAN_REQUIRED", "缺少待执行的挂载方案（请先预览）");
  }
  try {
    const result = applyEpisodeMounting({ ...plan, episodeId: episode.id });
    if (!result.skipped.length && plan.coverageScope !== "delta")
      recordEpisodePlanningCompletion(episode.id, planningRunId, "mount-assets");
    return c.json({ ok: true, result });
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, coded.code ? 409 : 500, coded.code ?? "MOUNT_FAILED", `挂载失败：${coded.message ?? String(error)}`);
  }
});

// ── 剧集级持久化流水线 ────────────────────────────────────────────
api.get("/pipeline-feed", (c) => {
  const dramaId = c.req.query("dramaId")?.trim();
  if (dramaId && !getDrama(dramaId)) {
    return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧项目不存在");
  }
  return c.json({ ok: true, ...getPipelineExecutionSnapshot(dramaId || undefined) });
});

api.get("/episodes/:id/pipeline/checkpoints/:checkpointId/messages",c=>{
  try{
    const page=checkpointMessagePage(c.req.param("id"),c.req.param("checkpointId"),Number(c.req.query("offset")??0),c.req.query("version"));
    return page?c.json({ok:true,...page}):fail(c as never,404,"CHECKPOINT_NOT_FOUND","当前剧集不存在这个检查点");
  }catch(error){const e=error as Error&{code?:string};return fail(c as never,409,e.code??"CHECKPOINT_MESSAGES_FAILED",e.message);}
});

api.get("/episodes/:id/pipeline", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  return c.json({ ok: true, pipeline: getEpisodePipeline(episode.id, c.req.query("view") === "summary") });
});

api.get("/episodes/:id/pipeline/preview", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const resplitPolicy = c.req.query("resplitPolicy") === "rebuild" ? "rebuild" : "continue";
  return c.json({ ok: true, preview: previewEpisodePipelineResume(episode.id, resplitPolicy) });
});

api.post("/episodes/:id/pipeline/start", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = (await c.req.json().catch(() => ({}))) as Partial<EpisodePipelineConfig>;
  try {
    return c.json({ ok: true, pipeline: startEpisodePipeline(episode.id, body) }, 202);
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, 400, coded.code ?? "PIPELINE_START_FAILED", coded.message || String(error));
  }
});

api.post("/episodes/:id/pipeline/start-assembly", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = (await c.req.json().catch(() => ({}))) as Partial<EpisodePipelineConfig>;
  try {
    return c.json({ ok: true, pipeline: startAssemblyAutomation(episode.id, body) }, 202);
  } catch (error) {
    const coded = error as Error & { code?: string };
    const conflict = coded.code === "PIPELINE_ALREADY_RUNNING"
      || coded.code === "PIPELINE_ACTIVE_JOB_RUNNING"
      || coded.code === "ASSEMBLY_DELIVERY_ACTIVE"
      || coded.code === "ASSEMBLY_VIDEOS_MISSING";
    return fail(c as never, conflict ? 409 : 400, coded.code ?? "ASSEMBLY_AUTOMATION_START_FAILED", coded.message || String(error));
  }
});

api.post("/episodes/:id/pipeline/pause", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const pipeline = pauseEpisodePipeline(episode.id);
  if (!pipeline) return fail(c as never, 404, "PIPELINE_NOT_FOUND", "这集还没有流水线记录");
  return c.json({ ok: true, pipeline });
});

api.post("/episodes/:id/pipeline/cancel", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const pipeline = cancelEpisodePipeline(episode.id);
  if (!pipeline) return fail(c as never, 404, "PIPELINE_NOT_FOUND", "这集还没有流水线记录");
  return c.json({ ok: true, pipeline });
});

api.post("/episodes/:id/pipeline/resume", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = (await c.req.json().catch(() => ({}))) as EpisodePipelineResumeOptions;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(c as never, 400, "PIPELINE_RESUME_CONFIG_INVALID", "续跑配置必须是对象");
  }
  if (body.executionMode !== undefined && body.executionMode !== "keyframe-gated" && body.executionMode !== "end-to-end") {
    return fail(c as never, 400, "PIPELINE_EXECUTION_MODE_INVALID", "未知的自动化方式");
  }
  try {
    const pipeline = resumeEpisodePipeline(episode.id, {
      executionMode: body.executionMode, textProfileId: body.textProfileId, imageProfileId: body.imageProfileId,
      videoProfileId: body.videoProfileId, jimengModel: body.jimengModel,
    });
    if (!pipeline) return fail(c as never, 404, "PIPELINE_NOT_FOUND", "这集还没有流水线记录");
    return c.json({ ok: true, pipeline }, 202);
  } catch (error) {
    const coded = error as Error & { code?: string };
    const conflict = coded.code === "PIPELINE_MODE_CHANGED" || coded.code === "PIPELINE_KEYFRAME_APPROVAL_REQUIRED"
      || coded.code === "DIRECTOR_ADVICE_PENDING" || coded.code === "PIPELINE_CHECKPOINT_BUSY"
      || coded.code === "PIPELINE_UPSTREAM_CHANGED_WITH_ACTIVE_JOB";
    return fail(c as never, conflict ? 409 : 400, coded.code ?? "PIPELINE_RESUME_FAILED", coded.message || String(error));
  }
});

api.get("/episodes/:id/pipeline/shots/:shotId/identity-decision", (c) => {
  return c.json({ ok: true, decision: getShotIdentityDecision(c.req.param("id"), c.req.param("shotId")),
    handoff: getShotIdentityHandoff(c.req.param("id"), c.req.param("shotId")) });
});
api.post("/episodes/:id/pipeline/shots/:shotId/identity-decision", async (c) => {
  const body = await c.req.json().catch(() => null);
  try { return c.json({ ok: true, ...resolveShotIdentityDecision(c.req.param("id"), c.req.param("shotId"), body as IdentityDecisionSubmission) }, 202); }
  catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, 409, coded.code ?? "IDENTITY_DECISION_FAILED", coded.message || String(error));
  }
});

api.post("/episodes/:id/pipeline/shots/:shotId/reconcile-unsubmitted-image", async (c) => {
  const body=await c.req.json().catch(()=>null) as Record<string,unknown>|null;
  if(!body || Object.keys(body).some(k=>!["jobId","runId","checkpointId","checkpointUpdatedAt"].includes(k))
    || ["jobId","runId","checkpointId","checkpointUpdatedAt"].some(k=>typeof body[k]!=="string" || !(body[k] as string).trim() || (body[k] as string).length>100))
    return fail(c as never,400,"UNSUBMITTED_IMAGE_INVALID","需要原任务和当前检查点");
  try{
    const {reconcileUnsubmittedImageAttempt}=await import("./pipeline/unsubmitted-image-recovery.ts");
    const result=await reconcileUnsubmittedImageAttempt(c.req.param("id"),c.req.param("shotId"),body.jobId as string,
      {runId:body.runId as string,checkpointId:body.checkpointId as string,checkpointUpdatedAt:body.checkpointUpdatedAt as string});
    return c.json({ok:true,...result});
  }catch(error){const e=error as Error & {code?:string};return fail(c as never,409,e.code??"UNSUBMITTED_IMAGE_FAILED",e.message);}
});

api.post("/episodes/:id/pipeline/keyframe-blocks/:shotId/accept", (c) => {
  try { return c.json({ ok: true, pipeline: acceptKeyframeBlock(c.req.param("id"), c.req.param("shotId")) }); }
  catch (error) {
    return fail(c as never, 409, "KEYFRAME_ACCEPT_FAILED", error instanceof Error ? error.message : String(error));
  }
});

api.post("/episodes/:id/pipeline/shots/:shotId/resume", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)
    || ["runId", "checkpointId", "checkpointUpdatedAt"].some(key => typeof body[key] !== "string")
    || Object.keys(body).some(key => !["runId", "checkpointId", "checkpointUpdatedAt"].includes(key)))
    return fail(c as never, 400, "SHOT_CHECKPOINT_RESUME_INVALID", "单镜续跑须携带当前检查点，不支持修改全剧配置或人工特批");
  try {
    return c.json({ ok: true, pipeline: await resumeEpisodeShotPipelineWithQuiescence(episode.id, c.req.param("shotId"), {
      runId: body.runId as string, checkpointId: body.checkpointId as string, checkpointUpdatedAt: body.checkpointUpdatedAt as string,
    }) }, 202);
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, ["PIPELINE_NOT_FOUND", "SHOT_CHECKPOINT_NOT_FOUND"].includes(coded.code ?? "") ? 404 : 409,
      coded.code ?? "SHOT_CHECKPOINT_RESUME_FAILED", coded.message || String(error));
  }
});

/** 人工确认导演返工完成：清掉 DIRECTOR_REPAIR_INCOMPLETE，让流水线回到总装 QC。 */
api.post("/episodes/:id/pipeline/director-warnings/resolve", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { shotCodes?: unknown; runId?: unknown };
  const shotCodes = Array.isArray(body.shotCodes)
    ? body.shotCodes.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  try {
    return c.json({ ok: true, pipeline: resolveDirectorWarnings(c.req.param("id"), shotCodes,
      typeof body.runId === "string" ? body.runId : undefined) });
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, ["PIPELINE_NOT_FOUND"].includes(coded.code ?? "") ? 404 : 409,
      coded.code ?? "DIRECTOR_REPAIR_RESOLVE_FAILED", coded.message || String(error));
  }
});
api.post("/episodes/:id/pipeline/director-advice/:adviceId/resolve", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = (await c.req.json().catch(() => ({}))) as { choice?: unknown; note?: unknown };
  if (body.choice !== "keep") {
    return fail(c as never, 400, "DIRECTOR_DECISION_INVALID", "请明确选择保留；已修改总装的建议应从检查点继续并重新审片");
  }
  try {
    return c.json({ ok: true, pipeline: resolveDirectorAdvice(episode.id, c.req.param("adviceId"),
      body.choice, String(body.note ?? "")) });
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, 409, coded.code ?? "DIRECTOR_DECISION_FAILED", coded.message || String(error));
  }
});

api.post("/episodes/:id/pipeline/skipped-keyframes/:shotId/retry", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  try { return c.json({ ok: true, pipeline: retrySkippedKeyframe(episode.id, c.req.param("shotId")) }); }
  catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, 409, coded.code ?? "KEYFRAME_RETRY_FAILED", coded.message || String(error));
  }
});

api.post("/episodes/:id/pipeline/reset", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = (await c.req.json().catch(() => ({}))) as {
    mode?: "current-shots" | "from-script";
    reason?: string;
    config?: Partial<EpisodePipelineConfig>;
  };
  if (body.mode !== "current-shots" && body.mode !== "from-script") {
    return fail(c as never, 400, "PIPELINE_RESET_MODE_INVALID", "重置方式只能是从当前分镜重新开始或从剧本彻底重跑");
  }
  try {
    return c.json({
      ok: true,
      pipeline: resetEpisodePipeline(episode.id, body.mode, body.config ?? {}, body.reason),
    }, 202);
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, coded.code?.includes("ACTIVE") || coded.code?.includes("REQUIRES_PAUSE") ? 409 : 400, coded.code ?? "PIPELINE_RESET_FAILED", coded.message || String(error));
  }
});

api.post("/episodes/:id/pipeline/regenerate-videos", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = (await c.req.json().catch(() => ({}))) as { jimengModel?: unknown };
  try {
    return c.json({
      ok: true,
      pipeline: regenerateEpisodeVideos(episode.id, {
        jimengModel: typeof body.jimengModel === "string" ? body.jimengModel : undefined,
      }),
    }, 202);
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, coded.code === "PIPELINE_NOT_FOUND" ? 404 : 409,
      coded.code ?? "VIDEO_REGENERATION_FAILED", coded.message || String(error));
  }
});

api.post("/dramas/:id/pipeline/regenerate-videos", async (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧项目不存在");
  const body = (await c.req.json().catch(() => ({}))) as { jimengModel?: unknown };
  try {
    return c.json({ ok: true, result: regenerateDramaVideos(drama.id, {
      jimengModel: typeof body.jimengModel === "string" ? body.jimengModel : undefined,
    }) }, 202);
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, coded.code === "DRAMA_NOT_FOUND" ? 404 : 409,
      coded.code ?? "DRAMA_VIDEO_REGENERATION_FAILED", coded.message || String(error));
  }
});

type CodexMountJobOptions = {
  codexSystemPrompt?: string;
  codexOutputSchema?: unknown;
  mountingAttempt?: number;
  mountingInputSignature?: string;
};

function repairCodexMountingPrompt(issue: string): string {
  return [
    "# 上一次资产分析结果需要修正",
    "请重新输出完整 JSON，不要解释、不要 Markdown 代码围栏。",
    "每个分镜必须从 1 起连续出现一次，并且必须同时给出 shots 与 newEntities 数组。",
    `- 校验问题：${issue}`,
  ].join("\n");
}

/**
 * 把“识别实体并提出挂载方案”交给本机 Codex。它只产生待确认方案，绝不直接写入资产库。
 */
api.post("/episodes/:id/mount-assets/codex", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const mountMode = automationModeForEpisodeId(episode.id);
  if (!isLocalAgentMode(mountMode)) return fail(c as never, 409, "AUTOMATION_MODE_CODEX_DISABLED", "当前项目运行模式不是本机智能体模式（Codex纯血 / Gemini纯血），不能创建资产分析任务。");
  const body = (await c.req.json().catch(() => ({}))) as { profileId?: string };
  const profileId = workflowProfileForMode({ mode: mountMode, key: "kernel.engine.asset-mount.text", capability: "text", requestedProfileId: body.profileId });
  const profile = getProfile(profileId);
  if (!profile) return fail(c as never, 404, "PROFILE_NOT_FOUND", "本机智能体组合不存在");
  if (profile.adapter !== "codex-agent" && profile.adapter !== "antigravity-agent" || profile.capability !== "text") {
    return fail(c as never, 400, "PROFILE_NOT_CODEX", "请选择本机智能体组合");
  }
  const shots = listShots(episode.id);
  if (shots.length === 0) return fail(c as never, 400, "NO_SHOTS", "该集还没有分镜，无法分析。");
  const library = listAssetItems({ dramaId: episode.dramaId });
  const result = createJob({
    capability: "text",
    targetType: "episode",
    targetId: episode.id,
    profileId,
    activeTaskKey: `asset-mount:${episode.id}:${profileId}`,
    request: {
      prompt: buildEpisodeMountingPrompt({ code: episode.code, title: episode.title }, shots, library),
      options: {
        taskRole: "asset-mount",
        codexSystemPrompt: MOUNTING_SYSTEM_PROMPT,
        codexOutputSchema: MOUNTING_OUTPUT_SCHEMA,
        mountingAttempt: 0,
        mountingInputSignature: episodeMountingInputSignature(episode.id),
      },
    },
  });
  if (!result.ok) return c.json({ ok: false, error: result.error }, 400);
  return c.json({ ok: true, job: result.job }, 202);
});

/** 显式推进 Codex 资产分析；输出不合格时只自动修正一次，GET 仅查询回执。 */
api.post("/episodes/:id/mount-assets/codex/:jobId", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const stored = getJobExecution(c.req.param("jobId"));
  if (!stored || stored.job.targetId !== episode.id) {
    return fail(c as never, 404, "CODEX_JOB_NOT_FOUND", "找不到这集的本机智能体资产分析任务");
  }
  const job = stored.job;
  if (job.status === "cancelled") return c.json({ ok: true, status: "cancelled", job, error: job.error });
  if (jobBusinessOwnerDisposition(stored.request.options?.pipelineOwner) !== "runnable")
    return fail(c as never, 409, "PIPELINE_OWNER_NOT_RUNNING", "原流水线已暂停、取消或换轮次；不会从旧资产分析结果创建返工任务");
  if (job.adapter !== "codex-agent" && job.adapter !== "antigravity-agent") {
    return fail(c as never, 400, "JOB_NOT_CODEX_MOUNTING", "该任务不是本机智能体资产分析任务");
  }
  if (job.status === "queued" || job.status === "running") {
    return c.json({ ok: true, status: job.status, job });
  }
  if (job.status === "failed") {
    return c.json({ ok: true, status: "failed", job, error: job.error });
  }

  const requestOptions = (stored.request.options ?? {}) as CodexMountJobOptions;
  if (!requestOptions.mountingInputSignature || requestOptions.mountingInputSignature !== episodeMountingInputSignature(episode.id)) {
    return c.json({ ok: true, status: "failed", job, error: { code: "MOUNTING_INPUT_CHANGED",
      message: "分析来源分镜已变化或旧任务未记录版本，需重新分析当前分镜；旧结果没有写入。" } });
  }
  const text = job.output?.kind === "text" ? job.output.text ?? "" : "";
  const planned = planEpisodeMountingFromOutput(episode.id, text, job.profileLabel, requestOptions.mountingInputSignature);
  if (!planned.ok) {
    if ((requestOptions.mountingAttempt ?? 0) < 1) {
      const retry = createJob({
        capability: "text",
        targetType: "episode",
        targetId: episode.id,
        profileId: job.profileId,
        idempotencyKey: `auto-retry:${job.id}`,
        retryOfJobId: job.id,
        request: {
          ...stored.request,
          prompt: `${stored.request.prompt}\n\n${repairCodexMountingPrompt(planned.error.message)}`,
          options: { ...requestOptions, mountingAttempt: 1 },
        },
      });
      if (retry.ok) {
        return c.json({ ok: true, status: "retrying", job: retry.job, note: "首轮资产分析未通过校验，已自动交给本机智能体修正一次。" });
      }
    }
    return c.json({
      ok: true,
      status: "failed",
      job,
      error: { code: "CODEX_MOUNT_PLAN_INVALID", message: `本机智能体资产分析结果无效：${planned.error.message}` },
    });
  }
  return c.json({ ok: true, status: "succeeded", job, plan: planned.plan });
});

/** 人物认知计划与熟悉度台账。首版为顾问模式，不阻断现有生产流水线。 */
api.get("/episodes/:id/cognition", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  // Reading a page must not rewrite business rows or invalidate scheduling caches.
  // The explicit /cognition/plan command synchronizes assets before building a plan.
  const profiles = listCharacterCognitionProfiles(episode.dramaId);
  return c.json({
    ok: true,
    enabled: getEpisodeCognitionPlan(episode.id)?.enabled ?? false,
    plan: getEpisodeCognitionPlan(episode.id) ?? null,
    profiles,
    familiarity: listEpisodeFamiliarity(episode.id),
  });
});

api.get("/episodes/:id/causality", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  try {
    const causality = getEpisodeCausality(episode.id, { deriveIfMissing: c.req.query("derive") !== "0" });
    return c.json({
      ok: true,
      causality,
      shots: listShots(episode.id).map((shot) => ({
        id: shot.id, code: shot.code, title: shot.title, durationMs: shot.durationMs,
      })),
    });
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, coded.code === "EPISODE_NOT_FOUND" ? 404 : 400, coded.code ?? "CAUSALITY_LOAD_FAILED", coded.message);
  }
});

const SERIES_BRIEF_FIELDS = ["goal", "opening", "turningPoint", "ending", "hook", "carryover", "intentionalBreak"] as const;

api.get("/dramas/:id/director-readiness", (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  try {
    return c.json({ ok: true, overview: getSeriesReadiness(drama.id) });
  } catch (error) {
    const coded = error as Error & { code?: string; status?: number };
    return fail(c as never, coded.status ?? 400, coded.code ?? "DIRECTOR_READINESS_FAILED", coded.message || String(error));
  }
});

api.get("/episodes/:id/director-readiness", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  try {
    return c.json({ ok: true, readiness: getDirectorReadiness(episode.id) });
  } catch (error) {
    const coded = error as Error & { code?: string; status?: number };
    return fail(c as never, coded.status ?? 400, coded.code ?? "DIRECTOR_READINESS_FAILED", coded.message || String(error));
  }
});

api.patch("/dramas/:id/director-mode", async (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(c as never, 400, "DIRECTOR_MODE_BODY_INVALID", "请求体必须是 JSON 对象");
  }
  if (body.dramaId !== undefined && body.dramaId !== drama.id) {
    return fail(c as never, 400, "DRAMA_SCOPE_MISMATCH", "请求体项目与路径不一致；只允许切换路径指定项目的导演模式");
  }
  if (body.mode !== "advisory" && body.mode !== "strict") {
    return fail(c as never, 400, "DIRECTOR_MODE_INVALID", "导演模式只能是 advisory 或 strict");
  }
  try {
    return c.json({ ok: true, mode: setDirectorMode(drama.id, body.mode) });
  } catch (error) {
    const coded = error as Error & { code?: string; status?: number };
    return fail(c as never, coded.status ?? 400, coded.code ?? "DIRECTOR_MODE_SAVE_FAILED", coded.message || String(error));
  }
});

api.put("/episodes/:id/series-brief", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(c as never, 400, "SERIES_BRIEF_BODY_INVALID", "请求体必须是 JSON 对象");
  }
  if (body.episodeId !== undefined && body.episodeId !== episode.id) {
    return fail(c as never, 400, "EPISODE_SCOPE_MISMATCH", "请求体剧集与路径不一致；只允许更新路径指定的本集");
  }
  if (body.dramaId !== undefined && body.dramaId !== episode.dramaId) {
    return fail(c as never, 400, "DRAMA_SCOPE_MISMATCH", "请求体项目与路径剧集归属不一致");
  }
  const brief = body.brief;
  if (!brief || typeof brief !== "object" || Array.isArray(brief)) {
    return fail(c as never, 400, "SERIES_BRIEF_REQUIRED", "缺少导演意图 brief 对象");
  }
  const briefRecord = brief as Record<string, unknown>;
  if (briefRecord.episodeId !== undefined && briefRecord.episodeId !== episode.id) {
    return fail(c as never, 400, "EPISODE_SCOPE_MISMATCH", "导演意图中的剧集归属与路径不一致");
  }
  if (briefRecord.dramaId !== undefined && briefRecord.dramaId !== episode.dramaId) {
    return fail(c as never, 400, "DRAMA_SCOPE_MISMATCH", "导演意图中的项目归属与路径剧集不一致");
  }
  const cleanBrief: Record<string, unknown> = {};
  for (const field of SERIES_BRIEF_FIELDS) {
    if (briefRecord[field] !== undefined) cleanBrief[field] = briefRecord[field];
  }
  const expectedRevision = body.expectedRevision;
  try {
    return c.json({ ok: true, card: saveSeriesBrief(episode.id, cleanBrief, expectedRevision as number) });
  } catch (error) {
    const coded = error as Error & { code?: string; status?: number };
    const code = typeof coded.code === "string" && coded.code ? coded.code : "SERIES_BRIEF_SAVE_FAILED";
    const message = coded.message || String(error);
    return fail(c as never, coded.status === 409 ? 409 : 400, code, message);
  }
});

api.get("/episodes/:id/previs", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  try {
    return c.json({ ok: true, canvas: buildEpisodePrevisCanvas(episode.id) });
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, coded.code === "EPISODE_NOT_FOUND" ? 404 : 400,
      coded.code ?? "PREVIS_LOAD_FAILED", coded.message || String(error));
  }
});

api.get("/episodes/:id/animatic", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  try {
    const canvas = buildEpisodePrevisCanvas(episode.id);
    return c.json({ ok: true, animatic: canvas.animatic, risks: canvas.risks });
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, 400, coded.code ?? "ANIMATIC_LOAD_FAILED", coded.message || String(error));
  }
});

api.post("/episodes/:id/previs/manual", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(c as never, 400, "PREVIS_PATCH_INVALID", "画布编辑内容必须是对象");
  }
  const allowed = new Set(["edges", "evidence", "nodeNotes", "positions", "sfxCues", "referenceAudioLabel", "protectedShotCodes"]);
  const unknown = Object.keys(body).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    return fail(c as never, 400, "PREVIS_PATCH_INVALID", `不支持修改画布字段：${unknown.join("、")}`);
  }
  try {
    return c.json({ ok: true, canvas: saveEpisodePrevisManual(episode.id, body as never) });
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, 409, coded.code ?? "PREVIS_SAVE_FAILED", coded.message || String(error));
  }
});

api.get("/episodes/:id/blind-reviews", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const mode = c.req.query("mode");
  const reviews = listEpisodeBlindReviews(episode.id, mode === "final" ? "final" : mode === "previs" ? "previs" : undefined);
  return c.json({ ok: true, reviews, latest: reviews[0] ?? null });
});

api.post("/episodes/:id/blind-reviews", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = (await c.req.json().catch(() => ({}))) as {
    mode?: "previs" | "final"; runStep1?: boolean; profileId?: string;
  };
  try {
    const review = await createBlindAudienceReview(episode.id, {
      mode: body.mode === "final" ? "final" : "previs",
      runStep1: body.runStep1 === true,
      profileId: typeof body.profileId === "string" ? body.profileId : undefined,
    });
    return c.json({ ok: true, review }, 201);
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, 400, coded.code ?? "BLIND_REVIEW_CREATE_FAILED", coded.message || String(error));
  }
});

api.get("/blind-reviews/:id", (c) => {
  const review = getBlindAudienceReview(c.req.param("id"));
  if (!review) return fail(c as never, 404, "BLIND_REVIEW_NOT_FOUND", "盲审记录不存在");
  return c.json({ ok: true, review });
});

api.post("/blind-reviews/:id/retelling", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { retelling?: unknown };
  try {
    return c.json({ ok: true, review: submitBlindRetelling(c.req.param("id"), body.retelling ?? body) });
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, ["BLIND_REVIEW_NOT_FOUND"].includes(coded.code ?? "") ? 404 : 409,
      coded.code ?? "BLIND_RETELLING_FAILED", coded.message || String(error));
  }
});

api.post("/blind-reviews/:id/compare", (c) => {
  try {
    return c.json({ ok: true, review: compareBlindAudienceReview(c.req.param("id")) });
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, ["BLIND_REVIEW_NOT_FOUND"].includes(coded.code ?? "") ? 404 : 409,
      coded.code ?? "BLIND_COMPARE_FAILED", coded.message || String(error));
  }
});

api.get("/blind-reviews/:id/export", (c) => {
  const exported = exportBlindAudiencePacket(c.req.param("id"));
  if (!exported) return fail(c as never, 404, "BLIND_REVIEW_NOT_FOUND", "盲审记录不存在");
  return c.json({ ok: true, ...exported });
});

api.post("/episodes/:id/causality/plan", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = (await c.req.json().catch(() => ({}))) as { plan?: unknown; confirm?: boolean };
  if (!body.plan || typeof body.plan !== "object") {
    return fail(c as never, 400, "CAUSALITY_PLAN_REQUIRED", "缺少因果计划对象");
  }
  try {
    return c.json({ ok: true, causality: saveEpisodeCausalityPlan(episode.id, body.plan, { confirm: body.confirm === true }) });
  } catch (error) {
    const coded = error as Error & { code?: string; issues?: unknown };
    return fail(c as never, 409, coded.code ?? "CAUSALITY_SAVE_FAILED", coded.message || String(error));
  }
});

api.post("/episodes/:id/causality/derive", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = (await c.req.json().catch(() => ({}))) as { force?: boolean };
  try {
    return c.json({ ok: true, causality: deriveEpisodeCausalityPlan(episode.id, { force: body.force === true }) });
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, coded.code === "CAUSALITY_PLAN_CONFIRMED" ? 409 : 400,
      coded.code ?? "CAUSALITY_DERIVE_FAILED", coded.message || String(error));
  }
});

api.post("/episodes/:id/causality/revise", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = (await c.req.json().catch(() => ({}))) as {
    scene?: { id: string; [key: string]: unknown };
    nodes?: Array<{ id: string; [key: string]: unknown }>;
    removeNodeIds?: string[];
    confirm?: boolean;
  };
  try {
    return c.json({
      ok: true,
      causality: reviseCausalitySegment(episode.id, {
        ...(body.scene ? { scene: body.scene as never } : {}),
        ...(Array.isArray(body.nodes) ? { nodes: body.nodes as never } : {}),
        ...(Array.isArray(body.removeNodeIds) ? { removeNodeIds: body.removeNodeIds } : {}),
        confirm: body.confirm === true,
      }),
    });
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, 409, coded.code ?? "CAUSALITY_REVISE_FAILED", coded.message || String(error));
  }
});

api.post("/episodes/:id/cognition/plan", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = (await c.req.json().catch(() => ({}))) as { enabled?: boolean; applyToShots?: boolean };
  const plan = buildEpisodeCognitionPlan(episode.id, {
    enabled: body.enabled !== false,
    applyToShots: body.applyToShots !== false,
  });
  return c.json({
    ok: true,
    plan,
    profiles: listCharacterCognitionProfiles(episode.dramaId),
    familiarity: listEpisodeFamiliarity(episode.id),
    safety: "只更新人物认知元数据；既有分镜正文、提示词和媒体产物均未修改。",
  });
});

function episodeProductionDefaults(
  episode: NonNullable<ReturnType<typeof getEpisode>>,
  input?: { minSeconds?: unknown; maxSeconds?: unknown; targetSeconds?: unknown },
) {
  const contract = getDrama(episode.dramaId)?.productionContract;
  const pacing = resolveEpisodePacing(input, contract?.pacing);
  return {
    minSeconds: pacing.minSeconds,
    maxSeconds: pacing.maxSeconds,
    targetSeconds: pacing.targetSeconds,
    brief: contract ? [
      "【项目生产契约】",
      `题材与节奏：${contract.genre}`,
      `视觉语言：${contract.visualLanguage}`,
      `世界观与连续性：${contract.worldRules}`,
      `角色规则：${contract.characterRules}`,
      `提示词规则：${contract.promptRules}`,
      `对白/旁白策略：${contract.dialogue.narrationPolicy}`,
      `禁用内容：${contract.forbiddenContent}`,
    ].join("\n") : "",
  };
}

api.post("/episodes/:id/resplit/preview", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const automationMode = automationModeForEpisodeId(episode.id);
  if (automationMode === "codex") {
    return fail(
      c as never,
      409,
      "AUTOMATION_MODE_EXTERNAL_DISABLED",
      "Codex纯血模式正式拆镜必须进入 Codex 后台智能体通路，不能调用外部 API 预览通路。",
    );
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    minSeconds?: number;
    maxSeconds?: number;
    targetSeconds?: number;
    profileId?: string;
    narrativeEnhancement?: boolean;
  };
  const project = episodeProductionDefaults(episode, body);
  const minSeconds = project.minSeconds;
  const maxSeconds = project.maxSeconds;
  const targetSeconds = project.targetSeconds;
  const cognitionBrief = cognitionBriefForEpisode(episode.id);
  const source = resplitSourceFor(episode);
  const sourceIssue = resplitSourceProblem(source);
  if (sourceIssue) return fail(c as never, 409, "EPISODE_SOURCE_REQUIRED", sourceIssue);
  const knownCharacterNames = extractSourceCharacterNames(source);
  const result = await resplitEpisode(
    source,
    { minSeconds, maxSeconds, targetSeconds, profileId: workflowProfileForMode({ mode: automationMode, key: "kernel.engine.episode-resplit.text", capability: "text", requestedProfileId: body.profileId }), narrativeEnhancement: body.narrativeEnhancement !== false, cognitionBrief, productionBrief: project.brief, knownCharacterNames, allowedGenericCharacterNames: extractSourceGenericCharacterNames(source), invokeScope: { dramaId: episode.dramaId, targetType: "episode", targetId: episode.id } },
  );
  if (!result.ok) {
    return c.json({ ok: false, error: result.error }, 502);
  }
  const current = listShots(episode.id);
  return c.json({
    ok: true,
    plan: result.plan,
    current: { shots: current.length, codes: current.map((s) => s.code) },
  });
});

type CodexResplitJobOptions = {
  retryOfJobId?: string;
  taskRole?: string;
  pipelineOwner?: { pipelineId?: string; runId?: string; shotNodeId?: string };
  codexSystemPrompt?: string;
  codexOutputSchema?: unknown;
  resplit?: ResplitOptions;
  resplitAttempt?: number;
  automationModeAtCreation?: "codex";
  executionRoute?: "codex-agent-structured";
};

function resplitSourceFor(episode: ReturnType<typeof getEpisode>) {
  if (!episode) throw new Error("剧集不存在");
  const directorContext = seriesPromptContext(episode.id).trim();
  return {
    code: episode.code,
    title: episode.title,
    synopsis: episode.synopsis,
    sourceScript: episode.sourceScript,
    durationSec: Math.round(episode.durationMs / 1000),
    ...(directorContext ? { seriesPromptContext: directorContext } : {}),
  };
}

function promptSeriesDirectorContext(prompt: string): string {
  const start = prompt.indexOf(DIRECTOR_CONTEXT_OPEN);
  if (start < 0) return "";
  const end = prompt.indexOf(DIRECTOR_CONTEXT_CLOSE, start + DIRECTOR_CONTEXT_OPEN.length);
  if (end < 0) return "";
  return prompt.slice(start + DIRECTOR_CONTEXT_OPEN.length, end).trim();
}

function resplitDirectorContextStale(storedPrompt: string, source: ResplitSource): boolean {
  return promptSeriesDirectorContext(storedPrompt) !== sourceDirectorContext(source);
}

function repairCodexResplitPrompt(issues: string[]): string {
  return [
    "# 上一次拆镜结果需要修正",
    "请保留原剧本所有台词，并重新输出完整 JSON。不要解释，也不要只给局部修改。",
    ...issues.slice(0, 20).map((issue) => `- ${issue}`),
  ].join("\n");
}

/**
 * 把拆镜交给本机 Codex。结果不直接写入分镜，而是先留在 jobs 表等待前端取回并复核。
 */
api.post("/episodes/:id/resplit/codex", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const resplitMode = automationModeForEpisodeId(episode.id);
  if (!isLocalAgentMode(resplitMode)) return fail(c as never, 409, "AUTOMATION_MODE_CODEX_DISABLED", "当前项目运行模式不是本机智能体模式（Codex纯血 / Gemini纯血），不能创建拆镜任务。");
  const body = (await c.req.json().catch(() => ({}))) as {
    minSeconds?: number; maxSeconds?: number; targetSeconds?: number; profileId?: string; narrativeEnhancement?: boolean;
  };
  const profileId = workflowProfileForMode({ mode: resplitMode, key: "kernel.engine.episode-resplit.text", capability: "text", requestedProfileId: body.profileId });
  const profile = getProfile(profileId);
  if (!profile) return fail(c as never, 404, "PROFILE_NOT_FOUND", "本机智能体组合不存在");
  if (profile.adapter !== "codex-agent" && profile.adapter !== "antigravity-agent" || profile.capability !== "text") {
    return fail(c as never, 400, "PROFILE_NOT_CODEX", "请选择本机智能体组合");
  }
  const project = episodeProductionDefaults(episode, body);
  const minSeconds = project.minSeconds;
  const maxSeconds = project.maxSeconds;
  const targetSeconds = project.targetSeconds;
  const options: ResplitOptions = {
    minSeconds,
    maxSeconds,
    targetSeconds,
    narrativeEnhancement: body.narrativeEnhancement !== false,
    cognitionBrief: cognitionBriefForEpisode(episode.id),
    productionBrief: project.brief,
  };
  const source = resplitSourceFor(episode);
  const sourceIssue = resplitSourceProblem(source);
  if (sourceIssue) return fail(c as never, 409, "EPISODE_SOURCE_REQUIRED", sourceIssue);
  options.knownCharacterNames = extractSourceCharacterNames(source);
  options.allowedGenericCharacterNames = extractSourceGenericCharacterNames(source);
  const result = createJob({
    capability: "text",
    targetType: "episode",
    targetId: episode.id,
    profileId,
    activeTaskKey: `episode-resplit:${episode.id}:${profileId}:${JSON.stringify(options)}`,
    request: {
      prompt: buildUserPrompt(source, options),
      options: {
        taskRole: "episode-resplit",
        automationModeAtCreation: "codex",
        executionRoute: "codex-agent-structured",
        codexSystemPrompt: buildSystemPrompt(options),
        codexOutputSchema: RESPLIT_OUTPUT_SCHEMA,
        resplit: options,
        resplitAttempt: 0,
      },
    },
  });
  if (!result.ok) return c.json({ ok: false, error: result.error }, 400);
  return c.json({ ok: true, job: result.job }, 202);
});

/**
 * 显式推进 Codex 拆镜任务。首轮产物未通过 EP 校验时创建一次修正任务；GET 仅查询回执，
 * 成功后只把计划返回给界面，仍需用户点击“应用到本集”才会修改分镜。
 */
api.post("/episodes/:id/resplit/codex/:jobId", (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const stored = getJobExecution(c.req.param("jobId"));
  if (!stored || stored.job.targetId !== episode.id) {
    return fail(c as never, 404, "CODEX_JOB_NOT_FOUND", "找不到这集的本机智能体拆镜任务");
  }
  const job = stored.job;
  if (job.status === "cancelled") return c.json({ ok: true, status: "cancelled", job, error: job.error });
  if (jobBusinessOwnerDisposition(stored.request.options?.pipelineOwner) !== "runnable")
    return fail(c as never, 409, "PIPELINE_OWNER_NOT_RUNNING", "原流水线已暂停、取消或换轮次；不会从旧拆镜结果创建返工任务");
  if (job.adapter !== "codex-agent" && job.adapter !== "antigravity-agent") {
    return fail(c as never, 400, "JOB_NOT_CODEX_RESPLIT", "该任务不是本机智能体拆镜任务");
  }
  const currentSource = resplitSourceFor(episode);
  const sourceIssue = resplitSourceProblem(currentSource);
  if (sourceIssue) {
    return c.json({
      ok: true,
      status: "failed",
      job,
      error: { code: "EPISODE_SOURCE_REQUIRED", message: sourceIssue },
    });
  }
  if (job.status === "queued" || job.status === "running") {
    return c.json({ ok: true, status: job.status, job });
  }
  if (job.status === "failed") {
    return c.json({ ok: true, status: "failed", job, error: job.error });
  }

  const requestOptions = (stored.request.options ?? {}) as CodexResplitJobOptions;
  const options = requestOptions.resplit;
  if (!options) {
    return c.json({ ok: true, status: "failed", job, error: { code: "CODEX_JOB_INPUT_MISSING", message: "本机智能体任务缺少拆镜约束" } });
  }
  const storedPrompt = typeof stored.request.prompt === "string" ? stored.request.prompt : "";
  if (resplitDirectorContextStale(storedPrompt, currentSource)) {
    return c.json({
      ok: true,
      status: "stale",
      job,
      note: "等待期间项目导演意图或上集承接已变化，旧拆镜结果不再适用；请重新创建拆镜任务。",
      error: {
        code: "RESPLIT_DIRECTOR_CONTEXT_CHANGED",
        message: "本机拆镜结果对应的导演意图或上集承接已变化，已阻止使用陈旧结果。",
      },
    });
  }
  const text = job.output?.kind === "text" ? job.output.text : "";
  let parsed: unknown;
  let parseError: string | undefined;
  try {
    parsed = extractJson(text ?? "");
  } catch (error) {
    parsed = null;
    const message = `本机智能体输出不是合法 JSON：${String(error)}`;
    if ((requestOptions.resplitAttempt ?? 0) < 1) {
      const retry = createJob({
        capability: "text", targetType: "episode", targetId: episode.id, profileId: job.profileId,
        idempotencyKey: `auto-retry:${job.id}`,
        retryOfJobId: job.id,
        request: {
          ...stored.request,
          prompt: `${stored.request.prompt}\n\n${repairCodexResplitPrompt([message])}`,
          options: { ...requestOptions, resplitAttempt: 1 },
        },
      });
      if (retry.ok) return c.json({ ok: true, status: "retrying", job: retry.job, note: "首轮输出格式不合格，已自动交给本机智能体修正一次。" });
    }
    parseError = message;
  }
  let validated = validateResplitPlan(parsed, options, currentSource);
  const issues = [...(parseError ? [parseError] : []), ...validated.problems,
    ...(validated.shots.length ? [] : ["拆镜没有返回任何镜头"]), ...validated.advisories];
  // Timing/coverage advisories are visible recommendations, not EP failures.
  // Natural-dialogue polish can use the bounded repair, keeping a valid original
  // available if the attempted polish introduces a hard failure.
  if ((validated.problems.length > 0 || !validated.shots.length || validated.advisories.some(issue => issue.includes("对白自然度")))
    && (requestOptions.resplitAttempt ?? 0) < 1) {
    const retry = createJob({
      capability: "text", targetType: "episode", targetId: episode.id, profileId: job.profileId,
      idempotencyKey: `auto-retry:${job.id}`,
      retryOfJobId: job.id,
      request: {
        ...stored.request,
        prompt: `${stored.request.prompt}\n\n${repairCodexResplitPrompt(issues)}`,
        options: { ...requestOptions, resplitAttempt: 1 },
      },
    });
    if (retry.ok) return c.json({ ok: true, status: "retrying", job: retry.job, note: validated.problems.length || !validated.shots.length
      ? "首轮结果未通过 EP 校验，已自动交给本机智能体修正一次。" : "首轮硬性校验已通过，正在优化对白自然度；合格原方案保留。" });
  }
  if ((validated.problems.length > 0 || validated.shots.length === 0) && typeof requestOptions.retryOfJobId === "string") {
    const original = getJobExecution(requestOptions.retryOfJobId);
    const previousOptions = original?.request.options as CodexResplitJobOptions | undefined;
    const previousOwner = previousOptions?.pipelineOwner;
    const owner = requestOptions.pipelineOwner;
    if (original?.job.status === "succeeded" && original.job.targetType === "episode" && original.job.targetId === episode.id
      && original.job.output?.kind === "text" && previousOptions?.taskRole === "episode-resplit"
      && JSON.stringify(previousOptions.resplit) === JSON.stringify(options)
      && JSON.stringify(previousOwner) === JSON.stringify(owner)
      && original.request.prompt.startsWith(buildUserPrompt(currentSource, options))) {
      try {
        const previous = validateResplitPlan(extractJson(original.job.output.text ?? ""), options, currentSource);
        if (!previous.problems.length && previous.shots.length) validated = { ...previous,
          advisories: [...previous.advisories, "优化版未通过硬性校验，保留已通过校验的原方案；请按提示检查建议项。"] };
      } catch { /* A malformed/stale original is never a fallback. */ }
    }
  }
  if (validated.problems.length > 0 || validated.shots.length === 0) {
    return c.json({
      ok: true,
      status: "failed",
      job,
      error: { code: parseError ? "CODEX_OUTPUT_INVALID" : "CODEX_PLAN_INVALID",
        message: parseError ?? "拆镜结果未通过 EP 校验", detail: issues.slice(0, 20) },
    });
  }
  const totalSeconds = validated.shots.reduce((sum, shot) => sum + shot.durationSec, 0);
  const derivedStoryPlanWarning = validated.storyPlan?.derived
    ? "旧输出未包含 storyPlan，已按 shots 顺序自动派生兼容计划并标记待核对；请对照本集原剧本人工确认场次、因果节点与镜头证据。"
    : null;
  return c.json({
    ok: true,
    status: "succeeded",
    job,
    plan: {
      shots: validated.shots,
      totalSeconds,
      warnings: derivedStoryPlanWarning
        ? [...validated.advisories, ...(validated.advisories.includes(derivedStoryPlanWarning) ? [] : [derivedStoryPlanWarning])]
        : validated.advisories,
      profileLabel: job.profileLabel,
      variantLabel: options.narrativeEnhancement ? "正式工作流 · 对白优先" : "历史兼容 · 标准 EP",
      narrativeAudit: summarizeNarrative(validated.shots),
      ...(validated.storyPlan ? { storyPlan: validated.storyPlan } : {}),
      directorContextVersion: directorContextVersionFor(currentSource),
    },
    options,
  });
});

/** AI 重新拆分镜 · 应用（替换整集分镜；已有素材时拒绝） */
api.post("/episodes/:id/resplit/apply", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const planningRunId = episodePlanningRunId(episode.id);
  const source = resplitSourceFor(episode);
  const sourceIssue = resplitSourceProblem(source);
  if (sourceIssue) return fail(c as never, 409, "EPISODE_SOURCE_REQUIRED", sourceIssue);
  const body = (await c.req.json().catch(() => ({}))) as {
    minSeconds?: number;
    maxSeconds?: number;
    targetSeconds?: number;
    profileId?: string;
    narrativeEnhancement?: boolean;
    plan?: { shots?: unknown[]; storyPlan?: unknown; directorContextVersion?: unknown };
    /** 明确确认放弃旧产出后置 true —— 素材会被保留（脱离分镜）而非销毁 */
    force?: boolean;
  };
  const project = episodeProductionDefaults(episode, body);
  const minSeconds = project.minSeconds;
  const maxSeconds = project.maxSeconds;
  const targetSeconds = project.targetSeconds;

  const resplitOptions: ResplitOptions = {
    minSeconds, maxSeconds, targetSeconds,
    profileId: workflowProfileForMode({ mode: automationModeForEpisodeId(episode.id), key: "kernel.engine.episode-resplit.text", capability: "text", requestedProfileId: body.profileId }),
    narrativeEnhancement: body.narrativeEnhancement !== false,
    cognitionBrief: cognitionBriefForEpisode(episode.id),
    productionBrief: project.brief,
    knownCharacterNames: extractSourceCharacterNames(source),
    allowedGenericCharacterNames: extractSourceGenericCharacterNames(source),
    invokeScope: { dramaId: episode.dramaId, targetType: "episode", targetId: episode.id },
  };
  let shots: unknown[] | null = Array.isArray(body.plan?.shots) ? (body.plan!.shots as unknown[]) : null;
  let storyPlanInput: unknown;
  if (shots) {
    const requestedDirectorVersion = body.plan!.directorContextVersion;
    if (requestedDirectorVersion !== undefined
      && requestedDirectorVersion !== directorContextVersionFor(source)) {
      return fail(c as never, 409, "RESPLIT_DIRECTOR_CONTEXT_CHANGED",
        "方案生成后项目导演意图或上集承接已变化，已阻止写入陈旧结果；请重新拆镜。");
    }
    // 调用方传入了完整方案（预览/本机智能体回执）：连同 storyPlan 一起校验，
    // 不能只校验 shots 后把原始 storyPlan 直接落库。
    storyPlanInput = body.plan!.storyPlan;
  } else {
    const result = await resplitEpisode(source, resplitOptions);
    if (!result.ok) return c.json({ ok: false, error: result.error }, 502);
    shots = result.plan.shots as unknown[];
    // 直连应用也必须沿用模型产出的正式因果计划，不能只存 shots 后无故降级成派生计划。
    storyPlanInput = result.plan.storyPlan;
  }

  type PlanShot = {
    title?: string; durationSec?: number; prompt?: string;
    imagePrompt?: string; videoPrompt?: string;
    logline?: string; firstFrame?: string; performance?: string;
    camera?: string; lastFrame?: string; beats?: unknown[]; dialogue?: unknown[]; narration?: unknown[];
    focusCharacters?: string[]; cognitionTasks?: import("./cognition/character-cognition.ts").CharacterCognitionTask[];
  };
  const typed = shots as PlanShot[];
  const invalid = typed.filter((s) => {
    const d = Number(s.durationSec ?? 0);
    return !s.title || !(s.videoPrompt || s.prompt) || d < minSeconds || d > maxSeconds;
  });
  if (!typed.length) return fail(c as never, 400, "PLAN_INVALID", "拆镜方案为空，未替换现有分镜");
  if (invalid.length > 0) {
    return fail(c as never, 400, "PLAN_INVALID", `有 ${invalid.length} 个分镜不符合时长或缺少必要字段`);
  }
  const validation = validateResplitPlan(
    {
      shots: typed,
      ...(storyPlanInput !== undefined && storyPlanInput !== null ? { storyPlan: storyPlanInput } : {}),
    },
    {
      minSeconds, maxSeconds, targetSeconds,
      narrativeEnhancement: body.narrativeEnhancement !== false,
      cognitionBrief: resplitOptions.cognitionBrief,
      productionBrief: project.brief,
      knownCharacterNames: resplitOptions.knownCharacterNames,
      allowedGenericCharacterNames: resplitOptions.allowedGenericCharacterNames,
    },
    source,
  );
  if (validation.problems.length > 0) {
    return fail(c as never, 400, "PLAN_INVALID", validation.problems.join("；"));
  }
  const plannedTotalSeconds = typed.reduce((sum, shot) => sum + Number(shot.durationSec ?? 0), 0);
  if (targetSeconds > 0 && plannedTotalSeconds > targetSeconds) {
    return fail(
      c as never,
      400,
      "PLAN_TOTAL_EXCEEDED",
      `计划总时长 ${plannedTotalSeconds} 秒，超过硬上限 ${targetSeconds} 秒；禁止应用。`,
    );
  }

  const previousCausality = getEpisodeCausality(episode.id);
  const applied = replaceEpisodeShots(
    episode.id,
    typed.map((s) => ({
      title: String(s.title),
      durationMs: Math.round(Number(s.durationSec) * 1000),
      // shots.prompt 作为默认（取信息最全的视频提示词）；
      // 图片能力会在生成时改从 spec.imagePrompt 取，见 promptForCapability
      prompt: String(s.videoPrompt ?? s.prompt),
      specJson: JSON.stringify(s),
      focusCharacters: s.focusCharacters ?? [],
      cognitionTasks: s.cognitionTasks ?? [],
    })),
    { force: body.force === true },
  );
  if (!applied.ok) {
    // "需要用户确认"是业务结果，不是接口错误——用 200 + applied:false 表达，
    // 免得浏览器控制台冒红字，把一次正常确认流程显示得像故障。
    return c.json({
      ok: true,
      applied: false as const,
      blocked: applied.blocked ?? null,
      message: applied.error,
    });
  }
  const cognition = getEpisodeCognitionPlan(episode.id)?.enabled
    ? buildEpisodeCognitionPlan(episode.id, { enabled: true, applyToShots: true })
    : null;
  // 拆镜应用后同步落库显式因果计划；旧调用方没带 storyPlan 时从新分镜如实派生并标记待核对。
  let causality = null;
  let causalityWarning: string | null = null;
  try {
    const storyPlan = validation.storyPlan;
    const hasValidFormalPlan = previousCausality.plan.nodes.length > 0
      && !previousCausality.derived
      && previousCausality.status !== "missing"
      && previousCausality.status !== "stale";
    if (storyPlan) {
      const derivedPlan = storyPlan.derived === true;
      if (derivedPlan && hasValidFormalPlan) {
        // 旧格式只能派生待核对计划；本集已有有效正式计划时保留原计划并提示，
        // 不能静默用派生结果覆盖人工维护/已确认的正式因果计划。
        causality = getEpisodeCausality(episode.id);
        causalityWarning = "本集已有有效正式因果计划；旧格式方案缺少 storyPlan，自动派生计划不会静默覆盖原正式计划，请人工核对后重新保存或确认因果计划。";
      } else {
        causality = saveEpisodeCausalityPlan(episode.id, storyPlan, {
          confirm: false,
          preserveDerived: derivedPlan,
        });
      }
    } else if (hasValidFormalPlan) {
      causality = getEpisodeCausality(episode.id);
      causalityWarning = "传入方案未能解析出有效 storyPlan，已保留本集原有正式因果计划，未用自动派生计划静默覆盖。";
    } else {
      causality = deriveEpisodeCausalityPlan(episode.id);
    }
  } catch (error) {
    causalityWarning = error instanceof Error ? error.message : String(error);
  }
  recordEpisodePlanningCompletion(episode.id, planningRunId, "resplit", {
    minSeconds, maxSeconds, targetSeconds, narrativeEnhancement: body.narrativeEnhancement !== false,
  });
  return c.json({
    ok: true,
    applied: true as const,
    result: applied,
    shots: listShots(episode.id).map((s) => ({
      id: s.id, code: s.code, title: s.title, durationMs: s.durationMs,
    })),
    cognition,
    causality,
    warnings: validation.advisories,
    ...(causalityWarning ? { causalityWarning } : {}),
  });
});

api.get("/episodes/:id/management-impact", (c) => {
  const impact = getEpisodeManagementImpact(c.req.param("id"));
  if (!impact) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  return c.json({ ok: true, impact });
});

api.post("/episodes/:id/management-reset", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { confirmCode?: string };
  try {
    return c.json({ ok: true, result: resetEpisodeForManagement(c.req.param("id"), body.confirmCode ?? "") });
  } catch (error) {
    if (!(error instanceof EpisodeManagementError)) throw error;
    const coded = error;
    const status = coded.code === "EPISODE_NOT_FOUND" ? 404 : coded.code === "EPISODE_MANAGEMENT_BLOCKED" ? 409 : 400;
    return fail(c as never, status, coded.code ?? "EPISODE_RESET_FAILED", coded.message || String(error));
  }
});

api.delete("/episodes/:id", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { confirmCode?: string };
  try {
    return c.json({ ok: true, result: deleteEpisodeForManagement(c.req.param("id"), body.confirmCode ?? "") });
  } catch (error) {
    if (!(error instanceof EpisodeManagementError)) throw error;
    const coded = error;
    const status = coded.code === "EPISODE_NOT_FOUND" ? 404 : coded.code === "EPISODE_MANAGEMENT_BLOCKED" ? 409 : 400;
    return fail(c as never, status, coded.code ?? "EPISODE_DELETE_FAILED", coded.message || String(error));
  }
});

api.get("/episodes/:id/shots", (c) => {
  const episodeId = c.req.param("id"), keyframeShotIds = preferredKeyframeShotIds(episodeId);
  return c.json({
    ok: true,
    shots: listShots(episodeId).map((shot) => ({
      ...shot,
      hasPreferredKeyframe: keyframeShotIds.has(shot.id),
      hasPreferredVideo: hasSelectedAsset(shot.id, "video"),
    })),
  });
});

// ── 独立总装模块 ──────────────────────────────────────────────────
api.get("/assemblies/candidates", (c) => c.json({
  ok: true,
  candidates: listAssemblyCandidates(c.req.query("dramaId")),
}));

api.get("/assemblies", (c) => c.json({ ok: true, assemblies: listAssemblies(c.req.query("dramaId")) }));

api.post("/assemblies", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { episodeId?: string };
  if (!body.episodeId) return fail(c as never, 400, "EPISODE_REQUIRED", "缺少 episodeId");
  const result = await createAssemblyFromEpisode(body.episodeId);
  if (!result.ok) return fail(c as never, 404, "EPISODE_NOT_FOUND", result.error);
  return c.json({ ok: true, assembly: result.assembly }, 201);
});

api.get("/assemblies/:id", (c) => {
  const assembly = getAssembly(c.req.param("id"));
  if (!assembly) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  return c.json({ ok: true, assembly });
});

api.get("/assemblies/:id/previs-rework", (c) => {
  try {
    return c.json({ ok: true, review: buildAssemblyPrevisReview(c.req.param("id")) });
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, coded.code === "ASSEMBLY_NOT_FOUND" || coded.code === "EPISODE_NOT_FOUND" ? 404 : 400,
      coded.code ?? "PREVIS_REWORK_FAILED", coded.message || String(error));
  }
});

api.post("/assemblies/:id/previs-rework/repair-plan", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { shotId?: unknown; instructions?: unknown };
  if (typeof body.shotId !== "string" || !body.shotId.trim()) {
    return fail(c as never, 400, "SHOT_REQUIRED", "缺少要修复的分镜 ID");
  }
  try {
    return c.json({
      ok: true,
      plan: prepareLocalShotRepair(
        c.req.param("id"),
        body.shotId.trim(),
        typeof body.instructions === "string" ? body.instructions : undefined,
      ),
    });
  } catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, coded.code === "SHOT_NOT_FOUND" || coded.code === "ASSEMBLY_NOT_FOUND" ? 404 : 409,
      coded.code ?? "LOCAL_REPAIR_PLAN_FAILED", coded.message || String(error));
  }
});

api.get("/assemblies/:id/versions", (c) => {
  const assembly = getAssembly(c.req.param("id"));
  if (!assembly) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const versions = listAssemblyVersionEntries(assembly.id);
  const from = c.req.query("from") ?? versions.find((version) => !version.isCurrent)?.id ?? "current";
  const to = c.req.query("to") ?? "current";
  return c.json({ ok: true, versions, diff: compareAssemblyVersionDiff(versions, from, to) });
});

api.get("/assemblies/:id/versions/compare", (c) => {
  const assembly = getAssembly(c.req.param("id"));
  if (!assembly) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const versions = listAssemblyVersionEntries(assembly.id);
  const from = c.req.query("from") ?? versions.find((version) => !version.isCurrent)?.id ?? "current";
  const to = c.req.query("to") ?? "current";
  const diff = compareAssemblyVersionDiff(versions, from, to);
  if (!diff) return fail(c as never, 404, "ASSEMBLY_VERSION_NOT_FOUND", "找不到要对比的总装版本");
  return c.json({ ok: true, diff });
});

api.patch("/assemblies/:id", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { title?: string; clips?: AssemblyClip[]; excludedShotIds?: string[]; historyReason?: string };
  const result = await saveAssembly(c.req.param("id"), body);
  if (!result.ok) return fail(c as never, 409, "ASSEMBLY_SAVE_FAILED", result.error);
  return c.json({ ok: true, assembly: result.assembly });
});

api.post("/assemblies/:id/undo", (c) => {
  const result = undoAssemblyEdit(c.req.param("id"));
  if (!result.ok) return fail(c as never, 409, "ASSEMBLY_UNDO_FAILED", result.error);
  return c.json({ ok: true, assembly: result.assembly, undoneReason: result.undoneReason });
});

api.post("/assemblies/:id/clips/:clipId/remove-range", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    startSourceMs?: number;
    endSourceMs?: number;
    confirmSpeech?: boolean;
  };
  const result = await removeAssemblyClipRange(
    c.req.param("id"),
    c.req.param("clipId"),
    Number(body.startSourceMs),
    Number(body.endSourceMs),
    body.confirmSpeech === true,
  );
  if (!result.ok) return fail(c as never, 409, "ASSEMBLY_REMOVE_RANGE_FAILED", result.error);
  return c.json(result);
});

api.post("/assemblies/:id/clips/:clipId/split", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { atSourceMs?: number };
  const result = await splitAssemblyClip(c.req.param("id"), c.req.param("clipId"), Number(body.atSourceMs));
  if (!result.ok) return fail(c as never, 409, "ASSEMBLY_SPLIT_CLIP_FAILED", result.error);
  return c.json(result);
});

api.delete("/assemblies/:id/clips/:clipId", async (c) => {
  const result = await deleteAssemblyClip(c.req.param("id"), c.req.param("clipId"));
  if (!result.ok) return fail(c as never, 409, "ASSEMBLY_DELETE_CLIP_FAILED", result.error);
  return c.json(result);
});

api.get("/assemblies/:id/ai-messages", (c) => {
  const assembly = assemblyIdentity(c.req.param("id"));
  if (!assembly) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  return c.json({ ok: true, messages: listAssemblyAiMessages(assembly.id) });
});

api.post("/assemblies/:id/ai-ask", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { message?: string; profileId?: string };
  if (!body.message?.trim()) return fail(c as never, 400, "MESSAGE_REQUIRED", "请输入要分析的问题");
  const assembly = assemblyIdentity(c.req.param("id"));
  if (!assembly) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const profileId = workflowProfileForMode({ mode: automationModeForDramaId(assembly.dramaId), key: "kernel.engine.assembly-director.text", capability: "text", requestedProfileId: body.profileId });
  const result = await askAssemblyAdvisor(assembly.id, body.message, { profileId });
  if (!result.ok) return fail(c as never, 502, "AI_ADVISOR_FAILED", result.error);
  return c.json({ ok: true, answer: result.answer, profileLabel: result.profileLabel, messages: result.messages });
});

api.post("/assemblies/:id/director-run", async (c) => {
  const assemblyId = c.req.param("id");
  const assembly = assemblyIdentity(assemblyId);
  if (!assembly) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  if (automationModeForDramaId(assembly.dramaId) === "deepseek") {
    return fail(c as never, 409, "AUTOMATION_MODE_VISUAL_CHANNEL_DISABLED", "当前为 DeepSeek 模式，没有可用的视觉审片通道；请使用人工精修，或切换 Codex 纯血或 Gemini纯血模式。");
  }
  const body = (await c.req.json().catch(() => ({}))) as { profileId?: string };
  const runKey = `manual:safe-director-v2:${newId("adr")}`;
  const result = await runSafeAssemblyDirector(assemblyId, runKey, { profileId: body.profileId });
  if (!result.ok) return fail(c as never, 502, "ASSEMBLY_DIRECTOR_FAILED", result.error);
  return c.json({
    ok: true,
    assembly: result.assembly,
    summary: result.summary,
    messages: listAssemblyAiMessages(assemblyId),
  });
});

api.get("/assemblies/:id/director-evidence/:analysisId/:fileName", async (c) => {
  const path = directorEvidenceFile(c.req.param("id"), c.req.param("analysisId"), c.req.param("fileName"));
  if (!path) return fail(c as never, 404, "DIRECTOR_EVIDENCE_NOT_FOUND", "视觉定位证据不存在");
  return serveMediaRange(c, path, "image/jpeg");
});

api.post("/assemblies/:id/auto-trim", async (c) => {
  const result = await autoTrimAssembly(c.req.param("id"));
  if (!result) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  return c.json({ ok: true, assembly: result.assembly, changes: result.changes });
});

api.post("/assemblies/:id/resync", async (c) => {
  const assembly = await resyncAssembly(c.req.param("id"));
  if (!assembly) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  return c.json({ ok: true, assembly });
});

api.post("/assemblies/:id/qc", async (c) => {
  const report = await runQc(c.req.param("id"));
  if (!report) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  return c.json({ ok: true, report, assembly: getAssembly(c.req.param("id")) });
});

api.post("/assemblies/:id/render", async (c) => {
  const result = await queueAssemblyRender(c.req.param("id"));
  if (!result.ok) return fail(c as never, 409, "ASSEMBLY_RENDER_BLOCKED", result.error);
  return c.json({ ok: true, render: result.render }, 202);
});

api.get("/assembly-renders", (c) => {
  const limit = Number(c.req.query("limit") ?? 50) || 50;
  return c.json({ ok: true, renders: listAssemblyRenderFeed(limit, c.req.query("dramaId")) });
});

api.get("/assembly-renders/:id", (c) => {
  const render = getAssemblyRender(c.req.param("id"));
  if (!render) return fail(c as never, 404, "RENDER_NOT_FOUND", "渲染任务不存在");
  return c.json({ ok: true, render });
});

api.post("/assembly-renders/:id/priority", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { pinned?: boolean };
  const result = prioritizeQueuedAssemblyRender(c.req.param("id"), body.pinned !== false);
  if (!result.ok && result.reason === "not_found") return fail(c as never, 404, "RENDER_NOT_FOUND", "渲染任务不存在");
  if (!result.ok) return fail(c as never, 409, "RENDER_ALREADY_STARTED", "只有排队中的母版渲染可以调整优先级");
  return c.json({ ok: true, render: result.render });
});

api.get("/assemblies/:id/renders", (c) => {
  const assembly = assemblyIdentity(c.req.param("id"));
  if (!assembly) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  return c.json({ ok: true, renders: listAssemblyRenders(assembly.id) });
});

api.get("/assembly-renders/:id/file", async (c) => {
  const blocked = publicDownloadDenied(c, Boolean(c.req.query("download")));
  if (blocked) return blocked;
  const render = getAssemblyRender(c.req.param("id"));
  if (!render?.outputPath) return fail(c as never, 404, "RENDER_FILE_NOT_FOUND", "成片文件不存在");
  return serveMediaRange(
    c,
    render.outputPath,
    "video/mp4",
    c.req.query("download") ? (assemblyRenderDownloadName(render.id) ?? "assembly.mp4") : undefined,
  );
});

// ── 发行中心 ─────────────────────────────────────────────────────
function distributionPlatform(value: unknown): DistributionPlatform | null {
  const normalized = String(value ?? "");
  return (DISTRIBUTION_PLATFORMS as readonly string[]).includes(normalized)
    ? normalized as DistributionPlatform
    : null;
}

api.get("/distribution/channels", (c) => {
  const dramaId = String(c.req.query("dramaId") ?? "").trim();
  if (!dramaId) return fail(c as never, 400, "DRAMA_REQUIRED", "发行中心需要明确项目");
  if (!getDrama(dramaId)) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧项目不存在");
  return c.json({ ok: true, channels: listDistributionChannels(dramaId) });
});

api.patch("/distribution/channels/:platform", async (c) => {
  const dramaId = String(c.req.query("dramaId") ?? "").trim();
  const platform = distributionPlatform(c.req.param("platform"));
  if (!dramaId || !platform) return fail(c as never, 400, "DISTRIBUTION_CHANNEL_INVALID", "发行平台或项目无效");
  const body = (await c.req.json().catch(() => ({}))) as {
    accountLabel?: string; enabled?: boolean; config?: Record<string, unknown>;
  };
  return c.json({ ok: true, channel: updateDistributionChannel(dramaId, platform, body) });
});

api.get("/distribution/candidates", (c) => {
  const dramaId = String(c.req.query("dramaId") ?? "").trim();
  const platformValue = String(c.req.query("platform") ?? "kuaishou");
  const platform = distributionPlatform(platformValue);
  if (!dramaId) return fail(c as never, 400, "DRAMA_REQUIRED", "发行中心需要明确项目");
  if (!platform) return fail(c as never, 400, "PLATFORM_INVALID", "暂不支持该发行平台");
  return c.json({ ok: true, candidates: listDistributionCandidates(dramaId, platform) });
});

api.get("/distribution/tasks", (c) => {
  const dramaId = String(c.req.query("dramaId") ?? "").trim() || undefined;
  const platformValue = c.req.query("platform");
  const platform = platformValue ? distributionPlatform(platformValue) : undefined;
  if (platformValue && !platform) return fail(c as never, 400, "PLATFORM_INVALID", "暂不支持该发行平台");
  const status = c.req.query("status");
  if (status && !(DISTRIBUTION_TASK_STATUSES as readonly string[]).includes(status)) return fail(c as never, 400, "STATUS_INVALID", "未知的发行任务状态");
  if (c.req.query("view") === "summary") return c.json({ ok: true, tasks: listDistributionTaskSummaries({
    dramaId, platform: platform ?? undefined, status: status as DistributionTaskStatus | undefined, limit: Number(c.req.query("limit") ?? 100),
  }) });
  return c.json({ ok: true, tasks: listDistributionTasks(dramaId, platform ?? undefined) });
});

api.get("/distribution/tasks/:id", (c) => {
  const task = getDistributionTask(c.req.param("id"));
  if (!task) return fail(c as never, 404, "DISTRIBUTION_TASK_NOT_FOUND", "发行任务不存在");
  return c.json({ ok: true, task });
});

api.get("/distribution/tasks/:id/cover", (c) => {
  const task = getDistributionTask(c.req.param("id"));
  if (!task) return fail(c as never, 404, "DISTRIBUTION_TASK_NOT_FOUND", "发行任务不存在");
  const landscape = task.platform === "bilibili" && c.req.query("kind") === "16x9";
  const cover = distributionPoster(landscape ? task.coverLandscapePath : task.coverPath, landscape ? "16:9" : task.platform === "bilibili" ? "4:3" : "3:4");
  if (!cover?.exists || !cover.valid) return fail(c as never, 404, "DISTRIBUTION_COVER_NOT_FOUND", `${cover?.requiredRatio ?? "发行"} 封面不存在`);
  const extension = extname(cover.path).toLowerCase();
  return serveMediaRange(c, cover.path, extension === ".png" ? "image/png" : "image/jpeg");
});

api.get("/distribution/renders/:id/cover", (c) => {
  const render = getAssemblyRender(c.req.param("id"));
  if (!render) return fail(c as never, 404, "RENDER_NOT_FOUND", "成片不存在");
  const assembly = getAssembly(render.assemblyId);
  if (!assembly) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const episode = getEpisode(assembly.episodeId);
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const platform = distributionPlatform(c.req.query("platform")) ?? "kuaishou";
  const kind = c.req.query("kind");
  const cover = platform === "bilibili"
    ? kind === "16x9" ? findBilibiliPosters(episode.code, episode.title).sixteenByNine : findBilibiliPosters(episode.code, episode.title).fourByThree
    : findKuaishouPoster(episode.code, episode.title);
  if (!cover?.exists || !cover.valid) return fail(c as never, 404, "DISTRIBUTION_COVER_NOT_FOUND", `没有匹配的${platform === "bilibili" ? kind === "16x9" ? " B站 16:9" : " B站 4:3" : " 3:4"}封面`);
  const extension = extname(cover.path).toLowerCase();
  return serveMediaRange(c, cover.path, extension === ".png" ? "image/png" : "image/jpeg");
});

api.post("/distribution/tasks", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { dramaId?: string; platform?: string; renderId?: string };
  const platform = distributionPlatform(body.platform);
  if (!body.dramaId || !body.renderId || !platform) {
    return fail(c as never, 400, "DISTRIBUTION_TASK_INVALID", "必须选择项目、平台和成片");
  }
  const result = createDistributionTask({ dramaId: body.dramaId, platform, renderId: body.renderId });
  if (!result.ok) return fail(c as never, 409, "DISTRIBUTION_TASK_BLOCKED", result.error);
  return c.json({ ok: true, task: result.task, reused: result.reused === true }, result.reused ? 200 : 201);
});

api.patch("/distribution/tasks/:id", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const result = updateDistributionTask(c.req.param("id"), body as never);
  if (!result.ok) return fail(c as never, 409, "DISTRIBUTION_TASK_UPDATE_BLOCKED", result.error);
  return c.json({ ok: true, task: result.task });
});

api.post("/distribution/tasks/:id/actions/:action", async (c) => {
  const allowed = [
    "prepare-assisted", "manual-published", "manual-rejected", "manual-needs-revision",
    "queue-prepare", "preparing", "prepared", "confirm-publish", "publishing",
    "reconcile-manual", "reconciling", "platform-reviewing", "platform-scheduled", "published", "rejected", "needs-revision", "failed", "reset-remote-deleted", "cancel", "pin", "unpin",
  ] as const;
  const action = c.req.param("action") as typeof allowed[number];
  if (!(allowed as readonly string[]).includes(action)) return fail(c as never, 400, "DISTRIBUTION_ACTION_INVALID", "未知发行操作");
  const detail = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = transitionDistributionTask(c.req.param("id"), action, detail);
  if (!result.ok) return fail(c as never, 409, "DISTRIBUTION_TRANSITION_BLOCKED", result.error);
  return c.json({ ok: true, task: result.task });
});

// ── 人物标注（总装阶段“新人物首次出场”名片）─────────────────
api.get("/dramas/:id/character-labels", (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  return c.json({ ok: true, labels: listCharacterLabels(drama.id) });
});

api.post("/dramas/:id/character-labels/ensure", (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  const result = ensureCharacterLabels(drama.id);
  if (!result.ok) return fail(c as never, 404, "DRAMA_NOT_FOUND", result.error);
  return c.json({ ok: true, created: result.created, labels: result.labels });
});

api.post("/dramas/:id/character-labels", async (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = upsertCharacterLabel(drama.id, body as never);
  if (!result.ok) return fail(c as never, 400, "CHARACTER_LABEL_INVALID", result.error);
  return c.json({ ok: true, label: result.label }, 201);
});

api.delete("/dramas/:id/character-labels/:labelId", (c) => {
  const drama = getDrama(c.req.param("id"));
  if (!drama) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  const label = getCharacterLabel(c.req.param("labelId"));
  if (!label || label.dramaId !== drama.id) return fail(c as never, 404, "CHARACTER_LABEL_NOT_FOUND", "人物标注不存在");
  deleteCharacterLabel(label.id);
  return c.json({ ok: true });
});

api.get("/assemblies/:id/subtitles", (c) => {
  const assembly = assemblyIdentity(c.req.param("id"));
  if (!assembly) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  return c.json({ ok: true, track: getAssemblySubtitleTrack(assembly.id) });
});

api.get("/assemblies/:id/upscale", (c) => {
  if (!assemblyIdentity(c.req.param("id"))) return fail(c as never,404,"ASSEMBLY_NOT_FOUND","总装不存在");
  return c.json({ok:true,upscale:assemblyUpscaleInfo(c.req.param("id"))});
});
api.get("/assemblies/:id/status", (c) => {
  const assemblyId = c.req.param("id");
  if (!assemblyIdentity(assemblyId)) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  return c.json(withAssemblyStatusReads(() => ({ ok: true,
    subtitles: getAssemblySubtitleTrack(assemblyId), upscale: assemblyUpscaleInfo(assemblyId),
  })));
});
api.patch("/assemblies/:id/delivery-mode", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  try { return c.json({ok:true,upscale:setAssemblyDeliveryMode(c.req.param("id"),body.mode)}); }
  catch(error) { if(error instanceof UpscaleError) return fail(c as never,error.status,error.code,error.message); throw error; }
});
api.get("/assemblies/:id/upscale/feature", async (c) => {
  try {
    const blocked = publicDownloadDenied(c, c.req.query("download") === "1");
    if (blocked) return blocked;
    const preview=c.req.query("variant")==="preview";
    const path=assemblyFeatureFile(c.req.param("id"),c.req.query("featureId") ?? "",preview);
    const response=await serveMediaRange(c,path,"video/mp4");
    const name=preview ? `${basename(path,extname(path))}_兼容预览_勿用于超分.mp4` : basename(path);
    if(c.req.query("download") === "1") response.headers.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    return response;
  } catch(error) { if(error instanceof UpscaleError) return fail(c as never,error.status,error.code,error.message); throw error; }
});
api.post("/assemblies/:id/upscale/feature/refresh", async (c) => {
  const body=await c.req.json().catch(()=>({}));
  try {return c.json({ok:true,upscale:await refreshAssemblyFeatureSoundtrack(c.req.param("id"),String(body.featureId ?? ""))});}
  catch(error) {
    if(error instanceof UpscaleError)return fail(c as never,error.status,error.code,error.message);
    return fail(c as never,409,"UPSCALE_FEATURE_REFRESH_FAILED",error instanceof Error?error.message:String(error));
  }
});
api.post("/assemblies/:id/upscale/feature/export",async(c)=>{
  const body=await c.req.json().catch(()=>({}));
  try{return c.json({ok:true,upscale:await exportLatestAssemblyFeature(c.req.param("id"),body.preview===true)});}
  catch(error){
    if(error instanceof UpscaleError)return fail(c as never,error.status,error.code,error.message);
    return fail(c as never,409,"UPSCALE_FEATURE_EXPORT_FAILED",error instanceof Error?error.message:String(error));
  }
});
// 一键超分：导出待超分正片 → 调用本机超分命令 → 自动接收并续跑正式总装。
api.get("/assemblies/:id/upscale/auto", (c) => c.json({ ok: true, ...autoUpscaleStatus(c.req.param("id")) }));
api.post("/assemblies/:id/upscale/auto", async (c) => {
  try { return c.json({ ok: true, ...(await startAutoUpscale(c.req.param("id"))) }); }
  catch (error) {
    if (error instanceof UpscaleAutoError) return fail(c as never, error.status, error.code, error.message);
    if (error instanceof UpscaleError) return fail(c as never, error.status, error.code, error.message);
    throw error;
  }
});
api.post("/assemblies/:id/upscale/auto/cancel", (c) => {
  try { return c.json({ ok: true, ...cancelAutoUpscale(c.req.param("id")) }); }
  catch (error) {
    if (error instanceof UpscaleAutoError) return fail(c as never, error.status, error.code, error.message);
    throw error;
  }
});

api.post("/assemblies/:id/upscale/upload", async (c) => {
  const id=c.req.param("id"), body=await c.req.parseBody(), file=body.file;
  if(!(file instanceof File)) return fail(c as never,400,"FILE_REQUIRED","请选择超分后的正片视频");
  try {
    const upscale=await uploadAssemblyUpscale(id,String(body.featureId ?? ""),file);
    const resumed=resumeAwaitingAssemblyUpscale(id);
    const activeOwner=get<{id:string;status:string}>(`SELECT p.id,p.status FROM episode_pipelines p JOIN assemblies a ON a.episode_id=p.episode_id
      WHERE a.id=? AND p.status IN ('running','waiting-upload','paused','attention','cancelled')
        AND json_extract(p.state_json,'$.assemblyId')=a.id`,id);
    // An explicit manual upload-and-assemble request owns only local packaging.
    // It can leave a stopped episode run intact and queue an independent final;
    // legacy/save-only clients and active episode owners retain their fences.
    const independentFinal=body.assembleFinal === "true" && Boolean(activeOwner && ["paused","cancelled"].includes(activeOwner.status));
    const queued=!resumed && (!activeOwner || independentFinal) && !upscale.finalReady ? queueAssemblySubtitleRender(id) : undefined;
    return c.json({ok:true,upscale,resumed,queued:queued?.ok ?? false,independentFinal:independentFinal && Boolean(queued?.ok),
      message:resumed ? "超分正片已上传，原流水线继续正式总装" : queued?.ok ? "超分正片已上传，正式总装已排队"
        : queued && !queued.ok ? `超分正片已保存；${queued.error}，完成后点击生成正式成片`
        : upscale.finalReady ? "正式成片已完成，可直接下载"
        : activeOwner && ["paused","cancelled"].includes(activeOwner.status) ? "超分正片已保存；原自动化已暂停或取消，请点击生成正式成片，单独完成总装"
        : "超分正片已保存；等待原流水线接续正式总装"},201);
  } catch(error) { if(error instanceof UpscaleError) return fail(c as never,error.status,error.code,error.message); throw error; }
});

api.get("/assembly-subtitles", (c) => {
  const limit = Number(c.req.query("limit") ?? 50);
  return c.json({ ok: true, tracks: listAssemblySubtitleFeed(limit, c.req.query("dramaId"), c.req.query("view") === "summary") });
});

api.post("/assembly-subtitles/:id/priority", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { pinned?: boolean };
  const result = prioritizeQueuedAssemblySubtitle(c.req.param("id"), body.pinned !== false);
  if (!result.ok && result.reason === "not_found") return fail(c as never, 404, "SUBTITLE_NOT_FOUND", "字幕任务不存在");
  if (!result.ok) return fail(c as never, 409, "SUBTITLE_ALREADY_STARTED", "只有排队中的字幕渲染可以调整优先级");
  return c.json({ ok: true, track: result.track });
});

/** 总装页面直接用 assemblyId 访问人物标注，避免前端再取一次 dramaId。 */
function assemblyIdentity(assemblyId: string) {
  return get<{ id: string; episodeId: string; dramaId: string }>(
    "SELECT a.id,a.episode_id AS episodeId,e.drama_id AS dramaId FROM assemblies a JOIN episodes e ON e.id=a.episode_id WHERE a.id=?", assemblyId,
  );
}

function dramaIdForAssembly(assemblyId: string): string | null {
  return assemblyIdentity(assemblyId)?.dramaId ?? null;
}

api.get("/assemblies/:id/character-labels", (c) => {
  const dramaId = dramaIdForAssembly(c.req.param("id"));
  if (!dramaId) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  return c.json({ ok: true, labels: listCharacterLabels(dramaId) });
});

api.post("/assemblies/:id/character-labels/ensure", (c) => {
  const dramaId = dramaIdForAssembly(c.req.param("id"));
  if (!dramaId) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const result = ensureCharacterLabels(dramaId);
  if (!result.ok) return fail(c as never, 404, "DRAMA_NOT_FOUND", result.error);
  return c.json({ ok: true, created: result.created, labels: result.labels });
});

api.post("/assemblies/:id/character-labels", async (c) => {
  const dramaId = dramaIdForAssembly(c.req.param("id"));
  if (!dramaId) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = upsertCharacterLabel(dramaId, body as never);
  if (!result.ok) return fail(c as never, 400, "CHARACTER_LABEL_INVALID", result.error);
  return c.json({ ok: true, label: result.label });
});

api.patch("/assemblies/:id/character-labels/batch", async (c) => {
  const dramaId = dramaIdForAssembly(c.req.param("id"));
  if (!dramaId) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const body = (await c.req.json().catch(() => ({}))) as {
    labels?: CharacterLabelEdit[]; expectedUpdatedAt?: Record<string, string>;
  };
  const result = saveCharacterLabelBatch(dramaId, body);
  if (!result.ok) return fail(c as never, result.conflict ? 409 : 400,
    result.conflict ? "CHARACTER_LABEL_CONFLICT" : "CHARACTER_LABEL_INVALID", result.error);
  return c.json({ ok: true, saved: result.saved, labels: result.labels });
});

api.delete("/assemblies/:id/character-labels/:labelId", (c) => {
  const dramaId = dramaIdForAssembly(c.req.param("id"));
  if (!dramaId) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const label = getCharacterLabel(c.req.param("labelId"));
  if (!label || label.dramaId !== dramaId) return fail(c as never, 404, "CHARACTER_LABEL_NOT_FOUND", "人物标注不存在");
  deleteCharacterLabel(label.id);
  return c.json({ ok: true });
});

/** 片头片尾（前情回顾 / 下集预告）：按总装所属剧集读写。 */
function episodeIdForAssembly(assemblyId: string): string | null {
  return assemblyIdentity(assemblyId)?.episodeId ?? null;
}

api.get("/assemblies/:id/recaps", (c) => {
  const owner = get<{ episode_id: string; drama_id: string }>(
    "SELECT a.episode_id,e.drama_id FROM assemblies a JOIN episodes e ON e.id=a.episode_id WHERE a.id=?", c.req.param("id"));
  if (!owner) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const episodeId = owner.episode_id;
  const options = get<{ include_recap: number; include_preview: number; include_bgm: number; bgm_volume_db: number; bgm_ducking: number }>(
    "SELECT include_recap, include_preview, include_bgm, bgm_volume_db, bgm_ducking FROM assemblies WHERE id=?", c.req.param("id"),
  );
  return c.json({
    ok: true,
    dramaId: owner.drama_id,
    template: dramaRecapTemplate(owner.drama_id),
    segments: listRecapSegments(episodeId),
    includeRecap: Boolean(options?.include_recap),
    includePreview: Boolean(options?.include_preview),
    includeBgm: Boolean(options?.include_bgm),
    bgmVolumeDb: Number(options?.bgm_volume_db ?? DEFAULT_BGM_VOLUME_DB),
    bgmDucking: options ? Boolean(options.bgm_ducking) : true,
    bgm: assemblyBgmInfo(c.req.param("id")),
  });
});

api.get("/assemblies/:id/recaps/:kind/file", async (c) => {
  const episodeId = episodeIdForAssembly(c.req.param("id"));
  if (!episodeId) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const kind = c.req.param("kind") as RecapKind;
  if (!RECAP_KINDS.includes(kind)) return fail(c as never, 400, "RECAP_KIND_INVALID", "未知的片头片尾类型");
  const row = get<{ output_path: string | null }>(
    "SELECT output_path FROM assembly_recaps WHERE episode_id=? AND kind=?", episodeId, kind,
  );
  const segment = listRecapSegments(episodeId).find(item => item.kind === kind);
  if (segment?.sourceIssue) return fail(c as never, 409, "RECAP_SOURCE_INVALID", segment.sourceIssue);
  if (!row?.output_path) return fail(c as never, 404, "RECAP_NOT_FOUND", "片头片尾还没生成");
  const response = await serveMediaRange(c, row.output_path, "video/mp4");
  if (response.status === 404) return fail(c as never, 404, "RECAP_FILE_MISSING", "片头片尾文件不存在，请重新生成");
  return response;
});

api.post("/assemblies/:id/recaps/:kind/generate", async (c) => {
  const episodeId = episodeIdForAssembly(c.req.param("id"));
  if (!episodeId) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const kind = c.req.param("kind") as RecapKind;
  if (!RECAP_KINDS.includes(kind)) return fail(c as never, 400, "RECAP_KIND_INVALID", "未知的片头片尾类型");
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const result = queueRecapRender(episodeId, kind, body as never);
  if (!result.ok) return fail(c as never, 409, "RECAP_BLOCKED", result.error);
  return c.json({ ok: true, segment: result.segment });
});

api.delete("/assemblies/:id/recaps/:kind", (c) => {
  const episodeId = episodeIdForAssembly(c.req.param("id"));
  if (!episodeId) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const kind = c.req.param("kind") as RecapKind;
  if (!RECAP_KINDS.includes(kind)) return fail(c as never, 400, "RECAP_KIND_INVALID", "未知的片头片尾类型");
  clearRecapSegment(episodeId, kind);
  return c.json({ ok: true });
});

api.post("/assemblies/:id/bgm/upload", async (c) => {
  if (!episodeIdForAssembly(c.req.param("id"))) return fail(c as never,404,"ASSEMBLY_NOT_FOUND","总装不存在");
  const body = await c.req.parseBody();
  const file = body["file"];
  if (!(file instanceof File)) return fail(c as never,400,"FILE_REQUIRED","请选择 BGM 音频文件");
  try { return c.json({ok:true,bgm:await uploadAssemblyBgm(c.req.param("id"),file)},201); }
  catch(error) { if (error instanceof BgmError) return fail(c as never,error.status,error.code,error.message); throw error; }
});

api.get("/assemblies/:id/bgm/file", async (c) => {
  try {
    const mode = c.req.query("mode");
    if (mode && mode !== "default" && mode !== "custom") return fail(c as never,400,"BGM_MODE_INVALID","未知 BGM 模式");
    const path = assemblyBgmPath(c.req.param("id"),mode as "default" | "custom" | undefined);
    const mime = ({".mp3":"audio/mpeg",".wav":"audio/wav",".m4a":"audio/mp4",".aac":"audio/aac",".ogg":"audio/ogg",".flac":"audio/flac"} as Record<string,string>)[extname(path).toLowerCase()];
    return serveMediaRange(c,path,mime ?? "application/octet-stream");
  } catch(error) { if (error instanceof BgmError) return fail(c as never,error.status,error.code,error.message); throw error; }
});

api.patch("/assemblies/:id/recap-options", async (c) => {
  const episodeId = episodeIdForAssembly(c.req.param("id"));
  if (!episodeId) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const body = (await c.req.json().catch(() => ({}))) as { includeRecap?: boolean; includePreview?: boolean; includeBgm?: boolean; bgmVolumeDb?: number; bgmDucking?: boolean; bgmMode?: "default" | "custom" };
  if (body.bgmMode !== undefined && !["default","custom"].includes(body.bgmMode)) return fail(c as never,400,"BGM_MODE_INVALID","未知 BGM 模式");
  if (body.bgmVolumeDb !== undefined && !Number.isFinite(Number(body.bgmVolumeDb))) return fail(c as never,400,"BGM_VOLUME_INVALID","BGM 音量必须为有效数字");
  try { assertBgmEditable(c.req.param("id")); }
  catch(error) { if (error instanceof BgmError) return fail(c as never,error.status,error.code,error.message); throw error; }
  const current = get<{ include_recap: number; include_preview: number; include_bgm: number; bgm_volume_db: number; bgm_ducking: number }>(
    "SELECT include_recap, include_preview, include_bgm, bgm_volume_db, bgm_ducking FROM assemblies WHERE id=?", c.req.param("id"),
  );
  const volumeDb = body.bgmVolumeDb === undefined
    ? (current?.bgm_volume_db ?? DEFAULT_BGM_VOLUME_DB)
    : clampBgmVolumeDb(Number(body.bgmVolumeDb));
  run("BEGIN IMMEDIATE");
  try {
    const previousBgm=assemblyBgmSettings(c.req.param("id"));
    run(
      "UPDATE assemblies SET include_recap=?, include_preview=?, include_bgm=?, bgm_volume_db=?, bgm_ducking=?, updated_at=? WHERE id=?",
      body.includeRecap === undefined ? (current?.include_recap ?? 0) : body.includeRecap ? 1 : 0,
      body.includePreview === undefined ? (current?.include_preview ?? 0) : body.includePreview ? 1 : 0,
      body.includeBgm === undefined ? (current?.include_bgm ?? 0) : body.includeBgm ? 1 : 0,
      volumeDb,
      body.bgmDucking === undefined ? (current?.bgm_ducking ?? 1) : body.bgmDucking ? 1 : 0,
      new Date().toISOString(), c.req.param("id"),
    );
    if (body.bgmMode !== undefined) run("UPDATE assemblies SET bgm_mode=? WHERE id=?",body.bgmMode,c.req.param("id"));
    if (body.bgmVolumeDb !== undefined) rememberBgmVolumeDb(volumeDb);
    rememberUpscaleSoundtrackEdit(c.req.param("id"),previousBgm);
    run("COMMIT");
  } catch (error) {
    run("ROLLBACK");
    throw error;
  }
  return c.json({ ok: true });
});

api.post("/assemblies/:id/subtitles/sync-character-labels", (c) => {
  const assembly = assemblyIdentity(c.req.param("id"));
  if (!assembly) return fail(c as never, 404, "ASSEMBLY_NOT_FOUND", "总装不存在");
  const result = syncCharacterLabelCues(assembly.id);
  if (!result.ok) return fail(c as never, 409, "SUBTITLE_SYNC_BLOCKED", result.error);
  return c.json({ ok: true, added: result.added, track: result.track });
});

api.post("/assemblies/:id/subtitles/align", async (c) => {
  const {alignAssemblySubtitles}=await import("./assembly/subtitles.ts");
  const result=alignAssemblySubtitles(c.req.param("id"));
  if(!result.ok)return fail(c as never,409,"SUBTITLE_ALIGNMENT_BLOCKED",result.error);
  return c.json({ok:true,track:result.track},202);
});

api.post("/assemblies/:id/subtitles/generate", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { renderId?: string };
  const result = generateAssemblySubtitles(c.req.param("id"), body.renderId);
  if (!result.ok) return fail(c as never, 409, "SUBTITLE_GENERATE_BLOCKED", result.error);
  return c.json({ ok: true, track: result.track }, 201);
});

api.patch("/assemblies/:id/subtitles", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    cues?: AssemblySubtitleCue[];
    style?: Partial<AssemblySubtitleStyle>;
  };
  const result = saveAssemblySubtitles(c.req.param("id"), body);
  if (!result.ok) return fail(c as never, 409, "SUBTITLE_SAVE_BLOCKED", result.error);
  return c.json({ ok: true, track: result.track });
});

api.post("/assemblies/:id/subtitles/render", (c) => {
  const result = queueAssemblySubtitleRender(c.req.param("id"));
  if (!result.ok) return fail(c as never, 409, "SUBTITLE_RENDER_BLOCKED", result.error);
  return c.json({ ok: true, track: result.track }, 202);
});

api.get("/assembly-subtitles/:id/file", async (c) => {
  const rawKind = c.req.query("kind") ?? "video";
  if (rawKind !== "video" && rawKind !== "srt" && rawKind !== "ass") {
    return fail(c as never, 400, "SUBTITLE_FILE_KIND_INVALID", "字幕文件类型只支持 video、srt 或 ass");
  }
  const blocked = publicDownloadDenied(c, rawKind !== "video" || Boolean(c.req.query("download")));
  if (blocked) return blocked;
  const file = assemblySubtitleFile(c.req.param("id"), rawKind);
  if (!file) return fail(c as never, 404, "SUBTITLE_FILE_NOT_FOUND", "字幕文件不存在");
  const downloadName = assemblySubtitleDownloadName(c.req.param("id"), rawKind);
  if (rawKind === "video") {
    const playback = await prepareAssemblySubtitlePlayback(c.req.param("id"));
    if (!playback.ok) return fail(c as never, 500, "SUBTITLE_PLAYBACK_PREPARE_FAILED", playback.error);
    return serveMediaRange(c, playback.path, file.mime, c.req.query("download") ? downloadName : undefined);
  }
  return serveMediaRange(c, file.path, file.mime, downloadName);
});

api.post("/episodes/:id/shots", async (c) => {
  const episode = getEpisode(c.req.param("id"));
  if (!episode) return fail(c as never, 404, "EPISODE_NOT_FOUND", "剧集不存在");
  const body = (await c.req.json().catch(() => ({}))) as {
    code?: string; title?: string; ord?: number; durationMs?: number; prompt?: string; negativePrompt?: string;
  };
  if (!body.title?.trim()) return fail(c as never, 400, "TITLE_REQUIRED", "请填写分镜标题");
  return c.json({ ok: true, shot: createShot({ ...body, title: body.title.trim(), episodeId: episode.id }) }, 201);
});

api.get("/shots/:id", (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  if (c.req.query("view") === "nav") return c.json({ok:true,shot:{id:shot.id,episodeId:shot.episodeId,code:shot.code,title:shot.title,ord:shot.ord}});
  // 浏览工作台只读；旧周期对账由后台恢复器与显式保存入口执行。
  const shotEpisode = getEpisode(shot.episodeId);
  const shotDrama = shotEpisode ? getDrama(shotEpisode.dramaId) : undefined;
  const manualEditByAsset = new Map(listManualVideoEdits(shot.id, 100)
    .filter((edit) => edit.status === "succeeded")
    .map((edit) => [edit.outputAssetId, edit.id]));
  return c.json({
    ok: true,
    shot,
    dramaAspect: shotDrama?.aspectRatio ?? "3:4",
    dramaTitle: shotDrama?.title ?? "",
    dramaFaceGridEnabled: Boolean(shotDrama?.faceGridEnabled),
    assets: listAssets(shot.id).map((asset) => ({
      ...asset,
      manualEditId: manualEditByAsset.get(asset.id) ?? null,
      externalUpload: isExternalUploadedVideo(asset),
      identityQc: asset.kind === "video" ? getVideoIdentityQc(asset.id) : null,
      keyframeQc: asset.kind === "image" ? getKeyframeImageQc(asset.id) : null,
    })),
    references: listShotReferences(shot.id),
    assetRefs: listShotAssetRefs(shot.id),
    rejections: listRejections("shot", shot.id),
    videoPromptReadiness: videoPromptReadiness(shot),
    remediations: listRejectionRemediationCycles(shot.id),
    jobs: listJobs(20, shot.id),
    manualKeyframeQcPending: manualKeyframeQcPending(shot.id),
  });
});

api.patch("/shots/:id", async (c) => {
  const before = getShot(c.req.param("id"));
  if (!before) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const body = (await c.req.json().catch(() => ({}))) as {
    videoPrompt?: string;
    videoPromptModel?: string;
    remediationId?: string;
    videoPromptSourceSignature?: string;
    videoPromptReferenceManifest?: string;
  } & Record<string, unknown>;
  if (body.remediationId && body.keyframePrompt !== undefined) {
    const cycle = getRejectionRemediationCycle(body.remediationId);
    if (!cycle || cycle.shotId !== before.id || cycle.status !== "ready" || rejectionRemediationSuperseded(cycle)) {
      return fail(c as never, 409, "REMEDIATION_APPLY_BLOCKED", "驳回修复周期未就绪，或已有更新的优选产物；未改写当前镜头。");
    }
  }
  const synced = body.prompt !== undefined
    ? syncManualShotPrompt(
        String(body.prompt ?? ""),
        typeof body.specJson === "string" ? body.specJson : before.specJson,
      )
    : null;
  const withSyncedSpec = {
    ...body,
    ...(synced
      ? {
          specJson: synced.specJson,
          ...(synced.durationMs ? { durationMs: synced.durationMs } : {}),
        }
      : {}),
  };
  const withVideoPrompt = withSyncedSpec.videoPrompt === undefined
    ? withSyncedSpec
    : { ...withSyncedSpec, videoPrompt: stripManagedVideoPrompt(withSyncedSpec.videoPrompt) };
  // 关键帧提示词是人工可编辑的自由文本：只要正文仍按「左上/右上/左下/右下」分段，
  // 就以正文为准还原四格结构，避免面板结构与正文脱节后下游按「缺提示词」处理。
  const keyframePromptDraft = (withVideoPrompt as Record<string, unknown>).keyframePrompt;
  const derivedKeyframePanels = typeof keyframePromptDraft === "string" && keyframePromptDraft.trim()
    ? panelsFromKeyframePrompt(keyframePromptDraft)
    : undefined;
  const patch = derivedKeyframePanels
    ? { ...withVideoPrompt, keyframePanels: derivedKeyframePanels }
    : withVideoPrompt;
  if (typeof body.videoPrompt === "string") {
    const candidate = { ...before, ...patch } as typeof before;
    if (body.videoPromptSourceSignature && body.videoPromptSourceSignature !== videoSourceSignature(
      candidate, body.videoPromptModel ?? "", body.videoPromptReferenceManifest ?? "")) {
      return fail(c as never, 409, "VIDEO_PROMPT_SOURCE_CHANGED", "预览生成后剧情或优选参考图已改变，请重新写作；旧结果未覆盖。");
    }
    const source = videoSourceSignature(candidate, body.videoPromptModel ?? "", body.videoPromptReferenceManifest ?? "");
    const spec = fromJson<Record<string, unknown>>(videoPromptStamp(candidate, source,
      body.videoPromptModel ?? "", body.videoPromptReferenceManifest ?? ""), {});
    if (candidate.videoPrompt !== before.videoPrompt) {
      const reviews = { ...(spec.autoReview as Record<string, unknown> ?? {}) };
      if (!body.specJson) delete reviews.video;
      spec.autoReview = reviews;
    }
    (patch as Record<string, unknown>).specJson = JSON.stringify(spec);
  }
  const updated = updateShot(before.id, patch as never);
  if (!updated) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const remediation = body.keyframePrompt === undefined
    ? undefined
    : body.remediationId
      ? applyRejectionRemediation(body.remediationId, updated.id, updated.keyframePrompt)
      : markRejectionRemediationApplied(updated.id, updated.keyframePrompt);
  if (body.remediationId && body.keyframePrompt !== undefined && !remediation) {
    return fail(c as never, 409, "REMEDIATION_APPLY_BLOCKED", "提示词已保存，但对应驳回修复周期当前不可应用，请重新执行驳回修复。");
  }
  return c.json({ ok: true, shot: updated, remediation });
});

api.delete("/shots/:id", (c) => {
  deleteShot(c.req.param("id"));
  return c.json({ ok: true });
});

// ── 产物 ──────────────────────────────────────────────────────────
api.get("/shots/:id/continuity", (c) => {
  const preview = keyframeContinuityPreview(c.req.param("id"));
  if (!preview) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  return c.json({ ok: true, continuity: { ...preview, sceneRelation: sceneRelation(c.req.param("id")), firstFrame: firstFramePlan(c.req.param("id")) } });
});

api.patch("/shots/:id/first-frame", async (c) => {
  if (!getShot(c.req.param("id"))) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const body = await c.req.json().catch(() => ({})) as { mode?: FirstFrameMode };
  if (!body.mode || !["auto", "reference-only", "copy-last"].includes(body.mode)) return fail(c as never, 400, "FIRST_FRAME_MODE_INVALID", "请选择智能承接、仅参考或直接贴图");
  try { return c.json({ ok: true, plan: setFirstFrameMode(c.req.param("id"), body.mode) }); }
  catch (error) { return fail(c as never, 409, "FIRST_FRAME_MODE_BLOCKED", error instanceof Error ? error.message : String(error)); }
});

api.post("/shots/:id/assets/:assetId/copy-first-frame", async (c) => {
  const manualQc = !currentJobBusinessOwner() ? manualKeyframeQcContext(c.req.param("id")) : undefined;
  const body = await c.req.json().catch(() => ({})) as { expectedSignature?: string };
  if (!body.expectedSignature) return fail(c as never, 400, "FIRST_FRAME_SIGNATURE_REQUIRED", "请刷新并确认当前承接来源");
  try { return c.json({ ok: true, ...await applyFirstFrameToCandidate(c.req.param("id"), c.req.param("assetId"), body.expectedSignature, manualQc),
    note: manualQc
      ? "已生成新候选：上一镜右下替换本镜左上，其余三格原像素保留。已接入自动质检，结果会自动更新；原图与当前优选保留。"
      : "已生成新候选：上一镜右下替换本镜左上，其余三格原像素保留。原图与当前优选未改动，请自检或人工复核后优选。" }); }
  catch (error) { return fail(c as never, 409, "FIRST_FRAME_COMPOSE_BLOCKED", error instanceof Error ? error.message : String(error)); }
});

api.get("/shots/:id/prop-continuity", (c) => {
  if (!getShot(c.req.param("id"))) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const shotId = c.req.param("id");
  const approval = propContinuityApproval(shotId);
  const warnings = inspectPropContinuity(shotId, undefined, { includeApproved: true });
  return c.json({ ok: true, findings: approval.approved ? [] : warnings, warnings,
    approval, introductionIssues: propIntroductionIssues(shotId), ledger: propContinuityLedger(shotId) });
});

api.post("/shots/:id/prop-continuity/approval", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { approved?: boolean; note?: string };
  if (typeof body.approved !== "boolean" || (body.note !== undefined && typeof body.note !== "string"))
    return fail(c as never, 400, "PROP_APPROVAL_INVALID", "请选择人工特批或撤销特批");
  const result = setPropContinuityApproval(c.req.param("id"), body.approved, body.note);
  if (!result.ok) return fail(c as never, 404, "SHOT_NOT_FOUND", result.error);
  return c.json(result);
});

api.get("/shots/:id/prop-continuity/removal", (c) => {
  const plan = planPropRemoval(c.req.param("id"), c.req.query("propName") ?? "");
  if (!plan) return fail(c as never, 409, "PROP_REMOVAL_UNAVAILABLE", "没有可预览的道具删改方案");
  return c.json({ ok: true, plan });
});

api.post("/shots/:id/prop-continuity/removal", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { propName?: string; fingerprint?: string };
  const result = applyPropRemoval(c.req.param("id"), body.propName ?? "", body.fingerprint ?? "");
  if (!result.ok) return fail(c as never, 409, "PROP_REMOVAL_BLOCKED", result.error);
  return c.json(result);
});

api.post("/shots/:id/prop-continuity/verify", async (c) => {
  const body = await c.req.json().catch(() => ({})) as {
    propName?: string; state?: PropState; holder?: string; assetId?: string; panel?: PropPanel; note?: string;
  };
  if (!body.propName || !body.assetId || !body.state || !body.panel
    || !["worn", "held", "visible", "in-container", "released", "airborne", "falling", "on-ground", "absent"].includes(body.state)
    || !["first", "transition-1", "transition-2", "last"].includes(body.panel)) {
    return fail(c as never, 400, "PROP_STATE_INVALID", "请选择道具、优选关键帧图、格位和可见状态");
  }
  const result = recordPreferredPropState(c.req.param("id"), {
    propName: body.propName, state: body.state, holder: body.holder, assetId: body.assetId, panel: body.panel,
    note: body.note ?? "",
  });
  if (!result.ok) return fail(c as never, 409, "PROP_STATE_EVIDENCE_INVALID", result.error);
  return c.json(result);
});

api.patch("/shots/:id/scene-continuity", async (c) => {
  if (!getShot(c.req.param("id"))) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const body = await c.req.json().catch(() => ({})) as { mode?: SceneRelationMode | "auto"; note?: string };
  if (!body.mode || !["auto", "continuous", "same-location", "new-scene", "review"].includes(body.mode)) {
    return fail(c as never, 400, "SCENE_RELATION_INVALID", "请选择自动判断、无缝承接、同场景非连续、新场景或待复核");
  }
  try { return c.json({ ok: true, relation: setSceneRelation(c.req.param("id"), body.mode, body.note) }); }
  catch (error) { return fail(c as never, 409, "SCENE_RELATION_BLOCKED", error instanceof Error ? error.message : String(error)); }
});

api.get("/shots/:id/assets", (c) => c.json({
  ok: true,
  assets: listAssets(c.req.param("id")).map((asset) => ({
    ...asset,
    externalUpload: isExternalUploadedVideo(asset),
    identityQc: asset.kind === "video" ? getVideoIdentityQc(asset.id) : null,
    keyframeQc: asset.kind === "image" ? getKeyframeImageQc(asset.id) : null,
  })),
}));

api.post("/shots/:id/assets/:assetId/keyframe-qc", async (c) => {
  const shot = getShot(c.req.param("id"));
  const asset = getAsset(c.req.param("assetId"));
  if (!shot || !asset || asset.shotId !== shot.id || asset.kind !== "image") {
    return fail(c as never, 404, "KEYFRAME_NOT_FOUND", "找不到这个分镜的关键帧候选");
  }
  const body = (await c.req.json().catch(() => ({}))) as { profileId?: string; force?: boolean };
  const qcMode = automationModeForShotId(shot.id);
  const defaultQcProfile = workflowProfileForMode({ mode: qcMode, key: "kernel.engine.pipeline.text", capability: "text" });
  const qc = await runKeyframeImageQc(shot.id, asset.id, {
    profileId: body.profileId?.trim() || keyframeReviewProfileIdForMode(qcMode, defaultQcProfile), force: body.force,
  });
  // A saved QC error is a complete business receipt. Network/unknown write
  // handling must not hide it as an ambiguous upstream HTTP failure.
  return c.json({ ok: true, qc });
});

api.post("/shots/:id/assets/:assetId/identity-qc", async (c) => {
  const shot = getShot(c.req.param("id"));
  const asset = getAsset(c.req.param("assetId"));
  if (!shot || !asset || asset.shotId !== shot.id || asset.kind !== "video") {
    return fail(c as never, 404, "VIDEO_NOT_FOUND", "找不到这个分镜的视频候选");
  }
  if (automationModeForShotId(shot.id) === "deepseek") return fail(c as never, 409, "AUTOMATION_MODE_VISUAL_CHANNEL_DISABLED", "当前为 DeepSeek 模式，没有可用的视频视觉 QC 通道；请使用人工审核或切换 Codex 纯血或 Gemini纯血模式。");
  const body = (await c.req.json().catch(() => ({}))) as { profileId?: string; force?: boolean };
  const qc = await runVideoIdentityQc(shot.id, asset.id, { profileId: body.profileId ?? workflowProfileForMode({ mode: automationModeForShotId(shot.id), key: "kernel.engine.pipeline.text", capability: "text" }), force: body.force });
  return c.json({ ok: qc.status !== "error", qc }, qc.status === "error" ? 502 : 200);
});

api.get("/shots/:id/assets/:assetId/keyframe-manual-reviews", (c) => {
  const asset = getAsset(c.req.param("assetId"));
  if (!asset || asset.shotId !== c.req.param("id") || asset.kind !== "image") return fail(c as never, 404, "KEYFRAME_NOT_FOUND", "找不到本分镜的关键帧候选");
  return c.json({ ok: true, reviews: listKeyframeManualReviews(asset.id) });
});

api.post("/shots/:id/assets/:assetId/keyframe-manual-review", async (c) => {
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
  if (!body || typeof body !== "object" || typeof body.reason !== "string" || typeof body.expectedSignature !== "string"
    || (body.decision !== "approve" && body.decision !== "revoke")) {
    return fail(c as never, 400, "MANUAL_REVIEW_INVALID", "请提供人工决定、复核理由和当前图片上下文");
  }
  try {
    const result = reviewKeyframeManually(c.req.param("id"), c.req.param("assetId"), {
      decision: body.decision, reason: body.reason, confirmed: body.confirmed === true, expectedSignature: body.expectedSignature,
    });
    return c.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof KeyframeManualReviewError) return fail(c as never, error.httpStatus as never, error.code, error.message);
    throw error;
  }
});

api.post("/shots/:id/assets/:assetId/select", async (c) => {
  const shotId = c.req.param("id");
  const assetId = c.req.param("assetId");
  const asset = getAsset(assetId);
  if (!asset || asset.shotId !== shotId) return fail(c as never, 404, "ASSET_NOT_FOUND", "产物不存在或不属于该分镜");
  const body = await c.req.json().catch(() => ({})) as { selectionSource?: string };
  const rejected = listRejections("shot", shotId).some((r) => !r.resolved && r.assetId === assetId);
  if (rejected) return fail(c as never, 409, "ASSET_REJECTED", "这张候选已驳回，不能继续设为优选；请先解决驳回理由。");
  const current = asset.kind === "image" ? selectedAssets(shotId, "image") : undefined;
  if (body.selectionSource === "automation" && current?.id !== assetId && current && getKeyframeImageQc(current.id)?.manualReview?.valid) {
    return c.json({ ok: true, preservedManualSelection: true, assetId: current.id });
  }
  const keyframeQc = asset?.kind === "image" ? getKeyframeImageQc(assetId) : null;
  if (keyframeQc?.status === "failed" && !keyframeQcAccepted(keyframeQc)) {
    return fail(c as never, 409, "KEYFRAME_QC_FAILED", "这张关键帧候选的自动质检硬门禁未通过，不能设为优选。");
  }
  if (keyframeQc?.status === "error" && !keyframeQcAccepted(keyframeQc)) {
    return fail(c as never, 409, "KEYFRAME_QC_ERROR", "这张关键帧候选的自动质检异常，请重新质检或人工处理后再优选。");
  }
  if (keyframeQc?.status === "stale" && !keyframeQcAccepted(keyframeQc)) {
    return fail(c as never, 409, "KEYFRAME_QC_STALE", "上一镜关键帧或资产固定属性已变化，请重新质检跨镜连续性后再优选。");
  }
  let ok: boolean;
  try { ok = asset.kind === "video" && !currentJobBusinessOwner() && body.selectionSource !== "automation"
    ? selectManualPipelineVideo(shotId, assetId) : selectAsset(shotId, assetId); }
  catch (error) {
    const coded = error as Error & { code?: string };
    return fail(c as never, 409, coded.code ?? "VIDEO_SELECTION_FAILED", coded.message);
  }
  if (!ok) return fail(c as never, 404, "ASSET_NOT_FOUND", "产物不存在或不属于该分镜");
  return c.json({ ok: true });
});

api.post("/shots/:id/assets/:assetId/reject", async (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const asset = getAsset(c.req.param("assetId"));
  if (!asset || asset.shotId !== shot.id) {
    return fail(c as never, 404, "ASSET_NOT_FOUND", "产物不存在或不属于该分镜");
  }
  const body = (await c.req.json().catch(() => ({}))) as { reason?: string; profileId?: string; repairScope?: unknown };
  if (body.repairScope !== undefined && !validVideoRepairScope(body.repairScope)) {
    return fail(c as never, 400, "INVALID_REPAIR_SCOPE", "修复类型只能为 motion/reference/story/technical");
  }
  // 同一资产 + 同一理由的重复提交复用已有驳回：网络重试和双击都不会写出两条记录。
  const prior = listRejections("shot", shot.id).find((rejection) => !rejection.resolved
    && rejection.assetId === asset.id && rejection.reason === (body.reason ?? ""));
  if (prior) return c.json({ ok: true, rejection: prior, remediation: null, alreadyApplied: true }, 200);
  const result = addRejection({ targetType: "shot", targetId: shot.id, assetId: asset.id, reason: body.reason ?? "" });
  if (!result.ok) return fail(c as never, 400, "REASON_REQUIRED", result.error);
  const scope: VideoRepairScope = validVideoRepairScope(body.repairScope) ? body.repairScope : "motion";
  if (asset.kind === "video") {
    recordVideoRepairScope(shot.id, result.rejection.id, scope);
    if (scope === "motion") {
      const queued = queueVideoPromptRepair(shot.id, body.profileId);
      return c.json({ ok: true, rejection: result.rejection,
        remediation: queued.ok ? { cycle: null, job: queued.job, target: "video" }
          : { cycle: null, error: queued.error } }, 201);
    }
    if (scope === "story" || scope === "technical") {
      return c.json({ ok: true, rejection: result.rejection, remediation: null,
        remediationSkipped: scope === "story"
          ? "剧情冲突已记录：先在确认分镜中修改并检查依赖镜头，不自动补资产。"
          : "技术故障已记录：保留关键帧与提示词，从现有任务检查点核对回收；不会自动重复付费提交。" }, 201);
    }
  }
  const remediation = asset.kind === "image" || (asset.kind === "video" && scope === "reference")
    ? await startKeyframeRejectionRemediation({
      shotId: shot.id, triggerAssetId: asset.id,
      triggerMediaKind: asset.kind === "video" ? "video" : "image", requestedProfileId: body.profileId,
    }) : null;
  return c.json({ ok: true, rejection: result.rejection,
    remediation: remediation?.ok ? { cycle: remediation.cycle, job: remediation.job, target: "keyframe" }
      : remediation ? { cycle: remediation.cycle ?? null, error: remediation.error } : null,
  }, 201);
});

api.get("/assets/:id/thumbnail", async (c) => {
  const asset = getAsset(c.req.param("id"));
  if (!asset) return fail(c as never, 404, "ASSET_NOT_FOUND", "素材不存在");
  if (asset.kind !== "image" && asset.kind !== "video") return fail(c as never, 400, "NOT_VISUAL_MEDIA", "此素材没有缩略图");
  try { return await serveMediaRange(c, await thumbnail(asset.path, Number(c.req.query("size"))), "image/jpeg"); }
  catch (error) { return fail(c as never, 503, "THUMBNAIL_PENDING", error instanceof Error ? error.message : String(error)); }
});

api.get("/assets/:id/file", async (c) => {
  const asset = getAsset(c.req.param("id"));
  if (!asset) return fail(c as never, 404, "ASSET_NOT_FOUND", "产物不存在");
  return serveMediaRange(c, asset.path, asset.mime || "application/octet-stream");
});

// ── 资产库 ────────────────────────────────────────────────────────
api.get("/asset-items", (c) => {
  const dramaId = c.req.query("dramaId")?.trim();
  if (!dramaId) return fail(c as never, 400, "PROJECT_SCOPE_REQUIRED", "查看资产库必须指定漫剧项目");
  if (!getDrama(dramaId)) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧不存在");
  if (c.req.query("view") === "nav") return c.json({ ok: true, entities: assetNavigation(dramaId) });
  if (c.req.query("view") === "nav-overview") return c.json({ ok: true, ...assetNavigationOverview(dramaId, {
    kind: c.req.query("kind"), entityKey: c.req.query("activeKey"), itemId: c.req.query("activeItemId"),
  }) });
  if (c.req.query("view") === "nav-page") {
    const kind = c.req.query("kind"), category = c.req.query("category");
    if (!kind || !category) return fail(c as never, 400, "NAV_SCOPE_REQUIRED", "查看实体页必须指定种类和分类");
    return c.json({ ok: true, ...assetNavigationPage({ dramaId, kind, category, q: c.req.query("q"),
      page: c.req.query("page") === undefined ? undefined : Number(c.req.query("page")), activeKey: c.req.query("activeKey") }) });
  }
  if (c.req.query("view") === "summary") {
    try { return c.json({ ok: true, ...listAssetSummaries({ dramaId, kind: c.req.query("kind"),
      category: c.req.query("category"), itemType: c.req.query("itemType"), status: c.req.query("status"),
      pending: c.req.query("pending") === "true", q: c.req.query("q"), entityKey: c.req.query("entityKey"),
      limit: Number(c.req.query("limit") || 60), cursor: c.req.query("cursor") }, c.req.query("paged") !== "false") }); }
    catch (error) { if (error instanceof AssetCursorError) return fail(c as never, 400, "INVALID_CURSOR", error.message); throw error; }
  }
  const items = listAssetItems({
    dramaId,
    kind: c.req.query("kind"),
    category: c.req.query("category"),
    itemType: c.req.query("itemType"),
    status: c.req.query("status"),
  });
  return c.json({
    ok: true,
    items: items.map((i) => ({
      ...i,
      dependencies: listDependencies(i.id).map((d) => ({
        id: d.id, role: d.role, required: d.required,
        dependsOnId: d.dependsOnId, upstream: d.dependsOn,
      })),
      rejectionCount: listRejections("asset-item", i.id).filter((r) => !r.resolved).length,
    })),
  });
});

api.post("/asset-items", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, string>;
  if (!body.kind || !body.entityName || !body.itemType || !body.title) {
    return fail(c as never, 400, "INVALID_BODY", "需要 kind、entityName、itemType、title");
  }
  if (!body.dramaId || !getDrama(body.dramaId)) {
    return fail(c as never, 400, "PROJECT_SCOPE_REQUIRED", "新资产必须归属一部有效漫剧");
  }
  const item = createAssetItem({
    dramaId: body.dramaId,
    kind: body.kind as never,
    category: body.category,
    entityCode: body.entityCode ?? "",
    entityName: body.entityName,
    itemType: body.itemType as never,
    variant: body.variant,
    seq: body.seq ? Number(body.seq) : undefined,
    uid: body.uid,
    title: body.title,
    prompt: body.prompt,
    negativePrompt: body.negativePrompt,
    aspectRatio: body.aspectRatio,
    specJson: body.specJson,
  });
  return c.json({ ok: true, item }, 201);
});

api.get("/asset-items/:id", (c) => {
  const item = getAssetItem(c.req.param("id"));
  if (!item) return fail(c as never, 404, "ITEM_NOT_FOUND", "资产条目不存在");
  const dependencyGeneration = checkDependenciesForGeneration(item.id);
  const briefGeneration = checkAssetBriefForGeneration(item);
  const generation = !briefGeneration.ok
    ? { ok: false as const, error: briefGeneration.error, code: "ASSET_BRIEF_APPROVAL_REQUIRED", missing: [] }
    : dependencyGeneration;
  return c.json({
    ok: true,
    item,
    // 统一成 upstream 字段名，与列表接口保持一致（之前详情用 dependsOn、列表用 upstream，
    // 界面只认一个，导致详情页的上游依赖显示不出来）
    dependencies: listDependencies(item.id).map((d) => ({
      id: d.id, role: d.role, required: d.required,
      dependsOnId: d.dependsOnId, upstream: d.dependsOn,
    })),
    candidates: listAssetsByItem(item.id),
    rejections: listRejections("asset-item", item.id),
    events: listAssetEvents(item.id),
    designFeedback: composeAssetDesignFeedback(item.id),
    referencedBy: referencingShots(item.id),
    storyPreparationIssue: propAssetPreparationIssue(item.id),
    generation,
    preparationWorkflow: assetPreparationWorkflow(item),
    // 把系统级注入的约束一并回传，界面要如实展示"实际发出去的是什么"
    isolationBlock: composeIsolationBlock(item.itemType),
  });
});

api.patch("/asset-items/:id", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, never>;
  const item = updateAssetItem(c.req.param("id"), body);
  if (!item) return fail(c as never, 404, "ITEM_NOT_FOUND", "资产条目不存在");
  return c.json({ ok: true, item });
});

api.patch("/asset-items/:id/continuity", async (c) => {
  const item = getAssetItem(c.req.param("id"));
  if (!item) return fail(c as never, 404, "ITEM_NOT_FOUND", "资产条目不存在");
  const body = (await c.req.json().catch(() => ({}))) as { aliases?: unknown; locks?: unknown; distinctFrom?: unknown };
  if (!Array.isArray(body.aliases) || !Array.isArray(body.locks)
      || (body.distinctFrom !== undefined && !Array.isArray(body.distinctFrom))
      || [...body.aliases, ...body.locks, ...(Array.isArray(body.distinctFrom) ? body.distinctFrom : [])]
        .some((value) => typeof value !== "string")) {
    return fail(c as never, 400, "INVALID_CONTINUITY", "别名、明确不同实体和固定属性必须是文字列表");
  }
  if (body.aliases.length > 30 || body.locks.length > 30 || (Array.isArray(body.distinctFrom) && body.distinctFrom.length > 30)
      || body.aliases.some((value) => (value as string).length > 40)
      || (Array.isArray(body.distinctFrom) && body.distinctFrom.some((value) => (value as string).length > 40))
      || body.locks.some((value) => (value as string).length > 240)) {
    return fail(c as never, 400, "INVALID_CONTINUITY", "别名或固定属性条数/长度超出限制");
  }
  const aliases = [...new Set(body.aliases.map((value) => (value as string).trim()).filter(Boolean))];
  const otherEntities = listAssetItems({ dramaId: item.dramaId ?? undefined, kind: item.kind })
    .filter((candidate) => candidate.dramaId === item.dramaId && candidate.entityName !== item.entityName);
  const collision = aliases.find((alias) => otherEntities.some((candidate) =>
    [candidate.entityName, ...readAssetContinuity(candidate.specJson).aliases]
      .some((name) => normalizeEntityName(name) === normalizeEntityName(alias))));
  if (collision) return fail(c as never, 409, "ALIAS_COLLISION", `别名「${collision}」已属于同剧中的另一个${item.kind === "character" ? "人物" : "资产"}，不能同时绑定`);
  const distinctFrom = (Array.isArray(body.distinctFrom) ? body.distinctFrom : readAssetContinuity(item.specJson).distinctFrom)
    .map((value) => (value as string).trim()).filter(Boolean);
  if (distinctFrom.some((name) => normalizeEntityName(name) === normalizeEntityName(item.entityName))) {
    return fail(c as never, 400, "INVALID_CONTINUITY", "不能把资产声明为与自身不同");
  }
  const unknownDistinct = distinctFrom.find((name) => !otherEntities.some((candidate) =>
    normalizeEntityName(candidate.entityName) === normalizeEntityName(name)));
  if (unknownDistinct) return fail(c as never, 409, "DISTINCT_ENTITY_NOT_FOUND", `「${unknownDistinct}」不是同剧同类的现有资产主名，请先确认资产名称`);
  if (distinctFrom.some((name) => aliases.some((alias) => normalizeEntityName(alias) === normalizeEntityName(name)))) {
    return fail(c as never, 400, "INVALID_CONTINUITY", "同一称呼不能既是别名又是明确不同的实体");
  }
  const continuity = { aliases, distinctFrom, locks: body.locks.map((value) => (value as string).trim()).filter(Boolean) };
  const updated = updateAssetItem(item.id, { specJson: writeAssetContinuity(item.specJson, continuity) });
  return c.json({ ok: true, item: updated, continuity });
});

api.delete("/asset-items/:id", (c) => {
  const result = deleteAssetItem(c.req.param("id"));
  if (!result.ok) return fail(c as never, 409, "ITEM_REFERENCED", result.error);
  return c.json({ ok: true });
});

// 依赖
api.post("/asset-items/:id/dependencies", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { dependsOnId?: string; role?: string; required?: boolean };
  if (!body.dependsOnId) return fail(c as never, 400, "INVALID_BODY", "缺少 dependsOnId");
  const result = addDependency({
    itemId: c.req.param("id"),
    dependsOnId: body.dependsOnId,
    role: body.role,
    required: body.required,
  });
  if (!result.ok) return fail(c as never, 409, result.error.code, result.error.message);
  return c.json({ ok: true, dependency: result.dependency }, 201);
});

api.delete("/asset-items/:id/dependencies/:depId", (c) => {
  const item = getAssetItem(c.req.param("id"));
  const dependency = item ? listDependencies(item.id).find((candidate) => candidate.id === c.req.param("depId")) : undefined;
  const upstream = dependency ? getAssetItem(dependency.dependsOnId) : undefined;
  if (item?.kind === "character" && item.itemType === "stage-outfit"
      && upstream?.kind === "character" && upstream.itemType === "identity-face"
      && item.dramaId === upstream.dramaId && item.entityName === upstream.entityName) {
    return fail(c as never, 409, "MANDATORY_FACE_DEPENDENCY", "全身造型必须继承同角色面部锚点，不能移除这条必需依赖");
  }
  const ok = removeDependency(c.req.param("id"), c.req.param("depId"));
  if (!ok) return fail(c as never, 404, "DEPENDENCY_NOT_FOUND", "依赖不存在");
  return c.json({ ok: true });
});

type AssetBriefJobOptions = {
  codexSystemPrompt?: string;
  codexOutputSchema?: unknown;
  assetBriefTask?: boolean;
  assetBriefAttempt?: number;
  assetBriefFeedbackSignature?: string;
  assetBriefDeferredApproval?: boolean;
};

/**
 * 通用资产设定生成入口。业务结果与供应商无关：外部文本 API 即时返回，
 * Codex 作为本机后台通道入队；两者使用同一上下文、schema 和校验。
 * 只要结果通过校验就必须自动批准并回写，不再提供人工审核分支。
 */
api.post("/asset-items/:id/design-brief", async (c) => {
  const item = getAssetItem(c.req.param("id"));
  if (!item) return fail(c as never, 404, "ITEM_NOT_FOUND", "资产条目不存在");
  const body = (await c.req.json().catch(() => ({}))) as {
    profileId?: string; recoveryCycleId?: string; autoApprove?: boolean; reviewFeedback?: string;
  };
  const modeProfileId = workflowProfileForMode({ mode: automationModeForAssetItemId(item.id), key: "kernel.engine.asset-brief.text", capability: "text", requestedProfileId: body.profileId });
  const selection = resolveProfile({ capability: "text", profileId: modeProfileId });
  if (!selection.ok) return c.json({ ok: false, error: selection.error }, 400);
  const profile = selection.profile;

  if (profile.adapter !== "codex-agent" && profile.adapter !== "antigravity-agent" && body.autoApprove !== false) {
    const written = await writeAssetBrief(item.id, profile.id);
    if (!written.ok) return c.json({ ok: false, error: written.error }, 502);
    if (!approveAssetDesignBrief(item.id, written.result, { approvedBy: "daily-workflow", feedbackSignature: written.feedbackSignature })) {
      return fail(c as never, 409, "ASSET_BRIEF_APPROVAL_FAILED", "AI 资产设定已经生成，但默认审批落库失败");
    }
    return c.json({ ok: true, mode: "immediate", result: written.result, feedbackSignature: written.feedbackSignature, autoApproved: true });
  }

  const prepared = prepareAssetBriefRequest(item.id);
  if (!prepared.ok) return c.json({ ok: false, error: prepared.error }, 400);
  const reviewFeedback = typeof body.reviewFeedback === "string" ? body.reviewFeedback.trim() : "";
  const prompt = prepared.request.prompt + (reviewFeedback
    ? `\n\n# 本轮设计稿修复（不是新增画面要求）\n${reviewFeedback}\n按资产类型契约修正原稿并删除冲突描述；不要把审核投诉原样附在正向或负向提示词后。` : "");
  const briefInputKey = sha256Hex(JSON.stringify({ prompt, deferred: body.autoApprove === false }));
  const queued = createJob({
    capability: "text",
    targetType: "asset-item",
    targetId: item.id,
    profileId: profile.id,
    activeTaskKey: `asset-brief:${item.id}:${profile.id}:${briefInputKey}`,
    idempotencyKey: body.recoveryCycleId ? `remediation-asset-brief:${body.recoveryCycleId}:${item.id}:${briefInputKey}` : undefined,
    request: {
      prompt,
      options: {
        taskRole: "asset-brief",
        codexSystemPrompt: ASSET_BRIEF_SYSTEM_PROMPT,
        codexOutputSchema: ASSET_BRIEF_OUTPUT_SCHEMA,
        assetBriefTask: true,
        assetBriefAttempt: 0,
        assetBriefFeedbackSignature: prepared.request.feedbackSignature,
        assetBriefDeferredApproval: body.autoApprove === false,
      },
    },
  });
  if (!queued.ok) return c.json({ ok: false, error: queued.error }, 400);
  return c.json({ ok: true, mode: "background", job: queued.job }, 202);
});

/** 统一读取后台资产设定任务；合格产物会自动批准回写，历史任务也按此规则补写。 */
api.post("/asset-items/:id/design-brief/:jobId", (c) => {
  const item = getAssetItem(c.req.param("id"));
  if (!item) return fail(c as never, 404, "ITEM_NOT_FOUND", "资产条目不存在");
  const stored = getJobExecution(c.req.param("jobId"));
  if (!stored || stored.job.targetType !== "asset-item" || stored.job.targetId !== item.id) {
    return fail(c as never, 404, "ASSET_BRIEF_JOB_NOT_FOUND", "找不到这个资产的设定生成任务");
  }
  const options = (stored.request.options ?? {}) as AssetBriefJobOptions;
  if (options.assetBriefTask !== true) {
    return fail(c as never, 400, "JOB_NOT_ASSET_BRIEF", "该任务不是资产设定生成任务");
  }
  const job = stored.job;
  const feedbackIssue = assetBriefFeedbackIssue(item.id, options.assetBriefFeedbackSignature, stored.request.prompt);
  if (feedbackIssue) return c.json({ ok: true, status: "failed", job, error: feedbackIssue });
  if (job.status === "queued" || job.status === "running") {
    return c.json({ ok: true, status: job.status, job });
  }
  if (job.status === "failed") return c.json({ ok: true, status: "failed", job, error: job.error });
  if (job.status === "cancelled") return c.json({ ok: true, status: "cancelled", job,
    error: { code: "ASSET_BRIEF_CANCELLED", message: "资产设定任务已取消，不解析、修复或批准旧结果" } });

  const text = job.output?.kind === "text" ? job.output.text ?? "" : "";
  const parsed = parseAssetBriefOutput(text, job.profileLabel);
  if (!parsed.ok) {
    if ((options.assetBriefAttempt ?? 0) < 1) {
      const retry = createJob({
        capability: "text",
        targetType: "asset-item",
        targetId: item.id,
        profileId: job.profileId,
        idempotencyKey: `auto-retry:${job.id}`,
        retryOfJobId: job.id,
        request: {
          ...stored.request,
          prompt: `${stored.request.prompt}\n\n${repairAssetBriefPrompt(parsed.error.message)}`,
          options: { ...options, assetBriefAttempt: 1 },
        },
      });
      if (retry.ok) {
        return c.json({ ok: true, status: "retrying", job: retry.job, note: "首轮资产设定未通过校验，已自动修正一次。" });
      }
    }
    return c.json({ ok: true, status: "failed", job, error: parsed.error });
  }
  if (!options.assetBriefDeferredApproval && !approveAssetDesignBrief(item.id, parsed.result, {
    approvedBy: "daily-workflow",
    approvalJobId: job.id,
    feedbackSignature: composeAssetDesignFeedback(item.id).signature,
  })) {
    return c.json({
      ok: true,
      status: "failed",
      job,
      error: { code: "ASSET_BRIEF_APPROVAL_FAILED", message: "AI 资产设定已经生成，但默认审批落库失败" },
    });
  }
  return c.json({ ok: true, status: "succeeded", job, result: parsed.result,
    feedbackSignature: composeAssetDesignFeedback(item.id).signature, autoApproved: !options.assetBriefDeferredApproval });
});

// 生成候选
api.post("/asset-items/:id/generate", async (c) => {
  const item = getAssetItem(c.req.param("id"));
  if (!item) return fail(c as never, 404, "ITEM_NOT_FOUND", "资产条目不存在");
  const body = (await c.req.json().catch(() => ({}))) as {
    profileId?: string; options?: Record<string, unknown>; autoApprove?: boolean; recoveryCycleId?: string;
  };

  if (item.kind === "prop") {
    const preflight = propAssetPreparationIssue(item.id);
    if (preflight) return c.json({ ok: false, error: { code: preflight.code, message: preflight.reason },
      storyPreparationIssue: preflight }, 409);
  }

  // 新资产 fail-closed：任何界面、脚本或自动化都不能绕过 AI 设定与默认审批。
  const briefGate = checkAssetBriefForGeneration(item);
  if (!briefGate.ok) {
    return c.json({
      ok: false,
      error: { code: "ASSET_BRIEF_APPROVAL_REQUIRED", message: briefGate.error },
      preparationWorkflow: briefGate.workflow,
    }, 409);
  }

  // fail-closed：上游未批准就不允许生成下游
  const deps = checkDependenciesForGeneration(item.id);
  if (!deps.ok) {
    return c.json({ ok: false, error: { code: "UPSTREAM_NOT_APPROVED", message: deps.error }, missing: deps.missing }, 200);
  }

  // 提示词 = 条目设定 + 撤下/未解决驳回的统一造型反馈。
  const composed = composeGenerationPrompt(item);
  const imageProfileId = workflowProfileForMode({ mode: automationModeForAssetItemId(item.id),
    key: "kernel.engine.asset-candidate.image", capability: "image", requestedProfileId: body.profileId });
  const imageInputKey = sha256Hex(JSON.stringify({ prompt: composed.prompt, negativePrompt: item.negativePrompt,
    references: deps.references, aspectRatio: item.aspectRatio, options: body.options ?? {}, autoApprove: body.autoApprove === true }));
  const result = createJob({
    capability: "image",
    targetType: "asset-item",
    targetId: item.id,
    profileId: imageProfileId,
    activeTaskKey: `asset-image:${item.id}:${imageProfileId}:${imageInputKey}`,
    idempotencyKey: body.recoveryCycleId ? `remediation-asset-image:${body.recoveryCycleId}:${item.id}:${imageInputKey}` : undefined,
    request: {
      prompt: composed.prompt,
      negativePrompt: item.negativePrompt,
      referenceImages: deps.references,
      options: {
        ...(body.options ?? {}),
        autoApprove: body.autoApprove === true,
        taskRole: "asset-candidate-image",
        aspectRatio: item.aspectRatio,
        taskKind: "asset-candidate",
        assetKind: item.kind,
        assetTitle: item.title,
      },
    },
  });
  if (!result.ok) return fail(c as never, 409, result.error.code, result.error.message);
  markGenerating(item.id);
  return c.json({
    ok: true,
    job: result.job,
    avoidCount: composed.avoidCount,
    truncated: composed.truncated,
    referenceCount: deps.references.length,
    referencePacking: result.referencePacking,
  }, 202);
});

api.get("/asset-items/:id/candidates", (c) => {
  const item = getAssetItem(c.req.param("id"));
  if (!item) return fail(c as never, 404, "ITEM_NOT_FOUND", "资产条目不存在");
  return c.json({ ok: true, candidates: listAssetsByItem(item.id) });
});

api.post("/asset-items/:id/approve", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { assetId?: string };
  if (!body.assetId) return fail(c as never, 400, "INVALID_BODY", "缺少 assetId");
  const result = approveAssetItem(c.req.param("id"), body.assetId);
  if (!result.ok) return fail(c as never, 409, "APPROVE_FAILED", result.error);
  return c.json({ ok: true, item: result.item });
});

api.post("/asset-items/:id/reject", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { assetId?: string; reason?: string };
  const owner=currentJobBusinessOwner();
  const result = addRejection({
    targetType: "asset-item",
    targetId: c.req.param("id"),
    assetId: body.assetId,
    reason: body.reason ?? "",
    actor:owner?"episode-automation":"local-user",
    detail:owner?{pipelineOwner:owner}:undefined,
  });
  if (!result.ok) return fail(c as never, 400, "REASON_REQUIRED", result.error);
  return c.json({ ok: true, rejection: result.rejection }, 201);
});

api.get("/asset-items/:id/rejections", (c) =>
  c.json({ ok: true, rejections: listRejections("asset-item", c.req.param("id")) }),
);

api.get("/asset-items/:id/events", (c) =>
  c.json({ ok: true, events: listAssetEvents(c.req.param("id")) }),
);

/** 撤下正式版，回到待审。正式版的撤销必须写明理由并留痕。 */
api.post("/asset-items/:id/unapprove", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
  const reason = (body.reason ?? "").trim();
  if (!reason) {
    return fail(c as never, 400, "REASON_REQUIRED", "撤下正式版必须填写理由——将用于下一轮 AI 完善和资产生图，并保留审计记录。");
  }
  const result = unapproveAssetItem(c.req.param("id"), reason);
  if (!result.ok) return fail(c as never, 409, "UNAPPROVE_FAILED", result.error);
  return c.json({ ok: true, item: result.item });
});

api.post("/asset-items/:id/archive", (c) => {
  const ok = setAssetStatus(c.req.param("id"), "archived");
  if (!ok) return fail(c as never, 404, "ITEM_NOT_FOUND", "资产条目不存在");
  return c.json({ ok: true });
});

// 驳回理由的解决与删除（资产与分镜共用）
api.patch("/rejections/:id", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { resolved?: boolean };
  const ok = setRejectionResolved(c.req.param("id"), body.resolved !== false);
  if (!ok) return fail(c as never, 404, "REJECTION_NOT_FOUND", "驳回理由不存在");
  return c.json({ ok: true });
});

api.delete("/rejections/:id", (c) => {
  const ok = deleteRejection(c.req.param("id"));
  if (!ok) return fail(c as never, 404, "REJECTION_NOT_FOUND", "驳回理由不存在");
  return c.json({ ok: true });
});

// ── 素材上传 ──────────────────────────────────────────────────────
/** 上传参考图（人物 / 环境 / 设备 / 首帧 / 尾帧）。返回一个可复用的 asset。 */
api.post("/uploads", async (c) => {
  const body = await c.req.parseBody();
  const shotId = String(body["shotId"] ?? "");
  const shot = getShot(shotId);
  const episode = shot ? getEpisode(shot.episodeId) : undefined;
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  if (!shot || !episode || !drama) {
    return fail(c as never, 400, "PROJECT_SCOPE_REQUIRED", "上传参考图时缺少有效分镜，无法确定所属项目");
  }
  const file = body["file"];
  if (!(file instanceof File)) {
    return fail(c as never, 400, "FILE_REQUIRED", "请选择要上传的图片文件");
  }
  if (file.size > 20 * 1024 * 1024) {
    return fail(c as never, 413, "FILE_TOO_LARGE", "单张图片不能超过 20MB");
  }
  const ext = (file.name.split(".").pop() ?? "png").toLowerCase().replace(/[^a-z0-9]/g, "") || "png";
  const dir = ensureProjectDirectories(drama.id).uploads;
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${newId("up")}.${ext}`);
  const bytes = Buffer.from(await file.arrayBuffer());
  await writeFile(path, bytes);
  const size = imageSize(bytes);
  const asset = createUploadedAsset({
    dramaId: drama.id,
    kind: "image",
    mime: file.type || "image/png",
    path,
    bytes: bytes.byteLength,
    width: size?.width,
    height: size?.height,
    sha256: sha256Hex(bytes),
  });
  return c.json({ ok: true, asset }, 201);
});

/**
 * 系统外制作的视频回传到指定分镜。通过 ffprobe 后作为普通视频候选入库，
 * 可直接优选，从而无缝进入现有总装链路。
 */
api.post("/shots/:id/video-uploads", async (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const episode = getEpisode(shot.episodeId);
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  if (!episode || !drama) return fail(c as never, 409, "SHOT_CONTEXT_MISSING", "分镜所属剧集信息不完整");

  const body = await c.req.parseBody();
  const file = body["file"];
  if (!(file instanceof File)) {
    return fail(c as never, 400, "FILE_REQUIRED", "请选择要回传的视频文件");
  }
  if (file.size < 1_024) {
    return fail(c as never, 400, "VIDEO_TOO_SMALL", "视频文件无效或内容为空");
  }
  if (file.size > 250 * 1024 * 1024) {
    return fail(c as never, 413, "FILE_TOO_LARGE", "单个回传视频不能超过 250MB");
  }
  const ext = extname(file.name).toLowerCase();
  const allowedExtensions = new Set([".mp4", ".mov", ".m4v", ".webm"]);
  if (!allowedExtensions.has(ext)) {
    return fail(c as never, 415, "VIDEO_FORMAT_UNSUPPORTED", "仅支持 MP4、MOV、M4V 或 WebM 视频");
  }

  const bytes = Buffer.from(await file.arrayBuffer());
  const digest = sha256Hex(bytes);
  const existing = listAssets(shot.id).find((asset) => asset.kind === "video" && asset.sha256 === digest);
  const shouldSelect = body["select"] !== "false" && body["select"] !== "0";
  if (existing) {
    if (shouldSelect) selectAsset(shot.id, existing.id);
    return c.json({ ok: true, asset: getAsset(existing.id), duplicate: true });
  }

  const assetId = newId("ast");
  const createdAt = new Date().toISOString();
  const destination = buildShotMediaPath({
    assetDir: projectAssetDir(drama.id),
    dramaId: drama.id,
    dramaTitle: drama.title,
    seasonNo: episode.seasonNo,
    episodeCode: episode.code,
    shotCode: shot.code,
    assetType: "VIDEO",
    createdAt,
    sha256: digest,
    assetId,
    path: file.name,
  });
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, bytes);
  const probed = await probeUploadedVideo(destination);
  if (!probed.ok || !probed.width || !probed.height || !probed.durationMs) {
    await unlink(destination).catch(() => undefined);
    return fail(c as never, 422, "VIDEO_INVALID", `视频校验失败：${probed.error ?? "无法读取媒体信息"}`);
  }

  const mimeByExtension: Record<string, string> = {
    ".mp4": "video/mp4",
    ".m4v": "video/x-m4v",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
  };
  let asset;
  try {
    asset = createShotAsset({
      id: assetId,
      dramaId: drama.id,
      shotId: shot.id,
      kind: "video",
      mime: mimeByExtension[ext] ?? (file.type || "video/mp4"),
      path: destination,
      bytes: bytes.byteLength,
      width: probed.width,
      height: probed.height,
      durationMs: probed.durationMs,
      sha256: digest,
    });
  } catch (error) {
    await unlink(destination).catch(() => undefined);
    throw error;
  }
  if (shouldSelect) selectAsset(shot.id, asset.id);
  return c.json({ ok: true, asset: getAsset(asset.id), duplicate: false }, 201);
});

// 外部回传删除只移除候选，归档文件保留，避免破坏历史总装与精剪。
api.delete("/shots/:id/video-uploads/:assetId", (c) => {
  try {
    const removed = removeExternalUploadedVideo(c.req.param("id"), c.req.param("assetId"));
    return c.json({ ok: true, removed });
  } catch (error) {
    if (error instanceof VideoUploadRemovalError) return fail(c as never, error.httpStatus, error.code, error.message);
    throw error;
  }
});

// 分镜级人工精剪：仅保存用户指定的源视频与起止点，本机合成后仍是普通候选；不自动优选。
api.get("/shots/:id/manual-video-edits", (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  return c.json({ ok: true, edits: listManualVideoEdits(shot.id) });
});

api.post("/shots/:id/manual-video-edits", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { segments?: unknown };
  try {
    const edit = await queueManualVideoEdit(c.req.param("id"), body.segments);
    return c.json({ ok: true, edit }, 202);
  } catch (error) {
    if (error instanceof ManualVideoEditError) return fail(c as never, error.httpStatus, error.code, error.message);
    throw error;
  }
});

api.get("/shots/:id/manual-video-edits/:editId", (c) => {
  const edit = getManualVideoEdit(c.req.param("editId"));
  if (!edit || edit.shotId !== c.req.param("id")) return fail(c as never, 404, "EDIT_NOT_FOUND", "找不到本镜精剪任务");
  return c.json({ ok: true, edit });
});

// ── 分镜参考图 ────────────────────────────────────────────────────
api.get("/shots/:id/references", (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  return c.json({ ok: true, references: listShotReferences(shot.id) });
});

api.post("/shots/:id/references", async (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const body = (await c.req.json().catch(() => ({}))) as { assetId?: string; role?: string; label?: string };
  if (!body.assetId) return fail(c as never, 400, "ASSET_REQUIRED", "缺少 assetId");
  const created = addShotReference({
    shotId: shot.id,
    assetId: body.assetId,
    role: (body.role ?? "reference").trim(),
    label: body.label,
  });
  if (!created) return fail(c as never, 404, "ASSET_NOT_FOUND", "素材不存在");
  return c.json({ ok: true, reference: created }, 201);
});

api.delete("/shots/:id/references/:refId", (c) => {
  const ok = removeShotReference(c.req.param("id"), c.req.param("refId"));
  if (!ok) return fail(c as never, 404, "REFERENCE_NOT_FOUND", "参考图不存在");
  return c.json({ ok: true });
});

// ── 分镜引用资产（P2）────────────────────────────────────────────
api.get("/shots/:id/asset-refs", (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  return c.json({ ok: true, refs: listShotAssetRefs(shot.id) });
});

api.post("/shots/:id/asset-refs", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { itemId?: string; role?: string };
  if (!body.itemId) return fail(c as never, 400, "INVALID_BODY", "缺少 itemId");
  const result = addShotAssetRef({
    shotId: c.req.param("id"),
    itemId: body.itemId,
    role: body.role ?? "character",
    source: "manual",
  });
  if (!result.ok) return fail(c as never, 409, result.error.code, result.error.message);
  return c.json({ ok: true, ref: result.ref }, 201);
});

api.delete("/shots/:id/asset-refs/:refId", (c) => {
  const ok = removeShotAssetRef(c.req.param("id"), c.req.param("refId"), { source: "manual" });
  if (!ok) return fail(c as never, 404, "REF_NOT_FOUND", "引用不存在");
  return c.json({ ok: true });
});

// ── 参考图外链（图床）─────────────────────────────────────────────
api.get("/reference-host", (c) => c.json({ ok: true, config: getReferenceHostConfig() }));

api.put("/reference-host", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const adapter = String(body.adapter ?? "auto");
  const allowed = ["auto", "tmpfiles", "uguu", "x0", "self", "custom", "none"];
  if (!allowed.includes(adapter)) {
    return fail(c as never, 400, "INVALID_ADAPTER", `adapter 只能是 ${allowed.join(" / ")}`);
  }
  const config = saveReferenceHostConfig({
    adapter: adapter as "auto" | "tmpfiles" | "uguu" | "x0" | "self" | "custom" | "none",
    publicBaseUrl: typeof body.publicBaseUrl === "string" ? body.publicBaseUrl : undefined,
    customEndpoint: typeof body.customEndpoint === "string" ? body.customEndpoint : undefined,
    customField: typeof body.customField === "string" ? body.customField : undefined,
  });
  return c.json({ ok: true, config });
});

api.post("/reference-host/probe", async (c) => {
  const result = await probeReferenceHost((m, e) => console.log(m, e ?? ""));
  return c.json({ ok: true, result });
});


/**
 * 把"哪张参考图是干什么用的"写成文字，拼在提示词后面。
 *
 * 为什么必须写：这批图是按顺序传给供应商的，但模型并不知道第 N 张是什么。
 * 不写清楚就会出现"人物脸取自场景图、场景结构取自人物图"这类串用。
 * 说明里的顺序**与真正传过去的图片顺序严格一致**（同一个数组）。
 */
/**
 * 判断实际产物是否满足剧级画幅契约。
 * width/height 缺失、比例误差超过 2% 都视为不可用于视频参考。
 */
function matchesAspect(width: number | null, height: number | null, aspectRatio: string): boolean {
  if (!width || !height) return false;
  const [rw, rh] = aspectRatio.split(":").map(Number);
  if (!rw || !rh) return false;
  const expected = rw / rh;
  const actual = width / height;
  return Math.abs(actual - expected) / expected <= 0.02;
}

/**
 * 关键帧总图的版式要求：系统强制附加，不依赖模型自觉。
 *
 * 固定 2×2 四宫格，位置语义是这套设计的一部分：
 * 左上 First / 右上 过渡1 / 左下 过渡2 / 右下 Last。
 * 因为每格与成片同比例、又是 2×2，拼合后总图比例天然等于成片比例，
 * 可以直接作为视频生成的起点而不发生比例错位。
 */
function buildKeyframeLayoutNote(aspectRatio: string): string {
  return [
    "",
    "【版面要求（必须严格遵守）】",
    `- 只生成一张完整图片，禁止生成四张独立图片或图片组；画布比例 ${aspectRatio}` +
      "（每格比例与成片一致，因此拼合后的总图比例也是该比例）",
    "- 四格位置语义固定：左上 = First（起始画面）／右上 = 过渡状态1／左下 = 过渡状态2／右下 = Last（结束画面）",
    "- 四格中的每个人物保持各自身份、脸型、发型与体型，同场景服装一致；禁止互换或融合特征，画风一致。每个连续场景段内保持空间结构与光线逻辑，确认切场或时空转换按原剧情执行，不强求四格同一背景",
    "- 四格之间用细白线分隔",
    "- 关键帧总图绝不出现字幕：禁止对白文字、台词文字、旁白文字、对话框、文字气泡、说明条、片名、时间码和面板标签；对白与旁白只通过人物口型、表情、动作和镜头反应表达",
    "- 只有剧情明确要求、且真实存在于标牌、屏幕或道具上的文字可以出现；除此之外不出现文字、编号、箭头、水印或品牌标识",
  ].join("\n");
}

/**
 * 按生成能力挑选提示词。
 *
 * 同一条分镜，生图和生视频要的文本不一样：
 *  - 生图要固定 2×2 四宫格关键帧总图
 *  - 生视频要"完整动作弧线 + 摄影运动 + 台词 + 四格区域映射"
 * 两者都由拆镜的结构化字段推导得出，不再让模型自由发挥，因此不会与剧情脱节。
 */
function resolveGenerationPrompt(
  shot: { prompt: string; title: string; specJson: string; keyframePrompt?: string; videoPrompt?: string },
  capability: string,
  override?: string,
): string {
  if (override && override.trim()) return override.trim();

  // 优先用 AI 为本镜专门写的那一类提示词：
  //   生图 → 关键帧总图提示词（多格）；生视频 → 视频提示词（动作与运镜）
  const dedicated = capability === "image" ? shot.keyframePrompt : capability === "video" ? shot.videoPrompt : "";
  if (dedicated && dedicated.trim()) return dedicated.trim();

  // 其次用由结构化字段推导的提示词
  if (shot.specJson) {
    try {
      const spec = JSON.parse(shot.specJson) as { imagePrompt?: string; videoPrompt?: string };
      const composed = capability === "image" ? spec.imagePrompt : capability === "video" ? spec.videoPrompt : "";
      if (composed && composed.trim()) return composed.trim();
    } catch {
      // 结构化结果损坏时退回默认提示词
    }
  }
  return (shot.prompt ?? "").trim() || shot.title;
}


/** Dynamics-only repair with project-mode routing and a source snapshot. */
function queueVideoPromptRepair(shotId: string, requestedProfileId?: string) {
  const profileId = workflowProfileForMode({ mode: automationModeForShotId(shotId),
    key: "kernel.engine.video-prompt.text", capability: "text", requestedProfileId });
  const profile = getProfile(profileId);
  if (!profile) return { ok: false as const, error: { code: "PROFILE_NOT_FOUND", message: "视频提示词组合不存在" } };
  const prepared = prepareShotPromptRequest(shotId, "video", { videoModel: getShot(shotId)?.videoPromptModel || undefined });
  if (!prepared.ok) return prepared;
  const request = prepared.request;
  return createJob({ capability: "text", targetType: "shot", targetId: shotId, profileId,
    activeTaskKey: ["video-repair", shotId, profileId, request.videoSourceSignature].join(":"),
    request: { prompt: request.prompt,
      referenceImages: (profile.adapter === "codex-agent" || profile.adapter === "antigravity-agent") ? request.videoReferencePlan?.references : undefined,
      options: { taskRole: "video-prompt-writing", promptTarget: "video", promptAttempt: 0,
        codexSystemPrompt: request.systemPrompt, codexOutputSchema: request.outputSchema,
        autoApplyPrompt: false, videoFeedbackAudit: true, videoSourceSignature: request.videoSourceSignature,
        videoReferenceManifest: request.videoReferenceManifest, videoPromptModel: request.videoModel } },
  });
}

// ── AI 写分镜提示词（关键帧 / 生视频 分开）───────────────────────
api.post("/shots/:id/write-prompt", async (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const body = (await c.req.json().catch(() => ({}))) as {
    target?: string; profileId?: string; videoModel?: string; videoProfileId?: string; reviewFeedback?: string; pipelineTextReview?: boolean; videoPromptWorkflowId?: string;
  };
  const target = body.target === "video" ? "video" : body.target === "keyframe" ? "keyframe" : null;
  if (!target) return fail(c as never, 400, "INVALID_TARGET", "target 只能是 keyframe / video");
  const profileId = workflowProfileForMode({ mode: automationModeForShotId(shot.id), key: target === "keyframe" ? "kernel.engine.keyframe-prompt.text" : "kernel.engine.video-prompt.text", capability: "text", requestedProfileId: body.profileId });
  const profile = getProfile(profileId);
  if (!profile) return fail(c as never, 404, "PROFILE_NOT_FOUND", "供应商组合不存在");
  if ((profile.adapter === "codex-agent" || profile.adapter === "antigravity-agent") && target === "keyframe") {
    // 本机 Codex 仍走同步等待；真正的后台通道是 /write-prompt/codex。
    const result = await writeShotPrompt(shot.id, target, {
      profileId,
    });
    if (!result.ok) return c.json({ ok: false, error: result.error }, 502);
    return c.json({ ok: true, mode: "immediate", ...result.result });
  }

  // 外部文本通路：入队成正式 Job，任务列表可见、切页不丢成果，
  // 完成后由 runner 调用 applyShotPromptResult 写回分镜（与人工保存同一套校验）。
  const prepared = prepareShotPromptRequest(shot.id, target, {
    videoModel: target === "video" ? body.videoModel : undefined,
    videoProfileId: target === "video" ? body.videoProfileId : undefined,
    reviewFeedback: target === "video" ? body.reviewFeedback : undefined,
  });
  if (!prepared.ok) return c.json({ ok: false, error: prepared.error }, 400);
  const request = prepared.request;
  const promptRevision = sha256Hex(JSON.stringify({
    target,
    prompt: request.prompt,
    systemPrompt: request.systemPrompt,
    videoModel: request.videoModel,
    videoProfileId: body.videoProfileId ?? "",
  })).slice(0, 16);
  const queued = createJob({
    capability: "text",
    targetType: "shot",
    targetId: shot.id,
    profileId,
    activeTaskKey: `prompt-writing:${shot.id}:${target}:${profileId}:${promptRevision}`,
    idempotencyKey: target === "video" && body.pipelineTextReview && body.videoPromptWorkflowId
      ? `pipeline-video-prompt:${body.videoPromptWorkflowId}:${profileId}:${promptRevision}` : undefined,
    request: {
      prompt: request.prompt,
      referenceImages: target === "video" && (profile.adapter === "codex-agent" || profile.adapter === "antigravity-agent") ? request.videoReferencePlan?.references : undefined,
      options: {
        taskRole: target === "keyframe" ? "keyframe-prompt-writing" : "video-prompt-writing",
        codexSystemPrompt: request.systemPrompt,
        codexOutputSchema: target === "keyframe" ? KEYFRAME_PROMPT_OUTPUT_SCHEMA : VIDEO_PROMPT_OUTPUT_SCHEMA,
        promptTarget: target,
        promptRevision,
        autoResultHandoff: true,
        autoApplyPrompt: target === "keyframe",
        videoFeedbackAudit: target === "video" && !body.pipelineTextReview,
        videoPromptWorkflowId: target === "video" && body.pipelineTextReview ? body.videoPromptWorkflowId : undefined,
        videoPromptReviewFeedback: target === "video" ? body.reviewFeedback ?? "" : undefined,
        videoReferenceManifest: target === "video" ? request.videoReferenceManifest : undefined,
        videoSourceSignature: target === "video" ? request.videoSourceSignature : undefined,
        videoPromptModel: target === "video" ? request.videoModel : undefined,
        videoProfileId: target === "video" ? body.videoProfileId ?? "" : undefined,
        keyframeQcFeedbackBlock: target === "keyframe" ? request.keyframeQcFeedbackBlock : undefined,
      },
    },
  });
  if (!queued.ok) return c.json({ ok: false, error: queued.error }, 400);
  return c.json({ ok: true, mode: "background", job: queued.job }, 202);
});

type CodexPromptJobOptions = {
  codexSystemPrompt?: string;
  codexOutputSchema?: unknown;
  promptTarget?: PromptTarget;
  promptRevision?: string;
  promptAttempt?: number;
  videoReferenceManifest?: string;
  videoSourceSignature?: string;
  videoFeedbackAudit?: boolean;
  videoPromptAuditParentJobId?: string;
  videoAuditAttempt?: number;
  videoPromptModel?: string;
  videoProfileId?: string;
  keyframeQcFeedbackBlock?: string;
  remediationCycleId?: string;
  remediationAttempt?: number;
};

function repairCodexPromptWritingPrompt(target: PromptTarget, issue: string): string {
  return [
    `# 上一次${target === "keyframe" ? "关键帧" : "视频"}提示词需要修正`,
    "请重新输出完整 JSON，不要解释、不要 Markdown 代码围栏。",
    `- 校验问题：${issue}`,
    target === "video"
      ? "必须逐字保留全部对白和时间；2–4个因果阶段从0连续覆盖时长，不强制四格等分，不重复台词。"
      : "必须严格输出四格，位置与角色依次为：左上 First、右上 过渡1、左下 过渡2、右下 Last。",
  ].join("\n");
}

/** 旧提示词可能已保存过人物硬约束；提交前剥离，确保本次只追加一份最新契约。 */
function stripLegacyImageReferenceContract(prompt: string): string {
  return prompt
    .replace(/\n?【关键帧人物参考图硬约束（逐格检查，违反即不合格）】[\s\S]*?(?=\n【|$)/u, "")
    .replace(/\n?【关键帧人物身份锁定（逐格检查，违反即不合格）】[\s\S]*?(?=\n【|$)/u, "")
    .trim();
}

/** 把单镜关键帧/视频提示词写作交给 Codex 后台任务，结果只返回预览，不直接写入分镜。 */
api.post("/shots/:id/write-prompt/codex", async (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const promptMode = automationModeForShotId(shot.id);
  if (!isLocalAgentMode(promptMode)) return fail(c as never, 409, "AUTOMATION_MODE_CODEX_DISABLED", "当前项目运行模式不是本机智能体模式（Codex纯血 / Gemini纯血），不能创建本机提示词任务。");
  const body = (await c.req.json().catch(() => ({}))) as {
    target?: string; profileId?: string; videoModel?: string; videoProfileId?: string; reviewFeedback?: string; pipelineTextReview?: boolean; videoPromptWorkflowId?: string; promptResumeId?: string;
  };
  const target: PromptTarget | null = body.target === "video" ? "video" : body.target === "keyframe" ? "keyframe" : null;
  if (!target) return fail(c as never, 400, "INVALID_TARGET", "target 只能是 keyframe / video");
  const profileId = workflowProfileForMode({ mode: promptMode, key: target === "keyframe" ? "kernel.engine.keyframe-prompt.text" : "kernel.engine.video-prompt.text", capability: "text", requestedProfileId: body.profileId });
  const profile = getProfile(profileId);
  if (!profile) return fail(c as never, 404, "PROFILE_NOT_FOUND", "本机智能体组合不存在");
  if (profile.adapter !== "codex-agent" && profile.adapter !== "antigravity-agent" || profile.capability !== "text") {
    return fail(c as never, 400, "PROFILE_NOT_CODEX", "请选择本机智能体组合");
  }
  const prepared = prepareShotPromptRequest(shot.id, target, {
    videoModel: target === "video" ? body.videoModel : undefined,
    videoProfileId: target === "video" ? body.videoProfileId : undefined,
    reviewFeedback: target === "video" ? body.reviewFeedback : undefined,
  });
  if (!prepared.ok) return c.json({ ok: false, error: prepared.error }, 400);
  const request = prepared.request;
  // 任务复用键必须包含写作输入指纹：若人工分镜提示词、资产引用或目标视频模型已变化，
  // 即使同类型的旧任务还在排队/运行，也不能复用旧请求把历史结果返回给用户。
  const promptRevision = sha256Hex(JSON.stringify({
    target,
    prompt: request.prompt,
    systemPrompt: request.systemPrompt,
    videoModel: request.videoModel,
    videoProfileId: body.videoProfileId ?? "",
  })).slice(0, 16);
  const result = createJob({
    capability: "text",
    targetType: "shot",
    targetId: shot.id,
    profileId,
    activeTaskKey: `prompt-writing:${shot.id}:${target}:${profileId}:${promptRevision}`,
    idempotencyKey: target === "video" && body.pipelineTextReview && body.videoPromptWorkflowId
      ? `pipeline-video-prompt:${body.videoPromptWorkflowId}:${profileId}:${promptRevision}`
      : target === "keyframe" && typeof body.promptResumeId === "string" && body.promptResumeId.trim()
        ? `pipeline-keyframe-prompt-resume:${body.promptResumeId}:${profileId}:${promptRevision}` : undefined,
    request: {
      prompt: request.prompt,
      referenceImages: target === "video" && (profile.adapter === "codex-agent" || profile.adapter === "antigravity-agent") ? request.videoReferencePlan?.references : undefined,
      options: {
        taskRole: target === "keyframe" ? "keyframe-prompt-writing" : "video-prompt-writing",
        codexSystemPrompt: request.systemPrompt,
        codexOutputSchema: target === "keyframe" ? KEYFRAME_PROMPT_OUTPUT_SCHEMA : VIDEO_PROMPT_OUTPUT_SCHEMA,
        promptTarget: target,
        promptRevision,
        autoResultHandoff: true,
        promptAttempt: 0,
        videoFeedbackAudit: target === "video" && !body.pipelineTextReview,
        videoPromptWorkflowId: target === "video" && body.pipelineTextReview ? body.videoPromptWorkflowId : undefined,
        videoPromptReviewFeedback: target === "video" ? body.reviewFeedback ?? "" : undefined,
        videoReferenceManifest: target === "video" ? request.videoReferenceManifest : undefined,
        videoSourceSignature: target === "video" ? request.videoSourceSignature : undefined,
        videoPromptModel: target === "video" ? request.videoModel : undefined,
        videoProfileId: target === "video" ? body.videoProfileId ?? "" : undefined,
        keyframeQcFeedbackBlock: target === "keyframe" ? request.keyframeQcFeedbackBlock : undefined,
      },
    },
  });
  if (!result.ok) return c.json({ ok: false, error: result.error }, 400);
  return c.json({ ok: true, job: result.job }, 202);
});

/** 技术故障只重试审核，沿用已有候选，不触发提示词重写或付费生成。 */
api.post("/shots/:id/write-prompt/codex/:jobId/retry-audit", (c) => {
  const shot = getShot(c.req.param("id"));
  const stored = getJobExecution(c.req.param("jobId"));
  if (!shot || !stored || stored.job.targetId !== shot.id) return fail(c as never, 404, "CODEX_JOB_NOT_FOUND", "找不到该分镜的提示词任务");
  const options = stored.request.options as CodexPromptJobOptions | undefined;
  if (options?.promptTarget !== "video" || stored.job.status !== "succeeded") return fail(c as never, 409, "AUDIT_RETRY_INVALID", "只能重试已完成视频文字候选的审核");
  const parsed = parseShotPromptOutput(shot.id, "video", stored.job.output?.text ?? "", stored.job.profileLabel,
    options.videoReferenceManifest, options.videoPromptModel, undefined, options.videoSourceSignature);
  if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, 409);
  const retryMode = automationModeForShotId(shot.id);
  const retryProfileId = retryMode === "deepseek"
    ? workflowProfileForMode({ mode: retryMode, key: "kernel.engine.pipeline.text", capability: "text" })
    : stored.job.profileId;
  const audit = videoPromptAuditTask(stored.job.id, shot.id, parsed.result.prompt, retryProfileId, { restart: true });
  return c.json({ ok: true, job: stored.job, note: audit.status === "pending" ? audit.note : "审核已有有效结论，不重复执行。" });
});

/** 读取 Codex 提示词任务；未通过四格/台词/时间校验时自动修正一次。 */
api.post("/shots/:id/write-prompt/codex/:jobId", async (c) => {
  if (c.req.header("x-kernel-prompt-handoff") === "1" && !currentPromptResult(c.req.param("jobId")))
    return fail(c as never, 409, "PROMPT_HANDOFF_SUPERSEDED", "原输入或任务已更新，不自动处理历史结果");
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const stored = promptResultExecution(c.req.param("jobId"), shot.id);
  if (!stored || stored.job.targetId !== shot.id) {
    return fail(c as never, 404, "CODEX_JOB_NOT_FOUND", "找不到这个分镜的本机智能体提示词任务");
  }
  const job = stored.job;
  const promptJobOptions = stored.request.options as CodexPromptJobOptions | undefined;
  if (job.adapter !== "codex-agent" && job.adapter !== "antigravity-agent" && !promptJobOptions?.remediationCycleId && !promptJobOptions?.promptTarget) {
    return fail(c as never, 400, "JOB_NOT_CODEX_PROMPT", "该任务不是本机智能体提示词任务");
  }
  const requestOptions = (stored.request.options ?? {}) as CodexPromptJobOptions;
  const target = requestOptions.promptTarget;
  if (target !== "keyframe" && target !== "video") {
    return c.json({ ok: true, status: "failed", job, error: { code: "CODEX_JOB_INPUT_MISSING", message: "提示词任务缺少提示词类型" } });
  }
  const remediationCycleId = requestOptions.remediationCycleId?.trim();
  let remediation = remediationCycleId ? getRejectionRemediationCycle(remediationCycleId) : undefined;
  // 资产恢复或独立审计已换成新提示词任务时，旧页面轮询不能再次审计旧结果。
  if (remediation?.jobId && remediation.jobId !== job.id) {
    const current = getJobExecution(remediation.jobId);
    if (current) {
      return c.json({
        ok: true, status: "retrying", target, job: current.job, remediation,
        note: "已基于补齐的资产启动新一轮提示词重写与独立审计。",
      });
    }
  }
  if (remediation && (remediation.status === "queued" || remediation.status === "audit_retry")) {
    remediation = setRejectionRemediationStatus(remediation.id, "running") ?? remediation;
  }
  // 普通提示词任务和驳回修复任务都必须等 Codex 真正完成后再解析。
  // 这里过去错误地只保护了 remediation 流程，导致普通任务刚入队、output 尚为空时
  // 就被当成“模型没有返回正文”，并立即创建一次无意义的自动重试。
  if (job.status === "queued" || job.status === "running") {
    return c.json({ ok: true, status: job.status, target, job, remediation });
  }
  if (job.status === "cancelled") {
    return c.json({ ok: true, status: "cancelled", target, job,
      error: { code: "CODEX_JOB_CANCELLED", message: "提示词任务已取消；不会通过结果解析或自动恢复重新创建写作任务。" }, remediation });
  }
  if (job.status === "failed") {
    if (remediation) {
      remediation = setRejectionRemediationStatus(remediation.id, "failed", {
        ...remediation.audit,
        summary: job.error?.message ?? "本机智能体提示词任务失败",
        checkedAt: new Date().toISOString(),
      }) ?? remediation;
    }
    return c.json({ ok: true, status: "failed", target, job, error: job.error, remediation });
  }
  const text = job.output?.kind === "text" ? job.output.text ?? "" : "";
  let assetCooperation: RejectionAssetCooperation | undefined;
  if (target === "keyframe" && remediation) {
    try {
      const gaps = parseRejectionAssetGaps(text);
      assetCooperation = applyRejectionAssetCooperation(shot.id, gaps);
    } catch (error) {
      assetCooperation = {
        requested: 0,
        createdItems: 0,
        createdUids: [],
        addedRefs: 0,
        mounted: [],
        skipped: [{ name: "资产缺口", reason: error instanceof Error ? error.message : String(error) }],
        complete: false,
      };
    }
  }
  const parsed = parseShotPromptOutput(
    shot.id,
    target,
    text,
    job.profileLabel,
    requestOptions.videoReferenceManifest,
    requestOptions.videoPromptModel,
    requestOptions.keyframeQcFeedbackBlock,
    requestOptions.videoSourceSignature,
  );
  if (!parsed.ok) {
    if (!["KEYFRAME_QC_CHANGED", "VIDEO_PROMPT_SOURCE_CHANGED"].includes(parsed.error.code) && (requestOptions.promptAttempt ?? 0) < 1) {
      const retry = createJob({
        capability: "text",
        targetType: "shot",
        targetId: shot.id,
        profileId: job.profileId,
        idempotencyKey: `auto-retry:${job.id}`,
        retryOfJobId: job.id,
        request: {
          ...stored.request,
          prompt: `${stored.request.prompt}\n\n${repairCodexPromptWritingPrompt(target, parsed.error.message)}`,
          options: { ...requestOptions, promptAttempt: 1 },
        },
      });
      if (retry.ok) {
        return c.json({
          ok: true,
          status: "retrying",
          target,
          job: retry.job,
          note: "首轮提示词未通过校验，已自动交给当前提示词通道修正一次。",
          remediation,
        });
      }
    }
    if (remediation) {
      remediation = setRejectionRemediationStatus(remediation.id, "failed", {
        ...remediation.audit,
        summary: `提示词结构校验失败：${parsed.error.message}`,
        checkedAt: new Date().toISOString(),
      }) ?? remediation;
    }
    return c.json({
      ok: true,
      status: "failed",
      target,
      job,
      error: { code: "CODEX_PROMPT_INVALID", message: `提示词结果无效：${parsed.error.message}` },
      remediation,
    });
  }

  if (target === "video" && requestOptions.videoFeedbackAudit) {
    const audit = videoPromptAuditTask(job.id, shot.id, parsed.result.prompt, job.profileId);
    if (audit.status === "pending") return c.json({ ok: true, status: audit.job.status, target, job,
      auditJob: audit.job, note: audit.note });
    const review = audit.review;
    // Recheck after slow visual/text review; the source may have changed while the audit was running.
    if (requestOptions.videoSourceSignature !== videoSourceSignature(getShot(shot.id)!, requestOptions.videoPromptModel, requestOptions.videoReferenceManifest)) {
      return c.json({ ok: true, status: "failed", target, job,
        error: { code: "VIDEO_PROMPT_SOURCE_CHANGED", message: "复审期间剧情或参考图改变，旧结果未写回。" } });
    }
    if (review.status === "skipped") return c.json({ ok: true, status: "failed", target, job,
      error: { code: "VIDEO_PROMPT_AUDIT_UNAVAILABLE", message: review.skippedReason ?? "视频文字复审不可用；未放行。" }, auditRetryJobId: job.id });
    if (review.status === "fail") {
      if ((requestOptions.videoAuditAttempt ?? 0) < 2) {
        const rewrite = prepareShotPromptRequest(shot.id, "video", { videoModel: requestOptions.videoPromptModel,
          reviewFeedback: [review.feedback, ...review.issues].filter(Boolean).join("；") });
        if (!rewrite.ok) return c.json({ ok: true, status: "failed", target, job, error: rewrite.error });
        const retry = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: job.profileId,
          idempotencyKey: `video-review-rewrite:${job.id}`, retryOfJobId: job.id,
          request: { ...stored.request, prompt: rewrite.request.prompt,
            options: { ...requestOptions, promptAttempt: 0, videoAuditAttempt: (requestOptions.videoAuditAttempt ?? 0) + 1 } } });
        if (retry.ok) return c.json({ ok: true, status: "retrying", target, job: retry.job,
          note: "视频提示词复审未通过，已转成正文改写要求；改完会再次复审，不追加投诉直接生视频。" });
      }
      return c.json({ ok: true, status: "failed", target, job,
        error: { code: "VIDEO_PROMPT_AUDIT_FAILED", message: "两次文字修复后仍未通过复审；候选保留待人工处理：" + [review.feedback, ...review.issues].join("；") } });
    }
  }

  if (target === "keyframe" && remediation) {
    if (["ready", "applied"].includes(remediation.status)) {
      return c.json({
        ok: true,
        status: "succeeded",
        target,
        job,
        result: parsed.result,
        remediation,
        note: "新提示词已通过驳回理由吸收审计，请复核并保存。",
      });
    }
    if (["audit_failed", "failed"].includes(remediation.status)) {
      const missing = remediation.audit.missing ?? [];
      return c.json({
        ok: true,
        status: "failed",
        target,
        job,
        error: {
          code: "REJECTION_AUDIT_FAILED",
          message: remediation.audit.summary || `驳回修复未通过独立审计：${missing.map((item) => item.missingInstruction || item.rejectionId).join("；")}`,
        },
        remediation,
        audit: remediation.audit,
      });
    }
    if (remediation.status === "assets_pending") {
      return c.json({
        ok: true, status: "assets_pending", target, job, remediation,
        note: "正在自动补齐并质检审计发现的资产；就绪后会重新编写提示词并复审。",
      });
    }
    const auditSourceVersion = resultReceiptVersion(job.id);
    const audited = await auditKeyframeRemediation(
      remediation.id,
      parsed.result.prompt,
      parsed.result.panels ?? [],
      assetCooperation,
    );
    if (jobBusinessOwnerDisposition(currentJobBusinessOwner()) !== "runnable")
      return fail(c as never, 409, "PIPELINE_OWNER_NOT_RUNNING", "审核期间原流水线已暂停、取消或换轮次，旧结果未继续应用");
    if (auditSourceVersion !== resultReceiptVersion(job.id))
      return fail(c as never, 409, "PROMPT_RESULT_SOURCE_CHANGED", "审核期间分镜或任务版本已变化，旧结果未继续应用");
    if (!audited.ok) {
      const auditError: RejectionAudit = {
        covered: false,
        summary: audited.error.message,
        checks: remediation.rejectionSnapshot.map((item) => ({
          rejectionId: item.id,
          covered: false,
          evidence: "",
          missingInstruction: "审计调用失败，必须重新审核后再生成",
        })),
        missing: remediation.rejectionSnapshot.map((item) => ({
          rejectionId: item.id,
          covered: false,
          evidence: "",
          missingInstruction: "审计调用失败，必须重新审核后再生成",
        })),
        assetCooperation,
        checkedAt: new Date().toISOString(),
      };
      remediation = recordRejectionAudit(remediation.id, auditError, { status: "audit_failed" }) ?? remediation;
      return c.json({
        ok: true,
        status: "failed",
        target,
        job,
        error: { code: "REJECTION_AUDIT_UNAVAILABLE", message: `驳回吸收审计调用失败，已拦截生成：${audited.error.message}` },
        remediation,
        audit: auditError,
      });
    }
    const audit = audited.audit;
    if (!audit.covered) {
      const attempt = requestOptions.remediationAttempt ?? 0;
      const assetGap = audit.missing.some((item) => item.rejectionId === "ASSET-COVERAGE");
      const mounted = audit.assetCooperation?.mounted ?? [];
      if (assetGap && mounted.length > 0 && attempt < 3) {
        remediation = recordRejectionAudit(remediation.id, {
          ...audit,
          assetRecovery: { wave: attempt + 1 },
        }, { status: "assets_pending", jobId: job.id }) ?? remediation;
        return c.json({
          ok: true,
          status: "assets_pending",
          target,
          job,
          remediation,
          audit: remediation.audit,
          note: "独立审计发现资产缺口；正在补齐并审核资产，完成后会重写提示词并重新审计。",
        });
      }
      if (attempt < 1 && audit.missing.length > 0) {
        const retry = createRejectionAuditRetryJob({
          cycleId: remediation.id,
          basePrompt: stored.request.prompt,
          attempt: attempt + 1,
          missing: audit.missing,
          assetCooperation: audit.assetCooperation,
        });
        if (retry.ok) {
          return c.json({
            ok: true,
            status: "retrying",
            target,
            job: retry.job,
            note: "独立驳回审计未通过，已自动发起一次定向返工。",
            remediation: retry.cycle,
            audit,
          });
        }
      }
      remediation = recordRejectionAudit(remediation.id, audit, { status: "audit_failed" }) ?? remediation;
      return c.json({
        ok: true,
        status: "failed",
        target,
        job,
        error: {
          code: "REJECTION_AUDIT_FAILED",
          message: `驳回修复未通过独立审计：${audit.missing.map((item) => item.missingInstruction || item.rejectionId).join("；")}`,
        },
        remediation,
        audit,
      });
    }
    if (rejectionRemediationSuperseded(remediation)) {
      remediation = recordRejectionAudit(remediation.id, {
        ...audit, covered: false,
        summary: "本轮修复期间已有更新的优选关键帧或视频；审计通过的旧提示词不再自动应用，避免覆盖后续成果。",
      }, { status: "audit_failed", jobId: job.id }) ?? remediation;
      return c.json({ ok: true, status: "failed", target, job, remediation,
        error: { code: "REMEDIATION_SUPERSEDED", message: remediation.audit.summary } });
    }
    remediation = recordRejectionAudit(remediation.id, audit, { status: "ready", jobId: job.id }) ?? remediation;
    return c.json({
      ok: true,
      status: "succeeded",
      target,
      job,
      result: parsed.result,
      remediation,
      audit,
      note: "新提示词已通过驳回理由吸收审计，请复核并保存。",
    });
  }

  return c.json({ ok: true, status: "succeeded", target, job, result: parsed.result, remediation });
});


/** 审计失败后由用户手动重启驳回修复；仍会重新走独立审计，不会绕过质量闸门。 */
api.post("/shots/:id/rejection-remediation/retry", async (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");

  const body = (await c.req.json().catch(() => ({}))) as { profileId?: string };
  const rejected = listRejections("shot", shot.id).filter((item) => !item.resolved && item.assetId);
  const trigger = rejected.find((item) => item.mediaKind === "video") ?? rejected[0];
  if (!trigger?.assetId) {
    return fail(c as never, 409, "NO_ACTIVE_REJECTION", "当前没有可修复的驳回理由");
  }
  if (trigger.mediaKind === "video") {
    const spec = fromJson<Record<string, any>>(shot.specJson, {});
    const scope = spec.videoRejectionScopes?.[trigger.id]?.scope ?? "motion";
    if (scope === "motion") {
      const queued = queueVideoPromptRepair(shot.id, body.profileId);
      if (!queued.ok) return c.json({ ok: false, error: queued.error }, 409);
      return c.json({ ok: true, remediation: { cycle: null, job: queued.job, target: "video" } }, 202);
    }
    if (scope !== "reference") return fail(c as never, 409, "VIDEO_REPAIR_ROUTE_REQUIRED",
      scope === "story" ? "先修订确认分镜，不走关键帧资产补齐。" : "请核对现有任务与产物，不重复创建付费任务。");
  }
  const result = await startKeyframeRejectionRemediation({
    shotId: shot.id,
    triggerAssetId: trigger.assetId,
    triggerMediaKind: trigger.mediaKind === "video" ? "video" : trigger.mediaKind === "image" ? "image" : "other",
    requestedProfileId: body.profileId,
  });
  if (!result.ok) {
    return c.json({ ok: false, error: result.error, remediation: result.cycle ?? null }, 409);
  }
  return c.json({ ok: true, remediation: { cycle: result.cycle, job: result.job } }, 202);
});

// ── 任务 ──────────────────────────────────────────────────────────
function withBrowserQueueState<T extends ReturnType<typeof getJob>>(job: T): T & {
  queuePending?: boolean;
  queueLabel?: string | null;
  browserAttention?: boolean;
  browserError?: string;
} {
  if (!job || job.adapter !== "jimeng-browser" || !["queued","running"].includes(job.status)) return job as T & { queuePending?: boolean; queueLabel?: string | null };
  const task = getJimengBrowserTask(job.id);
  if (task?.state === 'awaiting_manual') return { ...job, queuePending: false, queueLabel: '需要处理，非正在生成', browserAttention: true, browserError: task.error };
  if (!task || !isJimengTaskQueuePending(task)) return { ...job, queuePending: job.status === "queued", queueLabel: null };
  return {
    ...job,
    pinned: task.priority > 0,
    prioritizedAt: task.prioritizedAt ?? null,
    queuePending: true,
    queueLabel: "等待网页接管",
  };
}

api.get("/runtime/text-invocations", (c) => c.json({ ok: true,
  invocations: listDurableTextInvocations({ dramaId: c.req.query("dramaId"),
    activeOnly: c.req.query("activeOnly") === "true", limit: Number(c.req.query("limit") || 50) }) }));
api.get("/runtime/media-work", (c) => c.json({ ok: true, work: listMediaWork(), resources: mediaResourceSnapshot(), resourceDiagnostics: mediaResourceDiagnostics() }));
api.get("/runtime/jimeng-owners", (c) => c.json({ ok: true, owners: listJimengTakeoverOwners() }));
api.get("/runtime/automation", (c) => c.json({ ok: true, ...automationRuntimeSnapshot(c.req.query("dramaId"),c.req.query("view")==="summary") }));
// Historical aggregation is explicit, not part of every lightweight queue poll.
api.get("/runtime/automation/metrics", async (c) => {
  try { return c.json({ ok: true, ...await readExecutionMetrics(c.req.query("dramaId")) }); }
  catch (error) { return fail(c as never, 503, "STATISTICS_READ_FAILED", error instanceof Error ? error.message : String(error)); }
});

api.post("/runtime/text-invocations/:id/cancel", (c) => c.json({ ok: true, cancelled: cancelDurableTextInvocation(c.req.param("id")) }));
api.post("/runtime/text-invocations/:id/retry", (c) => {
  if (!authorizeDurableTextRetry(c.req.param("id"))) return fail(c as never, 409, "TEXT_RETRY_NOT_AVAILABLE", "仅未被替代的已取消调用可以授权重试");
  return c.json({ ok: true, note: "已允许原业务重试。未重启已暂停或取消的流水线；请从原业务检查点继续。" });
});

api.get("/jobs", (c) => {
  const limit = Math.max(1, Math.min(500, Math.floor(Number(c.req.query("limit") ?? 50)) || 50));
  const requestedScope = c.req.query("scope");
  const scope = requestedScope === "active" || requestedScope === "completed" ? requestedScope : "all";
  const dramaId = c.req.query("dramaId");
  if (dramaId && !get("SELECT id FROM dramas WHERE id=?", dramaId)) return fail(c as never, 404, "DRAMA_NOT_FOUND", "漫剧项目不存在");
  const view = c.req.query("view") === "summary" ? "summary" : "full";
  if (view === "summary" && c.req.query("paged") === "true") {
    if (scope !== "completed") return fail(c as never, 400, "INVALID_HISTORY_SCOPE", "历史分页仅用于完成记录");
    const targetId = c.req.query("targetId");
    const scopeKey = JSON.stringify([dramaId ?? null, targetId ?? null]);
    let before: { time: string; id: string } | undefined;
    const cursor = c.req.query("cursor");
    if (cursor) {
      try {
        if (cursor.length > 2048) throw new Error("invalid cursor");
        const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
        if (decoded.scope !== scopeKey || typeof decoded.time !== "string" || typeof decoded.id !== "string"
          || decoded.time.length > 64 || !/^job_[A-Za-z0-9_-]+$/.test(decoded.id)) throw new Error("invalid cursor");
        before = { time: decoded.time, id: decoded.id };
      } catch { return fail(c as never, 400, "INVALID_HISTORY_CURSOR", "历史游标无效或不属于当前项目，请重新加载"); }
    }
    const pageLimit = Math.min(limit, 100);
    const rows = listJobs(pageLimit + 1, targetId, scope, dramaId, view, before);
    const jobs = rows.slice(0, pageLimit);
    const last = jobs.at(-1);
    const nextCursor = rows.length > pageLimit && last ? Buffer.from(JSON.stringify({ scope: scopeKey,
      time: last.finishedAt ?? last.createdAt, id: last.id })).toString("base64url") : null;
    return c.json({ ok: true, view, jobs: jobs.map(withBrowserQueueState), nextCursor });
  }
  return c.json({ ok: true, view, jobs: listJobs(limit, c.req.query("targetId"), scope, dramaId, view).map(withBrowserQueueState) });
});

api.get("/jobs/:id", (c) => {
  const job = getJob(c.req.param("id"));
  if (!job) return fail(c as never, 404, "JOB_NOT_FOUND", "任务不存在");
  return c.json({ ok: true, job: withBrowserQueueState(job) });
});

/** Retry a freshly proven pre-tool rate limit. An exact checkpoint receipt
 * commits its resume and the original job's queue permit together. */
api.post("/jobs/:id/retry-unsubmitted-image", async (c) => {
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown> | null;
  const checkpoint = body?.checkpoint;
  if (!body || typeof body !== "object" || Array.isArray(body)
    || Object.keys(body).some(key => key !== "checkpoint")
    || checkpoint !== undefined && (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)
      || Object.keys(checkpoint).some(key => !["runId", "checkpointId", "checkpointUpdatedAt"].includes(key))
      || ["runId", "checkpointId", "checkpointUpdatedAt"].some(key => {
        const value = (checkpoint as Record<string, unknown>)[key];
        return typeof value !== "string" || !value.trim() || value.length > 100;
      })))
    return fail(c as never, 400, "SHOT_CHECKPOINT_RESUME_INVALID", "原任务重试仅可携带当前单镜检查点，不能修改输入或运行配置");
  const result = await retryRateLimitedCodexImageJob(c.req.param("id"), {
    checkpoint: checkpoint as { runId: string; checkpointId: string; checkpointUpdatedAt: string } | undefined,
  });
  if (result.status === "blocked" || result.status === "stale")
    return fail(c as never, result.code === "JOB_NOT_FOUND" ? 404 : 409,
      result.code ?? "CODEX_IMAGE_RETRY_BLOCKED", result.message ?? "原任务不满足安全重试条件，未重新提交。");
  return c.json({ ok: true, result, job: getJob(c.req.param("id")) }, 202);
});

api.post("/jobs/:id/cancel", (c) => {
  const id = c.req.param("id");
  let result = cancelQueuedJob(id);
  if (!result.ok && result.reason === "not_queued" && result.job?.adapter === "jimeng-browser") {
    const browserResult = cancelQueuedJimengBrowserTask(id);
    if (browserResult.ok) result = cancelReservedJimengJob(id);
  }
  if (!result.ok && result.reason === "not_found") {
    return fail(c as never, 404, "JOB_NOT_FOUND", "任务不存在");
  }
  if (!result.ok) {
    return fail(
      c as never,
      409,
      "JOB_ALREADY_STARTED",
      "任务已开始实际执行，只有尚未接管的排队任务可以取消",
    );
  }
  return c.json({ ok: true, job: result.job });
});

api.post("/jobs/:id/priority", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { pinned?: boolean };
  const id = c.req.param("id");
  const pinned = body.pinned !== false;
  const result = prioritizeQueuedJob(id, pinned);
  if (!result.ok && result.reason === "not_queued" && result.job?.adapter === "jimeng-browser") {
    const browserResult = prioritizeJimengBrowserTask(id, pinned);
    if (browserResult.ok) {
      const job = getJob(id);
      if (job) return c.json({ ok: true, job: withBrowserQueueState(job) });
    }
  }
  if (!result.ok && result.reason === "not_found") return fail(c as never, 404, "JOB_NOT_FOUND", "任务不存在");
  if (!result.ok) return fail(c as never, 409, "JOB_ALREADY_STARTED", "任务已开始实际执行，只有尚未接管的排队任务可以调整优先级");
  return c.json({ ok: true, job: withBrowserQueueState(result.job) });
});

/** 本机浏览器桥接：读取等待接管的即梦任务包。只在 localhost 服务中使用。 */
api.get("/browser-automation/jimeng/tasks", (c) => {
  const tasks = listJimengBrowserTasks(false);
  const activeOnly = c.req.query("active") !== "false";
  // 接管队列必须 FIFO。底层列表为方便后台页展示采用“最新优先”，不能直接把第一条
  // 当成最早任务，否则新任务会持续插队、旧任务永远得不到处理。
  const activeTasks = tasks
    .filter((task) => task.state !== "completed" && task.state !== "failed" && task.state !== "cancelled" && task.state !== "awaiting_manual" && task.state !== "paused")
    .filter((task) => !(task.state === "awaiting_confirmation" && task.confirmationDecision === "manual_required"))
    .sort(compareJimengAutomationQueue);
  const attentionTasks = tasks
    .filter((task) => task.state === "awaiting_manual" || (task.state === "awaiting_confirmation" && task.confirmationDecision === "manual_required"))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const historySummary=c.req.query("view")==="summary";
  const requestedOffset=Number(c.req.query("offset") || 0);
  const requestedLimit=Number(c.req.query("limit") || 50);
  const offset=Number.isFinite(requestedOffset) ? Math.max(0,Math.floor(requestedOffset)) : 0;
  const limit=Number.isFinite(requestedLimit) ? Math.max(1,Math.min(100,Math.floor(requestedLimit))) : 50;
  const publicSummary=(task: (typeof tasks)[number]) => ({id:task.id,state:task.state,conversationTitle:task.conversationTitle,
    createdAt:task.createdAt,updatedAt:task.updatedAt,submittedAt:task.submittedAt,error:task.error,workerSlot:task.workerSlot,
    remoteProgressPercent:task.remoteProgressPercent,checkpoint:task.automation.checkpoint,browserModel:task.browserModel});
  return c.json({
    ok: true,
    tasks: historySummary ? (activeOnly ? activeTasks : tasks.slice(offset,offset+limit)).map(publicSummary) : activeOnly ? activeTasks : tasks,
    attentionTasks:historySummary ? attentionTasks.map(publicSummary) : attentionTasks,
    ...(historySummary ? {total:activeOnly ? activeTasks.length : tasks.length,nextOffset:!activeOnly && offset+limit<tasks.length ? offset+limit : null,view:"summary"} : {}),
  });
});

api.get("/browser-automation/jimeng/tasks/:id", (c) => {
  const task = getJimengBrowserTask(c.req.param("id"));
  if (task) {
    // “队列第 N 位”只描述尚未被浏览器接管的等待任务。已经上传、提交或回收中的
    // 任务仍占用自动化通道，但不能继续显示成“排队中”，否则用户会误以为没有执行。
    const pendingQueue = listJimengBrowserTasks(false, isJimengTaskQueuePending)
      .sort(compareJimengAutomationQueue);
    const queueIndex = pendingQueue.findIndex((item) => item.id === task.id);
    return c.json({
      ok: true,
      pending: false,
      task,
      queuePosition: queueIndex >= 0 ? queueIndex + 1 : null,
      queueDepth: pendingQueue.length,
    });
  }

  // Job 入队和适配器 submit 写入任务包之间存在短暂窗口。此时属于正常初始化，
  // 不能向界面抛“任务不存在”，否则每次点击都会闪一次假错误。
  const job = getJob(c.req.param("id"));
  if (job?.adapter === "jimeng-browser" && (job.status === "queued" || job.status === "running")) {
    return c.json({ ok: true, pending: true, task: null, queuePosition: null, queueDepth: null }, 202);
  }
  return fail(c as never, 404, "JIMENG_TASK_NOT_FOUND", "即梦网页任务不存在");
});

api.post("/browser-automation/jimeng/tasks/:id/pause", (c) => {
  const result = pauseJimengBrowserTask(c.req.param("id"));
  if (result.ok) return c.json({ ok: true, task: result.task });
  if (result.reason === "not_found") return fail(c as never, 404, "JIMENG_TASK_NOT_FOUND", "即梦网页任务不存在");
  if (result.reason === "cannot_pause") {
    return fail(c as never, 409, "JIMENG_TASK_CANNOT_PAUSE", "任务已提交到即梦或正在等待人工处理，不能暂停；可取消任务但远端可能已经扣费。");
  }
  return fail(c as never, 409, "JIMENG_TASK_TERMINAL", "任务已经结束，不能暂停。");
});

api.post("/browser-automation/jimeng/tasks/:id/resume", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { expectedUpdatedAt?: string; userConfirmedNoLibraryUploads?: boolean };
  const current = getJimengBrowserTask(c.req.param("id"));
  if (!current) return fail(c as never, 404, "JIMENG_TASK_NOT_FOUND", "即梦网页任务不存在");
  const currentJob = getJob(current.jobId);
  if (!currentJob || currentJob.status === "cancelled" || currentJob.status === "failed") {
    return fail(c as never, 409, "JIMENG_JOB_TERMINAL", "对应视频 Job 已结束，不能恢复；请重新提交生成任务。");
  }
  const execution = getJobExecution(currentJob.id);
  if (currentJob.status !== 'running' || !execution || jobBusinessOwnerDisposition(execution.request.options?.pipelineOwner, {type:currentJob.targetType,id:currentJob.targetId}) !== 'runnable')
    return fail(c as never, 409, 'JIMENG_OWNER_NOT_RUNNABLE', '原业务已暂停、取消、换代或完成，不能仅恢复网页任务。');
  const result = resumeJimengBrowserTask(current.id, body.expectedUpdatedAt, body.userConfirmedNoLibraryUploads === true);
  if (!result.ok) return fail(c as never, 409, result.reason === 'stale' ? 'JIMENG_TASK_CHANGED' : result.reason === 'locked' ? 'JIMENG_TASK_LOCKED' : 'JIMENG_TASK_NOT_RESUMABLE',
    result.reason === 'stale' ? '任务已变化，请刷新后再恢复。' : result.reason === 'locked' ? '原工作位仍有执行者，不能重叠接管。' : '仅暂停任务或明确未提交的创作入口技术失败可从原任务恢复；已有提交不重新生成。');
  return c.json({ ok: true, task: result.task }, 202);
});

api.post("/browser-automation/jimeng/tasks/:id/cancel", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
  const result = cancelJimengBrowserTask(c.req.param("id"), body.reason?.trim() || "用户取消了网页自动化任务");
  if (!result.ok) {
    if (result.reason === "not_found") return fail(c as never, 404, "JIMENG_TASK_NOT_FOUND", "即梦网页任务不存在");
    return fail(c as never, 409, "JIMENG_TASK_TERMINAL", "任务已经完成，不能取消。");
  }

  const currentJob = getJob(result.task.jobId);
  const cancelled = currentJob?.status === "running" ? cancelReservedJimengJob(currentJob.id) : null;
  const shot = currentJob?.targetType === "shot" ? getShot(currentJob.targetId) : undefined;
  if (currentJob && shot) {
    const pipeline = getEpisodePipeline(shot.episodeId);
    if (pipeline?.activeJobId === currentJob.id) {
      pauseEpisodePipeline(shot.episodeId);
    }
  }
  return c.json({
    ok: true,
    task: result.task,
    job: cancelled?.ok ? cancelled.job : currentJob ?? null,
  });
});

/** 网页自动化接管租约：同一任务同一时刻只允许一个执行回合操作。 */
api.post("/browser-automation/jimeng/tasks/:id/claim", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { owner?: string; leaseSeconds?: number; workerSlot?: JimengWorkerSlot };
  const owner = body.owner?.trim();
  if (!owner || owner.length > 100) {
    return fail(c as never, 400, "JIMENG_OWNER_REQUIRED", "接管任务必须提供有效的 owner");
  }
  const workerSlot = body.workerSlot === "A" || body.workerSlot === "B" ? body.workerSlot : undefined;
  const result = claimJimengBrowserTask(c.req.param("id"), owner, Number(body.leaseSeconds ?? 300), workerSlot);
  if (result.ok) {
    try {
      const task = await prepareJimengBrowserTaskReferences(result.task.id, result.leaseToken);
      return c.json({ ok: true, task, leaseToken: result.leaseToken });
    } catch (error) {
      releaseJimengBrowserTask(result.task.id, result.leaseToken);
      return fail(c as never, 409, "JIMENG_REFERENCE_PREPARATION_FAILED", error instanceof Error ? error.message : String(error));
    }
  }
  if (result.reason === "not_found") return fail(c as never, 404, "JIMENG_TASK_NOT_FOUND", "即梦网页任务不存在");
  if (result.reason === "locked") {
    return fail(c as never, 423, "JIMENG_TASK_LOCKED", "该任务或所属即梦工作位正由另一个自动化回合接管，请等待租约释放");
  }
  if (result.reason === "not_next") {
    return fail(c as never, 409, "JIMENG_TASK_NOT_NEXT", "该任务尚未轮到接管；请先处理队列中置顶或更早的任务");
  }
  if (result.reason === "wrong_worker") {
    return fail(c as never, 409, "JIMENG_WRONG_WORKER", `该任务已固定绑定即梦工作位 ${result.task?.workerSlot ?? "未知"}，禁止跨工作页接管`);
  }
  if (result.reason === "attempts_exhausted") {
    return fail(c as never, 409, "JIMENG_ATTEMPTS_EXHAUSTED", result.task?.error ?? "即梦自动化重试次数已用尽");
  }
  if (result.reason === "manual_attention") {
    return fail(c as never, 409, "JIMENG_MANUAL_ATTENTION_REQUIRED", result.task?.error ?? "该任务需要人工处理，不能自动接管");
  }
  if (result.reason === "paused") {
    return fail(c as never, 409, "JIMENG_TASK_PAUSED", "该即梦任务已由用户暂停；恢复后才会重新进入自动化队列");
  }
  return fail(c as never, 409, "JIMENG_TASK_TERMINAL", "该即梦任务已经结束");
});

/** Final business-input fence immediately before either potentially paid click.
 * The original nonce stays durable if the fence refuses; collection, never a
 * second submit, resolves an uncertain receipt. */
api.post("/browser-automation/jimeng/tasks/:id/submission-preflight", async (c) => {
  const body = await c.req.json().catch(() => ({})) as { leaseToken?: string; nonce?: string };
  const task = getJimengBrowserTask(c.req.param('id'));
  if (!task || !verifyJimengLease(task, body.leaseToken ?? ''))
    return fail(c as never, 423, 'JIMENG_LEASE_INVALID', '提交检查没有有效工作位租约');
  if (!body.nonce || task.submissionAttempt?.nonce !== body.nonce || task.submittedAt || task.boundRecord
    || !['awaiting_confirmation','auto_confirming'].includes(task.state))
    return fail(c as never, 409, 'JIMENG_SUBMISSION_CHANGED', '提交身份或任务状态已变化，不能继续确认');
  const issue = jimengPreparationIssue(task.id);
  if (issue) return fail(c as never, 409, issue.split(':')[0]!, issue);
  return c.json({ ok: true });
});

api.post("/browser-automation/jimeng/tasks/:id/heartbeat", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { leaseToken?: string; leaseSeconds?: number };
  const task = heartbeatJimengBrowserTask(c.req.param("id"), body.leaseToken ?? "", Number(body.leaseSeconds ?? 300));
  if (!task) return fail(c as never, 423, "JIMENG_LEASE_INVALID", "接管租约无效或已经过期");
  return c.json({ ok: true, task });
});

api.post("/browser-automation/jimeng/tasks/:id/release", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { leaseToken?: string };
  const task = releaseJimengBrowserTask(c.req.param("id"), body.leaseToken ?? "");
  if (!task) return fail(c as never, 423, "JIMENG_LEASE_INVALID", "接管租约无效或已经过期");
  return c.json({ ok: true, task });
});

/** 仅重置尚未提交的网页填写尝试；已提交任务绝不允许借此重复扣积分。 */
api.post("/browser-automation/jimeng/tasks/:id/reset", (c) => {
  const result = resetJimengBrowserTask(c.req.param("id"));
  if (result.ok) return c.json({ ok: true, task: result.task });
  if (result.reason === "not_found") {
    return fail(c as never, 404, "JIMENG_TASK_NOT_FOUND", "即梦网页任务不存在");
  }
  if (result.reason === "locked") {
    return fail(c as never, 423, "JIMENG_TASK_LOCKED", "该即梦任务正由自动化接管，请等待本轮释放后再重置");
  }
  return fail(c as never, 409, "JIMENG_TASK_ALREADY_SUBMITTED", "已提交或已完成的即梦任务不能重置，避免重复扣积分");
});

/**
 * 浏览器桥接专用素材读取端点。
 *
 * 浏览器桥接可按任务和 1-based 序号读取确定的参考素材。默认返回文件选择器
 * 使用的规范化上传副本；source=original 时返回原素材。路径只能来自任务包。
 */
api.get("/browser-automation/jimeng/tasks/:id/references/:index", (c) => {
  const task = getJimengBrowserTask(c.req.param("id"));
  if (!task) return fail(c as never, 404, "JIMENG_TASK_NOT_FOUND", "即梦网页任务不存在");
  const index = Number.parseInt(c.req.param("index"), 10);
  const reference = task.referenceImages.find((item) => item.index === index);
  if (!reference) return fail(c as never, 404, "JIMENG_REFERENCE_NOT_FOUND", "即梦任务参考素材不存在");
  const requestedPath = c.req.query("source") === "original"
    ? reference.path
    : reference.uploadPath ?? reference.path;
  const mime = extname(requestedPath).toLowerCase() === ".png"
    ? "image/png"
    : extname(requestedPath).toLowerCase() === ".webp"
      ? "image/webp"
      : "image/jpeg";
  c.header("Content-Disposition", `inline; filename=\"reference-${index}${extname(requestedPath)}\"`);
  return serveMediaRange(c, requestedPath, mime);
});

/**
 * 即梦页面结果监听器回调。令牌随任务随机生成，且只接受即梦视频 CDN，
 * 页面只负责报告 URL；下载、大小校验、归档和任务完成都在本机完成。
 */
api.post("/browser-automation/jimeng/tasks/:id/result-callback", async (c) => {
  const current = getJimengBrowserTask(c.req.param("id"));
  if (!current) return fail(c as never, 404, "JIMENG_TASK_NOT_FOUND", "即梦网页任务不存在");
  const raw = await c.req.text();
  let body: { token?: string; mediaUrl?: string; localPath?: string } = {};
  try { body = JSON.parse(raw) as typeof body; } catch { /* 返回统一的参数错误 */ }
  if (!verifyJimengResultCallbackToken(current, body.token ?? "")) {
    return fail(c as never, 403, "JIMENG_CALLBACK_FORBIDDEN", "即梦结果回调令牌无效");
  }
  if (!body.mediaUrl && !body.localPath) {
    return fail(c as never, 400, "JIMENG_RESULT_SOURCE_REQUIRED", "缺少即梦原文件路径或视频地址");
  }
  try {
    const task = body.localPath
      ? await collectJimengBrowserResultFile(current.id, body.localPath)
      : await collectJimengBrowserResult(current.id, body.mediaUrl!);
    return c.json({ ok: true, task: { id: task.id, state: task.state, resultPath: task.resultPath } });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const lowResolution = /播放器预览流|任务要求 \d+P/u.test(message);
    return fail(c as never, lowResolution ? 409 : 502, lowResolution ? "JIMENG_RESULT_RESOLUTION_TOO_LOW" : "JIMENG_RESULT_COLLECTION_FAILED", message);
  }
});

/**
 * 多结果冲突等情况由人工在即梦页裁决、再通过现有“系统外成片回传”上传。
 * 本接口只认当前镜头已优选且在任务创建后入库的视频，确认后终结原 Job，
 * 让剧集级持久化流水线沿用该成果继续推进。
 */
api.post("/browser-automation/jimeng/tasks/:id/resolve-manual", async (c) => {
  const task = getJimengBrowserTask(c.req.param("id"));
  if (!task) return fail(c as never, 404, "JIMENG_TASK_NOT_FOUND", "即梦网页任务不存在");
  if (isJimengLeaseActive(task)) {
    return fail(c as never, 423, "JIMENG_TASK_LOCKED", "该任务仍由网页自动化接管，请等待释放后再人工确认");
  }
  if (task.state === "completed" && task.manualResolution) {
    const job = getJob(task.jobId);
    const asset = getAsset(task.manualResolution.assetId);
    const shot = job?.targetType === "shot" ? getShot(job.targetId) : undefined;
    const currentPipeline = shot ? getEpisodePipeline(shot.episodeId) : null;
    const pipeline = currentPipeline?.status === "attention" && currentPipeline.activeJobId === task.jobId
      ? resumeEpisodePipeline(shot!.episodeId)
      : currentPipeline;
    return c.json({ ok: true, task, job, asset, pipeline, duplicate: true });
  }
  // 超时失败的任务同样允许人工结案：视频作业层已经支持 running/failed/queued
  // 收尾，这里若只认 awaiting_manual，用户就没法把即梦页面上已经出片的视频救回来。
  if (!canManuallyResolveJimengTask(task.state)) {
    return fail(c as never, 409, "JIMENG_NOT_AWAITING_MANUAL", "只有“需要人工处理”或已失败的即梦任务可以人工结案");
  }

  const job = getJob(task.jobId);
  if (!job || job.adapter !== "jimeng-browser" || job.targetType !== "shot" || job.capability !== "video") {
    return fail(c as never, 409, "JIMENG_JOB_INVALID", "即梦任务关联的生成 Job 不完整，不能人工结案");
  }
  const body = (await c.req.json().catch(() => ({}))) as { assetId?: string };
  const selectedVideo = body.assetId
    ? getAsset(body.assetId)
    : listAssets(job.targetId).find((asset) => asset.kind === "video" && asset.selected);
  if (!selectedVideo || selectedVideo.shotId !== job.targetId || selectedVideo.kind !== "video") {
    return fail(c as never, 409, "JIMENG_MANUAL_VIDEO_REQUIRED", "请先把人工选定的视频上传到当前分镜并设为优选");
  }
  if (!selectedVideo.selected) {
    return fail(c as never, 409, "JIMENG_MANUAL_VIDEO_NOT_SELECTED", "请先将人工上传的视频设为本镜优选，再确认已处理");
  }
  if (Date.parse(selectedVideo.createdAt) < Date.parse(task.createdAt)) {
    return fail(c as never, 409, "JIMENG_MANUAL_VIDEO_TOO_OLD", "当前优选视频早于本次即梦任务，请选择或上传本次人工处理的结果");
  }
  try {
    const info = await stat(selectedVideo.path);
    if (!info.isFile() || info.size < 1_024) throw new Error("视频文件无效");
  } catch {
    return fail(c as never, 409, "JIMENG_MANUAL_VIDEO_MISSING", "当前优选视频文件不存在或无效，请重新上传");
  }

  const completedJob = completeJimengJobWithExistingAsset(task.jobId, selectedVideo.id);
  if (!completedJob.ok) {
    const message = completedJob.reason === "not_running"
      ? "原生成任务已被其他流程结束，请刷新后检查任务状态"
      : completedJob.reason === "asset_invalid"
        ? "优选视频未通过文件与归属校验"
        : "原生成任务无法人工结案";
    return fail(c as never, 409, "JIMENG_MANUAL_RESOLUTION_FAILED", message);
  }
  const resolvedAt = new Date().toISOString();
  const completedTask = updateJimengBrowserTask(task.id, {
    state: "completed",
    resultPath: selectedVideo.path,
    remoteProgressPercent: 100,
    remoteProgressAt: resolvedAt,
    error: "",
    automationCheckpoint: "result_collected",
    manualResolution: {
      assetId: selectedVideo.id,
      resolvedAt,
      source: "selected-shot-video",
    },
  });
  if (!completedTask) {
    return fail(c as never, 500, "JIMENG_MANUAL_STATE_WRITE_FAILED", "生成 Job 已完成，但即梦任务状态写入失败，请重试确认");
  }
  const shot = getShot(job.targetId);
  const currentPipeline = shot ? getEpisodePipeline(shot.episodeId) : null;
  const pipeline = currentPipeline?.status === "attention" && currentPipeline.activeJobId === task.jobId
    ? resumeEpisodePipeline(shot!.episodeId)
    : currentPipeline;
  return c.json({ ok: true, task: completedTask, job: completedJob.job, asset: selectedVideo, pipeline, duplicate: false });
});

/**
 * 恢复扫描：把一次已付费提交的私有会话地址写回任务回执，让回收器按该会话
 * 找回原视频。只允许"已提交、未取回"的任务；不改提交身份、不会触发新生成。
 */
api.post("/browser-automation/jimeng/tasks/:id/recover-workspace", async (c) => {
  const task = getJimengBrowserTask(c.req.param("id"));
  if (!task) return fail(c as never, 404, "JIMENG_TASK_NOT_FOUND", "即梦网页任务不存在");
  if (!task.submissionAttempt) return fail(c as never, 409, "JIMENG_RESULT_IDENTITY_REQUIRED", "任务没有原提交身份，不能按会话恢复");
  if (task.state === "completed") return fail(c as never, 409, "JIMENG_RECOVERY_ALREADY_DONE", "任务已完成，无需恢复");
  if (isJimengLeaseActive(task)) return fail(c as never, 423, "JIMENG_TASK_LOCKED", "该任务正由网页自动化接管，请等待释放后再恢复");
  const body = (await c.req.json().catch(() => ({}))) as { pageUrl?: string; recordKey?: string; by?: string };
  let url: URL | null = null;
  try { url = new URL(String(body.pageUrl ?? "")); } catch { url = null; }
  if (!url || url.origin !== "https://jimeng.jianying.com" || !url.searchParams.get("workspace")
    || url.searchParams.get("workspace") === "0") {
    return fail(c as never, 400, "JIMENG_RECOVERY_WORKSPACE_INVALID", "恢复会话地址必须是即梦的独立工作区地址");
  }
  const recordKey = String(body.recordKey ?? "");
  if (recordKey && !/^[a-f0-9][a-f0-9-]{7,80}$/iu.test(recordKey))
    return fail(c as never, 400, "JIMENG_RECOVERY_RECORD_INVALID", "恢复记录号格式不正确");
  if (task.boundRecord && recordKey && task.boundRecord.recordKey !== recordKey)
    return fail(c as never, 409, "JIMENG_RESULT_ALREADY_BOUND", "任务已绑定其它结果，不能改绑");
  const now = new Date().toISOString();
  const previous = task.automation?.conversationLocator;
  const observedAt = previous?.observedAt && Date.parse(previous.observedAt) >= Date.parse(task.submissionAttempt.startedAt)
    ? previous.observedAt : now;
  const locator = {
    version: 1 as const,
    jobId: task.id,
    submissionNonce: task.submissionAttempt.nonce,
    name: previous?.name ?? "未命名对话",
    observedAt,
    pageUrl: url.href,
  };
  const boundRecord = task.boundRecord ?? (recordKey
    ? { recordKey, handoffKey: recordKey, submissionNonce: task.submissionAttempt.nonce }
    : undefined);
  const updated = updateJimengBrowserTask(task.id, {
    automationCheckpoint: "result_watch_installed",
    ...(boundRecord ? { boundRecord } : {}),
    conversationLocator: locator,
    workPageFingerprint: url.href,
  }, { recoveryPageUrl: url.href });
  return c.json({ ok: true, task: updated });
});
api.patch("/browser-automation/jimeng/tasks/:id", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    state?: JimengBrowserTaskState;
    conversationTitle?: string;
    remoteUrl?: string;
    remoteProgressPercent?: number;
    remoteProgressAt?: string;
    resultPath?: string;
    error?: string;
    submittedAt?: string;
    estimatedCredits?: number;
    resultWatchInstalledAt?: string;
    conversationRenamedAt?: string;
    uploadAudit?: JimengBrowserUploadAudit;
    leaseToken?: string;
    automationCheckpoint?: JimengAutomationCheckpoint;
    uploadedReferenceCount?: number;
    referenceLayoutVersion?: string;
    submissionContextVersion?: string;
    selectedModel?: string;
    modelAudit?: JimengModelAudit;
    generationSettingsAudit?: JimengGenerationSettingsAudit;
    promptHash?: string;
    workPageFingerprint?: string;
    conversationWitness?: import('./providers/adapters/jimeng-browser.ts').JimengConversationWitness;
    conversationWorkspace?: import('./providers/adapters/jimeng-browser.ts').JimengConversationWorkspace;
    conversationLocator?: import('./providers/adapters/jimeng-browser.ts').JimengConversationLocator;
    interferenceDetectedAt?: string;
    submissionAttempt?: SubmissionAttempt;
    boundRecord?: BoundRecord;
    resultSource?: ResultSource;
  };
  const current = getJimengBrowserTask(c.req.param("id"));
  if (!current) return fail(c as never, 404, "JIMENG_TASK_NOT_FOUND", "即梦网页任务不存在");
  if (isJimengLeaseActive(current) && !verifyJimengLease(current, body.leaseToken ?? "")) {
    return fail(c as never, 423, "JIMENG_TASK_LOCKED", "该即梦任务已锁定，拒绝无租约的页面状态改动");
  }
  try { validateJimengGenerationPatch(current, body); }
  catch (error) { return fail(c as never, 409, "JIMENG_GENERATION_IDENTITY_INVALID", error instanceof Error ? error.message : String(error)); }
  const allowedStates: JimengBrowserTaskState[] = ["awaiting_browser", "filling", "auto_confirming", "awaiting_confirmation", "submitted", "awaiting_collection", "collecting_result", "blocked_setup", "blocked_interference", "awaiting_manual", "paused", "cancelled", "completed", "failed"];
  const allowedCheckpoints: JimengAutomationCheckpoint[] = ["task_created", "page_opened", "model_selected", "references_uploaded", "prompt_filled", "submitted", "conversation_renamed", "result_watch_installed", "result_detected", "result_collected"];
  if (body.referenceLayoutVersion !== undefined && body.referenceLayoutVersion !== JIMENG_UPLOAD_REPAIR_VERSION)
    return fail(c as never, 400, "JIMENG_REFERENCE_LAYOUT_VERSION_INVALID", "参考图读取版本与当前执行器不一致");
  if (body.submissionContextVersion !== undefined && body.submissionContextVersion !== JIMENG_SUBMISSION_REPAIR_VERSION)
    return fail(c as never, 400, "JIMENG_SUBMISSION_CONTEXT_VERSION_INVALID", "提交入口核验版本与当前执行器不一致");
  if (body.state && !allowedStates.includes(body.state)) {
    return fail(c as never, 400, "INVALID_JIMENG_STATE", "即梦网页任务状态无效");
  }
  if (body.automationCheckpoint && !allowedCheckpoints.includes(body.automationCheckpoint)) {
    return fail(c as never, 400, "INVALID_JIMENG_CHECKPOINT", "即梦自动化检查点无效");
  }
  const transitions: Record<JimengBrowserTaskState, JimengBrowserTaskState[]> = {
    awaiting_browser: ["awaiting_browser", "filling", "blocked_setup", "blocked_interference", "awaiting_manual", "failed"],
    filling: ["filling", "auto_confirming", "awaiting_confirmation", "blocked_setup", "blocked_interference", "awaiting_manual", "failed"],
    auto_confirming: ["auto_confirming", "submitted", "blocked_interference", "awaiting_manual", "failed"],
    awaiting_confirmation: ["awaiting_confirmation", "submitted", "blocked_interference", "awaiting_manual", "failed"],
    submitted: ["submitted", "awaiting_collection", "collecting_result", "blocked_interference", "awaiting_manual", "completed", "failed"],
    awaiting_collection: ["awaiting_collection", "collecting_result", "blocked_interference", "awaiting_manual", "completed", "failed"],
    collecting_result: ["collecting_result", "awaiting_collection", "awaiting_manual", "completed", "failed"],
    blocked_setup: ["blocked_setup", "filling", "awaiting_manual", "failed"],
    blocked_interference: ["blocked_setup", "blocked_interference", "filling", "awaiting_manual", "failed"],
    awaiting_manual: ["awaiting_manual", "collecting_result", "completed", "failed"],
    paused: ["paused"],
    cancelled: ["cancelled"],
    completed: ["completed"],
    // 失败的即梦任务允许人工结案：人工把页面里已经出片的原文件回传并设为优选后，
    // 需要把任务正常收尾（而不是永远停在 failed，让任务中心无从处理）。
    failed: ["failed", "awaiting_manual"],
  };
  if (body.state && !transitions[current.state].includes(body.state)) {
    return fail(c as never, 409, "JIMENG_STATE_REGRESSION", `即梦任务不能从 ${current.state} 回退到 ${body.state}`);
  }
  if (body.conversationTitle != null && (!body.conversationTitle.trim() || body.conversationTitle.trim().length > 80)) {
    return fail(c as never, 400, "INVALID_JIMENG_CONVERSATION_TITLE", "即梦对话标题不能为空且不能超过 80 个字符");
  }
  if (body.state === "completed" && !body.resultPath) {
    return fail(c as never, 400, "JIMENG_RESULT_REQUIRED", "完成即梦任务时必须提供下载视频路径");
  }
  if (body.state === "completed" && current.submissionAttempt) {
    return fail(c as never, 409, "JIMENG_RESULT_CALLBACK_REQUIRED", "本任务必须通过原文件回收接口核验结果归属，不能直接把路径写成成功");
  }
  if (body.selectedModel != null && body.selectedModel.trim() !== current.browserModel) {
    return fail(
      c as never,
      409,
      "JIMENG_MODEL_MISMATCH",
      `任务指定模型为“${current.browserModel}”，禁止切换为“${body.selectedModel.trim()}”`,
    );
  }
  const modelAuditValid = (audit: JimengModelAudit | undefined) => {
    if (!audit) return false;
    const expectedKey = jimengVisibleModelKey(current.browserModel);
    const verifiedAt = Date.parse(String(audit.verifiedAt ?? ""));
    return String(audit.requestedModel ?? "").trim() === current.browserModel
      && jimengVisibleModelKey(audit.optionText) === expectedKey
      && jimengVisibleModelKey(audit.selectorText) === expectedKey
      && !/fast/i.test(String(audit.optionText ?? ""))
      && !/fast/i.test(String(audit.selectorText ?? ""))
      && Number.isFinite(verifiedAt)
      && verifiedAt >= Date.parse(current.createdAt)
      && verifiedAt <= Date.now() + 60_000;
  };
  const expectedAspectRatio = String(current.options.aspectRatio ?? "3:4").trim();
  const expectedResolution = String(current.options.resolution ?? "720P").trim().toUpperCase();
  const expectedDurationSeconds = Math.max(1, Number(current.options.durationSeconds ?? 10));
  const visibleRatioKey = (value: unknown) => String(value ?? "").trim().replace(/：/g, ":").replace(/\s+/g, "");
  const visibleResolutionKey = (value: unknown) => String(value ?? "").trim().toUpperCase().replace(/\s+/g, "");
  const visibleDurationSeconds = (value: unknown) => {
    const match = String(value ?? "").match(/(\d+(?:\.\d+)?)\s*(?:秒|s)/i);
    return match ? Number(match[1]) : Number.NaN;
  };
  const generationSettingsAuditValid = (audit: JimengGenerationSettingsAudit | undefined) => {
    if (!audit) return false;
    const verifiedAt = Date.parse(String(audit.verifiedAt ?? ""));
    return String(audit.requestedMode ?? "").trim() === "视频生成"
      && /视频/u.test(String(audit.modeText ?? ""))
      && !/agent/i.test(String(audit.modeText ?? ""))
      && String(audit.requestedAspectRatio ?? "").trim() === expectedAspectRatio
      && visibleRatioKey(audit.aspectRatioText) === visibleRatioKey(expectedAspectRatio)
      && String(audit.requestedResolution ?? "").trim().toUpperCase() === expectedResolution
      && visibleResolutionKey(audit.resolutionText) === visibleResolutionKey(expectedResolution)
      && Number(audit.requestedDurationSeconds) === expectedDurationSeconds
      && visibleDurationSeconds(audit.durationText) === expectedDurationSeconds
      && Number.isFinite(verifiedAt)
      && verifiedAt >= Date.parse(current.createdAt)
      && verifiedAt <= Date.now() + 60_000;
  };
  if ((body.selectedModel != null || body.automationCheckpoint === "model_selected") && !modelAuditValid(body.modelAudit)) {
    return fail(
      c as never,
      409,
      "JIMENG_MODEL_AUDIT_REQUIRED",
      `必须同时回传下拉选项原文和关闭下拉后的按钮原文，且两处都精确显示“${current.browserModel}”；2.0 Fast 不能视为 2.0 mini。`,
    );
  }
  if (body.generationSettingsAudit != null && !generationSettingsAuditValid(body.generationSettingsAudit)) {
    return fail(
      c as never,
      409,
      "JIMENG_VIDEO_SETTINGS_MISMATCH",
      `即梦必须选择视频生成模式、${expectedAspectRatio}、${expectedResolution}、${expectedDurationSeconds} 秒；禁止 Agent 模式。`,
    );
  }
  const uploadedReferenceCount = body.uploadedReferenceCount == null
    ? undefined
    : Number(body.uploadedReferenceCount);
  if (uploadedReferenceCount != null && (!Number.isInteger(uploadedReferenceCount) || uploadedReferenceCount < 0 || uploadedReferenceCount > current.referenceImages.length)) {
    return fail(c as never, 400, "INVALID_JIMENG_REFERENCE_PROGRESS", "已上传参考图数量无效");
  }
  if (body.promptHash != null && body.promptHash !== current.promptSha256) {
    return fail(c as never, 409, "JIMENG_PROMPT_CHANGED", "即梦页面提示词与任务包不一致，已拒绝继续提交");
  }
  const effectiveCheckpoint = body.automationCheckpoint ?? current.automation.checkpoint;
  const effectiveSelectedModel = body.selectedModel?.trim() ?? current.automation.selectedModel;
  const effectiveModelAudit = body.modelAudit ?? current.automation.modelAudit;
  const effectiveGenerationSettingsAudit = body.generationSettingsAudit ?? current.automation.generationSettingsAudit;
  const effectivePromptHash = body.promptHash ?? current.automation.promptHash;
  const effectiveUploadedCount = uploadedReferenceCount ?? current.automation.uploadedReferenceCount;
  const enteringConfirmationOrSubmission = body.state === "auto_confirming"
    || body.state === "awaiting_confirmation"
    || body.state === "submitted";
  if (enteringConfirmationOrSubmission) {
    if (effectiveSelectedModel !== current.browserModel) {
      return fail(c as never, 409, "JIMENG_MODEL_NOT_VERIFIED", `提交前必须确认网页模型为“${current.browserModel}”`);
    }
    if (!modelAuditValid(effectiveModelAudit)) {
      return fail(c as never, 409, "JIMENG_MODEL_VISIBLE_TEXT_NOT_VERIFIED", `网页下拉选项与闭合后的模型按钮都必须精确显示“${current.browserModel}”`);
    }
    if (!generationSettingsAuditValid(effectiveGenerationSettingsAudit)) {
      return fail(
        c as never,
        409,
        "JIMENG_VIDEO_SETTINGS_NOT_VERIFIED",
        `提交前必须从网页重新核对：视频生成模式、${expectedAspectRatio}、${expectedResolution}、${expectedDurationSeconds} 秒；Agent 模式禁止提交。`,
      );
    }
    if (effectivePromptHash !== current.promptSha256) {
      return fail(c as never, 409, "JIMENG_PROMPT_NOT_VERIFIED", "提交前必须核对网页提示词哈希");
    }
    if (effectiveUploadedCount !== current.referenceImages.length) {
      return fail(c as never, 409, "JIMENG_REFERENCES_INCOMPLETE", `提交前必须确认 ${current.referenceImages.length} 张唯一参考图全部上传`);
    }
    if (allowedCheckpoints.indexOf(effectiveCheckpoint) < allowedCheckpoints.indexOf("prompt_filled")) {
      return fail(c as never, 409, "JIMENG_CHECKPOINT_INCOMPLETE", "提交前必须完成模型、附件和提示词检查点");
    }
  }
  if (body.state === "submitted" && !body.submittedAt) {
    return fail(c as never, 400, "JIMENG_SUBMITTED_AT_REQUIRED", "提交即梦生成时必须记录 submittedAt");
  }
  if (body.state === "blocked_interference" && !body.interferenceDetectedAt) {
    body.interferenceDetectedAt = new Date().toISOString();
  }
  if (body.state === "submitted" && current.referenceImages.length > 0) {
    const audit = body.uploadAudit ?? current.uploadAudit;
    const expected = current.referenceImages.length;
    const fingerprints = audit?.fingerprints.filter((value) => typeof value === "string" && value.trim()) ?? [];
    const distinctFingerprints = new Set(fingerprints).size;
    const auditPassed = Boolean(
      audit
      && audit.expectedCount === expected
      && audit.receivedCount === expected
      && audit.uniqueCount === expected
      && audit.duplicateCount === 0
      && fingerprints.length === expected
      && distinctFingerprints === expected,
    );
    if (!auditPassed) {
      return fail(
        c as never,
        409,
        "JIMENG_REFERENCE_AUDIT_FAILED",
        `即梦远端附件未通过去重审计：期望 ${expected} 个且无重复，实际 ${audit?.receivedCount ?? 0} 个、唯一 ${audit?.uniqueCount ?? 0} 个。`,
      );
    }
  }
  const estimatedCredits = body.estimatedCredits == null ? undefined : Number(body.estimatedCredits);
  if (estimatedCredits != null && (!Number.isFinite(estimatedCredits) || estimatedCredits < 0)) {
    return fail(c as never, 400, "INVALID_JIMENG_CREDITS", "即梦预估积分必须是非负数字");
  }
  const remoteProgressPercent = body.remoteProgressPercent == null ? undefined : Number(body.remoteProgressPercent);
  if (remoteProgressPercent != null && (!Number.isFinite(remoteProgressPercent) || remoteProgressPercent < 0 || remoteProgressPercent > 100)) {
    return fail(c as never, 400, "INVALID_JIMENG_REMOTE_PROGRESS", "即梦生成进度必须在 0 到 100 之间");
  }
  const confirmation = estimatedCredits == null
    ? undefined
    : evaluateJimengConfirmation(current, estimatedCredits);
  const requestedConfirmation = body.state === "awaiting_confirmation" || body.state === "auto_confirming";
  const task = updateJimengBrowserTask(c.req.param("id"), {
    state: requestedConfirmation && confirmation ? confirmation.nextState : body.state,
    conversationTitle: body.conversationTitle?.trim(),
    remoteUrl: body.remoteUrl,
    remoteProgressPercent,
    remoteProgressAt: remoteProgressPercent == null
      ? body.remoteProgressAt
      : body.remoteProgressAt ?? new Date().toISOString(),
    resultPath: body.resultPath,
    error: body.error,
    submittedAt: body.submittedAt,
    estimatedCredits,
    confirmationDecision: confirmation?.decision,
    confirmationDecidedAt: confirmation ? new Date().toISOString() : undefined,
    resultWatchInstalledAt: body.resultWatchInstalledAt,
    conversationRenamedAt: body.conversationRenamedAt,
    uploadAudit: body.uploadAudit,
    automationCheckpoint: body.automationCheckpoint,
    uploadedReferenceCount,
    referenceLayoutVersion: body.referenceLayoutVersion,
    submissionContextVersion: body.submissionContextVersion,
    selectedModel: body.selectedModel?.trim(),
    modelAudit: body.modelAudit,
    generationSettingsAudit: body.generationSettingsAudit,
    promptHash: body.promptHash,
    workPageFingerprint: body.workPageFingerprint,
    conversationWitness: body.conversationWitness,
    conversationWorkspace: body.conversationWorkspace,
    conversationLocator: body.conversationLocator,
    interferenceDetectedAt: body.interferenceDetectedAt,
    submissionAttempt: body.submissionAttempt,
    boundRecord: body.boundRecord,
    resultSource: body.resultSource,
  });
  if (!task) return fail(c as never, 404, "JIMENG_TASK_NOT_FOUND", "即梦网页任务不存在");
  if (task.state === "failed") reconcileJimengPlatformFailure(task.id);
  return c.json({ ok: true, task });
});

/** 只预演语义编排，不建立任务、不调用供应商，供分镜页提交前核对参考位。 */
api.get("/shots/:id/reference-packing", (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const rawCapability = c.req.query("capability") ?? "image";
  if (rawCapability !== "image" && rawCapability !== "video") {
    return fail(c as never, 400, "INVALID_CAPABILITY", "参考图编排仅支持 image / video");
  }
  const capability = rawCapability as Capability;
  const episode = getEpisode(shot.episodeId);
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  const needs = capability === "image"
    ? { aspectRatio: drama?.aspectRatio ?? "3:4" }
    : {
        aspectRatio: drama?.aspectRatio ?? "3:4",
        durationSeconds: Math.round(shot.durationMs / 1000),
    faceGridPreprocess: isJimengVideoAdapter(getProfile(c.req.query("profileId") ?? "")?.adapter) ? false : Boolean(drama?.faceGridEnabled),
      };
  const selection = resolveProfile({
    capability,
    profileId: c.req.query("profileId") || undefined,
    needs,
  });
  if (!selection.ok) return fail(c as never, 409, selection.error.code, selection.error.message);
  const referencePlan = planShotReferences(shot.id, capability);
  const readiness = capability === "image" ? inspectKeyframeReadiness(shot, referencePlan.references) : null;
  const requestedModel = c.req.query("model")?.trim();
  const preview = planReferencePacking({
    prompt: "",
    referenceImages: referencePlan.references,
    options: {
      ...(requestedModel ? { model: requestedModel } : {}),
      ...(capability === "image" ? { taskRole: "keyframe-image" } : {}),
      ...(readiness ? { keyframePriorityUids: readiness.priorityUids } : {}),
    },
  }, selection.profile);
  const { plannedSlots: _plannedSlots, ...publicPreview } = preview;
  if (capability === "video" && referencePlan.omittedCharacterReferences.length > 0) {
    publicPreview.warnings = [
      ...publicPreview.warnings,
      `已有优选关键帧，视频阶段仅省略 ${referencePlan.omittedCharacterReferences.length} 项辅助人物参考；主要角色和剧情配角参考仍会传入。`,
    ];
  }
  return c.json({ ok: true, preview: publicPreview, blocked: referencePlan.blocked, readiness });
});

/** 从分镜发起一次生成：文本 / 生图 / 生视频 */
api.post("/shots/:id/generate", async (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const manualContinuation = !currentJobBusinessOwner() ? manualKeyframeContinuationContext(shot.id) : undefined;
  const manualQc = !currentJobBusinessOwner() ? manualKeyframeQcContext(shot.id) : undefined;
  const body = (await c.req.json().catch(() => ({}))) as {
    capability?: Capability;
    profileId?: string;
    prompt?: string;
    negativePrompt?: string;
    options?: Record<string, unknown>;
    allowedDataClasses?: string[];
    forbidTrainingOnInput?: boolean;
    idempotencyKey?: string;
  };
  const capability = body.capability ?? "image";
  if (!CAPABILITIES.includes(capability)) {
    return fail(c as never, 400, "INVALID_CAPABILITY", `能力域只能是 ${CAPABILITIES.join(" / ")}`);
  }
  // Whole-episode Seedance 2.6 regeneration is the special "selected keyframe
  // board is enough" path. Its pipeline marks the shot with videoRegeneration;
  // allow that request through the review/manual-approval gates normally
  // required for a single ordinary generation.
  const episodeVideoRegeneration = capability === "video" ? activeVideoRegenerationForShot(shot.id) : undefined;
  if (capability === "image") {
    const conflict = manualAssetRefConflict(shot.id);
    if (conflict) return fail(c as never, 409, "REF_MANUALLY_REMOVED", conflict);
  }
  if (capability === "video") {
    const readiness = videoPromptReadiness(shot);
    if (!episodeVideoRegeneration && !readiness.ready) return fail(c as never, 409, "VIDEO_PROMPT_REVIEW_REQUIRED", readiness.reason);
  }
  if (capability === "image" || capability === "video") {
    const propFindings = inspectPropContinuity(shot.id,
      capability === "image" ? { imagePrompt: body.prompt } : { videoPrompt: body.prompt });
    if (propFindings.length && !episodeVideoRegeneration) return fail(c as never, 409, "PROP_STORY_CONTINUITY_BLOCKED",
      `${shot.code} 道具剧情连续性待确认：${propFindings.map((finding) => finding.reason).join("；")}可在分镜工作台点击「人工特批：按当前方案继续」直接放行，也可自行修改剧情。`);
  }
  let requestedProfile = body.profileId ? getProfile(body.profileId) : undefined;
  if (capability === "video" && isJimengVideoAdapter(requestedProfile?.adapter)) {
    const browserModel = normalizeJimengBrowserModel(
      body.options?.browserModel ?? requestedProfile?.config.model,
    );
    if (!browserModel) {
      return fail(
        c as never,
        400,
        "JIMENG_MODEL_UNSUPPORTED",
        `即梦视频任务请选择 ${JIMENG_BROWSER_MODELS.join(" 或 ")}`,
      );
    }
    body.options = { ...(body.options ?? {}), browserModel };
  }
  // 参考图顺序由共享计划统一计算：提示词、自动 API、手动上传清单都使用它。
  const referencePlan = planShotReferences(shot.id, capability);
  if (referencePlan.blocked.length > 0) {
    // fail-closed：引用的资产没批准就说明这次生成的输入不完整，
    // 与其生成一张缺了关键角色的图，不如直接告诉用户缺什么。
    const list = referencePlan.blocked.map((b) => `${b.uid}《${b.title}》（${b.reason}）`).join("；");
    return c.json(
      {
        ok: false,
        error: {
          code: "ASSET_REF_NOT_READY",
          message: `本分镜引用的资产尚未就绪：${list}。请先批准对应资产，或解除该引用。`,
        },
        blocked: referencePlan.blocked,
      },
      200,
    );
  }
  const readiness = capability === "image" ? inspectKeyframeReadiness(shot, referencePlan.references) : null;
  if (readiness?.level === "review" && body.options?.enforceKeyframeReadiness === true) {
    return fail(c as never, 409, "KEYFRAME_COMPOSITION_REVIEW_REQUIRED",
      `${shot.code} 生图前发现构图或逐格状态可见性冲突：${readiness.issues.join("；")}。已阻止付费生成；请修改分镜机位与四格规划，必要时拆镜。`);
  }
  const relation = capability === "image" ? sceneRelation(shot.id) : null;
  if (relation?.mode === "review" && relation.source === "manual") {
    return fail(c as never, 409, "SCENE_RELATION_REVIEW_REQUIRED",
      `${relation.previousShotCode ?? "上一镜"} → ${shot.code} 的场景承接关系未能可靠判定。请在分镜工作台人工选择无缝承接、同场景非连续或新场景，再生成关键帧。`);
  }
  if (relation?.mode === "continuous" && !relation.ready) {
    return fail(c as never, 409, "KEYFRAME_CONTINUITY_WAITING", `${relation.previousShotCode ?? "上一镜"} → ${shot.code} 无缝承接：${relation.reason}。请先优选并质检上一镜，或人工调整镜头关系。`);
  }
  if (relation?.mode === "continuous" && relation.previousShotId) {
    const previousCast = new Set(listShotAssetRefs(relation.previousShotId)
      .filter((ref) => ref.item?.kind === "character").map((ref) => ref.item!.entityName));
    const currentSpec = fromJson<Record<string, unknown>>(shot.specJson, {});
    const visibleText = [currentSpec.firstFrame, currentSpec.lastFrame, currentSpec.beats, shot.keyframePanels.map((panel) => panel.description)]
      .map((value) => typeof value === "string" ? value : JSON.stringify(value ?? "")).join(" ");
    const newCast = [...new Set(referencePlan.references.filter((ref) => ref.assetKind === "character")
      .map((ref) => ref.entityName).filter((name): name is string => Boolean(name && !previousCast.has(name))))];
    const unexplained = newCast.filter((name) => {
      return !hasVisibleCharacterMention(name, visibleText);
    });
    if (unexplained.length > 0) return fail(c as never, 409, "KEYFRAME_UNDECLARED_NEW_CAST",
      `${relation.previousShotCode} → ${shot.code} 无缝承接镜头新增了未在画面动作中明确出场的人物参考：${unexplained.join("、")}。请移除多挂引用，或在分镜 First/动作中明确其入场；系统不会把无关人脸混入固定群像。`);
  }
  let allRefs = referencePlan.references;
  if (relation?.mode === "continuous" && relation.previousAssetId) {
    const previousAsset = getAsset(relation.previousAssetId);
    if (!previousAsset) return fail(c as never, 409, "KEYFRAME_CONTINUITY_WAITING", "上一镜优选图不存在");
    try {
      allRefs = [{
        role: "scene-handoff", itemType: "scene-handoff", path: await lastPanelReference(previousAsset),
        title: `${relation.previousShotCode} Last → ${shot.code} First（同一场景状态、人物位置和身份）`,
        logicalId: `scene-handoff:${previousAsset.id}:${previousAsset.sha256}`,
      }, ...referencePlan.references];
    } catch (error) {
      return fail(c as never, 409, "KEYFRAME_HANDOFF_UNAVAILABLE", error instanceof Error ? error.message : String(error));
    }
  }

  // 画面比例取自所属漫剧（一部剧统一一个比例），而不是写死在分镜上
  const shotEpisode = getEpisode(shot.episodeId);
  const shotDrama = shotEpisode ? getDrama(shotEpisode.dramaId) : undefined;
  const dramaAspect = shotDrama?.aspectRatio ?? "3:4";
  const projectAutomationMode = shotDrama?.enginePreferences.automationMode;
  if (capability === "image") {
    body.profileId = workflowProfileForMode({
      mode: resolveAutomationMode(shotDrama?.enginePreferences),
      key: "kernel.engine.keyframe.image",
      capability: "image",
      requestedProfileId: body.profileId,
    });
    requestedProfile = getProfile(body.profileId);
  }

  const preferredKeyframe = referencePlan.keyframe;
  if (capability === "video" && shot.keyframePanels.length !== 4) {
    return c.json(
      {
        ok: false,
        error: {
          code: "KEYFRAME_LAYOUT_REQUIRED",
          message: "本分镜还没有完整的四格关键帧拆解。请先用「AI 写关键帧提示词」生成 2×2 四宫格方案。",
        },
      },
      409,
    );
  }
  if (capability === "video" && !preferredKeyframe) {
    return c.json(
      {
        ok: false,
        error: {
          code: "KEYFRAME_REQUIRED",
          message: "生视频必须先在本分镜的「关键帧图」区域生成并“优选”一张关键帧总图。",
        },
      },
      409,
    );
  }
  if (capability === "video" && preferredKeyframe && !episodeVideoRegeneration) {
    const qc = getKeyframeImageQc(preferredKeyframe.id);
    if (qc && ["stale", "failed", "error"].includes(qc.status) && !keyframeQcAccepted(qc)) {
      return fail(c as never, 409, "KEYFRAME_CONTINUITY_BLOCKED",
        `当前优选关键帧 ${preferredKeyframe.id} 的跨镜质检${qc.status === "stale" ? "已过期" : "未通过"}：${qc.error?.message ?? qc.report?.summary ?? "请重新质检"}。其他候选通过不等于当前优选通过；请在「生视频」的当前参考图入口优选通过候选、重新质检或人工复核后继续。`);
    }
  }
  if (preferredKeyframe && !matchesAspect(preferredKeyframe.width, preferredKeyframe.height, dramaAspect)) {
    return c.json(
      {
        ok: false,
        error: {
          code: "KEYFRAME_ASPECT_MISMATCH",
          message: `优选关键帧是 ${preferredKeyframe.width ?? "?"}×${preferredKeyframe.height ?? "?"}，与剧集比例 ${dramaAspect} 不一致。请重新生成或改选符合比例的总图。`,
        },
      },
      409,
    );
  }

  const resolvedPrompt = stripAvoidBlock(resolveGenerationPrompt(shot, capability, body.prompt));
  const unsanitizedBasePrompt = capability === "image" ? stripLegacyImageReferenceContract(resolvedPrompt) : resolvedPrompt;
  const sanitizedKeyframePrompt = capability === "image"
    ? stripKeyframeSubtitleInstructions(unsanitizedBasePrompt)
    : { prompt: unsanitizedBasePrompt, removed: false };
  const basePrompt = sanitizedKeyframePrompt.prompt;
  const remainingSubtitleIssue = capability === "image" ? keyframeSubtitleInstructionIssue(basePrompt) : undefined;
  if (remainingSubtitleIssue) {
    return c.json({
      ok: false,
      error: {
        code: "KEYFRAME_SUBTITLE_FORBIDDEN",
        message: `关键帧总图绝不允许字幕。提示词仍包含画面文字指令：“${remainingSubtitleIssue}”，请重新生成或修改关键帧提示词。`,
      },
    }, 409);
  }
  // 生图 = 关键帧总图，强制附加四宫格版式要求；视频附参考图说明和视频专属规避项。
  // 手动模式保存的 videoPrompt 自带参考图作业单；自动调用前先移除旧清单，
  // 再按本次实际 referenceImages 顺序重写，避免图号漂移或重复说明。
  const promptWithoutManualManifest = capability === "video"
    ? stripManagedVideoPrompt(basePrompt)
    : basePrompt;
  const videoCharacterCountContract = capability === "video"
    ? compactVideoSafety(referencePlan.characterNames)
    : "";
  const avoidBlock = capability === "image"
    ? composeAvoidBlock("shot", shot.id, "image", { since: currentSafetyAdaptation(shot)?.changedAt }).block
    : "";
  const continuityLocks = capability === "image"
    ? assetContinuityLines(listShotAssetRefs(shot.id)
      .map((ref) => getAssetItem(ref.itemId))
      .filter((item): item is NonNullable<typeof item> => Boolean(item)))
    : [];
  const continuityBlock = continuityLocks.length > 0
    ? `\n【跨镜头资产固定属性（不得随构图或镜头变化）】\n${continuityLocks.map((line) => `- ${line}`).join("\n")}\n只有剧情明确交代变化时才允许改变，并须在画面里表现变化原因。`
    : "";
  const withLegend =
    capability === "image"
      ? withSceneBackgroundPrompt(basePrompt, "keyframe") + buildKeyframeLayoutNote(dramaAspect) +
        buildImageReferenceContract(allRefs) + continuityBlock +
        (readiness?.visualContract ? `\n${readiness.visualContract}` : "") +
        (relation?.mode === "continuous" ? `\n【无缝承接硬约束】第一张参考图是 ${relation.previousShotCode} 已优选关键帧的右下 Last 裁切，不是本镜四格总图。本镜左上 First 必须承接其中可见的空间位置、人物身份/服装/数量、道具尺寸和剧情状态；之后三格按本镜剧情推进。仅参考模式按确认分镜机位作画；若另有首帧像素锁定，以该约束为准，系统会直接复制承接帧。不得跳过本镜后续动作。` : "") +
        (relation?.mode === "review" && relation.source === "inferred" ? `\n【场景承接未证实】${relation.previousShotCode} 与本镜是否同场景尚无可靠证据。本镜按独立镜头设计，不复制上一镜的构图、站位或临时服装状态；同一人物及道具的稳定身份、形制与固定属性仍必须一致。` : "") + avoidBlock + "\n" + safetyPresentationGuard(shot)
      : capability === "video"
        ? withSceneBackgroundPrompt(promptWithoutManualManifest, "video") + videoCharacterCountContract
        : basePrompt;

  // Only an already adapted safety-refused shot gets this lint, not unrelated generation.
  if (capability === "image" && currentSafetyAdaptation(shot)) {
    const issue = directHarmPresentationIssue(withLegend);
    if (issue) return fail(c as never, 409, "IMAGE_SAFETY_PRESENTATION_INVALID", issue);
  }

  const sourceNegativePrompt = body.negativePrompt ?? shot.negativePrompt;
  const negativePrompt = capability === "video"
    ? [
        sourceNegativePrompt?.trim(),
        VIDEO_CHARACTER_DUPLICATION_NEGATIVE,
        buildVideoCharacterIdentityNegative(referencePlan.characterIdentities),
      ].filter(Boolean).join("，")
    : capability === "image"
      ? [
          sourceNegativePrompt?.trim(),
          "字幕，台词文字，对白文字，旁白文字，对话框，文字气泡，说明条，片名，时间码，面板标签",
        ].filter(Boolean).join("，")
      : sourceNegativePrompt;

  // 画面比例是剧级契约，不能被单次请求的 options 覆盖掉。
  // 生视频时长同样以分镜规划为准，避免调用方漏传后落到供应商默认值。
  const requestedOptions = { ...body.options };
  delete requestedOptions.manualKeyframeContinuation;
  delete requestedOptions.manualKeyframeQc;
  const generationOptions = capability === "image"
    ? { ...requestedOptions, taskRole: "keyframe-image", aspectRatio: dramaAspect,
        keyframePriorityUids: readiness?.priorityUids ?? [],
        keyframeSourceSignature: keyframeInputSignature(shot) }
    : capability === "video"
      ? {
          ...requestedOptions,
          aspectRatio: dramaAspect,
          durationSeconds: Math.round(shot.durationMs / 1000),
          // 即梦网页通道使用原图直传；井字预处理仅用于需要规避供应商真人检测的外部视频 API。
          faceGridPreprocess: isJimengVideoAdapter(requestedProfile?.adapter) ? false : Boolean(shotDrama?.faceGridEnabled),
          omittedCharacterReferenceCount: referencePlan.omittedCharacterReferences.length,
          omittedCharacterReferenceUids: referencePlan.omittedCharacterReferences.map((ref) => ref.uid).filter(Boolean),
          jimengConversationTitle: `${shotDrama?.title ?? ""} ${shotEpisode?.code ?? "未知集"}${shot.code}`.trim(),
          jimengConversationIdentity: { version: 1, dramaTitle: shotDrama?.title ?? "", episodeCode: shotEpisode?.code ?? "", shotCode: shot.code },
          ...(requestedProfile?.adapter === "jimeng-browser"
            ? {
                generationMode: "视频生成",
                resolution: "720P",
                // 固化创建任务时的项目大模式；在途任务不会因后来切换模式而中途换接管器。
                jimengAutomationMode: resolveAutomationMode(shotDrama?.enginePreferences),
              }
            : {}),
        }
      : requestedOptions;

  // 生产契约是唯一风格真值：清掉与契约冲突的风格词并重申契约视觉语言。
  const styleSanitized = sanitizeStyleAgainstContract(withLegend, { visualLanguage: shotDrama?.productionContract.visualLanguage });
  const finalPrompt = styleSanitized.prompt;
  const result = createJob({
    capability,
    targetType: "shot",
    targetId: shot.id,
    profileId: body.profileId,
    manualKeyframeContinuation: capability === "image" ? manualContinuation : undefined,
    manualKeyframeQc: capability === "image" ? manualQc : undefined,
    idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
    transfer: {
      allowedDataClasses: body.allowedDataClasses as never,
      forbidTrainingOnInput: body.forbidTrainingOnInput,
    },
    request: {
      prompt: finalPrompt,
      options: { ...generationOptions, ...(styleSanitized.removed.length > 0 ? { styleSanitized: styleSanitized.removed } : {}) },
      negativePrompt,
      referenceImages: allRefs,
    },
  });
  if (!result.ok) return fail(c as never, 409, result.error.code, result.error.message);
  const referencePacking = result.referencePacking && capability === "video" && referencePlan.omittedCharacterReferences.length > 0
    ? {
        ...result.referencePacking,
        warnings: [
          ...result.referencePacking.warnings,
          `已有优选关键帧，视频阶段已省略 ${referencePlan.omittedCharacterReferences.length} 项辅助人物参考，主要/配角参考已保留。`,
        ],
      }
    : result.referencePacking;
  return c.json({ ok: true, job: result.job, referencePacking }, 202);
});

/**
 * 带历史驳回档案精修关键帧总图。
 *
 * 关键帧往往只是局部不合格：这里把历史每一版被驳回的总图按「图N = 版本 + 驳回理由」
 * 组成档案一起传给生图通路，以最新一版为底图做局部修改，避免每次都整张重抽。
 */
api.get("/shots/:id/refine-keyframe", (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const planned = planKeyframeRefine({ shotId: shot.id });
  const reasons = planned.ok ? planned.plan.history.flatMap((entry) => entry.reasons) : [];
  return c.json({
    ok: true,
    candidates: listKeyframeRefineCandidates(shot.id),
    history: planned.ok ? planned.plan.history : [],
    archivedWithoutImage: planned.ok ? planned.plan.archivedWithoutImage : [],
    suggestedPanel: detectPanelFromReasons(reasons) ?? "whole",
    ready: planned.ok,
    error: planned.ok ? null : planned.error,
  });
});

api.post("/shots/:id/refine-keyframe", async (c) => {
  const shot = getShot(c.req.param("id"));
  if (!shot) return fail(c as never, 404, "SHOT_NOT_FOUND", "分镜不存在");
  const manualContinuation = !currentJobBusinessOwner() ? manualKeyframeContinuationContext(shot.id) : undefined;
  const manualQc = !currentJobBusinessOwner() ? manualKeyframeQcContext(shot.id) : undefined;
  const body = (await c.req.json().catch(() => ({}))) as {
    assetId?: string; profileId?: string; historyLimit?: number; panel?: KeyframePanelChoice;
  };
  const result = await createKeyframeRefineJob({
    shotId: shot.id,
    manualKeyframeContinuation: manualContinuation,
    manualKeyframeQc: manualQc,
    assetId: body.assetId,
    profileId: body.profileId,
    historyLimit: body.historyLimit,
    panel: body.panel,
  });
  if (!result.ok) return fail(c as never, result.status, result.error.code, result.error.message);
  return c.json({
    ok: true,
    job: result.job,
    plan: result.plan,
    panel: result.panel,
    panelLabel: result.panel === "whole" ? "整图精修" : panelLabel(result.panel),
    panelRect: result.panelRect ?? null,
    referenceCount: result.referenceCount,
    referencePacking: result.referencePacking,
  }, 202);
});

/** 手动推进一次任务，便于本地调试（正常由后台循环自动推进） */
api.post("/jobs/tick", async (c) => {
  const result = await tick((m, e) => console.log(m, e ?? ""));
  return c.json({ ok: true, result });
});

// ── 成本估算 ──────────────────────────────────────────────────────
// 只汇总本机 jobs 的快照价格；不向供应商查询账单，避免在配置页产生额外外部请求。
api.get("/costs", async (c) => {
  try { return c.json({ ok: true, summary: await readCostSummary() }); }
  catch (error) { return fail(c as never, 503, "STATISTICS_READ_FAILED", error instanceof Error ? error.message : String(error)); }
});
