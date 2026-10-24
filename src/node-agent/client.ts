import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { RuntimeEnvironment } from "../runtime.ts";

/**
 * Phase 4 node poller.
 *
 * One paired node polls the Phase 3 control-plane BFF
 * (`POST /api/v1/bridge/intents/claim` and `complete`). The on-box
 * `bridge_jobs` queue is not a multi-tenant scheduler and this module never
 * calls it. The pilot user token and the local node token are not claim
 * credentials; claim uses the pairing credential.
 *
 * The server stores only a hash of that credential. This process writes the
 * secret once under the data directory and does not print it. The default
 * handler does not call a model, read a script, or move media. It returns the
 * same opaque receipt shape as the Phase 2 fixture.
 *
 * Protocol, origin, workspace, or session mismatch stops the poller. An empty
 * claim backs off. A lease inside the renew lead is extended with the current
 * claim token and renewEpoch before completion.
 */

export const NODE_AGENT_PROTOCOL_VERSION = 1 as const;
export const NODE_AGENT_PROTOCOL_HEADER = "x-starforge-protocol";
export const NODE_AGENT_ORIGIN_HEADER = "x-starforge-origin";
export const NODE_AGENT_WORKSPACE_HEADER = "x-starforge-workspace";
export const NODE_AGENT_SESSION_HEADER = "x-starforge-session";
export const NODE_AGENT_INTENT_KIND = "text.analysis.intent" as const;
export const NODE_AGENT_CAPABILITY = "intent:claim" as const;
export const NODE_AGENT_LEASE_TTL_MS = 120_000;
export const NODE_AGENT_POLL_MS = 2_000;
export const NODE_AGENT_BACKOFF_MAX_MS = 30_000;
export const NODE_AGENT_RENEW_LEAD_MS = 30_000;
export const NODE_AGENT_TIMEOUT_MS = 10_000;

const PAIR_PATH = "/api/v1/nodes/pairing-completions";
const CLAIM_PATH = "/api/v1/bridge/intents/claim";
const COMPLETE_PATH = "/api/v1/bridge/intents/complete";
const RESPONSE_LIMIT = 8_192;
const FILE_LIMIT = 4_096;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const NODE_ID = /^cnd_[A-Za-z0-9_-]{8}$/u;
const PAIRING_ID = /^cnp_[A-Za-z0-9_-]{8}$/u;
const INTENT_ID = /^cin_[A-Za-z0-9_-]{8}$/u;
const ATTEMPT_ID = /^cat_[A-Za-z0-9_-]{8}$/u;
const OUTCOME_ID = /^cot_[A-Za-z0-9_-]{8}$/u;
const PAIRING_CODE = /^cpc_[A-Za-z0-9_-]{24}$/u;
const NODE_CREDENTIAL = /^cnk_[A-Za-z0-9_-]{43}$/u;
const CLAIM_TOKEN = /^[A-Za-z0-9_-]{32,64}$/u;
const OPAQUE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const COUNT_KEY = /^[a-z][A-Za-z0-9]{0,31}$/u;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,31}$/u;
const ERROR_NAME = /^[A-Z][A-Z0-9_]{0,40}$/u;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

const FATAL = new Set([
  "PROTOCOL_UPGRADE",
  "PROTOCOL_MISMATCH",
  "UNAUTHORIZED",
  "ORIGIN_MISMATCH",
  "WORKSPACE_MISMATCH",
  "SESSION_MISMATCH",
  "CAPABILITY_DENIED",
  "INVALID_BODY",
  "INVALID_CONFIG",
  "CREDENTIAL_PATH",
  "CREDENTIAL_EXPOSED",
  "CREDENTIAL_INVALID",
  "PAIRING_REQUIRED",
  "PAIRING_INVALID",
  "NODE_ALREADY_PAIRED",
  "UNEXPECTED_KIND",
]);

export class NodeAgentError extends Error {
  readonly code: string;
  readonly fatal: boolean;

  constructor(code: string, fatal?: boolean) {
    super(code);
    this.name = "NodeAgentError";
    this.code = code;
    this.fatal = fatal ?? FATAL.has(code);
  }
}

export type ControlFetch = (url: string, init: RequestInit) => Promise<Response>;

