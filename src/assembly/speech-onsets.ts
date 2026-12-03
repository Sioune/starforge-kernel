/**
 * 只靠音频能量（ffmpeg silencedetect）校准字幕时间：
 * - 不依赖本地语音识别模型，任何机器都能用；
 * - 只做"把字幕起点挪到真正的说话开始 / 把尾巴裁到说话结束"，不猜内容；
 * - 有上限：最多前后移动 MAX_SHIFT_MS，避免把字幕甩到别的句子。
 */

export type SpeechRegion = { startMs: number; endMs: number };

export const SUBTITLE_TIMING_MAX_SHIFT_MS = 2000;
export const SUBTITLE_TIMING_MIN_DURATION_MS = 500;

/** 解析 ffmpeg `-af silencedetect=noise=-35dB:d=0.25` 的 stderr 文本。 */
export function parseSilencedetect(output: string, durationMs: number): SpeechRegion[] {
  const silences: SpeechRegion[] = [];
  let openStart: number | null = null;
  for (const line of String(output ?? "").split(/\r?\n/u)) {
    const start = /silence_start:\s*(-?\d+(?:\.\d+)?)/u.exec(line);
    if (start) {
      const value = Math.max(0, Number(start[1]) * 1000);
      if (Number.isFinite(value)) openStart = value;
      continue;
    }
    const end = /silence_end:\s*(-?\d+(?:\.\d+)?)/u.exec(line);
    if (end && openStart !== null) {
      const value = Math.max(openStart, Number(end[1]) * 1000);
      if (Number.isFinite(value)) silences.push({ startMs: openStart, endMs: value });
      openStart = null;
    }
  }
  if (openStart !== null) silences.push({ startMs: openStart, endMs: Math.max(openStart, durationMs) });
  // 静音的补集就是有声音的区间。
  const regions: SpeechRegion[] = [];
  let cursor = 0;
  for (const silence of silences.sort((left, right) => left.startMs - right.startMs)) {
    if (silence.startMs > cursor) regions.push({ startMs: cursor, endMs: Math.min(silence.startMs, durationMs) });
    cursor = Math.max(cursor, silence.endMs);
  }
  if (cursor < durationMs) regions.push({ startMs: cursor, endMs: durationMs });
  return regions.filter(region => region.endMs - region.startMs >= 120);
}

function insideSilence(atMs: number, regions: SpeechRegion[]): boolean {
  return !regions.some(region => atMs >= region.startMs && atMs < region.endMs);
}

/** 返回 atMs 之后（含）最近的一段人声起点，超过上限返回 null。 */
function nextSpeechStart(atMs: number, regions: SpeechRegion[], maxShiftMs: number): number | null {
  for (const region of regions) {
    if (region.endMs <= atMs) continue;
    const start = Math.max(region.startMs, atMs);
    if (start - atMs > maxShiftMs) return null;
    return region.startMs;
  }
  return null;
}

export type TimingCue = { startMs: number; endMs: number; kind?: string; [key: string]: unknown };

/**
 * 把落进静音里的字幕挪到最近的人声起点；把越过人声结束的尾巴收回来。
 * 名片类字幕（kind=character）不参与。
 */
export function snapCuesToSpeech<T extends TimingCue>(
  cues: T[],
  regions: SpeechRegion[],
  options: { maxShiftMs?: number; minDurationMs?: number } = {},
): { cues: T[]; shifted: number; trimmed: number } {
  const maxShiftMs = Math.max(0, options.maxShiftMs ?? SUBTITLE_TIMING_MAX_SHIFT_MS);
  const minDurationMs = Math.max(200, options.minDurationMs ?? SUBTITLE_TIMING_MIN_DURATION_MS);
  if (!regions.length) return { cues, shifted: 0, trimmed: 0 };
  let shifted = 0;
  let trimmed = 0;
  const result = cues.map(cue => {
    if (cue.kind === "character") return cue;
    let startMs = cue.startMs;
    let endMs = cue.endMs;
    if (insideSilence(startMs, regions)) {
      const target = nextSpeechStart(startMs, regions, maxShiftMs);
      if (target !== null && target !== startMs) {
        const delta = target - startMs;
        startMs = target;
        endMs += delta;
        shifted += 1;
      }
    }
    // 收尾：结束时间落在静音里，且能切到该段人声结尾。
    if (insideSilence(endMs, regions)) {
      const region = regions.find(item => item.startMs < endMs && endMs <= item.endMs + maxShiftMs);
      if (region && region.endMs - startMs >= minDurationMs && endMs - region.endMs <= maxShiftMs) {
        endMs = region.endMs;
        trimmed += 1;
      }
    }
    if (endMs - startMs < minDurationMs) endMs = startMs + minDurationMs;
    return { ...cue, startMs, endMs } as T;
  });
  return { cues: result, shifted, trimmed };
}
