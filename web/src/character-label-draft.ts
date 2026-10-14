import type { CharacterLabel } from "./api.ts";

const fields = ["characterName", "subtitle", "enabled", "styleId", "anchor", "holdMs", "fadeMs", "sortOrder"] as const;

export function characterLabelEqual(a: CharacterLabel, b: CharacterLabel): boolean {
  return fields.every(field => a[field] === b[field]);
}

export function characterLabelChanges(draft: readonly CharacterLabel[], saved: readonly CharacterLabel[]): CharacterLabel[] {
  const baseline = new Map(saved.map(label => [label.id, label]));
  return draft.filter(label => !baseline.has(label.id) || !characterLabelEqual(label, baseline.get(label.id)!)).map(label => ({ ...label }));
}

export function missingCharacterLabelDraftIds(draft: readonly CharacterLabel[], saved: readonly CharacterLabel[]): Set<string> {
  const ids = new Set(saved.map(label => label.id));
  return new Set(draft.filter(label => !ids.has(label.id)).map(label => label.id));
}

/** Explicit local discard only; never delete a server row or recreate its old ID. */
export function discardDeletedCharacterLabelDraft(draft: readonly CharacterLabel[], saved: readonly CharacterLabel[], id: string): CharacterLabel[] {
  return saved.some(label => label.id === id) ? [...draft] : draft.filter(label => label.id !== id);
}

/** Accept the server revision while keeping edits made after the submitted snapshot. */
export function reconcileCharacterLabelSave(current: readonly CharacterLabel[], submitted: readonly CharacterLabel[], saved: readonly CharacterLabel[]): CharacterLabel[] {
  const drafts = new Map(current.map(label => [label.id, label]));
  const snapshots = new Map(submitted.map(label => [label.id, label]));
  const result: CharacterLabel[] = [];
  for (const label of saved) {
    const draft = drafts.get(label.id), snapshot = snapshots.get(label.id);
    if (!draft) {
      if (!snapshot) result.push(label);
      continue;
    }
    if (!snapshot) { result.push(draft); continue; }
    const pending = Object.fromEntries(fields.filter(field => draft[field] !== snapshot[field]).map(field => [field, draft[field]]));
    result.push({ ...label, ...pending });
  }
  const savedIds = new Set(saved.map(label => label.id));
  // A locally created row is not part of this save. A remotely deleted row is
  // retained as an explicit draft conflict, never silently re-created by save.
  for (const draft of current) if (!savedIds.has(draft.id)) result.push(draft);
  return result;
}

/** A read after an uncertain write keeps every local dirty field for review. */
export function reconcileCharacterLabelRead(current: readonly CharacterLabel[], baseline: readonly CharacterLabel[], saved: readonly CharacterLabel[]): CharacterLabel[] {
  return reconcileCharacterLabelSave(current, baseline, saved);
}
