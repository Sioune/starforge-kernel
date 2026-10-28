import assert from "node:assert/strict";
import {after,test} from "node:test";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
const directory=mkdtempSync(join(tmpdir(),"unsubmitted-image-"));process.env.KERNEL_DATA_DIR=directory;
const {db,get,run,toJson,newId,nowIso}=await import("../db.ts");
const {createDrama,createEpisode,createShot}=await import("../domain.ts");
const {startEpisodePipeline,getEpisodePipeline}=await import("./episode-pipeline.ts");
const {reconcileUnsubmittedImageAttempt}=await import("./unsubmitted-image-recovery.ts");
const {ensureCodexImageReceiptSchema}=await import("../engine/codex-image-receipt.ts");ensureCodexImageReceiptSchema();
const {keyframeImageAttempts,recordKeyframeGeneration,canReplanKeyframe}=await import("./keyframe-round.ts");
after(()=>{db.close();rmSync(directory,{recursive:true,force:true});});
function fixture(){
 const drama=createDrama({title:"原图未提交"}),episode=createEpisode({dramaId:drama.id,code:"E18",title:"测试"}),shot=createShot({episodeId:episode.id,code:"SH006",title:"测试",prompt:"画面"});
 const parent=startEpisodePipeline(episode.id,{executionMode:"keyframe-gated"})!,child=newId("spipe"),job=newId("job"),at=nowIso(),thread=newId("thread");
 run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',state_json=? WHERE id=?",toJson({shotSchedulerVersion:1}),parent.id);getEpisodePipeline(episode.id,true);
 const generations=Array.from({length:8},(_,i)=>i===4?{jobId:job,inputSignature:"sig"}:{jobId:`old-${i}`,inputSignature:"sig",assetId:`asset-${i}`,qc:"failed"});
 run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,progress,message,created_at,updated_at)
 VALUES(?,?,?,?,?,'attention','generate-keyframes',?,?,0,'等待',?,?)`,child,parent.id,shot.id,episode.id,parent.runId,toJson(parent.config),toJson({keyframeRounds:{[shot.id]:[{id:"round",startedAt:at,replanBaseline:0,imageLimit:8,generations}]}}),at,at);
 run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,attempt,created_at)
 VALUES(?,?,'image','fixture',?,'shot',?,?,'failed',1,?)`,job,drama.id,toJson({id:"fixture",adapter:"codex-image-agent",config:{}}),shot.id,toJson({options:{keyframeSourceSignature:"sig",pipelineOwner:{pipelineId:parent.id,runId:parent.runId,shotNodeId:child}}}),at);
 run(`INSERT INTO codex_image_receipts(job_id,attempt,input_key,thread_id,started_at,updated_at,tool_started,tool_completed,turn_completed,turn_status,requested_model)
 VALUES(?,1,'key',?,1,1,0,0,0,'interrupted','model')`,job,thread);
 return {episode:episode.id,shot:shot.id,job,thread,child,checkpoint:{runId:parent.runId,checkpointId:child,checkpointUpdatedAt:at}};
}
test("未调用图像工具的原任务保留回执且不占生图次数",async()=>{
 const f=fixture();await reconcileUnsubmittedImageAttempt(f.episode,f.shot,f.job,f.checkpoint,async(_ctx,id)=>({threadId:id,status:"interrupted",toolStarted:false,imageToolCompleted:false,model:"model"}));
 const state=JSON.parse(get<{state_json:string}>("SELECT state_json FROM episode_shot_pipelines WHERE id=?",f.child)!.state_json),round=state.keyframeRounds[f.shot][0];
 assert.equal(round.generations.length,8);assert.equal(keyframeImageAttempts(round),7);assert.equal(canReplanKeyframe(round,20),true);
 assert.equal(recordKeyframeGeneration(round,"new-ninth-idempotency","new").generations.length,9);assert.equal(keyframeImageAttempts(recordKeyframeGeneration(round,"new-ninth-idempotency","new")),8);
 assert.equal(get<{status:string}>("SELECT status FROM jobs WHERE id=?",f.job)!.status,"failed");
});
for(const situation of ["tool-started","unknown","foreign-model","changed-checkpoint"] as const)test(`不确定或变更的原线程不扣次数：${situation}`,async()=>{
 const f=fixture(),before=get<{state_json:string}>("SELECT state_json FROM episode_shot_pipelines WHERE id=?",f.child)!.state_json;
 const probe=async(_ctx:unknown,id:string)=>{if(situation==="changed-checkpoint")run("UPDATE episode_shot_pipelines SET updated_at='changed' WHERE id=?",f.child);
  if(situation==="unknown")return null;return {threadId:id,status:"interrupted" as const,toolStarted:situation==="tool-started",imageToolCompleted:false,model:situation==="foreign-model"?"other":"model"};};
 await assert.rejects(()=>reconcileUnsubmittedImageAttempt(f.episode,f.shot,f.job,f.checkpoint,probe));
 assert.equal(get<{state_json:string}>("SELECT state_json FROM episode_shot_pipelines WHERE id=?",f.child)!.state_json,before);
});
