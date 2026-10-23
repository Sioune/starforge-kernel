import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { db, fromJson, get, newId, nowIso, run } from "../db.ts";
import { getEpisode, getShot, updateShot } from "../domain.ts";
import { listAssetItems } from "../assets/asset-items.ts";
import { addShotAssetRef, listShotAssetRefs, removeShotAssetRef } from "../assets/shot-refs.ts";
import { confirmedAssetStory } from "../assets/confirmed-asset-story.ts";
import { sceneVisibleQuote } from "../assets/scene-asset-binding.ts";
import { assetDiscoveryInput, assetDiscoveryRequest, assetDiscoveryReceiptInput, parseAssetDiscovery, type AssetDiscoveryInput, type AssetDiscoveryReport } from "../assets/runtime-asset-discovery.ts";
import { mountedEvidenceAuditReceiptMatches, parseMountedEvidenceAudit } from "../assets/mounted-evidence-audit.ts";
import { currentHumanEntityDecisions, entityIdentitySignature, type HumanEntityDecisionReceipt,
  type IdentityDecisionCard, type IdentityDecisionSubmission } from "../assets/human-entity-decisions.ts";
import { createJob, getJobExecution } from "../engine/runner.ts";
import { getEpisodePipeline, resumeEpisodeShotPipeline } from "./episode-pipeline.ts";

function conflict(message: string): never {
  throw Object.assign(new Error(message), { code: "IDENTITY_DECISION_CHANGED" });
}
const typesFor = (kind: string) => kind === "character" ? ["identity-face", "stage-outfit"]
  : [kind === "location" ? "location-master" : "prop-master"];
type Node = { id: string; parent_pipeline_id: string; run_id: string; status: string; stage: string;
  updated_at: string; active_job_id: string | null; state_json: string; error_json: string | null };
type Discovery = { input: AssetDiscoveryInput; proposal?: AssetDiscoveryReport;
  mountedAuditJobId?: string; reconciliation?: unknown; appearance?: unknown };
type DecisionState = { assetDiscovery?: Discovery; blockedInputSignature?: string; humanIdentityPending?: { receiptId: string };
  independentAssetPreparation?: { suspended: { stage: string; activeJobId: string | null;
    assetDiscovery?: Discovery; error: { code: string; message: string } } };
  humanIdentityRecovery?: { receiptId: string } };

/** The first scoped inventory can itself ask for a decision, before an audit
 * proposal exists. Use only its sealed target IDs, never names parsed from its
 * explanation. The human supplies the exact visible passage for each choice. */
function identityRefusal(pending: Discovery, execution: NonNullable<ReturnType<typeof getJobExecution>>) {
  if (pending.reconciliation || pending.appearance || pending.mountedAuditJobId || execution.job.output?.kind !== "text") return;
  if (pending.proposal) {
    if (!mountedEvidenceAuditReceiptMatches(execution.request, pending.input, pending.proposal)) return;
    try {
      const audit = parseMountedEvidenceAudit(execution.job.output.text ?? "", pending.input, pending.proposal);
      if (!audit.approved) return { checks: audit.checks.filter(check => !check.valid).map(check => ({ ...check,
        quote: pending.proposal!.entities.find(entity => entity.kind === check.kind && entity.name === check.name)?.quote })), refusal: audit, direct: false };
    } catch { return; }
  } else if (pending.input.purpose === "mounted" && pending.input.mountedTargetIds?.length
    && assetDiscoveryReceiptInput(execution.request, pending.input)) {
    try {
      const report = parseAssetDiscovery(execution.job.output.text ?? "", pending.input, true);
      if (report.decision !== "needs-decision") return;
      const targets = pending.input.mounted?.filter(item => pending.input.mountedTargetIds!.includes(item.itemId)) ?? [];
      if (targets.length !== new Set(pending.input.mountedTargetIds).size) return;
      const unique = [...new Map(targets.map(item => [`${item.kind}:${item.name}`, item])).values()];
      if (unique.some(item => !["character", "location", "prop"].includes(item.kind))) return;
      return { checks: unique.map(item => ({ kind: item.kind, name: item.name, quote: undefined as string | undefined,
        evidence: report.reason })), refusal: report, direct: true };
    } catch { return; }
  }
}

/** Independent asset work lends the execution slot, not ownership of the original
 * refusal. Its progress must not hide or invalidate the human decision. */
