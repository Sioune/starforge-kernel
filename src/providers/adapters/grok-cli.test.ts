import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AdapterContext, ProviderProfile } from "../types.ts";
import { GROK_CLI_SCOPE, GROK_CLI_TOKEN_URL, closeGrokCliProxyAgent } from "../grok-cli-oauth.ts";
import { grokCliAdapter } from "./grok-cli.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-grok-cli-"));
process.env.KERNEL_DATA_DIR = directory;
after(async () => {
  await closeGrokCliProxyAgent();
  const { db } = await import("../../db.ts");
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

type Captured = { url: string; init: RequestInit };
const ACCESS_TOKEN = "access-token-secret";
const REFRESH_TOKEN = "refresh-token-secret";

function profile(config: Record<string, unknown> = {}): ProviderProfile {
  return {
    id: "text-grok-cli",
    label: "Grok CLI 测试组合",
    capability: "text",
    adapter: "grok-cli",
    enabled: true,
    priority: 50,
    config: { tokenDir: join(directory, "tokens"), ...config },
    transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" },
    features: { personalLocalOnly: true, experimental: true },
  };
}

function writeToken(dir: string, overrides: Record<string, unknown> = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "oauth.json");
  writeFileSync(path, JSON.stringify({
    version: 1,
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    expiresAt: Date.now() + 3_600_000,
    tokenType: "Bearer",
    scope: GROK_CLI_SCOPE,
    obtainedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  }));
  chmodSync(path, 0o600);
}

function context(
  response: Response | Error | ((captured: Captured) => Response | Error),
  options: { config?: Record<string, unknown>; secret?: string; onRequest?: (captured: Captured) => void } = {},
): AdapterContext {
  const tokenDir = join(directory, `tokens-${Math.random().toString(16).slice(2)}`);
  writeToken(tokenDir);
  return {
    profile: profile({ tokenDir, ...options.config }),
    secret: options.secret ?? "official-api-key-must-not-be-sent",
    dataDir: join(directory, "assets"),
    signal: new AbortController().signal,
    log: () => {},
    fetch: async (url, init) => {
      const captured = { url: String(url), init: init ?? {} };
      options.onRequest?.(captured);
      const result = typeof response === "function" ? response(captured) : response;
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function completed(text: string) {
  return {
    status: "completed",
    output_text: text,
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
  };
}

test("Grok CLI 走 Responses 代理，带订阅身份头，且不使用官方 API 密钥", async () => {
  let captured: Captured | undefined;
  const result = await grokCliAdapter.run!(
    context(jsonResponse(completed("完整答复")), {
      secret: "official-api-key-must-not-be-sent",
      config: { model: "grok-4.7", maxTokens: 32768, temperature: 0.2, systemPrompt: "组合提示" },
      onRequest: (value) => { captured = value; },
    }),
    { prompt: "审片", options: { codexSystemPrompt: "任务规则" } },
  );
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.output, { kind: "text", text: "完整答复" });
    assert.equal(result.meta?.model, "grok-4.7");
  }
  assert.ok(captured);
  assert.equal(captured.url, "https://cli-chat-proxy.grok.com/v1/responses");
  assert.equal(captured.init.method, "POST");
  assert.equal(captured.init.redirect, "manual");
  const headers = captured.init.headers as Record<string, string>;
  assert.equal(headers.authorization, `Bearer ${ACCESS_TOKEN}`);
  assert.equal(headers.authorization.includes("official-api-key"), false);
  assert.equal(headers["x-xai-token-auth"], "xai-grok-cli");
  assert.equal(headers["x-grok-client-identifier"], "grok-shell");
  assert.equal(headers["x-grok-client-version"], "1.0.46");
  assert.equal(headers["user-agent"], "grok-shell/1.0.46");
  assert.equal(headers["x-grok-model-override"], "grok-4.7");
  const body = JSON.parse(String(captured.init.body)) as Record<string, unknown>;
  assert.equal(body.model, "grok-4.7");
  assert.equal(body.instructions, "任务规则");
  assert.equal(body.max_output_tokens, 32768);
  assert.equal(body.temperature, 0.2);
  assert.equal(body.stream, false);
  assert.equal(body.store, false);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.messages, undefined);
  assert.equal(body.response_format, undefined);
  assert.equal(JSON.stringify(body).includes(REFRESH_TOKEN), false);
  assert.deepEqual(body.input, [{
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "审片" }],
  }]);
});

