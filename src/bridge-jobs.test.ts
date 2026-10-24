import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { Hono } from "hono";
import type { RuntimeEnvironment } from "./runtime.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-bridge-jobs-"));
const previous = {
  KERNEL_DATA_DIR: process.env.KERNEL_DATA_DIR,
  KERNEL_NODE_TOKEN: process.env.KERNEL_NODE_TOKEN,
  KERNEL_NODE_ID: process.env.KERNEL_NODE_ID,
};
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_NODE_TOKEN = "phase2-test-token";
process.env.KERNEL_NODE_ID = "phase2-node";
const { db } = await import("./db.ts");
const {
  BRIDGE_JOB_KIND,
  BRIDGE_JOB_LEASE_TTL_MS,
  BRIDGE_JOB_QUEUE_LIMIT,
  BRIDGE_PROTOCOL_VERSION,
  mountBridgeJobs,
} = await import("./bridge-jobs.ts");
const { api } = await import("./api.ts");

const TOKEN = "phase2-test-token";
const HIDDEN = "C:\\Starforge\\shared\\data\\master.mp4";
const HOME = "/home/ubuntu/kernel.sqlite";
type Env = RuntimeEnvironment;

function env(overrides: Env = {}): Env {
  return { KERNEL_NODE_TOKEN: TOKEN, KERNEL_NODE_ID: "phase2-node", ...overrides };
}

function bridge(now: () => Date = () => new Date("2026-10-24T00:00:00.000Z")) {
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true }));
  mountBridgeJobs(app, { env: env(), now });
  return app;
}

function authed(token = TOKEN, method = "POST", body?: string): RequestInit {
  return {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body } : {}),
  };
}

function resetQueue(): void {
  db.exec("DELETE FROM bridge_jobs");
}

function count(sql: string): number {
  return Number((db.prepare(sql).get() as { n: number }).n);
}

async function fixture(app: Hono, intent: { subjectRef?: string; charCount?: number } = { subjectRef: "ep_a", charCount: 12 }) {
  const response = await app.request("/bridge/jobs/fixture", authed(TOKEN, "POST", JSON.stringify({
    kind: BRIDGE_JOB_KIND,
    intent,
  })));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const payload = await response.json() as { protocolVersion: number; ok: true; job: { id: string; kind: string; status: string } };
  assert.deepEqual(payload, {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    ok: true,
    job: { id: payload.job.id, kind: BRIDGE_JOB_KIND, status: "pending" },
  });
  assert.match(payload.job.id, /^brj_[A-Za-z0-9_-]{8}$/u);
  assert.equal(JSON.stringify(payload).includes(HIDDEN), false);
  return payload.job;
}

after(() => {
  db.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(directory, { recursive: true, force: true });
});

test("missing and wrong node tokens are the same 401 on every bridge route", async () => {
  resetQueue();
  const app = bridge();
  const paths = ["/bridge/jobs/fixture", "/bridge/jobs/claim", "/bridge/jobs/complete", "/bridge/not-a-route"];
  for (const path of paths) {
    const missing = await app.request(path, { method: "POST", body: JSON.stringify({ kind: BRIDGE_JOB_KIND, intent: {} }) });
    const wrong = await app.request(path, authed("other-token", "POST", JSON.stringify({ kind: BRIDGE_JOB_KIND, intent: { subjectRef: "ep_a" } })));
    const query = await app.request(`${path}?access_token=${TOKEN}`, { method: "POST" });
    for (const response of [missing, wrong, query]) {
      assert.equal(response.status, 401);
      assert.equal(response.headers.get("www-authenticate"), "Bearer");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(await response.json(), { ok: false, error: { code: "UNAUTHORIZED", message: "未授权" } });
    }
  }
  const health = await app.request("/health", authed("nope", "GET"));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  const closed = new Hono();
  mountBridgeJobs(closed, { env: env({ KERNEL_NODE_TOKEN: "  " }) });
  assert.equal((await closed.request("/bridge/jobs/claim", authed())).status, 401);
  assert.equal(count("SELECT COUNT(*) AS n FROM bridge_jobs"), 0);
});

