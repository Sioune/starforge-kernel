export function preparationFailurePatch(task: {
  state: string;
  submittedAt?: string;
  submissionAttempt?: unknown;
  boundRecord?: unknown;
  automation: { stageAttempt: number; maxStageAttempts: number; checkpoint?: string };
}, error: unknown): { state: "blocked_interference" | "awaiting_manual"; error: string } | null;