export type NodeCredentialRecord = {
  protocolVersion: typeof NODE_AGENT_PROTOCOL_VERSION;
  nodeId: string;
  pairingId: string;
  tenantId: string;
  origin: string;
  credential: string;
  capabilities: [typeof NODE_AGENT_CAPABILITY];
};

export type ClaimedIntent = {
  id: string;
  attemptId: string;
  kind: typeof NODE_AGENT_INTENT_KIND;
  claimToken: string;
  lease: { claimedAt: string; expiresAt: string; ttlMs: typeof NODE_AGENT_LEASE_TTL_MS; renewEpoch: number };
  intent: { subjectRef?: string; charCount?: number };
};

export type IntentOutcome = {
  status: "succeeded" | "failed" | "cancelled";
  result: {
    artifactRefs?: string[];
    counts?: Record<string, number>;
    errorCode?: string;
  };
};

export type IntentHandlerContext = {
  now: Date;
  renew: () => Promise<ClaimedIntent>;
};

export type IntentHandler = (claimed: ClaimedIntent, context: IntentHandlerContext) => Promise<IntentOutcome> | IntentOutcome;

export type NodeAgentEvent = {
  event: "paired" | "credential.loaded" | "claim.empty" | "claim.received" | "renewed" | "handler.rejected" | "completed" | "backoff" | "retry" | "stopped";
  code?: string;
  nodeId?: string;
  intentId?: string;
  attemptId?: string;
  status?: string;
  renewEpoch?: number;
  delayMs?: number;
};

export type NodeAgentLog = (event: NodeAgentEvent) => void;

export type NodeAgentStop = {
  reason: "once" | "aborted" | "fatal" | "maxTicks";
  code?: string;
  completed: number;
};

export type NodeAgentRunOptions = {
  baseUrl: string;
  origin: string;
  credentialPath: string;
  pairingCode?: string;
  pollMs?: number;
  backoffMaxMs?: number;
  renewLeadMs?: number;
  timeoutMs?: number;
  once?: boolean;
  maxTicks?: number;
  fetch?: ControlFetch;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  handler?: IntentHandler;
  log?: NodeAgentLog;
  signal?: AbortSignal;
};

type Deps = {
  baseUrl: string;
  fetch: ControlFetch;
  timeoutMs: number;
  signal?: AbortSignal;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function allowedKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isIntentCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000;
}

function isResultCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000_000;
}

