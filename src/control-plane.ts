import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { db, newId } from "./db.ts";
import {
  BRIDGE_JOB_KIND,
  parseBridgeIntent,
  parseBridgeResult,
  type BridgeIntent,
  type BridgeResult,
  type BridgeTerminalStatus,
} from "./bridge-jobs.ts";
import type { RuntimeEnvironment } from "./runtime.ts";

/**
 * Phase 3 thin control-plane BFF.
 *
 * The cloud side owns the intent queue. One paired node polls claim/complete.
 * Phase 2 `bridge_jobs` stays the on-box smoke queue and is not consulted here.
 *
 * Pairing is one-to-one and short-lived: the code binds a user, a tenant, and
 * an origin; only hashes of the code, the node credential, and the claim token
 * are stored. The claim token is derived from the node credential and the
 * attempt id. Renewing with the same token extends one lease; a stale
 * renewEpoch does not. An expired lease is claimed again as a new attempt.
 * The logical intent, the attempt, and the outcome are separate rows.
 *
 * Protocol header `X-Starforge-Protocol: 1` is required after auth. Any other
 * value fails closed. Origin, workspace, and session must match the pairing.
 *
 * Phase 5 account sessions are the product login. A user registers with email
 * and password, receives an opaque bearer (also set as an HttpOnly cookie),
 * and calls the same user routes. The server stores scrypt hashes and session
 * token hashes only. KERNEL_CONTROL_TOKEN remains a deprecated bootstrap that
 * maps to the env tenant and user when it is set. With neither a live session
 * nor that bootstrap, user routes stay closed.
 */
export const CONTROL_PROTOCOL_VERSION = 1 as const;
export const CONTROL_INTENT_KIND = BRIDGE_JOB_KIND;
export const CONTROL_CAPABILITY = "intent:claim" as const;
export const CONTROL_LEASE_TTL_MS = 120_000;
export const CONTROL_PAIRING_TTL_MS = 300_000;
export const CONTROL_QUEUE_LIMIT = 32;
export const CONTROL_PROTOCOL_HEADER = "x-starforge-protocol";
export const CONTROL_ORIGIN_HEADER = "x-starforge-origin";
export const CONTROL_WORKSPACE_HEADER = "x-starforge-workspace";
export const CONTROL_SESSION_HEADER = "x-starforge-session";
export const CONTROL_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const CONTROL_SESSION_COOKIE = "starforge_session";

const BODY_LIMIT = 4_096;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const PAIRING_ID = /^cnp_[A-Za-z0-9_-]{8}$/u;
const INTENT_ID = /^cin_[A-Za-z0-9_-]{8}$/u;
const ATTEMPT_ID = /^cat_[A-Za-z0-9_-]{8}$/u;
const PAIRING_CODE = /^cpc_[A-Za-z0-9_-]{24}$/u;
const NODE_CREDENTIAL = /^cnk_[A-Za-z0-9_-]{43}$/u;
const CLAIM_TOKEN = /^[A-Za-z0-9_-]{32,64}$/u;
const SESSION_TOKEN = /^cst_[A-Za-z0-9_-]{43}$/u;
const EMAIL = /^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,188}\.[a-z]{2,24}$/u;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;
const SCRYPT_PARAMS = `scrypt$N=${SCRYPT_N},r=${SCRYPT_R},p=${SCRYPT_P},keylen=${SCRYPT_KEYLEN}`;
const DUMMY_SALT = Buffer.from("5a".repeat(16), "hex");
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

export type ControlPlaneOptions = {
  /** Read at request time so tests can swap secrets without remounting. */
  env?: RuntimeEnvironment;
  now?: () => Date;
};

type Failure = { status: 400 | 401 | 403 | 404 | 409 | 426 | 500; code: string; message: string };
type Identity = {
  tenantId: string;
  userId: string;
  sessionId?: string;
  email: string | null;
  auth: "session" | "bootstrap";
};
type Op<T> = { ok: true; value: T } | { ok: false; failure: Failure };

type PairedNode = {
  pairingId: string;
  nodeId: string;
  tenantId: string;
  userId: string;
  origin: string;
  credential: string;
  capabilities: string[];
};

type PairingRow = {
  id: string;
  tenant_id: string;
  user_id: string;
  origin: string;
  code_hash: string | null;
  capabilities_json: string;
  status: string;
  node_id: string | null;
  credential_hash: string | null;
  expires_at: string;
  revoked_at: string | null;
};

type IntentRow = {
  id: string;
  tenant_id: string;
  user_id: string;
  kind: string;
  status: string;
  intent_json: string;
  created_at: string;
  updated_at: string;
};

type AttemptRow = {
  id: string;
  intent_id: string;
  node_id: string;
  claim_token_hash: string;
  status: string;
  claimed_at: string;
  lease_expires_at: string;
  renew_epoch: number;
};

type OutcomeRow = {
  id: string;
  intent_id: string;
  attempt_id: string;
  status: string;
  result_json: string;
  created_at: string;
};

const UNAUTHORIZED: Failure = { status: 401, code: "UNAUTHORIZED", message: "未授权" };
const PROTOCOL_UPGRADE: Failure = { status: 426, code: "PROTOCOL_UPGRADE", message: "控制面协议需要升级，已拒绝继续" };
const INVALID_BODY: Failure = { status: 400, code: "INVALID_BODY", message: "控制面只接受预定形状的小型 JSON" };
const ORIGIN_MISMATCH: Failure = { status: 403, code: "ORIGIN_MISMATCH", message: "来源与配对不一致" };
const WORKSPACE_MISMATCH: Failure = { status: 403, code: "WORKSPACE_MISMATCH", message: "工作区与配对不一致" };
const SESSION_MISMATCH: Failure = { status: 403, code: "SESSION_MISMATCH", message: "会话与配对节点不一致" };
const CAPABILITY_DENIED: Failure = { status: 403, code: "CAPABILITY_DENIED", message: "节点没有领取权限" };
const CLAIM_INVALID: Failure = { status: 409, code: "CLAIM_INVALID", message: "领取凭证无效或已过期" };
const RENEW_REPLAY: Failure = { status: 409, code: "RENEW_REPLAY", message: "续租序号已过期" };
const ALREADY_COMPLETE: Failure = { status: 409, code: "ALREADY_COMPLETE", message: "任务已结束，不能改写回执" };
const QUEUE_FULL: Failure = { status: 409, code: "QUEUE_FULL", message: "控制面意图队列已满" };
const PAIRING_INVALID: Failure = { status: 409, code: "PAIRING_INVALID", message: "配对码无效、已使用或已过期" };
const NODE_ALREADY_PAIRED: Failure = { status: 409, code: "NODE_ALREADY_PAIRED", message: "该租户已有一台配对节点" };
const INTENT_NOT_FOUND: Failure = { status: 404, code: "NOT_FOUND", message: "意图不存在" };
const PAIRING_NOT_FOUND: Failure = { status: 404, code: "NOT_FOUND", message: "配对不存在" };
const UNAVAILABLE: Failure = { status: 500, code: "CONTROL_UNAVAILABLE", message: "控制面暂不可用" };
const EMAIL_TAKEN: Failure = { status: 409, code: "EMAIL_TAKEN", message: "该邮箱已注册" };

