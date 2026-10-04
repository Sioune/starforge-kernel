import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-reliability-a-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
const { createAssetItem, getAssetItem, assetPreparationWorkflow, approveAssetDesignBrief } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { api } = await import("../api.ts");
const { startEpisodePipeline, tickEpisodePipelines, getEpisodePipeline, getPipelineExecutionSnapshot } = await import("./episode-pipeline.ts");
const { getJobExecution, tick } = await import("../engine/runner.ts");
upsertProfile({ id: "text-codex-local", label: "text", capability: "text", adapter: "codex-agent", config: {} });
upsertProfile({ id: "image-codex-local", label: "image", capability: "image", adapter: "codex-image-agent", config: {} });
upsertProfile({ id: "text-deepseek", label: "deepseek", capability: "text", adapter: "deepseek-chat", config: {} });
const adapter = getAdapter("codex-agent")!;
const originalRun = adapter.run!;
const originalFetch = globalThis.fetch;
afterEach(() => {
  adapter.run = originalRun; globalThis.fetch = originalFetch;
  run("UPDATE episode_pipelines SET status='paused'");
  run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");
});
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
const brief = { visualIdentity: "车夫面部身份", artDirection: "古风写实", materialsAndPalette: "自然肤色",
  atmosphere: "中性柔光", usageContext: "车夫", consistencyRules: ["同一脸型"],
  prompt: "面部头肩身份锚点，唯一人物，稳定五官和发型。".repeat(8), negativePrompt: "全身，多人，水印", warnings: [] };
async function post(path: string, body: object) {
  return await (await api.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: toJson(body) })).json() as any;
}
function fixture() {
  const drama = createDrama({ title: "恢复测试", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "恢复测试" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "车夫出场" });
  const item = createAssetItem({ dramaId: drama.id, kind: "character", entityCode: "DRIVER", entityName: "车夫", itemType: "identity-face", title: "车夫面部" });
  addShotAssetRef({ shotId: shot.id, itemId: item.id });
  return { drama, episode, shot, item };
}
async function step() {
  await tickEpisodePipelines("http://127.0.0.1:1");
  for (let i = 0; i < 200 && getPipelineExecutionSnapshot().lanes.some((lane) => lane.active); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(getPipelineExecutionSnapshot().lanes.every((lane) => !lane.active), "测试替身执行没有按期释放流水线");
}
function forwardLocalApi() {
  globalThis.fetch = async (url, init) => api.request(String(url).replace("http://127.0.0.1:1/api", ""), init);
}

test("流水线设定候选读回不提前批准；取消任务也不能批准", async () => {
  const f = fixture();
  const queued = await post(`/asset-items/${f.item.id}/design-brief`, { autoApprove: false });
  assert.ok(queued.job?.id, toJson(queued));
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson(brief) }), queued.job.id);
  const read = await (await api.request(`/asset-items/${f.item.id}/design-brief/${queued.job.id}`, { method: "POST" })).json() as any;
  assert.equal(read.status, "succeeded"); assert.equal(read.autoApproved, false);
  assert.notEqual(assetPreparationWorkflow(getAssetItem(f.item.id)!)?.status, "brief-approved");
  run("UPDATE jobs SET status='cancelled' WHERE id=?", queued.job.id);
  assert.equal((await (await api.request(`/asset-items/${f.item.id}/design-brief/${queued.job.id}`, { method: "POST" })).json() as any).status, "cancelled");
});

test("自动流程中人工粗稿或导入 AI 字段不能跳过新资产的完善阶段", async () => {
  const f = fixture(); forwardLocalApi();
  const spec = JSON.parse(getAssetItem(f.item.id)!.specJson);
  run("UPDATE asset_items SET prompt=?,spec_json=? WHERE id=?", brief.prompt, toJson({ ...spec, aiDesignBrief: brief }), f.item.id);
  startEpisodePipeline(f.episode.id, {});
  run("UPDATE episode_pipelines SET stage='prepare-assets' WHERE episode_id=?", f.episode.id);
  await step();
  const jobId = getEpisodePipeline(f.episode.id)!.activeJobId!;
  const job = getJobExecution(jobId)!;
  assert.equal(get<{ capability: string }>("SELECT capability FROM jobs WHERE id=?", jobId)?.capability, "text");
  assert.equal(job.request.options?.assetBriefTask, true);
  assert.equal(job.request.options?.assetBriefDeferredApproval, true);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='image'", f.item.id)?.n, 0);
});

