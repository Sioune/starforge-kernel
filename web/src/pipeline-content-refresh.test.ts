import assert from "node:assert/strict";
import { test } from "node:test";
import type { EpisodePipeline } from "./api.ts";
import { PipelineContentReadTracker } from "./pipeline-content-refresh.ts";

test("状态心跳和错误文本变化不重读剧本，真实文本/优选版本改变才重读",()=>{
  const tracker=new PipelineContentReadTracker();
  const pipeline={contentVersion:"content-1",status:"attention",updatedAt:"old",message:"等待人工"} as EpisodePipeline;
  tracker.seed(pipeline);
  assert.equal(tracker.changed({...pipeline,updatedAt:"new",message:"后续心跳",progress:.9}),false);
  assert.equal(tracker.changed({...pipeline,contentVersion:"content-2"}),true);
  assert.equal(tracker.changed({...pipeline,contentVersion:"content-2"}),false);
});

test("旧后端兼容只看业务产物变化，换剧集使用独立首次快照",()=>{
  const tracker=new PipelineContentReadTracker();
  const pipeline={runId:"run1",stage:"generate-videos",counts:{shots:9,videos:6},outputs:{assemblyId:null,masterRenderId:null,subtitleTrackId:null},
    shotCheckpoints:[{shotId:"shot1",stage:"generate-videos",activeJobId:"job1"}]} as unknown as EpisodePipeline;
  tracker.seed(pipeline);assert.equal(tracker.changed({...pipeline,message:"status",updatedAt:"heartbeat"}),false);
  assert.equal(tracker.changed({...pipeline,counts:{...pipeline.counts,videos:7}}),true);
  assert.equal(new PipelineContentReadTracker().changed(pipeline),false);
});

test("状态轮询等待正文读组完成，正文暂时失败不吞掉真实内容变化",async()=>{
  const tracker=new PipelineContentReadTracker();let reads=0,finish!:(value:unknown)=>void;
  const original={contentVersion:"old"} as EpisodePipeline,current={contentVersion:"new"} as EpisodePipeline;
  tracker.seed(original);
  await tracker.refresh(current,async()=>{reads++;return undefined;});
  const pending=tracker.refresh(current,()=>{reads++;return new Promise(resolve=>{finish=resolve;});});
  let complete=false;void pending.then(()=>{complete=true;});await Promise.resolve();assert.equal(complete,false);
  finish({episode:{id:"current"}});await pending;
  await tracker.refresh(current,async()=>{reads++;return {};});assert.equal(reads,2);
});
