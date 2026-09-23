import assert from "node:assert/strict";
import test from "node:test";
import { keyframePolicyWithoutVisualReview, normalizePipelineExecutionMode, shouldStopAtKeyframeGate } from "./pipeline-mode.ts";

test("历史流水线缺少执行模式时保持一站到底兼容", () => {
  assert.equal(normalizePipelineExecutionMode(undefined), "end-to-end");
  assert.equal(normalizePipelineExecutionMode("unknown"), "end-to-end");
});

test("关键帧闸门只截断生产流水线，不截断独立总装", () => {
  assert.equal(shouldStopAtKeyframeGate("keyframe-gated", "production"), true);
  assert.equal(shouldStopAtKeyframeGate("end-to-end", "production"), false);
  assert.equal(shouldStopAtKeyframeGate("keyframe-gated", "assembly"), false);
});

test("无视觉审核时，高品质留人工、快速模式自动优选", () => {
  assert.equal(keyframePolicyWithoutVisualReview("keyframe-gated", "production"), "manual-gate");
  assert.equal(keyframePolicyWithoutVisualReview("end-to-end", "production"), "auto-select");
  assert.equal(keyframePolicyWithoutVisualReview("keyframe-gated", "assembly"), "auto-select");
});
