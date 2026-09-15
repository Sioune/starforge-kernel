import { resolveShotReferenceImages } from "../assets/shot-refs.ts";
import { generationReferences, selectedAssets, type Asset } from "../domain.ts";

/**
 * 一次视频/图片来源生成实际使用的参考图计划。
 *
 * prompt-writer 与 API 生成路由必须共用这个函数，保证“提示词里写的图N”
 * 与“真正上传/传给供应商的第N张图”永远一致。
 */
export type GenerationReference = {
  role: string;
  path?: string;
  url?: string;
  title?: string;
  uid?: string;
  itemType?: string;
  assetKind?: string;
  category?: string;
  entityCode?: string;
  entityName?: string;
  logicalId?: string;
};

export type BlockedReference = {
  uid: string;
  title: string;
  reason: string;
};

export type ReferencePlan = {
  references: GenerationReference[];
  keyframe?: Asset;
  blocked: BlockedReference[];
};

export function planShotReferences(shotId: string, capability: string): ReferencePlan {
  const fromAssets = resolveShotReferenceImages(shotId);
  const manualRefs = generationReferences(shotId);
  const keyframe = capability === "video" ? selectedAssets(shotId, "image") : undefined;

  const merged: GenerationReference[] = capability === "video" && keyframe
    ? [
        {
          role: "keyframe",
          path: keyframe.path,
          title: `本镜关键帧总图（${keyframe.width ?? "?"}×${keyframe.height ?? "?"}，2×2 四宫格）`,
          itemType: "keyframe-board",
        },
        ...fromAssets.references,
        ...manualRefs,
      ]
    : [...fromAssets.references, ...manualRefs];

  const seen = new Set<string>();
  const references = merged.filter((ref, index) => {
    const key = ref.path ?? ref.url ?? `${ref.role}-${index}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { references, keyframe, blocked: fromAssets.blocked };
}

const USAGE_BY_ITEM_TYPE: Record<string, string> = {
  "keyframe-board": "整镜的 2×2 关键帧总图，作为动作推进和构图控制；左上 First、右上 过渡1、左下 过渡2、右下 Last",
  "identity-face": "人物**面部**特征（脸型、五官、发型、发色）以此为准，不要从这张图取服装",
  "stage-outfit": "人物**服装与体态**以此为准，不要从这张图取面部特征",
  "style-master": "整体色调、材质与画面质感以此为准，不取具体人物或物件",
  "location-master": "空间结构、材质与光线以此为准",
  "prop-master": "道具形制与材质以此为准",
};

const REFERENCE_ROLE_LABEL: Record<string, string> = {
  keyframe: "关键帧总图（2×2 四宫格）",
  character: "人物",
  location: "场景",
  prop: "道具",
  first_frame: "首帧",
  last_frame: "尾帧",
  style: "风格",
  reference: "参考",
};

export function referenceUsage(role: string, itemType: string): string {
  const byType = USAGE_BY_ITEM_TYPE[itemType];
  if (byType) return byType;
  return {
    character: "人物外观以此为准",
    location: "空间结构、材质与光线以此为准",
    prop: "道具形制与材质以此为准",
    style: "整体色调与画面质感以此为准",
    first_frame: "本镜起始画面以此为准",
    last_frame: "本镜结束画面以此为准",
  }[role] ?? "作为画面参考";
}

function describeReference(ref: GenerationReference, index: number): string {
  const label = REFERENCE_ROLE_LABEL[ref.role] ?? ref.role;
  const title = ref.title ? `：${ref.title}` : "";
  return `图${index + 1}（${label}）${title}。作用：${referenceUsage(ref.role, ref.itemType ?? "")}`;
}

/**
 * 给自动 API 调用追加的简短参考图说明。
 * 这个说明与真正提交给供应商的 referenceImages 使用同一顺序。
 */
export function buildReferenceLegend(references: GenerationReference[]): string {
  if (references.length === 0) return "";
  const keyframeIndex = references.findIndex((r) => r.role === "keyframe");
  const lines = references.map((r, i) => `- ${describeReference(r, i)}`);
  return [
    "",
    `【参考图使用说明（共 ${references.length} 张，按传入顺序）】`,
    ...lines,
    keyframeIndex >= 0
      ? `图${keyframeIndex + 1}是本镜的 2×2 关键帧总图：视频时间轴必须按左上 First → 右上 过渡1 → 左下 过渡2 → 右下 Last 读取，四格只用于控制连续动作，最终视频画面中不要出现四宫格、白线、编号或拼图边框。`
      : "",
    "请严格依据以上参考图：人物外观、服装、场景结构在各画面与各时段之间保持一致，不要混用不同参考图的特征。",
  ].filter(Boolean).join("\n");
}

/**
 * 关键帧生图专用的角色参考硬约束。
 */
export function buildImageReferenceContract(references: GenerationReference[]): string {
  const faceRefs = references.filter((ref) => ref.itemType === "identity-face");
  const outfitRefs = references.filter((ref) => ref.itemType === "stage-outfit");
  if (faceRefs.length === 0 && outfitRefs.length === 0) return "";
  const characterKey = (ref: GenerationReference) => ref.entityName || ref.entityCode || ref.uid || ref.title || "未知角色";
  const groups = new Map<string, { face: GenerationReference[]; outfit: GenerationReference[] }>();
  for (const ref of [...faceRefs, ...outfitRefs]) {
    const key = characterKey(ref);
    const group = groups.get(key) ?? { face: [], outfit: [] };
    if (ref.itemType === "identity-face") group.face.push(ref);
    if (ref.itemType === "stage-outfit") group.outfit.push(ref);
    groups.set(key, group);
  }
  const refName = (ref: GenerationReference) => ref.uid || ref.title || ref.entityName || "人物资产";
  const lines = [
    "",
    "【关键帧人物身份锁定（逐格检查，违反即不合格）】",
    "- 本镜出现的是彼此独立的不同角色，禁止互换、融合或套用彼此的脸型、五官、发型、发色、服装、体型与身体轮廓。",
  ];
  for (const [name, group] of groups) {
    const rules: string[] = [];
    if (group.face.length > 0) rules.push(`面部只使用 ${group.face.map(refName).join("、")}`);
    if (group.outfit.length > 0) rules.push(`服装、体型与身体轮廓只使用 ${group.outfit.map(refName).join("、")}`);
    if (rules.length > 0) lines.push(`- ${name}：${rules.join("；")}。`);
  }
  if (faceRefs.length > 0) lines.push("- 面部参考图只锁定脸型、五官、发型和发色，不得从全身造型图推断或复制面部特征。");
  if (outfitRefs.length > 0) lines.push("- 全身造型参考图只锁定服装、体型、身体轮廓和材质，不是风格图或可选补充；每一格都必须逐人核对。");
  lines.push("- 同一角色的面部与全身造型必须成对使用；不同角色之间不得串脸、换装或共享配饰。");
  return lines.join("\n");
}

/**
 * 第一备选方案：用户手动把图片上传到第三方平台时，提示词必须自带完整作业单。
 * 这里把图号、名称、用途和上传顺序写死进提示词，复制即可执行。
 */
export function buildManualReferenceManifest(references: GenerationReference[]): string {
  if (references.length === 0) return "";
  return [
    "",
    "",
    "【参考图上传顺序与作用（必须严格按以下顺序上传）】",
    ...references.map((r, i) => `- ${describeReference(r, i)}`),
    "",
    "上传要求：先上传图1关键帧总图，再依次上传其余参考图；不要改变图号顺序。",
    "视频时间轴必须按照图1内部的四个区域推进：左上 First → 右上 过渡1 → 左下 过渡2 → 右下 Last。",
    "图1仅作为控制和参考，最终生成的视频中不得出现四宫格、白线、编号或拼图边框。",
  ].join("\n");
}
