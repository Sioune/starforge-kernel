import { invokeText } from "../engine/invoke.ts";
import { getDrama, getEpisode, getShot } from "../domain.ts";
import { getProfile } from "../providers/registry.ts";
import { ASSET_SOURCE_DETAIL_RULE, assetVisualNotes, buildAssetReviewContract, cleanAssetWorkflowBoilerplate, type AssetReviewContext } from "./asset-review-contract.ts";
import {
  assetBriefFeedbackIssue,
  composeAssetDesignFeedback,
  getAssetItem,
  listAssetItems,
  listDependencies,
  referencingShots,
} from "./asset-items.ts";

export type AssetDesignBrief = {
  visualIdentity: string;
  artDirection: string;
  materialsAndPalette: string;
  atmosphere: string;
  usageContext: string;
  consistencyRules: string[];
  prompt: string;
  negativePrompt: string;
  warnings: string[];
  profileLabel?: string;
};

export const ASSET_BRIEF_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "visualIdentity", "artDirection", "materialsAndPalette", "atmosphere", "usageContext",
    "consistencyRules", "prompt", "negativePrompt", "warnings",
  ],
  properties: {
    visualIdentity: { type: "string" },
    artDirection: { type: "string" },
    materialsAndPalette: { type: "string" },
    atmosphere: { type: "string" },
    usageContext: { type: "string" },
    consistencyRules: { type: "array", items: { type: "string" } },
    prompt: { type: "string" },
    negativePrompt: { type: "string" },
    warnings: { type: "array", items: { type: "string" } },
  },
} as const;

/**
 * 外部文本 API 拿不到 codexOutputSchema 的强约束（DeepSeek 一类只支持
 * response_format=json_object），模型看不到 schema 就会自造键名。所以把输出
 * 契约直接写进用户消息——和「资产挂载」提示词同一套做法，两条通道共用。
 */
export const ASSET_BRIEF_OUTPUT_CONTRACT = `只输出一个 JSON 对象，顶层只能有下面这 9 个英文键，键名与类型都必须完全一致，不要输出解释、Markdown 代码围栏或任何额外字段：
{
  "visualIdentity": "字符串：这一资产的稳定视觉身份",
  "artDirection": "字符串：美术方向、风格、光影与镜头气质",
  "materialsAndPalette": "字符串：材质、配色与色调比例",
  "atmosphere": "字符串：适用氛围，不绑定单镜事件",
  "usageContext": "字符串：在剧情与镜头中的使用语境",
  "consistencyRules": ["字符串：跨镜一致性规则，可多条"],
  "prompt": "字符串：可直接生图的完整中文正向提示词（不少于 200 字）",
  "negativePrompt": "字符串：需要排除的画面内容",
  "warnings": ["字符串：需要人工留意的风险或缺失信息，可多条"]
}
硬性要求：
- 所有说明性内容一律写进对应字符串，用「；」分隔；不要再嵌套对象或对象数组；
- 必须使用上述英文键名，不要自造同义键（例如不要用 stableIdentity、crossShotConsistencyRules），也不要用中文键名；
- 不要额外输出资产名、分类、画幅等字段。`;

