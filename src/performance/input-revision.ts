import type { DatabaseSync } from "node:sqlite";
import { installScopedInputRevision } from "./scoped-input-revision.ts";

/** Scheduling caches track business inputs, not queue heartbeats or pipeline messages.
 * Triggers also cover direct SQL and other connections; rollback rolls back the revision. */
export function installInputRevision(db: DatabaseSync): void {
  installScopedInputRevision(db);
  db.exec(`CREATE TABLE IF NOT EXISTS scheduling_input_revision (
    id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL);
    INSERT OR IGNORE INTO scheduling_input_revision VALUES(1,0);`);
  for (const table of ["dramas", "episodes", "shots", "assets", "asset_items", "asset_dependencies",
    "shot_asset_refs", "shot_asset_ref_exclusions", "shot_references", "asset_rejections", "keyframe_image_qc", "keyframe_manual_reviews",
    "shot_prop_continuity_decisions"]) {
    for (const event of ["INSERT", "UPDATE", "DELETE"]) db.exec(`
      CREATE TRIGGER IF NOT EXISTS scheduling_revision_${table}_${event.toLowerCase()}
      AFTER ${event} ON ${table} BEGIN UPDATE scheduling_input_revision SET version=version+1 WHERE id=1; END;`);
  }
  for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    const row = event === "DELETE" ? "OLD" : "NEW";
    const changed = event === "UPDATE" ? `AND (NEW.status IS NOT OLD.status OR NEW.input_json IS NOT OLD.input_json
      OR NEW.output_json IS NOT OLD.output_json OR NEW.error_json IS NOT OLD.error_json
      OR NEW.target_id IS NOT OLD.target_id OR NEW.target_type IS NOT OLD.target_type OR NEW.capability IS NOT OLD.capability)` : "";
    const relevant = event === "UPDATE"
      ? `((NEW.target_type='shot' AND NEW.capability IN ('image','video')) OR (OLD.target_type='shot' AND OLD.capability IN ('image','video')))`
      : `${row}.target_type='shot' AND ${row}.capability IN ('image','video')`;
    db.exec(`CREATE TRIGGER IF NOT EXISTS scheduling_revision_jobs_${event.toLowerCase()}
      AFTER ${event} ON jobs WHEN ${relevant} ${changed}
      BEGIN UPDATE scheduling_input_revision SET version=version+1 WHERE id=1; END;`);
  }
  // Scene-local aliases depend on an exact independent text receipt, unlike
  // ordinary text work. Revoke/replace/delete that proof immediately, without
  // subscribing every shot to all text jobs or their queue heartbeats.
  for (const [prefix, role] of [["scene_binding", "scene-asset-binding-audit"],
    ["mounted_story", "mounted-asset-evidence-audit"]]) for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    const rows = event === "UPDATE" ? ["OLD", "NEW"] : [event === "DELETE" ? "OLD" : "NEW"];
    const proof = rows.map(row => `(${row}.capability='text' AND CASE WHEN json_valid(${row}.input_json)
      THEN json_extract(${row}.input_json,'$.options.taskRole')='${role}' ELSE 0 END)`).join(" OR ");
    const changed = event === "UPDATE" ? ` AND (${["id", "status", "input_json", "output_json", "target_type", "target_id", "capability"]
      .map(field => `NEW.${field} IS NOT OLD.${field}`).join(" OR ")})` : "";
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${prefix}_audit_revision_v1_${event.toLowerCase()}
      AFTER ${event} ON jobs WHEN (${proof})${changed} BEGIN
        INSERT INTO scheduling_scope_revision(scope,version)
        SELECT DISTINCT scope,1 FROM (${rows.map(row => `SELECT 'row:jobs:' || ${row}.id AS scope`).join(" UNION ALL ")})
        WHERE scope IS NOT NULL
        ON CONFLICT(scope) DO UPDATE SET version=version+1;
        UPDATE scheduling_input_revision SET version=version+1 WHERE id=1;
      END;`);
  }
}

// Literal predicate shared by the partial index and query, including malformed legacy JSON.
export const PENDING_VIDEO_AUDIT_PREDICATE = `status='succeeded' AND CASE WHEN json_valid(output_json)
  THEN json_extract(output_json,'$.meta.videoPromptAudit.version')=3
    AND json_extract(output_json,'$.meta.videoPromptAudit.review') IS NULL ELSE 0 END`;

export function installPendingAuditIndex(db: DatabaseSync): void {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_pending_video_audit ON jobs(id,target_id)
    WHERE ${PENDING_VIDEO_AUDIT_PREDICATE}`);
}
