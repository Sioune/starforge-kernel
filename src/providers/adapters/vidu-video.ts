import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  AdapterContext,
  AdapterResult,
  ProviderAdapter,
  SyncOutput,
  WorkerRequest,
} from "../types.ts";
import { prepareReferenceImage } from "../../reference-host.ts";
import { assetPath, cfg, joinUrl, sha256Hex } from "./shared.ts";
import { FFPROBE_EXECUTABLE } from "../../system-tools.ts";
import { captureObservedProcess } from "../../runtime/process-watchdog.ts";
import { withMediaWork } from "../../runtime/media-work.ts";

const DEFAULT_BASE = "https://api.vidu.com/ent/v2";
const DEFAULT_MODEL = "viduq3-turbo";

export const VIDU_VIDEO_MODELS = [
  "viduq3-pro-fast",
  "viduq3-turbo",
  "viduq3-pro",
  "viduq3-mix",
  "viduq3",
  "viduq2-pro-fast",
  "viduq2-pro",
  "viduq2-turbo",
  "viduq2",
  "viduq1",
  "viduq1-classic",
  "vidu2.0",
] as const;

type ViduMode = "first-frame" | "multi-reference" | "text-to-video" | "auto";

const MODELS_BY_MODE: Record<Exclude<ViduMode, "auto">, Set<string>> = {
  "first-frame": new Set([
    "viduq3-pro-fast", "viduq3-turbo", "viduq3-pro",
    "viduq2-pro-fast", "viduq2-pro", "viduq2-turbo",
    "viduq1", "viduq1-classic", "vidu2.0",
  ]),
  "multi-reference": new Set([
    "viduq3-mix", "viduq3-turbo", "viduq3", "viduq2-pro", "viduq2", "viduq1", "vidu2.0",
  ]),
  "text-to-video": new Set(["viduq3-turbo", "viduq3-pro", "viduq2", "viduq1"]),
};

function boolConfig(profile: AdapterContext["profile"], key: string, fallback: boolean): boolean {
  const value = profile.config[key];
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    if (["true", "1", "yes", "on"].includes(value.trim().toLowerCase())) return true;
    if (["false", "0", "no", "off"].includes(value.trim().toLowerCase())) return false;
  }
  return fallback;
}

function headers(ctx: AdapterContext) {
  return {
    "content-type": "application/json",
    authorization: `Token ${ctx.secret ?? ""}`,
  };
}

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function providerMessage(parsed: Record<string, unknown> | undefined, text: string, fallback: string): string {
  const error = parsed?.error;
  if (error && typeof error === "object") {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === "string" && message) return message;
  }
  for (const key of ["message", "detail", "err_msg"]) {
    const value = parsed?.[key];
    if (typeof value === "string" && value) return value;
  }
  return text.trim().slice(0, 700) || fallback;
}

function requestDuration(request: WorkerRequest): number {
  const raw = Number(request.options?.durationSeconds ?? 5);
  return Number.isFinite(raw) ? Math.round(raw) : 5;
}

function validateDuration(model: string, mode: ViduMode, duration: number): string | undefined {
  if (model === "vidu2.0") {
    const allowed = mode === "multi-reference" ? [4] : [4, 8];
    return allowed.includes(duration) ? undefined : `${model} 的${mode === "multi-reference" ? "多参考图" : "当前"}模式仅支持 ${allowed.join("/")} 秒`;
  }
  if (model.startsWith("viduq1")) return duration === 5 ? undefined : `${model} 仅支持 5 秒`;
  if (model.startsWith("viduq2")) return duration >= 1 && duration <= 10 ? undefined : `${model} 仅支持 1–10 秒`;
  if (model.startsWith("viduq3")) {
    const min = mode === "multi-reference" && model !== "viduq3-mix" ? 3 : 1;
    return duration >= min && duration <= 16 ? undefined : `${model} 的${mode === "multi-reference" ? "多参考图" : "当前"}模式仅支持 ${min}–16 秒`;
  }
  return undefined;
}

function modeFor(ctx: AdapterContext, request: WorkerRequest): ViduMode {
  const configured = cfg(ctx.profile, "generationMode", "first-frame") as ViduMode;
  if (configured !== "auto") return configured;
  return (request.referenceImages?.length ?? 0) > 0 ? "first-frame" : "text-to-video";
}

function endpointFor(mode: ViduMode): string {
  if (mode === "multi-reference") return "/reference2video";
  if (mode === "text-to-video") return "/text2video";
  return "/img2video";
}

