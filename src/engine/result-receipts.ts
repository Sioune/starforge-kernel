import { createHash } from "node:crypto";
import { db, get, all, run, toJson, fromJson } from "../db.ts";

// Result advancement is a command. GET reads this receipt and never creates retries,
// approves designs, edits prompts, mounts assets or invokes a model.
db.exec(`CREATE TABLE IF NOT EXISTS job_result_receipts (
  job_id TEXT PRIMARY KEY, version TEXT NOT NULL, response_json TEXT NOT NULL, updated_at TEXT NOT NULL
);`);
const active = new Map<string, Promise<Response>>();
export function resultReceiptVersion(jobId: string): string {
  const job = get<{ status: string; output_json: string | null; error_json: string | null; target_type: string; target_id: string }>(
    "SELECT status,output_json,error_json,target_type,target_id FROM jobs WHERE id=?", jobId);
  const target = job?.target_type === "shot"
    ? get("SELECT updated_at,spec_json FROM shots WHERE id=?", job.target_id)
    : job?.target_type === "asset-item" ? get("SELECT updated_at,spec_json FROM asset_items WHERE id=?", job.target_id)
    : job?.target_type === "episode" ? {
      episode: get("SELECT updated_at,code,title,source_script,synopsis,duration_ms FROM episodes WHERE id=?", job.target_id),
      shots: all("SELECT id,updated_at,prompt,spec_json FROM shots WHERE episode_id=? ORDER BY id", job.target_id),
      // Mounting plans reference the shared project library; changes there also invalidate a result receipt.
      library: all(`SELECT a.id,a.updated_at FROM asset_items a JOIN episodes e ON e.drama_id=a.drama_id
        WHERE e.id=? ORDER BY a.id`, job.target_id),
    } : null;
  return createHash("sha256").update(toJson([job, target])).digest("hex");
}
export function readResultReceipt(jobId: string): Record<string, unknown> | undefined {
  const row = get<{ version: string; response_json: string }>("SELECT version,response_json FROM job_result_receipts WHERE job_id=?", jobId);
  return row?.version === resultReceiptVersion(jobId) ? fromJson(row.response_json, {}) : undefined;
}
export async function reconcileResultOnce(jobId: string, work: () => Promise<Response>): Promise<Response> {
  const pending = active.get(jobId);
  if (pending) return (await pending).clone();
  const startedVersion = resultReceiptVersion(jobId);
  const task = Promise.resolve().then(work).then(async (response) => {
    if (response.ok) {
      const result = await response.clone().json();
      // Never stamp an old response with a newer target version. Commands which
      // themselves modify the target conservatively require fresh reconciliation.
      if (startedVersion !== resultReceiptVersion(jobId)) return response;
      run(`INSERT INTO job_result_receipts(job_id,version,response_json,updated_at) VALUES (?,?,?,?)
        ON CONFLICT(job_id) DO UPDATE SET version=excluded.version,response_json=excluded.response_json,updated_at=excluded.updated_at`,
      jobId, startedVersion, toJson(result), new Date().toISOString());
    }
    return response;
  }).finally(() => { active.delete(jobId); });
  active.set(jobId, task);
  return (await task).clone();
}
