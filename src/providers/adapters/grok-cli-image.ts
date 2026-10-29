import { readFile } from "node:fs/promises";
import type {
  AdapterContext,
  AdapterFail,
  AdapterResult,
  ProviderAdapter,
  SyncOutput,
  WorkerRequest,
} from "../types.ts";
import {
  GROK_CLI_DEFAULT_BASE_URL,
  GROK_CLI_DEFAULT_CLIENT_VERSION,
  GrokCliOAuthError,
  assertGrokTokenDestination,
  formatErrorCauseChain,
  grokCliCredentialProblem,
  grokCliFetch,
  grokCliIdentityHeaders,
  grokCliStoreDir,
  resolveGrokCliAccessToken,
} from "../grok-cli-oauth.ts";
import {
  assetPath,
  cfg,
  cfgNumber,
  extensionForMime,
  imageSize,
  joinUrl,
  mimeForPath,
  saveBytes,
  sha256Hex,
} from "./shared.ts";

/**
 * 个人本机 Grok CLI 生图适配器。
 *
 * 与文本适配器 grok-cli 共用 KERNEL_DATA_DIR/grok-cli/oauth.json，不读取 XAI_API_KEY。
 * 文生图走 POST {baseUrl}/images/generations；带参考图（面部锚点、资产候选、关键帧）
 * 走 POST {baseUrl}/images/edits。请求是 xAI Imagine 的 JSON：aspect_ratio、resolution，
 * 参考图以 image / images 的 data URI 内联。这不是 OpenAI 的 size + multipart，
 * 也不是 /responses 里的 image_generation 工具。
 * cli-chat-proxy 用同一份订阅令牌提供这两条图像路径，用量记在操作者自己的 Grok 订阅上。
 */
const DEFAULT_MODEL = "grok-imagine-image";
const API_REFERENCE_CAP = 5;
const DEFAULT_REFERENCE_BYTES = 8 * 1024 * 1024;

type ImageObject = {
  b64_json?: string;
  url?: string;
  mime_type?: string;
  revised_prompt?: string;
};

type ImagesBody = {
  data?: ImageObject[];
  error?: { message?: string; code?: string } | string;
  usage?: unknown;
};

type ImagePayload = { type: "image_url"; url: string };

type PreparedReference = {
  role: string;
  title?: string;
  payload: ImagePayload;
};

