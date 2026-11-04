import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, afterEach, test } from "node:test";

// Run with scripts/test-runtime-isolation.mjs: both business DB and machine
// resource ledger must be private before importing any backend module.
assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Explicit test-runtime-isolation preload required");
const tempRoot = realpathSync(tmpdir()), directory = mkdtempSync(join(tempRoot, "starforge-manual-qc-boundary-"));
Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory,
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
const { db, get, run, newId, nowIso, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, updateShot, selectAsset, selectedAssets } = await import("../domain.ts");
const { addRejection } = await import("../assets/asset-items.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { createJob, getJobExecution } = await import("../engine/runner.ts");
const { manualKeyframeRequestSignature } = await import("./manual-keyframe-request.ts");
const { getKeyframeImageQc, keyframeContinuitySignature, runKeyframeImageQc } = await import("../shots/keyframe-image-qc.ts");
const { startEpisodePipeline, getEpisodePipeline, getPipelineExecutionSnapshot, tickEpisodePipelines,
  keyframeInputSignature, manualKeyframeContinuationContext, reconcileAutomaticShotContinuations } = await import("./episode-pipeline.ts");
const { api } = await import("../api.ts");
const adapter = getAdapter("codex-agent")!, originalAdapterRun = adapter.run, originalFetch = globalThis.fetch;

afterEach(() => { adapter.run = originalAdapterRun; globalThis.fetch = originalFetch; run("UPDATE episode_pipelines SET status='paused'"); });
after(() => {
  db.close();
  assert.equal(dirname(directory), tempRoot); assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-manual-qc-boundary-"));
  rmSync(directory, { recursive: true, force: true });
});

type Mode = "end-to-end" | "keyframe-gated";
function fixture(mode: Mode = "end-to-end") {
  upsertProfile({ id: "text-codex-local", label: "Private actual QC adapter", capability: "text", adapter: "codex-agent", config: {} });
  const drama = createDrama({ title: "人工候选接续边界", enginePreferences: { automationMode: "codex",
    "kernel.engine.pipeline.image-attempt-limit": "4" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "空房" });
  const panels = ["左上", "右上", "左下", "右下"].map((position, i) => ({ position,
    role: ["First", "过渡1", "过渡2", "Last"][i]!, description: "无人空房，镜头逐渐靠近关闭的窗。" }));
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "空房", prompt: "无人空房，镜头逐渐靠近窗户。",
    keyframePrompt: "原四宫格机位，窗户保持关闭。", keyframePanels: panels,
    specJson: toJson({ firstFrame: "无人空房，窗户关闭。", lastFrame: "窗户保持关闭，机位靠近。" }) });
  const parent = startEpisodePipeline(episode.id, { executionMode: mode, runScope: "production", autoReviewEnabled: true,
    textProfileId: "text-codex-local", imageProfileId: "image-codex-local" })!;
  run("UPDATE episode_pipelines SET stage='generate-keyframes',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), parent.id);
  getEpisodePipeline(episode.id, true);
  const childId = newId("spipe"), at = nowIso(), originalSignature = keyframeInputSignature(getShot(shot.id)!);
  const path = join(directory, newId("candidate") + ".png");
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
  function candidate(jobId?: string) {
    const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path,
      width: 768, height: 1024, bytes: 1, sha256: newId("sha") });
    if (jobId) run("UPDATE assets SET job_id=? WHERE id=?", jobId, asset.id);
    return { ...asset, jobId: jobId ?? asset.jobId };
  }
  const generations = Array.from({ length: 4 }, () => {
    const jobId = newId("job"), asset = candidate();
    run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,output_json,created_at,finished_at)
      VALUES(?,?,'image','image-codex-local','{}','shot',?,?,'succeeded',?,?,?)`, jobId, drama.id, shot.id,
    toJson({ prompt: "原轮候选", options: { taskRole: "keyframe-image", keyframeSourceSignature: originalSignature,
      pipelineOwner: { pipelineId: parent.id, runId: parent.runId, shotNodeId: childId } } }), toJson({ assetId: asset.id }), at, at);
    run("UPDATE assets SET job_id=? WHERE id=?", jobId, asset.id);
    return { jobId, inputSignature: originalSignature, assetId: asset.id, qc: "failed" as const };
  });
  const round = { id: newId("kround"), startedAt: at, replanBaseline: 0, imageLimit: 4, replanLimit: 4, generations };
  const state = { keyframeRounds: { [shot.id]: [round] }, keyframeRemediationAttempts: { [shot.id]: { attempts: 4 } },
    keyframeBlocks: { [shot.id]: { shotId: shot.id, shotCode: shot.code, reason: "原四张质检均未通过", category: "状态演化",
      inputSignature: originalSignature, candidateAssetId: generations.at(-1)!.assetId, blockedAt: at } },
    keyframeHardFailure: { shotId: shot.id, category: "状态演化", consecutive: 4, remediationSignature: originalSignature },
    retryAttempts: { preserved: { stage: "generate-keyframes", targetId: shot.id, attempts: 4 } } };
  const error = toJson({ code: "KEYFRAME_IMAGE_ROUND_EXHAUSTED", message: "原轮4/4耗尽，等待人工" });
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,
    active_job_id,progress,message,error_json,created_at,updated_at)
    VALUES(?,?,?,?,?,'attention','generate-keyframes',?,?,NULL,50,'原轮已耗尽',?,?,?)`, childId, parent.id, shot.id,
  episode.id, parent.runId, toJson(parent.config), toJson(state), error, at, at);
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',error_json=? WHERE id=?", error, parent.id);
  updateShot(shot.id, { keyframePrompt: "人工修改四宫格机位，空房窗户始终关闭，逐格靠近。" });
  const context = manualKeyframeContinuationContext(shot.id);
  assert(context, "A real exhausted checkpoint must authorize the explicit manual candidate receipt");
  const made = createJob({ capability: "image", targetType: "shot", targetId: shot.id, profileId: "image-codex-local",
    manualKeyframeContinuation: context,
    request: { prompt: getShot(shot.id)!.keyframePrompt, options: { taskRole: "keyframe-image",
      keyframeSourceSignature: context.sourceSignature } } });
  assert(made.ok, made.ok ? undefined : made.error.message);
  const manual = candidate(made.job.id);
  run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=?,progress=1 WHERE id=?",
    toJson({ kind: "file", path, assetId: manual.id }), nowIso(), made.job.id);
  const row = () => get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", childId)!;
  const parentRow = () => get<any>("SELECT * FROM episode_pipelines WHERE id=?", parent.id)!;
  const changeState = (change: (value: any) => void) => { const value = JSON.parse(row().state_json); change(value);
    run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(value), childId); };
  const images = () => get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_type='shot' AND target_id=? AND capability='image'", shot.id)!.n;
  const jobs = () => get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_type='shot' AND target_id=?", shot.id)!.n;
  const keptRound = () => {
    const current = JSON.parse(row().state_json);
    assert.equal(current.keyframeRounds[shot.id].length, 1, "Manual QC cannot replenish an exhausted automatic image round");
    assert.deepEqual(current.keyframeRounds[shot.id][0], round, "The four original paid generations and their QC results must survive");
    assert.equal(current.keyframeRemediationAttempts[shot.id].attempts, 4);
  };
  return { drama, episode, shot, parent, childId, context, manual, jobId: made.job.id, round,
    row, parentRow, changeState, candidate, images, jobs, keptRound };
}
type Fixture = ReturnType<typeof fixture>;
for (const result of ["passed", "warning", "failed", "stale", "changed-generation", "paused-parent", "other-issue"] as const)
test(`原关键帧重新质检回执衔接：${result}`, () => {
  const f = fixture("keyframe-gated"), old = new Date(Date.now() - 60000).toISOString(), now = nowIso();
  const key = `generate-keyframes:${f.shot.id}:blocked`, code = "KEYFRAME_QC_REFERENCE_PREPARATION_FAILED";
  const issue = { key, runId: f.parent.runId, inputVersion: "original", code, message: "FFmpeg 出错", category: "decision", action: "request-decision",
    status: "needs_decision", attempts: { technical: 0, content: 2, paid: 0 }, firstSeenAt: old, updatedAt: old };
  const state = { activeAction: "keyframe-image", activeTargetId: f.shot.id, activeRecoveryKey: key, blockedInputSignature: "original",
    recoveryIssues: { [key]: issue, ...(result === "other-issue" ? { other: { ...issue, key: "other", code: "OTHER" } } : {}) } };
  const error = toJson({ code, message: "旧 FFmpeg 路径不存在" });
  run("UPDATE episode_shot_pipelines SET state_json=?,active_job_id=?,error_json=?,updated_at=? WHERE id=?", toJson(state), f.jobId, error, old, f.childId);
  run("UPDATE episode_pipelines SET status=?,error_json=? WHERE id=?", result === "paused-parent" ? "paused" : "attention", error, f.parent.id);
  if (result === "changed-generation") updateShot(f.shot.id, { keyframePrompt: "用户后来重新修改的关键帧描述" });
  const status = result === "failed" ? "failed" : result === "warning" ? "warning" : "passed";
  const signature = result === "stale" ? "old-input" : keyframeContinuitySignature(f.shot.id, f.manual.id);
  run(`INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at,finished_at)
    VALUES(?,?,?,?,'[]','text-codex-local',?,?,?)`, f.manual.id, f.shot.id, status,
    toJson({ version: "keyframe-image-qc-v3", overall: status === "failed" ? "fail" : "pass", continuitySignature: signature, findings: [] }), now, now, now);
  const jobs = f.jobs(); reconcileAutomaticShotContinuations(f.episode.id);
  const row = f.row(), shouldResume = ["passed", "warning", "failed"].includes(result);
  assert.equal(row.status, shouldResume ? "running" : "attention"); assert.equal(row.active_job_id, f.jobId);
  assert.equal(f.jobs(), jobs); assert.deepEqual(JSON.parse(row.state_json).recoveryIssues[key].attempts, issue.attempts);
  if (shouldResume) assert.equal(JSON.parse(row.state_json).recoveryIssues[key].resolutionEvidence, "original-review-received");
});
for (const result of ["passed", "warning", "failed", "stale", "parent-paused"] as const)
test(`新优选候选结清旧质检异常但保留整集确认：${result}`, () => {
  const f = fixture("keyframe-gated"), old = new Date(Date.now() - 60000).toISOString(), now = nowIso();
  const key = `generate-keyframes:${f.shot.id}:blocked`, code = "KEYFRAME_QC_REFERENCE_PREPARATION_FAILED";
  const issue = { key, runId: f.parent.runId, inputVersion: "original", code, message: "旧 FFmpeg 错误", category: "decision", action: "request-decision",
    status: "needs_decision", attempts: { technical: 0, content: 2, paid: 0 }, firstSeenAt: old, updatedAt: old };
  run("UPDATE episode_shot_pipelines SET status='paused',stage='keyframe-review',active_job_id=NULL,state_json=?,error_json=NULL WHERE id=?",
    toJson({ recoveryIssues: { [key]: issue }, activeRecoveryKey: key }), f.childId);
  const aggregateKey = `${f.shot.id}:${key}`;
  run("UPDATE episode_pipelines SET status=?,state_json=? WHERE id=?", result === "parent-paused" ? "paused" : "attention",
    toJson({ shotSchedulerVersion: 1, recoveryIssues: { [aggregateKey]: issue } }), f.parent.id);
  assert.ok(selectAsset(f.shot.id, f.manual.id));
  const status = result === "failed" ? "failed" : result === "warning" ? "warning" : "passed";
  const signature = result === "stale" ? "old-input" : keyframeContinuitySignature(f.shot.id, f.manual.id);
  run(`INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at,finished_at)
    VALUES(?,?,?,?,'[]','text-codex-local',?,?,?)`, f.manual.id, f.shot.id, status,
    toJson({ version: "keyframe-image-qc-v3", overall: status === "failed" ? "fail" : "pass", continuitySignature: signature, findings: [] }), now, now, now);
  const jobs = f.jobs(); reconcileAutomaticShotContinuations(f.episode.id);
  const child = f.row(), shouldResolve = ["passed", "warning"].includes(result);
  assert.equal(child.status, "paused"); assert.equal(child.stage, "keyframe-review"); assert.equal(child.active_job_id, null);
  assert.equal(JSON.parse(child.state_json).recoveryIssues[key].status, shouldResolve ? "resolved" : "needs_decision");
  assert.equal(JSON.parse(f.parentRow().state_json).recoveryIssues[aggregateKey].status, shouldResolve ? "resolved" : "needs_decision");
  assert.equal(f.jobs(), jobs); assert.equal(selectedAssets(f.shot.id, "image")!.id, f.manual.id);
});
function routePrivateBackend() {
  let generationCalls = 0;
  globalThis.fetch = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "http://manual-qc-boundary.invalid", "No request may leave the private actual API");
    if (/\/generate(?:$|\?)/u.test(url.pathname)) { generationCalls++; assert.fail("An exhausted round may review its manual image, never generate another automatically"); }
    return api.request(url.pathname.replace(/^\/api(?=\/)/u, "") + url.search, options);
  };
  return () => generationCalls;
}
function qcAnswer(failed = false) {
  const finding = { ruleId: "STORY_STATE", applicability: "applicable", condition: "四格窗户应保持关闭", severity: "error",
    message: "窗户错误打开", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "末格窗户明显打开" }],
    expected: "窗户始终关闭", repair: { action: "rewrite-prompt", instruction: "保持四格窗户关闭" } };
  return { overall: failed ? "fail" : "pass", score: failed ? 40 : 99, summary: failed ? "窗户状态错误" : "四格状态成立",
    hardIssues: failed ? [finding.message] : [], warnings: [], feedback: failed ? finding.repair.instruction : "",
    findings: failed ? [finding] : [], propStates: [] };
}
function model(options: { failed?: boolean; wait?: Promise<void> } = {}) {
  let calls = 0;
  adapter.run = async (_ctx, request) => {
    assert.equal(request.options?.taskRole, "keyframe-image-qc", "Only the exact manual candidate QC is authorized");
    calls++; if (options.wait) await options.wait;
    return { ok: true, output: { kind: "text", text: toJson(qcAnswer(options.failed)) } };
  };
  return () => calls;
}
async function until(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 6000;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert(predicate(), label);
}
async function tick(wait = true) {
  await tickEpisodePipelines("http://manual-qc-boundary.invalid");
  if (wait) await until(() => getPipelineExecutionSnapshot().lanes.every(lane => !lane.active), "Private pipeline lanes must settle");
}
type Boundary = "parent-paused" | "parent-cancelled" | "new-run" | "child-paused" | "child-cancelled"
  | "manual-hold" | "candidate-rejected" | "new-preferred" | "input-drift" | "scope-fence" | "manual-revoked";
