import assert from "node:assert/strict";
import { test, after } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const directory = mkdtempSync(join(tmpdir(), "starforge-cost-display-test-"));
process.env.KERNEL_DATA_DIR = directory;
const { db } = await import("../db.ts");
const { summarizeCosts } = await import("../costs.ts");
const { readCostSummary, closeStatisticsReader } = await import("./statistics-reader.ts");
const add = db.prepare(`INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,cost_micros,created_at)
  VALUES(?,'image',?,?,'shot','none','{}',?,?,?)`);
db.exec("BEGIN");
for (let i = 0; i < 50000; i++) add.run(`job_${i}`, `profile_${i % 12}`,
  i % 13 ? JSON.stringify({ label: `旧通道${i % 12}`, pricing: { currency: ["CNY", "USD", "  USD  ", ""][i % 4] } }) : "not-json",
  ["succeeded", "failed", "cancelled", "running", "queued"][i % 5], i % 7 ? 123 : 0, `2026-01-${String(i % 28 + 1).padStart(2, "0")}`);
db.exec("COMMIT");
after(async () => { await closeStatisticsReader(); db.close(); rmSync(directory, { recursive: true, force: true }); });
const facts = (value: ReturnType<typeof summarizeCosts>) => { const { generatedAt, ...rest } = value; return rest; };

test("cold 50k job HTTP display calculation runs off main thread and preserves every accounting field", async () => {
  const expected = facts(summarizeCosts()), before = db.prepare("SELECT total_changes() n").get()!.n;
  let ticks = 0; const timer = setInterval(() => ticks++, 1);
  try {
    const results = await Promise.all(Array.from({ length: 30 }, () => readCostSummary()));
    assert(ticks > 0, "Cost history blocked the event loop");
    assert.deepEqual(facts(results[0]), expected);
    results[0].overall.jobs = -1; assert.equal(results[1].overall.jobs, 50000);
    assert.equal(db.prepare("SELECT total_changes() n").get()!.n, before);
  } finally { clearInterval(timer); }
});

test("unrelated writes reuse committed cache, actual/external facts immediately invalidate it", async () => {
  db.exec("CREATE TABLE heartbeat(n INTEGER); INSERT INTO heartbeat VALUES(0)");
  const first = await readCostSummary();
  db.exec("UPDATE heartbeat SET n=1; UPDATE jobs SET progress=50 WHERE id='job_1'");
  assert.deepEqual(facts(await readCostSummary()), facts(first));
  const external = new DatabaseSync(join(directory, "kernel.sqlite"));
  try {
    external.prepare("UPDATE jobs SET status='failed',cost_micros=999 WHERE id='job_1'").run();
    assert.deepEqual(facts(await readCostSummary()), facts(summarizeCosts()));
    external.prepare("DELETE FROM jobs WHERE id='job_1'").run();
    assert.equal((await readCostSummary()).overall.jobs, 49999);
  } finally { external.close(); }
});

test("concurrent commit during a cold calculation cannot cache old totals under a new revision", async () => {
  db.exec("UPDATE jobs SET cost_micros=234 WHERE id='job_2'");
  const reading = readCostSummary();
  // The independent reader may have started before or after this commit. Its
  // own revision controls caching; the following fresh read must match truth.
  const external = new DatabaseSync(join(directory, "kernel.sqlite"));
  try { external.exec("UPDATE jobs SET cost_micros=876 WHERE id='job_2'"); await reading; }
  finally { external.close(); }
  assert.deepEqual(facts(await readCostSummary()), facts(summarizeCosts()));
});

test("failed cold query stays explicit, then recovers without synchronous fallback or business writes", async () => {
  db.exec("UPDATE jobs SET cost_micros=333 WHERE id='job_3'; ALTER TABLE jobs RENAME TO missing_jobs_fixture");
  try { await assert.rejects(readCostSummary(), /jobs/); }
  finally { db.exec("ALTER TABLE missing_jobs_fixture RENAME TO jobs"); }
  assert.deepEqual(facts(await readCostSummary()), facts(summarizeCosts()));
});
