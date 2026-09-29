import assert from "node:assert/strict";
import { test } from "node:test";
import { parseVideoIdentityReview } from "./video-identity-review.ts";

function character(name = "苏昭宁", status: "pass" | "fail" | "inconclusive" = "pass") {
  const message = status === "fail" ? "S3 出现另一张脸" : "角色被遮挡，无法核验";
  return { name, status, visibleSamples: status === "inconclusive" ? [] : ["S3"],
    genderConsistent: status === "inconclusive" ? null : true,
    identityConsistent: status === "inconclusive" ? null : status === "pass",
    duplicateFree: status === "inconclusive" ? null : true,
    evidence: status === "pass" ? "S3 面部特征与正式锚点一致，无分身" : message,
    issues: status === "pass" ? [] : [message],
    findings: status === "pass" ? [] : [{ ruleId: "IDENTITY", applicability: status === "fail" ? "applicable" : "uncertain",
      condition: "本镜正式角色须保持固定身份", severity: status === "fail" ? "error" : "warning", message,
      evidence: [{ sourceId: "image:1", location: "S3 面部", observation: message }], expected: "保持正式身份",
      repair: { action: status === "fail" ? "rewrite-prompt" : "review-evidence", instruction: status === "fail" ? "恢复正式身份特征" : "核对当前采样与正式身份锚点" } }] };
}
function review(overall: string, characters = [character()]) { return { overall, summary: "依据抽帧核验", characters }; }

test("身份审核要求复核时携带证据，只重审不成为内容返工", () => {
  const c = character("苏昭宁", "fail");
  c.findings[0]!.repair = { action: "review-evidence", instruction: "核实 S3 的侧脸" };
  assert.throws(() => parseVideoIdentityReview(review("fail", [c]), ["苏昭宁"], 2), (error: any) => {
    assert.equal(error.code, "REVIEW_EVIDENCE_REQUIRED");
    assert.equal(error.findings[0].evidence[0].location, "S3 面部");
    return true;
  });
});

test("视频身份总评必须与逐角色事实一致，不以一个通过角色覆盖失败总评", () => {
  assert.equal(parseVideoIdentityReview(review("pass"), ["苏昭宁"], 2).overall, "pass");
  assert.throws(() => parseVideoIdentityReview(review("fail"), ["苏昭宁"], 2), /总评/u);
  const failed = character("萧承煜", "fail");
  assert.equal(parseVideoIdentityReview(review("fail", [character(), failed]), ["苏昭宁", "萧承煜"], 2).findings?.[0]?.ruleId, "IDENTITY");
  assert.throws(() => parseVideoIdentityReview(review("pass", [character(), failed]), ["苏昭宁", "萧承煜"], 2), /总评/u);
});

test("部分遮挡保留带提醒通过；全部不可见不伪造通过，真实失败不能改成不确定", () => {
  const hidden = character("萧承煜", "inconclusive");
  assert.equal(parseVideoIdentityReview(review("pass", [character(), hidden]), ["苏昭宁", "萧承煜"], 1).overall, "pass");
  assert.equal(parseVideoIdentityReview(review("inconclusive", [hidden]), ["萧承煜"], 1).overall, "inconclusive");
  assert.throws(() => parseVideoIdentityReview(review("pass", [hidden]), ["萧承煜"], 1));
  assert.throws(() => parseVideoIdentityReview(review("inconclusive", [{ ...hidden, identityConsistent: false }]), ["萧承煜"], 1));
});

test("漏角色、重复、无样本通过、假样本号、缺证据或规则越界均为无效审核", () => {
  const failed = character("苏昭宁", "fail"), finding = failed.findings[0]!;
  const invalid = [
    review("pass", []), review("pass", [character("未知人物")]), review("pass", [{ ...character(), visibleSamples: [] }]),
    review("pass", [{ ...character(), visibleSamples: ["S9"] }]), review("pass", [{ ...character(), findings: undefined } as never]),
    ...["artifact", "rubric", "image:2", "image:99"].map(sourceId => review("fail", [{ ...failed,
      findings: [{ ...finding, evidence: [{ ...finding.evidence[0]!, sourceId }] }] }])),
    review("fail", [{ ...failed, findings: [{ ...finding, evidence: [{ ...finding.evidence[0]!, location: "S2 面部" }] }] }]),
    review("fail", [{ ...failed, findings: [{ ...finding, ruleId: "STORY_STATE" }] }]),
    review("fail", [{ ...failed, findings: [{ ...finding, applicability: "uncertain" }] }]),
    review("fail", [{ ...failed, issues: ["没有关联的新问题"] }]),
  ];
  for (const value of invalid) assert.throws(() => parseVideoIdentityReview(value, ["苏昭宁"], 2), JSON.stringify(value));
  assert.throws(() => parseVideoIdentityReview(review("pass", [character(), character()]), ["苏昭宁", "萧承煜"], 2));
});
