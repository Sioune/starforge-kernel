import assert from "node:assert/strict";
import { test } from "node:test";
import { runObservedProcess } from "./process-watchdog.ts";

test("failed media process preserves the filter cause before cascading encoder errors within a bounded log", async () => {
  const script = "process.stderr.write('x'.repeat(12000)+'\\nFirst input timebase does not match second input timebase\\n'+Array.from({length:12},(_,i)=>'encoder cascade '+i).join('\\n'));process.exitCode=22";
  await assert.rejects(runObservedProcess(process.execPath, ["-e", script], { timeoutMs: 5000, idleTimeoutMs: 5000 }), (error: Error) => {
    assert.match(error.message, /First input timebase does not match/u);
    assert.match(error.message, /encoder cascade 11/u);
    assert.ok(error.message.length <= 8000);
    return true;
  });
});

test("idle media worker is terminated without blocking the event loop, and its slot can be reused", async () => {
  let ticks = 0;
  const pulse = setInterval(() => ticks++, 10);
  try {
    await assert.rejects(runObservedProcess(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      timeoutMs: 5000, idleTimeoutMs: 100,
    }), (error: Error & { code?: string }) => error.code === "PROCESS_STALLED");
    assert.ok(ticks >= 2);
    await runObservedProcess(process.execPath, ["-e", "process.stdout.write('done')"], { timeoutMs: 5000, idleTimeoutMs: 1000 });
  } finally { clearInterval(pulse); }
});

test("an active worker cannot evade the overall deadline by emitting heartbeats", async () => {
  await assert.rejects(runObservedProcess(process.execPath, ["-e", "setInterval(()=>process.stdout.write('progress\\n'),20)"], {
    timeoutMs: 250, idleTimeoutMs: 1000,
  }), (error: Error & { code?: string }) => error.code === "PROCESS_TIMEOUT");
});

test("spawn failure closes the child and releases its media resource permit", async () => {
  const { mediaResourceSnapshot } = await import("./media-resource-budget.ts");
  await assert.rejects(runObservedProcess("starforge-test-nonexistent-executable", [],
    { timeoutMs: 1000, idleTimeoutMs: 1000, resourceUnits: 2 }), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  assert.equal(mediaResourceSnapshot().used, 0);
  await runObservedProcess(process.execPath, ["-e", "process.exit(0)"],
    { timeoutMs: 2000, idleTimeoutMs: 2000, resourceUnits: 2 });
});
