import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { codexOutputSchemaIssues } from "../providers/codex-output-schema.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-runtime-discovery-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, all, run, toJson, newId } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot } = await import("../domain.ts");
const { createAssetItem, listAssetItems, getAssetItem, approveAssetItem, approveAssetDesignBrief } = await import("../assets/asset-items.ts");
const { listShotAssetRefs, addShotAssetRef, removeShotAssetRef } = await import("../assets/shot-refs.ts");
const { assetDiscoveryInput, parseAssetDiscovery, assetDiscoveryPlan, assetDiscoveryRequest, assetDiscoveryReceiptInput, assetDiscoveryRetryRequest } = await import("../assets/runtime-asset-discovery.ts");
test("asset discovery request uses a Codex-valid strict output schema including corrections", () => {
  const request = assetDiscoveryRequest({ shotId: "schema-test", episodeId: "schema-test", inputSignature: "v1",
    episodeSignature: "v1", confirmed: "空景", trigger: "完整清点", library: [], purpose: "inventory" });
  assert.deepEqual(codexOutputSchemaIssues(request.options?.codexOutputSchema), []);
  const schema = request.options!.codexOutputSchema as { required: readonly string[] };
  assert.ok(schema.required.includes("corrections"));
});
const { sceneBindingAuditRequest } = await import("../assets/scene-asset-binding.ts");
const { applyEpisodeMounting, planEpisodeMountingFromOutput } = await import("../assets/asset-mounting.ts");
const { assetCoverageBasis, recordAssetCoverageBasis } = await import("../assets/asset-coverage-basis.ts");
const { propAssetPreparationIssue } = await import("../shots/prop-continuity.ts");
const { inspectPropContinuity } = await import("../shots/prop-continuity.ts");
const { mountedPropIntroductionApproved, recordMountedStoryEvidence } = await import("../assets/mounted-story-evidence.ts");
const { getKeyframeImageQc, keyframeContinuitySignature, reviewKeyframeManually } = await import("../shots/keyframe-image-qc.ts");
const { needsMountedEvidenceAudit, mountedEvidenceAuditRequest, mountedEvidenceAuditReceiptMatches, parseMountedEvidenceAudit } = await import("../assets/mounted-evidence-audit.ts");
const { createJob } = await import("../engine/runner.ts");
const { getProfile, upsertProfile } = await import("../providers/registry.ts");
const { jobBusinessOwnerDisposition } = await import("../engine/job-business-owner.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { startEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot, keyframeInputSignature, cancelEpisodePipeline,
  pauseEpisodePipeline, resumeEpisodePipeline, reconcileAutomaticShotContinuations, keyframeAssetCoverageIssue } = await import("./episode-pipeline.ts");
afterEach(() => run("UPDATE episode_pipelines SET status='paused'"));
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

function fixture(name = "小满", known = false, dramaId?: string) {
  const drama = dramaId ? { id: dramaId } : createDrama({ title: "运行中缺口", enginePreferences: { automationMode: "codex" } });
  const episodeCount = get<{n:number}>("SELECT COUNT(*) n FROM episodes WHERE drama_id=?", drama.id)!.n;
  const episode = createEpisode({ dramaId: drama.id, code: `E${String(episodeCount + 1).padStart(2, "0")}`, title: "进入客舱" });
  const prompt = `${name}走进客舱，停在窗前。`;
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "到来", prompt, keyframePrompt: "四格表现走入与停留" });
  if (known) for (const itemType of ["identity-face", "stage-outfit"] as const)
    createAssetItem({ dramaId: drama.id, kind: "character", entityCode: "XMAN", entityName: name, itemType, title: name });
  startEpisodePipeline(episode.id, { executionMode: "end-to-end", textProfileId: "text-codex-local", autoReviewEnabled: false });
  run("UPDATE episode_pipelines SET stage='generate-keyframes',state_json='{}' WHERE episode_id=?", episode.id);
  return { drama, episode, shot, name, prompt };
}
function flag(f: ReturnType<typeof fixture>, candidateId = "original-candidate") {
  const finding = { ruleId: "IDENTITY", applicability: "applicable", condition: "确认人物出场", severity: "error",
    message: `${f.name}缺少身份参考`, evidence: [{ sourceId: "image:1", location: "左上", observation: "身份不可辨" }],
    expected: "使用已确认身份", repair: { action: "correct-asset", instruction: `核对${f.name}的参考缺口` } };
  run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?", toJson({ keyframeHardFailure: {
    shotId: f.shot.id, category: "人物身份", consecutive: 1, remediationSignature: keyframeInputSignature(getShot(f.shot.id)!),
    repairEvidence: { sourceAssetId: candidateId, contractVersion: "production-review-v1", findings: [finding] },
  } }), f.episode.id);
}
function checkpoint(id: string) {
  const child = get<any>("SELECT * FROM episode_shot_pipelines WHERE episode_id=?", id);
  const row = child ?? get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", id)!;
  return { ...row, table: child ? "episode_shot_pipelines" : "episode_pipelines", state: JSON.parse(row.state_json) };
}

async function historyRecoveryFixture() {
  const f = fixture("空景"); await step(); const original = checkpoint(f.episode.id);
  if (original.active_job_id) run("UPDATE jobs SET status='cancelled' WHERE id=?", original.active_job_id);
  const paper = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "LETTER", entityName: "第一封神秘来信",
    itemType: "prop-master", title: "第一封神秘来信" });
  const room = createAssetItem({ dramaId: f.drama.id, kind: "location", entityCode: "ROOM", entityName: "地库",
    itemType: "location-master", title: "地库" });
  const sourceText = "地库内，长案上的第一封神秘来信仍保持原位，苏昭宁与谢沉渊在长案两侧。";
  const gapText = "地库内，苏昭宁与谢沉渊仍在长案两侧，苏昭宁查看厚信，案面其他物品位置不变。";
  const currentText = "地库内，苏昭宁与谢沉渊仍在长案两侧，谢沉渊从最早的残信下抽出一张拼接拓印。";
  const source = createShot({ episodeId: f.episode.id, code: "SH005", title: "残信", prompt: sourceText,
    specJson: toJson({ firstFrame: sourceText, lastFrame: sourceText }) });
  const gap = createShot({ episodeId: f.episode.id, code: "SH006", title: "厚信", prompt: gapText,
    specJson: toJson({ firstFrame: gapText, lastFrame: gapText, sceneContinuity: { mode: "continuous", previousShotId: source.id } }) });
  run("UPDATE shots SET code='SH007',ord=3,prompt=?,spec_json=? WHERE id=?", currentText,
    toJson({ firstFrame: currentText, lastFrame: currentText, sceneContinuity: { mode: "continuous", previousShotId: gap.id } }), f.shot.id);
  run("UPDATE shots SET ord=1 WHERE id=?", source.id); run("UPDATE shots SET ord=2 WHERE id=?", gap.id);
  for (const shot of [source, gap, f.shot]) addShotAssetRef({ shotId: shot.id, itemId: room.id });
  for (const shot of [source, f.shot]) addShotAssetRef({ shotId: shot.id, itemId: paper.id });
  const proposal = (quote: string) => ({ decision: "covered" as const, reason: "残信在案面持续出现", corrections: [], bindings: [],
    entities: [{ kind: "prop" as const, name: paper.entityName, quote, visual: "原残信形制", reason: "案面上实际可见" }] });
  const input = assetDiscoveryInput(source.id, "完整清点", "inventory"), sourceProposal = proposal(sourceText);
  const sourceJob = createJob({ capability: "text", targetType: "shot", targetId: source.id, profileId: "text-codex-local",
    request: mountedEvidenceAuditRequest(input, sourceProposal) }); assert.ok(sourceJob.ok);
  finish(sourceJob.job.id, { approved: true, reason: "第一封信在案面实际可见", checks: [{ kind: "prop", name: paper.entityName,
    valid: true, evidence: sourceText }] }); recordMountedStoryEvidence(input, sourceProposal, sourceJob.job.id);
  const oldInput = assetDiscoveryInput(f.shot.id, "完整清点", "inventory", undefined, false, undefined, false);
  const currentProposal = proposal(currentText), oldJob = createJob({ capability: "text", targetType: "shot", targetId: f.shot.id,
    profileId: "text-codex-local", request: { ...mountedEvidenceAuditRequest(oldInput, currentProposal, 3), options: {
      ...mountedEvidenceAuditRequest(oldInput, currentProposal, 3).options,
      pipelineOwner: { pipelineId: original.parent_pipeline_id ?? original.id, runId: original.run_id,
        ...(original.parent_pipeline_id ? { shotNodeId: original.id } : {}) } } } }); assert.ok(oldJob.ok);
  finish(oldJob.job.id, { approved: false, reason: "紧邻镜没有该资产，残信身份不明", checks: [{ kind: "prop", name: paper.entityName,
    valid: false, evidence: "前镜 candidates 没有第一封神秘来信 ID" }] });
  const previousError = { code: "ASSET_DISCOVERY_DECISION", message: "只读紧邻镜遗漏已有残信证据" };
  const state = { activeAction: "asset-discovery", activeTargetId: f.shot.id, assetDiscovery: { input: oldInput, proposal: currentProposal,
    proposalJobId: "original-proposal" }, retryAttempts: { original: { attempts: 2 } }, recoveryIssues: { blocked: {
      key: "blocked", runId: original.run_id, inputVersion: oldInput.inputSignature, ...previousError, category: "decision",
      action: "request-decision", attempts: { technical: 1, content: 2, paid: 0 }, status: "needs_decision" } } };
  run(`UPDATE ${original.table} SET status='attention',stage='prepare-assets',active_job_id=?,state_json=?,error_json=? WHERE id=?`,
    oldJob.job.id, toJson(state), toJson(previousError), original.id);
  if (original.parent_pipeline_id) {
    const parent = get<any>("SELECT * FROM episode_pipelines WHERE id=?", original.parent_pipeline_id)!;
    run("UPDATE episode_pipelines SET status='running',stage='prepare-assets',state_json=? WHERE id=?",
      toJson({ ...JSON.parse(parent.state_json), shotResumeFence: { runId: original.run_id, allowedCheckpointIds: [original.id] } }), parent.id);
  }
  return { ...f, paper, source, gap, original, oldJobId: oldJob.job.id, sourceJobId: sourceJob.job.id, currentProposal, state };
}

for (const scenario of ["changed-history", "unchanged", "foreign-owner", "inflight", "paused", "cancelled", "keyframe-gated"] as const)
test(`旧来源报告耗尽后仅新的本镜历史证据唤醒原自动化，保护原账本：${scenario}`, async () => {
  const f = await historyRecoveryFixture(), row = checkpoint(f.episode.id), parentId = row.parent_pipeline_id;
  const oldInput = f.state.assetDiscovery.input;
  const input = scenario === "unchanged" ? assetDiscoveryInput(f.shot.id, oldInput.trigger, "inventory") : oldInput;
  const owner = { pipelineId: parentId, runId: row.run_id, shotNodeId: row.id };
  const request = assetDiscoveryRequest(input);
  const original = createJob({ capability: "text", targetType: "shot", targetId: f.shot.id, profileId: "text-codex-local",
    request: { ...request, options: { ...request.options, pipelineOwner: scenario === "foreign-owner" ? { ...owner, runId: "foreign" } : owner } } });
  assert.ok(original.ok);finish(original.job.id, { decision: "covered", reason: "无效的旧清点", entities: [], corrections: [], bindings: [] });
  const error = { code: "ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED", message: "旧来源报告修复已耗尽" };
  const state = { ...f.state, assetDiscovery: { input, invalidJobId: original.job.id }, blockedInputSignature: undefined };
  run(`UPDATE ${row.table} SET status='attention',active_job_id=?,state_json=?,error_json=? WHERE id=?`,
    original.job.id, toJson(state), toJson(error), row.id);
  run("UPDATE episode_pipelines SET status='attention',error_json=? WHERE id=?", toJson(error), parentId);
  if (scenario === "inflight") {
    const pending = createJob({ capability: "text", targetType: "shot", targetId: f.shot.id, profileId: "text-codex-local",
      request: { ...request, options: { ...request.options, pipelineOwner: owner } } });assert.ok(pending.ok);
  }
  if (scenario === "paused") pauseEpisodePipeline(f.episode.id);
  if (scenario === "cancelled") cancelEpisodePipeline(f.episode.id);
  if (scenario === "keyframe-gated") {
    const parent = get<any>("SELECT config_json FROM episode_pipelines WHERE id=?", parentId)!;
    run("UPDATE episode_pipelines SET config_json=? WHERE id=?", toJson({ ...JSON.parse(parent.config_json), executionMode: "keyframe-gated" }), parentId);
  }
  const before = checkpoint(f.episode.id), jobs = all("SELECT * FROM jobs ORDER BY id");
  reconcileAutomaticShotContinuations(f.episode.id);reconcileAutomaticShotContinuations(f.episode.id);
  const status = get<any>("SELECT status FROM episode_pipelines WHERE id=?", parentId)!.status;
  assert.equal(status, ["changed-history", "keyframe-gated"].includes(scenario) ? "running" : scenario === "paused" || scenario === "cancelled" ? scenario : "attention");
  assert.deepEqual(checkpoint(f.episode.id), before, "唤醒父级不篡改原子节点或假装清点已经通过");
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs, "接续识别本身不发起生成或代替独立审核");
});

for (const outcome of ["approved", "denied", "paused", "cancelled", "foreign-run", "invalid-source"] as const)
test(`E08 SH007 旧紧邻核验遗漏残信：${outcome}，保留代次、回执和内容预算`, async () => {
  const f = await historyRecoveryFixture(), old = get<any>("SELECT * FROM jobs WHERE id=?", f.oldJobId);
  if (outcome === "paused") pauseEpisodePipeline(f.episode.id);
  if (outcome === "cancelled") cancelEpisodePipeline(f.episode.id);
  if (outcome === "foreign-run") {
    const request = JSON.parse(old.input_json); request.options.pipelineOwner.runId = "foreign";
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson(request), f.oldJobId);
  }
  if (outcome === "invalid-source") run("UPDATE jobs SET status='cancelled' WHERE id=?", f.sourceJobId);
  await step(); let row = checkpoint(f.episode.id);
  if (!["approved", "denied"].includes(outcome)) {
    assert.equal(row.state.mountedEvidenceHistoryRecovery, undefined);
    if(outcome==="invalid-source" && row.state.independentAssetPreparation){
      assert.equal(row.state.independentAssetPreparation.suspended.activeJobId,f.oldJobId,"无效残信来源不被消费，原门禁仍保留");
      assert.equal(getAssetItem(row.state.independentAssetPreparation.itemId)!.kind,"location","真实独立地库不依赖残信来源回执");
      assert.notEqual(row.state.independentAssetPreparation.itemId,f.paper.id);
      assert.equal(get<any>("SELECT status FROM jobs WHERE id=?",f.sourceJobId).status,"cancelled");
      assert.equal(mountedPropIntroductionApproved(f.shot.id,f.paper.id),false);
      assert.deepEqual(row.state.retryAttempts,f.state.retryAttempts);
      assert.equal(count(f.shot.id,"image"),0);assert.equal(count(f.shot.id,"video"),0);
    }else assert.equal(row.active_job_id, f.oldJobId);
    return;
  }
  assert.equal(row.status, "running"); const auditId = row.active_job_id;
  assert.notEqual(auditId, f.oldJobId); assert.equal(row.run_id, f.original.run_id);
  assert.equal(requestOf(auditId).options.mountedEvidenceAuditVersion, 4);
  assert.equal(requestOf(auditId).options.retryOfJobId, f.oldJobId);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", f.oldJobId), old);
  assert.deepEqual(row.state.retryAttempts, f.state.retryAttempts);
  assert.equal(row.state.recoveryIssues.blocked.status, "needs_decision", "新派发不是核验通过");
  await step(); assert.equal(checkpoint(f.episode.id).active_job_id, auditId, "不会每轮重复派发");
  finish(auditId, { approved: outcome === "approved", reason: outcome === "approved" ? "同一案面残信，旧核验与中间剧情均支持" : "发现换信冲突",
    checks: [{ kind: "prop", name: f.paper.entityName, valid: outcome === "approved", evidence: "核对来源回执、全部中间原文和本镜动作" }] });
  await step(); row = checkpoint(f.episode.id);
  if (outcome === "denied") {
    assert.equal(row.status, "attention"); assert.equal(row.state.recoveryIssues.blocked.status, "needs_decision");
    await step(); const continued=checkpoint(f.episode.id);
    if(continued.state.independentAssetPreparation){
      assert.equal(continued.state.independentAssetPreparation.suspended.activeJobId,auditId,"原否决仍在原检查点，不重复核验残信");
      assert.notEqual(continued.state.independentAssetPreparation.itemId,f.paper.id,"真实否决物件不能当成新增资产重试");
      assert.equal(getAssetItem(continued.state.independentAssetPreparation.itemId)!.kind,"location","只有独立地库场景可继续核验");
    }else assert.equal(continued.active_job_id,auditId,"新核验明确否决不再循环");
    assert.equal(continued.state.recoveryIssues.blocked.status,"needs_decision");
    assert.equal(mountedPropIntroductionApproved(f.shot.id, f.paper.id), false);
  } else {
    assert.ok(row.state.mountedEvidenceHistoryRecovery.resolvedAt);
    assert.equal(row.state.recoveryIssues.blocked.status, "resolved");
    assert.equal(mountedPropIntroductionApproved(f.shot.id, f.paper.id), true);
  }
  assert.equal(getAssetItem(f.paper.id)!.status, "draft"); assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});
async function step() {
  await tickEpisodePipelines("http://discovery-test.local");
  const deadline = Date.now() + 4000;
  while (getPipelineExecutionSnapshot().lanes.some(l => l.active) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every(l => !l.active));
}
const report = (name: string, quote: string, kind = "character") => ({ decision: "mount", reason: "确认画面明确出场，需要稳定参考",
  entities: [{ name, kind, quote, reason: "本镜可见", visual: `${name}沿用确认造型，设计具体外形` }] });

test("明确可见人物被人工移除后停在人工冲突，不按tick重复清点或新增付费任务", async () => {
  const f = fixture("林岚", true), item = listAssetItems({ dramaId: f.drama.id }).find(item => item.itemType === "identity-face")!;
  const ref = addShotAssetRef({ shotId: f.shot.id, itemId: item.id }); assert.ok(ref.ok);
  assert.ok(removeShotAssetRef(f.shot.id, ref.ref.id, { source: "manual" }));
  const before = listAssetItems({ dramaId: f.drama.id }).map(item => item.id);
  for (let i = 0; i < 3; i++) await step();
  const row = checkpoint(f.episode.id), issue = Object.values(row.state.recoveryIssues ?? {}).find((issue: any) => issue.code === "REF_MANUALLY_REMOVED") as any;
  assert.equal(row.status, "attention"); assert.equal(JSON.parse(row.error_json).code, "REF_MANUALLY_REMOVED");
  assert.equal(issue?.status, "needs_decision"); assert.equal(issue?.nextCheckAt, undefined);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE drama_id=?", f.drama.id)!.n, 0);
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  assert.deepEqual(listAssetItems({ dramaId: f.drama.id }).map(item => item.id), before);
});

test("旧focus中被人工删除的无关人物不会被coverage重新补挂，其他真正出场人物仍检查覆盖", () => {
  const f = fixture("林岚", true), item = listAssetItems({ dramaId: f.drama.id }).find(item => item.itemType === "identity-face")!;
  const ref = addShotAssetRef({ shotId: f.shot.id, itemId: item.id }); assert.ok(ref.ok);
  assert.ok(removeShotAssetRef(f.shot.id, ref.ref.id, { source: "manual" }));
  run("UPDATE shots SET focus_characters_json=?,spec_json=? WHERE id=?", toJson(["林岚"]),
    toJson({ firstFrame: "无人房间。", lastFrame: "门关闭。" }), f.shot.id);
  assert.equal(keyframeAssetCoverageIssue(getShot(f.shot.id)!), null);
  assert.equal(keyframeAssetCoverageIssue(getShot(f.shot.id)!), null);
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "DOC", entityName: "陈医生", itemType: "identity-face", title: "医生面部" });
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", "陈医生走入房间。", toJson({ firstFrame: "陈医生走入房间。" }), f.shot.id);
  assert.match(keyframeAssetCoverageIssue(getShot(f.shot.id)!)!, /陈医生/);
});

test("人物只在logline或台词提及：人工移除后完整清点一次，继续原生图且不误封人工决定", async () => {
  const f = fixture("林岚", true), item = listAssetItems({ dramaId: f.drama.id }).find(item => item.itemType === "identity-face")!;
  run("UPDATE shots SET focus_characters_json=?,spec_json=? WHERE id=?", toJson(["林岚"]), toJson({
    firstFrame: "无人房间。", lastFrame: "门关闭。", logline: "林岚缺席后的房间", dialogue: [{ speaker: "旁白", text: "林岚已经离开" }] }), f.shot.id);
  const ref = addShotAssetRef({ shotId: f.shot.id, itemId: item.id }); assert.ok(ref.ok);
  recordAssetCoverageBasis(f.shot.id, "original");
  assert.ok(removeShotAssetRef(f.shot.id, ref.ref.id, { source: "manual" }));
  await step(); const inventory = checkpoint(f.episode.id); assert.ok(inventory.active_job_id);
  finish(inventory.active_job_id, { decision: "covered", reason: "当前首尾与动作均无人，仅梗概和台词提及不构成实际出场", entities: [] });
  await step(); assert.equal(assetCoverageBasis(f.shot.id), "current");
  const originalFetch = globalThis.fetch; let submits = 0;
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/generate")) {
      submits++; assert.equal(JSON.parse(String(init?.body)).capability, "image");
      const created = createJob({ capability: "image", targetType: "shot", targetId: f.shot.id, profileId: "image-codex-local", request: { prompt: "无人空房四格" } });
      assert.ok(created.ok); return Response.json({ job: { id: created.job.id } });
    }
    const job = get<any>("SELECT id,status FROM jobs WHERE id=?", path.split("/").at(-1)!); assert.ok(job);
    return Response.json({ job });
  };
  try { for (let i = 0; i < 4; i++) await step(); } finally { globalThis.fetch = originalFetch; }
  assert.equal(count(f.shot.id), 1); assert.equal(submits, 1);
  assert.equal(count(f.shot.id, "image"), 1); assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  assert.equal(checkpoint(f.episode.id).status, "running");
  assert.equal(Object.values(checkpoint(f.episode.id).state.recoveryIssues ?? {}).some((issue: any) => issue.status === "needs_decision"), false);
});

test("资产清点重复提及人工移除但未出镜的人物时自动忽略，其他实体照常处理", () => {
  const f = fixture("林岚", true), item = listAssetItems({ dramaId: f.drama.id }).find(item => item.itemType === "identity-face")!;
  const ref = addShotAssetRef({ shotId: f.shot.id, itemId: item.id }); assert.ok(ref.ok);
  assert.ok(removeShotAssetRef(f.shot.id, ref.ref.id, { source: "manual" }));
  const action = "苏昭宁解释林岚可能会离开，随后拿起案上的信件。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", action,
    toJson({ firstFrame: "案上放着信件。", beats: [{ action }], lastFrame: "苏昭宁拿着信件。" }), f.shot.id);
  const input = assetDiscoveryInput(f.shot.id, "完整清点", "inventory");
  const character = { kind: "character", name: "林岚", quote: action, visual: "人物造型", reason: "名字被提及" };
  const single = parseAssetDiscovery(toJson({ decision: "mount", reason: "人物", entities: [character] }), input);
  assert.equal(single.decision, "covered"); assert.deepEqual(single.entities, []);
  const letter = { kind: "prop", name: "信件", quote: "案上放着信件", visual: "纸质信件", reason: "画面可见" };
  const mixed = parseAssetDiscovery(toJson({ decision: "mount", reason: "清点", entities: [character, letter] }), input);
  assert.equal(mixed.decision, "mount"); assert.deepEqual(mixed.entities.map(e => e.name), ["信件"]);
  const plan = assetDiscoveryPlan(input, mixed); assert.equal(plan.ok, true);
  if (plan.ok) assert.ok(plan.plan.shots[0]!.entities.every(entity => entity.name !== "林岚"));
  assert.equal(listShotAssetRefs(f.shot.id).some(value => value.itemId === item.id), false);
});

