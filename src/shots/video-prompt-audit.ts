import { all, run, toJson, withReadContext } from "../db.ts";
import { PENDING_VIDEO_AUDIT_PREDICATE } from "../performance/input-revision.ts";
import { sha256Hex } from "../providers/adapters/shared.ts";
import { getShot } from "../domain.ts";
import { cancelQueuedJob, createJob, getJobExecution, type PublicJob } from "../engine/runner.ts";
import { jobBusinessOwnerDisposition, withJobBusinessOwner, type JobBusinessOwner } from "../engine/job-business-owner.ts";
import { getProfile } from "../providers/registry.ts";
import type { ProviderProfile } from "../providers/types.ts";
import { autoReviewRequest, parseAutoReview, type AutoReviewResult } from "../workflow/auto-review.ts";
import { planShotReferences } from "./reference-plan.ts";
import { safetyPresentationGuard } from "./image-safety-adaptation.ts";
import { REVIEW_CONTRACT_VERSION, needsEvidenceReview, type ReviewFinding } from "../workflow/review-rules.ts";
import { videoFeedbackContext, videoSourceSignature, videoStory } from "./video-prompt-contract.ts";
import { isTransientTechnicalFailure } from "../pipeline/recovery-policy.ts";
import { sceneBackgroundPrompt } from "./scene-background.ts";

// 正文边界改变后重审原候选，不沿用由旧系统风格追加导致的否决。
const AUDIT_VERSION = 3;
const MAX_TECHNICAL_RETRIES = 2;
type AuditState = {
  version: number; key: string; jobId?: string; attempt: number; round: number;
  prompt: string; profileId: string; review?: AutoReviewResult;
  evidenceFollowup?: ReviewFinding[];
};
export type VideoPromptAuditTask =
  | { status: "pending"; job: PublicJob; note: string }
  | { status: "completed"; review: AutoReviewResult };

function stateOf(job: PublicJob): AuditState | undefined {
  return (job.output as { meta?: { videoPromptAudit?: AuditState } } | null)?.meta?.videoPromptAudit;
}
function auditKey(shot: NonNullable<ReturnType<typeof getShot>>, prompt: string, profile: ProviderProfile,
  sourceOptions?: { videoPromptModel?: string; videoReferenceManifest?: string }): string {
  return sha256Hex(toJson({ version: AUDIT_VERSION,
    source: videoSourceSignature(shot, sourceOptions?.videoPromptModel, sourceOptions?.videoReferenceManifest),
    prompt, profileId: profile.id, adapter: profile.adapter, config: profile.config }));
}

/** Read an already persisted pass only. Never settle, retry or create an audit from a page read. */
export function readPassedVideoPromptAudit(parentId: string, shotId: string, prompt: string, profileId: string): AutoReviewResult | undefined {
  const parent = getJobExecution(parentId), shot = getShot(shotId), profile = getProfile(profileId);
  if (!parent || parent.job.status !== "succeeded" || parent.job.targetId !== shotId || !shot || profile?.capability !== "text") return;
  const state = stateOf(parent.job);
  if (!state || state.version !== AUDIT_VERSION || state.review?.status !== "pass" || state.profileId !== profileId
    || state.key !== auditKey(shot, prompt, profile, parent.request.options)) return;
  const child = state.jobId ? getJobExecution(state.jobId) : undefined;
  if (child?.job.status !== "succeeded" || child.job.targetId !== shotId
    || child.request.options?.taskRole !== "video-prompt-audit"
    || child.request.options.videoPromptAuditParentJobId !== parentId) return;
  if (child.job.output?.kind !== "text") return;
  const review = parseAutoReview(child.job.output.text ?? "", child.job.profileLabel,
    child.request.options?.reviewContractVersion === REVIEW_CONTRACT_VERSION
      ? { kind: "video-prompt", imageCount: child.request.referenceImages?.length ?? 0 } : undefined);
  if (review.status !== "pass" || toJson(review) !== toJson(state.review)) return;
  return state.review;
}
function persist(parentId: string, state: AuditState): void {
  const parent = getJobExecution(parentId);
  if (!parent) return;
  const output = parent.job.output as (NonNullable<PublicJob["output"]> & { meta?: Record<string, unknown> });
  run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ ...output,
    meta: { ...output?.meta, videoPromptAudit: state } }), parentId);
}
function unavailable(code: string, message: string, retryable = false): AutoReviewResult {
  return { status: "skipped", score: 0, issues: [message], feedback: "",
    skippedReason: "自动审核调用失败：" + message, errorCode: code, retryable };
}

