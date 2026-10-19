import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, afterEach, test } from "node:test";

assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Run with --import ./scripts/test-runtime-isolation.mjs");
const tempRoot = realpathSync(tmpdir()), directory = mkdtempSync(join(tempRoot, "starforge-manual-qc-only-boundaries-"));
Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory,
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
const { db, all, get, run, newId, nowIso, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, updateShot, selectAsset, selectedAssets } = await import("../domain.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { getJobExecution } = await import("../engine/runner.ts");
const { addRejection } = await import("../assets/asset-items.ts");
const { manualKeyframeRequestSignature } = await import("./manual-keyframe-request.ts");
const { getKeyframeImageQc, runKeyframeImageQc } = await import("../shots/keyframe-image-qc.ts");
const { startEpisodePipeline, getEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot,
  keyframeInputSignature } = await import("./episode-pipeline.ts");
const { manualKeyframeQcContext, dispatchManualKeyframeQc, manualKeyframeQcDispatchSnapshot,
  manualKeyframeQcPending } = await import("./manual-keyframe-qc.ts");
const { api } = await import("../api.ts");
const adapter = getAdapter("codex-agent")!, originalAdapter = adapter.run, originalFetch = globalThis.fetch;
afterEach(async () => {
  await until(() => manualKeyframeQcDispatchSnapshot().active.length === 0, "Private QC dispatchers must settle before restoring their adapter");
  adapter.run = originalAdapter; globalThis.fetch = originalFetch;
  run("UPDATE episode_pipelines SET status='paused'");
});
after(() => {
  db.close(); assert.equal(dirname(directory), tempRoot); assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-manual-qc-only-boundaries-"));
  rmSync(directory, { recursive: true, force: true });
});

type Intent = "scope-excluded" | "parent-paused" | "parent-cancelled" | "child-cancelled" | "manual-hold" | "ordinary";
function fixture(intent: Intent = "scope-excluded") {
  upsertProfile({ id: "text-codex-local", label: "Private QC model", capability: "text", adapter: "codex-agent", config: {} });
  const drama = createDrama({ title: "人工图片独立审核", enginePreferences: { automationMode: "codex",
    "kernel.engine.pipeline.image-attempt-limit": "4" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E16", title: "未来禁令" });
  const shot = createShot({ episodeId: episode.id, code: "SH004", title: "空房", prompt: "空房，关闭的窗户保持关闭。",
    keyframePrompt: "左上：空房关闭窗户。右上：镜头靠近。左下：窗户仍关闭。右下：保持关闭。",
    keyframePanels: ["左上", "右上", "左下", "右下"].map((position, i) => ({ position,
      role: ["First", "过渡1", "过渡2", "Last"][i]!, description: "空房，窗户始终关闭。" })),
    specJson: toJson({ firstFrame: "空房，窗户关闭。", lastFrame: "空房，窗户仍关闭。" }) });
  const parent = startEpisodePipeline(episode.id, { executionMode: "end-to-end", runScope: "production",
    autoReviewEnabled: true, textProfileId: "text-codex-local", imageProfileId: "image-codex-local" })!;
  const childId = newId("spipe"), at = nowIso(), signature = keyframeInputSignature(getShot(shot.id)!);
  run("UPDATE episode_pipelines SET stage='generate-keyframes',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), parent.id);
  getEpisodePipeline(episode.id, true);
  const path = join(directory, `${newId("image")}.png`);
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
  const originalGenerations = Array.from({ length: 4 }, () => {
    const jobId = newId("job");
    run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,output_json,cost_micros,created_at,finished_at)
      VALUES(?,?,'image','image-codex-local','{}','shot',?,?,'succeeded','{}',50000,?,?)`, jobId, drama.id, shot.id,
    toJson({ prompt: "原自动生图", options: { pipelineOwner: { pipelineId: parent.id, runId: parent.runId, shotNodeId: childId } } }), at, at);
    return { jobId, inputSignature: signature, qc: "failed" };
  });
  const round = { id: newId("kround"), imageLimit: 4, replanLimit: 4, replanBaseline: 0, startedAt: at, generations: originalGenerations };
  const state: Record<string, any> = { keyframeRounds: { [shot.id]: [round] },
    keyframeRemediationAttempts: { [shot.id]: { attempts: 4 } },
    keyframeBlocks: { [shot.id]: { shotId: shot.id, shotCode: shot.code, inputSignature: signature,
      category: "状态演化", reason: "原轮已耗尽", blockedAt: at } },
    keyframeHardFailure: { shotId: shot.id, category: "状态演化", remediationSignature: signature, consecutive: 4 } };
  if (intent === "manual-hold") state.manualShotHold = { kind: "image", reason: "保留人工停点" };
  const error = toJson({ code: "KEYFRAME_IMAGE_ROUND_EXHAUSTED", message: "原轮4/4已耗尽" });
  const childStatus = intent === "child-cancelled" ? "cancelled" : intent === "manual-hold" ? "paused" : "attention";
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,
    active_job_id,progress,message,error_json,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'generate-keyframes',?,?,NULL,40,'原人工停点',?,?,?)`, childId, parent.id, shot.id, episode.id, parent.runId,
  childStatus, toJson(parent.config), toJson(state), error, at, at);
  const parentState = intent === "scope-excluded" ? { shotSchedulerVersion: 1,
    shotResumeFence: { runId: parent.runId, allowedCheckpointIds: ["another-allowed-checkpoint"] } } : { shotSchedulerVersion: 1 };
  run("UPDATE episode_pipelines SET status=?,stage='generate-keyframes',state_json=?,error_json=? WHERE id=?",
    intent === "parent-paused" ? "paused" : intent === "parent-cancelled" ? "cancelled" : "running", toJson(parentState), error, parent.id);
  const snapshot = () => ({ parent: get("SELECT * FROM episode_pipelines WHERE id=?", parent.id),
    child: get("SELECT * FROM episode_shot_pipelines WHERE id=?", childId),
    jobs: all("SELECT * FROM jobs WHERE drama_id=? ORDER BY id", drama.id),
    selection: all("SELECT id,selected,job_id,sha256 FROM assets WHERE shot_id=? ORDER BY id", shot.id) });
  const images = () => get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_type='shot' AND target_id=? AND capability='image'", shot.id)!.n;
  const finish = (jobId: string) => {
    const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path,
      bytes: 1, width: 768, height: 1024, sha256: newId("sha") });
    run("UPDATE assets SET job_id=? WHERE id=?", jobId, asset.id);
    run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=?,progress=1,cost_micros=123456 WHERE id=?",
      toJson({ kind: "file", path, assetId: asset.id }), nowIso(), jobId);
    return { asset, jobId };
  };
  return { drama, episode, shot, parent, childId, path, snapshot, images, finish };
}
type Fixture = ReturnType<typeof fixture>;
async function generate(f: Fixture, extra: Record<string, unknown> = {}) {
  const forged = { shotId: "foreign-shot", profileId: "foreign-profile", jobId: "foreign-job", sourceSignature: "forged", requestSignature: "forged" };
  const response = await api.request(`/shots/${f.shot.id}/generate`, { method: "POST", headers: { "content-type": "application/json" },
    body: toJson({ capability: "image", profileId: "image-codex-local", prompt: getShot(f.shot.id)!.keyframePrompt,
      options: { manualKeyframeQc: forged }, ...extra }) });
  assert.equal(response.status, 202);
  const result = await response.json(); assert.equal(result.ok, true);
  const execution = getJobExecution(result.job.id)!;
  const receipt = execution.request.options?.manualKeyframeQc as Record<string, unknown> | undefined;
  assert(receipt, "The actual manual API must issue a separate QC receipt independently of continuation eligibility");
  assert.equal(receipt.shotId, f.shot.id); assert.equal(receipt.jobId, result.job.id);
  assert.equal(receipt.sourceSignature, keyframeInputSignature(getShot(f.shot.id)!));
  assert.equal(receipt.requestSignature, manualKeyframeRequestSignature(execution.request));
  assert.equal(receipt.profileId, "text-codex-local"); assert.equal(execution.request.options?.pipelineOwner, undefined);
  return f.finish(result.job.id);
}
function answer(failed = false) {
  const finding = { ruleId: "STORY_STATE", applicability: "applicable", condition: "窗户应保持关闭", severity: "error",
    message: "窗户错误打开", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "窗户明显已打开" }],
    expected: "窗户保持关闭", repair: { action: "rewrite-prompt", instruction: "保持窗户关闭" } };
  return { overall: failed ? "fail" : "pass", score: failed ? 40 : 99, summary: failed ? "窗户状态错误" : "四格状态成立",
    hardIssues: failed ? [finding.message] : [], warnings: [], feedback: failed ? finding.repair.instruction : "", propStates: [], findings: failed ? [finding] : [] };
}
function model(options: { failed?: boolean; technical?: boolean; wait?: Promise<void> } = {}) {
  let calls = 0;
  globalThis.fetch = async () => assert.fail("No request may escape this private QC fixture");
  adapter.run = async (_context, request) => {
    assert.equal(request.options?.taskRole, "keyframe-image-qc");
    assert.equal(request.options?.pipelineOwner, undefined, "Standalone explicit manual QC must not inherit a paused/cancelled/fenced pipeline execution owner");
    calls++; if (options.wait) await options.wait;
    if (options.technical) return { ok: false, error: { code: "CODEX_TIMEOUT", message: "Private retryable model interruption", retryable: true } };
    return { ok: true, output: { kind: "text", text: toJson(answer(options.failed)) } };
  };
  return () => calls;
}
async function until(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 8000;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert(predicate(), label);
}
async function dispatch() {
  const result = dispatchManualKeyframeQc();
  await until(() => manualKeyframeQcDispatchSnapshot().active.length === 0, "Standalone manual QC must settle");
  return result;
}

