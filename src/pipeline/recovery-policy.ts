/** Versioned recovery decisions. No model calls, database writes or generation here. */
export type RecoveryCategory = "technical" | "dependency" | "content" | "submitted-result" | "decision";
export type RecoveryAction = "review-original" | "poll-original" | "repair-input" | "prepare-dependency" | "request-decision";
export type RecoveryIssue = {
  key: string; runId: string; inputVersion: string; code: string; message: string; retryable?: boolean;
  category: RecoveryCategory; action: RecoveryAction;
  status: "retry_at" | "waiting_provider" | "waiting_dependency" | "repairing" | "needs_decision" | "resolved";
  attempts: { technical: number; content: number; paid: number };
  firstSeenAt: string; updatedAt: string; nextCheckAt?: string; resolvedAt?: string;
  resolutionEvidence?: "stage-advanced" | "original-result-recovered" | "original-review-passed" | "original-analysis-recovered"
    | "approved-asset-present" | "current-candidate-reconnected" | "superseded-analysis-input" | "manual-exclusion-rechecked" | "original-review-received";
  /** The actual validated text receipt, not the dispatch of a retry. */
  resolutionJobId?: string;
  /** A dispatched replay is not a new failure until that attempt reports one. */
  retryJobId?: string;
};

const REVIEW_TECHNICAL = new Set(["REVIEW_EVIDENCE_REQUIRED", "ASSET_AUDIT_UNAVAILABLE", "VIDEO_PROMPT_AUDIT_UNAVAILABLE",
  "KEYFRAME_IMAGE_QC_ERROR", "KEYFRAME_IMAGE_QC_INVALID", "KEYFRAME_IMAGE_QC_INPUT_CHANGED",
  "VIDEO_IDENTITY_QC_ERROR", "IDENTITY_QC_INVALID", "IDENTITY_INPUT_CHANGED", "REJECTION_AUDIT_UNAVAILABLE"]);
export function isReviewTechnicalFailure(code: string): boolean { return REVIEW_TECHNICAL.has(code); }
export function isTransientTechnicalFailure(code: string, retryable?: boolean): boolean {
  // Old receipts may have no flag. Malformed serialized values are not retry authorization.
  if (typeof retryable === "boolean") return retryable;
  return REVIEW_TECHNICAL.has(code) || ["CODEX_TIMEOUT", "REQUEST_TIMEOUT", "TEXT_INVOKE_TIMEOUT",
    "TEXT_INVOKE_INTERRUPTED", "TEXT_INVOKE_QUEUE_TIMEOUT", "PROVIDER_ACCOUNT_BUSY",
    "CODEX_QUEUE_TIMEOUT", "CODEX_PROCESS_ERROR", "CODEX_RUN_FAILED", "NETWORK_ERROR", "INVOKE_FAILED",
    "RATE_LIMIT", "RATE_LIMITED", "RATE_LIMIT_EXCEEDED", "INTERNAL_ERROR", "AUTO_REVIEW_INVALID_OUTPUT",
    "CODEX_IMAGE_RECOVERY_PENDING", "CODEX_IMAGE_RECOVERY_IO_FAILED", "CODEX_IMAGE_RECOVERY_INVALID_FILE",
    "REJECTION_AUDIT_UNAVAILABLE", "KEYFRAME_REPLAN_TECHNICAL", "MEDIA_WORK_BUSY"].includes(code)
    || /^(PIPELINE_API_(NETWORK|TIMEOUT|INVALID_RESPONSE)|HTTP_(408|429|5\d\d))$/u.test(code);
}