export const ASSET_BRIEF_SYSTEM_PROMPT = `你是影视美术指导与 AI 资产设定师。你的任务是把一个信息不足的资产条目，整理成可审核、可复用、可直接用于生图的结构化设定。

# 原则
1. 只能依据给出的剧集、相关分镜、已有资产和视觉母系统补全，不得改变剧情事实或凭空增加关键身份。
2. 已确认的视觉母系统存在时必须继承它的画风、材质、色彩和世界观；不存在时依据项目制作策略与剧情形成可用设定，在 warnings 提示，不假装已继承母版，也不要求人工先批准不存在的母版。style-master 自身就是建立母系统的任务。
3. 区分“稳定资产身份”和“单镜氛围”：人物与道具锚点使用中性、可复用的展示环境；场景资产可以写主氛围，但不要绑定只在单镜出现的短暂事件。
4. prompt 必须是一段完整的中文生图提示词，明确主体、形体/空间、材质、配色、时代世界观、画风、构图和资产展示方式，不能出现“待补充”“自行发挥”等占位语。
5. negativePrompt 只写需要排除的画面内容；不要与正向提示词互相矛盾。
6. 不修改资产名称、分类和类型；必须遵守当前类型展示契约，面部身份锚点只写头肩而非全身造型。输出交给调用方审核与批准，不自行生图或写库，不新增必须先人工确认的流程前置条件；明确的人工造型约束仍须遵守。
7. 道具的 consistencyRules 必须写出形体比例、持握/人体相对尺度、不可变部位和材质；来源无法确定绝对尺寸时不得编造厘米数，应在 warnings 提醒人工锁定尺寸。
8. 必须吸收人工撤下和未解决驳回的具体造型反馈：将问题转成可执行的正向形体、比例、材质、配色和一致性约束，融入 prompt 与相关设定正文，并删除旧稿中冲突的描述；negativePrompt 排除明确错误，不得只把投诉附在 warnings 或末尾。历史要求冲突以最新反馈为准；仅操作性或含义不明的理由写入 warnings，不凭空改造型或剧情。

9. ${ASSET_SOURCE_DETAIL_RULE}

# 输出
只输出 JSON，不要解释，不要 Markdown 代码围栏；顶层字段名与类型以用户消息里的「输出格式」为准。`;

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const candidate = fence ? fence[1] : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("输出中找不到 JSON 对象");
  return JSON.parse(candidate.slice(start, end + 1));
}

type JsonRecord = Record<string, unknown>;

/** 说明性文本字段：被模型写成嵌套对象时需要展平并留下提示。 */
const TEXT_FIELDS = ["visualIdentity", "artDirection", "materialsAndPalette", "atmosphere", "usageContext", "prompt"];

const FIELD_ALIASES: Record<string, string[]> = {
  visualIdentity: ["visualIdentity", "stableIdentity", "identity", "视觉身份", "稳定视觉身份", "身份锚点", "造型身份"],
  artDirection: ["artDirection", "美术方向", "美术风格", "风格方向", "视觉风格"],
  materialsAndPalette: ["materialsAndPalette", "materialsPalette", "materialsAndColor", "材质与配色", "材质配色", "材质与色彩", "材质色彩"],
  atmosphere: ["atmosphere", "氛围", "气氛", "环境氛围"],
  usageContext: ["usageContext", "使用语境", "适用语境", "使用场景", "用途语境", "使用方式"],
  consistencyRules: ["consistencyRules", "crossShotConsistencyRules", "一致性规则", "跨镜一致性规则", "一致性约束"],
  prompt: ["prompt", "positivePrompt", "imagePrompt", "生图提示词", "正向提示词", "生成提示词"],
  negativePrompt: ["negativePrompt", "negative_prompt", "负向提示词", "负面提示词", "反向提示词"],
  warnings: ["warnings", "warning", "提示", "注意事项", "警告"],
};

function keyPattern(key: string): string {
  return key.trim().toLowerCase().replace(/[\s_\-—·:：/.()（）[\]【】]/g, "");
}

const ALIAS_INDEX = (() => {
  const index = new Map<string, string>();
  for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
    for (const alias of aliases) index.set(keyPattern(alias), field);
  }
  return index;
})();

/** 模型偶尔会把字段写成嵌套对象/数组，这里统一展平成文本。 */
function toText(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.map((entry) => toText(entry, depth + 1)).filter(Boolean).join("；");
  }
  if (typeof value === "object" && depth < 4) {
    return Object.entries(value as JsonRecord)
      .map(([key, entry]) => {
        const text = toText(entry, depth + 1);
        return text ? `${key}：${text}` : "";
      })
      .filter(Boolean)
      .join("；");
  }
  return "";
}

function clip(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit) : text;
}

function cleanText(value: unknown, limit = 2000): string {
  return clip(toText(value), limit);
}

