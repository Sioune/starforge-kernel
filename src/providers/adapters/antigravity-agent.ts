import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AdapterContext,
  AdapterResult,
  ProviderAdapter,
  SyncOutput,
  WorkerRequest,
} from "../types.ts";
import { imageSize, mimeForPath } from "./shared.ts";

/**
 * Antigravity（Google Gemini）本机智能体适配器（试验）。
 *
 * 与 Codex 本地适配器同一思路：不把 Gemini API key 存进内核，而是调用本机已登录的
 * Antigravity language_server 的 agentapi，让任务照常走内核的任务队列/审计。
 *
 * 发现方式：~/.gemini/antigravity/daemon/hub_<httpPort>.json 里记录着当前 language_server
 * 的 pid、httpPort 与 CSRF token；agentapi 用 ANTIGRAVITY_LS_ADDRESS + ANTIGRAVITY_CSRF_TOKEN
 * 两个环境变量与它通信。会话文本在 ~/.gemini/antigravity/brain/<id>/.system_generated/logs/
 * transcript.jsonl（PLANNER_RESPONSE 条目）；错误在 conversations/<id>.db 的 step_type=17 里。
 *
 * 注意：2026-12-16 本机实测 Antigravity 2.41.1 的模型请求被 Google 拒绝：
 * FAILED_PRECONDITION (400) User location is not supported for the API use.
 * 代码会把这个明确归类成 ANTIGRAVITY_LOCATION_UNSUPPORTED（不可重试），直到账号/网络可用。
 */

type AgyHub = { pid: number; httpPort: number; csrfToken: string };
type AgyEntry = { step_index?: number; type?: string; status?: string; content?: unknown };

const AGY_HOME = () => process.env.ANTIGRAVITY_HOME
  || join(process.env.USERPROFILE || homedir(), ".gemini", "antigravity");

const AGY_ROOTS = ["pro", "gemini-3.1-pro-high", "flash", "gemini-3.8-flash-high"];

function configText(ctx: AdapterContext, key: string): string {
  const value = ctx.profile.config[key];
  return typeof value === "string" ? value.trim() : "";
}

