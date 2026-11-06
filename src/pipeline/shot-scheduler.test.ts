import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fairShotOrder, shotDependencyWait, shotWorkFrontier } from "./shot-scheduler.ts";

const dir = mkdtempSync(join(tmpdir(), "starforge-shot-dag-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, all, get, run, toJson, newId } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, selectAsset, selectedAssets, updateShot } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { recordAssetCoverageBasis } = await import("../assets/asset-coverage-basis.ts");
const { setPropContinuityApproval } = await import("../shots/prop-continuity.ts");
const { setSceneRelation } = await import("../shots/scene-continuity.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { getProfile, upsertProfile } = await import("../providers/registry.ts");
const { startEpisodePipeline, tickEpisodePipelines, getEpisodePipeline, getPipelineExecutionSnapshot,
  pauseEpisodePipeline, resumeEpisodePipeline, cancelEpisodePipeline, resetEpisodePipeline, startAssemblyAutomation,
  keyframeInputSignature, reconcileImageLimitChanges } = await import("./episode-pipeline.ts");
const { reconcileAutomaticShotContinuations } = await import("./episode-pipeline.ts");
const { removeExternalUploadedVideo } = await import("../shots/video-upload-management.ts");
const { api } = await import("../api.ts");
const { automationRuntimeSnapshot } = await import("./automation-observability.ts");
const { planRecoveryIssue } = await import("./recovery-policy.ts");
seedProfilesIfEmpty();
const originalFetch = globalThis.fetch;
afterEach(async () => {
  run("UPDATE episode_pipelines SET status='paused'");
  await settle();
  globalThis.fetch = originalFetch;
});
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
const prompt = "【0-3秒】空景中灯逐渐亮起。\n【3-7秒】固定镜头保持空间关系。\n【7-10秒】灯亮起并保持。";
const panels = ["左上", "右上", "左下", "右下"].map((position, index) => ({
  position, role: ["First", "过渡1", "过渡2", "Last"][index], description: "室内空景，灯光从暗到亮。",
}));
function episode(dramaId: string, code = "E01") {
  return createEpisode({ dramaId, code, title: "逐镜检查点测试" });
}
function shot(episodeId: string, code: string, videoPrompt = "") {
  return createShot({ episodeId, code, title: "室内空景", prompt: "固定镜头，空景灯从暗到亮。", durationMs: 10000,
    keyframePrompt: "严格四格，固定机位观察室内灯光变亮。", keyframePanels: panels,
    videoPrompt, specJson: '{"firstFrame":"空景灯暗","lastFrame":"空景灯亮"}' });
}
function asset(dramaId: string, shotId: string, kind: "image" | "video", jobId?: string) {
  const path = join(dir, `${newId("file")}.${kind === "image" ? "png" : "mp4"}`);
  writeFileSync(path, Buffer.alloc(2048, 7));
  const result = createShotAsset({ dramaId, shotId, kind, mime: kind === "image" ? "image/png" : "video/mp4", path,
    bytes: 2048, sha256: path, ...(kind === "video" ? { durationMs: 10000 } : {}) });
  if (jobId) run("UPDATE assets SET job_id=? WHERE id=?", jobId, result.id);
  return result;
}
function begin(episodeId: string, gated = false, stage = "prepare-assets") {
  startEpisodePipeline(episodeId, { autoReviewEnabled: false, executionMode: gated ? "keyframe-gated" : "end-to-end" });
  run("UPDATE episode_pipelines SET stage=? WHERE episode_id=?", stage, episodeId);
}
async function settle() {
  for (let n = 0; n < 200 && getPipelineExecutionSnapshot().lanes.some((lane) => lane.active); n++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every((lane) => !lane.active), "stub pipeline must finish each local tick");
}
async function step() { await tickEpisodePipelines("http://fixture.local"); await settle(); }
type Row = { id: string; target_id: string; target_type: string; drama_id: string; capability: "text" | "image" | "video"; status: string; output_json: string | null; input_json: string };
function insertJob(dramaId: string, targetId: string, capability: Row["capability"], targetType = "shot", input = {}, requestedProfileId?: string) {
  const id = newId("job"), profileId = requestedProfileId ?? (capability === "text" ? "text-codex-local" : capability === "image" ? "image-codex-local" : "video-jimeng-browser");
  run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES(?,?,?,?,?,?,?,?,'queued',?)`, id, dramaId, capability, profileId,
  toJson({ id: profileId, adapter: capability === "video" ? "jimeng-browser" : "codex-agent" }), targetType, targetId, toJson(input), new Date().toISOString());
  return id;
}
function fakeProvider() {
  const calls: Array<{ path: string; method: string; body: any }> = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname, method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ path, method, body });
    let result: unknown;
    let match: RegExpMatchArray | null;
    if ((match = path.match(/^\/api\/shots\/([^/]+)\/generate$/u))) {
      const s = getShot(match[1])!;
      const dramaId = get<{ drama_id: string }>("SELECT drama_id FROM episodes WHERE id=?", s.episodeId)!.drama_id;
      result = { job: { id: insertJob(dramaId, s.id, body.capability, "shot", { prompt: s.keyframePrompt, options: body.options }, body.profileId) } };
    } else if ((match = path.match(/^\/api\/shots\/([^/]+)\/write-prompt\/codex$/u))) {
      const s = getShot(match[1])!, dramaId = get<{ drama_id: string }>("SELECT drama_id FROM episodes WHERE id=?", s.episodeId)!.drama_id;
      result = { job: { id: insertJob(dramaId, s.id, "text", "shot", {}, body.profileId) } };
    } else if ((match = path.match(/^\/api\/shots\/([^/]+)\/write-prompt\/codex\/([^/]+)$/u))) {
      assert.equal(method, "POST", "result advancement is not a GET side effect");
      const job = get<Row>("SELECT * FROM jobs WHERE id=?", match[2])!;
      result = { status: job.status, result: job.status === "succeeded" ? { prompt } : undefined };
    } else if ((match = path.match(/^\/api\/shots\/([^/]+)\/assets\/([^/]+)\/select$/u))) {
      assert.equal(selectAsset(match[1], match[2]), true); result = {};
    } else if ((match = path.match(/^\/api\/shots\/([^/]+)$/u)) && method === "PATCH") {
      updateShot(match[1], { videoPrompt: body.videoPrompt, videoPromptModel: body.videoPromptModel, specJson: body.specJson }); result = {};
    } else if ((match = path.match(/^\/api\/jobs\/([^/]+)$/u))) {
      const job = get<Row>("SELECT * FROM jobs WHERE id=?", match[1])!;
      result = { job: { ...job, output: job.output_json ? JSON.parse(job.output_json) : undefined } };
    } else if ((match = path.match(/^\/api\/asset-items\/([^/]+)\/design-brief$/u))) {
      const item = get<{ drama_id: string }>("SELECT drama_id FROM asset_items WHERE id=?", match[1])!;
      result = { job: { id: insertJob(item.drama_id, match[1], "text", "asset-item", { options: { assetBriefTask: true } }) } };
    } else if (/\/design-brief\/job_/u.test(path)) result = { status: "queued" };
    else assert.fail(`unexpected external or generation request ${method} ${path}`);
    return new Response(toJson({ ok: true, ...(result as object) }), { headers: { "content-type": "application/json" } });
  };
  return calls;
}
function finishPending() {
  for (const job of all<Row>("SELECT * FROM jobs WHERE status='queued' AND target_type='shot'")) {
    const inventory = JSON.parse(job.input_json).options?.taskRole === "runtime-asset-discovery";
    const output = job.capability === "text" ? { kind: "text", text: toJson(inventory
      ? { decision: "covered", reason: "本测试确认场景只有空景灯光变化，无稳定实体需要补挂", entities: [] } : { prompt }) }
      : { kind: "file", assetId: asset(job.drama_id, job.target_id, job.capability, job.id).id };
    run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson(output), job.id);
  }
}

test("future provider backoff yields to an approved referenced asset, preserving budgets and original run", async () => {
  const d = createDrama({ title: "已批准资产恢复" }), ep = episode(d.id), s = shot(ep.id, "SH001");
  const item = createAssetItem({ dramaId: d.id, kind: "prop", entityCode: "DOOR", entityName: "房门", itemType: "prop-master", title: "房门" });
  addShotAssetRef({ shotId: s.id, itemId: item.id }); recordAssetCoverageBasis(s.id, "fixture");
  const image = asset(d.id, s.id, "image");
  run("UPDATE assets SET asset_item_id=?,shot_id=NULL WHERE id=?", item.id, image.id);
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", image.id, item.id);
  begin(ep.id); const calls = fakeProvider(); await step();
  const child = get<any>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", s.id)!;
  const old = insertJob(d.id, item.id, "image", "asset-item"); run("UPDATE jobs SET status='failed' WHERE id=?", old);
  const key = `prepare-assets:asset-image:${item.id}`;
  const issue = planRecoveryIssue({ key, runId: child.run_id, inputVersion: old, code: "CODEX_IMAGE_RECOVERY_PENDING", message: "old receipt" });
  issue.nextCheckAt = "2099-01-01T00:00:00Z"; issue.attempts.technical = 15;
  run("UPDATE episode_shot_pipelines SET stage='prepare-assets',active_job_id=?,state_json=? WHERE id=?", old,
    toJson({ activeAction: "asset-image", activeTargetId: item.id, activeRecoveryKey: key, recoveryIssues: { [key]: issue } }), child.id);
  const previousCalls = calls.length;
  await step();
  const recovered = get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", child.id)!;
  const proof = JSON.parse(recovered.state_json).recoveryIssues[key];
  assert.equal(proof.status, "resolved"); assert.equal(proof.resolutionEvidence, "approved-asset-present");
  assert.equal(proof.attempts.technical, 15); assert.equal(recovered.run_id, child.run_id);
  assert.equal(recovered.active_job_id, null); assert.equal(recovered.stage, "write-keyframe-prompts");
  assert.ok(calls.slice(previousCalls).every(call => call.method === "GET"));
});

for (const mode of ["current", "stale", "cancelled", "live", "newer-live"] as const)
test(`reconnect a signed successful candidate before old backoff: ${mode}`, async () => {
  const d = createDrama({ title: `候选恢复 ${mode}` }), ep = episode(d.id), s = shot(ep.id, "SH001");
  recordAssetCoverageBasis(s.id, "fixture"); begin(ep.id, false, "generate-keyframes");
  const calls = fakeProvider(); await step();
  const child = get<any>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", s.id)!;
  const old = child.active_job_id;
  run("UPDATE jobs SET status=? WHERE id=?", mode === "live" ? "running" : mode === "cancelled" ? "cancelled" : "failed", old);
  const key = `generate-keyframes:keyframe-image:${s.id}`;
  const issue = planRecoveryIssue({ key, runId: child.run_id, inputVersion: old, code: "CODEX_IMAGE_RECOVERY_PENDING", message: "old receipt" });
  issue.nextCheckAt = "2099-01-01T00:00:00Z"; issue.attempts.technical = 15;
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson({ activeAction: "keyframe-image", activeTargetId: s.id,
    activeRecoveryKey: key, recoveryIssues: { [key]: issue } }), child.id);
  const source = insertJob(d.id, s.id, "image", "shot", { options: {
    keyframeSourceSignature: mode === "stale" ? "previous-input" : keyframeInputSignature(getShot(s.id)!) } });
  const candidate = asset(d.id, s.id, "image", source);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "file", assetId: candidate.id }), source);
  if (mode === "newer-live") insertJob(d.id, s.id, "image");
  const submits = calls.filter(call => call.method === "POST" && call.path.endsWith("/generate")).length;
  await step();
  const row = get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", child.id)!;
  assert.equal(row.run_id, child.run_id);
  assert.equal(calls.filter(call => call.method === "POST" && call.path.endsWith("/generate")).length, submits);
  assert.equal(selectedAssets(s.id, "image")?.id, mode === "current" ? candidate.id : undefined);
  const proof = JSON.parse(row.state_json).recoveryIssues[key];
  assert.equal(proof.attempts.technical, 15);
  assert.equal(proof.status, mode === "current" ? "resolved" : issue.status);
  if (mode === "current") { assert.equal(proof.resolutionEvidence, "current-candidate-reconnected"); assert.equal(proof.resolutionJobId, source); }
  else assert.equal(row.active_job_id, old);
});

test("已选图的旧质检依赖前镜时不反复接回已完成生图；优先处理前镜原图复审", async () => {
  await reconcileImageLimitChanges();
  const d = createDrama({ title: "旧质检和已完成回执" }), ep = episode(d.id);
  const first = shot(ep.id, "SH001"), next = shot(ep.id, "SH002");
  const frame = "仍在会议室，苏昭宁按住地图，谢沉渊低头看图，楚妧站在桌角。";
  updateShot(first.id, { specJson: toJson({ firstFrame: frame, lastFrame: frame }) });
  updateShot(next.id, { specJson: toJson({ firstFrame: frame, lastFrame: frame }) });
  recordAssetCoverageBasis(first.id, "fixture"); recordAssetCoverageBasis(next.id, "fixture");
  begin(ep.id, true, "generate-keyframes"); getEpisodePipeline(ep.id, true);
  const parent = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", ep.id)!;
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), parent.id);
  for (const [s, status, stage] of [[first,"paused","keyframe-review"],[next,"running","generate-keyframes"]] as const) {
    const job = insertJob(d.id, s.id, "image", "shot", { options: { keyframeSourceSignature: keyframeInputSignature(getShot(s.id)!) } });
    const image = asset(d.id, s.id, "image", job); selectAsset(s.id, image.id);
    run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "file", assetId: image.id }), job);
    const stamp = new Date().toISOString();
    run("INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,created_at,updated_at) VALUES(?,?,'warning',?,?,?)",
      image.id, s.id, toJson({ version: "keyframe-image-qc-v3", continuitySignature: "old" }), stamp, stamp);
    run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,progress,message,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,0.5,'fixture',?,?)`, newId("spipe"), parent.id, s.id, ep.id, parent.run_id, status, stage,
      parent.config_json, toJson({ completionTarget: "keyframes" }), stamp, stamp);
  }
  const nextCheckpoint = get<{id:string}>("SELECT id FROM episode_shot_pipelines WHERE scope_shot_id=? AND run_id=?", next.id, parent.run_id)!;
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1,
    shotResumeFence: { runId: parent.run_id, allowedCheckpointIds: [nextCheckpoint.id] } }), parent.id);
  const before = all<Row>("SELECT * FROM jobs WHERE target_id=?", next.id), calls = fakeProvider();
  await step(); await step();
  const row = get<any>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=? AND run_id=?", next.id, parent.run_id)!;
  assert.equal(row.status, "attention", JSON.stringify({ stage:row.stage, message:row.message, job:row.active_job_id })); assert.equal(JSON.parse(row.error_json).code, "KEYFRAME_DEPENDENCY_REVIEW_BLOCKED");
  assert.equal(row.active_job_id, null); assert.deepEqual(all<Row>("SELECT * FROM jobs WHERE target_id=?", next.id), before);
  assert.equal(calls.filter(call => call.method === "POST" && call.path.endsWith("/generate")).length, 0);
  assert.ok(selectedAssets(next.id, "image"));
});

