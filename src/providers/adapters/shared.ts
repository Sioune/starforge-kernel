import { createHash } from "node:crypto";
import type { AdapterContext, AdapterResult } from "../types.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/mov",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".txt": "text/plain",
};

export function mimeForPath(path: string, fallback = "application/octet-stream"): string {
  return MIME_BY_EXT[extname(path).toLowerCase()] ?? fallback;
}

export function extensionForMime(mime: string, fallback = ".bin"): string {
  const hit = Object.entries(MIME_BY_EXT).find(([, value]) => value === mime);
  return hit ? hit[0] : fallback;
}

/** 落盘产物，返回绝对路径 */
/** 确保文件所在目录存在（ffmpeg 等外部程序不会自建目录） */
export function ensureParent(filePath: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
}
export function saveBytes(filePath: string, bytes: Uint8Array): string {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, bytes);
  return filePath;
}

export type DownloadBytesResult =
  | { ok: true; bytes: Uint8Array; mime: string; status: number }
  | { ok: false; status?: number; message: string; retryable: boolean };

/**
 * 下载供应商产物字节并自动重试。
 *
 * 有些中转的“提交/轮询”接口稳定，但最终图片放在独立的临时 CDN 上，
 * 会出现 TLS/连接瞬断或 5xx。任务此时已经生成并计费，不能因为一次下载抖动
 * 就把成果判失败。这里把 fetch 与 arrayBuffer 读取都放进同一个重试范围。
 */
export async function downloadBytesWithRetry(
  ctx: AdapterContext,
  url: string,
  options: { attempts?: number; timeoutMs?: number } = {},
): Promise<DownloadBytesResult> {
  const attempts = Math.max(1, options.attempts ?? 5);
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? 30_000);
  let lastMessage = '未知下载错误';
  let lastStatus: number | undefined;
  let retryable = true;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = typeof AbortSignal.any === 'function'
        ? AbortSignal.any([ctx.signal, timeoutSignal])
        : ctx.signal;
      const response = await ctx.fetch(url, { signal });
      lastStatus = response.status;
      if (!response.ok) {
        lastMessage = 'HTTP ' + response.status;
        retryable =
          response.status === 408 ||
          response.status === 425 ||
          response.status === 429 ||
          response.status >= 500;
        if (!retryable || attempt === attempts) {
          return { ok: false, status: lastStatus, message: lastMessage, retryable };
        }
      } else {
        const bytes = new Uint8Array(await response.arrayBuffer());
        const mime = response.headers.get('content-type') ?? 'application/octet-stream';
        if (bytes.byteLength === 0) {
          lastMessage = '下载结果为空';
          retryable = true;
        } else if (/^(text\/html|application\/json)/i.test(mime)) {
          lastMessage = '下载结果不是图片（' + mime + '）';
          retryable = true;
        } else {
          return { ok: true, bytes, mime, status: response.status };
        }
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return { ok: false, status: lastStatus, message: String(error), retryable: false };
      }
      const cause = (error as { cause?: { code?: string; message?: string; errno?: string } } | undefined)?.cause;
      const detail = cause?.code ?? cause?.errno ?? cause?.message;
      lastMessage = detail ? String(error) + '（' + detail + '）' : String(error);
      retryable = true;
    }

    if (attempt < attempts) {
      const waitMs = Math.min(800 * 2 ** (attempt - 1), 8_000);
      ctx.log('产物下载暂时失败，准备重试', { attempt, nextAttempt: attempt + 1, waitMs, reason: lastMessage });
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  return { ok: false, status: lastStatus, message: lastMessage, retryable };
}

/** 组合出带时间戳的产物路径 */
export function assetPath(assetDir: string, jobId: string, ext: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(assetDir, jobId, `${stamp}${ext}`);
}

/** 读取 profile.config 里的字符串项 */
export function cfg(profile: { config: Record<string, unknown> }, key: string, fallback = ""): string {
  const value = profile.config[key];
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

export function cfgNumber(profile: { config: Record<string, unknown> }, key: string, fallback: number): number {
  const value = profile.config[key];
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 拼接 baseUrl 与路径，容忍两端斜杠 */
export function joinUrl(base: string, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}
/**
 * 拉取 OpenAI 兼容的模型列表（GET {baseUrl}{modelsPath}）。
 * 这是最便宜的连通性验证方式：只读、不产生计费，且能顺带拿到模型下拉的候选。
 */
export async function fetchOpenAiModelList(
  ctx: AdapterContext,
  baseUrl: string,
  modelsPath: string,
): Promise<AdapterResult<{ models: string[]; note?: string }>> {
  let response: Response;
  try {
    response = await ctx.fetch(joinUrl(baseUrl, modelsPath), {
      headers: { authorization: `Bearer ${ctx.secret ?? ""}` },
      signal: ctx.signal,
    });
  } catch (error) {
    return { ok: false, error: { code: "NETWORK_ERROR", message: `连不上：${String(error)}`, retryable: true } };
  }

  const text = await response.text();
  if (response.status === 401 || response.status === 403) {
    return { ok: false, error: { code: "AUTH_FAILED", message: "密钥被拒绝（401/403），请检查密钥是否正确、是否已开通该服务" } };
  }
  if (response.status === 404 || response.status === 405) {
    return {
      ok: true,
      output: { models: [], note: "地址可达，但该供应商不提供模型列表接口；请手动填写模型名" },
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      error: { code: `HTTP_${response.status}`, message: text.slice(0, 400) || `供应商返回 ${response.status}` },
    };
  }

  let parsed: { data?: { id?: string }[]; models?: { id?: string; name?: string }[] };
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: { code: "INVALID_JSON", message: "模型列表不是合法 JSON，可能地址指向了非 API 页面" } };
  }
  const rows = parsed.data ?? parsed.models ?? [];
  const models = rows
    .map((row) => ("id" in row && row.id ? row.id : "name" in row ? row.name : undefined))
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  return {
    ok: true,
    output: {
      models,
      note: models.length ? undefined : "连接正常，但返回的模型列表为空，请手动填写",
    },
  };
}
/**
 * 从图片字节里读宽高（PNG / JPEG / WebP）。
 * 供应商返回的图片尺寸未必等于我们请求的尺寸，所以直接以实际文件为准。
 */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  // PNG: IHDR 紧跟在 8 字节签名 + 4 字节长度 + 4 字节类型之后
  if (
    bytes.length > 24 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  // WebP (VP8X / VP8L / VP8)
  if (bytes.length > 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const fourcc = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (fourcc === "VP8X") {
      const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return { width: w, height: h };
    }
    if (fourcc === "VP8 ") {
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    }
  }
  // JPEG: 逐个扫描段，找 SOF0-SOF15
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i += 1; continue; }
      const marker = bytes[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = (bytes[i + 5] << 8) | bytes[i + 6];
        const width = (bytes[i + 7] << 8) | bytes[i + 8];
        return { width, height };
      }
      const len = (bytes[i + 2] << 8) | bytes[i + 3];
      i += 2 + (len > 0 ? len : 2);
    }
  }
  return null;
}