function change(f: Fixture, boundary: Boundary) {
  if (boundary === "parent-paused" || boundary === "parent-cancelled")
    run("UPDATE episode_pipelines SET status=? WHERE id=?", boundary.slice(7), f.parent.id);
  if (boundary === "child-paused" || boundary === "child-cancelled")
    run("UPDATE episode_shot_pipelines SET status=? WHERE id=?", boundary.slice(6), f.childId);
  if (boundary === "new-run") {
    const nextRun = newId("run");
    run("UPDATE episode_pipelines SET run_id=? WHERE id=?", nextRun, f.parent.id);
    run("UPDATE episode_shot_pipelines SET run_id=? WHERE id=?", nextRun, f.childId);
  }
  if (boundary === "manual-hold") f.changeState(state => { state.manualShotHold = { kind: "image", assetId: f.manual.id, reason: "用户明确停点" }; });
  if (boundary === "candidate-rejected") assert(addRejection({ targetType: "shot", targetId: f.shot.id, assetId: f.manual.id, reason: "用户否决此图" }).ok);
  if (boundary === "new-preferred") assert(selectAsset(f.shot.id, f.candidate().id));
  if (boundary === "input-drift") updateShot(f.shot.id, { prompt: "用户已改成另一处确认画面，旧候选不能自动续接。" });
  if (boundary === "scope-fence") run("UPDATE episode_pipelines SET state_json=? WHERE id=?",
    toJson({ shotSchedulerVersion: 1, shotResumeFence: { runId: f.parent.runId, allowedCheckpointIds: ["other-checkpoint"] } }), f.parent.id);
  if (boundary === "manual-revoked") {
    const signature = keyframeContinuitySignature(f.shot.id, f.manual.id)!;
    run(`INSERT OR IGNORE INTO keyframe_image_qc(asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at)
      VALUES(?,?,'failed',?,'[]','text-codex-local',?,?)`, f.manual.id, f.shot.id,
    toJson({ version: "keyframe-image-qc-v3", reviewContractVersion: "production-review-v1", overall: "fail", findings: [], continuitySignature: signature }), nowIso(), nowIso());
    run(`INSERT INTO keyframe_manual_reviews(id,asset_id,shot_id,decision,reason,actor,continuity_signature,qc_snapshot_json,created_at)
      VALUES(?,?,?,'revoke','人工采纳已撤销','local-user',?,'{}',?)`, newId("kmr"), f.manual.id, f.shot.id, signature, nowIso());
  }
}

