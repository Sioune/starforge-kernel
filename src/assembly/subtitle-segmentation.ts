/**
 * 字幕断句与时间轴分配（纯函数，可在浏览器/服务端复用）。
 *
 * 目标：
 * - 断句合理：先按句末标点（。！？；…）切分，过长再按句中停顿（，、：）切分，最后才硬切；
 * - 长度合理：每段不超过 maxChars 个"等效字符"，过短片段与相邻片段合并；
 * - 时间轴自动匹配：按字符权重分配原时间段，保证最短停留、最大语速（CPS），且不重叠。
 *
 * 只处理对白/旁白；人物名片（kind=character）不参与切分。
 */

export type SubtitleSegmentOptions = {
  /** 单段最大等效字符数（中日韩 1 个算 1，ASCII 字母数字约 0.55）。 */
  maxChars?: number;
  /** 单段最小字符数，过短会与相邻段合并。 */
  minChars?: number;
  /** 单段最短停留（毫秒）。 */
  minDurationMs?: number;
  /** 长字幕放宽后仍可单条显示的额外字符数（只对长字幕生效）。 */
  singleCueExtra?: number;
  /** 单段最长停留（毫秒）。 */
  maxDurationMs?: number;
  /** 最大阅读速度（等效字符/秒）。 */
  maxCps?: number;
};

export const DEFAULT_SUBTITLE_SEGMENT_OPTIONS: Required<SubtitleSegmentOptions> = {
  maxChars: 20,
  minChars: 6,
  minDurationMs: 720,
  maxDurationMs: 7000,
  maxCps: 9,
  singleCueExtra: 2,
};

const SENTENCE_END = /[。！？!?…；;]/u;
const CLAUSE_END = /[，、：:,—]/u;
const ASCII_WORD = /[A-Za-z0-9_]/u;

export function subtitleCharWeight(char: string): number {
  if (!char) return 0;
  if (/\s/u.test(char)) return 0.25;
  if (ASCII_WORD.test(char)) return 0.55;
  return 1;
}

export function subtitleTextWeight(text: string): number {
  return Array.from(String(text ?? "")).reduce((sum, char) => sum + subtitleCharWeight(char), 0);
}

function optionsOf(options?: SubtitleSegmentOptions): Required<SubtitleSegmentOptions> {
  return {
    maxChars: Math.max(6, Math.min(48, Math.round(options?.maxChars ?? DEFAULT_SUBTITLE_SEGMENT_OPTIONS.maxChars))),
    minChars: Math.max(2, Math.min(24, Math.round(options?.minChars ?? DEFAULT_SUBTITLE_SEGMENT_OPTIONS.minChars))),
    minDurationMs: Math.max(200, Math.round(options?.minDurationMs ?? DEFAULT_SUBTITLE_SEGMENT_OPTIONS.minDurationMs)),
    maxDurationMs: Math.max(1000, Math.round(options?.maxDurationMs ?? DEFAULT_SUBTITLE_SEGMENT_OPTIONS.maxDurationMs)),
    maxCps: Math.max(3, Math.min(30, Number(options?.maxCps ?? DEFAULT_SUBTITLE_SEGMENT_OPTIONS.maxCps))),
    singleCueExtra: Math.max(0, Math.min(6, Math.round(options?.singleCueExtra ?? DEFAULT_SUBTITLE_SEGMENT_OPTIONS.singleCueExtra))),
  };
}

function splitAfterMarks(text: string, mark: RegExp): string[] {
  const parts: string[] = [];
  let current = "";
  for (const char of Array.from(text)) {
    current += char;
    // 连续的句末标点（……、！？）跟随同一句，不在中间断开。
    if (mark.test(char) && !mark.test(current.slice(0, -1).slice(-1) || "")) {
      parts.push(current);
      current = "";
    }
  }
  if (current) parts.push(current);
  return parts.filter(Boolean);
}

/** 在字符位置附近找一个不会切断 ASCII 单词/数字的切点。 */
function safeCutIndex(text: string, index: number): number {
  const chars = Array.from(text);
  const clamp = (value: number) => Math.max(1, Math.min(chars.length - 1, value));
  let at = clamp(index);
  const boundary = (pos: number) => {
    const left = chars[pos - 1] ?? "";
    const right = chars[pos] ?? "";
    return !(ASCII_WORD.test(left) && ASCII_WORD.test(right));
  };
  if (boundary(at)) return at;
  for (let offset = 1; offset <= 4; offset += 1) {
    if (boundary(clamp(at - offset))) return clamp(at - offset);
    if (boundary(clamp(at + offset))) return clamp(at + offset);
  }
  return at;
}

