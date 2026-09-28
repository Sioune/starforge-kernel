export type FeedTask = { label: string; run: (signal: AbortSignal) => Promise<void> };

export function feedTask<T>(label: string, read: (signal: AbortSignal) => Promise<T>, apply: (value: T) => void): FeedTask {
  return { label, async run(signal) {
    const value = await read(signal);
    if (!signal.aborted) apply(value);
  } };
}

/** One refresh in flight; each category appears immediately, and leaving the page aborts its owned reads. */
export function createProgressiveFeed(tasks: FeedTask[], onFinished: (failures: string[]) => void) {
  let disposed = false;
  let pending: Promise<void> | null = null;
  let controller: AbortController | null = null;
  let refreshAgain = false;
  const refresh = (forceAfterCurrent = false): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (pending) { refreshAgain ||= forceAfterCurrent; return pending; }
    controller = new AbortController();
    const signal = controller.signal;
    pending = (async () => {
      do {
        refreshAgain = false;
        const failures = await Promise.all(tasks.map(async task => {
          try { await task.run(signal); return null; }
          catch (error) { return `${task.label}：${String(error)}`; }
        }));
        if (!signal.aborted) onFinished(failures.filter((value): value is string => value !== null));
      } while (refreshAgain && !disposed);
    })().finally(() => { pending = null; controller = null; });
    return pending;
  };
  return { refresh, dispose() { disposed = true; refreshAgain = false; controller?.abort(); } };
}
