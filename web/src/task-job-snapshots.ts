type ListedJob = { id: string; status: string; attempt?: number };
const active = (job: ListedJob) => ['queued','running'].includes(job.status);

/** Merge one polling round atomically. A missing response retains only that
 * source's previous snapshot; a returned terminal row replaces its old active
 * copy. Higher attempts take precedence over late history of an earlier run. */
export function mergeTaskJobSnapshots<T extends ListedJob>(previous: T[], executing?: T[], history?: T[]): T[] {
  const current = executing ?? previous.filter(active);
  const completed = history ?? previous.filter(job => !active(job));
  const merged = new Map(current.map(job => [job.id, job]));
  for (const job of completed) {
    const existing = merged.get(job.id);
    if (!existing || (existing.attempt ?? 0) <= (job.attempt ?? 0)) merged.set(job.id, job);
  }
  return [...merged.values()];
}

export async function readTaskJobSnapshots<T extends ListedJob>(previous: T[],
  readActive: () => Promise<{ jobs: T[] }>, readHistory: () => Promise<{ jobs: T[] }>) {
  const [active, history] = await Promise.allSettled([readActive(),readHistory()]);
  return { jobs: mergeTaskJobSnapshots(previous,
    active.status === 'fulfilled' ? active.value.jobs : undefined,
    history.status === 'fulfilled' ? history.value.jobs : undefined),
    activeReadFailed: active.status === 'rejected', historyReadFailed: history.status === 'rejected' };
}
