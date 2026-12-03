import assert from "node:assert/strict";
import test from "node:test";
import { parseSilencedetect, snapCuesToSpeech } from "./speech-onsets.ts";

const stdout = `[silencedetect @ 0x1] silence_start: 0
[silencedetect @ 0x1] silence_end: 1.2 | silence_duration: 1.2
[silencedetect @ 0x1] silence_start: 3.5
[silencedetect @ 0x1] silence_end: 4.0 | silence_duration: 0.5
[silencedetect @ 0x1] silence_start: 8.0
`;

test("把静音取反得到人声区间，末尾静音也会补上", () => {
  const regions = parseSilencedetect(stdout, 10_000);
  assert.deepEqual(regions, [
    { startMs: 1200, endMs: 3500 },
    { startMs: 4000, endMs: 8000 },
  ]);
});

test("落在静音里的字幕被挪到人声起点，时长不变", () => {
  const cues = [{ startMs: 500, endMs: 1500 }, { startMs: 6000, endMs: 7400 }];
  const { cues: snapped, shifted } = snapCuesToSpeech(cues, parseSilencedetect(stdout, 10_000));
  assert.equal(shifted, 1);
  assert.equal(snapped[0].startMs, 1200);
  assert.equal(snapped[0].endMs, 2200);
  assert.equal(snapped[1].startMs, 6000);
});

test("越过人声结束的尾巴被收回，但保留最短时长", () => {
  const cues = [{ startMs: 4200, endMs: 9000 }];
  const { cues: snapped, trimmed } = snapCuesToSpeech(cues, parseSilencedetect(stdout, 10_000));
  assert.equal(trimmed, 1);
  assert.equal(snapped[0].endMs, 8000);
});

test("移位有上限，不会把字幕甩到远处的句子", () => {
  const cues = [{ startMs: 500, endMs: 1500 }];
  const { cues: snapped, shifted } = snapCuesToSpeech(cues, parseSilencedetect(stdout, 10_000), { maxShiftMs: 300 });
  assert.equal(shifted, 0);
  assert.equal(snapped[0].startMs, 500);
});

test("人物名片不参与校准", () => {
  const cues = [{ startMs: 500, endMs: 1500, kind: "character" }];
  const { cues: snapped, shifted } = snapCuesToSpeech(cues, parseSilencedetect(stdout, 10_000));
  assert.equal(shifted, 0);
  assert.deepEqual(snapped[0], cues[0]);
});
