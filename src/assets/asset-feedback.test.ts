import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-asset-feedback-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { db, newId, nowIso, run, toJson } = await import("../db.ts");
const { createDrama } = await import("../domain.ts");
const {
  addRejection, approveAssetDesignBrief, approveAssetItem, assetBriefFeedbackIssue,
  composeAssetDesignFeedback, composeGenerationPrompt, createAssetItem, getAssetItem,
  listAssetsByItem, listRejections, logAssetEvent, REJECTION_LIMIT,
  setRejectionResolved, unapproveAssetItem,
} = await import("./asset-items.ts");
const { prepareAssetBriefRequest, writeAssetBrief } = await import("./brief-writer.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { getJob, getJobExecution, tick } = await import("../engine/runner.ts");
const { api } = await import("../api.ts");

upsertProfile({ id: "text-codex-local", label: "测试 Codex", capability: "text", adapter: "codex-agent", config: {} });
upsertProfile({ id: "text-deepseek", label: "测试 DeepSeek", capability: "text", adapter: "deepseek-chat",
  secretRef: "ASSET_FEEDBACK_TEST_SECRET", config: { model: "deepseek-flash", maxTokens: 32768 } });
upsertProfile({ id: "image-codex-local", label: "测试生图", capability: "image", adapter: "codex-image-agent", config: {} });
process.env.ASSET_FEEDBACK_TEST_SECRET = "test-only";
afterEach(() => run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')"));
after(() => { db.close(); delete process.env.ASSET_FEEDBACK_TEST_SECRET; rmSync(testDataDir, { recursive: true, force: true }); });

const reason = "剑身太长，改为宽厚短剑，剑柄保持青铜色，不要添加额外纹饰";
const brief = {
  visualIdentity: "宽厚短剑，青铜剑柄",
  artDirection: "古风写实资产展示",
  materialsAndPalette: "青铜色剑柄，冷灰金属剑身",
  atmosphere: "中性展示",
  usageContext: "角色持剑",
  consistencyRules: ["剑身宽厚且短，青铜剑柄，不增加额外纹饰"],
  prompt: "一把宽厚短剑完整居中展示，青铜色剑柄，冷灰金属剑身，保持紧凑而稳定的形体比例。"
    + "侧面与正面轮廓清晰，哑光金属呈现自然细腻的铸造质感，中性柔光，干净背景，不绑定单镜剧情，不出现人物或手部，古风写实风格。",
  negativePrompt: "细长剑身，额外纹饰，人物，手部，文字，水印",
  warnings: [],
};
let serial = 0;
function fixture(mode: "codex" | "deepseek" = "codex") {
  const drama = createDrama({ title: `造型反馈-${++serial}`, enginePreferences: { automationMode: mode } });
  const item = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "SWORD", entityName: "宝剑", itemType: "prop-master",
    title: "宝剑形制", prompt: "细长剑身，银白剑柄" });
  const assetId = newId("ast");
  run(`INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, assetId, drama.id, item.id, "image", "image/png", join(testDataDir, `${assetId}.png`), 5, assetId, 0, nowIso());
  assert.ok(approveAssetItem(item.id, assetId).ok);
  return { drama, item, assetId };
}
async function post(path: string, body: object = {}) {
  return api.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
async function queue(itemId: string, body: object = {}) {
  const response = await post(`/asset-items/${itemId}/design-brief`, body);
  const result = await response.json() as any;
  assert.equal(response.status, 202, JSON.stringify(result));
  return result.job;
}
function complete(jobId: string, text = JSON.stringify(brief)) {
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text }), jobId);
}

test("撤下理由同时进入 AI 完善与实际生图；原候选保留且不变成驳回", async () => {
  const f = fixture();
  assert.ok(unapproveAssetItem(f.item.id, reason).ok);
  const item = getAssetItem(f.item.id)!;
  assert.equal(item.status, "generated");
  assert.equal(item.approvedAssetId, null);
  assert.equal(listAssetsByItem(item.id).length, 1);
  assert.equal(listAssetsByItem(item.id)[0].selected, false);
  assert.deepEqual(listRejections("asset-item", item.id), []);
  const prepared = prepareAssetBriefRequest(item.id);
  assert.ok(prepared.ok);
  assert.ok(prepared.request.prompt.includes(reason));
  assert.match(prepared.request.prompt, /反馈必须融入正向提示词/);
  assert.match(prepared.request.systemPrompt, /删除旧稿中冲突的描述/);
  assert.ok(composeGenerationPrompt(item).prompt.includes(reason));
  const response = await api.request(`/asset-items/${item.id}`);
  const detail = await response.json() as any;
  assert.equal(detail.designFeedback.count, 1);
  assert.ok(detail.designFeedback.block.includes(reason));
});

test("旧撤下记录立即兼容，不受最近 50 条审计显示限制；忽略系统状态说明", () => {
  const f = fixture();
  logAssetEvent({ itemId: f.item.id, action: "unapproved", reason });
  for (let i = 0; i < 55; i++) logAssetEvent({ itemId: f.item.id, action: "approved", reason: `批准说明-${i}` });
  logAssetEvent({ itemId: f.item.id, action: "unapproved", reason: "正式版对应的候选被驳回，自动撤下正式版并退回待生成" });
  logAssetEvent({ itemId: f.item.id, action: "unapproved", reason: "撤下正式版" });
  const feedback = composeAssetDesignFeedback(f.item.id);
  assert.equal(feedback.count, 1);
  assert.ok(feedback.block.includes(reason));
  assert.ok(!feedback.block.includes("批准说明"));
  assert.ok(!feedback.block.includes("退回待生成"));
});

test("撤下和驳回去重、最新优先；取消驳回不会由审计恢复，反馈不串资产", () => {
  const f = fixture();
  const other = fixture();
  unapproveAssetItem(f.item.id, reason);
  assert.ok(addRejection({ targetType: "asset-item", targetId: f.item.id, reason }).ok);
  const rejection = addRejection({ targetType: "asset-item", targetId: f.item.id, reason: "取消用银柄，剑柄必须青铜色" });
  assert.ok(rejection.ok);
  unapproveAssetItem(other.item.id, "另一资产应为白玉剑柄");
  run("UPDATE asset_rejections SET created_at='2099-01-01T00:00:00.000Z' WHERE id=?", rejection.rejection.id);
  const feedback = composeAssetDesignFeedback(f.item.id);
  assert.equal(feedback.count, 2);
  assert.ok(feedback.block.indexOf(rejection.rejection.reason) < feedback.block.indexOf(reason));
  assert.ok(!feedback.block.includes("白玉"));
  assert.ok(setRejectionResolved(rejection.rejection.id, true));
  assert.equal(composeAssetDesignFeedback(f.item.id).count, 1);
  assert.ok(!composeAssetDesignFeedback(f.item.id).block.includes(rejection.rejection.reason));
  assert.notEqual(composeAssetDesignFeedback(f.item.id).signature, feedback.signature);
});

test("造型反馈限量且全量变更指纹稳定；即便超出显示上限也保护旧任务", () => {
  const f = fixture();
  for (let i = 0; i < REJECTION_LIMIT + 2; i++) {
    logAssetEvent({ itemId: f.item.id, action: "unapproved", reason: `造型反馈-${i}` });
  }
  const before = composeAssetDesignFeedback(f.item.id);
  assert.equal(before.count, REJECTION_LIMIT);
  assert.equal(before.truncated, true);
  assert.equal(composeAssetDesignFeedback(f.item.id).signature, before.signature);
  logAssetEvent({ itemId: f.item.id, action: "unapproved", reason: "补充更早的反馈" });
  run("UPDATE asset_events SET created_at='2000-01-01' WHERE reason='补充更早的反馈'");
  const after = composeAssetDesignFeedback(f.item.id);
  assert.equal(after.block, before.block);
  assert.notEqual(after.signature, before.signature);
  assert.equal(assetBriefFeedbackIssue(f.item.id, before.signature)?.code, "ASSET_BRIEF_FEEDBACK_CHANGED");
});

test("Codex 后台快照携带反馈，重复请求复用；反馈更新后创建新任务并拒绝旧结果", async () => {
  const f = fixture();
  unapproveAssetItem(f.item.id, reason);
  const first = await queue(f.item.id, { recoveryCycleId: "same-cycle" });
  const execution = getJobExecution(first.id)!;
  assert.equal(first.profileId, "text-codex-local");
  assert.ok(execution.request.prompt.includes(reason));
  assert.equal(execution.request.options?.assetBriefFeedbackSignature, composeAssetDesignFeedback(f.item.id).signature);
  assert.equal((await queue(f.item.id, { recoveryCycleId: "same-cycle" })).id, first.id);
  addRejection({ targetType: "asset-item", targetId: f.item.id, reason: "还需保持钝圆剑尖" });
  const next = await queue(f.item.id, { recoveryCycleId: "same-cycle" });
  assert.notEqual(next.id, first.id);
  assert.ok(getJobExecution(next.id)!.request.prompt.includes("钝圆剑尖"));
  complete(first.id);
  const stale = await (await api.request(`/asset-items/${f.item.id}/design-brief/${first.id}`, { method: "POST" })).json() as any;
  assert.equal(stale.status, "failed");
  assert.equal(stale.error.code, "ASSET_BRIEF_FEEDBACK_CHANGED");
  assert.equal(getAssetItem(f.item.id)?.prompt, f.item.prompt);
  complete(next.id);
  const applied = await (await api.request(`/asset-items/${f.item.id}/design-brief/${next.id}`, { method: "POST" })).json() as any;
  assert.equal(applied.status, "succeeded");
  assert.equal(getAssetItem(f.item.id)?.prompt, brief.prompt);
  const repeat = await (await api.request(`/asset-items/${f.item.id}/design-brief/${next.id}`, { method: "POST" })).json() as any;
  assert.equal(repeat.status, "succeeded", "自身回写不改变反馈指纹，重复轮询保持幂等");
});

test("后台格式修正保留反馈快照，不退回无反馈上下文", async () => {
  const f = fixture();
  unapproveAssetItem(f.item.id, reason);
  const first = await queue(f.item.id);
  complete(first.id, "格式不正确");
  const result = await (await api.request(`/asset-items/${f.item.id}/design-brief/${first.id}`, { method: "POST" })).json() as any;
  assert.equal(result.status, "retrying");
  const retry = getJobExecution(result.job.id)!;
  assert.ok(retry.request.prompt.includes(reason));
  assert.equal(retry.request.options?.assetBriefFeedbackSignature, composeAssetDesignFeedback(f.item.id).signature);
});

test("无反馈的旧任务仍可回写，有撤下反馈的无指纹旧任务不能覆盖", async () => {
  const f = fixture();
  const job = await queue(f.item.id);
  const request = getJobExecution(job.id)!.request;
  delete request.options!.assetBriefFeedbackSignature;
  run("UPDATE jobs SET input_json=? WHERE id=?", toJson(request), job.id);
  complete(job.id);
  assert.equal((await (await api.request(`/asset-items/${f.item.id}/design-brief/${job.id}`, { method: "POST" })).json() as any).status, "succeeded");
  unapproveAssetItem(f.item.id, reason);
  const stale = await (await api.request(`/asset-items/${f.item.id}/design-brief/${job.id}`, { method: "POST" })).json() as any;
  assert.equal(stale.error.code, "ASSET_BRIEF_FEEDBACK_CHANGED");
});

test("DeepSeek 即时完善读取撤下反馈并回写新设定，付费生图快照继续携带约束", async () => {
  const f = fixture("deepseek");
  unapproveAssetItem(f.item.id, reason);
  const adapter = getAdapter("deepseek-chat")!;
  const original = adapter.run;
  adapter.run = async (ctx, request) => {
    assert.ok(request.prompt.includes(reason));
    assert.equal(ctx.profile.id, "text-deepseek");
    assert.equal(ctx.profile.config.maxTokens, 32768);
    return { ok: true, output: { kind: "text", text: JSON.stringify(brief) } };
  };
  try {
    const response = await post(`/asset-items/${f.item.id}/design-brief`);
    assert.equal(response.status, 200);
    assert.equal((await response.json() as any).mode, "immediate");
    assert.equal(getAssetItem(f.item.id)?.prompt, brief.prompt);
    assert.equal(getAssetItem(f.item.id)?.negativePrompt, brief.negativePrompt);
  } finally { adapter.run = original; }
  // 检查真实 API 构建的 image Job，不执行生图适配器、不发生费用。
  const codex = fixture();
  unapproveAssetItem(codex.item.id, reason);
  assert.ok(approveAssetDesignBrief(codex.item.id, brief));
  const response = await post(`/asset-items/${codex.item.id}/generate`);
  const result = await response.json() as any;
  assert.equal(response.status, 202, JSON.stringify(result));
  assert.ok(getJobExecution(result.job.id)!.request.prompt.includes(reason));
});

test("DeepSeek 生成或格式重试期间反馈变化，不写回旧结果", async () => {
  const f = fixture("deepseek");
  unapproveAssetItem(f.item.id, reason);
  const adapter = getAdapter("deepseek-chat")!;
  const original = adapter.run;
  let calls = 0;
  adapter.run = async () => {
    calls++;
    if (calls === 1) return { ok: true, output: { kind: "text", text: "格式不正确" } };
    addRejection({ targetType: "asset-item", targetId: f.item.id, reason: "剑尖还需钝圆" });
    return { ok: true, output: { kind: "text", text: JSON.stringify(brief) } };
  };
  try {
    const written = await writeAssetBrief(f.item.id, "text-deepseek");
    assert.equal(calls, 2);
    assert.equal(written.ok, false);
    if (!written.ok) assert.equal(written.error.code, "ASSET_BRIEF_FEEDBACK_CHANGED");
    assert.equal(getAssetItem(f.item.id)?.prompt, f.item.prompt);
  } finally { adapter.run = original; }
});

test("Codex worker 完成即回写反馈稿；生成中新增反馈时阻止自动覆盖", async () => {
  const adapter = getAdapter("codex-agent")!;
  const original = adapter.run;
  try {
    const f = fixture();
    unapproveAssetItem(f.item.id, reason);
    const job = await queue(f.item.id);
    adapter.run = async (_ctx, request) => {
      assert.ok(request.prompt.includes(reason));
      return { ok: true, output: { kind: "text", text: JSON.stringify(brief) } };
    };
    await tick(undefined, "codex-asset-brief");
    assert.equal(getJob(job.id)?.status, "succeeded");
    assert.equal(getAssetItem(f.item.id)?.prompt, brief.prompt);
    const next = await queue(f.item.id);
    adapter.run = async () => {
      addRejection({ targetType: "asset-item", targetId: f.item.id, reason: "新要求：剑尖钝圆" });
      return { ok: true, output: { kind: "text", text: JSON.stringify({ ...brief, prompt: "不可覆盖新反馈的旧稿" }) } };
    };
    const result = await tick(undefined, "codex-asset-brief");
    assert.ok(result.did);
    assert.equal(result.status, "failed");
    assert.equal(getJob(next.id)?.error?.code, "ASSET_BRIEF_FEEDBACK_CHANGED");
    assert.equal(getAssetItem(f.item.id)?.prompt, brief.prompt);
  } finally { adapter.run = original; }
});

test("派发前已过期的 Codex 任务直接失败，不额外调用模型", async () => {
  const f = fixture();
  const job = await queue(f.item.id);
  unapproveAssetItem(f.item.id, reason);
  run("UPDATE asset_items SET status='generating' WHERE id=?", f.item.id);
  const adapter = getAdapter("codex-agent")!;
  const original = adapter.run;
  adapter.run = async () => { throw new Error("过期任务不得调用模型"); };
  try {
    await tick(undefined, "codex-asset-brief");
    assert.equal(getJob(job.id)?.error?.code, "ASSET_BRIEF_FEEDBACK_CHANGED");
    assert.equal(getAssetItem(f.item.id)?.prompt, f.item.prompt);
    assert.equal(getAssetItem(f.item.id)?.status, "generating", "过期文字失败不能把后续生图任务的状态退回草稿");
  } finally { adapter.run = original; }
});
