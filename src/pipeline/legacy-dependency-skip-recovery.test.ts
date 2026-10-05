import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test,after,afterEach} from "node:test";
const directory=mkdtempSync(join(tmpdir(),"starforge-legacy-dependency-"));
process.env.KERNEL_DATA_DIR=directory;
const {db,run,get,toJson}=await import("../db.ts");
const {createDrama,createEpisode,createShot}=await import("../domain.ts");
const {createAssetItem}=await import("../assets/asset-items.ts");
const {addShotAssetRef}=await import("../assets/shot-refs.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const {startEpisodePipeline,tickEpisodePipelines,getPipelineExecutionSnapshot}=await import("./episode-pipeline.ts");
const originalFetch=globalThis.fetch;
globalThis.fetch=async()=>Response.json({ok:false,error:{code:"TEST_TEMPORARY",message:"私有测试没有供应商",retryable:true}},{status:503});
afterEach(()=>run("UPDATE episode_pipelines SET status='paused'"));
after(()=>{globalThis.fetch=originalFetch;db.close();rmSync(directory,{recursive:true,force:true});});
async function step(){await tickEpisodePipelines("http://private.invalid");const end=Date.now()+5000;
 while(getPipelineExecutionSnapshot().lanes.some(l=>l.active)&&Date.now()<end)await new Promise(r=>setTimeout(r,5));
 assert(getPipelineExecutionSnapshot().lanes.every(l=>!l.active));}
function fixture(mode="end-to-end",scope="production",stage="generate-keyframes") {
 const drama=createDrama({title:"历史依赖跳过",enginePreferences:{automationMode:"codex"}});
 const episode=createEpisode({dramaId:drama.id,code:"E35",title:"恢复原镜"});
 const shot=createShot({episodeId:episode.id,code:"SH001",title:"原镜",prompt:"控制器平放在操作台上。",keyframePrompt:"控制器四格"});
 const item=createAssetItem({dramaId:drama.id,kind:"prop",entityCode:"CTRL",entityName:"控制器",itemType:"prop-master",title:"控制器形制锚点"});
 addShotAssetRef({shotId:shot.id,itemId:item.id});
 const parent=startEpisodePipeline(episode.id,{executionMode:mode as "end-to-end",runScope:scope as "production",autoReviewEnabled:false});
 const parentRow=get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?",episode.id)!;
 const record={targetId:shot.id,label:shot.code,stage:"generate-keyframes",action:"keyframe-image",code:"ASSET_REF_NOT_READY",message:"未批准",attempts:4,skippedAt:"2026-09-17T22:15:00Z"};
 const brief={...record,targetId:item.id,label:item.title,stage:"prepare-assets",action:"asset-brief",code:"ASSET_BRIEF_INCOMPLETE"};
 const code=stage==="prepare-assets"?"ASSET_PREPARATION_EXHAUSTED":stage==="generate-videos"?"VIDEO_PREVIOUSLY_SKIPPED":"KEYFRAME_PREVIOUSLY_SKIPPED";
 const key=`${stage}:${shot.id}:blocked`,issue={key,runId:parentRow.run_id,inputVersion:"original",code,message:"历史阻断",category:"decision",action:"request-decision",status:"needs_decision",attempts:{technical:3,content:2,paid:1},firstSeenAt:"2026-10-05T01:00:00Z",updatedAt:"2026-10-05T01:00:00Z"};
 const ledger={original:{stage:"prepare-assets",action:"asset-brief",targetId:item.id,code:"ASSET_BRIEF_INCOMPLETE",message:"原设定",attempts:4,updatedAt:"2026-09-17T22:15:00Z"}};
 const state={skippedTasks:{[shot.id]:record,[item.id]:brief},retryAttempts:ledger,stageRetryAttempts:{"prepare-assets":4},keyframeRemediationAttempts:{[shot.id]:{inputSignature:"original",attempts:2}},recoveryIssues:{[key]:issue},partialCompletion:true};
 run("UPDATE episode_pipelines SET status='attention',stage=?,state_json=?,error_json=? WHERE episode_id=?",stage,toJson(state),toJson({code,message:"历史阻断"}),episode.id);
 const config={...JSON.parse(parentRow.config_json),runScope:scope};
 run("UPDATE episode_pipelines SET config_json=? WHERE episode_id=?",toJson(config),episode.id);
 const childId="spipe_"+shot.id;
 run(`INSERT INTO episode_shot_pipelines (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at,started_at,finished_at)
 VALUES (?,?,?,?,?,'attention',?,?,?,NULL,0,'历史阻断',?,?,?,NULL,NULL)`,childId,parentRow.id,shot.id,episode.id,parentRow.run_id,stage,toJson(config),toJson(state),toJson({code,message:"历史阻断"}),parentRow.created_at,parentRow.updated_at);
 return {drama,episode,shot,item,parent,record,brief,state,key,childId};
}
function checkpoint(episodeId:string){const row=get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?",episodeId)!;return {...row,state:JSON.parse(row.state_json)};}
for(const stage of ["prepare-assets","generate-keyframes","generate-videos"])test(`自动旧依赖跳过在${stage}归档原次数后继续，不假装成果就绪`,async()=>{
 await step();const f=fixture("end-to-end","production",stage);await step();const p=checkpoint(f.episode.id);
 const childState=JSON.parse(get<any>("SELECT state_json FROM episode_shot_pipelines WHERE id=?",f.childId)!.state_json);
 assert.equal(Object.keys(p.state.skippedTasks??{}).length,0);
 assert.deepEqual(p.state.legacyDependencySkipRecoveries[f.shot.id].original,f.record);
 assert.deepEqual(p.state.legacyDependencySkipRecoveries[f.item.id].original,f.brief);
 assert.equal(p.state.legacyDependencySkipRecoveries[f.shot.id].runId,p.run_id);
 assert.deepEqual(p.state.retryAttempts.original,f.state.retryAttempts.original);
 assert.deepEqual(p.state.keyframeRemediationAttempts,f.state.keyframeRemediationAttempts);
 assert.deepEqual(childState.recoveryIssues[f.key].attempts,f.state.recoveryIssues[f.key].attempts);
 assert.equal(childState.recoveryIssues[f.key].status,"waiting_dependency");
 assert.equal(get<any>("SELECT status FROM asset_items WHERE id=?",f.item.id)!.status,"draft");
 const originalHistory=toJson(p.state.legacyDependencySkipRecoveries);await step();
 assert.equal(toJson(checkpoint(f.episode.id).state.legacyDependencySkipRecoveries),originalHistory,"重复调度不归档第二次或补发预算");
});
for(const boundary of ["paused","cancelled","child-paused","child-cancelled","fenced","gated","assembly","archived","foreign-reference","quality-skip","quality-block"])test(`旧依赖迁移保留边界：${boundary}`,async()=>{
 await step();const f=fixture(boundary==="gated"?"keyframe-gated":"end-to-end",boundary==="assembly"?"assembly":"production");
 if(["paused","cancelled"].includes(boundary))run("UPDATE episode_pipelines SET status=? WHERE episode_id=?",boundary,f.episode.id);
 if(boundary.startsWith("child-"))run("UPDATE episode_shot_pipelines SET status=? WHERE id=?",boundary.slice(6),f.childId);
 if(boundary==="fenced")run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?",toJson({...f.state,shotResumeFence:{runId:get<any>("SELECT run_id FROM episode_pipelines WHERE episode_id=?",f.episode.id)!.run_id,allowedCheckpointIds:["different-checkpoint"]}}),f.episode.id);
 if(boundary==="archived")run("UPDATE asset_items SET status='archived' WHERE id=?",f.item.id);
 if(boundary==="foreign-reference")run("UPDATE asset_items SET drama_id=? WHERE id=?",createDrama({title:"外剧"}).id,f.item.id);
 if(boundary==="quality-skip") {
  f.state.skippedTasks[f.shot.id]!.code="KEYFRAME_IMAGE_REVIEW_FAILED";f.state.skippedTasks[f.item.id]!.code="ASSET_IMAGE_REVIEW_FAILED";
  run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?",toJson(f.state),f.episode.id);
 }
 if(boundary==="quality-block")run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?",toJson({...f.state,keyframeHardFailure:{shotId:f.shot.id,category:"真实身份错误",consecutive:2}}),f.episode.id);
 if(["quality-skip","quality-block"].includes(boundary))run("UPDATE episode_shot_pipelines SET state_json=(SELECT state_json FROM episode_pipelines WHERE episode_id=?) WHERE id=?",f.episode.id,f.childId);
 await step();const p=checkpoint(f.episode.id);
 assert.deepEqual(p.state.skippedTasks,f.state.skippedTasks);assert.equal(p.state.legacyDependencySkipRecoveries,undefined);
 assert.deepEqual(p.state.recoveryIssues[f.key],f.state.recoveryIssues[f.key]);
 if(["paused","cancelled"].includes(boundary))assert.equal(p.status,boundary);
 assert.equal(get<any>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability IN ('image','video')",f.shot.id)!.n,0);
});
