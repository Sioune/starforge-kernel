import { createHash } from "node:crypto";
import type { WorkerRequest } from "../providers/types.ts";

/** A handoff after manual generation, never an execution owner or extra budget. */
export type ManualKeyframeContinuationContext = {
  pipelineId: string;
  runId: string;
  checkpointId: string;
  shotId: string;
  roundId: string;
  sourceSignature: string;
  blockedAt: string;
  originalErrorCode: string;
  preferredAssetId: string | null;
};
export type ManualKeyframeContinuationReceipt = ManualKeyframeContinuationContext & {
  jobId: string;
  requestSignature: string;
};

/** A manual image authorizes its own review, independently of pipeline resume scope. */
export type ManualKeyframeQcContext = {
  shotId: string;
  sourceSignature: string;
  profileId: string;
  pipelineId?: string;
  runId?: string;
  preferredAssetId: string | null;
};
export type ManualKeyframeQcReceipt = ManualKeyframeQcContext & { jobId: string; requestSignature: string };

// A successful new receipt insertion invalidates search bounds only. This is
// process-local bookkeeping, never cached business/QC authorization.
let receiptInsertionRevision = 0;
export function noteManualKeyframeQcReceiptInserted(): void { receiptInsertionRevision++; }
export function manualKeyframeQcReceiptRevision(): number { return receiptInsertionRevision; }

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => [key, canonical(entry)]));
  return value;
}

/** Sign the final stored request, including submitted drafts and first-frame locks. */
export function manualKeyframeRequestSignature(request: WorkerRequest): string {
  const options = { ...request.options };
  delete options.manualKeyframeContinuation;
  delete options.manualKeyframeQc;
  return createHash("sha256").update(JSON.stringify(canonical({ ...request, options }))).digest("hex");
}
