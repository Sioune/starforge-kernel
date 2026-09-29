import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeVideoPromptBoilerplate } from "./video-prompt-normalize.ts";
import { videoPromptAudioIssues } from "./video-prompt-audio.ts";

test("只删冗余风格/负面句，保留动作和逐字台词时段", () => {
  const core = "【0-3秒】苏昭宁向前迈步。\n【3-10秒】苏昭宁说：‘爹。’\n【10-15秒】固定机位，抬眼停住。";
  const result = normalizeVideoPromptBoilerplate(core + "\n真人古装电视剧质感。\n无字幕、网格、水印。");
  assert.equal(result.prompt, core);
  assert.equal(result.removed.length, 2);
  assert.deepEqual(videoPromptAudioIssues(result.prompt, [{ speaker: "苏昭宁", line: "爹。", startSec: 3, endSec: 10 }], []), []);
  assert.deepEqual(normalizeVideoPromptBoilerplate(result.prompt), { prompt: core, removed: [] });
});
test("正文动作/时段/引号内同名词不能被清理", () => {
  for (const text of ["演员说：‘无字幕、网格、水印。’", "【0-3秒】无字幕、网格、水印。", "不要转身或闭眼。", "镜头扫过水印。", "真人古装电视剧质感，苏昭宁握紧玉佩。", "无字幕，桌上水印消散。"])
    assert.deepEqual(normalizeVideoPromptBoilerplate(text), { prompt: text, removed: [] });
});
