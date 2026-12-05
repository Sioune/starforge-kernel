import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "starforge-automation-display-"));
process.env.KERNEL_DATA_DIR = directory;
for (const key of ["KERNEL_BACKGROUND_AUTOMATION_ENABLED", "KERNEL_DISTRIBUTION_AUTOMATION_ENABLED", "KERNEL_JIMENG_AUTO_TAKEOVER"]) process.env[key] = "0";
const { db } = await import("../db.ts");
const { createDrama, createEpisode } = await import("../domain.ts");
const { startEpisodePipeline, getEpisodePipeline } = await import("../pipeline/episode-pipeline.ts");
const { automationRuntimeSnapshot } = await import("../pipeline/automation-observability.ts");
const { measureApi, performanceSnapshot } = await import("./metrics.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

const drama = createDrama({ title: "并行运行摘要" }), other = createDrama({ title: "另一剧" });
const seed = createEpisode({ dramaId: other.id, code: "E00", title: "初始化检查点表" });
startEpisodePipeline(seed.id, { autoReviewEnabled: false });
db.prepare("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?").run('{"shotSchedulerVersion":1}', seed.id);
getEpisodePipeline(seed.id, true); // Initialize the actual lazy checkpoint schema, without ticking work.
const episodeInsert = db.prepare("INSERT INTO episodes(id,drama_id,code,title,ord,created_at,updated_at) VALUES(?,?,?,?,?,?,?)");
const shotInsert = db.prepare("INSERT INTO shots(id,episode_id,code,title,ord,created_at,updated_at) VALUES(?,?,?,?,?,?,?)");
const parentInsert = db.prepare("INSERT INTO episode_pipelines(id,episode_id,run_id,status,stage,state_json,created_at,updated_at) VALUES(?,?,?,'running','generate-keyframes',?,?,?)");
const childInsert = db.prepare(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,
  status,stage,config_json,state_json,progress,message,created_at,updated_at)
  VALUES(?,?,?,?,?,'running','generate-keyframes','{}',?,0,'等待原任务',?,?)`);
db.exec("BEGIN");
for (let e = 0; e < 205; e++) {
  const stamp = `2026-01-01T${String(Math.floor(e / 60)).padStart(2, "0")}:${String(e % 60).padStart(2, "0")}:00Z`;
  episodeInsert.run(`eps_display_${e}`, drama.id, `E${e}`, `第${e}集`, e, stamp, stamp);
  parentInsert.run(`pipe_display_${e}`, `eps_display_${e}`, `run_${e}`, "{}", stamp, stamp);
  // Insert reversed to assert that response order follows shot order, not row insertion.
  for (let s = 11; s >= 0; s--) {
    const shot = `sht_display_${e}_${s}`;
    shotInsert.run(shot, `eps_display_${e}`, `SH${s}`, "镜头", s, stamp, stamp);
    childInsert.run(`child_${e}_${s}`, `pipe_display_${e}`, shot, `eps_display_${e}`, `run_${e}`,
      JSON.stringify({ dependencyWait: { shotId: "upstream", reason: "等参考" }, privatePrompt: "not public" }), stamp, stamp);
  }
}
db.exec("COMMIT");

test("200 parents / 2400 checkpoints use a bounded joined read, preserving parent and shot order", async () => {
  const before = db.prepare("SELECT total_changes() n").get()!.n;
  const result = await measureApi("automation-display-scaled", async () => automationRuntimeSnapshot(drama.id));
  assert.equal(result.pipelines.length, 200); assert.equal(result.shotCheckpoints.length, 2400);
  assert.equal(result.pipelines[0].episodeId, "eps_display_204");
  assert.equal(result.pipelines.at(-1)?.episodeId, "eps_display_5");
  assert.deepEqual(result.shotCheckpoints.slice(0, 12).map(row => row.shotCode), Array.from({ length: 12 }, (_, s) => `SH${s}`));
  assert.ok(result.shotCheckpoints.every(row => row.runId === `run_${row.episodeId.split("_").at(-1)}`));
  assert.equal("privatePrompt" in result.shotCheckpoints[0], false);
  assert.deepEqual(result.shotCheckpoints[0].dependencyWait, { shotId: "upstream", reason: "等参考" });
  const metric = performanceSnapshot().api.find(row => row.route === "automation-display-scaled")!;
  // 固定 5 条查询：业务表随启动建好，读取前不再有「表是否存在」的检查
  assert.equal(metric.sqlP95, 5, "query count must not grow with checkpoint count");
  assert.equal(db.prepare("SELECT total_changes() n").get()!.n, before, "display GET must not write");
});

test("old runs, deleted and cross-episode checkpoints stay out; current mutations are immediately visible", () => {
  const stamp = "2026-01-01";
  childInsert.run("old_run", "pipe_display_204", "sht_display_204_0", "eps_display_204", "old_run", "{}", stamp, stamp);
  childInsert.run("cross_episode", "pipe_display_204", "sht_display_203_0", "eps_display_204", "run_204", "{}", stamp, stamp);
  shotInsert.run("sht_owner_extra", "eps_display_204", "SH999", "错误登记归属", 99, stamp, stamp);
  childInsert.run("wrong_owner", "pipe_display_204", "sht_owner_extra", "eps_display_203", "run_204", "{}", stamp, stamp);
  childInsert.run("deleted_shot", "pipe_display_204", "sht_missing", "eps_display_204", "run_204", "{}", stamp, stamp);
  db.prepare("UPDATE episode_shot_pipelines SET status='paused',message='人工暂停' WHERE id='child_204_0'").run();
  const result = automationRuntimeSnapshot(drama.id);
  assert.equal(result.shotCheckpoints.length, 2400);
  assert.ok(result.shotCheckpoints.every(row => !["old_run", "cross_episode", "wrong_owner", "deleted_shot"].includes(row.id)));
  assert.equal(result.shotCheckpoints[0].status, "paused"); assert.equal(result.shotCheckpoints[0].message, "人工暂停");
  assert.ok(automationRuntimeSnapshot(other.id).shotCheckpoints.every(row => !row.shotId.startsWith("sht_display_")));
});
