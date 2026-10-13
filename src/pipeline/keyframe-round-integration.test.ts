import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { newKeyframeRound, recordKeyframeGeneration } from "./keyframe-round.ts";
const dir = mkdtempSync(join(tmpdir(), "starforge-image-round-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, get, run, toJson, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, createUploadedAsset, getShot, updateShot } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { keyframeContinuitySignature } = await import("../shots/keyframe-image-qc.ts");
const { assetDiscoveryInput, assetDiscoveryRequest, assetDiscoveryCurrentReceiptInput } = await import("../assets/runtime-asset-discovery.ts");
const { createJob, getJobExecution } = await import("../engine/runner.ts");
const { startEpisodePipeline, getEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot, keyframeInputSignature, resumeEpisodeShotPipeline } = await import("./episode-pipeline.ts");
const originalFetch = globalThis.fetch;
after(() => { globalThis.fetch = originalFetch; db.close(); rmSync(dir, { recursive: true, force: true }); });
for (const limit of [2, 4, 6]) test(`真实流水线按项目 ${limit} 张上限逐张质检；未耗尽不因第二张失败停止，耗尽后不多提交`, async () => {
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
  candidate(1); await tick();
  let state = JSON.parse(child().state_json);
  assert.equal(child().status, "running"); assert.equal(state.keyframeRounds[shot.id][0].generations[0].qc, "failed");
  await tick();
  assert.ok(child().active_job_id, "旧的两次文字修正不能阻断本轮第二张候选之前的修正");
  assert.equal(get<{ capability: string }>("SELECT capability FROM jobs WHERE id=?", child().active_job_id)?.capability, "text");
  state = JSON.parse(child().state_json);
  const originalShot = getShot(shot.id)!;
  state.keyframeRemediationJob = undefined;
  const discoveryInput = assetDiscoveryInput(shot.id, "空间构图不符", "repair", state.keyframeRounds[shot.id][0].generations[0].assetId, true);
  const request = assetDiscoveryRequest(discoveryInput);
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
  run("UPDATE episode_shot_pipelines SET status='attention',error_json=?,active_job_id=NULL,state_json=? WHERE id=?",
    toJson({ code: "KEYFRAME_REPAIR_REQUIRED", message: "原方案正确，第二次未执行" }), toJson(state), childId);
  const snapshot = get<{ updated_at: string }>("SELECT updated_at FROM episode_shot_pipelines WHERE id=?", childId)!;
  resumeEpisodeShotPipeline(ep.id, shot.id, { runId: p.runId, checkpointId: childId, checkpointUpdatedAt: snapshot.updated_at });
  assert.equal(JSON.parse(child().state_json).keyframeRounds[shot.id].length, 1, "恢复剩余一次，不能另开一轮重置预算");
  await tick();
  state = JSON.parse(child().state_json);
  assert(state.keyframeRounds[shot.id][0].executionRetry, JSON.stringify(state));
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
