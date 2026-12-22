/** Match saved dialogue to audible words; never replace the author's text. */
import { pinyin } from "pinyin-pro";

export type SpeechWord = { text: string; start: number; end: number; probability: number };
export type TimedCue = { id: string; kind: string; text: string; startMs: number; endMs: number };
export type CueAlignment = { cueId: string; matched: boolean; confidence: number; startMs?: number; endMs?: number; reason?: string };
export const SPEECH_ALIGNMENT_VERSION = "speech-words-v1";
export function speechText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

type SpeechToken = {
  char: string; startMs: number; endMs: number; probability: number;
  wordStart: boolean; wordEnd: boolean;
};
type LocalMatch = {
  score: number; firstNeedle: number; lastNeedle: number;
  spanStartMs: number; spanEndMs: number; phoneticMatches: number;
};
type BestMatch = LocalMatch & { needleLength: number };

const SPEECH_GROUP_GAP_MS = 1000;
const MIN_ACOUSTIC_PROBABILITY = 0.45;
const MIN_SPAN_MS = 100;
const MATCH_SCORE = 3;
const NEAR_SCORE = 2;
const MISMATCH_SCORE = -1;
const GAP_SCORE = -2;

const readingCache = new Map<string, string[]>();
const phoneticScoreCache = new Map<string, number>();

function isHan(char: string): boolean {
  return /[\u3400-\u9fff]/u.test(char);
}

/** All standard readings, without tones. Polyphones are handled per character
 * because ASR word segmentation cannot be trusted to pick the right reading. */
function readingAlternatives(char: string): string[] {
  const cached = readingCache.get(char);
  if (cached) return cached;
  const raw = isHan(char)
    ? pinyin(char, { toneType: "none", type: "array", multiple: true }) as string[]
    : [char];
  const readings = [...new Set(raw.map(value => String(value).toLowerCase().replace(/ü/gu, "v")).filter(Boolean))];
  const result = readings.length ? readings : [char];
  readingCache.set(char, result);
  return result;
}

/** A single syllable edit catches common near-homophones such as 构/顾 (gou/gu),
 * while exact tone-free readings catch 魁/葵 and 石砾/实力. */
function nearSyllable(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length === b.length) { i++; j++; }
    else if (a.length > b.length) i++;
    else j++;
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

function phoneticScore(a: string, b: string): number {
  if (a === b) return MATCH_SCORE;
  const cacheKey = a + "\u0000" + b;
  const cached = phoneticScoreCache.get(cacheKey);
  if (cached !== undefined) return cached;
  let score = MISMATCH_SCORE;
  const left = readingAlternatives(a), right = readingAlternatives(b);
  if (left.some(reading => right.includes(reading))) score = MATCH_SCORE;
  else if (left.some(reading => right.some(other => nearSyllable(reading, other)))) score = NEAR_SCORE;
  phoneticScoreCache.set(cacheKey, score);
  return score;
}

function buildSpeechTokens(words: SpeechWord[], durationMs: number): { tokens: SpeechToken[]; charDurations: number[] } {
  const tokens: SpeechToken[] = [];
  const charDurations: number[] = [];
  for (const word of words) {
    if (!Number.isFinite(word.start) || !Number.isFinite(word.end) || !Number.isFinite(word.probability)
      || word.probability < 0 || word.probability > 1 || word.start < 0 || word.end <= word.start
      || word.end * 1000 > durationMs + 250) continue;
    const chars = Array.from(speechText(word.text));
    if (!chars.length) continue;
    const startMs = Math.round(word.start * 1000);
    const endMs = Math.min(durationMs, Math.round(word.end * 1000));
    charDurations.push(Math.max(1, (endMs - startMs) / chars.length));
    chars.forEach((char, index) => tokens.push({
      char, startMs, endMs, probability: word.probability,
      wordStart: index === 0, wordEnd: index === chars.length - 1,
    }));
  }
  return { tokens, charDurations };
}

/** Short pauses inside a sentence are common; a longer gap is a new utterance.
 * Keeping local alignment inside one utterance prevents the nearest sentence
 * from swallowing the first word of the next sentence. */
function speechGroups(tokens: SpeechToken[]): SpeechToken[][] {
  const groups: SpeechToken[][] = [];
  let current: SpeechToken[] = [], currentEnd = 0;
  for (const token of tokens) {
    if (current.length && token.startMs - currentEnd > SPEECH_GROUP_GAP_MS) {
      groups.push(current); current = [];
    }
    current.push(token);
    currentEnd = Math.max(currentEnd || token.startMs, token.endMs);
  }
  if (current.length) groups.push(current);
  return groups;
}

