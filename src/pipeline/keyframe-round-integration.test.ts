import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { newKeyframeRound, recordKeyframeGeneration } from "./keyframe-round.ts";
const dir = mkdtempSync(join(tmpdir(), "starforge-image-round-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, get, run, toJson, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, createUploadedAsset, getShot, updateShot, selectAsset, selectedAssets } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { keyframeContinuitySignature } = await import("../shots/keyframe-image-qc.ts");
const { assetDiscoveryInput, assetDiscoveryRequest, assetDiscoveryCurrentReceiptInput } = await import("../assets/runtime-asset-discovery.ts");
const { createJob, getJobExecution } = await import("../engine/runner.ts");
const {getAdapter}=await import("../providers/adapters/index.ts");
for(const name of ["codex-agent","codex-image-agent"])getAdapter(name)!.run=async()=>{assert.fail("回归测试禁止真实模型调用");};
const {prepareShotPromptRequest}=await import("../shots/prompt-writer.ts");
const {sceneRelation}=await import("../shots/scene-continuity.ts");
const {strategyAuditRequest}=await import("../shots/keyframe-strategy-audit.ts");
const {strategyReport}=await import("../shots/fixtures/strategy-audit.ts");
const { startEpisodePipeline, getEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot, keyframeInputSignature, resumeEpisodeShotPipeline } = await import("./episode-pipeline.ts");
const originalFetch = globalThis.fetch;
after(() => { globalThis.fetch = originalFetch; db.close(); rmSync(dir, { recursive: true, force: true }); });
for (const limit of [2, 4, 6, 8]) test(`真实流水线按项目 ${limit} 张上限逐张质检；未耗尽不因第二张失败停止，耗尽后不多提交`, async () => {
  const drama = createDrama({ title: "项目图片质检上限", enginePreferences: { automationMode: "codex", "kernel.engine.pipeline.image-attempt-limit": String(limit) } });
  const ep = createEpisode({ dramaId: drama.id, code: "E07", title: "SH007", sourceScript: "空房间，机位逐渐推进。" });
  const shot = createShot({ episodeId: ep.id, code: "SH007", title: "空景", prompt: "空房间，机位逐渐推进。", keyframePrompt: "等分四宫格，空房间。" });
  updateShot(shot.id, { keyframePanels: ["左上", "右上", "左下", "右下"].map((position, i) => ({ position, role: ["First", "过渡1", "过渡2", "Last"][i]!, description: "空房间，原确认机位" })) });
  const originalPath = join(dir, "formal-room.png");
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), originalPath);
  const item = createAssetItem({ dramaId: drama.id, kind: "location", entityName: "空房间", entityCode: "ROOM", itemType: "location-master", title: "空房间", prompt: "空房间" });
  const formal = createUploadedAsset({ dramaId: drama.id, kind: "image", mime: "image/png", path: originalPath, bytes: 1, sha256: "formal-room" });
  run("UPDATE assets SET asset_item_id=? WHERE id=?", item.id, formal.id);
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", formal.id, item.id);
  assert(addShotAssetRef({ shotId: shot.id, itemId: item.id }).ok);
  const p = startEpisodePipeline(ep.id, { executionMode: "end-to-end" })!;
  run("UPDATE episode_pipelines SET stage='generate-keyframes',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), p.id);
  getEpisodePipeline(ep.id, true);
  const childId = newId("spipe");
  let currentJob = "";
  const child = () => get<{ state_json: string; status: string; error_json: string | null; active_job_id: string | null }>("SELECT * FROM episode_shot_pipelines WHERE id=?", childId)!;
  globalThis.fetch = async (url, options) => {
    if (options?.method === "PATCH") { updateShot(shot.id, JSON.parse(String(options.body))); return Response.json({ ok: true }); }
    assert.equal(String(url), `http://fixture/api/jobs/${currentJob}`, "图片质检失败不应直接再次调用生图入口");
    const row = get<{ output_json: string }>("SELECT output_json FROM jobs WHERE id=?", currentJob)!;
    return Response.json({ job: { id: currentJob, status: "succeeded", output: JSON.parse(row.output_json) } });
  };
  function candidate(index: number, state?: Record<string, any>) {
    const jobId = newId("job"), path = join(dir, `candidate${index}.png`);
    copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
    const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path, bytes: 1, sha256: newId("sha") });
    const at = nowIso();
    run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,output_json,created_at)
      VALUES(?,?,'image',?,'{}','shot',?,?,'succeeded',?,?)`, jobId, drama.id, p.config.imageProfileId, shot.id,
      toJson({ options: { keyframeSourceSignature: keyframeInputSignature(getShot(shot.id)!) } }), toJson({ assetId: asset.id }), at);
    if(limit===8||limit===6){
      const input=JSON.parse(get<{input_json:string}>("SELECT input_json FROM jobs WHERE id=?",jobId)!.input_json);
      input.options.pipelineOwner={pipelineId:p.id,runId:p.runId,shotNodeId:childId};
      run("UPDATE jobs SET input_json=? WHERE id=?",toJson(input),jobId);run("UPDATE assets SET job_id=? WHERE id=?",jobId,asset.id);
    }
    run(`INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at)
      VALUES(?,?,'failed',?,'[]',?,?,?)`, asset.id, shot.id, toJson({ version: "keyframe-image-qc-v3", overall: "fail", score: 50,
      summary: "空间构图不符", feedback: "调整机位", hardIssues: ["空间构图不符"], findings: [], continuitySignature: keyframeContinuitySignature(shot.id, asset.id) }), p.config.textProfileId, at, at);
    const round = recordKeyframeGeneration(state?.keyframeRounds[shot.id].at(-1) ?? newKeyframeRound("human-round", at, 2, limit), jobId, keyframeInputSignature(getShot(shot.id)!));
    const next = { ...state, activeAction: "keyframe-image", activeTargetId: shot.id,
      keyframeRounds: { [shot.id]: [round] }, keyframeBlocks: {}, keyframeHardFailure: undefined,
      keyframeRemediationJob: undefined, keyframeRemediationAttempts: { [shot.id]: { attempts: index === 1 ? 2 : 3 } } };
    if (!state) run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,created_at,updated_at)
      VALUES(?,?,?,?,?,'running','generate-keyframes',?,?,?,0.4,'真实生成已完成',?,?)`, childId,p.id,shot.id,ep.id,p.runId,toJson(p.config),toJson(next),jobId,at,at);
    else run("UPDATE episode_shot_pipelines SET status='running',active_job_id=?,state_json=? WHERE id=?", jobId, toJson(next), childId);
    currentJob = jobId;
  }
  async function tick() {
    await tickEpisodePipelines("http://fixture");
    for (let i=0; i<200 && getPipelineExecutionSnapshot().lanes.some(lane => lane.active); i++) await new Promise(resolve => setTimeout(resolve, 5));
  }
  candidate(1);
  if(limit===6){
    const initial=JSON.parse(child().state_json),entry=initial.keyframeRounds[shot.id][0].generations[0];
    const report=JSON.parse(get<{report_json:string}>("SELECT report_json FROM keyframe_image_qc WHERE asset_id=?",get<{assetId:string}>("SELECT json_extract(output_json,'$.assetId') assetId FROM jobs WHERE id=?",currentJob)!.assetId)!.report_json);
    const assetId=get<{assetId:string}>("SELECT json_extract(output_json,'$.assetId') assetId FROM jobs WHERE id=?",currentJob)!.assetId;
    entry.assetId=assetId;
    report.reviewContractVersion="production-review-v1";
    report.findings=[{ruleId:"STORY_STATE",applicability:"applicable",condition:"已确认需要清楚表现房间空间",severity:"error",message:"空间构图不符",
      evidence:[{sourceId:"image:1",location:"Last",observation:"关键空间未入画"}],expected:"末格清楚表现房间空间",repair:{action:"replan-shot",instruction:"调整末格机位"}}];
    selectAsset(shot.id,assetId);report.continuitySignature=keyframeContinuitySignature(shot.id,assetId);
    run("UPDATE keyframe_image_qc SET report_json=? WHERE asset_id=?",toJson(report),assetId);
    initial.resumedSelectedKeyframe={assetId};
    run("UPDATE episode_shot_pipelines SET status='attention',active_job_id=NULL,error_json=?,state_json=? WHERE id=?",
      toJson({code:"KEYFRAME_IMAGE_REVIEW_FAILED",retryable:false,message:"原优选图重审未通过"}),toJson(initial),childId);
    for(const stop of ["paused","cancelled"]){
      run("UPDATE episode_pipelines SET status=? WHERE id=?",stop,p.id);const saved=child();await tick();assert.deepEqual(child(),saved,"显式暂停或取消不得恢复");
    }
    run("UPDATE episode_pipelines SET status='running' WHERE id=?",p.id);
    await tick();
    for(let i=0;i<3&&JSON.parse(child().state_json).resumedSelectedKeyframe;i++)await tick();
    assert.equal(child().status,"running");
    assert.equal(selectedAssets(shot.id,"image"),undefined,JSON.stringify({...child(),qc:get("SELECT * FROM keyframe_image_qc WHERE asset_id=?",assetId)}));
    assert.match(get<{message:string}>("SELECT message FROM episode_shot_pipelines WHERE id=?",childId)!.message,/空间构图不符/);
    assert.equal(JSON.parse(child().state_json).resumedSelectedKeyframe,undefined);
  }else await tick();
  let state = JSON.parse(child().state_json);
  assert.equal(child().status, "running"); assert.equal(state.keyframeRounds[shot.id][0].generations[0].qc, "failed");
  await tick();
  assert.ok(child().active_job_id, "旧的两次文字修正不能阻断本轮第二张候选之前的修正");
  assert.equal(get<{ capability: string }>("SELECT capability FROM jobs WHERE id=?", child().active_job_id)?.capability, "text");
  state = JSON.parse(child().state_json);
  const originalShot = getShot(shot.id)!;
  state.keyframeRemediationJob = undefined;
  if(limit===8)updateShot(shot.id,{keyframePrompt:originalShot.keyframePrompt+"\n当前已补充的空间指令"});
  const discoveryInput = assetDiscoveryInput(shot.id, "空间构图不符", "repair", state.keyframeRounds[shot.id][0].generations[0].assetId, true);
  const request = assetDiscoveryRequest(discoveryInput);
  if(limit===8)request.options={...request.options,pipelineOwner:{pipelineId:p.id,runId:p.runId,shotNodeId:childId}};
  assert(assetDiscoveryCurrentReceiptInput(request));
  updateShot(shot.id, { videoPrompt: "复核后派生输入发生变化" });
  assert.equal(assetDiscoveryCurrentReceiptInput(request), undefined, "不能套用旧复核结果");
  updateShot(shot.id, { videoPrompt: originalShot.videoPrompt });
  const reviewJob = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: p.config.textProfileId, request });
  assert(reviewJob.ok);run("UPDATE jobs SET status='succeeded' WHERE id=?", reviewJob.job.id);
  assert(assetDiscoveryCurrentReceiptInput(getJobExecution(reviewJob.job.id)!.request));
  state.assetDiscoveryReports = { [shot.id]: { inputSignature: discoveryInput.inputSignature, jobId: reviewJob.job.id, report: {
    decision: "rewrite-prompt", entities: [], reason: "正式资产及原机位正确，候选画面偏离原空间要求" } } };
  state.keyframeStrategyAudits = { [shot.id]: { proposalJobId: "proposal", auditJobId: "audit", report: {
    verdict: "uncertain", summary: "原方案已正确，改稿重复要求", changes: [], coverage: [],
    invariants: ["story", "identity", "continuity"].map(key => ({ key, status: "preserved", reason: "原约束保留", evidence: [] })) } } };
  if(limit===8){
    run("UPDATE jobs SET status='succeeded' WHERE target_id=? AND capability='text' AND status='queued'",shot.id);
    const current=getShot(shot.id)!,prepared=prepareShotPromptRequest(shot.id,"keyframe");assert(prepared.ok);
    const input={confirmed:current.prompt+"\n确认分镜设定：{}\n场景承接："+toJson(sceneRelation(shot.id)),
      references:prepared.request.imageReferenceContract,before:current.keyframePanels.map(p=>p.description),after:current.keyframePanels.map(p=>p.description),
      beforePrompt:current.keyframePrompt,afterPrompt:current.keyframePrompt,issues:[{id:"F1",description:"候选空间执行偏差"}]};
    const auditRequest=strategyAuditRequest(input);auditRequest.options={...auditRequest.options,pipelineOwner:{pipelineId:p.id,runId:p.runId,shotNodeId:childId}};
    const audit=createJob({capability:"text",targetType:"shot",targetId:shot.id,profileId:p.config.textProfileId,request:auditRequest});assert(audit.ok);
    const report=strategyReport(input,"equivalent");
    run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",toJson({kind:"text",text:JSON.stringify(report)}),audit.job.id);
    state.keyframeStrategyAudits[shot.id]={proposalJobId:"proposal",auditJobId:audit.job.id,report};
    state.keyframeRemediationAttempts[shot.id].attempts=16;
    state.keyframeBlocks[shot.id].inputSignature=keyframeInputSignature(current);
    state.keyframeHardFailure.remediationSignature=keyframeInputSignature(current);
  }
  run("UPDATE episode_shot_pipelines SET status='attention',error_json=?,active_job_id=NULL,state_json=? WHERE id=?",
    toJson({ code: "KEYFRAME_REPAIR_REQUIRED", message: "原方案正确，第二次未执行" }), toJson(state), childId);
  if(limit===8){
    const unchanged=child();const current=getShot(shot.id)!;
    updateShot(shot.id,{keyframePrompt:current.keyframePrompt+"\n人工新增的不同要求"});
    await tick();assert.deepEqual(child(),unchanged,"旧独立报告不得用于人工改动后的输入");
    updateShot(shot.id,{keyframePrompt:current.keyframePrompt});
    assert(assetDiscoveryCurrentReceiptInput(getJobExecution(reviewJob.job.id)!.request),"恢复相同输入仍须有当前正式资产核验回执");
  }
  const snapshot = get<{ updated_at: string }>("SELECT updated_at FROM episode_shot_pipelines WHERE id=?", childId)!;
  if(limit!==8)resumeEpisodeShotPipeline(ep.id, shot.id, { runId: p.runId, checkpointId: childId, checkpointUpdatedAt: snapshot.updated_at });
  assert.equal(JSON.parse(child().state_json).keyframeRounds[shot.id].length, 1, "恢复剩余一次，不能另开一轮重置预算");
  await tick();
  state = JSON.parse(child().state_json);
  if(limit===8 && !state.keyframeRounds[shot.id][0].executionRetry){await tick();state=JSON.parse(child().state_json);}
  assert(state.keyframeRounds[shot.id][0].executionRetry, JSON.stringify({state,child:child(),parent:get("SELECT status,stage,state_json FROM episode_pipelines WHERE id=?",p.id)}));
  if(limit===8)assert.equal(state.keyframeRemediationAttempts[shot.id].attempts,16,"文字预算已用完仍按独立核验自动接续原生图轮次，不重置文字计数");
  assert.equal(state.keyframeRounds[shot.id][0].executionRetry.sourceJobId, currentJob);
  assert.equal(state.keyframeRounds[shot.id][0].generations.length, 1);
  assert.deepEqual(state.keyframeBlocks, {});
  assert.equal(getShot(shot.id)!.prompt, originalShot.prompt);
  assert.equal(getShot(shot.id)!.specJson, originalShot.specJson);
  assert.deepEqual(getShot(shot.id)!.keyframePanels, originalShot.keyframePanels);
  assert(getShot(shot.id)!.keyframePrompt.startsWith(originalShot.keyframePrompt));
  assert.match(getShot(shot.id)!.keyframePrompt, /纠正上一张实际画面的执行偏差/);
  for(let index=2;index<=limit;index++) {
    candidate(index, state); await tick();
    state = JSON.parse(child().state_json);
    assert.equal(child().status,index===limit?"attention":"running");
    assert.equal(state.keyframeRounds[shot.id][0].generations.length,index);
  }
  assert.equal(child().status, "attention");
  assert.equal(JSON.parse(child().error_json!).code, "KEYFRAME_IMAGE_ROUND_EXHAUSTED");
  assert.deepEqual(state.keyframeRounds[shot.id][0].generations.map((item: any) => item.qc), Array(limit).fill("failed"));
  assert.equal(getPipelineExecutionSnapshot().pipelines[0].checkpoints?.find(item => item.id === childId)?.shotId, shot.id);
  await tick();
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='image' AND target_id=?", shot.id)?.n, limit);
});
