import assert from "node:assert/strict";
import { test } from "node:test";
import { createFairWorkPump } from "./fair-work-pump.ts";
test("首部剧慢审核不阻塞其他剧，重复tick不派发活动项，等待释放后轮转", async () => {
  const started: string[] = []; let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const pump = createFairWorkPump<{ id: string; drama: string }>({ limit: 2, key: item => item.id, project: item => item.drama,
    work: async item => { started.push(item.id); if (item.id === "a1") await blocked; } });
  const work = [{ id: "a1", drama: "a" }, { id: "a2", drama: "a" }, { id: "b1", drama: "b" }];
  assert.equal(pump.tick(work), 2); assert.equal(pump.tick(work), 0);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(started, ["a1", "b1"]);
  assert.equal(pump.tick(work), 1);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(started, ["a1", "b1", "a2"]);
  release(); await pump.settle(); assert.equal(pump.activeCount, 0);
});

test("一次枚举的重复任务只占一个执行位，其他剧仍可开始", async () => {
  const started: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const pump = createFairWorkPump<{ id: string; drama: string }>({ limit: 3, key: item => item.id,
    project: item => item.drama, work: async item => { started.push(item.id); await blocked; } });
  try {
    assert.equal(pump.tick([{ id: "a", drama: "A" }, { id: "a", drama: "A" }, { id: "b", drama: "B" }, { id: "c", drama: "C" }]), 3);
    await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(started, ["a", "b", "c"]);
    assert.equal(pump.activeCount, 3);
    assert.equal(pump.tick([{ id: "a", drama: "A" }, { id: "a", drama: "B" }]), 0);
  } finally { release(); await pump.settle(); }
});

test("长队列记忆清理按当前任务集合处理，不逐记忆扫描整队列", async () => {
  const count = 4000, items = Array.from({ length: count }, (_, i) => ({ id: String(i), drama: String(i % 4) }));
  let keyCalls = 0;
  // Populate rotation history once, then lower dispatch capacity. Only one
  // remembered item is active during cleanup; history must not rescan the list.
  const options = { limit: count, key: (item: (typeof items)[number]) => { keyCalls++; return item.id; },
    project: (item: (typeof items)[number]) => item.drama, work: async () => {} };
  const pump = createFairWorkPump(options);
  pump.tick(items); await pump.settle();
  options.limit = 1;
  keyCalls = 0; assert.equal(pump.tick(items), 1); await pump.settle();
  assert.ok(keyCalls <= count * 2, `任务标识被读取 ${keyCalls} 次，队列只有 ${count} 项`);
  pump.tick([]); await pump.settle();
});

test("任务离开再出现会释放轮转记忆，错误任务不占死执行位", async () => {
  const started: string[] = [], errors: string[] = [];
  const pump = createFairWorkPump<{ id: string; drama: string }>({ limit: 1, key: item => item.id,
    project: item => item.drama, work: async item => { started.push(item.id); if (item.id === "a") throw new Error("fixture"); },
    onError: (_error, item) => { errors.push(item.id); } });
  const a = { id: "a", drama: "A" }, b = { id: "b", drama: "A" };
  pump.tick([a, b]); await pump.settle();
  pump.tick([b]); await pump.settle();
  pump.tick([b, a]); await pump.settle();
  assert.deepEqual(started, ["a", "b", "a"]);
  assert.deepEqual(errors, ["a", "a"]); assert.equal(pump.activeCount, 0);
});
