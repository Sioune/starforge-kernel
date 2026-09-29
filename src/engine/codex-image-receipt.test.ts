import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { Codex, type ThreadEvent } from "@openai/codex-sdk";
import type { AdapterContext, WorkerRequest } from "../providers/types.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-image-receipt-"));
process.env.KERNEL_DATA_DIR = directory;
const previousCodexHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = join(directory, "codex-home");
const { db, get, all, run, projectAssetDir } = await import("../db.ts");
const { createDrama } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { createJob, getJob, tick, recoverInterruptedLocalJobs, reconcileOriginalCodexImageJob } = await import("./runner.ts");
const { beginCodexImageReceipt, recordCodexImageEvent, recordCodexImageRefusal, recoverCodexImageOutput } = await import("./codex-image-receipt.ts");
const { codexImageAgentAdapter } = await import("../providers/adapters/codex-image-agent.ts");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64");
const profile = upsertProfile({ id: "receipt-image", label: "回执测试", capability: "image", adapter: "codex-image-agent", config: { timeoutMs: 5000 } });
const originalStart = Codex.prototype.startThread;
let serial = 0;
function fixture() {
  const drama = createDrama({ title: `图像回执${++serial}`, enginePreferences: { automationMode: "codex" } });
  const item = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "SWORD", entityName: "短剑", itemType: "prop-master", title: "短剑", prompt: "完整短剑" });
  const request: WorkerRequest = { prompt: "完整短剑", options: { taskKind: "asset-candidate", taskRole: "asset-candidate-image", autoApprove: false } };
  const created = createJob({ capability: "image", profileId: profile.id, targetType: "asset-item", targetId: item.id, request }); assert.ok(created.ok);
  const context: AdapterContext = { profile, jobId: created.job.id, jobAttempt: 1, dataDir: projectAssetDir(drama.id),
    signal: new AbortController().signal, fetch: async () => { throw new Error("no paid API"); }, log: () => {} };
  return { drama, item, request, context, id: created.job.id, thread: `thread-${serial}` };
}
function generated(thread: string, name = "result.png", bytes = png) {
  const folder = join(process.env.CODEX_HOME!, "generated_images", thread); mkdirSync(folder, { recursive: true });
  const path = join(folder, name); writeFileSync(path, bytes); return path;
}
function completedTool(): ThreadEvent {
  return { type: "item.completed", item: { id: "image-tool", type: "mcp_tool_call", server: "image_gen", tool: "imagegen",
    status: "completed", arguments: {}, result: { content: [{ type: "text", text: "图片生成完成" }], structured_content: {} } } };
}
function evidence(f: ReturnType<typeof fixture>, completed = true) {
  const handle = beginCodexImageReceipt(f.context, f.request)!;
  recordCodexImageEvent(handle, { type: "thread.started", thread_id: f.thread });
  if (completed) recordCodexImageEvent(handle, completedTool());
  return handle;
}
function forbidGeneration() { Codex.prototype.startThread = () => { throw new Error("RECOVERY_MUST_NOT_START_MODEL"); }; }
afterEach(() => { Codex.prototype.startThread = originalStart; run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')"); });
after(() => { if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome; db.close(); rmSync(directory, { recursive: true, force: true }); });

test("重启后真实 runner 精确回收 job 线程中的原图，不调用模型、不自动越过图片QC", async () => {
  const f = fixture(); evidence(f); generated(f.thread); generated("different-job-thread");
  run("UPDATE jobs SET status='running',attempt=1 WHERE id=?", f.id);
  assert.equal(recoverInterruptedLocalJobs(), 1); forbidGeneration();
  const result = await tick(undefined, "codex-asset-image"); assert.ok(result.did); assert.equal(result.status, "succeeded");
  const assets = all<{ selected: number; asset_item_id: string; path: string }>("SELECT selected,asset_item_id,path FROM assets WHERE job_id=?", f.id);
  assert.equal(assets.length, 1); assert.equal(assets[0].selected, 0); assert.equal(assets[0].asset_item_id, f.item.id);
  assert.match(assets[0].path, new RegExp(f.thread)); assert.equal(getJob(f.id)?.attempt, 2);
});

test("旧任务没有 job→thread 回执时明确待核对，不猜目录、不重复付费", async () => {
  const f = fixture(); generated("apparently-related-but-unproven");
  run("UPDATE jobs SET status='running',attempt=1 WHERE id=?", f.id); recoverInterruptedLocalJobs(); forbidGeneration();
  const result = await tick(undefined, "codex-asset-image"); assert.ok(result.did); assert.equal(result.status, "failed");
  assert.equal(getJob(f.id)?.error?.code, "CODEX_IMAGE_RECOVERY_UNCERTAIN"); assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0);
});

test("原 job 低频回收从 pending 到产物落档；不进 paid 队列、不增加 attempt、不跳过QC", async () => {
  const f = fixture(); evidence(f); forbidGeneration();
  run("UPDATE jobs SET status='failed',attempt=1,error_json=? WHERE id=?", JSON.stringify({ code: "CODEX_IMAGE_RECOVERY_PENDING", message: "等待原图" }), f.id);
  assert.equal((await reconcileOriginalCodexImageJob(f.id)).status, "pending");
  assert.equal(getJob(f.id)?.status, "failed"); assert.equal(getJob(f.id)?.attempt, 1);
  generated(f.thread);
  const [a, b] = await Promise.all([reconcileOriginalCodexImageJob(f.id), reconcileOriginalCodexImageJob(f.id)]);
  // Filesystem recovery can finish in either order. At least one caller must win;
  // the loser may observe that the original job has already been collected.
  assert.ok([a, b].some((result) => result.status === "recovered"));
  assert.ok([a, b].every((result) => ["stale", "recovered"].includes(result.status)));
  const assets = all<{ selected: number }>("SELECT selected FROM assets WHERE job_id=?", f.id);
  assert.equal(assets.length, 1); assert.equal(assets[0].selected, 0); assert.equal(getJob(f.id)?.attempt, 1);
});

test("只回收入口不复活已取消、无证据或歧义任务", async () => {
  for (const code of ["CODEX_IMAGE_RECOVERY_UNCERTAIN", "CODEX_IMAGE_RECOVERY_AMBIGUOUS"]) {
    const f = fixture(); evidence(f); generated(f.thread); forbidGeneration();
    run("UPDATE jobs SET status='failed',attempt=1,error_json=? WHERE id=?", JSON.stringify({ code }), f.id);
    assert.equal((await reconcileOriginalCodexImageJob(f.id)).status, "blocked");
    assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0);
  }
  const f = fixture(); evidence(f); generated(f.thread);
  run("UPDATE jobs SET status='cancelled',attempt=1 WHERE id=?", f.id);
  assert.equal((await reconcileOriginalCodexImageJob(f.id)).status, "stale");
  assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0);
});