/** Retire obsolete bookkeeping, preserving both the writer and the audit's actual execution history. */
function retirePendingAudit(parentId: string, shotId: string, state: AuditState, code: string, message: string): void {
  const child = state.jobId ? getJobExecution(state.jobId) : undefined;
  if (child?.job.capability === "text" && child.job.targetType === "shot" && child.job.targetId === shotId &&
      child.request.options?.taskRole === "video-prompt-audit" && child.request.options.videoPromptAuditParentJobId === parentId) {
    // The runner conditionally cancels queued work only. A live execution keeps its lease until it actually exits.
    cancelQueuedJob(child.job.id);
  }
  persist(parentId, { ...state, review: { ...unavailable(code, message), skippedReason: message } });
}

/**
 * 审核是独立持久化文字任务；HTTP 轮询不再长时间等待模型。
 * 技术重试只复用同一候选与证据，不占用内容改写预算，也不创建图片/视频任务。
 */
export function videoPromptAuditTask(parentId: string, shotId: string, prompt: string, profileId: string,
  options: { restart?: boolean } = {}): VideoPromptAuditTask {
  const parent = getJobExecution(parentId), shot = getShot(shotId), profile = getProfile(profileId);
  if (!parent || parent.job.targetId !== shotId || !shot || !profile || profile.capability !== "text") {
    return { status: "completed", review: unavailable("AUDIT_INPUT_MISSING", "审核任务、分镜或文本组合不存在") };
  }
  const sourceOptions = parent.request.options as { videoPromptModel?: string; videoReferenceManifest?: string } | undefined;
  const key = auditKey(shot, prompt, profile, sourceOptions);
  const previous = stateOf(parent.job);
  let state: AuditState = previous?.version === AUDIT_VERSION && previous.key === key
    ? previous : { version: AUDIT_VERSION, key, attempt: 0, round: 0, prompt, profileId };
  if (options.restart && state.review?.status === "skipped") {
    state = { version: AUDIT_VERSION, key, attempt: 0, round: state.round + 1, prompt, profileId,
      evidenceFollowup: needsEvidenceReview(state.review.findings) ? state.review.findings : state.evidenceFollowup };
  }
  if (state.review) return { status: "completed", review: state.review };
  const auditExecution = state.jobId ? getJobExecution(state.jobId) : undefined;
  const audit = auditExecution?.job;
  if (audit?.status === "queued" || audit?.status === "running") {
    return { status: "pending", job: audit,
      note: `视频提示词已写好；独立审核${audit.status === "queued" ? "排队中" : "执行中"}${state.attempt ? `（技术重试 ${state.attempt}/${MAX_TECHNICAL_RETRIES}）` : ""}。刷新或离开页面不会重写候选，不会提交视频。` };
  }
  if (audit) {
    const review = audit.status === "succeeded" && audit.output?.kind === "text"
      ? parseAutoReview(audit.output.text ?? "", audit.profileLabel,
        auditExecution?.request.options?.reviewContractVersion === REVIEW_CONTRACT_VERSION
          ? { kind: "video-prompt", imageCount: auditExecution.request.referenceImages?.length ?? 0 } : undefined)
      : unavailable(audit.error?.code ?? "AUDIT_CANCELLED", audit.error?.message ?? "审核任务已取消",
        isTransientTechnicalFailure(audit.error?.code ?? "", audit.error?.retryable));
    if (review.status !== "skipped" || !review.retryable || state.attempt >= MAX_TECHNICAL_RETRIES) {
      state.review = review.status === "skipped" ? { ...review,
        skippedReason: `${review.skippedReason}；候选已保留，未放行生视频。可“仅重试审核”，无需重新生成提示词。` } : review;
      persist(parentId, state);
      return { status: "completed", review: state.review };
    }
    state = { ...state, attempt: state.attempt + 1, jobId: undefined,
      evidenceFollowup: needsEvidenceReview(review.findings) ? review.findings : state.evidenceFollowup };
  }
  const refs = planShotReferences(shotId, "video");
  const request = autoReviewRequest({
    kind: "video-prompt", profileId,
    evidenceFollowup: state.evidenceFollowup,
    content: toJson({ story: videoStory(shot), prompt, feedback: videoFeedbackContext(shot),
      references: refs.references.map(({ title, role }) => ({ title, role })) }),
    imagePaths: profile.adapter === "codex-agent" || profile.adapter === "antigravity-agent"
      ? [...new Set(refs.references.flatMap((ref) => ref.path ? [ref.path] : []))] : undefined,
    rubric: [
      sceneBackgroundPrompt("video"),
      "视频正文独立简洁，只写动作、运镜、完整逐字对白及原始时段。",
      "2–4个自然因果阶段连续覆盖时长，四格仅表示先后视觉状态，不要求等分；不改变确认分镜的机位与切换。",
      "已确认分镜和优选图优先于审核建议；feedback也必须遵守原起幅、机位和切换，不得建议先建立全景再切近景等未经确认的新切镜。",
      "人物身份、服装、场景和道具须连续，不得串用或新增剧情、人物、物件。附件与图号由系统另配，不要求重复外貌和资产属性。",
      "有效视频问题须转成可执行指令融入正文，不可只附审核投诉。不得引用生图提示词或其修正历史。",
      "没有图像证据时不猜测像素；不得因省略外貌或附件清单误判不合格。",
      safetyPresentationGuard(shot),
    ].join("\n"),
  });
  const queued = createJob({ capability: "text", targetType: "shot", targetId: shotId, profileId,
    idempotencyKey: `video-prompt-audit:${parentId}:${key}:${state.round}:${state.attempt}`,
    retryOfJobId: parentId,
    request: { ...request, options: { ...request.options, taskRole: "video-prompt-audit", promptTarget: "video",
      videoPromptAuditParentJobId: parentId, videoPromptAuditAttempt: state.attempt } } });
  if (!queued.ok) {
    state.review = unavailable(queued.error.code, queued.error.message);
    persist(parentId, state);
    return { status: "completed", review: state.review };
  }
  state.jobId = queued.job.id;
  persist(parentId, state);
  return { status: "pending", job: queued.job,
    note: `视频提示词已写好，已排队独立审核${state.attempt ? `（技术重试 ${state.attempt}/${MAX_TECHNICAL_RETRIES}）` : ""}；候选保留，不重写、不提交视频。` };
}

