import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-result-receipt-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, updateShot } = await import("../domain.ts");
const { createAssetItem, getAssetItem, assetPreparationWorkflow } = await import("../assets/asset-items.ts");
const { episodeMountingInputSignature } = await import("../assets/asset-mounting.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { createJob } = await import("./runner.ts");
const { api } = await import("../api.ts");
const { reconcileResultOnce, readResultReceipt } = await import("./result-receipts.ts");
const { startEpisodePipeline, cancelEpisodePipeline } = await import("../pipeline/episode-pipeline.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
upsertProfile({ id: "text-codex-local", label: "fixture", adapter: "codex-agent", capability: "text", config: {} });
const brief = { visualIdentity: "唯一面部", artDirection: "写实", materialsAndPalette: "自然肤色", atmosphere: "中性",
  usageContext: "人物身份", consistencyRules: ["同一张脸"], prompt: "唯一人物面部头肩五官清晰身份稳定。".repeat(18), negativePrompt: "全身", warnings: [] };
function fixture() {
  const drama = createDrama({ title: "只读结果测试" }), episode = createEpisode({ dramaId: drama.id, code: "E1", title: "测试" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "测试", durationMs: 10000 });
  return { drama, episode, shot };
}
test("GET 已完成无效提示词不启动返工；POST 并发推进只创建一个返工，GET 可读回执", async () => {
  const { shot } = fixture();
  const queued = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: "text-codex-local",
    request: { prompt: "fixture", options: { promptTarget: "keyframe", autoApplyPrompt: false } } });
  assert.ok(queued.ok); if (!queued.ok) return;
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: "无效输出" }), queued.job.id);
  const path = `/shots/${shot.id}/write-prompt/codex/${queued.job.id}`;
  const count = () => get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", shot.id)!.n;
  assert.equal((await (await api.request(path)).json() as any).needsReconciliation, true);
  assert.equal(count(), 1);
  const [one, two] = await Promise.all([api.request(path, { method: "POST" }), api.request(path, { method: "POST" })]);
  const a = await one.json() as any, b = await two.json() as any;
  assert.equal(a.status, "retrying"); assert.equal(a.job.id, b.job.id); assert.equal(count(), 2);
  assert.equal((await (await api.request(path)).json() as any).job.id, a.job.id);
  updateShot(shot.id, { prompt: "用户修改了剧情" });
  assert.equal((await (await api.request(path)).json() as any).needsReconciliation, true);
  assert.equal(count(), 2);
});
test("GET 资产设定不批准；显式推进才批准，取消状态优先于旧回执", async () => {
  const { drama } = fixture();
  const item = createAssetItem({ dramaId: drama.id, kind: "character", entityCode: "ONE", entityName: "角色",
    itemType: "identity-face", title: "面部" });
  const queued = createJob({ capability: "text", targetType: "asset-item", targetId: item.id, profileId: "text-codex-local",
    request: { prompt: "fixture", options: { assetBriefTask: true } } });
  assert.ok(queued.ok); if (!queued.ok) return;
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson(brief) }), queued.job.id);
  const path = `/asset-items/${item.id}/design-brief/${queued.job.id}`;
  await api.request(path);
  assert.notEqual(assetPreparationWorkflow(getAssetItem(item.id)!)?.status, "brief-approved");
  assert.equal((await (await api.request(path, { method: "POST" })).json() as any).status, "succeeded");
  assert.equal(assetPreparationWorkflow(getAssetItem(item.id)!)?.status, "brief-approved");
  run("UPDATE jobs SET status='cancelled' WHERE id=?", queued.job.id);
  assert.equal((await (await api.request(path)).json() as any).status, "cancelled");
});

test("错误对象 POST 不能加入合法对象进行中的单飞请求", async () => {
  const { shot } = fixture(), other = fixture().shot;
  const queued = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: "text-codex-local",
    request: { prompt: "fixture", options: { promptTarget: "keyframe" } } });
  assert.ok(queued.ok); if (!queued.ok) return;
  let finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  const pending = reconcileResultOnce(queued.job.id, async () => { await blocked; return Response.json({ secret: "target data" }); });
  try {
    const response = await api.request(`/shots/${other.id}/write-prompt/codex/${queued.job.id}`, { method: "POST" });
    assert.equal(response.status, 404);
  } finally { finish(); await pending; }
});

test("推进期间目标更新，旧响应不可被标为新版回执", async () => {
  const { shot } = fixture();
  const queued = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: "text-codex-local",
    request: { prompt: "fixture" } });
  assert.ok(queued.ok); if (!queued.ok) return;
  let finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  const pending = reconcileResultOnce(queued.job.id, async () => { await blocked; return Response.json({ status: "succeeded", result: "old" }); });
  updateShot(shot.id, { prompt: "已更新剧情" }); finish(); await pending;
  assert.equal(readResultReceipt(queued.job.id), undefined);
});

test("HTTP 业务 owner 栅栏在原流水线取消后拒绝迟到的新任务请求", async () => {
  const { episode, shot } = fixture();
  const pipeline = startEpisodePipeline(episode.id)!;
  cancelEpisodePipeline(episode.id);
  const response = await api.request(`/shots/${shot.id}/generate`, { method: "POST",
    headers: { "content-type": "application/json", "x-kernel-pipeline-id": pipeline.id, "x-kernel-pipeline-run": pipeline.runId },
    body: JSON.stringify({ capability: "video", profileId: "video-jimeng-browser" }) });
  assert.equal(response.status, 409);
  assert.equal((await response.json() as any).error.code, "PIPELINE_OWNER_NOT_RUNNING");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", shot.id)!.n, 0);
});