function validateModeModel(model: string, mode: ViduMode): string | undefined {
  if (mode === "auto") return undefined;
  if (MODELS_BY_MODE[mode].has(model)) return undefined;
  const readable = mode === "first-frame" ? "首帧图生视频" : mode === "multi-reference" ? "多参考图生视频" : "纯文本生视频";
  return `模型 ${model} 不支持${readable}；请在配置中心更换模型或生成模式`;
}

function validateResolution(model: string, mode: ViduMode, resolution: string): string | undefined {
  let allowed = ["540p", "720p", "1080p"];
  if (model === "viduq3-pro-fast" || model === "viduq3-mix") allowed = ["720p", "1080p"];
  if (model === "viduq1" || model === "viduq1-classic") allowed = ["1080p"];
  if (model === "vidu2.0") allowed = mode === "multi-reference" ? ["360p", "720p"] : ["360p", "720p", "1080p"];
  return allowed.includes(resolution)
    ? undefined
    : `模型 ${model} 的当前模式不支持 ${resolution}；可选 ${allowed.join("/")}`;
}

async function referenceValues(
  request: WorkerRequest,
  mode: ViduMode,
  log: AdapterContext["log"],
  signal?: AbortSignal,
): Promise<AdapterResult<string[]>> {
  const references = mode === "first-frame"
    ? (request.referenceImages ?? []).slice(0, 1)
    : mode === "multi-reference"
      ? (request.referenceImages ?? [])
      : [];
  const values: string[] = [];
  let encodedCharacters = 0;
  for (const reference of references) {
    // 本机路径优先，避免旧临时 URL 已过期或当前穿透服务离线。
    if (reference.path) {
      const prepared = await prepareReferenceImage(reference.path, log, signal);
      if (!prepared.ok) return { ok: false, error: prepared.error };
      if (prepared.bytes.byteLength > 10 * 1024 * 1024) {
        return {
          ok: false,
          error: { code: "VIDU_REFERENCE_TOO_LARGE", message: `参考图 ${reference.title || reference.role} 压缩后仍超过 Vidu 10MB 上限` },
        };
      }
      const value = `data:${prepared.mime};base64,${prepared.bytes.toString("base64")}`;
      encodedCharacters += value.length;
      values.push(value);
      continue;
    }
    if (reference.url) {
      values.push(reference.url);
      continue;
    }
    return { ok: false, error: { code: "REFERENCE_SOURCE_MISSING", message: "Vidu 参考图既没有本机文件，也没有可用 URL" } };
  }
  // 图生视频官方要求整个 POST body 小于 20MB，预留提示词和 JSON 转义空间。
  if (mode === "first-frame" && encodedCharacters > 18 * 1024 * 1024) {
    return { ok: false, error: { code: "VIDU_REQUEST_TOO_LARGE", message: "首帧图片内联后超过 Vidu 请求体上限，请降低图片尺寸后重试" } };
  }
  return { ok: true, output: values };
}

function promptForMode(request: WorkerRequest, mode: ViduMode): string {
  // 通用参考图编排会在提示词末尾附上“附件 1/2/3…”清单。首帧模式实际只会
  // 发送附件 1，必须同步移除其余附件说明，否则模型会寻找根本不存在的参考图。
  const prompt = mode === "first-frame"
    ? request.prompt.replace(/\n?【实际参考附件映射（系统自动编排：[\s\S]*$/u, "")
      + "\n\n【唯一参考图】附件1是本镜已经批准的关键帧总图；保持其人物、场景、构图与画幅连续，只生成镜头内动作和运镜。"
    : request.prompt;
  return request.negativePrompt ? `${prompt}\n避免出现：${request.negativePrompt}` : prompt;
}

async function probeVideo(filePath: string, signal?: AbortSignal): Promise<{ durationMs?: number; width?: number; height?: number }> {
  try {
    const result = await captureObservedProcess(FFPROBE_EXECUTABLE, [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=width,height",
      "-show_entries", "format=duration",
      "-of", "json",
      filePath,
    ], { timeoutMs: 20_000, signal });
    const parsed = JSON.parse(result.stdout || "{}") as {
      streams?: { width?: number; height?: number }[];
      format?: { duration?: string };
    };
    const seconds = Number(parsed.format?.duration ?? "");
    return {
      width: parsed.streams?.[0]?.width,
      height: parsed.streams?.[0]?.height,
      durationMs: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined,
    };
  } catch {
    return {};
  }
}

