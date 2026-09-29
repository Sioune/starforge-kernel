import assert from "node:assert/strict";
import { test } from "node:test";
import { runObservedProcess } from "./process-watchdog.ts";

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
