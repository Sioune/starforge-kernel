import { all, get, nowIso, run, toJson } from "../db.ts";
import { currentJobBusinessOwner, jobBusinessOwnerDisposition, withJobBusinessOwner, type JobBusinessOwner } from "../engine/job-business-owner.ts";
import { withMediaWork } from "./media-work.ts";

export type OwnedMediaQueue = "assembly-render" | "subtitle-render" | "recap-render";
const queues = {
  "assembly-render": { table: "assembly_renders", target: "assembly_id" },
  "subtitle-render": { table: "assembly_subtitle_tracks", target: "assembly_id" },
  "recap-render": { table: "assembly_recaps", target: "id" },
} as const;
type OwnedRow = { id: string; status: string; business_owner_json: string | null; started_at: string | null; error_json: string | null };
function parseOwner(value: string | null): unknown {
  if (value === null) return undefined; // Manual/legacy is independent, never inferred from current episode.
  try { return JSON.parse(value) ?? false; } catch { return false; }
}
function stopped(code: string) {
  return Object.assign(new Error(code === "MEDIA_WORK_PAUSED" ? "所属流水线已暂停，保留原媒体任务等待续跑" : "所属流水线已取消或更换运行代次，禁止旧媒体执行继续"), { code });
}
export function captureMediaQueueOwner(): string | null {
  const owner = currentJobBusinessOwner(), disposition = jobBusinessOwnerDisposition(owner);
  if (disposition !== "runnable") throw stopped(disposition === "waiting" ? "MEDIA_WORK_PAUSED" : "MEDIA_WORK_CANCELLED");
  return owner ? toJson(owner) : null;
}

/** A queue crosses an async/background boundary; restore only its persisted creator. */
export function withQueuedMediaWork<T>(kind: OwnedMediaQueue, id: string, targetId: string, inputVersion: string,
  work: (progress: (phase: string, progress?: number) => void) => Promise<T>): Promise<T> {
  const { table } = queues[kind];
  const row = get<OwnedRow>(`SELECT id,status,business_owner_json,started_at,error_json FROM ${table} WHERE id=?`, id);
  const owner = parseOwner(row?.business_owner_json ?? null);
  if (!row || jobBusinessOwnerDisposition(owner) !== "runnable")
    return Promise.reject(stopped(jobBusinessOwnerDisposition(owner) === "waiting" ? "MEDIA_WORK_PAUSED" : "MEDIA_WORK_CANCELLED"));
  return withJobBusinessOwner(owner as JobBusinessOwner | undefined, () => withMediaWork(kind, targetId,
    toJson([id, inputVersion, row.business_owner_json]), work, () => {
      const current = get<OwnedRow>(`SELECT id,status,business_owner_json,started_at,error_json FROM ${table} WHERE id=?`, id);
      if (!current || current.business_owner_json !== row.business_owner_json || !["queued", "running", "succeeded"].includes(current.status))
        throw Object.assign(new Error("媒体任务已撤销、替换或改变归属，禁止旧执行回写"), { code: "MEDIA_WORK_SUPERSEDED" });
    }));
}

function writeControl(kind: OwnedMediaQueue, row: OwnedRow, status: "queued" | "paused" | "cancelled", runningAttempt?: string): number {
  const { table, target } = queues[kind];
  const code = status === "paused" ? "MEDIA_WORK_PAUSED" : "MEDIA_WORK_CANCELLED";
  return Number(run(`UPDATE ${table} SET status=?,started_at=NULL,progress=0,error_json=?,finished_at=?
    WHERE id=? AND status=? AND business_owner_json IS ?
      ${runningAttempt === undefined ? "" : "AND started_at=?"}
      AND NOT EXISTS (SELECT 1 FROM media_work_runs m WHERE m.kind=? AND m.target_id=${table}.${target} AND m.status='running')`,
    status, status === "queued" ? null : toJson({ code, message: stopped(code).message }), status === "cancelled" ? nowIso() : null,
    row.id, row.status, row.business_owner_json, ...(runningAttempt === undefined ? [] : [runningAttempt]), kind).changes);
}

/** Background/explicit control only: status GETs must not call this reconciler. */
export function reconcileMediaQueueOwners(kind?: OwnedMediaQueue, pipelineId?: string): number {
  let changed = 0;
  for (const queue of kind ? [kind] : Object.keys(queues) as OwnedMediaQueue[]) {
    const { table } = queues[queue];
    const fields = "q.id,q.status,q.business_owner_json,q.started_at,q.error_json";
    const ownerId = "CASE WHEN json_valid(q.business_owner_json) THEN json_extract(q.business_owner_json,'$.pipelineId') END";
    // Historical cancelled work is revisited only through a live parent, using the owner index.
    // Never parse every historical render/config/cue payload on the background timer.
    const rows = pipelineId
      ? all<OwnedRow>(`SELECT ${fields} FROM ${table} q WHERE q.business_owner_json IS NOT NULL
          AND ${ownerId}=? AND q.status IN ('queued','running','paused','cancelled')`, pipelineId)
      : all<OwnedRow>(`SELECT ${fields} FROM ${table} q WHERE q.business_owner_json IS NOT NULL
          AND q.status IN ('queued','running','paused')
        UNION ALL SELECT ${fields} FROM episode_pipelines p CROSS JOIN ${table} q
          WHERE p.status='running' AND q.business_owner_json IS NOT NULL
          AND ${ownerId}=p.id AND q.status='cancelled'
          AND CASE WHEN json_valid(q.business_owner_json) THEN json_extract(q.business_owner_json,'$.runId') END=p.run_id`);
    for (const row of rows) {
      const disposition = jobBusinessOwnerDisposition(parseOwner(row.business_owner_json));
      if (disposition === "runnable") {
        if (["paused", "cancelled"].includes(row.status)) {
          let code = ""; try { code = JSON.parse(row.error_json ?? "{}").code; } catch { /* unrelated errors must not be revived */ }
          if (["MEDIA_WORK_PAUSED", "MEDIA_WORK_CANCELLED"].includes(code)) changed += writeControl(queue, row, "queued");
        }
      } else {
        const status = disposition === "waiting" ? "paused" : "cancelled";
        if (row.status !== status) changed += writeControl(queue, row, status);
      }
    }
  }
  return changed;
}

/** The process has exited before this is called; pause is not a failed render/retry. */
export function settleMediaQueueControl(kind: OwnedMediaQueue, id: string, startedAt: string, error: unknown): "queued" | "paused" | "cancelled" | undefined {
  const row = get<OwnedRow>(`SELECT id,status,business_owner_json,started_at,error_json FROM ${queues[kind].table} WHERE id=?`, id);
  if (!row?.business_owner_json || !["queued", "running"].includes(row.status)) return undefined;
  const disposition = jobBusinessOwnerDisposition(parseOwner(row.business_owner_json));
  const code = (error as { code?: string })?.code ?? "";
  if (disposition === "runnable" && !/^(MEDIA_WORK_(PAUSED|CANCELLED)|PROCESS_CANCELLED)$/u.test(code)) return undefined;
  const status = disposition === "waiting" ? "paused" : disposition === "cancelled" ? "cancelled" : "queued";
  return writeControl(kind, row, status, row.status === "running" ? startedAt : undefined) ? status : undefined;
}
