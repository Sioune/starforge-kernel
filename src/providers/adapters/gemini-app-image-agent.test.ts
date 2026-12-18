import assert from "node:assert/strict";
import test from "node:test";
import {
  buildGeminiAppPrompt,
  geminiAppImageAgentAdapter,
} from "./gemini-app-image-agent.ts";

test("Gemini App image adapter is a sync, single-capability image adapter", () => {
  assert.equal(geminiAppImageAgentAdapter.capability, "image");
  assert.equal(geminiAppImageAgentAdapter.execution, "sync");
  assert.equal(geminiAppImageAgentAdapter.referenceDelivery, "none");
});

test("Gemini App prompt keeps negative prompt, reference order, and aspect ratio", () => {
  const prompt = buildGeminiAppPrompt({
    prompt: "一只橘猫坐在窗台看夕阳",
    negativePrompt: "多余的手指",
    referenceImages: [],
    options: { aspectRatio: "1:1" },
  }, [
    { path: "C:/tmp/one.png", title: "橘猫身份参考" },
    { path: "C:/tmp/two.png", title: "窗台场景参考" },
  ]);
  assert.match(prompt, /一只橘猫坐在窗台看夕阳/);
  assert.match(prompt, /负面提示词（必须避开）\n多余的手指/);
  assert.match(prompt, /参考图 1：橘猫身份参考/);
  assert.match(prompt, /参考图 2：窗台场景参考/);
  assert.match(prompt, /画幅比例：1:1/);
  assert.match(prompt, /只生成一张最终图片/);
});
