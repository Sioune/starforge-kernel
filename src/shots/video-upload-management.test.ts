import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-video-upload-removal-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { db, get, run, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getAsset, listAssets, selectAsset,
  selectedAssets, hasSelectedAsset, addShotReference } = await import("../domain.ts");
const { isExternalUploadedVideo, removeExternalUploadedVideo } = await import("./video-upload-management.ts");
const { queueManualVideoEdit } = await import("./manual-video-edit.ts");
const { api } = await import("../api.ts");
const { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE } = await import("../system-tools.ts");

after(() => {
  db.close();
  assert.ok(resolve(testDataDir).startsWith(resolve(tmpdir()) + sep));
  assert.ok(basename(testDataDir).startsWith("starforge-video-upload-removal-"));
  rmSync(testDataDir, { recursive: true, force: true });
});

function fixture() {
  const drama = createDrama({ title: "外部回传删除隔离验证" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "测试", sourceScript: "" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "测试镜", durationMs: 2000 });
  const other = createShot({ episodeId: episode.id, code: "SH002", title: "另一镜", durationMs: 2000 });
  const video = (kind = "video") => {
    const path = join(testDataDir, `${newId("fixture")}.mp4`);
    writeFileSync(path, "isolated-media-placeholder");
    return createShotAsset({ dramaId: drama.id, shotId: shot.id, kind, mime: "video/mp4", path,
      bytes: 26, width: 320, height: 240, durationMs: 2000, sha256: newId("hash") });
  };
  return { drama, episode, shot, other, video };
}

