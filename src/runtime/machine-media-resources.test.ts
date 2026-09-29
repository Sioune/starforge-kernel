import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "starforge-cross-service-media-"));
// Never fall back to the live machine ledger even when this file is run standalone.
process.env.KERNEL_MEDIA_RESOURCE_DB = join(root, "shared.sqlite");
process.env.KERNEL_MEDIA_RESOURCE_UNITS = "2";
process.env.KERNEL_DATA_DIR = join(root, "test-service-business-db");
const { acquireMediaResources, mediaResourceSnapshot, mediaResourceDiagnostics, mediaResourceDatabasePath } = await import("./media-resource-budget.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { db } = await import("../db.ts");
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) {
    child.kill(); await new Promise<void>(resolve => child.once("close", () => resolve()));
  }
});
// Resource DB handle closes at process exit; do not unlink it while still in use.
after(() => db.close());
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
async function until(check: () => boolean, message = "condition") {
  const end = Date.now() + 12000;
  while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 15));
  assert.ok(check(), message);
}
function worker(mode: string, name: string, capacity = "2") {
  const events: any[] = [], output = join(root, name + (mode === "render" ? ".mp4" : ".txt"));
  const child = spawn(process.execPath, [fileURLToPath(new URL("./fixtures/machine-media-owner.ts", import.meta.url)), mode, FFMPEG_EXECUTABLE, output],
    { windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"], env: { ...process.env,
      KERNEL_DATA_DIR: join(root, name + "-independent-db"), KERNEL_MEDIA_RESOURCE_UNITS: capacity } });
  children.push(child); let stderr = "";
  child.stderr!.on("data", chunk => { stderr += chunk; }); child.on("message", event => events.push(event));
  const closed = new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
  return { child, events, closed, output, stderr: () => stderr };
}

test("读取资源状态不创建文件、不注册许可，也不修改已有共享账本", async () => {
  assert.equal(existsSync(mediaResourceDatabasePath()), false);
  assert.deepEqual(mediaResourceSnapshot(), { limit: 2, used: 0, waiting: 0 }); mediaResourceDiagnostics();
  assert.equal(existsSync(mediaResourceDatabasePath()), false);
  const permit = await acquireMediaResources(2); permit();
  const check = new DatabaseSync(mediaResourceDatabasePath(), { readOnly: true });
  const before = check.prepare("SELECT * FROM media_resource_requests").all();
  mediaResourceSnapshot(); mediaResourceDiagnostics();
  assert.deepEqual(check.prepare("SELECT * FROM media_resource_requests").all(), before); check.close();
});

test("两个独立服务/数据目录的真实 FFmpeg 共享额度，遵守全局 FIFO 且不交叉占满", async () => {
  const held = await acquireMediaResources(2);
  const a = worker("render", "production", "4");
  await until(() => mediaResourceSnapshot().waiting === 1);
  const b = worker("render", "development");
  await until(() => mediaResourceSnapshot().waiting === 2);
  assert.equal(a.events.length, 0); assert.equal(b.events.length, 0);
  let peak = 0, ticks = 0;
  const poll = setInterval(() => { peak = Math.max(peak, mediaResourceSnapshot().used); ticks++; }, 5);
  try {
    held(); assert.equal(await a.closed, 0, a.stderr()); assert.equal(await b.closed, 0, b.stderr());
    assert.ok(existsSync(a.output) && existsSync(b.output)); assert.ok(peak <= 2 && peak > 0); assert.ok(ticks > 10);
    assert.deepEqual(a.events.map(e => e.event), ["started", "rendered"]);
    assert.deepEqual(b.events.map(e => e.event), ["started", "rendered"]);
    assert.ok(a.events[1].at <= b.events[0].at, "second service starts only after first actual process exits");
  } finally { clearInterval(poll); }
});

test("跨服务等待取消不会启动媒体进程，后续服务仍能得到原额度", async () => {
  const held = await acquireMediaResources(2), a = worker("wait", "cancelled");
  await until(() => mediaResourceSnapshot().waiting === 1); a.child.send("cancel");
  assert.equal(await a.closed, 0); assert.equal(a.events[0]?.code, "PROCESS_CANCELLED");
  assert.equal(existsSync(a.output), false); held();
  const b = worker("wait", "after-cancel"); assert.equal(await b.closed, 0); assert.ok(existsSync(b.output));
});

