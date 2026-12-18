import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTOMATION_MODE_DEFAULTS,
  keyframeReviewProfileIdForMode,
  modeAllowsAdapter,
  modeDefaultProfile,
  resolveAutomationMode,
  type WorkflowPreferenceKey,
} from "./automation-mode.ts";

const TEXT_KEYS: WorkflowPreferenceKey[] = [
  "kernel.engine.asset-brief.text",
  "kernel.engine.asset-mount.text",
  "kernel.engine.episode-resplit.text",
  "kernel.engine.keyframe-prompt.text",
  "kernel.engine.video-prompt.text",
  "kernel.engine.pipeline.text",
  "kernel.engine.assembly-director.text",
];

const IMAGE_KEYS: WorkflowPreferenceKey[] = [
  "kernel.engine.asset-candidate.image",
  "kernel.engine.keyframe.image",
  "kernel.engine.pipeline.image",
];

test("显式项目模式优先于历史 pipeline 文本组合", () => {
  assert.equal(resolveAutomationMode({ automationMode: "codex", "kernel.engine.pipeline.text": "text-deepseek" }), "codex");
  assert.equal(resolveAutomationMode({ automationMode: "deepseek", "kernel.engine.pipeline.text": "text-codex-local" }), "deepseek");
});

test("未写入显式模式的历史项目仍可按旧文本组合兼容识别", () => {
  assert.equal(resolveAutomationMode({ "kernel.engine.pipeline.text": "text-deepseek" }), "deepseek");
  assert.equal(resolveAutomationMode({ "kernel.engine.pipeline.text": "text-codex-local" }), "codex");
  assert.equal(resolveAutomationMode(undefined), "codex");
});

test("Codex 纯血只允许 Codex 文本和图像适配器", () => {
  assert.equal(modeAllowsAdapter("codex", "text", "codex-agent"), true);
  assert.equal(modeAllowsAdapter("codex", "text", "openai-compatible"), false);
  assert.equal(modeAllowsAdapter("codex", "image", "codex-image-agent"), true);
  assert.equal(modeAllowsAdapter("codex", "image", "openai-image"), false);
});

test("DeepSeek 模式禁止任何 Codex 文本和图像回退", () => {
  assert.equal(modeAllowsAdapter("deepseek", "text", "codex-agent"), false);
  assert.equal(modeAllowsAdapter("deepseek", "text", "openai-compatible"), true);
  assert.equal(modeAllowsAdapter("deepseek", "image", "codex-image-agent"), false);
  assert.equal(modeAllowsAdapter("deepseek", "image", "openai-image"), true);
});

test("视频通道与文本/图像运行模式解耦", () => {
  assert.equal(modeAllowsAdapter("codex", "video", "jimeng-browser"), true);
  assert.equal(modeAllowsAdapter("deepseek", "video", "jimeng-browser"), true);
});

test("两种模式的整条默认工作流保持纯净且映射完整", () => {
  for (const key of TEXT_KEYS) {
    assert.equal(modeDefaultProfile("codex", key), "text-codex-local", `Codex 文本键漂移：${key}`);
    assert.equal(modeDefaultProfile("deepseek", key), "text-deepseek", `DeepSeek 文本键漂移：${key}`);
  }
  for (const key of IMAGE_KEYS) {
    assert.equal(modeDefaultProfile("codex", key), "image-codex-local", `Codex 图像键漂移：${key}`);
    assert.equal(modeDefaultProfile("deepseek", key), "image-image2", `DeepSeek 图像键漂移：${key}`);
  }
  assert.deepEqual(
    Object.keys(AUTOMATION_MODE_DEFAULTS.codex).sort(),
    Object.keys(AUTOMATION_MODE_DEFAULTS.deepseek).sort(),
  );
});

test("Gemini纯血文本走 antigravity，图片默认走 Gemini App 并兼容 antigravity 图片", () => {
  assert.equal(resolveAutomationMode({ automationMode: "gemini" }), "gemini");
  assert.equal(modeAllowsAdapter("gemini", "text", "antigravity-agent"), true);
  assert.equal(modeAllowsAdapter("gemini", "text", "codex-agent"), false);
  assert.equal(modeAllowsAdapter("gemini", "text", "openai-compatible"), false);
  assert.equal(modeAllowsAdapter("gemini", "image", "antigravity-image-agent"), true);
  assert.equal(modeAllowsAdapter("gemini", "image", "gemini-app-image-agent"), true);
  assert.equal(modeAllowsAdapter("gemini", "image", "codex-image-agent"), false);
  assert.equal(modeAllowsAdapter("gemini", "video", "jimeng-browser"), true);
  for (const key of TEXT_KEYS) assert.equal(modeDefaultProfile("gemini", key), "text-antigravity-local");
  for (const key of IMAGE_KEYS) assert.equal(modeDefaultProfile("gemini", key), "image-gemini-app-local");
});


test("Gemini/DeepSeek keyframe-total-image review routes to DeepSeek; Codex keeps its review profile", () => {
  assert.equal(keyframeReviewProfileIdForMode("gemini", "text-antigravity-local"), "text-deepseek");
  assert.equal(keyframeReviewProfileIdForMode("codex", "text-codex-local"), "text-codex-local");
  assert.equal(keyframeReviewProfileIdForMode("deepseek", ""), "text-deepseek");
});