test("已选图质检过期且未启用审核时保留原图并提示处理，不重新生图", async () => {
  await reconcileImageLimitChanges();
  const d = createDrama({ title: "未启用质检" }), ep = episode(d.id), s = shot(ep.id, "SH001");
  recordAssetCoverageBasis(s.id, "fixture"); begin(ep.id, true, "generate-keyframes");
  const parent = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", ep.id)!;
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), parent.id);
  const job = insertJob(d.id, s.id, "image", "shot", { options: { keyframeSourceSignature: keyframeInputSignature(getShot(s.id)!) } });
  const image = asset(d.id, s.id, "image", job); selectAsset(s.id, image.id);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "file", assetId: image.id }), job);
  const stamp = new Date().toISOString();
  run("INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,created_at,updated_at) VALUES(?,?,'warning',?,?,?)",
    image.id, s.id, toJson({ version: "keyframe-image-qc-v3", continuitySignature: "old" }), stamp, stamp);
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,progress,message,created_at,updated_at)
    VALUES(?,?,?,?,?,'running','generate-keyframes',?,?,0.5,'fixture',?,?)`, newId("spipe"), parent.id, s.id, ep.id, parent.run_id,
    parent.config_json, toJson({ completionTarget: "keyframes" }), stamp, stamp);
  const calls = fakeProvider(); await step();
  const row = get<any>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=? AND run_id=?", s.id, parent.run_id)!;
  assert.equal(row.status, "attention"); assert.equal(JSON.parse(row.error_json).code, "KEYFRAME_IMAGE_QC_UNAVAILABLE");
  assert.equal(selectedAssets(s.id, "image")?.id, image.id);
  assert.equal(calls.filter(call => call.method === "POST" && call.path.endsWith("/generate")).length, 0);
});

test("pure DAG only waits on explicit Last; quality gate and fair drama/episode rotation", () => {
  assert.equal(shotDependencyWait("generate-keyframes", { mode: "same-location", ready: false, previousShotId: "one", reason: "same room" }, false), undefined);
  assert.deepEqual(shotDependencyWait("generate-keyframes", { mode: "continuous", ready: false, previousShotId: "one", reason: "Last missing" }, false), { shotId: "one", reason: "Last missing" });
  assert.equal(shotWorkFrontier({ hasVideo: false, hasKeyframe: true, hasCandidate: false, assetsReady: true,
    keyframePromptReady: true, videoPromptReady: true, requiresGate: true, gateApproved: false }), "keyframe-review");
  const ordered = fairShotOrder([
    { id: "1", dramaId: "A", episodeId: "A1", updatedAt: "1" }, { id: "2", dramaId: "A", episodeId: "A1", updatedAt: "1" },
    { id: "3", dramaId: "A", episodeId: "A2", updatedAt: "1" }, { id: "4", dramaId: "B", episodeId: "B1", updatedAt: "1" },
  ]);
  assert.deepEqual(ordered.map((item) => item.id), ["1", "4", "3", "2"]);
});

test("道具阻断的自动检查点收到人工特批后直接续进视频阶段，不重写或重生关键帧", async () => {
  const d = createDrama({ title: "特批后自动续进", enginePreferences: { automationMode: "codex" } });
  const ep = episode(d.id);
  createAssetItem({ dramaId: d.id, kind: "prop", entityCode: "JADE", entityName: "苏靖玉佩", itemType: "prop-master", title: "玉佩" });
  const s = shot(ep.id, "SH003", prompt + "\n苏靖玉佩突然坠落。");
  const image = asset(d.id, s.id, "image"); selectAsset(s.id, image.id);
  begin(ep.id); const calls = fakeProvider();
  await step(); await step(); await step();
  const blocked = getEpisodePipeline(ep.id)!;
  assert.equal(blocked.status, "attention"); assert.ok(blocked.propContinuityBlocks.length);
  assert.equal(all("SELECT id FROM jobs WHERE target_id=?", s.id).length, 0);
  assert.ok(setPropContinuityApproval(s.id, true).ok);
  for (let i = 0; i < 4 && !all("SELECT id FROM jobs WHERE target_id=? AND capability='video'", s.id).length; i++) await step();
  assert.equal(all("SELECT id FROM jobs WHERE target_id=? AND capability='video'", s.id).length, 1);
  assert.equal(selectedAssets(s.id, "image")?.id, image.id);
  assert.equal(getEpisodePipeline(ep.id)?.propContinuityBlocks.length, 0);
  assert.ok(calls.filter(call => call.method === "POST").every(call => call.path.endsWith("/generate")));
});

test("two dramas × two episodes progress across keyframe/prompt/video stages to all videos, without episode-wide barriers", async () => {
  const episodes: string[] = [], targets: string[] = [];
  for (let d = 0; d < 2; d++) {
    const drama = createDrama({ title: `parallel drama ${d}`, enginePreferences: { automationMode: "codex" } });
    for (let e = 0; e < 2; e++) {
      const ep = episode(drama.id, `E0${e + 1}`); episodes.push(ep.id);
      const imageStage = shot(ep.id, "SH001");
      const videoStage = shot(ep.id, "SH002", prompt); selectAsset(videoStage.id, asset(drama.id, videoStage.id, "image").id);
      const textStage = shot(ep.id, "SH003"); selectAsset(textStage.id, asset(drama.id, textStage.id, "image").id);
      targets.push(imageStage.id, videoStage.id, textStage.id); begin(ep.id);
    }
  }
  const calls = fakeProvider(); await step();
  for (const ep of episodes) {
    const view = getEpisodePipeline(ep)!;
    assert.equal(view.shotCheckpoints.length, 3);
    assert.deepEqual(new Set(view.shotCheckpoints.map((node) => node.stage)), new Set(["generate-keyframes", "write-video-prompts", "generate-videos"]));
    assert.equal(view.shotCheckpoints.filter((node) => node.activeJobId).length, 3, "one episode can own several independent jobs");
  }
  for (let round = 0; round < 16 && episodes.some((id) => getEpisodePipeline(id)?.counts.videos !== 3); round++) {
    finishPending(); await step();
    for (const ep of episodes) if (getEpisodePipeline(ep)?.stage === "create-assembly") pauseEpisodePipeline(ep);
  }
  for (const ep of episodes) assert.equal(getEpisodePipeline(ep)?.counts.videos, 3);
  for (const id of targets) {
    assert.equal(all("SELECT id FROM jobs WHERE target_id=? AND capability='video'", id).length, 1, "each video generated once");
    assert.ok(selectedAssets(id, "video"));
  }
  assert.equal(calls.filter((call) => call.path.endsWith("/generate") && call.body.capability === "video").length, 12);
  assert.equal(all("SELECT id FROM jobs WHERE json_extract(input_json,'$.options.taskRole')='runtime-asset-discovery'").length, 4,
    "each previously un-inventoried image shot is checked once, across both dramas");
  assert.equal(all("SELECT id FROM jobs WHERE json_extract(input_json,'$.options.taskRole')='video-identity-qc'").length, 0);
});

test("shared asset has one workflow owner, independent ready shot can advance in another lane", async () => {
  const drama = createDrama({ title: "shared asset" });
  const a = episode(drama.id), b = episode(drama.id, "E02");
  const first = shot(a.id, "SH001"), second = shot(b.id, "SH001");
  const ready = shot(a.id, "SH002", prompt); selectAsset(ready.id, asset(drama.id, ready.id, "image").id);
  const item = createAssetItem({ dramaId: drama.id, kind: "location", entityCode: "ROOM", entityName: "房间", itemType: "location-master", title: "房间" });
  addShotAssetRef({ shotId: first.id, itemId: item.id }); addShotAssetRef({ shotId: second.id, itemId: item.id });
  begin(a.id); begin(b.id); const calls = fakeProvider(); await step(); await step();
  assert.equal(calls.filter((call) => call.path === `/api/asset-items/${item.id}/design-brief`).length, 1);
  assert.equal(all("SELECT id FROM jobs WHERE target_type='asset-item' AND target_id=?", item.id).length, 1);
  assert.ok(getEpisodePipeline(a.id)?.shotCheckpoints.find((node) => node.shotId === ready.id)?.activeJobId);
  assert.equal(getEpisodePipeline(b.id)?.status, "running");
});

test("exhausted hard gate blocks only its true Last descendants, not an independent video's collection", async () => {
  const drama = createDrama({ title: "dependency isolation" }), ep = episode(drama.id);
  const blocked = shot(ep.id, "SH001"), dependent = shot(ep.id, "SH002"), independent = shot(ep.id, "SH003", prompt);
  setSceneRelation(dependent.id, "continuous", "必须精确承接上镜 Last");
  setSceneRelation(independent.id, "new-scene", "新时空，不继承上一镜");
  selectAsset(independent.id, asset(drama.id, independent.id, "image").id);
  begin(ep.id, false, "generate-keyframes");
  const signature = keyframeInputSignature(getShot(blocked.id)!);
  run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?", toJson({ keyframeBlocks: {
    [blocked.id]: { shotId: blocked.id, shotCode: blocked.code, category: "道具连续性", reason: "真实硬门禁", inputSignature: signature, blockedAt: new Date().toISOString() } },
    keyframeRemediationAttempts: { [blocked.id]: { inputSignature: signature, attempts: 2 } },
    keyframeRounds: { [blocked.id]: [{ id: "exhausted", startedAt: new Date().toISOString(), replanBaseline: 0,
      imageLimit: 4, generations: Array.from({ length: 4 }, (_, i) => ({ jobId: `old-${i}`, inputSignature: signature, qc: "failed" })) }] } }), ep.id);
  const calls = fakeProvider(); await step();
  const view = getEpisodePipeline(ep.id)!;
  assert.equal(view.status, "running");
  assert.equal(view.shotCheckpoints.find((node) => node.shotId === blocked.id)?.status, "attention");
  assert.equal(view.shotCheckpoints.find((node) => node.shotId === dependent.id)?.dependencyWait?.shotId, blocked.id);
  assert.ok(view.shotCheckpoints.find((node) => node.shotId === independent.id)?.activeJobId);
  finishPending(); await step();
  assert.ok(selectedAssets(independent.id, "video"));
  assert.equal(getEpisodePipeline(ep.id)?.stage, "generate-keyframes");
  assert.equal(getEpisodePipeline(ep.id)?.counts.videos, 1);
  assert.equal(calls.filter((call) => call.path.includes(dependent.id)).length, 0);
  assert.equal(calls.filter((call) => call.path.includes(blocked.id) && call.path.endsWith("/generate")).length, 0);
});

test("keyframe-gated remains whole-episode human confirmation, then original child checkpoints resume", async () => {
  const drama = createDrama({ title: "whole episode gate" }), ep = episode(drama.id);
  const first = shot(ep.id, "SH001", prompt), second = shot(ep.id, "SH002", prompt);
  for (const s of [first, second]) selectAsset(s.id, asset(drama.id, s.id, "image").id);
  begin(ep.id, true); const calls = fakeProvider(); await step();
  assert.equal(getEpisodePipeline(ep.id)?.status, "paused"); assert.equal(getEpisodePipeline(ep.id)?.stage, "keyframe-review");
  assert.equal(calls.length, 0);
  const ids = getEpisodePipeline(ep.id)!.shotCheckpoints.map((node) => node.id).sort();
  resumeEpisodePipeline(ep.id, { executionMode: "keyframe-gated" }); await step();
  assert.deepEqual(getEpisodePipeline(ep.id)!.shotCheckpoints.map((node) => node.id).sort(), ids);
  assert.equal(calls.filter((call) => call.path.endsWith("/generate") && call.body.capability === "video").length, 2);
});

test("cancel fences a late-created queued job; pause/resume reconnects persisted original jobs without a new submit", async () => {
  const drama = createDrama({ title: "cancel owner fence" }), ep = episode(drama.id);
  const s = shot(ep.id, "SH001", prompt); selectAsset(s.id, asset(drama.id, s.id, "image").id); begin(ep.id);
  let release!: () => void, requested!: () => void;
  const seen = new Promise<void>((resolve) => { requested = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  let lateJobId = "";
  globalThis.fetch = async (_url, init) => {
    const headers = new Headers(init?.headers);
    requested(); await wait;
    const owner = { pipelineId: headers.get("x-kernel-pipeline-id"), runId: headers.get("x-kernel-pipeline-run"), shotNodeId: headers.get("x-kernel-shot-node-id") };
    assert.ok(owner.pipelineId && owner.runId && owner.shotNodeId, "business ownership is sent before the creating request");
    // Simulate an older / remote handler that created after cancellation: the
    // return-path fence still cancels this exact new unsubmitted job.
    lateJobId = insertJob(drama.id, s.id, "video", "shot", { options: { pipelineOwner: owner } });
    return new Response(toJson({ ok: true, job: { id: lateJobId } }), { headers: { "content-type": "application/json" } });
  };
  await tickEpisodePipelines("http://fixture.local"); await seen; cancelEpisodePipeline(ep.id); release(); await settle();
  assert.equal(getEpisodePipeline(ep.id)?.status, "cancelled");
  assert.equal(getEpisodePipeline(ep.id)?.shotCheckpoints[0].activeJobId, null);
  assert.equal(get<{ status: string }>("SELECT status FROM jobs WHERE id=?", lateJobId)?.status, "cancelled", "no orphan queued generation survives cancellation");
  await step(); assert.equal(getEpisodePipeline(ep.id)?.status, "cancelled");

  const ep2 = episode(drama.id, "E02"), one = shot(ep2.id, "SH001", prompt), two = shot(ep2.id, "SH002", prompt);
  for (const item of [one, two]) selectAsset(item.id, asset(drama.id, item.id, "image").id);
  begin(ep2.id); const calls = fakeProvider(); await step();
  const before = getEpisodePipeline(ep2.id)!.shotCheckpoints.map((node) => node.activeJobId).sort();
  assert.equal(before.length, 2); assert.ok(before.every(Boolean));
  pauseEpisodePipeline(ep2.id); resumeEpisodePipeline(ep2.id); await step();
  assert.deepEqual(getEpisodePipeline(ep2.id)!.shotCheckpoints.map((node) => node.activeJobId).sort(), before);
  assert.equal(calls.filter((call) => call.path.endsWith("/generate")).length, 2, "pending original jobs aren't resubmitted");
});

test("runtime diagnostics deduplicate child issues while keeping later assembly failures and omit private checkpoint payloads", async () => {
  const drama = createDrama({ title: "diagnostic boundary" }), ep = episode(drama.id);
  const s = shot(ep.id, "SH001", prompt); selectAsset(s.id, asset(drama.id, s.id, "image").id); begin(ep.id);
  fakeProvider(); await step();
  const parent = get<{ id: string; run_id: string }>("SELECT id,run_id FROM episode_pipelines WHERE episode_id=?", ep.id)!;
  const child = getEpisodePipeline(ep.id)!.shotCheckpoints[0];
  const common = { runId: parent.run_id, inputVersion: "fixture", code: "HTTP_503", message: "service down" };
  const shotIssue = planRecoveryIssue({ ...common, key: "shot:technical" });
  const assemblyIssue = planRecoveryIssue({ ...common, key: "assembly:technical" });
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson({ recoveryIssues: { [shotIssue.key]: shotIssue },
    privatePromptPayload: "never expose all arbitrary internal checkpoint state" }), child.id);
  run("UPDATE episode_pipelines SET stage='assembly-qc',state_json=? WHERE id=?", toJson({
    recoveryIssues: { [shotIssue.key]: shotIssue, [assemblyIssue.key]: assemblyIssue } }), parent.id);
  const snapshot = automationRuntimeSnapshot(drama.id);
  assert.deepEqual(snapshot.issues.map((issue) => issue.key).sort(), ["assembly:technical", "shot:technical"]);
  assert.equal("privatePromptPayload" in snapshot.shotCheckpoints[0], false);
});

test("fresh service process reattaches two durable shot jobs without a second paid-generation request", async () => {
  const drama = createDrama({ title: "real process restart" }), ep = episode(drama.id);
  for (const code of ["SH001", "SH002"]) {
    const s = shot(ep.id, code, prompt); selectAsset(s.id, asset(drama.id, s.id, "image").id);
  }
  begin(ep.id); fakeProvider(); await step();
  const before = getEpisodePipeline(ep.id)!.shotCheckpoints.map((node) => ({ id: node.id, jobId: node.activeJobId })).sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(before.length, 2); assert.ok(before.every((node) => node.jobId));
  const source = `
    import assert from 'node:assert/strict';
    const {get,db}=await import(${JSON.stringify(new URL("../db.ts", import.meta.url).href)});
    const {tickEpisodePipelines,getEpisodePipeline,getPipelineExecutionSnapshot}=await import(${JSON.stringify(new URL("./episode-pipeline.ts", import.meta.url).href)});
    globalThis.fetch=async(url,init)=>{
      assert.equal(init?.method??'GET','GET','restart must only poll original jobs');
      const id=new URL(String(url)).pathname.split('/').at(-1);
      const job=get('SELECT * FROM jobs WHERE id=?',id);
      assert.ok(job,'must use persisted original ID');
      return new Response(JSON.stringify({ok:true,job:{...job,output:job.output_json?JSON.parse(job.output_json):undefined}}),{headers:{'content-type':'application/json'}});
    };
    await tickEpisodePipelines('http://fixture.local');
    for(let n=0;n<500&&getPipelineExecutionSnapshot().lanes.some(x=>x.active);n++) await new Promise(r=>setTimeout(r,5));
    assert.ok(getPipelineExecutionSnapshot().lanes.every(x=>!x.active));
    const checkpoints=getEpisodePipeline(${JSON.stringify(ep.id)}).shotCheckpoints.map(x=>({id:x.id,jobId:x.activeJobId})).sort((a,b)=>a.id.localeCompare(b.id));
    process.stdout.write(JSON.stringify(checkpoints));db.close();
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", source], {
    env: { ...process.env, KERNEL_DATA_DIR: dir }, timeout: 15_000, maxBuffer: 128 * 1024,
  });
  assert.deepEqual(JSON.parse(stdout), before);
  assert.equal(all("SELECT j.id FROM jobs j JOIN shots s ON s.id=j.target_id WHERE s.episode_id=? AND j.capability='video'", ep.id).length, 2);
});

