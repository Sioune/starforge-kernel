import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-jimeng-resolve-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { assignJimengWorkerSlot, canManuallyResolveJimengTask, expectedJimengVideoPixels, getJimengBrowserTask, jimengBrowserAdapter, jimengResolutionForModel, jimengVisibleModelKey, normalizeJimengBrowserModel, updateJimengBrowserTask, validateJimengGenerationPatch } = await import("./jimeng-browser.ts");
const { db } = await import("../../db.ts");

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

test('独立命名回执单独保存，不覆盖付费提交；其他任务、默认组或无原结果的回执拒绝', async () => {
  const previous = process.env.KERNEL_JIMENG_AUTO_TAKEOVER;
  process.env.KERNEL_JIMENG_AUTO_TAKEOVER = '1';
  try { await jimengBrowserAdapter.submit!({
    profile: { id: 'video-jimeng-browser', label: '隔离测试', capability: 'video', adapter: 'jimeng-browser', enabled: true,
      priority: 1, config: { model: 'Seedance 2.5 (样片模式)' }, transfer: { dataClasses: ['prompt'], payloadShape: 'multipart' }, features: {} },
    jobId: 'job_conversation_test', dataDir: testDataDir, fetch, signal: new AbortController().signal, log: () => {},
  }, { prompt: '只测试任务包及命名回执', referenceImages: [], options: { browserModel: 'Seedance 2.5 (样片模式)' } }); }
  finally { if (previous === undefined) delete process.env.KERNEL_JIMENG_AUTO_TAKEOVER; else process.env.KERNEL_JIMENG_AUTO_TAKEOVER = previous; }
  const task = getJimengBrowserTask('job_conversation_test');
  assert.ok(task);
  const witness = { version: 1 as const, jobId: task.id, beforeNames: ['默认创作'], desiredName: `🤖 E05 SH003 · ${task.id}`, createdAt: new Date().toISOString(), reused: false };
  const workspace = { version: 1 as const, jobId: task.id, name: witness.desiredName, pageUrl: 'https://jimeng.jianying.com/ai-tool/generate?workspace=owned-A', verifiedAt: new Date().toISOString() };
  const saved = updateJimengBrowserTask(task.id, { conversationWitness: witness, conversationWorkspace: workspace, conversationRenamedAt: workspace.verifiedAt });
  assert.deepEqual(saved?.automation.conversationWorkspace, workspace);
  assert.equal(saved?.submissionAttempt, undefined, 'naming cannot masquerade as paid submission');
  assert.equal(saved?.automation.checkpoint, 'task_created');
  assert.equal(saved?.browserModel, task.browserModel);
  assert.throws(() => validateJimengGenerationPatch(task, { conversationWorkspace: { ...workspace, jobId: 'job_foreign' } }), /WORKSPACE_INVALID/);
  assert.throws(() => validateJimengGenerationPatch(task, { conversationWorkspace: { ...workspace, pageUrl: 'https://jimeng.jianying.com/ai-tool/generate?workspace=0' } }), /WORKSPACE_INVALID/);
  assert.throws(() => validateJimengGenerationPatch(task, { conversationWorkspace: { ...workspace, pageUrl: 'https://jimeng.jianying.com/ai-tool/generate' } }), /WORKSPACE_INVALID/);
  const paid = { ...saved!, submittedAt: new Date().toISOString() };
  assert.throws(() => validateJimengGenerationPatch(paid, { conversationWorkspace: workspace }), /WORKSPACE_INVALID/);
  assert.throws(() => validateJimengGenerationPatch(paid, { conversationWitness: { ...witness, beforeNames: [] } }), /WITNESS_INVALID/);
});

test("需要人工处理与超时失败的任务都允许人工结案", () => {
  assert.equal(canManuallyResolveJimengTask("awaiting_manual"), true);
  assert.equal(canManuallyResolveJimengTask("failed"), true);
});

test("仍在自动化流程中的任务不允许人工结案", () => {
  const blocked = [
    "awaiting_browser", "filling", "auto_confirming", "awaiting_confirmation",
    "submitted", "awaiting_collection", "collecting_result",
    "blocked_setup", "blocked_interference", "paused", "cancelled", "completed",
  ] as const;
  for (const state of blocked) {
    assert.equal(canManuallyResolveJimengTask(state), false, `${state} 不应允许人工结案`);
  }
});

test("样片模式与普通 2.5 严格区分，兼容网页半角和中文全角显示", () => {
  assert.equal(normalizeJimengBrowserModel("Seedance 2.5 (样片模式)"), "Seedance 2.5 (样片模式)");
  assert.equal(normalizeJimengBrowserModel("即梦 Seedance 2.5（样片模式）"), "Seedance 2.5 (样片模式)");
  assert.equal(normalizeJimengBrowserModel("选择模型： 即梦 Seedance 2.5 (样片模式) by Seed"), "Seedance 2.5 (样片模式)");
  assert.equal(normalizeJimengBrowserModel("即梦 Seedance 2.5"), "Seedance 2.5");
  assert.notEqual(jimengVisibleModelKey("即梦 Seedance 2.5"), jimengVisibleModelKey("即梦 Seedance 2.5 (样片模式)"));
  assert.equal(jimengResolutionForModel("Seedance 2.5 (样片模式)"), "480P");
  assert.equal(jimengResolutionForModel("Seedance 2.5"), "720P");
  assert.equal(expectedJimengVideoPixels({ resolution: "480P", aspectRatio: "3:4" }), 480 * 640);
  assert.equal(expectedJimengVideoPixels({ resolution: "480P", aspectRatio: "1:1" }), 480 * 480);
  assert.equal(expectedJimengVideoPixels({ resolution: "720P", aspectRatio: "3:4" }), 1280 * 720);
});

test("选择样片模式只建立 480P 网页任务包，不触发提交", async () => {
  const previous = process.env.KERNEL_JIMENG_AUTO_TAKEOVER;
  process.env.KERNEL_JIMENG_AUTO_TAKEOVER = "1";
  try {
    const result = await jimengBrowserAdapter.submit!({
      profile: {
        id: "video-jimeng-browser", label: "即梦测试", capability: "video", adapter: "jimeng-browser",
        enabled: true, priority: 1, config: { model: "Seedance 2.0 mini" },
        transfer: { dataClasses: ["prompt"], payloadShape: "multipart" }, features: {},
      },
      jobId: "job_sample_mode_test", dataDir: testDataDir, fetch, signal: new AbortController().signal,
      log: () => {},
    }, { prompt: "只测试任务包", referenceImages: [], options: {
      browserModel: "Seedance 2.5 (样片模式)", aspectRatio: "3:4", durationSeconds: 10,
    } });
    assert.equal(result.ok, true);
    const task = getJimengBrowserTask("job_sample_mode_test");
    assert.equal(task?.state, "awaiting_browser");
    assert.equal(task?.browserModel, "Seedance 2.5 (样片模式)");
    assert.equal(task?.options.resolution, "480P");
    assert.equal(task?.options.generationMode, "视频生成");
    assert.equal(assignJimengWorkerSlot(task!.id, "A")?.workerSlot, "A");
    assert.equal(assignJimengWorkerSlot(task!.id, "B"), undefined, "已绑定任务不能因无活跃租约就换工作位");
    assert.equal(getJimengBrowserTask(task!.id)?.workerSlot, "A");
  } finally {
    if (previous == null) delete process.env.KERNEL_JIMENG_AUTO_TAKEOVER;
    else process.env.KERNEL_JIMENG_AUTO_TAKEOVER = previous;
  }
});
