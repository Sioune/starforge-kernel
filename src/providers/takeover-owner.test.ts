import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { TakeoverDependencies, TakeoverProcessProbe, TakeoverReservation, TakeoverTask, TakeoverWorker } from "./takeover-owner.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-takeover-owner-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, run } = await import("../db.ts");
const { reserveJimengTakeover, bindJimengTakeoverProcess, finishJimengTakeover, recoverJimengTakeoverOwners,
  jimengTakeoverAction, hasJimengSubmission, recordJimengWorkerHealth, jimengWorkerHealth,
  listJimengTakeoverOwners, ensureTakeoverOwnerSchema, validateJimengTakeoverWorkers, probeTakeoverProcess } = await import("./takeover-owner.ts");
const { patchJimengSubmissionGuards } = await import("./jimeng-submission-guard-patch.ts");
ensureTakeoverOwnerSchema();
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
beforeEach(() => { run("DELETE FROM jimeng_takeover_attempts"); run("DELETE FROM jimeng_takeover_worker_health"); });

const A = { slot: "A" as const, cdpPort: 9222, profileDir: "chrome-profile" };
const B = { slot: "B" as const, cdpPort: 9223, profileDir: "chrome-profile-2" };
function task(id = "job_one", extra: Partial<TakeoverTask> = {}): TakeoverTask {
  return { id, state: "awaiting_browser", automation: { checkpoint: "task_created" } as TakeoverTask["automation"], ...extra };
}
function runtime() {
  let now = 1_000_000;
  const processes = new Map<number, TakeoverProcessProbe>([
    [1, { state: "alive", identity: { pid: 1, birth: "parent-v1" } }],
    [2, { state: "alive", identity: { pid: 2, birth: "child-v1" } }],
  ]);
  const deps: TakeoverDependencies = { now: () => now, ownerIdentity: { pid: 1, birth: "parent-v1" },
    probeProcess: async (pid) => processes.get(pid) ?? { state: "dead" } };
  return { deps, processes, advance: (ms: number) => { now += ms; } };
}
async function reserve(t: TakeoverTask, worker: TakeoverWorker = A, deps = runtime().deps): Promise<TakeoverReservation> {
  const result = await reserveJimengTakeover(t, worker, deps);
  if (!result.ok) throw new Error(result.detail);
  return result.reservation;
}

test("同任务和同工作位双重互斥；A占用不阻塞B", async () => {
  const r = runtime();
  const results = await Promise.all([reserveJimengTakeover(task(), A, r.deps), reserveJimengTakeover(task(), A, r.deps)]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal((await reserveJimengTakeover(task("other"), A, r.deps)).ok, false);
  assert.equal((await reserveJimengTakeover(task(), B, r.deps)).ok, false);
  assert.equal((await reserveJimengTakeover(task("other"), B, r.deps)).ok, true);
  assert.equal(listJimengTakeoverOwners().length, 2);
});

test("未提交准备失败仅等一分钟恢复；已提交回收保留原退避与付款守卫", async () => {
  const r = runtime();
  const first = await reserve(task(), A, r.deps);
  finishJimengTakeover(first, { exitCode: 1, error: 'first image upload failed' }, r.deps);
  r.advance(60001);
  const resumed = await reserve(task(), A, r.deps);
  assert.equal(resumed.action, 'prepare');
  finishJimengTakeover(resumed, { exitCode: 0 }, r.deps);
  const submitted = task('job_submitted', { submittedAt: 'original', state: 'awaiting_collection' });
  const collection = await reserve(submitted, A, r.deps);
  finishJimengTakeover(collection, { exitCode: 1, error: 'result not ready' }, r.deps);
  r.advance(60001);
  const denied = await reserveJimengTakeover(submitted, A, r.deps);
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.reason, 'cooldown');
  assert.equal(jimengTakeoverAction(submitted), 'collect');
});

