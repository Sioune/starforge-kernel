import assert from "node:assert/strict";
import { test } from "node:test";
import { newKeyframeRound, canReplanKeyframe, recordKeyframeGeneration, recordKeyframeQc, keyframeRoundFailed } from "./keyframe-round.ts";

test("文字方案与实际生图各自计数；首轮失败仍可修正并生成第二候选，重复轮询不增加次数", () => {
  let round = newKeyframeRound("round", "2026-10-06", 7);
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
test("技术质检不消耗第二张；第二张通过不是整轮失败；旧流水线不会被被动补充付费次数", () => {
  let round = recordKeyframeGeneration(newKeyframeRound("new", "today", 2), "job1", "p1");
  round = recordKeyframeQc(round, "unowned-original-job", "old", "failed");
  assert.equal(round.generations[0].qc, undefined);
  round = recordKeyframeQc(round, "job1", "a1", "failed");
  round = recordKeyframeGeneration(round, "job2", "p2");
  round = recordKeyframeQc(round, "job2", "a2", "passed");
  assert.equal(keyframeRoundFailed(round), false);
  assert.equal(canReplanKeyframe(undefined, 2), false);
  assert.equal(canReplanKeyframe(newKeyframeRound("human", "today", 2), 2), true);
  assert.equal(canReplanKeyframe(newKeyframeRound("human", "today", 2), 6), false, "文字生成无法产出合格方案时也有上限并交人工");
});