for (const intent of ["scope-excluded", "parent-paused", "parent-cancelled", "child-cancelled", "manual-hold"] as const)
test(`真实新人工图独立QC而不解除原流程意图：${intent}`, async () => {
  const f = fixture(intent), generated = await generate(f), calls = model();
  assert(manualKeyframeQcContext(f.shot.id), "QC eligibility is independent from pipeline resume eligibility");
  const before = f.snapshot(); assert(manualKeyframeQcPending(f.shot.id));
  await dispatch();
  assert.equal(calls(), 1); assert.equal(getKeyframeImageQc(generated.asset.id)?.status, "passed");
  assert.deepEqual(f.snapshot(), before, "QC alone may not resume checkpoints, alter the original four paid attempts, or select a candidate");
  assert.equal(f.images(), 5); assert.equal(selectedAssets(f.shot.id, "image"), undefined);
  assert.equal(manualKeyframeQcPending(f.shot.id), false);
});

test("同镜两张人工图都成功时逐张QC，不只取最新一张，也不改优选或预算", async () => {
  const f = fixture(), first = await generate(f), second = await generate(f), calls = model(), before = f.snapshot();
  for (let round = 0; round < 5 && (!getKeyframeImageQc(first.asset.id) || !getKeyframeImageQc(second.asset.id)); round++) await dispatch();
  assert.equal(getKeyframeImageQc(first.asset.id)?.status, "passed"); assert.equal(getKeyframeImageQc(second.asset.id)?.status, "passed");
  assert.equal(calls(), 2); assert.deepEqual(f.snapshot(), before); assert.equal(f.images(), 6);
  for (let round = 0; round < 5; round++) await dispatch();
  assert.equal(calls(), 2, "Finished QC is not a reason to call the model again");
});

