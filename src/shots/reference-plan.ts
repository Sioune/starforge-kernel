import { listShotAssetRefs, resolveShotReferenceImages, sameCharacter } from "../assets/shot-refs.ts";
import { getAssetItem, type AssetItem } from "../assets/asset-items.ts";
import { fromJson } from "../db.ts";
import { generationReferences, selectedAssets, getShot, getEpisode, type Asset } from "../domain.ts";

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
  leadCharacter?: boolean;
  optionalCharacter?: boolean;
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
  /** 已有优选关键帧时，视频阶段可省略的辅助人物资产；主要角色和剧情配角不会进入这里。 */
  omittedCharacterReferences: GenerationReference[];
  /** 本镜挂载的规范角色名，用于视频实体数量锁定。 */
  characterNames: string[];
  /** 不增加图片槽位、从正式资产设定提取的角色身份语义。 */
  characterIdentities: CharacterSemanticIdentity[];
};

export type CharacterSemanticIdentity = {
  name: string;
  gender: "female" | "male" | "unspecified";
  ageText: string;
  roleText: string;
  visualCues: string;
  sourceUids: string[];
};

function compact(value: unknown, max = 180): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text.length > max ? `${text.slice(0, max).replace(/[，、；。\s]+$/u, "")}…` : text;
}

function semanticIdentity(name: string, items: AssetItem[]): CharacterSemanticIdentity {
  const specs = items.map((item) => fromJson<Record<string, unknown>>(item.specJson, {}));
  const roleText = compact(specs.map((spec) => spec["定位"] ?? spec["角色定位"] ?? "").find(Boolean), 90);
  const visualCues = compact(specs.map((spec) => spec["视觉设定"] ?? spec["原文视觉"] ?? spec["服装设定"] ?? "").find(Boolean), 180);
  const evidence = [roleText, visualCues, ...items.map((item) => item.prompt)].join(" ");
  const female = /(?:女性|女主|女人|女孩|少女|老妇|母亲|成年女子)/u.test(evidence);
  const male = /(?:男性|男主|男人|男孩|少年男性|老人|成年男子)/u.test(evidence);
  const gender = female && !male ? "female" : male && !female ? "male" : "unspecified";
  const ageText = compact(evidence.match(/(?:约\s*)?\d{1,3}\s*岁(?:东亚)?(?:成年)?(?:女性|男性)?/u)?.[0] ?? "", 40);
  return {
    name,
    gender,
    ageText,
    roleText,
    visualCues,
    sourceUids: [...new Set(items.map((item) => item.uid).filter(Boolean))],
  };
}

export function characterSemanticIdentities(shotId: string): CharacterSemanticIdentity[] {
  const shot = getShot(shotId), dramaId = shot && getEpisode(shot.episodeId)?.dramaId;
  const groups: AssetItem[][] = [];
  for (const ref of listShotAssetRefs(shotId)) {
    const item = getAssetItem(ref.itemId);
    if (!item || item.kind !== "character" || !dramaId || item.dramaId !== dramaId) continue;
    const name = item.entityName.trim();
    if (!name) continue;
    const group = groups.find(items => items.some(other => sameCharacter(item, other)));
    if (group) group.push(item);
    else groups.push([item]);
  }
  return groups.map(items => {
    // The face identifies the person; a costume's registered alias is not another
    // cast member. Keep both source UIDs and never infer aliases from similar words.
    const named = [...items].sort((a, b) => Number(b.itemType === "identity-face") - Number(a.itemType === "identity-face")
      || a.entityName.localeCompare(b.entityName))[0]!;
    return semanticIdentity(named.entityName.trim(), items);
  });
}

/** 视频模型只收场景关键帧时，用文字补回图片无法稳定表达的年龄、性别与身份语义。 */
export function buildVideoCharacterIdentityContract(identities: CharacterSemanticIdentity[]): string {
  if (identities.length === 0) return "";
  const lines = identities.map((identity) => {
    const facts = [identity.ageText, identity.roleText, identity.visualCues ? `稳定识别特征：${identity.visualCues}` : ""].filter(Boolean).join("；");
    const genderRule = identity.gender === "female"
      ? "从开头到结尾始终是同一名成年女性；短发、工装、中性气质或利落动作不得被解释为男性。禁止男性化、少年男性、胡须、喉结、男性面部骨相、男性化宽厚体态或性别转换；也不要用浓妆、夸张曲线或暴露服装代替身份一致性。"
      : identity.gender === "male"
        ? "从开头到结尾始终是同一名成年男性；禁止女性化替换、少年女性、性别转换或用另一张脸接替。"
        : "保持正式资产中的同一身份、年龄、面部、体态和服装，不得自行改变或猜测性别。";
    return `- ${identity.name}${facts ? `：${facts}。` : "："}${genderRule}`;
  });
  return [
    "",
    "【人物语义身份锁定（系统强制）】",
    ...lines,
    "- 本区块只补充身份语义，不新增人物实体；主要角色和剧情配角的外观同时依据实际传入的人物参考图与关键帧总图。",
  ].join("\n");
}

