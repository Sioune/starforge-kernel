import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyRecovery, planRecoveryIssue, recoveryDue } from "./recovery-policy.ts";

test("技术重审与内容/付费预算分离；快速预算耗尽后低频等待服务，不假通过或遗弃", () => {
  const input = { key: "shot:qc", runId: "run-a", inputVersion: "candidate-a", code: "KEYFRAME_IMAGE_QC_ERROR", message: "timeout" };
  let issue = planRecoveryIssue(input, undefined, 0);
  assert.equal(issue.action, "review-original");
  assert.equal(recoveryDue(issue, "run-a", 0), false);
  assert.equal(recoveryDue(issue, "run-b", 30_000), false);
  assert.equal(recoveryDue(issue, "run-a", 30_000), true);
  for (let i = 1; i < 6; i++) issue = planRecoveryIssue(input, issue, i * 300_000);
  assert.equal(issue.status, "waiting_provider");
  assert.equal(recoveryDue(issue, "run-a", Date.parse(issue.nextCheckAt!)), true);
  assert.deepEqual(issue.attempts, { technical: 6, content: 0, paid: 0 });
  assert.equal(planRecoveryIssue({ ...input, inputVersion: "candidate-b" }, issue).attempts.technical, 1);
});
test("提交后回收只围绕原任务，未知/取消/业务决策不变成付费重试", () => {
  assert.equal(classifyRecovery("JIMENG_SUBMITTED_RESULT_UNRESOLVED").action, "poll-original");
  for (const code of ["PIPELINE_JOB_CANCELLED", "PROP_STORY_INTRODUCTION_UNCONFIRMED", "UNKNOWN"])
    assert.equal(classifyRecovery(code).action, "request-decision");
  assert.equal(classifyRecovery("ASSET_BRIEF_REVIEW_FAILED").action, "repair-input");
});
