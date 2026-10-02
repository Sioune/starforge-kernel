import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createClosedWaitCache } from "./closed-wait-cache.ts";
import { queryExecutionMetrics, type StatisticsReader } from "./automation-metrics-query.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-closed-wait-cache-"));
process.env.KERNEL_DATA_DIR = directory;
const { db } = await import("../db.ts");
const readonly = new DatabaseSync(join(directory, "kernel.sqlite"), { readOnly: true });
readonly.exec("PRAGMA query_only=ON");
const stamp = "2026-01-01T00:00:00.000Z", now = Date.parse(stamp) + 5000;
const observation = db.prepare(`INSERT INTO automation_run_observations(run_id,episode_id,drama_id,coverage,observation_version,run_scope,execution_mode,observed_at,status)
  VALUES(?,'episode',?,'from-start',2,'production','end-to-end',?,'running')`);
const wait = db.prepare(`INSERT INTO automation_wait_observations(run_id,target_key,level,category,since_at,totals_json) VALUES(?,?,'shot',?,?,?)`);
observation.run("run_a", "dra_A", stamp); observation.run("run_b", "dra_B", stamp);
for (let i = 0; i < 60; i++) wait.run("run_a", `shot:${i}`, "closed", stamp, JSON.stringify({ processing: 10, "provider-wait": 200 }));
wait.run("run_b", "shot:b", "closed", stamp, '{"processing":50}');
let closedReads = 0, rejectNext = false;
const read: StatisticsReader = {
  all: <T>(sql: string, ...args: unknown[]) => {
    if (sql.includes("json_each") && sql.includes("x.category='closed'")) {
      closedReads++; if (rejectNext) { rejectNext = false; throw new Error("isolated closed query failure"); }
    }
    return readonly.prepare(sql).all(...args as never[]) as T[];
  },
  get: <T>(sql: string, ...args: unknown[]) => readonly.prepare(sql).get(...args as never[]) as T | undefined,
};
const cached = createClosedWaitCache(read);
function snapshot(dramaId?: string, clock = now) {
  readonly.exec("BEGIN");
  try {
    const result = queryExecutionMetrics(read, dramaId, clock, cached);
    const original = queryExecutionMetrics(read, dramaId, clock);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), JSON.parse(JSON.stringify(original)));
    readonly.exec("COMMIT"); return result;
  } catch (error) { readonly.exec("ROLLBACK"); throw error; }
}
after(() => { readonly.close(); db.close(); rmSync(directory, { recursive: true, force: true }); });

test("completed history is read once; active timer and accumulated totals remain fresh", () => {
  const first = snapshot("dra_A"); assert.equal(first.targetTimeMs.shot!.processing, 600);
  const reads = closedReads;
  wait.run("run_a", "shot:live", "processing", stamp, '{"processing":23}');
  assert.equal(snapshot("dra_A").targetTimeMs.shot!.processing, 5623);
  db.prepare("UPDATE automation_wait_observations SET totals_json='{\"processing\":31}' WHERE target_key='shot:live'").run();
  assert.equal(snapshot("dra_A", now + 1000).targetTimeMs.shot!.processing, 6631);
  db.prepare("UPDATE automation_run_observations SET status='paused' WHERE run_id='run_a'").run();
  assert.equal(snapshot("dra_A").runs[0]!.status, "paused");
  assert.equal(closedReads, reads, "active writes and wall-clock changes must not invalidate closed history");
  db.prepare("UPDATE automation_wait_observations SET category='closed',totals_json='{\"processing\":81}' WHERE target_key='shot:live'").run();
  assert.equal(snapshot("dra_A").targetTimeMs.shot!.processing, 681); assert.equal(closedReads, reads + 1);
  db.prepare("UPDATE automation_wait_observations SET category='processing' WHERE target_key='shot:live'").run();
  assert.equal(snapshot("dra_A").targetTimeMs.shot!.processing, 5681); assert.equal(closedReads, reads + 2);
});

test("unrelated project writes do not invalidate; external closed edits, deletion and ownership move do", () => {
  snapshot("dra_A"); snapshot("dra_B"); snapshot(); const reads = closedReads;
  const external = new DatabaseSync(join(directory, "kernel.sqlite"));
  try {
    external.prepare("UPDATE automation_wait_observations SET totals_json='{\"processing\":70}' WHERE run_id='run_b'").run();
    snapshot("dra_A"); assert.equal(closedReads, reads);
    assert.equal(snapshot("dra_B").targetTimeMs.shot!.processing, 70); assert.equal(closedReads, reads + 1);
    snapshot(); assert.equal(closedReads, reads + 2);
    external.prepare("UPDATE automation_run_observations SET drama_id='dra_C' WHERE run_id='run_b'").run();
    assert.equal(snapshot("dra_B").targetTimeMs.shot!.processing, undefined);
    assert.equal(snapshot("dra_C").targetTimeMs.shot!.processing, 70);
    const movedReads = closedReads;
    assert.throws(() => external.prepare("DELETE FROM automation_run_observations WHERE run_id='run_b'").run(), /FOREIGN KEY/);
    assert.equal(snapshot("dra_C").targetTimeMs.shot!.processing, 70);
    assert.equal(closedReads, movedReads, "rejected deletion must not publish a new revision");
    external.prepare("DELETE FROM automation_wait_observations WHERE run_id='run_b'").run();
    assert.equal(snapshot("dra_C").targetTimeMs.shot!.processing, undefined);
    external.prepare("DELETE FROM automation_run_observations WHERE run_id='run_b'").run();
    observation.run("run_b", "dra_D", stamp);
    wait.run("run_b", "shot:b", "closed", stamp, '{"processing":70}');
    assert.equal(snapshot("dra_D").targetTimeMs.shot!.processing, 70);
    external.prepare("DELETE FROM automation_wait_observations WHERE run_id='run_b'").run();
    assert.equal(snapshot("dra_D").targetTimeMs.shot!.processing, undefined);
  } finally { external.close(); }
});