for (const boundary of ["parent-paused", "parent-cancelled", "new-run", "child-paused", "child-cancelled", "manual-hold",
  "candidate-rejected", "new-preferred", "input-drift", "scope-fence", "manual-revoked"] as const)
test(`人工成功图不能越过已存在的真实边界：${boundary}`, async () => {
  const f = fixture(), draws = routePrivateBackend(), calls = model(); change(f, boundary);
  const selected = selectedAssets(f.shot.id, "image")?.id, images = f.images(), count = f.jobs();
  for (let round = 0; round < 3; round++) await tick();
  assert.equal(calls(), 0, "Invalid continuation must not submit visual QC");
  assert.equal(selectedAssets(f.shot.id, "image")?.id, selected, "Keep the user's current selection");
  assert.notEqual(f.row().status, "running", "Do not resurrect the blocked checkpoint");
  assert.equal(f.images(), images); assert.equal(f.jobs(), count); assert.equal(draws(), 0); f.keptRound();
});

for (const boundary of ["parent-paused", "parent-cancelled", "new-run", "manual-hold", "candidate-rejected", "new-preferred", "input-drift"] as const)
test(`QC已提交期间发生变更，晚到通过也不能抢回流程：${boundary}`, async () => {
  const f = fixture(), draws = routePrivateBackend();
  let release!: () => void; const waiting = new Promise<void>(resolve => { release = resolve; });
  const calls = model({ wait: waiting }), images = f.images();
  await tick(false);
  let protectedState: { parentStatus: string; parentRun: string; childRun: string; stage: string };
  try {
    await until(() => calls() === 1, "The actual manual candidate QC must start");
    change(f, boundary);
    protectedState = { parentStatus: f.parentRow().status, parentRun: f.parentRow().run_id,
      childRun: f.row().run_id, stage: f.row().stage };
  } finally { release(); }
  await until(() => getPipelineExecutionSnapshot().lanes.every(lane => !lane.active), "Late QC must settle without advancing stale ownership");
  assert.equal(calls(), 1); assert.notEqual(selectedAssets(f.shot.id, "image")?.id, f.manual.id);
  assert.equal(f.parentRow().run_id, protectedState!.parentRun); assert.equal(f.row().run_id, protectedState!.childRun);
  assert.equal(f.row().stage, protectedState!.stage, "No late review may advance the replaced checkpoint");
  if (boundary === "parent-paused" || boundary === "parent-cancelled") assert.equal(f.parentRow().status, protectedState!.parentStatus);
  assert.equal(f.images(), images); assert.equal(draws(), 0); f.keptRound();
});

