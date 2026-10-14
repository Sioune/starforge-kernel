import { invalidateEpisodeContentReads, type EpisodePipeline } from "./api.ts";

/** Heartbeats/errors belong to the status card, not the full script editor. */
export function pipelineContentReadKey(pipeline: EpisodePipeline | null): string {
  if (!pipeline) return "none";
  if (pipeline.contentVersion !== undefined) return pipeline.contentVersion;
  // Backwards-compatible during a release handoff. Current servers provide an
  // actual content revision, including edits that preserve all these counts.
  return JSON.stringify([pipeline.runId, pipeline.stage, pipeline.counts,
    pipeline.outputs.assemblyId, pipeline.outputs.masterRenderId, pipeline.outputs.subtitleTrackId,
    pipeline.shotCheckpoints?.map(node => [node.shotId, node.stage, node.activeJobId])]);
}

export class PipelineContentReadTracker {
  private key: string | undefined;
  seed(pipeline: EpisodePipeline | null) { this.key ??= pipelineContentReadKey(pipeline); }
  changed(pipeline: EpisodePipeline | null): boolean {
    const key = pipelineContentReadKey(pipeline), changed = this.key !== undefined && key !== this.key;
    this.key = key;
    return changed;
  }
  async refresh(pipeline: EpisodePipeline | null, read: () => Promise<unknown>, episodeId: string) {
    const key = pipelineContentReadKey(pipeline);
    if (this.key === undefined) { this.key = key; return; }
    if (this.key === key) return;
    // Background work or another window may have changed the body while its
    // ordinary GET cache is still valid. A cached receipt cannot acknowledge
    // this newly observed server content version.
    invalidateEpisodeContentReads(episodeId);
    // useAsync returns undefined on a failed/cancelled read. Do not acknowledge
    // that content revision, so the next status poll can recover it.
    if (await read() !== undefined) this.key = key;
  }
}
