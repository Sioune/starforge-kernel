import type { AssetNavEntity } from "./api.ts";

export const ASSET_NAV_PAGE_SIZE = 100;
export type AssetNavRow = { code: string; name: string; total: number; approved: number; itemIds: string[] };
export type AssetNavBranch = { total: number; rows: AssetNavRow[] };

/** Prepare once per navigation response, not once per render/expanded branch.
 * Every entity remains searchable and pageable; only visible rows create DOM. */
export function buildAssetNavBranches(items: AssetNavEntity[]) {
  const tree = new Map<string, Map<string, AssetNavBranch>>();
  const groups = new Map<string, Map<string, AssetNavRow>>();
  for (const item of items) {
    const categories = tree.get(item.kind) ?? new Map<string, AssetNavBranch>();
    const branch = categories.get(item.category) ?? { total: 0, rows: [] };
    const key = JSON.stringify([item.kind, item.category]);
    const entities = groups.get(key) ?? new Map<string, AssetNavRow>();
    const code = item.entityCode || item.entityName;
    let row = entities.get(code);
    if (!row) { row = { code, name: item.entityName, total: 0, approved: 0, itemIds: [] }; entities.set(code, row); branch.rows.push(row); }
    row.total += item.total; row.approved += item.approved; row.itemIds.push(...item.itemIds);
    branch.total += item.total;
    groups.set(key, entities); categories.set(item.category, branch); tree.set(item.kind, categories);
  }
  const compare = new Intl.Collator("zh").compare;
  for (const categories of tree.values()) for (const branch of categories.values()) {
    branch.rows.sort((a, b) => compare(a.name, b.name) || compare(a.code, b.code));
  }
  return tree;
}

export function assetNavPageFor(rows: AssetNavRow[], code: string) {
  return Math.floor(Math.max(0, rows.findIndex(row => row.code === code)) / ASSET_NAV_PAGE_SIZE);
}

export function assetNavWindow(rows: AssetNavRow[], query: string, page: number) {
  const needle = query.trim().toLocaleLowerCase();
  const filtered = needle ? rows.filter(row => row.name.toLocaleLowerCase().includes(needle) || row.code.toLocaleLowerCase().includes(needle)) : rows;
  const pages = Math.max(1, Math.ceil(filtered.length / ASSET_NAV_PAGE_SIZE));
  const current = Math.min(pages - 1, Math.max(0, Number.isFinite(page) ? Math.floor(page) : 0));
  return { rows: filtered.slice(current * ASSET_NAV_PAGE_SIZE, (current + 1) * ASSET_NAV_PAGE_SIZE),
    page: current, pages, count: filtered.length };
}
