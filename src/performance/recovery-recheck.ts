import type { DatabaseSync } from "node:sqlite";

const installed = new WeakMap<DatabaseSync, Set<string>>();
const fields: Record<string, string[]> = {
  jobs: ["status", "input_json", "output_json", "error_json", "target_type", "target_id", "capability", "profile_id"],
  episode_pipelines: ["status", "stage", "run_id", "config_json", "state_json", "active_job_id", "error_json"],
  episode_shot_pipelines: ["status", "stage", "run_id", "scope_shot_id", "config_json", "state_json", "active_job_id", "error_json"],
  prompt_remediation_cycles: ["status", "audit_json", "job_id"],
  durable_text_invocations: ["status", "scope_json", "result_json", "adapter_settled_at", "process_id", "recovery_next_at", "retry_authorized_at"],
  assemblies: ["episode_id", "status", "canvas_width", "canvas_height", "fps", "edl_json", "qc_json",
    "delivery_mode", "upscale_json", "include_recap", "include_preview", "include_bgm", "bgm_volume_db", "bgm_ducking", "bgm_mode", "bgm_custom_path"],
  assembly_renders: ["assembly_id", "status", "output_path", "width", "height", "duration_ms", "source_edl_hash", "source_input_version", "business_owner_json", "error_json"],
  assembly_subtitle_tracks: ["assembly_id", "status", "source_render_id", "source_edl_hash", "source_input_version", "alignment_mode",
    "business_owner_json", "cues_json", "style_json", "srt_path", "ass_path", "output_path", "error_json"],
  assembly_recaps: ["episode_id", "kind", "source_episode_id", "status", "config_json", "source_manifest_json", "output_path", "duration_ms", "business_owner_json", "error_json"],
  media_work_runs: ["status", "input_version", "error"],
};

/** Metadata only. Input/receipt changes wake passive checks; progress and heartbeats do not.
 * Hooks are installed at startup for every table that exists. Revisions share the caller's transaction. */
export function installRecoveryRevision(db: DatabaseSync): void {
  let tables = installed.get(db);
  if (!tables) {
    db.exec("CREATE TABLE IF NOT EXISTS recovery_input_revision (id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL);"
      + "INSERT OR IGNORE INTO recovery_input_revision VALUES(1,0);");
    tables = new Set();
    if (!db.isTransaction) installed.set(db, tables);
  }
  // Schema created inside a rolled-back transaction must be installed again.
  if (db.isTransaction) tables = new Set(tables);
  for (const [table, wanted] of Object.entries(fields)) {
    if (tables.has(table)) continue;
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
    if (!columns.length) continue;
    const relevant = wanted.filter(column => columns.includes(column));
    for (const event of ["INSERT", "UPDATE", "DELETE"]) db.exec(`CREATE TRIGGER IF NOT EXISTS recovery_input_v1_${table}_${event.toLowerCase()}
      AFTER ${event}${event === "UPDATE" ? " OF " + relevant.join(",") : ""} ON ${table}${event === "UPDATE" ? " WHEN " + relevant.map(column => `NEW.${column} IS NOT OLD.${column}`).join(" OR ") : ""}
      BEGIN UPDATE recovery_input_revision SET version=version+1 WHERE id=1; END;`);
    tables.add(table);
  }
}

/** Not a readiness or authorization cache. A skipped sweep only waits for new inputs
 * or a five-second filesystem/deadline backstop; running work is always dispatched normally. */
export function recoveryInputVersion(db: DatabaseSync): string | undefined {
  if (db.isTransaction) return undefined;
  const input = db.prepare("SELECT version FROM scheduling_input_revision WHERE id=1").get()?.version;
  const receipt = db.prepare("SELECT version FROM recovery_input_revision WHERE id=1").get()?.version;
  return `${input}:${receipt}`;
}

export function createRecoveryRecheck(clock: () => number = Date.now, backstopMs = 5000) {
  const checked = new Map<string, { version: string; at: number }>();
  return {
    needed(key: string, version: string | undefined): boolean {
      const hit = checked.get(key);
      return version === undefined || !hit || hit.version !== version || clock() - hit.at >= backstopMs || clock() < hit.at;
    },
    settled(key: string, before: string | undefined, after: string | undefined) {
      // A changed/incomplete pass cannot swallow newly available work.
      if (before === undefined || before !== after) { checked.delete(key); return; }
      checked.delete(key); checked.set(key, { version: before, at: clock() });
      if (checked.size > 256) checked.delete(checked.keys().next().value!);
    },
  };
}
