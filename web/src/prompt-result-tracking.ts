import type { DraftReadToken } from "./draft-read-fence.ts";

/** Continuing a result is explicit permission to load it into the current
 * draft. Edits made after the click still invalidate this permission. */
export function resumePromptResult<Field extends string, T extends {
  target: Field; readOnly?: boolean; draftRead?: DraftReadToken<Field>;
}>(tracking: T, fence: { capture(field: Field, explicit?: boolean): DraftReadToken<Field> }) {
  return { ...tracking, readOnly: false, draftRead: fence.capture(tracking.target, true) };
}
