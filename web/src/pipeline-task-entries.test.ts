import assert from "node:assert/strict";
import { test } from "node:test";
import type { PipelineExecutionItem } from "./api.ts";
import { pipelineTaskEntries } from "./pipeline-task-entries.ts";

test("没有 Job 的等待和待处理镜头可进入两种任务中心，活 Job 不重复计数", () => {
  const parent = { id: "parent", episodeTitle: "原集", activeJobId: null, checkpoints: [
    { id: "waiting", shotCode: "SH001", activeJobId: null, status: "running", message: "等待前镜 Last" },
    { id: "audit", shotCode: "SH002", activeJobId: "live", status: "running" },
    { id: "blocked", shotCode: "SH003", activeJobId: "old-failed", status: "attention", message: "原图审核失败" },
  ] } as PipelineExecutionItem;
  const entries = pipelineTaskEntries([parent], new Set(["live"]));
  assert.deepEqual(entries.map(e => e.id), ["parent", "waiting", "blocked"]);
  assert.equal(entries.find(e => e.id === "waiting")!.episodeTitle, "原集 · SH001");
  assert.equal(entries.find(e => e.id === "blocked")!.status, "attention");
  assert.equal(parent.checkpoints!.length, 3, "不修改服务器摘要");
});

test("独立资产活任务不能遮住仍需人决定的原检查点",()=>{
  const parent={id:"p",activeJobId:null,episodeTitle:"本集",checkpoints:[{id:"c",activeJobId:"live-asset",shotCode:"SH007",status:"running",
    messageInfo:{attention:true}}]} as PipelineExecutionItem;
  assert(pipelineTaskEntries([parent],new Set(["live-asset"])).some(row=>row.id==="c"));
});
