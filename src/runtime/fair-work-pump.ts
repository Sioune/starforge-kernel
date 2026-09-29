/** Bounded dispatch, round-robin by project. Waiting work never holds the enumeration loop. */
export function createFairWorkPump<T>(options: { limit: number; key: (item: T) => string;
  project: (item: T) => string; work: (item: T) => Promise<unknown>; onError?: (error: unknown, item: T) => void }) {
  const active = new Map<string, Promise<void>>();
  const checked = new Map<string, number>();
  let sequence = 0, lastProject = "";
  return {
    tick(items: T[]): number {
      let started = 0;
      const candidates = items.filter(item => !active.has(options.key(item)))
        .sort((a, b) => (checked.get(options.key(a)) ?? -1) - (checked.get(options.key(b)) ?? -1));
      while (active.size < options.limit && candidates.length) {
        const other = candidates.findIndex(item => options.project(item) !== lastProject);
        const item = candidates.splice(other < 0 ? 0 : other, 1)[0];
        const key = options.key(item); lastProject = options.project(item); checked.set(key, ++sequence);
        const task = Promise.resolve().then(() => options.work(item)).then(() => {}, error => options.onError?.(error, item))
          .finally(() => active.delete(key));
        active.set(key, task); started++;
      }
      for (const key of checked.keys()) if (!active.has(key) && !items.some(item => options.key(item) === key)) checked.delete(key);
      return started;
    },
    get activeCount() { return active.size; },
    async settle() { await Promise.all(active.values()); },
  };
}