test("独立dispatcher重复tick与手动QC订阅合并成一次实际模型调用", async () => {
  const f = fixture("parent-paused"), generated = await generate(f), before = f.snapshot();
  let release!: () => void; const waiting = new Promise<void>(resolve => { release = resolve; });
  const calls = model({ wait: waiting }); dispatchManualKeyframeQc();
  let joined!: ReturnType<typeof runKeyframeImageQc>;
  try {
    await until(() => calls() === 1, "The actual standalone QC must reach its adapter");
    joined = runKeyframeImageQc(f.shot.id, generated.asset.id, { force: true });
    for (let round = 0; round < 10; round++) dispatchManualKeyframeQc();
    assert.equal(calls(), 1); assert(manualKeyframeQcPending(f.shot.id));
  } finally { release(); }
  assert.equal((await joined).status, "passed");
  await until(() => manualKeyframeQcDispatchSnapshot().active.length === 0, "Shared manual QC must settle");
  assert.equal(calls(), 1); assert.deepEqual(f.snapshot(), before);
});

test("质检期间用户选择另一图，只保存该候选质检报告而不覆盖用户优选", async () => {
  const f = fixture(), generated = await generate(f);
  let release!: () => void; const waiting = new Promise<void>(resolve => { release = resolve; });
  const calls = model({ wait: waiting }); dispatchManualKeyframeQc();
  let preferred!: string;
  try {
    await until(() => calls() === 1, "QC must start before the independent user selection");
    const other = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path: f.path, bytes: 1, sha256: "new-user-choice" });
    assert(selectAsset(f.shot.id, other.id)); preferred = other.id;
  } finally { release(); }
  await until(() => manualKeyframeQcDispatchSnapshot().active.length === 0, "QC must settle");
  assert.equal(getKeyframeImageQc(generated.asset.id)?.status, "passed");
  assert.equal(selectedAssets(f.shot.id, "image")?.id, preferred); assert.equal(calls(), 1);
});

