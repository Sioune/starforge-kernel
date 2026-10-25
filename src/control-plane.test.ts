import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { Hono } from "hono";
import type { RuntimeEnvironment } from "./runtime.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-control-plane-"));
const previous = {
  KERNEL_DATA_DIR: process.env.KERNEL_DATA_DIR,
  KERNEL_NODE_TOKEN: process.env.KERNEL_NODE_TOKEN,
  KERNEL_NODE_ID: process.env.KERNEL_NODE_ID,
  KERNEL_CONTROL_TOKEN: process.env.KERNEL_CONTROL_TOKEN,
  KERNEL_CONTROL_TENANT_ID: process.env.KERNEL_CONTROL_TENANT_ID,
  KERNEL_CONTROL_USER_ID: process.env.KERNEL_CONTROL_USER_ID,
  KERNEL_CONTROL_AUTH: process.env.KERNEL_CONTROL_AUTH,
};
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_NODE_TOKEN = "phase3-node-token";
process.env.KERNEL_NODE_ID = "phase3-node";
process.env.KERNEL_CONTROL_TOKEN = "phase3-control-token";
process.env.KERNEL_CONTROL_TENANT_ID = "tenant_pilot";
process.env.KERNEL_CONTROL_USER_ID = "user_pilot";
const { db } = await import("./db.ts");
const { BRIDGE_JOB_KIND, mountBridgeJobs } = await import("./bridge-jobs.ts");
const {
  CONTROL_CAPABILITY,
  CONTROL_INTENT_KIND,
  CONTROL_LEASE_TTL_MS,
  CONTROL_PAIRING_TTL_MS,
  CONTROL_PROTOCOL_HEADER,
  CONTROL_PROTOCOL_VERSION,
  CONTROL_QUEUE_LIMIT,
  CONTROL_SESSION_COOKIE,
  CONTROL_SESSION_TTL_MS,
  mountControlPlane,
} = await import("./control-plane.ts");
const { api } = await import("./api.ts");

const TOKEN = "phase3-control-token";
const NODE_TOKEN = "phase3-node-token";
const TENANT = "tenant_pilot";
const USER = "user_pilot";
const ORIGIN = "http://127.0.0.1:8790";
const HIDDEN = "C:\\Starforge\\shared\\data\\master.mp4";
const HOME = "/home/ubuntu/kernel.sqlite";
type Env = RuntimeEnvironment;

function env(overrides: Env = {}): Env {
  return {
    KERNEL_CONTROL_TOKEN: TOKEN,
    KERNEL_CONTROL_TENANT_ID: TENANT,
    KERNEL_CONTROL_USER_ID: USER,
    KERNEL_NODE_TOKEN: NODE_TOKEN,
    KERNEL_NODE_ID: "phase3-node",
    ...overrides,
  };
}

function plane(now: () => Date = () => new Date("2026-10-24T00:00:00.000Z"), overrides: Env = {}) {
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true }));
  mountControlPlane(app, { env: env(overrides), now });
  mountBridgeJobs(app, { env: env(overrides), now });
  return app;
}

function userCall(method: string, body?: string, token = TOKEN, protocol = "1"): RequestInit {
  return {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(protocol ? { [CONTROL_PROTOCOL_HEADER]: protocol } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body } : {}),
  };
}

function nodeCall(credential: string, node: { id: string; tenantId: string; origin: string }, body?: string, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: {
      authorization: `Bearer ${credential}`,
      [CONTROL_PROTOCOL_HEADER]: "1",
      "x-starforge-origin": node.origin,
      "x-starforge-workspace": node.tenantId,
      "x-starforge-session": node.id,
      ...(body ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body ? { body } : {}),
  };
}

function reset(): void {
  db.exec("DELETE FROM control_sessions");
  db.exec("DELETE FROM control_users");
  db.exec("DELETE FROM control_tenants");
  db.exec("DELETE FROM control_intent_outcomes");
  db.exec("DELETE FROM control_intent_attempts");
  db.exec("DELETE FROM control_intents");
  db.exec("DELETE FROM control_pairings");
  db.exec("DELETE FROM bridge_jobs");
}

function count(sql: string): number {
  return Number((db.prepare(sql).get() as { n: number }).n);
}

function dumpControl(): string {
  const tables = ["control_pairings", "control_intents", "control_intent_attempts", "control_intent_outcomes"];
  return tables.map((table) => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())).join("\n");
}

async function enqueue(app: Hono, intent: { subjectRef?: string; charCount?: number } = { subjectRef: "ep_a", charCount: 12 }, token = TOKEN) {
  const response = await app.request("/v1/intents", userCall("POST", JSON.stringify({
    kind: CONTROL_INTENT_KIND,
    intent,
  }), token));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get(CONTROL_PROTOCOL_HEADER), "1");
  const payload = await response.json() as { protocolVersion: number; ok: true; intent: { id: string; kind: string; status: string } };
  assert.equal(payload.protocolVersion, CONTROL_PROTOCOL_VERSION);
  assert.equal(payload.intent.kind, CONTROL_INTENT_KIND);
  assert.equal(payload.intent.status, "pending");
  assert.match(payload.intent.id, /^cin_[A-Za-z0-9_-]{8}$/u);
  assert.equal(JSON.stringify(payload).includes(HIDDEN), false);
  return payload.intent;
}

async function pair(app: Hono, origin = ORIGIN, token = TOKEN, tenant = TENANT) {
  const opened = await app.request("/v1/nodes/pairings", userCall("POST", JSON.stringify({
    origin,
    capabilities: [CONTROL_CAPABILITY],
  }), token));
  assert.equal(opened.status, 200);
  const pairing = await opened.json() as {
    protocolVersion: number;
    pairing: { id: string; code: string; origin: string; expiresAt: string; ttlMs: number; capabilities: string[] };
  };
  assert.equal(pairing.protocolVersion, 1);
  assert.match(pairing.pairing.id, /^cnp_[A-Za-z0-9_-]{8}$/u);
  assert.match(pairing.pairing.code, /^cpc_[A-Za-z0-9_-]{24}$/u);
  assert.equal(pairing.pairing.origin, origin);
  assert.equal(pairing.pairing.ttlMs, CONTROL_PAIRING_TTL_MS);
  assert.deepEqual(pairing.pairing.capabilities, [CONTROL_CAPABILITY]);
  const completed = await app.request("/v1/nodes/pairing-completions", {
    method: "POST",
    headers: { [CONTROL_PROTOCOL_HEADER]: "1", "x-starforge-origin": origin, "content-type": "application/json" },
    body: JSON.stringify({ code: pairing.pairing.code }),
  });
  assert.equal(completed.status, 200);
  const node = await completed.json() as {
    node: { id: string; pairingId: string; tenantId: string; origin: string; credential: string; capabilities: string[] };
  };
  assert.equal(node.node.pairingId, pairing.pairing.id);
  assert.equal(node.node.tenantId, tenant);
  assert.equal(node.node.origin, origin);
  assert.match(node.node.id, /^cnd_[A-Za-z0-9_-]{8}$/u);
  assert.match(node.node.credential, /^cnk_[A-Za-z0-9_-]{43}$/u);
  assert.deepEqual(node.node.capabilities, [CONTROL_CAPABILITY]);
  assert.equal(dumpControl().includes(pairing.pairing.code), false);
  assert.equal(dumpControl().includes(node.node.credential), false);
  return { pairing: pairing.pairing, node: node.node };
}

