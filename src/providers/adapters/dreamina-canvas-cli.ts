import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { captureObservedProcess } from "../../runtime/process-watchdog.ts";
import { withMediaWork } from "../../runtime/media-work.ts";
import { FFPROBE_EXECUTABLE } from "../../system-tools.ts";
import { jimengPreparationIssue } from "../../engine/jimeng-input-eligibility.ts";
import type {
  AdapterContext,
  AdapterResult,
  ProviderAdapter,
  SyncOutput,
  WorkerRequest,
} from "../types.ts";
import { assetPath, cfg, cfgNumber, sha256Hex } from "./shared.ts";

/**
 * Dreamina canvas CLI (dreamina-canvas) adapter for Jimeng video generation.
 *
 * The CLI is the official account-authenticated interface. We keep the same
 * Starforge safety fences as ordinary video jobs, but replace the fragile
 * browser DOM driving with CLI upload / node create / operation wait / download.
 */

export const DREAMINA_CLI_ADAPTER_ID = "dreamina-canvas-cli";
export const DREAMINA_CLI_PROFILE_ID = "video-jimeng-cli";
export const DREAMINA_CLI_DEFAULT_MODEL = "seedance_2.6_flash";

type CliModel = {
  id: string;
  display: string;
  images: number;
  maxDuration: number;
  resolutions: string[];
};

const CLI_MODELS: CliModel[] = [
  { id: "seedance_2.6_flash", display: "Seedance 2.6 Flash", images: 10, maxDuration: 30, resolutions: ["720p", "1080p"] },
  { id: "seedance_2.5", display: "Seedance 2.5", images: 30, maxDuration: 30, resolutions: ["480p", "720p", "1080p", "4k"] },
  { id: "seedance_2.0_mini", display: "Seedance 2.0 mini", images: 9, maxDuration: 15, resolutions: ["480p", "720p"] },
  { id: "seedance_2.5_draft", display: "Seedance 2.5 (样片模式)", images: 30, maxDuration: 30, resolutions: ["480p"] },
];

function modelKey(value: string): string {
  return value.trim().toLowerCase().replace(/^即梦\s*/u, "").replace(/[（）()\s_]/gu, "");
}

export function resolveCliModel(value: unknown): CliModel | undefined {
  const raw = String(value ?? "").trim();
  if (!raw) return undefined;
  const key = modelKey(raw);
  return CLI_MODELS.find(model => model.id === raw.toLowerCase() || modelKey(model.id) === key
    || modelKey(model.display) === key);
}

/** Both providers consume the same UI model choices and reference packing. */
export function isDreaminaCliAdapter(adapter: unknown): boolean {
  return adapter === DREAMINA_CLI_ADAPTER_ID;
}

export function isJimengVideoAdapter(adapter: unknown): boolean {
  return adapter === "jimeng-browser" || adapter === DREAMINA_CLI_ADAPTER_ID;
}

function cliExecutable(profile: AdapterContext["profile"]): string {
  const configured = cfg(profile, "cliPath");
  if (configured) return configured;
  const env = process.env.DREAMINA_CANVAS_CLI?.trim();
  if (env) return env;
  const candidate = join(process.env.USERPROFILE ?? homedir(), "bin", "dreamina-canvas.exe");
  return existsSync(candidate) ? candidate : "dreamina-canvas";
}

type CliProcessResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  timedOut?: boolean;
  aborted?: boolean;
};

function runCliProcess(executable: string, args: string[], options: { timeoutMs: number; signal?: AbortSignal }): Promise<CliProcessResult> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdout = "";
    let stderr = "";
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (result: CliProcessResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolvePromise(result);
    };
    const kill = () => {
      try { child?.kill("SIGKILL"); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, Math.max(1000, options.timeoutMs));
    const onAbort = () => { aborted = true; kill(); };
    if (options.signal?.aborted) { aborted = true; resolvePromise({ exitCode: null, stdout, stderr, aborted: true }); return; }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      child = spawn(executable, args, { windowsHide: true, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      finish({ exitCode: null, stdout, stderr, error: String(error) });
      return;
    }
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout = (stdout + chunk).slice(-8_000_000); });
    child.stderr?.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-1_000_000); });
    child.once("error", (error) => finish({ exitCode: null, stdout, stderr, error: String(error) }));
    child.once("close", (code) => finish({ exitCode: timedOut || aborted ? null : code, stdout, stderr,
      ...(timedOut ? { timedOut: true } : {}), ...(aborted ? { aborted: true } : {}) }));
  });
}