test("真实OS子进程持有原任务：重复接管拒绝、B继续、退出后仅回收原任务", { timeout: 30_000 }, async () => {
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    `process.stdin.setEncoding('utf8'); let input=''; process.stdin.on('data', c=>{input+=c; if(input.includes('STARFORGE_JIMENG_READY:')) process.stdout.write('READY\\n');}); setInterval(()=>{},1000);`],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const exited = once(child, "exit");
  child.stdin.on("error", () => {});
  let now = Date.now();
  const deps = { now: () => now };
  try {
    await once(child, "spawn");
    assert.ok(child.pid);
    const first = await reserve(task("real_process", { submittedAt: new Date().toISOString() }), A, deps);
    assert.equal(first.action, "collect");
    const binding = await bindJimengTakeoverProcess(first, child.pid, deps);
    assert.ok(binding.ok);
    const ready = once(child.stdout, "data");
    child.stdin.write(binding.startupLine);
    assert.match(String((await ready)[0]), /READY/);
    const identity = await probeTakeoverProcess(child.pid);
    assert.equal(identity.state, "alive");
    assert.deepEqual(listJimengTakeoverOwners()[0]?.child, binding.identity);
    now += 90 * 60_000;
    const duplicate = await reserveJimengTakeover(task("real_process"), A, deps);
    assert.equal(duplicate.ok, false);
    if (!duplicate.ok) assert.equal(duplicate.reason, "owner_alive");
    const other = await reserve(task("real_other"), B, deps);
    assert.equal(other.worker.slot, "B");
    assert.equal(finishJimengTakeover(other, { exitCode: 0 }, deps), true);
    child.kill(); await exited;
    assert.equal((await probeTakeoverProcess(child.pid)).state, "dead");
    assert.equal(await recoverJimengTakeoverOwners(deps), 1);
    const cooling = await reserveJimengTakeover(task("real_process"), A, deps);
    assert.equal(cooling.ok, false);
    if (!cooling.ok) assert.equal(cooling.reason, "cooldown");
    now += 5 * 60_000 + 1;
    const next = await reserve(task("real_process", { submittedAt: new Date().toISOString() }), A, deps);
    assert.equal(next.action, "collect"); assert.equal(next.attempt, 2);
    assert.equal(finishJimengTakeover(first, { exitCode: 0 }, deps), false);
    assert.equal(listJimengTakeoverOwners()[0]?.attemptId, next.attemptId);
    finishJimengTakeover(next, { exitCode: 0 }, deps);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});

test("A的进程探针迟迟不返回时，空闲B不等待A且不抢占A", async () => {
  const r = runtime();
  const first = await reserve(task("onA"), A, r.deps);
  await bindJimengTakeoverProcess(first, 2, r.deps);
  let release!: (probe: TakeoverProcessProbe) => void;
  const delayed = new Promise<TakeoverProcessProbe>(resolve => { release = resolve; });
  const probes: number[] = [];
  const pending = reserveJimengTakeover(task("onB"), B, { ...r.deps, probeProcess: async pid => {
    probes.push(pid); return pid === 2 ? delayed : { state: "dead" };
  } });
  try {
    const result = await Promise.race([pending, new Promise<null>(resolve => setTimeout(() => resolve(null), 150))]);
    assert.ok(result, "空闲B不能被A的系统进程读取阻塞");
    assert.equal(result.ok, true);
    assert.deepEqual(probes, []);
    assert.ok(listJimengTakeoverOwners().some(row => row.attemptId === first.attemptId));
  } finally { release({ state: "unknown", reason: "A still unreadable" }); await pending; }
});

test("wrapper PID+birth落库才给READY；重复或旧owner绑定不会放行", async () => {
  const r = runtime(), reservation = await reserve(task(), A, r.deps);
  assert.equal((await bindJimengTakeoverProcess({ ...reservation, ownerToken: "wrong" }, 2, r.deps)).ok, false);
  const bound = await bindJimengTakeoverProcess(reservation, 2, r.deps); assert.equal(bound.ok, true);
  if (bound.ok) assert.equal(bound.startupLine, `STARFORGE_JIMENG_READY:${reservation.attemptId}\n`);
  assert.deepEqual(listJimengTakeoverOwners()[0]?.child, { pid: 2, birth: "child-v1" });
  assert.equal((await bindJimengTakeoverProcess(reservation, 2, r.deps)).ok, false);
});

