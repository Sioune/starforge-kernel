import assert from "node:assert/strict";
import {after,test} from "node:test";
import {copyFileSync,mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
const directory=mkdtempSync(join(tmpdir(),"starforge-text-limit-"));process.env.KERNEL_DATA_DIR=directory;
const {db,get,run,toJson,newId,nowIso}=await import("../db.ts");
const {createDrama,createEpisode,createShot,createShotAsset,getShot}=await import("../domain.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const {startEpisodePipeline,getEpisodePipeline,keyframeInputSignature,reconnectRemovedTextPlanLimits}=await import("./episode-pipeline.ts");
after(()=>{db.close();rmSync(directory,{recursive:true,force:true});});
function fixture(options:{images?:number;parentStatus?:string;wrongOwner?:boolean;manualHold?:boolean;stale?:boolean}={}){
 const drama=createDrama({title:"文字修正旧检查点",enginePreferences:{automationMode:"codex","kernel.engine.pipeline.image-attempt-limit":"8"}});
 const episode=createEpisode({dramaId:drama.id,code:"E18",title:"测试"}),shot=createShot({episodeId:episode.id,code:"SH003",title:"测试",prompt:"桌面故事",keyframePrompt:"四格桌面"});
 const p=startEpisodePipeline(episode.id,{executionMode:"keyframe-gated"})!,child=newId("spipe"),job=newId("job"),at=nowIso();
 const path=join(directory,`${shot.id}.png`);copyFileSync(new URL("../../web/public/starforge-hero.png",import.meta.url),path);
 const asset=createShotAsset({dramaId:drama.id,shotId:shot.id,kind:"image",mime:"image/png",path,bytes:1,sha256:newId("sha")});
 const signature=keyframeInputSignature(getShot(shot.id)!);
 run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,output_json,created_at)
   VALUES(?,?,'image',?,'{}','shot',?,?,'succeeded',?,?)`,job,drama.id,p.config.imageProfileId,shot.id,
   toJson({options:{pipelineOwner:{pipelineId:p.id,runId:options.wrongOwner?"other-run":p.runId,shotNodeId:child},keyframeSourceSignature:signature}}),toJson({kind:"file",assetId:asset.id}),at);
 run("UPDATE assets SET job_id=? WHERE id=?",job,asset.id);
 run(`INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at)
   VALUES(?,?,'failed','{}','[]',?,?,?)`,asset.id,shot.id,p.config.textProfileId,at,at);
 if(options.stale)run("UPDATE keyframe_image_qc SET report_json=? WHERE asset_id=?",toJson({version:"keyframe-image-qc-v3",continuitySignature:"old-context",findings:[]}),asset.id);
 const generations=Array.from({length:options.images??5},(_,i)=>({jobId:i===(options.images??5)-1?job:`history-${i}`,inputSignature:signature,assetId:i===(options.images??5)-1?asset.id:`old-${i}`,qc:"failed"}));
 const state={...(options.manualHold?{manualShotHold:true}:{}),keyframeRounds:{[shot.id]:[{id:"original-round",startedAt:at,imageLimit:8,replanLimit:16,replanBaseline:0,generations}]},
  keyframeRemediationAttempts:{[shot.id]:{inputSignature:signature,attempts:16}},keyframeBlocks:{[shot.id]:{shotId:shot.id,shotCode:shot.code,category:"剧情状态",reason:"画面错误",inputSignature:signature,candidateAssetId:asset.id,blockedAt:at,repairEvidence:{sourceAssetId:asset.id}}},
  keyframeHardFailure:{shotId:shot.id,category:"剧情状态",consecutive:1,remediationSignature:signature},blockedInputSignature:"old-block"};
 run("UPDATE episode_pipelines SET status=?,stage='generate-keyframes',state_json=? WHERE id=?",options.parentStatus??"attention",toJson({shotSchedulerVersion:1,shotResumeFence:{runId:p.runId,allowedCheckpointIds:[child]}}),p.id);
 getEpisodePipeline(episode.id,true);
 run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at)
   VALUES(?,?,?,?,?,'attention','generate-keyframes',?,?,NULL,0.4,'5/8，文字16/16',?,?,?)`,child,p.id,shot.id,episode.id,p.runId,toJson(p.config),toJson(state),toJson({code:"KEYFRAME_REPAIR_REQUIRED",message:"等待人工"}),at,at);
 return {parent:p.id,child,shot:shot.id,original:state,asset:asset.id,job};
}
test("旧文字上限停住时自动接回原轮，保留5张与16次文字记录",async()=>{
 const f=fixture();await reconnectRemovedTextPlanLimits();const child=get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?",f.child)!,parent=get<any>("SELECT status FROM episode_pipelines WHERE id=?",f.parent)!;
 assert.equal(child.status,"running");assert.equal(parent.status,"running");const state=JSON.parse(child.state_json);assert.deepEqual(state.keyframeRounds,f.original.keyframeRounds);assert.deepEqual(state.keyframeRemediationAttempts,f.original.keyframeRemediationAttempts);assert.equal(child.active_job_id,null);
 assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='image'",f.shot)!.n,1);assert.equal(get<any>("SELECT selected FROM assets WHERE id=?",f.asset)!.selected,0);
});
test("旧质检依据失效时重检同一张图，不重复生图",async()=>{
 const f=fixture({stale:true});await reconnectRemovedTextPlanLimits();const child=get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?",f.child)!;
 const state=JSON.parse(child.state_json);assert.equal(child.status,"running");assert.equal(child.active_job_id,f.job);
 assert.equal(state.activeAction,"keyframe-image");assert.equal(state.activeTargetId,f.shot);
 assert.deepEqual(state.keyframeRounds,f.original.keyframeRounds);assert.deepEqual(state.keyframeRemediationAttempts,f.original.keyframeRemediationAttempts);
 assert.equal(state.keyframeEvidenceMigrations[f.shot].previousBlock.candidateAssetId,f.asset);
 assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='image'",f.shot)!.n,1);
});
for(const [name,options] of [["生图次数已满",{images:8}],["人工暂停",{parentStatus:"paused"}],["回执不属于当前运行",{wrongOwner:true}],["人工保留的镜头",{manualHold:true}]] as const)test(`移除文字上限不解除${name}`,async()=>{
 const f=fixture(options);await reconnectRemovedTextPlanLimits();const child=get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?",f.child)!;assert.equal(child.status,"attention");assert.deepEqual(JSON.parse(child.state_json),f.original);
});
