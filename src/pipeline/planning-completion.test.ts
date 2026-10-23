import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
const directory = mkdtempSync(join(tmpdir(), "kernel-planning-handoff-"));
Object.assign(process.env, { KERNEL_DATA_DIR: directory, KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0",
  KERNEL_JIMENG_AUTO_TAKEOVER: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0" });
const { db, get, all, run, toJson, nowIso } = await import("../db.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { createDrama, createEpisode, createShot, listShots, replaceEpisodeShots, updateShot, updateEpisode } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { planEpisodeMountingFromOutput, applyEpisodeMounting } = await import("../assets/asset-mounting.ts");
const { startEpisodePipeline, reconcileAutomaticPlanningContinuations, recordEpisodePlanningCompletion, getEpisodePipeline, tickEpisodePipelines } = await import("./episode-pipeline.ts");
const { beginManualIntervention, settleManualIntervention } = await import("./manual-interventions.ts");
const { planningSource, legacyPlanningCompletion } = await import("./planning-completion.ts");
const { buildUserPrompt, validateResplitPlan } = await import("../import/shot-resplit.ts");
const { createJob } = await import("../engine/runner.ts");
const { api } = await import("../api.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
globalThis.fetch = async () => { throw new Error("Tests forbid network and paid generation"); };
const options = { minSeconds: 10, maxSeconds: 15, targetSeconds: 30, narrativeEnhancement: false };
const plan = { shots: [{ title: "查找旧证", durationSec: 10, logline: "顾长风打开旧册查找证据。",
  firstFrame: "顾长风立在桌案前，目光落在合上的旧册上。",
  beats: [{ startSec: 0, endSec: 10, action: "顾长风伸手翻开桌上的旧册，逐页查找记录并停在一条名册前。" }],
  performance: "顾长风呼吸沉稳，眉心逐渐收紧，目光停在册页上。", camera: "中景固定机位，缓慢推近册页特写。",
  lastFrame: "顾长风用手指压住记录，目光停在册页末尾。", dialogue: [], narration: [], focusCharacters: [], cognitionTasks: [] }] };
let sequence = 0;
function fixture(status = "attention", stage = "resplit", mode = "end-to-end") {
  const drama = createDrama({ title: "手动成果接续" });
  const episode = createEpisode({ dramaId: drama.id, code: `E${++sequence}`, title: "查旧证", synopsis: "顾长风打开旧册查找证据。", sourceScript: "顾长风站在桌案前翻开旧册，查找一条重要记录。" });
  startEpisodePipeline(episode.id, { executionMode: mode as "end-to-end", resplitPolicy: "continue" });
  const row = () => get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  run("UPDATE episode_pipelines SET status=?,stage=?,error_json=?,state_json=? WHERE episode_id=?", status, stage,
    toJson({ code: "CODEX_PLAN_INVALID", message: "原拆镜失败" }), toJson({ activeAction: stage, activeTargetId: episode.id,
      retryAttempts: { original: { attempts: 2 } } }), episode.id);
  const countJobs = () => get<any>("SELECT COUNT(*) n FROM jobs")!.n;
  return { drama, episode, row, countJobs };
}
async function apply(f: ReturnType<typeof fixture>) {
  const response = await api.request(`/episodes/${f.episode.id}/resplit/apply`, { method: "POST",
    headers: { "content-type": "application/json" }, body: toJson({ ...options,
      plan: { shots: validateResplitPlan(plan, options, planningSource(f.episode.id)).shots } }) });
  assert.equal(response.status, 200, await response.clone().text()); assert.equal((await response.json()).applied, true);
}
function storedJob(f: ReturnType<typeof fixture>, text: unknown, extra: Record<string, unknown> = {}) {
  const source = planningSource(f.episode.id)!;
  const settings = extra.resplit as typeof options | undefined ?? options;
  const result = createJob({ capability: "text", targetType: "episode", targetId: f.episode.id, profileId: "text-codex-local",
    request: { prompt: buildUserPrompt(source, settings), options: { taskRole: "episode-resplit", resplit: settings, resplitAttempt: 0, ...extra } } });
  assert.ok(result.ok);
  run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=? WHERE id=?", toJson({ kind: "text", text: toJson(text) }), nowIso(), result.job.id);
  return result.job.id;
}

test("真实手动拆镜应用立即交回原自动化，采用手动时长配置，保留重试和旧任务", async () => {
  const f = fixture(), oldRun = f.row().run_id;
  const old = storedJob(f, { shots: [] }, { pipelineOwner: { pipelineId: f.row().id, runId: oldRun } });
  run("UPDATE episode_pipelines SET active_job_id=? WHERE id=?", old, f.row().id);
  const before = f.countJobs(); await apply(f);
  assert.equal(f.row().status, "running"); assert.equal(f.row().stage, "mount-assets"); assert.equal(f.row().active_job_id, null);
  assert.equal(f.row().run_id, oldRun); assert.equal(JSON.parse(f.row().config_json).targetSeconds, 30);
  assert.deepEqual(JSON.parse(f.row().state_json).retryAttempts, { original: { attempts: 2 } });
  assert.equal(get<any>("SELECT output_json FROM jobs WHERE id=?", old)!.output_json, toJson({ kind: "text", text: toJson({ shots: [] }) }));
  assert.equal(f.countJobs(), before); assert.equal(reconcileAutomaticPlanningContinuations(f.episode.id), 0);
});
test("真实完整挂载应用直接建立独立镜头队列，未批准资产保留待补齐和审核", async () => {
  const f = fixture(); await apply(f);
  createAssetItem({ dramaId: f.drama.id, kind: "prop", entityName: "旧册", entityCode: "BOOK", itemType: "prop-master", title: "旧册" });
  const mount = planEpisodeMountingFromOutput(f.episode.id, toJson({ shots: [{ index: 1, characters: [], locations: [], props: ["旧册"] }], newEntities: [] }), "test");
  assert.ok(mount.ok);
  const before = f.countJobs();
  const response = await api.request(`/episodes/${f.episode.id}/mount-assets/apply`, { method: "POST", headers: { "content-type": "application/json" }, body: toJson({ plan: mount.plan }) });
  assert.equal(response.status, 200, await response.clone().text());
  // Successful saves now hand back running parents immediately too. The next
  // sweep must observe that completed handoff rather than repeat it.
  assert.equal(f.row().status, "running");
  assert.equal(reconcileAutomaticPlanningContinuations(f.episode.id), 0);
  assert.equal(f.row().stage, "prepare-assets"); getEpisodePipeline(f.episode.id);
  const children = all<any>("SELECT * FROM episode_shot_pipelines WHERE parent_pipeline_id=?", f.row().id);
  assert.equal(children.length, 1); assert.equal(children[0].stage, "prepare-assets");
  assert.equal(get<any>("SELECT status FROM asset_items WHERE drama_id=?", f.drama.id)!.status, "draft");
  assert.equal(f.countJobs(), before);
});
for (const status of ["paused", "cancelled", "completed"]) test(`${status} 不因手动拆镜成果自动唤醒`, async () => {
  const f = fixture(status); await apply(f); assert.equal(reconcileAutomaticPlanningContinuations(f.episode.id), 0); assert.equal(f.row().status, status);
});
for (const mode of ["keyframe-gated"]) test(`${mode} 分段模式保持人工控制`, async () => {
  const f = fixture("attention", "resplit", mode); await apply(f); assert.equal(f.row().status, "attention");
});
test("来源变化、晚到旧运行完成、仅有分镜及无效应用都不能认证完成", async () => {
  const f = fixture(); createShot({ episodeId: f.episode.id, code: "SH001", title: "占位", prompt: "仅有分镜" });
  assert.equal(reconcileAutomaticPlanningContinuations(f.episode.id), 0);
  const bad = await api.request(`/episodes/${f.episode.id}/resplit/apply`, { method: "POST", headers: { "content-type": "application/json" }, body: toJson({ ...options, plan: { shots: [{ title: "无效", durationSec: 10, prompt: "没有结构" }] } }) });
  assert.equal(bad.status, 400); assert.equal(f.row().status, "attention");
  const normalized = validateResplitPlan(plan, options, planningSource(f.episode.id));
  assert.deepEqual(normalized.problems, []);
  replaceEpisodeShots(f.episode.id, normalized.shots.map(s => ({ title: s.title, durationMs: s.durationSec * 1000, prompt: s.videoPrompt, specJson: toJson(s) })));
  recordEpisodePlanningCompletion(f.episode.id, "old-run", "resplit", options);
  assert.equal(JSON.parse(f.row().state_json).planningCompletions, undefined);
  recordEpisodePlanningCompletion(f.episode.id, f.row().run_id, "resplit", options);
  updateEpisode(f.episode.id, { sourceScript: "顾长风离开桌案，当前剧情已改变。" });
  assert.equal(reconcileAutomaticPlanningContinuations(f.episode.id), 0);
});
for (const activeStatus of ["queued", "running", "cancelled"]) test(`${activeStatus} 原任务不可被被动接续卸下`, () => {
  const f = fixture(), id = storedJob(f, plan);
  run("UPDATE jobs SET status=? WHERE id=?", activeStatus, id);
  run("UPDATE episode_pipelines SET active_job_id=? WHERE id=?", id, f.row().id);
  const normalized = validateResplitPlan(plan, options, planningSource(f.episode.id));
  replaceEpisodeShots(f.episode.id, normalized.shots.map(s => ({ title: s.title, durationMs: s.durationSec * 1000, prompt: s.videoPrompt, specJson: toJson(s) })));
  recordEpisodePlanningCompletion(f.episode.id, f.row().run_id, "resplit", options);
  assert.equal(reconcileAutomaticPlanningContinuations(f.episode.id), 0); assert.equal(f.row().active_job_id, id);
});
test("旧版本实际接受的应用可恢复，文本返回未应用/来源改变/仅改稿不可冒充", () => {
  const f = fixture(), job = storedJob(f, plan);
  const normalized = validateResplitPlan(plan, options, planningSource(f.episode.id));
  const requestId = beginManualIntervention({ type: "episode", id: f.episode.id }, "POST:episode:apply");
  replaceEpisodeShots(f.episode.id, normalized.shots.map(s => ({ title: s.title, durationMs: s.durationSec * 1000, prompt: s.videoPrompt, specJson: toJson(s) })));
  assert.equal(legacyPlanningCompletion(f.episode.id, f.row().run_id, f.row().started_at), undefined);
  settleManualIntervention(requestId, true);
  assert.equal(legacyPlanningCompletion(f.episode.id, f.row().run_id, f.row().started_at)?.sourceJobId, job);
  updateShot(listShots(f.episode.id)[0]!.id, { prompt: "未通过原计划核验的新内容" });
  assert.equal(reconcileAutomaticPlanningContinuations(f.episode.id), 0);
});
test("建议项保持合格拆镜，停止把高语音覆盖当成硬错误重复重写", async () => {
  const f = fixture(); const high = { shots: [{ ...plan.shots[0], dialogue: [{ speaker: "顾长风", line: "这些记录还在。", startSec: 0, endSec: 8 }] }] };
  const settings = { ...options, narrativeEnhancement: true };
  assert.ok(validateResplitPlan(high, settings).advisories.length);
  const id = storedJob(f, high, { resplit: settings }), count = f.countJobs();
  const response = await api.request(`/episodes/${f.episode.id}/resplit/codex/${id}`, { method: "POST" });
  const result = await response.json(); assert.equal(result.status, "succeeded", toJson(result));
  assert.ok(result.plan.warnings.length); assert.equal(f.countJobs(), count);
});
test("优化重写失效时只回退同源合格原方案，硬性不合格原方案仍拒绝", async () => {
  for (const originalValid of [true, false]) {
    const f = fixture(), original = storedJob(f, originalValid ? plan : { shots: [] });
    const retry = storedJob(f, { shots: [] }, { resplitAttempt: 1, retryOfJobId: original });
    const response = await api.request(`/episodes/${f.episode.id}/resplit/codex/${retry}`, { method: "POST" });
    const result = await response.json();
    assert.equal(result.status, originalValid ? "succeeded" : "failed", toJson(result));
  }
});
test("优化版不是JSON时仍保留同源合格方案，跨来源及跨归属不能回退", async () => {
  for (const mismatch of ["none", "source", "owner"]) {
    const f = fixture(), original = storedJob(f, plan);
    const retry = storedJob(f, { shots: [] }, { resplitAttempt: 1, retryOfJobId: original,
      ...(mismatch === "owner" ? { pipelineOwner: { pipelineId: "foreign", runId: "foreign" } } : {}) });
    run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ kind: "text", text: "invalid JSON" }), retry);
    if (mismatch === "source") updateEpisode(f.episode.id, { sourceScript: "顾长风离开书房，不再查阅记录。" });
    const response = await api.request(`/episodes/${f.episode.id}/resplit/codex/${retry}`, { method: "POST" });
    const result = await response.json();
    if (mismatch === "owner") assert.equal(response.status, 409);
    else assert.equal(result.status, mismatch === "none" ? "succeeded" : "failed");
  }
});
test("部分挂载、增量补漏、挂载后改剧情都不能当成整集挂载完成", async () => {
  for (const changed of ["delta", "story"]) {
    const f = fixture(); await apply(f);
    const mount = planEpisodeMountingFromOutput(f.episode.id, toJson({ shots: [{ index: 1, characters: [], locations: [], props: [] }], newEntities: [] }), "test");
    assert.ok(mount.ok);
    applyEpisodeMounting({ ...mount.plan, ...(changed === "delta" ? { coverageScope: "delta" as const } : {}) });
    if (changed === "story") updateEpisode(f.episode.id, { sourceScript: "顾长风已离开桌案，这是一段新的剧情。" });
    assert.equal(reconcileAutomaticPlanningContinuations(f.episode.id), 0);
    assert.equal(f.row().stage, "mount-assets");
  }
});
test("同一轮旧版本接续幂等，完成证据只修改检查点，不生成新任务", () => {
  const f = fixture(), job = storedJob(f, plan);
  const requestId = beginManualIntervention({ type: "episode", id: f.episode.id }, "POST:episode:apply");
  const normalized = validateResplitPlan(plan, options, planningSource(f.episode.id));
  replaceEpisodeShots(f.episode.id, normalized.shots.map(s => ({ title: s.title, durationMs: s.durationSec * 1000, prompt: s.videoPrompt, specJson: toJson(s) })));
  settleManualIntervention(requestId, true);
  const before = f.countJobs();
  assert.equal(reconcileAutomaticPlanningContinuations(f.episode.id), 1);
  assert.equal(f.row().stage, "mount-assets");
  assert.equal(JSON.parse(f.row().state_json).planningCompletions.resplit.sourceJobId, job);
  assert.equal(reconcileAutomaticPlanningContinuations(f.episode.id), 0); assert.equal(f.countJobs(), before);
});
test("旧拆镜回执晚到时，原执行通道交回手动成果而不重写新分镜", async () => {
  run("UPDATE episode_pipelines SET status='paused'");
  const f = fixture("running"), original = storedJob(f, plan, { pipelineOwner: { pipelineId: f.row().id, runId: f.row().run_id } });
  run("UPDATE episode_pipelines SET active_job_id=? WHERE id=?", original, f.row().id);
  let release!: () => void, reached!: () => void, appliedCalls = 0;
  const arrived = new Promise<void>(resolve => { reached = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith(`/resplit/codex/${original}`)) {
      reached(); await held; return Response.json({ ok: true, status: "succeeded", plan: { shots: [] } });
    }
    appliedCalls++; throw new Error("Late old plan must never be applied");
  };
  try {
    await tickEpisodePipelines("http://local"); await arrived;
    await apply(f);
    assert.equal(f.row().stage, "resplit", "Executing original stage still holds its settled result until its own handoff");
    release();
    for (let n = 0; n < 100 && f.row().stage === "resplit"; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.row().stage, "mount-assets"); assert.equal(appliedCalls, 0);
    assert.equal(listShots(f.episode.id)[0]!.title, "查找旧证");
  } finally { release(); globalThis.fetch = previousFetch; }
});