test("历史无服务端人工回执的成功图不触发新被动恢复，不把startup/shadow旧素材当续接授权", async () => {
  const f = fixture(), draws = routePrivateBackend(), calls = model();
  const input = getJobExecution(f.jobId)!.request;
  delete input.options!.manualKeyframeContinuation;
  run("UPDATE jobs SET input_json=? WHERE id=?", toJson(input), f.jobId);
  const images = f.images();
  for (let round = 0; round < 10; round++) await tick();
  assert.equal(calls(), 0); assert.equal(draws(), 0); assert.equal(f.images(), images);
  assert.equal(f.row().status, "attention"); assert.equal(selectedAssets(f.shot.id, "image"), undefined); f.keptRound();
});

test("历史耗尽停点即使缺少原轮台账且输入签名变化，也不能靠无回执成功图唤醒", async () => {
  const f = fixture(), draws = routePrivateBackend(), calls = model();
  const request = getJobExecution(f.jobId)!.request;
  delete request.options!.manualKeyframeContinuation;
  run("UPDATE jobs SET input_json=? WHERE id=?", toJson(request), f.jobId);
  f.changeState(state => {
    delete state.keyframeRounds;
    state.blockedInputSignature = "historical-signature-before-manual-edit";
  });
  assert.equal(manualKeyframeContinuationContext(f.shot.id), undefined, "A missing ledger cannot manufacture a trusted continuation context");
  const images = f.images(), count = f.jobs();
  for (let round = 0; round < 10; round++) {
    await tick();
    assert.equal(f.parentRow().status, "attention", "Signature drift must not temporarily wake the parent");
    assert.equal(f.row().status, "attention", "Generic input-change recovery must retain the exhausted child stop");
    assert.equal(JSON.parse(f.row().error_json).code, "KEYFRAME_IMAGE_ROUND_EXHAUSTED");
    assert.equal(JSON.parse(f.row().state_json).keyframeRounds, undefined, "Do not invent a replacement image budget");
    assert.equal(calls(), 0); assert.equal(draws(), 0); assert.equal(f.images(), images); assert.equal(f.jobs(), count);
    assert.equal(getKeyframeImageQc(f.manual.id), null); assert.equal(selectedAssets(f.shot.id, "image"), undefined);
  }
});