test("claim with nothing queued returns an empty versioned body", async () => {
  resetQueue();
  const response = await bridge().request("/bridge/jobs/claim", authed());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { protocolVersion: 1, ok: true, job: null });
  assert.equal(BRIDGE_PROTOCOL_VERSION, 1);
  assert.equal(BRIDGE_JOB_LEASE_TTL_MS, 120_000);
});

test("fixture claim is one job, and the holder can refresh the same lease", async () => {
  resetQueue();
  let now = Date.parse("2026-10-24T00:00:00.000Z");
  const app = bridge(() => new Date(now));
  const first = await fixture(app, { subjectRef: "ep_a", charCount: 12 });
  now += 1000;
  const second = await fixture(app, { subjectRef: "ep_b", charCount: 0 });

  const opened = await app.request("/bridge/jobs/claim", authed(TOKEN, "POST", "{}"));
  assert.equal(opened.status, 200);
  const claimed = await opened.json() as {
    protocolVersion: number;
    job: {
      id: string; kind: string; status: string; claimToken: string;
      lease: { claimedAt: string; expiresAt: string; ttlMs: number };
      intent: { subjectRef?: string; charCount?: number };
    };
  };
  assert.equal(claimed.protocolVersion, 1);
  assert.equal(claimed.job.id, first.id);
  assert.equal(claimed.job.kind, BRIDGE_JOB_KIND);
  assert.equal(claimed.job.status, "claimed");
  assert.match(claimed.job.claimToken, /^[A-Za-z0-9_-]{32}$/u);
  assert.equal(claimed.job.lease.claimedAt, "2026-10-24T00:00:01.000Z");
  assert.equal(claimed.job.lease.expiresAt, "2026-10-24T00:02:01.000Z");
  assert.equal(claimed.job.lease.ttlMs, BRIDGE_JOB_LEASE_TTL_MS);
  assert.deepEqual(claimed.job.intent, { subjectRef: "ep_a", charCount: 12 });
  const token = claimed.job.claimToken;
  const stored = db.prepare(
    "SELECT intent_json, result_json, claim_token_hash FROM bridge_jobs WHERE id=?",
  ).get(first.id) as { intent_json: string; result_json: string | null; claim_token_hash: string | null };
  assert.equal(stored.intent_json.includes("\\"), false);
  assert.equal(stored.intent_json.includes(token), false);
  assert.equal(stored.claim_token_hash?.includes(token), false);
  assert.equal(JSON.stringify(stored).includes(token), false);

  const idle = await app.request("/bridge/jobs/claim", authed(TOKEN, "POST", "{}"));
  const other = await idle.json() as { job: { id: string } | null };
  assert.equal(other.job?.id, second.id);

  now += 30_000;
  const again = await app.request("/bridge/jobs/claim", authed(TOKEN, "POST", JSON.stringify({ claimToken: token })));
  assert.equal(again.status, 200);
  const refreshed = await again.json() as typeof claimed;
  assert.equal(refreshed.job.id, first.id);
  assert.equal(refreshed.job.claimToken, token);
  assert.equal(refreshed.job.lease.claimedAt, claimed.job.lease.claimedAt);
  assert.equal(refreshed.job.lease.expiresAt, "2026-10-24T00:02:31.000Z");
  assert.deepEqual(refreshed.job.intent, claimed.job.intent);
  const third = await app.request("/bridge/jobs/claim", authed());
  assert.deepEqual(await third.json(), { protocolVersion: 1, ok: true, job: null });
});

