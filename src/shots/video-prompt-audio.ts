export type PromptAudioLine = { speaker?: string; line?: string; startSec?: number; endSec?: number };
type Occurrence = { line: string; start: number; end: number };

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A confirmed long utterance owns its entire range, including shorter quoted lines. */
function utterances(prompt: string, lines: string[]): Occurrence[] {
  const quotes = [...prompt.matchAll(/「([^」]*)」|『([^』]*)』|“([^”]*)”|‘([^’]*)’|"([^"\n]*)"/gu)]
    .map((match) => ({ start: match.index!, end: match.index! + match[0].length,
      content: match.slice(1).find((value) => value !== undefined)!.trim() }));
  const found: Occurrence[] = [];
  for (const line of [...new Set(lines)].sort((a, b) => b.length - a.length)) {
    for (let start = prompt.indexOf(line); start >= 0; start = prompt.indexOf(line, start + line.length)) {
      const end = start + line.length;
      if (found.some((other) => start < other.end && end > other.start)) continue;
      // A fragment of another quoted utterance cannot stand in for a complete line.
      if (quotes.some((quote) => quote.start < start && quote.end > end && quote.content !== line)) continue;
      found.push({ line, start, end });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

function occurrenceContext(prompt: string, occurrence: Occurrence, all: Occurrence[]): string {
  const index = all.indexOf(occurrence);
  let start = Math.max(0, occurrence.start - 120, all[index - 1]?.end ?? 0);
  let end = Math.min(prompt.length, occurrence.end + 140, all[index + 1]?.start ?? prompt.length);
  // Do not borrow a speaker or time label from an adjacent action stage.
  for (const header of prompt.matchAll(/【\d+(?:\.\d+)?\s*[-–—－]\s*\d+(?:\.\d+)?秒[^】]*】/gu)) {
    if (header.index! < occurrence.start) start = Math.max(start, header.index!);
    else { end = Math.min(end, header.index!); break; }
  }
  return prompt.slice(start, end);
}

function lineIssues(context: string, entry: PromptAudioLine, narration: boolean): string[] {
  const line = String(entry.line ?? "").trim();
  const start = Number(entry.startSec), end = Number(entry.endSec);
  const compact = context.replace(/\s+/g, "").replace(/[–—－]/g, "-");
  const startLabel = escapePattern(String(start)), endLabel = escapePattern(String(end));
  const exactTime = new RegExp(`(?<![\\d.])(?:第)?${startLabel}-${endLabel}秒`, "u").test(compact);
  const naturalTime = !narration && new RegExp(
    `(?<![\\d.])(?:第)?${startLabel}秒.{0,${Math.max(100, line.length + 60)}}(?:持续至|直到|延续至|说到|说完(?:于)?)(?:第)?${endLabel}秒`, "u",
  ).test(compact);
  const issues: string[] = [];
  if (!narration && entry.speaker && !context.includes(entry.speaker)) {
    issues.push(`台词「${line}」必须标明说话者${entry.speaker}`);
  }
  if (!exactTime && !naturalTime) {
    issues.push(narration
      ? `旁白「${line}」必须标注并保持原始时间 ${start}-${end} 秒`
      : `台词「${line}」必须标注并保持原始时间 ${start}-${end} 秒，不得拆改时段`);
  }
  if (narration && (!/(?:画外|旁白)/u.test(context) || !/(?:不做|无需|禁止).{0,8}口型/u.test(context))) {
    issues.push(`旁白「${line}」必须明确标注为画外音且不做人物口型`);
  }
  return issues;
}

export function videoPromptAudioIssues(prompt: string, dialogue: PromptAudioLine[], narration: PromptAudioLine[]): string[] {
  const entries = [...dialogue.map((entry) => ({ entry, narration: false })),
    ...narration.map((entry) => ({ entry, narration: true }))]
    .filter(({ entry }) => String(entry.line ?? "").trim());
  const expected = new Map<string, number>();
  for (const { entry } of entries) {
    const line = String(entry.line).trim();
    expected.set(line, (expected.get(line) ?? 0) + 1);
  }
  const occurrences = utterances(prompt, [...expected.keys()]);
  const issues: string[] = [];
  for (const [line, count] of expected) {
    if (occurrences.filter((item) => item.line === line).length > count) {
      issues.push(`对白/旁白重复：「${line}」只能按确认分镜出现${count}次`);
    }
  }
  // Match each occurrence once to a complete line AND its confirmed speaker/time.
  // Maximum matching prevents identical dialogue/narration text from borrowing one occurrence twice.
  const candidates = entries.map(({ entry, narration }) => occurrences
    .map((occurrence, index) => ({ occurrence, index }))
    .filter(({ occurrence }) => occurrence.line === String(entry.line).trim())
    .map(({ occurrence, index }) => ({ index, issues: lineIssues(occurrenceContext(prompt, occurrence, occurrences), entry, narration) })));
  const owner = new Map<number, number>();
  const matched = new Map<number, number>();
  function assign(entryIndex: number, visited: Set<number>): boolean {
    for (const candidate of candidates[entryIndex]) {
      if (candidate.issues.length || visited.has(candidate.index)) continue;
      visited.add(candidate.index);
      const previous = owner.get(candidate.index);
      if (previous === undefined || assign(previous, visited)) {
        owner.set(candidate.index, entryIndex);
        matched.set(entryIndex, candidate.index);
        return true;
      }
    }
    return false;
  }
  for (let i = 0; i < entries.length; i++) assign(i, new Set());
  for (let i = 0; i < entries.length; i++) {
    if (matched.has(i)) continue;
    const { entry, narration } = entries[i];
    const available = candidates[i].filter((candidate) => !owner.has(candidate.index));
    const best = available.sort((a, b) => a.issues.length - b.issues.length)[0];
    if (best) { owner.set(best.index, i); issues.push(...best.issues); }
    else issues.push(`${narration ? "旁白" : "台词"}没有逐字完整出现：「${String(entry.line).trim()}」`);
  }
  return issues;
}
