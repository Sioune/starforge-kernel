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
  private pending?: { key: string; promise: Promise<boolean> };
  confirmed(pipeline: EpisodePipeline | null): boolean {
    return this.key === pipelineContentReadKey(pipeline);
  }
  refresh(pipeline: EpisodePipeline | null, read: () => Promise<unknown>, episodeId: string): Promise<boolean> {
    const key = pipelineContentReadKey(pipeline);
    if (this.key === key) return Promise.resolve(true);
    if (this.pending?.key === key) return this.pending.promise;
    // Background work or another window may have changed the body while its
    // ordinary GET cache is still valid. A cached receipt cannot acknowledge
    // the first status either, including an episode without a pipeline.
    const pending = { key, promise: Promise.resolve(false) };
    this.pending = pending;
    invalidateEpisodeContentReads(episodeId);
    pending.promise = (async () => {
      // useAsync returns undefined on a failed/cancelled read. Never acknowledge
      // that revision, or a late older receipt after a newer read has started.
      const value = await read();
      const confirmed = value !== undefined && this.pending === pending;
      if (confirmed) this.key = key;
      return confirmed;
    })().finally(() => { if (this.pending === pending) this.pending = undefined; });
    return pending.promise;
  }
}
