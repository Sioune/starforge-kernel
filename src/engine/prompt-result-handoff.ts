import { createHash } from "node:crypto";
import { all, get, fromJson } from "../db.ts";
import { getJobExecution } from "./runner.ts";
import { jobBusinessOwnerDisposition } from "./job-business-owner.ts";
import { readResultReceipt } from "./result-receipts.ts";
import { prepareShotPromptRequest } from "../shots/prompt-writer.ts";

/** A result command may continue the original writer, never an older candidate
 * superseded by a later request (including a failed or cancelled request). */
export function currentPromptResult(jobId: string): boolean {
  const stored = getJobExecution(jobId);
  if (!stored || stored.job.targetType !== "shot") return false;
  const options = stored.request.options ?? {}, target = options.promptTarget;
  if (target !== "keyframe" && target !== "video") return false;
  if (get(`SELECT id FROM jobs WHERE target_id=? AND target_type='shot' AND capability='text'
    AND CASE WHEN json_valid(input_json) THEN json_extract(input_json,'$.options.promptTarget') END=?
    AND CASE WHEN json_valid(input_json) THEN json_extract(input_json,'$.options.videoPromptAuditParentJobId') IS NULL ELSE 0 END
    AND (created_at>? OR (created_at=? AND rowid>(SELECT rowid FROM jobs WHERE id=?))) LIMIT 1`,
    stored.job.targetId, target, stored.job.createdAt, stored.job.createdAt, jobId)) return false;
  if (jobBusinessOwnerDisposition(options.pipelineOwner) !== "runnable") return false;
  const prepared = prepareShotPromptRequest(stored.job.targetId, target, {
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
  let cursor: { created_at: string; row: number } | undefined;
  let busy = false;
  return {
    async tick() {
      if (busy) return;
      busy = true;
      try {
        const page = (after?: typeof cursor) => all<{ id: string; target_id: string; created_at: string; row: number;
          output_json: string; response_json: string | null }>(
          `SELECT j.id,j.target_id,j.created_at,j.rowid AS row,j.output_json,r.response_json FROM jobs j
            LEFT JOIN job_result_receipts r ON r.job_id=j.id WHERE j.target_type='shot' AND j.capability='text'
            AND j.status='succeeded' AND CASE WHEN json_valid(j.input_json)
              THEN json_extract(j.input_json,'$.options.promptTarget') IN ('keyframe','video')
                AND json_extract(j.input_json,'$.options.remediationCycleId') IS NULL
                AND json_extract(j.input_json,'$.options.videoPromptAuditParentJobId') IS NULL ELSE 0 END
            ${after ? "AND (j.created_at<? OR (j.created_at=? AND j.rowid<?))" : ""}
            ORDER BY j.created_at DESC,j.rowid DESC LIMIT 50`,
          ...(after ? [after.created_at, after.created_at, after.row] : []));
        // Always admit new completions on the next tick, even while sweeping
        // a long history after restart.
        const fresh = page(), history = cursor ? page(cursor) : fresh;
        cursor = history.length === 50 ? history.at(-1) : undefined;
        for (const row of new Map([...fresh, ...history].map(row => [row.id, row])).values()) {
          const completed = fromJson<{ status?: string; job?: { output?: unknown } }>(row.response_json, {});
          // A later shot edit invalidates a read receipt, but does not undo an
          // already completed handoff. An explicit audit retry changes output
          // metadata and can therefore still continue through this worker.
          if (["succeeded", "failed", "cancelled"].includes(completed.status ?? "")
            && JSON.stringify(completed.job?.output ?? null) === row.output_json) continue;
          const receipt = readResultReceipt(row.id);
          if (receipt && ["succeeded", "failed", "cancelled"].includes(String(receipt.status))) continue;
          if (!currentPromptResult(row.id)) continue;
          await processResult(row.target_id, row.id);
        }
      } finally { busy = false; }
    },
  };
}
