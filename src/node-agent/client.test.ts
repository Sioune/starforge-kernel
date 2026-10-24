import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, describe } from "node:test";
import { Hono } from "hono";
import type { RuntimeEnvironment } from "../runtime.ts";
import type { ControlFetch, IntentOutcome, NodeAgentEvent, NodeAgentRunOptions } from "./client.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-node-agent-"));
const previous = {
  KERNEL_DATA_DIR: process.env.KERNEL_DATA_DIR,
  KERNEL_NODE_TOKEN: process.env.KERNEL_NODE_TOKEN,
  KERNEL_NODE_ID: process.env.KERNEL_NODE_ID,
  KERNEL_CONTROL_TOKEN: process.env.KERNEL_CONTROL_TOKEN,
  KERNEL_CONTROL_TENANT_ID: process.env.KERNEL_CONTROL_TENANT_ID,
  KERNEL_CONTROL_USER_ID: process.env.KERNEL_CONTROL_USER_ID,
};
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_NODE_TOKEN = "phase4-node-token";
process.env.KERNEL_NODE_ID = "phase4-node";
process.env.KERNEL_CONTROL_TOKEN = "phase4-control-token";
process.env.KERNEL_CONTROL_TENANT_ID = "tenant_pilot";
process.env.KERNEL_CONTROL_USER_ID = "user_pilot";

const { db } = await import("../db.ts");
const {
  CONTROL_CAPABILITY,
  CONTROL_INTENT_KIND,
  CONTROL_LEASE_TTL_MS,
  CONTROL_ORIGIN_HEADER,
  CONTROL_PROTOCOL_HEADER,
  CONTROL_PROTOCOL_VERSION,
  CONTROL_SESSION_HEADER,
  CONTROL_WORKSPACE_HEADER,
  mountControlPlane,
} = await import("../control-plane.ts");
const {
  NODE_AGENT_BACKOFF_MAX_MS,
  NODE_AGENT_CAPABILITY,
  NODE_AGENT_INTENT_KIND,
  NODE_AGENT_LEASE_TTL_MS,
  NODE_AGENT_POLL_MS,
  NODE_AGENT_PROTOCOL_HEADER,
  NODE_AGENT_PROTOCOL_VERSION,
  NODE_AGENT_RENEW_LEAD_MS,
  NodeAgentError,
  fixtureAnalysisOutcome,
  isIntentOutcome,
  logNodeAgentEvent,
  nodeAgentConfigFromEnv,
  readNodeCredential,
  runNodeAgent,
  startNodeAgentCli,
} = await import("./client.ts");

const TOKEN = "phase4-control-token";
const NODE_TOKEN = "phase4-node-token";
const ORIGIN = "http://127.0.0.1:8790";
const BASE = ORIGIN;
const CODE = `cpc_${"b".repeat(24)}`;
const credentialPath = join(directory, "node-agent", "credential.json");
const HIDDEN = "C:\\Starforge\\shared\\data\\master.mp4";

type Call = { url: string; headers: Record<string, string>; body: string };

function env(overrides: RuntimeEnvironment = {}): RuntimeEnvironment {
  return {
    KERNEL_CONTROL_TOKEN: TOKEN,
    KERNEL_CONTROL_TENANT_ID: "tenant_pilot",
    KERNEL_CONTROL_USER_ID: "user_pilot",
    ...overrides,
  };
}

function pilot(now: () => Date = () => new Date("2026-10-24T00:00:00.000Z")) {
  const api = new Hono();
  mountControlPlane(api, { env: env(), now });
  const root = new Hono();
  root.route("/api", api);
  return root;
}

function userCall(method: string, body?: string): RequestInit {
  return {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      [CONTROL_PROTOCOL_HEADER]: "1",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body } : {}),
  };
}

function reset(): void {
  db.exec("DELETE FROM control_intent_outcomes");
  db.exec("DELETE FROM control_intent_attempts");
  db.exec("DELETE FROM control_intents");
  db.exec("DELETE FROM control_pairings");
  db.exec("DELETE FROM bridge_jobs");
  rmSync(join(directory, "node-agent"), { recursive: true, force: true });
  rmSync(join(directory, "present"), { recursive: true, force: true });
  rmSync(join(directory, "loose"), { recursive: true, force: true });
}

