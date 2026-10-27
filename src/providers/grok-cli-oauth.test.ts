import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ProxyAgent, fetch as undiciFetch } from "undici";
import { runGrokCliLogin } from "../cli/grok-cli-login.ts";
import {
  GROK_CLI_CLIENT_ID,
  GROK_CLI_DEVICE_CODE_URL,
  GROK_CLI_DEVICE_GRANT,
  GROK_CLI_SCOPE,
  GROK_CLI_TOKEN_URL,
  GrokCliOAuthError,
  assertGrokCliLocalPeer,
  assertGrokTokenDestination,
  closeGrokCliProxyAgent,
  formatErrorCauseChain,
  grokCliCredentialProblem,
  grokCliFetch,
  grokCliHttpFetch,
  grokCliProxyUrl,
  handleGrokCliLoginStart,
  isTransientGrokCliNetworkError,
  pollGrokCliDeviceLogin,
  resolveGrokCliAccessToken,
  resolveGrokCliProxyUrl,
  startGrokCliDeviceLogin,
} from "./grok-cli-oauth.ts";

const root = mkdtempSync(join(tmpdir(), "starforge-grok-cli-oauth-"));
let storeCounter = 0;
after(async () => {
  await closeGrokCliProxyAgent();
  rmSync(root, { recursive: true, force: true });
});

function proxyAgentUri(agent: object): string | undefined {
  const symbol = Object.getOwnPropertySymbols(agent).find((item) => item.description === "proxy agent options");
  if (!symbol) return undefined;
  const value = Reflect.get(agent, symbol) as { uri?: string } | undefined;
  return value?.uri;
}

function storeDir(): string {
  storeCounter += 1;
  return join(root, `store-${storeCounter}`);
}

