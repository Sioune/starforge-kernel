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

test("历史续跑复核按剧集让出线程，期间人工暂停不会被旧快照恢复，独立剧集仍接续", async () => {
  const { setImmediate } = await import("node:timers/promises");
  const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
  const { startEpisodePipeline, getEpisodePipeline, reconcileAutomaticShotContinuationsBatch } = await import("../pipeline/episode-pipeline.ts");
  seedProfilesIfEmpty();
  const episodes = ["E02", "E03"].map(code => createEpisode({ dramaId: drama.id, code, title: "独立续跑" }));
  for (const episode of episodes) {
    createShot({ episodeId: episode.id, code: "SH001", title: "新增空景", prompt: "无人空景" });
    const parent = startEpisodePipeline(episode.id, { executionMode: "end-to-end", runScope: "production" })!;
    run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',state_json=? WHERE id=?",
      JSON.stringify({ shotSchedulerVersion: 1, retryAttempts: { original: 2 } }), parent.id);
    getEpisodePipeline(episode.id, true);
  }
  const ordered = db.prepare("SELECT episode_id FROM episode_pipelines ORDER BY id").all() as { episode_id: string }[];
  const jobs = get<{ count: number }>("SELECT count(*) AS count FROM jobs")!.count;
  let yielded = 0;
  await reconcileAutomaticShotContinuationsBatch(async () => {
    await setImmediate();
    if (++yielded === 1) run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", ordered[0]!.episode_id);
  });
  assert.equal(yielded, 2);
  assert.equal(get<{ status: string }>("SELECT status FROM episode_pipelines WHERE episode_id=?", ordered[0]!.episode_id)!.status, "paused");
  const continued = get<{ status: string; state_json: string }>("SELECT status,state_json FROM episode_pipelines WHERE episode_id=?", ordered[1]!.episode_id)!;
  assert.equal(continued.status, "running");
  assert.deepEqual(JSON.parse(continued.state_json).retryAttempts, { original: 2 });
  assert.equal(get<{ count: number }>("SELECT count(*) AS count FROM jobs")!.count, jobs, "对账不能提交新收费任务");
});

test("跨镜前镜查询按集镜顺序读取，资产候选历史无需扫描其他条目", () => {
  const sql = `SELECT s.id FROM episodes e JOIN shots s ON s.episode_id=e.id
    WHERE e.drama_id=? AND (e.ord<? OR (e.ord=? AND s.ord<?)) ORDER BY e.ord DESC,s.ord DESC LIMIT 1`;
  const plan = JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(drama.id, 99, 99, 99));
  assert.ok(plan.includes("idx_episodes_drama_order"), plan);
  assert.ok(plan.includes("idx_shots_episode_order"), plan);
  assert.ok(!plan.includes("USE TEMP B-TREE FOR ORDER BY"), plan);
  const expected = db.prepare("SELECT s.id FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE e.drama_id=? ORDER BY e.ord DESC,s.ord DESC LIMIT 1").get(drama.id);
  assert.deepEqual(db.prepare(sql).get(drama.id, 99, 99, 99), expected);
  const assetPlan = JSON.stringify(db.prepare("EXPLAIN QUERY PLAN SELECT id,path FROM assets WHERE asset_item_id=? ORDER BY created_at DESC").all("fixture"));
  assert.ok(assetPlan.includes("idx_assets_item_history"), assetPlan);
  assert.ok(!assetPlan.includes("USE TEMP B-TREE"), assetPlan);
  const pathPlan = JSON.stringify(db.prepare("EXPLAIN QUERY PLAN SELECT sha256 FROM assets WHERE path=? ORDER BY created_at DESC LIMIT 1").all("fixture.png"));
  assert.ok(pathPlan.includes("idx_assets_path_history"), pathPlan); assert.ok(!pathPlan.includes("USE TEMP B-TREE"), pathPlan);
  const pendingPlan = JSON.stringify(db.prepare("EXPLAIN QUERY PLAN SELECT id FROM jobs WHERE target_type='shot' AND target_id=? AND status IN ('queued','running') LIMIT 1").all(shot.id));
  assert.ok(pendingPlan.includes("idx_jobs_target_pending"), pendingPlan);
});

test("单集签名分块期间的人工暂停保留原镜头和预算，不由预热快照唤醒", async () => {
  const { setImmediate } = await import("node:timers/promises");
  const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
  const { startEpisodePipeline, getEpisodePipeline, reconcileAutomaticShotContinuationsBatch } = await import("../pipeline/episode-pipeline.ts");
  seedProfilesIfEmpty();
  const isolatedDrama = createDrama({ title: "分块核对取消保护" });
  const isolatedEpisode = createEpisode({ dramaId: isolatedDrama.id, code: "E01", title: "分块核对" });
  const isolatedShot = createShot({ episodeId: isolatedEpisode.id, code: "SH001", title: "原镜头", prompt: "静态空景" });
  const parent = startEpisodePipeline(isolatedEpisode.id, { executionMode: "end-to-end", runScope: "production" })!;
  getEpisodePipeline(isolatedEpisode.id, true);
  const child = { id: "spip_chunked_signature_hold" };
  const owner = get<{ run_id: string; config_json: string }>("SELECT run_id,config_json FROM episode_pipelines WHERE id=?", parent.id)!;
  const created = new Date().toISOString();
  run("INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,episode_id,scope_shot_id,run_id,status,stage,config_json,state_json,progress,message,created_at,updated_at) VALUES(?,?,?,?,?,'attention','generate-keyframes',?,'{}',0,'原输入等待',?,?)",
    child.id, parent.id, isolatedEpisode.id, isolatedShot.id, owner.run_id, owner.config_json, created, created);
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',state_json=? WHERE id=?", JSON.stringify({ shotSchedulerVersion: 1 }), parent.id);
  const preserved = JSON.stringify({ blockedInputSignature: "original-fixture-hold", retryAttempts: { original: 3 }, keyframeRounds: {} });
  run("UPDATE episode_shot_pipelines SET status='attention',stage='generate-keyframes',state_json=? WHERE id=?", preserved, child.id);
  const jobs = get<{ n: number }>("SELECT count(*) n FROM jobs")!.n;
  let targetYields = 0;
  await reconcileAutomaticShotContinuationsBatch(async () => {
    await setImmediate();
    if (get<{ status: string }>("SELECT status FROM episode_pipelines WHERE id=?", parent.id)?.status === "attention" && ++targetYields === 2)
      run("UPDATE episode_pipelines SET status='paused' WHERE id=?", parent.id);
  });
  assert.ok(targetYields >= 2, "签名发现必须有单镜让出点");
  assert.equal(get<{ status: string }>("SELECT status FROM episode_pipelines WHERE id=?", parent.id)!.status, "paused");
  const held = get<{ status: string; state_json: string }>("SELECT status,state_json FROM episode_shot_pipelines WHERE id=?", child.id)!;
  assert.equal(held.status, "attention"); assert.equal(held.state_json, preserved);
  assert.equal(get<{ n: number }>("SELECT count(*) n FROM jobs")!.n, jobs);
});