function seedJob(dramaId: string, shotId: string) {
  const id = newId("job");
  run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES (?,?,'video','isolated-fixture','{}','shot',?,'{}','succeeded',?)`, id, dramaId, shotId, nowIso());
  return id;
}

test("旧外部上传也可删除：隐藏候选、清除优选、保留文件、撤销该视频驳回且不替选/创建任务", async () => {
  const { shot, video } = fixture();
  const upload = video();
  const alternative = video();
  const image = video("image");
  selectAsset(shot.id, upload.id);
  const rejection = newId("rej");
  run("INSERT INTO asset_rejections (id,target_type,target_id,asset_id,reason,created_at) VALUES (?,'shot',?,?,?,?)",
    rejection, shot.id, upload.id, "误上传", nowIso());
  const otherRejection = newId("rej");
  run("INSERT INTO asset_rejections (id,target_type,target_id,asset_id,reason,created_at) VALUES (?,'shot',?,?,?,?)",
    otherRejection, shot.id, image.id, "保留问题", nowIso());
  const jobs = get<{ count: number }>("SELECT count(*) count FROM jobs")!.count;
  assert.equal(isExternalUploadedVideo(upload), true);
  const before = await api.request(`/shots/${shot.id}`);
  assert.equal((await before.json() as { assets: { id: string; externalUpload: boolean }[] }).assets
    .find((asset) => asset.id === upload.id)?.externalUpload, true);
  const response = await api.request(`/shots/${shot.id}/video-uploads/${upload.id}`, { method: "DELETE" });
  assert.equal(response.status, 200);
  const body = await response.json() as { removed: { wasSelected: boolean; filePreserved: boolean } };
  assert.equal(body.removed.wasSelected, true);
  assert.equal(body.removed.filePreserved, true);
  assert.equal(getAsset(upload.id)?.shotId, null);
  assert.equal(getAsset(upload.id)?.selected, false);
  assert.ok(existsSync(upload.path));
  assert.equal(getAsset(alternative.id)?.selected, false);
  assert.equal(hasSelectedAsset(shot.id, "video"), false);
  assert.equal(selectedAssets(shot.id, "video"), undefined);
  assert.ok(!listAssets(shot.id).some((asset) => asset.id === upload.id));
  const assets = await (await api.request(`/shots/${shot.id}/assets`)).json() as { assets: { id: string }[] };
  assert.ok(!assets.assets.some((asset) => asset.id === upload.id));
  assert.equal((await api.request(`/shots/${shot.id}/assets/${upload.id}/select`, { method: "POST" })).status, 404);
  await assert.rejects(() => queueManualVideoEdit(shot.id, [{ assetId: upload.id, startMs: 0, endMs: 500 }]), /不属于当前分镜/);
  assert.equal(get<{ resolved: number }>("SELECT resolved FROM asset_rejections WHERE id=?", rejection)?.resolved, 1);
  assert.equal(get<{ resolved: number }>("SELECT resolved FROM asset_rejections WHERE id=?", otherRejection)?.resolved, 0);
  assert.equal(get<{ count: number }>("SELECT count(*) count FROM jobs")!.count, jobs);
});

test("拒绝跨镜/跨项目删除，重复请求幂等，生成视频/图片/人工精剪成果不可误删", async () => {
  const { drama, shot, other, video } = fixture();
  const upload = video();
  assert.equal((await api.request(`/shots/${other.id}/video-uploads/${upload.id}`, { method: "DELETE" })).status, 404);
  const foreign = fixture();
  assert.equal((await api.request(`/shots/${foreign.shot.id}/video-uploads/${upload.id}`, { method: "DELETE" })).status, 404);
  assert.equal(getAsset(upload.id)?.shotId, shot.id);
  removeExternalUploadedVideo(shot.id, upload.id);
  assert.equal(removeExternalUploadedVideo(shot.id, upload.id).duplicate, true);
  assert.throws(() => removeExternalUploadedVideo(other.id, upload.id), /找不到本镜/);
  const generated = video();
  run("UPDATE assets SET job_id=? WHERE id=?", seedJob(drama.id, shot.id), generated.id);
  const manual = video();
  run(`INSERT INTO shot_video_edits (id,shot_id,status,output_asset_id,created_at,updated_at)
    VALUES (?,?,'succeeded',?,?,?)`, newId("edit"), shot.id, manual.id, nowIso(), nowIso());
  for (const asset of [generated, video("image"), manual]) {
    assert.equal(isExternalUploadedVideo(getAsset(asset.id)!), false);
    const response = await api.request(`/shots/${shot.id}/video-uploads/${asset.id}`, { method: "DELETE" });
    assert.equal(response.status, 409);
    assert.equal(getAsset(asset.id)?.shotId, shot.id);
    assert.ok(existsSync(asset.path));
  }
});

test("在途精剪和参考挂载阻止删除；历史精剪保留源文件，可删除候选", async () => {
  const { shot, video } = fixture();
  const upload = video();
  const edit = await queueManualVideoEdit(shot.id, [{ assetId: upload.id, startMs: 0, endMs: 500 }]);
  for (const status of ["queued", "running"]) {
    run("UPDATE shot_video_edits SET status=? WHERE id=?", status, edit.id);
    assert.throws(() => removeExternalUploadedVideo(shot.id, upload.id), /人工精剪/);
    assert.equal(getAsset(upload.id)?.shotId, shot.id);
  }
  run("UPDATE shot_video_edits SET status='succeeded' WHERE id=?", edit.id);
  const reference = addShotReference({ shotId: shot.id, assetId: upload.id, role: "reference" })!;
  assert.throws(() => removeExternalUploadedVideo(shot.id, upload.id), /参考素材/);
  run("DELETE FROM shot_references WHERE id=?", reference.id);
  removeExternalUploadedVideo(shot.id, upload.id);
  assert.ok(existsSync(upload.path));
  assert.ok(get("SELECT id FROM shot_video_edits WHERE id=?", edit.id));
});

test("总装在途保护；历史总装与成片不改动，删除结果明确提示重新同步", () => {
  const { episode, shot, video } = fixture();
  const upload = video();
  const assemblyId = newId("asm");
  const edl = JSON.stringify({ version: 1, clips: [{ shotId: shot.id, assetId: upload.id }] });
  run("INSERT INTO assemblies (id,episode_id,title,edl_json,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    assemblyId, episode.id, "验证", edl, nowIso(), nowIso());
  const renderId = newId("render");
  run("INSERT INTO assembly_renders (id,assembly_id,status,created_at) VALUES (?,?,'queued',?)", renderId, assemblyId, nowIso());
  for (const status of ["queued", "running"]) {
    run("UPDATE assembly_renders SET status=? WHERE id=?", status, renderId);
    assert.throws(() => removeExternalUploadedVideo(shot.id, upload.id), /总装渲染/);
  }
  run("UPDATE assembly_renders SET status='succeeded' WHERE id=?", renderId);
  assert.equal(removeExternalUploadedVideo(shot.id, upload.id).assemblyAffected, true);
  assert.equal(get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", assemblyId)?.edl_json, edl);
  assert.ok(getAsset(upload.id) && existsSync(upload.path));
});

test("删除优选暂停运行流水线但保留检查点/在途任务；删除非优选或已暂停流程不改变进程", () => {
  const { drama, episode, shot, video } = fixture();
  const upload = video();
  const candidate = video();
  selectAsset(shot.id, upload.id);
  const pipelineId = newId("pipe");
  const jobId = seedJob(drama.id, shot.id);
  run(`INSERT INTO episode_pipelines (id,episode_id,status,stage,state_json,active_job_id,created_at,updated_at)
    VALUES (?,?,'running','generate-videos','{"checkpoint":4}',?,?,?)`, pipelineId, episode.id, jobId, nowIso(), nowIso());
  assert.equal(removeExternalUploadedVideo(shot.id, candidate.id).pipelinePaused, false);
  assert.equal(get<{ status: string }>("SELECT status FROM episode_pipelines WHERE id=?", pipelineId)?.status, "running");
  assert.equal(removeExternalUploadedVideo(shot.id, upload.id).pipelinePaused, true);
  const paused = get<{ status: string; stage: string; state_json: string; active_job_id: string }>(
    "SELECT * FROM episode_pipelines WHERE id=?", pipelineId)!;
  assert.equal(paused.status, "paused");
  assert.equal(paused.stage, "generate-videos");
  assert.equal(paused.state_json, '{"checkpoint":4}');
  assert.equal(paused.active_job_id, jobId);
  for (const status of ["paused", "attention", "completed"]) {
    run("UPDATE episode_pipelines SET status=? WHERE id=?", status, pipelineId);
    const next = video();
    selectAsset(shot.id, next.id);
    assert.equal(removeExternalUploadedVideo(shot.id, next.id).pipelinePaused, false);
    assert.equal(get<{ status: string }>("SELECT status FROM episode_pipelines WHERE id=?", pipelineId)?.status, status);
  }
});

const mediaToolsAvailable = [FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE]
  .every((executable) => spawnSync(executable, ["-version"], { windowsHide: true }).status === 0);
test("真实上传→删除→再次上传同一视频会创建有效新候选，不命中已删除记录", { skip: !mediaToolsAvailable }, async () => {
  const { shot } = fixture();
  const source = join(testDataDir, "upload-roundtrip.mp4");
  const result = spawnSync(FFMPEG_EXECUTABLE, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
    "color=c=blue:s=320x240:r=24", "-t", "1", "-c:v", "libx264", source],
  { windowsHide: true, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  const upload = async () => {
    const form = new FormData();
    form.set("file", new File([readFileSync(source)], "source.mp4", { type: "video/mp4" }));
    const response = await api.request(`/shots/${shot.id}/video-uploads`, { method: "POST", body: form });
    assert.equal(response.status, 201);
    return await response.json() as { asset: { id: string; path: string }; duplicate: boolean };
  };
  const first = await upload();
  removeExternalUploadedVideo(shot.id, first.asset.id);
  const second = await upload();
  assert.notEqual(second.asset.id, first.asset.id);
  assert.equal(second.duplicate, false);
  assert.ok(existsSync(source) && existsSync(first.asset.path) && existsSync(second.asset.path));
  assert.equal(listAssets(shot.id).filter((asset) => asset.kind === "video").length, 1);
});