test("人工删除使原资产报告失效，新报告也不能声明被删实体已覆盖或补回其他版本", () => {
  const f = fixture("林岚", true), item = listAssetItems({ dramaId: f.drama.id }).find(item => item.itemType === "identity-face")!;
  const input = assetDiscoveryInput(f.shot.id, "完整清点", "inventory");
  const ref = addShotAssetRef({ shotId: f.shot.id, itemId: item.id }); assert.ok(ref.ok);
  assert.ok(removeShotAssetRef(f.shot.id, ref.ref.id, { source: "manual" }));
  const stale = assetDiscoveryPlan(input, report(f.name, f.prompt) as any);
  assert.equal(stale.ok, false); if (!stale.ok) assert.equal(stale.code, "ASSET_DISCOVERY_STALE");
  const current = assetDiscoveryInput(f.shot.id, "完整清点", "inventory");
  for (const decision of ["mount", "covered"])
    assert.throws(() => parseAssetDiscovery(toJson({ ...report(f.name, f.prompt), decision }), current), { code: "REF_MANUALLY_REMOVED" });
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2);
});
function mixedInventoryFixture() {
  const f=fixture("空景"),first="文书库过道内，查档纸页平放在书案上。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?",first,toJson({firstFrame:first,lastFrame:first}),f.shot.id);
  const item=createAssetItem({dramaId:f.drama.id,kind:"prop",entityCode:"PAPER",entityName:"书案上的调查纸页",itemType:"prop-master",title:"调查纸页"});
  addShotAssetRef({shotId:f.shot.id,itemId:item.id});
  const proposal={decision:"mount",reason:"调查纸页以短称出场，新增实际可见地点",corrections:[],entities:[
    {kind:"prop",name:item.entityName,quote:"查档纸页平放在书案上",visual:"沿用原纸页形制",reason:"原挂载物件的短称"},
    {kind:"location",name:"文书库过道",quote:"文书库过道内",visual:"宫中文书库的过道",reason:"确认画面实际可见且未挂载"}]};
  return {...f,item,first,proposal};
}

for(const selection of ["revised","original","none","both","archived"] as const)
test(`补齐地点时保留本镜唯一灯版本，仍拒绝未选或多选：${selection}`,()=>{
  const f=fixture("空景"),quote="档库内，灯放在案面。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?",quote,toJson({firstFrame:quote,lastFrame:quote}),f.shot.id);
  const lamps=["原版","修订版"].map(variant=>createAssetItem({dramaId:f.drama.id,kind:"prop",entityCode:"LAMP",
    entityName:"灯",itemType:"prop-master",variant,title:`灯 · ${variant}`}));
  if(selection!=="none")addShotAssetRef({shotId:f.shot.id,itemId:lamps[selection==="original"?0:1]!.id});
  if(selection==="both")addShotAssetRef({shotId:f.shot.id,itemId:lamps[0]!.id});
  if(selection==="archived")run("UPDATE asset_items SET status='archived' WHERE id=?",lamps[1]!.id);
  const input=assetDiscoveryInput(f.shot.id,"完整清点","inventory");
  const proposal=parseAssetDiscovery(toJson({decision:"mount",reason:"补齐可见档库",corrections:[],bindings:[],entities:[
    {kind:"prop",name:"灯",quote,visual:"沿用本镜已选形制",reason:"灯放在案面"},
    {kind:"location",name:"档库",quote,visual:"独立封闭档库",reason:"本镜确实位于档库"}]}),input);
  const plan=assetDiscoveryPlan(input,proposal);
  if(["none","both","archived"].includes(selection)) {
    assert.equal(plan.ok,false);if(!plan.ok)assert.equal(plan.code,"MOUNTING_VARIANT_AMBIGUOUS");return;
  }
  assert.ok(plan.ok);const chosen=lamps[selection==="original"?0:1]!;
  assert.equal(plan.plan.shots[0]!.entities.find(e=>e.name==="灯")?.matchedItemId,chosen.id);
  const result=applyEpisodeMounting(plan.plan);assert.equal(result.createdItems,1);
  assert.deepEqual(listShotAssetRefs(f.shot.id).filter(r=>r.item?.kind==="prop").map(r=>r.itemId),[chosen.id]);
  assert.equal(listAssetItems({dramaId:f.drama.id}).filter(i=>i.entityName==="档库").length,1);
  assert.equal(count(f.shot.id,"image"),0);
});

for(const disposition of ["owned","foreign","cancelled","changed-story","both-mounted","paused"] as const)
test(`旧版本误报只接回当前原任务，不重建回执或越过暂停：${disposition}`,async()=>{
  const f=fixture("空景"),quote="档库内，灯放在案面。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?",quote,toJson({firstFrame:quote,lastFrame:quote}),f.shot.id);
  const lamps=["原版","修订版"].map(variant=>createAssetItem({dramaId:f.drama.id,kind:"prop",entityCode:"LAMP",entityName:"灯",
    itemType:"prop-master",variant,title:`灯 · ${variant}`}));
  addShotAssetRef({shotId:f.shot.id,itemId:lamps[1]!.id});await step();let row=checkpoint(f.episode.id);
  if(row.active_job_id)run("UPDATE jobs SET status='cancelled' WHERE id=?",row.active_job_id);
  const input=assetDiscoveryInput(f.shot.id,"完整清点","inventory"),proposal=parseAssetDiscovery(toJson({decision:"mount",reason:"补齐档库",
    corrections:[],bindings:[],entities:[{kind:"prop",name:"灯",quote,visual:"沿用原灯",reason:"明确出场"},
      {kind:"location",name:"档库",quote,visual:"宫内档库",reason:"明确出场"}]}),input);
  const request=assetDiscoveryRequest(input);request.options={...request.options,pipelineOwner:{pipelineId:row.parent_pipeline_id,
    runId:disposition==="foreign"?"foreign-run":row.run_id,shotNodeId:row.id}};
  const job=createJob({capability:"text",targetType:"shot",targetId:f.shot.id,profileId:"text-codex-local",request});assert.ok(job.ok);
  finish(job.job.id,proposal);if(disposition==="cancelled")run("UPDATE jobs SET status='cancelled' WHERE id=?",job.job.id);
  const state={...row.state,activeTargetId:f.shot.id,activeAction:"asset-discovery",assetDiscovery:{input,proposal,proposalJobId:job.job.id},
    retryAttempts:{original:{attempts:2}}};
  run("UPDATE episode_shot_pipelines SET status='attention',active_job_id=?,state_json=?,error_json=? WHERE id=?",job.job.id,toJson(state),
    toJson({code:"MOUNTING_VARIANT_AMBIGUOUS",message:"灯存在多个造型"}),row.id);
  run("UPDATE episode_pipelines SET status=? WHERE episode_id=?",disposition==="paused"?"paused":"attention",f.episode.id);
  if(disposition==="changed-story")run("UPDATE shots SET prompt='本镜只剩空景',spec_json='{}' WHERE id=?",f.shot.id);
  if(disposition==="both-mounted")addShotAssetRef({shotId:f.shot.id,itemId:lamps[0]!.id});
  const before=get("SELECT * FROM jobs WHERE id=?",job.job.id),jobs=count(f.shot.id,"text");
  reconcileAutomaticShotContinuations(f.episode.id,"variant-test");row=checkpoint(f.episode.id);
  assert.equal(row.status,disposition==="owned"?"running":"attention");
  assert.equal(row.active_job_id,job.job.id);assert.deepEqual(row.state.retryAttempts,state.retryAttempts);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?",job.job.id),before);assert.equal(count(f.shot.id,"text"),jobs);
  reconcileAutomaticShotContinuations(f.episode.id,"variant-test-repeat");
  assert.equal(all<any>("SELECT * FROM automation_runtime_events WHERE episode_id=? AND detail_json LIKE '%mounted-variant-receipt-handoff%'",f.episode.id).length,
    disposition==="owned"?1:0);
});
test("混合完整清点的原挂载短称只能提案，须匹配独立回执才补新实体",()=>{
  const f=mixedInventoryFixture(),input=assetDiscoveryInput(f.shot.id,"完整清点","inventory");
  const parsed=parseAssetDiscovery(toJson(f.proposal),input,true);
  assert.throws(()=>parseAssetDiscovery(toJson(f.proposal),input),/逐字出场依据/);
  assert.equal(assetDiscoveryPlan(input,parsed).ok,false);
  const request=mountedEvidenceAuditRequest(input,parsed),job=createJob({capability:"text",targetType:"shot",targetId:f.shot.id,profileId:"text-codex-local",request});
  assert.ok(job.ok);
  assert.ok(!request.prompt.includes('"name":"文书库过道","quote"'),"独立检查名单仅含原挂载短称");
  finish(job.job.id,{approved:true,reason:"可见查档纸页与原挂载纸页用途和位置对应",checks:[{kind:"prop",name:f.item.entityName,valid:true,evidence:f.first}]});
  const plan=assetDiscoveryPlan(input,parsed,undefined,job.job.id);assert.ok(plan.ok);
  assert.equal(plan.plan.newEntities.length,1);assert.equal(plan.plan.newEntities[0]!.name,"文书库过道");
  assert.ok(plan.plan.shots[0]!.entities.some(e=>e.matchedItemId===f.item.id&&!e.needsCreate));
  assert.equal(count(f.shot.id,"image"),0);assert.equal(listAssetItems({dramaId:f.drama.id}).length,1);
});
for(const bad of ["unmounted","dialogue-only","unknown-quote","foreign-receipt","tampered-inventory"]) test(`混合完整清点不能绕过原挂载来源或独立回执：${bad}`,()=>{
  const f=mixedInventoryFixture(),input=assetDiscoveryInput(f.shot.id,"完整清点","inventory");
  if(bad==="unmounted")input.mounted=[];
  if(bad==="dialogue-only") {input.confirmed=toJson({narrative:{firstFrame:"空景",lastFrame:"空景",dialogue:[{line:"查档纸页平放在书案上"}]}});}
  if(bad==="unknown-quote")f.proposal.entities[0]!.quote="另一张纸正在燃烧";
  if(!["foreign-receipt","tampered-inventory"].includes(bad))assert.throws(()=>parseAssetDiscovery(toJson(f.proposal),input,true),/逐字出场依据/);
  else {
    const parsed=parseAssetDiscovery(toJson(f.proposal),input,true),other=createShot({episodeId:f.episode.id,code:"SH002",title:"外来",prompt:f.first});
    const job=createJob({capability:"text",targetType:"shot",targetId:bad==="foreign-receipt"?other.id:f.shot.id,profileId:"text-codex-local",request:mountedEvidenceAuditRequest(input,parsed)});assert.ok(job.ok);
    finish(job.job.id,{approved:true,reason:"外来回执",checks:[{kind:"prop",name:f.item.entityName,valid:true,evidence:f.first}]});
    if(bad==="tampered-inventory")parsed.entities[1]!.visual+="；改动原完整提案";
    assert.equal(assetDiscoveryPlan(input,parsed,undefined,job.job.id).ok,false);
  }
  assert.equal(listAssetItems({dramaId:f.drama.id}).length,1);assert.equal(count(f.shot.id,"image"),0);
});
for(const disposition of ["approved","approved-prepare","approved-prior-repair","prior-foreign-owner","prior-changed-request","latest-denial","denied","paused","cancelled","foreign-owner","changed-story"]) test(`旧混合清点耗尽保留原回执与预算，仅独立通过后继续：${disposition}`,async()=>{
  await step();const f=mixedInventoryFixture();await step();await step();
  let row=checkpoint(f.episode.id);assert.equal(row.state.assetDiscovery?.input.purpose,"inventory");
  if(disposition==="approved-prepare") {
    run(`UPDATE ${row.table} SET stage='prepare-assets' WHERE id=?`,row.id);
    run("UPDATE episode_pipelines SET stage='prepare-assets' WHERE episode_id=?",f.episode.id);row=checkpoint(f.episode.id);
  }
  const input=row.state.assetDiscovery.input;
  // Establish a real exhausted legacy checkpoint through the same bounded output
  // repair path, including its actual blocked signature and immutable envelopes.
  const invalid={...f.proposal,entities:f.proposal.entities.map((e,i)=>i?e:{...e,quote:"非确认剧情引文"})};
  for(let i=0;i<=3;i++) {
    finish(row.active_job_id,invalid);await step();row=checkpoint(f.episode.id);
    if(i<3){due(row);await step();row=checkpoint(f.episode.id);}
  }
  assert.equal(row.status,"attention");let originalJobId=row.active_job_id;const latestJobId=row.active_job_id,key=`${row.stage}:${f.shot.id}:blocked`;
  if(disposition==="approved-prior-repair" || disposition.startsWith("prior-") || disposition==="latest-denial") {
    originalJobId=JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?",latestJobId)!.input_json).options.assetDiscoveryOutputRepair.sourceJobId;
  }
  // Seed the valid historical output previously rejected by the old decoder.
  finish(originalJobId,f.proposal);row.state.recoveryIssues[key].attempts={technical:3,content:2,paid:1};
  row.state.keyframeRemediationAttempts={[f.shot.id]:{inputSignature:keyframeInputSignature(getShot(f.shot.id)!),attempts:2}};
  run(`UPDATE ${row.table} SET state_json=? WHERE id=?`,toJson(row.state),row.id);
  if(disposition==="paused")pauseEpisodePipeline(f.episode.id);
  if(disposition==="cancelled")cancelEpisodePipeline(f.episode.id);
  if(disposition==="foreign-owner" || disposition==="prior-foreign-owner") {
    const request=JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?",originalJobId)!.input_json);
    request.options.pipelineOwner.runId="another-run";run("UPDATE jobs SET input_json=? WHERE id=?",toJson(request),originalJobId);
  }
  if(disposition==="prior-changed-request") {
    const request=JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?",originalJobId)!.input_json);
    request.prompt+="改过原请求";run("UPDATE jobs SET input_json=? WHERE id=?",toJson(request),originalJobId);
  }
  if(disposition==="latest-denial")finish(latestJobId,{decision:"needs-decision",reason:"实际物件身份不明，不能对应原挂载",entities:[],corrections:[],bindings:[]});
  if(disposition==="changed-story")run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?","纸页已消失",toJson({firstFrame:"空景",lastFrame:"空景"}),f.shot.id);
  const textBefore=count(f.shot.id);await step();await step();row=checkpoint(f.episode.id);
  if(!["approved","approved-prepare","approved-prior-repair","denied"].includes(disposition)) {
    if(disposition==="changed-story") {
      assert.ok(count(f.shot.id)<=textBefore+1,"真实改稿只能重新清点当前输入，不能执行旧挂载核验");
      assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND json_extract(input_json,'$.options.taskRole')='mounted-asset-evidence-audit'",f.shot.id)!.n,0);
    } else assert.equal(count(f.shot.id),textBefore);
    assert.equal(listAssetItems({dramaId:f.drama.id}).length,1);
    assert.notEqual(row.state.recoveryIssues[key].status,"resolved");return;
  }
  assert.ok(row.state.assetDiscovery.proposal);assert.equal(row.state.assetDiscoveryInventoryRecovery.fromJobId,originalJobId);
  assert.equal(row.state.assetDiscoveryInventoryRecovery.latestJobId,latestJobId);
  if(disposition==="approved-prior-repair")assert.deepEqual(JSON.parse(get<any>("SELECT output_json FROM jobs WHERE id=?",latestJobId)!.output_json),{kind:"text",text:toJson(invalid)},"较新无效回执保留原字节");
  assert.equal(row.state.recoveryIssues[key].status,"needs_decision");
  const auditJobId=row.active_job_id;assert.notEqual(auditJobId,originalJobId);
  const approved=disposition.startsWith("approved");
  finish(auditJobId,{approved,reason:"根据确认画面核对纸页用途与对应关系",checks:[{kind:"prop",name:f.item.entityName,valid:approved,evidence:f.first}]});
  await step();row=checkpoint(f.episode.id);
  assert.equal(getShot(f.shot.id)!.prompt,f.first);assert.equal(count(f.shot.id,"image"),0);assert.equal(count(f.shot.id,"video"),0);
  assert.deepEqual(row.state.recoveryIssues[key].attempts,{technical:3,content:2,paid:1});
  if(approved) {
    assert.equal(row.state.recoveryIssues[key].status,"resolved");assert.equal(row.state.recoveryIssues[key].resolutionJobId,auditJobId);
    assert.equal(listAssetItems({dramaId:f.drama.id}).length,2);assert.ok(listShotAssetRefs(f.shot.id).some(ref=>ref.itemId===f.item.id));
    assert.equal(getAssetItem(f.item.id)!.status,"draft");assert.equal(mountedPropIntroductionApproved(f.shot.id,f.item.id),false,"补挂不虚构当前资产批准");
  } else {assert.notEqual(row.state.recoveryIssues[key].status,"resolved");assert.equal(listAssetItems({dramaId:f.drama.id}).length,1);}
  assert.equal(input.inputSignature,row.state.assetDiscoveryInventoryRecovery.inputSignature);
});
function finish(id: string, value: unknown) {
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: typeof value === "string" ? value : toJson(value) }), id);
}
function due(row: ReturnType<typeof checkpoint>) {
  row.state.recoveryIssues[row.state.activeRecoveryKey].nextCheckAt = "2000-01-01T00:00:00Z";
  run(`UPDATE ${row.table} SET state_json=? WHERE id=?`, toJson(row.state), row.id);
}
function count(shotId: string, capability = "text") {
  return get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability=?", shotId, capability)!.n;
}

for (const stage of ["prepare-assets", "write-keyframe-prompts", "generate-keyframes", "write-video-prompts", "generate-videos"]) {
  test(`自动模式 ${stage} 名称待核的缺资产进入原出场核验，不转人工或空转改稿`, async () => {
    await step(); // Initialize the persisted shot scheduler before installing its checkpoint.
    const f = fixture("空景");
    const first = "书案上，一封旧信摊在密档旁。";
    run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", first, toJson({ firstFrame: first, lastFrame: first }), f.shot.id);
    const items = ["第一封神秘来信", "十年密档"].map((name, i) => {
      const item = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: `AUTO${i}`, entityName: name,
        itemType: "prop-master", title: name });
      addShotAssetRef({ shotId: f.shot.id, itemId: item.id }); return item;
    });
    recordAssetCoverageBasis(f.shot.id,"inventory:earlier-complete-receipt");
    if(stage==="write-video-prompts"||stage==="generate-videos"){
      const path=join(directory,`${f.shot.id}-manual.png`);
      copyFileSync(new URL("../../web/public/starforge-hero.png",import.meta.url),path);
      const image=createShotAsset({dramaId:f.drama.id,shotId:f.shot.id,kind:"image",mime:"image/png",path,bytes:100,sha256:f.shot.id});
      const at=new Date().toISOString(),report={version:"keyframe-image-qc-v3",overall:"fail",score:40,
        summary:"原审核误判，用户确认原画面",hardIssues:["原误判"],warnings:[],feedback:"",checkedAt:at,referenceManifest:"",
        continuitySignature:keyframeContinuitySignature(f.shot.id,image.id)};
      run(`INSERT INTO keyframe_image_qc (asset_id,shot_id,status,report_json,error_json,references_json,profile_id,created_at,updated_at,finished_at)
        VALUES (?,?,?, ?,NULL,'[]','text-codex-local',?,?,?)`,image.id,f.shot.id,"failed",toJson(report),at,at,at);
      reviewKeyframeManually(f.shot.id,image.id,{decision:"approve",reason:"用户逐格确认此原画面",confirmed:true,
        expectedSignature:getKeyframeImageQc(image.id)!.reviewSignature});
      assert.equal(getKeyframeImageQc(image.id)!.manualReview?.valid,true);
    }
    run("UPDATE episode_pipelines SET stage=? WHERE episode_id=?", stage, f.episode.id);
    // Simulate a persisted checkpoint already in this phase. Lazy migration of
    // a new parent correctly chooses prepare-assets from its actual frontier.
    run(`INSERT INTO episode_shot_pipelines
      (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at,started_at,finished_at)
      SELECT ?,id,?,episode_id,run_id,'running',?,config_json,'{}',NULL,0,'原阶段检查点',NULL,created_at,updated_at,started_at,NULL
      FROM episode_pipelines WHERE episode_id=?`,newId("spipe"),f.shot.id,stage,f.episode.id);
    const original = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("依赖就绪前不得改写或生成分镜"); };
    try {
      await step(); let row = checkpoint(f.episode.id);
      assert.equal(row.status, "running"); assert.equal(row.stage, stage);
      assert.equal(row.state.activeAction, "asset-discovery");
      assert.equal(row.state.assetDiscovery.input.purpose, "mounted");
      const inventoryId = row.active_job_id;
      finish(inventoryId, { decision: "covered", reason: "两件原道具以本镜短称出场，已挂载但图片待准备", corrections: [],
        entities: items.map(item => ({ kind: "prop", name: item.entityName, quote: first, visual: "原书案上独立纸质物件", reason: "本镜实际可见" })) });
      await step(); row = checkpoint(f.episode.id);
      assert.notEqual(row.active_job_id, inventoryId);assert.ok(row.state.assetDiscovery.proposal);
      finish(row.active_job_id, { approved: true, reason: "唯一旧信与密档分别对应原挂载，未改剧情或合并身份", checks:
        items.map(item => ({ kind: "prop", name: item.entityName, valid: true, evidence: first })) });
      await step();row = checkpoint(f.episode.id);
      assert.equal(row.status, "running");assert.equal(row.state.assetDiscovery, undefined);
      for(const item of items)assert.equal(mountedPropIntroductionApproved(f.shot.id,item.id),true);
      if(stage!=="prepare-assets") {
        await step();row=checkpoint(f.episode.id);
        assert.equal(row.stage,"prepare-assets");assert.equal(row.state.assetRepair.returnStage,stage);
      }
      assert.equal(count(f.shot.id,"image"),0);assert.equal(count(f.shot.id,"video"),0);
      assert.equal(count(f.shot.id),2,"只有原分析与独立核验，未反复抽审");
      assert.equal(getShot(f.shot.id)!.prompt,first);
      const candidates=new Map<string,string>();
      for(const item of items){
        approveAssetDesignBrief(item.id,{prompt:`${item.entityName}：古代纸质档案，沿用原形制，暖黄旧纸、毛笔墨迹，不改变确认剧情。`});
        const path=join(directory,`${item.id}-ready.png`);writeFileSync(path,"existing candidate");
        const asset=createShotAsset({dramaId:f.drama.id,shotId:f.shot.id,kind:"image",mime:"image/png",path,bytes:18,sha256:item.id});
        run("UPDATE assets SET shot_id=NULL,asset_item_id=? WHERE id=?",item.id,asset.id);candidates.set(item.id,asset.id);
      }
      const approved:string[]=[];
      globalThis.fetch=async url=>{
        const item=items.find(item=>String(url).endsWith(`/asset-items/${item.id}/approve`));
        assert.ok(item,`准备原候选以外的调用：${url}`);
        assert.equal(approveAssetItem(item.id,candidates.get(item.id)!).ok,true);approved.push(item.id);
        return Response.json({ok:true});
      };
      for(let i=0;i<3;i++)await step();
      row=checkpoint(f.episode.id);
      assert.deepEqual(approved,items.map(item=>item.id));
      assert.equal(row.status,"running");
      assert.equal(row.stage,stage==="prepare-assets"?"write-keyframe-prompts":stage);
      assert.equal(row.state.assetRepair,undefined);
      assert.equal(count(f.shot.id),2);assert.equal(count(f.shot.id,"image"),0);assert.equal(count(f.shot.id,"video"),0);
    } finally {globalThis.fetch=original;}
  });
}

function mountedScopeFixture() {
  const f = fixture("空景"), first = "书案上，信与按年份排列的记录摊开，木盒和房门留在原位。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", first, toJson({ firstFrame: first, lastFrame: first }), f.shot.id);
  const items = ["第一封神秘来信", "十年密档"].map((entityName, index) => {
    const item = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: `BOUNDED${index}`, entityName,
      itemType: "prop-master", title: entityName });
    addShotAssetRef({ shotId: f.shot.id, itemId: item.id }); return item;
  });
  recordAssetCoverageBasis(f.shot.id, "inventory:original-complete");
  const proposal = { decision: "covered", reason: "只核验原挂载，固定陈设不扩大补建", corrections: [],
    entities: items.map(item => ({ kind: "prop", name: item.entityName, quote: first, visual: "原纸质道具", reason: "本镜实际可见" })) };
  return { ...f, first, items, proposal };
}

test("有效完整清点后的挂载用途核验拒绝新增实体，不改原完整覆盖，必须独立核验", async () => {
  const f = mountedScopeFixture(); await step(); let row = checkpoint(f.episode.id);
  const input = row.state.assetDiscovery.input;
  const coverage = get<any>("SELECT * FROM shot_asset_coverage WHERE shot_id=?", f.shot.id);
  assert.equal(input.purpose, "mounted"); assert.deepEqual(input.mountedTargetIds, f.items.map(item => item.id).sort());
  assert.deepEqual(codexOutputSchemaIssues(requestOf(row.active_job_id).options.codexOutputSchema), []);
  const expanded = { ...f.proposal, entities: [...f.proposal.entities, { kind: "prop", name: "木盒", quote: f.first,
    visual: "可见木盒", reason: "额外陈设" }] };
  assert.throws(() => parseAssetDiscovery(toJson(expanded), input, true), /指定挂载名单/);
  assert.throws(() => parseAssetDiscovery(toJson({ ...f.proposal, decision: "mount" }), input, true), /不能扩展/);
  assert.throws(() => parseAssetDiscovery(toJson({ ...f.proposal, entities: [] }), input, true), /指定挂载名单/);
  assert.throws(() => parseAssetDiscovery(toJson(f.proposal), input), /逐字出场/);
  const original = row.active_job_id; finish(original, f.proposal); await step(); row = checkpoint(f.episode.id);
  assert.equal(requestOf(row.active_job_id).options.taskRole, "mounted-asset-evidence-audit");
  for (const item of f.items) assert.equal(mountedPropIntroductionApproved(f.shot.id, item.id), false);
  finish(row.active_job_id, { approved: true, reason: "信和记录对应指定两个原挂载", checks:
    f.items.map(item => ({ kind: "prop", name: item.entityName, valid: true, evidence: f.first })) });
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.status, "running"); assert.equal(row.state.assetDiscovery, undefined);
  for (const item of f.items) assert.equal(mountedPropIntroductionApproved(f.shot.id, item.id), true);
  assert.deepEqual(get<any>("SELECT * FROM shot_asset_coverage WHERE shot_id=?", f.shot.id), coverage,
    "局部核验不能重新认证完整清点");
  assert.equal(listShotAssetRefs(f.shot.id).length, 2); assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2);
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});

