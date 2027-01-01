import { KEYFRAME_ROUND_REPLANS, keyframeImageLimit, newKeyframeRound, canReplanKeyframe,
  recordKeyframeGeneration, recordKeyframeQc, keyframeRoundFailed, canRetryKeyframeExecution, keyframeImageAttempts, type KeyframeRound } from "./keyframe-round.ts";
import { createHash } from "node:crypto";
import { explicitPacingOverride, resolveEpisodePacing } from "../shared/episode-pacing.ts";
import { internalApiHeaders } from "../internal-api.ts";
import { getDirectorMode } from "../narrative/series-director.ts";
import { directorGate, type DirectorIssue } from "../narrative/director-readiness.ts";

/** 同一输入下自动重规划的上限；达到后停止自动重试，等待人工接受或修改提示词。 */
const KEYFRAME_TEXT_REPLAN_LIMIT = 3;
import { isDeepStrictEqual } from "node:util";
import { reconcileMediaQueueOwners } from "../runtime/media-queue-owner.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { all, db, fromJson, get, newId, nowIso, run, toJson, withReadContext } from "../db.ts";
import { schedulingRead, schedulingYield } from "./scheduling-reads.ts";
import { createRecoveryRecheck, recoveryInputVersion } from "../performance/recovery-recheck.ts";
import { shotSchedulingDependencies, episodeSchedulingDependencies, videoReadDependencies } from "./scheduling-dependencies.ts";
import { measureBackground, measureSyncWork } from "../performance/metrics.ts";
import { getAsset, getDrama, getEpisode, getShot, listShots, preferredKeyframeShotIds, selectAsset, selectedAssets, updateShot, type Shot } from "../domain.ts";
import { jimengPlatformFailure } from "../../tools/jimeng/scripts/platform-failure.mjs";
import { cancelQueuedJob, hasActiveJobExecution, LEGACY_UNPROVEN_CODEX_ASSET_MESSAGE } from "../engine/runner.ts";
import { createJob, getJobExecution, reconcileOriginalCodexImageJob } from "../engine/runner.ts";
import { withJobBusinessOwner } from "../engine/job-business-owner.ts";
import { shotResumeScopeAllows, type ShotResumeFence } from "../engine/shot-resume-scope.ts";
import { getProfile } from "../providers/registry.ts";
import type { WorkerRequest } from "../providers/types.ts";
import { getJimengBrowserTask, normalizeJimengBrowserModel, repairJimengUploadPreparation, repairJimengSubmissionPreparation } from "../providers/adapters/jimeng-browser.ts";
import { DREAMINA_CLI_PROFILE_ID, isJimengVideoAdapter } from "../providers/adapters/dreamina-canvas-cli.ts";
import { JIMENG_UPLOAD_REPAIR_VERSION, JIMENG_SUBMISSION_REPAIR_VERSION, canRepairJimengUploadPreparation, canRepairJimengSubmissionPreparation, isJimengPollingDormant } from "../shared/jimeng-recovery.ts";
import { existingVideoJob as findExistingVideoJob, reconcileVideoResult, supersedeQueuedVideoJobs, videoCandidateIssue, type VideoRecoveryCheckpoint } from "./video-result-recovery.ts";
import {
  approveAssetDesignBrief,
  approveAssetItem,
  assetBriefFeedbackIssue,
  assetPreparationWorkflow,
  composeAssetDesignFeedback,
  getAssetItem,
  listAssetItems,
  listAssetsByItem,
  listRejections,
  setRejectionResolved,
  updateAssetItem,
} from "../assets/asset-items.ts";
import { addShotAssetRef, listShotAssetRefs, sameCharacter } from "../assets/shot-refs.ts";
import { assetReviewContext } from "../assets/brief-writer.ts";
import { ASSET_REVIEW_CONTRACT_VERSION, ASSET_SOURCE_DETAIL_RULE, assetVisualNotes, buildAssetReviewContract } from "../assets/asset-review-contract.ts";
import { hasVisibleCharacterMention } from "../assets/character-mentions.ts";
import {
  autoTrimAssembly,
  assemblyQcInputState,
  createAssemblyFromEpisode,
  getAssembly,
  getAssemblyRender,
  queueAssemblyRender,
  resyncAssembly,
  reincludeSelectedShotInAssembly,
  repairAssemblyOutOfRange,
  runQc,
  saveAssemblySnapshot,
} from "../assembly/assembly.ts";
import { assemblyDirectorInputVersion, runSafeAssemblyDirector } from "../assembly/advisor.ts";
import { assemblyRenderInputCurrent } from "../assembly/render-input-version.ts";
import { getVideoIdentityQc, runVideoIdentityQc } from "../shots/video-identity-qc.ts";
import { getKeyframeImageQc, keyframeQcAccepted, passedKeyframeReplacement, runKeyframeImageQc } from "../shots/keyframe-image-qc.ts";
import { episodeSceneContinuityPlan, sceneRelation } from "../shots/scene-continuity.ts";
import { inspectKeyframeReadiness } from "../shots/keyframe-readiness.ts";
import { inspectPropContinuity, propAssetPreparationIssue, propEvidenceAuditTargets, propContinuityApproval } from "../shots/prop-continuity.ts";
import { planShotReferences } from "../shots/reference-plan.ts";
import { panelsFromKeyframePrompt } from "../shots/keyframe-panels.ts";
import { buildCompositeKeyframePrompt, keyframeSubtitleInstructionIssue, KEYFRAME_PROMPT_OUTPUT_SCHEMA, parseShotPromptOutput, prepareShotPromptRequest } from "../shots/prompt-writer.ts";
import { isSelfHarmExecutionImageRefusal } from "../providers/image-safety-refusal.ts";
import { codexConfigurationError } from "../providers/codex-output-schema.ts";
import { codexTextTimeoutQuiescenceEligible, codexTextQuiescenceProofMatches, probeCodexTextQuiescence,
  verifyCodexTextQuiescenceProof, type CodexTextQuiescenceProof } from "../providers/codex-text-quiescence.ts";
import { hasInFlightKeyframeWork, legacyKeyframeReplanReceipt } from "./legacy-keyframe-replan.ts";
import type { CodexThreadProbe } from "../engine/codex-image-receipt.ts";
import { currentSafetyAdaptation, directHarmPresentationIssue, IMAGE_SAFETY_CATEGORY,
  parseSafetyAdaptation, SAFETY_ADAPTATION_SCHEMA, safetyAdaptationInstructions, safetyAdaptationPatch,
  safetyPresentationGuard } from "../shots/image-safety-adaptation.ts";
import { activeVideoFeedback, videoFeedbackContext, videoPromptReadiness, videoSourceSignature, videoStory } from "../shots/video-prompt-contract.ts";
import { autoReviewAllowsProgress, skippedAutoReview, runAutoReview, type AutoReviewResult } from "../workflow/auto-review.ts";
import { keyframeRepairEvidence, keyframeRequiresStrategyChange, requiresAssetCorrection, structuredRepairContext, type ReviewRepairEvidence } from "../workflow/review-repair.ts";
import { REVIEW_CONTRACT_VERSION, REVIEW_EVIDENCE_REQUIRED } from "../workflow/review-rules.ts";
import { applyEpisodeMounting } from "../assets/asset-mounting.ts";
import { assetCoverageBasis, recordAssetCoverageBasis, manualAssetRefConflict } from "../assets/asset-coverage-basis.ts";
import { isShotAssetRefExcluded, listShotAssetRefExclusions } from "../assets/asset-ref-exclusions.ts";
import { recordMountedStoryEvidence, historicalMountedStoryAudit } from "../assets/mounted-story-evidence.ts";
import { prepareAssetBriefRequest, parseAssetBriefOutput, ASSET_BRIEF_SYSTEM_PROMPT, ASSET_BRIEF_OUTPUT_SCHEMA } from "../assets/brief-writer.ts";
import { mountedIdentityInventoryNeeded, mountedReconciliationContext, mountedReconciliationCurrent, mountedReconciliationRequest,
  mountedReconciliationAuditRequest, parseMountedReconciliation, parseMountedReconciliationAudit,
  applyMountedReconciliation, type MountedReconciliationContext, type MountedReconciliationReport } from "../assets/mounted-asset-reconciliation.ts";
import { propAppearanceContext, propAppearanceCurrent, propAppearanceRequest, propAppearanceAuditRequest,
  parsePropAppearance, parsePropAppearanceAudit, applyPropAppearance,
  type PropAppearanceContext, type PropAppearancePlan } from "../assets/prop-appearance.ts";
import { assetDiscoveryInput, assetDiscoveryRequest, assetDiscoveryReceiptInput, assetDiscoveryCurrentReceiptInput, assetDiscoveryRetryRequest, parseAssetDiscovery, assetDiscoveryPlan, repairAssetDiscoveryEvidence, type AssetDiscoveryInput, type AssetDiscoveryReport } from "../assets/runtime-asset-discovery.ts";
import { assetOutputBaseRequest, assetOutputDiagnostic, assetOutputRepairRequest, MAX_ASSET_OUTPUT_REPAIRS,
  type AssetOutputRepair } from "../assets/asset-discovery-output-repair.ts";
import { applyFormalCorrections, formalCorrectionAuditRequest, parseFormalCorrectionAudit, isFormalCorrection } from "../assets/formal-correction.ts";
import { sceneBindingAuditRequest, parseSceneBindingAudit } from "../assets/scene-asset-binding.ts";
import { mountedEvidenceAuditRequest, mountedEvidenceAuditReceiptMatches, needsMountedEvidenceAudit, parseMountedEvidenceAudit } from "../assets/mounted-evidence-audit.ts";
import { parseStrategyAudit, strategyAuditRequest, strategyAuditSnapshot, legacyStrategyAuditInput, type StrategyAuditInput, type StrategyAuditReport } from "../shots/keyframe-strategy-audit.ts";
import { videoPromptAuditTask } from "../shots/video-prompt-audit.ts";
import { recoverVideoPromptJob, videoPromptWorkflowId } from "./video-prompt-recovery.ts";
import { allowsPreSubmissionVideoRetry, isReviewTechnicalFailure, isTransientTechnicalFailure, planRecoveryIssue, recoveryDue, type RecoveryIssue } from "./recovery-policy.ts";
import { fairShotOrder, shotDependencyWait } from "./shot-scheduler.ts";
import { aggregateRetryLedger } from "./retry-ledger.ts";
import { acceptedBriefAfter, freshAssetCandidateAfter, assetGenerationJobs, assetPreparationInputVersion, assetPreparationOrder,
  hasUnreviewedHumanRejection, repairableAssetImageReview, assetImageAttemptLimit, ASSET_FINAL_ACCEPTANCE_POLICY } from "./asset-preparation-policy.ts";
import { imageAttemptLimitForShot } from "./image-attempt-limit.ts";
import { ownedAssetReviewCandidate } from "./asset-review-acceptance.ts";
import { manualKeyframeRequestSignature, type ManualKeyframeContinuationContext, type ManualKeyframeContinuationReceipt } from "./manual-keyframe-request.ts";
import { recordAutomationEvent } from "./automation-observability.ts";
import { planningCompletion, planningCompletionCurrent, legacyPlanningCompletion,
  type PlanningCompletion, type PlanningStage } from "./planning-completion.ts";
import {checkpointMessageInfo,checkpointMessageFields,independentAssetStatusMessage,type CheckpointMessageInfo} from "./checkpoint-messages.ts";
import type { ManualShotHold } from "./manual-shot-hold.ts";
import { observePipelineExecution, observeRecoverySuccess } from "./execution-metrics.ts";
import { reconcileDeliveredPipelineBatch, reconcileDeliveredShotCheckpoints } from "./delivery-checkpoint-closure.ts";
import { AUTOMATION_MODE_DEFAULTS, isLocalTextAdapter, keyframeReviewProfileIdForMode, modeAllowsAdapter, resolveAutomationMode, type AutomationMode } from "../shared/automation-mode.ts";
import { continuousRepairEnabled } from "../shared/continuous-repair.ts";
import {
  generateAssemblySubtitles,
  alignAssemblySubtitles,
  assemblySubtitleRenderInputVersion,
  getAssemblySubtitleTrack,
  queueAssemblySubtitleRender,
} from "../assembly/subtitles.ts";
import { speechAlignmentStatus, subtitleBurnAlignmentGate } from "../assembly/speech-alignment.ts";
import { ensureCharacterLabels } from "../assembly/character-labels.ts";
import {
  getRecapSegment,
  queueRecapRender,
  recapPlan,
  type RecapKind,
} from "../assembly/recap.ts";
import { assemblyBgmInfo } from "../assembly/feature-bgm.ts";
import { assemblyUpscaleInfo, assemblyFormalDeliveryReady } from "../assembly/upscale.ts";
import {acceptedUpscaleUpload, invalidateUpscaleUpload } from "../assembly/upscale-state.ts";
import { ensureSampleAssemblyDeliveryRoute } from "../assembly/upscale-state.ts";
import { assemblyDeliveryMode } from "../assembly/upscale-state.ts";
import {
  normalizePipelineExecutionMode,
  keyframePolicyWithoutVisualReview,
  shouldStopAtKeyframeGate,
  type PipelineExecutionMode,
  type PipelineRunScope,
} from "../shared/pipeline-mode.ts";

export type EpisodePipelineStatus = "running" | "paused" | "attention" | "completed" | "cancelled" | "waiting-upload";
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
  | "await-upscale"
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
  jimengModel: "Seedance 2.0 mini" | "Seedance 2.5" | "Seedance 2.6 Flash" | "Seedance 2.5 (样片模式)";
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

export type ShotCheckpointResumeOptions = { runId: string; checkpointId: string; checkpointUpdatedAt: string };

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
  planningCompletions?: Partial<Record<PlanningStage, PlanningCompletion>>;
  /** Asset-only branch: the shot's refused identity/quality gate remains suspended, never passed. */
  independentAssetPreparation?: { itemId: string; startedAt: string;
    identityAudit?: { input: AssetDiscoveryInput; report: AssetDiscoveryReport; jobId: string }; suspended: {
    stage: EpisodePipelineStage; activeJobId: string | null; activeAction?: string; activeTargetId?: string;
    assetDiscovery?: PipelineState["assetDiscovery"]; error: { code: string; message: string }; message: string;
  } };
  assetPreparationFailures?: Record<string, { inputVersion: string; failedAt: string; code: string; message: string;
    jobId: string | null; action?: string; discovery?: PipelineState["assetDiscovery"]; recoveryKey?: string;
    firstFailedAt?:string; recoveryAttempts?:number;retryable?:boolean;
    recoveredAt?: string; result?: string }>;
  assetImageReviews?: Record<string, { assetId: string; checkedAt: string; automatic: boolean; review: AutoReviewResult; feedback: string;
    acceptancePolicy?: string; acceptedByPolicy?: boolean }>;
  upscaleWait?: { featureId: string; runId: string; preparedAt: string };
  shotSchedulerVersion?: 1;
  resumedSelectedKeyframe?: { assetId: string };
  /** A server-bound manual image reviews the original exhausted checkpoint, never a new paid round. */
  manualKeyframeContinuation?: ManualKeyframeContinuationReceipt & {
    assetId: string; status: "reviewing" | "passed" | "failed" | "invalidated"; adoptedAt: string; finishedAt?: string;
  };
  /** Only an explicit episode resume may release this episode-owned cancellation. */
  episodeCancellation?: { version: 1; runId: string; cancelledAt: string; previousStatus: "running" | "attention";
    originalActiveJobId?: string | null };
  episodeCancellationResume?: { runId: string; cancelledAt: string; resumedAt: string; source?: "legacy-bulk-cancel" };
  /** Accepted explicit resume of a never-started TEXT prompt, retaining its cancelled receipt. */
  cancelledPromptResumes?: Record<string, { jobId: string; target: "keyframe" | "video"; resumedAt: string }>;
  shotCheckpointResume?: ShotCheckpointResumeOptions & { resumedAt: string; previousError: { code: string; message: string } | null };
  shotResumeFence?: ShotResumeFence;
  keyframeGateSignature?: string;
  /** The signature that actually failed, not a new attempt budget on every scheduler tick. */
  blockedInputSignature?: string;
  blockedJobReceipt?: { jobId: string; signature: string };
  dependencyWait?: { shotId: string; reason: string };
  dependencyReviews?: Record<string, { shotId: string; assetId: string; inputSignature?: string; status: string; checkedAt: string }>;
  dependencyKeyframeRepair?: { status: "repairing" | "resolved"; requesterId: string; sourceImageId: string;
    sourceVideoId: string; sourceVideoJobId: string; reviewSignature: string; startedAt: string; finishedAt?: string;
    resolution?: { kind: "manual-video-selection"; assetId: string; selectedAt: string } };
  videoPromptRepairs?: Record<string, { sourceSignature: string; attempts: number; feedback: string }>;
  videoPromptWorkflows?: Record<string, { id: string; jobId?: string; phase: "writing" | "audit" | "saving" }>;
  /** Read-only legacy cooldown; new failures use recoveryIssues, never this exhausted budget. */
  videoPromptTransportRetry?: { attempts: number; retryAt: string; code: string; message: string };
  activeAction?: string;
  activeTargetId?: string;
  /** 视频已生成但尚未通过人物身份 QC 时的候选产物。 */
  pendingVideoIdentityQcAssetId?: string;
  /** 原视频任务回收的持久化检查点，绝不用于重新提交生成。 */
  videoRecovery?: VideoRecoveryCheckpoint;
  /** Read-only legacy cooldown; new selection failures use recoveryIssues. */
  videoSelectionRetryAt?: string;
  assetPhases?: Record<string, AssetPhase>;
  assetBriefFeedback?: Record<string, string>;
  assetBriefPolicyRecoveries?: Record<string, { version: string; originalJobId: string; recoveredAt: string }>;
  recoveryIssues?: Record<string, RecoveryIssue>;
  /** Existing reviewed media replaced a failed selection; no new paid attempt. */
  keyframeSelectionRecoveries?: Record<string, { previousAssetId: string; assetId: string; recoveredAt: string;
    originalJobId: string | null; previousError: unknown }>;
  activeRecoveryKey?: string;
  propEvidenceAudits?: Record<string, { inputSignature: string; attempts: number; status: string }>;
  renderAttempts?: Partial<Record<"render-master" | "render-subtitles", number>>;
  /** Persist failures per effective input; switching back cannot replenish a spent budget. */
  subtitleRenderRetries?: { inputVersion: string; attemptsByInput: Record<string, number> };
  assemblyRepairVersions?: string[];
  /** Original run checkpoint: one real QC per changed input, never a generated replacement. */
  assemblyQcRecovery?: { inputVersion: string; checkedAt: string; status: "failed" | "rechecking" | "passed";
    checks: number; previousError?: { code: string; message: string } };
  /** 生成前发现已挂载资产失效时，补齐后回到原检查点，不重拆、不重做已有成果。 */
  assetRepair?: { returnStage: "write-keyframe-prompts" | "generate-keyframes" | "write-video-prompts" | "generate-videos"; shotId: string; itemIds: string[]; requestedAt: string };
  assemblyId?: string;
  directorRunKey?: string;
  directorApplied?: number;
  directorSkipped?: number;
  directorWarnings?: Array<{ shotCode: string; action: string; instruction: string; reason: string;
    status: "applied-risk" | "regenerating" | "regenerated" | "failed" | "unresolved" | "resolved" | "manual";
    originalAssetId?: string; newAssetId?: string; failureCode?: string; jobId?: string }>;
  directorRegeneration?: {
    tasks: Array<{ shotId: string; shotCode: string; instructions: string[]; originalAssetId: string; jobId?: string;
      recovery?: VideoRecoveryCheckpoint }>;
    index: number;
    inputVersion?: string;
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
    authoritativeUpscale?: boolean;
  };
  completionTarget?: "keyframes" | "videos" | "subtitled-final";
  manualShotHold?: ManualShotHold;
  retiredShotResumeFence?: { fence: ShotResumeFence; retiredAt: string; reason: string };
  /** DeepSeek 无视觉审核时保留候选，等关键帧闸门人工选择。 */
  keyframeCandidates?: Record<string, string>;
  /** QC 技术故障只重试同一张已落盘候选，不重新付费生图。 */
  keyframeQcRetryAt?: string;
  /** Audit trail for old content quarantines reclassified as original-evidence review. */
  keyframeEvidenceMigrations?: Record<string, { assetId: string; sourceJobId?: string; inputSignature: string; migratedAt: string;
    previousBlock?: NonNullable<PipelineState["keyframeBlocks"]>[string]; previousHardFailure?: PipelineState["keyframeHardFailure"] }>;
  keyframeHardFailure?: { shotId: string; category: string; consecutive: number; remediationSignature?: string; repairEvidence?: ReviewRepairEvidence };
  keyframeRounds?: Record<string, KeyframeRound[]>;
  keyframeRemediationAttempts?: Record<string, { inputSignature: string; attempts: number; lastError?: string }>;
  keyframeSafetyAttempts?: Record<string, { attempts: number; lastError?: string; requiresHuman?: boolean }>;
  keyframeRemediationJob?: { shotId: string; inputSignature: string; jobId: string; kind?: "safety";
    proposalJobId?: string; validationInput?: StrategyAuditInput;
    restoredAttemptNumber?: number;
    configurationResumeAt?: string;
    technicalError?: { code: string; message: string; retryable: true } };
  keyframeReplanRecoveries?: Record<string, { version: 1; jobId: string; inputSignature: string;
    contentAttemptsBefore: number; contentAttemptsAfter: number; resumedAt: string;
    originalError: { code: string; message: string; retryable?: boolean }; originalBlockedIssue?: RecoveryIssue }>;
  keyframeStrategyAudits?: Record<string, { proposalJobId: string; auditJobId: string; report: StrategyAuditReport }>;
  keyframeStrategyContextRecoveries?: Record<string, { oldAuditJobId: string; auditJobId: string; at: string }>;
  assetDiscovery?: { input: AssetDiscoveryInput; invalidJobId?: string; proposal?: AssetDiscoveryReport; proposalJobId?: string;
    mountedAuditJobId?: string;
    reconciliation?: { context: MountedReconciliationContext; proposal?: MountedReconciliationReport; proposalJobId?: string };
    appearance?: { context: PropAppearanceContext; plan?: PropAppearancePlan; proposalJobId?: string };
    outputRepair?: AssetOutputRepair };
  mountedEvidenceScopeUpgrade?: { fromJobId: string; toJobId: string; upgradedAt: string };
  mountedEvidenceHistoryRecovery?: { fromJobId: string; toJobId: string; inputSignature: string;
    historySignature: string; upgradedAt: string; previousError: { code?: string; message?: string }; resolvedAt?: string };
  assetDiscoveryScopeRepair?: { fromJobId: string; fromInputSignature: string; inputSignature: string; upgradedAt: string };
  assetDiscoveryTechnicalHandoffs?: Record<string, { inputSignature: string; previousInputSignature: string; reconnectedAt: string }>;
  assetDiscoveryInventoryRecovery?: { fromJobId: string; latestJobId?: string; inputSignature: string; blockedInputSignature?: string; reconnectedAt: string };
  assetDiscoveryReports?: Record<string, { inputSignature: string; jobId: string; report: AssetDiscoveryReport }>;
  ownedTechnicalTextResumes?: Record<string, { version: 1; runId: string; issueKey: string; inputVersion: string;
    sourceSeal: string; technicalAttempts: number; resumedAt: string; previousRetryJobId?: string;
    dispatchedJobId?: string; refusedAt?: string; timeoutQuiescence?: CodexTextQuiescenceProof }>;
  originalAssetBriefAuditResumes?: Record<string, { sourceSeal: string; resumedAt: string }>;
  /** 付费前冲突或硬门禁失败的逐镜隔离项；不代表该镜通过或阶段完成。 */
  keyframeBlocks?: Record<string, { shotId: string; shotCode: string; category: string; reason: string;
    inputSignature: string; blockedAt: string; candidateAssetId?: string; sourceJobId?: string; repairEvidence?: ReviewRepairEvidence }>;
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
  legacyDependencySkipRecoveries?: Record<string, { original: NonNullable<PipelineState["skippedTasks"]>[string]; runId: string; recoveredAt: string }>;
  partialCompletion?: boolean;
  /** Episode-level video-only regeneration: older video jobs are superseded. */
  videoRegeneration?: {
    startedAt: string;
    model: string;
    shotIds: string[];
    /** A whole-episode video redo must not let a previous manual subtitle
     * timeline skip the mandatory sound-time calibration pass. */
    requireSpeechAlignment?: boolean;
  };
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
  parent_pipeline_id?: string;
  scope_shot_id?: string;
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
  "await-upscale": "等待上传 720P 超分正片",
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
  "await-upscale": 0.99,
  completed: 1,
};

const DEFAULT_CONFIG: EpisodePipelineConfig = {
  automationMode: "codex",
  resplitPolicy: "continue",
  executionMode: "end-to-end",
  runScope: "production",
  textProfileId: "text-codex-local",
  imageProfileId: "image-codex-local",
  videoProfileId: DREAMINA_CLI_PROFILE_ID,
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
  includeRecap: false,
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
      `${mode === "codex" ? "Codex" : mode === "gemini" ? "Gemini" : "DeepSeek"} 模式不能使用文本通路 ${config.textProfileId}；请按当前模式恢复流水线。`,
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
  if (!model) throw new PipelineApiError("JIMENG_MODEL_UNSUPPORTED", "即梦模型只能选择 Seedance 2.0 mini、Seedance 2.5、Seedance 2.6 Flash 或 Seedance 2.5 (样片模式)");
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

function shotRows(parent: PipelineRow): PipelineRow[] {
  return all<PipelineRow>("SELECT * FROM episode_shot_pipelines WHERE parent_pipeline_id=? AND run_id=? ORDER BY updated_at,id", parent.id, parent.run_id);
}

function reloadPipeline(row: PipelineRow): PipelineRow | undefined {
  const latest = get<PipelineRow>(`SELECT * FROM ${row.scope_shot_id ? "episode_shot_pipelines" : "episode_pipelines"} WHERE id=?`, row.id);
  if (!latest || !row.scope_shot_id) return latest;
  const parent = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", row.parent_pipeline_id!);
  if (!parent || parent.run_id !== row.run_id || parent.status !== "running") return undefined;
  if (!shotResumeScopeAllows(pipelineState(parent), row.run_id, row.id)) return undefined;
  return { ...latest, config_json: parent.config_json };
}

function pipelineShots(row: PipelineRow): Shot[] {
  return row.scope_shot_id ? [getShot(row.scope_shot_id)].filter((shot): shot is Shot => Boolean(shot)) : listShots(row.episode_id);
}

function shotCheckpointSignature(shot: Shot): string {
  return schedulingRead(`checkpoint:${shot.id}`, () => {
  const image = selectedAssets(shot.id, "image");
  const video = selectedAssets(shot.id, "video");
  const qc = image ? getKeyframeImageQc(image.id) : null;
  const decisionId = propContinuityApproval(shot.id).decisionId;
  return createHash("sha256").update(toJson({ input: keyframeInputSignature(shot), video: videoSourceSignature(shot, shot.videoPromptModel),
    image: image && [image.id, qc?.status, qc?.manualReview?.valid], selectedVideo: video?.id,
    references: listShotAssetRefs(shot.id).map((ref) => [ref.itemId, ref.ready, ref.resolvedAssetId]),
    // New verified predecessor evidence can repair a real dependency without rewriting this shot.
    props: inspectPropContinuity(shot.id).map((finding) => finding.reason),
    // No decision preserves legacy checkpoint hashes; release alone must not resume blocked work.
    ...(decisionId ? { propDecision: decisionId } : {}),
    mediaJobs: all<{ id: string; status: string; assetId: string | null }>(`SELECT id,status,json_extract(output_json,'$.assetId') AS assetId
      FROM jobs WHERE target_type='shot' AND target_id=? AND capability IN ('image','video') ORDER BY created_at DESC,rowid DESC LIMIT 2`, shot.id),
  })).digest("hex");
  }, () => shotSchedulingDependencies(shot.id));
}

function keyframeGateSignature(episodeId: string): string {
  return createHash("sha256").update(toJson(listShots(episodeId).map((shot) => {
    const image = usableSelectedAsset(shot.id, "image");
    return [shot.id, image?.id, image?.sha256];
  }))).digest("hex");
}

const SHOT_WORK_STAGES = new Set<EpisodePipelineStage>(["prepare-assets", "write-keyframe-prompts", "generate-keyframes",
  "keyframe-review", "write-video-prompts", "generate-videos"]);

function shotFrontier(parent: PipelineRow, shot: Shot, state: PipelineState): EpisodePipelineStage {
  if (state.videoRegeneration && !usableSelectedAsset(shot.id, "video")) {
    // Special case: whole-episode Seedance 2.6 regeneration only requires the
    // selected keyframe board. Skip QC/manual approval and prompt-review gates.
    if (!selectedKeyframeForVideoRegeneration(shot.id)) return "generate-keyframes";
    return "generate-videos";
  }
  if (state.dependencyKeyframeRepair?.status === "repairing" && !usableSelectedAsset(shot.id, "video")) {
    if (!usableSelectedAsset(shot.id, "image")) return "generate-keyframes";
    return videoPromptReadiness(shot).ready ? "generate-videos" : "write-video-prompts";
  }
  // Selected videos are a cheap physical fact, including file removal outside the DB.
  if (usableSelectedAsset(shot.id, "video")) return "create-assembly";
  const config = pipelineConfig(parent);
  return schedulingRead(`frontier:${parent.run_id}:${shot.id}:${parent.config_json}:${state.keyframeCandidates?.[shot.id] ?? ""}:${pipelineState(parent).keyframeGateSignature ?? ""}`, () => {
    const requiresGate = shouldStopAtKeyframeGate(config.executionMode!, config.runScope!);
    if (!usableSelectedAsset(shot.id, "image")) {
      if (requiresGate && usableKeyframeCandidate(state, shot.id)) return "keyframe-review";
      if (!uniqueReferencedItems(parent.episode_id, new Set([shot.id])).every(approvedAssetItemReady)) return "prepare-assets";
      return shot.keyframePrompt.trim() && keyframePanelsReady(shot) ? "generate-keyframes" : "write-keyframe-prompts";
    }
    if (requiresGate && pipelineState(parent).keyframeGateSignature !== schedulingRead(`gate:${parent.episode_id}`, () => keyframeGateSignature(parent.episode_id),
      () => episodeSchedulingDependencies(parent.episode_id))) return "keyframe-review";
    return shot.videoPrompt.trim() && schedulingRead(`video-ready:${shot.id}`, () => videoPromptReadiness(shot),
      () => videoReadDependencies(shot.id)).ready ? "generate-videos" : "write-video-prompts";
  }, () => shotSchedulingDependencies(shot.id, "frontier"));
}

function scopedInitialState(parent: PipelineRow, shot: Shot, inheritActive: boolean): PipelineState {
  const state = pipelineState(parent);
  const next = inheritActive ? { ...state } : clearActiveState(parent, state);
  for (const key of ["keyframeBlocks", "propContinuityBlocks", "keyframeCandidates", "keyframeRounds", "keyframeRemediationAttempts", "keyframeSafetyAttempts",
    "videoPromptRepairs", "videoPromptWorkflows", "keyframeStrategyAudits", "keyframeStrategyContextRecoveries", "assetDiscoveryReports", "keyframeEvidenceMigrations", "keyframeReplanRecoveries"] as const) {
    if (state[key]) (next as Record<string, unknown>)[key] = Object.fromEntries(Object.entries(state[key]!).filter(([id]) => id === shot.id));
  }
  next.keyframeHardFailure = state.keyframeHardFailure?.shotId === shot.id ? state.keyframeHardFailure : undefined;
  next.keyframeRemediationJob = state.keyframeRemediationJob?.shotId === shot.id ? state.keyframeRemediationJob : undefined;
  next.assetRepair = state.assetRepair?.shotId === shot.id ? state.assetRepair : undefined;
  next.assetDiscovery = state.assetDiscovery?.input.shotId === shot.id ? state.assetDiscovery : undefined;
  next.skippedTasks = Object.fromEntries(Object.entries(state.skippedTasks ?? {}).filter(([, value]) => value.targetId === shot.id
    || listShotAssetRefs(shot.id).some((ref) => ref.itemId === value.targetId)
    || (shot.id === listShots(parent.episode_id)[0]?.id && !getShot(value.targetId) && !getAssetItem(value.targetId))));
  if (!Object.keys(next.skippedTasks).length) delete next.skippedTasks;
  if (!inheritActive) { next.recoveryIssues = {}; delete next.activeRecoveryKey; }
  delete next.shotSchedulerVersion;
  delete next.shotResumeFence;
  return next;
}

/** Migration is lazy and idempotent. Existing paid jobs remain attached to their original shot. */
function checkpointJobReceipt(jobId: string | null) {
  const execution = jobId ? getJobExecution(jobId) : undefined;
  if (!execution) return undefined;
  return { execution, jobId: execution.job.id, signature: createHash("sha256").update(toJson([
    execution.job.status, execution.job.finishedAt, execution.job.output, execution.job.error,
  ])).digest("hex") };
}

function legacyCompositeBindingRecheck(pending: PipelineState["assetDiscovery"], request: WorkerRequest, raw: string): boolean {
  if (!pending?.proposal?.bindings?.some(binding => binding.kind === "prop" && /[与及和、]/u.test(binding.mention))
    || !pending.input.scene || pending.reconciliation || pending.appearance
    || request.options?.taskRole !== "scene-asset-binding-audit" || Number(request.options.sceneBindingAuditVersion ?? 1) >= 2) return false;
  try {
    return request.prompt === sceneBindingAuditRequest(pending.input.scene, pending.proposal.bindings, 1).prompt
      && !parseSceneBindingAudit(raw, pending.input.scene, pending.proposal.bindings).approved;
  } catch { return false; }
}

function returnedOwnedTextReceipt(child: PipelineRow, parent: PipelineRow): boolean {
  if (child.status !== "attention" || pipelineLaneById.has(child.id) || !child.scope_shot_id) return false;
  const code = fromJson<{ code?: string }>(child.error_json, {}).code;
  if (!code || /CANCEL/iu.test(code)) return false;
  const receipt = checkpointJobReceipt(child.active_job_id), state = pipelineState(child);
  const job = receipt?.execution.job, owner = receipt?.execution.request.options?.pipelineOwner as
    { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
  if (!receipt || job?.status !== "succeeded" || job.capability !== "text" || job.output?.kind !== "text"
    || job.targetType !== "shot" || job.targetId !== child.scope_shot_id
    || owner?.pipelineId !== parent.id || owner.runId !== parent.run_id || owner.shotNodeId !== child.id) return false;
  const policyRecheck = code === "ASSET_DISCOVERY_DECISION" && !state.manualShotHold && !state.episodeCancellation
    && pipelineConfig(parent).runScope === "production"
    && legacyCompositeBindingRecheck(state.assetDiscovery, receipt.execution.request, job.output.text ?? "");
  const changed = policyRecheck || (state.blockedJobReceipt ? state.blockedJobReceipt.jobId === receipt.jobId
    && state.blockedJobReceipt.signature !== receipt.signature
    : Boolean(job.finishedAt && Date.parse(job.finishedAt) > Date.parse(child.updated_at)));
  if (!changed) return false;
  if (state.assetDiscovery) {
    const input = state.assetDiscovery.input;
    if (assetDiscoveryInput(child.scope_shot_id, input.trigger, input.purpose,
      input.formal?.candidate.id, input.formal?.visualAvailable, input.mountedTargetIds).inputSignature !== input.inputSignature) return false;
  }
  return true;
}

/** A failed inventory also depends on scoped predecessor/history evidence.
 * That evidence can change without the shot's media checkpoint signature changing.
 * Reopen only the owned, settled malformed report; the stage still re-inventories
 * current inputs and independently audits them, retaining all generation budgets. */
function changedOwnedDiscoveryInput(child: PipelineRow, parent: PipelineRow): string | undefined {
  const config = pipelineConfig(parent), state = pipelineState(child), pending = state.assetDiscovery;
  const code = fromJson<{code?:string}>(child.error_json,{}).code;
  if (child.status !== "attention" || !child.scope_shot_id || pipelineLaneById.has(child.id)
    || config.runScope !== "production" || state.manualShotHold || state.episodeCancellation
    || !["ASSET_DISCOVERY_INVALID", "ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED", "ASSET_DISCOVERY_DECISION"].includes(fromJson<{code?:string}>(child.error_json,{}).code??"")
    || !pending || !["inventory", "mounted"].includes(pending.input.purpose??"")
    || pending.reconciliation || pending.appearance || pending.input.formal || state.independentAssetPreparation) return;
  if (pending.proposal && code !== "ASSET_DISCOVERY_DECISION") return;
  const execution = child.active_job_id ? getJobExecution(child.active_job_id) : undefined;
  const owner = execution?.request.options?.pipelineOwner as {pipelineId?:string;runId?:string;shotNodeId?:string}|undefined;
  if (execution?.job.status !== "succeeded" || execution.job.capability !== "text" || execution.job.output?.kind !== "text"
    || execution.job.targetType !== "shot" || execution.job.targetId !== child.scope_shot_id
    || owner?.pipelineId !== parent.id || owner.runId !== parent.run_id || owner.shotNodeId !== child.id
    || !(pending.proposal ? mountedEvidenceAuditReceiptMatches(execution.request,pending.input,pending.proposal)
      : assetDiscoveryReceiptInput(execution.request,pending.input))) return;
  if(get<{n:number}>(`SELECT COUNT(*) n FROM jobs WHERE target_type='shot' AND target_id=? AND capability='text'
    AND status IN ('queued','running') AND json_extract(input_json,'$.options.pipelineOwner.pipelineId')=?
    AND json_extract(input_json,'$.options.pipelineOwner.runId')=? AND json_extract(input_json,'$.options.pipelineOwner.shotNodeId')=?`,
    child.scope_shot_id,parent.id,parent.run_id,child.id)?.n)return;
  const current = assetDiscoveryInput(child.scope_shot_id,pending.input.trigger,pending.input.purpose,
    undefined,false,pending.input.mountedTargetIds);
  // A changed authored story has its own inventory workflow. This recovery is
  // for a still-owned refusal whose contextual evidence changed, not a way to
  // certify old findings or proposals against a different story.
  if (code === "ASSET_DISCOVERY_DECISION" && current.confirmed !== pending.input.confirmed) return;
  return current.inputSignature !== pending.input.inputSignature ? current.inputSignature : undefined;
}

function manualHeldResultReady(child: PipelineRow, shot: Shot): boolean {
  const hold = pipelineState(child).manualShotHold;
  const asset = hold && usableSelectedAsset(shot.id, hold.kind);
  if (!hold || !asset) return false;
  if (hold.kind === "image") {
    const qc = getKeyframeImageQc(asset.id);
    if (qc && !keyframeQcAccepted(qc)) return false;
    if (child.active_job_id && getJobExecution(child.active_job_id)?.job.status === "cancelled") return false;
  }
  return true;
}

/** Reinspect an old variant refusal only when its original owned audit now
 * produces a valid plan using the existing unique mounted choice. No approval,
 * supplier execution, new round or unrelated content decision happens here. */
function resolvedOwnedVariantReceipt(child: PipelineRow, parent: PipelineRow): boolean {
  if (child.status !== "attention" || pipelineLaneById.has(child.id)
    || fromJson<{ code?: string }>(child.error_json, {}).code !== "MOUNTING_VARIANT_AMBIGUOUS") return false;
  const pending = pipelineState(child).assetDiscovery;
  if (!pending?.proposal || pending.proposal.decision !== "mount") return false;
  const execution = child.active_job_id ? getJobExecution(child.active_job_id) : undefined;
  const owner = execution?.request.options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
  if (execution?.job.status !== "succeeded" || execution.job.capability !== "text" || execution.job.output?.kind !== "text"
    || execution.job.targetType !== "shot" || execution.job.targetId !== child.scope_shot_id
    || owner?.pipelineId !== parent.id || owner.runId !== parent.run_id || owner.shotNodeId !== child.id) return false;
  try {
    return assetDiscoveryPlan(pending.input, pending.proposal, pending.proposal.bindings?.length ? execution.job.id : undefined,
      pending.mountedAuditJobId ?? (needsMountedEvidenceAudit(pending.input, pending.proposal) ? execution.job.id : undefined)).ok;
  } catch { return false; }
}

/** A versioned fix for an automatic, unsubmitted upload failure is evidence of
 * recovery, not a human approval. Wake the exact original video checkpoint;
 * retaining its Job prevents the dispatcher from creating another generation. */
function recoveredOriginalVideoPreparation(child: PipelineRow, parent: PipelineRow): boolean {
  if (child.status !== "attention" || child.stage !== "generate-videos" || !child.active_job_id
    || pipelineLaneById.has(child.id) || !["VIDEO_RESULT_UNRESOLVED","JIMENG_PREPARATION_ATTENTION"].includes(fromJson<{code?:string}>(child.error_json,{}).code ?? "")
    || pipelineConfig(parent).executionMode !== "end-to-end" || pipelineConfig(parent).runScope !== "production") return false;
  const execution = getJobExecution(child.active_job_id), state = pipelineState(child);
  const owner = execution?.request.options?.pipelineOwner as {pipelineId?:string;runId?:string;shotNodeId?:string}|undefined;
  const shot = getShot(child.scope_shot_id!);
  if (!shot || execution?.job.status !== "running" || execution.job.adapter !== "jimeng-browser"
    || execution.job.capability !== "video" || execution.job.targetType !== "shot" || execution.job.targetId !== shot.id
    || owner && (owner.pipelineId !== parent.id || owner.runId !== parent.run_id || owner.shotNodeId && owner.shotNodeId !== child.id)
    || !state.blockedInputSignature || state.blockedInputSignature !== shotCheckpointSignature(shot)) return false;
  let task = getJimengBrowserTask(child.active_job_id);
  if (task && canRepairJimengUploadPreparation(task)) {
    if (!repairJimengUploadPreparation(task.id)) return false;
    task = getJimengBrowserTask(task.id);
  } else if (task && canRepairJimengSubmissionPreparation(task)) {
    if (!repairJimengSubmissionPreparation(task.id)) return false;
    task = getJimengBrowserTask(task.id);
  }
  return Boolean(task && task.jobId === child.active_job_id
    && (task.automation.uploadRepair?.version === JIMENG_UPLOAD_REPAIR_VERSION || task.automation.submissionRepair?.version === JIMENG_SUBMISSION_REPAIR_VERSION)
    && !isJimengPollingDormant(task) && !["failed","completed"].includes(task.state)
    && task.confirmationPolicy.mode === "auto-below-limit" && task.confirmationDecision !== "manual_required");
}

/** Recover the original pointer without starting any work. A matching frozen
 * receipt, owner and unchanged shot input are required; an unrelated or newer
 * job must never be adopted. The actual preparation still uses its own gates. */
function restoreBlockedVideoPointer(child: PipelineRow, parent: PipelineRow): PipelineRow {
  if (child.status !== "attention" || child.stage !== "generate-videos" || child.active_job_id
    || !child.scope_shot_id || pipelineLaneById.has(child.id)
    || pipelineConfig(parent).executionMode !== "end-to-end" || pipelineConfig(parent).runScope !== "production"
    || !shotResumeScopeAllows(pipelineState(parent), parent.run_id, child.id)
    || fromJson<{code?:string}>(child.error_json,{}).code !== "JIMENG_PREPARATION_ATTENTION") return child;
  const state = pipelineState(child), saved = state.blockedJobReceipt;
  const shot = getShot(child.scope_shot_id), receipt = saved && checkpointJobReceipt(saved.jobId);
  const job = receipt?.execution.job;
  const owner = receipt?.execution.request.options?.pipelineOwner as {pipelineId?:string;runId?:string;shotNodeId?:string}|undefined;
  const task = saved && getJimengBrowserTask(saved.jobId);
  if (!saved || !shot || state.manualShotHold || state.episodeCancellation || !receipt || receipt.signature !== saved.signature || !state.blockedInputSignature
    || shotCheckpointSignature(shot) !== state.blockedInputSignature
    || job?.status !== "running" || job.adapter !== "jimeng-browser" || job.capability !== "video"
    || job.targetType !== "shot" || job.targetId !== shot.id || existingVideoJob(shot.id) !== job.id
    || owner?.pipelineId !== parent.id || owner.runId !== parent.run_id || owner.shotNodeId !== child.id
    || !task || task.jobId !== job.id || task.state !== "awaiting_manual"
    || task.submissionAttempt || task.submittedAt || task.boundRecord || task.remoteUrl || task.remoteMediaUrl
    || task.resultPath || task.archivedPath || task.resultSource || task.resultDetectedAt || task.resultCollectionStartedAt
    || task.manualResolution) return child;
  updatePipeline(child, { activeJobId: job.id }, parent.status);
  return get<PipelineRow>("SELECT * FROM episode_shot_pipelines WHERE id=?", child.id) ?? child;
}

/** Input changes do not authorize replacing a cancelled or foreign discovery.
 * Both parent handoff and child synchronization must be able to continue the
 * same owned text checkpoint before advertising runnable work. */
function originalDiscoveryCheckpointCanContinue(child: PipelineRow, parent: PipelineRow, shot: Shot): boolean {
  const discovery = pipelineState(child).assetDiscovery;
  const execution = child.active_job_id ? getJobExecution(child.active_job_id) : undefined;
  const owner = execution?.request.options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
  return Boolean(discovery && execution?.job.capability === "text" && execution.job.targetType === "shot"
    && execution.job.targetId === shot.id && execution.job.status !== "cancelled" && discovery.input.shotId === shot.id
    && owner?.pipelineId === parent.id && owner.runId === parent.run_id && owner.shotNodeId === child.id);
}

/** A later explicit shot approval supersedes only its never-dispatched shape
 * audit. It does not resurrect cancelled analysis, waive inventory/QC, release
 * pauses or change the configured keyframe gate. Ready references are required
 * so approval before asset completion remains waiting until completion arrives. */
function humanResolvedCancelledAppearance(child: PipelineRow, parent: PipelineRow) {
  const state = pipelineState(child), pending = state.assetDiscovery, appearance = pending?.appearance;
  const config = pipelineConfig(parent);
  if (child.status !== "attention" || !child.scope_shot_id || !child.active_job_id || pipelineLaneById.has(child.id)
    || !["prepare-assets", "write-keyframe-prompts", "generate-keyframes"].includes(child.stage)
    || config.runScope !== "production" || state.manualShotHold || state.independentAssetPreparation
    || fromJson<{ code?: string }>(child.error_json, {}).code !== "ASSET_DISCOVERY_FAILED"
    || state.activeAction !== "asset-discovery" || state.activeTargetId !== child.scope_shot_id
    || !appearance || pending.proposal || pending.reconciliation || pending.input.formal
    || pending.input.shotId !== child.scope_shot_id || appearance.context.shotId !== child.scope_shot_id
    || appearance.context.episodeId !== parent.episode_id) return;
  const shot = getShot(child.scope_shot_id), approval = propContinuityApproval(child.scope_shot_id);
  if (!shot || shot.episodeId !== parent.episode_id || !approval.approved || !approval.decisionId || !approval.decidedAt) return;
  const execution = getJobExecution(child.active_job_id);
  const raw = get<{ attempt: number; started_at: string | null; remote_task_id: string | null; output_json: string | null }>(
    "SELECT attempt,started_at,remote_task_id,output_json FROM jobs WHERE id=?", child.active_job_id);
  const job = execution?.job, request = execution && assetOutputBaseRequest(execution.request);
  const owner = request?.options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
  if (!job || job.status !== "cancelled" || job.capability !== "text" || job.targetType !== "shot" || job.targetId !== shot.id
    || !job.finishedAt || !raw || raw.attempt !== 0 || raw.started_at || raw.remote_task_id || raw.output_json
    || owner?.pipelineId !== parent.id || owner.runId !== parent.run_id || owner.shotNodeId !== child.id
    || ![config.textProfileId, reviewProfileFor(config, true)].includes(job.profileId)
    || !request || !Number.isFinite(Date.parse(approval.decidedAt)) || !Number.isFinite(Date.parse(child.updated_at))
    || !Number.isFinite(Date.parse(job.finishedAt))
    || Date.parse(approval.decidedAt) <= Math.max(Date.parse(child.updated_at), Date.parse(job.finishedAt))) return;
  try {
    const expected = appearance.plan ? propAppearanceAuditRequest(appearance.context, appearance.plan)
      : propAppearanceRequest(appearance.context);
    if (request.options?.taskRole !== expected.options?.taskRole || request.prompt !== expected.prompt
      || toJson(request.referenceImages) !== toJson(expected.referenceImages)) return;
  } catch { return; }
  const refs = listShotAssetRefs(shot.id);
  if (!refs.length || refs.some(ref => !ref.ready)
    || !uniqueReferencedItems(parent.episode_id, new Set([shot.id])).every(approvedAssetItemReady)
    || get(`SELECT id FROM jobs WHERE target_type='shot' AND target_id=? AND status IN ('queued','running')
      AND (capability IN ('image','video') OR (capability='text'
        AND json_extract(input_json,'$.options.pipelineOwner.pipelineId')=?
        AND json_extract(input_json,'$.options.pipelineOwner.runId')=?
        AND json_extract(input_json,'$.options.pipelineOwner.shotNodeId')=?)) LIMIT 1`, shot.id, parent.id, parent.run_id, child.id)) return;
  return { decisionId: approval.decisionId, decidedAt: approval.decidedAt, originalJobId: job.id,
    inputSignature: pending.input.inputSignature, approvedAssetIds: refs.map(ref => ref.resolvedAssetId).sort() };
}

function exhaustedKeyframeQualityStop(child: PipelineRow, state: PipelineState, shot: Shot): boolean {
  const qualityRound = currentKeyframeRound(state, shot.id);
  const qualityCode = fromJson<{ code?: string }>(child.error_json, {}).code;
  // A changed job receipt/prompt cannot replenish an exhausted image round.
  // Only a usable human selection or a server-bound manual candidate can
  // release this quality stop; the latter has its own fresh handoff below.
  return MANUAL_KEYFRAME_QUALITY_STOPS.has(qualityCode ?? "")
    && (qualityCode === "KEYFRAME_IMAGE_ROUND_EXHAUSTED"
      || Boolean(qualityRound && keyframeImageAttempts(qualityRound) >= keyframeImageLimit(qualityRound)))
    && !usableSelectedAsset(shot.id, "image");
}

function changedBlockedCheckpointCanContinue(child: PipelineRow, parent: PipelineRow, shot: Shot): boolean {
  if (child.status !== "attention" || pipelineLaneById.has(child.id)) return false;
  const state = pipelineState(child);
  if (state.manualShotHold || state.episodeCancellation) return false;
  if (exhaustedKeyframeQualityStop(child, state, shot)) return false;
  if (!state.blockedInputSignature || state.blockedInputSignature === shotCheckpointSignature(shot)) return false;
  if (!state.assetDiscovery) return true;
  const frontier = shotFrontier(parent, shot, state);
  return frontier === "create-assembly" || (child.stage === "keyframe-review" && frontier !== "keyframe-review")
    || originalDiscoveryCheckpointCanContinue(child, parent, shot);
}

function assetBriefPolicyCheckpoint(child: PipelineRow, parent: PipelineRow) {
  const state = pipelineState(child), config = pipelineConfig(parent);
  if (child.status !== "attention" || child.stage !== "prepare-assets" || !child.scope_shot_id || !child.active_job_id
    || state.activeAction !== "asset-brief" || !state.activeTargetId || config.runScope !== "production"
    || config.autoReviewEnabled === false || state.manualShotHold || state.episodeCancellation || state.assetDiscovery
    || pipelineLaneById.has(child.id) || fromJson<{code?:string}>(child.error_json, {}).code !== "ASSET_BRIEF_REVIEW_FAILED"
    || state.assetBriefPolicyRecoveries?.[state.activeTargetId]?.version === ASSET_REVIEW_CONTRACT_VERSION) return;
  const item = getAssetItem(state.activeTargetId), execution = getJobExecution(child.active_job_id);
  const options = execution?.request.options;
  const owner = options?.pipelineOwner as {pipelineId?:string;runId?:string;shotNodeId?:string} | undefined;
  if (!item || item.status === "archived" || approvedAssetItemReady(item)
    || !listShotAssetRefs(child.scope_shot_id).some(ref => ref.itemId === item.id)
    || !execution || execution.job.status !== "succeeded" || execution.job.capability !== "text"
    || execution.job.targetType !== "asset-item" || execution.job.targetId !== item.id || options?.assetBriefTask !== true
    || owner?.pipelineId !== parent.id || owner.runId !== parent.run_id || owner.shotNodeId !== child.id
    || String(options.codexSystemPrompt ?? "").includes(ASSET_SOURCE_DETAIL_RULE)
    || assetBriefFeedbackIssue(item.id, options.assetBriefFeedbackSignature)
    || get(`SELECT id FROM jobs WHERE target_type='asset-item' AND target_id=? AND status IN ('queued','running') LIMIT 1`, item.id)
    || hasUnreviewedHumanRejection(item)) return;
  return { itemId: item.id, originalJobId: execution.job.id };
}

function assetReviewPolicyCheckpoint(child: PipelineRow, parent: PipelineRow) {
  const state = pipelineState(child), config = pipelineConfig(parent);
  if (child.status !== "attention" || child.stage !== "prepare-assets" || !child.scope_shot_id || !state.activeTargetId
    || config.runScope !== "production" || state.manualShotHold || state.episodeCancellation || state.assetDiscovery
    || pipelineLaneById.has(child.id) || !["ASSET_IMAGE_REVIEW_DECISION", "ASSET_IMAGE_REVIEW_FAILED", "ASSET_IMAGE_BUDGET_EXHAUSTED"]
      .includes(fromJson<{code?:string}>(child.error_json, {}).code ?? "")) return;
  const item = getAssetItem(state.activeTargetId);
  if (!item || !listShotAssetRefs(child.scope_shot_id).some(ref => ref.itemId === item.id)) return;
  if (child.active_job_id) {
    const execution = getJobExecution(child.active_job_id), owner = execution?.request.options?.pipelineOwner as {pipelineId?:string;runId?:string} | undefined;
    if (!execution || execution.job.status !== "succeeded" || execution.job.targetId !== item.id
      || owner?.pipelineId !== parent.id || owner.runId !== parent.run_id) return;
  }
  const proof = ownedAssetReviewCandidate(item, parent.id, parent.run_id);
  if (fromJson<{code?:string}>(child.error_json, {}).code === "ASSET_IMAGE_BUDGET_EXHAUSTED" && !proof?.final) return;
  return proof && { itemId: item.id, jobId: proof.jobId, assetId: proof.asset.id, paidAttempts: proof.paidAttempts, limit: proof.limit, final: proof.final };
}

function synchronizeShotPipelines(parent: PipelineRow, onlyShotIds?: Set<string>): PipelineRow[] {
  const shots = listShots(parent.episode_id);
  const old = new Map(shotRows(parent).map((child) => [child.scope_shot_id!, child]));
  const state = pipelineState(parent);
  let legacyActiveClaimed = false;
  for (const shot of shots) {
    if (onlyShotIds && !onlyShotIds.has(shot.id)) continue;
    const current = old.get(shot.id);
    if (!shotResumeScopeAllows(state, parent.run_id, current?.id)) continue;
    if (!current) {
      const inheritActive = !legacyActiveClaimed && (Boolean(parent.active_job_id)
        || (state.activeAction === "keyframe-preflight-review" && state.activeTargetId === shot.id && Boolean(state.keyframeEvidenceMigrations?.[shot.id]))) && (state.activeTargetId === shot.id
        || listShotAssetRefs(shot.id).some((ref) => ref.itemId === state.activeTargetId));
      if (inheritActive) legacyActiveClaimed = true;
      const childState = scopedInitialState(parent, shot, inheritActive);
      const frontier = shotFrontier(parent, shot, childState);
      // Existing generation checkpoints already passed their prompt phase; don't replace
      // their repair strategy with a fresh writer during the one-time migration.
      const stage = inheritActive ? parent.stage
        : parent.stage === "generate-keyframes" && frontier !== "create-assembly" && !usableSelectedAsset(shot.id, "image")
          ? "generate-keyframes"
          : parent.stage === "generate-videos" && existingVideoJob(shot.id) && frontier !== "create-assembly"
            ? "generate-videos" : frontier;
      const status = stage === "create-assembly" ? "completed" : stage === "keyframe-review" ? "paused" : "running";
      const now = nowIso();
      run(`INSERT OR IGNORE INTO episode_shot_pipelines
        (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at,started_at,finished_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,NULL)`, newId("spipe"), parent.id, shot.id, parent.episode_id, parent.run_id,
      status, stage, parent.config_json, toJson(childState), inheritActive ? parent.active_job_id : null, BASE_PROGRESS[stage], `${shot.code} 独立检查点已建立`, now, now, now);
      continue;
    }
    if (pipelineLaneById.has(current.id)) continue;
    // A result/input change is not authorization to revive a cancelled checkpoint.
    if (current.status === "cancelled") continue;
    // Explicit single-shot pauses remain stopped. The separate, configured
    // keyframe-review gate may still be released by its confirmed approval.
    const childState = pipelineState(current);
    if (childState.episodeCancellation || current.status === "attention" && childState.manualShotHold) continue;
    const holdReleased = current.status === "paused" && manualHeldResultReady(current, shot);
    if (current.status === "paused" && current.stage !== "keyframe-review" && !holdReleased) continue;
    const frontier = shotFrontier(parent, shot, childState);
    const signature = current.status === "attention" ? shotCheckpointSignature(shot) : undefined;
    const changedDiscoveryInput = changedOwnedDiscoveryInput(current,parent);
    const changedBlockedInput = current.status === "attention" && !exhaustedKeyframeQualityStop(current, childState, shot)
      && (Boolean(childState.blockedInputSignature)
      && childState.blockedInputSignature !== signature || Boolean(changedDiscoveryInput));
    const actualVideo = frontier === "create-assembly";
    const gateReleased = current.stage === "keyframe-review" && frontier !== "keyframe-review"
      && (!childState.manualShotHold || holdReleased);
    // A selected, accepted keyframe can arrive while this checkpoint is still
    // running (for example after a manual QC). Reconcile it to the configured
    // episode gate instead of dispatching the completed generation forever.
    // Do not detach any original work or implicitly release a human hold.
    const arrivedAtGate = current.status === "running" && current.stage === "generate-keyframes"
      && frontier === "keyframe-review" && !current.active_job_id && !childState.manualShotHold
      && !childState.activeAction && !childState.pendingVideoIdentityQcAssetId && !childState.assetDiscovery
      && !childState.assetRepair && !childState.keyframeRemediationJob && !hasInFlightKeyframeWork(shot.id)
      && Boolean(usableSelectedAsset(shot.id, "image"));
    // A human hold must not detach an in-flight prompt or paid generation.
    // Let its original stage collect/validate the original receipt first.
    if (holdReleased && current.active_job_id && getJobExecution(current.active_job_id)
      && getJobExecution(current.active_job_id)?.job.status !== "cancelled") {
      const next = { ...childState, manualShotHold: undefined };
      updatePipeline(current, { status: "running", state: next, error: null, finishedAt: null,
        message: `${shot.code} 合格优选已保存，自动接回原任务和回执；保留原生成预算` });
      recordAutomationEvent({ episodeId: parent.episode_id, runId: parent.run_id, targetId: shot.id, kind: "recovery",
        detail: { action: "manual-result-handoff", checkpointId: current.id, originalJobId: current.active_job_id,
          previousHold: childState.manualShotHold, result: "resumed", budget: "unchanged" } });
      continue;
    }
    // Completed/failed work is reconsidered only after a real input/output change, not every tick.
    const removedResult = current.status === "completed" && !actualVideo;
    if ((actualVideo && current.status !== "completed") || gateReleased || arrivedAtGate || changedBlockedInput || removedResult || holdReleased) {
      if (changedBlockedInput && childState.assetDiscovery && !actualVideo && !gateReleased && !removedResult) {
        // Shared asset approval may wake a failed text checkpoint. Its original
        // discovery receipt still belongs to the stage; clearing only the job
        // pointer leaves a dangling checkpoint and falsely resolves its outage.
        if (originalDiscoveryCheckpointCanContinue(current, parent, shot)) {
          const nextState = { ...childState, activeRecoveryKey: undefined };
          delete nextState.blockedInputSignature;
          updatePipeline(current, { status: "running", state: nextState, error: null, finishedAt: null,
            message: `${shot.code} 实际依赖已变化，保留原资产文字回执继续核对；不清任务指针或提前记成功` });
          if(changedDiscoveryInput)recordAutomationEvent({episodeId:parent.episode_id,runId:parent.run_id,targetId:shot.id,kind:"recovery",
            detail:{action:"asset-discovery-input-handoff",checkpointId:current.id,originalJobId:current.active_job_id,
              previousInputSignature:childState.assetDiscovery.input.inputSignature,inputSignature:changedDiscoveryInput,
              previousError:fromJson(current.error_json,null),result:"validating",budget:"unchanged"}});
        }
        continue;
      }
      const nextState = clearActiveState(current, childState);
      if (holdReleased) {
        delete nextState.manualShotHold;
        recordAutomationEvent({ episodeId: parent.episode_id, runId: parent.run_id, targetId: shot.id, kind: "recovery",
          detail: { action: "manual-result-handoff", previousHold: childState.manualShotHold,
            result: "resumed", checkpointId: current.id, stage: frontier, budget: "unchanged" } });
      }
      if (actualVideo && nextState.dependencyKeyframeRepair?.status === "repairing") nextState.dependencyKeyframeRepair = {
        ...nextState.dependencyKeyframeRepair, status: "resolved", finishedAt: nowIso(),
      };
      delete nextState.blockedInputSignature; delete nextState.dependencyWait;
      nextState.recoveryIssues = Object.fromEntries(Object.entries(nextState.recoveryIssues ?? {}).map(([key, issue]) => [key,
        actualVideo && issue.status === "needs_decision" ? { ...issue, status: "resolved", resolvedAt: nowIso() } : issue]));
      const status = actualVideo ? "completed" : frontier === "keyframe-review" ? "paused" : "running";
      updatePipeline(current, { status, stage: frontier, state: nextState, activeJobId: null, error: null,
        progress: BASE_PROGRESS[frontier], message: `${shot.code} 按当前实际成果恢复独立检查点`, finishedAt: actualVideo ? nowIso() : null });
    }
  }
  // Replaced/deleted shots are tombstones, never eligible for callbacks or dispatch.
  for (const child of old.values()) if ((!onlyShotIds || onlyShotIds.has(child.scope_shot_id!))
    && !shots.some((shot) => shot.id === child.scope_shot_id) && child.status !== "cancelled") {
    updatePipeline(child, { status: "cancelled", message: "分镜已被替换，旧检查点保留但不再推进", finishedAt: nowIso() });
  }
  return shotRows(parent).filter((child) => shots.some((shot) => shot.id === child.scope_shot_id));
}

/** A later saved human edit authorizes its own blocked checkpoint, including
 * outside an earlier single-shot fence. Never retire the fence or include a
 * sibling merely because shared library progress changed its signature. */
function reconcileSavedShotScope(parent: PipelineRow): PipelineRow {
  const state = pipelineState(parent), fence = state.shotResumeFence;
  if (!fence || fence.runId !== parent.run_id || !Array.isArray(fence.allowedCheckpointIds)
    || !fence.allowedCheckpointIds.every(id => typeof id === "string" && id.length > 0)
    || pipelineConfig(parent).runScope !== "production" || state.episodeCancellation || state.manualShotHold) return parent;
  const allowed = new Set(fence.allowedCheckpointIds);
  for (const child of shotRows(parent)) {
    const childState = pipelineState(child), shot = child.scope_shot_id && getShot(child.scope_shot_id);
    if (allowed.has(child.id) || child.status !== "attention" || !shot || pipelineLaneById.has(child.id)
      || childState.manualShotHold || childState.episodeCancellation || childState.independentAssetPreparation
      || hasInFlightKeyframeWork(shot.id)) continue;
    const active = child.active_job_id ? getJobExecution(child.active_job_id)?.job : undefined;
    if (active && ["queued", "running"].includes(active.status)) continue;
    const approval = propContinuityApproval(shot.id);
    const saved = approval.approved && approval.decidedAt && Date.parse(approval.decidedAt) > Date.parse(child.updated_at)
      || get(`SELECT request_id FROM automation_manual_interventions WHERE run_id=? AND (target_type='shot' AND target_id=?
        OR target_type='asset-item' AND target_id IN (WITH RECURSIVE affected(id) AS (
          SELECT item_id FROM shot_asset_refs WHERE shot_id=? UNION SELECT d.depends_on_id FROM asset_dependencies d JOIN affected a ON d.item_id=a.id
        ) SELECT id FROM affected))
        AND outcome='accepted' AND created_at>? AND action NOT LIKE '%:pause' AND action NOT LIKE '%:cancel'
        AND action NOT LIKE '%:reset' AND action NOT LIKE '%:resume' LIMIT 1`, parent.run_id, shot.id, shot.id, child.updated_at);
    if (!saved || !(humanResolvedCancelledAppearance(child, parent)
      || changedBlockedCheckpointCanContinue(child, parent, shot) || changedOwnedDiscoveryInput(child, parent))) continue;
    allowed.add(child.id);
    recordAutomationEvent({ episodeId: parent.episode_id, runId: parent.run_id, targetId: shot.id, kind: "recovery",
      detail: { action: "saved-human-checkpoint-scope", checkpointId: child.id, result: "validating", budget: "unchanged" } });
  }
  if (allowed.size === fence.allowedCheckpointIds.length) return parent;
  updatePipeline(parent, { state: { ...state, shotResumeFence: { ...fence, allowedCheckpointIds: [...allowed].sort() } } });
  return get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", parent.id)!;
}

function resolvedKeyframeDependency(child: PipelineRow): boolean {
  const state = pipelineState(child);
  return child.status === "attention" && child.stage === "generate-keyframes" && !child.active_job_id
    && !state.manualShotHold && !state.episodeCancellation && !pipelineLaneById.has(child.id)
    && fromJson<{code?:string}>(child.error_json,{}).code === "KEYFRAME_DEPENDENCY_REVIEW_BLOCKED"
    && Boolean(child.scope_shot_id && sceneRelation(child.scope_shot_id)?.ready);
}

/** Recheck an old removal conflict against current visual evidence. A saved
 * manual exclusion remains authoritative; do not wake user-paused runs or
 * replace an in-flight task, a separate issue, or an existing discovery. */
function resolvedRemovedCharacterConflict(child: PipelineRow, parent: PipelineRow): boolean {
  if (pipelineConfig(parent).runScope !== "production" || child.status !== "attention"
    || !["prepare-assets", "write-keyframe-prompts", "generate-keyframes"].includes(child.stage)
    || child.active_job_id || !child.scope_shot_id || pipelineLaneById.has(child.id)
    || fromJson<{code?:string}>(child.error_json, {}).code !== "REF_MANUALLY_REMOVED") return false;
  const state = pipelineState(child), shot = getShot(child.scope_shot_id);
  if (!shot || state.manualShotHold || state.episodeCancellation || state.assetDiscovery || state.assetRepair
    || state.keyframeRemediationJob || hasInFlightKeyframeWork(shot.id)) return false;
  if (!listShotAssetRefExclusions(shot.id).some(exclusion => exclusion.kind === "character")) return false;
  if (manualAssetRefConflict(shot.id)) return false;
  return !Object.values(state.recoveryIssues ?? {}).some(issue => issue.runId === child.run_id
    && issue.status !== "resolved" && issue.code !== "REF_MANUALLY_REMOVED");
}

/** A later QC receipt replaces an old technical failure for the same original
 * image. A failed content review is reprocessed as a failure, never as a pass. */
function returnedOriginalKeyframeQc(child: PipelineRow, parent: PipelineRow): boolean {
  if (pipelineConfig(parent).runScope !== "production" || child.status !== "attention"
    || child.stage !== "generate-keyframes" || !child.scope_shot_id || !child.active_job_id
    || pipelineLaneById.has(child.id) || child.run_id !== parent.run_id) return false;
  const code = fromJson<{code?:string}>(child.error_json, {}).code ?? "";
  if (!/^(?:KEYFRAME_IMAGE_QC_|KEYFRAME_QC_REFERENCE_PREPARATION_FAILED)/u.test(code)) return false;
  const state = pipelineState(child);
  if (state.manualShotHold || state.episodeCancellation || state.assetDiscovery || state.assetRepair || state.keyframeRemediationJob) return false;
  if (Object.values(state.recoveryIssues ?? {}).some(issue => issue.runId === child.run_id
    && issue.status !== "resolved" && issue.code !== code)) return false;
  const execution = getJobExecution(child.active_job_id);
  if (!execution || execution.job.status !== "succeeded" || execution.job.capability !== "image"
    || execution.job.targetType !== "shot" || execution.job.targetId !== child.scope_shot_id) return false;
  const assetId = (execution.job.output as {assetId?:string} | undefined)?.assetId;
  const asset = assetId && getAsset(assetId), selected = selectedAssets(child.scope_shot_id, "image");
  if (!asset || asset.shotId !== child.scope_shot_id || asset.kind !== "image" || asset.jobId !== execution.job.id
    || !existsSync(asset.path) || selected && selected.id !== asset.id) return false;
  const shot = getShot(child.scope_shot_id);
  if (!shot || keyframeGenerationInputStale(execution.request, keyframeInputSignature(shot),
    listShotAssetRefs(shot.id).map(ref => ref.itemId))) return false;
  const qc = getKeyframeImageQc(asset.id);
  return Boolean(qc && ["passed", "warning", "failed"].includes(qc.status)
    && Number.isFinite(Date.parse(qc.updatedAt)) && Date.parse(qc.updatedAt) > Date.parse(child.updated_at));
}

/** A different, currently selected and accepted candidate can supersede an old
 * QC error. Retire only that error; never resume the keyframe-review gate. */
function settleSupersededKeyframeQc(child: PipelineRow, parent: PipelineRow): void {
  if (pipelineConfig(parent).runScope !== "production" || child.run_id !== parent.run_id
    || child.status !== "paused" || child.stage !== "keyframe-review" || child.active_job_id || !child.scope_shot_id
    || pipelineLaneById.has(child.id)) return;
  const state = pipelineState(child), asset = selectedAssets(child.scope_shot_id, "image");
  if (!asset || !existsSync(asset.path)) return;
  const qc = getKeyframeImageQc(asset.id);
  if (!keyframeQcAccepted(qc)) return;
  const reviewedAt = qc!.manualReview?.valid ? qc!.manualReview.createdAt : qc!.updatedAt;
  const reviewedTime = Date.parse(reviewedAt);
  if (!Number.isFinite(reviewedTime)) return;
  let changed = false;
  const recoveryIssues = Object.fromEntries(Object.entries(state.recoveryIssues ?? {}).map(([key, issue]) => {
    if (issue.runId !== child.run_id || issue.status === "resolved"
      || !/^(?:KEYFRAME_IMAGE_QC_|KEYFRAME_QC_REFERENCE_PREPARATION_FAILED)/u.test(issue.code)
      || !Number.isFinite(Date.parse(issue.updatedAt)) || reviewedTime <= Date.parse(issue.updatedAt)) return [key, issue];
    changed = true;
    return [key, { ...issue, status: "resolved" as const, nextCheckAt: undefined, resolvedAt: nowIso(),
      resolutionEvidence: "original-review-received" as const }];
  }));
  if (!changed) return;
  const next = { ...state, recoveryIssues };
  if (next.activeRecoveryKey && recoveryIssues[next.activeRecoveryKey]?.status === "resolved") delete next.activeRecoveryKey;
  updatePipeline(child, { state: next }, parent.status);
  const storedChild = get<PipelineRow>("SELECT * FROM episode_shot_pipelines WHERE id=?", child.id);
  const liveParent = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", parent.id);
  if (!storedChild || !liveParent || storedChild.run_id !== parent.run_id || liveParent.run_id !== parent.run_id
    || !["running", "attention"].includes(liveParent.status)) return;
  const storedIssues = pipelineState(storedChild).recoveryIssues ?? {}, parentState = pipelineState(liveParent);
  let parentChanged = false;
  const parentIssues = Object.fromEntries(Object.entries(parentState.recoveryIssues ?? {}).map(([key, issue]) => {
    const prefix = `${child.scope_shot_id}:`;
    const settled = key.startsWith(prefix) ? storedIssues[key.slice(prefix.length)] : undefined;
    if (!settled || settled.status !== "resolved" || settled.resolutionEvidence !== "original-review-received"
      || issue.status === "resolved" || issue.runId !== settled.runId || issue.code !== settled.code
      || issue.inputVersion !== settled.inputVersion) return [key, issue];
    parentChanged = true;
    return [key, { ...issue, status: "resolved" as const, nextCheckAt: undefined, resolvedAt: settled.resolvedAt,
      resolutionEvidence: "original-review-received" as const }];
  }));
  if (parentChanged) updatePipeline(liveParent, { state: { ...parentState, recoveryIssues: parentIssues } }, liveParent.status);
  recordAutomationEvent({ episodeId: parent.episode_id, runId: parent.run_id, targetId: child.scope_shot_id, kind: "recovery",
    detail: { action: "selected-keyframe-qc-supersedes-error", checkpointId: child.id, assetId: asset.id, result: "resolved", budget: "unchanged" } });
}

/** Attention is an aggregate display, not a user pause. Recompute schedulability
 * from the original run after a real resolution, a returned result, or a newly
 * added independent shot. No child error, retry ledger or payment ceiling resets. */
export function reconcileAutomaticShotContinuations(episodeId?: string, source = "scheduler") {
  for (let parent of all<PipelineRow>(`SELECT * FROM episode_pipelines WHERE status IN ('running','attention')
    AND json_extract(state_json,'$.shotSchedulerVersion')=1${episodeId ? " AND episode_id=?" : ""}`,
    ...(episodeId ? [episodeId] : []))) {
    if (!SHOT_WORK_STAGES.has(parent.stage) || pipelineLaneById.has(parent.id)) continue;
    parent = reconcileSavedShotScope(parent);
    const state = pipelineState(parent), config = pipelineConfig(parent);
    for (const child of shotRows(parent)) settleSupersededKeyframeQc(child, parent);
    const children = shotRows(parent).map(child => restoreBlockedVideoPointer(child, parent));
    if (parent.status === "running" && !children.some(child => child.status === "attention")) continue;
    const shots = listShots(parent.episode_id);
    const automatic = config.executionMode === "end-to-end" && config.runScope === "production";
    const permitted = children.filter(child => shotResumeScopeAllows(state, parent.run_id, child.id)
      && shots.some(shot => shot.id === child.scope_shot_id));
    const manualAssetHandoffs = new Map(permitted.flatMap(child => {
      const proof = humanResolvedCancelledAppearance(child, parent);
      return proof ? [[child.id, proof] as const] : [];
    }));
    const assetPolicyHandoffs = new Map(permitted.flatMap(child => {
      const proof = assetReviewPolicyCheckpoint(child, parent);
      return proof ? [[child.id, proof] as const] : [];
    }));
    const briefPolicyHandoffs = new Map(permitted.flatMap(child => {
      const proof = assetBriefPolicyCheckpoint(child, parent);
      return proof ? [[child.id, proof] as const] : [];
    }));
    const preparations = permitted.filter(child => recoveredOriginalVideoPreparation(child, parent));
    const repaired = permitted.find(child => {
      const shot = getShot(child.scope_shot_id!)!;
      if (child.status === "attention") return Boolean(returnedOriginalKeyframeQc(child, parent) || resolvedRemovedCharacterConflict(child, parent) || resolvedKeyframeDependency(child) || briefPolicyHandoffs.has(child.id) || assetPolicyHandoffs.has(child.id) || manualAssetHandoffs.has(child.id) || preparations.some(preparation => preparation.id === child.id) || returnedOwnedTextReceipt(child, parent) || resolvedOwnedVariantReceipt(child, parent) || changedOwnedDiscoveryInput(child,parent) || usableSelectedAsset(shot.id, "video")
        || changedBlockedCheckpointCanContinue(child, parent, shot));
      if (!automatic) return false;
      if (child.status === "paused") return manualHeldResultReady(child, shot);
      if (child.status === "running") return child.stage !== "generate-keyframes" || Boolean(child.active_job_id)
        || !shotDependencyWait(child.stage, withReadContext(() => sceneRelation(shot.id)), false);
      return false;
    });
    const newShot = automatic ? shots.find(shot => !children.some(child => child.scope_shot_id === shot.id)
      && shotResumeScopeAllows(state, parent.run_id)) : undefined;
    const allVideos = automatic && shots.length > 0 && shots.every(shot => Boolean(usableSelectedAsset(shot.id, "video")))
      && children.every(child => !["paused", "cancelled"].includes(child.status));
    const returned = permitted.filter(child => returnedOriginalKeyframeQc(child, parent) || resolvedRemovedCharacterConflict(child, parent) || resolvedKeyframeDependency(child) || briefPolicyHandoffs.has(child.id) || assetPolicyHandoffs.has(child.id) || manualAssetHandoffs.has(child.id) || preparations.some(preparation => preparation.id === child.id) || returnedOwnedTextReceipt(child, parent) || resolvedOwnedVariantReceipt(child, parent));
    if (parent.status === "running" && !returned.length) continue;
    if (!repaired && !newShot && !allVideos) continue;
    if (parent.status === "attention") updatePipeline(parent, { status: "running", error: null, finishedAt: null,
      message: "检测到已解决的卡点或可独立推进工作，原自动化接管后续；其余卡点、人工暂停和生成预算保留" });
    for (const repaired of returned) {
      if (returnedOriginalKeyframeQc(repaired, parent)) {
        const code = fromJson<{code?:string}>(repaired.error_json, {}).code;
        const next = { ...pipelineState(repaired) }; delete next.blockedInputSignature; delete next.activeRecoveryKey;
        next.recoveryIssues = Object.fromEntries(Object.entries(next.recoveryIssues ?? {}).map(([key, issue]) => [key,
          issue.runId === repaired.run_id && issue.code === code && issue.status !== "resolved"
            ? { ...issue, status: "resolved" as const, nextCheckAt: undefined, resolvedAt: nowIso(), resolutionEvidence: "original-review-received" as const } : issue]));
        updatePipeline(repaired, { status: "running", state: next, error: null, finishedAt: null,
          message: "原候选已有新的质检结果，自动接回并按实际结论处理；没有重复生图" });
        recordAutomationEvent({ episodeId: parent.episode_id, runId: parent.run_id, targetId: repaired.scope_shot_id, kind: "recovery",
          detail: { action: "original-keyframe-qc-received", checkpointId: repaired.id, originalJobId: repaired.active_job_id, result: "validating", budget: "unchanged" } });
        continue;
      }
      if (resolvedRemovedCharacterConflict(repaired, parent)) {
        const next = { ...pipelineState(repaired) };
        delete next.blockedInputSignature; delete next.activeRecoveryKey;
        next.recoveryIssues = Object.fromEntries(Object.entries(next.recoveryIssues ?? {}).map(([key, issue]) => [key,
          issue.runId === repaired.run_id && issue.code === "REF_MANUALLY_REMOVED" && issue.status !== "resolved"
            ? { ...issue, status: "resolved" as const, nextCheckAt: undefined, resolvedAt: nowIso(), resolutionEvidence: "manual-exclusion-rechecked" as const } : issue]));
        updatePipeline(repaired, { status: "running", state: next, error: null, finishedAt: null,
          message: "已复核人工移除的人物仅被提及，自动继续原检查点；原资产、次数和其他卡点保留" });
        recordAutomationEvent({ episodeId: parent.episode_id, runId: parent.run_id, targetId: repaired.scope_shot_id, kind: "recovery",
          detail: { action: "manual-exclusion-rechecked", checkpointId: repaired.id, result: "resumed", budget: "unchanged" } });
        continue;
      }
      if (resolvedKeyframeDependency(repaired)) {
        const next = clearActiveState(repaired, pipelineState(repaired));
        delete next.dependencyWait; delete next.blockedInputSignature;
        updatePipeline(repaired, { status: "running", state: next, error: null, finishedAt: null,
          message: "前镜已有当前有效的质检或人工复核，自动接续本镜 Last 承接；原次数保留" });
        recordAutomationEvent({ episodeId: parent.episode_id, runId: parent.run_id, targetId: repaired.scope_shot_id, kind: "recovery",
          detail: { action: "accepted-keyframe-dependency-handoff", checkpointId: repaired.id, result: "resumed", budget: "unchanged" } });
        continue;
      }
      const next = { ...pipelineState(repaired) }, key = next.activeRecoveryKey ?? `${repaired.stage}:${repaired.scope_shot_id}:blocked`;
      if (next.recoveryIssues?.[key]) {
        next.recoveryIssues = { ...next.recoveryIssues, [key]: { ...next.recoveryIssues[key], status: "retry_at", nextCheckAt: nowIso() } };
        next.activeRecoveryKey = key;
      }
      const variant = fromJson<{ code?: string }>(repaired.error_json, {}).code === "MOUNTING_VARIANT_AMBIGUOUS";
      const preparation = preparations.some(child => child.id === repaired.id);
      const manualAssets = manualAssetHandoffs.get(repaired.id);
      const assetPolicy = assetPolicyHandoffs.get(repaired.id);
      const briefPolicy = briefPolicyHandoffs.get(repaired.id);
      if (briefPolicy) {
        next.assetBriefPolicyRecoveries = { ...next.assetBriefPolicyRecoveries, [briefPolicy.itemId]: {
          version: ASSET_REVIEW_CONTRACT_VERSION, originalJobId: briefPolicy.originalJobId, recoveredAt: nowIso() } };
        next.assetPhases = { ...next.assetPhases, [briefPolicy.itemId]: "brief" };
        next.assetBriefFeedback = { ...next.assetBriefFeedback, [briefPolicy.itemId]: ASSET_SOURCE_DETAIL_RULE };
      }
      updatePipeline(repaired, { status: "running", state: next, error: null, finishedAt: null,
        ...(briefPolicy ? { activeJobId: null } : {}),
        message: briefPolicy ? "资产设定生成与审核规则已统一，按已给剧情补齐可执行视觉设定并重新审核；旧文字回执与生图预算保留"
          : assetPolicy ? "资产限次采纳规则已生效，接回原候选；最多重生三次，末次按规则批准，原次数与审核意见保留"
          : manualAssets ? "人工特批与资产补全已核对，接回原镜头准备阶段；旧取消文字任务保留，不重投，继续原清点和质检"
          : preparation ? "参考图读取兼容修复已生效，接回原视频任务继续准备；原任务编号、工作位、预算与尝试记录保留"
          : variant ? "本镜唯一已挂载造型已核对，自动接回原清点回执验证并补齐其他资产；不替换原选择或增加预算"
          : "原文字任务已有新的成功回执，自动接回原检查点验证；未批准内容或补充生成预算" });
      recordAutomationEvent({ episodeId: parent.episode_id, runId: parent.run_id, targetId: repaired.scope_shot_id, kind: "recovery",
        detail: { action: briefPolicy ? "asset-brief-policy-handoff" : assetPolicy ? "asset-review-policy-handoff" : manualAssets ? "human-asset-completion-handoff" : preparation ? "original-video-preparation-handoff" : variant ? "mounted-variant-receipt-handoff" : "original-text-receipt-handoff", checkpointId: repaired.id, originalJobId: repaired.active_job_id,
          ...(briefPolicy ? { policy: ASSET_REVIEW_CONTRACT_VERSION, itemId: briefPolicy.itemId } : {}),
          ...(assetPolicy ? { policy: ASSET_FINAL_ACCEPTANCE_POLICY, candidate: assetPolicy } : {}),
          ...(manualAssets ? { manualAssetCompletion: manualAssets } : {}),
          previousError: fromJson(repaired.error_json, null), result: "validating", budget: "unchanged" } });
    }
    if (parent.status === "attention") recordAutomationEvent({ episodeId: parent.episode_id, runId: parent.run_id,
      targetId: repaired?.scope_shot_id ?? newShot?.id, kind: "recovery",
      detail: { action: "automatic-handoff", source, checkpointId: repaired?.id,
        reason: repaired ? "checkpoint-evidence-or-runnable-branch" : newShot ? "new-shot" : "all-selected-videos",
        result: "resumed", budget: "unchanged" } });
  }
}

/** Each episode is a fresh, synchronous reconciliation. Yield between episodes so
 * expiring all historical dependency facts together cannot monopolize the socket
 * thread; a pause/cancel received while yielding is read before any handoff. */
export async function reconcileAutomaticShotContinuationsBatch(yieldIfBusy = schedulingYield()): Promise<void> {
  const episodes = all<{ episode_id: string }>(`SELECT episode_id FROM episode_pipelines
    WHERE status IN ('running','attention') AND json_extract(state_json,'$.shotSchedulerVersion')=1
    ORDER BY id`);
  for (const episode of episodes) {
    await yieldIfBusy();
    // Discover each blocked shot's expensive dependency signature separately.
    // This only warms the existing versioned scheduling facts; the synchronous
    // reconciliation below rereads the parent/run and makes every actual decision.
    // Writes during a yield invalidate these facts through their original scopes.
    // A pause/cancel therefore cannot be certified by the preparatory snapshot.
    const parent = rowForEpisode(episode.episode_id);
    if (parent && ["running", "attention"].includes(parent.status) && SHOT_WORK_STAGES.has(parent.stage)
      && !pipelineLaneById.has(parent.id)) {
      const children = shotRows(parent), state = pipelineState(parent);
      if (parent.status === "attention" || children.some(child => child.status === "attention" && child.active_job_id)) {
        for (const snapshot of children) {
          if (snapshot.status !== "attention" || !snapshot.scope_shot_id || !pipelineState(snapshot).blockedInputSignature
            || !shotResumeScopeAllows(state, parent.run_id, snapshot.id)) continue;
          await yieldIfBusy();
          const currentParent = rowForEpisode(episode.episode_id);
          if (!currentParent || currentParent.run_id !== parent.run_id || !["running", "attention"].includes(currentParent.status)) break;
          const child = get<PipelineRow>("SELECT * FROM episode_shot_pipelines WHERE id=?", snapshot.id);
          const shot = child?.scope_shot_id ? getShot(child.scope_shot_id) : undefined;
          if (!child || child.run_id !== parent.run_id || child.status !== "attention" || !shot
            || !pipelineState(child).blockedInputSignature || !shotResumeScopeAllows(pipelineState(currentParent), parent.run_id, child.id)
            || usableSelectedAsset(shot.id, "video")) continue;
          measureSyncWork("pipeline:checkpoint-signature", () => shotCheckpointSignature(shot));
          await yieldIfBusy();
        }
      }
    }
    measureSyncWork("pipeline:episode-continuations", () => reconcileAutomaticShotContinuations(episode.episode_id));
  }
}

/** Successful human writes are a wake-up signal, never an approval or a retry
 * authorization. Capture the original run before the HTTP operation; ignore late
 * responses from replaced runs, rejected requests and deliberate pauses/cancels. */
export function episodePlanningRunId(episodeId: string): string | undefined {
  return get<{ run_id: string }>("SELECT run_id FROM episode_pipelines WHERE episode_id=? AND status IN ('running','attention','paused')", episodeId)?.run_id;
}

/** The apply endpoints call this only after hard validation/atomic application.
 * Capture the run before asynchronous work; a late response cannot certify a new run. */
export function recordEpisodePlanningCompletion(episodeId: string, runId: string | undefined, stage: PlanningStage,
  settings?: PlanningCompletion["settings"]): void {
  if (!runId) return;
  const row = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE episode_id=? AND run_id=? AND stage IN ('resplit','mount-assets')", episodeId, runId);
  const receipt = row && planningCompletion(episodeId, runId, stage, nowIso(), settings);
  if (!row || !receipt) return;
  const state = pipelineState(row);
  updatePipeline(row, { state: { ...state, planningCompletions: { ...state.planningCompletions, [stage]: receipt } } });
}

/** Completion of pre-shot work is a separate handoff from a shot's own recovery.
 * Never overwrite manual shots, replay the failed splitter, or infer approval
 * from mounted placeholders. Downstream readiness and QC run normally. */
export function reconcileAutomaticPlanningContinuations(episodeId?: string, source = "scheduler"): number {
  let resumed = 0;
  for (const row of all<PipelineRow>(`SELECT * FROM episode_pipelines WHERE status IN ('running','attention')
    AND stage IN ('resplit','mount-assets')${episodeId ? " AND episode_id=?" : ""}`, ...(episodeId ? [episodeId] : []))) {
    const config = pipelineConfig(row), state = pipelineState(row);
    const ownTick = source === "original-stage" && pipelineOperationContext.getStore()?.id === row.id
      && pipelineOperationContext.getStore()?.run_id === row.run_id;
    if (config.executionMode !== "end-to-end" || config.runScope !== "production" || pipelineLaneById.has(row.id) && !ownTick
      || state.episodeCancellation || !shotResumeScopeAllows(state, row.run_id)) continue;
    const active = row.active_job_id ? getJobExecution(row.active_job_id) : undefined;
    if (row.active_job_id && (!active || ["queued", "running", "cancelled"].includes(active.job.status))) continue;
    if (get(`SELECT id FROM jobs WHERE target_type='episode' AND target_id=? AND status IN ('queued','running')
      AND json_extract(input_json,'$.options.taskRole') IN ('episode-resplit','asset-mount')`, row.episode_id)) continue;
    const recorded = state.planningCompletions?.resplit;
    const split = planningCompletionCurrent(row.episode_id, row.run_id, recorded) ? recorded
      : row.stage === "resplit" ? legacyPlanningCompletion(row.episode_id, row.run_id, row.started_at ?? row.created_at) : undefined;
    if (row.stage === "resplit" && !split) continue;
    const shots = listShots(row.episode_id);
    const mountReceipt = state.planningCompletions?.["mount-assets"];
    const mounted = (!mountReceipt || planningCompletionCurrent(row.episode_id, row.run_id, mountReceipt))
      && shots.length > 0 && shots.every(shot => assetCoverageBasis(shot.id) === "current"
      && Boolean(get(`SELECT shot_id FROM shot_asset_coverage WHERE shot_id=? AND source='mounting-plan' AND checked_at>=?`,
        shot.id, [split?.acceptedAt ?? row.started_at ?? row.created_at, getEpisode(row.episode_id)!.updatedAt].sort().at(-1)!)));
    if (row.stage === "mount-assets" && !mounted) continue;
    const stage = mounted ? "prepare-assets" : "mount-assets";
    const next = clearActiveState(row, state);
    next.planningCompletions = { ...next.planningCompletions, ...(split ? { resplit: split } : {}),
      ...(mounted ? { "mount-assets": planningCompletion(row.episode_id, row.run_id, "mount-assets", nowIso()) } : {}) };
    if (split?.settings) run("UPDATE episode_pipelines SET config_json=? WHERE id=? AND run_id=? AND status=?",
      toJson({ ...config, ...split.settings }), row.id, row.run_id, row.status);
    updatePipeline(row, { status: "running", stage, state: next, activeJobId: null, error: null, finishedAt: null,
      progress: BASE_PROGRESS[stage],
      message: mounted ? `已核对 ${shots.length} 镜正式拆镜及完整资产挂载，原自动化接续补齐和审核资产；不重复拆镜或挂载`
        : `已核对 ${shots.length} 镜正式拆镜，原自动化接续资产挂载；不重写手动成果` });
    recordAutomationEvent({ episodeId: row.episode_id, runId: row.run_id, kind: "recovery", detail: {
      action: "planning-completion-handoff", source, previousStage: row.stage, stage, originalJobId: row.active_job_id,
      previousError: fromJson(row.error_json, null), split, shots: shots.length, mountingComplete: mounted,
      result: "resumed", budget: "unchanged" } });
    const fresh = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", row.id)!;
    if (mounted) synchronizeShotPipelines(fresh);
    resumed++;
  }
  return resumed;
}

export function handBackManualIntervention(requestId: string | undefined) {
  if (!requestId) return;
  const receipts = all<{ run_id: string; action: string; target_type: string; target_id: string }>(
    "SELECT run_id,action,target_type,target_id FROM automation_manual_interventions WHERE request_id=? AND outcome='accepted'", requestId);
  for (const receipt of receipts) {
    if (/:(pause|cancel|reset|resume)$/u.test(receipt.action)) continue;
    const parent = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE run_id=? AND status IN ('running','attention')", receipt.run_id);
    if (parent) {
      reconcileAutomaticPlanningContinuations(parent.episode_id, `human:${requestId}`);
      reconcileAutomaticShotContinuations(parent.episode_id, `human:${requestId}`);
      const current = rowForEpisode(parent.episode_id);
      if (current?.run_id === receipt.run_id && current.status === "running" && receipt.target_type === "shot"
        && SHOT_WORK_STAGES.has(current.stage) && pipelineState(current).shotSchedulerVersion === 1)
        synchronizeShotPipelines(current, new Set([receipt.target_id]));
    }
  }
}

function aggregateShotPipelines(parentId: string): PipelineRow | undefined {
  const parent = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", parentId);
  if (!parent || parent.status !== "running" || !SHOT_WORK_STAGES.has(parent.stage)
    || Boolean(pipelineState(parent).directorRegeneration)) return parent;
  const shots = listShots(parent.episode_id);
  const children = shotRows(parent).filter((child) => shots.some((shot) => shot.id === child.scope_shot_id));
  if (!children.length) return parent;
  let state: PipelineState = { ...pipelineState(parent), shotSchedulerVersion: 1 };
  state.retryAttempts = aggregateRetryLedger(state.retryAttempts, children.map(child => ({
    shotId: child.scope_shot_id!, attempts: pipelineState(child).retryAttempts,
  })));
  for (const key of ["keyframeBlocks", "propContinuityBlocks", "keyframeCandidates", "keyframeRounds", "keyframeRemediationAttempts", "keyframeSafetyAttempts", "skippedTasks", "keyframeStrategyAudits", "keyframeStrategyContextRecoveries", "assetDiscoveryReports", "keyframeEvidenceMigrations", "keyframeReplanRecoveries"] as const) {
    const merged = Object.assign({}, ...children.map((child) => pipelineState(child)[key] ?? {}));
    if (Object.keys(merged).length) (state as Record<string, unknown>)[key] = merged;
    else delete state[key];
  }
  state.recoveryIssues = Object.assign({}, ...children.map((child) => Object.fromEntries(Object.entries(pipelineState(child).recoveryIssues ?? {})
    .map(([key, issue]) => [`${child.scope_shot_id}:${key}`, issue]))));
  delete state.activeRecoveryKey;
  state.partialCompletion = children.some((child) => Boolean(pipelineState(child).partialCompletion))
    || Boolean(Object.keys(state.skippedTasks ?? {}).length || Object.keys(state.keyframeBlocks ?? {}).length || Object.keys(state.propContinuityBlocks ?? {}).length);
  const incomplete = children.filter((child) => pipelineState(child).manualShotHold
    || !usableSelectedAsset(child.scope_shot_id!, "video"));
  if (!incomplete.length && shots.length === children.length) {
    advance(parent, "create-assembly", `全部 ${children.length} 镜实际优选视频齐备；进入总装`, state);
    return rowForEpisode(parent.episode_id);
  }
  const gateWaiting = incomplete.filter((child) => child.stage === "keyframe-review" && child.status === "paused");
  const stoppedRecovery = (child: PipelineRow) => {
    const childState = pipelineState(child);
    const issue = childState.activeRecoveryKey ? childState.recoveryIssues?.[childState.activeRecoveryKey] : undefined;
    return child.status === "running" && issue?.runId === parent.run_id && issue.status === "needs_decision" ? issue : undefined;
  };
  const blocked = incomplete.filter((child) => child.status === "attention" || stoppedRecovery(child));
  const active = incomplete.filter((child) => child.status === "running" && !stoppedRecovery(child)
    && shotResumeScopeAllows(state, parent.run_id, child.id));
  const held = incomplete.filter((child) => child.status === "paused" && pipelineState(child).manualShotHold);
  const cancelled = incomplete.filter((child) => child.status === "cancelled");
  const gated = shouldStopAtKeyframeGate(pipelineConfig(parent).executionMode!, pipelineConfig(parent).runScope!);
  if (gated && gateWaiting.length === incomplete.length) {
    updatePipeline(parent, { status: "paused", stage: "keyframe-review", state: { ...state, completionTarget: "keyframes" },
      activeJobId: null, progress: BASE_PROGRESS["keyframe-review"], error: null, finishedAt: nowIso(),
      message: `阶段一完成：${shots.length} 镜关键帧成果已备齐；请人工确认全部优选后继续，尚未开始新的生视频。` });
  } else {
    const independent = active.filter((child) => child.stage !== "generate-keyframes" || Boolean(child.active_job_id)
      || !shotDependencyWait(child.stage, withReadContext(() => sceneRelation(child.scope_shot_id!)), false)
      || Boolean(completedKeyframeDependency(child)));
    const dependencyWaiting = active.length - independent.length;
    const allBlocked = (blocked.length > 0 || cancelled.length > 0 || held.length > 0) && !independent.length;
    const stage = incomplete.map((child) => child.stage).sort((a, b) => BASE_PROGRESS[a] - BASE_PROGRESS[b])[0];
    const stopped = blocked[0] && stoppedRecovery(blocked[0]);
    const firstError = blocked[0] ? fromJson<{ code: string; message: string } | null>(blocked[0].error_json, null)
      ?? (stopped ? { code: stopped.code, message: stopped.message } : null) : null;
    const progress = children.reduce((sum, child) => sum + (child.status === "completed" ? BASE_PROGRESS["create-assembly"] : child.progress), 0) / children.length;
    updatePipeline(parent, { status: allBlocked ? "attention" : "running", stage, state, activeJobId: null, progress,
      error: allBlocked ? firstError ?? (cancelled.length ? { code: "PIPELINE_CANCELLED_CHECKPOINTS", message: `${cancelled.length} 个有效分镜仍已取消；需明确恢复本集取消检查点，尚未派发生成任务` }
        : { code: "SHOT_DEPENDENCIES_BLOCKED", message: "剩余镜头等待已隔离依赖；未跳过、未放行总装" }) : null,
      message: `${gated ? `${children.filter(child => usableSelectedAsset(child.scope_shot_id!, "image")).length}/${children.length} 镜关键帧已优选` : `${children.length - incomplete.length}/${children.length} 镜视频完成`}；${independent.length} 镜独立推进，${dependencyWaiting} 镜等待前镜，${blocked.length} 镜待修复，${gateWaiting.length} 镜等待整集关键帧确认${held.length ? `，${held.length} 镜等待重新优选（保存后自动接续）` : ""}${cancelled.length ? `，${cancelled.length} 镜已取消` : ""}。${allBlocked ? "当前无可独立推进工作；解决对应卡点后自动复核并接续，其余阻断保持。" : "按各镜原检查点推进，依赖等待和审核进展见逐镜任务。"}${incomplete.length === 1 ? ` ${incomplete[0].message}` : ""}` });
  }
  return rowForEpisode(parent.episode_id);
}

/** 导演返工会反复进入写提示词阶段；同一段导演指令只保留一份，避免循环时
 * 把几十万字重复反馈发送给独立写作任务。保留首次出现顺序，清理既有坏状态。 */
function dedupeVideoPromptRepairFeedback(feedback: string): string {
  const seen = new Set<string>();
  return String(feedback || "").split(/\n{2,}/u).map(block => block.trim()).filter(block => {
    if (!block || seen.has(block)) return false;
    seen.add(block);
    return true;
  }).join("\n\n");
}

function updatePipeline(row: PipelineRow, patch: {
  status?: EpisodePipelineStatus;
  stage?: EpisodePipelineStage;
  state?: PipelineState;
  activeJobId?: string | null;
  progress?: number;
  message?: string;
  error?: { code: string; message: string;retryable?:boolean } | null;
  finishedAt?: string | null;
}, ownerStatus: EpisodePipelineStatus = "running"): void {
  let state = patch.state ?? pipelineState(row);
  if (patch.status === "attention" && state.independentAssetPreparation) {
    const branch=state.independentAssetPreparation, item=getAssetItem(branch.itemId);
    const priorFailure=state.assetPreparationFailures?.[branch.itemId];
    const inputVersion=item?assetPreparationInputVersion(item):"deleted";
    const sameFailure=priorFailure?.inputVersion===inputVersion&&!priorFailure.recoveredAt;
    const failure={inputVersion:item?assetPreparationInputVersion(item):"deleted",failedAt:nowIso(),
      firstFailedAt:sameFailure?priorFailure.firstFailedAt??priorFailure.failedAt:nowIso(),
      recoveryAttempts:(sameFailure?priorFailure.recoveryAttempts??0:0)+1,
      retryable:patch.error?.retryable,
      code:patch.error?.code??"ASSET_PREPARATION_BLOCKED",message:patch.error?.message??patch.message??row.message,
      jobId:patch.activeJobId===undefined?row.active_job_id:patch.activeJobId,action:state.activeAction,discovery:state.assetDiscovery,
      recoveryKey:state.activeRecoveryKey};
    const issue=failure.recoveryKey?state.recoveryIssues?.[failure.recoveryKey]:undefined;
    if(issue&&(failure.retryable===false||failure.recoveryAttempts>=3||issue.code!==failure.code&&!isTransientTechnicalFailure(failure.code))){
      state={...state,recoveryIssues:{...state.recoveryIssues,[issue.key]:{...issue,code:failure.code,message:failure.message,
        status:"needs_decision",nextCheckAt:undefined,updatedAt:nowIso(),
        ...(failure.retryable===false||issue.code!==failure.code?{category:"decision",action:"request-decision"}: {})}}};
    }
    state={...state,independentAssetPreparation:undefined,
      assetPreparationFailures:{...state.assetPreparationFailures,[branch.itemId]:failure},
      activeAction:branch.suspended.activeAction,activeTargetId:branch.suspended.activeTargetId,
      assetDiscovery:branch.suspended.assetDiscovery,activeRecoveryKey:undefined};
    patch={...patch,stage:branch.suspended.stage,activeJobId:branch.suspended.activeJobId,error:branch.suspended.error,
      message:independentAssetStatusMessage(branch.suspended.error.message,item?.title??branch.itemId,
        failure.recoveryAttempts>=3?`恢复尝试已达三次，请处理原任务或提供新候选。${failure.message}`:failure.message)};
    recordAutomationEvent({episodeId:row.episode_id,runId:row.run_id,targetId:branch.itemId,kind:"recovery",
      detail:{...failure,sourceAction:failure.action,action:"asset-branch-blocked"}});
  } else if (patch.status === "attention" && (patch.stage??row.stage)==="prepare-assets" && state.activeTargetId
    && getAssetItem(state.activeTargetId) && !state.assetDiscovery) {
    const item=getAssetItem(state.activeTargetId)!;
    state={...state,assetPreparationFailures:{...state.assetPreparationFailures,[item.id]:{
      inputVersion:assetPreparationInputVersion(item),failedAt:nowIso(),code:patch.error?.code??"ASSET_PREPARATION_BLOCKED",
      message:patch.error?.message??patch.message??row.message,
      jobId:patch.activeJobId===undefined?row.active_job_id:patch.activeJobId,action:state.activeAction,
      recoveryKey:state.activeRecoveryKey,
    }}};
  }
  if (row.scope_shot_id && patch.status === "attention") {
    const shot = getShot(row.scope_shot_id);
    state = { ...state, blockedInputSignature: shot ? shotCheckpointSignature(shot) : "deleted" };
    const receipt = checkpointJobReceipt(patch.activeJobId === undefined ? row.active_job_id : patch.activeJobId);
    if (receipt) state = { ...state, blockedJobReceipt: { jobId: receipt.jobId, signature: receipt.signature } };
    if (patch.error) {
      const key = `${patch.stage ?? row.stage}:${row.scope_shot_id}:blocked`;
      const issue = planRecoveryIssue({ key, runId: row.run_id, inputVersion: state.blockedInputSignature!,
        code: patch.error.code, message: patch.error.message }, state.recoveryIssues?.[key]);
      issue.status = "needs_decision";
      issue.nextCheckAt = undefined;
      issue.attempts.content = row.stage === "write-video-prompts" ? state.videoPromptRepairs?.[row.scope_shot_id]?.attempts ?? 0
        : row.stage === "generate-keyframes" ? state.keyframeRemediationAttempts?.[row.scope_shot_id]?.attempts ?? 0 : 0;
      const recovered=state.assetDiscoveryInventoryRecovery,prior=state.recoveryIssues?.[key];
      if(recovered?.inputSignature===state.assetDiscovery?.input.inputSignature
        && recovered?.blockedInputSignature && prior?.inputVersion===recovered.blockedInputSignature && prior.runId===row.run_id)
        issue.attempts={technical:Math.max(issue.attempts.technical,prior.attempts.technical),
          content:Math.max(issue.attempts.content,prior.attempts.content),paid:Math.max(issue.attempts.paid,prior.attempts.paid)};
      state = { ...state, recoveryIssues: { ...state.recoveryIssues, [key]: issue } };
    }
  }
  const table = row.scope_shot_id ? "episode_shot_pipelines" : "episode_pipelines";
  if ((patch.status ?? row.status) === row.status && (patch.stage ?? row.stage) === row.stage
    && toJson(state) === row.state_json
    && (patch.activeJobId === undefined ? row.active_job_id : patch.activeJobId) === row.active_job_id
    && (patch.progress ?? row.progress) === row.progress && (patch.message ?? row.message) === row.message
    && (patch.error === undefined ? row.error_json : patch.error ? toJson(patch.error) : null) === row.error_json
    && (patch.finishedAt === undefined ? row.finished_at : patch.finishedAt) === row.finished_at) return;
  const written = run(
    `UPDATE ${table}
        SET status=?, stage=?, state_json=?, active_job_id=?, progress=?, message=?, error_json=?,
            updated_at=?, finished_at=?
      WHERE id=? AND run_id=? AND status=?${row.scope_shot_id ? ` AND EXISTS (
        SELECT 1 FROM episode_pipelines p WHERE p.id=${table}.parent_pipeline_id
          AND p.run_id=${table}.run_id AND p.status=?)` : ""}`,
    patch.status ?? row.status,
    patch.stage ?? row.stage,
    toJson(state),
    patch.activeJobId === undefined ? row.active_job_id : patch.activeJobId,
    patch.progress ?? row.progress,
    patch.message ?? row.message,
    patch.error === undefined ? row.error_json : patch.error ? toJson(patch.error) : null,
    nowIso(),
    patch.finishedAt === undefined ? row.finished_at : patch.finishedAt,
    row.id, row.run_id, row.status,
    ...(row.scope_shot_id ? [ownerStatus] : []),
  );
  if (Number(written.changes) > 0) {
    const observed = reloadPipeline(row);
    if (observed) observePipelineExecution(observed);
    const oldState = pipelineState(row);
    const oldRecovery = oldState.activeRecoveryKey ? oldState.recoveryIssues?.[oldState.activeRecoveryKey] : undefined;
    const nextRecovery = state.activeRecoveryKey ? state.recoveryIssues?.[state.activeRecoveryKey] : undefined;
    const recoveryChanged = JSON.stringify(oldRecovery && [oldRecovery.action, oldRecovery.status, oldRecovery.attempts])
      !== JSON.stringify(nextRecovery && [nextRecovery.action, nextRecovery.status, nextRecovery.attempts]);
    const progressChanged = (patch.stage !== undefined && patch.stage !== row.stage)
      || (patch.status !== undefined && patch.status !== row.status)
      || (patch.activeJobId !== undefined && patch.activeJobId !== row.active_job_id);
    if (progressChanged || recoveryChanged) recordAutomationEvent({ episodeId: row.episode_id, runId: row.run_id,
      targetId: row.scope_shot_id ?? state.activeTargetId, kind: recoveryChanged ? "recovery" : "progress",
      detail: { stage: patch.stage ?? row.stage, status: patch.status ?? row.status,
        jobId: patch.activeJobId === undefined ? row.active_job_id : patch.activeJobId, recovery: nextRecovery } });
  }
}

function advance(row: PipelineRow, stage: EpisodePipelineStage, message: string, state?: PipelineState): void {
  const merged = { ...pipelineState(row), ...(state ?? {}) };
  if (merged.stageRetryAttempts) {
    merged.stageRetryAttempts = { ...merged.stageRetryAttempts };
    delete merged.stageRetryAttempts[row.stage];
  }
  const nextState = clearActiveState(row, merged);
  const recoveredKey = merged.activeRecoveryKey;
  if (BASE_PROGRESS[stage] > BASE_PROGRESS[row.stage] && recoveredKey && nextState.recoveryIssues?.[recoveredKey]?.status === "resolved") {
    nextState.recoveryIssues = { ...nextState.recoveryIssues, [recoveredKey]: {
      ...nextState.recoveryIssues[recoveredKey], resolutionEvidence: "stage-advanced",
    } };
  }
  updatePipeline(row, {
    ...(row.scope_shot_id && stage === "create-assembly" ? { status: "completed" as const, finishedAt: nowIso() } : {}),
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
  retryable?: boolean;
  constructor(code: string, message: string, retryable?: boolean) {
    super(message);
    this.code = code;
    this.retryable = typeof retryable === "boolean" ? retryable : undefined;
  }
}

/** 只有项目显式选择 strict 才读取导演台门禁；默认 advisory 不增加任何检查。 */
function strictDirectorGate(episodeId: string, stage: "video" | "assembly") {
  const dramaId = getEpisode(episodeId)?.dramaId;
  if (!dramaId || getDirectorMode(dramaId) !== "strict") return undefined;
  return directorGate(episodeId, stage);
}

/** 分镜并行时，其它镜头尚未补齐关键帧只保留为提醒，不能卡死当前镜头的独立提交。 */
function directorIssuesForShot(gate: NonNullable<ReturnType<typeof strictDirectorGate>>, shot?: Shot): DirectorIssue[] {
  const errors = gate.issues.filter((issue) => issue.severity === "error");
  if (!shot) return errors;
  return errors.filter((issue) => issue.stage === "story" || issue.shotCode === shot.code);
}

function blockPipelineForDirectorReview(
  row: PipelineRow,
  scope: string,
  gate: NonNullable<ReturnType<typeof strictDirectorGate>>,
  issues: DirectorIssue[],
): boolean {
  if (!gate.blocked || issues.length === 0) return false;
  const detail = issues.slice(0, 3).map((issue) => `${issue.message}${issue.action ? `（处理：${issue.action}）` : ""}`)
    .filter(Boolean).join("；");
  const message = `导演台严格模式阻止${scope}：${detail || gate.message || "请先处理导演检查中的硬性问题"}。`
    + "请到项目首页「全剧导演台」复核并修复后手动续跑重查；本次未提交新任务、未自动修复或扣费，也不计失败重试次数。";
  updatePipeline(row, {
    status: "attention",
    activeJobId: null,
    message,
    error: { code: "DIRECTOR_REVIEW_REQUIRED", message, retryable: false },
  });
  return true;
}

function blockVideoSubmitForDirectorReview(row: PipelineRow, shot: Shot): boolean {
  const gate = strictDirectorGate(row.episode_id, "video");
  if (!gate) return false;
  return blockPipelineForDirectorReview(row, `${shot.code} 新视频提交`, gate, directorIssuesForShot(gate, shot));
}

function blockAssemblyRenderForDirectorReview(row: PipelineRow): boolean {
  const gate = strictDirectorGate(row.episode_id, "assembly");
  if (!gate) return false;
  return blockPipelineForDirectorReview(row, "自动母版派发", gate, directorIssuesForShot(gate));
}

const pipelineOperationContext = new AsyncLocalStorage<PipelineRow>();

/** Keep unavailable audits distinct from valid content rejection. */
function unavailableAuditError(review: AutoReviewResult, fallbackCode: string, fallbackMessage: string): PipelineApiError {
  return new PipelineApiError(review.errorCode ?? fallbackCode,
    review.skippedReason || review.feedback || fallbackMessage, review.retryable);
}

async function apiCall<T>(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const owner = pipelineOperationContext.getStore();
  if (method !== "GET" && owner) {
    const current = reloadPipeline(owner);
    if (!current || current.run_id !== owner.run_id || current.status !== "running")
      throw new PipelineApiError("PIPELINE_JOB_CANCELLED", "父流水线已暂停、取消或更换运行代次；不再发出后续写入或提交");
  }
  const timeoutMs = Math.max(5_000, options.timeoutMs ?? 90_000);
  const headers: Record<string, string> = { ...internalApiHeaders(), ...(body === undefined ? {} : { "content-type": "application/json" }) };
  if (method !== "GET" && owner) {
    headers["x-kernel-pipeline-id"] = owner.parent_pipeline_id ?? owner.id;
    headers["x-kernel-pipeline-run"] = owner.run_id;
    if (owner.scope_shot_id) headers["x-kernel-shot-node-id"] = owner.id;
  }
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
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
    error?: { code?: string; message?: string; retryable?: boolean };
  } | null;
  if (!payload || typeof payload !== "object") throw new PipelineApiError("PIPELINE_API_INVALID_RESPONSE", `${method} ${path} 本机接口返回空结果`);
  if (!response.ok || payload?.ok === false) {
    // Local service overload/startup may carry a provider-specific code without
    // retryable. Preserve an explicit verdict (including malformed flags), but
    // do not turn a genuine 408/429/5xx outage into an exhausted creative task.
    const transientStatus = response.status === 408 || response.status === 429 || response.status >= 500;
    const retryable = typeof payload?.error?.retryable === "boolean" ? payload.error.retryable
      : payload?.error?.retryable === undefined && transientStatus ? true : undefined;
    throw new PipelineApiError(
      payload?.error?.code ?? `HTTP_${response.status}`,
      payload?.error?.message ?? `流水线请求失败（${response.status}）`,
      retryable,
    );
  }
  if (method !== "GET" && owner) {
    const current = reloadPipeline(owner);
    if (!current || current.status !== "running") {
      // A request can finish creating its queued job after the user cancelled.
      // The API/runner owner fence is authoritative; this is immediate cleanup of
      // this exact business owner's unstarted job, never an unrelated shared task.
      const parentId = owner.parent_pipeline_id ?? owner.id;
      const parent = get<{ run_id: string; status: string }>("SELECT run_id,status FROM episode_pipelines WHERE id=?", parentId);
      const jobId = (payload as { job?: { id?: string } }).job?.id;
      if (jobId && (!parent || parent.run_id !== owner.run_id || parent.status === "cancelled")) {
        const job = get<{ target_type: string; status: string; attempt: number; remote_task_id: string | null; input_json: string }>(
          "SELECT target_type,status,attempt,remote_task_id,input_json FROM jobs WHERE id=?", jobId);
        const jobOwner = job && fromJson<{ options?: { pipelineOwner?: { pipelineId: string; runId: string; shotNodeId?: string } } }>(job.input_json, {}).options?.pipelineOwner;
        if (job && job.target_type !== "asset-item" && job.status === "queued" && job.attempt === 0 && !job.remote_task_id
          && jobOwner?.pipelineId === parentId && jobOwner.runId === owner.run_id
          && jobOwner.shotNodeId === (owner.scope_shot_id ? owner.id : undefined)) cancelQueuedJob(jobId);
      }
      throw new PipelineApiError("PIPELINE_JOB_CANCELLED", "请求返回时父流水线已暂停、取消或更换运行代次；不再继续应用结果");
    }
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
        AND json_extract(error_json,'$.code')='CODEX_PROMPT_INVALID'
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
    "POST",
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
    state: { ...clearActiveState(row, pipelineState(row)), activeAction: action, activeTargetId: targetId },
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
  if (next.activeRecoveryKey && next.recoveryIssues?.[next.activeRecoveryKey]) {
    next.recoveryIssues = { ...next.recoveryIssues, [next.activeRecoveryKey]: {
      ...next.recoveryIssues[next.activeRecoveryKey], status: "resolved", resolvedAt: nowIso(), nextCheckAt: undefined,
    } };
  }
  delete next.activeRecoveryKey;
  return next;
}

const MAX_TARGET_RETRIES = 3;
const MAX_VIDEO_PROMPT_REWRITES = 2;
function currentKeyframeRound(state: PipelineState, shotId: string): KeyframeRound | undefined {
  const round = state.keyframeRounds?.[shotId]?.at(-1);
  if (!round) return;
  const imageLimit = imageAttemptLimitForShot(shotId);
  // A setting change adjusts the ceiling of this same ledger, never its paid count.
  return { ...round, imageLimit };
}

const MANUAL_KEYFRAME_QUALITY_STOPS = new Set(["KEYFRAME_REPAIR_REQUIRED", "KEYFRAME_IMAGE_ROUND_EXHAUSTED",
  "KEYFRAME_REPEAT_HARD_GATE", "KEYFRAME_STRATEGY_CHANGE_REQUIRED", "KEYFRAME_REMEDIATION_REQUIRED"]);

function manualKeyframeStopAt(row: PipelineRow, state: PipelineState): string {
  const blockedAt = state.keyframeBlocks?.[row.scope_shot_id!]?.blockedAt;
  if (blockedAt) return blockedAt;
  const previous = state.manualKeyframeContinuation;
  // A failed manual QC updates the checkpoint's audit timestamp, but it does
  // not create a new automatic round/quality stop. Preserve that same stop
  // when the user explicitly rechecks or approves this exact candidate.
  if (previous?.status === "failed" && previous.runId === row.run_id && previous.checkpointId === row.id
    && previous.roundId === currentKeyframeRound(state, row.scope_shot_id!)?.id
    && previous.originalErrorCode === fromJson<{ code?: string }>(row.error_json, {}).code) return previous.blockedAt;
  return row.updated_at;
}

function manualKeyframeCheckpointAvailable(row: PipelineRow, parent: PipelineRow, state: PipelineState): boolean {
  const config = pipelineConfig(parent), parentState = pipelineState(parent);
  const round = currentKeyframeRound(state, row.scope_shot_id!);
  return Boolean(row.scope_shot_id && row.parent_pipeline_id === parent.id && row.run_id === parent.run_id
    && row.episode_id === parent.episode_id && ["running", "attention"].includes(parent.status)
    && config.runScope === "production" && config.autoReviewEnabled !== false && reviewProfileFor(config, true)
    && parentState.shotSchedulerVersion === 1 && !parentState.episodeCancellation && !parentState.manualShotHold
    && shotResumeScopeAllows(parentState, parent.run_id, row.id)
    && row.stage === "generate-keyframes" && !row.active_job_id && !state.manualShotHold && !state.episodeCancellation
    && !state.assetDiscovery && !state.assetRepair && !state.independentAssetPreparation && !state.keyframeRemediationJob
    && !state.propContinuityBlocks?.[row.scope_shot_id]
    && !requiresAssetCorrection(state.keyframeBlocks?.[row.scope_shot_id]?.repairEvidence)
    && !requiresAssetCorrection(state.keyframeHardFailure?.repairEvidence)
    && !Object.values(state.skippedTasks ?? {}).some(task => task.targetId === row.scope_shot_id)
    && round && keyframeImageAttempts(round) >= keyframeImageLimit(round));
}

/** Capture before the manual request awaits anything. This metadata is not a job owner,
 * a quality approval, a resume command, or permission for another automatic image. */
export function manualKeyframeContinuationContext(shotId: string): ManualKeyframeContinuationContext | undefined {
  const shot = getShot(shotId), parent = shot && rowForEpisode(shot.episodeId);
  if (!shot || !parent) return;
  const row = get<PipelineRow>(`SELECT * FROM episode_shot_pipelines
    WHERE parent_pipeline_id=? AND run_id=? AND scope_shot_id=?`, parent.id, parent.run_id, shotId);
  if (!row || row.status !== "attention" || pipelineLaneById.has(row.id)) return;
  const state = pipelineState(row), code = fromJson<{ code?: string }>(row.error_json, {}).code;
  const issue = state.activeRecoveryKey ? state.recoveryIssues?.[state.activeRecoveryKey] : undefined;
  if (!MANUAL_KEYFRAME_QUALITY_STOPS.has(code ?? "") || !manualKeyframeCheckpointAvailable(row, parent, state)
    || issue && issue.runId === row.run_id && issue.status !== "resolved" && !MANUAL_KEYFRAME_QUALITY_STOPS.has(issue.code)
    || hasInFlightKeyframeWork(shotId) || usableSelectedAsset(shotId, "video")) return;
  return { pipelineId: parent.id, runId: row.run_id, checkpointId: row.id, shotId,
    roundId: currentKeyframeRound(state, shotId)!.id, sourceSignature: keyframeInputSignature(shot),
    blockedAt: manualKeyframeStopAt(row, state), originalErrorCode: code!, preferredAssetId: selectedAssets(shotId, "image")?.id ?? null };
}

function manualKeyframeCandidateRejected(shotId: string, assetId: string): boolean {
  return listRejections("shot", shotId).some(rejection => !rejection.resolved
    && (rejection.assetId === assetId || !rejection.assetId))
    || get<{ decision: string }>(`SELECT decision FROM keyframe_manual_reviews
      WHERE asset_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1`, assetId)?.decision === "revoke";
}

function manualKeyframeReceiptCandidate(receipt: ManualKeyframeContinuationReceipt) {
  const execution = getJobExecution(receipt.jobId), assetId = (execution?.job.output as { assetId?: string } | undefined)?.assetId;
  const candidate = typeof assetId === "string" ? getAsset(assetId) : undefined;
  if (!execution || execution.job.status !== "succeeded" || execution.job.capability !== "image"
    || execution.job.targetType !== "shot" || execution.job.targetId !== receipt.shotId
    || execution.request.options?.pipelineOwner || receipt.jobId !== execution.job.id
    || manualKeyframeRequestSignature(execution.request) !== receipt.requestSignature
    || !candidate || candidate.kind !== "image" || candidate.shotId !== receipt.shotId || candidate.jobId !== execution.job.id
    || !candidate.path || !existsSync(candidate.path) || manualKeyframeCandidateRejected(receipt.shotId, candidate.id)
    || get<{ id: string }>(`SELECT id FROM jobs WHERE target_type='shot' AND target_id=? AND capability='image'
      ORDER BY created_at DESC,rowid DESC LIMIT 1`, receipt.shotId)?.id !== execution.job.id) return;
  const shot = getShot(receipt.shotId), refs = listShotAssetRefs(receipt.shotId);
  if (!shot || keyframeInputSignature(shot) !== receipt.sourceSignature
    || keyframeGenerationInputStale(execution.request, receipt.sourceSignature, refs.map(ref => ref.itemId))) return;
  const plan = planShotReferences(shot.id, "image");
  if (plan.blocked.length || plan.references.some(expected => !execution.request.referenceImages?.some(actual =>
    actual.logicalId === expected.logicalId && actual.path === expected.path && actual.url === expected.url))) return;
  // Refinement may add history/panel references, but it cannot omit the mounted
  // formal references or use an obsolete predecessor's Last frame.
  const relation = sceneRelation(shot.id);
  if (relation?.mode === "continuous") {
    const previous = relation.previousAssetId ? getAsset(relation.previousAssetId) : undefined;
    const expected = previous ? `scene-handoff:${previous.id}:${previous.sha256}` : "";
    if (!relation.ready || !execution.request.referenceImages?.some(ref => ref.role === "scene-handoff" && ref.logicalId === expected)) return;
  }
  return candidate;
}

/** Recheck business intent after every async review. QC's own input fence does not
 * include a user's pipeline pause, cancellation, new run or preferred selection. */
function currentManualKeyframeReview(snapshot: PipelineRow) {
  const row = reloadPipeline(snapshot), state = row && pipelineState(row), receipt = state?.manualKeyframeContinuation;
  const parent = row && get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", row.parent_pipeline_id!);
  const shot = receipt && getShot(receipt.shotId), candidate = receipt && manualKeyframeReceiptCandidate(receipt);
  if (!row || row.status !== "running" || row.run_id !== snapshot.run_id || !state || !receipt || receipt.status !== "reviewing"
    || !parent || parent.status !== "running" || !manualKeyframeCheckpointAvailable(row, parent, state)
    || row.id !== receipt.checkpointId || row.run_id !== receipt.runId || parent.id !== receipt.pipelineId
    || row.scope_shot_id !== receipt.shotId || currentKeyframeRound(state, receipt.shotId)?.id !== receipt.roundId
    || !shot || shot.episodeId !== parent.episode_id || keyframeInputSignature(shot) !== receipt.sourceSignature
    || (selectedAssets(shot.id, "image")?.id ?? null) !== receipt.preferredAssetId
      && !(selectedAssets(shot.id, "image")?.id === receipt.assetId && keyframeQcAccepted(getKeyframeImageQc(receipt.assetId)))
    || !candidate || candidate.id !== receipt.assetId || usableSelectedAsset(shot.id, "video")
    || get(`SELECT id FROM jobs WHERE target_type='shot' AND target_id=? AND status IN ('queued','running') LIMIT 1`, shot.id)) return;
  return { row, state, receipt, parent, shot, candidate };
}

function invalidateManualKeyframeReview(snapshot: PipelineRow): void {
  const row = reloadPipeline(snapshot);
  if (!row || row.status !== "running" || row.run_id !== snapshot.run_id) return;
  const state = pipelineState(row), receipt = state.manualKeyframeContinuation;
  if (!receipt || receipt.status !== "reviewing") return;
  updatePipeline(row, { status: "attention", state: { ...state, manualKeyframeContinuation: {
    ...receipt, status: "invalidated", finishedAt: nowIso() } },
    message: "人工候选审核期间运行、输入或人工决定已变化；保留候选与原次数，不覆盖当前选择、不重新生图",
    error: { code: receipt.originalErrorCode, message: "人工候选接续依据已变化，请核对当前检查点" } });
}

async function reviewManualKeyframeContinuation(row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  let current = currentManualKeyframeReview(row);
  if (!current) { invalidateManualKeyframeReview(row); return; }
  const profileId = keyframeReviewProfileFor(config);
  if (!profileId) throw new PipelineApiError("KEYFRAME_IMAGE_QC_UNAVAILABLE", "人工候选保留；需配置图片审核通道，不重新生图", false);
  const retry = current.state.activeRecoveryKey ? current.state.recoveryIssues?.[current.state.activeRecoveryKey] : undefined;
  const configuredTimeout = Number(getProfile(profileId)?.config.timeoutMs) || 20 * 60_000;
  const timeoutMs = keyframeQcTimeoutForRetry(configuredTimeout, retry?.attempts.technical ?? 0);
  const qc = await runKeyframeImageQc(current.shot.id, current.candidate.id, { profileId, timeoutMs });
  current = currentManualKeyframeReview(row);
  if (!current) { invalidateManualKeyframeReview(row); return; }
  const { state, receipt, shot, candidate } = current;
  row = current.row;
  if (qc.status === "running" || qc.status === "pending") return;
  const freshQc = getKeyframeImageQc(candidate.id);
  if (freshQc?.status === "error" && !keyframeQcAccepted(freshQc)) throw new PipelineApiError(
    isTransientTechnicalFailure(freshQc.error?.code ?? "KEYFRAME_IMAGE_QC_ERROR", freshQc.error?.retryable)
      ? "KEYFRAME_IMAGE_QC_ERROR" : freshQc.error?.code ?? "KEYFRAME_IMAGE_QC_ERROR",
    freshQc.error?.message ?? "人工候选图片质检异常，保留原图重审", freshQc.error?.retryable);
  if (!keyframeQcAccepted(freshQc)) {
    updatePipeline(row, { status: "attention", state: { ...state, manualKeyframeContinuation: {
      ...receipt, status: "failed", finishedAt: nowIso() } },
      error: { code: receipt.originalErrorCode, message: freshQc?.report?.feedback || "人工候选未通过图片质检" },
      message: `${shot.code} 人工候选未通过图片质检；保留本轮 ${currentKeyframeRound(state, shot.id)!.generations.length} 次生图记录，等待人工修改，不自动重画` });
    return;
  }
  // No await between the last intent check, accepted QC and selection. This is
  // the same domain selection used by the normal selection route, with its
  // rejection/manual preference gates already checked above.
  if (!selectAsset(shot.id, candidate.id)) { invalidateManualKeyframeReview(row); return; }
  const blocks = { ...state.keyframeBlocks }; delete blocks[shot.id];
  const candidates = { ...state.keyframeCandidates }; delete candidates[shot.id];
  const issues = Object.fromEntries(Object.entries(state.recoveryIssues ?? {}).map(([key, issue]) => [key,
    issue.runId === row.run_id && (MANUAL_KEYFRAME_QUALITY_STOPS.has(issue.code)
      || key === state.activeRecoveryKey && issue.category === "technical") ? { ...issue, status: "resolved" as const,
      nextCheckAt: undefined, resolvedAt: nowIso(), resolutionEvidence: "original-review-passed" as const } : issue]));
  const next: PipelineState = { ...state, keyframeBlocks: blocks, keyframeCandidates: candidates, recoveryIssues: issues,
    manualKeyframeContinuation: { ...receipt, status: "passed", finishedAt: nowIso() } };
  if (next.keyframeHardFailure?.shotId === shot.id) delete next.keyframeHardFailure;
  delete next.activeRecoveryKey; delete next.blockedInputSignature; delete next.blockedJobReceipt;
  delete next.activeAction; delete next.activeTargetId;
  updatePipeline(row, { state: next, error: null, message: `${shot.code} 人工候选已自动质检通过并优选，继续原检查点；原生图次数和整集确认闸门保留` });
}

async function reconcileManualKeyframeContinuations(yieldIfBusy: () => Promise<void> | undefined): Promise<void> {
  for (const snapshot of all<PipelineRow>(`SELECT c.* FROM episode_shot_pipelines c JOIN episode_pipelines p
    ON p.id=c.parent_pipeline_id AND p.run_id=c.run_id
    WHERE c.status='attention' AND c.stage='generate-keyframes' AND p.status IN ('running','attention')`)) {
    await yieldIfBusy();
    const context = manualKeyframeContinuationContext(snapshot.scope_shot_id!);
    if (!context) continue;
    const executionId = get<{ id: string }>(`SELECT id FROM jobs WHERE target_type='shot' AND target_id=? AND capability='image'
      ORDER BY created_at DESC,rowid DESC LIMIT 1`, context.shotId)?.id;
    const execution = executionId ? getJobExecution(executionId) : undefined;
    const receipt = execution && execution.request.options?.manualKeyframeContinuation as ManualKeyframeContinuationReceipt | undefined;
    const row = get<PipelineRow>("SELECT * FROM episode_shot_pipelines WHERE id=?", context.checkpointId)!;
    const state = pipelineState(row);
    const previous = state.manualKeyframeContinuation;
    const candidate = receipt ? manualKeyframeReceiptCandidate(receipt) : undefined;
    const beforeQc = candidate ? getKeyframeImageQc(candidate.id) : undefined;
    const accepted = Boolean(beforeQc && keyframeQcAccepted(beforeQc));
    if (!receipt || previous?.jobId === receipt.jobId && !(previous.status === "failed" && accepted)
      || receipt.pipelineId !== context.pipelineId || receipt.runId !== context.runId || receipt.checkpointId !== context.checkpointId
      || receipt.shotId !== context.shotId || receipt.roundId !== context.roundId || receipt.sourceSignature !== context.sourceSignature
      || receipt.blockedAt !== context.blockedAt || receipt.originalErrorCode !== context.originalErrorCode
      || receipt.preferredAssetId !== context.preferredAssetId && !(candidate?.id === context.preferredAssetId && accepted)
      || typeof receipt.requestSignature !== "string") continue;
    // An old failed verdict is an actual content decision, not a transport retry.
    if (!candidate || beforeQc?.status === "failed" && !accepted || beforeQc?.manualReview?.decision === "revoke") continue;
    const parent = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", context.pipelineId)!;
    if (parent.status === "attention") updatePipeline(parent, { status: "running", error: null, finishedAt: null,
      message: "人工新候选已落盘，接回原检查点审核；其他镜头阻断与生图预算保留" }, "attention");
    const freshParent = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", context.pipelineId);
    if (freshParent?.status !== "running" || freshParent.run_id !== context.runId) continue;
    updatePipeline(row, { status: "running", error: null, finishedAt: null, state: { ...state, activeRecoveryKey: undefined,
      activeAction: "manual-keyframe-qc", activeTargetId: context.shotId,
      manualKeyframeContinuation: { ...receipt, assetId: candidate.id, status: "reviewing", adoptedAt: nowIso() } },
      message: "人工新候选已保存，正在自动质检原图；不重置次数、不另行生图" });
  }
}
function withKeyframeRound(state: PipelineState, shotId: string, round: KeyframeRound): PipelineState {
  const rounds = state.keyframeRounds?.[shotId] ?? [];
  return { ...state, keyframeRounds: { ...state.keyframeRounds, [shotId]: rounds.at(-1)?.id === round.id
    ? [...rounds.slice(0, -1), round] : [...rounds, round] } };
}
function keyframeRoundForHumanResume(row: PipelineRow, state: PipelineState, shotId: string): PipelineState {
  const code = fromJson<{ code?: string }>(row.error_json ?? "{}", {}).code;
  const active = row.active_job_id ? getJobExecution(row.active_job_id)?.job : undefined;
  if (row.status !== "attention" || row.stage !== "generate-keyframes"
    || !["KEYFRAME_REPAIR_REQUIRED", "KEYFRAME_IMAGE_ROUND_EXHAUSTED", "KEYFRAME_REPEAT_HARD_GATE", "KEYFRAME_STRATEGY_CHANGE_REQUIRED", "KEYFRAME_REMEDIATION_REQUIRED"].includes(code ?? "")
    || (row.active_job_id && active?.status !== "succeeded")) return state;
  const existing=currentKeyframeRound(state,shotId);
  if(existing && keyframeImageAttempts(existing)<keyframeImageLimit(existing))return state;
  const shot = getShot(shotId);
  if (shot && keyframeExecutionRetryReady(state, shot)) return state;
  return withKeyframeRound(state, shotId, newKeyframeRound(newId("kround"), nowIso(), state.keyframeRemediationAttempts?.[shotId]?.attempts ?? 0, imageAttemptLimitForShot(shotId)));
}
function keyframeExecutionRetryReady(state: PipelineState, shot: Shot): boolean {
  const review = state.assetDiscoveryReports?.[shot.id];
  const execution = review && getJobExecution(review.jobId);
  const input = execution?.job.status === "succeeded" ? assetDiscoveryCurrentReceiptInput(execution.request) : undefined;
  const candidateId = state.keyframeBlocks?.[shot.id]?.candidateAssetId ?? currentKeyframeRound(state, shot.id)?.generations.at(-1)?.assetId;
  const savedAudit = state.keyframeStrategyAudits?.[shot.id], audit = savedAudit && getJobExecution(savedAudit.auditJobId);
  const audited = audit?.job.status === "succeeded" ? strategyAuditSnapshot(audit.request) : undefined;
  const prepared = audited ? prepareShotPromptRequest(shot.id,"keyframe") : undefined;
  const generation = currentKeyframeRound(state,shot.id)?.generations.at(-1);
  const original = generation && getJobExecution(generation.jobId), candidate = candidateId ? getAsset(candidateId) : undefined;
  const candidateReview=candidateId?getKeyframeImageQc(candidateId):null;
  const owner = original?.request.options?.pipelineOwner;
  const sameOwner = owner && JSON.stringify(owner) === JSON.stringify(audit?.request.options?.pipelineOwner)
    && JSON.stringify(owner) === JSON.stringify(execution?.request.options?.pipelineOwner);
  const currentAudit = audited && prepared?.ok && audit?.job.targetId === shot.id
    && sameOwner && original?.job.status === "succeeded" && original.job.targetId === shot.id
    && candidate?.jobId === generation?.jobId && candidate?.shotId === shot.id
    && audited.confirmed === strategyConfirmedSource(shot) && audited.references === prepared.request.imageReferenceContract
    && audited.beforePrompt === shot.keyframePrompt
    && JSON.stringify(audited.before) === JSON.stringify(shot.keyframePanels.map(p=>p.description));
  let currentReport: StrategyAuditReport | undefined;
  if (currentAudit) try { currentReport = parseStrategyAudit(audit!.job.output?.kind === "text" ? audit!.job.output.text ?? "" : "",audited!); } catch { /* No valid current proof. */ }
  return Boolean(shot.keyframePrompt && shot.keyframePanels.length === 4
    && !candidateReview?.manualReview?.valid && candidateReview?.manualReview?.decision!=="revoke"
    && canRetryKeyframeExecution(currentKeyframeRound(state, shot.id), keyframeInputSignature(shot),
      candidateId,
      review?.report.decision === "rewrite-prompt" && input?.inputSignature === review.inputSignature
        && input?.purpose === "repair" && input.formal?.candidate.id === candidateId && input.formal?.visualAvailable === true,
      currentReport ?? savedAudit?.report, currentReport ? keyframeInputSignature(shot) : undefined));
}
/** 统一入口：先严格校验，失败时做一次确定性证据修复再校验（其余校验规则不放宽）。 */
function parseDiscoveryWithRepair(raw: string, input: AssetDiscoveryInput, propose = true): AssetDiscoveryReport {
  try { return parseAssetDiscovery(raw, input, propose); }
  catch (error) {
    const repaired = repairAssetDiscoveryEvidence(raw, input);
    if (!repaired) throw error;
    return parseAssetDiscovery(repaired, input, propose);
  }
}
export function keyframeQcTimeoutForRetry(configuredTimeout: number, timeoutRetries: number): number | undefined {
  if (timeoutRetries <= 0) return undefined;
  const base = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 20 * 60_000;
  return Math.min(base * 2, base + timeoutRetries * 10 * 60_000);
}
const NON_RETRYABLE_TARGET_ERRORS = new Set([
  "RENDER_RETRY_EXHAUSTED",
  "ASSEMBLY_SHOTS_MISSING",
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

/** A pre-tool retry of an automatic image belongs to its original checkpoint
 * and paid-image ledger. It does not require, or grant, a manual QC handoff. */
export function automaticKeyframeRetrySourceIssue(jobId: string, shotId: string, request: WorkerRequest): string | undefined {
  const owner = request.options?.pipelineOwner as { pipelineId?: unknown; runId?: unknown; shotNodeId?: unknown } | undefined;
  if (!owner || typeof owner.pipelineId !== "string" || !owner.pipelineId || typeof owner.runId !== "string" || !owner.runId
    || owner.shotNodeId !== undefined && (typeof owner.shotNodeId !== "string" || !owner.shotNodeId))
    return "原自动生图任务的检查点记录不完整";
  const shot = getShot(shotId), parent = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", owner.pipelineId);
  if (!shot || !parent || parent.episode_id !== shot.episodeId || parent.run_id !== owner.runId)
    return "剧集或分镜已切换到新的运行轮次";
  const row = owner.shotNodeId ? get<PipelineRow>(`SELECT * FROM episode_shot_pipelines
    WHERE id=? AND parent_pipeline_id=? AND run_id=? AND scope_shot_id=?`, owner.shotNodeId, parent.id, owner.runId, shotId) : parent;
  if (!row || row.episode_id !== shot.episodeId || parent.status !== "running" || row.status !== "running" || row.stage !== "generate-keyframes"
    || !shotResumeScopeAllows(pipelineState(parent), owner.runId, typeof owner.shotNodeId === "string" ? owner.shotNodeId : undefined))
    return "原自动生图检查点已暂停、取消或不在当前续跑范围内";
  const state = pipelineState(row), generation = currentKeyframeRound(state, shotId)?.generations.at(-1);
  if (row.active_job_id !== jobId || state.activeAction !== "keyframe-image" || state.activeTargetId !== shotId
    || generation?.jobId !== jobId || generation.assetId || generation.qc)
    return "原自动生图任务已不属于当前检查点的在途生成记录";
  const saved = request.options?.keyframeSourceSignature;
  if (typeof saved !== "string" || !saved || generation.inputSignature !== saved || keyframeInputSignature(shot) !== saved)
    return "分镜、提示词或参考资产已改变";
  if (selectedAssets(shotId, "image") || selectedAssets(shotId, "video")) return "本分镜已有人工优选结果，停止旧任务的自动重试";
  return undefined;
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
    && (legacy.consecutive >= 2 || keyframeRequiresStrategyChange(legacy.category, legacy.repairEvidence))) {
    blocks[legacyShot.id] ??= { ...keyframeBlock(legacyShot, legacy.category,
      `此前${legacy.category}硬门禁连续 ${legacy.consecutive} 次未通过；输入未实质变化，禁止重复付费生图。`),
      repairEvidence: legacy.repairEvidence, candidateAssetId: legacy.repairEvidence?.sourceAssetId, blockedAt: "legacy" };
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

function strategyConfirmedSource(shot: Shot): string {
  const rawSpec=fromJson<Record<string,unknown>>(shot.specJson,{});
  const confirmedSpec=Object.fromEntries(["logline","firstFrame","beats","performance","camera","dialogue","narration","lastFrame","focusCharacters","manualPrompt"]
    .filter(key=>rawSpec[key]!==undefined).map(key=>[key,rawSpec[key]]));
  return shot.prompt+"\n确认分镜设定："+toJson(confirmedSpec)+"\n场景承接："+toJson(sceneRelation(shot.id));
}

/** A v1 audit did not see the effective shared prompt. Recheck the SAME owned
 * proposal once, retaining every creative/media counter and the old verdict.
 * This is not a quality approval or another paid submission. */
async function reconnectStrategyContext(yieldIfBusy:()=>Promise<void>|undefined):Promise<void> {
  for(const parent of all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status IN ('running','attention') AND stage='generate-keyframes'")) {
    await yieldIfBusy();
    const config=pipelineConfig(parent);
    if(config.executionMode!=="end-to-end" || config.runScope!=="production") continue;
    for(const row of shotRows(parent).length?shotRows(parent):[parent]) {
      const state=pipelineState(row),shot=row.scope_shot_id?getShot(row.scope_shot_id):pipelineShots(row)[0];
      if(!shot) continue;
      const block=state.keyframeBlocks?.[shot.id],saved=state.keyframeStrategyAudits?.[shot.id];
      if(!block || block.category===IMAGE_SAFETY_CATEGORY || !saved || saved.report.verdict==="changed" || saved.report.verdict==="conflict"
        || state.keyframeStrategyContextRecoveries?.[shot.id] || fromJson<{code?:string}>(row.error_json,{}).code!=="KEYFRAME_REPAIR_REQUIRED") continue;
      if(row.status!=="attention" || row.stage!=="generate-keyframes" || row.active_job_id || pipelineLaneById.has(row.id)
        || state.keyframeRemediationJob || state.assetDiscovery || state.assetRepair || state.skippedTasks?.[shot.id]
        || !shotResumeScopeAllows(pipelineState(parent),parent.run_id,row.id) || hasInFlightKeyframeWork(shot.id)
        || usableSelectedAsset(shot.id,"image") || usableSelectedAsset(shot.id,"video")) continue;
      const audit=getJobExecution(saved.auditJobId),proposal=getJobExecution(saved.proposalJobId);
      if(!audit || !proposal || audit.job.status!=="succeeded" || proposal.job.status!=="succeeded" || audit.job.targetId!==shot.id || proposal.job.targetId!==shot.id) continue;
      const owned=[audit,proposal].every(e=>{
        const owner=e.request.options?.pipelineOwner as {pipelineId?:string;runId?:string;shotNodeId?:string}|undefined;
        return owner?.pipelineId===(row.parent_pipeline_id??row.id) && owner.runId===row.run_id && owner.shotNodeId===(row.scope_shot_id?row.id:undefined);
      });
      const old=legacyStrategyAuditInput(audit.request),prepared=prepareShotPromptRequest(shot.id,"keyframe");
      if(!owned || !old || !prepared.ok || old.confirmed!==strategyConfirmedSource(shot)
        || old.references!==prepared.request.imageReferenceContract || JSON.stringify(old.before)!==JSON.stringify(shot.keyframePanels.map(p=>p.description))) continue;
      // A later authored/generation task owns any newer plan and cannot be stolen.
      if(all<{input_json:string}>("SELECT input_json FROM jobs WHERE target_id=? AND created_at>?",shot.id,audit.job.createdAt)
        .some(j=>["keyframe-prompt-writing","keyframe-strategy-audit","keyframe-image"].includes(fromJson<{options?:{taskRole?:string}}>(j.input_json,{}).options?.taskRole??""))) continue;
      const parsed=parseShotPromptOutput(shot.id,"keyframe",proposal.job.output?.kind==="text"?proposal.job.output.text??"":"",proposal.job.profileLabel);
      if(!parsed.ok || JSON.stringify(old.after)!==JSON.stringify(parsed.result.panels?.map(p=>p.description))) continue;
      const input:StrategyAuditInput={...old,beforePrompt:shot.keyframePrompt,afterPrompt:parsed.result.prompt,
        ...(state.assetDiscoveryReports?.[shot.id]?.report.decision==="rewrite-prompt"?{issues:[{id:"F1",description:state.assetDiscoveryReports[shot.id]!.report.reason}]}:{})};
      const request=strategyAuditRequest(input);
      request.options={...request.options,pipelineOwner:audit.request.options?.pipelineOwner};
      db.exec("SAVEPOINT strategy_context_reconnect");
      try {
      updatePipeline(row,{status:"running",error:null,finishedAt:null});
      if(parent.id!==row.id) updatePipeline(parent,{status:"running",error:null,finishedAt:null});
      const created=createJob({capability:"text",targetType:"shot",targetId:shot.id,profileId:config.textProfileId,request,
        idempotencyKey:`keyframe-context-v2:${row.run_id}:${audit.job.id}`});
      if(!created.ok) { db.exec("ROLLBACK TO strategy_context_reconnect; RELEASE strategy_context_reconnect");continue; }
      updatePipeline(row,{status:"running",error:null,finishedAt:null,activeJobId:created.job.id,state:{...state,
        keyframeStrategyContextRecoveries:{...state.keyframeStrategyContextRecoveries,[shot.id]:{oldAuditJobId:audit.job.id,auditJobId:created.job.id,at:nowIso()}},
        keyframeRemediationJob:{shotId:shot.id,inputSignature:keyframeInputSignature(shot),jobId:created.job.id,proposalJobId:proposal.job.id,validationInput:input}},
        message:`${shot.code} 接回原改稿，核验实际完整生成约束及最新问题；保留原次数，未重复生图`});
      if(parent.id!==row.id && parent.status==="attention") updatePipeline(parent,{status:"running",error:null,finishedAt:null,message:"已接回原关键帧方案的完整约束核验"});
      db.exec("RELEASE strategy_context_reconnect");
      } catch(error) { db.exec("ROLLBACK TO strategy_context_reconnect; RELEASE strategy_context_reconnect"); throw error; }
    }
  }
}

/** 付费生图被硬门禁挡住时，先重写四格机位/状态。 */
function tickKeyframeStrategyRemediation(row: PipelineRow, config: EpisodePipelineConfig,
  blocks: NonNullable<PipelineState["keyframeBlocks"]>): boolean {
  let state = pipelineState(row);
  const active = state.keyframeRemediationJob;
  const attempts = { ...(state.keyframeRemediationAttempts ?? {}) };
  const safetyAttempts = { ...(state.keyframeSafetyAttempts ?? {}) };
  if (!active) {
    const target = Object.values(blocks).find(block => {
      const shot = getShot(block.shotId);
      return block.category !== IMAGE_SAFETY_CATEGORY && shot && keyframeExecutionRetryReady(state, shot);
    });
    if (target) {
      const shot = getShot(target.shotId)!;
      const round = currentKeyframeRound(state, shot.id)!;
      const candidateId = target.candidateAssetId ?? round.generations.at(-1)!.assetId!;
      const review = state.assetDiscoveryReports![shot.id]!;
      const audit = state.keyframeStrategyAudits![shot.id]!;
      const qc = getKeyframeImageQc(candidateId);
      const correction = review.report.reason + "\n" + (qc?.report?.summary ?? target.reason);
      const saved = updateShot(shot.id, { keyframePrompt: shot.keyframePrompt
        + `\n\n# 本轮第 ${keyframeImageAttempts(round) + 1} 次渲染：纠正上一张实际画面的执行偏差\n`
        + "保持上述原四格、已确认剧情和正式参考。上一张候选质检失败，不是新的形制或剧情参考；不要复制其错误。\n"
        + correction });
      if (!saved) return false;
      const nextBlocks = { ...blocks }; delete nextBlocks[shot.id];
      const retryAttempts = { ...state.retryAttempts };
      delete retryAttempts[retryKeyFor("generate-keyframes", "keyframe-image", shot.id)];
      state = withKeyframeRound(state, shot.id, { ...round, executionRetry: {
        sourceAssetId: candidateId, sourceJobId: round.generations.at(-1)!.jobId,
        auditJobId: audit.auditJobId, reason: correction } });
      updatePipeline(row, { activeJobId: null, error: null, state: { ...state,
        keyframeBlocks: nextBlocks, retryAttempts, keyframeRemediationJob: undefined,
        keyframeHardFailure: undefined },
         message: `${shot.code} 已核验为候选执行偏差；保留原有效四格与正式资产，按质检反馈生成本轮第 ${keyframeImageAttempts(round) + 1}${continuousRepairEnabled() ? "" : `/${keyframeImageLimit(round)}`} 张，仍须独立质检` });
      return true;
    }
  }
  if (active) {
    const preferred = usableSelectedAsset(active.shotId, "image");
    if (preferred && getKeyframeImageQc(preferred.id)?.manualReview?.valid) {
      cancelQueuedJob(active.jobId);
      const nextBlocks = { ...blocks }; delete nextBlocks[active.shotId];
      updatePipeline(row, { activeJobId: null, state: {
        ...clearActiveState(row, { ...state, activeRecoveryKey: `replan:${active.shotId}` }), keyframeBlocks: nextBlocks, keyframeRemediationJob: undefined,
        keyframeHardFailure: state.keyframeHardFailure?.shotId === active.shotId ? undefined : state.keyframeHardFailure,
      }, message: "关键帧已由人工复核并优选，旧自动重规划结果不再回写，也不重复付费生图" });
      return true;
    }
    const execution = getJobExecution(active.jobId);
    const shot = getShot(active.shotId);
    if (execution && (execution.job.status === "queued" || execution.job.status === "running")) {
      updatePipeline(row, { message: `${shot?.code ?? "分镜"} ${active.proposalJobId ? "正在独立核验重规划的实质变化" : "正在自动重规划四格关键帧"}；尚未再次付费生图` });
      return true;
    }
    // Transport/model execution failures did not produce a new creative plan. Re-run the
    // same text request after technical backoff without consuming another content attempt.
    const technicalError = active.technicalError ?? (execution?.job.status === "failed" ? execution.job.error : undefined);
    // Legacy CODEX_RUN_FAILED receipts also represented permanent configuration errors.
    // Recognize their existing configuration evidence before generic transport fallback.
    // A guarded explicit resume supplies its own technicalError to replay the
    // original text once after configuration repair; do not reinterpret that old message.
    const configuration = !active.technicalError && technicalError ? codexConfigurationError(technicalError.message) : undefined;
    if (technicalError && (configuration || ["CODEX_MODEL_UNAVAILABLE", "CODEX_RUNTIME_UNAVAILABLE"].includes(technicalError.code)))
      throw new PipelineApiError(configuration?.code ?? technicalError.code, configuration?.message ?? technicalError.message, false);
    if (execution && technicalError && isTransientTechnicalFailure(technicalError.code, technicalError.retryable)) {
      const issueKey = `replan:${active.shotId}`;
      const previous = state.recoveryIssues?.[issueKey];
      if (!previous || previous.status === "resolved" || state.activeRecoveryKey !== issueKey) {
        const issue = planRecoveryIssue({ key: issueKey, runId: row.run_id, inputVersion: active.inputSignature,
          code: technicalError.code, retryable: technicalError.retryable,
          message: technicalError.message }, previous);
        updatePipeline(row, { state: { ...state, activeRecoveryKey: issueKey,
          recoveryIssues: { ...state.recoveryIssues, [issueKey]: issue } },
          message: "机位重规划遇到技术故障；保留原方案与内容预算，等待通道恢复" });
        return true;
      }
      if (!recoveryDue(previous, row.run_id)) return true;
      if (!shot || keyframeInputSignature(shot) !== active.inputSignature) {
        updatePipeline(row, { activeJobId: null, state: { ...clearActiveState(row, state), keyframeRemediationJob: undefined } });
        return true;
      }
      const retried = createJob({ capability: "text", targetType: "shot", targetId: shot.id,
        profileId: execution.job.profileId, request: execution.request,
        idempotencyKey: `replan-technical:${row.run_id}:${active.jobId}:${previous.attempts.technical}`,
        retryOfJobId: active.jobId });
      if (!retried.ok) {
        const issue = planRecoveryIssue({ ...previous, code: retried.error.code, message: retried.error.message,
          retryable: undefined }, previous);
        updatePipeline(row, { state: { ...state, activeRecoveryKey: issueKey,
          recoveryIssues: { ...state.recoveryIssues, [issueKey]: issue } },
          message: `重规划文本恢复尚未启动：${retried.error.message}；未消耗内容次数` });
        return true;
      }
      updatePipeline(row, { activeJobId: retried.job.id,
        state: { ...clearActiveState(row, state),
          // Keep outage counts across text retries, but do not delay observing the
          // newly queued job. Only a new failure schedules the next backoff.
          recoveryIssues: { ...state.recoveryIssues },
          keyframeRemediationJob: { ...active, jobId: retried.job.id, technicalError: undefined } },
        message: "重规划原文本请求已进入技术恢复；未增加内容重规划或付费生图次数" });
      return true;
    }
    if (execution?.job.status === "failed" && execution.job.error?.retryable === false) {
      const key = `replan:${active.shotId}`;
      const issue = planRecoveryIssue({ key, runId: row.run_id, inputVersion: active.inputSignature,
        code: execution.job.error.code, message: execution.job.error.message, retryable: false }, state.recoveryIssues?.[key]);
      updatePipeline(row, { state: { ...state, activeRecoveryKey: key,
        recoveryIssues: { ...state.recoveryIssues, [key]: issue } },
        message: `重规划通道返回不可重试错误：${issue.message}；保留原任务，未再次提交` });
      return true;
    }
    if (active.restoredAttemptNumber && !active.proposalJobId && execution?.job.status === "succeeded") {
      // A legacy technical failure was refunded on explicit resume. Only an actual
      // creative response consumes that reserved slot again; retries never do.
      attempts[active.shotId] = { ...attempts[active.shotId]!,
        attempts: Math.max(attempts[active.shotId]?.attempts ?? 0, active.restoredAttemptNumber) };
      state = { ...state, keyframeRemediationAttempts: attempts };
    }
    if (!active.proposalJobId && state.recoveryIssues?.[`replan:${active.shotId}`])
      state = clearActiveState(row, { ...state, activeRecoveryKey: `replan:${active.shotId}` });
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
      const proposal = active.proposalJobId ? getJobExecution(active.proposalJobId) : execution;
      const output = proposal?.job.output?.kind === "text" ? proposal.job.output.text ?? "" : "";
      const parsed = parseShotPromptOutput(shot.id, "keyframe", output, proposal?.job.profileLabel ?? execution.job.profileLabel);
      if (!parsed.ok) failure = parsed.error.message;
      else {
        const panels = parsed.result.panels ?? [];
        const changedPanels = JSON.stringify(panels.map((panel) => panel.description.trim()))
          !== JSON.stringify(shot.keyframePanels.map((panel) => panel.description.trim()));
        if (currentSafetyAdaptation(shot) && directHarmPresentationIssue(panels.map((panel) => panel.description).join("。"))) failure = "重规划恢复了被拒绝的直接伤害表达，保留安全改编闸门";
        else if (!changedPanels || panels.length !== 4) failure = "新方案未实质改变四格画面规划，拒绝重复付费生图";
        else if (keyframeInputSignature(shot) !== active.inputSignature) failure = "修复任务执行期间分镜输入已改变；旧结果不再适用";
        else {
          // A different string is only a proposal, never proof of a different strategy.
          // Persist a separate read-only text audit so restart/transport recovery can
          // retry the same comparison without generating another proposal or image.
          if (!active.proposalJobId) {
            const key = `replan-audit-start:${shot.id}`;
            const previous = state.recoveryIssues?.[key];
            if (previous && previous.status !== "resolved" && !recoveryDue(previous, row.run_id)) return true;
            const prepared = prepareShotPromptRequest(shot.id, "keyframe");
            const recordAuditStartFailure = (error: { code: string; message: string; retryable?: boolean }) => {
              const issue = planRecoveryIssue({ key, runId: row.run_id, inputVersion: active.inputSignature, ...error }, previous);
              updatePipeline(row, { state: { ...state, activeRecoveryKey: key,
                recoveryIssues: { ...state.recoveryIssues, [key]: issue } }, message: `重规划对照尚未启动：${error.message}；原改稿保留，不扣内容次数` });
            };
            if (!prepared.ok) { recordAuditStartFailure(prepared.error); return true; }
            const rawSpec = fromJson<Record<string, unknown>>(shot.specJson, {});
            // Derived prompt history and old QC are not confirmed narrative authority.
            const confirmedSpec = Object.fromEntries(["logline", "firstFrame", "beats", "performance", "camera",
              "dialogue", "narration", "lastFrame", "focusCharacters", "manualPrompt"]
              .filter(key => rawSpec[key] !== undefined).map(key => [key, rawSpec[key]]));
            const input: StrategyAuditInput = {
              confirmed: shot.prompt + "\n确认分镜设定：" + toJson(confirmedSpec)
                + "\n场景承接：" + toJson(sceneRelation(shot.id)),
              before: shot.keyframePanels.length ? shot.keyframePanels.map(p => p.description) : [shot.keyframePrompt || shot.prompt],
              after: panels.map(p => p.description), references: prepared.request.imageReferenceContract,
              beforePrompt: shot.keyframePrompt || buildCompositeKeyframePrompt(prepared.request.aspectRatio,shot.keyframePanels),
              afterPrompt: parsed.result.prompt,
              issues: blocks[shot.id]?.repairEvidence?.findings.length
                ? blocks[shot.id]!.repairEvidence!.findings.map((finding, i) => ({ id: `F${i + 1}`, description: toJson(finding) }))
                : [{ id: "F1", description: blocks[shot.id]?.reason ?? "原关键帧硬门禁未通过" }],
            };
            const audit = createJob({ capability: "text", targetType: "shot", targetId: shot.id,
              profileId: config.textProfileId, request: strategyAuditRequest(input),
              idempotencyKey: `keyframe-strategy-audit:${row.run_id}:${active.jobId}` });
            if (!audit.ok) { recordAuditStartFailure(audit.error); return true; }
            updatePipeline(row, { activeJobId: audit.job.id,
              state: { ...clearActiveState(row, { ...state, activeRecoveryKey: key }),
                keyframeRemediationJob: { ...active, proposalJobId: active.jobId, jobId: audit.job.id, validationInput: input } },
              message: `${shot.code} 改稿完成，正在独立核验机位/状态的实质变化；未覆盖原方案，未付费生图` });
            return true;
          }
          let report: StrategyAuditReport;
          try {
            if (!active.validationInput) throw new Error("缺少原方案对照快照");
            report = parseStrategyAudit(execution.job.output?.kind === "text" ? execution.job.output.text ?? "" : "", active.validationInput);
          } catch (error) {
            updatePipeline(row, { state: { ...state, keyframeRemediationJob: { ...active,
              technicalError: { code: "KEYFRAME_STRATEGY_AUDIT_INVALID", message: error instanceof Error ? error.message : String(error), retryable: true } } },
              message: "重规划对照报告无效，保留同一改稿等待技术重审；不扣内容次数、不重复生图" });
            return true;
          }
          if (state.recoveryIssues?.[`replan:${active.shotId}`])
            state = clearActiveState(row, { ...state, activeRecoveryKey: `replan:${active.shotId}` });
          state = { ...state, keyframeStrategyAudits: { ...state.keyframeStrategyAudits,
            [shot.id]: { proposalJobId: active.proposalJobId, auditJobId: active.jobId, report } } };
          if (report.verdict !== "changed") {
            failure = `实质变化核验 ${report.verdict}：${report.summary}；${report.coverage.filter(c => c.status !== "addressed").map(c => c.reason).join("；")}`;
          } else {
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
    }
    if (active.kind === "safety") safetyAttempts[active.shotId] = {
      attempts: safetyAttempts[active.shotId]?.attempts ?? 1, lastError: failure, requiresHuman,
    };
    else attempts[active.shotId] = { ...attempts[active.shotId]!, lastError: failure };
    const failedBlock = blocks[active.shotId];
    const nextBlocks = failedBlock ? { ...blocks, [active.shotId]: { ...failedBlock,
      reason: `${failedBlock.reason.split("；自动重规划未通过：", 1)[0]}；自动重规划未通过：${failure}` } } : blocks;
    updatePipeline(row, { activeJobId: null, state: { ...state, keyframeBlocks: nextBlocks, keyframeRemediationAttempts: attempts, keyframeSafetyAttempts: safetyAttempts,
      keyframeRemediationJob: undefined }, message: `${shot?.code ?? "分镜"} 自动重规划未通过：${failure}；保留原输入与关键帧阻断` });
    return true;
  }

  const replanBudgetLeft = (block: { shotId: string }) =>
    continuousRepairEnabled() || (attempts[block.shotId]?.attempts ?? 0) < KEYFRAME_TEXT_REPLAN_LIMIT;
  const target = Object.values(blocks).find((block) =>
    !["资产覆盖", "场景承接"].includes(block.category)
    && replanBudgetLeft(block)
    && (block.category === IMAGE_SAFETY_CATEGORY
      ? !safetyAttempts[block.shotId]?.requiresHuman
        && canReplanKeyframe(currentKeyframeRound(state, block.shotId), attempts[block.shotId]?.attempts ?? 0)
      : canReplanKeyframe(currentKeyframeRound(state, block.shotId), attempts[block.shotId]?.attempts ?? 0)));
  if (!target) {
    // 自动重规划有上限：达到上限后不再反复调用文本模型，改为等待人工接受或修改提示词。
    const capped = Object.values(blocks).filter((block) =>
      !["资产覆盖", "场景承接"].includes(block.category)
      && !replanBudgetLeft(block)
      && !block.reason.includes("自动重规划已达上限"));
    if (capped.length) {
      const nextBlocks = { ...blocks };
      for (const block of capped) nextBlocks[block.shotId] = { ...block,
        reason: `${block.reason}；自动重规划已达上限（${KEYFRAME_TEXT_REPLAN_LIMIT} 次），请接受当前提示词或人工修改` };
      updatePipeline(row, { state: { ...state, keyframeBlocks: nextBlocks }, message: "关键帧自动重规划已达上限，等待人工接受或修改提示词" });
    }
    return false;
  }
  const shot = getShot(target.shotId);
  if (!shot) return false;
  const prepared = prepareShotPromptRequest(shot.id, "keyframe");
  const safety = target.category === IMAGE_SAFETY_CATEGORY;
  const attemptNumber = (safety ? safetyAttempts[shot.id]?.attempts ?? 0 : attempts[shot.id]?.attempts ?? 0) + 1;
  const recordFailure = (error: { code: string; message: string; retryable?: boolean }) => {
    // No creative output exists yet. Configuration/dependency failures must not use up
    // the two creative revisions merely because the scheduler visited this shot twice.
    const key = `replan-start:${shot.id}`;
    const issue = planRecoveryIssue({ key, runId: row.run_id, inputVersion: target.inputSignature,
      ...error }, state.recoveryIssues?.[key]);
    updatePipeline(row, { state: { ...state, activeRecoveryKey: key,
      recoveryIssues: { ...state.recoveryIssues, [key]: issue } },
      message: `${shot.code} 自动重规划尚未启动：${error.message}；保留质量闸门，未消耗内容修正次数` });
  };
  if (!prepared.ok) { recordFailure(prepared.error); return true; }
  const neighbours = listShots(shot.episodeId).filter((candidate) => Math.abs(candidate.ord - shot.ord) === 1);
  const request = safety ? [prepared.request.prompt,
    safetyAdaptationInstructions(),
    `# 模型实际拒绝记录（只作诊断，不得放入新画面）\n${target.reason}`,
    `# 原先四格（只作改编对照，禁止照抄）\n${JSON.stringify(shot.keyframePanels)}`,
    `# 前后镜状态（已优选的画面不能擅自推翻）\n${neighbours.map((candidate) => `${candidate.code}：${candidate.prompt}；已优选图=${Boolean(usableSelectedAsset(candidate.id, "image"))}；四格=${JSON.stringify(candidate.keyframePanels)}`).join("\n")}`,
  ].join("\n\n") : [prepared.request.prompt,
    "# 关键帧硬门禁自动修复（必须真正改变四格内容、机位或状态安排）",
    `${target.shotCode} 上一版已被否决：${structuredRepairContext(target.repairEvidence) || (state.assetDiscoveryReports?.[shot.id]?.report.decision === "rewrite-prompt" ? target.reason : keyframeRemediationEvidence(shot.id, target.reason))}`,
    attempts[shot.id]?.lastError ? `# 上次重规划未通过的原因（必须修复）\n${attempts[shot.id]!.lastError}` : "",
    state.assetDiscoveryReports?.[shot.id]?.report.decision === "rewrite-prompt"
      ? `# 缺资产复核改判（不要迎合错误提示词补资产）\n${state.assetDiscoveryReports[shot.id]!.report.reason}` : "",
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
  if (!created.ok) { recordFailure(created.error); return true; }
  if (safety) safetyAttempts[shot.id] = { attempts: attemptNumber };
  else attempts[shot.id] = { inputSignature: target.inputSignature, attempts: attemptNumber };
  updatePipeline(row, { activeJobId: created.job.id, state: { ...clearActiveState(row, state), keyframeRemediationAttempts: attempts, keyframeSafetyAttempts: safetyAttempts,
    keyframeRemediationJob: { shotId: shot.id, inputSignature: target.inputSignature, jobId: created.job.id, ...(safety ? { kind: "safety" as const } : {}) } },
  message: `${shot.code} 正在进行第 ${safety ? attemptNumber : attemptNumber - (currentKeyframeRound(state, shot.id)?.replanBaseline ?? 0)} 次${safety ? "非直接伤害镜头改编" : "自动机位/状态重规划"}；通过核验后继续生图` });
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

type PipelineJob = {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  progress?: number | null;
  output?: { assetId?: string | null } | null;
  error?: { code?: string; message?: string; retryable?: boolean } | null;
};

/** A remote submission is a paid side effect. A local timeout does not prove that Jimeng failed. */
export function submittedJimengJobWithoutVideo(shotId: string): string | undefined {
  if (usableSelectedAsset(shotId, "video")) return undefined;
  const repair = dependencyRepairForShot(shotId);
  const supersededJobId = repair?.sourceVideoJobId;
  const repairStartedAt = repair?.status === "repairing" ? Date.parse(repair.startedAt) : NaN;
  const regeneration = videoRegenerationForShot(shotId);
  const regenerationStartedAt = regeneration ? Date.parse(regeneration.startedAt) : NaN;
  const retryAfter = shotCheckpointResumeAt(shotId);
  const jobs = all<{ id: string; created_at: string; status: string }>(
    "SELECT id,created_at,status FROM jobs WHERE target_type='shot' AND target_id=? AND capability='video' ORDER BY created_at DESC, rowid DESC",
    shotId,
  );
  return jobs.find(({ id, created_at, status }) => id !== supersededJobId
    && (!Number.isFinite(repairStartedAt) || Date.parse(created_at) >= repairStartedAt)
    && (!Number.isFinite(regenerationStartedAt) || Date.parse(created_at) >= regenerationStartedAt)
    && !(status === "failed" && Number.isFinite(retryAfter) && Date.parse(created_at) <= retryAfter)
    && Boolean(getJimengBrowserTask(id)?.submittedAt))?.id;
}

/** An explicit human preference can retain the original video after a source
 * keyframe repair. Automatic collection must never make that decision. Keep the
 * failed review/paid receipts/budgets intact; retire only this repair checkpoint. */
export function selectManualPipelineVideo(shotId: string, assetId: string): boolean {
  const shot = getShot(shotId);
  if (!shot || getAsset(assetId)?.kind !== "video") return false;
  const issue = videoCandidateIssue(shot, assetId);
  if (issue) throw new PipelineApiError("VIDEO_RESULT_UNRESOLVED", issue);
  const parent = rowForEpisode(shot.episodeId);
  const child = parent && shotRows(parent).find(node => node.scope_shot_id === shotId);
  const state = child && pipelineState(child);
  const repair = state?.dependencyKeyframeRepair;
  if (child && repair?.status === "repairing" && get<{ id: string }>(
    "SELECT id FROM jobs WHERE target_type='shot' AND target_id=? AND status IN ('queued','running') LIMIT 1", shotId))
    throw new PipelineApiError("PIPELINE_CHECKPOINT_BUSY", "本镜原任务仍在执行，请待原任务结束后确认优选；不会重复制作");
  if (!selectAsset(shotId, assetId)) return false;
  // A user choosing a video answers the "usable preferred video missing"
  // checkpoint. In a production run every shot is required even if an older
  // EDL marked it manually excluded (the new 2.6 regeneration reuses that
  // EDL). Re-include it at its authored shot position, then wake the parent
  // from ASSEMBLY_SHOTS_MISSING without changing the stored execution mode.
  if (parent?.status === "attention" && parent.stage === "create-assembly" && parent.error_json) {
    const error = fromJson<{ code?: string }>(parent.error_json, {});
    if (error.code === "ASSEMBLY_SHOTS_MISSING" && !pipelineLaneById.has(parent.id)) {
      const shots = listShots(shot.episodeId);
      if (shots.every(candidate => usableSelectedAsset(candidate.id, "video"))) {
        const assemblyRow = get<{ id: string }>(
          "SELECT id FROM assemblies WHERE episode_id=? ORDER BY updated_at DESC LIMIT 1", shot.episodeId);
        if (assemblyRow && getAssembly(assemblyRow.id)?.excludedShotIds?.includes(shotId)) {
          const restored = reincludeSelectedShotInAssembly(assemblyRow.id, shotId,
            `${shot.code} 人工优选后重新纳入总装`);
          if (!restored.ok) throw new PipelineApiError("ASSEMBLY_REINCLUDE_FAILED", restored.error);
        }
        updatePipeline(parent, { status: "running", activeJobId: null, error: null, finishedAt: null,
          message: `${shot.code} 已由人工优选并纳入完整总装，自动继续` });
      }
    }
  }
  if (parent && parent.status !== "cancelled" && child && child.status !== "cancelled" && state && repair?.status === "repairing") {
    const at = nowIso();
    const next = clearActiveState(child, state);
    next.dependencyKeyframeRepair = { ...repair, status: "resolved", finishedAt: at,
      resolution: { kind: "manual-video-selection", assetId, selectedAt: at } };
    const complete = child.status === "running" || child.status === "attention";
    updatePipeline(child, { state: next, activeJobId: null, error: null,
      ...(complete ? { status: "completed", stage: "create-assembly", progress: BASE_PROGRESS["create-assembly"], finishedAt: at } : {}),
      message: `${shot.code} 人工确认现有视频优选，保留旧审核及原修复预算；后续按当前视频继续` }, parent.status);
  }
  return true;
}

/** Repair old premature attention states automatically, but never a user pause/cancellation. */
function recoverVideoAttention(): void {
  const rows = all<PipelineRow>(`SELECT * FROM episode_pipelines WHERE status='attention'
    AND stage='generate-videos' AND json_extract(error_json,'$.code')='JIMENG_SUBMITTED_RESULT_UNRESOLVED'
    ORDER BY updated_at ASC LIMIT 40`);
  for (const row of rows) {
    if (pipelineLaneById.has(row.id)) continue;
    const state = pipelineState(row);
    if (state.shotSchedulerVersion) continue; // Per-shot version changes own recovery after migration.
    const shot = listShots(row.episode_id).find((candidate) => !skippedTargetIds(state).has(candidate.id)
      && !usableSelectedAsset(candidate.id, "video") && submittedJimengJobWithoutVideo(candidate.id));
    if (!shot) continue;
    const jobId = existingVideoJob(shot.id) ?? submittedJimengJobWithoutVideo(shot.id)!;
    const result = reconcileVideoResult(shot, jobId, state.videoRecovery);
    if (result.status === "blocked") {
      if (result.code) updatePipeline(row, { message: result.message,
        error: { code: result.code, message: result.message } });
      continue;
    }
    updatePipeline(row, { status: "running", activeJobId: jobId,
      state: { ...state, activeAction: "video", activeTargetId: shot.id,
        ...(result.status === "waiting" ? { videoRecovery: result.checkpoint } : {}) },
      message: `${shot.code} 原任务结果已自动接回，继续回收与优选`, error: null });
  }
}

async function automaticallySelectVideo(baseUrl: string, row: PipelineRow, shot: Shot, assetId: string): Promise<void> {
  if (dependencyRepairForShot(shot.id)?.sourceVideoId === assetId)
    throw new PipelineApiError("VIDEO_REPAIR_SOURCE_SUPERSEDED", `${shot.code} 原视频仍处于前镜修复隔离，不能用自动回收确认旧片`);
  const issue = videoCandidateIssue(shot, assetId);
  if (issue) throw new PipelineApiError("VIDEO_RESULT_UNRESOLVED", `${shot.code}：${issue}`);
  const latest = reloadPipeline(row);
  if (!latest || latest.status !== "running" || latest.run_id !== row.run_id) return;
  updatePipeline(latest, { state: { ...pipelineState(latest), activeAction: "video", activeTargetId: shot.id,
    pendingVideoIdentityQcAssetId: assetId } });
  try {
    await apiCall(baseUrl, "POST", `/api/shots/${shot.id}/assets/${assetId}/select`);
  } catch (error) {
    if (error instanceof PipelineApiError && error.code === "ASSET_REJECTED") throw error;
    // Selection is a local write against the original file, never a generation retry.
    // Preserve the underlying failure classification instead of losing network errors
    // in a generic wrapper that used to stop after three attempts.
    throw new PipelineApiError("VIDEO_RESULT_SELECTION_FAILED", error instanceof PipelineApiError
      ? `${error.code}：${error.message}` : String(error),
      error instanceof PipelineApiError && isTransientTechnicalFailure(error.code, error.retryable));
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
    const browserTask = getJimengBrowserTask(job.id);
    const platformFailure = jimengPlatformFailure(browserTask);
    if (platformFailure) throw new PipelineApiError(platformFailure.code, platformFailure.message, false);
    if (browserTask?.submittedAt) {
      throw new PipelineApiError("JIMENG_SUBMITTED_RESULT_UNRESOLVED",
        `即梦任务 ${job.id} 已提交，回收失败不代表生成失败。请只读核对网页结果并回收原文件；禁止自动重投。${job.error?.message ? `详情：${job.error.message}` : ""}`);
    }
    const safetyRefusal = ["CODEX_IMAGE_FILE_MISSING", "CODEX_IMAGE_RUN_FAILED"].includes(job.error?.code ?? "")
      && isSelfHarmExecutionImageRefusal(job.error?.message ?? "");
    throw new PipelineApiError(safetyRefusal ? "IMAGE_SAFETY_REFUSED" : job.error?.code ?? "PIPELINE_JOB_FAILED", job.error?.message ?? "后台任务失败",
      safetyRefusal ? undefined : job.error?.retryable);
  }
}

function dependencyRepairForShot(shotId: string): PipelineState["dependencyKeyframeRepair"] {
  const row = get<{ state_json: string }>(`SELECT c.state_json FROM episode_shot_pipelines c
    JOIN episode_pipelines p ON p.id=c.parent_pipeline_id AND p.run_id=c.run_id
    WHERE c.scope_shot_id=? AND json_extract(c.state_json,'$.dependencyKeyframeRepair.status')='repairing'`, shotId);
  return row ? pipelineState(row as PipelineRow).dependencyKeyframeRepair : undefined;
}

/** A whole-episode video-model regeneration also supersedes every old video
 * job for the shot before the recorded start time, including legacy episodes
 * whose child rows belong to older runs (or have no child rows at all). */
export function videoRegenerationForShot(shotId: string): PipelineState["videoRegeneration"] {
  const row = get<{ state_json: string }>(
    "SELECT p.state_json FROM episode_pipelines p JOIN shots s ON s.episode_id=p.episode_id WHERE s.id=?", shotId);
  return row ? fromJson<PipelineState>(row.state_json, {}).videoRegeneration : undefined;
}

/** After an explicit single-shot resume, older failed video receipts must not
 * be reconnected as the "current" attempt forever. */
function shotCheckpointResumeAt(shotId: string): number {
  const row = get<{ state_json: string }>(
    `SELECT c.state_json FROM episode_shot_pipelines c
       JOIN episode_pipelines p ON p.id=c.parent_pipeline_id AND p.run_id=c.run_id
      WHERE c.scope_shot_id=? ORDER BY c.updated_at DESC LIMIT 1`, shotId);
  const resumedAt = fromJson<{ shotCheckpointResume?: { resumedAt?: string } }>(row?.state_json ?? "{}", {})
    .shotCheckpointResume?.resumedAt;
  const parsed = resumedAt ? Date.parse(resumedAt) : NaN;
  return Number.isFinite(parsed) ? parsed : NaN;
}

/** The special selected-keyframe-only gate applies only while the whole-episode
 * regeneration pipeline is still active. Completed runs keep videoRegeneration
 * for old-job isolation, but ordinary later generations must use normal review. */
export function activeVideoRegenerationForShot(shotId: string): PipelineState["videoRegeneration"] {
  const row = get<{ status: string; state_json: string }>(
    "SELECT p.status,p.state_json FROM episode_pipelines p JOIN shots s ON s.episode_id=p.episode_id WHERE s.id=?", shotId);
  if (!row || !["running", "attention"].includes(row.status)) return undefined;
  const regeneration = fromJson<PipelineState>(row.state_json, {}).videoRegeneration;
  return regeneration?.shotIds?.includes(shotId) ? regeneration : undefined;
}

function existingVideoJob(shotId: string): string | undefined {
  const repair = dependencyRepairForShot(shotId);
  const id = findExistingVideoJob(shotId, repair?.sourceVideoJobId);
  if (!id) return id;
  const job = get<{ created_at: string; status: string }>("SELECT created_at,status FROM jobs WHERE id=?", id);
  if (job && repair?.status === "repairing" && Date.parse(job.created_at) < Date.parse(repair.startedAt)) return undefined;
  const regeneration = videoRegenerationForShot(shotId);
  if (job && regeneration && Date.parse(job.created_at) < Date.parse(regeneration.startedAt)) return undefined;
  const retryAfter = shotCheckpointResumeAt(shotId);
  if (job?.status === "failed" && Number.isFinite(retryAfter) && Date.parse(job.created_at) <= retryAfter) return undefined;
  return id;
}

/** Special whole-episode video regeneration: a selected keyframe board is enough.
 * Do not let stale/failed automatic QC or a missing manual special approval block it. */
function selectedKeyframeForVideoRegeneration(shotId: string) {
  const asset = selectedAssets(shotId, "image");
  return asset && asset.path && existsSync(asset.path) ? asset : undefined;
}

function usableSelectedAsset(shotId: string, kind: "image" | "video") {
  const asset = selectedAssets(shotId, kind);
  if (asset && kind === "video") {
    const repair = dependencyRepairForShot(shotId);
    // Retain the old paid result as a fallback, but do not count it as repaired
    // or collect its completed job again while making a corrected replacement.
    if (repair && (asset.id === repair.sourceVideoId || !usableSelectedAsset(shotId, "image"))) return undefined;
  }
  const qc = asset && kind === "image" ? getKeyframeImageQc(asset.id) : null;
  if (qc && ["failed", "error", "stale"].includes(qc.status) && !keyframeQcAccepted(qc)) return undefined;
  return asset && asset.path && existsSync(asset.path) ? asset : undefined;
}

/** 自动总装前先把每个分镜的最新视频结果采集为优选：有在途视频任务就先等它结束，
 * 最新已产出且未被驳回的视频自动设为优选，避免总装使用上一版旧片。 */
function collectLatestShotVideosForAssembly(shots: Shot[]): { pending: Shot[]; collected: number; ready: boolean } {
  const pending: Shot[] = [];
  let collected = 0;
  let ready = true;
  for (const shot of shots) {
    const active = get<{ id: string }>(
      "SELECT id FROM jobs WHERE target_type='shot' AND target_id=? AND capability='video' AND status IN ('queued','running') ORDER BY created_at DESC, rowid DESC LIMIT 1",
      shot.id);
    if (active) { pending.push(shot); ready = false; continue; }
    const latest = get<{ id: string }>(
      `SELECT a.id FROM assets a WHERE a.shot_id=? AND a.kind='video'
         AND NOT EXISTS (SELECT 1 FROM asset_rejections r WHERE r.target_id=a.shot_id AND r.asset_id=a.id AND r.resolved=0)
       ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`, shot.id);
    if (!latest) { ready = false; continue; }
    if (dependencyRepairForShot(shot.id)?.sourceVideoId === latest.id) { ready = false; continue; }
    const current = selectedAssets(shot.id, "video");
    if (current?.id === latest.id) continue;
    if (!selectAsset(shot.id, latest.id)) { ready = false; continue; }
    collected += 1;
  }
  return { pending, collected, ready };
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
          const currentRenders = assembly!.renders.filter((render) =>
            masterRenderVersionMatches(assemblyRow.id, render)
          );
          // Even a stale active attempt must settle before a replacement can own the resources.
          const activeRender = assembly!.renders.find((render) => render.status === "queued" || render.status === "running");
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
  if (reconcileAutomaticPlanningContinuations(row.episode_id, "original-stage")) return;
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
    if (reconcileAutomaticPlanningContinuations(row.episode_id, "original-stage")) return;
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
    setActiveJob(row, activeJobIdFrom(queued), "resplit", row.episode_id, `本机智能体正在按正式对白优先规则拆分${episode?.code ?? "本集"}`);
    return;
  }
  const task = await apiCall<any>(baseUrl, "POST", `/api/episodes/${row.episode_id}/resplit/codex/${row.active_job_id}`);
  if (reconcileAutomaticPlanningContinuations(row.episode_id, "original-stage")) return;
  if (task.status === "queued" || task.status === "running") {
    updatePipeline(row, { message: task.status === "queued" ? "正式拆镜任务排队中" : "正在生成正式拆镜方案" });
    return;
  }
  if (task.status === "retrying") {
    setActiveJob(row, activeJobIdFrom(task), "resplit", row.episode_id, task.note ?? "拆镜首轮未通过校验，正在自动修正");
    return;
  }
  if (task.status !== "succeeded" || !task.plan) {
    throw new PipelineApiError(task.error?.code ?? "RESPLIT_FAILED", [task.error?.message ?? "拆镜没有返回可用方案",
      ...(Array.isArray(task.error?.detail) ? task.error.detail.slice(0, 20) : [])].join("；"), task.error?.retryable);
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
  try { await tickMountCurrent(baseUrl, row, config); }
  catch (error) {
    if (!(error instanceof PipelineApiError) || error.code !== "MOUNTING_INPUT_CHANGED") throw error;
    updatePipeline(row, { activeJobId: null, state: clearActiveState(row, pipelineState(row)),
      message: "确认分镜已变化，旧挂载方案未写入；下一轮重新分析最新分镜，不重做已有资产" });
  }
}

async function tickMountCurrent(baseUrl: string, row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  if (reconcileAutomaticPlanningContinuations(row.episode_id, "original-stage")) return;
  const mode = assertPipelineTextRoute(config);
  if (mode === "deepseek") {
    const preview = await apiCall<{ plan: unknown }>(baseUrl, "POST", `/api/episodes/${row.episode_id}/mount-assets/preview`, {
      profileId: config.textProfileId,
    }, { timeoutMs: 15 * 60 * 1000 });
    if (reconcileAutomaticPlanningContinuations(row.episode_id, "original-stage")) return;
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
    setActiveJob(row, activeJobIdFrom(queued), "mount-assets", row.episode_id, "本机智能体正在逐镜分析人物、场景和道具");
    return;
  }
  const task = await apiCall<any>(baseUrl, "POST", `/api/episodes/${row.episode_id}/mount-assets/codex/${row.active_job_id}`);
  if (reconcileAutomaticPlanningContinuations(row.episode_id, "original-stage")) return;
  if (task.status === "queued" || task.status === "running") {
    updatePipeline(row, { message: task.status === "queued" ? "资产挂载分析排队中" : "正在核对资产库与分镜实体" });
    return;
  }
  if (task.status === "retrying") {
    setActiveJob(row, activeJobIdFrom(task), "mount-assets", row.episode_id, task.note ?? "资产分析首轮未通过校验，正在自动修正");
    return;
  }
  if (task.status !== "succeeded" || !task.plan) {
    throw new PipelineApiError(task.error?.code ?? "MOUNT_FAILED", task.error?.message ?? "资产分析没有返回可用方案", task.error?.retryable);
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
/** Keyframe-total-image QC uses DeepSeek in Gemini-pure mode; other visual/text reviews are unchanged. */
function keyframeReviewProfileFor(config: EpisodePipelineConfig): string {
  return keyframeReviewProfileIdForMode(config.automationMode ?? "codex", reviewProfileFor(config, true));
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
  const manualConflict = manualAssetRefConflict(shot.id);
  if (manualConflict) return manualConflict;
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
      .filter((name) => name.length >= 2 && hasVisibleCharacterMention(name, source)
        && !characterItems.some(item => item.entityName === name && isShotAssetRefExcluded(shot.id, item))),
  )];
  const readyApproved = (item: (typeof characterItems)[number]) => {
    if (item.status !== "approved" || !item.approvedAssetId) return false;
    const asset = listAssetsByItem(item.id).find((candidate) => candidate.id === item.approvedAssetId);
    return Boolean(asset?.path && existsSync(asset.path));
  };
  // 无挂载的配角仍补同版本正式配对；已有显式选择时仅补缺少的类型，
  // 不因库中同版本配套而追加另一套造型。别名按登记身份判断，草稿由上方拦截。
  for (const name of knownNames) {
    const namedItems = characterItems.filter((item) => item.entityName === name);
    const matchesName = (item: (typeof characterItems)[number]) => namedItems.some(named => sameCharacter(item, named));
    const directMounted = mountedCharacterItems.filter(matchesName);
    const coveredByComposite = mountedCharacterItems.some((item) => item.entityName !== name &&
      [item.entityName, item.title].some((value) => String(value ?? "").includes(name)));
    if (coveredByComposite && directMounted.length === 0) continue;
    const types = ["identity-face", "stage-outfit"] as const;
    if (types.every(type => directMounted.some(item => item.itemType === type))) continue;
    const variants = [...new Set(characterItems.filter((item) => item.entityName === name).map((item) => item.variant))]
      .sort((a, b) => (directMounted.some((item) => item.variant === a) ? -1 : 0)
        - (directMounted.some((item) => item.variant === b) ? -1 : 0)
        || (a === "A" ? -1 : 0) - (b === "A" ? -1 : 0)
        || a.localeCompare(b));
    const pair = directMounted.length ? types.flatMap(type => {
      if (directMounted.some(item => item.itemType === type)) return [];
      const candidate = characterItems.filter(item => matchesName(item) && item.itemType === type && readyApproved(item))
        .sort((a, b) => Number(!directMounted.some(item => item.variant === a.variant))
          - Number(!directMounted.some(item => item.variant === b.variant)) || a.seq - b.seq)[0];
      return candidate ? [candidate] : [];
    }) : variants.map((variant) => {
      const candidates = characterItems.filter((item) => item.entityName === name && item.variant === variant && readyApproved(item));
      return [candidates.find((item) => item.itemType === "identity-face"), candidates.find((item) => item.itemType === "stage-outfit")];
    }).find((items) => items.every(Boolean));
    if (!pair) continue;
    for (const item of pair) {
      if (!item || isShotAssetRefExcluded(shot.id, item) || refs.some((ref) => ref.itemId === item.id)) continue;
      const attached = addShotAssetRef({ shotId: shot.id, itemId: item.id });
      if (!attached.ok && attached.error.code !== "REF_EXISTS") return `人物「${name}」自动补挂失败：${attached.error.message}`;
      mountedCharacterItems.push(item);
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

/** A missing reference is work for automation, even when its narrative name
 * first needs the existing independent inventory/audit. Never conflate a name
 * check with a human refusal or an already rejected image. */
function mountedDependencyAction(shot: Shot): "ready" | "prepare" | "inventory" | "unavailable" | "continuity" {
  const missing = listShotAssetRefs(shot.id).filter(ref => !ref.ready || !ref.resolvedPath || !existsSync(ref.resolvedPath));
  if (!missing.length) return "ready";
  const episode = getEpisode(shot.episodeId);
  if (!episode || missing.some(ref => {
    const item = getAssetItem(ref.itemId);
    return !item || item.status === "archived" || (item.dramaId && item.dramaId !== episode.dramaId);
  })) return "unavailable";
  if (inspectPropContinuity(shot.id).length) return "continuity";
  return missing.some(ref => propAssetPreparationIssue(ref.itemId, new Set([shot.id]))) ? "inventory" : "prepare";
}

function routeMountedDependency(row: PipelineRow, config: EpisodePipelineConfig, shot: Shot): boolean {
  if (row.active_job_id || pipelineState(row).assetDiscovery) return false;
  const action = mountedDependencyAction(shot);
  if (action === "prepare") {
    returnToAssetPreparation(row, shot, repairableMountedAssets(shot));
    return true;
  }
  if (action === "inventory") {
    startRuntimeAssetDiscovery(row, config, shot, MOUNTED_DEPENDENCY_TRIGGER,
      assetCoverageBasis(shot.id) === "current" ? "mounted" : "inventory");
    return true;
  }
  if (action === "unavailable") throw new PipelineApiError("ASSET_REFERENCE_UNAVAILABLE",
    `${shot.code} 挂载含已作废、已删除或跨剧资产；原成果保留，需要修正实际引用，不能恢复作废资产`, false);
  return false;
}

function completedMountedDependencyState(row: PipelineRow, state: PipelineState): PipelineState {
  if (!pipelineShots(row).every(shot => mountedDependencyAction(shot) === "ready")) return state;
  return { ...state, recoveryIssues: Object.fromEntries(Object.entries(state.recoveryIssues ?? {}).map(([key, issue]) => [key,
    issue.runId === row.run_id && issue.category === "dependency" && issue.status !== "resolved"
      && ["KEYFRAME_ASSET_COVERAGE_BLOCKED", "PROP_STORY_INTRODUCTION_UNCONFIRMED"].includes(issue.code)
      ? { ...issue, status: "resolved", resolvedAt: nowIso(), nextCheckAt: undefined, resolutionEvidence: "approved-asset-present" }
      : issue])) };
}

function returnToAssetPreparation(row: PipelineRow, shot: Shot, itemIds: string[]): void {
  const state = pipelineState(row);
  const phases = { ...state.assetPhases };
  for (const id of itemIds) delete phases[id];
  updatePipeline(row, { stage: "prepare-assets",
    activeJobId: null, error: null,
    state: { ...clearActiveState(row, state), assetPhases: phases,
      assetRepair: { returnStage: row.stage as NonNullable<PipelineState["assetRepair"]>["returnStage"], shotId: shot.id, itemIds, requestedAt: nowIso() } },
    message: `${shot.code} 检测到 ${itemIds.length} 个已挂载资产未就绪，自动返回设定、候选生成和审核批准；补齐后继续原检查点，不提交本镜付费任务。` });
}

function startMountedIdentityInventory(row: PipelineRow, config: EpisodePipelineConfig, shots: Shot[]): boolean {
  if (row.active_job_id || pipelineState(row).assetDiscovery) return false;
  const shot = shots.find(candidate => !hasInFlightKeyframeWork(candidate.id)
    && assetCoverageBasis(candidate.id) !== "current" && mountedIdentityInventoryNeeded(candidate.id));
  if (!shot) return false;
  startRuntimeAssetDiscovery(row, config, shot, "同类型已有挂载与未使用自动草稿并存，先完整清点身份再准备图片；不按名称相似自动合并", "inventory");
  return true;
}

const MOUNTED_DEPENDENCY_TRIGGER = "已挂载参考未就绪且剧情称呼待核，自动核验本镜出场对应；通过后准备原资产并继续原检查点";
function mountedStoryTargets(shot: Shot): string[] {
  return [...new Set(listShotAssetRefs(shot.id).filter(ref =>
    propAssetPreparationIssue(ref.itemId, new Set([shot.id]))?.code === "PROP_STORY_INTRODUCTION_UNCONFIRMED")
    .map(ref => ref.itemId))].sort();
}
/** The previous dependency route accidentally expanded a valid inventory into
 * a new whole-shot plan. Correct only that owned, settled machine checkpoint. */
function mountedScopeRepairJobId(row: PipelineRow): string | undefined {
  const pending = pipelineState(row).assetDiscovery;
  if (!pending || pending.input.purpose !== "inventory" || pending.input.trigger !== MOUNTED_DEPENDENCY_TRIGGER
    || pending.proposal || pending.reconciliation || pending.appearance
    || !["prepare-assets", "write-keyframe-prompts", "generate-keyframes", "write-video-prompts", "generate-videos"].includes(row.stage)) return;
  const jobId = row.active_job_id ?? pending.invalidJobId ?? pending.outputRepair?.sourceJobId;
  const shot = getShot(pending.input.shotId), execution = jobId ? getJobExecution(jobId) : undefined;
  if (!shot || !execution || execution.job.status !== "succeeded" || execution.job.capability !== "text"
    || execution.job.targetType !== "shot" || execution.job.targetId !== shot.id
    || assetCoverageBasis(shot.id) !== "current" || inspectPropContinuity(shot.id).length
    || !mountedStoryTargets(shot).length) return;
  if (!row.active_job_id && get<{ n: number }>(`SELECT COUNT(*) n FROM jobs WHERE target_type='shot' AND target_id=?
    AND capability='text' AND status IN ('queued','running') AND json_extract(input_json,'$.options.pipelineOwner.pipelineId')=?
    AND json_extract(input_json,'$.options.pipelineOwner.runId')=?`, shot.id, row.parent_pipeline_id ?? row.id, row.run_id)?.n) return;
  const owner = execution.request.options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
  const current = assetDiscoveryInput(shot.id, pending.input.trigger, pending.input.purpose);
  return owner?.pipelineId === (row.parent_pipeline_id ?? row.id) && owner.runId === row.run_id
    && owner.shotNodeId === (row.scope_shot_id ? row.id : undefined)
    && current.inputSignature === pending.input.inputSignature
    && Boolean(assetDiscoveryReceiptInput(execution.request, current)) ? jobId : undefined;
}

/** An original mixed inventory is now expressible without inventing an alias.
 * Reparse its owned settled receipt once, then require the separate identity audit.
 * No replacement inventory, budget reset or paid generation is authorized here. */
function mountedInventoryRepairJobId(row: PipelineRow): string | undefined {
  const state=pipelineState(row),pending=state.assetDiscovery,config=pipelineConfig(row);
  if(row.status!=="attention" || config.executionMode!=="end-to-end" || config.runScope!=="production"
    || !["prepare-assets","write-keyframe-prompts","generate-keyframes","write-video-prompts","generate-videos"].includes(row.stage)
    || fromJson<{code?:string}>(row.error_json,{}).code!=="ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED"
    || !pending || pending.input.purpose!=="inventory" || pending.proposal || pending.reconciliation || pending.appearance) return;
  const jobId=row.active_job_id??pending.invalidJobId;
  if(!jobId || state.assetDiscoveryInventoryRecovery?.fromJobId===jobId
    || state.assetDiscoveryInventoryRecovery?.latestJobId===jobId) return;
  const execution=getJobExecution(jobId),shot=getShot(pending.input.shotId);
  if(!execution || !shot || execution.job.status!=="succeeded" || execution.job.capability!=="text"
    || execution.job.targetType!=="shot" || execution.job.targetId!==shot.id || inspectPropContinuity(shot.id).length
    || hasInFlightKeyframeWork(shot.id) || existingVideoJob(shot.id) || usableSelectedAsset(shot.id,"video")) return;
  const owner=execution.request.options?.pipelineOwner as {pipelineId?:string;runId?:string;shotNodeId?:string}|undefined;
  if(owner?.pipelineId!==(row.parent_pipeline_id??row.id) || owner.runId!==row.run_id
    || owner.shotNodeId!==(row.scope_shot_id?row.id:undefined)) return;
  const current=assetDiscoveryInput(shot.id,pending.input.trigger,"inventory");
  if(current.inputSignature!==pending.input.inputSignature || !assetDiscoveryReceiptInput(execution.request,current)) return;
  if(get<{n:number}>(`SELECT COUNT(*) n FROM jobs WHERE target_type='shot' AND target_id=? AND capability='text'
    AND status IN ('queued','running') AND json_extract(input_json,'$.options.pipelineOwner.pipelineId')=?
    AND json_extract(input_json,'$.options.pipelineOwner.runId')=?`,shot.id,owner.pipelineId,row.run_id)?.n) return;
  // Walk only the sealed bounded repair chain. An earlier report can become
  // expressible after a decoder fix while a later repair added an invalid binding.
  // A valid negative/latest recommendation, foreign owner or altered source ends
  // the search; no unrelated historical report or new model call is substituted.
  let candidate=execution;
  const visited=new Set<string>();
  for(let depth=0;depth<=(continuousRepairEnabled()?Number.MAX_SAFE_INTEGER:MAX_ASSET_OUTPUT_REPAIRS);depth++) {
    if(visited.has(candidate.job.id)) return;visited.add(candidate.job.id);
    const candidateOwner=candidate.request.options?.pipelineOwner as typeof owner;
    if(candidate.job.status!=="succeeded" || candidate.job.capability!=="text" || candidate.job.targetType!=="shot"
      || candidate.job.targetId!==shot.id || candidateOwner?.pipelineId!==owner.pipelineId || candidateOwner.runId!==row.run_id
      || candidateOwner.shotNodeId!==owner.shotNodeId || !assetDiscoveryReceiptInput(candidate.request,current)) return;
    try {
      const report=parseDiscoveryWithRepair(candidate.job.output?.kind==="text"?candidate.job.output.text??"":"",current,true);
      if(!["mount","covered"].includes(report.decision)) return;
      if(needsMountedEvidenceAudit(current,report)) mountedEvidenceAuditRequest(current,report);
      else if(report.bindings?.length) sceneBindingAuditRequest(current.scene!,report.bindings);
      else return;
      return candidate.job.id;
    } catch {
      const repair=candidate.request.options?.assetDiscoveryOutputRepair as AssetOutputRepair|undefined;
      if(!repair || repair.inputSignature!==current.inputSignature || !assetOutputBaseRequest(candidate.request)) return;
      const prior=getJobExecution(repair.sourceJobId);
      if(!prior || prior.job.createdAt>candidate.job.createdAt) return;
      try {
        if(assetOutputDiagnostic(prior.request,current.inputSignature,prior.job.id,"验证原修复链","").baseRequestHash!==repair.baseRequestHash) return;
      } catch {return;}
      candidate=prior;
    }
  }
}

/** Reopen one owned pre-v3 machine audit with genuinely new adjacent source
 * context. The old negative receipt, budgets and checkpoints remain untouched;
 * the new independent audit can still deny. A v3 denial is never retried here. */
function mountedAdjacentRepairJobId(row: PipelineRow): string | undefined {
  const state=pipelineState(row),pending=state.assetDiscovery,config=pipelineConfig(row);
  if(row.status!=="attention" || config.executionMode!=="end-to-end" || config.runScope!=="production"
    || !["prepare-assets","write-keyframe-prompts","generate-keyframes","write-video-prompts","generate-videos"].includes(row.stage)
    || fromJson<{code?:string}>(row.error_json,{}).code!=="ASSET_DISCOVERY_DECISION"
    || !pending?.proposal || !pending.input.scene || pending.reconciliation || pending.appearance
    || pending.mountedAuditJobId || !row.active_job_id || state.mountedEvidenceScopeUpgrade?.fromJobId===row.active_job_id) return;
  const execution=getJobExecution(row.active_job_id),shot=getShot(pending.input.shotId);
  if(!execution || !shot || execution.job.status!=="succeeded" || execution.job.capability!=="text"
    || execution.job.targetType!=="shot" || execution.job.targetId!==shot.id
    || execution.request.options?.taskRole!=="mounted-asset-evidence-audit"
    || ![1,2].includes(Number(execution.request.options?.mountedEvidenceAuditVersion??1))
    || hasInFlightKeyframeWork(shot.id) || existingVideoJob(shot.id) || usableSelectedAsset(shot.id,"video")) return;
  const owner=execution.request.options?.pipelineOwner as {pipelineId?:string;runId?:string;shotNodeId?:string}|undefined;
  if(owner?.pipelineId!==(row.parent_pipeline_id??row.id) || owner.runId!==row.run_id
    || owner.shotNodeId!==(row.scope_shot_id?row.id:undefined)) return;
  const current=assetDiscoveryInput(shot.id,pending.input.trigger,pending.input.purpose,
    pending.input.formal?.candidate.id,pending.input.formal?.visualAvailable,pending.input.mountedTargetIds);
  if(current.inputSignature!==pending.input.inputSignature || current.scene?.signature!==pending.input.scene.signature
    || !mountedEvidenceAuditReceiptMatches(execution.request,pending.input,pending.proposal)) return;
  try {
    if(parseMountedEvidenceAudit(execution.job.output?.kind==="text"?execution.job.output.text??"":"",
      pending.input,pending.proposal).approved) return;
  } catch {return;}
  return execution.job.id;
}

/** A v3 refusal may have omitted an already audited prop because the immediately
 * preceding shot did not mount it. Reconsider once with genuine earlier-scene
 * receipts. Never replay a v4 denial or authorize new media/asset approval. */
function mountedHistoryRepairInput(row: PipelineRow): AssetDiscoveryInput | undefined {
  const state = pipelineState(row), pending = state.assetDiscovery, config = pipelineConfig(row);
  if (row.status !== "attention" || config.executionMode !== "end-to-end" || config.runScope !== "production"
    || !SHOT_WORK_STAGES.has(row.stage) || fromJson<{ code?: string }>(row.error_json, {}).code !== "ASSET_DISCOVERY_DECISION"
    || !pending?.proposal || pending.input.mountedHistory || pending.reconciliation || pending.appearance
    || pending.mountedAuditJobId || !row.active_job_id) return;
  const execution = getJobExecution(row.active_job_id), shot = getShot(pending.input.shotId);
  const owner = execution?.request.options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
  if (!execution || !shot || shot.episodeId !== row.episode_id || (row.scope_shot_id && row.scope_shot_id !== shot.id)
    || execution.job.status !== "succeeded" || execution.job.capability !== "text" || execution.job.targetType !== "shot"
    || execution.job.targetId !== shot.id || execution.request.options?.mountedEvidenceAuditVersion !== 3
    || owner?.pipelineId !== (row.parent_pipeline_id ?? row.id) || owner.runId !== row.run_id
    || owner.shotNodeId !== (row.scope_shot_id ? row.id : undefined)
    || hasInFlightKeyframeWork(shot.id) || existingVideoJob(shot.id) || usableSelectedAsset(shot.id, "video")
    || !mountedEvidenceAuditReceiptMatches(execution.request, pending.input, pending.proposal)) return;
  const old = assetDiscoveryInput(shot.id, pending.input.trigger, pending.input.purpose,
    pending.input.formal?.candidate.id, pending.input.formal?.visualAvailable, pending.input.mountedTargetIds, false);
  if (old.inputSignature !== pending.input.inputSignature) return;
  const current = assetDiscoveryInput(shot.id, pending.input.trigger, pending.input.purpose,
    pending.input.formal?.candidate.id, pending.input.formal?.visualAvailable, pending.input.mountedTargetIds);
  if (!current.mountedHistory) return;
  try {
    const audit = parseMountedEvidenceAudit(execution.job.output?.kind === "text" ? execution.job.output.text ?? "" : "",
      pending.input, pending.proposal);
    const denied = audit.checks.filter(check => !check.valid), proofs = current.mountedHistory.steps.flatMap(step => step.proofs);
    if (audit.approved || !denied.length || denied.some(check => check.kind !== "prop"
      || !proofs.some(proof => proof.name === check.name && current.mounted?.some(item =>
        item.itemId === proof.itemId && item.kind === "prop" && item.name === check.name)))) return;
    mountedEvidenceAuditRequest(current, pending.proposal);
    return current;
  } catch { return; }
}

/** Close only the original machine refusal after its owned independent
 * approval exists. The wrapper issue also powers the visible human-action hint. */
function resolvedMountedScopeState(row: PipelineRow): PipelineState | undefined {
  const state = pipelineState(row), repair = state.assetDiscoveryScopeRepair;
  if (!Object.values(state.recoveryIssues ?? {}).some(issue => issue.status !== "resolved"
    && ["ASSET_DISCOVERY_INVALID", "ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED", "ASSET_DISCOVERY_JOB_MISSING"].includes(issue.code))) return;
  const shot = row.scope_shot_id ? getShot(row.scope_shot_id) : undefined;
  const auditJobId = repair && shot && row.parent_pipeline_id ? historicalMountedStoryAudit(shot.id, repair.inputSignature,
    { pipelineId: row.parent_pipeline_id, runId: row.run_id, shotNodeId: row.id }) : undefined;
  if (!repair || !shot || !auditJobId) return;
  const execution = getJobExecution(auditJobId);
  const owner = execution?.request.options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
  if (owner?.pipelineId !== row.parent_pipeline_id || owner?.runId !== row.run_id || owner?.shotNodeId !== row.id) return;
  let changed = false;
  const recoveryIssues = Object.fromEntries(Object.entries(state.recoveryIssues ?? {}).map(([key, issue]) => {
    const analysis = issue.code === "ASSET_DISCOVERY_INVALID" && issue.inputVersion === repair.fromInputSignature;
    const wrapper = ["ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED", "ASSET_DISCOVERY_JOB_MISSING"].includes(issue.code)
      && issue.status === "needs_decision" && key.endsWith(`:${shot.id}:blocked`)
      && issue.inputVersion === state.blockedInputSignature
      && Date.parse(issue.updatedAt) <= Date.parse(repair.upgradedAt);
    if (issue.runId !== row.run_id || issue.status === "resolved" || (!analysis && !wrapper)) return [key, issue];
    changed = true;
    return [key, { ...issue, status: "resolved" as const, nextCheckAt: undefined, resolvedAt: nowIso(),
      resolutionEvidence: "original-analysis-recovered" as const, resolutionJobId: auditJobId }];
  }));
  return changed ? { ...state, recoveryIssues } : undefined;
}

function startRuntimeAssetDiscovery(row: PipelineRow, config: EpisodePipelineConfig, shot: Shot, trigger: string, purpose: "repair" | "inventory" | "mounted" = "repair", candidateAssetId?: string, mountedTargetIds?:string[]): void {
  const manualConflict = manualAssetRefConflict(shot.id);
  if (manualConflict) throw new PipelineApiError("REF_MANUALLY_REMOVED", manualConflict, false);
  assertPipelineTextRoute(config);
  const input = assetDiscoveryInput(shot.id, trigger, purpose, candidateAssetId, isLocalTextAdapter(getProfile(config.textProfileId)?.adapter),
    purpose === "mounted" ? mountedTargetIds??mountedStoryTargets(shot) : undefined);
  const lineage = `asset-discovery:${row.run_id}:${shot.id}:`;
  // Permanent idempotency also finds cancelled jobs. A→B→A route changes, or
  // changing a shot away and back, must not reconnect an invalidated request.
  const invalidated = get<{ n: number }>(`SELECT COUNT(*) n FROM jobs WHERE target_id=? AND status='cancelled'
    AND substr(json_extract(input_json,'$.options.idempotencyKey'),1,?)=?`, shot.id, lineage.length, lineage)?.n ?? 0;
  const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: config.textProfileId,
    request: assetDiscoveryRequest(input), idempotencyKey: `${lineage}${input.inputSignature}:${config.textProfileId}:${invalidated}` });
  if (!created.ok) throw new PipelineApiError(created.error.code, created.error.message);
  const execution = getJobExecution(created.job.id);
  const originalInput = execution && assetDiscoveryReceiptInput(execution.request, input);
  if (!originalInput) throw new PipelineApiError("ASSET_DISCOVERY_RECEIPT_MISMATCH", "资产清点原请求与当前确认分镜不匹配；没有重复提交或套用其他结果", false);
  updatePipeline(row, { activeJobId: created.job.id, state: { ...clearActiveState(row, pipelineState(row)),
    activeAction: "asset-discovery", activeTargetId: shot.id, assetDiscovery: { input: originalInput } },
    message: purpose === "mounted" ? `${shot.code} 正在核验原挂载的剧情短称；保留有效清点，不扩大补建或改稿`
      : `${shot.code} 正在按确认剧情重新发现缺失实体并核对已有草稿；先核验来源，不提交分镜付费生成` });
}

function startPropAppearance(row: PipelineRow, config: EpisodePipelineConfig, shots: Shot[]): boolean {
  if (row.active_job_id || pipelineState(row).assetDiscovery) return false;
  const profileId = reviewProfileFor(config, true) ?? config.textProfileId;
  // A text-only adapter cannot inspect a shape reference. Existing visual QC
  // remains in force; never fabricate a visual approval from a text-only call.
  if (!isLocalTextAdapter(getProfile(profileId)?.adapter)) return false;
  for (const shot of shots) {
    if (usableSelectedAsset(shot.id, "image") || usableSelectedAsset(shot.id, "video")
      || propContinuityApproval(shot.id).approved || hasInFlightKeyframeWork(shot.id)) continue;
    const context = propAppearanceContext(shot.id);
    if (!context) continue;
    assertPipelineTextRoute(config);
    const lineage = `prop-appearance:${row.run_id}:${context.signature}:${profileId}:`;
    const cancelled = get<{ n: number }>(`SELECT COUNT(*) n FROM jobs WHERE target_id=? AND status='cancelled'
      AND substr(json_extract(input_json,'$.options.idempotencyKey'),1,?)=?`, shot.id, lineage.length, lineage)?.n ?? 0;
    const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId,
      request: propAppearanceRequest(context), idempotencyKey: `${lineage}${cancelled}` });
    if (!created.ok) throw new PipelineApiError(created.error.code, created.error.message);
    const input = assetDiscoveryInput(shot.id, "已登记为局部使用的原道具被挂到另一场景，核对造型适用性", "inventory");
    updatePipeline(row, { activeJobId: created.job.id, state: { ...clearActiveState(row, pipelineState(row)),
      activeAction: "asset-discovery", activeTargetId: shot.id, assetDiscovery: { input, appearance: { context } } },
      message: `${shot.code} 正在对照原正式造型与当前场景用途；同类造型相容即可复用，不认定为同一物件，不重复生图` });
    return true;
  }
  return false;
}

function tickRuntimeAssetDiscovery(row: PipelineRow): void {
  let state = pipelineState(row);
  let pending = state.assetDiscovery;
  if (!pending) return;
  const shot = getShot(pending.input.shotId);
  const selected = shot && usableSelectedAsset(shot.id, "image");
  const clear = (message: string) => updatePipeline(row, { activeJobId: null,
    state: { ...clearActiveState(row, state), assetDiscovery: undefined }, message });
  const selectedQc = selected && getKeyframeImageQc(selected.id);
  const acceptedFrameSupersedesDiscovery = selected && keyframeQcAccepted(selectedQc || null)
    && (selectedQc?.manualReview?.valid || (!pending.proposal && !pending.reconciliation && !pending.appearance
      && !pending.input.formal && listShotAssetRefs(shot!.id).every(ref => ref.ready)))
    && ["write-keyframe-prompts", "generate-keyframes"].includes(row.stage);
  if (!shot || acceptedFrameSupersedesDiscovery) {
    if (row.active_job_id) cancelQueuedJob(row.active_job_id);
    clear("已有通过质检的优选图或分镜已删除；旧生图前分析不再阻挡现有成果，原报告保留，下游仍核验挂载资产"); return;
  }
  const manualConflict = manualAssetRefConflict(shot.id);
  if (manualConflict) throw new PipelineApiError("REF_MANUALLY_REMOVED", manualConflict, false);
  const currentInput = assetDiscoveryInput(shot.id, pending.input.trigger, pending.input.purpose,
    pending.input.formal?.candidate.id, pending.input.formal?.visualAvailable, pending.input.mountedTargetIds);
  if (currentInput.inputSignature !== pending.input.inputSignature
    || (pending.reconciliation && !mountedReconciliationCurrent(pending.reconciliation.context))
    || (pending.appearance && !propAppearanceCurrent(pending.appearance.context))
    || (pending.appearance && propContinuityApproval(shot.id).approved)) {
    if (row.active_job_id) cancelQueuedJob(row.active_job_id);
    clear("确认分镜或挂载已变化，旧缺口分析不再应用；下一轮按新输入核对"); return;
  }
  const execution = row.active_job_id ? getJobExecution(row.active_job_id) : undefined;
  if (!execution) throw new PipelineApiError("ASSET_DISCOVERY_JOB_MISSING", "缺口分析任务不存在，保留检查点等待核对", false);
  const owner = execution.request.options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
  if (execution.job.capability !== "text" || execution.job.targetType !== "shot" || execution.job.targetId !== shot.id
    || owner?.pipelineId !== (row.parent_pipeline_id ?? row.id) || owner.runId !== row.run_id
    || owner.shotNodeId !== (row.scope_shot_id ? row.id : undefined))
    throw new PipelineApiError("ASSET_DISCOVERY_RECEIPT_MISMATCH", "资产分析回执不属于本镜当前流水线代次；保留检查点，不套用其他任务结果", false);
  if (execution.job.status === "queued" || execution.job.status === "running") return;
  // Old runner receipts may omit retryable. This exact, known schema defect is
  // repairable even then; only a running checkpoint may dispatch its replacement.
  const correctedRequest = assetDiscoveryRetryRequest(execution.request);
  if (execution.job.status === "failed" && correctedRequest !== execution.request
    && execution.job.capability === "text" && execution.job.targetType === "shot" && execution.job.targetId === shot.id
    && /invalid_json_schema/iu.test(execution.job.error?.message ?? "")) {
    const retry = createJob({ capability: "text", targetType: "shot", targetId: shot.id,
      profileId: execution.job.profileId, request: correctedRequest, retryOfJobId: execution.job.id,
      idempotencyKey: `asset-discovery-schema-v2:${execution.job.id}` });
    if (!retry.ok) throw new PipelineApiError(retry.error.code, retry.error.message);
    updatePipeline(row, { activeJobId: retry.job.id, error: null,
      message: "已修复原资产分析请求的输出格式，保留原内容重新执行文本步骤，不重复生图或生视频" });
    return;
  }
  if (execution.job.status !== "succeeded") throw new PipelineApiError(execution.job.error?.code ?? "ASSET_DISCOVERY_FAILED",
    execution.job.error?.message ?? "缺口分析未完成", execution.job.error?.retryable);
  if (pending.input.purpose === "mounted" && assetCoverageBasis(shot.id) !== "current" && !state.independentAssetPreparation) {
    clear("原完整清点依据已变化，局部挂载核验不计完整覆盖；下一轮重新清点当前确认剧情"); return;
  }
  if (mountedScopeRepairJobId(row)) {
    const fromInputSignature = pending.input.inputSignature;
    updatePipeline(row, { state: { ...state, activeRecoveryKey: undefined } });
    row = reloadPipeline(row)!;
    startRuntimeAssetDiscovery(row, pipelineConfig(row), shot, MOUNTED_DEPENDENCY_TRIGGER, "mounted");
    const fresh = reloadPipeline(row)!;
    updatePipeline(fresh, { state: { ...pipelineState(fresh), assetDiscoveryScopeRepair: {
      fromJobId: execution.job.id, fromInputSignature, inputSignature: pipelineState(fresh).assetDiscovery!.input.inputSignature,
      upgradedAt: nowIso() } }, message: `${shot.code} 原完整清点仍有效，名称核验已收回原挂载范围；旧报告保留，不新增实体或清空预算` });
    return;
  }
  const receiptRequest = assetOutputBaseRequest(execution.request);
  if (!receiptRequest) throw new PipelineApiError("ASSET_DISCOVERY_RECEIPT_MISMATCH", "资产报告修复回执的原请求或诊断封装不匹配，保留原检查点", false);
  if (!pending.proposal && !pending.reconciliation && !pending.appearance) {
    const originalInput = assetDiscoveryReceiptInput(execution.request, currentInput);
    if (!originalInput) throw new PipelineApiError("ASSET_DISCOVERY_RECEIPT_MISMATCH", "资产分析回执与本镜原请求不匹配；保留检查点，不套用其他任务结果", false);
    if (toJson(originalInput) !== toJson(pending.input)) {
      // Older checkpoints reconstructed mutable library state after createJob
      // returned an existing job. Repair only the transport snapshot; no job,
      // plot, budget, asset approval or quality result is changed here.
      pending = { ...pending, input: originalInput };
      state = { ...state, assetDiscovery: pending };
      updatePipeline(row, { state });
      row = reloadPipeline(row)!;
    }
  }
  const expectedRequest = pending.appearance
    ? pending.appearance.plan ? propAppearanceAuditRequest(pending.appearance.context, pending.appearance.plan)
      : propAppearanceRequest(pending.appearance.context)
    : pending.reconciliation
    ? pending.reconciliation.proposal
      ? mountedReconciliationAuditRequest(pending.reconciliation.context, pending.reconciliation.proposal)
      : mountedReconciliationRequest(pending.reconciliation.context)
    : pending.proposal
    ? pending.proposal.decision === "correct-asset"
      ? formalCorrectionAuditRequest(pending.input.formal!, pending.proposal.corrections!)
      : needsMountedEvidenceAudit(pending.input, pending.proposal) && !pending.mountedAuditJobId
        ? mountedEvidenceAuditRequest(pending.input, pending.proposal)
      : sceneBindingAuditRequest(pending.input.scene!, pending.proposal.bindings!, receiptRequest.options?.sceneBindingAuditVersion === 2 ? 2 : 1)
    : assetDiscoveryRequest(pending.input, receiptRequest.options?.assetDiscoveryPolicyVersion === 4 ? 4 : receiptRequest.options?.assetDiscoveryPolicyVersion === 3 ? 3
      : receiptRequest.options?.assetDiscoveryPolicyVersion === 2 ? 2 : 1);
  if (execution.job.capability !== "text" || execution.job.targetType !== "shot" || execution.job.targetId !== shot.id
    || execution.request.options?.taskRole !== expectedRequest.options?.taskRole
    || (pending.proposal && expectedRequest.options?.taskRole === "mounted-asset-evidence-audit"
      ? !mountedEvidenceAuditReceiptMatches(execution.request, pending.input, pending.proposal)
      : receiptRequest.prompt !== expectedRequest.prompt)
    || toJson(execution.request.referenceImages ?? []) !== toJson(expectedRequest.referenceImages ?? []))
    throw new PipelineApiError("ASSET_DISCOVERY_RECEIPT_MISMATCH", "资产分析回执与本镜原请求不匹配；保留检查点，不套用其他任务结果", false);
  if (!state.manualShotHold && legacyCompositeBindingRecheck(pending, receiptRequest,
    execution.job.output?.kind === "text" ? execution.job.output.text ?? "" : "")) {
    const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: execution.job.profileId,
      request: sceneBindingAuditRequest(pending.input.scene!, pending.proposal!.bindings!), retryOfJobId: execution.job.id,
      idempotencyKey: `scene-binding-partial-reference-v2:${row.run_id}:${execution.job.id}` });
    if (!created.ok) throw new PipelineApiError(created.error.code, created.error.message);
    updatePipeline(row, { activeJobId: created.job.id, error: null, state: { ...state, activeRecoveryKey: undefined },
      message: `${shot.code} 按固定陈设/复合参考的可见部分重新独立核验；旧否决保留，不批准资产、不重复生图` });
    recordAutomationEvent({ episodeId: row.episode_id, runId: row.run_id, targetId: shot.id, kind: "recovery",
      detail: {action:"scene-binding-partial-reference-review",originalJobId:execution.job.id,jobId:created.job.id,policyVersion:2,budget:"unchanged"} });
    return;
  }
  if (pending.proposal && expectedRequest.options?.taskRole === "mounted-asset-evidence-audit"
    && Number(execution.request.options?.mountedEvidenceAuditVersion ?? 1) < (pending.input.scene ? 3 : 2)) {
    let legacyApproved = false;
    try { legacyApproved = parseMountedEvidenceAudit(execution.job.output?.kind === "text" ? execution.job.output.text ?? "" : "",
      pending.input, pending.proposal).approved; } catch { /* New exact schema/scope, never fabricate an approval. */ }
    if (!legacyApproved) {
      const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: execution.job.profileId,
        request: mountedEvidenceAuditRequest(pending.input, pending.proposal), retryOfJobId: execution.job.id,
        idempotencyKey: `mounted-evidence-scope-v${pending.input.scene ? 3 : 2}:${row.run_id}:${pending.proposalJobId}` });
      if (!created.ok) throw new PipelineApiError(created.error.code, created.error.message);
      updatePipeline(row, { activeJobId: created.job.id, error: null, state: { ...state, activeRecoveryKey: undefined,
        mountedEvidenceScopeUpgrade: { fromJobId: execution.job.id, toJobId: created.job.id, upgradedAt: nowIso() },
        assetDiscovery: { ...pending, invalidJobId: undefined, outputRepair: undefined } },
        message: `${shot.code} 原出场审核与图片准备职责已分离，正在按原剧情重新独立核验；原否决保留，尚未批准资产` });
      return;
    }
  }
  let report: AssetDiscoveryReport | undefined;
  let reconciliationProposal: MountedReconciliationReport | undefined;
  let appearancePlan: PropAppearancePlan | undefined;
  try {
    const raw = execution.job.output?.kind === "text" ? execution.job.output.text ?? "" : "";
    if (pending.appearance) {
      const appearance = pending.appearance;
      if (appearance.plan) {
        const audit = parsePropAppearanceAudit(raw, appearance.context, appearance.plan);
        appearancePlan = audit.approved ? appearance.plan : { decision: "needs-decision", actions: [],
          reason: `道具场景造型独立审核未通过：${audit.reason}；原资产和挂载保留，未付费生图。` };
      } else appearancePlan = parsePropAppearance(raw, appearance.context);
    } else if (pending.reconciliation) {
      const reconciliation = pending.reconciliation;
      if (reconciliation.proposal) {
        const audit = parseMountedReconciliationAudit(raw, reconciliation.context, reconciliation.proposal);
        reconciliationProposal = audit.approved ? reconciliation.proposal : { decision: "needs-decision", groups: [],
          reason: `重复挂载独立审核未通过：${audit.reason}；原资产及所有引用均保留。` };
      } else reconciliationProposal = parseMountedReconciliation(raw, reconciliation.context);
      report = reconciliation.context.inventory;
    } else if (pending.proposal) {
      const proposal = parseDiscoveryWithRepair(JSON.stringify(pending.proposal), currentInput, true);
      if (proposal.decision === "correct-asset") {
        const audit = parseFormalCorrectionAudit(raw, currentInput.formal!, proposal.corrections!);
        report = audit.approved ? proposal : { decision: "rewrite-prompt", entities: [],
          reason: `正式资产独立复核否决纠形：${audit.reason}；保留原正式资产，改为核对派生分镜及参考使用方式。` };
      } else if (needsMountedEvidenceAudit(currentInput, proposal) && !pending.mountedAuditJobId) {
        const audit = parseMountedEvidenceAudit(raw, currentInput, proposal);
        report = audit.approved ? proposal : { decision: "needs-decision", entities: [],
          reason: `本镜已挂载实体独立核验未通过：${audit.reason}；没有合并、新建或批准任何资产。` };
      } else {
        const audit = parseSceneBindingAudit(raw, currentInput.scene!, proposal.bindings!);
        report = audit.approved ? { ...proposal, decision: "mount" } : { decision: "needs-decision", entities: [],
          reason: `同场景实体绑定独立复核未通过：${audit.reason}；没有合并、新建或批准任何资产。` };
      }
} else {
      try {
        report = parseDiscoveryWithRepair(raw, currentInput, true);
      } catch (error) {
        // 先用确定性证据修复（逐字引用/covered 与挂载一致性）再校验，避免因措辞反复重跑模型。
        const repaired = repairAssetDiscoveryEvidence(raw, currentInput);
        if (!repaired) throw error;
        report = parseAssetDiscovery(repaired, currentInput, true);
      }
    }
  }
  catch (error) {
    if ((error as { code?: string })?.code === "REF_MANUALLY_REMOVED")
      throw new PipelineApiError("REF_MANUALLY_REMOVED", error instanceof Error ? error.message : "资产引用已被人工移除，请明确重新挂载", false);
    const message = error instanceof Error ? error.message : String(error);
    const diagnostic = assetOutputDiagnostic(execution.request, pending.input.inputSignature, execution.job.id,
      message, execution.job.output?.kind === "text" ? execution.job.output.text ?? "" : "");
    if (!continuousRepairEnabled() && diagnostic.attempt >= MAX_ASSET_OUTPUT_REPAIRS) {
      updatePipeline(row, { state: { ...state, assetDiscovery: { ...pending,
        invalidJobId: execution.job.id, outputRepair: diagnostic } } });
      throw new PipelineApiError("ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED",
        `${shot.code} 资产文字报告已带具体诊断修复 ${MAX_ASSET_OUTPUT_REPAIRS} 次，仍未满足原来源/输出校验：${message}。原回执、剧情、提案及资产均保留，未跳过或生成；请核对来源或当前方案后仅继续此镜。`, false);
    }
    if (pending.invalidJobId === execution.job.id) {
      // Reparse first on every eligible tick: a newly supported original receipt
      // may now validate. Otherwise send the current exact error, not the same prompt.
      const key = retryKeyFor(row.stage, "asset-discovery", shot.id);
      const issue = state.recoveryIssues?.[key];
      if (!issue) {
        // Old checkpoints can retain invalidJobId but lose the wait pointer.
        // Restore a genuine failure observation instead of spinning forever.
        updatePipeline(row, { state: { ...state, assetDiscovery: { ...pending, outputRepair: diagnostic } } });
        throw new PipelineApiError("ASSET_DISCOVERY_INVALID", message, true);
      }
      if (issue.category !== "technical" || issue.runId !== row.run_id
        || issue.inputVersion !== pending.input.inputSignature)
        throw new PipelineApiError("ASSET_DISCOVERY_RECEIPT_MISMATCH", "资产文字修复等待记录不属于当前原输入；保留检查点", false);
      if (!recoveryDue(issue, row.run_id)) return;
      const retry = createJob({ capability: "text", targetType: "shot", targetId: shot.id,
        profileId: execution.job.profileId, request: assetOutputRepairRequest(execution.request, diagnostic), retryOfJobId: execution.job.id,
        idempotencyKey: `asset-discovery-output-repair:${row.run_id}:${execution.job.id}:${diagnostic.attempt + 1}` });
      if (!retry.ok) throw new PipelineApiError(retry.error.code, retry.error.message);
      updatePipeline(row, { activeJobId: retry.job.id, state: { ...state, activeRecoveryKey: undefined,
        assetDiscovery: { ...pending, invalidJobId: undefined, outputRepair: diagnostic } },
        message: `${shot.code} 原资产文字报告按具体校验诊断修复 ${diagnostic.attempt + 1}${continuousRepairEnabled()?"":`/${MAX_ASSET_OUTPUT_REPAIRS}`}，不改剧情、不新增资产或付费生成` });
      return;
    }
    updatePipeline(row, { state: { ...state, assetDiscovery: { ...pending, invalidJobId: execution.job.id, outputRepair: diagnostic } } });
    throw new PipelineApiError("ASSET_DISCOVERY_INVALID", message, true);
  }
  if (pending.invalidJobId || pending.outputRepair) {
    pending = { ...pending, invalidJobId: undefined, outputRepair: undefined };
    state = { ...state, assetDiscovery: pending };
    updatePipeline(row, { state }); row = reloadPipeline(row)!;
  }
  // Legacy retries cleared activeRecoveryKey prematurely. Locate only this exact
  // step/input/run, and resolve only after the original request's report validates.
  // A valid negative recommendation recovers text transport, not content quality.
  const recoveryKey = retryKeyFor(row.stage, "asset-discovery", shot.id);
  const prior = state.recoveryIssues?.[recoveryKey];
  if (prior?.category === "technical" && prior.status !== "resolved" && prior.runId === row.run_id
    && prior.inputVersion === pending.input.inputSignature) {
    state = { ...state, activeRecoveryKey: state.activeRecoveryKey === recoveryKey ? undefined : state.activeRecoveryKey,
      recoveryIssues: { ...state.recoveryIssues, [recoveryKey]: { ...prior, status: "resolved", resolvedAt: nowIso(),
        nextCheckAt: undefined, resolutionEvidence: "original-analysis-recovered", resolutionJobId: execution.job.id } } };
    updatePipeline(row, { state });
    row = reloadPipeline(row)!;
  }
  if (pending.appearance && appearancePlan) {
    const appearance = pending.appearance;
    if (appearancePlan.decision === "needs-decision") {
      updatePipeline(row, { activeJobId: null, state: { ...clearActiveState(row, state), assetDiscovery: undefined },
        message: `${shot.code} 原道具与本场景存在实际适用性争议；原资产和其他镜头全部保留` });
      throw new PipelineApiError("ASSET_DISCOVERY_DEPENDENCY_DECISION", appearancePlan.reason
        + "。可在本镜人工特批按当前方案继续，或修改本镜确认用途后只续跑此镜。", false);
    }
    if (!appearance.plan) {
      const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: execution.job.profileId,
        request: propAppearanceAuditRequest(appearance.context, appearancePlan),
        idempotencyKey: `prop-appearance-audit:${row.run_id}:${execution.job.id}` });
      if (!created.ok) throw new PipelineApiError(created.error.code, created.error.message);
      updatePipeline(row, { activeJobId: created.job.id, error: null, state: { ...state,
        assetDiscovery: { ...pending, invalidJobId: undefined, outputRepair: undefined,
          appearance: { ...appearance, plan: appearancePlan, proposalJobId: execution.job.id } } },
        message: `${shot.code} 正在独立核验造型复用/本镜场景版方案；不改共享资产、不批准图片` }); return;
    }
    db.exec("SAVEPOINT pipeline_prop_appearance");
    try {
      const createdIds = applyPropAppearance(appearance.context, appearancePlan, appearance.proposalJobId!, execution.job.id, owner);
      updatePipeline(row, { activeJobId: null, error: null, state: { ...clearActiveState(row, state), assetDiscovery: undefined },
        message: createdIds.length ? `${shot.code} 已独立核验并建立 ${createdIds.length} 个本镜场景版草稿；继续原资产设计与图片审核`
          : `${shot.code} 原道具造型适合当前场景，复用形制参考；不认定同一物件、不重复生图` });
      if (createdIds.length && row.stage !== "prepare-assets") returnToAssetPreparation(reloadPipeline(row)!, getShot(shot.id)!, createdIds);
      db.exec("RELEASE pipeline_prop_appearance");
    } catch (error) {
      db.exec("ROLLBACK TO pipeline_prop_appearance; RELEASE pipeline_prop_appearance");
      throw new PipelineApiError("ASSET_DISCOVERY_RECEIPT_MISMATCH", error instanceof Error ? error.message : String(error), false);
    }
    return;
  }
  if (!report) throw new PipelineApiError("ASSET_DISCOVERY_RECEIPT_MISMATCH", "缺少对应原步骤的报告，不应用其他输出", false);
  // A legacy name-only refusal cannot reach the existing evidence audit because
  // its entities list is empty. Reconsider once under the current proposal policy,
  // preserving the old receipt. No aliases, mounts, QC or paid generation change.
  // Current-policy refusals and independent audit denials are never reset here.
  if (report.decision === "needs-decision" && !pending.proposal && !pending.reconciliation && !pending.appearance
    && pending.input.purpose === "inventory" && pending.input.mounted?.length
    && (receiptRequest.options?.assetDiscoveryPolicyVersion ?? 1) === 1) {
    const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: execution.job.profileId,
      request: assetDiscoveryRequest(pending.input), retryOfJobId: execution.job.id,
      idempotencyKey: `asset-discovery-policy-v2:${row.run_id}:${execution.job.id}` });
    if (!created.ok) throw new PipelineApiError(created.error.code, created.error.message);
    updatePipeline(row, { activeJobId: created.job.id, error: null, state: { ...state, activeRecoveryKey: undefined,
      assetDiscovery: { input: pending.input } },
      message: `${shot.code} 旧名称疑义转入新版出场对应提案；随后独立核验，不登记全剧别名、不重复生图` });
    return;
  }
  const reports = { ...state.assetDiscoveryReports, [shot.id]: { inputSignature: pending.input.inputSignature,
    jobId: pending.reconciliation?.context.inventoryJobId ?? execution.job.id, report } };
  if (pending.reconciliation && reconciliationProposal) {
    const reconciliation = pending.reconciliation;
    if (reconciliationProposal.decision === "needs-decision") {
      updatePipeline(row, { activeJobId: null, state: { ...clearActiveState(row, state), assetDiscovery: undefined,
        assetDiscoveryReports: reports }, message: `${shot.code} 重复挂载无法安全自动整理，原资产与挂载保留` });
      throw new PipelineApiError("ASSET_DISCOVERY_DEPENDENCY_DECISION", reconciliationProposal.reason, false);
    }
    if (!reconciliation.proposal) {
      const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: execution.job.profileId,
        request: mountedReconciliationAuditRequest(reconciliation.context, reconciliationProposal),
        idempotencyKey: `mounted-reconciliation-audit:${row.run_id}:${execution.job.id}` });
      if (!created.ok) throw new PipelineApiError(created.error.code, created.error.message);
      updatePipeline(row, { activeJobId: created.job.id, error: null, state: { ...state,
        assetDiscovery: { ...pending, invalidJobId: undefined, outputRepair: undefined,
          reconciliation: { ...reconciliation, proposal: reconciliationProposal, proposalJobId: execution.job.id } } },
        message: `${shot.code} 正在独立核验同一物件的重复挂载提案；尚未撤挂、批准或生图` }); return;
    }
    db.exec("SAVEPOINT pipeline_mounted_reconciliation");
    try {
      const removed = applyMountedReconciliation(reconciliation.context, reconciliationProposal,
        reconciliation.proposalJobId!, execution.job.id);
      if (reconciliation.context.version === 2) {
        // An identity repair of a refused inventory is NOT full coverage. Rebuild
        // the actual post-repair request and let the ordinary inventory/preparation
        // gates decide what is still missing. Commit refs and this handoff together.
        const input = assetDiscoveryInput(shot.id, pending.input.trigger, "inventory");
        const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: execution.job.profileId,
          request: assetDiscoveryRequest(input), idempotencyKey: `mounted-reconciliation-inventory:${row.run_id}:${execution.job.id}` });
        if (!created.ok) throw new PipelineApiError(created.error.code, created.error.message);
        const remainingReports = { ...state.assetDiscoveryReports }; delete remainingReports[shot.id];
        updatePipeline(row, { activeJobId: created.job.id, error: null,
          state: { ...state, activeRecoveryKey: undefined, assetDiscovery: { input }, assetDiscoveryReports: remainingReports },
          message: `${shot.code} 独立核验后整理 ${removed} 条重复引用，正在按实际挂载重新完整清点；尚未批准或生图` });
        db.exec("RELEASE pipeline_mounted_reconciliation"); return;
      }
      recordAssetCoverageBasis(shot.id, `mounted-reconciliation:${execution.job.id}`);
      updatePipeline(row, { activeJobId: null, error: null, state: { ...clearActiveState(row, state), assetDiscovery: undefined,
        assetDiscoveryReports: { ...reports, [shot.id]: { inputSignature: pending.input.inputSignature,
          jobId: reconciliation.context.inventoryJobId, report } } },
        message: `${shot.code} 独立审核通过，已整理本镜 ${removed} 条重复挂载；资产及其他镜引用保留，仍须准备和图片质检` });
      const missing = repairableMountedAssets(getShot(shot.id)!);
      if (missing.length) returnToAssetPreparation(reloadPipeline(row)!, getShot(shot.id)!, missing);
      db.exec("RELEASE pipeline_mounted_reconciliation");
    } catch (error) {
      db.exec("ROLLBACK TO pipeline_mounted_reconciliation; RELEASE pipeline_mounted_reconciliation");
      throw new PipelineApiError("ASSET_DISCOVERY_RECEIPT_MISMATCH", error instanceof Error ? error.message : String(error), false);
    }
    return;
  }
  if (report.decision === "needs-decision" && pending.input.purpose === "inventory"
    && !pending.proposal && !pending.appearance) {
    const context = mountedReconciliationContext(shot.id, report, execution.job.id);
    if (context) {
      const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: execution.job.profileId,
        request: mountedReconciliationRequest(context), idempotencyKey: `mounted-reconciliation:${row.run_id}:${context.signature}` });
      if (!created.ok) throw new PipelineApiError(created.error.code, created.error.message);
      updatePipeline(row, { activeJobId: created.job.id, error: null, state: { ...state, assetDiscoveryReports: reports,
        assetDiscovery: { ...pending, invalidJobId: undefined, outputRepair: undefined, reconciliation: { context } } },
        message: `${shot.code} 清点疑义进入人物/道具局部身份分析；原挂载保留，未重复补建或生图` }); return;
    }
  }
  if (needsMountedEvidenceAudit(currentInput, report) && !pending.proposal) {
    const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: execution.job.profileId,
      request: mountedEvidenceAuditRequest(currentInput, report),
      idempotencyKey: `mounted-evidence-audit:${row.run_id}:${execution.job.id}` });
    if (!created.ok) throw new PipelineApiError(created.error.code, created.error.message);
    updatePipeline(row, { activeJobId: created.job.id, state: { ...state,
      assetDiscovery: { ...pending, input: currentInput, invalidJobId: undefined, proposal: report, proposalJobId: execution.job.id } },
      message: `${shot.code} 正在独立核验剧情短称与本镜已挂载资产；没有新增资产或重复生图` }); return;
  }
  if (report.bindings?.length && !pending.proposal) {
    const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: execution.job.profileId,
      request: sceneBindingAuditRequest(currentInput.scene!, report.bindings),
      idempotencyKey: `scene-asset-binding-audit:${row.run_id}:${execution.job.id}` });
    if (!created.ok) throw new PipelineApiError(created.error.code, created.error.message);
    updatePipeline(row, { activeJobId: created.job.id, state: { ...state,
      assetDiscovery: { ...pending, input: currentInput, proposal: report, proposalJobId: execution.job.id } },
      message: `${shot.code} 正在独立核验邻镜实体 ID 与本镜称呼；只做局部复用，不合并全剧别名，不重复生图` }); return;
  }
  if (pending.proposal && report.bindings?.length && needsMountedEvidenceAudit(currentInput,report)
    && !pending.mountedAuditJobId && execution.request.options?.taskRole === "mounted-asset-evidence-audit") {
    const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: execution.job.profileId,
      request: sceneBindingAuditRequest(pending.input.scene!,report.bindings),
      idempotencyKey: `scene-asset-binding-audit:${row.run_id}:${pending.proposalJobId}:${execution.job.id}` });
    if (!created.ok) throw new PipelineApiError(created.error.code,created.error.message);
    updatePipeline(row,{activeJobId:created.job.id,state:{...state,assetDiscovery:{...pending,mountedAuditJobId:execution.job.id}},
      message:`${shot.code} 原挂载出场核验已完成，继续独立核验邻镜复用 ID；未补建或生成图片`});
    return;
  }
  if (report.decision === "correct-asset") {
    if (!pending.proposal) {
      const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: execution.job.profileId,
        request: formalCorrectionAuditRequest(currentInput.formal!, report.corrections!),
        idempotencyKey: `formal-asset-audit:${row.run_id}:${execution.job.id}` });
      if (!created.ok) throw new PipelineApiError(created.error.code, created.error.message);
      updatePipeline(row, { activeJobId: created.job.id, state: { ...state,
        assetDiscovery: { ...pending, input: currentInput, proposal: report, proposalJobId: execution.job.id } },
        message: `${shot.code} 已提出正式资产纠形，正在对照原图独立复核；尚未新建或生成资产` }); return;
    }
    // Variant creation, scoped mounts and the return checkpoint commit together.
    // A restart cannot see revised mounts but lose the preparation checkpoint.
    db.exec("SAVEPOINT pipeline_formal_correction");
    try {
      const ids = applyFormalCorrections(shot.id, currentInput.formal!, report.corrections!, execution.job.id);
      updatePipeline(row, { activeJobId: null, state: { ...clearActiveState(row, state), assetDiscovery: undefined,
        assetDiscoveryReports: reports }, message: `${shot.code} 正式资产修订已独立确认，原正式版保留` });
      returnToAssetPreparation(reloadPipeline(row)!, getShot(shot.id)!, ids);
      db.exec("RELEASE pipeline_formal_correction");
    } catch (error) {
      db.exec("ROLLBACK TO pipeline_formal_correction; RELEASE pipeline_formal_correction");
      throw error;
    }
    return;
  }
  if (report.decision === "covered") {
    const context = pending.input.purpose === "mounted" ? undefined
      : mountedReconciliationContext(shot.id, report, pending.proposalJobId ?? execution.job.id);
    if (context) {
      const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: execution.job.profileId,
        request: mountedReconciliationRequest(context),
        idempotencyKey: `mounted-reconciliation:${row.run_id}:${context.signature}` });
      if (!created.ok) throw new PipelineApiError(created.error.code, created.error.message);
      updatePipeline(row, { activeJobId: created.job.id, error: null, state: { ...state,
        assetDiscoveryReports: reports, assetDiscovery: { ...pending, proposal: undefined, proposalJobId: undefined,
          invalidJobId: undefined, outputRepair: undefined, reconciliation: { context } } },
        message: `${shot.code} 清点发现道具挂载多于实际实体，自动分析同一物件的重复引用；不重复补建或付费生成` }); return;
    }
    if (pending.proposal && needsMountedEvidenceAudit(currentInput, report))
      // Approval progress may change currentInput's readiness/library status,
      // but the independent receipt belongs to its immutable original request.
      recordMountedStoryEvidence(pending.input, report, execution.job.id);
    state = resolvedHumanIdentityState(row, state, pending.input, pending.mountedAuditJobId ?? execution.job.id);
    if(state.independentAssetPreparation && pending.input.purpose==="mounted" && pending.proposal)
      state={...state,independentAssetPreparation:{...state.independentAssetPreparation,
        identityAudit:{input:pending.input,report,jobId:execution.job.id}}};
    const historyRecovery = state.mountedEvidenceHistoryRecovery;
    if (historyRecovery?.toJobId === execution.job.id && historyRecovery.inputSignature === pending.input.inputSignature) {
      const resolvedAt = nowIso();
      state = { ...state, mountedEvidenceHistoryRecovery: { ...historyRecovery, resolvedAt },
        recoveryIssues: Object.fromEntries(Object.entries(state.recoveryIssues ?? {}).map(([key, issue]) => [key,
          issue.code === "ASSET_DISCOVERY_DECISION" && issue.status !== "resolved" && issue.runId === row.run_id
            && issue.message === historyRecovery.previousError.message
            ? { ...issue, status: "resolved" as const, resolvedAt, nextCheckAt: undefined,
              resolutionJobId: execution.job.id, resolutionEvidence: "original-analysis-recovered" as const } : issue])) };
    }
    if (pending.input.purpose !== "mounted") recordAssetCoverageBasis(shot.id, `inventory:${execution.job.id}`);
    if (pending.input.purpose === "mounted" && pending.proposal)
      state = resolvedMountedScopeState({ ...row, state_json: toJson(state) }) ?? state;
    updatePipeline(row, { activeJobId: null, state: { ...clearActiveState(row, state), assetDiscovery: undefined,
      assetDiscoveryReports: reports }, message: pending.input.purpose === "mounted"
        ? `${shot.code} 原挂载剧情短称已独立核验，继续原资产准备；未重新认证完整覆盖或批准图片`
        : `${shot.code} 已按最新确认剧情清点，必要实体均已挂载；下一步仍核对实际资产就绪，不重复分析同一版输入` });
    // A full inventory can cover the visible story yet leave unrelated/ambiguous
    // drafts mounted. Reconsuming that same successful receipt cannot prove their
    // use and was an endless running loop. Do not invent aliases or approve them.
    const unresolved = listShotAssetRefs(shot.id).filter(ref => !state.independentAssetPreparation
      || ref.itemId===state.independentAssetPreparation.itemId).filter(ref =>
      !ref.ready || !ref.resolvedPath || !existsSync(ref.resolvedPath))
      .flatMap(ref => {
        const issue = propAssetPreparationIssue(ref.itemId, new Set([shot.id]));
        return issue ? [{ itemId: ref.itemId, title: ref.item?.title ?? ref.itemId, reason: issue.reason }] : [];
      });
    if (unresolved.length) throw new PipelineApiError("ASSET_DISCOVERY_DEPENDENCY_DECISION",
      `${shot.code} 原完整清点已成功，但这些挂载草稿的出场或状态仍未确认：`
      + unresolved.map(item => `${item.title}（${item.itemId}）：${item.reason}`).join("；")
      + "。已保留原清点结果，不重复分析、生成或批准资产。请在本镜人工特批当前方案，或撤下误挂/登记确认过的同实体别名后，仅继续此镜。", false);
    return;
  }
  if (report.decision === "rewrite-prompt") {
    const block = { ...keyframeBlock(shot, "剧情状态", report.reason), candidateAssetId: state.keyframeBlocks?.[shot.id]?.candidateAssetId };
    updatePipeline(row, { activeJobId: null, state: { ...clearActiveState(row, state), assetDiscovery: undefined,
      assetDiscoveryReports: reports, keyframeBlocks: { ...state.keyframeBlocks, [shot.id]: block } },
      message: `${shot.code} 缺口来自派生提示词新增内容，改为文字重规划，不补建资产：${report.reason}` }); return;
  }
  const planned = assetDiscoveryPlan(pending.input, report, pending.proposal?.bindings?.length ? execution.job.id : undefined,
    pending.mountedAuditJobId ?? (pending.proposal && needsMountedEvidenceAudit(pending.input,report) ? execution.job.id : undefined));
  if (!planned.ok) throw new PipelineApiError(planned.code, planned.message, false);
  let result: ReturnType<typeof applyEpisodeMounting>;
  try { result = applyEpisodeMounting(planned.plan); }
  catch (error) { throw new PipelineApiError((error as { code?: string }).code ?? "ASSET_DISCOVERY_APPLY_FAILED", error instanceof Error ? error.message : String(error), false); }
  state = resolvedHumanIdentityState(row, state, pending.input, pending.mountedAuditJobId ?? execution.job.id);
  const missing = repairableMountedAssets(getShot(shot.id)!);
  if (!missing.length && !result.addedRefs && !result.createdItems && pending.input.purpose !== "inventory")
    throw new PipelineApiError("ASSET_DISCOVERY_NO_CHANGE", "缺口分析未找到未挂载或未就绪实体；不能用重复建库处理已有正式资产的形制问题", false);
  const recovered=state.assetDiscoveryInventoryRecovery;
  if(recovered && recovered.fromJobId===pending.proposalJobId && recovered.inputSignature===pending.input.inputSignature
    && (needsMountedEvidenceAudit(pending.input,report) || report.bindings?.length)) {
    state={...state,recoveryIssues:Object.fromEntries(Object.entries(state.recoveryIssues??{}).map(([key,issue])=>[key,
      issue.runId===row.run_id && issue.code==="ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED" && issue.status==="needs_decision"
        && key.endsWith(`:${shot.id}:blocked`) && issue.inputVersion===recovered.blockedInputSignature
        && Date.parse(issue.updatedAt)<=Date.parse(recovered.reconnectedAt)
        ? {...issue,status:"resolved" as const,resolvedAt:nowIso(),resolutionEvidence:"original-analysis-recovered" as const,
          resolutionJobId:execution.job.id,nextCheckAt:undefined}:issue]))};
  }
  updatePipeline(row, { activeJobId: null, state: { ...clearActiveState(row, state), assetDiscovery: undefined,
    assetDiscoveryReports: reports }, message: `${shot.code} 已按确认剧情复用/补挂资产，新建 ${result.createdItems} 个草稿、挂载 ${result.addedRefs} 条；尚未生成分镜图片` });
  const current = reloadPipeline(row);
  if (current && missing.length) returnToAssetPreparation(current, getShot(shot.id)!, missing);
}

function resolvedHumanIdentityState(row: PipelineRow, state: PipelineState, input: AssetDiscoveryInput, auditJobId: string): PipelineState {
  const receipt = input.humanIdentity, execution = receipt && getJobExecution(auditJobId);
  const proposal = state.assetDiscovery?.proposal;
  if (!receipt || receipt.runId !== row.run_id || receipt.checkpointId !== row.id || !execution || !proposal
    || execution.job.status !== "succeeded" || execution.job.output?.kind !== "text"
    || execution.request.options?.mountedEvidenceAuditVersion !== 5
    || !mountedEvidenceAuditReceiptMatches(execution.request, input, proposal)
    || !parseMountedEvidenceAudit(execution.job.output.text ?? "", input, proposal).approved) return state;
  return { ...state, recoveryIssues: Object.fromEntries(Object.entries(state.recoveryIssues ?? {}).map(([key, issue]) => [key,
    issue.runId === row.run_id && issue.code === "ASSET_DISCOVERY_DECISION" && issue.status !== "resolved"
      && issue.inputVersion === receipt.originalFailureSignature
      ? { ...issue, status: "resolved" as const, resolvedAt: nowIso(), resolutionJobId: auditJobId,
        resolutionEvidence: "original-analysis-recovered" as const, nextCheckAt: undefined } : issue])) };
}

function reviewWarning(review: AutoReviewResult): string[] {
  if (review.status === "pass") return [];
  if (review.status === "fail") return ["自动审核未通过：" + [review.feedback, ...review.issues].filter(Boolean).join("；")];
  return [review.skippedReason || "自动审核已跳过"];
}

async function auditAssetBrief(config: EpisodePipelineConfig, item: NonNullable<ReturnType<typeof getAssetItem>>, brief: any): Promise<AutoReviewResult> {
  if (config.autoReviewEnabled === false && !isFormalCorrection(item)) {
    return skippedAutoReview("policy", "自动审核已关闭");
  }
  const contract = buildAssetReviewContract(item, assetReviewContext(item));
  return runAutoReview({
    kind: "asset-brief",
    scope: { dramaId: item.dramaId ?? undefined, targetType: "asset-item", targetId: item.id },
    profileId: reviewProfileFor(config),
    content: JSON.stringify({ item: { title: item.title, kind: item.kind, category: item.category, itemType: item.itemType }, brief,
      correctionRequirements: isFormalCorrection(item) ? assetVisualNotes(item.specJson) : undefined,
      designFeedback: composeAssetDesignFeedback(item.id).block, styleContext: contract.styleContext }, null, 2),
    rubric: contract.briefRubric,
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
    return skippedAutoReview("policy", "自动审核已关闭");
  }
  const refs = listShotAssetRefs(shot.id).map((ref) => {
    const item = getAssetItem(ref.itemId);
    return { role: ref.role, uid: item?.uid, title: item?.title, type: item?.itemType };
  });
  const review = await runAutoReview({
    kind: target === "keyframe" ? "keyframe-prompt" : "video-prompt",
    scope: { dramaId: getEpisode(shot.episodeId)?.dramaId, targetType: "shot", targetId: shot.id },
    profileId: reviewProfileFor(config),
    content: JSON.stringify({ shot: target === "video" ? videoStory(shot)
      : { code: shot.code, title: shot.title, prompt: shot.prompt, durationMs: shot.durationMs }, prompt,
      panels: target === "keyframe" ? panels : undefined, references: refs,
      videoFeedback: target === "video" ? videoFeedbackContext(shot) : undefined }, null, 2),
    imagePaths: target === "video" && isLocalTextAdapter(getProfile(reviewProfileFor(config))?.adapter)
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
    throw unavailableAuditError(review, "VIDEO_PROMPT_AUDIT_UNAVAILABLE", "视频提示词审核暂不可用，未放行付费生成。");
  }
  return review;
}

export async function auditAssetImage(config: EpisodePipelineConfig, item: NonNullable<ReturnType<typeof getAssetItem>>, assetPath: string): Promise<AutoReviewResult> {
  if (config.autoReviewEnabled === false && !isFormalCorrection(item)) {
    return skippedAutoReview("policy", "自动审核已关闭");
  }
  const contract = buildAssetReviewContract(item, assetReviewContext(item));
  const reviewProfileId = reviewProfileFor(config, true);
  if (isFormalCorrection(item) && !isLocalTextAdapter(getProfile(reviewProfileId)?.adapter))
    throw new PipelineApiError("FORMAL_ASSET_VISUAL_REQUIRED", "正式资产纠形必须对原问题进行图片复核；当前通道没有视觉能力，保留候选等待可用通道", false);
  if (!reviewProfileId) {
    return skippedAutoReview("not-capable", "DeepSeek 模式没有图片视觉审核通道，按既定模式政策跳过 AI 图片审核");
  }
  return runAutoReview({
    kind: "asset-image",
    scope: { dramaId: item.dramaId ?? undefined, targetType: "asset-item", targetId: item.id },
    profileId: reviewProfileId,
    imagePaths: [assetPath],
    content: JSON.stringify({ item: { title: item.title, kind: item.kind, category: item.category, itemType: item.itemType, prompt: item.prompt, negativePrompt: item.negativePrompt },
      correctionRequirements: isFormalCorrection(item) ? assetVisualNotes(item.specJson) : undefined, styleContext: contract.styleContext }, null, 2),
    rubric: contract.imageRubric + "\n资产候选采用宽松可用性审核：只对明确妨碍主体识别或剧情使用的身份、关键形制冲突判 fail。非关键细节、轻微材质/透视差异、单视角不能同时展示的隐蔽部位记为 warning，不要求场景母版同时证明所有剧情动作或多个机位。保留真实观察和修正建议。",
  });
}

async function applyAssetBrief(baseUrl: string, itemId: string, result: any, review?: AutoReviewResult, feedbackSignature?: string): Promise<void> {
  if (review && !autoReviewAllowsProgress(review, { allowPolicySkip: true })) {
    if (review.status === "skipped") throw unavailableAuditError(review, "ASSET_AUDIT_UNAVAILABLE", "资产设定审核暂不可用，保留原设定重审");
    throw new PipelineApiError("ASSET_BRIEF_REVIEW_FAILED", [review.feedback, ...review.issues].filter(Boolean).join("；"));
  }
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

function assetPreparationRecoveryPlan(row: PipelineRow, parent: PipelineRow) {
  const state=pipelineState(row), shot=row.scope_shot_id?getShot(row.scope_shot_id):undefined;
  const error=fromJson<{code:string;message:string}>(row.error_json,{code:"",message:""});
  if(row.status!=="attention" || !shot || usableSelectedAsset(shot.id,"video") || row.stage!=="prepare-assets"
    || pipelineLaneById.has(row.id) || state.independentAssetPreparation || state.episodeCancellation
    || !shotResumeScopeAllows(pipelineState(parent),parent.run_id,row.id))return;
  const refs=listShotAssetRefs(shot.id), items=refs.flatMap(ref=>{const item=getAssetItem(ref.itemId);return item?[item]:[];});
  let failedId=state.activeTargetId && getAssetItem(state.activeTargetId)?state.activeTargetId:undefined;
  // Legacy preparation failures erased the pointer. Match the exact run/node/failed receipt, not a model's prose about payment.
  if(!failedId && error.code==="ASSET_PREPARATION_EXHAUSTED") {
    const original=get<{id:string;target_id:string;error_json:string;created_at:string}>(`SELECT id,target_id,error_json,created_at FROM jobs
      WHERE target_type='asset-item' AND status='failed' AND json_extract(input_json,'$.options.pipelineOwner.pipelineId')=?
      AND json_extract(input_json,'$.options.pipelineOwner.runId')=? AND json_extract(input_json,'$.options.pipelineOwner.shotNodeId')=?
      AND created_at<=? ORDER BY created_at DESC,rowid DESC LIMIT 1`,parent.id,row.run_id,row.id,row.updated_at);
    if(original && fromJson<{message?:string}>(original.error_json,{}).message===error.message
      && refs.some(ref=>ref.itemId===original.target_id))failedId=original.target_id;
  }
  const failedItem=failedId?getAssetItem(failedId):undefined;
  const failure=failedId?state.assetPreparationFailures?.[failedId]:undefined;
  if(failedItem && refs.some(ref=>ref.itemId===failedItem.id) && !state.assetDiscovery
    && !["PIPELINE_JOB_CANCELLED","ASSET_REFERENCE_UNAVAILABLE"].includes(error.code)) {
    const jobs=assetGenerationJobs(failedItem.id,parent.id,row.run_id);
    const failedAt=failure?.failedAt??row.updated_at;
    if(approvedAssetItemReady(failedItem) || ((freshAssetCandidateAfter(failedItem,failedAt)
      || (acceptedBriefAfter(failedItem,failedAt) && jobs.length<assetImageAttemptLimit(failedItem.dramaId)))
      && !propAssetPreparationIssue(failedItem.id,new Set([shot.id]))
      && !assetPreparationOrder([failedItem]).errors.length))
      return {kind:"accepted-asset" as const,item:failedItem,sourceJobId:failure?.jobId??jobs.find(j=>j.status==="failed")?.id??null};
  }
  if(!["ASSET_DISCOVERY_DECISION","ASSET_DISCOVERY_DEPENDENCY_DECISION","ASSET_DEPENDENCY_DECISION","ASSET_PREPARATION_EXHAUSTED",
    "ASSET_IMAGE_REVIEW_DECISION","ASSET_IMAGE_BUDGET_EXHAUSTED"].includes(error.code))return;
  const deniedItems=new Set<string>();
  if(state.assetDiscovery){
    const pending=state.assetDiscovery,execution=row.active_job_id?getJobExecution(row.active_job_id):undefined;
    const owner=execution?.request.options?.pipelineOwner as {pipelineId?:string;runId?:string;shotNodeId?:string}|undefined;
    // Do not steal a pending/foreign/stale legacy receipt or retry a genuinely denied entity as a "new" asset.
    if(!["mounted","inventory"].includes(pending.input.purpose??"") || !pending.proposal
      || !["covered","mount"].includes(pending.proposal.decision) || execution?.job.status!=="succeeded"
      || owner?.pipelineId!==parent.id || owner.runId!==row.run_id || owner.shotNodeId!==row.id
      || assetDiscoveryInput(shot.id,pending.input.trigger,pending.input.purpose,undefined,false,pending.input.mountedTargetIds).inputSignature!==pending.input.inputSignature
      || !mountedEvidenceAuditReceiptMatches(execution.request,pending.input,pending.proposal))return;
    try{
      const audit=parseMountedEvidenceAudit(execution.job.output?.text??"",pending.input,pending.proposal);
      if(audit.approved)return; // The original successful checkpoint owns normal consumption.
      for(const check of audit.checks.filter(c=>!c.valid))
        for(const mounted of pending.input.mounted??[])if(mounted.kind===check.kind && mounted.name===check.name)deniedItems.add(mounted.itemId);
    }catch{return;}
  }
  const roots=items.filter(item=>item.id!==failedId && !approvedAssetItemReady(item)
    && !deniedItems.has(item.id)
    && item.status!=="archived" && item.dramaId===getEpisode(row.episode_id)?.dramaId
    && (Date.parse(item.createdAt)>=Date.parse(parent.started_at??parent.created_at)
      || refs.some(ref=>ref.itemId===item.id && Date.parse(ref.createdAt)>=Date.parse(parent.started_at??parent.created_at)))
    && items.filter(other=>other.kind===item.kind && other.itemType===item.itemType && other.entityName===item.entityName).length===1
    && !hasUnreviewedHumanRejection(item));
  // Only the first unresolved dependency is eligible. A refused/exhausted
  // ancestor fences its descendants, while another independent root can proceed.
  const eligible=roots.flatMap(root=> {
    const ordered=assetPreparationOrder([root]);
    if(ordered.errors.length)return [];
    const first=ordered.items.find(item=>!approvedAssetItemReady(item) && !skippedTargetIds(state).has(item.id));
    return first && first.id!==failedId && !deniedItems.has(first.id)?[first]:[];
  });
  const item=eligible.find(item=> {
    if(approvedAssetItemReady(item) || skippedTargetIds(state).has(item.id))return false;
    const block=state.assetPreparationFailures?.[item.id];
    if(block && !block.recoveredAt && block.inputVersion===assetPreparationInputVersion(item)) {
      const issue=block.recoveryKey?state.recoveryIssues?.[block.recoveryKey]:undefined;
      // A past polling issue cannot authorize another turn after the original
      // receipt becomes terminal. Wait for actual new candidate/input evidence.
      if(!freshAssetCandidateAfter(item,block.failedAt)&&(block.retryable===false||block.recoveryAttempts!==undefined&&block.recoveryAttempts>=3))return false;
      if(!freshAssetCandidateAfter(item,block.failedAt)
        && (!issue || issue.code!==block.code || issue.category!=="technical" || !recoveryDue(issue,row.run_id)))return false;
    }
    const issue=propAssetPreparationIssue(item.id,new Set([shot.id]));
    if(issue && issue.code!=="PROP_STORY_INTRODUCTION_UNCONFIRMED")return false;
    return assetGenerationJobs(item.id,parent.id,row.run_id).length<assetImageAttemptLimit(item.dramaId)
      || Boolean(block && freshAssetCandidateAfter(item,block.failedAt));
  });
  return item?{kind:"independent-asset" as const,item,sourceJobId:state.assetPreparationFailures?.[item.id]?.jobId??null}:undefined;
}

/** Read-only diagnostic uses the same eligibility as dispatch, including the original run's payment ceiling. */
export function inspectAssetPreparationRecovery(episodeId: string) {
  const parent=get<PipelineRow>("SELECT * FROM episode_pipelines WHERE episode_id=?",episodeId);
  if(!parent)return [];
  return shotRows(parent).map(row=>({checkpointId:row.id,shotId:row.scope_shot_id,status:row.status,
    plan:assetPreparationRecoveryPlan(row,parent),failures:pipelineState(row).assetPreparationFailures}));
}

async function reconnectAssetPreparationBranches(yieldIfBusy:()=>Promise<void>|undefined) {
  for(const snapshot of all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status IN ('running','attention')")) {
    await yieldIfBusy();
    const parent=get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?",snapshot.id);
    if(!parent || parent.run_id!==snapshot.run_id || !["running","attention"].includes(parent.status)
      || pipelineConfig(parent).runScope!=="production" || pipelineConfig(parent).executionMode!=="end-to-end")continue;
    for(const savedRow of shotRows(parent)) {
      await yieldIfBusy();
      let row=savedRow;
      const currentParent=get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?",parent.id);
      if(!currentParent || currentParent.run_id!==parent.run_id || !["running","attention"].includes(currentParent.status))break;
      if(!["running","attention"].includes(row.status))continue;
      let state=pipelineState(row);
      for(const id of Object.keys(state.assetPreparationFailures??{}))state=resolvedAssetPreparationState(row,state,id);
      if(toJson(state)!==row.state_json){
        updatePipeline(row,{state},currentParent.status);
        row=get<PipelineRow>("SELECT * FROM episode_shot_pipelines WHERE id=?",row.id)!;
      }
      const plan=assetPreparationRecoveryPlan(row,currentParent);if(!plan)continue;
      if(currentParent.status==="attention")updatePipeline(currentParent,{status:"running",error:null,finishedAt:null,
        message:"独立资产准备正在接续；相关镜头的质量/实体决定仍保留，其余依赖满足的分支继续"});
      state=pipelineState(row);const error=fromJson<{code:string;message:string}>(row.error_json,{code:"",message:""});
      const previous=state.assetPreparationFailures?.[plan.item.id];
      const next:PipelineState={...state,blockedInputSignature:undefined,activeRecoveryKey:undefined};
      if(plan.kind==="accepted-asset") {
        next.activeAction=undefined;next.activeTargetId=undefined;
        next.assetPhases={...state.assetPhases,[plan.item.id]:"image"};
        next.assetPreparationFailures={...state.assetPreparationFailures,[plan.item.id]:previous??{
          inputVersion:assetPreparationInputVersion(plan.item),failedAt:row.updated_at,code:error.code,message:error.message,
          jobId:plan.sourceJobId,action:"asset-image"}};
      } else {
        next.independentAssetPreparation={itemId:plan.item.id,startedAt:nowIso(),suspended:{stage:row.stage,
          activeJobId:row.active_job_id,activeAction:state.activeAction,activeTargetId:state.activeTargetId,
          assetDiscovery:state.assetDiscovery,error,message:row.message}};
        const technical=previous?.recoveryKey && state.recoveryIssues?.[previous.recoveryKey]?.category==="technical"
          && previous.inputVersion===assetPreparationInputVersion(plan.item);
        next.activeAction=technical?previous.action:undefined;
        next.activeTargetId=technical?(previous.discovery?row.scope_shot_id:plan.item.id):undefined;
        next.assetDiscovery=technical?previous.discovery:undefined;
        next.activeRecoveryKey=technical?previous.recoveryKey:undefined;
      }
      updatePipeline(row,{status:"running",stage:"prepare-assets",state:next,error:null,finishedAt:null,
        activeJobId:next.activeRecoveryKey?previous?.jobId??null:null,
        message:plan.kind==="accepted-asset"?`「${plan.item.title}」已有新批准设定/正式资产，按原预算继续审核闭环；原失败 ${plan.sourceJobId??""} 保留`
          :`「${plan.item.title}」独立准备；本镜原阻断仍需决定：${error.message}`});
      recordAutomationEvent({episodeId:row.episode_id,runId:row.run_id,targetId:plan.item.id,kind:"recovery",
        detail:{action:plan.kind,sourceJobId:plan.sourceJobId,previousError:error,
          paidAttempts:assetGenerationJobs(plan.item.id,parent.id,row.run_id).length,paidLimit:assetImageAttemptLimit(plan.item.dramaId),result:"started"}});
    }
  }
}

/** Increasing the configured ceiling resumes only the same owned, evidence-backed image round. */
export async function reconcileImageLimitChanges(yieldIfBusy:()=>Promise<void>|undefined = () => undefined) {
  let resumed = 0;
  for (const parentSnapshot of all<PipelineRow>(`SELECT * FROM episode_pipelines p WHERE status IN ('running','attention')
    AND (json_extract(error_json,'$.code')='KEYFRAME_IMAGE_ROUND_EXHAUSTED' OR EXISTS(
      SELECT 1 FROM episode_shot_pipelines s WHERE s.parent_pipeline_id=p.id AND s.run_id=p.run_id
      AND s.status='attention' AND s.stage='generate-keyframes' AND json_extract(s.error_json,'$.code')='KEYFRAME_IMAGE_ROUND_EXHAUSTED'))`)) {
    await yieldIfBusy();
    const parent = reloadPipeline(parentSnapshot);
    if (!parent || parent.run_id !== parentSnapshot.run_id || !["running","attention"].includes(parent.status)
      || pipelineConfig(parent).runScope !== "production" || pipelineConfig(parent).autoReviewEnabled === false) continue;
    const children = shotRows(parent);
    for (const snapshot of children.length ? children : [parent]) {
      await yieldIfBusy();
      const currentParent = reloadPipeline(parent);
      if (!currentParent || currentParent.run_id !== parent.run_id || !["running","attention"].includes(currentParent.status)) break;
      const row = snapshot.scope_shot_id
        ? get<PipelineRow>("SELECT * FROM episode_shot_pipelines WHERE id=?",snapshot.id)
        : reloadPipeline(snapshot);
      if (!row || row.run_id !== parent.run_id || row.status !== "attention" || row.stage !== "generate-keyframes"
        || row.active_job_id || pipelineLaneById.has(row.id)
        || fromJson<{code?:string}>(row.error_json,{}).code !== "KEYFRAME_IMAGE_ROUND_EXHAUSTED"
        || !shotResumeScopeAllows(pipelineState(currentParent),parent.run_id,row.id)) continue;
      const state = pipelineState(row), hard = state.keyframeHardFailure;
      const shot = hard ? getShot(hard.shotId) : undefined;
      const savedRound = shot ? state.keyframeRounds?.[shot.id]?.at(-1) : undefined;
      const round = shot ? currentKeyframeRound(state,shot.id) : undefined;
      if (!shot || !savedRound || !round || hard!.category === IMAGE_SAFETY_CATEGORY || (savedRound.imageLimit ?? 2) >= keyframeImageLimit(round)
        || !keyframeImageAttempts(round) || keyframeImageAttempts(round) >= keyframeImageLimit(round)
        || !round.generations.every(g => g.qc === "failed")
        || !canReplanKeyframe(round,state.keyframeRemediationAttempts?.[shot.id]?.attempts ?? 0)
        || hard!.remediationSignature !== keyframeInputSignature(shot) || !hard!.repairEvidence
        || !hard!.repairEvidence.findings.some(f => f.severity === "error")
        || !hard!.repairEvidence.findings.filter(f => f.severity === "error").every(f => f.applicability === "applicable"
          && f.evidence.length > 0 && Boolean(f.repair.instruction.trim())
          && ["rewrite-prompt","replan-shot","correct-asset"].includes(f.repair.action))) continue;
      const last = round.generations.at(-1)!;
      const original = getJobExecution(last.jobId), candidate = last.assetId ? getAsset(last.assetId) : undefined;
      const manual = candidate ? getKeyframeImageQc(candidate.id)?.manualReview : undefined;
      const owner = original?.request.options?.pipelineOwner as {pipelineId?:string;runId?:string;shotNodeId?:string}|undefined;
      if (!candidate || manual?.valid || manual?.decision === "revoke" || candidate.kind !== "image" || candidate.shotId !== shot.id || !existsSync(candidate.path) || candidate.jobId !== last.jobId
        || original?.job.status !== "succeeded" || original.job.capability !== "image" || owner?.pipelineId !== parent.id || owner.runId !== parent.run_id
        || children.length > 0 && owner.shotNodeId !== row.id
        || hard!.repairEvidence.sourceAssetId !== candidate.id
        || listRejections("shot",shot.id).some(r=>!r.resolved && (!r.assetId || r.assetId === candidate.id))) continue;
      const next = withKeyframeRound(clearActiveState(row,state),shot.id,round);
      delete next.blockedInputSignature;
      updatePipeline(row,{status:"running",error:null,finishedAt:null,state:next,
        message:`${shot.code} 生图上限已提高到 ${keyframeImageLimit(round)} 张；沿用原轮已生 ${keyframeImageAttempts(round)} 张与质检证据，继续限次修复`},currentParent.status);
      if (currentParent.status === "attention" && row.id !== parent.id) updatePipeline(currentParent,{status:"running",error:null,finishedAt:null,
        message:"本剧生图上限已提高，原检查点继续；其他人工质量判断仍保留"});
      recordAutomationEvent({episodeId:row.episode_id,runId:row.run_id,targetId:shot.id,kind:"recovery",
        detail:{action:"image-limit-increased",roundId:round.id,previousLimit:savedRound.imageLimit??2,
          imageLimit:keyframeImageLimit(round),paidAttempts:keyframeImageAttempts(round),result:"resumed-original-round"}});
      resumed++;
    }
  }
  return resumed;
}

async function reconnectSavedIdentityDecisions(yieldIfBusy:()=>Promise<void>|undefined) {
  const nodes=all<{episode_id:string;scope_shot_id:string}>(`SELECT episode_id,scope_shot_id FROM episode_shot_pipelines
    WHERE status='attention' AND json_extract(error_json,'$.code')='ASSET_DISCOVERY_DECISION'`);
  if(!nodes.length)return;
  const { reconnectSavedShotIdentityDecision }=await import("./identity-decisions.ts");
  for(const node of nodes){
    await yieldIfBusy();
    reconnectSavedShotIdentityDecision(node.episode_id,node.scope_shot_id);
  }
}

/** Resume old checkpoints that stopped solely because the former text-planning cap was reached. */
export async function reconnectRemovedTextPlanLimits(yieldIfBusy:()=>Promise<void>|undefined = () => undefined) {
  for(const snapshot of all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status IN ('running','attention') AND stage='generate-keyframes'")) {
    await yieldIfBusy();
    const parent=reloadPipeline(snapshot);
    if(!parent || parent.run_id!==snapshot.run_id || !["running","attention"].includes(parent.status)
      || pipelineConfig(parent).runScope!=="production" || pipelineConfig(parent).autoReviewEnabled===false
      || pipelineState(parent).manualShotHold || pipelineState(parent).episodeCancellation)continue;
    for(const row of shotRows(parent)) {
      await yieldIfBusy();
      const state=pipelineState(row),shot=row.scope_shot_id?getShot(row.scope_shot_id):undefined;
      if(!shot || row.status!=="attention" || row.stage!=="generate-keyframes" || row.active_job_id || pipelineLaneById.has(row.id)
        || row.run_id!==parent.run_id || !shotResumeScopeAllows(pipelineState(parent),row.run_id,row.id)
        || state.manualShotHold || state.episodeCancellation || state.assetDiscovery || state.assetRepair || state.keyframeRemediationJob
        || state.skippedTasks?.[shot.id] || state.propContinuityBlocks?.[shot.id] || hasInFlightKeyframeWork(shot.id)
        || listRejections("shot",shot.id).some(r=>!r.resolved) || usableSelectedAsset(shot.id,"image") || usableSelectedAsset(shot.id,"video"))continue;
      const saved=state.keyframeRounds?.[shot.id]?.at(-1),round=currentKeyframeRound(state,shot.id),block=state.keyframeBlocks?.[shot.id];
      const code=fromJson<{code?:string}>(row.error_json,{}).code;
      if(!saved || !round || !block || !keyframeImageAttempts(round) || keyframeImageAttempts(round)>=keyframeImageLimit(round)
        || block.inputSignature!==keyframeInputSignature(shot))continue;
      const safety=block.category===IMAGE_SAFETY_CATEGORY;
      const previousTextLimit=saved.replanLimit===2 ? 2 : Math.max(saved.replanLimit??KEYFRAME_ROUND_REPLANS,Math.max(4,keyframeImageLimit(round)*2));
      const wasLimited=safety ? code==="IMAGE_SAFETY_ADAPTATION_REQUIRED" && (state.keyframeSafetyAttempts?.[shot.id]?.attempts??0)>=2
          && !state.keyframeSafetyAttempts?.[shot.id]?.requiresHuman
        : code==="KEYFRAME_REPAIR_REQUIRED" && (state.keyframeRemediationAttempts?.[shot.id]?.attempts??0)-saved.replanBaseline>=previousTextLimit
          && !["资产覆盖","场景承接"].includes(block.category);
      if(!wasLimited)continue;
      const last=round.generations.at(-1)!,original=getJobExecution(last.jobId),owner=original?.request.options?.pipelineOwner as {pipelineId?:string;runId?:string;shotNodeId?:string}|undefined;
      if(!original || original.job.targetId!==shot.id || original.job.capability!=="image" || owner?.pipelineId!==parent.id || owner.runId!==parent.run_id || owner.shotNodeId!==row.id)continue;
      let recheckStaleCandidate=false;
      if(safety){
        const error=original.job.error;
        if(original.job.status!=="failed" || block.sourceJobId!==original.job.id || !error
          || !(error.code==="IMAGE_SAFETY_REFUSED" || (["CODEX_IMAGE_FILE_MISSING","CODEX_IMAGE_RUN_FAILED"].includes(error.code) && isSelfHarmExecutionImageRefusal(error.message))))continue;
      }else{
        const candidate=last.assetId?getAsset(last.assetId):undefined,qc=candidate?getKeyframeImageQc(candidate.id):null;
        const output=fromJson<{assetId?:string}>(get<{output_json:string}>("SELECT output_json FROM jobs WHERE id=?",last.jobId)?.output_json??"{}",{});
        if(last.qc!=="failed" || original.job.status!=="succeeded" || output.assetId!==candidate?.id || !candidate || !existsSync(candidate.path)
          || candidate.jobId!==original.job.id || candidate.shotId!==shot.id || !qc || !["failed","stale"].includes(qc.status)
          || qc.manualReview?.valid || qc.manualReview?.decision==="revoke"
          || block.candidateAssetId!==candidate.id || block.repairEvidence?.sourceAssetId!==candidate.id
          || state.keyframeHardFailure?.remediationSignature!==block.inputSignature)continue;
        recheckStaleCandidate=qc.status==="stale";
      }
      const freshParent=reloadPipeline(parent),fresh=get<PipelineRow>("SELECT * FROM episode_shot_pipelines WHERE id=?",row.id);
      if(!freshParent || !["running","attention"].includes(freshParent.status) || freshParent.run_id!==parent.run_id
        || !fresh || fresh.run_id!==row.run_id || fresh.status!=="attention" || fresh.updated_at!==row.updated_at || fresh.active_job_id)continue;
      const next=clearActiveState(row,state);delete next.blockedInputSignature;
      if(recheckStaleCandidate){
        next.keyframeBlocks={...next.keyframeBlocks};delete next.keyframeBlocks[shot.id];
        next.keyframeEvidenceMigrations={...next.keyframeEvidenceMigrations,[shot.id]:{assetId:last.assetId!,sourceJobId:last.jobId,
          inputSignature:block.inputSignature,migratedAt:nowIso(),previousBlock:block,previousHardFailure:state.keyframeHardFailure}};
        delete next.keyframeHardFailure;
        next.activeAction="keyframe-image";next.activeTargetId=shot.id;
      }
      updatePipeline(fresh,{status:"running",error:null,finishedAt:null,state:next,...(recheckStaleCandidate?{activeJobId:last.jobId}:{}),
        message:recheckStaleCandidate?`${shot.code} 原候选质检依据已变化，重新质检已有图片；保留本轮 ${keyframeImageAttempts(round)}/${keyframeImageLimit(round)} 次生图`
          :`${shot.code} 已取消文字方案修正次数上限，沿用本轮 ${keyframeImageAttempts(round)}/${keyframeImageLimit(round)} 次生图和已有质检记录继续`},freshParent.status);
      if(freshParent.status==="attention")updatePipeline(freshParent,{status:"running",error:null,finishedAt:null,
        message:"文字方案修正不限次数，已接回原检查点；生图次数和其他镜头状态保留"});
      recordAutomationEvent({episodeId:row.episode_id,runId:row.run_id,targetId:shot.id,kind:"recovery",
        detail:{action:"text-plan-limit-removed",roundId:round.id,paidAttempts:keyframeImageAttempts(round),imageLimit:keyframeImageLimit(round)}});
    }
  }
}

/** Reconnect only a proved remaining image attempt; text exhaustion is not image exhaustion. */
async function reconnectRemainingKeyframeAttempts(yieldIfBusy:()=>Promise<void>|undefined) {
  for(const parent of all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status IN ('running','attention') AND stage='generate-keyframes'")) {
    const config=pipelineConfig(parent);
    if(config.runScope!=="production" || config.autoReviewEnabled===false
      || pipelineState(parent).manualShotHold || pipelineState(parent).episodeCancellation)continue;
    for(const row of shotRows(parent)) {
      await yieldIfBusy();
      const state=pipelineState(row),shot=row.scope_shot_id?getShot(row.scope_shot_id):undefined;
      if(!shot || row.status!=="attention" || row.active_job_id || pipelineLaneById.has(row.id)
        || !shotResumeScopeAllows(pipelineState(parent),row.run_id,row.id) || row.run_id!==parent.run_id
        || state.manualShotHold || state.episodeCancellation || state.assetDiscovery || state.assetRepair || state.keyframeRemediationJob
        || state.skippedTasks?.[shot.id] || state.propContinuityBlocks?.[shot.id] || hasInFlightKeyframeWork(shot.id)
        || listRejections("shot",shot.id).some(r=>!r.resolved) || usableSelectedAsset(shot.id,"image") || usableSelectedAsset(shot.id,"video"))continue;
      const code=fromJson<{code?:string}>(row.error_json,{}).code;
      const selected=selectedAssets(shot.id,"image"),qc=selected?getKeyframeImageQc(selected.id):null;
      const recheck=code==="KEYFRAME_IMAGE_REVIEW_FAILED" && state.resumedSelectedKeyframe?.assetId===selected?.id
        && Boolean(ownedFailedSelectedKeyframe(row,shot,selected,qc,state));
      if(!recheck && !(code==="KEYFRAME_REPAIR_REQUIRED" && keyframeExecutionRetryReady(state,shot)))continue;
      const round=currentKeyframeRound(state,shot.id);
      if(!round || keyframeImageAttempts(round)>=keyframeImageLimit(round))continue;
      if(recheck && (!selected?.jobId || !round.generations.some(g=>g.jobId===selected.jobId && g.assetId===selected.id)))continue;
      const freshParent=reloadPipeline(parent),fresh=get<PipelineRow>("SELECT * FROM episode_shot_pipelines WHERE id=?",row.id);
      if(!freshParent || !["running","attention"].includes(freshParent.status) || freshParent.run_id!==parent.run_id
        || !fresh || fresh.parent_pipeline_id!==parent.id || fresh.run_id!==parent.run_id
        || fresh.status!==row.status || fresh.updated_at!==row.updated_at || fresh.active_job_id)continue;
      const next=clearActiveState(row,state);delete next.blockedInputSignature;
      updatePipeline(row,{status:"running",error:null,finishedAt:null,state:next,
        message:`${shot.code} 已核对原轮剩余 ${keyframeImageLimit(round)-keyframeImageAttempts(round)} 次生图；接回原图质量修复，不重置次数`},freshParent.status);
      if(freshParent.status==="attention")updatePipeline(freshParent,{status:"running",error:null,finishedAt:null,
        message:"已核验的剩余生图尝试继续原检查点；其他人工阻断仍保留"});
    }
  }
}

function ownedFailedSelectedKeyframe(row:PipelineRow,shot:Shot,image:ReturnType<typeof selectedAssets>,
  qc:ReturnType<typeof getKeyframeImageQc>,state:PipelineState) {
  const round=currentKeyframeRound(state,shot.id),evidence=image?keyframeRepairEvidence(image.id,qc?.report):undefined;
  const original=image?.jobId?getJobExecution(image.jobId):undefined;
  const owner=original?.request.options?.pipelineOwner as {pipelineId?:string;runId?:string;shotNodeId?:string}|undefined;
  if(!image || qc?.status!=="failed" || qc.manualReview?.valid || qc.manualReview?.decision==="revoke"
    || !round?.generations.some(g=>g.jobId===image.jobId && g.assetId===image.id)
    || original?.job.status!=="succeeded" || owner?.pipelineId!==(row.parent_pipeline_id??row.id)
    || owner.runId!==row.run_id || owner.shotNodeId!==(row.scope_shot_id?row.id:undefined)
    || listRejections("shot",shot.id).some(r=>!r.resolved)
    || !evidence?.findings.some(f=>f.severity==="error")
    || !evidence.findings.filter(f=>f.severity==="error").every(f=>f.applicability==="applicable" && f.evidence.length
      && f.repair.instruction.trim() && ["rewrite-prompt","replan-shot","correct-asset"].includes(f.repair.action)))return;
  return {round,evidence};
}

/** A real pre-video QC refusal returns to the owned image repair round, never starts a fresh budget. */
async function reconnectFailedVideoKeyframes(yieldIfBusy:()=>Promise<void>|undefined) {
  for(const snapshot of all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status IN ('running','attention')")) {
    await yieldIfBusy();
    const parent=get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?",snapshot.id);
    if(!parent || parent.run_id!==snapshot.run_id || !["running","attention"].includes(parent.status))continue;
    const config=pipelineConfig(parent);
    if(config.executionMode!=="end-to-end" || config.runScope!=="production" || config.autoReviewEnabled===false)continue;
    for(const row of shotRows(parent)) {
      await yieldIfBusy();
      if(row.status!=="attention" || row.stage!=="generate-videos" || row.active_job_id || pipelineLaneById.has(row.id)
        || fromJson<{code?:string}>(row.error_json,{}).code!=="KEYFRAME_CONTINUITY_BLOCKED")continue;
      const state=pipelineState(row), shot=row.scope_shot_id?getShot(row.scope_shot_id):undefined;
      if(!shot || row.status!=="attention" || row.stage!=="generate-videos" || row.active_job_id || pipelineLaneById.has(row.id)
        || fromJson<{code?:string}>(row.error_json,{}).code!=="KEYFRAME_CONTINUITY_BLOCKED"
        || !shotResumeScopeAllows(pipelineState(parent),row.run_id,row.id) || existingVideoJob(shot.id)
        || submittedJimengJobWithoutVideo(shot.id) || usableSelectedAsset(shot.id,"video"))continue;
      const image=selectedAssets(shot.id,"image"), qc=image?getKeyframeImageQc(image.id):null;
      const original=image?.jobId?getJobExecution(image.jobId):undefined, owner=original?.request.options?.pipelineOwner as
        {pipelineId?:string;runId?:string;shotNodeId?:string}|undefined;
      const evidence=image?keyframeRepairEvidence(image.id,qc?.report):undefined, round=currentKeyframeRound(state,shot.id);
      if(!image || !original || original.job.status!=="succeeded" || owner?.pipelineId!==parent.id || owner.runId!==row.run_id
        || owner.shotNodeId!==row.id || !existsSync(image.path) || qc?.status!=="failed" || qc.manualReview?.valid
        || qc.manualReview?.decision==="revoke" || listRejections("shot",shot.id).some(r=>!r.resolved && r.assetId===image.id)
        || !evidence || !evidence.findings.every(f=>f.applicability==="applicable" && f.evidence.length>0
          && Boolean(f.repair.instruction.trim()) && ["rewrite-prompt","replan-shot","correct-asset"].includes(f.repair.action))
        || !round?.generations.some(g=>g.jobId===image.jobId && g.assetId===image.id))continue;
      const next=withKeyframeRound(state,shot.id,recordKeyframeQc(round,image.jobId!,image.id,"failed"));
      next.keyframeBlocks={...state.keyframeBlocks,[shot.id]:{...keyframeBlock(shot,"空间/剧情连续性",qc.report!.summary,image.id),repairEvidence:evidence}};
      next.keyframeHardFailure={shotId:shot.id,category:"空间/剧情连续性",consecutive:1,remediationSignature:keyframeInputSignature(shot),repairEvidence:evidence};
      delete next.blockedInputSignature;
      const remaining=keyframeImageLimit(round)-keyframeImageAttempts(round);
      // The current automatic selection failed current QC; retain the file as a candidate, not a usable selected reference.
      run("UPDATE assets SET selected=0 WHERE id=? AND shot_id=?",image.id,shot.id);
      updatePipeline(row,{status:remaining>0?"running":"attention",stage:"generate-keyframes",state:next,
        error:remaining>0?null:{code:"KEYFRAME_IMAGE_ROUND_EXHAUSTED",message:`${shot.code} 当前原轮 ${keyframeImageLimit(round)} 次生图已用完；需提供合格候选、人工复核或明确批准新轮预算。具体缺陷：${qc.report!.feedback}`},
        message:remaining>0?`${shot.code} 生视频前发现真实连续性缺陷，返回原图修复；原轮剩余 ${remaining} 次生图，须修复和审核后再生视频`
          :`${shot.code} 连续性缺陷已定位，原轮 ${keyframeImageLimit(round)} 次生图预算用完；已保留全部候选和审核。请复核/替换合格图或批准新轮，其余独立分支继续。`},parent.status);
      if(remaining>0 && parent.status==="attention")updatePipeline(parent,{status:"running",error:null,finishedAt:null,message:"原轮剩余预算内修复关键帧，其余独立分支继续"});
      recordAutomationEvent({episodeId:row.episode_id,runId:row.run_id,targetId:shot.id,kind:"recovery",
        detail:{action:"return-preflight-to-image-round",assetId:image.id,roundId:round.id,remainingPaidImages:remaining,result:remaining>0?"repairing":"needs-budget-decision"}});
    }
  }
}

function closeIndependentAssetPreparation(row:PipelineRow,state:PipelineState,result:string) {
  const branch=state.independentAssetPreparation!;
  const failure=state.assetPreparationFailures?.[branch.itemId];
  const next={...state,independentAssetPreparation:undefined,activeRecoveryKey:undefined,
    activeAction:branch.suspended.activeAction,activeTargetId:branch.suspended.activeTargetId,assetDiscovery:branch.suspended.assetDiscovery,
    ...(failure?{assetPreparationFailures:{...state.assetPreparationFailures,[branch.itemId]:{...failure,recoveredAt:nowIso(),result}}}:{}),
  };
  updatePipeline(row,{status:"attention",stage:branch.suspended.stage,state:next,activeJobId:branch.suspended.activeJobId,
    error:branch.suspended.error,message:independentAssetStatusMessage(branch.suspended.error.message,getAssetItem(branch.itemId)?.title??branch.itemId,"已就绪，原实体／质量决定仍需处理。")});
  recordAutomationEvent({episodeId:row.episode_id,runId:row.run_id,targetId:branch.itemId,kind:"recovery",
    detail:{action:"asset-branch-completed",result,originalGate:branch.suspended.error}});
}

function recordAssetImageFailure(row:PipelineRow,itemId:string,assetId:string,review:AutoReviewResult):never {
  const classified=repairableAssetImageReview(assetId,review), state=pipelineState(row);
  const repair={...classified,automatic:true};
  updatePipeline(row,{state:{...state,assetImageReviews:{...state.assetImageReviews,
    [itemId]:{assetId,checkedAt:nowIso(),review,...repair}}}});
  throw new PipelineApiError("ASSET_IMAGE_REVIEW_FAILED",
    `「${getAssetItem(itemId)?.title}」候选审核意见进入限次修正：${repair.feedback}`);
}

function retireApprovedAssetReview(row: PipelineRow, itemId: string): boolean {
  const item = getAssetItem(itemId);
  if (!item || !approvedAssetItemReady(item)) return false;
  const state = resolvedAssetPreparationState(row,clearActiveState(row,pipelineState(row)),itemId);
  updatePipeline(row,{activeJobId:null,error:null,state:{...state,assetPhases:{...state.assetPhases,[itemId]:"done"}},
    message:`「${item.title}」已有批准产物，保留原选择；迟到审核不撤下已采纳候选`});
  return true;
}

/** Final acceptance is an explicit policy decision, never a fabricated QC pass. */
function acceptFinalAssetCandidate(row: PipelineRow, item: NonNullable<ReturnType<typeof getAssetItem>>): boolean {
  const current = reloadPipeline(row), parent = current?.parent_pipeline_id ? get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", current.parent_pipeline_id) : current;
  if (!current || current.status !== "running" || current.run_id !== row.run_id || !parent || parent.run_id !== row.run_id
    || !["running", "attention"].includes(parent.status) || pipelineConfig(parent).runScope !== "production"
    || pipelineState(current).manualShotHold || !shotResumeScopeAllows(pipelineState(parent),parent.run_id,current.id)) return false;
  const liveItem = getAssetItem(item.id);
  if (!liveItem || approvedAssetItemReady(liveItem)) return false;
  if (!uniqueReferencedItems(row.episode_id,row.scope_shot_id?new Set([row.scope_shot_id]):undefined).some(ref=>ref.id===item.id)) return false;
  if (current.active_job_id && ["queued", "running"].includes(getJobExecution(current.active_job_id)?.job.status ?? "")) return false;
  const proof = ownedAssetReviewCandidate(liveItem,parent.id,row.run_id);
  if (!proof?.final) return false;
  const state = pipelineState(current), priorReview = state.assetImageReviews?.[item.id];
  const review = priorReview?.assetId === proof.asset.id ? priorReview.review
    : skippedAutoReview("policy", "末次候选按限次采纳规则批准；原审核记录和建议保留");
  const at = nowIso(), reason = `资产限次采纳：已使用 ${proof.paidAttempts}/${proof.limit} 次生成额度，末次候选按用户规则批准；审核状态 ${review.status}，不重复生图`;
  const ownedTransaction = !db.isTransaction;
  if (ownedTransaction) db.exec("BEGIN IMMEDIATE");
  try {
    const spec = fromJson<Record<string,unknown>>(liveItem.specJson, {});
    updateAssetItem(item.id, {specJson:toJson({...spec,assetReviewAcceptance:{policy:ASSET_FINAL_ACCEPTANCE_POLICY,
      assetId:proof.asset.id,jobId:proof.jobId,pipelineId:parent.id,runId:row.run_id,paidAttempts:proof.paidAttempts,
      limit:proof.limit,acceptedAt:at,review}})});
    const approved = approveAssetItem(item.id,proof.asset.id,{actor:"episode-automation",reason});
    if (!approved.ok) throw new PipelineApiError("ASSET_POLICY_APPROVAL_FAILED",approved.error);
    for (const rejection of listRejections("asset-item",item.id).filter(r=>!r.resolved && r.assetId===proof.asset.id))
      setRejectionResolved(rejection.id,true);
    const next = resolvedAssetPreparationState(current,clearActiveState(current,state),item.id);
    updatePipeline(current,{activeJobId:null,error:null,state:{...next,assetPhases:{...next.assetPhases,[item.id]:"done"},
      assetImageReviews:{...next.assetImageReviews,[item.id]:{assetId:proof.asset.id,checkedAt:at,review,automatic:false,
        feedback:priorReview?.feedback??reason,acceptancePolicy:ASSET_FINAL_ACCEPTANCE_POLICY,acceptedByPolicy:true}}},message:reason});
    recordAutomationEvent({episodeId:row.episode_id,runId:row.run_id,targetId:item.id,kind:"recovery",
      detail:{action:"asset-final-policy-approval",policy:ASSET_FINAL_ACCEPTANCE_POLICY,assetId:proof.asset.id,
        jobId:proof.jobId,paidAttempts:proof.paidAttempts,limit:proof.limit,reviewStatus:review.status,result:"approved-by-policy"}});
    if (ownedTransaction) db.exec("COMMIT");
    return true;
  } catch (error) { if (ownedTransaction) db.exec("ROLLBACK"); throw error; }
}

function resolvedAssetPreparationState(row:PipelineRow,state:PipelineState,itemId:string):PipelineState {
  const failure=state.assetPreparationFailures?.[itemId], item=getAssetItem(itemId);
  if(!failure || failure.recoveredAt || !item || !approvedAssetItemReady(item))return state;
  recordAutomationEvent({episodeId:row.episode_id,runId:row.run_id,targetId:itemId,kind:"recovery",
    detail:{action:"asset-preparation-recovered",sourceJobId:failure.jobId,previousCode:failure.code,
      result:"approved-asset-present",approvedAssetId:item.approvedAssetId}});
  return {...state,assetPreparationFailures:{...state.assetPreparationFailures,
    [itemId]:{...failure,recoveredAt:nowIso(),result:"approved-asset-present"}},
    recoveryIssues:Object.fromEntries(Object.entries(state.recoveryIssues??{}).map(([key,issue])=>[key,
      issue.runId===row.run_id && issue.code===failure.code && issue.message===failure.message
        ? {...issue,status:"resolved" as const,resolvedAt:nowIso(),nextCheckAt:undefined,
          resolutionEvidence:"approved-asset-present" as const}:issue]))};
}

async function tickPrepareAssets(baseUrl: string, row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  const pendingShots = pipelineShots(row).filter((shot) => !usableSelectedAsset(shot.id, "video"));
  if (pendingShots.length === 0) {
    const readiness = collectLatestShotVideosForAssembly(pipelineShots(row));
    if (readiness.pending.length > 0) {
      updatePipeline(row, { message: `等待 ${readiness.pending.length} 个分镜的最新视频结果后再总装：${readiness.pending.slice(0, 6).map((candidate) => candidate.code).join("、")}` });
      return;
    }
    if (!readiness.ready) {
      updatePipeline(row, { message: "最新视频结果尚未全部采集完成，暂不进入总装" });
      return;
    }
    advance(row, "create-assembly", readiness.collected > 0
      ? `已先采集 ${readiness.collected} 个分镜的最新视频；现有优选视频已经覆盖全镜，继续安全自动总装`
      : "现有优选视频已经覆盖全镜；跳过上游补全，继续安全自动总装");
    return;
  }
  let state = pipelineState(row);
  for(const id of Object.keys(state.assetPreparationFailures??{}))state=resolvedAssetPreparationState(row,state,id);
  if(toJson(state)!==row.state_json){updatePipeline(row,{state});row=reloadPipeline(row)!;}
  if (state.assetDiscovery) { tickRuntimeAssetDiscovery(row); return; }
  const pendingAsset = state.activeTargetId ? getAssetItem(state.activeTargetId) : undefined;
  if (pendingAsset && acceptFinalAssetCandidate(row,pendingAsset)) return;
  if (!state.independentAssetPreparation && startMountedIdentityInventory(row, config, pendingShots)) return;
  if (!state.independentAssetPreparation && startPropAppearance(row, config, pendingShots)) return;
  const skipped = skippedTargetIds(state);
  const pendingIds = new Set(pendingShots.map((shot) => shot.id));
  const roots=state.independentAssetPreparation?[getAssetItem(state.independentAssetPreparation.itemId)].filter((item):item is NonNullable<typeof item>=>Boolean(item))
    :uniqueReferencedItems(row.episode_id,pendingIds);
  const ordered=assetPreparationOrder(roots);
  if(ordered.errors.length)throw new PipelineApiError("ASSET_DEPENDENCY_DECISION",ordered.errors.join("；"),false);
  const referencedItems=ordered.items;
  const storyBlocked = referencedItems.filter((item) => propAssetPreparationIssue(item.id, pendingIds));
  if (!row.active_job_id) {
    const unresolved = state.independentAssetPreparation?undefined:pendingShots.find(shot => mountedDependencyAction(shot) === "inventory");
    if (unresolved && routeMountedDependency(row, config, unresolved)) return;
    const independent=state.independentAssetPreparation;
    const branchItem=independent?getAssetItem(independent.itemId):undefined;
    const identity=independent?.identityAudit;
    let identityVerified=false;
    if(identity)try {
      const job=getJobExecution(identity.jobId);
      identityVerified=job?.job.status==="succeeded"
        && assetDiscoveryInput(pendingShots[0].id,identity.input.trigger,"mounted",undefined,false,identity.input.mountedTargetIds).inputSignature===identity.input.inputSignature
        && mountedEvidenceAuditReceiptMatches(job.request,identity.input,identity.report)
        && parseMountedEvidenceAudit(job.job.output?.text??"",identity.input,identity.report).approved;
    }catch {/* Refused, stale or mismatched identities cannot authorize paid preparation. */}
    if(independent && (storyBlocked.length || (branchItem?.kind!=="prop" && !identityVerified))) {
      startRuntimeAssetDiscovery(row,config,pendingShots[0],"独立新资产出场核验；本镜其余实体争议仍保留","mounted",undefined,
        [independent.itemId]);return;
    }
  }
  const items = referencedItems.filter((item) => !skipped.has(item.id) && !storyBlocked.some((blocked) => blocked.id === item.id));
  const ready = items.filter(approvedAssetItemReady).length;
  const activeTarget = row.active_job_id && state.activeTargetId ? getAssetItem(state.activeTargetId) : undefined;
  const target = activeTarget ?? items.find((item) => !approvedAssetItemReady(item));
  updatePipeline(row, { progress: progressFor(row.stage, ready, referencedItems.length) });
  if (referencedItems.some((item) => skipped.has(item.id) && !approvedAssetItemReady(item)))
    throw new PipelineApiError("ASSET_PREPARATION_EXHAUSTED", "旧版跳过的资产尚未就绪，必须补齐，不能视作完成");
  // Multiple dependent checkpoints may have adopted the same already-submitted job.
  // The elected owner (or a human) can approve it before the follower is dispatched.
  // Retire only the follower's stale pointer; never audit/approve that asset again.
  if (activeTarget && approvedAssetItemReady(activeTarget)) {
    updatePipeline(row, { activeJobId: null,
      state: { ...clearActiveState(row, state), assetPhases: { ...state.assetPhases, [activeTarget.id]: "done" } },
      message: `共享资产「${activeTarget.title}」已就绪，接回已有审批，不重复审核或生成` });
    return;
  }
  if (!target) {
    if(state.independentAssetPreparation){closeIndependentAssetPreparation(row,state,"approved-asset-present");return;}
    if (state.assetRepair) {
      const repairShot = getShot(state.assetRepair.shotId);
      if (repairShot && listShotAssetRefs(repairShot.id).some((ref) => !ref.ready || !ref.resolvedPath || !existsSync(ref.resolvedPath))) {
        throw new PipelineApiError("ASSET_PREPARATION_EXHAUSTED", `${repairShot.code} 的挂载资产仍未就绪，不能把未完成资产计成完成。请核对作废、跳过或剧情冲突项。`);
      }
      advance(row, state.assetRepair.returnStage, "已挂载资产补齐完成，继续原生成检查点；已有成果全部保留",
        { ...completedMountedDependencyState(row, state), assetRepair: undefined });
      return;
    }
    const skippedNote = skipped.size > 0 ? `；已跳过 ${skipped.size} 个失败资产` : "";
    const storyNote = storyBlocked.length ? `；另有 ${storyBlocked.length} 个资产因剧情用途争议暂未生成，相关镜头仍须通过逐镜闸门` : "";
    advance(row, "write-keyframe-prompts", `本集引用的 ${items.length} 个可用资产均已批准${skippedNote}${storyNote}；开始逐镜编写关键帧提示词`,
      completedMountedDependencyState(row, state));
    return;
  }

  const phases = { ...(state.assetPhases ?? {}) };
  if (acceptFinalAssetCandidate(row,target)) return;
  if (isFormalCorrection(target) && !isLocalTextAdapter(getProfile(reviewProfileFor(config, true))?.adapter))
    throw new PipelineApiError("FORMAL_ASSET_VISUAL_REQUIRED", "正式资产修订需要视觉验收；当前通道不具备该能力，不先付费生成无法验收的修订图", false);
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
  const staleBrief=assetBriefFeedbackIssue(target.id,fromJson<Record<string,unknown>>(target.specJson,{}).aiDesignFeedbackSignature);
  const phase = row.active_job_id ? (state.activeAction === "asset-brief" ? "brief" : "image")
    : workflow?.status==="brief-required" || staleBrief ? "brief"
    : (hasBrief || reusableCandidate)
    ? (phases[target.id] === "done" ? "image" : phases[target.id] ?? "image")
    : "brief";
  const finishBrief = async (result: any, feedbackSignature?: string) => {
    const permit = row.active_job_id ? state.originalAssetBriefAuditResumes?.[row.active_job_id] : undefined;
    if (permit && originalAssetBriefAuditProof(row, state)?.sourceSeal !== permit.sourceSeal)
      throw new PipelineApiError("ASSET_BRIEF_AUDIT_RESUME_SOURCE_CHANGED", "原资产设定审核的请求、结果或重试链已变化；保留原稿，没有重新审核或生成", false);
    const review = await auditAssetBrief(config, target, result);
    const current = reloadPipeline(row);
    if (!current || current.run_id !== row.run_id || current.status !== "running") return;
    if (review.status === "fail") {
      updatePipeline(current, { state: { ...pipelineState(current), assetBriefFeedback: {
        ...pipelineState(current).assetBriefFeedback,
        [target.id]: [review.feedback, ...review.issues].filter(Boolean).join("；"),
      } } });
    }
    // Failed designs go back to the design stage. Appending a complaint is NOT approval.
    await applyAssetBrief(baseUrl, target.id, result, review, feedbackSignature);
    phases[target.id] = "image";
    const feedback = { ...pipelineState(current).assetBriefFeedback };
    delete feedback[target.id];
    updatePipeline(current, { activeJobId: null, state: { ...clearActiveState(current, pipelineState(current)),
      assetPhases: phases, assetBriefFeedback: feedback }, message: `已完善并审核「${target.title}」设定，准备生成候选图` });
  };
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
        reviewFeedback: state.assetBriefFeedback?.[target.id],
      });
      if (result.mode === "immediate" && result.result) {
        await finishBrief(result.result, result.feedbackSignature);
        return;
      }
      setActiveJob(row, activeJobIdFrom(result), "asset-brief", target.id, `正在完善资产设定：${target.title}`);
      return;
    }
    const task = await apiCall<any>(baseUrl, "POST", `/api/asset-items/${target.id}/design-brief/${row.active_job_id}`);
    if (task.status === "queued" || task.status === "running") {
      updatePipeline(row, { message: `正在完善资产设定：${target.title}` });
      return;
    }
    if (task.status === "retrying") {
      setActiveJob(row, activeJobIdFrom(task), "asset-brief", target.id, task.note ?? `正在修正「${target.title}」资产设定`);
      return;
    }
    if (task.status !== "succeeded" || !task.result) {
      throw new PipelineApiError(task.error?.code ?? "ASSET_BRIEF_FAILED", task.error?.message ?? `「${target.title}」资产设定失败`, task.error?.retryable);
    }
    await finishBrief(task.result, task.feedbackSignature);
    return;
  }

  if (phase === "image") {
    if (!row.active_job_id) {
      if (existingCandidate?.id) {
        updatePipeline(row, { state: { ...state, activeAction: "asset-image", activeTargetId: target.id }, message: `正在审核现有候选：${target.title}` });
        const review = await auditAssetImage(config, target, existingCandidate.path);
        const current = reloadPipeline(row);
        if (!current || current.run_id !== row.run_id || current.status !== "running") return;
        if (retireApprovedAssetReview(current,target.id)) return;
        if (review.status === "skipped" && !autoReviewAllowsProgress(review, {
          allowPolicySkip: config.autoReviewEnabled === false, allowCapabilitySkip: config.automationMode === "deepseek",
        })) throw unavailableAuditError(review, "ASSET_AUDIT_UNAVAILABLE", "资产图片审核暂不可用，保留原候选重审");
        if (review.status === "fail") {
          const reason = [review.feedback, ...review.issues].filter(Boolean).join("；") || "自动审核未通过";
          await apiCall(baseUrl, "POST", `/api/asset-items/${target.id}/reject`, { assetId: existingCandidate.id, reason });
          recordAssetImageFailure(current,target.id,existingCandidate.id,review);
          return;
        }
        await apiCall(baseUrl, "POST", `/api/asset-items/${target.id}/approve`, { assetId: existingCandidate.id });
        phases[target.id] = "done";
        updatePipeline(current, { state: { ...resolvedAssetPreparationState(current,clearActiveState(current,pipelineState(current)),target.id), assetPhases: phases }, message: `已自动批准现有候选：${target.title}` });
        return;
      }
      updatePipeline(row, { state: { ...state, activeAction: "asset-image", activeTargetId: target.id }, message: `正在生成资产候选：${target.title}` });
      if(assetGenerationJobs(target.id,row.parent_pipeline_id??row.id,row.run_id).length>=assetImageAttemptLimit(target.dramaId))
        throw new PipelineApiError("ASSET_IMAGE_BUDGET_EXHAUSTED",`「${target.title}」本轮 ${assetImageAttemptLimit(target.dramaId)} 张候选生成上限已用完；原任务和审核记录保留，需要人工决定追加预算或提供新候选`,false);
      const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/asset-items/${target.id}/generate`, {
        profileId: config.imageProfileId,
      });
      setActiveJob(row, activeJobIdFrom(queued), "asset-image", target.id, `正在生成资产候选：${target.title}`);
      return;
    }
    const { job } = await apiCall<{ job: PipelineJob }>(baseUrl, "GET", `/api/jobs/${row.active_job_id}`);
    // 旧版遗留的未提交候选任务被新门禁拦住时，自动回到设定阶段，而不是要求人工解锁。
    // 仅认本系统执行前门禁的明确错误，已提交或其它生成失败仍保留原恢复边界。
    if (job.status === "failed" && job.error?.code === "ASSET_BRIEF_APPROVAL_REQUIRED"
        && workflow?.status === "brief-required"
        && get<{ id: string }>(`SELECT id FROM jobs WHERE id=? AND target_type='asset-item'
          AND target_id=? AND capability='image' AND remote_task_id IS NULL`, row.active_job_id, target.id)) {
      const current = reloadPipeline(row);
      if (!current || current.run_id !== row.run_id || current.status !== "running") return;
      updatePipeline(current, { activeJobId: null, error: null,
        state: { ...clearActiveState(current, pipelineState(current)),
          assetPhases: { ...pipelineState(current).assetPhases, [target.id]: "brief" } },
        message: `「${target.title}」尚未完成 AI 设定，自动先完善，再生成候选；原未提交任务记录保留` });
      return;
    }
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
    const current = reloadPipeline(row);
    if (!current || current.run_id !== row.run_id || current.status !== "running") return;
    if (retireApprovedAssetReview(current,target.id)) return;
    if (imageReview.status === "skipped" && !autoReviewAllowsProgress(imageReview, {
      allowPolicySkip: config.autoReviewEnabled === false, allowCapabilitySkip: config.automationMode === "deepseek",
    })) throw unavailableAuditError(imageReview, "ASSET_AUDIT_UNAVAILABLE", "资产图片审核暂不可用，保留原候选重审");
    if (imageReview.status === "fail") {
      const reason = [imageReview.feedback, ...imageReview.issues].filter(Boolean).join("；") || "自动审核未通过";
      await apiCall(baseUrl, "POST", `/api/asset-items/${target.id}/reject`, { assetId, reason });
      recordAssetImageFailure(current,target.id,assetId,imageReview);
      return;
    }
    await apiCall(baseUrl, "POST", `/api/asset-items/${target.id}/approve`, { assetId });
    phases[target.id] = "done";
    updatePipeline(row, {
      activeJobId: null,
      state: { ...resolvedAssetPreparationState(current,clearActiveState(current,pipelineState(current)),target.id), assetPhases: phases },
      message: imageReview.status === "skipped"
        ? `已生成并自动批准资产：${target.title}；图片 AI 审核已跳过（${imageReview.skippedReason ?? "审核组合不支持图片"}）`
        : `已生成并通过自动审核资产：${target.title}`,
    });
  }
}

/** Video text review is a rewrite/review loop, never an append-and-submit shortcut. */
async function tickVideoPromptStage(baseUrl: string, row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  let state = pipelineState(row);
  if (state.videoPromptTransportRetry && Date.parse(state.videoPromptTransportRetry.retryAt) > Date.now()) return;
  // A director regeneration may keep its old selected video while its prompt
  // is rewritten and re-audited. Normally selected-video shots are skipped.
  const directorShots = new Set((state.directorRegeneration?.tasks ?? []).map(task => task.shotId));
  const shots = pipelineShots(row).filter((shot) =>
    !usableSelectedAsset(shot.id, "video") || directorShots.has(shot.id));
  const repairs = { ...(state.videoPromptRepairs ?? {}) };
  const sourceOf = (shot: Shot) => videoSourceSignature(shot, config.jimengModel ?? "");
  const exhausted = (shot: Shot) => {
    if (continuousRepairEnabled()) return false;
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
    } else if (state.directorRegeneration) {
      advance(row, "director-review", "导演返工所需的视频提示词已重写并复审通过；回到原返工任务生成视频", state);
    } else advance(row, "generate-videos", "视频独立提示词已完成审核；开始逐镜生成视频");
    return;
  }
  const previousRepair = repairs[shot.id]?.sourceSignature === sourceOf(shot) ? repairs[shot.id] : undefined;
  const feedback = dedupeVideoPromptRepairFeedback(previousRepair?.feedback ?? "");
  if (previousRepair && previousRepair.feedback !== feedback) {
    repairs[shot.id] = { ...previousRepair, feedback };
    updatePipeline(row, { state: { ...state, videoPromptRepairs: repairs } });
    row = reloadPipeline(row)!;
    state = pipelineState(row);
  }
  const prepared = prepareShotPromptRequest(shot.id, "video", {
    videoModel: config.jimengModel, videoProfileId: config.videoProfileId, reviewFeedback: feedback,
  });
  if (!prepared.ok) throw new PipelineApiError(prepared.error.code, prepared.error.message);
  const promptResume = state.cancelledPromptResumes?.[shot.id];
  const workflowId = videoPromptWorkflowId(row.run_id, shot.id, prepared.request.videoSourceSignature,
    repairs[shot.id]?.sourceSignature === sourceOf(shot) ? repairs[shot.id].attempts : 0)
    + (promptResume?.target === "video" ? `:resume:${promptResume.jobId}` : "");
  const checkpoint = (phase: "writing" | "audit" | "saving", jobId = row.active_job_id): boolean => {
    const latest = reloadPipeline(row);
    if (!latest || latest.status !== "running" || latest.run_id !== row.run_id) return false;
    const fresh = pipelineState(latest);
    updatePipeline(latest, { activeJobId: jobId, state: { ...fresh,
      activeAction: "video-prompt", activeTargetId: shot.id,
      videoPromptWorkflows: { ...fresh.videoPromptWorkflows, [shot.id]: { id: workflowId, jobId: jobId ?? undefined, phase } },
    } });
    row = reloadPipeline(row)!;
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
      throw unavailableAuditError(review, "VIDEO_PROMPT_AUDIT_UNAVAILABLE", "文字审核不可用，候选保留，未放行生视频");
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
      model: prepared.request.videoModel, feedback,
      notBefore: promptResume?.target === "video" ? promptResume.resumedAt : row.created_at });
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
  const task = await apiCall<any>(baseUrl, "POST", `/api/shots/${shot.id}/write-prompt/codex/${row.active_job_id}`);
  if (pipelineState(row).videoPromptTransportRetry) {
    const fresh = pipelineState(row); delete fresh.videoPromptTransportRetry;
    updatePipeline(row, { state: fresh, message: `${shot.code} 本机连接已恢复；继续原写作/审核任务` });
    const latest = reloadPipeline(row);
    if (!latest) return;
    row = latest;
  }
  if (task.status === "queued" || task.status === "running") return;
  if (task.status === "retrying") { setActiveJob(row, activeJobIdFrom(task), "video-prompt", shot.id, task.note); return; }
  if (task.status !== "succeeded" || !task.result?.prompt) {
    if (task.error?.code === "VIDEO_PROMPT_SOURCE_CHANGED" || task.error?.message?.includes("写作期间")) {
      updatePipeline(row, { activeJobId: null, state: clearActiveState(row, state), message: `${shot.code} 依据变化，重新发起文字写作` });
      return;
    }
    throw new PipelineApiError(task.error?.code ?? "PROMPT_FAILED", task.error?.message ?? "视频提示词没有返回可用结果", task.error?.retryable);
  }
  await finish(task.result);
}

async function tickPromptStage(
  baseUrl: string,
  row: PipelineRow,
  config: EpisodePipelineConfig,
  target: "keyframe" | "video",
): Promise<void> {
  if (pipelineState(row).assetDiscovery) { tickRuntimeAssetDiscovery(row); return; }
  if (!row.active_job_id) {
    // Prompt stages can also be resumed after a mounted reference was withdrawn.
    // Do not repeatedly rewrite against a missing dependency, or replace a paid
    // video already in flight with upstream work.
    for (const shot of pipelineShots(row)) {
      if (usableSelectedAsset(shot.id, "video") || (target === "keyframe" && usableSelectedAsset(shot.id, "image"))
        || existingVideoJob(shot.id) || submittedJimengJobWithoutVideo(shot.id)) continue;
      if (routeMountedDependency(row, config, shot)) return;
    }
  }
  if (target === "video") return tickVideoPromptStage(baseUrl, row, config);
  const shots = pipelineShots(row);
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
      promptResumeId: state.cancelledPromptResumes?.[shot.id]?.target === target
        ? `${row.run_id}:${row.id}:${state.cancelledPromptResumes[shot.id]!.jobId}` : undefined,
    });
    setActiveJob(row, activeJobIdFrom(queued), `${target}-prompt`, shot.id, `正在编写 ${shot.code} ${target === "keyframe" ? "关键帧" : "视频"}提示词`);
    return;
  }
  const task = await apiCall<any>(baseUrl, "POST", `/api/shots/${shot.id}/write-prompt/codex/${row.active_job_id}`);
  if (task.status === "queued" || task.status === "running") {
    updatePipeline(row, { message: `正在编写 ${shot.code} ${target === "keyframe" ? "关键帧" : "视频"}提示词` });
    return;
  }
  if (task.status === "retrying") {
    setActiveJob(row, activeJobIdFrom(task), `${target}-prompt`, shot.id, task.note ?? `${shot.code} 提示词正在自动修正`);
    return;
  }
  if (task.status !== "succeeded" || !task.result?.prompt) {
    throw new PipelineApiError(task.error?.code ?? "PROMPT_FAILED", task.error?.message ?? `${shot.code} 提示词没有返回可用结果`, task.error?.retryable);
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

/** A source at its natural keyframe gate also needs current Last evidence.
 * The authorized waiting child owns this read-only review, even if an earlier
 * single-shot resume excluded the source from generation. It cannot release
 * the gate, a deliberate hold, or authorize source regeneration. */
function completedKeyframeDependency(row: PipelineRow, allowAttention = false) {
  if (!row.scope_shot_id || row.stage !== "generate-keyframes" || row.active_job_id) return;
  if (pipelineState(row).manualShotHold || pipelineState(row).episodeCancellation) return;
  const relation = sceneRelation(row.scope_shot_id);
  if (relation?.mode !== "continuous" || relation.ready || !relation.previousShotId) return;
  const source = get<PipelineRow>(`SELECT * FROM episode_shot_pipelines
    WHERE parent_pipeline_id=? AND run_id=? AND scope_shot_id=?`, row.parent_pipeline_id!, row.run_id, relation.previousShotId);
  const parent = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", row.parent_pipeline_id!);
  if (!parent || !(parent.status === "running" || allowAttention && parent.status === "attention") || parent.run_id !== row.run_id
    || pipelineConfig(parent).runScope !== "production"
    || !shotResumeScopeAllows(pipelineState(parent), row.run_id, row.id)
    || !source || source.active_job_id || pipelineLaneById.has(source.id)
    || pipelineState(source).manualShotHold || pipelineState(source).episodeCancellation
    || !(source.status === "completed" && pipelineConfig(parent).executionMode === "end-to-end"
      && shotResumeScopeAllows(pipelineState(parent), row.run_id, source.id)
      || source.status === "paused" && source.stage === "keyframe-review"
      && shouldStopAtKeyframeGate(pipelineConfig(parent).executionMode!, pipelineConfig(parent).runScope!))) return;
  const image = selectedAssets(source.scope_shot_id!, "image");
  return { shotId: source.scope_shot_id!, source, parent, image, qc: image ? getKeyframeImageQc(image.id) : null, reason: relation.reason };
}

/** A verified content failure may use only the source's remaining owned round.
 * Preserve its paid video/receipt, quarantine it from readiness, and repair under
 * the source checkpoint. No new round, counter reset, or replay of the old video. */
function repairCompletedKeyframeDependency(row: PipelineRow, dependency: NonNullable<ReturnType<typeof completedKeyframeDependency>>): boolean {
  const { source, parent, image, qc, shotId } = dependency;
  // A gate authorizes review of its existing selection, never generation or
  // video replacement outside the saved scope.
  if (source.status !== "completed" || pipelineConfig(parent).executionMode !== "end-to-end"
    || !shotResumeScopeAllows(pipelineState(parent), row.run_id, source.id)) return false;
  const state = pipelineState(source), shot = getShot(shotId), video = selectedAssets(shotId, "video");
  let round = currentKeyframeRound(state, shotId);
  const lifetime = state.keyframeRemediationAttempts?.[shotId]?.attempts ?? 0;
  if (pipelineConfig(parent).autoReviewEnabled === false || !reviewProfileFor(pipelineConfig(parent), true)
    || !shot || !image?.jobId || !video?.jobId || !existsSync(video.path) || !qc || qc.status !== "failed"
    || qc.report?.version !== "keyframe-image-qc-v3" || qc.report.reviewContractVersion !== REVIEW_CONTRACT_VERSION
    || qc.report.continuitySignature !== qc.reviewSignature || qc.manualReview?.signature === qc.reviewSignature
    || listRejections("shot", shotId).some(rejection => !rejection.resolved)
    || hasInFlightKeyframeWork(shotId) || state.assetDiscovery || state.assetRepair || state.keyframeRemediationJob
    || state.dependencyKeyframeRepair?.reviewSignature === qc.reviewSignature
    || round && !round.generations.some(generation => generation.jobId === image.jobId && generation.assetId === image.id)
    || !canReplanKeyframe(round, lifetime)
    || getJobExecution(image.jobId)?.job.status !== "succeeded" || getJobExecution(video.jobId)?.job.status !== "succeeded") return false;
  const repairEvidence = keyframeRepairEvidence(image.id, qc.report);
  if (!repairEvidence?.findings.some(finding => finding.severity === "error"
    && ["replan-shot", "rewrite-prompt", "correct-asset"].includes(finding.repair.action))) return false;
  const signature = keyframeInputSignature(shot);
  if (!round) {
    const original = getJobExecution(image.jobId)!;
    if ((original.job.output as { assetId?: string } | null)?.assetId !== image.id) return false;
    // Adopt the paid legacy image as attempt one without losing its receipt.
    round = recordKeyframeGeneration(newKeyframeRound(newId("kround"), nowIso(), 0, imageAttemptLimitForShot(shotId)), image.jobId,
      String(original.request.options?.keyframeSourceSignature ?? signature));
  }
  const next = withKeyframeRound(clearActiveState(source, state), shotId, recordKeyframeQc(round, image.jobId, image.id, "failed"));
  updatePipeline(source, { status: "running", stage: "generate-keyframes", activeJobId: null, finishedAt: null, error: null,
    state: { ...next, dependencyKeyframeRepair: { status: "repairing", requesterId: row.id,
      sourceImageId: image.id, sourceVideoId: video.id, sourceVideoJobId: video.jobId, reviewSignature: qc.reviewSignature!, startedAt: nowIso() },
      keyframeBlocks: { ...next.keyframeBlocks, [shotId]: { ...keyframeBlock(shot, "前镜内容修复", qc.report.summary),
        candidateAssetId: image.id, repairEvidence, inputSignature: signature } },
      keyframeHardFailure: { shotId, category: "前镜内容修复", consecutive: 1, remediationSignature: signature, repairEvidence } },
    message: `${shot.code} 前镜复审发现真实内容冲突，使用原轮剩余预算自动修复；原视频保留为候选，修复图与替换视频仍须审核` }, parent.status);
  const waiting = clearActiveState(row, pipelineState(row));
  delete waiting.blockedInputSignature;
  waiting.recoveryIssues = Object.fromEntries(Object.entries(waiting.recoveryIssues ?? {}).map(([key, issue]) => [key,
    issue.code === "KEYFRAME_DEPENDENCY_REVIEW_BLOCKED" ? { ...issue, category: "dependency", action: "prepare-dependency",
      status: "waiting_dependency", resolvedAt: undefined, nextCheckAt: nowIso() } : issue]));
  updatePipeline(row, { status: "running", finishedAt: null, error: null,
    state: waiting, message: `前镜 ${shot.code} 已进入原检查点限次修复，完成后自动解除 Last 等待` }, parent.status);
  if (parent.status === "attention") updatePipeline(parent, { status: "running", error: null, finishedAt: null,
    message: "前镜原轮仍有修复预算，已自动接入原内容修复链路；历史素材和任务保留" });
  return true;
}

async function reviewCompletedKeyframeDependency(row: PipelineRow, config: EpisodePipelineConfig): Promise<boolean> {
  const dependency = completedKeyframeDependency(row);
  if (!dependency) return false;
  const { shotId, image, qc } = dependency;
  const source = getShot(shotId)!;
  const block = (message: string) => new PipelineApiError("KEYFRAME_DEPENDENCY_REVIEW_BLOCKED",
    `${source.code} 后镜所需原关键帧仍不可用：${message}；请处理前镜候选，本镜随后自动接续，原成果与检查点保留`, false);
  if (!image || !existsSync(image.path)) throw block(dependency.reason);
  if (qc?.manualReview?.decision === "revoke" && qc.manualReview.signature === qc.reviewSignature
    || listRejections("shot", shotId).some(rejection => !rejection.resolved)) throw block("存在未解除的人工驳回，请在前镜候选中处理");
  if (qc?.status === "failed") {
    if (repairCompletedKeyframeDependency(row, dependency)) return true;
    throw block(qc.report?.summary ?? "原关键帧质检未通过，请在前镜候选中处理");
  }
  if (qc?.status === "error" && qc.error?.retryable === false) throw block(qc.error.message);
  const profileId = config.autoReviewEnabled !== false ? keyframeReviewProfileFor(config) : undefined;
  if (!profileId) throw block("没有启用可用的图片复审通道，请配置审核或人工复核前镜");
  const record = { shotId, assetId: image.id, inputSignature: qc?.reviewSignature, status: "running", checkedAt: nowIso() };
  const state = pipelineState(row);
  updatePipeline(row, { state: { ...state, activeAction: "dependency-keyframe-review", activeTargetId: shotId,
    dependencyReviews: { ...state.dependencyReviews, [image.id]: record } },
    message: `正在自动复审前镜 ${source.code} 原优选图，解除 Last 承接等待；原成果及整集确认门槛保留，不重复生图` });
  const reviewed = await runKeyframeImageQc(shotId, image.id, { profileId,
    force: Boolean(qc?.report && qc.report.version !== "keyframe-image-qc-v3") });
  const current = reloadPipeline(row);
  if (!current || current.status !== "running" || current.run_id !== row.run_id) return true;
  const fresh = pipelineState(current);
  updatePipeline(current, { state: { ...fresh, dependencyReviews: { ...fresh.dependencyReviews,
    [image.id]: { ...record, status: reviewed.status, checkedAt: nowIso() } } } });
  if (reviewed.status === "running" || reviewed.status === "pending") return true;
  if (!keyframeQcAccepted(reviewed)) {
    if (reviewed.status === "error" || reviewed.status === "stale") throw new PipelineApiError(
      reviewed.error?.code ?? "KEYFRAME_IMAGE_QC_ERROR", `${source.code} 原图复审暂未完成：${reviewed.error?.message ?? "审核依据变化"}`,
      reviewed.error?.retryable ?? true);
    const failed = completedKeyframeDependency(current);
    if (failed && repairCompletedKeyframeDependency(current, failed)) return true;
    throw block(reviewed.report?.summary ?? "原图复审未通过，请在前镜候选中处理");
  }
  const latest = reloadPipeline(current);
  if (latest?.status === "running") updatePipeline(latest, { state: clearActiveState(latest, pipelineState(latest)), error: null,
    message: `${source.code} 原优选图复审通过，下一检查点继续本镜 Last 承接；没有重置生成预算` });
  return true;
}

async function tickGenerationStage(
  baseUrl: string,
  row: PipelineRow,
  config: EpisodePipelineConfig,
  capability: "image" | "video",
): Promise<void> {
  const shots = pipelineShots(row);
  const state = pipelineState(row);
  if (capability === "image" && state.manualKeyframeContinuation?.status === "reviewing") {
    await reviewManualKeyframeContinuation(row, config); return;
  }
  if (capability === "image" && await reviewCompletedKeyframeDependency(row, config)) return;
  if (capability === "image" && row.scope_shot_id && !row.active_job_id && config.autoReviewEnabled === false
    && !state.assetDiscovery && !state.assetRepair && !state.keyframeRemediationJob && !state.manualShotHold
    && !state.resumedSelectedKeyframe && !hasInFlightKeyframeWork(row.scope_shot_id)) {
    const shot = shots.find(candidate => candidate.id === row.scope_shot_id);
    const image = shot && selectedAssets(shot.id, "image"), qc = image && getKeyframeImageQc(image.id);
    if (image && qc?.status === "stale" && !keyframeQcAccepted(qc)) throw new PipelineApiError(
      "KEYFRAME_IMAGE_QC_UNAVAILABLE", `${shot!.code} 原优选图跨镜质检已过期，需配置审核或人工复核；不重新生图`, false);
  }
  if (capability === "image" && row.scope_shot_id && !row.active_job_id && !state.resumedSelectedKeyframe
    && !state.assetDiscovery && !state.keyframeRemediationJob && !state.manualShotHold && config.autoReviewEnabled !== false) {
    const shot = shots.find(candidate => candidate.id === row.scope_shot_id);
    const image = shot && selectedAssets(shot.id, "image"), qc = image && getKeyframeImageQc(image.id);
    const relation = shot && sceneRelation(shot.id);
    if (shot && image && existsSync(image.path) && qc?.status === "stale" && !keyframeQcAccepted(qc)
      && !hasInFlightKeyframeWork(shot.id) && !(relation?.mode === "continuous" && !relation.ready)) {
      updatePipeline(row, { state: { ...state, resumedSelectedKeyframe: { assetId: image.id } },
        message: `${shot.code} 前序依据已更新，自动接回原优选图复审；保留原图与生图次数，不重新生成` });
      return;
    }
  }
  // Reconcile recovered media BEFORE pre-submission checks. Lost pointers / late callbacks
  // must not turn a completed paid task into attention, another submission, or a skipped shot.
  if (capability === "image" && state.resumedSelectedKeyframe && !row.active_job_id) {
    const shot = shots[0], image = shot && selectedAssets(shot.id, "image");
    if (!shot || image?.id !== state.resumedSelectedKeyframe.assetId || !existsSync(image.path)) {
      const next = { ...state }; delete next.resumedSelectedKeyframe;
      updatePipeline(row, { state: next, message: "续跑期间优选图已变化，按当前原检查点重新核对" }); return;
    }
    const profileId = keyframeReviewProfileFor(config);
    if (!profileId) throw new PipelineApiError("KEYFRAME_IMAGE_QC_UNAVAILABLE", "原优选图跨镜质检已过期，需配置审核通道或人工复核；不重新生图");
    updatePipeline(row, { message: `${shot.code} 正在更新原优选图跨镜质检；不重放旧生图或资产发现任务` });
    const qc = await runKeyframeImageQc(shot.id, image.id, { profileId });
    const owner = reloadPipeline(row);
    if (!owner || owner.status !== "running" || selectedAssets(shot.id, "image")?.id !== image.id) return;
    if (qc.status === "running" || qc.status === "pending") return;
    if (!keyframeQcAccepted(qc)) {
      const fresh=pipelineState(owner),repair=ownedFailedSelectedKeyframe(owner,shot,image,qc,fresh);
      if(repair) {
        const {round,evidence}=repair;
        const next=withKeyframeRound(clearActiveState(owner,fresh),shot.id,recordKeyframeQc(round,image.jobId!,image.id,"failed"));
        delete next.resumedSelectedKeyframe;delete next.blockedInputSignature;
        const reason=[qc.report?.feedback,...(qc.report?.hardIssues??[])].filter(Boolean).join("；")||qc.report?.summary||"原优选图重审未通过";
        const category=keyframeFailureCategory(qc.report?.hardIssues??[]);
        next.keyframeBlocks={...next.keyframeBlocks,[shot.id]:{...keyframeBlock(shot,category,reason,image.id),repairEvidence:evidence}};
        next.keyframeHardFailure={shotId:shot.id,category,consecutive:1,remediationSignature:keyframeInputSignature(shot),repairEvidence:evidence};
        const remaining=keyframeImageLimit(round)-keyframeImageAttempts(round);
        run("UPDATE assets SET selected=0 WHERE id=? AND shot_id=?",image.id,shot.id);
        updatePipeline(owner,{status:remaining>0?"running":"attention",activeJobId:null,state:next,
          error:remaining>0?null:{code:"KEYFRAME_IMAGE_ROUND_EXHAUSTED",message:reason},
          message:`${shot.code} 原优选图重审发现实际缺陷：${reason}。本轮已生图 ${keyframeImageAttempts(round)}/${keyframeImageLimit(round)} 次；${remaining>0?"接回自动修复，逐张质检后再优选":"次数已用完，需要人工处理"}`});
        return;
      }
      throw new PipelineApiError(qc.error?.code ?? "KEYFRAME_IMAGE_REVIEW_FAILED",
        `${shot.code} 原优选图重审未通过：${qc.error?.message ?? qc.report?.feedback ?? qc.report?.summary ?? "缺少可自动修复的审核依据，请复核当前图"}`, qc.status === "error");
    }
    const next = { ...pipelineState(owner) }; delete next.resumedSelectedKeyframe;
    updatePipeline(owner, { state: next, message: `${shot.code} 原优选图跨镜质检已更新，继续当前成果` }); return;
  }
  if (state.assetDiscovery) { tickRuntimeAssetDiscovery(row); return; }
  if (capability === "image" && startPropAppearance(row, config, shots)) return;
  if (capability === "video") {
    const repair = state.activeTargetId && dependencyRepairForShot(state.activeTargetId);
    if (repair && (row.active_job_id === repair.sourceVideoJobId || state.pendingVideoIdentityQcAssetId === repair.sourceVideoId)) {
      updatePipeline(row, { activeJobId: null, state: clearActiveState(row, state),
        message: "前镜修复保留的旧视频已脱离回收循环；等待替换视频或人工确认当前优选" });
      return;
    }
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
        if (result.status === "blocked") {
          // The original Job may have been rediscovered after a checkpoint lost
          // its pointer. Persist its exact identity before recording attention so
          // a later repair can reconnect the same Job instead of stranding it.
          if (row.active_job_id !== jobId) updatePipeline(row, { activeJobId: jobId,
            state: { ...state, activeAction: "video", activeTargetId: recovered.id } });
          throw new PipelineApiError(
            result.code ?? (getJimengBrowserTask(jobId)?.submittedAt ? "JIMENG_SUBMITTED_RESULT_UNRESOLVED" : "VIDEO_RESULT_UNRESOLVED"),
            `${recovered.code} 原任务 ${jobId}：${result.message}`, result.retryable);
        }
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
  // Missing machine-readable evidence is not a request to buy a new image.
  // Audit the already selected source once per input version; real failures stay blocked.
  if (!row.active_job_id && config.autoReviewEnabled !== false && reviewProfileFor(config, true)) {
    const evidence = Object.keys(propContinuityBlocks).flatMap(propEvidenceAuditTargets).find((target) => {
      const previous = state.propEvidenceAudits?.[target.assetId];
      return !previous || previous.inputSignature !== target.inputSignature || ["running", "pending", "error"].includes(previous.status);
    });
    if (evidence) {
      const previous = state.propEvidenceAudits?.[evidence.assetId];
      const attempts = previous?.inputSignature === evidence.inputSignature ? previous.attempts + 1 : 1;
      updatePipeline(row, { state: { ...state, activeAction: "prop-evidence-audit", activeTargetId: evidence.shotId,
        propEvidenceAudits: { ...state.propEvidenceAudits, [evidence.assetId]: { inputSignature: evidence.inputSignature, attempts, status: "running" } } },
        message: `正在从已优选图核验 ${evidence.propNames.join("、")} 的真实状态；不重新生图` });
      const qc = await runKeyframeImageQc(evidence.shotId, evidence.assetId, { profileId: keyframeReviewProfileFor(config), force: true });
      const current = reloadPipeline(row);
      if (!current || current.run_id !== row.run_id || current.status !== "running") return;
      const fresh = pipelineState(current);
      updatePipeline(current, { state: { ...fresh, propEvidenceAudits: { ...fresh.propEvidenceAudits,
        [evidence.assetId]: { inputSignature: evidence.inputSignature, attempts, status: qc.status } } } });
      if (qc.status === "error") throw new PipelineApiError(qc.error?.code ?? "KEYFRAME_IMAGE_QC_ERROR",
        `原优选图道具状态补审未完成：${qc.error?.message ?? "审核服务异常"}`, qc.error?.retryable);
      if (qc.status !== "running" && qc.status !== "pending") {
        const updated = reloadPipeline(row);
        if (!updated) return;
        updatePipeline(updated, { state: clearActiveState(updated, pipelineState(updated)),
          message: "原优选图证据已核验；下一检查点按实际状态转移重新判定，不自动越过真实冲突" });
      }
      return;
    }
  }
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
  if (capability === "image" && !row.active_job_id) {
    // A dependency block is not a rejected image. Reconnect the real mounted
    // drafts, or independently resolve their narrative names before preparation.
    const dependencyBlock = Object.values(keyframeBlocks).find(block => block.category === "资产覆盖" && !block.repairEvidence);
    const dependencyShot = dependencyBlock && shots.find(candidate => candidate.id === dependencyBlock.shotId);
    if (dependencyShot && !propContinuityBlocks[dependencyShot.id]) {
      const original = get<{ id: string }>(`SELECT id FROM jobs WHERE target_type='shot' AND target_id=?
        AND capability='image' AND status IN ('queued','running') ORDER BY created_at LIMIT 1`, dependencyShot.id);
      if (original) {
        updatePipeline(row, { message: `${dependencyShot.code} 原生图任务 ${original.id} 尚在途，等待原任务终态；不补图、不覆盖原任务` }); return;
      }
      const missing = listShotAssetRefs(dependencyShot.id).filter(ref => !ref.ready || !ref.resolvedPath || !existsSync(ref.resolvedPath));
      if (startMountedIdentityInventory(row, config, [dependencyShot])) return;
      const repairable = repairableMountedAssets(dependencyShot);
      if (repairable.length) { returnToAssetPreparation(row, dependencyShot, repairable); return; }
      const episode = getEpisode(dependencyShot.episodeId);
      if (missing.some(ref => { const item = getAssetItem(ref.itemId);
        return !item || item.status === "archived" || (item.dramaId && item.dramaId !== episode?.dramaId); }))
        throw new PipelineApiError("ASSET_REFERENCE_UNAVAILABLE", "本镜挂载含已作废、已删除或跨剧资产；请修正引用，不重写画面或恢复作废资产", false);
      if (missing.some(ref => propAssetPreparationIssue(ref.itemId, new Set([dependencyShot.id])))) {
        startRuntimeAssetDiscovery(row, config, dependencyShot, dependencyBlock!.reason, "inventory"); return;
      }
      if (assetCoverageBasis(dependencyShot.id) !== "current") {
        startRuntimeAssetDiscovery(row, config, dependencyShot, dependencyBlock!.reason, "inventory"); return;
      }
      const coverageIssue = keyframeAssetCoverageIssue(dependencyShot);
      if (coverageIssue) { startRuntimeAssetDiscovery(row, config, dependencyShot, coverageIssue); return; }
      const nextBlocks = { ...keyframeBlocks }; delete nextBlocks[dependencyShot.id];
      updatePipeline(row, { state: { ...state, keyframeBlocks: nextBlocks },
        message: `${dependencyShot.code} 当前挂载和就绪已实际核对，解除旧资产覆盖拦截；内容审核与原修复预算不变` }); return;
    }
    const assetBlock = Object.values(keyframeBlocks).find(block => requiresAssetCorrection(block.repairEvidence));
    const blockedShot = assetBlock && shots.find(candidate => candidate.id === assetBlock.shotId);
    if (assetBlock && blockedShot) {
      startRuntimeAssetDiscovery(row, config, blockedShot, structuredRepairContext(assetBlock.repairEvidence), "repair",
        assetBlock.repairEvidence?.sourceAssetId ?? assetBlock.candidateAssetId);
      return;
    }
  }
  const oldSkippedKeyframe = capability === "image"
    ? Object.values(state.skippedTasks ?? {}).find((task) => task.stage === "generate-keyframes" && shots.some((shot) => shot.id === task.targetId && !usableSelectedAsset(shot.id, "image")))
    : undefined;
  if (oldSkippedKeyframe) throw new PipelineApiError("KEYFRAME_PREVIOUSLY_SKIPPED",
    `${oldSkippedKeyframe.label} 曾因「${oldSkippedKeyframe.code}」被跳过，但没有通过质检的优选关键帧。现在禁止将其计为阶段完成；请在任务清单中解除跳过，或人工优选合格关键帧后续跑。`);
  if (capability === "video" && shots.some((shot) => state.skippedTasks?.[shot.id] && !usableSelectedAsset(shot.id, "video")))
    throw new PipelineApiError("VIDEO_PREVIOUSLY_SKIPPED", "历史跳过的视频没有实际优选成果；保留阻断，不得计为完成或进入总装");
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
    : shots.filter((candidate) => usableSelectedAsset(candidate.id, "video")).length;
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
            ? Boolean(state.keyframeSafetyAttempts?.[entry.shotId]?.requiresHuman) || !canReplanKeyframe(currentKeyframeRound(state, entry.shotId), 0)
            : !canReplanKeyframe(currentKeyframeRound(state, entry.shotId), state.keyframeRemediationAttempts?.[entry.shotId]?.attempts ?? 0));
        updatePipeline(row, {
          status: "attention", activeJobId: null, state: clearActiveState(row, state),
          message: `${blocked.length} 镜待修复（${blocked.map((entry) => entry.shotCode).join("、")}）${waiting.length ? `；${waiting.length} 镜等待前镜优选` : ""}。${exhausted.length ? `${exhausted.map((entry) => { const round = currentKeyframeRound(state, entry.shotId); return round && keyframeImageAttempts(round) >= keyframeImageLimit(round) ? `${entry.shotCode} 本轮已生图 ${keyframeImageAttempts(round)}/${keyframeImageLimit(round)} 次，仍未通过；请人工介入` : `${entry.shotCode} 需要人工处理当前画面问题`; }).join("；")}；` : ""}其余独立镜头已处理；请检查候选图并修改分镜机位/状态参考后从检查点继续。`,
          error: { code: blocked.some((entry) => entry.category === IMAGE_SAFETY_CATEGORY) ? "IMAGE_SAFETY_ADAPTATION_REQUIRED" : "KEYFRAME_REPAIR_REQUIRED",
            message: "仍有未通过的关键帧镜头；关键帧阶段不得判为完成，也不会进入生视频。" },
        });
        return;
      }
      if (shouldStopAtKeyframeGate(config.executionMode ?? "end-to-end", config.runScope ?? "production")
        && (!row.parent_pipeline_id || pipelineState(get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", row.parent_pipeline_id)!).keyframeGateSignature !== keyframeGateSignature(row.episode_id))) {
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
      const readiness = collectLatestShotVideosForAssembly(shots);
      if (readiness.pending.length > 0) {
        updatePipeline(row, { message: `等待 ${readiness.pending.length} 个分镜的最新视频结果后再总装：${readiness.pending.slice(0, 6).map((candidate) => candidate.code).join("、")}` });
        return;
      }
      if (!readiness.ready) {
        updatePipeline(row, { message: "最新视频结果尚未全部采集完成，暂不进入总装" });
        return;
      }
      advance(row, "create-assembly", readiness.collected > 0
        ? `已先采集 ${readiness.collected} 个分镜的最新视频；本集 ${shots.length} 个分镜均已有优选视频，开始安全自动总装`
        : `本集 ${shots.length} 个分镜均已有优选视频；开始安全自动总装`);
    }
    return;
  }
  if (capability === "image" && !row.active_job_id && state.keyframeHardFailure?.shotId === shot.id
    && (state.keyframeHardFailure.consecutive >= 2
      || keyframeRequiresStrategyChange(state.keyframeHardFailure.category, state.keyframeHardFailure.repairEvidence))) {
    if (state.keyframeHardFailure.remediationSignature === keyframeInputSignature(shot)) {
       throw new PipelineApiError(keyframeRequiresStrategyChange(state.keyframeHardFailure.category, state.keyframeHardFailure.repairEvidence)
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
    if (qc.status === "running" || qc.status === "pending") return;
    if (qc.status !== "passed") {
      const detail = qc.report?.summary ?? qc.error?.message ?? "人物身份 QC 未通过";
      throw new PipelineApiError(
        qc.status === "error" ? qc.error?.code ?? "VIDEO_IDENTITY_QC_ERROR" : "VIDEO_IDENTITY_QC_FAILED",
        `${shot.code} 视频未自动优选：${detail}`,
        qc.status === "error" ? qc.error?.retryable : false,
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
      if (blockVideoSubmitForDirectorReview(row, shot)) return;
      // A reference may be withdrawn or added after the keyframe stage. Repair the
      // actual dependency before rewriting video text against unavailable assets.
      // Already-submitted remote jobs above always reconnect first, never resubmit.
      if (routeMountedDependency(row, config, shot)) return;
      if (!state.videoRegeneration && (!shot.videoPrompt.trim() || !videoPromptReadiness(shot).ready)) {
        advance(row, "write-video-prompts", `${shot.code} 视频提示词依据已变化或尚未通过审核，返回独立重写与复审；不提交付费任务`);
        return;
      }
    }
    if (capability === "image") {
      const manualConflict = manualAssetRefConflict(shot.id);
      if (manualConflict) throw new PipelineApiError("REF_MANUALLY_REMOVED", manualConflict, false);
      if (startMountedIdentityInventory(row, config, [shot])) return;
      // Known mounted drafts already have a confirmed dependency. Prepare them
      // first; a full inventory receipt is still required before shot generation.
      if (routeMountedDependency(row, config, shot)) return;
      const coverageBasis = assetCoverageBasis(shot.id);
      if (coverageBasis !== "current") {
        startRuntimeAssetDiscovery(row, config, shot, coverageBasis === "stale"
          ? "确认分镜或挂载清单已变化，原完整资产分析不再适用；付费生图前重新清点可见实体"
          : "本镜没有可验证的完整资产清点回执；付费生图前按当前确认剧情清点可见实体，不改动已有正式成果", "inventory");
        return;
      }
      const coverageIssue = keyframeAssetCoverageIssue(shot);
      if (coverageIssue) {
        const repairable = repairableMountedAssets(shot);
        if (repairable.length) {
          returnToAssetPreparation(row, shot, repairable);
          return;
        }
        if (!listShotAssetRefs(shot.id).some(ref => !ref.ready)) {
          startRuntimeAssetDiscovery(row, config, shot, coverageIssue);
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
    if (capability === "video" && config.autoReviewEnabled !== false && !state.videoRegeneration) {
      const keyframe = selectedAssets(shot.id, "image");
      const reviewProfileId = keyframeReviewProfileFor(config);
      if (keyframe && reviewProfileId) {
        const currentQc = getKeyframeImageQc(keyframe.id);
        if (!currentQc?.manualReview?.valid && (!currentQc || ["stale", "error", "pending", "running"].includes(currentQc.status) || currentQc.report?.version !== "keyframe-image-qc-v3")) {
          updatePipeline(row, { message: `生视频前重新核对 ${shot.code} 与上一镜的关键帧连续性` });
          const qc = await runKeyframeImageQc(shot.id, keyframe.id, { profileId: reviewProfileId, force: true });
          if (qc.status === "running" || qc.status === "pending") return;
          if (qc.status === "error" && !keyframeQcAccepted(qc)) {
            throw new PipelineApiError(qc.error?.code ?? "KEYFRAME_IMAGE_QC_ERROR",
              `${shot.code} 原关键帧复审暂未完成：${qc.error?.message ?? "审核服务异常"}`, qc.error?.retryable);
          }
          if (!keyframeQcAccepted(qc)) {
            throw new PipelineApiError("KEYFRAME_CONTINUITY_BLOCKED",
              `${shot.code} 生视频前关键帧连续性未通过：${qc.report?.summary ?? qc.error?.message ?? "请人工检查并重新质检"}`);
          }
          const originalIssue = state.activeRecoveryKey ? state.recoveryIssues?.[state.activeRecoveryKey] : undefined;
          if (originalIssue && currentQc?.status === "error" && currentQc.error?.code === originalIssue.code
            && !qc.manualReview?.valid && (qc.status === "passed" || qc.status === "warning")) {
            observeRecoverySuccess(row, originalIssue, "original-review-passed");
          }
        } else if (!keyframeQcAccepted(currentQc)) {
          throw new PipelineApiError("KEYFRAME_CONTINUITY_BLOCKED",
            `${shot.code} 已优选关键帧的质检未通过：${currentQc.report?.summary ?? currentQc.error?.message ?? "请重新质检"}`);
        }
      }
    }
    const options = capability === "video" && isJimengVideoAdapter(getProfile(config.videoProfileId)?.adapter)
      ? { browserModel: config.jimengModel }
      : capability === "image" ? { enforceKeyframeReadiness: config.executionMode === "keyframe-gated" } : {};
    updatePipeline(row, {
      state: { ...state, activeAction: capability === "image" ? "keyframe-image" : "video", activeTargetId: shot.id },
      message: capability === "image" ? `正在生成 ${shot.code} 关键帧总图` : `正在生成 ${shot.code} 视频（${config.jimengModel}）`,
    });
    let imageRound = capability === "image" ? currentKeyframeRound(pipelineState(row), shot.id) : undefined;
    if (capability === "image") {
      imageRound ??= newKeyframeRound(newId("kround"), nowIso(), pipelineState(row).keyframeRemediationAttempts?.[shot.id]?.attempts ?? 0, imageAttemptLimitForShot(shot.id));
      if (keyframeImageAttempts(imageRound) >= keyframeImageLimit(imageRound)) {
        updatePipeline(row, { status: "attention", activeJobId: null, state: clearActiveState(row, pipelineState(row)),
          error: { code: "KEYFRAME_IMAGE_ROUND_EXHAUSTED", message: `${shot.code} 本轮已提交 ${keyframeImageAttempts(imageRound)}/${keyframeImageLimit(imageRound)} 次生图；候选和审核记录保留，请人工介入核对。` },
          message: `${shot.code} 本轮 ${keyframeImageLimit(imageRound)} 次生图上限已用完；请人工检查候选和质检结果后继续。` });
        return;
      }
      updatePipeline(row, { state: withKeyframeRound(pipelineState(row), shot.id, imageRound) });
      row = reloadPipeline(row)!;
    }
    const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/shots/${shot.id}/generate`, {
      ...(imageRound ? { idempotencyKey: `keyframe-round:${row.run_id}:${shot.id}:${imageRound.id}:${imageRound.generations.length + 1}` } : {}),
      capability,
      profileId: capability === "image" ? config.imageProfileId : config.videoProfileId,
      options,
    });
    if (imageRound) updatePipeline(row, { state: withKeyframeRound(pipelineState(row), shot.id,
      recordKeyframeGeneration(imageRound, activeJobIdFrom(queued), keyframeInputSignature(shot))) });
    if (imageRound) row = reloadPipeline(row)!;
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
      const reviewProfileId = keyframeReviewProfileFor(config);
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
      const priorQcRetry = pipelineState(row).recoveryIssues?.[retryKeyFor(row.stage, "keyframe-image", shot.id)];
      const timeoutRetries = priorQcRetry?.attempts.technical ?? 0;
      const configuredTimeout = Number(getProfile(reviewProfileId)?.config.timeoutMs) || 20 * 60_000;
      const timeoutMs = keyframeQcTimeoutForRetry(configuredTimeout, timeoutRetries);
      const beforeQc = getKeyframeImageQc(candidate.id);
      updatePipeline(row, { message: `${shot.code} 关键帧已生成并保存，正在审核原候选；不重复生图` });
      const qc = await runKeyframeImageQc(shot.id, candidate.id, { profileId: reviewProfileId, timeoutMs });
      const qcOwner = reloadPipeline(row);
      if (!qcOwner || qcOwner.status !== "running" || qcOwner.run_id !== row.run_id || qcOwner.active_job_id !== job.id) return;
      row = qcOwner;
      if (qc.status === "running" || qc.status === "pending") {
        updatePipeline(row, { message: `${shot.code} 原候选正在审核，等待现有审核执行者完成，不重复生图` });
        return;
      }
      const qualityRound = currentKeyframeRound(pipelineState(row), shot.id);
      if (qualityRound && ["passed", "warning", "failed"].includes(qc.status))
        updatePipeline(row, { state: withKeyframeRound(pipelineState(row), shot.id,
          recordKeyframeQc(qualityRound, job.id, candidate.id, qc.status as "passed" | "warning" | "failed")) });
      if (qualityRound) row = reloadPipeline(row)!;
      const humanPreferred = usableSelectedAsset(shot.id, "image");
      if (humanPreferred?.id !== candidate.id && humanPreferred && getKeyframeImageQc(humanPreferred.id)?.manualReview?.valid) {
        updatePipeline(row, { activeJobId: null, state: clearActiveState(row, pipelineState(row)),
          message: `${shot.code} 已人工复核并优选另一候选，保留人工决定；本次自动审核不再覆盖` });
        return;
      }
      if (qc.status === "error" && !keyframeQcAccepted(qc)) {
        throw new PipelineApiError(
          qc.error?.code ?? "KEYFRAME_IMAGE_QC_ERROR",
          `${shot.code} 关键帧候选已保留，但图片 QC 异常：${qc.error?.message ?? "未知错误"}`,
          qc.error?.retryable,
        );
      }
      if (qc.status === "failed" && !keyframeQcAccepted(qc)) {
        const hardIssues = qc.report?.hardIssues ?? [];
        const repairEvidence = keyframeRepairEvidence(candidate.id, qc.report);
        const category = keyframeFailureCategory(hardIssues);
        const previousFailure = pipelineState(row).keyframeHardFailure;
        const consecutive = keyframeConsecutiveHardFailures(previousFailure, shot.id, keyframeInputSignature(shot));
        updatePipeline(row, { state: {
          ...pipelineState(row),
          keyframeHardFailure: { shotId: shot.id, category, consecutive, repairEvidence },
        } });
        const reason = [qc.report?.feedback, ...hardIssues].filter(Boolean).join("；") || "关键帧总图硬门禁未通过";
        const review: AutoReviewResult = {
          status: "fail",
          score: qc.report?.score ?? 0,
          issues: hardIssues,
          feedback: qc.report?.feedback || qc.report?.summary || "关键帧总图硬门禁未通过",
          reviewContractVersion: qc.report?.reviewContractVersion,
          findings: qc.report?.findings,
        };
        await apiCall(baseUrl, "PATCH", `/api/shots/${shot.id}`, {
          keyframePrompt: reviewedPrompt(shot.keyframePrompt, review),
          specJson: shotSpecWithReview(shot.specJson, "keyframe-image", review),
        });
        const latestShot = getShot(shot.id);
        if (latestShot) updatePipeline(row, { state: {
          ...pipelineState(row),
          keyframeHardFailure: { shotId: shot.id, category, consecutive, repairEvidence, remediationSignature: keyframeInputSignature(latestShot) },
        } });
        row = reloadPipeline(row)!;
        const completedRound = currentKeyframeRound(pipelineState(row), shot.id);
        if (keyframeRoundFailed(completedRound)) {
          updatePipeline(row, { status: "attention", activeJobId: null, state: clearActiveState(row, pipelineState(row)),
            message: `${shot.code} 本轮 ${keyframeImageLimit(completedRound!)} 次生图及质检均未通过，已保留 ${keyframeImageAttempts(completedRound!)} 张候选；请人工介入：${reason}`,
            error: { code: "KEYFRAME_IMAGE_ROUND_EXHAUSTED", message: reason } });
          return;
        }
        const needsStrategyChange = Boolean(completedRound) || keyframeRequiresStrategyChange(category, repairEvidence);
        throw new PipelineApiError(needsStrategyChange ? "KEYFRAME_STRATEGY_CHANGE_REQUIRED"
          : consecutive >= 2 ? "KEYFRAME_REPEAT_HARD_GATE" : "KEYFRAME_IMAGE_REVIEW_FAILED",
          `${shot.code} 关键帧总图${category}硬门禁连续 ${consecutive} 次未通过；${needsStrategyChange || consecutive >= 2
            ? completedRound ? "自动针对质检问题修正机位和状态方案，再生成下一候选" : "已停止继续付费生图，请修改机位规划或关系参考后续跑" : "将按审核意见重新尝试一次"}：${reason}`);
      }
      if (qc.status === "warning") {
        updatePipeline(row, { message: `${shot.code} 关键帧硬门禁通过，存在非阻断构图提醒，正在自动优选` });
      }
      if (priorQcRetry && beforeQc?.status === "error" && beforeQc.error?.code === priorQcRetry.code
        && !qc.manualReview?.valid && ["passed", "warning"].includes(qc.status))
        observeRecoverySuccess(row, priorQcRetry, "original-review-passed");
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

function assemblyRequiredShots(shots: Shot[], runScope: EpisodePipelineConfig["runScope"], excludedShotIds: string[] = []): Shot[] {
  // A repeat assembly delivers the user's edit. Production still requires every
  // planned shot; a historical failed/skipped task is never an editorial exclusion.
  const excluded = new Set(runScope === "assembly" ? excludedShotIds : []);
  return shots.filter((shot) => !excluded.has(shot.id));
}

async function tickCreateAssembly(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  const created = await createAssemblyFromEpisode(row.episode_id);
  if (!created.ok) throw new PipelineApiError("ASSEMBLY_CREATE_FAILED", created.error);
  const synced = await resyncAssembly(created.assembly.id);
  if (!synced) throw new PipelineApiError("ASSEMBLY_SYNC_FAILED", "总装建立后无法同步优选视频");
  const shots = listShots(row.episode_id);
  const required = assemblyRequiredShots(shots, pipelineConfig(row).runScope, synced.excludedShotIds);
  if (!required.length) throw new PipelineApiError("ASSEMBLY_SHOTS_MISSING", "全部分镜已移出总装，不能交付空成片；请先恢复需要的片段");
  const skipped = skippedTargetIds(state);
  const missing = required.filter((shot) => !usableSelectedAsset(shot.id, "video") || !synced.clips.some((clip) => clip.shotId === shot.id));
  if (missing.length) {
    const noUsable = missing.filter(shot => !usableSelectedAsset(shot.id, "video"));
    const excluded = missing.filter(shot => usableSelectedAsset(shot.id, "video") && synced.excludedShotIds?.includes(shot.id));
    const unsynced = missing.filter(shot => !noUsable.includes(shot) && !excluded.includes(shot));
    const reasons = [
      noUsable.length ? `缺少可用优选视频：${noUsable.map(shot => shot.code).join("、")}` : "",
      excluded.length ? `已有优选但被历史“移出总装”：${excluded.map(shot => shot.code).join("、")}` : "",
      unsynced.length ? `优选视频尚未同步进总装：${unsynced.map(shot => shot.code).join("、")}` : "",
    ].filter(Boolean);
    throw new PipelineApiError("ASSEMBLY_SHOTS_MISSING",
      `完整交付仍缺少镜头（${reasons.join("；")}）；历史“跳过”不等于完成，必须修复这些镜头后再总装`);
  }
  advance(
    row,
    "technical-trim",
    `总装已建立并同步 ${required.length} 镜、${synced.clips.length} 个片段${required.length < shots.length ? `；保留人工移出 ${shots.length - required.length} 镜` : ""}；开始检测片头片尾黑帧和冻结帧`,
    { ...state, assemblyId: synced.id, partialCompletion: skipped.size > 0 ? true : state.partialCompletion },
  );
}

async function tickTechnicalTrim(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  const result = await autoTrimAssembly(state.assemblyId);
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
    // Old failure receipts from the legacy-prompt gate can be repaired now:
    // rewrite + review the prompt through write-video-prompts, then resume the
    // EXACT same director regeneration job key (no duplicate paid submission).
    if (continuousRepairEnabled()) {
      const retryCodes = new Set((state.directorWarnings ?? [])
        .filter(item => item.status === "failed" && item.failureCode === "VIDEO_PROMPT_REVIEW_REQUIRED")
        .map(item => item.shotCode));
      const retryIndex = plan.tasks.findIndex(item => retryCodes.has(item.shotCode));
      if (retryIndex >= 0) {
        const warnings = (state.directorWarnings ?? []).map(item =>
          retryCodes.has(item.shotCode) && item.status === "failed"
            ? { ...item, status: "regenerating" as const, failureCode: undefined }
            : item);
        updatePipeline(row, { state: { ...state, directorWarnings: warnings,
          directorRegeneration: { ...plan, index: retryIndex } },
        message: "导演返工提示词曾被旧视频驳回拦住；先重写并复审提示词，再自动继续原导演返工任务" });
        return;
      }
    }
    const failed = (state.directorWarnings ?? []).filter((item) => item.status === "failed" || item.status === "unresolved").length;
    if (failed) throw new PipelineApiError("DIRECTOR_REPAIR_INCOMPLETE",
      `还有 ${failed} 项导演返工未完成；原视频和返工检查点保留，不以文件终检通过代替内容修复。请处理已列明的问题后继续。`, false);
    advance(row, "assembly-qc", "导演返工已落地，继续总装 QC",
      { ...state, directorRegeneration: undefined });
    return;
  }
  const mark = (status: "regenerated" | "failed", reason: string, newAssetId?: string, failureCode?: string) => {
    const owner = reloadPipeline(row);
    if (!owner || owner.status !== "running" || owner.run_id !== row.run_id) return;
    const currentState = pipelineState(owner);
    const warnings = (currentState.directorWarnings ?? []).map((item) => item.shotCode === task.shotCode
      && item.status === "regenerating" ? { ...item, status, reason: `${item.reason}；${reason}`, newAssetId,
        failureCode, jobId: task.jobId ?? row.active_job_id ?? undefined } : item);
    updatePipeline(owner, { activeJobId: null, state: { ...currentState, directorWarnings: warnings,
      activeAction: undefined, activeTargetId: undefined,
      directorRegeneration: { ...plan, inputVersion: assemblyDirectorInputVersion(state.assemblyId!) ?? undefined,
        index: plan.index + 1 } },
    message: `${task.shotCode} ${status === "regenerated" ? "已自动重生成并替换总装片段" : "自动重生成未成功，保留原优选视频"}；${reason}` });
  };
  // The same run/director decision has ONE paid task, including a lost POST reply.
  // Look up the durable receipt before checking now-changed prerequisites.
  const generationKey = `director-regeneration:${row.id}:${row.run_id}:${state.directorRunKey ?? createHash("sha256")
    .update(JSON.stringify(plan.tasks.map(t => [t.shotId, t.originalAssetId, t.instructions]))).digest("hex")}:${task.shotId}`;
  const originalJob = task.jobId ?? get<{ id: string }>(`SELECT id FROM jobs WHERE target_type='shot'
    AND target_id=? AND capability='video' AND json_extract(input_json,'$.options.idempotencyKey')=?`, task.shotId, generationKey)?.id;
  if (!row.active_job_id && originalJob) {
    updatePipeline(row, { activeJobId: originalJob, state: { ...state, activeAction: "director-video-regeneration", activeTargetId: task.shotId,
      directorRegeneration: { ...plan, tasks: plan.tasks.map((t, i) => i === plan.index ? { ...t, jobId: originalJob } : t) } },
      message: `${task.shotCode} 已接回原导演返工任务，只回收、不重复提交` });
    return;
  }
  if (!row.active_job_id) {
    const shot = getShot(task.shotId);
    if (!shot || !state.assemblyId) {
      mark("failed", "分镜或优选关键帧不存在，无法发起视频重生成", undefined, "KEYFRAME_REQUIRED");
      return;
    }
    if (plan.inputVersion && plan.inputVersion !== assemblyDirectorInputVersion(state.assemblyId)) {
      updatePipeline(row, { state: { ...state, directorRegeneration: undefined, directorRunKey: undefined },
        message: "导演返工输入已被修改，保留当前剪辑并按当前内容重新审片，不执行旧指令" });
      return;
    }
    if (blockVideoSubmitForDirectorReview(row, shot)) return;
    if (!selectedAssets(task.shotId, "image")) {
      mark("failed", "分镜或优选关键帧不存在，无法发起视频重生成", undefined, "KEYFRAME_REQUIRED");
      return;
    }
    const promptReadiness = videoPromptReadiness(shot);
    if (continuousRepairEnabled() && !promptReadiness.ready) {
      const model = config.jimengModel ?? "";
      const sourceSignature = videoSourceSignature(shot, model);
      const prior = state.videoPromptRepairs?.[shot.id];
      const instruction = [
        "# AI 总装导演返工指令（必须吸收到新版动态提示词中）",
        ...task.instructions.map((item, index) => `${index + 1}. ${item}`),
        "保持原分镜剧情、角色与道具设定，并在新的视频中实际修正上述问题。",
      ].join("\n");
      updatePipeline(row, { stage: "write-video-prompts",
        state: { ...state, videoPromptRepairs: { ...state.videoPromptRepairs, [shot.id]: {
          sourceSignature,
          attempts: prior?.sourceSignature === sourceSignature ? prior.attempts : 0,
          feedback: dedupeVideoPromptRepairFeedback([prior?.sourceSignature === sourceSignature ? prior.feedback : "", instruction]
            .filter(Boolean).join("\n\n")),
        } } },
        message: `${task.shotCode} 旧视频提示词未通过新版就绪检查（${promptReadiness.reason}）；先自动重写并复审提示词，不绕过审核、不提交付费视频` });
      return;
    }
    const prompt = `${shot.videoPrompt}\n\n【AI 总装导演返工指令｜本次生成必须解决】\n${task.instructions.map((item, index) => `${index + 1}. ${item}`).join("\n")}\n保持原分镜剧情、角色与道具设定，并在新视频中实际修正上述问题。`;
    try {
      const image = selectedAssets(shot.id, "image")!;
      let qc = getKeyframeImageQc(image.id);
      if (qc && !qc.manualReview?.valid && ["stale", "error", "pending", "running"].includes(qc.status)) {
        updatePipeline(row, { state: { ...pipelineState(row), activeAction: "director-keyframe-qc", activeTargetId: shot.id },
          message: `${task.shotCode} 正在重新核验原关键帧，只重审、不重新付费生图` });
        const prior = pipelineState(row), issue = prior.activeRecoveryKey ? prior.recoveryIssues?.[prior.activeRecoveryKey] : undefined;
        qc = await runKeyframeImageQc(shot.id, image.id, { profileId: keyframeReviewProfileFor(config) ?? config.textProfileId });
        const owner = reloadPipeline(row);
        if (!owner || owner.status !== "running" || owner.run_id !== row.run_id) return;
        row = owner;
        if (selectedAssets(shot.id, "image")?.id !== image.id
          || (plan.inputVersion && plan.inputVersion !== assemblyDirectorInputVersion(state.assemblyId)))
          throw new PipelineApiError("ASSEMBLY_INPUT_CHANGED", "导演原图重审期间输入已变化，旧审核不授权新生成", true);
        if (keyframeQcAccepted(qc) && issue) {
          const fresh = pipelineState(row);
          updatePipeline(row, { state: { ...fresh, activeRecoveryKey: undefined, recoveryIssues: { ...fresh.recoveryIssues,
            [issue.key]: { ...issue, status: "resolved", resolvedAt: nowIso(), nextCheckAt: undefined,
              resolutionEvidence: "original-review-passed" } } } });
          observeRecoverySuccess(row, issue, "original-review-passed");
          // updatePipeline persists a new snapshot; it deliberately does not mutate
          // its caller. Subsequent writes must not resurrect the pre-review issue.
          row = reloadPipeline(row)!;
        }
      }
      if (qc && !keyframeQcAccepted(qc)) {
        const waiting = ["stale", "pending", "running"].includes(qc.status);
        throw new PipelineApiError(waiting ? "KEYFRAME_IMAGE_QC_INPUT_CHANGED" : qc.error?.code ?? "KEYFRAME_CONTINUITY_BLOCKED",
          `${task.shotCode} 原关键帧未通过实际复核：${qc.error?.message ?? qc.report?.summary ?? qc.status}`,
          waiting ? true : qc.status === "error" ? qc.error?.retryable : false);
      }
      updatePipeline(row, { state: { ...pipelineState(row), activeAction: "director-video-regeneration", activeTargetId: shot.id } });
      row = reloadPipeline(row)!;
      const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/shots/${shot.id}/generate`, {
        capability: "video", profileId: config.videoProfileId, prompt, idempotencyKey: generationKey,
        options: isJimengVideoAdapter(getProfile(config.videoProfileId)?.adapter) ? { browserModel: config.jimengModel } : {},
      });
      const jobId = activeJobIdFrom(queued);
      updatePipeline(row, { activeJobId: jobId, state: { ...pipelineState(row),
        directorRegeneration: { ...plan, tasks: plan.tasks.map((t, i) => i === plan.index ? { ...t, jobId } : t) } },
        message: `${task.shotCode} 正在按总装导演建议重生成视频（每镜最多一次）` });
    } catch (error) {
      const code = error instanceof PipelineApiError ? error.code : "DIRECTOR_REPAIR_FAILED";
      if (isReviewTechnicalFailure(code) || isTransientTechnicalFailure(code, error instanceof PipelineApiError ? error.retryable : undefined)) throw error;
      mark("failed", error instanceof Error ? error.message : String(error), undefined, code);
    }
    return;
  }
  try {
    const { job } = await apiCall<{ job: PipelineJob }>(baseUrl, "GET", `/api/jobs/${row.active_job_id}`);
    if (job.status === "queued" || job.status === "running") {
      updatePipeline(row, { message: `${task.shotCode} 导演返工视频生成中` });
      return;
    }
    const shot = getShot(task.shotId);
    if (shot && getJimengBrowserTask(row.active_job_id)?.submittedAt) {
      const result = reconcileVideoResult(shot, row.active_job_id, task.recovery);
      if (result.status === "waiting") {
        updatePipeline(row, { state: { ...pipelineState(row), directorRegeneration: { ...plan,
          tasks: plan.tasks.map((t, i) => i === plan.index ? { ...t, jobId: row.active_job_id!, recovery: result.checkpoint } : t) } },
          message: `${task.shotCode} ${result.message}` });
        return;
      }
      if (result.status === "blocked") throw new PipelineApiError(result.code ?? "JIMENG_SUBMITTED_RESULT_UNRESOLVED", result.message, false);
    }
    ensureSucceededJob(job);
    const asset = job.output?.assetId ? getAsset(job.output.assetId) : undefined;
    const candidateIssue = shot && asset ? videoCandidateIssue(shot, asset.id, row.active_job_id) : "原分镜或返工产物不存在";
    if (!asset || job.id !== row.active_job_id || candidateIssue) throw new PipelineApiError("DIRECTOR_REPAIR_RESULT_INVALID",
      candidateIssue ?? "视频回执不是当前原任务，不能自动替换", false);
    if (config.videoIdentityQcEnabled === true) {
      const qc = await runVideoIdentityQc(task.shotId, asset.id, { profileId: config.textProfileId });
      if (qc.status !== "passed") throw new PipelineApiError(qc.status === "error" ? qc.error?.code ?? "VIDEO_IDENTITY_QC_ERROR" : "VIDEO_IDENTITY_QC_FAILED",
        `新视频身份 QC 未通过：${qc.report?.summary ?? qc.error?.message ?? qc.status}`, qc.status === "error" ? qc.error?.retryable : false);
    }
    const assembly = state.assemblyId ? getAssembly(state.assemblyId) : undefined;
    if (!assembly) throw new Error("总装不存在，未替换原优选片");
    if (selectedAssets(task.shotId, "video")?.id === asset.id
      && assembly.clips.filter((clip) => clip.shotId === task.shotId).every((clip) => clip.assetId === asset.id)) {
      mark("regenerated", "已恢复重启前完成的总装替换，请对照原片验收", asset.id);
      return;
    }
    if ((plan.inputVersion && plan.inputVersion !== assemblyDirectorInputVersion(assembly.id))
      || selectedAssets(task.shotId, "video")?.id !== task.originalAssetId)
      throw new PipelineApiError("DIRECTOR_REPAIR_INPUT_CHANGED", "生成期间原剪辑或优选素材已改变；新候选保留，不覆盖人工编辑", false);
    const clips = assembly.clips.map((clip) => {
      if (clip.shotId !== task.shotId) return clip;
      const sourceOutMs = Math.max(400, Math.min(asset.durationMs ?? clip.sourceOutMs, clip.sourceOutMs));
      const sourceInMs = Math.min(clip.sourceInMs, sourceOutMs - 400);
      return { ...clip, assetId: asset.id, sourceInMs, sourceOutMs };
    });
    run("BEGIN IMMEDIATE");
    try {
      const owner = reloadPipeline(row);
      if (!owner || owner.status !== "running" || owner.run_id !== row.run_id) throw new PipelineApiError("PIPELINE_JOB_CANCELLED", "流水线已暂停、取消或换代，保留已生成的视频但不替换总装");
      if (!selectAsset(task.shotId, asset.id)) throw new Error("新视频无法设为优选");
      // Keep the shared SQLite connection transaction entirely synchronous. Media
      // QC is the next pipeline stage, not an await inside this atomic selection/EDL edit.
      const saved = saveAssemblySnapshot(assembly.id, { clips, historyReason: `AI 总装导演自动重生成 ${task.shotCode}` });
      if (!saved.ok) throw new Error(saved.error);
      run("COMMIT");
    } catch (error) {
      run("ROLLBACK");
      throw error;
    }
    mark("regenerated", "新视频已写入总装，请对照原片验收", asset.id);
  } catch (error) {
    const code = error instanceof PipelineApiError ? error.code : "DIRECTOR_REPAIR_FAILED";
    if (isReviewTechnicalFailure(code) || isTransientTechnicalFailure(code, error instanceof PipelineApiError ? error.retryable : undefined)) throw error;
    mark("failed", error instanceof Error ? error.message : String(error), undefined, code);
  }
}

async function tickDirectorReview(baseUrl: string, row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  let state = pipelineState(row);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  if (state.directorRegeneration) return tickDirectorRegeneration(baseUrl, row, config);
  if (pipelineConfig(row).automationMode === "deepseek") {
    advance(row, "assembly-qc", "DeepSeek 模式不启用需要视觉证据的本机智能体总装导演；已跳过 AI 审片并继续总装 QC。", state);
    return;
  }
  const inputVersion = assemblyDirectorInputVersion(state.assemblyId);
  if (!inputVersion) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "总装不存在，无法建立导演审片任务");
  const expectedKey = `${row.id}:auto-director-v4:${row.run_id ?? row.started_at ?? row.created_at}:${inputVersion}`;
  const previous = state.directorRunKey ? get<{ status: string; result_json: string }>(
    "SELECT status,result_json FROM assembly_automation_runs WHERE run_key=? AND assembly_id=?", state.directorRunKey, state.assemblyId) : undefined;
  const ownResultCurrent = state.directorRunKey?.startsWith(`${row.id}:auto-director-v4:${row.run_id ?? row.started_at ?? row.created_at}:`)
    && previous?.status === "succeeded"
    && fromJson<{ resultVersion?: string }>(previous.result_json, {}).resultVersion === inputVersion;
  if (!state.directorRunKey || (state.directorRunKey !== expectedKey && !ownResultCurrent)) {
    // A changed manual edit/story/original file requires fresh evidence. A successful
    // run's own applied edit keeps its old key, so a crash cannot apply it twice.
    state = { ...state, directorRunKey: expectedKey };
    updatePipeline(row, { state, message: "已建立幂等导演审片任务，等待本机智能体安全分析" });
    return;
  }
  updatePipeline(row, { message: "AI 总装导演正在逐镜检查连贯性、节奏拖沓、精神重复与语音保护" });
  assertPipelineTextRoute(config);
  const directorAssembly = getAssembly(state.assemblyId);
  if (!directorAssembly) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "总装不存在，无法选择导演组合");
  const profileId = getDrama(directorAssembly.dramaId)?.enginePreferences["kernel.engine.assembly-director.text"]
    ?? config.textProfileId;
  const result = await runSafeAssemblyDirector(state.assemblyId, state.directorRunKey, { profileId, allowRisky: true });
  if (!result.ok) throw new PipelineApiError(result.code ?? "ASSEMBLY_DIRECTOR_FAILED", result.error, result.retryable);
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
    // 人工听验/逐帧核对等建议不是视频重生成：留在待人工确认，不自动发起付费生成。
    if (item.action !== "regenerate") {
      warnings.push({ ...item, status: "manual", originalAssetId: original.id });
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
    updatePipeline(row, { state: { ...nextState, directorRegeneration: { tasks: [...tasks.values()], index: 0,
      inputVersion: assemblyDirectorInputVersion(state.assemblyId) ?? undefined } },
      message: `AI 导演已应用 ${result.summary.applied.length} 项；${tasks.size} 镜无法直接剪辑，正在限次自动重生成，风险留待人工验收。` });
    return;
  }
  const manualPending = warnings.filter(item => item.status === "unresolved" || item.status === "manual");
  if (manualPending.length) {
    updatePipeline(row, { state: nextState });
    throw new PipelineApiError("DIRECTOR_REPAIR_INCOMPLETE",
      `导演建议中有 ${manualPending.length} 项需人工核对或补素材（${manualPending.map(item => item.shotCode).join("、")}）；确认后继续，不自动发起付费生成。`, false);
  }
  advance(
    row,
    "assembly-qc",
    `AI 导演检查完成：已应用 ${result.summary.applied.length} 项，另有 ${warnings.length} 项风险/未落地提醒；继续总装 QC`,
    nextState,
  );
}

function assertDirectorRepairsComplete(state: PipelineState): void {
  const unresolved = state.directorWarnings?.filter(item =>
    ["failed", "unresolved", "regenerating", "manual"].includes(item.status)) ?? [];
  if (unresolved.length || state.directorRegeneration) throw new PipelineApiError("DIRECTOR_REPAIR_INCOMPLETE",
    "导演必需返工尚未完成；原建议、素材和检查点保留，不能用结构或文件终检替代内容修复。", false);
}

async function tickAssemblyQc(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  assertDirectorRepairsComplete(state);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  const initialInput = assemblyQcInputState(state.assemblyId);
  if (!initialInput || initialInput.episodeId !== row.episode_id) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "当前总装不属于此剧集，保留检查点");
  const check = async () => {
    const before = assemblyQcInputState(state.assemblyId!);
    try {
      const report = await runQc(state.assemblyId!);
      if (before?.version !== assemblyQcInputState(state.assemblyId!)?.version)
        throw new PipelineApiError("ASSEMBLY_INPUT_CHANGED", "总装 QC 期间输入已改变，只重查当前版本，不放行旧结果", true);
      return report;
    } catch (error) {
      if (error instanceof PipelineApiError) throw error;
      const code = (error as { code?: string }).code;
      if (code === "MEDIA_WORK_BUSY" || (error instanceof Error && error.message.startsWith("ASSEMBLY_INPUT_CHANGED")))
        throw new PipelineApiError(code ?? "ASSEMBLY_INPUT_CHANGED", error instanceof Error ? error.message : String(error), true);
      throw error;
    }
  };
  let report = await check();
  if (!report) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "总装不存在");
  if (!report.ok && report.issues.some((issue) => ["ASSET_CHANGED", "SHOT_NOT_IN_EDL"].includes(issue.code))) {
    const edl = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", state.assemblyId)?.edl_json;
    const version = createHash("sha256").update(JSON.stringify([edl,
      listShots(row.episode_id).map((shot) => [shot.id, selectedAssets(shot.id, "video")?.id])])).digest("hex");
    if (!(state.assemblyRepairVersions ?? []).includes(version)) {
      const latest = rowForEpisode(row.episode_id);
      if (!latest || latest.status !== "running" || latest.run_id !== row.run_id) return;
      state.assemblyRepairVersions = [...(state.assemblyRepairVersions ?? []).slice(-15), version];
      updatePipeline(latest, { state, message: "总装引用过期，自动同步当前已优选素材并重新 QC；保留人工移除与既有剪辑" });
      await resyncAssembly(state.assemblyId);
      report = await check();
      if (!report) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "总装不存在");
    }
  }
  if (!report.ok && report.issues.some((issue) => issue.code === "OUT_OF_RANGE")) {
    const current = reloadPipeline(row);
    if (!current || current.status !== "running") return;
    const repaired = await repairAssemblyOutOfRange(state.assemblyId);
    if (repaired.ok && repaired.changed) {
      report = await check();
      if (!report) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "总装不存在");
    }
  }
  const latest = reloadPipeline(row);
  if (!latest || latest.status !== "running" || latest.stage !== "assembly-qc") return;
  const input = assemblyQcInputState(state.assemblyId);
  if (!input || input.episodeId !== row.episode_id) return;
  state.assemblyQcRecovery = { inputVersion: input.version, checkedAt: report.generatedAt,
    status: report.ok ? "passed" : "failed", checks: (state.assemblyQcRecovery?.checks ?? 0) + 1,
    previousError: state.assemblyQcRecovery?.previousError };
  if (!report.ok) {
    if (state.activeRecoveryKey && state.recoveryIssues?.[state.activeRecoveryKey]) state.recoveryIssues = {
      ...state.recoveryIssues, [state.activeRecoveryKey]: { ...state.recoveryIssues[state.activeRecoveryKey],
        status: "waiting_dependency", nextCheckAt: undefined } };
    updatePipeline(latest, { state });
    const errors = report.issues.filter((issue) => issue.level === "error").map((issue) => issue.message);
    throw new PipelineApiError("ASSEMBLY_QC_FAILED", errors.join("；") || "总装 QC 未通过");
  }
  const warnings = report.issues.filter((issue) => issue.level === "warning").length;
  advance(
    latest,
    "assembly-package",
    `总装 QC 通过${warnings ? `（${warnings} 项警告已记录）` : ""}；开始按勾选生成片头片尾、BGM 与人物首次出场包装`,
    state,
  );
}

/** Reconnect only structural QC failures with available original media. A legacy
 * failure without a version gets one real check; repeated unchanged failures do not.
 * Actual QC/repair runs in the normal fair media lane and must pass before advancing. */
let assemblyQcScanAfterId = "";
export function reconcileAssemblyQcAttention(): number {
  let reconnected = 0;
  const batch = (after: string, limit: number, through?: string) => all<PipelineRow>(`SELECT * FROM episode_pipelines WHERE status='attention'
    AND stage='assembly-qc' AND active_job_id IS NULL AND json_valid(error_json)
    AND json_extract(error_json,'$.code')='ASSEMBLY_QC_FAILED' AND id>?
    ${through === undefined ? "" : "AND id<=?"} ORDER BY id LIMIT ?`,
    ...(through === undefined ? [after, limit] : [after, through, limit]));
  const cursor = assemblyQcScanAfterId;
  const rows = batch(cursor, 32);
  // Fill a short suffix with the prefix in the same bounded round. New ready
  // records before the cursor must not be hidden by an unready record after it.
  // The prefix stops at the original cursor, so no row is scanned twice.
  if (rows.length < 32 && cursor) rows.push(...batch("", 32 - rows.length, cursor));
  assemblyQcScanAfterId = rows.at(-1)?.id ?? "";
  for (const row of rows) {
    if (pipelineLaneById.has(row.id)) continue;
    const state = pipelineState(row);
    if (!state.assemblyId) continue;
    const input = schedulingRead(`assembly-qc-input:${state.assemblyId}`, () => assemblyQcInputState(state.assemblyId!),
      () => [`row:assemblies:${state.assemblyId}`, `episode-shots:${row.episode_id}`,
        ...listShots(row.episode_id).flatMap(shot => [`shot:${shot.id}`,
          ...(selectedAssets(shot.id, "video") ? [`row:assets:${selectedAssets(shot.id, "video")!.id}`] : [])])]);
    if (!input || input.episodeId !== row.episode_id || !input.mediaReady
      || input.version === state.assemblyQcRecovery?.inputVersion) continue;
    const current = reloadPipeline(row);
    if (!current || current.status !== "attention" || current.stage !== "assembly-qc"
      || current.state_json !== row.state_json || current.error_json !== row.error_json) continue;
    // Keep the previous failure visible until the actual QC succeeds. No budget,
    // run ID, EDL, selected media or completed child checkpoint is reset here.
    const previousError = fromJson<{ code: string; message: string }>(row.error_json, { code: "ASSEMBLY_QC_FAILED", message: "旧总装 QC 失败" });
    const key = `assembly-qc:${state.assemblyId}:original-media`;
    const issue: RecoveryIssue = { ...planRecoveryIssue({ key, runId: row.run_id, inputVersion: input.version, ...previousError }),
      category: "dependency", action: "review-original", status: "retry_at", nextCheckAt: nowIso(),
      attempts: { technical: 0, content: 0, paid: 0 } };
    updatePipeline(current, { status: "running", finishedAt: null,
      state: { ...state, activeRecoveryKey: key, recoveryIssues: { ...state.recoveryIssues, [key]: issue },
        assemblyQcRecovery: { inputVersion: input.version, checkedAt: nowIso(), status: "rechecking",
        checks: state.assemblyQcRecovery?.checks ?? 0,
        previousError } },
      message: "当前总装/优选素材或原文件已就绪，自动接回原检查点重新 QC；旧错误保留至检查通过，不重新提交生成" });
    reconnected++;
  }
  return reconnected;
}

async function tickAssemblyPackage(row: PipelineRow): Promise<void> {
  reconcileMediaQueueOwners("recap-render", row.id);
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
  if (refreshChangedPackaging(row, state)) return;
  const pending: string[] = [];
  const failed: string[] = [];
  for (const [kind, id] of Object.entries(packaging.segmentIds) as [RecapKind, string][]) {
    const segment = getRecapSegment(episode.id, kind);
    if (!segment || segment.id !== id) failed.push(`${kind === "recap" ? "前情回顾" : "下集预告"}任务丢失`);
    else if (["paused", "cancelled"].includes(segment.status)) throw new PipelineApiError("MEDIA_QUEUE_OWNER_BLOCKED",
      `${kind === "recap" ? "前情回顾" : "下集预告"}仍受原流水线暂停/取消约束；不会将它当作生成失败并静默移除`);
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

function masterRenderVersionMatches(assemblyId: string, render: ReturnType<typeof getAssemblyRender>): boolean {
  const source = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", assemblyId);
  return Boolean(source && render?.assemblyId === assemblyId && render.sourceEdlHash
    && render.sourceEdlHash === createHash("sha256").update(source.edl_json).digest("hex")
    && assemblyRenderInputCurrent(assemblyId, render.sourceInputVersion));
}

/** Refresh only enabled, provably outdated local packaging. No model generation,
 * no silent removal of selected packaging, and no revival of cancelled work. */
function refreshChangedPackaging(row: PipelineRow, state: PipelineState): boolean {
  if (!state.assemblyId) return false;
  const flags = get<{ include_recap: number; include_preview: number }>(
    "SELECT include_recap,include_preview FROM assemblies WHERE id=?", state.assemblyId);
  let waiting = false;
  for (const kind of ["recap", "preview"] as const) {
    if (!(kind === "recap" ? flags?.include_recap : flags?.include_preview)) continue;
    const segment = getRecapSegment(row.episode_id, kind);
    if (!segment) continue;
    if (["paused", "cancelled"].includes(segment.status)) throw new PipelineApiError("MEDIA_QUEUE_OWNER_BLOCKED",
      "片头片尾已暂停或取消，不能因输入换版自动恢复");
    if (["queued", "running"].includes(segment.status)) { waiting = true; continue; }
    const changed = !acceptedUpscaleUpload(state.assemblyId) && ((segment.status === "succeeded" && segment.stale)
      || (segment.status === "failed" && segment.error?.message.includes("ASSEMBLY_INPUT_CHANGED")));
    if (!changed) continue;
    const queued = queueRecapRender(row.episode_id, kind);
    if (!queued.ok) throw new PipelineApiError("ASSEMBLY_PACKAGE_INPUT_BLOCKED", queued.error);
    waiting = true;
  }
  if (waiting) updatePipeline(row, { message: "等待当前版本的前情回顾/下集预告；过期包装已按最新输入重排，不重复生成分镜" });
  return waiting;
}

function currentMasterReady(state: PipelineState): boolean {
  const render = state.masterRenderId ? getAssemblyRender(state.masterRenderId) : null;
  return Boolean(state.assemblyId && masterRenderVersionMatches(state.assemblyId, render)
    && render?.status === "succeeded" && render.outputPath && existsSync(render.outputPath));
}

function returnToCurrentMaster(row: PipelineRow, state: PipelineState): void {
  advance(row, "render-master", "剪辑或母版已更新，接回当前版本母版渲染；保留旧成片，不重新生成分镜视频",
    { ...state, subtitleTrackId: undefined, deliveryQc: undefined });
}

function subtitleRecoveryBlocked(row: PipelineRow, state: PipelineState): boolean {
  if (!state.assemblyId) return false;
  reconcileMediaQueueOwners("subtitle-render", row.id);
  const track = getAssemblySubtitleTrack(state.assemblyId);
  if (track && ["paused", "cancelled"].includes(track.status)) throw new PipelineApiError("MEDIA_QUEUE_OWNER_BLOCKED",
    "原字幕任务仍受暂停/取消约束，剪辑换版不会自动解除或覆盖；请核对原任务所属运行");
  if (track && ["queued", "running"].includes(track.status)
    && !acceptedUpscaleUpload(state.assemblyId)
    && (!currentMasterReady(state) || track.stale || track.sourceRenderId !== state.masterRenderId)) {
    updatePipeline(row, { message: "原字幕任务仍在执行或排队，先接回原任务终态再重建当前母版；不覆盖在途字幕轨" });
    return true;
  }
  return false;
}

async function tickRenderMaster(row: PipelineRow): Promise<void> {
  reconcileMediaQueueOwners("assembly-render", row.id);
  let state = pipelineState(row);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  ensureSampleAssemblyDeliveryRoute(state.assemblyId);
  if (subtitleRecoveryBlocked(row, state)) return;
  if (!state.masterRenderId) {
    if (blockAssemblyRenderForDirectorReview(row)) return;
    const queued = await queueAssemblyRender(state.assemblyId);
    if (!queued.ok) throw new PipelineApiError("ASSEMBLY_RENDER_BLOCKED", queued.error);
    state = { ...state, masterRenderId: queued.render.id };
    updatePipeline(row, { state, message: `无字幕母版已进入渲染队列：${queued.render.id}` });
    return;
  }
  const render = getAssemblyRender(state.masterRenderId);
  if (!render) throw new PipelineApiError("ASSEMBLY_RENDER_MISSING", "无字幕母版渲染任务不存在");
  if (["paused", "cancelled"].includes(render.status)) throw new PipelineApiError("MEDIA_QUEUE_OWNER_BLOCKED",
    "母版任务仍受原流水线暂停/取消约束，未消费失败重试次数；请核对原任务所属运行");
  // A director repair or manual edit can change the EDL while an old successful
  // master ID remains in the checkpoint. An active old render must settle first.
  if (!["queued", "running"].includes(render.status) && (!masterRenderVersionMatches(state.assemblyId, render)
    || (render.status === "succeeded" && (!render.outputPath || !existsSync(render.outputPath))))) {
    if (blockAssemblyRenderForDirectorReview(row)) return;
    const queued = await queueAssemblyRender(state.assemblyId);
    if (!queued.ok) throw new PipelineApiError("ASSEMBLY_RENDER_BLOCKED", queued.error);
    updatePipeline(row, { state: { ...state, masterRenderId: queued.render.id, subtitleTrackId: undefined,
      deliveryQc: undefined, renderAttempts: { ...state.renderAttempts, "render-master": 0 } },
      message: `原母版不属于当前剪辑或文件缺失，接回新版无字幕母版：${queued.render.id}；旧成片保留` });
    return;
  }
  if (render.status === "failed") {
    const attempts = state.renderAttempts?.["render-master"] ?? 0;
    if (attempts >= MAX_TARGET_RETRIES && !continuousRepairEnabled()) throw new PipelineApiError("RENDER_RETRY_EXHAUSTED",
      `无字幕母版已实际重新渲染 ${attempts} 次仍失败，保留失败记录：${render.error?.message ?? "渲染失败"}`);
    if (blockAssemblyRenderForDirectorReview(row)) return;
    const queued = await queueAssemblyRender(state.assemblyId);
    if (!queued.ok) throw new PipelineApiError("ASSEMBLY_RENDER_BLOCKED", queued.error);
    updatePipeline(row, { state: { ...state, masterRenderId: queued.render.id,
      renderAttempts: { ...state.renderAttempts, "render-master": attempts + 1 } },
      message: `无字幕母版已重新排队 ${attempts + 1}${continuousRepairEnabled() ? "" : `/${MAX_TARGET_RETRIES}`}：${queued.render.id}；不再轮询原失败任务` });
    return;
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
  ensureSampleAssemblyDeliveryRoute(assemblyId);
  if (subtitleRecoveryBlocked(row, state)) return;
  if (!currentMasterReady(state)) { returnToCurrentMaster(row, state); return; }
  if (refreshChangedPackaging(row, state)) return;
  const existing = getAssemblySubtitleTrack(assemblyId);
  if (existing && existing.sourceRenderId === state.masterRenderId && !existing.stale) {
    state = { ...state, subtitleTrackId: existing.id };
    updatePipeline(row, { state, message: `已恢复字幕轨 ${existing.id}` });
  } else {
    // Before overwriting a legacy track, bind its old counter to the old effective
    // inputs. The new source/text then starts its own budget, not the spent old one.
    if (existing && !state.subtitleRenderRetries) {
      const oldVersion = assemblySubtitleRenderInputVersion(assemblyId);
      if (oldVersion) state = subtitleRetryState(state, oldVersion);
    }
    const generated = generateAssemblySubtitles(assemblyId, state.masterRenderId, true);
    if (!generated.ok) throw new PipelineApiError("SUBTITLE_GENERATE_BLOCKED", generated.error);
    state = { ...state, subtitleTrackId: generated.track.id };
    updatePipeline(row, { state, message: `字幕底稿已生成：${generated.track.cues.length} 条` });
  }
  if (state.videoRegeneration?.requireSpeechAlignment) {
    // Whole-episode video regeneration explicitly requires the sound-timing
    // pass. This is not the optional auto-alignment shortcut: manual timing
    // normally makes queueSpeechAlignment skip, so ask for a true retry here,
    // which also resets alignment_mode=manual before queueing.
    const aligned = alignAssemblySubtitles(assemblyId);
    if (!aligned.ok) {
      throw new PipelineApiError("SUBTITLE_SOUND_ALIGNMENT_BLOCKED",
        `整集视频已重做，但按声音时间校准未能进入队列：${aligned.error}`);
    }
    state = { ...state, videoRegeneration: { ...state.videoRegeneration, requireSpeechAlignment: false } };
    updatePipeline(row, { state, message: "已按要求提交按声音时间校准；校准完成后再烧录字幕成片" });
  }
  const track = getAssemblySubtitleTrack(assemblyId);
  if (!track || track.cues.length === 0) {
    throw new PipelineApiError("SUBTITLE_CUES_EMPTY", "本集没有可烧录的结构化对白或旁白字幕");
  }
  advance(row, "render-subtitles", `字幕底稿已就绪，共 ${track.cues.length} 条；准备生成字幕成片`, state);
}

function subtitleRetryState(state: PipelineState, inputVersion: string): PipelineState {
  const prior = state.subtitleRenderRetries;
  const attempts = prior ? prior.attemptsByInput[inputVersion] ?? 0 : state.renderAttempts?.["render-subtitles"] ?? 0;
  return { ...state, renderAttempts: { ...state.renderAttempts, "render-subtitles": attempts },
    subtitleRenderRetries: { inputVersion, attemptsByInput: { ...prior?.attemptsByInput, [inputVersion]: attempts } } };
}

/** A render-completion subtitle handoff may precede the pipeline's next tick.
 * Bind legacy counters to the old effective inputs before that handoff replaces
 * the source. This never resets a count, resumes a pipeline or buys generation. */
export function preserveLegacySubtitleRetryBasis(assemblyId:string,newRenderId:string):void {
  const track=get<{source_render_id:string;source_input_version:string}>(
    "SELECT source_render_id,source_input_version FROM assembly_subtitle_tracks WHERE assembly_id=?",assemblyId);
  if(!track || track.source_render_id===newRenderId || acceptedUpscaleUpload(assemblyId))return;
  const rows=all<PipelineRow>(`SELECT * FROM episode_pipelines WHERE status IN ('running','attention')
    AND json_valid(state_json) AND json_extract(state_json,'$.assemblyId')=?`,assemblyId);
  for(const row of rows) {
    const state=pipelineState(row);
    if(state.subtitleRenderRetries || !(Number(state.renderAttempts?.["render-subtitles"])>0))continue;
    const oldVersion=track.source_input_version || assemblySubtitleRenderInputVersion(assemblyId);
    if(oldVersion)updatePipeline(row,{state:subtitleRetryState(state,oldVersion)});
  }
}

let subtitleRetryScanAfterId = "";
/** Input fixes may wake an automatic exhausted burn, never an explicit cancellation.
 * Only bounded local reads run here; rendering still uses the fair media lane. */
function reconcileSubtitleRetryAttention(): void {
  const batch = (after: string, limit: number, through?: string) => all<PipelineRow>(`SELECT * FROM episode_pipelines
    WHERE status='attention' AND stage='render-subtitles' AND active_job_id IS NULL AND json_valid(error_json)
      AND json_extract(error_json,'$.code')='RENDER_RETRY_EXHAUSTED' AND id>?
      ${through === undefined ? "" : "AND id<=?"} ORDER BY id LIMIT ?`,
    ...(through === undefined ? [after, limit] : [after, through, limit]));
  const cursor = subtitleRetryScanAfterId, rows = batch(cursor, 16);
  if (rows.length < 16 && cursor) rows.push(...batch("", 16 - rows.length, cursor));
  subtitleRetryScanAfterId = rows.at(-1)?.id ?? "";
  for (const row of rows) {
    if (pipelineLaneById.has(row.id)) continue;
    const state = pipelineState(row), prior = state.subtitleRenderRetries;
    if (!prior || !state.assemblyId || state.episodeCancellation?.runId === row.run_id) continue;
    const track = get<{ id: string; status: string; episode_id: string }>(`SELECT s.id,s.status,a.episode_id
      FROM assembly_subtitle_tracks s JOIN assemblies a ON a.id=s.assembly_id WHERE s.assembly_id=?`, state.assemblyId);
    if (!track || track.id !== state.subtitleTrackId || track.episode_id !== row.episode_id
      || ["paused", "cancelled", "queued", "running"].includes(track.status)) continue;
    const master = state.masterRenderId ? getAssemblyRender(state.masterRenderId) : undefined;
    if (!master || master.assemblyId !== state.assemblyId || ["paused", "cancelled"].includes(master.status)) continue;
    let version: string | undefined;
    try { version = assemblySubtitleRenderInputVersion(state.assemblyId); }
    catch { continue; } // A missing/invalid packaging dependency is not a repaired input.
    if (!version || version === prior.inputVersion
      || (!continuousRepairEnabled() && (prior.attemptsByInput[version] ?? 0) >= MAX_TARGET_RETRIES)) continue;
    updatePipeline(row, { status: "running", finishedAt: null,
      message: "检测到字幕/母版或包装输入已实际修正，接回原渲染检查点；保留各版本失败次数，不重新生成分镜" });
  }
}

async function tickRenderSubtitles(row: PipelineRow): Promise<void> {
  reconcileMediaQueueOwners("subtitle-render", row.id);
  let state = pipelineState(row);
  if (!state.assemblyId || !state.subtitleTrackId) {
    throw new PipelineApiError("SUBTITLE_TRACK_MISSING", "流水线缺少字幕轨编号");
  }
  const assemblyId = state.assemblyId;
  ensureSampleAssemblyDeliveryRoute(assemblyId);
  if (subtitleRecoveryBlocked(row, state)) return;
  if (!acceptedUpscaleUpload(assemblyId) && !currentMasterReady(state)) { returnToCurrentMaster(row, state); return; }
  if (refreshChangedPackaging(row, state)) return;
  let track = getAssemblySubtitleTrack(state.assemblyId);
  if (!track || track.id !== state.subtitleTrackId) throw new PipelineApiError("SUBTITLE_TRACK_MISSING", "字幕轨不存在");
  const soundAlignmentGate = subtitleBurnAlignmentGate(state.assemblyId);
  if (soundAlignmentGate === "waiting") {
    const soundAlignment = speechAlignmentStatus(state.assemblyId);
    updatePipeline(row, { message: `正在等待按声音时间校准完成（${soundAlignment?.phase ?? soundAlignment?.status ?? "running"}）；完成后自动继续烧录，不重新提交` });
    return;
  }
  if (soundAlignmentGate === "blocked") {
    const soundAlignment = speechAlignmentStatus(state.assemblyId);
    throw new PipelineApiError("SUBTITLE_SOUND_ALIGNMENT_NOT_CERTIFIED",
      `按声音时间校准未全部通过（${soundAlignment?.status ?? "unknown"}），不会继续烧录；请先重新校准，或人工确认/保存时间轴后再导出`);
  }
  if (["paused", "cancelled"].includes(track.status)) throw new PipelineApiError("MEDIA_QUEUE_OWNER_BLOCKED",
    "字幕任务仍受原流水线暂停/取消约束，未消费失败重试次数；请核对原任务所属运行");
  if (track.stale) throw new PipelineApiError("SUBTITLE_TRACK_STALE", "总装 EDL 已变化，字幕轨需要重新生成");
  if (track.status === "draft" || track.status === "failed" || (track.status === "succeeded" && track.renderStale)) {
    const inputVersion = assemblySubtitleRenderInputVersion(state.assemblyId);
    if (!inputVersion) throw new PipelineApiError("SUBTITLE_TRACK_MISSING", "字幕有效输入不存在");
    const previouslyQueued = state.subtitleRenderRetries
      ? Object.hasOwn(state.subtitleRenderRetries.attemptsByInput, inputVersion)
      : (state.renderAttempts?.["render-subtitles"] ?? 0) > 0;
    state = subtitleRetryState(state, inputVersion);
    // Persist even on exhaustion so a later actual repair can be distinguished
    // from saving the same draft or merely restarting this process.
    const attempts = state.renderAttempts?.["render-subtitles"] ?? 0;
    if (attempts >= MAX_TARGET_RETRIES && !continuousRepairEnabled()) {
      updatePipeline(row, { state });
      throw new PipelineApiError("RENDER_RETRY_EXHAUSTED",
        `字幕成片已实际重试 ${attempts} 次仍失败，保留字幕与失败原因：${track.error?.message ?? "渲染失败"}`);
    }
    const retrying = track.status === "failed" || previouslyQueued;
    const queued = queueAssemblySubtitleRender(assemblyId);
    if (!queued.ok) throw new PipelineApiError("SUBTITLE_RENDER_BLOCKED", queued.error);
    track = queued.track;
    const nextAttempts = attempts + (retrying ? 1 : 0);
    updatePipeline(row, { state: { ...state, renderAttempts: { ...state.renderAttempts,
      "render-subtitles": nextAttempts }, subtitleRenderRetries: { inputVersion,
        attemptsByInput: { ...state.subtitleRenderRetries!.attemptsByInput, [inputVersion]: nextAttempts } } },
      message: `字幕成片已进入渲染队列：${track.id}${retrying ? `（重试 ${attempts + 1}${continuousRepairEnabled() ? "" : `/${MAX_TARGET_RETRIES}`}）` : ""}` });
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
  if (track.outputRole === "feature") { await tickAwaitUpscale(row); return; }
  advance(row, "delivery-qc", "字幕成片已生成；开始最终交付校验", state);
}

async function tickAwaitUpscale(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  const info = assemblyUpscaleInfo(state.assemblyId);
  if (info.mode !== "upscale") { advance(row, "render-subtitles", "继续一站到底总装", state); return; }
  if (!info.feature) { advance(row, "render-subtitles", "正片已更新，重新输出当前待超分正片", state); return; }
  if (info.upload) { advance(row, "render-subtitles", "超分正片已上传，继续总装正式交付成片", state); return; }
  updatePipeline(row, { status: "waiting-upload", stage: "await-upscale", progress: BASE_PROGRESS["await-upscale"],
    state: { ...state, completionTarget: undefined, deliveryQc: undefined, upscaleWait: { featureId: info.feature.id, runId: row.run_id,
      preparedAt: state.upscaleWait?.featureId === info.feature.id ? state.upscaleWait.preparedAt : nowIso() } },
    activeJobId: null, error: null, finishedAt: null,
    message: "480P 正片已完成（含字幕和 BGM，无片头片尾）。请下载正片进行超分，再在总装上传 720P 结果；上传后原流水线自动继续正式总装。" });
}

/** Upload only wakes the original explicit waiting checkpoint, never a user pause/cancellation. */
export function resumeAwaitingAssemblyUpscale(assemblyId: string): boolean {
  const row = get<PipelineRow>(`SELECT p.* FROM episode_pipelines p JOIN assemblies a ON a.episode_id=p.episode_id
    WHERE a.id=? AND p.status='waiting-upload' AND p.stage='await-upscale'`, assemblyId);
  const info=assemblyUpscaleInfo(assemblyId), wait=row ? pipelineState(row).upscaleWait : undefined;
  if (!row || pipelineState(row).assemblyId !== assemblyId || !info.upload || !info.feature
    || wait?.runId !== row.run_id) return false;
  updatePipeline(row, { status: "running", stage: "render-subtitles", finishedAt: null, error: null,
    state: { ...pipelineState(row), upscaleWait: { ...wait, featureId: info.feature.id } },
    message: "已收到当前正片的 720P 超分结果，接回原运行继续总装片头片尾；保留字幕、BGM 和重试记录" }, "waiting-upload");
  return true;
}

async function tickDeliveryQc(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  const uploadedBody=state.assemblyId ? acceptedUpscaleUpload(state.assemblyId) : undefined;
  if (!uploadedBody) assertDirectorRepairsComplete(state);
  if (!state.assemblyId || (!uploadedBody && !state.masterRenderId) || !state.subtitleTrackId) {
    throw new PipelineApiError("DELIVERY_OUTPUT_MISSING", "交付终检缺少总装、母版或字幕成片编号");
  }
  if (ensureSampleAssemblyDeliveryRoute(state.assemblyId)) {
    advance(row,"render-subtitles","480P 样片切换正片超分通道；保留原文件，输出不含片头片尾的正片",state);return;
  }
  if (subtitleRecoveryBlocked(row, state)) return;
  const assembly = getAssembly(state.assemblyId);
  const master = state.masterRenderId ? getAssemblyRender(state.masterRenderId) : null;
  const subtitle = getAssemblySubtitleTrack(state.assemblyId);
  if (!uploadedBody && !currentMasterReady(state)) { returnToCurrentMaster(row, state); return; }
  if (refreshChangedPackaging(row, state)) return;
  const masterReady = master?.status === "succeeded" && Boolean(master.outputPath);
  if (subtitle?.status === "succeeded" && subtitle.renderStale && !subtitle.stale) {
    advance(row, "render-subtitles", "字幕或包装输入已更新，保留字幕稿并重做当前成片；不重复生成分镜", state);
    return;
  }
  const subtitleReady = subtitle?.id === state.subtitleTrackId && subtitle.status === "succeeded" && subtitle.files.video;
  const subtitleStale = subtitle?.stale ?? true;
  if (subtitle?.outputRole === "feature" && subtitleReady) { await tickAwaitUpscale(row); return; }
  if (!assemblyFormalDeliveryReady(state.assemblyId)) throw new PipelineApiError("UPSCALE_FINAL_REQUIRED", "待超分正片尚未完成正式总装，不能作为交付完成");
  if (!assembly || (!uploadedBody && (!assembly.qc?.ok || !masterReady)) || !subtitleReady || subtitleStale) {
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
      deliveryQc: { checkedAt: finishedAt, masterReady, subtitleReady, subtitleStale, ...(uploadedBody ? {authoritativeUpscale:true} : {}) },
      completionTarget: "subtitled-final",
    },
    activeJobId: null,
    progress: 1,
    message: uploadedBody ? "回传正片正式总装完成：已加装所选片头片尾，保留回传画面、字幕与音轨，不重新判断上游剧情或剪辑版本"
      : `安全自动总装完成：无字幕母版与字幕成片均已落盘，${assembly.clips.length} 个片段通过终检${Object.keys(state.skippedTasks ?? {}).length > 0 ? `；另有 ${Object.keys(state.skippedTasks ?? {}).length} 个任务已跳过，可在任务清单中单独重做` : ""}`,
    error: null,
    finishedAt,
  });
  reconcileDeliveredShotCheckpoints(row.id, id => pipelineLaneById.has(id) && id !== row.id);
}

export function startEpisodePipeline(
  episodeId: string,
  input: Partial<EpisodePipelineConfig> = {},
): ReturnType<typeof getEpisodePipeline> {
  const current = rowForEpisode(episodeId);
  if (current) {
    if (input.resplitPolicy === "rebuild") throw new PipelineApiError("PIPELINE_RESET_REQUIRED",
      "已有流水线不能通过普通启动隐式换代重拆；请使用明确的重置入口确认保留归档后再执行");
    const stalledOriginalAudit = current.status === "running" && shotRows(current).some(child => {
      const state = pipelineState(child);
      return child.status === "running" && canResumeOriginalAssetBriefAudit(child, state);
    });
    if (current.status === "completed" || current.status === "running" && !stalledOriginalAudit) return getEpisodePipeline(episodeId);
    // A repeated Start means continue the durable checkpoint, not erase its run,
    // retry budgets and already-paid task ownership. Only explicit reset is fresh.
    return resumeEpisodePipeline(episodeId, input);
  }
  return startFreshEpisodePipeline(episodeId, input);
}

function startFreshEpisodePipeline(
  episodeId: string,
  input: Partial<EpisodePipelineConfig>,
): ReturnType<typeof getEpisodePipeline> {
  const episode = getEpisode(episodeId);
  if (!episode) throw new PipelineApiError("EPISODE_NOT_FOUND", "剧集不存在");
  const projectPacing = getDrama(episode.dramaId)?.productionContract.pacing;
  const current = rowForEpisode(episodeId);
  if (current?.status === "running") return getEpisodePipeline(episodeId);
  const pacing = resolveEpisodePacing(
    explicitPacingOverride(input),
    projectPacing,
    {
      minSeconds: DEFAULT_CONFIG.minSeconds,
      maxSeconds: DEFAULT_CONFIG.maxSeconds,
      targetSeconds: DEFAULT_CONFIG.targetSeconds,
    },
  );
  const config: EpisodePipelineConfig = {
    ...DEFAULT_CONFIG,
    ...input,
    ...pacing,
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
  config.reviewProfileId = modeDefaults["kernel.engine.pipeline.text"];
  if (automationMode === "deepseek" || config.executionMode === "end-to-end") {
    // 一站到底直接优选已回收视频；DeepSeek 也不能暗中回退到 Codex 做视觉 QC。
    config.videoIdentityQcEnabled = false;
  }
  if (config.jimengModel !== "Seedance 2.0 mini" && config.jimengModel !== "Seedance 2.5" && config.jimengModel !== "Seedance 2.6 Flash" && config.jimengModel !== "Seedance 2.5 (样片模式)") {
    throw new PipelineApiError("JIMENG_MODEL_UNSUPPORTED", "即梦模型只能选择 Seedance 2.0 mini、Seedance 2.5、Seedance 2.6 Flash 或 Seedance 2.5 (样片模式)");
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
  observePipelineExecution(rowForEpisode(episodeId)!, { fresh: true });
  return getEpisodePipeline(episodeId);
}

/** Validate everything first; the caller cancels unstarted private jobs only after all other checks pass. */
function guardCheckpointReplacement(row: PipelineRow, action: string): () => void {
  const children = shotRows(row);
  if (pipelineLaneById.has(row.id) || children.some((child) => pipelineLaneById.has(child.id)))
    throw new PipelineApiError("PIPELINE_CHECKPOINT_BUSY", `当前检查点仍在收尾，暂不能${action}；请等待原步骤完成，普通暂停/续跑不受影响`);
  const pointers = [...new Set([row.active_job_id, ...children.map((child) => child.active_job_id),
    pipelineState(row).keyframeRemediationJob?.jobId,
    ...children.map((child) => pipelineState(child).keyframeRemediationJob?.jobId)].filter((id): id is string => Boolean(id)))];
  const jobs = all<{ id: string; target_type: string; status: string; remote_task_id: string | null }>(`
    SELECT id,target_type,status,remote_task_id FROM jobs WHERE status IN ('queued','running') AND (
      (target_type='shot' AND target_id IN (SELECT id FROM shots WHERE episode_id=?))
      OR (json_extract(input_json,'$.options.pipelineOwner.pipelineId')=? AND json_extract(input_json,'$.options.pipelineOwner.runId')=?)
      ${pointers.length ? `OR id IN (${pointers.map(() => "?").join(",")})` : ""})`, row.episode_id, row.id, row.run_id, ...pointers);
  const active = jobs.find((job) => job.status === "running" || Boolean(job.remote_task_id)
    || Boolean(getJimengBrowserTask(job.id)?.submittedAt));
  if (active) throw new PipelineApiError("PIPELINE_ACTIVE_JOB_RUNNING",
    `原检查点后台任务 ${active.id} 仍在执行或已提交，不能${action}；请等待原任务回收，避免丢失产物或重复付费`);
  return () => { for (const job of jobs) if (job.target_type !== "asset-item") cancelQueuedJob(job.id); };
}

function supersedeQueuedNonVideoJob(jobId: string, episodeId: string, config: EpisodePipelineConfig): boolean {
  const job = get<{ capability: "text" | "image" | "video"; profile_id: string; status: string; attempt: number;
    remote_task_id: string | null; target_type: string; target_id: string }>("SELECT * FROM jobs WHERE id=?", jobId);
  // Only a never-executed queued request can change route. In-flight, submitted,
  // completed and manually cancelled tasks keep their immutable original snapshot.
  if (!job || (job.capability !== "text" && job.capability !== "image") || job.status !== "queued" || job.attempt !== 0 || job.remote_task_id
    || job.profile_id === config[`${job.capability}ProfileId`]) return false;
  if (job.target_type === "asset-item" && get(`SELECT p.id FROM episode_pipelines p
    JOIN shots s ON s.episode_id=p.episode_id JOIN shot_asset_refs r ON r.shot_id=s.id
    WHERE p.status='running' AND p.episode_id<>? AND r.item_id=? LIMIT 1`, episodeId, job.target_id)) return false;
  if (!cancelQueuedJob(jobId).ok) return false;
  run("UPDATE jobs SET error_json=? WHERE id=? AND status='cancelled'", toJson({ code: "PIPELINE_ROUTE_SUPERSEDED",
    message: "用户续跑时切换通道，尚未执行的旧任务已退队；后续按当前通道新建，原快照保留。" }), jobId);
  return true;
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
  const existingAssembly = get<{ id: string }>("SELECT id FROM assemblies WHERE episode_id=?", episodeId);
  const required = assemblyRequiredShots(shots, "assembly", existingAssembly ? getAssembly(existingAssembly.id)?.excludedShotIds : []);
  if (!required.length) throw new PipelineApiError("ASSEMBLY_SHOTS_MISSING", "全部分镜已移出总装，不能交付空成片；请先恢复需要的片段");
  const readiness = collectLatestShotVideosForAssembly(required);
  if (readiness.pending.length > 0) throw new PipelineApiError("ASSEMBLY_VIDEOS_PENDING",
    `还有 ${readiness.pending.length} 个分镜的视频在生成中（${readiness.pending.slice(0, 6).map((shot) => shot.code).join("、")}），请等待最新结果回收后再启动总装。`);
  if (!readiness.ready) throw new PipelineApiError("ASSEMBLY_VIDEOS_PENDING", "最新视频结果尚未全部采集完成，请稍后再启动总装。");
  const missingVideos = required.filter((shot) => !usableSelectedAsset(shot.id, "video"));
  if (missingVideos.length > 0) {
    throw new PipelineApiError(
      "ASSEMBLY_VIDEOS_MISSING",
      `还有 ${missingVideos.length} 个分镜没有优选视频（${missingVideos.slice(0, 6).map((shot) => shot.code).join("、")}），请补齐后再启动总装自动化。`,
    );
  }
  const current = rowForEpisode(episodeId);
  if (current?.status === "running") throw new PipelineApiError("PIPELINE_ALREADY_RUNNING", "当前仍有自动化在运行，请先暂停或等待完成");
  // 明确重新总装：旧的 720P 回传正片对应的是上一版剪辑，必须先撤销，按最新分镜重新出片。
  if (existingAssembly) invalidateUpscaleUpload(existingAssembly.id);
  const cancelUnstarted = current ? guardCheckpointReplacement(current, "切换到新的总装运行") : () => {};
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
  cancelUnstarted();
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
    reviewProfileId: input.reviewProfileId ?? input.textProfileId ?? modeDefaults["kernel.engine.pipeline.text"],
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
      `已锁定 ${required.length} 个最新优选视频；开始可重复总装`, now, now, current.id,
    );
  } else {
    run(
      `INSERT INTO episode_pipelines
        (id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at,started_at,finished_at)
       VALUES (?,?,?,'running','create-assembly',?,?,NULL,?,?,NULL,?,?,?,NULL)`,
      newId("pipe"), episodeId, runId, toJson(config), toJson(state), BASE_PROGRESS["create-assembly"],
      `已锁定 ${required.length} 个最新优选视频；开始可重复总装`, now, now, now,
    );
  }
  observePipelineExecution(rowForEpisode(episodeId)!, { fresh: true });
  return getEpisodePipeline(episodeId);
}

export function pauseEpisodePipeline(episodeId: string): ReturnType<typeof getEpisodePipeline> {
  const row = rowForEpisode(episodeId);
  if (!row) return null;
  updatePipeline(row, { status: "paused", message: `已暂停在：${STAGE_LABELS[row.stage]}` });
  reconcileMediaQueueOwners(undefined, row.id);
  return getEpisodePipeline(episodeId);
}

export function cancelEpisodePipeline(episodeId: string): ReturnType<typeof getEpisodePipeline> {
  const row = rowForEpisode(episodeId);
  if (!row) return null;
  db.exec("SAVEPOINT episode_cancel");
  try {
  if (row.active_job_id) cancelQueuedJob(row.active_job_id);
  for (const child of shotRows(row)) {
    // Shared asset preparation belongs to all referencing episodes, not the cancelling one.
    if (child.active_job_id && child.stage !== "prepare-assets") cancelQueuedJob(child.active_job_id);
    if (child.status === "running" || child.status === "attention") {
      const cancelledAt = nowIso();
      updatePipeline(child, { status: "cancelled", finishedAt: cancelledAt,
        state: { ...pipelineState(child), episodeCancellation: { version: 1, runId: row.run_id,
          cancelledAt, previousStatus: child.status, originalActiveJobId: child.active_job_id } },
        message: "本镜随整集取消，原任务、成果和修复预算保留；明确重启本集后从原检查点复核" }, row.status);
    }
  }
  updatePipeline(row, {
    status: "cancelled",
    activeJobId: null,
    message: `已取消自动化；当前成果和检查点已保留。可调整配置后直接重新启动。`,
    error: null,
    finishedAt: nowIso(),
  });
  reconcileMediaQueueOwners(undefined, row.id);
  db.exec("RELEASE episode_cancel");
  } catch (error) { db.exec("ROLLBACK TO episode_cancel; RELEASE episode_cancel"); throw error; }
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
  const cancelUnstarted = guardCheckpointReplacement(row, "重置分镜");

  const cleanReason = reason.trim() || "用户主动重置自动化";
  cancelUnstarted();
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

  // 旧运行的 pacing 属于历史设置；显式重置时按“本次手动覆盖 > 当前项目设置 > 默认”
  // 重新解析。续跑仍走 resumeEpisodePipeline，原样保留已确认的历史设置。
  const { minSeconds: _oldMin, maxSeconds: _oldMax, targetSeconds: _oldTarget, ...storedNonPacing } = pipelineConfig(row);
  const explicitPacing = explicitPacingOverride(input);
  return startFreshEpisodePipeline(episodeId, {
    ...storedNonPacing,
    ...input,
    ...explicitPacing,
    resplitPolicy: mode === "from-script" ? "rebuild" : "continue",
  });
}

/**
 * Explicit episode-level "regenerate all videos" action. It keeps the
 * storyboard, mounted assets, selected keyframes and already-reviewed video
 * prompts, retires only the current video selections, and resumes from
 * generate-videos with a newly selected Jimeng model.
 *
 * Old video files and jobs are retained as candidates. Until the replacement
 * for a shot is selected, the dependencyKeyframeRepair checkpoint tells the
 * scheduler that the previous paid video job is a superseded generation, not
 * an unfinished one to reconnect or resubmit.
 */
export function regenerateEpisodeVideos(
  episodeId: string,
  input: { jimengModel?: string } = {},
): ReturnType<typeof getEpisodePipeline> {
  let row = rowForEpisode(episodeId);
  if (row?.status === "running") throw new PipelineApiError("PIPELINE_RUNNING", "流水线正在运行，请等它结束或暂停后再重生成视频");
  if (row && (pipelineLaneById.has(row.id) || shotRows(row).some((child) => pipelineLaneById.has(child.id))))
    throw new PipelineApiError("PIPELINE_CHECKPOINT_BUSY", "当前检查点正在完成后台更新，请稍后再试");
  if (getProfile(DREAMINA_CLI_PROFILE_ID)?.adapter !== "dreamina-canvas-cli")
    throw new PipelineApiError("VIDEO_REGENERATION_PROFILE_UNSUPPORTED", "整集视频重生成需要用即梦 CLI 视频通道，但该通道当前不可用");
  const model = normalizeJimengBrowserModel(input.jimengModel ?? "Seedance 2.6 Flash");
  if (!model) throw new PipelineApiError("JIMENG_MODEL_UNSUPPORTED", "未知的即梦视频模型");
  const shots = listShots(episodeId);
  if (!shots.length) throw new PipelineApiError("SHOTS_MISSING", "本集还没有分镜，不能重生成视频");
  const busy = get<{ id: string }>(
    `SELECT j.id FROM jobs j JOIN shots s ON s.id=j.target_id
     WHERE s.episode_id=? AND j.target_type='shot' AND j.capability='video' AND j.status IN ('queued','running') LIMIT 1`,
    episodeId,
  );
  if (busy) throw new PipelineApiError("VIDEO_REGENERATION_BUSY", `本集还有视频任务 ${busy.id} 正在执行；等待完成后再重生成`);
  const plan = shots.map((shot) => {
    const image = selectedKeyframeForVideoRegeneration(shot.id);
    const video = selectedAssets(shot.id, "video");
    if (!image) throw new PipelineApiError("VIDEO_REGENERATION_KEYFRAME_MISSING",
      `${shot.code} 没有可用的优选关键帧；整集重生成视频不会重做关键帧，请先补齐关键帧`);
    // This is the special 2.6 whole-episode path: having a selected keyframe
    // board is sufficient. Prompt review state and old video task are not gates.
    return { shot, image, video };
  });
  if (!row) {
    // Episodes that pre-date the persistent pipeline still get this action:
    // initialize from their already-produced assets, then switch to video-only
    // regeneration below.
    startEpisodePipeline(episodeId, { jimengModel: model, videoProfileId: DREAMINA_CLI_PROFILE_ID,
      executionMode: "end-to-end", resplitPolicy: "continue" });
    row = rowForEpisode(episodeId);
    if (!row) throw new PipelineApiError("PIPELINE_NOT_FOUND", "无法为这一集建立流水线记录");
  }
  const config = pipelineConfig(row), state = pipelineState(row);

  const batchId = newId("vreg"), now = nowIso();
  const regeneration: NonNullable<PipelineState["videoRegeneration"]> = {
    startedAt: now, model, shotIds: shots.map((shot) => shot.id), requireSpeechAlignment: true,
  };
  const children = shotRows(row);
  const clearForFreshVideo = (inputState: PipelineState): PipelineState => {
    const next = { ...clearActiveState(row, inputState) } as PipelineState & Record<string, unknown>;
    for (const key of ["assemblyRepairVersions", "assemblyQcRecovery", "assemblyId", "blockedInputSignature", "blockedJobReceipt",
      "completionTarget", "deliveryQc", "dependencyKeyframeRepair", "dependencyWait", "directorApplied", "directorReview", "directorRegeneration", "directorRunKey",
      "directorSkipped", "directorWarnings", "episodeCancellation", "keyframeBlocks", "keyframeHardFailure", "keyframeGateSignature",
      "keyframeRemediationJob", "manualKeyframeContinuation", "manualShotHold", "masterRenderId", "packaging", "partialCompletion",
      "propContinuityBlocks", "recoveryIssues", "renderAttempts", "resumeAudit", "resumedSelectedKeyframe", "shotResumeFence",
      "skippedTasks", "subtitleRenderRetries", "subtitleTrackId", "upscaleWait", "assetDiscovery", "assetRepair"]) delete next[key];
    next.retryAttempts = {};
    delete next.stageRetryAttempts;
    return next;
  };
  db.exec("BEGIN IMMEDIATE");
  try {
    // Flip the parent to running first: updatePipeline(child) only writes while
    // its parent is running. Writing children first failed the EXISTS guard,
    // leaving old selected videos and old child states in place.
    const next = clearForFreshVideo(state);
    next.videoRegeneration = regeneration;
    // Video regeneration always resumes the production pipeline, even if the
    // previous checkpoint had been narrowed to assembly-only scope. Otherwise
    // resume takes the assembly shortcut and leaves a failed video job parked.
    const regenerationConfig = { ...config, runScope: "production" as const,
      videoProfileId: DREAMINA_CLI_PROFILE_ID, jimengModel: model };
    run("UPDATE episode_pipelines SET config_json=? WHERE id=? AND run_id=?",
      toJson(regenerationConfig), row.id, row.run_id);
    updatePipeline(row, { status: "running", stage: "generate-videos", activeJobId: null, error: null, finishedAt: null,
      progress: BASE_PROGRESS["generate-videos"], state: next,
      message: `已开始用 ${model} 重生成 ${shots.length} 个分镜视频；关键帧、参考、现有视频提示词与旧成片均保留` });
    for (const { shot, image, video } of plan) {
      run("UPDATE assets SET selected=0 WHERE shot_id=? AND kind='video' AND selected=1", shot.id);
      const child = children.find((candidate) => candidate.scope_shot_id === shot.id);
      if (child) {
        const next = clearForFreshVideo(pipelineState(child));
        next.videoRegeneration = regeneration;
        run("UPDATE episode_pipelines SET config_json=? WHERE id=? AND run_id=?",
          toJson({ ...pipelineConfig(child), runScope: "production" as const,
            videoProfileId: DREAMINA_CLI_PROFILE_ID, jimengModel: model }), child.id, row.run_id);
        updatePipeline(child, { status: "running", stage: "generate-videos", activeJobId: null, error: null, finishedAt: null,
          progress: BASE_PROGRESS["generate-videos"], state: next,
          message: `${shot.code} 使用 ${model} 重生成视频（保留关键帧、参考与现有提示词）` });
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  recordAutomationEvent({ episodeId, runId: row.run_id, targetId: shots[0].id, kind: "recovery",
    detail: { action: "video-model-regeneration", model, previousModel: config.jimengModel, shotIds: shots.map((shot) => shot.id),
      result: "resumed", budget: "new-video-generation" } });
  return getEpisodePipeline(episodeId);
}

/**
 * Start the same video-only regeneration for every episode of one drama.
 * Preflight the whole drama before changing any episode, so a missing
 * keyframe or running episode cannot leave a silently half-started series.
 */
export function regenerateDramaVideos(dramaId: string, input: { jimengModel?: string } = {}) {
  const drama = getDrama(dramaId);
  if (!drama) throw new PipelineApiError("DRAMA_NOT_FOUND", "漫剧项目不存在");
  const episodes = all<{ id: string; code: string; title: string }>(
    "SELECT id,code,title FROM episodes WHERE drama_id=? ORDER BY ord,id", dramaId);
  if (!episodes.length) throw new PipelineApiError("EPISODES_MISSING", "这部剧还没有剧集，不能重做全集");
  if (getProfile(DREAMINA_CLI_PROFILE_ID)?.adapter !== "dreamina-canvas-cli")
    throw new PipelineApiError("VIDEO_REGENERATION_PROFILE_UNSUPPORTED", "全集视频重生成需要用即梦 CLI 视频通道，但该通道当前不可用");
  const model = normalizeJimengBrowserModel(input.jimengModel ?? "Seedance 2.6 Flash");
  if (!model) throw new PipelineApiError("JIMENG_MODEL_UNSUPPORTED", "未知的即梦视频模型");

  const blockers: string[] = [];
  for (const episode of episodes) {
    const row = rowForEpisode(episode.id);
    if (row?.status === "running") {
      blockers.push(`${episode.code} 正在运行流水线`);
      continue;
    }
    if (row && (pipelineLaneById.has(row.id) || shotRows(row).some((child) => pipelineLaneById.has(child.id)))) {
      blockers.push(`${episode.code} 检查点正在完成后台更新`);
      continue;
    }
    const shots = listShots(episode.id);
    if (!shots.length) {
      blockers.push(`${episode.code} 还没有分镜`);
      continue;
    }
    const busy = get<{ id: string }>(
      `SELECT j.id FROM jobs j JOIN shots s ON s.id=j.target_id
       WHERE s.episode_id=? AND j.target_type='shot' AND j.capability='video'
         AND j.status IN ('queued','running') LIMIT 1`, episode.id);
    if (busy) {
      blockers.push(`${episode.code} 还有视频任务 ${busy.id} 正在执行`);
      continue;
    }
    const missing = shots.find((shot) => !selectedKeyframeForVideoRegeneration(shot.id));
    if (missing) blockers.push(`${episode.code} ${missing.code} 没有可用的优选关键帧`);
  }
  if (blockers.length) {
    throw new PipelineApiError("DRAMA_VIDEO_REGENERATION_BLOCKED",
      `还没有重做任何视频。请先处理这些卡点：${blockers.slice(0, 12).join("；")}${blockers.length > 12 ? `；另 ${blockers.length - 12} 项` : ""}`);
  }

  const started: Array<{ episodeId: string; code: string }> = [];
  const failures: Array<{ episodeId: string; code: string; error: string }> = [];
  for (const episode of episodes) {
    try {
      regenerateEpisodeVideos(episode.id, { jimengModel: model });
      started.push({ episodeId: episode.id, code: episode.code });
    } catch (error) {
      failures.push({ episodeId: episode.id, code: episode.code,
        error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (!started.length) {
    throw new PipelineApiError("DRAMA_VIDEO_REGENERATION_FAILED",
      failures.map((item) => `${item.code}：${item.error}`).join("；") || "没有剧集启动成功");
  }
  recordAutomationEvent({ episodeId: started[0].episodeId, runId: rowForEpisode(started[0].episodeId)?.run_id ?? "drama-batch",
    targetId: started[0].episodeId, kind: "recovery", detail: { action: "drama-video-model-regeneration", dramaId,
      model, started, failures, requireSpeechAlignment: true, budget: "new-video-generation" } });
  return {
    dramaId, model, started: started.length,
    episodes: episodes.map((episode) => ({
      episodeId: episode.id, code: episode.code,
      ok: started.some((item) => item.episodeId === episode.id),
      error: failures.find((item) => item.episodeId === episode.id)?.error,
    })),
  };
}

/** Migrate only a proved pre-submit stale-QC failure of the current director decision.
 * No completed episode is awakened by a background scan, and ambiguous paid history
 * is never interpreted as permission to submit another video. */
function completedDirectorRepairPlan(row: PipelineRow, state: PipelineState): PipelineState["directorRegeneration"] {
  if (row.status !== "completed" || !state.assemblyId || !state.directorRunKey
    || !state.directorRunKey.startsWith(`${row.id}:auto-director-v4:${row.run_id}:`)) return undefined;
  const summary = get<{ result_json: string; updated_at: string }>(`SELECT result_json,updated_at FROM assembly_automation_runs
    WHERE run_key=? AND assembly_id=? AND status='succeeded'`, state.directorRunKey, state.assemblyId);
  const result = fromJson<{ resultVersion?: string; skipped?: Array<{ action: string; shotCode: string; instruction: string }> }>(summary?.result_json ?? "{}", {});
  const version = assemblyDirectorInputVersion(state.assemblyId);
  if (!summary || !version || result.resultVersion !== version) return undefined;
  const tasks: NonNullable<PipelineState["directorRegeneration"]>["tasks"] = [];
  for (const warning of state.directorWarnings ?? []) {
    if (warning.status !== "failed" && warning.status !== "unresolved") continue;
    if (warning.action !== "regenerate" || !warning.originalAssetId || !/跨镜质检已过期/u.test(warning.reason)) return undefined;
    const skipped = result.skipped?.find(item => item.action === warning.action && item.shotCode === warning.shotCode
      && item.instruction === warning.instruction);
    const clip = getAssembly(state.assemblyId)?.clips.find(item => item.shotCode === warning.shotCode);
    if (!skipped || !clip || clip.assetId !== warning.originalAssetId
      || selectedAssets(clip.shotId, "video")?.id !== warning.originalAssetId
      || get(`SELECT id FROM jobs WHERE capability='video' AND target_type='shot' AND target_id=? AND created_at>=? LIMIT 1`,
        clip.shotId, summary.updated_at)) return undefined;
    const existing = tasks.find(task => task.shotId === clip.shotId);
    if (existing) existing.instructions.push(warning.instruction);
    else tasks.push({ shotId: clip.shotId, shotCode: warning.shotCode, originalAssetId: warning.originalAssetId,
      instructions: [warning.instruction] });
  }
  return tasks.length ? { tasks, index: 0, inputVersion: version } : undefined;
}

/** Explicit resume only: reconstruct a proved lost text checkpoint, not a new plan.
 * Historical attention is never awakened merely because a release was installed. */
function restoreLegacyReplanForResume(row: PipelineRow, state: PipelineState, profileId?: string): PipelineState {
  if (!profileId || row.status !== "attention" || row.stage !== "generate-keyframes") return state;
  const active = state.keyframeRemediationJob;
  if (active) {
    const execution = getJobExecution(active.jobId), shot = getShot(active.shotId);
    const owner = execution?.request.options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
    const receipt = get<{ output_json: string | null }>("SELECT output_json FROM jobs WHERE id=?", active.jobId);
    if (execution?.job.status !== "failed" || execution.job.capability !== "text" || execution.job.profileId !== profileId
      || execution.job.targetType !== "shot" || execution.job.targetId !== active.shotId || !shot
      || (row.active_job_id && row.active_job_id !== active.jobId) || hasInFlightKeyframeWork(active.shotId)
      || !receipt || (receipt.output_json !== null && receipt.output_json.trim() !== "" && receipt.output_json.trim() !== "null")
      || execution.request.options?.taskRole !== (active.proposalJobId ? "keyframe-strategy-audit" : "keyframe-prompt-writing")
      || execution.request.options?.promptTarget !== "keyframe" || execution.request.options?.autoApplyPrompt !== false
      || (row.scope_shot_id && row.scope_shot_id !== shot.id) || shot.episodeId !== row.episode_id
      || keyframeInputSignature(shot) !== active.inputSignature || !execution.job.error
      || !codexConfigurationError(execution.job.error.message)
      || owner?.pipelineId !== (row.parent_pipeline_id ?? row.id) || owner.runId !== row.run_id
      || owner.shotNodeId !== (row.scope_shot_id ? row.id : undefined)) return state;
    return { ...state, activeRecoveryKey: undefined, keyframeRemediationJob: { ...active,
      configurationResumeAt: nowIso(), technicalError: { code: "KEYFRAME_REPLAN_TECHNICAL",
        message: execution.job.error.message, retryable: true } } };
  }
  if (row.active_job_id) return state;
  for (const shot of pipelineShots(row)) {
    const receipt = legacyKeyframeReplanReceipt({ pipelineId: row.parent_pipeline_id ?? row.id,
      shotNodeId: row.scope_shot_id ? row.id : undefined, runId: row.run_id, shotId: shot.id,
      status: row.status, stage: row.stage, activeJobId: row.active_job_id, profileId,
      currentSignature: keyframeInputSignature(shot), blockSignature: state.keyframeBlocks?.[shot.id]?.inputSignature,
      attempts: state.keyframeRemediationAttempts?.[shot.id], hasRemediation: Boolean(state.keyframeRemediationJob),
      hasRecoveryRecord: Boolean(state.keyframeReplanRecoveries?.[shot.id]) });
    if (!receipt) continue;
    const resumedAt = nowIso();
    const blockedKey = `generate-keyframes:${shot.id}:blocked`, blockedIssue = state.recoveryIssues?.[blockedKey];
    return { ...state, activeRecoveryKey: undefined,
      recoveryIssues: { ...state.recoveryIssues, ...(blockedIssue?.code === "KEYFRAME_REPAIR_REQUIRED"
        ? { [blockedKey]: { ...blockedIssue, attempts: { ...blockedIssue.attempts, content: receipt.contentAttemptsAfter } } } : {}) },
      activeAction: "keyframe-replan", activeTargetId: shot.id,
      keyframeRemediationAttempts: { ...state.keyframeRemediationAttempts,
        [shot.id]: { inputSignature: receipt.inputSignature, attempts: receipt.contentAttemptsAfter,
          lastError: state.keyframeRemediationAttempts![shot.id]!.lastError } },
      keyframeRemediationJob: { shotId: shot.id, inputSignature: receipt.inputSignature, jobId: receipt.jobId,
        restoredAttemptNumber: receipt.attemptNumber,
        // An explicit resume authorizes one replay of this exact TEXT request. If
        // its runtime is still unusable, the new immutable failure stops clearly.
        technicalError: { code: "KEYFRAME_REPLAN_TECHNICAL", message: receipt.error.message, retryable: true } },
      keyframeReplanRecoveries: { ...state.keyframeReplanRecoveries, [shot.id]: { version: 1,
        jobId: receipt.jobId, inputSignature: receipt.inputSignature, contentAttemptsBefore: receipt.attemptNumber,
        contentAttemptsAfter: receipt.contentAttemptsAfter, resumedAt, originalError: receipt.error,
        ...(blockedIssue ? { originalBlockedIssue: blockedIssue } : {}) } },
    };
  }
  return state;
}

/** Read-only proof of one failed owned TEXT step, including its current model input.
 * The same proof is repeated immediately before the normal tick dispatches it. */
function timeoutTextBinding(execution: NonNullable<ReturnType<typeof getJobExecution>>) {
  if (!codexTextTimeoutQuiescenceEligible(execution.job.error)) return;
  const raw = execution.job.error!.raw as { codexTextExecution: { attempts: Array<{ executableKey: string }> } };
  return { jobId: execution.job.id, attempt: execution.job.attempt, executableKey: raw.codexTextExecution.attempts[0]!.executableKey };
}

function failedOwnedTechnicalTextProof(row: PipelineRow, state: PipelineState, config: EpisodePipelineConfig,
  serverTimeoutProof?: CodexTextQuiescenceProof, preflightTimeout = false, changedDiscoverySource = false) {
  const key = state.activeRecoveryKey, issue = key ? state.recoveryIssues?.[key] : undefined;
  const parent = row.parent_pipeline_id ? get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", row.parent_pipeline_id) : undefined;
  if (!row.scope_shot_id || !parent || parent.episode_id !== row.episode_id || parent.run_id !== row.run_id || !["running", "attention"].includes(parent.status)
    || !["running", "attention"].includes(row.status) || row.stage !== "prepare-assets" || !row.active_job_id
    || state.manualShotHold || state.independentAssetPreparation || state.keyframeRemediationJob
    || !key || !issue || issue.runId !== row.run_id || issue.category !== "technical" || issue.action !== "poll-original"
    || !["needs_decision", "retry_at"].includes(issue.status) || issue.retryable === false
    || !Number.isSafeInteger(issue.attempts.technical) || issue.attempts.technical < 3) return;
  const shot = getShot(row.scope_shot_id), execution = getJobExecution(row.active_job_id);
  const record = get<{ output_json: string | null; remote_task_id: string | null; profile_snapshot_json: string }>(
    "SELECT output_json,remote_task_id,profile_snapshot_json FROM jobs WHERE id=?", row.active_job_id);
  const sameOwner = (request: WorkerRequest) => {
    const owner = request.options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
    return owner?.pipelineId === parent.id && owner.runId === row.run_id && owner.shotNodeId === row.id;
  };
  const allowedFailure = (candidate: NonNullable<ReturnType<typeof getJobExecution>>) => {
    if (candidate.job.error?.code === "CODEX_RUN_FAILED") return true;
    const binding = timeoutTextBinding(candidate);
    if (!binding) return false;
    const saved = candidate.job.id === row.active_job_id && serverTimeoutProof
      ? serverTimeoutProof : state.ownedTechnicalTextResumes?.[candidate.job.id]?.timeoutQuiescence;
    return Boolean(saved && codexTextQuiescenceProofMatches(saved, binding)
      || preflightTimeout && candidate.job.id === row.active_job_id);
  };
  if (!shot || shot.episodeId !== row.episode_id || !execution || execution.job.status !== "failed"
    || execution.job.capability !== "text" || !execution.job.error || !allowedFailure(execution)
    || execution.job.error.retryable === false || issue.code !== execution.job.error.code || hasActiveJobExecution(execution.job.id)
    || fromJson<{ retryable?: boolean }>(row.error_json, {}).retryable === false
    || !record || record.remote_task_id || record.output_json !== null && !["", "null"].includes(record.output_json.trim())
    || !sameOwner(execution.request) || ![config.textProfileId, reviewProfileFor(config, true)].includes(execution.job.profileId)
    || codexConfigurationError(execution.job.error.message)
    || get("SELECT id FROM jobs WHERE status IN ('queued','running') AND json_extract(input_json,'$.options.pipelineOwner.pipelineId')=? AND json_extract(input_json,'$.options.pipelineOwner.runId')=? AND json_extract(input_json,'$.options.pipelineOwner.shotNodeId')=? LIMIT 1", parent.id, row.run_id, row.id)
    || get("SELECT id FROM durable_text_invocations WHERE status IN ('queued','running') AND json_extract(scope_json,'$.targetId') IN (?,?) LIMIT 1", shot.id, state.activeTargetId ?? shot.id)) return;
  const profile = getProfile(execution.job.profileId);
  if (!profile?.enabled || execution.job.error.code === "CODEX_TIMEOUT" && profile.adapter !== "codex-agent"
    || !isDeepStrictEqual(fromJson(record.profile_snapshot_json, null), fromJson(toJson(profile), null))) return;
  const normalized = (request: WorkerRequest) => {
    const options = { ...request.options };
    for (const key of ["pipelineOwner", "idempotencyKey", "activeTaskKey", "retryOfJobId"]) delete options[key];
    return { ...request, referenceImages: request.referenceImages ?? [], options };
  };
  const matches = (request: WorkerRequest, expected: WorkerRequest) => isDeepStrictEqual(normalized(request), normalized(expected));
  const proposal = (jobId: string | undefined, expected: WorkerRequest) => {
    const prior = jobId ? getJobExecution(jobId) : undefined;
    const base = prior ? assetOutputBaseRequest(prior.request) : undefined;
    return prior?.job.status === "succeeded" && prior.job.capability === "text" && prior.job.targetType === "shot"
      && prior.job.targetId === shot.id && prior.job.output?.kind === "text" && sameOwner(prior.request)
      && base && matches(base, expected) ? prior.job.output.text ?? "" : undefined;
  };
  try {
    let expected: WorkerRequest | undefined, sourceVersion: string;
    const lineageSeals: string[] = [];
    const base = assetOutputBaseRequest(execution.request);
    if (!base) return;
    if (state.activeAction === "asset-discovery" && state.assetDiscovery && state.activeTargetId === shot.id
      && execution.job.targetType === "shot" && execution.job.targetId === shot.id) {
      const pending = state.assetDiscovery;
      const current = assetDiscoveryInput(shot.id, pending.input.trigger, pending.input.purpose,
        pending.input.formal?.candidate.id, pending.input.formal?.visualAvailable, pending.input.mountedTargetIds);
      if (manualAssetRefConflict(shot.id) || !changedDiscoverySource && current.inputSignature !== pending.input.inputSignature
        || issue.inputVersion !== pending.input.inputSignature || pending.invalidJobId || pending.outputRepair
        || pending.reconciliation && !mountedReconciliationCurrent(pending.reconciliation.context)
        || pending.appearance && (!propAppearanceCurrent(pending.appearance.context) || propContinuityApproval(shot.id).approved)) return;
      sourceVersion = current.inputSignature;
      // Replacing an obsolete failed analysis is distinct from replaying it.
      // Prove its immutable request against its ORIGINAL input; the fresh input
      // will be inventoried and independently audited by the normal stage.
      const original = changedDiscoverySource ? pending.input : current;
      if (pending.appearance) {
        const appearance = pending.appearance;
        if (appearance.plan) {
          const raw = proposal(appearance.proposalJobId, propAppearanceRequest(appearance.context));
          if (raw === undefined || !isDeepStrictEqual(parsePropAppearance(raw, appearance.context), appearance.plan)) return;
        }
        expected = appearance.plan ? propAppearanceAuditRequest(appearance.context, appearance.plan) : propAppearanceRequest(appearance.context);
      } else if (pending.reconciliation) {
        const reconciliation = pending.reconciliation;
        if (reconciliation.proposal) {
          const raw = proposal(reconciliation.proposalJobId, mountedReconciliationRequest(reconciliation.context));
          if (raw === undefined || !isDeepStrictEqual(parseMountedReconciliation(raw, reconciliation.context), reconciliation.proposal)) return;
        }
        expected = reconciliation.proposal ? mountedReconciliationAuditRequest(reconciliation.context, reconciliation.proposal)
          : mountedReconciliationRequest(reconciliation.context);
      } else if (pending.proposal) {
        const prior = pending.proposalJobId ? getJobExecution(pending.proposalJobId) : undefined;
        if (prior?.job.status !== "succeeded" || prior.job.capability !== "text" || prior.job.targetType !== "shot"
          || prior.job.targetId !== shot.id || prior.job.output?.kind !== "text" || !sameOwner(prior.request)
          || !assetDiscoveryReceiptInput(prior.request, original)
          || !isDeepStrictEqual(parseDiscoveryWithRepair(prior.job.output.text ?? "", original, true), pending.proposal)) return;
        const version = base.options?.mountedEvidenceAuditVersion ?? 1;
        if (![1, 2, 3, 4, 5].includes(Number(version))) return;
        expected = pending.proposal.decision === "correct-asset"
          ? formalCorrectionAuditRequest(pending.input.formal!, pending.proposal.corrections!)
          : needsMountedEvidenceAudit(pending.input, pending.proposal) && !pending.mountedAuditJobId
            ? mountedEvidenceAuditRequest(pending.input, pending.proposal, Number(version) as 1 | 2 | 3 | 4 | 5)
            : sceneBindingAuditRequest(pending.input.scene!, pending.proposal.bindings!, base.options?.sceneBindingAuditVersion === 2 ? 2 : 1);
      } else {
        const sealed = assetDiscoveryReceiptInput(execution.request, original);
        if (!sealed || sealed.inputSignature !== pending.input.inputSignature) return;
        const version = base.options?.assetDiscoveryPolicyVersion ?? 1;
        if (![1, 2, 3, 4].includes(Number(version))) return;
        expected = assetDiscoveryRequest(sealed, Number(version) as 1 | 2 | 3 | 4);
      }
    } else if (state.activeAction === "asset-brief" && !state.assetDiscovery && state.activeTargetId
      && execution.job.targetType === "asset-item" && execution.job.targetId === state.activeTargetId) {
      const item = getAssetItem(state.activeTargetId), failure = state.assetPreparationFailures?.[state.activeTargetId];
      if (!item || item.status === "archived" || item.dramaId !== getEpisode(row.episode_id)?.dramaId
        || failure?.jobId !== execution.job.id || failure.action !== "asset-brief"
        || failure.recoveryKey !== key || failure.code !== issue.code || failure.retryable === false
        || failure.inputVersion !== assetPreparationInputVersion(item)
        || assetBriefFeedbackIssue(item.id, base.options?.assetBriefFeedbackSignature, base.prompt)) return;
      const dependencies = assetPreparationOrder(uniqueReferencedItems(row.episode_id, new Set([shot.id])));
      if (dependencies.errors.length || !dependencies.items.some(target => target.id === item.id)) return;
      const prepared = prepareAssetBriefRequest(item.id);
      if (!prepared.ok) return;
      // A repair-feedback suffix without an independently current receipt is not replay authority.
      expected = { prompt: prepared.request.prompt, options: { taskRole: "asset-brief", codexSystemPrompt: ASSET_BRIEF_SYSTEM_PROMPT,
        codexOutputSchema: ASSET_BRIEF_OUTPUT_SCHEMA, assetBriefTask: true, assetBriefAttempt: 0,
        assetBriefFeedbackSignature: prepared.request.feedbackSignature, assetBriefDeferredApproval: true } };
      // The issue keeps its first immutable job as inputVersion across technical
      // retries. Prove every link rather than resetting that original version.
      let link: ReturnType<typeof getJobExecution> = execution;
      const seen = new Set<string>();
      while (link) {
        const saved = get<{ output_json: string | null; remote_task_id: string | null; profile_snapshot_json: string }>(
          "SELECT output_json,remote_task_id,profile_snapshot_json FROM jobs WHERE id=?", link.job.id);
        if (seen.has(link.job.id) || seen.size >= Math.min(32, issue.attempts.technical)
          || link.job.status !== "failed" || link.job.capability !== "text" || link.job.targetType !== "asset-item"
          || link.job.targetId !== item.id || link.job.profileId !== execution.job.profileId || !sameOwner(link.request)
          || !link.job.error || !allowedFailure(link) || link.job.error.retryable === false || !saved || saved.remote_task_id
          || saved.output_json !== null && !["", "null"].includes(saved.output_json.trim())
          || !isDeepStrictEqual(fromJson(saved.profile_snapshot_json, null), fromJson(toJson(profile), null))
          || !matches(link.request, expected)) return;
        seen.add(link.job.id);
        lineageSeals.push(createHash("sha256").update(toJson({ jobId: link.job.id,
          request: link.request, profile: saved.profile_snapshot_json })).digest("hex"));
        if (link.job.id === issue.inputVersion) break;
        const previous = link.request.options?.retryOfJobId;
        if (typeof previous !== "string" || !previous) return;
        link = getJobExecution(previous);
      }
      if (!link || link.job.id !== issue.inputVersion) return;
      sourceVersion = failure.inputVersion;
    } else return;
    if (!expected || !matches(base, expected)) return;
    return { key, issue, timeoutQuiescence: execution.job.error.code === "CODEX_TIMEOUT"
      ? serverTimeoutProof ?? state.ownedTechnicalTextResumes?.[execution.job.id]?.timeoutQuiescence : undefined,
      sourceSeal: createHash("sha256").update(toJson({ runId: row.run_id, jobId: execution.job.id,
        attempt: execution.job.attempt, error: execution.job.error, sourceVersion, request: execution.request, lineageSeals, profile })).digest("hex") };
  } catch { return; }
}

function resumeFailedOwnedTechnicalText(row: PipelineRow, state: PipelineState, config: EpisodePipelineConfig,
  serverTimeoutProof?: CodexTextQuiescenceProof): PipelineState {
  const proof = failedOwnedTechnicalTextProof(row, state, config, serverTimeoutProof);
  if (!proof || proof.issue.status !== "needs_decision" || !row.active_job_id || state.ownedTechnicalTextResumes?.[row.active_job_id]) return state;
  return { ...state, recoveryIssues: { ...state.recoveryIssues, [proof.key]: { ...proof.issue, status: "retry_at",
    nextCheckAt: nowIso(), retryJobId: undefined } }, ownedTechnicalTextResumes: { ...state.ownedTechnicalTextResumes,
      [row.active_job_id]: { version: 1, runId: row.run_id, issueKey: proof.key, inputVersion: proof.issue.inputVersion,
        sourceSeal: proof.sourceSeal, technicalAttempts: proof.issue.attempts.technical, resumedAt: nowIso(),
        previousRetryJobId: proof.issue.retryJobId,
        ...(proof.timeoutQuiescence ? { timeoutQuiescence: proof.timeoutQuiescence } : {}) } } };
}

/** A settled, empty technical failure must not pin an obsolete inventory forever.
 * This retires only its checkpoint pointer, not its failure/history or budgets.
 * Unchanged input keeps the finite technical stop; actual negative reports,
 * deliberate holds, cancellations and uncertain native executions stay stopped. */
async function reconnectChangedTechnicalDiscoveries(yieldIfBusy: () => Promise<void> | undefined): Promise<void> {
  for (const snapshot of all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status IN ('running','attention')")) {
    if (pipelineConfig(snapshot).runScope !== "production") continue;
    for (const saved of shotRows(snapshot)) {
      await yieldIfBusy();
      const parent = rowForEpisode(snapshot.episode_id);
      const row = get<PipelineRow>("SELECT * FROM episode_shot_pipelines WHERE id=?", saved.id);
      if (!parent || parent.run_id !== snapshot.run_id || !["running", "attention"].includes(parent.status)
        || !row || row.run_id !== parent.run_id || row.episode_id !== parent.episode_id
        || !["running", "attention"].includes(row.status) || row.stage !== "prepare-assets"
        || pipelineLaneById.has(parent.id) || pipelineLaneById.has(row.id)
        || !shotResumeScopeAllows(pipelineState(parent), parent.run_id, row.id)) continue;
      const state = pipelineState(row), pending = state.assetDiscovery;
      const issue = state.activeRecoveryKey ? state.recoveryIssues?.[state.activeRecoveryKey] : undefined;
      if (!pending || !["inventory", "mounted"].includes(pending.input.purpose ?? "")
        || pending.reconciliation || pending.appearance || pending.input.formal || state.episodeCancellation
        || issue?.status !== "needs_decision" || issue.code !== "CODEX_RUN_FAILED"
        || !row.active_job_id || state.assetDiscoveryTechnicalHandoffs?.[row.active_job_id]) continue;
      const current = assetDiscoveryInput(row.scope_shot_id!, pending.input.trigger, pending.input.purpose,
        undefined, false, pending.input.mountedTargetIds);
      if (current.inputSignature === pending.input.inputSignature
        || !failedOwnedTechnicalTextProof(row, state, pipelineConfig(parent), undefined, false, true)) continue;
      const jobId = row.active_job_id;
      const retiredKeys = new Set([state.activeRecoveryKey, `${row.stage}:${row.scope_shot_id}:blocked`]);
      const next = { ...state, activeRecoveryKey: undefined, activeAction: undefined, activeTargetId: undefined,
        assetDiscovery: undefined, blockedInputSignature: undefined, blockedJobReceipt: undefined,
        recoveryIssues: Object.fromEntries(Object.entries(state.recoveryIssues ?? {}).map(([key, old]) => [key,
          retiredKeys.has(key) && old.runId === row.run_id && old.code === issue.code && old.category === "technical"
            ? { ...old, status: "resolved" as const, resolvedAt: nowIso(), nextCheckAt: undefined,
              resolutionEvidence: "superseded-analysis-input" as const } : old])),
        assetDiscoveryTechnicalHandoffs: { ...state.assetDiscoveryTechnicalHandoffs, [jobId]: {
          inputSignature: current.inputSignature, previousInputSignature: pending.input.inputSignature, reconnectedAt: nowIso() } } };
      // No await between proof and guarded writes. The stage starts fresh TEXT
      // validation on its next ordinary tick; this path cannot create media.
      updatePipeline(row, { status: "running", activeJobId: null, state: next, error: null, finishedAt: null,
        message: "旧文字核验未返回结果且依据已更新，自动按当前输入重新核验；原失败、成果和生图次数保留" }, parent.status);
      if (parent.status === "attention") updatePipeline(parent, { status: "running", error: null, finishedAt: null,
        message: "已接回输入更新后的文字核验，其他质量卡点和人工确认保持" });
      recordAutomationEvent({ episodeId: row.episode_id, runId: row.run_id, targetId: row.scope_shot_id, kind: "recovery",
        detail: { action: "changed-technical-discovery-handoff", checkpointId: row.id, originalJobId: jobId,
          previousInputSignature: pending.input.inputSignature, inputSignature: current.inputSignature,
          result: "revalidating-current-input", budget: "unchanged" } });
    }
  }
}

/** A proved configuration failure has no text result to collect. An explicit
 * resume may replay that exact owned analysis, preserving all content budgets. */
function restoreAssetDiscoveryConfigurationForResume(row: PipelineRow, state: PipelineState,
  config: EpisodePipelineConfig): PipelineState {
  if (row.status !== "attention" || !state.assetDiscovery || state.keyframeRemediationJob
    || state.activeAction !== "asset-discovery" || !row.active_job_id) return state;
  const execution = getJobExecution(row.active_job_id);
  const pending = state.assetDiscovery, shot = getShot(pending.input.shotId);
  const owner = execution?.request.options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
  const receipt = get<{ output_json: string | null }>("SELECT output_json FROM jobs WHERE id=?", row.active_job_id);
  if (!execution || execution.job.status !== "failed" || execution.job.capability !== "text"
    || execution.job.targetType !== "shot" || execution.job.targetId !== pending.input.shotId
    || !shot || shot.episodeId !== row.episode_id || (row.scope_shot_id && row.scope_shot_id !== shot.id)
    || ![config.textProfileId, reviewProfileFor(config, true)].includes(execution.job.profileId)
    || !execution.job.error || !codexConfigurationError(execution.job.error.message)
    || !receipt || (receipt.output_json !== null && !["", "null"].includes(receipt.output_json.trim()))
    || owner?.pipelineId !== (row.parent_pipeline_id ?? row.id) || owner.runId !== row.run_id
    || owner.shotNodeId !== (row.scope_shot_id ? row.id : undefined)) return state;
  const current = assetDiscoveryInput(shot.id, pending.input.trigger, pending.input.purpose,
    pending.input.formal?.candidate.id, pending.input.formal?.visualAvailable, pending.input.mountedTargetIds);
  if (current.inputSignature !== pending.input.inputSignature
    || (pending.reconciliation && !mountedReconciliationCurrent(pending.reconciliation.context))
    || (pending.appearance && !propAppearanceCurrent(pending.appearance.context))) return state;
  const key = `configuration-text:${execution.job.id}`;
  const issue = planRecoveryIssue({ key, runId: row.run_id, inputVersion: current.inputSignature,
    code: "TEXT_CONFIGURATION_RESUME", retryable: true, message: execution.job.error.message }, state.recoveryIssues?.[key]);
  return { ...state, activeRecoveryKey: key, recoveryIssues: { ...state.recoveryIssues,
    [key]: { ...issue, nextCheckAt: nowIso() } } };
}

/** Only called by accepted explicit resume operations, never polling/recovery.
 * A cancelled, never-dispatched prompt has no result to collect. Detach that
 * exact owned TEXT receipt so the normal stage writes current input once;
 * keep all media tasks, original jobs, content budgets and review gates. */
function resumeCancelledPrompt(row: PipelineRow, state: PipelineState, jobId: string | null): { state: PipelineState; jobId: string | null } {
  const unchanged = { state, jobId };
  const target = row.stage === "write-keyframe-prompts" ? "keyframe"
    : row.stage === "write-video-prompts" ? "video" : undefined;
  if (!target || !jobId || state.activeAction !== `${target}-prompt` || !state.activeTargetId) return unchanged;
  const shot = getShot(state.activeTargetId), execution = getJobExecution(jobId);
  const receipt = get<{ attempt: number; started_at: string | null; remote_task_id: string | null; output_json: string | null;
    finished_at: string | null }>("SELECT attempt,started_at,remote_task_id,output_json,finished_at FROM jobs WHERE id=?", jobId);
  const options = execution?.request.options;
  const owner = options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
  if (!shot || shot.episodeId !== row.episode_id || (row.scope_shot_id && row.scope_shot_id !== shot.id)
    || execution?.job.status !== "cancelled" || execution.job.capability !== "text"
    || execution.job.targetType !== "shot" || execution.job.targetId !== shot.id
    || options?.promptTarget !== target || options.taskRole !== `${target}-prompt-writing`
    || owner?.pipelineId !== (row.parent_pipeline_id ?? row.id) || owner.runId !== row.run_id
    || owner.shotNodeId !== (row.scope_shot_id ? row.id : undefined)
    || !receipt || receipt.attempt !== 0 || receipt.started_at || receipt.remote_task_id || receipt.output_json || !receipt.finished_at)
    return unchanged;
  const next = clearActiveState(row, state);
  delete next.blockedInputSignature;
  const workflows = { ...next.videoPromptWorkflows };
  if (target === "video") delete workflows[shot.id];
  return { jobId: null, state: { ...next, videoPromptWorkflows: workflows,
    cancelledPromptResumes: { ...next.cancelledPromptResumes, [shot.id]: { jobId, target, resumedAt: nowIso() } },
    recoveryIssues: Object.fromEntries(Object.entries(next.recoveryIssues ?? {}).map(([key, issue]) => [key,
      issue.code === "CODEX_JOB_CANCELLED" && key === `${row.stage}:${shot.id}:blocked`
        ? { ...issue, status: "resolved" as const, resolvedAt: nowIso(), nextCheckAt: undefined } : issue])),
  } };
}

/** Prove the current successful proposal and every bounded technical ancestor.
 * The issue keeps its original job version after later retries succeed. */
function originalAssetBriefAuditProof(row: PipelineRow, state: PipelineState) {
  const key = state.activeRecoveryKey, issue = key ? state.recoveryIssues?.[key] : undefined;
  const item = state.activeTargetId ? getAssetItem(state.activeTargetId) : undefined;
  const failure = item ? state.assetPreparationFailures?.[item.id] : undefined;
  const parent = row.parent_pipeline_id ? get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", row.parent_pipeline_id) : row;
  if (!parent || parent.episode_id !== row.episode_id || parent.run_id !== row.run_id
    || row.stage !== "prepare-assets" || !row.active_job_id || state.activeAction !== "asset-brief"
    || state.manualShotHold || state.assetDiscovery || state.independentAssetPreparation || state.keyframeRemediationJob
    || !key || !issue || issue.runId !== row.run_id || issue.category !== "technical" || issue.action !== "poll-original"
    || !["needs_decision", "retry_at"].includes(issue.status) || issue.retryable === false || !isTransientTechnicalFailure(issue.code)
    || !Number.isSafeInteger(issue.attempts.technical) || issue.attempts.technical < 3
    || !item || item.status === "archived" || item.dramaId !== getEpisode(row.episode_id)?.dramaId
    || !failure || failure.jobId !== row.active_job_id || failure.action !== "asset-brief" || failure.recoveryKey !== key
    || failure.retryable === false || fromJson<{ retryable?: boolean }>(row.error_json, {}).retryable === false
    || failure.code !== issue.code || failure.inputVersion !== assetPreparationInputVersion(item)) return;
  if (row.scope_shot_id && getShot(row.scope_shot_id)?.episodeId !== row.episode_id) return;
  const roots = uniqueReferencedItems(row.episode_id, row.scope_shot_id ? new Set([row.scope_shot_id]) : undefined);
  const dependencies = assetPreparationOrder(roots), execution = getJobExecution(row.active_job_id);
  const receipt = checkpointJobReceipt(row.active_job_id), profile = execution ? getProfile(execution.job.profileId) : undefined;
  if (dependencies.errors.length || !dependencies.items.some(target => target.id === item.id)
    || !execution || execution.job.status !== "succeeded" || execution.job.output?.kind !== "text"
    || !parseAssetBriefOutput(execution.job.output.text ?? "", execution.job.profileLabel).ok
    || !profile?.enabled || execution.job.profileId !== pipelineConfig(parent).textProfileId
    || !receipt || !state.blockedJobReceipt || state.blockedJobReceipt.jobId !== receipt.jobId
    || state.blockedJobReceipt.signature !== receipt.signature
    || get(`SELECT id FROM jobs WHERE target_type='asset-item' AND target_id=? AND capability='text'
      AND json_extract(input_json,'$.options.assetBriefTask')=1 AND rowid>(SELECT rowid FROM jobs WHERE id=?) LIMIT 1`, item.id, row.active_job_id)
    || get("SELECT id FROM jobs WHERE target_type='asset-item' AND target_id=? AND status IN ('queued','running') LIMIT 1", item.id)
    || get("SELECT id FROM durable_text_invocations WHERE status IN ('queued','running') AND json_extract(scope_json,'$.targetId')=? LIMIT 1", item.id)) return;
  const prepared = prepareAssetBriefRequest(item.id);
  if (!prepared.ok) return;
  const feedback = state.assetBriefFeedback?.[item.id]?.trim();
  const expected: WorkerRequest = { prompt: prepared.request.prompt + (feedback
    ? `\n\n# 本轮设计稿修复（不是新增画面要求）\n${feedback}\n按资产类型契约修正原稿并删除冲突描述；不要把审核投诉原样附在正向或负向提示词后。` : ""),
    options: { taskRole: "asset-brief", codexSystemPrompt: ASSET_BRIEF_SYSTEM_PROMPT, codexOutputSchema: ASSET_BRIEF_OUTPUT_SCHEMA,
      assetBriefTask: true, assetBriefAttempt: 0, assetBriefFeedbackSignature: prepared.request.feedbackSignature, assetBriefDeferredApproval: true } };
  const normalized = (request: WorkerRequest) => {
    const options = { ...request.options };
    for (const transport of ["pipelineOwner", "idempotencyKey", "activeTaskKey", "retryOfJobId"]) delete options[transport];
    return { ...request, referenceImages: request.referenceImages ?? [], options };
  };
  let link: ReturnType<typeof getJobExecution> = execution;
  const seen = new Set<string>(), seals: string[] = [];
  while (link) {
    const saved = get<{ output_json: string | null; remote_task_id: string | null; profile_snapshot_json: string }>(
      "SELECT output_json,remote_task_id,profile_snapshot_json FROM jobs WHERE id=?", link.job.id);
    const owner = link.request.options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
    if (seen.has(link.job.id) || seen.size >= Math.min(32, issue.attempts.technical)
      || link.job.capability !== "text" || link.job.targetType !== "asset-item" || link.job.targetId !== item.id
      || link.job.profileId !== execution.job.profileId || !saved || saved.remote_task_id
      || owner?.pipelineId !== parent.id || owner.runId !== row.run_id || owner.shotNodeId !== (row.scope_shot_id ? row.id : undefined)
      || !isDeepStrictEqual(fromJson(saved.profile_snapshot_json, null), fromJson(toJson(profile), null))
      || !isDeepStrictEqual(normalized(link.request), normalized(expected))
      || assetBriefFeedbackIssue(item.id, link.request.options?.assetBriefFeedbackSignature, link.request.prompt)
      || link.job.id !== execution.job.id && (link.job.status !== "failed" || link.job.error?.code !== "CODEX_RUN_FAILED"
        || link.job.error.retryable === false || saved.output_json !== null && !["", "null"].includes(saved.output_json.trim()))) return;
    seen.add(link.job.id);
    seals.push(createHash("sha256").update(toJson({ jobId: link.job.id, request: link.request,
      profile: saved.profile_snapshot_json, output: saved.output_json, status: link.job.status,
      error: link.job.error, finishedAt: link.job.finishedAt })).digest("hex"));
    if (link.job.id === issue.inputVersion) return { key, issue, sourceSeal: createHash("sha256")
      .update(toJson({ runId: row.run_id, inputVersion: failure.inputVersion, seals })).digest("hex") };
    const previous = link.request.options?.retryOfJobId;
    if (typeof previous !== "string" || !previous) return;
    link = getJobExecution(previous);
  }
}

/** An explicit handoff re-audits only the unchanged successful proposal.
 * Another technical failure retains its counters and exhausted stop. */
function resumeOriginalAssetBriefAudit(row: PipelineRow, state: PipelineState): PipelineState {
  const key = state.activeRecoveryKey, issue = key ? state.recoveryIssues?.[key] : undefined;
  const failure = state.activeTargetId ? state.assetPreparationFailures?.[state.activeTargetId] : undefined;
  // Older explicit-terminal handling updated the row error but left a technical
  // retry issue active. Preserve that refusal before resume adjusts its due date.
  if (row.stage === "prepare-assets" && state.activeAction === "asset-brief" && key && issue?.runId === row.run_id
    && issue.status !== "resolved" && (failure?.retryable === false || fromJson<{ retryable?: boolean }>(row.error_json, {}).retryable === false))
    return { ...state, recoveryIssues: { ...state.recoveryIssues,
      [key]: { ...issue, retryable: false, category: "decision", action: "request-decision", status: "needs_decision", nextCheckAt: undefined } } };
  const restoredByOldResume = row.status === "running" && (state.episodeCancellationResume?.runId === row.run_id
    || state.shotCheckpointResume?.runId === row.run_id && state.shotCheckpointResume.checkpointId === row.id);
  if (!["attention", "cancelled"].includes(row.status) && !restoredByOldResume || issue?.status !== "needs_decision") return state;
  const proof = originalAssetBriefAuditProof(row, state);
  if (!proof || !row.active_job_id) return state;
  return { ...state, recoveryIssues: { ...state.recoveryIssues,
    [proof.key]: { ...proof.issue, status: "retry_at", nextCheckAt: nowIso() } },
    originalAssetBriefAuditResumes: { ...state.originalAssetBriefAuditResumes,
      [row.active_job_id]: { sourceSeal: proof.sourceSeal, resumedAt: nowIso() } } };
}

function canResumeOriginalAssetBriefAudit(row: PipelineRow, state: PipelineState): boolean {
  const next = resumeOriginalAssetBriefAudit(row, state);
  return next !== state && Boolean(next.activeRecoveryKey && next.recoveryIssues?.[next.activeRecoveryKey]?.status === "retry_at");
}

/** Explicitly resume one current attention checkpoint. No episode rescan,
 * configuration replacement, budget reset, selection or task creation. */
export function resumeEpisodeShotPipeline(episodeId: string, shotId: string, options: ShotCheckpointResumeOptions,
  automaticHandoff = false, serverTimeoutProof?: CodexTextQuiescenceProof) {
  if (!options || [options.runId, options.checkpointId, options.checkpointUpdatedAt].some(value =>
    typeof value !== "string" || !value.trim() || value.length > 100))
    throw new PipelineApiError("SHOT_CHECKPOINT_RESUME_INVALID", "请重新加载逐镜进度后，仅继续当前镜头");
  const parent = rowForEpisode(episodeId);
  if (!parent) throw new PipelineApiError("PIPELINE_NOT_FOUND", "这集还没有流水线记录");
  if (parent.run_id !== options.runId)
    throw new PipelineApiError("SHOT_CHECKPOINT_CHANGED", "流水线轮次已改变，旧页面不能继续新任务");
  if (!["attention", "running"].includes(parent.status) || pipelineState(parent).shotSchedulerVersion !== 1
    || !SHOT_WORK_STAGES.has(parent.stage) || parent.stage === "keyframe-review" || pipelineConfig(parent).runScope === "assembly")
    throw new PipelineApiError("SHOT_CHECKPOINT_RESUME_UNAVAILABLE", "当前不是可恢复的逐镜生产检查点；整集暂停、取消或关键帧人工确认不会被自动解除");
  const shot = getShot(shotId);
  const child = shotRows(parent).find(item => item.scope_shot_id === shotId && item.id === options.checkpointId);
  if (!shot || shot.episodeId !== episodeId || !child)
    throw new PipelineApiError("SHOT_CHECKPOINT_NOT_FOUND", "该镜头不属于当前剧集的这一轮检查点");
  if (serverTimeoutProof) {
    const execution = child.active_job_id ? getJobExecution(child.active_job_id) : undefined;
    const binding = execution ? timeoutTextBinding(execution) : undefined;
    if (automaticHandoff || !binding || !verifyCodexTextQuiescenceProof(serverTimeoutProof, binding, { maxAgeMs: 30_000 }))
      throw new PipelineApiError("CODEX_TEXT_RESUME_EXIT_UNPROVEN", "原文字执行的结束状态尚未核实，请重新加载后继续；未重新提交", false);
  }
  const state = pipelineState(child), previous = state.shotCheckpointResume;
  const stalledOriginalAudit = child.status === "running" && canResumeOriginalAssetBriefAudit(child, state);
  const failedTextResume = automaticHandoff ? state : resumeFailedOwnedTechnicalText(child, state, pipelineConfig(parent), serverTimeoutProof);
  const stalledOriginalText = child.status === "running" && failedTextResume !== state;
  if (child.status === "running" && previous?.runId === options.runId && previous.checkpointId === options.checkpointId
    && previous.checkpointUpdatedAt === options.checkpointUpdatedAt && !stalledOriginalAudit && !stalledOriginalText) return getEpisodePipeline(episodeId);
  if (child.updated_at !== options.checkpointUpdatedAt)
    throw new PipelineApiError("SHOT_CHECKPOINT_CHANGED", "本镜检查点已更新，请重新加载后再确认继续");
  const stoppedTextIssue = state.activeRecoveryKey ? state.recoveryIssues?.[state.activeRecoveryKey] : undefined;
  const stoppedText = child.stage === "prepare-assets" && stoppedTextIssue?.category === "technical"
    && stoppedTextIssue.status === "needs_decision" && child.active_job_id ? getJobExecution(child.active_job_id) : undefined;
  if (!automaticHandoff && stoppedText?.job.status === "failed" && stoppedText.job.capability === "text"
    && failedTextResume === state && restoreAssetDiscoveryConfigurationForResume(child, state, pipelineConfig(parent)) === state) {
    if (stoppedText.job.error?.code === "CODEX_TIMEOUT" && !serverTimeoutProof
      && failedOwnedTechnicalTextProof(child, state, pipelineConfig(parent), undefined, true))
      throw new PipelineApiError("CODEX_TEXT_RESUME_EXIT_UNPROVEN", "原文字执行的结束状态尚未核实，请重新加载后继续；未重新提交", false);
    throw new PipelineApiError("CODEX_TEXT_RESUME_SOURCE_CHANGED", "原文字技术检查点的当前来源、运行或请求无法精确核对；保留原任务和人工状态，未重新提交", false);
  }
  if (!automaticHandoff && stoppedText?.job.status === "succeeded" && stoppedText.job.capability === "text"
    && state.activeAction === "asset-brief" && !canResumeOriginalAssetBriefAudit(child, state))
    throw new PipelineApiError("ASSET_BRIEF_AUDIT_RESUME_UNAVAILABLE", "原资产设定审核的当前来源、结果或重试链无法精确核对；保留原稿和检查点，未恢复或重新提交", false);
  if (child.status !== "attention" && !stalledOriginalAudit && !stalledOriginalText || !SHOT_WORK_STAGES.has(child.stage) || child.stage === "keyframe-review")
    throw new PipelineApiError("SHOT_CHECKPOINT_RESUME_UNAVAILABLE", "仅可恢复待处理镜头；人工暂停、关键帧验收、取消及完成状态保持不变");
  if (pipelineLaneById.has(parent.id) || pipelineLaneById.has(child.id))
    throw new PipelineApiError("PIPELINE_CHECKPOINT_BUSY", "本镜检查点正在更新，请稍后再继续；其他镜头不受影响");
  // Do not aggregate here: the child must get a normal tick before old errors
  // can make the parent attention again. Other running lanes are not interrupted.
  db.exec("SAVEPOINT single_shot_resume");
  try {
    const parentState = pipelineState(parent);
    const fullAutomationHandoff = pipelineConfig(parent).executionMode === "end-to-end"
      && pipelineConfig(parent).runScope === "production";
    const allowed = new Set(parentState.shotResumeFence?.runId === parent.run_id
      ? parentState.shotResumeFence.allowedCheckpointIds
      : shotRows(parent).filter(sibling => sibling.status === "running").map(sibling => sibling.id));
    allowed.add(child.id);
    updatePipeline(parent, { ...(parent.status === "attention" ? { status: "running" as const, error: null, finishedAt: null,
      message: fullAutomationHandoff ? `${shot.code} 原检查点交回自动化；其他真实依赖满足的镜头继续`
        : `仅继续 ${shot.code} 原检查点；其他待处理/暂停镜头及现有通道保持不变` } : {}),
      state: fullAutomationHandoff ? { ...parentState, shotResumeFence: undefined,
        ...(parentState.shotResumeFence ? { retiredShotResumeFence: { fence: parentState.shotResumeFence,
          retiredAt: nowIso(), reason: "full-automation-human-handoff" } } : {}) }
        : { ...parentState, shotResumeFence: { runId: parent.run_id, allowedCheckpointIds: [...allowed].sort() } } });
    const resumedState = automaticHandoff ? state : keyframeRoundForHumanResume(child, state, shot.id);
    const freshRound = resumedState !== state;
    const discoveryResume = restoreAssetDiscoveryConfigurationForResume(child, resumedState, pipelineConfig(parent));
    const technicalResume = automaticHandoff ? discoveryResume : resumeFailedOwnedTechnicalText(child, discoveryResume, pipelineConfig(parent), serverTimeoutProof);
    if (stalledOriginalText && technicalResume === discoveryResume)
      throw new PipelineApiError("CODEX_TEXT_RESUME_SOURCE_CHANGED", "原文字检查点在恢复期间已变化；未恢复或重新提交", false);
    const promptResume = resumeCancelledPrompt(child,
      automaticHandoff ? technicalResume : resumeOriginalAssetBriefAudit(child, technicalResume), child.active_job_id);
    // A failed/cancelled video job is a dead pointer, not an in-flight task.
    // Keeping it here made the single-shot resume immediately fail again
    // through the non-retryable poll result. Release only video pointers and
    // let the normal generation path submit a fresh job at this checkpoint.
    let resumedJobId = promptResume.jobId;
    let releasedFailedVideo = false;
    if (resumedJobId) {
      const pointer = get<{ status: string; capability: string }>("SELECT status,capability FROM jobs WHERE id=?", resumedJobId);
      if (pointer?.capability === "video" && (pointer.status === "failed" || pointer.status === "cancelled")) {
        resumedJobId = null;
        releasedFailedVideo = true;
      }
    }
    let continuingState = { ...promptResume.state, shotCheckpointResume: { ...options, resumedAt: nowIso(),
      previousError: fromJson<{ code: string; message: string } | null>(child.error_json, null) } };
    if (releasedFailedVideo) {
      // The old attention left a needs_decision recovery issue. repairZombieShotPipelines
      // would convert a running child with no active job straight back to attention
      // before the scheduler can submit the new attempt, so settle only this shot's
      // issue as part of the explicit resume.
      const prefix = `${child.stage}:${shot.id}:`;
      const resolvedAt = nowIso();
      const recoveryIssues = Object.fromEntries(Object.entries(continuingState.recoveryIssues ?? {}).map(([key, issue]) =>
        key.startsWith(prefix) && issue.runId === parent.run_id && issue.status === "needs_decision"
          ? [key, { ...issue, status: "resolved" as const, resolvedAt, nextCheckAt: undefined }] : [key, issue]));
      continuingState = { ...continuingState, recoveryIssues };
      if (continuingState.activeRecoveryKey && recoveryIssues[continuingState.activeRecoveryKey]?.status === "resolved")
        delete continuingState.activeRecoveryKey;
    }
    updatePipeline(child, { status: "running", finishedAt: null, error: null, activeJobId: resumedJobId,
      state: continuingState,
      message: freshRound ? `本镜新一轮最多 ${imageAttemptLimitForShot(shot.id)} 次生图并逐次质检；未通过则按证据修正方案，达到上限仍未通过提醒人工介入。历史任务与次数保留。` : "仅继续本镜原检查点：保留原任务、内容次数及成果，仍须通过原质量和剧情检查" });
    const written = get<PipelineRow>("SELECT * FROM episode_shot_pipelines WHERE id=?", child.id);
    if (written?.run_id !== parent.run_id || written.status !== "running")
      throw new PipelineApiError("SHOT_CHECKPOINT_CHANGED", "检查点在操作期间变化，未恢复其他任务");
    if (automaticHandoff) recordAutomationEvent({ episodeId, runId: parent.run_id, targetId: shotId, kind: "recovery",
      detail: { action: "human-decision-handoff", checkpointId: child.id,
        previousError: fromJson(child.error_json, null), result: "resumed", budget: "unchanged" } });
    db.exec("RELEASE single_shot_resume");
  } catch (error) { db.exec("ROLLBACK TO single_shot_resume; RELEASE single_shot_resume"); throw error; }
  return getEpisodePipeline(episodeId);
}

/** Only the explicit HTTP handoff checks OS quiescence for a legacy timeout.
 * The client supplies no exit flag. No database write happens while awaiting
 * the read-only inventory, and the complete checkpoint/source is rechecked. */
export async function resumeEpisodeShotPipelineWithQuiescence(episodeId: string, shotId: string, options: ShotCheckpointResumeOptions) {
  const parent = rowForEpisode(episodeId);
  const child = parent && options && parent.run_id === options.runId
    ? shotRows(parent).find(row => row.id === options.checkpointId && row.scope_shot_id === shotId
      && row.updated_at === options.checkpointUpdatedAt) : undefined;
  const state = child ? pipelineState(child) : undefined;
  const execution = child?.active_job_id ? getJobExecution(child.active_job_id) : undefined;
  const binding = execution ? timeoutTextBinding(execution) : undefined;
  if (!parent || !child || !state || !binding || state.ownedTechnicalTextResumes?.[binding.jobId]
    || state.recoveryIssues?.[state.activeRecoveryKey ?? ""]?.status !== "needs_decision")
    return resumeEpisodeShotPipeline(episodeId, shotId, options);
  const before = failedOwnedTechnicalTextProof(child, state, pipelineConfig(parent), undefined, true);
  if (!before) return resumeEpisodeShotPipeline(episodeId, shotId, options);
  const result = await probeCodexTextQuiescence(binding);
  if (!result.ok) throw new PipelineApiError("CODEX_TEXT_RESUME_EXIT_UNPROVEN",
    result.code === "NATIVE_EXECUTION_PRESENT" ? "仍有原生文字执行在运行；结束后可继续本镜，未重复提交"
      : "暂时无法核实原文字执行是否结束，请重新加载后继续；未重复提交", true);
  const currentParent = rowForEpisode(episodeId);
  const current = currentParent ? shotRows(currentParent).find(row => row.id === child.id) : undefined;
  const after = currentParent && current && current.active_job_id === binding.jobId
    && current.updated_at === options.checkpointUpdatedAt
    ? failedOwnedTechnicalTextProof(current, pipelineState(current), pipelineConfig(currentParent), undefined, true) : undefined;
  if (!after || before.sourceSeal !== after.sourceSeal)
    throw new PipelineApiError("CODEX_TEXT_RESUME_SOURCE_CHANGED", "本镜输入或执行记录在核验期间已变化，请重新加载后继续；未重新提交", false);
  return resumeEpisodeShotPipeline(episodeId, shotId, options, false, result.proof);
}

export function resumeEpisodePipeline(
  episodeId: string,
  options: EpisodePipelineResumeOptions = {},
): ReturnType<typeof getEpisodePipeline> {
  db.exec("SAVEPOINT episode_resume");
  try {
    const result = resumeEpisodePipelineWork(episodeId, options);
    db.exec("RELEASE episode_resume");
    return result;
  } catch (error) { db.exec("ROLLBACK TO episode_resume; RELEASE episode_resume"); throw error; }
}

function resumeEpisodePipelineWork(episodeId: string, options: EpisodePipelineResumeOptions): ReturnType<typeof getEpisodePipeline> {
  const row = rowForEpisode(episodeId);
  if (!row) return null;
  if (pipelineLaneById.has(row.id) || shotRows(row).some((child) => pipelineLaneById.has(child.id))) throw new PipelineApiError("PIPELINE_CHECKPOINT_BUSY",
    "当前检查点正在完成后台更新，请稍后再点继续；不会提交重复任务。");
  const storedConfig = pipelineConfig(row);
  const nextConfig = resumeConfig(episodeId, storedConfig, options);
  const requestedMode = nextConfig.executionMode;
  const originalState = pipelineState(row);
  const completedRepairs = completedDirectorRepairPlan(row, originalState);
  if (completedRepairs) {
    updatePipeline(row, { status: "running", stage: "director-review", activeJobId: null, error: null, finishedAt: null,
      state: { ...originalState, directorRegeneration: completedRepairs, directorWarnings: originalState.directorWarnings?.map(item =>
        completedRepairs.tasks.some(task => task.shotCode === item.shotCode) && ["failed", "unresolved", "manual"].includes(item.status)
          ? { ...item, status: "regenerating", failureCode: undefined } : item) },
      message: "已接回原导演返工的过期质检检查点；保留原运行和剪辑，先重审原图再继续，不重复提交历史任务" });
    run("UPDATE episode_pipelines SET config_json=? WHERE id=? AND run_id=?", toJson(nextConfig), row.id, row.run_id);
    return getEpisodePipeline(episodeId);
  }
  if (row.status === "completed" && originalState.directorWarnings?.some(item => item.status === "failed" || item.status === "unresolved"))
    throw new PipelineApiError("DIRECTOR_REPAIR_ORIGINAL_UNRESOLVED",
      "原导演返工尚未解决，但当前输入已改变或无法确认是否曾提交；保留原片，请核对原任务或对当前总装重新审片，不盲目重新付费", false);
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
    // An explicit all-video regeneration is a production-scope operation even
    // when it was started from an older assembly-only checkpoint. Let its
    // normal resume path clear a failed video job and preserve the active
    // regeneration marker instead of bouncing the same nonretryable error.
    && !(originalState.videoRegeneration && row.stage === "generate-videos"
      && ["attention", "paused"].includes(row.status))
    && !(["attention", "paused"].includes(row.status) && row.stage === "director-review"
      && (pipelineState(row).directorReview || pipelineState(row).directorRegeneration))) {
    if (row.status === "completed") return getEpisodePipeline(episodeId);
    run("UPDATE episode_pipelines SET config_json=?, updated_at=? WHERE id=? AND run_id=? AND status=?",
      toJson(nextConfig), nowIso(), row.id, row.run_id, row.status);
    updatePipeline(row, { status: "running", error: null, finishedAt: null,
      message: "总装自动化从原检查点续跑，保留原渲染和字幕任务；只有明确重新总装才建立新运行" });
    return getEpisodePipeline(episodeId);
  }
  let activeJobId = row.active_job_id;
  let reconciledMessage = "";
  const activeVideoRegeneration = Boolean(originalState.videoRegeneration) && row.stage === "generate-videos"
    && ["attention", "paused"].includes(row.status);
  if (activeVideoRegeneration && nextConfig.runScope !== "production") {
    nextConfig.runScope = "production";
    reconciledMessage = "整集视频重生成续跑：已恢复为生产范围并接回原检查点。";
  }
  if (requestedMode !== storedConfig.executionMode) {
    reconciledMessage = `自动化方式已切换为${requestedMode === "keyframe-gated" ? "关键帧分段" : "一站到底"}；从检查点继续。`;
  }
  const routesChanged = (["automationMode", "textProfileId", "imageProfileId", "videoProfileId", "jimengModel"] as const)
    .some((key) => storedConfig[key] !== nextConfig[key]);
  // Compare each queued job's real snapshot too: an earlier interrupted resume may already
  // have saved the new pipeline config while leaving an old unclaimed job in the queue.
  const superseded = supersedeQueuedVideoJobs(episodeId, nextConfig.videoProfileId, nextConfig.jimengModel);
  for (const checkpoint of [row, ...shotRows(row)]) {
    const jobIds = [checkpoint.active_job_id, pipelineState(checkpoint).keyframeRemediationJob?.jobId]
      .filter((id): id is string => Boolean(id));
    for (const jobId of jobIds) if (!superseded.includes(jobId) && supersedeQueuedNonVideoJob(jobId, episodeId, nextConfig)) superseded.push(jobId);
  }
  if (activeJobId && superseded.includes(activeJobId)) activeJobId = null;
  if (routesChanged || superseded.length) {
    // Never detach an in-flight provider task when switching modes. Its immutable snapshot
    // remains the authority for collection; only not-yet-dispatched tasks can be replaced.
    reconciledMessage = `续跑通道已同步当前选择：${getProfile(nextConfig.videoProfileId)?.label ?? nextConfig.videoProfileId} / ${nextConfig.jimengModel}；已有成果及已开始的任务保留，后续新任务使用最新配置。`;
  }
  run("UPDATE episode_pipelines SET config_json=?, updated_at=? WHERE id=? AND run_id=? AND status=?",
    toJson(nextConfig), nowIso(), row.id, row.run_id, row.status);
  let state = resumeFailedOwnedTechnicalText(row, restoreAssetDiscoveryConfigurationForResume(row, pipelineState(row), nextConfig), nextConfig);
  if (state.shotSchedulerVersion !== 1) {
    const restored = restoreLegacyReplanForResume(row, state, nextConfig.textProfileId);
    if (restored !== state) {
      updatePipeline(row, { status: "running", stage: "generate-keyframes", state: restored,
        activeJobId: restored.keyframeRemediationJob!.jobId, error: null, finishedAt: null,
        message: "用户续跑：已核对原失败文本，纠正误扣内容次数并接回原重规划；保留候选与真实质量门禁" });
      return getEpisodePipeline(episodeId);
    }
  }
  if (state.keyframeRemediationJob && superseded.includes(state.keyframeRemediationJob.jobId))
    state = { ...state, keyframeRemediationJob: undefined };
  if (row.active_job_id && superseded.includes(row.active_job_id) && state.assetDiscovery)
    state = { ...clearActiveState(row, state), assetDiscovery: undefined };
  if (state.shotSchedulerVersion === 1 && SHOT_WORK_STAGES.has(row.stage)) {
    // Only an accepted whole-episode resume releases the targeted scope. A
    // rejected gate/config request must not silently erase this protection.
    delete state.shotResumeFence;
    if (row.stage === "keyframe-review" && requestedMode === "keyframe-gated")
      state = { ...state, keyframeGateSignature: keyframeGateSignature(episodeId) };
    updatePipeline(row, { status: "running", state, activeJobId: null, error: null, finishedAt: null,
      message: reconciledMessage || "已按最新通道恢复各镜原检查点；已提交任务只回收，未通过镜头不计完成" });
    const resumed = rowForEpisode(episodeId)!;
    for (const child of shotRows(resumed)) {
      const shot = child.scope_shot_id ? getShot(child.scope_shot_id) : undefined;
      if (!shot || shot.episodeId !== episodeId) continue; // deleted/replaced checkpoints remain tombstones
      const initialChildState = pipelineState(child);
      // The pre-receipt bulk-cancel operation left an explicit durable marker,
      // but no episodeCancellation JSON. Only this accepted whole-episode resume
      // may adopt it; unmarked/individual cancellations remain protected.
      const legacyBulkCancel = child.status === "cancelled" && child.run_id === resumed.run_id
        && !initialChildState.episodeCancellation && Boolean(child.finished_at)
        && child.message === "用户明确取消全部生产旧任务；原成果、内容及历史检查点保留，不再自动续跑。";
      const cancellation = initialChildState.episodeCancellation ?? (legacyBulkCancel ? {
        version: 1 as const, runId: resumed.run_id, cancelledAt: child.finished_at!,
        previousStatus: "running" as const, originalActiveJobId: child.active_job_id,
      } : undefined);
      const restoreCancellation = child.status === "cancelled" && cancellation?.version === 1
        && cancellation.runId === resumed.run_id && ["running", "attention"].includes(cancellation.previousStatus);
      if (child.status === "cancelled" && !restoreCancellation) continue;
      let childState = restoreAssetDiscoveryConfigurationForResume(child,
        restoreLegacyReplanForResume(child, initialChildState, nextConfig.textProfileId), nextConfig);
      let jobId = child.active_job_id;
      if (restoreCancellation && !jobId && cancellation?.originalActiveJobId) {
        const originalJob = getJobExecution(cancellation.originalActiveJobId)?.job;
        if (originalJob && ((originalJob.targetType === "shot" && originalJob.targetId === shot.id)
          || (originalJob.targetType === "asset-item" && listShotAssetRefs(shot.id).some(ref => ref.itemId === originalJob.targetId))))
          jobId = originalJob.id; // original receipt, including a cancelled call; never requeue it here
      }
      if (childState !== initialChildState && childState.keyframeRemediationJob) jobId = childState.keyframeRemediationJob.jobId;
      if (jobId && superseded.includes(jobId)) {
        jobId = null;
        childState = { ...clearActiveState(child, childState), assetDiscovery: undefined };
      }
      if (childState.keyframeRemediationJob && superseded.includes(childState.keyframeRemediationJob.jobId))
        childState = { ...childState, keyframeRemediationJob: undefined };
      // Only this already-proved whole-episode cancellation handoff may project
      // the original checkpoint as resumable; unmarked/individual cancellations remain protected.
      childState = resumeFailedOwnedTechnicalText(restoreCancellation ? { ...child, status: "attention", active_job_id: jobId } : child,
        childState, nextConfig);
      if (childState.activeRecoveryKey) {
        const issue = childState.recoveryIssues?.[childState.activeRecoveryKey];
        if (issue) childState = { ...childState, recoveryIssues: { ...childState.recoveryIssues,
          [issue.key]: { ...issue, nextCheckAt: nowIso() } } };
      }
      if (restoreCancellation || child.status === "attention") {
        childState = keyframeRoundForHumanResume(child, childState, shot.id);
        const promptResume = resumeCancelledPrompt(child, childState, jobId);
        childState = promptResume.state;
        jobId = promptResume.jobId;
      }
      childState = resumeOriginalAssetBriefAudit(child, childState);
      run("UPDATE episode_shot_pipelines SET config_json=? WHERE id=? AND run_id=?", toJson(nextConfig), child.id, child.run_id);
      if (restoreCancellation) {
        childState = { ...childState, episodeCancellation: undefined,
          episodeCancellationResume: { runId: resumed.run_id, cancelledAt: cancellation!.cancelledAt, resumedAt: nowIso(),
            ...(legacyBulkCancel ? { source: "legacy-bulk-cancel" as const } : {}) } };
        const frontier = shotFrontier(resumed, shot, childState);
        const originalJob = jobId ? getJobExecution(jobId)?.job : undefined;
        const originalStillExecuting = originalJob && ["queued", "running"].includes(originalJob.status);
        const preVideoCheckpoint = ["prepare-assets", "write-keyframe-prompts", "generate-keyframes", "keyframe-review"].includes(child.stage);
        const selectedImage = selectedAssets(shot.id, "image");
        const staleSelectedImage = preVideoCheckpoint && selectedImage && existsSync(selectedImage.path)
          && getKeyframeImageQc(selectedImage.id)?.status === "stale" && !originalStillExecuting;
        const keyframePhaseComplete = preVideoCheckpoint
          && ["write-video-prompts", "generate-videos"].includes(frontier)
          && Boolean(usableSelectedAsset(shot.id, "image")) && !originalStillExecuting;
        // A usable human-selected image completes the old image checkpoint, not
        // its historical failed repair. Never detach an in-flight original call.
        const stage = ["keyframe-review", "create-assembly"].includes(frontier) || keyframePhaseComplete ? frontier
          : staleSelectedImage ? "generate-keyframes" : child.stage;
        if (keyframePhaseComplete || staleSelectedImage) {
          childState = clearActiveState(child, childState);
          delete childState.blockedInputSignature; delete childState.dependencyWait;
          delete childState.assetDiscovery; delete childState.keyframeRemediationJob;
          if (childState.keyframeHardFailure?.shotId === shot.id) delete childState.keyframeHardFailure;
          childState.keyframeBlocks = Object.fromEntries(Object.entries(childState.keyframeBlocks ?? {}).filter(([id]) => id !== shot.id));
          // Preserve retry/content budgets and old evidence; mark only superseded
          // pre-video recovery issues as resolved by the actual selected result.
          childState.recoveryIssues = Object.fromEntries(Object.entries(childState.recoveryIssues ?? {}).map(([key, issue]) => [key,
            ["prepare-assets:", "write-keyframe-prompts:", "generate-keyframes:"].some(prefix => key.startsWith(prefix))
              ? { ...issue, status: "resolved", resolvedAt: nowIso(), nextCheckAt: undefined } : issue]));
          jobId = null;
          if (!keyframePhaseComplete && staleSelectedImage) childState.resumedSelectedKeyframe = { assetId: selectedImage!.id };
        }
        const status = stage === "create-assembly" ? "completed" : stage === "keyframe-review" ? "paused" : "running";
        updatePipeline(child, { status, stage, state: childState, activeJobId: jobId, error: null,
          finishedAt: status === "completed" ? nowIso() : null,
          message: "用户重启本集：已恢复整集取消的原检查点，保留成果、原回执和质量修复预算" });
      } else if (child.status === "attention") {
        // Mirrors the episode-level resume: a failed/cancelled job is a dead
        // pointer, not an in-flight task. Keeping it here made the next tick
        // turn the child back to attention before a fresh SH001 upload could
        // ever be submitted. Releasing it lets the normal generation path
        // create a new job while preserving the child's state and budgets.
        if (jobId) {
          const active = get<{ status: string }>("SELECT status FROM jobs WHERE id=?", jobId);
          if (!active || active.status === "failed" || active.status === "cancelled") jobId = null;
        }
        updatePipeline(child, { status: "running", state: childState, activeJobId: jobId, error: null,
          finishedAt: null, message: jobId ? "用户续跑：保留本镜内容修复预算与原任务，从检查点复核"
            : "用户续跑：原失败任务已释放，按当前检查点重新排队" });
      }
      else if (jobId !== child.active_job_id || childState !== initialChildState)
        updatePipeline(child, { state: childState, activeJobId: jobId });
    }
    synchronizeShotPipelines(resumed);
    aggregateShotPipelines(resumed.id);
    return getEpisodePipeline(episodeId);
  }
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
    if (state.directorRegeneration.index >= state.directorRegeneration.tasks.length) {
      const tasks = state.directorRegeneration.tasks.filter(task => state.directorWarnings?.some(item =>
        item.shotCode === task.shotCode && item.status === "failed"));
      if (tasks.length) state = { ...state, directorRegeneration: { ...state.directorRegeneration, tasks, index: 0 },
        directorWarnings: state.directorWarnings?.map(item => tasks.some(task => task.shotCode === item.shotCode) && item.status === "failed"
          ? { ...item, status: "regenerating", failureCode: undefined } : item) };
    }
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
  if (["attention", "paused"].includes(row.status) && row.stage === "director-review") {
    // Complete videos or a manually rendered master do not prove a failed director
    // review succeeded. Preserve this original checkpoint and its content budgets;
    // only real missing upstream media can move it back before director-review.
    const scanned = auditEpisodeProgress(episodeId, "continue");
    const stage = BASE_PROGRESS[scanned.stage] < BASE_PROGRESS["director-review"] ? scanned.stage : "director-review";
    updatePipeline(row, { status: "running", stage, state: { ...state, resumeAudit: scanned.audit },
      activeJobId: null, progress: BASE_PROGRESS[stage], error: null, finishedAt: null,
      message: "保留原导演失败检查点，按当前剪辑与原素材重新审片；不以已有母版或字幕跳过审片。" });
    return getEpisodePipeline(episodeId);
  }
  // 每次恢复都重新扫描真实产物。上游分镜被替换后，旧的“总装”检查点不再可信，
  // 必须自动回退到最早缺口；这也是安全续跑与主动重置的边界。
  const scanned = auditEpisodeProgress(episodeId, "continue");
  const directorUnsettled = Boolean(state.directorRegeneration)
    || (state.directorWarnings ?? []).some(item => ["regenerating", "failed", "unresolved"].includes(item.status));
  const promptResume = resumeCancelledPrompt(row, state, activeJobId);
  state = promptResume.state;
  activeJobId = promptResume.jobId;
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
    // Scanning artifacts selects a frontier, not a new attempt budget. Legacy
    // assembly/QC resumes used to discard these ledgers when moving upstream,
    // unlike director resumes. Preserve the failures and rewrite feedback so a
    // resume cannot silently buy another round or forget an unresolved skip.
    retryAttempts: state.retryAttempts,
    stageRetryAttempts: state.stageRetryAttempts,
    skippedTasks: state.skippedTasks,
    partialCompletion: state.partialCompletion,
    // A progress scan sees existing media, not unresolved director work. A
    // pause/resume must neither forget the approved regeneration plan nor let
    // an already-complete EDL skip past it into a render.
    directorWarnings: state.directorWarnings,
    directorRegeneration: state.directorRegeneration,
    directorRunKey: state.directorRunKey,
    directorApplied: state.directorApplied,
    directorSkipped: state.directorSkipped,
    directorReview: state.directorReview,
    shotSchedulerVersion: state.shotSchedulerVersion,
    videoPromptRepairs: state.videoPromptRepairs,
    cancelledPromptResumes: state.cancelledPromptResumes,
    assetBriefFeedback: state.assetBriefFeedback,
    recoveryIssues: state.recoveryIssues,
    propEvidenceAudits: state.propEvidenceAudits,
    renderAttempts: state.renderAttempts,
    subtitleRenderRetries: state.subtitleRenderRetries,
    assemblyRepairVersions: state.assemblyRepairVersions,
    keyframeEvidenceMigrations: state.keyframeEvidenceMigrations,
    keyframeBlocks: preservedBlocks, keyframeCandidates: state.keyframeCandidates,
    keyframeHardFailure: state.keyframeHardFailure && manuallyAcceptedIds.has(state.keyframeHardFailure.shotId)
      ? undefined : state.keyframeHardFailure,
    keyframeRounds: state.keyframeRounds,
    keyframeRemediationAttempts: state.keyframeRemediationAttempts,
    keyframeReplanRecoveries: state.keyframeReplanRecoveries,
    keyframeSafetyAttempts: state.keyframeSafetyAttempts,
    keyframeStrategyAudits: state.keyframeStrategyAudits,
    keyframeStrategyContextRecoveries: state.keyframeStrategyContextRecoveries,
    assetDiscovery: state.assetDiscovery,
    assetDiscoveryReports: state.assetDiscoveryReports,
    keyframeRemediationJob: obsoleteRemediation ? undefined : state.keyframeRemediationJob,
    videoRecovery: state.videoRecovery,
    ...(activeVideoRegeneration ? { videoRegeneration: state.videoRegeneration ?? originalState.videoRegeneration } : {}),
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
  const heldDirectorStage = directorUnsettled && !keepActive
    && BASE_PROGRESS[scanned.stage] > BASE_PROGRESS["director-review"]
    ? "director-review" as const : undefined;
  // The scan may have found (and queued) a master before we notice pending
  // director work. It belongs to the superseded EDL and is paused; detach it
  // so the later render stage cannot reconnect that stale request forever.
  if (heldDirectorStage) delete resumedState.masterRenderId;
  const resumedStage = keepActive ? row.stage : heldDirectorStage ?? scanned.stage;
  updatePipeline(row, {
    status: "running",
    stage: resumedStage,
    state: keepActive ? { ...state, keyframeBlocks: preservedBlocks } : resumedState,
    activeJobId: keepActive ? activeJobId : null,
    progress: keepActive ? row.progress : heldDirectorStage ? BASE_PROGRESS[resumedStage] : scanned.progress,
    message: reconciledMessage || (keepActive ? `从检查点继续：${STAGE_LABELS[row.stage]}`
      : heldDirectorStage ? "检测到尚未完成的导演返工；保留原返工计划并从导演检查点继续，不以已有母版跳过" : scanned.message),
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

/**
 * 人工确认导演返工已完成：只解除"人工返工"类告警（failed/unresolved），
 * 清掉 DIRECTOR_REPAIR_INCOMPLETE 并回到总装 QC，不再阻塞任务中心。
 * 必须显式给出要确认的分镜，避免一键跳过真实问题。
 */
/**
 * 自动对账：导演返工告警的 originalAssetId 与当前该镜优选视频不一致时，
 * 说明这一镜已经换过新片，人工返工实际已完成——自动标记 resolved 并继续流水线。
 * 只处理有"换片"实证的告警，其余仍留人工确认。
 */
export function reconcileDirectorRepairAttention(): number {
  const rows = all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status='attention'");
  let reconciled = 0;
  for (const row of rows) {
    const error = fromJson<{ code?: string }>(row.error_json, {});
    if (error.code !== "DIRECTOR_REPAIR_INCOMPLETE") continue;
    const state = pipelineState(row);
    const warnings = state.directorWarnings ?? [];
    let changed = false;
    const updated = warnings.map(item => {
      if (!["failed", "unresolved"].includes(item.status) || !item.originalAssetId) return item;
      const shot = get<{ id: string }>("SELECT id FROM shots WHERE episode_id=? AND code=?", row.episode_id, item.shotCode);
      if (!shot) return item;
      const current = selectedAssets(shot.id, "video");
      if (!current || current.id === item.originalAssetId) return item;
      changed = true;
      return { ...item, status: "resolved" as const, newAssetId: current.id,
        reason: `${item.reason}；已换新片（${current.id}），自动对账完成` };
    });
    if (!changed) continue;
    const remaining = updated.filter(item => ["failed", "unresolved", "regenerating", "manual"].includes(item.status));
    if (remaining.length || state.directorRegeneration) {
      run("UPDATE episode_pipelines SET state_json=?, updated_at=? WHERE id=? AND run_id=? AND status='attention'",
        toJson({ ...state, directorWarnings: updated }), nowIso(), row.id, row.run_id);
      continue;
    }
    advance(row, "assembly-qc", "导演返工已换新片，自动对账完成，继续总装 QC",
      { ...state, directorWarnings: updated, directorRegeneration: undefined });
    const after = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE episode_id=?", row.episode_id);
    if (after && after.status === "attention") {
      updatePipeline(after, { status: "running", stage: "assembly-qc", activeJobId: null, error: null, finishedAt: null,
        message: "导演返工已换新片，自动对账完成，继续总装 QC" }, "attention");
    }
    reconciled += 1;
  }
  return reconciled;
}
export function resolveDirectorWarnings(episodeId: string, shotCodes: string[], runId?: string) {
  const row = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE episode_id=?", episodeId);
  if (!row) throw new PipelineApiError("PIPELINE_NOT_FOUND", "流水线不存在", false);
  if (runId && row.run_id !== runId) throw new PipelineApiError("PIPELINE_RUN_MISMATCH", "流水线运行轮次已变化，请刷新后重试", false);
  if (row.status !== "attention") throw new PipelineApiError("DIRECTOR_REPAIR_NOT_APPLICABLE", "当前流水线不在人工处理状态", false);
  const error = fromJson<{ code?: string }>(row.error_json, {});
  if (error.code !== "DIRECTOR_REPAIR_INCOMPLETE") throw new PipelineApiError("DIRECTOR_REPAIR_NOT_APPLICABLE", "当前卡点不是导演返工未完成", false);
  const state = pipelineState(row);
  const warnings = state.directorWarnings ?? [];
  const wanted = new Set(shotCodes.map(code => String(code ?? "").trim().toUpperCase()).filter(Boolean));
  if (!wanted.size) throw new PipelineApiError("DIRECTOR_REPAIR_TARGET_REQUIRED", "请指定要确认完成的分镜", false);
  const known = new Set(warnings.map(item => item.shotCode.toUpperCase()));
  for (const code of wanted) if (!known.has(code))
    throw new PipelineApiError("DIRECTOR_REPAIR_TARGET_UNKNOWN", `分镜 ${code} 不在返工清单里`, false);
  const updated = warnings.map(item => wanted.has(item.shotCode.toUpperCase()) && ["failed", "unresolved", "manual"].includes(item.status)
    ? { ...item, status: "resolved" as const, reason: `${item.reason}；人工确认已处理` } : item);
  const remaining = updated.filter(item => ["failed", "unresolved", "regenerating", "manual"].includes(item.status));
  if (remaining.length) throw new PipelineApiError("DIRECTOR_REPAIR_INCOMPLETE",
    `还有 ${remaining.length} 项导演返工未完成（${remaining.map(item => item.shotCode).join("、")}）`, false);
  advance(row, "assembly-qc", "导演返工已人工确认完成，继续总装 QC",
    { ...state, directorWarnings: updated, directorRegeneration: undefined });
  // advance 只改阶段不改状态；这里显式把 attention 拉回 running，让下一个 tick 继续总装 QC。
  const after = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE episode_id=?", row.episode_id);
  if (after && after.status === "attention") {
    updatePipeline(after, { status: "running", stage: "assembly-qc", activeJobId: null, error: null, finishedAt: null,
      message: "导演返工已人工确认完成，继续总装 QC" }, "attention");
  }
  return getEpisodePipeline(row.episode_id);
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

/** Display-only correction for one historical unsupported-asset diagnosis.
 * Never use this row clone for scheduling, recovery or persistence. */
function pipelineFailureView(row: PipelineRow): PipelineRow {
  const stored = fromJson<{ code?: string; message?: string } | null>(row.error_json, null);
  if (!row.active_job_id || stored?.code !== "CODEX_IMAGE_RETRY_SOURCE_CHANGED"
    || stored.message !== LEGACY_UNPROVEN_CODEX_ASSET_MESSAGE) return row;
  const execution = getJobExecution(row.active_job_id), job = execution?.job, error = job?.error;
  const owner = execution?.request.options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
  if (!job || job.id !== row.active_job_id || job.status !== "failed" || job.targetType !== "asset-item"
    || error?.code !== "CODEX_IMAGE_RETRY_SOURCE_UNPROVEN" || error.retryable !== false
    || error.recovery?.code !== "SOURCE_UNPROVEN" || error.recovery.automaticRetryAllowed !== false
    || error.recovery.storedCode !== "CODEX_IMAGE_RETRY_SOURCE_CHANGED" || error.recovery.upstreamCode !== "HTTP_429"
    || owner?.pipelineId !== (row.parent_pipeline_id ?? row.id) || owner.runId !== row.run_id
    || owner.shotNodeId !== (row.scope_shot_id ? row.id : undefined)) return row;
  const state = pipelineState(row);
  const failures = Object.fromEntries(Object.entries(state.assetPreparationFailures ?? {}).map(([id, failure]) => [id,
    failure.jobId === job.id && failure.code === stored.code && failure.message === stored.message
      ? { ...failure, code: error.code, message: error.message, retryable: false } : failure]));
  return { ...row, error_json: toJson(error), message: error.message,
    state_json: toJson({ ...state, assetPreparationFailures: failures }) };
}

/**
 * 僵尸单镜检查点：状态还是 running，但绑定的任务已经 failed/cancelled 或记录消失。
 * 这种状态既不推进也不报警，自动模式会一直"看起来在跑"。启动时统一收敛到 attention。
 */
export function repairZombieShotPipelines(): number {
  const now = Date.now();
  const rows = all<{ id: string; active_job_id: string | null; message: string; updated_at: string; state_json: string | null }>(
    "SELECT id, active_job_id, message, updated_at, state_json FROM episode_shot_pipelines WHERE status='running'");
  let repaired = 0;
  for (const row of rows) {
    if (row.active_job_id) {
      const job = get<{ status: string; error_json: string | null }>("SELECT status, error_json FROM jobs WHERE id=?", row.active_job_id);
      if (job && !["failed", "cancelled"].includes(job.status)) continue;
      const message = job
        ? `原任务已失败，检查点收敛为待处理：${String(job.error_json ?? "").slice(0, 600)}`
        : "原任务记录已不存在；检查点收敛为待处理，等待复核";
      const changed = run(
        "UPDATE episode_shot_pipelines SET status='attention', active_job_id=NULL, message=?, error_json=COALESCE(error_json, ?), updated_at=? WHERE id=? AND status='running' AND active_job_id=?",
        message, job?.error_json ?? null, nowIso(), row.id, row.active_job_id);
      repaired += Number(changed.changes ?? 0);
      continue;
    }
    // 没有活动任务却一直 running：等待前镜是合法状态，其余超过 45 分钟就是僵尸。
    if (/^等待前镜/u.test(String(row.message ?? ""))) continue;
    // 已经有明确的“需要人工”卡点却没有任务在跑：立即收敛为 attention，
    // 不要让界面继续显示“运行中”，否则自动化会静默停在这里。
    const state = fromJson<{ activeRecoveryKey?: string; recoveryIssues?: Record<string, { status?: string; message?: string; code?: string }> }>(row.state_json ?? "", {});
    const issues = state.recoveryIssues ?? {};
    const pendingKey = state.activeRecoveryKey && issues[state.activeRecoveryKey]?.status === "needs_decision"
      ? state.activeRecoveryKey
      : Object.keys(issues).find((key) => issues[key]?.status === "needs_decision");
    const pending = pendingKey ? issues[pendingKey] : undefined;
    if (pending) {
      const changed = run(
        "UPDATE episode_shot_pipelines SET status='attention', message=?, error_json=COALESCE(error_json, ?), updated_at=? WHERE id=? AND status='running' AND active_job_id IS NULL",
        String(pending.message ?? "检查点等待人工处理"),
        toJson({ code: pending.code ?? "NEEDS_DECISION", message: String(pending.message ?? "") }),
        nowIso(), row.id);
      repaired += Number(changed.changes ?? 0);
      continue;
    }
    if (now - Date.parse(row.updated_at) < 45 * 60_000) continue;
    const changed = run(
      "UPDATE episode_shot_pipelines SET status='attention', message=?, error_json=COALESCE(error_json, ?), updated_at=? WHERE id=? AND status='running' AND active_job_id IS NULL",
      `检查点超过 45 分钟没有活动任务，收敛为待处理：${String(row.message ?? "").slice(0, 300)}`,
      toJson({ code: "CHECKPOINT_STALLED", message: "检查点超过 45 分钟没有活动任务，自动接续" }), nowIso(), row.id);
    repaired += Number(changed.changes ?? 0);
  }
  return repaired;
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
  const videos = summary && !shots.some(shot => dependencyRepairForShot(shot.id)) ? selected!.videos
    : shots.filter((shot) => usableSelectedAsset(shot.id, "video")).length;
  const assetsReady = summary ? selected!.ready : items.filter(approvedAssetItemReady).length;
  const readinessEntries = (summary ? [] : shots).map((shot) => ({ shotId: shot.id, shotCode: shot.code,
    ...inspectKeyframeReadiness(shot, planShotReferences(shot.id, "image").references) }));
  const state = pipelineState(row);
  const children = state.shotSchedulerVersion ? shotRows(row) : [];
  const activeChildren = children.filter((child) => child.active_job_id);
  const keyframeBlocks = Object.values(summary ? state.keyframeBlocks ?? {} : currentKeyframeBlocks(state, shots)).sort((a, b) => a.shotCode.localeCompare(b.shotCode));
  const legacyVideoCompletion = row.stage === "completed" && state.completionTarget !== "subtitled-final";
  const allVideosReady = shots.length > 0 && videos >= shots.length;
  const reportedProgress = legacyVideoCompletion
    ? progressFor("generate-videos", videos, shots.length)
    : row.progress;
  const displayRow = pipelineFailureView(row);
  return {
    view: summary ? "summary" : "detail",
    countsBasis: summary ? "registered-selections-not-qc" : "fresh-qc",
    contentVersion: `${episodeId}:${get<{ version: number }>("SELECT version FROM scheduling_scope_revision WHERE scope=?", `display-episode:${episodeId}`)?.version ?? 0}`,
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
      : displayRow.message,
    error: fromJson<{ code: string; message: string } | null>(displayRow.error_json, null),
    messageInfo:checkpointMessageInfo(displayRow),
    activeJobId: row.active_job_id ?? (activeChildren.length === 1 ? activeChildren[0].active_job_id : null),
    shotCheckpoints: children.map((child) => {
      const display = pipelineFailureView(child);
      return { id: child.id, shotId: child.scope_shot_id!, shotCode: getShot(child.scope_shot_id!)?.code ?? "",
        status: child.status, stage: child.stage, stageLabel: STAGE_LABELS[child.stage], activeJobId: child.active_job_id,
        ...checkpointMessageFields(display), progress: child.progress, updatedAt: child.updated_at,
        error: fromJson<{ code: string; message: string } | null>(display.error_json, null),
        dependencyWait: pipelineState(child).dependencyWait ?? null,
        identityDecisionPending: fromJson<{code?:string}>(child.error_json,{}).code==="ASSET_DISCOVERY_DECISION"
          || pipelineState(child).independentAssetPreparation?.suspended.error.code==="ASSET_DISCOVERY_DECISION",
        recoveryIssues: Object.values(pipelineState(child).recoveryIssues ?? {}).filter((issue) => issue.status !== "resolved"),
      };
    }),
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
    finalComplete: row.status === "completed" && state.completionTarget === "subtitled-final"
      && (!state.assemblyId || assemblyFormalDeliveryReady(state.assemblyId)),
    resumeAudit: state.resumeAudit ?? null,
    outputs: {
      assemblyId: state.assemblyId ?? null,
      deliveryMode: state.assemblyId ? assemblyDeliveryMode(state.assemblyId) : null,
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
const pipelineAssetWorkOwners = new Map<string, string>();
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
  assemblyId?: string;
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
  messageInfo?:CheckpointMessageInfo;
  activeJobId: string | null;
  retryCount: number;
  skippedCount: number;
  error: { code: string; message: string } | null;
  updatedAt: string;
  checkpoints?: Array<{ id: string; shotId?: string; shotCode: string; status: EpisodePipelineStatus; stage: EpisodePipelineStage;
    stageLabel: string; lane: PipelineLane; laneLabel: string; progress: number; message: string;messageInfo?:CheckpointMessageInfo;
    activeJobId: string | null; error: { code: string; message: string } | null; updatedAt: string;
    /** Display fact only; selection does not assert current QC or authorize resuming. */
    keyframeGateWaiting: boolean }>;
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
    "SELECT * FROM episode_pipelines WHERE status IN ('running','paused','attention','waiting-upload') ORDER BY updated_at DESC",
  ).filter((row) => {
    if (!dramaId) return true;
    return getEpisode(row.episode_id)?.dramaId === dramaId;
  });

  const runningByLane = new Map<PipelineLane, number>();
  const pipelines = rows.map((row): PipelineExecutionItem => {
    const episode = getEpisode(row.episode_id);
    const drama = episode ? getDrama(episode.dramaId) : undefined;
    const state = pipelineState(row);
    const displayRow = pipelineFailureView(row);
    const lane = pipelineLaneForStage(row.stage);
    const validShotIds = new Set(state.shotSchedulerVersion && SHOT_WORK_STAGES.has(row.stage)
      ? listShots(row.episode_id).map(shot => shot.id) : []);
    const children = state.shotSchedulerVersion && SHOT_WORK_STAGES.has(row.stage) ? shotRows(row)
      .filter(child => validShotIds.has(child.scope_shot_id!) && ["running", "paused", "attention"].includes(child.status)) : [];
    const config = pipelineConfig(row);
    const waitingAtEpisodeGate = shouldStopAtKeyframeGate(config.executionMode!, config.runScope!)
      && (row.status === "running" || row.status === "attention"
        || row.status === "paused" && row.stage === "keyframe-review" && state.completionTarget === "keyframes");
    // Match the navigation's selected-image fact with one small query per
    // eligible episode. Feed rendering must not run QC or inspect media files.
    const selectedKeyframeShots = waitingAtEpisodeGate && children.some(child => child.status === "paused"
      && child.stage === "keyframe-review" && !child.active_job_id) ? preferredKeyframeShotIds(row.episode_id) : new Set<string>();
    const checkpoints = children.map(child => {
      const display = pipelineFailureView(child);
      const messages = checkpointMessageFields({ ...display, status: row.status === "paused" ? "paused" : child.status });
      const error = fromJson<{ code: string; message: string } | null>(display.error_json, null);
      const keyframeGateWaiting = waitingAtEpisodeGate && child.status === "paused" && child.stage === "keyframe-review"
        && !child.active_job_id && !error && selectedKeyframeShots.has(child.scope_shot_id!)
        && !messages.messageInfo.blockers.some(blocker => blocker.mode === "manual");
      return { id: child.id, shotId: child.scope_shot_id!, shotCode: getShot(child.scope_shot_id!)!.code,
        status: row.status === "paused" ? "paused" as const : row.status === "attention" && child.status === "running" ? "attention" as const : child.status, stage: child.stage,
        stageLabel: STAGE_LABELS[child.stage], lane: pipelineLaneForStage(child.stage), laneLabel: PIPELINE_LANE_LABELS[pipelineLaneForStage(child.stage)],
        progress: child.progress, message: row.status === "paused" ? `整集已暂停；${messages.message}`
          : row.status === "attention" && child.status === "running" ? `整集等待处理；${messages.message}`:messages.message,
        messageInfo:messages.messageInfo, activeJobId: child.active_job_id,
        error, updatedAt: child.updated_at, keyframeGateWaiting };
    });
    if (row.status === "running") {
      const nodes = state.shotSchedulerVersion && SHOT_WORK_STAGES.has(row.stage) ? shotRows(row).filter((child) => child.status === "running"
        && shotResumeScopeAllows(state, row.run_id, child.id)) : [row];
      for (const node of nodes) {
        const childLane = pipelineLaneForStage(node.stage);
        runningByLane.set(childLane, (runningByLane.get(childLane) ?? 0) + 1);
      }
    }
    const retryCount = Math.max(0, ...Object.values(state.retryAttempts ?? {}).map((item) => item.attempts));
    return {
      id: row.id,
      dramaId: episode?.dramaId ?? "",
      assemblyId: state.assemblyId,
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
      ...checkpointMessageFields(displayRow),
      activeJobId: row.active_job_id,
      retryCount,
      skippedCount: Object.keys(state.skippedTasks ?? {}).length,
      error: fromJson<{ code: string; message: string } | null>(displayRow.error_json, null),
      updatedAt: row.updated_at,
      checkpoints,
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

/** Reconcile concrete results before a provider backoff. Never detach live work,
 * approve QC, reset budgets or submit a replacement generation here. */
function reconcileAvailableCheckpointEvidence(row: PipelineRow): PipelineRow {
  if (row.status !== "running") return row;
  const state = pipelineState(row);
  const recovery = state.activeRecoveryKey ? state.recoveryIssues?.[state.activeRecoveryKey] : undefined;
  const active = row.active_job_id ? getJobExecution(row.active_job_id) : undefined;
  if (row.active_job_id && (!active || ["queued", "running", "cancelled"].includes(active.job.status))) return row;
  const pending = state.keyframeRemediationJob;
  if (row.stage === "generate-keyframes" && recovery?.code === "KEYFRAME_STRATEGY_AUDIT_INVALID"
    && recovery.category === "technical" && recovery.runId === row.run_id && pending?.technicalError?.code === recovery.code
    && pending.proposalJobId && pending.validationInput && recovery.inputVersion === pending.inputSignature
    && active?.job.status === "succeeded" && active.job.capability === "text" && active.job.output?.kind === "text"
    && active.job.targetType === "shot" && active.job.targetId === pending.shotId && active.job.id === pending.jobId
    && active.request.options?.taskRole === "keyframe-strategy-audit" && active.request.options.autoApplyPrompt === false) {
    const owner = active.request.options.pipelineOwner as {pipelineId?:string;runId?:string;shotNodeId?:string}|undefined;
    const shot = getShot(pending.shotId);
    if (owner?.pipelineId === (row.parent_pipeline_id ?? row.id) && owner.runId === row.run_id
      && owner.shotNodeId === (row.scope_shot_id ? row.id : undefined)
      && shot && keyframeInputSignature(shot) === pending.inputSignature) {
      try {
        // A parser correction can make an existing negative receipt valid. This
        // removes only its stale transport wait; its actual verdict still gates
        // the proposal. No model replay, approval or renewed budget occurs here.
        parseStrategyAudit(active.job.output.text ?? "", pending.validationInput);
        const next = clearActiveState(row, state);
        next.keyframeRemediationJob = { ...pending, technicalError: undefined };
        next.recoveryIssues![recovery.key] = { ...next.recoveryIssues![recovery.key]!,
          resolutionEvidence: "original-analysis-recovered", resolutionJobId: active.job.id };
        updatePipeline(row, { state: next, error: null, message: "已接回原重规划核验报告，按实际结论处理；未重审、未批准、未重复生图" });
        return reloadPipeline(row) ?? row;
      } catch { /* Genuinely invalid evidence keeps its original recovery. */ }
    }
  }
  if (row.stage === "prepare-assets" && recovery?.category === "technical" && state.activeTargetId) {
    const target = getAssetItem(state.activeTargetId);
    if (target && active?.job.targetType === "asset-item" && active.job.targetId === target.id
      && pipelineShots(row).some(shot => listShotAssetRefs(shot.id).some(ref => ref.itemId === target.id))
      && approvedAssetItemReady(target)) {
      const next = clearActiveState(row, state);
      next.recoveryIssues![recovery.key] = { ...next.recoveryIssues![recovery.key]!,
        resolutionEvidence: "approved-asset-present" };
      next.assetPhases = { ...next.assetPhases, [target.id]: "done" };
      updatePipeline(row, { activeJobId: null, state: next, error: null,
        message: `「${target.title}」已有有效批准产物，解除旧技术等待；不重复生图` });
      return reloadPipeline(row) ?? row;
    }
  }
  if (state.assetDiscovery && !state.assetDiscovery.proposal && !state.assetDiscovery.reconciliation && !state.assetDiscovery.appearance && recovery?.code === "ASSET_DISCOVERY_INVALID"
    && active?.job.status === "succeeded" && active.job.output?.kind === "text") {
    const pending = state.assetDiscovery;
    const current = assetDiscoveryInput(pending.input.shotId, pending.input.trigger, pending.input.purpose,
      pending.input.formal?.candidate.id, pending.input.formal?.visualAvailable, pending.input.mountedTargetIds);
    if (current.inputSignature === pending.input.inputSignature) {
      try {
        parseAssetDiscovery(active.job.output.text ?? "", current, true);
        // Validation is not approval. Keep the issue unresolved until the stage
        // verifies the exact original receipt and, where needed, audits names.
        if (recovery.nextCheckAt !== undefined) {
          updatePipeline(row, { state: { ...state, recoveryIssues: { ...state.recoveryIssues,
            [recovery.key]: { ...recovery, nextCheckAt: nowIso() } } } });
          return reloadPipeline(row) ?? row;
        }
      } catch { /* Invalid evidence remains under its original backoff. */ }
    }
    return row;
  }
  if (row.stage !== "generate-keyframes" || state.assetDiscovery || state.assetRepair || state.keyframeRemediationJob || state.resumedSelectedKeyframe
    || (row.active_job_id && (!recovery || recovery.category !== "technical" || active?.job.capability !== "image"))) return row;
  for (const shot of pipelineShots(row)) {
    if (row.active_job_id && (active?.job.targetType !== "shot" || active.job.targetId !== shot.id || state.activeTargetId !== shot.id)) continue;
    if (usableSelectedAsset(shot.id, "image") || usableSelectedAsset(shot.id, "video")
      || state.keyframeBlocks?.[shot.id] || state.keyframeHardFailure?.shotId === shot.id
      || Object.values(state.skippedTasks ?? {}).some(task => task.targetId === shot.id)) continue;
    const job = get<{ id: string; status: string; input_json: string; output_json: string }>(
      "SELECT id,status,input_json,output_json FROM jobs WHERE target_type='shot' AND target_id=? AND capability='image' ORDER BY created_at DESC,rowid DESC LIMIT 1", shot.id);
    if (!job || job.id === row.active_job_id || job.status !== "succeeded") continue;
    const input = fromJson<Parameters<typeof keyframeGenerationInputStale>[0]>(job.input_json, {});
    const asset = getAsset(fromJson<{ assetId?: string }>(job.output_json, {}).assetId ?? "");
    if (!input.options?.keyframeSourceSignature || keyframeGenerationInputStale(input, keyframeInputSignature(shot),
      listShotAssetRefs(shot.id).map(ref => ref.itemId)) || !asset || asset.jobId !== job.id || asset.shotId !== shot.id
      || asset.kind !== "image" || !existsSync(asset.path)
      || listRejections("shot", shot.id).some(rejection => !rejection.resolved && rejection.assetId === asset.id)) continue;
    const qc = getKeyframeImageQc(asset.id);
    // A selected image with stale continuity evidence is already collected.
    // Reattaching its successful generation receipt masks the predecessor QC
    // recovery and loops forever; leave it for the original-image review path.
    if (asset.selected && qc?.status === "stale") continue;
    if (qc?.manualReview?.valid || (qc?.manualReview?.decision === "revoke" && qc.manualReview.signature === qc.reviewSignature)) continue;
    const next = clearActiveState(row, state);
    if (recovery && next.recoveryIssues?.[recovery.key]) next.recoveryIssues[recovery.key] = {
      ...next.recoveryIssues[recovery.key]!, resolutionEvidence: "current-candidate-reconnected", resolutionJobId: job.id };
    updatePipeline(row, { activeJobId: job.id, state: { ...next,
      activeAction: "keyframe-image", activeTargetId: shot.id }, error: null,
      message: `${shot.code} 已接回当前输入的成功候选，继续正常质检与优选；没有重复生图` });
    return reloadPipeline(row) ?? row;
  }
  return row;
}

type PipelineTickOptions = { originalImageThreadProbe?: CodexThreadProbe };
async function tickOnePipeline(baseUrl: string, row: PipelineRow, options: PipelineTickOptions): Promise<{ did: boolean; pipelineId?: string; detail?: string }> {
  return pipelineOperationContext.run(row, () => withJobBusinessOwner({ pipelineId: row.parent_pipeline_id ?? row.id,
    runId: row.run_id, ...(row.scope_shot_id ? { shotNodeId: row.id } : {}) }, () => tickOnePipelineOwned(baseUrl, row, options)));
}

async function tickOnePipelineOwned(baseUrl: string, row: PipelineRow, options: PipelineTickOptions): Promise<{ did: boolean; pipelineId?: string; detail?: string }> {
  try {
    row = reconcileAvailableCheckpointEvidence(row);
    const config = pipelineConfig(row);
    const state = pipelineState(row);
    const recovery = state.activeRecoveryKey ? state.recoveryIssues?.[state.activeRecoveryKey] : undefined;
    if (recovery && !recoveryDue(recovery, row.run_id)) return { did: false, pipelineId: row.id, detail: recovery.status };
    if (recovery?.category === "technical" && recovery.action === "poll-original" && row.active_job_id) {
      const original = getJobExecution(row.active_job_id);
      if (original?.job.capability === "image" && ["CODEX_IMAGE_RECOVERY_PENDING", "CODEX_IMAGE_RECOVERY_IO_FAILED", "CODEX_IMAGE_RECOVERY_INVALID_FILE"].includes(recovery.code)) {
        if (["queued", "running"].includes(original.job.status)) return { did: false, pipelineId: row.id,
          detail: "original image retry queued/running; no result yet" };
        const collected = await reconcileOriginalCodexImageJob(original.job.id, { allowUnsubmittedRetry: true, probe: options.originalImageThreadProbe });
        const current = reloadPipeline(row);
        if (!current || current.status !== "running") return { did: false, detail: "parent paused/cancelled" };
        if (collected.status === "requeued") {
          const fresh = pipelineState(current);
          updatePipeline(current, { state: { ...fresh,
            recoveryIssues: { ...fresh.recoveryIssues, [recovery.key]: { ...recovery, status: "retry_at",
              retryJobId: original.job.id, nextCheckAt: nowIso() } } }, error: null,
            message: collected.message });
          return { did: true, pipelineId: current.id, detail: collected.code };
        }
        if (collected.status !== "recovered") throw new PipelineApiError(collected.code ?? "CODEX_IMAGE_RECOVERY_UNCERTAIN",
          collected.message ?? "原生图执行尚无可核对产物；不重新提交");
        const fresh = pipelineState(current);
        updatePipeline(current, { state: { ...fresh, activeRecoveryKey: undefined,
          recoveryIssues: { ...fresh.recoveryIssues, [recovery.key]: { ...recovery, status: "resolved", resolvedAt: nowIso(),
            resolutionEvidence: "original-result-recovered", nextCheckAt: undefined } } },
          message: "已从原生图任务收据回收迟到产物；继续原候选质检，没有新的付费生图" });
        row = reloadPipeline(current)!;
      }
      // Text computation is replayable. Image/video side effects must instead reconcile the
      // original artifact/submission; never turn a timeout into another paid generation.
      if (!state.keyframeRemediationJob && original?.job.status === "failed" && original.job.capability === "text"
        && recovery.retryJobId !== original.job.id
        && ["shot", "episode", "asset-item"].includes(original.job.targetType)) {
        const permit = state.ownedTechnicalTextResumes?.[original.job.id];
        if (permit) {
          const proof = failedOwnedTechnicalTextProof(row, state, config);
          if (permit.dispatchedJobId || permit.refusedAt || permit.runId !== row.run_id || permit.issueKey !== recovery.key
            || permit.inputVersion !== recovery.inputVersion || permit.technicalAttempts !== recovery.attempts.technical
            || !proof || proof.sourceSeal !== permit.sourceSeal) {
            updatePipeline(row, { status: "attention", error: { code: "CODEX_TEXT_RESUME_SOURCE_CHANGED", retryable: false,
              message: "原文字恢复许可的来源或归属已变化；保留原请求与所有成果，没有重新提交" },
              state: { ...state, recoveryIssues: { ...state.recoveryIssues, [recovery.key]: { ...recovery,
                status: "needs_decision", nextCheckAt: undefined } }, ownedTechnicalTextResumes: { ...state.ownedTechnicalTextResumes,
                  [original.job.id]: { ...permit, refusedAt: nowIso() } } },
              message: "原文字恢复在派发前来源复验失败；未生成新任务，需重新核对当前检查点" });
            return { did: true, pipelineId: row.id, detail: "owned text resume source changed" };
          }
        }
        const retried = createJob({ capability: "text", targetType: original.job.targetType as "shot" | "episode" | "asset-item",
          targetId: original.job.targetId, profileId: original.job.profileId, request: assetDiscoveryRetryRequest(original.request),
          idempotencyKey: `technical:${row.run_id}:${original.job.id}:${recovery.attempts.technical}`,
          retryOfJobId: original.job.id });
        if (retried.ok) {
          updatePipeline(row, { activeJobId: retried.job.id,
            state: { ...state, recoveryIssues: { ...state.recoveryIssues, [recovery.key]: { ...recovery, retryJobId: retried.job.id } },
              ...(permit ? { ownedTechnicalTextResumes: { ...state.ownedTechnicalTextResumes,
                [original.job.id]: { ...permit, dispatchedJobId: retried.job.id } } } : {}) },
            message: "原文本步骤进入技术恢复，未消耗内容修复或生图预算" });
          const latest = reloadPipeline(row);
          if (!latest) return { did: false, detail: "parent paused/cancelled" };
          row = latest;
        }
      }
    }
    if (recovery?.category === "technical" && row.stage === "write-video-prompts"
      && row.active_job_id && state.activeTargetId) {
      const parent = getJobExecution(row.active_job_id);
      const audit = (parent?.job.output as { meta?: { videoPromptAudit?: { prompt?: string; review?: AutoReviewResult } } } | null)?.meta?.videoPromptAudit;
      // Routing follows the persisted operation, not a wrapper error code. A
      // provider's precise code must survive without disabling original review recovery.
      if (audit?.prompt && audit.review?.status === "skipped" && audit.review.retryable === true)
        videoPromptAuditTask(row.active_job_id, state.activeTargetId, audit.prompt, reviewProfileFor(config), { restart: true });
    }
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
    else if (row.stage === "await-upscale") await tickAwaitUpscale(row);
    return { did: true, pipelineId: row.id, detail: row.stage };
  } catch (error) {
    const configurationError = codexConfigurationError(error);
    const code = configurationError?.code ?? (error instanceof PipelineApiError ? error.code : "PIPELINE_ERROR");
    const message = configurationError?.message ?? (error instanceof Error ? error.message : String(error));
    const latest = reloadPipeline(row);
    if (!latest) return { did: false, pipelineId: row.id, detail: "parent paused/cancelled or run changed" };
    // 用户在异步生图/质检期间点了暂停或取消时，旧 tick 不得把流水线重新置为运行。
    if (latest.status !== "running" || latest.run_id !== row.run_id) return { did: false, pipelineId: latest.id, detail: `ignored after ${latest.status}/run change` };
    const state = pipelineState(latest);
    const targetId = state.activeTargetId;
    const action = state.activeAction ?? latest.stage;
    const label = pipelineTargetLabel(targetId);
    // A changed text contract gets a bounded content ledger; paid image counts and the old ledger remain intact.
    const retryAction = action === "asset-brief" && targetId
      && state.assetBriefPolicyRecoveries?.[targetId]?.version === ASSET_REVIEW_CONTRACT_VERSION
      ? `${action}:${ASSET_REVIEW_CONTRACT_VERSION}` : action;
    const key = targetId ? retryKeyFor(latest.stage, retryAction, targetId) : "";
    const previousAttempts = key ? state.retryAttempts?.[key]?.attempts ?? 0 : 0;
    const nextAttempts = previousAttempts + 1;

    const failedJob = latest.active_job_id ? getJobExecution(latest.active_job_id) : undefined;
    // Some failed-video code paths wrap the adapter error in a new
    // PipelineApiError without forwarding retryable. The durable job error is
    // the authoritative classification receipt; use it as the fallback.
    const retryable = error instanceof PipelineApiError
      ? (error.retryable ?? failedJob?.job.error?.retryable)
      : failedJob?.job.error?.retryable;
    if (code === "ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED") {
      updatePipeline(latest, { status: "attention", error: { code, message },
        message: `${label} 文字报告有界修复仍无有效依据，原检查点和候选保留；未转图片重画或跳过：${message}` });
      return { did: true, pipelineId: latest.id, detail: "asset output repair exhausted" };
    }
    if (configurationError || ["CODEX_MODEL_UNAVAILABLE", "CODEX_RUNTIME_UNAVAILABLE"].includes(code)) {
      updatePipeline(latest, { status: "attention", error: { code, message },
        message: `${label} 运行配置不可用；原任务、资产候选和检查点保留。修复运行时后从此处继续，不改资产设计、不重复生图：${message}` });
      return { did: true, pipelineId: latest.id, detail: `configuration unavailable: ${code}` };
    }
    if (failedJob?.job.capability === "image" && ["CODEX_IMAGE_ORIGINAL_FAILED", "CODEX_IMAGE_ORIGINAL_INTERRUPTED",
      "CODEX_IMAGE_RECOVERY_UNCERTAIN", "CODEX_IMAGE_RECOVERY_AMBIGUOUS", "CODEX_IMAGE_RECOVERY_REFUSED",
      "CODEX_IMAGE_RECOVERY_INPUT_CHANGED", "CODEX_IMAGE_RATE_LIMIT_EXHAUSTED", "CODEX_IMAGE_RETRY_SOURCE_CHANGED",
      "CODEX_IMAGE_RETRY_UNPROVEN"].includes(code)) {
      updatePipeline(latest, { status: "attention", error: { code, message },
        message: `${label} 原图像调用不能自动认领；保留原任务和检查点，不进入通用重画或跳过：${message}` });
      return { did: true, pipelineId: latest.id, detail: `original image needs evidence: ${code}` };
    }
    // Explicit terminal provider/transport failures must not fall through to
    // generic retry/skip. Content gates retain their dedicated repair routing.
    if (retryable === false && !NON_RETRYABLE_TARGET_ERRORS.has(code)) {
      const originalAudit = state.activeRecoveryKey ? state.recoveryIssues?.[state.activeRecoveryKey] : undefined;
      const terminalState = latest.stage === "prepare-assets" && state.activeAction === "asset-brief"
        && originalAudit?.runId === latest.run_id ? { ...state, recoveryIssues: { ...state.recoveryIssues,
          [originalAudit.key]: { ...originalAudit, code, message, retryable: false, category: "decision" as const,
            action: "request-decision" as const, status: "needs_decision" as const, nextCheckAt: undefined } } } : state;
      updatePipeline(latest, { status: "attention", state: terminalState, error: { code, message,retryable:false },
        message: `${label} 当前错误明确不可重试；原任务、候选和检查点保留，不循环重试或跳过：${message}` });
      return { did: true, pipelineId: latest.id, detail: `explicit non-retryable: ${code}` };
    }
    const replayableTechnical = isTransientTechnicalFailure(code, retryable)
      && (!failedJob || failedJob.job.status !== "failed" || failedJob.job.capability === "text");
    const retryableUploadFailure = failedJob?.job.id ? get<{
      remote_task_id: string | null; output_json: string | null;
    }>("SELECT remote_task_id,output_json FROM jobs WHERE id=?", failedJob.job.id) : undefined;
    if (allowsPreSubmissionVideoRetry({
      capability: failedJob?.job.capability,
      status: failedJob?.job.status,
      adapter: failedJob?.job.adapter,
      retryable,
      remoteTaskId: retryableUploadFailure?.remote_task_id,
      hasOutput: Boolean(retryableUploadFailure?.output_json && retryableUploadFailure.output_json !== "null"),
    })) {
      // DREAMINA_40012 means the image upload was interrupted before any
      // canvas node was registered. There is no paid remote generation to
      // reconcile, so release only this failed pointer and let the normal
      // generation stage submit again using the same stable resourceId.
      updatePipeline(latest, {
        status: "running", activeJobId: null, error: null,
        state: clearActiveState(latest, state),
        message: `${label} 参考图上传网络中断（${code}），尚未提交付费视频节点；释放失败任务指针，自动用同一上传资源重试，不重复采用别的输入`,
      });
      recordAutomationEvent({ episodeId: latest.episode_id, runId: latest.run_id, targetId: targetId,
        kind: "recovery", detail: { action: "pre-submission-video-retry", code,
          originalJobId: failedJob!.job.id, sameStableResourceId: true, result: "released-to-retry" } });
      return { did: true, pipelineId: latest.id, detail: `pre-submission video retry: ${code}` };
    }
    const originalImageRecovery = Boolean(failedJob?.job.capability === "image"
      && ["CODEX_IMAGE_RECOVERY_PENDING", "CODEX_IMAGE_RECOVERY_IO_FAILED", "CODEX_IMAGE_RECOVERY_INVALID_FILE"].includes(code));
    if ((retryable !== false && isReviewTechnicalFailure(code)) || replayableTechnical || originalImageRecovery
      || (code === "VIDEO_RESULT_SELECTION_FAILED" && retryable === true)) {
      const issueKey = key || `${latest.stage}:review`;
      const previousIssue = state.recoveryIssues?.[issueKey];
      const issue = planRecoveryIssue({ key: issueKey, runId: latest.run_id,
        inputVersion: state.assetDiscovery?.input.inputSignature ?? (state.activeRecoveryKey === issueKey && previousIssue ? previousIssue.inputVersion
          : latest.active_job_id ?? `${targetId}:${latest.stage}`), code, message, retryable }, previousIssue);
      // Invalid serialized discovery reports have their own finite three-rewrite budget.
      // Do not truncate it with the unrelated service-outage counter.
      const boundedOutputRepair=code==="ASSET_DISCOVERY_INVALID" && Boolean(state.assetDiscovery?.outputRepair);
      const assetTechnicalExhausted=latest.stage==="prepare-assets" && issue.attempts.technical>=3 && !boundedOutputRepair && !continuousRepairEnabled();
      if(assetTechnicalExhausted){issue.status="needs_decision";issue.nextCheckAt=undefined;}
      updatePipeline(latest, { status: state.independentAssetPreparation || assetTechnicalExhausted?"attention":"running",
        state: { ...state, activeRecoveryKey: issueKey, recoveryIssues: { ...state.recoveryIssues, [issueKey]: issue } },
        message: `${label} 技术异常，${code === "VIDEO_RESULT_SELECTION_FAILED" ? "原视频保留" : "原候选与检查点保留"}；${assetTechnicalExhausted?"3 次尝试仍未恢复，暂停该节点；请修复服务后续跑，或提供新的原候选/已批准设定供自动核对接续":issue.attempts.technical >= 3 ? "快速恢复预算已用完，转低频等待服务恢复" : "退避后继续原步骤"}，不重复付费生成：${message}`,
        error: state.independentAssetPreparation || assetTechnicalExhausted?{code,message}:null });
      return { did: true, pipelineId: latest.id, detail: `review-original ${issue.attempts.technical}: ${code}` };
    }

    // 视频文字链的技术恢复不能丢弃父任务、重写正文或进入通用“重试后跳过”。
    // 内容/取消/审核耗尽等终态保留检查点交待处理；只有真实内容失败才由本阶段改写。
    if (latest.stage === "write-video-prompts") {
      updatePipeline(latest, { status: "attention",
        message: `${label} 视频提示词检查点保留，处理后继续原任务；未跳过、未重新提交视频：${message}`,
        error: { code, message } });
      return { did: true, pipelineId: latest.id, detail: `video prompt attention: ${code}` };
    }

    if (NON_RETRYABLE_TARGET_ERRORS.has(code)) {
      const config = pipelineConfig(latest);
      const blockedShot = targetId ? getShot(targetId) : undefined;
      if (latest.stage === "generate-keyframes"
        && (config.executionMode === "keyframe-gated" || isAutoRepairableKeyframeFailure(code))
        && blockedShot && !usableSelectedAsset(blockedShot.id, "image")) {
        const nextBlocks = { ...currentKeyframeBlocks(state, pipelineShots(latest)),
          [blockedShot.id]: { ...keyframeBlock(blockedShot, ["IMAGE_SAFETY_REFUSED", "IMAGE_SAFETY_PRESENTATION_INVALID"].includes(code) ? IMAGE_SAFETY_CATEGORY : state.keyframeHardFailure?.category ?? code, message),
            ...(state.keyframeHardFailure?.shotId === blockedShot.id ? {
              repairEvidence: state.keyframeHardFailure.repairEvidence,
              candidateAssetId: state.keyframeHardFailure.repairEvidence?.sourceAssetId,
            } : {}),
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

    const contentRetry = ["ASSET_BRIEF_REVIEW_FAILED", "ASSET_IMAGE_REVIEW_FAILED", "KEYFRAME_IMAGE_REVIEW_FAILED",
      "CODEX_PROMPT_INVALID", "ASSET_BRIEF_INVALID", "PROMPT_INVALID"].includes(code);
    const contentRetryLimit = continuousRepairEnabled()
      ? Number.MAX_SAFE_INTEGER
      : code === "ASSET_IMAGE_REVIEW_FAILED"
        ? Math.max(0, assetImageAttemptLimit(targetId ? getAssetItem(targetId)?.dramaId : undefined) - 1)
        : MAX_TARGET_RETRIES;
    // Clearing an unknown failed image/video job would authorize another paid submission.
    // Only an explicit bounded content repair may create a new generation attempt.
    if (targetId && contentRetry && nextAttempts <= contentRetryLimit) {
      const nextState = clearActiveState(latest, {
        ...state,
        ...(code==="ASSET_IMAGE_REVIEW_FAILED" ? {
          assetPhases:{...state.assetPhases,[targetId]:"brief"},
          assetBriefFeedback:{...state.assetBriefFeedback,[targetId]:state.assetImageReviews?.[targetId]?.feedback??message},
        }:{}),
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
        message: `${label}处理失败，正在进行第 ${nextAttempts}/${contentRetryLimit} 次重试：${message}`,
        error: null,
      });
      return { did: true, pipelineId: latest.id, detail: `retry ${nextAttempts}/${contentRetryLimit}: ${code}` };
    }

    if (targetId && latest.stage === "prepare-assets" && code !== "PIPELINE_JOB_CANCELLED") {
      updatePipeline(latest, { status: "attention", state,
        message: `「${label}」资产准备停在原检查点，保留原任务和具体原因；新批准设定/候选出现后自动核对接续：${message}`,
        error: { code, message } });
      return { did: true, pipelineId: latest.id, detail: `asset preparation blocked: ${code}` };
    }
    const stageAttempts = (state.stageRetryAttempts?.[latest.stage] ?? 0) + 1;
    if (!targetId && contentRetry && (continuousRepairEnabled() || stageAttempts <= MAX_TARGET_RETRIES)) {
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
        message: `${STAGE_LABELS[latest.stage]}失败，正在进行第 ${stageAttempts}${continuousRepairEnabled() ? "" : `/${MAX_TARGET_RETRIES}`} 次重试：${message}`,
        error: null,
      });
      return { did: true, pipelineId: latest.id, detail: `stage retry ${stageAttempts}${continuousRepairEnabled() ? "" : `/${MAX_TARGET_RETRIES}`}: ${code}` };
    }

    updatePipeline(latest, {
      status: "attention",
      message: `${label} 已隔离在「${STAGE_LABELS[latest.stage]}」；原任务保留，不以跳过冒充完成，其他无依赖镜头可继续`,
      error: { code, message },
    });
    return { did: true, pipelineId: latest.id, detail: `${code}: ${message}` };
  } finally {
    const lane = pipelineLaneById.get(row.id);
    pipelineLaneById.delete(row.id);
    if (lane) pipelineLaneActive.set(lane, Math.max(0, (pipelineLaneActive.get(lane) ?? 1) - 1));
    for (const [itemId, owner] of pipelineAssetWorkOwners) if (owner === row.id) pipelineAssetWorkOwners.delete(itemId);
    if (row.parent_pipeline_id) aggregateShotPipelines(row.parent_pipeline_id);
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
    const readiness = shot ? schedulingRead(`video-ready:${shot.id}`, () => videoPromptReadiness(shot), () => videoReadDependencies(shot.id)) : undefined;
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

/** A persisted old content quarantine can outlive a review-policy upgrade. Reconnect
 * only the exact, still-current candidate whose versioned report requests evidence
 * review. This is not a general retry/reset, and never manufactures a passed QC. */
function legacyEvidenceRecovery(row: PipelineRow): { state: PipelineState; activeJobId: string | null } | undefined {
  if (!["running", "attention"].includes(row.status)
    || !["generate-keyframes", "generate-videos"].includes(row.stage) || row.active_job_id) return;
  const state = pipelineState(row), config = pipelineConfig(row);
  if (row.stage === "generate-videos" && row.status !== "attention") return; // Normal running preflight already retries in place.
  if (row.stage === "generate-keyframes" && !Object.keys(state.keyframeBlocks ?? {}).length && !state.keyframeHardFailure) return;
  if (config.autoReviewEnabled === false || !reviewProfileFor(config, true) || state.keyframeRemediationJob
    || state.assetDiscovery || state.assetRepair) return;
  const error = fromJson<{ code?: string }>(row.error_json, {});
  if (row.status === "attention" && !["KEYFRAME_REPAIR_REQUIRED", "KEYFRAME_REPEAT_HARD_GATE",
    "KEYFRAME_STRATEGY_CHANGE_REQUIRED", "KEYFRAME_CONTINUITY_BLOCKED"].includes(error.code ?? "")) return;
  for (const shot of pipelineShots(row)) {
    if (Object.values(state.skippedTasks ?? {}).some(task => task.targetId === shot.id)
      || state.propContinuityBlocks?.[shot.id] || usableSelectedAsset(shot.id, "video")) continue;
    const block = state.keyframeBlocks?.[shot.id];
    if (row.stage === "generate-keyframes" && !block?.candidateAssetId
      && !(state.keyframeHardFailure?.shotId === shot.id && state.keyframeHardFailure.repairEvidence?.sourceAssetId)) continue;
    const selected = selectedAssets(shot.id, "image");
    const assetId = row.stage === "generate-videos" ? selected?.id
      : block?.candidateAssetId ?? (state.keyframeHardFailure?.shotId === shot.id ? state.keyframeHardFailure.repairEvidence?.sourceAssetId : undefined);
    if (!assetId || (row.stage === "generate-keyframes" && selected)) continue;
    const signature = keyframeInputSignature(shot);
    if (row.stage === "generate-keyframes" && block && block.inputSignature !== signature) continue;
    const asset = getAsset(assetId), qc = getKeyframeImageQc(assetId);
    if (!asset || asset.kind !== "image" || asset.shotId !== shot.id || !existsSync(asset.path)
      || listRejections("shot", shot.id).some(rejection => !rejection.resolved && rejection.assetId === asset.id)
      || qc?.manualReview?.valid || (qc?.manualReview?.decision === "revoke" && qc.manualReview.signature === qc.reviewSignature)
      || qc?.error?.code !== REVIEW_EVIDENCE_REQUIRED
      || qc.report?.reviewContractVersion !== REVIEW_CONTRACT_VERSION
      || qc.report.continuitySignature !== qc.reviewSignature) continue;
    let sourceJobId: string | undefined;
    if (row.stage === "generate-keyframes") {
      // Never steal a newer/cancelled generation or discard an active replacement.
      const job = get<{ id: string; status: string; input_json: string; output_json: string }>(
        "SELECT id,status,input_json,output_json FROM jobs WHERE target_type='shot' AND target_id=? AND capability='image' ORDER BY created_at DESC,rowid DESC LIMIT 1", shot.id);
      const input = fromJson<Parameters<typeof keyframeGenerationInputStale>[0]>(job?.input_json, {});
      if (!job || job.status !== "succeeded" || fromJson<{ assetId?: string }>(job.output_json, {}).assetId !== asset.id
        || (asset.jobId && asset.jobId !== job.id)
        || keyframeGenerationInputStale(input, signature, listShotAssetRefs(shot.id).map(ref => ref.itemId))) continue;
      sourceJobId = job.id;
    }
    const next: PipelineState = { ...state, keyframeBlocks: { ...state.keyframeBlocks },
      activeAction: row.stage === "generate-keyframes" ? "keyframe-image" : "keyframe-preflight-review", activeTargetId: shot.id,
      keyframeEvidenceMigrations: { ...state.keyframeEvidenceMigrations, [shot.id]: { assetId, sourceJobId,
        inputSignature: signature, migratedAt: nowIso(), previousBlock: block,
        previousHardFailure: state.keyframeHardFailure?.shotId === shot.id ? state.keyframeHardFailure : undefined } } };
    delete next.keyframeBlocks![shot.id];
    if (next.keyframeHardFailure?.shotId === shot.id) delete next.keyframeHardFailure;
    delete next.blockedInputSignature;
    // Keep historical attempt counters and recovery records; reclassification alone
    // is not recovery success and cannot replenish content/payment budgets.
    const key = retryKeyFor(row.stage, next.activeAction!, shot.id);
    const issue = planRecoveryIssue({ key, runId: row.run_id, inputVersion: sourceJobId ?? qc.reviewSignature!,
      code: REVIEW_EVIDENCE_REQUIRED, message: qc.error.message, retryable: true });
    issue.attempts.technical = 0; // Reclassification is not an attempted model call.
    issue.nextCheckAt = nowIso();
    next.recoveryIssues = { ...next.recoveryIssues, [key]: issue }; next.activeRecoveryKey = key;
    return { state: next, activeJobId: sourceJobId ?? null };
  }
}

async function reconnectLegacyEvidenceReviews(yieldIfBusy: () => Promise<void> | undefined): Promise<void> {
  for (const parent of all<PipelineRow>(`SELECT * FROM episode_pipelines WHERE status IN ('running','attention')
    AND stage IN ('prepare-assets','write-keyframe-prompts','generate-keyframes','write-video-prompts','generate-videos')`)) {
    await yieldIfBusy();
    const live = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", parent.id);
    if (!live || live.run_id !== parent.run_id || live.status !== parent.status || live.state_json !== parent.state_json) continue;
    const children = shotRows(parent);
    for (const row of children.length ? children : [parent]) {
      if (pipelineLaneById.has(row.id) || (row.scope_shot_id && !shotResumeScopeAllows(pipelineState(parent), row.run_id, row.id))
        || row.run_id !== parent.run_id) continue;
      const input = mountedHistoryRepairInput(row);
      if (!input?.mountedHistory) continue;
      const state = pipelineState(row), pending = state.assetDiscovery!, execution = getJobExecution(row.active_job_id!)!;
      const request = mountedEvidenceAuditRequest(input, pending.proposal!);
      const created = createJob({ capability: "text", targetType: "shot", targetId: input.shotId,
        profileId: execution.job.profileId, request: { ...request, options: {
          ...request.options, pipelineOwner: execution.request.options?.pipelineOwner } },
        retryOfJobId: execution.job.id, idempotencyKey: `mounted-history-v4:${row.run_id}:${execution.job.id}:${input.mountedHistory.signature}` });
      if (!created.ok) continue;
      updatePipeline(row, { status: "running", activeJobId: created.job.id, error: null,
        state: { ...state, activeRecoveryKey: undefined,
          mountedEvidenceHistoryRecovery: { fromJobId: execution.job.id, toJobId: created.job.id,
            inputSignature: input.inputSignature, historySignature: input.mountedHistory.signature, upgradedAt: nowIso(),
            previousError: fromJson(row.error_json, {}) },
          assetDiscovery: { ...pending, input, invalidJobId: undefined, outputRepair: undefined } },
        message: "补入同场景前序已独立核验的出场证据，继续原镜头核验；原否决和次数保留，尚未批准身份或图片" });
      if (children.length && parent.status === "attention") updatePipeline(parent, { status: "running", error: null,
        message: "已接回遗漏前序出场证据的原镜头核验，其他检查点继续按原状态推进" });
    }
    const scoped = (children.length ? children : [parent]).filter(row =>
      ["running", "attention"].includes(row.status) && !pipelineLaneById.has(row.id)
      && (!row.scope_shot_id || shotResumeScopeAllows(pipelineState(parent), parent.run_id, row.id))
      && (row.status === "running" || ["ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED", "ASSET_DISCOVERY_JOB_MISSING", "ASSET_DISCOVERY_DECISION"]
        .includes(fromJson<{ code?: string }>(row.error_json, {}).code ?? ""))
      && (mountedScopeRepairJobId(row) || mountedInventoryRepairJobId(row) || mountedAdjacentRepairJobId(row)));
    if (scoped.length && children.length && parent.status === "attention") updatePipeline(parent,
      { status: "running", error: null, finishedAt: null, message: "原资产覆盖有效，自动修正补资产核验的扩大范围，随后继续原检查点" });
    for (const row of scoped) {
      const mixed=mountedInventoryRepairJobId(row),adjacent=mountedAdjacentRepairJobId(row),state=pipelineState(row);
      updatePipeline(row, { status: "running", error: null, finishedAt: null,
        activeJobId: mixed??adjacent??mountedScopeRepairJobId(row),
        state: { ...state, activeRecoveryKey: undefined, ...(mixed?{assetDiscoveryInventoryRecovery:{fromJobId:mixed,
          latestJobId:row.active_job_id??state.assetDiscovery!.invalidJobId,
          inputSignature:state.assetDiscovery!.input.inputSignature,blockedInputSignature:state.blockedInputSignature,reconnectedAt:nowIso()}}:{}) },
        message: adjacent?"原出场否决保留，补入同集紧邻原文后独立核验；未批准身份、图片或重置次数"
          :mixed?"原完整清点的挂载短称转独立核验；原报告与次数保留，尚未补挂或计为通过"
          :"名称核验返回原挂载范围；旧报告和修复次数保留，尚未计为核验通过" });
    }
    const repairs = (children.length ? children : [parent]).flatMap(row => {
      if (pipelineLaneById.has(row.id) || (row.scope_shot_id && !shotResumeScopeAllows(pipelineState(parent), row.run_id, row.id))) return [];
      const repair = legacyEvidenceRecovery(row);
      return repair ? [{ row, repair }] : [];
    });
    if (!repairs.length) continue;
    if (children.length && parent.status === "attention") updatePipeline(parent, { status: "running", error: null,
      message: "旧隔离记录要求复核证据，接回原候选审核；未放行质量门禁、未重新生成" });
    for (const { row, repair } of repairs) updatePipeline(row, { status: "running", ...repair, error: null,
      message: "旧内容隔离已转为原候选证据复核；保留原图、提示词和修复次数，不重复付费生图" });
  }
}

/** Reconsider machine dependency stops under the saved automatic production
 * intent. No explicit resume, new run, content budget reset or media retry is
 * needed to discover/prepare references; human pause/cancel and audit denials
 * remain outside this narrowly scoped migration. */
/** Retire only obsolete machine skips for dependencies/schema-incomplete briefs.
 * Archive the full original record and every retry ledger. Normal preparation,
 * visual QC and submitted-result recovery still decide the next actual work. */
async function reconnectLegacyDependencySkips(yieldIfBusy: () => Promise<void> | undefined): Promise<void> {
  const codes=new Set(["KEYFRAME_PREVIOUSLY_SKIPPED","VIDEO_PREVIOUSLY_SKIPPED","ASSET_PREPARATION_EXHAUSTED"]);
  for(const snapshot of all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status IN ('running','attention')")) {
    await yieldIfBusy();
    const parent=reloadPipeline(snapshot);
    if(!parent || parent.run_id!==snapshot.run_id || !["running","attention"].includes(parent.status)
      || pipelineConfig(parent).executionMode!=="end-to-end" || pipelineConfig(parent).runScope!=="production") continue;
    const children=shotRows(parent),rows=[parent,...children];
    for(const before of rows) {
      let row=reloadPipeline(before);
      if(!row || row.run_id!==parent.run_id || !["running","attention","completed"].includes(row.status)
        || pipelineLaneById.has(row.id)
        || (row.scope_shot_id && !shotResumeScopeAllows(pipelineState(parent),parent.run_id,row.id))) continue;
      const settled=resolvedLegacyDependencySkipState(row);
      if(settled){updatePipeline(row,{state:settled});row=reloadPipeline(row)!;}
      if(row.status==="completed" || row.active_job_id || !SHOT_WORK_STAGES.has(row.stage)) continue;
      const state=pipelineState(row),error=fromJson<{code?:string}>(row.error_json,{});
      if(state.keyframeHardFailure || state.keyframeRemediationJob || Object.keys(state.keyframeBlocks??{}).length
        || Object.keys(state.propContinuityBlocks??{}).length
        || (row.status==="attention" && !codes.has(error.code??""))) continue;
      const shots=pipelineShots(row).filter(shot=>!row.scope_shot_id || shot.id===row.scope_shot_id);
      const permitted=shots.filter(shot=>!hasInFlightKeyframeWork(shot.id) && !existingVideoJob(shot.id)
        && !submittedJimengJobWithoutVideo(shot.id) && (!children.length || children.some(child=>
          child.scope_shot_id===shot.id && child.run_id===parent.run_id
          && !["paused","cancelled"].includes(child.status) && shotResumeScopeAllows(pipelineState(parent),parent.run_id,child.id))));
      const refs=permitted.flatMap(shot=>listShotAssetRefs(shot.id));
      const validRef=(id:string)=>{const item=getAssetItem(id);return item && item.status!=="archived"
        && (!item.dramaId || item.dramaId===getEpisode(row.episode_id)?.dramaId);};
      const recoveries={...state.legacyDependencySkipRecoveries},skipped={...state.skippedTasks};
      let changed=false;
      for(const [key,record] of Object.entries(skipped)) {
        const asset=record.stage==="prepare-assets" && record.action==="asset-brief" && record.code==="ASSET_BRIEF_INCOMPLETE"
          && refs.some(ref=>ref.itemId===record.targetId) && validRef(record.targetId);
        const shot=permitted.find(shot=>shot.id===record.targetId);
        const dependency=record.stage==="generate-keyframes" && record.action==="keyframe-image" && record.code==="ASSET_REF_NOT_READY"
          && shot && listShotAssetRefs(shot.id).length>0 && listShotAssetRefs(shot.id).every(ref=>validRef(ref.itemId));
        if(!asset && !dependency) continue;
        if(recoveries[key] && (recoveries[key].runId!==row.run_id || toJson(recoveries[key].original)!==toJson(record))) continue;
        recoveries[key]??={original:record,runId:row.run_id,recoveredAt:nowIso()};delete skipped[key];changed=true;
      }
      if(!changed) continue;
      const next:PipelineState={...state,skippedTasks:skipped,legacyDependencySkipRecoveries:recoveries,
        partialCompletion:Boolean(Object.keys(skipped).length || Object.keys(state.keyframeBlocks??{}).length
          || Object.keys(state.propContinuityBlocks??{}).length)};
      next.recoveryIssues=Object.fromEntries(Object.entries(state.recoveryIssues??{}).map(([key,issue])=>[key,
        issue.runId===row.run_id && issue.status==="needs_decision" && codes.has(issue.code)
          ? {...issue,category:"dependency" as const,action:"prepare-dependency" as const,status:"waiting_dependency" as const,nextCheckAt:nowIso()}
          : issue]));
      const wake=row.status==="attention" && codes.has(error.code??"");
      updatePipeline(row,{state:next,...(wake?{status:"running" as const,error:null,finishedAt:null}:{}),
        message:"旧版机器依赖跳过已接回原检查点；原记录和次数留存，按实际资产与质检结果继续，不把跳过算作完成"});
    }
  }
}

function resolvedLegacyDependencySkipState(row:PipelineRow):PipelineState|undefined {
  const state=pipelineState(row),history=Object.values(state.legacyDependencySkipRecoveries??{}).filter(r=>r.runId===row.run_id);
  if(!history.length) return;
  const migratedAt=Math.max(...history.map(r=>Date.parse(r.recoveredAt)));
  const shots=pipelineShots(row);
  const ready=(code:string)=>code==="ASSET_PREPARATION_EXHAUSTED"
    ? shots.every(shot=>listShotAssetRefs(shot.id).every(ref=>ref.ready&&ref.resolvedPath&&existsSync(ref.resolvedPath)))
    : code==="KEYFRAME_PREVIOUSLY_SKIPPED"
      ? shots.every(shot=>usableSelectedAsset(shot.id,"image")||usableSelectedAsset(shot.id,"video"))
      : code==="VIDEO_PREVIOUSLY_SKIPPED" && shots.every(shot=>usableSelectedAsset(shot.id,"video"));
  let changed=false;
  const recoveryIssues=Object.fromEntries(Object.entries(state.recoveryIssues??{}).map(([key,issue])=>{
    if(issue.runId!==row.run_id || issue.status!=="waiting_dependency" || Date.parse(issue.updatedAt)>migratedAt || !ready(issue.code)) return [key,issue];
    changed=true;return [key,{...issue,status:"resolved" as const,resolvedAt:nowIso(),nextCheckAt:undefined,
      resolutionEvidence:issue.code==="ASSET_PREPARATION_EXHAUSTED"?"approved-asset-present" as const:"original-result-recovered" as const}];
  }));
  return changed?{...state,recoveryIssues}:undefined;
}

async function reconnectAutomaticDependencies(yieldIfBusy: () => Promise<void> | undefined): Promise<void> {
  for (const snapshot of all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status IN ('running','attention')")) {
    await yieldIfBusy();
    const parent = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE id=?", snapshot.id);
    if (!parent || parent.run_id !== snapshot.run_id || !["running", "attention"].includes(parent.status)
      || pipelineConfig(parent).executionMode !== "end-to-end" || pipelineConfig(parent).runScope !== "production") continue;
    const children = shotRows(parent);
    const repairs = (children.length ? children : [parent]).filter(row => {
      const error = fromJson<{ code?: string }>(row.error_json, {});
      if (row.status !== "attention" || row.active_job_id || pipelineLaneById.has(row.id)
        || !["KEYFRAME_ASSET_COVERAGE_BLOCKED", "PROP_STORY_INTRODUCTION_UNCONFIRMED"].includes(error.code ?? "")
        || !["prepare-assets", "write-keyframe-prompts", "generate-keyframes", "write-video-prompts", "generate-videos"].includes(row.stage)
        || (row.scope_shot_id && !shotResumeScopeAllows(pipelineState(parent), parent.run_id, row.id))) return false;
      const state = pipelineState(row);
      if (state.assetDiscovery || state.keyframeHardFailure || state.keyframeRemediationJob) return false;
      return pipelineShots(row).some(shot => !usableSelectedAsset(shot.id, "video")
        && !hasInFlightKeyframeWork(shot.id) && !existingVideoJob(shot.id) && !submittedJimengJobWithoutVideo(shot.id)
        && !skippedTargetIds(state).has(shot.id) && ["prepare", "inventory"].includes(mountedDependencyAction(shot)));
    });
    if (!repairs.length) continue;
    if (children.length && parent.status === "attention") updatePipeline(parent, { status: "running", error: null,
      finishedAt: null, message: "自动模式正在核验并补齐资产依赖，补齐后按各镜原检查点继续" });
    for (const row of repairs) {
      const state = { ...pipelineState(row) };
      delete state.blockedInputSignature; delete state.activeRecoveryKey;
      state.recoveryIssues = Object.fromEntries(Object.entries(state.recoveryIssues ?? {}).map(([key, issue]) => [key,
        issue.runId === row.run_id && issue.status === "needs_decision"
          && ["KEYFRAME_ASSET_COVERAGE_BLOCKED", "PROP_STORY_INTRODUCTION_UNCONFIRMED"].includes(issue.code)
          ? { ...issue, category: "dependency", action: "prepare-dependency", status: "waiting_dependency", nextCheckAt: nowIso() }
          : issue]));
      updatePipeline(row, { status: "running", state, error: null, finishedAt: null,
        message: "缺失资产进入自动出场核验与准备；保留原素材和修复次数，补齐后继续原检查点" });
    }
  }
}

/** Recover existing passed candidates before waking an obsolete image checkpoint.
 * Only unattended production can replace a failed selection; never resume a
 * user's pause/cancellation or detach running/submitted work. */
async function reconcilePassedKeyframeSelections(yieldIfBusy: () => Promise<void> | undefined): Promise<void> {
  for (const parent of all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status IN ('running','attention')")) {
    const config = pipelineConfig(parent);
    if (config.executionMode !== "end-to-end" || config.runScope !== "production" || config.autoReviewEnabled === false) continue;
    const children = shotRows(parent);
    for (const row of children.length ? children : [parent]) {
      await yieldIfBusy();
      if (!["running", "attention"].includes(row.status) || row.run_id !== parent.run_id || pipelineLaneById.has(row.id)
        || !["generate-keyframes", "generate-videos"].includes(row.stage)
        || (children.length && !shotResumeScopeAllows(pipelineState(parent), parent.run_id, row.id))) continue;
      const state = pipelineState(row), pending = state.assetDiscovery;
      if (state.assetRepair || state.keyframeRemediationJob || pending?.proposal || pending?.reconciliation || pending?.appearance
        || pending?.input.formal) continue;
      const active = row.active_job_id ? getJobExecution(row.active_job_id) : undefined;
      if (row.active_job_id && (!active || ["queued", "running", "cancelled"].includes(active.job.status)
        || active.job.capability === "video")) continue;
      for (const shot of pipelineShots(row)) {
        if (state.propContinuityBlocks?.[shot.id] || requiresAssetCorrection(state.keyframeBlocks?.[shot.id]?.repairEvidence)
          || Object.values(state.skippedTasks ?? {}).some(task => task.targetId === shot.id)
          || usableSelectedAsset(shot.id, "video") || hasInFlightKeyframeWork(shot.id) || existingVideoJob(shot.id)
          || submittedJimengJobWithoutVideo(shot.id)) continue;
        const replacement = passedKeyframeReplacement(shot.id), previous = selectedAssets(shot.id, "image");
        if (!replacement || !previous || !selectAsset(shot.id, replacement.id)) continue;
        const next = { ...state }; delete next.blockedInputSignature; delete next.activeRecoveryKey;
        updatePipeline(row, { status: "running", error: null, state: { ...next, keyframeSelectionRecoveries: { ...state.keyframeSelectionRecoveries,
          [replacement.id]: { previousAssetId: previous.id, assetId: replacement.id, recoveredAt: nowIso(),
            originalJobId: row.active_job_id, previousError: fromJson(row.error_json, null) } } },
          message: `${shot.code} 已采用当前分镜质检通过的现有候选 ${replacement.id}，替换失败优选；原报告与修复次数保留，没有重复生图` });
        if (children.length && parent.status === "attention") updatePipeline(parent, { status: "running", error: null,
          message: "已有有效质检候选已恢复优选，继续原单镜检查点；其余阻断仍隔离" });
        break;
      }
    }
  }
}

async function reconcileScopedDependencyResolutions(yieldIfBusy: () => Promise<void> | undefined): Promise<void> {
  for (const parent of all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status IN ('running','attention')")) {
    if (pipelineConfig(parent).executionMode !== "end-to-end" || pipelineConfig(parent).runScope !== "production") continue;
    for (const snapshot of shotRows(parent)) {
      await yieldIfBusy();
      const row = get<PipelineRow>("SELECT * FROM episode_shot_pipelines WHERE id=?", snapshot.id);
      if (!row || row.run_id !== parent.run_id || !["running", "completed", "attention"].includes(row.status)
        || pipelineLaneById.has(row.id) || !shotResumeScopeAllows(pipelineState(parent), parent.run_id, row.id)) continue;
      const state = resolvedMountedScopeState(row);
      if (state) updatePipeline(row, { state }, parent.status);
    }
  }
}

const recoverySweep = createRecoveryRecheck();
export async function tickEpisodePipelines(baseUrl: string, options: PipelineTickOptions = {}): Promise<{ did: boolean; pipelineId?: string; detail?: string }> {
  return measureBackground("episode-pipeline", () => withReadContext(() => tickEpisodePipelinesWork(baseUrl, options)));
}

async function tickEpisodePipelinesWork(baseUrl: string, options: PipelineTickOptions): Promise<{ did: boolean; pipelineId?: string; detail?: string }> {
  const yieldIfBusy = schedulingYield();
  const recoveryVersion = recoveryInputVersion(db);
  if (recoverySweep.needed("passive-recovery", recoveryVersion)) {
  // Adopt only our prior dependency failure. Human pause/cancel, unrelated
  // attention and exhausted source rounds retain their original decisions.
  for (const parent of all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status IN ('running','attention')")) {
    for (const child of shotRows(parent)) {
      await yieldIfBusy();
      if (!['running', 'attention'].includes(child.status) || pipelineLaneById.has(child.id)
        || !shotResumeScopeAllows(pipelineState(parent), parent.run_id, child.id)
        || child.status === 'attention' && fromJson<{ code?: string }>(child.error_json, {}).code !== 'KEYFRAME_DEPENDENCY_REVIEW_BLOCKED') continue;
      const dependency = completedKeyframeDependency(child, true);
      if (dependency) repairCompletedKeyframeDependency(child, dependency);
    }
    await yieldIfBusy();
  }
  reconcileDeliveredPipelineBatch(id => pipelineLaneById.has(id));
  // 发布前已转入待处理/暂停的流水线也可清理已完成正文的旧误跳过。
  // 只修正可验证的状态，不改变运行状态，不复活取消任务或人工驳回视频。
  for (const row of all<PipelineRow>(`SELECT * FROM episode_pipelines
    WHERE status IN ('running','attention','paused') AND state_json LIKE '%write-video-prompts%'`)) {
    reconcileCompletedVideoPromptState(row);
    await yieldIfBusy();
  }
   measureSyncWork("pipeline:video-attention", recoverVideoAttention);
   measureSyncWork("pipeline:assembly-qc-attention", reconcileAssemblyQcAttention);
   measureSyncWork("pipeline:subtitle-retry-attention", reconcileSubtitleRetryAttention);
   await measureBackground("pipeline-phase:legacy-dependencies", () => reconnectLegacyDependencySkips(yieldIfBusy));
   await measureBackground("pipeline-phase:legacy-evidence", () => reconnectLegacyEvidenceReviews(yieldIfBusy));
   await measureBackground("pipeline-phase:strategy-context", () => reconnectStrategyContext(yieldIfBusy));
   await measureBackground("pipeline-phase:automatic-dependencies", () => reconnectAutomaticDependencies(yieldIfBusy));
  for (const planning of all<{ episode_id: string }>("SELECT episode_id FROM episode_pipelines WHERE status IN ('running','attention') AND stage IN ('resplit','mount-assets')")) {
    await yieldIfBusy();
    reconcileAutomaticPlanningContinuations(planning.episode_id);
  }
   await measureBackground("pipeline-phase:image-limits", () => reconcileImageLimitChanges(yieldIfBusy));
   await measureBackground("pipeline-phase:removed-text-plan-limits", () => reconnectRemovedTextPlanLimits(yieldIfBusy));
   await measureBackground("pipeline-phase:remaining-keyframe-attempts", () => reconnectRemainingKeyframeAttempts(yieldIfBusy));
   await measureBackground("pipeline-phase:identity-decisions", () => reconnectSavedIdentityDecisions(yieldIfBusy));
   await measureBackground("pipeline-phase:asset-preparation", () => reconnectAssetPreparationBranches(yieldIfBusy));
   await measureBackground("pipeline-phase:failed-video-keyframes", () => reconnectFailedVideoKeyframes(yieldIfBusy));
   await measureBackground("pipeline-phase:scoped-dependencies", () => reconcileScopedDependencyResolutions(yieldIfBusy));
   await measureBackground("pipeline-phase:manual-keyframe-candidates", () => reconcileManualKeyframeContinuations(yieldIfBusy));
   await measureBackground("pipeline-phase:passed-keyframes", () => reconcilePassedKeyframeSelections(yieldIfBusy));
   await measureBackground("pipeline-phase:changed-technical-discoveries", () => reconnectChangedTechnicalDiscoveries(yieldIfBusy));
   await measureBackground("pipeline-phase:continuations", () => reconcileAutomaticShotContinuationsBatch(yieldIfBusy));
  recoverySweep.settled("passive-recovery", recoveryVersion, recoveryInputVersion(db));
  }
  const rows = all<PipelineRow>(
    "SELECT * FROM episode_pipelines WHERE status='running' ORDER BY updated_at ASC",
  );
  const candidates: PipelineRow[] = [];
  for (const snapshot of rows) {
    const latest = reloadPipeline(snapshot);
    if (!latest || latest.status !== "running" || latest.run_id !== snapshot.run_id) continue;
    const parent = reconcileCompletedVideoPromptState(latest);
    if (pipelineConfig(parent).runScope !== "assembly" && SHOT_WORK_STAGES.has(parent.stage)
      && !pipelineState(parent).directorRegeneration) {
      synchronizeShotPipelines(parent);
      const fresh = aggregateShotPipelines(parent.id);
      if (!fresh || fresh.status !== "running") continue;
      if (!SHOT_WORK_STAGES.has(fresh.stage)) candidates.push(fresh);
      else {
        observePipelineExecution(fresh, { hint: "child-work" });
        const children = shotRows(fresh);
        for (const child of children) if (child.status !== "running") observePipelineExecution(child);
        candidates.push(...children.filter((child) => child.status === "running"
          && shotResumeScopeAllows(pipelineState(fresh), fresh.run_id, child.id)));
      }
    } else candidates.push(parent);
    await yieldIfBusy();
  }
  const scheduled = fairShotOrder(candidates.map((row) => ({ ...row, dramaId: getEpisode(row.episode_id)?.dramaId ?? "",
    episodeId: row.episode_id, updatedAt: row.updated_at })));
  // One shared asset workflow has one active checkpoint owner. Other referencing shots
  // continue after approval; independent assets/episodes remain schedulable.
  const persistedAssetOwners = new Map<string, string>();
  for (const child of all<PipelineRow>(`SELECT c.* FROM episode_shot_pipelines c JOIN episode_pipelines p ON p.id=c.parent_pipeline_id
    WHERE p.status='running' AND p.run_id=c.run_id AND c.status='running' AND c.stage='prepare-assets'
      AND c.active_job_id IS NOT NULL ORDER BY c.started_at,c.id`)) {
    const target = pipelineState(child).activeTargetId;
    if (target && getAssetItem(target)) persistedAssetOwners.set(target, persistedAssetOwners.get(target) ?? child.id);
  }
  const started: string[] = [];
  for (const snapshot of scheduled) {
    await yieldIfBusy();
    const latest = reloadPipeline(snapshot);
    if (!latest || latest.status !== "running" || latest.run_id !== snapshot.run_id) continue;
    let row = reconcileCompletedVideoPromptState(latest);
    observePipelineExecution(row, { hint: pipelineLaneById.has(row.id) ? "executing" : "scheduler" });
    if (pipelineLaneById.has(row.id)) continue;
    row = reconcileAvailableCheckpointEvidence(row);
    if (row.scope_shot_id) {
      const state = pipelineState(row);
      const recovery = state.activeRecoveryKey ? state.recoveryIssues?.[state.activeRecoveryKey] : undefined;
      if (recovery && !recoveryDue(recovery, row.run_id)) continue;
      const dependency = row.stage === "generate-keyframes" && !row.active_job_id
        ? shotDependencyWait(row.stage, withReadContext(() => sceneRelation(row.scope_shot_id!)), false) : undefined;
      if (dependency) {
        if (JSON.stringify(state.dependencyWait) !== JSON.stringify(dependency)) updatePipeline(row, {
          state: { ...state, dependencyWait: dependency }, message: `等待前镜 Last：${dependency.reason}；本镜未失败，不占用生成通道` });
        // An upstream video may already be complete while its selected image QC
        // has expired. It has no ordinary worker left; the waiting child owns
        // the original-image reinspection (and normal technical backoff).
        if (!completedKeyframeDependency(row)) continue;
      }
      if (state.dependencyWait) {
        delete state.dependencyWait;
        state.recoveryIssues = Object.fromEntries(Object.entries(state.recoveryIssues ?? {}).map(([key, issue]) => [key,
          issue.code === "KEYFRAME_DEPENDENCY_REVIEW_BLOCKED" && issue.status === "waiting_dependency"
            ? { ...issue, status: "resolved", resolvedAt: nowIso(), nextCheckAt: undefined,
              resolutionEvidence: "current-candidate-reconnected" } : issue]));
        updatePipeline(row, { state });
      }
    }
    const lane = pipelineLaneForStage(row.stage);
    const active = pipelineLaneActive.get(lane) ?? 0;
    if (active >= pipelineLaneLimit(lane)) continue;
    if (row.scope_shot_id && row.stage === "prepare-assets") {
      const state = pipelineState(row);
      const roots=state.independentAssetPreparation?[getAssetItem(state.independentAssetPreparation.itemId)].filter((item):item is NonNullable<typeof item>=>Boolean(item))
        :uniqueReferencedItems(row.episode_id,new Set([row.scope_shot_id]));
      const pending=assetPreparationOrder(roots).items.filter(item=>!approvedAssetItemReady(item));
      const itemId = row.active_job_id && state.activeTargetId && getAssetItem(state.activeTargetId) ? state.activeTargetId : pending[0]?.id;
      if (itemId) {
        const owner = pipelineAssetWorkOwners.get(itemId) ?? persistedAssetOwners.get(itemId);
        if (owner && owner !== row.id) continue;
        pipelineAssetWorkOwners.set(itemId, row.id);
      }
    }
    pipelineLaneActive.set(lane, active + 1);
    pipelineLaneById.set(row.id, lane);
    started.push(row.id);
    void measureBackground("shot-checkpoint", () => withReadContext(() => tickOnePipeline(baseUrl, row, options)));
  }

  // 提示词修正恢复独立执行，不能阻塞其它剧集的调度。
  if (!promptRecoveryInFlight) {
    promptRecoveryInFlight = true;
    void measureBackground("prompt-recovery", () => withReadContext(() => recoverPromptAttention(baseUrl))).then((recovered) => {
      if (!recovered || pipelineLaneById.has(recovered.id)) return;
      const lane = pipelineLaneForStage(recovered.stage);
      const active = pipelineLaneActive.get(lane) ?? 0;
      if (active >= pipelineLaneLimit(lane)) return;
      pipelineLaneActive.set(lane, active + 1);
      pipelineLaneById.set(recovered.id, lane);
      void measureBackground("shot-checkpoint", () => withReadContext(() => tickOnePipeline(baseUrl, recovered, options)));
    }).catch(() => {}).finally(() => {
      promptRecoveryInFlight = false;
    });
  }

  return {
    did: started.length > 0,
    pipelineId: started[0],
    detail: started.length > 0
      ? `已启动 ${started.length} 个独立检查点（按剧/集公平分配通道）`
      : rows.length > 0 ? "相关流水线通道已满载或正在执行" : "没有运行中的剧集流水线",
  };
}

export function listRunningEpisodePipelines() {
  return all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status='running' ORDER BY updated_at ASC")
    .map((row) => getEpisodePipeline(row.episode_id));
}
/** 人工接受当前关键帧提示词：清除阻断、补足关键帧轮次预算，并恢复自动推进。 */
export function acceptKeyframeBlock(episodeId: string, shotId: string) {
  const parent = get<PipelineRow>("SELECT * FROM episode_pipelines WHERE episode_id=?", episodeId);
  if (!parent) throw new Error("EPISODE_PIPELINE_NOT_FOUND：这一集没有自动化流水线");
  const state = pipelineState(parent);
  if (!state.keyframeBlocks?.[shotId]) throw new Error("KEYFRAME_BLOCK_NOT_FOUND：该分镜没有待修复的关键帧阻断");
  const shot = getShot(shotId);
  const code = shot?.code ?? shotId;

  const nextBlocks = { ...(state.keyframeBlocks ?? {}) };
  delete nextBlocks[shotId];
  const nextAttempts = { ...(state.keyframeRemediationAttempts ?? {}) };
  delete nextAttempts[shotId];
  let nextState: PipelineState = { ...state, keyframeBlocks: nextBlocks, keyframeRemediationAttempts: nextAttempts,
    keyframeRemediationJob: state.keyframeRemediationJob?.shotId === shotId ? undefined : state.keyframeRemediationJob,
    keyframeHardFailure: state.keyframeHardFailure?.shotId === shotId ? undefined : state.keyframeHardFailure };
  const round = currentKeyframeRound(nextState, shotId);
  if (shot && (!round || keyframeImageAttempts(round) >= keyframeImageLimit(round))) {
    nextState = withKeyframeRound(nextState, shotId, newKeyframeRound(newId("kround"), nowIso(),
      nextState.keyframeRemediationAttempts?.[shotId]?.attempts ?? 0, imageAttemptLimitForShot(shotId)));
  }
  updatePipeline(parent, { status: "running", stage: "generate-keyframes", activeJobId: null,
    state: nextState, error: null, finishedAt: null,
    message: `${code} 已接受当前关键帧提示词，跳过自动重规划，继续生成关键帧` });

  for (const child of all<PipelineRow>(
    "SELECT * FROM episode_shot_pipelines WHERE parent_pipeline_id=? AND scope_shot_id=?", parent.id, shotId)) {
    const childState = pipelineState(child);
    const childBlocks = { ...(childState.keyframeBlocks ?? {}) };
    delete childBlocks[shotId];
    const childAttempts = { ...(childState.keyframeRemediationAttempts ?? {}) };
    delete childAttempts[shotId];
    updatePipeline(child, { status: "running", stage: "generate-keyframes", activeJobId: null, error: null,
      state: { ...childState, keyframeBlocks: childBlocks, keyframeRemediationAttempts: childAttempts,
        keyframeRemediationJob: childState.keyframeRemediationJob?.shotId === shotId ? undefined : childState.keyframeRemediationJob,
        keyframeHardFailure: childState.keyframeHardFailure?.shotId === shotId ? undefined : childState.keyframeHardFailure },
      message: `${code} 已接受当前提示词，继续生成关键帧` });
  }
  return getEpisodePipeline(episodeId);
}