export function canonicalOrigin(value: string | undefined): string | undefined {
  if (!value || value.length > 200) return undefined;
  let url: URL;
  try { url = new URL(value.trim()); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  if (url.pathname !== "/" || url.search || url.hash) return undefined;
  return url.origin;
}

export function canonicalBaseUrl(value: string | undefined): string | undefined {
  return canonicalOrigin(value);
}

function endpoint(baseUrl: string, path: string): string {
  const base = canonicalBaseUrl(baseUrl);
  if (!base) throw new NodeAgentError("INVALID_CONFIG");
  return new URL(path, base).toString();
}

export function leaseNeedsRenew(lease: { expiresAt: string }, now: Date, leadMs: number): boolean {
  const expires = Date.parse(lease.expiresAt);
  if (!Number.isFinite(expires)) return false;
  const remaining = expires - now.getTime();
  return remaining > 0 && remaining <= leadMs;
}

export function fixtureAnalysisOutcome(claimed: ClaimedIntent): IntentOutcome {
  const counts: Record<string, number> = { units: 1 };
  if (claimed.intent.charCount !== undefined) counts.chars = claimed.intent.charCount;
  return { status: "succeeded", result: { artifactRefs: ["art_fixture"], counts } };
}

function handlerFailed(): IntentOutcome {
  return { status: "failed", result: { errorCode: "HANDLER_FAILED", counts: { units: 0 } } };
}

export function isIntentOutcome(value: unknown): value is IntentOutcome {
  if (!isObject(value) || !allowedKeys(value, ["status", "result"])) return false;
  const status = value.status;
  if (status !== "succeeded" && status !== "failed" && status !== "cancelled") return false;
  if (!isObject(value.result) || !allowedKeys(value.result, ["artifactRefs", "counts", "errorCode"])) return false;
  const result = value.result;
  if ("artifactRefs" in result) {
    const refs = result.artifactRefs;
    if (!Array.isArray(refs) || refs.length > 8) return false;
    if (!refs.every((item) => typeof item === "string" && OPAQUE_REF.test(item))) return false;
  }
  if ("counts" in result) {
    if (!isObject(result.counts)) return false;
    const entries = Object.entries(result.counts);
    if (entries.length > 8) return false;
    for (const [key, item] of entries) {
      if (!COUNT_KEY.test(key) || !isResultCount(item)) return false;
    }
  }
  if ("errorCode" in result) {
    if (typeof result.errorCode !== "string" || !ERROR_CODE.test(result.errorCode)) return false;
  }
  const errorCode = "errorCode" in result ? result.errorCode : undefined;
  if (status === "succeeded" ? errorCode !== undefined : errorCode === undefined) return false;
  return true;
}

function parseIntentBody(value: unknown): ClaimedIntent["intent"] | undefined {
  if (!isObject(value) || !allowedKeys(value, ["subjectRef", "charCount"])) return undefined;
  const intent: ClaimedIntent["intent"] = {};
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

function parseTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string" || !ISO_TIME.test(value) || !Number.isFinite(Date.parse(value))) return undefined;
  return value;
}

function parseClaimed(value: unknown): ClaimedIntent {
  if (!isObject(value) || !allowedKeys(value, ["id", "attemptId", "kind", "status", "claimToken", "lease", "intent"])) {
    throw new NodeAgentError("PROTOCOL_MISMATCH");
  }
  if (value.kind !== NODE_AGENT_INTENT_KIND) throw new NodeAgentError("UNEXPECTED_KIND");
  if (value.status !== "claimed") throw new NodeAgentError("PROTOCOL_MISMATCH");
  if (typeof value.id !== "string" || !INTENT_ID.test(value.id)) throw new NodeAgentError("PROTOCOL_MISMATCH");
  if (typeof value.attemptId !== "string" || !ATTEMPT_ID.test(value.attemptId)) throw new NodeAgentError("PROTOCOL_MISMATCH");
  if (typeof value.claimToken !== "string" || !CLAIM_TOKEN.test(value.claimToken)) throw new NodeAgentError("PROTOCOL_MISMATCH");
  if (!isObject(value.lease) || !allowedKeys(value.lease, ["claimedAt", "expiresAt", "ttlMs", "renewEpoch"])) {
    throw new NodeAgentError("PROTOCOL_MISMATCH");
  }
  const claimedAt = parseTimestamp(value.lease.claimedAt);
  const expiresAt = parseTimestamp(value.lease.expiresAt);
  // ttlMs is the extension applied at claim and at each renew. Renew keeps the
  // original claimedAt, so the gap can be longer than one ttl.
  if (!claimedAt || !expiresAt || Date.parse(expiresAt) <= Date.parse(claimedAt)) {
    throw new NodeAgentError("PROTOCOL_MISMATCH");
  }
  if (value.lease.ttlMs !== NODE_AGENT_LEASE_TTL_MS) throw new NodeAgentError("PROTOCOL_MISMATCH");
  if (typeof value.lease.renewEpoch !== "number" || !Number.isInteger(value.lease.renewEpoch) || value.lease.renewEpoch < 0 || value.lease.renewEpoch > 1_000_000) {
    throw new NodeAgentError("PROTOCOL_MISMATCH");
  }
  const intent = parseIntentBody(value.intent);
  if (!intent) throw new NodeAgentError("PROTOCOL_MISMATCH");
  return {
    id: value.id,
    attemptId: value.attemptId,
    kind: NODE_AGENT_INTENT_KIND,
    claimToken: value.claimToken,
    lease: { claimedAt, expiresAt, ttlMs: NODE_AGENT_LEASE_TTL_MS, renewEpoch: value.lease.renewEpoch },
    intent,
  };
}

function assertSuccess(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isObject(value) || !allowedKeys(value, keys) || value.ok !== true || value.protocolVersion !== NODE_AGENT_PROTOCOL_VERSION) {
    throw new NodeAgentError("PROTOCOL_MISMATCH");
  }
  return value;
}

function errorCodeOf(value: unknown): string {
  if (!isObject(value) || !allowedKeys(value, ["ok", "error"]) || value.ok !== false || !isObject(value.error)) {
    throw new NodeAgentError("PROTOCOL_MISMATCH");
  }
  if (!allowedKeys(value.error, ["code", "message"]) || typeof value.error.code !== "string" || !ERROR_NAME.test(value.error.code)) {
    throw new NodeAgentError("PROTOCOL_MISMATCH");
  }
  if ("message" in value.error && typeof value.error.message !== "string") throw new NodeAgentError("PROTOCOL_MISMATCH");
  return value.error.code;
}

