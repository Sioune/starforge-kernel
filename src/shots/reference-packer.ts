import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ASSET_DIR, ROOT } from "../db.ts";
import { sha256Hex } from "../providers/adapters/shared.ts";
import { isJimengVideoAdapter } from "../providers/adapters/dreamina-canvas-cli.ts";
import type { ProviderProfile, WorkerRequest } from "../providers/types.ts";
import { PYTHON_EXECUTABLE } from "../system-tools.ts";
import { captureObservedProcess } from "../runtime/process-watchdog.ts";
import { assertMediaWorkCurrent, withMediaWork } from "../runtime/media-work.ts";

export type ReferenceImage = NonNullable<WorkerRequest["referenceImages"]>[number];

export type ReferencePackingMember = {
  logicalId: string;
  label: string;
  title: string;
  uid: string;
  role: string;
};

export type ReferencePackingSlot = {
  key: string;
  label: string;
  kind: "standalone" | "board";
  role: string;
  members: ReferencePackingMember[];
};

export type ReferencePackingPreview = {
  version: 1;
  profileId: string;
  profileLabel: string;
  maxReferences: number;
  logicalCount: number;
  physicalCount: number;
  /** individual = 原图逐张直传；merged = 超出模型上限后启用机械拼版。 */
  strategy: "individual" | "merged";
  /** 与当前物理附件顺序一致的提示词清单，可直接附加到手动复制的提示词。 */
  manifest: string;
  slots: ReferencePackingSlot[];
  warnings: string[];
};

type PlannedSlot = ReferencePackingSlot & {
  references: ReferenceImage[];
  boardKind?: "character" | "prop" | "supplement";
  /** 超出模型上限时，可优先省略的辅助人物槽位。 */
  optional?: boolean;
};

type PackingPlan = ReferencePackingPreview & {
  plannedSlots: PlannedSlot[];
};

// v6: keyframe generation keeps every logical asset. Explicit protagonists get
// their own identity boards; supporting characters are mechanically composed
// into one partitioned ensemble board, leaving room for locations and props.
const BOARD_VERSION = "semantic-reference-board-v6-lead-exclusive-zero-loss";

function positiveInteger(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.floor(parsed)) : undefined;
}

function modelReferenceLimit(profile: ProviderProfile, request?: WorkerRequest): number | undefined {
  const model = String(
    request?.options?.browserModel
    ?? request?.options?.model
    ?? profile.config.model
    ?? "",
  ).trim().toLowerCase();
  if (!model.includes("seedance")) return undefined;
  if (/seedance[\s._-]*2[\s._-]*5/.test(model)) return 50;
  if (/seedance[\s._-]*2(?:[\s._-]*0)?[\s._-]*mini/.test(model)) return 9;
  if (/seedance[\s._-]*2[\s._-]*0/.test(model)) return 9;
  return undefined;
}

export function profileReferenceLimit(profile: ProviderProfile, request?: WorkerRequest): number {
  const byModel = modelReferenceLimit(profile, request);
  if (byModel) return byModel;
  if (profile.features.supportsMultiReference === false) return 1;
  return positiveInteger(profile.features.maxReferences)
    ?? positiveInteger(profile.config.maxReferences)
    ?? (profile.adapter === "codex-image-agent" ? 5 : profile.adapter === "gptsapi-image" ? 16 : 5);
}

function refId(ref: ReferenceImage, index: number): string {
  return ref.logicalId || ref.uid || ref.path || ref.url || `logical-${index + 1}`;
}

function refTitle(ref: ReferenceImage): string {
  return ref.title || ref.uid || ref.entityName || ref.role || "参考资产";
}

function isCharacter(ref: ReferenceImage): boolean {
  return ref.assetKind === "character" || ref.role === "character"
    || ref.itemType === "identity-face" || ref.itemType === "stage-outfit";
}

function isLocation(ref: ReferenceImage): boolean {
  return ref.assetKind === "location" || ref.role === "location" || ref.itemType === "location-master";
}

function isProp(ref: ReferenceImage): boolean {
  return ref.assetKind === "prop" || ref.role === "prop" || ref.itemType === "prop-master";
}

function isStyle(ref: ReferenceImage): boolean {
  return ref.assetKind === "visual-system" || ref.role === "style" || ref.itemType === "style-master";
}

function member(ref: ReferenceImage, index: number, label: string): ReferencePackingMember {
  return {
    logicalId: refId(ref, index),
    label,
    title: refTitle(ref),
    uid: ref.uid || "",
    role: ref.role,
  };
}

function characterEntityKey(ref: ReferenceImage): string {
  return ref.entityCode || ref.entityName || ref.uid || "CHARACTER";
}

function characterEntityOrder(references: ReferenceImage[]): string[] {
  const order: string[] = [];
  for (const ref of references) {
    const key = characterEntityKey(ref);
    if (!order.includes(key)) order.push(key);
  }
  return order;
}

