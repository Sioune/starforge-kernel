import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const directory=mkdtempSync(join(tmpdir(),"starforge-e09-branches-"));process.env.KERNEL_DATA_DIR=directory;
const {db,all,get,run,toJson,newId}=await import("../db.ts");
const {createDrama,createEpisode,createShot,createShotAsset,getShot,updateShot,getDrama,updateDrama}=await import("../domain.ts");
const {createAssetItem,approveAssetDesignBrief,approveAssetItem,getAssetItem,addDependency,addRejection,
  composeAssetDesignFeedback,listRejections}=await import("../assets/asset-items.ts");
const {addShotAssetRef}=await import("../assets/shot-refs.ts");
const {createJob}=await import("../engine/runner.ts");
const {getAdapter}=await import("../providers/adapters/index.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const {startEpisodePipeline,tickEpisodePipelines,getPipelineExecutionSnapshot,inspectAssetPreparationRecovery}=await import("./episode-pipeline.ts");
const {repairableAssetImageReview,assetPreparationOrder,assetPreparationInputVersion,hasUnreviewedHumanRejection,MAX_ASSET_GENERATIONS_PER_RUN}=await import("./asset-preparation-policy.ts");
const {api}=await import("../api.ts");
const {assetCoverageBasis}=await import("../assets/asset-coverage-basis.ts");
const adapter=getAdapter("codex-agent")!,originalRun=adapter.run,originalFetch=globalThis.fetch;
afterEach(()=>{adapter.run=originalRun;globalThis.fetch=originalFetch;run("UPDATE episode_pipelines SET status='paused'");run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");});
after(()=>{db.close();rmSync(directory,{recursive:true,force:true});});
async function step(){await tickEpisodePipelines("http://fixture.invalid");const deadline=Date.now()+10000;
  while(getPipelineExecutionSnapshot().lanes.some(l=>l.active)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every(l=>!l.active));}
function checkpoint(ep:string){const row=get<any>("SELECT * FROM episode_shot_pipelines WHERE episode_id=?",ep)!;return {...row,state:JSON.parse(row.state_json)};}
const prompt="门闩是宽厚完整木横闩，两端分别落入向上敞口的 U 形金属托座，木横闩可以从上方抬起或落下；托座不能闭合成铁环，保留明确结构、材质和相对比例，干净背景完整居中展示，没有人物、手部、文字或水印。";
const finding={ruleId:"ASSET_FORM" as const,applicability:"applicable" as const,condition:"已确认上敞口木闩托座",severity:"error" as const,
  message:"托座闭合成铁环，不能从上方落闩",evidence:[{sourceId:"image:1",location:"横闩两端",observation:"托座为闭合铁环"}],
  expected:"两端向上敞口 U 形托座",repair:{action:"correct-asset" as const,instruction:"只将两端托座改为向上敞口 U 形，保留完整木横闩"}};
function review(fail=false){return {status:fail?"fail":"pass",score:fail?30:98,issues:fail?[finding.message]:[],warnings:[],
  feedback:fail?finding.repair.instruction:"",findings:fail?[finding]:[]};}
async function fixture(){
  const drama=createDrama({title:"E09 真实阻断形态",enginePreferences:{automationMode:"codex"}});
  const episode=createEpisode({dramaId:drama.id,code:"E09",title:"实体决定与资产分支"});
  const shot=createShot({episodeId:episode.id,code:"SH007",title:"中宫之名",prompt:"门闩固定在房门上，先皇后私印与铜匣置于桌案中央。",
    specJson:toJson({firstFrame:"门闩固定在房门上，先皇后私印与铜匣置于桌案中央。",lastFrame:"先皇后私印保持原位。"})});
  const old=createAssetItem({dramaId:drama.id,kind:"prop",entityCode:"BOLT",entityName:"门闩",itemType:"prop-master",title:"门闩"});
  run("UPDATE asset_items SET created_at='2020-01-01T00:00:00Z' WHERE id=?",old.id);addShotAssetRef({shotId:shot.id,itemId:old.id});
  startEpisodePipeline(episode.id,{resplitPolicy:"continue",executionMode:"end-to-end",autoReviewEnabled:false});
  run("UPDATE episode_pipelines SET stage='prepare-assets' WHERE episode_id=?",episode.id);
  globalThis.fetch=async()=>Response.json({ok:false,error:{code:"FIXTURE_HOLD",message:"测试初始化",retryable:false}},{status:503});
  await step();let row=checkpoint(episode.id);
  const state={blockedInputSignature:row.state.blockedInputSignature,retryAttempts:{original:{attempts:2}},assetPhases:{},
    recoveryIssues:{original:{key:"original",runId:row.run_id,inputVersion:row.state.blockedInputSignature,code:"ASSET_DISCOVERY_DEPENDENCY_DECISION",
      message:"房门与桌案的同一物件关系不明",category:"decision",action:"request-decision",attempts:{technical:0,content:0,paid:0},status:"needs_decision"}}};
  run("UPDATE episode_shot_pipelines SET status='attention',stage='prepare-assets',state_json=?,active_job_id=NULL,error_json=?,message=? WHERE id=?",
    toJson(state),toJson({code:"ASSET_DISCOVERY_DEPENDENCY_DECISION",message:"房门与桌案的同一物件关系不明"}),"本镜实体身份待决定",row.id);
  run("UPDATE episode_pipelines SET status='attention',state_json=? WHERE episode_id=?",toJson({shotSchedulerVersion:1}),episode.id);
  return {drama,episode,shot,old,row:checkpoint(episode.id)};
}
function newSeal(f:Awaited<ReturnType<typeof fixture>>,name="先皇后私印") {
  const item=createAssetItem({dramaId:f.drama.id,kind:"prop",entityCode:newId("P"),entityName:name,itemType:"prop-master",title:name});
  addShotAssetRef({shotId:f.shot.id,itemId:item.id});return item;
}
function mockAssetWorkflow(calls:string[],failFirst:boolean|number=false){
  let imageAudits=0;
  const failingImages=typeof failFirst==="number"?failFirst:failFirst?1:0;
  adapter.run=async(_ctx,request)=>{const image=(request.referenceImages?.length??0)>0;calls.push(`audit:${image?"image":"brief"}`);
    return {ok:true,output:{kind:"text",text:toJson(review(image && ++imageAudits<=failingImages))}};};
  globalThis.fetch=async(url,init)=>{
    const path=new URL(String(url)).pathname.replace(/^\/api/u,"");calls.push(path);
    if(path.endsWith("/design-brief")) {
      const itemId=path.split("/")[2]!;
      return Response.json({ok:true,mode:"immediate",result:{prompt},feedbackSignature:composeAssetDesignFeedback(itemId).signature});
    }
    const response=await api.request(path,init);
    if(path.endsWith("/generate") && response.ok){const result=await response.clone().json() as any;
      const itemId=path.split("/")[2]!,item=getAssetItem(itemId)!,file=join(directory,`${result.job.id}.png`);
      copyFileSync(new URL("../../web/public/starforge-hero.png",import.meta.url),file);
      const shot=get<{id:string}>("SELECT s.id FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE e.drama_id=? LIMIT 1",item.dramaId!)!;
      const asset=createShotAsset({dramaId:item.dramaId!,shotId:shot.id,kind:"image",mime:"image/png",path:file,bytes:10,sha256:result.job.id});
      run("UPDATE assets SET shot_id=NULL,asset_item_id=?,job_id=? WHERE id=?",itemId,result.job.id,asset.id);
      run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",toJson({kind:"file",assetId:asset.id}),result.job.id);
      // Mirror the runner's completion transition before invoking real candidate QC/rejection.
      run("UPDATE asset_items SET status='generated' WHERE id=? AND status<>'approved'",itemId);
    }
    return response;
  };
}

test("独立私印走完设定→候选→审核→批准，原实体待决定保持，重复 tick 不再生成",async()=>{
  const f=await fixture(),seal=newSeal(f),calls:string[]=[];mockAssetWorkflow(calls);
  for(let i=0;i<7;i++)await step();
  assert.equal(getAssetItem(seal.id)?.status,"approved",toJson({row:checkpoint(f.episode.id),calls,jobs:all("SELECT id,status,error_json FROM jobs WHERE target_id=?",seal.id)}));const row=checkpoint(f.episode.id);
  assert.equal(row.status,"attention");assert.equal(JSON.parse(row.error_json).code,"ASSET_DISCOVERY_DEPENDENCY_DECISION");
  assert.equal(row.state.recoveryIssues.original.status,"needs_decision");assert.equal(row.state.retryAttempts.original.attempts,2);
  assert.equal(calls.filter(c=>c.endsWith("/generate")).length,1);
  assert.equal(calls.some(c=>c.startsWith("/shots/")),false);
  assert.equal(all<any>("SELECT * FROM automation_runtime_events WHERE run_id=? AND detail_json LIKE '%asset-branch-completed%'",row.run_id).length,1);
});

for(const limit of [2,4,6]) test(`共享资产 ${limit} 次额度耗尽仅堵住自己及真实下游；独立私印继续，不额外生成`,async()=>{
  const f=await fixture(),dependent=newSeal(f,"依赖门闩的铜匣"),document=newSeal(f),calls:string[]=[];
  const drama=getDrama(f.episode.dramaId)!;
  updateDrama(drama.id,{enginePreferences:{...drama.enginePreferences,"kernel.engine.pipeline.image-attempt-limit":String(limit)}});
  addDependency({itemId:dependent.id,dependsOnId:f.old.id,role:"reference",required:true});
  approveAssetDesignBrief(f.old.id,{prompt},{feedbackSignature:composeAssetDesignFeedback(f.old.id).signature});
  const originals:string[]=[];
  for(let i=0;i<limit;i++){
    const job=createJob({capability:"image",targetType:"asset-item",targetId:f.old.id,profileId:"image-codex-local",request:{prompt,
      options:{pipelineOwner:{pipelineId:f.row.parent_pipeline_id,runId:f.row.run_id,shotNodeId:f.row.id}}}});assert.ok(job.ok,toJson(job));
    run("UPDATE jobs SET status='failed' WHERE id=?",job.job.id);originals.push(job.job.id);
  }
  const state={...f.row.state,activeTargetId:f.old.id,activeAction:"asset-image",assetPreparationFailures:{[f.old.id]:{
    inputVersion:assetPreparationInputVersion(getAssetItem(f.old.id)!),failedAt:new Date().toISOString(),
    code:"ASSET_IMAGE_BUDGET_EXHAUSTED",message:"原额度耗尽",jobId:null}}};
  run("UPDATE episode_shot_pipelines SET state_json=?,error_json=? WHERE id=?",toJson(state),
    toJson({code:"ASSET_IMAGE_BUDGET_EXHAUSTED",message:"原额度耗尽"}),f.row.id);
  const before=all("SELECT * FROM jobs WHERE target_id=?",f.old.id);
  assert.equal(inspectAssetPreparationRecovery(f.episode.id)[0]!.plan?.item.id,document.id);
  mockAssetWorkflow(calls);for(let i=0;i<12;i++)await step();
  assert.equal(getAssetItem(document.id)?.status,"approved",toJson({calls,row:checkpoint(f.episode.id)}));
  assert.equal(getAssetItem(dependent.id)?.status,"draft");assert.equal(getAssetItem(f.old.id)?.status,"draft");
  assert.deepEqual(all("SELECT * FROM jobs WHERE target_id=?",f.old.id),before);
  assert.equal(originals.length,limit);assert.equal(calls.filter(c=>c.endsWith("/generate")).length,1);
  assert.equal(calls.some(c=>c.includes(dependent.id)),false);
  assert.equal(JSON.parse(checkpoint(f.episode.id).error_json).code,"ASSET_IMAGE_BUDGET_EXHAUSTED");
  assert.equal(checkpoint(f.episode.id).run_id,f.row.run_id);
});

test("技术失败只暂停当前资产分支，另一个新资产继续；原错误/回执留存且退避不忙轮询",async()=>{
  const f=await fixture(),seal=newSeal(f),bolt=newSeal(f,"铜匣"),calls:string[]=[];mockAssetWorkflow(calls);
  const working=globalThis.fetch;globalThis.fetch=async(url,init)=>String(url).includes(seal.id)
    ? Response.json({ok:false,error:{code:"HTTP_503",message:"设定服务暂不可用",retryable:true}},{status:503}):working(url,init);
  for(let i=0;i<7;i++)await step();
  const row=checkpoint(f.episode.id),failure=row.state.assetPreparationFailures[seal.id];
  assert.equal(failure.code,"HTTP_503");assert.equal(row.state.recoveryIssues[failure.recoveryKey].status,"retry_at");
  assert.equal(getAssetItem(seal.id)?.status,"draft");assert.equal(getAssetItem(bolt.id)?.status,"approved");
  assert.equal(calls.filter(c=>c.endsWith("/generate")).length,1);
  assert.equal(row.state.recoveryIssues.original.status,"needs_decision");
});

test("同一资产技术异常最多三次尝试，耗尽不无限调用；其他新资产照常审核",async()=>{
  const f=await fixture(),seal=newSeal(f),calls:string[]=[];mockAssetWorkflow(calls);
  run("UPDATE episode_shot_pipelines SET message=? WHERE id=?","遗留重复记录；".repeat(20000),f.row.id);
  const working=globalThis.fetch;let failedCalls=0;
  globalThis.fetch=async(url,init)=>String(url).includes(seal.id)
    ? (++failedCalls,Response.json({ok:false,error:{code:"HTTP_503",message:"持续服务故障",retryable:true}},{status:503})):working(url,init);
  for(let attempt=0;attempt<3;attempt++){
    if(attempt){const row=checkpoint(f.episode.id),state=row.state,block=state.assetPreparationFailures[seal.id];
      state.recoveryIssues[block.recoveryKey].nextCheckAt=new Date(0).toISOString();
      run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?",toJson(state),row.id);}
    await step();
  }
  let row=checkpoint(f.episode.id),failure=row.state.assetPreparationFailures[seal.id];
  assert.equal(failedCalls,3);assert.equal(row.state.recoveryIssues[failure.recoveryKey].status,"needs_decision");
  assert.equal(failure.recoveryAttempts,3);assert(failure.firstFailedAt);assert(row.message.length<600);
  assert.equal(row.state.recoveryIssues[failure.recoveryKey].nextCheckAt,undefined);
  const box=newSeal(f,"铜匣");for(let i=0;i<8;i++)await step();
  assert.equal(failedCalls,3);assert.equal(getAssetItem(box.id)?.status,"approved");
  assert.equal(getAssetItem(seal.id)?.status,"draft");
  assert.equal(checkpoint(f.episode.id).state.recoveryIssues.original.status,"needs_decision");
});

test("后续明确不可重试的相同故障不能借旧技术退避再次恢复，其他独立资产继续",async()=>{
  const f=await fixture(),seal=newSeal(f),calls:string[]=[];mockAssetWorkflow(calls);
  const working=globalThis.fetch;let failedCalls=0;
  globalThis.fetch=async(url,init)=>String(url).includes(seal.id)
    ?(++failedCalls,Response.json({ok:false,error:{code:"HTTP_503",message:"原故障已明确不可重试",retryable:failedCalls===1}},{status:503})):working(url,init);
  await step();let row=checkpoint(f.episode.id),block=row.state.assetPreparationFailures[seal.id];
  row.state.recoveryIssues[block.recoveryKey].nextCheckAt=new Date(0).toISOString();
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?",toJson(row.state),row.id);
  await step();row=checkpoint(f.episode.id);block=row.state.assetPreparationFailures[seal.id];
  assert.equal(block.retryable,false);assert.equal(block.recoveryAttempts,2);
  assert.equal(row.state.recoveryIssues[block.recoveryKey].status,"needs_decision");
  const other=newSeal(f,"铜匣");for(let i=0;i<8;i++)await step();
  assert.equal(failedCalls,2);assert.equal(getAssetItem(other.id)?.status,"approved");
});

test("原失败任务未丢失；新批准且含最新驳回的设定自动接续，原次数不重置",async()=>{
  const f=await fixture(),calls:string[]=[];
  approveAssetDesignBrief(f.old.id,{prompt});
  const original=createJob({capability:"image",targetType:"asset-item",targetId:f.old.id,profileId:"image-codex-local",
    request:{prompt,options:{pipelineOwner:{pipelineId:f.row.parent_pipeline_id,runId:f.row.run_id,shotNodeId:f.row.id}}}});assert.ok(original.ok,toJson(original));
  const failedAt="2026-01-01T00:00:00Z";
  run("UPDATE jobs SET status='failed',error_json=? WHERE id=?",toJson({code:"CODEX_IMAGE_FILE_MISSING",message:"参数无效，原结果没有落档"}),original.job.id);
  const state={...f.row.state,activeTargetId:f.old.id,activeAction:"asset-image",
    retryAttempts:{[`prepare-assets:asset-image:${f.old.id}`]:{attempts:1}},assetPreparationFailures:{[f.old.id]:{
      failedAt,inputVersion:assetPreparationInputVersion(getAssetItem(f.old.id)!),code:"CODEX_IMAGE_FILE_MISSING",message:"参数无效，原结果没有落档",jobId:original.job.id}}};
  run("UPDATE episode_shot_pipelines SET active_job_id=?,state_json=?,error_json=? WHERE id=?",original.job.id,toJson(state),
    toJson({code:"CODEX_IMAGE_FILE_MISSING",message:"参数无效，原结果没有落档"}),f.row.id);
  addRejection({targetType:"asset-item",targetId:f.old.id,reason:"托座需要敞口"});
  approveAssetDesignBrief(f.old.id,{prompt},{approvedBy:"daily-workflow",feedbackSignature:composeAssetDesignFeedback(f.old.id).signature});
  assert.equal(inspectAssetPreparationRecovery(f.episode.id)[0]!.plan?.kind,"accepted-asset");mockAssetWorkflow(calls);
  for(let i=0;i<3;i++)await step();
  const row=checkpoint(f.episode.id);assert.equal(getAssetItem(f.old.id)?.status,"approved");
  assert.equal(row.state.retryAttempts[`prepare-assets:asset-image:${f.old.id}`].attempts,1);
  assert.equal(row.state.assetPreparationFailures[f.old.id].jobId,original.job.id);
  assert.equal(row.state.assetPreparationFailures[f.old.id].result,"approved-asset-present");
  assert.equal(get<any>("SELECT status FROM jobs WHERE id=?",original.job.id).status,"failed");
  assert.equal(calls.filter(c=>c.endsWith("/generate")).length,1);
});

for(const configured of [2,4,6]) for(const finalPass of [true,false]) test(`资产限次采纳：配置 ${configured} 张，第末张按用户规则批准，审核意见保留`,async()=>{
  const limit=Math.min(4,configured);
  const f=await fixture(),seal=newSeal(f),calls:string[]=[];
  updateDrama(f.drama.id,{enginePreferences:{...f.drama.enginePreferences,"kernel.engine.pipeline.image-attempt-limit":String(configured)}});
  mockAssetWorkflow(calls,finalPass?limit-1:limit);
  run("UPDATE episode_pipelines SET config_json=json_set(config_json,'$.autoReviewEnabled',json('true')) WHERE episode_id=?",f.episode.id);
  run("UPDATE episode_shot_pipelines SET config_json=json_set(config_json,'$.autoReviewEnabled',json('true')) WHERE episode_id=?",f.episode.id);
  for(let i=0;i<limit*6+4;i++)await step();
  assert.equal(calls.filter(c=>c.endsWith("/generate")).length,limit,toJson(calls));
  assert.equal(calls.filter(c=>c==="audit:image").length,limit-1);
  assert.equal(getAssetItem(seal.id)?.status,"approved");
  assert.equal(JSON.parse(getAssetItem(seal.id)!.specJson).assetReviewAcceptance.policy,"asset-bounded-acceptance-v1");
  assert.equal(JSON.parse(getAssetItem(seal.id)!.specJson).assetReviewAcceptance.review.status,"skipped","Final policy acceptance is not a fabricated QC pass");
  assert.equal(calls.filter(c=>c.endsWith("/design-brief")).length,limit);
  for(let i=0;i<3;i++)await step();
  assert.equal(calls.filter(c=>c.endsWith("/generate")).length,limit,"Repeated dispatch cannot spend an extra image");
});

test("首次图片形制驳回先修改并重审设定，再生成和审核；自动驳回来源可辨",async()=>{
  const f=await fixture(),seal=newSeal(f),calls:string[]=[];mockAssetWorkflow(calls,true);
  run("UPDATE episode_pipelines SET config_json=json_set(config_json,'$.autoReviewEnabled',json('true')) WHERE episode_id=?",f.episode.id);
  run("UPDATE episode_shot_pipelines SET config_json=json_set(config_json,'$.autoReviewEnabled',json('true')) WHERE episode_id=?",f.episode.id);
  for(let i=0;i<10;i++)await step();
  assert.equal(getAssetItem(seal.id)?.status,"approved");assert.equal(calls.filter(c=>c.endsWith("/generate")).length,2,toJson(calls));
  assert.equal(calls.filter(c=>c.endsWith("/design-brief")).length,2);
  const rejection=listRejections("asset-item",seal.id)[0]!;assert.equal(rejection.resolved,false);
  assert.equal(get<any>("SELECT actor FROM asset_events WHERE asset_id=? AND action='rejected'",rejection.assetId).actor,"episode-automation");
  const row=checkpoint(f.episode.id);assert.equal(row.state.retryAttempts[`prepare-assets:asset-image:${seal.id}`].attempts,1);
  assert.ok(row.state.assetImageReviews[seal.id].feedback.includes("原图证据"));
});

for(const approved of [true,false])test(`整镜实体否决时，暗格书架单独出场核验 ${approved?"通过":"驳回"}，不认证完整覆盖或绕过图片审核`,async()=>{
  const f=await fixture(),calls:string[]=[];
  const quote="苏靖走到书架前按下暗格机关，打开暗格并取出旧布。";
  updateShot(f.shot.id,{prompt:quote,specJson:toJson({firstFrame:quote,lastFrame:"暗格保持打开。"})});
  const shelf=newSeal(f,"暗格书架"),before=assetCoverageBasis(f.shot.id);mockAssetWorkflow(calls);
  await step();let row=checkpoint(f.episode.id);
  assert.equal(row.state.assetDiscovery.input.purpose,"mounted");
  assert.deepEqual(row.state.assetDiscovery.input.mountedTargetIds,[shelf.id]);
  const first=row.active_job_id;
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",toJson({kind:"text",text:toJson({decision:"covered",reason:"实际打开暗格的书架",
    entities:[{kind:"prop",name:"暗格书架",quote,visual:"书架中的暗格结构",reason:"打开并取物可见"}],corrections:[],bindings:[]})}),first);
  await step();row=checkpoint(f.episode.id);assert.notEqual(row.active_job_id,first);
  const auditId=row.active_job_id;
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",toJson({kind:"text",text:toJson({approved,
    reason:approved?"明确是触发并打开的原暗格书架":"无法确定是不是原书架，需要确认身份",
    checks:[{kind:"prop",name:"暗格书架",valid:approved,evidence:quote}]})}),auditId);
  for(let i=0;i<7;i++)await step();row=checkpoint(f.episode.id);
  assert.equal(getAssetItem(shelf.id)?.status,approved?"approved":"draft");
  assert.equal(assetCoverageBasis(f.shot.id),before);
  assert.equal(JSON.parse(row.error_json).code,"ASSET_DISCOVERY_DEPENDENCY_DECISION");
  assert.equal(row.state.recoveryIssues.original.status,"needs_decision");
  assert.equal(calls.filter(c=>c.endsWith("/generate")).length,approved?1:0);
  if(!approved)assert.equal(row.state.assetPreparationFailures[shelf.id].code,"ASSET_DISCOVERY_DECISION");
  assert.equal(all<any>("SELECT id FROM jobs WHERE target_id=? AND capability='text'",f.shot.id).length,2);
});