function throwForStatus(status: number, code: string): never {
  if (status === 401) throw new NodeAgentError("UNAUTHORIZED");
  if (status === 426) throw new NodeAgentError("PROTOCOL_UPGRADE");
  if (status === 403) throw new NodeAgentError(FATAL.has(code) ? code : "PROTOCOL_MISMATCH");
  if (status === 409 && (code === "CLAIM_INVALID" || code === "RENEW_REPLAY" || code === "ALREADY_COMPLETE")) {
    throw new NodeAgentError(code, false);
  }
  if (status === 409 && FATAL.has(code)) throw new NodeAgentError(code);
  if (status >= 500) throw new NodeAgentError("UNAVAILABLE", false);
  if (status === 400) throw new NodeAgentError("INVALID_BODY");
  throw new NodeAgentError(FATAL.has(code) ? code : "PROTOCOL_MISMATCH");
}

async function readControl(response: Response): Promise<{ status: number; value: unknown }> {
  const status = response.status;
  const header = response.headers.get(NODE_AGENT_PROTOCOL_HEADER)?.trim() ?? "";
  const cache = (response.headers.get("cache-control") ?? "").toLowerCase();
  const retryable = status >= 500 && status <= 599;
  let text = "";
  try { text = await response.text(); } catch {
    throw new NodeAgentError(retryable ? "UNAVAILABLE" : "PROTOCOL_MISMATCH", !retryable);
  }
  if (text.length > RESPONSE_LIMIT) throw new NodeAgentError(retryable ? "UNAVAILABLE" : "PROTOCOL_MISMATCH", !retryable);
  if (header !== String(NODE_AGENT_PROTOCOL_VERSION) || !cache.includes("no-store")) {
    if (retryable) throw new NodeAgentError("UNAVAILABLE", false);
    throw new NodeAgentError(header && header !== String(NODE_AGENT_PROTOCOL_VERSION) ? "PROTOCOL_UPGRADE" : "PROTOCOL_MISMATCH");
  }
  let value: unknown;
  try { value = JSON.parse(text) as unknown; } catch {
    throw new NodeAgentError(retryable ? "UNAVAILABLE" : "PROTOCOL_MISMATCH", !retryable);
  }
  return { status, value };
}

function resolveFetch(fetchImpl: ControlFetch | undefined): ControlFetch {
  if (fetchImpl) return fetchImpl;
  return (url, init) => fetch(url, init);
}

async function postJson(deps: Deps, path: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; value: unknown }> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  deps.signal?.addEventListener("abort", onAbort);
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs);
  try {
    if (deps.signal?.aborted) throw new NodeAgentError("ABORTED", false);
    const response = await deps.fetch(endpoint(deps.baseUrl, path), {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return await readControl(response);
  } catch (error) {
    if (error instanceof NodeAgentError) throw error;
    if (deps.signal?.aborted) throw new NodeAgentError("ABORTED", false);
    throw new NodeAgentError("UNAVAILABLE", false);
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", onAbort);
  }
}

function nodeHeaders(node: NodeCredentialRecord): Record<string, string> {
  return {
    authorization: `Bearer ${node.credential}`,
    [NODE_AGENT_PROTOCOL_HEADER]: String(NODE_AGENT_PROTOCOL_VERSION),
    [NODE_AGENT_ORIGIN_HEADER]: node.origin,
    [NODE_AGENT_WORKSPACE_HEADER]: node.tenantId,
    [NODE_AGENT_SESSION_HEADER]: node.nodeId,
  };
}

function assertPrivate(path: string): void {
  if (process.platform === "win32") return;
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) !== 0) throw new NodeAgentError("CREDENTIAL_EXPOSED");
}