after(() => {
  db.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(directory, { recursive: true, force: true });
});

test("control tables are the queue, the attempt, and the outcome, with no governance schema", () => {
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'control_%'").all() as { name: string }[])
    .map((row) => row.name).sort();
  assert.deepEqual(names, [
    "control_intent_attempts",
    "control_intent_outcomes",
    "control_intents",
    "control_pairings",
    "control_sessions",
    "control_tenants",
    "control_users",
  ]);
  const forbidden = [
    "production_contracts",
    "budget_reservations",
    "usage_ledger",
    "generation_gates",
    "preferred_selections",
    "continuity_contracts",
  ];
  for (const name of forbidden) {
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name), undefined);
  }
  for (const name of names) {
    const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { sql: string }).sql;
    assert.equal(/\b(drama|episode|shot|contract|budget|ledger|gate|billing|selection)\b/i.test(sql), false);
    const refs = [...sql.matchAll(/references\s+(\w+)/gi)].map((match) => match[1] ?? "");
    assert.ok(refs.every((ref) => ref.startsWith("control_")));
    const columns = (db.prepare(`SELECT name FROM pragma_table_info('${name}')`).all() as { name: string }[]).map((row) => row.name);
    const leaked = columns.filter((column) => /secret|cookie|token|credential|code|path|drama|episode|shot|contract|budget|ledger|gate/.test(column) && !column.endsWith("_hash"));
    assert.deepEqual(leaked, []);
  }
  const userColumns = (db.prepare("SELECT name FROM pragma_table_info('control_users')").all() as { name: string }[]).map((row) => row.name);
  assert.ok(userColumns.includes("password_hash"));
  assert.ok(userColumns.includes("password_salt"));
  assert.equal(userColumns.includes("password"), false);
  const sessionColumns = (db.prepare("SELECT name FROM pragma_table_info('control_sessions')").all() as { name: string }[]).map((row) => row.name);
  assert.ok(sessionColumns.includes("token_hash"));
  assert.equal(sessionColumns.includes("token"), false);
  const source = readFileSync(new URL("./control-plane.ts", import.meta.url), "utf8");
  assert.equal(/\b(dramas|episodes|shots|production_contracts|budget_reservations|usage_ledger|generation_gates)\b/.test(source), false);
  assert.equal(/from "\.\/(domain|pipeline|providers|episodes|distribution)/.test(source), false);
  assert.equal(/console\.(log|info|warn|error|debug)/.test(source), false);
});

test("missing and wrong credentials are the same 401 and do not open health or the local bridge", async () => {
  reset();
  const app = plane();
  const userPaths = ["/v1/intents", "/v1/intents/cin_example1", "/v1/nodes/pairings", "/v1/nodes/pairings/cnp_example1/revoke"];
  for (const path of userPaths) {
    const method = path.includes("cin_") ? "GET" : "POST";
    const missing = await app.request(path, { method });
    const wrong = await app.request(path, userCall(method, method === "POST" ? "{}" : undefined, "other-token"));
    const query = await app.request(`${path}?access_token=${TOKEN}`, { method });
    const nodeToken = await app.request(path, userCall(method, method === "POST" ? "{}" : undefined, NODE_TOKEN));
    for (const response of [missing, wrong, query, nodeToken]) {
      assert.equal(response.status, 401, path);
      assert.equal(response.headers.get("www-authenticate"), "Bearer");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get(CONTROL_PROTOCOL_HEADER), "1");
      assert.deepEqual(await response.json(), { ok: false, error: { code: "UNAUTHORIZED", message: "未授权" } });
    }
  }
  const claim = await app.request("/v1/bridge/intents/claim", { method: "POST" });
  const complete = await app.request("/v1/bridge/intents/complete", { method: "POST", body: "{}" });
  const userOnBridge = await app.request("/v1/bridge/intents/claim", userCall("POST", "{}"));
  const emptyPair = await app.request("/v1/nodes/pairing-completions", { method: "POST" });
  const badCode = await app.request("/v1/nodes/pairing-completions", {
    method: "POST",
    headers: { [CONTROL_PROTOCOL_HEADER]: "1", "content-type": "application/json" },
    body: JSON.stringify({ code: "nope" }),
  });
  for (const response of [claim, complete, userOnBridge, emptyPair, badCode]) {
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { ok: false, error: { code: "UNAUTHORIZED", message: "未授权" } });
  }
  const health = await app.request("/health");
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  const localBridge = await app.request("/bridge/jobs/claim", userCall("POST", "{}"));
  assert.equal(localBridge.status, 401);
  const closed = new Hono();
  mountControlPlane(closed, { env: env({ KERNEL_CONTROL_TOKEN: "  " }) });
  assert.equal((await closed.request("/v1/intents", userCall("POST", "{}"))).status, 401);
  const unnamed = new Hono();
  mountControlPlane(unnamed, { env: env({ KERNEL_CONTROL_TENANT_ID: " " }) });
  assert.equal((await unnamed.request("/v1/intents", userCall("POST", "{}"))).status, 401);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_intents"), 0);
  assert.equal(count("SELECT COUNT(*) AS n FROM bridge_jobs"), 0);
});

test("a wrong protocol fails closed and does not enqueue or claim", async () => {
  reset();
  const app = plane();
  const denied = await app.request("/v1/intents", userCall("POST", JSON.stringify({
    kind: CONTROL_INTENT_KIND,
    intent: { subjectRef: "ep_a" },
  }), TOKEN, "2"));
  assert.equal(denied.status, 426);
  assert.equal(denied.headers.get(CONTROL_PROTOCOL_HEADER), "1");
  assert.deepEqual(await denied.json(), { ok: false, error: { code: "PROTOCOL_UPGRADE", message: "控制面协议需要升级，已拒绝继续" } });
  const missing = await app.request("/v1/intents", userCall("POST", JSON.stringify({
    kind: CONTROL_INTENT_KIND,
    intent: { subjectRef: "ep_a" },
  }), TOKEN, ""));
  assert.equal(missing.status, 426);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_intents"), 0);
  const { node } = await pair(app);
  const queued = await enqueue(app);
  const upgrade = await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, "{}", { [CONTROL_PROTOCOL_HEADER]: "0" }));
  assert.equal(upgrade.status, 426);
  assert.equal((await app.request(`/v1/intents/${queued.id}`, userCall("GET"))).status, 200);
  const still = await app.request(`/v1/intents/${queued.id}`, userCall("GET"));
  assert.equal((await still.json() as { intent: { status: string } }).intent.status, "pending");
});

