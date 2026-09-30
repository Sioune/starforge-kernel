import { all, fromJson, get } from "../db.ts";
import { codexConfigurationError } from "../providers/codex-output-schema.ts";
import { isTransientTechnicalFailure } from "./recovery-policy.ts";

export type LegacyReplanReceipt = {
  jobId: string; inputSignature: string; attemptNumber: number; contentAttemptsAfter: number;
  error: { code: string; message: string; retryable?: boolean };
};

export function hasInFlightKeyframeWork(shotId: string): boolean {
  if (get("SELECT id FROM jobs WHERE target_type='shot' AND target_id=? AND status IN ('queued','running') LIMIT 1", shotId)
    || get("SELECT asset_id FROM keyframe_image_qc WHERE shot_id=? AND status='running' LIMIT 1", shotId)) return true;
  return Boolean(get("SELECT name FROM sqlite_master WHERE type='table' AND name='durable_text_invocations'")
    && get(`SELECT id FROM durable_text_invocations WHERE (status IN ('queued','running')
      OR (status='cancelled' AND process_id IS NOT NULL AND adapter_settled_at IS NULL)) AND json_valid(scope_json)
      AND json_extract(scope_json,'$.targetType')='shot' AND json_extract(scope_json,'$.targetId')=? LIMIT 1`, shotId));
}

/** Only an explicit resume may reconnect this lost TEXT checkpoint. This is evidence
 * discovery, not a migration at startup, a quality approval, or a provider switch. */
export function legacyKeyframeReplanReceipt(input: {
  pipelineId: string; shotNodeId?: string; runId: string; shotId: string;
  status: string; stage: string; activeJobId: string | null; profileId: string;
  currentSignature: string; blockSignature?: string;
  attempts?: { inputSignature: string; attempts: number; lastError?: string };
  hasRemediation: boolean; hasRecoveryRecord: boolean;
}): LegacyReplanReceipt | undefined {
  const count = input.attempts?.attempts;
  if (input.status !== "attention" || input.stage !== "generate-keyframes" || input.activeJobId
    || input.hasRemediation || input.hasRecoveryRecord || !Number.isSafeInteger(count) || !count || count > 2
    || input.attempts?.inputSignature !== input.currentSignature || input.blockSignature !== input.currentSignature) return;
  if (hasInFlightKeyframeWork(input.shotId)) return;
  const jobs = all<{ id: string; profile_id: string; status: string; input_json: string; output_json: string | null;
    error_json: string | null; created_at: string; finished_at: string | null }>(
    "SELECT id,profile_id,status,input_json,output_json,error_json,created_at,finished_at FROM jobs WHERE capability='text' AND target_type='shot' AND target_id=? ORDER BY created_at,rowid", input.shotId);
  const prefix = `keyframe-strategy:${input.runId}:${input.shotId}:`;
  const numbered = new Map<number, typeof jobs>();
  for (const job of jobs) {
    const request = fromJson<{ options?: { taskRole?: string; promptTarget?: string; autoApplyPrompt?: boolean;
      idempotencyKey?: string; pipelineOwner?: { pipelineId?: string; runId?: string; shotNodeId?: string } } }>(job.input_json, {});
    const options = request.options, owner = options?.pipelineOwner, key = options?.idempotencyKey;
    if (options?.taskRole !== "keyframe-prompt-writing" || !key?.startsWith(prefix)) continue;
    // An unowned/foreign receipt using this run's key makes the accounting ambiguous.
    if (owner?.pipelineId !== input.pipelineId || owner.runId !== input.runId
      || owner.shotNodeId !== input.shotNodeId || options.promptTarget !== "keyframe" || options.autoApplyPrompt !== false) return;
    const suffix = key.slice(prefix.length), separator = suffix.lastIndexOf(":");
    const signature = suffix.slice(0, separator), number = Number(suffix.slice(separator + 1));
    if (separator < 0 || !/^[a-f0-9]{64}$/u.test(signature) || !Number.isSafeInteger(number) || number < 1 || number > count
      || suffix !== `${signature}:${number}`) return;
    if (number === count && signature !== input.currentSignature) return;
    numbered.set(number, [...(numbered.get(number) ?? []), job]);
  }
  for (let number = 1; number <= count; number++) {
    const receipts = numbered.get(number);
    if (receipts?.length !== 1) return; // Missing or duplicate attempts cannot justify a refund.
    if (number < count && (receipts[0]!.status !== "succeeded"
      || !fromJson<{ text?: string }>(receipts[0]!.output_json ?? "{}", {}).text?.trim())) return;
  }
  const failed = numbered.get(count)![0]!;
  const error = fromJson<{ code?: string; message?: string; retryable?: boolean }>(failed.error_json ?? "{}", {});
  if (failed.status !== "failed" || !failed.finished_at || failed.profile_id !== input.profileId
    || (failed.output_json !== null && failed.output_json.trim() !== "" && failed.output_json.trim() !== "null")
    || !error.code || !error.message || error.message !== input.attempts!.lastError) return;
  if (jobs.some(job => {
    if (job.created_at <= failed.finished_at!) return false;
    const request = fromJson<{ options?: { taskRole?: string; pipelineOwner?: { pipelineId?: string; runId?: string } } }>(job.input_json, {});
    return request.options?.pipelineOwner?.pipelineId === input.pipelineId
      && request.options.pipelineOwner.runId === input.runId
      && ["keyframe-prompt-writing", "keyframe-strategy-audit"].includes(request.options.taskRole ?? "");
  })) return; // Do not attach an old failure over a newer actual computation.
  // Old configuration failures omitted retryable. Only these exact diagnosed runtime
  // errors, or an explicit transient error, prove no creative result was produced.
  const configuration = codexConfigurationError(error.message);
  if (!isTransientTechnicalFailure(error.code, error.retryable) && !configuration) return;
  return { jobId: failed.id, inputSignature: input.currentSignature, attemptNumber: count,
    contentAttemptsAfter: count - 1, error: { code: configuration?.code ?? error.code,
      message: configuration?.message ?? error.message, ...(configuration ? { retryable: false } : { retryable: error.retryable }) } };
}