// Windows stat().mode is an ACL stand-in (often 0666/0777), not the Unix bits
// requested at write time. assertPrivateFile already skips that check on win32;
// here the file or directory only has to exist and be readable.
function assertPrivateEntry(path: string, mode: number): void {
  const stat = statSync(path);
  if (stat.isDirectory()) readdirSync(path);
  else readFileSync(path);
  if (process.platform === "win32") return;
  assert.equal(stat.mode & 0o777, mode);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const DEVICE_CODE = "device-code-secret";
const ACCESS_TOKEN = "access-token-secret";
const REFRESH_TOKEN = "refresh-token-secret";

function devicePayload(overrides: Record<string, unknown> = {}) {
  return {
    device_code: DEVICE_CODE,
    user_code: "ABCD-EFGH",
    verification_uri: "https://auth.x.ai/oauth2/device",
    verification_uri_complete: "https://auth.x.ai/oauth2/device?user_code=ABCD-EFGH",
    expires_in: 600,
    interval: 5,
    ...overrides,
  };
}

function tokenPayload(overrides: Record<string, unknown> = {}) {
  return {
    access_token: ACCESS_TOKEN,
    refresh_token: REFRESH_TOKEN,
    expires_in: 3600,
    token_type: "Bearer",
    scope: GROK_CLI_SCOPE,
    ...overrides,
  };
}

test("令牌只允许发往 https 的 x.ai / grok.com 主机", () => {
  assert.equal(assertGrokTokenDestination("https://auth.x.ai/oauth2/token").hostname, "auth.x.ai");
  assert.equal(assertGrokTokenDestination("https://cli-chat-proxy.grok.com/v1/responses").hostname, "cli-chat-proxy.grok.com");
  for (const url of [
    "http://cli-chat-proxy.grok.com/v1/responses",
    "https://cli-chat-proxy.grok.com.evil.example/v1/responses",
    "https://user:token@cli-chat-proxy.grok.com/v1/responses",
    "https://example.com/v1/responses",
    "not-a-url",
  ]) {
    assert.throws(() => assertGrokTokenDestination(url), /GROK_CLI_HOST_REJECTED|OAuth 令牌|无法解析|用户信息/);
  }
});

test("设备码申请只打 auth.x.ai，公开结果不含 device_code，文件权限仅本人可读", async () => {
  const dir = storeDir();
  let captured: { url: string; init: RequestInit } | undefined;
  const login = await startGrokCliDeviceLogin({
    storeDir: dir,
    fetch: async (url, init) => {
      captured = { url: String(url), init: init ?? {} };
      return jsonResponse(devicePayload());
    },
  });
  assert.equal(captured?.url, GROK_CLI_DEVICE_CODE_URL);
  assert.equal(captured?.init.redirect, "manual");
  const fields = new URLSearchParams(String(captured?.init.body));
  assert.equal(fields.get("client_id"), GROK_CLI_CLIENT_ID);
  assert.equal(fields.get("scope"), GROK_CLI_SCOPE);
  assert.match(GROK_CLI_SCOPE, /conversations:read/);
  assert.match(GROK_CLI_SCOPE, /conversations:write/);
  assert.equal((captured?.init.headers as Record<string, string>)["content-type"], "application/x-www-form-urlencoded");
  assert.equal(login.userCode, "ABCD-EFGH");
  assert.equal(JSON.stringify(login).includes(DEVICE_CODE), false);
  const pending = readFileSync(join(dir, "pending-device.json"), "utf8");
  assert.match(pending, new RegExp(DEVICE_CODE));
  assertPrivateEntry(join(dir, "pending-device.json"), 0o600);
  assertPrivateEntry(dir, 0o700);
});

test("轮询成功后写入刷新令牌，并在过期前自动刷新；失败状态不外泄设备码", async () => {
  const dir = storeDir();
  const calls: { url: string; body: string }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), body: String(init?.body ?? "") });
    if (String(url) === GROK_CLI_DEVICE_CODE_URL) return jsonResponse(devicePayload());
    const fields = new URLSearchParams(String(init?.body ?? ""));
    if (fields.get("grant_type") === "refresh_token") {
      assert.equal(String(url), GROK_CLI_TOKEN_URL);
      assert.equal(fields.get("refresh_token"), REFRESH_TOKEN);
      assert.equal(fields.get("client_id"), GROK_CLI_CLIENT_ID);
      return jsonResponse(tokenPayload({ access_token: "access-token-rotated", refresh_token: "" }));
    }
    if (calls.filter((call) => call.url === GROK_CLI_TOKEN_URL).length === 1) {
      return jsonResponse({ error: "authorization_pending" }, 400);
    }
    return jsonResponse(tokenPayload());
  };
  await startGrokCliDeviceLogin({ storeDir: dir, fetch: fetchImpl });
  const pending = await pollGrokCliDeviceLogin({ storeDir: dir, fetch: fetchImpl });
  assert.equal(pending.status, "authorization_pending");
  assert.equal(JSON.stringify(pending).includes(DEVICE_CODE), false);
  const authorized = await pollGrokCliDeviceLogin({ storeDir: dir, fetch: fetchImpl });
  assert.equal(authorized.status, "authorized");
  assert.equal(JSON.stringify(authorized).includes(ACCESS_TOKEN), false);
  assert.equal(JSON.stringify(authorized).includes(REFRESH_TOKEN), false);
  const saved = JSON.parse(readFileSync(join(dir, "oauth.json"), "utf8")) as { accessToken: string; refreshToken: string };
  assert.equal(saved.accessToken, ACCESS_TOKEN);
  assert.equal(saved.refreshToken, REFRESH_TOKEN);
  assertPrivateEntry(join(dir, "oauth.json"), 0o600);
  assert.equal(grokCliCredentialProblem(dir), null);

  const fresh = await resolveGrokCliAccessToken({ storeDir: dir, fetch: fetchImpl });
  assert.equal(fresh, ACCESS_TOKEN);
  const rotated = await resolveGrokCliAccessToken({
    storeDir: dir,
    fetch: fetchImpl,
    force: true,
  });
  assert.equal(rotated, "access-token-rotated");
  const rewritten = JSON.parse(readFileSync(join(dir, "oauth.json"), "utf8")) as { refreshToken: string };
  assert.equal(rewritten.refreshToken, REFRESH_TOKEN);
  const tokenCalls = calls.filter((call) => call.url === GROK_CLI_TOKEN_URL);
  assert.equal(new URLSearchParams(tokenCalls[0]?.body ?? "").get("grant_type"), GROK_CLI_DEVICE_GRANT);
  assert.equal(new URLSearchParams(tokenCalls.at(-1)?.body ?? "").get("grant_type"), "refresh_token");
});

