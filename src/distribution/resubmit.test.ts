import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-distribution-resubmit-"));
const posterDir = join(testDataDir, "posters");
mkdirSync(posterDir, { recursive: true });
process.env.KERNEL_DATA_DIR = testDataDir;
process.env.KERNEL_DISTRIBUTION_POSTERS_DIR = posterDir;

const { db } = await import("../db.ts");
const {
  createDistributionTask,
  defaultPublishModeForPlatform,
  getDistributionTask,
  transitionDistributionTask,
} = await import("./distribution.ts");

/** 只写 PNG 头，distributionPoster 能读出宽高即可，避免测试依赖真实图片。 */
function writeFakePng(path: string, width: number, height: number) {
  const buffer = Buffer.alloc(24);
  buffer[0] = 0x89;
  buffer.write("PNG", 1, "ascii");
  buffer.write("IHDR", 8, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  writeFileSync(path, buffer);
}

const now = new Date().toISOString();
const mediaPath = join(testDataDir, "E19-resubmit.mp4");
const subtitlePath = join(testDataDir, "E19-resubmit-subtitled.mp4");
const coverPath = join(posterDir, "E19_地下列车_3x4.png");
writeFileSync(mediaPath, "fake-media");
writeFileSync(subtitlePath, "fake-subtitle-media");
writeFakePng(coverPath, 1080, 1440);

const sqlPath = (value: string) => value.replace(/\\/gu, "/");
db.exec(`
  INSERT INTO dramas (id,title,created_at,updated_at) VALUES ('dra_rs','Resub','${now}','${now}');
  INSERT INTO episodes (id,drama_id,code,title,ord,created_at,updated_at)
    VALUES ('ep_rs','dra_rs','E19','地下列车',19,'${now}','${now}');
  INSERT INTO assemblies (id,episode_id,title,created_at,updated_at)
    VALUES ('asm_rs','ep_rs','地下列车','${now}','${now}');
  INSERT INTO assembly_renders (id,assembly_id,status,output_path,created_at)
    VALUES ('rnd_rs','asm_rs','succeeded','${sqlPath(mediaPath)}','${now}');
  INSERT INTO assembly_subtitle_tracks
    (id,assembly_id,source_render_id,source_edl_hash,alignment_mode,status,cues_json,output_path,created_at,updated_at,priority)
    VALUES ('st_rs','asm_rs','rnd_rs','hash','auto','succeeded','[]','${sqlPath(subtitlePath)}','${now}','${now}',0);
`);

function insertTask(id: string, platform: string, status: string) {
  db.prepare(
    `INSERT INTO distribution_tasks
      (id,drama_id,platform,render_id,subtitle_track_id,media_kind,status,title,description,hashtags_json,cover_path,publish_mode,
       visibility,author_declaration,collection_name,interaction_json,browser_json,
       platform_post_id,platform_post_url,published_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id, "dra_rs", platform, "rnd_rs", "st_rs", "subtitle-burned", status, "标题", "S01 E19 地下列车", "[]", coverPath, "immediate",
    "public", "ai-generated", "", "{}", JSON.stringify({ submitClickedAt: now }),
    "dy-original-1", "https://www.douyin.com/video/original-1", now, now, now,
  );
}

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

test("抖音新建发行任务默认定为定时发布", () => {
  assert.equal(defaultPublishModeForPlatform("douyin"), "scheduled");
  assert.equal(defaultPublishModeForPlatform("kuaishou"), "immediate");
  const created = createDistributionTask({ dramaId: "dra_rs", platform: "douyin", renderId: "rnd_rs" });
  assert.equal(created.ok, true);
  const task = getDistributionTask(created.task.id);
  assert.equal(task?.publishMode, "scheduled");
  assert.ok(task?.scheduledAt, "定时任务必须带默认发布时间");
  const offset = Date.parse(String(task?.scheduledAt)) - Date.now();
  assert.ok(offset >= 2 * 60 * 60_000, `默认定时时间必须早于平台下限 2 小时，实际 ${offset}`);
  assert.ok(offset <= 14 * 24 * 60 * 60_000, `默认定时时间不能超过 14 天，实际 ${offset}`);
});

test("其它平台维持立即发布默认值", () => {
  const created = createDistributionTask({ dramaId: "dra_rs", platform: "kuaishou", renderId: "rnd_rs" });
  assert.equal(created.ok, true);
  const task = getDistributionTask(created.task.id);
  assert.equal(task?.publishMode, "immediate");
  assert.equal(task?.scheduledAt, null);
});

test("抖音已发布任务可在平台删除后重置为草稿重发", () => {
  insertTask("dst_rs_published", "douyin", "published");
  const result = transitionDistributionTask("dst_rs_published", "reset-remote-deleted", { reason: "unit test" });
  assert.equal(result.ok, true, result.ok ? "" : `重置失败：${result.error}`);
  const task = getDistributionTask("dst_rs_published");
  assert.equal(task?.status, "draft");
  assert.equal(task?.platformPostId, null);
  assert.equal(task?.platformPostUrl, null);
  assert.equal(task?.publishedAt, null);
  assert.equal(task?.browser.forceFreshUpload, true);
  const history = task?.browser.resubmissionHistory as Array<Record<string, unknown>>;
  assert.equal(Array.isArray(history), true);
  assert.equal(history.length, 1);
  assert.equal(history[0]!.previousStatus, "published");
  assert.equal(history[0]!.platformPostId, "dy-original-1");
});

test("未完成或非抖音任务不能声明平台已删除重发", () => {
  insertTask("dst_rs_publishing", "douyin", "publishing");
  const unfinished = transitionDistributionTask("dst_rs_publishing", "reset-remote-deleted");
  assert.equal(unfinished.ok, false);
  assert.match(unfinished.error, /只有已发布、核对失败或平台待发布/);

  insertTask("dst_rs_kuaishou", "kuaishou", "published");
  const wrongPlatform = transitionDistributionTask("dst_rs_kuaishou", "reset-remote-deleted");
  assert.equal(wrongPlatform.ok, false);
  assert.match(wrongPlatform.error, /目前只有抖音通道支持/);
});
