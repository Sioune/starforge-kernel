import { db, fromJson, get, nowIso, projectAssetDir, run, toJson } from "../db.ts";
import { probeOriginalCodexThread, type OriginalThreadEvidence } from "../providers/codex-thread-read.ts";
import type { AdapterContext, ProviderProfile } from "../providers/types.ts";
import type { KeyframeRound } from "./keyframe-round.ts";

type Row = {id:string;parent_pipeline_id:string;episode_id:string;scope_shot_id:string;run_id:string;status:string;stage:string;active_job_id:string|null;state_json:string;updated_at:string};
type Job = {id:string;status:string;attempt:number;capability:string;target_type:string;target_id:string;drama_id:string;input_json:string;output_json:string|null;profile_snapshot_json:string;remote_task_id:string|null};
type Receipt = {job_id:string;attempt:number;thread_id:string|null;tool_started:number;tool_completed:number;turn_completed:number;turn_status:string|null;blocked_reason:string|null;output_json:string|null;requested_model:string|null};
type State = {keyframeRounds?:Record<string,KeyframeRound[]>;manualShotHold?:unknown;episodeCancellation?:unknown;activeAction?:string;activeTargetId?:string;[key:string]:unknown};
const hasLease=(jobId:string)=>Boolean(get("SELECT name FROM sqlite_master WHERE type='table' AND name='provider_account_leases'")
  && get("SELECT id FROM provider_account_leases WHERE task_id=?",jobId));

/** Explicitly reconcile one original image request, after a fresh full-thread proof.
 * No image is submitted here; the original ledger and receipt remain intact. */