export function buildVideoCharacterIdentityNegative(identities: CharacterSemanticIdentity[]): string {
  return identities.flatMap((identity) => identity.gender === "female"
    ? [`${identity.name}变成男性`, `${identity.name}男性化`, `${identity.name}性别转换`, `${identity.name}胡须或喉结`, `${identity.name}男性面部骨相和体态`]
    : identity.gender === "male"
      ? [`${identity.name}变成女性`, `${identity.name}性别转换`, `${identity.name}换脸`]
      : [`${identity.name}身份漂移`, `${identity.name}年龄漂移`, `${identity.name}换脸`]
  ).join("，");
}

function isAuxiliaryCharacterReference(ref: GenerationReference): boolean {
  if (!isCharacterReference(ref) || ref.category === "character-main") return false;
  // 经过资产库正式设定、归入“剧情配角”的群像不是可丢弃的背景路人。
  // 例如“固定六名成员”本身就是一个需要长期保持六张脸和六套服装的组合角色；
  // 仅凭标题含“众人/群像”把它标成 optional，会在参考位紧张时导致模型重新捏人。
  if (ref.category === "character-supporting") return false;
  if (ref.category === "character-one-off") return true;
  const identity = `${ref.entityName ?? ""} ${ref.title ?? ""}`.trim();
  return /(?:众人|群众|人群|路人|旁观者|围观|背景人物|成员们|员工们|士兵们|群像)/u.test(identity);
}
function isCharacterReference(ref: GenerationReference): boolean {
  return ref.assetKind === "character"
    || ref.role === "character"
    || ref.role === "character-board"
    || ref.itemType === "identity-face"
    || ref.itemType === "stage-outfit"
    || ref.itemType === "character-reference-board";
}

function explicitLeadCharacter(ref: GenerationReference): boolean {
  if (!isCharacterReference(ref) || !ref.logicalId) return false;
  const item = getAssetItem(ref.logicalId);
  if (!item) return false;
  const spec = fromJson<Record<string, unknown>>(item.specJson, {});
  const evidence = [spec["定位"], spec["角色定位"], spec["身份"], item.title]
    .filter(Boolean)
    .join(" ");
  return /(?:主角|女主|男主|主人公)/u.test(evidence);
}

/**
 * 为关键帧拼版标记需要独占身份板的主角。
 * 优先采用资产设定中的“主角/女主/男主”；老项目没有该字段时，回退到本镜首个主要角色。
 */
function markLeadCharacters(references: GenerationReference[]): GenerationReference[] {
  const characterKey = (ref: GenerationReference) => ref.entityCode || ref.entityName || ref.uid || ref.title || "";
  const explicit = new Set(
    references.filter(explicitLeadCharacter).map(characterKey).filter(Boolean),
  );
  const fallback = explicit.size === 0
    ? references.find((ref) => isCharacterReference(ref) && ref.category === "character-main")
    : undefined;
  const leadKeys = explicit.size > 0
    ? explicit
    : new Set(fallback ? [characterKey(fallback)] : []);
  return references.map((ref) => leadKeys.has(characterKey(ref)) ? { ...ref, leadCharacter: true } : ref);
}

/**
 * 视频阶段的系统级人物数量契约。
 * 关键帧总图里同一人物会在四个时间状态中重复出现，必须明确告诉视频模型：
 * 那是同一个实体的时间推进，不能被解释为同一画面中的多个角色。
 */
