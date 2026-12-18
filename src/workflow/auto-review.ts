import { invokeText } from "../engine/invoke.ts";
import type { DurableInvokeScope } from "../engine/durable-invoke.ts";
import { getProfile } from "../providers/registry.ts";
import type { ProviderProfile, WorkerRequest } from "../providers/types.ts";
import { autoReviewInputSignature, claimReviewContext, settleReviewContext, reviewContextKey } from "./review-context.ts";
import { currentJobBusinessOwner, jobBusinessOwnerDisposition } from "../engine/job-business-owner.ts";
import { REVIEW_CONTRACT_VERSION, reviewFindingsSchema, reviewOutputCorrectionContext, parseReviewFindings, reviewFindingSummary, structuredReviewInstructions,
  assertEvidenceResolved, ReviewEvidenceRequired, evidenceReviewContext,
  type ReviewFinding, type ReviewKind } from "./review-rules.ts";

export type AutoReviewStatus = "pass" | "fail" | "skipped";
export type AutoReviewSkippedKind = "policy" | "not-capable" | "technical";
export type AutoReviewResult = {
  status: AutoReviewStatus;
  score: number;
  issues: string[];
  feedback: string;
  /** Non-blocking observations; issues are reserved for concrete hard failures. */
  warnings?: string[];
  profileLabel?: string;
  skippedReason?: string;
  skippedKind?: AutoReviewSkippedKind;
  errorCode?: string;
  retryable?: boolean;
  reviewContractVersion?: string;
  findings?: ReviewFinding[];
};

/** A skipped audit is never a quality pass. Acceptance requires an explicit policy. */
export function skippedAutoReview(
  kind: AutoReviewSkippedKind,
  reason: string,
  details: { errorCode?: string; retryable?: boolean; issues?: string[]; profileLabel?: string } = {},
): AutoReviewResult {
  return { status: "skipped", score: 0, issues: details.issues ?? [], feedback: "", warnings: [],
    skippedKind: kind, skippedReason: reason,
    errorCode: details.errorCode ?? ({ policy: "AUTO_REVIEW_POLICY_SKIPPED", "not-capable": "AUTO_REVIEW_NOT_CAPABLE", technical: "AUTO_REVIEW_UNAVAILABLE" })[kind],
    retryable: details.retryable ?? kind === "technical", profileLabel: details.profileLabel };
}

/** Legacy ambiguous skips fail closed; callers must not treat status !== fail as success. */
export function autoReviewAllowsProgress(
  review: AutoReviewResult,
  policy: { allowPolicySkip?: boolean; allowCapabilitySkip?: boolean } = {},
): boolean {
  if (review.status === "pass") return true;
  if (review.status !== "skipped") return false;
  if (review.skippedKind === "policy") return policy.allowPolicySkip === true;
  if (review.skippedKind === "not-capable") return policy.allowCapabilitySkip === true;
  return false;
}
export type AutoReviewInput = {
  kind: "asset-brief" | "asset-image" | "keyframe-prompt" | "keyframe-image" | "video-prompt";
  profileId: string;
  content: string;
  rubric: string;
  imagePaths?: string[];
  timeoutMs?: number;
  scope?: DurableInvokeScope;
  evidenceFollowup?: ReviewFinding[];
  outputCorrection?: string;
};

const AUTO_REVIEW_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["status", "score", "issues", "feedback", "warnings", "findings"],
  properties: {
    status: { type: "string", enum: ["pass", "fail"] },
    score: { type: "number" },
    issues: { type: "array", items: { type: "string" } },
    feedback: { type: "string" },
    warnings: { type: "array", items: { type: "string" } },
    findings: {}, // Filled per artifact by autoReviewRequest, not a global all-rule enum.
  },
} as const;

