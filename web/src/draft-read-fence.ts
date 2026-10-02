// A page read is not permission to replace local edits. Tokens are scoped to
// this editor instance and the field revision at the start of the operation.
export type DraftReadToken<Field extends string> = {
  readonly owner: object;
  readonly field: Field;
  readonly revision: number;
  readonly permitted: boolean;
  readonly generation: number;
};

export function createDraftReadFence<Field extends string>() {
  const owner = {};
  const revisions = new Map<Field, number>();
  const cleanRevisions = new Map<Field, number>();
  const revision = (field: Field) => revisions.get(field) ?? 0;
  const pristine = (field: Field) => revision(field) === (cleanRevisions.get(field) ?? 0);
  let live = true, generation = 0;
  const active = (token: DraftReadToken<Field>) => live && token.owner === owner && token.generation === generation;
  const capture = (field: Field, explicit = false): DraftReadToken<Field> =>
    ({ owner, field, revision: revision(field), permitted: explicit || pristine(field), generation });
  const canApply = (token: DraftReadToken<Field>) => active(token) && token.permitted && token.revision === revision(token.field);
  return {
    open() { live = true; },
    close() { live = false; generation++; },
    isOpen() { return live; },
    changed(field: Field) { revisions.set(field, revision(field) + 1); },
    pristine,
    // Only an explicit discard/reload may relinquish the local draft. Never
    // recycle a revision: an old save must remain invalid after a reset.
    reset(field: Field) { const next = revision(field) + 1; revisions.set(field, next); cleanRevisions.set(field, next); },
    capture,
    canApply,
    captureWrite(fields: readonly Field[]) { return fields.map(field => capture(field, true)); },
    isActiveWrite(tokens: readonly DraftReadToken<Field>[]) { return live && tokens.every(active); },
    isCurrentWrite(tokens: readonly DraftReadToken<Field>[]) { return live && tokens.every(canApply); },
  };
}