function dumpControl(): string {
  const tables = ["control_pairings", "control_intents", "control_intent_attempts", "control_intent_outcomes"];
  return tables.map((table) => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())).join("\n");
}

function count(sql: string): number {
  return Number((db.prepare(sql).get() as { n: number }).n);
}

async function openPairing(app: Hono, origin = ORIGIN) {
  const response = await app.request("/api/v1/nodes/pairings", userCall("POST", JSON.stringify({
    origin,
    capabilities: [CONTROL_CAPABILITY],
  })));
  assert.equal(response.status, 200);
  const body = await response.json() as { pairing: { id: string; code: string; origin: string } };
  assert.equal(body.pairing.origin, origin);
  assert.match(body.pairing.code, /^cpc_[A-Za-z0-9_-]{24}$/u);
  return body.pairing;
}

async function enqueue(app: Hono, intent: { subjectRef?: string; charCount?: number } = { subjectRef: "ep_a", charCount: 4 }) {
  const response = await app.request("/api/v1/intents", userCall("POST", JSON.stringify({
    kind: CONTROL_INTENT_KIND,
    intent,
  })));
  assert.equal(response.status, 200);
  const body = await response.json() as { intent: { id: string } };
  return body.intent;
}

function watch(app: Hono, calls: Call[]): ControlFetch {
  return async (url, init) => {
    const headers = new Headers(init?.headers);
    const record: Record<string, string> = {};
    headers.forEach((value, key) => { record[key] = value; });
    calls.push({ url: String(url), headers: record, body: typeof init?.body === "string" ? init.body : "" });
    return app.request(url, init);
  };
}

function harness(app: Hono, overrides: Partial<NodeAgentRunOptions> = {}) {
  const calls: Call[] = [];
  const logs: NodeAgentEvent[] = [];
  const sleeps: number[] = [];
  const run = (extra: Partial<NodeAgentRunOptions> = {}) => runNodeAgent({
    baseUrl: BASE,
    origin: ORIGIN,
    credentialPath,
    pollMs: 1_000,
    backoffMaxMs: 8_000,
    renewLeadMs: 30_000,
    timeoutMs: 1_000,
    fetch: watch(app, calls),
    log: (event) => logs.push(event),
    sleep: async (ms) => { sleeps.push(ms); },
    ...overrides,
    ...extra,
  });
  return { calls, logs, sleeps, run };
}

function protocolHeaders(status = 200, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      [NODE_AGENT_PROTOCOL_HEADER]: "1",
      "cache-control": "no-store",
      "content-type": "application/json",
    },
  });
}

function claimedBody(epoch = 0, kind: string = NODE_AGENT_INTENT_KIND) {
  return {
    protocolVersion: 1,
    ok: true,
    intent: {
      id: "cin_example1",
      attemptId: "cat_example1",
      kind,
      status: "claimed",
      claimToken: "c".repeat(43),
      lease: {
        claimedAt: "2026-10-24T00:00:00.000Z",
        expiresAt: "2026-10-24T00:02:00.000Z",
        ttlMs: 120_000,
        renewEpoch: epoch,
      },
      intent: { subjectRef: "ep_a", charCount: 4 },
    },
  };
}

after(() => {
  db.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(directory, { recursive: true, force: true });
});

