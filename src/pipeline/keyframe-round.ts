/** Paid image attempts and text planning attempts have separate ledgers. */
export const KEYFRAME_ROUND_IMAGES = 2;
export const KEYFRAME_ROUND_REPLANS = 4;
export type KeyframeRound = {
  id: string; startedAt: string; replanBaseline: number;
  /** Adopted legacy checkpoints retain their smaller original text budget. */
  replanLimit?: number;
  executionRetry?: { sourceAssetId: string; sourceJobId: string; auditJobId: string; reason: string };
  generations: Array<{ jobId: string; inputSignature: string; assetId?: string; qc?: "passed" | "warning" | "failed" }>;
};
/** An already valid plan may fail during rendering. Keep it, reject the weaker
 * proposal, and allow exactly the remaining owned image attempt with QC feedback. */
export function canRetryKeyframeExecution(round: KeyframeRound | undefined, signature: string,
  candidateId: string | undefined, assetsReviewed: boolean,
  audit: { verdict: string; invariants: Array<{ status: string }> } | undefined): boolean {
  const first = round?.generations[0];
  return Boolean(round && !round.executionRetry && round.generations.length === 1
    && first?.qc === "failed" && first.assetId === candidateId && candidateId
    && first.inputSignature === signature && assetsReviewed
    && audit && ["equivalent", "uncertain"].includes(audit.verdict)
    && audit.invariants.length === 3 && audit.invariants.every(item => item.status === "preserved"));
}
export function newKeyframeRound(id: string, at: string, replans: number): KeyframeRound {
  return { id, startedAt: at, replanBaseline: replans, generations: [] };
}
export function canReplanKeyframe(round: KeyframeRound | undefined, lifetimeReplans: number): boolean {
  // Legacy runs keep their original budget until an explicit human resume.
  return round ? round.generations.length < KEYFRAME_ROUND_IMAGES
    && lifetimeReplans - round.replanBaseline < (round.replanLimit ?? KEYFRAME_ROUND_REPLANS) : lifetimeReplans < 2;
}
export function recordKeyframeGeneration(round: KeyframeRound, jobId: string, inputSignature: string): KeyframeRound {
  if (round.generations.some(item => item.jobId === jobId)) return round;
  if (round.generations.length >= KEYFRAME_ROUND_IMAGES) throw new Error("KEYFRAME_IMAGE_ROUND_EXHAUSTED");
  return { ...round, generations: [...round.generations, { jobId, inputSignature }] };
}
export function recordKeyframeQc(round: KeyframeRound, jobId: string, assetId: string,
  qc: "passed" | "warning" | "failed"): KeyframeRound {
  return { ...round, generations: round.generations.map(item => item.jobId === jobId ? { ...item, assetId, qc } : item) };
}
export function keyframeRoundFailed(round: KeyframeRound | undefined): boolean {
  return Boolean(round && round.generations.length >= KEYFRAME_ROUND_IMAGES && round.generations.every(item => item.qc === "failed"));
}
