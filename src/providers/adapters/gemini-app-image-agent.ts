import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AdapterContext,
  AdapterResult,
  ProviderAdapter,
  SyncOutput,
  WorkerRequest,
} from "../types.ts";
import { imageSize, mimeForPath } from "./shared.ts";

/**
 * Gemini App（Windows 桌面端）生图适配器。
 *
 * Gemini 消费端 App 没有本机 agentapi / HTTP API。这个适配器用 Windows UI
 * Automation 驱动可见的 Gemini App 窗口：新建对话 → 输入提示词 → 等图片
 * → 图片“更多选项 → 下载” → 保存到系统下载目录 → 取回文件。
 *
 * 它只用于 image 能力；Gemini纯血 的文本任务仍由 Antigravity agentapi 适配器执行。
 * UI 自动化需要交互式桌面且默认单并发（genimi-app-image lane = 1）。
 */

const DRIVER = fileURLToPath(new URL("./gemini-app-image-driver.ps1", import.meta.url));
const DEFAULT_TIMEOUT_MS = 1_800_000;
const DEFAULT_MAX_REFERENCES = 4;

type DriverOk = {
  ok: true;
  path: string;
  bytes?: number;
  downloadName?: string;
  uploadedReferences?: number;
  probe?: boolean;
  message?: string;
};
type DriverFail = { ok: false; code?: string; message?: string; retryable?: boolean };
type DriverReply = DriverOk | DriverFail;

function configText(ctx: AdapterContext, key: string): string {
  const value = ctx.profile.config[key];
  return typeof value === "string" ? value.trim() : "";
}

function configNumber(ctx: AdapterContext, key: string, fallback: number): number {
  const value = Number(ctx.profile.config[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The project's generic powershell knob may point at pwsh, but only Windows
 * PowerShell 5.1 ships the UIAutomation assemblies on this machine. */
function windowsPowerShell(): string {
  const explicit = process.env.KERNEL_GEMINI_APP_POWERSHELL?.trim();
  if (explicit) return explicit;
  const root = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  return join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function downloadsDirectory(ctx: AdapterContext): string {
  const configured = configText(ctx, "downloadsDir");
  if (configured) return configured;
  return join(process.env.USERPROFILE || homedir(), "Downloads");
}

function selectedReferences(ctx: AdapterContext, request: WorkerRequest): Array<{ path: string; title: string }> {
  const limit = Math.max(1, Math.floor(configNumber(ctx, "maxReferences", DEFAULT_MAX_REFERENCES)));
  const selected: Array<{ path: string; title: string }> = [];
  for (const ref of request.referenceImages ?? []) {
    const path = ref.path ? String(ref.path) : "";
    if (!path || !existsSync(path)) continue;
    selected.push({ path, title: ref.title || ref.role || "参考图" });
    if (selected.length >= limit) break;
  }
  return selected;
}

/** Add only image-generation guardrails; reference captions tell the model which
 * uploaded image is which without changing the task prompt semantics. */
export function buildGeminiAppPrompt(
  request: WorkerRequest,
  references: Array<{ path: string; title: string }>,
): string {
  const parts = [request.prompt.trim()];
  if (request.negativePrompt?.trim()) parts.push(`## 负面提示词（必须避开）\n${request.negativePrompt.trim()}`);
  if (references.length) {
    parts.push("## 已上传的参考图片\n" + references.map((ref, index) =>
      `参考图 ${index + 1}：${ref.title}`).join("\n") +
      "\n请使用这些参考图保持人物、场景、道具的外观与身份一致；不要修改或忽略它们。");
  }
  const ratio = request.options?.aspectRatio;
  if (typeof ratio === "string" && ratio.trim()) parts.push(`画幅比例：${ratio.trim()}`);
  if (request.prompt.includes("实际参考附件映射")) {
    parts.push("附件编号说明：正文若仍使用合并前的「参考图N」编号，以文末「实际参考附件映射」和已上传的拼版参考图为准（人物身份板的 FACE/OUTFIT 分区、场景、关键道具、补充板的 S01/S02… 分区）。不要因为编号不一致停下或要求重新上传，直接按映射生成。");
  }
  parts.push("只生成一张最终图片，并直接显示图片；不要写代码、不要提问、不要只给文字说明。");
  return parts.join("\n\n");
}

type DriverRun = { exitCode: number | null; stderr: string; stdout: string };

function runDriverProcess(ctx: AdapterContext, args: string[], killAfterMs: number): Promise<DriverRun> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(windowsPowerShell(), ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", DRIVER, ...args], {
        windowsHide: true,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stderr = "";
    let stdout = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-8000); });
    child.stdout?.on("data", (chunk: Buffer) => { stdout = (stdout + chunk.toString("utf8")).slice(-8000); });
    let settled = false;
    const finish = (value: DriverRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => {
      try { child.kill(); } catch { /* already gone */ }
      const pid = child.pid;
      if (pid) {
        try {
          const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          killer.unref();
        } catch { /* ignore */ }
      }
    };
    const timer = setTimeout(() => {
      onAbort();
      stderr = (stderr + "\n[driver killed after hard timeout]").slice(-8000);
    }, killAfterMs);
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.on("close", (code) => finish({ exitCode: code, stderr, stdout }));
  });
}

