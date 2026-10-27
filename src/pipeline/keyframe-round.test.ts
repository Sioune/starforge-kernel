import assert from "node:assert/strict";
import { test } from "node:test";
import { newKeyframeRound, canReplanKeyframe, recordKeyframeGeneration, recordKeyframeQc, keyframeRoundFailed, canRetryKeyframeExecution } from "./keyframe-round.ts";

test("文字方案与实际生图各自计数；首轮失败仍可修正并生成第二候选，重复轮询不增加次数", () => {
  let round = newKeyframeRound("round", "2026-10-06", 7, 2);
  assert.equal(canReplanKeyframe(round, 9), true, "两次文字任务不等于两张图片");
  round = recordKeyframeGeneration(round, "image1", "plan1");
  round = recordKeyframeQc(round, "image1", "candidate1", "failed");
  round = JSON.parse(JSON.stringify(round)); // actual persisted state after restart
  round = recordKeyframeGeneration(round, "image1", "plan1");
  round = recordKeyframeQc(round, "image1", "candidate1", "failed");
  assert.equal(round.generations.length, 1);
  assert.equal(keyframeRoundFailed(round), false);
  assert.equal(canReplanKeyframe(round, 10), true);
  round = recordKeyframeGeneration(round, "image2", "corrected-plan");
  assert.equal(keyframeRoundFailed(round), false, "必须等第二张真实质检，提交不是失败");
  round = recordKeyframeQc(round, "image2", "candidate2", "failed");
  assert.equal(keyframeRoundFailed(round), true);
  assert.equal(canReplanKeyframe(round, 10), false);
  assert.throws(() => recordKeyframeGeneration(round, "image3", "plan3"), /EXHAUSTED/);
  assert.deepEqual(round.generations.map(item => item.assetId), ["candidate1", "candidate2"]);
});
test("实际候选执行偏差可使用原有效方案的第二次预算，不能放过冲突、缺资产、未知回执或第三次生图", () => {
  let round = recordKeyframeGeneration(newKeyframeRound("round", "now", 2, 2), "image1", "valid-plan");
  round = recordKeyframeQc(round, "image1", "candidate1", "failed");
  const audit = { verdict: "uncertain", invariants: Array.from({ length: 3 }, () => ({ status: "preserved" })) };
  const eligible = (r = round, signature = "valid-plan", candidate = "candidate1", reviewed = true, a = audit) =>
    canRetryKeyframeExecution(r, signature, candidate, reviewed, a);
  assert(eligible());
  assert(!eligible(round, "changed-source"));
  assert(canRetryKeyframeExecution(round,"current-reviewed-input","candidate1",true,audit,"current-reviewed-input"));
  assert(!canRetryKeyframeExecution(round,"current-reviewed-input","candidate1",true,audit,"stale-reviewed-input"));
  assert(!eligible(round, "valid-plan", "foreign-candidate"));
  assert(!eligible(round, "valid-plan", "candidate1", false));
  assert(!eligible(round, "valid-plan", "candidate1", true, { ...audit, verdict: "conflict" }));
  assert(!eligible(round, "valid-plan", "candidate1", true, { ...audit, invariants: [{ status: "uncertain" }] }));
  assert(!eligible({ ...round, executionRetry: { sourceAssetId: "candidate1", sourceJobId: "image1", auditJobId: "audit", reason: "QC" } }));
  assert(!eligible(recordKeyframeGeneration(round, "image2", "repair")));
  assert(!canRetryKeyframeExecution(undefined, "valid-plan", "candidate1", true, audit));
});
test("技术质检不消耗第二张；第二张通过不是整轮失败；旧流水线不会被被动补充付费次数", () => {
  let round = recordKeyframeGeneration(newKeyframeRound("new", "today", 2), "job1", "p1");
  round = recordKeyframeQc(round, "unowned-original-job", "old", "failed");
  assert.equal(round.generations[0].qc, undefined);
  round = recordKeyframeQc(round, "job1", "a1", "failed");
  round = recordKeyframeGeneration(round, "job2", "p2");
  round = recordKeyframeQc(round, "job2", "a2", "passed");
  assert.equal(keyframeRoundFailed(round), false);
  assert.equal(canReplanKeyframe(undefined, 2), true);
  assert.equal(canReplanKeyframe(newKeyframeRound("human", "today", 2), 2), true);
  assert.equal(canReplanKeyframe(newKeyframeRound("human", "today", 2, 2), 1000000), true, "文字修正次数不阻止尚有生图预算的轮次");
  assert.equal(canReplanKeyframe({ ...newKeyframeRound("legacy", "today", 0, 8), replanLimit: 16 }, 1000000), true, "历史文字上限不再生效");
});
test("默认四张、项目可设两至六张；只在全部实际质检失败且上限耗尽时结束", () => {
  assert.equal(newKeyframeRound("default", "now", 0).imageLimit, 4);
  for (const limit of [1, 2, 4, 5, 6]) {
    let round = newKeyframeRound("round", "now", 0, limit);
    for (let index = 0; index < limit; index++) {
      assert(canReplanKeyframe(round, index));
      round = recordKeyframeGeneration(round, `job${index}`, `input${index}`);
      assert.equal(keyframeRoundFailed(round), false);
      round = recordKeyframeQc(round, `job${index}`, `asset${index}`, "failed");
      assert.equal(keyframeRoundFailed(round), index === limit - 1);
      assert.equal(recordKeyframeGeneration(round, `job${index}`, `input${index}`), round);
      round = JSON.parse(JSON.stringify(round));
    }
    assert.equal(canReplanKeyframe(round, limit), false);
    assert.throws(() => recordKeyframeGeneration(round, "extra", "input"), /EXHAUSTED/);
  }
});
test("上限调整沿用原轮次数，执行偏差可修复第三至第六张，原候选与三项独立核验仍必需", () => {
  let round = newKeyframeRound("same-round", "now", 0, 6);
  const audit = { verdict: "equivalent", invariants: Array.from({ length: 3 }, () => ({ status: "preserved" })) };
  for (let i = 1; i <= 6; i++) {
    round = recordKeyframeGeneration(round, `job${i}`, "valid-input");
    round = recordKeyframeQc(round, `job${i}`, `asset${i}`, "failed");
    assert.equal(canRetryKeyframeExecution(round,"valid-input",`asset${i}`,true,audit), i<6);
    assert(!canRetryKeyframeExecution(round,"changed-input",`asset${i}`,true,audit));
    if (i<6) round={...round,executionRetry:{sourceJobId:`job${i}`,sourceAssetId:`asset${i}`,auditJobId:`audit${i}`,reason:"QC"}};
  }
  const lowered={...round,imageLimit:2};
  assert.equal(lowered.generations.length,6);assert.equal(canReplanKeyframe(lowered,3),false);
  assert.throws(()=>recordKeyframeGeneration(lowered,"job7","valid-input"),/EXHAUSTED/);
});
