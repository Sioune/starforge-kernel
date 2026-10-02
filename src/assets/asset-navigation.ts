import { all, db, get } from "../db.ts";

export const ASSET_NAVIGATION_PAGE_SIZE = 100;
type NavEntity = { entityKey: string; entityName: string; total: number; approved: number };
type Index = { revision: number; entities: NavEntity[]; bytes: number };
// Index only opened branches, never all projects or all asset IDs. Bound both
// entries and retained payload. Huge single branches are served without retention.
const indexes = new Map<string, Index>();
const MAX_INDEXES = 8, MAX_ROWS = 50000, MAX_BYTES = 16 * 1024 * 1024;
let retainedRows = 0, retainedBytes = 0;
const compare = new Intl.Collator("zh").compare;

function branchIndex(dramaId: string, kind: string, category: string) {
  const key = JSON.stringify([dramaId, kind, category]);
  const revision = get<{ version: number }>("SELECT version FROM asset_navigation_branch_revision WHERE drama_id=? AND kind=? AND category=?", dramaId, kind, category)?.version ?? 0;
  const cacheable = !db.isTransaction, cached = cacheable ? indexes.get(key) : undefined;
  if (cached?.revision === revision) { indexes.delete(key); indexes.set(key, cached); return cached.entities; }
  const grouped = all<{ entityCode: string; entityName: string; total: number; approved: number }>(`
    SELECT entity_code entityCode,entity_name entityName,COUNT(*) total,SUM(approved_asset_id IS NOT NULL) approved
    FROM asset_items WHERE drama_id=? AND kind=? AND category=?
    GROUP BY entity_code,entity_name ORDER BY entity_name`, dramaId, kind, category);
  // Exactly the legacy tree's identity merge and displayed-name choice, but
  // without json_group_array(id), transferring or sorting the whole tree in React.
  const entities = new Map<string, NavEntity>();
  for (const row of grouped) {
    const entityKey = row.entityCode || row.entityName, entity = entities.get(entityKey);
    if (entity) { entity.total += row.total; entity.approved += row.approved; }
    else entities.set(entityKey, { entityKey, entityName: row.entityName, total: row.total, approved: row.approved });
  }
  const result = [...entities.values()].sort((a, b) => compare(a.entityName, b.entityName) || compare(a.entityKey, b.entityKey));
  if (cacheable) {
    if (cached) { retainedRows -= cached.entities.length; retainedBytes -= cached.bytes; indexes.delete(key); }
    const bytes = result.reduce((n, row) => n + Buffer.byteLength(row.entityKey) + Buffer.byteLength(row.entityName) + 128, 0);
    if (result.length <= MAX_ROWS && bytes <= MAX_BYTES) {
      while (indexes.size && (indexes.size >= MAX_INDEXES || retainedRows + result.length > MAX_ROWS || retainedBytes + bytes > MAX_BYTES)) {
        const oldest = indexes.keys().next().value!, index = indexes.get(oldest)!;
        retainedRows -= index.entities.length; retainedBytes -= index.bytes; indexes.delete(oldest);
      }
      indexes.set(key, { revision, entities: result, bytes }); retainedRows += result.length; retainedBytes += bytes;
    }
  }
  return result;
}

export function assetNavigationOverview(dramaId: string, active: { kind?: string; entityKey?: string; itemId?: string } = {}) {
  const branches = all<{ kind: string; category: string; total: number; approved: number; entityCount: number }>(`
    SELECT kind,category,COUNT(*) total,SUM(approved_asset_id IS NOT NULL) approved,
      COUNT(DISTINCT COALESCE(NULLIF(entity_code,''),entity_name)) entityCount
    FROM asset_items WHERE drama_id=? GROUP BY kind,category ORDER BY kind,category`, dramaId);
  const matches = active.itemId ? all<{ kind: string; category: string; entityKey: string }>(`
    SELECT kind,category,COALESCE(NULLIF(entity_code,''),entity_name) entityKey FROM asset_items WHERE drama_id=? AND id=?`, dramaId, active.itemId)
    : active.kind && active.entityKey !== undefined ? all<{ kind: string; category: string; entityKey: string }>(`
      SELECT DISTINCT kind,category,COALESCE(NULLIF(entity_code,''),entity_name) entityKey FROM asset_items
      WHERE drama_id=? AND kind=? AND COALESCE(NULLIF(entity_code,''),entity_name)=?`, dramaId, active.kind, active.entityKey) : [];
  return { dramaId, branches: branches.map(row => ({ ...row })), active: matches.map(row => ({ ...row })) };
}

export function assetNavigationPage(input: { dramaId: string; kind: string; category: string; q?: string; page?: number; activeKey?: string }) {
  const entities = branchIndex(input.dramaId, input.kind, input.category), needle = input.q?.trim().toLocaleLowerCase() ?? "";
  const filtered = needle ? entities.filter(row => row.entityName.toLocaleLowerCase().includes(needle) || row.entityKey.toLocaleLowerCase().includes(needle)) : entities;
  const pages = Math.max(1, Math.ceil(filtered.length / ASSET_NAVIGATION_PAGE_SIZE));
  const requested = input.page ?? Math.floor(Math.max(0, filtered.findIndex(row => row.entityKey === input.activeKey)) / ASSET_NAVIGATION_PAGE_SIZE);
  const page = Math.min(pages - 1, Math.max(0, Number.isFinite(requested) ? Math.floor(requested) : 0));
  return { dramaId: input.dramaId, kind: input.kind, category: input.category, query: input.q ?? "",
    entities: filtered.slice(page * ASSET_NAVIGATION_PAGE_SIZE, (page + 1) * ASSET_NAVIGATION_PAGE_SIZE).map(row => ({ ...row })),
    page, pages, filteredTotal: filtered.length, entityCount: entities.length };
}
