import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-manual-video-edit-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { db, run } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getAsset, listAssets, selectAsset } = await import("../domain.ts");
const { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE } = await import("../system-tools.ts");
const {
  getManualVideoEdit, listManualVideoEdits, queueManualVideoEdit, recoverInterruptedManualVideoEdits, tickManualVideoEdits,
} = await import("./manual-video-edit.ts");
const { api } = await import("../api.ts");

after(() => {
  db.close();
  assert.ok(resolve(testDataDir).startsWith(resolve(tmpdir()) + sep));
  assert.ok(basename(testDataDir).startsWith("starforge-manual-video-edit-"));
  rmSync(testDataDir, { recursive: true, force: true });
});

test("人工精剪只接受本镜视频，并阻止重复在途提交", async () => {
  const drama = createDrama({ title: "人工精剪验证" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "验证集", sourceScript: "" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "首镜", durationMs: 2000 });
  const other = createShot({ episodeId: episode.id, code: "SH002", title: "次镜", durationMs: 2000 });
  const path = join(testDataDir, "placeholder.mp4");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(path, "video-placeholder");
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
    path, bytes: 17, width: 320, height: 240, durationMs: 2000, sha256: "source-1" });
  await assert.rejects(queueManualVideoEdit(other.id, [{ assetId: asset.id, startMs: 0, endMs: 1000 }]), /不属于当前分镜/);
  await assert.rejects(queueManualVideoEdit(shot.id, [{ assetId: asset.id, startMs: 1000, endMs: 1000 }]), /至少保留/);
  const edit = await queueManualVideoEdit(shot.id, [{ assetId: asset.id, startMs: 100, endMs: 900 }]);
  assert.equal(edit.status, "queued");
  await assert.rejects(queueManualVideoEdit(shot.id, [{ assetId: asset.id, startMs: 0, endMs: 1000 }]), /已有精剪/);
  const response = await api.request(`/shots/${shot.id}/manual-video-edits/${edit.id}`);
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { edit: { id: string } }).edit.id, edit.id);
  run("UPDATE shot_video_edits SET status='running' WHERE id=?", edit.id);
  assert.equal(recoverInterruptedManualVideoEdits(), 1);
  assert.equal(getManualVideoEdit(edit.id)?.status, "queued");
  run("UPDATE shot_video_edits SET status='failed' WHERE id=?", edit.id);
});

const ffmpegAvailable = spawnSync(FFMPEG_EXECUTABLE, ["-version"], { windowsHide: true }).status === 0
  && spawnSync(FFPROBE_EXECUTABLE, ["-version"], { windowsHide: true }).status === 0;

test("多条候选按人工区间合成，兼容无声与异画幅，结果不自动优选", { skip: !ffmpegAvailable }, async () => {
  const drama = createDrama({ title: "精剪落档验证" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "合成集", sourceScript: "" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "测试镜", durationMs: 5000 });
  const soundPath = join(testDataDir, "source-sound.mp4");
  const silentPath = join(testDataDir, "source-silent.mp4");
  const sound = spawnSync(FFMPEG_EXECUTABLE, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=320x240:r=30",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "2", "-c:v", "libx264", "-c:a", "aac", "-shortest", soundPath],
  { windowsHide: true, encoding: "utf8", timeout: 30_000 });
  assert.equal(sound.status, 0, sound.stderr);
  const silent = spawnSync(FFMPEG_EXECUTABLE, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=240x320:r=30",
    "-t", "2", "-c:v", "libx264", silentPath],
  { windowsHide: true, encoding: "utf8", timeout: 30_000 });
  assert.equal(silent.status, 0, silent.stderr);
  const first = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
    path: soundPath, bytes: statSync(soundPath).size, width: 320, height: 240, durationMs: 2000, sha256: "red" });
  const second = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
    path: silentPath, bytes: statSync(silentPath).size, width: 240, height: 320, durationMs: 2000, sha256: "blue" });
  const plan = [
    { assetId: first.id, startMs: 200, endMs: 900 },
    { assetId: second.id, startMs: 300, endMs: 1100 },
    { assetId: first.id, startMs: 1000, endMs: 1600 },
  ];
  const edit = await queueManualVideoEdit(shot.id, plan);
  assert.equal(await tickManualVideoEdits(), true);
  const done = getManualVideoEdit(edit.id)!;
  assert.equal(done.status, "succeeded", done.errorText);
  assert.deepEqual(done.segments, plan);
  const output = getAsset(done.outputAssetId)!;
  assert.equal(output.kind, "video");
  assert.equal(output.selected, false);
  assert.equal(output.shotId, shot.id);
  assert.equal(output.width, 320);
  assert.equal(output.height, 240);
  assert.ok(output.durationMs && Math.abs(output.durationMs - 2100) < 500, `实际时长 ${output.durationMs}`);
  assert.ok(existsSync(output.path));
  assert.ok(existsSync(soundPath) && existsSync(silentPath));
  assert.equal(listAssets(shot.id).filter((asset) => asset.kind === "video").length, 3);
  assert.equal(listManualVideoEdits(shot.id)[0]?.id, edit.id);
  const shotResponse = await api.request(`/shots/${shot.id}`);
  const shotBody = await shotResponse.json() as { assets: { id: string; manualEditId: string | null }[] };
  assert.equal(shotBody.assets.find((asset) => asset.id === output.id)?.manualEditId, edit.id);
  assert.equal(selectAsset(shot.id, output.id), true);
  assert.equal(getAsset(output.id)?.selected, true);
});
