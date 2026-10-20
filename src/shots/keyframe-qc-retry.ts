import { isCodexRateLimitError } from "../providers/codex-output-schema.ts";
import { technicalRecoveryDelayMs } from "../pipeline/recovery-policy.ts";

export type KeyframeQcRetryError = { code?: string; message?: string; rateLimit?: { nextCheckAt?: string } };

/** Only schedules another audit of the same image. It never changes the
 * automatic attempt ceiling, generation budget, selection or pipeline scope. */
export function keyframeQcRetryNextAt(attempts: number, error?: KeyframeQcRetryError, now = Date.now()): string | undefined {
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts >= 3) return;
  const delay = isCodexRateLimitError(error) ? 60_000 * 2 ** (attempts - 1) : technicalRecoveryDelayMs(attempts);
  const provider = Date.parse(error?.rateLimit?.nextCheckAt ?? "");
  return new Date(Math.max(now + delay, Number.isFinite(provider) ? provider : 0)).toISOString();
}