function credentialFromParsed(value: unknown, origin: string): NodeCredentialRecord {
  if (!isObject(value) || !allowedKeys(value, ["protocolVersion", "nodeId", "pairingId", "tenantId", "origin", "credential", "capabilities"])) {
    throw new NodeAgentError("CREDENTIAL_INVALID");
  }
  if (value.protocolVersion !== NODE_AGENT_PROTOCOL_VERSION) throw new NodeAgentError("PROTOCOL_MISMATCH");
  if (typeof value.nodeId !== "string" || !NODE_ID.test(value.nodeId)) throw new NodeAgentError("CREDENTIAL_INVALID");
  if (typeof value.pairingId !== "string" || !PAIRING_ID.test(value.pairingId)) throw new NodeAgentError("CREDENTIAL_INVALID");
  if (typeof value.tenantId !== "string" || !OPAQUE_ID.test(value.tenantId)) throw new NodeAgentError("CREDENTIAL_INVALID");
  if (typeof value.credential !== "string" || !NODE_CREDENTIAL.test(value.credential)) throw new NodeAgentError("CREDENTIAL_INVALID");
  const storedOrigin = canonicalOrigin(typeof value.origin === "string" ? value.origin : undefined);
  if (!storedOrigin || storedOrigin !== origin) throw new NodeAgentError("ORIGIN_MISMATCH");
  if (!Array.isArray(value.capabilities) || value.capabilities.length !== 1 || value.capabilities[0] !== NODE_AGENT_CAPABILITY) {
    throw new NodeAgentError("CAPABILITY_DENIED");
  }
  return {
    protocolVersion: NODE_AGENT_PROTOCOL_VERSION,
    nodeId: value.nodeId,
    pairingId: value.pairingId,
    tenantId: value.tenantId,
    origin,
    credential: value.credential,
    capabilities: [NODE_AGENT_CAPABILITY],
  };
}

export function readNodeCredential(path: string, origin: string): NodeCredentialRecord {
  assertPrivate(dirname(path));
  assertPrivate(path);
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { throw new NodeAgentError("CREDENTIAL_INVALID"); }
  if (text.length > FILE_LIMIT) throw new NodeAgentError("CREDENTIAL_INVALID");
  let parsed: unknown;
  try { parsed = JSON.parse(text) as unknown; } catch { throw new NodeAgentError("CREDENTIAL_INVALID"); }
  return credentialFromParsed(parsed, origin);
}

function writeNodeCredential(path: string, record: NodeCredentialRecord): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(directory, 0o700);
    assertPrivate(directory);
  }
  const temp = join(directory, `.credential.${process.pid}.tmp`);
  const encoded = Buffer.from(JSON.stringify(record), "utf8");
  const fd = openSync(temp, "w", 0o600);
  let pending = temp;
  try {
    let offset = 0;
    while (offset < encoded.length) {
      const wrote = writeSync(fd, encoded, offset, encoded.length - offset);
      if (wrote <= 0) throw new NodeAgentError("CREDENTIAL_INVALID");
      offset += wrote;
    }
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(temp, { force: true });
    throw error;
  }
  closeSync(fd);
  if (process.platform !== "win32") chmodSync(temp, 0o600);
  try {
    renameSync(temp, path);
    pending = "";
  } finally {
    if (pending) rmSync(pending, { force: true });
  }
  chmodSync(path, 0o600);
  if (process.platform !== "win32") assertPrivate(path);
}

async function pairNode(deps: Deps, origin: string, code: string, path: string): Promise<NodeCredentialRecord> {
  if (!PAIRING_CODE.test(code)) throw new NodeAgentError("PAIRING_INVALID");
  const reply = await postJson(deps, PAIR_PATH, { code }, {
    [NODE_AGENT_PROTOCOL_HEADER]: String(NODE_AGENT_PROTOCOL_VERSION),
    [NODE_AGENT_ORIGIN_HEADER]: origin,
  });
  if (reply.status !== 200) throwForStatus(reply.status, errorCodeOf(reply.value));
  const body = assertSuccess(reply.value, ["protocolVersion", "ok", "node"]);
  if (!isObject(body.node) || !allowedKeys(body.node, ["id", "pairingId", "tenantId", "origin", "credential", "capabilities"])) {
    throw new NodeAgentError("PROTOCOL_MISMATCH");
  }
  const record = credentialFromParsed({
    protocolVersion: NODE_AGENT_PROTOCOL_VERSION,
    nodeId: body.node.id,
    pairingId: body.node.pairingId,
    tenantId: body.node.tenantId,
    origin: body.node.origin,
    credential: body.node.credential,
    capabilities: body.node.capabilities,
  }, origin);
  writeNodeCredential(path, record);
  return record;
}

