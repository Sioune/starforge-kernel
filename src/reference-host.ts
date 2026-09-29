import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fromJson, get, nowIso, run, toJson } from "./db.ts";
import { DATA_DIR, ROOT } from "./db.ts";
import { mimeForPath } from "./providers/adapters/shared.ts";
import { PYTHON_EXECUTABLE } from "./system-tools.ts";
import { captureObservedProcess, ProcessWatchdogError } from "./runtime/process-watchdog.ts";
import { withMediaWork } from "./runtime/media-work.ts";
import { mediaResponse } from "./media/serve.ts";

/**
 * 参考图外链（图床）
 *
 * 背景：不少生图/改图 API（含 GPTsAPI 的 gpt-image-2、Gemini 图像模型）只接受
 * **公网可访问的图片 URL**，不接受本机文件、也不接受 base64 data URL
 * （实测 data URL 会被接受参数但后台报 "Failed to download resources"）。
 *
 * 所以参考图必须先变成一个真实的、能被对方下载到的地址。这里把这件事收敛成一个
 * 可替换的"外链提供商"，与模型供应商分开配置。
 */
export type ReferenceHostConfig = {
  /**
   * auto：依次尝试多个免密钥图床，谁通用谁（默认，抗单域名限流）
   * tmpfiles：约 1 小时有效｜uguu：约 3 小时｜x0：按体积定时
   * custom：自建/自购图床｜none：只接受调用方已给好的 URL
   */
  adapter: "auto" | "tmpfiles" | "uguu" | "x0" | "self" | "custom" | "none";
  /** 自建图床的公网访问地址（例如 Cloudflare Tunnel 给的 https://ref.xxx.com） */
  publicBaseUrl?: string;
  /** custom 模式的上传地址 */
  customEndpoint?: string;
  /** custom 模式的表单字段名，默认 file */
  customField?: string;
};

const SETTINGS_KEY = "reference-host";
const DEFAULT_CONFIG: ReferenceHostConfig = { adapter: "auto" };
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const REFERENCE_FETCH_TIMEOUT_MS = 45_000;

async function fetchReferenceHost(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  return fetch(input, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(REFERENCE_FETCH_TIMEOUT_MS),
  });
}
export function getReferenceHostConfig(): ReferenceHostConfig {
  const row = get<{ value_json: string }>(
    "SELECT value_json FROM app_settings WHERE key=?",
    SETTINGS_KEY,
  );
  return { ...DEFAULT_CONFIG, ...fromJson<Partial<ReferenceHostConfig>>(row?.value_json, {}) };
}

