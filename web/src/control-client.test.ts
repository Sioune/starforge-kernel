import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Hono } from "hono";
import {
  CONTROL_SESSION_STORAGE_KEY,
  ControlRequestError,
  acceptableControlPassword,
  controlOrigin,
  createControlClient,
  initialControlOrigin,
  memoryTokenStore,
  nodeAgentEnvHint,
  type ControlFetch,
} from "./control-client.ts";

const TOKEN = `cst_${"a".repeat(43)}`;
const CODE = `cpc_${"b".repeat(24)}`;
const EXPIRES = "2026-10-25T12:00:00.000Z";

function jsonResponse(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "x-starforge-protocol": "1",
      "cache-control": "no-store",
      ...extra,
    },
  });
}

function headerMap(init: RequestInit | undefined): Headers {
  return new Headers(init?.headers);
}

test("origin helpers accept a bare http(s) origin and keep the page origin otherwise", () => {
  assert.equal(controlOrigin("http://127.0.0.1:8790/"), "http://127.0.0.1:8790");
  assert.equal(controlOrigin("https://pilot.example"), "https://pilot.example");
  assert.equal(controlOrigin("http://127.0.0.1:8790/api"), undefined);
  assert.equal(controlOrigin("http://user:pass@127.0.0.1:8790"), undefined);
  assert.equal(controlOrigin("file:///tmp/kernel"), undefined);
  assert.equal(
    initialControlOrigin("http://127.0.0.1:4173", "?origin=http://127.0.0.1:8790/"),
    "http://127.0.0.1:8790",
  );
  assert.equal(
    initialControlOrigin("http://127.0.0.1:8790", "?origin=http://127.0.0.1:8790/api"),
    "http://127.0.0.1:8790",
  );
  assert.equal(acceptableControlPassword("correct-horse-1"), true);
  assert.equal(acceptableControlPassword("short"), false);
  assert.equal(acceptableControlPassword(`bad\0horse-1`), false);
});

test("node agent hint quotes the pilot origin, data dir, and one-time code", () => {
  const hint = nodeAgentEnvHint("http://127.0.0.1:8790", CODE);
  assert.equal(hint, [
    "$env:KERNEL_CONTROL_BASE_URL = 'http://127.0.0.1:8790'",
    "$env:KERNEL_CONTROL_ORIGIN = 'http://127.0.0.1:8790'",
    "$env:KERNEL_DATA_DIR = 'C:\\Starforge\\pilot\\shared\\data'",
    `$env:KERNEL_CONTROL_PAIRING_CODE = '${CODE}'`,
    "npm.cmd run node:agent",
  ].join("\n"));
  assert.doesNotMatch(hint, /<[^>\n]+>/u);
  assert.doesNotMatch(hint, /^npm run node:agent$/mu);
  assert.match(nodeAgentEnvHint("http://127.0.0.1:8790", "cpc_it's"), /KERNEL_CONTROL_PAIRING_CODE = 'cpc_it''s'/);
});

test("register sends only email and password, then stores the bearer", async () => {
  const storage = memoryTokenStore();
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: ControlFetch = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(jsonResponse(200, {
      protocolVersion: 1,
      ok: true,
      account: { userId: "cus_example1", tenantId: "ctn_example1", email: "ada@example.com" },
      session: { token: TOKEN, expiresAt: EXPIRES, ttlMs: 43_200_000 },
    }));
  };
  const client = createControlClient({ fetch: fetchImpl, storage });
  const receipt = await client.register("  Ada@Example.com  ", "correct-horse-1");
  assert.equal(receipt.account.email, "ada@example.com");
  assert.equal(receipt.session.token, TOKEN);
  assert.equal(client.token(), TOKEN);
  assert.equal(storage.getItem(CONTROL_SESSION_STORAGE_KEY), TOKEN);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "/api/v1/auth/register");
  assert.equal(calls[0]?.init.method, "POST");
  assert.equal(calls[0]?.init.credentials, "same-origin");
  const headers = headerMap(calls[0]?.init);
  assert.equal(headers.get("x-starforge-protocol"), "1");
  assert.equal(headers.get("authorization"), null);
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    email: "Ada@Example.com",
    password: "correct-horse-1",
  });
});

