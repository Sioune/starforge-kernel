import assert from "node:assert/strict";
import { test } from "node:test";
import { assertAssemblyStreamCoverage } from "./render-coverage.ts";

test("E05 容器与声音完整但视频仅到 SH004 时，不能登记成功母版", () => {
  assert.throws(() => assertAssemblyStreamCoverage({videoDurationMs:47083,audioDurationMs:87753},87742,24,8), /ASSEMBLY_STREAM_DURATION_MISMATCH.*画面/u);
  assert.throws(() => assertAssemblyStreamCoverage({audioDurationMs:87753},87742,24,8), /ASSEMBLY_STREAM_DURATION_MISMATCH.*画面/u);
  assert.throws(() => assertAssemblyStreamCoverage({videoDurationMs:87800,audioDurationMs:47083},87742,24,8), /ASSEMBLY_STREAM_DURATION_MISMATCH.*声音/u);
});

test("允许逐镜帧率取整和 AAC 边界差异，超长音画流仍拒绝", () => {
  assert.doesNotThrow(() => assertAssemblyStreamCoverage({videoDurationMs:87792,audioDurationMs:87753},87742,24,8));
  assert.throws(() => assertAssemblyStreamCoverage({videoDurationMs:90000,audioDurationMs:87753},87742,24,8), /ASSEMBLY_STREAM_DURATION_MISMATCH/u);
});
