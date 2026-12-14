import { invokeText } from "../engine/invoke.ts";
import { createHash } from "node:crypto";
import { db } from "../db.ts";
import {
  createAssetItem, getAssetItem, listAssetItems, normalizeAssetCategory,
  type AssetCategory, type AssetItem, type AssetItemType, type AssetKind,
} from "./asset-items.ts";
import { addShotAssetRef, listShotAssetRefs } from "./shot-refs.ts";
import { getEpisode, getShot, listShots, updateShot, type Shot } from "../domain.ts";
import { assertSceneBindingApproval, type SceneBindingApproval } from "./scene-asset-binding.ts";
import { readAssetContinuity, resolveRegisteredEntityName, unresolvedPossibleRoleAlias } from "./continuity-contract.ts";
import { recordAssetCoverageBasis } from "./asset-coverage-basis.ts";
import { isShotAssetRefExcluded, listShotAssetRefExclusions } from "./asset-ref-exclusions.ts";
import { hasVisibleCharacterMention } from "./character-mentions.ts";

/**
 * 从分镜内容推导需要哪些资产，并挂载到分镜上。
 *
 * 设计要点：
 * - **按集分析**而不是按镜：80 集 320 个分镜逐个调模型既慢又贵，一集一次足够
 * - **资产库中已有的直接引用**（允许占位，哪怕还没生成）
 * - **库中没有的在库中增设**（补齐提示词，但不生图），同时挂上占位引用
 * - 全程只做"计划"，不触发任何生图
 */

const KIND_LABEL: Record<string, string> = {
  character: "人物", location: "场景", prop: "道具",
};

/** 新实体按种类落到哪种条目类型 */
const ITEM_TYPE_BY_KIND: Record<string, AssetItemType> = {
  character: "identity-face",
  location: "location-master",
  prop: "prop-master",
};
const ASPECT_BY_TYPE: Record<string, string> = {
  "identity-face": "2:3",
  "location-master": "3:2",
  "prop-master": "1:1",
};
/** 挂到分镜上时用的角色 */
const REF_ROLE_BY_KIND: Record<string, string> = {
  character: "character",
  location: "location",
  prop: "prop",
};

export type MountedEntity = {
  kind: string;
  /** 资产库三级业务分类，例如主要角色、常驻场景、关键道具。 */
  category?: AssetCategory;
  /** 角色会展开为 identity-face 与 stage-outfit 两条 */
  itemType?: AssetItemType;
  name: string;
  /** 命中库中已有条目时给出 */
  matchedItemId?: string;
  matchedUid?: string;
  matchedTitle?: string;
  matchedStatus?: string;
  /** 库中没有，需要新建 */
  needsCreate: boolean;
  /** 新实体的外观描述（由模型补） */
  visual?: string;
};

export type ShotMountPlan = {
  shotId: string;
  code: string;
  title: string;
  entities: MountedEntity[];
  /** 本次会新增的引用数（已存在的引用不重复挂） */
  newRefCount: number;
};

export type NewEntityPlan = {
  kind: AssetKind;
  category: AssetCategory;
  name: string;
  visual: string;
  itemType: AssetItemType;
  prompt: string;
  aspectRatio: string;
  /** 跨镜头复用的实体必须建立统一资产，避免每镜各画一套 */
  consistency?: "cross-shot" | "single-shot";
  reason?: string;
};

export type EpisodeMountPlan = {
  episodeId: string;
  /** Runtime delta repairs are not a complete semantic inventory. */
  coverageScope?: "complete" | "delta";
  sceneBindingApproval?: SceneBindingApproval;
  inputSignature?: string;
  episodeCode: string;
  episodeTitle: string;
  shots: ShotMountPlan[];
  newEntities: NewEntityPlan[];
  summary: {
    shots: number;
    totalEntities: number;
    matched: number;
    toCreate: number;
    newRefs: number;
    skippedExistingRefs: number;
  };
  warnings: string[];
  profileLabel?: string;
};

/**
 * 从实体名派生稳定的短代码，用于拼 uid。
 *
 * 中文名直接清洗会被剥成空串（uid 全变成 X），多个新实体会撞唯一索引。
 * 所以：含 ASCII 字母数字就用它；纯中文等则取名称哈希生成确定性短码
 * （同一名称永远得到同一代码，重复挂载不会产生重复条目）。
 */
function entityCodeFor(name: string): string {
  const ascii = name.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (ascii.length >= 2) return ascii.slice(0, 6);
  let hash = 2166136261;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const code = (hash >>> 0).toString(36).toUpperCase().padStart(6, "0");
  return `N${code.slice(0, 5)}`;
}