function hardSplit(text: string, maxChars: number): string[] {
  const chars = Array.from(text);
  const parts: string[] = [];
  const STRONG_CLAUSE = /[，、：:,—]/u;
  const WEAK_CLAUSE = /[、—]/u;
  let index = 0;
  while (index < chars.length) {
    let size = 0;
    let end = index;
    while (end < chars.length && size + subtitleCharWeight(chars[end]) <= maxChars) {
      size += subtitleCharWeight(chars[end]);
      end += 1;
    }
    if (end <= index) end = index + 1;
    // 优先在"逗号/冒号"这类强停顿处收尾；只有顿号/破折号时再退而求其次，
    // 不要把顿号留在段尾（读起来像句子没说完）。
    let cut = 0;
    for (let probe = end; probe > index + 1; probe -= 1) {
      const previous = chars[probe - 1] ?? "";
      if (STRONG_CLAUSE.test(previous) && !WEAK_CLAUSE.test(previous)) { cut = probe; break; }
    }
    if (!cut) {
      for (let probe = end; probe > index + 1; probe -= 1) {
        if (STRONG_CLAUSE.test(chars[probe - 1] ?? "")) { cut = probe; break; }
      }
    }
    if (!cut) cut = end < chars.length ? safeCutIndex(chars.join(""), end) : end;
    parts.push(chars.slice(index, cut).join(""));
    index = cut;
  }
  // 段尾不保留顿号/破折号：把它们移到下一段开头。
  for (let i = 0; i < parts.length - 1; i += 1) {
    const tail = Array.from(parts[i]);
    while (tail.length > 1 && WEAK_CLAUSE.test(tail[tail.length - 1] ?? "")) {
      const mark = tail.pop() as string;
      parts[i + 1] = mark + parts[i + 1];
    }
    parts[i] = tail.join("");
  }
  return parts.filter(part => part.trim().length > 0);
}

