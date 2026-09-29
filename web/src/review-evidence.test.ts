import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReviewEvidence } from "./review-evidence.ts";
import type { ReviewFinding } from "../../src/workflow/review-rules.ts";

const finding: ReviewFinding = { ruleId: "STORY_STATE", applicability: "applicable", condition: "末格应露出蓝天",
  severity: "error", message: "末格缺失", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "天空被遮住" }],
  expected: "末格露出蓝天", repair: { action: "replan-shot", instruction: "调整末格取景" } };
test("实际审核证据组件展示候选、适用条件、真实参考名、格位和建议动作，不暗示已经执行", () => {
  const html = renderToStaticMarkup(createElement(ReviewEvidence, { assetId: "ast-source", stale: true,
    references: [{ index: 1, title: "当前四格候选" }],
    report: { reviewContractVersion: "production-review-v1", checkedAt: "2026-09-29T00:00:00Z", findings: [finding] } }));
  for (const value of ["ast-source", "STORY_STATE", "当前输入已变化", "适用判断：适用", "当前四格候选 · 右下 Last", "天空被遮住", "期望状态：末格露出蓝天", "建议修复动作（不代表已执行）", "调整末格取景"])
    assert.ok(html.includes(value), value);
  assert.match(html, /<details/); assert.match(html, /<summary/);
});
test("非阻断发现明确标记；模型文字按文本转义，历史无结构报告不伪造证据", () => {
  const html = renderToStaticMarkup(createElement(ReviewEvidence, { assetId: "ast-soft", report: {
    reviewContractVersion: "production-review-v1", findings: [{ ...finding, severity: "warning", applicability: "uncertain", message: "<script>bad()</script>" }],
  } }));
  assert.match(html, /提醒（不阻断）/); assert.match(html, /适用性待核实/);
  assert.doesNotMatch(html, /<script>/); assert.match(html, /&lt;script&gt;/);
  assert.equal(renderToStaticMarkup(createElement(ReviewEvidence, { assetId: "ast-old", report: {} })), "");
  assert.equal(renderToStaticMarkup(createElement(ReviewEvidence, { assetId: "ast-pass", report: { reviewContractVersion: "production-review-v1", findings: [] } })), "");
});