test("拒绝、过期和减速都按设备码协议处理，坏验证地址不会落盘", async () => {
  const deniedDir = storeDir();
  await startGrokCliDeviceLogin({
    storeDir: deniedDir,
    fetch: async () => jsonResponse(devicePayload()),
  });
  const denied = await pollGrokCliDeviceLogin({
    storeDir: deniedDir,
    fetch: async () => jsonResponse({ error: "access_denied" }, 400),
  });
  assert.equal(denied.status, "access_denied");
  assert.equal(grokCliCredentialProblem(deniedDir)?.includes("尚未登录"), true);

  const slowDir = storeDir();
  await startGrokCliDeviceLogin({
    storeDir: slowDir,
    fetch: async () => jsonResponse(devicePayload({ interval: 5 })),
  });
  const slowed = await pollGrokCliDeviceLogin({
    storeDir: slowDir,
    fetch: async () => jsonResponse({ error: "slow_down", error_description: DEVICE_CODE }, 400),
  });
  assert.deepEqual(slowed, { status: "slow_down", intervalSeconds: 10 });
  assert.equal(JSON.stringify(slowed).includes(DEVICE_CODE), false);

  const expiredDir = storeDir();
  await startGrokCliDeviceLogin({
    storeDir: expiredDir,
    now: () => 1_000,
    fetch: async () => jsonResponse(devicePayload({ expires_in: 1 })),
  });
  let polled = false;
  const expired = await pollGrokCliDeviceLogin({
    storeDir: expiredDir,
    now: () => 5_000,
    fetch: async () => {
      polled = true;
      return jsonResponse({});
    },
  });
  assert.equal(expired.status, "expired_token");
  assert.equal(polled, false);

  const badDir = storeDir();
  await assert.rejects(
    () => startGrokCliDeviceLogin({
      storeDir: badDir,
      fetch: async () => jsonResponse(devicePayload({ verification_uri: "http://auth.x.ai/device" })),
    }),
    /verification_uri/,
  );
  assert.equal(grokCliCredentialProblem(badDir)?.includes("尚未登录"), true);
});

test("过宽权限的令牌文件会被拒绝，重定向不会被跟随", async () => {
  const dir = storeDir();
  mkdirSync(dir, { recursive: true });
  const tokenPath = join(dir, "oauth.json");
  writeFileSync(tokenPath, JSON.stringify({
    version: 1,
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    expiresAt: Date.now() + 60_000,
    tokenType: "Bearer",
    scope: GROK_CLI_SCOPE,
    obtainedAt: "",
    updatedAt: "",
  }), { mode: 0o644 });
  if (process.platform === "win32") {
    // chmod does not install Unix mode bits here, and assertPrivateFile skips the check.
    readFileSync(tokenPath);
    assert.equal(grokCliCredentialProblem(dir), null);
  } else {
    chmodSync(tokenPath, 0o644);
    assert.match(grokCliCredentialProblem(dir) ?? "", /权限过宽/);
  }

  let calls = 0;
  const response = await grokCliFetch(async () => {
    calls += 1;
    return new Response(null, { status: 302, headers: { location: "https://example.com/steal" } });
  }, "https://cli-chat-proxy.grok.com/v1/responses", { method: "POST" });
  assert.equal(response.status, 302);
  assert.equal(calls, 1);
  await assert.rejects(
    () => grokCliFetch(async () => {
      throw new Error("should not fetch");
    }, "https://example.com/v1/responses"),
    /example\.com/,
  );
});