async function submit(
  ctx: AdapterContext,
  request: WorkerRequest,
): Promise<AdapterResult<{ taskId: string; raw?: unknown }>> {
  const model = cfg(ctx.profile, "model", DEFAULT_MODEL);
  const mode = modeFor(ctx, request);
  const modeProblem = validateModeModel(model, mode);
  if (modeProblem) {
    return { ok: false, error: { code: "VIDU_MODEL_MODE_MISMATCH", message: modeProblem } };
  }
  const duration = requestDuration(request);
  const durationProblem = validateDuration(model, mode, duration);
  if (durationProblem) {
    return { ok: false, error: { code: "VIDU_DURATION_UNSUPPORTED", message: durationProblem } };
  }
  const resolution = cfg(ctx.profile, "resolution", "720p");
  const resolutionProblem = validateResolution(model, mode, resolution);
  if (resolutionProblem) {
    return { ok: false, error: { code: "VIDU_RESOLUTION_UNSUPPORTED", message: resolutionProblem } };
  }

  const referenceCount = request.referenceImages?.length ?? 0;
  if (mode === "first-frame" && referenceCount === 0) {
    return { ok: false, error: { code: "VIDU_FIRST_FRAME_REQUIRED", message: "Vidu 首帧图生视频需要至少 1 张关键帧参考图" } };
  }
  if (mode === "multi-reference" && (referenceCount < 1 || referenceCount > 7)) {
    return { ok: false, error: { code: "VIDU_REFERENCE_COUNT", message: `Vidu 多参考图模式需要 1–7 张参考图，当前为 ${referenceCount} 张` } };
  }
  const resolvedReferences = await referenceValues(request, mode, ctx.log, ctx.signal);
  if (ctx.signal.aborted) return { ok: false, error: { code: "VIDU_CANCELLED", message: "视频任务已取消，未提交", retryable: false } };
  if (!resolvedReferences.ok) return resolvedReferences;
  const images = resolvedReferences.output;
  const body: Record<string, unknown> = {
    model,
    prompt: promptForMode(request, mode),
    duration,
    resolution,
    off_peak: boolConfig(ctx.profile, "offPeak", false),
    payload: JSON.stringify({ source: "starforge-kernel", jobId: ctx.jobId ?? "" }),
  };
  // 文生视频的旧 Q1/Q2 接口不接受 audio 字段；其它两种模式以及 Q3 文生视频支持。
  if (mode !== "text-to-video" || model.startsWith("viduq3")) {
    body.audio = boolConfig(ctx.profile, "audio", true);
  }
  if (mode === "first-frame") {
    body.images = [images[0]];
    body.is_rec = false;
    const ignored = Math.max(0, (request.referenceImages?.length ?? 0) - 1);
    if (ignored > 0) {
      ctx.log("Vidu 首帧模式只提交关键帧，其他参考图不占供应商参考位", { submitted: 1, ignored });
    }
  } else if (mode === "multi-reference") {
    body.images = images;
    body.aspect_ratio = String(request.options?.aspectRatio ?? "3:4");
  } else {
    body.aspect_ratio = String(request.options?.aspectRatio ?? "3:4");
  }

  let response: Response;
  try {
    response = await ctx.fetch(joinUrl(cfg(ctx.profile, "baseUrl", DEFAULT_BASE), endpointFor(mode)), {
      method: "POST",
      headers: headers(ctx),
      body: JSON.stringify(body),
      signal: ctx.signal,
    });
  } catch (error) {
    return { ok: false, error: { code: "NETWORK_ERROR", message: `连接 Vidu 失败：${String(error)}`, retryable: true } };
  }
  const text = await response.text();
  const parsed = parseJson(text);
  if (!response.ok) {
    const auth = response.status === 401 || response.status === 403;
    return {
      ok: false,
      error: {
        code: auth ? "AUTH_FAILED" : `HTTP_${response.status}`,
        message: auth ? "Vidu Key 被拒绝，请检查配置中心填写的 Key" : providerMessage(parsed, text, `Vidu 提交失败 ${response.status}`),
        retryable: response.status === 429 || response.status >= 500,
        raw: parsed,
      },
    };
  }
  const taskId = typeof parsed?.task_id === "string" ? parsed.task_id : "";
  if (!taskId) {
    return { ok: false, error: { code: "NO_TASK_ID", message: providerMessage(parsed, text, "Vidu 没有返回 task_id"), raw: parsed } };
  }
  ctx.log("Vidu 视频任务已提交", { taskId, model, mode, duration, resolution: body.resolution, references: Array.isArray(body.images) ? body.images.length : 0 });
  return { ok: true, output: { taskId, raw: parsed }, meta: { model, mode } };
}

