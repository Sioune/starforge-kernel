import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-admission-batch-"));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED = "0";
const { db, run } = await import("../db.ts");
const { withJobAdmissionBatch, tick, WORKER_LANES, getJob } = await import("./runner.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("一轮空闲通道只扫描队列一次；下一轮重新读取，不跨await保留", async t => {
  const prototype = Object.getPrototypeOf(db.prepare("SELECT 1"));
  const original = prototype.all;
  let queueReads = 0, remoteReads = 0, waiterReads = 0;
  t.mock.method(prototype, "all", function(this: { sourceSQL: string }, ...args: unknown[]) {
    if (this.sourceSQL === "SELECT * FROM jobs WHERE status='queued' ORDER BY created_at,id") queueReads++;
    if (this.sourceSQL === "SELECT * FROM jobs WHERE status='running' AND remote_task_id IS NOT NULL ORDER BY started_at,id") remoteReads++;
    if (this.sourceSQL === "SELECT * FROM provider_account_waiters ORDER BY sequence") waiterReads++;
    return original.apply(this, args);
  });
  const dispatch = () => withJobAdmissionBatch(() => WORKER_LANES.map(lane => tick(undefined, lane)));
  assert.ok((await Promise.all(dispatch())).every(result => !result.did));
  assert.equal(queueReads, 1); assert.equal(remoteReads, 1);
  assert.equal(waiterReads, 1);
  await Promise.all(dispatch()); assert.equal(queueReads, 2); assert.equal(remoteReads, 2);
  assert.equal(waiterReads, 2);
  await tick(); assert.equal(queueReads, 3); assert.equal(remoteReads, 3); assert.equal(waiterReads, 4, "批次外保留原新鲜读取");
});

test("同轮另一连接取消/插入即时失效，原任务与取消意图不被队列快照覆盖", async () => {
  const stamp = new Date().toISOString();
  const snapshot = JSON.stringify({ capability: "text", adapter: "fixture-invalid" });
  const insert = (id: string) => run("INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at) VALUES(?,'text','fixture',?,'episode','missing','{}','queued',?)", id, snapshot, stamp);
  const external = new DatabaseSync(join(directory, "kernel.sqlite"));
  try {
    insert("job_admission_cancel");
    const pending = withJobAdmissionBatch(() => {
      const first = tick(undefined, "external-image");
      external.prepare("UPDATE jobs SET status='cancelled' WHERE id='job_admission_cancel'").run();
      external.prepare("INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at) VALUES('job_admission_new','text','fixture',?,'episode','missing','{}','queued',?)").run(snapshot, stamp);
      return [first, tick(undefined, "external-text")];
    });
    const results = await Promise.all(pending);
    assert.equal(results[0].did, false); assert.equal(results[1].did, true);
    assert.equal(getJob("job_admission_cancel")?.status, "cancelled");
    assert.equal(getJob("job_admission_new")?.status, "failed", "隔离无效adapter安全失败，不能执行外部请求");
  } finally { external.close(); }
});
