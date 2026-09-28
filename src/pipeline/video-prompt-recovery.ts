import { all, fromJson } from "../db.ts";

/** 一个运行版本的一次内容尝试；网络重试不产生新版本。 */
export function videoPromptWorkflowId(runId: string, shotId: string, source: string, attempt: number): string {
  return `${runId}:${shotId}:${source}:${attempt}`;
}

export function videoPromptTransportFailure(code: string): boolean {
  return /^(PIPELINE_API_(NETWORK|TIMEOUT|INVALID_RESPONSE)|HTTP_(408|429|5\d\d))$/u.test(code);
}

function feedbackOf(options: Record<string, unknown>, prompt: string): string {
  if (typeof options.videoPromptReviewFeedback === "string") return options.videoPromptReviewFeedback.trim();
  // 接回发布前的流水线候选，不要求用户重新写作。仅匹配同一修正输入。
  const marker = "# 本轮审核改写要求（融入正文，改完仍需复审）\n";
  const start = prompt.indexOf(marker);
  return start < 0 ? "" : prompt.slice(start + marker.length).split("\n# 任务\n")[0].trim();
}

/**
 * 指针遗失/POST已执行但响应断开时接回原父任务。审核子任务不是新写作；
 * succeeded 也必须复用。失败/取消返回原终态，让调用者明确停下而非偷偷重写。
 */
export function recoverVideoPromptJob(input: {
  shotId: string; profileId: string; workflowId: string; sourceSignature: string;
  manifest: string; model: string; feedback: string; notBefore: string;
}): string | undefined {
  const rows = all<{ id: string; input_json: string; created_at: string }>(
    `SELECT id,input_json,created_at FROM jobs WHERE target_type='shot' AND target_id=?
      AND profile_id=? AND capability='text' ORDER BY created_at DESC LIMIT 80`, input.shotId, input.profileId);
  return rows.find((row) => {
    const request = fromJson<{ prompt?: string; options?: Record<string, unknown> }>(row.input_json, {});
    const options = request.options ?? {};
    if (options.taskRole !== "video-prompt-writing" || options.videoFeedbackAudit !== false) return false;
    if (options.videoSourceSignature !== input.sourceSignature
      || (options.videoReferenceManifest ?? "") !== input.manifest || (options.videoPromptModel ?? "") !== input.model) return false;
    if (options.videoPromptWorkflowId) return options.videoPromptWorkflowId === input.workflowId;
    return row.created_at >= input.notBefore && feedbackOf(options, request.prompt ?? "") === input.feedback.trim();
  })?.id;
}
