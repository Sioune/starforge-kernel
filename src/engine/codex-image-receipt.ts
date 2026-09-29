import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import type { ThreadEvent } from "@openai/codex-sdk";
import { db, get, run, toJson } from "../db.ts";
import type { AdapterContext, AdapterResult, SyncOutput, WorkerRequest } from "../providers/types.ts";
import { isSelfHarmExecutionImageRefusal } from "../providers/image-safety-refusal.ts";
import { assetPath, imageSize, mimeForPath, saveBytes, sha256Hex } from "../providers/adapters/shared.ts";

type Receipt = {
  job_id: string; attempt: number; input_key: string; thread_id: string | null; started_at: number;
  tool_completed: number; turn_completed: number; blocked_reason: string | null; output_json: string | null;
};
export type CodexImageReceiptHandle = { jobId: string; attempt: number };
let initialized = false;
export function ensureCodexImageReceiptSchema(): void {
  if (initialized) return;
  db.exec(`CREATE TABLE IF NOT EXISTS codex_image_receipts (
    job_id TEXT NOT NULL, attempt INTEGER NOT NULL, input_key TEXT NOT NULL, thread_id TEXT,
    started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, tool_completed INTEGER NOT NULL DEFAULT 0,
    turn_completed INTEGER NOT NULL DEFAULT 0, blocked_reason TEXT, output_json TEXT,
    PRIMARY KEY(job_id,attempt)
  )`);
  initialized = true;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, part]) => part !== undefined)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, part]) => `${JSON.stringify(key)}:${stable(part)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
function inputKey(ctx: AdapterContext, request: WorkerRequest): string {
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
export function beginCodexImageReceipt(ctx: AdapterContext, request: WorkerRequest): CodexImageReceiptHandle | null {
  const handle = scope(ctx); if (!handle) return null;
  ensureCodexImageReceiptSchema();
  run("INSERT INTO codex_image_receipts(job_id,attempt,input_key,started_at,updated_at) VALUES (?,?,?,?,?)",
    handle.jobId, handle.attempt, inputKey(ctx, request), Date.now(), Date.now());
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
  if (event.type === "item.completed") {
    const item = event.item;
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
  if (event.type === "turn.completed") run("UPDATE codex_image_receipts SET turn_completed=1,updated_at=? WHERE job_id=? AND attempt=?",
    Date.now(), handle.jobId, handle.attempt);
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
export async function recoverCodexImageOutput(ctx: AdapterContext, request: WorkerRequest): Promise<AdapterResult<SyncOutput> | null> {
  try { return await recoverExactOutput(ctx, request); }
  catch (error) { return unresolved("CODEX_IMAGE_RECOVERY_IO_FAILED", `原生图产物读取失败；保留回执且不重新生图：${String(error)}`); }
}

async function recoverExactOutput(ctx: AdapterContext, request: WorkerRequest): Promise<AdapterResult<SyncOutput> | null> {
  const handle = scope(ctx); if (!handle) return null;
  const row = latest(handle.jobId);
  if (!row) return handle.attempt > 1
    ? unresolved("CODEX_IMAGE_RECOVERY_UNCERTAIN", "该生图任务中断前没有可核验的 job→线程回执；已阻止自动重新付费，请核对原生成记录。") : null;
  if (row.input_key !== inputKey(ctx, request)) return unresolved("CODEX_IMAGE_RECOVERY_INPUT_CHANGED", "原生图回执与当前任务输入/参考版本不一致；不串用旧图，也不自动重新付费。");
  if (row.blocked_reason) return unresolved(isSelfHarmExecutionImageRefusal(row.blocked_reason) ? "IMAGE_SAFETY_REFUSED" : "CODEX_IMAGE_RECOVERY_REFUSED", row.blocked_reason);
  if (row.output_json) {
    const saved = JSON.parse(row.output_json) as { output: SyncOutput; meta: Record<string, unknown>; sha256: string };
    if (saved.output.path && existsSync(saved.output.path)) {
      const bytes = await readFile(saved.output.path);
      if (sha256Hex(bytes) === saved.sha256 && imageSize(bytes)) return { ok: true, output: saved.output,
        meta: { ...saved.meta, recoveredFromJobReceipt: true, receiptAttempt: row.attempt } };
    }
  }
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
