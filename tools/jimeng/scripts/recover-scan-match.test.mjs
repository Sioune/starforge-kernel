import assert from "node:assert/strict";
import test from "node:test";
import { promptMarkers, scoreRecordAgainstPrompt, RECOVER_MATCH_MIN_SCORE } from "./recover-scan-match.mjs";

const prompt = [
  "【场景连续性约定·开始】仅按已确认分镜切场…【场景连续性约定·结束】",
  "【0-4秒｜第一项告警】从林见星背后中景起幅，镜头缓慢向前推进。",
  "图片2：P-LJX-A-06=林见星唯一面部身份锚点(character) 图片3：S-PROP-N1S9L7-A-00=库存屏形制锚点(prop)",
].join("");

test("提取参考图标记与段标题", () => {
  const markers = promptMarkers(prompt);
  assert.ok(markers.some(value => value.includes("p-ljx-a-06")), JSON.stringify(markers));
  assert.ok(markers.some(value => value.includes("s-prop-n1s9l7-a-00")), JSON.stringify(markers));
  assert.ok(markers.some(value => value.includes("第一项告警")), JSON.stringify(markers));
});

test("同一条记录（带视频）能高分匹配", () => {
  const record = `${prompt} 即梦 Seedance 2.5 样片 13s 消耗积分 117`;
  const hit = scoreRecordAgainstPrompt(prompt, record, { recordHasVideo: true });
  assert.ok(hit, "应匹配");
  assert.ok(hit.score >= RECOVER_MATCH_MIN_SCORE);
  assert.ok(hit.matchedMarkers >= 2);
});

test("没有视频的记录一律不匹配", () => {
  assert.equal(scoreRecordAgainstPrompt(prompt, `${prompt} 即梦`, { recordHasVideo: false }), null);
});

test("别的镜头（标记不同）不匹配", () => {
  const other = "【0-5秒｜拆解组启动】从基地工作区全景起幅。图片9：S-PROP-N1VZ0V-A-00=藻种稳定剂瓶形制锚点(prop)";
  assert.equal(scoreRecordAgainstPrompt(prompt, other, { recordHasVideo: true }), null);
});

test("只有零星公共字也不算匹配", () => {
  const noise = "镜头缓慢向前推进，但这是另一个分镜的画面内容，与库存屏无关";
  assert.equal(scoreRecordAgainstPrompt(prompt, noise, { recordHasVideo: true }), null);
});
