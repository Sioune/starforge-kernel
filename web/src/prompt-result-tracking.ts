import type { DraftReadToken } from "./draft-read-fence.ts";

/** Do not restore an old success after a newer failure/cancellation for the
 * same output. Such history is not an unfinished handoff. */
export function restorablePromptJob<T extends { reviewKind?: string | null; status: string }>(jobs: T[]): T | undefined {
  const seen = new Set<string>();
  return jobs.find(job => {
    const kind = job.reviewKind;
    if (!kind || !["keyframe-prompt", "video-prompt"].includes(kind) || seen.has(kind)) return false;
    seen.add(kind);
    return ["queued", "running", "succeeded"].includes(job.status);
  });
}

/** Continuing a result is explicit permission to load it into the current
 * draft. Edits made after the click still invalidate this permission. */
export function resumePromptResult<Field extends string, T extends {
  target: Field; readOnly?: boolean; draftRead?: DraftReadToken<Field>;
}>(tracking: T, fence: { capture(field: Field, explicit?: boolean): DraftReadToken<Field> }) {
  return { ...tracking, readOnly: false, draftRead: fence.capture(tracking.target, true) };
}