test("冷却到期也不重启活进程；新内核重启仍保留原执行者", async () => {
  const r = runtime(), reservation = await reserve(task(), A, r.deps);
  await bindJimengTakeoverProcess(reservation, 2, r.deps);
  r.advance(90 * 60_000);
  r.processes.set(1, { state: "dead" });
  const restarted = { ...r.deps, ownerIdentity: { pid: 3, birth: "parent-v2" } };
  assert.equal(await recoverJimengTakeoverOwners(restarted), 0);
  const next = await reserveJimengTakeover(task(), A, restarted);
  assert.equal(next.ok, false); if (!next.ok) assert.equal(next.reason, "owner_alive");
});

test("PID复用不冒充旧owner，恢复有退避；晚到exit不能解锁新attempt", async () => {
  const r = runtime(), old = await reserve(task(), A, r.deps);
  await bindJimengTakeoverProcess(old, 2, r.deps);
  r.processes.set(2, { state: "alive", identity: { pid: 2, birth: "reused-by-another-process" } });
  assert.equal(await recoverJimengTakeoverOwners(r.deps), 1);
  const cooling = await reserveJimengTakeover(task(), A, r.deps);
  assert.equal(cooling.ok, false); if (!cooling.ok) assert.equal(cooling.reason, "cooldown");
  r.advance(5 * 60_000 + 1);
  const next = await reserve(task(), A, r.deps); assert.equal(next.attempt, 2);
  assert.equal(finishJimengTakeover(old, { exitCode: 0 }, r.deps), false);
  assert.equal(listJimengTakeoverOwners()[0]?.attemptId, next.attemptId);
});

test("进程身份不可读时保留占用；spawn前父进程崩溃才能回收reservation", async () => {
  const r = runtime(); await reserve(task(), A, r.deps);
  r.processes.set(1, { state: "unknown", reason: "probe denied" });
  assert.equal(await recoverJimengTakeoverOwners(r.deps), 0);
  assert.equal((await reserveJimengTakeover(task(), A, r.deps)).ok, false);
  r.processes.set(1, { state: "dead" });
  assert.equal(await recoverJimengTakeoverOwners(r.deps), 1);
  assert.equal(listJimengTakeoverOwners().length, 0);
});

test("恢复探测过程中reservation被绑定时，旧探测不能误清新的child owner", async () => {
  const r = runtime(), reservation = await reserve(task(), A, r.deps);
  let resolve!: (value: TakeoverProcessProbe) => void;
  const probe = new Promise<TakeoverProcessProbe>((done) => { resolve = done; });
  const recovery = recoverJimengTakeoverOwners({ ...r.deps, probeProcess: async () => probe });
  await bindJimengTakeoverProcess(reservation, 2, r.deps);
  resolve({ state: "dead" });
  assert.equal(await recovery, 0);
  assert.equal(listJimengTakeoverOwners()[0]?.status, "running");
});

test("A登录/浏览器故障只影响A；B可继续，工作位与配置不可静默迁移", async () => {
  const r = runtime(); recordJimengWorkerHealth(A, { status: "login-required", detail: "A需登录", retryAfterMs: 300_000 }, r.deps);
  assert.equal((await reserveJimengTakeover(task("onA", { workerSlot: "A" }), A, r.deps)).ok, false);
  await reserve(task("onB", { workerSlot: "B" }), B, r.deps);
  assert.equal((await reserveJimengTakeover(task("onA", { workerSlot: "A" }), B, r.deps)).ok, false);
  assert.equal(jimengWorkerHealth(A)?.detail, "A需登录"); assert.equal(jimengWorkerHealth(B), null);
  assert.equal(validateJimengTakeoverWorkers([A, B]), null);
  assert.match(validateJimengTakeoverWorkers([A, { ...B, profileDir: A.profileDir }])!, /独立/u);
  assert.match(validateJimengTakeoverWorkers([A, { ...B, cdpPort: A.cdpPort }])!, /独立/u);
});

