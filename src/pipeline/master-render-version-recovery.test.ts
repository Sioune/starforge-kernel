import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
const directory = mkdtempSync(join(tmpdir(), "starforge-master-version-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { createAssemblyFromEpisode, getAssemblyRender, queueAssemblyRender, tickAssemblyRender, runQc } = await import("../assembly/assembly.ts");
const { generateAssemblySubtitles, tickAssemblySubtitleRender, getAssemblySubtitleTrack } = await import("../assembly/subtitles.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { startEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("./episode-pipeline.ts");
seedProfilesIfEmpty();
const video = join(directory, "original.mp4");
before(async () => {
  await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i",
    "color=c=blue:s=120x160:r=12:d=2", "-c:v", "libx264", "-an", video], { timeoutMs: 30_000 });
});
async function step() {
  await tickEpisodePipelines("http://fixture.invalid");
  const deadline = Date.now() + 20_000;
  while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active));
}
afterEach(async () => { run("UPDATE episode_pipelines SET status='paused' WHERE status='running'"); await step(); });
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
async function fixture(stage: string) {
  const drama = createDrama({ title: `母版换版${stage}`, enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E03", title: "原检查点" });
  const shot = createShot({ episodeId: episode.id, code: "SH003", title: "新剪辑", durationMs: 2000,
    specJson: toJson({ dialogue: [{ speaker: "角色", line: "测试字幕", startSec: 0.2, endSec: 1 }] }) });
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path: video,
    bytes: statSync(video).size, width: 120, height: 160, durationMs: 2000, sha256: `fixture-${shot.id}` });
  assert(selectAsset(shot.id, asset.id));
  const created = await createAssemblyFromEpisode(episode.id); assert(created.ok);
  run("UPDATE assemblies SET canvas_width=120,canvas_height=160,fps=12 WHERE id=?", created.assembly.id);
  const queued = await queueAssemblyRender(created.assembly.id); assert(queued.ok);
  await tickAssemblyRender();
  const old = getAssemblyRender(queued.render.id)!; assert.equal(old.status, "succeeded");
  const subtitles = generateAssemblySubtitles(created.assembly.id, old.id); assert(subtitles.ok);
  const assembly = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", created.assembly.id)!;
  const revised = JSON.parse(assembly.edl_json); revised.clips[0].sourceOutMs = 1600;
  run("UPDATE assemblies SET edl_json=?,status='draft',qc_json='{}' WHERE id=?", toJson(revised), created.assembly.id);
  assert((await runQc(created.assembly.id))?.ok);
  startEpisodePipeline(episode.id, { executionMode: "end-to-end", includeRecap: false, includePreview: false,
    includeBgm: false, includeCharacterLabels: false });
  const row = () => get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const state = { assemblyId: created.assembly.id, masterRenderId: old.id, subtitleTrackId: subtitles.track.id };
  run("UPDATE episode_pipelines SET status='running',stage=?,state_json=? WHERE id=?", stage, toJson(state), row().id);
  const hash = createHash("sha256").update(toJson(revised)).digest("hex");
  return { episode, assemblyId: created.assembly.id, old, row, hash };
}
test("原母版完成后剪辑换版，render-master 不跳过新版渲染，重复 tick 只接回同一新任务", async () => {
  const f = await fixture("render-master"), runId = f.row().run_id;
  await step();
  assert.equal(f.row().stage, "render-master"); assert.equal(f.row().status, "running");
  const state = JSON.parse(f.row().state_json); assert.notEqual(state.masterRenderId, f.old.id);
  assert.equal(getAssemblyRender(state.masterRenderId)?.sourceEdlHash, f.hash);
  assert.equal(getAssemblyRender(f.old.id)?.status, "succeeded");
  await step(); assert.equal(JSON.parse(f.row().state_json).masterRenderId, state.masterRenderId);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assembly_renders WHERE assembly_id=?", f.assemblyId)?.n, 2);
  assert.equal(f.row().run_id, runId); assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")?.n, 0);
  for (let round = 0; round < 12 && f.row().status !== "completed"; round++) {
    await tickAssemblyRender(); await step(); await tickAssemblySubtitleRender();
    assert.notEqual(f.row().status, "attention", f.row().error_json);
  }
  assert.equal(f.row().status, "completed"); assert.equal(f.row().run_id, runId);
  const final = JSON.parse(f.row().state_json), subtitles = getAssemblySubtitleTrack(f.assemblyId)!;
  assert.equal(getAssemblyRender(final.masterRenderId)?.sourceEdlHash, f.hash);
  assert.equal(subtitles.sourceRenderId, final.masterRenderId); assert.equal(subtitles.stale, false);
  assert.equal(subtitles.status, "succeeded"); assert.equal(subtitles.files.video, true);
  assert.equal(getAssemblyRender(f.old.id)?.status, "succeeded");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assembly_renders WHERE assembly_id=?", f.assemblyId)?.n, 2);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")?.n, 0);
});
test("字幕检查点遇到旧母版自动回到新版渲染，不停在 SUBTITLE_GENERATE_BLOCKED", async () => {
  const f = await fixture("generate-subtitles"), runId = f.row().run_id;
  await step();
  assert.equal(f.row().status, "running"); assert.equal(f.row().stage, "render-master");
  assert.equal(f.row().run_id, runId); assert.equal(f.row().error_json, null);
  assert.equal(getAssemblyRender(f.old.id)?.status, "succeeded");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")?.n, 0);
});
test("字幕烧录和交付终检检查点均拒绝旧母版，接回当前渲染而不假报 completed", async () => {
  for (const stage of ["render-subtitles", "delivery-qc"]) {
    const f = await fixture(stage), runId = f.row().run_id;
    await step();
    assert.equal(f.row().status, "running"); assert.equal(f.row().stage, "render-master");
    assert.equal(JSON.parse(f.row().state_json).subtitleTrackId, undefined);
    assert.equal(f.row().run_id, runId); assert.equal(getAssemblyRender(f.old.id)?.status, "succeeded");
    run("UPDATE episode_pipelines SET status='paused' WHERE id=?", f.row().id);
  }
});
test("在途旧母版先等待原执行结束，换版不重叠排队也不误耗失败重试次数", async () => {
  const f = await fixture("render-master");
  run("UPDATE assembly_renders SET status='running' WHERE id=?", f.old.id);
  await step();
  assert.equal(f.row().status, "running"); assert.equal(f.row().stage, "render-master");
  assert.equal(JSON.parse(f.row().state_json).masterRenderId, f.old.id);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assembly_renders WHERE assembly_id=?", f.assemblyId)?.n, 1);
  run("UPDATE assembly_renders SET status='failed' WHERE id=?", f.old.id);
  await step();
  assert.notEqual(JSON.parse(f.row().state_json).masterRenderId, f.old.id);
  assert.equal(JSON.parse(f.row().state_json).renderAttempts["render-master"], 0);
});
test("人工暂停或取消的旧母版不得因剪辑换版被自动替换复活", async () => {
  for (const status of ["paused", "cancelled"]) {
    const f = await fixture("render-master");
    run("UPDATE assembly_renders SET status=? WHERE id=?", status, f.old.id);
    await step();
    assert.equal(f.row().status, "attention");
    assert.equal(JSON.parse(f.row().error_json).code, "MEDIA_QUEUE_OWNER_BLOCKED");
    assert.equal(getAssemblyRender(f.old.id)?.status, status);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assembly_renders WHERE assembly_id=?", f.assemblyId)?.n, 1);
  }
});
test("剪辑换版不能绕过已暂停或取消的字幕任务，四个后期检查点均保留原状态", async () => {
  for (const stage of ["render-master", "generate-subtitles", "render-subtitles", "delivery-qc"]) {
    for (const status of ["paused", "cancelled"]) {
      const f = await fixture(stage), trackId = JSON.parse(f.row().state_json).subtitleTrackId;
      run("UPDATE assembly_subtitle_tracks SET status=? WHERE id=?", status, trackId);
      await step();
      assert.equal(f.row().status, "attention");
      assert.equal(JSON.parse(f.row().error_json).code, "MEDIA_QUEUE_OWNER_BLOCKED");
      assert.equal(get<{ status: string }>("SELECT status FROM assembly_subtitle_tracks WHERE id=?", trackId)?.status, status);
      assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assembly_renders WHERE assembly_id=?", f.assemblyId)?.n, 1);
    }
  }
});
test("旧字幕在途而输入已换版时不覆盖字幕轨，等待原任务终态再重建母版", async () => {
  const f = await fixture("generate-subtitles"), trackId = JSON.parse(f.row().state_json).subtitleTrackId;
  run("UPDATE assembly_subtitle_tracks SET status='running' WHERE id=?", trackId);
  await step();
  assert.equal(f.row().status, "running"); assert.equal(f.row().stage, "generate-subtitles");
  assert.equal(JSON.parse(f.row().state_json).subtitleTrackId, trackId);
  assert.equal(get<{ status: string }>("SELECT status FROM assembly_subtitle_tracks WHERE id=?", trackId)?.status, "running");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assembly_renders WHERE assembly_id=?", f.assemblyId)?.n, 1);
  run("UPDATE assembly_subtitle_tracks SET status='failed' WHERE id=?", trackId);
  await step(); assert.equal(f.row().stage, "render-master");
});
