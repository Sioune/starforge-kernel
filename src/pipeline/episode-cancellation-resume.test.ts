import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-episode-cancel-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, all, get, run, toJson, newId } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { startEpisodePipeline, cancelEpisodePipeline, resumeEpisodePipeline, getEpisodePipeline,
  getPipelineExecutionSnapshot, tickEpisodePipelines } = await import("./episode-pipeline.ts");
const { setSceneRelation } = await import("../shots/scene-continuity.ts");
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { assert.fail("恢复检查点不能调用供应商或重复提交生成"); };
afterEach(() => run("UPDATE episode_pipelines SET status='paused'"));
after(() => { globalThis.fetch = originalFetch; db.close(); rmSync(dir, { recursive: true, force: true }); });

type Row = { id: string; run_id: string; status: string; stage: string; state_json: string; active_job_id: string | null };
function fixture(status = "running", states = ["running", "attention", "running"]) {
  const drama = createDrama({ title: "整集取消续跑隔离" });
  const ep = createEpisode({ dramaId: drama.id, code: "E05", title: "恢复原检查点" });
  const shots = states.map((_, i) => createShot({ episodeId: ep.id, code: `SH00${i + 1}`, title: "空房间", prompt: "空房间" }));
  const p = startEpisodePipeline(ep.id, { executionMode: "keyframe-gated", autoReviewEnabled: false })!;
  run("UPDATE episode_pipelines SET status=?,stage='generate-keyframes',state_json=? WHERE id=?",
    status, toJson({ shotSchedulerVersion: 1 }), p.id);
  getEpisodePipeline(ep.id, true);
  shots.forEach((s, i) => run(`INSERT INTO episode_shot_pipelines
    (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,progress,message,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'generate-keyframes',?,?,0.4,?,'2026-10-01','2026-10-01')`, newId("spipe"), p.id, s.id, ep.id,
    p.runId, states[i], toJson(p.config), toJson({ marker: s.code, retryAttempts: { exact: { attempts: 2 } },
      keyframeHardFailure: { shotId: s.id, consecutive: 2, remediationSignature: "original" },
      keyframeRemediationAttempts: { [s.id]: { attempts: 2 } } }), "等待前镜 Last：本镜未失败，不占用生成通道"));
  shots.forEach((s, i) => {
    if (states[i] !== "completed") return;
    const path = join(dir, `${s.id}.mp4`); writeFileSync(path, "existing-video");
    const a = createShotAsset({ dramaId: drama.id, shotId: s.id, kind: "video", mime: "video/mp4", path, bytes: 14, sha256: s.id });
    selectAsset(s.id, a.id);
  });
  return { drama, ep, shots, p };
}
function children(f: ReturnType<typeof fixture>) { return all<Row>("SELECT * FROM episode_shot_pipelines WHERE parent_pipeline_id=? ORDER BY id", f.p.id); }
function fingerprint(table: string) { return all(`SELECT * FROM ${table} ORDER BY id`); }

for (const parentStatus of ["running", "paused", "attention"]) test(`整集 ${parentStatus} 取消后明确续跑，所有有效原镜恢复且预算/成果/任务不变`, () => {
  const f = fixture(parentStatus), before = children(f), jobs = fingerprint("jobs");
  const cancelled = cancelEpisodePipeline(f.ep.id)!;
  assert.equal(cancelled.status, "cancelled");
  assert(children(f).every(c => c.status === "cancelled" && JSON.parse(c.state_json).episodeCancellation.runId === f.p.runId));
  const result = resumeEpisodePipeline(f.ep.id)!;
  assert.equal(result.runId, f.p.runId); assert.equal(result.config.executionMode, "keyframe-gated");
  assert(children(f).every(c => c.status === "running"));
  for (const c of children(f)) {
    const state = JSON.parse(c.state_json); assert(state.episodeCancellationResume); delete state.episodeCancellationResume;
    assert.deepEqual(state, JSON.parse(before.find(b => b.id === c.id)!.state_json));
  }
  const restored = children(f); resumeEpisodePipeline(f.ep.id);
  assert.deepEqual(children(f), restored, "重复点击不得重复恢复分镜或新建任务");
  assert.deepEqual(fingerprint("jobs"), jobs);
});

