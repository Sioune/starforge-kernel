import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const folder = mkdtempSync(join(tmpdir(), "automation-events-"));
process.env.KERNEL_DATA_DIR = folder;
const { db, get } = await import("../db.ts");
const { recordAutomationEvent, clearRecoveryEventThrottleForTests } = await import("./automation-observability.ts");

after(() => { db.close(); rmSync(folder, { recursive: true, force: true }); });

test("重复的恢复回执只记录首次，进度事件不受影响", () => {
  clearRecoveryEventThrottleForTests();
  const input = { episodeId: "eps_throttle", runId: "run_throttle", targetId: "sht_throttle",
    kind: "recovery" as const, detail: { action: "automatic-handoff", result: "resumed" } };
  recordAutomationEvent(input);
  recordAutomationEvent(input);
  recordAutomationEvent(input);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM automation_runtime_events WHERE run_id='run_throttle'")?.n, 1);
  recordAutomationEvent({ ...input, targetId: "sht_other" });
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM automation_runtime_events WHERE run_id='run_throttle'")?.n, 2);
  recordAutomationEvent({ episodeId: "eps_throttle", runId: "run_throttle", kind: "progress", detail: { progress: 0.1 } });
  recordAutomationEvent({ episodeId: "eps_throttle", runId: "run_throttle", kind: "progress", detail: { progress: 0.1 } });
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM automation_runtime_events WHERE run_id='run_throttle'")?.n, 4);
});
