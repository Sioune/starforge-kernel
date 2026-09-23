import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-pipeline-mode-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { createDrama, createEpisode, createShot, createShotAsset, getShot, selectAsset } = await import("../domain.ts");
const { db, run, toJson } = await import("../db.ts");
const { listShotAssetRefs } = await import("../assets/shot-refs.ts");
const { getEpisodePipeline, keyframeAssetCoverageIssue, resumeEpisodePipeline, startAssemblyAutomation, startEpisodePipeline } = await import("./episode-pipeline.ts");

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

test("旧流水线从检查点续跑时保存用户新选择的关键帧分段模式", () => {
  const { episode } = fixture("旧流水线切换模式测试");
  startEpisodePipeline(episode.id, { executionMode: "end-to-end" });
  const legacyConfig = { ...getEpisodePipeline(episode.id)!.config };
  delete legacyConfig.executionMode;
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',config_json=? WHERE episode_id=?", toJson(legacyConfig), episode.id);
  const resumed = resumeEpisodePipeline(episode.id, { executionMode: "keyframe-gated" });
  assert.equal(resumed?.config.executionMode, "keyframe-gated");
  assert.equal(resumed?.status, "running");
});

test("关键帧生成前补挂同剧已批准的人物面部和全身资产，重复检查不产生重复引用", () => {
  const { drama, shot } = fixture("遗漏配角自动补挂测试");
  run("UPDATE shots SET prompt=? WHERE id=?", "患者和螺丝同框。", shot.id);
  for (const [index, name] of ["患者", "螺丝"].entries()) {
    for (const [typeIndex, itemType] of ["identity-face", "stage-outfit"].entries()) {
      const id = `ait_coverage_${index}_${typeIndex}`;
      const assetId = `ast_coverage_${index}_${typeIndex}`;
      const path = join(testDataDir, `${id}.png`);
      writeFileSync(path, "image");
      run(
        `INSERT INTO asset_items (id,drama_id,kind,entity_code,entity_name,item_type,uid,title,status,approved_asset_id,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, drama.id, "character", `C${index}`, name, itemType, `P-C${index}-A-${typeIndex}`, `${name}${itemType}`, "approved", assetId, new Date().toISOString(), new Date().toISOString(),
      );
      run(
        `INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`,
        assetId, drama.id, id, "image", "image/png", path, 5, assetId, 1, new Date().toISOString(),
      );
    }
  }
  run("UPDATE asset_items SET spec_json=? WHERE id=?", '{"relationship":"认识螺丝"}', "ait_coverage_0_0");
  assert.equal(keyframeAssetCoverageIssue(getShot(shot.id)!), null);
  assert.equal(listShotAssetRefs(shot.id).length, 4);
  assert.equal(keyframeAssetCoverageIssue(getShot(shot.id)!), null);
  assert.equal(listShotAssetRefs(shot.id).length, 4);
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