function agyLanguageServer(): string {
  const explicit = String(process.env.KERNEL_ANTIGRAVITY_LANGUAGE_SERVER ?? "").trim();
  if (explicit) return explicit;
  const local = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  return join(local, "Programs", "Antigravity", "resources", "bin", "language_server.exe");
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 读取当前真正存活的 Antigravity hub；自动升级后旧 hub 文件还在，必须按 pid 过滤。 */
export function findAntigravityHub(): AgyHub | null {
  const dir = join(AGY_HOME(), "daemon");
  let names: string[] = [];
  try { names = readdirSync(dir).filter(name => /^hub_\d+\.json$/i.test(name)); } catch { return null; }
  const hubs: Array<AgyHub & { mtime: number }> = [];
  for (const name of names) {
    try {
      const path = join(dir, name);
      const raw = JSON.parse(readFileSync(path, "utf8")) as { pid?: number; httpPort?: number; csrfToken?: string };
      if (typeof raw.pid !== "number" || typeof raw.httpPort !== "number" || typeof raw.csrfToken !== "string") continue;
      if (!pidAlive(raw.pid)) continue;
      hubs.push({ pid: raw.pid, httpPort: raw.httpPort, csrfToken: raw.csrfToken, mtime: statSync(path).mtimeMs });
    } catch { /* 自动升级时文件可能被替换；挑下一个 */ }
  }
  hubs.sort((a, b) => b.mtime - a.mtime);
  return hubs[0] ? { pid: hubs[0].pid, httpPort: hubs[0].httpPort, csrfToken: hubs[0].csrfToken } : null;
}

type AgentApiReply = { ok: true; json: unknown } | { ok: false; message: string };

function agentapi(hub: AgyHub, args: string[]): AgentApiReply {
  const exe = agyLanguageServer();
  if (!existsSync(exe)) return { ok: false, message: `找不到 Antigravity language_server：${exe}` };
  const reply = spawnSync(exe, ["agentapi", ...args], {
    env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${hub.httpPort}`, ANTIGRAVITY_CSRF_TOKEN: hub.csrfToken },
    encoding: "utf8", timeout: 60_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  });
  if (reply.error) return { ok: false, message: reply.error.message };
  const stdout = String(reply.stdout ?? "").trim();
  try { return { ok: true, json: JSON.parse(stdout) }; } catch {
    return { ok: false, message: `agentapi 输出无法解析：${(stdout || String(reply.stderr ?? "")).slice(0, 400)}` };
  }
}

function transcriptEntries(conversationId: string): AgyEntry[] {
  // transcript.jsonl 会在回答较长时插入 "<truncated N bytes>" 标记（拆镜大 JSON 必被截断）；
  // transcript_full.jsonl 保存完整内容，必须优先读它。
  const logsDir = join(AGY_HOME(), "brain", conversationId, ".system_generated", "logs");
  const fullLog = join(logsDir, "transcript_full.jsonl");
  const file = existsSync(fullLog) ? fullLog : join(logsDir, "transcript.jsonl");
  try {
    return readFileSync(file, "utf8").split(/\r?\n/).map(line => {
      try { return JSON.parse(line) as AgyEntry; } catch { return null; }
    }).filter((value): value is AgyEntry => Boolean(value));
  } catch { return []; }
}

/** transcript 里 MODEL/PLANNER_RESPONSE 且 status=DONE 的 content 是可直接使用的文本。 */
function transcriptAnswer(conversationId: string): string | null {
  const answers = transcriptEntries(conversationId).filter(entry =>
    entry.type === "PLANNER_RESPONSE" && (entry.status === "DONE" || entry.status === undefined)
    && typeof entry.content === "string" && entry.content.trim());
  return answers.length ? String(answers[answers.length - 1]!.content) : null;
}

function conversationStatus(conversationId: string): string | null {
  try {
    const db = new DatabaseSync(join(AGY_HOME(), "conversation_summaries.db"), { readOnly: true });
    try {
      const row = db.prepare("SELECT status FROM conversation_summaries WHERE conversation_id=?").get(conversationId) as
        { status?: string } | undefined;
      return row?.status ?? null;
    } finally { db.close(); }
  } catch { return null; }
}

function conversationSummary(conversationId: string): { status?: string; notFullyIdle?: number } | null {
  try {
    const db = new DatabaseSync(join(AGY_HOME(), "conversation_summaries.db"), { readOnly: true });
    try {
      const row = db.prepare("SELECT status, not_fully_idle AS notFullyIdle FROM conversation_summaries WHERE conversation_id=?")
        .get(conversationId) as { status?: string; notFullyIdle?: number } | undefined;
      return row ?? null;
    } finally { db.close(); }
  } catch { return null; }
}

/** step_type=17 是 Antigravity 的 agent error step；从 protobuf 字节里取出可读错误文本。 */
function conversationError(conversationId: string): string | null {
  try {
    const path = join(AGY_HOME(), "conversations", `${conversationId}.db`);
    if (!existsSync(path)) return null;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = db.prepare("SELECT step_payload FROM steps WHERE step_type=17 ORDER BY idx DESC LIMIT 1").all() as
        Array<{ step_payload: Uint8Array }>;
      for (const row of rows) {
        const text = Buffer.from(row.step_payload).toString("utf8");
        const marker = "Agent execution terminated due to error";
        const index = text.indexOf(marker);
        if (index >= 0) {
          return text.slice(index, index + 2000).replace(/[^\x20-\x7e\u4e00-\u9fff\u3000-\u303f\n\r\t]/g, " ")
            .replace(/\s+/g, " ").trim().slice(0, 800);
        }
      }
    } finally { db.close(); }
  } catch { /* 数据库被写入时短暂 busy，下一轮再读 */ }
  return null;
}

function errorKind(message: string): { code: string; retryable: boolean } {
  if (/User location is not supported/i.test(message))
    return { code: "ANTIGRAVITY_LOCATION_UNSUPPORTED", retryable: false };
  if (/API has not been used in project|has not been used in project .* disabled|is disabled/i.test(message))
    return { code: "ANTIGRAVITY_API_NOT_ENABLED", retryable: false };
  if (/RESOURCE_EXHAUSTED|quota|rate.?limit|too many requests|429/i.test(message))
    return { code: "ANTIGRAVITY_RATE_LIMITED", retryable: true };
  if (/UNAUTHENTICATED|not signed in|login required/i.test(message))
    return { code: "ANTIGRAVITY_LOGIN_REQUIRED", retryable: false };
  return { code: "ANTIGRAVITY_AGENT_ERROR", retryable: false };
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type ConversationResult =
  | { ok: true; conversationId: string; text: string }
  | { ok: false; conversationId?: string; code: string; message: string; retryable: boolean };

async function converse(ctx: AdapterContext, prompt: string, title: string): Promise<ConversationResult> {
  const hub = findAntigravityHub();
  if (!hub) return { ok: false, code: "ANTIGRAVITY_NOT_RUNNING", retryable: true,
    message: "未发现正在运行的 Antigravity 语言服务；请先打开 Antigravity 并完成登录，再重试。" };
  const model = configText(ctx, "model") || "pro";
  const timeoutMs = Math.max(30_000, Number(configText(ctx, "timeoutMs")) || 1_800_000);
  // Windows 命令行上限 32767 字符；超长提示词写到 Antigravity 自己的 scratch，会话里只传一个文件指针。
  let taskPrompt = prompt;
  if (prompt.length > 12_000) {
    try {
      const dir = join(AGY_HOME(), "scratch", "kernel-prompts");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${createHash("sha1").update(prompt).digest("hex")}.txt`);
      writeFileSync(file, prompt, "utf8");
      taskPrompt = [
        "本次任务的完整说明较长，已保存为本机文本文件：",
        file,
        "请先用 read_file 读取该文件的全部内容，然后严格按其中的要求完成本次任务并给出最终答案。",
        "不要修改这个文件；不要向用户提问；不要复述文件内容。",
      ].join("\n");
    } catch { /* 失败就按原长度走下面的限制检查 */ }
  }
  if (taskPrompt.length > 24_000) {
    return { ok: false, code: "ANTIGRAVITY_PROMPT_TOO_LONG", retryable: false,
      message: `提示词长度 ${prompt.length} 超过 Antigravity agentapi 的命令行承载上限（24000 字符），且写临时文件失败。` };
  }
  const reply = agentapi(hub, ["new-conversation", `--model=${model}`, `--title=${title.slice(0, 80)}`, taskPrompt]);
  type AgentApiEnvelope = { response?: { newConversation?: { conversationId?: string } }; error?: string };
  let parsed: AgentApiEnvelope | null = null;
  if (reply.ok) parsed = reply.json as AgentApiEnvelope;
  const conversationId = parsed?.response?.newConversation?.conversationId;
  if (!conversationId) {
    const message = parsed?.error || (reply.ok ? "agentapi 没有返回 conversationId" : reply.message);
    const kind = errorKind(message);
    return { ok: false, code: kind.code, retryable: kind.retryable, message };
  }
  const deadline = Date.now() + timeoutMs;
  let idleSeenAt = 0;
  while (Date.now() < deadline) {
    if (ctx.signal.aborted) return { ok: false, conversationId, code: "ANTIGRAVITY_ABORTED", retryable: true,
      message: "Antigravity 任务已取消" };
    const answer = transcriptAnswer(conversationId);
    if (answer) return { ok: true, conversationId, text: answer };
    const error = conversationError(conversationId);
    if (error) {
      const kind = errorKind(error);
      return { ok: false, conversationId, code: kind.code, retryable: kind.retryable, message: error };
    }
    if (conversationStatus(conversationId) === "CASCADE_RUN_STATUS_IDLE") {
      if (!idleSeenAt) idleSeenAt = Date.now();
      // 给 transcript / error step 的落盘留一点时间；同一次 idle 持续 8 秒仍没有文本就报错。
      if (Date.now() - idleSeenAt > 8_000) {
        const lateAnswer = transcriptAnswer(conversationId);
        if (lateAnswer) return { ok: true, conversationId, text: lateAnswer };
        const lateError = conversationError(conversationId);
        if (lateError) {
          const kind = errorKind(lateError);
          return { ok: false, conversationId, code: kind.code, retryable: kind.retryable, message: lateError };
        }
        return { ok: false, conversationId, code: "ANTIGRAVITY_EMPTY_RESPONSE", retryable: true,
          message: "Antigravity 会话已结束，但 transcript 里没有可读取的回答文本。" };
      }
    } else if (idleSeenAt) idleSeenAt = 0;
    await sleep(2_000);
  }
  return { ok: false, conversationId, code: "ANTIGRAVITY_TIMEOUT", retryable: true,
    message: `Antigravity 在 ${Math.round(timeoutMs / 1000)} 秒内没有返回结果。` };
}

