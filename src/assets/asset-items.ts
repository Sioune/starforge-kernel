import { createHash } from "node:crypto";
import { all, get, newId, nowIso, run } from "../db.ts";

/** 资产种类 */
export type AssetKind = "visual-system" | "character" | "location" | "prop";
/** 资产库三级分类：资产库 → kind（二级）→ category（三级）→ 实体/条目。 */
export type AssetCategory =
  | "visual-system"
  | "character-main"
  | "character-supporting"
  | "character-one-off"
  | "location-core"
  | "location-recurring"
  | "location-one-off"
  | "prop-key"
  | "prop-recurring"
  | "prop-one-off";

export const ASSET_CATEGORIES: Record<AssetKind, { value: AssetCategory; label: string; description: string }[]> = {
  "visual-system": [
    { value: "visual-system", label: "视觉母系统", description: "全剧共享的色彩、材质与风格基准" },
  ],
  character: [
    { value: "character-main", label: "主要角色", description: "贯穿主线、需要长期保持身份一致的角色" },
    { value: "character-supporting", label: "剧情配角", description: "承担明确剧情功能、可能跨集复用的角色" },
    { value: "character-one-off", label: "一次性角色", description: "只在少量镜头或单集短暂出现的角色" },
  ],
  location: [
    { value: "location-core", label: "核心场景", description: "故事主舞台，需要建立稳定空间规则" },
    { value: "location-recurring", label: "常驻场景", description: "多集或多个段落反复出现的场景" },
    { value: "location-one-off", label: "临时场景", description: "只服务单集或单段剧情的场景" },
  ],
  prop: [
    { value: "prop-key", label: "关键道具", description: "推动剧情或承载关键信息的核心物件" },
    { value: "prop-recurring", label: "常用道具", description: "跨镜头复用、需要统一形制的物件" },
    { value: "prop-one-off", label: "一次性道具", description: "仅在单个场景短暂出现的物件" },
  ],
};

export function defaultAssetCategory(kind: AssetKind): AssetCategory {
  if (kind === "character") return "character-supporting";
  if (kind === "location") return "location-recurring";
  if (kind === "prop") return "prop-recurring";
  return "visual-system";
}

export function normalizeAssetCategory(kind: AssetKind, category?: string | null): AssetCategory {
  const hit = ASSET_CATEGORIES[kind].find((option) => option.value === category);
  return hit?.value ?? defaultAssetCategory(kind);
}
/** 条目类型（P1 支持五种） */
export type AssetItemType =
  | "style-master"
  | "identity-face"
  | "stage-outfit"
  | "location-master"
  | "prop-master";
export type AssetStatus = "draft" | "generating" | "generated" | "approved" | "archived";

export type AssetItem = {
  id: string;
  dramaId: string | null;
  kind: AssetKind;
  category: AssetCategory;
  entityCode: string;
  entityName: string;
  itemType: AssetItemType;
  variant: string;
  seq: number;
  uid: string;
  title: string;
  prompt: string;
  negativePrompt: string;
  aspectRatio: string;
  specJson: string;
  status: AssetStatus;
  approvedAssetId: string | null;
  createdAt: string;
  updatedAt: string;
};

/**
 * 新资产的统一生产门禁。这个状态写在 specJson 中，避免为柔性资产设定再增加一组
 * 数据库列；老资产没有该字段时按兼容模式处理，不会中断正在进行的生产。
 */
export type AssetPreparationWorkflow = {
  required: true;
  status: "brief-required" | "brief-approved";
  createdAt: string;
  approvedAt?: string;
  approvedBy?: string;
  profileLabel?: string;
  approvalJobId?: string;
};

