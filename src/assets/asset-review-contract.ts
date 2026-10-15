import type { AssetItem, AssetItemType } from "./asset-items.ts";
import type { ProductionContract } from "../domain.ts";
import { productionReviewRules } from "../workflow/review-rules.ts";

export type AssetReviewContext = {
  projectTitle?: string;
  projectDescription?: string;
  projectPolicy?: Pick<ProductionContract, "visualLanguage" | "palette" | "worldRules" | "characterRules" | "forbiddenContent">;
  visualSystems?: { title: string; prompt: string; confirmed: boolean }[];
};

export type AssetReviewContract = {
  version: typeof ASSET_REVIEW_CONTRACT_VERSION;
  itemType: AssetItemType;
  generationRules: string;
  briefRubric: string;
  imageRubric: string;
  styleContext: string;
};

export const ASSET_REVIEW_CONTRACT_VERSION = "asset-review-v3" as const;
export const ASSET_SOURCE_DETAIL_RULE = "来源只给出暗记、姓名缩写、日期或相对时间而未提供确切字样时，不得反向要求剧本不存在的姓名、逐字缩写、纪年日期或逐笔母版，也不得编造这些剧情事实。可确定稳定、可复用的刻痕轮廓、字组位置与排列，未指定的语义字样以不可辨的细小刻写表现，并在 warnings 说明来源边界；剧情已明确的相对时间与人物关系必须保留。不得使用空白占位、待确认或先让人工补剧本作为生图前置条件。来源已明确给出的文字、日期和人工造型约束仍须准确遵守。";

const TYPE_RULES: Record<AssetItemType, string> = {
  "identity-face": "这是面部身份锚点，只展示头部至肩部，审核脸型、五官、发型、肤色、已确认的年龄段和性别身份是否清晰唯一。不得要求全身、腿脚、鞋履、腰带或完整服装；头肩裁切本身不是主体残缺。历史全身造型/服装展示要求属于 stage-outfit，不得挪到本条目的硬性要求。",
  "stage-outfit": "这是全身造型资产，展示一个人物完整的头部至脚部与服装轮廓，审核已确认的身份、服装、体型、配色和可见配件。不得凭空补充未确认饰品；不存在已确认面部参考时，不得以缺少面部母版为失败理由。",
  "prop-master": "这是道具形制资产，独立展示该物件的完整关键形制、材质和比例，不出现人物、手部或无关额外道具。尺度按已确认的相对尺度核验，未规定绝对尺寸时不得新增厘米要求。",
  "location-master": "这是场景空间资产，展示稳定空间结构、固定布局和材质，不绑定只在单镜发生的临时事件，不出现无关人物。不得套用人物脸型、全身或道具白底展示标准。",
  "style-master": "这是项目视觉母系统本身，用于建立统一画风、材质、配色与世界观。按本次项目策略和设计目标审核，不要求先存在另一份视觉母系统，也不套用单一人物/道具完整展示标准。",
};

/** Workflow/history metadata is not visual evidence. Keep unknown user visual fields. */
const OPERATIONAL_KEYS = new Set([
  "assetPreparationWorkflow", "autoReview", "aiDesignProfile", "aiDesignUpdatedAt", "aiDesignFeedbackSignature",
  "provenance", "来源", "三级分类", "warnings", "profileLabel", "createdAt", "updatedAt", "formalAssetCorrection", "appearanceSource",
]);
const LEGACY_MOUNTING_NOTES = [
  "由挂载分析自动创建，仅补齐提示词，未触发生图。请人工复核视觉描述后再生成。",
  "由挂载分析自动创建，仅补齐提示词，未触发生图。",
  "请人工复核视觉描述后再生成。",
];

/** Remove only known system boilerplate, never broadly delete genuine manual constraints. */
export function cleanAssetWorkflowBoilerplate(text: string): string {
  return LEGACY_MOUNTING_NOTES.reduce((value, note) => value.replaceAll(note, ""), text).trim();
}