function episodeResultJob(kind: "mount-assets" | "resplit") {
  const context = fixture(), { episode } = context;
  run("UPDATE episodes SET source_script=?,synopsis=? WHERE id=?", "苏昭宁站在门前，抬眼看向苏靖。苏昭宁：爹！", "苏昭宁寻找父亲苏靖。", episode.id);
  const options = kind === "mount-assets" ? { taskRole: "asset-mount", mountingAttempt: 0, mountingInputSignature: episodeMountingInputSignature(episode.id) }
    : { taskRole: "episode-resplit", resplitAttempt: 0, resplit: { minSeconds: 10, maxSeconds: 15, targetSeconds: 90 } };
  const queued = createJob({ capability: "text", targetType: "episode", targetId: episode.id, profileId: "text-codex-local",
    request: { prompt: "只读结果回归", options } });
  assert.ok(queued.ok); if (!queued.ok) throw new Error("fixture job failed");
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: "无效方案，必须重写" }), queued.job.id);
  const path = `/episodes/${episode.id}/${kind}/codex/${queued.job.id}`;
  const count = () => get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", episode.id)!.n;
  return { ...context, jobId: queued.job.id, path, count };
}

test("资产分析旧输入回执不被当成输出格式错误重试；必须改为重新分析最新分镜", async () => {
  const { shot, path, count } = episodeResultJob("mount-assets");
  updateShot(shot.id, { prompt: "人工改稿：此镜只出现苏靖，不再出现苏昭宁。" });
  const result = await (await api.request(path, { method: "POST" })).json() as any;
  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "MOUNTING_INPUT_CHANGED");
  assert.equal(count(), 1, "never repair the obsolete prompt");
});

for (const kind of ["mount-assets", "resplit"] as const) {
  test(`${kind} GET 只查询；POST 并发修复一次；取消覆盖旧回执且禁止复活`, async () => {
    const { path, jobId, count } = episodeResultJob(kind);
    const reads = await Promise.all([api.request(path), api.request(path)]);
    for (const response of reads) assert.equal((await response.json() as any).needsReconciliation, true);
    assert.equal(count(), 1);
    const [a, b] = await Promise.all([api.request(path, { method: "POST" }), api.request(path, { method: "POST" })]);
    const one = await a.json() as any, two = await b.json() as any;
    assert.equal(one.status, "retrying"); assert.equal(two.job.id, one.job.id); assert.equal(count(), 2);
    assert.equal((await (await api.request(path)).json() as any).job.id, one.job.id);
    run("UPDATE jobs SET status='cancelled' WHERE id=?", jobId);
    for (const method of ["GET", "POST"]) {
      assert.equal((await (await api.request(path, { method })).json() as any).status, "cancelled");
    }
    assert.equal(count(), 2);
  });

  test(`${kind} POST 排队微任务期间原任务被取消，不创建迟到返工`, async () => {
    const { path, jobId, count } = episodeResultJob(kind);
    const response = api.request(path, { method: "POST" });
    run("UPDATE jobs SET status='cancelled' WHERE id=?", jobId);
    assert.equal((await (await response).json() as any).status, "cancelled");
    assert.equal(count(), 1);
  });

  test(`${kind} 无业务headers的手工查询推进，也不能给已取消parent创建迟到返工`, async () => {
    const { path, jobId, count, episode } = episodeResultJob(kind);
    const pipeline = startEpisodePipeline(episode.id)!;
    const input = JSON.parse(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", jobId)!.input_json);
    input.options.pipelineOwner = { pipelineId: pipeline.id, runId: pipeline.runId };
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson(input), jobId);
    const pending = api.request(path, { method: "POST" });
    cancelEpisodePipeline(episode.id);
    const response = await pending;
    assert.equal(response.status, 409);
    assert.equal((await response.json() as any).error.code, "PIPELINE_OWNER_NOT_RUNNING");
    assert.equal(count(), 1);
  });

  test(`${kind} 业务/对象验证先于单飞；同集另一类任务不可串用`, async () => {
    const { path, jobId, episode, count } = episodeResultJob(kind), other = fixture().episode;
    const wrongKind = kind === "mount-assets" ? "resplit" : "mount-assets";
    const wrongPath = `/episodes/${episode.id}/${wrongKind}/codex/${jobId}`;
    const wrongTarget = path.replace(episode.id, other.id);
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const pending = reconcileResultOnce(jobId, async () => { await blocked; return Response.json({ private: "original plan" }); });
    try {
      assert.equal((await api.request(wrongPath, { method: "POST" })).status, 404);
      assert.equal((await api.request(wrongPath)).status, 404);
      assert.equal((await api.request(wrongTarget, { method: "POST" })).status, 404);
      assert.equal(count(), 1);
    } finally { finish(); await pending; }
  });
}

test("剧集结果回执随原剧本、分镜及资产库版本变化失效，GET 不以此触发返工", async () => {
  const { path, jobId, episode, drama, shot, count } = episodeResultJob("mount-assets");
  const cache = () => reconcileResultOnce(jobId, async () => Response.json({ ok: true, status: "succeeded", plan: { marker: "old" } }));
  await cache(); assert.ok(readResultReceipt(jobId));
  run("UPDATE episodes SET source_script='更新后的剧本' WHERE id=?", episode.id);
  assert.equal(readResultReceipt(jobId), undefined); await cache();
  updateShot(shot.id, { prompt: "更新后的画面规划" }); assert.equal(readResultReceipt(jobId), undefined); await cache();
  createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "PROP", entityName: "折扇", itemType: "prop-master", title: "折扇" });
  assert.equal(readResultReceipt(jobId), undefined);
  assert.equal((await (await api.request(path)).json() as any).needsReconciliation, true); assert.equal(count(), 1);
});
