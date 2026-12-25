/** Paid image attempts and text planning attempts have separate ledgers. */
import { DEFAULT_AUTOMATIC_IMAGE_LIMIT, parseAutomaticImageLimit } from "../shared/automatic-image-limit.ts";
import { CONTINUOUS_REPAIR_ATTEMPT_LIMIT, continuousRepairEnabled } from "../shared/continuous-repair.ts";
export const KEYFRAME_ROUND_IMAGES = DEFAULT_AUTOMATIC_IMAGE_LIMIT;
export const KEYFRAME_ROUND_REPLANS = 4;
export type KeyframeRound = {
  id: string; startedAt: string; replanBaseline: number;
  imageLimit?: number;
  /** Historical metadata only; text planning no longer has an attempt limit. */
  replanLimit?: number;
  executionRetry?: { sourceAssetId: string; sourceJobId: string; auditJobId: string; reason: string };
  generations: Array<{ jobId: string; inputSignature: string; assetId?: string; qc?: "passed" | "warning" | "failed";
    unsubmittedProof?: { threadId: string; verifiedAt: string } }>;
};
/** An independently verified terminal thread with no tool invocation did not use an image attempt. */
export function keyframeImageAttempts(round: KeyframeRound): number {
  return round.generations.filter(item => !item.unsubmittedProof || item.assetId || item.qc).length;
}
/** An already valid plan may fail during rendering. Keep it, reject the weaker
 * proposal, and allow exactly the remaining owned image attempt with QC feedback. */
export function canRetryKeyframeExecution(round: KeyframeRound | undefined, signature: string,
  candidateId: string | undefined, assetsReviewed: boolean,
  audit: { verdict: string; invariants: Array<{ status: string }> } | undefined,
  independentlyReviewedSignature?: string): boolean {
  const last = round?.generations.at(-1);
  return Boolean(round && keyframeImageAttempts(round) < keyframeImageLimit(round)
    && round.executionRetry?.sourceJobId !== last?.jobId
    && last?.qc === "failed" && last.assetId === candidateId && candidateId
    && (last.inputSignature === signature || independentlyReviewedSignature === signature) && assetsReviewed
    && audit && ["equivalent", "uncertain"].includes(audit.verdict)
    && audit.invariants.length === 3 && audit.invariants.every(item => item.status === "preserved"));
}
export function keyframeImageLimit(round: KeyframeRound): number {
  if (continuousRepairEnabled()) return CONTINUOUS_REPAIR_ATTEMPT_LIMIT;
  return parseAutomaticImageLimit(round.imageLimit) ?? KEYFRAME_ROUND_IMAGES;
}
export function newKeyframeRound(id: string, at: string, replans: number, imageLimit = KEYFRAME_ROUND_IMAGES): KeyframeRound {
  const limit = parseAutomaticImageLimit(imageLimit) ?? KEYFRAME_ROUND_IMAGES;
  return { id, startedAt: at, replanBaseline: replans, imageLimit: limit, generations: [] };
}
export function canReplanKeyframe(round: KeyframeRound | undefined, _lifetimeReplans: number): boolean {
  return !round || keyframeImageAttempts(round) < keyframeImageLimit(round);
}
export function recordKeyframeGeneration(round: KeyframeRound, jobId: string, inputSignature: string): KeyframeRound {
  if (round.generations.some(item => item.jobId === jobId)) return round;
  if (keyframeImageAttempts(round) >= keyframeImageLimit(round)) throw new Error("KEYFRAME_IMAGE_ROUND_EXHAUSTED");
  return { ...round, generations: [...round.generations, { jobId, inputSignature }] };
}
export function recordKeyframeQc(round: KeyframeRound, jobId: string, assetId: string,
  qc: "passed" | "warning" | "failed"): KeyframeRound {
  return { ...round, generations: round.generations.map(item => item.jobId === jobId ? { ...item, assetId, qc } : item) };
}
export function keyframeRoundFailed(round: KeyframeRound | undefined): boolean {
  return Boolean(round && keyframeImageAttempts(round) >= keyframeImageLimit(round) && round.generations.filter(item => !item.unsubmittedProof || item.assetId || item.qc).every(item => item.qc === "failed"));
}
