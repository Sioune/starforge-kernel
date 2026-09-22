/**
 * 风格一致性守卫：项目生产契约是唯一真值，提示词里与契约冲突的风格词必须被清掉。
 *
 * 背景：早期拆镜代码把「国漫3D渲染」写死进每一镜的提示词，导致真人实拍剧集的
 * 生图/生视频提示词里仍带着动漫、三维、CG 之类的风格词，模型照着发挥就跑偏。
 */

type ConflictRule = { label: string; pattern: RegExp };

const STYLE_CONFLICT_RULES: ConflictRule[] = [
  { label: "国漫3D", pattern: /国漫\s*3D|3D\s*国漫/gu },
  { label: "3D渲染", pattern: /3D\s*渲染|三维\s*渲染|三维\s*CG|3D\s*CG/gu },
  { label: "动漫", pattern: /动漫|二次元|卡通|动漫感|动漫风/gu },
  { label: "游戏CG", pattern: /游戏\s*CG|CG\s*渲染|CG\s*脸|建模脸|CG\s*质感|CG\s*风/gu },
];

/** 契约是否明确要求真人实拍 / 禁止动漫与 CG 风格。 */
export function contractRequiresRealisticFootage(contractText: string | undefined): boolean {
  const text = String(contractText ?? "").trim();
  if (!text) return false;
  const forbidsAnime = /(禁止|不采用|避免|不得|不要)[^。；\n]{0,40}(动漫|CG|建模|二次元|卡通)/u.test(text);
  const realistic = /真人实拍|真人演员|真实中国真人|真人影视剧|真实摄影/u.test(text);
  return forbidsAnime || realistic;
}

/** 找出文本里与契约冲突的风格短语（按规则去重）。 */
export function findStyleConflicts(prompt: string, contractText?: string): string[] {
  if (!contractRequiresRealisticFootage(contractText)) return [];
  const found = new Set<string>();
  for (const rule of STYLE_CONFLICT_RULES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(prompt)) found.add(rule.label);
  }
  return [...found];
}

export type StyleSanitizeResult = {
  prompt: string;
  removed: string[];
  /** 是否追加了「视觉语言硬约束」 */
  reapplied: boolean;
};

/**
 * 按项目契约清理提示词：删掉含冲突风格词的短分句，并在末尾补一条优先级最高的
 * 视觉语言硬约束，避免模型继续沿用旧风格。契约本身不含真人实拍要求时不做任何改动
 * （例如「写实动漫」类项目必须原样保留）。
 */
export function sanitizeStyleAgainstContract(
  prompt: string,
  contract?: { visualLanguage?: string },
  options: { appendHardConstraint?: boolean; mode?: "positive" | "negative" } = {},
): StyleSanitizeResult {
  const source = String(prompt ?? "");
  const visualLanguage = String(contract?.visualLanguage ?? "").trim();
  // 负向提示词天然就是"要避免的东西"清单（动漫脸、3D塑料感等），不能清理。
  if (options.mode === "negative" || !contractRequiresRealisticFootage(visualLanguage)) {
    return { prompt: source, removed: [], reapplied: false };
  }

  const removed: string[] = [];
  const kept: string[] = [];
  // 先按短语清理（保留分句里其它有效内容），短语清完只剩标点的分句才整句丢弃。
  const clauses = source.split(/(?<=[。；;，,\n])/u);
  for (const clause of clauses) {
    const body = clause.trim();
    if (!body) {
      kept.push(clause);
      continue;
    }
    const hit = findStyleConflicts(body, visualLanguage);
    if (hit.length === 0) {
      kept.push(clause);
      continue;
    }
    // 「禁止动漫脸」「不得出现游戏CG质感」这类否定式表述是硬约束，必须保留。
    if (/(禁止|不得|不要|避免|不采用|杜绝|拒绝|去除|抹除|排除|不可出现|严禁)/u.test(body)) {
      kept.push(clause);
      continue;
    }
    let stripped = clause;
    for (const rule of STYLE_CONFLICT_RULES) {
      rule.pattern.lastIndex = 0;
      stripped = stripped.replace(rule.pattern, "");
    }
    stripped = stripped.replace(/\s{2,}/gu, " ").replace(/^[，,。；;、\s]+/u, "").trimEnd();
    removed.push(body.slice(0, 60));
    // 短语清完还剩有意义的内容就保留这个分句，否则整句丢掉。
    if (stripped.replace(/[，,。；;、\s]/gu, "").length >= 4) {
      kept.push(stripped + (clause.endsWith("\n") ? "\n" : ""));
    }
  }
  let cleaned = kept.join("").replace(/[，,]{2,}/gu, "，").replace(/^[，,。；;]+/u, "").replace(/\s{2,}/gu, " ").trim();

  const shouldReapply = options.appendHardConstraint !== false
    && (removed.length > 0 || !/真人实拍|真实摄影机|真人演员|真实中国真人/u.test(cleaned));
  if (shouldReapply && visualLanguage) {
    // 只带契约最关键的前 200 字，避免每个分镜提示词都被整份契约撑长。
    cleaned = `${cleaned}\n\n【本片视觉语言硬约束（优先级高于上文任何风格描述）】${visualLanguage.slice(0, 200)}`;
  }
  return { prompt: cleaned, removed, reapplied: shouldReapply && Boolean(visualLanguage) };
}