test("complete accepts succeeded, failed, and cancelled, and rejects a missing claim", async () => {
  resetQueue();
  let now = Date.parse("2026-10-24T00:00:00.000Z");
  const app = bridge(() => new Date(now));
  const queued = await fixture(app, { subjectRef: "ep_done", charCount: 4 });
  const missing = await app.request("/bridge/jobs/complete", authed(TOKEN, "POST", JSON.stringify({
    jobId: queued.id,
    claimToken: "a".repeat(32),
    status: "succeeded",
    result: { counts: { units: 1 } },
  })));
  assert.equal(missing.status, 409);
  assert.deepEqual(await missing.json(), { ok: false, error: { code: "CLAIM_INVALID", message: "领取凭证无效或已过期" } });
  assert.equal(count("SELECT COUNT(*) AS n FROM bridge_jobs WHERE status='pending'"), 1);

  const claimed = await (await app.request("/bridge/jobs/claim", authed())).json() as { job: { id: string; claimToken: string } };
  const wrong = await app.request("/bridge/jobs/complete", authed(TOKEN, "POST", JSON.stringify({
    jobId: claimed.job.id,
    claimToken: "b".repeat(32),
    status: "succeeded",
    result: {},
  })));
  assert.equal(wrong.status, 409);
  assert.equal((await wrong.json()).error.code, "CLAIM_INVALID");

  const badResult = await app.request("/bridge/jobs/complete", authed(TOKEN, "POST", JSON.stringify({
    jobId: claimed.job.id,
    claimToken: claimed.job.claimToken,
    status: "succeeded",
    result: { errorCode: "ANALYSIS_UNAVAILABLE" },
  })));
  assert.equal(badResult.status, 400);
  assert.equal((await badResult.json()).error.code, "INVALID_BODY");

  const done = await app.request("/bridge/jobs/complete", authed(TOKEN, "POST", JSON.stringify({
    jobId: claimed.job.id,
    claimToken: claimed.job.claimToken,
    status: "succeeded",
    result: { counts: { units: 1, chars: 4 }, artifactRefs: ["art_example"] },
  })));
  assert.equal(done.status, 200);
  const receipt = await done.json() as { protocolVersion: number; job: { id: string; kind: string; status: string; result: unknown; claimToken?: string; intent?: unknown } };
  assert.equal(receipt.protocolVersion, 1);
  assert.equal(receipt.job.claimToken, undefined);
  assert.equal(receipt.job.intent, undefined);
  assert.deepEqual(receipt.job, {
    id: claimed.job.id,
    kind: BRIDGE_JOB_KIND,
    status: "succeeded",
    result: { artifactRefs: ["art_example"], counts: { chars: 4, units: 1 } },
  });

  now += BRIDGE_JOB_LEASE_TTL_MS + 1000;
  const replay = await app.request("/bridge/jobs/complete", authed(TOKEN, "POST", JSON.stringify({
    jobId: claimed.job.id,
    claimToken: claimed.job.claimToken,
    status: "succeeded",
    result: { artifactRefs: ["art_example"], counts: { units: 1, chars: 4 } },
  })));
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), receipt);
  const rewrite = await app.request("/bridge/jobs/complete", authed(TOKEN, "POST", JSON.stringify({
    jobId: claimed.job.id,
    claimToken: claimed.job.claimToken,
    status: "failed",
    result: { errorCode: "ANALYSIS_UNAVAILABLE" },
  })));
  assert.equal(rewrite.status, 409);
  assert.deepEqual(await rewrite.json(), { ok: false, error: { code: "ALREADY_COMPLETE", message: "任务已结束，不能改写回执" } });
  const reclaim = await app.request("/bridge/jobs/claim", authed(TOKEN, "POST", JSON.stringify({ claimToken: claimed.job.claimToken })));
  assert.equal(reclaim.status, 409);

  for (const status of ["failed", "cancelled"] as const) {
    const job = await fixture(app, { subjectRef: status === "failed" ? "ep_fail" : "ep_cancel", charCount: 1 });
    const held = await (await app.request("/bridge/jobs/claim", authed())).json() as { job: { id: string; claimToken: string } };
    assert.equal(held.job.id, job.id);
    const finished = await app.request("/bridge/jobs/complete", authed(TOKEN, "POST", JSON.stringify({
      jobId: held.job.id,
      claimToken: held.job.claimToken,
      status,
      result: { errorCode: status === "failed" ? "ANALYSIS_UNAVAILABLE" : "CANCELLED", counts: { units: 0 } },
    })));
    assert.equal(finished.status, 200);
    assert.equal((await finished.json()).job.status, status);
  }

  const expiring = await fixture(app, { subjectRef: "ep_expire", charCount: 2 });
  const held = await (await app.request("/bridge/jobs/claim", authed())).json() as { job: { id: string; claimToken: string; lease: { expiresAt: string } } };
  assert.equal(held.job.id, expiring.id);
  now = Date.parse(held.job.lease.expiresAt);
  const late = await app.request("/bridge/jobs/complete", authed(TOKEN, "POST", JSON.stringify({
    jobId: held.job.id,
    claimToken: held.job.claimToken,
    status: "succeeded",
    result: { counts: { units: 1 } },
  })));
  assert.equal(late.status, 409);
  assert.equal((await late.json()).error.code, "CLAIM_INVALID");
  const taken = await (await app.request("/bridge/jobs/claim", authed())).json() as { job: { id: string; claimToken: string } };
  assert.equal(taken.job.id, expiring.id);
  assert.notEqual(taken.job.claimToken, held.job.claimToken);
  const stale = await app.request("/bridge/jobs/complete", authed(TOKEN, "POST", JSON.stringify({
    jobId: expiring.id,
    claimToken: held.job.claimToken,
    status: "succeeded",
    result: {},
  })));
  assert.equal(stale.status, 409);
  const fresh = await app.request("/bridge/jobs/complete", authed(TOKEN, "POST", JSON.stringify({
    jobId: taken.job.id,
    claimToken: taken.job.claimToken,
    status: "succeeded",
    result: {},
  })));
  assert.equal(fresh.status, 200);
  assert.deepEqual((await fresh.json() as { job: { result: unknown } }).job.result, {});
});