test("仅 thread.started 或多图歧义不把任意文件当成功；始终不重新生成", async () => {
  for (const completed of [false, true]) {
    const f = fixture(); evidence(f, completed); generated(f.thread);
    if (completed) generated(f.thread, "another.png");
    forbidGeneration();
    const result = await codexImageAgentAdapter.run!({ ...f.context, jobAttempt: 2 }, f.request);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, completed ? "CODEX_IMAGE_RECOVERY_AMBIGUOUS" : "CODEX_IMAGE_RECOVERY_PENDING");
  }
});

test("已明确安全拒绝即便有部分图也不回收、不优选、不重试", async () => {
  const f = fixture(), handle = evidence(f); generated(f.thread);
  recordCodexImageRefusal(handle, "请求因涉及自伤与行刑画面，被图像安全系统拦截"); forbidGeneration();
  const result = await codexImageAgentAdapter.run!({ ...f.context, jobAttempt: 2 }, f.request);
  assert.equal(result.ok, false); if (!result.ok) assert.equal(result.error.code, "IMAGE_SAFETY_REFUSED");
});

test("输入变更、无效图片和取消任务不能被回执恢复掩盖", async () => {
  const changed = fixture(); evidence(changed); generated(changed.thread);
  const badInput = await recoverCodexImageOutput({ ...changed.context, jobAttempt: 2 }, { ...changed.request, prompt: "改变的剧情" });
  assert.equal(badInput?.ok, false); if (badInput && !badInput.ok) assert.equal(badInput.error.code, "CODEX_IMAGE_RECOVERY_INPUT_CHANGED");
  const broken = fixture(); evidence(broken); generated(broken.thread, "result.png", Buffer.from("partial"));
  const invalid = await recoverCodexImageOutput({ ...broken.context, jobAttempt: 2 }, broken.request);
  assert.equal(invalid?.ok, false); if (invalid && !invalid.ok) assert.equal(invalid.error.code, "CODEX_IMAGE_RECOVERY_INVALID_FILE");
  run("UPDATE jobs SET status='cancelled',attempt=1 WHERE id IN (?,?)", changed.id, broken.id);
  assert.equal(recoverInterruptedLocalJobs(), 0); forbidGeneration(); assert.equal((await tick()).did, false);
});

test("stream 首个 thread.started 即持久关联；工具完成后的连接中断直接回收原图", async () => {
  const f = fixture(); let submissions = 0;
  Codex.prototype.startThread = function () {
    submissions++;
    return { id: f.thread, runStreamed: async () => ({ events: (async function* () {
      yield { type: "thread.started", thread_id: f.thread } as ThreadEvent;
      assert.equal(get<{ thread_id: string }>("SELECT thread_id FROM codex_image_receipts WHERE job_id=?", f.id)?.thread_id, f.thread);
      generated(f.thread); yield completedTool(); throw new Error("connection lost after image tool finished");
    })() }) } as unknown as ReturnType<typeof originalStart>;
  };
  const result = await codexImageAgentAdapter.run!(f.context, f.request);
  assert.ok(result.ok); assert.equal(submissions, 1); assert.equal(result.meta?.recoveredFromJobReceipt, true);
  forbidGeneration(); const reattached = await codexImageAgentAdapter.run!({ ...f.context, jobAttempt: 2 }, f.request);
  assert.ok(reattached.ok); assert.equal(reattached.output.path, result.output.path);
});

test("工具明确失败的 stream 不把残留文件登记成功", async () => {
  const f = fixture();
  Codex.prototype.startThread = () => ({ id: f.thread, runStreamed: async () => ({ events: (async function* () {
    yield { type: "thread.started", thread_id: f.thread } as ThreadEvent;
    generated(f.thread);
    const event = completedTool(); if (event.type === "item.completed" && event.item.type === "mcp_tool_call") { event.item.status = "failed"; event.item.error = { message: "图像工具没有完成" }; }
    yield event;
  })() }) } as unknown as ReturnType<typeof originalStart>);
  const result = await codexImageAgentAdapter.run!(f.context, f.request);
  assert.equal(result.ok, false); if (!result.ok) assert.equal(result.error.code, "CODEX_IMAGE_RECOVERY_REFUSED");
});