async function poll(
  ctx: AdapterContext,
  taskId: string,
): Promise<AdapterResult<{ done: boolean; progress?: number; output?: SyncOutput; raw?: unknown }>> {
  let response: Response;
  try {
    response = await ctx.fetch(
      joinUrl(cfg(ctx.profile, "baseUrl", DEFAULT_BASE), `/tasks/${encodeURIComponent(taskId)}/creations`),
      { headers: headers(ctx), signal: ctx.signal },
    );
  } catch (error) {
    return { ok: false, error: { code: "NETWORK_ERROR", message: `查询 Vidu 任务失败：${String(error)}`, retryable: true } };
  }
  const text = await response.text();
  const parsed = parseJson(text);
  if (!response.ok) {
    const auth = response.status === 401 || response.status === 403;
    return {
      ok: false,
      error: {
        code: auth ? "AUTH_FAILED" : `HTTP_${response.status}`,
        message: auth ? "Vidu Key 被拒绝，请检查配置中心填写的 Key" : providerMessage(parsed, text, `Vidu 查询失败 ${response.status}`),
        retryable: response.status === 429 || response.status >= 500,
        raw: parsed,
      },
    };
  }

  const state = String(parsed?.state ?? "").toLowerCase();
  if (state === "failed" || state === "cancelled") {
    return {
      ok: false,
      error: {
        code: typeof parsed?.err_code === "string" && parsed.err_code ? parsed.err_code : "VIDU_GENERATION_FAILED",
        message: providerMessage(parsed, text, `Vidu 任务${state === "cancelled" ? "已取消" : "生成失败"}`),
        raw: parsed,
      },
    };
  }
  if (state !== "success") {
    const progress = state === "processing" ? 65 : state === "queueing" ? 25 : 10;
    return { ok: true, output: { done: false, progress, raw: parsed } };
  }

  const creations = Array.isArray(parsed?.creations) ? parsed.creations as Record<string, unknown>[] : [];
  const videoUrl = creations.map((item) => item.url).find((url): url is string => typeof url === "string" && url.length > 0);
  if (!videoUrl) {
    return { ok: false, error: { code: "NO_VIDEO_URL", message: "Vidu 任务成功，但没有返回可下载的视频地址", raw: parsed } };
  }
  let download: Response;
  try {
    download = await ctx.fetch(videoUrl, { signal: ctx.signal });
  } catch (error) {
    return { ok: false, error: { code: "DOWNLOAD_FAILED", message: `下载 Vidu 成片失败：${String(error)}`, retryable: true } };
  }
  if (!download.ok) {
    return { ok: false, error: { code: "DOWNLOAD_FAILED", message: `下载 Vidu 成片失败 ${download.status}`, retryable: download.status >= 500 } };
  }
  const bytes = new Uint8Array(await download.arrayBuffer());
  if (bytes.byteLength === 0) {
    return { ok: false, error: { code: "EMPTY_VIDEO", message: "Vidu 返回了空视频文件" } };
  }
  const path = assetPath(ctx.dataDir, ctx.jobId ?? ctx.profile.id, ".mp4");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  const probed = await withMediaWork("video-download-probe", ctx.jobId ?? taskId, path,
    async (progress) => {
      progress("核验 Vidu 原文件尺寸时长");
      const media = await probeVideo(path, ctx.signal);
      if (!media.width || !media.height || !media.durationMs) throw new Error("原文件没有有效视频元信息");
      return media;
    }).catch(() => ({} as Awaited<ReturnType<typeof probeVideo>>));
  if (ctx.signal.aborted) return { ok: false, error: { code: "VIDU_CANCELLED", message: "视频任务已取消，原文件保留但不写入成果", retryable: false } };
  if (!probed.width || !probed.height || !probed.durationMs)
    return { ok: false, error: { code: "VIDEO_METADATA_FAILED", message: "Vidu 原文件无法读取有效视频尺寸/时长，请回收原任务，不得重新付费提交", retryable: true } };
  const credits = typeof parsed?.credits === "number" ? parsed.credits : undefined;
  ctx.log("Vidu 视频已下载回项目", { path, bytes: bytes.byteLength, credits, ...probed });
  return {
    ok: true,
    output: {
      done: true,
      output: {
        kind: "file",
        path,
        mime: "video/mp4",
        bytes: bytes.byteLength,
        width: probed.width,
        height: probed.height,
        durationMs: probed.durationMs,
        raw: parsed,
      },
      raw: parsed,
    },
    meta: { sha256: sha256Hex(bytes), ...(credits === undefined ? {} : { credits }) },
  };
}

