/** Pure scheduling policy. A blocked shot is not a completed shot and never earns progress. */
export type ShotWorkStage = "prepare-assets" | "write-keyframe-prompts" | "generate-keyframes"
  | "keyframe-review" | "write-video-prompts" | "generate-videos" | "create-assembly";

export type ShotWorkFacts = {
  hasVideo: boolean;
  hasKeyframe: boolean;
  hasCandidate: boolean;
  assetsReady: boolean;
  keyframePromptReady: boolean;
  videoPromptReady: boolean;
  requiresGate: boolean;
  gateApproved: boolean;
};

export function shotWorkFrontier(facts: ShotWorkFacts): ShotWorkStage {
  if (facts.hasVideo) return "create-assembly";
  if (!facts.hasKeyframe) {
    if (facts.hasCandidate && facts.requiresGate) return "keyframe-review";
    if (!facts.assetsReady) return "prepare-assets";
    if (!facts.keyframePromptReady) return "write-keyframe-prompts";
    return "generate-keyframes";
  }
  if (facts.requiresGate && !facts.gateApproved) return "keyframe-review";
  return facts.videoPromptReady ? "generate-videos" : "write-video-prompts";
}

/** Round-robin across dramas, then episodes. Shot count cannot monopolize every lane. */
export function fairShotOrder<T extends { dramaId: string; episodeId: string; updatedAt: string; id: string }>(items: T[]): T[] {
  const dramas = new Map<string, Map<string, T[]>>();
  for (const item of [...items].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id))) {
    if (!dramas.has(item.dramaId)) dramas.set(item.dramaId, new Map());
    const episodes = dramas.get(item.dramaId)!;
    if (!episodes.has(item.episodeId)) episodes.set(item.episodeId, []);
    episodes.get(item.episodeId)!.push(item);
  }
  const result: T[] = [];
  const queues = [...dramas.values()].map((episodes) => {
    const queue: T[] = [];
    while ([...episodes.values()].some((entries) => entries.length)) {
      for (const entries of episodes.values()) if (entries.length) queue.push(entries.shift()!);
    }
    return queue;
  });
  while (queues.some((queue) => queue.length)) for (const queue of queues) if (queue.length) result.push(queue.shift()!);
  return result;
}

/** Only a declared Last→First edge waits. Same location / uncertain inference is not an edge. */
export function shotDependencyWait(stage: string, relation: {
  mode: string; ready: boolean; previousShotId: string | null; reason: string;
} | null, hasActiveJob: boolean): { shotId: string; reason: string } | undefined {
  if (stage !== "generate-keyframes" || hasActiveJob || relation?.mode !== "continuous" || relation.ready) return undefined;
  return relation.previousShotId ? { shotId: relation.previousShotId, reason: relation.reason } : undefined;
}
