import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
const directory = mkdtempSync(join(tmpdir(), "starforge-human-assets-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, all, run, newId, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { recordShotAssetRefExclusion } = await import("../assets/asset-ref-exclusions.ts");
const { assetDiscoveryInput } = await import("../assets/runtime-asset-discovery.ts");
const { assetCoverageBasis } = await import("../assets/asset-coverage-basis.ts");
const { propAppearanceContext, propAppearanceAuditRequest } = await import("../assets/prop-appearance.ts");
const { setPropContinuityApproval } = await import("../shots/prop-continuity.ts");
const { createJob } = await import("../engine/runner.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { startEpisodePipeline, getEpisodePipeline, reconcileAutomaticShotContinuations, tickEpisodePipelines } = await import("./episode-pipeline.ts");
const { api } = await import("../api.ts");
afterEach(() => run("UPDATE episode_pipelines SET status='paused'"));
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

function fixture(mode: "keyframe-gated" | "end-to-end", missing = false) {
  const drama = createDrama({ title: "补全后接续" });
  const originalEpisode = createEpisode({ dramaId: drama.id, code: "E01", title: "侯府" });
  const episode = createEpisode({ dramaId: drama.id, code: "E02", title: "卧房" });
  const source = createShot({ episodeId: originalEpisode.id, code: "SH001", title: "原木案", prompt: "侯府中桌案支承纸页。",
    specJson: toJson({ firstFrame: "侯府中桌案支承纸页。" }) });
  const first = "卧房中桌案承载纸页。";
  const shot = createShot({ episodeId: episode.id, code: "SH006", title: "新用途", prompt: first,
    specJson: toJson({ firstFrame: first, lastFrame: first }) });
  const oldLocation = createAssetItem({ dramaId: drama.id, kind: "location", entityCode: "OLDROOM", entityName: "侯府", itemType: "location-master", title: "侯府" });
  const location = createAssetItem({ dramaId: drama.id, kind: "location", entityCode: "NEWROOM", entityName: "卧房", itemType: "location-master", title: "卧房" });
  const prop = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "TABLE", entityName: "桌案", itemType: "prop-master", title: "桌案",
    specJson: toJson({ 一致性: "single-shot", provenance: { source: "shot-asset-mounting", firstShotId: source.id } }) });
  addShotAssetRef({ shotId: source.id, itemId: oldLocation.id }); addShotAssetRef({ shotId: source.id, itemId: prop.id });
  addShotAssetRef({ shotId: shot.id, itemId: location.id }); addShotAssetRef({ shotId: shot.id, itemId: prop.id });
  const approve = (item: typeof prop) => {
    const path = join(directory, item.id + ".png"); writeFileSync(path, "physical-approved-reference");
    const asset = createShotAsset({ dramaId: drama.id, shotId: source.id, kind: "image", path, bytes: 27, mime: "image/png",
      sha256: createHash("sha256").update("physical-approved-reference").digest("hex") });
    run("UPDATE assets SET asset_item_id=? WHERE id=?", item.id, asset.id);
    run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", asset.id, item.id);
    return { path, asset };
  };
  const propFile = approve(prop), locationFile = approve(location);
  const context = propAppearanceContext(shot.id); assert.ok(context);
  const plan = { decision: "apply" as const, reason: "同类造型相容", actions: [{ itemId: prop.id, action: "reuse-form" as const,
    mention: "桌案", quote: first, reason: "木案承载纸页，不主张同一物件", visual: "" }] };
  startEpisodePipeline(episode.id, { executionMode: mode, textProfileId: "text-codex-local", autoReviewEnabled: false });
  run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?", toJson({ shotSchedulerVersion: 1 }), episode.id);
  getEpisodePipeline(episode.id);
  const parent = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const childId = newId("spipe"), request = propAppearanceAuditRequest(context, plan);
  const made = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: "text-codex-local",
    request: { ...request, options: { ...request.options, pipelineOwner: { pipelineId: parent.id, runId: parent.run_id, shotNodeId: childId } } } });
  assert.ok(made.ok);
  const blockedAt = new Date(Date.now() - 60000).toISOString(), cancelledAt = new Date(Date.parse(blockedAt) - 1000).toISOString();
  run("UPDATE jobs SET status='cancelled',attempt=0,started_at=NULL,remote_task_id=NULL,output_json=NULL,finished_at=? WHERE id=?", cancelledAt, made.job.id);
  const state = { activeAction: "asset-discovery", activeTargetId: shot.id,
    assetDiscovery: { input: assetDiscoveryInput(shot.id, "原道具造型适用性核对", "inventory"), appearance: { context, plan, proposalJobId: "kept-original-proposal" } },
    blockedInputSignature: "0".repeat(64), activeRecoveryKey: `prepare-assets:${shot.id}:blocked`,
    retryAttempts: { kept: { technical: 2, content: 1, paid: 0 } }, keyframeRounds: { [shot.id]: [{ id: "original-round", generations: [] }] },
    recoveryIssues: { [`prepare-assets:${shot.id}:blocked`]: { key: `prepare-assets:${shot.id}:blocked`, runId: parent.run_id,
      code: "ASSET_DISCOVERY_FAILED", status: "needs_decision", inputVersion: "original-input", attempts: { technical: 2, content: 1, paid: 0 } } } };
  const error = toJson({ code: "ASSET_DISCOVERY_FAILED", message: "缺口分析未完成" });
  run(`INSERT INTO episode_shot_pipelines
    (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at)
    VALUES(?,?,?,?,?,'attention','prepare-assets',?,?,?,?,?,?,?,?)`, childId, parent.id, shot.id, episode.id, parent.run_id,
    parent.config_json, toJson(state), made.job.id, 20, "原停点", error, blockedAt, blockedAt);
  // A paused sibling's human keyframe gate must survive this handoff.
  const sibling = createShot({ episodeId: episode.id, code: "SH007", title: "人工确认", prompt: "空景。" });
  const siblingId = newId("spipe");
  run(`INSERT INTO episode_shot_pipelines
    (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,progress,message,created_at,updated_at)
    VALUES(?,?,?,?,?,'paused','keyframe-review',?,?,70,'等待确认',?,?)`, siblingId, parent.id, sibling.id, episode.id, parent.run_id,
    parent.config_json, '{}', blockedAt, blockedAt);
  run("UPDATE episode_pipelines SET status='attention',stage='prepare-assets',state_json=?,error_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), error, parent.id);
  if (missing) run("UPDATE asset_items SET status='draft',approved_asset_id=NULL WHERE id=?", location.id);
  return { episode, shot, parent, childId, siblingId, jobId: made.job.id, state, location, locationFile, propFile, blockedAt };
}

