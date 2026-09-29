import { dirname, join, resolve } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { birthMatches, readProcessBirth } from "../engine/process-identity.ts";

type Row = { seq: number; id: string; owner_pid: number; owner_birth: string | null; registered_at: number;
  units: number; capacity: number; state: "waiting" | "reserved" | "spawning" | "running";
  child_pid: number | null; child_registered_at: number | null };
export type MediaResourcePermit = (() => void) & {
  beginSpawn: () => Promise<void>; childStarted: (pid: number) => void; childExited: () => void;
};
type Request = { id: string; units: number; capacity: number; queued: boolean; granted: boolean; done: boolean;
  childLive: boolean; pendingChild?: { pid: number; registeredAt: number }; signal?: AbortSignal; aborted: () => void;
  resolve: (permit: MediaResourcePermit) => void; reject: (error: Error) => void };
const requests = new Map<string, Request>();
let connection: DatabaseSync | undefined;
let selfBirth: ReturnType<typeof readProcessBirth> | undefined;
let pumping = false;
let timer: ReturnType<typeof setTimeout> | undefined;
const identityCache = new Map<number, { at: number; value: Awaited<ReturnType<typeof readProcessBirth>> }>();

/** Same OS account's dev/prod checkouts share this ledger, not their business DBs.
 * Different accounts can explicitly configure a common accessible path. */
export function mediaResourceDatabasePath(): string {
  return resolve(process.env.KERNEL_MEDIA_RESOURCE_DB
    ?? join(process.env.LOCALAPPDATA || join(homedir(), ".local", "state"), "Starforge", "runtime", "media-resources.sqlite"));
}
export function mediaResourceLimit(): number {
  const configured = Number(process.env.KERNEL_MEDIA_RESOURCE_UNITS ?? 4);
  return Number.isFinite(configured) ? Math.max(2, Math.min(16, Math.trunc(configured))) : 4;
}
function ledger(): DatabaseSync {
  if (connection) return connection;
  const path = mediaResourceDatabasePath(); mkdirSync(dirname(path), { recursive: true });
  const candidate = new DatabaseSync(path);
  try {
    // Never block the API event loop waiting for another process's transaction.
    candidate.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS media_resource_requests ("
      + "seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,owner_pid INTEGER NOT NULL,"
      + "owner_birth TEXT,registered_at INTEGER NOT NULL,units INTEGER NOT NULL,capacity INTEGER NOT NULL,"
      + "state TEXT NOT NULL,child_pid INTEGER,child_registered_at INTEGER);"
      + "CREATE INDEX IF NOT EXISTS idx_media_resource_state ON media_resource_requests(state,seq);");
    connection = candidate; return candidate;
  } catch (error) { candidate.close(); throw error; }
}
function busy(error: unknown): boolean { return (error as { errcode?: number })?.errcode === 5
  || /database (?:is )?locked|SQLITE_BUSY/u.test(String(error)); }
function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try { const result = work(); db.exec("COMMIT"); return result; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}
function error(code: string, message: string) { return Object.assign(new Error(message), { code }); }
function cancelled() { return error("PROCESS_CANCELLED", "本地媒体任务在等待整机资源时被取消"); }

