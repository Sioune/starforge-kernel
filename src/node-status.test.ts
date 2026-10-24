import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { Hono } from "hono";
import {
  NODE_STATUS_LEASE_TTL_MS,
  NODE_STATUS_PROTOCOL_VERSION,
  busyJimengSlotCount,
  buildNodeStatusSnapshot,
  configuredJimengSlotCount,
  heartbeatBodyAccepted,
  mountNodeStatus,
  readNodeId,
  type NodeStatusProbes,
  type NodeStatusSnapshot,
} from "./node-status.ts";
import type { RuntimeEnvironment } from "./runtime.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-node-status-"));
const previous = {
  KERNEL_DATA_DIR: process.env.KERNEL_DATA_DIR,
  KERNEL_NODE_TOKEN: process.env.KERNEL_NODE_TOKEN,
  KERNEL_NODE_ID: process.env.KERNEL_NODE_ID,
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED,
  KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: process.env.KERNEL_DISTRIBUTION_AUTOMATION_ENABLED,
  KERNEL_JIMENG_AUTO_TAKEOVER: process.env.KERNEL_JIMENG_AUTO_TAKEOVER,
  KERNEL_JIMENG_WORKER_COUNT: process.env.KERNEL_JIMENG_WORKER_COUNT,
  KERNEL_SPEECH_MODEL_PATH: process.env.KERNEL_SPEECH_MODEL_PATH,
};
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_NODE_TOKEN = "phase1-test-token";
process.env.KERNEL_NODE_ID = "phase1-node";
process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED = "0";
process.env.KERNEL_DISTRIBUTION_AUTOMATION_ENABLED = "0";
process.env.KERNEL_JIMENG_AUTO_TAKEOVER = "0";
process.env.KERNEL_JIMENG_WORKER_COUNT = "2";
delete process.env.KERNEL_SPEECH_MODEL_PATH;
const { api } = await import("./api.ts");
const { db } = await import("./db.ts");

const TOKEN = "phase1-test-token";
const LEAK = /[A-Za-z]:\\|\\\\|\/home\/|\/Users\/|chrome-profile|cookie|KERNEL_|Bearer |secret/iu;
type Env = RuntimeEnvironment;

function env(overrides: Env = {}): Env {
  return {
    KERNEL_NODE_TOKEN: TOKEN,
    KERNEL_NODE_ID: "phase1-node",
    KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0",
    KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0",
    KERNEL_JIMENG_AUTO_TAKEOVER: "0",
    KERNEL_JIMENG_WORKER_COUNT: "2",
    ...overrides,
  };
}

function observed(overrides: Partial<NodeStatusProbes> = {}): NodeStatusProbes {
  return {
    now: () => new Date("2026-10-24T00:00:00.000Z"),
    tools: () => ({ ffmpeg: true, ffprobe: true, python: false }),
    speechModel: () => "unconfigured",
    diskWritable: () => true,
    jimengBusySlots: () => 1,
    ...overrides,
  };
}

function bridge(options: { env?: Env; probes?: NodeStatusProbes; dataDir?: string } = {}) {
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true }));
  mountNodeStatus(app, { env: options.env ?? env(), probes: options.probes ?? observed(), dataDir: options.dataDir });
  return app;
}

function authed(token = TOKEN, method = "GET", body?: string): RequestInit {
  return {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body } : {}),
  };
}

async function read(response: Response): Promise<NodeStatusSnapshot> {
  assert.equal(response.status, 200);
  const snapshot = await response.json() as NodeStatusSnapshot;
  assert.equal(LEAK.test(JSON.stringify(snapshot)), false);
  return snapshot;
}

after(() => {
  db.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(directory, { recursive: true, force: true });
});

