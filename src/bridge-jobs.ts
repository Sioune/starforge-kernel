import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { db, newId } from "./db.ts";
import { rejectUnauthorizedNode } from "./node-status.ts";
import type { RuntimeEnvironment } from "./runtime.ts";

/**
 * Phase 2 bridge queue.
 *
 * Job kind `text.analysis.intent` is a fixture lane: the cloud-shaped intent is
 * an opaque subject ref plus an optional character count, and the receipt is
 * opaque artifact ids, counts, and an error code. This module does not call
 * Codex, read scripts, or touch Jimeng / FFmpeg / browser masters. A real
 * analysis lane would move text or provider metadata off the box; a dedicated
 * table keeps the first slice inside the "failure stays on the machine" rule.
 *
 * Lease is 120s. The holder may re-claim with the same token before it expires;
 * that extends the lease and does not rotate the token or take a different job.
 * Protocol version stays 1. Auth is the Phase 1 node token.
 *
 * This table is the on-box smoke queue. The multi-tenant authority is the
 * Phase 3 control plane (`control-plane.ts`); a node agent polls that BFF.
 */
export const BRIDGE_PROTOCOL_VERSION = 1 as const;
export const BRIDGE_JOB_KIND = "text.analysis.intent" as const;
export const BRIDGE_JOB_LEASE_TTL_MS = 120_000;
/** Pending plus claimed rows. Finished receipts do not consume the cap. */
export const BRIDGE_JOB_QUEUE_LIMIT = 32;
const BODY_LIMIT = 4_096;
const OPAQUE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const COUNT_KEY = /^[a-z][A-Za-z0-9]{0,31}$/u;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,31}$/u;
const CLAIM_TOKEN = /^[A-Za-z0-9_-]{32,64}$/u;
const JOB_ID = /^brj_[A-Za-z0-9_-]{8}$/u;
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

export type BridgeTerminalStatus = "succeeded" | "failed" | "cancelled";

export type BridgeIntent = {
  subjectRef?: string;
  charCount?: number;
};

export type BridgeResult = {
  artifactRefs?: string[];
  counts?: Record<string, number>;
  errorCode?: string;
};

export type BridgeJobOptions = {
  /** Read at request time so tests can swap the secret without remounting. */
  env?: RuntimeEnvironment;
  now?: () => Date;
};

type Failure = { status: 400 | 409 | 500; code: string; message: string };

const INVALID_BODY: Failure = { status: 400, code: "INVALID_BODY", message: "任务桥只接受这一类意图的小型 JSON" };
const CLAIM_INVALID: Failure = { status: 409, code: "CLAIM_INVALID", message: "领取凭证无效或已过期" };
const ALREADY_COMPLETE: Failure = { status: 409, code: "ALREADY_COMPLETE", message: "任务已结束，不能改写回执" };
const QUEUE_FULL: Failure = { status: 409, code: "QUEUE_FULL", message: "本机任务桥队列已满" };
const UNAVAILABLE: Failure = { status: 500, code: "BRIDGE_UNAVAILABLE", message: "任务桥暂不可用" };

type JobRow = {
  id: string;
  kind: string;
  status: string;
  intent_json: string;
  result_json: string | null;
  claim_token_hash: string | null;
  claimed_at: string | null;
  lease_expires_at: string | null;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isIntentCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000;
}

function isResultCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000_000;
}

function allowedKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

export function parseBridgeIntent(value: unknown): BridgeIntent | undefined {
  if (!isObject(value) || !allowedKeys(value, ["subjectRef", "charCount"])) return undefined;
  const intent: BridgeIntent = {};
  if ("subjectRef" in value) {
    if (typeof value.subjectRef !== "string" || !OPAQUE_REF.test(value.subjectRef)) return undefined;
    intent.subjectRef = value.subjectRef;
  }
  if ("charCount" in value) {
    if (!isIntentCount(value.charCount)) return undefined;
    intent.charCount = value.charCount;
  }
  return intent;
}

function canonicalIntent(intent: BridgeIntent): BridgeIntent {
  const stored: BridgeIntent = {};
  if (intent.subjectRef !== undefined) stored.subjectRef = intent.subjectRef;
  if (intent.charCount !== undefined) stored.charCount = intent.charCount;
  return stored;
}