test("pairing is one-time, origin-bound, and revocable", async () => {
  reset();
  let now = Date.parse("2026-10-24T00:00:00.000Z");
  const app = plane(() => new Date(now));
  const opened = await app.request("/v1/nodes/pairings", userCall("POST", JSON.stringify({ origin: `${ORIGIN}/` })));
  assert.equal(opened.status, 200);
  const pairing = await opened.json() as { pairing: { id: string; code: string; origin: string; expiresAt: string } };
  assert.equal(pairing.pairing.origin, ORIGIN);
  assert.equal(pairing.pairing.expiresAt, "2026-10-24T00:05:00.000Z");

  const mismatch = await app.request("/v1/nodes/pairing-completions", {
    method: "POST",
    headers: { [CONTROL_PROTOCOL_HEADER]: "1", "x-starforge-origin": "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ code: pairing.pairing.code }),
  });
  assert.equal(mismatch.status, 403);
  assert.equal((await mismatch.json()).error.code, "ORIGIN_MISMATCH");
  assert.equal(dumpControl().includes(pairing.pairing.code), false);
  const stored = db.prepare("SELECT status, code_hash, credential_hash FROM control_pairings WHERE id = ?").get(pairing.pairing.id) as {
    status: string; code_hash: string | null; credential_hash: string | null;
  };
  assert.equal(stored.status, "open");
  assert.equal(stored.credential_hash, null);
  assert.match(stored.code_hash ?? "", /^[0-9a-f]{64}$/u);

  const staleProtocol = await app.request("/v1/nodes/pairing-completions", {
    method: "POST",
    headers: { "x-starforge-origin": ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ code: pairing.pairing.code }),
  });
  assert.equal(staleProtocol.status, 426);
  assert.equal((db.prepare("SELECT status FROM control_pairings WHERE id = ?").get(pairing.pairing.id) as { status: string }).status, "open");

  const completed = await app.request("/v1/nodes/pairing-completions", {
    method: "POST",
    headers: { [CONTROL_PROTOCOL_HEADER]: "1", "x-starforge-origin": ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ code: pairing.pairing.code }),
  });
  assert.equal(completed.status, 200);
  const node = (await completed.json() as { node: { id: string; pairingId: string; tenantId: string; origin: string; credential: string } }).node;
  assert.equal(node.pairingId, pairing.pairing.id);
  assert.equal(dumpControl().includes(pairing.pairing.code), false);
  assert.equal(dumpControl().includes(node.credential), false);
  const again = await app.request("/v1/nodes/pairing-completions", {
    method: "POST",
    headers: { [CONTROL_PROTOCOL_HEADER]: "1", "x-starforge-origin": ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ code: pairing.pairing.code }),
  });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).error.code, "PAIRING_INVALID");

  const second = await (await app.request("/v1/nodes/pairings", userCall("POST", JSON.stringify({ origin: ORIGIN })))).json() as { pairing: { id: string; code: string } };
  const occupied = await app.request("/v1/nodes/pairing-completions", {
    method: "POST",
    headers: { [CONTROL_PROTOCOL_HEADER]: "1", "x-starforge-origin": ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ code: second.pairing.code }),
  });
  assert.equal(occupied.status, 409);
  assert.equal((await occupied.json()).error.code, "NODE_ALREADY_PAIRED");
  assert.equal((db.prepare("SELECT status FROM control_pairings WHERE id = ?").get(second.pairing.id) as { status: string }).status, "open");

  const revoked = await app.request(`/v1/nodes/pairings/${node.pairingId}/revoke`, userCall("POST"));
  assert.equal(revoked.status, 200);
  assert.deepEqual(await revoked.json(), { protocolVersion: 1, ok: true, pairing: { id: node.pairingId, status: "revoked" } });
  const repeat = await app.request(`/v1/nodes/pairings/${node.pairingId}/revoke`, userCall("POST", "{}"));
  assert.equal(repeat.status, 200);
  const claimed = await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, "{}"));
  assert.equal(claimed.status, 401);
  assert.deepEqual(await claimed.json(), { ok: false, error: { code: "UNAUTHORIZED", message: "未授权" } });

  const replaced = await app.request("/v1/nodes/pairing-completions", {
    method: "POST",
    headers: { [CONTROL_PROTOCOL_HEADER]: "1", "x-starforge-origin": ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ code: second.pairing.code }),
  });
  assert.equal(replaced.status, 200);
  const fresh = await replaced.json() as { node: { credential: string; id: string } };
  const early = await app.request(`/v1/nodes/pairings/${second.pairing.id}/revoke`, userCall("POST"));
  assert.equal(early.status, 200);
  const afterRevoke = await app.request("/v1/bridge/intents/claim", nodeCall(fresh.node.credential, { ...fresh.node, tenantId: TENANT, origin: ORIGIN }, "{}"));
  assert.equal(afterRevoke.status, 401);

  const burned = await (await app.request("/v1/nodes/pairings", userCall("POST", JSON.stringify({ origin: ORIGIN })))).json() as { pairing: { id: string; code: string } };
  const gone = await app.request(`/v1/nodes/pairings/${burned.pairing.id}/revoke`, userCall("POST"));
  assert.equal(gone.status, 200);
  const used = await app.request("/v1/nodes/pairing-completions", {
    method: "POST",
    headers: { [CONTROL_PROTOCOL_HEADER]: "1", "x-starforge-origin": ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ code: burned.pairing.code }),
  });
  assert.equal(used.status, 409);
  assert.equal((await used.json()).error.code, "PAIRING_INVALID");

  const expiring = await (await app.request("/v1/nodes/pairings", userCall("POST", JSON.stringify({ origin: ORIGIN })))).json() as { pairing: { code: string } };
  now += CONTROL_PAIRING_TTL_MS + 1;
  const late = await app.request("/v1/nodes/pairing-completions", {
    method: "POST",
    headers: { [CONTROL_PROTOCOL_HEADER]: "1", "x-starforge-origin": ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ code: expiring.pairing.code }),
  });
  assert.equal(late.status, 409);
  assert.equal((await late.json()).error.code, "PAIRING_INVALID");
  assert.equal(count("SELECT COUNT(*) AS n FROM control_intents"), 0);
});