test("资产质量意见进入限次修正，其他资产继续，旧整镜实体决定保留",async()=>{
  const f=await fixture(),seal=newSeal(f),box=newSeal(f,"铜匣"),calls:string[]=[];mockAssetWorkflow(calls);
  run("UPDATE episode_pipelines SET config_json=json_set(config_json,'$.autoReviewEnabled',json('true')) WHERE episode_id=?",f.episode.id);
  run("UPDATE episode_shot_pipelines SET config_json=json_set(config_json,'$.autoReviewEnabled',json('true')) WHERE episode_id=?",f.episode.id);
  let images=0;adapter.run=async(_ctx,req)=>{
    const fail=(req.referenceImages?.length??0)>0 && ++images===1;
    return {ok:true,output:{kind:"text",text:toJson({...review(fail),findings:fail?[{...finding,repair:{action:"replan-shot",instruction:"须先确认该物件的剧情身份"}}]:[]})}};
  };
  for(let i=0;i<10;i++)await step();const row=checkpoint(f.episode.id);
  assert.equal(getAssetItem(seal.id)?.status,"approved");assert.equal(getAssetItem(box.id)?.status,"approved",toJson({state:row.state,calls}));
  assert.equal(row.state.recoveryIssues.original.status,"needs_decision");
  assert.equal(calls.filter(c=>c.includes(seal.id)&&c.endsWith("/generate")).length,2);
});

