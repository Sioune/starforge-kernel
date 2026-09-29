import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-media-leases-"));
process.env.KERNEL_DATA_DIR = dir;
process.env.KERNEL_MEDIA_RESOURCE_UNITS = "2";
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode } = await import("../domain.ts");
const { startEpisodePipeline } = await import("../pipeline/episode-pipeline.ts");
const { withJobBusinessOwner } = await import("../engine/job-business-owner.ts");
const { withMediaWork, listMediaWork, recoverInterruptedMediaWork, assertMediaWorkCurrent } = await import("./media-work.ts");
const { runObservedProcess } = await import("./process-watchdog.ts");
const { acquireMediaResources, mediaResourceSnapshot } = await import("./media-resource-budget.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
async function until(condition: () => boolean) {
  const deadline = Date.now() + 8000;
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(condition(), "condition reached before deadline");
}
async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true, stdio: "ignore" });
  const pid = child.pid!;
  await new Promise<void>((resolve, reject) => { child.on("error", reject); child.on("close", () => resolve()); });
  return pid;
}
function oldLease(id: string, pid: number, children: unknown[] = []) {
  run(`INSERT INTO media_work_runs(id,work_key,kind,target_id,input_version,status,phase,owner_token,owner_pid,child_processes_json,created_at,heartbeat_at)
    VALUES(?,?,'restart',?,'old','running','processing','old-owner',?,?,?,?)`, id, id, id, pid, toJson(children), "2000-01-01", "2000-01-01");
}

test("真实 FFmpeg 跨类型并发共享资源额度，等待可见、事件循环响应且执行记录落库", async () => {
  let peak = 0, queued = false, ticks = 0;
  const pulse = setInterval(() => { const snap = mediaResourceSnapshot(); peak = Math.max(peak, snap.used); queued ||= snap.waiting > 0; ticks++; }, 5);
  try {
    await Promise.all(["assembly", "subtitle", "reference", "recap"].map((kind, index) => withMediaWork(kind, `test-${index}`, "v1", async progress => {
      progress("fixture");
      const path = join(dir, `${kind}.mp4`);
      await runObservedProcess(FFMPEG_EXECUTABLE, ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i",
        "color=c=blue:s=64x64:r=8:d=0.35", "-threads", "1", "-y", path], { timeoutMs: 8000, idleTimeoutMs: 5000 });
      assert.ok(existsSync(path));
    })));
    assert.ok(peak > 0 && peak <= 2); assert.equal(queued, true); assert.ok(ticks > 10);
    assert.equal(listMediaWork().filter(w => w.targetId.startsWith("test-") && w.status === "succeeded").length, 4);
    const changes = get<{ n: number }>("SELECT total_changes() n")!.n;
    listMediaWork(); assert.equal(get<{ n: number }>("SELECT total_changes() n")!.n, changes, "status read is read-only");
    assert.deepEqual(mediaResourceSnapshot(), { limit: 2, used: 0, waiting: 0 });
  } finally { clearInterval(pulse); }
});

