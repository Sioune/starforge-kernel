import { readFileSync } from "node:fs";
import type {
  AdapterContext,
  AdapterResult,
  ProviderAdapter,
  SyncOutput,
  WorkerRequest,
} from "../types.ts";
import { ASSET_DIR } from "../../db.ts";
import { assetPath, cfg, cfgNumber, extensionForMime, fetchOpenAiModelList, imageSize, joinUrl, mimeForPath, saveBytes, sha256Hex } from "./shared.ts";

/** 比例 → 尺寸，可由 profile.config.sizeByAspect 覆盖 */
const DEFAULT_SIZE_BY_ASPECT: Record<string, string> = {
  "1:1": "1024x1024",
  "9:16": "1024x1792",
  "16:9": "1792x1024",
  "2:3": "1024x1536",
  "3:2": "1536x1024",
};

function resolveSize(profile: AdapterContext["profile"], options: Record<string, unknown> | undefined): string {
  const direct = typeof options?.size === "string" ? options.size : "";
  if (direct) return direct;
  const aspect = typeof options?.aspectRatio === "string" ? options.aspectRatio : "";
  const map = {
    ...DEFAULT_SIZE_BY_ASPECT,
    ...((profile.config.sizeByAspect as Record<string, string> | undefined) ?? {}),
  };
  if (aspect && map[aspect]) return map[aspect];
  return cfg(profile, "size", "1024x1024");
}

/**
 * 生图适配器：OpenAI 兼容形状。
 *
 * - 无参考图 → POST {baseUrl}/images/generations（JSON）
 * - 有参考图且配置了 editPath → POST {baseUrl}/images/edits（multipart）
 *
 * 第三方中转往往只改 baseUrl / model，个别会改路径，因此路径都可在 profile.config 覆盖。
 * 注意：走 edits 时参考图会被真实上传给供应商——这属于"传递模式"的差异，
 * 必须在 profile.transfer.dataClasses 里声明 referenceImage，选型时才会放行。
 */
