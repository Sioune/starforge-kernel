import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { AUTOMATION_MODE_DEFAULTS, modeAllowsAdapter } from "../../shared/automation-mode.ts";
import type { AdapterContext, ProviderProfile } from "../types.ts";
import { GROK_CLI_SCOPE, GROK_CLI_TOKEN_URL, closeGrokCliProxyAgent } from "../grok-cli-oauth.ts";
import { grokCliImageAdapter } from "./grok-cli-image.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-grok-cli-image-"));
process.env.KERNEL_DATA_DIR = directory;
after(async () => {
  await closeGrokCliProxyAgent();
  const { db } = await import("../../db.ts");
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

const ACCESS_TOKEN = "access-token-secret";
const REFRESH_TOKEN = "refresh-token-secret";
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG = Buffer.from(PNG_BASE64, "base64");

type Captured = { url: string; init: RequestInit };

function profile(config: Record<string, unknown> = {}): ProviderProfile {
  return {
    id: "image-grok-cli",
    label: "Grok CLI 生图测试",
    capability: "image",
    adapter: "grok-cli-image",
    enabled: true,
    priority: 50,
    config,
    transfer: { dataClasses: ["prompt", "referenceImage"], payloadShape: "json-inline" },
    features: { personalLocalOnly: true, experimental: true, supportsMultiReference: true, maxReferences: 5 },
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
  options: { config?: Record<string, unknown>; secret?: string; onRequest?: (captured: Captured) => void; tokenDir?: string | null } = {},
): AdapterContext {
  const tokenDir = options.tokenDir === null
    ? undefined
    : options.tokenDir ?? join(directory, `tokens-${Math.random().toString(16).slice(2)}`);
  if (tokenDir) writeToken(tokenDir);
  return {
    profile: profile({ ...(tokenDir ? { tokenDir } : {}), ...options.config }),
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

function imageResult(extra: Record<string, unknown> = {}) {
  return { data: [{ b64_json: PNG_BASE64, mime_type: "image/png", revised_prompt: "revised", ...extra }] };
}

function referenceFile(name: string): string {
  const path = join(directory, name);
  writeFileSync(path, PNG);
  return path;
}

test("文生图走订阅代理的 images/generations，使用任务比例和组合模型，不使用官方密钥或 size", async () => {
  let captured: Captured | undefined;
  const result = await grokCliImageAdapter.run!(
    context(jsonResponse(imageResult()), {
      secret: "official-api-key-must-not-be-sent",
      config: { model: "grok-imagine-image-quality", resolution: "2k", responseFormat: "b64_json" },
      onRequest: (value) => { captured = value; },
    }),
    { prompt: "红色圆", negativePrompt: "文字水印", options: { aspectRatio: "3:4" } },
  );
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.output.kind, "file");
    assert.equal(result.output.width, 1);
    assert.equal(result.output.height, 1);
    assert.equal(result.output.mime, "image/png");
    assert.equal(result.meta?.model, "grok-imagine-image-quality");
    assert.equal(result.meta?.generatedBy, "grok-cli-image");
    assert.equal(result.meta?.referenceCount, 0);
    assert.ok(result.output.path && readFileSync(result.output.path).equals(PNG));
  }
  assert.ok(captured);
  assert.equal(captured.url, "https://cli-chat-proxy.grok.com/v1/images/generations");
  assert.equal(captured.init.method, "POST");
  assert.equal(captured.init.redirect, "manual");
  const headers = captured.init.headers as Record<string, string>;
  assert.equal(headers.authorization, `Bearer ${ACCESS_TOKEN}`);
  assert.equal(headers.authorization.includes("official-api-key"), false);
  assert.equal(headers["x-xai-token-auth"], "xai-grok-cli");
  assert.equal(headers["x-grok-client-identifier"], "grok-shell");
  assert.equal(headers["x-grok-model-override"], "grok-imagine-image-quality");
  const body = JSON.parse(String(captured.init.body)) as Record<string, unknown>;
  assert.equal(body.model, "grok-imagine-image-quality");
  assert.equal(body.aspect_ratio, "3:4");
  assert.equal(body.resolution, "2k");
  assert.equal(body.response_format, "b64_json");
  assert.equal(body.n, 1);
  assert.equal(body.size, undefined);
  assert.equal(body.image, undefined);
  assert.equal(body.images, undefined);
  assert.match(String(body.prompt), /必须规避：文字水印/);
  assert.equal(JSON.stringify(body).includes(ACCESS_TOKEN), false);
  assert.equal(JSON.stringify(body).includes(REFRESH_TOKEN), false);
  assert.equal(JSON.stringify(body).includes("official-api-key"), false);
});

test("单张面部锚点走 images/edits 的 image data URI，多张走 images，且不重复打包说明", async () => {
  const face = referenceFile("face.png");
  const outfit = referenceFile("outfit.png");
  let single: Captured | undefined;
  const one = await grokCliImageAdapter.run!(
    context(jsonResponse(imageResult()), { onRequest: (value) => { single = value; } }),
    { prompt: "资产候选", referenceImages: [{ role: "identity-face", title: "林夏", path: face }] },
  );
  assert.equal(one.ok, true);
  if (one.ok) assert.equal(one.meta?.referenceCount, 1);
  const singleBody = JSON.parse(String(single?.init.body)) as { prompt: string; image?: { url: string }; images?: unknown };
  assert.equal(single?.url, "https://cli-chat-proxy.grok.com/v1/images/edits");
  assert.match(singleBody.prompt, /1\. identity-face「林夏」/);
  assert.equal(singleBody.images, undefined);
  assert.equal(singleBody.image?.url.startsWith("data:image/png;base64,"), true);
  assert.equal(singleBody.image?.url.includes(PNG_BASE64), true);

  let multi: Captured | undefined;
  const two = await grokCliImageAdapter.run!(
    context(jsonResponse(imageResult()), { onRequest: (value) => { multi = value; } }),
    {
      prompt: "【实际参考图片映射（已拼版）】\n按映射作画",
      referenceImages: [
        { role: "identity-face", title: "林夏", path: face },
        { role: "stage-outfit", title: "林夏", path: outfit },
      ],
    },
  );
  assert.equal(two.ok, true);
  const multiBody = JSON.parse(String(multi?.init.body)) as { prompt: string; image?: unknown; images?: { url: string }[] };
  assert.equal(multiBody.prompt.includes("参考图按下列顺序"), false);
  assert.match(multiBody.prompt, /实际参考图片映射/);
  assert.equal(multiBody.image, undefined);
  assert.equal(multiBody.images?.length, 2);
});

test("结果 URL 只从 x.ai / grok.com 下载，且下载请求不附带 OAuth 令牌", async () => {
  const calls: Captured[] = [];
  const saved = await grokCliImageAdapter.run!(
    context((captured) => {
      if (captured.url === "https://imgen.x.ai/out.jpeg") {
        return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      return jsonResponse({ data: [{ url: "https://imgen.x.ai/out.jpeg" }] });
    }, { onRequest: (value) => calls.push(value) }),
    { prompt: "红色圆" },
  );
  assert.equal(saved.ok, true);
  assert.equal(calls.length, 2);
  assert.equal((calls[0]?.init.headers as Record<string, string>).authorization, `Bearer ${ACCESS_TOKEN}`);
  assert.equal((calls[1]?.init.headers as Record<string, string> | undefined)?.authorization, undefined);
  assert.equal(calls[1]?.url, "https://imgen.x.ai/out.jpeg");

  const leaked: string[] = [];
  const redirected = await grokCliImageAdapter.run!(
    context((captured) => {
      leaked.push(captured.url);
      if (captured.url.endsWith("/images/generations")) {
        return jsonResponse({ data: [{ url: "https://imgen.x.ai/jump" }] });
      }
      return new Response(null, { status: 302, headers: { location: "https://evil.example/steal.jpg" } });
    }),
    { prompt: "红色圆" },
  );
  assert.equal(redirected.ok, false);
  if (!redirected.ok) assert.equal(redirected.error.code, "GROK_CLI_IMAGE_HOST_REJECTED");
  assert.equal(leaked.some((url) => url.includes("evil.example")), false);
});

test("超过参考图上限或单张过大时不发出令牌", async () => {
  let calls = 0;
  const tooMany = await grokCliImageAdapter.run!(
    context(jsonResponse(imageResult()), { onRequest: () => { calls += 1; } }),
    {
      prompt: "太多脸",
      referenceImages: Array.from({ length: 6 }, (_, index) => ({
        role: "identity-face",
        url: `https://imgen.x.ai/${index}.png`,
      })),
    },
  );
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.equal(tooMany.error.code, "REFERENCE_LIMIT");

  const huge = referenceFile("huge.png");
  const tooLarge = await grokCliImageAdapter.run!(
    context(jsonResponse(imageResult()), {
      config: { maxReferenceBytes: 8 },
      onRequest: () => { calls += 1; },
    }),
    { prompt: "太大", referenceImages: [{ role: "identity-face", path: huge }] },
  );
  assert.equal(tooLarge.ok, false);
  if (!tooLarge.ok) assert.equal(tooLarge.error.code, "REFERENCE_TOO_LARGE");
  assert.equal(calls, 0);
});

test("401 时用同一 oauth.json 强制刷新一次，非允许主机在发出令牌前被拒绝", async () => {
  const retryCalls: Captured[] = [];
  let responses = 0;
  const retry = await grokCliImageAdapter.run!(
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
      return jsonResponse(imageResult());
    }, { onRequest: (value) => retryCalls.push(value) }),
    { prompt: "红色圆" },
  );
  assert.equal(retry.ok, true);
  const posts = retryCalls.filter((call) => call.url.endsWith("/images/generations"));
  assert.equal(posts.length, 2);
  assert.equal((posts[1]?.init.headers as Record<string, string>).authorization, "Bearer access-token-after-401");
  assert.equal(retryCalls.filter((call) => call.url === GROK_CLI_TOKEN_URL).length, 1);

  let blockedCalls = 0;
  const blocked = await grokCliImageAdapter.run!(
    context(jsonResponse(imageResult()), {
      config: { baseUrl: "https://example.com/v1" },
      onRequest: () => { blockedCalls += 1; },
    }),
    { prompt: "红色圆" },
  );
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.error.code, "GROK_CLI_HOST_REJECTED");
  assert.equal(blockedCalls, 0);
});

test("显式 tokenDir 缺失时不会去读别的令牌库", async () => {
  const missing = await grokCliImageAdapter.run!(
    context(jsonResponse(imageResult()), { config: { tokenDir: join(directory, "missing-login") } }),
    { prompt: "红色圆" },
  );
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.error.code, "GROK_CLI_NOT_LOGGED_IN");
});