function shotBrief(shot: Shot, index: number): string {
  const lines: string[] = [`第${index + 1}镜《${shot.title}》`];
  try {
    const spec = JSON.parse(shot.specJson || "{}") as {
      logline?: string;
      beats?: { startSec: number; endSec: number; action: string }[];
      dialogue?: { speaker: string; line: string }[];
      narration?: { line: string }[];
    };
    if (spec.logline) lines.push(`  剧情任务：${spec.logline}`);
    if (spec.beats?.length) {
      lines.push(`  动作：${spec.beats.map((b) => `${b.startSec}-${b.endSec}秒 ${b.action}`).join("；")}`);
    }
    if (spec.dialogue?.length) {
      lines.push(`  台词：${spec.dialogue.map((d) => `${d.speaker}「${d.line}」`).join("；")}`);
    }
    if (spec.narration?.length) {
      lines.push(`  旁白：${spec.narration.map((n) => `「${n.line}」`).join("；")}`);
    }
  } catch {
    // 没有结构化结果时退回标题 + 提示词
  }
  if (lines.length === 1 && shot.prompt) lines.push(`  画面：${shot.prompt.slice(0, 200)}`);
  return lines.join("\n");
}

export function buildEpisodeMountingPrompt(
  episode: { code: string; title: string },
  shots: Shot[],
  library: AssetItem[],
): string {
  const byKind: Record<string, string[]> = { character: [], location: [], prop: [] };
  for (const item of library) {
    if (byKind[item.kind]) {
      const contract = readAssetContinuity(item.specJson);
      byKind[item.kind].push(`${item.entityName}${contract.aliases.length ? `（别名：${contract.aliases.join("、")}）` : ""}${contract.distinctFrom.length ? `（不同于：${contract.distinctFrom.join("、")}）` : ""}`);
    }
  }
  const knownLines = Object.entries(byKind)
    .filter(([, names]) => names.length > 0)
    .map(([kind, names]) => `${KIND_LABEL[kind]}：${[...new Set(names)].join("、")}`);

  return [
    `# 已知资产清单（名称必须与此完全一致，能对上就用这里的名字）`,
    knownLines.length ? knownLines.join("\n") : "（资产库目前为空）",
    "",
    `# 本集分镜（${episode.code}《${episode.title}》，共 ${shots.length} 镜）`,
    shots.map((s, i) => shotBrief(s, i)).join("\n\n"),
    "",
    "# 任务",
    "判断**每一镜的画面里实际出现**的人物、场景、道具。",
    "规则（宁缺毋滥，错了比漏了更麻烦）：",
    "- 只列画面里**明确出现**的实体；仅被台词提及、或只是'可能在附近'的不要列",
    "- **名称必须与「已知资产清单」完全一致**才算命中已有资产。",
    "  括号内的别名也指向括号前的同一个实体；同一人物的不同称呼必须统一输出主名。",
    "  病人/患者等泛称若没有明确身份依据，不得擅自合并，也不要各自新建后当成两个人；请在结果中保留事实，待人工确认身份。",
    "  不确定是不是同一个东西时（例如剧本写「公共屏」而清单里是「唐小满的碎屏」），",
    "  **不要强行套用已有名称**——在 newEntities 里作为新实体列出，或直接不列",
    "- 场景只在剧本明确交代所在空间时列出，不要靠联想补充",
    "- 道具只列画面里能被看到、且对这段剧情有作用的关键物件；不列背景杂物",
    "- 为每个 newEntities 选择三级分类 category：",
    "  人物只能用 character-main（主要角色）/ character-supporting（剧情配角）/ character-one-off（一次性角色）；",
    "  场景只能用 location-core（核心场景）/ location-recurring（常驻场景）/ location-one-off（临时场景）；",
    "  道具只能用 prop-key（关键道具）/ prop-recurring（常用道具）/ prop-one-off（一次性道具）。",
    "  判断依据是整部/整集剧情作用与复用频率；信息不足时人物归剧情配角，场景和道具归常驻/常用。",
    "- **跨镜头复用判定**：同一个道具若在本集 2 个及以上分镜出现，必须在 newEntities 中列出，",
    "  即使它很小、不是主线道具；跨镜头道具要统一形制、材质、颜色和磨损状态。",
    "  这类道具在 newEntities 里标 consistency: cross-shot，避免每个分镜各画一套。",
    "- 不要臆造剧本里没有的实体",
    "",
    "# 输出格式",
    "只输出 JSON，不要解释、不要 Markdown 代码围栏：",
    `{
  "shots": [
    { "index": 1, "characters": ["名字"], "locations": [], "props": ["氧气瓶", "遥控器"] }
  ],
  "newEntities": [
    {
      "kind": "prop",
      "category": "prop-recurring",
      "name": "遥控器",
      "visual": "段魁手中控制仓库大门落锁的小型遥控装置",
      "consistency": "cross-shot",
      "reason": "第2、5、8镜复用，必须统一形制"
    }
  ]
}`,
    "",
    "# 两条硬性要求",
    "1. 分镜列表里要写出该镜出现的**所有**人物/场景/道具，**包括资产库里没有的新实体**——",
    "   新实体也要用它的名字出现在对应分镜的数组里，不能只写在 newEntities。",
    "2. newEntities 里的**每一个名字**，都必须至少在某一个 shots 的数组里出现过；",
    "   它只是给这些名字补一句视觉描述，不是另一份独立清单。",
  ].join("\n");
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const candidate = fence ? fence[1] : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型输出里找不到 JSON");
  return JSON.parse(candidate.slice(start, end + 1));
}

