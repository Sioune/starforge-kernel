type Entry<T> = { version: number; controller: AbortController; promise: Promise<T>; users: number; settled: boolean; cacheMs: number };
type ReadOptions = { signal?: AbortSignal; cacheMs?: number };

/** A transport has subscribers, rather than belonging to the first page to read it. */
export class SharedReadPool {
  private versions = new Map<string, number>();
  private inflight = new Map<string, Entry<unknown>>();
  private cache = new Map<string, { version: number; expires: number; value: unknown }>();

  invalidate(matches: (key: string) => boolean) {
    for (const key of new Set([...this.versions.keys(), ...this.inflight.keys(), ...this.cache.keys()])) {
      if (!matches(key)) continue;
      this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
      this.cache.delete(key);
      // Existing subscribers must finish or leave independently. They will reread
      // after this stale transport finishes, and cannot repopulate the old cache.
      this.inflight.delete(key);
    }
  }

  async read<T>(key: string, work: (signal: AbortSignal) => Promise<T>, options: ReadOptions = {}): Promise<T> {
    for (let attempt = 0; attempt < 6; attempt++) {
      if (options.signal?.aborted) throw options.signal.reason ?? new DOMException("读取已取消", "AbortError");
      const version = this.versions.get(key) ?? 0;
      this.versions.set(key, version);
      const cached = this.cache.get(key);
      if (cached && cached.version === version && cached.expires > Date.now()) return cached.value as T;
      let entry = this.inflight.get(key) as Entry<T> | undefined;
      if (!entry || entry.version !== version || entry.controller.signal.aborted) {
        const controller = new AbortController();
        const created: Entry<T> = { version, controller, promise: undefined!, users: 0, settled: false, cacheMs: 0 };
        created.promise = work(controller.signal).then(value => {
          if ((this.versions.get(key) ?? 0) === version && !controller.signal.aborted && created.cacheMs > 0) {
            if (this.cache.size >= 256) this.cache.delete(this.cache.keys().next().value!);
            this.cache.set(key, { version, expires: Date.now() + created.cacheMs, value });
          }
          return value;
        }).finally(() => {
          created.settled = true;
          if (this.inflight.get(key) === created) this.inflight.delete(key);
        });
        entry = created;
        this.inflight.set(key, created);
      }
      entry.cacheMs = Math.max(entry.cacheMs, options.cacheMs ?? 0);
      try {
        const value = await this.subscribe(entry, options.signal);
        if ((this.versions.get(key) ?? 0) === version) return value;
      } catch (error) {
        if (options.signal?.aborted || (this.versions.get(key) ?? 0) === version) throw error;
        // A stale failed transport also cannot replace a current page's result.
      }
      // 连续写入（例如同时驳回关键帧总图和视频）会在毫秒级连跳版本；
      // 给更新一个短暂的沉降窗口，避免任何读取都被判为过期。
      await new Promise(resolve => setTimeout(resolve, 60 * (attempt + 1)));
    }
    // 版本仍在变化也不能把用户挡在错误页：直接做一次最新读取并返回，
    // 后续的写入/事件会照常再刷新，页面最多短暂落后一个版本。
    const controller = new AbortController();
    if (options.signal) {
      if (options.signal.aborted) throw options.signal.reason ?? new DOMException("读取已取消", "AbortError");
      options.signal.addEventListener("abort", () => controller.abort(options.signal!.reason), { once: true });
    }
    return await work(controller.signal);
  }

  private subscribe<T>(entry: Entry<T>, signal?: AbortSignal): Promise<T> {
    entry.users++;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const release = () => {
        if (done) return false;
        done = true;
        signal?.removeEventListener("abort", abort);
        entry.users--;
        if (!entry.settled && entry.users === 0) entry.controller.abort();
        return true;
      };
      const abort = () => {
        if (release()) reject(signal?.reason ?? new DOMException("读取已取消", "AbortError"));
      };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      entry.promise.then(value => { if (release()) resolve(value); }, error => { if (release()) reject(error); });
    });
  }
}
