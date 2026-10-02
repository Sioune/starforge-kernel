import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { serve } from "@hono/node-server";

const directory = mkdtempSync(join(tmpdir(), "starforge-media-queue-"));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_MEDIA_RESOURCE_UNITS = "2";
process.env.KERNEL_DISTRIBUTION_POSTERS_DIR = join(directory, "posters");
const { db, get, run, nowIso, toJson } = await import("../db.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("./process-watchdog.ts");
const { withMediaWork, recoverInterruptedMediaWork } = await import("./media-work.ts");
const { acquireMediaResources, mediaResourceSnapshot } = await import("./media-resource-budget.ts");
const { queueAssemblyRender, tickAssemblyRender, recoverInterruptedAssemblyRenders } = await import("../assembly/assembly.ts");
const { assemblyRenderInputVersion } = await import("../assembly/render-input-version.ts");
const { queueAssemblySubtitleRender, tickAssemblySubtitleRender, recoverInterruptedSubtitleRenders } = await import("../assembly/subtitles.ts");
const { queueRecapRender, tickRecapRender, recoverInterruptedRecapRenders } = await import("../assembly/recap.ts");
const { queueManualVideoEdit, tickManualVideoEdits, recoverInterruptedManualVideoEdits } = await import("../shots/manual-video-edit.ts");
const { withJobBusinessOwner } = await import("../engine/job-business-owner.ts");
const { reconcileMediaQueueOwners } = await import("./media-queue-owner.ts");
const { startAssemblyAutomation, pauseEpisodePipeline, cancelEpisodePipeline, resumeEpisodePipeline,
  tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("../pipeline/episode-pipeline.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
seedProfilesIfEmpty();
const video = join(directory, "source.mp4"), image = join(directory, "source.png");
await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=96x128:r=12:d=1",
  "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "1", "-c:v", "libx264", "-c:a", "aac", video], { timeoutMs: 30_000 });
await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-i", video, "-frames:v", "1", image], { timeoutMs: 30_000 });
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

let serial = 0;
function fixture(dramaId?: string) {
  const n = ++serial, stamp = nowIso(), drama = dramaId ?? `dra_queue_${n}`, assembly = `asm_queue_${n}`;
  if (!get("SELECT id FROM dramas WHERE id=?", drama))
    run("INSERT INTO dramas(id,title,created_at,updated_at) VALUES(?,'队列公平性',?,?)", drama, stamp, stamp);
  for (const ord of [1, 2]) {
    const episode = `ep_queue_${n}_${ord}`, shot = `shot_queue_${n}_${ord}`;
    run("INSERT INTO episodes(id,drama_id,code,title,ord,created_at,updated_at) VALUES(?,?,?,'测试',?,?,?)", episode, drama,
      `E${dramaId ? n * 2 + ord : ord}`, dramaId ? n * 2 + ord : ord, stamp, stamp);
    run("INSERT INTO shots(id,episode_id,code,title,ord,created_at,updated_at) VALUES(?,?,'SH001','测试',1,?,?)", shot, episode, stamp, stamp);
    for (const kind of ["image", "video"]) run(`INSERT INTO assets(id,drama_id,shot_id,kind,mime,path,selected,width,height,duration_ms,created_at)
      VALUES(?,?,?,?,?,?,1,96,128,1000,?)`, `${kind}_${shot}`, drama, shot, kind, kind === "video" ? "video/mp4" : "image/png", kind === "video" ? video : image, stamp);
  }
  const episode = `ep_queue_${n}_2`, shot = `shot_queue_${n}_2`, asset = `video_${shot}`;
  const edl = toJson({ version: 1, clips: [{ id: `clip_${n}`, shotId: shot, assetId: asset, sourceInMs: 0, sourceOutMs: 1000,
    transitionIn: { type: "hard-cut", durationMs: 0 }, audioEnabled: true, speed: 1 }] });
  run(`INSERT INTO assemblies(id,episode_id,title,edl_json,canvas_width,canvas_height,fps,include_bgm,created_at,updated_at)
    VALUES(?,?,'队列测试',?,96,128,12,0,?,?)`, assembly, episode, edl, stamp, stamp);
  return { drama, assembly, episode, shot, asset, edl, stamp };
}
type Kind = "assembly-render" | "subtitle-render" | "recap-render" | "manual-video-edit";
const tables: Record<Kind, string> = { "assembly-render": "assembly_renders", "subtitle-render": "assembly_subtitle_tracks",
  "recap-render": "assembly_recaps", "manual-video-edit": "shot_video_edits" };
async function enqueue(kind: Kind, f = fixture()) {
  if (kind === "assembly-render") {
    const result = await queueAssemblyRender(f.assembly); assert.ok(result.ok);
    return { id: result.render.id, target: f.assembly };
  }
  if (kind === "subtitle-render") {
    const hash = createHash("sha256").update(f.edl).digest("hex"), renderId = `master_${f.assembly}`, trackId = `track_${f.assembly}`;
    run(`INSERT INTO assembly_renders(id,assembly_id,status,output_path,duration_ms,source_edl_hash,created_at,finished_at)
      VALUES(?,?,'succeeded',?,1000,?,?,?)`, renderId, f.assembly, video, hash, f.stamp, f.stamp);
    // This fixture represents a known render of the current inputs, not a
    // historical receipt with unknown provenance.
    run("UPDATE assembly_renders SET source_input_version=? WHERE id=?", assemblyRenderInputVersion(f.assembly)!, renderId);
    run(`INSERT INTO assembly_subtitle_tracks(id,assembly_id,source_render_id,source_edl_hash,status,cues_json,created_at,updated_at)
      VALUES(?,?,?,?,'draft',?,?,?)`, trackId, f.assembly, renderId, hash,
      toJson([{ id: "cue", kind: "narration", text: "公平推进", startMs: 0, endMs: 800, shotId: f.shot, shotCode: "SH001" }]), f.stamp, f.stamp);
    const result = queueAssemblySubtitleRender(f.assembly); assert.ok(result.ok, JSON.stringify(result));
    return { id: trackId, target: f.assembly };
  }
  if (kind === "recap-render") {
    const result = queueRecapRender(f.episode, "recap", { beatMs: 200, coverMs: 200, fadeMs: 0 });
    assert.ok(result.ok, JSON.stringify(result)); return { id: result.segment.id, target: result.segment.id };
  }
  const edit = await queueManualVideoEdit(f.shot, [{ assetId: f.asset, startMs: 0, endMs: 800 }]);
  return { id: edit.id, target: f.shot };
}
const ticks: Record<Kind, () => Promise<unknown>> = { "assembly-render": tickAssemblyRender,
  "subtitle-render": tickAssemblySubtitleRender, "recap-render": tickRecapRender, "manual-video-edit": tickManualVideoEdits };
const recoveries: Record<Kind, () => number> = { "assembly-render": recoverInterruptedAssemblyRenders,
  "subtitle-render": recoverInterruptedSubtitleRenders, "recap-render": recoverInterruptedRecapRenders,
  "manual-video-edit": recoverInterruptedManualVideoEdits };
function snapshot(kind: Kind, id: string) {
  return get<{ status: string; output_path?: string; output_asset_id?: string; started_at: string | null; error_json?: string; error_text?: string }>(
    `SELECT * FROM ${tables[kind]} WHERE id=?`, id)!;
}

for (const kind of Object.keys(tables) as Kind[]) test(`${kind}：忙队首不被反复领取；另一部剧真实完成后原任务仍能接回`, async () => {
  const first = await enqueue(kind), second = await enqueue(kind);
  // Deterministic queue order, including user-pinned jobs where supported.
  const timestamps = kind === "assembly-render" ? "created_at='2000-01-01'" : "created_at='2000-01-01',updated_at='2000-01-01'";
  run(`UPDATE ${tables[kind]} SET ${timestamps} WHERE id=?`, first.id);
  if (kind === "assembly-render" || kind === "subtitle-render") run(`UPDATE ${tables[kind]} SET priority=9,prioritized_at='2000-01-01' WHERE id=?`, first.id);
  let release!: () => void, entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const owner = withMediaWork(kind, first.target, "older-input-still-active", async () => { entered(); await hold; });
  await ready;
  try {
    const before = snapshot(kind, first.id);
    await ticks[kind]();
    assert.equal(snapshot(kind, second.id).status, "succeeded", JSON.stringify(snapshot(kind, second.id)));
    assert.deepEqual(snapshot(kind, first.id), before, "让过忙目标不能修改其优先级、队列时间或执行状态");
    for (let i = 0; i < 3; i++) await ticks[kind]();
    assert.deepEqual(snapshot(kind, first.id), before, "没有其他可运行目标时也不重复领取/退回忙任务");
  } finally { release(); await owner; }
  await ticks[kind]();
  const done = snapshot(kind, first.id);
  assert.equal(done.status, "succeeded", JSON.stringify(done));
  const output = done.output_path ?? get<{ path: string }>("SELECT path FROM assets WHERE id=?", done.output_asset_id!)?.path;
  assert.ok(output && existsSync(output), "必须实际产出媒体文件，不只修改业务状态");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='video'")!.n, 0, "不能因此提交付费视频任务");
});

type OwnedKind = Exclude<Kind, "manual-video-edit">;
const ownedKinds: OwnedKind[] = ["assembly-render", "subtitle-render", "recap-render"];
async function ownedTask(kind: OwnedKind) {
  const f = fixture();
  startAssemblyAutomation(f.episode, { includeRecap: false, includePreview: false, includeBgm: false, includeCharacterLabels: false });
  const parent = get<{ id: string; run_id: string }>("SELECT id,run_id FROM episode_pipelines WHERE episode_id=?", f.episode)!;
  const owner = { pipelineId: parent.id, runId: parent.run_id };
  const task = await withJobBusinessOwner(owner, () => enqueue(kind, f));
  const stage = kind === "assembly-render" ? "render-master" : kind === "subtitle-render" ? "render-subtitles" : "assembly-package";
  const state = { assemblyId: f.assembly,
    ...(kind === "assembly-render" ? { masterRenderId: task.id } : kind === "subtitle-render" ? { subtitleTrackId: task.id }
      : { packaging: { preparedAt: nowIso(), segmentIds: { recap: task.id }, skipped: [], characterLabelsCreated: 0, bgmIncluded: false } }) };
  run("UPDATE episode_pipelines SET stage=?,state_json=? WHERE id=?", stage, toJson(state), parent.id);
  assert.deepEqual(JSON.parse(get<{ business_owner_json: string }>(`SELECT business_owner_json FROM ${tables[kind]} WHERE id=?`, task.id)!.business_owner_json), owner);
  return { ...task, f, parent, owner };
}

for (const kind of ownedKinds) test(`${kind}：排队归属跨后台保留，暂停/取消后按原编号续跑且手工任务独立`, async () => {
  const task = await ownedTask(kind);
  const before = snapshot(kind, task.id);
  pauseEpisodePipeline(task.f.episode);
  assert.equal(snapshot(kind, task.id).status, "paused");
  await ticks[kind]();
  assert.equal(get("SELECT id FROM media_work_runs WHERE kind=? AND target_id=?", kind, task.target), undefined);
  const manual = await enqueue(kind);
  // A scheduler's ambient context must not implicitly adopt an independent manual task.
  await withJobBusinessOwner(task.owner, () => ticks[kind]());
  assert.equal(snapshot(kind, manual.id).status, "succeeded");
  cancelEpisodePipeline(task.f.episode);
  assert.equal(snapshot(kind, task.id).status, "cancelled");
  await ticks[kind]();
  assert.equal(snapshot(kind, task.id).status, "cancelled");
  const resumed = resumeEpisodePipeline(task.f.episode);
  assert.equal(resumed?.status, "running");
  // Let the real pipeline dispatch reconcile, not only the media timer: paused packaging
  // must not be mistaken for failure and silently omitted from the final assembly.
  await tickEpisodePipelines("http://fixture.invalid");
  await until(() => getPipelineExecutionSnapshot().lanes.every(lane => lane.active === 0));
  assert.equal(get<{ status: string }>("SELECT status FROM episode_pipelines WHERE id=?", task.parent.id)!.status, "running");
  assert.equal(snapshot(kind, task.id).status, "queued");
  const state = JSON.parse(get<{ state_json: string }>("SELECT state_json FROM episode_pipelines WHERE id=?", task.parent.id)!.state_json);
  assert.equal(state.renderAttempts, undefined, "暂停/取消不能消费失败重试次数");
  if (kind === "recap-render") assert.deepEqual(state.packaging.skipped, []);
  await ticks[kind]();
  const done = snapshot(kind, task.id);
  assert.equal(done.status, "succeeded", JSON.stringify(done));
  assert.ok(done.output_path && existsSync(done.output_path));
  assert.equal((done as Record<string, unknown>).created_at, (before as Record<string, unknown>).created_at);
  assert.equal(get<{ n: number }>(`SELECT COUNT(*) n FROM ${tables[kind]} WHERE id=?`, task.id)!.n, 1);
  cancelEpisodePipeline(task.f.episode);
  assert.equal(snapshot(kind, task.id).status, "succeeded", "完成成果不能随父任务取消被撤销");
});

for (const kind of ownedKinds) test(`${kind}：真实执行等待算力时父级暂停/取消中断，释放执行权后原编号恢复`, async () => {
  const task = await ownedTask(kind);
  for (const control of [pauseEpisodePipeline, cancelEpisodePipeline]) {
    const release = await acquireMediaResources(2);
    const pending = ticks[kind]();
    try {
      await until(() => Boolean(get("SELECT id FROM media_work_runs WHERE kind=? AND target_id=? AND status='running' AND phase='waiting_resource'", kind, task.target)));
      control(task.f.episode);
      const result = await pending;
      assert.equal(snapshot(kind, task.id).status, control === pauseEpisodePipeline ? "paused" : "cancelled", JSON.stringify(result));
      assert.equal(get("SELECT id FROM media_work_runs WHERE kind=? AND target_id=? AND status='running'", kind, task.target), undefined);
      assert.equal(snapshot(kind, task.id).output_path, null, "等待时停止不能伪造成片");
    } finally { release(); await pending; }
    resumeEpisodePipeline(task.f.episode);
    reconcileMediaQueueOwners(kind, task.parent.id);
    assert.equal(snapshot(kind, task.id).status, "queued");
  }
  await ticks[kind]();
  assert.equal(snapshot(kind, task.id).status, "succeeded");
  assert.ok(existsSync(snapshot(kind, task.id).output_path!));
  cancelEpisodePipeline(task.f.episode);
});

for (const kind of ownedKinds) test(`${kind}：旧代次和损坏归属禁止复活；只读快照不改变等待状态`, async () => {
  const task = await ownedTask(kind);
  cancelEpisodePipeline(task.f.episode);
  run("UPDATE episode_pipelines SET run_id='new-generation',status='running' WHERE id=?", task.parent.id);
  assert.equal(reconcileMediaQueueOwners(kind), 0);
  await ticks[kind]();
  assert.equal(snapshot(kind, task.id).status, "cancelled");
  run(`UPDATE ${tables[kind]} SET status='queued',business_owner_json='{broken' WHERE id=?`, task.id);
  assert.equal(reconcileMediaQueueOwners(kind), 1);
  assert.equal(snapshot(kind, task.id).status, "cancelled");
  assert.equal(get("SELECT id FROM media_work_runs WHERE kind=? AND target_id=?", kind, task.target), undefined);
  const before = get<{ n: number }>("SELECT total_changes() n")!.n;
  snapshot(kind, task.id); getPipelineExecutionSnapshot();
  assert.equal(get<{ n: number }>("SELECT total_changes() n")!.n, before);
  cancelEpisodePipeline(task.f.episode);
});

for (const kind of ownedKinds) test(`${kind}：FFmpeg/探测子进程已启动后取消，等待实际退出才释放执行权`, async () => {
  const task = await ownedTask(kind);
  const pending = ticks[kind]();
  let observed: number[] = [];
  await until(() => {
    const receipt = get<{ child_processes_json: string }>("SELECT child_processes_json FROM media_work_runs WHERE kind=? AND target_id=? AND status='running'", kind, task.target);
    observed = receipt ? (JSON.parse(receipt.child_processes_json) as { pid: number }[]).map(child => child.pid).filter(pid => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    }) : [];
    return observed.length > 0;
  });
  cancelEpisodePipeline(task.f.episode);
  const result = await pending;
  assert.equal(snapshot(kind, task.id).status, "cancelled", JSON.stringify(result));
  for (const pid of observed) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(get("SELECT id FROM media_work_runs WHERE kind=? AND target_id=? AND status='running'", kind, task.target), undefined);
  assert.equal(snapshot(kind, task.id).output_path, null);
  resumeEpisodePipeline(task.f.episode);
  await ticks[kind]();
  assert.equal(snapshot(kind, task.id).status, "succeeded");
  assert.ok(existsSync(snapshot(kind, task.id).output_path!));
  cancelEpisodePipeline(task.f.episode);
});

for (const kind of ownedKinds) test(`${kind}：独立服务重启仍识别原父级取消，人工续跑后恢复原编号`, async () => {
  const task = await ownedTask(kind);
  const release = await acquireMediaResources(2);
  const worker = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/media-queue-crash-worker.ts", import.meta.url)), kind],
    { env: process.env, windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let diagnostics = "";
  worker.stderr!.on("data", chunk => { diagnostics += String(chunk); });
  const exited = new Promise<void>((resolve, reject) => { worker.once("error", reject); worker.once("exit", () => resolve()); });
  try {
    await until(() => Boolean(get("SELECT id FROM media_work_runs WHERE kind=? AND target_id=? AND status='running' AND phase='waiting_resource'", kind, task.target))
      || worker.exitCode !== null, () => diagnostics);
    assert.equal(worker.exitCode, null, diagnostics);
    worker.send("crash"); await exited;
    assert.equal(worker.exitCode, 77, diagnostics);
    cancelEpisodePipeline(task.f.episode);
    assert.equal(snapshot(kind, task.id).status, "running", "未核对遗留进程死亡前不能清除执行占用");
    assert.equal(await recoverInterruptedMediaWork(), 1);
    assert.equal(reconcileMediaQueueOwners(kind), 1);
    assert.equal(recoveries[kind](), 0, "业务重启恢复不能重新排队已取消任务");
    assert.equal(snapshot(kind, task.id).status, "cancelled");
    await ticks[kind]();
    assert.equal(snapshot(kind, task.id).status, "cancelled");
  } finally {
    release();
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    await exited;
  }
  resumeEpisodePipeline(task.f.episode);
  await ticks[kind]();
  assert.equal(snapshot(kind, task.id).status, "succeeded");
  assert.ok(existsSync(snapshot(kind, task.id).output_path!));
  cancelEpisodePipeline(task.f.episode);
});

async function until(condition: () => boolean, message: () => string = () => "condition timed out") {
  const deadline = Date.now() + 15_000;
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(condition(), message());
}

for (const kind of Object.keys(tables) as Kind[]) test(`${kind}：其他执行器持有 running 时恢复器不改原任务，另一部剧仍能完成`, async () => {
  const first = await enqueue(kind), second = await enqueue(kind);
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const owner = withMediaWork(kind, first.target, "running-in-other-executor", async () => {
    run(`UPDATE ${tables[kind]} SET status='running',started_at=? WHERE id=?`, nowIso(), first.id);
    entered(); await gate;
  });
  await ready;
  try {
    const before = snapshot(kind, first.id);
    assert.equal(recoveries[kind](), 0);
    assert.equal(await recoverInterruptedMediaWork(), 0);
    assert.equal(recoveries[kind](), 0);
    assert.deepEqual(snapshot(kind, first.id), before);
    await ticks[kind]();
    assert.equal(snapshot(kind, second.id).status, "succeeded", JSON.stringify(snapshot(kind, second.id)));
    assert.deepEqual(snapshot(kind, first.id), before, "running 不能形成全局业务锁，也不能被恢复器误重置");
  } finally { release(); await owner; }
  assert.equal(recoveries[kind](), 1, "执行权已释放但业务未落终态时仍能按原编号接回");
  assert.equal(recoveries[kind](), 0);
  const pending = ticks[kind]();
  assert.equal(snapshot(kind, first.id).status, "queued", "异步取得持久执行权前不能暴露无回执的 running");
  assert.equal(recoveries[kind](), 0);
  await pending;
  assert.equal(snapshot(kind, first.id).status, "succeeded", JSON.stringify(snapshot(kind, first.id)));
});

for (const kind of Object.keys(tables) as Kind[]) test(`${kind}：真实队列服务崩溃，核对死亡后原编号重接且实际文件完成`, async () => {
  const task = await enqueue(kind), before = snapshot(kind, task.id);
  const releaseResources = await acquireMediaResources(2);
  const worker = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/media-queue-crash-worker.ts", import.meta.url)), kind],
    { env: process.env, windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let diagnostics = "";
  worker.stderr!.on("data", chunk => { diagnostics += String(chunk); });
  const exited = new Promise<void>((resolve, reject) => { worker.once("error", reject); worker.once("exit", () => resolve()); });
  try {
    await until(() => Boolean(get("SELECT id FROM media_work_runs WHERE kind=? AND target_id=? AND status='running' AND phase='waiting_resource'", kind, task.target))
      || worker.exitCode !== null, () => diagnostics);
    assert.equal(worker.exitCode, null, diagnostics);
    const running = snapshot(kind, task.id);
    assert.equal(running.status, "running");
    assert.equal(recoveries[kind](), 0);
    assert.equal(await recoverInterruptedMediaWork(), 0);
    assert.deepEqual(snapshot(kind, task.id), running);
    worker.send("crash");
    await exited;
    assert.equal(worker.exitCode, 77, diagnostics);
    assert.equal(recoveries[kind](), 0, "不能跳过持久回执的死亡确认直接抢回业务任务");
    assert.equal(await recoverInterruptedMediaWork(), 1);
    assert.equal(recoveries[kind](), 1);
    assert.equal(recoveries[kind](), 0);
    const recovered = snapshot(kind, task.id);
    assert.equal(recovered.status, "queued");
    for (const key of ["id", "created_at", "priority", "prioritized_at", "segments_json", "config_json", "cues_json", "source_edl_hash"]) {
      assert.equal((recovered as Record<string, unknown>)[key], (before as Record<string, unknown>)[key], `${key} must survive restart`);
    }
  } finally {
    releaseResources();
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    await exited;
  }
  await ticks[kind]();
  const done = snapshot(kind, task.id);
  assert.equal(done.status, "succeeded", JSON.stringify(done));
  const output = done.output_path ?? get<{ path: string }>("SELECT path FROM assets WHERE id=?", done.output_asset_id!)?.path;
  assert.ok(output && existsSync(output));
  assert.equal(get<{ n: number }>(`SELECT COUNT(*) n FROM ${tables[kind]} WHERE id=?`, task.id)!.n, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='video'")!.n, 0);
});

test("归属恢复只扫描待处理任务；历史取消数量不增加逐行归属核对", async () => {
  const f = fixture();
  for (let i = 0; i < 1000; i++) run(`INSERT INTO assembly_renders
    (id,assembly_id,status,business_owner_json,created_at) VALUES(?,?,'cancelled',?,?)`, `history_${i}`, f.assembly,
    toJson({ pipelineId: `historical_parent_${i}`, runId: "historical_run" }), f.stamp);
  const { measureBackground, performanceSnapshot } = await import("../performance/metrics.ts");
  await measureBackground("owned-media-history-test", () => assert.equal(reconcileMediaQueueOwners("assembly-render"), 0));
  const metrics = performanceSnapshot().background.find(item => item.kind === "owned-media-history-test")!;
  assert.equal(metrics.sqlP95, 1, "一次队列查询足够；不能再逐个读 1000 条历史的父级");
  for (const table of Object.values(tables).filter(table => table !== "shot_video_edits")) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM ${table} WHERE business_owner_json IS NOT NULL
      AND status IN ('queued','running','paused')`).all() as { detail: string }[];
    assert.ok(plan.some(row => row.detail.includes(`idx_${table}_owned_pending`)), JSON.stringify(plan));
    const ownerPlan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM ${table} WHERE business_owner_json IS NOT NULL
      AND CASE WHEN json_valid(business_owner_json) THEN json_extract(business_owner_json,'$.pipelineId') END=?
      AND status='cancelled'`).all("historical_parent_1") as { detail: string }[];
    assert.ok(ownerPlan.some(row => row.detail.includes(`idx_${table}_business_owner`)), JSON.stringify(ownerPlan));
  }
});

// Real API responses share the event loop with four real business queues. No
// full server, browser takeover, model worker, or live media ledger is started.
async function observeMixedMedia(work: () => Promise<void>) {
  const { api } = await import("../api.ts");
  let listening!: () => void;
  const ready = new Promise<void>(resolve => { listening = resolve; });
  const server = serve({ fetch: api.fetch, hostname: "127.0.0.1", port: 0 }, listening);
  await ready;
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const originalFetch = globalThis.fetch;
  let blockedExternal = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin !== origin) { blockedExternal++; throw new Error("mixed media test refuses external calls"); }
    return originalFetch(input, init);
  };
  const reads: number[] = [], failures: string[] = [];
  let running = true, maxUsed = 0, maxWaiting = 0, maxRunningKinds = 0;
  const paths = ["/health", "/runtime/media-work", "/diagnostics/performance", "/assemblies"];
  const reader = (async () => {
    while (running) {
      const start = performance.now();
      try {
        const response = await fetch(origin + paths[reads.length % paths.length], { signal: AbortSignal.timeout(2000) });
        assert.equal(response.status, 200);
        const body = await response.json() as { ok?: boolean }; assert.equal(body.ok, true);
        reads.push(performance.now() - start);
        const resource = mediaResourceSnapshot();
        maxUsed = Math.max(maxUsed, resource.used); maxWaiting = Math.max(maxWaiting, resource.waiting);
        assert.ok(resource.used <= resource.limit, JSON.stringify(resource));
        maxRunningKinds = Math.max(maxRunningKinds, get<{ n: number }>(
          "SELECT COUNT(DISTINCT kind) n FROM media_work_runs WHERE status='running'")!.n);
      } catch (error) { failures.push(String(error)); }
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  })();
  try {
    await work();
    await until(() => { const state = mediaResourceSnapshot(); return state.used === 0 && state.waiting === 0; });
  } finally {
    running = false; await reader;
    globalThis.fetch = originalFetch;
    if ("closeAllConnections" in server) server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  assert.deepEqual(failures, [], "真实HTTP读取及额度采样不得失败");
  assert.equal(blockedExternal, 0, "任何外部模型/平台尝试均不得发生");
  assert.ok(reads.length >= 8, `only ${reads.length} API observations`);
  const sorted = [...reads].sort((a, b) => a - b), p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  assert.ok(p95 < 1000, `HTTP P95 ${p95}ms; not a production SLA`);
  assert.equal(maxUsed, 2); assert.ok(maxWaiting > 0, "必须确实观察到资源竞争");
  assert.ok(maxRunningKinds >= 3, "多类业务必须共同等待/推进，不能仅串行调用");
  return { apiReads: reads.length, apiP95Ms: Math.round(p95 * 100) / 100, maxUsed, maxWaiting, maxRunningKinds };
}

function taskOutput(kind: Kind, id: string) {
  const row = snapshot(kind, id);
  return row.output_path ?? (row.output_asset_id ? get<{ path: string }>("SELECT path FROM assets WHERE id=?", row.output_asset_id)?.path : undefined);
}
function crashQueue(kind: Kind) {
  const worker = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/media-queue-crash-worker.ts", import.meta.url)), kind],
    { env: process.env, windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let diagnostics = ""; worker.stderr!.on("data", chunk => { diagnostics += String(chunk); });
  const exited = new Promise<void>((resolve, reject) => { worker.once("error", reject); worker.once("exit", () => resolve()); });
  return { worker, exited, diagnostics: () => diagnostics };
}

test("四类媒体与真实HTTP混跑：连续两次服务崩溃、暂停/取消竞争后按原编号完成", { timeout: 90_000 }, async t => {
  const assembly = await ownedTask("assembly-render"), subtitle = await ownedTask("subtitle-render"), recap = await ownedTask("recap-render");
  const editFixture = fixture(), edit = await enqueue("manual-video-edit", editFixture);
  const originalIds = [assembly.id, subtitle.id, recap.id, edit.id];
  run("UPDATE assembly_renders SET priority=999 WHERE id=?", assembly.id);
  const metrics = await observeMixedMedia(async () => {
    const release = await acquireMediaResources(2);
    const workers: ReturnType<typeof crashQueue>[] = [];
    const pending: Promise<unknown>[] = [];
    try {
      const first = crashQueue("assembly-render"); workers.push(first);
      await until(() => Boolean(get("SELECT id FROM media_work_runs WHERE kind='assembly-render' AND target_id=? AND status='running' AND phase='waiting_resource'", assembly.target))
        || first.worker.exitCode !== null, first.diagnostics);
      assert.equal(first.worker.exitCode, null, first.diagnostics());
      pending.push(ticks["subtitle-render"](), ticks["recap-render"](), ticks["manual-video-edit"]());
      await until(() => get<{ n: number }>("SELECT COUNT(DISTINCT kind) n FROM media_work_runs WHERE status='running' AND phase='waiting_resource'")!.n === 4);
      first.worker.send("crash"); await first.exited; assert.equal(first.worker.exitCode, 77);
      pauseEpisodePipeline(assembly.f.episode);
      assert.equal(snapshot("assembly-render", assembly.id).status, "running");
      assert.equal(await recoverInterruptedMediaWork(), 1);
      reconcileMediaQueueOwners("assembly-render");
      assert.equal(snapshot("assembly-render", assembly.id).status, "paused");
      cancelEpisodePipeline(subtitle.f.episode); pauseEpisodePipeline(recap.f.episode);
      await Promise.all(pending.slice(0, 2));
      assert.equal(snapshot("subtitle-render", subtitle.id).status, "cancelled");
      assert.equal(snapshot("recap-render", recap.id).status, "paused");
      resumeEpisodePipeline(assembly.f.episode); reconcileMediaQueueOwners("assembly-render");
      const second = crashQueue("assembly-render"); workers.push(second);
      await until(() => Boolean(get("SELECT id FROM media_work_runs WHERE kind='assembly-render' AND target_id=? AND status='running' AND phase='waiting_resource'", assembly.target))
        || second.worker.exitCode !== null, second.diagnostics);
      assert.equal(second.worker.exitCode, null, second.diagnostics());
      second.worker.send("crash"); await second.exited; assert.equal(second.worker.exitCode, 77);
      cancelEpisodePipeline(assembly.f.episode);
      assert.equal(await recoverInterruptedMediaWork(), 1);
      reconcileMediaQueueOwners();
      for (const kind of Object.keys(tables) as Kind[]) recoveries[kind]();
      assert.equal(snapshot("assembly-render", assembly.id).status, "cancelled", "二次恢复不复活已取消任务");
      assert.equal(snapshot("manual-video-edit", edit.id).status, "running", "独立人工精剪不能被其他父级取消");
    } finally {
      release();
      for (const child of workers) {
        if (child.worker.exitCode === null && child.worker.signalCode === null) child.worker.kill("SIGKILL");
        await child.exited;
      }
      await Promise.all(pending);
    }
    assert.equal(snapshot("manual-video-edit", edit.id).status, "succeeded");
    for (const task of [assembly, subtitle, recap]) resumeEpisodePipeline(task.f.episode);
    reconcileMediaQueueOwners();
    await Promise.all(ownedKinds.map(kind => ticks[kind]()));
    for (const [kind, id] of [["assembly-render", assembly.id], ["subtitle-render", subtitle.id], ["recap-render", recap.id], ["manual-video-edit", edit.id]] as [Kind, string][]) {
      assert.equal(snapshot(kind, id).status, "succeeded", JSON.stringify(snapshot(kind, id)));
      assert.ok(existsSync(taskOutput(kind, id)!));
      assert.equal(get<{ n: number }>(`SELECT COUNT(*) n FROM ${tables[kind]} WHERE id=?`, id)!.n, 1);
    }
    assert.deepEqual([assembly.id, subtitle.id, recap.id, edit.id], originalIds);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM media_work_runs WHERE kind='assembly-render' AND target_id=? AND status='interrupted'", assembly.target)!.n, 2);
    assert.equal(get<{ selected: number }>("SELECT selected FROM assets WHERE id=?", editFixture.asset)!.selected, 1,
      "精剪只产出候选，不替换人工原优选");
    assert.equal(get<{ selected: number }>("SELECT selected FROM assets WHERE id=?", snapshot("manual-video-edit", edit.id).output_asset_id!)!.selected, 0);
    for (const task of [assembly, subtitle, recap]) cancelEpisodePipeline(task.f.episode);
  });
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0, "不能产生模型或视频生成任务");
  t.diagnostic(JSON.stringify(metrics));
});

test("三剧三批四类真实媒体持续混跑：坏队首准确失败，后继继续且无遗留额度", { timeout: 120_000 }, async t => {
  const dramas = ["dra_mix_A", "dra_mix_B", "dra_mix_C"];
  const completed: { kind: Kind; id: string; target: string }[] = [];
  const failed: { kind: Kind; id: string; target: string }[] = [];
  const kinds = Object.keys(tables) as Kind[];
  const metrics = await observeMixedMedia(async () => {
    for (const kind of kinds) {
      const broken = fixture(dramas[0]), task = await enqueue(kind, broken);
      // Fault injection changes only this isolated job's asset paths. The
      // original source files and every other task stay valid and selected.
      run("UPDATE assets SET path=? WHERE shot_id IN (SELECT id FROM shots WHERE episode_id=?)",
        join(directory, `missing-${task.id}`), broken.episode);
      if (kind === "recap-render") run("UPDATE assets SET path=? WHERE shot_id IN (SELECT id FROM shots WHERE episode_id=?)",
        join(directory, `missing-${task.id}`), broken.episode.replace(/_2$/u, "_1"));
      if (kind === "subtitle-render") run("UPDATE assembly_renders SET output_path=? WHERE assembly_id=?",
        join(directory, `missing-${task.id}`), broken.assembly);
      failed.push({ kind, ...task });
    }
    for (let wave = 0; wave < 3; wave++) {
      const batch: typeof completed = [];
      for (const drama of dramas) for (const kind of kinds) batch.push({ kind, ...await enqueue(kind, fixture(drama)) });
      const drivers = kinds.map(async kind => {
        const deadline = Date.now() + 45_000;
        while (batch.some(item => item.kind === kind && ["queued", "running"].includes(snapshot(kind, item.id).status))) {
          assert.ok(Date.now() < deadline, `${kind} wave ${wave} stalled`);
          await ticks[kind]();
        }
      });
      await Promise.all(drivers);
      for (const item of batch) {
        assert.equal(snapshot(item.kind, item.id).status, "succeeded", JSON.stringify(snapshot(item.kind, item.id)));
        assert.ok(existsSync(taskOutput(item.kind, item.id)!));
      }
      completed.push(...batch);
      // Completed targets are not claimed again by later waves/recovery.
      await recoverInterruptedMediaWork();
      for (const kind of kinds) recoveries[kind]();
    }
    for (const task of failed) {
      assert.equal(snapshot(task.kind, task.id).status, "failed", JSON.stringify(snapshot(task.kind, task.id)));
      assert.ok(snapshot(task.kind, task.id).error_json || snapshot(task.kind, task.id).error_text);
      assert.ok(!taskOutput(task.kind, task.id) || !existsSync(taskOutput(task.kind, task.id)!));
    }
    for (const task of completed) assert.equal(get<{ n: number }>(
      "SELECT COUNT(*) n FROM media_work_runs WHERE kind=? AND target_id=? AND status='succeeded'", task.kind, task.target)!.n, 1,
      "后续轮次不得重复执行已完成目标");
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM media_work_runs WHERE status='running'")!.n, 0);
  });
  assert.equal(completed.length, 36); assert.equal(failed.length, 4);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0);
  t.diagnostic(JSON.stringify({ ...metrics, completed: completed.length, accuratelyFailed: failed.length, dramas: dramas.length, waves: 3 }));
});