test("模糊质量驳回不会变成付费重画许可；版本更新和重复调度不重置预算",async()=>{
  const parsed={...review(true),status:"fail" as const,reviewContractVersion:"production-review-v1",findings:[{...finding,repair:{action:"review-evidence" as const,instruction:"需要先核对"}}]};
  assert.equal(repairableAssetImageReview("candidate",parsed).automatic,false);
  assert.equal(repairableAssetImageReview("candidate",{...parsed,findings:[]}).automatic,false);
  const f=await fixture(),seal=newSeal(f);approveAssetDesignBrief(seal.id,{prompt},{feedbackSignature:composeAssetDesignFeedback(seal.id).signature});
  for(let i=0;i<MAX_ASSET_GENERATIONS_PER_RUN;i++){
    const j=createJob({capability:"image",targetType:"asset-item",targetId:seal.id,profileId:"image-codex-local",request:{prompt,
      options:{pipelineOwner:{pipelineId:f.row.parent_pipeline_id,runId:f.row.run_id,shotNodeId:f.row.id}}}});assert.ok(j.ok);
    run("UPDATE jobs SET status='failed' WHERE id=?",j.job.id);
  }
  assert.equal(inspectAssetPreparationRecovery(f.episode.id)[0]!.plan,undefined);
  approveAssetDesignBrief(seal.id,{prompt:prompt+"托座形制继续锁定。"},{feedbackSignature:composeAssetDesignFeedback(seal.id).signature});
  assert.equal(inspectAssetPreparationRecovery(f.episode.id)[0]!.plan,undefined);
});

