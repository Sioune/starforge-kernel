import {createHash} from "node:crypto";
import {fromJson,get} from "../db.ts";
import {getAssetItem} from "../assets/asset-items.ts";
import {getShot,getEpisode,selectedAssets} from "../domain.ts";
import {getKeyframeImageQc} from "../shots/keyframe-image-qc.ts";
import type {RecoveryIssue} from "./recovery-policy.ts";
import {currentHumanEntityDecisions} from "../assets/human-entity-decisions.ts";

export type CheckpointMessageInfo={summary:string;rawLength:number;detailsUrl:string;attention:boolean;fingerprint:string;
  blockers:Array<{key:string;label:string;message:string;mode:"manual"|"automatic";actionLabel:string;href:string;jobId?:string;attempts?:number}>};
type ErrorInfo={code:string;message:string};
type State={independentAssetPreparation?:{suspended:{error:ErrorInfo;activeJobId?:string|null}};recoveryIssues?:Record<string,RecoveryIssue>;
  humanIdentityPending?:{receiptId:string};
  manualShotHold?:unknown;
  assetPreparationFailures?:Record<string,{code:string;message:string;jobId:string|null;recoveryKey?:string;recoveredAt?:string;failedAt:string;retryable?:boolean}>};
type Row={id:string;episode_id:string;scope_shot_id?:string|null;run_id:string;status:string;stage?:string;message:string;error_json:string|null;state_json:string;active_job_id?:string|null};
export const shortMessage=(text:string,max=220)=>{
  const value=String(text??"").trim();return value.length>max?Array.from(value.slice(0,max*2)).slice(0,max-1).join("")+"…":value;
};
const fullMessage=(row:Row)=>{
  const error=fromJson<ErrorInfo|null>(row.error_json,null);
  return error?.message&&row.message!==error.message?`当前原因：${error.message}\n\n原始运行记录：\n${row.message}`:row.message;
};
export function checkpointMessageInfo(row:Row):CheckpointMessageInfo{
  const state=fromJson<State>(row.state_json,{})??{};
  const rawError=state.independentAssetPreparation?.suspended?.error??fromJson<ErrorInfo|null>(row.error_json,null);
  const error=rawError?{code:String(rawError.code??"CHECKPOINT_BLOCKED"),
    message:typeof rawError.message==="string"&&rawError.message.trim()?rawError.message:"原记录没有附具体原因，请查看当前检查点。"}:null;
  const href=row.scope_shot_id?`#/shot/${row.scope_shot_id}`:`#/episode/${row.episode_id}`;
  const blockers:CheckpointMessageInfo["blockers"]=[];
  const eligible=["running","attention"].includes(row.status);
  const gateImage=row.status==="paused"&&row.stage==="keyframe-review"&&!state.manualShotHold&&row.scope_shot_id
    ?selectedAssets(row.scope_shot_id,"image"):undefined;
  // Most gate selections already passed. Avoid rebuilding their full continuity
  // contexts on every task-center poll; only a stored failure can need this card.
  const storedFailure=gateImage&&get("SELECT asset_id FROM keyframe_image_qc WHERE asset_id=? AND status IN ('failed','error')",gateImage.id);
  const gateQc=storedFailure?getKeyframeImageQc(gateImage!.id):null;
  const gateFailure=gateQc&&!gateQc.manualReview?.valid&&(gateQc.status==="failed"
    ||gateQc.status==="error"&&gateQc.error?.retryable===false);
  if(gateFailure)blockers.push({key:`keyframe-quality:${gateImage!.id}`,label:"前镜关键帧需要处理",
    message:shortMessage(gateQc.report?.summary??gateQc.error?.message??"当前优选图核验未通过，请处理候选图。"),
    mode:"manual",actionLabel:"处理关键帧",href});
  const receipt=eligible&&row.scope_shot_id&&state.humanIdentityPending?currentHumanEntityDecisions(row.scope_shot_id):undefined;
  const savedIdentity=Boolean(receipt&&receipt.id===state.humanIdentityPending?.receiptId&&receipt.runId===row.run_id
    &&receipt.checkpointId===row.id&&receipt.auditJobId===(state.independentAssetPreparation?.suspended.activeJobId??row.active_job_id)
    &&error?.code==="ASSET_DISCOVERY_DECISION");
  if(error&&eligible){
    const identity=error.code==="ASSET_DISCOVERY_DECISION",source=error.code==="ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED";
    blockers.push(savedIdentity?{key:`identity-saved:${receipt!.id}`,label:"身份选择已保存",message:"等待原检查点收尾后自动复核，无需再次提交。",
      mode:"automatic",actionLabel:"查看复核进展",href}:{key:`checkpoint:${error.code}`,label:identity?"资产对应关系待确认":source?"资产来源修复未通过":"当前节点需要处理",
      message:shortMessage(error.message.replace(/\bconfirmed\b/g,"确认剧情")),mode:"manual",actionLabel:identity?"处理实体对应":source?"核对分镜来源":"查看当前卡点",href});
  }
  const failures=Object.entries(state.assetPreparationFailures??{});
  const dramaId=failures.length?getEpisode(row.episode_id)?.dramaId:undefined;
  for(const[id,failure]of failures){
    if(failure.recoveredAt)continue;
    const item=getAssetItem(id);if(!item||item.dramaId!==dramaId)continue;
    const code=String(failure.code??"ASSET_RECOVERY_UNKNOWN");
    const issue=failure.recoveryKey?state.recoveryIssues?.[failure.recoveryKey]:undefined;
    const automatic=eligible&&failure.retryable!==false&&issue?.runId===row.run_id&&issue.code===code&&issue.category==="technical"
      &&["retry_at","waiting_provider"].includes(issue.status)&&(issue.attempts?.technical??3)<3&&Boolean(issue.nextCheckAt);
    const original=code.startsWith("CODEX_IMAGE_ORIGINAL_")||code==="CODEX_IMAGE_FILE_MISSING";
    const reason=code==="CODEX_IMAGE_ORIGINAL_INTERRUPTED"?"原生成线程已中断，需核对原产物或上传已有文件。"
      :code==="CODEX_IMAGE_FILE_MISSING"?"原图像任务没有有效产物，需核对原任务或提供新候选。":shortMessage(failure.message||"原资产尚未恢复，请核对当前资产。",180);
    blockers.push({key:`asset:${id}:${code}`,label:item.title,message:reason,mode:automatic?"automatic":"manual",
      actionLabel:automatic?"查看恢复进展":original?"核对原任务／上传候选":"检查资产",href:`#/asset/${id}`,
      ...(failure.jobId?{jobId:failure.jobId}:{}),...(issue?.code===code?{attempts:issue.attempts?.technical}: {})});
  }
  const assetManual=blockers.filter(b=>b.key.startsWith("asset:")&&b.mode==="manual").length;
  const primary=gateFailure?`优选图核验未通过：${blockers[0].message}`:savedIdentity?"身份选择已保存，等待自动复核；无需重复处理。":error?.code==="ASSET_DISCOVERY_DECISION"?"需确认本镜原文与资产的对应关系。"
    :error?.code==="ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED"?"资产来源报告已修复三次，仍未通过核验，请核对分镜来源。"
    :error?shortMessage(error.message,200):shortMessage(row.message,220);
  const summary=shortMessage(primary+(assetManual?`另有 ${assetManual} 项独立资产需要处理。`:""),260);
  return {summary,rawLength:fullMessage(row).length,detailsUrl:`/api/episodes/${row.episode_id}/pipeline/checkpoints/${row.id}/messages`,
    attention:(eligible||Boolean(gateFailure))&&blockers.some(b=>b.mode==="manual"),
    fingerprint:createHash("sha256").update(JSON.stringify([row.run_id,state.independentAssetPreparation?.suspended.activeJobId??row.active_job_id,
      blockers.map(b=>[b.key,b.message,b.mode,b.jobId])])).digest("hex"),blockers};
}