type StagedReference = { path: string; title: string; role?: string };

/** Antigravity 的 read_file 只对自身目录内的文件免询问；把参考图复制到它自己的 scratch 目录再给路径。 */
function stageReferences(referenceImages: WorkerRequest["referenceImages"]): StagedReference[] {
  const staged: StagedReference[] = [];
  const dir = join(AGY_HOME(), "scratch", "kernel-refs");
  for (const ref of referenceImages ?? []) {
    const source = ref.path ? String(ref.path) : "";
    if (!source || !existsSync(source)) continue;
    let path = source;
    try {
      mkdirSync(dir, { recursive: true });
      const extension = (source.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] ?? ".png").toLowerCase();
      const target = join(dir, `${createHash("sha1").update(source).digest("hex")}${extension}`);
      copyFileSync(source, target);
      path = target;
    } catch { /* fall back to the original path */ }
    staged.push({ path, title: ref.title || ref.role || "reference", role: ref.role });
  }
  return staged;
}
function outputContract(request: WorkerRequest): string {
  const options = (request.options ?? {}) as { codexOutputSchema?: unknown; codexSystemPrompt?: string };
  const system = typeof options.codexSystemPrompt === "string" ? options.codexSystemPrompt.trim() : "";
  let prompt = system ? `# 任务规则\n${system}\n\n# 本次任务\n${request.prompt}` : request.prompt;
  const references = stageReferences(request.referenceImages ?? []);
  if (references.length) {
    prompt += `\n\n# 本机参考图片\n${references.map((ref, index) =>
      `图片${index + 1}：${ref.title || ref.role || "参考图"}（本机绝对路径：${ref.path}）`).join("\n")}\n` +
      "如需查看图片，可使用 view_file 等只读工具读取这些本机文件；不要修改或删除它们。";
  }
  if (options.codexOutputSchema !== undefined) {
    prompt += `\n\n# 输出格式（必须严格遵守）\n只输出一份 JSON 值，不要 Markdown 代码块或任何额外解释。JSON 必须符合下面的 JSON Schema：\n${JSON.stringify(options.codexOutputSchema)}`;
  } else if (!system) {
    prompt += "\n\n只输出最终答案本身，不要重复任务说明。";
  }
  return prompt;
}

