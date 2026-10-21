import type { Job } from "./api.ts";

/** Display server retry facts without interpreting CLI diagnostics as image QC results. */
export function nativeImageRetryPresentation(job: Pick<Job, "capability" | "status" | "error">): {
  label: string; message: string; waiting: boolean;
} | null {
  if (job.capability !== "image") return null;
  const code = job.error?.code;
  if (job.status === "failed" && code === "CODEX_IMAGE_ORIGINAL_INTERRUPTED") return {
    label: "需要核对原生图",
    message: "原生图执行已中断，需要核对原回执；系统不会自动重复生图。",
    waiting: false,
  };
  const waiting = job.status === "queued" && code === "CODEX_IMAGE_RATE_LIMITED";
  const exhausted = job.status === "failed" && code === "CODEX_IMAGE_RATE_LIMIT_EXHAUSTED";
  const sourceUnproven = job.status === "failed" && job.error?.retryable === false
    && job.error.recovery?.code === "SOURCE_UNPROVEN" && job.error.recovery.automaticRetryAllowed === false;
  if (!waiting && !exhausted && !sourceUnproven) return null;
  const rateLimit = job.error?.rateLimit;
  const counts = rateLimit && Number.isSafeInteger(rateLimit.attempts) && rateLimit.attempts >= 0
    && Number.isSafeInteger(rateLimit.maxAttempts) && rateLimit.maxAttempts > 0
    ? `（${rateLimit.attempts}/${rateLimit.maxAttempts}）` : "";
  if (sourceUnproven) return {
    label: "原任务需核对",
    message: `${code === "CODEX_IMAGE_RATE_LIMITED" || exhausted || job.error?.recovery?.upstreamCode === "HTTP_429"
      ? "原生图请求返回 HTTP 429。" : "原生图调用的原错误已保留。"}${exhausted ? `原执行次数已到上限${counts}。` : ""}此任务未保存可核验的原始来源记录，原任务和回执已保留；未再次提交生图。`,
    waiting: false,
  };
  if (exhausted) return {
    label: "限流重试已到上限",
    message: `限流重试次数已到上限${counts}，需要人工核对；不会继续自动重试。`,
    waiting: false,
  };
  const next = rateLimit?.nextCheckAt ? new Date(rateLimit.nextCheckAt) : null;
  const time = next && Number.isFinite(next.getTime()) ? next.toLocaleString("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }) : null;
  return {
    label: "限流等待",
    message: time
      ? `生图服务暂时限流，计划于本地时间 ${time} 自动重试${counts}；仍沿用原任务。`
      : `生图服务暂时限流，等待后端确认重试时间${counts}；仍沿用原任务。`,
    waiting: true,
  };
}