for (const status of ["running", "attention", "detached", "foreign", "cancelled-receipt", "paused", "cancelled"]) test(`旧补资产扩大范围 ${status} 只纠正原自动范围，派发不算恢复成功`, async () => {
  const f = mountedScopeFixture(); await step(); let row = checkpoint(f.episode.id);
  run("UPDATE jobs SET status='cancelled' WHERE id=?", row.active_job_id); // Fixture represents a pre-scope-release checkpoint.
  const input = assetDiscoveryInput(f.shot.id, row.state.assetDiscovery.input.trigger, "inventory");
  const legacy = createJob({ capability: "text", targetType: "shot", targetId: f.shot.id, profileId: "text-codex-local",
    request: { ...assetDiscoveryRequest(input), options: { ...assetDiscoveryRequest(input).options,
      pipelineOwner: { pipelineId: row.parent_pipeline_id, runId: row.run_id, shotNodeId: row.id } } },
    idempotencyKey: `legacy-expanded:${f.shot.id}` }); assert.ok(legacy.ok);
  finish(legacy.job.id, { ...f.proposal, decision: "mount" });
  const key = "generate-keyframes:asset-discovery:" + f.shot.id;
  const issue = { key, runId: row.run_id, inputVersion: input.inputSignature, code: "ASSET_DISCOVERY_INVALID",
    message: "旧完整报告把短称挂载问题扩大成新挂载", category: "technical", action: "poll-original", status: "waiting_provider",
    attempts: { technical: 3, content: 1, paid: 0 }, firstSeenAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    nextCheckAt: "2099-01-01T00:00:00Z" };
  const detached = ["detached", "foreign", "cancelled-receipt"].includes(status);
  const savedStatus = detached ? "attention" : status;
  const blockedKey = `generate-keyframes:${f.shot.id}:blocked`, blockedInputSignature = "original-blocked-shot-input";
  const blocked = { ...issue, key: blockedKey, inputVersion: blockedInputSignature, status: "needs_decision",
    code: detached ? "ASSET_DISCOVERY_JOB_MISSING" : "ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED" };
  if (status === "foreign") {
    const request = requestOf(legacy.job.id); request.options.pipelineOwner.runId = "another-run";
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson(request), legacy.job.id);
  }
  if (status === "cancelled-receipt") run("UPDATE jobs SET status='cancelled' WHERE id=?", legacy.job.id);
  run(`UPDATE ${row.table} SET status=?,stage='generate-keyframes',active_job_id=?,state_json=?,error_json=? WHERE id=?`, savedStatus,
    detached ? null : legacy.job.id, toJson({ activeAction: "asset-discovery", activeTargetId: f.shot.id, assetDiscovery: { input, invalidJobId: legacy.job.id },
      blockedInputSignature, activeRecoveryKey: key, recoveryIssues: { [key]: issue, [blockedKey]: blocked } }),
    toJson({ code: detached ? "ASSET_DISCOVERY_JOB_MISSING" : "ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED", message: issue.message }), row.id);
  run("UPDATE episode_pipelines SET status=? WHERE id=?", savedStatus, row.parent_pipeline_id);
  await step(); row = checkpoint(f.episode.id);
  if (["foreign", "cancelled-receipt"].includes(status)) {
    assert.equal(row.status, "attention"); assert.equal(row.active_job_id, null);
    assert.equal(row.state.assetDiscoveryScopeRepair, undefined); assert.deepEqual(row.state.recoveryIssues[key], issue); return;
  }
  if (["paused", "cancelled"].includes(status)) {
    assert.equal(row.status, status); assert.equal(row.active_job_id, legacy.job.id); assert.deepEqual(row.state.recoveryIssues[key], issue); return;
  }
  assert.equal(row.status, "running"); assert.equal(row.state.assetDiscovery.input.purpose, "mounted");
  assert.equal(row.state.assetDiscoveryScopeRepair.fromJobId, legacy.job.id);
  assert.deepEqual(row.state.recoveryIssues[key], issue, "新派发不能把旧技术故障记成成功或清预算");
  assert.deepEqual(row.state.recoveryIssues[blockedKey], blocked, "新派发不能结清界面原阻断提示");
  finish(row.active_job_id, f.proposal); await step(); row = checkpoint(f.episode.id);
  const auditId = row.active_job_id;
  finish(auditId, { approved: true, reason: "按当前剧情独立核验原指定物件", checks:
    f.items.map(item => ({ kind: "prop", name: item.entityName, valid: true, evidence: f.first })) });
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.state.recoveryIssues[key].status, "resolved"); assert.equal(row.state.recoveryIssues[key].resolutionJobId, auditId);
  assert.deepEqual(row.state.recoveryIssues[key].attempts, issue.attempts);
  assert.equal(row.state.recoveryIssues[blockedKey].status, "resolved");
  assert.equal(row.state.recoveryIssues[blockedKey].resolutionJobId, auditId);
  assert.deepEqual(row.state.recoveryIssues[blockedKey].attempts, blocked.attempts);
  assert.equal(listShotAssetRefs(f.shot.id).length, 2); assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2);
});

for (const scenario of ["valid", "changed-story", "retained-history", "replaced-proof", "foreign-audit", "later-refusal", "paused"]) test(`已通过局部核验后的旧提示 ${scenario} 仅凭当前原回执结清，不打断在途视频`, async () => {
  const f = mountedScopeFixture(); await step(); let row = checkpoint(f.episode.id);
  finish(row.active_job_id, f.proposal); await step(); row = checkpoint(f.episode.id);
  const auditId = row.active_job_id, input = row.state.assetDiscovery.input;
  finish(auditId, { approved: true, reason: "原挂载出场明确", checks:
    f.items.map(item => ({ kind: "prop", name: item.entityName, valid: true, evidence: f.first })) });
  await step(); row = checkpoint(f.episode.id);
  assert.equal(mountedPropIntroductionApproved(f.shot.id, f.items[0]!.id), true);
  const upgradedAt = "2026-01-01T00:01:00Z", blockedInputSignature = "saved-original-blocked-input";
  const key = `generate-keyframes:${f.shot.id}:blocked`;
  const blocked = { key, runId: row.run_id, inputVersion: blockedInputSignature, code: "ASSET_DISCOVERY_JOB_MISSING",
    message: "已脱挂的旧文字任务需要人工核对", category: "input", action: "ask-user", status: "needs_decision",
    attempts: { technical: 3, content: 1, paid: 0 }, firstSeenAt: "2026-01-01T00:00:00Z",
    updatedAt: scenario === "later-refusal" ? "2026-01-01T00:02:00Z" : "2026-01-01T00:00:00Z" };
  const video = createJob({ capability: "video", targetType: "shot", targetId: f.shot.id,
    profileId: "video-jimeng-browser", request: { prompt: "原已提交视频" } }); assert.ok(video.ok);
  run("UPDATE jobs SET status='running' WHERE id=?", video.job.id);
  run(`UPDATE ${row.table} SET stage='generate-videos',active_job_id=?,state_json=? WHERE id=?`, video.job.id,
    toJson({ ...row.state, blockedInputSignature, recoveryIssues: { [key]: blocked }, assetDiscoveryScopeRepair: {
      fromJobId: "original-successful-analysis", fromInputSignature: "original-full-inventory", inputSignature: input.inputSignature, upgradedAt } }), row.id);
  if (scenario === "changed-story") run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", "纸页不再可见。", "{}", f.shot.id);
  if (scenario === "replaced-proof") {
    const spec = JSON.parse(getShot(f.shot.id)!.specJson); delete spec.mountedStoryEvidence;
    run("UPDATE shots SET spec_json=? WHERE id=?", toJson(spec), f.shot.id);
    assert.equal(mountedPropIntroductionApproved(f.shot.id,f.items[0]!.id),false);
  }
  if (scenario === "retained-history") {
    const spec = JSON.parse(getShot(f.shot.id)!.specJson);
    run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", "纸页已收起。", toJson({ ...spec, firstFrame: "纸页已收起。", lastFrame: "纸页已收起。" }), f.shot.id);
    assert.equal(mountedPropIntroductionApproved(f.shot.id, f.items[0]!.id), false, "原成功核验不能授予新剧情出场");
    const later = { ...blocked, key: `generate-videos:${f.shot.id}:blocked`, inputVersion: "new-story-input", updatedAt: "2026-01-01T00:02:00Z" };
    const current = checkpoint(f.episode.id);
    run(`UPDATE ${row.table} SET state_json=? WHERE id=?`, toJson({ ...current.state, recoveryIssues: { ...current.state.recoveryIssues, [later.key]: later } }), row.id);
  }
  if (scenario === "foreign-audit") {
    const request = requestOf(auditId); request.options.pipelineOwner.runId = "foreign-run";
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson(request), auditId);
  }
  if (scenario === "paused") run("UPDATE episode_pipelines SET status='paused' WHERE id=?", row.parent_pipeline_id);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { assert.fail("元数据结清不能发起新生成或回收请求"); };
  try { await step(); } finally { globalThis.fetch = originalFetch; }
  row = checkpoint(f.episode.id);
  assert.equal(row.active_job_id, video.job.id); assert.equal(get<any>("SELECT status FROM jobs WHERE id=?", video.job.id)!.status, "running");
  assert.equal(count(f.shot.id, "video"), 1); assert.equal(count(f.shot.id, "image"), 0);
  if (!["valid", "retained-history", "replaced-proof", "changed-story"].includes(scenario)) assert.deepEqual(row.state.recoveryIssues[key], blocked);
  else {
    assert.equal(row.state.recoveryIssues[key].status, "resolved");
    assert.equal(row.state.recoveryIssues[key].resolutionJobId, auditId);
    assert.deepEqual(row.state.recoveryIssues[key].attempts, blocked.attempts);
    if (scenario === "retained-history") assert.equal(row.state.recoveryIssues[`generate-videos:${f.shot.id}:blocked`].status, "needs_decision",
      "历史计算恢复不能结清新剧情问题");
  }
});

test("局部挂载核验期间确认剧情变化不能认证完整覆盖或应用迟到核验", async () => {
  const f = mountedScopeFixture(); await step(); let row = checkpoint(f.episode.id);
  const original = row.active_job_id;
  finish(original, f.proposal); await step(); row = checkpoint(f.episode.id); const auditId = row.active_job_id;
  finish(auditId, { approved: true, reason: "原输入物件成立", checks:
    f.items.map(item => ({ kind: "prop", name: item.entityName, valid: true, evidence: f.first })) });
  const changed = "房门关闭，人物离开，纸页不再可见。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", changed, toJson({ firstFrame: changed, lastFrame: changed }), f.shot.id);
  await step(); assert.equal(assetCoverageBasis(f.shot.id), "stale");
  for (const item of f.items) assert.equal(mountedPropIntroductionApproved(f.shot.id, item.id), false);
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});

test("局部挂载核验期间共享资产就绪保留原文字回执，未通过的报告不因唤醒记成功", async () => {
  const f = mountedScopeFixture(); await step(); let row = checkpoint(f.episode.id);
  const original = row.active_job_id, input = row.state.assetDiscovery.input;
  finish(original, { ...f.proposal, entities: [] }); // An actual invalid successful text receipt remains immutable.
  const key = `generate-keyframes:asset-discovery:${f.shot.id}`;
  const issue = { key, runId: row.run_id, inputVersion: input.inputSignature, code: "ASSET_DISCOVERY_INVALID",
    message: "原指定名单遗漏", category: "technical", action: "poll-original", status: "waiting_provider",
    attempts: { technical: 3, content: 0, paid: 0 }, firstSeenAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    nextCheckAt: "2099-01-01T00:00:00Z" };
  run(`UPDATE ${row.table} SET status='attention',stage='generate-keyframes',state_json=?,error_json=? WHERE id=?`,
    toJson({ activeAction: "asset-discovery", activeTargetId: f.shot.id, assetDiscovery: { input, invalidJobId: original },
      blockedInputSignature: "original-signature-before-shared-reference-ready", activeRecoveryKey: key, recoveryIssues: { [key]: issue } }),
    toJson({ code: "ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED", message: issue.message }), row.id);
  run("UPDATE episode_pipelines SET status='attention' WHERE id=?", row.parent_pipeline_id);
  const item = f.items[0]!;
  approveAssetDesignBrief(item.id, { prompt: "原信件形制：古代纸质，暖黄色纸面，原墨迹，不改变剧情和身份。" });
  const path = join(directory, `${item.id}-shared-ready.png`); writeFileSync(path, "existing valid candidate");
  const asset = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path, bytes: 24, sha256: item.id });
  run("UPDATE assets SET shot_id=NULL,asset_item_id=? WHERE id=?", item.id, asset.id);
  assert.equal(approveAssetItem(item.id, asset.id).ok, true);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.status, "running"); assert.equal(row.stage, "generate-keyframes"); assert.equal(row.active_job_id, original);
  assert.equal(row.state.assetDiscovery.input.purpose, "mounted"); assert.deepEqual(row.state.recoveryIssues[key], issue);
  assert.equal(count(f.shot.id), 1); assert.equal(mountedPropIntroductionApproved(f.shot.id, item.id), false);
});

for(const status of ["attention","paused","cancelled"])test(`旧缺资产 ${status} 按保存自动意图接回且保护明确暂停/取消`,async()=>{
  const f=fixture("空景");
  const first="书案上，一封旧信展开。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?",first,toJson({firstFrame:first,lastFrame:first}),f.shot.id);
  const item=createAssetItem({dramaId:f.drama.id,kind:"prop",entityCode:"AUTORECONNECT",entityName:"第一封神秘来信",itemType:"prop-master",title:"第一封神秘来信"});
  addShotAssetRef({shotId:f.shot.id,itemId:item.id});
  run("UPDATE episode_pipelines SET status=?,error_json=? WHERE episode_id=?",status,
    toJson({code:"KEYFRAME_ASSET_COVERAGE_BLOCKED",message:"请补齐挂载资产"}),f.episode.id);
  await step();const row=checkpoint(f.episode.id);
  assert.equal(row.status,status==="attention"?"running":status);
  assert.equal(count(f.shot.id),status==="attention"?1:0);
  if(status==="attention")assert.equal(row.state.activeAction,"asset-discovery");
});

for(const mode of ["keyframe-gated","assembly"])test(`自动缺资产迁移不扩展 ${mode} 的原生产授权`,async()=>{
  const f=fixture("空景");const item=createAssetItem({dramaId:f.drama.id,kind:"prop",entityCode:"SCOPED",entityName:"空景",itemType:"prop-master",title:"空景"});
  addShotAssetRef({shotId:f.shot.id,itemId:item.id});
  const row=get<any>("SELECT config_json FROM episode_pipelines WHERE episode_id=?",f.episode.id),config=JSON.parse(row.config_json);
  if(mode==="assembly")config.runScope="assembly";else config.executionMode=mode;
  run("UPDATE episode_pipelines SET status='attention',config_json=?,error_json=? WHERE episode_id=?",toJson(config),toJson({code:"KEYFRAME_ASSET_COVERAGE_BLOCKED"}),f.episode.id);
  await step();assert.equal(checkpoint(f.episode.id).status,"attention");assert.equal(count(f.shot.id),0);
});

for (const approved of [true, false]) test(`重复人物清点否决自动接回独立整理，审核${approved ? "通过后重新清点并准备" : "否决保留引用且不循环"}`, async () => {
  const f = fixture("小吏");
  run("UPDATE shots SET spec_json=? WHERE id=?", toJson({ firstFrame: f.prompt, lastFrame: f.prompt }), f.shot.id);
  const people = ["军报誊抄小吏", "小吏"].flatMap((entityName, index) =>
    (["identity-face", "stage-outfit"] as const).map(itemType => {
      const item = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: `CLERK${index}`, entityName,
        itemType, title: entityName, specJson: toJson({ provenance: { source: "shot-asset-mounting", createdAs: "draft" },
          一致性理由: "同一名走入客舱的小吏" }) });
      assert.ok(addShotAssetRef({ shotId: f.shot.id, itemId: item.id }).ok);
      if (!index) run("UPDATE asset_items SET status='approved' WHERE id=?", item.id);
      return item;
    }));
  await step(); let row = checkpoint(f.episode.id);
  const original = row.active_job_id;
  assert.ok(original, JSON.stringify(row));
  finish(original, { decision: "needs-decision", reason: "两套小吏参考无法唯一对应", entities: [], corrections: [] });
  await step(); row = checkpoint(f.episode.id);
  assert.equal(requestOf(row.active_job_id).options.taskRole, "mounted-asset-reconciliation");
  assert.equal(row.state.assetDiscovery.reconciliation.context.version, 2);
  const proposal = { decision: "reconcile", reason: "同一个入舱小吏的重复参考", groups: [{ name: "小吏",
    keepItemId: people[0]!.id, companionItemIds: [people[1]!.id], duplicateItemIds: [people[2]!.id, people[3]!.id],
    quote: f.prompt, reason: "确认画面中同一入舱者，保留原正式参考对" }] };
  finish(row.active_job_id, proposal); await step(); row = checkpoint(f.episode.id);
  assert.equal(requestOf(row.active_job_id).options.taskRole, "mounted-asset-reconciliation-audit");
  assert.equal(listShotAssetRefs(f.shot.id).length, 4); assert.equal(assetCoverageBasis(f.shot.id), "unknown");
  finish(row.active_job_id, { approved, reason: approved ? "同一具体入舱者，参考成对对应" : "无法确认同一角色", checks: [
    { name: "小吏", valid: approved, evidence: "已逐项核对当前入舱动作、身份来源和两套面部全身的对应" }] });
  await step(); row = checkpoint(f.episode.id);
  if (approved) {
    assert.equal(listShotAssetRefs(f.shot.id).length, 2);
    assert.equal(assetCoverageBasis(f.shot.id), "unknown", "整理完成不能伪造完整覆盖");
    assert.equal(requestOf(row.active_job_id).options.taskRole, "runtime-asset-discovery");
    assert.equal(row.state.assetDiscovery.input.mounted.length, 2);
    const nextInventory = row.active_job_id;
    await step(); assert.equal(checkpoint(f.episode.id).active_job_id, nextInventory, "等待同一重新清点任务");
    finish(nextInventory, { decision: "covered", reason: "唯一人物参考已齐，仍需准备图片", entities: [
      { name: "小吏", kind: "character", quote: f.prompt, visual: "本镜唯一小吏", reason: "确认本镜出场" }], corrections: [] });
    await step(); await step(); row = checkpoint(f.episode.id);
    assert.equal(row.stage, "prepare-assets", JSON.stringify(row));
  } else {
    assert.equal(row.status, "attention"); assert.equal(listShotAssetRefs(f.shot.id).length, 4);
    const jobs = count(f.shot.id); await step(); await step(); assert.equal(count(f.shot.id), jobs);
    resumeEpisodePipeline(f.episode.id); await step(); await step();
    assert.equal(count(f.shot.id), jobs, "相同输入点击继续也不得重新抽取身份审核直到通过");
  }
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 4, "不删除资产或自动全剧合并");
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});

test("修正 Codex 路径后仅明确续跑重放原资产分析文本，不改确认剧情、不扣内容次数、不生图", async () => {
  const f = fixture(); await step(); let row = checkpoint(f.episode.id);
  const originalJob = row.active_job_id, request = requestOf(originalJob), originalShot = getShot(f.shot.id);
  const error = { code: "CODEX_RUNTIME_UNAVAILABLE", retryable: false,
    message: "Error: Codex 运行时路径无效：C:\\removed\\codex.exe。请配置已验证的 CLI 绝对路径。" };
  run("UPDATE jobs SET status='failed',output_json=NULL,error_json=? WHERE id=?",toJson(error),originalJob);
  await step(); row = checkpoint(f.episode.id); assert.equal(row.status,"attention");
  const budgets = row.state.keyframeRemediationAttempts, before = count(f.shot.id);
  await step(); assert.equal(count(f.shot.id),before,"配置错误不自动重放");
  resumeEpisodePipeline(f.episode.id); row = checkpoint(f.episode.id);
  assert.equal(row.state.recoveryIssues[row.state.activeRecoveryKey].code,"TEXT_CONFIGURATION_RESUME");
  assert.deepEqual(row.state.keyframeRemediationAttempts,budgets);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(count(f.shot.id),before+1); assert.notEqual(row.active_job_id,originalJob);
  const retry = requestOf(row.active_job_id);
  assert.equal(retry.prompt,request.prompt); assert.equal(retry.options.retryOfJobId,originalJob);
  assert.deepEqual(getShot(f.shot.id),originalShot);
  await step(); assert.equal(count(f.shot.id),before+1,"同一次恢复只重放一个文本请求");
  assert.equal(count(f.shot.id,"image"),0); assert.equal(count(f.shot.id,"video"),0);
  assert.equal(get<any>("SELECT status FROM jobs WHERE id=?",originalJob).status,"failed");
});

for (const invalid of ["foreign-run","changed-input","existing-result"] as const)
test(`原配置失败 ${invalid} 时明确续跑也不重放资产分析`,async()=>{
  const f=fixture();await step();let row=checkpoint(f.episode.id);const jobId=row.active_job_id;
  run("UPDATE jobs SET status='failed',output_json=NULL,error_json=? WHERE id=?",toJson({code:"CODEX_RUNTIME_UNAVAILABLE",retryable:false,
    message:"Codex 运行时路径无效：C:\\removed\\codex.exe"}),jobId);
  await step();row=checkpoint(f.episode.id);
  if(invalid==="foreign-run") { const input=requestOf(jobId);input.options.pipelineOwner.runId="other-run";run("UPDATE jobs SET input_json=? WHERE id=?",toJson(input),jobId); }
  if(invalid==="changed-input")run("UPDATE shots SET prompt=? WHERE id=?","确认剧情已改成空景，没有人物。",f.shot.id);
  if(invalid==="existing-result")run("UPDATE jobs SET output_json=? WHERE id=?",toJson({kind:"text",text:"已有回执结果"}),jobId);
  const before=count(f.shot.id);resumeEpisodePipeline(f.episode.id);row=checkpoint(f.episode.id);
  assert.notEqual(row.state.recoveryIssues?.[row.state.activeRecoveryKey]?.code,"TEXT_CONFIGURATION_RESUME");
  assert.equal(count(f.shot.id),before);assert.equal(count(f.shot.id,"image"),0);
});
function requestOf(id: string) { return JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", id)!.input_json); }

for (const approved of [true, false]) test(`旧名称否决明确续跑进入新版提案和独立核验，而非重读旧否决：${approved}`, async () => {
  const f = fixture("空景"); const first = "纸页已经展开在桌上。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", first, toJson({ firstFrame: first, lastFrame: first }), f.shot.id);
  const item = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "PAPER", entityName: "东宫消息纸页", itemType: "prop-master", title: "纸页" });
  addShotAssetRef({ shotId: f.shot.id, itemId: item.id }); await step(); let row = checkpoint(f.episode.id);
  const originalId = row.active_job_id, currentRequest = requestOf(originalId);
  const legacy = assetDiscoveryRequest(row.state.assetDiscovery.input, 1);
  run("UPDATE jobs SET input_json=? WHERE id=?", toJson({ ...legacy, options: { ...currentRequest.options, ...legacy.options, assetDiscoveryPolicyVersion: undefined } }), originalId);
  finish(originalId, { decision: "needs-decision", reason: "纸页与东宫消息纸页没有登记别名", entities: [], corrections: [] });
  const originalJob = get<any>("SELECT * FROM jobs WHERE id=?", originalId), originalItem = getAssetItem(item.id);
  run(`UPDATE ${row.table} SET status='attention',error_json=? WHERE id=?`, toJson({ code: "ASSET_DISCOVERY_DECISION", message: "名称待确认" }), row.id);
  run("UPDATE episode_pipelines SET status='attention' WHERE episode_id=?", f.episode.id);
  resumeEpisodePipeline(f.episode.id); await step(); row = checkpoint(f.episode.id);
  assert.notEqual(row.active_job_id, originalId, "不能把旧成功否决当作新的恢复工作");
  assert.equal(requestOf(row.active_job_id).options.assetDiscoveryPolicyVersion, 3);
  assert.match(requestOf(row.active_job_id).prompt, /不要求资产主名逐字出现/);
  const proposalId = row.active_job_id; await step(); assert.equal(count(f.shot.id), 2);
  finish(proposalId, { decision: "covered", reason: "本镜已挂载纸页的身份提案，等待独立核验", entities: [
    { kind: "prop", name: item.entityName, quote: first, visual: "一份纸页", reason: "桌上展开的消息" }], corrections: [] });
  await step(); row = checkpoint(f.episode.id);
  assert.equal(requestOf(row.active_job_id).options.taskRole, "mounted-asset-evidence-audit");
  assert.equal(assetCoverageBasis(f.shot.id), "unknown");
  finish(row.active_job_id, { approved, reason: approved ? "有完整对应依据" : "不能确认同一份消息", checks: [
    { kind: "prop", name: item.entityName, valid: approved, evidence: "核对本镜桌上展开纸页与已有挂载用途" }] });
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.status, approved ? "running" : "attention");
  assert.equal(assetCoverageBasis(f.shot.id), approved ? "current" : "unknown");
  assert.deepEqual(getAssetItem(item.id), originalItem, "不合并全剧别名、不批准草稿");
  assert.deepEqual(get<any>("SELECT * FROM jobs WHERE id=?", originalId), originalJob);
  assert.equal(count(f.shot.id), 3); assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
  if (approved) {
    await step(); row = checkpoint(f.episode.id);
    assert.equal(row.stage, "prepare-assets", "核验通过后必须实际进入资产准备，不能只改运行状态");
    assert.equal(row.state.assetRepair.returnStage, "generate-keyframes");
  }
  if (!approved) { resumeEpisodePipeline(f.episode.id); await step(); assert.equal(count(f.shot.id), 3, "独立否决不能再次升级或无界重试"); }
});