function parseCliJson(stdout: string): Record<string, unknown> | undefined {
  const text = stdout.replace(/^\uFEFF/u, "").trim();
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  } catch { /* try the last JSON object below */ }
  for (const line of text.split(/\r?\n/u).reverse()) {
    const candidate = line.trim();
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch { /* continue */ }
  }
  return undefined;
}

function cliError(parsed: Record<string, unknown> | undefined, stderr: string, fallback: string): string {
  const error = parsed?.error as Record<string, unknown> | undefined;
  if (error && typeof error === "object") {
    const message = typeof error.message === "string" ? error.message : "";
    const diagnostics = Array.isArray(error.diagnostics) ? error.diagnostics as { detail?: unknown }[] : [];
    const detail = diagnostics.map(d => typeof d.detail === "string" ? d.detail : "").filter(Boolean).join("；");
    if (message || detail) return [message, detail].filter(Boolean).join("：").slice(0, 1200);
  }
  const message = typeof parsed?.message === "string" ? parsed.message : "";
  if (message) return message.slice(0, 1200);
  const text = stderr.trim();
  return (text || fallback).slice(0, 1200);
}

function cliFailure(parsed: Record<string, unknown> | undefined, stderr: string, fallback: string, code = "DREAMINA_CLI_FAILED") {
  const error = parsed?.error as Record<string, unknown> | undefined;
  const numericCode = error?.code;
  return { code: numericCode === undefined || numericCode === null ? code : `DREAMINA_${numericCode}`,
    message: cliError(parsed, stderr, fallback), retryable: false, raw: parsed };
}

function stableUuid(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex");
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

function statePath(ctx: AdapterContext): string {
  return join(ctx.dataDir, "dreamina-cli", `${ctx.jobId ?? "unknown"}.json`);
}

type CliJobState = {
  version: 1;
  jobId: string;
  projectId: string;
  submitId: string;
  nodeId?: string;
  acceptedAt?: string;
};

async function readState(ctx: AdapterContext): Promise<CliJobState | undefined> {
  try {
    const parsed = JSON.parse(await readFile(statePath(ctx), "utf8")) as CliJobState;
    return parsed?.version === 1 ? parsed : undefined;
  } catch { return undefined; }
}

async function writeState(ctx: AdapterContext, state: CliJobState): Promise<void> {
  const path = statePath(ctx);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(state), "utf8");
}

async function cli(ctx: AdapterContext, args: string[], timeoutMs: number): Promise<{
  run: CliProcessResult; parsed?: Record<string, unknown>;
}> {
  const profile = cfg(ctx.profile, "cliProfile", "default");
  const region = cfg(ctx.profile, "region", "cn");
  const run = await runCliProcess(cliExecutable(ctx.profile),
    [...args, "--profile", profile, "--region", region, "--non-interactive", "--format", "json"],
    { timeoutMs, signal: ctx.signal });
  // On a non-zero exit the CLI writes its structured error JSON to stderr
  // (stdout is empty). Parse the stderr fallback too; otherwise 40012 upload
  // retries were never reached and the pipeline only saw raw JSON text.
  return { run, parsed: parseCliJson(run.stdout) ?? parseCliJson(run.stderr) };
}

function cliTransport(err: { exitCode: number | null; timedOut?: boolean; aborted?: boolean }): string {
  if (err.aborted) return "即梦 CLI 被取消";
  if (err.timedOut || err.exitCode === null) return "即梦 CLI 本地执行超时或中断";
  return `即梦 CLI 退出码 ${err.exitCode}`;
}