function parseSpecRecord(specJson?: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(specJson || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

export function assetPreparationWorkflow(item: Pick<AssetItem, "specJson">): AssetPreparationWorkflow | null {
  const value = parseSpecRecord(item.specJson).assetPreparationWorkflow;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const workflow = value as Partial<AssetPreparationWorkflow>;
  if (workflow.required !== true) return null;
  return {
    required: true,
    status: workflow.status === "brief-approved" ? "brief-approved" : "brief-required",
    createdAt: typeof workflow.createdAt === "string" ? workflow.createdAt : "",
    approvedAt: typeof workflow.approvedAt === "string" ? workflow.approvedAt : undefined,
    approvedBy: typeof workflow.approvedBy === "string" ? workflow.approvedBy : undefined,
    profileLabel: typeof workflow.profileLabel === "string" ? workflow.profileLabel : undefined,
    approvalJobId: typeof workflow.approvalJobId === "string" ? workflow.approvalJobId : undefined,
  };
}

export function checkAssetBriefForGeneration(item: AssetItem):
  | { ok: true; workflow: AssetPreparationWorkflow | null }
  | { ok: false; workflow: AssetPreparationWorkflow; error: string } {
  const workflow = assetPreparationWorkflow(item);
  if (!workflow || workflow.status === "brief-approved") return { ok: true, workflow };
  return {
    ok: false,
    workflow,
    error: "这是新建资产，必须先由 AI 完善资产设定并默认审批通过，之后才能生成资产候选。",
  };
}

/** 将同一份经过 schema 校验的 AI 设定原子地落库并批准，供日常和自动化共用。 */
export function approveAssetDesignBrief(
  itemId: string,
  brief: {
    prompt: string;
    negativePrompt?: string;
    profileLabel?: string;
    [key: string]: unknown;
  },
  options: { approvedBy?: string; approvalJobId?: string; extraSpec?: Record<string, unknown>; feedbackSignature?: string } = {},
): AssetItem | undefined {
  const item = getAssetItem(itemId);
  if (!item || !brief.prompt?.trim()) return undefined;
  // 用户在后台生成期间补充反馈时，旧结果不得覆盖新的造型要求。
  if (options.feedbackSignature !== undefined && assetBriefFeedbackIssue(itemId, options.feedbackSignature)) return undefined;
  const now = nowIso();
  const currentSpec = parseSpecRecord(item.specJson);
  const existingWorkflow = assetPreparationWorkflow(item);
  // 后台任务结果接口可能被任务中心重复读取；同一个任务的批准必须幂等。
  if (options.approvalJobId && existingWorkflow?.status === "brief-approved"
      && existingWorkflow.approvalJobId === options.approvalJobId) {
    return item;
  }
  const workflow: AssetPreparationWorkflow = {
    required: true,
    status: "brief-approved",
    createdAt: existingWorkflow?.createdAt || item.createdAt || now,
    approvedAt: now,
    approvedBy: options.approvedBy ?? "system-default-approval",
    profileLabel: brief.profileLabel,
    approvalJobId: options.approvalJobId,
  };
  return updateAssetItem(itemId, {
    prompt: brief.prompt.trim(),
    negativePrompt: brief.negativePrompt?.trim() ?? "",
    specJson: JSON.stringify({
      ...currentSpec,
      ...(options.extraSpec ?? {}),
      aiDesignBrief: brief,
      aiDesignProfile: brief.profileLabel ?? "AI 资产设定引擎",
      aiDesignUpdatedAt: now,
      ...(options.feedbackSignature !== undefined ? { aiDesignFeedbackSignature: options.feedbackSignature } : {}),
      assetPreparationWorkflow: workflow,
    }),
  }, { allowPreparationWorkflowTransition: true });
}

type Row = {
  id: string; drama_id: string | null; kind: string; category: string; entity_code: string; entity_name: string;
  item_type: string; variant: string; seq: number; uid: string; title: string; prompt: string;
  negative_prompt: string; aspect_ratio: string; spec_json: string; status: string;
  approved_asset_id: string | null; created_at: string; updated_at: string;
};

const toItem = (r: Row): AssetItem => ({
  id: r.id,
  dramaId: r.drama_id,
  kind: r.kind as AssetKind,
  category: normalizeAssetCategory(r.kind as AssetKind, r.category),
  entityCode: r.entity_code,
  entityName: r.entity_name,
  itemType: r.item_type as AssetItemType,
  variant: r.variant,
  seq: r.seq,
  uid: r.uid,
  title: r.title,
  prompt: r.prompt,
  negativePrompt: r.negative_prompt,
  aspectRatio: r.aspect_ratio,
  specJson: r.spec_json,
  status: r.status as AssetStatus,
  approvedAssetId: r.approved_asset_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** 各条目类型的默认序号，沿用已有资产目录的约定（面部锚点用 06） */
const DEFAULT_SEQ: Record<AssetItemType, number> = {
  "style-master": 0,
  "identity-face": 6,
  "stage-outfit": 0,
  "location-master": 0,
  "prop-master": 0,
};

/**
 * 各条目类型的默认画幅。
 * 全身造型用 2:3 竖图是对的——站立人形本就竖向，竖幅给全身加留白更合适；
 * 真正会显窄的是 9:16。
 */
const DEFAULT_ASPECT: Record<AssetItemType, string> = {
  "style-master": "3:2",
  "identity-face": "2:3",
  "stage-outfit": "2:3",
  "location-master": "3:2",
  "prop-master": "1:1",
};

/** 生成展示用 uid：P-XX-A-06 / S-LOC-STAGE-A-00 / S-PROP-VEIL-A-00 */
export function buildUid(kind: AssetKind, entityCode: string, variant: string, seq: number): string {
  const tail = `${variant}-${String(seq).padStart(2, "0")}`;
  const code = entityCode.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "") || "X";
  if (kind === "character") return `P-${code}-${tail}`;
  if (kind === "visual-system") return `S-VIS-MASTER-${tail}`;
  if (kind === "location") return `S-LOC-${code}-${tail}`;
  if (kind === "prop") return `S-PROP-${code}-${tail}`;
  return `${code}-${tail}`;
}

export function defaultAspect(itemType: AssetItemType): string {
  return DEFAULT_ASPECT[itemType] ?? "2:3";
}
export function defaultSeq(itemType: AssetItemType): number {
  return DEFAULT_SEQ[itemType] ?? 0;
}
// ── 条目 CRUD ─────────────────────────────────────────────────────
export function listAssetItems(
  filter: { dramaId?: string; kind?: string; category?: string; itemType?: string; status?: string } = {},
): AssetItem[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.dramaId) {
    // 创作资产严格属于当前漫剧。跨剧复用必须显式复制为新条目，不能实时联动。
    clauses.push("drama_id = ?");
    params.push(filter.dramaId);
  }
  if (filter.kind) { clauses.push("kind = ?"); params.push(filter.kind); }
  if (filter.category) { clauses.push("category = ?"); params.push(filter.category); }
  if (filter.itemType) { clauses.push("item_type = ?"); params.push(filter.itemType); }
  if (filter.status) { clauses.push("status = ?"); params.push(filter.status); }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return all<Row>(
    `SELECT * FROM asset_items ${where} ORDER BY kind ASC, category ASC, entity_name ASC, variant ASC, seq ASC`,
    ...params,
  ).map(toItem);
}

export function getAssetItem(id: string): AssetItem | undefined {
  const row = get<Row>("SELECT * FROM asset_items WHERE id = ?", id);
  return row ? toItem(row) : undefined;
}

export function createAssetItem(input: {
  dramaId?: string | null;
  kind: AssetKind;
  category?: AssetCategory | string;
  entityCode: string;
  entityName: string;
  itemType: AssetItemType;
  variant?: string;
  seq?: number;
  uid?: string;
  title: string;
  prompt?: string;
  negativePrompt?: string;
  aspectRatio?: string;
  specJson?: string;
}, options: { deferFaceDependency?: boolean } = {}): AssetItem {
  const id = newId("ait");
  const variant = (input.variant ?? "A").trim().toUpperCase() || "A";
  const seq = input.seq ?? defaultSeq(input.itemType);
  const uid = input.uid?.trim() || buildUid(input.kind, input.entityCode, variant, seq);
  const category = normalizeAssetCategory(input.kind, input.category);
  const now = nowIso();
  const initialSpec = parseSpecRecord(input.specJson);
  // 所有新建入口（手工、挂载分析、驳回补齐、自动流水线）最终都经过这里，
  // 因而不会出现某个入口忘记添加“先设定、后生图”的门禁。
  const specJson = JSON.stringify({
    ...initialSpec,
    assetPreparationWorkflow: {
      required: true,
      status: "brief-required",
      createdAt: now,
    } satisfies AssetPreparationWorkflow,
  });
  run(
    `INSERT INTO asset_items
       (id, drama_id, kind, category, entity_code, entity_name, item_type, variant, seq, uid, title,
         prompt, negative_prompt, aspect_ratio, spec_json, status, approved_asset_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', NULL, ?, ?)`,
    id, input.dramaId ?? null, input.kind, category, input.entityCode, input.entityName, input.itemType,
    variant, seq, uid, input.title, input.prompt ?? "", input.negativePrompt ?? "",
    input.aspectRatio ?? defaultAspect(input.itemType), specJson, now, now,
  );
  const created = getAssetItem(id)!;
  // 角色身份链是平台规则：两个条目无论按什么顺序创建，配对项出现后
  // 都自动让全身造型依赖同角色的面部锚点。
  if (!options.deferFaceDependency && created.kind === "character" && created.itemType === "stage-outfit") {
    ensureStageOutfitFaceDependency(created.id);
  } else if (!options.deferFaceDependency && created.kind === "character" && created.itemType === "identity-face") {
    for (const outfit of listAssetItems({ kind: "character", itemType: "stage-outfit" }).filter((candidate) =>
      candidate.dramaId === created.dramaId && candidate.entityName === created.entityName
    )) {
      ensureStageOutfitFaceDependency(outfit.id);
    }
  }
  return getAssetItem(id)!;
}

export function updateAssetItem(
  id: string,
  patch: Partial<Omit<AssetItem, "id" | "createdAt" | "updatedAt">>,
  options: { allowPreparationWorkflowTransition?: boolean } = {},
): AssetItem | undefined {
  const c = getAssetItem(id);
  if (!c) return undefined;
  const nextKind = patch.kind ?? c.kind;
  const nextCategory = normalizeAssetCategory(nextKind, patch.category ?? c.category);
  let nextSpecJson = patch.specJson ?? c.specJson;
  // 新资产的工作流门禁不可被普通 PATCH 意外抹掉；只有正式的设定批准函数会推进状态。
  const currentWorkflow = assetPreparationWorkflow(c);
  if (currentWorkflow && options.allowPreparationWorkflowTransition !== true) {
    const nextSpec = parseSpecRecord(nextSpecJson);
    // 普通保存只能保留当前阶段，不能伪造“已审批”。正式推进只允许走
    // approveAssetDesignBrief，这也是候选生成门禁可信的前提。
    nextSpec.assetPreparationWorkflow = currentWorkflow;
    nextSpecJson = JSON.stringify(nextSpec);
  }
  run(
    `UPDATE asset_items SET
       drama_id = ?, kind = ?, category = ?, entity_code = ?, entity_name = ?, item_type = ?,
       variant = ?, seq = ?, uid = ?, title = ?, prompt = ?, negative_prompt = ?,
       aspect_ratio = ?, spec_json = ?, updated_at = ?
     WHERE id = ?`,
    patch.dramaId !== undefined ? patch.dramaId : c.dramaId,
    nextKind, nextCategory, patch.entityCode ?? c.entityCode, patch.entityName ?? c.entityName,
    patch.itemType ?? c.itemType, patch.variant ?? c.variant, patch.seq ?? c.seq,
    patch.uid ?? c.uid, patch.title ?? c.title, patch.prompt ?? c.prompt,
    patch.negativePrompt ?? c.negativePrompt, patch.aspectRatio ?? c.aspectRatio,
    nextSpecJson, nowIso(), id,
  );
  const updated = getAssetItem(id);
  if (updated?.kind === "character" && updated.itemType === "stage-outfit") {
    ensureStageOutfitFaceDependency(updated.id);
  } else if (updated?.kind === "character" && updated.itemType === "identity-face") {
    for (const outfit of listAssetItems({ kind: "character", itemType: "stage-outfit" }).filter((candidate) =>
      candidate.dramaId === updated.dramaId && candidate.entityName === updated.entityName
    )) {
      ensureStageOutfitFaceDependency(outfit.id);
    }
  }
  return getAssetItem(id);
}

// ── 依赖 ──────────────────────────────────────────────────────────
export type AssetDependency = {
  id: string;
  itemId: string;
  dependsOnId: string;
  role: string;
  required: boolean;
  dependsOn?: { uid: string; title: string; status: AssetStatus; approvedAssetId: string | null };
};

export function listDependencies(itemId: string): AssetDependency[] {
  return all<{
    id: string; item_id: string; depends_on_id: string; role: string; required: number;
    uid: string | null; title: string | null; status: string | null; approved_asset_id: string | null;
  }>(
    `SELECT d.id, d.item_id, d.depends_on_id, d.role, d.required,
            a.uid, a.title, a.status, a.approved_asset_id
       FROM asset_dependencies d
       LEFT JOIN asset_items a ON a.id = d.depends_on_id
      WHERE d.item_id = ?
      ORDER BY d.created_at ASC`,
    itemId,
  ).map((r) => ({
    id: r.id,
    itemId: r.item_id,
    dependsOnId: r.depends_on_id,
    role: r.role,
    required: r.required === 1,
    dependsOn: r.uid
      ? {
          uid: r.uid,
          title: r.title ?? "",
          status: r.status as AssetStatus,
          approvedAssetId: r.approved_asset_id,
        }
      : undefined,
  }));
}

/** 成环检测：把 item 指向 dependsOn 之前，确认 dependsOn 不会绕回 item */
export function wouldCreateCycle(itemId: string, dependsOnId: string): boolean {
  if (itemId === dependsOnId) return true;
  const seen = new Set<string>();
  const queue = [dependsOnId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === itemId) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const row of all<{ depends_on_id: string }>(
      "SELECT depends_on_id FROM asset_dependencies WHERE item_id = ?", current,
    )) {
      queue.push(row.depends_on_id);
    }
  }
  return false;
}

