import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-render-input-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { createAssemblyFromEpisode, queueAssemblyRender, tickAssemblyRender, getAssemblyRender } = await import("./assembly.ts");
const { generateAssemblySubtitles, getAssemblySubtitleTrack, queueAssemblySubtitleRender, tickAssemblySubtitleRender } = await import("./subtitles.ts");
const { queueRecapRender, tickRecapRender, getRecapSegment } = await import("./recap.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { assemblyRenderInputVersion } = await import("./render-input-version.ts");
const { startEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("../pipeline/episode-pipeline.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
seedProfilesIfEmpty();
const video = join(directory, "input.mp4");
before(async () => {
  await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i",
    "color=c=blue:s=120x160:r=12:d=1", "-c:v", "libx264", "-an", video], { timeoutMs: 30_000 });
});
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
async function fixture() {
  const drama = createDrama({ title: "输入版本测试" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "版本" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "镜头", durationMs: 1000,
    specJson: toJson({ dialogue: [{ speaker: "角色", line: "测试", startSec: 0, endSec: 0.5 }] }) });
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path: video,
    bytes: statSync(video).size, width: 120, height: 160, durationMs: 1000, sha256: "fixture" });
  assert(selectAsset(shot.id, asset.id));
  const created = await createAssemblyFromEpisode(episode.id); assert(created.ok);
  const id = created.assembly.id;
  run("UPDATE assemblies SET canvas_width=120,canvas_height=160,fps=12 WHERE id=?", id);
  const queued = await queueAssemblyRender(id); assert(queued.ok);
  return { id, renderId: queued.render.id, shot, episode, drama };
}

test("排队母版冻结画幅帧率，排队后修改不得悄悄渲染新版", async () => {
  const f = await fixture();
  run("UPDATE assemblies SET fps=15 WHERE id=?", f.id);
  await tickAssemblyRender();
  assert.equal(getAssemblyRender(f.renderId)?.status, "failed");
  assert.match(getAssemblyRender(f.renderId)?.error?.message ?? "", /INPUT_CHANGED/);
});

test("母版成功后仅改画幅/帧率也必须使字幕来源失效，旧文件仍保留", async () => {
  const f = await fixture(); await tickAssemblyRender();
  assert.equal(getAssemblyRender(f.renderId)?.status, "succeeded");
  assert(generateAssemblySubtitles(f.id, f.renderId).ok);
  run("UPDATE assemblies SET canvas_width=144,fps=15 WHERE id=?", f.id);
  assert.equal(getAssemblySubtitleTrack(f.id)?.sourceRenderCurrent, false);
  assert.equal(queueAssemblySubtitleRender(f.id).ok, false);
  assert.equal(getAssemblyRender(f.renderId)?.status, "succeeded");
});

test("同路径源视频变更使已完成母版失效，不依赖数据库素材ID改变", async () => {
  const f = await fixture(); await tickAssemblyRender();
  assert(generateAssemblySubtitles(f.id, f.renderId).ok);
  const s = statSync(video); utimesSync(video, s.atime, new Date(s.mtimeMs + 2000));
  assert.equal(getAssemblySubtitleTrack(f.id)?.sourceRenderCurrent, false);
  assert.equal(queueAssemblySubtitleRender(f.id).ok, false);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")?.n, 0);
});

test("字幕排队后实际输入改变，不得将新输入悄悄归入旧执行", async () => {
  const f = await fixture(); await tickAssemblyRender();
  assert(generateAssemblySubtitles(f.id, f.renderId).ok);
  assert(queueAssemblySubtitleRender(f.id).ok);
  run("UPDATE assembly_subtitle_tracks SET style_json=? WHERE assembly_id=?", toJson({ fontSize: 37 }), f.id);
  assert.equal((await tickAssemblySubtitleRender()).status, "failed");
  assert.match(getAssemblySubtitleTrack(f.id)?.error?.message ?? "", /INPUT_CHANGED/);
});