type MountingModelOutput = {
  shots?: { index?: number; characters?: string[]; locations?: string[]; props?: string[] }[];
  newEntities?: { kind?: string; category?: string; name?: string; visual?: string; consistency?: string; reason?: string }[];
};

/** Only confirmed narrative inputs, not derived prompts/QC or changing task status. */
export function episodeMountingInputSignature(episodeId: string): string {
  const episode = getEpisode(episodeId);
  const shots = listShots(episodeId).map(shot => {
    let spec: Record<string, unknown> = {};
    try { spec = JSON.parse(shot.specJson || "{}"); } catch { /* legacy plain shot */ }
    const exclusions = listShotAssetRefExclusions(shot.id).map(({ itemId, kind, itemType, entityCode, entityName }) =>
      [itemId, kind, itemType, entityCode, entityName]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return { id: shot.id, code: shot.code, title: shot.title, prompt: shot.prompt, focusCharacters: shot.focusCharacters,
      ...(exclusions.length ? { manualRefExclusions: exclusions } : {}),
      narrative: ["logline", "beats", "dialogue", "narration", "firstFrame", "lastFrame", "focusCharacters"]
        .map(key => spec?.[key] ?? null) };
  });
  return createHash("sha256").update(JSON.stringify({ dramaId: episode?.dramaId,
    code: episode?.code, title: episode?.title, shots })).digest("hex");
}

function mountingFailure(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

/** Codex 的严格结构化输出约束；业务层仍会再核对镜头索引和资产库。 */
export const MOUNTING_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["shots", "newEntities"],
  properties: {
    shots: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["index", "characters", "locations", "props"],
        properties: {
          index: { type: "integer", minimum: 1 },
          characters: { type: "array", items: { type: "string" } },
          locations: { type: "array", items: { type: "string" } },
          props: { type: "array", items: { type: "string" } },
        },
      },
    },
    newEntities: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "category", "name", "visual", "consistency", "reason"],
        properties: {
          kind: { type: "string", enum: ["character", "location", "prop"] },
          category: {
            type: "string",
            enum: [
              "character-main", "character-supporting", "character-one-off",
              "location-core", "location-recurring", "location-one-off",
              "prop-key", "prop-recurring", "prop-one-off",
            ],
          },
          name: { type: "string" },
          visual: { type: "string" },
          consistency: { type: "string", enum: ["cross-shot", "single-shot"] },
          reason: { type: "string" },
        },
      },
    },
  },
} as const;

export const MOUNTING_SYSTEM_PROMPT =
  "你是漫剧制片助理，擅长从剧本中准确判断画面里实际出现的实体。你只依据给定内容判断，不臆造。";

type MountingPlanResult =
  | { ok: true; plan: EpisodeMountPlan }
  | { ok: false; error: { code: string; message: string } };

function validateMountingOutput(parsed: MountingModelOutput, expectedShots: number): string | null {
  if (!Array.isArray(parsed.shots) || !Array.isArray(parsed.newEntities)) {
    return "输出必须同时包含 shots 和 newEntities 数组";
  }
  if (parsed.shots.length !== expectedShots) {
    return `输出包含 ${parsed.shots.length} 镜，但本集共有 ${expectedShots} 镜`;
  }
  const indexes = parsed.shots.map((row) => Number(row.index));
  if (new Set(indexes).size !== expectedShots || indexes.some((index, i) => index !== i + 1)) {
    return "shots.index 必须从 1 起连续覆盖本集每一个分镜";
  }
  return null;
}

