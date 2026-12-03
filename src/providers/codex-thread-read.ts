import { spawn } from "node:child_process";
import type { AdapterContext } from "./types.ts";
import { codexImageRuntimeOptions, codexTextRuntimeOptions } from "./codex-text-runtime.ts";
import { isSelfHarmExecutionImageRefusal } from "./image-safety-refusal.ts";
import { nativeCodexImageEvidence } from "./codex-native-image-evidence.ts";
import { codexRuntimeEnv } from "./codex-runtime-env.ts";

export type OriginalThreadEvidence = {
  threadId: string;
  status: "completed" | "failed" | "interrupted" | "active" | "unknown";
  error?: string;
  toolStarted: boolean;
  imageToolCompleted: boolean;
  model?: string;
  blockedReason?: string;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** A strict projection: a partial/unknown thread must never prove no tool ran. */
export function originalThreadEvidence(value: unknown, threadId: string): OriginalThreadEvidence | null {
  const thread = record(record(value).thread);
  if (thread.id !== threadId || !Array.isArray(thread.turns) || thread.turns.length !== 1) return null;
  const turn = record(thread.turns[0]);
  if (!Array.isArray(turn.items) || (turn.itemsView !== undefined && turn.itemsView !== "full")) return null;
  const items = turn.items.map(record);
  const safeText = new Set(["userMessage", "agentMessage", "reasoning", "plan"]);
  const toolStarted = items.some(item => !safeText.has(String(item.type)));
  const toolText = (item: Record<string, unknown>) => {
    const content = record(item.result).content;
    return Array.isArray(content) ? content.map(record).filter(part => part.type === "text").map(part => String(part.text ?? "")).join("\n") : "";
  };
  const imageToolCompleted = items.some(item => item.type === "mcpToolCall"
    && /image_?gen/iu.test(`${item.server} ${item.tool}`) && item.status === "completed" && !item.error
    && !isSelfHarmExecutionImageRefusal(toolText(item)))
    || items.some(item => nativeCodexImageEvidence(item)?.completed);
  const status = record(thread.status).type === "active" ? "active" : ["completed", "failed", "interrupted"].includes(String(turn.status))
    ? turn.status as "completed" | "failed" | "interrupted" : turn.status === "inProgress" ? "active" : "unknown";
  const error = record(turn.error).message;
  const failedImage = items.find(item => item.type === "mcpToolCall"
    && /image_?gen/iu.test(`${item.server} ${item.tool}`) && (item.status === "failed" || item.error || isSelfHarmExecutionImageRefusal(toolText(item))));
  const refused = items.find(item => item.type === "agentMessage" && isSelfHarmExecutionImageRefusal(String(item.text ?? "")));
  const nativeFailure = items.map(nativeCodexImageEvidence).find(item => item?.blockedReason)?.blockedReason;
  const blockedReason = refused ? String(refused.text) : nativeFailure ?? (failedImage
    ? String(record(failedImage.error).message ?? (toolText(failedImage) || "原图像工具明确失败，不能把部分图片当成功成果")) : undefined);
  // A model from this one-turn original thread is provenance, not permission to
  // change the job's snapshot or replay an interrupted call through a new model.
  const model = typeof thread.model === "string" && /^[\w.:/-]{1,200}$/u.test(thread.model) ? thread.model : undefined;
  return { threadId, status, toolStarted, imageToolCompleted, ...(typeof error === "string" ? { error } : {}),
    ...(blockedReason ? { blockedReason } : {}), ...(model ? { model } : {}) };
}

/** Collection-only official app-server protocol. No start/resume/steer request or
 * model input is possible here. An observation failure is not a terminal turn. */
export async function readOriginalCodexThread(threadId: string, options: {
  executable: string; args?: string[]; timeoutMs?: number; signal?: AbortSignal;
}): Promise<OriginalThreadEvidence | null> {
  if (!/^[\w-]+$/u.test(threadId) || options.signal?.aborted) return null;
  return new Promise(resolve => {
    const child = spawn(options.executable, options.args ?? ["app-server"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: codexRuntimeEnv() });
    let buffer = "", bytes = 0, settled = false, result: OriginalThreadEvidence | null = null;
    // thread/read 不再内联完整 turns（0.159+ 改为分页）。先取线程元数据，
    // 再用 thread/turns/list（含 items）拼成单轮证据；缺失时才回退到 thread/items/list。
    let threadMeta: Record<string, unknown> = {};
    let turn: Record<string, unknown> = {};
    const finish = (value: OriginalThreadEvidence | null) => {
      if (settled) return;
      settled = true; result = value; clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      child.stdin.end(); child.kill();
    };
    const build = (items: unknown[]) => originalThreadEvidence({
      thread: { id: threadMeta.id, model: threadMeta.model, status: threadMeta.status,
        turns: [{ status: turn.status, error: turn.error, items, itemsView: "full" }] },
    }, threadId);
    const abort = () => finish(null);
    const timer = setTimeout(() => finish(null), options.timeoutMs ?? 20_000);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    child.on("error", () => { finish(null); resolve(null); });
    child.on("close", () => { finish(null); resolve(result); });
    child.stdin.on("error", () => finish(null));
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > 16 * 1024 * 1024) { finish(null); return; }
      buffer += chunk;
      let newline: number;
      while (!settled && (newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let response: Record<string, unknown>;
        try { response = record(JSON.parse(line)); } catch { finish(null); return; }
        if (response.error) { finish(null); return; }
        if (response.id === 1 && response.result) {
          child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
          child.stdin.write(`${JSON.stringify({ id: 2, method: "thread/read", params: { threadId } })}\n`);
        } else if (response.id === 2 && response.result) {
          threadMeta = record(record(response.result).thread);
          child.stdin.write(`${JSON.stringify({ id: 3, method: "thread/turns/list", params: { threadId, limit: 1 } })}\n`);
        } else if (response.id === 3 && response.result) {
          const turns = record(response.result).data;
          if (!Array.isArray(turns) || !turns.length) { finish(null); return; }
          turn = record(turns[0]);
          const items = turn.items;
          if (Array.isArray(items)) finish(build(items));
          else child.stdin.write(`${JSON.stringify({ id: 4, method: "thread/items/list", params: { threadId, turnId: turn.id, limit: 200 } })}\n`);
        } else if (response.id === 4 && response.result) {
          const data = record(response.result).data;
          // 空 items 也是有效证据（工具从未启动）；只有 data 缺失才算未知。
          finish(Array.isArray(data) ? build(data.map(entry => record(entry).item)) : null);
        }
      }
    });
    if (!settled) child.stdin.write(`${JSON.stringify({ id: 1, method: "initialize", params: {
      clientInfo: { name: "starforge_image_recovery", version: "0.1.0" },
    } })}\n`);
  });
}

export async function probeOriginalCodexThread(ctx: AdapterContext, threadId: string): Promise<OriginalThreadEvidence | null> {
  // A read-only metadata probe may use the validated text CLI; this does not
  // authorize image execution through it. Missing/unusable paths stay unknown.
  try {
    const executable = codexImageRuntimeOptions(ctx.profile.config).codexPathOverride
      ?? codexTextRuntimeOptions({}).codexPathOverride;
    return executable ? await readOriginalCodexThread(threadId, { executable, signal: ctx.signal }) : null;
  } catch { return null; }
}
