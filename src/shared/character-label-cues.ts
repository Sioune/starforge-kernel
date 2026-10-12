type CharacterCue = {
  id: string;
  kind: string;
  speaker: string;
  text: string;
  startMs: number;
  endMs: number;
  characterLabelId?: string;
  anchor?: unknown;
  styleId?: unknown;
  fadeMs?: number;
};

/** Apply label content to authored cues; default timing belongs only to new cards. */
export function mergeCharacterLabelCues<T extends CharacterCue>(existing: T[], generated: T[]): T[] {
  const cards = generated.filter(cue => cue.kind === "character");
  const used = new Set<T>();
  const cues = existing.flatMap(cue => {
    if (cue.kind !== "character") return [cue];
    const card = cards.find(card => cue.characterLabelId
      ? card.characterLabelId === cue.characterLabelId
      : card.speaker === cue.speaker);
    if (!card) return [];
    used.add(card);
    // Preserve identity, timing and shot association, including manually split cards.
    return [{ ...cue, speaker: card.speaker, text: card.text, characterLabelId: card.characterLabelId,
      anchor: card.anchor, styleId: card.styleId, fadeMs: card.fadeMs } as T];
  });
  cues.push(...cards.filter(card => !used.has(card)));
  return cues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}