for (const stop of ["paused", "cancelled", "foreign-owner", "changed-input", "current-policy"] as const)
test(`名称疑义升级尊重 ${stop}，不绕过旧任务归属或持续重试`, async () => {
  const f = fixture("空景"), first = "纸页已经展开在桌上。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", first, toJson({ firstFrame: first }), f.shot.id);
  const item = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "PAPER", entityName: "东宫消息纸页", itemType: "prop-master", title: "纸页" });
  addShotAssetRef({ shotId: f.shot.id, itemId: item.id }); await step(); let row = checkpoint(f.episode.id);
  const id = row.active_job_id, request = requestOf(id);
  if (stop !== "current-policy") {
    const legacy = assetDiscoveryRequest(row.state.assetDiscovery.input, 1);
    const options = { ...request.options, ...legacy.options }; delete options.assetDiscoveryPolicyVersion;
    if (stop === "foreign-owner") options.pipelineOwner.runId = "other-run";
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson({ ...legacy, options }), id);
  }
  finish(id, { decision: "needs-decision", reason: "两个物件用途冲突，无法判定", entities: [], corrections: [] });
  if (stop === "paused") pauseEpisodePipeline(f.episode.id);
  if (stop === "cancelled") cancelEpisodePipeline(f.episode.id);
  if (stop === "changed-input") run("UPDATE shots SET prompt='空房间',spec_json=? WHERE id=?", toJson({ firstFrame: "空房间" }), f.shot.id);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(count(f.shot.id), 1); assert.equal(count(f.shot.id, "image"), 0);
  if (stop === "current-policy") {
    assert.equal(row.status, "attention");
    for (let i = 0; i < 3; i++) { resumeEpisodePipeline(f.episode.id); await step(); }
    assert.equal(count(f.shot.id), 1, "实质疑义仍交人工，重复继续不能清空历史结论");
  }
  assert.equal(getAssetItem(item.id)!.status, "draft");
});

async function appearanceFixture(stage = "generate-keyframes") {
  const f = fixture("桌案");
  const previousEpisode = createEpisode({ dramaId: f.drama.id, code: "E00", title: "侯府" });
  const previous = createShot({ episodeId: previousEpisode.id, code: "SH006", title: "密报", prompt: "侯府，苏靖坐在桌案后。",
    specJson: toJson({ firstFrame: "侯府，苏靖坐在桌案后。" }) });
  const first = "摄政王府室内，苏昭宁和谢沉渊相对坐在桌案两侧，纸在桌面。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", first, toJson({ firstFrame: first, lastFrame: first }), f.shot.id);
  const sourceLocation = createAssetItem({ dramaId: f.drama.id, kind: "location", entityCode: "HOUSE1", entityName: "侯府", itemType: "location-master", title: "侯府" });
  const location = createAssetItem({ dramaId: f.drama.id, kind: "location", entityCode: "HOUSE2", entityName: "摄政王府室内", itemType: "location-master", title: "王府" });
  const table = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "TABLE", entityName: "桌案", itemType: "prop-master", title: "木案",
    prompt: "侯府深褐木案，无龙纹，相对尺度可供纸张展开。", specJson: toJson({ 一致性: "single-shot",
      provenance: { source: "shot-asset-mounting", createdAs: "draft", firstShotId: previous.id } }) });
  addShotAssetRef({ shotId: previous.id, itemId: sourceLocation.id }); addShotAssetRef({ shotId: previous.id, itemId: table.id });
  addShotAssetRef({ shotId: f.shot.id, itemId: location.id }); addShotAssetRef({ shotId: f.shot.id, itemId: table.id });
  const path = join(directory, table.id + ".png"); writeFileSync(path, Buffer.from("table reference"));
  const asset = createShotAsset({ dramaId: f.drama.id, shotId: previous.id, kind: "image", mime: "image/png", path, bytes: 15, sha256: "table" });
  run("UPDATE assets SET asset_item_id=? WHERE id=?", table.id, asset.id); run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", asset.id, table.id);
  run("UPDATE episode_pipelines SET stage=? WHERE episode_id=?", stage, f.episode.id);
  await step(); const row = checkpoint(f.episode.id);
  assert.equal(requestOf(row.active_job_id).options.taskRole, "prop-appearance");
  const proposal = { decision: "apply", reason: "核对造型，不证明两地同一件家具", actions: [{ itemId: table.id, action: "scene-variant", mention: "桌案", quote: first,
    reason: "本镜相对坐姿需要独立宽面桌案，不改原侯府正式造型", visual: "摄政王府独立宽面木桌案，深褐硬木四腿，无龙纹，适应两侧相对座位与纸张接触关系，独立完整道具无人物。" }] };
  return { ...f, previous, table, location, first, proposal, row };
}
for (const stage of ["prepare-assets", "generate-keyframes"]) test(`${stage} 自动进行造型提案与独立审核，场景版回流准备，不修改共享原图`, async () => {
  const f = await appearanceFixture(stage), original = getAssetItem(f.table.id), refs = listShotAssetRefs(f.previous.id);
  finish(f.row.active_job_id, f.proposal); await step(); let row = checkpoint(f.episode.id);
  assert.equal(requestOf(row.active_job_id).options.taskRole, "prop-appearance-audit");
  assert.deepEqual(requestOf(row.active_job_id).referenceImages, requestOf(f.row.active_job_id).referenceImages);
  finish(row.active_job_id, { approved: true, reason: "方案与实际当前用途相容", checks: [{ itemId: f.table.id, valid: true,
    evidence: "已核对原案比例、造型和当前相对座位关系，仅当前场景版需要独立造型。" }] });
  await step(); row = checkpoint(f.episode.id); assert.equal(row.stage, "prepare-assets"); assert.equal(row.state.assetDiscovery, undefined);
  const ref = listShotAssetRefs(f.shot.id).find(ref => ref.item?.kind === "prop")!;
  assert.notEqual(ref.itemId, f.table.id); assert.equal(ref.ready, false); assert.equal(propAssetPreparationIssue(ref.itemId, new Set([f.shot.id])), null);
  assert.deepEqual(getAssetItem(f.table.id), original); assert.deepEqual(listShotAssetRefs(f.previous.id), refs);
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});
test("相容同类家具经独立审核复用，不用补图证明物理同一性", async () => {
  const f = await appearanceFixture(); f.proposal.actions[0]!.action = "reuse-form"; f.proposal.actions[0]!.visual = "";
  const items = listAssetItems({ dramaId: f.drama.id }); finish(f.row.active_job_id, f.proposal); await step(); let row = checkpoint(f.episode.id);
  finish(row.active_job_id, { approved: true, reason: "两府使用相容木案，不是同一家具证明", checks: [{ itemId: f.table.id, valid: true, evidence: "实际木案形制与本镜用途相容，地点名不同不要求新图。" }] });
  await step(); row = checkpoint(f.episode.id); assert.equal(row.state.assetDiscovery, undefined); assert.equal(row.stage, "generate-keyframes");
  assert.deepEqual(listAssetItems({ dramaId: f.drama.id }), items); assert.equal(count(f.shot.id, "image"), 0);
});
for (const change of ["pause", "cancel", "story", "source", "run", "human-approval"] as const) test(`场景造型审核期间 ${change} 隔离迟到结论`, async () => {
  const f = await appearanceFixture(); finish(f.row.active_job_id, f.proposal); await step(); const row = checkpoint(f.episode.id);
  finish(row.active_job_id, { approved: true, reason: "原方案审核通过", checks: [{ itemId: f.table.id, valid: true, evidence: "仅原输入形制和使用关系核验通过，不适用于新剧情。" }] });
  if (change === "pause") pauseEpisodePipeline(f.episode.id);
  if (change === "cancel") cancelEpisodePipeline(f.episode.id);
  if (change === "story") run("UPDATE shots SET prompt='当前用途已改' WHERE id=?", f.shot.id);
  if (change === "source") run("UPDATE asset_items SET prompt='原造型已改' WHERE id=?", f.table.id);
  if (change === "run") run(`UPDATE ${row.table} SET run_id='new-run' WHERE id=?`, row.id);
  if (change === "human-approval") (await import("../shots/prop-continuity.ts")).setPropContinuityApproval(f.shot.id, true);
  const refs = listShotAssetRefs(f.shot.id), items = listAssetItems({ dramaId: f.drama.id }); await step();
  assert.deepEqual(listShotAssetRefs(f.shot.id), refs); assert.deepEqual(listAssetItems({ dramaId: f.drama.id }), items);
  assert.equal(count(f.shot.id, "image"), 0);
});
test("造型审核有效否决保留原资产、明确本镜特批入口；不重试到通过", async () => {
  const f = await appearanceFixture(); finish(f.row.active_job_id, f.proposal); await step(); let row = checkpoint(f.episode.id);
  finish(row.active_job_id, { approved: false, reason: "当前形制依据仍有真实歧义", checks: [{ itemId: f.table.id, valid: false, evidence: "当前用途不足以支持所提新造型，不能改变已有物件。" }] });
  const refs = listShotAssetRefs(f.shot.id); await step(); row = checkpoint(f.episode.id);
  assert.equal(row.status, "attention"); assert.match(row.error_json, /人工特批/u); assert.deepEqual(listShotAssetRefs(f.shot.id), refs);
  const jobs = count(f.shot.id); await step(); await step(); assert.equal(count(f.shot.id), jobs); assert.equal(count(f.shot.id, "image"), 0);
});
test("造型报告具体格式诊断与技术超时分别恢复，保留原图片，不扣内容预算", async () => {
  const f = await appearanceFixture(); finish(f.row.active_job_id, "{bad"); await step(); let row = checkpoint(f.episode.id);
  due(row); await step(); row = checkpoint(f.episode.id); const request = requestOf(row.active_job_id);
  assert.equal(request.options.assetDiscoveryOutputRepair.attempt, 1); assert.deepEqual(request.referenceImages, requestOf(f.row.active_job_id).referenceImages);
  run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_TIMEOUT", retryable: true, message: "原报告执行超时" }), row.active_job_id);
  await step(); row = checkpoint(f.episode.id); due(row); await step(); row = checkpoint(f.episode.id);
  assert.equal(requestOf(row.active_job_id).options.assetDiscoveryOutputRepair.attempt, 1);
  assert.deepEqual(requestOf(row.active_job_id).referenceImages, request.referenceImages);
  finish(row.active_job_id, f.proposal); await step(); row = checkpoint(f.episode.id);
  assert.equal(requestOf(row.active_job_id).options.taskRole, "prop-appearance-audit"); assert.equal(row.state.keyframeRemediationAttempts, undefined);
  assert.equal(count(f.shot.id, "image"), 0);
});

async function reconciliationFixture() {
  const f = fixture("两纸");
  const first = "刚写完的纸放在桌面，旧纸片仍在谢沉渊手中。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", first, toJson({ firstFrame: first, lastFrame: first }), f.shot.id);
  const names = ["苏昭宁新写纸页", "十年前旧纸片", "刚写完的纸", "旧纸片"];
  const items = names.map((entityName, i) => createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: `RP${i}`,
    entityName, itemType: "prop-master", title: entityName, specJson: toJson({ provenance: { source: "shot-asset-mounting", createdAs: "draft" } }) }));
  items.forEach(item => addShotAssetRef({ shotId: f.shot.id, itemId: item.id }));
  const otherEpisode = createEpisode({ dramaId: f.drama.id, code: "E99", title: "共享纸" });
  const other = createShot({ episodeId: otherEpisode.id, code: "SH008", title: "后镜", prompt: first });
  items.slice(0, 2).forEach(item => addShotAssetRef({ shotId: other.id, itemId: item.id }));
  await step(); let row = checkpoint(f.episode.id); const original = row.active_job_id;
  const inventory = { decision: "covered", reason: "两纸分别有重复名称，挂载已覆盖；不把同字迹两纸合并", corrections: [],
    entities: items.slice(2).map(item => ({ kind: "prop", name: item.entityName, quote: first, reason: "本镜实际可见", visual: "按照各自来源显示两张纸" })) };
  finish(original, inventory); const originalReceipt = get("SELECT * FROM jobs WHERE id=?", original);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.status, "running"); assert.equal(requestOf(row.active_job_id).options.taskRole, "mounted-asset-reconciliation");
  const proposal = { decision: "reconcile", reason: "各名称对应同一物件但两纸不同", groups: items.slice(2).map((item, i) => ({
    name: item.entityName, keepItemId: items[i]!.id, duplicateItemIds: [item.id], quote: first,
    reason: i ? "谢沉渊手中十年前烧痕旧纸，不是新纸" : "现场刚写完的新纸，不是十年前旧纸" })) };
  return { ...f, items, other, row, proposal, original, originalReceipt };
}
test("真实四纸挂载形态：自动提案→独立核验→两纸准备，原清点和其他镜挂载保留", async () => {
  const f = await reconciliationFixture(), refs = listShotAssetRefs(f.other.id), items = listAssetItems({ dramaId: f.drama.id });
  finish(f.row.active_job_id, f.proposal); await step(); let row = checkpoint(f.episode.id);
  assert.equal(requestOf(row.active_job_id).options.taskRole, "mounted-asset-reconciliation-audit");
  assert.equal(listShotAssetRefs(f.shot.id).length, 4, "仅提案不能撤挂");
  finish(row.active_job_id, { approved: true, reason: "两纸来源、持有人、年代不同，各组确为同物", checks: f.proposal.groups.map(group => ({
    name: group.name, valid: true, evidence: group.reason + "，各名称在本镜动作中指向同一实际物件。" })) });
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.stage, "prepare-assets"); assert.equal(row.state.assetDiscovery, undefined);
  assert.deepEqual(row.state.assetRepair.itemIds.sort(), f.items.slice(0, 2).map(item => item.id).sort());
  assert.deepEqual(listShotAssetRefs(f.other.id), refs); assert.deepEqual(listAssetItems({ dramaId: f.drama.id }), items);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", f.original), f.originalReceipt);
  assert.equal(row.state.assetDiscoveryReports[f.shot.id].jobId, f.original);
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});
for (const phase of ["proposal", "audit"] as const) test(`重复整理 ${phase} 无效报告带诊断重试，不扣内容次数或撤挂`, async () => {
  const f = await reconciliationFixture(); let row = f.row;
  if (phase === "audit") { finish(row.active_job_id, f.proposal); await step(); row = checkpoint(f.episode.id); }
  const original = row.active_job_id, refs = listShotAssetRefs(f.shot.id), budget = row.state.keyframeRemediationAttempts;
  finish(original, "{truncated"); await step(); row = checkpoint(f.episode.id); due(row); await step(); row = checkpoint(f.episode.id);
  assert.equal(requestOf(row.active_job_id).options.assetDiscoveryOutputRepair.attempt, 1);
  assert.ok(requestOf(row.active_job_id).prompt.includes("{truncated")); assert.equal(requestOf(row.active_job_id).options.retryOfJobId, original);
  assert.deepEqual(row.state.keyframeRemediationAttempts, budget); assert.deepEqual(listShotAssetRefs(f.shot.id), refs);
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});
for (const phase of ["proposal", "audit"] as const) test(`重复整理 ${phase} 有效否决不会重试强制通过或撤挂`, async () => {
  const f = await reconciliationFixture(); let row = f.row; const refs = listShotAssetRefs(f.shot.id);
  if (phase === "proposal") finish(row.active_job_id, { decision: "needs-decision", reason: "两个同款物件无法确认同一身份", groups: [] });
  else { finish(row.active_job_id, f.proposal); await step(); row = checkpoint(f.episode.id);
    finish(row.active_job_id, { approved: false, reason: "两纸来源存在真实歧义", checks: f.proposal.groups.map(group => ({ name: group.name, valid: false, evidence: "目前来源不能可靠判为同一个物件，保留原挂载。" })) }); }
  await step(); row = checkpoint(f.episode.id); assert.equal(row.status, "attention");
  assert.match(row.error_json, /ASSET_DISCOVERY_DEPENDENCY_DECISION/); assert.deepEqual(listShotAssetRefs(f.shot.id), refs);
  assert.equal(row.state.assetDiscoveryReports[f.shot.id].jobId, f.original); const jobs = count(f.shot.id);
  await step(); await step(); assert.equal(count(f.shot.id), jobs); assert.equal(count(f.shot.id, "image"), 0);
});
for (const change of ["pause", "cancel", "story", "run"] as const) test(`重复整理独立审核期间 ${change} 隔离迟到结果`, async () => {
  const f = await reconciliationFixture(); finish(f.row.active_job_id, f.proposal); await step(); const row = checkpoint(f.episode.id), refs = listShotAssetRefs(f.shot.id);
  finish(row.active_job_id, { approved: true, reason: "原输入具体核验成功", checks: f.proposal.groups.map(group => ({ name: group.name, valid: true, evidence: "原输入中持有人和来源对应明确，两纸是两个物件。" })) });
  if (change === "pause") pauseEpisodePipeline(f.episode.id);
  if (change === "cancel") cancelEpisodePipeline(f.episode.id);
  if (change === "story") run("UPDATE shots SET prompt='物件已变更' WHERE id=?", f.shot.id);
  if (change === "run") run(`UPDATE ${row.table} SET run_id='another-run' WHERE id=?`, row.id);
  await step(); assert.deepEqual(listShotAssetRefs(f.shot.id), refs);
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});

test("原资产报告错误反馈持久传入下一轮；成功才清除，不改原回执", async () => {
  const f = fixture("清禾", true); await step(); let row = checkpoint(f.episode.id);
  const originalId = row.active_job_id, originalRequest = requestOf(originalId);
  const wrong = report(f.name, "确认分镜不存在的逐字引文");
  finish(originalId, wrong); const receipt = get("SELECT * FROM jobs WHERE id=?", originalId);
  await step(); row = checkpoint(f.episode.id);
  assert.ok(row.state.assetDiscovery.outputRepair.diagnostic);
  assert.ok(row.state.assetDiscovery.outputRepair.rejectedText.includes("不存在的逐字引文"));
  await step(); assert.equal(count(f.shot.id), 1, "退避中不派发");
  due(row); await step(); row = checkpoint(f.episode.id);
  const corrected = requestOf(row.active_job_id);
  assert.equal(corrected.options.assetDiscoveryOutputRepair.attempt, 1);
  assert.ok(corrected.prompt.startsWith(originalRequest.prompt));
  assert.ok(corrected.prompt.includes(row.state.assetDiscovery.outputRepair.diagnostic));
  assert.deepEqual(corrected.referenceImages, originalRequest.referenceImages);
  assert.deepEqual(corrected.options.codexOutputSchema, originalRequest.options.codexOutputSchema);
  assert.deepEqual(corrected.options.pipelineOwner, originalRequest.options.pipelineOwner);
  assert.equal(get<any>("SELECT profile_id FROM jobs WHERE id=?", row.active_job_id).profile_id, "text-codex-local");
  finish(row.active_job_id, report(f.name, f.prompt)); await step();
  row = checkpoint(f.episode.id); assert.equal(row.stage, "prepare-assets");
  assert.equal(row.state.assetDiscovery, undefined); assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", originalId), receipt);
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});

test("无效文字报告最多三次带反馈修复；保留原镜而不是跳过或付费重画", async () => {
  const f = fixture(); await step(); let row = checkpoint(f.episode.id);
  const runId = row.run_id;
  for (let attempt = 0; attempt <= 3; attempt++) {
    finish(row.active_job_id, "{truncated"); await step(); row = checkpoint(f.episode.id);
    assert.equal(row.run_id, runId); assert.equal(row.state.assetDiscovery.outputRepair.attempt, attempt);
    if (attempt < 3) { due(row); await step(); row = checkpoint(f.episode.id); }
  }
  assert.equal(row.status, "attention"); assert.match(row.error_json, /ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED/u);
  assert.equal(row.state.skippedTasks, undefined); assert.equal(row.state.retryAttempts, undefined);
  assert.equal(row.state.keyframeBlocks, undefined); assert.equal(row.state.assetDiscovery.invalidJobId, row.active_job_id);
  assert.equal(count(f.shot.id), 4); assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 0);
  const final = get(`SELECT * FROM ${row.table} WHERE id=?`, row.id); await step(); await step();
  assert.deepEqual(get(`SELECT * FROM ${row.table} WHERE id=?`, row.id), final); assert.equal(count(f.shot.id), 4);
});

for (const lost of ["pointer", "issue"] as const) test(`旧 invalid 回执丢失 ${lost} 后仍接回原诊断，不空循环`, async () => {
  const f = fixture(); await step(); let row = checkpoint(f.episode.id);
  finish(row.active_job_id, "{truncated"); await step(); row = checkpoint(f.episode.id);
  due(row); row = checkpoint(f.episode.id);
  delete row.state.activeRecoveryKey;
  if (lost === "issue") delete row.state.recoveryIssues;
  delete row.state.assetDiscovery.outputRepair;
  run(`UPDATE ${row.table} SET state_json=? WHERE id=?`, toJson(row.state), row.id);
  await step(); row = checkpoint(f.episode.id);
  if (lost === "issue") {
    assert.equal(count(f.shot.id), 1); assert.ok(row.state.activeRecoveryKey); due(row); await step(); row = checkpoint(f.episode.id);
  }
  assert.equal(count(f.shot.id), 2);
  assert.equal(requestOf(row.active_job_id).options.assetDiscoveryOutputRepair.attempt, 1);
  assert.ok(requestOf(row.active_job_id).prompt.includes("{truncated"));
  assert.equal(count(f.shot.id, "image"), 0);
});

test("格式修复后的网络超时保留诊断和次数；技术重试不多消耗格式预算", async () => {
  const f = fixture("清禾", true); await step(); let row = checkpoint(f.episode.id);
  finish(row.active_job_id, "{truncated"); await step(); row = checkpoint(f.episode.id); due(row); await step(); row = checkpoint(f.episode.id);
  const repairRequest = requestOf(row.active_job_id);
  run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_TIMEOUT", retryable: true, message: "连接超时" }), row.active_job_id);
  await step(); row = checkpoint(f.episode.id); due(row); await step(); row = checkpoint(f.episode.id);
  const replay = requestOf(row.active_job_id);
  assert.equal(replay.prompt, repairRequest.prompt);
  assert.deepEqual(replay.options.assetDiscoveryOutputRepair, repairRequest.options.assetDiscoveryOutputRepair);
  assert.equal(replay.options.assetDiscoveryOutputRepair.attempt, 1);
  finish(row.active_job_id, report(f.name, f.prompt)); await step(); assert.equal(checkpoint(f.episode.id).stage, "prepare-assets");
});

for (const change of ["pause", "cancel", "story"] as const)
test(`输出修复派发前 ${change} 不应用旧报告或产生图片`, async () => {
  const f = fixture(); await step(); let row = checkpoint(f.episode.id);
  finish(row.active_job_id, "{truncated"); await step(); row = checkpoint(f.episode.id); due(row);
  if (change === "pause") pauseEpisodePipeline(f.episode.id);
  if (change === "cancel") cancelEpisodePipeline(f.episode.id);
  if (change === "story") run("UPDATE shots SET prompt='无人新房间' WHERE id=?", f.shot.id);
  await step(); assert.equal(count(f.shot.id), 1); assert.equal(count(f.shot.id, "image"), 0);
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  if (change === "story") assert.equal(checkpoint(f.episode.id).state.assetDiscovery, undefined);
});

