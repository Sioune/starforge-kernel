import type { DatabaseSync } from "node:sqlite";

/** Only finalized wait totals and their project membership invalidate history.
 * Active timers, heartbeats and other projects must not repeatedly parse it. */
export function installClosedWaitRevision(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS closed_wait_summary_revision(scope TEXT PRIMARY KEY,version INTEGER NOT NULL);
    INSERT OR IGNORE INTO closed_wait_summary_revision VALUES('all',0);
    CREATE INDEX IF NOT EXISTS idx_wait_open_totals ON automation_wait_observations(run_id,level,category,since_at,totals_json) WHERE category<>'closed';`);
  const bump = (projects: string) => `
    UPDATE closed_wait_summary_revision SET version=version+1 WHERE scope='all';
    INSERT INTO closed_wait_summary_revision(scope,version) SELECT 'drama:'||drama_id,1 FROM (${projects}) WHERE drama_id IS NOT NULL GROUP BY drama_id
      ON CONFLICT(scope) DO UPDATE SET version=version+1;`;
  for (const event of ["INSERT", "UPDATE", "DELETE"] as const) {
    const refs = event === "INSERT" ? "NEW" : event === "DELETE" ? "OLD" : undefined;
    const predicate = refs ? `${refs}.category='closed'` : `(NEW.category='closed' OR OLD.category='closed') AND
      (NEW.category IS NOT OLD.category OR NEW.run_id IS NOT OLD.run_id OR NEW.level IS NOT OLD.level OR NEW.totals_json IS NOT OLD.totals_json)`;
    const ids = refs ? `${refs}.run_id` : "OLD.run_id,NEW.run_id";
    db.exec(`CREATE TRIGGER IF NOT EXISTS closed_wait_summary_v1_wait_${event.toLowerCase()} AFTER ${event} ON automation_wait_observations
      WHEN ${predicate} BEGIN ${bump(`SELECT drama_id FROM automation_run_observations WHERE run_id IN (${ids})`)} END;`);
    const runs = refs ? `${refs}.run_id` : "OLD.run_id,NEW.run_id";
    const changed = refs ? "" : " AND (NEW.run_id IS NOT OLD.run_id OR NEW.drama_id IS NOT OLD.drama_id)";
    const projects = refs ? `SELECT ${refs}.drama_id drama_id` : "SELECT OLD.drama_id drama_id UNION SELECT NEW.drama_id";
    db.exec(`CREATE TRIGGER IF NOT EXISTS closed_wait_summary_v1_run_${event.toLowerCase()} AFTER ${event} ON automation_run_observations
      WHEN EXISTS(SELECT 1 FROM automation_wait_observations WHERE run_id IN (${runs}) AND category='closed')${changed}
      BEGIN ${bump(projects)} END;`);
  }
}
