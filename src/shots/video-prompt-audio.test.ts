import assert from "node:assert/strict";
import { test } from "node:test";
import { videoPromptAudioIssues, type PromptAudioLine } from "./video-prompt-audio.ts";

const dialogue: PromptAudioLine[] = [
  { speaker: "苏靖", line: "多大的人了，这是怎么了？", startSec: 0, endSec: 3 },
  { speaker: "苏昭宁", line: "爹。", startSec: 4, endSec: 5 },
  { speaker: "苏昭宁", line: "爹，如果有一天我要做一件大逆不道的事，可能会掉脑袋呢？", startSec: 5, endSec: 10 },
  { speaker: "苏靖", line: "那记得先告诉爹。爹看看能不能替你把罪顶了。", startSec: 10, endSec: 15 },
];
const blocks = dialogue.map((entry) => `【${entry.startSec}-${entry.endSec}秒｜对白】${entry.speaker}对白（${entry.startSec}-${entry.endSec}秒）：「${entry.line}」`);
const prompt = blocks.join("\n");

test("凤阙E02 SH003：长句包含短句不算独立对白重复", () => {
  assert.deepEqual(videoPromptAudioIssues(prompt, dialogue, []), []);
  assert.deepEqual(videoPromptAudioIssues([blocks[3], ...blocks.slice(0, 3)].join("\n"), dialogue, []), []);
});

test("短句缺失不能用长句内的同文片段代替", () => {
  assert.ok(videoPromptAudioIssues(blocks.filter((_, i) => i !== 1).join("\n"), dialogue, [])
    .includes("台词没有逐字完整出现：「爹。」"));
  assert.ok(videoPromptAudioIssues("【4-5秒】苏昭宁说「快告诉爹。」", [dialogue[1]], [])
    .includes("台词没有逐字完整出现：「爹。」"));
});

test("真正追加短句或长句仍拦截，不放宽台词次数", () => {
  assert.ok(videoPromptAudioIssues(prompt + "\n苏昭宁再次说「爹。」", dialogue, []).some((issue) => issue.includes("重复：「爹。")));
  assert.ok(videoPromptAudioIssues(prompt + "\n" + blocks[3], dialogue, []).some((issue) => issue.includes("重复：「那记得")));
});

test("中文、英文引号和历史无引号格式兼容", () => {
  for (const [open, close] of [["“", "”"], ["『", "』"], ["‘", "’"], ['"', '"'], ["", ""]]) {
    assert.deepEqual(videoPromptAudioIssues(prompt.replaceAll("「", open).replaceAll("」", close), dialogue, []), []);
  }
});

test("同文完整台词出现两次，逐次匹配说话者和时段，不能复用一个实例", () => {
  const entries = [{ speaker: "甲", line: "爹。", startSec: 0, endSec: 1 },
    { speaker: "乙", line: "爹。", startSec: 2, endSec: 3 }];
  const first = "【0-1秒】甲对白（0-1秒）：「爹。」";
  const second = "【2-3秒】乙对白（2-3秒）：「爹。」";
  assert.deepEqual(videoPromptAudioIssues(first + second, entries, []), []);
  assert.ok(videoPromptAudioIssues(first, entries, []).some((issue) => issue.includes("没有逐字完整")));
  assert.ok(videoPromptAudioIssues(first + second.replaceAll("2-3秒", "4-5秒"), entries, []).some((issue) => issue.includes("原始时间 2-3")));
  assert.ok(videoPromptAudioIssues(first + second.replace("乙", "丙"), entries, []).some((issue) => issue.includes("说话者乙")));
});

test("对白和旁白同文仍需两次完整呈现，旁白保留画外音与非口型约束", () => {
  const spoken = [{ speaker: "甲", line: "回来了。", startSec: 0, endSec: 1 }];
  const narration = [{ line: "回来了。", startSec: 2, endSec: 3 }];
  const first = "【0-1秒】甲对白：「回来了。」";
  const second = "【2-3秒】画外旁白：「回来了。」（不做人物口型）";
  assert.deepEqual(videoPromptAudioIssues(first + second, spoken, narration), []);
  assert.ok(videoPromptAudioIssues(first, spoken, narration).some((issue) => issue.includes("旁白没有")));
  assert.ok(videoPromptAudioIssues(first + second.replace("不做", "需要做"), spoken, narration).some((issue) => issue.includes("画外音")));
});

test("时间数字有边界，自然时间写法与小数时间继续有效", () => {
  const entry = [{ speaker: "甲", line: "走。", startSec: 4, endSec: 5 }];
  assert.ok(videoPromptAudioIssues("甲14-5秒说「走。」", entry, []).some((issue) => issue.includes("原始时间")));
  assert.deepEqual(videoPromptAudioIssues("甲第4秒开始说「走。」，持续至第5秒", entry, []), []);
  assert.deepEqual(videoPromptAudioIssues("甲0.5–1.5秒说「走。」", [{ ...entry[0], startSec: 0.5, endSec: 1.5 }], []), []);
});