/** Read only: a GET neither creates the ledger nor repairs abandoned reservations. */
export function mediaResourceSnapshot() {
  let db = connection, temporary = false;
  if (!db) {
    if (!existsSync(mediaResourceDatabasePath())) return { limit: mediaResourceLimit(), used: 0, waiting: 0 };
    db = new DatabaseSync(mediaResourceDatabasePath(), { readOnly: true }); temporary = true;
  }
  try {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='media_resource_requests'").get())
      return { limit: mediaResourceLimit(), used: 0, waiting: 0 };
    const row = db.prepare("SELECT MIN(capacity) capacity,"
      + "COALESCE(SUM(CASE WHEN state<>'waiting' THEN units ELSE 0 END),0) used,"
      + "COALESCE(SUM(CASE WHEN state='waiting' THEN 1 ELSE 0 END),0) waiting FROM media_resource_requests").get() as any;
    return { limit: Math.min(mediaResourceLimit(), row.capacity ?? 16), used: row.used as number, waiting: row.waiting as number };
  } finally { if (temporary) db.close(); }
}
export function mediaResourceDiagnostics() {
  let db = connection, temporary = false;
  const reservations: Array<{ ownerPid: number; state: string; childPid: number | null; units: number; registeredAt: number }> = [];
  try {
    if (!db && existsSync(mediaResourceDatabasePath())) { db = new DatabaseSync(mediaResourceDatabasePath(), { readOnly: true }); temporary = true; }
    if (db?.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='media_resource_requests'").get())
      for (const row of db.prepare("SELECT owner_pid,state,child_pid,units,registered_at FROM media_resource_requests ORDER BY seq LIMIT 100").all() as Row[])
        reservations.push({ ownerPid: row.owner_pid, state: row.state, childPid: row.child_pid, units: row.units, registeredAt: row.registered_at });
  } finally { if (temporary) db!.close(); }
  return { scope: "shared-os-account", localWaiting: [...requests.values()].filter(r => !r.granted && !r.done).length,
    localUsed: [...requests.values()].filter(r => r.granted && !r.done).reduce((n, r) => n + r.units, 0), reservations };
}

async function alive(pid: number, birth: string | null, registeredAt: number): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
  if (pid === process.pid) return birthMatches(birth, registeredAt, await (selfBirth ??= readProcessBirth(pid))) !== false;
  let cached = identityCache.get(pid);
  if (!cached || Date.now() - cached.at > 5000) {
    cached = { at: Date.now(), value: await readProcessBirth(pid) }; identityCache.set(pid, cached);
  }
  return birthMatches(birth, registeredAt, cached.value) !== false;
}
async function recover(db: DatabaseSync): Promise<void> {
  const rows = db.prepare("SELECT * FROM media_resource_requests ORDER BY seq").all() as Row[];
  const ownerStates = new Map<string, boolean>();
  for (const row of rows) {
    const owner = row.owner_pid + ":" + row.owner_birth;
    if (!ownerStates.has(owner)) ownerStates.set(owner, await alive(row.owner_pid, row.owner_birth, row.registered_at));
    if (ownerStates.get(owner)) continue;
    // A crash between spawn and PID registration cannot prove there is no child.
    // Keep the ambiguous reservation; no TTL may turn it into a second process.
    if (row.state === "spawning" && !row.child_pid) continue;
    if (!["waiting", "reserved", "spawning", "running"].includes(row.state)) continue;
    if (row.state === "running" && (!Number.isSafeInteger(row.child_pid) || row.child_pid! <= 0
      || !Number.isFinite(row.child_registered_at) || row.child_registered_at! <= 0)) continue;
    if (row.child_pid && await alive(row.child_pid, null, row.child_registered_at ?? NaN)) continue;
    db.prepare("DELETE FROM media_resource_requests WHERE id=? AND state=? AND child_pid IS ?")
      .run(row.id, row.state, row.child_pid);
  }
  for (const [pid, entry] of identityCache) if (Date.now() - entry.at > 10_000) identityCache.delete(pid);
}
function schedule(): void {
  if (!requests.size) return;
  if (timer) {
    if ([...requests.values()].some(r => !r.granted || r.done)) timer.ref();
    return;
  }
  timer = setTimeout(() => { timer = undefined; void pump(); }, 80);
  // A waiting acquisition keeps the caller alive. Held permits alone do not.
  if (![...requests.values()].some(r => !r.granted || r.done)) timer.unref();
}
function flushDone(db: DatabaseSync): void {
  for (const r of requests.values()) if (r.done && !r.childLive) {
    db.prepare("DELETE FROM media_resource_requests WHERE id=? AND owner_pid=?").run(r.id, process.pid);
    requests.delete(r.id);
  }
}
function flushChildren(db: DatabaseSync): void {
  for (const r of requests.values()) if (r.childLive && r.pendingChild) {
    const result = db.prepare("UPDATE media_resource_requests SET state='running',child_pid=?,child_registered_at=? WHERE id=? AND owner_pid=?")
      .run(r.pendingChild.pid, r.pendingChild.registeredAt, r.id, process.pid);
    if (Number(result.changes) !== 1) throw error("MEDIA_RESOURCE_SUPERSEDED", "媒体资源回执已失效");
    r.pendingChild = undefined;
  }
}
function permit(r: Request): MediaResourcePermit {
  const update = (state: string, pid?: number) => {
    if (r.done || !r.granted) throw error("MEDIA_RESOURCE_SUPERSEDED", "媒体资源许可已失效，禁止启动进程");
    const result = ledger().prepare("UPDATE media_resource_requests SET state=?,child_pid=?,child_registered_at=?"
      + " WHERE id=? AND owner_pid=? AND state<>'waiting'").run(state, pid ?? null, pid ? Date.now() : null, r.id, process.pid);
    if (Number(result.changes) !== 1) throw error("MEDIA_RESOURCE_SUPERSEDED", "共享媒体资源回执不存在，禁止启动进程");
  };
  const release = (() => {
    if (r.childLive) throw error("MEDIA_RESOURCE_CHILD_ACTIVE", "媒体进程尚未退出，不能提前释放整机额度");
    r.done = true; r.signal?.removeEventListener("abort", r.aborted);
    try { flushDone(ledger()); } catch (e) { if (!busy(e)) throw e; }
    void pump();
  }) as MediaResourcePermit;
  release.beginSpawn = async () => {
    for (;;) {
      if (r.signal?.aborted) throw cancelled();
      try { update("spawning"); return; }
      catch (e) { if (!busy(e)) throw e; await new Promise(resolve => setTimeout(resolve, 80)); }
    }
  };
  release.childStarted = (pid) => {
    r.childLive = true; r.pendingChild = { pid, registeredAt: Date.now() };
    try { flushChildren(ledger()); } catch (e) { if (!busy(e)) throw e; schedule(); }
  };
  release.childExited = () => { r.childLive = false; r.pendingChild = undefined; };
  return release;
}
async function pump(): Promise<void> {
  if (pumping) { schedule(); return; }
  pumping = true;
  try {
    const db = ledger(); flushDone(db); flushChildren(db);
    if (!requests.size) return;
    const birth = await (selfBirth ??= readProcessBirth(process.pid));
    await recover(db);
    const granted: Request[] = [], failed: Request[] = [];
    transaction(db, () => {
      for (const r of requests.values()) if (!r.queued && !r.done) {
        db.prepare("INSERT INTO media_resource_requests(id,owner_pid,owner_birth,registered_at,units,capacity,state)"
          + " VALUES(?,?,?,?,?,?,'waiting')").run(r.id, process.pid, birth?.birth ?? null, Date.now(), r.units, r.capacity);
      }
      const rows = db.prepare("SELECT * FROM media_resource_requests ORDER BY seq").all() as Row[];
      const limit = Math.min(16, ...rows.map(r => r.capacity));
      let used = rows.filter(r => r.state !== "waiting").reduce((n, r) => n + r.units, 0);
      for (const row of rows.filter(r => r.state === "waiting")) {
        const local = requests.get(row.id);
        if (row.units > limit) {
          if (local) { db.prepare("DELETE FROM media_resource_requests WHERE id=?").run(row.id); failed.push(local); }
          break;
        }
        if (used + row.units > limit) break;
        // Any service may grant the FIFO head. Its owner observes the durable grant.
        db.prepare("UPDATE media_resource_requests SET state='reserved' WHERE id=? AND state='waiting'").run(row.id);
        used += row.units;
      }
      for (const r of requests.values()) if (!r.done && !r.granted && !failed.includes(r)) {
        const row = db.prepare("SELECT state FROM media_resource_requests WHERE id=?").get(r.id) as { state: string } | undefined;
        if (row?.state === "reserved") granted.push(r);
      }
    });
    for (const r of requests.values()) if (!r.done) r.queued = true;
    for (const r of failed) {
      r.done = true; r.signal?.removeEventListener("abort", r.aborted);
      r.reject(error("MEDIA_RESOURCE_CAPACITY", "请求的媒体额度超过当前共享上限，请统一服务配置"));
    }
    for (const r of granted) {
      if (r.done || r.signal?.aborted) { r.done = true; r.reject(cancelled()); continue; }
      r.granted = true; r.signal?.removeEventListener("abort", r.aborted); r.resolve(permit(r));
    }
  } catch (e) {
    if (!busy(e)) for (const r of requests.values()) if (!r.granted && !r.done) {
      r.done = true; r.signal?.removeEventListener("abort", r.aborted);
      r.reject(e instanceof Error ? e : new Error(String(e)));
      if (!r.queued) requests.delete(r.id);
    }
  } finally { pumping = false; schedule(); }
}

