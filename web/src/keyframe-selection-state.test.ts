import assert from "node:assert/strict";
import { test } from "node:test";
import { keyframeSelectionState } from "./keyframe-selection-state.ts";
import type { Asset } from "./api.ts";
const image = (id: string, selected: boolean, status: string, valid = false) => ({
  id, kind: "image", selected, keyframeQc: { status, manualReview: valid ? { valid } : null },
}) as Asset;
test("视频引用旧失败优选时，明确阻断并列出通过但尚未优选候选", () => {
  const state = keyframeSelectionState([image("old", true, "failed"), image("new", false, "warning"), image("unchecked", false, "running")]);
  assert.equal(state.selected?.id, "old"); assert.equal(state.blocked, true);
  assert.deepEqual(state.alternatives.map(x => x.id), ["new"]);
});
test("人工当前有效采纳可继续；过期和已驳回候选不能作为通过替换", () => {
  assert.equal(keyframeSelectionState([image("old", true, "failed", true)]).blocked, false);
  const state = keyframeSelectionState([image("old", true, "stale"), image("stale", false, "stale"), image("rejected", false, "passed")], new Set(["rejected"]));
  assert.equal(state.blocked, true); assert.deepEqual(state.alternatives, []);
});