/** 将模型原始文本转为可供人工复核的挂载方案；不会写入资产库。 */
export function planEpisodeMountingFromOutput(
  episodeId: string,
  text: string,
  profileLabel?: string,
  expectedInputSignature?: string,
): MountingPlanResult {
  const episode = getEpisode(episodeId);
  if (!episode) return { ok: false, error: { code: "EPISODE_NOT_FOUND", message: "剧集不存在" } };
  const inputSignature = episodeMountingInputSignature(episodeId);
  if (expectedInputSignature && expectedInputSignature !== inputSignature) {
    return { ok: false, error: { code: "MOUNTING_INPUT_CHANGED", message: "资产分析期间确认分镜已变化，请按最新分镜重新分析；旧方案未写入。" } };
  }
  const shots = listShots(episodeId);
  if (shots.length === 0) {
    return { ok: false, error: { code: "NO_SHOTS", message: "该集还没有分镜，无法分析。" } };
  }

  const library = listAssetItems({ dramaId: episode.dramaId });
  let parsed: MountingModelOutput;
  try {
    parsed = extractJson(text) as MountingModelOutput;
  } catch (error) {
    return { ok: false, error: { code: "INVALID_OUTPUT", message: `模型输出无法解析：${String(error)}` } };
  }
  const invalid = validateMountingOutput(parsed, shots.length);
  if (invalid) return { ok: false, error: { code: "INVALID_OUTPUT", message: invalid } };

  const canonicalName = (kind: string, name: string) =>
    resolveRegisteredEntityName(library, kind, name) ?? name.trim();
  for (const row of parsed.shots ?? []) {
    row.characters = (row.characters ?? []).map((name) => canonicalName("character", String(name)));
    row.locations = (row.locations ?? []).map((name) => canonicalName("location", String(name)));
    row.props = (row.props ?? []).map((name) => canonicalName("prop", String(name)));
  }
  for (const row of parsed.newEntities ?? []) {
    row.name = canonicalName(String(row.kind ?? ""), String(row.name ?? ""));
  }
  const characterNames = [...new Set((parsed.shots ?? []).flatMap((row) => row.characters ?? [])
    .map((name) => name.trim()).filter(Boolean))];
  for (const name of characterNames) {
    const possibleExisting = library.find((item) => item.kind === "character"
      && unresolvedPossibleRoleAlias(library, name, item.entityName));
    if (possibleExisting) {
      return { ok: false, error: {
        code: "ALIAS_REVIEW_REQUIRED",
        message: `分镜称呼「${name}」可能就是现有角色「${possibleExisting.entityName}」，但尚无正式别名绑定。请到「资产库 → 该角色条目 → 跨镜头身份与固定属性」登记别名，或填写「明确不是同一实体」；也可以把分镜改为明确身份，然后重新分析。系统不会自动建立重复人物资产。`,
      } };
    }
  }
  for (let i = 0; i < characterNames.length; i += 1) {
    for (let j = i + 1; j < characterNames.length; j += 1) {
      if (unresolvedPossibleRoleAlias(library, characterNames[i]!, characterNames[j]!)) {
        return { ok: false, error: {
          code: "ALIAS_REVIEW_REQUIRED",
          message: `人物称呼「${characterNames[i]}」与「${characterNames[j]}」可能指同一人。请到「资产库 → 角色条目 → 跨镜头身份与固定属性」明确主资产并登记别名或「明确不是同一实体」，然后重新分析；系统不会据此自动创建两个身份。`,
        } };
      }
    }
  }

  // 名称 → 条目（同种类内按名称匹配，先精确后去空格）
  const norm = (s: string) => s.replace(/\s+/g, "").trim();
  const byEntityType = new Map<string, AssetItem>();
  for (const item of library) {
    byEntityType.set(`${item.kind}:${norm(item.entityName)}:${item.itemType}`, item);
  }

  const newEntityMap = new Map<string, NewEntityPlan>();
  for (const row of parsed.newEntities ?? []) {
    const kind = String(row.kind ?? "").trim();
    const name = String(row.name ?? "").trim();
    if (!name || !ITEM_TYPE_BY_KIND[kind]) continue;
    const visual = String(row.visual ?? "").trim() || `${name}（待补充视觉描述）`;
    const itemTypes: AssetItemType[] = kind === "character"
      ? ["identity-face", "stage-outfit"]
      : [ITEM_TYPE_BY_KIND[kind]];
    for (const itemType of itemTypes) {
      const key = `${kind}:${norm(name)}:${itemType}`;
      if (byEntityType.has(key) || newEntityMap.has(key)) continue;
      newEntityMap.set(key, {
        kind: kind as AssetKind,
        category: normalizeAssetCategory(kind as AssetKind, row.category),
        name,
        visual,
        itemType,
        prompt: visual,
        aspectRatio: ASPECT_BY_TYPE[itemType] ?? "1:1",
        consistency: row.consistency === "cross-shot" ? "cross-shot" : undefined,
        reason: String(row.reason ?? "").trim() || undefined,
      });
    }
  }

  // 代码兜底：统计道具在多少镜出现。跨 2 镜以上且库中不存在时，
  // 即使模型漏写在 newEntities，也自动建立统一占位资产。
  const propOccurrences = new Map<string, Set<number>>();
  for (const row of parsed.shots ?? []) {
    const shotIndex = Number(row.index ?? 0);
    for (const rawName of row.props ?? []) {
      const name = String(rawName).trim();
      if (!name) continue;
      const key = norm(name);
      const occurrences = propOccurrences.get(key) ?? new Set<number>();
      occurrences.add(shotIndex);
      propOccurrences.set(key, occurrences);
    }
  }
  for (const [nameKey, occurrences] of propOccurrences) {
    if (occurrences.size < 2) continue;
    const key = `prop:${nameKey}:prop-master`;
    if (byEntityType.has(key)) continue;
    const reason = `跨镜头一致性：第 ${[...occurrences].sort((a, b) => a - b).join("、")} 镜复用，需要统一形制。`;
    const existing = newEntityMap.get(key);
    if (existing) {
      if (!existing.consistency) {
        newEntityMap.set(key, { ...existing, consistency: "cross-shot", reason: existing.reason || reason });
      }
      continue;
    }
    const name = [...newEntityMap.values()].find((item) => item.kind === "prop" && norm(item.name) === nameKey)?.name ?? nameKey;
    const visual = `${name}（跨 ${occurrences.size} 个镜头出现，需统一形制、材质、颜色与磨损状态）`;
    newEntityMap.set(key, {
      kind: "prop",
      category: "prop-recurring",
      name,
      visual,
      itemType: "prop-master",
      prompt: visual,
      aspectRatio: ASPECT_BY_TYPE["prop-master"] ?? "1:1",
      consistency: "cross-shot",
      reason,
    });
  }

  // 即使模型只提到某个角色一次，也要确保 identity-face 与 stage-outfit
  // 两个条目都存在；已有其中一个时，自动把缺失的另一个加入新建计划。
  const plannedCharacterNames = new Set<string>();
  for (const row of parsed.shots ?? []) {
    for (const rawName of row.characters ?? []) {
      const name = String(rawName).trim();
      if (name) plannedCharacterNames.add(name);
    }
  }
  for (const name of plannedCharacterNames) {
    const base = `character:${norm(name)}`;
    const existingSibling = byEntityType.get(`${base}:identity-face`) ?? byEntityType.get(`${base}:stage-outfit`);
    for (const itemType of ["identity-face", "stage-outfit"] as AssetItemType[]) {
      const key = `${base}:${itemType}`;
      if (byEntityType.has(key) || newEntityMap.has(key)) continue;
      const visual = existingSibling?.prompt?.trim() || `${name}的角色外观设定（待补充细节）`;
      newEntityMap.set(key, {
        kind: "character",
        category: existingSibling?.category ?? "character-supporting",
        name,
        visual,
        itemType,
        prompt: visual,
        aspectRatio: ASPECT_BY_TYPE[itemType] ?? "2:3",
      });
    }
  }

  const warnings: string[] = [];
  const existingRefs = new Map<string, Set<string>>();
  for (const shot of shots) {
    existingRefs.set(shot.id, new Set(listShotAssetRefs(shot.id).map((r) => r.itemId)));
  }

  const shotPlans: ShotMountPlan[] = shots.map((shot, index) => {
    const row = (parsed.shots ?? []).find((s) => Number(s.index) === index + 1) ?? {};
    const entities: MountedEntity[] = [];
    const groups: [string, string[] | undefined][] = [
      ["character", row.characters],
      ["location", row.locations],
      ["prop", row.props],
    ];
    const seenEntityTypes = new Set<string>();
    for (const [kind, names] of groups) {
      for (const rawName of names ?? []) {
        const name = String(rawName).trim();
        if (!name) continue;
        const entityBase = `${kind}:${norm(name)}`;
        const itemTypes: AssetItemType[] = kind === "character"
          ? ["identity-face", "stage-outfit"]
          : [ITEM_TYPE_BY_KIND[kind]];
        for (const itemType of itemTypes) {
          const key = `${entityBase}:${itemType}`;
          if (seenEntityTypes.has(key)) continue;
          seenEntityTypes.add(key);
          const hit = byEntityType.get(key);
          if (hit) {
            entities.push({
              kind, category: hit.category, name, itemType,
              matchedItemId: hit.id,
              matchedUid: hit.uid,
              matchedTitle: hit.title,
              matchedStatus: hit.status,
              needsCreate: false,
            });
          } else if (newEntityMap.has(key)) {
            entities.push({
              kind, category: newEntityMap.get(key)!.category, name, itemType,
              needsCreate: true,
              visual: newEntityMap.get(key)!.visual,
            });
          } else {
            warnings.push(`第${index + 1}镜出现的「${name}」缺少 ${itemType} 条目，已跳过`);
          }
        }
      }
    }
    const newRefCount = entities.filter((e) => {
      const exist = existingRefs.get(shot.id);
      return e.matchedItemId ? !exist?.has(e.matchedItemId) : true;
    }).length;
    return { shotId: shot.id, code: shot.code, title: shot.title, entities, newRefCount };
  });

  // 校验：模型有时把新实体只写在 newEntities 里、却没放进任何分镜，
  // 那样就没有落脚点、无法建立引用。这里如实报出来而不是静默丢弃。
  const referencedNew = new Set(
    shotPlans.flatMap((s) => s.entities.filter((e) => e.needsCreate).map((e) => `${e.kind}:${norm(e.name)}:${e.itemType ?? ITEM_TYPE_BY_KIND[e.kind]}`)),
  );
  for (const [key, entity] of newEntityMap) {
    if (!referencedNew.has(key)) {
      warnings.push(
        `新实体「${entity.name}」没有被写进任何分镜，无法建立引用（模型输出不一致）。请重跑分析，或手工在资产库新增。`,
      );
      newEntityMap.delete(key);
    }
  }

  const totalEntities = shotPlans.reduce((n, s) => n + s.entities.length, 0);
  const matched = shotPlans.reduce((n, s) => n + s.entities.filter((e) => !e.needsCreate).length, 0);
  const toCreate = newEntityMap.size;
  const newRefs = shotPlans.reduce((n, s) => n + s.newRefCount, 0);

  return {
    ok: true,
    plan: {
      episodeId,
      inputSignature,
      episodeCode: episode.code,
      episodeTitle: episode.title,
      shots: shotPlans,
      newEntities: [...newEntityMap.values()],
      summary: {
        shots: shots.length,
        totalEntities,
        matched,
        toCreate,
        newRefs,
        skippedExistingRefs: totalEntities - newRefs,
      },
      warnings,
      profileLabel,
    },
  };
}