test("destructive reset and new assembly inspect every child job, cancel only private queued work and retain shared assets", async () => {
  const drama = createDrama({ title: "replace all checkpoint jobs" }), ep = episode(drama.id);
  const shots = [shot(ep.id, "SH001", prompt), shot(ep.id, "SH002", prompt)];
  for (const s of shots) selectAsset(s.id, asset(drama.id, s.id, "image").id);
  begin(ep.id); fakeProvider(); await step(); pauseEpisodePipeline(ep.id);
  const before = getEpisodePipeline(ep.id)!;
  const queuedId = before.shotCheckpoints.find((node) => node.shotId === shots[0].id)!.activeJobId!;
  const runningId = before.shotCheckpoints.find((node) => node.shotId === shots[1].id)!.activeJobId!;
  run("UPDATE jobs SET status='running' WHERE id=?", runningId);
  for (const s of shots) selectAsset(s.id, asset(drama.id, s.id, "video").id);
  assert.throws(() => resetEpisodePipeline(ep.id, "current-shots"), /仍在执行或已提交/);
  assert.throws(() => startAssemblyAutomation(ep.id), /仍在执行或已提交/);
  assert.equal(get<{ status: string }>("SELECT status FROM jobs WHERE id=?", queuedId)?.status, "queued", "validation failure cannot partly cancel other jobs");
  assert.equal(getEpisodePipeline(ep.id)?.runId, before.runId);
  const item = createAssetItem({ dramaId: drama.id, kind: "location", entityCode: "SHARED", entityName: "公用场景", itemType: "location-master", title: "公用场景" });
  const shared = insertJob(drama.id, item.id, "image", "asset-item");
  run("UPDATE episode_pipelines SET active_job_id=? WHERE episode_id=?", shared, ep.id);
  run("UPDATE jobs SET status='succeeded' WHERE id=?", runningId);
  const reset = resetEpisodePipeline(ep.id, "current-shots")!;
  assert.notEqual(reset.runId, before.runId, "only explicit reset creates another run");
  assert.equal(get<{ status: string }>("SELECT status FROM jobs WHERE id=?", queuedId)?.status, "cancelled");
  assert.equal(get<{ status: string }>("SELECT status FROM jobs WHERE id=?", shared)?.status, "queued", "shared asset work isn't cancelled by one episode reset");
});

