import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { all, fromJson } from "../db.ts";
import { assetBriefFeedbackIssue, assetPreparationWorkflow, composeAssetDesignFeedback, getAssetItem,
  listAssetsByItem, listDependencies, listRejections, type AssetItem } from "../assets/asset-items.ts";
import type { AutoReviewResult } from "../workflow/auto-review.ts";
import { REVIEW_CONTRACT_VERSION } from "../workflow/review-rules.ts";
import { structuredRepairContext } from "../workflow/review-repair.ts";
import { imageAttemptLimitForDrama } from "./image-attempt-limit.ts";
import { CONTINUOUS_REPAIR_ATTEMPT_LIMIT, continuousRepairEnabled } from "../shared/continuous-repair.ts";

/** Original plus at most three regenerations; changed input never refills the allowance. */
export const MAX_ASSET_GENERATIONS_PER_RUN = 4;
export const ASSET_FINAL_ACCEPTANCE_POLICY = "asset-bounded-acceptance-v1";
/** An original plus at most three regenerations; smaller explicitly set budgets still apply. */
export function assetImageAttemptLimit(dramaId: string | null | undefined): number {
  if (continuousRepairEnabled()) return CONTINUOUS_REPAIR_ATTEMPT_LIMIT;
  return Math.min(MAX_ASSET_GENERATIONS_PER_RUN, imageAttemptLimitForDrama(dramaId));
}
export function assetGenerationJobs(itemId: string, pipelineId: string, runId: string) {
  return all<{ id: string; status: string; created_at: string; error_json: string | null }>(`SELECT id,status,created_at,error_json FROM jobs
    WHERE target_type='asset-item' AND target_id=? AND capability='image'
    AND json_extract(input_json,'$.options.pipelineOwner.pipelineId')=?
    AND json_extract(input_json,'$.options.pipelineOwner.runId')=? ORDER BY created_at DESC,rowid DESC`, itemId,pipelineId,runId);
}

/** Semantic change, including feedback/candidates/dependencies, rather than an updated_at heartbeat. */
export function assetPreparationInputVersion(item: AssetItem): string {
  const spec = fromJson<Record<string, unknown>>(item.specJson, {});
  return createHash("sha256").update(JSON.stringify({ prompt:item.prompt, negativePrompt:item.negativePrompt,
    brief:spec.aiDesignBrief, feedback:composeAssetDesignFeedback(item.id).signature,
    workflow:assetPreparationWorkflow(item), status:item.status, approved:item.approvedAssetId,
    candidates:listAssetsByItem(item.id).map(a=>[a.id,a.sha256,a.path,existsSync(a.path)]),
    dependencies:listDependencies(item.id).filter(d=>d.required).map(d=> {
      const upstream=getAssetItem(d.dependsOnId);
      return [d.dependsOnId,upstream?.status,upstream?.approvedAssetId];
    }),
  })).digest("hex");
}

export function acceptedBriefAfter(item: AssetItem, failedAt: string): boolean {
  const workflow=assetPreparationWorkflow(item), spec=fromJson<Record<string, unknown>>(item.specJson,{});
  return workflow?.status==="brief-approved" && Date.parse(workflow.approvedAt??"")>Date.parse(failedAt)
    && !assetBriefFeedbackIssue(item.id,spec.aiDesignFeedbackSignature)
    && typeof spec.aiDesignBrief==="object" && Boolean(item.prompt.trim());
}

/** A newly arrived real candidate permits reinspection, never approval or a new paid call. */
export function freshAssetCandidateAfter(item:AssetItem,failedAt:string):boolean {
  const rejected=new Set(listRejections("asset-item",item.id).filter(r=>!r.resolved).map(r=>r.assetId));
  const withdrawn=new Set(all<{asset_id:string}>("SELECT asset_id FROM asset_events WHERE item_id=? AND action='unapproved'",item.id).map(e=>e.asset_id));
  return listAssetsByItem(item.id).some(a=>a.kind==="image" && Date.parse(a.createdAt)>Date.parse(failedAt)
    && existsSync(a.path) && !rejected.has(a.id) && !withdrawn.has(a.id));
}

export function repairableAssetImageReview(assetId: string, review: AutoReviewResult): { automatic: boolean; feedback: string } {
  const findings=review.findings?.filter(f=>f.severity==="error")??[];
  const automatic=review.status==="fail" && review.reviewContractVersion===REVIEW_CONTRACT_VERSION
    && findings.length>0 && findings.every(f=>f.applicability==="applicable" && f.repair.action==="correct-asset"
      && Boolean(f.repair.instruction.trim()) && Boolean(f.expected.trim()) && f.evidence.length>0);
  return { automatic, feedback:automatic ? structuredRepairContext({sourceAssetId:assetId,contractVersion:REVIEW_CONTRACT_VERSION,findings})
    : [review.feedback,...review.issues].filter(Boolean).join("；") || "审核没有可执行的形制修复证据，需要人工质量判断" };
}

/** Required upstream nodes first. A cycle, archived/deleted/cross-drama node is never skipped. */
export function assetPreparationOrder(roots: AssetItem[]): { items: AssetItem[]; errors: string[] } {
  const result:AssetItem[]=[], visiting=new Set<string>(), visited=new Set<string>(), errors:string[]=[];
  const visit=(item:AssetItem,dramaId:string|null)=> {
    if(visiting.has(item.id)){errors.push(`资产依赖存在循环：${item.title}`);return;}
    if(visited.has(item.id))return;
    if(item.status==="archived" || (item.dramaId && item.dramaId!==dramaId)){errors.push(`资产已作废或跨剧：${item.title}`);return;}
    visiting.add(item.id);
    for(const d of listDependencies(item.id).filter(d=>d.required)) {
      const upstream=getAssetItem(d.dependsOnId);
      if(!upstream)errors.push(`「${item.title}」必需上游不存在：${d.dependsOnId}`);
      else visit(upstream,dramaId);
    }
    visiting.delete(item.id);visited.add(item.id);result.push(item);
  };
  for(const item of roots)visit(item,item.dramaId);
  return {items:result,errors};
}

export function hasUnreviewedHumanRejection(item: AssetItem): boolean {
  const rejections=listRejections("asset-item",item.id).filter(r=>!r.resolved);
  // A fresh explicitly approved brief acknowledges the current feedback, but never approves its image.
  if(!rejections.length || acceptedBriefAfter(item,rejections.at(0)!.createdAt))return false;
  return rejections.some(r=>!all<{actor:string}>(`SELECT actor FROM asset_events WHERE item_id=? AND action='rejected'
    AND json_extract(detail_json,'$.rejectionId')=?`,item.id,r.id).some(e=>e.actor==="episode-automation"));
}
