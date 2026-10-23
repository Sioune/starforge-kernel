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

test("已保存的原实体决定不继续发待处理提醒，新的独立问题照常提示",()=>{
  const error={code:"ASSET_DISCOVERY_DECISION",message:"原身份否决"};
  const child={id:"c",shotId:"s",shotCode:"SH007",status:"attention",message:"原检查点",updatedAt:"saved",error,messageInfo:{attention:false,summary:"选择已保存",fingerprint:"saved",
    blockers:[{key:"identity-saved:receipt",mode:"automatic",message:"待自动复核",href:"#/shot/s",actionLabel:"查看进展"}]}};
  const parent={id:"p",episodeId:"e",status:"attention",error,checkpoints:[child]} as PipelineExecutionItem;
  assert.deepEqual(pipelineAttentionNotices([parent]),[]);
  const other={...child,id:"other",shotId:"other-shot",error:{code:"NEW_BLOCK",message:"另一个问题"},messageInfo:undefined};
  assert.equal(pipelineAttentionNotices([{...parent,checkpoints:[child as any,other as any]}]).length,1);
});
test("实体判断提醒给出就地处理入口，保留完整原因供展开查看", () => {
  const parent = { id: "p", status: "running", dramaTitle: "凤阙九死", episodeId: "e", episodeCode: "E09", checkpoints: [
    { id: "c", shotId: "s", shotCode: "SH003", status: "attention", message: "冗长状态说明", updatedAt: "fixed",
      error: { code: "ASSET_DISCOVERY_DECISION", message: "侯府书房与旧布的实体对应存在歧义" } },
  ] } as PipelineExecutionItem;
  const notice = pipelineAttentionNotices([parent])[0];
  assert.equal(notice.actionLabel, "处理实体对应"); assert.equal(notice.href, "#/shot/s");
  assert.match(notice.message, /打开镜头即可处理/); assert.equal(notice.reason, parent.checkpoints![0].error!.message);
});

test("独立资产运行时原实体决定立即提醒，只有新的真实卡点才重新提醒",()=>{
  const node={id:"c",shotId:"s",shotCode:"SH007",status:"running",updatedAt:"tick1",error:null,message:"正在准备独立资产",
    messageInfo:{attention:true,summary:"原实体对应需确认；另有一项原产物需处理",fingerprint:"actual-gates",blockers:[
      {key:"identity",label:"实体对应",message:"桌案对应需确认",mode:"manual",actionLabel:"处理实体对应",href:"#/shot/s"}]}};
  const parent={id:"p",status:"running",dramaTitle:"凤阙",episodeId:"e",episodeCode:"E12",checkpoints:[node]} as PipelineExecutionItem;
  const notice=pipelineAttentionNotices([parent])[0];assert(notice);assert.equal(notice.actionLabel,"处理实体对应");
  node.updatedAt="tick2";assert.equal(pipelineAttentionNotices([parent])[0].id,notice.id);
  node.messageInfo.fingerprint="new-terminal-original";assert.notEqual(pipelineAttentionNotices([parent])[0].id,notice.id);
  assert.deepEqual(pipelineAttentionNotices([{...parent,status:"paused"}]),[]);
});
