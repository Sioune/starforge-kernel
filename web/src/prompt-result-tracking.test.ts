import assert from "node:assert/strict";
import { test } from "node:test";
import { createDraftReadFence } from "./draft-read-fence.ts";
import { restorablePromptJob, resumePromptResult } from "./prompt-result-tracking.ts";

test("后来的失败或取消不会恢复同类旧成功；其他类型仍可独立跟踪", () => {
  for (const status of ["failed", "cancelled"]) {
    const jobs = [{ id: "new", status, reviewKind: "keyframe-prompt" },
      { id: "old", status: "succeeded", reviewKind: "keyframe-prompt" }];
    assert.equal(restorablePromptJob(jobs), undefined);
    const video = { id: "video", status: "running", reviewKind: "video-prompt" };
    assert.equal(restorablePromptJob([...jobs, video]), video);
  }
});

for (const target of ["video", "keyframe"] as const) {
  test(`${target} 继续原结果显式授权已有编辑/清空的草稿；等待期间的新编辑仍受保护`, () => {
    const fence = createDraftReadFence<"video" | "keyframe">();
    const tracking = { id: "original", target, readOnly: true, draftRead: fence.capture(target) };
    fence.changed(target); // A previously accepted candidate or even a cleared draft is dirty.
    assert.equal(fence.canApply(tracking.draftRead), false);
    const resumed = resumePromptResult(tracking, fence);
    assert.equal(resumed.id, "original");
    assert.equal(resumed.readOnly, false);
    assert.equal(fence.canApply(resumed.draftRead), true);
    fence.changed(target);
    assert.equal(fence.canApply(resumed.draftRead), false);
    assert.equal(fence.canApply(resumePromptResult(tracking, fence).draftRead), true);
  });
}

test("继续原结果使用当前页面代次，不能复活旧页面回填令牌", () => {
  const fence = createDraftReadFence<"video">();
  const tracking = { id: "original", target: "video" as const, readOnly: true, draftRead: fence.capture("video") };
  fence.close(); fence.open();
  assert.equal(fence.canApply(tracking.draftRead), false);
  assert.equal(fence.canApply(resumePromptResult(tracking, fence).draftRead), true);
  fence.close();
  assert.equal(fence.canApply(resumePromptResult(tracking, fence).draftRead), false);
});
