import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-brief-gate-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama } = await import("../domain.ts");
const { createAssetItem, getAssetItem, checkAssetBriefForGeneration, approveAssetDesignBrief } = await import("./asset-items.ts");
const { api } = await import("../api.ts");
const { createJob, getJob, tick } = await import("../engine/runner.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { upsertProfile } = await import("../providers/registry.ts");
upsertProfile({ id: "text-codex-local", label: "隔离测试设定", capability: "text", adapter: "codex-agent", config: {} });
upsertProfile({ id: "image-codex-local", label: "隔离测试生图", capability: "image", adapter: "codex-image-agent", config: {} });
const adapter = getAdapter("codex-image-agent")!;
const originals = { execution: adapter.execution, run: adapter.run, submit: adapter.submit, poll: adapter.poll };
afterEach(() => {
  Object.assign(adapter, originals);
  run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");
});
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
const brief = { visualIdentity: "稳定外观", artDirection: "写实", materialsAndPalette: "木质和金属",
  atmosphere: "中性光", usageContext: "确认分镜", consistencyRules: ["稳定形制"],
  prompt: "独立资产外观，材质和尺寸稳定，光线均匀，不混入无关人物和道具。".repeat(5), negativePrompt: "水印", warnings: [] };
const kinds = [
  ["visual-system", "style-master"], ["character", "identity-face"], ["character", "stage-outfit"],
  ["location", "location-master"], ["prop", "prop-master"],
] as const;
function fixture(index = 3) {
  const drama = createDrama({ title: "AI 设定门禁", enginePreferences: { automationMode: "codex" } });
  const [kind, itemType] = kinds[index]!;
  const item = createAssetItem({ dramaId: drama.id, kind, itemType, entityCode: "TEST", entityName: "测试资产",
    title: "新资产", prompt: "人工填入的提示词", specJson: toJson({ aiDesignBrief: brief,
      assetPreparationWorkflow: { required: true, status: "brief-approved" } }) });
  return item;
}
async function post(path: string, body: object = {}) {
  return api.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: toJson(body) });
}
function imageJob(itemId: string) {
  return createJob({ capability: "image", targetType: "asset-item", targetId: itemId,
    profileId: "image-codex-local", request: { prompt: brief.prompt, options: { taskRole: "asset-candidate-image" } } });
}

test("全部五类新资产先锁候选；创建或普通保存不能伪造 AI 完善状态", async () => {
  for (let index = 0; index < kinds.length; index++) {
    const item = fixture(index);
    assert.equal(checkAssetBriefForGeneration(item).ok, false);
    for (const specJson of ["{}", toJson({ aiDesignBrief: brief, assetPreparationWorkflow: {
      required: true, status: "brief-approved", approvedBy: "manual" } })]) {
      await api.request(`/asset-items/${item.id}`, { method: "PATCH", headers: { "content-type": "application/json" },
        body: toJson({ specJson, prompt: brief.prompt }) });
      assert.equal(checkAssetBriefForGeneration(getAssetItem(item.id)!).ok, false);
    }
    const response = await post(`/asset-items/${item.id}/generate`, { autoApprove: true });
    assert.equal(response.status, 409);
    assert.equal((await response.json() as any).error.code, "ASSET_BRIEF_APPROVAL_REQUIRED");
    const direct = imageJob(item.id);
    assert.equal(direct.ok, false);
    if (!direct.ok) assert.equal(direct.error.code, "ASSET_BRIEF_APPROVAL_REQUIRED");
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", item.id)?.n, 0);
  }
});

test("手动 AI 任务结果处理成功才开放候选；取消或无效结果不开放", async () => {
  for (const outcome of ["cancelled", "invalid", "valid"]) {
    const item = fixture();
    const queued = await (await post(`/asset-items/${item.id}/design-brief`)).json() as any;
    assert.ok(queued.job?.id);
    run("UPDATE jobs SET status=?,output_json=? WHERE id=?", outcome === "cancelled" ? "cancelled" : "succeeded",
      toJson({ kind: "text", text: outcome === "invalid" ? "无效设定" : toJson(brief) }), queued.job.id);
    const processed = await (await post(`/asset-items/${item.id}/design-brief/${queued.job.id}`)).json() as any;
    assert.equal(checkAssetBriefForGeneration(getAssetItem(item.id)!).ok, outcome === "valid");
    if (outcome === "valid") {
      assert.equal(processed.autoApproved, true);
      assert.equal((await post(`/asset-items/${item.id}/generate`)).status, 202);
    } else assert.equal(imageJob(item.id).ok, false);
  }
});

test("执行前阻止旧版本遗留的未完善新资产任务，不调用生图适配器", async () => {
  const item = fixture();
  approveAssetDesignBrief(item.id, brief);
  const created = imageJob(item.id); assert.ok(created.ok);
  // 模拟升级前绕过门禁留下的 queued 任务，不实际调用任何模型。
  run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ assetPreparationWorkflow: {
    required: true, status: "brief-required", createdAt: item.createdAt } }), item.id);
  let calls = 0;
  adapter.run = async () => { calls++; throw new Error("不应调用生图"); };
  const result = await tick(undefined, "codex-asset-image");
  assert.equal(result.did, true);
  assert.equal(getJob(created.job.id)?.error?.code, "ASSET_BRIEF_APPROVAL_REQUIRED");
  assert.equal(calls, 0);
});

test("已提交任务只继续回收原结果，不受新增提交门禁影响", async () => {
  const item = fixture(); approveAssetDesignBrief(item.id, brief);
  const created = imageJob(item.id); assert.ok(created.ok);
  run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ assetPreparationWorkflow: {
    required: true, status: "brief-required", createdAt: item.createdAt } }), item.id);
  run("UPDATE jobs SET status='running',attempt=1,remote_task_id='original-paid-receipt',started_at=? WHERE id=?",
    new Date().toISOString(), created.job.id);
  let polls = 0;
  adapter.execution = "async-poll";
  adapter.submit = async () => { throw new Error("不能重新提交"); };
  adapter.poll = async (_ctx, remoteId) => {
    assert.equal(remoteId, "original-paid-receipt"); polls++;
    return { ok: true, output: { done: false, progress: 75 } };
  };
  await tick(undefined, "codex-asset-image");
  assert.equal(polls, 1);
  assert.equal(getJob(created.job.id)?.status, "running");
  assert.equal(get<{ remote_task_id: string }>("SELECT remote_task_id FROM jobs WHERE id=?", created.job.id)?.remote_task_id, "original-paid-receipt");
});

test("历史资产兼容，不要求已有正式素材全部重新完善", () => {
  const item = fixture();
  run("UPDATE asset_items SET spec_json='{}' WHERE id=?", item.id);
  assert.equal(checkAssetBriefForGeneration(getAssetItem(item.id)!).ok, true);
  assert.equal(imageJob(item.id).ok, true);
});