test("必需上游按真实依赖先行；依赖循环/缺失不会被跳过",async()=>{
  const f=await fixture(),seal=newSeal(f),base=newSeal(f,"门闩");
  assert.equal(addDependency({itemId:seal.id,dependsOnId:base.id}).ok,true);
  assert.deepEqual(assetPreparationOrder([getAssetItem(seal.id)!]).items.map(i=>i.id),[base.id,seal.id]);
  run("INSERT INTO asset_dependencies(id,item_id,depends_on_id,role,required,created_at) VALUES (?,?,?,?,1,?)",newId("dep"),base.id,seal.id,"reference",new Date().toISOString());
  assert.ok(assetPreparationOrder([getAssetItem(seal.id)!]).errors.some(e=>e.includes("循环")));
});

test("新挂载的旧草稿可发现；另一个资产的依赖循环不会堵住它",async()=>{
  const f=await fixture(),seal=newSeal(f),box=newSeal(f,"铜匣"),calls:string[]=[];
  run("UPDATE asset_items SET created_at='2020-01-01T00:00:00Z' WHERE id=?",box.id);
  run("INSERT INTO asset_dependencies(id,item_id,depends_on_id,role,required,created_at) VALUES (?,?,?,?,1,?)",newId("dep"),seal.id,seal.id,"reference",new Date().toISOString());
  assert.equal(inspectAssetPreparationRecovery(f.episode.id)[0]!.plan?.item.id,box.id);
  mockAssetWorkflow(calls);for(let i=0;i<7;i++)await step();
  assert.equal(getAssetItem(box.id)?.status,"approved");assert.equal(getAssetItem(seal.id)?.status,"draft");
  assert.equal(calls.filter(c=>c.endsWith("/generate")).length,1);
});

