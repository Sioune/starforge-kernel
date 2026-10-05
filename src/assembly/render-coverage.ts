/** A playable container can outlive its video by many seconds. Validate the
 * two actual streams before accepting a master, allowing frame rounding only. */
export function assertAssemblyStreamCoverage(
  streams: { videoDurationMs?: number; audioDurationMs?: number },
  expectedMs: number, fps: number, clipCount: number,
): void {
  const toleranceMs = Math.max(200, clipCount * 1000 / fps);
  for (const [kind, duration] of [["video", streams.videoDurationMs], ["audio", streams.audioDurationMs]] as const) {
    if (!Number.isFinite(duration) || !duration || Math.abs(duration - expectedMs) > toleranceMs)
      throw new Error(`ASSEMBLY_STREAM_DURATION_MISMATCH：${kind === "video" ? "画面" : "声音"}时长 ${duration ?? "未知"}ms 与剪辑 ${Math.round(expectedMs)}ms 不符；不能将部分片段标记为成片`);
  }
}
