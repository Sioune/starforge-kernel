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
const { hasVisibleCharacterMention } = await import("../assets/character-mentions.ts");
const { getEpisodePipeline, keyframeAssetCoverageIssue, keyframeInputSignature, keyframeQcTimeoutForRetry, resumeEpisodePipeline, retrySkippedKeyframe, startAssemblyAutomation, startEpisodePipeline, tickEpisodePipelines } = await import("./episode-pipeline.ts");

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

test("关键帧质检首次遵循组合超时，技术超时后只对同一候选递增等待预算", () => {
  assert.equal(keyframeQcTimeoutForRetry(1_200_000, 0), undefined);
  assert.equal(keyframeQcTimeoutForRetry(1_200_000, 1), 1_800_000);
  assert.equal(keyframeQcTimeoutForRetry(1_200_000, 2), 2_400_000);
  assert.equal(keyframeQcTimeoutForRetry(1_200_000, 3), 2_400_000);
});

test("自动附加质检意见不算改变生图策略，修改四格机位才算", () => {
  const { shot } = fixture("空间关系重试签名测试");
  run("UPDATE shots SET prompt=?,keyframe_prompt=?,spec_json=? WHERE id=?",
    "废船机翼托住转运艇船腹", "左上驾驶舱；右下驾驶舱透窗看接触", "{}", shot.id);
  const before = keyframeInputSignature(getShot(shot.id)!);
  run("UPDATE shots SET keyframe_prompt=?,spec_json=? WHERE id=?",
    "左上驾驶舱；右下驾驶舱透窗看接触\n【系统自动审核修正·开始】\n请画清接触\n【系统自动审核修正·结束】",
    '{"autoReview":{"keyframe-image":{"status":"fail"}}}', shot.id);
  assert.equal(keyframeInputSignature(getShot(shot.id)!), before);
  run("UPDATE shots SET keyframe_prompt=? WHERE id=?", "左上驾驶舱；右下舱外侧视，翼根和船腹接触点同框", shot.id);
  assert.notEqual(keyframeInputSignature(getShot(shot.id)!), before);
});

test("E55 旧硬门禁续跑时隔离未改输入，且不能误报关键帧阶段完成", async () => {
  const { episode, shot } = fixture("E55 状态演化隔离测试");
  run("UPDATE shots SET prompt=?,keyframe_prompt=? WHERE id=?", "通风口逐格闭合", "右下终端独占画面，通风口保持闭合", shot.id);
  startEpisodePipeline(episode.id, { executionMode: "keyframe-gated" });
  const signature = keyframeInputSignature(getShot(shot.id)!);
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',state_json=?,error_json=? WHERE episode_id=?",
    toJson({ keyframeHardFailure: { shotId: shot.id, category: "状态演化", consecutive: 2, remediationSignature: signature } }),
    toJson({ code: "KEYFRAME_REPEAT_HARD_GATE", message: "通风口未闭合" }), episode.id);
  const resumed = resumeEpisodePipeline(episode.id);
  assert.equal(resumed?.keyframeBlocks.length, 1);
  assert.equal(resumed?.keyframeBlocks[0]?.shotCode, "SH001");
  assert.equal(resumed?.keyframePhaseComplete, false);

  // 直接回到生图阶段模拟其它依赖项已经备齐；被隔离镜头不得触发付费接口。
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id<>?", episode.id);
  run("UPDATE episode_pipelines SET status='running',stage='generate-keyframes' WHERE episode_id=?", episode.id);
  await tickEpisodePipelines("http://127.0.0.1:1");
  const blocked = getEpisodePipeline(episode.id)!;
  assert.equal(blocked.status, "attention");
  assert.equal(blocked.stage, "generate-keyframes");
  assert.equal(blocked.error?.code, "KEYFRAME_REPAIR_REQUIRED");
  assert.equal(blocked.counts.keyframes, 0);

  run("UPDATE shots SET keyframe_prompt=? WHERE id=?", "右下通风口闭合且与终端同框清晰可见", shot.id);
  const changed = getEpisodePipeline(episode.id)!;
  assert.equal(changed.keyframeBlocks.length, 0);
});