export function buildVideoCharacterCountContract(characterNames: string[]): string {
  const uniqueNames = [...new Set(characterNames.map((name) => name.trim()).filter(Boolean))];
  const characterLines = uniqueNames.length > 0
    ? uniqueNames.map((name) => `- ${name}：任一单帧中只能出现 1 个实体；从开头到结尾始终是同一个连续人物。`)
    : ["- 本镜每个已登记角色：任一单帧中只能出现 1 个实体；从开头到结尾始终是同一个连续人物。"];
  return [
    "",
    "【人物实体数量锁定（系统强制）】",
    ...characterLines,
    "- 关键帧总图中同一人物在不同区域的重复形象，只代表同一实体在不同时刻的状态，绝不是多个角色。",
    "- 禁止复制人物、人物分身、克隆人、同脸第二人、镜像人物、人物残影、多重曝光、画中画、分屏或拼贴画面。",
    "- 人物移动和动作必须保持单一实体连续性，不得用另一个相同人物接替动作。",
  ].join("\n");
}

export const VIDEO_CHARACTER_DUPLICATION_NEGATIVE = [
  "同一人物重复出现", "人物分身", "克隆人", "同脸第二人", "镜像人物",
  "人物残影", "人物多重曝光", "画中画", "分屏", "拼贴画面",
].join("，");

export function planShotReferences(shotId: string, capability: string): ReferencePlan {
  const fromAssets = resolveShotReferenceImages(shotId);
  const manualRefs = generationReferences(shotId);
  const keyframe = capability === "video" ? selectedAssets(shotId, "image") : undefined;

  const mountedRefs = listShotAssetRefs(shotId);
  const characterIdentities = characterSemanticIdentities(shotId);
  const characterNames = characterIdentities.map(identity => identity.name);

  // 主要角色、剧情配角以及已正式设定的固定群像必须用参考图固定；
  // 只有一次性路人/未归档背景人群可在参考位不足时省略。
  const allAssetReferences: GenerationReference[] = markLeadCharacters([...fromAssets.references, ...manualRefs])
    .map((ref) => isAuxiliaryCharacterReference(ref) ? { ...ref, optionalCharacter: true } : ref);
  const omitAuxiliaryCharacters = capability === "video" && Boolean(keyframe);
  const auxiliaryCharacterNames = new Set(allAssetReferences.filter(isAuxiliaryCharacterReference).map((ref) => ref.entityName).filter(Boolean));
  const omittedCharacterReferences = omitAuxiliaryCharacters
    ? allAssetReferences.filter(isAuxiliaryCharacterReference)
    : [];
  const retainedReferences = omitAuxiliaryCharacters
    ? allAssetReferences.filter((ref) => !isAuxiliaryCharacterReference(ref))
    : allAssetReferences;
  const characterBlockedUids = new Set(mountedRefs
    .filter((ref) => ref.item?.kind === "character")
    .flatMap((ref) => ref.item ? [ref.item.uid, `${ref.item.uid}-COMPANION`] : []));
  const blocked = omitAuxiliaryCharacters
    ? fromAssets.blocked.filter((entry) => !characterBlockedUids.has(entry.uid))
    : fromAssets.blocked;

  const merged: GenerationReference[] = capability === "video" && keyframe
    ? [
        {
          role: "keyframe",
          path: keyframe.path,
          title: `本镜关键帧总图（${keyframe.width ?? "?"}×${keyframe.height ?? "?"}，2×2 四宫格）`,
          itemType: "keyframe-board",
        },
        ...retainedReferences,
      ]
    : retainedReferences;

  const seen = new Set<string>();
  const references = merged.filter((ref, index) => {
    const key = ref.path ?? ref.url ?? `${ref.role}-${index}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { references, keyframe, blocked, omittedCharacterReferences, characterNames: characterNames.filter((name) => !auxiliaryCharacterNames.has(name)), characterIdentities };
}

const USAGE_BY_ITEM_TYPE: Record<string, string> = {
  "keyframe-board": "整镜的 2×2 关键帧总图，作为动作推进和构图控制；左上 First、右上 过渡1、左下 过渡2、右下 Last",
  "keyframe-history": "这个分镜历史某版关键帧总图（含该版驳回原因）；除被点名要修的部分外，其余内容保持一致，并避免重复历史错误",
  "identity-face": "人物**面部**特征（脸型、五官、发型、发色）以此为准，不要从这张图取服装",
  "stage-outfit": "人物**服装与体态**以此为准，不要从这张图取面部特征",
  "style-master": "整体色调、材质与画面质感以此为准，不取具体人物或物件",
  "location-master": "空间结构、材质与光线以此为准",
  "prop-master": "道具形制与材质以此为准",
};

const REFERENCE_ROLE_LABEL: Record<string, string> = {
  keyframe: "关键帧总图（2×2 四宫格）",
  "keyframe-history": "历史版本关键帧总图（精修档案）",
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