test("rejected bodies and stored receipts never contain paths or the claim token", async () => {
  resetQueue();
  const app = bridge();
  const attacks = [
    { path: "/bridge/jobs/fixture", body: HIDDEN },
    { path: "/bridge/jobs/fixture", body: JSON.stringify({ kind: HIDDEN, intent: { subjectRef: "ep_a" } }) },
    { path: "/bridge/jobs/fixture", body: JSON.stringify({ kind: BRIDGE_JOB_KIND, intent: { subjectRef: HIDDEN, charCount: 1 } }) },
    { path: "/bridge/jobs/fixture", body: JSON.stringify({ kind: BRIDGE_JOB_KIND, intent: { subjectRef: HOME } }) },
    { path: "/bridge/jobs/fixture", body: JSON.stringify({ kind: BRIDGE_JOB_KIND, intent: { note: HIDDEN } }) },
    { path: "/bridge/jobs/claim", body: HIDDEN },
    { path: "/bridge/jobs/claim", body: JSON.stringify({ claimToken: HIDDEN }) },
    { path: "/bridge/jobs/complete", body: JSON.stringify({ jobId: "brj_example1", claimToken: "c".repeat(32), status: "succeeded", result: { artifactRefs: [HIDDEN] } }) },
    { path: "/bridge/jobs/complete", body: JSON.stringify({ jobId: "brj_example1", claimToken: "c".repeat(32), status: "failed", result: { errorCode: "BAD", path: HOME } }) },
    { path: "/bridge/jobs/fixture", body: JSON.stringify({ kind: BRIDGE_JOB_KIND, intent: { subjectRef: "ep_a" }, path: HIDDEN, pad: "x".repeat(5000) }) },
  ];
  for (const attack of attacks) {
    const response = await app.request(attack.path, authed(TOKEN, "POST", attack.body));
    assert.ok(response.status === 400 || response.status === 409, `${attack.path} ${response.status}`);
    const text = await response.text();
    assert.equal(text.includes("Starforge"), false);
    assert.equal(text.includes("master.mp4"), false);
    assert.equal(text.includes("/home/ubuntu"), false);
    assert.equal(text.includes("kernel.sqlite"), false);
    assert.equal(text.includes("\\"), false);
  }
  assert.equal(count("SELECT COUNT(*) AS n FROM bridge_jobs"), 0);

  const queued = await fixture(app, { subjectRef: "ep_safe", charCount: 8 });
  const claimed = await (await app.request("/bridge/jobs/claim", authed())).json() as { job: { id: string; claimToken: string } };
  const smuggled = await app.request("/bridge/jobs/complete", authed(TOKEN, "POST", JSON.stringify({
    jobId: claimed.job.id,
    claimToken: claimed.job.claimToken,
    status: "succeeded",
    result: { artifactRefs: ["art_ok"], counts: { units: 1 }, profileDir: HIDDEN },
  })));
  assert.equal(smuggled.status, 400);
  assert.equal((await smuggled.text()).includes("Starforge"), false);
  const done = await app.request("/bridge/jobs/complete", authed(TOKEN, "POST", JSON.stringify({
    jobId: claimed.job.id,
    claimToken: claimed.job.claimToken,
    status: "succeeded",
    result: { artifactRefs: ["art_ok"], counts: { units: 1 } },
  })));
  assert.equal(done.status, 200);
  const text = JSON.stringify(await done.json());
  assert.equal(text.includes("\\"), false);
  assert.equal(text.includes(claimed.job.claimToken), false);
  const row = JSON.stringify(db.prepare("SELECT intent_json, result_json, claim_token_hash FROM bridge_jobs WHERE id=?").get(queued.id));
  assert.equal(row.includes(HIDDEN), false);
  assert.equal(row.includes(claimed.job.claimToken), false);
  assert.equal(row.includes("ep_safe"), true);
});