test("无新版server QC回执的历史成功图不被推断为新授权，也不偷偷改变流程", async () => {
  const f = fixture(), generated = await generate(f), input = getJobExecution(generated.jobId)!.request;
  delete input.options!.manualKeyframeQc; delete input.options!.manualKeyframeContinuation;
  run("UPDATE jobs SET input_json=? WHERE id=?", toJson(input), generated.jobId);
  const calls = model(), before = f.snapshot();
  for (let round = 0; round < 10; round++) await dispatch();
  assert.equal(calls(), 0); assert.equal(getKeyframeImageQc(generated.asset.id), null);
  assert.deepEqual(f.snapshot(), before); assert.equal(manualKeyframeQcPending(f.shot.id), false);
});

for (const rejection of ["candidate", "shot"] as const)
test(`用户明确驳回后新图不自动QC、不续跑且UI不永久等待：${rejection}`, async () => {
  const f = fixture(), generated = await generate(f);
  assert(addRejection({ targetType: "shot", targetId: f.shot.id,
    ...(rejection === "candidate" ? { assetId: generated.asset.id } : {}), reason: "用户明确否决，请勿自动处理" }).ok);
  const calls = model(), before = f.snapshot();
  for (let round = 0; round < 10; round++) await dispatch();
  assert.equal(calls(), 0); assert.equal(getKeyframeImageQc(generated.asset.id), null);
  assert.equal(manualKeyframeQcPending(f.shot.id), false); assert.deepEqual(f.snapshot(), before);
});

test("人工图QC实质失败后不按tick重审或再生图，原4/4台账保留", async () => {
  const f = fixture(), generated = await generate(f), calls = model({ failed: true }), before = f.snapshot();
  for (let round = 0; round < 10; round++) await dispatch();
  assert.equal(getKeyframeImageQc(generated.asset.id)?.status, "failed"); assert.equal(calls(), 1);
  assert.equal(manualKeyframeQcPending(f.shot.id), false); assert.deepEqual(f.snapshot(), before); assert.equal(f.images(), 5);
});