for (const scenario of ["nonvisual", "visual", "paused", "other-issue"] as const)
test(`人物移除的旧卡点按当前画面复核并保留用户边界：${scenario}`, () => {
  const f = fixture("keyframe-gated");
  const item = createAssetItem({ dramaId: get<any>("SELECT drama_id FROM episodes WHERE id=?", f.episode.id)!.drama_id,
    kind: "character", entityCode: "JH", entityName: "萧景衡", itemType: "identity-face", title: "面部" });
  recordShotAssetRefExclusion(f.shot.id, item);
  const text = scenario === "visual" ? "萧景衡从门外走入。" : "苏昭宁解释萧景衡可能已经离开。";
  run("UPDATE shots SET spec_json=? WHERE id=?", toJson({ firstFrame: text }), f.shot.id);
  const key = `generate-keyframes:${f.shot.id}:blocked`, state = { blockedInputSignature: "v1", activeRecoveryKey: key,
    retryAttempts: { original: { technical: 1, content: 2, paid: 3 } },
    recoveryIssues: { [key]: { key, runId: f.parent.run_id, inputVersion: "v1", code: "REF_MANUALLY_REMOVED", status: "needs_decision", attempts: { technical: 1, content: 2, paid: 3 } },
      ...(scenario === "other-issue" ? { other: { key: "other", runId: f.parent.run_id, code: "OTHER", status: "needs_decision" } } : {}) } };
  const error = toJson({ code: "REF_MANUALLY_REMOVED", message: "旧人物冲突" });
  run("UPDATE episode_shot_pipelines SET stage='generate-keyframes',active_job_id=NULL,state_json=?,error_json=? WHERE id=?", toJson(state), error, f.childId);
  run("UPDATE episode_pipelines SET status=?,stage='generate-keyframes',error_json=? WHERE id=?", scenario === "paused" ? "paused" : "attention", error, f.parent.id);
  const jobs = all("SELECT * FROM jobs ORDER BY id"), sibling = get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.siblingId);
  reconcileAutomaticShotContinuations(f.episode.id);
  const actual = get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.childId)!;
  assert.equal(actual.status, scenario === "nonvisual" ? "running" : "attention");
  assert.deepEqual(JSON.parse(actual.state_json).retryAttempts, state.retryAttempts);
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.siblingId), sibling);
  if (scenario === "nonvisual") assert.equal(JSON.parse(actual.state_json).recoveryIssues[key].status, "resolved");
});