test("claim lease renews in place, rejects a stale epoch, and requeues when it expires", async () => {
  reset();
  let now = Date.parse("2026-10-24T00:00:00.000Z");
  const app = plane(() => new Date(now));
  const { node } = await pair(app);
  const first = await enqueue(app, { subjectRef: "ep_a", charCount: 12 });
  now += 1000;
  const second = await enqueue(app, { subjectRef: "ep_b", charCount: 0 });
  db.prepare(
    `INSERT INTO control_intents (id, tenant_id, user_id, kind, status, intent_json, created_at, updated_at)
     VALUES ('cin_other001', 'tenant_other', 'user_other', ?, 'pending', '{"subjectRef":"ep_other"}', ?, ?)`,
  ).run(CONTROL_INTENT_KIND, "2026-10-24T00:00:00.000Z", "2026-10-24T00:00:00.000Z");

  const empty = await app.request("/v1/bridge/intents/claim", nodeCall("cnk_" + "a".repeat(43), node, "{}"));
  assert.equal(empty.status, 401);

  const opened = await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, "{}"));
  assert.equal(opened.status, 200);
  const claimed = await opened.json() as {
    protocolVersion: number;
    intent: {
      id: string; attemptId: string; kind: string; status: string; claimToken: string;
      lease: { claimedAt: string; expiresAt: string; ttlMs: number; renewEpoch: number };
      intent: { subjectRef?: string; charCount?: number };
    };
  };
  assert.equal(claimed.protocolVersion, 1);
  assert.equal(claimed.intent.id, first.id);
  assert.match(claimed.intent.attemptId, /^cat_[A-Za-z0-9_-]{8}$/u);
  assert.equal(claimed.intent.kind, BRIDGE_JOB_KIND);
  assert.equal(claimed.intent.status, "claimed");
  assert.match(claimed.intent.claimToken, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(claimed.intent.lease.claimedAt, "2026-10-24T00:00:01.000Z");
  assert.equal(claimed.intent.lease.expiresAt, "2026-10-24T00:02:01.000Z");
  assert.equal(claimed.intent.lease.ttlMs, CONTROL_LEASE_TTL_MS);
  assert.equal(claimed.intent.lease.renewEpoch, 0);
  assert.deepEqual(claimed.intent.intent, { subjectRef: "ep_a", charCount: 12 });
  assert.equal(dumpControl().includes(claimed.intent.claimToken), false);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_intent_attempts"), 1);

  const other = await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, "{}"));
  const secondClaim = await other.json() as { intent: { id: string; attemptId: string } };
  assert.equal(secondClaim.intent.id, second.id);
  assert.notEqual(secondClaim.intent.attemptId, claimed.intent.attemptId);

  const wrongWorkspace = await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, JSON.stringify({
    claimToken: claimed.intent.claimToken,
  }), { "x-starforge-workspace": "tenant_other" }));
  assert.equal(wrongWorkspace.status, 403);
  assert.equal((await wrongWorkspace.json()).error.code, "WORKSPACE_MISMATCH");
  const wrongSession = await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, JSON.stringify({
    claimToken: claimed.intent.claimToken,
  }), { "x-starforge-session": "cnd_notthis1" }));
  assert.equal(wrongSession.status, 403);
  assert.equal((await wrongSession.json()).error.code, "SESSION_MISMATCH");
  const wrongOrigin = await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, JSON.stringify({
    claimToken: claimed.intent.claimToken,
  }), { "x-starforge-origin": "http://127.0.0.1:8791" }));
  assert.equal(wrongOrigin.status, 403);
  assert.equal((await wrongOrigin.json()).error.code, "ORIGIN_MISMATCH");

  now += 30_000;
  const renewed = await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, JSON.stringify({
    claimToken: claimed.intent.claimToken,
    renewEpoch: 0,
  })));
  assert.equal(renewed.status, 200);
  const refreshed = await renewed.json() as typeof claimed;
  assert.equal(refreshed.intent.id, first.id);
  assert.equal(refreshed.intent.attemptId, claimed.intent.attemptId);
  assert.equal(refreshed.intent.claimToken, claimed.intent.claimToken);
  assert.equal(refreshed.intent.lease.claimedAt, claimed.intent.lease.claimedAt);
  assert.equal(refreshed.intent.lease.expiresAt, "2026-10-24T00:02:31.000Z");
  assert.equal(refreshed.intent.lease.renewEpoch, 1);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_intent_attempts"), 2);

  const replay = await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, JSON.stringify({
    claimToken: claimed.intent.claimToken,
    renewEpoch: 0,
  })));
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).error.code, "RENEW_REPLAY");
  const epoch = db.prepare("SELECT renew_epoch, lease_expires_at FROM control_intent_attempts WHERE id = ?").get(claimed.intent.attemptId) as {
    renew_epoch: number; lease_expires_at: string;
  };
  assert.equal(epoch.renew_epoch, 1);
  assert.equal(epoch.lease_expires_at, "2026-10-24T00:02:31.000Z");

  now = Date.parse(refreshed.intent.lease.expiresAt);
  const late = await app.request("/v1/bridge/intents/complete", nodeCall(node.credential, node, JSON.stringify({
    intentId: first.id,
    attemptId: claimed.intent.attemptId,
    claimToken: claimed.intent.claimToken,
    status: "succeeded",
    result: { counts: { units: 1 } },
  })));
  assert.equal(late.status, 409);
  assert.equal((await late.json()).error.code, "CLAIM_INVALID");
  const visible = await app.request(`/v1/intents/${first.id}`, userCall("GET"));
  const pending = await visible.json() as { intent: { status: string; attempt: { status: string } } };
  assert.equal(pending.intent.status, "pending");
  assert.equal(pending.intent.attempt.status, "expired");

  const taken = await (await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, "{}"))).json() as typeof claimed;
  assert.equal(taken.intent.id, first.id);
  assert.notEqual(taken.intent.attemptId, claimed.intent.attemptId);
  assert.notEqual(taken.intent.claimToken, claimed.intent.claimToken);
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM control_intent_attempts WHERE intent_id = ?").get(first.id) as { n: number }).n), 2);
  const stale = await app.request("/v1/bridge/intents/complete", nodeCall(node.credential, node, JSON.stringify({
    intentId: first.id,
    attemptId: claimed.intent.attemptId,
    claimToken: claimed.intent.claimToken,
    status: "succeeded",
    result: {},
  })));
  assert.equal(stale.status, 409);
  const third = await (await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, "{}"))).json() as { intent: { id: string } };
  assert.equal(third.intent.id, second.id);
  const foreign = db.prepare("SELECT id, status FROM control_intents WHERE tenant_id = 'tenant_other'").get() as { id: string; status: string };
  assert.equal(foreign.id, "cin_other001");
  assert.equal(foreign.status, "pending");
});