test("持有服务直接崩溃：未启动的预约可回收；仍存活的子进程占用不可抢走", async () => {
  const reserved = worker("crash-reserved", "dead-reservation");
  await until(() => reserved.events.some(e => e.event === "held")); reserved.child.send("crash");
  assert.equal(await reserved.closed, 77);
  const next = await acquireMediaResources(2); next();
  const orphan = worker("crash-child", "orphan-child");
  await until(() => orphan.events.some(e => e.pid)); const pid = orphan.events[0].pid;
  orphan.child.send("crash"); assert.equal(await orphan.closed, 77); assert.doesNotThrow(() => process.kill(pid, 0));
  const b = worker("wait", "after-orphan");
  await until(() => mediaResourceSnapshot().waiting === 1);
  assert.equal(existsSync(b.output), false); assert.equal(mediaResourceSnapshot().used, 2);
  assert.equal(await b.closed, 0); assert.ok(existsSync(b.output));
  assert.deepEqual(mediaResourceSnapshot(), { limit: 2, used: 0, waiting: 0 });
});

test("排队服务崩溃不堵死后续；伪装旧 PID 的预约只回收旧记录，不终止实际活进程", async () => {
  const held = await acquireMediaResources(2), abandoned = worker("wait", "dead-waiter");
  await until(() => mediaResourceSnapshot().waiting === 1);
  abandoned.child.send("crash"); assert.equal(await abandoned.closed, 77);
  const survivor = worker("wait", "surviving-waiter"); held();
  assert.equal(await survivor.closed, 0); assert.ok(existsSync(survivor.output));
  assert.equal(existsSync(abandoned.output), false);
  const check = new DatabaseSync(mediaResourceDatabasePath());
  check.prepare("INSERT INTO media_resource_requests(id,owner_pid,owner_birth,registered_at,units,capacity,state) VALUES(?,?,?,1,2,2,'reserved')")
    .run("reused-pid", process.pid, "not-current-process-birth");
  const next = await acquireMediaResources(2); next();
  assert.equal(check.prepare("SELECT id FROM media_resource_requests WHERE id='reused-pid'").get(), undefined);
  assert.doesNotThrow(() => process.kill(process.pid, 0)); check.close();
});

test("另一服务持有 SQLite 写锁时异步等待，不阻塞事件循环或重复申请", async () => {
  const lock = new DatabaseSync(mediaResourceDatabasePath()); lock.exec("BEGIN IMMEDIATE");
  let granted = false, ticks = 0;
  const pulse = setInterval(() => ticks++, 10);
  const pending = acquireMediaResources(2).then(permit => { granted = true; return permit; });
  try {
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.ok(ticks >= 5); assert.equal(granted, false);
  } finally { lock.exec("ROLLBACK"); lock.close(); clearInterval(pulse); }
  (await pending)(); assert.equal(mediaResourceSnapshot().used, 0);
});

test("启动登记遇锁先等待，子进程登记遇锁仍保留额度；只有真实退出后才能释放", async () => {
  const permit = await acquireMediaResources(2), lock = new DatabaseSync(mediaResourceDatabasePath());
  lock.exec("BEGIN IMMEDIATE");
  let started = false;
  const begin = permit.beginSpawn().then(() => { started = true; });
  await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(started, false);
  lock.exec("ROLLBACK"); await begin;
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},800)"], { windowsHide: true, stdio: "ignore" });
  children.push(child); const closed = new Promise(resolve => child.once("close", resolve));
  try {
    lock.exec("BEGIN IMMEDIATE"); permit.childStarted(child.pid!);
    assert.throws(() => permit(), { code: "MEDIA_RESOURCE_CHILD_ACTIVE" });
    assert.equal(mediaResourceSnapshot().used, 2);
    lock.exec("ROLLBACK");
    await until(() => mediaResourceDiagnostics().reservations.some(r => r.childPid === child.pid && r.state === "running"));
    await closed; permit.childExited(); permit(); assert.equal(mediaResourceSnapshot().used, 0);
  } finally { lock.close(); }
});

test("启动与 PID 落档之间崩溃的未知占用保持阻塞并可诊断，不凭超时伪造进程已结束", async () => {
  const owner = worker("crash-spawning", "ambiguous-start");
  await until(() => owner.events.some(e => e.event === "held")); owner.child.send("crash"); assert.equal(await owner.closed, 77);
  const b = worker("wait", "must-not-bypass"); await until(() => mediaResourceSnapshot().waiting === 1);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(existsSync(b.output), false);
  assert.ok(mediaResourceDiagnostics().reservations.some(r => r.ownerPid === owner.child.pid && r.state === "spawning" && r.childPid === null));
  b.child.send("cancel"); await b.closed;
  // Only this fixture knows it intentionally never spawned a child.
  const cleanup = new DatabaseSync(mediaResourceDatabasePath()); cleanup.prepare("DELETE FROM media_resource_requests WHERE owner_pid=?").run(owner.child.pid!); cleanup.close();
});
