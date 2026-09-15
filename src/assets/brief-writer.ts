import { invokeText } from "../engine/invoke.ts";
import { getDrama, getEpisode, getShot } from "../domain.ts";
import {
  composeAvoidBlock,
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

export const ASSET_BRIEF_SYSTEM_PROMPT = `你是影视美术指导与 AI 资产设定师。你的任务是把一个信息不足的资产条目，整理成可审核、可复用、可直接用于生图的结构化设定。

# 原则
1. 只能依据给出的剧集、相关分镜、已有资产和视觉母系统补全，不得改变剧情事实或凭空增加关键身份。
2. 视觉母系统存在时必须继承它的画风、材质、色彩和世界观；不存在时应在 warnings 明确提示，不要假装已经统一。
3. 区分“稳定资产身份”和“单镜氛围”：人物与道具锚点使用中性、可复用的展示环境；场景资产可以写主氛围，但不要绑定只在单镜出现的短暂事件。
4. prompt 必须是一段完整的中文生图提示词，明确主体、形体/空间、材质、配色、时代世界观、画风、构图和资产展示方式，不能出现“待补充”“自行发挥”等占位语。
5. negativePrompt 只写需要排除的画面内容；不要与正向提示词互相矛盾。
6. 不修改资产名称、分类和类型。输出只用于人工审核，不直接生图或写库。

# 输出
只输出符合指定 schema 的 JSON，不要解释，不要 Markdown 代码围栏。`;

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const candidate = fence ? fence[1] : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("输出中找不到 JSON 对象");
  return JSON.parse(candidate.slice(start, end + 1));
}

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 同一份上下文供外部 API 与 Codex 使用，通道不参与业务规则。 */
export function prepareAssetBriefRequest(itemId: string):
  | { ok: true; request: { prompt: string; systemPrompt: string; outputSchema: unknown } }
  | { ok: false; error: { code: string; message: string } } {
  const item = getAssetItem(itemId);
  if (!item) return { ok: false, error: { code: "ITEM_NOT_FOUND", message: "资产条目不存在" } };

  const drama = item.dramaId ? getDrama(item.dramaId) : undefined;
  const styleItems = item.dramaId
    ? listAssetItems({ dramaId: item.dramaId, kind: "visual-system" })
    : listAssetItems({ kind: "visual-system" }).filter((candidate) => candidate.dramaId === null);
  const styleContext = styleItems.length
    ? styleItems.map((style) =>
      `- ${style.title}（${style.status}${style.approvedAssetId ? "，已有批准图" : ""}）：${style.prompt || "未填写视觉描述"}`
    ).join("\n")
    : "（尚未建立视觉母系统）";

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

  const avoid = composeAvoidBlock("asset-item", item.id).block || "（没有历史驳回要求）";
  const prompt = [
    "# 项目与资产",
    `漫剧：${drama?.title ?? "全局共享资产"}`,
    drama?.description ? `项目简介：${drama.description}` : "",
    `资产名称：${item.entityName}`,
    `条目标题：${item.title}`,
    `分类：${item.kind} / ${item.category} / ${item.itemType}`,
    `画幅：${item.aspectRatio}`,
    `当前描述：${item.prompt || "（未填写）"}`,
    item.negativePrompt ? `当前负向要求：${item.negativePrompt}` : "",
    item.specJson && item.specJson !== "{}" ? `已有结构化备注：${item.specJson.slice(0, 1200)}` : "",
    "",
    "# 视觉母系统",
    styleContext,
    "",
    "# 上游资产",
    dependencyContext,
    "",
    "# 实际出现的分镜与剧情语境",
    shotContext,
    "",
    "# 历史驳回与必须规避",
    avoid,
    "",
    "# 任务",
    "在不改变剧情事实的前提下，补齐这一资产的稳定视觉身份、美术方向、材质配色、适用氛围和跨镜一致性规则，并给出可直接生图的正向与负向提示词。",
  ].filter(Boolean).join("\n");
  return { ok: true, request: { prompt, systemPrompt: ASSET_BRIEF_SYSTEM_PROMPT, outputSchema: ASSET_BRIEF_OUTPUT_SCHEMA } };
}

export function parseAssetBriefOutput(text: string, profileLabel?: string):
  | { ok: true; result: AssetDesignBrief }
  | { ok: false; error: { code: string; message: string } } {
  let parsed: Record<string, unknown>;
  try {
    parsed = extractJson(text) as Record<string, unknown>;
  } catch (error) {
    return { ok: false, error: { code: "ASSET_BRIEF_INVALID_JSON", message: `模型输出无法解析：${String(error)}` } };
  }
  const result: AssetDesignBrief = {
    visualIdentity: cleanText(parsed.visualIdentity),
    artDirection: cleanText(parsed.artDirection),
    materialsAndPalette: cleanText(parsed.materialsAndPalette),
    atmosphere: cleanText(parsed.atmosphere),
    usageContext: cleanText(parsed.usageContext),
    consistencyRules: Array.isArray(parsed.consistencyRules) ? parsed.consistencyRules.map(cleanText).filter(Boolean) : [],
    prompt: cleanText(parsed.prompt),
    negativePrompt: cleanText(parsed.negativePrompt),
    warnings: Array.isArray(parsed.warnings) ? parsed.warnings.map(cleanText).filter(Boolean) : [],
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

export async function writeAssetBrief(itemId: string, profileId: string): Promise<
  | { ok: true; result: AssetDesignBrief }
  | { ok: false; error: { code: string; message: string } }
> {
  const prepared = prepareAssetBriefRequest(itemId);
  if (!prepared.ok) return prepared;
  const invoked = await invokeText({
    prompt: prepared.request.prompt,
    profileId,
    systemPromptOverride: prepared.request.systemPrompt,
    requestOptions: { codexOutputSchema: ASSET_BRIEF_OUTPUT_SCHEMA },
    configOverrides: { maxTokens: 8192 },
  });
  if (!invoked.ok) return invoked;
  return parseAssetBriefOutput(invoked.text, invoked.profileLabel);
}