export function checkpointMessageFields(row:Row){
  const messageInfo=checkpointMessageInfo(row);
  return {message:row.message.length>600?messageInfo.summary:row.message,messageInfo};
}

/** Preserve the original data. Full text is fetched explicitly in bounded pages,
 * never appended to another status or copied into every feed response. */
export function checkpointMessagePage(episodeId:string,checkpointId:string,offset=0,version?:string){
  const parent=get<Row>("SELECT * FROM episode_pipelines WHERE episode_id=?",episodeId);if(!parent)return null;
  if(checkpointId!==parent.id&&!get("SELECT name FROM sqlite_master WHERE type='table' AND name='episode_shot_pipelines'"))return null;
  const row=checkpointId===parent.id?parent:get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=? AND episode_id=? AND run_id=? AND parent_pipeline_id=?",
    checkpointId,episodeId,parent.run_id,parent.id);if(!row)return null;
  if(checkpointId!==parent.id&&(!row.scope_shot_id||getShot(row.scope_shot_id)?.episodeId!==episodeId))return null;
  if(!Number.isSafeInteger(offset)||offset<0)throw Object.assign(new Error("记录位置无效"),{code:"CHECKPOINT_MESSAGE_OFFSET"});
  const text=fullMessage(row),current=createHash("sha256").update(text).digest("hex");
  if(version&&version!==current)throw Object.assign(new Error("该节点已有新进展，请重新查看原始记录"),{code:"CHECKPOINT_MESSAGE_CHANGED"});
  const end=Math.min(text.length,offset+2000);
  return {id:row.id,runId:row.run_id,version:current,offset,text:text.slice(offset,end),totalChars:text.length,nextOffset:end<text.length?end:null};
}

export function independentAssetStatusMessage(primary:string,label:string,result:string){
  return shortMessage(`原卡点：${shortMessage(primary,280)}；独立资产「${label}」：${shortMessage(result,240)}`,600);
}