test("旧未完善生图任务被门禁拦住后自动先完善；已有提交编号不授权重投", async () => {
  for (const alreadySubmitted of [false, true]) {
    const f = fixture(); forwardLocalApi();
    const initialSpec = f.item.specJson;
    approveAssetDesignBrief(f.item.id, brief);
    const queued = await post(`/asset-items/${f.item.id}/generate`, {});
    assert.ok(queued.job?.id);
    run("UPDATE asset_items SET spec_json=? WHERE id=?", initialSpec, f.item.id);
    startEpisodePipeline(f.episode.id, {});
    run("UPDATE episode_pipelines SET stage='prepare-assets' WHERE episode_id=?", f.episode.id);
    await step();
    assert.equal(getEpisodePipeline(f.episode.id)?.activeJobId, queued.job.id);
    if (alreadySubmitted) {
      run("UPDATE jobs SET status='failed',remote_task_id='paid-original',error_json=? WHERE id=?",
        toJson({ code: "ASSET_BRIEF_APPROVAL_REQUIRED", message: "不能据此重投已付费任务" }), queued.job.id);
    } else {
      await tick(undefined, "codex-asset-image");
      assert.equal(getJobExecution(queued.job.id)?.job.error?.code, "ASSET_BRIEF_APPROVAL_REQUIRED");
    }
    await step();
    if (alreadySubmitted) {
      assert.equal(getEpisodePipeline(f.episode.id)?.status, "attention");
      assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='text'", f.item.id)?.n, 0);
    } else {
      assert.equal(getEpisodePipeline(f.episode.id)?.status, "running");
      assert.equal(getEpisodePipeline(f.episode.id)?.activeJobId, null);
      await step();
      const next = getJobExecution(getEpisodePipeline(f.episode.id)!.activeJobId!)!;
      assert.equal(next.request.options?.assetBriefTask, true);
      assert.equal(getJobExecution(queued.job.id)?.job.status, "failed", "原任务记录保留，不复活或重投");
    }
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='image'", f.item.id)?.n, 1);
    run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
    run("UPDATE jobs SET status='cancelled' WHERE target_id=? AND status IN ('queued','running')", f.item.id);
  }
});

test("资产设计稿真实失败返回改稿而非批准；反馈进入下一次设计任务", async () => {
  const f = fixture(); forwardLocalApi();
  adapter.run = async () => ({ ok: true, output: { kind: "text", text: toJson({ status: "fail", score: 70,
    issues: ["已确认黑发却写成金发"], feedback: "恢复已确认黑发，删除金发描述", warnings: [], findings: [{
      ruleId: "IDENTITY", applicability: "applicable", condition: "人物已确认黑发", severity: "error", message: "已确认黑发却写成金发",
      evidence: [{ sourceId: "artifact", location: "人物外貌", observation: "设计稿写金发" }], expected: "确认人物黑发",
      repair: { action: "rewrite-prompt", instruction: "恢复已确认黑发，删除金发描述" },
    }] }) } });
  startEpisodePipeline(f.episode.id, {});
  run("UPDATE episode_pipelines SET stage='prepare-assets' WHERE episode_id=?", f.episode.id);
  await step();
  const jobId = getEpisodePipeline(f.episode.id)!.activeJobId!;
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson(brief) }), jobId);
  await step();
  assert.notEqual(assetPreparationWorkflow(getAssetItem(f.item.id)!)?.status, "brief-approved");
  assert.equal(getEpisodePipeline(f.episode.id)?.activeJobId, null);
  await step();
  const next = getJobExecution(getEpisodePipeline(f.episode.id)!.activeJobId!)!;
  assert.match(next.request.prompt, /恢复已确认黑发/);
  assert.equal(next.request.options?.assetBriefDeferredApproval, true);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='image' AND target_id=?", f.item.id)?.n, 0);
});