export function parseBridgeResult(status: BridgeTerminalStatus, value: unknown): BridgeResult | undefined {
  if (!isObject(value) || !allowedKeys(value, ["artifactRefs", "counts", "errorCode"])) return undefined;
  const result: BridgeResult = {};
  if ("artifactRefs" in value) {
    const refs = value.artifactRefs;
    if (!Array.isArray(refs) || refs.length > 8) return undefined;
    if (!refs.every((item) => typeof item === "string" && OPAQUE_REF.test(item))) return undefined;
    result.artifactRefs = [...refs];
  }
  if ("counts" in value) {
    if (!isObject(value.counts)) return undefined;
    const entries = Object.entries(value.counts);
    if (entries.length > 8) return undefined;
    const counts: Record<string, number> = {};
    for (const [key, item] of entries) {
      if (!COUNT_KEY.test(key) || !isResultCount(item)) return undefined;
      counts[key] = item;
    }
    result.counts = counts;
  }
  if ("errorCode" in value) {
    if (typeof value.errorCode !== "string" || !ERROR_CODE.test(value.errorCode)) return undefined;
    result.errorCode = value.errorCode;
  }
  if (status === "succeeded" ? result.errorCode !== undefined : result.errorCode === undefined) return undefined;
  return result;
}

function canonicalResult(result: BridgeResult): BridgeResult {
  const stored: BridgeResult = {};
  if (result.artifactRefs) stored.artifactRefs = [...result.artifactRefs];
  if (result.counts) {
    const counts: Record<string, number> = {};
    for (const key of Object.keys(result.counts).sort()) counts[key] = result.counts[key]!;
    stored.counts = counts;
  }
  if (result.errorCode) stored.errorCode = result.errorCode;
  return stored;
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function hashesEqual(stored: string | null, presented: string): boolean {
  if (!stored || !/^[0-9a-f]{64}$/u.test(stored)) return false;
  const left = Buffer.from(stored, "hex");
  const right = Buffer.from(presented, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function newClaimToken(): string {
  return randomBytes(24).toString("base64url");
}

function immediate<T>(work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* already closed by the engine */ }
    throw error;
  }
}

function one<T>(sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...(params as never[])) as T | undefined;
}

function many<T>(sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...(params as never[])) as T[];
}

function write(sql: string, ...params: unknown[]): number {
  return Number(db.prepare(sql).run(...(params as never[])).changes ?? 0);
}

function storedIntent(text: string): BridgeIntent | undefined {
  try { return parseBridgeIntent(JSON.parse(text) as unknown); } catch { return undefined; }
}

function storedResult(status: string, text: string | null): BridgeResult | undefined {
  if (!text || !TERMINAL.has(status)) return undefined;
  try {
    const parsed = parseBridgeResult(status as BridgeTerminalStatus, JSON.parse(text) as unknown);
    return parsed ? canonicalResult(parsed) : undefined;
  } catch {
    return undefined;
  }
}

function lease(now: Date): { claimedAt: string; expiresAt: string } {
  return { claimedAt: now.toISOString(), expiresAt: new Date(now.getTime() + BRIDGE_JOB_LEASE_TTL_MS).toISOString() };
}

function activeLease(expiresAt: string | null, now: Date): boolean {
  return Boolean(expiresAt) && Date.parse(expiresAt!) > now.getTime();
}

type Claimed = {
  id: string;
  kind: typeof BRIDGE_JOB_KIND;
  status: "claimed";
  claimToken: string;
  lease: { claimedAt: string; expiresAt: string; ttlMs: typeof BRIDGE_JOB_LEASE_TTL_MS };
  intent: BridgeIntent;
};

function claimedJob(row: JobRow, claimToken: string, intent: BridgeIntent, expiresAt: string): Claimed {
  return {
    id: row.id,
    kind: BRIDGE_JOB_KIND,
    status: "claimed",
    claimToken,
    lease: {
      claimedAt: row.claimed_at ?? expiresAt,
      expiresAt,
      ttlMs: BRIDGE_JOB_LEASE_TTL_MS,
    },
    intent: canonicalIntent(intent),
  };
}

function enqueue(intent: BridgeIntent, now: Date): { id: string } | Failure {
  return immediate(() => {
    const open = one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM bridge_jobs WHERE status IN ('pending', 'claimed')",
    );
    if (Number(open?.n ?? 0) >= BRIDGE_JOB_QUEUE_LIMIT) return QUEUE_FULL;
    const id = newId("brj");
    const at = now.toISOString();
    write(
      `INSERT INTO bridge_jobs (id, kind, status, intent_json, claim_epoch, created_at, updated_at)
       VALUES (?, ?, 'pending', ?, 0, ?, ?)`,
      id, BRIDGE_JOB_KIND, JSON.stringify(canonicalIntent(intent)), at, at,
    );
    return { id };
  });
}