async function run(ctx: AdapterContext, request: WorkerRequest): Promise<AdapterResult<SyncOutput>> {
  const baseUrl = cfg(ctx.profile, "baseUrl", GROK_CLI_DEFAULT_BASE_URL);
  const model = cfg(ctx.profile, "model", DEFAULT_MODEL);
  const references = request.referenceImages ?? [];
  const limit = referenceLimit(ctx.profile);
  const path = references.length
    ? cfg(ctx.profile, "editPath", "/images/edits")
    : cfg(ctx.profile, "generationPath", "/images/generations");
  const url = joinUrl(baseUrl, path);
  try {
    assertGrokTokenDestination(url);
  } catch (error) {
    return fromOAuthError(error);
  }
  if (!model) {
    return { ok: false, error: { code: "CONFIG_INVALID", message: "生图组合缺少 config.model" } };
  }
  const resolution = resolutionOf(ctx.profile);
  if (!resolution) {
    return { ok: false, error: { code: "CONFIG_INVALID", message: "config.resolution 只能是 1k 或 2k" } };
  }
  if (references.length > limit) {
    return {
      ok: false,
      error: {
        code: "REFERENCE_LIMIT",
        message: `Grok CLI 生图一次最多接收 ${limit} 张参考图，本次有 ${references.length} 张。`
          + "请把组合的 maxReferences 保持在 5，让任务在提交前按人物与资产拼版；本适配器不会静默丢掉面部锚点。",
      },
    };
  }

  const prepared = await prepareReferences(ctx, references);
  if (!prepared.ok) return prepared;
  const prompt = generationPrompt(request, prepared.output);
  if (!prompt) {
    return { ok: false, error: { code: "EMPTY_PROMPT", message: "生图提示词为空" } };
  }

  const body: Record<string, unknown> = {
    model,
    prompt,
    n: 1,
    resolution,
    response_format: responseFormat(ctx.profile),
  };
  const aspectRatio = aspectOf(ctx.profile, request.options);
  if (aspectRatio) body.aspect_ratio = aspectRatio;
  const quality = qualityOf(ctx.profile);
  if (quality) body.quality = quality;
  if (prepared.output.length === 1) body.image = prepared.output[0].payload;
  else if (prepared.output.length > 1) body.images = prepared.output.map((item) => item.payload);

  const storeDir = grokCliStoreDir(ctx.profile.config);
  const post = (accessToken: string) => grokCliFetch(ctx.fetch, url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${accessToken}`,
      ...grokCliIdentityHeaders({
        clientVersion: cfg(ctx.profile, "clientVersion", GROK_CLI_DEFAULT_CLIENT_VERSION),
        userAgent: cfg(ctx.profile, "userAgent", ""),
        model,
      }),
    },
    body: JSON.stringify(body),
    signal: ctx.signal,
  });

  let token: string;
  let response: Response;
  try {
    token = await resolveGrokCliAccessToken({ fetch: ctx.fetch, signal: ctx.signal, storeDir });
    response = await post(token);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      token = await resolveGrokCliAccessToken({ fetch: ctx.fetch, signal: ctx.signal, storeDir, force: true });
      response = await post(token);
    }
  } catch (error) {
    return fromTransportError(error);
  }
  return readImageResponse(ctx, response, token, {
    model,
    resolution,
    aspectRatio: aspectRatio ?? null,
    referenceCount: prepared.output.length,
    endpoint: path,
  });
}

function referenceLimit(profile: AdapterContext["profile"]): number {
  const fromFeatures = Number(profile.features.maxReferences);
  const fallback = Number.isFinite(fromFeatures) && fromFeatures > 0 ? fromFeatures : API_REFERENCE_CAP;
  const configured = Math.floor(cfgNumber(profile, "maxReferences", fallback));
  const positive = Number.isFinite(configured) && configured > 0 ? configured : API_REFERENCE_CAP;
  return Math.min(API_REFERENCE_CAP, positive);
}

function resolutionOf(profile: AdapterContext["profile"]): "1k" | "2k" | null {
  const raw = cfg(profile, "resolution", "1k").toLowerCase();
  if (raw === "1k" || raw === "2k") return raw;
  return null;
}

function responseFormat(profile: AdapterContext["profile"]): "b64_json" | "url" {
  return cfg(profile, "responseFormat", "b64_json") === "url" ? "url" : "b64_json";
}

function qualityOf(profile: AdapterContext["profile"]): string {
  const raw = cfg(profile, "quality", "").toLowerCase();
  return raw === "low" || raw === "medium" || raw === "high" || raw === "auto" ? raw : "";
}

function aspectOf(profile: AdapterContext["profile"], options: WorkerRequest["options"]): string | undefined {
  const requested = typeof options?.aspectRatio === "string" ? options.aspectRatio.trim() : "";
  const raw = requested || cfg(profile, "aspectRatio", "");
  if (!raw || raw === "auto") return raw || undefined;
  return /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(raw) ? raw : undefined;
}

function generationPrompt(request: WorkerRequest, references: PreparedReference[]): string {
  const lines: string[] = [];
  if (references.length && !request.prompt.includes("实际参考")) {
    lines.push("参考图按下列顺序附在本次请求中。保持对应人物的面部身份、服装与道具外观，不要把参考图拼进成品。");
    references.forEach((reference, index) => {
      const title = reference.title ? `「${reference.title}」` : "";
      lines.push(`${index + 1}. ${reference.role}${title}`);
    });
    lines.push("");
  }
  lines.push(request.prompt.trim());
  const negative = request.negativePrompt?.trim() ?? "";
  if (negative && !request.prompt.includes(negative)) lines.push("", `必须规避：${negative}`);
  return lines.join("\n").trim();
}

async function prepareReferences(
  ctx: AdapterContext,
  references: NonNullable<WorkerRequest["referenceImages"]>,
): Promise<AdapterResult<PreparedReference[]>> {
  const maxBytes = Math.max(1, Math.floor(cfgNumber(ctx.profile, "maxReferenceBytes", DEFAULT_REFERENCE_BYTES)));
  const prepared: PreparedReference[] = [];
  for (const [index, reference] of references.entries()) {
    const label = reference.title || reference.role || `参考图 ${index + 1}`;
    if (reference.path) {
      let bytes: Uint8Array;
      try {
        bytes = await readFile(reference.path);
      } catch (error) {
        return {
          ok: false,
          error: {
            code: "REFERENCE_READ_FAILED",
            message: `参考图 ${index + 1} 无法读取（${label}）：${String(error).slice(0, 300)}`,
          },
        };
      }
      if (!bytes.byteLength) {
        return { ok: false, error: { code: "REFERENCE_READ_FAILED", message: `参考图 ${index + 1} 是空文件（${label}）` } };
      }
      if (bytes.byteLength > maxBytes) {
        return {
          ok: false,
          error: {
            code: "REFERENCE_TOO_LARGE",
            message: `参考图 ${index + 1} 有 ${bytes.byteLength} 字节，超过 ${maxBytes} 字节上限（${label}）。`,
          },
        };
      }
      const mime = mimeForPath(reference.path, "image/png");
      prepared.push({
        role: reference.role,
        title: reference.title,
        payload: { type: "image_url", url: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` },
      });
      continue;
    }
    const remote = reference.url?.trim() ?? "";
    if (!usableRemoteImageUrl(remote)) {
      return {
        ok: false,
        error: {
          code: "REFERENCE_FILE_REQUIRED",
          message: `参考图 ${index + 1}（${label}）没有可用的本地文件。此通路把图片字节内联进 JSON，不会上传到公网图床。`,
        },
      };
    }
    prepared.push({
      role: reference.role,
      title: reference.title,
      payload: { type: "image_url", url: remote },
    });
  }
  return { ok: true, output: prepared };
}