export function saveReferenceHostConfig(config: ReferenceHostConfig): ReferenceHostConfig {
  const next: ReferenceHostConfig = { ...DEFAULT_CONFIG, ...config };
  run(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`,
    SETTINGS_KEY,
    toJson(next),
    nowIso(),
  );
  return next;
}

export type PublishResult =
  | { ok: true; url: string; expiresAt?: string; provider: string }
  | { ok: false; error: { code: string; message: string } };

type Logger = (message: string, extra?: unknown) => void;

/**
 * tmpfiles.org：免密钥、无需注册，文件约 1 小时后过期。
 * 上传接口返回的是"页面地址"，真正的图片直链（带签名）藏在该页面的 HTML 里，
 * 必须再取一次页面把直链抠出来——否则对方拿到的是 HTML，会静默失败。
 */
async function uploadTmpfiles(
  bytes: Buffer,
  filename: string,
  mime: string,
  log: Logger,
): Promise<PublishResult> {
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(bytes)], { type: mime }), filename);

  let pageUrl = "";
  try {
    const res = await fetchReferenceHost("https://tmpfiles.org/api/v1/upload", {
      method: "POST",
      body: form,
      headers: { "user-agent": UA },
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, error: { code: `HTTP_${res.status}`, message: text.slice(0, 300) } };
    }
    const parsed = JSON.parse(text) as { status?: string; data?: { url?: string } };
    pageUrl = parsed.data?.url ?? "";
    if (!pageUrl) {
      return { ok: false, error: { code: "NO_URL", message: `上传未返回地址：${text.slice(0, 200)}` } };
    }
  } catch (error) {
    return { ok: false, error: { code: "UPLOAD_FAILED", message: `上传失败：${String(error)}` } };
  }

  try {
    const page = await fetchReferenceHost(pageUrl, { headers: { "user-agent": UA } });
    const html = await page.text();
    const signed = /https:\/\/tmpfiles\.org\/dl\/[^"'\s]+\.(?:png|jpe?g|webp|gif)/i.exec(html);
    if (!signed) {
      return {
        ok: false,
        error: { code: "SIGNED_URL_NOT_FOUND", message: "上传成功但未能解析出图片直链，页面结构可能已变化" },
      };
    }
    // 先确认这条链对方真的能拉到，再交出去——否则供应商会报 Image fetch failed
    const verified = await verifyPublicImage(signed[0]);
    if (!verified.ok) {
      log("直链校验未通过，将重传", { url: signed[0], reason: verified.reason });
      return { ok: false, error: { code: "URL_NOT_READY", message: `直链暂时不可下载（${verified.reason}），请稍后重试` } };
    }
    // 有效期约 1 小时，留 5 分钟余量
    const expiresAt = new Date(Date.now() + 55 * 60 * 1000).toISOString();
    log("参考图已获得公网直链并通过校验", { provider: "tmpfiles", bytes: verified.bytes, expiresAt });
    return { ok: true, url: signed[0], expiresAt, provider: "tmpfiles" };
  } catch (error) {
    return { ok: false, error: { code: "SIGNED_URL_FAILED", message: `解析直链失败：${String(error)}` } };
  }
}

/** 自建图床的落盘目录，由内核在 /ref/* 下公开提供 */
export const REF_DIR = join(DATA_DIR, "public-refs");

/** Read only: never uploads, renews or cleans up references on a download request. */
export async function selfHostedReferenceResponse(request: Request, file: string): Promise<Response> {
  if (!/^[A-Za-z0-9_-]{8,}\.(png|jpe?g|webp|gif)$/i.test(file)) {
    return Response.json({ ok: false, error: "invalid reference path" }, { status: 400 });
  }
  const ext = extname(file).toLowerCase();
  const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".gif" ? "image/gif" : "image/jpeg";
  const response = await mediaResponse(request, join(REF_DIR, file), mime);
  if (response.status === 404) return Response.json({ ok: false, error: "reference not found" }, { status: 404 });
  // Random immutable names preserve the existing public-download contract.
  response.headers.set("cache-control", "public, max-age=86400, immutable");
  response.headers.set("access-control-allow-origin", "*");
  return response;
}
/** 上传用的轻量副本缓存；不修改正式资产，只减少供应商下载等待。 */
const UPLOAD_CACHE_DIR = join(DATA_DIR, "reference-upload-cache");
const UPLOAD_MAX_DIM = 1600;
const UPLOAD_JPEG_QUALITY = 88;
const UPLOAD_OPTIMIZE_THRESHOLD = 1_200_000;

async function prepareUploadCopy(
  filePath: string,
  originalBytes: Buffer,
  originalMime: string,
  originalFilename: string,
  log: Logger,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; filename: string; mime: string; optimized: boolean }> {
  if (signal?.aborted) throw new ProcessWatchdogError("PROCESS_CANCELLED", "参考图准备已取消");
  const ext = extname(filePath).toLowerCase();
  const alreadySmallJpeg = (ext === ".jpg" || ext === ".jpeg") && originalBytes.length <= UPLOAD_OPTIMIZE_THRESHOLD;
  if (alreadySmallJpeg) {
    return { bytes: originalBytes, filename: originalFilename, mime: originalMime, optimized: false };
  }

  const digest = createHash("sha256").update(originalBytes).digest("hex").slice(0, 24);
  const outputPath = join(UPLOAD_CACHE_DIR, `${digest}.jpg`);
  try {
    const cached = await stat(outputPath);
    if (cached.size > 0) {
      return {
        bytes: await readFile(outputPath),
        filename: `${digest}.jpg`,
        mime: "image/jpeg",
        optimized: true,
      };
    }
  } catch {
    // 没有缓存时生成一次。
  }

  try {
    await withMediaWork("reference-upload-copy", outputPath, digest, async (progress) => {
    await mkdir(UPLOAD_CACHE_DIR, { recursive: true });
    const temporary = join(UPLOAD_CACHE_DIR, `${digest}-${randomBytes(8).toString("hex")}.jpg`);
    try {
    progress("生成轻量上传副本");
    await captureObservedProcess(
      PYTHON_EXECUTABLE,
      [
        join(ROOT, "scripts", "prepare-reference-upload.py"),
        filePath,
        temporary,
        "--max-dim",
        String(UPLOAD_MAX_DIM),
        "--quality",
        String(UPLOAD_JPEG_QUALITY),
      ],
      { cwd: ROOT, timeoutMs: 60_000, signal },
    );
    if (!(await stat(temporary)).size) throw new Error("图片压缩结果为空");
    await rename(temporary, outputPath);
    } finally { await rm(temporary, { force: true }); }
    });
    if (signal?.aborted) throw new ProcessWatchdogError("PROCESS_CANCELLED", "参考图准备已取消");
    const optimizedBytes = await readFile(outputPath);
    if (optimizedBytes.length === 0) throw new Error("图片压缩结果为空");
    // 极端情况下压缩反而更大，此时保留原图更稳妥。
    if (optimizedBytes.length >= originalBytes.length) {
      return { bytes: originalBytes, filename: originalFilename, mime: originalMime, optimized: false };
    }
    log("参考图已生成轻量上传副本", {
      beforeBytes: originalBytes.length,
      afterBytes: optimizedBytes.length,
      maxDim: UPLOAD_MAX_DIM,
      quality: UPLOAD_JPEG_QUALITY,
    });
    return { bytes: optimizedBytes, filename: `${digest}.jpg`, mime: "image/jpeg", optimized: true };
  } catch (error) {
    if (error instanceof ProcessWatchdogError) throw error;
    log("参考图轻量副本生成失败，将回退原图上传", { error: String(error) });
    return { bytes: originalBytes, filename: originalFilename, mime: originalMime, optimized: false };
  }
}

export type PreparedReferenceImage =
  | { ok: true; bytes: Buffer; filename: string; mime: string; optimized: boolean }
  | { ok: false; error: { code: string; message: string } };

/**
 * 生成适合直接交给供应商的轻量参考图副本，不要求公网图床。
 * Vidu 等支持 Base64 的 API 复用这条路径，避免穿透服务成为单点故障。
 */
export async function prepareReferenceImage(
  filePath: string,
  log: Logger = () => {},
  signal?: AbortSignal,
): Promise<PreparedReferenceImage> {
  try {
    const originalBytes = await readFile(filePath);
    const originalMime = mimeForPath(filePath, "image/png");
    const originalFilename = basename(filePath) || "reference.png";
    const prepared = await prepareUploadCopy(filePath, originalBytes, originalMime, originalFilename, log, signal);
    return { ok: true, ...prepared };
  } catch (error) {
    if (error instanceof ProcessWatchdogError) return { ok: false, error: { code: error.code, message: error.message } };
    return { ok: false, error: { code: "FILE_UNREADABLE", message: `读不到参考图：${String(error)}` } };
  }
}

/** 自建图床的保留时长（小时）——过期文件会被清理 */
const SELF_HOST_TTL_HOURS = 72;

/**
 * 自建图床：内核自己托管参考图，通过 publicBaseUrl 暴露给供应商下载。
 *
 * 这是唯一不依赖第三方免费服务的方案：文件存在自己的磁盘上，
 * 只要有一个公网可达的地址（Cloudflare Tunnel / 自己的服务器 / 反代）就能用。
 * 免费图床会被供应商的下载器限流，自建图床不会有这个问题。
 */
async function uploadSelfHosted(
  bytes: Buffer,
  filename: string,
  mime: string,
  log: Logger,
): Promise<PublishResult> {
  const config = getReferenceHostConfig();
  const base = (config.publicBaseUrl ?? "").trim();
  if (!base) {
    return {
      ok: false,
      error: {
        code: "PUBLIC_BASE_URL_MISSING",
        message: "自建图床需要先填写「公网访问地址」——没有它，供应商找不到你本机的图片。",
      },
    };
  }

  const ext = (filename.split(".").pop() ?? "png").toLowerCase().replace(/[^a-z0-9]/g, "") || "png";
  const name = `${randomBytes(12).toString("base64url")}.${ext}`;
  try {
    await mkdir(REF_DIR, { recursive: true });
    await writeFile(join(REF_DIR, name), bytes);
  } catch (error) {
    return { ok: false, error: { code: "WRITE_FAILED", message: `写入失败：${String(error)}` } };
  }

  const url = `${base.replace(/\/+$/, "")}/ref/${name}`;
  // 自验：必须确认公网地址真的能下载到，否则等于把问题推给供应商
  const verified = await verifyPublicImage(url);
  if (!verified.ok) {
    return {
      ok: false,
      error: {
        code: "PUBLIC_URL_UNREACHABLE",
        message:
          `自建图床写盘成功，但公网地址拉不到图片（${verified.reason}）。` +
          `请确认「公网访问地址」指向本机 8787 端口，且穿透/反代正在运行。`,
      },
    };
  }

  // Cloudflare Quick Tunnel 从部分供应商网络拉取时可能极慢。
  // 保留自建图床作为原始文件源，但把供应商直链包装成 wsrv CDN 代理：
  // 由 CDN 先拉取并缓存原图，供应商再下载 CDN 副本；代理不可用时自动回退原链。
  let deliveryUrl = url;
  let provider = "self";
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.endsWith(".trycloudflare.com")) {
      const proxyUrl =
        `https://wsrv.nl/?url=${encodeURIComponent(url)}` +
        `&w=${UPLOAD_MAX_DIM}&output=jpg&q=${UPLOAD_JPEG_QUALITY}`;
      const proxyVerified = await verifyPublicImage(proxyUrl);
      if (proxyVerified.ok) {
        deliveryUrl = proxyUrl;
        provider = "self+wsrv";
        log("参考图已通过 CDN 代理自验", { provider: "wsrv", bytes: proxyVerified.bytes });
      } else {
        log("CDN 代理自验失败，回退自建直链", { reason: proxyVerified.reason });
      }
    }
  } catch (error) {
    log("CDN 代理地址构造失败，回退自建直链", { error: String(error) });
  }

  log("参考图已由自建图床托管并通过公网校验", { provider, bytes: verified.bytes });
  return { ok: true, url: deliveryUrl, provider };
}