test("complete stores an outcome the user can read back, and a replay does not rewrite it", async () => {
  reset();
  let now = Date.parse("2026-10-24T00:00:00.000Z");
  const app = plane(() => new Date(now));
  const { node } = await pair(app);
  const queued = await enqueue(app, { subjectRef: "ep_done", charCount: 4 });
  const missing = await app.request("/v1/bridge/intents/complete", nodeCall(node.credential, node, JSON.stringify({
    intentId: queued.id,
    attemptId: "cat_example1",
    claimToken: "a".repeat(43),
    status: "succeeded",
    result: { counts: { units: 1 } },
  })));
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).error.code, "CLAIM_INVALID");

  const claimed = await (await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, "{}"))).json() as {
    intent: { id: string; attemptId: string; claimToken: string };
  };
  const bad = await app.request("/v1/bridge/intents/complete", nodeCall(node.credential, node, JSON.stringify({
    intentId: claimed.intent.id,
    attemptId: claimed.intent.attemptId,
    claimToken: claimed.intent.claimToken,
    status: "succeeded",
    result: { errorCode: "ANALYSIS_UNAVAILABLE" },
  })));
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, "INVALID_BODY");

  const done = await app.request("/v1/bridge/intents/complete", nodeCall(node.credential, node, JSON.stringify({
    intentId: claimed.intent.id,
    attemptId: claimed.intent.attemptId,
    claimToken: claimed.intent.claimToken,
    status: "succeeded",
    result: { counts: { units: 1, chars: 4 }, artifactRefs: ["art_example"] },
  })));
  assert.equal(done.status, 200);
  const receipt = await done.json() as {
    protocolVersion: number;
    intent: { id: string; attemptId: string; kind: string; status: string; claimToken?: string; outcome: { id: string; attemptId: string; status: string; result: unknown } };
  };
  assert.equal(receipt.protocolVersion, 1);
  assert.equal(receipt.intent.claimToken, undefined);
  assert.match(receipt.intent.outcome.id, /^cot_[A-Za-z0-9_-]{8}$/u);
  assert.deepEqual(receipt.intent, {
    id: claimed.intent.id,
    attemptId: claimed.intent.attemptId,
    kind: CONTROL_INTENT_KIND,
    status: "succeeded",
    outcome: {
      id: receipt.intent.outcome.id,
      attemptId: claimed.intent.attemptId,
      status: "succeeded",
      result: { artifactRefs: ["art_example"], counts: { chars: 4, units: 1 } },
    },
  });
  assert.equal(JSON.stringify(receipt).includes(claimed.intent.claimToken), false);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_intents"), 1);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_intent_attempts"), 1);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_intent_outcomes"), 1);

  now += CONTROL_LEASE_TTL_MS + 1000;
  const replay = await app.request("/v1/bridge/intents/complete", nodeCall(node.credential, node, JSON.stringify({
    intentId: claimed.intent.id,
    attemptId: claimed.intent.attemptId,
    claimToken: claimed.intent.claimToken,
    status: "succeeded",
    result: { artifactRefs: ["art_example"], counts: { chars: 4, units: 1 } },
  })));
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), receipt);
  const rewrite = await app.request("/v1/bridge/intents/complete", nodeCall(node.credential, node, JSON.stringify({
    intentId: claimed.intent.id,
    attemptId: claimed.intent.attemptId,
    claimToken: claimed.intent.claimToken,
    status: "failed",
    result: { errorCode: "ANALYSIS_UNAVAILABLE" },
  })));
  assert.equal(rewrite.status, 409);
  assert.equal((await rewrite.json()).error.code, "ALREADY_COMPLETE");

  const status = await app.request(`/v1/intents/${queued.id}`, userCall("GET"));
  assert.equal(status.status, 200);
  const body = await status.json() as {
    intent: {
      id: string; kind: string; status: string;
      intent: { subjectRef: string; charCount: number };
      attempt: { id: string; status: string };
      outcome: { status: string; result: unknown } | null;
      claimToken?: string;
    };
  };
  assert.equal(body.intent.claimToken, undefined);
  assert.equal(body.intent.status, "succeeded");
  assert.deepEqual(body.intent.intent, { subjectRef: "ep_done", charCount: 4 });
  assert.equal(body.intent.attempt.id, claimed.intent.attemptId);
  assert.equal(body.intent.attempt.status, "completed");
  assert.equal(body.intent.outcome?.status, "succeeded");
  assert.deepEqual(body.intent.outcome?.result, { artifactRefs: ["art_example"], counts: { chars: 4, units: 1 } });
  assert.equal(JSON.stringify(body).includes(node.credential), false);
  assert.equal(JSON.stringify(body).includes(claimed.intent.claimToken), false);
  const hidden = await app.request("/v1/intents/cin_missing1", userCall("GET"));
  assert.equal(hidden.status, 404);
  assert.equal((await hidden.json()).error.code, "NOT_FOUND");
  assert.equal(count("SELECT COUNT(*) AS n FROM bridge_jobs"), 0);
});

test("rejected bodies never echo paths, and the queue stays free of them", async () => {
  reset();
  const app = plane();
  const attacks = [
    { path: "/v1/intents", init: userCall("POST", JSON.stringify({ kind: CONTROL_INTENT_KIND, intent: { subjectRef: HIDDEN } })) },
    { path: "/v1/intents", init: userCall("POST", JSON.stringify({ kind: CONTROL_INTENT_KIND, intent: { subjectRef: "ep_a" }, dramaId: "dra_example" })) },
    { path: "/v1/intents", init: userCall("POST", JSON.stringify({ kind: "video.generate", intent: {} })) },
    { path: "/v1/nodes/pairings", init: userCall("POST", JSON.stringify({ origin: ORIGIN, tenantId: "tenant_other" })) },
    { path: "/v1/nodes/pairings", init: userCall("POST", JSON.stringify({ origin: "http://127.0.0.1:8790/api" })) },
    { path: "/v1/bridge/intents/complete", init: userCall("POST", JSON.stringify({ intentId: "cin_example1", attemptId: "cat_example1", claimToken: "c".repeat(43), status: "succeeded", result: { artifactRefs: [HIDDEN] } })) },
  ];
  for (const attack of attacks) {
    const response = await app.request(attack.path, attack.init);
    assert.ok(response.status === 400 || response.status === 401, `${attack.path} ${response.status}`);
    const text = await response.text();
    assert.equal(text.includes("Starforge"), false);
    assert.equal(text.includes("master.mp4"), false);
    assert.equal(text.includes("/home/ubuntu"), false);
    assert.equal(text.includes("kernel.sqlite"), false);
    assert.equal(text.includes("dra_example"), false);
    assert.equal(text.includes("\\"), false);
  }
  const oversized = await app.request("/v1/intents", userCall("POST", JSON.stringify({
    kind: CONTROL_INTENT_KIND,
    intent: { subjectRef: "ep_a" },
    pad: "x".repeat(5000),
  })));
  assert.equal(oversized.status, 400);
  assert.equal((await oversized.text()).includes("xxxxx"), false);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_intents"), 0);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_pairings"), 0);
  assert.equal(HOME.includes("/home/ubuntu"), true);
});

test("the open queue is capped and a finished intent does not hold a slot", async () => {
  reset();
  const app = plane();
  const { node } = await pair(app);
  for (let index = 0; index < CONTROL_QUEUE_LIMIT; index += 1) {
    await enqueue(app, { subjectRef: `ep_${index}`, charCount: index });
  }
  const full = await app.request("/v1/intents", userCall("POST", JSON.stringify({
    kind: CONTROL_INTENT_KIND, intent: { subjectRef: "ep_overflow", charCount: 1 },
  })));
  assert.equal(full.status, 409);
  assert.equal((await full.json()).error.code, "QUEUE_FULL");
  const claimed = await (await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, "{}"))).json() as {
    intent: { id: string; attemptId: string; claimToken: string };
  };
  const done = await app.request("/v1/bridge/intents/complete", nodeCall(node.credential, node, JSON.stringify({
    intentId: claimed.intent.id,
    attemptId: claimed.intent.attemptId,
    claimToken: claimed.intent.claimToken,
    status: "failed",
    result: { errorCode: "ANALYSIS_UNAVAILABLE", counts: { units: 0 } },
  })));
  assert.equal(done.status, 200);
  assert.equal((await done.json() as { intent: { status: string } }).intent.status, "failed");
  const next = await enqueue(app, { subjectRef: "ep_overflow", charCount: 1 });
  assert.match(next.id, /^cin_/u);
});

