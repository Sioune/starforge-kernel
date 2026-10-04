import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import type { TakeoverReservation, TakeoverTask } from "./takeover-owner.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-launch-test-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, run } = await import("../db.ts");
const owner = await import("./takeover-owner.ts");
const { launchReservedJimengTakeover } = await import("./takeover-launch.ts");
owner.ensureTakeoverOwnerSchema();
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
beforeEach(() => { run("DELETE FROM jimeng_takeover_attempts"); run("DELETE FROM jimeng_takeover_worker_health"); });
const A = { slot: "A" as const, cdpPort: 9222, profileDir: "fixture-a" };
const B = { slot: "B" as const, cdpPort: 9223, profileDir: "fixture-b" };
const task = (id = "job_launch"): TakeoverTask => ({ id, workerSlot: "A", state: "awaiting_collection",
  submittedAt: "original-submission", automation: { checkpoint: "submitted" } as TakeoverTask["automation"] });
let now = 1_000_000;
const deps = { now: () => now, ownerIdentity: { pid: 1, birth: "test-parent" },
  probeProcess: async (pid: number) => ({ state: "alive" as const, identity: { pid, birth: `test-${pid}` } }) };
async function reserve(t = task(), worker = A) {
  const result = await owner.reserveJimengTakeover(t, worker, deps);
  assert.ok(result.ok); return result.reservation;
}
function controls() {
  const finished: { exitCode: number | null; error?: string }[] = [], errors: unknown[] = [];
  return { finished, errors,
    bind: (reservation: TakeoverReservation, pid: number) => owner.bindJimengTakeoverProcess(reservation, pid, deps),
    finish: (reservation: TakeoverReservation, outcome: { exitCode: number | null; error?: string }) => owner.finishJimengTakeover(reservation, outcome, deps),
    onFinished: (outcome: { exitCode: number | null; error?: string }) => { finished.push(outcome); },
    onError: (error: unknown) => { errors.push(error); } };
}
function fakeChild() {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  let input = "", kills = 0;
  stdin.on("data", chunk => { input += String(chunk); });
  Object.assign(child, { pid: 2, stdin, stdout, stderr, kill: () => { kills++; return false; } });
  return { child, input: () => input, kills: () => kills, close: (code: number | null = 0) => child.emit("close", code) };
}

test("网页准备失败的结构化错误跨输出块保留，不再只落 exitCode", async () => {
  const reservation = await reserve(), c = controls(), fake = fakeChild();
  await launchReservedJimengTakeover(reservation, { ...c, isCurrent: () => true, spawn: () => fake.child });
  (fake.child.stderr as PassThrough).write('{\n  "ok": false,\n  "error": "JIMENG_REFERENCE_');
  (fake.child.stderr as PassThrough).write('UPLOAD_TIMEOUT: batch 0/7"\n}\n');
  fake.close(1);
  assert.equal(c.finished[0]?.exitCode, 1);
  assert.equal(c.finished[0]?.error, "JIMENG_REFERENCE_UPLOAD_TIMEOUT: batch 0/7");
});

test("预约后同步配置/启动异常会结案退避，B仍继续，原提交任务之后仍只collect", async () => {
  const reservation = await reserve(), c = controls();
  assert.equal(await launchReservedJimengTakeover(reservation, { ...c, isCurrent: () => true,
    spawn: () => { throw new Error("模拟控制器配置写入失败"); } }), false);
  assert.equal(owner.listJimengTakeoverOwners().length, 0);
  assert.equal(c.finished.length, 1); assert.match(c.finished[0]!.error!, /配置写入失败/);
  const retry = await owner.reserveJimengTakeover(task(), A, deps);
  assert.equal(retry.ok, false); if (!retry.ok) assert.equal(retry.reason, "cooldown");
  const other = await owner.reserveJimengTakeover({ ...task("job_b"), workerSlot: "B" }, B, deps);
  assert.ok(other.ok); owner.finishJimengTakeover(other.reservation, { exitCode: 0 }, deps);
  now += 300_001;
  const next = await reserve(); assert.equal(next.attempt, 2); assert.equal(next.action, "collect");
});