async function run(ctx: AdapterContext, request: WorkerRequest): Promise<AdapterResult<SyncOutput>> {
  const baseUrl = cfg(ctx.profile, "baseUrl", "https://api.openai.com/v1");
  const model = cfg(ctx.profile, "model", "gpt-image-1");
  const options = request.options ?? {};
  const size = resolveSize(ctx.profile, options);
  const references = request.referenceImages ?? [];
  const hasReference = references.length > 0;

  let response: Response;
  try {
    if (hasReference) {
      const editPath = cfg(ctx.profile, "editPath", "/images/edits");
      const form = new FormData();
      form.set("model", model);
      form.set("prompt", request.prompt);
      form.set("size", size);
      const first = references[0];
      if (!first.path) {
        return {
          ok: false,
          error: {
            code: "REFERENCE_FILE_REQUIRED",
            message: "该适配器以 multipart 上传本地图片字节，但这次没有可用的本地文件路径。",
          },
        };
      }
      const referencePath = first.path;
      const bytes = readFileSync(referencePath);
      form.set(
        cfg(ctx.profile, "imageField", "image"),
        new Blob([bytes], { type: mimeForPath(referencePath, "image/png") }),
        referencePath.split(/[\\/]/).pop() ?? "reference.png",
      );
      response = await ctx.fetch(joinUrl(baseUrl, editPath), {
        method: "POST",
        headers: { authorization: `Bearer ${ctx.secret ?? ""}` },
        body: form,
        signal: ctx.signal,
      });
    } else {
      const path = cfg(ctx.profile, "generationPath", "/images/generations");
      response = await ctx.fetch(joinUrl(baseUrl, path), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ctx.secret ?? ""}`,
        },
        body: JSON.stringify({
          model,
          prompt: request.prompt,
          size,
          n: cfgNumber(ctx.profile, "count", 1),
          response_format: cfg(ctx.profile, "responseFormat", "b64_json"),
          ...(request.negativePrompt ? { negative_prompt: request.negativePrompt } : {}),
        }),
        signal: ctx.signal,
      });
    }
  } catch (error) {
    return { ok: false, error: { code: "NETWORK_ERROR", message: String(error), retryable: true } };
  }

  const body = await response.text();
  if (!response.ok) {
    return {
      ok: false,
      error: {
        code: `HTTP_${response.status}`,
        message: body.slice(0, 600) || `供应商返回 ${response.status}`,
        retryable: response.status === 429 || response.status >= 500,
      },
    };
  }

  let parsed: {
    data?: { b64_json?: string; url?: string; revised_prompt?: string }[];
    error?: { message?: string };
  };
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, error: { code: "INVALID_JSON", message: "供应商返回的不是合法 JSON" } };
  }
  if (parsed.error?.message) {
    return { ok: false, error: { code: "PROVIDER_ERROR", message: parsed.error.message } };
  }
  const first = parsed.data?.[0];
  if (!first) {
    return { ok: false, error: { code: "EMPTY_RESULT", message: "供应商没有返回图片数据" } };
  }

  let bytes: Uint8Array;
  let ext = ".png";
  if (first.b64_json) {
    bytes = Buffer.from(first.b64_json, "base64");
  } else if (first.url) {
    const download = await ctx.fetch(first.url, { signal: ctx.signal });
    if (!download.ok) {
      return {
        ok: false,
        error: { code: "DOWNLOAD_FAILED", message: `产物下载失败 ${download.status}`, retryable: download.status >= 500 },
      };
    }
    bytes = new Uint8Array(await download.arrayBuffer());
    const mime = download.headers.get("content-type") ?? "image/png";
    ext = extensionForMime(mime, ".png");
  } else {
    return { ok: false, error: { code: "EMPTY_RESULT", message: "返回里既没有 b64_json 也没有 url" } };
  }

  const path = saveBytes(assetPath(ASSET_DIR, ctx.profile.id, ext), bytes);
  const dims = imageSize(bytes);
  ctx.log("图片已落盘", { path, bytes: bytes.byteLength, size: dims });
  return {
    ok: true,
    output: {
      kind: "file",
      path,
      mime: mimeForPath(path, "image/png"),
      bytes: bytes.byteLength,
      width: dims?.width,
      height: dims?.height,
      raw: { revisedPrompt: first.revised_prompt ?? null, size },
    },
    meta: { model, size, usedReference: hasReference, sha256: sha256Hex(bytes) },
  };
}

export const imageOpenAiCompatibleAdapter: ProviderAdapter = {
  id: "image-openai-compatible",
  label: "生图（OpenAI 兼容 /images，适用 image2 及第三方中转）",
  capability: "image",
  execution: "sync",
  validate(profile) {
    const missing: string[] = [];
    if (!cfg(profile, "baseUrl", "https://api.openai.com/v1")) missing.push("config.baseUrl");
    if (!cfg(profile, "model", "gpt-image-1")) missing.push("config.model");
    if (!profile.secretRef) missing.push("secretRef（密钥环境变量名）");
    const usesReference = profile.transfer.dataClasses.includes("referenceImage");
    if (usesReference && !profile.transfer.payloadShape.startsWith("multipart") && profile.transfer.payloadShape !== "two-phase-upload") {
      missing.push("声明了 referenceImage 时，transfer.payloadShape 应为 multipart 或 two-phase-upload");
    }
    return missing;
  },
  estimate(profile) {
    return { micros: profile.pricing?.microsPerUnit ?? 0, unit: profile.pricing?.unit ?? "image" };
  },
  modelSuggestions: ["gpt-image-1", "dall-e-3"],
  async testConnection(ctx) {
    return fetchOpenAiModelList(ctx, cfg(ctx.profile, "baseUrl", "https://api.openai.com/v1"), cfg(ctx.profile, "modelsPath", "/models"));
  },
  configFields: [
    { key: "baseUrl", label: "接入地址", placeholder: "https://你的中转/v1", help: "第三方中转地址，必须以 /v1 这类版本段结尾" },
    { key: "modelsPath", label: "模型列表路径", placeholder: "/models", help: "用于「测试连接」拉取模型下拉" },
    { key: "model", label: "模型", placeholder: "gpt-image-1" },
    { key: "generationPath", label: "文生图路径", placeholder: "/images/generations" },
    { key: "editPath", label: "图生图路径", placeholder: "/images/edits" },
    { key: "responseFormat", label: "返回格式", placeholder: "b64_json", help: "多数中转用 b64_json，也支持 url" },
    { key: "size", label: "默认尺寸", placeholder: "1024x1024" },
  ],
  run,
};