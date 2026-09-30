import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { all, fromJson, get, run } from "../db.ts";
import type { MediaProcessTiming } from "./media-context.ts";

/** No command line, prompt, file path or credential is persisted. A process
 * belongs only to its innermost work receipt, even when parents also hold PIDs. */
export function beginMediaProcessTiming(workId: string, ownerToken: string,
  executable: string, units: number, clock: () => number = Date.now): MediaProcessTiming {
  const work = get<{ business_owner_json: string | null }>(
    "SELECT business_owner_json FROM media_work_runs WHERE id=? AND owner_token=? AND status='running'", workId, ownerToken);
  if (!work) throw new Error("媒体执行回执已失效，不能登记新进程");
  const owner = fromJson<{ runId?: string }>(work.business_owner_json, {});
  const id = randomUUID(), queuedAt = clock();
  let acquiredAt: number | undefined, startedAt: number | undefined, finished = false;
  const kind = basename(executable).replace(/\.exe$/iu, "").replace(/[^\p{L}\p{N}_.-]/gu, "_").slice(0, 64);
  run(`INSERT INTO media_process_observations(id,work_id,owner_token,run_id,executable_kind,resource_units,phase,queued_at_ms)
    VALUES(?,?,?,?,?,?,'waiting-resource',?)`, id, workId, ownerToken, owner.runId ?? null, kind, units, queuedAt);
  const current = `EXISTS(SELECT 1 FROM media_work_runs w WHERE w.id=work_id AND w.owner_token=? AND w.status='running')`;
  const timestamp = () => Math.max(queuedAt, acquiredAt ?? 0, startedAt ?? 0, clock());
  return {
    acquired() {
      if (finished || acquiredAt !== undefined) return;
      acquiredAt = timestamp();
      run(`UPDATE media_process_observations SET phase='starting-process',acquired_at_ms=?
        WHERE id=? AND phase='waiting-resource' AND ${current}`, acquiredAt, id, ownerToken);
    },
    started() {
      if (finished || startedAt !== undefined || acquiredAt === undefined) return;
      startedAt = timestamp();
      run(`UPDATE media_process_observations SET phase='executing',started_at_ms=?
        WHERE id=? AND phase='starting-process' AND ${current}`, startedAt, id, ownerToken);
    },
    finished(status) {
      if (finished) return;
      finished = true;
      run(`UPDATE media_process_observations SET phase=?,finished_at_ms=?
        WHERE id=? AND finished_at_ms IS NULL AND ${current}`, status, timestamp(), id, ownerToken);
    },
  };
}

/** A confirmed dead owner is not proof of its exact process exit time. Stop at
 * the last observed heartbeat, explicitly bounded; never count service downtime. */
export function interruptMediaProcessTimings(workId: string, heartbeatAt: string): void {
  const at = Date.parse(heartbeatAt);
  run(`UPDATE media_process_observations SET phase='interrupted',timing_quality='bounded',
    finished_at_ms=MAX(queued_at_ms,COALESCE(started_at_ms,acquired_at_ms,queued_at_ms),?)
    WHERE work_id=? AND finished_at_ms IS NULL`, Number.isFinite(at) ? at : 0, workId);
}

export function mediaProcessTimingSnapshot(dramaId?: string, now = Date.now()) {
  const rows = all<{ phase: string; timingQuality: string; count: number; resourceWaitMs: number; startupMs: number; executionMs: number }>(`
    WITH receipts AS (
      SELECT p.*,w.status work_status,w.owner_token work_owner,
        CASE WHEN w.owner_token=p.owner_token THEN COALESCE(CAST(unixepoch(w.heartbeat_at,'subsec')*1000 AS INTEGER),0)
          ELSE COALESCE(p.started_at_ms,p.acquired_at_ms,p.queued_at_ms) END observed_ms
      FROM automation_run_observations r JOIN media_process_observations p ON p.run_id=r.run_id
      JOIN media_work_runs w ON w.id=p.work_id ${dramaId ? "WHERE r.drama_id=?" : ""}
    ), scoped AS (
      SELECT *,CASE WHEN finished_at_ms IS NOT NULL THEN finished_at_ms
        WHEN work_status<>'running' OR work_owner<>owner_token OR ?-observed_ms>10000
        THEN MAX(queued_at_ms,COALESCE(started_at_ms,acquired_at_ms,queued_at_ms),observed_ms)
        ELSE MAX(queued_at_ms,COALESCE(started_at_ms,acquired_at_ms,queued_at_ms),?) END through_ms,
        CASE WHEN finished_at_ms IS NULL AND (work_status<>'running' OR work_owner<>owner_token OR ?-observed_ms>10000)
          THEN 'bounded' ELSE timing_quality END quality FROM receipts
    ) SELECT phase,quality timingQuality,COUNT(*) count,
      SUM(MAX(0,COALESCE(acquired_at_ms,through_ms)-queued_at_ms)) resourceWaitMs,
      SUM(CASE WHEN acquired_at_ms IS NULL THEN 0 ELSE MAX(0,COALESCE(started_at_ms,through_ms)-acquired_at_ms) END) startupMs,
      SUM(CASE WHEN started_at_ms IS NULL THEN 0 ELSE MAX(0,through_ms-started_at_ms) END) executionMs
    FROM scoped GROUP BY phase,quality`, ...(dramaId ? [dramaId] : []), now, now, now);
  const totals = { resourceWaitMs: 0, startupMs: 0, executionMs: 0 };
  let processes = 0, boundedProcesses = 0;
  for (const row of rows) {
    processes += row.count; if (row.timingQuality === "bounded") boundedProcesses += row.count;
    totals.resourceWaitMs += row.resourceWaitMs; totals.startupMs += row.startupMs; totals.executionMs += row.executionMs;
  }
  // Legacy works deliberately have no process receipts. Do not infer their queue
  // or execution duration from the logical task's started/finished timestamps.
  const legacy = get<{ count: number }>(`SELECT COUNT(*) count FROM media_work_runs w
    JOIN automation_run_observations r ON r.run_id=CASE WHEN json_valid(w.business_owner_json)
      THEN json_extract(w.business_owner_json,'$.runId') END
    WHERE NOT EXISTS(SELECT 1 FROM media_process_observations p WHERE p.work_id=w.id)
      ${dramaId ? "AND r.drama_id=?" : ""}`, ...(dramaId ? [dramaId] : []))!;
  return { version: 1, scope: "automation-owned-local-processes", processes, boundedProcesses,
    unmeasuredWorks: legacy.count, ...totals, phases: rows,
    timeBasis: "Process wall-time, not CPU time or episode duration. Parallel processes are summed once at the innermost work. Resource wait, startup and execution are disjoint. Missing legacy receipts are unmeasured; stale/crashed receipts stop at their last observation and are bounded, not exact." };
}
