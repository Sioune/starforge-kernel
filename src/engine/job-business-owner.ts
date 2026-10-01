import { AsyncLocalStorage } from "node:async_hooks";
import { fromJson, get } from "../db.ts";
import { shotResumeScopeAllows } from "./shot-resume-scope.ts";

export type JobBusinessOwner = { pipelineId: string; runId: string; shotNodeId?: string };
export type JobOwnerDisposition = "runnable" | "waiting" | "cancelled";
const context = new AsyncLocalStorage<JobBusinessOwner | undefined>();
export const currentJobBusinessOwner = () => context.getStore();
export function withJobBusinessOwner<T>(owner: JobBusinessOwner | undefined, work: () => T): T { return context.run(owner, work); }

/** Missing ownership is a manual/legacy job, never implicitly attached to the current run. */
export function jobBusinessOwnerDisposition(owner: unknown, target?: { type: string; id: string }): JobOwnerDisposition {
  if (owner === undefined || owner === null) return "runnable";
  if (!owner || typeof owner !== "object") return "cancelled";
  const { pipelineId, runId, shotNodeId } = owner as Partial<JobBusinessOwner>;
  if (typeof pipelineId !== "string" || !pipelineId || typeof runId !== "string" || !runId) return "cancelled";
  const parent = get<{ run_id: string; status: string; state_json: string }>("SELECT run_id,status,state_json FROM episode_pipelines WHERE id=?", pipelineId);
  let disposition: JobOwnerDisposition = !parent || parent.run_id !== runId || ["cancelled", "completed"].includes(parent.status)
    ? "cancelled" : parent.status === "running" ? "runnable" : "waiting";
  if (disposition === "runnable" && shotNodeId) {
    const table = get("SELECT name FROM sqlite_master WHERE type='table' AND name='episode_shot_pipelines'");
    const child = table ? get<{ status: string }>(`SELECT status FROM episode_shot_pipelines
      WHERE id=? AND parent_pipeline_id=? AND run_id=?`, shotNodeId, pipelineId, runId) : undefined;
    disposition = !child || ["cancelled", "completed"].includes(child.status) ? "cancelled"
      : child.status === "running" ? "runnable" : "waiting";
    if (disposition === "runnable" && !shotResumeScopeAllows(fromJson(parent!.state_json, {}), runId, shotNodeId)) disposition = "waiting";
  }
  // Assets are shared dependencies, but a cancelled episode alone does not authorize more work.
  // Another genuinely running referencing episode may keep its already-created asset job alive.
  if (disposition !== "runnable" && target?.type === "asset-item" && get(`SELECT p.id FROM episode_pipelines p
    JOIN shots s ON s.episode_id=p.episode_id JOIN shot_asset_refs r ON r.shot_id=s.id
    WHERE p.status='running' AND p.id<>? AND r.item_id=? LIMIT 1`, pipelineId, target.id)) return "runnable";
  return disposition;
}