test("ordinary start and assembly resume keep the same run and checkpoints; completed start is idempotent", async () => {
  const drama = createDrama({ title: "start is not implicit reset" }), ep = episode(drama.id);
  const s = shot(ep.id, "SH001", prompt); selectAsset(s.id, asset(drama.id, s.id, "image").id);
  begin(ep.id); fakeProvider(); await step(); pauseEpisodePipeline(ep.id);
  const before = getEpisodePipeline(ep.id)!;
  const started = startEpisodePipeline(ep.id, { resplitPolicy: "continue" })!;
  assert.equal(started.runId, before.runId);
  assert.equal(started.shotCheckpoints[0].id, before.shotCheckpoints[0].id);
  assert.equal(started.shotCheckpoints[0].activeJobId, before.shotCheckpoints[0].activeJobId);
  pauseEpisodePipeline(ep.id);
  assert.throws(() => startEpisodePipeline(ep.id, { resplitPolicy: "rebuild" }), /明确的重置入口/);
  run("UPDATE episode_pipelines SET status='paused',stage='render-master',config_json=?,state_json=? WHERE episode_id=?",
    toJson({ ...before.config, runScope: "assembly" }), toJson({ masterRenderId: "original-render", assemblyId: "original-edl" }), ep.id);
  const assembly = resumeEpisodePipeline(ep.id)!;
  assert.equal(assembly.runId, before.runId); assert.equal(assembly.stage, "render-master");
  assert.equal(JSON.parse(get<{ state_json: string }>("SELECT state_json FROM episode_pipelines WHERE episode_id=?", ep.id)!.state_json).masterRenderId, "original-render");
  run("UPDATE episode_pipelines SET status='completed',stage='completed' WHERE episode_id=?", ep.id);
  assert.equal(startEpisodePipeline(ep.id)?.runId, before.runId);
  assert.equal(startEpisodePipeline(ep.id)?.status, "completed");
});

