import { all, get, run, toJson, fromJson } from "../db.ts";
import type { RecoveryIssue } from "./recovery-policy.ts";
import {isTransientTechnicalFailure} from "./recovery-policy.ts";
import {shortMessage} from "./checkpoint-messages.ts";

// Recovery polling can observe the same successful handoff on every 2s tick.
// Keep the first recovery receipt only; it is evidence for a transition, not a
// heartbeat. (In production three episodes emitted 432k identical events.)
const recentRecoveryEvents = new Map<string, number>();
const RECOVERY_EVENT_DEDUPE_MS = 30_000;

export function recordAutomationEvent(input: { episodeId: string; runId: string; targetId?: string;
  kind: "progress" | "recovery" | "manual-pause" | "manual-resume" | "manual-cancel" | "manual-start";
  detail: Record<string, unknown> }): void {
  const detail = toJson(input.detail);
  if (input.kind === "recovery") {
    const now = Date.now();
    const dedupeKey = [input.episodeId, input.runId, input.targetId ?? "", detail].join("\0");
    const previous = recentRecoveryEvents.get(dedupeKey);
    if (previous !== undefined && now - previous < RECOVERY_EVENT_DEDUPE_MS) return;
    recentRecoveryEvents.set(dedupeKey, now);
    if (recentRecoveryEvents.size > 10_000) {
      for (const [key, at] of recentRecoveryEvents) {
        if (now - at >= RECOVERY_EVENT_DEDUPE_MS) recentRecoveryEvents.delete(key);
        if (recentRecoveryEvents.size <= 5_000) break;
      }
    }
  }
  run("INSERT INTO automation_runtime_events(episode_id,run_id,target_id,kind,detail_json,created_at) VALUES (?,?,?,?,?,?)",
    input.episodeId, input.runId, input.targetId ?? null, input.kind, detail, new Date().toISOString());
}

export function clearRecoveryEventThrottleForTests(): void {
  recentRecoveryEvents.clear();
}