function median(values: number[]): number {
  if (!values.length) return 140;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** Local (Smith-Waterman) phonetic alignment inside one speech utterance.
 * Unlike the old greedy whole-cue edit distance, a missing suffix or prefix is
 * allowed for free, and an adjacent sentence's first word is never consumed as
 * a cheap substitution just to improve the previous cue's confidence. */
function localMatch(needle: string[], group: SpeechToken[]): LocalMatch | undefined {
  const n = needle.length, m = group.length;
  if (!n || !m) return undefined;
  const dp = Array.from({ length: n + 1 }, () => new Int16Array(m + 1));
  let best = 0, bestI = 0, bestJ = 0;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const score = Math.max(0,
        dp[i - 1][j - 1] + phoneticScore(needle[i - 1], group[j - 1].char),
        dp[i - 1][j] + GAP_SCORE,
        dp[i][j - 1] + GAP_SCORE,
      );
      dp[i][j] = score;
      if (score > best) { best = score; bestI = i; bestJ = j; }
    }
  }
  if (best <= 0) return undefined;
  const pairs: Array<[number, number]> = [];
  let i = bestI, j = bestJ;
  while (i > 0 && j > 0 && dp[i][j] > 0) {
    const score = phoneticScore(needle[i - 1], group[j - 1].char);
    if (dp[i - 1][j - 1] + score === dp[i][j]) {
      pairs.push([i - 1, j - 1]); i--; j--;
    } else if (dp[i - 1][j] + GAP_SCORE === dp[i][j]) i--;
    else if (dp[i][j - 1] + GAP_SCORE === dp[i][j]) j--;
    else break;
  }
  pairs.reverse();
  if (!pairs.length) return undefined;
  const firstNeedle = pairs[0][0], lastNeedle = pairs[pairs.length - 1][0];
  const firstToken = pairs[0][1], lastToken = pairs[pairs.length - 1][1];
  // Never invent a boundary in the middle of an acoustic word (manual splits
  // of a single recognized word stay unaligned instead of getting fake times).
  if (!group[firstToken].wordStart || !group[lastToken].wordEnd) return undefined;
  const scores = pairs.map(([needleIndex, tokenIndex]) =>
    phoneticScore(needle[needleIndex], group[tokenIndex].char));
  const phoneticMatches = scores.filter(score => score >= NEAR_SCORE).length;
  // Near-homophones help inside a longer sentence, but a one-syllable cue
  // cannot be allowed to match merely because 爹(die) and 别(bie) differ by one
  // letter. Require at least one exact/tone-free-homophone match in every
  // accepted span, including short lines.
  const exactMatches = scores.filter(score => score === MATCH_SCORE).length;
  if (exactMatches === 0) return undefined;
  const minimumMatches = n <= 2 ? n : Math.max(2, Math.ceil(n / 3));
  if (phoneticMatches < minimumMatches) return undefined;
  const spanStartMs = group[firstToken].startMs, spanEndMs = group[lastToken].endMs;
  if (spanEndMs - spanStartMs < MIN_SPAN_MS) return undefined;
  const acoustic = group.slice(firstToken, lastToken + 1)
    .reduce((sum, token) => sum + token.probability, 0) / (lastToken - firstToken + 1);
  if (acoustic < MIN_ACOUSTIC_PROBABILITY) return undefined;
  return { score: best, firstNeedle: firstNeedle, lastNeedle: lastNeedle, spanStartMs, spanEndMs, phoneticMatches };
}

export function matchSpeechCues<T extends TimedCue>(cues: T[], words: SpeechWord[], durationMs: number) {
  const { tokens, charDurations } = buildSpeechTokens(words, durationMs);
  const groups = speechGroups(tokens);
  const estimatedCharMs = median(charDurations);
  const aligned = new Map<string, T>();
  const evidence: CueAlignment[] = [];

  for (const cue of cues.filter(c => c.kind !== "character").slice().sort((a,b) => a.startMs-b.startMs)) {
    const needle = Array.from(speechText(cue.text));
    const n = needle.length;
    const candidates: Array<{ match: BestMatch; distance: number }> = [];
    for (const group of groups) {
      if (group.length === 0) continue;
      const groupStart = group[0].startMs, groupEnd = group[group.length - 1].endMs;
      if (groupEnd < cue.startMs - 12000 || groupStart > cue.endMs + 12000) continue;
      const match = localMatch(needle, group);
      if (!match) continue;
      candidates.push({ match: { ...match, needleLength: n }, distance: Math.abs(match.spanStartMs - cue.startMs) });
    }
    candidates.sort((a, b) => b.match.score - a.match.score || a.distance - b.distance);
    const best = candidates[0]?.match;
    if (!best) {
      evidence.push({ cueId: cue.id, matched: false, confidence: 0, reason: "语音与字幕文字匹配不足，保留原时间" });
      continue;
    }
    // If ASR missed a sentence prefix/suffix (rare low-confidence words or
    // punctuation-like fillers), extend the matched audio interval by the
    // observed median speaking rate rather than leaving the whole cue at the
    // old, now-conflicting planned time.
    const missingBefore = best.firstNeedle;
    const missingAfter = n - 1 - best.lastNeedle;
    let startMs = Math.round(best.spanStartMs - missingBefore * estimatedCharMs);
    let endMs = Math.round(best.spanEndMs + missingAfter * estimatedCharMs);
    startMs = Math.max(0, startMs);
    endMs = Math.max(0, Math.min(durationMs, endMs));
    if (endMs < startMs + MIN_SPAN_MS) {
      evidence.push({ cueId: cue.id, matched: false, confidence: 0, reason: "语音区间过短，保留原时间" });
      continue;
    }
    aligned.set(cue.id, { ...cue, startMs, endMs });
    evidence.push({ cueId: cue.id, matched: true,
      confidence: Number((best.phoneticMatches / Math.max(1, n)).toFixed(4)), startMs, endMs });
  }
  return { cues: cues.map(c => aligned.get(c.id) ?? ({...c})), evidence,
    matched: evidence.filter(item => item.matched).length, total: evidence.length };
}
