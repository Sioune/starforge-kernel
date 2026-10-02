import type { DatabaseSync } from "node:sqlite";

/** Display-only tokens: neither prompts, workflow status nor unrelated projects
 * invalidate entity names/counts. Every connection participates, and rollback
 * rolls back the token. Never use this display index for generation/QC. */
export function installAssetNavigationRevision(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS asset_navigation_branch_revision (
    drama_id TEXT NOT NULL, kind TEXT NOT NULL, category TEXT NOT NULL, version INTEGER NOT NULL,
    PRIMARY KEY(drama_id,kind,category)) WITHOUT ROWID;`);
  for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    const aliases = event === "UPDATE" ? ["OLD", "NEW"] : [event === "INSERT" ? "NEW" : "OLD"];
    const changed = event === "UPDATE" ? `WHEN ${["drama_id", "kind", "category", "entity_code", "entity_name"]
      .map(column => `NEW.${column} IS NOT OLD.${column}`).join(" OR ")}
      OR (NEW.approved_asset_id IS NOT NULL) IS NOT (OLD.approved_asset_id IS NOT NULL)` : "";
    db.exec(`CREATE TRIGGER IF NOT EXISTS asset_navigation_branch_revision_v1_${event.toLowerCase()}
      AFTER ${event} ON asset_items ${changed} BEGIN ${aliases.map(alias => `
        INSERT INTO asset_navigation_branch_revision(drama_id,kind,category,version)
        SELECT ${alias}.drama_id,${alias}.kind,${alias}.category,1 WHERE ${alias}.drama_id IS NOT NULL
        ON CONFLICT(drama_id,kind,category) DO UPDATE SET version=version+1;`).join("\n")} END;`);
  }
}