function identityGate(node: Node | undefined): Node | undefined {
  if (!node) return;
  if (node.status === "attention" && fromJson<{ code?: string }>(node.error_json, {}).code === "ASSET_DISCOVERY_DECISION") return node;
  const state = fromJson<DecisionState>(node.state_json, {}), suspended = state.independentAssetPreparation?.suspended;
  if (node.status !== "running" || suspended?.error.code !== "ASSET_DISCOVERY_DECISION") return;
  return { ...node, status: "attention", stage: suspended.stage, active_job_id: suspended.activeJobId,
    error_json: JSON.stringify(suspended.error), state_json: JSON.stringify({ ...state, assetDiscovery: suspended.assetDiscovery }) };
}

/** Read the original owned refusal, never infer questions from prose or generate
 * entities from a model's error message. Reading this card creates no work. */
export function getShotIdentityDecision(episodeId: string, shotId: string): IdentityDecisionCard | null {
  const shot = getShot(shotId), episode = getEpisode(episodeId);
  if (!shot || !episode || shot.episodeId !== episode.id) return null;
  if (!get("SELECT name FROM sqlite_master WHERE type='table' AND name='episode_shot_pipelines'")) return null;
  const parent = get<{ id: string; run_id: string; status: string; stage: string; state_json: string; config_json: string }>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id);
  if (!parent || !["attention", "running"].includes(parent.status)
    || !["prepare-assets", "write-keyframe-prompts", "generate-keyframes", "write-video-prompts", "generate-videos"].includes(parent.stage)
    || fromJson<{ shotSchedulerVersion?: number }>(parent.state_json, {}).shotSchedulerVersion !== 1
    || fromJson<{ runScope?: string }>(parent.config_json, {}).runScope === "assembly") return null;
  const node = identityGate(get<Node>("SELECT * FROM episode_shot_pipelines WHERE parent_pipeline_id=? AND run_id=? AND scope_shot_id=?", parent.id, parent.run_id, shot.id));
  if (!node) return null;
  const pending = fromJson<{ assetDiscovery?: { input: AssetDiscoveryInput; proposal?: AssetDiscoveryReport;
    mountedAuditJobId?: string; reconciliation?: unknown; appearance?: unknown } }>(node.state_json, {}).assetDiscovery;
  if (!pending || !node.active_job_id) return null;
  const execution = getJobExecution(node.active_job_id);
  const owner = execution?.request.options?.pipelineOwner as { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
  if (!execution || execution.job.status !== "succeeded" || execution.job.capability !== "text"
    || execution.job.targetType !== "shot" || execution.job.targetId !== shot.id || execution.job.output?.kind !== "text"
    || owner?.pipelineId !== parent.id || owner.runId !== parent.run_id || owner.shotNodeId !== node.id) return null;
  const refusal = identityRefusal(pending, execution);
  if (!refusal) return null;
  const current = assetDiscoveryInput(shot.id, pending.input.trigger, pending.input.purpose,
    pending.input.formal?.candidate.id, pending.input.formal?.visualAvailable, pending.input.mountedTargetIds);
  if (current.inputSignature !== pending.input.inputSignature && (!refusal.direct
    || current.confirmed !== pending.input.confirmed || !isDeepStrictEqual(current.mountedTargetIds, pending.input.mountedTargetIds)
    || !pending.input.mountedTargetIds!.every(id => current.mounted?.some(item => item.itemId === id)))) return null;
  const library = listAssetItems({ dramaId: episode.dramaId }).filter(item => item.status !== "archived");
  const mounted = listShotAssetRefs(shot.id);
  const humanIdentity = currentHumanEntityDecisions(shot.id);
  if (humanIdentity?.auditJobId === execution.job.id) return null; // already saved; the durable handoff owns this refusal
  const narrative = fromJson<{ narrative?: { firstFrame?: string; lastFrame?: string; beats?: Array<{ action?: string }> } }>(current.confirmed, {}).narrative;
  const quoteOptions = [...new Set([narrative?.firstFrame, ...(Array.isArray(narrative?.beats) ? narrative.beats : []).map(beat => beat?.action), narrative?.lastFrame]
    .filter((quote): quote is string => typeof quote === "string" && sceneVisibleQuote(current.confirmed, quote)))];
  const questions: IdentityDecisionCard["questions"] = [];
  for (const check of refusal.checks) {
    const entity = { kind: check.kind as "character" | "location" | "prop", name: check.name, quote: check.quote ?? "" };
    if (refusal.direct ? !quoteOptions.length : !sceneVisibleQuote(current.confirmed, entity.quote)) return null;
    const requiredTypes = typesFor(entity.kind);
    const currentItemIds = [...new Set(mounted.filter(ref => ref.item?.kind === entity.kind && ref.item.entityName === entity.name
      && requiredTypes.includes(ref.item.itemType)).map(ref => ref.itemId))].sort();
    if (!currentItemIds.length) return null;
    const assets = library.filter(item => item.kind === entity.kind && requiredTypes.includes(item.itemType)).map(item => ({
      id: item.id, name: item.entityName, title: item.title, itemType: item.itemType, variant: item.variant, status: item.status,
      identitySignature: entityIdentitySignature([item.id]),
      ...(item.approvedAssetId ? { previewUrl: `/api/assets/${item.approvedAssetId}/file` } : {}),
    }));
    const previouslyConfirmed = Boolean(humanIdentity?.decisions.some(choice => choice.kind === entity.kind && choice.name === entity.name
      && (refusal.direct || choice.quote === entity.quote) && isDeepStrictEqual([...choice.itemIds].sort(), currentItemIds)));
    questions.push({ key: `${entity.kind}:${entity.name}`, kind: entity.kind, name: entity.name, quote: entity.quote, previouslyConfirmed,
      reason: check.evidence, currentItemIds, requiredTypes, assets,
      ...(refusal.direct ? { quoteOptions } : {}),
      canConfirm: !previouslyConfirmed && currentItemIds.length === requiredTypes.length && requiredTypes.every(type =>
        assets.filter(item => currentItemIds.includes(item.id) && item.itemType === type).length === 1) });
  }
  if (!questions.length) return null;
  const basis = { runId: parent.run_id, checkpointId: node.id,
    auditJobId: execution.job.id, inputSignature: current.inputSignature,
    refusal: { proposal: pending.proposal, report: refusal.refusal },
    questions: questions.map(question => ({ key: question.key, quote: question.quote, currentItemIds: question.currentItemIds,
      canConfirm: question.canConfirm, previouslyConfirmed: question.previouslyConfirmed,
      identity: entityIdentitySignature(question.currentItemIds), ...(question.quoteOptions ? { quoteOptions: question.quoteOptions } : {}) })) };
  return { token: createHash("sha256").update(JSON.stringify(basis)).digest("hex"), runId: parent.run_id,
    checkpointId: node.id, checkpointUpdatedAt: node.updated_at, auditJobId: execution.job.id,
    shotId: shot.id, shotCode: shot.code, title: shot.title, questions };
}

