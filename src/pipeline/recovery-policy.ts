/** Versioned recovery decisions. No model calls, database writes or generation here. */
export type RecoveryCategory = "technical" | "dependency" | "content" | "submitted-result" | "decision";
export type RecoveryAction = "review-original" | "poll-original" | "repair-input" | "prepare-dependency" | "request-decision";
export type RecoveryIssue = {
  key: string; runId: string; inputVersion: string; code: string; message: string;
  category: RecoveryCategory; action: RecoveryAction;
  status: "retry_at" | "waiting_provider" | "waiting_dependency" | "repairing" | "needs_decision" | "resolved";
  attempts: { technical: number; content: number; paid: number };
  firstSeenAt: string; updatedAt: string; nextCheckAt?: string; resolvedAt?: string;
};

const REVIEW_TECHNICAL = new Set(["ASSET_AUDIT_UNAVAILABLE", "VIDEO_PROMPT_AUDIT_UNAVAILABLE",
  "KEYFRAME_IMAGE_QC_ERROR", "KEYFRAME_IMAGE_QC_INVALID", "REJECTION_AUDIT_UNAVAILABLE"]);
export function isReviewTechnicalFailure(code: string): boolean { return REVIEW_TECHNICAL.has(code); }
export function isTransientTechnicalFailure(code: string): boolean {
  return REVIEW_TECHNICAL.has(code) || ["CODEX_TIMEOUT", "REQUEST_TIMEOUT", "TEXT_INVOKE_TIMEOUT",
    "TEXT_INVOKE_INTERRUPTED", "TEXT_INVOKE_QUEUE_TIMEOUT", "PROVIDER_ACCOUNT_BUSY",
    "CODEX_IMAGE_RECOVERY_PENDING", "CODEX_IMAGE_RECOVERY_IO_FAILED", "CODEX_IMAGE_RECOVERY_INVALID_FILE",
    "REJECTION_AUDIT_UNAVAILABLE", "KEYFRAME_REPLAN_TECHNICAL"].includes(code)
    || /^(PIPELINE_API_(NETWORK|TIMEOUT|INVALID_RESPONSE)|HTTP_(408|429|5\d\d))$/u.test(code);
}

export function classifyRecovery(code: string): { category: RecoveryCategory; action: RecoveryAction } {
  if (REVIEW_TECHNICAL.has(code)) return { category: "technical", action: "review-original" };
  if (["JIMENG_SUBMITTED_RESULT_UNRESOLVED", "VIDEO_RESULT_UNRESOLVED", "VIDEO_RESULT_SELECTION_FAILED"].includes(code))
    return { category: "submitted-result", action: "poll-original" };
  if (isTransientTechnicalFailure(code))
    return { category: "technical", action: "poll-original" };
  if (["KEYFRAME_ASSET_COVERAGE_BLOCKED", "UPSTREAM_NOT_APPROVED", "KEYFRAME_CONTINUITY_WAITING"].includes(code))
    return { category: "dependency", action: "prepare-dependency" };
  if (["ASSET_BRIEF_REVIEW_FAILED", "ASSET_IMAGE_REVIEW_FAILED", "VIDEO_PROMPT_REPAIR_REQUIRED",
    "KEYFRAME_REPEAT_HARD_GATE", "KEYFRAME_STRATEGY_CHANGE_REQUIRED"].includes(code))
    return { category: "content", action: "repair-input" };
  // Unknown errors do not authorize generation, changes to story, or cancellation recovery.
  return { category: "decision", action: "request-decision" };
}

export function planRecoveryIssue(input: {
  key: string; runId: string; inputVersion: string; code: string; message: string;
}, previous?: RecoveryIssue, now = Date.now()): RecoveryIssue {
  const same = previous?.runId === input.runId && previous.inputVersion === input.inputVersion
    && previous.status !== "resolved";
  const policy = classifyRecovery(input.code);
  const attempts = same ? { ...previous!.attempts } : { technical: 0, content: 0, paid: 0 };
  if (policy.category === "technical") attempts.technical++;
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
      ? new Date(now + (status === "waiting_dependency" ? 30_000 : status === "waiting_provider"
        ? Math.min(30 * 60_000, 5 * 60_000 * Math.max(1, attempts.technical - 2))
        : Math.min(120_000, 20_000 * 2 ** (attempts.technical - 1)))).toISOString()
      : undefined };
}

export function recoveryDue(issue: RecoveryIssue, runId: string, now = Date.now()): boolean {
  return issue.runId === runId && ["retry_at", "waiting_provider", "waiting_dependency"].includes(issue.status)
    && Boolean(issue.nextCheckAt) && Date.parse(issue.nextCheckAt!) <= now;
}
