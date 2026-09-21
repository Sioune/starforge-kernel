import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-distribution-cancel-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { db } = await import("../db.ts");
const { getDistributionTask, transitionDistributionTask } = await import("./distribution.ts");

const now = new Date().toISOString();
db.exec(`
  INSERT INTO dramas (id,title,created_at,updated_at) VALUES ('dra_cancel_test','Cancel Test','${now}','${now}');
  INSERT INTO episodes (id,drama_id,code,title,ord,created_at,updated_at)
    VALUES ('ep_cancel_test','dra_cancel_test','E01','Cancel Test',1,'${now}','${now}');
  INSERT INTO assemblies (id,episode_id,title,created_at,updated_at)
    VALUES ('asm_cancel_test','ep_cancel_test','Cancel Test','${now}','${now}');
  INSERT INTO assembly_renders (id,assembly_id,status,created_at)
    VALUES ('rnd_cancel_test','asm_cancel_test','succeeded','${now}');
  INSERT INTO distribution_tasks
    (id,drama_id,platform,render_id,status,title,description,browser_json,created_at,updated_at)
    VALUES
    ('dst_cancel_active','dra_cancel_test','douyin','rnd_cancel_test','publishing','Test','E01 Test','{"submitClickedAt":"${now}"}','${now}','${now}'),
    ('dst_cancel_manual','dra_cancel_test','xiaohongshu','rnd_cancel_test','awaiting_manual_publish','Test','E01 Test','{}','${now}','${now}'),
    ('dst_cancel_done','dra_cancel_test','kuaishou','rnd_cancel_test','published','Test','E01 Test','{}','${now}','${now}');
`);

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

test("cancel accepts active automatic and manual distribution tasks but rejects published tasks", () => {
  const active = transitionDistributionTask("dst_cancel_active", "cancel", { reason: "test cancellation" });
  assert.equal(active.ok, true);
  assert.equal(getDistributionTask("dst_cancel_active")?.status, "cancelled");
  const activeCancellation = getDistributionTask("dst_cancel_active")?.browser.cancellation as Record<string, unknown>;
  assert.equal(activeCancellation.remoteMayContinue, true);

  const manual = transitionDistributionTask("dst_cancel_manual", "cancel");
  assert.equal(manual.ok, true);
  assert.equal(getDistributionTask("dst_cancel_manual")?.status, "cancelled");
  const manualCancellation = getDistributionTask("dst_cancel_manual")?.browser.cancellation as Record<string, unknown>;
  assert.equal(manualCancellation.manualPlatformActionMayExist, true);

  const completed = transitionDistributionTask("dst_cancel_done", "cancel");
  assert.equal(completed.ok, false);
  assert.match(completed.error, /已经发布完成/);
});