export function addDependency(input: {
  itemId: string; dependsOnId: string; role?: string; required?: boolean;
}): { ok: true; dependency: AssetDependency } | { ok: false; error: { code: string; message: string } } {
  const item = getAssetItem(input.itemId);
  if (!item) {
    return { ok: false, error: { code: "ITEM_NOT_FOUND", message: "条目不存在" } };
  }
  const upstream = getAssetItem(input.dependsOnId);
  if (!upstream) {
    return { ok: false, error: { code: "UPSTREAM_NOT_FOUND", message: "上游条目不存在" } };
  }
  if (!item.dramaId || !upstream.dramaId || item.dramaId !== upstream.dramaId) {
    return { ok: false, error: { code: "CROSS_DRAMA_ASSET_DEPENDENCY", message: "资产依赖必须属于同一部漫剧；需要复用时请先复制到当前项目" } };
  }
  const isOutfitFace = item.kind === "character" && item.itemType === "stage-outfit"
    && upstream.kind === "character" && upstream.itemType === "identity-face";
  if (isOutfitFace && (item.dramaId !== upstream.dramaId || item.entityName !== upstream.entityName)) {
    return { ok: false, error: { code: "FACE_IDENTITY_MISMATCH", message: "全身造型只能继承同一角色、同一项目的面部锚点" } };
  }
  if (wouldCreateCycle(input.itemId, input.dependsOnId)) {
    return {
      ok: false,
      error: { code: "DEPENDENCY_CYCLE", message: "这两个条目会形成循环依赖（A 依赖 B、B 又依赖 A），已拒绝" },
    };
  }
  if (get<{ id: string }>(
    "SELECT id FROM asset_dependencies WHERE item_id = ? AND depends_on_id = ?",
    input.itemId, input.dependsOnId,
  )) {
    return { ok: false, error: { code: "DEPENDENCY_EXISTS", message: "这条依赖已经存在" } };
  }
  const id = newId("adp");
  run(
    "INSERT INTO asset_dependencies (id, item_id, depends_on_id, role, required, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id, input.itemId, input.dependsOnId, isOutfitFace ? "identity-face" : input.role ?? "reference",
    isOutfitFace ? 1 : input.required === false ? 0 : 1, nowIso(),
  );
  return { ok: true, dependency: listDependencies(input.itemId).find((d) => d.id === id)! };
}

