import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-drama-redo-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { db, get, run } = await import("../db.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { regenerateDramaVideos, startEpisodePipeline } = await import("./episode-pipeline.ts");

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

function writeSelectedImage(dramaId: string, shot: { id: string }) {
  const path = join(testDataDir, `${shot.id}.png`);
  writeFileSync(path, "keyframe");
  const asset = createShotAsset({ dramaId, shotId: shot.id, kind: "image", mime: "image/png",
    path, bytes: 8, sha256: `image-${shot.id}` });
  assert.equal(selectAsset(shot.id, asset.id), true);
}

test("全集视频重做预检全部集合并为每集打上必须按声音时间校准的标记", () => {
  const drama = createDrama({ title: "全集重做", enginePreferences: { automationMode: "deepseek" } });
  const episodes = ["E01", "E02"].map((code) => createEpisode({ dramaId: drama.id, code, title: code, sourceScript: "测试。" }));
  const shots = episodes.map((episode, index) => createShot({
    episodeId: episode.id, code: "SH001", title: "测试镜", ord: index + 1, durationMs: 10_000,
  }));
  for (const episode of episodes) {
    startEpisodePipeline(episode.id, { executionMode: "end-to-end", runScope: "production",
      videoProfileId: "video-jimeng-cli", jimengModel: "Seedance 2.6 Flash" });
    run("UPDATE episode_pipelines SET status='completed',stage='completed' WHERE episode_id=?", episode.id);
  }
  writeSelectedImage(drama.id, shots[0]);
  // One episode without a selected keyframe must block the whole batch before any episode starts.
  assert.throws(() => regenerateDramaVideos(drama.id, { jimengModel: "Seedance 2.6 Flash" }),
    (error: unknown) => (error as { code?: string }).code === "DRAMA_VIDEO_REGENERATION_BLOCKED");
  assert.deepEqual(episodes.map((episode) =>
    get<{ status: string }>("SELECT status FROM episode_pipelines WHERE episode_id=?", episode.id)!.status),
  ["completed", "completed"]);

  writeSelectedImage(drama.id, shots[1]);
  const result = regenerateDramaVideos(drama.id, { jimengModel: "Seedance 2.6 Flash" });
  assert.equal(result.started, 2);
  assert.equal(result.model, "Seedance 2.6 Flash");
  assert.equal(result.episodes.every((episode) => episode.ok), true);
  for (const episode of episodes) {
    const row = get<{ status: string; stage: string; state_json: string }>(
      "SELECT status,stage,state_json FROM episode_pipelines WHERE episode_id=?", episode.id)!;
    assert.equal(row.status, "running");
    assert.equal(row.stage, "generate-videos");
    const regeneration = JSON.parse(row.state_json).videoRegeneration as
      { model?: string; requireSpeechAlignment?: boolean } | undefined;
    assert.equal(regeneration?.model, "Seedance 2.6 Flash");
    assert.equal(regeneration?.requireSpeechAlignment, true);
  }
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id IN (?,?)", episodes[0].id, episodes[1].id);
});
