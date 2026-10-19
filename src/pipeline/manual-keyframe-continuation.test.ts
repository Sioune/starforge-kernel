import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, afterEach, test } from "node:test";

assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Explicit test-runtime-isolation preload required");
const root = realpathSync(tmpdir()), directory = mkdtempSync(join(root, "starforge-manual-continuation-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, updateShot, selectedAssets } = await import("../domain.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { createJob, getJobExecution } = await import("../engine/runner.ts");
const { getKeyframeImageQc, runKeyframeImageQc, reviewKeyframeManually } = await import("../shots/keyframe-image-qc.ts");
const { manualKeyframeRequestSignature } = await import("./manual-keyframe-request.ts");
const { startEpisodePipeline, getEpisodePipeline, keyframeInputSignature, manualKeyframeContinuationContext,
  tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("./episode-pipeline.ts");
const adapter = getAdapter("codex-agent")!, originalRun = adapter.run, originalFetch = globalThis.fetch;
afterEach(() => { adapter.run = originalRun; globalThis.fetch = originalFetch; run("UPDATE episode_pipelines SET status='paused'"); });
after(() => {
  db.close(); assert.equal(dirname(directory), root); assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-manual-continuation-")); rmSync(directory, { recursive: true, force: true });
});

function fixture(withBlock = true) {
  upsertProfile({ id: "text-codex-local", label: "Private review fixture", capability: "text", adapter: "codex-agent", config: {} });
  const drama = createDrama({ title: "人工候选原检查点", enginePreferences: { automationMode: "codex",
    "kernel.engine.pipeline.image-attempt-limit": "4" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "原检查点" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "无人空景", prompt: "无人空房，镜头靠近窗户。",
    keyframePrompt: "原四宫格，窗户保持关闭。", keyframePanels: ["左上", "右上", "左下", "右下"].map((position, i) => ({
      position, role: ["First", "过渡1", "过渡2", "Last"][i]!, description: "无人空房，窗户保持关闭。" })),
    specJson: toJson({ firstFrame: "无人空房，窗户关闭", lastFrame: "窗户关闭，机位靠近" }) });
  const parent = startEpisodePipeline(episode.id, { executionMode: "end-to-end", autoReviewEnabled: true })!;
  run("UPDATE episode_pipelines SET stage='generate-keyframes',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), parent.id);
  getEpisodePipeline(episode.id, true);
  const childId = newId("spipe"), at = nowIso(), signature = keyframeInputSignature(shot);
  const round = { id: newId("round"), startedAt: at, replanBaseline: 0, imageLimit: 4, replanLimit: 4,
    generations: Array.from({ length: 4 }, (_, i) => ({ jobId: `preserved-paid-${i}`, inputSignature: signature, assetId: `kept-${i}`, qc: "failed" })) };
  const state = { keyframeRounds: { [shot.id]: [round] }, keyframeRemediationAttempts: { [shot.id]: { attempts: 4 } },
    keyframeHardFailure: { shotId: shot.id, category: "状态演化", consecutive: 4 },
    keyframeBlocks: withBlock ? { [shot.id]: { shotId: shot.id, shotCode: shot.code, category: "状态演化", reason: "原轮耗尽", blockedAt: at, inputSignature: signature } } : {} };
  const error = toJson({ code: "KEYFRAME_IMAGE_ROUND_EXHAUSTED", message: "原轮4/4耗尽" });
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,
    config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at)
    VALUES(?,?,?,?,?,'attention','generate-keyframes',?,?,NULL,0.5,'等待人工',?,?,?)`, childId, parent.id, shot.id,
  episode.id, parent.runId, toJson(parent.config), toJson(state), error, at, at);
  run("UPDATE episode_pipelines SET status='attention',error_json=? WHERE id=?", error, parent.id);
  updateShot(shot.id, { keyframePrompt: "人工改写的四宫格，关闭窗户，保持四格空景。" });
  const context = manualKeyframeContinuationContext(shot.id); assert(context);
  const made = createJob({ capability: "image", targetType: "shot", targetId: shot.id, profileId: "image-codex-local",
    manualKeyframeContinuation: context, request: { prompt: "本次用户提交的草稿四宫格，与保存正文不同。",
      options: { taskRole: "keyframe-image", keyframeSourceSignature: context.sourceSignature } } });
  assert(made.ok);
  const path = join(directory, newId("candidate") + ".png");
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path,
    width: 768, height: 1024, bytes: 1, sha256: newId("sha") });
  run("UPDATE assets SET job_id=? WHERE id=?", made.job.id, asset.id);
  run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=?,progress=1 WHERE id=?",
    toJson({ kind: "file", assetId: asset.id, path }), nowIso(), made.job.id);
  const row = () => get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", childId)!;
  const mutateState = (change: (state: any) => void) => { const current = JSON.parse(row().state_json); change(current);
    run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(current), childId); };
  const request = () => getJobExecution(made.job.id)!.request;
  const mutateRequest = (change: (value: ReturnType<typeof request>) => void) => { const current = request(); change(current);
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson(current), made.job.id); };
  let calls = 0;
  adapter.run = async (_ctx, request) => {
    assert.equal(request.options?.taskRole, "keyframe-image-qc"); calls++;
    return { ok: true, output: { kind: "text", text: toJson({ overall: "pass", hardIssues: [], warnings: [], score: 99,
      summary: "四格成立", feedback: "", findings: [], propStates: [] }) } };
  };
  globalThis.fetch = async () => { assert.fail("Original manual candidate review needs no generation or remote API"); };
  return { drama, episode, shot, parent, childId, context, round, asset, jobId: made.job.id, row, mutateState, request,
    mutateRequest, calls: () => calls, preserved: () => assert.deepEqual(JSON.parse(row().state_json).keyframeRounds[shot.id], [round]) };
}
async function tick() {
  await tickEpisodePipelines("http://private-manual.invalid");
  const deadline = Date.now() + 30000;
  while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active));
}

test("服务端绑定最终人工草稿请求，自动审核并优选一次，保留原4/4次数及其兄弟阻断", async () => {
  const f = fixture();
  const sibling = createShot({ episodeId: f.episode.id, code: "SH002", title: "其他人工决定", prompt: "另一处空景" });
  const siblingId = newId("spipe"), at = nowIso(), state = { keyframeBlocks: { [sibling.id]: { reason: "明确人工身份决定" } } };
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,
    progress,message,error_json,created_at,updated_at) VALUES(?,?,?,?,?,'attention','prepare-assets',?,?,0.2,'其他镜头人工决定',?,?,?)`,
  siblingId, f.parent.id, sibling.id, f.episode.id, f.parent.runId, toJson(f.parent.config), toJson(state),
  toJson({ code: "ASSET_DISCOVERY_DECISION", message: "等待人工" }), at, at);
  const beforeSibling = get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", siblingId);
  const receipt = f.request().options!.manualKeyframeContinuation as any;
  assert.equal(receipt.requestSignature, manualKeyframeRequestSignature(f.request()));
  await tick();
  assert.equal(f.calls(), 1); assert.equal(getKeyframeImageQc(f.asset.id)?.status, "passed");
  assert.equal(selectedAssets(f.shot.id, "image")?.id, f.asset.id); f.preserved();
  assert.equal(JSON.parse(f.row().state_json).manualKeyframeContinuation.status, "passed");
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", siblingId), beforeSibling);
});

for (const corruption of ["final-request", "job-id", "asset-job", "round-id", "blocked-time", "source-signature"] as const)
test(`人工接续回执不匹配必须保持人工停点：${corruption}`, async () => {
  const f = fixture();
  if (corruption === "asset-job") run("UPDATE assets SET job_id=NULL WHERE id=?", f.asset.id);
  else f.mutateRequest(request => {
    const receipt = request.options!.manualKeyframeContinuation as any;
    if (corruption === "final-request") request.prompt += "已被改写的原请求";
    if (corruption === "job-id") receipt.jobId = "foreign-job";
    if (corruption === "round-id") receipt.roundId = "foreign-round";
    if (corruption === "blocked-time") receipt.blockedAt = "1970-01-01T00:00:00.000Z";
    if (corruption === "source-signature") receipt.sourceSignature = "foreign-input";
  });
  await tick(); assert.equal(f.calls(), 0); assert.equal(f.row().status, "attention");
  assert.equal(selectedAssets(f.shot.id, "image"), undefined); f.preserved();
});

test("新提交的另一个图像任务阻止接管先前成功人工候选", async () => {
  const f = fixture();
  const newer = createJob({ capability: "image", targetType: "shot", targetId: f.shot.id, profileId: "image-codex-local",
    request: { prompt: "用户后来另一次生图" } }); assert(newer.ok);
  run("UPDATE jobs SET status='cancelled',finished_at=? WHERE id=?", nowIso(), newer.job.id);
  await tick(); assert.equal(f.calls(), 0); assert.equal(f.row().status, "attention"); f.preserved();
});

test("图片QC技术失败只按退避重审同一人工原图，原生图轮次完全保留", async () => {
  const f = fixture();
  let calls = 0;
  adapter.run = async (_ctx, request) => {
    assert.equal(request.options?.taskRole, "keyframe-image-qc"); calls++;
    return calls === 1 ? { ok: false, error: { code: "CODEX_TIMEOUT", message: "私有模拟超时", retryable: true } }
      : { ok: true, output: { kind: "text", text: toJson({ overall: "pass", hardIssues: [], warnings: [], score: 99,
        summary: "同一原图通过", feedback: "", findings: [], propStates: [] }) } };
  };
  await tick(); assert.equal(calls, 1); assert.equal(getKeyframeImageQc(f.asset.id)?.status, "error"); f.preserved();
  const state = JSON.parse(f.row().state_json), issue = state.recoveryIssues[state.activeRecoveryKey];
  assert(issue); assert.equal(issue.category, "technical"); assert.equal(issue.action, "review-original");
  await tick(); assert.equal(calls, 1, "Backoff must not immediately repeat QC");
  f.mutateState(current => { current.recoveryIssues[current.activeRecoveryKey].nextCheckAt = "1970-01-01T00:00:00.000Z"; });
  await tick(); assert.equal(calls, 2); assert.equal(selectedAssets(f.shot.id, "image")?.id, f.asset.id); f.preserved();
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='image' AND target_id=?", f.shot.id)!.n, 1);
});

for (const approval of ["fresh-qc", "explicit-manual-approval"] as const) for (const withBlock of [true, false])
test(`同一人工候选先失败后明确通过可自动收口，无重复审核或新生图：${approval}/${withBlock ? "block" : "no-block"}`, async () => {
  const f = fixture(withBlock);
  let calls = 0;
  const finding = { ruleId: "STORY_STATE", applicability: "applicable", condition: "四格窗户保持关闭", severity: "error",
    message: "窗户错误打开", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "窗户明显打开" }],
    expected: "窗户应关闭", repair: { action: "rewrite-prompt", instruction: "保持窗户关闭" } };
  adapter.run = async () => {
    calls++;
    return { ok: true, output: { kind: "text", text: toJson({ overall: calls === 1 ? "fail" : "pass", score: calls === 1 ? 40 : 99,
      summary: "原图复核", hardIssues: calls === 1 ? [finding.message] : [], warnings: [], feedback: "",
      findings: calls === 1 ? [finding] : [], propStates: [] }) } };
  };
  await tick(); assert.equal(calls, 1); assert.equal(getKeyframeImageQc(f.asset.id)?.status, "failed");
  assert.equal(JSON.parse(f.row().state_json).manualKeyframeContinuation.status, "failed");
  await tick(); assert.equal(calls, 1, "A real failed QC does not create an automatic re-review loop");
  if (approval === "fresh-qc") assert.equal((await runKeyframeImageQc(f.shot.id, f.asset.id, { force: true })).status, "passed");
  else reviewKeyframeManually(f.shot.id, f.asset.id, { decision: "approve", confirmed: true, reason: "人工确认当前原图成立",
    expectedSignature: getKeyframeImageQc(f.asset.id)!.reviewSignature });
  const afterExplicit = calls;
  await tick(); assert.equal(calls, afterExplicit); assert.equal(selectedAssets(f.shot.id, "image")?.id, f.asset.id);
  assert.equal(JSON.parse(f.row().state_json).manualKeyframeContinuation.status, "passed"); f.preserved();
});
