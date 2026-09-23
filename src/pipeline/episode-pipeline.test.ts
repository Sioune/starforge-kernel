import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-pipeline-mode-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { db, run, toJson } = await import("../db.ts");
const { getEpisodePipeline, resumeEpisodePipeline, startAssemblyAutomation, startEpisodePipeline } = await import("./episode-pipeline.ts");

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

function fixture(title: string) {
  const drama = createDrama({
    title,
    enginePreferences: { automationMode: "deepseek", "kernel.engine.pipeline.text": "text-deepseek" },
  });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "测试集", sourceScript: "角色甲进入房间。" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "进入房间", durationMs: 10_000 });
  return { drama, episode, shot };
}

test("高品质流水线保存关键帧分段策略", () => {
  const { episode } = fixture("分段模式测试");
  const pipeline = startEpisodePipeline(episode.id, { executionMode: "keyframe-gated" });
  assert.equal(pipeline?.config.executionMode, "keyframe-gated");
  assert.equal(pipeline?.config.runScope, "production");
});

test("关键帧质量闸门要求每镜人工优选后才能继续", () => {
  const { drama, episode, shot } = fixture("关键帧闸门测试");
  startEpisodePipeline(episode.id, { executionMode: "keyframe-gated" });
  const config = getEpisodePipeline(episode.id)!.config;
  run(
    "UPDATE episode_pipelines SET status='paused',stage='keyframe-review',config_json=?,state_json=? WHERE episode_id=?",
    toJson(config), toJson({ completionTarget: "keyframes" }), episode.id,
  );
  assert.throws(() => resumeEpisodePipeline(episode.id), /没有人工优选关键帧/);

  const imagePath = join(testDataDir, "keyframe.png");
  writeFileSync(imagePath, "image");
  const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path: imagePath, bytes: 5, sha256: "image" });
  selectAsset(shot.id, image.id);
  const resumed = resumeEpisodePipeline(episode.id);
  assert.equal(resumed?.status, "running");
  assert.notEqual(resumed?.stage, "keyframe-review");
});

test("独立总装按最新优选视频反复启动，并锁定为 assembly scope", () => {
  const { drama, episode, shot } = fixture("可重复总装测试");
  const videoPath = join(testDataDir, "shot.mp4");
  writeFileSync(videoPath, "video");
  const video = createShotAsset({
    dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path: videoPath,
    bytes: 5, durationMs: 10_000, sha256: "video",
  });
  selectAsset(shot.id, video.id);

  const pipeline = startAssemblyAutomation(episode.id);
  assert.equal(pipeline?.stage, "create-assembly");
  assert.equal(pipeline?.config.runScope, "assembly");
  assert.equal(pipeline?.config.includeRecap, true);
  assert.equal(pipeline?.config.includePreview, true);
  assert.equal(pipeline?.config.includeBgm, true);
  assert.equal(pipeline?.config.includeCharacterLabels, true);
  assert.throws(() => startAssemblyAutomation(episode.id), /仍有自动化在运行/);
});
