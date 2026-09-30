import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-media-timing-"));
process.env.KERNEL_DATA_DIR = directory;
// The release test preload owns and closes the isolated machine ledger. Keeping
// its open Windows handle out of the business fixture permits normal cleanup.
if (!process.env.KERNEL_MEDIA_RESOURCE_DB) throw new Error("Run with scripts/test-runtime-isolation.mjs; never use the live media ledger");
process.env.KERNEL_MEDIA_RESOURCE_UNITS = "2";
const { db, get, all, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode } = await import("../domain.ts");
const { startEpisodePipeline } = await import("../pipeline/episode-pipeline.ts");
const { observePipelineExecution, executionMetricsSnapshot } = await import("../pipeline/execution-metrics.ts");
const { withJobBusinessOwner } = await import("../engine/job-business-owner.ts");
const { beginMediaProcessTiming, mediaProcessTimingSnapshot } = await import("./media-process-metrics.ts");
const { withMediaWork, recoverInterruptedMediaWork } = await import("./media-work.ts");
const { runObservedProcess } = await import("./process-watchdog.ts");
const { acquireMediaResources, mediaResourceSnapshot } = await import("./media-resource-budget.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
const base = Date.now(); let sequence = 0;
function fixture() {
  const drama = createDrama({ title: `进程统计${++sequence}` }), episode = createEpisode({ dramaId: drama.id, code: "E01", title: "统计" });
  startEpisodePipeline(episode.id, { executionMode: "end-to-end" });
  const row = get<Parameters<typeof observePipelineExecution>[0]>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  run("DELETE FROM automation_wait_observations WHERE run_id=?", row.run_id); // Deterministic observation clock starts below.
  return { drama, episode, row, owner: { pipelineId: row.id, runId: row.run_id } };
}
function receipt(f: ReturnType<typeof fixture>, id: string, heartbeat = base, pid = process.pid) {
  run(`INSERT INTO media_work_runs(id,work_key,kind,target_id,input_version,status,phase,owner_token,owner_pid,business_owner_json,created_at,heartbeat_at)
    VALUES(?,?,'timing-fixture',?,'v1','running','processing','timing-owner',?,?,?,?)`,
    id, id, `${f.episode.id}:${id}`, pid, toJson(f.owner), new Date(base).toISOString(), new Date(heartbeat).toISOString());
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 12000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check(), "target live receipt reached");
}

test("资源等待、启动准备、实际执行互斥；排队不再当执行，重复回执与回退时钟不重计", () => {
  const f = fixture(); receipt(f, "exact"); let at = base;
  const timing = beginMediaProcessTiming("exact", "timing-owner", "C:/private/ffmpeg.exe", 2, () => at);
  observePipelineExecution(f.row, { now: base });
  assert.equal(get<{ category: string }>("SELECT category FROM automation_wait_observations WHERE run_id=? AND target_key='@episode'", f.row.run_id)?.category, "media-resource-queue");
  at += 100; timing.acquired(); observePipelineExecution(f.row, { now: at });
  at += 50; timing.started(); observePipelineExecution(f.row, { now: at });
  at += 350; timing.finished("succeeded"); timing.finished("failed"); at = base - 100; timing.started();
  const value = mediaProcessTimingSnapshot(f.drama.id, base + 20000);
  assert.equal(value.resourceWaitMs, 100); assert.equal(value.startupMs, 50); assert.equal(value.executionMs, 350);
  assert.equal(value.processes, 1); assert.equal(value.boundedProcesses, 0);
  assert.equal(value.phases[0].phase, "succeeded"); assert.ok(!JSON.stringify(value).includes("private"));
  const waits = executionMetricsSnapshot(f.drama.id, base + 500).targetTimeMs.episode;
  assert.equal(waits["media-resource-queue"], 100); assert.equal(waits["media-process-startup"], 50); assert.equal(waits["local-render"], 350);
});

