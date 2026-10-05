import assert from "node:assert/strict";
import { test } from "node:test";
import type { PipelineExecutionItem } from "./api.ts";
import { pipelineAttentionNotices, readAttentionAcknowledgements } from "./pipeline-attention.ts";
test("任务成功而逐镜质检失败仍发人工介入提醒；首次加载旧检查点可恢复提醒，不重复父级", () => {
  const parent = { id: "p", status: "attention", dramaTitle: "凤阙", episodeId: "e", episodeCode: "E07",
    message: "整集待处理", updatedAt: "parent-churn", error: { code: "WAIT", message: "等待" }, checkpoints: [
      { id: "c", shotId: "s", shotCode: "SH007", status: "attention", message: "两次生图及质检未通过，请人工介入", updatedAt: "fixed", error: { code: "EXHAUSTED", message: "信纸形制错误" } },
      { id: "projected", status: "attention", error: null },
    ] } as PipelineExecutionItem;
  const notices = pipelineAttentionNotices([parent]);
  assert.equal(notices.length, 1); assert.equal(notices[0].href, "#/shot/s");
  assert.match(notices[0].target, /E07 · SH007/);
  assert.equal(pipelineAttentionNotices([{ ...parent, updatedAt: "changed" }])[0].id, notices[0].id);
  assert.deepEqual(readAttentionAcknowledgements({ getItem: () => JSON.stringify([notices[0].id]) }), [notices[0].id]);
  assert.deepEqual(pipelineAttentionNotices([{ ...parent, status: "paused" }]), []);
  assert.deepEqual(pipelineAttentionNotices([{ ...parent, status: "running", checkpoints: [] }]), []);
});
test("通知确认存储异常或无效不会破坏页面", () => {
  for (const text of ['broken', '{}', '[1,null,"valid"]']) {
    assert.deepEqual(readAttentionAcknowledgements({ getItem: () => text }), text.startsWith('[1') ? ["valid"] : []);
  }
  assert.deepEqual(readAttentionAcknowledgements({ getItem: () => { throw new Error("blocked storage"); } }), []);
});