function standalone(key: string, label: string, reference: ReferenceImage, index: number): PlannedSlot {
  return {
    key,
    label,
    kind: "standalone",
    role: reference.role,
    members: [member(reference, index, key.toUpperCase())],
    references: [reference],
    optional: reference.optionalCharacter === true,
  };
}

function individualSlot(reference: ReferenceImage, index: number): PlannedSlot {
  const label = reference.uid || refTitle(reference) || `参考图${index + 1}`;
  return {
    key: `reference-${String(index + 1).padStart(2, "0")}`,
    label,
    kind: "standalone",
    role: reference.role,
    members: [member(reference, index, reference.uid || `REF-${String(index + 1).padStart(2, "0")}`)],
    references: [reference],
    optional: reference.optionalCharacter === true,
  };
}

function board(
  key: string,
  label: string,
  role: string,
  references: ReferenceImage[],
  allReferences: ReferenceImage[],
  boardKind: PlannedSlot["boardKind"],
  entityOrderOverride?: string[],
): PlannedSlot {
  if (references.length === 1 && boardKind !== "character") {
    const index = allReferences.indexOf(references[0]);
    return standalone(key, label, references[0], index);
  }
  const entityOrder = boardKind === "character"
    ? entityOrderOverride ?? characterEntityOrder(references)
    : [];
  const labelFor = (ref: ReferenceImage, index: number) => {
    if (boardKind === "prop") return `P${String(index + 1).padStart(2, "0")}`;
    if (boardKind === "supplement") return `S${String(index + 1).padStart(2, "0")}`;
    const entity = characterEntityKey(ref);
    const entityIndex = Math.max(0, entityOrder.indexOf(entity)) + 1;
    const sameTypeBefore = references.slice(0, index).filter((candidate) =>
      characterEntityKey(candidate) === entity
      && candidate.itemType === ref.itemType
    ).length;
    const suffix = ref.itemType === "identity-face"
      ? sameTypeBefore === 0 ? "FACE" : `FACE-${sameTypeBefore + 1}`
      : ref.itemType === "stage-outfit"
        ? sameTypeBefore === 0 ? "OUTFIT" : `OUTFIT-${sameTypeBefore + 1}`
        : `LOOK-${sameTypeBefore + 1}`;
    return `C${String(entityIndex).padStart(2, "0")}-${suffix}`;
  };
  return {
    key,
    label,
    kind: "board",
    role,
    members: references.map((ref, index) => member(ref, allReferences.indexOf(ref), labelFor(ref, index))),
    references,
    boardKind,
    optional: references.length > 0 && references.every((ref) => ref.optionalCharacter === true),
  };
}

function canCompose(references: ReferenceImage[]): boolean {
  return references.length > 1 && references.every((ref) => Boolean(ref.path && existsSync(ref.path)));
}

function requiresKeyframePackingPolicy(request: WorkerRequest): boolean {
  return request.options?.taskRole === "keyframe-image";
}

function hasRepeatedCharacterReferences(references: ReferenceImage[]): boolean {
  const counts = new Map<string, number>();
  for (const ref of references.filter(isCharacter)) {
    const key = characterEntityKey(ref);
    const next = (counts.get(key) ?? 0) + 1;
    if (next > 1) return true;
    counts.set(key, next);
  }
  return false;
}

/**
 * 将逻辑资产转为供应商可接收的物理附件规划。
  * 普通任务在总参考图不超模型上限时保持原顺序逐张直传。关键帧生图额外执行：
  * 主角独占身份板；配角与固定群像进入带编号分区的合成板；所有挂载资产零丢失。
 */
