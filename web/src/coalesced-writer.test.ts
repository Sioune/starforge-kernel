import assert from "node:assert/strict";
import { test } from "node:test";
import { createCoalescedWriter } from "./coalesced-writer.ts";

test("滑动输入合并最新字段，一次在途写入不会产生并发或丢失其他选项", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const patches: object[] = []; let finish!: () => void, idle = 0;
  const writer = createCoalescedWriter<{ volume?: number; include?: boolean }>({
    write: patch => { patches.push(patch); return new Promise<void>(resolve => { finish = resolve; }); },
    onIdle: () => idle++, onError: () => assert.fail(),
  });
  writer.enqueue({ include: true }); writer.enqueue({ volume: -20 }); writer.enqueue({ volume: -18 });
  t.mock.timers.tick(120); assert.deepEqual(patches, [{ include: true, volume: -18 }]);
  for (let volume = -17; volume <= 0; volume++) writer.enqueue({ volume });
  writer.enqueue({ include: false }); t.mock.timers.tick(10000);
  assert.equal(patches.length, 1); assert.equal(writer.hasPending(), true);
  finish(); await Promise.resolve(); await Promise.resolve(); t.mock.timers.tick(120);
  assert.deepEqual(patches[1], { volume: 0, include: false }); assert.equal(idle, 0);
  finish(); await Promise.resolve(); await Promise.resolve(); assert.equal(idle, 1); assert.equal(writer.hasPending(), false);
  writer.close();
});

test("失败不自动重发；后续明确修改仍可保存，最后才回读实际状态", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0, failures = 0, idle = 0, fail!: (error: Error) => void;
  const writer = createCoalescedWriter<{ mode: string }>({
    write: () => { calls++; return calls === 1 ? new Promise((_, reject) => { fail = reject; }) : Promise.resolve(); },
    onIdle: () => idle++, onError: () => failures++,
  });
  writer.enqueue({ mode: "custom" }); t.mock.timers.tick(120);
  writer.enqueue({ mode: "default" }); fail(new Error("network")); await Promise.resolve(); await Promise.resolve();
  assert.equal(failures, 1); assert.equal(idle, 0); t.mock.timers.tick(120);
  await Promise.resolve(); await Promise.resolve(); assert.equal(calls, 2); assert.equal(idle, 1);
  t.mock.timers.tick(50000); assert.equal(calls, 2); writer.close();
});

test("离页完成已授权修改且不回写新页面；关闭后不接受新修改", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0, callbacks = 0, finish!: () => void;
  const writer = createCoalescedWriter<{ value: number }>({
    write: () => { calls++; return new Promise<void>(resolve => { finish = resolve; }); },
    onIdle: () => callbacks++, onError: () => callbacks++,
  });
  writer.enqueue({ value: 1 }); t.mock.timers.tick(120); writer.enqueue({ value: 2 }); writer.close(); writer.enqueue({ value: 3 });
  finish(); await Promise.resolve(); await Promise.resolve(); t.mock.timers.tick(120);
  assert.equal(calls, 2); assert.equal(callbacks, 0);
  finish(); await Promise.resolve(); await Promise.resolve();
  assert.equal(callbacks, 0); assert.equal(writer.hasPending(), false);
});

test("StrictMode重新启用不接收上一次生命周期回执，也不破坏当前排队修改", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const values: number[] = []; let callbacks = 0, finish!: () => void;
  const writer = createCoalescedWriter<{ value: number }>({
    write: patch => { values.push(patch.value); return new Promise<void>(resolve => { finish = resolve; }); },
    onIdle: () => callbacks++, onError: () => callbacks++,
  });
  writer.enqueue({ value: 1 }); t.mock.timers.tick(120); writer.close(); writer.open(); writer.enqueue({ value: 2 });
  finish(); await Promise.resolve(); await Promise.resolve(); assert.equal(callbacks, 0);
  t.mock.timers.tick(120); assert.deepEqual(values, [1, 2]); finish(); await Promise.resolve(); await Promise.resolve();
  assert.equal(callbacks, 1); writer.close();
});