function failure(code: string, message: string, retryable: boolean, raw?: unknown): AdapterResult<SyncOutput> {
  return { ok: false, error: { code, message, retryable, ...(raw === undefined ? {} : { raw }) } };
}

async function runText(ctx: AdapterContext, request: WorkerRequest): Promise<AdapterResult<SyncOutput>> {
  const title = `Starforge-${(ctx.jobId ?? "text").slice(-12)}`;
  const outcome = await converse(ctx, outputContract(request), title);
  if (!outcome.ok) return failure(outcome.code, outcome.message, outcome.retryable, { conversationId: outcome.conversationId });
  const text = outcome.text.trim();
  if (!text) return failure("ANTIGRAVITY_EMPTY_RESPONSE", "Antigravity 没有返回可用文本", true);
  return { ok: true, output: { kind: "text", text }, meta: {
    antigravityConversationId: outcome.conversationId,
    antigravityModel: configText(ctx, "model") || "pro",
  } };
}

function recentPngFiles(root: string, since: number): string[] {
  const found: string[] = [];
  let inspected = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || inspected > 4000) return;
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }> = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      inspected += 1;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (entry.isFile() && /\.(png|jpe?g|webp)$/i.test(entry.name)) {
        try { if (statSync(path).mtimeMs >= since) found.push(path); } catch { /* ignore */ }
      }
    }
  };
  walk(root, 0);
  return found.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