/** 页面关闭后也收敛审核状态并进行有限的技术重试；内容返工仍由原工作流处理。 */
export function tickVideoPromptAudits(): void {
  withReadContext(() => {
    const rows = all<{ id: string; target_id: string }>(`SELECT id,target_id FROM jobs INDEXED BY idx_jobs_pending_video_audit
      WHERE ${PENDING_VIDEO_AUDIT_PREDICATE}`);
    for (const row of rows) {
      const parent = getJobExecution(row.id);
      const state = parent && stateOf(parent.job);
      if (!parent || !state) continue;
      const original = parent.request.options as { videoSourceSignature?: string; videoPromptModel?: string;
        videoReferenceManifest?: string; pipelineOwner?: JobBusinessOwner } | undefined;
      const owner = original?.pipelineOwner;
      const disposition = jobBusinessOwnerDisposition(owner, { type: "shot", id: row.target_id });
      if (disposition === "cancelled") {
        retirePendingAudit(row.id, row.target_id, state, "PIPELINE_JOB_CANCELLED",
          "原流水线已结束、取消或更换运行代次，旧审核已结案；候选及已有审核记录保留。");
        continue;
      }
      const shot = getShot(row.target_id);
      if (!shot || (original?.videoSourceSignature && original.videoSourceSignature !==
          videoSourceSignature(shot, original.videoPromptModel, original.videoReferenceManifest))) {
        retirePendingAudit(row.id, row.target_id, state, shot ? "VIDEO_PROMPT_SOURCE_CHANGED" : "AUDIT_INPUT_MISSING",
          shot ? "剧情或参考依据已变更，旧审核已结案；原候选保留，未放行生视频。" : "原分镜已不存在，旧审核已结案。");
        continue;
      }
      if (disposition === "waiting") continue;
      // A background tick has no caller context. Reattach the original owner; manual/legacy jobs stay independent.
      withJobBusinessOwner(owner, () => videoPromptAuditTask(row.id, row.target_id, state.prompt, state.profileId));
    }
  });
}