test("child queued text and image jobs adopt new routes once, keeping their original snapshots and run", async () => {
  const drama = createDrama({ title: "child route refresh", enginePreferences: { automationMode: "codex" } });
  const ep = episode(drama.id), imageShot = shot(ep.id, "SH001"), textShot = shot(ep.id, "SH002");
  recordAssetCoverageBasis(imageShot.id, "test:confirmed-empty-scene-inventory");
  selectAsset(textShot.id, asset(drama.id, textShot.id, "image").id);
  begin(ep.id); const calls = fakeProvider(); await step(); pauseEpisodePipeline(ep.id);
  const before = getEpisodePipeline(ep.id)!;
  const snapshots = before.shotCheckpoints.map((child) => ({ child, job: get<{
    id: string; status: string; profile_snapshot_json: string; input_json: string;
  }>("SELECT * FROM jobs WHERE id=?", child.activeJobId)! }));
  assert.equal(snapshots.length, 2); assert.ok(snapshots.every((entry) => entry.job?.status === "queued"));
  upsertProfile({ ...getProfile("text-codex-local")!, id: "text-codex-child-route" });
  upsertProfile({ ...getProfile("image-codex-local")!, id: "image-codex-child-route" });
  const options = { textProfileId: "text-codex-child-route", imageProfileId: "image-codex-child-route" };
  const resumed = resumeEpisodePipeline(ep.id, options)!;
  assert.equal(resumed.runId, before.runId);
  assert.ok(resumed.shotCheckpoints.every((child) => child.activeJobId === null));
  for (const { job } of snapshots) {
    const archived = get<typeof job & { error_json: string }>("SELECT * FROM jobs WHERE id=?", job.id)!;
    assert.equal(archived.status, "cancelled"); assert.equal(JSON.parse(archived.error_json).code, "PIPELINE_ROUTE_SUPERSEDED");
    assert.equal(archived.profile_snapshot_json, job.profile_snapshot_json); assert.equal(archived.input_json, job.input_json);
  }
  await step();
  const replaced = getEpisodePipeline(ep.id)!;
  for (const child of replaced.shotCheckpoints) {
    const active = get<{ profile_id: string; capability: "text" | "image" }>("SELECT * FROM jobs WHERE id=?", child.activeJobId)!;
    assert.equal(active.profile_id, options[`${active.capability}ProfileId`]);
  }
  pauseEpisodePipeline(ep.id); resumeEpisodePipeline(ep.id, options); await step();
  const pointers = (nodes: typeof replaced.shotCheckpoints) => nodes.map((child) => ({ shotId: child.shotId, jobId: child.activeJobId }))
    .sort((a, b) => a.shotId.localeCompare(b.shotId));
  assert.deepEqual(pointers(getEpisodePipeline(ep.id)!.shotCheckpoints), pointers(replaced.shotCheckpoints));
  assert.equal(calls.filter((call) => call.path === `/api/shots/${imageShot.id}/generate`).length, 2);
  assert.equal(calls.filter((call) => call.path === `/api/shots/${textShot.id}/write-prompt/codex`).length, 2);
  assert.equal(calls.filter((call) => call.body.capability === "video").length, 0);
});

