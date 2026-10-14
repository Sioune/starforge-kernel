import assert from "node:assert/strict";
import {mkdtempSync,rmSync,writeFileSync,unlinkSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {after,afterEach,test} from "node:test";
const directory=mkdtempSync(join(tmpdir(),"starforge-asset-final-policy-"));process.env.KERNEL_DATA_DIR=directory;
const {db,get,all,run,toJson,newId}=await import("../db.ts");
const {createDrama,createEpisode,createShot,createShotAsset}=await import("../domain.ts");
const {createAssetItem,approveAssetDesignBrief,composeAssetDesignFeedback,addRejection,getAssetItem,unapproveAssetItem,approveAssetItem}=await import("../assets/asset-items.ts");
const {addShotAssetRef}=await import("../assets/shot-refs.ts");
const {createJob}=await import("../engine/runner.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const {startEpisodePipeline,getEpisodePipeline,reconcileAutomaticShotContinuations,tickEpisodePipelines,getPipelineExecutionSnapshot}=await import("./episode-pipeline.ts");
const {ownedAssetReviewCandidate}=await import("./asset-review-acceptance.ts");
afterEach(()=>{run("UPDATE episode_pipelines SET status='paused'");run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");});
after(()=>{db.close();rmSync(directory,{recursive:true,force:true});});

function fixture(mode:"keyframe-gated"|"end-to-end"="keyframe-gated"){
  const drama=createDrama({title:"末次资产采纳"}),episode=createEpisode({dramaId:drama.id,code:"E15",title:"原四张候选"});
  const shot=createShot({episodeId:episode.id,code:"SH001",title:"桌案",prompt:"桌案上放着纸页。"});
  const item=createAssetItem({dramaId:drama.id,kind:"prop",entityCode:"TABLE",entityName:"桌案",itemType:"prop-master",title:"桌案"});
  addShotAssetRef({shotId:shot.id,itemId:item.id});
  approveAssetDesignBrief(item.id,{prompt:"完整展示一张老木桌案。"},{feedbackSignature:composeAssetDesignFeedback(item.id).signature});
  startEpisodePipeline(episode.id,{executionMode:mode,autoReviewEnabled:true});
  run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?",toJson({shotSchedulerVersion:1}),episode.id);getEpisodePipeline(episode.id);
  const parent=get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?",episode.id)!,childId=newId("spipe"),images=[];
  for(let i=0;i<4;i++){
    const made=createJob({capability:"image",profileId:"image-codex-local",targetType:"asset-item",targetId:item.id,
      request:{prompt:"完整展示一张老木桌案。",options:{pipelineOwner:{pipelineId:parent.id,runId:parent.run_id,shotNodeId:childId}}}});assert.ok(made.ok);
    const path=join(directory,made.job.id+".png");writeFileSync(path,"actual-candidate");
    const asset=createShotAsset({dramaId:drama.id,shotId:shot.id,kind:"image",path,mime:"image/png",bytes:16,sha256:made.job.id});
    run("UPDATE assets SET shot_id=NULL,asset_item_id=?,job_id=? WHERE id=?",item.id,made.job.id,asset.id);
    run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=? WHERE id=?",toJson({kind:"file",assetId:asset.id}),new Date().toISOString(),made.job.id);
    addRejection({targetType:"asset-item",targetId:item.id,assetId:asset.id,reason:"自动审核提出形制意见",actor:"episode-automation",detail:{pipelineOwner:{pipelineId:parent.id,runId:parent.run_id,shotNodeId:childId}}});
    images.push({asset,jobId:made.job.id,path});
  }
  const last=images.at(-1)!,key=`prepare-assets:${shot.id}:blocked`,state={activeAction:"asset-image",activeTargetId:item.id,
    assetImageReviews:{[item.id]:{assetId:last.asset.id,checkedAt:new Date().toISOString(),automatic:false,feedback:"保留原审核意见",
      review:{status:"fail",score:35,issues:["形制有偏差"],warnings:[],feedback:"修正形制"}}},
    retryAttempts:{kept:{attempts:3}},recoveryIssues:{[key]:{key,runId:parent.run_id,inputVersion:"original",code:"ASSET_IMAGE_BUDGET_EXHAUSTED",
      message:"原额度用完",status:"needs_decision",category:"decision",action:"request-decision",attempts:{technical:0,content:0,paid:0}}},activeRecoveryKey:key};
  const at=new Date().toISOString(),error=toJson({code:"ASSET_IMAGE_BUDGET_EXHAUSTED",message:"原额度用完"});
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,progress,message,error_json,created_at,updated_at)
    VALUES(?,?,?,?,?,'attention','prepare-assets',?,?,20,'原停点',?,?,?)`,childId,parent.id,shot.id,episode.id,parent.run_id,parent.config_json,toJson(state),error,at,at);
  run("UPDATE episode_pipelines SET status='attention',stage='prepare-assets',error_json=? WHERE id=?",error,parent.id);
  return {drama,episode,shot,item,parent,childId,last,images,state};
}

for(const mode of ["keyframe-gated","end-to-end"] as const)test(`${mode}: 旧四图耗尽停点采纳原末次候选，保留否决记录和预算，不再审核或提交第五图`,async()=>{
  const f=fixture(mode),jobs=all("SELECT * FROM jobs ORDER BY id"),config=f.parent.config_json;
  reconcileAutomaticShotContinuations(f.episode.id);assert.equal(get<any>("SELECT status FROM episode_shot_pipelines WHERE id=?",f.childId)!.status,"running");
  const beforeFetch=globalThis.fetch;globalThis.fetch=async()=>assert.fail("末次采纳不调用供应商或再次生图");
  try{await tickEpisodePipelines("http://fixture.invalid");const end=Date.now()+5000;while(getPipelineExecutionSnapshot().lanes.some(l=>l.active)&&Date.now()<end)await new Promise(r=>setTimeout(r,5));}finally{globalThis.fetch=beforeFetch;}
  assert.equal(getAssetItem(f.item.id)?.approvedAssetId,f.last.asset.id);assert.equal(getAssetItem(f.item.id)?.status,"approved");
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"),jobs);assert.equal(get<any>("SELECT config_json FROM episode_pipelines WHERE id=?",f.parent.id)!.config_json,config);
  const next=JSON.parse(get<any>("SELECT state_json FROM episode_shot_pipelines WHERE id=?",f.childId)!.state_json);
  assert.deepEqual(next.retryAttempts,f.state.retryAttempts);assert.equal(next.assetImageReviews[f.item.id].review.status,"fail");
  assert.equal(next.assetImageReviews[f.item.id].acceptedByPolicy,true);assert.equal(next.recoveryIssues[next.activeRecoveryKey]?.status,undefined);
  assert.equal(all("SELECT id FROM automation_runtime_events WHERE run_id=? AND detail_json LIKE '%asset-final-policy-approval%'",f.parent.run_id).length,1);
  for(let i=0;i<5;i++)reconcileAutomaticShotContinuations(f.episode.id);
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"),jobs);
});

test("父级仍在运行、两个镜头共用旧四图停点时，只批准一次，并保留整集确认模式",async()=>{
  const f=fixture(),sibling=createShot({episodeId:f.episode.id,code:"SH002",title:"同一桌案",prompt:"桌案上纸页保持原位。"});
  addShotAssetRef({shotId:sibling.id,itemId:f.item.id});
  const original=get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?",f.childId)!;
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,progress,message,error_json,created_at,updated_at)
    VALUES(?,?,?,?,?,'attention','prepare-assets',?,?,20,'共用原停点',?,?,?)`,newId("spipe"),f.parent.id,sibling.id,f.episode.id,f.parent.run_id,
    f.parent.config_json,original.state_json,original.error_json,original.created_at,original.updated_at);
  run("UPDATE episode_pipelines SET status='running' WHERE id=?",f.parent.id);
  reconcileAutomaticShotContinuations(f.episode.id);
  assert(all<any>("SELECT status FROM episode_shot_pipelines WHERE parent_pipeline_id=?",f.parent.id).every(c=>c.status==="running"));
  const old=globalThis.fetch;globalThis.fetch=async()=>assert.fail("共同末次资产无需再次调用");
  try{await tickEpisodePipelines("http://fixture.invalid");const end=Date.now()+5000;while(getPipelineExecutionSnapshot().lanes.some(l=>l.active)&&Date.now()<end)await new Promise(r=>setTimeout(r,5));}finally{globalThis.fetch=old;}
  assert.equal(getAssetItem(f.item.id)?.approvedAssetId,f.last.asset.id);
  assert.equal(all("SELECT id FROM asset_events WHERE item_id=? AND action='approved'",f.item.id).length,1);
  assert.equal(all("SELECT id FROM jobs WHERE target_id=? AND capability='image'",f.item.id).length,4);
});

for(const scenario of ["missing-file","human-rejection","human-withdrawal","foreign-run","cancelled-latest","live-job","paused-parent","paused-child","scope-fence"])
test(`末次规则保留真实文件、归属及人工停止边界：${scenario}`,()=>{
  const f=fixture();
  if(scenario==="missing-file")unlinkSync(f.last.path);
  if(scenario==="human-rejection")addRejection({targetType:"asset-item",targetId:f.item.id,assetId:f.last.asset.id,reason:"人工要求换造型"});
  if(scenario==="human-withdrawal"){approveAssetItem(f.item.id,f.last.asset.id);unapproveAssetItem(f.item.id,"人工撤下");}
  if(scenario==="foreign-run")run("UPDATE jobs SET input_json=json_set(input_json,'$.options.pipelineOwner.runId','another-run') WHERE id=?",f.last.jobId);
  if(scenario==="cancelled-latest")run("UPDATE jobs SET status='cancelled' WHERE id=?",f.last.jobId);
  if(scenario==="live-job")run("UPDATE jobs SET status='running' WHERE id=?",f.last.jobId);
  if(scenario==="paused-parent")run("UPDATE episode_pipelines SET status='paused' WHERE id=?",f.parent.id);
  if(scenario==="paused-child")run("UPDATE episode_shot_pipelines SET status='paused' WHERE id=?",f.childId);
  if(scenario==="scope-fence")run("UPDATE episode_pipelines SET state_json=? WHERE id=?",toJson({shotSchedulerVersion:1,shotResumeFence:{runId:f.parent.run_id,allowedCheckpointIds:[]}}),f.parent.id);
  const before=get("SELECT * FROM episode_shot_pipelines WHERE id=?",f.childId),item=getAssetItem(f.item.id);
  reconcileAutomaticShotContinuations(f.episode.id);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?",f.childId),before);assert.deepEqual(getAssetItem(f.item.id),item);
  if(["missing-file","human-rejection","human-withdrawal","cancelled-latest","live-job"].includes(scenario))assert.equal(ownedAssetReviewCandidate(getAssetItem(f.item.id)!,f.parent.id,f.parent.run_id),undefined);
});
