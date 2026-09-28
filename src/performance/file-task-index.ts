import { existsSync, readdirSync, watch, type FSWatcher } from "node:fs";

/** In-memory read index, never the authority for leases/submission decisions.
 * Watch changes immediately; reconciliation catches missed OS events. Business
 * claims still load their specific task directly from disk. */
export class FileTaskIndex<T extends { id: string; createdAt: string }> {
  private rows = new Map<string, T>();
  private dirty = new Set<string>();
  private watcher?: FSWatcher;
  private reconciledAt = 0;
  private initialized = false;
  private directory: string;
  private load: (id: string) => T | undefined;
  constructor(directory: string, load: (id: string) => T | undefined) { this.directory=directory; this.load=load; }
  put(row: T) { this.rows.set(row.id, structuredClone(row)); this.dirty.delete(row.id); }
  invalidate(id: string) { this.dirty.add(id); }
  list(fresh = false): T[] {
    if (!this.initialized || fresh || Date.now() - this.reconciledAt > 30_000) {
      const ids = existsSync(this.directory) ? readdirSync(this.directory).filter(n => /^job_[A-Za-z0-9_-]+\.json$/.test(n)).map(n => n.slice(0,-5)) : [];
      const present = new Set(ids);
      for (const id of this.rows.keys()) if (!present.has(id)) this.rows.delete(id);
      ids.forEach(id => this.dirty.add(id));
      this.reconciledAt = Date.now();
      this.initialized = true;
      if (!this.watcher && existsSync(this.directory)) {
        try { this.watcher = watch(this.directory, { persistent: false }, (_, name) => {
          const value = String(name ?? "");
          if (/^job_[A-Za-z0-9_-]+\.json$/.test(value)) this.dirty.add(value.slice(0,-5));
          else this.reconciledAt = 0;
        }); this.watcher.on("error", () => { this.watcher?.close(); this.watcher=undefined; this.reconciledAt=0; }); } catch { /* timed reconciliation remains */ }
      }
    }
    for (const id of this.dirty) { const row=this.load(id); if (row) this.rows.set(id,row); else this.rows.delete(id); }
    this.dirty.clear();
    return [...this.rows.values()].sort((a,b) => Date.parse(b.createdAt)-Date.parse(a.createdAt) || a.id.localeCompare(b.id)).map(row => structuredClone(row));
  }
  close() { this.watcher?.close(); this.watcher=undefined; }
}