test("场景新资产也需独立实体核验，不能用新增挂载本身当身份批准",async()=>{
  const f=await fixture(),quote="苏靖在侯府书房内侧等待。",calls:string[]=[];
  updateShot(f.shot.id,{prompt:quote,specJson:toJson({firstFrame:quote,lastFrame:quote})});
  const room=createAssetItem({dramaId:f.drama.id,kind:"location",entityCode:"NEW_ROOM",entityName:"侯府书房",itemType:"location-master",title:"侯府书房"});
  addShotAssetRef({shotId:f.shot.id,itemId:room.id});mockAssetWorkflow(calls);
  await step();let row=checkpoint(f.episode.id);
  assert.deepEqual(row.state.assetDiscovery.input.mountedTargetIds,[room.id]);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",toJson({kind:"text",text:toJson({decision:"covered",reason:"明确本镜书房",
    entities:[{kind:"location",name:"侯府书房",quote,visual:"侯府内的书房",reason:"本镜明确命名"}],corrections:[],bindings:[]})}),row.active_job_id);
  await step();row=checkpoint(f.episode.id);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",toJson({kind:"text",text:toJson({approved:true,reason:"本镜原文明确命名",
    checks:[{kind:"location",name:"侯府书房",valid:true,evidence:quote}]})}),row.active_job_id);
  for(let i=0;i<7;i++)await step();
  assert.equal(getAssetItem(room.id)?.status,"approved",toJson({row:checkpoint(f.episode.id),calls}));
  assert.equal(calls.filter(c=>c.endsWith("/generate")).length,1);
  assert.equal(checkpoint(f.episode.id).state.recoveryIssues.original.status,"needs_decision");
});

