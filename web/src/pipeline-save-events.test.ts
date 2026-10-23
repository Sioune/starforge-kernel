import assert from "node:assert/strict";
import { test } from "node:test";
import { pipelineSaveAffectsStatus, notifyPipelineSave } from "./pipeline-save-events.ts";

test("保存特批、实体选择、候选复核和引用变更刷新任务中心，轮询与预览不触发", () => {
  for (const [method, path] of [["POST", "/api/shots/s/prop-continuity/approval"],
    ["POST", "/api/shots/s/assets/a/keyframe-manual-review"], ["PATCH", "/api/shots/s"],
    ["DELETE", "/api/shots/s/asset-refs/r"], ["POST", "/api/asset-items/i/approve"],
    ["POST", "/api/episodes/e/pipeline/shots/s/identity-decision"]]) assert(pipelineSaveAffectsStatus(method!, path!));
  for (const [method, path] of [["GET", "/api/shots/s"], ["POST", "/api/shots/s/codex/keyframes/j"],
    ["POST", "/api/shots/s/preview"], ["POST", "/api/jobs/tick"], ["POST", "/api/profiles/test-connection"]])
    assert.equal(pipelineSaveAffectsStatus(method!, path!), false);
  assert.doesNotThrow(() => notifyPipelineSave("POST", "/api/shots/s"), "Node/SSR环境不依赖window");
});