function usableRemoteImageUrl(raw: string): boolean {
  if (raw.startsWith("data:image/")) return true;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function readImageResponse(
  ctx: AdapterContext,
  response: Response,
  accessToken: string,
  meta: { model: string; resolution: string; aspectRatio: string | null; referenceCount: number; endpoint: string },
): Promise<AdapterResult<SyncOutput>> {
  const text = redactSecrets(await response.text(), [accessToken]);
  if (!response.ok) {
    return {
      ok: false,
      error: {
        code: `HTTP_${response.status}`,
        message: text || `供应商返回 ${response.status}`,
        retryable: response.status === 429 || response.status >= 500,
      },
    };
  }
  let parsed: ImagesBody;
  try {
    parsed = JSON.parse(text) as ImagesBody;
  } catch {
    return { ok: false, error: { code: "INVALID_JSON", message: "供应商返回的不是合法 JSON" } };
  }
  if (parsed.error) {
    const message = typeof parsed.error === "string" ? parsed.error : parsed.error.message || parsed.error.code || "供应商返回错误";
    return { ok: false, error: { code: "UPSTREAM_ERROR", message: message.slice(0, 600) } };
  }
  const first = parsed.data?.[0];
  if (!first) return { ok: false, error: { code: "EMPTY_RESULT", message: "供应商没有返回图片数据" } };

  let bytes: Uint8Array;
  let mime = first.mime_type?.split(";")[0]?.trim() || "";
  if (first.b64_json) {
    bytes = decodeBase64Image(first.b64_json);
    if (!mime) mime = sniffMime(bytes);
  } else if (first.url) {
    const downloaded = await downloadImage(ctx, first.url, mime);
    if (!downloaded.ok) return downloaded;
    bytes = downloaded.output.bytes;
    mime = downloaded.output.mime || mime;
  } else {
    return { ok: false, error: { code: "EMPTY_RESULT", message: "返回里既没有 b64_json 也没有 url" } };
  }
  if (!bytes.byteLength) return { ok: false, error: { code: "EMPTY_RESULT", message: "供应商返回了空图片" } };

  const ext = extensionForBytes(bytes, mime);
  const path = saveBytes(assetPath(ctx.dataDir, ctx.profile.id, ext), bytes);
  const dims = imageSize(bytes);
  ctx.log("Grok CLI 图片已落盘", { path, bytes: bytes.byteLength, references: meta.referenceCount });
  return {
    ok: true,
    output: {
      kind: "file",
      path,
      mime: mimeForPath(path, mime || "image/png"),
      bytes: bytes.byteLength,
      width: dims?.width,
      height: dims?.height,
      raw: { revisedPrompt: first.revised_prompt ?? null, endpoint: meta.endpoint },
    },
    meta: {
      model: meta.model,
      resolution: meta.resolution,
      aspectRatio: meta.aspectRatio,
      referenceCount: meta.referenceCount,
      endpoint: meta.endpoint,
      generatedBy: "grok-cli-image",
      usage: parsed.usage ?? null,
      sha256: sha256Hex(bytes),
    },
  };
}

function decodeBase64Image(value: string): Uint8Array {
  const trimmed = value.trim();
  const payload = trimmed.startsWith("data:") ? trimmed.slice(trimmed.indexOf(",") + 1) : trimmed;
  return new Uint8Array(Buffer.from(payload, "base64"));
}

function sniffMime(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) return "image/webp";
  return "image/png";
}