export const viduVideoAdapter: ProviderAdapter = {
  id: "vidu-video",
  label: "Vidu · 官方视频 API（异步轮询）",
  capability: "video",
  execution: "async-poll",
  referenceDelivery: "inline-base64",
  validate(profile) {
    const problems: string[] = [];
    if (!cfg(profile, "baseUrl", DEFAULT_BASE)) problems.push("config.baseUrl");
    if (!cfg(profile, "model", DEFAULT_MODEL)) problems.push("config.model");
    if (!profile.secretRef) problems.push("secretRef（Vidu Key）");
    const mode = cfg(profile, "generationMode", "first-frame");
    if (!["first-frame", "multi-reference", "text-to-video", "auto"].includes(mode)) {
      problems.push("config.generationMode 只能是 first-frame / multi-reference / text-to-video / auto");
    }
    const modeProblem = validateModeModel(cfg(profile, "model", DEFAULT_MODEL), mode as ViduMode);
    if (modeProblem) problems.push(modeProblem);
    return problems;
  },
  estimate(profile, request) {
    const seconds = requestDuration(request);
    const perSecond = profile.pricing?.microsPerUnit ?? 0;
    return { micros: Math.round(perSecond * seconds), unit: profile.pricing?.unit ?? "second" };
  },
  submit,
  poll,
  modelSuggestions: [...VIDU_VIDEO_MODELS],
  async testConnection(ctx) {
    let response: Response;
    try {
      response = await ctx.fetch(joinUrl(cfg(ctx.profile, "baseUrl", DEFAULT_BASE), "/credits?show_detail=false"), {
        headers: headers(ctx),
        signal: ctx.signal,
      });
    } catch (error) {
      return { ok: false, error: { code: "NETWORK_ERROR", message: `连不上 Vidu：${String(error)}`, retryable: true } };
    }
    const text = await response.text();
    const parsed = parseJson(text);
    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: { code: "AUTH_FAILED", message: "Vidu Key 被拒绝（401/403），请检查 Key 是否正确" } };
    }
    if (!response.ok) {
      return { ok: false, error: { code: `HTTP_${response.status}`, message: providerMessage(parsed, text, `Vidu 返回 ${response.status}`) } };
    }
    const remains = Array.isArray(parsed?.remains)
      ? parsed.remains as Record<string, unknown>[]
      : Array.isArray(parsed?.remaining_credits)
        ? parsed.remaining_credits as Record<string, unknown>[]
        : [];
    const credits = remains.reduce((sum, item) => sum + (Number(item.credit_remain) || 0), 0);
    const concurrency = remains.reduce((sum, item) => sum + (Number(item.concurrency_limit) || 0), 0);
    const noteParts = [credits > 0 ? `可用积分 ${credits}` : "Key 验证通过"];
    if (concurrency > 0) noteParts.push(`并发额度 ${concurrency}`);
    return { ok: true, output: { models: [...VIDU_VIDEO_MODELS], note: noteParts.join(" · ") } };
  },
  configFields: [
    { key: "baseUrl", label: "接入地址", placeholder: DEFAULT_BASE },
    { key: "model", label: "模型", placeholder: DEFAULT_MODEL, help: "默认 Q3 Turbo，兼顾长时长、速度与音画同步。" },
    {
      key: "generationMode",
      label: "生成模式",
      kind: "select",
      options: [
        { value: "first-frame", label: "首帧图生视频（推荐）" },
        { value: "multi-reference", label: "多参考图生视频（1–7 张）" },
        { value: "text-to-video", label: "纯文本生视频" },
        { value: "auto", label: "自动：有图走首帧、无图走文本" },
      ],
      help: "首帧模式最适合现有 3:4 漫剧：只提交本镜关键帧，其余资产已在关键帧生成阶段完成融合。",
    },
    {
      key: "resolution",
      label: "清晰度",
      kind: "select",
      options: [
        { value: "540p", label: "540P" },
        { value: "720p", label: "720P（推荐）" },
        { value: "1080p", label: "1080P" },
      ],
    },
    {
      key: "audio",
      label: "同步生成声音",
      kind: "select",
      options: [
        { value: "true", label: "开启（推荐）" },
        { value: "false", label: "关闭" },
      ],
      help: "Q3 支持随视频生成对白与音效。",
    },
    {
      key: "offPeak",
      label: "低峰省积分模式",
      kind: "select",
      options: [
        { value: "false", label: "关闭（立即排队）" },
        { value: "true", label: "开启（可能等待较久）" },
      ],
      help: "低峰任务价格较低，但官方允许最长 48 小时完成。",
    },
  ],
};