test("审核技术超时保留同一候选任务；恢复只重审，不耗内容或付费预算", async () => {
  const f = fixture(); forwardLocalApi();
  adapter.run = async () => ({ ok: false, error: { code: "CODEX_TIMEOUT", message: "timeout", retryable: true } });
  startEpisodePipeline(f.episode.id, {});
  run("UPDATE episode_pipelines SET stage='prepare-assets' WHERE episode_id=?", f.episode.id);
  await step();
  const jobId = getEpisodePipeline(f.episode.id)!.activeJobId!;
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson(brief) }), jobId);
  await step();
  assert.equal(getEpisodePipeline(f.episode.id)?.activeJobId, jobId);
  const row = get<{ state_json: string }>("SELECT state_json FROM episode_shot_pipelines WHERE episode_id=? AND scope_shot_id=?", f.episode.id, f.shot.id)!;
  const state = JSON.parse(row.state_json);
  const issue = state.recoveryIssues[state.activeRecoveryKey];
  assert.deepEqual(issue.attempts, { technical: 1, content: 0, paid: 0 });
  assert.equal(state.retryAttempts, undefined);
  assert.notEqual(assetPreparationWorkflow(getAssetItem(f.item.id)!)?.status, "brief-approved");
  issue.nextCheckAt = "2000-01-01T00:00:00Z";
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE episode_id=? AND scope_shot_id=?", toJson(state), f.episode.id, f.shot.id);
  adapter.run = async () => ({ ok: true, output: { kind: "text", text: toJson({ status: "pass", score: 99, issues: [], feedback: "", warnings: [], findings: [] }) } });
  await step();
  assert.equal(assetPreparationWorkflow(getAssetItem(f.item.id)!)?.status, "brief-approved");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.item.id)?.n, 1);
});

test("相同资产生成请求复用活动任务，真正输入变化才新建", async () => {
  const f = fixture();
  approveAssetDesignBrief(f.item.id, brief);
  const [a, b] = await Promise.all([post(`/asset-items/${f.item.id}/generate`, {}), post(`/asset-items/${f.item.id}/generate`, {})]);
  assert.ok(a.job?.id, toJson(a)); assert.equal(a.job.id, b.job.id);
  const changed = await post(`/asset-items/${f.item.id}/generate`, { options: { size: "another-size" } });
  assert.notEqual(changed.job.id, a.job.id);
});

test("母版失败创建真实新 attempt；字幕永久失败达到有限预算即停止", async () => {
  const drama = createDrama({ title: "渲染恢复" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "渲染" });
  const now = new Date().toISOString(), edl = '{"version":1,"clips":[]}';
  const hash = createHash("sha256").update(edl).digest("hex");
  const aid = "asm_render_recovery", rid = "rnd_render_recovery", sid = "str_render_recovery";
  run("INSERT INTO assemblies (id,episode_id,title,edl_json,created_at,updated_at) VALUES (?,?,?,?,?,?)", aid, episode.id, "总装", edl, now, now);
  run("INSERT INTO assembly_renders (id,assembly_id,status,source_edl_hash,created_at) VALUES (?,?,'failed',?,?)", rid, aid, hash, now);
  startEpisodePipeline(episode.id, {});
  run("UPDATE episode_pipelines SET stage='render-master',state_json=? WHERE episode_id=?", toJson({ assemblyId: aid, masterRenderId: rid }), episode.id);
  await step();
  let state = JSON.parse(get<{ state_json: string }>("SELECT state_json FROM episode_pipelines WHERE episode_id=?", episode.id)!.state_json);
  assert.notEqual(state.masterRenderId, rid);
  assert.equal(get<{ status: string }>("SELECT status FROM assembly_renders WHERE id=?", state.masterRenderId)?.status, "queued");
  const path = join(directory, "master.mp4"); writeFileSync(path, "test-only");
  run("UPDATE assembly_renders SET status='succeeded',output_path=? WHERE id=?", path, state.masterRenderId);
  run(`INSERT INTO assembly_subtitle_tracks (id,assembly_id,source_render_id,source_edl_hash,status,cues_json,style_json,created_at,updated_at)
    VALUES (?,?,?,?,'failed',?,'{}',?,?)`, sid, aid, state.masterRenderId, hash,
    toJson([{ id: "cue", kind: "dialogue", text: "测试", startMs: 0, endMs: 1000 }]), now, now);
  run("UPDATE episode_pipelines SET stage='render-subtitles',state_json=? WHERE episode_id=?", toJson({ ...state, subtitleTrackId: sid }), episode.id);
  for (let i = 0; i < 3; i++) {
    await step();
    assert.equal(get<{ status: string }>("SELECT status FROM assembly_subtitle_tracks WHERE id=?", sid)?.status, "queued");
    run("UPDATE assembly_subtitle_tracks SET status='failed',error_json=? WHERE id=?", toJson({ code: "ENCODER_FAILED", message: "permanent" }), sid);
  }
  await step();
  assert.equal(getEpisodePipeline(episode.id)?.status, "attention");
  assert.equal(getEpisodePipeline(episode.id)?.error?.code, "RENDER_RETRY_EXHAUSTED");
  await step();
  assert.equal(get<{ status: string }>("SELECT status FROM assembly_subtitle_tracks WHERE id=?", sid)?.status, "failed");
});
