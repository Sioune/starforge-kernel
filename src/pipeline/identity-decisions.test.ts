import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "starforge-identity-decisions-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, all, get, run, toJson, newId } = await import("../db.ts");
const { createDrama, createEpisode, createShot, getShot, updateShot } = await import("../domain.ts");
const { createAssetItem, getAssetItem, approveAssetDesignBrief } = await import("../assets/asset-items.ts");
const { addShotAssetRef, listShotAssetRefs, removeShotAssetRef } = await import("../assets/shot-refs.ts");
const { assetDiscoveryInput, assetDiscoveryRequest, assetDiscoveryReceiptInput } = await import("../assets/runtime-asset-discovery.ts");
const { mountedEvidenceAuditRequest, mountedEvidenceAuditReceiptMatches } = await import("../assets/mounted-evidence-audit.ts");
const { currentHumanEntityDecisions, entityIdentitySignature } = await import("../assets/human-entity-decisions.ts");
const { mountedPropIntroductionApproved } = await import("../assets/mounted-story-evidence.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { createJob } = await import("../engine/runner.ts");
const { startEpisodePipeline, getEpisodePipeline, getPipelineExecutionSnapshot, tickEpisodePipelines, inspectAssetPreparationRecovery } = await import("./episode-pipeline.ts");
const { assetPreparationInputVersion } = await import("./asset-preparation-policy.ts");
const { planRecoveryIssue } = await import("./recovery-policy.ts");
const { getShotIdentityDecision, getShotIdentityHandoff, resolveShotIdentityDecision, reconnectSavedShotIdentityDecision } = await import("./identity-decisions.ts");
const { checkpointMessageInfo } = await import("./checkpoint-messages.ts");
const { api } = await import("../api.ts");
seedProfilesIfEmpty();
const fetchBefore = globalThis.fetch;
globalThis.fetch = async () => assert.fail("身份决定和隔离回放不得调用供应商或收费生成");
afterEach(() => run("UPDATE episode_pipelines SET status='paused'"));
after(() => { globalThis.fetch = fetchBefore; db.close(); rmSync(dir, { recursive: true, force: true }); });
type Row = { id: string; run_id: string; status: string; stage: string; updated_at: string; state_json: string; active_job_id: string | null; error_json: string | null };
const rows = (table: string) => all<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY id`);
const finish = (id: string, output: unknown) => run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson(output) }), id);

function fixture() {
  const drama = createDrama({ title: "凤阙身份决定隔离验证" });
  const episode = createEpisode({ dramaId: drama.id, code: "E09", title: "身份不等于质量" });
  const story = "侯府书房房门紧闭，苏靖从暗格中取出包裹三层的旧布，书架留在原位。";
  const shot = createShot({ episodeId: episode.id, code: "SH003", title: "暗格旧证", prompt: story,
    specJson: toJson({ firstFrame: story, lastFrame: story }) });
  const sibling = createShot({ episodeId: episode.id, code: "SH004", title: "独立分支", prompt: "空景" });
  const room = createAssetItem({ dramaId: drama.id, kind: "location", entityCode: "ROOM", entityName: "苏靖书房", itemType: "location-master", title: "苏靖书房空间身份锚点" });
  const cloth = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "CLOTH", entityName: "旧襁褓", itemType: "prop-master", title: "旧襁褓形制锚点" });
  const shelf = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "SHELF", entityName: "暗格书架", itemType: "prop-master", title: "暗格书架形制锚点" });
  for (const item of [room, cloth, shelf]) addShotAssetRef({ shotId: shot.id, itemId: item.id });
  const parent = startEpisodePipeline(episode.id, { autoReviewEnabled: false, executionMode: "end-to-end", textProfileId: "text-codex-local" })!;
  getEpisodePipeline(episode.id, true);
  const nodeId = newId("spipe");
  const input = assetDiscoveryInput(shot.id, "完整清点", "inventory");
  const proposal = { decision: "covered" as const, reason: "原挂载短称需核验", corrections: [], entities: [
    { kind: "location" as const, name: room.entityName, quote: "侯府书房房门紧闭", visual: "封闭室内", reason: "本镜可见" },
    { kind: "prop" as const, name: cloth.entityName, quote: "苏靖从暗格中取出包裹三层的旧布", visual: "旧布三层包裹", reason: "本镜可见" },
    { kind: "prop" as const, name: shelf.entityName, quote: "书架留在原位", visual: "原书架", reason: "本镜可见" },
  ] };
  const created = createJob({ capability: "text", profileId: "text-codex-local", targetType: "shot", targetId: shot.id,
    request: { ...mountedEvidenceAuditRequest(input, proposal), options: { ...mountedEvidenceAuditRequest(input, proposal).options,
      pipelineOwner: { pipelineId: parent.id, runId: parent.runId, shotNodeId: nodeId } } } });
  assert.ok(created.ok);
  finish(created.job.id, { approved: false, reason: "两个身份对应未明", checks: proposal.entities.map((entity, i) => ({
    kind: entity.kind, name: entity.name, valid: i === 2, evidence: i === 2 ? "书架及位置用途成立" : `${entity.quote}不足以唯一证明为${entity.name}` })) });
  const state = { activeAction: "asset-discovery", activeTargetId: shot.id, completionTarget: "video",
    assetDiscovery: { input, proposal, proposalJobId: "original-full-inventory" },
    retryAttempts: { original: { attempts: 2 } }, assetGenerationAttempts: { [cloth.id]: 2 },
    recoveryIssues: { original: { key: "original", runId: parent.runId, inputVersion: input.inputSignature,
      code: "ASSET_DISCOVERY_DECISION", message: "原否决", category: "decision", action: "request-decision",
      attempts: { technical: 1, content: 2, paid: 0 }, status: "needs_decision" } } };
  const stamp = "2026-10-01T00:00:00.000Z";
  run("UPDATE episode_pipelines SET status='attention',stage='prepare-assets',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), parent.id);
  getEpisodePipeline(episode.id, true);
  for (const [s, id, status] of [[shot, nodeId, "attention"], [sibling, newId("spipe"), "paused"]] as const)
    run(`INSERT INTO episode_shot_pipelines (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,'prepare-assets',?,?,?,0,'原检查点',?,?,?)`, id, parent.id, s.id, episode.id, parent.runId, status,
    toJson(parent.config), toJson(s.id === shot.id ? state : { marker: "保留" }), s.id === shot.id ? created.job.id : null,
    toJson({ code: "ASSET_DISCOVERY_DECISION", message: "原身份否决" }), stamp, stamp);
  return { drama, episode, shot, sibling, room, cloth, shelf, parent, nodeId, input, proposal, auditId: created.job.id, state };
}
function submission(f: ReturnType<typeof fixture>) {
  const card = getShotIdentityDecision(f.episode.id, f.shot.id)!; assert.ok(card);
  return { token: card.token, choices: card.questions.map(question => ({ key: question.key, action: "confirm" as const, itemIds: question.currentItemIds,
    identitySignatures: question.currentItemIds.map(id=>question.assets.find(item=>item.id===id)!.identitySignature) })) };
}
async function step() {
  await tickEpisodePipelines("http://identity-test.local");
  const end = Date.now() + 4000;
  while (getPipelineExecutionSnapshot().lanes.some(l => l.active) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every(l => !l.active));
}
const child = (f: ReturnType<typeof fixture>) => get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.nodeId)!;

test("后台进度、图片就绪及新增无关资产不使已选对应卡片过期", () => {
  const f=fixture(), body=submission(f);
  run("UPDATE episode_shot_pipelines SET updated_at='2026-10-12T06:00:00.000Z',message='独立进度更新' WHERE id=?",f.nodeId);
  run("UPDATE asset_items SET status='generated' WHERE id=?",f.cloth.id);
  createAssetItem({dramaId:f.drama.id,kind:"prop",entityCode:"OTHER",entityName:"新出现的无关物件",itemType:"prop-master",title:"独立新资产"});
  assert.equal(getShotIdentityDecision(f.episode.id,f.shot.id)!.token,body.token);
  assert.equal(resolveShotIdentityDecision(f.episode.id,f.shot.id,body).resumed,true);
});

test("关键帧门槛模式旧否决的上下文过期后自动重新清点，保留原否决与次数，不留下消失的确认入口", async () => {
  const f = fixture(), oldJob = get("SELECT * FROM jobs WHERE id=?", f.auditId);
  const config = JSON.parse(get<any>("SELECT config_json FROM episode_pipelines WHERE id=?", f.parent.id)!.config_json);
  run("UPDATE episode_pipelines SET config_json=? WHERE id=?", toJson({ ...config, executionMode: "keyframe-gated" }), f.parent.id);
  const prior = createShot({ episodeId: f.episode.id, code: "SH002", title: "前镜更新", prompt: f.shot.prompt, specJson: f.shot.specJson });
  run("UPDATE shots SET ord=1 WHERE id=?", prior.id);
  run("UPDATE shots SET ord=2 WHERE id=?", f.shot.id);
  run("UPDATE shots SET ord=3 WHERE id=?", f.sibling.id);
  addShotAssetRef({ shotId: prior.id, itemId: f.room.id });
  updateShot(f.shot.id, { specJson: toJson({ ...JSON.parse(f.shot.specJson), sceneContinuity: { mode: "continuous", previousShotId: prior.id } }) });
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1,
    shotResumeFence: { runId: f.parent.runId, allowedCheckpointIds: [f.nodeId] } }), f.parent.id);
  assert.equal(getShotIdentityDecision(f.episode.id, f.shot.id), null, "旧否决不能认证变化后的上下文");
  await step(); await step();
  const current = child(f), state = JSON.parse(current.state_json);
  assert.equal(current.status, "running"); assert.ok(current.active_job_id);
  assert.notEqual(current.active_job_id, f.auditId, "已衔接新的独立清点，未要求用户手动重启");
  assert.equal(state.assetDiscovery.input.confirmed, f.state.assetDiscovery.input.confirmed);
  assert.notEqual(state.assetDiscovery.input.inputSignature, f.state.assetDiscovery.input.inputSignature);
  assert.deepEqual(state.retryAttempts, f.state.retryAttempts);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", f.auditId), oldJob);
  const count = rows("jobs").length; await step(); assert.equal(rows("jobs").length, count);
});

test("替换菜单的所选实体身份改变仍拒绝旧选择，不受无关资产进度影响", () => {
  const f=fixture();
  const alt=createAssetItem({dramaId:f.drama.id,kind:"prop",entityCode:"ALT_SIG",entityName:"旧证包布",itemType:"prop-master",title:"替换旧布"});
  const body=submission(f);
  (body.choices[1] as any)={...body.choices[1],action:"replace",itemIds:[alt.id],identitySignatures:[entityIdentitySignature([alt.id])]};
  run("UPDATE asset_items SET variant='另一个身份版本' WHERE id=?",alt.id);
  assert.equal(getShotIdentityDecision(f.episode.id,f.shot.id)!.token,body.token);
  const before=[rows("jobs"),rows("shots"),rows("shot_asset_refs")];
  assert.throws(()=>resolveShotIdentityDecision(f.episode.id,f.shot.id,body),/所选资产身份已变化/);
  assert.deepEqual([rows("jobs"),rows("shots"),rows("shot_asset_refs")],before);
});

test("独立资产占用执行位时可保存身份决定，原任务不被替换，结束后调度自动且仅接续一次", async () => {
  const f=fixture();approveAssetDesignBrief(f.shelf.id,{prompt:"沿用本镜暗格书架原形制，不改变可见剧情"});
  const body=submission(f);
  const image=createJob({capability:"image",targetType:"asset-item",targetId:f.shelf.id,profileId:"image-codex-local",request:{prompt:"原独立资产任务"}});
  assert.ok(image.ok,JSON.stringify(image));
  const branch={itemId:f.shelf.id,startedAt:"2026-10-12T05:00:00.000Z",suspended:{stage:"prepare-assets",activeJobId:f.auditId,
    activeAction:f.state.activeAction,activeTargetId:f.shot.id,assetDiscovery:f.state.assetDiscovery,
    error:{code:"ASSET_DISCOVERY_DECISION",message:"原身份否决"},message:"原检查点"}};
  run("UPDATE episode_pipelines SET status='running' WHERE id=?",f.parent.id);
  run("UPDATE episode_shot_pipelines SET status='running',error_json=NULL,active_job_id=?,state_json=?,updated_at=? WHERE id=?",image.job.id,
    toJson({...f.state,activeAction:"asset-image",activeTargetId:f.shelf.id,assetDiscovery:undefined,independentAssetPreparation:branch}),"2026-10-12T06:00:00.000Z",f.nodeId);
  const before=child(f), jobs=rows("jobs");
  assert.equal(getShotIdentityDecision(f.episode.id,f.shot.id)!.token,body.token);
  const result=resolveShotIdentityDecision(f.episode.id,f.shot.id,body);
  assert.equal(result.resumed,false); assert.equal(result.pending,true);
  assert.deepEqual({...child(f),state_json:before.state_json},{...before}); assert.deepEqual(rows("jobs"),jobs);
  assert.equal(JSON.parse(child(f).state_json).humanIdentityPending.receiptId,result.receiptId);
  assert.equal(getShotIdentityHandoff(f.episode.id,f.shot.id)?.state,"pending");
  const display=checkpointMessageInfo({...child(f),message:"原检查点",episode_id:f.episode.id,scope_shot_id:f.shot.id});
  assert.equal(display.attention,false);assert.equal(display.blockers[0].mode,"automatic");assert.match(display.summary,/已保存/);
  assert.equal(resolveShotIdentityDecision(f.episode.id,f.shot.id,body).receiptId,result.receiptId);
  assert.equal(reconnectSavedShotIdentityDecision(f.episode.id,f.shot.id),false);
  run("UPDATE jobs SET status='succeeded' WHERE id=?",image.job.id);
  run("UPDATE episode_shot_pipelines SET status='attention',error_json=?,active_job_id=?,state_json=?,updated_at=? WHERE id=?",
    toJson(branch.suspended.error),f.auditId,toJson(f.state),"2026-10-12T06:01:00.000Z",f.nodeId);
  await step();
  const next=child(f), recovered=JSON.parse(next.state_json);
  assert.equal(next.status,"running");assert.notEqual(next.active_job_id,f.auditId);
  assert.equal(recovered.humanIdentityRecovery.receiptId,result.receiptId);
  assert.equal(recovered.humanIdentityRecovery.originalAuditJobId,f.auditId);
  assert.deepEqual(recovered.assetGenerationAttempts,f.state.assetGenerationAttempts);
  assert.equal(rows("jobs").length,jobs.length+1);
  await step();assert.equal(rows("jobs").length,jobs.length+1);
  assert.equal(rows("jobs").filter(j=>["image","video"].includes(String(j.capability))).length,1);
});

test("暂存身份决定不会解除整集暂停、取消或跨轮检查点", () => {
  for(const status of ["paused","cancelled"]){
    const f=fixture(), body=submission(f);resolveShotIdentityDecision(f.episode.id,f.shot.id,body);
    run("UPDATE episode_shot_pipelines SET status='attention',active_job_id=?,state_json=?,error_json=? WHERE id=?",
      f.auditId,toJson(f.state),toJson({code:"ASSET_DISCOVERY_DECISION",message:"原否决"}),f.nodeId);
    run("UPDATE episode_pipelines SET status=? WHERE id=?",status,f.parent.id);
    const before=[rows("jobs"),rows("episode_pipelines"),rows("episode_shot_pipelines")];
    assert.equal(reconnectSavedShotIdentityDecision(f.episode.id,f.shot.id),false);
    assert.deepEqual([rows("jobs"),rows("episode_pipelines"),rows("episode_shot_pipelines")],before);
  }
});

for(const terminal of [false,true])test(`独立资产恢复遵循最新失败证据，旧轮询不能重接已中断原图：${terminal}`,async()=>{
  const f=fixture();
  run("UPDATE asset_items SET created_at='2099-01-01T00:00:00.000Z' WHERE id=?",f.shelf.id);
  const key=`prepare-assets:asset-image:${f.shelf.id}`;
  const issue=planRecoveryIssue({key,runId:f.parent.runId,inputVersion:"original-image-receipt",code:"CODEX_IMAGE_RECOVERY_PENDING",message:"旧等待回收"});
  issue.nextCheckAt="2000-01-01T00:00:00.000Z";
  const state={...f.state,recoveryIssues:{...f.state.recoveryIssues,[key]:issue},assetPreparationFailures:{[f.shelf.id]:{
    inputVersion:assetPreparationInputVersion(getAssetItem(f.shelf.id)!),failedAt:"2026-10-12T00:00:00.000Z",
    code:terminal?"CODEX_IMAGE_ORIGINAL_INTERRUPTED":issue.code,message:"原线程当前证据",jobId:null,action:"asset-image",recoveryKey:key}}};
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?",toJson(state),f.nodeId);
  const plan=inspectAssetPreparationRecovery(f.episode.id).find(row=>row.checkpointId===f.nodeId)?.plan;
  assert.equal(Boolean(plan),!terminal);
  if(terminal){
    const before=child(f),jobs=rows("jobs");
    for(let i=0;i<3;i++)await step();
    assert.deepEqual(child(f),before);assert.deepEqual(rows("jobs"),jobs);
    assert.equal(getShotIdentityDecision(f.episode.id,f.shot.id)!.questions.length,2);
  }
});

test("原否决结构化为两项准确问题：已通过的书架不再询问，GET不建任务不改业务", async () => {
  const f = fixture(), before = rows("jobs"), refs = rows("shot_asset_refs"), nodes = rows("episode_shot_pipelines");
  const response = await api.request(`/episodes/${f.episode.id}/pipeline/shots/${f.shot.id}/identity-decision`);
  assert.equal(response.status, 200); const { decision } = await response.json();
  assert.deepEqual(decision.questions.map((q: any) => q.name), ["苏靖书房", "旧襁褓"]);
  assert.ok(decision.questions.every((q: any) => q.canConfirm && q.quote && q.reason));
  assert.deepEqual(rows("jobs"), before); assert.deepEqual(rows("shot_asset_refs"), refs); assert.deepEqual(rows("episode_shot_pipelines"), nodes);
});

test("保存两项决定精确自动接续且幂等，不批准图片、不改原否决/剧情/预算/其他镜", async () => {
  const f = fixture(), body = submission(f), jobs = rows("jobs"), items = rows("asset_items"), story = getShot(f.shot.id)!.prompt;
  const sibling = get("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", f.sibling.id);
  const r = await api.request(`/episodes/${f.episode.id}/pipeline/shots/${f.shot.id}/identity-decision`, { method: "POST", headers: { "content-type": "application/json" }, body: toJson(body) });
  assert.equal(r.status, 202); assert.equal((await r.json()).resumed, true);
  assert.equal(child(f).status, "running"); assert.notEqual(child(f).active_job_id, f.auditId);
  assert.equal(JSON.parse(get<any>("SELECT state_json FROM episode_pipelines WHERE id=?", f.parent.id)!.state_json).shotResumeFence,
    undefined, "保存身份决定不得把整集自动化缩成永久单镜续跑");
  const state = JSON.parse(child(f).state_json);
  assert.deepEqual(state.retryAttempts, f.state.retryAttempts); assert.deepEqual(state.assetGenerationAttempts, f.state.assetGenerationAttempts);
  assert.equal(state.recoveryIssues.original.status, "repairing", "保存后进入复核，不再重复要求决定，也不代表审核通过");
  assert.equal(getShotIdentityHandoff(f.episode.id,f.shot.id)?.state,"validating");
  assert.deepEqual(rows("jobs").filter(j => j.id !== child(f).active_job_id), jobs);
  assert.equal(rows("jobs").filter(j => j.id === child(f).active_job_id)[0].capability, "text");
  assert.deepEqual(rows("asset_items"), items); assert.equal(getShot(f.shot.id)!.prompt, story);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", f.sibling.id), sibling);
  assert.equal(mountedPropIntroductionApproved(f.shot.id, f.cloth.id), false);
  const written = rows("episode_shot_pipelines"), spec = getShot(f.shot.id)!.specJson;
  resolveShotIdentityDecision(f.episode.id, f.shot.id, body);
  assert.deepEqual(rows("episode_shot_pipelines"), written); assert.equal(getShot(f.shot.id)!.specJson, spec);
  assert.ok(currentHumanEntityDecisions(f.shot.id));
  const input = assetDiscoveryInput(f.shot.id, "完整清点", "inventory"), request = assetDiscoveryRequest(input);
  assert.equal(request.options!.assetDiscoveryPolicyVersion, 4); assert.ok(assetDiscoveryReceiptInput(request, input));
  const audit = mountedEvidenceAuditRequest(input, f.proposal);
  assert.equal(audit.options!.mountedEvidenceAuditVersion, 5); assert.ok(audit.prompt.includes("source.humanIdentity"));
  assert.ok(mountedEvidenceAuditReceiptMatches(audit, input, f.proposal));
  assert.ok(!mountedEvidenceAuditReceiptMatches(audit, f.input, f.proposal));
});

for (const kind of ["story", "mount", "identity", "archive", "run", "paused", "owner", "audit", "partial", "foreign-asset", "type", "merge"] as const)
test(`过期、非法或未决定请求拒绝且无新增写入：${kind}`, () => {
  const f = fixture(), body = submission(f);
  if (kind === "story") updateShot(f.shot.id, { prompt: "剧情已改变" });
  if (kind === "mount") removeShotAssetRef(f.shot.id, listShotAssetRefs(f.shot.id).find(r => r.itemId === f.cloth.id)!.id);
  if (kind === "identity") run("UPDATE asset_items SET entity_name='另一个物件' WHERE id=?", f.cloth.id);
  if (kind === "archive") run("UPDATE asset_items SET status='archived' WHERE id=?", f.cloth.id);
  if (kind === "run") run("UPDATE episode_pipelines SET run_id='new-run' WHERE id=?", f.parent.id);
  if (kind === "paused") run("UPDATE episode_pipelines SET status='paused' WHERE id=?", f.parent.id);
  if (kind === "owner") { const old = get<any>("SELECT input_json FROM jobs WHERE id=?", f.auditId); const req = JSON.parse(old.input_json); req.options.pipelineOwner.runId = "foreign"; run("UPDATE jobs SET input_json=? WHERE id=?", toJson(req), f.auditId); }
  if (kind === "audit") finish(f.auditId, { approved: false, reason: "无逐项证据", checks: [] });
  if (kind === "partial") body.choices.pop();
  if (["foreign-asset", "type", "merge"].includes(kind)) {
    const foreign = kind === "foreign-asset" ? createDrama({ title: "另一部剧" }).id : f.drama.id;
    const alt = kind === "merge" ? f.shelf : createAssetItem({ dramaId: foreign, kind: "location", entityCode: "ALT", entityName: "其他房间", itemType: "location-master", title: "其他房间" });
    const fresh = submission(f); body.token = fresh.token;
    (body.choices[1] as any) = { ...body.choices[1], action: "replace", itemIds: [alt.id] };
  }
  const snapshot = [rows("jobs"), rows("shots"), rows("shot_asset_refs"), rows("episode_shot_pipelines"), rows("episode_pipelines")];
  assert.throws(() => resolveShotIdentityDecision(f.episode.id, f.shot.id, body));
  assert.deepEqual([rows("jobs"), rows("shots"), rows("shot_asset_refs"), rows("episode_shot_pipelines"), rows("episode_pipelines")], snapshot);
});

test("换选正确物件只替换本镜引用，保留原资产及他镜引用，未批准候选仍需原图片审核", () => {
  const f = fixture(); addShotAssetRef({ shotId: f.sibling.id, itemId: f.cloth.id });
  const alt = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "WRAP", entityName: "包裹旧证的布", itemType: "prop-master", title: "证物旧布" });
  const body = submission(f); (body.choices[1] as any) = { ...body.choices[1], action: "replace", itemIds: [alt.id], identitySignatures:[entityIdentitySignature([alt.id])] };
  resolveShotIdentityDecision(f.episode.id, f.shot.id, body);
  assert.ok(!listShotAssetRefs(f.shot.id).some(r => r.itemId === f.cloth.id)); assert.ok(listShotAssetRefs(f.shot.id).some(r => r.itemId === alt.id));
  assert.ok(listShotAssetRefs(f.sibling.id).some(r => r.itemId === f.cloth.id)); assert.equal(getAssetItem(f.cloth.id)!.status, "draft");
  assert.equal(getAssetItem(alt.id)!.status, "draft"); assert.equal(currentHumanEntityDecisions(f.shot.id)!.decisions[1].name, alt.entityName);
});

test("局部挂载核验中的换选转为完整清点，不保留已撤挂的旧 target ID 或旧覆盖依据", () => {
  const f = fixture();
  const input = assetDiscoveryInput(f.shot.id, "原道具局部用途核验", "mounted", undefined, false, [f.cloth.id]);
  const proposal = { ...f.proposal, entities: [f.proposal.entities[1]] };
  const request = mountedEvidenceAuditRequest(input, proposal);
  run("UPDATE jobs SET input_json=? WHERE id=?", toJson({ ...request, options: { ...request.options,
    pipelineOwner: { pipelineId: f.parent.id, runId: f.parent.runId, shotNodeId: f.nodeId } } }), f.auditId);
  finish(f.auditId, { approved: false, reason: "旧布版本需决定", checks: [{ kind: "prop", name: f.cloth.entityName, valid: false, evidence: "旧布形制与挂载身份不唯一" }] });
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson({ ...f.state, assetDiscovery: { input, proposal, proposalJobId: "original-scoped-analysis" } }), f.nodeId);
  const alt = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "LOCAL", entityName: "正确旧布", itemType: "prop-master", title: "正确旧布" });
  const card = getShotIdentityDecision(f.episode.id, f.shot.id)!; assert.ok(card);
  resolveShotIdentityDecision(f.episode.id, f.shot.id, { token: card.token, choices: [{ key: card.questions[0].key, action: "replace", itemIds: [alt.id], identitySignatures:[entityIdentitySignature([alt.id])] }] });
  const state = JSON.parse(child(f).state_json);
  assert.equal(state.assetDiscovery.input.purpose, "inventory"); assert.equal(state.assetDiscovery.input.mountedTargetIds, undefined);
  assert.ok(!state.assetDiscovery.input.mounted.some((item: any) => item.itemId === f.cloth.id));
  assert.ok(state.assetDiscovery.input.mounted.some((item: any) => item.itemId === alt.id));
});

for (const outcome of [true, false]) test(`真实调度接回原节点，新独立核验${outcome ? "通过才进入准备" : "否决仍有限停点"}`, async () => {
  const f = fixture(), old = get("SELECT * FROM jobs WHERE id=?", f.auditId);
  resolveShotIdentityDecision(f.episode.id, f.shot.id, submission(f));
  await step(); await step();
  let node = child(f), state = JSON.parse(node.state_json); const inventoryId = node.active_job_id!;
  const req = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", inventoryId).input_json);
  assert.equal(req.options.assetDiscoveryPolicyVersion, 4); assert.ok(req.prompt.includes('"humanIdentity"'));
  finish(inventoryId, f.proposal); await step(); node = child(f); const auditId = node.active_job_id!;
  assert.notEqual(auditId, inventoryId); assert.equal(JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", auditId).input_json).options.mountedEvidenceAuditVersion, 5);
  await step(); assert.equal(child(f).active_job_id, auditId, "等回执时不重复发任务");
  finish(auditId, { approved: outcome, reason: outcome ? "用户身份决定及可见剧情用途成立" : "新发现实际物件交换冲突，需决定原物去向",
    checks: f.proposal.entities.map((entity, i) => ({ kind: entity.kind, name: entity.name, valid: outcome || i !== 1,
      evidence: outcome ? `用户决定对应ID，原文${entity.quote}有可见用途` : "发现原物已带离后的替换冲突" })) });
  await step(); node = child(f); state = JSON.parse(node.state_json);
  if (outcome) { assert.equal(node.status, "running"); assert.equal(state.assetDiscovery, undefined); assert.equal(mountedPropIntroductionApproved(f.shot.id, f.cloth.id), true);
    assert.equal(state.recoveryIssues.original.status, "resolved"); assert.equal(state.recoveryIssues.original.resolutionJobId, auditId); }
  else { assert.equal(node.status, "attention"); assert.equal(getShotIdentityDecision(f.episode.id, f.shot.id)!.questions.length, 1);
    const count = rows("jobs").length; await step(); assert.equal(rows("jobs").length, count); assert.equal(mountedPropIntroductionApproved(f.shot.id, f.cloth.id), false); }
  assert.deepEqual(state.retryAttempts, f.state.retryAttempts); assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", f.auditId), old);
  assert.equal(getAssetItem(f.cloth.id)!.status, "draft"); assert.equal(rows("jobs").filter(j => j.drama_id===f.drama.id && ["image", "video"].includes(String(j.capability))).length, 0);
});

test("新挂载独立角色和图片准备进度不会擦除决定，改原文或选中实体身份立即失效", () => {
  const f = fixture(); resolveShotIdentityDecision(f.episode.id, f.shot.id, submission(f));
  const receipt = currentHumanEntityDecisions(f.shot.id)!;
  const actor = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "QINGHE", entityName: "青禾", itemType: "identity-face", title: "青禾面部" });
  addShotAssetRef({ shotId: f.shot.id, itemId: actor.id }); run("UPDATE asset_items SET status='generated' WHERE id=?", f.cloth.id);
  assert.deepEqual(currentHumanEntityDecisions(f.shot.id), receipt);
  run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ continuity: { aliases: ["新名称"] } }), f.cloth.id);
  // Verify the actual identity contract field, independent of preparation state.
  run("UPDATE asset_items SET variant='其他版本' WHERE id=?", f.cloth.id);
  assert.equal(currentHumanEntityDecisions(f.shot.id), undefined);
});
test("普通分镜元数据不能伪造明确身份决定的不可变记录", () => {
  const f = fixture(); resolveShotIdentityDecision(f.episode.id, f.shot.id, submission(f));
  const shot = getShot(f.shot.id)!; const spec = JSON.parse(shot.specJson);
  spec.humanEntityDecision.decisions[1].name = "随意改动";
  updateShot(f.shot.id, { specJson: toJson(spec) });
  assert.equal(currentHumanEntityDecisions(f.shot.id), undefined);
});
test("新冲突不能重复确认原决定；换选后保留另一项已确认身份，不反复询问", async () => {
  const f = fixture(); resolveShotIdentityDecision(f.episode.id, f.shot.id, submission(f));
  finish(child(f).active_job_id!, f.proposal); await step();
  const auditId = child(f).active_job_id!;
  finish(auditId, { approved: false, reason: "旧布有新的版本冲突", checks: f.proposal.entities.map((entity, i) => ({
    kind: entity.kind, name: entity.name, valid: i !== 1, evidence: i === 1 ? "新发现旧布版本冲突" : "原身份决定及可见用途成立" })) });
  await step(); const card = getShotIdentityDecision(f.episode.id, f.shot.id)!;
  assert.equal(card.questions.length, 1); assert.equal(card.questions[0].previouslyConfirmed, true); assert.equal(card.questions[0].canConfirm, false);
  assert.throws(() => resolveShotIdentityDecision(f.episode.id, f.shot.id, { token: card.token, choices: [{ key: card.questions[0].key, action: "confirm", itemIds: [f.cloth.id] }] }));
  const alt = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "REAL", entityName: "旧证包布", itemType: "prop-master", title: "正确版本" });
  const fresh = getShotIdentityDecision(f.episode.id, f.shot.id)!;
  const body = { token: fresh.token, choices: [{ key: fresh.questions[0].key, action: "replace" as const, itemIds: [alt.id], identitySignatures:[entityIdentitySignature([alt.id])] }] };
  resolveShotIdentityDecision(f.episode.id, f.shot.id, body);
  assert.deepEqual(currentHumanEntityDecisions(f.shot.id)!.decisions.map(choice => choice.name).sort(), ["旧证包布", "苏靖书房"].sort());
  const jobs = rows("jobs"); resolveShotIdentityDecision(f.episode.id, f.shot.id, body); assert.deepEqual(rows("jobs"), jobs);
  assert.equal(all("SELECT id FROM shot_identity_decisions WHERE shot_id=?", f.shot.id).length, 2);
});
test("后续检查点写入失败时，决定记录、资产替换、队列和父级唤醒一起回滚", () => {
  const f = fixture(); const body = submission(f), before = [rows("shots"), rows("jobs"), rows("shot_asset_refs"), rows("episode_shot_pipelines"), rows("episode_pipelines")];
  db.exec(`CREATE TRIGGER reject_identity_resume BEFORE UPDATE ON episode_shot_pipelines WHEN NEW.id='${f.nodeId}' AND NEW.status='running' BEGIN SELECT RAISE(ABORT,'injected update failure'); END`);
  try { assert.throws(() => resolveShotIdentityDecision(f.episode.id, f.shot.id, body), /injected/); }
  finally { db.exec("DROP TRIGGER reject_identity_resume"); }
  assert.deepEqual([rows("shots"), rows("jobs"), rows("shot_asset_refs"), rows("episode_shot_pipelines"), rows("episode_pipelines")], before);
  assert.equal(currentHumanEntityDecisions(f.shot.id), undefined);
});
test("持久决定的撤挂、原文更改和新运行分别使旧对应失效；原否决与决定审计保留", () => {
  for (const cause of ["mount", "story", "run"]) {
    const f = fixture(); resolveShotIdentityDecision(f.episode.id, f.shot.id, submission(f));
    const receipt = currentHumanEntityDecisions(f.shot.id)!;
    if (cause === "mount") removeShotAssetRef(f.shot.id, listShotAssetRefs(f.shot.id).find(r => r.itemId === f.cloth.id)!.id);
    if (cause === "story") updateShot(f.shot.id, { prompt: "原文改为另一个物件" });
    if (cause === "run") run("UPDATE episode_pipelines SET run_id='another-run' WHERE id=?", f.parent.id);
    assert.equal(currentHumanEntityDecisions(f.shot.id), undefined);
    assert.ok(get("SELECT id FROM shot_identity_decisions WHERE id=?", receipt.id));
    assert.equal(get<any>("SELECT status FROM jobs WHERE id=?", f.auditId).status, "succeeded");
    run("UPDATE episode_pipelines SET status='paused' WHERE id=?", f.parent.id);
  }
});

function directRefusal(legacy = false) {
  const f = fixture();
  const scoped = assetDiscoveryInput(f.shot.id, "已挂载参考剧情称呼待核", "mounted", undefined, false, [f.cloth.id, f.shelf.id]);
  const input = legacy ? { ...scoped, inputSignature: "original-pre-history-signature" } : scoped;
  const request = assetDiscoveryRequest(input);
  const made = createJob({ capability: "text", profileId: "text-codex-local", targetType: "shot", targetId: f.shot.id,
    request: { ...request, options: { ...request.options, pipelineOwner: { pipelineId: f.parent.id, runId: f.parent.runId, shotNodeId: f.nodeId } } } });
  assert(made.ok); finish(made.job.id, { decision: "needs-decision", reason: "原文短称不能确定两项挂载身份", corrections: [], entities: [] });
  run("UPDATE episode_shot_pipelines SET active_job_id=?,state_json=? WHERE id=?", made.job.id,
    toJson({ ...f.state, assetDiscovery: { input } }), f.nodeId);
  return { ...f, input, auditId: made.job.id };
}

for (const legacy of [false, true]) test(`直接needs-decision原报告也有可保存的明确身份入口：legacy=${legacy}`, async () => {
  const f=directRefusal(legacy), before=[rows("jobs"),rows("shots"),rows("episode_shot_pipelines")];
  const card=getShotIdentityDecision(f.episode.id,f.shot.id);assert(card);
  assert.deepEqual(card.questions.map(q=>q.name).sort(),[f.cloth.entityName,f.shelf.entityName].sort());
  assert(card.questions.every(q=>q.quoteOptions?.length && !q.quote));
  assert.deepEqual([rows("jobs"),rows("shots"),rows("episode_shot_pipelines")],before,"GET does not guess identity or start work");
  const body={token:card.token,choices:card.questions.map(q=>({key:q.key,action:"confirm" as const,itemIds:q.currentItemIds,
    identitySignatures:q.currentItemIds.map(id=>entityIdentitySignature([id])),quote:q.quoteOptions![0]}))};
  const saved=resolveShotIdentityDecision(f.episode.id,f.shot.id,body);assert.equal(saved.resumed,true);
  assert.equal(child(f).status,"running");assert.notEqual(child(f).active_job_id,f.auditId);
  assert.equal(getShotIdentityHandoff(f.episode.id,f.shot.id)?.state,"validating");
  const reread=await(await api.request(`/episodes/${f.episode.id}/pipeline/shots/${f.shot.id}/identity-decision`)).json();
  assert.equal(reread.decision,null);assert.match(reread.handoff.message,/已保存/);
  assert.equal(currentHumanEntityDecisions(f.shot.id)?.decisions.length,2);
  assert.equal(mountedPropIntroductionApproved(f.shot.id,f.cloth.id),false);
  const jobs=rows("jobs");resolveShotIdentityDecision(f.episode.id,f.shot.id,body);assert.deepEqual(rows("jobs"),jobs);
  assert.equal(rows("jobs").filter(j=>j.drama_id===f.drama.id&&["image","video"].includes(String(j.capability))).length,0);
});

for (const invalid of ["missing-quote","dialogue","story","unmounted","owner","foreign-result"])
test(`直接待决定入口拒绝过期或未明确的人工对应：${invalid}`,()=>{
  const f=directRefusal(),card=getShotIdentityDecision(f.episode.id,f.shot.id)!;assert(card);
  const body={token:card.token,choices:card.questions.map(q=>({key:q.key,action:"confirm" as const,itemIds:q.currentItemIds,
    identitySignatures:q.currentItemIds.map(id=>entityIdentitySignature([id])),quote:q.quoteOptions![0]}))};
  if(invalid==="missing-quote")delete (body.choices[0] as any).quote;
  if(invalid==="dialogue")body.choices[0].quote="台词里提到的旧布，不是可见画面";
  if(invalid==="story")updateShot(f.shot.id,{prompt:"人工已修改确认画面"});
  if(invalid==="unmounted")removeShotAssetRef(f.shot.id,listShotAssetRefs(f.shot.id).find(r=>r.itemId===f.cloth.id)!.id);
  if(invalid==="owner")run("UPDATE jobs SET input_json=json_set(input_json,'$.options.pipelineOwner.shotNodeId','other') WHERE id=?",f.auditId);
  if(invalid==="foreign-result")finish(f.auditId,{decision:"covered",reason:"其他结果",entities:[],corrections:[]});
  const before=[rows("jobs"),rows("shots"),rows("shot_asset_refs"),rows("episode_shot_pipelines")];
  assert.throws(()=>resolveShotIdentityDecision(f.episode.id,f.shot.id,body));
  assert.deepEqual([rows("jobs"),rows("shots"),rows("shot_asset_refs"),rows("episode_shot_pipelines")],before);
});