function extensionForBytes(bytes: Uint8Array, mime: string): string {
  const normalized = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized) {
    const fromMime = extensionForMime(normalized, "");
    if (fromMime) return fromMime;
  }
  const sniffed = sniffMime(bytes);
  return extensionForMime(sniffed, ".png");
}

async function downloadImage(
  ctx: AdapterContext,
  rawUrl: string,
  hintedMime: string,
): Promise<AdapterResult<{ bytes: Uint8Array; mime: string }>> {
  let current = rawUrl;
  for (let hop = 0; hop < 4; hop += 1) {
    let response: Response;
    try {
      assertImageDownloadUrl(current);
      response = await grokCliFetch(ctx.fetch, current, {
        headers: { accept: "image/*,application/octet-stream" },
        signal: ctx.signal,
      });
    } catch (error) {
      return fromTransportError(error);
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        return { ok: false, error: { code: `HTTP_${response.status}`, message: "生图结果重定向缺少 Location" } };
      }
      try {
        current = new URL(location, current).href;
      } catch {
        return { ok: false, error: { code: "GROK_CLI_IMAGE_HOST_REJECTED", message: "生图结果重定向地址无法解析" } };
      }
      continue;
    }
    const headerMime = (response.headers.get("content-type") ?? "").split(";")[0].trim();
    if (!response.ok) {
      const detail = redactSecrets(await response.text(), []).slice(0, 400);
      return {
        ok: false,
        error: {
          code: `HTTP_${response.status}`,
          message: detail || `图片下载失败 ${response.status}`,
          retryable: response.status === 429 || response.status >= 500,
        },
      };
    }
    if (/^(text\/html|application\/json)/i.test(headerMime)) {
      return { ok: false, error: { code: "DOWNLOAD_FAILED", message: `生图结果不是图片（${headerMime}）`, retryable: true } };
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.byteLength) return { ok: false, error: { code: "DOWNLOAD_FAILED", message: "生图结果为空", retryable: true } };
    const mime = headerMime || hintedMime || sniffMime(bytes);
    return { ok: true, output: { bytes, mime } };
  }
  return { ok: false, error: { code: "GROK_CLI_IMAGE_HOST_REJECTED", message: "生图结果重定向次数过多，已停止跟随" } };
}

