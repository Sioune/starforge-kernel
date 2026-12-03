import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import type { ThreadEvent } from "@openai/codex-sdk";
import { all, db, get, run, toJson } from "../db.ts";
import type { AdapterContext, AdapterResult, SyncOutput, WorkerRequest } from "../providers/types.ts";
import { isSelfHarmExecutionImageRefusal } from "../providers/image-safety-refusal.ts";
import { codexConfigurationError } from "../providers/codex-output-schema.ts";
import { codexImageRuntimeOptions } from "../providers/codex-text-runtime.ts";
import { nativeCodexImageEvidence } from "../providers/codex-native-image-evidence.ts";
import { codexReconnectNotice, codexDiagnosticMessage } from "../providers/codex-stream-status.ts";
import { probeOriginalCodexThread, type OriginalThreadEvidence } from "../providers/codex-thread-read.ts";
import { assetPath, imageSize, mimeForPath, saveBytes, sha256Hex } from "../providers/adapters/shared.ts";

type Receipt = {
  job_id: string; attempt: number; input_key: string; thread_id: string | null; started_at: number;
  tool_completed: number; turn_completed: number; blocked_reason: string | null; output_json: string | null;
  tool_started: number; turn_status: string | null; terminal_error: string | null;
  runtime_key: string | null; requested_model: string | null; probe_at: number | null;
  execution_error: string | null; last_stream_error: string | null; reconnect_count: number;
};
export type CodexImageReceiptHandle = { jobId: string; attempt: number };
export type CodexThreadProbe = typeof probeOriginalCodexThread;
export type CodexImageRateLimitRetryProof = { receiptAttempt: number; attempts: number; model: string };
type RateJobSnapshot = { status: string; attempt: number; input_json: string; profile_snapshot_json: string;
  error_json: string | null; remote_task_id: string | null };
