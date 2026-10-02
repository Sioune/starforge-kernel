import assert from "node:assert/strict";
import { test, after } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const directory = mkdtempSync(join(tmpdir(), "starforge-cost-revision-test-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, run } = await import("../db.ts");
const { summarizeCosts } = await import("../costs.ts");
const version = () => db.prepare("SELECT version FROM cost_summary_revision").get()!.version;
const add = (id: string, currency = "CNY", micros = 100) => run(`INSERT INTO jobs
  (id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,cost_micros,created_at)
  VALUES(?,'image',?,?,'shot','none','{}','queued',?,'2026-01-01')`, id, id, JSON.stringify({ label: id, pricing: { currency } }), micros);
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("unrelated writes and job progress/output do not invalidate accounting; facts do", () => {
  add("job_cost"); summarizeCosts(); const initial = version();
  db.exec("CREATE TABLE cost_fixture_heartbeat(n INTEGER); INSERT INTO cost_fixture_heartbeat VALUES(0)");
  for (let i = 0; i < 50; i++) {
    run("UPDATE cost_fixture_heartbeat SET n=n+1");
    run("UPDATE jobs SET progress=?,output_json=? WHERE id='job_cost'", i, JSON.stringify({ phase: i }));
    assert.equal(version(), initial);
    assert.equal(summarizeCosts().overall.queuedJobs, 1);
  }
  run("UPDATE jobs SET status='succeeded' WHERE id='job_cost'");
  assert.equal(version(), Number(initial) + 1); assert.equal(summarizeCosts().overall.succeededJobs, 1);
  run("UPDATE jobs SET cost_micros=200,profile_snapshot_json=? WHERE id='job_cost'", JSON.stringify({ label: "历史报价", pricing: { currency: "USD" } }));
  assert.deepEqual(summarizeCosts().overall.amounts, [{ currency: "USD", committedMicros: 200, succeededMicros: 200, failedMicros: 0, activeMicros: 0 }]);
  const result = summarizeCosts(); result.overall.jobs = -1;
  assert.equal(summarizeCosts().overall.jobs, 1, "Caller cannot mutate cache");
});

test("a different connection updates immediately, including insert/delete and label grouping", () => {
  const external = new DatabaseSync(join(directory, "kernel.sqlite"));
  try {
    external.prepare("UPDATE jobs SET status='failed',profile_id='new-profile' WHERE id='job_cost'").run();
    assert.equal(summarizeCosts().overall.failedJobs, 1); assert.equal(summarizeCosts().byProfile[0].key, "new-profile");
    add("job_extra", "CNY", 300); assert.equal(summarizeCosts().overall.jobs, 2);
    external.prepare("DELETE FROM jobs WHERE id='job_extra'").run(); assert.equal(summarizeCosts().overall.jobs, 1);
  } finally { external.close(); }
});

test("rolled-back transaction totals never leak through a reused revision", () => {
  const before = summarizeCosts(), revisionBefore = version();
  db.exec("BEGIN"); run("UPDATE jobs SET cost_micros=444 WHERE id='job_cost'");
  assert.equal(summarizeCosts().overall.amounts[0].committedMicros, 444); db.exec("ROLLBACK");
  assert.equal(version(), revisionBefore);
  // Deliberately do not read between rollback and a second transaction.
  db.exec("BEGIN"); run("UPDATE jobs SET cost_micros=555 WHERE id='job_cost'");
  assert.equal(summarizeCosts().overall.amounts[0].committedMicros, 555); db.exec("ROLLBACK");
  const after = summarizeCosts(); delete (before as Partial<typeof before>).generatedAt; delete (after as Partial<typeof after>).generatedAt;
  assert.deepEqual(after, before);
});