test("技术异常按20/40秒backoff限三次，仅重审同一原候选且无新图片或业务状态写入", async () => {
  const f = fixture(), generated = await generate(f), calls = model({ technical: true }), before = f.snapshot();
  for (let attempt = 1; attempt <= 3; attempt++) {
    await dispatch();
    assert.equal(calls(), attempt);
    const row = get<{ error_json: string }>("SELECT error_json FROM keyframe_image_qc WHERE asset_id=?", generated.asset.id)!;
    const error = JSON.parse(row.error_json), retry = error.manualAutoQc;
    assert.equal(retry.attempts, attempt); assert.equal(retry.jobId, generated.jobId);
    assert.equal(manualKeyframeQcPending(f.shot.id), attempt < 3);
    if (attempt < 3) {
      const due = typeof retry.nextCheckAt === "number" ? retry.nextCheckAt : Date.parse(retry.nextCheckAt);
      assert(due >= Date.now() + (attempt === 1 ? 15_000 : 35_000), "Retry must persist its 20/40-second deadline");
      await dispatch(); assert.equal(calls(), attempt, "A rapid tick must not skip the backoff");
    }
    retry.nextCheckAt = typeof retry.nextCheckAt === "number" ? 0 : "2000-01-01T00:00:00.000Z";
    run("UPDATE keyframe_image_qc SET error_json=? WHERE asset_id=?", toJson(error), generated.asset.id);
  }
  for (let round = 0; round < 10; round++) await dispatch();
  assert.equal(calls(), 3); assert.deepEqual(f.snapshot(), before); assert.equal(f.images(), 5);
});

test("请求签名或确认输入真的漂移时，独立QC也不接受陈旧授权", async () => {
  for (const changed of ["stored-request", "confirmed-source"] as const) {
    const f = fixture(), generated = await generate(f);
    if (changed === "stored-request") {
      const request = getJobExecution(generated.jobId)!.request; request.prompt += " 后来篡改";
      run("UPDATE jobs SET input_json=? WHERE id=?", toJson(request), generated.jobId);
    } else updateShot(f.shot.id, { prompt: "改为另一处确认场景，旧候选不能用新剧情声称通过。" });
    const calls = model(), before = f.snapshot();
    for (let round = 0; round < 5; round++) await dispatch();
    assert.equal(calls(), 0, changed); assert.equal(getKeyframeImageQc(generated.asset.id), null, changed);
    assert.deepEqual(f.snapshot(), before, changed);
  }
});

test("父流水线已running时真实保存提示词不会唤醒耗尽镜头，新人工结果仍可独立QC", async () => {
  const f = fixture("ordinary"), state = JSON.parse(get<{ state_json: string }>("SELECT state_json FROM episode_shot_pipelines WHERE id=?", f.childId)!.state_json);
  state.blockedInputSignature = "old-before-explicit-manual-save";
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(state), f.childId);
  const response = await api.request(`/shots/${f.shot.id}`, { method: "PATCH", headers: { "content-type": "application/json" },
    body: toJson({ keyframePrompt: "左上：空房窗户关闭。右上：机位靠近。左下：窗户保持关闭。右下：新的近景，窗户关闭。" }) });
  assert.equal(response.status, 200);
  globalThis.fetch = async () => assert.fail("Saving a manual prompt cannot automatically submit more exhausted generation work");
  await tickEpisodePipelines("http://manual-qc-only.invalid");
  await until(() => getPipelineExecutionSnapshot().lanes.every(lane => !lane.active), "The private scheduler must settle");
  const checkpoint = get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.childId)!;
  assert.equal(checkpoint.status, "attention"); assert.equal(checkpoint.stage, "generate-keyframes");
  assert.equal(JSON.parse(checkpoint.error_json).code, "KEYFRAME_IMAGE_ROUND_EXHAUSTED");
  assert.deepEqual(JSON.parse(checkpoint.state_json).keyframeRounds, state.keyframeRounds); assert.equal(f.images(), 4);
  const generated = await generate(f), calls = model(), before = f.snapshot();
  await dispatch(); assert.equal(getKeyframeImageQc(generated.asset.id)?.status, "passed"); assert.equal(calls(), 1);
  assert.deepEqual(f.snapshot(), before, "The independent QC does not consume a resume or replenish the exhausted round");
});
