import type { KeyframeImageQc } from "./api.ts";

type QcRetryInput = { status: string; error: KeyframeImageQc["error"]; manualReview?: { valid: boolean } | null };
export type KeyframeQcRetryPresentation = {
  state: "waiting" | "exhausted" | "attention"; label: string; message: string;
};

/** This describes a service failure, never a verdict on the picture or permission to select it. */
export function keyframeQcRetryPresentation(qc: QcRetryInput | null | undefined,
  now = Date.now()): KeyframeQcRetryPresentation | null {
  if (qc?.status !== "error" || qc.manualReview?.valid || !qc.error) return null;
  const { code, message, manualAutoQc, rateLimit } = qc.error;
  const legacyRateLimit = code === "CODEX_RUN_FAILED"
    && /\b429\b|\btoo[\s_-]*many[\s_-]*requests\b/iu.test(message)
    && !/\bunauthorized\b|\b(?:401|403)\b|unsupported_model|model_not_found/iu.test(message);
  if (code !== "CODEX_RATE_LIMITED" && !legacyRateLimit) return null;
  const attempts = manualAutoQc && typeof manualAutoQc.jobId === "string" && manualAutoQc.jobId
    && Number.isSafeInteger(manualAutoQc.attempts) && manualAutoQc.attempts > 0 ? manualAutoQc.attempts : undefined;
  if (attempts !== undefined && attempts >= 3) return {
    state: "exhausted", label: "质检限流 · 自动重试已达上限",
    message: `质检服务限流，自动重试已达上限（${attempts}/3）。原图保留，可稍后重新质检原图。`,
  };
  const deadlines = [manualAutoQc?.nextCheckAt, rateLimit?.nextCheckAt]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map(value => Date.parse(value)).filter(value => Number.isFinite(value) && value > now);
  if (attempts !== undefined && deadlines.length) {
    const time = new Date(Math.max(...deadlines)).toLocaleString("zh-CN", {
      month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    });
    return { state: "waiting", label: "质检服务限流 · 等待重审",
      message: `质检服务限流，原图保留（${attempts}/3）。冷却至本地时间 ${time} 后检查重审原图；输入和人工决定仍须有效。` };
  }
  return { state: "attention", label: "质检服务限流",
    message: "质检服务限流，原图保留，稍后重审。" };
}
