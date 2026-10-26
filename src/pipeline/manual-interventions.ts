import { randomUUID } from "node:crypto";
import { all, fromJson, get, nowIso, run } from "../db.ts";

export type InterventionTarget = { type: string; id: string };
/** Deliberate HTTP write actions, not status reads, model callbacks or passive
 * result reconciliation. New writes under these domains are covered by default. */
export function manualMutationTarget(method: string, path: string, body: Record<string, unknown> = {}): InterventionTarget | undefined {
  if (!["POST", "PATCH", "PUT", "DELETE"].includes(method)) return;
  const parts = path.replace(/^\/api(?=\/)/u, "").split("/").filter(Boolean);
  const [domain, id, action] = parts;
  if (parts.at(-1) === "preview" || domain === "distribution" || domain === "diagnostics") return;
  if (domain === "profiles" && (id === "test-connection" || id === "grok-cli-login")) return;
  if (domain === "reference-host" && id === "probe") return;
  if (domain === "jobs" && id === "tick") return;
  if (domain === "episodes" && action === "pipeline" && ["start", "start-assembly"].includes(parts[3] ?? "")) return;
  if (domain === "episodes" && action === "pipeline" && parts[3] === "shots" && parts[4] && parts[5] === "resume" && parts.length === 6)
    return { type: "shot", id: parts[4] };
  // Completion polling may use POST for reconciliation, but the initiating
  // manual write was already recorded. Do not count every result poll again.
  if ((parts.includes("codex") && parts.indexOf("codex") < parts.length - 1 && parts.at(-1) !== "retry-audit")
    || (domain === "asset-items" && action === "design-brief" && parts.length === 4)) return;
  if (domain === "browser-automation") {
    if (parts[1] !== "jimeng" || parts[2] !== "tasks" || !parts[3]) return;
    if (["claim", "heartbeat", "release", "result-callback"].includes(parts[4] ?? "")) return;
    return { type: "jimeng-task", id: parts[3] };
  }
  if (domain === "runtime" && id === "text-invocations" && parts[2]) return { type: "invocation", id: parts[2] };
  const types: Record<string, string> = { dramas: "drama", episodes: "episode", shots: "shot", assemblies: "assembly",
    "assembly-renders": "assembly-render", "assembly-subtitles": "subtitle-track", "asset-items": "asset-item",
    rejections: "rejection", jobs: "job", profiles: "profile", "reference-host": "global" };
  if (domain === "uploads") return typeof body.shotId === "string" ? { type: "shot", id: body.shotId } : undefined;
  if (!domain || !types[domain]) return;
  if (id) return { type: types[domain]!, id };
  if (domain === "assemblies" && typeof body.episodeId === "string") return { type: "episode", id: body.episodeId };
  if (domain === "asset-items" && typeof body.dramaId === "string") return { type: "drama", id: body.dramaId };
  if (["profiles", "reference-host"].includes(domain)) return { type: "global", id: "configuration" };
}

function episodesFor(target: InterventionTarget): string[] {
  const { type, id } = target;
  if (type === "episode") return [id];
  if (type === "shot") return all<{ id: string }>("SELECT episode_id id FROM shots WHERE id=?", id).map(r => r.id);
  if (type === "drama") return all<{ id: string }>("SELECT id FROM episodes WHERE drama_id=?", id).map(r => r.id);
  if (type === "assembly") return all<{ id: string }>("SELECT episode_id id FROM assemblies WHERE id=?", id).map(r => r.id);
  if (type === "asset-item") {
    // Face/style/dependency changes also affect mounts through a dependent item.
    return all<{ id: string }>(`WITH RECURSIVE affected(id) AS (SELECT ? UNION
      SELECT d.item_id FROM asset_dependencies d JOIN affected a ON a.id=d.depends_on_id)
      SELECT DISTINCT s.episode_id id FROM affected a JOIN shot_asset_refs r ON r.item_id=a.id JOIN shots s ON s.id=r.shot_id`, id).map(r => r.id);
  }
  const childTables: Record<string, string> = { "assembly-render": "assembly_renders", "subtitle-track": "assembly_subtitle_tracks" };
  if (childTables[type]) {
    const row = get<{ assembly_id: string }>(`SELECT assembly_id FROM ${childTables[type]} WHERE id=?`, id);
    return row ? episodesFor({ type: "assembly", id: row.assembly_id }) : [];
  }
  if (type === "job" || type === "rejection") {
    const row = get<{ target_type: string; target_id: string }>(`SELECT target_type,target_id FROM ${type === "job" ? "jobs" : "asset_rejections"} WHERE id=?`, id);
    return row && !["job", "rejection"].includes(row.target_type) ? episodesFor({ type: row.target_type, id: row.target_id }) : [];
  }
  if (type === "invocation" && get("SELECT name FROM sqlite_master WHERE type='table' AND name='durable_text_invocations'")) {
    const row = get<{ scope_json: string }>("SELECT scope_json FROM durable_text_invocations WHERE id=?", id);
    const scope = fromJson<{ targetType?: string; targetId?: string; dramaId?: string }>(row?.scope_json ?? "{}", {});
    return scope.targetId && scope.targetType && scope.targetType !== "invocation" ? episodesFor({ type: scope.targetType, id: scope.targetId })
      : scope.dramaId ? episodesFor({ type: "drama", id: scope.dramaId }) : [];
  }
  if (type === "global") return all<{ id: string }>("SELECT episode_id id FROM episode_pipelines WHERE status IN ('running','paused','attention')").map(r => r.id);
  if (type === "profile") return all<{ id: string }>(`SELECT DISTINCT p.episode_id id FROM episode_pipelines p
    WHERE p.status IN ('running','paused','attention') AND (
      EXISTS(SELECT 1 FROM json_each(p.config_json) c WHERE c.value=?) OR
      EXISTS(SELECT 1 FROM jobs j JOIN shots s ON j.target_type='shot' AND j.target_id=s.id
        WHERE s.episode_id=p.episode_id AND j.profile_id=? AND j.status IN ('queued','running')))`, id, id).map(r => r.id);
  return [];
}

/** Capture BEFORE mutation/deletion/await. A late response never attaches to a
 * newer run. Pending receipts survive crashes and conservatively count as human
 * handling attempts, not as successful business edits. No prompts/secrets saved. */
export function beginManualIntervention(target: InterventionTarget, action: string, options: { resumeCancelled?: boolean } = {}): string | undefined {
  const episodes = [...new Set(episodesFor(target))];
  if (!episodes.length) return;
  const requestId = randomUUID(), at = nowIso(); let inserted = false;
  for (const episode of episodes) {
    const owner = get<{ run_id: string }>(`SELECT run_id FROM episode_pipelines WHERE episode_id=?
      AND (status IN ('running','paused','attention') OR (?=1 AND status='cancelled'))`, episode, options.resumeCancelled ? 1 : 0);
    if (!owner || !get("SELECT run_id FROM automation_run_observations WHERE run_id=?", owner.run_id)) continue;
    run(`INSERT INTO automation_manual_interventions(request_id,run_id,action,target_type,target_id,created_at) VALUES(?,?,?,?,?,?)`,
      requestId, owner.run_id, action, target.type, target.id, at); inserted = true;
  }
  return inserted ? requestId : undefined;
}
export function settleManualIntervention(requestId: string | undefined, accepted: boolean): void {
  if (requestId) run("UPDATE automation_manual_interventions SET outcome=? WHERE request_id=? AND outcome='pending'", accepted ? "accepted" : "rejected", requestId);
}
