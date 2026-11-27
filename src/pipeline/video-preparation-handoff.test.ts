import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
const directory=mkdtempSync(join(tmpdir(),"kernel-video-prepare-handoff-"));
Object.assign(process.env,{KERNEL_DATA_DIR:directory,KERNEL_BACKGROUND_AUTOMATION_ENABLED:"0",KERNEL_JIMENG_AUTO_TAKEOVER:"0"});
const {db,get,all,run,toJson,nowIso}=await import("../db.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const {createDrama,createEpisode,createShot,updateShot}=await import("../domain.ts");
const {createJob}=await import("../engine/runner.ts");
const {getJimengBrowserTask,updateJimengBrowserTask}=await import("../providers/adapters/jimeng-browser.ts");
const {startEpisodePipeline,tickEpisodePipelines,getPipelineExecutionSnapshot,reconcileAutomaticShotContinuations}=await import("./episode-pipeline.ts");
const {JIMENG_UPLOAD_REPAIR_VERSION,JIMENG_SUBMISSION_REPAIR_VERSION}=await import("../shared/jimeng-recovery.ts");
const {reconcileVideoResult}=await import("./video-result-recovery.ts");
const {getShot}=await import("../domain.ts");
after(()=>{db.close();rmSync(directory,{recursive:true,force:true});});
globalThis.fetch=async()=>{throw Error("Handoff must not call providers or create paid work");};
let serial=0;
const error="提交前准备失败：JIMENG_REFERENCE_UPLOAD_TIMEOUT: serial 上传超时，0/1。已用尽自动恢复次数；保留原任务和素材，等待处理";
async function fixture(preparationError=error,checkpoint="model_selected"){
 process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED="0";process.env.KERNEL_JIMENG_AUTO_TAKEOVER="0";
 run("UPDATE episode_pipelines SET status='paused'");
 const drama=createDrama({title:"上传兼容恢复"}),episode=createEpisode({dramaId:drama.id,code:`E${++serial}`,title:"原视频"});
 const shot=createShot({episodeId:episode.id,code:"SH003",title:"原镜头",prompt:"镜头原剧情",videoPrompt:"原视频内容"});
 const parent=startEpisodePipeline(episode.id,{executionMode:"end-to-end",resplitPolicy:"continue"})!;
 const created=createJob({capability:"video",targetType:"shot",targetId:shot.id,profileId:"video-jimeng-browser",request:{prompt:"原视频内容",referenceImages:[]}});assert.ok(created.ok);
 const id=created.job.id,at=nowIso();run("UPDATE jobs SET status='running',remote_task_id=?,attempt=1,cost_micros=123 WHERE id=?",id,id);
 const root=join(directory,"assets","jimeng-browser","tasks");mkdirSync(root,{recursive:true});
 writeFileSync(join(root,id+".json"),toJson({id,jobId:id,state:"awaiting_manual",prompt:"原视频内容",promptSha256:"a".repeat(64),options:{},referenceImages:[],
  workerSlot:"B",createdAt:at,updatedAt:at,confirmationPolicy:{mode:"auto-below-limit",maxCreditsPerVideo:300},error:preparationError,
  uploadAudit:{expectedCount:1,receivedCount:0,uniqueCount:0,duplicateCount:0,fingerprints:[],verifiedAt:at},
  automation:{checkpoint,checkpointAt:at,stageAttempt:3,maxStageAttempts:3,uploadedReferenceCount:0,dedicatedSessionName:"原镜头"}}));
 run("UPDATE episode_pipelines SET stage='generate-videos',status='running',active_job_id=?,state_json=? WHERE id=?",id,
  toJson({activeAction:"video",activeTargetId:shot.id}),parent.id);
 await tickEpisodePipelines("http://isolated");
 for(let n=0;n<1000&&getPipelineExecutionSnapshot().lanes.some(l=>l.active);n++)await new Promise(r=>setTimeout(r,5));
 const child=()=>get<any>("SELECT * FROM episode_shot_pipelines WHERE parent_pipeline_id=? AND scope_shot_id=?",parent.id,shot.id)!;
 assert.equal(child().status,"attention",child().message);assert.equal(child().active_job_id,id,child().message);assert.equal(JSON.parse(child().error_json).code,"JIMENG_PREPARATION_ATTENTION");
 return{drama,episode,shot,id,parent,child};
}
for(const parentStatus of ["running","attention"])test(`新上传兼容修复自动交回 ${parentStatus} 原视频检查点；零收费和新任务，计数与输入不变`,async()=>{
 const f=await fixture();run("UPDATE episode_pipelines SET status=? WHERE id=?",parentStatus,f.parent.id);
 const original=get<any>("SELECT input_json,profile_snapshot_json,attempt,cost_micros FROM jobs WHERE id=?",f.id),before=get<any>("SELECT COUNT(*) n FROM jobs")!.n;
 const ledger=JSON.parse(f.child().state_json).retryAttempts;
 process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED="1";process.env.KERNEL_JIMENG_AUTO_TAKEOVER="1";
 reconcileAutomaticShotContinuations(f.episode.id);
 assert.equal(f.child().status,"running");assert.equal(f.child().stage,"generate-videos");assert.equal(f.child().active_job_id,f.id);
 const task=getJimengBrowserTask(f.id)!;assert.equal(task.state,"awaiting_browser");assert.equal(task.workerSlot,"B");
 assert.equal(task.automation.stageAttempt,3);assert.equal(task.automation.maxStageAttempts,3);assert.equal(task.automation.uploadRepair?.version,JIMENG_UPLOAD_REPAIR_VERSION);
 assert.deepEqual(JSON.parse(f.child().state_json).retryAttempts,ledger);assert.deepEqual(get("SELECT input_json,profile_snapshot_json,attempt,cost_micros FROM jobs WHERE id=?",f.id),original);
 assert.equal(get<any>("SELECT COUNT(*) n FROM jobs")!.n,before);
 reconcileAutomaticShotContinuations(f.episode.id);assert.equal(all<any>("SELECT * FROM automation_runtime_events WHERE run_id=? AND detail_json LIKE '%original-video-preparation-handoff%'",f.parent.runId).length,1);
});
for(const refusal of ["parent-paused","parent-cancelled","child-paused","child-cancelled","paid","manual-budget","source-changed","already-current","slot-busy","foreign-owner"])test(`保留 ${refusal} 的原任务与判断，兼容升级不能复活或重投`,async()=>{
 const f=await fixture(),task=getJimengBrowserTask(f.id)!;
 if(refusal.startsWith("parent-"))run("UPDATE episode_pipelines SET status=? WHERE id=?",refusal.slice(7),f.parent.id);
 if(refusal.startsWith("child-"))run("UPDATE episode_shot_pipelines SET status=? WHERE id=?",refusal.slice(6),f.child().id);
 if(refusal==="paid")updateJimengBrowserTask(f.id,{submittedAt:nowIso()});
 if(refusal==="manual-budget")run("UPDATE jobs SET input_json=? WHERE id=?",toJson({prompt:"原内容",options:{pipelineOwner:{pipelineId:f.parent.id,runId:f.parent.runId,shotNodeId:f.child().id}}}),f.id);
 if(refusal==="manual-budget")updateJimengBrowserTask(f.id,{confirmationDecision:"manual_required"});
 if(refusal==="source-changed")updateShot(f.shot.id,{prompt:"人工更换了原剧情"});
 if(refusal==="already-current")updateJimengBrowserTask(f.id,{referenceLayoutVersion:JIMENG_UPLOAD_REPAIR_VERSION});
 if(refusal==="foreign-owner")run("UPDATE jobs SET input_json=? WHERE id=?",toJson({prompt:"原内容",options:{pipelineOwner:{pipelineId:"foreign",runId:"foreign"}}}),f.id);
 if(refusal==="slot-busy"){
  const {claimJimengBrowserTask}=await import("../providers/adapters/jimeng-browser.ts");
  updateJimengBrowserTask(f.id,{state:"awaiting_browser"});assert.equal(claimJimengBrowserTask(f.id,"active-worker",600,"B").ok,true);
  updateJimengBrowserTask(f.id,{state:"awaiting_manual",error});
 }
 process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED="1";process.env.KERNEL_JIMENG_AUTO_TAKEOVER="1";
 const before=get<any>("SELECT COUNT(*) n FROM jobs")!.n;
 reconcileAutomaticShotContinuations(f.episode.id);
 assert.equal(getJimengBrowserTask(f.id)!.state,"awaiting_manual");assert.equal(getJimengBrowserTask(f.id)!.automation.uploadRepair,undefined);
 assert.equal(get<any>("SELECT COUNT(*) n FROM jobs")!.n,before);
});
test("修复后仍失败仅保留明确上传原因与人工恢复入口，不重复获得兼容尝试",async()=>{
 const f=await fixture();process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED="1";process.env.KERNEL_JIMENG_AUTO_TAKEOVER="1";
 reconcileAutomaticShotContinuations(f.episode.id);assert.equal(f.child().status,"running");
 updateJimengBrowserTask(f.id,{state:"awaiting_manual",error,referenceLayoutVersion:JIMENG_UPLOAD_REPAIR_VERSION});
 run("UPDATE episode_shot_pipelines SET status='attention',error_json=? WHERE id=?",toJson({code:"JIMENG_PREPARATION_ATTENTION",message:error}),f.child().id);
 reconcileAutomaticShotContinuations(f.episode.id);
 assert.equal(f.child().status,"attention");assert.equal(getJimengBrowserTask(f.id)!.state,"awaiting_manual");
 const result=reconcileVideoResult(getShot(f.shot.id)!,f.id);assert.equal(result.status,"blocked");if(result.status==="blocked")assert.equal(result.message,error);
});

test("恢复时原视频检查点指针缺失，遇到原准备故障仍须保留原任务编号",async()=>{
 const f=await fixture();
 run("UPDATE episode_shot_pipelines SET status='running',active_job_id=NULL,error_json=NULL WHERE id=?",f.child().id);
 await tickEpisodePipelines("http://isolated");
 for(let n=0;n<1000&&getPipelineExecutionSnapshot().lanes.some(l=>l.active);n++)await new Promise(r=>setTimeout(r,5));
 assert.equal(f.child().status,"attention");
 assert.equal(f.child().active_job_id,f.id,"existing original job must remain attached on the blocked checkpoint");
 assert.equal(JSON.parse(f.child().error_json).code,"JIMENG_PREPARATION_ATTENTION");
});

for(const condition of ["same-original","foreign-owner","changed-input","paused-child"]){
 test(`旧准备故障丢失指针时按归属与输入核对 ${condition}`,async()=>{
  const f=await fixture();
  const row=get<any>("SELECT input_json FROM jobs WHERE id=?",f.id)!;
  const input=JSON.parse(row.input_json);
  input.options={...input.options,pipelineOwner:{pipelineId:condition==='foreign-owner'?'foreign':f.parent.id,runId:f.parent.runId,shotNodeId:f.child().id}};
  run("UPDATE jobs SET input_json=? WHERE id=?",toJson(input),f.id);
  run("UPDATE episode_shot_pipelines SET active_job_id=NULL,status=? WHERE id=?",condition==='paused-child'?'paused':'attention',f.child().id);
  if(condition==='changed-input')updateShot(f.shot.id,{prompt:'人工已更换剧情'});
  process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED="1";process.env.KERNEL_JIMENG_AUTO_TAKEOVER="0";
  reconcileAutomaticShotContinuations(f.episode.id);
  assert.equal(f.child().active_job_id,condition==='same-original'?f.id:null);
  assert.equal(getJimengBrowserTask(f.id)?.state,'awaiting_manual');
 });
}

test('素材库升级后从遗留回执恢复缺失指针并接回同一个原任务',async()=>{
 const libraryError='提交前准备失败：JIMENG_LIBRARY_MATCH_UNCERTAIN: 无法唯一匹配本次上传的每张素材。素材库结果待核对';
 const f=await fixture(libraryError);
 const row=get<any>("SELECT input_json FROM jobs WHERE id=?",f.id)!;const input=JSON.parse(row.input_json);
 input.options={...input.options,pipelineOwner:{pipelineId:f.parent.id,runId:f.parent.runId,shotNodeId:f.child().id}};
 run("UPDATE jobs SET input_json=? WHERE id=?",toJson(input),f.id);
 updateJimengBrowserTask(f.id,{referenceLayoutVersion:'owned-reference-card-layout-v4'});
 run("UPDATE episode_shot_pipelines SET active_job_id=NULL WHERE id=?",f.child().id);
 const before=get<any>("SELECT COUNT(*) n FROM jobs")!.n;
 process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED="1";process.env.KERNEL_JIMENG_AUTO_TAKEOVER="1";
 reconcileAutomaticShotContinuations(f.episode.id);
 const task=getJimengBrowserTask(f.id)!;
 assert.equal(f.child().active_job_id,f.id);assert.equal(f.child().status,'running');
 assert.equal(task.state,'awaiting_browser');assert.equal(task.automation.uploadRepair?.previousError,libraryError);
 assert.equal(get<any>("SELECT COUNT(*) n FROM jobs")!.n,before,'no new video job');
});

const submitError="提交前准备失败：JIMENG_SUBMIT_CONTEXT_LOST: 提示词准备后页面已切换或编辑器未就绪（结果详情 0、参考编辑器 1、模式 视频生成、参数入口 1、提交入口 0）；从原任务重新准备并核验。已用尽自动恢复次数";
test("旧提交按钮故障接回同一视频任务；保留上一上传修复和耗尽计数，新版本仍失败不得循环",async()=>{
 const f=await fixture(submitError,"prompt_filled"),before=get<any>("SELECT COUNT(*) n FROM jobs")!.n;
 updateJimengBrowserTask(f.id,{referenceLayoutVersion:JIMENG_UPLOAD_REPAIR_VERSION});
 process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED="1";process.env.KERNEL_JIMENG_AUTO_TAKEOVER="1";
 reconcileAutomaticShotContinuations(f.episode.id);const task=getJimengBrowserTask(f.id)!;
 assert.equal(f.child().status,"running");assert.equal(f.child().active_job_id,f.id);assert.equal(task.state,"awaiting_browser");
 assert.equal(task.automation.submissionRepair?.version,JIMENG_SUBMISSION_REPAIR_VERSION);assert.equal(task.automation.referenceLayoutVersion,JIMENG_UPLOAD_REPAIR_VERSION);
 assert.equal(task.automation.stageAttempt,3);assert.equal(task.confirmationPolicy.maxCreditsPerVideo,300);assert.equal(get<any>("SELECT COUNT(*) n FROM jobs")!.n,before);
 updateJimengBrowserTask(f.id,{state:"awaiting_manual",error:submitError,submissionContextVersion:JIMENG_SUBMISSION_REPAIR_VERSION});
 run("UPDATE episode_shot_pipelines SET status='attention',error_json=? WHERE id=?",toJson({code:"JIMENG_PREPARATION_ATTENTION",message:submitError}),f.child().id);
 reconcileAutomaticShotContinuations(f.episode.id);assert.equal(f.child().status,"attention");assert.equal(getJimengBrowserTask(f.id)!.state,"awaiting_manual");
});
for(const refusal of ["paid","manual-budget","already-current","source-changed"])test(`提交控件升级仍保留 ${refusal} 的原预算、任务与人工判断`,async()=>{
 const f=await fixture(submitError,"prompt_filled");
 if(refusal==="paid")updateJimengBrowserTask(f.id,{submittedAt:nowIso()});
 if(refusal==="manual-budget")updateJimengBrowserTask(f.id,{confirmationDecision:"manual_required"});
 if(refusal==="already-current")updateJimengBrowserTask(f.id,{submissionContextVersion:JIMENG_SUBMISSION_REPAIR_VERSION});
 if(refusal==="source-changed")updateShot(f.shot.id,{prompt:"更换剧情后不能提交旧镜头"});
 process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED="1";process.env.KERNEL_JIMENG_AUTO_TAKEOVER="1";
 reconcileAutomaticShotContinuations(f.episode.id);assert.equal(f.child().status,"attention");assert.equal(getJimengBrowserTask(f.id)!.automation.submissionRepair,undefined);
});
