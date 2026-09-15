import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { ASSET_DIR, ROOT } from "../db.ts";
import { sha256Hex } from "../providers/adapters/shared.ts";
import type { ProviderProfile, WorkerRequest } from "../providers/types.ts";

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
};

type PackingPlan = ReferencePackingPreview & {
  plannedSlots: PlannedSlot[];
};

// v2 changes the physical layout and guarantees that generated boards stay
// inside common provider image-ratio limits. Bumping the version invalidates
// previously cached, overly tall character boards.
const BOARD_VERSION = "semantic-reference-board-v3-per-character-identity";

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
  if (/seedance[\s._-]*2[\s._-]*5/.test(model)) return 30;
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
  };
}

function canCompose(references: ReferenceImage[]): boolean {
  return references.length > 1 && references.every((ref) => Boolean(ref.path && existsSync(ref.path)));
}

/**
 * 将逻辑资产转为供应商可接收的物理附件规划。
 * 总参考图不超模型上限时保持原顺序逐张直传；只有超限时才进行人物/道具/场景拼版，
 * 避免为了拼版而降低单张参考图的清晰度和身份约束。
 */
export function planReferencePacking(request: WorkerRequest, profile: ProviderProfile): PackingPlan {
  const references = request.referenceImages ?? [];
  const maxReferences = profileReferenceLimit(profile, request);
  const indexed = references.map((ref, index) => ({ ref, index }));
  if (references.length <= maxReferences) {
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
      manifest: buildReferencePackingManifest(preview),
      plannedSlots: individual,
    };
  }
  const used = new Set<ReferenceImage>();
  const plannedSlots: PlannedSlot[] = [];
  const warnings: string[] = [];

  const keyframes = indexed.filter(({ ref }) => ref.role === "keyframe" || ref.itemType === "keyframe-board");
  for (const { ref, index } of keyframes) {
    used.add(ref);
    plannedSlots.push(standalone(`keyframe-${index + 1}`, "本镜关键帧总图", ref, index));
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

  // 每个角色独占一张身份板时可能超过供应商上限；先合并人物，再压缩其他语义板。
  if (compacted.length > maxReferences) {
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

  if (compacted.length > maxReferences) {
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
    manifest: buildReferencePackingManifest(preview),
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

function composeBoard(slot: PlannedSlot): { path: string; members: ReferencePackingMember[] } {
  const layout = slot.boardKind === "character" ? characterCells(slot) : regularCells(slot);
  const digestParts = [BOARD_VERSION, slot.key, String(layout.columns)];
  for (const cell of layout.cells) {
    digestParts.push(cell.label);
    if (cell.path) digestParts.push(sha256Hex(readFileSync(cell.path)));
  }
  const hash = sha256Hex(digestParts.join("\n"));
  const directory = join(ASSET_DIR, "reference-packs");
  mkdirSync(directory, { recursive: true });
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
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  if (!existsSync(outputPath) || statSync(outputPath).size === 0) {
    const result = spawnSync(
      process.env.PYTHON ?? "python",
      [join(ROOT, "scripts", "compose-semantic-reference-board.py"), manifestPath],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, PYTHONIOENCODING: "utf-8" },
        timeout: 180_000,
        windowsHide: true,
      },
    );
    if (result.error || result.status !== 0) {
      const detail = result.error ? String(result.error) : (result.stderr || result.stdout || "机械拼版失败").trim();
      throw new Error(`${slot.label}生成失败：${detail.slice(0, 800)}`);
    }
  }
  const members = layout.cells.flatMap((cell) => cell.reference
    ? [member(cell.reference, slot.references.indexOf(cell.reference), cell.label)]
    : []);
  return { path: outputPath, members };
}

export function buildReferencePackingManifest(preview: Pick<ReferencePackingPreview, "slots" | "logicalCount" | "maxReferences" | "strategy">): string {
  const { slots, logicalCount, maxReferences } = preview;
  if (slots.length === 0) return "";
  const lines = [
    "",
    `【实际参考附件映射（${preview.strategy === "individual" ? "逐张直传，无机械拼版" : "超出模型上限，已机械拼版"}：${logicalCount} 项逻辑资产 → ${slots.length}/${maxReferences} 张物理参考图）】`,
  ];
  slots.forEach((slot, index) => {
    lines.push(`- 附件${index + 1}：${slot.label}${slot.kind === "board" ? "（机械拼版）" : ""}`);
    for (const item of slot.members) {
      lines.push(`  - ${item.label} = ${item.uid ? `${item.uid} ` : ""}${item.title}；用途：${item.role}`);
    }
  });
  lines.push("- 人物身份板按附件和人物分区：每张身份板只服务映射中列出的角色；FACE 单元只锁定脸型、五官、发型和发色，OUTFIT/LOOK 单元锁定体型、服装与材质，二者是补充关系，不能互相替代或跨人物套用。");
  lines.push("- 主要场景附件独立控制空间结构；道具板与补充资产板中的每个编号格子都是独立资产，禁止把不同格子的外形融合成一个物体或空间。");
  lines.push("- 所有拼版只用于一致性参考；最终画面禁止出现拼版布局、格子边框、编号、标签或留白。");
  return lines.join("\n");
}

export type PackReferenceResult =
  | { ok: true; request: WorkerRequest; preview: ReferencePackingPreview }
  | { ok: false; error: { code: string; message: string }; preview: ReferencePackingPreview };

export function packReferenceBundle(request: WorkerRequest, profile: ProviderProfile): PackReferenceResult {
  const plan = planReferencePacking(request, profile);
  if (plan.physicalCount > plan.maxReferences) {
    return {
      ok: false,
      error: {
        code: "REFERENCE_BUDGET_EXCEEDED",
        message: `已尝试按人物、场景和道具进行机械拼版，但 ${plan.logicalCount} 项资产仍需要 ${plan.physicalCount} 张参考图；${profile.label} 最多接收 ${plan.maxReferences} 张。请解除非必要引用或切换高上限通路。`,
      },
      preview: plan,
    };
  }

  try {
    const packedReferences: NonNullable<WorkerRequest["referenceImages"]> = [];
    const packedSlots: ReferencePackingSlot[] = [];
    for (const slot of plan.plannedSlots) {
      if (slot.kind === "board") {
        const composed = composeBoard(slot);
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
    preview.manifest = buildReferencePackingManifest(preview);
    const prompt = request.prompt.replace(/\n?【实际参考附件映射（系统自动编排：[\s\S]*$/u, "")
      + buildReferencePackingManifest(preview);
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