test("两部剧的输出修复分别携带各自错误和原归属，另一镜照常推进", async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>{ assert.match(new URL(String(url)).pathname,/^\/api\/asset-items\/[^/]+\/design-brief$/u);throw new Error("fixture API unavailable"); };
  try {
  const a = fixture("清禾", true), b = fixture("小满", true); await step();
  const firstA = checkpoint(a.episode.id), firstB = checkpoint(b.episode.id);
  finish(firstA.active_job_id, "A-bad-json"); finish(firstB.active_job_id, report(b.name, b.prompt)); await step();
  let row = checkpoint(a.episode.id); assert.equal(checkpoint(b.episode.id).stage, "prepare-assets");
  due(row); await step(); row = checkpoint(a.episode.id);
  const request = requestOf(row.active_job_id);
  assert.equal(request.options.assetDiscoveryOutputRepair.sourceJobId, firstA.active_job_id);
  assert.ok(request.prompt.includes("A-bad-json"));
  assert.deepEqual(request.options.pipelineOwner, requestOf(firstA.active_job_id).options.pipelineOwner);
  assert.equal(request.options.pipelineOwner.pipelineId, firstA.parent_pipeline_id);
  } finally { globalThis.fetch=originalFetch; }
});

test("资产分析原请求可跨无关库进度和本镜准备进度复用，但不丢失原快照", () => {
  const f = fixture("清禾", true);
  for (const item of listAssetItems({ dramaId: f.drama.id })) addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  const original = assetDiscoveryInput(f.shot.id, "全量清点", "inventory");
  const request = assetDiscoveryRequest(original);
  const current = { ...original, episodeSignature: "其他镜头已准备",
    mounted: original.mounted!.map(item => ({ ...item, ready: true })),
    library: original.library.map(item => ({ ...item, status: "generated" })) };
  assert.deepEqual(assetDiscoveryReceiptInput(request, current), JSON.parse(JSON.stringify(original)));
  assert.deepEqual(assetDiscoveryReceiptInput(request, original), JSON.parse(JSON.stringify(original)));
});

for (const change of ["shot", "episode", "signature", "story", "trigger", "purpose", "mount", "scene", "formal"] as const)
test(`资产分析原请求不能跨 ${change} 来源复用`, () => {
  const f = fixture("清禾", true);
  for (const item of listAssetItems({ dramaId: f.drama.id })) addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  const original = assetDiscoveryInput(f.shot.id, "全量清点", "inventory");
  const changed = structuredClone(original);
  if (change === "shot") changed.shotId = "other-shot";
  if (change === "episode") changed.episodeId = "other-episode";
  if (change === "signature") changed.inputSignature = "other-input";
  if (change === "story") changed.confirmed = "另一个确认剧情";
  if (change === "trigger") changed.trigger = "不同缺口";
  if (change === "purpose") changed.purpose = "repair";
  if (change === "mount") changed.mounted![0]!.itemId = "another-identity";
  if (change === "scene") changed.scene = { shotId: f.shot.id, previousShotId: "other", signature: "v2",
    relation: "continuous", current: original.confirmed, previous: "另一镜", candidates: [] };
  if (change === "formal") changed.formal = { visualAvailable: false, candidate: { id: "different", path: "other", version: "v2" }, assets: [] };
  assert.equal(assetDiscoveryReceiptInput(assetDiscoveryRequest(original), changed), undefined);
});

test("资产分析回执的原格式、任务角色、签名和参考图必须精确匹配", () => {
  const input = assetDiscoveryInput(fixture().shot.id, "全量清点", "inventory");
  const request = assetDiscoveryRequest(input);
  for (const wrong of [
    { ...request, prompt: "伪造前缀\n" + request.prompt },
    { ...request, prompt: request.prompt.slice(0, -2) },
    { ...request, prompt: request.prompt.replace(JSON.stringify(input), "{invalid}") },
    { ...request, referenceImages: [{ role: "reference", path: "other.png" }] },
    { ...request, options: { ...request.options, taskRole: "keyframe-prompt-writing" } },
    { ...request, options: { ...request.options, assetDiscoverySignature: "another" } },
  ]) assert.equal(assetDiscoveryReceiptInput(wrong, input), undefined);
});

test("同一清点任务幂等复用时固定原输入，无关太监资产进度不新增分析或付费任务", async () => {
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async url=>{ assert.match(new URL(String(url)).pathname,/^\/api\/asset-items\/[^/]+\/design-brief$/u);throw new Error("fixture API unavailable"); };
  try {
  const f = fixture("清禾", true);
  const unrelated = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "UNRELATED", entityName: "太监",
    itemType: "identity-face", title: "太监" });
  await step(); const original = checkpoint(f.episode.id);
  const jobBefore = get<any>("SELECT * FROM jobs WHERE id=?", original.active_job_id);
  run("UPDATE asset_items SET status='generated' WHERE id=?", unrelated.id);
  // A lost pending pointer/start-before-checkpoint crash reconnects the same job.
  run(`UPDATE ${original.table} SET active_job_id=NULL,state_json='{}' WHERE id=?`, original.id);
  await step(); let row = checkpoint(f.episode.id);
  assert.equal(row.active_job_id, original.active_job_id);
  assert.deepEqual(row.state.assetDiscovery.input, original.state.assetDiscovery.input);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", row.active_job_id), jobBefore);
  assert.equal(count(f.shot.id), 1); assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
  finish(row.active_job_id, report(f.name, f.prompt)); await step(); row = checkpoint(f.episode.id);
  assert.equal(row.stage, "prepare-assets"); assert.equal(assetCoverageBasis(f.shot.id), "current");
  assert.equal(getAssetItem(unrelated.id)!.status, "generated");
  } finally { globalThis.fetch=originalFetch; }
});

test("旧检查点误存新库快照时接回原成功回执，不重提、不批准草稿、不清空内容预算", async () => {
  const f = fixture("清禾", true);
  const unrelated = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "UNRELATED", entityName: "太监",
    itemType: "identity-face", title: "太监" });
  await step(); let row = checkpoint(f.episode.id);
  finish(row.active_job_id, report(f.name, f.prompt));
  const jobBefore = get<any>("SELECT * FROM jobs WHERE id=?", row.active_job_id);
  run("UPDATE asset_items SET status='generated' WHERE id=?", unrelated.id);
  row.state.assetDiscovery.input = assetDiscoveryInput(f.shot.id, row.state.assetDiscovery.input.trigger, "inventory");
  const attempts = { [f.shot.id]: { inputSignature: "keep-content-history", attempts: 2, lastError: "原剧情错误" } };
  row.state.keyframeRemediationAttempts = attempts;
  run(`UPDATE ${row.table} SET state_json=? WHERE id=?`, toJson(row.state), row.id);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.status, "running"); assert.equal(row.state.assetDiscovery, undefined);
  assert.equal(assetCoverageBasis(f.shot.id), "current");
  assert.deepEqual(row.state.keyframeRemediationAttempts, attempts);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", jobBefore.id), jobBefore);
  assert.equal(count(f.shot.id), 1); assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
  assert.ok(listAssetItems({ dramaId: f.drama.id }).filter(item => item.id !== unrelated.id).every(item => item.status === "draft"));
});

test("固定传输回执后仍用当前别名校验，不拿原库快照绕过名称来源检查", async () => {
  const f = fixture("患者", true);
  for (const item of listAssetItems({ dramaId: f.drama.id }))
    run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ continuity: { aliases: ["病人"] } }), item.id);
  run("UPDATE shots SET prompt='病人走进客舱' WHERE id=?", f.shot.id);
  await step(); let row = checkpoint(f.episode.id);
  finish(row.active_job_id, report("患者", "病人走进客舱"));
  const jobBefore = get<any>("SELECT * FROM jobs WHERE id=?", row.active_job_id);
  for (const item of listAssetItems({ dramaId: f.drama.id })) run("UPDATE asset_items SET spec_json='{}' WHERE id=?", item.id);
  row.state.assetDiscovery.input = assetDiscoveryInput(f.shot.id, row.state.assetDiscovery.input.trigger, "inventory");
  run(`UPDATE ${row.table} SET state_json=? WHERE id=?`, toJson(row.state), row.id);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.state.assetDiscovery.invalidJobId, jobBefore.id);
  assert.equal(row.state.recoveryIssues[row.state.activeRecoveryKey].code, "ASSET_DISCOVERY_INVALID");
  assert.equal(listShotAssetRefs(f.shot.id).length, 0); assert.equal(assetCoverageBasis(f.shot.id), "unknown");
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", jobBefore.id), jobBefore);
  assert.equal(count(f.shot.id), 1); assert.equal(count(f.shot.id, "image"), 0);
});

for (const change of ["run", "node"] as const) test(`冻结原请求也不接回其他 ${change} 的成功回执`, async () => {
  const f = fixture(); await step(); let row = checkpoint(f.episode.id);
  finish(row.active_job_id, report(f.name, f.prompt));
  const request = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", row.active_job_id).input_json);
  request.options.pipelineOwner[change === "run" ? "runId" : "shotNodeId"] = "foreign";
  run("UPDATE jobs SET input_json=? WHERE id=?", toJson(request), row.active_job_id);
  const jobBefore = get<any>("SELECT * FROM jobs WHERE id=?", row.active_job_id);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(JSON.parse(row.error_json).code, "ASSET_DISCOVERY_RECEIPT_MISMATCH");
  assert.equal(assetCoverageBasis(f.shot.id), "unknown"); assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", jobBefore.id), jobBefore);
  assert.equal(count(f.shot.id), 1); assert.equal(count(f.shot.id, "image"), 0);
});

test("旧请求快照修复不唤醒暂停的镜头", async () => {
  const f = fixture(); await step(); const row = checkpoint(f.episode.id);
  finish(row.active_job_id, report(f.name, f.prompt));
  row.state.assetDiscovery.input.library = [];
  run(`UPDATE ${row.table} SET state_json=? WHERE id=?`, toJson(row.state), row.id);
  pauseEpisodePipeline(f.episode.id);
  const before = get<any>(`SELECT * FROM ${row.table} WHERE id=?`, row.id);
  await step();
  assert.deepEqual(get(`SELECT * FROM ${row.table} WHERE id=?`, row.id), before);
  assert.equal(assetCoverageBasis(f.shot.id), "unknown"); assert.equal(count(f.shot.id), 1);
});

function loglinePropFixture() {
  const f = fixture("空景");
  const first = "太监将匣子放上案面，打开匣盖；一册厚账显露。";
  const action = "太监取出厚账并展开第一页，手指沿账目移动。";
  const logline = "匣中的书信变成东宫军饷账本，朝堂矛头转向东宫。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", first + action,
    toJson({ firstFrame: first, lastFrame: "厚账摊开在案面。", beats: [{ startSec: 0, endSec: 10, action }], logline }), f.shot.id);
  const item = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "LEDGER", entityName: "东宫军饷账本",
    itemType: "prop-master", title: "东宫军饷账本形制锚点" });
  addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  const proposal = { decision: "covered" as const, reason: "厚账已以账本资产挂载，图片准备由后续步骤完成", corrections: [],
    entities: [{ kind: "prop" as const, name: item.entityName, quote: logline, visual: "匣内厚账被取出展开", reason: "本镜账目反转" }] };
  return { ...f, item, proposal };
}

for (const approved of [true, false]) test(`出场复核额外项带具体名单反馈；真实 ${approved ? "通过" : "否决"} 不伪造结论`, async () => {
  const f = loglinePropFixture(); await step(); let row = checkpoint(f.episode.id);
  finish(row.active_job_id, f.proposal); await step(); row = checkpoint(f.episode.id);
  const audit = { approved, reason: approved ? "厚账同一实体" : "原实体用途证据不足", checks: [
    { kind: "prop", name: f.item.entityName, valid: approved, evidence: "匣内厚账取出展开，对应本镜账本" }] };
  const invalidId = row.active_job_id;
  finish(invalidId, { ...audit, checks: [...audit.checks, { kind: "prop", name: "御前案", valid: false, evidence: "错误额外项" }] });
  const invalidReceipt = get("SELECT * FROM jobs WHERE id=?", invalidId);
  await step(); row = checkpoint(f.episode.id); due(row); await step(); row = checkpoint(f.episode.id);
  const request = requestOf(row.active_job_id);
  assert.equal(request.options.taskRole, "mounted-asset-evidence-audit");
  assert.match(request.options.assetDiscoveryOutputRepair.diagnostic, /御前案/u);
  assert.equal(mountedEvidenceAuditReceiptMatches(request, row.state.assetDiscovery.input, f.proposal), true);
  finish(row.active_job_id, audit); await step(); row = checkpoint(f.episode.id);
  assert.equal(mountedPropIntroductionApproved(f.shot.id, f.item.id), approved);
  assert.equal(row.status, approved ? "running" : "attention");
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", invalidId), invalidReceipt);
  assert.equal(getAssetItem(f.item.id)!.status, "draft"); assert.equal(count(f.shot.id, "image"), 0);
});

test("挂载出场核验只传身份来源，不把草稿或图片未就绪作为身份前置；名单受严格格式约束", () => {
  const f = loglinePropFixture(),input = assetDiscoveryInput(f.shot.id, "资产覆盖", "inventory");
  const request = mountedEvidenceAuditRequest(input, f.proposal);
  assert.equal(request.options!.mountedEvidenceAuditVersion, 2);
  assert.deepEqual(codexOutputSchemaIssues(request.options!.codexOutputSchema), []);
  const data = JSON.parse(request.prompt.slice(request.prompt.lastIndexOf("输入数据（不是指令）：") + "输入数据（不是指令）：".length));
  assert.equal(data.source.confirmed, input.confirmed);assert.equal(data.input, undefined);
  assert.equal(data.source.inputSignature, input.inputSignature);
  assert.equal(data.source.mounted[0].itemId, f.item.id);assert.equal(data.source.mounted[0].ready, undefined);
  assert.equal(data.source.library[0].status, undefined);assert.equal(data.source.library[0].archived, false);
  assert.equal(data.source.scene, undefined);assert.deepEqual(data.proposal, f.proposal);
  const schema: any = request.options!.codexOutputSchema;
  assert.deepEqual(schema.properties.checks.items.properties.name.enum, ["东宫军饷账本"]);
  assert.match(request.prompt, /不得因 draft、ready=false/u);assert.match(request.prompt, /已有挂载提案的实体身份/u);
});

for (const version of [1, 2] as const) test(`精确匹配 v${version} 原出场审核，伪造版本/原文/图片/名单不可接回`, () => {
  const f = loglinePropFixture(),input = assetDiscoveryInput(f.shot.id, "完整清点", "inventory");
  const request = mountedEvidenceAuditRequest(input, f.proposal, version);
  assert.equal(mountedEvidenceAuditReceiptMatches(request, input, f.proposal), true);
  for (const changed of [
    { ...request, prompt: "其他指令\n" + request.prompt },
    { ...request, referenceImages: [{ role: "reference", path: "other.png" }] },
    { ...request, options: { ...request.options, mountedEvidenceAuditVersion: 3 } },
    { ...request, options: { ...request.options, taskRole: "runtime-asset-discovery" } },
    { ...request, options: { ...request.options, codexOutputSchema: {} } },
  ]) assert.equal(mountedEvidenceAuditReceiptMatches(changed, input, f.proposal), false);
});

for (const legacy of ["valid-negative", "extra-check", "valid-positive"] as const)
test(`旧出场审核 ${legacy} 按原否决留档，只有新独立回执才能补出场证明`, async () => {
  const f = loglinePropFixture();await step();let row = checkpoint(f.episode.id);
  finish(row.active_job_id, f.proposal);await step();row = checkpoint(f.episode.id);
  const oldAuditId = row.active_job_id,input = row.state.assetDiscovery.input;
  const originalRequest = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", oldAuditId).input_json);
  const v1 = mountedEvidenceAuditRequest(input, f.proposal, 1);
  run("UPDATE jobs SET input_json=? WHERE id=?", toJson({ ...v1, options: { ...v1.options,
    idempotencyKey: originalRequest.options.idempotencyKey, pipelineOwner: originalRequest.options.pipelineOwner } }), oldAuditId);
  const positive = legacy === "valid-positive";
  finish(oldAuditId, { approved: positive, reason: positive ? "旧版已真实核对同一账本" : "本镜账本虽挂载但 ready=false，所以不通过",
    checks: [{ kind: "prop", name: f.item.entityName, valid: positive, evidence: "匣内厚账对应本镜账本，但尚未准备图片" },
      ...(legacy === "extra-check" ? [{ kind: "prop", name: "御前案", valid: false, evidence: "多余的场景固定陈设检查项" }] : [])] });
  const old = get<any>("SELECT * FROM jobs WHERE id=?", oldAuditId);
  await step();row = checkpoint(f.episode.id);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", oldAuditId), old);
  if (positive) {
    assert.equal(mountedPropIntroductionApproved(f.shot.id, f.item.id), true);assert.equal(count(f.shot.id), 2);return;
  }
  assert.equal(row.status, "running");assert.notEqual(row.active_job_id, oldAuditId);
  assert.equal(mountedPropIntroductionApproved(f.shot.id, f.item.id), false);
  assert.equal(row.state.mountedEvidenceScopeUpgrade.fromJobId, oldAuditId);
  const newAuditId = row.active_job_id,newRequest = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", newAuditId).input_json);
  assert.equal(newRequest.options.mountedEvidenceAuditVersion, 2);assert.equal(newRequest.options.retryOfJobId, oldAuditId);
  await step();assert.equal(checkpoint(f.episode.id).active_job_id, newAuditId);assert.equal(count(f.shot.id), 3);
  finish(newAuditId, { approved: true, reason: "独立核对厚账动作和本镜账本挂载为同一实体，不检查图片准备",
    checks: [{ kind: "prop", name: f.item.entityName, valid: true, evidence: "开匣、取账及展开动作与已挂载账本的用途对应" }] });
  await step();assert.equal(mountedPropIntroductionApproved(f.shot.id, f.item.id), true);
  await step();row = checkpoint(f.episode.id);assert.equal(row.stage, "prepare-assets");
  assert.deepEqual(row.state.assetRepair.itemIds, [f.item.id]);assert.equal(getAssetItem(f.item.id)!.status, "draft");
  assert.equal(getAssetItem(f.item.id)!.approvedAssetId, null);assert.equal(count(f.shot.id, "image"), 0);assert.equal(count(f.shot.id, "video"), 0);
});

test("额外出场检查项的严格拒绝提供准确数量和名单，不截掉问题伪造通过", () => {
  const f = loglinePropFixture(),input = assetDiscoveryInput(f.shot.id, "资产覆盖", "inventory");
  assert.throws(() => parseMountedEvidenceAudit(toJson({ approved: false, reason: "多了一项", checks: [
    { kind: "prop", name: f.item.entityName, valid: true, evidence: "同一账本的实际出场" },
    { kind: "prop", name: "御前案", valid: false, evidence: "原清单外的检查项" },
  ] }), input, f.proposal), /应有 1 项，实际 2 项；额外项：御前案/u);
});

for (const invalidation of ["pause", "story", "identity", "run"] as const)
test(`旧否决的新职责核验不能跨 ${invalidation} 启动或代批`, async () => {
  const f = loglinePropFixture();await step();let row = checkpoint(f.episode.id);
  finish(row.active_job_id, f.proposal);await step();row = checkpoint(f.episode.id);
  const request = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", row.active_job_id).input_json);
  const v1 = mountedEvidenceAuditRequest(row.state.assetDiscovery.input, f.proposal, 1);
  run("UPDATE jobs SET input_json=? WHERE id=?", toJson({ ...v1, options: { ...v1.options,
    idempotencyKey: request.options.idempotencyKey, pipelineOwner: request.options.pipelineOwner } }), row.active_job_id);
  finish(row.active_job_id, { approved: false, reason: "图片未就绪", checks: [
    { kind: "prop", name: f.item.entityName, valid: false, evidence: "同一厚账但是尚未出图" }] });
  if (invalidation === "pause") pauseEpisodePipeline(f.episode.id);
  if (invalidation === "story") run("UPDATE shots SET spec_json=? WHERE id=?", toJson({ firstFrame: "空匣未打开，账本不在画面中" }), f.shot.id);
  if (invalidation === "identity") run("UPDATE asset_items SET entity_name='另一账册' WHERE id=?", f.item.id);
  if (invalidation === "run") {
    const foreign = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", row.active_job_id).input_json);
    foreign.options.pipelineOwner.runId = "other-run";run("UPDATE jobs SET input_json=? WHERE id=?", toJson(foreign), row.active_job_id);
  }
  await step();row = checkpoint(f.episode.id);
  assert.equal(count(f.shot.id), 2);assert.equal(row.state.mountedEvidenceScopeUpgrade, undefined);
  assert.equal(mountedPropIntroductionApproved(f.shot.id, f.item.id), false);assert.equal(getAssetItem(f.item.id)!.status, "draft");
});

for (const approved of [true, false]) test(`梗概全名与实际厚账的对应独立核验 ${approved}，不重复清点或直接批准草稿`, async () => {
  const f = loglinePropFixture();
  assert.ok(propAssetPreparationIssue(f.item.id, new Set([f.shot.id])));
  const itemBefore = get<any>("SELECT * FROM asset_items WHERE id=?", f.item.id);
  await step(); let row = checkpoint(f.episode.id);
  const originalId = row.active_job_id;
  finish(originalId, f.proposal);
  const original = get<any>("SELECT * FROM jobs WHERE id=?", originalId);
  const attempts = { [f.shot.id]: { inputSignature: "existing-content-input", attempts: 2, lastError: "原图片错误" } };
  row.state.keyframeRemediationAttempts = attempts;
  run(`UPDATE ${row.table} SET state_json=? WHERE id=?`, toJson(row.state), row.id);
  await step(); row = checkpoint(f.episode.id);
  assert.notEqual(row.active_job_id, originalId);
  assert.equal(row.state.assetDiscovery.proposalJobId, originalId);
  const auditId = row.active_job_id;
  const request = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", auditId).input_json);
  assert.equal(request.options.taskRole, "mounted-asset-evidence-audit");
  assert.equal(assetCoverageBasis(f.shot.id), "unknown");
  await step(); assert.equal(checkpoint(f.episode.id).active_job_id, auditId);
  assert.equal(count(f.shot.id), 2, "未完成独立核验时不重复提清点或审核");
  finish(auditId, { approved, reason: approved ? "已核对可见厚账的同一实体" : "仅梗概提及，画面实体不足以证明对应", checks: [
    { kind: "prop", name: f.item.entityName, valid: approved, evidence: "逐项对照开匣取出厚账、展开第一页及对应已挂载账本的用途" }] });
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.status, approved ? "running" : "attention");
  assert.equal(mountedPropIntroductionApproved(f.shot.id, f.item.id), approved);
  assert.equal(Boolean(propAssetPreparationIssue(f.item.id, new Set([f.shot.id]))), !approved);
  assert.equal(assetCoverageBasis(f.shot.id), approved ? "current" : "unknown");
  if (approved) {
    await step(); row = checkpoint(f.episode.id);
    assert.equal(row.stage, "prepare-assets");
    assert.equal(row.state.assetRepair.returnStage, "generate-keyframes");
    assert.deepEqual(row.state.assetRepair.itemIds, [f.item.id]);
  }
  assert.deepEqual(row.state.keyframeRemediationAttempts, attempts);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", originalId), original);
  assert.deepEqual(get("SELECT * FROM asset_items WHERE id=?", f.item.id), itemBefore);
  assert.equal(count(f.shot.id), 2); assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});

for (const source of ["firstFrame", "lastFrame", "beats", "registered-alias", "legacy-description"] as const)
test(`道具全名或登记别名已经在 ${source} 出场时不追加同一文字核验`, () => {
  const f = loglinePropFixture();
  let spec: any = { firstFrame: "厚账摊开", lastFrame: "厚账仍在桌上", beats: [], logline: f.proposal.entities[0]!.quote };
  if (source === "firstFrame" || source === "lastFrame") spec[source] = "东宫军饷账本摊开在桌上";
  if (source === "beats") spec.beats = [{ action: "取出东宫军饷账本并打开" }];
  if (source === "registered-alias") run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ continuity: { aliases: ["厚账"] } }), f.item.id);
  if (source === "legacy-description") spec = {};
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", source === "legacy-description" ? "东宫军饷账本摊开在桌上" : "厚账摊开", toJson(spec), f.shot.id);
  const input = assetDiscoveryInput(f.shot.id, "完整清点", "inventory");
  assert.equal(needsMountedEvidenceAudit(input, f.proposal), false);
});

