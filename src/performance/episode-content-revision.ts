import type { DatabaseSync } from "node:sqlite";

/** Display invalidation only. Pipeline progress, messages, model/QA heartbeats
 * never cause the episode editor to reload its complete content. The revision
 * shares the writer's transaction, including direct SQL and other connections. */
export function installEpisodeContentRevision(db: DatabaseSync): void {
  const tables: Record<string, { fields: string[]; episode?: (row: string) => string; select?: (row: string) => string }> = {
    episodes: { fields: ["drama_id", "code", "title", "ord", "source_script", "synopsis", "duration_ms", "season_no", "season_label", "source_key"], episode: row => `${row}.id` },
    shots: { fields: ["episode_id", "code", "title", "ord", "duration_ms", "prompt", "keyframe_prompt",
      "negative_prompt", "keyframe_panels_json", "video_prompt", "video_prompt_model", "spec_json", "focus_characters_json", "cognition_tasks_json"], episode: row => `${row}.episode_id` },
    assets: { fields: ["drama_id", "job_id", "shot_id", "asset_item_id", "kind", "path", "selected", "sha256", "mime", "bytes", "width", "height", "duration_ms"],
      episode: row => `(SELECT episode_id FROM shots WHERE id=${row}.shot_id)` },
    shot_asset_refs: { fields: ["shot_id", "item_id", "role"], episode: row => `(SELECT episode_id FROM shots WHERE id=${row}.shot_id)` },
    shot_asset_ref_exclusions: { fields: ["shot_id", "item_id", "kind", "item_type", "entity_code", "entity_name"],
      episode: row => `(SELECT episode_id FROM shots WHERE id=${row}.shot_id)` },
    shot_references: { fields: ["shot_id", "asset_id", "path", "url", "title", "role", "ord"], episode: row => `(SELECT episode_id FROM shots WHERE id=${row}.shot_id)` },
    asset_items: { fields: ["drama_id", "kind", "category", "entity_name", "entity_code", "item_type", "variant", "seq", "title", "prompt", "negative_prompt", "spec_json", "status", "approved_asset_id"],
      select: row => `SELECT DISTINCT s.episode_id FROM shot_asset_refs r JOIN shots s ON s.id=r.shot_id WHERE r.item_id=${row}.id` },
    keyframe_image_qc: { fields: ["shot_id", "status", "report_json", "error_json", "references_json", "profile_id", "finished_at"],
      episode: row => `(SELECT episode_id FROM shots WHERE id=${row}.shot_id)` },
    dramas: { fields: ["title", "description", "aspect_ratio", "face_grid_enabled", "engine_preferences_json", "production_contract_json", "production_contract_version", "production_contract_hash", "template_source_drama_id"],
      select: row => `SELECT id AS episode_id FROM episodes WHERE drama_id=${row}.id` },
    assemblies: { fields: ["episode_id", "title", "status", "edl_json", "canvas_width", "canvas_height", "fps", "qc_json",
      "delivery_mode", "upscale_json", "include_recap", "include_preview", "include_bgm", "bgm_volume_db",
      "bgm_ducking", "bgm_mode", "bgm_custom_path"], episode: row => `${row}.episode_id` },
    assembly_renders: { fields: ["assembly_id", "status", "output_path", "source_edl_hash", "source_input_version"],
      episode: row => `(SELECT episode_id FROM assemblies WHERE id=${row}.assembly_id)` },
    assembly_subtitle_tracks: { fields: ["assembly_id", "status", "cues_json", "style_json", "source_render_id", "output_path"],
      episode: row => `(SELECT episode_id FROM assemblies WHERE id=${row}.assembly_id)` },
  };
  for (const [table, definition] of Object.entries(tables)) {
    const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
    if (!columns.size) continue;
    const fields = definition.fields.filter(field => columns.has(field));
    for (const event of ["INSERT", "UPDATE", "DELETE"]) {
      const rows = event === "UPDATE" ? ["OLD", "NEW"] : [event === "DELETE" ? "OLD" : "NEW"];
      const changed = event === "UPDATE" ? ` WHEN ${fields.map(field => `NEW.${field} IS NOT OLD.${field}`).join(" OR ")}` : "";
      db.exec(`CREATE TRIGGER IF NOT EXISTS episode_display_content_v1_${table}_${event.toLowerCase()}
        BEFORE ${event} ON ${table}${changed} BEGIN
          INSERT INTO scheduling_scope_revision(scope,version)
          SELECT DISTINCT 'display-episode:'||episode_id,1 FROM (${rows.map(row => definition.select ? definition.select(row) : `SELECT ${definition.episode!(row)} AS episode_id`).join(" UNION ALL ")})
          WHERE episode_id IS NOT NULL ON CONFLICT(scope) DO UPDATE SET version=version+1;
        END;`);
    }
  }
}
