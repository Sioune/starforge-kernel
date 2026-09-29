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