test("字幕成功后母版同路径文件变化，旧字幕文件保留但不得作为当前交付", async () => {
  const f = await fixture(); await tickAssemblyRender();
  assert(generateAssemblySubtitles(f.id, f.renderId).ok);
  assert(queueAssemblySubtitleRender(f.id).ok);
  assert.equal((await tickAssemblySubtitleRender()).status, "succeeded");
  assert.equal(getAssemblySubtitleTrack(f.id)?.files.video, true);
  const output = getAssemblyRender(f.renderId)!.outputPath!;
  const s = statSync(output); utimesSync(output, s.atime, new Date(s.mtimeMs + 2000));
  assert.equal(getAssemblySubtitleTrack(f.id)?.files.video, false);
});

test("片尾排队后改画幅必须作废旧任务，重排后成功；同路径参考图更新使产物过期", async () => {
  const f = await fixture(); await tickAssemblyRender();
  const next = createEpisode({ dramaId: f.drama.id, code: "E02", title: "下集" });
  const shot = createShot({ episodeId: next.id, code: "SH001", title: "下集镜头" });
  const path = join(directory, `${shot.id}.png`);
  await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-i", video, "-frames:v", "1", path], { timeoutMs: 30_000 });
  const image = createShotAsset({ dramaId: f.drama.id, shotId: shot.id, kind: "image", mime: "image/png", path,
    bytes: statSync(path).size, width: 120, height: 160, sha256: "fixture-image" });
  assert(selectAsset(shot.id, image.id));
  assert(queueRecapRender(f.episode.id, "preview", { beatMs: 200, coverMs: 0 }).ok);
  run("UPDATE assemblies SET canvas_width=144 WHERE id=?", f.id);
  assert.equal((await tickRecapRender()).status, "failed");
  assert(queueRecapRender(f.episode.id, "preview").ok);
  assert.equal((await tickRecapRender()).status, "succeeded");
  assert.equal(getRecapSegment(f.episode.id, "preview")?.exists, true);
  const s = statSync(path); utimesSync(path, s.atime, new Date(s.mtimeMs + 2000));
  assert.equal(getRecapSegment(f.episode.id, "preview")?.stale, true);
});

test("无关分镜、标题、进度及字幕专用配置不改变母版输入版本", async () => {
  const f = await fixture();
  const version = assemblyRenderInputVersion(f.id);
  createShot({ episodeId: f.episode.id, code: "SH099", title: "不在剪辑中的镜头" });
  run("UPDATE assemblies SET title='只改标题',include_bgm=1,bgm_volume_db=-12 WHERE id=?", f.id);
  run("UPDATE shots SET title='镜头标题变化' WHERE id=?", f.shot.id);
  assert.equal(assemblyRenderInputVersion(f.id), version);
  await tickAssemblyRender();
  assert.equal(getAssemblyRender(f.renderId)?.status, "succeeded");
});

test("历史母版无完整输入回执时不能伪造当前签名，但旧文件及状态不被读取操作修改", async () => {
  const f = await fixture(); await tickAssemblyRender();
  run("UPDATE assembly_renders SET source_input_version='' WHERE id=?", f.renderId);
  const before = get("SELECT * FROM assembly_renders WHERE id=?", f.renderId);
  assert.equal(generateAssemblySubtitles(f.id, f.renderId).ok, false);
  assert.deepEqual(get("SELECT * FROM assembly_renders WHERE id=?", f.renderId), before);
});