test("真实 FFmpeg 资源排队与执行分开落档，嵌套工作只计一次，读取不写库", async () => {
  const f = fixture(), held = await acquireMediaResources(2), output = join(directory, "real.mp4");
  let ticks = 0; const pulse = setInterval(() => ticks++, 10);
  const pending = withJobBusinessOwner(f.owner, () => withMediaWork("timing-outer", f.episode.id, "v1", async () =>
    withMediaWork("timing-inner", f.episode.id, "v1", async () => runObservedProcess(FFMPEG_EXECUTABLE,
      ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=8:d=0.6", "-threads", "1", "-y", output],
      { timeoutMs: 12000, idleTimeoutMs: 8000 }))));
  try {
    await until(() => mediaResourceSnapshot().waiting === 1);
    await new Promise(resolve => setTimeout(resolve, 150));
    const queued = mediaProcessTimingSnapshot(f.drama.id);
    assert.equal(queued.processes, 1); assert.equal(queued.executionMs, 0); assert.ok(queued.resourceWaitMs >= 100);
    held(); await pending;
    assert.ok(existsSync(output)); assert.ok(ticks > 10);
    const value = mediaProcessTimingSnapshot(f.drama.id);
    const receipt = get<{ started_at_ms: number; finished_at_ms: number }>(`SELECT p.started_at_ms,p.finished_at_ms FROM media_process_observations p
      JOIN media_work_runs w ON w.id=p.work_id WHERE w.kind='timing-inner'`)!;
    assert.equal(value.processes, 1); assert.ok(receipt.started_at_ms > 0); assert.ok(receipt.finished_at_ms > receipt.started_at_ms);
    assert.equal(value.executionMs, receipt.finished_at_ms - receipt.started_at_ms, "measured real-process interval, not assumed media duration");
    assert.ok(value.resourceWaitMs >= 100);
    assert.equal(value.phases[0].phase, "succeeded");
    const changes = get<{ n: number }>("SELECT total_changes() n")!.n;
    executionMetricsSnapshot(f.drama.id); mediaProcessTimingSnapshot(f.drama.id);
    assert.equal(get<{ n: number }>("SELECT total_changes() n")!.n, changes);
    assert.equal(value.unmeasuredWorks, 1, "logical outer work is not a second process or fabricated duration");
    assert.deepEqual(mediaResourceSnapshot(), { limit: 2, used: 0, waiting: 0 });
  } finally { clearInterval(pulse); held(); await pending.catch(() => {}); }
});

test("等待中取消没有执行时间；启动失败没有伪造子进程时间；执行超时保留实际区间", async () => {
  const f = fixture(), held = await acquireMediaResources(2), controller = new AbortController();
  const pending = withJobBusinessOwner(f.owner, () => withMediaWork("timing-cancel", f.episode.id, "v1", async () =>
    runObservedProcess(process.execPath, ["-e", "process.exit(0)"], { timeoutMs: 3000, idleTimeoutMs: 3000, resourceUnits: 2, signal: controller.signal })));
  const rejected = assert.rejects(pending, /取消/);
  try { await until(() => mediaResourceSnapshot().waiting === 1); controller.abort(); await rejected; }
  finally { held(); }
  assert.equal(mediaProcessTimingSnapshot(f.drama.id).executionMs, 0);
  await assert.rejects(withJobBusinessOwner(f.owner, () => withMediaWork("timing-spawn", f.episode.id, "v1", async () =>
    runObservedProcess("starforge-no-such-media-executable", [], { timeoutMs: 3000, idleTimeoutMs: 3000, resourceUnits: 2 }))), /ENOENT/);
  assert.equal(mediaProcessTimingSnapshot(f.drama.id).executionMs, 0);
  await assert.rejects(withJobBusinessOwner(f.owner, () => withMediaWork("timing-timeout", f.episode.id, "v1", async () =>
    runObservedProcess(process.execPath, ["-e", "setInterval(()=>{},1000)"], { timeoutMs: 3000, idleTimeoutMs: 100, resourceUnits: 2 }))), /没有进度/);
  const value = mediaProcessTimingSnapshot(f.drama.id);
  assert.ok(value.executionMs >= 90); assert.equal(value.processes, 3);
  assert.equal(value.phases.find(p => p.phase === "cancelled")?.count, 1);
  assert.equal(value.phases.filter(p => p.phase === "failed").reduce((n, p) => n + p.count, 0), 2);
});