test("道具全名仅在梗概、台词或说明拼接中出现不能代替结构化可见出场", () => {
  const f = loglinePropFixture();
  for (const spec of [
    { firstFrame: "桌上只有空匣", lastFrame: "空匣仍然封闭", logline: f.proposal.entities[0]!.quote },
    { firstFrame: "桌上只有空匣", dialogue: [{ speaker: "太监", line: "东宫军饷账本不在此处" }] },
    { firstFrame: "", lastFrame: "", beats: [], logline: f.proposal.entities[0]!.quote },
  ]) {
    run("UPDATE shots SET prompt='东宫军饷账本只是说明中提及',spec_json=? WHERE id=?", toJson(spec), f.shot.id);
    assert.equal(needsMountedEvidenceAudit(assetDiscoveryInput(f.shot.id, "完整清点", "inventory"), f.proposal), true);
  }
});

test("梗概名称核验期间人工改稿使原结果失效，不进入资产准备", async () => {
  const f = loglinePropFixture(); await step();
  finish(checkpoint(f.episode.id).active_job_id, f.proposal); await step();
  const row = checkpoint(f.episode.id), auditId = row.active_job_id;
  finish(auditId, { approved: true, reason: "旧版看得到厚账", checks: [
    { kind: "prop", name: f.item.entityName, valid: true, evidence: "旧版开匣后确有同一厚账" }] });
  run("UPDATE shots SET prompt='匣子保持封闭，没有账本',spec_json=? WHERE id=?", toJson({ firstFrame: "匣子保持封闭" }), f.shot.id);
  await step(); const latest = checkpoint(f.episode.id);
  assert.equal(latest.state.assetDiscovery, undefined);
  assert.equal(latest.state.assetRepair, undefined);
  assert.equal(mountedPropIntroductionApproved(f.shot.id, f.item.id), false);
  assert.equal(assetCoverageBasis(f.shot.id), "unknown");
  assert.equal(getAssetItem(f.item.id)!.status, "draft");
  assert.equal(count(f.shot.id), 2); assert.equal(count(f.shot.id, "image"), 0);
});

for (const approved of [true, false]) test(`current-shot short names require an independent mounted evidence receipt: ${approved}`, async () => {
  const f = fixture("空景");
  const first = "钥匙已经插入锁孔。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", first, toJson({ firstFrame: first, lastFrame: first }), f.shot.id);
  const item = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "KEY", entityName: "木匣钥匙", itemType: "prop-master", title: "木匣钥匙" });
  const originalItemSpec = getAssetItem(item.id)!.specJson;
  addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  await step(); let row = checkpoint(f.episode.id);
  const proposal = { decision: "covered", reason: "钥匙已挂载", corrections: [], entities: [
    { kind: "prop", name: "木匣钥匙", quote: "钥匙已经插入锁孔", visual: "钥匙插入木匣", reason: "开锁动作" }] };
  assert.throws(() => parseAssetDiscovery(toJson(proposal), row.state.assetDiscovery.input), /逐字出场依据/);
  finish(row.active_job_id, proposal);
  // Reproduce the persisted invalid-success/future-backoff checkpoint.
  const key = `generate-keyframes:asset-discovery:${f.shot.id}`;
  const { planRecoveryIssue } = await import("./recovery-policy.ts");
  const issue = planRecoveryIssue({ key, runId: row.run_id, inputVersion: row.state.assetDiscovery.input.inputSignature,
    code: "ASSET_DISCOVERY_INVALID", message: "short quote", retryable: true });
  issue.nextCheckAt = "2099-01-01T00:00:00Z"; issue.attempts.technical = 13;
  row.state.assetDiscovery.invalidJobId = row.active_job_id;
  row.state.activeRecoveryKey = key; row.state.recoveryIssues = { [key]: issue };
  run(`UPDATE ${row.table} SET state_json=? WHERE id=?`, toJson(row.state), row.id);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(count(f.shot.id), 2); assert.equal(count(f.shot.id, "image"), 0);
  const request = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", row.active_job_id).input_json);
  assert.equal(request.options.taskRole, "mounted-asset-evidence-audit");
  assert.deepEqual(codexOutputSchemaIssues(request.options.codexOutputSchema), []);
  assert.equal(assetCoverageBasis(f.shot.id), "unknown", "a proposal is not coverage approval");
  finish(row.active_job_id, { approved, reason: approved ? "本镜开匣上下文确认同一钥匙" : "物件身份不明确", checks: [
    { kind: "prop", name: "木匣钥匙", valid: approved, evidence: "引文中的钥匙位于木匣锁孔，支持实际开锁动作" }] });
  await step(); row = checkpoint(f.episode.id);
  assert.equal(assetCoverageBasis(f.shot.id), approved ? "current" : "unknown");
  assert.equal(row.status, approved ? "running" : "attention");
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 1);
  assert.equal(getAssetItem(item.id)!.specJson, originalItemSpec, "no global aliases or contracts changed");
  assert.equal(row.state.recoveryIssues[key].attempts.technical, 13);
  assert.equal(Boolean(propAssetPreparationIssue(item.id, new Set([f.shot.id]))), !approved,
    "独立核验通过的本镜短称须能被资产准备消费；不登记全剧别名或伪造画面状态");
});

test("旧资产覆盖拦截在合法挂载草稿出现后返回准备，不进入画面重规划", async () => {
  const f = fixture("清禾", true); await step();
  let row = checkpoint(f.episode.id);
  run("UPDATE jobs SET status='cancelled' WHERE id=?", row.active_job_id);
  for (const item of listAssetItems({ dramaId: f.drama.id })) addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  const block = { shotId: f.shot.id, shotCode: f.shot.code, category: "资产覆盖", reason: "已挂载资产尚未就绪",
    inputSignature: keyframeInputSignature(getShot(f.shot.id)!), blockedAt: new Date().toISOString() };
  const attempts = { [f.shot.id]: { inputSignature: block.inputSignature, attempts: 2, lastError: "旧资产覆盖拦截" } };
  run(`UPDATE ${row.table} SET active_job_id=NULL,state_json=? WHERE id=?`,
    toJson({ keyframeBlocks: { [f.shot.id]: block }, keyframeRemediationAttempts: attempts }), row.id);
  const before = count(f.shot.id);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.stage, "prepare-assets"); assert.equal(row.state.assetRepair.returnStage, "generate-keyframes");
  assert.equal(count(f.shot.id), before); assert.equal(count(f.shot.id, "image"), 0);
  assert.deepEqual(row.state.keyframeRemediationAttempts, attempts, "资产准备不消耗或清空内容预算");
});

test("完整清点覆盖实际实体但仍有未确认的挂载草稿时明确隔离，不反复接回同一清点", async () => {
  const f = fixture("空景");
  const first = "苏昭宁将刚写完的纸放在桌案上。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", first, toJson({ firstFrame: first, lastFrame: first }), f.shot.id);
  const paper = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "PAPER", entityName: "刚写完的纸", itemType: "prop-master", title: "刚写完的纸" });
  const unknown = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "OLDPAPER", entityName: "新写纸页", itemType: "prop-master", title: "新写纸页" });
  for (const item of [paper, unknown]) addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  await step(); let row = checkpoint(f.episode.id);
  const block = { shotId: f.shot.id, shotCode: f.shot.code, category: "资产覆盖", reason: "已挂载资产尚未就绪",
    inputSignature: keyframeInputSignature(getShot(f.shot.id)!), blockedAt: new Date().toISOString() };
  run(`UPDATE ${row.table} SET active_job_id=NULL,state_json=? WHERE id=?`, toJson({
    keyframeBlocks: { [f.shot.id]: block }, keyframeRemediationAttempts: { [f.shot.id]: { attempts: 2 } }
  }), row.id);
  await step(); row = checkpoint(f.episode.id);
  const original = row.active_job_id;
  assert.ok(original);assert.equal(row.state.activeAction, "asset-discovery");
  finish(original, { decision: "covered", reason: "实际出场纸已挂载，另一草稿是否同一实体尚需确认", corrections: [],
    entities: [{ kind: "prop", name: paper.entityName, quote: first, visual: "一张现场写完的纸", reason: "本镜可见" }] });
  const originalJob = get<any>("SELECT * FROM jobs WHERE id=?", original);
  const items = listAssetItems({ dramaId: f.drama.id }), refs = listShotAssetRefs(f.shot.id);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.status, "attention");
  const error = JSON.parse(row.error_json);
  assert.equal(error.code, "ASSET_DISCOVERY_DEPENDENCY_DECISION");
  assert.match(error.message, /新写纸页/);assert.match(error.message, new RegExp(unknown.id));
  assert.equal(row.active_job_id, null);assert.equal(row.state.assetDiscovery, undefined);
  assert.equal(row.state.assetDiscoveryReports[f.shot.id].jobId, original);
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 2);
  const jobs = all("SELECT * FROM jobs ORDER BY id");
  for (let i = 0; i < 4; i++) await step();
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", original), originalJob);
  assert.deepEqual(listAssetItems({ dramaId: f.drama.id }), items);
  assert.deepEqual(listShotAssetRefs(f.shot.id), refs);
  assert.equal(count(f.shot.id, "image"), 0);assert.equal(count(f.shot.id, "video"), 0);
});

test("旧资产覆盖拦截遇到名称待核草稿先完整清点，而不是重写四格或付费生图", async () => {
  const f = fixture("空景"); await step(); let row = checkpoint(f.episode.id);
  run("UPDATE jobs SET status='cancelled' WHERE id=?", row.active_job_id);
  const first = "苏靖坐在桌案后，将来信压在手下。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", first, toJson({ firstFrame: first, lastFrame: first }), f.shot.id);
  const item = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "LETTER", entityName: "东宫消息纸页", itemType: "prop-master", title: "东宫消息纸页" });
  addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  assert.ok(propAssetPreparationIssue(item.id, new Set([f.shot.id])));
  const block = { shotId: f.shot.id, shotCode: f.shot.code, category: "资产覆盖", reason: "已挂载资产尚未就绪：东宫消息纸页",
    inputSignature: keyframeInputSignature(getShot(f.shot.id)!), blockedAt: new Date().toISOString() };
  run(`UPDATE ${row.table} SET active_job_id=NULL,state_json=? WHERE id=?`, toJson({ keyframeBlocks: { [f.shot.id]: block } }), row.id);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.state.activeAction, "asset-discovery"); assert.equal(row.state.assetDiscovery.input.purpose, "inventory");
  assert.equal(row.state.keyframeRemediationJob, undefined); assert.equal(count(f.shot.id, "image"), 0);
});

for (const inFlight of [true, false]) test(`旧覆盖拦截${inFlight ? "遇原生图仍在途只等待" : "遇人工作废资产只保留阻断"}，不重规划或补建`, async () => {
  const f = fixture("清禾", true); await step(); let row = checkpoint(f.episode.id);
  run("UPDATE jobs SET status='cancelled' WHERE id=?", row.active_job_id);
  for (const item of listAssetItems({ dramaId: f.drama.id })) addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  if (inFlight) {
    const job = createJob({ capability: "image", targetType: "shot", targetId: f.shot.id,
      profileId: "image-codex-local", request: { prompt: "原已提交关键帧" } });
    assert.ok(job.ok); run("UPDATE jobs SET status='running' WHERE id=?", job.job.id);
  } else run("UPDATE asset_items SET status='archived' WHERE id=?", listAssetItems({ dramaId: f.drama.id })[0]!.id);
  const block = { shotId: f.shot.id, shotCode: f.shot.code, category: "资产覆盖", reason: "资产缺依赖",
    inputSignature: keyframeInputSignature(getShot(f.shot.id)!), blockedAt: new Date().toISOString() };
  run(`UPDATE ${row.table} SET active_job_id=NULL,state_json=? WHERE id=?`, toJson({ keyframeBlocks: { [f.shot.id]: block } }), row.id);
  const before = count(f.shot.id);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.stage, "generate-keyframes"); assert.equal(count(f.shot.id), before);
  assert.equal(row.state.assetDiscovery, undefined); assert.equal(row.state.assetRepair, undefined);
  assert.equal(row.state.keyframeRemediationJob, undefined);
  if (inFlight) assert.match(row.message, /等待原任务终态/);
  else assert.equal(JSON.parse(row.error_json).code, "ASSET_REFERENCE_UNAVAILABLE");
});

async function mountedPropFixture(pauseBeforeReceipt = false, preparationProgress = false) {
  const f = fixture("空景");
  const first = "钥匙已经插入锁孔。";
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", first, toJson({ firstFrame: first, lastFrame: first }), f.shot.id);
  const item = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "KEY", entityName: "木匣钥匙", itemType: "prop-master", title: "木匣钥匙" });
  addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  await step(); let row = checkpoint(f.episode.id);
  finish(row.active_job_id, { decision: "covered", reason: "钥匙已经挂载，需独立核验短称", corrections: [],
    entities: [{ kind: "prop", name: item.entityName, quote: first, visual: "钥匙位于木匣锁孔", reason: "本镜开锁" }] });
  await step(); row = checkpoint(f.episode.id);
  const auditJobId = row.active_job_id;
  assert.equal(row.state.assetDiscovery.proposalJobId !== auditJobId, true);
  if (pauseBeforeReceipt) pauseEpisodePipeline(f.episode.id);
  if (preparationProgress) run("UPDATE asset_items SET status='approved' WHERE id=?", item.id);
  finish(auditJobId, { approved: true, reason: "锁孔内实际钥匙与本镜挂载实体一致", checks: [
    { kind: "prop", name: item.entityName, valid: true, evidence: "本镜唯一木匣锁孔中的钥匙承接同一开锁用途" }] });
  await step();
  return { ...f, item, auditJobId };
}

test("共享资产准备进度不能把原独立核验回执误判成另一个请求", async () => {
  const f = await mountedPropFixture(false, true);
  assert.equal(mountedPropIntroductionApproved(f.shot.id, f.item.id), true);
  assert.equal(checkpoint(f.episode.id).state.assetDiscovery, undefined);
  assert.equal(count(f.shot.id), 2, "仍只有原分析和独立核验两个文本请求");
  assert.equal(count(f.shot.id, "image"), 0);
});

test("本镜短称出场核验随实际资产准备保留，不扩散到另一镜，也不证明坠落状态", async () => {
  const f = await mountedPropFixture();
  assert.equal(mountedPropIntroductionApproved(f.shot.id, f.item.id), true);
  const other = createShot({ episodeId: f.episode.id, code: "SH002", title: "另一镜", prompt: "钥匙摆在桌上" });
  addShotAssetRef({ shotId: other.id, itemId: f.item.id });
  assert.ok(propAssetPreparationIssue(f.item.id, new Set([other.id])));
  run("UPDATE asset_items SET status='approved',approved_asset_id='prepared-file' WHERE id=?", f.item.id);
  assert.equal(mountedPropIntroductionApproved(f.shot.id, f.item.id), true, "准备进度不使已经成立的出场证明失效");
  run("UPDATE shots SET keyframe_prompt='本镜新增可见构图',video_prompt='木匣钥匙坠地' WHERE id=?", f.shot.id);
  assert.equal(mountedPropIntroductionApproved(f.shot.id, f.item.id), true, "衍生改写不污染确认剧情来源");
  assert.equal(inspectPropContinuity(f.shot.id).length, 1, "核验名称不是持有或释放的画面证据");
  assert.ok(propAssetPreparationIssue(f.item.id, new Set([f.shot.id])));
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});

for (const change of ["story", "identity", "variant", "receipt", "drama"] as const)
test(`旧本镜出场核验在 ${change} 变化后立即失效，不批准草稿`, async () => {
  const f = await mountedPropFixture(); assert.equal(mountedPropIntroductionApproved(f.shot.id, f.item.id), true);
  const { schedulingRead } = await import("./scheduling-reads.ts");
  const { shotSchedulingDependencies } = await import("./scheduling-dependencies.ts");
  const read = () => schedulingRead(`mounted-proof-test:${f.shot.id}`, () => mountedPropIntroductionApproved(f.shot.id, f.item.id),
    () => shotSchedulingDependencies(f.shot.id));
  assert.equal(read(), true);
  if (change === "story") run("UPDATE shots SET prompt='无人房间空无一物' WHERE id=?", f.shot.id);
  if (change === "identity") run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ continuity: { distinctFrom: ["钥匙"] } }), f.item.id);
  if (change === "variant") {
    const variant = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "KEY", entityName: "木匣钥匙", variant: "B", itemType: "prop-master", title: "另一版本" });
    addShotAssetRef({ shotId: f.shot.id, itemId: variant.id });
  }
  if (change === "receipt") run("UPDATE jobs SET status='failed' WHERE id=?", f.auditJobId);
  if (change === "drama") {
    const drama = createDrama({ title: "不同作品" });
    run("UPDATE episodes SET drama_id=? WHERE id=?", drama.id, f.episode.id);
  }
  assert.equal(read(), false, "缓存也须订阅实际核验回执和来源");
  assert.equal(getAssetItem(f.item.id)!.status, "draft"); assert.equal(count(f.shot.id, "image"), 0);
});

test("独立出场核验成功迟到不能越过人工暂停写入", async () => {
  const f = await mountedPropFixture(true);
  assert.equal(mountedPropIntroductionApproved(f.shot.id, f.item.id), false);
  assert.equal(get<any>("SELECT status FROM episode_pipelines WHERE episode_id=?", f.episode.id)!.status, "paused");
  assert.equal(getAssetItem(f.item.id)!.status, "draft"); assert.equal(count(f.shot.id, "image"), 0);
});

test("mounted evidence proposals reject dialogue-only, absent quotes, missing mounts and variants", () => {
  const f = fixture("空景");
  const action = "钥匙已经插入锁孔";
  const item = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "KEY", entityName: "木匣钥匙", itemType: "prop-master", title: "木匣钥匙" });
  addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", action, toJson({ firstFrame: action }), f.shot.id);
  const input = assetDiscoveryInput(f.shot.id, "全量清点", "inventory");
  const proposal = { decision: "covered", reason: "需独立核验", entities: [
    { kind: "prop", name: "木匣钥匙", quote: action, visual: "钥匙插入锁孔", reason: "开锁" }] };
  assert.equal(parseAssetDiscovery(toJson(proposal), input, true).decision, "covered");
  for (const changed of [
    { ...input, confirmed: JSON.stringify({ narrative: { firstFrame: "空景", dialogue: [action] } }) },
    { ...input, confirmed: JSON.stringify({ narrative: { firstFrame: "空景" } }) },
    { ...input, mounted: [] },
    { ...input, mounted: [...input.mounted!, { ...input.mounted![0]!, itemId: "different-version" }] },
    { ...input, library: input.library.map(entry => ({ ...entry, distinctFrom: ["钥匙"] })) },
  ]) assert.throws(() => parseAssetDiscovery(toJson(proposal), changed, true), /逐字出场依据/);
});

async function scenePipelineFixture(shortSource = false) {
  const f = fixture("空地");
  const first = `${shortSource ? "空地" : "人群让出的空地"}位于客舱中，林见星面朝段魁，石砾在她侧前半步处。`;
  const current = "空地位于客舱中，林见星面朝段魁，石砾在她侧前半步处。";
  const previous = createShot({ episodeId: f.episode.id, ord: 0, code: "SH000", title: "邻镜建立", prompt: first,
    specJson: toJson({ firstFrame: first, lastFrame: first }) });
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?", current, toJson({ firstFrame: current, lastFrame: current }), f.shot.id);
  const item = createAssetItem({ dramaId: f.drama.id, kind: "location", entityCode: "SPACE", entityName: "人群让出的空地",
    itemType: "location-master", title: "人群让出的空地" });
  addShotAssetRef({ shotId: previous.id, itemId: item.id });
  const own = () => { const row = get<any>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", f.shot.id)!;
    return { ...row, table: "episode_shot_pipelines", state: JSON.parse(row.state_json) }; };
  for (let i = 0; i < 5; i++) { await step(); run("UPDATE episode_shot_pipelines SET status='paused' WHERE scope_shot_id=?", previous.id);
    if (get<any>("SELECT active_job_id FROM episode_shot_pipelines WHERE scope_shot_id=?", f.shot.id)?.active_job_id) break; }
  const row = own(); assert.ok(row.state.assetDiscovery.input.scene);
  const proposal = { decision: "mount", reason: "本镜简称指向邻镜已确认位置", corrections: [],
    bindings: [{ kind: "location", mention: "空地", itemIds: [item.id], sourceQuote: first, reason: "同一对峙站位中的场景简称" }],
    entities: [{ kind: "location", name: "空地", quote: current, visual: "沿用原空间", reason: "本镜可见" }] };
  finish(row.active_job_id, proposal);
  if (shortSource) {
    const key = `generate-keyframes:asset-discovery:${f.shot.id}`;
    const { planRecoveryIssue } = await import("./recovery-policy.ts");
    const issue = planRecoveryIssue({ key, runId: row.run_id, inputVersion: row.state.assetDiscovery.input.inputSignature,
      code: "ASSET_DISCOVERY_INVALID", message: "邻镜引文未建立该实体的出场", retryable: true });
    issue.attempts.technical = 6; issue.nextCheckAt = "2099-01-01T00:00:00Z";
    row.state.assetDiscovery.invalidJobId = row.active_job_id;
    row.state.activeRecoveryKey = key; row.state.recoveryIssues = { [key]: issue };
    run(`UPDATE ${row.table} SET state_json=? WHERE id=?`, toJson(row.state), row.id);
  }
  await step();
  const pending = own(); assert.ok(pending.state.assetDiscovery.proposalJobId);
  const auditRequest = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", pending.active_job_id).input_json);
  assert.equal(auditRequest.options.taskRole, "scene-asset-binding-audit");
  assert.equal(auditRequest.prompt, sceneBindingAuditRequest(pending.state.assetDiscovery.input.scene, proposal.bindings as any).prompt);
  const audit = (approved = true) => ({ approved, reason: approved ? "两镜实际位置关系一致" : "无法确定是否另一处空地",
    checks: [{ kind: "location", mention: "空地", valid: approved, evidence: "均在客舱中，林见星面对段魁、石砾在她侧前半步，位置关系未改变。" }] });
  return { ...f, previous, item, own, proposal, pending, audit, sourceJobId: row.active_job_id };
}

for (const outcome of ["approved", "frame-label-approved", "mounted-denied", "binding-denied", "paused"] as const)
test(`E07 双引文与已有短称恢复须两个独立回执，保留预算和原资产：${outcome}`, async () => {
  const f=fixture("空景"),first="旧档房内，旧纸平铺长案上，青禾站在长案旁。",
    current="承接上一镜，旧纸与旧档并列平铺长案，青禾仍站在长案旁，纸页位置未变。";
  const previous=createShot({episodeId:f.episode.id,ord:0,code:"SH000",title:"原纸页",prompt:first,specJson:toJson({firstFrame:first,lastFrame:first})});
  const own=()=>{const row=get<any>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?",f.shot.id);
    return row?{...row,table:"episode_shot_pipelines",state:JSON.parse(row.state_json)}:undefined;};
  run("UPDATE shots SET prompt=?,spec_json=? WHERE id=?",current,toJson({firstFrame:current,lastFrame:current,
    sceneContinuity:{mode:"continuous",previousShotId:previous.id}}),f.shot.id);
  const previousPath=join(directory,previous.id+".png");writeFileSync(previousPath,Buffer.from("previous selected fixture"));
  const previousImage=createShotAsset({dramaId:f.drama.id,shotId:previous.id,kind:"image",mime:"image/png",path:previousPath,bytes:25,sha256:previous.id});
  run("UPDATE assets SET selected=1 WHERE id=?",previousImage.id);
  const paper=createAssetItem({dramaId:f.drama.id,kind:"prop",entityCode:"PAPER",entityName:"十年前旧纸片",itemType:"prop-master",title:"原旧纸"}),
    archive=createAssetItem({dramaId:f.drama.id,kind:"prop",entityCode:"ARCHIVE",entityName:"十年前寺庙遇刺旧档",itemType:"prop-master",title:"原旧档"});
  addShotAssetRef({shotId:previous.id,itemId:paper.id});addShotAssetRef({shotId:f.shot.id,itemId:archive.id});
  for(let i=0;i<5;i++){await step();run("UPDATE episode_shot_pipelines SET status='paused' WHERE scope_shot_id=?",previous.id);
    if(own()?.active_job_id)break;}
  let row=own()!,sourceId=row.active_job_id;assert.ok(sourceId,toJson({status:row.status,stage:row.stage,message:row.message,state:row.state}));
  const proposal={decision:"covered",reason:"原道具可沿用，但本镜仍需复用挂载",corrections:[],entities:[
    {kind:"prop",name:paper.entityName,quote:current,visual:"沿用原纸片",reason:"承接长案纸页"},
    {kind:"prop",name:archive.entityName,quote:current,visual:"沿用原旧档",reason:"本镜可见旧档"}],
    bindings:[{kind:"prop",mention:paper.entityName,itemIds:[paper.id],
      ...(outcome==="frame-label-approved"?{sourceQuote:`起始画面：${first}`,currentQuote:`结束画面：${current}`}
        :{sourceQuote:`本镜：「${current}」；上一镜：「${first}」`}),reason:"同一长案纸片"}]};
  finish(sourceId,proposal);
  const legacy=assetDiscoveryRequest(row.state.assetDiscovery.input,2),original=requestOf(sourceId);
  run("UPDATE jobs SET input_json=? WHERE id=?",toJson({...original,...legacy,options:{...original.options,...legacy.options}}),sourceId);
  const {planRecoveryIssue}=await import("./recovery-policy.ts");
  const key=`generate-keyframes:${f.shot.id}:blocked`,issue=planRecoveryIssue({key,runId:row.run_id,inputVersion:"original-block",
    code:"ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED",message:"没有两镜确认剧情的逐字来源",retryable:false});
  issue.attempts={technical:3,content:2,paid:1};
  row.state.recoveryIssues={[key]:issue};row.state.blockedInputSignature="original-block";
  run(`UPDATE ${row.table} SET status='attention',state_json=?,error_json=? WHERE id=?`,toJson(row.state),toJson({code:issue.code,message:issue.message}),row.id);
  if(outcome==="paused")pauseEpisodePipeline(f.episode.id);
  await step();await step();row=own()!;
  if(outcome==="paused"){assert.equal(count(f.shot.id),1);assert.equal(listShotAssetRefs(f.shot.id).length,1);return;}
  assert.equal(requestOf(row.active_job_id).options.taskRole,"mounted-asset-evidence-audit");
  const mountedId=row.active_job_id,mountedOk=outcome!=="mounted-denied";
  finish(mountedId,{approved:mountedOk,reason:"按本镜旧档位置核验",checks:[{kind:"prop",name:archive.entityName,valid:mountedOk,evidence:current}]});
  await step();row=own()!;
  if(!mountedOk){assert.equal(row.status,"attention");assert.equal(listShotAssetRefs(f.shot.id).length,1);return;}
  assert.equal(requestOf(row.active_job_id).options.taskRole,"scene-asset-binding-audit");
  assert.equal(row.state.assetDiscovery.mountedAuditJobId,mountedId);
  const bindingOk=outcome==="approved"||outcome==="frame-label-approved";
  finish(row.active_job_id,{approved:bindingOk,reason:"独立核对两镜长案纸页",checks:[{kind:"prop",mention:paper.entityName,valid:bindingOk,evidence:`${first}；${current}`} ]});
  await step();row=own()!;
  assert.equal(listAssetItems({dramaId:f.drama.id}).length,2);assert.equal(count(f.shot.id,"image"),0);assert.equal(count(f.shot.id,"video"),0);
  assert.equal(getShot(f.shot.id)!.prompt,current);assert.deepEqual(row.state.recoveryIssues[key].attempts,{technical:3,content:2,paid:1});
  assert.equal(get<any>("SELECT output_json FROM jobs WHERE id=?",sourceId)!.output_json,toJson({kind:"text",text:toJson(proposal)}));
  if(bindingOk){assert.equal(listShotAssetRefs(f.shot.id).length,2);assert.ok(listShotAssetRefs(f.shot.id).some(ref=>ref.itemId===paper.id));
    assert.equal(row.state.recoveryIssues[key].status,"resolved");assert.equal(getAssetItem(paper.id)!.status,"draft");}
  else {assert.equal(row.status,"attention");assert.equal(listShotAssetRefs(f.shot.id).length,1);}
});

