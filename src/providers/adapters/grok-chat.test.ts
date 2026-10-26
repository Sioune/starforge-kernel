import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AdapterContext, ProviderProfile } from "../types.ts";
import { grokChatAdapter } from "./grok-chat.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-grok-chat-"));
process.env.KERNEL_DATA_DIR = directory;
after(async () => {
  const { db } = await import("../../db.ts");
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

type Captured = { url: string; init: RequestInit };

function profile(config: Record<string, unknown> = {}): ProviderProfile {
  return {
    id: "text-grok",
    label: "Grok 测试组合",
    capability: "text",
    adapter: "grok-chat",
    enabled: true,
    priority: 40,
    config,
    secretRef: "XAI_API_KEY",
    transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" },
    features: {},
  };
}

function context(
  response: Response | Error,
  options: { config?: Record<string, unknown>; secret?: string; onRequest?: (captured: Captured) => void } = {},
): AdapterContext {
  return {
    profile: profile(options.config),
    secret: options.secret ?? "test-secret",
    dataDir: ".",
    signal: new AbortController().signal,
    log: () => {},
    fetch: async (url, init) => {
      options.onRequest?.({ url: String(url), init: init ?? {} });
      if (response instanceof Error) throw response;
      return response;
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("Grok 请求打到 xAI Chat Completions，并带上 Bearer 密钥与 OpenAI 兼容正文", async () => {
  let captured: Captured | undefined;
  const result = await grokChatAdapter.run!(
    context(jsonResponse({
      choices: [{ finish_reason: "stop", message: { content: "完整答复" } }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }), {
      secret: "xai-test-key",
      config: {
        model: "grok-4.7",
        maxTokens: 32768,
        temperature: 0.2,
        systemPrompt: "组合里的系统提示",
      },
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
  assert.equal(captured.url, "https://api.x.ai/v1/chat/completions");
  assert.equal(captured.init.method, "POST");
  const headers = captured.init.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bearer xai-test-key");
  assert.equal(headers["content-type"], "application/json");
  const body = JSON.parse(String(captured.init.body)) as {
    model: string;
    temperature: number;
    max_tokens: number;
    stream: boolean;
    response_format?: unknown;
    messages: { role: string; content: string }[];
  };
  assert.equal(body.model, "grok-4.7");
  assert.equal(body.temperature, 0.2);
  assert.equal(body.max_tokens, 32768);
  assert.equal(body.stream, false);
  assert.equal(body.response_format, undefined);
  assert.deepEqual(body.messages, [
    { role: "system", content: "任务规则" },
    { role: "user", content: "审片" },
  ]);
});

test("可改 baseUrl 与路径，并在要求 JSON 时带上 response_format", async () => {
  let captured: Captured | undefined;
  await grokChatAdapter.run!(
    context(jsonResponse({ choices: [{ finish_reason: "stop", message: { content: "{}" } }] }), {
      config: { baseUrl: "https://proxy.example/v1/", chatPath: "/chat/completions", responseFormat: "json_object" },
      onRequest: (value) => { captured = value; },
    }),
    { prompt: "只回 JSON" },
  );
  assert.equal(captured?.url, "https://proxy.example/v1/chat/completions");
  const body = JSON.parse(String(captured?.init.body)) as { model: string; max_tokens: number; response_format?: { type: string } };
  assert.equal(body.model, "grok-4.7");
  assert.equal(body.max_tokens, 4096);
  assert.deepEqual(body.response_format, { type: "json_object" });
});

test("结构化输出任务也会请求 json_object", async () => {
  let captured: Captured | undefined;
  await grokChatAdapter.run!(
    context(jsonResponse({ choices: [{ finish_reason: "stop", message: { content: "{\"ok\":true}" } }] }), {
      onRequest: (value) => { captured = value; },
    }),
    { prompt: "审片", options: { codexOutputSchema: { type: "object" } } },
  );
  const body = JSON.parse(String(captured?.init.body)) as { response_format?: { type: string } };
  assert.deepEqual(body.response_format, { type: "json_object" });
});

test("Grok 截断报错标明实际模型和预算", async () => {
  const result = await grokChatAdapter.run!(
    context(jsonResponse({
      choices: [{ finish_reason: "length", message: { content: "{\"reply\":\"未完成" } }],
      usage: { completion_tokens: 32768, completion_tokens_details: { reasoning_tokens: 32000 } },
    }), { config: { model: "grok-4.3", maxTokens: 32768 } }),
    { prompt: "审片" },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.code, "OUTPUT_BUDGET_EXHAUSTED");
  assert.match(result.error.message, /grok-4\.3/);
  assert.match(result.error.message, /maxTokens=32768/);
});

test("空正文与非法 JSON 都按失败返回", async () => {
  const empty = await grokChatAdapter.run!(
    context(jsonResponse({ choices: [{ finish_reason: "stop", message: { content: "  " } }] })),
    { prompt: "审片" },
  );
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.error.code, "EMPTY_COMPLETION");

  const invalid = await grokChatAdapter.run!(
    context(new Response("not-json", { status: 200 })),
    { prompt: "审片" },
  );
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.error.code, "INVALID_JSON");
});

test("HTTP 错误区分可重试状态，鉴权失败不重试", async () => {
  const denied = await grokChatAdapter.run!(
    context(new Response("invalid api key", { status: 401 })),
    { prompt: "审片" },
  );
  assert.equal(denied.ok, false);
  if (!denied.ok) {
    assert.equal(denied.error.code, "HTTP_401");
    assert.equal(denied.error.retryable, false);
    assert.match(denied.error.message, /invalid api key/);
  }

  const limited = await grokChatAdapter.run!(
    context(new Response("slow down", { status: 429 })),
    { prompt: "审片" },
  );
  assert.equal(limited.ok, false);
  if (!limited.ok) assert.equal(limited.error.retryable, true);

  const upstream = await grokChatAdapter.run!(
    context(new Response("", { status: 503 })),
    { prompt: "审片" },
  );
  assert.equal(upstream.ok, false);
  if (!upstream.ok) {
    assert.equal(upstream.error.code, "HTTP_503");
    assert.equal(upstream.error.retryable, true);
  }
});

test("中止与网络失败分别返回超时和网络错误", async () => {
  const aborted = await grokChatAdapter.run!(
    context(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })),
    { prompt: "审片" },
  );
  assert.equal(aborted.ok, false);
  if (!aborted.ok) {
    assert.equal(aborted.error.code, "REQUEST_TIMEOUT");
    assert.equal(aborted.error.retryable, true);
  }

  const offline = await grokChatAdapter.run!(
    context(new Error("connect ECONNREFUSED")),
    { prompt: "审片" },
  );
  assert.equal(offline.ok, false);
  if (!offline.ok) {
    assert.equal(offline.error.code, "NETWORK_ERROR");
    assert.match(offline.error.message, /ECONNREFUSED/);
    assert.equal(offline.error.retryable, true);
  }
});

test("缺少 secretRef 时适配器校验失败", () => {
  const problems = grokChatAdapter.validate({ ...profile(), secretRef: undefined });
  assert.deepEqual(problems, ["secretRef（密钥环境变量名）"]);
  assert.deepEqual(grokChatAdapter.validate(profile()), []);
});

test("注册表能选中 grok-chat，缺密钥的组合不算已配置", async () => {
  const { getAdapter, validateProfile } = await import("./index.ts");
  const adapter = getAdapter("grok-chat");
  assert.ok(adapter);
  assert.equal(adapter.id, "grok-chat");
  assert.equal(adapter.capability, "text");
  assert.equal(adapter.execution, "sync");

  const previous = process.env.XAI_API_KEY;
  delete process.env.XAI_API_KEY;
  try {
    const missing = validateProfile({
      adapter: "grok-chat",
      capability: "text",
      secretRef: "XAI_API_KEY",
      transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" },
      config: { baseUrl: "https://api.x.ai/v1", model: "grok-4.7" },
    });
    assert.equal(missing.ok, false);
    assert.match(missing.problems.join("\n"), /XAI_API_KEY/);

    process.env.XAI_API_KEY = "configured";
    const ready = validateProfile({
      adapter: "grok-chat",
      capability: "text",
      secretRef: "XAI_API_KEY",
      transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" },
      config: {},
    });
    assert.equal(ready.ok, true);
  } finally {
    if (previous === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = previous;
  }
});

test("种子组合默认停用，自动选型仍走 DeepSeek，点名 Grok 会被拒绝", async () => {
  const previousDeepseek = process.env.DEEPSEEK_API_KEY;
  const previousGrok = process.env.XAI_API_KEY;
  process.env.DEEPSEEK_API_KEY = "deepseek-test";
  process.env.XAI_API_KEY = "grok-test";
  try {
    const { DEFAULT_PROFILES, seedProfilesIfEmpty } = await import("../seed.ts");
    const { resolveProfile } = await import("../registry.ts");
    const seeded = DEFAULT_PROFILES.find((item) => item.id === "text-grok");
    const deepseek = DEFAULT_PROFILES.find((item) => item.id === "text-deepseek");
    const codex = DEFAULT_PROFILES.find((item) => item.id === "text-codex-local");
    assert.ok(seeded && deepseek && codex);
    assert.equal(seeded.adapter, "grok-chat");
    assert.equal(seeded.enabled, false);
    assert.equal(seeded.secretRef, "XAI_API_KEY");
    assert.equal(seeded.config.baseUrl, "https://api.x.ai/v1");
    assert.equal(seeded.config.model, "grok-4.7");
    assert.ok(seeded.priority > deepseek.priority);
    assert.ok(seeded.priority > codex.priority);

    seedProfilesIfEmpty();
    const selected = resolveProfile({ capability: "text" });
    assert.equal(selected.ok, true);
    if (selected.ok) assert.equal(selected.profile.id, "text-deepseek");

    delete process.env.DEEPSEEK_API_KEY;
    const withoutDeepseek = resolveProfile({ capability: "text" });
    assert.equal(withoutDeepseek.ok, true);
    if (withoutDeepseek.ok) assert.equal(withoutDeepseek.profile.id, "text-codex-local");

    const forced = resolveProfile({ capability: "text", profileId: "text-grok" });
    assert.equal(forced.ok, false);
    if (!forced.ok) assert.equal(forced.error.code, "PROFILE_DISABLED");
  } finally {
    if (previousDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousDeepseek;
    if (previousGrok === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = previousGrok;
  }
});
