export type SubmissionAttempt = { version: 1; jobId: string; nonce: string; promptSha256: string; referenceSha256s: string[]; baselineRecordKeys: string[]; startedAt: string; pageUrl: string; workspaceName?: string; workspaceNames?: string[] };
export type BoundRecord = { recordKey: string; handoffKey?: string; submissionNonce: string };
export type ResultSource = { recordKey: string; submissionNonce: string; sha256: string; downloadSource?: string; handoffKey?: string; bytes?: number; suggestedFilename?: string };
export function assertSubmissionAttempt(task: { id: string; promptSha256: string; referenceImages: { sha256?: string }[]; createdAt: string; submissionAttempt?: SubmissionAttempt }, attempt: SubmissionAttempt): void;
export function assertBoundRecord(task: { submissionAttempt?: SubmissionAttempt; boundRecord?: BoundRecord }, bound: BoundRecord): void;
export function captureBoundResultDownload(page: any, record: any, targetVideo: any, click: (locator: any) => Promise<any>, options?: {isCurrent?: () => Promise<boolean>; timeoutMs?: number; attempts?: number}): Promise<any>;
