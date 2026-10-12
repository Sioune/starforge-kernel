import assert from "node:assert/strict";
import {test,after} from "node:test";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
const dir=mkdtempSync(join(tmpdir(),"starforge-checkpoint-message-"));process.env.KERNEL_DATA_DIR=dir;
const {db,get,all,run,toJson}=await import("../db.ts");
const {createDrama,createEpisode}=await import("../domain.ts");
const {createAssetItem}=await import("../assets/asset-items.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const {startEpisodePipeline,getPipelineExecutionSnapshot}=await import("./episode-pipeline.ts");
const {checkpointMessageInfo,checkpointMessagePage,independentAssetStatusMessage}=await import("./checkpoint-messages.ts");
const {planRecoveryIssue}=await import("./recovery-policy.ts");
const {api}=await import("../api.ts");
after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
function fixture(){
  const d=createDrama({title:"长记录实际诊断"}),e=createEpisode({dramaId:d.id,code:"E12",title:"七日封城"});
  const p=startEpisodePipeline(e.id,{executionMode:"end-to-end",autoReviewEnabled:false})!;
  const map=createAssetItem({dramaId:d.id,kind:"prop",entityCode:"MAP",entityName:"地下草图",itemType:"prop-master",title:"地下草图形制锚点"});
  const file=createAssetItem({dramaId:d.id,kind:"prop",entityCode:"FILE",entityName:"旧档",itemType:"prop-master",title:"旧档形制锚点"});
  const key="image:map",issue=planRecoveryIssue({key,runId:p.runId,inputVersion:"original",code:"CODEX_IMAGE_RECOVERY_PENDING",message:"旧等待回收"});
  const state={recoveryIssues:{[key]:issue},assetPreparationFailures:{[map.id]:{code:"CODEX_IMAGE_ORIGINAL_INTERRUPTED",message:"原线程已经中断",jobId:null,failedAt:new Date().toISOString(),recoveryKey:key},
    [file.id]:{code:"CODEX_IMAGE_FILE_MISSING",message:"连接失败没有图片",jobId:null,failedAt:new Date().toISOString()}}};
  const message="原身份对应未通过；"+"独立资产待处理：原结果未能回收；".repeat(9000);
  run("UPDATE episode_pipelines SET status='attention',stage='prepare-assets',message=?,error_json=?,state_json=? WHERE id=?",
    message,toJson({code:"ASSET_DISCOVERY_DECISION",message:"御案与王府长桌不能合并，请确认对应关系"}),toJson(state),p.id);
  return {e,p,map,file,state,message,row:get<any>("SELECT * FROM episode_pipelines WHERE id=?",p.id)!};
}
test("十三万字状态只发送当前摘要，分开指出三个真实卡点，旧等待不能伪装为自动恢复",()=>{
  const f=fixture(),before=get<any>("SELECT * FROM episode_pipelines WHERE id=?",f.p.id),jobs=all("SELECT * FROM jobs");
  const info=checkpointMessageInfo(f.row);assert(info.summary.length<260);assert(info.rawLength>130000);
  assert.equal(info.blockers.length,3);assert(info.blockers.every(b=>b.mode==="manual"));assert.equal(info.attention,true);
  assert.deepEqual(info.blockers.map(b=>b.actionLabel),["处理实体对应","核对原任务／上传候选","核对原任务／上传候选"]);
  const feed=getPipelineExecutionSnapshot(f.row.drama_id).pipelines.find(p=>p.id===f.p.id)!;
  assert(feed.message.length<600);assert(JSON.stringify(feed).length<6000);
  assert.equal(feed.messageInfo!.rawLength,info.rawLength);
  assert.deepEqual(get("SELECT * FROM episode_pipelines WHERE id=?",f.p.id),before);assert.deepEqual(all("SELECT * FROM jobs"),jobs);
});
test("原始记录只读分页可完整取出，切页版本变化和跨剧集访问不会读取错误检查点",async()=>{
  const f=fixture(),before=all("SELECT * FROM jobs");let text="",offset=0,version:string|undefined;
  do{const page=checkpointMessagePage(f.e.id,f.p.id,offset,version)!;assert(page.text.length<=2000);text+=page.text;version=page.version;
    if(page.nextOffset===null)break;offset=page.nextOffset;}while(true);
  assert(text.includes(f.message));assert.equal(text.length,checkpointMessageInfo(f.row).rawLength);
  const other=createEpisode({dramaId:f.row.drama_id??get<any>("SELECT drama_id FROM episodes WHERE id=?",f.e.id)!.drama_id,code:"E13",title:"另一集"});
  assert.equal((await api.request(`/episodes/${other.id}/pipeline/checkpoints/${f.p.id}/messages`)).status,404);
  assert.equal((await api.request(`/episodes/${f.e.id}/pipeline/checkpoints/${f.p.id}/messages?offset=-1`)).status,409);
  run("UPDATE episode_pipelines SET message='已有新进展' WHERE id=?",f.p.id);
  assert.equal((await api.request(`/episodes/${f.e.id}/pipeline/checkpoints/${f.p.id}/messages?offset=2000&version=${version}`)).status,409);
  assert.deepEqual(all("SELECT * FROM jobs"),before);
});

test("日常运行轮询按摘要读取，不带旧长记录与事件，不改变原诊断或任务",async()=>{
  const f=fixture(),before=get("SELECT * FROM episode_pipelines WHERE id=?",f.p.id),jobs=all("SELECT * FROM jobs");
  const response=await api.request("/runtime/automation?view=summary"),body=await response.json() as any;
  assert.equal(response.status,200);assert.deepEqual(body.recentEvents,[]);assert.deepEqual(body.shotCheckpoints,[]);assert.deepEqual(body.pipelines,[]);
  assert(!JSON.stringify(body).includes(f.message));
  assert.deepEqual(get("SELECT * FROM episode_pipelines WHERE id=?",f.p.id),before);assert.deepEqual(all("SELECT * FROM jobs"),jobs);
});
test("有真实退避且未用完三次恢复额度的资产明确显示自动恢复，耗尽后要求决定",()=>{
  const f=fixture(),key="retry:file";
  const issue=planRecoveryIssue({key,runId:f.p.runId,inputVersion:"original",code:"HTTP_503",message:"服务暂时不可用"});
  const state={...f.state,recoveryIssues:{[key]:issue},assetPreparationFailures:{[f.file.id]:{code:"HTTP_503",message:"服务暂时不可用",jobId:null,failedAt:new Date().toISOString(),recoveryKey:key}}};
  const row={...f.row,state_json:toJson(state)};
  assert.equal(checkpointMessageInfo(row).blockers[1].mode,"automatic");
  issue.status="needs_decision";issue.attempts.technical=3;issue.nextCheckAt=undefined;row.state_json=toJson(state);
  assert.equal(checkpointMessageInfo(row).blockers[1].mode,"manual");
});

test("旧检查点只有错误代码而没有原因也能读取，不捏造原因或改变原生产授权",()=>{
  const f=fixture();run("UPDATE episode_pipelines SET error_json=? WHERE id=?",toJson({code:"KEYFRAME_ASSET_COVERAGE_BLOCKED"}),f.p.id);
  const before=get("SELECT * FROM episode_pipelines WHERE id=?",f.p.id);
  const entry=getPipelineExecutionSnapshot().pipelines.find(p=>p.id===f.p.id)!;
  assert(entry.messageInfo!.summary.includes("原记录没有附具体原因"));
  assert.deepEqual(get("SELECT * FROM episode_pipelines WHERE id=?",f.p.id),before);
});
test("单条错误本身过长时仍保持有界当前原因，不整段带入状态",()=>{
  const message=independentAssetStatusMessage("原身份待决定；".repeat(30000),"地下草图","原结果未回收；".repeat(30000));
  assert(message.length<=600);assert(message.startsWith("原卡点：原身份待决定"));assert(message.includes("地下草图"));
});
