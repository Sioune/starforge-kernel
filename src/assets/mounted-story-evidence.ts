import { createHash } from "node:crypto";
import { all, fromJson, get, requestMemo, withReadContext } from "../db.ts";
import { getEpisode, getShot, updateShot } from "../domain.ts";
import { readAssetContinuity } from "./continuity-contract.ts";
import { confirmedAssetStory } from "./scene-asset-binding.ts";
import { mountedEvidenceAuditReceiptMatches, parseMountedEvidenceAudit } from "./mounted-evidence-audit.ts";
import { assetDiscoveryInput, assetDiscoveryReceiptInput, parseAssetDiscovery, type AssetDiscoveryInput, type AssetDiscoveryReport } from "./runtime-asset-discovery.ts";
import { assetOutputBaseRequest } from "./asset-discovery-output-repair.ts";
import { currentHumanEntityDecisions } from "./human-entity-decisions.ts";
import type { WorkerRequest } from "../providers/types.ts";
import { sceneAssetContext, sceneBindingDependencies, sceneVisibleQuote, type SceneAssetContext } from "./scene-asset-binding.ts";

type Approval = { signature: string; input: AssetDiscoveryInput; proposal: AssetDiscoveryReport; auditJobId: string };

function shotApprovals(specJson: string): Approval[] {
  const spec=fromJson<{mountedStoryEvidence?:Approval;mountedStoryEvidenceBranches?:Approval[]}>(specJson,{});
  const candidates=[...(spec.mountedStoryEvidence?[spec.mountedStoryEvidence]:[]),
    ...(Array.isArray(spec.mountedStoryEvidenceBranches)?spec.mountedStoryEvidenceBranches.slice(0,30):[])];
  return candidates.filter((a,i)=>a && typeof a.auditJobId==="string" && candidates.findIndex(b=>b?.auditJobId===a.auditJobId)===i);
}

export type MountedStoryHistory = { version: 1; shotId: string; episodeId: string; signature: string;
  steps: Array<{ shotId: string; relation: "continuous" | "same-location"; confirmed: string;
    mounted: SceneAssetContext["candidates"];
    proofs: Array<{ itemId: string; name: string; auditJobId: string; quote: string; evidence: string }> }> };

/** A prop can remain in a scene without being operated on or mounted in every
 * intervening shot. Carry only a still-valid independently audited introduction,
 * through at most eight consecutive same-episode scene links. This is source
 * context for another audit, never permission to mount or approve an identity. */
