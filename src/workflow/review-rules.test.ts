import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReviewFindings, productionReviewRules, reviewFindingSummary, structuredReviewInstructions, type ReviewFinding } from "./review-rules.ts";

const finding = (overrides: Partial<ReviewFinding> = {}): ReviewFinding => ({
  ruleId: "IDENTITY", applicability: "applicable", condition: "确认角色是黑发", severity: "error", message: "黑发写成金发",
  evidence: [{ sourceId: "artifact", location: "人物描述第二句", observation: "出现了金发" }], expected: "已确认黑发",
  repair: { action: "rewrite-prompt", instruction: "恢复黑发" }, ...overrides,
});
const context = { kind: "asset-brief" as const, imageCount: 0 };
test("结构化审核保留规则、适用依据、证据位置与可执行修复，汇总仅来自硬问题", () => {
  const parsed = parseReviewFindings([finding(), finding({ ruleId: "PRESENTATION", severity: "warning", message: "措辞可精简",
    repair: { action: "rewrite-prompt", instruction: "可选精简" } })], context);
  assert.equal(parsed[0].evidence[0].location, "人物描述第二句");
  assert.deepEqual(reviewFindingSummary(parsed), { issues: ["黑发写成金发"], warnings: ["措辞可精简"], feedback: "恢复黑发" });
});
test("不适用、适用性不明、主观偏好和只有规则没有产物证据不能升级为硬错误", () => {
  for (const f of [finding({ applicability: "uncertain" }), finding({ applicability: "not-applicable" }),
    finding({ ruleId: "PRESENTATION" }), finding({ evidence: [{ sourceId: "rubric", location: "规则", observation: "应为黑发" }] }),
    finding({ repair: { action: "rewrite-prompt", instruction: "" } })])
    assert.throws(() => parseReviewFindings([f], context));
  assert.deepEqual(reviewFindingSummary(parseReviewFindings([finding({ applicability: "not-applicable", severity: "info" })], context)),
    { issues: [], warnings: [], feedback: "" });
});
test("图片证据必须属于实际提供清单；无图不能假装看到了像素，不能使用其他产物规则", () => {
  const visual = finding({ evidence: [{ sourceId: "image:1", location: "左下", observation: "头发为金色" }] });
  assert.throws(() => parseReviewFindings([visual], context), /来源/);
  assert.equal(parseReviewFindings([visual], { kind: "asset-image", imageCount: 1 }).length, 1);
  assert.throws(() => parseReviewFindings([finding({ ruleId: "KEYFRAME_LAYOUT" })], context), /不适用/);
  assert.throws(() => parseReviewFindings([finding({ ruleId: "MODEL_INVENTED_REQUIREMENT" })], context), /不存在/);
});
test("结构不完整不能当质量通过；明确产物类型决定共享规则与证据清单", () => {
  for (const raw of [undefined, null, {}, [null], [{ ruleId: "IDENTITY" }], [finding({ evidence: [] })]])
    assert.throws(() => parseReviewFindings(raw, context));
  assert.match(productionReviewRules("asset-brief"), /面部锚点不要求全身/);
  assert.doesNotMatch(productionReviewRules("video-prompt"), /\[KEYFRAME_LAYOUT\]/);
  assert.match(structuredReviewInstructions("video-prompt", 0), /本次没有图像/);
  assert.match(structuredReviewInstructions("keyframe-image", 2), /image:1、image:2/);
});
