import type { DatabaseSync } from "node:sqlite";

/** Cost display depends on job accounting facts, not pipeline heartbeats, output
 * payloads, unrelated edits or live provider prices. Triggers cover every writer,
 * including direct SQL/other connections; a rollback rolls back this revision. */
export function installCostRevision(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS cost_summary_revision (
    id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL);
    INSERT OR IGNORE INTO cost_summary_revision VALUES(1,0);`);
  for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    const changed = event === "UPDATE" ? `WHEN ${["id", "profile_id", "profile_snapshot_json", "capability", "status", "cost_micros", "created_at"]
      .map(column => `NEW.${column} IS NOT OLD.${column}`).join(" OR ")}` : "";
    db.exec(`CREATE TRIGGER IF NOT EXISTS cost_summary_revision_v1_${event.toLowerCase()}
      AFTER ${event} ON jobs ${changed}
      BEGIN UPDATE cost_summary_revision SET version=version+1 WHERE id=1; END;`);
  }
}
