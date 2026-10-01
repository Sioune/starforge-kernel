export type ShotResumeFence = { runId: string; allowedCheckpointIds: string[] };

/** A persisted single-shot authorization is shared by scheduling and side effects.
 * Existing running siblings remain allowed; newly created/revived siblings do not.
 * A valid fence from another generation cannot constrain a new run.
 */
export function shotResumeScopeAllows(state: { shotResumeFence?: unknown } | null, runId: string, checkpointId?: string): boolean {
  const fence = state?.shotResumeFence;
  if (fence === undefined) return true;
  if (!fence || typeof fence !== "object") return false;
  const value = fence as Partial<ShotResumeFence>;
  if (typeof value.runId !== "string" || !value.runId) return false;
  if (value.runId !== runId) return true;
  return Boolean(checkpointId && Array.isArray(value.allowedCheckpointIds)
    && value.allowedCheckpointIds.every(id => typeof id === "string" && id.length > 0)
    && value.allowedCheckpointIds.includes(checkpointId));
}