async function loadOrPair(deps: Deps, origin: string, path: string, pairingCode: string | undefined, log: NodeAgentLog): Promise<NodeCredentialRecord> {
  if (existsSync(path)) {
    const record = readNodeCredential(path, origin);
    log({ event: "credential.loaded", nodeId: record.nodeId });
    return record;
  }
  if (!pairingCode) throw new NodeAgentError("PAIRING_REQUIRED");
  const record = await pairNode(deps, origin, pairingCode, path);
  log({ event: "paired", nodeId: record.nodeId });
  return record;
}

async function claimIntent(deps: Deps, node: NodeCredentialRecord, held?: { claimToken: string; renewEpoch: number }): Promise<ClaimedIntent | null> {
  const body = held ? { claimToken: held.claimToken, renewEpoch: held.renewEpoch } : {};
  const reply = await postJson(deps, CLAIM_PATH, body, nodeHeaders(node));
  if (reply.status !== 200) throwForStatus(reply.status, errorCodeOf(reply.value));
  const payload = assertSuccess(reply.value, ["protocolVersion", "ok", "intent"]);
  if (payload.intent === null) return null;
  const claimed = parseClaimed(payload.intent);
  if (held) {
    if (claimed.claimToken !== held.claimToken) throw new NodeAgentError("PROTOCOL_MISMATCH");
    if (claimed.lease.renewEpoch !== held.renewEpoch + 1) throw new NodeAgentError("PROTOCOL_MISMATCH");
  }
  return claimed;
}

async function completeIntent(deps: Deps, node: NodeCredentialRecord, claimed: ClaimedIntent, outcome: IntentOutcome): Promise<"stored" | "already"> {
  const reply = await postJson(deps, COMPLETE_PATH, {
    intentId: claimed.id,
    attemptId: claimed.attemptId,
    claimToken: claimed.claimToken,
    status: outcome.status,
    result: outcome.result,
  }, nodeHeaders(node));
  if (reply.status === 409) {
    const code = errorCodeOf(reply.value);
    if (code === "ALREADY_COMPLETE") return "already";
    throwForStatus(reply.status, code);
  }
  if (reply.status !== 200) throwForStatus(reply.status, errorCodeOf(reply.value));
  const payload = assertSuccess(reply.value, ["protocolVersion", "ok", "intent"]);
  if (!isObject(payload.intent) || !allowedKeys(payload.intent, ["id", "attemptId", "kind", "status", "outcome"])) {
    throw new NodeAgentError("PROTOCOL_MISMATCH");
  }
  if (payload.intent.id !== claimed.id || payload.intent.attemptId !== claimed.attemptId) throw new NodeAgentError("PROTOCOL_MISMATCH");
  if (payload.intent.kind !== NODE_AGENT_INTENT_KIND || payload.intent.status !== outcome.status) throw new NodeAgentError("PROTOCOL_MISMATCH");
  if (!isObject(payload.intent.outcome) || !allowedKeys(payload.intent.outcome, ["id", "attemptId", "status", "result"])) {
    throw new NodeAgentError("PROTOCOL_MISMATCH");
  }
  if (payload.intent.outcome.attemptId !== claimed.attemptId || payload.intent.outcome.status !== outcome.status || !isObject(payload.intent.outcome.result)) {
    throw new NodeAgentError("PROTOCOL_MISMATCH");
  }
  if (typeof payload.intent.outcome.id !== "string" || !OUTCOME_ID.test(payload.intent.outcome.id)) throw new NodeAgentError("PROTOCOL_MISMATCH");
  return "stored";
}

