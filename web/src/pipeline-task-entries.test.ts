import assert from "node:assert/strict";
import { test } from "node:test";
import type { PipelineExecutionItem } from "./api.ts";
import { pipelineTaskEntries, pipelineTaskPresentation } from "./pipeline-task-entries.ts";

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

const gate = () => ({ id: "gate", episodeId: "episode", shotId: "shot", status: "paused", stage: "keyframe-review",
  keyframeGateWaiting: true, activeJobId: null, error: null, message: "旧记录：已优选1，待人工确认0" } as PipelineExecutionItem);

test("已优选质量闸门使用独立文案和原镜头入口，旧暂停记录不能伪造当前优选", () => {
  const item = gate(), display = pipelineTaskPresentation(item);
  assert.equal(display.kind, "keyframe-gate");
  assert.equal(display.label, "关键帧已优选 · 待整集确认");
  assert.equal(display.href, "#/shot/shot");
  assert(!display.message.includes("待人工确认0"));
  for (const change of [{ keyframeGateWaiting: false }, { keyframeGateWaiting: undefined }, { activeJobId: "live" },
    { status: "running" }, { stage: "prepare-assets" }]) {
    assert.notEqual(pipelineTaskPresentation({ ...item, ...change } as PipelineExecutionItem).kind, "keyframe-gate");
  }
  assert.equal(item.message, "旧记录：已优选1，待人工确认0", "只改展示，不改原始记录");
});

test("原错误或人工卡点优先于已优选标记，普通依赖等待不冒充需要处理", () => {
  assert.equal(pipelineTaskPresentation({ ...gate(), error: { code: "BLOCKED", message: "来源待核对" } }).kind, "attention");
  const info = { attention: false, blockers: [{ key: "asset:original", mode: "manual", message: "原产物缺失", href: "#/asset/original", actionLabel: "核对原任务" }] } as PipelineExecutionItem["messageInfo"];
  const display = pipelineTaskPresentation({ ...gate(), messageInfo: info });
  assert.equal(display.kind, "attention"); assert.equal(display.href, "#/asset/original");
  assert.equal(display.action, "核对原任务");
  const dependent = pipelineTaskPresentation({ ...gate(), status: "attention", keyframeGateWaiting: false });
  assert.equal(dependent.kind, "normal"); assert.equal(dependent.label, "等待整集处理");
});

test("明确身份选择已保存时显示自动复核，另一个实质问题仍单独突出",()=>{
  const item={...gate(),status:"attention",stage:"prepare-assets",keyframeGateWaiting:false,error:{code:"ASSET_DISCOVERY_DECISION",message:"原身份否决"},
    messageInfo:{attention:false,summary:"身份选择已保存，等待自动复核",blockers:[{key:"identity-saved:receipt",mode:"automatic",message:"等待原检查点结束",actionLabel:"查看复核进展",href:"#/shot/shot"}]}} as PipelineExecutionItem;
  const view=pipelineTaskPresentation(item);assert.equal(view.kind,"normal");assert.match(view.label,/已保存/);assert.match(view.message,/自动复核/);
  const parent={...item,id:"parent",checkpoints:[{...item,shotCode:"SH007"}]} as PipelineExecutionItem;
  assert.equal(pipelineTaskPresentation(parent).aggregateSummary,true);
  assert.equal(pipelineTaskPresentation({...item,error:{code:"ASSET_DISCOVERY_DECISION",message:"新冲突"},messageInfo:{...item.messageInfo!,attention:true,
    blockers:[{key:"checkpoint:ASSET_DISCOVERY_DECISION",label:"新对应关系",mode:"manual",message:"新的实体冲突",actionLabel:"处理实体对应",href:"#/shot/shot"}]}}).kind,"attention");
});

test("暂停投影隐藏attention标志时，带活Job的原错误和人工卡点仍单独保留", () => {
  for (const issue of [
    { error: { code: "ORIGINAL", message: "核对原任务" } },
    { messageInfo: { attention: false, blockers: [{ key: "original", mode: "manual", message: "核对原图" }] } },
  ]) {
    const parent = { ...gate(), id: "parent", shotId: undefined, keyframeGateWaiting: false, episodeTitle: "本集", checkpoints: [
      { ...gate(), id: "child", shotCode: "SH007", activeJobId: "live-asset", ...issue },
    ] } as PipelineExecutionItem;
    const child = pipelineTaskEntries([parent], new Set(["live-asset"])).find(item => item.id === "child");
    assert(child); assert.equal(pipelineTaskPresentation(child).kind, "attention");
  }
});

test("父级汇总与子镜同一问题只突出一次，独立父级问题仍保留", () => {
  const error = { code: "SOURCE", message: "来源报告失败" };
  const parent = { ...gate(), id: "parent", shotId: undefined, status: "attention", stage: "generate-keyframes", error,
    checkpoints: [{ ...gate(), id: "child", shotCode: "SH007", status: "attention", error }] } as PipelineExecutionItem;
  const entries = pipelineTaskEntries([parent], new Set());
  assert.deepEqual(entries.filter(entry => pipelineTaskPresentation(entry).kind === "attention").map(entry => entry.id), ["child"]);
  assert.equal(pipelineTaskPresentation(parent).aggregateSummary, true);
  assert.equal(pipelineTaskPresentation({ ...parent, error: { code: "OTHER", message: "独立父级问题" } }).kind, "attention");
});