function claim(claimToken: string | undefined, now: Date): { job: Claimed | null } | Failure {
  return immediate(() => {
    if (claimToken) {
      const hash = tokenHash(claimToken);
      const row = one<JobRow>(
        `SELECT id, kind, status, intent_json, result_json, claim_token_hash, claimed_at, lease_expires_at
         FROM bridge_jobs WHERE claim_token_hash = ?`,
        hash,
      );
      if (!row || row.kind !== BRIDGE_JOB_KIND || !hashesEqual(row.claim_token_hash, hash)) return CLAIM_INVALID;
      if (row.status !== "claimed" || !activeLease(row.lease_expires_at, now)) return CLAIM_INVALID;
      const intent = storedIntent(row.intent_json);
      if (!intent) throw new Error("bridge intent rejected");
      const expiresAt = new Date(now.getTime() + BRIDGE_JOB_LEASE_TTL_MS).toISOString();
      const changed = write(
        `UPDATE bridge_jobs
           SET lease_expires_at = ?, claim_epoch = claim_epoch + 1, updated_at = ?
         WHERE id = ? AND status = 'claimed' AND claim_token_hash = ? AND lease_expires_at > ?`,
        expiresAt, now.toISOString(), row.id, hash, now.toISOString(),
      );
      if (changed !== 1) return CLAIM_INVALID;
      return { job: claimedJob(row, claimToken, intent, expiresAt) };
    }

    const rows = many<JobRow>(
      `SELECT id, kind, status, intent_json, result_json, claim_token_hash, claimed_at, lease_expires_at
       FROM bridge_jobs
       WHERE kind = ? AND (status = 'pending' OR (status = 'claimed' AND lease_expires_at <= ?))
       ORDER BY created_at ASC, id ASC
       LIMIT 8`,
      BRIDGE_JOB_KIND, now.toISOString(),
    );
    for (const row of rows) {
      const intent = storedIntent(row.intent_json);
      if (!intent) continue;
      const token = newClaimToken();
      const next = lease(now);
      const changed = write(
        `UPDATE bridge_jobs
           SET status = 'claimed', claim_token_hash = ?, claimed_at = ?, lease_expires_at = ?,
               claim_epoch = claim_epoch + 1, updated_at = ?
         WHERE id = ? AND (status = 'pending' OR (status = 'claimed' AND lease_expires_at <= ?))`,
        tokenHash(token), next.claimedAt, next.expiresAt, next.claimedAt, row.id, now.toISOString(),
      );
      if (changed !== 1) continue;
      return { job: claimedJob({ ...row, claimed_at: next.claimedAt }, token, intent, next.expiresAt) };
    }
    // A corrupt head row must not look like an empty queue.
    if (rows.length === 0) return { job: null };
    throw new Error("bridge claim lost its row");
  });
}

type Completed = {
  id: string;
  kind: typeof BRIDGE_JOB_KIND;
  status: BridgeTerminalStatus;
  result: BridgeResult;
};

function completedJob(id: string, status: BridgeTerminalStatus, result: BridgeResult): Completed {
  return { id, kind: BRIDGE_JOB_KIND, status, result: canonicalResult(result) };
}

function complete(input: {
  jobId: string;
  claimToken: string;
  status: BridgeTerminalStatus;
  result: BridgeResult;
  now: Date;
}): { job: Completed } | Failure {
  return immediate(() => {
    const row = one<JobRow>(
      `SELECT id, kind, status, intent_json, result_json, claim_token_hash, claimed_at, lease_expires_at
       FROM bridge_jobs WHERE id = ?`,
      input.jobId,
    );
    const hash = tokenHash(input.claimToken);
    if (!row || row.kind !== BRIDGE_JOB_KIND || !hashesEqual(row.claim_token_hash, hash)) return CLAIM_INVALID;
    if (TERMINAL.has(row.status)) {
      const previous = storedResult(row.status, row.result_json);
      if (!previous) throw new Error("bridge result rejected");
      if (row.status === input.status && JSON.stringify(previous) === JSON.stringify(canonicalResult(input.result))) {
        return { job: completedJob(row.id, input.status, previous) };
      }
      return ALREADY_COMPLETE;
    }
    if (row.status !== "claimed" || !activeLease(row.lease_expires_at, input.now)) return CLAIM_INVALID;
    const result = canonicalResult(input.result);
    const at = input.now.toISOString();
    const changed = write(
      `UPDATE bridge_jobs
         SET status = ?, result_json = ?, completed_at = ?, claim_epoch = claim_epoch + 1, updated_at = ?
       WHERE id = ? AND status = 'claimed' AND claim_token_hash = ? AND lease_expires_at > ?`,
      input.status, JSON.stringify(result), at, at, row.id, hash, at,
    );
    if (changed !== 1) return CLAIM_INVALID;
    return { job: completedJob(row.id, input.status, result) };
  });
}