async function settle(deps: Deps, node: NodeCredentialRecord, claimed: ClaimedIntent, options: {
  now: () => Date;
  renewLeadMs: number;
  handler: IntentHandler;
  log: NodeAgentLog;
}): Promise<void> {
  let current = claimed;
  options.log({ event: "claim.received", nodeId: node.nodeId, intentId: current.id, attemptId: current.attemptId, renewEpoch: current.lease.renewEpoch });
  const renew = async (): Promise<ClaimedIntent> => {
    const next = await claimIntent(deps, node, { claimToken: current.claimToken, renewEpoch: current.lease.renewEpoch });
    if (!next || next.id !== current.id || next.attemptId !== current.attemptId) throw new NodeAgentError("PROTOCOL_MISMATCH");
    current = next;
    options.log({ event: "renewed", nodeId: node.nodeId, intentId: current.id, attemptId: current.attemptId, renewEpoch: current.lease.renewEpoch });
    return current;
  };
  let outcome: IntentOutcome;
  try {
    outcome = await options.handler(current, { now: options.now(), renew });
  } catch (error) {
    if (error instanceof NodeAgentError) throw error;
    options.log({ event: "handler.rejected", code: "HANDLER_FAILED", nodeId: node.nodeId, intentId: current.id, attemptId: current.attemptId });
    outcome = handlerFailed();
  }
  if (!isIntentOutcome(outcome)) {
    options.log({ event: "handler.rejected", code: "HANDLER_FAILED", nodeId: node.nodeId, intentId: current.id, attemptId: current.attemptId });
    outcome = handlerFailed();
  }
  if (leaseNeedsRenew(current.lease, options.now(), options.renewLeadMs)) {
    try {
      await renew();
    } catch (error) {
      if (!(error instanceof NodeAgentError) || error.code !== "RENEW_REPLAY") throw error;
    }
  }
  const stored = await completeIntent(deps, node, current, outcome);
  options.log({
    event: "completed",
    nodeId: node.nodeId,
    intentId: current.id,
    attemptId: current.attemptId,
    status: outcome.status,
    ...(stored === "already" ? { code: "ALREADY_COMPLETE" } : {}),
  });
}

function backoffDelay(pollMs: number, backoffMaxMs: number, quiet: number): number {
  if (quiet <= 0) return pollMs;
  const shift = Math.min(quiet - 1, 8);
  return Math.min(backoffMaxMs, pollMs * 2 ** shift);
}

function stopFrom(error: unknown, log: NodeAgentLog, completed: number, nodeId?: string): NodeAgentStop {
  if (error instanceof NodeAgentError && error.code === "ABORTED") return { reason: "aborted", completed };
  const code = error instanceof NodeAgentError ? error.code : "UNAVAILABLE";
  log({ event: "stopped", code, nodeId });
  return { reason: "fatal", code, completed };
}

export async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function logNodeAgentEvent(event: NodeAgentEvent): void {
  const line: NodeAgentEvent & { at: string } = { at: new Date().toISOString(), ...event };
  console.log(JSON.stringify(line));
}

export async function runNodeAgent(options: NodeAgentRunOptions): Promise<NodeAgentStop> {
  const log = options.log ?? logNodeAgentEvent;
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? defaultSleep;
  const pollMs = options.pollMs ?? NODE_AGENT_POLL_MS;
  const backoffMaxMs = options.backoffMaxMs ?? NODE_AGENT_BACKOFF_MAX_MS;
  const renewLeadMs = options.renewLeadMs ?? NODE_AGENT_RENEW_LEAD_MS;
  const handler = options.handler ?? ((claimed: ClaimedIntent) => fixtureAnalysisOutcome(claimed));
  const deps: Deps = {
    baseUrl: options.baseUrl,
    fetch: resolveFetch(options.fetch),
    timeoutMs: options.timeoutMs ?? NODE_AGENT_TIMEOUT_MS,
    signal: options.signal,
  };
  const origin = canonicalOrigin(options.origin);
  if (!origin || !canonicalBaseUrl(options.baseUrl)) return stopFrom(new NodeAgentError("INVALID_CONFIG"), log, 0);
  let node: NodeCredentialRecord | undefined;
  let completed = 0;
  let quiet = 0;
  let ticks = 0;
  while (!options.signal?.aborted) {
    if (options.maxTicks !== undefined && ticks >= options.maxTicks) return { reason: "maxTicks", completed };
    ticks += 1;
    let idle = false;
    try {
      if (!node) node = await loadOrPair(deps, origin, options.credentialPath, options.pairingCode, log);
      const claimed = await claimIntent(deps, node);
      if (!claimed) {
        idle = true;
        quiet += 1;
        log({ event: "claim.empty", nodeId: node.nodeId });
      } else {
        await settle(deps, node, claimed, { now, renewLeadMs, handler, log });
        completed += 1;
        quiet = 0;
      }
    } catch (error) {
      if (error instanceof NodeAgentError && !error.fatal && error.code !== "ABORTED") {
        idle = true;
        quiet += 1;
        log({ event: "retry", code: error.code, nodeId: node?.nodeId });
        if (options.once) return { reason: "once", code: error.code, completed };
      } else {
        return stopFrom(error, log, completed, node?.nodeId);
      }
    }
    if (options.once) return { reason: "once", completed };
    if (options.maxTicks !== undefined && ticks >= options.maxTicks) return { reason: "maxTicks", completed };
    if (options.signal?.aborted) return { reason: "aborted", completed };
    const delay = backoffDelay(pollMs, backoffMaxMs, idle ? quiet : 0);
    if (delay > pollMs) log({ event: "backoff", delayMs: delay, nodeId: node?.nodeId });
    await sleep(delay, options.signal);
  }
  return { reason: "aborted", completed };
}