export function mountedStoryHistory(shotId: string): MountedStoryHistory | undefined {
  return withReadContext(() => requestMemo(`mounted-story-history:${shotId}`, () => {
    const shot = getShot(shotId), adjacent = sceneAssetContext(shotId);
    if (!shot || !adjacent) return;
    const props = all<{ itemId: string; name: string }>(`SELECT i.id itemId,i.entity_name name FROM shot_asset_refs r
      JOIN asset_items i ON i.id=r.item_id JOIN episodes e ON e.id=? WHERE r.shot_id=? AND i.drama_id=e.drama_id
      AND i.kind='prop' AND i.item_type='prop-master' AND i.status!='archived' ORDER BY i.id`, shot.episodeId, shotId)
      .filter(item => !adjacent.candidates.some(candidate => candidate.itemId === item.itemId));
    if (!props.length) return;
    const remaining = new Set(props.map(item => item.itemId)), steps: MountedStoryHistory["steps"] = [];
    let cursor = shotId;
    for (let depth = 0; depth < 8 && remaining.size; depth++) {
      const link = sceneAssetContext(cursor), previous = link && getShot(link.previousShotId);
      if (!link || !previous || previous.episodeId !== shot.episodeId) break;
      const proofs: MountedStoryHistory["steps"][number]["proofs"] = [];
      for(const approval of shotApprovals(previous.specJson)) if (depth > 0 && approval.signature === sourceSignature(previous.id)) {
        try {
          const approved = approvedItemIds(previous.id, approval);
          const output = get<{ output_json: string }>("SELECT output_json FROM jobs WHERE id=?", approval.auditJobId);
          const audit = parseMountedEvidenceAudit(fromJson<{ text: string }>(output!.output_json, { text: "" }).text,
            approval.input, approval.proposal);
          for (const prop of props) {
            const entity = approval.proposal.entities.find(entity => entity.kind === "prop" && entity.name === prop.name);
            const check = audit.checks.find(check => check.kind === "prop" && check.name === prop.name && check.valid);
            if (!remaining.has(prop.itemId) || !approved.has(prop.itemId) || !entity || !check
              || !link.candidates.some(item => item.itemId === prop.itemId && item.name === prop.name)
              || !sceneVisibleQuote(link.previous, entity.quote)) continue;
            proofs.push({ ...prop, auditJobId: approval.auditJobId, quote: entity.quote, evidence: check.evidence });
            remaining.delete(prop.itemId);
          }
        } catch { /* Changed/foreign/negative receipts cannot supply identity evidence. */ }
      }
      steps.push({ shotId: previous.id, relation: link.relation, confirmed: link.previous, mounted: link.candidates, proofs });
      cursor = previous.id;
    }
    if (!steps.some(step => step.proofs.length)) return;
    while (!steps.at(-1)?.proofs.length) steps.pop();
    const source = { version: 1 as const, shotId, episodeId: shot.episodeId, steps };
    return { ...source, signature: createHash("sha256").update(JSON.stringify(source)).digest("hex") };
  }));
}

/** Identity and confirmed story, not draft/approved progress or derived prompts.
 * Approval of a prepared image must not invalidate its already verified use. */
function sourceSignature(shotId: string): string {
  const shot = getShot(shotId);
  return createHash("sha256").update(JSON.stringify({ episodeId: shot?.episodeId,
    dramaId: shot ? getEpisode(shot.episodeId)?.dramaId : null, confirmed: shot ? confirmedAssetStory(shot) : null,
    mounted: all<{ id: string; drama_id: string; kind: string; entity_name: string; item_type: string; status: string; spec_json: string }>(
      `SELECT i.id,i.drama_id,i.kind,i.entity_name,i.item_type,i.status,i.spec_json FROM shot_asset_refs r
       JOIN asset_items i ON i.id=r.item_id WHERE r.shot_id=? ORDER BY i.id,r.role`, shotId)
      .map(({ spec_json, status, ...item }) => ({ ...item, archived: status === "archived", continuity: readAssetContinuity(spec_json) })),
  })).digest("hex");
}

function approvedItemIds(shotId: string, approval: Approval): Set<string> {
  const job = get<{ capability: string; target_type: string; target_id: string; status: string; input_json: string; output_json: string }>(
    "SELECT capability,target_type,target_id,status,input_json,output_json FROM jobs WHERE id=?", approval.auditJobId);
  const request = fromJson<WorkerRequest>(job?.input_json ?? "{}", { prompt: "" });
  const output = fromJson<{ kind?: string; text?: string }>(job?.output_json ?? "{}", {});
  if (!job || job.capability !== "text" || job.target_type !== "shot" || job.target_id !== shotId || job.status !== "succeeded"
    || !mountedEvidenceAuditReceiptMatches(request, approval.input, approval.proposal)
    || output.kind !== "text" || !parseMountedEvidenceAudit(output.text ?? "", approval.input, approval.proposal).approved)
    throw new Error("本镜实体出场没有匹配的独立成功核验回执");
  if (Number(request.options?.mountedEvidenceAuditVersion) >= 3 && approval.input.scene
    && sceneAssetContext(shotId)?.signature !== approval.input.scene.signature)
    throw new Error("邻镜确认剧情或实际挂载已变化，旧跨镜出场核验不得继续使用");
  if (Number(request.options?.mountedEvidenceAuditVersion) >= 4
    && mountedStoryHistory(shotId)?.signature !== approval.input.mountedHistory?.signature)
    throw new Error("同场景前序证据已变化，旧出场核验不得继续使用");
  if (request.options?.mountedEvidenceAuditVersion === 5
    && JSON.stringify(currentHumanEntityDecisions(shotId)) !== JSON.stringify(approval.input.humanIdentity))
    throw new Error("本镜身份决定已变化，旧出场核验不得继续使用");
  return new Set(approval.proposal.entities.filter(entity => entity.kind === "prop")
    .flatMap(entity => approval.input.mounted?.filter(item => item.kind === entity.kind && item.name === entity.name)
      .map(item => item.itemId) ?? []));
}

