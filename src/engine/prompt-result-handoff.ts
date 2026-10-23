import { createHash } from "node:crypto";
import { all, get, fromJson, db } from "../db.ts";
import { jobBusinessOwnerDisposition } from "./job-business-owner.ts";
import { readResultReceipt } from "./result-receipts.ts";
import { prepareShotPromptRequest } from "../shots/prompt-writer.ts";
import { createRecoveryRecheck, recoveryInputVersion } from "../performance/recovery-recheck.ts";
import { PROMPT_HANDOFF_PREDICATE } from "../performance/prompt-handoff-index.ts";

/** A result command may continue the original writer, never an older candidate
 * superseded by a later request (including a failed or cancelled request). */
export function currentPromptResult(jobId: string): boolean {
  const stored = get<{ target_type: string; target_id: string; input_json: string; created_at: string }>(
    "SELECT target_type,target_id,input_json,created_at FROM jobs WHERE id=?", jobId);
  if (!stored || stored.target_type !== "shot") return false;
  const options = fromJson<{ options?: Record<string, unknown> }>(stored.input_json, {}).options ?? {}, target = options.promptTarget;
  if (target !== "keyframe" && target !== "video") return false;
  // Reject archival manual work before querying its often lengthy retry history.
  if (options.autoResultHandoff !== true && !options.pipelineOwner && !get(`SELECT p.id FROM episode_pipelines p
    JOIN shots s ON s.episode_id=p.episode_id WHERE s.id=? AND p.status IN ('running','attention')
    AND p.started_at IS NOT NULL AND p.started_at<=?`, stored.target_id, stored.created_at)) return false;
  if (get(`SELECT id FROM jobs WHERE target_id=? AND target_type='shot' AND capability='text'
    AND CASE WHEN json_valid(input_json) THEN json_extract(input_json,'$.options.promptTarget') END=?
    AND CASE WHEN json_valid(input_json) THEN json_extract(input_json,'$.options.videoPromptAuditParentJobId') IS NULL ELSE 0 END
    AND (created_at>? OR (created_at=? AND rowid>(SELECT rowid FROM jobs WHERE id=?))) LIMIT 1`,
    stored.target_id, target, stored.created_at, stored.created_at, jobId)) return false;
  if (jobBusinessOwnerDisposition(options.pipelineOwner) !== "runnable") return false;
  const prepared = prepareShotPromptRequest(stored.target_id, target, {
    videoModel: typeof options.videoPromptModel === "string" ? options.videoPromptModel : undefined,
    videoProfileId: typeof options.videoProfileId === "string" ? options.videoProfileId : undefined,
    reviewFeedback: typeof options.videoPromptReviewFeedback === "string" ? options.videoPromptReviewFeedback : undefined,
  });
  if (!prepared.ok) return false;
  const request = prepared.request;
  const revision = createHash("sha256").update(JSON.stringify({ target, prompt: request.prompt,
    systemPrompt: request.systemPrompt, videoModel: request.videoModel,
    videoProfileId: options.videoProfileId ?? "" })).digest("hex").slice(0, 16);
  return options.promptRevision === revision;
}

/** Keyset paging bounds each scheduler turn without abandoning older results
 * after a service restart. Receipts keep completed commands durable. */
export function createPromptResultHandoff(processResult: (shotId: string, jobId: string) => Promise<void>) {
  const batchSize = 10;
  const recheck = createRecoveryRecheck();
  let cursor: { completed_at: string; id: string } | undefined;
  let busy = false;
  return {
    async tick() {
      if (busy) return;
      const version = recoveryInputVersion(db);
      if (!cursor && !recheck.needed("sweep", version)) return;
      busy = true;
      try {
        const page = (after?: typeof cursor) => all<{ id: string; target_id: string; completed_at: string;
          output_json: string; response_json: string | null }>(
          `SELECT j.id,j.target_id,COALESCE(j.finished_at,j.created_at) AS completed_at,j.output_json,r.response_json FROM jobs j INDEXED BY idx_jobs_auto_prompt_handoff
            LEFT JOIN job_result_receipts r ON r.job_id=j.id WHERE ${PROMPT_HANDOFF_PREDICATE} AND CASE WHEN json_valid(j.input_json)
              THEN json_extract(j.input_json,'$.options.promptTarget') IN ('keyframe','video')
                AND json_extract(j.input_json,'$.options.remediationCycleId') IS NULL
                AND json_extract(j.input_json,'$.options.videoPromptAuditParentJobId') IS NULL ELSE 0 END
            ${after ? "AND (COALESCE(j.finished_at,j.created_at)<? OR (COALESCE(j.finished_at,j.created_at)=? AND j.id<?))" : ""}
            ORDER BY COALESCE(j.finished_at,j.created_at) DESC,j.id DESC LIMIT ?`,
          ...(after ? [after.completed_at, after.completed_at, after.id, batchSize] : [batchSize]));
        // Always admit new completions on the next tick, even while sweeping
        // a long history after restart.
        const fresh = page(), history = cursor ? page(cursor) : fresh;
        cursor = history.length === batchSize ? history.at(-1) : undefined;
        for (const row of new Map([...fresh, ...history].map(row => [row.id, row])).values()) {
          if (!recheck.needed(row.id, version)) continue;
          const completed = fromJson<{ status?: string; job?: { output?: unknown } }>(row.response_json, {});
          // A later shot edit invalidates a read receipt, but does not undo an
          // already completed handoff. An explicit audit retry changes output
          // metadata and can therefore still continue through this worker.
          if (["succeeded", "failed", "cancelled"].includes(completed.status ?? "")
            && JSON.stringify(completed.job?.output ?? null) === row.output_json) continue;
          if (!currentPromptResult(row.id)) {
            recheck.settled(row.id, version, recoveryInputVersion(db));
            continue;
          }
          const receipt = readResultReceipt(row.id);
          if (receipt && ["succeeded", "failed", "cancelled"].includes(String(receipt.status))) continue;
          await processResult(row.target_id, row.id);
        }
        if (!cursor) recheck.settled("sweep", version, recoveryInputVersion(db));
      } finally { busy = false; }
    },
  };
}
