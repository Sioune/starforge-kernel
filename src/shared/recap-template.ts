/** 全剧共用的回顾 / 预告包装；不参与剧情、供应商或提示词契约。 */
export const RECAP_TEMPLATES = [
  { id: "original", label: "原版（不加包装）", description: "保留现有快闪，无角标和分隔转场。", version: 1, transitionMs: 0 },
  { id: "scifi", label: "科幻版 · 深空银辉", description: "深空光弧、厚重银字、光学闪耀与轻推镜转场。", version: 2, transitionMs: 900 },
  { id: "ancient", label: "古风版 · 墨韵流金", description: "青墨肌理、流金笔意、行书朱印与轻推镜转场。", version: 2, transitionMs: 1100 },
] as const;
export type RecapTemplateId = typeof RECAP_TEMPLATES[number]["id"];
export type RecapTemplate = typeof RECAP_TEMPLATES[number];
export function isRecapTemplateId(value: unknown): value is RecapTemplateId {
  return RECAP_TEMPLATES.some(template => template.id === value);
}
export function recapTemplate(value: unknown): RecapTemplate {
  return RECAP_TEMPLATES.find(template => template.id === value) ?? RECAP_TEMPLATES[0];
}
