import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { spawnSync } from "node:child_process";
import type { WaitCategory } from "./execution-metrics.ts";
const directory = mkdtempSync(join(tmpdir(), "starforge-execution-metrics-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, run, get, toJson } = await import("../db.ts");
const { createDrama, createEpisode } = await import("../domain.ts");
const { observePipelineExecution, executionMetricsSnapshot } = await import("./execution-metrics.ts");
const { planRecoveryIssue } = await import("./recovery-policy.ts");
const { startEpisodePipeline, pauseEpisodePipeline, cancelEpisodePipeline } = await import("./episode-pipeline.ts");
const { api } = await import("../api.ts");
type Row = Parameters<typeof observePipelineExecution>[0];
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
const base = Date.parse("2026-09-30T00:00:00Z");
let sequence = 0;
function fixture() {
  const n = ++sequence, at = new Date(base).toISOString();
  const drama = createDrama({ title: `统计${n}` }), episode = createEpisode({ dramaId: drama.id, code: "E01", title: "开端" });
  const row: Row = { id: `pipe_metric_${n}`, episode_id: episode.id, run_id: `run_metric_${n}`, status: "running", stage: "generate-keyframes",
    config_json: toJson({ executionMode: "end-to-end", runScope: "production" }), state_json: "{}", active_job_id: null };
  run(`INSERT INTO episode_pipelines(id,episode_id,run_id,status,stage,config_json,state_json,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)`, row.id, row.episode_id, row.run_id, row.status, row.stage, row.config_json, row.state_json, at, at);
  return { row, drama, episode };
}
function observe(row: Row, ms: number, options: { fresh?: boolean; hint?: WaitCategory } = {}) {
  if (!row.scope_shot_id) run("UPDATE episode_pipelines SET run_id=?,status=?,stage=?,state_json=?,active_job_id=? WHERE id=?",
    row.run_id, row.status, row.stage, row.state_json, row.active_job_id, row.id);
  observePipelineExecution(row, { ...options, now: base + ms });
}
const count = () => get<{ n: number }>("SELECT total_changes() n")!.n;

test("新运行与历史中途接管区分，子镜完成不等于交付，换轮次关闭旧等待", () => {
  const f = fixture(); observe(f.row, 0, { fresh: true, hint: "scheduler" });
  const child = { ...f.row, id: "child_metric", parent_pipeline_id: f.row.id, scope_shot_id: "shot_metric", status: "completed", stage: "create-assembly" };
  observe(child, 1000);
  let result = executionMetricsSnapshot(f.drama.id, base + 2000);
  assert.deepEqual(result.runs.map(x => ({ ...x })), [{ coverage: "from-start", status: "running", delivered: 0, count: 1 }]);
  f.row.run_id += "_next"; observe(f.row, 2000, { fresh: true });
  result = executionMetricsSnapshot(f.drama.id, base + 9000);
  assert.equal(result.runs.find(x => x.status === "superseded")?.count, 1);
  assert.equal(result.targetTimeMs.episode.scheduler, 2000);
  const historical = fixture(); observe(historical.row, 4000);
  observe(historical.row, 6000, { fresh: true });
  assert.equal(executionMetricsSnapshot(historical.drama.id).runs[0].coverage, "partial", "不能事后把中途观察冒充完整运行");
});

test("等待按目标分层累加；暂停、取消、恢复、时钟回退和重复心跳不重复计时", () => {
  const f = fixture(); observe(f.row, 0, { fresh: true, hint: "child-work" });
  const child = { ...f.row, id: "child_wait", parent_pipeline_id: f.row.id, scope_shot_id: "shot_wait", state_json: toJson({ dependencyWait: { reason: "前镜" } }) };
  observe(child, 1000);
  observe({ ...child, scope_shot_id: "shot_already_finished", status: "completed", state_json: "{}" }, 1000);
  const unchanged = count();
  observePipelineExecution(child, { now: base + 3000 }); assert.equal(count(), unchanged, "不变心跳不写库");
  f.row.status = "paused"; observe(f.row, 4000);
  let result = executionMetricsSnapshot(f.drama.id, base + 7000);
  assert.equal(result.targetTimeMs.shot.dependency, 3000); assert.equal(result.targetTimeMs.shot["manual-pause"], 3000);
  assert.equal(result.targetTimeMs.episode["child-work"], 4000);
  f.row.status = "running"; observe(f.row, 8000);
  child.state_json = "{}"; observe(child, 8000);
  observe(child, 7000, { hint: "scheduler" });
  f.row.status = "cancelled"; observe(f.row, 10000);
  const finishedChild = get<{ category: string }>("SELECT category FROM automation_wait_observations WHERE run_id=? AND target_key='shot_already_finished'", f.row.run_id)!;
  assert.equal(finishedChild.category, "closed", "已完成子镜不因父级暂停重新累计等待");
  const stopped = executionMetricsSnapshot(f.drama.id, base + 10000);
  assert.deepEqual(executionMetricsSnapshot(f.drama.id, base + 90000).targetTimeMs, stopped.targetTimeMs);
  assert.ok(Object.values(stopped.targetTimeMs.shot).every(n => n >= 0));
  const n = count(); observePipelineExecution(child, { now: base + 11000 }); assert.equal(count(), n, "暂停取消父级拒绝子级迟到观察");
  observePipelineExecution({ ...f.row, status: "running" }, { now: base + 12000 }); assert.equal(count(), n, "迟到父级快照也不能复活统计");
});

test("恢复按问题/输入/首次出现去重，父子镜像和输入更换不冒充成功", () => {
  const f = fixture();
  const issue = planRecoveryIssue({ key: "shot:review", runId: f.row.run_id, inputVersion: "v1", code: "KEYFRAME_IMAGE_QC_ERROR", message: "private review" }, undefined, base);
  f.row.state_json = toJson({ activeRecoveryKey: issue.key, recoveryIssues: { [issue.key]: issue } }); observe(f.row, 0, { fresh: true });
  const child = { ...f.row, id: "child_recovery", parent_pipeline_id: f.row.id, scope_shot_id: "shot_recovery" }; observe(child, 1000);
  assert.equal(executionMetricsSnapshot(f.drama.id).recoveries.reduce((n, x) => n + x.count, 0), 1);
  f.row.state_json = "{}"; observe(f.row, 2000);
  assert.equal(executionMetricsSnapshot(f.drama.id).recoveries[0].status, "retry_at");
  issue.status = "resolved"; issue.resolvedAt = new Date(base + 3000).toISOString();
  child.state_json = toJson({ recoveryIssues: { [issue.key]: issue } }); observe(child, 3000);
  assert.equal(executionMetricsSnapshot(f.drama.id).recoveries[0].resolution_evidence, null, "普通清理不证明成功");
  issue.resolutionEvidence = "stage-advanced"; child.state_json = toJson({ recoveryIssues: { [issue.key]: issue } }); observe(child, 4000);
  assert.equal(executionMetricsSnapshot(f.drama.id).recoveries[0].resolution_evidence, "stage-advanced");
  observe(f.row, 5000); // Missing or stale parent mirror must not erase recovery proof.
  const old = { ...issue, status: "retry_at", resolutionEvidence: undefined };
  f.row.state_json = toJson({ recoveryIssues: { [issue.key]: old } }); observe(f.row, 6000);
  assert.equal(executionMetricsSnapshot(f.drama.id).recoveries[0].status, "resolved");
  const second = planRecoveryIssue({ ...issue, inputVersion: "v2" }, undefined, base + 7000);
  f.row.state_json = toJson({ recoveryIssues: { [issue.key]: second } }); observe(f.row, 7000);
  const summary = executionMetricsSnapshot(f.drama.id);
  assert.equal(summary.recoveries.reduce((n, x) => n + x.count, 0), 2);
  assert.ok(!JSON.stringify(summary).includes("private review")); assert.equal(summary.unattendedCompletionRate, null);
});

test("队列与供应商等待随原任务状态切换；终检证据缺失/部分完成不计已交付", () => {
  const f = fixture(), at = new Date(base).toISOString(), id = `job_metric_${sequence}`;
  run(`INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES(?,'video','test','{}','episode',?,'{}','queued',?)`, id, f.episode.id, at);
  f.row.active_job_id = id; observe(f.row, 0, { fresh: true });
  run("UPDATE jobs SET status='running' WHERE id=?", id); observe(f.row, 1000);
  run("UPDATE jobs SET remote_task_id='submitted-original' WHERE id=?", id); observe(f.row, 2000);
  f.row.status = "completed"; observe(f.row, 3000);
  let summary = executionMetricsSnapshot(f.drama.id, base + 9000);
  assert.equal(summary.targetTimeMs.episode["job-queue"], 1000); assert.equal(summary.targetTimeMs.episode.provider, 1000);
  assert.equal(summary.targetTimeMs.episode["platform-result"], 1000); assert.equal(summary.runs[0].delivered, 0);
  f.row.state_json = toJson({ completionTarget: "subtitled-final", deliveryQc: { masterReady: true, subtitleReady: true, subtitleStale: false }, partialCompletion: true });
  observe(f.row, 4000); assert.equal(executionMetricsSnapshot(f.drama.id).runs[0].delivered, 0);
  f.row.state_json = f.row.state_json.replace('"partialCompletion":true', '"partialCompletion":false'); observe(f.row, 5000);
  assert.equal(executionMetricsSnapshot(f.drama.id).runs[0].delivered, 1);
});

test("实际启动/暂停/取消入口记录生命周期；指标GET只读且按剧隔离", async () => {
  const drama = createDrama({ title: "真实业务入口" }), episode = createEpisode({ dramaId: drama.id, code: "E01", title: "测试" });
  startEpisodePipeline(episode.id, { executionMode: "end-to-end" });
  assert.equal(executionMetricsSnapshot(drama.id).runs[0].coverage, "from-start");
  pauseEpisodePipeline(episode.id); assert.equal(executionMetricsSnapshot(drama.id).runs[0].status, "paused");
  cancelEpisodePipeline(episode.id); assert.equal(executionMetricsSnapshot(drama.id).runs[0].status, "cancelled");
  const n = count();
  for (const method of ["GET", "HEAD"]) {
    const response = await api.request(`/runtime/automation/metrics?dramaId=${drama.id}`, { method });
    assert.equal(response.status, 200); await response.text();
  }
  assert.equal(count(), n);
  assert.equal(executionMetricsSnapshot("dra_nonexistent").runs.length, 0);
});

test("人工启动不算中途介入，自动业务控制不记人工；人工取消单独可追溯", async () => {
  const f = fixture();
  // Start through the actual HTTP control entry. This is a fresh observation of an
  // existing run, so it cannot claim full historical coverage.
  observe(f.row, 0);
  const response = await api.request(`/episodes/${f.episode.id}/pipeline/start`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(response.status, 202, await response.text());
  assert.equal(executionMetricsSnapshot(f.drama.id).manualControls.length, 0);
  const auto = await api.request(`/episodes/${f.episode.id}/pipeline/pause`, { method: "POST",
    headers: { "x-kernel-pipeline-id": f.row.id, "x-kernel-pipeline-run": f.row.run_id } });
  assert.equal(auto.status, 200); assert.equal(executionMetricsSnapshot(f.drama.id).manualControls.length, 0);
  const manual = await api.request(`/episodes/${f.episode.id}/pipeline/cancel`, { method: "POST" });
  assert.equal(manual.status, 200);
  assert.deepEqual(executionMetricsSnapshot(f.drama.id).manualControls.map(x => ({ ...x })), [{ kind: "manual-cancel", count: 1 }]);
});

test("独立进程读取保留已结算等待及运行证据，不依赖进程内计数器", () => {
  const f = fixture(); observe(f.row, 0, { fresh: true, hint: "scheduler" });
  f.row.status = "cancelled"; observe(f.row, 2500);
  const before = executionMetricsSnapshot(f.drama.id, base + 5000);
  const script = `const {executionMetricsSnapshot}=await import('./src/pipeline/execution-metrics.ts');console.log(JSON.stringify(executionMetricsSnapshot(${JSON.stringify(f.drama.id)},${base + 5000})));`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), env: process.env, encoding: "utf8", timeout: 15000, windowsHide: true });
  assert.equal(child.status, 0, child.stderr); assert.deepEqual(JSON.parse(child.stdout), JSON.parse(JSON.stringify(before)));
});
