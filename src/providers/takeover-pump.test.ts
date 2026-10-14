import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { JimengBrowserTask, JimengWorkerSlot } from "./adapters/jimeng-browser.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-takeover-pump-"));
process.env.KERNEL_DATA_DIR = directory;
// Only creates private task packs; no server pump or external controller is loaded.
process.env.KERNEL_JIMENG_AUTO_TAKEOVER = "1";
const { db } = await import("../db.ts");
const api = await import("./adapters/jimeng-browser.ts");
const { createJimengTakeoverPump } = await import("./takeover-pump.ts");
const workers = [{ slot: "A" as const, cdpPort: 9222, profileDir: "test-a" },
  { slot: "B" as const, cdpPort: 9223, profileDir: "test-b" }];
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
let sequence = 0;
async function task(slot?: JimengWorkerSlot) {
  const id = `job_pump_${++sequence}`;
  const result = await api.jimengBrowserAdapter.submit!({
    profile: { id: "test-browser", label: "隔离任务包", capability: "video", adapter: "jimeng-browser", enabled: true,
      priority: 1, config: { model: "Seedance 2.5 (样片模式)" }, transfer: { dataClasses: ["prompt"], payloadShape: "multipart" }, features: {} },
    jobId: id, dataDir: directory, fetch: async () => { throw new Error("禁止外部调用"); },
    signal: new AbortController().signal, log: () => {},
  }, { prompt: "隔离调度测试，不连接网页", referenceImages: [], options: { browserModel: "Seedance 2.5 (样片模式)", aspectRatio: "3:4", durationSeconds: 10 } });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (slot) assert.ok(api.assignJimengWorkerSlot(id, slot));
  return api.getJimengBrowserTask(id)!;
}
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
function setup(tasks: JimengBrowserTask[], start: (task: JimengBrowserTask) => Promise<void>, enabled = workers) {
  const errors: unknown[] = [];
  const pump = createJimengTakeoverPump({ workers: enabled,
    list: () => tasks.map(t => api.getJimengBrowserTask(t.id)!), get: api.getJimengBrowserTask,
    assign: api.assignJimengWorkerSlot, start, onError: error => { errors.push(error); } });
  return { ...pump, errors };
}

test("A启动挂起时B连续接回后续任务，重复pump不重复启动A", async () => {
  const a = await task("A"), b = await task("B"), next = await task();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [];
  const pump = setup([a, b, next], async t => {
    started.push(t.id);
    if (t.id === a.id) await gate;
    else api.updateJimengBrowserTask(t.id, { state: "completed" });
  });
  try {
    pump.pump(); await turn();
    pump.pump(); await turn();
    pump.pump(); await turn();
    assert.deepEqual(started, [a.id, b.id, next.id]);
    assert.equal(api.getJimengBrowserTask(next.id)?.workerSlot, "B");
    assert.deepEqual(pump.errors, []);
  } finally { release(); await pump.drain(); }
});

test("同位重复绑定及停用工作位不迁移，空位只取未绑定任务", async () => {
  const a1 = await task("A"), a2 = await task("A"), free = await task();
  const started: string[] = [];
  const pump = setup([a1, a2, free], async t => { started.push(t.id); });
  pump.pump(); await pump.drain();
  assert.deepEqual(started, [a1.id, free.id]);
  assert.equal(api.getJimengBrowserTask(a2.id)?.workerSlot, "A");
  const b = await task("B"), other = await task();
  const onlyA = setup([b, other], async t => { started.push(t.id); }, [workers[0]!]);
  onlyA.pump(); await onlyA.drain();
  assert.equal(started.at(-1), other.id);
  assert.equal(api.getJimengBrowserTask(b.id)?.workerSlot, "B");
});

test("准备自动恢复耗尽转人工后释放队首，后续任务继续，原任务素材与工作位不变", async () => {
  const a = await task('A'), b = await task('B'), next = await task();
  const { preparationFailurePatch } = await import('../../tools/jimeng/scripts/reference-upload.mjs');
  const started: string[] = [];
  const pump = setup([a, b, next], async t => {
    started.push(t.id);
    if (t.id === a.id) {
      const current = { ...t, state: 'filling', automation: { ...t.automation, stageAttempt: 3, maxStageAttempts: 3 } };
      api.updateJimengBrowserTask(t.id, preparationFailurePatch(current, 'reference upload failed')!);
    } else api.updateJimengBrowserTask(t.id, { state: 'completed' });
  });
  pump.pump(); await pump.drain(); pump.pump(); await pump.drain();
  assert.deepEqual(started, [a.id, b.id, next.id]);
  assert.equal(api.getJimengBrowserTask(a.id)?.state, 'awaiting_manual');
  assert.equal(api.getJimengBrowserTask(a.id)?.workerSlot, 'A');
  assert.deepEqual(api.getJimengBrowserTask(a.id)?.referenceImages, a.referenceImages);
  assert.equal(api.getJimengBrowserTask(next.id)?.workerSlot, 'A');
});

