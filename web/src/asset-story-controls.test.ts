import assert from "node:assert/strict";
import { test } from "node:test";
import { assetStoryControls, assetStoryIssueFromError } from "./asset-story-controls.ts";
const shot = { shotId: "sht_test", code: "SH007", title: "开匣" };
const issue = { code: "PROP_STORY_INTRODUCTION_UNCONFIRMED", reason: "名称依据待确认", shots: [shot] };
const detail = { item: { id: "ait_test", kind: "prop" }, referencedBy: [shot], storyPreparationIssue: null };

test("initial legal/stale read does not hide the manual decision entry", () => {
  assert.deepEqual(assetStoryControls(detail, "ait_test", null)?.shots, [shot]);
  const failure = { itemId: "ait_test", issue };
  const stale = { ...detail, referencedBy: [] };
  assert.deepEqual(assetStoryControls(stale, "ait_test", failure)?.shots, [shot]);
  assert.equal(assetStoryControls(stale, "ait_test", failure)?.historical, true);
  assert.equal(assetStoryControls({ ...detail, storyPreparationIssue: issue }, "ait_test", failure)?.historical, false);
});

test("shared props retain all manual targets and duplicate references appear once", () => {
  const other = { ...shot, shotId: "sht_other", code: "SH008" };
  assert.deepEqual(assetStoryControls({ ...detail, referencedBy: [shot, shot, other], storyPreparationIssue: issue }, "ait_test", null)?.shots, [shot, other]);
});

test("late failures never provide controls for another asset or a non-prop", () => {
  const failure = { itemId: "ait_old", issue };
  assert.equal(assetStoryControls(null, "ait_test", failure), null);
  assert.equal(assetStoryControls(detail, "ait_other", failure), null);
  assert.equal(assetStoryControls({ ...detail, item: { id: "ait_test", kind: "character" } }, "ait_test", failure), null);
  assert.equal(assetStoryControls({ ...detail, referencedBy: [] }, "ait_test", failure), null);
});

test("actionable failure uses structured IDs, never IDs inferred from error text", () => {
  assert.deepEqual(assetStoryIssueFromError({ payload: { storyPreparationIssue: issue } }), issue);
  assert.equal(assetStoryIssueFromError(new Error("SH007 blocked")), null);
  assert.equal(assetStoryIssueFromError({ payload: { storyPreparationIssue: { ...issue, code: "UNKNOWN" } } }), null);
  assert.equal(assetStoryIssueFromError({ payload: { storyPreparationIssue: { ...issue, shots: [{ ...shot, shotId: "#/other" }] } } }), null);
});