/** Save only explicit answers and resume only the original node. The ordinary
 * scheduler re-inventories and independently audits the new identity evidence;
 * no paid generation, image approval or blanket continuity override occurs here. */
export function resolveShotIdentityDecision(episodeId: string, shotId: string, body: IdentityDecisionSubmission) {
  if (!body || typeof body.token !== "string" || !/^[a-f0-9]{64}$/u.test(body.token) || !Array.isArray(body.choices)
    || body.choices.length < 1 || body.choices.length > 64 || Object.keys(body).some(key => !["token", "choices"].includes(key)))
    conflict("请在对应关系卡片中逐项选择后提交");
  for (const choice of body.choices) if (!choice || typeof choice.key !== "string" || !["confirm", "replace"].includes(choice.action)
    || !Array.isArray(choice.itemIds) || choice.itemIds.some(id => typeof id !== "string")
    || (choice.identitySignatures !== undefined && (!Array.isArray(choice.identitySignatures)
      || choice.identitySignatures.some(signature => typeof signature !== "string" || !/^[a-f0-9]{64}$/u.test(signature))))
    || (choice.quote !== undefined && typeof choice.quote !== "string")
    || Object.keys(choice).some(key => !["key", "action", "itemIds", "identitySignatures", "quote"].includes(key))) conflict("对应关系选择不完整");
  const prior = currentHumanEntityDecisions(shotId);
  if (prior?.token === body.token) {
    const node = get<Node>("SELECT * FROM episode_shot_pipelines WHERE id=?", prior.checkpointId);
    const choices = prior.submittedChoices;
    if (getShot(shotId)?.episodeId !== episodeId || node?.run_id !== prior.runId || !["running", "attention", "completed"].includes(node.status)
      || !isDeepStrictEqual(body.choices, choices)) conflict("该决定已经保存，当前状态或选择已变化，请刷新查看");
    const resumed = fromJson<DecisionState>(node.state_json, {}).humanIdentityRecovery?.receiptId === prior.id;
    return { pipeline: getEpisodePipeline(episodeId), receiptId: prior.id, resumed, pending: !resumed };
  }
  const card = getShotIdentityDecision(episodeId, shotId);
  if (!card || card.token !== body.token) conflict("剧情、挂载或检查点已经变化，请刷新对应关系卡片后选择");
  if (body.choices.length !== card.questions.length || new Set(body.choices.map(choice => choice.key)).size !== body.choices.length)
    conflict("请逐项处理所有待确认对应关系；未决定时可保留当前停点");
  const decisions = card.questions.map(question => {
    const choice = body.choices.find(choice => choice.key === question.key);
    if (!choice || new Set(choice.itemIds).size !== choice.itemIds.length || choice.itemIds.length !== question.requiredTypes.length)
      conflict("请选择完整且不重复的实体版本");
    const quote = question.quoteOptions ? choice.quote : question.quote;
    if (!quote || (question.quoteOptions ? !question.quoteOptions.includes(quote) : choice.quote !== undefined && choice.quote !== question.quote))
      conflict("请选择这份资产在本镜对应的画面原文");
    if (choice.action === "confirm" && (!question.canConfirm || !isDeepStrictEqual([...choice.itemIds].sort(), question.currentItemIds)))
      conflict("原挂载版本不唯一，请选择正确资产");
    const items = choice.itemIds.map(id => question.assets.find(item => item.id === id));
    if (items.some(item => !item) || new Set(items.map(item => item!.name)).size !== 1
      || !question.requiredTypes.every(type => items.filter(item => item!.itemType === type).length === 1))
      conflict("只能选择本剧同种类的完整实体，人物面部和造型须属于同一人物");
    // The menu may gain unrelated assets while a user chooses. Bind only the
    // actual replacement IDs to what was shown, rather than invalidating the
    // entire card on every library addition or image approval.
    if ((choice.action === "replace" || choice.identitySignatures !== undefined)
      && (choice.identitySignatures?.length !== items.length
        || items.some((item, index) => item!.identitySignature !== choice.identitySignatures![index])))
      conflict("所选资产身份已变化，请刷新卡片后重新选择");
    return { kind: question.kind, name: items[0]!.name, quote, itemIds: [...choice.itemIds],
      originalName: question.name, originalItemIds: question.currentItemIds, action: choice.action,
      identitySignature: entityIdentitySignature(choice.itemIds) };
  });
  const chosenIds = decisions.flatMap(choice => choice.itemIds);
  if (new Set(chosenIds).size !== chosenIds.length) conflict("多个原实体不能合并到同一个资产，请保留停点并核对剧情");
  const replaced = new Set(decisions.flatMap(choice => choice.originalItemIds));
  if (decisions.some(choice => choice.action === "replace" && choice.itemIds.some(id =>
    listShotAssetRefs(shotId).some(ref => ref.itemId === id && !replaced.has(id)))))
    conflict("所选资产已对应本镜另一个实体，不能合并两个物件；请选择独立资产或保留停点");
  if (decisions.some(choice => card.questions.find(question => question.key === `${choice.kind}:${choice.originalName}`)?.previouslyConfirmed
    && isDeepStrictEqual([...choice.itemIds].sort(), [...choice.originalItemIds].sort())))
    conflict("该身份已经确认，本次是新的实质冲突；请换选资产或修正原文，不能重复提交相同决定");
  db.exec("SAVEPOINT human_identity_decision");
  try {
    const originalNode = get<Node>("SELECT * FROM episode_shot_pipelines WHERE id=?", card.checkpointId)!;
    const originalState = fromJson<DecisionState>(identityGate(originalNode)!.state_json, {});
    const shot = getShot(shotId)!;
    const oldSpec = fromJson<Record<string, unknown>>(shot.specJson, {});
    for (const choice of decisions) if (choice.action === "replace") {
      for (const ref of listShotAssetRefs(shotId).filter(ref => choice.originalItemIds.includes(ref.itemId) && !choice.itemIds.includes(ref.itemId)))
        removeShotAssetRef(shotId, ref.id);
      for (const id of choice.itemIds) if (!listShotAssetRefs(shotId).some(ref => ref.itemId === id)) {
        const result = addShotAssetRef({ shotId, itemId: id, source: "manual" });
        if (!result.ok) conflict(result.error.message);
      }
    }
    const receipt: HumanEntityDecisionReceipt = { id: newId("idec"), token: card.token, runId: card.runId,
      checkpointId: card.checkpointId, auditJobId: card.auditJobId, decidedAt: nowIso(), confirmed: confirmedAssetStory(shot),
      decisions: [...(prior?.decisions ?? []).filter(previous => !decisions.some(choice => choice.kind === previous.kind
        && (choice.quote === previous.quote || choice.originalItemIds.some(id => previous.itemIds.includes(id))))), ...decisions],
      submittedChoices: body.choices,
      originalInputSignature: originalState.assetDiscovery!.input.inputSignature,
      originalFailureSignature: originalState.blockedInputSignature ?? originalState.assetDiscovery!.input.inputSignature };
    // Lazy schema belongs to the explicit decision transaction, never a read,
    // boot migration or automatic blanket approval. Retain every prior receipt.
    db.exec("CREATE TABLE IF NOT EXISTS shot_identity_decisions (id TEXT PRIMARY KEY,shot_id TEXT NOT NULL,token TEXT UNIQUE NOT NULL,receipt_json TEXT NOT NULL)");
    run("INSERT INTO shot_identity_decisions(id,shot_id,token,receipt_json) VALUES(?,?,?,?)", receipt.id, shotId, receipt.token, JSON.stringify(receipt));
    const currentSpec = fromJson<Record<string, unknown>>(getShot(shotId)!.specJson, {});
    const history = Array.isArray(oldSpec.humanEntityDecisionHistory) ? oldSpec.humanEntityDecisionHistory : [];
    updateShot(shotId, { specJson: JSON.stringify({ ...currentSpec, humanEntityDecision: receipt,
      humanEntityDecisionHistory: [...history, ...(oldSpec.humanEntityDecision ? [oldSpec.humanEntityDecision] : [])] }) });
    if (!currentHumanEntityDecisions(shotId)) conflict("身份决定与当前原文或挂载不匹配，未接续任务");
    const pendingNode = get<Node>("SELECT * FROM episode_shot_pipelines WHERE id=?", card.checkpointId)!;
    run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=? AND run_id=?", JSON.stringify({
      ...fromJson<Record<string, unknown>>(pendingNode.state_json, {}), humanIdentityPending: { receiptId: receipt.id } }), card.checkpointId, card.runId);
    const resumed = reconnectSavedShotIdentityDecision(episodeId, shotId);
    db.exec("RELEASE human_identity_decision");
    return { pipeline: getEpisodePipeline(episodeId), receiptId: receipt.id, resumed, pending: !resumed };
  } catch (error) { db.exec("ROLLBACK TO human_identity_decision; RELEASE human_identity_decision"); throw error; }
}

