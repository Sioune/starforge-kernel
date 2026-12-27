import assert from "node:assert/strict";
import { test } from "node:test";
import { allowsPreSubmissionVideoRetry, classifyRecovery, isTransientTechnicalFailure, planRecoveryIssue, recoveryDue } from "./recovery-policy.ts";

test("旧回执只按明确技术码兼容，不靠子串或非布尔标记授权重试", () => {
  for (const code of ["CODEX_QUEUE_TIMEOUT", "CODEX_PROCESS_ERROR", "NETWORK_ERROR", "CODEX_RUN_FAILED", "INVOKE_FAILED", "HTTP_408"]) {
    assert.equal(isTransientTechnicalFailure(code), true, code);
    assert.equal(isTransientTechnicalFailure(code, false), false, code);
  }
  for (const code of ["CODEX_INVALID_OUTPUT_SCHEMA", "FACE_GRID_INVALID_OUTPUT", "CUSTOM_TIMEOUT_POLICY_DENIED", "UNKNOWN"]) {
    assert.equal(isTransientTechnicalFailure(code), false, code);
    assert.equal(isTransientTechnicalFailure(code, "true" as unknown as boolean), false, code);
  }
  assert.equal(isTransientTechnicalFailure("CODEX_TIMEOUT", "false" as unknown as boolean), true);
});

test("结构化可重试性保留；未知临时服务码可恢复，显式不可重试不得循环", () => {
  assert.equal(classifyRecovery("PROVIDER_TEMPORARILY_UNAVAILABLE", true).category, "technical");
  assert.equal(classifyRecovery("CODEX_TIMEOUT", false).category, "decision");
  assert.equal(classifyRecovery("UNKNOWN_FAILURE").category, "decision");
  const issue = planRecoveryIssue({ key: "director", runId: "run", inputVersion: "edl", code: "PROVIDER_TEMPORARILY_UNAVAILABLE",
    message: "busy", retryable: true });
  assert.equal(issue.retryable, true);
  assert.deepEqual(issue.attempts, { technical: 1, content: 0, paid: 0 });
});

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

test("只允许未提交付费视频的明确可重试上传失败自动重投", () => {
  const upload = { capability: "video", status: "failed", adapter: "dreamina-canvas-cli", retryable: true,
    remoteTaskId: null, hasOutput: false };
  assert.equal(allowsPreSubmissionVideoRetry(upload), true);
  assert.equal(allowsPreSubmissionVideoRetry({ ...upload, remoteTaskId: "remote-paid-task" }), false);
  assert.equal(allowsPreSubmissionVideoRetry({ ...upload, hasOutput: true }), false);
  assert.equal(allowsPreSubmissionVideoRetry({ ...upload, retryable: false }), false);
  assert.equal(allowsPreSubmissionVideoRetry({ ...upload, adapter: "jimeng-browser" }), false);
  assert.equal(allowsPreSubmissionVideoRetry({ ...upload, capability: "image" }), false);
});