test("child route switch preserves started, submitted, recovered and manually cancelled image jobs", async () => {
  const drama = createDrama({ title: "immutable child routes", enginePreferences: { automationMode: "codex" } }), ep = episode(drama.id);
  const cases = ["running", "retried", "remote", "succeeded", "cancelled"] as const;
  for (let n = 0; n < cases.length; n++)
    recordAssetCoverageBasis(shot(ep.id, `SH00${n + 1}`).id, "test:confirmed-empty-scene-inventory");
  begin(ep.id); const calls = fakeProvider(); await step(); await step(); pauseEpisodePipeline(ep.id);
  const before = getEpisodePipeline(ep.id)!;
  for (let n = 0; n < cases.length; n++) {
    const child = before.shotCheckpoints[n], kind = cases[n];
    assert.ok(child.activeJobId);
    run("UPDATE jobs SET status=?,attempt=?,remote_task_id=? WHERE id=?",
      kind === "retried" || kind === "remote" ? "queued" : kind, kind === "retried" ? 1 : 0,
      kind === "remote" ? "immutable-provider-receipt" : null, child.activeJobId);
  }
  const original = before.shotCheckpoints.map((child) => get("SELECT * FROM jobs WHERE id=?", child.activeJobId));
  upsertProfile({ ...getProfile("image-codex-local")!, id: "image-codex-keep-started" });
  const resumed = resumeEpisodePipeline(ep.id, { imageProfileId: "image-codex-keep-started" })!;
  const pointers = (nodes: typeof before.shotCheckpoints) => nodes.map((child) => ({ shotId: child.shotId, jobId: child.activeJobId }))
    .sort((a, b) => a.shotId.localeCompare(b.shotId));
  assert.deepEqual(pointers(resumed.shotCheckpoints), pointers(before.shotCheckpoints));
  assert.deepEqual(before.shotCheckpoints.map((child) => get("SELECT * FROM jobs WHERE id=?", child.activeJobId)), original);
  assert.equal(calls.filter((call) => call.path.endsWith("/generate")).length, cases.length, "resume itself cannot submit replacements for any started/cancelled task");
});