test("mounted kernel routes keep phase 1 and 2, and the control queue is the one a node polls", async () => {
  reset();
  const root = new Hono();
  root.route("/api", api);
  const jobsBefore = count("SELECT COUNT(*) AS n FROM jobs");
  const interventions = count("SELECT COUNT(*) AS n FROM automation_manual_interventions");

  const denied = await root.request("/api/v1/intents", { method: "POST", body: "{}" });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("www-authenticate"), "Bearer");
  const health = await root.request("/api/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const nodeDenied = await root.request("/api/node/status");
  assert.equal(nodeDenied.status, 401);
  const nodeOnControl = await root.request("/api/v1/intents", userCall("POST", JSON.stringify({
    kind: CONTROL_INTENT_KIND, intent: { subjectRef: "ep_kernel", charCount: 3 },
  }), NODE_TOKEN));
  assert.equal(nodeOnControl.status, 401);
  const controlOnBridge = await root.request("/api/bridge/jobs/claim", userCall("POST", "{}"));
  assert.equal(controlOnBridge.status, 401);

  const status = await root.request("/api/node/status", userCall("GET", undefined, NODE_TOKEN));
  assert.equal(status.status, 200);
  assert.equal((await status.json()).protocolVersion, 1);
  const local = await root.request("/api/bridge/jobs/claim", userCall("POST", "{}", NODE_TOKEN));
  assert.equal(local.status, 200);
  assert.deepEqual(await local.json(), { protocolVersion: 1, ok: true, job: null });

  const queued = await root.request("/api/v1/intents", userCall("POST", JSON.stringify({
    kind: CONTROL_INTENT_KIND, intent: { subjectRef: "ep_kernel", charCount: 3 },
  })));
  assert.equal(queued.status, 200);
  const intent = await queued.json() as { intent: { id: string } };
  const opened = await root.request("/api/v1/nodes/pairings", userCall("POST", JSON.stringify({ origin: ORIGIN })));
  const pairing = await opened.json() as { pairing: { code: string } };
  const completed = await root.request("/api/v1/nodes/pairing-completions", {
    method: "POST",
    headers: { [CONTROL_PROTOCOL_HEADER]: "1", "x-starforge-origin": ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ code: pairing.pairing.code }),
  });
  assert.equal(completed.status, 200);
  const node = await completed.json() as { node: { id: string; tenantId: string; origin: string; credential: string } };
  const claimed = await root.request("/api/v1/bridge/intents/claim", nodeCall(node.node.credential, node.node, "{}"));
  assert.equal(claimed.status, 200);
  const payload = await claimed.json() as { intent: { id: string; attemptId: string; claimToken: string; intent: { subjectRef: string; charCount: number } } };
  assert.equal(payload.intent.id, intent.intent.id);
  assert.deepEqual(payload.intent.intent, { subjectRef: "ep_kernel", charCount: 3 });
  const finished = await root.request("/api/v1/bridge/intents/complete", nodeCall(node.node.credential, node.node, JSON.stringify({
    intentId: payload.intent.id,
    attemptId: payload.intent.attemptId,
    claimToken: payload.intent.claimToken,
    status: "succeeded",
    result: { counts: { units: 1 } },
  })));
  assert.equal(finished.status, 200);
  const read = await root.request(`/api/v1/intents/${intent.intent.id}`, userCall("GET"));
  assert.equal(read.status, 200);
  const viewed = await read.json() as { intent: { status: string; outcome: { result: unknown } } };
  assert.equal(viewed.intent.status, "succeeded");
  assert.deepEqual(viewed.intent.outcome.result, { counts: { units: 1 } });
  assert.equal(JSON.stringify(viewed).includes(payload.intent.claimToken), false);
  assert.equal(dumpControl().includes(node.node.credential), false);
  assert.equal(dumpControl().includes(payload.intent.claimToken), false);

  assert.equal(count("SELECT COUNT(*) AS n FROM jobs"), jobsBefore);
  assert.equal(count("SELECT COUNT(*) AS n FROM automation_manual_interventions"), interventions);
  assert.equal(count("SELECT COUNT(*) AS n FROM bridge_jobs"), 0);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_intent_outcomes"), 1);
});

const PASSWORD = "correct-horse-1";
const OTHER_PASSWORD = "other-horse-2";

type SessionPayload = {
  protocolVersion: number;
  ok: true;
  account: { userId: string; tenantId: string; email: string };
  session: { token: string; expiresAt: string; ttlMs: number };
};

function accountOverrides(): Env {
  return {
    KERNEL_CONTROL_AUTH: "1",
    KERNEL_CONTROL_TOKEN: "",
    KERNEL_CONTROL_TENANT_ID: "",
    KERNEL_CONTROL_USER_ID: "",
  };
}

function dumpAuth(): string {
  const tables = ["control_tenants", "control_users", "control_sessions"];
  return tables.map((table) => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())).join("\n");
}

async function registerAccount(app: Hono, email: string, password = PASSWORD) {
  const response = await app.request("/v1/auth/register", userCall("POST", JSON.stringify({ email, password }), ""));
  assert.equal(response.status, 200);
  const body = await response.json() as SessionPayload;
  assert.equal(body.protocolVersion, CONTROL_PROTOCOL_VERSION);
  assert.equal(body.account.email, email.trim().toLowerCase());
  assert.match(body.account.userId, /^cus_[A-Za-z0-9_-]{8}$/u);
  assert.match(body.account.tenantId, /^ctn_[A-Za-z0-9_-]{8}$/u);
  assert.match(body.session.token, /^cst_[A-Za-z0-9_-]{43}$/u);
  assert.equal(body.session.ttlMs, CONTROL_SESSION_TTL_MS);
  const setCookie = response.headers.get("set-cookie") ?? "";
  assert.equal(setCookie, `${CONTROL_SESSION_COOKIE}=${body.session.token}; HttpOnly; Path=/api/v1; SameSite=Lax; Max-Age=${CONTROL_SESSION_TTL_MS / 1000}`);
  assert.equal(JSON.stringify(body).includes(password), false);
  assert.equal(setCookie.includes(password), false);
  assert.equal(dumpAuth().includes(password), false);
  assert.equal(dumpAuth().includes(body.session.token), false);
  const stored = db.prepare("SELECT email, password_hash, password_salt, password_params FROM control_users WHERE id = ?").get(body.account.userId) as {
    email: string; password_hash: string; password_salt: string; password_params: string;
  };
  assert.equal(stored.email, body.account.email);
  assert.match(stored.password_hash, /^[0-9a-f]{64}$/u);
  assert.match(stored.password_salt, /^[0-9a-f]{32}$/u);
  assert.match(stored.password_params, /^scrypt\$/u);
  const session = db.prepare("SELECT token_hash, revoked_at FROM control_sessions WHERE user_id = ?").get(body.account.userId) as {
    token_hash: string; revoked_at: string | null;
  };
  assert.match(session.token_hash, /^[0-9a-f]{64}$/u);
  assert.equal(session.revoked_at, null);
  return body;
}