test("同候选同理由的人工再次否决不能借旧自动驳回取得重画许可",async()=>{
  const f=await fixture(),seal=newSeal(f);
  addRejection({targetType:"asset-item",targetId:seal.id,reason:"形制不符",actor:"episode-automation"});
  assert.equal(hasUnreviewedHumanRejection(getAssetItem(seal.id)!),false);
  addRejection({targetType:"asset-item",targetId:seal.id,reason:"形制不符"});
  assert.equal(hasUnreviewedHumanRejection(getAssetItem(seal.id)!),true);
});

test("额度耗尽后的新人工候选只走审核，人工批准也记恢复，原实体门禁保持",async()=>{
  const f=await fixture(),seal=newSeal(f),calls:string[]=[];
  approveAssetDesignBrief(seal.id,{prompt},{feedbackSignature:composeAssetDesignFeedback(seal.id).signature});
  for(let i=0;i<MAX_ASSET_GENERATIONS_PER_RUN;i++){
    const job=createJob({capability:"image",targetType:"asset-item",targetId:seal.id,profileId:"image-codex-local",request:{prompt,
      options:{pipelineOwner:{pipelineId:f.row.parent_pipeline_id,runId:f.row.run_id,shotNodeId:f.row.id}}}});assert.ok(job.ok);
    run("UPDATE jobs SET status='failed' WHERE id=?",job.job.id);
  }
  const state={...f.row.state,assetPreparationFailures:{[seal.id]:{inputVersion:assetPreparationInputVersion(getAssetItem(seal.id)!),
    failedAt:"2020-01-01T00:00:00Z",code:"ASSET_IMAGE_BUDGET_EXHAUSTED",message:"原额度用完",jobId:null}}};
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?",toJson(state),f.row.id);
  const file=join(directory,"manual-new-candidate.png");copyFileSync(new URL("../../web/public/starforge-hero.png",import.meta.url),file);
  const image=createShotAsset({dramaId:f.drama.id,shotId:f.shot.id,kind:"image",mime:"image/png",path:file,bytes:10,sha256:"manual-new"});
  run("UPDATE assets SET shot_id=NULL,asset_item_id=? WHERE id=?",seal.id,image.id);
  assert.equal(inspectAssetPreparationRecovery(f.episode.id)[0]!.plan?.item.id,seal.id);
  mockAssetWorkflow(calls);for(let i=0;i<3;i++)await step();
  assert.equal(getAssetItem(seal.id)?.status,"approved");assert.equal(calls.filter(c=>c.endsWith("/generate")).length,0);
  assert.ok(checkpoint(f.episode.id).state.assetPreparationFailures[seal.id].recoveredAt);
  assert.equal(checkpoint(f.episode.id).state.recoveryIssues.original.status,"needs_decision");
  const box=newSeal(f,"铜匣");
  const boxImage=createShotAsset({dramaId:f.drama.id,shotId:f.shot.id,kind:"image",mime:"image/png",path:file,bytes:10,sha256:"manual-approved"});
  run("UPDATE assets SET shot_id=NULL,asset_item_id=? WHERE id=?",box.id,boxImage.id);
  const latest=checkpoint(f.episode.id);latest.state.assetPreparationFailures[box.id]={inputVersion:assetPreparationInputVersion(getAssetItem(box.id)!),
    failedAt:"2020-01-01T00:00:00Z",code:"ASSET_IMAGE_REVIEW_DECISION",message:"等待人工质量决定",jobId:null};
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?",toJson(latest.state),latest.id);
  approveAssetItem(box.id,boxImage.id);await step();
  assert.equal(checkpoint(f.episode.id).state.assetPreparationFailures[box.id].result,"approved-asset-present");
  assert.equal(checkpoint(f.episode.id).state.recoveryIssues.original.status,"needs_decision");
});

