import type {
  AdapterContext,
  AdapterResult,
  ProviderAdapter,
  SyncOutput,
  WorkerRequest,
} from "../types.ts";
import { ASSET_DIR } from "../../db.ts";
import { assetPath, cfg, imageSize, joinUrl, mimeForPath, saveBytes, sha256Hex } from "./shared.ts";

/**
 * gpt-image-2（GPTsAPI 中转）
 *
 * 接入方式与 OpenAI 官方形状完全不同，因此单独成适配器：
 *
 *   提交  POST {baseUrl}/api/v3/openai/{model}/text-to-image
 *         或 POST …/image-edit（需公网可访问的图片 URL 数组 input_urls）
 *         → 返回 data.id 作为任务 id
 *   轮询  GET  {baseUrl}/api/v3/predictions/{id}/result
 *         → data.status = completed 时 data.outputs[] 是图片地址
 *
 * 参数用 aspect_ratio + resolution（1K/2K/4K），没有 size。
 * 注意：官方 OpenAI 的 /v1/images/generations 走的是另一个适配器；
 * 用错适配器会得到 "model … does not support this API (call_methods must include images)"。
 */
const DEFAULT_BASE = "https://api.gptsapi.net";

function headers(ctx: AdapterContext) {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${ctx.secret ?? ""}`,
  };
}

function fill(template: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, v), template);
}

function describeFetchError(error: unknown): string {
  const cause = (error as { cause?: { code?: string; message?: string; errno?: string } } | undefined)?.cause;
  const detail = cause?.code ?? cause?.errno ?? cause?.message;
  return detail ? `${String(error)}（${detail}）` : String(error);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function fetchWithRetry(
  ctx: AdapterContext,
  url: string,
  init: RequestInit,
  options: { attempts?: number; retryStatuses?: number[] } = {},
): Promise<Response> {
  const attempts = options.attempts ?? 3;
  const retryStatuses = new Set(options.retryStatuses ?? [429, 502, 503, 504]);
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await ctx.fetch(url, { ...init, signal: ctx.signal });
      if (attempt < attempts && retryStatuses.has(response.status)) {
        await new Promise((resolve) => setTimeout(resolve, 700 * attempt));
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (isAbortError(error) || attempt >= attempts) break;
      await new Promise((resolve) => setTimeout(resolve, 700 * attempt));
    }
  }
  throw lastError;
}

/**
 * 本供应商只接受 auto / 1:1 / 9:16 / 16:9 / 4:3 / 3:4。
 * 我们内部用的是更通用的比例（2:3、3:2），需要在这里换算——
 * 否则会被静默降级成 auto，画幅就不可控了。
 */
const ASPECT_ALIASES: Record<string, string> = {
  "2:3": "3:4",   // 略窄的竖图 → 最近的受支持竖幅
  "3:2": "16:9",  // 略宽的横图 → 最近的受支持横幅
  "1.85:1": "16:9",
  "2.39:1": "16:9",
};

function normalizeAspect(value: unknown, fallback: string): string {
  const raw = String(value ?? "").trim();
  const allowed = ["auto", "1:1", "9:16", "16:9", "4:3", "3:4"];
  if (allowed.includes(raw)) return raw;
  if (ASPECT_ALIASES[raw]) return ASPECT_ALIASES[raw];
  return fallback;
}

function normalizeResolution(value: unknown, fallback: string): string {
  const raw = String(value ?? "").trim().toUpperCase();
  return ["1K", "2K", "4K"].includes(raw) ? raw : fallback;
}

/**
 * 免费连通性探测：拿一个不存在的任务 id 去查结果。
 * 401/403 说明密钥无效；其它响应（哪怕是 404）都说明地址可达且密钥被接受。
 * 不会创建任何计费任务。
 */
async function testConnection(ctx: AdapterContext): Promise<AdapterResult<{ models: string[]; note?: string }>> {
  const baseUrl = cfg(ctx.profile, "baseUrl", DEFAULT_BASE);
  const probePath = fill(cfg(ctx.profile, "predictionPath", "/api/v3/predictions/{id}/result"), {
    id: "connection-probe",
  });
  let response: Response;
  try {
    response = await ctx.fetch(joinUrl(baseUrl, probePath), { headers: headers(ctx), signal: ctx.signal });
  } catch (error) {
    return { ok: false, error: { code: "NETWORK_ERROR", message: `连不上：${String(error)}`, retryable: true } };
  }
  const text = await response.text();
  if (response.status === 401 || response.status === 403) {
    return { ok: false, error: { code: "AUTH_FAILED", message: "密钥被拒绝（401/403），请检查 GPTsAPI 的密钥" } };
  }
  // 有些中转即使鉴权失败也返回 HTTP 200，需要在 body 里再判一次
  try {
    const parsed = JSON.parse(text) as { code?: number; message?: string };
    if (parsed.code === 401 || parsed.code === 403) {
      return { ok: false, error: { code: "AUTH_FAILED", message: `密钥被拒绝：${parsed.message ?? "401"}` } };
    }
  } catch {
    /* 非 JSON 也不影响连通性结论 */
  }
  const model = cfg(ctx.profile, "model", "gpt-image-2");
  return {
    ok: true,
    output: {
      models: [model],
      note: "该供应商不提供模型列表接口，已用一次只读探测确认地址与密钥（未产生计费）",
    },
  };
}

async function submit(
  ctx: AdapterContext,
  request: WorkerRequest,
): Promise<AdapterResult<{ taskId: string; raw?: unknown }>> {
  const baseUrl = cfg(ctx.profile, "baseUrl", DEFAULT_BASE);
  const model = cfg(ctx.profile, "model", "gpt-image-2");
  const references = request.referenceImages ?? [];
  const useEdit = references.length > 0;

  const options = request.options ?? {};
  const body: Record<string, unknown> = {
    prompt: request.prompt,
    aspect_ratio: normalizeAspect(options.aspectRatio, cfg(ctx.profile, "aspectRatio", "auto")),
    resolution: normalizeResolution(options.resolution, cfg(ctx.profile, "resolution", "1K")),
  };

  if (useEdit) {
    // runner 已按 referenceDelivery="public-url" 把本地参考图换成公网直链；
    // 这里只负责拼装。字段名因模型而异：gpt-image-2 用 input_urls，Gemini 用 images。
    const urls = references.map((r) => r.url).filter((u): u is string => Boolean(u));
    if (urls.length !== references.length) {
      return {
        ok: false,
        error: {
          code: "REFERENCE_URL_REQUIRED",
          message: "参考图缺少公网 URL，无法提交（runner 应已自动上传，请检查参考图外链配置）。",
        },
      };
    }
    const field = cfg(ctx.profile, "referenceField", "input_urls");
    const maxRefs = Number(ctx.profile.config.maxReferences ?? 16);
    if (urls.length > maxRefs) {
      return {
        ok: false,
        error: { code: "TOO_MANY_REFERENCES", message: `参考图最多 ${maxRefs} 张，当前 ${urls.length} 张` },
      };
    }
    body[field] = urls;
  }

  const outputFormat = cfg(ctx.profile, "outputFormat", "");
  if (outputFormat) body.output_format = outputFormat;

  const template = useEdit
    ? cfg(ctx.profile, "imageEditPath", "/api/v3/openai/{model}/image-edit")
    : cfg(ctx.profile, "textToImagePath", "/api/v3/openai/{model}/text-to-image");
  const path = fill(template, { model });

  let response: Response;
  try {
    response = await fetchWithRetry(ctx, joinUrl(baseUrl, path), {
      method: "POST",
      headers: headers(ctx),
      body: JSON.stringify(body),
    }, { attempts: 3 });
  } catch (error) {
    return { ok: false, error: { code: "NETWORK_ERROR", message: describeFetchError(error), retryable: true } };
  }

  const text = await response.text();
  let parsed: {
    data?: { id?: string };
    code?: number;
    message?: string;
    error?: { message?: string };
  };
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: { code: "INVALID_JSON", message: `提交响应不是合法 JSON：${text.slice(0, 200)}` },
    };
  }

  const taskId = parsed.data?.id;
  if (!response.ok || !taskId) {
    const message = parsed.error?.message ?? parsed.message ?? text.slice(0, 300);
    const authFailed = response.status === 401 || response.status === 403 || parsed.code === 401 || parsed.code === 403;
    return {
      ok: false,
      error: {
        code: authFailed ? "AUTH_FAILED" : `SUBMIT_FAILED_${response.status}`,
        message,
        retryable: response.status === 429 || response.status >= 500,
        raw: parsed,
      },
    };
  }
  ctx.log("生图任务已提交", { taskId, model, mode: useEdit ? "image-edit" : "text-to-image" });
  return { ok: true, output: { taskId, raw: parsed }, meta: { model, mode: useEdit ? "edit" : "text" } };
}

async function poll(
  ctx: AdapterContext,
  taskId: string,
): Promise<AdapterResult<{ done: boolean; progress?: number; output?: SyncOutput; raw?: unknown }>> {
  const baseUrl = cfg(ctx.profile, "baseUrl", DEFAULT_BASE);
  const path = fill(cfg(ctx.profile, "predictionPath", "/api/v3/predictions/{id}/result"), {
    id: encodeURIComponent(taskId),
  });

  let response: Response;
  try {
    response = await fetchWithRetry(ctx, joinUrl(baseUrl, path), { headers: headers(ctx) }, { attempts: 3 });
  } catch (error) {
    return { ok: false, error: { code: "NETWORK_ERROR", message: describeFetchError(error), retryable: true } };
  }
  const text = await response.text();
  if (!response.ok) {
    return {
      ok: false,
      error: {
        code: `HTTP_${response.status}`,
        message: text.slice(0, 300) || `查询失败 ${response.status}`,
        retryable: response.status === 429 || response.status >= 500,
      },
    };
  }

  let parsed: {
    data?: {
      status?: string;
      outputs?: string[];
      error?: { message?: string } | string | null;
      executionTime?: number;
    };
    code?: number;
    message?: string;
  };
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: { code: "INVALID_JSON", message: "查询响应不是合法 JSON" } };
  }

  const status = (parsed.data?.status ?? "").toLowerCase();
  const failure = parsed.data?.error;
  if (status === "failed" || status === "error" || (failure && status !== "completed")) {
    const message = typeof failure === "string" ? failure : failure?.message ?? parsed.message ?? "供应商任务失败";
    // 供应商拉不到参考图时会给这句。它说明外链当时不可下载（刚上传未就绪或已过期），
    // 属于可重试错误，且要能一眼看懂——不能说成笼统的"任务失败"。
    if (/image fetch failed/i.test(message)) {
      return {
        ok: false,
        error: {
          code: "REFERENCE_FETCH_FAILED",
          message: "供应商下载参考图失败：通常是外链带宽不足、下载超时或短时不可用。系统已为参考图生成轻量上传副本，建议稍后重试；若反复出现请检查图床公网带宽。",
          retryable: true,
          raw: parsed,
        },
      };
    }
    return {
      ok: false,
      error: { code: "PROVIDER_FAILED", message, raw: parsed },
    };
  }
  if (status !== "completed") {
    return { ok: true, output: { done: false, raw: parsed } };
  }

  const url = parsed.data?.outputs?.[0];
  if (!url) {
    return { ok: false, error: { code: "NO_OUTPUT_URL", message: "任务已完成但没有返回图片地址", raw: parsed } };
  }

  let download: Response;
  try {
    download = await ctx.fetch(url, { signal: ctx.signal });
  } catch (error) {
    return { ok: false, error: { code: "DOWNLOAD_FAILED", message: `图片下载失败：${String(error)}`, retryable: true } };
  }
  if (!download.ok) {
    return {
      ok: false,
      error: { code: "DOWNLOAD_FAILED", message: `图片下载失败 ${download.status}`, retryable: download.status >= 500 },
    };
  }
  const bytes = new Uint8Array(await download.arrayBuffer());
  const mime = download.headers.get("content-type") ?? "image/png";
  const ext = mime.includes("jpeg") || mime.includes("jpg") ? ".jpg" : mime.includes("webp") ? ".webp" : ".png";
  const filePath = saveBytes(assetPath(ASSET_DIR, ctx.profile.id, ext), bytes);
  const size = imageSize(bytes);
  ctx.log("图片已落盘", { path: filePath, bytes: bytes.byteLength, size });
  return {
    ok: true,
    output: {
      done: true,
      output: {
        kind: "file",
        path: filePath,
        mime: mimeForPath(filePath, mime),
        bytes: bytes.byteLength,
        width: size?.width,
        height: size?.height,
        raw: { url, executionTime: parsed.data?.executionTime ?? null },
      },
      raw: parsed,
    },
    meta: { sha256: sha256Hex(bytes) },
  };
}

export const gptsApiImageAdapter: ProviderAdapter = {
  id: "gptsapi-image",
  label: "gpt-image-2（GPTsAPI 异步任务）",
  capability: "image",
  execution: "async-poll",
  modelSuggestions: ["gpt-image-2", "gemini-3.1-flash-image-preview", "gemini-3-pro-image-preview"],
  // 该网关的图生图只接受公网可下载的图片 URL
  referenceDelivery: "public-url",
  validate(profile) {
    const problems: string[] = [];
    if (!cfg(profile, "baseUrl", DEFAULT_BASE)) problems.push("config.baseUrl");
    if (!cfg(profile, "model", "gpt-image-2")) problems.push("config.model");
    if (!profile.secretRef) problems.push("secretRef（密钥环境变量名）");
    return problems;
  },
  estimate(profile) {
    return { micros: profile.pricing?.microsPerUnit ?? 0, unit: profile.pricing?.unit ?? "image" };
  },
  testConnection,
  submit,
  poll,
  configFields: [
    { key: "baseUrl", label: "接入地址", placeholder: "https://api.gptsapi.net", help: "注意不是 /v1；本适配器自带完整路径" },
    { key: "model", label: "模型", placeholder: "gpt-image-2" },
    { key: "resolution", label: "默认分辨率", placeholder: "1K", help: "1K / 2K / 4K" },
    { key: "textToImagePath", label: "文生图路径", placeholder: "/api/v3/openai/{model}/text-to-image" },
    { key: "imageEditPath", label: "图生图路径", placeholder: "/api/v3/openai/{model}/image-edit" },
    { key: "referenceField", label: "参考图字段名", placeholder: "input_urls", help: "gpt-image-2 用 input_urls；Gemini 图像模型用 images" },
    { key: "outputFormat", label: "输出格式", placeholder: "png", help: "留空则不带该参数；Gemini 用 png / jpeg" },
    { key: "maxReferences", label: "参考图上限", kind: "number" },
    { key: "predictionPath", label: "结果查询路径", placeholder: "/api/v3/predictions/{id}/result" },
  ],
};