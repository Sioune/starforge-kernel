import type { AssemblySubtitleCue } from "./api.ts";

const MIN_CUE_MS = 300;

/** Insert a blank draft without changing any existing text or timing. */
export function insertSubtitleCue(cues: AssemblySubtitleCue[], selectedId: string, id: string): AssemblySubtitleCue[] {
  const index = cues.findIndex(cue => cue.id === selectedId);
  const selected = cues[index];
  const startMs = selected ? selected.endMs : cues.length ? Math.max(...cues.map(cue => cue.endMs)) + 200 : 0;
  const gapMs = selected ? (cues[index + 1]?.startMs ?? Infinity) - startMs : Infinity;
  const cue: AssemblySubtitleCue = {
    ...(selected ?? { kind: "dialogue", speaker: "", shotId: "", shotCode: "手动" }),
    id,
    text: "",
    startMs,
    endMs: startMs + (gapMs >= MIN_CUE_MS ? Math.min(2000, gapMs) : 2000),
  };
  const result = [...cues];
  result.splice(index < 0 ? cues.length : index + 1, 0, cue);
  return result;
}

/** Keep graphemes intact and preserve the entire text and original interval. */
export function splitSubtitleCue(cue: AssemblySubtitleCue, id: string): [AssemblySubtitleCue, AssemblySubtitleCue] | null {
  if (!Number.isFinite(cue.startMs) || !Number.isFinite(cue.endMs) || cue.endMs - cue.startMs < MIN_CUE_MS * 2) return null;
  const characters = Array.from(new Intl.Segmenter("zh-CN", { granularity: "grapheme" }).segment(cue.text), item => item.segment);
  const middle = Math.ceil(characters.length / 2);
  // Avoid producing a whitespace-only half, which the save API would discard.
  for (let distance = 0; distance < characters.length; distance++) {
    for (const boundary of distance ? [middle - distance, middle + distance] : [middle]) {
      if (boundary <= 0 || boundary >= characters.length) continue;
      const first = characters.slice(0, boundary).join(""), second = characters.slice(boundary).join("");
      if (!first.trim() || !second.trim()) continue;
      const splitMs = Math.round((cue.startMs + cue.endMs) / 2);
      if (splitMs - cue.startMs < MIN_CUE_MS || cue.endMs - splitMs < MIN_CUE_MS) return null;
      return [{ ...cue, text: first, endMs: splitMs }, { ...cue, id, text: second, startMs: splitMs }];
    }
  }
  return null;
}

export function canSplitSubtitleCue(cue: AssemblySubtitleCue): boolean {
  return splitSubtitleCue(cue, cue.id) !== null;
}