test("一个镜头唤醒父流水线后，另一镜已批准资产的恢复记录仍正确提交且不重复",async()=>{
  const f=await fixture(),seal=newSeal(f),calls:string[]=[];mockAssetWorkflow(calls);
  const second=createShot({episodeId:f.episode.id,code:"SH008",title:"另一独立镜",prompt:"铜匣置于桌案中央。"});
  const box=createAssetItem({dramaId:f.drama.id,kind:"prop",entityCode:"OTHER_BOX",entityName:"铜匣",itemType:"prop-master",title:"铜匣"});
  addShotAssetRef({shotId:second.id,itemId:box.id});
  const file=join(directory,"second-manual.png");copyFileSync(new URL("../../web/public/starforge-hero.png",import.meta.url),file);
  const image=createShotAsset({dramaId:f.drama.id,shotId:second.id,kind:"image",mime:"image/png",path:file,bytes:10,sha256:"second-manual"});
  run("UPDATE assets SET shot_id=NULL,asset_item_id=? WHERE id=?",box.id,image.id);
  const state={...f.row.state,assetPreparationFailures:{[box.id]:{inputVersion:assetPreparationInputVersion(getAssetItem(box.id)!),
    failedAt:"2020-01-01T00:00:00Z",code:"ASSET_IMAGE_REVIEW_DECISION",message:"另一镜人工质量决定",jobId:null}}};
  const id=newId("spipe");
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,episode_id,scope_shot_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,started_at,updated_at,finished_at)
    SELECT ?,parent_pipeline_id,episode_id,?,run_id,status,stage,config_json,?,NULL,progress,message,error_json,created_at,started_at,'2021-01-01T00:00:00Z',finished_at
    FROM episode_shot_pipelines WHERE id=?`,id,second.id,toJson(state),f.row.id);
  run("UPDATE episode_shot_pipelines SET updated_at='2020-01-01T00:00:00Z' WHERE id=?",f.row.id);
  approveAssetItem(box.id,image.id);await step();
  assert.ok(JSON.parse(get<any>("SELECT state_json FROM episode_shot_pipelines WHERE id=?",id).state_json).assetPreparationFailures[box.id].recoveredAt);
  await step();
  assert.equal(all<any>("SELECT id FROM automation_runtime_events WHERE target_id=? AND detail_json LIKE '%asset-preparation-recovered%'",box.id).length,1);
  assert.notEqual(getAssetItem(seal.id)?.status,"archived");
});

for(const status of ["paused","cancelled"] as const)test(`明确 ${status} 不因新增或批准资产自动唤醒`,async()=>{
  const f=await fixture();newSeal(f);run("UPDATE episode_pipelines SET status=? WHERE episode_id=?",status,f.episode.id);
  globalThis.fetch=async()=>{throw new Error("停止状态不得派发");};await step();
  assert.equal(get<any>("SELECT status FROM episode_pipelines WHERE episode_id=?",f.episode.id).status,status);
  assert.equal(checkpoint(f.episode.id).status,"attention");
});