/** Counters begin with this release, not estimates of historical intervention rates. */
export function automationRuntimeSnapshot(dramaId?: string,summary=false) {
  const rows = all<{ id: string; episode_id: string; run_id: string; status: string; stage: string; state_json: string;
    message: string; created_at: string; updated_at: string; drama_id: string; code: string; title: string }>(`
    SELECT p.id,p.episode_id,p.run_id,p.status,p.stage,p.state_json,p.message,p.created_at,p.updated_at,
      e.drama_id,e.code,d.title FROM episode_pipelines p JOIN episodes e ON e.id=p.episode_id
    JOIN dramas d ON d.id=e.drama_id ${dramaId ? "WHERE e.drama_id=?" : ""} ORDER BY p.updated_at DESC LIMIT 200`, ...(dramaId ? [dramaId] : []));
  type Child = { id: string; parent_pipeline_id: string; scope_shot_id: string; shot_code: string; status: string;
    stage: string; active_job_id: string | null; state_json: string; error_json: string | null; message: string; updated_at: string };
  // The parent window is bounded at 200. Read current children and their codes in
  // one join instead of 200 parent queries plus one query per checkpoint. The
  // join also excludes stale runs, deleted shots and corrupt cross-episode rows.
  const children = rows.length ? all<Child>(`
    SELECT c.id,c.parent_pipeline_id,c.scope_shot_id,s.code shot_code,c.status,c.stage,c.active_job_id,
      c.state_json,c.error_json,c.message,c.updated_at
    FROM episode_shot_pipelines c JOIN episode_pipelines p ON p.id=c.parent_pipeline_id AND p.run_id=c.run_id
      AND p.episode_id=c.episode_id JOIN shots s ON s.id=c.scope_shot_id AND s.episode_id=p.episode_id
    WHERE p.id IN (${rows.map(() => "?").join(",")}) ORDER BY s.ord,c.id`, ...rows.map(row => row.id)) : [];
  const byParent = new Map<string, Child[]>();
  for (const child of children) { const list = byParent.get(child.parent_pipeline_id) ?? []; list.push(child); byParent.set(child.parent_pipeline_id, list); }
  const shotCheckpoints = rows.flatMap(row => (byParent.get(row.id) ?? [])
    .map(({ state_json, error_json, ...child }) => {
      const state = fromJson<{ dependencyWait?: { shotId: string; reason: string }; recoveryIssues?: Record<string, RecoveryIssue>;
        assetPreparationFailures?:Record<string,{code:string;message:string;recoveryKey?:string;retryable?:boolean;recoveryAttempts?:number;recoveredAt?:string}> }>(state_json, {});
      if(summary)for(const failure of Object.values(state.assetPreparationFailures??{})){
        const issue=failure.recoveryKey?state.recoveryIssues?.[failure.recoveryKey]:undefined;
        if(issue&&!failure.recoveredAt&&(failure.retryable===false||(failure.recoveryAttempts??0)>=3
          ||issue.code!==failure.code&&!isTransientTechnicalFailure(failure.code))){
          state.recoveryIssues![issue.key]={...issue,code:failure.code,message:shortMessage(failure.message,400),
            status:"needs_decision",category:"decision",action:"request-decision",nextCheckAt:undefined};
        }
      }
      return { id: child.id, shotId: child.scope_shot_id,
      shotCode: child.shot_code,
      episodeId: row.episode_id, runId: row.run_id, dramaTitle: row.title, episodeCode: row.code, parentStatus: row.status,
      status: child.status, stage: child.stage, activeJobId: child.active_job_id, message: child.message, updatedAt: child.updated_at,
      error: fromJson(error_json ?? "null", null),
      dependencyWait: state.dependencyWait, recoveryIssues: state.recoveryIssues,
    }; }));
  // Child issues are also mirrored into the parent for older consumers. Deduplicate
  // those exact issues, but retain parent-only assembly / render / delivery failures.
  const childIssueKeys = new Set(shotCheckpoints.flatMap(child => Object.values(child.recoveryIssues ?? {})
    .map(issue => `${child.episodeId}:${issue.runId}:${issue.key}`)));
  const issues = rows.flatMap(row => {
    const state = fromJson<{ recoveryIssues?: Record<string, RecoveryIssue> }>(row.state_json, {});
    return Object.values(state.recoveryIssues ?? {}).filter(issue => issue.runId === row.run_id && issue.status !== "resolved"
      && !childIssueKeys.has(`${row.episode_id}:${issue.runId}:${issue.key}`))
      .map(issue => ({ ...issue, episodeId: row.episode_id, dramaTitle: row.title, episodeCode: row.code,
        pipelineStatus: row.status, stage: row.stage }));
  }).concat(shotCheckpoints.flatMap(child => Object.values(child.recoveryIssues ?? {})
    .filter(issue => issue.runId === child.runId && issue.status !== "resolved")
    .map(issue => ({ ...issue, episodeId: child.episodeId, dramaTitle: child.dramaTitle, episodeCode: child.episodeCode,
      pipelineStatus: child.parentStatus, stage: child.stage, shotId: child.shotId, shotCode: child.shotCode }))));
  const events = all<{ kind: string; count: number }>(`SELECT x.kind,COUNT(*) count FROM automation_runtime_events x
    JOIN episodes e ON e.id=x.episode_id ${dramaId ? "WHERE e.drama_id=?" : ""} GROUP BY x.kind`, ...(dramaId ? [dramaId] : []));
  const recent = summary?[]:all<{ id: number; episode_id: string; run_id: string; target_id: string | null; kind: string; detail_json: string; created_at: string }>(`
    SELECT x.* FROM automation_runtime_events x JOIN episodes e ON e.id=x.episode_id
    ${dramaId ? "WHERE e.drama_id=?" : ""} ORDER BY x.id DESC LIMIT 30`, ...(dramaId ? [dramaId] : []));
  return { observedAt: new Date().toISOString(), countersSince: get<{ at: string | null }>("SELECT MIN(created_at) at FROM automation_runtime_events")?.at,
    counters: Object.fromEntries(events.map(event => [event.kind, event.count])), issues:summary?issues.map(issue=>({...issue,message:shortMessage(issue.message,400)})):issues,
    shotCheckpoints: summary?[]:shotCheckpoints.map(({ recoveryIssues, ...child }) => ({ ...child, recoveryIssues: Object.values(recoveryIssues ?? {}) })),
    recentEvents: recent.map(({ detail_json, ...event }) => ({ ...event, detail: fromJson(detail_json, {}) })),
    pipelines: summary?[]:rows.map(row => ({ episodeId: row.episode_id, runId: row.run_id, dramaTitle: row.title, episodeCode: row.code,
      status: row.status, stage: row.stage, message: row.message, updatedAt: row.updated_at })) };
}