async function readBody(c: Context): Promise<unknown | undefined> {
  const length = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(length) && length > BODY_LIMIT) return undefined;
  let raw = "";
  try { raw = await c.req.text(); } catch { return undefined; }
  if (raw.length > BODY_LIMIT) return undefined;
  if (!raw.trim()) return undefined;
  try { return JSON.parse(raw) as unknown; } catch { return undefined; }
}

function sendFailure(c: Context, failure: Failure) {
  return c.json({ ok: false, error: { code: failure.code, message: failure.message } }, failure.status);
}

function sendJob(c: Context, job: Claimed | Completed | { id: string; kind: typeof BRIDGE_JOB_KIND; status: "pending" } | null) {
  return c.json({ protocolVersion: BRIDGE_PROTOCOL_VERSION, ok: true as const, job });
}

/**
 * Mount the Phase 2 queue under `/bridge/*` so `/api` exposes:
 * - POST /api/bridge/jobs/fixture — token-gated local fixture only
 * - POST /api/bridge/jobs/claim
 * - POST /api/bridge/jobs/complete
 */
export function mountBridgeJobs(app: Hono, options: BridgeJobOptions = {}): void {
  const envOf = () => options.env ?? process.env;
  const nowOf = () => options.now?.() ?? new Date();

  app.use("/bridge/*", async (c, next) => {
    const denied = rejectUnauthorizedNode(c, envOf());
    if (denied) return denied;
    await next();
  });

  const guard = async (c: Context, work: () => Response | Promise<Response>) => {
    try { return await work(); } catch { return sendFailure(c, UNAVAILABLE); }
  };

  app.post("/bridge/jobs/fixture", (c) => guard(c, async () => {
    const body = await readBody(c);
    if (!isObject(body) || !allowedKeys(body, ["kind", "intent"]) || body.kind !== BRIDGE_JOB_KIND) return sendFailure(c, INVALID_BODY);
    const intent = parseBridgeIntent(body.intent);
    if (!intent) return sendFailure(c, INVALID_BODY);
    const queued = enqueue(intent, nowOf());
    if ("status" in queued) return sendFailure(c, queued);
    return sendJob(c, { id: queued.id, kind: BRIDGE_JOB_KIND, status: "pending" });
  }));

  app.post("/bridge/jobs/claim", (c) => guard(c, async () => {
    const length = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(length) && length > BODY_LIMIT) return sendFailure(c, INVALID_BODY);
    const raw = await c.req.text();
    if (raw.length > BODY_LIMIT) return sendFailure(c, INVALID_BODY);
    let parsed: unknown;
    if (!raw.trim()) parsed = undefined;
    else {
      try { parsed = JSON.parse(raw) as unknown; } catch { return sendFailure(c, INVALID_BODY); }
    }
    let claimToken: string | undefined;
    if (parsed !== undefined) {
      if (!isObject(parsed) || !allowedKeys(parsed, ["claimToken"])) return sendFailure(c, INVALID_BODY);
      if ("claimToken" in parsed) {
        if (typeof parsed.claimToken !== "string" || !CLAIM_TOKEN.test(parsed.claimToken)) return sendFailure(c, CLAIM_INVALID);
        claimToken = parsed.claimToken;
      }
    }
    const claimed = claim(claimToken, nowOf());
    if ("status" in claimed) return sendFailure(c, claimed);
    return sendJob(c, claimed.job);
  }));

  app.post("/bridge/jobs/complete", (c) => guard(c, async () => {
    const body = await readBody(c);
    if (!isObject(body) || !allowedKeys(body, ["jobId", "claimToken", "status", "result"])) return sendFailure(c, INVALID_BODY);
    if (!("jobId" in body) || !("claimToken" in body) || !("status" in body) || !("result" in body)) return sendFailure(c, INVALID_BODY);
    const status = body.status;
    if (status !== "succeeded" && status !== "failed" && status !== "cancelled") return sendFailure(c, INVALID_BODY);
    const result = parseBridgeResult(status, body.result);
    if (!result) return sendFailure(c, INVALID_BODY);
    if (typeof body.jobId !== "string" || typeof body.claimToken !== "string") return sendFailure(c, CLAIM_INVALID);
    if (!JOB_ID.test(body.jobId) || !CLAIM_TOKEN.test(body.claimToken)) return sendFailure(c, CLAIM_INVALID);
    const done = complete({ jobId: body.jobId, claimToken: body.claimToken, status, result, now: nowOf() });
    if ("status" in done) return sendFailure(c, done);
    return sendJob(c, done.job);
  }));
}
