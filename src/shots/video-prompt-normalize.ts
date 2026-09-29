/**
 * Deterministic cleanup, not a creative rewrite. Only entire standalone sentences
 * made of known style/negative boilerplate are removed. Authored actions, quoted
 * speech, named entities and time labels do not match the grammar and stay intact.
 */
export function normalizeVideoPromptBoilerplate(prompt: string): { prompt: string; removed: string[] } {
  const style = /^(?:整体(?:保持|采用)?|保持|采用)?(?:真人(?:古装)?电视剧质感|真人电影质感|电影级质感|写实电影质感|电影感|写实风格)$/u;
  const negative = /^(?:(?:无|不要|禁止|不得出现|不出现|避免)(?:字幕|网格|水印|边框|编号|标签|画中画|分屏))(?:(?:[、，,；;]|和|及)(?:(?:无|不要|禁止|不得出现|不出现|避免))?(?:字幕|网格|水印|边框|编号|标签|画中画|分屏))*$/u;
  const removed: string[] = [];
  const quotes = [...prompt.matchAll(/「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"]*"/gu)]
    .map((match) => ({ start: match.index!, end: match.index! + match[0].length }));
  const normalized = prompt.replace(/[^\n。！？!?]+[。！？!?]?/gu, (part, offset: number) => {
    const body = part.trim().replace(/[。！？!?]$/u, "").trim();
    if (!quotes.some((quote) => offset < quote.end && offset + part.length > quote.start)
      && (style.test(body) || negative.test(body))) { removed.push(part.trim()); return ""; }
    return part;
  });
  return { prompt: removed.length ? normalized.replace(/\n[ \t]*\n/gu, "\n").trim() : prompt, removed };
}
