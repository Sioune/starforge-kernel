import { existsSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";

/** In-memory read index, never the authority for leases/submission decisions.
 * Watch changes immediately; reconciliation catches missed OS events. Business
 * claims still load their specific task directly from disk. */
export class FileTaskIndex<T extends { id: string; createdAt: string }> {
  private rows = new Map<string, T>();
  private dirty = new Set<string>();
  private fingerprints = new Map<string, string>();
  private watcher?: FSWatcher;
  private reconciledAt = 0;
  private initialized = false;
  private directory: string;
  private load: (id: string) => T | undefined;
  constructor(directory: string, load: (id: string) => T | undefined) { this.directory=directory; this.load=load; }
  put(row: T) { this.rows.set(row.id, structuredClone(row)); this.dirty.delete(row.id); }
  invalidate(id: string) { this.dirty.add(id); }
  list(fresh = false, predicate?: (row: T) => boolean): T[] {
    if (!this.initialized || fresh || Date.now() - this.reconciledAt > 30_000) {
      const ids = existsSync(this.directory) ? readdirSync(this.directory).filter(n => /^job_[A-Za-z0-9_-]+\.json$/.test(n)).map(n => n.slice(0,-5)) : [];
      const present = new Set(ids);
      for (const id of this.rows.keys()) if (!present.has(id)) { this.rows.delete(id); this.fingerprints.delete(id); }
      for (const id of ids) {
        // Timed reconciliation repairs missed watcher events without reparsing historical
        // task payloads. Explicit fresh reads still reload every task for execution safety.
        const fingerprint = this.fingerprint(id);
        if (fresh || !this.rows.has(id) || fingerprint !== this.fingerprints.get(id)) this.dirty.add(id);
      }
      this.reconciledAt = Date.now();
      this.initialized = true;
      if (!this.watcher && existsSync(this.directory)) {
        try { this.watcher = watch(this.directory, { persistent: false }, (_, name) => {
          // Windows can repeatedly report a removed watched directory. unref/persistent
          // false does not close its native handle; retire it instead of spinning until
          // process exit. A later list will discover a recreated directory normally.
          if (!existsSync(this.directory)) {
            this.close(); this.initialized = false; this.reconciledAt = 0;
            return;
          }
          const value = String(name ?? "");
          if (/^job_[A-Za-z0-9_-]+\.json$/.test(value)) this.dirty.add(value.slice(0,-5));
          else this.reconciledAt = 0;
        }); this.watcher.on("error", () => { this.watcher?.close(); this.watcher=undefined; this.reconciledAt=0; }); } catch { /* timed reconciliation remains */ }
      }
    }
    for (const id of this.dirty) {
      const row=this.load(id);
      if (row) { this.rows.set(id,row); this.fingerprints.set(id, this.fingerprint(id)); }
      else { this.rows.delete(id); this.fingerprints.delete(id); }
    }
    this.dirty.clear();
    // Filter before cloning/sorting: a queue-position read never copies multi-MB history.
    return [...this.rows.values()].filter(row => !predicate || predicate(row))
      .sort((a,b) => Date.parse(b.createdAt)-Date.parse(a.createdAt) || a.id.localeCompare(b.id)).map(row => structuredClone(row));
  }
  private fingerprint(id: string): string {
    try { const s = statSync(join(this.directory, `${id}.json`), { bigint: true }); return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`; }
    catch { return "missing"; }
  }
  close() { this.watcher?.close(); this.watcher=undefined; }
}