test("node id and jimeng slot counts stay opaque", () => {
  assert.equal(readNodeId({ KERNEL_NODE_ID: "node-a.1" }), "node-a.1");
  assert.equal(readNodeId({ KERNEL_NODE_ID: "C:\\Starforge\\shared\\data" }), null);
  assert.equal(readNodeId({ KERNEL_NODE_ID: "../profile" }), null);
  assert.equal(configuredJimengSlotCount({}), 2);
  assert.equal(configuredJimengSlotCount({ KERNEL_JIMENG_WORKER_COUNT: "9" }), 2);
  assert.equal(configuredJimengSlotCount({ KERNEL_JIMENG_WORKER_COUNT: "1" }), 1);
  assert.equal(busyJimengSlotCount(["A", "B", "A"], 2), 2);
  assert.equal(busyJimengSlotCount(["B"], 1), 0);
  assert.equal(heartbeatBodyAccepted(undefined), true);
  assert.equal(heartbeatBodyAccepted({ capabilities: { ffmpeg: false, speechModel: "present" } }), true);
  assert.equal(heartbeatBodyAccepted({ capabilities: { profileDir: "C:\\secret" } }), false);
});

test("missing and wrong node tokens are the same 401 and do not open other routes", async () => {
  const app = bridge();
  const missing = await app.request("/node/status");
  const wrong = await app.request("/node/status", authed("other-token"));
  const query = await app.request(`/node/status?access_token=${TOKEN}`);
  const unknown = await app.request("/node/private-profile");
  for (const response of [missing, wrong, query, unknown]) {
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { ok: false, error: { code: "UNAUTHORIZED", message: "未授权" } });
  }
  const health = await app.request("/health", authed("nope"));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  const closed = bridge({ env: env({ KERNEL_NODE_TOKEN: "  " }) });
  assert.equal((await closed.request("/node/status", authed())).status, 401);
});

test("valid token returns the versioned snapshot and POST only refreshes the lease", async () => {
  let now = Date.parse("2026-10-24T00:00:00.000Z");
  const app = bridge({
    env: env({
      KERNEL_BACKGROUND_AUTOMATION_ENABLED: "1",
      KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "1",
      KERNEL_JIMENG_AUTO_TAKEOVER: "1",
    }),
    probes: observed({ now: () => new Date(now), jimengBusySlots: () => 1 }),
  });
  const opened = await read(await app.request("/node/status", authed()));
  assert.equal(opened.protocolVersion, NODE_STATUS_PROTOCOL_VERSION);
  assert.equal(opened.nodeId, "phase1-node");
  assert.equal(opened.ok, true);
  assert.equal(opened.at, "2026-10-24T00:00:00.000Z");
  assert.deepEqual(opened.lease, { refreshedAt: null, expiresAt: null, ttlMs: NODE_STATUS_LEASE_TTL_MS, active: false });
  assert.deepEqual(opened.capabilities, {
    ffmpeg: true,
    ffprobe: true,
    python: false,
    speechModel: "unconfigured",
    diskWritable: true,
    backgroundAutomation: true,
    distributionAutomation: true,
    xiaohongshu: "assisted",
    jimeng: { autoTakeover: true, slots: { configured: 2, busy: 1, free: 1 } },
  });

  now += 1000;
  const hidden = "C:\\Starforge\\shared\\browser-profiles\\jimeng-a";
  const rejected = await app.request("/node/status", authed(TOKEN, "POST", JSON.stringify({ capabilities: { profileDir: hidden } })));
  assert.equal(rejected.status, 400);
  const rejectedBody = await rejected.text();
  assert.equal(rejectedBody.includes("Starforge"), false);
  assert.equal(rejectedBody.includes(hidden), false);
  assert.deepEqual(await (await app.request("/node/status", authed())).json(), { ...opened, at: "2026-10-24T00:00:01.000Z" });

  const posted = await read(await app.request("/node/status", authed(TOKEN, "POST", JSON.stringify({
    capabilities: { ffmpeg: false, speechModel: "present", jimeng: { autoTakeover: false, slots: { busy: 0 } } },
  }))));
  assert.deepEqual(posted.capabilities, opened.capabilities);
  assert.equal(posted.lease.refreshedAt, "2026-10-24T00:00:01.000Z");
  assert.equal(posted.lease.expiresAt, "2026-10-24T00:01:01.000Z");
  assert.equal(posted.lease.active, true);
  assert.equal(posted.lease.ttlMs, NODE_STATUS_LEASE_TTL_MS);

  now += NODE_STATUS_LEASE_TTL_MS;
  const expired = await read(await app.request("/node/status", authed()));
  assert.equal(expired.lease.refreshedAt, posted.lease.refreshedAt);
  assert.equal(expired.lease.active, false);
});