export function planReferencePacking(request: WorkerRequest, profile: ProviderProfile): PackingPlan {
  const references = request.referenceImages ?? [];
  const maxReferences = profileReferenceLimit(profile, request);
  const indexed = references.map((ref, index) => ({ ref, index }));
  const keyframePackingPolicy = requiresKeyframePackingPolicy(request);
  const needsCharacterBoards = keyframePackingPolicy && hasRepeatedCharacterReferences(references);
  if (references.length <= maxReferences && !needsCharacterBoards) {
    const individual = indexed.map(({ ref, index }) => individualSlot(ref, index));
    const slots = individual.map(({ references: _references, boardKind: _boardKind, ...slot }) => slot);
    const preview = {
      version: 1 as const,
      profileId: profile.id,
      profileLabel: profile.label,
      maxReferences,
      logicalCount: references.length,
      physicalCount: individual.length,
      strategy: "individual" as const,
      manifest: "",
      slots,
      warnings: [] as string[],
    };
    return {
      ...preview,
      manifest: buildReferencePackingManifest(preview, isJimengVideoAdapter(profile.adapter) ? "图片" : "附件", profile.capability === "video"),
      plannedSlots: individual,
    };
  }
  const used = new Set<ReferenceImage>();
  const plannedSlots: PlannedSlot[] = [];
  const warnings: string[] = [];

  const keyframes = indexed.filter(({ ref }) =>
    ref.role === "keyframe" || ref.role === "scene-handoff" || ref.itemType === "keyframe-board" || ref.itemType === "keyframe-history"
  );
  for (const { ref, index } of keyframes) {
    used.add(ref);
    const label = ref.role === "scene-handoff"
      ? (ref.title || "上一镜 Last 无缝承接参考")
      : ref.itemType === "keyframe-history"
      ? (ref.title || "历史版本关键帧总图（精修档案）")
      : "本镜关键帧总图";
    plannedSlots.push(standalone(`keyframe-${index + 1}`, label, ref, index));
  }

  const characters = indexed.filter(({ ref }) => !used.has(ref) && isCharacter(ref)).map(({ ref }) => ref);
  characters.forEach((ref) => used.add(ref));
  if (characters.length > 0) {
    const entityOrder = characterEntityOrder(characters);
    const byEntity = new Map<string, ReferenceImage[]>();
    for (const ref of characters) {
      const key = characterEntityKey(ref);
      const list = byEntity.get(key) ?? [];
      list.push(ref);
      byEntity.set(key, list);
    }
    if (keyframePackingPolicy) {
      const explicitLeadEntities = entityOrder.filter((entity) =>
        (byEntity.get(entity) ?? []).some((ref) => ref.leadCharacter === true)
      );
      const leadEntities = explicitLeadEntities.length > 0
        ? explicitLeadEntities
        : entityOrder.slice(0, 1);
      for (const entity of leadEntities) {
        const refs = byEntity.get(entity) ?? [];
        const entityIndex = entityOrder.indexOf(entity) + 1;
        const entityLabel = refs[0]?.entityName || entity;
        plannedSlots.push(
          board(
            `character-c${String(entityIndex).padStart(2, "0")}`,
            `${entityLabel}主角身份板`,
            "character-board",
            refs,
            references,
            "character",
            entityOrder,
          ),
        );
      }
      const supportingRefs = entityOrder
        .filter((entity) => !leadEntities.includes(entity))
        .flatMap((entity) => byEntity.get(entity) ?? []);
      if (supportingRefs.length > 0) {
        plannedSlots.push(
          board(
            "character-supporting",
            "配角与固定群像身份板",
            "character-board",
            supportingRefs,
            references,
            "character",
            entityOrder,
          ),
        );
      }
    } else {
      for (const [entity, refs] of byEntity) {
        const entityIndex = entityOrder.indexOf(entity) + 1;
        const entityLabel = refs[0]?.entityName || entity;
        plannedSlots.push(
          board(
            `character-c${String(entityIndex).padStart(2, "0")}`,
            `${entityLabel}身份板`,
            "character-board",
            refs,
            references,
            "character",
            entityOrder,
          ),
        );
      }
    }
  }

  const locations = indexed.filter(({ ref }) => !used.has(ref) && isLocation(ref)).map(({ ref }) => ref);
  const primaryLocation = locations.find((ref) => ref.category === "location-core" || ref.category === "location-recurring") ?? locations[0];
  if (primaryLocation) {
    used.add(primaryLocation);
    plannedSlots.push(standalone("primary-location", "主要场景", primaryLocation, references.indexOf(primaryLocation)));
  }

  const keyProps = indexed
    .filter(({ ref }) => !used.has(ref) && isProp(ref) && ref.category === "prop-key")
    .map(({ ref }) => ref);
  keyProps.forEach((ref, index) => {
    used.add(ref);
    plannedSlots.push(standalone(`key-prop-${index + 1}`, "关键道具", ref, references.indexOf(ref)));
  });

  const regularProps = indexed.filter(({ ref }) => !used.has(ref) && isProp(ref)).map(({ ref }) => ref);
  regularProps.forEach((ref) => used.add(ref));
  if (regularProps.length > 0) plannedSlots.push(board("props", "道具板", "prop-board", regularProps, references, "prop"));

  const oneOffLocations = locations.filter((ref) => !used.has(ref));
  oneOffLocations.forEach((ref) => used.add(ref));
  if (oneOffLocations.length > 0) {
    plannedSlots.push(board("temporary-locations", "一次性场景板", "supplement-board", oneOffLocations, references, "supplement"));
  }

  const styles = indexed.filter(({ ref }) => !used.has(ref) && isStyle(ref)).map(({ ref }) => ref);
  styles.forEach((ref, index) => {
    used.add(ref);
    plannedSlots.push(standalone(`style-${index + 1}`, "视觉母系统", ref, references.indexOf(ref)));
  });

  const other = indexed.filter(({ ref }) => !used.has(ref)).map(({ ref }) => ref);
  other.forEach((ref) => used.add(ref));
  if (other.length > 0) plannedSlots.push(board("supplement", "补充资产板", "supplement-board", other, references, "supplement"));

  // URL-only 资源无法在本机机械拼版，只能各占一个物理参考位。
  const expandUncomposable = (slots: PlannedSlot[]): PlannedSlot[] => slots.flatMap((slot) => {
    if (slot.kind !== "board" || canCompose(slot.references)) return [slot];
    warnings.push(`${slot.label}包含无法读取的远程参考图，已改为分别提交。`);
    return slot.references.map((ref, index) => standalone(`${slot.key}-${index + 1}`, slot.label, ref, references.indexOf(ref)));
  });
  let compacted = expandUncomposable(plannedSlots);
  // 物理位未用满时，也把本镜核心道具从缩小的道具板中提升为原图独占位。
  if (keyframePackingPolicy && compacted.length < maxReferences && Array.isArray(request.options?.keyframePriorityUids)) {
    const priorityUids = request.options.keyframePriorityUids.filter((uid): uid is string => typeof uid === "string");
    for (const uid of priorityUids) {
      if (compacted.length >= maxReferences) break;
      const index = compacted.findIndex((slot) => slot.kind === "board" && slot.role !== "character-board"
        && slot.references.length > 1 && slot.references.some((ref) => ref.uid === uid));
      if (index < 0) continue;
      const slot = compacted[index]!;
      const focused = slot.references.find((ref) => ref.uid === uid)!;
      const remaining = slot.references.filter((ref) => ref !== focused);
      compacted.splice(index, 1,
        standalone(`key-prop-focus-${uid}`, "本镜关键道具", focused, references.indexOf(focused)),
        board(slot.key, slot.label, slot.role, remaining, references, slot.boardKind));
    }
  }

  // 数量受限时先牺牲辅助人物参考；主要角色和剧情配角参考不得被静默丢弃。
  if (!keyframePackingPolicy && compacted.length > maxReferences) {
    const optionalSlots = compacted.filter((slot) => slot.optional);
    if (optionalSlots.length > 0) {
      const omitted = optionalSlots.flatMap((slot) => slot.members.map((item) => item.uid || item.title));
      compacted = compacted.filter((slot) => !slot.optional);
      warnings.push(`供应商最多接收 ${maxReferences} 张，已优先省略 ${omitted.length} 项辅助人物参考；主要角色和剧情配角参考继续保留。`);
    }
  }
  // 关键帧策略：主角身份板独立，配角/固定群像允许进入分区拼板；
  // 场景、道具和风格在需要时继续机械合并，任何逻辑资产都不能被省略。
  if (keyframePackingPolicy && compacted.length > maxReferences) {
    const characterSlots = compacted.filter((slot) => slot.role === "character-board");
    const keyframeSlots = compacted.filter((slot) => slot.key.startsWith("keyframe-"));
    const protectedSlots = [...keyframeSlots, ...characterSlots];
    const otherSlots = compacted.filter((slot) => !protectedSlots.includes(slot));
    const availableOtherSlots = maxReferences - protectedSlots.length;
    if (availableOtherSlots > 0 && otherSlots.length > availableOtherSlots) {
      const primaryLocationSlot = availableOtherSlots >= 2
        ? otherSlots.find((slot) => slot.key === "primary-location")
        : undefined;
      const remainingRefs = otherSlots.filter((slot) => slot !== primaryLocationSlot).flatMap((slot) => slot.references);
      const requestedPriority = Array.isArray(request.options?.keyframePriorityUids)
        ? request.options.keyframePriorityUids.filter((uid): uid is string => typeof uid === "string") : [];
      // 为剩余资产至少留一个拼版位；关键道具在空余物理位中以原图独占，避免关键关系被缩成小格。
      const prioritySlots = Math.max(0, availableOtherSlots - (primaryLocationSlot ? 1 : 0) - 1);
      const prioritized = requestedPriority.map((uid) => remainingRefs.find((ref) => ref.uid === uid))
        .filter((ref): ref is ReferenceImage => Boolean(ref))
        .filter((ref, index, list) => list.indexOf(ref) === index)
        .slice(0, prioritySlots);
      const mergedRefs = remainingRefs.filter((ref) => !prioritized.includes(ref));
      const next = [...protectedSlots];
      if (primaryLocationSlot) next.push(primaryLocationSlot);
      prioritized.forEach((ref, index) => next.push(standalone(`key-prop-focus-${index + 1}`, "本镜关键道具", ref, references.indexOf(ref))));
      if (mergedRefs.length > 0) {
        next.push(board(
          "keyframe-supplement",
          "道具、场景与风格补充板",
          "supplement-board",
          mergedRefs,
          references,
          "supplement",
        ));
      }
      compacted = expandUncomposable(next);
      warnings.push(
        `关键帧已保留 ${characterSlots.filter((slot) => slot.key.startsWith("character-c")).length} 张主角独立身份板，` +
        `本镜重点道具独立占 ${prioritized.length} 位，其余场景、道具及风格压缩到可用参考位；没有丢失逻辑资产。`,
      );
    }
  }

  // 视频等其他通路仍沿用通用多人身份总板回退；关键帧使用上面的主角独立策略。
  if (!keyframePackingPolicy && compacted.length > maxReferences) {
    const characterSlots = compacted.filter((slot) => slot.key.startsWith("character-c"));
    if (characterSlots.length > 1) {
      const characterRefs = characterSlots.flatMap((slot) => slot.references);
      const combinedCharacter = board(
        "character",
        "人物身份板",
        "character-board",
        characterRefs,
        references,
        "character",
      );
      const next: PlannedSlot[] = [];
      let inserted = false;
      for (const slot of compacted) {
        if (slot.key.startsWith("character-c")) {
          if (!inserted) {
            next.push(combinedCharacter);
            inserted = true;
          }
          continue;
        }
        next.push(slot);
      }
      compacted = expandUncomposable(next);
      warnings.push(`供应商最多接收 ${maxReferences} 张，已回退为合并人物身份板。`);
    }
  }

  if (!keyframePackingPolicy && compacted.length > maxReferences) {
    const keyframeSlots = compacted.filter((slot) => slot.key.startsWith("keyframe-"));
    const characterSlots = compacted.filter((slot) => slot.key === "character");
    const locationSlots = compacted.filter((slot) => slot.key === "primary-location");
    const hard = [...keyframeSlots, ...characterSlots, ...locationSlots];
    const props = compacted.filter((slot) => slot.role === "prop" || slot.role === "prop-board");
    const remainder = compacted.filter((slot) => !hard.includes(slot) && !props.includes(slot));
    const collapsed: PlannedSlot[] = [...hard];
    const propRefs = props.flatMap((slot) => slot.references);
    if (propRefs.length > 0) collapsed.push(board("props", "道具板", "prop-board", propRefs, references, "prop"));
    const supplementRefs = remainder.flatMap((slot) => slot.references);
    if (supplementRefs.length > 0) collapsed.push(board("supplement", "补充资产板", "supplement-board", supplementRefs, references, "supplement"));
    compacted = expandUncomposable(collapsed);
  }

  // 极低上限通道的兜底：关键帧必须独占一席，
  // 其余场景/道具/人物补充全部压成一张参考板，保证物理附件严格不超过上限。
  if (!keyframePackingPolicy && compacted.length > maxReferences && maxReferences === 2) {
    const keyframeSlots = compacted.filter((slot) => slot.key.startsWith("keyframe-"));
    const remainderSlots = compacted.filter((slot) => !slot.key.startsWith("keyframe-"));
    if (keyframeSlots.length === 1 && remainderSlots.length > 0) {
      const remainderRefs = remainderSlots.flatMap((slot) => slot.references);
      const combined = board(
        "supplement-all",
        remainderRefs.some(isCharacter) ? "关键角色与场景补充板" : "场景与道具补充板",
        "supplement-board",
        remainderRefs,
        references,
        "supplement",
      );
      compacted = expandUncomposable([keyframeSlots[0], combined]);
      warnings.push("当前通道最多接收 2 张参考图，已保留关键帧并将其余资产合并为一张补充参考板。");
    }
  }

  if (compacted.length > maxReferences) {
    warnings.push(`供应商最多接收 ${maxReferences} 张，但关键参考至少需要 ${compacted.length} 张；提交时将阻止任务，不会静默丢弃资产。`);
  }

  const preview = {
    version: 1 as const,
    profileId: profile.id,
    profileLabel: profile.label,
    maxReferences,
    logicalCount: references.length,
    physicalCount: compacted.length,
    strategy: "merged" as const,
    manifest: "",
    slots: compacted.map(({ references: _references, boardKind: _boardKind, ...slot }) => slot),
    warnings,
  };
  return {
    ...preview,
    manifest: buildReferencePackingManifest(preview, isJimengVideoAdapter(profile.adapter) ? "图片" : "附件", profile.capability === "video"),
    plannedSlots: compacted,
  };
}

