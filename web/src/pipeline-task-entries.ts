import type { PipelineExecutionItem } from "./api.ts";

/** Waiting/review checkpoints are real work even before a provider Job exists. */
export function pipelineTaskEntries(pipelines: PipelineExecutionItem[], activeJobIds: Set<string>): PipelineExecutionItem[] {
  return pipelines.flatMap(pipeline => [pipeline, ...(pipeline.checkpoints ?? []).map(checkpoint => ({
    ...pipeline, ...checkpoint, episodeTitle: `${pipeline.episodeTitle} · ${checkpoint.shotCode}`,
    retryCount: 0, skippedCount: 0, checkpoints: undefined,
  }))]).filter(pipeline => hasIssue(pipeline) || !pipeline.activeJobId || !activeJobIds.has(pipeline.activeJobId));
}

const manualBlockers = (pipeline: Pick<PipelineExecutionItem, "messageInfo">) => pipeline.messageInfo?.blockers?.filter(blocker => blocker.mode === "manual") ?? [];
export const savedIdentityHandoff = (pipeline: Pick<PipelineExecutionItem,"messageInfo"|"error">) => (!pipeline.error || pipeline.error.code === "ASSET_DISCOVERY_DECISION")
  && pipeline.messageInfo?.blockers.some(blocker => blocker.key.startsWith("identity-saved:") && blocker.mode === "automatic");
const hasIssue = (pipeline: PipelineExecutionItem) => Boolean(pipeline.error && !savedIdentityHandoff(pipeline) || pipeline.messageInfo?.attention || manualBlockers(pipeline).length);

/** A parent summary must not turn one blocked shot into two separate problems. */
function representedByChildren(pipeline: PipelineExecutionItem): boolean {
  const children = pipeline.checkpoints ?? [];
  if (!children.length) return false;
  const errorCovered = !pipeline.error || children.some(child => child.error?.code === pipeline.error!.code
    && child.error?.message === pipeline.error!.message);
  const blockers = manualBlockers(pipeline);
  const blockersCovered = blockers.every(blocker => children.some(child => manualBlockers(child)
    .some(other => other.key === blocker.key && other.message === blocker.message)
    || blocker.key === "checkpoint:ASSET_DISCOVERY_DECISION" && savedIdentityHandoff(child)
      && child.error?.message === pipeline.error?.message));
  return errorCovered && blockersCovered && Boolean(pipeline.error || blockers.length);
}

export function pipelineTaskPresentation(pipeline: PipelineExecutionItem) {
  const aggregateSummary = representedByChildren(pipeline);
  const needsAttention = hasIssue(pipeline) && !aggregateSummary;
  const gateWaiting = !needsAttention && !hasIssue(pipeline) && pipeline.keyframeGateWaiting === true
    && pipeline.status === "paused" && pipeline.stage === "keyframe-review" && !pipeline.activeJobId;
  const manual = manualBlockers(pipeline)[0];
  return {
    aggregateSummary,
    kind: needsAttention ? "attention" as const : gateWaiting ? "keyframe-gate" as const : "normal" as const,
    label: needsAttention ? "需要处理" : savedIdentityHandoff(pipeline) ? "身份选择已保存 · 自动复核中" : gateWaiting ? "关键帧已优选 · 待整集确认"
      : pipeline.status === "attention" ? "等待整集处理" : pipeline.status === "paused" ? "已暂停"
      : pipeline.status === "waiting-upload" ? "待上传超分正片" : "推进中",
    message: gateWaiting ? "本镜关键帧总图已优选。待全镜就绪并确认整集关键帧后，再继续视频阶段。"
      : savedIdentityHandoff(pipeline) ? pipeline.messageInfo!.summary : pipeline.message,
    href: needsAttention && manual ? manual.href : pipeline.shotId ? `#/shot/${pipeline.shotId}` : `#/episode/${pipeline.episodeId}`,
    action: needsAttention ? manual?.actionLabel ?? "查看并处理" : gateWaiting ? "查看关键帧" : "查看进展",
  };
}
