export const REFERENCE_LAYOUT_VERSION: string;
export function preparationFailurePatch(task: {
  state: string;
  submittedAt?: string;
  submissionAttempt?: unknown;
  boundRecord?: unknown;
  confirmationDecision?: string;
  automation: { stageAttempt: number; maxStageAttempts: number; checkpoint?: string };
}, error: unknown, command?: string): { state: "blocked_interference" | "awaiting_manual"; error: string } | null;