function characterCells(slot: PlannedSlot) {
  const labels = new Map(slot.members.map((item) => [item.logicalId, item.label]));
  const byEntity = new Map<string, ReferenceImage[]>();
  for (const ref of slot.references) {
    const key = characterEntityKey(ref);
    const list = byEntity.get(key) ?? [];
    list.push(ref);
    byEntity.set(key, list);
  }
  const entitySpan = Math.min(3, Math.max(1, ...[...byEntity.values()].map((refs) => refs.length)));
  // A face/outfit pair per row works well for up to four characters. Five or
  // more pairs made the board extremely tall (for example 1328x3896), which
  // Ark rejects. Pack two complete pairs per row while keeping each pair
  // adjacent and identifiable by its Cxx labels.
  const columns = entitySpan === 2 && byEntity.size > 4 ? 4 : entitySpan;
  const cells: { path?: string; label: string; reference?: ReferenceImage }[] = [];
  let entityIndex = 0;
  for (const refs of byEntity.values()) {
    entityIndex += 1;
    const entityStart = cells.length;
    const ordered = [...refs].sort((a, b) => {
      const rank = (ref: ReferenceImage) => ref.itemType === "identity-face" ? 0 : ref.itemType === "stage-outfit" ? 1 : 2;
      return rank(a) - rank(b);
    });
    ordered.forEach((ref) => {
      const id = refId(ref, slot.references.indexOf(ref));
      cells.push({ path: ref.path, label: labels.get(id) ?? `C${String(entityIndex).padStart(2, "0")}-LOOK`, reference: ref });
    });
    while (cells.length - entityStart < entitySpan) {
      cells.push({ label: `C${String(entityIndex).padStart(2, "0")}-RESERVED` });
    }
  }
  return { columns, cells };
}

