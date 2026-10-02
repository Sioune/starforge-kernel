import { all, db, fromJson, get, run, toJson } from "../db.ts";
import type { RecoveryIssue } from "./recovery-policy.ts";
import { queryExecutionMetrics } from "../performance/automation-metrics-query.ts";

export type ObservedPipeline = {
  id: string; episode_id: string; run_id: string; status: string; stage: string;
  config_json: string; state_json: string; active_job_id: string | null;
  scope_shot_id?: string | null; parent_pipeline_id?: string | null;
};
type State = { dependencyWait?: unknown; activeRecoveryKey?: string; recoveryIssues?: Record<string, RecoveryIssue>;
  masterRenderId?: string; subtitleTrackId?: string; partialCompletion?: boolean; completionTarget?: string;
  deliveryQc?: { masterReady?: boolean; subtitleReady?: boolean; subtitleStale?: boolean } };
export type WaitCategory = "executing" | "scheduler" | "job-queue" | "provider" | "platform-result" | "dependency"
  | "technical-recovery" | "content-repair" | "manual-decision" | "manual-pause" | "quality-checkpoint"
  | "local-render-queue" | "media-resource-queue" | "media-process-startup" | "local-render" | "child-work" | "closed";
type WaitRow = { run_id: string; target_key: string; level: string; category: WaitCategory; since_at: string; totals_json: string };
const stateOf = (row: ObservedPipeline) => fromJson<State>(row.state_json, {});
const terminal = (status: string) => ["completed", "cancelled", "failed", "superseded"].includes(status);

function waitCategory(row: ObservedPipeline, state: State, hint?: WaitCategory): WaitCategory {
  if (terminal(row.status)) return "closed";
  if (row.status === "paused") return row.stage === "keyframe-review" ? "quality-checkpoint" : "manual-pause";
  if (row.status === "attention") return "manual-decision";
  if (state.dependencyWait) return "dependency";
  const issue = state.activeRecoveryKey ? state.recoveryIssues?.[state.activeRecoveryKey] : undefined;
  if (issue && issue.runId === row.run_id && issue.status !== "resolved") {
    if (issue.status === "needs_decision") return "manual-decision";
    if (issue.category === "dependency") return "dependency";
    if (issue.category === "technical") return "technical-recovery";
    if (issue.category === "submitted-result") return "platform-result";
    if (issue.category === "content") return "content-repair";
  }
  const processes = get<{ executing: number; waiting: number; starting: number }>(`
    SELECT COALESCE(SUM(p.phase='executing'),0) executing,
      COALESCE(SUM(p.phase='waiting-resource'),0) waiting,
      COALESCE(SUM(p.phase='starting-process'),0) starting
    FROM media_process_observations p JOIN media_work_runs w ON w.id=p.work_id
    WHERE p.run_id=? AND p.finished_at_ms IS NULL AND w.status='running'
      AND p.owner_token=w.owner_token
      AND CASE WHEN json_valid(w.business_owner_json) THEN json_extract(w.business_owner_json,'$.pipelineId') END=?
      AND CASE WHEN json_valid(w.business_owner_json) THEN json_extract(w.business_owner_json,'$.shotNodeId') END IS ?`,
    row.run_id, row.parent_pipeline_id ?? row.id, row.scope_shot_id ? row.id : null)!;
  // Actual process receipts take precedence over a logical task marked running.
  // A child process is not also charged to its parent episode's target interval.
  if (processes.executing) return "local-render";
  if (processes.waiting) return "media-resource-queue";
  if (processes.starting) return "media-process-startup";
  if (row.active_job_id) {
    const job = get<{ status: string; capability: string; remote_task_id: string | null }>(
      "SELECT status,capability,remote_task_id FROM jobs WHERE id=?", row.active_job_id);
    if (job?.status === "queued") return "job-queue";
    if (job?.status === "running") return job.capability === "video" && job.remote_task_id ? "platform-result" : "provider";
  }
  const media = row.stage === "render-master" && state.masterRenderId
    ? get<{ status: string }>("SELECT status FROM assembly_renders WHERE id=?", state.masterRenderId)
    : row.stage === "render-subtitles" && state.subtitleTrackId
      ? get<{ status: string }>("SELECT status FROM assembly_subtitle_tracks WHERE id=?", state.subtitleTrackId) : undefined;
  if (media?.status === "queued") return "local-render-queue";
  if (media?.status === "running") return "local-render";
  return hint ?? "executing";
}

function changeWait(runId: string, target: string, level: string, category: WaitCategory, at: string): void {
  const old = get<WaitRow>("SELECT * FROM automation_wait_observations WHERE run_id=? AND target_key=?", runId, target);
  if (old?.category === category) return; // Progress heartbeats do not grow the ledger.
  const totals = fromJson<Record<string, number>>(old?.totals_json, {});
  const since = old && Date.parse(at) < Date.parse(old.since_at) ? old.since_at : at;
  if (old && old.category !== "closed") totals[old.category] = (totals[old.category] ?? 0) + Math.max(0, Date.parse(since) - Date.parse(old.since_at));
  run(`INSERT INTO automation_wait_observations(run_id,target_key,level,category,since_at,totals_json) VALUES(?,?,?,?,?,?)
    ON CONFLICT(run_id,target_key) DO UPDATE SET category=excluded.category,since_at=excluded.since_at,totals_json=excluded.totals_json`,
    runId, target, level, category, since, toJson(totals));
}

/** Only explicit mutation/scheduler paths call this. GETs project elapsed time without writes.
 * No body/prompt/path/credential is stored in this ledger. */