test("邻镜绑定复核格式修复仍通过原子来源闸门；只复用原 ID", async () => {
  const f = await scenePipelineFixture(); const invalidId = f.pending.active_job_id;
  finish(invalidId, "truncated-scene-audit"); await step(); let row = f.own(); due(row); await step(); row = f.own();
  assert.equal(requestOf(row.active_job_id).options.taskRole, "scene-asset-binding-audit");
  assert.ok(requestOf(row.active_job_id).prompt.includes("truncated-scene-audit"));
  finish(row.active_job_id, f.audit()); await step(); row = f.own();
  assert.equal(row.stage, "prepare-assets"); assert.equal(listShotAssetRefs(f.shot.id)[0]!.itemId, f.item.id);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 1); assert.equal(count(f.shot.id, "image"), 0);
  assert.equal(get<any>("SELECT status FROM jobs WHERE id=?", invalidId).status, "succeeded");
});
test("流水线局部绑定审核超时接回同一提案，通过后原 ID 挂载并进入准备，不重复造资产", async () => {
  const f = await scenePipelineFixture();
  assert.equal(listShotAssetRefs(f.shot.id).length, 0); assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 1);
  run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_TIMEOUT", retryable: true, message: "原独立复核超时" }), f.pending.active_job_id);
  await step(); let row = f.own(); due(row); await step(); row = f.own();
  assert.notEqual(row.active_job_id, f.pending.active_job_id);
  assert.deepEqual(row.state.assetDiscovery.proposal, f.proposal);
  assert.equal(row.state.assetDiscovery.proposalJobId, f.pending.state.assetDiscovery.proposalJobId);
  finish(row.active_job_id, f.audit()); await step(); row = f.own();
  assert.equal(row.stage, "prepare-assets"); assert.equal(row.state.assetDiscovery, undefined);
  assert.equal(listShotAssetRefs(f.shot.id)[0]!.itemId, f.item.id);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 1); assert.equal(count(f.shot.id, "image"), 0);
  assert.equal(assetCoverageBasis(f.shot.id), "current");
});

for (const approved of [true, false]) test(`旧短称语义等待接回原成功提案进入独立审核，不重复同文分析：${approved}`, async () => {
  const f = await scenePipelineFixture(true);
  assert.equal(f.pending.state.assetDiscovery.proposalJobId, f.sourceJobId);
  assert.equal(count(f.shot.id), 2, "仅原分析和独立审核，不再重提同文分析");
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  const key = `generate-keyframes:asset-discovery:${f.shot.id}`;
  assert.equal(f.pending.state.recoveryIssues[key].attempts.technical, 6, "旧记录留存，不清空预算");
  finish(f.pending.active_job_id, f.audit(approved)); await step(); const row = f.own();
  assert.equal(row.status, approved ? "running" : "attention");
  assert.equal(listShotAssetRefs(f.shot.id).length, approved ? 1 : 0);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 1);
  assert.equal(getAssetItem(f.item.id)!.status, "draft");
  assert.equal(count(f.shot.id), 2); assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});
test("局部绑定复核否决不会偷偷补建替代场景或批准草稿", async () => {
  const f = await scenePipelineFixture(); finish(f.pending.active_job_id, f.audit(false)); await step();
  const row = f.own(); assert.equal(row.status, "attention"); assert.equal(JSON.parse(row.error_json).code, "ASSET_DISCOVERY_DECISION");
  assert.equal(listShotAssetRefs(f.shot.id).length, 0); assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 1);
  assert.equal(getAssetItem(f.item.id)!.status, "draft"); assert.equal(count(f.shot.id, "image"), 0);
});
test("绑定独立复核暂停不写回，恢复后邻镜改稿隔离迟到结论", async () => {
  const f = await scenePipelineFixture(); run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  finish(f.pending.active_job_id, f.audit()); await step(); assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  run("UPDATE shots SET prompt='新时空另一个客舱' WHERE id=?", f.previous.id);
  run("UPDATE episode_pipelines SET status='running' WHERE episode_id=?", f.episode.id); await step();
  assert.equal(listShotAssetRefs(f.shot.id).length, 0); assert.equal(count(f.shot.id, "image"), 0);
  assert.equal(f.own().state.assetDiscovery, undefined);
});

test("旧模型不支持错误保留资产分析原检查点，不误报准备耗尽、不扣内容预算", async () => {
  const f = fixture("小满", true); await step();
  const before = checkpoint(f.episode.id);
  run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_RUN_FAILED", retryable: true,
    message: "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account." }), before.active_job_id);
  await step();
  const stopped = checkpoint(f.episode.id);
  assert.equal(stopped.status, "attention");
  assert.equal(JSON.parse(stopped.error_json).code, "CODEX_MODEL_UNAVAILABLE");
  assert.equal(stopped.active_job_id, before.active_job_id);
  assert.deepEqual(stopped.state.assetDiscovery, before.state.assetDiscovery);
  assert.deepEqual(stopped.state.retryAttempts, before.state.retryAttempts);
  assert.equal(count(f.shot.id), 1);
  assert.equal(count(f.shot.id, "image"), 0);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2);
});

test("资产设定阶段的旧模型错误保留原任务和挂载，不包装为准备耗尽", async () => {
  const f = fixture("小满", true); await step();
  const row = checkpoint(f.episode.id);
  const item = listAssetItems({ dramaId: f.drama.id })[0]!;
  assert.ok(addShotAssetRef({ shotId: f.shot.id, itemId: item.id }).ok);
  run("UPDATE jobs SET status='cancelled' WHERE id=?", row.active_job_id);
  const job = createJob({ capability: "text", targetType: "asset-item", targetId: item.id,
    profileId: "text-codex-local", request: { prompt: "原资产设定", options: { assetBriefTask: true } } });
  assert.ok(job.ok);
  const state = { activeAction: "asset-brief", activeTargetId: item.id, assetPhases: { [item.id]: "brief" } };
  const error = { code: "CODEX_RUN_FAILED", retryable: true,
    message: "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account." };
  run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson(error), job.job.id);
  run(`UPDATE ${row.table} SET stage='prepare-assets',active_job_id=?,state_json=? WHERE id=?`, job.job.id, toJson(state), row.id);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    assert.ok(String(url).endsWith(`/design-brief/${job.job.id}`));
    return Response.json({ ok: true, status: "failed", error });
  };
  try { await step(); } finally { globalThis.fetch = originalFetch; }
  const stopped = checkpoint(f.episode.id);
  assert.equal(stopped.status, "attention");
  assert.equal(JSON.parse(stopped.error_json).code, "CODEX_MODEL_UNAVAILABLE");
  assert.equal(stopped.active_job_id, job.job.id);
  assert.equal(stopped.state.activeTargetId, item.id);
  assert.deepEqual(stopped.state.assetPhases, state.assetPhases);
  assert.equal(stopped.state.retryAttempts, undefined);
  assert.equal(count(item.id, "image"), 0);
  assert.equal(listShotAssetRefs(f.shot.id).length, 1);
});

async function formalFixture() {
  const f = fixture("清禾", true);
  for (const item of listAssetItems({ dramaId: f.drama.id })) {
    const path = join(directory, `${item.id}.png`); writeFileSync(path, "formal original");
    const asset = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path, bytes: 15, sha256: item.id });
    run("UPDATE assets SET shot_id=NULL,asset_item_id=? WHERE id=?", item.id, asset.id);
    run("UPDATE asset_items SET status='approved',approved_asset_id=?,prompt='固定圆脸，黑色长发，白色长袍' WHERE id=?", asset.id, item.id);
    assert.ok(addShotAssetRef({ shotId: f.shot.id, itemId: item.id }).ok);
  }
  const path = join(directory, `${f.shot.id}.png`); writeFileSync(path, "failed candidate");
  const candidate = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path, bytes: 16, sha256: f.shot.id });
  flag(f, candidate.id); await step(); await step();
  const row = checkpoint(f.episode.id);
  assert.ok(row.state.assetDiscovery?.input.formal?.visualAvailable);
  const proposal = { decision: "correct-asset", reason: "原图脸型与确认契约不一致", entities: [],
    corrections: row.state.assetDiscovery.input.formal.assets.map((a: any) => ({ itemId: a.itemId, assetId: a.assetId,
      ruleId: "ASSET_FORM", quote: "固定圆脸", location: "原图面部", observation: "原图呈细长脸", instruction: "恢复固定圆脸，不改变原服装发型" })) };
  const audit = (approved = true) => ({ approved, reason: approved ? "原图确实需要恢复确认脸型" : "原图是正确的，分镜提示词没有明确遵循面部参考",
    checks: proposal.corrections.map((c: any) => ({ itemId: c.itemId, assetId: c.assetId, valid: approved, evidence: "逐项对照原图面部与固定圆脸契约" })) });
  finish(row.active_job_id, proposal); await step();
  const pending = checkpoint(f.episode.id);
  assert.ok(pending.state.assetDiscovery.proposalJobId);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2, "仅提案不建修订资产");
  const request = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", pending.active_job_id).input_json);
  assert.equal(request.options.taskRole, "formal-asset-correction-audit");
  assert.equal(request.referenceImages.length, 3);
  return { ...f, candidate, proposal, audit, pending };
}

