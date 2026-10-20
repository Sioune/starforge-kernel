import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { db, all, get, run, fromJson, databaseVersion } from "../db.ts";
import { resolveSecretValue } from "../providers/registry.ts";
import { isCodexRateLimitError } from "../providers/codex-output-schema.ts";
import type { ProviderProfile } from "../providers/types.ts";
import { jobBusinessOwnerDisposition } from "./job-business-owner.ts";
import { readProcessBirth, birthMatches } from "./process-identity.ts";

export type ProviderLease = { id: string; accountKey: string; ownerId: string; taskId: string; processId: number; processToken: string };
const executionContext = new AsyncLocalStorage<ProviderLease>();
const PROCESS_TOKEN = randomUUID();
let initialized = false;
type LeaseTaskKind = "job" | "text-invocation" | "ephemeral";
type LeaseRequest = { sequence: number; account_key: string; task_id: string; owner_id: string; task_kind: LeaseTaskKind;
  process_id: number; process_token: string; capacity: number; requested_at: number; heartbeat_at: number; expires_at: number };
const REQUEST_TTL_MS = 15_000;
type ProcessBirth = { birth: string; startedAtMs: number };
const ownerBirthCache = new Map<number, { value: ProcessBirth | null; checkedAt: number }>();
const ownerBirthPending = new Map<number, Promise<void>>();
const OWNER_PROBE_CACHE_MS = 5_000;

export function ensureProviderAccountLeaseSchema(): void {
  if (initialized) return;
  db.exec(`CREATE TABLE IF NOT EXISTS provider_account_leases (
    id TEXT PRIMARY KEY, account_key TEXT NOT NULL, owner_id TEXT NOT NULL, task_id TEXT NOT NULL,
    process_id INTEGER NOT NULL, process_token TEXT, capacity INTEGER NOT NULL, acquired_at INTEGER NOT NULL,
    heartbeat_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS idx_provider_account_leases_account ON provider_account_leases(account_key);
  CREATE TABLE IF NOT EXISTS provider_process_owners (process_id INTEGER PRIMARY KEY, process_token TEXT NOT NULL, registered_at INTEGER NOT NULL, os_birth TEXT);
  CREATE TABLE IF NOT EXISTS provider_account_waiters (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, account_key TEXT NOT NULL, task_id TEXT NOT NULL, owner_id TEXT NOT NULL,
    task_kind TEXT NOT NULL, process_id INTEGER NOT NULL, process_token TEXT NOT NULL, capacity INTEGER NOT NULL,
    requested_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    UNIQUE(account_key,task_id)
  ); CREATE INDEX IF NOT EXISTS idx_provider_waiters_fifo ON provider_account_waiters(account_key,sequence);`);
  if (!all<{ name: string }>("PRAGMA table_info(provider_account_leases)").some((column) => column.name === "process_token")) {
    db.exec("ALTER TABLE provider_account_leases ADD COLUMN process_token TEXT");
  }
  if (!all<{ name: string }>("PRAGMA table_info(provider_process_owners)").some((column) => column.name === "os_birth")) {
    db.exec("ALTER TABLE provider_process_owners ADD COLUMN os_birth TEXT");
  }
  run("INSERT INTO provider_process_owners(process_id,process_token,registered_at,os_birth) VALUES (?,?,?,NULL) ON CONFLICT(process_id) DO UPDATE SET process_token=excluded.process_token,registered_at=excluded.registered_at,os_birth=NULL",
    process.pid, PROCESS_TOKEN, Date.now());
  initialized = true;
  void refreshOwnerBirth(process.pid);
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const positiveInt = (value: unknown, fallback: number) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.min(64, Math.floor(n)) : fallback;
};

/** Only hashes credential material. Never store or return resolved credentials. */
export function providerAccountKey(profile: ProviderProfile): string {
  const explicit = String(profile.config.accountConcurrencyKey ?? "").trim();
  if (explicit) return `configured:${digest(explicit)}`;
  if (profile.adapter === "codex-agent" || profile.adapter === "codex-image-agent") {
    return `codex-local:${digest(process.env.CODEX_HOME ?? "default")}`;
  }
  const endpoint = String(profile.config.baseUrl ?? "default").replace(/\/+$/u, "");
  const credential = resolveSecretValue(profile);
  return `provider:${digest(JSON.stringify([profile.adapter, endpoint, credential ? digest(credential) : profile.secretRef ?? "unconfigured"]))}`;
}