function readBoundedInt(env: RuntimeEnvironment, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim() ?? "";
  if (!raw) return fallback;
  if (!/^\d+$/u.test(raw)) throw new NodeAgentError("INVALID_CONFIG");
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new NodeAgentError("INVALID_CONFIG");
  return value;
}

export function resolveCredentialPath(env: RuntimeEnvironment): string {
  const explicit = env.KERNEL_NODE_CREDENTIAL_PATH?.trim() ?? "";
  const path = explicit || (env.KERNEL_DATA_DIR?.trim() ? join(env.KERNEL_DATA_DIR.trim(), "node-agent", "credential.json") : "");
  if (!path || path.includes("\0")) throw new NodeAgentError("CREDENTIAL_PATH");
  const name = basename(path).toLowerCase();
  if (name === "kernel.sqlite" || !name.endsWith(".json")) throw new NodeAgentError("CREDENTIAL_PATH");
  return path;
}

export function nodeAgentConfigFromEnv(env: RuntimeEnvironment): NodeAgentRunOptions {
  const baseUrl = canonicalBaseUrl(env.KERNEL_CONTROL_BASE_URL);
  const origin = canonicalOrigin(env.KERNEL_CONTROL_ORIGIN);
  if (!baseUrl || !origin) throw new NodeAgentError("INVALID_CONFIG");
  const credentialPath = resolveCredentialPath(env);
  const pollMs = readBoundedInt(env, "KERNEL_CONTROL_POLL_MS", NODE_AGENT_POLL_MS, 200, 300_000);
  const backoffMaxMs = env.KERNEL_CONTROL_BACKOFF_MAX_MS?.trim()
    ? readBoundedInt(env, "KERNEL_CONTROL_BACKOFF_MAX_MS", NODE_AGENT_BACKOFF_MAX_MS, pollMs, 300_000)
    : Math.max(NODE_AGENT_BACKOFF_MAX_MS, pollMs);
  const renewLeadMs = readBoundedInt(env, "KERNEL_CONTROL_RENEW_LEAD_MS", NODE_AGENT_RENEW_LEAD_MS, 0, NODE_AGENT_LEASE_TTL_MS);
  const timeoutMs = readBoundedInt(env, "KERNEL_CONTROL_TIMEOUT_MS", NODE_AGENT_TIMEOUT_MS, 1_000, 60_000);
  const onceRaw = env.KERNEL_CONTROL_ONCE?.trim() ?? "";
  if (onceRaw && onceRaw !== "0" && onceRaw !== "1") throw new NodeAgentError("INVALID_CONFIG");
  const pairingCode = env.KERNEL_CONTROL_PAIRING_CODE?.trim() ?? "";
  const stored = existsSync(credentialPath);
  if (!stored && pairingCode && !PAIRING_CODE.test(pairingCode)) throw new NodeAgentError("PAIRING_INVALID");
  if (!stored && !pairingCode) throw new NodeAgentError("PAIRING_REQUIRED");
  return {
    baseUrl,
    origin,
    credentialPath,
    ...(stored || !pairingCode ? {} : { pairingCode }),
    pollMs,
    backoffMaxMs,
    renewLeadMs,
    timeoutMs,
    once: onceRaw === "1",
  };
}

export async function startNodeAgentCli(env: RuntimeEnvironment = process.env): Promise<number> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const result = await runNodeAgent({ ...nodeAgentConfigFromEnv(env), signal: controller.signal });
    return result.reason === "fatal" ? 1 : 0;
  } catch (error) {
    const code = error instanceof NodeAgentError ? error.code : "UNAVAILABLE";
    logNodeAgentEvent({ event: "stopped", code });
    return 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