export function removeDependency(itemId: string, dependencyId: string): boolean {
  const row = get<{ id: string }>(
    "SELECT id FROM asset_dependencies WHERE id = ? AND item_id = ?", dependencyId, itemId,
  );
  if (!row) return false;
  const item = getAssetItem(itemId);
  const dependency = listDependencies(itemId).find((candidate) => candidate.id === dependencyId);
  const upstream = dependency ? getAssetItem(dependency.dependsOnId) : undefined;
  if (item?.kind === "character" && item.itemType === "stage-outfit"
      && upstream?.kind === "character" && upstream.itemType === "identity-face"
      && item.dramaId === upstream.dramaId && item.entityName === upstream.entityName) {
    return false;
  }
  run("DELETE FROM asset_dependencies WHERE id = ?", dependencyId);
  return true;
}

type FaceDependencyRepair = "added" | "corrected" | "exists" | "missing" | "not-outfit";

/** 找到同项目、同角色的面部锚点；同变体优先，其次优先已有正式版。 */
function matchingFaceAnchor(outfit: AssetItem): AssetItem | undefined {
  return listAssetItems({ kind: "character", itemType: "identity-face" })
    .filter((candidate) => candidate.dramaId === outfit.dramaId && candidate.entityName === outfit.entityName)
    .sort((a, b) => {
      const variant = Number(b.variant === outfit.variant) - Number(a.variant === outfit.variant);
      const approved = Number(Boolean(b.approvedAssetId)) - Number(Boolean(a.approvedAssetId));
      return variant || approved || a.seq - b.seq;
    })[0];
}

/**
 * 全身造型必须有且必须保留一个同角色面部锚点作为必需上游。
 * 视觉母系统等补充依赖可以并存，但不能替代这条身份依赖。
 */
export function ensureStageOutfitFaceDependency(itemId: string): FaceDependencyRepair {
  const outfit = getAssetItem(itemId);
  if (!outfit || outfit.kind !== "character" || outfit.itemType !== "stage-outfit") return "not-outfit";
  // Preserve an already chosen valid identity dependency. A newly created variant
  // must not add a second face to unrelated, already approved costumes.
  const chosen = listDependencies(outfit.id).map(dependency => getAssetItem(dependency.dependsOnId))
    .find(candidate => candidate?.kind === "character" && candidate.itemType === "identity-face"
      && candidate.dramaId === outfit.dramaId && candidate.entityName === outfit.entityName);
  const face = chosen ?? matchingFaceAnchor(outfit);
  if (!face) return "missing";
  const existing = listDependencies(outfit.id).find((dependency) => dependency.dependsOnId === face.id);
  if (existing) {
    if (existing.role !== "identity-face" || !existing.required) {
      run("UPDATE asset_dependencies SET role='identity-face', required=1 WHERE id=?", existing.id);
      return "corrected";
    }
    return "exists";
  }
  run(
    "INSERT INTO asset_dependencies (id, item_id, depends_on_id, role, required, created_at) VALUES (?, ?, ?, 'identity-face', 1, ?)",
    newId("adp"), outfit.id, face.id, nowIso(),
  );
  return "added";
}

/** 启动时修复历史全身造型；没有面部条目的资产保持阻塞，等待补建。 */
export function repairStageOutfitFaceDependencies(): { added: number; corrected: number; missing: number } {
  let added = 0;
  let corrected = 0;
  let missing = 0;
  for (const outfit of listAssetItems({ kind: "character", itemType: "stage-outfit" })) {
    const result = ensureStageOutfitFaceDependency(outfit.id);
    if (result === "added") added += 1;
    else if (result === "corrected") corrected += 1;
    else if (result === "missing") missing += 1;
  }
  return { added, corrected, missing };
}

/** 被哪些分镜引用（删除前检查、详情页展示都用它） */
export function referencingShots(itemId: string) {
  return all<{ shotId: string; code: string; title: string; role: string }>(
    `SELECT r.shot_id AS shotId, s.code, s.title, r.role
       FROM shot_asset_refs r
       JOIN shots s ON s.id = r.shot_id
      WHERE r.item_id = ?
      ORDER BY s.code ASC`,
    itemId,
  );
}