export function providerAccountConcurrency(profile: ProviderProfile): number {
  const codex = profile.adapter === "codex-agent" || profile.adapter === "codex-image-agent";
  return positiveInt(profile.config.accountConcurrency,
    positiveInt(process.env[codex ? "KERNEL_CODEX_ACCOUNT_CONCURRENCY" : "KERNEL_EXTERNAL_ACCOUNT_CONCURRENCY"], 2));
}

const cooldownMetadata = new Map<string, { version: string; until: number | null }>();
const cooldownDenials = new Map<string, { until: number; checkedAt: number }>();
const legacyRateLimitDelayMs = 60_000;
const cooldownDenialCacheMs = 2_000;
function noteCooldown(account: string, until: number | null, now: number): void {
  if (!until || until <= now) { cooldownDenials.delete(account); return; }
  if (cooldownDenials.size >= 64 && !cooldownDenials.has(account)) cooldownDenials.delete(cooldownDenials.keys().next().value!);
  cooldownDenials.set(account, { until, checkedAt: now });
}

/** Read existing durable receipts only: no schema initialization, mutations or
 * provider calls. A cooldown is shared by image jobs and visual/text audits. */
export function providerAccountCooldownUntil(profile: ProviderProfile): number | null {
  if (!["codex-agent", "codex-image-agent"].includes(profile.adapter)) return null;
  const account = providerAccountKey(profile), now = Date.now(), version = databaseVersion();
  const cached = !db.isTransaction && cooldownMetadata.get(account);
  if (cached && cached.version === version) {
    const until = cached.until && cached.until > now ? cached.until : null; noteCooldown(account, until, now); return until;
  }
  const tables = new Set(all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type='table'
    AND name IN ('jobs','durable_text_invocations')`).map(row => row.name));
  const nowIso = new Date(now).toISOString();
  let until: number | null = null;
  const include = (deadline: unknown) => {
    const value = typeof deadline === "string" ? Date.parse(deadline) : NaN;
    if (Number.isFinite(value) && value > now) until = Math.max(until ?? 0, value);
  };
  if (tables.has("jobs")) {
    const explicit = String(profile.config.accountConcurrencyKey ?? "").trim();
    for (const row of all<{ deadline: string }>(`SELECT json_extract(error_json,'$.rateLimit.nextCheckAt') AS deadline
      FROM jobs WHERE capability='image' AND status IN ('queued','running','failed','cancelled')
        AND json_valid(error_json) AND json_extract(error_json,'$.code') IN ('CODEX_IMAGE_RATE_LIMITED','CODEX_IMAGE_RATE_LIMIT_EXHAUSTED')
        AND json_type(error_json,'$.rateLimit.nextCheckAt')='text' AND json_extract(error_json,'$.rateLimit.nextCheckAt')>?
        AND json_valid(profile_snapshot_json) AND json_extract(profile_snapshot_json,'$.adapter')='codex-image-agent'
        AND TRIM(COALESCE(json_extract(profile_snapshot_json,'$.config.accountConcurrencyKey'),''))=?`, nowIso, explicit)) include(row.deadline);
  }
  if (tables.has("durable_text_invocations")) {
    for (const row of all<{ code: string; message: string; deadline: unknown; finished_at: number | null }>(`SELECT
        json_extract(result_json,'$.error.code') AS code,json_extract(result_json,'$.error.message') AS message,
        json_extract(result_json,'$.error.rateLimit.nextCheckAt') AS deadline,finished_at
      FROM durable_text_invocations WHERE status='failed' AND account_key=? AND json_valid(result_json)
        AND json_extract(result_json,'$.ok')=0 AND json_extract(result_json,'$.error.code') IN ('CODEX_RATE_LIMITED','CODEX_RUN_FAILED')
        AND ((json_type(result_json,'$.error.rateLimit.nextCheckAt')='text' AND json_extract(result_json,'$.error.rateLimit.nextCheckAt')>?)
          OR finished_at>?)`, account, nowIso, now - legacyRateLimitDelayMs)) {
      if (!isCodexRateLimitError(row)) continue;
      const deadline = typeof row.deadline === "string" ? Date.parse(row.deadline) : NaN;
      if (Number.isFinite(deadline)) include(row.deadline);
      else if (typeof row.finished_at === "number" && Number.isFinite(row.finished_at))
        include(new Date(row.finished_at + legacyRateLimitDelayMs).toISOString());
    }
  }
  // Display/status reads can share these metadata. Lease claims deliberately
  // bypass the cache inside their SQLite savepoint and check current receipts.
  if (!db.isTransaction) {
    if (cooldownMetadata.size >= 64 && !cooldownMetadata.has(account)) cooldownMetadata.delete(cooldownMetadata.keys().next().value!);
    cooldownMetadata.set(account, { version, until });
  }
  noteCooldown(account, until, now);
  return until;
}

export function providerProcessToken(): string { ensureProviderAccountLeaseSchema(); return PROCESS_TOKEN; }

function refreshOwnerBirth(processId: number, force = false): Promise<void> {
  const pending = ownerBirthPending.get(processId);
  if (pending) return pending;
  const cached = ownerBirthCache.get(processId);
  if (!force && cached && Date.now() - cached.checkedAt < OWNER_PROBE_CACHE_MS) return Promise.resolve();
  const promise = readProcessBirth(processId).then((value) => {
    ownerBirthCache.set(processId, { value, checkedAt: Date.now() });
    // Never replace another owner's recorded birth with a potentially reused PID's birth.
    if (value && processId === process.pid) {
      try { run("UPDATE provider_process_owners SET os_birth=? WHERE process_id=? AND process_token=?", value.birth, processId, PROCESS_TOKEN); }
      catch { /* A short-lived CLI/test may already have closed its database. */ }
    }
  }).catch(() => { ownerBirthCache.set(processId, { value: null, checkedAt: Date.now() }); })
    .finally(() => { ownerBirthPending.delete(processId); });
  ownerBirthPending.set(processId, promise);
  return promise;
}

/** Await once before startup orphan recovery. All normal scheduling only consults this asynchronous cache. */
export async function refreshProviderOwnerIdentities(): Promise<void> {
  ensureProviderAccountLeaseSchema();
  const owners = all<{ process_id: number }>("SELECT process_id FROM provider_process_owners");
  // Bound OS probes even if a long-lived database contains many historical owners.
  const alive = owners.filter(({ process_id }) => {
    try { process.kill(process_id, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
  });
  for (let offset = 0; offset < alive.length; offset += 4) {
    await Promise.all(alive.slice(offset, offset + 4).map(({ process_id }) => refreshOwnerBirth(process_id, true)));
  }
}

export function isProviderOwnerAlive(processId: number, processToken?: string | null): boolean {
  if (!Number.isInteger(processId) || processId <= 0) return false;
  ensureProviderAccountLeaseSchema();
  const registered = get<{ process_token: string; os_birth: string | null; registered_at: number }>(
    "SELECT process_token,os_birth,registered_at FROM provider_process_owners WHERE process_id=?", processId);
  if (processToken) {
    if (registered && registered.process_token !== processToken) return false;
  }
  try { process.kill(processId, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; }
  // The current process cannot have its own PID reused while executing this code.
  if (processId === process.pid && registered?.process_token === PROCESS_TOKEN) return true;
  const cached = ownerBirthCache.get(processId);
  void refreshOwnerBirth(processId);
  if (registered && cached && Date.now() - cached.checkedAt < OWNER_PROBE_CACHE_MS
      && birthMatches(registered.os_birth, registered.registered_at, cached.value) === false) return false;
  // Unknown/failed probes are never permission to overlap a potentially live adapter.
  return true;
}

/** Expiry alone is NOT permission to overlap a live provider call. A stalled owner must abort first. */
export function recoverDeadProviderLeases(): number {
  ensureProviderAccountLeaseSchema();
  let recovered = 0;
  for (const row of all<{ id: string; process_id: number; process_token: string | null }>("SELECT id,process_id,process_token FROM provider_account_leases")) {
    if (!isProviderOwnerAlive(row.process_id, row.process_token)) recovered += Number(run("DELETE FROM provider_account_leases WHERE id=? AND process_id=?", row.id, row.process_id).changes);
  }
  return recovered;
}

function requestStillEligible(row: LeaseRequest, now: number): boolean {
  if (row.expires_at <= now || !isProviderOwnerAlive(row.process_id, row.process_token)) return false;
  if (row.task_kind === "job") {
    const job = get<{ status: string; remote_task_id: string | null; input_json: string; target_type: string; target_id: string }>(
      "SELECT status,remote_task_id,input_json,target_type,target_id FROM jobs WHERE id=?", row.task_id);
    if (!job) return false;
    // Already-paid remote work may still be collected while its parent is paused.
    if (job.status === "running" && job.remote_task_id) return true;
    if (job.status !== "queued") return false;
    return jobBusinessOwnerDisposition(fromJson<{ options?: { pipelineOwner?: unknown } }>(job.input_json, {}).options?.pipelineOwner,
      { type: job.target_type, id: job.target_id }) === "runnable";
  }
  if (row.task_kind === "text-invocation") {
    if (!get("SELECT name FROM sqlite_master WHERE type='table' AND name='durable_text_invocations'")) return false;
    const call = get<{ status: string; request_json: string; scope_json: string; queue_deadline_at: number; deadline_at: number }>(
      "SELECT status,request_json,scope_json,queue_deadline_at,deadline_at FROM durable_text_invocations WHERE id=?", row.task_id);
    if (!call || call.status !== "queued" || Math.min(call.queue_deadline_at, call.deadline_at) <= now) return false;
    const scope = fromJson<{ targetType?: string; targetId?: string }>(call.scope_json, {});
    return jobBusinessOwnerDisposition(fromJson<{ options?: { pipelineOwner?: unknown } }>(call.request_json, {}).options?.pipelineOwner,
      scope.targetType && scope.targetId ? { type: scope.targetType, id: scope.targetId } : undefined) === "runnable";
  }
  return true;
}

/** A waiter is a short renewable interest, not an executing lease. Expired/paused/dead requests can be removed safely. */
export function recoverProviderLeaseRequests(accountKey?: string): number {
  ensureProviderAccountLeaseSchema();
  const now = Date.now(); let removed = 0;
  for (const row of all<LeaseRequest>(`SELECT * FROM provider_account_waiters${accountKey ? " WHERE account_key=?" : ""}`,
    ...(accountKey ? [accountKey] : []))) {
    if (!requestStillEligible(row, now)) removed += Number(run("DELETE FROM provider_account_waiters WHERE sequence=? AND heartbeat_at=?",
      row.sequence, row.heartbeat_at).changes);
  }
  return removed;
}

/** Withdraw only waiting interest. Never releases an executing adapter's lease. */
export function cancelProviderLeaseRequest(taskId: string): void {
  ensureProviderAccountLeaseSchema();
  run("DELETE FROM provider_account_waiters WHERE task_id=?", taskId);
}

export function listProviderLeaseRequests() {
  ensureProviderAccountLeaseSchema(); recoverProviderLeaseRequests();
  return all<LeaseRequest>("SELECT * FROM provider_account_waiters ORDER BY sequence");
}

/** Atomic across processes using the same local database. Call before invoking any provider. */
export function tryAcquireProviderLease(profile: ProviderProfile, input: {
  ownerId: string; taskId: string; ttlMs?: number; taskKind?: LeaseTaskKind;
}): ProviderLease | null {
  ensureProviderAccountLeaseSchema();
  recoverDeadProviderLeases();
  const accountKey = providerAccountKey(profile), capacity = providerAccountConcurrency(profile);
  const existing = get<{ id: string; process_id: number }>(
    "SELECT id,process_id FROM provider_account_leases WHERE account_key=? AND task_id=?",
    accountKey, input.taskId);
  // Re-entrant acquisition must never manufacture a second slot for the same execution.
  if (existing) { cancelProviderLeaseRequest(input.taskId); return null; }
  const lease: ProviderLease = { id: randomUUID(), accountKey, ownerId: input.ownerId, taskId: input.taskId, processId: process.pid, processToken: PROCESS_TOKEN };
  const now = Date.now();
  db.exec("SAVEPOINT provider_account_fifo");
  try {
  recoverProviderLeaseRequests(accountKey);
  run(`INSERT INTO provider_account_waiters(account_key,task_id,owner_id,task_kind,process_id,process_token,capacity,requested_at,heartbeat_at,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_key,task_id) DO UPDATE SET heartbeat_at=excluded.heartbeat_at,
      expires_at=excluded.expires_at,capacity=excluded.capacity
    WHERE provider_account_waiters.owner_id=excluded.owner_id AND provider_account_waiters.process_id=excluded.process_id
      AND provider_account_waiters.process_token=excluded.process_token`,
    accountKey, input.taskId, input.ownerId, input.taskKind ?? "ephemeral", process.pid, PROCESS_TOKEN, capacity, now, now, now + REQUEST_TTL_MS);
  const waiter = get<LeaseRequest>("SELECT * FROM provider_account_waiters WHERE account_key=? AND task_id=?", accountKey, input.taskId)!;
  if (!requestStillEligible(waiter, now)) {
    run("DELETE FROM provider_account_waiters WHERE sequence=?", waiter.sequence);
    db.exec("RELEASE SAVEPOINT provider_account_fifo"); return null;
  }
  // Most 100ms durable polls are waiting behind a live account owner or an older
  // waiter. Indexed FIFO/capacity reads can reject them without scanning receipt
  // metadata. The final claim below repeats the same atomic reservation fence.
  const slotPossible = get(`SELECT w.sequence FROM provider_account_waiters w WHERE w.sequence=?
    AND w.owner_id=? AND w.process_id=? AND w.process_token=?
    AND (SELECT count(*) FROM provider_account_waiters ahead WHERE ahead.account_key=w.account_key AND ahead.sequence<w.sequence)
      + (SELECT count(*) FROM provider_account_leases WHERE account_key=w.account_key)
      < min(?,COALESCE((SELECT min(capacity) FROM provider_account_leases WHERE account_key=w.account_key),?),
        (SELECT min(capacity) FROM provider_account_waiters WHERE account_key=w.account_key))`,
    waiter.sequence, input.ownerId, process.pid, PROCESS_TOKEN, capacity, capacity);
  if (!slotPossible) { db.exec("RELEASE SAVEPOINT provider_account_fifo"); return null; }
  // A short cache can only DENY execution; it never authorizes a lease. Once a
  // cached refusal expires, every potential claim freshly reads receipts inside
  // this savepoint. Explicit status reads still invalidate strictly by DB version.
  const denial = cooldownDenials.get(accountKey);
  const cooling = denial && denial.until > now && now - denial.checkedAt < cooldownDenialCacheMs
    ? denial.until : providerAccountCooldownUntil(profile);
  // Retain FIFO interest/heartbeat, but never hold an execution lease while
  // sleeping for a provider cooldown. Existing executions renew/release normally.
  if (cooling) {
    db.exec("RELEASE SAVEPOINT provider_account_fifo"); return null;
  }
  // Reserve the available slots for the oldest eligible requests. A later fast-polling
  // reviewer cannot repeatedly beat an older job, even when that worker polls less often.
  const claimed = run(`INSERT INTO provider_account_leases
      (id,account_key,owner_id,task_id,process_id,process_token,capacity,acquired_at,heartbeat_at,expires_at)
    SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS (
      SELECT 1 FROM provider_account_waiters w WHERE w.sequence=? AND w.owner_id=? AND w.process_id=? AND w.process_token=?
      AND (SELECT count(*) FROM provider_account_waiters ahead WHERE ahead.account_key=w.account_key AND ahead.sequence<w.sequence)
        + (SELECT count(*) FROM provider_account_leases WHERE account_key=w.account_key)
        < min(?, COALESCE((SELECT min(capacity) FROM provider_account_leases WHERE account_key=w.account_key),?),
          (SELECT min(capacity) FROM provider_account_waiters WHERE account_key=w.account_key)))
      AND NOT EXISTS (SELECT 1 FROM provider_account_leases WHERE account_key=? AND task_id=?)`,
    lease.id, accountKey, input.ownerId, input.taskId, process.pid, PROCESS_TOKEN, capacity, now, now, now + (input.ttlMs ?? 30_000),
    waiter.sequence, input.ownerId, process.pid, PROCESS_TOKEN, capacity, capacity, accountKey, input.taskId);
  if (Number(claimed.changes) === 1) run("DELETE FROM provider_account_waiters WHERE sequence=?", waiter.sequence);
  db.exec("RELEASE SAVEPOINT provider_account_fifo");
  return Number(claimed.changes) === 1 ? lease : null;
  } catch (error) {
    db.exec("ROLLBACK TO SAVEPOINT provider_account_fifo"); db.exec("RELEASE SAVEPOINT provider_account_fifo"); throw error;
  }
}

export function renewProviderLease(lease: ProviderLease, ttlMs = 30_000): boolean {
  ensureProviderAccountLeaseSchema();
  const now = Date.now();
  return Number(run("UPDATE provider_account_leases SET heartbeat_at=?,expires_at=? WHERE id=? AND owner_id=? AND process_id=?",
    now, now + ttlMs, lease.id, lease.ownerId, lease.processId).changes) === 1;
}

/** Release only AFTER adapter.run settles, including cancellation/timeout. */
export function releaseProviderLease(lease: ProviderLease): void {
  ensureProviderAccountLeaseSchema();
  run("DELETE FROM provider_account_leases WHERE id=? AND owner_id=? AND process_id=?", lease.id, lease.ownerId, lease.processId);
}

export function withProviderLeaseContext<T>(lease: ProviderLease, operation: () => T): T {
  return executionContext.run(lease, operation);
}

export function currentProviderLease(): ProviderLease | undefined { return executionContext.getStore(); }

export function listProviderLeases() {
  ensureProviderAccountLeaseSchema();
  return all<{ id: string; account_key: string; task_id: string; process_id: number; heartbeat_at: number; expires_at: number }>(
    "SELECT id,account_key,task_id,process_id,heartbeat_at,expires_at FROM provider_account_leases ORDER BY acquired_at");
}