/** 分析一集并生成挂载方案（不写库） */
export async function planEpisodeMounting(
  episodeId: string,
  options: { profileId?: string } = {},
): Promise<MountingPlanResult> {
  const episode = getEpisode(episodeId);
  if (!episode) return { ok: false, error: { code: "EPISODE_NOT_FOUND", message: "剧集不存在" } };
  const shots = listShots(episodeId);
  if (shots.length === 0) {
    return { ok: false, error: { code: "NO_SHOTS", message: "该集还没有分镜，无法分析。" } };
  }
  const library = listAssetItems({ dramaId: episode.dramaId });
  const inputSignature = episodeMountingInputSignature(episodeId);
  const invoked = await invokeText({
    prompt: buildEpisodeMountingPrompt({ code: episode.code, title: episode.title }, shots, library),
    scope: { dramaId: episode.dramaId, targetType: "episode", targetId: episode.id, taskRole: "asset-mount" },
    profileId: options.profileId,
    systemPromptOverride: MOUNTING_SYSTEM_PROMPT,
    // 推理模型会把推理算进输出预算，按集分析输出较长，给足余量
    configOverrides: { maxTokens: 32768 },
    requestOptions: { codexOutputSchema: MOUNTING_OUTPUT_SCHEMA },
  });
  if (!invoked.ok) return { ok: false, error: invoked.error };
  return planEpisodeMountingFromOutput(episodeId, invoked.text, invoked.profileLabel, inputSignature);
}