test("explicit from-script reset is the rebuild entry point and preserves archived media", async () => {
  const drama = createDrama({ title: "UI explicit rebuild" }), ep = episode(drama.id), s = shot(ep.id, "SH001", prompt);
  const saved = asset(drama.id, s.id, "image"); selectAsset(s.id, saved.id); begin(ep.id);
  pauseEpisodePipeline(ep.id); const before = getEpisodePipeline(ep.id)!;
  assert.throws(() => startEpisodePipeline(ep.id, { resplitPolicy: "rebuild" }), /明确的重置入口/);
  const reset = resetEpisodePipeline(ep.id, "from-script", {}, "UI confirmed rebuild")!;
  assert.notEqual(reset.runId, before.runId);
  assert.equal(reset.stage, "resplit");
  assert.equal(reset.config.resplitPolicy, "rebuild");
  assert.equal(all("SELECT id FROM shots WHERE episode_id=?", ep.id).length, 1, "old shots stay intact until the replacement plan is ready to apply");
  assert.ok(get("SELECT id FROM episode_pipeline_archives WHERE episode_id=? AND run_id=? AND reset_mode='from-script'", ep.id, before.runId));
  assert.ok(get("SELECT id FROM assets WHERE id=?", saved.id), "rebuild archives media instead of deleting files/assets");
});