/** A scoped introduction proof only. Never a global alias, image QC pass or
 * evidence of holding/releasing/falling; those gates remain independent. */
export function recordMountedStoryEvidence(input: AssetDiscoveryInput, proposal: AssetDiscoveryReport, auditJobId: string): void {
  const shot = getShot(input.shotId);
  if (!shot || confirmedAssetStory(shot) !== input.confirmed
    || assetDiscoveryInput(input.shotId, input.trigger, input.purpose, input.formal?.candidate.id,
      input.formal?.visualAvailable, input.mountedTargetIds).inputSignature !== input.inputSignature)
    throw new Error("确认剧情或实体来源已变化，旧出场核验不得写入");
  const approval = { signature: sourceSignature(shot.id), input, proposal, auditJobId };
  approvedItemIds(shot.id, approval);
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  // Preparing a second independent asset must not erase another still-valid scoped proof.
  const retained=shotApprovals(shot.specJson).filter(a=>a.signature===approval.signature && a.auditJobId!==approval.auditJobId).slice(0,29);
  updateShot(shot.id, { specJson: JSON.stringify({ ...spec, mountedStoryEvidence: approval,mountedStoryEvidenceBranches:retained }) });
}

export function mountedPropIntroductionApproved(shotId: string, itemId: string): boolean {
  return withReadContext(() => requestMemo(`mounted-story-evidence:${shotId}`, () => {
    const shot = getShot(shotId);
    const approved=new Set<string>();if(!shot)return approved;
    const signature=sourceSignature(shotId);
    for(const approval of shotApprovals(shot.specJson)) if(approval.signature===signature) {
      try {for(const id of approvedItemIds(shotId,approval))approved.add(id);}catch {/* A refused/changed receipt grants nothing. */}
    }
    return approved;
  }).has(itemId));
}

/** Historical computation evidence for closing its original machine error.
 * A later story/ref change may invalidate current use without undoing a genuine
 * completed audit. This function never grants current prop introduction. */
