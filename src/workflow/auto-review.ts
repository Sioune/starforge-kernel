import { invokeText } from "../engine/invoke.ts";
import { getProfile } from "../providers/registry.ts";

export type AutoReviewStatus = "pass" | "fail" | "skipped";

export type AutoReviewResult = {
  status: AutoReviewStatus;
  score: number;
  issues: string[];
  feedback: string;
  profileLabel?: string;
  skippedReason?: string;
};

const AUTO_REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["status", "score", "issues", "feedback"],
  properties: {
    status: { type: "string", enum: ["pass", "fail"] },
    score: { type: "number" },
    issues: { type: "array", items: { type: "string" } },
    feedback: { type: "string" },
  },
} as const;

function extractJson(text: string): Record<string, unknown> {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  try { return JSON.parse(cleaned) as Record<string, unknown>; } catch { /* scan below */ }
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("自动审核没有返回 JSON");
  return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
}

export async function runAutoReview(input: {
  kind: "asset-brief" | "asset-image" | "keyframe-prompt" | "keyframe-image" | "video-prompt";
  profileId: string;
  content: string;
  rubric: string;
  imagePaths?: string[];
  timeoutMs?: number;
}): Promise<AutoReviewResult> {
  const profile = getProfile(input.profileId);
  if (!profile) {
    return { status: "skipped", score: 0, issues: [], feedback: "", skippedReason: "审核组合不存在" };
  }
  if ((input.imagePaths?.length ?? 0) > 0 && profile.adapter !== "codex-agent") {
    return {
      status: "skipped",
      score: 0,
      issues: [],
      feedback: "",
      skippedReason: "当前审核组合不支持图片视觉审核，已跳过图片 AI 审核",
    };
  }

  const typeLabels: Record<typeof input.kind, string> = {
    "asset-brief": "资产设计稿",
    "asset-image": "资产参考图",
    "keyframe-prompt": "关键帧提示词",
    "keyframe-image": "关键帧总图",
    "video-prompt": "视频提示词",
  };
  const prompt = [
    "你是严格的漫剧生产自动审核员。只依据给出的规则和产物判断，不猜测未提供的信息。",
    "审核目标是防止风格漂移、内容缺失、人物/道具串用、提示词敷衍、参考图无效。",
    "只有明确满足全部硬性要求才 pass；存在会影响后续生成或成片质量的问题必须 fail。",
    "不得评价美丑，不得提出与剧情无关的偏好。",
    "",
    "审核类型：" + typeLabels[input.kind],
    "",
    "审核规则：",
    input.rubric,
    "",
    "待审核产物：",
    input.content,
    "",
    "只输出 JSON：status=pass/fail，score=0-100，issues 用简短中文列出问题，feedback 用一段可直接追加到生成提示词的中文修正要求。",
  ].join("\n");

  const invoked = await invokeText({
    prompt,
    profileId: input.profileId,
    localImagePaths: input.imagePaths,
    systemPromptOverride: "你是漫剧生产工作流中的自动质量审核员。输出必须严格符合 schema，不得输出 Markdown。",
    requestOptions: { codexOutputSchema: AUTO_REVIEW_SCHEMA, taskRole: "workflow-auto-review" },
    timeoutMs: input.timeoutMs ?? 5 * 60 * 1000,
  });
  if (!invoked.ok) {
    return { status: "skipped", score: 0, issues: [invoked.error.message], feedback: "", skippedReason: "自动审核调用失败：" + invoked.error.message };
  }

  try {
    const parsed = extractJson(invoked.text);
    const status = parsed.status === "pass" ? "pass" : parsed.status === "fail" ? "fail" : null;
    if (!status) throw new Error("status 不是 pass/fail");
    const score = Number.isFinite(Number(parsed.score)) ? Math.max(0, Math.min(100, Number(parsed.score))) : status === "pass" ? 100 : 0;
    const issues = Array.isArray(parsed.issues) ? parsed.issues.map(String).filter(Boolean) : [];
    const feedback = typeof parsed.feedback === "string" ? parsed.feedback.trim() : "";
    return { status, score, issues, feedback, profileLabel: invoked.profileLabel };
  } catch (error) {
    return {
      status: "skipped",
      score: 0,
      issues: [error instanceof Error ? error.message : String(error)],
      feedback: "",
      skippedReason: "自动审核输出无法解析，按非阻塞方式继续",
      profileLabel: invoked.profileLabel,
    };
  }
}