function regularCells(slot: PlannedSlot) {
  const columns = slot.references.length <= 4 ? 2 : 3;
  return {
    columns,
    cells: slot.references.map((reference, index) => ({
      path: reference.path,
      label: slot.members[index]?.label ?? `${slot.key === "props" ? "P" : "S"}${String(index + 1).padStart(2, "0")}`,
      reference,
    })),
  };
}

async function composeBoard(slot: PlannedSlot, assetDir = ASSET_DIR): Promise<{ path: string; members: ReferencePackingMember[] }> {
  const layout = slot.boardKind === "character" ? characterCells(slot) : regularCells(slot);
  const digestParts = [BOARD_VERSION, slot.key, String(layout.columns)];
  for (const cell of layout.cells) {
    digestParts.push(cell.label);
    if (cell.path) digestParts.push(sha256Hex(await readFile(cell.path)));
  }
  const hash = sha256Hex(digestParts.join("\n"));
  const directory = join(assetDir, "reference-packs");
  await mkdir(directory, { recursive: true });
  const outputPath = join(directory, `${slot.key}-${hash}.jpg`);
  const manifestPath = join(directory, `${slot.key}-${hash}.json`);
  const manifest = {
    version: 1,
    kind: slot.boardKind,
    key: slot.key,
    label: slot.label,
    outputPath,
    columns: layout.columns,
    cells: layout.cells.map((cell) => ({
      path: cell.path,
      label: cell.label,
      logicalId: cell.reference?.logicalId,
      uid: cell.reference?.uid,
      title: cell.reference ? refTitle(cell.reference) : "",
    })),
  };
  await withMediaWork("reference-board", outputPath, hash, async (progress) => {
  progress(`生成${slot.label}`, 0.1);
  if (!existsSync(outputPath) || statSync(outputPath).size === 0) {
    const partialPath = `${outputPath}.${randomUUID()}.jpg`;
    try {
    await writeFile(manifestPath, JSON.stringify({ ...manifest, outputPath: partialPath }, null, 2), "utf8");
    await captureObservedProcess(
      PYTHON_EXECUTABLE,
      [join(ROOT, "scripts", "compose-semantic-reference-board.py"), manifestPath],
      {
        cwd: ROOT,
        env: { ...process.env, PYTHONIOENCODING: "utf-8" },
        timeoutMs: 180_000,
      },
    );
    if (!existsSync(partialPath) || statSync(partialPath).size === 0) throw new Error(`${slot.label}生成后未找到有效文件`);
    assertMediaWorkCurrent();
    await rename(partialPath, outputPath);
    } finally { await rm(partialPath, { force: true }).catch(() => undefined); }
  }
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  });
  const members = layout.cells.flatMap((cell) => cell.reference
    ? [member(cell.reference, slot.references.indexOf(cell.reference), cell.label)]
    : []);
  return { path: outputPath, members };
}