export function deleteAssetItem(id: string): { ok: true } | { ok: false; error: string } {
  const refs = referencingShots(id);
  if (refs.length > 0) {
    const list = refs.slice(0, 5).map((r) => r.code).join("、");
    return { ok: false, error: `该资产正被 ${refs.length} 个分镜引用（${list}），不能删除。请先解除引用。` };
  }
  const item = getAssetItem(id);
  if (item?.kind === "character" && item.itemType === "identity-face") {
    const dependentOutfits = all<{ uid: string; title: string }>(
      `SELECT child.uid, child.title
         FROM asset_dependencies dependency
         JOIN asset_items child ON child.id = dependency.item_id
        WHERE dependency.depends_on_id = ?
          AND dependency.role = 'identity-face'
          AND dependency.required = 1
          AND child.item_type = 'stage-outfit'`,
      id,
    );
    if (dependentOutfits.length > 0) {
      const list = dependentOutfits.slice(0, 5).map((outfit) => `${outfit.uid}《${outfit.title}》`).join("、");
      return { ok: false, error: `该面部锚点正被全身造型作为必需身份上游使用（${list}），不能删除。` };
    }
  }
  run("DELETE FROM asset_items WHERE id = ?", id);
  return { ok: true };
}
// ── 驳回理由（必填，且回流到下次生成的提示词）────────────────────
export type Rejection = {
  id: string;
  targetType: string;
  targetId: string;
  assetId: string | null;
  /** 驳回针对的产物类型（shot 任务一般是 image / video），用于隔离两类规避规则。 */
  mediaKind: string | null;
  reason: string;
  resolved: boolean;
  createdAt: string;
};

export function listRejections(targetType: string, targetId: string): Rejection[] {
  return all<{
    id: string; target_type: string; target_id: string; asset_id: string | null;
    media_kind: string | null; reason: string; resolved: number; created_at: string;
  }>(
    `SELECT r.*, a.kind AS media_kind
       FROM asset_rejections r
       LEFT JOIN assets a ON a.id = r.asset_id
      WHERE r.target_type = ? AND r.target_id = ?
      ORDER BY r.created_at DESC, r.rowid DESC`,
    targetType, targetId,
  ).map((r) => ({
    id: r.id,
    targetType: r.target_type,
    targetId: r.target_id,
    assetId: r.asset_id,
    mediaKind: r.media_kind,
    reason: r.reason,
    resolved: r.resolved === 1,
    createdAt: r.created_at,
  }));
}

export function addRejection(input: {
  targetType: string; targetId: string; assetId?: string; reason: string; actor?: string; detail?: Record<string,unknown>;
}): { ok: true; rejection: Rejection } | { ok: false; error: string } {
  const reason = input.reason.trim();
  if (!reason) {
    return {
      ok: false,
      error: "驳回必须填写理由——这条理由会作为「需避免」追加到下次生成的提示词，不填就等于下次还会犯同样的毛病。",
    };
  }
  const id = newId("rej");
  run(
    "INSERT INTO asset_rejections (id, target_type, target_id, asset_id, reason, resolved, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
    id, input.targetType, input.targetId, input.assetId ?? null, reason, nowIso(),
  );
  // 分镜候选被驳回后先取消优选，避免正式选择继续指向已知不合格图。
  if (input.targetType === "shot" && input.assetId) {
    run("UPDATE assets SET selected = 0 WHERE shot_id = ? AND id = ?", input.targetId, input.assetId);
  }

  // 驳回同时进审计流（驳回理由本来就必填，这里只是把它并入完整时间线）
  if (input.targetType === "asset-item") {
    logAssetEvent({
      itemId: input.targetId,
      action: "rejected",
      assetId: input.assetId,
      reason,
      actor:input.actor,
      detail:{...input.detail,rejectionId:id},
    });
    refreshStatusAfterRejection(input.targetId);
  }
  return { ok: true, rejection: listRejections(input.targetType, input.targetId).find((r) => r.id === id)! };
}

export function setRejectionResolved(id: string, resolved: boolean): boolean {
  const rejection = get<{ target_type: string; target_id: string; asset_id: string | null }>(
    "SELECT target_type, target_id, asset_id FROM asset_rejections WHERE id = ?",
    id,
  );
  if (!rejection) return false;
  run("UPDATE asset_rejections SET resolved = ? WHERE id = ?", resolved ? 1 : 0, id);

  if (rejection.target_type === "asset-item") {
    logAssetEvent({
      itemId: rejection.target_id,
      action: resolved ? "rejection_cancelled" : "rejection_restored",
      assetId: rejection.asset_id ?? undefined,
      reason: resolved ? "取消驳回，保留驳回记录并恢复候选可审核状态" : "恢复驳回，重新加入需避免清单",
    });

    if (!resolved) {
      refreshStatusAfterRejection(rejection.target_id);
    } else {
      const item = getAssetItem(rejection.target_id);
      const rejectedIds = new Set(
        listRejections("asset-item", rejection.target_id)
          .filter((r) => !r.resolved && r.assetId)
          .map((r) => r.assetId as string),
      );
      const usable = listAssetsByItem(rejection.target_id).filter((candidate) => !rejectedIds.has(candidate.id));
      if (item?.status === "draft" && usable.length > 0) {
        run("UPDATE asset_items SET status = 'generated', updated_at = ? WHERE id = ?", nowIso(), rejection.target_id);
      }
    }
  }
  return true;
}

export function deleteRejection(id: string): boolean {
  if (!get<{ id: string }>("SELECT id FROM asset_rejections WHERE id = ?", id)) return false;
  run("DELETE FROM asset_rejections WHERE id = ?", id);
  return true;
}

export const REJECTION_LIMIT = 20;

/**
 * 把未解决的驳回理由拼成「需避免」区块。
 * 只拼未解决的、去重、限量——否则提示词会随驳回次数无限膨胀。
 */
export function composeAvoidBlock(
  targetType: string,
  targetId: string,
  mediaKind?: "image" | "video",
  options: { since?: string } = {},
): { block: string; count: number; truncated: boolean } {
  const active = listRejections(targetType, targetId).filter((r) =>
    !r.resolved && (!mediaKind || !r.mediaKind || r.mediaKind === mediaKind)
      && (!options.since || r.createdAt >= options.since),
  );
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const r of active) {
    const key = r.reason.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(key);
  }
  const truncated = unique.length > REJECTION_LIMIT;
  const used = unique.slice(0, REJECTION_LIMIT);
  if (used.length === 0) return { block: "", count: 0, truncated: false };
  return {
    block: ["", "【必须优先规避（历史驳回，逐条检查，违反即不合格）】", ...used.map((r) => `- ${r}`)].join("\n"),
    count: used.length,
    truncated,
  };
}