function readDriverReply(resultFile: string): DriverReply | undefined {
  try {
    const text = readFileSync(resultFile, "utf8").replace(/^\uFEFF/u, "").trim();
    if (!text) return undefined;
    const parsed = JSON.parse(text) as DriverReply;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch { return undefined; }
}

function errorResult(code: string, message: string, retryable: boolean, raw?: unknown): AdapterResult<SyncOutput> {
  return { ok: false, error: { code, message, retryable, ...(raw === undefined ? {} : { raw }) } };
}

export async function runGeminiAppImage(
  ctx: AdapterContext,
  request: WorkerRequest,
): Promise<AdapterResult<SyncOutput>> {
  if (process.platform !== "win32") {
    return errorResult("GEMINI_APP_UNSUPPORTED_PLATFORM", "Gemini App 生图只支持 Windows 桌面端。", false);
  }
  const workDir = join(ctx.dataDir, "gemini-app-image");
  mkdirSync(workDir, { recursive: true });
  const random = randomUUID().slice(0, 8);
  const stem = `${ctx.jobId ?? "image"}-${Date.now()}-${random}`;
  const promptFile = join(workDir, `${stem}.prompt.txt`);
  const referenceFile = join(workDir, `${stem}.references.json`);
  const resultFile = join(workDir, `${stem}.result.json`);
  const references = selectedReferences(ctx, request);
  writeFileSync(promptFile, buildGeminiAppPrompt(request, references), "utf8");
  writeFileSync(referenceFile, JSON.stringify(references.map((ref) => ref.path)), "utf8");
  try { unlinkSync(resultFile); } catch { /* no old result */ }

  const timeoutMs = Math.max(60_000, configNumber(ctx, "timeoutMs", DEFAULT_TIMEOUT_MS));
  const driverTimeoutSeconds = Math.max(60, Math.ceil(timeoutMs / 1000));
  const args = [
    "-PromptFile", promptFile,
    "-ResultFile", resultFile,
    "-DownloadsDir", downloadsDirectory(ctx),
    "-TimeoutSeconds", String(driverTimeoutSeconds),
    "-ReferenceListFile", referenceFile,
  ];
  let run: DriverRun;
  try {
    run = await runDriverProcess(ctx, args, timeoutMs + 120_000);
  } catch (error) {
    return errorResult("GEMINI_APP_DRIVER_START_FAILED", `无法启动 Gemini App 界面自动化：${String(error)}`, true);
  }
  if (ctx.signal.aborted) {
    return errorResult("GEMINI_APP_ABORTED", "Gemini App 生图任务已取消。", true);
  }
  const reply = readDriverReply(resultFile);
  if (!reply) {
    return errorResult("GEMINI_APP_DRIVER_NO_RESULT",
      `Gemini App 界面自动化没有返回结果（exit ${String(run.exitCode)}）：${(run.stderr || run.stdout || "无输出").slice(-500)}`, true);
  }
  if (!reply.ok) {
    const code = reply.code || "GEMINI_APP_IMAGE_FAILED";
    const retryable = reply.retryable === true;
    return errorResult(code, reply.message || "Gemini App 没有生图结果。", retryable, {
      referenceCount: references.length,
    });
  }
  const actual = reply.path ? String(reply.path) : "";
  if (!actual || !existsSync(actual)) {
    return errorResult("GEMINI_APP_IMAGE_MISSING", "Gemini App 返回成功，但下载文件不存在。", true, {
      referenceCount: references.length,
    });
  }
  const actualStat = statSync(actual);
  if (!actualStat.isFile() || actualStat.size < 1000) {
    return errorResult("GEMINI_APP_IMAGE_MISSING", "Gemini App 返回的文件不是有效图片。", true, {
      size: actualStat.size,
    });
  }
  const bytes = readFileSync(actual);
  const size = imageSize(bytes);
  const extension = actual.toLowerCase().endsWith(".png") ? ".png"
    : /\.webp$/i.test(actual) ? ".webp" : ".jpg";
  const storedDir = join(ctx.dataDir, "gemini-app-images");
  mkdirSync(storedDir, { recursive: true });
  const stored = join(storedDir, `${ctx.jobId ?? randomUUID()}-${randomUUID().slice(0, 8)}${extension}`);
  copyFileSync(actual, stored);
  try { unlinkSync(actual); } catch { /* best-effort cleanup of the Downloads duplicate */ }
  return { ok: true, output: {
    kind: "file", path: stored, mime: mimeForPath(stored, "image/jpeg"), bytes: bytes.length,
    ...(size?.width && size?.height ? { width: size.width, height: size.height } : {}),
  }, meta: {
    geminiAppImage: true,
    geminiAppDownloadName: reply.downloadName,
    geminiAppReferencesUploaded: reply.uploadedReferences ?? references.length,
    geminiAppSourcePath: actual,
  } };
}

async function testConnection(ctx: AdapterContext): Promise<AdapterResult<{ models: string[]; note?: string }>> {
  if (process.platform !== "win32") {
    return { ok: false, error: { code: "GEMINI_APP_UNSUPPORTED_PLATFORM", message: "Gemini App 生图只支持 Windows 桌面端。", retryable: false } };
  }
  const workDir = join(ctx.dataDir, "gemini-app-image");
  mkdirSync(workDir, { recursive: true });
  const resultFile = join(workDir, `probe-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
  try {
    const run = await runDriverProcess(ctx, ["-ResultFile", resultFile, "-ProbeOnly"], 60_000);
    const reply = readDriverReply(resultFile);
    if (!reply) {
      return { ok: false, error: { code: "GEMINI_APP_PROBE_FAILED", message: `无法检查 Gemini App 窗口：${(run.stderr || "无输出").slice(-300)}`, retryable: true } };
    }
    if (!reply.ok) {
      return { ok: false, error: { code: reply.code || "GEMINI_APP_PROBE_FAILED", message: reply.message || "Gemini App 窗口不可用。", retryable: reply.retryable === true } };
    }
    return { ok: true, output: { models: ["Gemini App · Neon"],
      note: "Gemini App 桌面窗口可用。该测试只检查窗口，不发送生图请求、不消耗生图额度。" } };
  } catch (error) {
    return { ok: false, error: { code: "GEMINI_APP_PROBE_FAILED", message: String(error), retryable: true } };
  }
}

export const geminiAppImageAgentAdapter: ProviderAdapter = {
  id: "gemini-app-image-agent",
  label: "Gemini App 关键帧生图（Gemini 纯血）",
  capability: "image",
  execution: "sync",
  validate() { return process.platform === "win32" ? [] : ["Gemini App 生图只支持 Windows 桌面端"]; },
  modelSuggestions: ["Gemini App · Neon"],
  referenceDelivery: "none", // reference files are uploaded through the Gemini App file picker
  configFields: [
    { key: "timeoutMs", label: "等待超时（毫秒）", kind: "number", help: "默认 1800000（30 分钟）" },
    { key: "maxReferences", label: "最多上传参考图数", kind: "number", help: "默认 4；按请求里的参考图顺序上传" },
    { key: "downloadsDir", label: "下载目录", kind: "text", placeholder: "留空则使用系统下载目录",
      help: "Gemini App 的“下载”会把图片存到这里；适配器读取后复制到内核数据目录。" },
  ],
  testConnection,
  run: runGeminiAppImage,
};