export function buildReferencePackingManifest(
  preview: Pick<ReferencePackingPreview, "slots" | "logicalCount" | "maxReferences" | "strategy">,
  referenceTerm: "附件" | "图片" = "附件",
  compactVideo = false,
): string {
  const { slots, logicalCount, maxReferences } = preview;
  if (slots.length === 0) return "";
  if (compactVideo) {
    return [
      `\n【实际参考${referenceTerm}映射（${slots.length}/${maxReferences}张）】`,
      ...slots.map((slot, index) => `${referenceTerm}${index + 1}：${slot.members.map((item) =>
        `${item.label}=${item.title}(${item.role})`).join("；") || slot.label}`),
      "关键帧图锁定先后状态；FACE只锁脸、LOOK/OUTFIT锁衣装体型，同角色成对读取，不跨分区串用。场景锁空间，道具锁形制尺寸，各格不融合；成片不出现拼版边框或标签。",
    ].join("\n");
  }
  const lines = [
    "",
    `【实际参考${referenceTerm}映射（${preview.strategy === "individual" ? "逐张直传，无机械拼版" : "已按人物与资产语义机械拼版"}：${logicalCount} 项逻辑资产 → ${slots.length}/${maxReferences} 张物理参考图）】`,
  ];
  slots.forEach((slot, index) => {
    lines.push(`- ${referenceTerm}${index + 1}：${slot.label}${slot.kind === "board" ? "（机械拼版）" : ""}`);
    for (const item of slot.members) {
      lines.push(`  - ${item.label} = ${item.uid ? `${item.uid} ` : ""}${item.title}；用途：${item.role}`);
    }
  });
  const hasCharacterReferences = slots.some((slot) =>
    slot.role === "character" || slot.role === "character-board"
    || slot.members.some((item) => item.role === "character"),
  );
  if (hasCharacterReferences) {
    lines.push(`- 人物身份板按${referenceTerm}和人物分区：每张身份板只服务映射中列出的角色；FACE 单元只锁定脸型、五官、发型和发色，OUTFIT/LOOK 单元锁定体型、服装与材质，二者是补充关系，不能互相替代或跨人物套用。`);
    const leadCharacterSlots = slots.filter((slot) => slot.key.startsWith("character-c"));
    const supportingBoard = slots.find((slot) => slot.key === "character-supporting");
    if (supportingBoard) {
      lines.push(`- 主角参考位锁定：${leadCharacterSlots.map((slot) => slot.label).join("、") || "主角身份板"}独占参考图；主角面部与全身造型只能使用该板，不得混入其他人物。`);
      lines.push(`- 配角与固定群像板按 Cxx 分区：不同 Cxx 是不同人物/组合，各自的 FACE 与 OUTFIT/LOOK 必须成对读取，禁止跨分区串脸、换装或融合。`);
    } else if (leadCharacterSlots.length > 0) {
      lines.push(`- 人物参考位锁定：同一人物的全部身份资产只能出现在其唯一一张身份板中，不得再额外上传该人物的单独面部、全身或服饰参考图。`);
    }
  }
  const hasEnvironmentReferences = slots.some((slot) =>
    ["location", "prop", "prop-board", "supplement-board", "style"].includes(slot.role),
  );
  if (hasEnvironmentReferences) {
    lines.push(`- 主要场景${referenceTerm}独立控制空间结构；道具板与补充资产板中的每个编号格子都是独立资产，禁止把不同格子的外形融合成一个物体或空间。`);
  }
  lines.push("- 所有拼版只用于一致性参考；最终画面禁止出现拼版布局、格子边框、编号、标签或留白。");
  return lines.join("\n");
}

