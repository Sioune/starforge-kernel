import { mkdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type {
  AdapterContext,
  AdapterResult,
  ProviderAdapter,
  SyncOutput,
  WorkerRequest,
} from "../types.ts";
import { ASSET_DIR, ROOT } from "../../db.ts";
import { assetPath, cfg, cfgNumber, downloadBytesWithRetry, fetchOpenAiModelList, joinUrl, mimeForPath, sha256Hex } from "./shared.ts";
import { FFPROBE_EXECUTABLE, PYTHON_EXECUTABLE } from "../../system-tools.ts";
import { captureObservedProcess } from "../../runtime/process-watchdog.ts";
import { withMediaWork } from "../../runtime/media-work.ts";

const DEFAULT_BASE = "https://ark.cn-beijing.volces.com/api/v3";

/**
 * 读取真实视频时长，而不是用配置里猜一个默认值。
 * 分镜本身有规划时长，但供应商实际产出多少要量了才算数。
 */
async function probeVideo(filePath: string, signal?: AbortSignal): Promise<{ durationMs?: number; width?: number; height?: number }> {
  try {
    const result = await captureObservedProcess(
      FFPROBE_EXECUTABLE,
      [
        "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=width,height",
        "-show_entries", "format=duration",
        "-of", "json",
        filePath,
      ],
      { timeoutMs: 20_000, signal },
    );
    const parsed = JSON.parse(result.stdout ?? "{}") as {
      streams?: { width?: number; height?: number }[];
      format?: { duration?: string };
    };
    const stream = parsed.streams?.[0];
    const seconds = Number(parsed.format?.duration ?? "");
    return {
      durationMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined,
      width: stream?.width,
      height: stream?.height,
    };
  } catch {
    return {};
  }
}
const SUBMIT_PATH = "/contents/generations/tasks";

function dataUrl(path: string): string {
  const mime = mimeForPath(path, "image/png");
  return `data:${mime};base64,${readFileSync(path).toString("base64")}`;
}

/** 把生成参数拼成方舟要求的文本后缀（--duration 5 --ratio 16:9 …） */
function withParams(prompt: string, options: Record<string, unknown>): string {
  const parts: string[] = [];
  const resolution = typeof options.resolution === "string" ? options.resolution : "";
  if (resolution) parts.push(`--resolution ${resolution}`);
  if (options.durationSeconds !== undefined) parts.push(`--duration ${Number(options.durationSeconds)}`);
  if (typeof options.aspectRatio === "string" && options.aspectRatio) parts.push(`--ratio ${options.aspectRatio}`);
  if (options.fps !== undefined) parts.push(`--fps ${Number(options.fps)}`);
  if (options.camerafixed !== undefined) parts.push(`--camerafixed ${options.camerafixed ? "true" : "false"}`);
  if (options.watermark !== undefined) parts.push(`--watermark ${options.watermark ? "true" : "false"}`);
  return parts.length ? `${prompt} ${parts.join(" ")}` : prompt;
}

function headers(ctx: AdapterContext) {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${ctx.secret ?? ""}`,
  };
}

/** 轮询/下载遇到临时断网时退避重试；任务已提交后不能因为一次抖动就丢掉远端成果。 */
async function fetchWithRetry(
  ctx: AdapterContext,
  url: string,
  init: RequestInit,
  attempts = 4,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await ctx.fetch(url, { ...init, signal: ctx.signal });
      const retryable = [408, 425, 429, 500, 502, 503, 504].includes(response.status);
      if (retryable && attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 800 * 2 ** (attempt - 1)));
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 800 * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

type ArkReference = { role: string; path: string; itemType?: string };

const ARK_R2V_MIN_SECONDS = 10;
const ARK_R2V_MAX_SECONDS = 15;

/**
 * Seedance 参考图模式（r2v）只接受 10–15 秒。
 * 分镜在重拆前可能仍有 42/45 秒的历史时长；这里自动收敛，
 * 避免把上游旧数据直接变成供应商 400。
 */
function normalizeReferenceDuration(options: Record<string, unknown>, hasReferences: boolean): {
  options: Record<string, unknown>;
  changed: boolean;
  requested: number;
  applied: number;
} {
  const requested = Math.max(1, Math.round(Number(options.durationSeconds ?? ARK_R2V_MIN_SECONDS)));
  if (!hasReferences) return { options, changed: false, requested, applied: requested };
  const applied = Math.min(ARK_R2V_MAX_SECONDS, Math.max(ARK_R2V_MIN_SECONDS, requested));
  return {
    options: applied === requested ? options : { ...options, durationSeconds: applied },
    changed: applied !== requested,
    requested,
    applied,
  };
}

function buildArkContent(
  prompt: string,
  options: Record<string, unknown>,
  references: ArkReference[],
  defaultRefRole: string,
): Record<string, unknown>[] {
  const content: Record<string, unknown>[] = [
    { type: "text", text: withParams(prompt, options) },
  ];
  // 方舟只对首帧/尾帧有特殊角色，其余参考图通过统一角色提交，具体用途写在提示词中。
  const frameRoles = new Set(["first_frame", "last_frame"]);
  for (const ref of references) {
    content.push({
      type: "image_url",
      image_url: { url: dataUrl(ref.path) },
      role: frameRoles.has(ref.role) ? ref.role : defaultRefRole,
    });
  }
  return content;
}

function privacyContentIndexes(text: string): number[] {
  if (!/InputImageSensitiveContentDetected|PrivacyInformation/i.test(text)) return [];
  const indexes = [...text.matchAll(/content\[(\d+)\]/gi)]
    .map((match) => Number(match[1]))
    .filter((index) => Number.isInteger(index));
  return [...new Set(indexes)];
}

async function buildEnhancedPrivacyImage(sourcePath: string, level: number, dataDir = ASSET_DIR, signal?: AbortSignal): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const outputDir = join(dataDir, "privacy-fallback");
  mkdirSync(outputDir, { recursive: true });
  const outputPath = join(outputDir, `${Date.now()}-${basename(sourcePath)}`);
  const script = join(ROOT, "scripts", "privacy-mask-enhanced.py");
  let result: { stdout: string; stderr: string };
  try { result = await captureObservedProcess(
    PYTHON_EXECUTABLE,
    [script, sourcePath, outputPath, "--level", String(level)],
    { cwd: ROOT, timeoutMs: 60_000, signal },
  ); } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  const lastLine = (result.stdout ?? "").trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
  let parsed: { ok?: boolean; error?: string; variant?: string; remainingFaces?: number } = {};
  try {
    parsed = JSON.parse(lastLine) as typeof parsed;
  } catch {
    return { ok: false, error: (result.stderr || result.stdout || "增强遮罩没有返回合法结果").trim() };
  }
  if (parsed.ok !== true) {
    return { ok: false, error: parsed.error || (result.stderr || "增强遮罩失败").trim() };
  }
  return { ok: true, path: outputPath };
}

async function postArkTask(
  ctx: AdapterContext,
  url: string,
  model: string,
  content: Record<string, unknown>[],
): Promise<{ response: Response; text: string }> {
  const response = await ctx.fetch(url, {
    method: "POST",
    headers: headers(ctx),
    body: JSON.stringify({ model, content }),
    signal: ctx.signal,
  });
  return { response, text: await response.text() };
}

async function submit(
  ctx: AdapterContext,
  request: WorkerRequest,
): Promise<AdapterResult<{ taskId: string; raw?: unknown }>> {
  const baseUrl = cfg(ctx.profile, "baseUrl", DEFAULT_BASE);
  const model = cfg(ctx.profile, "model", "doubao-seedance-1-0-pro-250528");
  const options = request.options ?? {};

  // 参考图以内联 data URL 传递；图号和提示词中的说明保持一一对应。
  const defaultRefRole = cfg(ctx.profile, "referenceRole", "reference_image");
  const references: ArkReference[] =
    cfg(ctx.profile, "sendReferenceImage", "true") === "true"
      ? (request.referenceImages ?? []).filter(
          (ref): ref is ArkReference => Boolean(ref.path),
        )
      : [];
  const duration = normalizeReferenceDuration(options, references.length > 0);
  const effectiveOptions = duration.options;
  if (duration.changed) {
    ctx.log("方舟参考图模式时长已自动适配", {
      requestedSeconds: duration.requested,
      appliedSeconds: duration.applied,
      supportedRange: [ARK_R2V_MIN_SECONDS, ARK_R2V_MAX_SECONDS],
    });
  }
  let content = buildArkContent(request.prompt, effectiveOptions, references, defaultRefRole);
  const submitUrl = joinUrl(baseUrl, cfg(ctx.profile, "submitPath", SUBMIT_PATH));

  let response: Response;
  let text: string;
  try {
    ({ response, text } = await postArkTask(ctx, submitUrl, model, content));
  } catch (error) {
    return { ok: false, error: { code: "NETWORK_ERROR", message: String(error), retryable: true } };
  }

  // 方舟可能一次点名多张参考图。每一轮只增强本轮报错涉及的全部图片，
  // 保持图号与顺序不变，最多自动重试两轮；400 拦截不会产生生成费用。
  const enhancementAttempts = new Map<number, { level: number; originalPath: string }>();
  for (let round = 0; round < 3 && !response.ok; round += 1) {
    const flaggedContentIndexes = privacyContentIndexes(text);
    const pending = flaggedContentIndexes
      .map((contentIndex) => ({ contentIndex, refIndex: contentIndex - 1 }))
      .filter(({ refIndex }) => refIndex >= 0 && refIndex < references.length && (enhancementAttempts.get(refIndex)?.level ?? 0) < 3);
    if (pending.length === 0) break;

    const enhancedItems: { contentIndex: number; refIndex: number; path: string; role: string; itemType: string; level: number }[] = [];
    for (const item of pending) {
      const flagged = references[item.refIndex];
      const previousAttempt = enhancementAttempts.get(item.refIndex);
      const originalPath = previousAttempt?.originalPath ?? flagged.path;
      const nextLevel = (previousAttempt?.level ?? 0) + 1;
      const enhanced = await withMediaWork("ark-reference-preparation", ctx.jobId ?? originalPath, `${originalPath}:${nextLevel}`,
        async (progress) => { progress("处理通道参考图副本"); return buildEnhancedPrivacyImage(originalPath, nextLevel, ctx.dataDir, ctx.signal); });
      if (ctx.signal.aborted) return { ok: false, error: { code: "ARK_CANCELLED", message: "任务已取消，未继续提交", retryable: false } };
      if (!enhanced.ok) {
        ctx.log("方舟隐私审核拦截后的增强遮罩失败", { contentIndex: item.contentIndex, error: enhanced.error });
        continue;
      }
      references[item.refIndex] = { ...flagged, path: enhanced.path };
      enhancementAttempts.set(item.refIndex, { level: nextLevel, originalPath });
      enhancedItems.push({
        contentIndex: item.contentIndex,
        refIndex: item.refIndex,
        path: enhanced.path,
        role: flagged.role,
        itemType: flagged.itemType ?? "",
        level: nextLevel,
      });
    }
    if (enhancedItems.length === 0) break;

    content = buildArkContent(request.prompt, effectiveOptions, references, defaultRefRole);
    ctx.log("方舟隐私审核拦截，已对全部报错参考图增强遮罩并重试", {
      round: round + 1,
      items: enhancedItems,
    });
    try {
      ({ response, text } = await postArkTask(ctx, submitUrl, model, content));
    } catch (error) {
      return { ok: false, error: { code: "NETWORK_ERROR", message: String(error), retryable: true } };
    }
  }

  if (!response.ok) {
    const privacyIndexes = privacyContentIndexes(text);
    const isPrivacy = privacyIndexes.length > 0;
    return {
      ok: false,
      error: {
        code: isPrivacy ? "INPUT_IMAGE_PRIVACY_REJECTED" : `HTTP_${response.status}`,
        message: isPrivacy
          ? `方舟仍将参考图判定为可能包含真人，已尝试增强全部被点名参考图的局部遮罩。${text.slice(0, 500)}`
          : text.slice(0, 600) || `提交失败 ${response.status}`,
        retryable: response.status === 429 || response.status >= 500,
      },
    };
  }
  let parsed: { id?: string; error?: { message?: string } };
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: { code: "INVALID_JSON", message: "提交响应不是合法 JSON" } };
  }
  if (!parsed.id) {
    return {
      ok: false,
      error: { code: "NO_TASK_ID", message: parsed.error?.message ?? "供应商未返回任务 id", raw: parsed },
    };
  }
  ctx.log("视频任务已提交", { taskId: parsed.id, model });
  return { ok: true, output: { taskId: parsed.id, raw: parsed }, meta: { model } };
}

async function poll(
  ctx: AdapterContext,
  taskId: string,
): Promise<AdapterResult<{ done: boolean; progress?: number; output?: SyncOutput; raw?: unknown }>> {
  const baseUrl = cfg(ctx.profile, "baseUrl", DEFAULT_BASE);
  const path = `${cfg(ctx.profile, "submitPath", SUBMIT_PATH)}/${encodeURIComponent(taskId)}`;

  let response: Response;
  try {
    response = await fetchWithRetry(ctx, joinUrl(baseUrl, path), { headers: headers(ctx) });
  } catch (error) {
    return { ok: false, error: { code: "NETWORK_ERROR", message: String(error), retryable: true } };
  }
  const text = await response.text();
  if (!response.ok) {
    return {
      ok: false,
      error: {
        code: `HTTP_${response.status}`,
        message: text.slice(0, 400) || `查询失败 ${response.status}`,
        retryable: response.status === 429 || response.status >= 500,
      },
    };
  }
  let parsed: {
    status?: string;
    progress?: number;
    content?: { video_url?: string };
    error?: { message?: string; code?: string };
  };
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: { code: "INVALID_JSON", message: "查询响应不是合法 JSON" } };
  }

  const status = (parsed.status ?? "").toLowerCase();
  if (status === "failed" || status === "cancelled") {
    return {
      ok: false,
      error: {
        code: parsed.error?.code ?? "PROVIDER_FAILED",
        message: parsed.error?.message ?? `供应商任务失败（${status}）`,
        raw: parsed,
      },
    };
  }
  if (status !== "succeeded") {
    return { ok: true, output: { done: false, progress: parsed.progress, raw: parsed } };
  }

  const url = parsed.content?.video_url;
  if (!url) {
    return { ok: false, error: { code: "NO_VIDEO_URL", message: "任务成功但没有返回视频地址", raw: parsed } };
  }
  const downloaded = await downloadBytesWithRetry(ctx, url, { attempts: 4, timeoutMs: 120_000 });
  if (!downloaded.ok) {
    return {
      ok: false,
      error: { code: "DOWNLOAD_FAILED", message: `视频下载失败：${downloaded.message}`, retryable: downloaded.retryable },
    };
  }
  const bytes = downloaded.bytes;
  const path2 = assetPath(ctx.dataDir, ctx.jobId ?? ctx.profile.id, ".mp4");
  await mkdir(dirname(path2), { recursive: true });
  await writeFile(path2, bytes);
  // 时长与分辨率都以实际文件为准，不用请求参数猜
  const probed = await withMediaWork("video-download-probe", ctx.jobId ?? taskId, path2,
    async (progress) => {
      progress("核验方舟原文件尺寸时长");
      const media = await probeVideo(path2, ctx.signal);
      if (!media.width || !media.height || !media.durationMs) throw new Error("原文件没有有效视频元信息");
      return media;
    }).catch(() => ({} as Awaited<ReturnType<typeof probeVideo>>));
  if (ctx.signal.aborted) return { ok: false, error: { code: "ARK_CANCELLED", message: "任务已取消，原文件保留但不写入成果", retryable: false } };
  if (!probed.width || !probed.height || !probed.durationMs)
    return { ok: false, error: { code: "VIDEO_METADATA_FAILED", message: "方舟原文件无法读取有效视频尺寸/时长，请回收原任务，不得重新付费提交", retryable: true } };
  ctx.log("视频已落盘", { path: path2, bytes: bytes.byteLength, ...probed });
  return {
    ok: true,
    output: {
      done: true,
      output: {
        kind: "file",
        path: path2,
        mime: "video/mp4",
        bytes: bytes.byteLength,
        width: probed.width,
        height: probed.height,
        durationMs: probed.durationMs,
        raw: parsed,
      },
      raw: parsed,
    },
    meta: { sha256: sha256Hex(bytes) },
  };
}

export const volcengineArkVideoAdapter: ProviderAdapter = {
  id: "volcengine-ark-video",
  label: "火山方舟 · 视频生成（异步轮询）",
  capability: "video",
  execution: "async-poll",
  validate(profile) {
    const missing: string[] = [];
    if (!cfg(profile, "baseUrl", DEFAULT_BASE)) missing.push("config.baseUrl");
    if (!cfg(profile, "model", "doubao-seedance-1-0-pro-250528")) missing.push("config.model");
    if (!profile.secretRef) missing.push("secretRef（密钥标识，仅用于提示）");
    return missing;
  },
  estimate(profile, request) {
    const seconds = Number(request.options?.durationSeconds ?? 5);
    const perSecond = profile.pricing?.microsPerUnit ?? 0;
    return { micros: Math.round(perSecond * seconds), unit: profile.pricing?.unit ?? "second" };
  },
  submit,
  poll,
  // 方舟的模型名要在控制台确认；这里给的是默认值，取不到列表时界面会把它作为候选
  modelSuggestions: ["doubao-seedance-1-0-pro-250528"],
  async testConnection(ctx) {
    return fetchOpenAiModelList(ctx, cfg(ctx.profile, "baseUrl", DEFAULT_BASE), cfg(ctx.profile, "modelsPath", "/models"));
  },
  configFields: [
    { key: "modelsPath", label: "模型列表路径", placeholder: "/models", help: "用于「测试连接」拉取模型下拉；方舟可能不支持" },
    { key: "baseUrl", label: "接入地址", placeholder: "https://ark.cn-beijing.volces.com/api/v3" },
    { key: "model", label: "模型", placeholder: "doubao-seedance-1-0-pro-250528" },
    { key: "submitPath", label: "任务路径", placeholder: "/contents/generations/tasks" },
    { key: "referenceRole", label: "参考图角色", placeholder: "reference_image", help: "方舟只对首/尾帧有特殊角色，其余按此值提交" },
  ],
};