test("a stale bearer is dropped once so the session cookie can answer /me", async () => {
  const storage = memoryTokenStore();
  storage.setItem(CONTROL_SESSION_STORAGE_KEY, `cst_${"c".repeat(43)}`);
  const calls: RequestInit[] = [];
  const fetchImpl: ControlFetch = (_url, init) => {
    calls.push(init);
    const headers = headerMap(init);
    if (headers.get("authorization")) {
      return Promise.resolve(jsonResponse(401, { ok: false, error: { code: "UNAUTHORIZED", message: "未授权" } }));
    }
    return Promise.resolve(jsonResponse(200, {
      protocolVersion: 1,
      ok: true,
      account: { userId: "cus_example1", tenantId: "ctn_example1", email: "ada@example.com", auth: "session" },
    }));
  };
  const client = createControlClient({ fetch: fetchImpl, storage });
  const account = await client.current();
  assert.equal(account.email, "ada@example.com");
  assert.equal(account.auth, "session");
  assert.equal(client.token(), null);
  assert.equal(storage.getItem(CONTROL_SESSION_STORAGE_KEY), null);
  assert.equal(calls.length, 2);
  assert.equal(headerMap(calls[0]).get("authorization"), `Bearer cst_${"c".repeat(43)}`);
  assert.equal(headerMap(calls[1]).get("authorization"), null);
  assert.equal(headerMap(calls[1]).get("content-type"), null);
  assert.equal(calls[1]?.method, "GET");
});

test("pairing posts the canonical origin and not a tenant or capability list", async () => {
  const storage = memoryTokenStore();
  storage.setItem(CONTROL_SESSION_STORAGE_KEY, TOKEN);
  let body = "";
  const fetchImpl: ControlFetch = (_url, init) => {
    body = String(init.body);
    return Promise.resolve(jsonResponse(200, {
      protocolVersion: 1,
      ok: true,
      pairing: {
        id: "cnp_example1",
        code: CODE,
        origin: "http://127.0.0.1:8790",
        expiresAt: EXPIRES,
        ttlMs: 300_000,
        capabilities: ["intent:claim"],
      },
    }));
  };
  const client = createControlClient({ fetch: fetchImpl, storage });
  const pairing = await client.createPairing("http://127.0.0.1:8790/");
  assert.equal(pairing.code, CODE);
  assert.deepEqual(JSON.parse(body), { origin: "http://127.0.0.1:8790" });
  await assert.rejects(
    () => client.createPairing("http://127.0.0.1:8790/api"),
    (error: unknown) => error instanceof ControlRequestError && error.status === 400 && !String(error.message).includes("/api"),
  );
});

test("a protocol mismatch does not store a session", async () => {
  const storage = memoryTokenStore();
  const fetchImpl: ControlFetch = () => Promise.resolve(new Response(JSON.stringify({
    protocolVersion: 1,
    ok: true,
    account: { userId: "cus_example1", tenantId: "ctn_example1", email: "ada@example.com" },
    session: { token: TOKEN, expiresAt: EXPIRES, ttlMs: 1 },
  }), { status: 200, headers: { "x-starforge-protocol": "2" } }));
  const client = createControlClient({ fetch: fetchImpl, storage });
  await assert.rejects(
    () => client.register("ada@example.com", "correct-horse-1"),
    (error: unknown) => error instanceof ControlRequestError && error.code === "PROTOCOL_UPGRADE",
  );
  assert.equal(client.token(), null);
  assert.equal(storage.getItem(CONTROL_SESSION_STORAGE_KEY), null);
});

