/** Bounded dispatch, round-robin by project. Waiting work never holds the enumeration loop. */
export function createFairWorkPump<T>(options: { limit: number; key: (item: T) => string;
  project: (item: T) => string; work: (item: T) => Promise<unknown>; onError?: (error: unknown, item: T) => void }) {
  const active = new Map<string, Promise<void>>();
  const checked = new Map<string, number>();
  let sequence = 0, lastProject = "";
  return {
    tick(items: T[]): number {
      let started = 0;
      const present = new Set<string>();
      const candidates: { item: T; key: string; project: string; order: number }[] = [];
      for (const item of items) {
        const key = options.key(item);
        // A repeated row is still one logical task and one occupied slot.
        if (present.has(key)) continue;
        present.add(key);
        if (!active.has(key)) candidates.push({ item, key, project: options.project(item), order: checked.get(key) ?? -1 });
      }
      candidates.sort((a, b) => a.order - b.order);
      while (active.size < options.limit && candidates.length) {
        const other = candidates.findIndex(candidate => candidate.project !== lastProject);
        const { item, key, project } = candidates.splice(other < 0 ? 0 : other, 1)[0];
        lastProject = project; checked.set(key, ++sequence);
        const task = Promise.resolve().then(() => options.work(item)).then(() => {}, error => options.onError?.(error, item))
          .finally(() => active.delete(key));
        active.set(key, task); started++;
      }
      for (const key of checked.keys()) if (!active.has(key) && !present.has(key)) checked.delete(key);
      return started;
    },
    get activeCount() { return active.size; },
    async settle() { await Promise.all(active.values()); },
  };
}