/** Durable FIFO across services. Only actual processes, not logical parent tasks,
 * hold permits, so nested contact-sheet/probe helpers cannot deadlock the budget. */
export function acquireMediaResources(units: number, signal?: AbortSignal): Promise<MediaResourcePermit> {
  if (signal?.aborted) return Promise.reject(cancelled());
  if (!Number.isFinite(units) || units < 0) return Promise.reject(error("MEDIA_RESOURCE_UNITS", "无效的媒体资源额度"));
  units = Math.min(mediaResourceLimit(), Math.trunc(units));
  if (!units) return Promise.resolve(Object.assign(() => {}, { async beginSpawn() {}, childStarted() {}, childExited() {} }));
  return new Promise((resolve, reject) => {
    const r: Request = { id: randomUUID(), units, capacity: mediaResourceLimit(), queued: false, granted: false, done: false,
      childLive: false, resolve, reject, signal, aborted: () => {
        if (r.granted || r.done) return;
        r.done = true; signal?.removeEventListener("abort", r.aborted); reject(cancelled()); void pump();
      } };
    requests.set(r.id, r); signal?.addEventListener("abort", r.aborted, { once: true }); void pump();
  });
}

// Closing this process's SQLite handle never erases reservations for orphan children.
process.once("exit", () => { connection?.close(); connection = undefined; });