test("单独取消、人工暂停、完成、已替换镜头不被整集续跑复活，其他剧集不变", () => {
  const f = fixture("running", ["running", "cancelled", "paused", "completed"]), other = fixture();
  const foreign = children(other), protectedBefore = children(f).filter(c => c.status !== "running");
  cancelEpisodePipeline(f.ep.id);
  const old = children(f).find(c => c.status === "cancelled" && JSON.parse(c.state_json).episodeCancellation)!;
  run("UPDATE episode_shot_pipelines SET scope_shot_id='deleted-shot' WHERE id=?", old.id);
  resumeEpisodePipeline(f.ep.id);
  assert.equal(get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?", old.id)!.status, "cancelled");
  for (const c of protectedBefore) assert.deepEqual(children(f).find(x => x.id === c.id), c);
  assert.deepEqual(children(other), foreign);
});

test("未标记来源的全取消分镜显式显示阻断，不再假运行或派发任务", async () => {
  const f = fixture("cancelled", ["cancelled", "cancelled"]), jobs = fingerprint("jobs");
  const result = resumeEpisodePipeline(f.ep.id)!;
  assert.equal(result.status, "attention"); assert.equal(result.error?.code, "PIPELINE_CANCELLED_CHECKPOINTS");
  assert.match(result.message, /2 镜已取消/);
  await tickEpisodePipelines("http://unused.invalid");
  assert(children(f).every(c => c.status === "cancelled")); assert.deepEqual(fingerprint("jobs"), jobs);
});

test("过期轮次的取消来源不能授权恢复当前分镜", () => {
  const f = fixture("cancelled", ["cancelled"]), c = children(f)[0];
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson({ episodeCancellation: {
    version: 1, runId: "old-run", cancelledAt: "2026-09-29", previousStatus: "running" } }), c.id);
  assert.equal(resumeEpisodePipeline(f.ep.id)!.status, "attention");
  assert.equal(children(f)[0].status, "cancelled");
});

test("旧取消清掉指针后仍接回本镜原付费回执，不复活已取消 Job 或覆盖其他镜任务", () => {
  const f = fixture("running", ["running"]), c = children(f)[0], jobId = newId("job");
  run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES(?,?,'image','image-codex-local','{}','shot',?,'{}','cancelled','2026-10-01')`, jobId, f.drama.id, f.shots[0].id);
  run("UPDATE episode_shot_pipelines SET active_job_id=? WHERE id=?", jobId, c.id);
  cancelEpisodePipeline(f.ep.id);
  run("UPDATE episode_shot_pipelines SET active_job_id=NULL WHERE id=?", c.id);
  const jobs = fingerprint("jobs");
  resumeEpisodePipeline(f.ep.id);
  assert.equal(children(f)[0].active_job_id, jobId); assert.deepEqual(fingerprint("jobs"), jobs);
});

test("任何分镜更新失败，父级与此前已恢复的镜头及事件全部回退", () => {
  const f = fixture(); cancelEpisodePipeline(f.ep.id);
  const tables = ["episode_pipelines", "episode_shot_pipelines", "automation_runtime_events", "jobs"];
  const before = tables.map(fingerprint), last = children(f).at(-1)!;
  db.exec(`CREATE TRIGGER fail_episode_resume BEFORE UPDATE ON episode_shot_pipelines
    WHEN NEW.id='${last.id}' AND NEW.status='running' BEGIN SELECT RAISE(ABORT,'injected checkpoint failure'); END`);
  try { assert.throws(() => resumeEpisodePipeline(f.ep.id), /injected checkpoint failure/); }
  finally { db.exec("DROP TRIGGER fail_episode_resume"); }
  assert.deepEqual(tables.map(fingerprint), before);
});

test("已有优选关键帧恢复后停在人工确认，不生成视频且原文件保留", () => {
  const f = fixture("running", ["running"]), s = f.shots[0];
  const path = join(dir, `${s.id}.png`); writeFileSync(path, "existing-keyframe");
  const a = createShotAsset({ dramaId: f.drama.id, shotId: s.id, kind: "image", mime: "image/png", path, bytes: 17, sha256: s.id });
  selectAsset(s.id, a.id); const assets = fingerprint("assets"), jobs = fingerprint("jobs");
  cancelEpisodePipeline(f.ep.id); const result = resumeEpisodePipeline(f.ep.id)!;
  assert.equal(result.status, "paused"); assert.equal(result.stage, "keyframe-review");
  assert.equal(children(f)[0].status, "paused"); assert.equal(children(f)[0].stage, "keyframe-review");
  assert.deepEqual(fingerprint("assets"), assets); assert.deepEqual(fingerprint("jobs"), jobs);
});

test("没有 Job 的逐镜等待仍进入任务中心执行摘要，显示真实原因与更新时间", () => {
  const f = fixture("running", ["running", "attention"]);
  const p = getPipelineExecutionSnapshot(f.drama.id).pipelines.find(p => p.id === f.p.id)!;
  assert.equal(p.checkpoints!.length, 2); assert(p.checkpoints!.every(c => c.activeJobId === null));
  assert(p.checkpoints!.some(c => c.shotCode === "SH001" && c.status === "running" && c.message.includes("等待前镜")));
  run("UPDATE episode_pipelines SET status='paused' WHERE id=?", f.p.id);
  const paused = getPipelineExecutionSnapshot(f.drama.id).pipelines.find(p => p.id === f.p.id)!;
  assert(paused.checkpoints!.every(c => c.status === "paused" && c.message.startsWith("整集已暂停")));
});

test("整集续跑摘要将无任务的承接等待与实际可推进镜头分开计数", () => {
  const f = fixture("running", ["running", "running"]);
  setSceneRelation(f.shots[1].id, "continuous");
  const result = resumeEpisodePipeline(f.ep.id)!;
  assert.match(result.message, /1 镜独立推进/);
  assert.match(result.message, /1 镜等待前镜/);
  assert.doesNotMatch(result.message, /2 镜独立推进/);
  assert.equal(result.status, "running", "首镜仍可工作，不能因后镜等待停掉整集");
});
