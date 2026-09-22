import assert from "node:assert/strict";
import test from "node:test";
import { panelsFromKeyframePrompt } from "./keyframe-panels.ts";

const SAMPLE = [
  "只生成一张完整的图片，采用严格的 2×2 等分四宫格排版。",
  "左上（First，起始画面）：苏昭宁右手端着酒杯坐在桌侧，目光平直看向对面，肩背挺直不动。",
  "右上（过渡1，第一个关键推进）：同一机位下她嘴角缓慢上扬，手腕向外翻转，杯中毒酒轻微晃动。",
  "左下（过渡2，第二个关键推进）：她手腕骤然外转把整杯毒酒泼出，液幕越过桌面散开并带轻微运动模糊。",
  "右下（Last，结束画面，供下一镜衔接）：泼溅完成后她坐回原位扣着空杯，对面人物前襟沾满下淌的酒液。",
  "阅读顺序必须按左上→右上→左下→右下，能一眼看出从 First 到 Last 的剧情走向。",
].join("\n");

test("规范四格正文能还原四格结构", () => {
  const panels = panelsFromKeyframePrompt(SAMPLE);
  assert.ok(panels, "规范正文应当能还原四格");
  assert.equal(panels.length, 4);
  assert.deepEqual(panels.map((panel) => panel.position), ["左上", "右上", "左下", "右下"]);
  assert.deepEqual(panels.map((panel) => panel.role), ["First", "过渡1", "过渡2", "Last"]);
  assert.ok(panels[0]!.description.includes("苏昭宁右手端着酒杯"));
  assert.ok(panels[2]!.description.includes("液幕越过桌面散开"));
  assert.ok(!panels[3]!.description.includes("阅读顺序必须按"), "公共尾段不应混进最后一格描述");
});

test("中文全角括号与冒号同样能还原", () => {
  const text = SAMPLE.replace(/（/gu, "（").replace(/）：/gu, "）：");
  const panels = panelsFromKeyframePrompt(text);
  assert.ok(panels);
  assert.equal(panels.length, 4);
});

test("四格顺序错乱时拒绝还原", () => {
  const lines = SAMPLE.split("\n");
  const swapped = [lines[0]!, lines[2]!, lines[1]!, ...lines.slice(3)].join("\n");
  assert.equal(panelsFromKeyframePrompt(swapped), undefined);
});

test("缺格时拒绝还原", () => {
  const lines = SAMPLE.split("\n");
  const missing = [lines[0]!, lines[1]!, lines[2]!, lines[4]!, lines[5]!].join("\n");
  assert.equal(panelsFromKeyframePrompt(missing), undefined);
});

test("角色标记不可识别时拒绝还原", () => {
  const broken = SAMPLE.replace("左上（First，起始画面）", "左上（开场镜头）");
  assert.equal(panelsFromKeyframePrompt(broken), undefined);
});

test("描述过短时拒绝还原", () => {
  const thin = [
    "左上（First）：短。",
    "右上（过渡1）：也短。",
    "左下（过渡2）：仍短。",
    "右下（Last）：还是短。",
  ].join("\n");
  assert.equal(panelsFromKeyframePrompt(thin), undefined);
});

test("空文本与纯空白返回未定义", () => {
  assert.equal(panelsFromKeyframePrompt(""), undefined);
  assert.equal(panelsFromKeyframePrompt("   \n  "), undefined);
});
