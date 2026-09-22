import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-jimeng-resolve-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { canManuallyResolveJimengTask } = await import("./jimeng-browser.ts");
const { db } = await import("../../db.ts");

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

test("需要人工处理与超时失败的任务都允许人工结案", () => {
  assert.equal(canManuallyResolveJimengTask("awaiting_manual"), true);
  assert.equal(canManuallyResolveJimengTask("failed"), true);
});

test("仍在自动化流程中的任务不允许人工结案", () => {
  const blocked = [
    "awaiting_browser", "filling", "auto_confirming", "awaiting_confirmation",
    "submitted", "awaiting_collection", "collecting_result",
    "blocked_setup", "blocked_interference", "paused", "cancelled", "completed",
  ] as const;
  for (const state of blocked) {
    assert.equal(canManuallyResolveJimengTask(state), false, `${state} 不应允许人工结案`);
  }
});