/** 清理过期的自建图床文件，避免无限堆积 */
export async function cleanupSelfHostedRefs(): Promise<number> {
  try {
    const names = await readdir(REF_DIR);
    const cutoff = Date.now() - SELF_HOST_TTL_HOURS * 60 * 60 * 1000;
    let removed = 0;
    for (const name of names) {
      const full = join(REF_DIR, name);
      try {
        const info = await stat(full);
        if (info.mtimeMs < cutoff) {
          await rm(full, { force: true });
          removed += 1;
        }
      } catch {
        // 单个文件异常不影响整体清理
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

/**
 * uguu.se：免密钥，文件约 3 小时有效。
 * 响应形如 { files: [ { url } ] }
 */
async function uploadUguu(bytes: Buffer, filename: string, mime: string, log: Logger): Promise<PublishResult> {
  try {
    const form = new FormData();
    form.set("files[]", new Blob([new Uint8Array(bytes)], { type: mime }), filename);
    const res = await fetchReferenceHost("https://uguu.se/upload.php", {
      method: "POST", body: form, headers: { "user-agent": UA }, signal: AbortSignal.timeout(60000),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: { code: `HTTP_${res.status}`, message: text.slice(0, 200) } };
    let url = "";
    try {
      const parsed = JSON.parse(text) as { files?: { url?: string }[] };
      url = parsed.files?.[0]?.url ?? "";
    } catch { url = ""; }
    if (!url.startsWith("http")) {
      return { ok: false, error: { code: "NO_URL", message: `响应里没有地址：${text.slice(0, 150)}` } };
    }
    const verified = await verifyPublicImage(url);
    if (!verified.ok) return { ok: false, error: { code: "URL_NOT_READY", message: verified.reason } };
    const expiresAt = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
    log("参考图已获得公网直链并通过校验", { provider: "uguu", bytes: verified.bytes });
    return { ok: true, url, expiresAt, provider: "uguu" };
  } catch (error) {
    return { ok: false, error: { code: "UPLOAD_FAILED", message: String(error) } };
  }
}

/** x0.at：免密钥，POST 表单 file 字段，返回纯文本地址 */
async function uploadX0(bytes: Buffer, filename: string, mime: string, log: Logger): Promise<PublishResult> {
  try {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(bytes)], { type: mime }), filename);
    const res = await fetchReferenceHost("https://x0.at", {
      method: "POST", body: form, headers: { "user-agent": UA }, signal: AbortSignal.timeout(60000),
    });
    const text = (await res.text()).trim();
    if (!res.ok) return { ok: false, error: { code: `HTTP_${res.status}`, message: text.slice(0, 200) } };
    const url = text.split(/\s+/)[0] ?? "";
    if (!url.startsWith("http")) {
      return { ok: false, error: { code: "NO_URL", message: `响应里没有地址：${text.slice(0, 150)}` } };
    }
    const verified = await verifyPublicImage(url);
    if (!verified.ok) return { ok: false, error: { code: "URL_NOT_READY", message: verified.reason } };
    log("参考图已获得公网直链并通过校验", { provider: "x0", bytes: verified.bytes });
    return { ok: true, url, provider: "x0" };
  } catch (error) {
    return { ok: false, error: { code: "UPLOAD_FAILED", message: String(error) } };
  }
}

/** 自定义图床：向配置的地址 POST multipart，响应里取 url 字段或纯文本 */
async function uploadCustom(
  config: ReferenceHostConfig,
  bytes: Buffer,
  filename: string,
  mime: string,
  log: Logger,
): Promise<PublishResult> {
  const endpoint = (config.customEndpoint ?? "").trim();
  if (!endpoint) {
    return { ok: false, error: { code: "ENDPOINT_MISSING", message: "自定义图床没有配置上传地址" } };
  }
  const form = new FormData();
  form.set(config.customField?.trim() || "file", new Blob([new Uint8Array(bytes)], { type: mime }), filename);
  try {
    const res = await fetchReferenceHost(endpoint, { method: "POST", body: form, headers: { "user-agent": UA } });
    const text = (await res.text()).trim();
    if (!res.ok) {
      return { ok: false, error: { code: `HTTP_${res.status}`, message: text.slice(0, 300) } };
    }
    let url = "";
    if (text.startsWith("http")) {
      url = text.split(/\s+/)[0]!;
    } else {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const candidate =
          parsed.url ?? parsed.data ?? (parsed.data as { url?: string } | undefined)?.url;
        url = typeof candidate === "string" ? candidate : "";
      } catch {
        url = "";
      }
    }
    if (!url.startsWith("http")) {
      return { ok: false, error: { code: "NO_URL", message: `响应里没有可用的地址：${text.slice(0, 200)}` } };
    }
    const verified = await verifyPublicImage(url);
    if (!verified.ok) {
      return { ok: false, error: { code: "URL_NOT_READY", message: `自定义图床返回的地址不可下载：${verified.reason}` } };
    }
    log("参考图已上传到自定义图床并通过校验", { provider: "custom", bytes: verified.bytes });
    return { ok: true, url, provider: "custom" };
  } catch (error) {
    return { ok: false, error: { code: "UPLOAD_FAILED", message: `上传失败：${String(error)}` } };
  }
}

/**
 * 验证直链真的能下载到图片。
 *
 * 这一步是必须的：tmpfiles 刚上传完时，直链未必立刻可下载（CDN 传播 / 排队处理），
 * 而对方供应商是**立刻**去拉这张图的。少了这一步，就会出现
 * "上传成功、直链正确、但对方报 Image fetch failed" 的间歇性失败。
 */
async function verifyPublicImage(url: string): Promise<{ ok: true; bytes: number } | { ok: false; reason: string }> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1500 * attempt));
    try {
      const res = await fetchReferenceHost(url, { headers: { "user-agent": UA }, redirect: "follow" });
      if (!res.ok) continue;
      const buf = new Uint8Array(await res.arrayBuffer());
      // PNG / JPEG / WebP 魔数校验，防止拿到 HTML 拦截页
      const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
      const isWebp = buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50;
      if (isPng || isJpeg || isWebp) return { ok: true, bytes: buf.byteLength };
      return { ok: false, reason: `返回的不是图片（前 4 字节 ${[...buf.slice(0, 4)].map((b) => b.toString(16)).join(" ")}）` };
    } catch (error) {
      if (attempt === 2) return { ok: false, reason: String(error) };
    }
  }
  return { ok: false, reason: "直链连续 3 次都无法下载" };
}

