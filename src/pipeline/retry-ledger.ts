type Attempt = { targetId: string; attempts: number; updatedAt: string };

/** A shot checkpoint owns its shot budget, including deliberate deletion after
 * an accepted replan. Legacy copies in siblings must not resurrect that budget.
 * Shared-asset/non-shot failures have no single owner: preserve the strongest
 * recorded budget until their own recovery path explicitly resolves it. */
export function aggregateRetryLedger<T extends Attempt>(
  parent: Record<string, T> | undefined,
  children: { shotId: string; attempts?: Record<string, T> }[],
): Record<string, T> {
  const owners = new Set(children.map(child => child.shotId));
  const merged = Object.fromEntries(Object.entries(parent ?? {}).filter(([, entry]) => !owners.has(entry.targetId)));
  for (const child of children) for (const [key, entry] of Object.entries(child.attempts ?? {})) {
    if (owners.has(entry.targetId)) {
      if (entry.targetId === child.shotId) merged[key] = entry;
      continue;
    }
    const previous = merged[key];
    if (!previous || entry.attempts > previous.attempts
      || (entry.attempts === previous.attempts && entry.updatedAt > previous.updatedAt)) merged[key] = entry;
  }
  return merged;
}
