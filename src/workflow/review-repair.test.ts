import assert from "node:assert/strict";
import { test } from "node:test";
import { REVIEW_CONTRACT_VERSION, type ReviewFinding } from "./review-rules.ts";
import { keyframeRepairEvidence, requiresShotReplan, structuredRepairContext } from "./review-repair.ts";

const finding = (overrides: Partial<ReviewFinding> = {}): ReviewFinding => ({
  ruleId: "STORY_STATE", applicability: "applicable", condition: "已确认末格应露出蓝天", severity: "error",
  message: "末格关键结果不可辨认", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "蓝天被完全遮住" }],
  expected: "末格可辨认蓝天", repair: { action: "replan-shot", instruction: "调整末格取景让蓝天可见" }, ...overrides,
});
test("结构化重规划动作优先于中文关键词，原候选及格位证据完整保留", () => {
  const evidence = keyframeRepairEvidence("ast-original", { reviewContractVersion: REVIEW_CONTRACT_VERSION,
    findings: [finding(), finding({ ruleId: "PRESENTATION", severity: "warning", message: "偏好冷色", repair: { action: "rewrite-prompt", instruction: "改成冷色" } })] });
  assert.ok(requiresShotReplan(evidence));
  assert.equal(evidence?.findings.length, 1);
  const context = structuredRepairContext(evidence);
  for (const value of ["ast-original", "STORY_STATE", "右下 Last", "蓝天被完全遮住", "调整末格取景让蓝天可见"]) assert.ok(context.includes(value));
  assert.doesNotMatch(context, /改成冷色|偏好冷色/);
});
test("旧记录和仅提醒不触发结构化重规划，改稿与重规划动作不混用", () => {
  assert.equal(keyframeRepairEvidence("ast-old", { findings: [finding()] }), undefined);
  assert.equal(keyframeRepairEvidence("ast-soft", { reviewContractVersion: REVIEW_CONTRACT_VERSION, findings: [finding({ severity: "warning" })] }), undefined);
  const rewrite = keyframeRepairEvidence("ast-rewrite", { reviewContractVersion: REVIEW_CONTRACT_VERSION,
    findings: [finding({ repair: { action: "rewrite-prompt", instruction: "修正末格描述" } })] });
  assert.equal(requiresShotReplan(rewrite), false);
  assert.equal(requiresShotReplan({ ...rewrite!, contractVersion: "unknown" }), false);
  assert.equal(structuredRepairContext({ ...rewrite!, contractVersion: "unknown" }), "");
});
