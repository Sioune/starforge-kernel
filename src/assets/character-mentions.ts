// 资产名也可能只是界面/流程名称的一部分；这种用法不代表人物在画面中出场。
export function hasVisibleCharacterMention(name: string, text: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // “苏靖玉佩”说的是所属道具，不代表苏靖本人入镜。仍允许同段文字里后续独立出场被识别。
  const matches = text.matchAll(new RegExp(escaped, "gu"));
  for (const match of matches) {
    const before = text.slice(Math.max(0, match.index - 12), match.index);
    const after = text.slice(match.index + match[0].length);
    // 记录上的姓名和对白中的比较不等于该人物实际出场。
    if (/^(?:公投|投票|入口|界面|系统|记录|玉佩|(?:的)?(?:名字|姓名|皇帝身份))/.test(after)) continue;
    if (/(?:越来越像|变得像|(?:不能|不要|不得|不可|无需|禁止)(?:直接)?(?:刺杀|杀害|杀|伤害))$/.test(before)) continue;
    return true;
  }
  return false;
}
