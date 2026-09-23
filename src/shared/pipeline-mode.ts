/** 剧集自动化的推进策略。以后增加更多质量闸门时继续扩展这里。 */
export type PipelineExecutionMode = "end-to-end" | "keyframe-gated";

export type PipelineRunScope = "production" | "assembly";

export const PIPELINE_EXECUTION_MODE_LABELS: Record<PipelineExecutionMode, string> = {
  "end-to-end": "一站到底",
  "keyframe-gated": "关键帧分段",
};

export function normalizePipelineExecutionMode(value: unknown): PipelineExecutionMode {
  return value === "keyframe-gated" ? "keyframe-gated" : "end-to-end";
}

export function shouldStopAtKeyframeGate(mode: PipelineExecutionMode, scope: PipelineRunScope): boolean {
  return scope === "production" && mode === "keyframe-gated";
}

/** 没有图片视觉审核能力时：高品质模式交给人工，快速模式明确承担风险后自动优选。 */
export function keyframePolicyWithoutVisualReview(
  mode: PipelineExecutionMode,
  scope: PipelineRunScope,
): "manual-gate" | "auto-select" {
  return shouldStopAtKeyframeGate(mode, scope) ? "manual-gate" : "auto-select";
}