/** 移除旧提示词末尾的历史驳回区块，避免多次生成后重复叠加。 */
export function stripAvoidBlock(prompt: string): string {
  const marker = "【必须优先规避（历史驳回，逐条检查，违反即不合格）】";
  const index = prompt.indexOf(marker);
  return (index >= 0 ? prompt.slice(0, index) : prompt).trimEnd();
}

// ── 候选产出与批准 ────────────────────────────────────────────────
export function listAssetsByItem(itemId: string) {
  return all<{
    id: string; kind: string; mime: string; path: string; bytes: number;
    width: number | null; height: number | null; sha256: string;
    selected: number; created_at: string; job_id: string | null; public_url: string | null; public_url_expires_at: string | null;
  }>(
    `SELECT id, kind, mime, path, bytes, width, height, sha256, selected, created_at, job_id, public_url, public_url_expires_at
       FROM assets WHERE asset_item_id = ? ORDER BY created_at DESC`,
    itemId,
  ).map((r) => ({
    id: r.id,
    kind: r.kind,
    mime: r.mime,
    path: r.path,
    bytes: r.bytes,
    width: r.width,
    height: r.height,
    sha256: r.sha256,
    selected: r.selected === 1,
    createdAt: r.created_at,
    jobId: r.job_id,
    publicUrl: r.public_url ?? "",
    publicUrlExpiresAt: r.public_url_expires_at,
  }));
}

export function approveAssetItem(
  itemId: string,
  assetId: string,
  options: { reason?: string; actor?: string } = {},
): { ok: true; item: AssetItem } | { ok: false; error: string } {
  const item = getAssetItem(itemId);
  if (!item) return { ok: false, error: "条目不存在" };
  if (!listAssetsByItem(itemId).some((a) => a.id === assetId)) {
    return { ok: false, error: "这张图不属于该条目，不能批准" };
  }
  const previous = item.approvedAssetId;
  if (previous === assetId && item.status === "approved") {
    // 修复自动化直接写 approved_asset_id 但漏写 assets.selected 的历史状态。
    run("UPDATE assets SET selected = 0 WHERE asset_item_id = ?", itemId);
    run("UPDATE assets SET selected = 1 WHERE id = ?", assetId);
    return { ok: true, item: getAssetItem(itemId)! };
  }
  // 同一时间只允许一张正式版
  run("UPDATE assets SET selected = 0 WHERE asset_item_id = ?", itemId);
  run("UPDATE assets SET selected = 1 WHERE id = ?", assetId);
  run(
    "UPDATE asset_items SET status = 'approved', approved_asset_id = ?, updated_at = ? WHERE id = ?",
    assetId, nowIso(), itemId,
  );
  // 正式版的每一次变更都必须留痕——这是"唯一真相"可追溯的前提
  logAssetEvent({
    itemId,
    action: "approved",
    assetId,
    previousAssetId: previous ?? undefined,
    reason: options.reason ?? (previous ? "替换正式版" : "首次批准"),
    actor: options.actor,
  });
  return { ok: true, item: getAssetItem(itemId)! };
}

/**
 * 撤下正式版，回到待审。
 * 用于"批错了/要重新审核"——正式版的撤销同样是必须留痕的动作。
 */
/**
 * 自动化批准曾直接写 approved_asset_id，可能漏写 assets.selected。
 * 启动时做一次对账，确保“已批准”与“正式版选中”始终一致。
 */
export function repairApprovedAssetSelections(): number {
  const rows = all<{ id: string; approved_asset_id: string }>(
    `SELECT i.id, i.approved_asset_id
       FROM asset_items i
       JOIN assets a ON a.id = i.approved_asset_id
      WHERE i.status = 'approved' AND a.selected = 0`,
  );
  const now = nowIso();
  for (const row of rows) {
    run("UPDATE assets SET selected = 0 WHERE asset_item_id = ?", row.id);
    run("UPDATE assets SET selected = 1 WHERE id = ?", row.approved_asset_id);
    run("UPDATE asset_items SET updated_at = ? WHERE id = ?", now, row.id);
  }
  return rows.length;
}

export type AssetDesignFeedback = {
  block: string;
  count: number;
  truncated: boolean;
  signature: string;
};