function cleanList(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  const out: string[] = [];
  for (const entry of Array.isArray(value) ? value : [value]) {
    if (entry === null || entry === undefined) continue;
    if (Array.isArray(entry)) {
      out.push(...cleanList(entry));
      continue;
    }
    if (typeof entry === "string") {
      for (const piece of entry.split(/\r?\n|；|;/)) {
        const text = piece.replace(/^\s*[-*·\d.、)]+\s*/, "").trim();
        if (text) out.push(text);
      }
      continue;
    }
    const text = clip(toText(entry), 400);
    if (text) out.push(text);
  }
  return out;
}

/** 模型有时会把整份设定包在 {"asset": {...}} 之类的壳里，取出来再解析。 */
function unwrapBrief(source: JsonRecord): { data: JsonRecord; note?: string } {
  const looksLikeBrief = (record: JsonRecord) =>
    Object.keys(record).some((key) => ALIAS_INDEX.has(keyPattern(key)));
  if (looksLikeBrief(source)) return { data: source };
  for (const [key, value] of Object.entries(source)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const nested = value as JsonRecord;
    if (looksLikeBrief(nested)) {
      return { data: nested, note: `模型把资产设定包在「${key}」里，已自动取出。` };
    }
  }
  return { data: source };
}

export function parseAssetBriefOutput(text: string, profileLabel?: string):
  | { ok: true; result: AssetDesignBrief }
  | { ok: false; error: { code: string; message: string } } {
  let raw: unknown;
  try {
    raw = extractJson(text);
  } catch (error) {
    return { ok: false, error: { code: "ASSET_BRIEF_INVALID_JSON", message: `模型输出无法解析：${String(error)}` } };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: { code: "ASSET_BRIEF_INVALID_JSON", message: "模型输出不是 JSON 对象" } };
  }

  const { data, note } = unwrapBrief(raw as JsonRecord);
  const notes: string[] = [];
  if (note) notes.push(note);

  const renamed: string[] = [];
  const picked: JsonRecord = {};
  for (const field of Object.keys(FIELD_ALIASES)) {
    for (const [key, value] of Object.entries(data)) {
      if (ALIAS_INDEX.get(keyPattern(key)) !== field) continue;
      if (keyPattern(key) !== keyPattern(field)) renamed.push(`${key} → ${field}`);
      picked[field] = value;
      break;
    }
  }
  if (renamed.length > 0) {
    notes.push(`模型输出的字段名与约定不同，已自动归一化：${[...new Set(renamed)].join("、")}`);
  }
  // 列表字段本来就是数组，只有说明性文本字段被写成对象才需要提示。
  const nestedFields = TEXT_FIELDS.filter((field) => {
    const value = picked[field];
    return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value);
  });
  if (nestedFields.length > 0) {
    notes.push(`模型把 ${nestedFields.join("、")} 写成了嵌套结构，已自动展开为文本。`);
  }

  const result: AssetDesignBrief = {
    visualIdentity: cleanText(picked.visualIdentity),
    artDirection: cleanText(picked.artDirection),
    materialsAndPalette: cleanText(picked.materialsAndPalette),
    atmosphere: cleanText(picked.atmosphere),
    usageContext: cleanText(picked.usageContext),
    consistencyRules: cleanList(picked.consistencyRules),
    prompt: cleanText(picked.prompt, 8000),
    negativePrompt: cleanText(picked.negativePrompt),
    warnings: [...cleanList(picked.warnings), ...notes],
    profileLabel,
  };
  const missing = [
    ["稳定视觉身份", result.visualIdentity],
    ["美术方向", result.artDirection],
    ["材质与配色", result.materialsAndPalette],
    ["正向生图提示词", result.prompt],
  ].filter(([, value]) => !value).map(([label]) => label);
  if (missing.length > 0) {
    return { ok: false, error: { code: "ASSET_BRIEF_INCOMPLETE", message: `资产设定缺少：${missing.join("、")}` } };
  }
  if (result.prompt.length < 80) {
    return { ok: false, error: { code: "ASSET_BRIEF_PROMPT_TOO_SHORT", message: "资产生图提示词过短，尚不足以稳定约束视觉结果" } };
  }
  return { ok: true, result };
}

