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

/** A manual unmount is stronger evidence than a bare name in narrative prose.
 * Only block it for an affirmative, concrete depiction of the person in-frame.
 * A stated plan, discussion, quotation or ownership is not such evidence. */
export function hasExplicitVisualCharacter(name: string, text: string): boolean {
  if (!name.trim() || !text) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const unquoted = text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu, " ");
  for (const clause of unquoted.split(/[。！？；;\n]/u)) {
    for (const match of clause.matchAll(new RegExp(escaped, "gu"))) {
      const before = clause.slice(0, match.index);
      const after = clause.slice(match.index + match[0].length);
      if (/^(?:的)?(?:名字|姓名|身份|画像|照片|遗像|记录|书信|信件|信|遗物|玉佩|计划|命令|故事|消息|声音|传闻|公投|投票|入口|界面|系统)/u.test(after)) continue;
      if (/(?:冲上前|上前|伸手|扑上去|冲过去)[^，,。！？；;\n]{0,8}阻止$/u.test(before)) return true;
      // These clauses describe speech, thoughts, plans or hypothetical events;
      // a name within them does not establish an actor in the present shot.
      if (/(?:讲述|讲清|解释|说明|谈论|讨论|提及|提到|说出|谈起|议论|分析|想起|回想|担心|怀疑|猜测|预言|计划|打算|目标|目的|因果|意图|假如|如果|假设|为了|阻止|防止|避免|不让|别让|不能让|不许|禁止|越来越像|变得像)[^，,。！？；;\n]*$/u.test(before)) continue;
      if (/^(?:(?:正|正在|仍|依旧|已经|刚刚|随即|缓缓|突然|慢慢|独自|随后|又|也|则|从[^，,。！？；;\n]{0,12})\s*){0,4}(?:走入|走进|走来|进入|入场|入镜|出场|出现|站|坐|蹲|跪|躺|靠|立|转身|回头|抬手|伸手|挥手|举起|拿起|握住|抓住|放下|递出|接过|奔跑|跑|走向|走出|推门|开门|倒下|起身|点火|交谈|开口|身穿|身着|穿着|手持|面向|注视|望向|看向)/u.test(after)) return true;
      if (/^(?:抬眸|皱眉|微笑|冷笑|流泪|哭|笑|沉默|凝视|望着|低头|抬头|转头|抬眼|手握|双手|脸上|神情|面露|面容|眼神|目光|脸色|表情|身体|身影)/u.test(after)) return true;
      if (/^(?:在|位于|身处|处于)[^，,。！？；;\n]{0,16}(?:站|坐|蹲|跪|躺|画面|镜头|前景|中景|背景|门口|桌旁|殿内)/u.test(after)) return true;
      if (/(?:与|和|及|、)\s*$/u.test(before) && /^(?:两人|二人)?(?:对视|相视|并肩|同框|同处)/u.test(after)) return true;
      if (/^(?:与|和|及|、|，|,)[^。！？；;\n]{0,30}(?:同框|同处|围坐|围桌|站在|坐在|并肩|对峙|入镜|入画)/u.test(after)) return true;
      if (/(?:镜头中|画面中|画面里|镜头拍到|镜头切到|镜头对准|可见|入画的|画面出现)\s*$/u.test(before)) return true;
      if (/(?:拉住|抱住|扶住|抓住|搀扶|推开|挡住|击中|刺中|牵着|握住)\s*$/u.test(before)) return true;
    }
  }
  return false;
}