describe("phase 4 node poller", { concurrency: 1 }, () => {
  test("protocol constants match the control-plane BFF and the client does not own a second queue", () => {
    assert.equal(NODE_AGENT_PROTOCOL_VERSION, CONTROL_PROTOCOL_VERSION);
    assert.equal(NODE_AGENT_PROTOCOL_HEADER, CONTROL_PROTOCOL_HEADER);
    assert.equal(NODE_AGENT_INTENT_KIND, CONTROL_INTENT_KIND);
    assert.equal(NODE_AGENT_CAPABILITY, CONTROL_CAPABILITY);
    assert.equal(NODE_AGENT_LEASE_TTL_MS, CONTROL_LEASE_TTL_MS);
    assert.equal(NODE_AGENT_POLL_MS, 2_000);
    assert.equal(NODE_AGENT_BACKOFF_MAX_MS, 30_000);
    assert.equal(NODE_AGENT_RENEW_LEAD_MS, 30_000);
    const source = readFileSync(new URL("./client.ts", import.meta.url), "utf8");
    assert.equal(source.includes("/api/bridge"), false);
    assert.equal(source.includes("KERNEL_CONTROL_TOKEN"), false);
    assert.equal(source.includes("KERNEL_NODE_TOKEN"), false);
    assert.equal(/from "\.\.\/(db|bridge-jobs|control-plane|domain|providers)\.ts"/.test(source), false);
    const cli = readFileSync(new URL("./cli.ts", import.meta.url), "utf8");
    assert.equal(cli.includes("KERNEL_CONTROL_TOKEN"), false);
    assert.equal(cli.includes("/api/bridge"), false);
  });

  test("claim and complete send the paired credential and the three binding headers", async () => {
    reset();
    const app = pilot();
    const pairing = await openPairing(app);
    const queued = await enqueue(app, { subjectRef: "ep_done", charCount: 4 });
    const { calls, logs, run } = harness(app);
    const stop = await run({ pairingCode: pairing.code, once: true });
    assert.equal(stop.reason, "once");
    assert.equal(stop.completed, 1);
    assert.equal(existsSync(credentialPath), true);
    assert.equal(statSync(credentialPath).mode & 0o777, 0o600);
    assert.equal(statSync(join(directory, "node-agent")).mode & 0o777, 0o700);

    const stored = readNodeCredential(credentialPath, ORIGIN);
    assert.equal(stored.tenantId, "tenant_pilot");
    assert.equal(stored.origin, ORIGIN);
    assert.deepEqual(stored.capabilities, [NODE_AGENT_CAPABILITY]);
    assert.equal(calls.length, 3);
    const [paired, claimed, finished] = calls;
    assert.equal(paired?.url, `${BASE}/api/v1/nodes/pairing-completions`);
    assert.equal(paired?.headers.authorization, undefined);
    assert.equal(paired?.headers[CONTROL_WORKSPACE_HEADER], undefined);
    assert.equal(paired?.headers[CONTROL_SESSION_HEADER], undefined);
    assert.equal(paired?.headers[CONTROL_PROTOCOL_HEADER], "1");
    assert.equal(paired?.headers[CONTROL_ORIGIN_HEADER], ORIGIN);
    assert.deepEqual(JSON.parse(paired?.body ?? "{}"), { code: pairing.code });

    assert.equal(claimed?.url, `${BASE}/api/v1/bridge/intents/claim`);
    assert.equal(claimed?.headers.authorization, `Bearer ${stored.credential}`);
    assert.equal(claimed?.headers[CONTROL_PROTOCOL_HEADER], "1");
    assert.equal(claimed?.headers[CONTROL_ORIGIN_HEADER], ORIGIN);
    assert.equal(claimed?.headers[CONTROL_WORKSPACE_HEADER], stored.tenantId);
    assert.equal(claimed?.headers[CONTROL_SESSION_HEADER], stored.nodeId);
    assert.equal(claimed?.body, "{}");
    assert.equal(claimed?.headers.authorization?.includes(TOKEN), false);
    assert.equal(claimed?.headers.authorization?.includes(NODE_TOKEN), false);

    assert.equal(finished?.url, `${BASE}/api/v1/bridge/intents/complete`);
    assert.equal(finished?.headers.authorization, `Bearer ${stored.credential}`);
    assert.equal(finished?.headers[CONTROL_ORIGIN_HEADER], ORIGIN);
    assert.equal(finished?.headers[CONTROL_WORKSPACE_HEADER], stored.tenantId);
    assert.equal(finished?.headers[CONTROL_SESSION_HEADER], stored.nodeId);
    const completion = JSON.parse(finished?.body ?? "{}") as {
      intentId: string; attemptId: string; claimToken: string; status: string; result: IntentOutcome["result"];
    };
    assert.equal(completion.intentId, queued.id);
    assert.equal(completion.status, "succeeded");
    assert.deepEqual(completion.result, { artifactRefs: ["art_fixture"], counts: { units: 1, chars: 4 } });
    assert.equal(calls.some((call) => call.url.includes("/api/bridge")), false);

    const text = JSON.stringify(logs);
    assert.equal(text.includes(stored.credential), false);
    assert.equal(text.includes(pairing.code), false);
    assert.equal(text.includes(completion.claimToken), false);
    assert.equal(text.includes(TOKEN), false);
    assert.equal(dumpControl().includes(stored.credential), false);
    assert.equal(dumpControl().includes(pairing.code), false);
    assert.equal(dumpControl().includes(completion.claimToken), false);
    assert.equal(count("SELECT COUNT(*) AS n FROM bridge_jobs"), 0);

    const viewed = await app.request(`/api/v1/intents/${queued.id}`, userCall("GET"));
    assert.equal(viewed.status, 200);
    const body = await viewed.json() as {
      intent: { status: string; outcome: { status: string; result: unknown } | null };
    };
    assert.equal(body.intent.status, "succeeded");
    assert.deepEqual(body.intent.outcome?.result, { artifactRefs: ["art_fixture"], counts: { chars: 4, units: 1 } });
    assert.equal(JSON.stringify(body).includes(completion.claimToken), false);
    assert.equal(JSON.stringify(body).includes(stored.credential), false);
  });

  test("a stored credential is reused and an empty claim backs off without calling the handler", async () => {
    reset();
    const app = pilot();
    const pairing = await openPairing(app);
    const first = harness(app);
    assert.equal((await first.run({ pairingCode: pairing.code, once: true })).completed, 0);
    assert.equal(first.logs.some((event) => event.event === "paired"), true);
    assert.equal(first.logs.some((event) => event.event === "claim.empty"), true);
    let handled = 0;
    const second = harness(app);
    const sleeps: number[] = [];
    const stop = await second.run({
      pairingCode: `cpc_${"z".repeat(24)}`,
      maxTicks: 4,
      pollMs: 1_000,
      backoffMaxMs: 1_500,
      sleep: async (ms) => { sleeps.push(ms); },
      handler: () => { handled += 1; return fixtureAnalysisOutcome({
        id: "cin_example1",
        attemptId: "cat_example1",
        kind: NODE_AGENT_INTENT_KIND,
        claimToken: "c".repeat(43),
        lease: { claimedAt: "2026-10-24T00:00:00.000Z", expiresAt: "2026-10-24T00:02:00.000Z", ttlMs: 120_000, renewEpoch: 0 },
        intent: {},
      }); },
    });
    assert.equal(stop.reason, "maxTicks");
    assert.equal(stop.completed, 0);
    assert.equal(handled, 0);
    assert.deepEqual(sleeps, [1_000, 1_500, 1_500]);
    assert.equal(second.calls.some((call) => call.url.includes("pairing-completions")), false);
    assert.equal(second.calls.every((call) => call.url.endsWith("/api/v1/bridge/intents/claim")), true);
    assert.equal(JSON.stringify(second.logs).includes(`cpc_${"z".repeat(24)}`), false);
    assert.equal(second.logs.some((event) => event.event === "credential.loaded"), true);
    assert.equal(second.logs.some((event) => event.event === "backoff"), true);
  });

  test("a fresh lease inside the renew lead is extended once, then completed with the same token", async () => {
    reset();
    let nowMs = Date.parse("2026-10-24T00:00:00.000Z");
    const app = pilot(() => new Date(nowMs));
    const pairing = await openPairing(app);
    const queued = await enqueue(app, { subjectRef: "ep_renew", charCount: 3 });
    const { calls, run } = harness(app, { now: () => new Date(nowMs) });
    const stop = await run({ pairingCode: pairing.code, once: true, renewLeadMs: NODE_AGENT_LEASE_TTL_MS });
    assert.equal(stop.completed, 1);
    const claims = calls.filter((call) => call.url.endsWith("/api/v1/bridge/intents/claim"));
    const finished = calls.find((call) => call.url.endsWith("/api/v1/bridge/intents/complete"));
    assert.equal(claims.length, 2);
    assert.equal(claims[0]?.body, "{}");
    const renew = JSON.parse(claims[1]?.body ?? "{}") as { claimToken: string; renewEpoch: number };
    const completion = JSON.parse(finished?.body ?? "{}") as { claimToken: string; intentId: string };
    assert.equal(renew.renewEpoch, 0);
    assert.equal(completion.claimToken, renew.claimToken);
    assert.equal(completion.intentId, queued.id);
    const epoch = db.prepare("SELECT renew_epoch, status FROM control_intent_attempts").get() as { renew_epoch: number; status: string };
    assert.equal(epoch.renew_epoch, 1);
    assert.equal(epoch.status, "completed");
    const viewed = await (await app.request(`/api/v1/intents/${queued.id}`, userCall("GET"))).json() as {
      intent: { status: string; attempt: { lease: { renewEpoch: number } } };
    };
    assert.equal(viewed.intent.status, "succeeded");
    assert.equal(viewed.intent.attempt.lease.renewEpoch, 1);
  });

  test("the handler can renew, and a rejected renew replay still completes on the open lease", async () => {
    reset();
    const app = pilot();
    const pairing = await openPairing(app);
    await enqueue(app);
    const { calls, run } = harness(app);
    let seenEpoch = -1;
    const stop = await run({
      pairingCode: pairing.code,
      once: true,
      renewLeadMs: 0,
      handler: async (claimed, context) => {
        const renewed = await context.renew();
        seenEpoch = renewed.lease.renewEpoch;
        return { status: "succeeded", result: { artifactRefs: ["art_custom"], counts: { units: 2 } } };
      },
    });
    assert.equal(stop.completed, 1);
    assert.equal(seenEpoch, 1);
    const claims = calls.filter((call) => call.url.endsWith("/api/v1/bridge/intents/claim"));
    assert.equal(claims.length, 2);
    assert.equal(JSON.parse(claims[1]?.body ?? "{}").renewEpoch, 0);
    const rows = db.prepare("SELECT status, result_json FROM control_intent_outcomes").all() as { status: string; result_json: string }[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, "succeeded");
    assert.deepEqual(JSON.parse(rows[0]?.result_json ?? "{}"), { artifactRefs: ["art_custom"], counts: { units: 2 } });

    reset();
    const stored = harness(pilot());
    const opened = await openPairing(pilot());
    await stored.run({ pairingCode: opened.code, once: true });
    const record = readNodeCredential(credentialPath, ORIGIN);
    const secret = "c".repeat(43);
    const replayUrls: string[] = [];
    const logs: NodeAgentEvent[] = [];
    let claimPosts = 0;
    const fetchImpl: ControlFetch = async (url, init) => {
      replayUrls.push(String(url));
      const body = JSON.parse(String(init?.body ?? "{}")) as { claimToken?: string };
      if (String(url).endsWith("/claim")) {
        claimPosts += 1;
        if (!body.claimToken) return protocolHeaders(200, claimedBody(0));
        return protocolHeaders(409, { ok: false, error: { code: "RENEW_REPLAY", message: secret } });
      }
      if (String(url).endsWith("/complete")) {
        return protocolHeaders(200, {
          protocolVersion: 1,
          ok: true,
          intent: {
            id: "cin_example1",
            attemptId: "cat_example1",
            kind: NODE_AGENT_INTENT_KIND,
            status: "succeeded",
            outcome: {
              id: "cot_example1",
              attemptId: "cat_example1",
              status: "succeeded",
              result: { artifactRefs: ["art_fixture"], counts: { chars: 4, units: 1 } },
            },
          },
        });
      }
      throw new Error("unexpected request");
    };
    const replay = await runNodeAgent({
      baseUrl: BASE,
      origin: ORIGIN,
      credentialPath,
      pairingCode: `cpc_${"q".repeat(24)}`,
      once: true,
      renewLeadMs: NODE_AGENT_LEASE_TTL_MS,
      now: () => new Date("2026-10-24T00:00:00.000Z"),
      fetch: fetchImpl,
      log: (event) => logs.push(event),
      sleep: async () => {},
    });
    assert.equal(replay.completed, 1);
    assert.equal(claimPosts, 2);
    assert.equal(replayUrls.some((url) => url.endsWith("/complete")), true);
    assert.equal(replayUrls.some((url) => url.includes("pairing")), false);
    assert.equal(JSON.stringify(logs).includes(secret), false);
    assert.equal(JSON.stringify(logs).includes(record.credential), false);
    assert.equal(record.nodeId.length > 0, true);
  });

  test("an invalid lease renew does not complete, and protocol or origin mismatch stops before a receipt", async () => {
    reset();
    mkdirSync(join(directory, "node-agent"), { recursive: true, mode: 0o700 });
    chmodSync(join(directory, "node-agent"), 0o700);
    writeFileSync(credentialPath, JSON.stringify({
      protocolVersion: 1,
      nodeId: "cnd_example1",
      pairingId: "cnp_example1",
      tenantId: "tenant_pilot",
      origin: ORIGIN,
      credential: `cnk_${"a".repeat(43)}`,
      capabilities: [NODE_AGENT_CAPABILITY],
    }), { mode: 0o600 });
    chmodSync(credentialPath, 0o600);

    const urls: string[] = [];
    const mismatched = await runNodeAgent({
      baseUrl: BASE,
      origin: ORIGIN,
      credentialPath,
      once: true,
      fetch: async (url) => {
        urls.push(String(url));
        return protocolHeaders(200, { protocolVersion: 0, ok: true, intent: null });
      },
      log: () => {},
      sleep: async () => {},
    });
    assert.equal(mismatched.reason, "fatal");
    assert.equal(mismatched.code, "PROTOCOL_MISMATCH");
    assert.deepEqual(urls, [`${BASE}/api/v1/bridge/intents/claim`]);

    const upgraded: string[] = [];
    const upgrade = await runNodeAgent({
      baseUrl: BASE,
      origin: ORIGIN,
      credentialPath,
      once: true,
      fetch: async (url) => {
        upgraded.push(String(url));
        return new Response(JSON.stringify({ protocolVersion: 1, ok: true, intent: claimedBody().intent }), {
          status: 200,
          headers: { [NODE_AGENT_PROTOCOL_HEADER]: "2", "cache-control": "no-store" },
        });
      },
      log: () => {},
      sleep: async () => {},
    });
    assert.equal(upgrade.reason, "fatal");
    assert.equal(upgrade.code, "PROTOCOL_UPGRADE");
    assert.equal(upgraded.some((url) => url.endsWith("/complete")), false);

    const unknown = await runNodeAgent({
      baseUrl: BASE,
      origin: ORIGIN,
      credentialPath,
      once: true,
      fetch: async () => protocolHeaders(200, claimedBody(0, "video.generate")),
      log: () => {},
      sleep: async () => {},
    });
    assert.equal(unknown.reason, "fatal");
    assert.equal(unknown.code, "UNEXPECTED_KIND");

    const dropped: string[] = [];
    const invalid = await runNodeAgent({
      baseUrl: BASE,
      origin: ORIGIN,
      credentialPath,
      once: true,
      renewLeadMs: NODE_AGENT_LEASE_TTL_MS,
      now: () => new Date("2026-10-24T00:00:00.000Z"),
      fetch: async (url, init) => {
        dropped.push(String(url));
        const body = JSON.parse(String(init?.body ?? "{}")) as { claimToken?: string };
        if (!body.claimToken) return protocolHeaders(200, claimedBody(0));
        return protocolHeaders(409, { ok: false, error: { code: "CLAIM_INVALID", message: HIDDEN } });
      },
      log: (event) => { assert.equal(JSON.stringify(event).includes("master.mp4"), false); },
      sleep: async () => {},
    });
    assert.equal(invalid.reason, "once");
    assert.equal(invalid.code, "CLAIM_INVALID");
    assert.equal(invalid.completed, 0);
    assert.equal(dropped.some((url) => url.endsWith("/complete")), false);
  });

  test("origin mismatch does not store a credential or consume the pairing code", async () => {
    reset();
    const app = pilot();
    const pairing = await openPairing(app);
    const logs: NodeAgentEvent[] = [];
    const stop = await runNodeAgent({
      baseUrl: BASE,
      origin: "http://127.0.0.1:8791",
      credentialPath,
      pairingCode: pairing.code,
      once: true,
      fetch: watch(app, []),
      log: (event) => logs.push(event),
      sleep: async () => {},
    });
    assert.equal(stop.reason, "fatal");
    assert.equal(stop.code, "ORIGIN_MISMATCH");
    assert.equal(existsSync(credentialPath), false);
    assert.equal(JSON.stringify(logs).includes(pairing.code), false);
    const completed = await app.request("/api/v1/nodes/pairing-completions", {
      method: "POST",
      headers: { [CONTROL_PROTOCOL_HEADER]: "1", [CONTROL_ORIGIN_HEADER]: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ code: pairing.code }),
    });
    assert.equal(completed.status, 200);

    const foreign = `cnk_${"d".repeat(43)}`;
    const refused = await runNodeAgent({
      baseUrl: BASE,
      origin: ORIGIN,
      credentialPath,
      pairingCode: pairing.code,
      once: true,
      fetch: async () => protocolHeaders(200, {
        protocolVersion: 1,
        ok: true,
        node: {
          id: "cnd_example1",
          pairingId: "cnp_example1",
          tenantId: "tenant_pilot",
          origin: "http://127.0.0.1:8791",
          credential: foreign,
          capabilities: [NODE_AGENT_CAPABILITY],
        },
      }),
      log: (event) => logs.push(event),
      sleep: async () => {},
    });
    assert.equal(refused.code, "ORIGIN_MISMATCH");
    assert.equal(existsSync(credentialPath), false);
    assert.equal(JSON.stringify(logs).includes(foreign), false);
  });

  test("a revoked credential stops the poller, and handler failures stay opaque", async () => {
    reset();
    const app = pilot();
    const pairing = await openPairing(app);
    const { run } = harness(app);
    assert.equal((await run({ pairingCode: pairing.code, once: true })).completed, 0);
    const stored = readNodeCredential(credentialPath, ORIGIN);
    const revoked = await app.request(`/api/v1/nodes/pairings/${stored.pairingId}/revoke`, userCall("POST", "{}"));
    assert.equal(revoked.status, 200);
    await enqueue(app);
    const logs: NodeAgentEvent[] = [];
    const stop = await run({ log: (event) => logs.push(event), once: true });
    assert.equal(stop.reason, "fatal");
    assert.equal(stop.code, "UNAUTHORIZED");
    assert.equal(JSON.stringify(logs).includes(stored.credential), false);
    assert.equal(count("SELECT COUNT(*) AS n FROM control_intent_outcomes"), 0);

    reset();
    const again = await openPairing(pilot());
    const app2 = pilot();
    await enqueue(app2, { subjectRef: "ep_fail", charCount: 1 });
    const failed = harness(app2);
    const done = await failed.run({
      pairingCode: again.code,
      once: true,
      handler: () => { throw new Error(HIDDEN); },
    });
    assert.equal(done.completed, 1);
    assert.equal(failed.logs.some((event) => event.event === "handler.rejected" && event.code === "HANDLER_FAILED"), true);
    assert.equal(JSON.stringify(failed.logs).includes("master.mp4"), false);
    assert.equal(JSON.stringify(failed.logs).includes("Starforge"), false);
    const outcome = db.prepare("SELECT status, result_json FROM control_intent_outcomes").get() as { status: string; result_json: string };
    assert.equal(outcome.status, "failed");
    assert.deepEqual(JSON.parse(outcome.result_json), { errorCode: "HANDLER_FAILED", counts: { units: 0 } });

    reset();
    const third = await openPairing(pilot());
    const app3 = pilot();
    await enqueue(app3);
    const coerced = harness(app3);
    await coerced.run({
      pairingCode: third.code,
      once: true,
      handler: () => ({ status: "succeeded", result: { errorCode: "ANALYSIS_UNAVAILABLE", path: HIDDEN } } as IntentOutcome),
    });
    const replaced = db.prepare("SELECT status, result_json FROM control_intent_outcomes").get() as { status: string; result_json: string };
    assert.equal(replaced.status, "failed");
    assert.equal(replaced.result_json.includes("master.mp4"), false);
    assert.equal(isIntentOutcome({ status: "succeeded", result: { artifactRefs: ["art_fixture"], counts: { units: 1 } } }), true);
    assert.equal(isIntentOutcome({ status: "succeeded", result: { errorCode: "ANALYSIS_UNAVAILABLE" } }), false);
  });

  test("a group-readable credential is refused before any request", async () => {
    reset();
    const looseDir = join(directory, "loose");
    mkdirSync(looseDir, { recursive: true });
    chmodSync(looseDir, 0o755);
    const looseFile = join(looseDir, "credential.json");
    writeFileSync(looseFile, "{}", { mode: 0o644 });
    chmodSync(looseFile, 0o644);
    const calls: string[] = [];
    const stop = await runNodeAgent({
      baseUrl: BASE,
      origin: ORIGIN,
      credentialPath: looseFile,
      pairingCode: CODE,
      once: true,
      fetch: async (url) => { calls.push(String(url)); return protocolHeaders(200, { protocolVersion: 1, ok: true, intent: null }); },
      log: () => {},
      sleep: async () => {},
    });
    assert.equal(stop.reason, "fatal");
    assert.equal(stop.code, "CREDENTIAL_EXPOSED");
    assert.deepEqual(calls, []);
    assert.throws(() => readNodeCredential(looseFile, ORIGIN), (error: unknown) => error instanceof NodeAgentError && error.code === "CREDENTIAL_EXPOSED");
  });

  test("env config points at the BFF, ignores the other two tokens, and refuses a bad path", () => {
    const missing = join(directory, "missing", "credential.json");
    const config = nodeAgentConfigFromEnv({
      KERNEL_CONTROL_BASE_URL: `${BASE}/`,
      KERNEL_CONTROL_ORIGIN: `${ORIGIN}/`,
      KERNEL_NODE_CREDENTIAL_PATH: missing,
      KERNEL_CONTROL_PAIRING_CODE: CODE,
      KERNEL_CONTROL_TOKEN: TOKEN,
      KERNEL_NODE_TOKEN: NODE_TOKEN,
      KERNEL_CONTROL_ONCE: "1",
    });
    assert.equal(config.baseUrl, BASE);
    assert.equal(config.origin, ORIGIN);
    assert.equal(config.credentialPath, missing);
    assert.equal(config.pairingCode, CODE);
    assert.equal(config.once, true);
    assert.equal(config.pollMs, NODE_AGENT_POLL_MS);
    const printed = JSON.stringify(config);
    assert.equal(printed.includes(TOKEN), false);
    assert.equal(printed.includes(NODE_TOKEN), false);

    const present = join(directory, "present", "credential.json");
    mkdirSync(join(directory, "present"), { recursive: true, mode: 0o700 });
    writeFileSync(present, "{}", { mode: 0o600 });
    const reused = nodeAgentConfigFromEnv({
      KERNEL_CONTROL_BASE_URL: BASE,
      KERNEL_CONTROL_ORIGIN: ORIGIN,
      KERNEL_NODE_CREDENTIAL_PATH: present,
      KERNEL_CONTROL_PAIRING_CODE: CODE,
    });
    assert.equal(reused.pairingCode, undefined);
    assert.equal(JSON.stringify(reused).includes(CODE), false);

    const rejects = (overrides: RuntimeEnvironment, code: string) => {
      assert.throws(() => nodeAgentConfigFromEnv({
        KERNEL_CONTROL_BASE_URL: BASE,
        KERNEL_CONTROL_ORIGIN: ORIGIN,
        KERNEL_NODE_CREDENTIAL_PATH: missing,
        KERNEL_CONTROL_PAIRING_CODE: CODE,
        ...overrides,
      }), (error: unknown) => error instanceof NodeAgentError && error.code === code);
    };
    rejects({ KERNEL_CONTROL_BASE_URL: "http://127.0.0.1:8790/api" }, "INVALID_CONFIG");
    rejects({ KERNEL_CONTROL_ORIGIN: "http://127.0.0.1:8790/node" }, "INVALID_CONFIG");
    rejects({ KERNEL_NODE_CREDENTIAL_PATH: join(directory, "kernel.sqlite") }, "CREDENTIAL_PATH");
    rejects({ KERNEL_CONTROL_PAIRING_CODE: "" }, "PAIRING_REQUIRED");
    rejects({ KERNEL_CONTROL_POLL_MS: "10" }, "INVALID_CONFIG");
    rejects({ KERNEL_DATA_DIR: "", KERNEL_NODE_CREDENTIAL_PATH: "" }, "CREDENTIAL_PATH");
  });

  test("the cli module does not start a poller when imported, and a bad env exits without echoing it", async () => {
    await import("./cli.ts");
    const lines: string[] = [];
    const original = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      const code = await startNodeAgentCli({ KERNEL_CONTROL_BASE_URL: "http://127.0.0.1:8790/secret-path" });
      assert.equal(code, 1);
      logNodeAgentEvent({ event: "claim.empty", nodeId: "cnd_example1" });
    } finally {
      console.log = original;
    }
    assert.equal(lines.some((line) => line.includes("INVALID_CONFIG")), true);
    assert.equal(lines.some((line) => line.includes("secret-path")), false);
    assert.equal(lines.some((line) => line.includes("\"event\":\"claim.empty\"")), true);
    assert.equal(lines.some((line) => line.includes("credential")), false);
  });
});
