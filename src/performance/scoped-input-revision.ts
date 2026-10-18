import type { DatabaseSync } from "node:sqlite";

/** Durable dependency tokens. BEFORE triggers preserve the old owner on deletions and
 * moves; both sides of an UPDATE are invalidated. All writes roll back with the caller. */
export function installScopedInputRevision(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS scheduling_scope_revision (
    scope TEXT PRIMARY KEY, version INTEGER NOT NULL) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_shot_references_asset_dependency ON shot_references(asset_id,shot_id);`);
  const dramaForShot = (id: string) => `(SELECT e.drama_id FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE s.id=${id})`;
  const dramaForItem = (id: string) => `(SELECT drama_id FROM asset_items WHERE id=${id})`;
  const project = (id: string) => `COALESCE('drama:' || ${id}, 'shared')`;
  const entityKeys = (alias: string) => [
    `'entity-name:' || COALESCE(${alias}.drama_id,'*') || ':' || ${alias}.entity_name`,
    `CASE WHEN ${alias}.entity_code<>'' THEN 'entity-code:' || COALESCE(${alias}.drama_id,'*') || ':' || ${alias}.entity_code END`,
  ];
  const tables = ["dramas", "episodes", "shots", "assets", "asset_items", "asset_dependencies",
    "shot_asset_refs", "shot_asset_ref_exclusions", "shot_references", "asset_rejections", "keyframe_image_qc", "keyframe_manual_reviews",
    "shot_prop_continuity_decisions", "jobs"];
  for (const table of tables) {
    for (const event of ["INSERT", "UPDATE", "DELETE"]) {
      const rows = event === "UPDATE" ? ["OLD", "NEW"] : [event === "DELETE" ? "OLD" : "NEW"];
      const selects: string[] = [];
      for (const row of rows) {
        const rowId = table === "shot_asset_ref_exclusions" ? `${row}.shot_id || ':' || ${row}.item_id`
          : `${row}.${table === "keyframe_image_qc" ? "asset_id" : "id"}`;
        const keys = [`'row:${table}:' || ${rowId}`];
        if (table === "dramas") keys.push(project(`${row}.id`));
        else if (table === "episodes") keys.push(project(`${row}.drama_id`));
        else if (table === "shots") keys.push(`'shot:' || ${row}.id`, project(`(SELECT drama_id FROM episodes WHERE id=${row}.episode_id)`));
        else if (table === "asset_items") keys.push(`'item:' || ${row}.id`, project(`${row}.drama_id`), ...entityKeys(row));
        else if (table === "assets") {
          keys.push(`'shot:' || ${row}.shot_id`, `'item:' || ${row}.asset_item_id`, `'asset-path:' || ${row}.path`, project(`${row}.drama_id`));
          for (const key of entityKeys("i")) selects.push(`SELECT ${key} AS scope FROM asset_items i WHERE i.id=${row}.asset_item_id`);
          // Explicit manual references can point at a file owned by another project.
          selects.push(`SELECT 'drama:' || e.drama_id AS scope FROM shot_references r JOIN shots s ON s.id=r.shot_id
            JOIN episodes e ON e.id=s.episode_id WHERE r.asset_id=${row}.id`);
        } else if (table === "asset_dependencies") {
          keys.push(`'item:' || ${row}.item_id`, project(dramaForItem(`${row}.item_id`)));
        } else if (table === "asset_rejections") {
          keys.push(`CASE WHEN ${row}.target_type='shot' THEN 'shot:' || ${row}.target_id ELSE 'item:' || ${row}.target_id END`,
            project(`CASE WHEN ${row}.target_type='shot' THEN ${dramaForShot(`${row}.target_id`)} ELSE ${dramaForItem(`${row}.target_id`)} END`));
        } else if (table === "jobs") {
          keys.push(`'shot:' || ${row}.target_id`, project(dramaForShot(`${row}.target_id`)));
        } else {
          keys.push(`'shot:' || ${row}.shot_id`, project(dramaForShot(`${row}.shot_id`)));
        }
        selects.push(...keys.map(key => `SELECT ${key} AS scope`));
      }
      // Job heartbeats and text audit bookkeeping aren't image/video source changes.
      const relevant = table !== "jobs" ? "" : ` WHEN (${rows.map(r => `${r}.target_type='shot' AND ${r}.capability IN ('image','video')`).join(" OR ")})`
        + (event !== "UPDATE" ? "" : ` AND (NEW.status IS NOT OLD.status OR NEW.input_json IS NOT OLD.input_json
          OR NEW.output_json IS NOT OLD.output_json OR NEW.error_json IS NOT OLD.error_json
          OR NEW.target_id IS NOT OLD.target_id OR NEW.target_type IS NOT OLD.target_type OR NEW.capability IS NOT OLD.capability)`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS scheduling_scope_v1_${table}_${event.toLowerCase()}
        BEFORE ${event} ON ${table}${relevant} BEGIN
          INSERT INTO scheduling_scope_revision(scope,version)
          SELECT DISTINCT scope,1 FROM (${selects.join(" UNION ALL ")}) WHERE scope IS NOT NULL
          ON CONFLICT(scope) DO UPDATE SET version=version+1;
        END;`);
    }
  }
  installContinuityScopes(db);
}