type SessionRow = {
  id: string;
  user_id: string;
  tenant_id: string;
  token_hash: string;
  expires_at: string;
  revoked_at: string | null;
  email: string;
  user_tenant_id: string;
};

type IssuedSession = { identity: Identity; token: string; expiresAt: string };
type SessionLookup = { kind: "none" } | { kind: "invalid" } | { kind: "live"; identity: Identity };

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function allowedKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function hashesEqual(stored: string | null, presented: string): boolean {
  if (!stored || !/^[0-9a-f]{64}$/u.test(stored) || !/^[0-9a-f]{64}$/u.test(presented)) return false;
  const left = Buffer.from(stored, "hex");
  const right = Buffer.from(presented, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function bearerToken(header: string | undefined): string {
  if (!header || header.length > 1024) return "";
  const match = /^Bearer\s+(\S+)$/iu.exec(header.trim());
  const token = match?.[1] ?? "";
  return token.length > 512 ? "" : token;
}

function controlAccountAuthEnabled(env: RuntimeEnvironment): boolean {
  return env.KERNEL_CONTROL_AUTH === "1";
}

function controlTokenAccepted(presented: string, env: RuntimeEnvironment): boolean {
  const expected = env.KERNEL_CONTROL_TOKEN?.trim() ?? "";
  if (expected.length === 0 || presented.length === 0) return false;
  // Session bearers are cst_… and are never the bootstrap secret.
  if (SESSION_TOKEN.test(expected) || SESSION_TOKEN.test(presented)) return false;
  const left = createHash("sha256").update(presented, "utf8").digest();
  const right = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(left, right);
}

function readIdentity(env: RuntimeEnvironment): Identity | undefined {
  const tenantId = env.KERNEL_CONTROL_TENANT_ID?.trim() ?? "";
  const userId = env.KERNEL_CONTROL_USER_ID?.trim() ?? "";
  if (!OPAQUE_ID.test(tenantId) || !OPAQUE_ID.test(userId)) return undefined;
  return { tenantId, userId, email: null, auth: "bootstrap" };
}

function cookieToken(header: string | undefined): string {
  if (!header || header.length > 4096) return "";
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq) !== CONTROL_SESSION_COOKIE) continue;
    const token = trimmed.slice(eq + 1);
    return token.length > 512 ? "" : token;
  }
  return "";
}

function presentedCredential(c: Context): string {
  if (c.req.header("authorization") !== undefined) return bearerToken(c.req.header("authorization"));
  return cookieToken(c.req.header("cookie"));
}

function hashPassword(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function normalizeEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > 254 || email.includes("..")) return undefined;
  if (!EMAIL.test(email)) return undefined;
  return email;
}

function acceptablePassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 8 && value.length <= 128 && !value.includes("\0");
}

function newSessionToken(): string {
  return `cst_${randomBytes(32).toString("base64url")}`;
}

function sessionCookie(token: string, maxAgeSeconds: number): string {
  return `${CONTROL_SESSION_COOKIE}=${token}; HttpOnly; Path=/api/v1; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function loadSession(token: string): SessionRow | undefined {
  if (!SESSION_TOKEN.test(token)) return undefined;
  const hash = tokenHash(token);
  const row = one<SessionRow>(
    `SELECT s.id, s.user_id, s.tenant_id, s.token_hash, s.expires_at, s.revoked_at, u.email, u.tenant_id AS user_tenant_id
     FROM control_sessions s
     JOIN control_users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
    hash,
  );
  if (!row || !hashesEqual(row.token_hash, hash)) return undefined;
  if (row.tenant_id !== row.user_tenant_id) return undefined;
  if (!OPAQUE_ID.test(row.tenant_id) || !OPAQUE_ID.test(row.user_id)) return undefined;
  return row;
}

function sessionIdentity(row: SessionRow): Identity {
  return {
    tenantId: row.tenant_id,
    userId: row.user_id,
    sessionId: row.id,
    email: row.email,
    auth: "session",
  };
}

function lookupSession(token: string, now: Date, authEnabled: boolean): SessionLookup {
  if (!authEnabled || !SESSION_TOKEN.test(token)) return { kind: "none" };
  const row = loadSession(token);
  if (!row || row.revoked_at || !activeLease(row.expires_at, now)) return { kind: "invalid" };
  return { kind: "live", identity: sessionIdentity(row) };
}

