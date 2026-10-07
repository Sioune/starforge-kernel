import assert from "node:assert/strict";
import { test } from "node:test";
import { insertSubtitleCue, splitSubtitleCue } from "./subtitle-edit.ts";
import type { AssemblySubtitleCue } from "./api.ts";

const cue: AssemblySubtitleCue = { id: "a", kind: "dialogue", speaker: "苏昭宁", text: "一二三四五六七八", startMs: 25500, endMs: 30500, shotId: "shot3", shotCode: "SH003" };

test("insertion follows the selected middle cue, inherits its metadata and preserves all old cues", () => {
  const next = { ...cue, id: "b", startMs: 31100, endMs: 33000 }, last = { ...next, id: "c", startMs: 35000, endMs: 37000 };
  const input = [cue, next, last], result = insertSubtitleCue(input, "a", "new");
  assert.deepEqual(result.map(item => item.id), ["a", "new", "b", "c"]);
  assert.deepEqual(result[1], { ...cue, id: "new", text: "", startMs: 30500, endMs: 31100 });
  assert.equal(result[0], cue);assert.equal(result[2], next);assert.deepEqual(input, [cue, next, last]);
});

test("no selection or missing selection appends, and an empty list starts at zero", () => {
  assert.deepEqual(insertSubtitleCue([cue], "", "new").map(item => item.id), ["a", "new"]);
  assert.equal(insertSubtitleCue([cue], "stale", "new")[1].startMs, 30700);
  assert.deepEqual(insertSubtitleCue([], "", "new")[0], { id: "new", kind: "dialogue", speaker: "", text: "", startMs: 0, endMs: 2000, shotId: "", shotCode: "手动" });
});

test("narration insertion and split retain narrator and shot attribution", () => {
  const source = { ...cue, kind: "narration" as const, speaker: "旁白" };
  const inserted = insertSubtitleCue([source], source.id, "new")[1];
  const [first, second] = splitSubtitleCue(source, "new")!;
  for (const result of [inserted, first, second]) {
    assert.equal(result.kind, "narration");assert.equal(result.speaker, "旁白");assert.equal(result.shotId, cue.shotId);assert.equal(result.shotCode, cue.shotCode);
  }
});

test("split preserves all characters and the full original interval with no gap or overlap", () => {
  const source = { ...cue, endMs: 30501 };
  const [first, second] = splitSubtitleCue(source, "new")!;
  assert.deepEqual(first, { ...source, text: "一二三四", endMs: 28001 });
  assert.deepEqual(second, { ...source, id: "new", text: "五六七八", startMs: 28001 });
  assert.equal(first.text + second.text, source.text);
  assert.equal(first.endMs, second.startMs);assert.equal(first.startMs, source.startMs);assert.equal(second.endMs, source.endMs);
  assert.equal(source.text, cue.text);
});

test("split keeps emoji, combining marks and non-BMP Chinese characters intact", () => {
  const source = { ...cue, text: "苏👩🏽‍🚀e\u0301𠀀" };
  const [first, second] = splitSubtitleCue(source, "new")!;
  assert.equal(first.text, "苏👩🏽‍🚀");assert.equal(second.text, "e\u0301𠀀");assert.equal(first.text + second.text, source.text);
});

test("blank or single grapheme text and too-short intervals cannot create discarded save rows", () => {
  for (const text of ["", "  ", "字", "👩🏽‍🚀", "a "]) assert.equal(splitSubtitleCue({ ...cue, text }, "new"), null);
  for (const endMs of [cue.startMs, cue.startMs + 599, NaN]) assert.equal(splitSubtitleCue({ ...cue, endMs }, "new"), null);
  const parts = splitSubtitleCue({ ...cue, endMs: cue.startMs + 600 }, "new")!;
  assert.equal(parts[0].endMs - parts[0].startMs, 300);assert.equal(parts[1].endMs - parts[1].startMs, 300);
});

test("uneven text and whitespace retain every character and two nonempty halves", () => {
  for (const text of ["一二三四五", " 甲乙   ", "   甲乙  "]) {
    const [first, second] = splitSubtitleCue({ ...cue, text }, "new")!;
    assert.equal(first.text + second.text, text);assert(first.text.trim());assert(second.text.trim());
  }
});