test("a session registers, logs in, enqueues, and pairs without the pilot token", async () => {
  reset();
  const app = plane(() => new Date("2026-10-25T00:00:00.000Z"), accountOverrides());
  const registered = await registerAccount(app, "Ada@Example.com");
  const queued = await enqueue(app, { subjectRef: "ep_session", charCount: 9 }, registered.session.token);
  const { node } = await pair(app, ORIGIN, registered.session.token, registered.account.tenantId);
  const me = await app.request("/v1/me", userCall("GET", undefined, registered.session.token));
  assert.equal(me.status, 200);
  assert.deepEqual(await me.json(), {
    protocolVersion: 1,
    ok: true,
    account: {
      userId: registered.account.userId,
      tenantId: registered.account.tenantId,
      email: "ada@example.com",
      auth: "session",
    },
  });
  const status = await app.request(`/v1/intents/${queued.id}`, userCall("GET", undefined, registered.session.token));
  assert.equal(status.status, 200);
  assert.equal((await status.json() as { intent: { status: string } }).intent.status, "pending");

  const loggedIn = await app.request("/v1/auth/login", userCall("POST", JSON.stringify({
    email: "ada@example.com",
    password: PASSWORD,
  }), ""));
  assert.equal(loggedIn.status, 200);
  const second = await loggedIn.json() as SessionPayload;
  assert.notEqual(second.session.token, registered.session.token);
  assert.equal(second.account.userId, registered.account.userId);
  assert.equal(second.account.tenantId, registered.account.tenantId);
  const again = await enqueue(app, { subjectRef: "ep_login", charCount: 2 }, second.session.token);
  assert.match(again.id, /^cin_/u);

  const cookieOnly = await app.request("/v1/me", {
    headers: { [CONTROL_PROTOCOL_HEADER]: "1", cookie: `${CONTROL_SESSION_COOKIE}=${second.session.token}` },
  });
  assert.equal(cookieOnly.status, 200);
  assert.equal((await cookieOnly.json() as { account: { auth: string } }).account.auth, "session");
  const bearerWins = await app.request("/v1/me", {
    headers: {
      [CONTROL_PROTOCOL_HEADER]: "1",
      authorization: "Bearer not-a-session",
      cookie: `${CONTROL_SESSION_COOKIE}=${second.session.token}`,
    },
  });
  assert.equal(bearerWins.status, 401);

  const sessionOnNode = await app.request("/v1/bridge/intents/claim", nodeCall(registered.session.token, node, "{}"));
  assert.equal(sessionOnNode.status, 401);
  const claimed = await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, "{}"));
  assert.equal(claimed.status, 200);
  // Both intents share the frozen clock, so the oldest row is the lower id.
  const oldest = [queued.id, again.id].sort()[0];
  assert.equal((await claimed.json() as { intent: { id: string } }).intent.id, oldest);

  const refreshed = await app.request("/v1/auth/refresh", userCall("POST", "", registered.session.token));
  assert.equal(refreshed.status, 200);
  const rotated = await refreshed.json() as SessionPayload;
  assert.notEqual(rotated.session.token, registered.session.token);
  assert.equal(rotated.session.expiresAt, "2026-10-25T12:00:00.000Z");
  assert.equal((await app.request("/v1/me", userCall("GET", undefined, registered.session.token))).status, 401);
  assert.equal((await app.request("/v1/me", userCall("GET", undefined, rotated.session.token))).status, 200);
  assert.equal(dumpAuth().includes(rotated.session.token), false);
  assert.equal(dumpAuth().includes(PASSWORD), false);
  assert.equal(count("SELECT COUNT(*) AS n FROM bridge_jobs"), 0);
});

test("a bad password and an unknown email are the same 401 and store nothing new", async () => {
  reset();
  const app = plane(() => new Date("2026-10-25T00:00:00.000Z"), accountOverrides());
  await registerAccount(app, "ada@example.com");
  const before = count("SELECT COUNT(*) AS n FROM control_sessions");
  const wrong = await app.request("/v1/auth/login", userCall("POST", JSON.stringify({
    email: "ada@example.com",
    password: "not-the-password",
  }), ""));
  const unknown = await app.request("/v1/auth/login", userCall("POST", JSON.stringify({
    email: "missing@example.com",
    password: PASSWORD,
  }), ""));
  for (const response of [wrong, unknown]) {
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.deepEqual(await response.json(), { ok: false, error: { code: "UNAUTHORIZED", message: "未授权" } });
  }
  assert.equal(count("SELECT COUNT(*) AS n FROM control_sessions"), before);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_users"), 1);
  const shaped = await app.request("/v1/auth/register", userCall("POST", JSON.stringify({
    email: "ada@example.com",
    password: "x",
    tenantId: "tenant_other",
    userId: "user_other",
  }), ""));
  assert.equal(shaped.status, 400);
  assert.equal((await shaped.json()).error.code, "INVALID_BODY");
  assert.equal((await app.request("/v1/auth/register", userCall("POST", JSON.stringify({
    email: "ada@example.com",
    password: OTHER_PASSWORD,
  }), ""))).status, 409);
  const taken = await app.request("/v1/auth/register", userCall("POST", JSON.stringify({
    email: "Ada@Example.com",
    password: OTHER_PASSWORD,
  }), ""));
  assert.equal(taken.status, 409);
  assert.deepEqual(await taken.json(), { ok: false, error: { code: "EMAIL_TAKEN", message: "该邮箱已注册" } });
  assert.equal(count("SELECT COUNT(*) AS n FROM control_users"), 1);
  assert.equal(dumpAuth().includes(OTHER_PASSWORD), false);
  assert.equal(dumpAuth().includes("not-the-password"), false);
  const upgrade = await app.request("/v1/auth/register", userCall("POST", JSON.stringify({
    email: "new@example.com",
    password: PASSWORD,
  }), "", "2"));
  assert.equal(upgrade.status, 426);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_users"), 1);
});

