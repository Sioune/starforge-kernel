import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { PENDING_VIDEO_AUDIT_PREDICATE } from "./input-revision.ts";

const dir = mkdtempSync(join(tmpdir(), "starforge-background-perf-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, get, run } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { inspectPropContinuity } = await import("../shots/prop-continuity.ts");
const { schedulingRead } = await import("../pipeline/scheduling-reads.ts");
const { measureBackground, performanceSnapshot } = await import("./metrics.ts");
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
const drama = createDrama({ title: "后台性能回归" });
const ep = createEpisode({ dramaId: drama.id, code: "E01", title: "测试" });
const shot = createShot({ episodeId: ep.id, code: "SH001", title: "灯光", videoPrompt: "固定镜头，灯光亮起。" });

test("无状态动作的数百道具不遍历优选图/QC；背景指标记录真实查询数", async () => {
  for (let i = 0; i < 160; i++) {
    const item = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: `P${i}`, entityName: `道具${i}`,
      itemType: "prop-master", title: `道具${i}` });
    if (i < 8) addShotAssetRef({ shotId: shot.id, itemId: item.id });
  }
  const path = join(dir, "image.png"); writeFileSync(path, "fixture");
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", path, mime: "image/png", bytes: 7, sha256: "fixture" });
  selectAsset(shot.id, asset.id);
  const stamp = new Date().toISOString();
  run(`INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at)
    VALUES(?,?,'passed','{}','[]','fixture',?,?)`, asset.id, shot.id, stamp, stamp);
  await measureBackground("unrelated-props", () => assert.deepEqual(inspectPropContinuity(shot.id), []));
  const sample = performanceSnapshot().background.find(s => s.kind === "unrelated-props")!;
  assert.ok(sample.sqlP95 <= 8, JSON.stringify(sample));
  run("UPDATE shots SET video_prompt=? WHERE id=?", "道具5突然坠落。", shot.id);
  assert.ok(inspectPropContinuity(shot.id).some(item => item.kind === "fall-without-origin" && item.propName === "道具5"));
});

test("调度事实复用，业务输入及另一连接修改立即失效，不因队列心跳重算", () => {
  let calls = 0;
  const read = () => schedulingRead("fixture-input", () => { calls++; return get<{ title: string }>("SELECT title FROM shots WHERE id=?", shot.id)!; });
  assert.equal(read().title, "灯光"); read().title = "client mutation";
  assert.equal(read().title, "灯光"); assert.equal(calls, 1);
  run("INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at) VALUES('job_perf','video','fixture','{}','shot',?,'{}','running',?)", shot.id, new Date().toISOString());
  read(); assert.equal(calls, 2);
  run("UPDATE jobs SET progress=50 WHERE id='job_perf'"); read(); assert.equal(calls, 2);
  run("UPDATE jobs SET status='succeeded',output_json='{}' WHERE id='job_perf'"); read(); assert.equal(calls, 3);
  const external = new DatabaseSync(join(dir, "kernel.sqlite"));
  try { external.prepare("UPDATE shots SET title=? WHERE id=?").run("新标题", shot.id); }
  finally { external.close(); }
  assert.equal(read().title, "新标题"); assert.equal(calls, 4);
});

test("事务内的读取不会污染回滚后复用的版本号；外部文件状态有到期复核", t => {
  let now = 10000, calls = 0;
  t.mock.method(Date, "now", () => now);
  const read = () => schedulingRead("rollback", () => { calls++; return get<{ title: string }>("SELECT title FROM shots WHERE id=?", shot.id)!.title; });
  assert.equal(read(), "新标题");
  db.exec("BEGIN"); run("UPDATE shots SET title='未提交' WHERE id=?", shot.id);
  assert.equal(read(), "未提交"); db.exec("ROLLBACK");
  run("UPDATE shots SET title='另一项提交' WHERE id=?", shot.id);
  assert.equal(read(), "另一项提交");
  const before = calls; read(); assert.equal(calls, before);
  now += 5001; read(); assert.equal(calls, before + 1);
});

test("视频审核只查部分索引；历史完成和损坏 JSON 不进入待审集合", () => {
  const insert = db.prepare(`INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,output_json,created_at)
    VALUES(?,'text','fixture','{}','shot',?,'{}','succeeded',?,?)`);
  for (let i = 0; i < 100; i++) insert.run(`job_history_${i}`, shot.id, JSON.stringify({ kind: "text", text: "historical".repeat(100) }), "2026-01-01");
  insert.run("job_bad_json", shot.id, "not json", "2026-01-01");
  insert.run("job_pending_audit", shot.id, JSON.stringify({ meta: { videoPromptAudit: { version: 3 } } }), "2026-01-01");
  const sql = `SELECT id,target_id FROM jobs INDEXED BY idx_jobs_pending_video_audit WHERE ${PENDING_VIDEO_AUDIT_PREDICATE}`;
  assert.ok(JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()).includes("idx_jobs_pending_video_audit"));
  assert.deepEqual(db.prepare(sql).all().map(row => row.id), ["job_pending_audit"]);
  run("UPDATE jobs SET output_json=? WHERE id='job_pending_audit'", JSON.stringify({ meta: { videoPromptAudit: { version: 3, review: { status: "pass" } } } }));
  assert.deepEqual(db.prepare(sql).all(), []);
});
