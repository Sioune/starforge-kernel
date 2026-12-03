import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { originalThreadEvidence, readOriginalCodexThread } from "./codex-thread-read.ts";
import { nativeCodexImageEvidence } from "./codex-native-image-evidence.ts";
const directory = mkdtempSync(join(tmpdir(), "starforge-thread-read-"));
after(() => rmSync(directory, { recursive: true, force: true }));
const response = (status: string, items: unknown[] = []) => ({ thread: { id: "original-thread", status: { type: "notLoaded" },
  turns: [{ status, items, error: { message: "model_not_found" } }] } });

test("原线程终态严格投影：错误、工具、活跃及多轮均不由等待超时猜测", () => {
  assert.equal(originalThreadEvidence(response("failed"), "original-thread")?.status, "failed");
  assert.equal(originalThreadEvidence(response("failed"), "another-thread"), null);
  const extra = response("failed"); extra.thread.turns.push({ status: "inProgress", items: [], error: { message: "" } });
  assert.equal(originalThreadEvidence(extra, "original-thread"), null);
  const active = response("failed"); active.thread.status.type = "active";
  assert.equal(originalThreadEvidence(active, "original-thread")?.status, "active");
  assert.equal(originalThreadEvidence(response("interrupted", [{ type: "dynamicToolCall" }]), "original-thread")?.toolStarted, true);
  const malformed = response("failed"); delete (malformed.thread.turns[0] as { items?: unknown[] }).items;
  assert.equal(originalThreadEvidence(malformed, "original-thread"), null);
});

test("原图像失败工具/安全拒绝不得被完成回执和残留图片掩盖", () => {
  const tool = { type: "mcpToolCall", server: "image_gen", tool: "imagegen", status: "failed", error: { message: "图像工具失败" } };
  assert.equal(originalThreadEvidence(response("completed", [tool]), "original-thread")?.blockedReason, "图像工具失败");
  const refused = { type: "agentMessage", text: "请求因涉及自伤与行刑画面，被图像安全系统拦截" };
  assert.match(originalThreadEvidence(response("completed", [refused]), "original-thread")?.blockedReason ?? "", /安全系统拦截/);
  const toolRefusal = { ...tool, status: "completed", error: null, result: { content: [{ type: "text", text: refused.text }] } };
  const evidence = originalThreadEvidence(response("completed", [toolRefusal]), "original-thread");
  assert.equal(evidence?.imageToolCompleted, false); assert.match(evidence?.blockedReason ?? "", /安全系统拦截/);
});

test("原线程新内置图像回执完成可核验，模型仅作为同一原线程来源", () => {
  const result = { ...response("interrupted", [{ type: "imageGeneration", status: "completed", result: "image-bytes", failure: null }]) };
  Object.assign(result.thread, { model: "gpt-5.6-sol" });
  Object.assign(result.thread.turns[0], { itemsView: "full" });
  const evidence = originalThreadEvidence(result, "original-thread");
  assert.equal(evidence?.status, "interrupted"); assert.equal(evidence?.toolStarted, true);
  assert.equal(evidence?.imageToolCompleted, true); assert.equal(evidence?.model, "gpt-5.6-sol");
  assert.equal(evidence?.blockedReason, undefined);
});

test("摘要或未加载条目不能证明无工具，不能用于付费重试证据", () => {
  for (const itemsView of ["summary", "notLoaded", null]) {
    const result = response("failed"); Object.assign(result.thread.turns[0], { itemsView });
    assert.equal(originalThreadEvidence(result, "original-thread"), null);
  }
});

test("新内置图像失败和安全拒绝压过本轮完成及残留路径", () => {
  for (const failure of ["图像工具失败", { message: "请求因涉及自伤与行刑画面，被图像安全系统拦截" }, {}]) {
    const item = { type: "imageGeneration", status: "completed", result: "partial", savedPath: "partial.png", failure };
    const evidence = originalThreadEvidence(response("completed", [item]), "original-thread");
    assert.equal(evidence?.imageToolCompleted, false); assert.ok(evidence?.blockedReason);
  }
  assert.match(originalThreadEvidence(response("completed", [{ type: "imageGeneration", status: "failed" }]),
    "original-thread")?.blockedReason ?? "", /明确失败/);
});

test("SDK 与原线程新图像格式只接受明确完成，不猜未知格式或复制输出路径", () => {
  assert.equal(nativeCodexImageEvidence({ type: "image_generation", status: "completed", saved_path: "original.png" })?.completed, true);
  for (const item of [{ type: "imageGeneration", status: "inProgress", result: "partial" },
    { type: "imageGeneration", status: "completed", result: "", savedPath: "" },
    { type: "image_generation", status: "unknown", saved_path: "some.png" }]) {
    assert.equal(nativeCodexImageEvidence(item)?.completed, false);
  }
  assert.equal(nativeCodexImageEvidence({ type: "futureImageTool", status: "completed" }), null);
});

async function probe(fixture: unknown, name: string, timeoutMs = 3000) {
  const path = join(directory, `${name}.json`), log = join(directory, `${name}.log`);
  writeFileSync(path, JSON.stringify(fixture));
  const result = await readOriginalCodexThread("original-thread", { executable: process.execPath,
    args: [join(import.meta.dirname, "fixtures", "codex-thread-reader.mjs"), path, log], timeoutMs });
  return { result, methods: readFileSync(log, "utf8").trim().split("\n") };
}

test("实际子进程只发送 initialize/initialized/thread-read，不恢复或开始任何模型任务", async () => {
  const result = await probe({ result: response("failed") }, "failure");
  assert.equal(result.result?.status, "failed");
  // 新协议会继续用 thread/turns/list、thread/items/list 分页读取；只能读，不能恢复/开始任务。
  assert.deepEqual(result.methods.slice(0, 3), ["initialize", "initialized", "thread/read"]);
  for (const method of result.methods) assert.match(method, /^(initialize|initialized|thread\/(read|turns\/list|items\/list))$/u,
    `不允许的 RPC：${method}`);
});

test("读线程超时、RPC 错误及错线程均保持未知；不冒充终态，不续跑", async () => {
  for (const [name, fixture] of [["timeout", { hang: true }], ["rpc-error", { error: { message: "unavailable" } }],
    ["wrong", { result: { thread: { id: "other", turns: [] } } }]] as const) {
    const { result, methods } = await probe(fixture, name, name === "timeout" ? 500 : 3000);
    assert.equal(result, null);
    for (const method of methods) assert.match(method, /^(initialize|initialized|thread\/(read|turns\/list|items\/list))$/u,
      `不允许的 RPC：${method}`);
  }
});
