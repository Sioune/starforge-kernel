import { createHash } from "node:crypto";
import { all, get } from "../db.ts";

export type AssetListFilter = {
  dramaId: string; kind?: string; category?: string; itemType?: string;
  status?: string; pending?: boolean; q?: string; entityKey?: string; limit?: number; cursor?: string;
};
export class AssetCursorError extends Error {}
/** Whitelisted display fields. Prompts/specs and execution readiness stay in detail. */
export function listAssetSummaries(filter: AssetListFilter, paged = true) {
  const clauses = ["i.drama_id=?"];
  const params: unknown[] = [filter.dramaId];
  for (const [key, column] of [["kind", "kind"], ["category", "category"], ["itemType", "item_type"], ["status", "status"]] as const) {
    if (filter[key]) { clauses.push(`i.${column}=?`); params.push(filter[key]); }
  }
  // Same identity as the navigation/deep link, not a fuzzy name match. Do not
  // trim or interpret wildcard characters in a confirmed entity identifier.
  if (filter.entityKey !== undefined) {
    clauses.push("COALESCE(NULLIF(i.entity_code,''),i.entity_name)=?"); params.push(filter.entityKey);
  }
  if (filter.pending) clauses.push("i.status<>'approved'");
  if (filter.q?.trim()) {
    clauses.push("(i.uid LIKE ? ESCAPE '\\' OR i.title LIKE ? ESCAPE '\\' OR i.entity_name LIKE ? ESCAPE '\\')");
    const q = `%${filter.q.trim().replace(/[\\%_]/g, "\\$&")}%`;
    params.push(q, q, q);
  }
  const where = clauses.join(" AND ");
  const scope = createHash("sha256").update(JSON.stringify(params)).digest("hex").slice(0, 24);
  const filtered = get<{ n: number; approved: number }>(`SELECT COUNT(*) n,COALESCE(SUM(i.status='approved'),0) approved FROM asset_items i WHERE ${where}`, ...params)!;
  const totals = get<{ total: number; approved: number }>(
    "SELECT COUNT(*) total, COALESCE(SUM(status='approved'),0) approved FROM asset_items WHERE drama_id=?", filter.dramaId)!;
  const categories=all<{category:string;n:number}>("SELECT category,COUNT(*) n FROM asset_items WHERE drama_id=? GROUP BY category",filter.dramaId);
  if (filter.cursor) {
    try {
      const cursor = JSON.parse(Buffer.from(filter.cursor, "base64url").toString("utf8"));
      if (cursor.scope !== scope || !Array.isArray(cursor.key) || cursor.key.length !== 6
        || !cursor.key.every((v: unknown, index: number) => index === 4 ? typeof v === "number" : typeof v === "string")) throw new Error();
      clauses.push("(i.kind,i.category,i.entity_name,i.variant,i.seq,i.id) > (?,?,?,?,?,?)");
      params.push(...cursor.key);
    } catch { throw new AssetCursorError("分页游标无效或不属于当前筛选，请从第一页重新加载"); }
  }
  const limit = Number.isFinite(filter.limit) ? Math.max(1, Math.min(100, Math.floor(filter.limit!))) : 60;
  const rows = all<{
    id: string; dramaId: string; kind: string; category: string; entityCode: string; entityName: string;
    itemType: string; variant: string; seq: number; uid: string; title: string; aspectRatio: string;
    status: string; approvedAssetId: string | null; createdAt: string; updatedAt: string; rejectionCount: number;
  }>(`SELECT i.id,i.drama_id dramaId,i.kind,i.category,i.entity_code entityCode,i.entity_name entityName,
    i.item_type itemType,i.variant,i.seq,i.uid,i.title,i.aspect_ratio aspectRatio,i.status,
    i.approved_asset_id approvedAssetId,i.created_at createdAt,i.updated_at updatedAt,
    (SELECT COUNT(*) FROM asset_rejections r WHERE r.target_type='asset-item' AND r.target_id=i.id AND r.resolved=0) rejectionCount
    FROM asset_items i WHERE ${clauses.join(" AND ")}
    ORDER BY i.kind,i.category,i.entity_name,i.variant,i.seq,i.id ${paged ? "LIMIT ?" : ""}`,
    ...params, ...(paged ? [limit + 1] : []));
  const hasMore = paged && rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items.at(-1);
  const nextCursor = hasMore && last ? Buffer.from(JSON.stringify({ scope,
    key: [last.kind, last.category, last.entityName, last.variant, last.seq, last.id] })).toString("base64url") : null;
  // One joined dependency read for the visible page, never per-item queries.
  const deps = items.length ? all<{ itemId: string; id: string; role: string; required: number; dependsOnId: string; uid: string; title: string; status: string; approvedAssetId: string | null }>(`
    SELECT d.item_id itemId,d.id,d.role,d.required,d.depends_on_id dependsOnId,u.uid,u.title,u.status,u.approved_asset_id approvedAssetId FROM asset_dependencies d JOIN asset_items u ON u.id=d.depends_on_id
    WHERE d.item_id IN (${items.map(() => "?").join(",")}) ORDER BY d.created_at,d.id`, ...items.map(i => i.id)) : [];
  const byItem = new Map<string, typeof deps>();
  for (const dep of deps) { const list = byItem.get(dep.itemId) ?? []; list.push(dep); byItem.set(dep.itemId, list); }
  return { items: items.map(item => ({ ...item, dependencies: (byItem.get(item.id) ?? []).map(d => ({
    id: d.id, role: d.role, required: Boolean(d.required), dependsOnId: d.dependsOnId,
    upstream: { uid: d.uid, title: d.title, status: d.status, approvedAssetId: d.approvedAssetId },
  })) })),
    nextCursor, filteredTotal: filtered.n, filteredApproved: filtered.approved, totals, categories, view: "summary" as const };
}

export function assetNavigation(dramaId: string) {
  return all<{ kind: string; category: string; entityCode: string; entityName: string; total: number; approved: number; itemIds: string }>(`
    SELECT kind,category,entity_code entityCode,entity_name entityName,COUNT(*) total,
      SUM(approved_asset_id IS NOT NULL) approved,json_group_array(id) itemIds
    FROM asset_items WHERE drama_id=? GROUP BY kind,category,entity_code,entity_name
    ORDER BY kind,category,entity_name`, dramaId).map(row => ({ ...row, itemIds: JSON.parse(row.itemIds) as string[] }));
}
