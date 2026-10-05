import type { SubmissionAttempt, BoundRecord } from './generation-identity.mjs';
type PlatformFailure = { code: string; message: string; retryable: false };
export function readBoundResultRefusal(input: { recordKey: string; handoffKey?: string }): PlatformFailure | null;
export function jimengPlatformFailure(task: { id: string; state: string; submittedAt?: string; promptSha256: string;
  submissionAttempt?: SubmissionAttempt; boundRecord?: BoundRecord; error?: string } | undefined): PlatformFailure | undefined;
