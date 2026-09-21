import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-episode-management-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { db, run } = await import("../db.ts");
const {
  createDrama,
  createEpisode,
  createShot,
  createShotAsset,
  getAsset,
  getDrama,
  getEpisode,
  listEpisodes,
  listShots,
} = await import("../domain.ts");
const {
  deleteDramaForManagement,
  deleteEpisodeForManagement,
  getDramaManagementImpact,
  getEpisodeManagementImpact,
  resetDramaForManagement,
  resetEpisodeForManagement,
} = await import("./episode-management.ts");

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

function makeEpisode(title: string) {
  const drama = createDrama({ title: `剧集管理测试-${title}` });
  const episode = createEpisode({
    dramaId: drama.id,
    code: "E07",
    title,
    ord: 7,
    synopsis: "应被保留的梗概",
    sourceScript: "角色甲：应被保留的原始剧本",
  });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "测试分镜" });
  const asset = createShotAsset({
    dramaId: drama.id,
    shotId: shot.id,
    kind: "image",
    mime: "image/png",
    path: `test://${episode.id}/frame.png`,
    bytes: 123,
    sha256: `sha-${episode.id}`,
  });
  return { drama, episode, shot, asset };
}

test("management reset keeps episode identity and source while detaching generated assets", () => {
  const { drama, episode, shot, asset } = makeEpisode("重置目标");
  const now = new Date().toISOString();
  run(
    `INSERT INTO jobs
       (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    `job-${episode.id}`, drama.id, "image", "test-profile", "{}", "shot", shot.id, "{}", "queued", now,
  );
  const blockedImpact = getEpisodeManagementImpact(episode.id);
  assert.equal(blockedImpact?.activeTasks, 1);
  assert.equal(blockedImpact?.canReset, false);
  assert.throws(
    () => resetEpisodeForManagement(episode.id, "E07"),
    /后台任务或流水线正在排队\/执行/,
  );
  run("UPDATE jobs SET status='cancelled',finished_at=? WHERE id=?", now, `job-${episode.id}`);

  const impact = getEpisodeManagementImpact(episode.id);
  assert.equal(impact?.shots, 1);
  assert.equal(impact?.assets, 1);
  assert.equal(impact?.canReset, true);

  assert.throws(
    () => resetEpisodeForManagement(episode.id, "E99"),
    /请输入剧集编号 E07/,
  );

  const result = resetEpisodeForManagement(episode.id, "E07");
  assert.equal(result.detachedAssets, 1);
  assert.equal(listShots(episode.id).length, 0);
  assert.equal(getAsset(asset.id)?.shotId, null);
  assert.equal(getAsset(asset.id)?.selected, false);
  assert.deepEqual(
    {
      code: getEpisode(episode.id)?.code,
      title: getEpisode(episode.id)?.title,
      synopsis: getEpisode(episode.id)?.synopsis,
      sourceScript: getEpisode(episode.id)?.sourceScript,
    },
    {
      code: "E07",
      title: "重置目标",
      synopsis: "应被保留的梗概",
      sourceScript: "角色甲：应被保留的原始剧本",
    },
  );
});

test("management delete removes the episode but preserves generated files as detached assets", () => {
  const { episode, asset } = makeEpisode("删除目标");
  const result = deleteEpisodeForManagement(episode.id, "E07");

  assert.equal(result.detachedAssets, 1);
  assert.equal(getEpisode(episode.id), undefined);
  assert.equal(getAsset(asset.id)?.shotId, null);
});

test("whole-drama reset preserves every episode source and clears all production chains atomically", () => {
  const drama = createDrama({ title: "整剧重置目标" });
  const first = createEpisode({ dramaId: drama.id, code: "E01", title: "第一集", sourceScript: "甲：第一集原始剧本" });
  const second = createEpisode({ dramaId: drama.id, code: "E02", title: "第二集", sourceScript: "乙：第二集原始剧本" });
  const firstShot = createShot({ episodeId: first.id, title: "第一集分镜" });
  const secondShot = createShot({ episodeId: second.id, title: "第二集分镜" });
  const firstAsset = createShotAsset({
    dramaId: drama.id, shotId: firstShot.id, kind: "image", mime: "image/png",
    path: "test://whole-reset/first.png", bytes: 1, sha256: "whole-reset-first",
  });
  const secondAsset = createShotAsset({
    dramaId: drama.id, shotId: secondShot.id, kind: "video", mime: "video/mp4",
    path: "test://whole-reset/second.mp4", bytes: 2, sha256: "whole-reset-second",
  });

  const impact = getDramaManagementImpact(drama.id);
  assert.equal(impact?.episodes, 2);
  assert.equal(impact?.shots, 2);
  assert.equal(impact?.assets, 2);
  assert.throws(() => resetDramaForManagement(drama.id, "错误剧名"), /请输入完整剧名/);

  const result = resetDramaForManagement(drama.id, drama.title);
  assert.equal(result.detachedAssets, 2);
  assert.deepEqual(listEpisodes(drama.id).map((episode) => [episode.code, episode.title, episode.sourceScript]), [
    ["E01", "第一集", "甲：第一集原始剧本"],
    ["E02", "第二集", "乙：第二集原始剧本"],
  ]);
  assert.equal(listShots(first.id).length, 0);
  assert.equal(listShots(second.id).length, 0);
  assert.equal(getAsset(firstAsset.id)?.shotId, null);
  assert.equal(getAsset(secondAsset.id)?.shotId, null);
  assert.equal(getAsset(firstAsset.id)?.dramaId, drama.id);
});

test("whole-drama delete removes the project but keeps generated assets as recovery records", () => {
  const { drama, asset } = makeEpisode("整剧删除目标");
  const result = deleteDramaForManagement(drama.id, drama.title);

  assert.equal(result.detachedAssets, 1);
  assert.equal(getDrama(drama.id), undefined);
  assert.equal(getAsset(asset.id)?.dramaId, null);
  assert.equal(getAsset(asset.id)?.shotId, null);
  assert.equal(getAsset(asset.id)?.jobId, null);
});
