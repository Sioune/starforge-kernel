import assert from "node:assert/strict";
import { test } from "node:test";
import { measureApi, measureBackground, measureSyncWork, beginBackgroundYield, performanceSnapshot, measuredSql } from "./metrics.ts";

test("同步片段与调度让出等待分别计时，不把异步等待当同步阻塞", async () => {
  await measureBackground("fixture-yield-wall", async () => {
    measureSyncWork("fixture-sync", () => { const until = performance.now() + 3; while (performance.now() < until) {} });
    const finish = beginBackgroundYield();
    await new Promise(resolve => setTimeout(resolve, 35)); finish();
  });
  const snapshot = performanceSnapshot(), wall = snapshot.background.find(sample => sample.kind === "fixture-yield-wall")!;
  const synchronous = snapshot.synchronousWork.find(sample => sample.kind === "fixture-sync")!;
  assert.ok(wall.explicitYieldWaitP95Ms >= 20, JSON.stringify(wall));
  assert.equal(wall.explicitYieldsP95, 1);
  assert.ok(wall.p95Ms > synchronous.p95Ms + 20, JSON.stringify({ wall, synchronous }));
});

test("请求年龄仅为有界诊断，坏值和未来时间不污染指标，路由不保存实体ID", async () => {
  await measureApi("GET /shots/sht_fixtureprivate", async () => {}, String(Date.now() - 2000));
  await measureApi("GET /fixture-invalid-age", async () => {}, "invalid");
  await measureApi("GET /fixture-future-age", async () => {}, String(Date.now() + 5000));
  const samples = performanceSnapshot().api;
  const valid = samples.find(sample => sample.route === "GET /shots/:id")!;
  assert.equal(valid.requestAgeSamples, 1); assert.ok(valid.requestAgeP95Ms >= 1500);
  assert.equal(samples.find(sample => sample.route === "GET /fixture-invalid-age")!.requestAgeSamples, 0);
  assert.equal(samples.find(sample => sample.route === "GET /fixture-future-age")!.requestAgeSamples, 0);
});

test("SQL来源诊断只保留模板，不泄露参数或字符串字面量", () => {
  measuredSql(() => 1, "SELECT 'fixture-secret-token' AS value WHERE id=?");
  const serialized = JSON.stringify(performanceSnapshot().sqlQueries);
  assert.ok(!serialized.includes("fixture-secret-token"));
  assert.ok(serialized.includes("SELECT ? AS value WHERE id=?"));
});

test("阶段计时保留父轮次SQL总数与显式让出等待，未完成后台不污染已结案样本", async () => {
  await measureBackground("fixture-outer-stage", async () => {
    await measureBackground("fixture-inner-stage", async () => {
      measuredSql(() => 1, "SELECT 1 AS fixture_stage");
      const finish = beginBackgroundYield(); await new Promise(resolve => setTimeout(resolve, 10)); finish();
    });
  });
  const samples = performanceSnapshot().background;
  for (const kind of ["fixture-outer-stage", "fixture-inner-stage"]) {
    const sample = samples.find(sample => sample.kind === kind)!;
    assert.equal(sample.sqlP95, 1); assert.equal(sample.explicitYieldsP95, 1); assert.ok(sample.explicitYieldWaitP95Ms >= 5);
  }
});
