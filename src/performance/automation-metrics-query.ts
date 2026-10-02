/** Read-only statistics shared by synchronous diagnostics and the isolated read
 * worker. No application DB import, migrations, directories or business writes. */
export interface StatisticsReader {
  all<T>(sql: string, ...params: unknown[]): T[];
  get<T>(sql: string, ...params: unknown[]): T | undefined;
}

export function queryMediaProcessTimings(read: StatisticsReader, dramaId?: string, now = Date.now()) {
  const rows = read.all<{ phase: string; timingQuality: string; count: number; resourceWaitMs: number; startupMs: number; executionMs: number }>(`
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
  const legacy = read.get<{ count: number }>(`SELECT COUNT(*) count FROM media_work_runs w
    JOIN automation_run_observations r ON r.run_id=CASE WHEN json_valid(w.business_owner_json)
      THEN json_extract(w.business_owner_json,'$.runId') END
    WHERE NOT EXISTS(SELECT 1 FROM media_process_observations p WHERE p.work_id=w.id)
      ${dramaId ? "AND r.drama_id=?" : ""}`, ...(dramaId ? [dramaId] : []))!;
  return { version: 1, scope: "automation-owned-local-processes", processes, boundedProcesses,
    unmeasuredWorks: legacy.count, ...totals, phases: rows,
    timeBasis: "Process wall-time, not CPU time or episode duration. Parallel processes are summed once at the innermost work. Resource wait, startup and execution are disjoint. Missing legacy receipts are unmeasured; stale/crashed receipts stop at their last observation and are bounded, not exact." };
}

export type TargetTimeTotal = { level: string; category: string; ms: number };
export function queryTargetTimeTotals(read: StatisticsReader, dramaId?: string, state?: "closed" | "open"): TargetTimeTotal[] {
  return read.all<TargetTimeTotal>(`
    SELECT x.level,t.key category,SUM(MAX(0,t.value)) ms
    FROM automation_wait_observations x JOIN automation_run_observations r ON r.run_id=x.run_id
    JOIN json_each(CASE WHEN json_valid(x.totals_json) THEN x.totals_json ELSE '{}' END) t
    WHERE t.type IN ('integer','real') ${state ? `AND x.category${state === "closed" ? "=" : "<>"}'closed'` : ""}
      ${dramaId ? "AND r.drama_id=?" : ""} GROUP BY x.level,t.key`, ...(dramaId ? [dramaId] : []));
}

export function queryExecutionMetrics(read: StatisticsReader, dramaId?: string, now = Date.now(), closedHistory?: (dramaId?: string) => TargetTimeTotal[]) {
  const filter = dramaId ? "WHERE r.drama_id=?" : "", args = dramaId ? [dramaId] : [];
  const runs = read.all<{ coverage: string; status: string; delivered: number; count: number }>(`
    SELECT coverage,status,delivered,COUNT(*) count FROM automation_run_observations r ${filter} GROUP BY coverage,status,delivered`, ...args);
  const recoveries = read.all<{ category: string; status: string; resolution_evidence: string | null; count: number }>(`SELECT x.category,x.status,x.resolution_evidence,COUNT(*) count
    FROM automation_recovery_observations x JOIN automation_run_observations r ON r.run_id=x.run_id
    ${filter} GROUP BY x.category,x.status,x.resolution_evidence`, ...args);
  const manualControls = read.get("SELECT name FROM sqlite_master WHERE type='table' AND name='automation_runtime_events'")
    ? read.all<{ kind: string; count: number }>(`SELECT e.kind,COUNT(*) count FROM automation_runtime_events e
      JOIN automation_run_observations r ON r.run_id=e.run_id AND r.episode_id=e.episode_id
      WHERE e.kind IN ('manual-pause','manual-resume','manual-cancel') ${dramaId ? "AND r.drama_id=?" : ""}
      GROUP BY e.kind`, ...args) : [];
  const waits: Record<string, Record<string, number>> = { episode: {}, shot: {} };
  const interventions = read.all<{ action: string; outcome: string; count: number }>(`SELECT x.action,x.outcome,COUNT(*) count
    FROM automation_manual_interventions x JOIN automation_run_observations r ON r.run_id=x.run_id ${filter}
    GROUP BY x.action,x.outcome`, ...args);
  const completion = read.get<{ eligible: number; unattended: number; assisted: number; notDelivered: number }>(`
    SELECT COUNT(*) eligible,
      COALESCE(SUM(delivered=1 AND NOT EXISTS(SELECT 1 FROM automation_manual_interventions m WHERE m.run_id=r.run_id)),0) unattended,
      COALESCE(SUM(delivered=1 AND EXISTS(SELECT 1 FROM automation_manual_interventions m WHERE m.run_id=r.run_id)),0) assisted,
      COALESCE(SUM(delivered=0),0) notDelivered
    FROM automation_run_observations r WHERE coverage='from-start' AND observation_version>=2
      AND run_scope='production' AND execution_mode='end-to-end' AND finished_at IS NOT NULL ${dramaId ? "AND r.drama_id=?" : ""}`, ...args)!;
  const totals = closedHistory ? [...closedHistory(dramaId), ...queryTargetTimeTotals(read, dramaId, "open")]
    : queryTargetTimeTotals(read, dramaId);
  for (const row of totals) {
    const level = waits[row.level] ??= {}; level[row.category] = (level[row.category] ?? 0) + row.ms;
  }
  for (const row of read.all<{ level: string; category: string; ms: number }>(`
    SELECT x.level,x.category,SUM(MAX(0,?-COALESCE(CAST(unixepoch(x.since_at,'subsec')*1000 AS INTEGER),?))) ms
    FROM automation_run_observations r JOIN automation_wait_observations x ON x.run_id=r.run_id
    WHERE x.category<>'closed' ${dramaId ? "AND r.drama_id=?" : ""} GROUP BY x.level,x.category`, now, now, ...args)) {
    const total = waits[row.level] ??= {}; total[row.category] = (total[row.category] ?? 0) + row.ms;
  }
  return { version: 2, observedAt: new Date(now).toISOString(), runs, recoveries, manualControls, interventions, targetTimeMs: waits,
    completion, unattendedCompletionRate: completion.eligible ? completion.unattended / completion.eligible : null,
    mediaProcessTime: queryMediaProcessTimings(read, dramaId, now),
    coverage: "Version 2 from-start, ended end-to-end production runs only. Initial start excluded; human API handling attempts (including rejected/pending), not passive reads/callbacks, disqualify unattended delivery. Direct database edits and external uninstrumented writers are not covered. Historical/partial/staged/assembly-only/in-progress runs excluded.",
    timeBasis: "Observed category intervals, including service downtime. Shot times are summed target-time, not episode wall-time; episode and shot levels must not be added." };
}
