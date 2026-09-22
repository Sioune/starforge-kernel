import type { ShotPanel } from "../domain.ts";

/** 关键帧总图固定为 2×2 四格，每格的角色只允许这四种。 */
export const FIXED_KEYFRAME_PANELS = [
  { position: "左上", role: "First", aliases: ["First", "首帧", "起始状态", "起始画面"] },
  { position: "右上", role: "过渡1", aliases: ["过渡1", "过渡状态1"] },
  { position: "左下", role: "过渡2", aliases: ["过渡2", "过渡状态2"] },
  { position: "右下", role: "Last", aliases: ["Last", "尾帧", "结束状态", "结束画面"] },
] as const;

const PANEL_MARKER_PATTERN = /(左上|右上|左下|右下)\s*[（(]\s*([^）)]{0,40}?)\s*[)）]\s*[:：]?/gu;
const TRAILING_SECTION_PATTERN = /阅读顺序必须按|【关键帧|关键帧总图绝不出现字幕|【参考图|【实际参考/;

/**
 * 从关键帧提示词正文里还原 2×2 四格结构。
 *
 * 关键帧提示词是人工可编辑的自由文本。只要正文仍严格按
 * 左上（First）→ 右上（过渡1）→ 左下（过渡2）→ 右下（Last）分段，
 * 就能把四格结构还原出来，供生视频提示词与流水线判定复用。
 * 任何一处不满足规范（缺格、顺序错、角色不可识别、描述过短）都返回 undefined，
 * 由调用方决定回退策略。
 */
export function panelsFromKeyframePrompt(text: string): ShotPanel[] | undefined {
  const source = String(text ?? "");
  if (!source.trim()) return undefined;
  const markers: { index: number; length: number; position: string; roleText: string }[] = [];
  const pattern = new RegExp(PANEL_MARKER_PATTERN.source, "gu");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    markers.push({ index: match.index, length: match[0].length, position: match[1] ?? "", roleText: match[2] ?? "" });
  }
  if (markers.length < 4) return undefined;
  const ordered = markers.slice(0, 4);
  const panels: ShotPanel[] = [];
  for (let i = 0; i < 4; i += 1) {
    const expected = FIXED_KEYFRAME_PANELS[i]!;
    const current = ordered[i]!;
    if (current.position !== expected.position) return undefined;
    if (!expected.aliases.find((alias) => current.roleText.includes(alias))) return undefined;
    const start = current.index + current.length;
    const end = i + 1 < 4 ? ordered[i + 1]!.index : source.length;
    const rawDescription = source.slice(start, end).replace(/\s+/gu, " ").trim();
    const cut = rawDescription.search(TRAILING_SECTION_PATTERN);
    const description = (cut > 0 ? rawDescription.slice(0, cut) : rawDescription).trim();
    if (description.length < 12) return undefined;
    panels.push({ position: expected.position, role: expected.role, description });
  }
  return panels;
}
