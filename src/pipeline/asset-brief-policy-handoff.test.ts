import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {after,afterEach,test} from "node:test";
const dir=mkdtempSync(join(tmpdir(),"starforge-brief-policy-"));process.env.KERNEL_DATA_DIR=dir;
const {db,get,all,run,toJson,newId}=await import("../db.ts");
const {createDrama,createEpisode,createShot}=await import("../domain.ts");
const {createAssetItem,composeAssetDesignFeedback,addRejection,getAssetItem}=await import("../assets/asset-items.ts");
const {addShotAssetRef}=await import("../assets/shot-refs.ts");
const {createJob}=await import("../engine/runner.ts");
const {ASSET_SOURCE_DETAIL_RULE,ASSET_REVIEW_CONTRACT_VERSION}=await import("../assets/asset-review-contract.ts");
const {ASSET_BRIEF_SYSTEM_PROMPT}=await import("../assets/brief-writer.ts");
assert(ASSET_BRIEF_SYSTEM_PROMPT.includes(ASSET_SOURCE_DETAIL_RULE));
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const {startEpisodePipeline,getEpisodePipeline,reconcileAutomaticShotContinuations}=await import("./episode-pipeline.ts");
afterEach(()=>{run("UPDATE episode_pipelines SET status='paused'");run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");});
after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
function fixture(mode:"keyframe-gated"|"end-to-end",parentStatus="attention"){
  const drama=createDrama({title:"来源缺省文字"}),episode=createEpisode({dramaId:drama.id,code:"E15",title:"石柱暗记"});
  const shot=createShot({episodeId:episode.id,code:"SH004",title:"铁证",prompt:"石柱背面有母亲名字缩写，日期是病逝前一天。"});
  const item=createAssetItem({dramaId:drama.id,kind:"prop",entityCode:"MARK",entityName:"暗记",itemType:"prop-master",title:"刻痕"});
  addShotAssetRef({shotId:shot.id,itemId:item.id});
  startEpisodePipeline(episode.id,{executionMode:mode,autoReviewEnabled:true});
  run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?",toJson({shotSchedulerVersion:1}),episode.id);getEpisodePipeline(episode.id);
  const parent=get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?",episode.id)!,childId=newId("spipe");
  const job=createJob({capability:"text",profileId:"text-codex-local",targetType:"asset-item",targetId:item.id,request:{prompt:"旧规则文字设定",
    options:{taskRole:"asset-brief",assetBriefTask:true,assetBriefDeferredApproval:true,assetBriefFeedbackSignature:composeAssetDesignFeedback(item.id).signature,
      codexSystemPrompt:"旧规则",pipelineOwner:{pipelineId:parent.id,runId:parent.run_id,shotNodeId:childId}}}});assert(job.ok);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",toJson({kind:"text",text:"旧设定原回执"}),job.job.id);
  const state={activeAction:"asset-brief",activeTargetId:item.id,assetBriefFeedback:{[item.id]:"必须给出准确姓名和日期"},
    retryAttempts:{original:{attempts:3}},keyframeRounds:{kept:[{generations:["原付费记录"]}]}},at=new Date().toISOString();
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at)
    VALUES(?,?,?,?,?,'attention','prepare-assets',?,?,?,20,'旧停点',?,?,?)`,childId,parent.id,shot.id,episode.id,parent.run_id,parent.config_json,toJson(state),job.job.id,
    toJson({code:"ASSET_BRIEF_REVIEW_FAILED",message:"要求来源不存在的字符"}),at,at);
  run("UPDATE episode_pipelines SET status=?,stage='prepare-assets' WHERE id=?",parentStatus,parent.id);
  return {parent,episode,shot,item,childId,state,jobId:job.job.id};
}
for(const mode of ["keyframe-gated","end-to-end"] as const)for(const status of ["attention","running"])
test(`${mode}/${status}: 旧文字审核失败按新契约仅接续一次，保留原回执、预算和人工确认模式`,()=>{
  const f=fixture(mode,status),jobs=all("SELECT * FROM jobs ORDER BY id"),config=f.parent.config_json;
  reconcileAutomaticShotContinuations(f.episode.id);
  const child=get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?",f.childId)!,state=JSON.parse(child.state_json);
  assert.equal(child.status,"running");assert.equal(child.active_job_id,null);assert.equal(child.error_json,null);
  assert.equal(state.assetBriefFeedback[f.item.id],ASSET_SOURCE_DETAIL_RULE);
  assert.deepEqual(state.retryAttempts,f.state.retryAttempts);assert.deepEqual(state.keyframeRounds,f.state.keyframeRounds);
  assert.equal(state.assetBriefPolicyRecoveries[f.item.id].originalJobId,f.jobId);
  assert.equal(state.assetBriefPolicyRecoveries[f.item.id].version,ASSET_REVIEW_CONTRACT_VERSION);
  assert.equal(getAssetItem(f.item.id)!.status,"draft");assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"),jobs);
  assert.equal(get<any>("SELECT config_json FROM episode_pipelines WHERE id=?",f.parent.id)!.config_json,config);
  run("UPDATE episode_shot_pipelines SET status='attention',active_job_id=?,error_json=? WHERE id=?",f.jobId,toJson({code:"ASSET_BRIEF_REVIEW_FAILED"}),f.childId);
  const before=get("SELECT * FROM episode_shot_pipelines WHERE id=?",f.childId);reconcileAutomaticShotContinuations(f.episode.id);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?",f.childId),before);
  assert.equal(all("SELECT id FROM automation_runtime_events WHERE run_id=? AND detail_json LIKE '%asset-brief-policy-handoff%'",f.parent.run_id).length,1);
});
for(const scenario of ["paused-parent","paused-child","human-hold","cancelled-job","foreign-node","new-feedback","live-job","scope-fence","new-contract"])
test(`文字规则迁移守住原归属与人工边界：${scenario}`,()=>{
  const f=fixture("keyframe-gated");
  if(scenario==="paused-parent")run("UPDATE episode_pipelines SET status='paused' WHERE id=?",f.parent.id);
  if(scenario==="paused-child")run("UPDATE episode_shot_pipelines SET status='paused' WHERE id=?",f.childId);
  if(scenario==="human-hold")run("UPDATE episode_shot_pipelines SET state_json=json_set(state_json,'$.manualShotHold',json('{}')) WHERE id=?",f.childId);
  if(scenario==="cancelled-job")run("UPDATE jobs SET status='cancelled' WHERE id=?",f.jobId);
  if(scenario==="foreign-node")run("UPDATE jobs SET input_json=json_set(input_json,'$.options.pipelineOwner.shotNodeId','other') WHERE id=?",f.jobId);
  if(scenario==="new-feedback")addRejection({targetType:"asset-item",targetId:f.item.id,reason:"人工要求改变造型"});
  if(scenario==="live-job")run("UPDATE jobs SET status='running' WHERE id=?",f.jobId);
  if(scenario==="scope-fence")run("UPDATE episode_pipelines SET state_json=? WHERE id=?",toJson({shotSchedulerVersion:1,shotResumeFence:{runId:f.parent.run_id,allowedCheckpointIds:[]}}),f.parent.id);
  if(scenario==="new-contract")run("UPDATE jobs SET input_json=json_set(input_json,'$.options.codexSystemPrompt',?) WHERE id=?",ASSET_SOURCE_DETAIL_RULE,f.jobId);
  const before=get("SELECT * FROM episode_shot_pipelines WHERE id=?",f.childId),item=getAssetItem(f.item.id);
  reconcileAutomaticShotContinuations(f.episode.id);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?",f.childId),before);assert.deepEqual(getAssetItem(f.item.id),item);
});
