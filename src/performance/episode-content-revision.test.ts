import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-display-revision-"));
process.env.KERNEL_DATA_DIR = directory;
for (const key of ["KERNEL_BACKGROUND_AUTOMATION_ENABLED", "KERNEL_DISTRIBUTION_AUTOMATION_ENABLED", "KERNEL_JIMENG_AUTO_TAKEOVER"]) process.env[key] = "0";
const { db, run, withRequestReads, get } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset } = await import("../domain.ts");
const { getEpisodePipeline } = await import("../pipeline/episode-pipeline.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
const drama = createDrama({ title: "内容版本隔离" }), episode = createEpisode({ dramaId: drama.id, code: "E01", title: "编辑" });
const shot = createShot({ episodeId: episode.id, code: "SH001", title: "第一镜" });
const stamp = new Date().toISOString();
run("INSERT INTO episode_pipelines(id,episode_id,status,stage,created_at,updated_at) VALUES('pip_display',?,'attention','generate-keyframes',?,?)", episode.id, stamp, stamp);
const version = () => getEpisodePipeline(episode.id, true)!.contentVersion;

test("同数量原地改写、优选替换和增删刷新；相同保存、流水线及QA心跳不刷新", () => {
  const original = version();
  run("UPDATE episode_pipelines SET progress=0.7,message='heartbeat',updated_at=? WHERE id='pip_display'", stamp);
  run("UPDATE shots SET title=title,updated_at=? WHERE id=?", stamp, shot.id);
  assert.equal(version(), original);
  run("UPDATE shots SET prompt='新的完整剧情' WHERE id=?", shot.id);
  const rewritten = version(); assert.notEqual(rewritten, original);
  run("UPDATE episodes SET synopsis='原地更正剧情简介' WHERE id=?", episode.id);
  const synopsis = version(); assert.notEqual(synopsis, rewritten);
  run("UPDATE shots SET negative_prompt='更新负面要求' WHERE id=?", shot.id);
  assert.notEqual(version(), synopsis);
  const first = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", path: join(directory, "first.png"), mime: "image/png", bytes: 7, sha256: "first" });
  const second = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", path: join(directory, "second.png"), mime: "image/png", bytes: 7, sha256: "second" });
  run("UPDATE assets SET selected=1 WHERE id=?", first.id);
  const selected = version();
  run("UPDATE assets SET selected=0 WHERE id=?", first.id); run("UPDATE assets SET selected=1 WHERE id=?", second.id);
  assert.notEqual(version(), selected, "相同优选数量但身份更换必须可见");
  run("INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at) VALUES(?,?,'running','{}','[]','fixture',?,?)", second.id, shot.id, stamp, stamp);
  const beforeQa = version();
  run("UPDATE keyframe_image_qc SET updated_at=? WHERE asset_id=?", stamp, second.id);
  assert.equal(version(), beforeQa);
  run("UPDATE keyframe_image_qc SET status='failed',error_json='{\"code\":\"VISIBLE_FAILURE\"}' WHERE asset_id=?", second.id);
  assert.notEqual(version(), beforeQa, "实际质检结论必须刷新，内部心跳不用刷新");
  const beforeDelete = version(); run("DELETE FROM assets WHERE id=?", first.id); assert.notEqual(version(), beforeDelete);
});

test("跨连接输入立即失效，事务回滚不丢失内容版本；另一集和渲染进度不刷新", () => {
  const sibling = createEpisode({ dramaId: drama.id, code: "E02", title: "其他集" });
  const before = version(); createShot({ episodeId: sibling.id, code: "SH001", title: "无关内容" }); assert.equal(version(), before);
  const external = new DatabaseSync(join(directory, "kernel.sqlite"));
  try {
    external.prepare("UPDATE shots SET title='跨连接改写' WHERE id=?").run(shot.id);
    const committed = version(); assert.notEqual(committed, before);
    external.exec("BEGIN"); external.prepare("UPDATE shots SET title='撤销的改写' WHERE id=?").run(shot.id); external.exec("ROLLBACK");
    assert.equal(version(), committed);
  } finally { external.close(); }
  run("INSERT INTO assemblies(id,episode_id,title,created_at,updated_at) VALUES('asm_display',?,'总装',?,?)", episode.id, stamp, stamp);
  run("INSERT INTO assembly_renders(id,assembly_id,status,created_at) VALUES('rnd_display','asm_display','running',?)", stamp);
  const rendering = version(); run("UPDATE assembly_renders SET progress=0.8 WHERE id='rnd_display'"); assert.equal(version(), rendering);
  run("UPDATE assembly_renders SET status='succeeded',output_path='fixture.mp4' WHERE id='rnd_display'"); assert.notEqual(version(), rendering);
});

test("请求内SQL复用保持可变容器和blob隔离，长文本值与bigint保持一致", () => {
  withRequestReads(() => {
    const sql = "SELECT ? AS text,CAST(9223372036854775807 AS TEXT) AS big,? AS bytes";
    const bytes = new Uint8Array([1, 2, 3]), text = "长文本".repeat(4000);
    const first = get<{ text: string; big: string; bytes: Uint8Array }>(sql, text, bytes)!;
    first.text = "mutated"; first.bytes[0] = 99;
    const second = get<{ text: string; big: string; bytes: Uint8Array }>(sql, text, bytes)!;
    assert.equal(second.text, text); assert.equal(second.big, "9223372036854775807"); assert.deepEqual([...second.bytes], [1, 2, 3]);
    second.bytes[1] = 88; assert.deepEqual([...get<{ bytes: Uint8Array }>(sql, text, bytes)!.bytes], [1, 2, 3]);
  });
});