export type PackReferenceResult =
  | { ok: true; request: WorkerRequest; preview: ReferencePackingPreview }
  | { ok: false; error: { code: string; message: string }; preview: ReferencePackingPreview };

function validateKeyframeCharacterPacking(plan: PackingPlan, request: WorkerRequest): string | undefined {
  if (!requiresKeyframePackingPolicy(request)) return undefined;
  const slotsByCharacter = new Map<string, Set<string>>();
  const leadCharacters = new Set(
    (request.referenceImages ?? []).filter((ref) => isCharacter(ref) && ref.leadCharacter === true).map(characterEntityKey),
  );
  for (const slot of plan.plannedSlots) {
    const characters = new Set(slot.references.filter(isCharacter).map(characterEntityKey));
    if (characters.size > 1 && slot.key !== "character-supporting") {
      return `${slot.label}混入了 ${characters.size} 个不同人物；只有配角与固定群像板允许多人分区拼版`;
    }
    if (slot.key === "character-supporting" && [...characters].some((character) => leadCharacters.has(character))) {
      return "配角与固定群像板混入主角；主角的面部与全身造型必须独占一张身份板";
    }
    for (const character of characters) {
      const slots = slotsByCharacter.get(character) ?? new Set<string>();
      slots.add(slot.key);
      slotsByCharacter.set(character, slots);
    }
  }
  const duplicated = [...slotsByCharacter.entries()].filter(([, slots]) => slots.size > 1);
  if (duplicated.length > 0) {
    return `仍有 ${duplicated.length} 个人物占用了多张物理参考图；同一人物的面部、全身和服饰必须先合成唯一身份板`;
  }
  const requiredCharacters = new Set((request.referenceImages ?? []).filter(isCharacter).map(characterEntityKey));
  const missing = [...requiredCharacters].filter((character) => !slotsByCharacter.has(character));
  if (missing.length > 0) {
    return `打包后缺失 ${missing.length} 个正式人物/固定群像参考：${missing.join("、")}；系统已阻止提交，禁止让模型自行生成替代形象`;
  }
  for (const lead of leadCharacters) {
    const leadSlots = plan.plannedSlots.filter((slot) => slot.references.some((ref) => isCharacter(ref) && characterEntityKey(ref) === lead));
    if (leadSlots.length !== 1 || new Set(leadSlots[0].references.filter(isCharacter).map(characterEntityKey)).size !== 1) {
      return `主角 ${lead} 没有独占唯一身份板；主角面部与全身造型必须合并后单独提交`;
    }
  }
  const includedReferences = new Set(plan.plannedSlots.flatMap((slot) => slot.references));
  const missingAssets = (request.referenceImages ?? []).filter((ref) => !includedReferences.has(ref));
  if (missingAssets.length > 0) {
    return `关键帧拼版遗漏 ${missingAssets.length} 项资产：${missingAssets.map((ref) => ref.uid || ref.title || ref.logicalId || "未命名资产").join("、")}；系统已阻止提交`;
  }
  return undefined;
}

