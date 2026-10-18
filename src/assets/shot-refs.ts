import { all, db, get, newId, nowIso, run } from "../db.ts";
import { getAssetItem, listAssetItems, listAssetsByItem, type AssetCategory, type AssetItem, type AssetItemType, type AssetStatus } from "./asset-items.ts";
import { getEpisode, getShot, updateShot } from "../domain.ts";
import { isPublicUrlFresh } from "../reference-host.ts";
import { isShotAssetRefExcluded, recordShotAssetRefExclusion, clearShotAssetRefExclusions } from "./asset-ref-exclusions.ts";

/**
 * 分镜引用资产。
 *
 * 关键设计：引用的是**资产条目**，不是某一张具体图片。
 * 条目内部的正式版可以更换（重新批准），所有引用它的分镜下次生成自动用新版——
 * 这是"唯一真相"在分镜侧真正生效的地方。
 */
export type ShotAssetRef = {
  id: string;
  shotId: string;
  itemId: string;
  role: string;
  createdAt: string;
  item?: {
    uid: string;
    title: string;
    kind: string;
    category: AssetCategory;
    entityName: string;
    itemType: AssetItemType;
    status: AssetStatus;
  };
  /** 该条目是否已批准、可直接用于生成 */
  ready: boolean;
  /** 解析出的正式版图片 id 与路径（未批准时为 null） */
  resolvedAssetId: string | null;
  resolvedPath: string | null;
  /** 未就绪时说明原因，界面直接显示 */
  blockedReason?: string;
};