/** 去掉段尾标点（句号/问号/感叹号/分号/逗号/顿号/引号等）：字幕最后不显示标点。 */
export function stripTrailingPunctuation(text: string): string {
  let value = String(text ?? "").replace(/\s+/gu, " ").trim();
  // 循环处理"…。"、""！”"这类组合，直到尾部没有可去掉的标点。
  for (let guard = 0; guard < 4; guard += 1) {
    const next = value.replace(/[。！？!?…；;，、：:,.~～—\-）)」』””"']+$/u, "").trim();
    if (next === value) break;
    value = next;
  }
  return value;
}

/**
 * 把一句过长的文字切成若干段。
 *
 * 规则（按产品要求）：
 * - 段尾一律不带标点；
 * - 单条最多 maxChars 个等效字符，长字幕放宽 singleCueExtra（默认 2）个字符后
 *   仍可单条显示时就不拆；
 * - 需要拆时优先均匀拆成 2 条（在标点处断开），只有仍然超长才继续拆。
 */
export function splitSubtitleText(text: string, options?: SubtitleSegmentOptions): string[] {
  const opts = optionsOf(options);
  const normalized = String(text ?? "").replace(/\s+/gu, " ").trim();
  if (!normalized) return [];
  const limit = opts.maxChars + opts.singleCueExtra;
  if (subtitleTextWeight(normalized) <= limit) return [stripTrailingPunctuation(normalized)];

  const balanced = splitIntoBalancedPair(normalized, opts.maxChars);
  if (balanced) return balanced.map(stripTrailingPunctuation).filter(Boolean);

  const sentences = splitAfterMarks(normalized, SENTENCE_END);
  const pieces: string[] = [];
  for (const sentence of sentences) {
    if (subtitleTextWeight(sentence) <= opts.maxChars) { pieces.push(sentence); continue; }
    const clauses = splitAfterMarks(sentence, /[，：:]/u);
    let buffer = "";
    const flush = () => { if (buffer.trim()) pieces.push(buffer.trim()); buffer = ""; };
    for (const clause of clauses) {
      if (subtitleTextWeight(buffer + clause) <= opts.maxChars) { buffer += clause; continue; }
      flush();
      if (subtitleTextWeight(clause) <= opts.maxChars) { buffer = clause; continue; }
      for (const part of hardSplit(clause, opts.maxChars)) pieces.push(part.trim());
    }
    flush();
  }

  for (let i = 0; i < pieces.length; i += 1) pieces[i] = stripTrailingPunctuation(pieces[i]);

  // 合并过短片段，但不超过上限。
  const merged: string[] = [];
  for (const piece of pieces) {
    if (!piece) continue;
    const previous = merged[merged.length - 1];
    if (previous && subtitleTextWeight(previous) < opts.minChars
      && subtitleTextWeight(previous + piece) <= opts.maxChars) {
      merged[merged.length - 1] = previous + piece;
      continue;
    }
    merged.push(piece);
  }
  return merged.length ? merged : [stripTrailingPunctuation(normalized)];
}

/**
 * 在标点处把长句尽量均匀地一分为二。找不到合适的切点返回 null。
 * 优先句末标点（。！？；），其次句中停顿（，：），最后才硬切。
 */
function splitIntoBalancedPair(text: string, maxChars: number): string[] | null {
  const chars = Array.from(text);
  const total = subtitleTextWeight(text);
  const half = total / 2;
  const STRONG = /[。！？!?…；;]/u;
  const CLAUSE = /[，、：:,—]/u;
  let best: { cut: number; score: number } | null = null;
  let weight = 0;
  for (let index = 1; index < chars.length; index += 1) {
    weight += subtitleCharWeight(chars[index - 1]);
    const previous = chars[index - 1];
    if (!STRONG.test(previous) && !CLAUSE.test(previous)) continue;
    const left = weight;
    const right = total - left;
    // 两侧都必须能放进一条字幕（含放宽量），且不能短到没有意义。
    if (left > maxChars + 2 || right > maxChars + 2) continue;
    if (left < 2 || right < 2) continue;
    // 越接近中点越好；句末标点比句中停顿更优。
    const score = Math.abs(left - half) - (STRONG.test(previous) ? 1.5 : 0);
    if (!best || score < best.score) best = { cut: index, score };
  }
  if (!best) return null;
  const left = chars.slice(0, best.cut).join("").trim();
  const right = chars.slice(best.cut).join("").trim();
  if (!left || !right) return null;
  return [left, right];
}


/** 按字符权重把 [startMs,endMs] 分配给各段，保证最短停留、最长停留与最大语速。 */
export function allocateSegmentTimings(
  texts: string[],
  startMs: number,
  endMs: number,
  options?: SubtitleSegmentOptions,
): Array<{ text: string; startMs: number; endMs: number }> {
  const opts = optionsOf(options);
  const list = texts.filter(text => String(text ?? "").trim().length > 0);
  if (!list.length) return [];
  const from = Math.max(0, Math.round(startMs));
  const to = Math.max(from + 300, Math.round(endMs));
  const window = to - from;
  const weights = list.map(text => Math.max(0.5, subtitleTextWeight(text)));
  const totalWeight = weights.reduce((sum, value) => sum + value, 0);

  const minDuration = Math.min(opts.minDurationMs, Math.floor(window / list.length));
  let durations = weights.map(weight => Math.max(minDuration, Math.min(opts.maxDurationMs, Math.round(window * weight / totalWeight))));
  // 语速上限：太短的段至少要有 文本/最大语速 的时长。
  durations = durations.map((duration, index) => Math.max(duration, Math.ceil(weights[index] / opts.maxCps * 1000)));
  // 对齐总时长：超出的按比例压缩（不低于 minDuration），不足的补到最大段。
  let sum = durations.reduce((a, b) => a + b, 0);
  if (sum > window) {
    const floorTotal = minDuration * list.length;
    const compressible = durations.reduce((acc, value) => acc + Math.max(0, value - minDuration), 0);
    const budget = Math.max(floorTotal, window);
    if (compressible > 0 && budget > floorTotal) {
      const scale = (budget - floorTotal) / compressible;
      durations = durations.map(value => minDuration + Math.round((value - minDuration) * scale));
    }
  }
  sum = durations.reduce((a, b) => a + b, 0);
  if (sum < window) durations[durations.length - 1] += window - sum;

  let cursor = from;
  const result = list.map((text, index) => {
    const start = cursor;
    const end = index === list.length - 1 ? to : Math.min(to, cursor + durations[index]);
    cursor = end;
    return { text, startMs: start, endMs: end };
  });
  // 极端情况下（窗口过短）保证单调且不重叠。
  for (let index = 1; index < result.length; index += 1) {
    if (result[index].startMs < result[index - 1].endMs) result[index].startMs = result[index - 1].endMs;
    if (result[index].endMs <= result[index].startMs) result[index].endMs = Math.min(to, result[index].startMs + 200);
  }
  return result;
}

/** 对已有字幕轨做断句与时间分配；人物名片不参与。 */
export function segmentSubtitleCues<T extends { id: string; kind: string; text: string; startMs: number; endMs: number }>(
  cues: T[],
  options?: SubtitleSegmentOptions,
): T[] {
  const out: T[] = [];
  for (const cue of cues) {
    if (cue.kind === "character" || !String(cue.text ?? "").trim()) { out.push(cue); continue; }
    const texts = splitSubtitleText(cue.text, options);
    if (texts.length <= 1) { out.push({ ...cue, text: stripTrailingPunctuation(cue.text) }); continue; }
    const timings = allocateSegmentTimings(texts, cue.startMs, cue.endMs, options);
    timings.forEach((timing, index) => {
      out.push({ ...cue, id: `${cue.id}-s${index + 1}`, text: timing.text, startMs: timing.startMs, endMs: timing.endMs });
    });
  }
  return out.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}
