import assert from "node:assert/strict";
import { mkdtempSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
const folder=mkdtempSync(join(tmpdir(),"starforge-image-limit-"));
process.env.KERNEL_DATA_DIR=folder;
const {db,run,toJson,nowIso}=await import("../db.ts");
const {createDrama,createEpisode,createShot,createShotAsset,getDrama,updateDrama}=await import("../domain.ts");
const {api}=await import("../api.ts");
const {AUTOMATIC_IMAGE_LIMIT_KEY}=await import("../shared/automatic-image-limit.ts");
const {imageAttemptLimitForDrama,imageAttemptLimitForShot}=await import("./image-attempt-limit.ts");
after(()=>{db.close();rmSync(folder,{recursive:true,force:true});});
test("真实配置接口默认四张，2/6项目隔离，改上限不更改契约、源分镜、计数或生成任务",async()=>{
  const a=createDrama({title:"简单剧",enginePreferences:{automationMode:"codex"}}),b=createDrama({title:"复杂剧"});
  const ep=createEpisode({dramaId:a.id,code:"E01",title:"配置"}),shot=createShot({episodeId:ep.id,code:"SH001",title:"图"});
  const contract=a.productionContractHash;
  assert.equal(imageAttemptLimitForShot(shot.id),4);
  const patch=async(id:string,value:unknown)=>api.request(`/dramas/${id}/engine-preferences`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({patch:{[AUTOMATIC_IMAGE_LIMIT_KEY]:value}})});
  assert.equal((await patch(a.id,"2")).status,200);assert.equal((await patch(b.id,"6")).status,200);
  assert.equal(imageAttemptLimitForShot(shot.id),2);assert.equal(imageAttemptLimitForDrama(b.id),6);
  for(const invalid of ["0","13","1.5","",6])assert.equal((await patch(a.id,invalid)).status,400);
  assert.equal(imageAttemptLimitForDrama(a.id),2);
  assert.equal((await patch(a.id,"5")).status,200);assert.equal(imageAttemptLimitForShot(shot.id),5);
  assert.equal(getDrama(a.id)!.productionContractHash,contract);
  assert.equal(getDrama(a.id)!.enginePreferences.automationMode,"codex");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get()!.n,0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM episode_pipelines").get()!.n,0);
});
test("提高上限只接回原轮的可修复节点，不清零、不生图，不复活暂停取消或人工质量判断",async()=>{
  (await import("../providers/seed.ts")).seedProfilesIfEmpty();
  const {startEpisodePipeline,getEpisodePipeline,keyframeInputSignature,reconcileImageLimitChanges}=await import("./episode-pipeline.ts");
  const {newKeyframeRound,recordKeyframeGeneration,recordKeyframeQc}=await import("./keyframe-round.ts");
  const {addRejection,setRejectionResolved}=await import("../assets/asset-items.ts");
  const drama=createDrama({title:"原轮续跑",enginePreferences:{automationMode:"codex",[AUTOMATIC_IMAGE_LIMIT_KEY]:"2"}});
  const ep=createEpisode({dramaId:drama.id,code:"E01",title:"续跑",sourceScript:"空房间推进"});
  const shot=createShot({episodeId:ep.id,code:"SH001",title:"空景",prompt:"空房间推进",keyframePrompt:"原四格机位"});
  const parent=startEpisodePipeline(ep.id,{executionMode:"end-to-end"})!;
  getEpisodePipeline(ep.id,true);
  await reconcileImageLimitChanges(); // Initialize the same lazy shot-checkpoint schema as production.
  const childId="spipe_limit",at=nowIso(),signature=keyframeInputSignature(shot);
  let round=newKeyframeRound("original-round",at,0,2),lastAsset="";
  const beforeJobs=Number(db.prepare("SELECT COUNT(*) n FROM jobs").get()!.n);
  for(let index=1;index<=2;index++) {
    const jobId=`job_limit_${index}`,path=join(folder,`candidate-${index}.png`);
    copyFileSync(new URL("../../web/public/starforge-hero.png",import.meta.url),path);
    const asset=createShotAsset({dramaId:drama.id,shotId:shot.id,kind:"image",mime:"image/png",path,bytes:1,sha256:`sha${index}`});
    lastAsset=asset.id;
    run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,output_json,created_at)
      VALUES(?,?,'image',?,'{}','shot',?,?,'succeeded',?,?)`,jobId,drama.id,parent.config.imageProfileId,shot.id,
      toJson({options:{pipelineOwner:{pipelineId:parent.id,runId:parent.runId,shotNodeId:childId}}}),toJson({assetId:asset.id}),at);
    run("UPDATE assets SET job_id=? WHERE id=?",jobId,asset.id);
    round=recordKeyframeQc(recordKeyframeGeneration(round,jobId,signature),jobId,asset.id,"failed");
  }
  const finding={severity:"error",applicability:"applicable",evidence:[{source:"当前候选",description:"机位偏离"}],repair:{action:"replan-shot",instruction:"按原空间关系修正机位"}};
  const state={keyframeRounds:{[shot.id]:[round]},keyframeRemediationAttempts:{[shot.id]:{attempts:1}},
    keyframeHardFailure:{shotId:shot.id,category:"构图",consecutive:2,remediationSignature:signature,
      repairEvidence:{sourceAssetId:lastAsset,contractVersion:"test",findings:[finding]}}};
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,error_json,progress,message,created_at,updated_at)
    VALUES(?,?,?,?,?,'attention','generate-keyframes',?,?,?,0.4,'两张耗尽',?,?)`,childId,parent.id,shot.id,ep.id,parent.runId,toJson(parent.config),toJson(state),toJson({code:"KEYFRAME_IMAGE_ROUND_EXHAUSTED"}),at,at);
  run("UPDATE episode_pipelines SET status='attention' WHERE id=?",parent.id);
  assert.equal(await reconcileImageLimitChanges(),0);
  updateDrama(drama.id,{enginePreferences:{...drama.enginePreferences,[AUTOMATIC_IMAGE_LIMIT_KEY]:"4"}});
  run("UPDATE episode_pipelines SET status='paused' WHERE id=?",parent.id);assert.equal(await reconcileImageLimitChanges(),0);
  run("UPDATE episode_pipelines SET status='attention' WHERE id=?",parent.id);
  const manual=structuredClone(state);manual.keyframeHardFailure.repairEvidence.findings[0]!.repair.action="manual";
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?",toJson(manual),childId);assert.equal(await reconcileImageLimitChanges(),0);
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?",toJson(state),childId);
  const latestRejection=addRejection({targetType:"shot",targetId:shot.id,assetId:lastAsset,reason:"当前候选需要人工判断"});assert(latestRejection.ok);
  assert.equal(await reconcileImageLimitChanges(),0);setRejectionResolved(latestRejection.rejection.id,true);
  const oldRejection=addRejection({targetType:"shot",targetId:shot.id,assetId:round.generations[0]!.assetId,reason:"旧候选换模型重生成"});assert(oldRejection.ok);
  assert.equal(await reconcileImageLimitChanges(),1);assert.equal(await reconcileImageLimitChanges(),0);
  const next=db.prepare("SELECT status,state_json FROM episode_shot_pipelines WHERE id=?").get(childId)!;
  assert.equal(next.status,"running");
  const same=JSON.parse(String(next.state_json)).keyframeRounds[shot.id][0];
  assert.equal(same.id,round.id);assert.equal(same.imageLimit,4);assert.deepEqual(same.generations,round.generations);
  assert.equal(Number(db.prepare("SELECT COUNT(*) n FROM jobs").get()!.n),beforeJobs+2);
  run("UPDATE episode_pipelines SET status='cancelled' WHERE id=?",parent.id);
  run("UPDATE episode_shot_pipelines SET status='attention',state_json=? WHERE id=?",toJson(state),childId);
  assert.equal(await reconcileImageLimitChanges(),0);
});