/** 同一个文件路径的直链缓存，避免重复上传 */
const publishCache = new Map<string, { url: string; expiresAt?: string; provider: string }>();

/** 距离过期不足这个时间就重新上传，避免供应商取图时刚好失效。 */
const PUBLIC_URL_REUSE_MARGIN_MS = 10 * 60 * 1000;

export function isPublicUrlFresh(url: string, expiresAt?: string | null): boolean {
  const normalized = url.trim();
  if (!/^https?:\/\//i.test(normalized)) return false;
  const expiry = expiresAt?.trim();
  if (!expiry) return true;
  const expiresMs = Date.parse(expiry);
  return Number.isFinite(expiresMs) && expiresMs > Date.now() + PUBLIC_URL_REUSE_MARGIN_MS;
}

type StoredPublicUrl = { url: string; expiresAt?: string; provider: string };

function readStoredPublicUrl(filePath: string): StoredPublicUrl | null {
  const row = get<{ public_url: string; public_url_expires_at: string | null }>(
    "SELECT public_url, public_url_expires_at FROM assets WHERE path=? LIMIT 1",
    filePath,
  );
  const url = row?.public_url?.trim() ?? "";
  if (!url) return null;
  const expiresAt = row?.public_url_expires_at?.trim() || undefined;
  if (!isPublicUrlFresh(url, expiresAt)) {
    run("UPDATE assets SET public_url='', public_url_expires_at=NULL WHERE path=?", filePath);
    return null;
  }
  return { url, expiresAt, provider: "asset-cache" };
}

function saveStoredPublicUrl(filePath: string, url: string, expiresAt?: string): void {
  run(
    "UPDATE assets SET public_url=?, public_url_expires_at=? WHERE path=?",
    url,
    expiresAt ?? null,
    filePath,
  );
}

export function cachedPublicUrl(filePath: string): string | null {
  const memory = publishCache.get(filePath);
  if (memory) {
    if (!memory.expiresAt || new Date(memory.expiresAt).getTime() > Date.now() + PUBLIC_URL_REUSE_MARGIN_MS) {
      return memory.url;
    }
    publishCache.delete(filePath);
  }
  const stored = readStoredPublicUrl(filePath);
  if (!stored) return null;
  publishCache.set(filePath, stored);
  return stored.url;
}
function referenceHostOrder(config: ReferenceHostConfig): ReferenceHostConfig["adapter"][] {
  const selfReady = Boolean((config.publicBaseUrl ?? "").trim());
  if (config.adapter === "auto") {
    return [...(selfReady ? (["self"] as const) : []), "uguu", "x0", "tmpfiles"];
  }
  if (config.adapter === "self") return ["self", "uguu", "x0", "tmpfiles"];
  return [config.adapter];
}

export async function publishReferenceImage(
  filePath: string,
  log: Logger = () => {},
  signal?: AbortSignal,
): Promise<PublishResult> {
  if (signal?.aborted) return { ok: false, error: { code: "REFERENCE_CANCELLED", message: "参考图发布已取消" } };
  const cached = cachedPublicUrl(filePath);
  if (cached) return { ok: true, url: cached, provider: "cache" };

  const config = getReferenceHostConfig();
  if (config.adapter === "none") {
    return {
      ok: false,
      error: { code: "REFERENCE_HOST_DISABLED", message: "参考图外链已关闭，且调用方没有提供公网 URL" },
    };
  }

  const prepared = await prepareReferenceImage(filePath, log, signal);
  if (!prepared.ok) return prepared;
  const { bytes, mime, filename } = prepared;

  // 免费图床都有各自的毛病：单域名被限流、上传排队、直链一时拉不到。
  // auto 模式逐个尝试，并把每个通道的失败原因汇总，避免只剩一个模糊的 fetch failed。
  const order = referenceHostOrder(config);
  const failures: string[] = [];
  let last: PublishResult = { ok: false, error: { code: "NOT_ATTEMPTED", message: "未执行" } };

  for (const adapter of order) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (signal?.aborted) return { ok: false, error: { code: "REFERENCE_CANCELLED", message: "参考图发布已取消" } };
      if (attempt > 0) {
        const waitMs = 700 * 2 ** (attempt - 1) + Math.floor(Math.random() * 350);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      if (signal?.aborted) return { ok: false, error: { code: "REFERENCE_CANCELLED", message: "参考图发布已取消" } };
      last =
        adapter === "self" ? await uploadSelfHosted(bytes, filename, mime, log)
        : adapter === "custom" ? await uploadCustom(config, bytes, filename, mime, log)
        : adapter === "uguu" ? await uploadUguu(bytes, filename, mime, log)
        : adapter === "x0" ? await uploadX0(bytes, filename, mime, log)
        : await uploadTmpfiles(bytes, filename, mime, log);
      if (last.ok) break;
    }
    if (last.ok) break;
    const detail = `${adapter}(${last.error.code}: ${last.error.message.replace(/\s+/g, " ").slice(0, 180)})`;
    failures.push(detail);
    log(`图床 ${adapter} 失败，尝试下一个`, { reason: last.error.code });
  }

  if (last.ok) {
    if (signal?.aborted) return { ok: false, error: { code: "REFERENCE_CANCELLED", message: "参考图发布已取消" } };
    publishCache.set(filePath, { url: last.url, expiresAt: last.expiresAt, provider: last.provider });
    saveStoredPublicUrl(filePath, last.url, last.expiresAt);
    return last;
  }

  return {
    ok: false,
    error: {
      code: "ALL_REFERENCE_HOSTS_FAILED",
      message: failures.length > 0
        ? `所有参考图外链均失败：${failures.join("；")}`
        : last.error.message,
    },
  };
}
/** 自检：确认外链通道可用（会真的上传一张 1×1 图） */
export async function probeReferenceHost(log: Logger = () => {}): Promise<PublishResult> {
  const onePixelPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const config = getReferenceHostConfig();
  if (config.adapter === "none") {
    return { ok: false, error: { code: "REFERENCE_HOST_DISABLED", message: "外链已关闭" } };
  }
  // 自检同样走多图床，验证的是"当前配置下到底能不能用"
  const order = referenceHostOrder(config);
  let last: PublishResult = { ok: false, error: { code: "NOT_ATTEMPTED", message: "未执行" } };
  for (const adapter of order) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
      last =
        adapter === "self" ? await uploadSelfHosted(onePixelPng, "probe.png", "image/png", log)
        : adapter === "custom" ? await uploadCustom(config, onePixelPng, "probe.png", "image/png", log)
        : adapter === "uguu" ? await uploadUguu(onePixelPng, "probe.png", "image/png", log)
        : adapter === "x0" ? await uploadX0(onePixelPng, "probe.png", "image/png", log)
        : await uploadTmpfiles(onePixelPng, "probe.png", "image/png", log);
      if (last.ok) return last;
    }
  }
  return last;
}