test("人工候选真实QC未通过仍保留原4/4轮，重复tick不再画图或重新QC", async () => {
  const f = fixture(), draws = routePrivateBackend(), calls = model({ failed: true }), images = f.images(), jobs = f.jobs();
  for (let round = 0; round < 5; round++) await tick();
  assert.equal(getKeyframeImageQc(f.manual.id)?.status, "failed"); assert.equal(calls(), 1);
  assert.equal(f.row().status, "attention"); assert.equal(selectedAssets(f.shot.id, "image"), undefined);
  assert.equal(f.images(), images); assert.equal(f.jobs(), jobs); assert.equal(draws(), 0); f.keptRound();
});

test("后台重复tick与手动QC订阅共用一次真实候选审核，通过后原预算不重置", async () => {
  const f = fixture(), draws = routePrivateBackend();
  let release!: () => void; const waiting = new Promise<void>(resolve => { release = resolve; });
  const calls = model({ wait: waiting }), images = f.images();
  await tick(false);
  let second!: ReturnType<typeof runKeyframeImageQc>;
  try {
    await until(() => calls() === 1, "Manual candidate reaches the actual model adapter");
    second = runKeyframeImageQc(f.shot.id, f.manual.id, { force: true });
    await Promise.all([tick(false), tick(false)]);
    assert.equal(calls(), 1);
  } finally { release(); }
  assert.equal((await second).status, "passed");
  await until(() => getPipelineExecutionSnapshot().lanes.every(lane => !lane.active), "Shared QC must finish");
  assert.equal(calls(), 1); assert.equal(selectedAssets(f.shot.id, "image")?.id, f.manual.id);
  assert.equal(f.images(), images); assert.equal(draws(), 0); f.keptRound();
});