test("a revoked or expired session is 401 and cannot enqueue", async () => {
  reset();
  let now = Date.parse("2026-10-25T00:00:00.000Z");
  const app = plane(() => new Date(now), accountOverrides());
  const registered = await registerAccount(app, "ada@example.com");
  const loggedOut = await app.request("/v1/auth/logout", userCall("POST", "", registered.session.token));
  assert.equal(loggedOut.status, 200);
  assert.equal(loggedOut.headers.get("set-cookie"), `${CONTROL_SESSION_COOKIE}=; HttpOnly; Path=/api/v1; SameSite=Lax; Max-Age=0`);
  const body = await loggedOut.json() as { protocolVersion: number; session: { id: string; status: string } };
  assert.equal(body.protocolVersion, 1);
  assert.match(body.session.id, /^css_[A-Za-z0-9_-]{8}$/u);
  assert.equal(body.session.status, "revoked");
  assert.equal(JSON.stringify(body).includes(registered.session.token), false);
  const revoked = db.prepare("SELECT revoked_at FROM control_sessions WHERE id = ?").get(body.session.id) as { revoked_at: string };
  assert.equal(revoked.revoked_at, "2026-10-25T00:00:00.000Z");
  const again = await app.request("/v1/intents", userCall("POST", JSON.stringify({
    kind: CONTROL_INTENT_KIND, intent: { subjectRef: "ep_revoked", charCount: 1 },
  }), registered.session.token));
  assert.equal(again.status, 401);
  assert.deepEqual(await again.json(), { ok: false, error: { code: "UNAUTHORIZED", message: "未授权" } });
  const refresh = await app.request("/v1/auth/refresh", userCall("POST", "", registered.session.token));
  assert.equal(refresh.status, 401);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_intents"), 0);

  const loggedIn = await app.request("/v1/auth/login", userCall("POST", JSON.stringify({
    email: "ada@example.com",
    password: PASSWORD,
  }), ""));
  assert.equal(loggedIn.status, 200);
  const fresh = await loggedIn.json() as SessionPayload;
  now += CONTROL_SESSION_TTL_MS;
  const expired = await app.request("/v1/intents", userCall("POST", JSON.stringify({
    kind: CONTROL_INTENT_KIND, intent: { subjectRef: "ep_expired", charCount: 1 },
  }), fresh.session.token));
  assert.equal(expired.status, 401);
  assert.equal((await app.request("/v1/auth/logout", userCall("POST", "", fresh.session.token))).status, 401);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_intents"), 0);
});

test("sessions stay inside their tenant and cannot self-assert another", async () => {
  reset();
  const app = plane(() => new Date("2026-10-25T00:00:00.000Z"), accountOverrides());
  const ada = await registerAccount(app, "ada@example.com", PASSWORD);
  const bao = await registerAccount(app, "bao@example.com", OTHER_PASSWORD);
  assert.notEqual(ada.account.tenantId, bao.account.tenantId);
  const queued = await enqueue(app, { subjectRef: "ep_ada", charCount: 4 }, ada.session.token);
  const { pairing, node } = await pair(app, ORIGIN, ada.session.token, ada.account.tenantId);
  const hidden = await app.request(`/v1/intents/${queued.id}`, userCall("GET", undefined, bao.session.token));
  assert.equal(hidden.status, 404);
  assert.equal((await hidden.json()).error.code, "NOT_FOUND");
  const revoke = await app.request(`/v1/nodes/pairings/${pairing.id}/revoke`, userCall("POST", "", bao.session.token));
  assert.equal(revoke.status, 404);
  assert.equal((await revoke.json()).error.code, "NOT_FOUND");
  const foreign = await app.request("/v1/nodes/pairings", userCall("POST", JSON.stringify({
    origin: ORIGIN,
    tenantId: ada.account.tenantId,
    userId: ada.account.userId,
  }), bao.session.token));
  assert.equal(foreign.status, 400);
  assert.equal((await foreign.json()).error.code, "INVALID_BODY");
  const { node: other } = await pair(app, "http://127.0.0.1:8791", bao.session.token, bao.account.tenantId);
  const missed = await app.request("/v1/bridge/intents/claim", nodeCall(other.credential, other, "{}"));
  assert.equal(missed.status, 200);
  assert.equal((await missed.json() as { intent: unknown }).intent, null);
  const claimed = await app.request("/v1/bridge/intents/claim", nodeCall(node.credential, node, "{}"));
  assert.equal(claimed.status, 200);
  assert.equal((await claimed.json() as { intent: { id: string } }).intent.id, queued.id);
  const own = await app.request(`/v1/intents/${queued.id}`, userCall("GET", undefined, ada.session.token));
  assert.equal(own.status, 200);
  assert.equal((await own.json() as { intent: { status: string } }).intent.status, "claimed");
});

test("account auth stays closed until enabled, and the pilot token remains a separate bootstrap", async () => {
  reset();
  const closed = new Hono();
  mountControlPlane(closed, { env: env({ KERNEL_CONTROL_TOKEN: "  ", KERNEL_CONTROL_TENANT_ID: "", KERNEL_CONTROL_USER_ID: "" }) });
  const register = await closed.request("/v1/auth/register", userCall("POST", JSON.stringify({
    email: "ada@example.com", password: PASSWORD,
  }), ""));
  const login = await closed.request("/v1/auth/login", userCall("POST", JSON.stringify({
    email: "ada@example.com", password: PASSWORD,
  }), ""));
  const intents = await closed.request("/v1/intents", userCall("POST", "{}", ""));
  for (const response of [register, login, intents]) {
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { ok: false, error: { code: "UNAUTHORIZED", message: "未授权" } });
  }
  assert.equal(count("SELECT COUNT(*) AS n FROM control_users"), 0);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_intents"), 0);

  const root = new Hono();
  root.route("/api", api);
  const mounted = await root.request("/api/v1/auth/register", userCall("POST", JSON.stringify({
    email: "ada@example.com", password: PASSWORD,
  }), ""));
  assert.equal(mounted.status, 401);
  assert.equal(count("SELECT COUNT(*) AS n FROM control_users"), 0);

  const both = plane(() => new Date("2026-10-25T00:00:00.000Z"), { KERNEL_CONTROL_AUTH: "1" });
  const ada = await registerAccount(both, "ada@example.com");
  const bootstrapped = await both.request("/v1/intents", userCall("POST", JSON.stringify({
    kind: CONTROL_INTENT_KIND, intent: { subjectRef: "ep_boot", charCount: 1 },
  })));
  assert.equal(bootstrapped.status, 200);
  const bootIntent = await bootstrapped.json() as { intent: { id: string } };
  const row = db.prepare("SELECT tenant_id, user_id FROM control_intents WHERE id = ?").get(bootIntent.intent.id) as {
    tenant_id: string; user_id: string;
  };
  assert.equal(row.tenant_id, TENANT);
  assert.equal(row.user_id, USER);
  const mine = await both.request("/v1/intents", userCall("POST", JSON.stringify({
    kind: CONTROL_INTENT_KIND, intent: { subjectRef: "ep_ada", charCount: 1 },
  }), ada.session.token));
  assert.equal(mine.status, 200);
  const mineId = (await mine.json() as { intent: { id: string } }).intent.id;
  assert.equal((await both.request(`/v1/intents/${mineId}`, userCall("GET"))).status, 404);
  assert.equal((await both.request(`/v1/intents/${bootIntent.intent.id}`, userCall("GET", undefined, ada.session.token))).status, 404);
  const who = await both.request("/v1/me", userCall("GET"));
  assert.deepEqual(await who.json(), {
    protocolVersion: 1,
    ok: true,
    account: { userId: USER, tenantId: TENANT, email: null, auth: "bootstrap" },
  });
  const pilotLogout = await both.request("/v1/auth/logout", userCall("POST", ""));
  assert.equal(pilotLogout.status, 401);
  const nodeStill = await both.request("/v1/nodes/pairing-completions", { method: "POST" });
  assert.equal(nodeStill.status, 401);
});
