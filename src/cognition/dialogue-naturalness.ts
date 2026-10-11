/** 身份元数据与实际说出口的台词必须分开；认知强化不等于反复报姓名。 */
export const NATURAL_DIALOGUE_POLICY = [
  "# 自然对白与人物识别（优先于认知任务中的称名要求）",
  "- dialogue.speaker、focusCharacters、cognitionTasks.characterName 和画面导演描述使用登记姓名锁定身份；dialogue.line 是实际说出口的话，允许自然使用我、你、他、她及符合原有关系的称谓。禁止把口语代词机械替换成人名。",
  "- 人物向听者说话，不能为向观众介绍身份而让熟人每句自报姓名、职务，或双方反复互报姓名。先判断听者已经知道什么，再按当前目的、关系、情绪写对白。",
  "- 初次见面、点名、核验身份、命令、紧急呼喊或有动机的身份宣告可以自然称名；偶尔一两句可以，不设机械的称名次数配额，也不能删除剧情必需的称呼。",
  "- 首次识别优先结合独立构图、标志性行动、关系反应与总装中已配置的姓名＋职务标注；职务只取已确认资料，未知就不编造。标注属于后期字幕，不在关键帧画面中生成文字，不把标注文案塞进对白或旁白。",
  "- 后续强化用一致的判断、行动、说话口吻和关系反应；introduce/reinforce 不要求新增自我介绍或每镜念姓名。原剧本对白逐字保留；仅对本次新增对白修正重复称名，不擅自改写已确认台词。",
].join("\n");

export type DialogueNaturalnessShot = {
  dialogue: readonly { speaker: string; line: string }[];
};

export type DialogueNaturalnessIssue = {
  code: "REPEATED_SELF_IDENTIFICATION" | "RECIPROCAL_NAME_ROLLCALL" | "DENSE_NAME_REPETITION";
  /** 零基镜头下标；可疑风格仅作顾问提示，不能据此阻断生产。 */
  shotIndexes: number[];
  message: string;
};

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compact(value: string): string {
  return value.replace(/\s+/gu, "").replace(/^[“「『"']|[”」』"']$/gu, "");
}

/** 只从带说话者的原始对白认定保留台词；名单、旁白或舞台描述不是对白证据。 */
function sourceDialogueBySpeaker(sourceScript: string, names: readonly string[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const name of names) {
    const pattern = new RegExp(
      `(?:^|\\n)\\s*(?:[-*]\\s*)?(?:对白[：:]\\s*)?${escapeRegex(name)}(?:[（(][^\\n）)]*[）)])?\\s*[：:]\\s*([^\\n]+)`,
      "gu",
    );
    const lines = [...sourceScript.matchAll(pattern)].map((match) => compact(match[1]));
    result.set(name, lines);
  }
  return result;
}

function identifiesSelf(line: string, name: string): boolean {
  if (name.length < 2) return false;
  // “我是苏昭宁的姐姐”“我叫苏昭宁过来”不是自我介绍；不要按裸姓名命中。
  const pattern = new RegExp(
    `(?:^|[。！？!?；;，,:：])\\s*(?:我(?:名叫|叫|是)?[，,\\s]*|在下[，,\\s]*|本人[，,\\s]*)${escapeRegex(name)}(?![的和与或]|过来|来帮|去帮)`,
    "u",
  );
  return pattern.test(line);
}

/**
 * 检查相邻对白，而不是整个项目的姓名总数。只给新增的重复模式出建议，
 * 原文逐字保留（含跨镜拆开的片段）；不修改任何文字，也不判断剧情质量。
 */
export function auditDialogueNaturalness(
  shots: readonly DialogueNaturalnessShot[],
  knownNames: readonly string[],
  sourceScript = "",
): DialogueNaturalnessIssue[] {
  const names = [...new Set(knownNames.map((name) => name.trim()).filter((name) => name.length > 1))];
  if (!names.length) return [];
  const originals = sourceDialogueBySpeaker(sourceScript, names);
  const lines = shots.flatMap((shot, shotIndex) => shot.dialogue.map((dialogue) => {
    const line = compact(dialogue.line);
    const original = line.length >= 4 && (originals.get(dialogue.speaker) ?? []).some((text) => text.includes(line));
    return {
      ...dialogue, shotIndex, original,
      self: names.includes(dialogue.speaker) && identifiesSelf(line, dialogue.speaker),
      mentioned: names.filter((name) => dialogue.line.includes(name)),
    };
  }));
  const issues: DialogueNaturalnessIssue[] = [];
  const emitted = new Set<string>();
  const emit = (code: DialogueNaturalnessIssue["code"], key: string, items: typeof lines, message: string) => {
    if (emitted.has(key)) return;
    emitted.add(key);
    issues.push({ code, shotIndexes: [...new Set(items.map((line) => line.shotIndex))], message });
  };
  for (let index = 0; index < lines.length; index += 1) {
    // 至多跨相邻三镜，避免把相隔很远的新场景介绍计作同一次互报姓名。
    const recent = lines.slice(Math.max(0, index - 7), index + 1)
      .filter((line) => lines[index].shotIndex - line.shotIndex <= 2);
    const current = lines[index];
    const self = recent.filter((line) => line.speaker === current.speaker && line.self);
    if (self.length >= 3 && self.some((line) => !line.original)) {
      emit("REPEATED_SELF_IDENTIFICATION", `self:${current.speaker}`, self,
        `“${current.speaker}”在相邻对白中反复自报姓名。请结合听者已知身份复核本次新增台词，改用自然代词或直接表达行动意图；保留原剧本台词及有剧情动机的身份宣告。`);
    }
    const exchange = recent.slice(-4);
    if (exchange.length === 4 && exchange.every((line) => line.self && line.mentioned.some((name) => name !== line.speaker))
      && new Set(exchange.map((line) => line.speaker)).size >= 2 && exchange.some((line) => !line.original)) {
      emit("RECIPROCAL_NAME_ROLLCALL", "reciprocal", exchange,
        "双方连续互报自己的姓名并称呼对方，疑似把人物认知要求塞进每句对白。请只调整新增台词，保留必要介绍、原始称呼及人物关系，不把姓名职务标注改成口头点名。");
    }
    const named = recent.filter((line) => line.mentioned.length > 0);
    if (recent.length >= 6 && named.length >= 6 && named.length / recent.length >= 0.75
      && named.filter((line) => !line.original).length >= 4) {
      emit("DENSE_NAME_REPETITION", "dense", named,
        "相邻对白连续称名较密集。请检查新增台词是否只是为让观众记住人物而点名；熟人交流优先用自然代词、称谓与直接回应，命令、呼喊和剧情必要的称名可以保留。这是风格建议，不是称名次数限制。");
    }
  }
  return issues;
}