test("结构化输出使用 text.format，客户端版本可配置，也能从 output 数组取正文", async () => {
  let captured: Captured | undefined;
  const result = await grokCliAdapter.run!(
    context(jsonResponse({
      status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "{\"ok\":true}" }] }],
    }), {
      config: {
        clientVersion: "1.2.3",
        userAgent: "grok-shell/1.2.3 test",
        responseFormat: "json_object",
      },
      onRequest: (value) => { captured = value; },
    }),
    { prompt: "只回 JSON", options: { codexOutputSchema: { type: "object" } } },
  );
  assert.equal(result.ok, true);
  const headers = captured?.init.headers as Record<string, string>;
  assert.equal(headers["x-grok-client-version"], "1.2.3");
  assert.equal(headers["user-agent"], "grok-shell/1.2.3 test");
  const body = JSON.parse(String(captured?.init.body)) as { text?: { format?: { type: string } }; max_output_tokens: number };
  assert.deepEqual(body.text?.format, { type: "json_object" });
  assert.equal(body.max_output_tokens, 4096);
});

test("访问令牌过期时先向 auth.x.ai 刷新，401 时只强制刷新一次", async () => {
  const tokenDir = join(directory, "refresh-once");
  writeToken(tokenDir, { expiresAt: Date.now() - 5_000 });
  const calls: Captured[] = [];
  const ctx = context((captured) => {
    if (captured.url === GROK_CLI_TOKEN_URL) {
      const fields = new URLSearchParams(String(captured.init.body ?? ""));
      assert.equal(fields.get("grant_type"), "refresh_token");
      assert.equal(fields.get("refresh_token"), REFRESH_TOKEN);
      return jsonResponse({
        access_token: "access-token-rotated",
        expires_in: 3600,
        token_type: "Bearer",
      });
    }
    return jsonResponse(completed("刷新后的答复"));
  }, {
    config: { tokenDir },
    onRequest: (value) => calls.push(value),
  });
  const refreshed = await grokCliAdapter.run!(ctx, { prompt: "审片" });
  assert.equal(refreshed.ok, true);
  assert.equal(calls[0]?.url, GROK_CLI_TOKEN_URL);
  assert.equal(calls[1]?.url, "https://cli-chat-proxy.grok.com/v1/responses");
  assert.equal((calls[1]?.init.headers as Record<string, string>).authorization, "Bearer access-token-rotated");
  assert.equal(JSON.stringify(calls[1]).includes(REFRESH_TOKEN), false);

  const retryCalls: Captured[] = [];
  let responses = 0;
  const retry = await grokCliAdapter.run!(
    context((captured) => {
      if (captured.url === GROK_CLI_TOKEN_URL) {
        return jsonResponse({
          access_token: "access-token-after-401",
          refresh_token: "refresh-token-after-401",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      responses += 1;
      if (responses === 1) return new Response("expired", { status: 401 });
      return jsonResponse(completed("重试成功"));
    }, { onRequest: (value) => retryCalls.push(value) }),
    { prompt: "审片" },
  );
  assert.equal(retry.ok, true);
  if (retry.ok) assert.equal(retry.output.text, "重试成功");
  const responseCalls = retryCalls.filter((call) => call.url.endsWith("/responses"));
  assert.equal(responseCalls.length, 2);
  assert.equal((responseCalls[1]?.init.headers as Record<string, string>).authorization, "Bearer access-token-after-401");
  assert.equal(retryCalls.filter((call) => call.url === GROK_CLI_TOKEN_URL).length, 1);
});

test("非允许主机和明文 HTTP 在发出令牌前被拒绝", async () => {
  let calls = 0;
  const blocked = await grokCliAdapter.run!(
    context(jsonResponse(completed("不应发出")), {
      config: { baseUrl: "https://example.com/v1" },
      onRequest: () => { calls += 1; },
    }),
    { prompt: "审片" },
  );
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.error.code, "GROK_CLI_HOST_REJECTED");
  const insecure = await grokCliAdapter.run!(
    context(jsonResponse(completed("不应发出")), {
      config: { baseUrl: "http://cli-chat-proxy.grok.com/v1" },
      onRequest: () => { calls += 1; },
    }),
    { prompt: "审片" },
  );
  assert.equal(insecure.ok, false);
  if (!insecure.ok) assert.equal(insecure.error.code, "GROK_CLI_HOST_REJECTED");
  assert.equal(calls, 0);
});

test("截断、空正文、非法 JSON、HTTP 与网络错误沿用文本适配器语义", async () => {
  const truncated = await grokCliAdapter.run!(
    context(jsonResponse({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output_text: "半截",
      usage: { output_tokens: 32768, output_tokens_details: { reasoning_tokens: 32000 } },
    }), { config: { model: "grok-4.5", maxTokens: 32768 } }),
    { prompt: "审片" },
  );
  assert.equal(truncated.ok, false);
  if (!truncated.ok) {
    assert.equal(truncated.error.code, "OUTPUT_BUDGET_EXHAUSTED");
    assert.match(truncated.error.message, /grok-4\.5/);
    assert.match(truncated.error.message, /maxTokens=32768/);
  }

  const empty = await grokCliAdapter.run!(
    context(jsonResponse({ status: "completed", output_text: "  " })),
    { prompt: "审片" },
  );
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.error.code, "EMPTY_COMPLETION");

  const invalid = await grokCliAdapter.run!(
    context(new Response("not-json", { status: 200 })),
    { prompt: "审片" },
  );
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.error.code, "INVALID_JSON");

  const limited = await grokCliAdapter.run!(
    context(new Response(`slow down ${ACCESS_TOKEN}`, { status: 429 })),
    { prompt: "审片" },
  );
  assert.equal(limited.ok, false);
  if (!limited.ok) {
    assert.equal(limited.error.retryable, true);
    assert.equal(limited.error.message.includes(ACCESS_TOKEN), false);
    assert.match(limited.error.message, /\[redacted\]/);
  }

  const aborted = await grokCliAdapter.run!(
    context(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })),
    { prompt: "审片" },
  );
  assert.equal(aborted.ok, false);
  if (!aborted.ok) assert.equal(aborted.error.code, "REQUEST_TIMEOUT");

  const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7890"), { code: "ECONNREFUSED" });
  const offline = await grokCliAdapter.run!(
    context(Object.assign(new TypeError("fetch failed"), { cause })),
    { prompt: "审片" },
  );
  assert.equal(offline.ok, false);
  if (!offline.ok) {
    assert.equal(offline.error.code, "NETWORK_ERROR");
    assert.match(offline.error.message, /TypeError: fetch failed/);
    assert.match(offline.error.message, /ECONNREFUSED/);
    assert.match(offline.error.message, /127\.0\.0\.1:7890/);
  }
});