test("原任务不可换端口或Profile；成功检查点可立即继续但保留工作位", async () => {
  const r = runtime(), first = await reserve(task(), A, r.deps);
  assert.equal(finishJimengTakeover(first, { exitCode: 0 }, r.deps), true);
  const changed = await reserveJimengTakeover(task(), { ...A, profileDir: "another-profile" }, r.deps);
  assert.equal(changed.ok, false); if (!changed.ok) assert.equal(changed.reason, "worker_config_conflict");
  assert.equal((await reserve(task(), A, r.deps)).attempt, 2);
});

test("提交时间/检查点优先于退回filling的旧状态；只选collect，不重新prepare/submit", () => {
  for (const state of ["filling", "blocked_setup", "awaiting_confirmation", "submitted", "awaiting_collection"] as const) {
    const t = task("paid", { state, submittedAt: "2026-09-29T00:00:00Z" });
    assert.equal(hasJimengSubmission(t), true); assert.equal(jimengTakeoverAction(t), "collect");
  }
  for (const checkpoint of ["submitted", "result_watch_installed", "result_collected"] as const) {
    assert.equal(jimengTakeoverAction(task("paid", { automation: { checkpoint } as TakeoverTask["automation"] })), "collect");
  }
  assert.equal(jimengTakeoverAction(task("paused", { state: "paused", submittedAt: "already" })), null);
  assert.equal(jimengTakeoverAction(task("manual", { state: "awaiting_confirmation", confirmationDecision: "manual_required" })), null);
});

test("wrapper先等READY，Chrome与控制器Job隔离；submitted分支不调用旧prepare脚本", () => {
  const wrapper = readFileSync(new URL("../../scripts/jimeng-takeover-owned.ps1", import.meta.url), "utf8");
  assert.ok(wrapper.indexOf("$ReadyLine = [Console]::ReadLine()") < wrapper.indexOf("Invoke-RestMethod"));
  assert.ok(wrapper.indexOf("start-chrome.ps1") < wrapper.indexOf("$ControllerJobHandle ="));
  assert.match(wrapper, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/u);
  assert.match(wrapper, /if \(-not \$Submitted -and -not \$DeterministicScript\) \{[\s\S]*& \$OriginalScript[\s\S]*-SkipChromeStart/u);
  const collectionBranch = wrapper.split("# Submitted means collection only")[1]!;
  assert.doesNotMatch(collectionBranch, /& \$OriginalScript/u);
  assert.match(collectionBranch, /& \$Node \$WatchScript watch --jobId/u);
  assert.doesNotMatch(collectionBranch, /Start-NoConsoleProcess|\$CodexArgs|collect-\$AttemptId/u);
});

test("外部提交守卫补丁幂等、锚点不匹配拒绝；提交前两次重新读取原task", () => {
  const sample = `async function main() {\n  const task = await getTask(kernelApi, jobId);\n      await submit.click();\n      if (await confirmation.count()) await confirmation.click();\n}`;
  const patched = patchJimengSubmissionGuards(sample);
  assert.equal(patchJimengSubmissionGuards(patched), patched);
  assert.match(patched, /if \(!\["inspect", "watch", "recover-submitted"\]\.includes\(command\)\) assertUnsubmittedTask\(task\)/u);
  assert.equal(patched.split("assertUnsubmittedTask(await getTask(kernelApi, jobId))").length - 1, 2);
  assert.throws(() => patchJimengSubmissionGuards("unknown code"), /版本不匹配/u);
  assert.equal(patchJimengSubmissionGuards(sample.replace(/\n/gu, "\r\n")).includes("\r\n"), true);
});