function assertImageDownloadUrl(rawUrl: string): void {
  try {
    assertGrokTokenDestination(rawUrl);
  } catch (error) {
    if (error instanceof GrokCliOAuthError) {
      throw new GrokCliOAuthError(
        "GROK_CLI_IMAGE_HOST_REJECTED",
        "订阅生图结果只从 https://*.x.ai 或 https://*.grok.com 下载，不会跟随到其它主机，也不会附带 OAuth 令牌。",
      );
    }
    throw error;
  }
}

function redactSecrets(text: string, secrets: string[]): string {
  let output = text;
  for (const secret of secrets) {
    if (secret.length >= 8) output = output.split(secret).join("[redacted]");
  }
  return output.slice(0, 600);
}

function fromTransportError(error: unknown): AdapterFail {
  if (error instanceof GrokCliOAuthError) return fromOAuthError(error);
  if (error instanceof Error && error.name === "AbortError") {
    return {
      ok: false,
      error: {
        code: "REQUEST_TIMEOUT",
        message: "生图请求超过本地等待时限，已被中止。可在供应商组合里调大 timeoutMs。",
        retryable: true,
      },
    };
  }
  return { ok: false, error: { code: "NETWORK_ERROR", message: formatErrorCauseChain(error).slice(0, 600), retryable: true } };
}

function fromOAuthError(error: unknown): AdapterFail {
  if (error instanceof GrokCliOAuthError) {
    return { ok: false, error: { code: error.code, message: error.message, retryable: error.retryable } };
  }
  return { ok: false, error: { code: "GROK_CLI_LOGIN_FAILED", message: String(error), retryable: true } };
}

