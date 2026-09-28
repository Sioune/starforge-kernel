import { invokeText } from "../engine/invoke.ts";
import { getProfile } from "../providers/registry.ts";
import type { WorkerRequest } from "../providers/types.ts";

export type AutoReviewStatus = "pass" | "fail" | "skipped";
export type AutoReviewResult = {
  status: AutoReviewStatus;
  score: number;
  issues: string[];
  feedback: string;
  profileLabel?: string;
  skippedReason?: string;
  errorCode?: string;
  retryable?: boolean;
};
export type AutoReviewInput = {
  kind: "asset-brief" | "asset-image" | "keyframe-prompt" | "keyframe-image" | "video-prompt";
  profileId: string;
  content: string;
  rubric: string;
  imagePaths?: string[];
  timeoutMs?: number;
};

const AUTO_REVIEW_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["status", "score", "issues", "feedback"],
  properties: {
    status: { type: "string", enum: ["pass", "fail"] },
    score: { type: "number" },
    issues: { type: "array", items: { type: "string" } },
    feedback: { type: "string" },
  },
} as const;

export function autoReviewRequest(input: AutoReviewInput): WorkerRequest {
  const labels = { "asset-brief": "资产设计稿", "asset-image": "资产参考图",
    "keyframe-prompt": "关键帧提示词", "keyframe-image": "关键帧总图", "video-prompt": "视频提示词" };
  return {
    prompt: [
      "你是严格的漫剧生产自动审核员。只依据给出的规则和产物判断，不猜测未提供的信息。",
      "审核目标是防止风格漂移、内容缺失、人物/道具串用、提示词敷衍、参考图无效。",
      "只有明确满足全部硬性要求才 pass；存在会影响后续生成或成片质量的问题必须 fail。",
      "不得评价美丑，不得提出与剧情无关的偏好。",
      "", "审核类型：" + labels[input.kind], "", "审核规则：", input.rubric,
      "", "待审核产物：", input.content, "",
      input.kind === "video-prompt"
        ? "只输出 JSON：status=pass/fail，score=0-100，issues 用简短中文列出问题，feedback 用一段可融入正文改写的中文动态修正指令；不得追加旧生图修正或投诉。"
        : "只输出 JSON：status=pass/fail，score=0-100，issues 用简短中文列出问题，feedback 用一段可直接追加到生成提示词的中文修正要求。",
    ].join("\n"),
    referenceImages: input.imagePaths?.map((path, index) => ({ role: "visual-evidence", path, title: `视觉证据 ${index + 1}` })),
    options: { codexOutputSchema: AUTO_REVIEW_SCHEMA, taskRole: "workflow-auto-review",
      codexSystemPrompt: "你是漫剧生产工作流中的自动质量审核员。输出必须严格符合 schema，不得输出 Markdown。" },
  };
}

export function parseAutoReview(text: string, profileLabel?: string): AutoReviewResult {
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
      || typeof parsed.feedback !== "string") throw new Error("审核输出缺少有效的 status/score/issues/feedback");
    return { status: parsed.status, score: Math.max(0, Math.min(100, parsed.score)),
      issues: parsed.issues.filter(Boolean), feedback: parsed.feedback.trim(), profileLabel };
  } catch (error) {
    return { status: "skipped", score: 0, issues: [error instanceof Error ? error.message : String(error)],
      feedback: "", skippedReason: "自动审核输出无法解析，需重新审核；未作为质量通过",
      errorCode: "AUTO_REVIEW_INVALID_OUTPUT", retryable: true, profileLabel };
  }
}

export async function runAutoReview(input: AutoReviewInput): Promise<AutoReviewResult> {
  const profile = getProfile(input.profileId);
  if (!profile) return { status: "skipped", score: 0, issues: [], feedback: "", skippedReason: "审核组合不存在", errorCode: "PROFILE_NOT_FOUND" };
  if ((input.imagePaths?.length ?? 0) > 0 && profile.adapter !== "codex-agent") {
    return { status: "skipped", score: 0, issues: [], feedback: "",
      skippedReason: "当前审核组合不支持图片视觉审核，已跳过图片 AI 审核" };
  }
  const request = autoReviewRequest(input);
  const invoked = await invokeText({
    prompt: request.prompt, profileId: input.profileId, localImagePaths: input.imagePaths,
    systemPromptOverride: String(request.options!.codexSystemPrompt),
    requestOptions: request.options,
    // 不覆盖组合等待时限。原固定 5 分钟截断了配置为 20 分钟的 Codex 审核。
    timeoutMs: input.timeoutMs,
  });
  if (!invoked.ok) return { status: "skipped", score: 0, issues: [invoked.error.message], feedback: "",
    skippedReason: "自动审核调用失败：" + invoked.error.message,
    errorCode: invoked.error.code, retryable: invoked.error.retryable };
  return parseAutoReview(invoked.text, invoked.profileLabel);
}