export function autoReviewRequest(input: AutoReviewInput): WorkerRequest {
  const labels = { "asset-brief": "资产设计稿", "asset-image": "资产参考图",
    "keyframe-prompt": "关键帧提示词", "keyframe-image": "关键帧总图", "video-prompt": "视频提示词" };
  return {
    prompt: [
      "你是严格的漫剧生产自动审核员。只依据给出的规则和产物判断，不猜测未提供的信息。",
      "审核目标是防止风格漂移、内容缺失、人物/道具串用、提示词敷衍、参考图无效。",
      "仅针对适用于当前产物类型、给定证据能确认的硬性要求判断。明确的身份、剧情、形制冲突或关键内容缺失必须 fail；不得虚构尚未提供的母版或人工批准作为前置要求。",
      "硬性问题写 issues，须说明违反的具体规则与产物证据；非阻断提醒、措辞偏好与缺少非必需参考写 warnings。没有明确硬性问题时 pass，不因 warnings 或评分低单独判 fail。",
      "不得评价美丑，不得提出与剧情无关的偏好。",
      structuredReviewInstructions(input.kind, input.imagePaths?.length ?? 0),
      evidenceReviewContext(input.evidenceFollowup),
      "", "审核类型：" + labels[input.kind], "", "审核规则：", input.rubric,
      "", "待审核产物：", input.content, "", reviewOutputCorrectionContext(input.outputCorrection),
      input.kind === "video-prompt"
        ? "只输出 JSON：status=pass/fail，score=0-100，issues 为明确硬性问题字符串数组，warnings 为非阻断提醒字符串数组，feedback 为针对硬性问题可融入正文改写的中文动态修正指令；不得追加旧生图修正或投诉，无硬性问题时 feedback 为空字符串。"
        : "只输出 JSON：status=pass/fail，score=0-100，issues 为明确硬性问题字符串数组，warnings 为非阻断提醒字符串数组，feedback 为针对硬性问题可融入生成提示词正文的中文修正要求；无硬性问题时 feedback 为空字符串。",
      "输出 JSON 必须包含 status、score、issues、warnings、feedback、findings 六项；findings 必须存在并为逐项发现数组（无发现时返回 []），每项字段和证据须符合上文规则。issues 必须逐字等于 findings 中 severity=error 的 message 数组；warnings 必须逐字等于 severity=warning 的 message 数组。",
      "每条 finding 必须完整包含 ruleId、applicability、condition、severity、message、evidence、expected、repair；repair.action 只能使用 rewrite-prompt / replan-shot / correct-asset / review-evidence 之一，禁止 none 或 no-op；warning 也必须给出 expected 和非空 repair.instruction。 evidence 必须是数组（即使只有一条证据也必须用方括号数组包裹）。",
    ].join("\n"),
    referenceImages: input.imagePaths?.map((path, index) => ({ role: "visual-evidence", path, title: `视觉证据 ${index + 1}` })),
    options: { codexOutputSchema: { ...AUTO_REVIEW_SCHEMA, properties: { ...AUTO_REVIEW_SCHEMA.properties,
      findings: reviewFindingsSchema(input.kind) } }, taskRole: "workflow-auto-review", reviewContractVersion: REVIEW_CONTRACT_VERSION,
      codexSystemPrompt: "你是漫剧生产工作流中的自动质量审核员。输出必须严格符合 schema，不得输出 Markdown。" },
  };
}

export function parseAutoReview(text: string, profileLabel?: string, context?: { kind: ReviewKind; imageCount: number }): AutoReviewResult {
  try {
    const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(cleaned); }
    catch {
      const start = cleaned.indexOf("{"), end = cleaned.lastIndexOf("}");
      if (start < 0 || end <= start) throw new Error("自动审核没有返回 JSON");
      parsed = JSON.parse(cleaned.slice(start, end + 1));
    }
    if (!parsed || (parsed.status !== "pass" && parsed.status !== "fail")
      || typeof parsed.score !== "number" || !Number.isFinite(parsed.score)
      || !Array.isArray(parsed.issues) || !parsed.issues.every((item) => typeof item === "string")
      || (parsed.warnings !== undefined && (!Array.isArray(parsed.warnings) || !parsed.warnings.every((item) => typeof item === "string")))
      || typeof parsed.feedback !== "string") throw new Error("审核输出缺少有效的 status/score/issues/feedback");
    const issues = parsed.issues.map((issue) => issue.trim()).filter(Boolean);
    if (parsed.status === "fail" && issues.length === 0) throw new Error("审核判定失败但未提供明确硬性问题，需重新审核");
    if (parsed.status === "pass" && issues.length > 0) throw new Error("审核判定通过但仍列出硬性问题，需重新审核");
    if (context) {
      const findings = parseReviewFindings(parsed.findings, context), summary = reviewFindingSummary(findings);
      const warnings = ((parsed.warnings ?? []) as string[]).map(x => x.trim()).filter(Boolean);
      if (JSON.stringify(summary.issues) !== JSON.stringify(issues) || JSON.stringify(summary.warnings) !== JSON.stringify(warnings))
        throw new Error("审核问题摘要与结构化规则/严重性矛盾，需重审原产物");
      assertEvidenceResolved(findings);
      return { status: parsed.status, score: Math.max(0, Math.min(100, parsed.score)), ...summary, findings,
        reviewContractVersion: REVIEW_CONTRACT_VERSION, profileLabel };
    }
    return { status: parsed.status, score: Math.max(0, Math.min(100, parsed.score)),
      issues, feedback: parsed.feedback.trim(), warnings: ((parsed.warnings ?? []) as string[]).map((warning) => warning.trim()).filter(Boolean), profileLabel };
  } catch (error) {
    if (error instanceof ReviewEvidenceRequired) return {
      ...skippedAutoReview("technical", error.message, { errorCode: error.code, retryable: true, profileLabel }),
      findings: error.findings, reviewContractVersion: REVIEW_CONTRACT_VERSION,
    };
    return skippedAutoReview("technical", "自动审核输出无法解析，需重新审核；未作为质量通过", {
      issues: [error instanceof Error ? error.message : String(error)],
      errorCode: "AUTO_REVIEW_INVALID_OUTPUT", retryable: true, profileLabel });
  }
}