/** Durable handoff after an independent asset branch releases its execution
 * slot. No new decision, image approval or generation budget is inferred. */
export function reconnectSavedShotIdentityDecision(episodeId: string, shotId: string): boolean {
  const receipt = currentHumanEntityDecisions(shotId);
  if (!receipt || getShot(shotId)?.episodeId !== episodeId) return false;
  const parent = get<{ run_id: string; status: string }>("SELECT run_id,status FROM episode_pipelines WHERE episode_id=?", episodeId);
  const node = get<Node>("SELECT * FROM episode_shot_pipelines WHERE id=?", receipt.checkpointId);
  const state = node && fromJson<DecisionState>(node.state_json, {});
  if (!node || parent?.run_id !== receipt.runId || !["running", "attention"].includes(parent.status)
    || node.run_id !== receipt.runId || state?.independentAssetPreparation
    || node.status !== "attention" || fromJson<{ code?: string }>(node.error_json, {}).code !== "ASSET_DISCOVERY_DECISION"
    || node.active_job_id !== receipt.auditJobId || state?.assetDiscovery?.input.inputSignature !== receipt.originalInputSignature) return false;
  const audit = getJobExecution(receipt.auditJobId), owner = audit?.request.options?.pipelineOwner as
    { pipelineId?: string; runId?: string; shotNodeId?: string } | undefined;
  if (audit?.job.status !== "succeeded" || owner?.pipelineId !== node.parent_pipeline_id || owner.runId !== node.run_id
    || owner.shotNodeId !== node.id || !identityRefusal(state.assetDiscovery, audit)) return false;
  db.exec("SAVEPOINT saved_identity_handoff");
  try {
    resumeEpisodeShotPipeline(episodeId, shotId, { runId: receipt.runId,
      checkpointId: receipt.checkpointId, checkpointUpdatedAt: node.updated_at }, true);
    // Start a fresh text-only inventory immediately. Leaving the old partial
    // preparation report in place could otherwise advance to prompt writing
    // before the full original inventory (including new actors) was revisited.
    const priorInput = state.assetDiscovery.input;
    const purpose = receipt.submittedChoices.some(choice => choice.action === "replace") ? "inventory" : priorInput.purpose;
    const input = assetDiscoveryInput(shotId, priorInput.trigger, purpose,
      priorInput.formal?.candidate.id, priorInput.formal?.visualAvailable, purpose === "mounted" ? priorInput.mountedTargetIds : undefined);
    const request = assetDiscoveryRequest(input);
    const created = createJob({ capability: "text", targetType: "shot", targetId: shotId,
      profileId: audit.job.profileId,
      request: { ...request, options: { ...request.options, pipelineOwner: { pipelineId: node.parent_pipeline_id,
        runId: receipt.runId, shotNodeId: receipt.checkpointId } } }, idempotencyKey: `human-identity-inventory:${receipt.id}` });
    if (!created.ok) conflict(created.error.message);
    const resumed = get<Node>("SELECT * FROM episode_shot_pipelines WHERE id=?", receipt.checkpointId)!;
    const freshState = fromJson<Record<string, unknown>>(resumed.state_json, {});
    const oldIssues = fromJson<{ recoveryIssues?: Record<string, { runId: string; code: string; status: string }> }>(resumed.state_json, {}).recoveryIssues ?? {};
    run("UPDATE episode_shot_pipelines SET active_job_id=?,state_json=?,message=?,updated_at=? WHERE id=? AND run_id=?",
      created.job.id, JSON.stringify({ ...freshState, activeAction: "asset-discovery", activeTargetId: shotId,
        activeRecoveryKey: undefined, assetDiscovery: { input }, humanIdentityPending: undefined,
        recoveryIssues: Object.fromEntries(Object.entries(oldIssues).map(([key, issue]) => [key,
          issue.runId === receipt.runId && issue.code === "ASSET_DISCOVERY_DECISION" && issue.status === "needs_decision"
            && [receipt.originalInputSignature, receipt.originalFailureSignature].includes((issue as { inputVersion?: string }).inputVersion ?? "")
            ? { ...issue, status: "repairing", updatedAt: nowIso() } : issue])),
        humanIdentityRecovery: { receiptId: receipt.id, originalAuditJobId: receipt.auditJobId,
          inventoryJobId: created.job.id, previousError: fromJson(node.error_json, null), submittedAt: receipt.decidedAt } }),
      "身份选择已保存，正在重新完整清点并独立核验；原拒绝、图片审核及生成预算保留", nowIso(), receipt.checkpointId, receipt.runId);
    db.exec("RELEASE saved_identity_handoff");
    return true;
  } catch (error) {
    db.exec("ROLLBACK TO saved_identity_handoff; RELEASE saved_identity_handoff");
    // Persist the explicit answer even if the lane is finishing its last
    // callback. The scheduler retries the handoff after that slot is released.
    if ((error as {code?:string}).code === "PIPELINE_CHECKPOINT_BUSY") return false;
    throw error;
  }
}