/** Antigravity 的沙盒不允许它往内核目录写文件；从它回答的路径里取回生成的图片。 */
function imagePathFromAnswer(text: string): string | null {
  const matches = text.match(/[A-Za-z]:\\[^\r\n"'<>|]+?\.(?:png|jpe?g|webp)/gi) ?? [];
  for (const raw of [...matches].reverse()) {
    const path = raw.trim().replace(/[.)\]}>。，]+$/u, "");
    try { if (existsSync(path) && statSync(path).size > 1000) return path; } catch { /* try next */ }
  }
  return null;
}

async function runImage(ctx: AdapterContext, request: WorkerRequest): Promise<AdapterResult<SyncOutput>> {
  const dir = join(ctx.dataDir, "antigravity-images");
  mkdirSync(dir, { recursive: true });
  const startedAt = Date.now() - 1000;
  const totalTimeout = Math.max(30_000, Number(configText(ctx, "timeoutMs")) || 1_800_000);
  const references = stageReferences(request.referenceImages ?? []);
  const prompt = [
    "你是 Starforge Kernel 的关键帧生图后端，只负责「生成图片」，不要写代码或做别的事情。",
    "请用你的 image-generator 子代理（Nano Banana 生图能力）生成下面描述的图片；如当前环境只能通过 invoke_subagent 调用，请直接调用它，不需要先读技能文档。",
    "不要把文件复制到你的工作区之外——内核会自己从你的回答/工作区读取成品；把图片保存在你能写入的工作区（例如 brain/<会话>/scratch/）即可。",
    "不要向用户提问；直接完成生图并回复。",
    "## 图片提示词",
    request.prompt,
    request.negativePrompt?.trim() ? `## 负面提示词（必须避开）\n${request.negativePrompt}` : "",
    references.length ? `## 参考图片（本机绝对路径）\n${references.map((ref, i) => `${i + 1}. ${ref.title}：${ref.path}`).join("\n")}` +
      "\n请在 generate_image 的 image_paths 里使用这些参考图（最多 3 张，取最关键的 3 张），保持人物/场景身份一致。" : "",
    "## 输出",
    "完成后只回复最终图片文件的本机绝对路径（.png/.jpg/.jpeg/.webp）。全程不要修改或删除参考图。",
  ].filter(Boolean).join("\n\n");
  const outcome = await converse(ctx, prompt, `Starforge-${(ctx.jobId ?? "image").slice(-12)}`);
  if (!outcome.ok) return failure(outcome.code, outcome.message, outcome.retryable, { conversationId: outcome.conversationId });
  let actual = imagePathFromAnswer(outcome.text);
  const brainDir = join(AGY_HOME(), "brain", outcome.conversationId);
  const bestBrainImage = () => recentPngFiles(brainDir, startedAt)
    .filter(path => !/[\\/]\.system_generated[\\/]/.test(path))
    .filter(path => { try { return statSync(path).size > 1000; } catch { return false; } })
    .sort((a, b) => statSync(b).size - statSync(a).size)[0] ?? null;
  // 生图通常交给 image-generator 子代理：主会话会先回一句"正在生成图片，请稍候。"
  // 然后进入可空闲但 not_fully_idle=1 的状态；converse 在首条回答时就返回了，这里继续等成品。
  let idleSince = 0;
  while (!actual && Date.now() - startedAt < totalTimeout) {
    if (ctx.signal.aborted) break;
    await sleep(2_000);
    const latest = transcriptAnswer(outcome.conversationId);
    if (latest) actual = imagePathFromAnswer(latest);
    if (!actual) actual = bestBrainImage();
    if (actual) break;
    const summary = conversationSummary(outcome.conversationId);
    if (summary?.status === "CASCADE_RUN_STATUS_IDLE" && !summary.notFullyIdle) {
      if (!idleSince) idleSince = Date.now();
      if (Date.now() - idleSince > 8_000) break;
    } else idleSince = 0;
  }
  const finalAnswer = String(transcriptAnswer(outcome.conversationId) ?? outcome.text);
  if (!actual || !existsSync(actual)) {
    // 会话本身成功结束、但 image-generator 的 generate_image 被配额挡住时，主会话会回复一段说明文字而不会产出图片。
    // 明确归类成配额错误并停止自动重试，避免把真正原因误报为“没有找到生成的图片”并反复重试消耗配额。
    if (/RESOURCE_EXHAUSTED|exhausted your capacity|image generation quota exceeded|配额.{0,12}(?:耗尽|已用完|不足)|配额.{0,24}重置/i.test(finalAnswer)) {
      const quotaLine = finalAnswer.split(/\r?\n/).find(line => /配额|quota|RESOURCE_EXHAUSTED|exhausted/i.test(line))?.trim().slice(0, 400) ?? finalAnswer.trim().slice(0, 400);
      return failure("ANTIGRAVITY_IMAGE_QUOTA_EXHAUSTED", `Antigravity 生图配额已耗尽（Nano Banana generate_image）：${quotaLine}`, false,
        { conversationId: outcome.conversationId, answer: finalAnswer.slice(0, 600) });
    }
    return failure("ANTIGRAVITY_IMAGE_MISSING", "Antigravity 会话已成功结束，但没有找到生成的图片。", true,
      { conversationId: outcome.conversationId, answer: finalAnswer.slice(0, 400) });
  }
  const bytes = readFileSync(actual);
  const size = imageSize(bytes);
  // 内核自己的资产目录；由内核复制（Antigravity 沙盒对内核目录没有写权限）。
  const extension = actual.toLowerCase().endsWith(".png") ? ".png"
    : /\.webp$/i.test(actual) ? ".webp" : ".jpg";
  const stored = join(dir, `${ctx.jobId ?? randomUUID()}-${randomUUID().slice(0, 8)}${extension}`);
  copyFileSync(actual, stored);
  return { ok: true, output: {
    kind: "file", path: stored, mime: mimeForPath(stored, "image/png"), bytes: bytes.length,
    ...(size?.width && size?.height ? { width: size.width, height: size.height } : {}),
  }, meta: { antigravityConversationId: outcome.conversationId, antigravityModel: configText(ctx, "model") || "pro",
    antigravitySourceImage: actual } };
}