test("登录命令打印验证地址和用户码，不打印令牌", async () => {
  const dir = storeDir();
  let polls = 0;
  const logs: string[] = [];
  let now = 1_000_000;
  const code = await runGrokCliLogin(["login"], {
    storeDir: dir,
    log: (message) => logs.push(message),
    error: (message) => logs.push(message),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    fetch: async (url) => {
      if (String(url) === GROK_CLI_DEVICE_CODE_URL) return jsonResponse(devicePayload({ expires_in: 30 }));
      polls += 1;
      if (polls === 1) return jsonResponse({ error: "authorization_pending" }, 400);
      return jsonResponse(tokenPayload());
    },
  });
  assert.equal(code, 0);
  const text = logs.join("\n");
  assert.match(text, /https:\/\/auth\.x\.ai\/oauth2\/device\?user_code=ABCD-EFGH/);
  assert.match(text, /用户码：ABCD-EFGH/);
  assert.equal(text.includes(DEVICE_CODE), false);
  assert.equal(text.includes(ACCESS_TOKEN), false);
  assert.equal(text.includes(REFRESH_TOKEN), false);
  const status = await runGrokCliLogin(["status"], {
    storeDir: dir,
    log: (message) => logs.push(message),
    error: (message) => logs.push(message),
  });
  assert.equal(status, 0);
  assert.equal(logs.join("\n").includes(ACCESS_TOKEN), false);
  assert.equal(await runGrokCliLogin(["logout"], {
    storeDir: dir,
    log: () => {},
    error: () => {},
  }), 0);
  assert.match(grokCliCredentialProblem(dir) ?? "", /尚未登录/);
});

test("登录接口拒绝非本机访问，成功响应也不含 device_code", async () => {
  assert.throws(() => assertGrokCliLocalPeer("203.0.113.8"), /GROK_CLI_LOCAL_ONLY|回环/);
  assert.throws(() => assertGrokCliLocalPeer("127.0.0.1", "198.51.100.4"), /反向代理/);
  assert.doesNotThrow(() => assertGrokCliLocalPeer(undefined, undefined, undefined));
  assert.doesNotThrow(() => assertGrokCliLocalPeer("::ffff:127.0.0.1"));

  const dir = storeDir();
  const denied = await handleGrokCliLoginStart({
    storeDir: dir,
    peerAddress: "203.0.113.8",
    fetch: async () => {
      throw new Error("should not fetch");
    },
  });
  assert.equal(denied.status, 403);
  const started = await handleGrokCliLoginStart({
    storeDir: dir,
    peerAddress: "127.0.0.1",
    fetch: async () => jsonResponse(devicePayload()),
  });
  assert.equal(started.status, 200);
  assert.equal(JSON.stringify(started.body).includes(DEVICE_CODE), false);
  const login = (started.body.login ?? {}) as { userCode?: string };
  assert.equal(login.userCode, "ABCD-EFGH");
});