test("绑定抛错、kill失败仍保留活进程归属，关stdin不发送READY，close后才释放", async () => {
  const reservation = await reserve(), c = controls(), fake = fakeChild();
  assert.equal(await launchReservedJimengTakeover(reservation, { ...c, isCurrent: () => true, spawn: () => fake.child,
    bind: async () => { throw new Error("模拟身份查询异常"); } }), false);
  assert.equal(fake.input(), ""); assert.equal(fake.kills(), 1);
  assert.equal(owner.listJimengTakeoverOwners().length, 1); assert.equal(c.finished.length, 0);
  fake.close(71);
  assert.equal(owner.listJimengTakeoverOwners().length, 0); assert.equal(c.finished.length, 1);
});

test("error不是进程死亡证明，READY后异常到close前不得重复接管", async () => {
  const reservation = await reserve(), c = controls(), fake = fakeChild();
  assert.equal(await launchReservedJimengTakeover(reservation, { ...c, isCurrent: () => true, spawn: () => fake.child }), true);
  assert.match(fake.input(), /STARFORGE_JIMENG_READY/);
  fake.child.emit("error", new Error("模拟活进程错误"));
  assert.equal(owner.listJimengTakeoverOwners().length, 1);
  assert.equal((await owner.reserveJimengTakeover(task(), A, deps)).ok, false);
  fake.close();
  assert.equal(c.finished[0]?.exitCode, null); assert.match(c.finished[0]!.error!, /活进程错误/);
});

test("绑定等待期间取消任务不发送READY；旧close不结案新归属或更新健康", async () => {
  const reservation = await reserve(), c = controls(), fake = fakeChild();
  let current = true, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const launching = launchReservedJimengTakeover(reservation, { ...c, isCurrent: () => current, spawn: () => fake.child,
    bind: async (reservation, pid) => { await gate; return c.bind(reservation, pid); } });
  current = false; release(); assert.equal(await launching, false);
  assert.equal(fake.input(), ""); assert.equal(owner.listJimengTakeoverOwners().length, 1);
  fake.close(71); now += 300_001;
  const next = await reserve(); fake.close(0);
  assert.equal(c.finished.length, 1); assert.equal(owner.listJimengTakeoverOwners()[0]?.attemptId, next.attemptId);
});

test("子进程在绑定前退出不能随后发送READY，也不能假报成功", async () => {
  const reservation = await reserve(), c = controls(), fake = fakeChild();
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  const launching = launchReservedJimengTakeover(reservation, { ...c, isCurrent: () => true, spawn: () => fake.child,
    bind: async (reservation, pid) => { await gate; return c.bind(reservation, pid); } });
  fake.close(0); release(); assert.equal(await launching, false);
  assert.equal(fake.input(), ""); assert.equal(c.finished[0]?.exitCode, null);
  assert.equal(owner.listJimengTakeoverOwners().length, 0);
});

test("真实spawn不存在程序，error/close完成结案，不留永久reserved", { timeout: 10_000 }, async () => {
  const reservation = await reserve(), c = controls();
  let child!: ChildProcessWithoutNullStreams;
  const launched = launchReservedJimengTakeover(reservation, { ...c, isCurrent: () => true,
    spawn: () => { child = spawn(join(directory, "intentionally-missing-executable.exe"), [], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }); return child; } });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  assert.equal(await launched, false); await closed;
  assert.equal(owner.listJimengTakeoverOwners().length, 0); assert.equal(c.finished.length, 1);
});

test("真实子进程持久绑定后READY，退出只结案一次", { timeout: 15_000 }, async () => {
  const reservation = await reserve(), c = controls();
  let child!: ChildProcessWithoutNullStreams; let output = "";
  let closed!: Promise<unknown>;
  try {
    assert.equal(await launchReservedJimengTakeover(reservation, { ...c, isCurrent: () => true,
      bind: (reservation, pid) => owner.bindJimengTakeoverProcess(reservation, pid),
      onOutput: text => { output += text; },
      spawn: () => { child = spawn(process.execPath, ["-e", "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{console.log(s);process.exit(s.startsWith('STARFORGE_JIMENG_READY:')?0:71)});"],
        { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }); closed = once(child, "close"); return child; } }), true);
    await closed;
    assert.match(output, /STARFORGE_JIMENG_READY/); assert.equal(c.finished.length, 1); assert.equal(c.finished[0]?.exitCode, 0);
    assert.equal(owner.listJimengTakeoverOwners().length, 0);
  } finally { if (child && child.exitCode === null && child.signalCode === null) child.kill(); if (closed) await closed; }
});