test("未登录不能通过校验；登录后不需要 XAI_API_KEY", async () => {
  const missingDir = join(directory, "missing-login");
  const missing = grokCliAdapter.validate(profile({ tokenDir: missingDir }));
  assert.match(missing.join("\n"), /尚未登录/);
  const { validateProfile } = await import("./index.ts");
  const previous = process.env.XAI_API_KEY;
  delete process.env.XAI_API_KEY;
  try {
    const unconfigured = validateProfile({
      adapter: "grok-cli",
      capability: "text",
      transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" },
      config: { tokenDir: missingDir, baseUrl: "https://cli-chat-proxy.grok.com/v1", model: "grok-4.7" },
    });
    assert.equal(unconfigured.ok, false);
    const readyDir = join(directory, "ready-login");
    writeToken(readyDir);
    const ready = validateProfile({
      adapter: "grok-cli",
      capability: "text",
      transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" },
      config: { tokenDir: readyDir },
    });
    assert.equal(ready.ok, true);
  } finally {
    if (previous === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = previous;
  }
});

test("测试连接读取模型列表，重定向不会把令牌继续送出", async () => {
  const calls: Captured[] = [];
  const listed = await grokCliAdapter.testConnection!(context(
    jsonResponse({ data: [{ id: "grok-4.5" }, { id: "grok-4.7" }] }),
    { onRequest: (value) => calls.push(value) },
  ));
  assert.equal(listed.ok, true);
  if (listed.ok) assert.deepEqual(listed.output.models, ["grok-4.5", "grok-4.7"]);
  assert.equal(calls[0]?.url, "https://cli-chat-proxy.grok.com/v1/models");
  assert.equal((calls[0]?.init.headers as Record<string, string>).authorization, `Bearer ${ACCESS_TOKEN}`);
  assert.equal(calls[0]?.init.redirect, "manual");

  const redirected = await grokCliAdapter.run!(
    context(new Response(null, { status: 302, headers: { location: "https://example.com/steal" } })),
    { prompt: "审片" },
  );
  assert.equal(redirected.ok, false);
  if (!redirected.ok) assert.equal(redirected.error.code, "HTTP_302");
});

test("种子组合默认停用且不占官方密钥，自动选型仍走 DeepSeek", async () => {
  const previousDeepseek = process.env.DEEPSEEK_API_KEY;
  const previousGrok = process.env.XAI_API_KEY;
  process.env.DEEPSEEK_API_KEY = "deepseek-test";
  process.env.XAI_API_KEY = "grok-test";
  try {
    const { getAdapter } = await import("./index.ts");
    const { DEFAULT_PROFILES, seedProfilesIfEmpty } = await import("../seed.ts");
    const { resolveProfile } = await import("../registry.ts");
    assert.equal(getAdapter("grok-chat")?.id, "grok-chat");
    assert.equal(getAdapter("grok-cli")?.id, "grok-cli");
    const official = DEFAULT_PROFILES.find((item) => item.id === "text-grok");
    const personal = DEFAULT_PROFILES.find((item) => item.id === "text-grok-cli");
    const deepseek = DEFAULT_PROFILES.find((item) => item.id === "text-deepseek");
    assert.ok(official && personal && deepseek);
    assert.equal(official.adapter, "grok-chat");
    assert.equal(official.enabled, false);
    assert.equal(official.secretRef, "XAI_API_KEY");
    assert.equal(official.priority, 40);
    assert.equal(personal.adapter, "grok-cli");
    assert.equal(personal.enabled, false);
    assert.equal(personal.secretRef, undefined);
    assert.equal(personal.priority, 50);
    assert.ok(personal.priority > official.priority);
    assert.equal(personal.config.baseUrl, "https://cli-chat-proxy.grok.com/v1");
    assert.equal(personal.config.responsesPath, "/responses");
    assert.equal(personal.features.personalLocalOnly, true);
    assert.equal(personal.features.experimental, true);

    seedProfilesIfEmpty();
    const selected = resolveProfile({ capability: "text" });
    assert.equal(selected.ok, true);
    if (selected.ok) assert.equal(selected.profile.id, "text-deepseek");
    const forced = resolveProfile({ capability: "text", profileId: "text-grok-cli" });
    assert.equal(forced.ok, false);
    if (!forced.ok) assert.equal(forced.error.code, "PROFILE_DISABLED");
    const officialForced = resolveProfile({ capability: "text", profileId: "text-grok" });
    assert.equal(officialForced.ok, false);
    if (!officialForced.ok) assert.equal(officialForced.error.code, "PROFILE_DISABLED");
  } finally {
    if (previousDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousDeepseek;
    if (previousGrok === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = previousGrok;
  }
});

test("本机登录路由不回传令牌，非回环地址不能开始登录", async () => {
  const { api } = await import("../../api.ts");
  const original = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async (url, init) => {
    fetches += 1;
    assert.equal(String(url), "https://auth.x.ai/oauth2/device/code");
    assert.equal(init?.redirect, "manual");
    return jsonResponse({
      device_code: "device-code-secret",
      user_code: "WXYZ-7890",
      verification_uri: "https://auth.x.ai/oauth2/device",
      expires_in: 600,
      interval: 5,
    });
  };
  try {
    const denied = await api.request("/profiles/grok-cli-login/start", { method: "POST" }, {
      incoming: { socket: { remoteAddress: "203.0.113.9" } },
    });
    assert.equal(denied.status, 403);
    assert.equal(fetches, 0);
    const started = await api.request("/profiles/grok-cli-login/start", { method: "POST" });
    assert.equal(started.status, 200);
    const body = await started.json() as { login?: { userCode?: string } };
    assert.equal(body.login?.userCode, "WXYZ-7890");
    assert.equal(JSON.stringify(body).includes("device-code-secret"), false);
    const proxied = await api.request("/profiles/grok-cli-login/start", {
      method: "POST",
      headers: { forwarded: "for=203.0.113.9" },
    });
    assert.equal(proxied.status, 403);
  } finally {
    globalThis.fetch = original;
  }
});
