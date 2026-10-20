import type { KeyframeImageQc } from "./api.ts";

type QcRetryInput = { status: string; error: KeyframeImageQc["error"]; manualReview?: { valid: boolean } | null };
export type KeyframeQcRetryPresentation = {
  state: "incomplete" | "exhausted"; label: string; message: string;
};

/** Keep the actual saved error visible. An unfinished audit is not a verdict
 * on the picture, a cooling policy, or permission to select or resume it. */
export function keyframeQcRetryPresentation(qc: QcRetryInput | null | undefined): KeyframeQcRetryPresentation | null {
  if (qc?.status !== "error" || qc.manualReview?.valid || !qc.error) return null;
  const { message, manualAutoQc } = qc.error;
  const attempts = manualAutoQc && typeof manualAutoQc.jobId === "string" && manualAutoQc.jobId
    && Number.isSafeInteger(manualAutoQc.attempts) && manualAutoQc.attempts > 0 ? manualAutoQc.attempts : undefined;
  if (attempts !== undefined && attempts >= 3) return {
    state: "exhausted", label: "自动质检未完成 · 需重新质检",
    message: message || "未取得有效质检结论，可重新质检原图。",
  };
  return { state: "incomplete", label: "自动质检未完成",
    message: message || "未取得有效质检结论，可重新质检原图。" };
}