let initialized = false;
export function ensureCodexImageReceiptSchema(): void {
  if (initialized) return;
  db.exec(`CREATE TABLE IF NOT EXISTS codex_image_receipts (
    job_id TEXT NOT NULL, attempt INTEGER NOT NULL, input_key TEXT NOT NULL, thread_id TEXT,
    started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, tool_completed INTEGER NOT NULL DEFAULT 0,
    turn_completed INTEGER NOT NULL DEFAULT 0, blocked_reason TEXT, output_json TEXT,
    PRIMARY KEY(job_id,attempt)
  )`);
  const columns = new Set((db.prepare("PRAGMA table_info(codex_image_receipts)").all() as { name: string }[]).map(row => row.name));
  for (const [name, definition] of Object.entries({ tool_started: "INTEGER NOT NULL DEFAULT 0", turn_status: "TEXT",
    terminal_error: "TEXT", runtime_key: "TEXT", requested_model: "TEXT", probe_at: "INTEGER",
    execution_error: "TEXT", last_stream_error: "TEXT", reconnect_count: "INTEGER NOT NULL DEFAULT 0" })) {
    if (!columns.has(name)) db.exec(`ALTER TABLE codex_image_receipts ADD COLUMN ${name} ${definition}`);
  }
  initialized = true;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, part]) => part !== undefined)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, part]) => `${JSON.stringify(key)}:${stable(part)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
function inputKey(ctx: Pick<AdapterContext, "profile">, request: WorkerRequest): string {
  const evidence = (request.referenceImages ?? []).map((ref) => {
    if (!ref.path) return ref.url ?? null;
    try { const stat = statSync(ref.path); return [ref.path, stat.size, stat.mtimeMs]; } catch { return [ref.path, "missing"]; }
  });
  return createHash("sha256").update(stable({ profile: ctx.profile, request, evidence })).digest("hex");
}
function scope(ctx: AdapterContext): CodexImageReceiptHandle | null {
  return ctx.jobId && Number.isInteger(ctx.jobAttempt) && ctx.jobAttempt! >= 1 ? { jobId: ctx.jobId, attempt: ctx.jobAttempt! } : null;
}
function latest(jobId: string): Receipt | undefined {
  ensureCodexImageReceiptSchema();
  return get<Receipt>("SELECT * FROM codex_image_receipts WHERE job_id=? ORDER BY attempt DESC LIMIT 1", jobId);
}
const unresolved = (code: string, message: string): AdapterResult<SyncOutput> => ({ ok: false, error: { code, message, retryable: false } });

/** Call before starting the CLI; storing no raw prompt, images, provider config or credentials. */
function runtimeKey(ctx: AdapterContext): string | null {
  const path = codexImageRuntimeOptions(ctx.profile.config).codexPathOverride;
  if (!path) return null;
  const stat = statSync(path);
  return createHash("sha256").update(stable([path, stat.size, stat.mtimeMs])).digest("hex");
}

export function beginCodexImageReceipt(ctx: AdapterContext, request: WorkerRequest, requestedModel?: string): CodexImageReceiptHandle | null {
  const handle = scope(ctx); if (!handle) return null;
  ensureCodexImageReceiptSchema();
  run("INSERT INTO codex_image_receipts(job_id,attempt,input_key,started_at,updated_at,runtime_key,requested_model) VALUES (?,?,?,?,?,?,?)",
    handle.jobId, handle.attempt, inputKey(ctx, request), Date.now(), Date.now(), runtimeKey(ctx), requestedModel || null);
  return handle;
}

export function recordCodexImageEvent(handle: CodexImageReceiptHandle | null, event: ThreadEvent): void {
  if (!handle) return;
  if (event.type === "thread.started") {
    // Thread IDs are path components later; never accept traversal or arbitrary paths.
    if (!/^[\w-]+$/u.test(event.thread_id)) throw new Error("CODEX_IMAGE_INVALID_THREAD_ID");
    run("UPDATE codex_image_receipts SET thread_id=?,updated_at=? WHERE job_id=? AND attempt=?",
      event.thread_id, Date.now(), handle.jobId, handle.attempt);
  }
  if (["item.started", "item.updated", "item.completed"].includes(event.type) && "item" in event
    && !["agent_message", "reasoning", "todo_list", "error", "user_message", "userMessage", "plan"].includes(event.item.type)) {
    run("UPDATE codex_image_receipts SET tool_started=1,updated_at=? WHERE job_id=? AND attempt=?",
      Date.now(), handle.jobId, handle.attempt);
    const nativeFailure = nativeCodexImageEvidence(event.item)?.blockedReason;
    if (nativeFailure) recordCodexImageRefusal(handle, nativeFailure);
  }
  if (event.type === "item.completed") {
    const item = event.item;
    // Older SDK declarations lack the native image item even though its JSON
    // stream emits it. The shared projection also handles app-server evidence.
    const nativeImage = nativeCodexImageEvidence(item);
    if (nativeImage?.completed) run("UPDATE codex_image_receipts SET tool_completed=1,updated_at=? WHERE job_id=? AND attempt=?",
      Date.now(), handle.jobId, handle.attempt);
    if (item.type === "agent_message" && isSelfHarmExecutionImageRefusal(item.text)) recordCodexImageRefusal(handle, item.text);
    if (item.type === "mcp_tool_call" && /image_?gen/iu.test(`${item.server} ${item.tool}`)) {
      const text = (item.result?.content ?? []).filter((part) => part.type === "text").map((part) => part.type === "text" ? part.text : "").join("\n");
      if (item.status === "failed" || item.error || isSelfHarmExecutionImageRefusal(text)) {
        recordCodexImageRefusal(handle, item.error?.message || text || "原图像工具明确失败，不能把部分图片当成功成果");
      } else if (item.status === "completed") {
        run("UPDATE codex_image_receipts SET tool_completed=1,updated_at=? WHERE job_id=? AND attempt=?",
          Date.now(), handle.jobId, handle.attempt);
      }
    }
  }
  if (event.type === "turn.completed") run("UPDATE codex_image_receipts SET turn_completed=1,turn_status='completed',updated_at=? WHERE job_id=? AND attempt=?",
    Date.now(), handle.jobId, handle.attempt);
  if (event.type === "turn.failed") run("UPDATE codex_image_receipts SET turn_status='failed',terminal_error=?,updated_at=? WHERE job_id=? AND attempt=?",
    event.error.message, Date.now(), handle.jobId, handle.attempt);
  let streamMessage: string | undefined;
  if (event.type === "error") streamMessage = event.message;
  else if (event.type === "item.completed" && event.item.type === "error") streamMessage = event.item.message;
  if (streamMessage !== undefined) {
    const message = codexDiagnosticMessage(streamMessage);
    run("UPDATE codex_image_receipts SET last_stream_error=?,reconnect_count=reconnect_count+?,updated_at=? WHERE job_id=? AND attempt=?",
      message, Number(Boolean(codexReconnectNotice(message))), Date.now(), handle.jobId, handle.attempt);
  }
}

/** Keep the actual exit reason separate from a metadata probe's terminal status. */
export function recordCodexImageExecutionError(handle: CodexImageReceiptHandle | null, error: unknown): void {
  if (!handle) return;
  run("UPDATE codex_image_receipts SET execution_error=?,updated_at=? WHERE job_id=? AND attempt=?",
    codexDiagnosticMessage(error), Date.now(), handle.jobId, handle.attempt);
}

export function recordCodexImageRefusal(handle: CodexImageReceiptHandle | null, message: string): void {
  if (!handle) return;
  run("UPDATE codex_image_receipts SET blocked_reason=?,updated_at=? WHERE job_id=? AND attempt=?",
    message, Date.now(), handle.jobId, handle.attempt);
}

export function codexImageReceiptBlock(handle: CodexImageReceiptHandle | null): AdapterResult<SyncOutput> | null {
  if (!handle) return null;
  const row = get<Receipt>("SELECT * FROM codex_image_receipts WHERE job_id=? AND attempt=?", handle.jobId, handle.attempt);
  return row?.blocked_reason ? unresolved(isSelfHarmExecutionImageRefusal(row.blocked_reason) ? "IMAGE_SAFETY_REFUSED" : "CODEX_IMAGE_RECOVERY_REFUSED", row.blocked_reason) : null;
}

export function recordCodexImageOutput(handle: CodexImageReceiptHandle | null, output: SyncOutput, meta: Record<string, unknown>, digest: string): void {
  if (!handle) return;
  run("UPDATE codex_image_receipts SET output_json=?,updated_at=? WHERE job_id=? AND attempt=? AND blocked_reason IS NULL",
    toJson({ output, meta, sha256: digest }), Date.now(), handle.jobId, handle.attempt);
}

/** Recover only an exact job's persisted thread/receipt, never scan other jobs or resume generation. */
export async function recoverCodexImageOutput(ctx: AdapterContext, request: WorkerRequest,
  probe: CodexThreadProbe = probeOriginalCodexThread): Promise<AdapterResult<SyncOutput> | null> {
  try { return await recoverExactOutput(ctx, request, probe); }
  catch (error) { return unresolved("CODEX_IMAGE_RECOVERY_IO_FAILED", `原生图产物读取失败；保留回执且不重新生图：${String(error)}`); }
}

function recordThreadProbe(row: Receipt, evidence: OriginalThreadEvidence, jobFence?: RateJobSnapshot, latestAttemptFence = row.attempt): boolean {
  if (evidence.threadId !== row.thread_id) return false;
  const fenceSql = jobFence ? ` AND NOT EXISTS(SELECT 1 FROM codex_image_receipts newer WHERE newer.job_id=? AND newer.attempt>?)
    AND EXISTS(SELECT 1 FROM jobs j WHERE j.id=? AND j.status=? AND j.attempt=? AND j.input_json=?
      AND j.profile_snapshot_json=? AND j.error_json IS ? AND j.remote_task_id IS ?)` : "";
  const fenceParams = jobFence ? [row.job_id, latestAttemptFence, row.job_id, jobFence.status, jobFence.attempt,
    jobFence.input_json, jobFence.profile_snapshot_json, jobFence.error_json, jobFence.remote_task_id] : [];
  const changed = run(`UPDATE codex_image_receipts SET tool_started=MAX(tool_started,?),tool_completed=MAX(tool_completed,?),
    turn_completed=MAX(turn_completed,?),turn_status=?,terminal_error=?,probe_at=?,updated_at=?
    WHERE job_id=? AND attempt=? AND thread_id=? AND input_key=?${fenceSql}`,
    Number(evidence.toolStarted), Number(evidence.imageToolCompleted), Number(evidence.status === "completed"),
    evidence.status, evidence.error ?? null, Date.now(), Date.now(), row.job_id, row.attempt, row.thread_id, row.input_key, ...fenceParams);
  if (Number(changed.changes) !== 1) return false;
  if (evidence.blockedReason) run(`UPDATE codex_image_receipts SET blocked_reason=?,updated_at=?
    WHERE job_id=? AND attempt=? AND thread_id=? AND input_key=?${fenceSql}`,
    evidence.blockedReason, Date.now(), row.job_id, row.attempt, row.thread_id, row.input_key, ...fenceParams);
  return true;
}

/** Proof is re-read immediately before a retry, not inferred from a timeout or
 * stale receipt. Only a failed model-configuration turn with NO tool execution
 * and a changed explicit runtime can authorize another generation attempt. */
export async function codexImageUnsubmittedRetry(ctx: AdapterContext, request: WorkerRequest,
  probe: CodexThreadProbe = probeOriginalCodexThread): Promise<{ receiptAttempt: number; model?: string } | null> {
  const handle = scope(ctx); if (!handle) return null;
  const row = latest(handle.jobId);
  if (!row?.thread_id || row.input_key !== inputKey(ctx, request) || row.blocked_reason || row.output_json
    || row.tool_started || row.tool_completed || row.turn_completed) return null;
  const currentRuntime = runtimeKey(ctx);
  if (!currentRuntime || currentRuntime === row.runtime_key) return null;
  const evidence = await probe(ctx, row.thread_id);
  if (!evidence || evidence.threadId !== row.thread_id || evidence.status !== "failed" || evidence.toolStarted
    || evidence.imageToolCompleted || evidence.blockedReason || !evidence.error || !codexConfigurationError(evidence.error)) return null;
  recordThreadProbe(row, evidence);
  const current = latest(handle.jobId);
  if (ctx.signal.aborted || !current || current.attempt !== row.attempt || current.thread_id !== row.thread_id
    || current.input_key !== row.input_key || current.input_key !== inputKey(ctx, request) || runtimeKey(ctx) !== currentRuntime
    || current.tool_started || current.tool_completed || current.turn_completed || current.blocked_reason || current.output_json) return null;
  const errorModel = /The ['"]([^'"]+)['"] model is not supported/iu.exec(evidence.error)?.[1];
  const configuredModel = typeof ctx.profile.config.model === "string" ? ctx.profile.config.model.trim() : "";
  const model = row.requested_model || configuredModel || errorModel;
  // A default-model task with no identifiable original model cannot be replayed
  // through an unrelated new default. Explicit profiles must match the receipt.
  if (!model || (configuredModel && configuredModel !== model) || (evidence.model && evidence.model !== model)) return null;
  return { receiptAttempt: row.attempt, model };
}

const hasRateLimitDiagnostic = (row: Receipt) => {
  // A concrete terminal/exit error wins over an earlier reconnect notice. An
  // initial 429 must not hide a later authentication or configuration failure.
  const diagnostic = [row.terminal_error, row.execution_error, row.last_stream_error]
    .find(message => typeof message === "string" && message.trim());
  return typeof diagnostic === "string" && /\b429\b|\btoo[\s_-]*many[\s_-]*requests\b/iu.test(diagnostic);
};

/**
 * 网络中断且"生图工具从未启动"的中断：平台不可能产出图片，重试不会重复扣费。
 * 与 429 限流同属"未提交"证据，可以走同一条安全重试通道。
 */
const hasUnstartedNetworkInterruption = (row: Receipt) => {
  if (row.tool_started || row.tool_completed || row.turn_completed || row.output_json) return false;
  const diagnostic = [row.terminal_error, row.execution_error, row.last_stream_error]
    .find(message => typeof message === "string" && message.trim());
  return typeof diagnostic === "string"
    && /reconnecting[^]*waiting for network|error sending request|connection (?:failed|reset|refused)|ECONNRESET|ETIMEDOUT/iu.test(diagnostic);
};

/** Historical diagnosis only, never retry authorization. Restricted to the old
 * no-reference asset shape so a GET cannot pack files, inspect a live thread,
 * initialize schema or silently substitute a different prepared request. */
export function storedCodexImageRateLimitDiagnostic(
  context: Pick<AdapterContext, "profile" | "jobId" | "jobAttempt">, request: WorkerRequest,
): "HTTP_429" | null {
  if (!context.jobId || !Number.isSafeInteger(context.jobAttempt) || context.jobAttempt! < 1
    || context.profile.adapter !== "codex-image-agent"
    || request.referenceImages !== undefined && !Array.isArray(request.referenceImages) || request.referenceImages?.length
    || !get("SELECT name FROM sqlite_master WHERE type='table' AND name='codex_image_receipts'")) return null;
  const row = get<Receipt>("SELECT * FROM codex_image_receipts WHERE job_id=? ORDER BY attempt DESC LIMIT 1", context.jobId);
  const configured = typeof context.profile.config.model === "string" ? context.profile.config.model.trim() : "";
  if (!row || row.attempt !== context.jobAttempt || !row.thread_id || !/^[\w-]+$/u.test(row.thread_id)
    || !["failed", "interrupted"].includes(row.turn_status ?? "") || !Number.isFinite(row.probe_at) || row.probe_at! <= 0
    || row.tool_started !== 0 || row.tool_completed !== 0 || row.turn_completed !== 0 || row.blocked_reason || row.output_json
    || !configured || row.requested_model !== configured || row.input_key !== inputKey(context, request) || !hasRateLimitDiagnostic(row)) return null;
  const diagnostic = [row.terminal_error, row.execution_error, row.last_stream_error]
    .find(message => typeof message === "string" && message.trim())!;
  if (/unauthori[sz]ed|forbidden|invalid[_ -]?(?:api[_ -]?)?key|insufficient[_ -]?quota|usage[_ -]?limit|billing|account[_ -]?deactivated/iu.test(diagnostic)
    || codexConfigurationError(diagnostic)) return null;
  return "HTTP_429";
}

/** A rate limit is not proof that an image was submitted. The original full
 * one-turn thread must freshly prove that NO tool ran before another execution
 * can be considered. Returning this proof never grants a dispatch/cooldown permit. */
export async function codexImageRateLimitRetry(ctx: AdapterContext, request: WorkerRequest,
  probe: CodexThreadProbe = probeOriginalCodexThread): Promise<CodexImageRateLimitRetryProof | null> {
  const handle = scope(ctx); if (!handle || ctx.signal.aborted) return null;
  const row = latest(handle.jobId);
  if (!row?.thread_id || (!hasRateLimitDiagnostic(row) && !hasUnstartedNetworkInterruption(row)) || row.input_key !== inputKey(ctx, request)
    || row.blocked_reason || row.output_json || row.tool_started || row.tool_completed || row.turn_completed) return null;
  const job = get<RateJobSnapshot>(
    "SELECT status,attempt,input_json,profile_snapshot_json,error_json,remote_task_id FROM jobs WHERE id=?", handle.jobId);
  if (!job || !["running", "failed"].includes(job.status) || job.attempt !== handle.attempt || job.remote_task_id) return null;
  try { if (stable(JSON.parse(job.profile_snapshot_json)) !== stable(ctx.profile)) return null; } catch { return null; }
  const currentRuntime = runtimeKey(ctx);
  // null means the unchanged bundled/default mode, not permission to switch to
  // an explicit executable. The immutable profile is also part of input_key.
  if (Number(currentRuntime ?? "null") !== Number(row.runtime_key ?? "null") && currentRuntime !== row.runtime_key) return null;
  const count = get<{ n: number }>("SELECT COUNT(*) n FROM codex_image_receipts WHERE job_id=?", handle.jobId)?.n ?? 0;
  // Only the finite three-execution chain can prove an unsubmitted retry. An
  // unexpected legacy chain longer than that needs human inspection, not scans
  // or a claim that every old execution is known to be unsubmitted.
  if (!Number.isSafeInteger(count) || count < 1 || count > 3) return null;
  const history = all<Receipt>("SELECT * FROM codex_image_receipts WHERE job_id=? ORDER BY attempt", handle.jobId);
  const configured = typeof ctx.profile.config.model === "string" ? ctx.profile.config.model.trim() : "";
  let model: string | undefined;
  const stillCurrent = () => {
    const currentJob = get<RateJobSnapshot>(
      "SELECT status,attempt,input_json,profile_snapshot_json,error_json,remote_task_id FROM jobs WHERE id=?", handle.jobId);
    const current = latest(handle.jobId);
    return !ctx.signal.aborted && stable(currentJob) === stable(job) && current?.attempt === row.attempt
      && current.thread_id === row.thread_id && current.input_key === row.input_key
      && current.input_key === inputKey(ctx, request) && runtimeKey(ctx) === currentRuntime;
  };
  if (history.length !== count || new Set(history.map(prior => prior.thread_id)).size !== count) return null;
  for (const prior of history) {
    if (!prior.thread_id || !/^[\w-]+$/u.test(prior.thread_id) || prior.input_key !== row.input_key || prior.runtime_key !== currentRuntime
      || prior.tool_started || prior.tool_completed || prior.turn_completed || prior.blocked_reason || prior.output_json) return null;
    const evidence = await probe(ctx, prior.thread_id);
    if (!evidence || evidence.threadId !== prior.thread_id || !stillCurrent()) return null;
    // Every prior execution needs fresh proof, not its zero-valued stream flags:
    // a lost event in an older thread must not authorize another paid draw.
    if (!recordThreadProbe(prior, { ...evidence, error: evidence.error ?? prior.terminal_error ?? undefined }, job, row.attempt)) return null;
    const observed = get<Receipt>("SELECT * FROM codex_image_receipts WHERE job_id=? AND attempt=?", handle.jobId, prior.attempt);
    if (!["failed", "interrupted"].includes(evidence.status) || evidence.toolStarted !== false || evidence.imageToolCompleted !== false
      || evidence.blockedReason || !observed || observed.tool_started || observed.tool_completed || observed.turn_completed
      || observed.blocked_reason || observed.output_json || (!hasRateLimitDiagnostic(observed) && !hasUnstartedNetworkInterruption(observed))) return null;
    const originalModel = observed.requested_model || evidence.model;
    if (!originalModel || !/^[\w.:/-]{1,200}$/u.test(originalModel) || configured && configured !== originalModel
      || evidence.model && evidence.model !== originalModel || model && model !== originalModel) return null;
    model = originalModel;
  }
  if (!model || !stillCurrent()) return null;
  const observed = latest(handle.jobId)!;
  const finalHistory = get<{ attempts: number; unsafe: number }>(`SELECT COUNT(*) AS attempts,
    MAX(CASE WHEN input_key<>? OR runtime_key IS NOT ? OR tool_started<>0 OR tool_completed<>0
      OR turn_completed<>0 OR blocked_reason IS NOT NULL OR output_json IS NOT NULL
      OR (requested_model IS NOT NULL AND requested_model<>?) THEN 1 ELSE 0 END) AS unsafe
    FROM codex_image_receipts WHERE job_id=?`, observed.input_key, currentRuntime, model, handle.jobId);
  if (!finalHistory || finalHistory.unsafe || finalHistory.attempts !== count) return null;
  const finalRows = all<Receipt>("SELECT * FROM codex_image_receipts WHERE job_id=? ORDER BY attempt", handle.jobId);
  if (finalRows.length !== history.length || finalRows.some((final, index) => final.attempt !== history[index]!.attempt
    || final.thread_id !== history[index]!.thread_id || final.input_key !== row.input_key || final.runtime_key !== currentRuntime
    || !["failed", "interrupted"].includes(final.turn_status ?? ""))) return null;
  return { receiptAttempt: observed.attempt, attempts: count, model };
}

/** Inspect the linked original call BEFORE packing references. This cannot claim
 * an artifact or authorize a retry, so a terminal error does not depend on
 * rebuilding old image boards. Actual collection/retry still verifies inputKey. */
export async function inspectOriginalCodexImageState(ctx: AdapterContext,
  probe: CodexThreadProbe = probeOriginalCodexThread): Promise<AdapterResult<SyncOutput> | null> {
  const handle = scope(ctx); if (!handle) return null;
  let row = latest(handle.jobId); if (!row) return null;
  const blocked = () => row!.blocked_reason ? unresolved(isSelfHarmExecutionImageRefusal(row!.blocked_reason)
    ? "IMAGE_SAFETY_REFUSED" : "CODEX_IMAGE_RECOVERY_REFUSED", row!.blocked_reason) : null;
  if (row.blocked_reason) return blocked();
  if (row.output_json || row.tool_completed || row.turn_completed) return null;
  if (row.thread_id && !["completed", "failed", "interrupted"].includes(row.turn_status ?? "")
    && (!row.probe_at || Date.now() - row.probe_at >= 60_000)) {
    const evidence = await probe(ctx, row.thread_id);
    if (evidence) recordThreadProbe(row, evidence);
    else run("UPDATE codex_image_receipts SET probe_at=? WHERE job_id=? AND attempt=?", Date.now(), row.job_id, row.attempt);
    const current = latest(handle.jobId);
    if (!current || current.attempt !== row.attempt || current.input_key !== row.input_key || current.thread_id !== row.thread_id)
      return unresolved("CODEX_IMAGE_RECOVERY_INPUT_CHANGED", "读取原线程期间回执或轮次改变；未认领旧图或重新提交。");
    row = current;
  }
  if (row.blocked_reason) return blocked();
  if (row.output_json || row.tool_completed || row.turn_completed) return null;
  if (row.turn_status === "failed") {
    const configuration = codexConfigurationError(row.terminal_error ?? "");
    if (configuration && !row.tool_started) return { ok: false, error: configuration };
    return unresolved("CODEX_IMAGE_ORIGINAL_FAILED", `原生图线程已明确失败；不能继续当作平台生成中或重复付费。原错误：${row.terminal_error ?? "没有成功产物证据"}`);
  }
  if (row.turn_status === "interrupted") return unresolved("CODEX_IMAGE_ORIGINAL_INTERRUPTED",
    `原生图线程已经中断，尚无可核验的完成回执；未重新付费提交。${row.execution_error || row.last_stream_error
      ? `原执行原因：${row.execution_error || row.last_stream_error}。` : ""}请核对原线程产物或上传原文件后继续。`);
  return unresolved("CODEX_IMAGE_RECOVERY_PENDING", "原生图调用已有回执，但没有图像工具/本轮完成证据；仅等待核对原线程，不自动重新付费。");
}

async function recoverExactOutput(ctx: AdapterContext, request: WorkerRequest, probe: CodexThreadProbe): Promise<AdapterResult<SyncOutput> | null> {
  const handle = scope(ctx); if (!handle) return null;
  let row = latest(handle.jobId);
  if (!row) return handle.attempt > 1
    ? unresolved("CODEX_IMAGE_RECOVERY_UNCERTAIN", "该生图任务中断前没有可核验的 job→线程回执；已阻止自动重新付费，请核对原生成记录。") : null;
  if (row.input_key !== inputKey(ctx, request)) return unresolved("CODEX_IMAGE_RECOVERY_INPUT_CHANGED", "原生图回执与当前任务输入/参考版本不一致；不串用旧图，也不自动重新付费。");
  if (row.blocked_reason) return unresolved(isSelfHarmExecutionImageRefusal(row.blocked_reason) ? "IMAGE_SAFETY_REFUSED" : "CODEX_IMAGE_RECOVERY_REFUSED", row.blocked_reason);
  if (hasRateLimitDiagnostic(row) || hasUnstartedNetworkInterruption(row)) {
    const retry = await codexImageRateLimitRetry(ctx, request, probe);
    if (retry) return { ok: false, error: { code: retry.attempts >= 3 ? "CODEX_IMAGE_RATE_LIMIT_EXHAUSTED" : "CODEX_IMAGE_RATE_LIMITED",
      message: retry.attempts >= 3
        ? "原生图连续限流，3 次执行的技术恢复上限已到；原任务、原线程回执和生图预算保留，请稍后人工确认是否继续。未取得图片，也不推断扣费情况。"
        : "原生图遇到 429 限流；刚核对原线程，本次尚无工具调用或图片完成证据。保留原任务，等待持久冷却许可后有界重试；未取得图片，也不推断扣费情况。",
      retryable: retry.attempts < 3, raw: retry } };
  }
  if (row.output_json) {
    const saved = JSON.parse(row.output_json) as { output: SyncOutput; meta: Record<string, unknown>; sha256: string };
    if (saved.output.path && existsSync(saved.output.path)) {
      const bytes = await readFile(saved.output.path);
      if (sha256Hex(bytes) === saved.sha256 && imageSize(bytes)) return { ok: true, output: saved.output,
        meta: { ...saved.meta, recoveredFromJobReceipt: true, receiptAttempt: row.attempt } };
    }
  }
  const state = await inspectOriginalCodexImageState(ctx, probe);
  const current = latest(handle.jobId);
  if (!current || current.attempt !== row.attempt || current.input_key !== inputKey(ctx, request))
    return unresolved("CODEX_IMAGE_RECOVERY_INPUT_CHANGED", "读取原线程期间任务轮次或参考版本改变；未认领旧图或重新提交。");
  row = current;
  if (state) return state;
  if (!row.thread_id || !/^[\w-]+$/u.test(row.thread_id) || (!row.tool_completed && !row.turn_completed)) {
    return unresolved("CODEX_IMAGE_RECOVERY_PENDING", "原生图调用已有回执，但没有图像工具/本轮完成证据；仅等待核对原线程，不自动重新付费。");
  }
  const directory = join(process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"), "generated_images", row.thread_id);
  const paths = existsSync(directory) ? readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:png|jpe?g|webp)$/iu.test(entry.name))
    .map((entry) => join(directory, entry.name))
    .filter((path) => statSync(path).mtimeMs >= row.started_at - 2000 && statSync(path).size > 0) : [];
  if (paths.length !== 1) return unresolved(paths.length ? "CODEX_IMAGE_RECOVERY_AMBIGUOUS" : "CODEX_IMAGE_RECOVERY_PENDING",
    paths.length ? "原生图线程存在多个图片文件，无法无歧义认领；未重新生图，请核对原图。" : "原生图线程已完成，但图片尚未在对应目录找到；保留原回执，不重新生图。");
  const bytes = await readFile(paths[0]), dimensions = imageSize(bytes);
  if (!dimensions) return unresolved("CODEX_IMAGE_RECOVERY_INVALID_FILE", "原线程图片尚不完整或格式无效；不登记为合格成果，也不自动重新付费。");
  const path = saveBytes(assetPath(ctx.dataDir, `codex-image-${row.thread_id}`, extname(paths[0]).toLowerCase()), bytes);
  const output: SyncOutput = { kind: "file", path, mime: mimeForPath(path, "image/png"), bytes: bytes.byteLength, width: dimensions.width, height: dimensions.height };
  const meta = { codexThreadId: row.thread_id, generatedBy: "codex-built-in-image-gen", recoveredFromJobReceipt: true, receiptAttempt: row.attempt };
  recordCodexImageOutput({ jobId: row.job_id, attempt: row.attempt }, output, meta, sha256Hex(bytes));
  return { ok: true, output, meta };
}