export function assetVisualNotes(specJson: string): Record<string, unknown> {
  const clean = (value: unknown, depth: number): unknown => {
    if (depth > 6) return undefined;
    if (typeof value === "string") return cleanAssetWorkflowBoilerplate(value) || undefined;
    if (Array.isArray(value)) {
      const entries = value.map((entry) => clean(entry, depth + 1)).filter((entry) => entry !== undefined);
      return entries.length ? entries : undefined;
    }
    if (value && typeof value === "object") {
      const entries = Object.entries(value).filter(([key]) => !OPERATIONAL_KEYS.has(key))
        .map(([key, entry]) => [key, clean(entry, depth + 1)] as const).filter(([, entry]) => entry !== undefined);
      return entries.length ? Object.fromEntries(entries) : undefined;
    }
    return value;
  };
  try {
    const raw = JSON.parse(specJson || "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return (clean(raw, 0) ?? {}) as Record<string, unknown>;
  } catch { return {}; }
}

/** Same type/style rules for brief writing, brief audit and image audit. No provider fallback. */
export function buildAssetReviewContract(
  item: Pick<AssetItem, "itemType">,
  context: AssetReviewContext = {},
): AssetReviewContract {
  const confirmed = (context.visualSystems ?? []).filter((style) => style.confirmed && style.prompt.trim());
  const proposed = (context.visualSystems ?? []).filter((style) => !style.confirmed && style.prompt.trim());
  const styleRule = item.itemType === "style-master"
    ? "当前条目正在建立视觉母系统；无需先有视觉母系统，依据项目策略核验。"
    : confirmed.length
      ? "已提供确认的视觉母系统，核验与其中明确画风、材质、配色、世界观的实质冲突；未附母版图片时不猜测像素级差异。"
      : "没有已确认的视觉母系统时，以项目策略、已确认剧情和本次资产设定为基准；缺少母系统仅记为提醒，不得制造人工先确认/先批准母系统的循环前置条件，不得假称已继承某份母版。未确认草稿仅供参考。";
  const styleContext = [
    context.projectTitle ? `项目：${context.projectTitle}` : "",
    context.projectDescription ? `项目简介：${context.projectDescription}` : "",
    context.projectPolicy ? `项目制作策略：${JSON.stringify(context.projectPolicy)}` : "",
    confirmed.length ? "已确认视觉母系统：\n" + confirmed.map((style) => `- ${style.title}：${cleanAssetWorkflowBoilerplate(style.prompt)}`).join("\n")
      : "（没有已确认的视觉母系统）",
    proposed.length ? "未确认草稿（不作为必须匹配的母版）：\n" + proposed.map((style) => `- ${style.title}：${cleanAssetWorkflowBoilerplate(style.prompt)}`).join("\n") : "",
  ].filter(Boolean).join("\n");
  const common = [
    `资产类型：${item.itemType}。以下类型契约优先于历史通用展示要求。`,
    TYPE_RULES[item.itemType], styleRule, ASSET_SOURCE_DETAIL_RULE,
    "只依据给定且适用于本资产类型的明确视觉事实核验，不把操作说明、工作流待审状态或旧人工复核占位句当成造型标准。",
    "明确人工造型约束和最新撤下/驳回中的有效视觉问题必须落实；与本资产类型无关的历史审核要求不继承为硬要求。",
    "只有身份/形制/空间/项目风格的明确实质冲突、关键内容缺失或不可用图像才判 fail；措辞偏好、缺少未要求的细节和无法观察的比较只列 warnings，不能以低分单独阻断。",
  ];
  return {
    version: ASSET_REVIEW_CONTRACT_VERSION, itemType: item.itemType, styleContext,
    generationRules: [productionReviewRules("asset-brief"), TYPE_RULES[item.itemType], styleRule, ASSET_SOURCE_DETAIL_RULE,
      "操作流程备注不属于画面内容；按当前工作流完成设计，不在提示词中要求等待人工审批。明确的人工造型约束仍必须遵守。"].join("\n"),
    briefRubric: [...common,
      "设计稿需有稳定身份、美术方向、材质配色与本类型展示方式；正负提示词不得矛盾，不能以待补充或自行发挥代替可执行设定。",
      "新角色尚无确认的具体年龄数字时可在剧情范围内形成合理年龄段并在设定中写清，不要求人工先确认同一份待审核设定；已有明确年龄设定不得擅改。",
    ].join("\n"),
    imageRubric: [...common,
      "按本类型规定的画面范围确认主体清晰可用，不得要求范围外的部位。不得出现与本资产无关的额外主体、非设计要求的水印文字、拼贴、网格或影响后续识别的明显伪影。",
    ].join("\n"),
  };
}
