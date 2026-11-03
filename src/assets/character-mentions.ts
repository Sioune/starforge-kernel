// 资产名也可能只是界面/流程名称的一部分；这种用法不代表人物在画面中出场。
export function hasVisibleCharacterMention(name: string, text: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // “苏靖玉佩”说的是所属道具，不代表苏靖本人入镜。仍允许同段文字里后续独立出场被识别。
  const matches = text.matchAll(new RegExp(escaped, "gu"));
  for (const match of matches) {
    const before = text.slice(Math.max(0, match.index - 40), match.index);
    const after = text.slice(match.index + match[0].length);
    // 记录上的姓名和对白中的比较不等于该人物实际出场。
    if (/^(?:公投|投票|入口|界面|系统|记录|玉佩|(?:的)?(?:名字|姓名|皇帝身份))/.test(after)) continue;
    if (/(?:越来越像|变得像|(?:不能|不要|不得|不可|无需|禁止)(?:直接)?(?:刺杀|杀害|杀|伤害))$/.test(before)) continue;
    // 讲述或改写因果、计划时提到要阻止谁，并不等于镜头中真的出现了他。
    // 单独的“阻止某人”仍可能是画面中的动作，不能一概忽略。
    if (/(?:因果|计划|目标|目的|任务|方案|办法)(?:改为|是|为|要|：|:)(?:阻止|防止|避免|不让|别让)$/.test(before)) continue;
    return true;
  }
  return false;
}