test("母版在途修改帧率，旧执行不能写成功或覆盖新版总装状态", async () => {
  const f = await fixture();
  const execution = tickAssemblyRender();
  const deadline = Date.now() + 10_000;
  while (getAssemblyRender(f.renderId)?.status !== "running" && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(getAssemblyRender(f.renderId)?.status, "running");
  run("UPDATE assemblies SET fps=18,status='draft' WHERE id=?", f.id);
  assert.equal((await execution).status, "failed");
  assert.equal(get<{ status: string }>("SELECT status FROM assemblies WHERE id=?", f.id)?.status, "draft");
});

test("字幕在途原母版文件版本变化，不得写成成功；重新排队才绑定新版本", async () => {
  const f = await fixture(); await tickAssemblyRender();
  assert(generateAssemblySubtitles(f.id, f.renderId).ok);
  assert(queueAssemblySubtitleRender(f.id).ok);
  const execution = tickAssemblySubtitleRender();
  const deadline = Date.now() + 10_000;
  while (getAssemblySubtitleTrack(f.id)?.status !== "running" && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(getAssemblySubtitleTrack(f.id)?.status, "running");
  const path = getAssemblyRender(f.renderId)!.outputPath!;
  const s = statSync(path); utimesSync(path, s.atime, new Date(s.mtimeMs + 2000));
  assert.equal((await execution).status, "failed");
  assert.equal(getAssemblySubtitleTrack(f.id)?.files.video, false);
  assert(queueAssemblySubtitleRender(f.id).ok);
  assert.equal((await tickAssemblySubtitleRender()).status, "succeeded");
});

test("交付前预告原图更新，自动重做预告与字幕后完成，母版复用且没有模型生成", async () => {
  const f = await fixture(); await tickAssemblyRender();
  const next = createEpisode({ dramaId: f.drama.id, code: "E02", title: "新版预告" });
  const shot = createShot({ episodeId: next.id, code: "SH001", title: "下一集" });
  const path = join(directory, `${shot.id}.png`);
  await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-i", video, "-frames:v", "1", path], { timeoutMs: 30_000 });
  const image = createShotAsset({ dramaId: f.drama.id, shotId: shot.id, kind: "image", mime: "image/png", path,
    bytes: statSync(path).size, width: 120, height: 160, sha256: "fixture-image" });
  assert(selectAsset(shot.id, image.id));
  assert(queueRecapRender(f.episode.id, "preview", { beatMs: 200, coverMs: 0 }).ok);
  assert.equal((await tickRecapRender()).status, "succeeded");
  run("UPDATE assemblies SET include_preview=1 WHERE id=?", f.id);
  const generated = generateAssemblySubtitles(f.id, f.renderId); assert(generated.ok);
  assert(queueAssemblySubtitleRender(f.id).ok);
  assert.equal((await tickAssemblySubtitleRender()).status, "succeeded", getAssemblySubtitleTrack(f.id)?.error?.message);
  startEpisodePipeline(f.episode.id, { executionMode: "end-to-end", includeRecap: false, includePreview: true,
    includeBgm: false, includeCharacterLabels: false });
  const row = () => get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", f.episode.id)!;
  run("UPDATE episode_pipelines SET status='running',stage='delivery-qc',state_json=? WHERE id=?",
    toJson({ assemblyId: f.id, masterRenderId: f.renderId, subtitleTrackId: generated.track.id }), row().id);
  const runId = row().run_id;
  const s = statSync(path); utimesSync(path, s.atime, new Date(s.mtimeMs + 2000));
  async function step() {
    await tickEpisodePipelines("http://fixture.invalid");
    const deadline = Date.now() + 15_000;
    while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active) && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 5));
    assert(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active));
  }
  await step();
  assert.equal(row().status, "running", row().error_json);
  assert.equal(getRecapSegment(f.episode.id, "preview")?.status, "queued");
  for (let n = 0; n < 10 && row().status !== "completed"; n++) {
    await tickRecapRender(); await step(); await tickAssemblySubtitleRender();
    assert.notEqual(row().status, "attention", row().error_json);
  }
  assert.equal(row().status, "completed"); assert.equal(row().run_id, runId);
  assert.equal(getAssemblySubtitleTrack(f.id)?.files.video, true);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assembly_renders WHERE assembly_id=?", f.id)?.n, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")?.n, 0);
});