/** Read the durable answer after a refresh, including a handoff waiting for an
 * independent branch. A later substantive refusal is not presented as progress. */
export function getShotIdentityHandoff(episodeId: string, shotId: string) {
  if (getShot(shotId)?.episodeId !== episodeId) return null;
  const receipt = currentHumanEntityDecisions(shotId);
  if (!receipt) return null;
  const parent = get<{ status: string; run_id: string }>("SELECT status,run_id FROM episode_pipelines WHERE episode_id=?", episodeId);
  const node = get<Node & { message: string }>("SELECT * FROM episode_shot_pipelines WHERE id=?", receipt.checkpointId);
  if (!parent || parent.run_id !== receipt.runId || !["running", "attention"].includes(parent.status)
    || !node || node.run_id !== receipt.runId || !["running", "attention"].includes(node.status)) return null;
  const state = fromJson<DecisionState>(node.state_json, {}), gate = identityGate(node);
  if (state.humanIdentityPending?.receiptId === receipt.id && gate?.active_job_id === receipt.auditJobId)
    return { receiptId: receipt.id, state: "pending" as const, message: "身份选择已保存，等待原检查点收尾后自动复核，无需再次提交。" };
  if (node.status === "running" && state.humanIdentityRecovery?.receiptId === receipt.id)
    return { receiptId: receipt.id, state: state.assetDiscovery ? "validating" as const : "continued" as const,
      message: state.assetDiscovery ? "身份选择已保存，正在自动清点与复核，无需再次确认。" : `身份选择已生效；${node.message}` };
  return null;
}
