import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { all, fromJson, get, run } from "../db.ts";
import { queryMediaProcessTimings } from "../performance/automation-metrics-query.ts";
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
  return queryMediaProcessTimings({ all, get }, dramaId, now);
}