export function observePipelineExecution(row: ObservedPipeline, options: { fresh?: boolean; hint?: WaitCategory; now?: number } = {}): void {
  if (!row.run_id) return;
  const owner = get<{ run_id: string; status: string }>("SELECT run_id,status FROM episode_pipelines WHERE id=?", row.parent_pipeline_id ?? row.id);
  if (!owner || owner.run_id !== row.run_id || (row.scope_shot_id && owner.status !== "running")) return;
  if (!row.scope_shot_id && owner.status !== row.status) return;
  const episode = get<{ drama_id: string }>("SELECT drama_id FROM episodes WHERE id=?", row.episode_id);
  if (!episode) return;
  const at = new Date(options.now ?? Date.now()).toISOString(), state = stateOf(row);
  const config = fromJson<{ runScope?: string; executionMode?: string }>(row.config_json, {});
  db.exec("SAVEPOINT execution_observation");
  try {
    if (options.fresh) for (const previous of all<{ run_id: string }>(
      "SELECT run_id FROM automation_run_observations WHERE episode_id=? AND run_id<>? AND finished_at IS NULL", row.episode_id, row.run_id)) {
      for (const wait of all<WaitRow>("SELECT * FROM automation_wait_observations WHERE run_id=?", previous.run_id))
        changeWait(previous.run_id, wait.target_key, wait.level, "closed", at);
      run("UPDATE automation_run_observations SET status='superseded',finished_at=? WHERE run_id=?", at, previous.run_id);
    }
    run(`INSERT OR IGNORE INTO automation_run_observations(run_id,episode_id,drama_id,coverage,run_scope,execution_mode,observed_at,status,observation_version)
      VALUES(?,?,?,?,?,?,?,?,2)`, row.run_id, row.episode_id, episode.drama_id, options.fresh ? "from-start" : "partial",
      config.runScope ?? "production", config.executionMode ?? "unknown", at, owner.status);
    if (!row.scope_shot_id) {
      const delivered = row.status === "completed" && state.completionTarget === "subtitled-final"
        && state.deliveryQc?.masterReady === true && state.deliveryQc.subtitleReady === true
        && state.deliveryQc.subtitleStale === false && !state.partialCompletion ? 1 : 0;
      run(`UPDATE automation_run_observations SET status=?,delivered=?,finished_at=? WHERE run_id=?
        AND (status<>? OR delivered<>? OR (finished_at IS NULL)<>?)`, row.status, delivered, terminal(row.status) ? at : null,
        row.run_id, row.status, delivered, terminal(row.status) ? 0 : 1);
    }
    const category = waitCategory(row, state, options.hint);
    changeWait(row.run_id, row.scope_shot_id ?? "@episode", row.scope_shot_id ? "shot" : "episode", category, at);
    // A parent pause/termination closes all outstanding child waits. Resuming a parent
    // does not fabricate child progress: each child is observed again by the scheduler.
    if (!row.scope_shot_id && row.status !== "running") {
      for (const wait of all<WaitRow>("SELECT * FROM automation_wait_observations WHERE run_id=? AND level='shot' AND category<>'closed'", row.run_id))
        changeWait(row.run_id, wait.target_key, wait.level, category, at);
    }
    for (const issue of Object.values(state.recoveryIssues ?? {})) {
      if (issue.runId !== row.run_id || !issue.key || !issue.inputVersion || !Number.isFinite(Date.parse(issue.firstSeenAt))) continue;
      // Mirrored parent/child reports share one identity. A resolved status alone is
      // not proof of successful recovery: explicit resolution evidence is separate.
      run(`INSERT INTO automation_recovery_observations
        (run_id,issue_key,input_version,first_seen_at,category,action,status,attempts_technical,attempts_content,observed_at,resolved_at,resolution_evidence,resolution_job_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,issue_key,input_version,first_seen_at) DO UPDATE SET
        status=excluded.status,action=excluded.action,attempts_technical=MAX(attempts_technical,excluded.attempts_technical),
        attempts_content=MAX(attempts_content,excluded.attempts_content),resolved_at=excluded.resolved_at,resolution_evidence=excluded.resolution_evidence,
        resolution_job_id=excluded.resolution_job_id
        WHERE (automation_recovery_observations.status<>'resolved' OR (excluded.status='resolved' AND resolution_evidence IS NULL))
          AND (status<>excluded.status OR action<>excluded.action OR resolution_evidence IS NOT excluded.resolution_evidence
          OR attempts_technical<excluded.attempts_technical OR attempts_content<excluded.attempts_content)`,
        row.run_id, issue.key, issue.inputVersion, issue.firstSeenAt, issue.category, issue.action, issue.status,
        issue.attempts.technical, issue.attempts.content, at, issue.status === "resolved" ? issue.resolvedAt ?? at : null,
        issue.status === "resolved" ? issue.resolutionEvidence ?? null : null,
        issue.status === "resolved" ? issue.resolutionJobId ?? null : null);
    }
    db.exec("RELEASE execution_observation");
  } catch (error) { db.exec("ROLLBACK TO execution_observation; RELEASE execution_observation"); throw error; }
}

export function executionMetricsSnapshot(dramaId?: string, now = Date.now()) {
  return queryExecutionMetrics({ all, get }, dramaId, now);
}

/** Called at a verified original-candidate review boundary, never because a retry
 * was dispatched or an error field disappeared. The business-owner fence still applies. */
export function observeRecoverySuccess(row: ObservedPipeline, issue: RecoveryIssue,
  evidence: NonNullable<RecoveryIssue["resolutionEvidence"]>): void {
  const resolved: RecoveryIssue = { ...issue, status: "resolved", resolvedAt: new Date().toISOString(), resolutionEvidence: evidence };
  observePipelineExecution({ ...row, state_json: toJson({ ...stateOf(row),
    recoveryIssues: { ...stateOf(row).recoveryIssues, [issue.key]: resolved } }) });
}