test("WAL snapshot cannot see uncommitted closed facts or reuse rolled-back cache; failed computation is retried", () => {
  const before = snapshot("dra_A"), reads = closedReads;
  db.exec("BEGIN"); db.prepare("UPDATE automation_wait_observations SET totals_json='{\"processing\":900}' WHERE run_id='run_a' AND category='closed'").run();
  assert.deepEqual(snapshot("dra_A"), before); db.exec("ROLLBACK"); assert.equal(closedReads, reads);
  db.prepare("UPDATE automation_wait_observations SET totals_json='{\"processing\":20}' WHERE run_id='run_a' AND category='closed'").run();
  rejectNext = true; assert.throws(() => snapshot("dra_A"), /isolated closed query failure/);
  assert.equal(snapshot("dra_A").targetTimeMs.shot!.processing, 6281);
  assert.equal(closedReads, reads + 2, "failed query must not publish a new cached revision");
  assert.equal(readonly.prepare("SELECT total_changes() n").get()!.n, 0);
});

test("history retention is bounded by project count; evicted scope rebuilds and returned rows are isolated", () => {
  const rows = cached("dra_A"); rows[0]!.ms = -1; assert.notEqual(cached("dra_A")[0]!.ms, -1);
  for (let i = 0; i < 9; i++) snapshot(`dra_lru_${i}`);
  const reads = closedReads; snapshot("dra_A"); assert.equal(closedReads, reads + 1);
  snapshot("dra_A"); assert.equal(closedReads, reads + 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get()!.n, 0);
});

test("closed row ownership, level and malformed totals preserve the uncached aggregation contract", () => {
  observation.run("run_e", "dra_E", stamp); observation.run("run_f", "dra_F", stamp);
  snapshot("dra_E"); snapshot("dra_F");
  wait.run("run_e", "shot:move", "closed", stamp, '{"processing":15,"negative":-2,"text":"999","empty":null}');
  const value = snapshot("dra_E").targetTimeMs.shot!;
  assert.equal(value.processing, 15); assert.equal(value.negative, 0); assert.equal(value.text, undefined);
  db.prepare("UPDATE automation_wait_observations SET run_id='run_f',level='episode' WHERE run_id='run_e'").run();
  assert.equal(snapshot("dra_E").targetTimeMs.shot!.processing, undefined);
  assert.equal(snapshot("dra_F").targetTimeMs.episode!.processing, 15);
  const reads = closedReads;
  db.prepare("UPDATE automation_wait_observations SET since_at=?,target_key='renamed' WHERE run_id='run_f'").run("not-a-date");
  assert.equal(snapshot("dra_F").targetTimeMs.episode!.processing, 15);
  assert.equal(closedReads, reads, "closed dates and target labels do not affect settled totals");
  db.prepare("UPDATE automation_wait_observations SET totals_json='malformed' WHERE run_id='run_f'").run();
  assert.equal(snapshot("dra_F").targetTimeMs.episode!.processing, undefined);
  db.prepare("UPDATE automation_wait_observations SET totals_json='{\"processing\":27}' WHERE run_id='run_f'").run();
  assert.equal(snapshot("dra_F").targetTimeMs.episode!.processing, 27);
});

test("a committed external change during a WAL read is visible on the next snapshot, not mixed into the current one", () => {
  const external = new DatabaseSync(join(directory, "kernel.sqlite"));
  readonly.exec("BEGIN");
  try {
    const old = queryExecutionMetrics(read, "dra_F", now, cached);
    external.prepare("UPDATE automation_wait_observations SET totals_json='{\"processing\":39}' WHERE run_id='run_f'").run();
    assert.deepEqual(queryExecutionMetrics(read, "dra_F", now, cached), old);
    assert.deepEqual(JSON.parse(JSON.stringify(old)), JSON.parse(JSON.stringify(queryExecutionMetrics(read, "dra_F", now))));
    readonly.exec("COMMIT");
  } catch (error) { if (readonly.isTransaction) readonly.exec("ROLLBACK"); throw error; }
  finally { external.close(); }
  assert.equal(snapshot("dra_F").targetTimeMs.episode!.processing, 39);
});

test("one oversized history result is served correctly without being retained across requests", () => {
  observation.run("run_large", "dra_Large", stamp);
  const totals = Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [`category-${i}-${"a".repeat(25)}`, i]));
  wait.run("run_large", "shot:large", "closed", stamp, JSON.stringify(totals));
  const reads = closedReads;
  assert.equal(Object.keys(snapshot("dra_Large").targetTimeMs.shot!).length, 4000);
  assert.equal(Object.keys(snapshot("dra_Large").targetTimeMs.shot!).length, 4000);
  assert.equal(closedReads, reads + 2, "results larger than 256 KiB must not consume the worker cache budget");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get()!.n, 0);
});