test("register, identity, pairing, and logout round-trip on the control plane", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "starforge-control-ui-"));
  const previous = process.env.KERNEL_DATA_DIR;
  process.env.KERNEL_DATA_DIR = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.KERNEL_DATA_DIR;
    else process.env.KERNEL_DATA_DIR = previous;
    rmSync(directory, { recursive: true, force: true });
  });

  const { mountControlPlane } = await import("../../src/control-plane.ts");
  const { db } = await import("../../src/db.ts");
  const users = () => Number((db.prepare("SELECT COUNT(*) AS n FROM control_users").get() as { n: number }).n);

  function plane(auth: boolean) {
    const control = new Hono();
    mountControlPlane(control, { env: auth ? { KERNEL_CONTROL_AUTH: "1" } : {} });
    const root = new Hono();
    root.route("/api", control);
    return root;
  }

  function browserFetch(app: Hono): ControlFetch {
    const jar = new Map<string, string>();
    return async (url, init) => {
      const headers = new Headers(init?.headers);
      if (jar.size > 0 && !headers.has("cookie")) {
        headers.set("cookie", [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; "));
      }
      const response = await app.request(url, { ...init, headers });
      const cookies = typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : [response.headers.get("set-cookie") ?? ""].filter(Boolean);
      for (const cookie of cookies) {
        const [pair, ...attrs] = cookie.split(";").map((part) => part.trim());
        const eq = pair?.indexOf("=") ?? -1;
        if (!pair || eq <= 0) continue;
        const maxAge = attrs.find((attr) => attr.toLowerCase().startsWith("max-age="));
        if (maxAge && Number(maxAge.split("=")[1]) === 0) jar.delete(pair.slice(0, eq));
        else jar.set(pair.slice(0, eq), pair.slice(eq + 1));
      }
      return response;
    };
  }

  const closed = createControlClient({ fetch: browserFetch(plane(false)), storage: memoryTokenStore() });
  await assert.rejects(
    () => closed.register("ada-ui@example.com", "correct-horse-1"),
    (error: unknown) => error instanceof ControlRequestError && error.status === 401 && error.code === "UNAUTHORIZED",
  );
  assert.equal(closed.token(), null);
  assert.equal(users(), 0);

  const openFetch = browserFetch(plane(true));
  const storage = memoryTokenStore();
  const client = createControlClient({ fetch: openFetch, storage });
  const registered = await client.register("  Ada-UI@Example.com ", "correct-horse-1");
  assert.equal(registered.account.email, "ada-ui@example.com");
  assert.equal(users(), 1);
  const me = await client.current();
  assert.deepEqual(me, {
    userId: registered.account.userId,
    tenantId: registered.account.tenantId,
    email: "ada-ui@example.com",
    auth: "session",
  });

  const stale = memoryTokenStore();
  stale.setItem(CONTROL_SESSION_STORAGE_KEY, `cst_${"d".repeat(43)}`);
  const cookieClient = createControlClient({ fetch: openFetch, storage: stale });
  const viaCookie = await cookieClient.current();
  assert.equal(viaCookie.userId, me.userId);
  assert.equal(cookieClient.token(), null);

  const pairing = await client.createPairing("http://127.0.0.1:8790/");
  assert.match(pairing.code, /^cpc_[A-Za-z0-9_-]{24}$/u);
  assert.equal(pairing.origin, "http://127.0.0.1:8790");
  assert.deepEqual(pairing.capabilities, ["intent:claim"]);
  assert.match(nodeAgentEnvHint(pairing.origin, pairing.code), new RegExp(pairing.code));

  await client.revokePairing(pairing.id);
  await client.logout();
  assert.equal(client.token(), null);
  assert.equal(storage.getItem(CONTROL_SESSION_STORAGE_KEY), null);
  await assert.rejects(
    () => client.current(),
    (error: unknown) => error instanceof ControlRequestError && error.status === 401,
  );

  const again = await client.login("ada-ui@example.com", "correct-horse-1");
  assert.equal(again.account.userId, me.userId);
  assert.notEqual(again.session.token, registered.session.token);
  const afterLogin = await client.current();
  assert.equal(afterLogin.auth, "session");
  assert.equal(afterLogin.email, "ada-ui@example.com");
});
