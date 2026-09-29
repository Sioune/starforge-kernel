import assert from "node:assert/strict";
import { test } from "node:test";
import { startPolling } from "./polling.ts";
import { api } from "./api.ts";

test("停止轮询中止页面 GET，不取消服务器任务或发出额外请求", async () => {
  const original = globalThis.fetch;
  let signal: AbortSignal | undefined, calls = 0;
  globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
    calls++; signal = init?.signal ?? undefined;
    signal?.addEventListener("abort", () => reject(new DOMException("abort", "AbortError")), { once: true });
  });
  const stop = startPolling(() => api.recaps("assembly-poll"), 2000);
  try {
    assert.equal(calls, 1); assert.ok(signal); stop();
    await Promise.resolve(); await Promise.resolve();
    assert.equal(signal.aborted, true); assert.equal(calls, 1);
  } finally { stop(); globalThis.fetch = original; }
});

test("慢请求完成后才计下次间隔，停止后晚到响应不会重启轮询", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0, finish!: () => void;
  const stop = startPolling(() => { calls++; return new Promise<void>(r => { finish = r; }); }, 2000);
  assert.equal(calls, 1); t.mock.timers.tick(10000); assert.equal(calls, 1);
  finish(); await Promise.resolve(); await Promise.resolve();
  t.mock.timers.tick(1999); assert.equal(calls, 1);
  t.mock.timers.tick(1); assert.equal(calls, 2);
  stop(); finish(); await Promise.resolve(); await Promise.resolve();
  t.mock.timers.tick(10000); assert.equal(calls, 2);
});

test("后台页面降频，失败后仍可读取后续状态", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { hidden: true } });
  let calls = 0;
  const stop = startPolling(async () => { calls++; if (calls === 1) throw new Error("temporary"); }, 2000);
  try {
    await Promise.resolve(); await Promise.resolve();
    t.mock.timers.tick(14999); assert.equal(calls, 1);
    t.mock.timers.tick(1); assert.equal(calls, 2);
  } finally {
    stop(); if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  }
});