test("代理环境变量优先 HTTPS_PROXY，也接受 HTTP_PROXY 与小写名称", () => {
  const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;
  assert.equal(grokCliProxyUrl(env({})), undefined);
  assert.equal(grokCliProxyUrl(env({ HTTPS_PROXY: " http://127.0.0.1:7890 " })), "http://127.0.0.1:7890/");
  assert.equal(grokCliProxyUrl(env({ HTTP_PROXY: "http://127.0.0.1:7890" })), "http://127.0.0.1:7890/");
  assert.equal(grokCliProxyUrl(env({ https_proxy: "http://127.0.0.1:7897" })), "http://127.0.0.1:7897/");
  assert.equal(grokCliProxyUrl(env({ http_proxy: "http://127.0.0.1:7898" })), "http://127.0.0.1:7898/");
  assert.equal(
    grokCliProxyUrl(env({ HTTPS_PROXY: "http://127.0.0.1:7890", HTTP_PROXY: "http://127.0.0.1:1" })),
    "http://127.0.0.1:7890/",
  );
  assert.equal(
    grokCliProxyUrl(env({ https_proxy: "http://127.0.0.1:7897", HTTP_PROXY: "http://127.0.0.1:1" })),
    "http://127.0.0.1:7897/",
  );
  assert.equal(resolveGrokCliProxyUrl(null, env({ HTTPS_PROXY: "http://127.0.0.1:7890" })), undefined);
  assert.equal(
    resolveGrokCliProxyUrl("http://10.0.0.8:8888", env({ HTTPS_PROXY: "http://127.0.0.1:7890" })),
    "http://10.0.0.8:8888/",
  );
  assert.throws(() => grokCliProxyUrl(env({ HTTPS_PROXY: "socks5://127.0.0.1:7890" })), /http 或 https/);
  assert.throws(() => grokCliProxyUrl(env({ HTTP_PROXY: "not a url" })), /不是合法/);
});

test("有代理时 OAuth 请求带 ProxyAgent，瞬时网络错误重试三次，其它错误不重试", async () => {
  const dir = storeDir();
  let calls = 0;
  let seenUrl = "";
  let dispatcher: unknown;
  const cause = Object.assign(new Error("Connect Timeout Error"), {
    name: "ConnectTimeoutError",
    code: "UND_ERR_CONNECT_TIMEOUT",
  });
  const login = await startGrokCliDeviceLogin({
    storeDir: dir,
    proxyUrl: "http://127.0.0.1:7890",
    fetch: async (url, init) => {
      calls += 1;
      seenUrl = String(url);
      dispatcher = (init as { dispatcher?: unknown } | undefined)?.dispatcher;
      if (calls < 3) throw Object.assign(new TypeError("fetch failed"), { cause });
      return jsonResponse(devicePayload());
    },
  });
  assert.equal(calls, 3);
  assert.equal(seenUrl, GROK_CLI_DEVICE_CODE_URL);
  assert.equal(login.userCode, "ABCD-EFGH");
  assert.ok(dispatcher instanceof ProxyAgent);
  assert.equal(proxyAgentUri(dispatcher), "http://127.0.0.1:7890/");

  let directCalls = 0;
  let directDispatcher = "unset" as unknown;
  await grokCliFetch(async (_url, init) => {
    directCalls += 1;
    directDispatcher = (init as { dispatcher?: unknown } | undefined)?.dispatcher;
    return jsonResponse({ ok: true });
  }, GROK_CLI_TOKEN_URL, { method: "POST" }, { proxyUrl: null });
  assert.equal(directCalls, 1);
  assert.equal(directDispatcher, undefined);

  let plainCalls = 0;
  await assert.rejects(() => grokCliFetch(async () => {
    plainCalls += 1;
    throw new Error("解析失败");
  }, GROK_CLI_DEVICE_CODE_URL, {}, { proxyUrl: null }), /解析失败/);
  assert.equal(plainCalls, 1);

  let abortCalls = 0;
  await assert.rejects(() => grokCliFetch(async () => {
    abortCalls += 1;
    throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  }, GROK_CLI_DEVICE_CODE_URL, {}, { proxyUrl: null }), /aborted/);
  assert.equal(abortCalls, 1);

  let statusCalls = 0;
  const failed = await grokCliFetch(async () => {
    statusCalls += 1;
    return jsonResponse({ error: "upstream" }, 500);
  }, GROK_CLI_TOKEN_URL, {}, { proxyUrl: null });
  assert.equal(failed.status, 500);
  assert.equal(statusCalls, 1);

  let blocked = 0;
  await assert.rejects(() => startGrokCliDeviceLogin({
    storeDir: storeDir(),
    proxyUrl: "socks5://127.0.0.1:7891",
    fetch: async () => {
      blocked += 1;
      return jsonResponse(devicePayload());
    },
  }), /http 或 https/);
  assert.equal(blocked, 0);
});

