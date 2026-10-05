/** Paid image attempts and text planning attempts have separate ledgers. */
export const KEYFRAME_ROUND_IMAGES = 2;
export const KEYFRAME_ROUND_REPLANS = 4;
export type KeyframeRound = {
  id: string; startedAt: string; replanBaseline: number;
  generations: Array<{ jobId: string; inputSignature: string; assetId?: string; qc?: "passed" | "warning" | "failed" }>;
};
export function newKeyframeRound(id: string, at: string, replans: number): KeyframeRound {
  return { id, startedAt: at, replanBaseline: replans, generations: [] };
}
export function canReplanKeyframe(round: KeyframeRound | undefined, lifetimeReplans: number): boolean {
  // Legacy runs keep their original budget until an explicit human resume.
  return round ? round.generations.length < KEYFRAME_ROUND_IMAGES
    && lifetimeReplans - round.replanBaseline < KEYFRAME_ROUND_REPLANS : lifetimeReplans < 2;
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
