// 资产名也可能只是界面/流程名称的一部分；这种用法不代表人物在画面中出场。
export function hasVisibleCharacterMention(name: string, text: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // “苏靖玉佩”说的是所属道具，不代表苏靖本人入镜。仍允许同段文字里后续独立出场被识别。
  return new RegExp(`${escaped}(?!公投|投票|入口|界面|系统|记录|玉佩)`, "u").test(text);
}