export function classifyRecovery(code: string, retryable?: boolean): { category: RecoveryCategory; action: RecoveryAction } {
  if (retryable === false) return { category: "decision", action: "request-decision" };
  if (REVIEW_TECHNICAL.has(code)) return { category: "technical", action: "review-original" };
  if (["JIMENG_SUBMITTED_RESULT_UNRESOLVED", "VIDEO_RESULT_UNRESOLVED", "VIDEO_RESULT_SELECTION_FAILED"].includes(code))
    return { category: "submitted-result", action: "poll-original" };
  if (isTransientTechnicalFailure(code, retryable))
    return { category: "technical", action: "poll-original" };
  if (["KEYFRAME_ASSET_COVERAGE_BLOCKED", "UPSTREAM_NOT_APPROVED", "KEYFRAME_CONTINUITY_WAITING"].includes(code))
    return { category: "dependency", action: "prepare-dependency" };
  if (["ASSET_BRIEF_REVIEW_FAILED", "ASSET_IMAGE_REVIEW_FAILED", "VIDEO_PROMPT_REPAIR_REQUIRED",
    "KEYFRAME_REPEAT_HARD_GATE", "KEYFRAME_STRATEGY_CHANGE_REQUIRED"].includes(code))
    return { category: "content", action: "repair-input" };
  // Unknown errors do not authorize generation, changes to story, or cancellation recovery.
  return { category: "decision", action: "request-decision" };
}

/**
 * A CLI upload can fail before the provider accepts any video node (e.g.
 * DREAMINA_40012 after all same-resourceId upload retries). Only that narrow,
 * explicitly retryable, pre-submission case may be resubmitted automatically.
 * A failed job with a remote task id or output is a paid receipt and must be
 * reconciled, never resubmitted.
 */
export function allowsPreSubmissionVideoRetry(input: {
  capability?: string; status?: string; adapter?: string; retryable?: boolean;
  remoteTaskId?: string | null; hasOutput?: boolean;
}): boolean {
  return input.capability === "video" && input.status === "failed"
    && input.adapter === "dreamina-canvas-cli" && input.retryable === true
    && !input.remoteTaskId && input.hasOutput !== true;
}

/** Shared by pipeline reviews and late discovered asset recovery. Never spend content retries on outages. */
export function technicalRecoveryDelayMs(attempts: number): number {
  return attempts >= 3 ? Math.min(30 * 60_000, 5 * 60_000 * Math.max(1, attempts - 2))
    : Math.min(120_000, 20_000 * 2 ** Math.max(0, attempts - 1));
}

export function planRecoveryIssue(input: {
  key: string; runId: string; inputVersion: string; code: string; message: string; retryable?: boolean;
}, previous?: RecoveryIssue, now = Date.now()): RecoveryIssue {
  const same = previous?.runId === input.runId && previous.inputVersion === input.inputVersion
    && previous.status !== "resolved";
  const policy = classifyRecovery(input.code, input.retryable);
  const attempts = same ? { ...previous!.attempts } : { technical: 0, content: 0, paid: 0 };
  if (policy.category === "technical" || (policy.category === "submitted-result" && input.retryable === true)) attempts.technical++;
  if (policy.category === "content") attempts.content++;
  // Payment is recorded only by a generation submission, never by classifying an error.
  const status: RecoveryIssue["status"] = policy.category === "technical"
    ? attempts.technical >= 3 ? "waiting_provider" : "retry_at"
    : policy.category === "submitted-result" ? "waiting_provider"
    : policy.category === "dependency" ? "waiting_dependency"
    : policy.category === "content" ? "repairing" : "needs_decision";
  return { ...input, ...policy, attempts, status,
    firstSeenAt: same ? previous!.firstSeenAt : new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
    // A transient service outage is not a creative decision. Exhaust the fast retry budget,
    // then probe at low frequency, preserving the original candidate and all paid budgets.
    nextCheckAt: status === "retry_at" || status === "waiting_provider" || status === "waiting_dependency"
      ? new Date(now + (status === "waiting_dependency" ? 30_000 : policy.category === "submitted-result" && input.retryable !== true
        ? 5 * 60_000 : technicalRecoveryDelayMs(attempts.technical))).toISOString()
      : undefined };
}

export function recoveryDue(issue: RecoveryIssue, runId: string, now = Date.now()): boolean {
  return issue.runId === runId && ["retry_at", "waiting_provider", "waiting_dependency"].includes(issue.status)
    && Boolean(issue.nextCheckAt) && Date.parse(issue.nextCheckAt!) <= now;
}