test("withdrawing a selected upload holds only that shot; reselection automatically hands back without a new budget or submit", async () => {
  const d = createDrama({ title: "人工介入后自动接管" }), ep = episode(d.id);
  const held = shot(ep.id, "SH001", prompt), independent = shot(ep.id, "SH002", prompt);
  const original = asset(d.id, held.id, "video"); selectAsset(held.id, original.id);
  selectAsset(independent.id, asset(d.id, independent.id, "image").id);
  begin(ep.id); const calls = fakeProvider(); await step();
  const parent = getEpisodePipeline(ep.id)!;
  const node = get<any>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", held.id)!;
  const marker = { original: 2 };
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson({ retryAttempts: marker,
    keyframeRounds: { [held.id]: [{ id: "paid-original-round", generations: ["paid-1", "paid-2"] }] } }), node.id);
  const removed = removeExternalUploadedVideo(held.id, original.id);
  assert.equal(removed.shotHeld, true); assert.equal(removed.pipelinePaused, false);
  assert.equal(getEpisodePipeline(ep.id)!.status, "running");
  const submits = calls.filter(c => c.path.endsWith("/generate")).length;
  for (let n = 0; n < 3; n++) await step();
  assert.equal(calls.filter(c => c.path.endsWith("/generate")).length, submits);
  assert.equal(getEpisodePipeline(ep.id)!.shotCheckpoints.find(c => c.shotId === held.id)!.status, "paused");
  assert.equal(getEpisodePipeline(ep.id)!.shotCheckpoints.find(c => c.shotId === independent.id)!.activeJobId,
    parent.shotCheckpoints.find(c => c.shotId === independent.id)!.activeJobId);
  const replacement = asset(d.id, held.id, "video");
  const response = await api.request(`/shots/${held.id}/assets/${replacement.id}/select`, { method: "POST",
    headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(response.status, 200); await step();
  const result = get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", node.id)!;
  assert.equal(result.status, "completed"); assert.equal(result.run_id, parent.runId);
  assert.equal(JSON.parse(result.state_json).manualShotHold, undefined);
  assert.deepEqual(JSON.parse(result.state_json).retryAttempts, marker);
  assert.equal(JSON.parse(result.state_json).keyframeRounds[held.id][0].id, "paid-original-round");
  assert.equal(calls.filter(c => c.path.endsWith("/generate")).length, submits);
  assert.ok(all<any>("SELECT detail_json FROM automation_runtime_events WHERE run_id=?", parent.runId)
    .some(e => JSON.parse(e.detail_json).action === "manual-result-handoff"));
});

test("an attention aggregate cannot strand an already running independent child or a newly added shot", async () => {
  const d = createDrama({ title: "新增分支仍自动生产" }), ep = episode(d.id), s = shot(ep.id, "SH001", prompt);
  selectAsset(s.id, asset(d.id, s.id, "image").id);
  begin(ep.id); const calls = fakeProvider(); await step();
  const existing = getEpisodePipeline(ep.id)!.shotCheckpoints[0], runId = getEpisodePipeline(ep.id)!.runId;
  run("UPDATE episode_pipelines SET status='attention' WHERE episode_id=?", ep.id);
  await step(); assert.equal(getEpisodePipeline(ep.id)!.status, "running");
  assert.equal(getEpisodePipeline(ep.id)!.shotCheckpoints[0].activeJobId, existing.activeJobId);
  run("UPDATE episode_shot_pipelines SET status='attention',error_json=? WHERE id=?", toJson({ code: "ORIGINAL_BLOCK", message: "未决定" }), existing.id);
  const preserved = get("SELECT * FROM episode_shot_pipelines WHERE id=?", existing.id);
  run("UPDATE episode_pipelines SET status='attention' WHERE episode_id=?", ep.id);
  const newBranch = shot(ep.id, "SH002", prompt); selectAsset(newBranch.id, asset(d.id, newBranch.id, "image").id);
  await step();
  assert.equal(getEpisodePipeline(ep.id)!.status, "running");
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", existing.id), preserved);
  assert.equal(getEpisodePipeline(ep.id)!.runId, runId);
  assert.equal(calls.filter(c => c.path === `/api/shots/${newBranch.id}/generate`).length, 1);
  for (let n = 0; n < 3; n++) await step();
  assert.equal(calls.filter(c => c.path === `/api/shots/${newBranch.id}/generate`).length, 1);
});

test("all delivered child results wake the original assembly tail; deliberate pause/cancel and single-shot fence remain authoritative", async () => {
  const d = createDrama({ title: "成片接续" }), ep = episode(d.id), s = shot(ep.id, "SH001", prompt);
  selectAsset(s.id, asset(d.id, s.id, "image").id);
  begin(ep.id); fakeProvider(); await step();
  const runId = getEpisodePipeline(ep.id)!.runId;
  selectAsset(s.id, asset(d.id, s.id, "video").id);
  run("UPDATE episode_shot_pipelines SET status='completed',stage='create-assembly',active_job_id=NULL WHERE episode_id=?", ep.id);
  for (const status of ["paused", "cancelled"]) {
    run("UPDATE episode_pipelines SET status=? WHERE episode_id=?", status, ep.id);
    reconcileAutomaticShotContinuations(ep.id);
    assert.equal(getEpisodePipeline(ep.id)!.status, status);
  }
  run("UPDATE episode_pipelines SET status='attention' WHERE episode_id=?", ep.id);
  reconcileAutomaticShotContinuations(ep.id);
  assert.equal(getEpisodePipeline(ep.id)!.status, "running"); assert.equal(getEpisodePipeline(ep.id)!.runId, runId);
  const extra = shot(ep.id, "SH002", prompt); selectAsset(extra.id, asset(d.id, extra.id, "image").id);
  run("UPDATE episode_pipelines SET status='attention',state_json=? WHERE episode_id=?",
    toJson({ shotSchedulerVersion: 1, shotResumeFence: { runId, allowedCheckpointIds: [] } }), ep.id);
  reconcileAutomaticShotContinuations(ep.id); assert.equal(getEpisodePipeline(ep.id)!.status, "attention");
});

for (const parentStatus of ["running", "attention"]) test(`returned original text receipt reconnects its exact child under ${parentStatus}, keeping budgets and validating normally`, async () => {
  const d = createDrama({ title: "文字结果回交" }), ep = episode(d.id), s = shot(ep.id, "SH001");
  selectAsset(s.id, asset(d.id, s.id, "image").id);
  begin(ep.id); const calls = fakeProvider(); await step();
  const original = getEpisodePipeline(ep.id)!.shotCheckpoints[0]; assert.equal(original.stage, "write-video-prompts");
  assert.ok(original.activeJobId);
  const jobId = original.activeJobId;
  const input = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", jobId)!.input_json);
  input.options = { ...input.options, pipelineOwner: { pipelineId: getEpisodePipeline(ep.id)!.id,
    runId: getEpisodePipeline(ep.id)!.runId, shotNodeId: original.id } };
  run("UPDATE jobs SET input_json=?,status='failed',finished_at=? WHERE id=?", toJson(input), new Date().toISOString(), jobId);
  await step(); await step();
  const blocked = get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", original.id)!;
  assert.equal(blocked.status, "attention");
  const state = JSON.parse(blocked.state_json); assert.equal(state.blockedJobReceipt.jobId, jobId);
  run("UPDATE episode_pipelines SET status=? WHERE episode_id=?", parentStatus, ep.id);
  const raw = get("SELECT * FROM episode_shot_pipelines WHERE id=?", original.id);
  reconcileAutomaticShotContinuations(ep.id);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", original.id), raw, "same failed receipt is not a new repair");
  run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=? WHERE id=?", toJson({ kind: "text", text: toJson({ prompt }) }), new Date().toISOString(), jobId);
  const requests = calls.length;
  reconcileAutomaticShotContinuations(ep.id);
  const resumed = get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", original.id)!;
  assert.equal(resumed.status, "running"); assert.equal(resumed.active_job_id, jobId); assert.equal(resumed.run_id, blocked.run_id);
  assert.deepEqual(JSON.parse(resumed.state_json).retryAttempts, state.retryAttempts);
  assert.equal(calls.length, requests, "handoff itself cannot invoke a supplier or approve a prompt");
  await step();
  assert.ok(calls.some(c => c.path === `/api/shots/${s.id}/write-prompt/codex/${jobId}`), "normal original-result validation resumes");
  assert.equal(all("SELECT id FROM jobs WHERE target_id=? AND capability='text'", s.id).length, 1);
});
