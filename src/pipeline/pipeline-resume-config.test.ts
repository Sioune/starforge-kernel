import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-resume-config-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson, newId } = await import("../db.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { getProfile, upsertProfile } = await import("../providers/registry.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset, selectedAssets, updateDrama } = await import("../domain.ts");
const { startEpisodePipeline, resumeEpisodePipeline, getEpisodePipeline, tickEpisodePipelines } = await import("./episode-pipeline.ts");
const { existingVideoJob } = await import("./video-result-recovery.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { getJimengBrowserTask, jimengResolutionForModel } = await import("../providers/adapters/jimeng-browser.ts");
const { api } = await import("../api.ts");
const sample = "Seedance 2.5 (样片模式)" as const;
const routes = { textProfileId: "text-codex-local", imageProfileId: "image-codex-local",
  videoProfileId: "video-jimeng-browser", jimengModel: sample, executionMode: "end-to-end" as const };
afterEach(() => run("UPDATE episode_pipelines SET status='paused' WHERE status='running'"));
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const drama = createDrama({ title: "续跑配置隔离测试", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E33", title: "续跑测试" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "空房间", prompt: "空房间光线渐亮",
    keyframePrompt: "空房间光线渐亮四格", videoPrompt: "固定机位，空房间光线渐亮，保持光线", durationMs: 10000 });
  const path = join(directory, `${shot.id}.png`); writeFileSync(path, "isolated-test-image");
  const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path,
    bytes: 19, sha256: shot.id }); selectAsset(shot.id, image.id);
  const room = createAssetItem({ dramaId: drama.id, kind: "location", entityCode: "ROOM", entityName: "房间",
    itemType: "location-master", title: "房间场景" });
  const reference = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path,
    bytes: 19, sha256: `${shot.id}-reference` });
  run("UPDATE assets SET shot_id=NULL,asset_item_id=? WHERE id=?", room.id, reference.id);
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", reference.id, room.id);
  addShotAssetRef({ shotId: shot.id, itemId: room.id });
  startEpisodePipeline(episode.id, { videoProfileId: "video-ark", jimengModel: "Seedance 2.0 mini",
    minSeconds: 6, maxSeconds: 13, targetSeconds: 85, includeBgm: false, autoReviewEnabled: false });
  run("UPDATE episode_pipelines SET status='cancelled',stage='generate-videos',state_json='{}',active_job_id=NULL WHERE episode_id=?", episode.id);
  return { drama, episode, shot, image };
}
function savedRoutes(dramaId: string) {
  updateDrama(dramaId, { enginePreferences: { automationMode: "codex", "kernel.engine.pipeline.video": routes.videoProfileId,
    "kernel.engine.pipeline.jimeng-model": sample, "kernel.engine.pipeline.execution-mode": "end-to-end" } });
}
function job(f: ReturnType<typeof fixture>, status: string, browser = false) {
  const id = newId("job"); const profile = getProfile(browser ? "video-jimeng-browser" : "video-ark")!;
  run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES (?,?,?,?,?,'shot',?,?,?,?)`, id, f.drama.id, "video", profile.id, toJson(profile), f.shot.id,
    toJson({ prompt: "原任务", options: { browserModel: "Seedance 2.0 mini" } }), status, new Date().toISOString());
  return id;
}
function task(id: string, state = "awaiting_browser", submitted = false, leased = false) {
  const dir = join(directory, "assets", "jimeng-browser", "tasks"); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), toJson({ id, jobId: id, state, browserModel: "Seedance 2.0 mini",
    options: { resolution: "720P" }, createdAt: new Date().toISOString(), referenceImages: [],
    submittedAt: submitted ? new Date().toISOString() : undefined,
    automation: { checkpoint: "task_created", uploadedReferenceCount: 0,
      lease: leased ? { owner: "existing", token: "existing", expiresAt: new Date(Date.now() + 300000).toISOString() } : undefined } }));
  run("UPDATE jobs SET remote_task_id=? WHERE id=?", id, id);
}
function attach(f: ReturnType<typeof fixture>, id: string) {
  run("UPDATE episode_pipelines SET status='paused',active_job_id=?,state_json=? WHERE episode_id=?",
    id, toJson({ activeAction: "video", activeTargetId: f.shot.id }), f.episode.id);
}

test("安全续跑 API 使用最新五项配置，保留成果、时长和包装设置", async () => {
  const f = fixture();
  const response = await api.request(`/episodes/${f.episode.id}/pipeline/resume`, { method: "POST",
    headers: { "content-type": "application/json" }, body: toJson({ ...routes, includeBgm: true, minSeconds: 99 }) });
  assert.equal(response.status, 202);
  const pipeline = (await response.json() as any).pipeline;
  for (const [key, value] of Object.entries(routes)) assert.equal(pipeline.config[key], value);
  assert.equal(pipeline.config.minSeconds, 6); assert.equal(pipeline.config.targetSeconds, 85);
  assert.equal(pipeline.config.includeBgm, false); assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
  assert.equal(pipeline.stage, "generate-videos");
});

test("空请求及内部续跑从项目最新配置回退，而不是历史快照", () => {
  const f = fixture(); savedRoutes(f.drama.id);
  assert.equal(resumeEpisodePipeline(f.episode.id)?.config.jimengModel, sample);
  assert.equal(getEpisodePipeline(f.episode.id)?.config.videoProfileId, routes.videoProfileId);
  const alias = fixture();
  updateDrama(alias.drama.id, { enginePreferences: { automationMode: "codex", "kernel.engine.video.generate": routes.videoProfileId,
    "kernel.engine.video.jimeng-model": sample } });
  assert.equal(resumeEpisodePipeline(alias.episode.id)?.config.jimengModel, sample);
});

test("即时选择优先于尚未保存或较旧的项目偏好", () => {
  const f = fixture(); savedRoutes(f.drama.id);
  const pipeline = resumeEpisodePipeline(f.episode.id, { ...routes, jimengModel: "Seedance 2.5" });
  assert.equal(pipeline?.config.jimengModel, "Seedance 2.5");
});

test("无效模型、错误能力、停用通道和跨运行模式通道均拒绝，不能静默回落 mini", async () => {
  upsertProfile({ ...getProfile("video-jimeng-browser")!, id: "video-disabled", enabled: false });
  for (const config of [{ jimengModel: "Seedance unknown" }, { videoProfileId: "text-codex-local" },
    { videoProfileId: "video-disabled" }, { textProfileId: "text-deepseek" }, { imageProfileId: "image-image2" },
    { executionMode: "unknown" }, { textProfileId: 42 }]) {
    const f = fixture(); const before = getEpisodePipeline(f.episode.id)!;
    const response = await api.request(`/episodes/${f.episode.id}/pipeline/resume`, { method: "POST",
      headers: { "content-type": "application/json" }, body: toJson(config) });
    assert.equal(response.status, 400, toJson(config));
    assert.equal(getEpisodePipeline(f.episode.id)?.status, "cancelled");
    assert.deepEqual(getEpisodePipeline(f.episode.id)?.config, before.config);
  }
});

test("本地未启动旧视频任务安全退队，新生成请求使用样片模式；自定义即梦通道也传模型", async () => {
  const f = fixture(); const id = job(f, "queued"); attach(f, id);
  upsertProfile({ ...getProfile("video-jimeng-browser")!, id: "video-jimeng-custom" });
  const pipeline = resumeEpisodePipeline(f.episode.id, { ...routes, videoProfileId: "video-jimeng-custom" })!;
  assert.equal(pipeline.activeJobId, null);
  assert.equal(get<{ status: string }>("SELECT status FROM jobs WHERE id=?", id)?.status, "cancelled");
  assert.equal(existingVideoJob(f.shot.id), undefined);
  const original = globalThis.fetch; const requests: any[] = [];
  globalThis.fetch = async (input, init) => {
    assert.equal(new URL(String(input)).pathname, `/api/shots/${f.shot.id}/generate`);
    requests.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, job: { id: "job_new_sample_fixture" } });
  };
  try { await tickEpisodePipelines("http://fixture.local"); await new Promise((resolve) => setTimeout(resolve, 40)); }
  finally { globalThis.fetch = original; }
  assert.equal(requests.length, 1);
  assert.equal(requests[0].profileId, "video-jimeng-custom"); assert.equal(requests[0].options.browserModel, sample);
  assert.equal(jimengResolutionForModel(requests[0].options.browserModel), "480P");
});

test("即梦已创建但尚未接管的 mini 包退队，避免恢复时执行旧选择", () => {
  const f = fixture(); const id = job(f, "running", true); task(id); attach(f, id);
  const pipeline = resumeEpisodePipeline(f.episode.id, routes)!;
  assert.equal(pipeline.activeJobId, null); assert.equal(getJimengBrowserTask(id)?.state, "cancelled");
  assert.equal(existingVideoJob(f.shot.id), undefined);
  assert.match(getJimengBrowserTask(id)?.cancelReason ?? "", /续跑通道已切换/);
});

test("流水线已存样片配置但残留旧任务时，仍按真实队列快照退队", () => {
  const f = fixture(); resumeEpisodePipeline(f.episode.id, routes);
  const id = job(f, "running", true); task(id); attach(f, id);
  resumeEpisodePipeline(f.episode.id, routes);
  assert.equal(getJimengBrowserTask(id)?.state, "cancelled"); assert.equal(existingVideoJob(f.shot.id), undefined);
});

test("已接管、已提交、正在执行的任务保留原快照及指针，不重复提交", () => {
  for (const kind of ["leased", "submitted", "external-running"] as const) {
    const f = fixture(); const id = job(f, "running", kind !== "external-running");
    if (kind !== "external-running") task(id, kind === "submitted" ? "submitted" : "awaiting_browser", kind === "submitted", kind === "leased");
    attach(f, id); const before = get<{ profile_snapshot_json: string; input_json: string }>("SELECT * FROM jobs WHERE id=?", id)!;
    const pipeline = resumeEpisodePipeline(f.episode.id, routes)!;
    assert.equal(pipeline.activeJobId, id); assert.equal(pipeline.config.jimengModel, sample);
    const after = get<{ status: string; profile_snapshot_json: string; input_json: string }>("SELECT * FROM jobs WHERE id=?", id)!;
    assert.equal(after.status, "running"); assert.equal(after.profile_snapshot_json, before.profile_snapshot_json);
    assert.equal(after.input_json, before.input_json);
    if (kind !== "external-running") assert.equal(getJimengBrowserTask(id)?.browserModel, "Seedance 2.0 mini");
  }
});

test("人工取消不是系统退队，仍阻止自动重新付费；历史优选视频保留", () => {
  const f = fixture(); const id = job(f, "cancelled");
  resumeEpisodePipeline(f.episode.id, routes); assert.equal(existingVideoJob(f.shot.id), id);
  const path = join(directory, `${f.shot.id}.mp4`); writeFileSync(path, "isolated-video");
  const video = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "video", mime: "video/mp4", path,
    bytes: 14, sha256: `${f.shot.id}-video` }); selectAsset(f.shot.id, video.id);
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  resumeEpisodePipeline(f.episode.id, routes); assert.equal(selectedAssets(f.shot.id, "video")?.id, video.id);
});

test("系统退队不能掩盖更早的付费提交，且不得取消其它剧集的排队任务", () => {
  const f = fixture(); const paid = job(f, "running", true); task(paid, "submitted", true);
  const queued = job(f, "queued"); const other = fixture(); const foreign = job(other, "queued");
  resumeEpisodePipeline(f.episode.id, routes);
  assert.equal(existingVideoJob(f.shot.id), paid);
  assert.equal(get<{ status: string }>("SELECT status FROM jobs WHERE id=?", queued)?.status, "cancelled");
  assert.equal(get<{ status: string }>("SELECT status FROM jobs WHERE id=?", foreign)?.status, "queued");
});

test("独立总装的早返回分支也使用最新通道，自定义 Codex 组合不被默认值覆盖", () => {
  const f = fixture(); savedRoutes(f.drama.id);
  upsertProfile({ ...getProfile("text-codex-local")!, id: "text-codex-custom" });
  upsertProfile({ ...getProfile("image-codex-local")!, id: "image-codex-custom" });
  const path = join(directory, `${f.shot.id}-assembly.mp4`); writeFileSync(path, "isolated-video");
  const video = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "video", mime: "video/mp4", path,
    bytes: 14, sha256: `${f.shot.id}-assembly` }); selectAsset(f.shot.id, video.id);
  const config = { ...getEpisodePipeline(f.episode.id)!.config, runScope: "assembly" };
  run("UPDATE episode_pipelines SET config_json=? WHERE episode_id=?", toJson(config), f.episode.id);
  const pipeline = resumeEpisodePipeline(f.episode.id, { ...routes,
    textProfileId: "text-codex-custom", imageProfileId: "image-codex-custom" })!;
  assert.equal(pipeline.config.jimengModel, sample); assert.equal(pipeline.config.videoProfileId, routes.videoProfileId);
  assert.equal(pipeline.config.textProfileId, "text-codex-custom"); assert.equal(pipeline.config.imageProfileId, "image-codex-custom");
});
