/** Shared by manual and automatic EDL application. A shot may contain multiple clips. */
export type AdviceClip = {
  id: string; shotId: string; shotCode?: string; assetId: string;
  sourceInMs: number; sourceOutMs: number; sourceDurationMs?: number | null;
};
export type AdviceTarget = { clipId?: string; shotId?: string; shotCode?: string };

export function resolveAssemblyAdviceClip<T extends AdviceClip>(clips: readonly T[], target: AdviceTarget):
  { ok: true; index: number; clip: T } | { ok: false; reason: string } {
  // Never fall back from a stale explicit clip ID to a different clip of the same shot.
  const matches = clips.map((clip, index) => ({ clip, index })).filter(({ clip }) =>
    target.clipId ? clip.id === target.clipId
      : target.shotId ? clip.shotId === target.shotId
        : target.shotCode ? clip.shotCode === target.shotCode : false);
  if (matches.length !== 1) return { ok: false, reason: matches.length
    ? "同一分镜有多个剪辑片段，建议必须指定唯一 clipId"
    : "建议指定的片段已不存在或没有可定位目标，请按当前 EDL 重新分析" };
  const { clip, index } = matches[0]!;
  if ((target.shotId && target.shotId !== clip.shotId)
    || (target.shotCode && target.shotCode !== clip.shotCode))
    return { ok: false, reason: "建议的 clipId、shotId 或分镜编号相互冲突，请按当前 EDL 修正" };
  return { ok: true, clip, index };
}

function timeValue(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return NaN;
  return Math.round(Number(value));
}

export function resolveAssemblyAdviceTrim(clip: AdviceClip, parameters: Record<string, unknown>,
  clips: readonly AdviceClip[], options: { allowExpansion: boolean; allowOverlap?: boolean }):
  { ok: true; sourceInMs: number; sourceOutMs: number; removedMs: number; restoredMs: number }
  | { ok: false; reason: string } {
  const sourceInMs = timeValue(parameters.sourceInMs, clip.sourceInMs);
  const sourceOutMs = timeValue(parameters.sourceOutMs, clip.sourceOutMs);
  const duration = clip.sourceDurationMs ?? clip.sourceOutMs;
  if (!Number.isFinite(sourceInMs) || !Number.isFinite(sourceOutMs) || !Number.isFinite(duration)
    || sourceInMs < 0 || sourceOutMs > duration || sourceOutMs - sourceInMs < 400)
    return { ok: false, reason: "入出点必须为源视频毫秒时间，位于实际源时长内，并至少保留 400ms；不自动猜测或拉伸非法区间" };
  const restoredMs = Math.max(0, clip.sourceInMs - sourceInMs) + Math.max(0, sourceOutMs - clip.sourceOutMs);
  if (restoredMs && !options.allowExpansion)
    return { ok: false, reason: "此建议需要恢复被删源区间，安全模式不能扩展；自动化导演或人工确认可按原视频边界执行" };
  if (restoredMs && !options.allowOverlap && clips.some(other => other.id !== clip.id && other.assetId === clip.assetId
    && ((sourceInMs < clip.sourceInMs && other.sourceOutMs > sourceInMs && other.sourceInMs < clip.sourceInMs)
      || (sourceOutMs > clip.sourceOutMs && other.sourceInMs < sourceOutMs && other.sourceOutMs > clip.sourceOutMs))))
    return { ok: false, reason: "恢复区间与同源其他片段重叠，会重复播放；请重新给出精确片段与边界" };
  return { ok: true, sourceInMs, sourceOutMs, restoredMs,
    removedMs: Math.max(0, sourceInMs - clip.sourceInMs) + Math.max(0, clip.sourceOutMs - sourceOutMs) };
}