test("等待资源时取消所属流水线，不启动进程、不产出文件，也不占用剩余槽位", async () => {
  const drama = createDrama({ title: "媒体取消" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "取消" });
  startEpisodePipeline(episode.id, {});
  const pipeline = get<{ id: string; run_id: string }>("SELECT id,run_id FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const release = await acquireMediaResources(2);
  const path = join(dir, "must-not-exist");
  const pending = withJobBusinessOwner({ pipelineId: pipeline.id, runId: pipeline.run_id }, () => withMediaWork("cancel", episode.id, "v1", async () => {
    await runObservedProcess(process.execPath, ["-e", `require('fs').writeFileSync(${JSON.stringify(path)},'bad')`], { timeoutMs: 3000, idleTimeoutMs: 3000, resourceUnits: 2 });
  }));
  const rejected = assert.rejects(pending, /取消|中止|暂停/);
  try {
    await until(() => mediaResourceSnapshot().waiting === 1);
    assert.equal(listMediaWork().find(w => w.targetId === episode.id)?.phase, "waiting_resource");
    run("UPDATE episode_pipelines SET status='cancelled' WHERE id=?", pipeline.id);
    await rejected;
    assert.equal(existsSync(path), false); assert.equal(mediaResourceSnapshot().waiting, 0);
    assert.equal(listMediaWork().find(w => w.targetId === episode.id)?.status, "cancelled");
  } finally { release(); }
});

test("同目标不同版本不能同时覆盖输出；进程号落档并在真实退出后清除", async () => {
  const pending = withMediaWork("exclusive", "target", "v1", async () => runObservedProcess(process.execPath,
    ["-e", "setTimeout(()=>{},600)"], { timeoutMs: 3000, idleTimeoutMs: 3000 }));
  await until(() => Boolean(get<{ child_processes_json: string }>("SELECT child_processes_json FROM media_work_runs WHERE kind='exclusive'")?.child_processes_json.includes("pid")));
  await assert.rejects(withMediaWork("exclusive", "target", "v2", async () => { throw new Error("must not execute"); }),
    (e: Error & { code?: string }) => e.code === "MEDIA_WORK_BUSY");
  await pending;
  assert.equal(get<{ child_processes_json: string }>("SELECT child_processes_json FROM media_work_runs WHERE kind='exclusive'")!.child_processes_json, "[]");
});

test("死进程记录可由原业务重接；过期心跳但仍活着的持有者不能被抢占", async () => {
  const dead = await exitedPid(); oldLease("dead", dead);
  await withMediaWork("restart", "dead", "v2", async () => "recovered");
  assert.equal(get<{ status: string }>("SELECT status FROM media_work_runs WHERE id='dead'")!.status, "interrupted");
  oldLease("alive", process.pid);
  await assert.rejects(withMediaWork("restart", "alive", "v2", async () => "wrong"), (e: Error & { code?: string }) => e.code === "MEDIA_WORK_BUSY");
  assert.equal(get<{ status: string }>("SELECT status FROM media_work_runs WHERE id='alive'")!.status, "running");
  run("UPDATE media_work_runs SET status='cancelled' WHERE id='alive'");
});

test("Node 持有者已死但媒体子进程尚活时，启动恢复不能抢跑", async () => {
  const dead = await exitedPid(); oldLease("orphan-child", dead, [{ pid: process.pid, registeredAt: Date.now() }]);
  assert.equal(await recoverInterruptedMediaWork(), 0);
  await assert.rejects(withMediaWork("restart", "orphan-child", "v2", async () => "wrong"), (e: Error & { code?: string }) => e.code === "MEDIA_WORK_BUSY");
  run("UPDATE media_work_runs SET child_processes_json='[]' WHERE id='orphan-child'");
  assert.equal(await recoverInterruptedMediaWork(), 1);
});

test("真实服务崩溃：另一个进程不能抢占，遗留子进程退出后从原目标重新接回", async () => {
  const stopFile = join(dir, "release-orphan");
  const worker = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/media-crash-worker.ts", import.meta.url)), stopFile],
    { env: process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<void>((resolve, reject) => { worker.once("error", reject); worker.once("exit", () => resolve()); });
  let ready = false, diagnostics = "", reportedPid = 0;
  worker.stdout.on("data", chunk => { const match = /CHILD_READY:(\d+)/.exec(String(chunk)); if (match) { ready = true; reportedPid = Number(match[1]); } });
  worker.stderr.on("data", chunk => { diagnostics += String(chunk); });
  try {
    await until(() => ready || worker.exitCode !== null);
    assert.ok(ready, diagnostics);
    const receipt = get<{ id: string; child_processes_json: string }>("SELECT id,child_processes_json FROM media_work_runs WHERE kind='crash-fixture'")!;
    const childPid = JSON.parse(receipt.child_processes_json)[0]?.pid;
    assert.ok(childPid > 0);
    assert.equal(childPid, reportedPid, receipt.child_processes_json);
    await assert.rejects(withMediaWork("crash-fixture", "crash-target", "v2", async () => "must not run"),
      (e: Error & { code?: string }) => e.code === "MEDIA_WORK_BUSY");
    writeFileSync(`${stopFile}.crash`, "crash"); await exited;
    assert.equal(worker.exitCode, 77);
    process.kill(childPid, 0); // Confirm the orphan is genuinely still alive.
    assert.equal(await recoverInterruptedMediaWork(), 0);
    await assert.rejects(withMediaWork("crash-fixture", "crash-target", "v2", async () => "must not run"),
      (e: Error & { code?: string }) => e.code === "MEDIA_WORK_BUSY");
    writeFileSync(stopFile, "finish");
    await until(() => { try { process.kill(childPid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; } });
    assert.equal(await withMediaWork("crash-fixture", "crash-target", "v2", async () => "recovered"), "recovered");
    assert.equal(get<{ status: string }>("SELECT status FROM media_work_runs WHERE id=?", receipt.id)!.status, "interrupted");
  } finally {
    writeFileSync(stopFile, "finish");
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    await exited;
  }
});

test("子进程记录损坏不能视作空列表放行重复执行", async () => {
  const dead = await exitedPid();
  for (const [index, value] of ["broken-json", "null", "{}", "[null]"].entries()) {
    const id = `corrupt-${index}`; oldLease(id, dead);
    run("UPDATE media_work_runs SET child_processes_json=? WHERE id=?", value, id);
    await assert.rejects(withMediaWork("restart", id, "v2", async () => "wrong"),
      (e: Error & { code?: string }) => e.code === "MEDIA_WORK_BUSY");
    run("UPDATE media_work_runs SET status='cancelled' WHERE id=?", id);
  }
});

test("执行回执被替换后晚到结果不得提交，旧执行也不能覆盖新回执", async () => {
  let release!: () => void, entered = false;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const path = join(dir, "stale-output");
  const pending = withMediaWork("fence", "same-target", "v1", async () => {
    entered = true; await wait; assertMediaWorkCurrent(); writeFileSync(path, "wrong");
  });
  const rejected = assert.rejects(pending, /回执已失效/);
  await until(() => entered);
  run("UPDATE media_work_runs SET owner_token='replacement' WHERE kind='fence'"); release(); await rejected;
  assert.equal(existsSync(path), false);
  assert.equal(get<{ status: string }>("SELECT status FROM media_work_runs WHERE kind='fence'")!.status, "running");
  run("UPDATE media_work_runs SET status='cancelled' WHERE kind='fence'");
});

test("等待资源的时间不算媒体进程执行超时", async () => {
  const release = await acquireMediaResources(2);
  const pending = runObservedProcess(process.execPath, ["-e", "process.stdout.write('done')"], { timeoutMs: 500, idleTimeoutMs: 500, resourceUnits: 2 });
  await new Promise(resolve => setTimeout(resolve, 600)); release(); await pending;
  assert.deepEqual(mediaResourceSnapshot(), { limit: 2, used: 0, waiting: 0 });
});

test("页面缩略图也受跨类型资源额度约束，不绕过正在运行的媒体任务", async () => {
  const { thumbnail } = await import("../media/thumbnails.ts");
  const path = join(dir, "thumbnail-source.ppm");
  writeFileSync(path, Buffer.concat([Buffer.from("P6\n64 64\n255\n"), Buffer.alloc(64 * 64 * 3, 128)]));
  const release = await acquireMediaResources(2);
  const pending = thumbnail(path, 256);
  try {
    await until(() => mediaResourceSnapshot().waiting === 1);
    assert.equal(mediaResourceSnapshot().used, 2);
  } finally { release(); }
  assert.ok(existsSync(await pending));
  assert.deepEqual(mediaResourceSnapshot(), { limit: 2, used: 0, waiting: 0 });
});

test("取消等待中的实际总装 QC 不得把技术取消写成素材损坏并覆盖原审核", async () => {
  const { runQc } = await import("../assembly/assembly.ts");
  const drama = createDrama({ title: "QC 取消保护" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "不写回" });
  const stamp = new Date().toISOString();
  const path = join(dir, "qc-source.mp4"); writeFileSync(path, "probe must not start");
  run("INSERT INTO shots(id,episode_id,code,title,ord,created_at,updated_at) VALUES('shot_qc_cancel',?,'SH001','取消',1,?,?)", episode.id, stamp, stamp);
  run("INSERT INTO assets(id,drama_id,shot_id,kind,mime,path,selected,created_at) VALUES('asset_qc_cancel',?,'shot_qc_cancel','video','video/mp4',?,1,?)", drama.id, path, stamp);
  run("INSERT INTO assemblies(id,episode_id,title,edl_json,qc_json,status,created_at,updated_at) VALUES('asm_qc_cancel',?,'取消',?,?,'ready',?,?)", episode.id,
    toJson({ version: 1, clips: [{ id: "clip", shotId: "shot_qc_cancel", assetId: "asset_qc_cancel", sourceInMs: 0, sourceOutMs: 1000 }] }), '{"original":true}', stamp, stamp);
  startEpisodePipeline(episode.id, {});
  const pipeline = get<{ id: string; run_id: string }>("SELECT id,run_id FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const release = await acquireMediaResources(2);
  const pending = withJobBusinessOwner({ pipelineId: pipeline.id, runId: pipeline.run_id }, () => runQc("asm_qc_cancel"));
  const rejected = assert.rejects(pending, /取消|中止|暂停/);
  try {
    await until(() => mediaResourceSnapshot().waiting === 1);
    run("UPDATE episode_pipelines SET status='cancelled' WHERE id=?", pipeline.id);
    await rejected;
    assert.deepEqual({ ...get<{ qc_json: string; status: string; updated_at: string }>("SELECT qc_json,status,updated_at FROM assemblies WHERE id='asm_qc_cancel'") },
      { qc_json: '{"original":true}', status: "ready", updated_at: stamp });
  } finally { release(); }
});