export function validateReferencePackingPlan(request: WorkerRequest, profile: ProviderProfile) {
  const plan = planReferencePacking(request, profile);
  const characterPackingError = validateKeyframeCharacterPacking(plan, request);
  if (characterPackingError) {
    return {
      ok: false as const,
      error: { code: "KEYFRAME_CHARACTER_PACKING_INVALID", message: characterPackingError },
      preview: plan,
    };
  }
  if (plan.physicalCount > plan.maxReferences) {
    const keyframeLocked = requiresKeyframePackingPolicy(request);
    return {
      ok: false as const,
      error: {
        code: "REFERENCE_BUDGET_EXCEEDED",
        message: keyframeLocked
          ? `关键帧已按“主角独占、其余资产拼版、零丢失”压缩，但 ${plan.logicalCount} 项资产仍需 ${plan.physicalCount} 张物理参考图；${profile.label} 最多接收 ${plan.maxReferences} 张。系统已阻止提交，请改用高上限生图通路。`
          : `已尝试按人物、场景和道具进行机械拼版，但 ${plan.logicalCount} 项资产仍需要 ${plan.physicalCount} 张参考图；${profile.label} 最多接收 ${plan.maxReferences} 张。请解除非必要引用或切换高上限通路。`,
      },
      preview: plan,
    };
  }
  return { ok: true as const, plan };
}

export async function packReferenceBundle(request: WorkerRequest, profile: ProviderProfile, assetDir = ASSET_DIR): Promise<PackReferenceResult> {
  const validated = validateReferencePackingPlan(request, profile);
  if (!validated.ok) return validated;
  const plan = validated.plan;

  try {
    const packedReferences: NonNullable<WorkerRequest["referenceImages"]> = [];
    const packedSlots: ReferencePackingSlot[] = [];
    for (const slot of plan.plannedSlots) {
      if (slot.kind === "board") {
        const composed = await composeBoard(slot, assetDir);
        packedReferences.push({
          role: slot.role,
          path: composed.path,
          title: slot.label,
          itemType: `${slot.boardKind}-reference-board`,
          logicalId: slot.key,
        });
        packedSlots.push({
          key: slot.key,
          label: slot.label,
          kind: slot.kind,
          role: slot.role,
          members: composed.members,
        });
      } else {
        packedReferences.push(slot.references[0]);
        packedSlots.push({
          key: slot.key,
          label: slot.label,
          kind: slot.kind,
          role: slot.role,
          members: slot.members,
        });
      }
    }
    const preview: ReferencePackingPreview = {
      version: 1,
      profileId: plan.profileId,
      profileLabel: plan.profileLabel,
      maxReferences: plan.maxReferences,
      logicalCount: plan.logicalCount,
      physicalCount: plan.physicalCount,
      strategy: plan.strategy,
      manifest: "",
      slots: packedSlots,
      warnings: plan.warnings,
    };
    const referenceTerm = isJimengVideoAdapter(profile.adapter) ? "图片" : "附件";
    preview.manifest = buildReferencePackingManifest(preview, referenceTerm, profile.capability === "video");
    const prompt = request.prompt.replace(/\n?【实际参考(?:附件|图片)映射（系统自动编排：[\s\S]*$/u, "")
      + preview.manifest;
    return {
      ok: true,
      request: {
        ...request,
        prompt,
        referenceImages: packedReferences,
        options: { ...(request.options ?? {}), referencePacking: preview },
      },
      preview,
    };
  } catch (error) {
    return {
      ok: false,
      error: { code: "REFERENCE_PACK_FAILED", message: error instanceof Error ? error.message : String(error) },
      preview: plan,
    };
  }
}
