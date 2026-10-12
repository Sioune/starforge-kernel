export const CHARACTER_LABEL_STYLE_IDS = ["card-dark", "clean-white", "gold-title", "tech-cyan", "ink-scroll", "imperial-gold"] as const;
export type CharacterLabelStyleId = typeof CHARACTER_LABEL_STYLE_IDS[number];
export type AncientCharacterStyleId = "ink-scroll" | "imperial-gold";
export const ANCIENT_CHARACTER_THEMES = {
  "ink-scroll": { label: "宣纸墨韵", description: "纸笺轻展开 · 楷字墨色 · 朱砂点缀", nameFont: "KaiTi", nameSize: 52, nameColor: "#28231F", nameBold: false,
    subFont: "SimSun", subSize: 30, subColor: "#625447", background: "#F1E3C8", edge: "#BDA17A", accent: "#963C34" },
  "imperial-gold": { label: "墨金诏令", description: "细金框铺开 · 宋字金色 · 深墨底", nameFont: "SimSun", nameSize: 50, nameColor: "#F0D59A", nameBold: true,
    subFont: "SimSun", subSize: 30, subColor: "#E1D5BC", background: "#191B1C", edge: "#B18C4E", accent: "#B18C4E" },
} as const;
export const ANCIENT_CHARACTER_STYLE_IDS: readonly AncientCharacterStyleId[] = ["ink-scroll", "imperial-gold"];
export function isAncientCharacterStyle(style: unknown): style is AncientCharacterStyleId {
  return style === "ink-scroll" || style === "imperial-gold";
}

type Point = readonly [number, number];
export type AncientCardShape = { points: Point[]; color: string; opacity: number; trim?: boolean };
export type AncientCardLine = { text: string; x: number; y: number; font: string; size: number; color: string; bold: boolean };
const clean = (text: string) => text.replace(/[{}\\]/gu, "").replace(/\s+/gu, " ").trim();
const widthOf = (text: string, size: number) => Array.from(text).reduce((n, c) => n + (/[\x20-\x7E]/u.test(c) ? 0.62 : 1), 0) * size;
function linesFor(text: string, size: number, maxWidth: number): string[] {
  const lines: string[] = []; let line = "";
  for (const character of Array.from(clean(text))) {
    if (line && widthOf(line + character, size) > maxWidth) { lines.push(line); line = ""; }
    line += character;
  }
  if (line) lines.push(line);
  return lines;
}

/** Shared vector geometry and typography for the player, style samples and native ASS burn. */
export function ancientCharacterCard(style: AncientCharacterStyleId, name: string, subtitle: string, canvasWidth: number, canvasHeight: number) {
  const theme = ANCIENT_CHARACTER_THEMES[style];
  const scale = Math.min(canvasWidth / 832, canvasHeight / 1112);
  const nameSize = Math.max(12, Math.round(theme.nameSize * scale)), subSize = Math.max(10, Math.round(theme.subSize * scale));
  const padX = Math.max(6, Math.round(22 * scale)), padY = Math.max(4, Math.round(14 * scale)), gap = Math.max(4, Math.round(12 * scale));
  const textWidth = Math.max(nameSize, Math.min(canvasWidth * .56 - 2 * padX, 440 * scale));
  const names = linesFor(name, nameSize, textWidth), subtitles = linesFor(subtitle, subSize, textWidth);
  const w = Math.ceil(Math.max(nameSize * 2, ...names.map(line => widthOf(line, nameSize)), ...subtitles.map(line => widthOf(line, subSize))) + 2 * padX);
  const nameHeight = names.length * nameSize * 1.2;
  const h = Math.ceil(2 * padY + nameHeight + (subtitles.length ? gap + subtitles.length * subSize * 1.25 : 0));
  const shapes: AncientCardShape[] = [];
  const rect = (x: number, y: number, width: number, height: number, color: string, opacity = 1, trim = false) =>
    shapes.push({ points: [[x, y], [x + width, y], [x + width, y + height], [x, y + height]], color, opacity, trim });
  const stroke = Math.max(1, Math.round(2 * scale));
  if (style === "ink-scroll") {
    rect(0, 0, w, h, theme.edge, .95); rect(stroke, stroke, w - 2 * stroke, h - 2 * stroke, theme.background, .97);
    rect(stroke, stroke, Math.max(2, Math.round(4 * scale)), h - 2 * stroke, theme.accent);
    if (subtitles.length) rect(padX, padY + nameHeight + gap / 2, w - 2 * padX, Math.max(1, scale), theme.edge, .65);
    const seal = Math.max(5, Math.round(10 * scale)), x = w - padX + 3 * scale, y = padY;
    rect(x, y, seal, seal, theme.accent); rect(x + seal * .35, y + seal * .15, seal * .15, seal * .7, theme.background);
    rect(x + seal * .15, y + seal * .4, seal * .7, seal * .15, theme.background);
  } else {
    const cut = Math.max(3, Math.round(8 * scale));
    const bevel = (inset: number): Point[] => [[inset + cut, inset], [w - inset - cut, inset], [w - inset, inset + cut],
      [w - inset, h - inset - cut], [w - inset - cut, h - inset], [inset + cut, h - inset], [inset, h - inset - cut], [inset, inset + cut]];
    shapes.push({ points: bevel(0), color: theme.background, opacity: .94 });
    shapes.push({ points: bevel(0), color: theme.edge, opacity: 1, trim: true });
    shapes.push({ points: bevel(stroke), color: theme.background, opacity: 1, trim: true });
    if (subtitles.length) rect(padX, padY + nameHeight + gap / 2, Math.min(w - 2 * padX, nameSize * 2), Math.max(1, scale), theme.edge, .8, true);
  }
  const lines: AncientCardLine[] = [
    ...names.map((text, i) => ({ text, x: padX, y: padY + i * nameSize * 1.2, font: theme.nameFont, size: nameSize, color: theme.nameColor, bold: theme.nameBold })),
    ...subtitles.map((text, i) => ({ text, x: padX, y: padY + nameHeight + gap + i * subSize * 1.25, font: theme.subFont, size: subSize, color: theme.subColor, bold: false })),
  ];
  return { width: w, height: h, shapes, lines };
}

/** Exact cue-clock opacity/reveal, so seeking or pausing never restarts the entrance. */
export function ancientCharacterPhase(startMs: number, endMs: number, fadeMs: number, timeMs: number) {
  const fade = Math.max(0, Math.min(fadeMs, (endMs - startMs) / 3));
  const elapsed = timeMs - startMs, remaining = endMs - timeMs;
  if (elapsed < 0 || remaining <= 0) return { opacity: 0, reveal: 0, fade };
  const reveal = fade ? Math.max(0, Math.min(1, elapsed / fade)) : 1;
  return { opacity: Math.max(0, Math.min(reveal, fade ? remaining / fade : 1)), reveal, fade };
}