async function probeVideo(filePath: string, signal?: AbortSignal): Promise<{ durationMs?: number; width?: number; height?: number }> {
  try {
    const result = await captureObservedProcess(FFPROBE_EXECUTABLE, [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=width,height:format=duration",
      "-of", "json", filePath,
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
  } catch { return {}; }
}

function requestPrompt(request: WorkerRequest): string {
  return request.negativePrompt ? `${request.prompt}\n\n避免出现：${request.negativePrompt}` : request.prompt;
}

async function uploadReference(ctx: AdapterContext, reference: NonNullable<WorkerRequest["referenceImages"]>[number], index: number): Promise<AdapterResult<string>> {
  const projectId = cfg(ctx.profile, "projectId");
  const path = reference.path ? resolve(reference.path) : "";
  let args: string[];
  let hash: string;
  if (path && existsSync(path)) {
    try { hash = sha256Hex(await readFile(path)); }
    catch (error) { return { ok: false, error: { code: "DREAMINA_CLI_REFERENCE_READ_FAILED", message: `参考图 ${index + 1} 无法读取：${String(error)}` } }; }
    args = ["resource", "upload", "--project-id", projectId, "--file", path, "--type", "image"];
  } else if (reference.url) {
    hash = sha256Hex(reference.url);
    args = ["resource", "upload", "--project-id", projectId, "--source-url", reference.url, "--type", "image"];
  } else {
    return { ok: false, error: { code: "REFERENCE_SOURCE_MISSING", message: `参考图 ${index + 1} 既没有本地文件，也没有可用 URL` } };
  }
  const resourceId = stableUuid(`dreamina-canvas-reference:${projectId}:${hash}`);
  const maxAttempts = 3;
  let lastResult: Awaited<ReturnType<typeof cli>> | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (ctx.signal.aborted) return { ok: false, error: { code: "DREAMINA_CLI_CANCELLED", message: "视频任务已取消，未提交", retryable: false } };
    const result = await cli(ctx, [...args, "--resource-id", resourceId], 180_000);
    lastResult = result;
    if (result.run.exitCode === 0) {
      const data = result.parsed?.data as { resourceId?: unknown; mediaType?: unknown } | undefined;
      const uploadedId = typeof data?.resourceId === "string" ? data.resourceId : "";
      if (!uploadedId) {
        return { ok: false, error: { code: "DREAMINA_CLI_UPLOAD_NO_ID",
          message: `参考图 ${index + 1} 上传成功但 CLI 没有返回 resourceId`, raw: result.parsed } };
      }
      if (data?.mediaType && data.mediaType !== "image") {
        return { ok: false, error: { code: "DREAMINA_CLI_UPLOAD_TYPE_MISMATCH",
          message: `参考图 ${index + 1} 上传后类型为 ${String(data.mediaType)}，不是图片` } };
      }
      ctx.log(`即梦 CLI 参考图 ${index + 1} 已上传`, { resourceId: uploadedId, attempt });
      return { ok: true, output: uploadedId };
    }
    const parsedError = result.parsed?.error as { code?: unknown } | undefined;
    const unconfirmed = Number(parsedError?.code) === 40012 || result.run.exitCode === 20
      || Boolean(result.run.timedOut);
    if (!unconfirmed) break;
    // An interrupted image upload is not a paid generation receipt. The CLI's
    // --resource-id is the documented idempotency key: check whether the
    // object already landed under our stable UUID; otherwise retry the same
    // upload (never create a new resource UUID or submit a new paid node).
    const existing = await cli(ctx, ["resource", "get", "--project-id", projectId,
      "--resource-id", resourceId], 30_000);
    const existingData = existing.parsed?.data as { type?: unknown; status?: unknown } | undefined;
    const existingFailed = /fail|error|reject|cancel/iu.test(String(existingData?.status ?? ""));
    if (existing.run.exitCode === 0 && existingData
      && (!existingData.type || existingData.type === "image") && !existingFailed) {
      ctx.log(`即梦 CLI 参考图 ${index + 1} 已按 resourceId 核对到远端素材，复用原上传`, { resourceId, attempt });
      return { ok: true, output: resourceId };
    }
    if (attempt < maxAttempts) {
      ctx.log(`即梦 CLI 参考图 ${index + 1} 上传结果未确认，复用同一 resourceId 重试`, { resourceId, attempt });
      await new Promise(resolve => setTimeout(resolve, attempt === 1 ? 1_500 : 4_000));
    }
  }
  const error = cliFailure(lastResult?.parsed, lastResult?.run.stderr ?? "",
    `${lastResult ? cliTransport(lastResult.run) : "未知错误"}：参考图 ${index + 1} 上传失败`);
  // A reset network transfer may still have left the stable upload session
  // open. Marking it retryable lets the normal bounded job retry reconcile it
  // through the same resourceId instead of parking the whole episode.
  if (lastResult && (lastResult.run.timedOut || lastResult.run.exitCode === 20
    || Number((lastResult.parsed?.error as { code?: unknown } | undefined)?.code) === 40012)) error.retryable = true;
  return { ok: false, error };
}

async function submit(ctx: AdapterContext, request: WorkerRequest): Promise<AdapterResult<{ taskId: string; raw?: unknown }>> {
  const jobId = ctx.jobId;
  const projectId = cfg(ctx.profile, "projectId");
  if (!jobId) return { ok: false, error: { code: "DREAMINA_CLI_JOB_MISSING", message: "CLI 视频任务缺少任务编号", retryable: false } };
  if (!projectId) return { ok: false, error: { code: "DREAMINA_CLI_PROJECT_MISSING", message: "即梦 CLI 组合缺少 config.projectId", retryable: false } };

  const issue = jimengPreparationIssue(jobId);
  if (issue) return { ok: false, error: { code: issue.split(":")[0] || "DREAMINA_CLI_INPUT_BLOCKED", message: issue, retryable: false } };

  const model = resolveCliModel(request.options?.browserModel ?? ctx.profile.config.model ?? DREAMINA_CLI_DEFAULT_MODEL);
  if (!model) return { ok: false, error: { code: "DREAMINA_CLI_MODEL_UNSUPPORTED",
    message: `即梦 CLI 通道不支持当前模型；请选择 Seedance 2.6 Flash 等受支持模型`, retryable: false } };
  const duration = Math.round(Number(request.options?.durationSeconds ?? 12));
  if (!Number.isFinite(duration) || duration < 4 || duration > model.maxDuration)
    return { ok: false, error: { code: "DREAMINA_CLI_DURATION_UNSUPPORTED",
      message: `${model.display} 仅支持 4–${model.maxDuration} 秒，当前为 ${String(request.options?.durationSeconds ?? 12)} 秒` } };
  const ratio = String(request.options?.aspectRatio ?? "3:4");
  if (!["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"].includes(ratio))
    return { ok: false, error: { code: "DREAMINA_CLI_RATIO_UNSUPPORTED", message: `即梦 CLI 不支持画幅 ${ratio}` } };
  const requestedResolution = cfg(ctx.profile, "resolution", model.id === "seedance_2.5_draft" ? "480p" : "720p").toLowerCase();
  const resolution = model.id === "seedance_2.5_draft" ? "480p" : requestedResolution;
  if (!model.resolutions.includes(resolution))
    return { ok: false, error: { code: "DREAMINA_CLI_RESOLUTION_UNSUPPORTED",
      message: `${model.display} 不支持 ${resolution}；可选 ${model.resolutions.join(" / ")}` } };
  const prompt = requestPrompt(request);
  if (!prompt.trim()) return { ok: false, error: { code: "DREAMINA_CLI_PROMPT_MISSING", message: "即梦 CLI 视频提示词为空" } };
  if (prompt.length > 15000) return { ok: false, error: { code: "DREAMINA_CLI_PROMPT_TOO_LONG", message: "即梦 CLI 提示词超过 15000 字符限制" } };
  const references = request.referenceImages ?? [];
  if (references.length < 1 || references.length > 10)
    return { ok: false, error: { code: "DREAMINA_CLI_REFERENCE_COUNT",
      message: `即梦 CLI m2v 需要 1–10 张参考图，当前为 ${references.length} 张` } };

  const submitId = stableUuid(`dreamina-canvas-submit:${jobId}`);
  const previous = await readState(ctx);
  if (previous?.acceptedAt && previous.submitId === submitId && previous.projectId === projectId) {
    ctx.log("即梦 CLI 原提交已受理，直接复用 submitId", { submitId });
    return { ok: true, output: { taskId: submitId } };
  }

  const resourceIds: string[] = [];
  for (let index = 0; index < references.length; index += 1) {
    if (ctx.signal.aborted) return { ok: false, error: { code: "DREAMINA_CLI_CANCELLED", message: "视频任务已取消，未提交", retryable: false } };
    const uploaded = await uploadReference(ctx, references[index]!, index);
    if (!uploaded.ok) return uploaded;
    resourceIds.push(uploaded.output);
  }
  if (ctx.signal.aborted) return { ok: false, error: { code: "DREAMINA_CLI_CANCELLED", message: "视频任务已取消，未提交", retryable: false } };

  const ceiling = Math.max(0, Math.round(cfgNumber(ctx.profile, "creditCeiling", 300)));
  const title = String(request.options?.jimengConversationTitle ?? `Starforge ${jobId}`).replace(/\s+/gu, " ").trim().slice(0, 200)
    || `Starforge ${jobId}`;
  const args = [
    "node", "create", "video",
    "--project-id", projectId,
    "--mode", "m2v",
    "--model", model.id,
    "--ratio", ratio,
    "--resolution", resolution,
    "--duration", String(duration),
    "--prompt", prompt,
    "--title", title,
    "--submit-id", submitId,
    "--run",
    ...(ceiling > 0 ? ["--credit-ceiling", String(ceiling)] : []),
    ...resourceIds.flatMap(resourceId => ["--ref", `res:${resourceId}`]),
  ];
  ctx.log("即梦 CLI 提交视频节点", { model: model.id, duration, ratio, resolution, references: resourceIds.length, submitId, ceiling });
  const result = await cli(ctx, args, 360_000);
  const data = result.parsed?.data as {
    node?: { nodeId?: unknown };
    submission?: { submitId?: unknown; state?: unknown; error?: unknown };
  } | undefined;
  const returnedSubmitId = typeof data?.submission?.submitId === "string" && data.submission.submitId
    ? data.submission.submitId : submitId;
  const nodeId = typeof data?.node?.nodeId === "string" ? data.node.nodeId : undefined;
  const accepted = result.run.exitCode === 0 && Boolean(data?.submission)
    && !["awaiting_confirmation", "rejected", "failed", "error"].includes(String(data?.submission?.state ?? "").toLowerCase());

  if (accepted) {
    await writeState(ctx, { version: 1, jobId, projectId, submitId: returnedSubmitId,
      ...(nodeId ? { nodeId } : {}), acceptedAt: new Date().toISOString() });
    ctx.log("即梦 CLI 已受理", { nodeId, submitId: returnedSubmitId, state: data?.submission?.state });
    return { ok: true, output: { taskId: returnedSubmitId, raw: result.parsed } };
  }

  if (result.run.exitCode === 10) {
    const quote = result.parsed?.data as { quote?: { maxCredits?: unknown } } | undefined;
    return { ok: false, error: { code: "DREAMINA_CLI_CREDIT_APPROVAL_REQUIRED",
      message: `即梦 CLI 需要积分批准（本次批准上限 ${ceiling}${quote?.quote?.maxCredits !== undefined ? `，报价 ${String(quote.quote.maxCredits)}` : ""}）；未提交`,
      retryable: false, raw: result.parsed } };
  }

  // A local CLI timeout can happen after the server accepted the submission.
  // Check that same submitId read-only before reporting failure; never blindly
  // resubmit a paid request.
  if (result.run.exitCode === 20 || result.run.timedOut) {
    const check = await cli(ctx, ["operation", "wait", submitId, "--project-id", projectId, "--timeout", "0"], 60_000);
    const state = String((check.parsed?.data as { state?: unknown } | undefined)?.state ?? "").toLowerCase();
    if (check.run.exitCode === 0 && state && !["absent", "unknown", "failed", "rejected"].includes(state)) {
      await writeState(ctx, { version: 1, jobId, projectId, submitId, ...(nodeId ? { nodeId } : {}), acceptedAt: new Date().toISOString() });
      return { ok: true, output: { taskId: submitId, raw: result.parsed } };
    }
    return { ok: false, error: { code: "DREAMINA_CLI_SUBMISSION_UNKNOWN",
      message: `${cliTransport(result.run)}；已保留 submitId ${submitId} 但无法确认是否受理，未重复提交`,
      retryable: false, raw: result.parsed } };
  }
  return { ok: false, error: cliFailure(result.parsed, result.run.stderr,
    `${cliTransport(result.run)}：即梦 CLI 提交失败`, "DREAMINA_CLI_SUBMIT_FAILED") };
}

function resourceFailure(resources: { state?: unknown; message?: unknown }[]): string | undefined {
  for (const resource of resources) {
    const state = String(resource.state ?? "").toLowerCase();
    if (/(fail|error|reject|cancel)/u.test(state)) return String(resource.message ?? state);
  }
  return undefined;
}

async function poll(ctx: AdapterContext, taskId: string): Promise<AdapterResult<{ done: boolean; progress?: number; output?: SyncOutput; raw?: unknown }>> {
  const projectId = cfg(ctx.profile, "projectId");
  if (!projectId) return { ok: false, error: { code: "DREAMINA_CLI_PROJECT_MISSING", message: "即梦 CLI 组合缺少 config.projectId", retryable: false } };
  type OperationData = { state?: unknown; resources?: { resourceId?: unknown; state?: unknown; message?: unknown; creditsAmount?: unknown }[] };
  const queryOperation = () => cli(ctx, ["operation", "wait", taskId, "--project-id", projectId, "--timeout", "0"], 45_000);
  let result = await queryOperation();
  let parsed = result.parsed;
  let data = parsed?.data as OperationData | undefined;
  for (let attempt = 2; attempt <= 3 && !data; attempt += 1) {
    const errorCode = Number((parsed?.error as { code?: unknown } | undefined)?.code);
    if (result.run.exitCode === 20 || errorCode === 40011 || result.run.aborted) break;
    // A structured non-timeout answer is authoritative (including a real
    // operation failure). Only retry an empty/timed-out local status query:
    // it says nothing about the already accepted paid remote generation.
    if (!result.run.timedOut && result.run.exitCode !== null && parsed) break;
    ctx.log("即梦 CLI 状态查询失败，保留原任务并重试查询", { taskId, attempt: attempt - 1,
      exitCode: result.run.exitCode, timedOut: result.run.timedOut === true });
    await new Promise(resolve => setTimeout(resolve, 500 * attempt));
    result = await queryOperation();
    parsed = result.parsed;
    data = parsed?.data as OperationData | undefined;
  }
  const state = String(data?.state ?? "").toLowerCase();
  const resources = Array.isArray(data?.resources) ? data.resources : [];
  const resourceError = resourceFailure(resources);

  if (/(fail|error|reject|cancel)/u.test(state) || resourceError) {
    return { ok: false, error: { code: "DREAMINA_CLI_GENERATION_FAILED",
      message: cliError(parsed, result.run.stderr, resourceError || "即梦 CLI 视频生成失败"), retryable: false, raw: parsed } };
  }
  if (state === "awaiting_confirmation") {
    return { ok: false, error: { code: "DREAMINA_CLI_APPROVAL_PENDING",
      message: `即梦 CLI 视频尚未提交，仍停在积分批准：${cliError(parsed, result.run.stderr, "awaiting_confirmation")}`, retryable: false, raw: parsed } };
  }
  // operation wait --timeout 0 is a single read. While the remote video is
  // still rendering the CLI exits 20 with error 40011 ("No final result ...").
  // That is a normal in-progress observation, not a failure: keep the same
  // submitId and poll again. Marking this failed would drop a paid result.
  if (result.run.exitCode === 20
    || Number((parsed?.error as { code?: unknown } | undefined)?.code) === 40011) {
    return { ok: true, output: { done: false, progress: /(run|process)/u.test(state) ? 0.65 : 0.45, raw: parsed } };
  }
  if (!data) {
    const transient = !result.run.aborted
      && (result.run.timedOut || result.run.exitCode === null || !parsed);
    if (transient) {
      // Never turn a local status-query timeout into a terminal failure for a
      // remote task that may still succeed. Keep polling the same submitId.
      ctx.log("即梦 CLI 状态查询暂不可用，保留原任务继续轮询", { taskId,
        exitCode: result.run.exitCode, timedOut: result.run.timedOut === true });
      return { ok: true, output: { done: false, progress: 0.45 } };
    }
    return { ok: false, error: cliFailure(parsed, result.run.stderr,
      `${cliTransport(result.run)}：即梦 CLI 状态查询失败`, "DREAMINA_CLI_STATUS_FAILED"),
    };
  }
  const successState = /(complete|success|done|finish|succeed)/u.test(state);
  const resource = resources.find(item => typeof item.resourceId === "string" && item.resourceId)
    ?? resources.find(item => /(success|complete|done)/u.test(String(item.state ?? "").toLowerCase()));
  if (!successState || !resource || typeof resource.resourceId !== "string") {
    return { ok: true, output: { done: false, progress: /(run|process)/u.test(state) ? 0.65 : 0.45, raw: parsed } };
  }
  const resourceState = String(resource.state ?? "").toLowerCase();
  if (resourceState && !/(success|complete|done|finish|succeed)/u.test(resourceState)) {
    return { ok: true, output: { done: false, progress: 0.75, raw: parsed } };
  }

  const jobId = ctx.jobId ?? taskId;
  const outputPath = existsSync(join(ctx.dataDir, "dreamina-cli"))
    ? join(ctx.dataDir, "dreamina-cli", `${jobId}-${resource.resourceId}.mp4`)
    : assetPath(ctx.dataDir, jobId, ".mp4");
  await mkdir(dirname(outputPath), { recursive: true });
  // `resource download` occasionally fails while copying a successfully
  // generated resource body to disk. The remote output is already paid for, so
  // retry only the download of the same resourceId (never the video model).
  // Also validate any pre-existing file: a partial from an earlier attempt
  // must be removed and downloaded again rather than treated as complete.
  let bytes: Uint8Array | undefined;
  let probed: { durationMs?: number; width?: number; height?: number } = {};
  const downloadAttempts = 3;
  for (let attempt = 1; attempt <= downloadAttempts; attempt += 1) {
    let existing = 0;
    try { existing = (await stat(outputPath)).size; } catch { /* not downloaded yet */ }
    if (!existing) {
      const download = await cli(ctx, ["resource", "download", resource.resourceId,
        "--project-id", projectId, "--output", outputPath], 300_000);
      if (download.run.exitCode !== 0) {
        await rm(outputPath, { force: true }).catch(() => {});
        const error = cliFailure(download.parsed, download.run.stderr,
          `${cliTransport(download.run)}：即梦 CLI 视频下载失败`, "DREAMINA_CLI_DOWNLOAD_FAILED");
        if (attempt < downloadAttempts) {
          ctx.log("即梦 CLI 视频下载失败，按同一 resourceId 重新下载", { resourceId: resource.resourceId, attempt,
            error: error.message.slice(0, 240) });
          await new Promise(resolve => setTimeout(resolve, 500 * attempt));
          continue;
        }
        if (download.run.timedOut || download.run.exitCode === 20 || download.run.exitCode === 1) error.retryable = true;
        return { ok: false, error };
      }
    }
    try { bytes = await readFile(outputPath); }
    catch (error) {
      await rm(outputPath, { force: true }).catch(() => {});
      if (attempt < downloadAttempts) continue;
      return { ok: false, error: { code: "DREAMINA_CLI_OUTPUT_MISSING",
        message: `即梦 CLI 下载后找不到本地视频：${String(error)}`, retryable: true } };
    }
    if (bytes.byteLength === 0) {
      await rm(outputPath, { force: true }).catch(() => {});
      if (attempt < downloadAttempts) continue;
      return { ok: false, error: { code: "DREAMINA_CLI_OUTPUT_EMPTY",
        message: "即梦 CLI 下载的视频文件为空", retryable: true } };
    }
    probed = {};
    try {
      probed = await withMediaWork("video-download-probe", jobId, outputPath,
        progress => { progress("核验即梦 CLI 原文件尺寸时长"); return probeVideo(outputPath, ctx.signal); });
    } catch { /* report missing metadata below */ }
    if (probed.width && probed.height && probed.durationMs) break;
    await rm(outputPath, { force: true }).catch(() => {});
    if (attempt < downloadAttempts) {
      ctx.log("即梦 CLI 下载文件尚未完整，按同一 resourceId 重新下载", { resourceId: resource.resourceId, attempt });
      continue;
    }
    return { ok: false, error: { code: "DREAMINA_CLI_VIDEO_METADATA_FAILED",
      message: "即梦 CLI 原视频无法读取有效尺寸/时长，保留原任务待恢复，不重新提交", retryable: true } };
  }
  if (!bytes || !probed.width || !probed.height || !probed.durationMs)
    return { ok: false, error: { code: "DREAMINA_CLI_VIDEO_METADATA_FAILED",
      message: "即梦 CLI 原视频无法读取有效尺寸/时长，保留原任务待恢复，不重新提交", retryable: true } };
  ctx.log("即梦 CLI 视频已下载回项目", { path: outputPath, bytes: bytes.byteLength, ...probed });
  const credits = typeof resource.creditsAmount === "number" ? resource.creditsAmount : undefined;
  return {
    ok: true,
    output: {
      done: true,
      output: {
        kind: "file", path: outputPath, mime: "video/mp4", bytes: bytes.byteLength,
        width: probed.width, height: probed.height, durationMs: probed.durationMs,
        raw: { provider: DREAMINA_CLI_ADAPTER_ID, projectId, submitId: taskId, resourceId: resource.resourceId,
          ...(credits === undefined ? {} : { credits }) },
      },
      raw: parsed,
    },
    meta: { sha256: sha256Hex(bytes), source: DREAMINA_CLI_ADAPTER_ID,
      ...(credits === undefined ? {} : { credits }) },
  };
}

export const dreaminaCanvasCliAdapter: ProviderAdapter = {
  id: DREAMINA_CLI_ADAPTER_ID,
  label: "即梦 CLI · Seedance（官方 dreamina-canvas）",
  capability: "video",
  execution: "async-poll",
  referenceDelivery: "multipart",
  modelSuggestions: CLI_MODELS.map(model => model.display),
  validate(profile) {
    const problems: string[] = [];
    if (!cfg(profile, "projectId")) problems.push("config.projectId（专用即梦画布 UUID）");
    const model = resolveCliModel(profile.config.model ?? "Seedance 2.6 Flash");
    if (!model) problems.push("config.model 必须是 CLI 支持的即梦视频模型");
    const executable = cliExecutable(profile);
    if ((executable.includes("/") || executable.includes("\\")) && !existsSync(executable))
      problems.push(`config.cliPath 找不到 dreamina-canvas：${executable}`);
    const ceiling = Number(profile.config.creditCeiling ?? 300);
    if (!Number.isFinite(ceiling) || ceiling < 0) problems.push("config.creditCeiling 必须是非负整数");
    return problems;
  },
  // Browser Jimeng jobs did not record a fiat estimate. The CLI ceiling is
  // denominated in Jimeng credits, not CNY micros, so do not turn a 300-credit
  // approval ceiling into a fake ¥300 cost in Starforge reports.
  estimate() { return { micros: 0, unit: "credits-unreported" }; },
  submit,
  poll,
  async testConnection(ctx) {
    const account = await cli(ctx, ["auth", "account"], 30_000);
    if (account.run.exitCode !== 0) {
      return { ok: false, error: cliFailure(account.parsed, account.run.stderr,
        `${cliTransport(account.run)}：无法确认 dreamina-canvas 登录状态`) };
    }
    const data = account.parsed?.data as { isVip?: boolean; availableCredits?: string | number } | undefined;
    const note = ["即梦 CLI 登录态有效", data?.isVip ? "会员有效" : "非会员",
      data?.availableCredits !== undefined ? `可用积分 ${String(data.availableCredits)}` : ""].filter(Boolean).join(" · ");
    return { ok: true, output: { models: CLI_MODELS.map(model => model.id), note } };
  },
  configFields: [
    { key: "cliPath", label: "dreamina-canvas 可执行文件", placeholder: "C:\\Users\\...\\bin\\dreamina-canvas.exe" },
    { key: "projectId", label: "Starforge 专用画布 ID", help: "CLI 只在这个画布写入节点，不切换你的当前画布。" },
    { key: "model", label: "默认模型", help: "可在分镜流水线里按 Seedance 2.6 Flash 等模型覆盖。" },
    { key: "resolution", label: "清晰度", placeholder: "720p", help: "视频节点使用 720p / 1080p；Seedance 2.5 样片模式固定 480p。" },
    { key: "creditCeiling", label: "单次积分批准上限", kind: "number", placeholder: "300" },
    { key: "cliProfile", label: "CLI 登录 profile", placeholder: "default" },
    { key: "region", label: "CLI 区域", placeholder: "cn" },
  ],
};
