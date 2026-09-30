import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
const directory = mkdtempSync(join(tmpdir(), "starforge-delivery-closure-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, all, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { createAssemblyFromEpisode, queueAssemblyRender, tickAssemblyRender, getAssemblyRender, runQc } = await import("../assembly/assembly.ts");
const { generateAssemblySubtitles, queueAssemblySubtitleRender, tickAssemblySubtitleRender, getAssemblySubtitleTrack } = await import("../assembly/subtitles.ts");
const { startEpisodePipeline, tickEpisodePipelines, getEpisodePipeline } = await import("./episode-pipeline.ts");
const { reconcileDeliveredShotCheckpoints } = await import("./delivery-checkpoint-closure.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
seedProfilesIfEmpty();
const video = join(directory, "original.mp4");
before(async () => {
  await tickEpisodePipelines("http://fixture.invalid"); // Initialize the real child table before creating any work.
  await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i",
    "color=c=blue:s=120x160:r=12:d=1", "-c:v", "libx264", "-an", video], { timeoutMs: 30_000 });
});
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
async function fixture() {
  const drama = createDrama({ title: "交付后的真实子镜收尾" });
  const episode = createEpisode({ dramaId: drama.id, code: "E04", title: "旧检查点" });
  const shot = createShot({ episodeId: episode.id, code: "SH008", title: "末镜", durationMs: 1000,
    specJson: toJson({ dialogue: [{ speaker: "角色", line: "测试字幕", startSec: .1, endSec: .8 }] }) });
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path: video,
    bytes: statSync(video).size, width: 120, height: 160, durationMs: 1000, sha256: `fixture-${shot.id}` });
  assert(selectAsset(shot.id, asset.id));
  const assembly = await createAssemblyFromEpisode(episode.id); assert(assembly.ok);
  run("UPDATE assemblies SET canvas_width=120,canvas_height=160,fps=12 WHERE id=?", assembly.assembly.id);
  assert((await runQc(assembly.assembly.id))?.ok);
  const queued = await queueAssemblyRender(assembly.assembly.id); assert(queued.ok);
  await tickAssemblyRender(); assert.equal(getAssemblyRender(queued.render.id)?.status, "succeeded");
  const subtitle = generateAssemblySubtitles(assembly.assembly.id, queued.render.id); assert(subtitle.ok);
  const subtitleQueued = queueAssemblySubtitleRender(assembly.assembly.id); assert(subtitleQueued.ok, JSON.stringify(subtitleQueued));
  await tickAssemblySubtitleRender();
  assert.equal(getAssemblySubtitleTrack(assembly.assembly.id)?.files.video, true);
  const parent = startEpisodePipeline(episode.id, { executionMode: "end-to-end" })!;
  const at = new Date().toISOString(), block = { shotId: shot.id, reason: "原关键帧房门格栅错误", category: "剧情状态" };
  const attempts = { [shot.id]: { inputSignature: "original-input", attempts: 2, lastError: "同义改写无效" } };
  const state = { shotSchedulerVersion: 1, completionTarget: "subtitled-final", assemblyId: assembly.assembly.id,
    partialCompletion: true,
    masterRenderId: queued.render.id, subtitleTrackId: subtitle.track.id,
    deliveryQc: { checkedAt: at, masterReady: true, subtitleReady: true, subtitleStale: false },
    keyframeBlocks: { [shot.id]: block }, keyframeRemediationAttempts: attempts };
  run("UPDATE episode_pipelines SET status='completed',stage='completed',state_json=?,active_job_id=NULL,finished_at=? WHERE id=?",
    toJson(state), at, parent.id);
  const childId = `child_${shot.id}`, childState = { completionTarget: "keyframes", keyframeBlocks: { [shot.id]: block },
    keyframeHardFailure: { shotId: shot.id, consecutive: 2 }, keyframeRemediationAttempts: attempts };
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,
    active_job_id,progress,message,created_at,updated_at) VALUES(?,?,?,?,?,'running','generate-videos','{}',?,NULL,.7,'旧生成中',?,?)`,
    childId, parent.id, shot.id, episode.id, parent.runId, toJson(childState), at, at);
  return { drama, episode, shot, asset, assemblyId: assembly.assembly.id, masterId: queued.render.id, subtitleId: subtitle.track.id,
    parent, childId, attempts, row: () => get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", childId)!,
    parentRow: () => get<any>("SELECT * FROM episode_pipelines WHERE id=?", parent.id)!,
    patchState: (patch: Record<string, unknown>) => run("UPDATE episode_pipelines SET state_json=? WHERE id=?",
      toJson({ ...JSON.parse(get<any>("SELECT state_json FROM episode_pipelines WHERE id=?", parent.id)!.state_json), ...patch }), parent.id) };
}
const allJobs = () => all("SELECT * FROM jobs ORDER BY id");
test("真实优选、EDL、母版与字幕匹配后收尾；保留旧阻断与次数，重复核对不写库、不生成", async () => {
  const f = await fixture(), jobs = allJobs(), originalAssembly = get<any>("SELECT * FROM assemblies WHERE id=?", f.assemblyId);
  const parentBefore = f.parentRow();
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), [f.shot.id]);
  const child = f.row(), state = JSON.parse(child.state_json), parent = f.parentRow();
  assert.equal(child.status, "completed"); assert.equal(child.stage, "create-assembly"); assert.equal(child.error_json, null);
  assert.equal(child.run_id, f.parent.runId); assert.equal(child.finished_at, parentBefore.finished_at);
  assert.deepEqual(state.keyframeRemediationAttempts, f.attempts);
  assert.equal(state.deliveryCheckpointClosure.archived.keyframeBlocks.reason, "原关键帧房门格栅错误");
  assert.equal(state.deliveryCheckpointClosure.videoAssetId, f.asset.id); assert.equal(state.keyframeHardFailure, undefined);
  assert.deepEqual(state.keyframeBlocks, {}); assert.deepEqual(JSON.parse(parent.state_json).keyframeBlocks, {});
  assert.equal(parent.status, "completed"); assert.deepEqual(JSON.parse(parent.state_json).deliveryQc, JSON.parse(parentBefore.state_json).deliveryQc);
  assert.equal(JSON.parse(parent.state_json).partialCompletion, false);
  assert.deepEqual(allJobs(), jobs); assert.deepEqual(get<any>("SELECT * FROM assemblies WHERE id=?", f.assemblyId), originalAssembly);
  assert.equal(getEpisodePipeline(f.episode.id, true)?.shotCheckpoints[0]?.status, "completed");
  const changes = get<any>("SELECT total_changes() n")!.n;
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  assert.equal(get<any>("SELECT total_changes() n")!.n, changes);
});
test("真实交付终检阶段同步子镜，无需等下一轮；未交付的父级不能据文件齐全结案", async () => {
  const f = await fixture();
  run("UPDATE episode_pipelines SET status='running',stage='delivery-qc' WHERE id=?", f.parent.id);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  await tickEpisodePipelines("http://fixture.invalid");
  const deadline = Date.now() + 5000;
  while (f.row().status === "running" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.parentRow().status, "completed"); assert.equal(f.row().status, "completed");
  assert.equal(f.row().run_id, f.parent.runId);
});
test("暂停、取消、待人工、旧运行、正在执行的子镜与父级均不被收尾复活", async () => {
  const f = await fixture();
  for (const status of ["paused", "cancelled", "attention"]) {
    run("UPDATE episode_shot_pipelines SET status=? WHERE id=?", status, f.childId);
    assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []); assert.equal(f.row().status, status);
  }
  run("UPDATE episode_shot_pipelines SET status='running',run_id='other-run' WHERE id=?", f.childId);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  run("UPDATE episode_shot_pipelines SET run_id=? WHERE id=?", f.parent.runId, f.childId);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id, id => id === f.childId), []);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id, id => id === f.parent.id), []);
  for (const status of ["paused", "cancelled", "attention"]) {
    run("UPDATE episode_pipelines SET status=? WHERE id=?", status, f.parent.id);
    assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []); assert.equal(f.row().status, "running");
  }
});
test("失联指针下仍有原任务排队或运行时不关闭；原任务行完整保留", async () => {
  const f = await fixture();
  run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES('job_closure_original',?,'video','manual','{}','shot',?,'{}','queued',?)`, f.drama.id, f.shot.id, new Date().toISOString());
  for (const status of ["queued", "running"]) {
    run("UPDATE jobs SET status=? WHERE id='job_closure_original'", status);
    const before = allJobs(); assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []); assert.deepEqual(allJobs(), before);
  }
  run("UPDATE jobs SET status='succeeded' WHERE id='job_closure_original'");
  const before = allJobs(); assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), [f.shot.id]); assert.deepEqual(allJobs(), before);
});
test("人工重新优选未同步的片段、修改剧情或新增缺片分镜时保留旧子状态", async () => {
  const f = await fixture(), originalUpdatedAt = get<any>("SELECT updated_at FROM shots WHERE id=?", f.shot.id)!.updated_at;
  const replacement = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "video", mime: "video/mp4", path: video,
    bytes: statSync(video).size, width: 120, height: 160, durationMs: 1000, sha256: "different-selection" });
  assert(selectAsset(f.shot.id, replacement.id)); assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  assert(selectAsset(f.shot.id, f.asset.id));
  run("UPDATE shots SET updated_at=? WHERE id=?", new Date(Date.now() + 10000).toISOString(), f.shot.id);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  run("UPDATE shots SET updated_at=? WHERE id=?", originalUpdatedAt, f.shot.id);
  createShot({ episodeId: f.episode.id, code: "SH009", title: "新增未交付" });
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []); assert.equal(f.row().status, "running");
});
test("同号原素材丢失、源文件换版或空文件，不用旧 completed 证明本镜已完成", async () => {
  const f = await fixture();
  run("UPDATE assets SET path=? WHERE id=?", join(directory, "missing.mp4"), f.asset.id);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  run("UPDATE assets SET path=? WHERE id=?", video, f.asset.id);
  const original = statSync(video), later = new Date(Date.now() + 10000);
  try { utimesSync(video, later, later); assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []); }
  finally { utimesSync(video, original.atime, original.mtime); }
  run("UPDATE assets SET bytes=bytes+1 WHERE id=?", f.asset.id);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
});
test("母版/字幕文件丢失或换版、QC 未过、导演必需返工未结束，均不修正 completed 子镜", async () => {
  const f = await fixture(), master = getAssemblyRender(f.masterId)!;
  run("UPDATE assembly_renders SET output_path=? WHERE id=?", join(directory, "missing-master.mp4"), f.masterId);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  run("UPDATE assembly_renders SET output_path=?,source_edl_hash='wrong-version' WHERE id=?", master.outputPath, f.masterId);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  run("UPDATE assembly_renders SET source_edl_hash=? WHERE id=?", master.sourceEdlHash, f.masterId);
  const track = get<any>("SELECT * FROM assembly_subtitle_tracks WHERE id=?", f.subtitleId)!;
  run("UPDATE assembly_subtitle_tracks SET output_path=? WHERE id=?", join(directory, "missing-subtitle.mp4"), f.subtitleId);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  run("UPDATE assembly_subtitle_tracks SET output_path=?,source_edl_hash='wrong-version' WHERE id=?", track.output_path, f.subtitleId);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  run("UPDATE assembly_subtitle_tracks SET source_edl_hash=? WHERE id=?", track.source_edl_hash, f.subtitleId);
  f.patchState({ directorWarnings: [{ status: "failed" }] }); assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  f.patchState({ directorWarnings: [], directorRegeneration: { tasks: [] } }); assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  f.patchState({ directorRegeneration: null });
  run("UPDATE assemblies SET qc_json='{}' WHERE id=?", f.assemblyId);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
});
test("已排除、已删除或跨集子镜不因整集交付而伪造生产成功", async () => {
  const f = await fixture();
  const source = JSON.parse(get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assemblyId)!.edl_json);
  const originalEdl = toJson(source), originalHash = getAssemblyRender(f.masterId)!.sourceEdlHash;
  source.excludedShotIds = [f.shot.id]; const edl = toJson(source);
  const { createHash } = await import("node:crypto"); const hash = createHash("sha256").update(edl).digest("hex");
  run("UPDATE assemblies SET edl_json=? WHERE id=?", edl, f.assemblyId);
  run("UPDATE assembly_renders SET source_edl_hash=? WHERE id=?", hash, f.masterId);
  run("UPDATE assembly_subtitle_tracks SET source_edl_hash=? WHERE id=?", hash, f.subtitleId);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  run("UPDATE assemblies SET edl_json=? WHERE id=?", originalEdl, f.assemblyId);
  run("UPDATE assembly_renders SET source_edl_hash=? WHERE id=?", originalHash, f.masterId);
  run("UPDATE assembly_subtitle_tracks SET source_edl_hash=? WHERE id=?", originalHash, f.subtitleId);
  run("UPDATE episode_shot_pipelines SET scope_shot_id='deleted-shot' WHERE id=?", f.childId);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  run("UPDATE episode_shot_pipelines SET scope_shot_id=?,episode_id='foreign-episode' WHERE id=?", f.shot.id, f.childId);
  assert.deepEqual(reconcileDeliveredShotCheckpoints(f.parent.id), []);
  assert.equal(f.row().status, "running");
});