/** Collection membership, not every row's changing progress. New triggers are separately
 * versioned so an existing database gains these scopes without replacing v1 triggers. */
function installContinuityScopes(db: DatabaseSync): void {
  const anchor = (drama: string, kind: string, name: string) => `'entity-anchor:' || ${drama} || ':' || ${kind} || ':' || ${name}`;
  for (const table of ["episodes", "shots", "assets", "asset_items", "shot_asset_refs"]) {
    for (const event of ["INSERT", "UPDATE", "DELETE"]) {
      const rows = event === "UPDATE" ? ["OLD", "NEW"] : [event === "DELETE" ? "OLD" : "NEW"];
      const selects: string[] = [];
      let changed = "";
      if (event === "UPDATE") {
        const fields = table === "episodes" ? ["drama_id", "ord"] : table === "shots" ? ["episode_id", "ord"]
          : table === "assets" ? ["shot_id", "kind", "selected"] : table === "asset_items" ? ["drama_id", "kind", "entity_name"] : ["shot_id", "item_id"];
        changed = ` WHEN ${fields.map(field => `NEW.${field} IS NOT OLD.${field}`).join(" OR ")}`;
        if (table === "asset_items") changed += " OR (NEW.status='archived') IS NOT (OLD.status='archived')";
      }
      for (const row of rows) {
        if (table === "episodes") selects.push(`SELECT 'shot-order:' || ${row}.drama_id AS scope`, `SELECT 'episode-shots:' || ${row}.id AS scope`);
        if (table === "shots") selects.push(`SELECT 'shot-order:' || drama_id AS scope FROM episodes WHERE id=${row}.episode_id`,
          `SELECT 'episode-shots:' || ${row}.episode_id AS scope`);
        if (table === "asset_items") {
          selects.push(`SELECT 'prop-catalog:' || ${row}.drama_id AS scope WHERE ${row}.kind='prop'`);
          selects.push(`SELECT ${anchor("e.drama_id", `${row}.kind`, `${row}.entity_name`)} AS scope
            FROM shot_asset_refs r JOIN shots s ON s.id=r.shot_id JOIN episodes e ON e.id=s.episode_id WHERE r.item_id=${row}.id`);
        }
        if (table === "assets" || table === "shot_asset_refs") {
          const condition = table === "assets" ? `r.shot_id=${row}.shot_id AND ${row}.kind='image' AND ${row}.selected=1`
            : `r.item_id=${row}.item_id AND s.id=${row}.shot_id`;
          // Use the OLD/NEW reference directly: BEFORE INSERT has no persisted reference yet.
          selects.push(table === "assets"
            ? `SELECT ${anchor("e.drama_id", "i.kind", "i.entity_name")} AS scope FROM shot_asset_refs r
                JOIN asset_items i ON i.id=r.item_id JOIN shots s ON s.id=r.shot_id JOIN episodes e ON e.id=s.episode_id WHERE ${condition}`
            : `SELECT ${anchor("e.drama_id", "i.kind", "i.entity_name")} AS scope FROM asset_items i
                JOIN shots s ON s.id=${row}.shot_id JOIN episodes e ON e.id=s.episode_id WHERE i.id=${row}.item_id`);
        }
      }
      db.exec(`CREATE TRIGGER IF NOT EXISTS scheduling_continuity_v1_${table}_${event.toLowerCase()}
        BEFORE ${event} ON ${table}${changed} BEGIN
          INSERT INTO scheduling_scope_revision(scope,version)
          SELECT DISTINCT scope,1 FROM (${selects.join(" UNION ALL ")}) WHERE scope IS NOT NULL
          ON CONFLICT(scope) DO UPDATE SET version=version+1;
        END;`);
    }
  }
}