/** 资产引用一旦改动，旧图片 QC 的系统补丁可能与新正式资产相反，生成前必须撤掉。 */
function clearStaleImageReview(shotId: string): void {
  const shot = getShot(shotId);
  if (!shot) return;
  const prompt = shot.keyframePrompt.replace(/\n?【系统自动审核修正·开始】[\s\S]*?【系统自动审核修正·结束】\n?/gu, "\n").trim();
  let spec: Record<string, unknown>;
  try {
    const parsed = JSON.parse(shot.specJson || "{}");
    spec = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { spec = {}; }
  const reviews = spec.autoReview && typeof spec.autoReview === "object" && !Array.isArray(spec.autoReview)
    ? { ...spec.autoReview as Record<string, unknown> } : {};
  const hadImageReview = Object.hasOwn(reviews, "keyframe-image");
  if (hadImageReview) {
    delete reviews["keyframe-image"];
    if (Object.keys(reviews).length) spec.autoReview = reviews;
    else delete spec.autoReview;
  }
  if (prompt !== shot.keyframePrompt || hadImageReview) updateShot(shotId, {
    keyframePrompt: prompt, specJson: JSON.stringify(spec),
  });
}

type Row = {
  id: string; shot_id: string; item_id: string; role: string; created_at: string;
};

const ROLES = ["character", "location", "prop", "first_frame", "last_frame", "style", "reference"] as const;
export type ShotAssetRole = (typeof ROLES)[number];
export function isShotAssetRole(value: string): value is ShotAssetRole {
  return (ROLES as readonly string[]).includes(value);
}

const ROLE_BY_ASSET_KIND: Record<string, ShotAssetRole> = {
  character: "character",
  location: "location",
  prop: "prop",
  "visual-system": "style",
};

export function roleForAssetKind(kind: string): ShotAssetRole {
  return ROLE_BY_ASSET_KIND[kind] ?? "reference";
}

export function sameCharacter(a: AssetItem, b: AssetItem): boolean {
  return a.kind === "character" && b.kind === "character" && a.dramaId === b.dramaId
    && Boolean((a.entityCode && b.entityCode && a.entityCode === b.entityCode) || a.entityName === b.entityName);
}

/**
 * 修复历史引用里由“默认人物角色”造成的错误分类。
 * 例如道具“熵逆仓”曾被写成 role=character，启动时按资产自身种类纠正。
 */
export function repairShotAssetRefRoles(): number {
  const rows = all<{ id: string; item_id: string; role: string }>(
    "SELECT id, item_id, role FROM shot_asset_refs",
  );
  let changed = 0;
  for (const row of rows) {
    const item = getAssetItem(row.item_id);
    if (!item) continue;
    const expected = roleForAssetKind(item.kind);
    if (row.role !== expected) {
      run("UPDATE shot_asset_refs SET role = ? WHERE id = ?", expected, row.id);
      changed += 1;
    }
  }
  return changed;
}

function resolveApproved(item: AssetItem): { id: string; path: string; publicUrl?: string } | null {
  if (item.status !== "approved" || !item.approvedAssetId) return null;
  const asset = listAssetsByItem(item.id).find((a) => a.id === item.approvedAssetId);
  const publicUrl = asset && isPublicUrlFresh(asset.publicUrl, asset.publicUrlExpiresAt) ? asset.publicUrl : undefined;
  return asset ? { id: asset.id, path: asset.path, publicUrl } : null;
}

function toRef(row: Row): ShotAssetRef {
  const item = getAssetItem(row.item_id);
  if (!item) {
    return {
      id: row.id,
      shotId: row.shot_id,
      itemId: row.item_id,
      role: row.role,
      createdAt: row.created_at,
      ready: false,
      resolvedAssetId: null,
      resolvedPath: null,
      blockedReason: "引用的资产条目已被删除",
    };
  }
  const resolved = resolveApproved(item);
  return {
    id: row.id,
    shotId: row.shot_id,
    itemId: row.item_id,
    role: row.role,
    createdAt: row.created_at,
    item: {
      uid: item.uid,
      title: item.title,
      kind: item.kind,
      category: item.category,
      entityName: item.entityName,
      itemType: item.itemType,
      status: item.status,
    },
    ready: Boolean(resolved),
    resolvedAssetId: resolved?.id ?? null,
    resolvedPath: resolved?.path ?? null,
    blockedReason: resolved
      ? undefined
      : item.status === "approved"
        ? "已批准但没有可用的正式版图片"
        : `资产尚未批准（当前 ${item.status}），不能用于生成`,
  };
}

export function listShotAssetRefs(shotId: string): ShotAssetRef[] {
  return all<Row>(
    "SELECT * FROM shot_asset_refs WHERE shot_id = ? ORDER BY created_at ASC",
    shotId,
  ).map(toRef);
}

/**
 * 修复历史挂载数据：已有角色引用的分镜，若缺少同角色的面部锚点或全身造型，
 * 自动补上已批准的对应条目。只补引用，不改角色、不改资产正式版。
 */
export function repairCharacterAssetRefPairs(): number {
  const rows = all<{ shot_id: string; item_id: string }>(
    "SELECT shot_id, item_id FROM shot_asset_refs",
  );
  const byShot = new Map<string, Set<string>>();
  for (const row of rows) {
    const set = byShot.get(row.shot_id) ?? new Set<string>();
    set.add(row.item_id);
    byShot.set(row.shot_id, set);
  }

  let added = 0;
  const requiredTypes: AssetItemType[] = ["identity-face", "stage-outfit"];
  for (const [shotId, itemIds] of byShot) {
    const shot = getShot(shotId), dramaId = shot && getEpisode(shot.episodeId)?.dramaId;
    if (!dramaId) continue;
    const items = [...itemIds].map(getAssetItem).filter((item): item is AssetItem => Boolean(item && item.dramaId === dramaId));
    if (items.length === 0) continue;
    const existingIds = new Set(items.map((item) => item.id));
    for (const item of items) {
      if (item.kind !== "character") continue;
      for (const missingType of requiredTypes) {
        // A chosen draft/variant is still an explicit identity choice. Startup must
        // not add the old approved version merely because its registered name differs.
        if (items.some(candidate => candidate.itemType === missingType && sameCharacter(candidate, item))) continue;
        const companion = listAssetItems({ dramaId, kind: "character" })
          .filter((candidate) =>
            candidate.itemType === missingType &&
            sameCharacter(candidate, item) &&
            candidate.status === "approved" &&
            Boolean(candidate.approvedAssetId),
          )
          .sort((a, b) => {
            const aSameVariant = a.variant === item.variant ? 0 : 1;
            const bSameVariant = b.variant === item.variant ? 0 : 1;
            return aSameVariant - bSameVariant || a.seq - b.seq;
          })[0];
        if (!companion || existingIds.has(companion.id) || isShotAssetRefExcluded(shotId, companion)) continue;
        const result = addShotAssetRef({ shotId, itemId: companion.id });
        if (!result.ok) continue;
        existingIds.add(companion.id);
        items.push(companion);
        added += 1;
      }
    }
  }
  return added;
}

export function addShotAssetRef(input: {
  shotId: string;
  itemId: string;
  role?: string;
  source?: "manual" | "automatic";
}): { ok: true; ref: ShotAssetRef } | { ok: false; error: { code: string; message: string } } {
  const shot = getShot(input.shotId);
  if (!shot) {
    return { ok: false, error: { code: "SHOT_NOT_FOUND", message: "分镜不存在" } };
  }
  const item = getAssetItem(input.itemId);
  if (!item) {
    return { ok: false, error: { code: "ITEM_NOT_FOUND", message: "资产条目不存在" } };
  }
  const episode = getEpisode(shot.episodeId);
  if (!episode || !item.dramaId || episode.dramaId !== item.dramaId) {
    return { ok: false, error: { code: "CROSS_DRAMA_ASSET_REFERENCE", message: "不能把其他漫剧的资产挂载到当前分镜" } };
  }
  if (input.source !== "manual" && isShotAssetRefExcluded(input.shotId, item))
    return { ok: false, error: { code: "REF_MANUALLY_REMOVED",
      message: `「${item.title}」已由你手动移除，系统不会自动补回。若仍需使用，请手动重新引用该资产。` } };
  // 引用角色由资产自身种类决定。前端不再靠一个默认“人物”下拉框猜测，
  // 防止道具/场景被写成 character。
  const role = roleForAssetKind(item.kind);
  // 允许「占位引用」：资产还没生成/批准也可以先挂上，表示"这一镜需要它"。
  // 挂载是计划，生成才是执行；计划阶段不该被资产进度挡住。
  // 未就绪的引用在生成时会被拦下（见 resolveShotReferenceImages 与生成路由）。
  const existing = get<{ id: string }>(
    "SELECT id FROM shot_asset_refs WHERE shot_id = ? AND item_id = ? AND role = ?",
    input.shotId, input.itemId, role,
  );
  if (existing) {
    return { ok: false, error: { code: "REF_EXISTS", message: "这个资产已经以相同角色引用过了" } };
  }
  const id = newId("sar");
  db.exec("SAVEPOINT add_shot_asset_reference");
  try {
    if (input.source === "manual") clearShotAssetRefExclusions(input.shotId, item);
    run("INSERT INTO shot_asset_refs (id, shot_id, item_id, role, created_at) VALUES (?, ?, ?, ?, ?)",
      id, input.shotId, input.itemId, role, nowIso());
    clearStaleImageReview(input.shotId);
    db.exec("RELEASE SAVEPOINT add_shot_asset_reference");
  } catch (error) {
    db.exec("ROLLBACK TO SAVEPOINT add_shot_asset_reference");
    db.exec("RELEASE SAVEPOINT add_shot_asset_reference");
    throw error;
  }
  return { ok: true, ref: toRef(get<Row>("SELECT * FROM shot_asset_refs WHERE id = ?", id)!) };
}

export function removeShotAssetRef(shotId: string, refId: string, options: { source?: "manual" } = {}): boolean {
  const row = get<{ id: string; item_id: string }>(
    "SELECT id,item_id FROM shot_asset_refs WHERE id = ? AND shot_id = ?", refId, shotId,
  );
  if (!row) return false;
  db.exec("SAVEPOINT remove_shot_asset_reference");
  try {
    const item = options.source === "manual" ? getAssetItem(row.item_id) : undefined;
    if (item) recordShotAssetRefExclusion(shotId, item);
    run("DELETE FROM shot_asset_refs WHERE id = ?", refId);
    clearStaleImageReview(shotId);
    db.exec("RELEASE SAVEPOINT remove_shot_asset_reference");
  } catch (error) {
    db.exec("ROLLBACK TO SAVEPOINT remove_shot_asset_reference");
    db.exec("RELEASE SAVEPOINT remove_shot_asset_reference");
    throw error;
  }
  return true;
}

/**
 * 解析分镜可用的参考图（只返回已就绪的）。
 * 生成时与手动上传的临时参考图合并使用。
 */
export function resolveShotReferenceImages(shotId: string): {
  references: {
    role: string; path: string; url?: string; title: string; uid: string; itemType: string;
    assetKind: string; category: string; entityCode: string; entityName: string; logicalId: string;
  }[];
  blocked: { uid: string; title: string; reason: string }[];
} {
  const shot = getShot(shotId);
  const episode = shot ? getEpisode(shot.episodeId) : undefined;
  const dramaId = episode?.dramaId;
  const mounted = listShotAssetRefs(shotId).map(ref => ({ ref, item: getAssetItem(ref.itemId) }));
  const references: {
    role: string; path: string; url?: string; title: string; uid: string; itemType: string;
    assetKind: string; category: string; entityCode: string; entityName: string; logicalId: string;
  }[] = [];
  const blocked: { uid: string; title: string; reason: string }[] = [];
  const seenItems = new Set<string>();
  const seenBlocked = new Set<string>();

  const addBlocked = (entry: { uid: string; title: string; reason: string }) => {
    const key = `${entry.uid}:${entry.reason}`;
    if (seenBlocked.has(key)) return;
    seenBlocked.add(key);
    blocked.push(entry);
  };

  const addItem = (item: AssetItem): boolean => {
    if (seenItems.has(item.id)) return true;
    if (isShotAssetRefExcluded(shotId, item)) {
      addBlocked({ uid: item.uid, title: item.title, reason: "此参考已由你手动移除，不会自动恢复；请核对挂载后再生成" });
      return false;
    }
    const resolved = resolveApproved(item);
    if (!resolved) {
      addBlocked({
        uid: item.uid,
        title: item.title,
        reason: item.status === "approved" ? "已批准但没有可用的正式版图片" : `资产尚未批准（当前 ${item.status}），不能用于生成`,
      });
      return false;
    }
    references.push({
      role: roleForAssetKind(item.kind),
      path: resolved.path,
      ...(resolved.publicUrl ? { url: resolved.publicUrl } : {}),
      title: item.title,
      uid: item.uid,
      itemType: item.itemType,
      assetKind: item.kind,
      category: item.category,
      entityCode: item.entityCode,
      entityName: item.entityName,
      logicalId: item.id,
    });
    seenItems.add(item.id);
    return true;
  };

  const findCompanion = (item: AssetItem, desiredType: AssetItemType): AssetItem | undefined => {
    const candidates = listAssetItems({ dramaId, kind: "character" })
      .filter((candidate) =>
        candidate.id !== item.id &&
        candidate.itemType === desiredType &&
        sameCharacter(candidate, item) &&
        !isShotAssetRefExcluded(shotId, candidate) &&
        candidate.status === "approved" &&
        Boolean(candidate.approvedAssetId),
      )
      .sort((a, b) => {
        const aSameVariant = a.variant === item.variant ? 0 : 1;
        const bSameVariant = b.variant === item.variant ? 0 : 1;
        return aSameVariant - bSameVariant || a.seq - b.seq;
      });
    return candidates[0];
  };

  for (const { ref, item } of mounted) {
    if (!item) {
      addBlocked({ uid: ref.itemId, title: "（已删除的资产）", reason: "引用的资产条目已被删除" });
      continue;
    }
    if (!dramaId || item.dramaId !== dramaId) {
      addBlocked({ uid: item.uid, title: item.title, reason: "已挂载资产属于其他漫剧，不能作为本镜参考；请修正挂载" });
      continue;
    }
    if (!addItem(item)) continue;

    // 角色引用必须成对携带：面部身份锚点 + 全身造型。
    // 分镜只挂了其中一个时，自动补齐另一个；缺失或不批准则 fail-closed。
    if (item.kind === "character" && (item.itemType === "identity-face" || item.itemType === "stage-outfit")) {
      const companionType: AssetItemType = item.itemType === "identity-face" ? "stage-outfit" : "identity-face";
      // Explicit choices win even across variants, and even while awaiting approval.
      // Do not silently replace a selected draft, or append contradictory older faces/
      // outfits merely because they happen to share the first item's variant code.
      const explicit = mounted.flatMap(entry => entry.item && entry.item.dramaId === dramaId
        && entry.item.kind === "character" && entry.item.itemType === companionType && sameCharacter(entry.item, item) ? [entry.item] : []);
      if (explicit.length) {
        for (const companion of explicit) addItem(companion);
        continue;
      }
      const companion = findCompanion(item, companionType);
      if (companion) {
        addItem(companion);
      } else {
        addBlocked({
          uid: `${item.uid}-COMPANION`,
          title: `${item.entityName}${companionType === "stage-outfit" ? "全身造型" : "面部锚点"}`,
          reason: isShotAssetRefExcluded(shotId, { ...item, id: "", itemType: companionType })
            ? "该角色的配套参考已由你手动移除，不会自动补回；请手动重新引用配套资产，或移除该角色其余引用"
            : "角色引用必须同时包含已批准的面部身份锚点和全身造型参考图",
        });
      }
    }
  }

  return { references, blocked };
}