test("the open queue is capped and finished jobs do not hold a slot", async () => {
  resetQueue();
  const app = bridge();
  for (let index = 0; index < BRIDGE_JOB_QUEUE_LIMIT; index += 1) {
    await fixture(app, { subjectRef: `ep_${index}`, charCount: index });
  }
  const full = await app.request("/bridge/jobs/fixture", authed(TOKEN, "POST", JSON.stringify({
    kind: BRIDGE_JOB_KIND, intent: { subjectRef: "ep_overflow", charCount: 1 },
  })));
  assert.equal(full.status, 409);
  assert.deepEqual(await full.json(), { ok: false, error: { code: "QUEUE_FULL", message: "本机任务桥队列已满" } });
  const claimed = await (await app.request("/bridge/jobs/claim", authed())).json() as { job: { id: string; claimToken: string } };
  const done = await app.request("/bridge/jobs/complete", authed(TOKEN, "POST", JSON.stringify({
    jobId: claimed.job.id, claimToken: claimed.job.claimToken, status: "succeeded", result: { counts: { units: 1 } },
  })));
  assert.equal(done.status, 200);
  const next = await fixture(app, { subjectRef: "ep_overflow", charCount: 1 });
  assert.match(next.id, /^brj_/u);
});

test("mounted kernel route reuses the node token and does not touch production jobs", async () => {
  resetQueue();
  const root = new Hono();
  root.route("/api", api);
  const denied = await root.request("/api/bridge/jobs/claim", { method: "POST" });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get("www-authenticate"), "Bearer");
  assert.deepEqual(await denied.json(), { ok: false, error: { code: "UNAUTHORIZED", message: "未授权" } });

  const health = await root.request("/api/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
  const nodeDenied = await root.request("/api/node/status");
  assert.equal(nodeDenied.status, 401);

  const jobsBefore = count("SELECT COUNT(*) AS n FROM jobs");
  const interventions = count("SELECT COUNT(*) AS n FROM automation_manual_interventions");
  const queued = await root.request("/api/bridge/jobs/fixture", authed(
    process.env.KERNEL_NODE_TOKEN,
    "POST",
    JSON.stringify({ kind: BRIDGE_JOB_KIND, intent: { subjectRef: "ep_kernel", charCount: 3 } }),
  ));
  assert.equal(queued.status, 200);
  const claimed = await root.request("/api/bridge/jobs/claim", authed(process.env.KERNEL_NODE_TOKEN, "POST", "{}"));
  assert.equal(claimed.status, 200);
  const payload = await claimed.json() as { protocolVersion: number; job: { kind: string; intent: { subjectRef: string; charCount: number }; claimToken: string } };
  assert.equal(payload.protocolVersion, 1);
  assert.equal(payload.job.kind, BRIDGE_JOB_KIND);
  assert.deepEqual(payload.job.intent, { subjectRef: "ep_kernel", charCount: 3 });
  assert.equal(JSON.stringify(payload).includes("\\"), false);

  const status = await root.request("/api/node/status", authed(process.env.KERNEL_NODE_TOKEN));
  assert.equal(status.status, 200);
  assert.equal((await status.json()).protocolVersion, 1);
  assert.equal(count("SELECT COUNT(*) AS n FROM jobs"), jobsBefore);
  assert.equal(count("SELECT COUNT(*) AS n FROM automation_manual_interventions"), interventions);
  assert.equal(JSON.stringify(db.prepare("SELECT claim_token_hash FROM bridge_jobs").all()).includes(payload.job.claimToken), false);
});