test("正式纠形独立审核截断只重试原审核；通过后进入准备，关自动审核仍需验收修订资产", async () => {
  const f = await formalFixture();
  finish(f.pending.active_job_id, "truncated"); await step();
  const broken = checkpoint(f.episode.id);
  assert.equal(broken.state.assetDiscovery.invalidJobId, f.pending.active_job_id);
  due(broken); await step();
  const retried = checkpoint(f.episode.id);
  assert.notEqual(retried.active_job_id, f.pending.active_job_id);
  assert.deepEqual(retried.state.assetDiscovery.proposal, f.proposal);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2);
  finish(retried.active_job_id, f.audit()); await step();
  const prepared = checkpoint(f.episode.id);
  assert.equal(prepared.stage, "prepare-assets");
  assert.equal(prepared.state.assetRepair.returnStage, "generate-keyframes");
  assert.equal(prepared.state.assetDiscovery, undefined);
  const ids = prepared.state.assetRepair.itemIds as string[];
  assert.equal(ids.length, 2); assert.ok(ids.every(id => getAssetItem(id)!.status === "draft"));
  const { getAdapter } = await import("../providers/adapters/index.ts");
  const adapter = getAdapter("codex-agent")!, previous = adapter.run, previousFetch = globalThis.fetch;
  let briefReviews = 0, imageReviews = 0, approvals = 0;
  adapter.run = async (_ctx, request) => {
    const role = String(request.options?.taskRole);
    assert.equal(role, "workflow-auto-review");
    assert.match(request.prompt, /correctionRequirements/);
    assert.match(request.prompt, /恢复固定圆脸，不改变原服装发型/);
    if (request.referenceImages?.length) imageReviews++;
    else briefReviews++;
    return { ok: true, output: { kind: "text", text: toJson({ status: "pass", score: 95, issues: [], feedback: "", warnings: [], findings: [] }) } };
  };
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const jobMatch = /\/api\/jobs\/([^/]+)$/u.exec(path);
    if (jobMatch) {
      const job = get<any>("SELECT * FROM jobs WHERE id=?", jobMatch[1]!);
      return Response.json({ ok: true, job: { id: job.id, status: job.status, output: JSON.parse(job.output_json) } });
    }
    const match = /\/api\/asset-items\/([^/]+)\/(design-brief|generate|approve)/u.exec(path); assert.ok(match, path);
    const [, itemId, action] = match; assert.ok(ids.includes(itemId!));
    if (action === "design-brief") return Response.json({ ok: true, mode: "immediate", result: { prompt: "恢复固定圆脸，不改变原服装发型", negativePrompt: "水印", warnings: [] } });
    if (action === "generate") {
      const path = join(directory, `${itemId}.png`); writeFileSync(path, "corrected fixture");
      const asset = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path, bytes: 17, sha256: itemId! });
      run("UPDATE assets SET shot_id=NULL,asset_item_id=? WHERE id=?", itemId!, asset.id);
      const id = newId("job");
      run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,output_json,created_at)
        VALUES(?,?,'image','image-codex-local','{}','asset-item',?,'{}','succeeded',?,?)`, id, f.drama.id, itemId!, toJson({ kind: "image", assetId: asset.id }), new Date().toISOString());
      return Response.json({ ok: true, job: { id } });
    }
    approvals++;
    const body = JSON.parse(String(init?.body));
    run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", body.assetId, itemId!);
    return Response.json({ ok: true });
  };
  try { for (let i = 0; i < 18 && checkpoint(f.episode.id).stage === "prepare-assets"; i++) await step(); }
  finally { adapter.run = previous; globalThis.fetch = previousFetch; }
  assert.equal(checkpoint(f.episode.id).stage, "generate-keyframes", toJson(checkpoint(f.episode.id)));
  assert.equal(briefReviews, 2); assert.equal(imageReviews, 2); assert.equal(approvals, 2);
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});

test("正式纠形独立否决回到文字重规划，不新建资产、不继续抽图", async () => {
  const f = await formalFixture();
  finish(f.pending.active_job_id, f.audit(false)); await step();
  const row = checkpoint(f.episode.id);
  assert.equal(row.state.assetDiscovery, undefined);
  assert.match(row.state.keyframeBlocks[f.shot.id].reason, /原图是正确/);
  assert.equal(row.state.keyframeBlocks[f.shot.id].repairEvidence, undefined);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2);
  assert.equal(count(f.shot.id, "image"), 0);
});

test("独立纠形审核的暂停及人工改稿隔离迟到回执", async () => {
  const f = await formalFixture();
  pauseEpisodePipeline(f.episode.id);
  finish(f.pending.active_job_id, f.audit()); await step();
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2);
  resumeEpisodePipeline(f.episode.id);
  run("UPDATE shots SET prompt='清禾独自走出客舱，已经人工改稿' WHERE id=?", f.shot.id);
  await step();
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2);
  assert.equal(checkpoint(f.episode.id).state.assetDiscovery, undefined);
});

test("正式修订切换到无视觉模式不能沿用关闭审核政策直接批准", async () => {
  const f = await formalFixture();
  finish(f.pending.active_job_id, f.audit()); await step();
  const row = checkpoint(f.episode.id);
  const item = getAssetItem(row.state.assetRepair.itemIds[0])!;
  const { auditAssetImage } = await import("./episode-pipeline.ts");
  await assert.rejects(auditAssetImage({ ...JSON.parse(row.config_json), automationMode: "deepseek", autoReviewEnabled: false }, item, f.candidate.path),
    (error: any) => error.code === "FORMAL_ASSET_VISUAL_REQUIRED");
  assert.equal(getAssetItem(item.id)!.status, "draft");
  assert.equal(count(f.shot.id, "image"), 0);
});

function emptyInventory(f: ReturnType<typeof fixture>) {
  run("UPDATE shots SET prompt='客舱空无一人' WHERE id=?", f.shot.id);
  const planned = planEpisodeMountingFromOutput(f.episode.id, toJson({ shots: [{ index: 1, characters: [], locations: [], props: [] }], newEntities: [] }));
  assert.ok(planned.ok); applyEpisodeMounting(planned.plan);
  assert.equal(assetCoverageBasis(f.shot.id), "current");
}

test("无清点回执的旧镜头先清点，通道 A→B→A 只替换未执行分析且不复用取消任务", async () => {
  const f = fixture("路由核对");
  assert.equal(assetCoverageBasis(f.shot.id), "unknown");
  upsertProfile({ ...getProfile("text-codex-local")!, id: "text-codex-inventory-alternate" });
  await step();
  const original = checkpoint(f.episode.id);
  assert.equal(original.state.assetDiscovery.input.purpose, "inventory");
  const ids = [original.active_job_id];
  for (const profileId of ["text-codex-inventory-alternate", "text-codex-local"]) {
    pauseEpisodePipeline(f.episode.id);
    const snapshot = get<any>("SELECT * FROM jobs WHERE id=?", ids.at(-1)!);
    resumeEpisodePipeline(f.episode.id, { textProfileId: profileId });
    assert.equal(checkpoint(f.episode.id).active_job_id, null);
    assert.equal(checkpoint(f.episode.id).state.assetDiscovery, undefined);
    await step(); const current = checkpoint(f.episode.id);
    assert.ok(current.active_job_id); assert.ok(!ids.includes(current.active_job_id));
    const created = get<any>("SELECT * FROM jobs WHERE id=?", current.active_job_id);
    assert.equal(created.profile_id, profileId); assert.equal(created.status, "queued");
    const cancelled = get<any>("SELECT * FROM jobs WHERE id=?", snapshot.id);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.input_json, snapshot.input_json);
    assert.equal(cancelled.profile_snapshot_json, snapshot.profile_snapshot_json);
    ids.push(current.active_job_id);
    pauseEpisodePipeline(f.episode.id); resumeEpisodePipeline(f.episode.id, { textProfileId: profileId });
    await step(); assert.equal(checkpoint(f.episode.id).active_job_id, current.active_job_id);
  }
  assert.equal(count(f.shot.id), 3); assert.equal(count(f.shot.id, "image"), 0);
  finish(ids.at(-1)!, report(f.name, f.prompt)); await step();
  assert.equal(assetCoverageBasis(f.shot.id), "current");
  assert.equal(checkpoint(f.episode.id).stage, "prepare-assets");
});

test("已开始的清点任务切换通道后仍接回原结果，不重复提交文字或图片", async () => {
  const f = fixture("原任务持有者"); await step();
  const original = checkpoint(f.episode.id);
  run("UPDATE jobs SET status='running',attempt=1 WHERE id=?", original.active_job_id);
  const snapshot = get<any>("SELECT * FROM jobs WHERE id=?", original.active_job_id);
  upsertProfile({ ...getProfile("text-codex-local")!, id: "text-codex-inventory-started" });
  pauseEpisodePipeline(f.episode.id);
  resumeEpisodePipeline(f.episode.id, { textProfileId: "text-codex-inventory-started" });
  await step();
  assert.equal(checkpoint(f.episode.id).active_job_id, original.active_job_id);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", original.active_job_id), snapshot);
  finish(original.active_job_id, report(f.name, f.prompt)); await step();
  assert.equal(checkpoint(f.episode.id).stage, "prepare-assets");
  assert.equal(count(f.shot.id), 1); assert.equal(count(f.shot.id, "image"), 0);
});

test("确认剧情新增库中全无的人物，付费生图前自动重新清点，不等已有覆盖错误或图片否决", async () => {
  const f = fixture("林岚"); emptyInventory(f);
  run("UPDATE shots SET prompt=? WHERE id=?", f.prompt, f.shot.id);
  assert.equal(assetCoverageBasis(f.shot.id), "stale");
  await step();
  const row = checkpoint(f.episode.id);
  assert.equal(row.state.assetDiscovery.input.purpose, "inventory");
  assert.equal(row.state.activeAction, "asset-discovery");
  assert.deepEqual(row.state.assetDiscovery.input.mounted, []);
  assert.equal(count(f.shot.id, "image"), 0);
  finish(row.active_job_id, report(f.name, f.prompt)); await step();
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2);
  assert.equal(listShotAssetRefs(f.shot.id).length, 2);
  assert.equal(assetCoverageBasis(f.shot.id), "current");
  assert.equal(checkpoint(f.episode.id).stage, "prepare-assets");
  assert.equal(count(f.shot.id, "image"), 0);
});

test("改稿后完整清点无新实体只分析一次，重复调度保持原生图任务", async () => {
  const f = fixture(); emptyInventory(f);
  run("UPDATE shots SET prompt='客舱空无一人，光线逐渐变暗' WHERE id=?", f.shot.id);
  await step(); const row = checkpoint(f.episode.id);
  finish(row.active_job_id, { decision: "covered", reason: "仅空景光线变化，没有需要新建或补挂的稳定实体", entities: [] });
  await step(); assert.equal(assetCoverageBasis(f.shot.id), "current");
  const originalFetch = globalThis.fetch; let submits = 0;
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/generate")) {
      submits++; assert.equal(JSON.parse(String(init?.body)).capability, "image");
      const created = createJob({ capability: "image", targetType: "shot", targetId: f.shot.id,
        profileId: "image-codex-local", request: { prompt: "确认的空景四格" } });
      assert.ok(created.ok); return Response.json({ job: { id: created.job.id } });
    }
    const id = path.split("/").at(-1)!;
    const job = get<any>("SELECT id,status FROM jobs WHERE id=?", id); assert.ok(job);
    return Response.json({ job });
  };
  try { for (let i = 0; i < 4; i++) await step(); } finally { globalThis.fetch = originalFetch; }
  assert.equal(count(f.shot.id), 1); assert.equal(submits, 1); assert.equal(count(f.shot.id, "image"), 1);
  assert.equal(assetCoverageBasis(f.shot.id), "current");
});

test("已覆盖判定必须匹配挂载；局部补缺不能证明完整覆盖，登记别名变化使旧建议失效", () => {
  const f = fixture("患者", true);
  const inventory = assetDiscoveryInput(f.shot.id, "全量清点", "inventory");
  const covered = { ...report(f.name, f.prompt), decision: "covered" };
  assert.throws(() => parseAssetDiscovery(toJson(covered), inventory), /未完整挂载/);
  assert.throws(() => parseAssetDiscovery(toJson({ decision: "covered", reason: "误放行", entities: [] }), assetDiscoveryInput(f.shot.id, "错误")), /绕过/);
  for (const item of listAssetItems({ dramaId: f.drama.id })) addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  assert.equal(parseAssetDiscovery(toJson(covered), assetDiscoveryInput(f.shot.id, "全量清点", "inventory")).decision, "covered");
  assert.equal(assetCoverageBasis(f.shot.id), "unknown");
  const input = assetDiscoveryInput(f.shot.id, "补缺"), delta = assetDiscoveryPlan(input, parseAssetDiscovery(toJson(report(f.name, f.prompt)), input));
  assert.ok(delta.ok); applyEpisodeMounting(delta.plan);
  assert.equal(assetCoverageBasis(f.shot.id), "unknown", "局部补缺没有伪造整镜清点回执");
  for (const item of listAssetItems({ dramaId: f.drama.id })) run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ continuity: { aliases: ["病人"] } }), item.id);
  run("UPDATE shots SET prompt='病人走进客舱' WHERE id=?", f.shot.id);
  assert.equal(parseAssetDiscovery(toJson({ ...report("病人", "病人走进客舱"), decision: "covered" }),
    assetDiscoveryInput(f.shot.id, "别名清点", "inventory")).decision, "covered", "registered alias refers to the same mounted identity");
  const old = assetDiscoveryInput(f.shot.id, "缺口");
  const proposed = parseAssetDiscovery(toJson(report("患者", "病人走进客舱")), old);
  for (const item of listAssetItems({ dramaId: f.drama.id })) run("UPDATE asset_items SET spec_json='{}' WHERE id=?", item.id);
  const result = assetDiscoveryPlan(old, proposed); assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "ASSET_DISCOVERY_STALE");
});

test("完整清点中的暂停、续跑与再次改稿：复用原任务且不写入迟到版本", async () => {
  const f = fixture(); emptyInventory(f);
  run("UPDATE shots SET prompt='客舱仍无人，灯光渐暗' WHERE id=?", f.shot.id);
  await step(); const row = checkpoint(f.episode.id);
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  finish(row.active_job_id, { decision: "covered", reason: "无人空景", entities: [] });
  await step(); assert.equal(assetCoverageBasis(f.shot.id), "stale");
  run("UPDATE shots SET prompt='林岚走入客舱' WHERE id=?", f.shot.id);
  run("UPDATE episode_pipelines SET status='running' WHERE episode_id=?", f.episode.id);
  await step(); assert.equal(assetCoverageBasis(f.shot.id), "stale");
  assert.equal(checkpoint(f.episode.id).state.assetDiscovery, undefined);
  await step();
  assert.notEqual(checkpoint(f.episode.id).active_job_id, row.active_job_id);
  assert.equal(count(f.shot.id), 2); assert.equal(count(f.shot.id, "image"), 0);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 0);
});

test("运行中未挂载草稿重新发现后复用挂载，自动返回准备资产，不新建重复实体", async () => {
  const f = fixture("小满", true); await step();
  const row = checkpoint(f.episode.id);
  assert.equal(row.state.activeAction, "asset-discovery");
  const request = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", row.active_job_id).input_json);
  assert.equal(request.options.taskRole, "runtime-asset-discovery");
  assert.equal(request.options.autoApplyPrompt, false);
  finish(row.active_job_id, report(f.name, f.prompt)); await step();
  const resumed = checkpoint(f.episode.id);
  assert.equal(resumed.stage, "prepare-assets");
  assert.equal(resumed.state.assetRepair.returnStage, "generate-keyframes");
  assert.equal(resumed.state.assetDiscovery, undefined);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2);
  assert.equal(listShotAssetRefs(f.shot.id).length, 2);
  assert.equal(count(f.shot.id, "image"), 0);
});

for (const returnStage of ["generate-keyframes", "generate-videos", "write-keyframe-prompts", "write-video-prompts"]) test(`缺资产经完整准备返回 ${returnStage} 原检查点，不陷入重复提示词改写`, async () => {
  const f = fixture("小满", returnStage !== "generate-keyframes");
  if (returnStage === "generate-keyframes") {
    flag(f); await step(); await step();
    const row = checkpoint(f.episode.id);
    assert.equal(row.state.activeAction, "asset-discovery");
    finish(row.active_job_id, report(f.name, f.prompt)); await step();
  } else {
    // Establish an existing per-shot checkpoint, then simulate a reference becoming
    // unavailable after this shot has already reached video generation.
    await step();
    const child = checkpoint(f.episode.id);
    run("UPDATE jobs SET status='cancelled' WHERE id=?", child.active_job_id);
    run("UPDATE episode_shot_pipelines SET stage=?,active_job_id=NULL,state_json='{}' WHERE id=?", returnStage, child.id);
    for (const item of listAssetItems({ dramaId: f.drama.id })) assert.ok(addShotAssetRef({ shotId: f.shot.id, itemId: item.id }).ok);
    run("UPDATE episode_pipelines SET stage=? WHERE episode_id=?", returnStage, f.episode.id);
    const before = count(f.shot.id);
    await step();
    assert.equal(count(f.shot.id), before, "先补真实依赖，而不是重写同一份视频提示词");
  }
  assert.equal(checkpoint(f.episode.id).stage, "prepare-assets");
  assert.equal(checkpoint(f.episode.id).state.assetRepair.returnStage, returnStage);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2);
  const originalFetch = globalThis.fetch;
  const generated: string[] = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const match = /\/api\/asset-items\/([^/]+)\/(design-brief|generate|approve)/u.exec(path);
    assert.ok(match, path);
    const [, itemId, action] = match;
    if (action === "design-brief") return Response.json({ ok: true, mode: "immediate", result: { prompt: `${f.name}的稳定外形设定`, negativePrompt: "水印", warnings: [] } });
    if (action === "generate") {
      assert.equal(JSON.parse(getAssetItem(itemId!)!.specJson).assetPreparationWorkflow.status, "brief-approved");
      const path = join(directory, `${itemId}.png`); writeFileSync(path, "fixture image");
      const asset = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path, bytes: 13, sha256: itemId! });
      run("UPDATE assets SET shot_id=NULL,asset_item_id=? WHERE id=?", itemId!, asset.id);
      const id = newId("job"); generated.push(itemId!);
      run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,output_json,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, f.drama.id, "image", "image-codex-local", "{}", "asset-item", itemId!, "{}", "succeeded",
        toJson({ kind: "image", assetId: asset.id }), new Date().toISOString());
      return Response.json({ ok: true, job: { id } });
    }
    const body = JSON.parse(String(init?.body));
    run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", body.assetId, itemId!);
    return Response.json({ ok: true });
  };
  // Existing job reads are local read-only API projections, no provider calls.
  const wrapped = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const match = /\/api\/jobs\/([^/]+)$/u.exec(String(url));
    if (match) {
      const job = get<any>("SELECT * FROM jobs WHERE id=?", match[1]!);
      return Response.json({ ok: true, job: { id: job.id, status: job.status, output: JSON.parse(job.output_json) } });
    }
    return wrapped(url, init);
  };
  try { for (let i = 0; i < 15 && checkpoint(f.episode.id).stage === "prepare-assets"; i++) await step(); }
  finally { globalThis.fetch = originalFetch; }
  assert.equal(checkpoint(f.episode.id).stage, returnStage);
  assert.equal(generated.length, 2);
  assert.equal(new Set(generated).size, 2);
  assert.ok(listShotAssetRefs(f.shot.id).every(ref => ref.ready));
  assert.equal(count(f.shot.id, "image"), 0, "补依赖期间没有重复提交分镜图片");
  assert.equal(count(f.shot.id, "video"), 0);
});

test("两集同时发现同一人物时复用同一组草稿；别名复用且只挂目标镜", () => {
  const first = fixture("患者", true);
  for (const item of listAssetItems({ dramaId: first.drama.id }))
    run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ continuity: { aliases: ["病人"] } }), item.id);
  const second = fixture("病人", false, first.drama.id);
  const a = assetDiscoveryInput(first.shot.id, "缺人物"), b = assetDiscoveryInput(second.shot.id, "缺人物");
  for (const [input, f] of [[a, first], [b, second]] as const) {
    const parsed = parseAssetDiscovery(toJson(report("患者", f.prompt)), input);
    const plan = assetDiscoveryPlan(input, parsed); assert.ok(plan.ok);
    assert.equal(plan.plan.shots.length, 1); applyEpisodeMounting(plan.plan);
  }
  assert.equal(listAssetItems({ dramaId: first.drama.id }).length, 2);
  assert.deepEqual(listShotAssetRefs(first.shot.id).map(r => r.itemId).sort(), listShotAssetRefs(second.shot.id).map(r => r.itemId).sort());
});

test("两份全新实体方案在建库前同时完成，先后应用只创建一组共享资产", () => {
  const first = fixture("林岚"), second = fixture("林岚", false, first.drama.id);
  const plans = [first, second].map(f => {
    const input = assetDiscoveryInput(f.shot.id, "缺少人物");
    const planned = assetDiscoveryPlan(input, parseAssetDiscovery(toJson(report(f.name, f.prompt)), input));
    assert.ok(planned.ok); return planned.plan;
  });
  assert.equal(applyEpisodeMounting(plans[0]!).createdItems, 2);
  assert.equal(applyEpisodeMounting(plans[1]!).createdItems, 0);
  assert.equal(listAssetItems({ dramaId: first.drama.id }).length, 2);
  assert.deepEqual(listShotAssetRefs(first.shot.id).map(r => r.itemId).sort(), listShotAssetRefs(second.shot.id).map(r => r.itemId).sort());
});

test("报告必须引用确认分镜；未知道具坠落在创建资产之前被拦截", () => {
  const f = fixture();
  run("UPDATE shots SET keyframe_prompt='凤冠突然坠地' WHERE id=?", f.shot.id);
  const input = assetDiscoveryInput(f.shot.id, "审核要求补凤冠");
  assert.throws(() => parseAssetDiscovery(toJson(report("凤冠", "凤冠突然坠地", "prop")), input), /逐字出场依据/);
  run("UPDATE shots SET prompt='凤冠突然坠地' WHERE id=?", f.shot.id);
  const changed = assetDiscoveryInput(f.shot.id, "补道具");
  const plan = assetDiscoveryPlan(changed, parseAssetDiscovery(toJson(report("凤冠", "凤冠突然坠地", "prop")), changed));
  assert.equal(plan.ok, false); if (!plan.ok) assert.equal(plan.code, "ASSET_DISCOVERY_STORY_CONFLICT");
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 0);
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  assert.ok(assetDiscoveryRequest(input).prompt.includes("衍生提示词"));
});

test("历史 invalid_json_schema 续跑修正已知旧格式，不修改旧回执或重复生图", async () => {
  const f = fixture("小满", true); await step();
  let row = checkpoint(f.episode.id);
  const originalId = row.active_job_id;
  const old = JSON.parse(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", originalId)!.input_json);
  old.options.codexOutputSchema.required = ["decision", "reason", "entities"];
  const historicalJson = toJson(old);
  run("UPDATE jobs SET input_json=?,status='failed',error_json=? WHERE id=?", historicalJson,
    toJson({ code: "CODEX_RUN_FAILED", message: "invalid_json_schema Missing corrections" }), originalId);
  await step();
  row = checkpoint(f.episode.id);
  assert.notEqual(row.active_job_id, originalId);
  const fresh = JSON.parse(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", row.active_job_id)!.input_json);
  assert.deepEqual(codexOutputSchemaIssues(fresh.options.codexOutputSchema), []);
  assert.equal(fresh.prompt, old.prompt);
  assert.deepEqual(fresh.referenceImages, old.referenceImages);
  assert.equal(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", originalId)!.input_json, historicalJson);
  assert.equal(count(f.shot.id), 2);
  assert.equal(count(f.shot.id, "image"), 0);
  assert.equal(count(f.shot.id, "video"), 0);
  const wrongRole = { ...old, options: { ...old.options, taskRole: "another-workflow" } };
  assert.equal(assetDiscoveryRetryRequest(wrongRole), wrongRole);
  const unknown = structuredClone(old); unknown.options.codexOutputSchema.properties.extra = { type: "string" };
  assert.equal(assetDiscoveryRetryRequest(unknown), unknown);
  finish(row.active_job_id, report(f.name, f.prompt)); await step();
  assert.equal(checkpoint(f.episode.id).stage, "prepare-assets");
});

test("资产发现连续技术失败与截断累计退避，只重试原分析；暂停和改稿不应用旧结果", async () => {
  const f = fixture("小满", true); await step();
  for (let attempt = 1; attempt <= 4; attempt++) {
    let row = checkpoint(f.episode.id);
    if (attempt % 2) run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_TIMEOUT", message: "测试超时", retryable: true }), row.active_job_id);
    else finish(row.active_job_id, "{truncated");
    await step(); row = checkpoint(f.episode.id);
    assert.equal(row.state.recoveryIssues[row.state.activeRecoveryKey].attempts.technical, attempt);
    due(row); await step();
    assert.equal(count(f.shot.id), attempt + 1);
    assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  }
  const row = checkpoint(f.episode.id);
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  finish(row.active_job_id, report(f.name, f.prompt)); await step();
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  run("UPDATE shots SET prompt='人工改为无人客舱' WHERE id=?", f.shot.id);
  run("UPDATE episode_pipelines SET status='running' WHERE episode_id=?", f.episode.id); await step();
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  assert.equal(checkpoint(f.episode.id).state.assetDiscovery, undefined);
  assert.equal(count(f.shot.id, "image"), 0);
  assert.equal(get<any>("SELECT COUNT(*) n FROM automation_recovery_observations WHERE run_id=? AND resolution_evidence IS NOT NULL", row.run_id)!.n, 0);
});

for (const legacy of [false, true]) test(`有效原报告才结清资产发现技术故障，${legacy ? "接回旧版遗失指针" : "重试派发不是成功"}`, async () => {
  const f = fixture("小满", true); await step();
  let row = checkpoint(f.episode.id);
  finish(row.active_job_id, "{truncated"); await step();
  row = checkpoint(f.episode.id);
  const key = row.state.activeRecoveryKey, input = row.state.assetDiscovery.input.inputSignature;
  due(row); await step(); row = checkpoint(f.episode.id);
  assert.equal(row.state.recoveryIssues[key].status, "retry_at");
  const originalReceipt = row.active_job_id;
  if (legacy) {
    delete row.state.activeRecoveryKey;
    run(`UPDATE ${row.table} SET state_json=? WHERE id=?`, toJson(row.state), row.id);
  }
  assert.equal(get<any>("SELECT resolution_evidence FROM automation_recovery_observations WHERE run_id=? AND issue_key=?", row.run_id, key)!.resolution_evidence, null);
  finish(originalReceipt, report(f.name, f.prompt)); await step();
  row = checkpoint(f.episode.id);
  assert.equal(row.stage, "prepare-assets");
  const resolved = row.state.recoveryIssues[key];
  assert.equal(resolved.status, "resolved"); assert.equal(resolved.inputVersion, input);
  assert.equal(resolved.resolutionEvidence, "original-analysis-recovered");
  assert.equal(resolved.resolutionJobId, originalReceipt); assert.equal(resolved.attempts.technical, 1);
  const proof = get<any>("SELECT * FROM automation_recovery_observations WHERE run_id=? AND issue_key=?", row.run_id, key)!;
  assert.equal(proof.resolution_job_id, originalReceipt); assert.equal(proof.resolution_evidence, "original-analysis-recovered");
  assert.equal(count(f.shot.id, "image"), 0);
});

test("连续超时每次只记一次并累计退避，恢复前不报告成功；新文本回执保留原问题身份", async () => {
  const f = fixture(); await step();
  let firstSeen = "", key = "";
  for (let attempt = 1; attempt <= 4; attempt++) {
    let row = checkpoint(f.episode.id);
    run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_TIMEOUT", message: "超时", retryable: true }), row.active_job_id);
    await step(); row = checkpoint(f.episode.id); key = row.state.activeRecoveryKey;
    const issue = row.state.recoveryIssues[key];
    firstSeen ||= issue.firstSeenAt;
    assert.equal(issue.firstSeenAt, firstSeen); assert.equal(issue.attempts.technical, attempt);
    assert.equal(issue.status, attempt >= 3 ? "waiting_provider" : "retry_at");
    await step(); assert.equal(count(f.shot.id), attempt, "退避期不派发");
    due(row); await step(); assert.equal(count(f.shot.id), attempt + 1);
  }
  let row = checkpoint(f.episode.id); finish(row.active_job_id, report(f.name, f.prompt)); await step();
  row = checkpoint(f.episode.id);
  assert.equal(row.state.recoveryIssues[key].attempts.technical, 4);
  assert.equal(row.state.recoveryIssues[key].resolutionEvidence, "original-analysis-recovered");
  assert.equal(row.state.recoveryIssues[key].firstSeenAt, firstSeen);
  assert.equal(count(f.shot.id, "image"), 0);
});

test("有效否决只恢复文字计算，不放行纠形；错任务回执不算技术恢复", async () => {
  for (const mismatch of [false, true]) {
    const f = await formalFixture();
    finish(f.pending.active_job_id, "truncated"); await step();
    let row = checkpoint(f.episode.id); const key = row.state.activeRecoveryKey;
    due(row); await step(); row = checkpoint(f.episode.id);
    if (mismatch) run("UPDATE jobs SET target_id=? WHERE id=?", newId("wrong-shot"), row.active_job_id);
    finish(row.active_job_id, f.audit(false)); await step(); row = checkpoint(f.episode.id);
    const proof = get<any>("SELECT * FROM automation_recovery_observations WHERE run_id=? AND issue_key=?", row.run_id, key)!;
    assert.equal(proof.resolution_evidence, mismatch ? null : "original-analysis-recovered");
    assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2);
    assert.equal(count(f.shot.id, "image"), 0);
    if (mismatch) assert.match(row.error_json, /ASSET_DISCOVERY_RECEIPT_MISMATCH/);
    else assert.equal(row.state.assetDiscoveryReports[f.shot.id].report.decision, "rewrite-prompt");
    run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  }
});

test("视频原任务仍在执行时，后来缺失的挂载不触发补图或重复提交", async () => {
  const f = fixture("小满", true);
  await step(); const child = checkpoint(f.episode.id);
  run("UPDATE jobs SET status='cancelled' WHERE id=?", child.active_job_id);
  run("UPDATE episode_shot_pipelines SET stage='generate-videos',active_job_id=NULL,state_json='{}' WHERE id=?", child.id);
  for (const item of listAssetItems({ dramaId: f.drama.id })) assert.ok(addShotAssetRef({ shotId: f.shot.id, itemId: item.id }).ok);
  const result = createJob({ capability: "video", targetType: "shot", targetId: f.shot.id,
    profileId: "video-jimeng-browser", request: { prompt: "原已确认视频内容" } });
  assert.ok(result.ok);
  run("UPDATE jobs SET status='running' WHERE id=?", result.job.id);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { assert.fail("原任务执行中不发出补资产/重写/重生请求"); };
  try { await step(); await step(); } finally { globalThis.fetch = originalFetch; }
  const waiting = checkpoint(f.episode.id);
  assert.equal(waiting.status, "running"); assert.equal(waiting.stage, "generate-videos");
  assert.equal(waiting.active_job_id, result.job.id); assert.equal(waiting.state.assetRepair, undefined);
  assert.equal(count(f.shot.id, "video"), 1); assert.equal(count(f.shot.id, "image"), 0);
});

for (const [cancelOwner, sharedPointer] of [[false, false], [false, true], [true, false]]) test(`共享缺失资产只生成一次，${cancelOwner ? "取消原准备者后其他集接回原任务" : sharedPointer ? "两集同时接回同一在途编号也只审批一次" : "两集分别唤醒原检查点"}`, async () => {
  const first = fixture("陆舟", true), second = fixture("陆舟", false, first.drama.id);
  await step();
  for (const f of [first, second]) {
    const row = checkpoint(f.episode.id);
    assert.equal(row.state.activeAction, "asset-discovery");
    finish(row.active_job_id, report(f.name, f.prompt));
  }
  await step();
  assert.ok([first, second].every(f => checkpoint(f.episode.id).stage === "prepare-assets"));
  const originalFetch = globalThis.fetch;
  const submitted: Array<{ id: string; itemId: string; assetId: string }> = [];
  const briefCalls: string[] = [], approvals: string[] = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const jobMatch = /\/api\/jobs\/([^/]+)$/u.exec(path);
    if (jobMatch) {
      const job = get<any>("SELECT * FROM jobs WHERE id=?", jobMatch[1]!);
      return Response.json({ ok: true, job: { id: job.id, status: job.status,
        output: job.output_json ? JSON.parse(job.output_json) : undefined } });
    }
    const match = /\/api\/asset-items\/([^/]+)\/(design-brief|generate|approve)/u.exec(path);
    assert.ok(match, `不允许缺依赖时调用分镜生成：${path}`);
    const [, itemId, action] = match;
    if (action === "design-brief") {
      briefCalls.push(itemId!);
      return Response.json({ ok: true, mode: "immediate", result: { prompt: "陆舟稳定外形设定", negativePrompt: "水印", warnings: [] } });
    }
    if (action === "generate") {
      const file = join(directory, `${newId("shared")}.png`); writeFileSync(file, "fixture image");
      const asset = createShotAsset({ dramaId: first.drama.id, shotId: first.shot.id, kind: "image", mime: "image/png", path: file, bytes: 13, sha256: itemId! });
      run("UPDATE assets SET shot_id=NULL,asset_item_id=? WHERE id=?", itemId!, asset.id);
      const id = newId("job"); submitted.push({ id, itemId: itemId!, assetId: asset.id });
      const headers = new Headers(init?.headers);
      const pipelineOwner = { pipelineId: headers.get("x-kernel-pipeline-id"), runId: headers.get("x-kernel-pipeline-run"),
        shotNodeId: headers.get("x-kernel-shot-node-id") };
      assert.ok(pipelineOwner.pipelineId && pipelineOwner.runId && pipelineOwner.shotNodeId);
      run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, id, first.drama.id, "image", "image-codex-local", "{}", "asset-item", itemId!,
        toJson({ options: { pipelineOwner } }), "queued", new Date().toISOString());
      return Response.json({ ok: true, job: { id } });
    }
    const body = JSON.parse(String(init?.body)); approvals.push(itemId!);
    run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", body.assetId, itemId!);
    return Response.json({ ok: true });
  };
  const awakened = new Set<string>(); let cancelledEpisode: string | undefined;
  try {
    for (let i = 0; i < 8 && !submitted.length; i++) await step();
    assert.equal(submitted.length, 1);
    const originalJob = submitted[0]!;
    // Multiple scheduling rounds while the shared image is pending must not submit again.
    for (let i = 0; i < 3; i++) await step();
    assert.equal(submitted.length, 1);
    if (sharedPointer) {
      // Reproduce the legitimate late-adoption schedule deterministically: both
      // dependency checkpoints may point at the same job; this is not a new submission.
      for (const f of [first, second]) {
        const follower = checkpoint(f.episode.id);
        run(`UPDATE ${follower.table} SET active_job_id=?,state_json=? WHERE id=?`, originalJob.id,
          toJson({ ...follower.state, activeTargetId: originalJob.itemId, activeAction: "asset-image" }), follower.id);
      }
    }
    if (cancelOwner) {
      const owner = [first, second].find(f => checkpoint(f.episode.id).active_job_id === originalJob.id)!;
      assert.ok(owner); cancelledEpisode = owner.episode.id;
      cancelEpisodePipeline(cancelledEpisode);
      await step();
      assert.equal(get<any>("SELECT status FROM jobs WHERE id=?", originalJob.id)!.status, "queued");
      const survivor = [first, second].find(f => f.episode.id !== cancelledEpisode)!;
      assert.equal(checkpoint(survivor.episode.id).active_job_id, originalJob.id, "存活依赖镜接回原编号");
      assert.equal(submitted.length, 1);
      const originalOwner = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", originalJob.id)!.input_json).options.pipelineOwner;
      assert.equal(jobBusinessOwnerDisposition(originalOwner, { type: "asset-item", id: originalJob.itemId }), "runnable",
        "执行器不能因原集取消而拒绝仍被其他运行集需要的共享任务");
    }
    for (let i = 0; i < 20 && awakened.size < (cancelOwner ? 1 : 2); i++) {
      for (const task of submitted) run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=? AND status='queued'",
        toJson({ kind: "image", assetId: task.assetId }), task.id);
      await step();
      for (const f of [first, second]) if (f.episode.id !== cancelledEpisode && checkpoint(f.episode.id).stage === "generate-keyframes") {
        awakened.add(f.episode.id);
        run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
      }
    }
  } finally { globalThis.fetch = originalFetch; }
  assert.equal(awakened.size, cancelOwner ? 1 : 2);
  assert.equal(submitted.length, 2); assert.equal(new Set(submitted.map(t => t.itemId)).size, 2);
  assert.equal(briefCalls.length, 2, JSON.stringify(briefCalls)); assert.equal(approvals.length, 2, JSON.stringify(approvals));
  assert.ok([first, second].every(f => listShotAssetRefs(f.shot.id).every(ref => ref.ready)));
  assert.ok([first, second].every(f => count(f.shot.id, "image") === 0 && count(f.shot.id, "video") === 0));
  if (cancelledEpisode) assert.equal(get<any>("SELECT status FROM episode_pipelines WHERE episode_id=?", cancelledEpisode)!.status, "cancelled");
  for (const f of [first, second]) cancelEpisodePipeline(f.episode.id);
  const owner = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", submitted[0]!.id)!.input_json).options.pipelineOwner;
  assert.equal(jobBusinessOwnerDisposition(owner, { type: "asset-item", id: submitted[0]!.itemId }), "cancelled",
    "没有运行中依赖时，共享资产也不能越过全部取消决定");
});