function passwordsMatch(actual: Buffer, storedHash: string | undefined, params: string | undefined): boolean {
  if (params !== SCRYPT_PARAMS || !storedHash || !/^[0-9a-f]{64}$/u.test(storedHash)) return false;
  const expected = Buffer.from(storedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function canonicalOrigin(value: string | undefined): string | undefined {
  if (!value || value.length > 200) return undefined;
  let url: URL;
  try { url = new URL(value.trim()); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  if (url.pathname !== "/" || url.search || url.hash) return undefined;
  return url.origin;
}

function canonicalIntent(intent: BridgeIntent): BridgeIntent {
  const stored: BridgeIntent = {};
  if (intent.subjectRef !== undefined) stored.subjectRef = intent.subjectRef;
  if (intent.charCount !== undefined) stored.charCount = intent.charCount;
  return stored;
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

function storedIntent(text: string): BridgeIntent | undefined {
  try {
    const parsed = parseBridgeIntent(JSON.parse(text) as unknown);
    return parsed ? canonicalIntent(parsed) : undefined;
  } catch {
    return undefined;
  }
}

function storedResult(status: string, text: string): BridgeResult | undefined {
  if (!TERMINAL.has(status)) return undefined;
  try {
    const parsed = parseBridgeResult(status as BridgeTerminalStatus, JSON.parse(text) as unknown);
    return parsed ? canonicalResult(parsed) : undefined;
  } catch {
    return undefined;
  }
}

function capabilitiesOf(text: string): string[] | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    if (!Array.isArray(value) || value.length !== 1 || value[0] !== CONTROL_CAPABILITY) return undefined;
    return [CONTROL_CAPABILITY];
  } catch {
    return undefined;
  }
}

function deriveClaimToken(credential: string, attemptId: string): string {
  return createHmac("sha256", credential).update(`intent:claim\0${attemptId}`).digest("base64url");
}

function claimTokenMatches(node: PairedNode, attemptId: string, presented: string, storedHash: string): boolean {
  const derived = tokenHash(deriveClaimToken(node.credential, attemptId));
  const given = tokenHash(presented);
  return hashesEqual(storedHash, derived) && hashesEqual(storedHash, given);
}

function newCode(): string {
  return `cpc_${randomBytes(18).toString("base64url")}`;
}

function newCredential(): string {
  return `cnk_${randomBytes(32).toString("base64url")}`;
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

function activeLease(expiresAt: string | null, now: Date): boolean {
  return Boolean(expiresAt) && Date.parse(expiresAt!) > now.getTime();
}

function headerValue(c: Context, name: string, max: number): string {
  const value = c.req.header(name);
  if (!value || value.length > max) return "";
  return value.trim();
}

function protocolOk(c: Context): boolean {
  return headerValue(c, CONTROL_PROTOCOL_HEADER, 16) === String(CONTROL_PROTOCOL_VERSION);
}

function prepare(c: Context): void {
  c.header("cache-control", "no-store");
  c.header(CONTROL_PROTOCOL_HEADER, String(CONTROL_PROTOCOL_VERSION));
}

function sendFailure(c: Context, failure: Failure): Response {
  prepare(c);
  if (failure.status === 401) c.header("www-authenticate", "Bearer");
  return c.json({ ok: false, error: { code: failure.code, message: failure.message } }, failure.status);
}

function sendOk(c: Context, body: Record<string, unknown>): Response {
  prepare(c);
  return c.json({ protocolVersion: CONTROL_PROTOCOL_VERSION, ok: true as const, ...body });
}

async function readRaw(c: Context): Promise<string | Failure> {
  const length = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(length) && length > BODY_LIMIT) return INVALID_BODY;
  let raw = "";
  try { raw = await c.req.text(); } catch { return INVALID_BODY; }
  if (raw.length > BODY_LIMIT) return INVALID_BODY;
  return raw;
}

function authedIdentity(c: Context, env: RuntimeEnvironment, now: Date): Identity | Response {
  const presented = presentedCredential(c);
  const session = lookupSession(presented, now, controlAccountAuthEnabled(env));
  if (session.kind === "invalid") return sendFailure(c, UNAUTHORIZED);
  if (session.kind === "live") {
    if (!protocolOk(c)) return sendFailure(c, PROTOCOL_UPGRADE);
    return session.identity;
  }
  if (!controlTokenAccepted(presented, env)) return sendFailure(c, UNAUTHORIZED);
  if (!protocolOk(c)) return sendFailure(c, PROTOCOL_UPGRADE);
  const identity = readIdentity(env);
  if (!identity) return sendFailure(c, UNAUTHORIZED);
  return identity;
}

function findNode(token: string): PairedNode | undefined {
  if (!NODE_CREDENTIAL.test(token)) return undefined;
  const hash = tokenHash(token);
  const row = one<PairingRow>(
    `SELECT id, tenant_id, user_id, origin, code_hash, capabilities_json, status, node_id, credential_hash, expires_at, revoked_at
     FROM control_pairings WHERE credential_hash = ?`,
    hash,
  );
  if (!row || row.status !== "completed" || row.revoked_at || !row.node_id) return undefined;
  if (!hashesEqual(row.credential_hash, hash)) return undefined;
  return {
    pairingId: row.id,
    nodeId: row.node_id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    origin: row.origin,
    credential: token,
    capabilities: capabilitiesOf(row.capabilities_json) ?? [],
  };
}

function openNode(c: Context): PairedNode | Response {
  const node = findNode(bearerToken(c.req.header("authorization")));
  if (!node) return sendFailure(c, UNAUTHORIZED);
  if (!protocolOk(c)) return sendFailure(c, PROTOCOL_UPGRADE);
  if (node.capabilities.length !== 1 || node.capabilities[0] !== CONTROL_CAPABILITY) return sendFailure(c, CAPABILITY_DENIED);
  const origin = canonicalOrigin(headerValue(c, CONTROL_ORIGIN_HEADER, 200));
  if (!origin || origin !== node.origin) return sendFailure(c, ORIGIN_MISMATCH);
  if (headerValue(c, CONTROL_WORKSPACE_HEADER, 80) !== node.tenantId) return sendFailure(c, WORKSPACE_MISMATCH);
  if (headerValue(c, CONTROL_SESSION_HEADER, 80) !== node.nodeId) return sendFailure(c, SESSION_MISMATCH);
  return node;
}

function createPairing(identity: Identity, origin: string, now: Date): Op<{ id: string; code: string; expiresAt: string }> {
  return immediate(() => {
    const id = newId("cnp");
    const code = newCode();
    const at = now.toISOString();
    const expiresAt = new Date(now.getTime() + CONTROL_PAIRING_TTL_MS).toISOString();
    write(
      `INSERT INTO control_pairings (
         id, tenant_id, user_id, origin, code_hash, capabilities_json, status, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      id, identity.tenantId, identity.userId, origin, tokenHash(code), JSON.stringify([CONTROL_CAPABILITY]), expiresAt, at,
    );
    return { ok: true, value: { id, code, expiresAt } };
  });
}

function finishPairing(code: string, origin: string, now: Date): Op<{
  id: string;
  pairingId: string;
  tenantId: string;
  origin: string;
  credential: string;
}> {
  return immediate(() => {
    const hash = tokenHash(code);
    const row = one<PairingRow>(
      `SELECT id, tenant_id, user_id, origin, code_hash, capabilities_json, status, node_id, credential_hash, expires_at, revoked_at
       FROM control_pairings WHERE code_hash = ?`,
      hash,
    );
    if (!row || row.status !== "open" || !hashesEqual(row.code_hash, hash) || !capabilitiesOf(row.capabilities_json)) {
      return { ok: false, failure: PAIRING_INVALID };
    }
    if (!activeLease(row.expires_at, now)) {
      write(
        `UPDATE control_pairings SET status = 'expired', code_hash = NULL WHERE id = ? AND status = 'open'`,
        row.id,
      );
      return { ok: false, failure: PAIRING_INVALID };
    }
    if (origin !== row.origin) return { ok: false, failure: ORIGIN_MISMATCH };
    const existing = one<{ id: string }>(
      `SELECT id FROM control_pairings WHERE tenant_id = ? AND status = 'completed' AND revoked_at IS NULL`,
      row.tenant_id,
    );
    if (existing) return { ok: false, failure: NODE_ALREADY_PAIRED };
    const nodeId = newId("cnd");
    const credential = newCredential();
    const at = now.toISOString();
    const changed = write(
      `UPDATE control_pairings
         SET status = 'completed', node_id = ?, credential_hash = ?, code_hash = NULL, completed_at = ?
       WHERE id = ? AND status = 'open' AND code_hash = ? AND expires_at > ?`,
      nodeId, tokenHash(credential), at, row.id, hash, at,
    );
    if (changed !== 1) return { ok: false, failure: PAIRING_INVALID };
    return {
      ok: true,
      value: { id: nodeId, pairingId: row.id, tenantId: row.tenant_id, origin: row.origin, credential },
    };
  });
}

function revokePairing(id: string, identity: Identity, now: Date): Op<{ id: string; status: "revoked" }> {
  return immediate(() => {
    const row = one<{ id: string; status: string }>(
      `SELECT id, status FROM control_pairings WHERE id = ? AND tenant_id = ? AND user_id = ?`,
      id, identity.tenantId, identity.userId,
    );
    if (!row) return { ok: false, failure: PAIRING_NOT_FOUND };
    if (row.status !== "revoked") {
      write(
        `UPDATE control_pairings
           SET status = 'revoked', code_hash = NULL, revoked_at = ?
         WHERE id = ? AND tenant_id = ? AND user_id = ? AND status != 'revoked'`,
        now.toISOString(), id, identity.tenantId, identity.userId,
      );
    }
    return { ok: true, value: { id, status: "revoked" as const } };
  });
}

function enqueue(identity: Identity, intent: BridgeIntent, now: Date): Op<{ id: string }> {
  return immediate(() => {
    const open = one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM control_intents WHERE tenant_id = ? AND status IN ('pending', 'claimed')`,
      identity.tenantId,
    );
    if (Number(open?.n ?? 0) >= CONTROL_QUEUE_LIMIT) return { ok: false, failure: QUEUE_FULL };
    const id = newId("cin");
    const at = now.toISOString();
    write(
      `INSERT INTO control_intents (id, tenant_id, user_id, kind, status, intent_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
      id, identity.tenantId, identity.userId, CONTROL_INTENT_KIND, JSON.stringify(canonicalIntent(intent)), at, at,
    );
    return { ok: true, value: { id } };
  });
}

type Claimed = {
  id: string;
  attemptId: string;
  kind: typeof CONTROL_INTENT_KIND;
  status: "claimed";
  claimToken: string;
  lease: { claimedAt: string; expiresAt: string; ttlMs: typeof CONTROL_LEASE_TTL_MS; renewEpoch: number };
  intent: BridgeIntent;
};

function claimedView(intent: IntentRow, attempt: AttemptRow, claimToken: string, intentBody: BridgeIntent, expiresAt: string, renewEpoch: number): Claimed {
  return {
    id: intent.id,
    attemptId: attempt.id,
    kind: CONTROL_INTENT_KIND,
    status: "claimed",
    claimToken,
    lease: {
      claimedAt: attempt.claimed_at,
      expiresAt,
      ttlMs: CONTROL_LEASE_TTL_MS,
      renewEpoch,
    },
    intent: canonicalIntent(intentBody),
  };
}

type AttemptJoin = AttemptRow & {
  kind: string;
  intent_status: string;
  intent_json: string;
  tenant_id: string;
};

function loadAttempt(hash: string): AttemptJoin | undefined {
  return one<AttemptJoin>(
    `SELECT a.id, a.intent_id, a.node_id, a.claim_token_hash, a.status, a.claimed_at, a.lease_expires_at, a.renew_epoch,
            i.kind, i.status AS intent_status, i.intent_json, i.tenant_id
     FROM control_intent_attempts a
     JOIN control_intents i ON i.id = a.intent_id
     WHERE a.claim_token_hash = ?`,
    hash,
  );
}

function renew(node: PairedNode, claimToken: string, renewEpoch: number | undefined, now: Date): Op<Claimed> {
  return immediate(() => {
    const hash = tokenHash(claimToken);
    const row = loadAttempt(hash);
    if (!row || row.kind !== CONTROL_INTENT_KIND || row.tenant_id !== node.tenantId || row.node_id !== node.nodeId) {
      return { ok: false, failure: CLAIM_INVALID };
    }
    if (!claimTokenMatches(node, row.id, claimToken, row.claim_token_hash)) return { ok: false, failure: CLAIM_INVALID };
    if (row.status !== "open" || row.intent_status !== "claimed" || !activeLease(row.lease_expires_at, now)) {
      return { ok: false, failure: CLAIM_INVALID };
    }
    if (renewEpoch !== undefined && renewEpoch !== row.renew_epoch) return { ok: false, failure: RENEW_REPLAY };
    const intentBody = storedIntent(row.intent_json);
    if (!intentBody) throw new Error("control intent rejected");
    const expiresAt = new Date(now.getTime() + CONTROL_LEASE_TTL_MS).toISOString();
    const at = now.toISOString();
    const changed = write(
      `UPDATE control_intent_attempts
         SET lease_expires_at = ?, renew_epoch = renew_epoch + 1, updated_at = ?
       WHERE id = ? AND status = 'open' AND node_id = ? AND claim_token_hash = ? AND lease_expires_at > ?
         AND renew_epoch = ?`,
      expiresAt, at, row.id, node.nodeId, hash, at, row.renew_epoch,
    );
    if (changed !== 1) return { ok: false, failure: CLAIM_INVALID };
    const intent: IntentRow = {
      id: row.intent_id,
      tenant_id: row.tenant_id,
      user_id: node.userId,
      kind: row.kind,
      status: "claimed",
      intent_json: row.intent_json,
      created_at: row.claimed_at,
      updated_at: at,
    };
    return { ok: true, value: claimedView(intent, row, claimToken, intentBody, expiresAt, row.renew_epoch + 1) };
  });
}

function claimNext(node: PairedNode, now: Date): Op<Claimed | null> {
  return immediate(() => {
    const rows = many<IntentRow>(
      `SELECT id, tenant_id, user_id, kind, status, intent_json, created_at, updated_at
       FROM control_intents
       WHERE tenant_id = ? AND kind = ? AND status IN ('pending', 'claimed')
         AND NOT EXISTS (
           SELECT 1 FROM control_intent_attempts a
           WHERE a.intent_id = control_intents.id AND a.status = 'open' AND a.lease_expires_at > ?
         )
       ORDER BY created_at ASC, id ASC
       LIMIT 8`,
      node.tenantId, CONTROL_INTENT_KIND, now.toISOString(),
    );
    for (const row of rows) {
      const intentBody = storedIntent(row.intent_json);
      if (!intentBody) continue;
      const at = now.toISOString();
      write(
        `UPDATE control_intent_attempts
           SET status = 'expired', updated_at = ?
         WHERE intent_id = ? AND status = 'open' AND lease_expires_at <= ?`,
        at, row.id, at,
      );
      const changed = write(
        `UPDATE control_intents
           SET status = 'claimed', updated_at = ?
         WHERE id = ? AND tenant_id = ? AND status IN ('pending', 'claimed')
           AND NOT EXISTS (
             SELECT 1 FROM control_intent_attempts a
             WHERE a.intent_id = control_intents.id AND a.status = 'open' AND a.lease_expires_at > ?
           )`,
        at, row.id, node.tenantId, at,
      );
      if (changed !== 1) continue;
      const attemptId = newId("cat");
      const claimToken = deriveClaimToken(node.credential, attemptId);
      const expiresAt = new Date(now.getTime() + CONTROL_LEASE_TTL_MS).toISOString();
      write(
        `INSERT INTO control_intent_attempts (
           id, intent_id, node_id, claim_token_hash, status, claimed_at, lease_expires_at, renew_epoch, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'open', ?, ?, 0, ?, ?)`,
        attemptId, row.id, node.nodeId, tokenHash(claimToken), at, expiresAt, at, at,
      );
      const attempt: AttemptRow = {
        id: attemptId,
        intent_id: row.id,
        node_id: node.nodeId,
        claim_token_hash: tokenHash(claimToken),
        status: "open",
        claimed_at: at,
        lease_expires_at: expiresAt,
        renew_epoch: 0,
      };
      return { ok: true, value: claimedView(row, attempt, claimToken, intentBody, expiresAt, 0) };
    }
    if (rows.length === 0) return { ok: true, value: null };
    throw new Error("control claim lost its row");
  });
}

type Completed = {
  id: string;
  attemptId: string;
  kind: typeof CONTROL_INTENT_KIND;
  status: BridgeTerminalStatus;
  outcome: { id: string; attemptId: string; status: BridgeTerminalStatus; result: BridgeResult };
};

function completedView(intentId: string, attemptId: string, outcome: OutcomeRow, result: BridgeResult): Completed {
  const status = outcome.status as BridgeTerminalStatus;
  return {
    id: intentId,
    attemptId,
    kind: CONTROL_INTENT_KIND,
    status,
    outcome: { id: outcome.id, attemptId, status, result: canonicalResult(result) },
  };
}

function complete(node: PairedNode, input: {
  intentId: string;
  attemptId: string;
  claimToken: string;
  status: BridgeTerminalStatus;
  result: BridgeResult;
  now: Date;
}): Op<Completed> {
  return immediate(() => {
    const hash = tokenHash(input.claimToken);
    const row = loadAttempt(hash);
    if (!row || row.kind !== CONTROL_INTENT_KIND || row.tenant_id !== node.tenantId || row.node_id !== node.nodeId) {
      return { ok: false, failure: CLAIM_INVALID };
    }
    if (row.id !== input.attemptId || row.intent_id !== input.intentId) return { ok: false, failure: CLAIM_INVALID };
    if (!claimTokenMatches(node, row.id, input.claimToken, row.claim_token_hash)) return { ok: false, failure: CLAIM_INVALID };
    const result = canonicalResult(input.result);
    if (row.status === "completed" || TERMINAL.has(row.intent_status)) {
      const outcome = one<OutcomeRow>(
        `SELECT id, intent_id, attempt_id, status, result_json, created_at
         FROM control_intent_outcomes WHERE attempt_id = ?`,
        row.id,
      );
      if (!outcome || outcome.intent_id !== row.intent_id) {
        if (TERMINAL.has(row.intent_status) && row.status !== "completed") return { ok: false, failure: CLAIM_INVALID };
        throw new Error("control outcome rejected");
      }
      const previous = storedResult(outcome.status, outcome.result_json);
      if (!previous) throw new Error("control outcome rejected");
      if (outcome.status === input.status && JSON.stringify(previous) === JSON.stringify(result)) {
        return { ok: true, value: completedView(row.intent_id, row.id, outcome, previous) };
      }
      return { ok: false, failure: ALREADY_COMPLETE };
    }
    if (row.status !== "open" || !activeLease(row.lease_expires_at, input.now)) return { ok: false, failure: CLAIM_INVALID };
    const at = input.now.toISOString();
    const attemptChanged = write(
      `UPDATE control_intent_attempts
         SET status = 'completed', updated_at = ?
       WHERE id = ? AND status = 'open' AND node_id = ? AND claim_token_hash = ? AND lease_expires_at > ?`,
      at, row.id, node.nodeId, hash, at,
    );
    if (attemptChanged !== 1) return { ok: false, failure: CLAIM_INVALID };
    const intentChanged = write(
      `UPDATE control_intents
         SET status = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND status = 'claimed'`,
      input.status, at, row.intent_id, node.tenantId,
    );
    if (intentChanged !== 1) return { ok: false, failure: CLAIM_INVALID };
    const outcomeId = newId("cot");
    write(
      `INSERT INTO control_intent_outcomes (id, intent_id, attempt_id, status, result_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      outcomeId, row.intent_id, row.id, input.status, JSON.stringify(result), at,
    );
    const outcome: OutcomeRow = {
      id: outcomeId,
      intent_id: row.intent_id,
      attempt_id: row.id,
      status: input.status,
      result_json: JSON.stringify(result),
      created_at: at,
    };
    return { ok: true, value: completedView(row.intent_id, row.id, outcome, result) };
  });
}

function visibleAttemptStatus(attempt: AttemptRow, now: Date): "open" | "expired" | "completed" {
  if (attempt.status === "open" && !activeLease(attempt.lease_expires_at, now)) return "expired";
  if (attempt.status === "expired" || attempt.status === "completed" || attempt.status === "open") return attempt.status;
  return "expired";
}

function readIntent(identity: Identity, id: string, now: Date): Op<Record<string, unknown>> {
  const row = one<IntentRow>(
    `SELECT id, tenant_id, user_id, kind, status, intent_json, created_at, updated_at
     FROM control_intents WHERE id = ? AND tenant_id = ? AND user_id = ?`,
    id, identity.tenantId, identity.userId,
  );
  if (!row || row.kind !== CONTROL_INTENT_KIND) return { ok: false, failure: INTENT_NOT_FOUND };
  const intentBody = storedIntent(row.intent_json);
  if (!intentBody) throw new Error("control intent rejected");
  const attempt = one<AttemptRow>(
    `SELECT id, intent_id, node_id, claim_token_hash, status, claimed_at, lease_expires_at, renew_epoch
     FROM control_intent_attempts WHERE intent_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
    row.id,
  );
  const outcome = one<OutcomeRow>(
    `SELECT id, intent_id, attempt_id, status, result_json, created_at
     FROM control_intent_outcomes WHERE intent_id = ?`,
    row.id,
  );
  const outcomeResult = outcome ? storedResult(outcome.status, outcome.result_json) : undefined;
  if (outcome && !outcomeResult) throw new Error("control outcome rejected");
  const attemptStatus = attempt ? visibleAttemptStatus(attempt, now) : null;
  let status = outcome ? outcome.status : row.status;
  if (!outcome && status === "claimed" && attemptStatus === "expired") status = "pending";
  return {
    ok: true,
    value: {
      id: row.id,
      kind: CONTROL_INTENT_KIND,
      status,
      intent: intentBody,
      attempt: attempt ? {
        id: attempt.id,
        nodeId: attempt.node_id,
        status: attemptStatus,
        lease: {
          claimedAt: attempt.claimed_at,
          expiresAt: attempt.lease_expires_at,
          ttlMs: CONTROL_LEASE_TTL_MS,
          renewEpoch: attempt.renew_epoch,
        },
      } : null,
      outcome: outcome && outcomeResult ? {
        id: outcome.id,
        attemptId: outcome.attempt_id,
        status: outcome.status,
        result: outcomeResult,
      } : null,
    },
  };
}

function parseCredentials(raw: string): { email: string; password: string } | Failure {
  let parsed: unknown;
  try { parsed = JSON.parse(raw) as unknown; } catch { return INVALID_BODY; }
  if (!isObject(parsed) || !allowedKeys(parsed, ["email", "password"])) return INVALID_BODY;
  const email = normalizeEmail(parsed.email);
  if (!email || !acceptablePassword(parsed.password)) return INVALID_BODY;
  return { email, password: parsed.password };
}

function isFailure(value: { email: string; password: string } | Failure): value is Failure {
  return "status" in value;
}

function issueSession(userId: string, tenantId: string, email: string, now: Date): IssuedSession {
  const token = newSessionToken();
  const at = now.toISOString();
  const expiresAt = new Date(now.getTime() + CONTROL_SESSION_TTL_MS).toISOString();
  const sessionId = newId("css");
  write(
    `INSERT INTO control_sessions (id, user_id, tenant_id, token_hash, created_at, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    sessionId, userId, tenantId, tokenHash(token), at, expiresAt,
  );
  return {
    identity: { tenantId, userId, sessionId, email, auth: "session" },
    token,
    expiresAt,
  };
}

async function registerAccount(email: string, password: string, now: Date): Promise<Op<IssuedSession>> {
  const salt = randomBytes(16);
  const hash = await hashPassword(password, salt);
  const at = now.toISOString();
  try {
    return immediate(() => {
      const existing = one<{ id: string }>(`SELECT id FROM control_users WHERE email = ?`, email);
      if (existing) return { ok: false, failure: EMAIL_TAKEN };
      const tenantId = newId("ctn");
      const userId = newId("cus");
      write(`INSERT INTO control_tenants (id, created_at) VALUES (?, ?)`, tenantId, at);
      write(
        `INSERT INTO control_users (id, tenant_id, email, password_hash, password_salt, password_params, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        userId, tenantId, email, hash.toString("hex"), salt.toString("hex"), SCRYPT_PARAMS, at,
      );
      return { ok: true, value: issueSession(userId, tenantId, email, now) };
    });
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed: control_users\.email/u.test(error.message)) {
      return { ok: false, failure: EMAIL_TAKEN };
    }
    throw error;
  }
}

async function loginAccount(email: string, password: string, now: Date): Promise<Op<IssuedSession>> {
  const row = one<{
    id: string;
    tenant_id: string;
    email: string;
    password_hash: string;
    password_salt: string;
    password_params: string;
  }>(
    `SELECT id, tenant_id, email, password_hash, password_salt, password_params FROM control_users WHERE email = ?`,
    email,
  );
  const salt = row && /^[0-9a-f]{32}$/u.test(row.password_salt) ? Buffer.from(row.password_salt, "hex") : DUMMY_SALT;
  let actual: Buffer;
  try {
    actual = await hashPassword(password, salt);
  } catch {
    return { ok: false, failure: UNAUTHORIZED };
  }
  if (!row || !passwordsMatch(actual, row.password_hash, row.password_params)) return { ok: false, failure: UNAUTHORIZED };
  if (!OPAQUE_ID.test(row.tenant_id) || !OPAQUE_ID.test(row.id)) return { ok: false, failure: UNAUTHORIZED };
  const account = row;
  return immediate(() => ({ ok: true, value: issueSession(account.id, account.tenant_id, account.email, now) }));
}

function rotateSession(token: string, now: Date): Op<IssuedSession> {
  return immediate(() => {
    const row = loadSession(token);
    if (!row || row.revoked_at || !activeLease(row.expires_at, now)) return { ok: false, failure: UNAUTHORIZED };
    const at = now.toISOString();
    const changed = write(
      `UPDATE control_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL AND expires_at > ?`,
      at, row.id, at,
    );
    if (changed !== 1) return { ok: false, failure: UNAUTHORIZED };
    return { ok: true, value: issueSession(row.user_id, row.tenant_id, row.email, now) };
  });
}

function revokeSession(token: string, now: Date): Op<{ id: string; status: "revoked" }> {
  return immediate(() => {
    const row = loadSession(token);
    if (!row || row.revoked_at || !activeLease(row.expires_at, now)) return { ok: false, failure: UNAUTHORIZED };
    const changed = write(
      `UPDATE control_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`,
      now.toISOString(), row.id,
    );
    if (changed !== 1) return { ok: false, failure: UNAUTHORIZED };
    return { ok: true, value: { id: row.id, status: "revoked" as const } };
  });
}

function accountClosed(c: Context, env: RuntimeEnvironment): Response | undefined {
  if (!controlAccountAuthEnabled(env)) return sendFailure(c, UNAUTHORIZED);
  if (!protocolOk(c)) return sendFailure(c, PROTOCOL_UPGRADE);
  return undefined;
}

function requireLiveSession(c: Context, env: RuntimeEnvironment, now: Date): { token: string; identity: Identity } | Response {
  if (!controlAccountAuthEnabled(env)) return sendFailure(c, UNAUTHORIZED);
  const presented = presentedCredential(c);
  const session = lookupSession(presented, now, true);
  if (session.kind !== "live") return sendFailure(c, UNAUTHORIZED);
  if (!protocolOk(c)) return sendFailure(c, PROTOCOL_UPGRADE);
  return { token: presented, identity: session.identity };
}

function sendSession(c: Context, value: IssuedSession): Response {
  c.header("set-cookie", sessionCookie(value.token, Math.floor(CONTROL_SESSION_TTL_MS / 1000)));
  return sendOk(c, {
    account: {
      userId: value.identity.userId,
      tenantId: value.identity.tenantId,
      email: value.identity.email,
    },
    session: {
      token: value.token,
      expiresAt: value.expiresAt,
      ttlMs: CONTROL_SESSION_TTL_MS,
    },
  });
}

/**
 * Mount the control BFF under `/v1/*` so `/api` exposes `/api/v1/...`.
 * User routes accept an account session. KERNEL_CONTROL_TOKEN is the
 * deprecated pilot bootstrap. The node uses the pairing credential.
 */
export function mountControlPlane(app: Hono, options: ControlPlaneOptions = {}): void {
  const envOf = () => options.env ?? process.env;
  const nowOf = () => options.now?.() ?? new Date();
  const control = new Hono();

  control.use("*", async (c, next) => {
    prepare(c);
    await next();
  });

  const userGate = async (c: Context, next: () => Promise<void>) => {
    const identity = authedIdentity(c, envOf(), nowOf());
    if (identity instanceof Response) return identity;
    await next();
  };
  control.use("/intents", userGate);
  control.use("/intents/*", userGate);
  control.use("/nodes/pairings", userGate);
  control.use("/nodes/pairings/*", userGate);

  control.use("/bridge/*", async (c, next) => {
    const node = openNode(c);
    if (node instanceof Response) return node;
    await next();
  });

  const guard = async (c: Context, work: () => Response | Promise<Response>) => {
    try { return await work(); } catch { return sendFailure(c, UNAVAILABLE); }
  };

  control.post("/intents", (c) => guard(c, async () => {
    const identity = authedIdentity(c, envOf(), nowOf());
    if (identity instanceof Response) return identity;
    const raw = await readRaw(c);
    if (typeof raw !== "string") return sendFailure(c, raw);
    let parsed: unknown;
    try { parsed = JSON.parse(raw) as unknown; } catch { return sendFailure(c, INVALID_BODY); }
    if (!isObject(parsed) || !allowedKeys(parsed, ["kind", "intent"]) || parsed.kind !== CONTROL_INTENT_KIND) {
      return sendFailure(c, INVALID_BODY);
    }
    const intent = parseBridgeIntent(parsed.intent);
    if (!intent) return sendFailure(c, INVALID_BODY);
    const queued = enqueue(identity, intent, nowOf());
    if (!queued.ok) return sendFailure(c, queued.failure);
    return sendOk(c, { intent: { id: queued.value.id, kind: CONTROL_INTENT_KIND, status: "pending" } });
  }));

  control.get("/intents/:id", (c) => guard(c, async () => {
    const identity = authedIdentity(c, envOf(), nowOf());
    if (identity instanceof Response) return identity;
    const id = c.req.param("id") ?? "";
    if (!INTENT_ID.test(id)) return sendFailure(c, INTENT_NOT_FOUND);
    const read = readIntent(identity, id, nowOf());
    if (!read.ok) return sendFailure(c, read.failure);
    return sendOk(c, { intent: read.value });
  }));

  control.post("/nodes/pairings", (c) => guard(c, async () => {
    const identity = authedIdentity(c, envOf(), nowOf());
    if (identity instanceof Response) return identity;
    const raw = await readRaw(c);
    if (typeof raw !== "string") return sendFailure(c, raw);
    let parsed: unknown;
    try { parsed = JSON.parse(raw) as unknown; } catch { return sendFailure(c, INVALID_BODY); }
    if (!isObject(parsed) || !allowedKeys(parsed, ["origin", "capabilities"])) return sendFailure(c, INVALID_BODY);
    const origin = canonicalOrigin(typeof parsed.origin === "string" ? parsed.origin : undefined);
    if (!origin) return sendFailure(c, INVALID_BODY);
    if ("capabilities" in parsed) {
      const listed = parsed.capabilities;
      if (!Array.isArray(listed) || listed.length !== 1 || listed[0] !== CONTROL_CAPABILITY) return sendFailure(c, INVALID_BODY);
    }
    const pairing = createPairing(identity, origin, nowOf());
    if (!pairing.ok) return sendFailure(c, pairing.failure);
    return sendOk(c, {
      pairing: {
        id: pairing.value.id,
        code: pairing.value.code,
        origin,
        expiresAt: pairing.value.expiresAt,
        ttlMs: CONTROL_PAIRING_TTL_MS,
        capabilities: [CONTROL_CAPABILITY],
      },
    });
  }));

  control.post("/nodes/pairings/:id/revoke", (c) => guard(c, async () => {
    const identity = authedIdentity(c, envOf(), nowOf());
    if (identity instanceof Response) return identity;
    const id = c.req.param("id") ?? "";
    if (!PAIRING_ID.test(id)) return sendFailure(c, PAIRING_NOT_FOUND);
    const raw = await readRaw(c);
    if (typeof raw !== "string") return sendFailure(c, raw);
    if (raw.trim()) {
      let parsed: unknown;
      try { parsed = JSON.parse(raw) as unknown; } catch { return sendFailure(c, INVALID_BODY); }
      if (!isObject(parsed) || !allowedKeys(parsed, [])) return sendFailure(c, INVALID_BODY);
    }
    const revoked = revokePairing(id, identity, nowOf());
    if (!revoked.ok) return sendFailure(c, revoked.failure);
    return sendOk(c, { pairing: revoked.value });
  }));

  control.post("/nodes/pairing-completions", (c) => guard(c, async () => {
    const raw = await readRaw(c);
    if (typeof raw !== "string") return sendFailure(c, raw);
    if (!raw.trim()) return sendFailure(c, UNAUTHORIZED);
    let parsed: unknown;
    try { parsed = JSON.parse(raw) as unknown; } catch { return sendFailure(c, INVALID_BODY); }
    if (!isObject(parsed) || !allowedKeys(parsed, ["code"]) || !("code" in parsed)) return sendFailure(c, INVALID_BODY);
    if (typeof parsed.code !== "string" || !PAIRING_CODE.test(parsed.code)) return sendFailure(c, UNAUTHORIZED);
    if (!protocolOk(c)) return sendFailure(c, PROTOCOL_UPGRADE);
    const origin = canonicalOrigin(headerValue(c, CONTROL_ORIGIN_HEADER, 200));
    if (!origin) return sendFailure(c, ORIGIN_MISMATCH);
    const paired = finishPairing(parsed.code, origin, nowOf());
    if (!paired.ok) return sendFailure(c, paired.failure);
    return sendOk(c, {
      node: {
        id: paired.value.id,
        pairingId: paired.value.pairingId,
        tenantId: paired.value.tenantId,
        origin: paired.value.origin,
        credential: paired.value.credential,
        capabilities: [CONTROL_CAPABILITY],
      },
    });
  }));

  control.post("/bridge/intents/claim", (c) => guard(c, async () => {
    const node = openNode(c);
    if (node instanceof Response) return node;
    const raw = await readRaw(c);
    if (typeof raw !== "string") return sendFailure(c, raw);
    let parsed: unknown;
    if (!raw.trim()) parsed = undefined;
    else {
      try { parsed = JSON.parse(raw) as unknown; } catch { return sendFailure(c, INVALID_BODY); }
    }
    if (parsed !== undefined && (!isObject(parsed) || !allowedKeys(parsed, ["claimToken", "renewEpoch"]))) {
      return sendFailure(c, INVALID_BODY);
    }
    const body = parsed as Record<string, unknown> | undefined;
    let claimToken: string | undefined;
    if (body && "claimToken" in body) {
      if (typeof body.claimToken !== "string" || !CLAIM_TOKEN.test(body.claimToken)) return sendFailure(c, CLAIM_INVALID);
      claimToken = body.claimToken;
    }
    let renewEpoch: number | undefined;
    if (body && "renewEpoch" in body) {
      if (!claimToken || typeof body.renewEpoch !== "number" || !Number.isInteger(body.renewEpoch) || body.renewEpoch < 0 || body.renewEpoch > 1_000_000) {
        return sendFailure(c, INVALID_BODY);
      }
      renewEpoch = body.renewEpoch;
    }
    const result = claimToken ? renew(node, claimToken, renewEpoch, nowOf()) : claimNext(node, nowOf());
    if (!result.ok) return sendFailure(c, result.failure);
    return sendOk(c, { intent: result.value });
  }));

  control.post("/bridge/intents/complete", (c) => guard(c, async () => {
    const node = openNode(c);
    if (node instanceof Response) return node;
    const raw = await readRaw(c);
    if (typeof raw !== "string") return sendFailure(c, raw);
    let parsed: unknown;
    try { parsed = raw.trim() ? JSON.parse(raw) as unknown : undefined; } catch { return sendFailure(c, INVALID_BODY); }
    if (!isObject(parsed) || !allowedKeys(parsed, ["intentId", "attemptId", "claimToken", "status", "result"])) {
      return sendFailure(c, INVALID_BODY);
    }
    if (!("intentId" in parsed) || !("attemptId" in parsed) || !("claimToken" in parsed) || !("status" in parsed) || !("result" in parsed)) {
      return sendFailure(c, INVALID_BODY);
    }
    const status = parsed.status;
    if (status !== "succeeded" && status !== "failed" && status !== "cancelled") return sendFailure(c, INVALID_BODY);
    const result = parseBridgeResult(status, parsed.result);
    if (!result) return sendFailure(c, INVALID_BODY);
    if (typeof parsed.intentId !== "string" || typeof parsed.attemptId !== "string" || typeof parsed.claimToken !== "string") {
      return sendFailure(c, CLAIM_INVALID);
    }
    if (!INTENT_ID.test(parsed.intentId) || !ATTEMPT_ID.test(parsed.attemptId) || !CLAIM_TOKEN.test(parsed.claimToken)) {
      return sendFailure(c, CLAIM_INVALID);
    }
    const done = complete(node, {
      intentId: parsed.intentId,
      attemptId: parsed.attemptId,
      claimToken: parsed.claimToken,
      status,
      result,
      now: nowOf(),
    });
    if (!done.ok) return sendFailure(c, done.failure);
    return sendOk(c, { intent: done.value });
  }));

  control.post("/auth/register", (c) => guard(c, async () => {
    const closed = accountClosed(c, envOf());
    if (closed) return closed;
    const raw = await readRaw(c);
    if (typeof raw !== "string") return sendFailure(c, raw);
    const creds = parseCredentials(raw);
    if (isFailure(creds)) return sendFailure(c, creds);
    const created = await registerAccount(creds.email, creds.password, nowOf());
    if (!created.ok) return sendFailure(c, created.failure);
    return sendSession(c, created.value);
  }));

  control.post("/auth/login", (c) => guard(c, async () => {
    const closed = accountClosed(c, envOf());
    if (closed) return closed;
    const raw = await readRaw(c);
    if (typeof raw !== "string") return sendFailure(c, raw);
    const creds = parseCredentials(raw);
    if (isFailure(creds)) return sendFailure(c, creds);
    const loggedIn = await loginAccount(creds.email, creds.password, nowOf());
    if (!loggedIn.ok) return sendFailure(c, loggedIn.failure);
    return sendSession(c, loggedIn.value);
  }));

  control.post("/auth/logout", (c) => guard(c, async () => {
    const session = requireLiveSession(c, envOf(), nowOf());
    if (session instanceof Response) return session;
    const raw = await readRaw(c);
    if (typeof raw !== "string") return sendFailure(c, raw);
    if (raw.trim()) {
      let parsed: unknown;
      try { parsed = JSON.parse(raw) as unknown; } catch { return sendFailure(c, INVALID_BODY); }
      if (!isObject(parsed) || !allowedKeys(parsed, [])) return sendFailure(c, INVALID_BODY);
    }
    const revoked = revokeSession(session.token, nowOf());
    if (!revoked.ok) return sendFailure(c, revoked.failure);
    c.header("set-cookie", sessionCookie("", 0));
    return sendOk(c, { session: revoked.value });
  }));

  control.post("/auth/refresh", (c) => guard(c, async () => {
    const session = requireLiveSession(c, envOf(), nowOf());
    if (session instanceof Response) return session;
    const raw = await readRaw(c);
    if (typeof raw !== "string") return sendFailure(c, raw);
    if (raw.trim()) {
      let parsed: unknown;
      try { parsed = JSON.parse(raw) as unknown; } catch { return sendFailure(c, INVALID_BODY); }
      if (!isObject(parsed) || !allowedKeys(parsed, [])) return sendFailure(c, INVALID_BODY);
    }
    const rotated = rotateSession(session.token, nowOf());
    if (!rotated.ok) return sendFailure(c, rotated.failure);
    return sendSession(c, rotated.value);
  }));

  control.get("/me", (c) => guard(c, async () => {
    const identity = authedIdentity(c, envOf(), nowOf());
    if (identity instanceof Response) return identity;
    return sendOk(c, {
      account: {
        userId: identity.userId,
        tenantId: identity.tenantId,
        email: identity.auth === "session" ? identity.email : null,
        auth: identity.auth,
      },
    });
  }));

  app.route("/v1", control);
}