/** 同一份上下文供外部 API 与 Codex 使用，通道不参与业务规则。 */
export function assetReviewContext(item: NonNullable<ReturnType<typeof getAssetItem>>): AssetReviewContext {
  const drama = item.dramaId ? getDrama(item.dramaId) : undefined;
  const styles = item.dramaId
    ? listAssetItems({ dramaId: item.dramaId, kind: "visual-system" })
    : listAssetItems({ kind: "visual-system" }).filter((candidate) => candidate.dramaId === null);
  const policy = drama?.productionContract;
  return {
    projectTitle: drama?.title,
    projectDescription: drama?.description,
    projectPolicy: policy ? { visualLanguage: policy.visualLanguage, palette: policy.palette,
      worldRules: policy.worldRules, characterRules: policy.characterRules, forbiddenContent: policy.forbiddenContent } : undefined,
    visualSystems: styles.filter((style) => style.id !== item.id && style.status !== "archived").map((style) => ({
      title: style.title, prompt: style.prompt, confirmed: style.status === "approved",
    })),
  };
}

export function prepareAssetBriefRequest(itemId: string):
  | { ok: true; request: { prompt: string; systemPrompt: string; outputSchema: unknown; feedbackSignature: string } }
  | { ok: false; error: { code: string; message: string } } {
  const item = getAssetItem(itemId);
  if (!item) return { ok: false, error: { code: "ITEM_NOT_FOUND", message: "资产条目不存在" } };

  const drama = item.dramaId ? getDrama(item.dramaId) : undefined;
  const contract = buildAssetReviewContract(item, assetReviewContext(item));
  const visualNotes = assetVisualNotes(item.specJson);

  const dependencyContext = listDependencies(item.id).map((dependency) => {
    const upstream = getAssetItem(dependency.dependsOnId);
    return upstream
      ? `- [${dependency.role}] ${upstream.title}（${upstream.status}）：${upstream.prompt || "未填写描述"}`
      : `- [${dependency.role}] 上游资产已删除`;
  }).join("\n") || "（没有上游依赖）";

  const shotContext = referencingShots(item.id).slice(0, 16).map((reference) => {
    const shot = getShot(reference.shotId);
    const episode = shot ? getEpisode(shot.episodeId) : undefined;
    if (!shot) return `- ${reference.code}《${reference.title}》`;
    return [
      `- ${episode ? `${episode.code}《${episode.title}》 / ` : ""}${shot.code}《${shot.title}》`,
      shot.prompt ? `  画面：${shot.prompt.slice(0, 500)}` : "",
      episode?.synopsis ? `  剧集背景：${episode.synopsis.slice(0, 300)}` : "",
    ].filter(Boolean).join("\n");
  }).join("\n") || "（尚未被任何分镜引用，只能依据当前条目与视觉母系统完善）";

  const feedback = composeAssetDesignFeedback(item.id);
  const prompt = [
    "# 项目与资产",
    `漫剧：${drama?.title ?? "全局共享资产"}`,
    drama?.description ? `项目简介：${drama.description}` : "",
    `资产名称：${item.entityName}`,
    `条目标题：${item.title}`,
    `分类：${item.kind} / ${item.category} / ${item.itemType}`,
    `画幅：${item.aspectRatio}`,
    `当前描述（旧稿，按下方类型契约与最新反馈修正）：${cleanAssetWorkflowBoilerplate(item.prompt) || "（未填写）"}`,
    item.negativePrompt ? `当前负向要求：${item.negativePrompt}` : "",
    Object.keys(visualNotes).length ? `已有视觉设定（不含工作流状态）：${JSON.stringify(visualNotes).slice(0, 6000)}` : "",
    "",
    "# 当前资产类型与生成契约",
    contract.generationRules,
    "",
    "# 视觉母系统",
    contract.styleContext,
    "",
    "# 上游资产",
    dependencyContext,
    "",
    "# 实际出现的分镜与剧情语境",
    shotContext,
    "",
    "# 资产造型反馈：人工撤下与未解决驳回",
    feedback.block || "（没有资产造型反馈）",
    "",
    "# 任务",
    "在不改变剧情事实的前提下，补齐这一资产的稳定视觉身份、美术方向、材质配色、适用氛围和跨镜一致性规则，并给出可直接生图的正向与负向提示词。",
    "造型反馈必须融入正向提示词、稳定视觉身份和一致性规则，替换旧稿中的冲突描述，不能只追加投诉或写在 warnings 中。含义不明或仅操作性的理由请提示风险，不推断新的造型。",
    "",
    "# 输出格式（必须严格遵守）",
    ASSET_BRIEF_OUTPUT_CONTRACT,
  ].filter(Boolean).join("\n");
  return { ok: true, request: { prompt, systemPrompt: ASSET_BRIEF_SYSTEM_PROMPT, outputSchema: ASSET_BRIEF_OUTPUT_SCHEMA, feedbackSignature: feedback.signature } };
}

