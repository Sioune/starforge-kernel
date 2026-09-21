import assert from "node:assert/strict";
import test from "node:test";
import { canCancelDistributionTask, DISTRIBUTION_TASK_STATUSES } from "./status.ts";

test("every unfinished distribution task can be cancelled", () => {
  for (const status of DISTRIBUTION_TASK_STATUSES) {
    assert.equal(
      canCancelDistributionTask(status),
      status !== "published" && status !== "cancelled",
      `unexpected cancellation result for ${status}`,
    );
  }
});