/** 撤下不是驳回候选：保留原图和待审语义，只把人工意见接入造型反馈。 */
export function composeAssetDesignFeedback(itemId: string): AssetDesignFeedback {
  const withdrawals = all<{ id: string; reason: string; created_at: string }>(
    `SELECT id, reason, created_at FROM asset_events
      WHERE item_id = ? AND action = 'unapproved'
      ORDER BY created_at DESC, rowid DESC`, itemId,
  ).filter((event) => event.reason.trim() && ![
    "撤下正式版",
    "正式版对应的候选被驳回，自动撤下正式版并退回待生成",
  ].includes(event.reason.trim()));
  // 不从 rejected 审计事件恢复理由，否则已取消的驳回又会生效。
  const feedback = [
    ...withdrawals.map((event) => ({ id: event.id, reason: event.reason.trim(), at: event.created_at, source: "撤下" })),
    ...listRejections("asset-item", itemId).filter((r) => !r.resolved && r.reason.trim())
      .map((r) => ({ id: r.id, reason: r.reason.trim(), at: r.createdAt, source: "驳回" })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  const seen = new Set<string>();
  const unique = feedback.filter((entry) => {
    const key = entry.reason.replace(/\s+/g, " ");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const used = unique.slice(0, REJECTION_LIMIT);
  return {
    block: used.length ? [
      "",
      "【资产造型反馈（人工撤下与未解决驳回，最新在前）】",
      "具体造型要求优先于旧稿的冲突描述；历史要求冲突时以最新反馈为准。仅操作性或不明确的理由不推断新造型。",
      ...used.map((entry) => `- [${entry.source}] ${entry.reason}`),
    ].join("\n") : "",
    count: used.length,
    truncated: unique.length > REJECTION_LIMIT,
    // 全量指纹包含事件身份；即使超出展示限额，反馈变更也不能被旧任务覆盖。
    signature: createHash("sha256").update(JSON.stringify(feedback)).digest("hex"),
  };
}

export const ASSET_BRIEF_FEEDBACK_CHANGED = {
  code: "ASSET_BRIEF_FEEDBACK_CHANGED",
  message: "资产撤下或驳回反馈已变化，旧 AI 设定未写回。请重新点击 AI 完善，按最新造型反馈生成。",
};

/** 兼容旧任务快照；没有指纹且未包含当前反馈的旧结果不能补写。 */
export function assetBriefFeedbackIssue(itemId: string, signature?: unknown, requestPrompt?: string):
  typeof ASSET_BRIEF_FEEDBACK_CHANGED | undefined {
  const current = composeAssetDesignFeedback(itemId);
  const stale = typeof signature === "string"
    ? signature !== current.signature
    : current.count > 0 && !requestPrompt?.includes(current.block);
  return stale ? ASSET_BRIEF_FEEDBACK_CHANGED : undefined;
}

export function unapproveAssetItem(
  itemId: string,
  reason: string,
  actor = "local-user",
): { ok: true; item: AssetItem } | { ok: false; error: string } {
  const item = getAssetItem(itemId);
  if (!item) return { ok: false, error: "条目不存在" };
  if (!item.approvedAssetId) return { ok: false, error: "该条目当前没有正式版，无需撤下" };
  const previous = item.approvedAssetId;
  run("UPDATE assets SET selected = 0 WHERE asset_item_id = ?", itemId);
  run(
    "UPDATE asset_items SET status = 'generated', approved_asset_id = NULL, updated_at = ? WHERE id = ?",
    nowIso(), itemId,
  );
  logAssetEvent({
    itemId,
    action: "unapproved",
    assetId: previous,
    previousAssetId: previous,
    reason: reason || "撤下正式版",
    actor,
  });
  return { ok: true, item: getAssetItem(itemId)! };
}

// ── 资产事件审计 ──────────────────────────────────────────────────
export type AssetEvent = {
  id: string;
  itemId: string;
  action: "approved" | "unapproved" | "rejected" | "candidate_deleted" | "rejection_cancelled" | "rejection_restored";
  assetId: string | null;
  previousAssetId: string | null;
  reason: string;
  actor: string;
  createdAt: string;
};

export function logAssetEvent(input: {
  itemId: string;
  action: AssetEvent["action"];
  assetId?: string;
  previousAssetId?: string;
  reason?: string;
  actor?: string;
  detail?: Record<string, unknown>;
}): AssetEvent {
  const id = newId("aev");
  run(
    `INSERT INTO asset_events
       (id, item_id, action, asset_id, previous_asset_id, reason, actor, detail_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.itemId,
    input.action,
    input.assetId ?? null,
    input.previousAssetId ?? null,
    input.reason ?? "",
    input.actor ?? "local-user",
    JSON.stringify(input.detail ?? {}),
    nowIso(),
  );
  return listAssetEvents(input.itemId)[0]!;
}

export function listAssetEvents(itemId: string, limit = 50): AssetEvent[] {
  return all<{
    id: string; item_id: string; action: string; asset_id: string | null;
    previous_asset_id: string | null; reason: string; actor: string; created_at: string;
  }>(
    "SELECT * FROM asset_events WHERE item_id = ? ORDER BY created_at DESC LIMIT ?",
    itemId, limit,
  ).map((r) => ({
    id: r.id,
    itemId: r.item_id,
    action: r.action as AssetEvent["action"],
    assetId: r.asset_id,
    previousAssetId: r.previous_asset_id,
    reason: r.reason,
    actor: r.actor,
    createdAt: r.created_at,
  }));
}

/**
 * 生成前的依赖检查：所有 required 依赖必须已批准。
 * fail-closed——缺哪条报哪条，不允许"先生成再说"。
 */
export function checkDependenciesForGeneration(itemId: string):
  | { ok: true; references: {
      role: string; path: string; title: string; uid: string; itemType: string;
      assetKind: string; category: string; entityCode: string; entityName: string; logicalId: string;
    }[] }
  | { ok: false; error: string; missing: { uid: string; title: string; status: AssetStatus }[] } {
  const item = getAssetItem(itemId);
  if (!item) return { ok: false, error: "资产条目不存在", missing: [] };
  if (item.kind === "character" && item.itemType === "stage-outfit") {
    ensureStageOutfitFaceDependency(item.id);
    const faceDependency = listDependencies(item.id).find((dependency) => {
      const upstream = getAssetItem(dependency.dependsOnId);
      return dependency.required && upstream?.kind === "character" && upstream.itemType === "identity-face"
        && upstream.dramaId === item.dramaId && upstream.entityName === item.entityName;
    });
    if (!faceDependency) {
      return {
        ok: false,
        error: `全身造型「${item.title}」缺少同角色的面部锚点上游。请先创建面部锚点，系统会自动建立必需依赖。`,
        missing: [],
      };
    }
  }
  const deps = listDependencies(itemId).filter((d) => d.required);
  const missing: { uid: string; title: string; status: AssetStatus }[] = [];
  const references: {
    role: string; path: string; title: string; uid: string; itemType: string;
    assetKind: string; category: string; entityCode: string; entityName: string; logicalId: string;
  }[] = [];

  for (const dep of deps) {
    const upstream = getAssetItem(dep.dependsOnId);
    if (!upstream) continue;
    const asset = upstream.approvedAssetId
      ? listAssetsByItem(upstream.id).find((a) => a.id === upstream.approvedAssetId)
      : undefined;
    if (upstream.status !== "approved" || !asset) {
      missing.push({ uid: upstream.uid, title: upstream.title, status: upstream.status });
      continue;
    }
    references.push({
      role: dep.role || "reference",
      path: asset.path,
      title: upstream.title,
      uid: upstream.uid,
      itemType: upstream.itemType,
      assetKind: upstream.kind,
      category: upstream.category,
      entityCode: upstream.entityCode,
      entityName: upstream.entityName,
      logicalId: upstream.id,
    });
  }

  if (missing.length > 0) {
    const list = missing.map((m) => `${m.uid}《${m.title}》（${m.status}）`).join("、");
    return {
      ok: false,
      error: `上游资产尚未批准，不能生成下游：${list}。请先完成上游的生成与批准。`,
      missing,
    };
  }
  return { ok: true, references };
}

/**
 * 资产类生图的「画面隔离约束」。
 *
 * 存在的理由：资产图会被当作参考图反复使用，一旦混入无关内容就会持续引发歧义。
 * 实际踩过的例子——道具「熵逆仓」的锚点图里出现了人物，道具本体的轮廓与材质反而看不清，
 * 以后拿它做参考时模型不知道到底该参考什么。
 *
 * 这是**平台级约束**，在生成时统一注入而不是写进条目提示词：
 * 手工新建的资产同样受约束，也不会被误改掉。
 */
export const ISOLATION_MARKER = "【画面隔离要求（违反即视为产出不合格）】";

export function composeIsolationBlock(itemType: string): string {
  const common = [
    "",
    ISOLATION_MARKER,
    "- 画面中只出现上述描述的主体，不得添加任何未描述的人物、手部、其他物件或装饰",
    "- 不使用与主体无关的道具或布景，不编造剧情",
    "- 不出现任何与资产设定或剧情无关的文字、标识、品牌或水印；设定明确要求展示的文字必须准确、完整、清晰",
  ];
  const specific: Record<string, string[]> = {
    "prop-master": [
      "- 这是道具的形制锚点图：只展示该物件本身，**绝对不得出现人物、手、持握动作或使用场景**",
      "- 使用简洁的纯色或暗色背景，让物件轮廓、结构与材质完整可辨",
    ],
    "location-master": [
      "- 这是场景的空间锚点图：只展示空间与建筑结构，不出现主要人物",
      "- 不添加设定中没有的陈设、家具或装饰",
    ],
    "identity-face": [
      "- 这是角色的面部锚点图：只出现这一个角色的头部与肩部",
      "- 不出现第二个人物、他人的手部或其他道具",
    ],
    "stage-outfit": [
      "- 这是角色的服装造型锚点图：只出现这一个角色的全身",
      "- 不出现其他人物、场景道具或环境故事元素",
    ],
    "style-master": [
      "- 这是全剧视觉母系统图：只展示材质、色彩与质感的样本",
      "- 不出现任何具体人物、可识别角色或剧情物件",
    ],
  };
  return [...common, ...(specific[itemType] ?? [])].join("\n");
}

/**
 * 生成时实际使用的完整提示词 =
 *   条目提示词 + 画面隔离约束（系统级） + 未解决的驳回理由（历史级）
 */
export function composeGenerationPrompt(item: AssetItem): {
  prompt: string;
  avoidCount: number;
  truncated: boolean;
} {
  const avoid = composeAssetDesignFeedback(item.id);
  const isolation = composeIsolationBlock(item.itemType);
  let faceInheritance = "";
  if (item.kind === "character" && item.itemType === "stage-outfit") {
    ensureStageOutfitFaceDependency(item.id);
    const faceDependency = listDependencies(item.id).find((dependency) => {
      const upstream = getAssetItem(dependency.dependsOnId);
      return upstream?.kind === "character" && upstream.itemType === "identity-face"
        && upstream.dramaId === item.dramaId && upstream.entityName === item.entityName;
    });
    const face = faceDependency ? getAssetItem(faceDependency.dependsOnId) : undefined;
    if (face?.prompt.trim()) {
      faceInheritance = [
        "",
        "【面部锚点继承（补充约束，不得替换上方全身造型设定）】",
        `以下描述只用于锁定「${item.entityName}」的脸型、五官、年龄感、发型与身份特征；服装、全身姿态和构图仍以上方全身造型提示词为准：`,
        face.prompt.trim(),
      ].join("\n");
    }
  }
  return {
    prompt: item.prompt + faceInheritance + isolation + avoid.block,
    avoidCount: avoid.count,
    truncated: avoid.truncated,
  };
}

export function setAssetStatus(id: string, status: AssetStatus): boolean {
  if (!getAssetItem(id)) return false;
  run("UPDATE asset_items SET status = ?, updated_at = ? WHERE id = ?", status, nowIso(), id);
  return true;
}


/**
 * 标记为生成中。
 * 关键：已批准的条目不降级——重新生成只是"再出一个候选"，
 * 在人工批准新候选之前，现有正式版必须继续有效，
 * 否则下游引用会因为一次生成动作而突然失效。
 */
export function markGenerating(id: string): boolean {
  if (!getAssetItem(id)) return false;
  run(
    "UPDATE asset_items SET status = 'generating', updated_at = ? WHERE id = ? AND status <> 'approved'",
    nowIso(),
    id,
  );
  return true;
}


/**
 * 驳回之后刷新条目状态。
 *
 * 问题背景：把仅有的候选驳回后，条目已没有任何可审的产出，
 * 却仍停在「generated（待审）」，看着像还有东西等着审。
 * 这里在没有可用候选时退回 draft（需要重新生成），语义才对得上。
 *
 * 判定"可用候选" = 没有被未解决驳回理由指向的候选。
 */
export function refreshStatusAfterRejection(itemId: string): AssetStatus | undefined {
  const item = getAssetItem(itemId);
  if (!item) return undefined;

  const rejectedIds = new Set(
    listRejections("asset-item", itemId)
      .filter((r) => !r.resolved && r.assetId)
      .map((r) => r.assetId as string),
  );
  const usable = listAssetsByItem(itemId).filter((c) => !rejectedIds.has(c.id));
  if (usable.length > 0) return item.status; // 还有可审的候选，状态不动

  // 没有可用候选了
  if (item.status === "approved") {
    // 连正式版都被驳回了，必须一并撤下，否则会出现"正式版指向一张已被驳回的图"
    run("UPDATE assets SET selected = 0 WHERE asset_item_id = ?", itemId);
    run(
      "UPDATE asset_items SET status = 'draft', approved_asset_id = NULL, updated_at = ? WHERE id = ?",
      nowIso(),
      itemId,
    );
    logAssetEvent({
      itemId,
      action: "unapproved",
      assetId: item.approvedAssetId ?? undefined,
      previousAssetId: item.approvedAssetId ?? undefined,
      reason: "正式版对应的候选被驳回，自动撤下正式版并退回待生成",
    });
    return "draft";
  }

  if (item.status === "generated") {
    run("UPDATE asset_items SET status = 'draft', updated_at = ? WHERE id = ?", nowIso(), itemId);
    return "draft";
  }
  return item.status;
}