test("零额度身份辅助进程不覆盖排队阶段、不计媒体耗时，但仍登记并释放子进程执行权", async () => {
  const f = fixture();
  await withJobBusinessOwner(f.owner, () => withMediaWork("timing-control-probe", f.episode.id, "v1", async progress => {
    progress("waiting_resource");
    const pending = runObservedProcess(process.execPath, ["-e", "setTimeout(()=>process.exit(0),250)"],
      { timeoutMs: 5000, idleTimeoutMs: 5000, resourceUnits: 0 });
    try {
      await until(() => {
        const row = get<{ child_processes_json: string }>(
          "SELECT child_processes_json FROM media_work_runs WHERE kind='timing-control-probe' AND status='running'");
        return Boolean(row && JSON.parse(row.child_processes_json).length > 0);
      });
      const current = get<{ phase: string; child_processes_json: string }>(
        "SELECT phase,child_processes_json FROM media_work_runs WHERE kind='timing-control-probe' AND status='running'")!;
      assert.equal(current.phase, "waiting_resource", "control probe cannot make the blocked media task appear executing");
      assert.equal(JSON.parse(current.child_processes_json).length, 1, "control process remains fenced until its actual exit");
      assert.equal(mediaProcessTimingSnapshot(f.drama.id).processes, 0, "OS probes are not budgeted media processes");
    } finally { await pending; }
    const closed = get<{ phase: string; child_processes_json: string }>(
      "SELECT phase,child_processes_json FROM media_work_runs WHERE kind='timing-control-probe' AND status='running'")!;
    assert.equal(closed.phase, "waiting_resource"); assert.equal(closed.child_processes_json, "[]");
  }));
  assert.equal(mediaProcessTimingSnapshot(f.drama.id).processes, 0);
});

test("确定进程死亡后按最后心跳截断；过期心跳/坏日期不把离线时间冒充实际执行", async () => {
  const f = fixture(), child = spawn(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true, stdio: "ignore" });
  const pid = child.pid!; await new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("close", () => resolve()); });
  receipt(f, "dead-timing", base + 500, pid); let at = base;
  const timing = beginMediaProcessTiming("dead-timing", "timing-owner", "ffmpeg", 2, () => at);
  at += 100; timing.acquired(); at += 50; timing.started();
  await recoverInterruptedMediaWork();
  const first = mediaProcessTimingSnapshot(f.drama.id, base + 100000);
  assert.equal(first.boundedProcesses, 1); assert.equal(first.executionMs, 350);
  assert.deepEqual(mediaProcessTimingSnapshot(f.drama.id, base + 86400000), first);
  at = base + 99999; timing.finished("succeeded");
  assert.equal(mediaProcessTimingSnapshot(f.drama.id).phases[0].phase, "interrupted", "old owner cannot rewrite interrupted receipt");
  receipt(f, "stale-timing", base + 500);
  const stale = beginMediaProcessTiming("stale-timing", "timing-owner", "ffmpeg", 2, () => base);
  stale.acquired(); stale.started();
  const bounded = mediaProcessTimingSnapshot(f.drama.id, base + 100000);
  assert.equal(bounded.boundedProcesses, 2);
  assert.deepEqual(mediaProcessTimingSnapshot(f.drama.id, base + 86400000), bounded);
  run("UPDATE media_work_runs SET heartbeat_at='invalid' WHERE id='stale-timing'");
  assert.ok(Number.isFinite(mediaProcessTimingSnapshot(f.drama.id, base + 86400000).executionMs));
});

test("按原运行代次和剧隔离；旧媒体不补造时间；独立进程可只读取得持久回执", () => {
  const f = fixture(), other = fixture(); receipt(f, "scope-a"); receipt(other, "scope-b"); receipt(f, "legacy-no-timing");
  let at = base;
  const a = beginMediaProcessTiming("scope-a", "timing-owner", "ffprobe", 1, () => at);
  a.acquired(); a.started(); at += 100; a.finished("succeeded");
  const b = beginMediaProcessTiming("scope-b", "timing-owner", "python", 2, () => at);
  b.acquired(); b.started(); at += 500; b.finished("succeeded");
  const expected = mediaProcessTimingSnapshot(f.drama.id, at);
  assert.equal(expected.executionMs, 100); assert.equal(expected.unmeasuredWorks, 1);
  assert.equal(mediaProcessTimingSnapshot("dra_absent").processes, 0);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e",
    `const {mediaProcessTimingSnapshot}=await import('./src/runtime/media-process-metrics.ts');console.log(JSON.stringify(mediaProcessTimingSnapshot(${JSON.stringify(f.drama.id)},${at})));`],
    { cwd: process.cwd(), env: process.env, encoding: "utf8", timeout: 15000, windowsHide: true });
  assert.equal(child.status, 0, child.stderr); assert.deepEqual(JSON.parse(child.stdout), JSON.parse(JSON.stringify(expected)));
});

