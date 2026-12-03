import assert from "node:assert/strict";
import test from "node:test";
import {
  allocateSegmentTimings,
  segmentSubtitleCues,
  splitSubtitleText,
  stripTrailingPunctuation,
  subtitleTextWeight,
} from "./subtitle-segmentation.ts";

/** 去掉所有标点后的文字，用来核对"只删标点、不改字"。 */
const bare = (value: string) => value.replace(/[。！？!?…；;，、：:,.~～—]/gu, "");

test("段尾标点一律不显示", () => {
  assert.equal(stripTrailingPunctuation("这是一句话。"), "这是一句话");
  assert.equal(stripTrailingPunctuation("真的吗？！"), "真的吗");
  assert.equal(stripTrailingPunctuation("就这样……"), "就这样");
  assert.equal(stripTrailingPunctuation("他说：好。"), "他说：好");
  assert.deepEqual(splitSubtitleText("今天先到这里。"), ["今天先到这里"]);
});

test("短句不切分且不带标点", () => {
  assert.deepEqual(splitSubtitleText("这是一句很短的话。"), ["这是一句很短的话"]);
});

test("放宽 2 个字符：刚好超一点的长字幕保持单条", () => {
  const text = "一二三四五六七八九十一二三四五六七八九十甲";
  assert.ok(subtitleTextWeight(text) > 20, "需要超过基础上限");
  assert.ok(subtitleTextWeight(text) <= 22, "但不超过放宽后的上限");
  assert.deepEqual(splitSubtitleText(text), [text]);
});

test("长字幕优先拆成两条，且在中点附近的标点处断开", () => {
  const text = "他站在密厅中央，手里拿着一份记录，看着窗外的雨慢慢说出了那个名字。";
  const parts = splitSubtitleText(text);
  assert.equal(parts.length, 2, `应优先拆成两条：${JSON.stringify(parts)}`);
  for (const part of parts) assert.ok(bare(part).length >= 4);
  assert.equal(bare(parts.join("")), bare(text), "只能删标点，不能改字");
  for (const part of parts) assert.ok(!/[。！？…；，、：!,?]$/u.test(part), `段尾不应带标点：${part}`);
});

test("句子之间按句末标点拆分，每段不超过放宽后的上限", () => {
  const text = "第一句话说完了。第二句话也结束了！第三句话同样结束？";
  const parts = splitSubtitleText(text);
  assert.ok(parts.length >= 2 && parts.length <= 3, JSON.stringify(parts));
  for (const part of parts) assert.ok(subtitleTextWeight(part) <= 22, `过长：${part}`);
  assert.equal(bare(parts.join("")), bare(text));
});

test("过短片段与相邻片段合并", () => {
  const text = "好。那就这样办，先回去准备一下，明天一早出发。";
  const parts = splitSubtitleText(text);
  assert.ok(parts.every(part => bare(part).length >= 4 || parts.length === 1), JSON.stringify(parts));
  assert.equal(bare(parts.join("")), bare(text));
});

test("不切断英文单词与数字", () => {
  const text = "我们把Seedance2.5模型接到生产流水线上再做一次完整验证看结果是否一致。";
  const parts = splitSubtitleText(text, { maxChars: 12 });
  assert.ok(parts.length >= 2);
  assert.equal(bare(parts.join("")), bare(text));
  for (let i = 0; i < parts.length - 1; i += 1) {
    assert.ok(!/[A-Za-z0-9]$/u.test(parts[i]) || !/^[A-Za-z0-9]/u.test(parts[i + 1] ?? ""),
      `英文/数字被切断：${parts.join(" | ")}`);
  }
});

test("时间轴按长度分配且不重叠、满足最短停留", () => {
  const texts = ["第一段比较长的字幕内容", "第二段内容", "第三段也不短的内容"];
  const timings = allocateSegmentTimings(texts, 0, 6000, { minDurationMs: 800, maxCps: 9 });
  assert.equal(timings.length, 3);
  assert.equal(timings[0].startMs, 0);
  assert.equal(timings[timings.length - 1].endMs, 6000);
  for (let i = 1; i < timings.length; i += 1) assert.ok(timings[i].startMs >= timings[i - 1].endMs, "时间段不能重叠");
  for (const timing of timings) assert.ok(timing.endMs - timing.startMs >= 500, `停留过短：${JSON.stringify(timing)}`);
});

test("窗口很窄时仍保持单调且不重叠", () => {
  const timings = allocateSegmentTimings(["一二三四五六七八", "九十"], 1000, 1600, { minDurationMs: 700 });
  assert.equal(timings[0].startMs, 1000);
  for (let i = 1; i < timings.length; i += 1) assert.ok(timings[i].startMs >= timings[i - 1].endMs);
});

test("只切分对白/旁白，人物名片保持原样", () => {
  const long = "这是一句非常非常长的对白，需要被拆成两段以上才符合字幕阅读习惯，否则观众会来不及看完这一整段文字。";
  const cues = [
    { id: "sub-1", kind: "dialogue", text: long, startMs: 0, endMs: 6000 },
    { id: "sub-2", kind: "character", text: "苏昭宁。", startMs: 6000, endMs: 7000 },
  ];
  const out = segmentSubtitleCues(cues);
  const dialogue = out.filter(cue => cue.kind === "dialogue");
  assert.ok(dialogue.length >= 2, "长对白应拆成多段");
  assert.equal(bare(dialogue.map(cue => cue.text).join("")), bare(long));
  for (const cue of dialogue) assert.ok(!/[。！？…；，、：]$/u.test(cue.text));
  const character = out.find(cue => cue.kind === "character");
  assert.deepEqual(character, cues[1], "人物名片不能被切分或改字");
});

test("单条字幕也去掉段尾标点", () => {
  const cues = [{ id: "sub-1", kind: "narration", text: "于是他们出发了。", startMs: 0, endMs: 2000 }];
  const out = segmentSubtitleCues(cues);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, "于是他们出发了");
});