test("关键帧分段人工候选QC通过仍停在整集确认闸门，不提前生视频或增加图片预算", async () => {
  const f = fixture("keyframe-gated"), draws = routePrivateBackend(), calls = model(), images = f.images();
  for (let round = 0; round < 5; round++) await tick();
  assert.equal(calls(), 1); assert.equal(selectedAssets(f.shot.id, "image")?.id, f.manual.id);
  assert.equal(f.parentRow().status, "paused"); assert.equal(f.parentRow().stage, "keyframe-review");
  assert.equal(f.row().status, "paused"); assert.equal(f.row().stage, "keyframe-review");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_type='shot' AND target_id=? AND capability='video'", f.shot.id)!.n, 0);
  assert.equal(f.images(), images); assert.equal(draws(), 0); f.keptRound();
});

test("真实手动generate API绑定未保存草稿及原run：伪造options不能替换服务端回执，成功后无需resume接QC", async () => {
  const f = fixture(), draws = routePrivateBackend(), calls = model();
  // Keep the exact exhausted four-image checkpoint, but let the real API create
  // its manual job rather than reusing this fixture's server-entry convenience.
  run("DELETE FROM assets WHERE id=?", f.manual.id); run("DELETE FROM jobs WHERE id=?", f.jobId);
  assert.equal(f.images(), 4);
  const source = getShot(f.shot.id)!, submittedDraft = "未保存人工草稿：左上关闭窗户，右上靠近，左下保持原机位，右下窗户仍关闭。";
  const forged = { pipelineId: "foreign-pipeline", runId: "foreign-run", checkpointId: "foreign-checkpoint",
    shotId: "foreign-shot", roundId: "foreign-round", sourceSignature: "forged", blockedAt: "1900-01-01T00:00:00Z",
    originalErrorCode: "forged", preferredAssetId: "foreign-asset", jobId: "foreign-job", requestSignature: "forged" };
  const response = await api.request(`/shots/${f.shot.id}/generate`, { method: "POST",
    headers: { "content-type": "application/json" }, body: toJson({ capability: "image", profileId: "image-codex-local",
      prompt: submittedDraft, options: { manualKeyframeContinuation: forged, keyframeSourceSignature: "forged", taskRole: "forged" } }) });
  assert.equal(response.status, 202);
  const result = await response.json(); assert.equal(result.ok, true);
  const execution = getJobExecution(result.job.id)!;
  const receipt = execution.request.options!.manualKeyframeContinuation as typeof forged;
  assert(receipt); assert.equal(receipt.pipelineId, f.parent.id); assert.equal(receipt.runId, f.parent.runId);
  assert.equal(receipt.checkpointId, f.childId); assert.equal(receipt.roundId, f.round.id); assert.equal(receipt.shotId, f.shot.id);
  assert.equal(receipt.jobId, result.job.id); assert.equal(receipt.sourceSignature, keyframeInputSignature(source));
  assert.equal(receipt.requestSignature, manualKeyframeRequestSignature(execution.request));
  assert.equal(execution.request.options?.pipelineOwner, undefined, "A manual job must run while its automation checkpoint needs human intervention");
  assert.equal(execution.request.options?.taskRole, "keyframe-image");
  assert(execution.request.prompt.includes(submittedDraft), "The final server signature must bind the actual submitted draft");
  assert.equal(getShot(f.shot.id)!.keyframePrompt, source.keyframePrompt, "Generation must not overwrite an unsaved editor draft into story data");
  const asset = f.candidate(result.job.id);
  run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=?,progress=1 WHERE id=?",
    toJson({ kind: "file", path: asset.path, assetId: asset.id }), nowIso(), result.job.id);
  await tick();
  assert.equal(calls(), 1); assert.equal(getKeyframeImageQc(asset.id)?.status, "passed");
  assert.equal(selectedAssets(f.shot.id, "image")?.id, asset.id);
  assert.equal(f.images(), 5, "Only the one human-requested image may be added beyond the exhausted automatic four");
  assert.equal(draws(), 0); f.keptRound();
});