const inFlightReviews = new Map<string, Promise<AutoReviewResult>>();
export async function runAutoReview(input: AutoReviewInput): Promise<AutoReviewResult> {
  const profile = getProfile(input.profileId);
  if (!profile) return skippedAutoReview("technical", "审核组合不存在", { errorCode: "PROFILE_NOT_FOUND", retryable: false });
  if (!profile.enabled || profile.capability !== "text") return skippedAutoReview("technical", "审核组合未启用或不是文本审核组合", {
    errorCode: "AUTO_REVIEW_PROFILE_INVALID", retryable: false, profileLabel: profile.label });
  if ((input.kind === "asset-image" || input.kind === "keyframe-image") && !input.imagePaths?.length) {
    return skippedAutoReview("technical", "图片审核缺少图片证据，未执行审核", { errorCode: "AUTO_REVIEW_IMAGE_MISSING", retryable: false, profileLabel: profile.label });
  }
  if ((input.imagePaths?.length ?? 0) > 0 && profile.adapter !== "codex-agent" && profile.adapter !== "antigravity-agent") {
    return skippedAutoReview("not-capable", "当前审核组合不支持图片视觉审核，未执行图片 AI 审核", { profileLabel: profile.label });
  }
  if (jobBusinessOwnerDisposition(currentJobBusinessOwner()) !== "runnable")
    return skippedAutoReview("technical", "所属流水线已暂停或结束，不发起审核", { errorCode: "AUTO_REVIEW_OWNER_INACTIVE", retryable: false });
  const inputSignature = await autoReviewInputSignature(input, profile);
  const key = `${reviewContextKey(input, inputSignature)}:${inputSignature}`;
  const active = inFlightReviews.get(key);
  if (active) return active;
  const pending = executeAutoReview(input, profile, inputSignature).finally(() => {
    if (inFlightReviews.get(key) === pending) inFlightReviews.delete(key);
  });
  inFlightReviews.set(key, pending);
  return pending;
}

async function executeAutoReview(input: AutoReviewInput, profile: ProviderProfile, inputSignature: string): Promise<AutoReviewResult> {
  if (jobBusinessOwnerDisposition(currentJobBusinessOwner()) !== "runnable")
    return skippedAutoReview("technical", "所属流水线已暂停或结束，不发起审核", { errorCode: "AUTO_REVIEW_OWNER_INACTIVE", retryable: false });
  const checkpoint = claimReviewContext(input, inputSignature);
  const request = autoReviewRequest({ ...input, evidenceFollowup: checkpoint.findings ?? input.evidenceFollowup,
    outputCorrection: checkpoint.outputCorrection });
  const invoked = await invokeText({
    prompt: request.prompt, profileId: input.profileId, localImagePaths: input.imagePaths,
    scope: { ...input.scope, taskRole: input.scope?.taskRole ?? `auto-review:${input.kind}` },
    systemPromptOverride: String(request.options!.codexSystemPrompt),
    requestOptions: request.options,
    // 不覆盖组合等待时限。原固定 5 分钟截断了配置为 20 分钟的 Codex 审核。
    timeoutMs: input.timeoutMs,
  });
  const review = !invoked.ok ? skippedAutoReview("technical", "自动审核调用失败：" + invoked.error.message, {
    issues: [invoked.error.message], errorCode: invoked.error.code, retryable: invoked.error.retryable, profileLabel: profile.label })
    : parseAutoReview(invoked.text, invoked.profileLabel, { kind: input.kind, imageCount: input.imagePaths?.length ?? 0 });
  if (await autoReviewInputSignature(input, getProfile(input.profileId)) !== inputSignature
    || !settleReviewContext(checkpoint, review.findings, review.status === "skipped",
      review.errorCode === "AUTO_REVIEW_INVALID_OUTPUT" ? review.issues.join("；") : undefined))
    return skippedAutoReview("technical", "审核期间输入、组合或所属执行权变化，旧结论未采纳", {
      errorCode: "AUTO_REVIEW_INPUT_CHANGED", retryable: true, profileLabel: profile.label });
  return review;
}