for (const mode of ["keyframe-gated", "end-to-end"] as const)
test(`${mode}: 实际人工特批接回取消且未执行的原造型核验；旧任务、预算和人工确认节点保留`, async () => {
  const f = fixture(mode), jobs = all("SELECT * FROM jobs ORDER BY id"), config = get<any>("SELECT config_json FROM episode_pipelines WHERE id=?", f.parent.id)!.config_json;
  const sibling = get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.siblingId);
  const response = await api.request(`/shots/${f.shot.id}/prop-continuity/approval`, { method: "POST", headers: { "content-type": "application/json" }, body: toJson({ approved: true }) });
  assert.equal(response.status, 200);
  reconcileAutomaticShotContinuations(f.episode.id);
  const resumed = get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.childId)!;
  assert.equal(resumed.status, "running"); assert.equal(resumed.active_job_id, f.jobId);
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
  assert.equal(get<any>("SELECT config_json FROM episode_pipelines WHERE id=?", f.parent.id)!.config_json, config);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.siblingId), sibling);
  assert.deepEqual(JSON.parse(resumed.state_json).retryAttempts, f.state.retryAttempts);
  assert.deepEqual(JSON.parse(resumed.state_json).keyframeRounds, f.state.keyframeRounds);
  const beforeEvents = all("SELECT * FROM automation_runtime_events WHERE run_id=?", f.parent.run_id);
  for (let i = 0; i < 5; i++) reconcileAutomaticShotContinuations(f.episode.id);
  assert.deepEqual(all("SELECT * FROM automation_runtime_events WHERE run_id=?", f.parent.run_id), beforeEvents);
  const oldFetch = globalThis.fetch; globalThis.fetch = async () => assert.fail("取消的旧审核不应再次调用模型");
  try { await tickEpisodePipelines("http://fixture.invalid"); await new Promise(r => setTimeout(r, 25)); } finally { globalThis.fetch = oldFetch; }
  const cleared = get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.childId)!;
  assert.equal(cleared.active_job_id, null); assert.equal(JSON.parse(cleared.state_json).assetDiscovery, undefined);
  assert.equal(assetCoverageBasis(f.shot.id), "unknown", "特批不是完整清点通过回执");
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
});

for (const parentStatus of ["running", "attention"])
test(`真实保存后自动接回范围外原检查点：整集${parentStatus}，不恢复其他镜头`, async () => {
  const f = fixture("keyframe-gated"), beforeJobs = all("SELECT * FROM jobs ORDER BY id");
  run("UPDATE episode_pipelines SET status=?,state_json=? WHERE id=?", parentStatus,
    toJson({ shotSchedulerVersion: 1, shotResumeFence: { runId: f.parent.run_id, allowedCheckpointIds: [f.siblingId] } }), f.parent.id);
  const sibling = get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.siblingId);
  const response = await api.request(`/shots/${f.shot.id}/prop-continuity/approval`, { method: "POST",
    headers: { "content-type": "application/json" }, body: toJson({ approved: true }) });
  assert.equal(response.status, 200);
  const resumed = get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.childId)!;
  assert.equal(resumed.status, "running", "HTTP保存成功后立即交接，无需人工继续或等下一次点击");
  assert.equal(resumed.active_job_id, f.jobId);
  assert.deepEqual(JSON.parse(resumed.state_json).keyframeRounds, f.state.keyframeRounds);
  assert.deepEqual(JSON.parse(resumed.state_json).retryAttempts, f.state.retryAttempts);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.siblingId), sibling);
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), beforeJobs);
  const savedParent = get<any>("SELECT * FROM episode_pipelines WHERE id=?", f.parent.id)!;
  assert.deepEqual(JSON.parse(savedParent.state_json).shotResumeFence.allowedCheckpointIds.sort(), [f.siblingId, f.childId].sort());
  for (let i = 0; i < 4; i++) reconcileAutomaticShotContinuations(f.episode.id);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.childId), resumed);
});

test('先特批后补资产：文件批准到齐才自动交回，既有特批无需再次点击', () => {
  const f = fixture("keyframe-gated", true); setPropContinuityApproval(f.shot.id, true);
  reconcileAutomaticShotContinuations(f.episode.id); assert.equal(get<any>("SELECT status FROM episode_shot_pipelines WHERE id=?", f.childId)!.status, "attention");
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", f.locationFile.asset.id, f.location.id);
  reconcileAutomaticShotContinuations(f.episode.id); assert.equal(get<any>("SELECT status FROM episode_shot_pipelines WHERE id=?", f.childId)!.status, "running");
});