test("种子组合默认停用，启用后仍不取代 Codex 自动选型，DeepSeek 模式可以点名", async () => {
  const previousImage = process.env.IMAGE2_API_KEY;
  delete process.env.IMAGE2_API_KEY;
  try {
    const { getAdapter } = await import("./index.ts");
    const { DEFAULT_PROFILES, seedProfilesIfEmpty } = await import("../seed.ts");
    const { resolveProfile, upsertProfile } = await import("../registry.ts");
    const { workflowProfileForMode } = await import("../../workflow/automation-mode.ts");
    const { profileReferenceLimit } = await import("../../shots/reference-packer.ts");
    assert.equal(getAdapter("grok-cli-image")?.id, "grok-cli-image");
    assert.equal(getAdapter("grok-cli-image")?.referenceDelivery, "inline-base64");
    assert.equal(getAdapter("grok-cli")?.capability, "text");
    assert.equal(getAdapter("codex-image-agent")?.capability, "image");

    const image = DEFAULT_PROFILES.find((item) => item.id === "image-grok-cli");
    const text = DEFAULT_PROFILES.find((item) => item.id === "text-grok-cli");
    const codex = DEFAULT_PROFILES.find((item) => item.id === "image-codex-local");
    assert.ok(image && text && codex);
    assert.equal(image.adapter, "grok-cli-image");
    assert.equal(image.enabled, false);
    assert.equal(image.secretRef, undefined);
    assert.equal(image.priority, 50);
    assert.equal(image.config.model, "grok-imagine-image");
    assert.equal(image.config.baseUrl, "https://cli-chat-proxy.grok.com/v1");
    assert.equal(image.config.generationPath, "/images/generations");
    assert.equal(image.config.editPath, "/images/edits");
    assert.equal(image.features.maxReferences, 5);
    assert.equal(text.adapter, "grok-cli");
    assert.equal(text.enabled, false);
    assert.equal(text.config.responsesPath, "/responses");
    assert.equal(codex.adapter, "codex-image-agent");
    assert.equal(codex.enabled, true);
    assert.equal(codex.priority, 30);
    assert.equal(AUTOMATION_MODE_DEFAULTS.codex["kernel.engine.asset-candidate.image"], "image-codex-local");
    assert.equal(AUTOMATION_MODE_DEFAULTS.codex["kernel.engine.keyframe.image"], "image-codex-local");
    assert.equal(AUTOMATION_MODE_DEFAULTS.codex["kernel.engine.pipeline.image"], "image-codex-local");
    assert.equal(AUTOMATION_MODE_DEFAULTS.deepseek["kernel.engine.pipeline.image"], "image-image2");
    assert.equal(modeAllowsAdapter("deepseek", "image", "grok-cli-image"), true);
    assert.equal(modeAllowsAdapter("deepseek", "text", "grok-cli"), true);
    assert.equal(modeAllowsAdapter("codex", "image", "grok-cli-image"), false);
    assert.equal(modeAllowsAdapter("codex", "image", "codex-image-agent"), true);

    seedProfilesIfEmpty();
    const seeded = (await import("../registry.ts")).getProfile("image-grok-cli");
    assert.ok(seeded);
    assert.equal(profileReferenceLimit(seeded), 5);
    const disabled = resolveProfile({ capability: "image", profileId: "image-grok-cli" });
    assert.equal(disabled.ok, false);
    if (!disabled.ok) assert.equal(disabled.error.code, "PROFILE_DISABLED");

    upsertProfile({ ...seeded, enabled: true });
    const unlogged = resolveProfile({ capability: "image", profileId: "image-grok-cli" });
    assert.equal(unlogged.ok, false);
    if (!unlogged.ok) assert.equal(unlogged.error.code, "PROFILE_NOT_CONFIGURED");
    const stillCodex = resolveProfile({ capability: "image" });
    assert.equal(stillCodex.ok, true);
    if (stillCodex.ok) assert.equal(stillCodex.profile.id, "image-codex-local");

    writeToken(join(directory, "grok-cli"));
    const named = resolveProfile({ capability: "image", profileId: "image-grok-cli" });
    assert.equal(named.ok, true);
    if (named.ok) {
      assert.equal(named.profile.adapter, "grok-cli-image");
      assert.equal(named.profile.config.model, "grok-imagine-image");
    }
    const auto = resolveProfile({ capability: "image" });
    assert.equal(auto.ok, true);
    if (auto.ok) assert.equal(auto.profile.id, "image-codex-local");

    assert.equal(workflowProfileForMode({
      mode: "deepseek",
      key: "kernel.engine.asset-candidate.image",
      capability: "image",
      requestedProfileId: "image-grok-cli",
    }), "image-grok-cli");
    assert.equal(workflowProfileForMode({
      mode: "deepseek",
      key: "kernel.engine.keyframe.image",
      capability: "image",
      requestedProfileId: "image-grok-cli",
    }), "image-grok-cli");
    assert.equal(workflowProfileForMode({
      mode: "deepseek",
      key: "kernel.engine.pipeline.image",
      capability: "image",
    }), "image-image2");
    assert.equal(workflowProfileForMode({
      mode: "codex",
      key: "kernel.engine.pipeline.image",
      capability: "image",
      requestedProfileId: "image-grok-cli",
    }), "image-codex-local");

    let captured: Captured | undefined;
    const viaDefaultStore = await grokCliImageAdapter.run!(
      context(jsonResponse(imageResult()), {
        tokenDir: null,
        onRequest: (value) => { captured = value; },
      }),
      { prompt: "红色圆" },
    );
    assert.equal(viaDefaultStore.ok, true);
    assert.equal((captured?.init.headers as Record<string, string>).authorization, `Bearer ${ACCESS_TOKEN}`);
  } finally {
    if (previousImage === undefined) delete process.env.IMAGE2_API_KEY;
    else process.env.IMAGE2_API_KEY = previousImage;
  }
});