test("隔离镜头不挡住其它独立镜头的生成调度", async () => {
  const { episode, shot: blockedShot } = fixture("逐镜隔离继续调度测试");
  const independent = createShot({ episodeId: episode.id, code: "SH002", title: "独立空景", prompt: "空景，灯光变化。",
    durationMs: 8_000, keyframePanels: [
      { position: "左上", role: "First", description: "空景。" },
      { position: "右上", role: "过渡1", description: "灯光变化。" },
      { position: "左下", role: "过渡2", description: "空景。" },
      { position: "右下", role: "Last", description: "空景结束。" },
    ] });
  startEpisodePipeline(episode.id, { executionMode: "keyframe-gated" });
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id<>?", episode.id);
  run("UPDATE episode_pipelines SET status='running',stage='generate-keyframes',state_json=? WHERE episode_id=?",
    toJson({ keyframeBlocks: { [blockedShot.id]: { shotId: blockedShot.id, shotCode: blockedShot.code,
      category: "状态演化", reason: "固定机位尚未调整", inputSignature: keyframeInputSignature(getShot(blockedShot.id)!),
      blockedAt: "2026-01-01T00:00:00.000Z" } } }), episode.id);
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = async (input) => {
    requested.push(String(input));
    return new Response(JSON.stringify({ job: { id: "job_mock_independent" } }),
      { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await tickEpisodePipelines("http://127.0.0.1:1");
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(requested.length, 1);
  assert.match(requested[0]!, new RegExp(independent.id));
  assert.doesNotMatch(requested[0]!, new RegExp(blockedShot.id));
  assert.equal(getEpisodePipeline(episode.id)?.status, "running");
  assert.equal(getEpisodePipeline(episode.id)?.keyframeBlocks.length, 1);
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", episode.id);
});

test("历史跳过的关键帧须逐镜显式解除，保留其它检查点", () => {
  const { episode, shot } = fixture("旧跳过恢复测试");
  startEpisodePipeline(episode.id, { executionMode: "keyframe-gated" });
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',state_json=? WHERE episode_id=?",
    toJson({ skippedTasks: { [shot.id]: { targetId: shot.id, label: shot.code, stage: "generate-keyframes",
      action: "keyframe-image", code: "KEYFRAME_IMAGE_REVIEW_FAILED", message: "身份错误", attempts: 4,
      skippedAt: new Date().toISOString() } }, assemblyId: "keep-me" }), episode.id);
  const retried = retrySkippedKeyframe(episode.id, shot.id);
  assert.equal(retried?.status, "paused");
  assert.equal(retried?.skippedTasks.length, 0);
  assert.equal(retried?.outputs.assemblyId, "keep-me");
});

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

test("居民公投界面不是居民本人出场，派生提示词也不能凭空补挂人物", () => {
  const { drama, shot } = fixture("界面词不补挂人物测试");
  assert.equal(hasVisibleCharacterMention("居民", "启动居民公投，打开全城居民投票入口"), false);
  assert.equal(hasVisibleCharacterMention("居民", "一名居民站在终端前投票"), true);
  for (const [index, itemType] of ["identity-face", "stage-outfit"].entries()) {
    const itemId = `ait_interface_resident_${index}`;
    const assetId = `ast_interface_resident_${index}`;
    const path = join(testDataDir, `${assetId}.png`);
    writeFileSync(path, "image");
    run(`INSERT INTO asset_items (id,drama_id,kind,entity_code,entity_name,item_type,uid,title,status,approved_asset_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, itemId, drama.id, "character", "NH2KG1", "居民", itemType,
      `P-NH2KG1-A-0${index}`, `居民${itemType}`, "approved", assetId, new Date().toISOString(), new Date().toISOString());
    run(`INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, assetId, drama.id, itemId, "image", "image/png", path, 5, assetId, 1, new Date().toISOString());
  }
  run("UPDATE shots SET prompt=?,keyframe_prompt=? WHERE id=?",
    "林见星在会议室启动居民公投，公共界面出现全城居民投票入口。",
    "众人目光转向屏幕，居民公投状态已开放。", shot.id);
  assert.equal(keyframeAssetCoverageIssue(getShot(shot.id)!), null);
  assert.equal(listShotAssetRefs(shot.id).length, 0);
  run("UPDATE shots SET prompt=? WHERE id=?", "一名居民站在终端前投票。", shot.id);
  assert.equal(keyframeAssetCoverageIssue(getShot(shot.id)!), null);
  assert.equal(listShotAssetRefs(shot.id).length, 2);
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