export const grokCliImageAdapter: ProviderAdapter = {
  id: "grok-cli-image",
  label: "Grok CLI 生图（个人订阅 · 实验）",
  capability: "image",
  execution: "sync",
  referenceDelivery: "inline-base64",
  validate(profile) {
    const missing: string[] = [];
    const baseUrl = cfg(profile, "baseUrl", GROK_CLI_DEFAULT_BASE_URL);
    if (!baseUrl) missing.push("config.baseUrl");
    else {
      try {
        assertGrokTokenDestination(baseUrl);
      } catch {
        missing.push("config.baseUrl 必须是 https://*.x.ai 或 https://*.grok.com");
      }
    }
    if (!cfg(profile, "model", DEFAULT_MODEL)) missing.push("config.model");
    const resolution = cfg(profile, "resolution", "1k").toLowerCase();
    if (resolution !== "1k" && resolution !== "2k") missing.push("config.resolution 只能是 1k 或 2k");
    const format = cfg(profile, "responseFormat", "b64_json");
    if (format !== "b64_json" && format !== "url") missing.push("config.responseFormat 只能是 b64_json 或 url");
    const maxReferences = Number(profile.config.maxReferences ?? profile.features.maxReferences ?? API_REFERENCE_CAP);
    if (!Number.isFinite(maxReferences) || maxReferences < 1 || maxReferences > API_REFERENCE_CAP) {
      missing.push(`config.maxReferences 必须是 1 到 ${API_REFERENCE_CAP} 的整数`);
    }
    const problem = grokCliCredentialProblem(grokCliStoreDir(profile.config));
    if (problem) missing.push(problem);
    return missing;
  },
  estimate(profile) {
    return { micros: profile.pricing?.microsPerUnit ?? 0, unit: profile.pricing?.unit ?? "image" };
  },
  modelSuggestions: ["grok-imagine-image", "grok-imagine-image-2.0", "grok-imagine-image-quality"],
  async testConnection(ctx) {
    const baseUrl = cfg(ctx.profile, "baseUrl", GROK_CLI_DEFAULT_BASE_URL);
    const storeDir = grokCliStoreDir(ctx.profile.config);
    const url = joinUrl(baseUrl, cfg(ctx.profile, "modelsPath", "/models"));
    try {
      assertGrokTokenDestination(url);
    } catch (error) {
      return fromOAuthError(error);
    }
    const problem = grokCliCredentialProblem(storeDir);
    if (problem) return { ok: false, error: { code: "GROK_CLI_NOT_LOGGED_IN", message: problem } };
    let token: string;
    try {
      token = await resolveGrokCliAccessToken({ fetch: ctx.fetch, signal: ctx.signal, storeDir });
    } catch (error) {
      return fromOAuthError(error);
    }
    let response: Response;
    try {
      response = await grokCliFetch(ctx.fetch, url, {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          ...grokCliIdentityHeaders({
            clientVersion: cfg(ctx.profile, "clientVersion", GROK_CLI_DEFAULT_CLIENT_VERSION),
            userAgent: cfg(ctx.profile, "userAgent", ""),
          }),
        },
        signal: ctx.signal,
      });
    } catch (error) {
      return fromTransportError(error);
    }
    const text = redactSecrets(await response.text(), [token]);
    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: { code: "AUTH_FAILED", message: "订阅登录被拒绝。请重新运行 npm run grok:login" } };
    }
    if (response.status === 404 || response.status === 405) {
      return { ok: true, output: { models: [], note: "地址可达，但 CLI 代理不提供模型列表；图像模型请手动填写 grok-imagine-image" } };
    }
    if (!response.ok) {
      return { ok: false, error: { code: `HTTP_${response.status}`, message: text.slice(0, 400) || `供应商返回 ${response.status}` } };
    }
    let parsed: { data?: { id?: string }[] };
    try {
      parsed = JSON.parse(text) as { data?: { id?: string }[] };
    } catch {
      return { ok: false, error: { code: "INVALID_JSON", message: "模型列表不是合法 JSON" } };
    }
    const models = (parsed.data ?? [])
      .map((row) => row.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    return { ok: true, output: { models, note: models.length ? undefined : "连接正常，但返回的模型列表为空，请手动填写图像模型" } };
  },
  configFields: [
    { key: "baseUrl", label: "接入地址", placeholder: GROK_CLI_DEFAULT_BASE_URL, help: "与文本 CLI 相同的订阅代理。保持 https://cli-chat-proxy.grok.com/v1 才会消耗订阅额度；改成 api.x.ai 会走按量 API，OAuth 账号通常会被拒绝" },
    { key: "generationPath", label: "文生图路径", placeholder: "/images/generations" },
    { key: "editPath", label: "参考图生图路径", placeholder: "/images/edits", help: "有参考图时使用。JSON 的 image/images，不是 multipart" },
    { key: "modelsPath", label: "模型列表路径", placeholder: "/models", help: "测试连接只读，不生图" },
    { key: "model", label: "模型", placeholder: DEFAULT_MODEL, help: "订阅代理上验证过的默认为 grok-imagine-image。也可试 grok-imagine-image-2.0 或 grok-imagine-image-quality" },
    { key: "resolution", label: "分辨率", placeholder: "1k", help: "1k 或 2k。不使用 OpenAI 的 size" },
    { key: "aspectRatio", label: "默认比例", placeholder: "3:4", help: "任务自带 aspectRatio 时优先用任务的。留空则由模型选择" },
    { key: "responseFormat", label: "返回格式", placeholder: "b64_json", help: "b64_json 或 url。代理若仍返回 imgen.x.ai 链接，会在本机经同一代理下载，不附带令牌" },
    { key: "quality", label: "质量", placeholder: "medium", help: "留空不传。可选 low、medium、high、auto" },
    { key: "maxReferences", label: "参考图上限", kind: "number", help: "xAI 多参考图最多 5 张。任务执行前会按这个上限拼版，避免丢掉面部锚点" },
    { key: "maxReferenceBytes", label: "单张参考图字节上限", kind: "number", help: "默认 8388608。超过则拒绝，不把超大 data URI 发给代理" },
    { key: "clientVersion", label: "CLI 版本号", placeholder: GROK_CLI_DEFAULT_CLIENT_VERSION },
    { key: "userAgent", label: "User-Agent", placeholder: "grok-shell/1.0.46" },
    { key: "timeoutMs", label: "等待超时（毫秒）", kind: "number", help: "建议至少 600000。种子为 1200000" },
  ],
  run,
};