test("status derives local flags without emitting paths", () => {
  const model = join(directory, "speech-model");
  mkdirSync(model);
  const missing = buildNodeStatusSnapshot({
    env: env({ KERNEL_NODE_ID: "C:\\secret", KERNEL_SPEECH_MODEL_PATH: model, KERNEL_JIMENG_WORKER_COUNT: "1" }),
    now: new Date("2026-10-24T00:00:00.000Z"),
    lease: null,
    dataDir: join(directory, "missing-data"),
    probes: { jimengBusySlots: () => { throw new Error("C:\\private\\profile"); } },
  });
  assert.ok(missing);
  assert.equal(missing.nodeId, null);
  assert.equal(missing.capabilities.speechModel, "missing");
  assert.equal(missing.capabilities.diskWritable, false);
  assert.deepEqual(missing.capabilities.jimeng.slots, { configured: 1, busy: 1, free: 0 });
  assert.equal(JSON.stringify(missing).includes("secret"), false);
  assert.equal(JSON.stringify(missing).includes(model), false);

  writeFileSync(join(model, "model.bin"), "not-a-real-model");
  const present = buildNodeStatusSnapshot({
    env: env({ KERNEL_SPEECH_MODEL_PATH: model }),
    now: new Date("2026-10-24T00:00:00.000Z"),
    lease: null,
    dataDir: directory,
  });
  assert.equal(present?.capabilities.speechModel, "present");
  assert.equal(present?.capabilities.diskWritable, true);
  assert.equal(JSON.stringify(present).includes(model), false);
});

test("mounted kernel route accepts the node token and leaves health open", async () => {
  const root = new Hono();
  root.route("/api", api);
  const changes = () => Number((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
  const denied = await root.request("/api/node/status");
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), { ok: false, error: { code: "UNAUTHORIZED", message: "未授权" } });

  const health = await root.request("/api/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const before = changes();
  const snapshot = await read(await root.request("/api/node/status", authed(process.env.KERNEL_NODE_TOKEN)));
  assert.equal(snapshot.protocolVersion, 1);
  assert.equal(snapshot.nodeId, "phase1-node");
  assert.equal(snapshot.lease.active, false);
  assert.equal(snapshot.capabilities.speechModel, "unconfigured");
  assert.equal(snapshot.capabilities.backgroundAutomation, false);
  assert.equal(snapshot.capabilities.distributionAutomation, false);
  assert.equal(snapshot.capabilities.xiaohongshu, "assisted");
  assert.equal(snapshot.capabilities.jimeng.autoTakeover, false);
  assert.deepEqual(snapshot.capabilities.jimeng.slots, { configured: 2, busy: 0, free: 2 });
  assert.equal(typeof snapshot.capabilities.ffmpeg, "boolean");
  assert.equal(typeof snapshot.capabilities.ffprobe, "boolean");
  assert.equal(typeof snapshot.capabilities.python, "boolean");
  assert.equal(snapshot.capabilities.diskWritable, true);

  const posted = await read(await root.request("/api/node/status", authed(
    process.env.KERNEL_NODE_TOKEN,
    "POST",
    JSON.stringify({ capabilities: { ffmpeg: !snapshot.capabilities.ffmpeg } }),
  )));
  assert.equal(changes(), before);
  assert.deepEqual(posted.capabilities, snapshot.capabilities);
  assert.equal(typeof posted.lease.refreshedAt, "string");
  assert.equal(posted.lease.active, true);
  const again = await read(await root.request("/api/node/status", authed(process.env.KERNEL_NODE_TOKEN)));
  assert.equal(again.lease.refreshedAt, posted.lease.refreshedAt);
});