test("快照后取消、暂停或转人工，不启动旧任务", async () => {
  for (const state of ["cancelled", "paused", "awaiting_manual"] as const) {
    const a = await task("A");
    const pump = setup([a], async () => { assert.fail("旧快照不得启动"); });
    pump.pump();
    api.updateJimengBrowserTask(a.id, { state });
    await pump.drain();
    assert.deepEqual(pump.errors, []);
    assert.equal(api.getJimengBrowserTask(a.id)?.state, state);
  }
});

test("已提交证据和原工作位在多轮调度中保留，只调用原任务", async () => {
  const a = await task("A");
  api.updateJimengBrowserTask(a.id, { state: "awaiting_collection", submittedAt: new Date().toISOString(), automationCheckpoint: "submitted" });
  const { jimengTakeoverAction } = await import("./takeover-owner.ts");
  const pump = setup([a], async t => {
    assert.equal(t.id, a.id); assert.equal(t.workerSlot, "A");
    assert.equal(jimengTakeoverAction(t), "collect");
  });
  pump.pump(); await pump.drain(); pump.pump(); await pump.drain();
  assert.deepEqual(pump.errors, []);
  assert.equal(api.resetJimengBrowserTask(a.id).ok, false);
});

test("A启动异常不挡B，下一轮允许重试而非永久busy", async () => {
  const a = await task("A"), b = await task("B");
  let aCalls = 0, bCalls = 0;
  const pump = setup([a, b], async t => {
    if (t.id === a.id) { aCalls++; throw new Error("模拟A启动故障"); }
    bCalls++; api.updateJimengBrowserTask(t.id, { state: "completed" });
  });
  pump.pump(); await pump.drain(); pump.pump(); await pump.drain();
  assert.equal(aCalls, 2); assert.equal(bCalls, 1); assert.equal(pump.errors.length, 2);
});

test("暂停续跑和未提交重置保留原工作位，不产生不可接管的迁移", async () => {
  const a = await task("A");
  assert.equal(api.pauseJimengBrowserTask(a.id).ok, true);
  assert.equal(api.resumeJimengBrowserTask(a.id).ok, true);
  assert.equal(api.getJimengBrowserTask(a.id)?.workerSlot, "A");
  assert.equal(api.assignJimengWorkerSlot(a.id, "B"), undefined);
  assert.equal(api.resetJimengBrowserTask(a.id).ok, true);
  assert.equal(api.getJimengBrowserTask(a.id)?.workerSlot, "A");
});

test("已占用租约保持工作位，快照后新租约也阻止启动", async () => {
  const a = await task("A"), free = await task();
  const lease = { owner: "fixture", token: "test-only", acquiredAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
  let current = { ...a, automation: { ...a.automation, lease } };
  const started: string[] = [];
  const pump = createJimengTakeoverPump({ workers,
    list: () => [current, api.getJimengBrowserTask(free.id)!],
    get: id => id === a.id ? current : api.getJimengBrowserTask(id), assign: api.assignJimengWorkerSlot,
    start: async t => { started.push(t.id); }, onError: error => { throw error; } });
  pump.pump(); await pump.drain();
  assert.deepEqual(started, [free.id]);
  assert.equal(api.getJimengBrowserTask(free.id)?.workerSlot, "B");
  current = { ...a, automation: { ...a.automation, lease: { ...lease, expiresAt: new Date(0).toISOString() } } };
  pump.pump();
  current = { ...a, automation: { ...a.automation, lease } };
  await pump.drain();
  assert.equal(started.includes(a.id), false);
});

test("增量发现忽略历史终态；真正开始前仍完整新鲜核对工作位租约", async () => {
  const historic = await task("A"), candidate = await task("A");
  api.updateJimengBrowserTask(historic.id, { state: "completed" });
  let discoveryReads = 0, freshReads = 0, candidateReads = 0;
  const liveLease = { owner: "other-current-owner", token: "fixture", acquiredAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const pump = createJimengTakeoverPump({ workers,
    list: (fresh, predicate) => {
      if (fresh) freshReads++; else discoveryReads++;
      const rows = [api.getJimengBrowserTask(candidate.id)!, { ...api.getJimengBrowserTask(historic.id)!,
        ...(fresh ? { automation: { ...historic.automation, lease: liveLease } } : {}) }];
      return rows.filter(row => !predicate || predicate(row));
    }, get: id => { candidateReads++; return api.getJimengBrowserTask(id); }, assign: api.assignJimengWorkerSlot,
    start: async () => { assert.fail("另一个任务的新鲜租约必须阻止启动，不采用发现缓存授权"); }, onError: error => { throw error; } });
  pump.pump(); await pump.drain();
  assert.equal(discoveryReads, 1); assert.equal(freshReads, 1); assert.equal(candidateReads, 1);
  api.updateJimengBrowserTask(candidate.id, { state: "completed" });
  pump.pump(); await pump.drain();
  assert.equal(discoveryReads, 2); assert.equal(freshReads, 1, "没有可执行任务时不全量重读历史任务包");
});
