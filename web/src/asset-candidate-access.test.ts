import assert from "node:assert/strict";
import { test } from "node:test";
import { assetCandidateSetupLocked } from "./asset-candidate-access.ts";

test("新资产和未加载状态锁定候选引擎，AI 完善成功后开放；历史资产不受影响", () => {
  assert.equal(assetCandidateSetupLocked(undefined), true);
  assert.equal(assetCandidateSetupLocked(null), true);
  assert.equal(assetCandidateSetupLocked({ preparationWorkflow: { status: "brief-required" } }), true);
  assert.equal(assetCandidateSetupLocked({ preparationWorkflow: { status: "invalid" } }), true);
  assert.equal(assetCandidateSetupLocked({ preparationWorkflow: { status: "brief-approved" } }), false);
  assert.equal(assetCandidateSetupLocked({ preparationWorkflow: null }), false);
});