/**
 * 执行挂载方案：先建缺失资产，再建立引用。
 *
 * 要新建哪些条目**从分镜实体推导**，而不是信任 plan.newEntities 与分镜实体的名称一致：
 * 模型在「分镜里列的名字」和「newEntities 里列的名字」可能写法不同，
 * 靠名称做第二次匹配会静默丢条目（实际踩过：报告"新建 0 条"，但确实有 3 个新实体）。
 */
export function applyEpisodeMounting(plan: EpisodeMountPlan) {
  db.exec("SAVEPOINT apply_episode_mounting");
  try {
    const result = applyEpisodeMountingAtomic(plan);
    db.exec("RELEASE SAVEPOINT apply_episode_mounting");
    return result;
  } catch (error) {
    db.exec("ROLLBACK TO SAVEPOINT apply_episode_mounting");
    db.exec("RELEASE SAVEPOINT apply_episode_mounting");
    throw error;
  }
}

function applyEpisodeMountingAtomic(original: EpisodeMountPlan): {
  createdItems: number;
  addedRefs: number;
  createdUids: string[];
  skipped: { shotCode: string; name: string; reason: string }[];
} {
  // Never mutate the retained preview; repeated application is idempotent.
  const plan = structuredClone(original);
  const episode = getEpisode(plan.episodeId);
  if (!episode) throw new Error("剧集不存在");
  if (!plan.inputSignature || plan.inputSignature !== episodeMountingInputSignature(plan.episodeId)) {
    mountingFailure("MOUNTING_INPUT_CHANGED", "确认分镜已变化或方案缺少版本信息，请重新分析；没有创建或挂载任何资产。");
  }
  for (const shot of plan.shots) {
    if (getShot(shot.shotId)?.episodeId !== episode.id) {
      mountingFailure("MOUNTING_SHOT_MISMATCH", "方案包含不属于本集的分镜；没有写入任何资产。");
    }
  }
  if (plan.sceneBindingApproval) {
    assertSceneBindingApproval(plan.sceneBindingApproval);
    if (plan.shots.length !== 1 || plan.shots[0]!.shotId !== plan.sceneBindingApproval.context.shotId)
      mountingFailure("SCENE_BINDING_SCOPE_MISMATCH", "局部实体绑定只能应用于原分镜。");
    for (const binding of plan.sceneBindingApproval.bindings) for (const id of binding.itemIds)
      if (!plan.shots[0]!.entities.some(e => e.kind === binding.kind && e.matchedItemId === id && !e.needsCreate))
        mountingFailure("SCENE_BINDING_PLAN_MISMATCH", "绑定与实际挂载方案不一致。");
  }
  const currentLibrary = listAssetItems({ dramaId: episode.dramaId });
  const normalize = (value: string) => value.replace(/\s+/g, "").trim();
  // 重规划/资产发现只挂“可见动作里出场”的角色引用：台词、梗概、旁白里提到但不入画的人物
  // 不建立可见角色引用，避免关键帧阶段被 KEYFRAME_UNDECLARED_NEW_CAST 拦下。
  filterInvisibleCharacterMounts(plan, normalize);
  for (const shotPlan of plan.shots) for (const entity of shotPlan.entities) {
    const canonical = resolveRegisteredEntityName(currentLibrary, entity.kind, entity.name) ?? entity.name;
    const itemType = entity.itemType ?? ITEM_TYPE_BY_KIND[entity.kind];
    const matches = currentLibrary.filter(item => item.kind === entity.kind && item.itemType === itemType
      && normalize(item.entityName) === normalize(canonical));
    const explicit = entity.matchedItemId ? getAssetItem(entity.matchedItemId) : undefined;
    if (entity.matchedItemId && (!explicit || explicit.dramaId !== episode.dramaId || !matches.some(item => item.id === explicit.id))) {
      mountingFailure("MOUNTING_ASSET_MISMATCH", `「${entity.name}」的匹配条目已失效或不属于本剧，需重新分析。`);
    }
    // Newly created shared drafts are reusable; multiple costume variants are not interchangeable.
    const reusable = explicit ?? (matches.length === 1 ? matches[0] : undefined);
    if (isShotAssetRefExcluded(shotPlan.shotId, reusable ?? { id: entity.matchedItemId ?? "", kind: entity.kind as AssetKind,
      itemType, entityCode: "", entityName: canonical }))
      mountingFailure("REF_MANUALLY_REMOVED", `「${canonical}」的引用已被人工移除，请明确重新挂载；旧分析不能恢复引用或新建替代草稿。`);
    if (!explicit && matches.length > 1) mountingFailure("MOUNTING_VARIANT_AMBIGUOUS", `「${entity.name}」存在多个造型，请明确选择后再挂载。`);
    if (reusable?.status === "archived") mountingFailure("MOUNTING_ASSET_ARCHIVED", `「${entity.name}」已作废，不自动恢复或创建替代资产。`);
    if (reusable) { entity.matchedItemId = reusable.id; entity.needsCreate = false; }
    entity.name = canonical;
  }
  const names = [...new Set(plan.shots.flatMap((shot) => shot.entities
    .filter((entity) => entity.kind === "character")
    .map((entity) => resolveRegisteredEntityName(currentLibrary, "character", entity.name) ?? entity.name)))];
  for (let i = 0; i < names.length; i += 1) {
    for (let j = i + 1; j < names.length; j += 1) {
      if (unresolvedPossibleRoleAlias(currentLibrary, names[i]!, names[j]!)) {
        throw new Error(`人物「${names[i]}」和「${names[j]}」可能为同一人；请到「资产库 → 角色条目 → 跨镜头身份与固定属性」登记别名或填写「明确不是同一实体」，然后重跑资产分析。`);
      }
    }
  }
  for (const name of names) {
    const possibleExisting = currentLibrary.find((item) => item.kind === "character"
      && unresolvedPossibleRoleAlias(currentLibrary, name, item.entityName));
    if (possibleExisting) throw new Error(`「${name}」可能是现有角色「${possibleExisting.entityName}」。请到「资产库 → 该角色条目 → 跨镜头身份与固定属性」绑定别名或填写「明确不是同一实体」，然后重新分析。`);
  }

  const norm = (s: string) => s.replace(/\s+/g, "").trim();
  const metaByKey = new Map<string, NewEntityPlan>(
    plan.newEntities.map((e) => [`${e.kind}:${norm(e.name)}:${e.itemType}`, e]),
  );

  // 1) 汇总本次要新建的条目。角色条目按 itemType 展开，面部和全身分别创建。
  const toCreate = new Map<string, { kind: AssetKind; category: AssetCategory; name: string; visual: string; itemType: AssetItemType; consistency?: string; reason?: string }>();
  for (const shot of plan.shots) {
    for (const entity of shot.entities) {
      if (!entity.needsCreate) continue;
      const itemType = entity.itemType ?? ITEM_TYPE_BY_KIND[entity.kind];
      const key = `${entity.kind}:${norm(entity.name)}:${itemType}`;
      if (toCreate.has(key)) continue;
      const meta = metaByKey.get(key);
      toCreate.set(key, {
        kind: entity.kind as AssetKind,
        category: meta?.category ?? normalizeAssetCategory(entity.kind as AssetKind, entity.category),
        name: entity.name,
        itemType,
        visual: (meta?.visual || entity.visual || "").trim() || `${entity.name}（待补充视觉描述）`,
        consistency: meta?.consistency,
        reason: meta?.reason,
      });
    }
  }

  // 2) 建条目（只建条目 + 提示词，不触发生图）
  const createdByKey = new Map<string, string>();
  const createdUids: string[] = [];
  for (const [key, entity] of toCreate) {
    const titleSuffix = entity.itemType === "identity-face"
      ? "面部身份锚点"
      : entity.itemType === "stage-outfit"
        ? "全身造型"
        : entity.kind === "location"
          ? "空间身份锚点"
          : "形制锚点";
    const item = createAssetItem({
      dramaId: episode.dramaId,
      kind: entity.kind,
      category: entity.category,
      entityCode: entityCodeFor(entity.name),
      entityName: entity.name,
      itemType: entity.itemType,
      title: `${entity.name}${titleSuffix}`,
      prompt: entity.visual,
      aspectRatio: ASPECT_BY_TYPE[entity.itemType] ?? "1:1",
      specJson: JSON.stringify({
        来源: "AI 从分镜内容推导",
        三级分类: entity.category,
        一致性: entity.consistency ?? "single-shot",
        一致性理由: entity.reason ?? "",
        provenance: { source: "shot-asset-mounting", createdAs: "draft", episodeId: episode.id,
          firstShotId: plan.shots.find(shot => shot.entities.some(mount =>
            mount.kind === entity.kind && mount.name === entity.name && mount.itemType === entity.itemType))?.shotId },
      }),
    });
    createdByKey.set(key, item.id);
    createdUids.push(item.uid);
  }

  // 3) 建立引用（已有引用不重复；角色会同时引用面部锚点和全身造型）
  let addedRefs = 0;
  const skipped: { shotCode: string; name: string; reason: string }[] = [];
  for (const shotPlan of plan.shots) {
    const existing = new Set(listShotAssetRefs(shotPlan.shotId).map((r) => r.itemId));
    for (const entity of shotPlan.entities) {
      const itemType = entity.itemType ?? ITEM_TYPE_BY_KIND[entity.kind];
      const key = `${entity.kind}:${norm(entity.name)}:${itemType}`;
      const itemId = entity.matchedItemId ?? createdByKey.get(key);
      if (!itemId) {
        skipped.push({ shotCode: shotPlan.code, name: entity.name, reason: "在库中找不到对应条目，且未列入新建" });
        continue;
      }
      if (existing.has(itemId)) continue;
      const result = addShotAssetRef({
        shotId: shotPlan.shotId,
        itemId,
        role: REF_ROLE_BY_KIND[entity.kind] ?? "reference",
      });
      if (result.ok) {
        addedRefs += 1;
        existing.add(itemId);
      } else {
        mountingFailure(result.error.code, result.error.message);
      }
    }
  }

  if (plan.sceneBindingApproval && !skipped.length) {
    const shot = getShot(plan.sceneBindingApproval.context.shotId)!;
    const spec = JSON.parse(shot.specJson || "{}");
    updateShot(shot.id, { specJson: JSON.stringify({ ...spec, sceneAssetBinding: plan.sceneBindingApproval }) });
  }
  if (plan.coverageScope !== "delta" && !skipped.length)
    for (const shot of plan.shots) recordAssetCoverageBasis(shot.shotId, "mounting-plan");
  return { createdItems: createdByKey.size, addedRefs, createdUids, skipped };
}
/** 可见动作文字：First / Last / 动作节拍 / 分格描述，与生图接口 KEYFRAME_UNDECLARED_NEW_CAST 校验同口径。 */
function shotVisibleText(shotId: string): string {
  const shot = getShot(shotId);
  if (!shot) return "";
  let spec: Record<string, unknown> = {};
  try { spec = JSON.parse(shot.specJson || "{}"); } catch { /* legacy narrative */ }
  const beats = Array.isArray(spec.beats) ? spec.beats : [];
  const panels = Array.isArray(shot.keyframePanels) ? shot.keyframePanels : [];
  return [
    spec.firstFrame,
    spec.lastFrame,
    ...beats.map((beat) => (beat && typeof beat === "object" ? (beat as { action?: unknown }).action : undefined)),
    ...panels.map((panel) => (panel && typeof panel === "object" ? (panel as { description?: unknown }).description : panel)),
  ].filter((value): value is string => typeof value === "string" && Boolean(value.trim())).join("\n");
}

