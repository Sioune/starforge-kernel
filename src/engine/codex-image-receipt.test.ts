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
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
const { createAssetItem, approveAssetDesignBrief } = await import("../assets/asset-items.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { createJob, getJob, getJobExecution, tick, recoverInterruptedLocalJobs, reconcileOriginalCodexImageJob } = await import("./runner.ts");
const { beginCodexImageReceipt, recordCodexImageEvent, recordCodexImageRefusal, recordCodexImageExecutionError,
  recoverCodexImageOutput, codexImageUnsubmittedRetry, codexImageRateLimitRetry } = await import("./codex-image-receipt.ts");
const { originalThreadEvidence } = await import("../providers/codex-thread-read.ts");
const { codexImageAgentAdapter, runCodexImageAgent } = await import("../providers/adapters/codex-image-agent.ts");
const { startEpisodePipeline, getEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot, keyframeInputSignature } = await import("../pipeline/episode-pipeline.ts");
const { planRecoveryIssue } = await import("../pipeline/recovery-policy.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const previousImageRuntime = process.env.KERNEL_CODEX_IMAGE_EXECUTABLE;
const previousTextRuntime = process.env.KERNEL_CODEX_TEXT_EXECUTABLE;
delete process.env.KERNEL_CODEX_IMAGE_EXECUTABLE; delete process.env.KERNEL_CODEX_TEXT_EXECUTABLE;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64");
const profile = upsertProfile({ id: "receipt-image", label: "回执测试", capability: "image", adapter: "codex-image-agent", config: { timeoutMs: 5000 } });
const originalStart = Codex.prototype.startThread;
const originalFetch = globalThis.fetch;
let serial = 0;
function fixture() {
  const drama = createDrama({ title: `图像回执${++serial}`, enginePreferences: { automationMode: "codex" } });
  const item = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "SWORD", entityName: "短剑", itemType: "prop-master", title: "短剑", prompt: "完整短剑" });
  approveAssetDesignBrief(item.id, { prompt: "完整短剑", profileLabel: "回执测试设定" });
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
afterEach(() => { Codex.prototype.startThread = originalStart; globalThis.fetch = originalFetch; delete process.env.KERNEL_CODEX_IMAGE_EXECUTABLE;
  run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')"); run("UPDATE episode_pipelines SET status='paused'"); });
after(() => { if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
  if (previousImageRuntime === undefined) delete process.env.KERNEL_CODEX_IMAGE_EXECUTABLE; else process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = previousImageRuntime;
  if (previousTextRuntime === undefined) delete process.env.KERNEL_CODEX_TEXT_EXECUTABLE; else process.env.KERNEL_CODEX_TEXT_EXECUTABLE = previousTextRuntime;
  db.close(); rmSync(directory, { recursive: true, force: true }); });

test("重启后真实 runner 精确回收 job 线程中的原图，不调用模型、不自动越过图片QC", async () => {
  const f = fixture(); evidence(f); generated(f.thread); generated("different-job-thread");
  run("UPDATE jobs SET status='running',attempt=1 WHERE id=?", f.id);
  assert.equal(recoverInterruptedLocalJobs(), 1); forbidGeneration();
  const result = await tick(undefined, "codex-asset-image"); assert.ok(result.did); assert.equal(result.status, "succeeded");
  const assets = all<{ selected: number; asset_item_id: string; path: string }>("SELECT selected,asset_item_id,path FROM assets WHERE job_id=?", f.id);
  assert.equal(assets.length, 1); assert.equal(assets[0].selected, 0); assert.equal(assets[0].asset_item_id, f.item.id);
  assert.match(assets[0].path, new RegExp(f.thread)); assert.equal(getJob(f.id)?.attempt, 2);
});

test("生图会话由宿主提供技能，禁止命令工具；保留内置生图和原任务一次调用", async () => {
  const f = fixture(); let submissions = 0;
  const skillDirectory = join(process.env.CODEX_HOME!, "skills", ".system", "imagegen");
  mkdirSync(skillDirectory, { recursive: true });
  writeFileSync(join(skillDirectory, "SKILL.md"), "# Image Generation\nHOST_LOADED_IMAGE_WORKFLOW\nUse the built-in image tool.");
  Codex.prototype.startThread = function () {
    submissions++;
    const config = (this as unknown as { options: { config: Record<string, any> } }).options.config;
    assert.equal(config.features.shell_tool, false);
    assert.equal(config.features.image_generation, true);
    assert.equal(config.features.skill_mcp_dependency_install, false);
    assert.deepEqual(config.skills.config, [{ path: skillDirectory, enabled: false }]);
    assert.match(config.developer_instructions, /不得因等待超时重复调用/);
    return { id: f.thread, runStreamed: async (input: any) => {
      assert.match(input[0].text, /HOST_LOADED_IMAGE_WORKFLOW/);
      assert.match(input[0].text, /完整短剑/);
      assert.match(input[0].text, /不传 size、quality、aspect_ratio、n/);
      assert.match(input[0].text, /不能同时传两种参考参数/);
      return { events: (async function* () {
        yield { type: "thread.started", thread_id: f.thread } as ThreadEvent;
        generated(f.thread); yield completedTool();
        yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } } as ThreadEvent;
      })() };
    } } as unknown as ReturnType<typeof originalStart>;
  };
  const result = await runCodexImageAgent(f.context, f.request);
  assert.ok(result.ok, JSON.stringify(result)); assert.equal(submissions, 1);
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

test("原生图 CLI 重连提示不截断同一生成；非致命 error 项不记成工具，原回执完成后仅登记一次", async () => {
  const f=fixture();let submissions=0,continued=false;
  Codex.prototype.startThread=()=>{submissions++;return {id:f.thread,runStreamed:async()=>({events:(async function*(){
    yield {type:"thread.started",thread_id:f.thread} as ThreadEvent;
    yield {type:"item.completed",item:{id:"warning",type:"error",message:"MCP optional startup warning"}} as ThreadEvent;
    assert.equal(get<{tool_started:number}>("SELECT tool_started FROM codex_image_receipts WHERE job_id=?",f.id)?.tool_started,0);
    yield {type:"error",message:"Reconnecting... 2/5 (request timed out)"} as ThreadEvent;
    continued=true;generated(f.thread);yield completedTool();
    yield {type:"turn.completed",usage:{input_tokens:1,cached_input_tokens:0,output_tokens:1}} as ThreadEvent;
  })()})} as unknown as ReturnType<typeof originalStart>;};
  const result=await runCodexImageAgent(f.context,f.request);
  assert.ok(result.ok);assert(continued);assert.equal(submissions,1);
  const receipt=get<{reconnect_count:number;execution_error:string|null;turn_completed:number}>("SELECT * FROM codex_image_receipts WHERE job_id=?",f.id)!;
  assert.equal(receipt.reconnect_count,1);assert.equal(receipt.execution_error,null);assert.equal(receipt.turn_completed,1);
  forbidGeneration();assert.ok((await runCodexImageAgent({...f.context,jobAttempt:2},f.request)).ok);
});

test("重连最终失败保留真实原因；原线程 interrupted 不覆盖诊断，不再付费提交",async()=>{
  const f=fixture();let submissions=0;
  Codex.prototype.startThread=()=>{submissions++;return {id:f.thread,runStreamed:async()=>({events:(async function*(){
    yield {type:"thread.started",thread_id:f.thread} as ThreadEvent;
    yield {type:"error",message:"Reconnecting... 5/5 (request timed out)"} as ThreadEvent;
    throw new Error("Codex Exec exited with code 1: response stream failed after retries");
  })()})} as unknown as ReturnType<typeof originalStart>;};
  const probe=async()=>({threadId:f.thread,status:"interrupted" as const,toolStarted:false,imageToolCompleted:false});
  const result=await runCodexImageAgent(f.context,f.request,probe);
  assert.equal(result.ok,false);if(!result.ok){assert.equal(result.error.code,"CODEX_IMAGE_ORIGINAL_INTERRUPTED");assert.match(result.error.message,/response stream failed after retries/);}
  const receipt=get<{execution_error:string;tool_started:number}>("SELECT * FROM codex_image_receipts WHERE job_id=?",f.id)!;
  assert.match(receipt.execution_error,/response stream failed/);assert.equal(receipt.tool_started,0);
  forbidGeneration();const again=await runCodexImageAgent({...f.context,jobAttempt:2},f.request,probe);assert.equal(again.ok,false);assert.equal(submissions,1);
});

test("真正错误不冒充重连，流没有完成证据也不因残留文件误登记成功",async()=>{
  for(const fatal of [true,false]){
    const f=fixture();let resumed=false;
    Codex.prototype.startThread=()=>({id:f.thread,runStreamed:async()=>({events:(async function*(){
      yield {type:"thread.started",thread_id:f.thread} as ThreadEvent;
      generated(f.thread);
      yield {type:"error",message:fatal?"Unauthorized: login required":"Reconnecting... 1/5 (request timed out)"} as ThreadEvent;
      resumed=true;
    })()})} as unknown as ReturnType<typeof originalStart>);
    const result=await runCodexImageAgent(f.context,f.request,async()=>null);
    assert.equal(result.ok,false);assert.equal(resumed,!fatal);assert.equal(all("SELECT id FROM assets WHERE job_id=?",f.id).length,0);
  }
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

test("新内置图像工具完成后连接中断，真实 adapter 回收原文件且不再次生成", async () => {
  const f = fixture(); let submissions = 0;
  Codex.prototype.startThread = function () {
    submissions++;
    return { id: f.thread, runStreamed: async () => ({ events: (async function* () {
      yield { type: "thread.started", thread_id: f.thread } as ThreadEvent;
      generated(f.thread);
      yield { type: "item.completed", item: { id: "native-image", type: "image_generation", status: "completed",
        result: "image-bytes", failure: null, saved_path: "ignored-external-path.png" } } as unknown as ThreadEvent;
      throw new Error("connection lost after native image finished");
    })() }) } as unknown as ReturnType<typeof originalStart>;
  };
  const result = await runCodexImageAgent(f.context, f.request);
  assert.ok(result.ok); assert.equal(submissions, 1); assert.equal(result.meta?.recoveredFromJobReceipt, true);
  assert.match(result.output.path ?? "", new RegExp(f.thread));
  assert.equal(get<{ tool_completed: number }>("SELECT tool_completed FROM codex_image_receipts WHERE job_id=?", f.id)?.tool_completed, 1);
  forbidGeneration();
  const again = await runCodexImageAgent({ ...f.context, jobAttempt: 2 }, f.request);
  assert.ok(again.ok); assert.equal(again.output.path, result.output.path);
});

test("新图像失败回执在 stream 中持久拦截，完成 turn 和部分文件不登记成果", async () => {
  for (const failure of [{ message: "图像工具明确失败" }, { message: "请求因涉及自伤与行刑画面，被图像安全系统拦截" }]) {
    const f = fixture(); let submissions = 0;
    Codex.prototype.startThread = function () {
      submissions++;
      return { id: f.thread, runStreamed: async () => ({ events: (async function* () {
        yield { type: "thread.started", thread_id: f.thread } as ThreadEvent;
        generated(f.thread);
        yield { type: "item.completed", item: { id: "failed-native-image", type: "image_generation",
          status: "completed", result: "partial", failure } } as unknown as ThreadEvent;
        yield { type: "turn.completed", usage: { input_tokens: 0, output_tokens: 0 } } as ThreadEvent;
      })() }) } as unknown as ReturnType<typeof originalStart>;
    };
    const result = await runCodexImageAgent(f.context, f.request);
    assert.equal(result.ok, false); if (!result.ok) assert.match(result.error.code, /IMAGE_SAFETY_REFUSED|CODEX_IMAGE_RECOVERY_REFUSED/);
    assert.equal(submissions, 1); assert.equal(get<{ tool_completed: number }>("SELECT tool_completed FROM codex_image_receipts WHERE job_id=?", f.id)?.tool_completed, 0);
    forbidGeneration();
    assert.equal((await runCodexImageAgent({ ...f.context, jobAttempt: 2 }, f.request)).ok, false);
    assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0);
  }
});

test("原线程只读探针识别新图像完成后 runner 原编号回收，不跳过图片审核", async () => {
  const f = fixture(); evidence(f, false); generated(f.thread); forbidGeneration();
  run("UPDATE jobs SET status='failed',attempt=1,error_json=? WHERE id=?", JSON.stringify({ code: "CODEX_IMAGE_RECOVERY_PENDING" }), f.id);
  const { originalThreadEvidence } = await import("../providers/codex-thread-read.ts");
  const probe = async () => originalThreadEvidence({ thread: { id: f.thread, model: "gpt-5.6-sol", status: { type: "notLoaded" },
    turns: [{ status: "interrupted", itemsView: "full", items: [{ type: "imageGeneration", status: "completed", result: "original-image", failure: null }] }] } }, f.thread);
  const result = await reconcileOriginalCodexImageJob(f.id, { probe });
  assert.equal(result.status, "recovered"); assert.equal(getJob(f.id)?.attempt, 1);
  assert.deepEqual(all<{ selected: number }>("SELECT selected FROM assets WHERE job_id=?", f.id).map(row => row.selected), [0]);
});

test("原线程新图像失败被 runner 显示为原始失败，不收回部分文件或重新提交", async () => {
  const f = fixture(); evidence(f, false); generated(f.thread); forbidGeneration();
  run("UPDATE jobs SET status='failed',attempt=1,error_json=? WHERE id=?", JSON.stringify({ code: "CODEX_IMAGE_RECOVERY_PENDING" }), f.id);
  const { originalThreadEvidence } = await import("../providers/codex-thread-read.ts");
  const probe = async () => originalThreadEvidence({ thread: { id: f.thread, status: { type: "notLoaded" }, turns: [{ status: "completed", itemsView: "full",
    items: [{ type: "imageGeneration", status: "failed", failure: { message: "原图像生成失败" } }] }] } }, f.thread);
  const result = await reconcileOriginalCodexImageJob(f.id, { probe });
  assert.equal(result.status, "blocked"); assert.equal(result.code, "CODEX_IMAGE_RECOVERY_REFUSED");
  assert.equal(getJob(f.id)?.attempt, 1); assert.equal(getJob(f.id)?.status, "failed");
  assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0);
});

test("新图像失败更新未等到 item.completed 也持久保留，不被随后 turn 完成覆盖", async () => {
  const f = fixture(), handle = evidence(f, false); generated(f.thread); forbidGeneration();
  recordCodexImageEvent(handle, { type: "item.updated", item: { type: "image_generation", id: "failed-image",
    status: "failed", failure: { message: "原生图工具失败更新" } } } as unknown as ThreadEvent);
  recordCodexImageEvent(handle, { type: "turn.completed", usage: { input_tokens: 0, output_tokens: 0 } } as ThreadEvent);
  const result = await recoverCodexImageOutput({ ...f.context, jobAttempt: 2 }, f.request);
  assert.equal(result?.ok, false); if (result && !result.ok) assert.equal(result.error.code, "CODEX_IMAGE_RECOVERY_REFUSED");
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

const modelError = "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.";
const failedProbe = async (_ctx: AdapterContext, threadId: string) => ({ threadId, status: "failed" as const,
  error: modelError, toolStarted: false, imageToolCompleted: false });

test("turn.failed 模型配置错误不被回收覆盖为永久 pending；同运行时不重试", async () => {
  const f = fixture(); let submissions = 0;
  Codex.prototype.startThread = () => { submissions++; return { id: f.thread, runStreamed: async () => ({ events: (async function* () {
    yield { type: "thread.started", thread_id: f.thread } as ThreadEvent;
    yield { type: "turn.failed", error: { message: modelError } } as ThreadEvent;
  })() }) } as unknown as ReturnType<typeof originalStart>; };
  const result = await runCodexImageAgent(f.context, f.request, failedProbe);
  assert.equal(result.ok, false); if (!result.ok) assert.equal(result.error.code, "CODEX_MODEL_UNAVAILABLE");
  const retry = await runCodexImageAgent({ ...f.context, jobAttempt: 2 }, f.request, failedProbe);
  assert.equal(retry.ok, false); assert.equal(submissions, 1);
  assert.equal(get<{ turn_status: string }>("SELECT turn_status FROM codex_image_receipts WHERE job_id=?", f.id)?.turn_status, "failed");
});

test("旧 pending 按只读原线程终态纠正错误；3 类中断/观察失败不当作新提交许可", async () => {
  for (const status of ["failed", "interrupted", "unknown"] as const) {
    const f = fixture(); evidence(f, false); forbidGeneration();
    run("UPDATE jobs SET status='failed',attempt=1,error_json=? WHERE id=?", JSON.stringify({ code: "CODEX_IMAGE_RECOVERY_PENDING" }), f.id);
    const probe = status === "unknown" ? async () => null : async (_ctx: AdapterContext, threadId: string) => ({
      threadId, status, error: status === "failed" ? modelError : undefined, toolStarted: false, imageToolCompleted: false });
    const result = await reconcileOriginalCodexImageJob(f.id, { probe });
    assert.equal(result.code, status === "failed" ? "CODEX_MODEL_UNAVAILABLE" : status === "interrupted"
      ? "CODEX_IMAGE_ORIGINAL_INTERRUPTED" : "CODEX_IMAGE_RECOVERY_PENDING");
    assert.equal(getJob(f.id)?.status, "failed"); assert.equal(getJob(f.id)?.attempt, 1);
    assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0);
  }
});

test("兼容运行时只允许有新鲜无工具失败证据的原输入重试，并固定原默认模型", async () => {
  const f = fixture(); evidence(f, false); process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = process.execPath;
  let submissions = 0;
  Codex.prototype.startThread = options => { submissions++; assert.equal(options?.model, "gpt-6.1-sol");
    return { id: `${f.thread}-retry`, runStreamed: async () => ({ events: (async function* () {
      yield { type: "thread.started", thread_id: `${f.thread}-retry` } as ThreadEvent;
      generated(`${f.thread}-retry`); yield completedTool(); yield { type: "turn.completed", usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } } as ThreadEvent;
    })() }) } as unknown as ReturnType<typeof originalStart>; };
  const result = await runCodexImageAgent({ ...f.context, jobAttempt: 2 }, f.request, failedProbe);
  assert.ok(result.ok); assert.equal(submissions, 1); assert.equal(result.meta?.preservedModel, "gpt-6.1-sol");
  assert.equal(all("SELECT attempt FROM codex_image_receipts WHERE job_id=?", f.id).length, 2);
});

test("工具已启动、中断、错线程、证据不足、改稿及同运行时均拒绝自动重投", async () => {
  for (const mode of ["tool", "interrupt", "wrong", "missing", "changed", "same-runtime"] as const) {
    const f = fixture();
    if (mode === "same-runtime") process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = process.execPath;
    const handle = evidence(f, false); process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = process.execPath;
    if (mode === "tool") recordCodexImageEvent(handle, { type: "item.started", item: { id: "exec", type: "command_execution", command: "image tool may run", aggregated_output: "", status: "in_progress" } });
    const probe = mode === "missing" ? async () => null : async (ctx: AdapterContext, threadId: string) => ({ ...await failedProbe(ctx, threadId),
      ...(mode === "interrupt" ? { status: "interrupted" as const } : {}), ...(mode === "wrong" ? { threadId: "other" } : {}) });
    assert.equal(await codexImageUnsubmittedRetry(f.context, mode === "changed" ? { ...f.request, prompt: "新稿" } : f.request, probe), null);
    delete process.env.KERNEL_CODEX_IMAGE_EXECUTABLE;
  }
});

test("原线程模型与不可变任务证据矛盾时，修正运行时也不能静默切模型重投", async () => {
  const f = fixture(); evidence(f, false); process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = process.execPath;
  const result = await codexImageUnsubmittedRetry(f.context, f.request, async (ctx, threadId) => ({
    ...await failedProbe(ctx, threadId), model: "gpt-5.6-sol",
  }));
  assert.equal(result, null);
});

async function activeFixture() {
  const f = fixture(); const episode = createEpisode({ dramaId: f.drama.id, code: "E01", title: "原回执" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "原回执", prompt: "空景" });
  assert.ok(addShotAssetRef({ shotId: shot.id, itemId: f.item.id }).ok);
  (await import("../providers/seed.ts")).seedProfilesIfEmpty();
  startEpisodePipeline(episode.id, { executionMode: "end-to-end", textProfileId: "text-codex-local", imageProfileId: profile.id });
  const parent = get<{ id: string; run_id: string; config_json: string }>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", JSON.stringify({ shotSchedulerVersion: 1 }), parent.id);
  getEpisodePipeline(episode.id, true); // Initialize the actual per-shot schema, without ticking or submitting work.
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,created_at,updated_at)
    VALUES (?,?,?,?,?,'running','prepare-assets',?,?,?,0,'test',?,?)`, `child-${serial}`, parent.id, shot.id, episode.id, parent.run_id,
    parent.config_json, JSON.stringify({ activeTargetId: f.item.id }), f.id, new Date().toISOString(), new Date().toISOString());
  evidence(f, false); run("UPDATE jobs SET status='failed',attempt=1,error_json=? WHERE id=?", JSON.stringify({ code: "CODEX_IMAGE_RECOVERY_PENDING" }), f.id);
  return { ...f, parent, episode, shot, childId: `child-${serial}` };
}

test("自动流水线只重排当前运行镜的未提交任务；原 job/输入/供应商不变，不复活历史手工任务", async () => {
  const f = await activeFixture(); process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = process.execPath; forbidGeneration();
  const before = get<{ input_json: string; profile_snapshot_json: string }>("SELECT input_json,profile_snapshot_json FROM jobs WHERE id=?", f.id)!;
  const result = await reconcileOriginalCodexImageJob(f.id, { probe: failedProbe, allowUnsubmittedRetry: true });
  assert.equal(result.status, "requeued"); assert.equal(getJob(f.id)?.status, "queued"); assert.equal(getJob(f.id)?.attempt, 1);
  assert.deepEqual(get("SELECT input_json,profile_snapshot_json FROM jobs WHERE id=?", f.id), before);
  assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0);
  delete process.env.KERNEL_CODEX_IMAGE_EXECUTABLE;
  const manual = fixture(); evidence(manual, false); process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = process.execPath;
  run("UPDATE jobs SET status='failed',attempt=1,error_json=? WHERE id=?", JSON.stringify({ code: "CODEX_IMAGE_RECOVERY_PENDING" }), manual.id);
  assert.equal((await reconcileOriginalCodexImageJob(manual.id, { probe: failedProbe, allowUnsubmittedRetry: true })).status, "blocked");
  assert.equal(getJob(manual.id)?.status, "failed");
});

test("读取原线程期间暂停或取消时，不能重排原任务", async () => {
  for (const status of ["paused", "cancelled"] as const) {
    const f = await activeFixture(); process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = process.execPath; forbidGeneration();
    const result = await reconcileOriginalCodexImageJob(f.id, { allowUnsubmittedRetry: true,
      probe: async (ctx, threadId) => { run("UPDATE episode_pipelines SET status=? WHERE id=?", status, f.parent.id); return failedProbe(ctx, threadId); } });
    assert.equal(result.status, "blocked"); assert.equal(getJob(f.id)?.status, "failed"); assert.equal(getJob(f.id)?.attempt, 1);
    delete process.env.KERNEL_CODEX_IMAGE_EXECUTABLE;
  }
});

test("配置修复也不能由默认只回收入口重投；原线程探测中换稿/运行时/轮次或取消均不获许可", async () => {
  const owner = await activeFixture(); process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = process.execPath; forbidGeneration();
  assert.equal((await reconcileOriginalCodexImageJob(owner.id, { probe: failedProbe })).status, "blocked");
  assert.equal(getJob(owner.id)?.status, "failed");
  delete process.env.KERNEL_CODEX_IMAGE_EXECUTABLE;
  for (const mode of ["input", "runtime", "attempt", "abort"] as const) {
    const f = fixture(); evidence(f, false); process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = process.execPath;
    const controller = new AbortController();
    const result = await codexImageUnsubmittedRetry({ ...f.context, signal: controller.signal }, f.request,
      async (ctx, threadId) => {
        if (mode === "input") f.request.prompt = "已修改稿件";
        if (mode === "runtime") delete process.env.KERNEL_CODEX_IMAGE_EXECUTABLE;
        if (mode === "attempt") beginCodexImageReceipt({ ...f.context, jobAttempt: 2 }, f.request);
        if (mode === "abort") controller.abort();
        return failedProbe(ctx, threadId);
      });
    assert.equal(result, null, mode);
    delete process.env.KERNEL_CODEX_IMAGE_EXECUTABLE;
  }
});

function recovering(f: Awaited<ReturnType<typeof activeFixture>>) {
  const issue = planRecoveryIssue({ key: "original-image", runId: f.parent.run_id, inputVersion: f.id,
    code: "CODEX_IMAGE_RECOVERY_PENDING", message: "原调用待核对" }, undefined, 0);
  run("UPDATE episode_pipelines SET stage='prepare-assets' WHERE id=?", f.parent.id);
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", JSON.stringify({ activeTargetId: f.item.id,
    activeAction: "prepare-asset", activeRecoveryKey: issue.key, recoveryIssues: { [issue.key]: issue } }), f.childId);
}
async function pipelineStep(probe: typeof failedProbe) {
  await tickEpisodePipelines("http://no-image-submit.invalid", { originalImageThreadProbe: probe });
  const deadline = Date.now() + 5000;
  while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active), "fixture checkpoint settled");
}

test("真实流水线重排不是恢复成功，queued/running 不误入通用重试，也不提交或跳过", async () => {
  const f = await activeFixture(); recovering(f); process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = process.execPath; forbidGeneration();
  let apiCalls = 0; globalThis.fetch = async () => { apiCalls++; throw new Error("NO_NEW_SUBMISSION"); };
  await pipelineStep(failedProbe);
  assert.equal(getJob(f.id)?.status, "queued");
  for (const status of ["queued", "running"] as const) {
    run("UPDATE jobs SET status=? WHERE id=?", status, f.id);
    await pipelineStep(failedProbe);
    const child = get<{ status: string; state_json: string }>("SELECT status,state_json FROM episode_shot_pipelines WHERE id=?", f.childId)!;
    const state = JSON.parse(child.state_json), issue = state.recoveryIssues["original-image"];
    assert.equal(child.status, "running"); assert.equal(state.activeRecoveryKey, "original-image");
    assert.equal(issue.status, "retry_at"); assert.equal(issue.resolutionEvidence, undefined); assert.equal(issue.resolvedAt, undefined);
    assert.equal(Object.keys(state.skippedTasks ?? {}).length, 0);
  }
  assert.equal(apiCalls, 0); assert.equal(getJob(f.id)?.attempt, 1);
  assert.equal(all("SELECT id FROM jobs WHERE target_id=?", f.item.id).length, 1);
  assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM automation_recovery_observations WHERE run_id=? AND resolved_at IS NOT NULL", f.parent.run_id)!.n, 0);
});

test("真实流水线遇到已中断原图像保留检查点与证据，不进入四轮重画/跳过", async () => {
  const f = await activeFixture(); recovering(f); forbidGeneration();
  globalThis.fetch = async () => { throw new Error("NO_NEW_SUBMISSION"); };
  run("UPDATE codex_image_receipts SET turn_status='interrupted',tool_started=1 WHERE job_id=?", f.id);
  await pipelineStep(failedProbe);
  const child = get<{ status: string; state_json: string; active_job_id: string; error_json: string }>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.childId)!;
  assert.equal(child.status, "attention"); assert.equal(child.active_job_id, f.id);
  assert.equal(JSON.parse(child.error_json).code, "CODEX_IMAGE_ORIGINAL_INTERRUPTED");
  assert.equal(Object.keys(JSON.parse(child.state_json).skippedTasks ?? {}).length, 0);
  assert.equal(getJob(f.id)?.attempt, 1); assert.equal(getJob(f.id)?.status, "failed");
  assert.equal(all("SELECT id FROM jobs WHERE target_id=?", f.item.id).length, 1);
});

test("原线程终态及未知等待不依赖重新拼版；缺失的旧引用不能遮蔽真实模型错误或启动媒体工作", async () => {
  for (const failed of [true, false]) {
    const f = fixture();
    f.request.referenceImages = Array.from({ length: 7 }, (_, index) => ({ role: "character",
      path: join(directory, `missing-original-${serial}-${index}.png`) }));
    run("UPDATE jobs SET input_json=? WHERE id=?", JSON.stringify(f.request), f.id);
    evidence(f, false); forbidGeneration();
    run("UPDATE jobs SET status='failed',attempt=1,error_json=? WHERE id=?", JSON.stringify({ code: "CODEX_IMAGE_RECOVERY_PENDING" }), f.id);
    const before = get<{ n: number }>("SELECT COUNT(*) n FROM media_work_runs")!.n;
    const result = await reconcileOriginalCodexImageJob(f.id, { probe: failed ? failedProbe : async () => null });
    assert.equal(result.code, failed ? "CODEX_MODEL_UNAVAILABLE" : "CODEX_IMAGE_RECOVERY_PENDING");
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM media_work_runs")!.n, before);
    assert.equal(getJob(f.id)?.attempt, 1); assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0);
  }
});

function limitedExecution<T extends Pick<ReturnType<typeof fixture>, "context" | "request" | "thread" | "id">>(
  f: T, attempts = 1, requestedModel: string | null = "gpt-5.6-sol") {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const context = { ...f.context, jobAttempt: attempt }, handle = beginCodexImageReceipt(context, f.request, requestedModel ?? undefined)!;
    recordCodexImageEvent(handle, { type: "thread.started", thread_id: `${f.thread}-rate-${attempt}` });
    recordCodexImageExecutionError(handle, "response stream failed after retries: HTTP 429 Too Many Requests");
    run("UPDATE codex_image_receipts SET turn_status='interrupted' WHERE job_id=? AND attempt=?", f.id, attempt);
  }
  run("UPDATE jobs SET status='failed',attempt=? WHERE id=?", attempts, f.id);
  return { ...f, context: { ...f.context, jobAttempt: attempts }, thread: `${f.thread}-rate-${attempts}` };
}
function limitedFixture(attempts = 1, requestedModel: string | null = "gpt-5.6-sol") {
  return limitedExecution(fixture(), attempts, requestedModel);
}
function manualShotFixture() {
  const drama = createDrama({ title: `分镜429回执${++serial}`, enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "实际人工分镜" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "空景", prompt: "无人空房，窗户关闭。",
    keyframePrompt: "左上：空房窗户关闭。右上：机位靠近。左下：窗户关闭。右下：窗户关闭。" });
  const sourceSignature = keyframeInputSignature(shot);
  const created = createJob({ capability: "image", profileId: profile.id, targetType: "shot", targetId: shot.id,
    manualKeyframeQc: { shotId: shot.id, sourceSignature, profileId: "text-codex-local", preferredAssetId: null },
    request: { prompt: shot.keyframePrompt, options: { taskRole: "keyframe-image", keyframeSourceSignature: sourceSignature } } });
  assert(created.ok);
  const context: AdapterContext = { profile, jobId: created.job.id, jobAttempt: 1, dataDir: projectAssetDir(drama.id),
    signal: new AbortController().signal, fetch: async () => { throw new Error("No paid API"); }, log: () => {} };
  const request = getJobExecution(created.job.id)!.request;
  assert.equal((request.options?.manualKeyframeQc as { shotId?: string })?.shotId, shot.id);
  return { drama, episode, shot, context, request, id: created.job.id, thread: `thread-shot-${serial}` };
}
const rateProbe = async (_ctx: AdapterContext, threadId: string) => ({ threadId, status: "interrupted" as const,
  toolStarted: false, imageToolCompleted: false, model: "gpt-5.6-sol" });
function ratePermit(f: { context: AdapterContext }, patch: Record<string, unknown> = {}) {
  return { code: "CODEX_IMAGE_RATE_LIMITED", rateLimit: { receiptAttempt: f.context.jobAttempt,
    attempts: f.context.jobAttempt, model: "gpt-5.6-sol", nextCheckAt: "2000-01-01T00:00:00.000Z", ...patch } };
}

test("真实SDK纯429流失败由fresh原线程无工具证据分类为冷却，保留原回执而不假完成", async () => {
  const f = fixture(); run("UPDATE jobs SET status='running',attempt=1 WHERE id=?", f.id); let submissions = 0;
  Codex.prototype.startThread = () => { submissions++; return { id: f.thread, runStreamed: async () => ({ events: (async function* () {
    yield { type: "thread.started", thread_id: f.thread } as ThreadEvent;
    yield { type: "error", message: "Reconnecting... 5/5 (HTTP 429 Too Many Requests)" } as ThreadEvent;
    throw new Error("response stream failed after retries: HTTP 429 Too Many Requests");
  })() }) } as unknown as ReturnType<typeof originalStart>; };
  const result = await runCodexImageAgent(f.context, f.request, rateProbe);
  assert.equal(result.ok, false); if (!result.ok) {
    assert.equal(result.error.code, "CODEX_IMAGE_RATE_LIMITED"); assert.equal(result.error.retryable, true);
    assert.deepEqual(result.error.raw, { receiptAttempt: 1, attempts: 1, model: "gpt-5.6-sol" });
    assert.doesNotMatch(result.error.message, /未扣费|没有扣费|恢复成功/);
  }
  const row = get<any>("SELECT * FROM codex_image_receipts WHERE job_id=?", f.id)!;
  assert.equal(row.thread_id, f.thread); assert.equal(row.tool_started, 0); assert.equal(row.output_json, null);
  assert.equal(submissions, 1); assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0);
});

test("纯429恢复仅接受due持久许可，同job新attempt新线程保留原模型和历史回执", async () => {
  const f = limitedExecution(manualShotFixture()), permit = ratePermit(f);
  run("UPDATE jobs SET status='running',attempt=2,error_json=? WHERE id=?", JSON.stringify(permit), f.id);
  let submissions = 0; const thread = `${f.thread}-next`;
  Codex.prototype.startThread = options => { submissions++; assert.equal(options?.model, "gpt-5.6-sol");
    return { id: thread, runStreamed: async () => ({ events: (async function* () {
      yield { type: "thread.started", thread_id: thread } as ThreadEvent;
      generated(thread); yield completedTool();
      yield { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } } as ThreadEvent;
    })() }) } as unknown as ReturnType<typeof originalStart>; };
  const result = await runCodexImageAgent({ ...f.context, jobAttempt: 2 }, f.request, rateProbe);
  assert.ok(result.ok); assert.equal(result.meta?.rateLimitRetryOfAttempt, 1); assert.equal(result.meta?.preservedModel, "gpt-5.6-sol");
  assert.equal(submissions, 1);
  const receipts = all<any>("SELECT * FROM codex_image_receipts WHERE job_id=? ORDER BY attempt", f.id);
  assert.equal(receipts.length, 2); assert.equal(receipts[0].thread_id, f.thread); assert.equal(receipts[0].tool_started, 0);
  assert.equal(receipts[0].output_json, null); assert.equal(receipts[1].thread_id, thread);
  assert.equal(all("SELECT id FROM jobs WHERE target_id=?", f.shot.id).length, 1);
  forbidGeneration(); assert.ok((await runCodexImageAgent({ ...f.context, jobAttempt: 2 }, f.request, rateProbe)).ok);
});

for (const invalid of ["missing", "future", "receipt", "attempts", "model", "failed", "cancelled", "remote", "stale-attempt"] as const)
test(`仅增加adapter attempt不能绕过纯429冷却持久许可：${invalid}`, async () => {
  const f = limitedFixture(); let error: unknown = ratePermit(f);
  if (invalid === "missing") error = null;
  else if (["future", "receipt", "attempts", "model"].includes(invalid)) error = ratePermit(f, {
    ...(invalid === "future" ? { nextCheckAt: new Date(Date.now() + 60_000).toISOString() } : {}),
    ...(invalid === "receipt" ? { receiptAttempt: 99 } : {}), ...(invalid === "attempts" ? { attempts: 99 } : {}),
    ...(invalid === "model" ? { model: "another-model" } : {}),
  });
  run("UPDATE jobs SET status=?,attempt=?,remote_task_id=?,error_json=? WHERE id=?",
    invalid === "failed" ? "failed" : invalid === "cancelled" ? "cancelled" : "running", invalid === "stale-attempt" ? 3 : 2,
    invalid === "remote" ? "unknown-submitted-call" : null, error ? JSON.stringify(error) : null, f.id);
  let submissions = 0; Codex.prototype.startThread = () => { submissions++; throw new Error("NO_RATE_LIMIT_REPLAY"); };
  const result = await runCodexImageAgent({ ...f.context, jobAttempt: 2 }, f.request, rateProbe);
  assert.equal(result.ok, false); assert.equal(submissions, 0); assert.equal(all("SELECT * FROM codex_image_receipts WHERE job_id=?", f.id).length, 1);
});

test("3次执行的429上限按全部历史回执累计，仍返回诊断proof但任何permit都不再提交", async () => {
  const f = limitedFixture(3), proof = await codexImageRateLimitRetry(f.context, f.request, rateProbe);
  assert.deepEqual(proof, { receiptAttempt: 3, attempts: 3, model: "gpt-5.6-sol" });
  const classified = await recoverCodexImageOutput(f.context, f.request, rateProbe);
  assert.equal(classified?.ok, false); if (classified && !classified.ok) {
    assert.equal(classified.error.code, "CODEX_IMAGE_RATE_LIMIT_EXHAUSTED"); assert.equal(classified.error.retryable, false);
  }
  run("UPDATE jobs SET status='running',attempt=4,error_json=? WHERE id=?", JSON.stringify(ratePermit(f)), f.id);
  let submissions = 0; Codex.prototype.startThread = () => { submissions++; throw new Error("EXHAUSTED_MUST_NOT_SUBMIT"); };
  assert.equal((await runCodexImageAgent({ ...f.context, jobAttempt: 4 }, f.request, rateProbe)).ok, false); assert.equal(submissions, 0);
  assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0); assert.equal(all("SELECT attempt FROM codex_image_receipts WHERE job_id=?", f.id).length, 3);
});

for (const invalid of ["tool", "completed", "refused", "output", "unknown", "active", "wrong-thread", "partial", "multiple-turns", "request", "runtime", "model", "missing-model", "abort", "abort-during-probe", "cancel-during-probe", "input-during-probe"] as const)
test(`纯429也须fresh无工具及不可变执行依据，不符合就零重投：${invalid}`, async () => {
  const f = limitedFixture(1, invalid === "missing-model" ? null : "gpt-5.6-sol");
  if (invalid === "tool") run("UPDATE codex_image_receipts SET tool_started=1 WHERE job_id=?", f.id);
  if (invalid === "completed") run("UPDATE codex_image_receipts SET tool_completed=1 WHERE job_id=?", f.id);
  if (invalid === "refused") recordCodexImageRefusal({ jobId: f.id, attempt: 1 }, "原工具明确拒绝");
  if (invalid === "output") run("UPDATE codex_image_receipts SET output_json='{}' WHERE job_id=?", f.id);
  if (invalid === "runtime") process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = process.execPath;
  const controller = new AbortController(); if (invalid === "abort") controller.abort();
  const context = { ...f.context, signal: controller.signal };
  const proof = await codexImageRateLimitRetry(context, invalid === "request" ? { ...f.request, prompt: "人工已改稿" } : f.request, async (ctx, threadId) => {
    if (invalid === "unknown") return null;
    if (invalid === "partial") return originalThreadEvidence({ thread: { id: threadId, turns: [{ status: "interrupted", itemsView: "summary", items: [] }] } }, threadId);
    if (invalid === "multiple-turns") return originalThreadEvidence({ thread: { id: threadId, turns: [
      { status: "interrupted", itemsView: "full", items: [] }, { status: "interrupted", itemsView: "full", items: [] }] } }, threadId);
    if (invalid === "abort-during-probe") controller.abort();
    if (invalid === "cancel-during-probe") run("UPDATE jobs SET status='cancelled' WHERE id=?", f.id);
    if (invalid === "input-during-probe") run("UPDATE jobs SET input_json=? WHERE id=?", JSON.stringify({ ...f.request, prompt: "探测期间人工改稿" }), f.id);
    return { ...await rateProbe(ctx, threadId), ...(invalid === "active" ? { status: "active" as const } : {}),
      ...(invalid === "wrong-thread" ? { threadId: "other-thread" } : {}), ...(invalid === "model" ? { model: "another-model" } : {}),
      ...(invalid === "missing-model" ? { model: undefined } : {}) };
  });
  assert.equal(proof, null); assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0);
});

test("明确TooManyRequests可按原线程默认模型固定，但非429的interrupted仍不获得自动重投证明", async () => {
  for (const diagnostic of ["TooManyRequests: rate limited", "HTTP status 1429", "request timed out"] as const) {
    const f = limitedFixture(1, null);
    run("UPDATE codex_image_receipts SET execution_error=? WHERE job_id=?", diagnostic, f.id);
    const proof = await codexImageRateLimitRetry(f.context, f.request, rateProbe);
    assert.deepEqual(proof, diagnostic.startsWith("TooManyRequests") ? { receiptAttempt: 1, attempts: 1, model: "gpt-5.6-sol" } : null);
  }
});

test("429可来自原execution/stream/terminal诊断；fresh interrupted不抹掉唯一terminal429", async () => {
  for (const source of ["execution_error", "last_stream_error", "terminal_error"] as const) {
    const f = limitedFixture();
    run("UPDATE codex_image_receipts SET execution_error=NULL,last_stream_error=NULL,terminal_error=NULL WHERE job_id=?", f.id);
    run(`UPDATE codex_image_receipts SET ${source}=? WHERE job_id=?`, "HTTP 429 Too Many Requests", f.id);
    assert(await codexImageRateLimitRetry(f.context, f.request, rateProbe));
    assert(await codexImageRateLimitRetry(f.context, f.request, rateProbe), "Repeated observation must retain the same proven failure cause");
  }
});

test("早先429重连不能遮蔽后续认证或模型终错，真实SDK只返回最终原因且不重投", async () => {
  for (const terminal of ["Unauthorized: login required", modelError]) {
    const f = fixture(); run("UPDATE jobs SET status='running',attempt=1 WHERE id=?", f.id); let submissions = 0;
    Codex.prototype.startThread = () => { submissions++; return { id: f.thread, runStreamed: async () => ({ events: (async function* () {
      yield { type: "thread.started", thread_id: f.thread } as ThreadEvent;
      yield { type: "error", message: "Reconnecting... 1/5 (429 Too Many Requests)" } as ThreadEvent;
      yield { type: "turn.failed", error: { message: terminal } } as ThreadEvent;
    })() }) } as unknown as ReturnType<typeof originalStart>; };
    const probe = async (ctx: AdapterContext, threadId: string) => ({ ...await rateProbe(ctx, threadId), status: "failed" as const, error: terminal });
    const result = await runCodexImageAgent(f.context, f.request, probe);
    assert.equal(result.ok, false); if (!result.ok) {
      assert.equal(result.error.code, terminal === modelError ? "CODEX_MODEL_UNAVAILABLE" : "CODEX_IMAGE_ORIGINAL_FAILED");
      assert.match(result.error.message, terminal === modelError ? /模型|配置/ : /Unauthorized/);
    }
    assert.equal(await codexImageRateLimitRetry(f.context, f.request, probe), null);
    assert.equal(submissions, 1); assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0);
  }
});

test("明确terminal错误优先于execution，execution优先于旧stream提示，生产terminal空+execution429仍可证明", async () => {
  for (const source of ["terminal-denied", "execution-denied", "execution-429"] as const) {
    const f = limitedFixture();
    run("UPDATE codex_image_receipts SET terminal_error=?,execution_error=?,last_stream_error=? WHERE job_id=?",
      source === "terminal-denied" ? "Unauthorized: expired session" : null,
      source === "execution-429" ? "HTTP 429 Too Many Requests" : "model_not_found",
      "Reconnecting... 1/5 (429 Too Many Requests)", f.id);
    assert.equal(Boolean(await codexImageRateLimitRetry(f.context, f.request, rateProbe)), source === "execution-429");
  }
});

test("完整due许可也不能使无完整source快照的asset-item自动重投", async () => {
  const f = limitedFixture();
  run("UPDATE jobs SET status='running',attempt=2,error_json=? WHERE id=?", JSON.stringify(ratePermit(f)), f.id);
  let submissions = 0; Codex.prototype.startThread = () => { submissions++; throw new Error("NON_SHOT_MUST_NOT_REPLAY"); };
  const result = await runCodexImageAgent({ ...f.context, jobAttempt: 2 }, f.request, rateProbe);
  assert.equal(result.ok, false); if (!result.ok) assert.equal(result.error.code, "CODEX_IMAGE_RETRY_SOURCE_CHANGED");
  assert.equal(submissions, 0); assert.equal(all("SELECT attempt FROM codex_image_receipts WHERE job_id=?", f.id).length, 1);
});

test("fresh探针发现工具启动即单调保留证据；即便旧stream只有429也不能重新生图", async () => {
  const f = limitedFixture();
  const proof = await codexImageRateLimitRetry(f.context, f.request, async (ctx, threadId) => ({ ...await rateProbe(ctx, threadId), toolStarted: true }));
  assert.equal(proof, null); assert.equal(get<{ tool_started: number }>("SELECT tool_started FROM codex_image_receipts WHERE job_id=?", f.id)!.tool_started, 1);
  assert.equal(await codexImageRateLimitRetry(f.context, f.request, rateProbe), null, "A later sparse view cannot erase the positive tool-started receipt");
});

test("显式运行时指纹原样可证明429，默认/显式模式或不可变profile改变均不能串用", async () => {
  process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = process.execPath;
  const f = limitedFixture(); assert(await codexImageRateLimitRetry(f.context, f.request, rateProbe));
  delete process.env.KERNEL_CODEX_IMAGE_EXECUTABLE;
  assert.equal(await codexImageRateLimitRetry(f.context, f.request, rateProbe), null);
  process.env.KERNEL_CODEX_IMAGE_EXECUTABLE = process.execPath;
  run("UPDATE jobs SET profile_snapshot_json=? WHERE id=?", JSON.stringify({ ...profile, label: "已改成别的snapshot" }), f.id);
  assert.equal(await codexImageRateLimitRetry(f.context, f.request, rateProbe), null);
});

test("429证据在fresh检查后permit被撤销，或旧历史存在工具调用时，提交前再次围栏阻断", async () => {
  for (const mode of ["permit-revoked", "unsafe-history"] as const) {
    const f = limitedFixture(mode === "unsafe-history" ? 2 : 1);
    if (mode === "unsafe-history") run("UPDATE codex_image_receipts SET tool_started=1 WHERE job_id=? AND attempt=1", f.id);
    run("UPDATE jobs SET status='running',attempt=?,error_json=? WHERE id=?", f.context.jobAttempt + 1, JSON.stringify(ratePermit(f)), f.id);
    let probes = 0, submissions = 0;
    Codex.prototype.startThread = () => { submissions++; throw new Error("STALE_PERMIT_MUST_NOT_SUBMIT"); };
    const result = await runCodexImageAgent({ ...f.context, jobAttempt: f.context.jobAttempt + 1 }, f.request, async (ctx, threadId) => {
      if (++probes === 3 && mode === "permit-revoked") run("UPDATE jobs SET error_json=NULL WHERE id=?", f.id);
      return rateProbe(ctx, threadId);
    });
    assert.equal(result.ok, false); assert.equal(submissions, 0);
  }
});

for (const priorState of ["unknown", "partial", "active", "tool", "model"] as const)
test(`最新pure429不能掩盖较早execution的不确定证据：${priorState}`, async () => {
  const f = limitedFixture(2);
  const probe = async (ctx: AdapterContext, threadId: string) => {
    const ordinary = await rateProbe(ctx, threadId);
    if (!threadId.endsWith("-rate-1")) return ordinary;
    if (priorState === "unknown") return null;
    if (priorState === "partial") return originalThreadEvidence({ thread: { id: threadId,
      turns: [{ status: "interrupted", itemsView: "summary", items: [] }] } }, threadId);
    return { ...ordinary, ...(priorState === "active" ? { status: "active" as const } : {}),
      ...(priorState === "tool" ? { toolStarted: true } : {}), ...(priorState === "model" ? { model: "other-model" } : {}) };
  };
  assert.equal(await codexImageRateLimitRetry(f.context, f.request, probe), null);
  run("UPDATE jobs SET status='running',attempt=3,error_json=? WHERE id=?", JSON.stringify(ratePermit(f)), f.id);
  let submissions = 0; Codex.prototype.startThread = () => { submissions++; throw new Error("PRIOR_UNKNOWN_MUST_NOT_SUBMIT"); };
  assert.equal((await runCodexImageAgent({ ...f.context, jobAttempt: 3 }, f.request, probe)).ok, false);
  assert.equal(submissions, 0); assert.equal(all("SELECT id FROM assets WHERE job_id=?", f.id).length, 0);
  assert.equal(all("SELECT attempt FROM codex_image_receipts WHERE job_id=?", f.id).length, 2);
  if (priorState === "tool") assert.equal(get<{ tool_started: number }>("SELECT tool_started FROM codex_image_receipts WHERE job_id=? AND attempt=1", f.id)!.tool_started, 1);
});

test("较早线程fresh读取期间job取消，不能更新为可重投证明或跳过最新receipt围栏", async () => {
  const f = limitedFixture(2);
  assert.equal(await codexImageRateLimitRetry(f.context, f.request, async (ctx, threadId) => {
    run("UPDATE jobs SET status='cancelled' WHERE id=?", f.id); return rateProbe(ctx, threadId);
  }), null);
  assert.equal(get<{ probe_at: number | null }>("SELECT probe_at FROM codex_image_receipts WHERE job_id=? AND attempt=1", f.id)!.probe_at, null);
});
