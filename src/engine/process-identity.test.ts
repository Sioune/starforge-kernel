import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { birthMatches, readProcessBirth } from "./process-identity.ts";

test("OS birth 精确匹配、PID复用及未知证据保持保守", () => {
  const observed = { birth: "windows:638000000000000001", startedAtMs: 5000 };
  assert.equal(birthMatches(observed.birth, 6000, observed), true);
  assert.equal(birthMatches("windows:638000000000000000", 6000, observed), false);
  assert.equal(birthMatches(observed.birth, 6000, null), "unknown");
  assert.equal(birthMatches(null, 4000, observed), false);
  assert.equal(birthMatches(null, 5000, observed), "unknown");
  assert.equal(birthMatches(null, 6000, observed), "unknown");
  assert.equal(birthMatches(null, NaN, observed), "unknown");
  assert.equal(birthMatches(null, 0, observed), "unknown");
  assert.equal(birthMatches(observed.birth, 6000, { birth: "", startedAtMs: 5000 }), "unknown");
});

test("无效 PID 不启动 OS 查询，也不臆测进程已死", async () => {
  for (const pid of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(await readProcessBirth(pid), null);
  }
});

test("真实当前进程的 birth 稳定，异步查询期间事件循环可响应", async (t) => {
  if (process.platform !== "win32" && process.platform !== "linux") return t.skip("该系统没有可靠 birth 实现，保持 unknown");
  const before = Date.now(); let pulses = 0;
  const timer = setInterval(() => pulses++, 1);
  try {
    const firstPending = readProcessBirth(process.pid);
    assert.equal(readProcessBirth(process.pid), firstPending, "同一个 PID 并发读取应合并到同一次 OS 查询");
    const first = await firstPending, second = await readProcessBirth(process.pid);
    assert.ok(first, "当前进程应能获取操作系统创建时间");
    assert.deepEqual(second, first);
    assert.ok(first.startedAtMs <= before + 1);
    assert.equal(birthMatches(first.birth, before, second), true);
    assert.ok(pulses > 0, "查询 OS 创建时间不能阻塞 Node 主线程");
  } finally { clearInterval(timer); }
});

test("真实子进程可读取独立 birth；退出后读取返回 unknown", async (t) => {
  if (process.platform !== "win32" && process.platform !== "linux") return t.skip("该系统保持 unknown");
  const before = Date.now();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true, stdio: "ignore" });
  const closed = once(child, "close");
  try {
    await once(child, "spawn");
    assert.ok(child.pid);
    const birth = await readProcessBirth(child.pid);
    assert.ok(birth, "活动子进程应有可靠创建时间");
    assert.ok(birth.startedAtMs >= before - 1500); // Linux btime is second-granularity; exact identity retains start ticks.
    assert.ok(birth.startedAtMs <= Date.now());
    assert.equal(birthMatches("old-process-birth", before, birth), false);
    assert.equal(birthMatches(null, before - 5000, birth), false);
    child.kill(); await closed;
    assert.equal(await readProcessBirth(child.pid), null);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
});