/** 校验失败后的修正指令；后台 Codex 通道与外部 API 通道共用同一套说法。 */
export function repairAssetBriefPrompt(issue: string): string {
  return [
    "# 上一次资产设定结果需要修正",
    "请重新输出完整 JSON，不要解释、不要 Markdown 代码围栏。",
    "必须完整提供稳定视觉身份、美术方向、材质配色、氛围、使用语境、一致性规则、正向提示词、负向提示词和 warnings。",
    `- 校验问题：${issue}`,
  ].join("\n");
}

export async function writeAssetBrief(itemId: string, profileId: string): Promise<
  | { ok: true; result: AssetDesignBrief; feedbackSignature: string }
  | { ok: false; error: { code: string; message: string } }
> {
  const prepared = prepareAssetBriefRequest(itemId);
  if (!prepared.ok) return prepared;
  // 推理模型的推理 token 与正文共用 max_tokens。这里只抬高下限，绝不把供应商
  // 已经配置好的更大预算改小——deepseek-v4-pro 这类模型很容易写满 8192 而截断。
  const configured = Number(getProfile(profileId)?.config?.maxTokens ?? 0);
  const maxTokens = Number.isFinite(configured) && configured > 0 ? Math.max(configured, 8192) : 8192;
  const item = getAssetItem(itemId)!;
  const attempt = (prompt: string) => invokeText({
    prompt,
    profileId,
    scope: { dramaId: item.dramaId ?? undefined, targetType: "asset-item", targetId: item.id, taskRole: "asset-brief" },
    systemPromptOverride: prepared.request.systemPrompt,
    requestOptions: { codexOutputSchema: ASSET_BRIEF_OUTPUT_SCHEMA },
    configOverrides: { maxTokens },
  });
  const invoked = await attempt(prepared.request.prompt);
  const issue = assetBriefFeedbackIssue(itemId, prepared.request.feedbackSignature);
  if (issue) return { ok: false, error: issue };
  if (!invoked.ok) return invoked;
  const parsed = parseAssetBriefOutput(invoked.text, invoked.profileLabel);
  if (parsed.ok) return { ...parsed, feedbackSignature: prepared.request.feedbackSignature };
  // 外部 API 拿不到强 schema，模型仍可能跑偏；照后台通道的做法自动修正一次，
  // 避免「AI 完善并自动批准」在第一轮格式不合格时直接失败。
  const retry = await attempt([
    prepared.request.prompt,
    "",
    repairAssetBriefPrompt(parsed.error.message),
    "顶层键名与类型必须严格符合上文「输出格式」，不要再嵌套对象。",
  ].join("\n"));
  const retryIssue = assetBriefFeedbackIssue(itemId, prepared.request.feedbackSignature);
  if (retryIssue) return { ok: false, error: retryIssue };
  if (!retry.ok) return retry;
  const reparsed = parseAssetBriefOutput(retry.text, retry.profileLabel);
  return reparsed.ok ? { ...reparsed, feedbackSignature: prepared.request.feedbackSignature } : parsed;
}