export async function reconcileUnsubmittedImageAttempt(episodeId:string,shotId:string,jobId:string,
  checkpoint:{runId:string;checkpointId:string;checkpointUpdatedAt:string},
  probe:(ctx:AdapterContext,id:string)=>Promise<OriginalThreadEvidence|null>=probeOriginalCodexThread) {
  const row=get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=? AND episode_id=? AND scope_shot_id=?",checkpoint.checkpointId,episodeId,shotId);
  const parent=row&&get<{id:string;run_id:string;status:string;state_json:string}>("SELECT id,run_id,status,state_json FROM episode_pipelines WHERE id=?",row.parent_pipeline_id);
  const job=get<Job>("SELECT * FROM jobs WHERE id=?",jobId),receipts=get<{n:number}>("SELECT COUNT(*) n FROM codex_image_receipts WHERE job_id=?",jobId)?.n;
  const receipt=get<Receipt>("SELECT * FROM codex_image_receipts WHERE job_id=? AND attempt=?",jobId,job?.attempt??0);
  const state=fromJson<State>(row?.state_json,{}),parentState=fromJson<State>(parent?.state_json,{}),round=state.keyframeRounds?.[shotId]?.at(-1);
  const entry=round?.generations.find(g=>g.jobId===jobId),request=fromJson<{options?:{pipelineOwner?:{pipelineId?:string;runId?:string;shotNodeId?:string};keyframeSourceSignature?:string}}>(job?.input_json,{});
  const owner=request.options?.pipelineOwner,profile=fromJson<ProviderProfile|null>(job?.profile_snapshot_json,null);
  const activeAllowed=!row?.active_job_id || row.active_job_id===jobId;
  if(!row || !parent || row.status!=="attention" || row.stage!=="generate-keyframes" || row.run_id!==checkpoint.runId
    || row.updated_at!==checkpoint.checkpointUpdatedAt || parent.run_id!==row.run_id || !["running","attention"].includes(parent.status)
    || state.manualShotHold || state.episodeCancellation || parentState.manualShotHold || parentState.episodeCancellation || !activeAllowed
    || !job || job.status!=="failed" || job.capability!=="image" || job.target_type!=="shot" || job.target_id!==shotId || job.remote_task_id
    || job.output_json && !["null","{}",""].includes(job.output_json) || profile?.adapter!=="codex-image-agent"
    || owner?.pipelineId!==parent.id || owner.runId!==row.run_id || owner.shotNodeId!==row.id || !entry || entry.assetId || entry.qc
    || entry.inputSignature!==request.options?.keyframeSourceSignature || receipts!==1 || !receipt || receipt.attempt!==job.attempt
    || !receipt.thread_id || !["failed","interrupted"].includes(receipt.turn_status??"") || receipt.tool_started || receipt.tool_completed
    || receipt.turn_completed || receipt.blocked_reason || receipt.output_json
    || get("SELECT id FROM assets WHERE job_id=? LIMIT 1",job.id) || hasLease(job.id))
    throw Object.assign(new Error("原任务或检查点不能证明未生图，未修改记录"),{code:"UNSUBMITTED_IMAGE_UNPROVEN"});
  if(entry.unsubmittedProof)return {already:true,checkpointUpdatedAt:row.updated_at};
  const ctx:AdapterContext={profile,jobId:job.id,jobAttempt:job.attempt,dataDir:projectAssetDir(job.drama_id),signal:new AbortController().signal,
    fetch:async()=>{throw new Error("thread proof cannot submit image")},log:()=>{}};
  const evidence=await probe(ctx,receipt.thread_id);
  if(!evidence || evidence.threadId!==receipt.thread_id || !["failed","interrupted"].includes(evidence.status)
    || evidence.toolStarted!==false || evidence.imageToolCompleted!==false || evidence.blockedReason
    || evidence.model && receipt.requested_model && evidence.model!==receipt.requested_model)
    throw Object.assign(new Error("原线程未能完整证明没有图像工具调用，未修改记录"),{code:"UNSUBMITTED_IMAGE_UNPROVEN"});
  const at=nowIso();db.exec("SAVEPOINT unsubmitted_image_reconcile");
  try{
    const fresh=get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?",row.id),freshJob=get<Job>("SELECT * FROM jobs WHERE id=?",job.id);
    const freshParent=get<{id:string;run_id:string;status:string;state_json:string}>("SELECT id,run_id,status,state_json FROM episode_pipelines WHERE id=?",parent.id);
    const freshReceipt=get<Receipt>("SELECT * FROM codex_image_receipts WHERE job_id=? AND attempt=?",job.id,job.attempt);
    if(!fresh || fresh.state_json!==row.state_json || fresh.updated_at!==row.updated_at || fresh.status!==row.status
      || fresh.active_job_id!==row.active_job_id || !freshParent || toJson(freshParent)!==toJson(parent)
      || !freshJob || toJson(freshJob)!==toJson(job) || !freshReceipt || toJson(freshReceipt)!==toJson(receipt)
      || get("SELECT id FROM assets WHERE job_id=? LIMIT 1",job.id) || hasLease(job.id))
      throw Object.assign(new Error("核对期间任务已变化，请重新读取"),{code:"UNSUBMITTED_IMAGE_CHANGED"});
    entry.unsubmittedProof={threadId:receipt.thread_id,verifiedAt:at};
    if(row.active_job_id===job.id){delete state.activeAction;delete state.activeTargetId;}
    const changed=run("UPDATE episode_shot_pipelines SET state_json=?,active_job_id=?,updated_at=? WHERE id=? AND state_json=? AND updated_at=? AND status='attention'",
      toJson(state),row.active_job_id===job.id?null:row.active_job_id,at,row.id,row.state_json,row.updated_at);
    if(Number(changed.changes)!==1)throw Object.assign(new Error("检查点已变化"),{code:"UNSUBMITTED_IMAGE_CHANGED"});
    db.exec("RELEASE unsubmitted_image_reconcile");return {already:false,checkpointUpdatedAt:at};
  }catch(error){db.exec("ROLLBACK TO unsubmitted_image_reconcile; RELEASE unsubmitted_image_reconcile");throw error;}
}
