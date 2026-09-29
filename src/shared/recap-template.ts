/** 全剧共用的回顾 / 预告包装；不参与剧情、供应商或提示词契约。 */
export const RECAP_TEMPLATES = [
  { id: "original", label: "原版（不加包装）", description: "保留现有快闪，无角标和分隔转场。", version: 1, transitionMs: 0 },
  { id: "scifi", label: "科幻版 · 冷光银字", description: "深空墨蓝、银白字、冷光角标与光扫转场。", version: 1, transitionMs: 900 },
  { id: "ancient", label: "古风版 · 墨金帘幕", description: "墨色绢纹、金色楷字、朱印角标与帘幕转场。", version: 1, transitionMs: 1100 },
] as const;
export type RecapTemplateId = typeof RECAP_TEMPLATES[number]["id"];
export type RecapTemplate = typeof RECAP_TEMPLATES[number];
export function isRecapTemplateId(value: unknown): value is RecapTemplateId {
  return RECAP_TEMPLATES.some(template => template.id === value);
}
export function recapTemplate(value: unknown): RecapTemplate {
  return RECAP_TEMPLATES.find(template => template.id === value) ?? RECAP_TEMPLATES[0];
}