async function testConnection(ctx: AdapterContext): Promise<AdapterResult<{ models: string[]; note?: string }>> {
  const hub = findAntigravityHub();
  if (!hub) return { ok: false, error: {
    code: "ANTIGRAVITY_NOT_RUNNING", retryable: true,
    message: "未发现正在运行的 Antigravity 语言服务；请先打开 Antigravity 并登录。",
  } };
  if (!existsSync(agyLanguageServer())) return { ok: false, error: {
    code: "ANTIGRAVITY_LANGUAGE_SERVER_MISSING", retryable: false,
    message: `找不到 Antigravity language_server：${agyLanguageServer()}`,
  } };
  return { ok: true, output: { models: AGY_ROOTS,
    note: `Antigravity 语言服务在运行（pid ${hub.pid}，端口 ${hub.httpPort}）。此测试仅确认本机服务；实际推理需 Antigravity 已登录且账号地区可用。` } };
}

const configFields: ProviderAdapter["configFields"] = [
  { key: "model", label: "Gemini 档位或模型 ID", placeholder: "pro / flash / gemini-3.1-pro-high",
    help: "传给 agentapi --model；默认 pro。也可填 Antigravity 当前可用的模型 ID。" },
  { key: "timeoutMs", label: "等待超时（毫秒）", kind: "number", help: "默认 1800000（30 分钟）" },
];

export const antigravityAgentAdapter: ProviderAdapter = {
  id: "antigravity-agent",
  label: "Antigravity 本机智能体（Gemini 纯血）",
  capability: "text",
  execution: "sync",
  validate() { return []; }, // 复用 Antigravity 本机登录态，不接收 API key
  modelSuggestions: AGY_ROOTS,
  configFields,
  testConnection,
  run: runText,
};

export const antigravityImageAgentAdapter: ProviderAdapter = {
  id: "antigravity-image-agent",
  label: "Antigravity 关键帧生图（Gemini 纯血）",
  capability: "image",
  execution: "sync",
  validate() { return []; },
  modelSuggestions: AGY_ROOTS,
  configFields,
  referenceDelivery: "none", // 参考图路径通过提示词交给本机 Antigravity 工具读取
  testConnection,
  run: runImage,
};
