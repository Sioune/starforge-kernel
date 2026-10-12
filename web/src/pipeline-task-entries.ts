import type { PipelineExecutionItem } from "./api.ts";

/** Waiting/review checkpoints are real work even before a provider Job exists. */
export function pipelineTaskEntries(pipelines: PipelineExecutionItem[], activeJobIds: Set<string>): PipelineExecutionItem[] {
  return pipelines.flatMap(pipeline => [pipeline, ...(pipeline.checkpoints ?? []).map(checkpoint => ({
    ...pipeline, ...checkpoint, episodeTitle: `${pipeline.episodeTitle} · ${checkpoint.shotCode}`,
    retryCount: 0, skippedCount: 0, checkpoints: undefined,
  }))]).filter(pipeline => pipeline.messageInfo?.attention||!pipeline.activeJobId || !activeJobIds.has(pipeline.activeJobId));
}