test("晚到旧执行不能回写新归属；逻辑工作已结束但缺结束回执不能继续增长执行时间", () => {
  const f = fixture(); receipt(f, "owner-replaced"); let at = base;
  const old = beginMediaProcessTiming("owner-replaced", "timing-owner", "ffmpeg", 2, () => at);
  at += 100; old.acquired(); at += 50; old.started();
  run("UPDATE media_work_runs SET owner_token='new-owner',heartbeat_at=? WHERE id='owner-replaced'", new Date(base + 9000).toISOString());
  const changes = get<{ n: number }>("SELECT total_changes() n")!.n;
  at += 1000; old.finished("succeeded");
  assert.equal(get<{ n: number }>("SELECT total_changes() n")!.n, changes);
  let value = mediaProcessTimingSnapshot(f.drama.id, base + 9500);
  assert.equal(value.executionMs, 0); assert.equal(value.boundedProcesses, 1, "replacement heartbeat is not old process evidence");
  receipt(f, "closed-with-missing-event", base + 600);
  const stopped = beginMediaProcessTiming("closed-with-missing-event", "timing-owner", "ffmpeg", 2, () => base);
  stopped.acquired(); stopped.started();
  run("UPDATE media_work_runs SET status='failed' WHERE id='closed-with-missing-event'");
  value = mediaProcessTimingSnapshot(f.drama.id, base + 9500);
  assert.equal(value.executionMs, 600); assert.equal(value.boundedProcesses, 2);
  assert.deepEqual(mediaProcessTimingSnapshot(f.drama.id, base + 86400000), value);
});

test("10万历史等待和2万进程统计仅返回聚合，按剧索引隔离，不增长写入或响应体", () => {
  const f = fixture(), at = new Date(base).toISOString();
  const wait = db.prepare("INSERT INTO automation_wait_observations(run_id,target_key,level,category,since_at,totals_json) VALUES(?,?,'shot','closed',?,?)");
  const observation = db.prepare(`INSERT INTO automation_run_observations(run_id,episode_id,drama_id,coverage,run_scope,execution_mode,observed_at,status)
    VALUES(?,? ,?,'partial','production','end-to-end',?,'completed')`);
  const work = db.prepare(`INSERT INTO media_work_runs(id,work_key,kind,target_id,input_version,status,phase,owner_token,owner_pid,business_owner_json,created_at,heartbeat_at)
    VALUES(?,?,'load','target','v1','succeeded','processing','load',1,?,?,?)`);
  const timing = db.prepare(`INSERT INTO media_process_observations(id,work_id,owner_token,run_id,executable_kind,resource_units,phase,queued_at_ms,acquired_at_ms,started_at_ms,finished_at_ms)
    VALUES(?,?,'load',?,'ffmpeg',2,'succeeded',0,100,150,500)`);
  db.exec("BEGIN");
  try {
    for (let i = 0; i < 100; i++) {
      const runId = `load-run-${i}`;
      observation.run(runId, f.episode.id, `dra_load_${i}`, at);
      for (let j = 0; j < 1000; j++) wait.run(runId, `target-${j}`, at, '{"scheduler":100,"provider":300}');
      for (let j = 0; j < 200; j++) {
        const id = `load-work-${i}-${j}`;
        work.run(id, id, toJson({ pipelineId: "historical", runId }), at, at); timing.run(id, id, runId);
      }
    }
    wait.run(f.row.run_id, "own-only", at, '{"scheduler":7,"provider":13}');
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  const changes = get<{ n: number }>("SELECT total_changes() n")!.n;
  const durations: number[] = [];
  for (let i = 0; i < 5; i++) { const start = performance.now(); const value = executionMetricsSnapshot(f.drama.id, base);
    durations.push(performance.now() - start); assert.equal(value.targetTimeMs.shot.provider, 13);
    assert.equal(value.mediaProcessTime.processes, 0); assert.ok(JSON.stringify(value).length < 10000); }
  const start = performance.now(), global = executionMetricsSnapshot(undefined, base), elapsed = performance.now() - start;
  assert.ok(global.targetTimeMs.shot.provider >= 30_000_000); assert.ok(global.mediaProcessTime.processes >= 20000);
  assert.ok(Math.max(...durations) < 1000); assert.ok(elapsed < 5000);
  assert.equal(get<{ n: number }>("SELECT total_changes() n")!.n, changes);
  const plan = all<{ detail: string }>(`EXPLAIN QUERY PLAN SELECT p.id FROM automation_run_observations r
    JOIN media_process_observations p ON p.run_id=r.run_id WHERE r.drama_id=?`, f.drama.id).map(x => x.detail).join(" ");
  assert.match(plan, /idx_automation_observation_drama/u); assert.match(plan, /idx_media_process_run/u);
  console.log(JSON.stringify({ benchmark: "automation-metrics", historicalWaits: 100000, processes: 20000, scopedMs: durations, globalMs: elapsed }));
});