/** 只挂可见角色：台词/梗概/旁白里提到但不入画的人物不建立可见引用，也不为其新建资产草稿。 */
function filterInvisibleCharacterMounts(plan: EpisodeMountPlan, normalize: (value: string) => string): void {
  const boundItemIds = new Set(plan.sceneBindingApproval?.bindings.flatMap((binding) => binding.itemIds) ?? []);
  const visibleByShot = new Map(plan.shots.map((shotPlan) => [shotPlan.shotId, shotVisibleText(shotPlan.shotId)]));
  for (const shotPlan of plan.shots) {
    const text = visibleByShot.get(shotPlan.shotId) ?? "";
    if (!text) continue; // 旧数据没有可见文字时无从判断，保持原方案
    shotPlan.entities = shotPlan.entities.filter((entity) => entity.kind !== "character"
      || Boolean(entity.matchedItemId && boundItemIds.has(entity.matchedItemId))
      || hasVisibleCharacterMention(entity.name, text));
  }
  const usedCharacterKeys = new Set(plan.shots.flatMap((shotPlan) => shotPlan.entities
    .filter((entity) => entity.kind === "character")
    .map((entity) => `${entity.kind}:${normalize(entity.name)}:${entity.itemType ?? ITEM_TYPE_BY_KIND[entity.kind]}`)));
  plan.newEntities = plan.newEntities.filter((entity) => entity.kind !== "character"
    || usedCharacterKeys.has(`${entity.kind}:${normalize(entity.name)}:${entity.itemType}`));
}