test("真实修改提示词保存后立即接回范围外旧检查点，拒绝的保存不产生接续授权", async () => {
  const f = fixture("keyframe-gated");
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: "原独立核验否决" }), f.jobId);
  run("UPDATE episode_pipelines SET status='running',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1,
    shotResumeFence: { runId: f.parent.run_id, allowedCheckpointIds: [f.siblingId] } }), f.parent.id);
  const original = get("SELECT * FROM jobs WHERE id=?", f.jobId), sibling = get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.siblingId);
  const response = await api.request(`/shots/${f.shot.id}`, { method: "PATCH", headers: { "content-type": "application/json" },
    body: toJson({ keyframePrompt: "已按人工核对保留桌案和纸页，修正原提示词。" }) });
  assert.equal(response.status, 200);
  const child = get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.childId)!;
  assert.equal(child.status, "running"); assert.equal(child.active_job_id, f.jobId);
  assert.deepEqual(JSON.parse(child.state_json).keyframeRounds, f.state.keyframeRounds);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", f.jobId), original);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.siblingId), sibling);

  const other = fixture("keyframe-gated");
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1,
    shotResumeFence: { runId: other.parent.run_id, allowedCheckpointIds: [other.siblingId] } }), other.parent.id);
  const before = get("SELECT * FROM episode_shot_pipelines WHERE id=?", other.childId);
  const rejected = await api.request(`/shots/${other.shot.id}/prop-continuity/approval`, { method: "POST",
    headers: { "content-type": "application/json" }, body: toJson({ approved: "yes" }) });
  assert.equal(rejected.status, 400); reconcileAutomaticShotContinuations(other.episode.id);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", other.childId), before);
});

for (const scenario of ["no-approval", "revoked", "stale-approval", "not-ready", "missing-file", "started", "attempted", "remote", "output", "invalid-cancellation-date",
  "foreign-run", "foreign-child", "altered-prompt", "not-appearance", "paused-child", "cancelled-child", "paused-parent", "cancelled-parent", "run-changed", "scope-fence", "manual-hold", "other-media"])
test(`不越过真实人工边界或错误回执：${scenario}`, () => {
  const f = fixture("keyframe-gated"); if (!["no-approval", "scope-fence"].includes(scenario)) setPropContinuityApproval(f.shot.id, true);
  if (scenario === "revoked") setPropContinuityApproval(f.shot.id, false);
  if (scenario === "stale-approval") run("UPDATE shot_prop_continuity_decisions SET created_at=? WHERE shot_id=?", new Date(Date.parse(f.blockedAt) - 1000).toISOString(), f.shot.id);
  if (scenario === "not-ready") run("UPDATE asset_items SET status='draft' WHERE id=?", f.location.id);
  if (scenario === "missing-file") unlinkSync(f.locationFile.path);
  if (scenario === "started") run("UPDATE jobs SET started_at=? WHERE id=?", f.blockedAt, f.jobId);
  if (scenario === "attempted") run("UPDATE jobs SET attempt=1 WHERE id=?", f.jobId);
  if (scenario === "remote") run("UPDATE jobs SET remote_task_id='original-provider-call' WHERE id=?", f.jobId);
  if (scenario === "output") run("UPDATE jobs SET output_json='{}' WHERE id=?", f.jobId);
  if (scenario === "invalid-cancellation-date") run("UPDATE jobs SET finished_at='invalid-date' WHERE id=?", f.jobId);
  if (["foreign-run", "foreign-child", "altered-prompt"].includes(scenario)) {
    const input = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", f.jobId)!.input_json);
    if (scenario === "altered-prompt") input.prompt += " changed";
    else input.options.pipelineOwner[scenario === "foreign-run" ? "runId" : "shotNodeId"] = "foreign";
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson(input), f.jobId);
  }
  if (scenario === "not-appearance" || scenario === "manual-hold") {
    const state: any = { ...f.state };
    if (scenario === "not-appearance") state.assetDiscovery = { input: f.state.assetDiscovery.input };
    else state.manualShotHold = { kind: "image", note: "保留人工暂停" };
    run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(state), f.childId);
  }
  if (["paused-child", "cancelled-child"].includes(scenario)) run("UPDATE episode_shot_pipelines SET status=? WHERE id=?", scenario.split('-')[0], f.childId);
  if (["paused-parent", "cancelled-parent"].includes(scenario)) run("UPDATE episode_pipelines SET status=? WHERE id=?", scenario.split('-')[0], f.parent.id);
  if (scenario === "run-changed") run("UPDATE episode_pipelines SET run_id='new-run' WHERE id=?", f.parent.id);
  if (scenario === "scope-fence") run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1, shotResumeFence: { runId: f.parent.run_id, allowedCheckpointIds: [f.siblingId] } }), f.parent.id);
  if (scenario === "other-media") {
    const other = createJob({ capability: "image", targetType: "shot", targetId: f.shot.id, profileId: "image-codex-local", request: { prompt: "独立在途任务" } });
    assert.ok(other.ok); run("UPDATE jobs SET status='running',attempt=1 WHERE id=?", other.job.id);
  }
  const before = { parent: get("SELECT * FROM episode_pipelines WHERE id=?", f.parent.id), child: get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.childId), jobs: all("SELECT * FROM jobs ORDER BY id") };
  for (let i = 0; i < 3; i++) reconcileAutomaticShotContinuations(f.episode.id);
  assert.deepEqual(get("SELECT * FROM episode_pipelines WHERE id=?", f.parent.id), before.parent);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.childId), before.child);
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), before.jobs);
});