test("全局 fetch 加代理时会连到代理端口，失败原因链含 ECONNREFUSED", async () => {
  await assert.rejects(
    () => grokCliFetch(globalThis.fetch, GROK_CLI_DEVICE_CODE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "client_id=test",
      signal: AbortSignal.timeout(3000),
    }, { proxyUrl: "http://127.0.0.1:1" }),
    (error: unknown) => {
      const text = formatErrorCauseChain(error);
      assert.match(text, /fetch failed/);
      assert.match(text, /ECONNREFUSED/);
      assert.match(text, /127\.0\.0\.1:1/);
      return true;
    },
  );
});

test("全局 fetch 在设置代理时改走同一份 undici fetch", async () => {
  const agent = new ProxyAgent("http://127.0.0.1:7890");
  try {
    assert.equal(grokCliHttpFetch(globalThis.fetch, agent), undiciFetch);
    const custom: typeof fetch = async () => new Response(null, { status: 204 });
    assert.equal(grokCliHttpFetch(custom, agent), custom);
    assert.equal(grokCliHttpFetch(globalThis.fetch, undefined), globalThis.fetch);
  } finally {
    await agent.close();
  }
});

test("瞬时网络错误识别连接失败，但不把中止当成可重试", () => {
  const timeout = Object.assign(new Error("Connect Timeout Error"), {
    name: "ConnectTimeoutError",
    code: "UND_ERR_CONNECT_TIMEOUT",
  });
  assert.equal(isTransientGrokCliNetworkError(Object.assign(new TypeError("fetch failed"), { cause: timeout })), true);
  assert.equal(isTransientGrokCliNetworkError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })), true);
  assert.equal(isTransientGrokCliNetworkError(new Error("connect ECONNREFUSED 127.0.0.1:7890")), true);
  assert.equal(isTransientGrokCliNetworkError(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })), false);
  assert.equal(isTransientGrokCliNetworkError(new Error("解析失败")), false);
  assert.equal(isTransientGrokCliNetworkError(new GrokCliOAuthError("GROK_CLI_HOST_REJECTED", "拒绝")), false);
});

test("登录失败打印完整错误原因链，没有 cause 时仍只打印消息", async () => {
  const logs: string[] = [];
  const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7890"), { code: "ECONNREFUSED" });
  const code = await runGrokCliLogin(["login"], {
    storeDir: storeDir(),
    log: (message) => logs.push(message),
    error: (message) => logs.push(message),
    fetch: async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause });
    },
  });
  assert.equal(code, 1);
  const text = logs.join("\n");
  assert.match(text, /TypeError: fetch failed/);
  assert.match(text, /ECONNREFUSED/);
  assert.match(text, /127\.0\.0\.1:7890/);
  assert.equal(text.includes(DEVICE_CODE), false);

  const plain = await runGrokCliLogin(["login"], {
    storeDir: storeDir(),
    log: (message) => logs.push(message),
    error: (message) => logs.push(message),
    fetch: async () => jsonResponse(devicePayload({ verification_uri: "http://auth.x.ai/device" })),
  });
  assert.equal(plain, 1);
  const plainText = logs.at(-1) ?? "";
  assert.match(plainText, /verification_uri/);
  assert.equal(plainText.includes("GrokCliOAuthError"), false);
  assert.equal(formatErrorCauseChain(new GrokCliOAuthError("GROK_CLI_DEVICE_FAILED", "设备码申请失败")), "设备码申请失败");
  const nested = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("Connect Timeout Error"), { name: "ConnectTimeoutError", code: "UND_ERR_CONNECT_TIMEOUT" }),
  });
  assert.match(formatErrorCauseChain(nested), /TypeError: fetch failed\nConnectTimeoutError \[UND_ERR_CONNECT_TIMEOUT\]: Connect Timeout Error/);
});