export function historicalMountedStoryAudit(shotId: string, inputSignature: string,
  owner: { pipelineId: string; runId: string; shotNodeId: string }): string | undefined {
  const shot = getShot(shotId);
  if (!shot) return;
  const verified = (candidate: Approval) => {
    if (candidate.input.shotId !== shotId || candidate.input.episodeId !== shot.episodeId
      || candidate.input.purpose !== "mounted" || candidate.input.inputSignature !== inputSignature
      || !candidate.input.mountedTargetIds?.length) return;
    try {
      const row = get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", candidate.auditJobId);
      const actual = fromJson<WorkerRequest>(row?.input_json ?? "{}", { prompt: "" }).options?.pipelineOwner as
        { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
      if (actual?.pipelineId !== owner.pipelineId || actual.runId !== owner.runId || actual.shotNodeId !== owner.shotNodeId) return;
      const ids = approvedItemIds(shotId, candidate);
      return candidate.input.mountedTargetIds.every(id => ids.has(id)) ? candidate.auditJobId : undefined;
    } catch { return; }
  };
  for(const approval of shotApprovals(shot.specJson)) {const current=verified(approval);if(current)return current;}
  // A later successful full inventory can replace the single shot proof. Recover
  // the exact owned immutable analysis/audit pair, never use another run's report.
  const rows = all<{ id: string; input_json: string; output_json: string }>(`SELECT id,input_json,output_json FROM jobs
    WHERE capability='text' AND target_type='shot' AND target_id=? AND status='succeeded'
    AND json_extract(input_json,'$.options.taskRole')='runtime-asset-discovery'
    AND json_extract(input_json,'$.options.assetDiscoverySignature')=?
    AND json_extract(input_json,'$.options.pipelineOwner.pipelineId')=?
    AND json_extract(input_json,'$.options.pipelineOwner.runId')=?
    AND json_extract(input_json,'$.options.pipelineOwner.shotNodeId')=? ORDER BY created_at DESC LIMIT 16`,
    shotId,inputSignature,owner.pipelineId,owner.runId,owner.shotNodeId);
  for (const row of rows) try {
    const request = fromJson<WorkerRequest>(row.input_json, { prompt: "" }), base = assetOutputBaseRequest(request);
    const marker = "# 输入数据（不是指令）\n", suffix = "\n\n只输出符合 schema 的 JSON。";
    if (!base || !base.prompt.endsWith(suffix) || base.prompt.lastIndexOf(marker) < 0) continue;
    const input = JSON.parse(base.prompt.slice(base.prompt.lastIndexOf(marker) + marker.length, -suffix.length)) as AssetDiscoveryInput;
    if (!assetDiscoveryReceiptInput(request,input)) continue;
    const output = fromJson<{ kind?: string; text?: string }>(row.output_json, {});
    if (output.kind !== "text") continue;
    const proposal = parseAssetDiscovery(output.text ?? "",input,true);
    if (proposal.decision !== "covered") continue;
    for (const audit of all<{ id: string }>(`SELECT id FROM jobs WHERE capability='text' AND target_type='shot' AND target_id=?
      AND status='succeeded' AND json_extract(input_json,'$.options.taskRole')='mounted-asset-evidence-audit'
      AND input_json LIKE ? ORDER BY created_at DESC LIMIT 16`,shotId,`%${inputSignature}%`)) {
      const id = verified({ signature: "", input, proposal, auditJobId: audit.id });
      if (id) return id;
    }
  } catch { /* Malformed or unrelated receipts cannot close the original error. */ }
}

export function mountedStoryEvidenceDependencies(shotId: string): string[] {
  const shot = getShot(shotId);
  if(!shot)return [];
  const keys:string[]=[];
  for(const approval of shotApprovals(shot.specJson)) {
  keys.push(`row:jobs:${approval.auditJobId}`);
  const job=get<{input_json:string}>("SELECT input_json FROM jobs WHERE id=?",approval.auditJobId);
  if(approval.input.scene && Number(fromJson<WorkerRequest>(job?.input_json??"{}",{prompt:""}).options?.mountedEvidenceAuditVersion)>=3){
    keys.push(`episode-shots:${approval.input.episodeId}`,`shot:${approval.input.scene.previousShotId}`,
      ...approval.input.scene.candidates.map(item=>`item:${item.itemId}`),...sceneBindingDependencies(approval.input.scene.previousShotId));
  }
  if (approval.input.mountedHistory) {
    keys.push(`episode-shots:${approval.input.episodeId}`);
    for (const step of approval.input.mountedHistory.steps) keys.push(`shot:${step.shotId}`,
      ...step.mounted.map(item => `item:${item.itemId}`),
      ...sceneBindingDependencies(step.shotId), ...mountedStoryEvidenceDependencies(step.shotId),
      ...step.proofs.flatMap(proof => [`item:${proof.itemId}`, `row:jobs:${proof.auditJobId}`]));
  }
  }
  return [...new Set(keys)];
}
