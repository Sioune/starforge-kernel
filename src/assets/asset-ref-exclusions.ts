import { all, get, nowIso, run } from "../db.ts";
import type { AssetItem } from "./asset-items.ts";

/** A manual unmount is a durable choice for this shot, including equivalent
 * library variants. Automatic inventory, retries and pair repair cannot undo it. */
export type ShotAssetRefExclusion = {
  shotId: string; itemId: string; kind: string; itemType: string;
  entityCode: string; entityName: string; createdAt: string;
};
type Identity = Pick<AssetItem, "id" | "kind" | "itemType" | "entityCode" | "entityName">;
type Row = { shot_id: string; item_id: string; kind: string; item_type: string;
  entity_code: string; entity_name: string; created_at: string };
const normalized = (value: string) => value.replace(/\s+/gu, "").toLocaleLowerCase();
const matches = (row: ShotAssetRefExclusion, item: Identity) => row.itemId === item.id
  || row.kind === item.kind && row.itemType === item.itemType
    && (Boolean(row.entityCode && item.entityCode && normalized(row.entityCode) === normalized(item.entityCode))
      || Boolean(row.entityName && item.entityName && normalized(row.entityName) === normalized(item.entityName)));

export function listShotAssetRefExclusions(shotId: string): ShotAssetRefExclusion[] {
  return all<Row>("SELECT * FROM shot_asset_ref_exclusions WHERE shot_id=? ORDER BY item_id", shotId)
    .map(row => ({ shotId: row.shot_id, itemId: row.item_id, kind: row.kind, itemType: row.item_type,
      entityCode: row.entity_code, entityName: row.entity_name, createdAt: row.created_at }));
}
export function isShotAssetRefExcluded(shotId: string, item: Identity): boolean {
  return listShotAssetRefExclusions(shotId).some(row => matches(row, item));
}
export function recordShotAssetRefExclusion(shotId: string, item: Identity): void {
  if (!get(`SELECT 1 FROM shots s JOIN episodes e ON e.id=s.episode_id
    JOIN asset_items i ON i.drama_id=e.drama_id WHERE s.id=? AND i.id=?`, shotId, item.id))
    throw new Error("人工移除的资产必须属于当前分镜所在漫剧");
  run(`INSERT INTO shot_asset_ref_exclusions(shot_id,item_id,kind,item_type,entity_code,entity_name,created_at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(shot_id,item_id) DO UPDATE SET
    kind=excluded.kind,item_type=excluded.item_type,entity_code=excluded.entity_code,
    entity_name=excluded.entity_name,created_at=excluded.created_at`,
  shotId, item.id, item.kind, item.itemType, item.entityCode, item.entityName, nowIso());
}
/** Only an explicit human selection may restore this identity/type. */
export function clearShotAssetRefExclusions(shotId: string, item: Identity): void {
  for (const row of listShotAssetRefExclusions(shotId).filter(row => matches(row, item)))
    run("DELETE FROM shot_asset_ref_exclusions WHERE shot_id=? AND item_id=?", shotId, row.itemId);
}
