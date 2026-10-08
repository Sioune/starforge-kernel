import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const directory = mkdtempSync(join(tmpdir(), "starforge-statistics-reader-test-"));
process.env.KERNEL_DATA_DIR = directory;
const { db } = await import("../db.ts");
const { readExecutionMetrics, closeStatisticsReader } = await import("./statistics-reader.ts");
const { executionMetricsSnapshot } = await import("../pipeline/execution-metrics.ts");
const stamp = "2026-01-01T00:00:00.000Z", now = Date.parse(stamp) + 5000;
const insert = db.prepare(`INSERT INTO automation_run_observations
  (run_id,episode_id,drama_id,coverage,observation_version,run_scope,execution_mode,observed_at,status,delivered,finished_at)
  VALUES(?,'episode',?,'from-start',2,'production','end-to-end',?,'completed',1,?)`);
const wait = db.prepare(`INSERT INTO automation_wait_observations(run_id,target_key,level,category,since_at,totals_json)
  VALUES(?,'shot:1','shot','closed',?,?)`);
db.exec("BEGIN");
for (let i = 0; i < 8000; i++) { const id = `stats_${i}`; insert.run(id, i % 2 ? "dra_A" : "dra_B", stamp, stamp);
  wait.run(id, stamp, JSON.stringify({ processing: i, "provider-wait": 200 })); }
db.exec("COMMIT");
after(async () => { await closeStatisticsReader(); db.close(); rmSync(directory, { recursive: true, force: true }); });

test("worker preserves synchronous semantics and scopes, without DB writes", async () => {
  const before = db.prepare("SELECT total_changes() n").get()!.n;
  const [a, b, global] = await Promise.all([readExecutionMetrics("dra_A", now), readExecutionMetrics("dra_B", now), readExecutionMetrics(undefined, now)]);
  // Compare the API serialization contract. Native SQLite uses null-prototype
  // rows; thread structured cloning normalizes prototypes but not any fields.
  assert.equal(JSON.stringify(a), JSON.stringify(executionMetricsSnapshot("dra_A", now)));
  assert.equal(JSON.stringify(b), JSON.stringify(executionMetricsSnapshot("dra_B", now)));
  assert.equal(JSON.stringify(global), JSON.stringify(executionMetricsSnapshot(undefined, now)));
  assert.equal(a.completion.eligible, 4000); assert.equal(global.completion.eligible, 8000);
  assert.equal(db.prepare("SELECT total_changes() n").get()!.n, before);
});

test("heavy reads allow event loop progress; duplicate waiters get isolated values", async () => {
  // A warm worker can finish before Windows' timer quantum, so a 1 ms timer
  // cannot prove whether the main thread was blocked. Observe actual loop
  // turns during a fresh asynchronous read instead of relying on wall time.
  await closeStatisticsReader();
  let ticks = 0, observing = true;
  const turn = () => { if (observing) { ticks++; immediate = setImmediate(turn); } };
  let immediate = setImmediate(turn);
  try {
    const reads = Array.from({ length: 40 }, () => readExecutionMetrics(undefined, now));
    const results = await Promise.all(reads);
    assert(ticks > 0, "Main thread blocked until history aggregation completed");
    results[0].completion.eligible = -1; assert.equal(results[1].completion.eligible, 8000);
    assert.equal((await readExecutionMetrics(undefined, now)).completion.eligible, 8000);
  } finally { observing = false; clearImmediate(immediate); }
});

test("new committed facts are read next time; query failure is explicit and recoverable", async () => {
  insert.run("stats_new", "dra_A", stamp, stamp);
  assert.equal((await readExecutionMetrics("dra_A", now)).completion.eligible, 4001);
  db.exec("ALTER TABLE automation_wait_observations RENAME TO statistics_missing_fixture");
  try { await assert.rejects(readExecutionMetrics("dra_A", now), /automation_wait_observations/); }
  finally { db.exec("ALTER TABLE statistics_missing_fixture RENAME TO automation_wait_observations"); }
  assert.equal((await readExecutionMetrics("dra_A", now)).completion.eligible, 4001);
});

test("queue is bounded and a terminated reader can restart without resubmitting work", async () => {
  const requests = Array.from({ length: 32 }, (_, i) => readExecutionMetrics(`dra_queue_${i}`, now));
  await assert.rejects(readExecutionMetrics("dra_queue_overflow", now), /队列繁忙/);
  await Promise.all(requests); await closeStatisticsReader();
  assert.equal((await readExecutionMetrics("dra_A", now)).completion.eligible, 4001);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get()!.n, 0);
});
