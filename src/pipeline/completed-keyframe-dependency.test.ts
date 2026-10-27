import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-completed-dependency-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset, selectedAssets, updateShot } = await import("../domain.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { createJob, getJobExecution } = await import("../engine/runner.ts");
const { newKeyframeRound, recordKeyframeGeneration, recordKeyframeQc, canReplanKeyframe } = await import("./keyframe-round.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { getKeyframeImageQc, runKeyframeImageQc, reviewKeyframeManually } = await import("../shots/keyframe-image-qc.ts");
const { sceneRelation } = await import("../shots/scene-continuity.ts");
const { startEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot, getEpisodePipeline,
  pauseEpisodePipeline, cancelEpisodePipeline } = await import("./episode-pipeline.ts");
const { keyframeInputSignature } = await import("./episode-pipeline.ts");
seedProfilesIfEmpty();
const adapter = getAdapter("codex-agent")!, original = adapter.run;
const answer = () => ({ ok: true as const, output: { kind: "text" as const, text: toJson({ overall: "pass", score: 95,
  summary: "原图满足承接", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } });
afterEach(() => { adapter.run = original; run("UPDATE episode_pipelines SET status='paused'"); });
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
async function step() {
  await tickEpisodePipelines("http://fixture.invalid");
  const deadline = Date.now() + 10000;
  while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active));
}
const boundary = "会议室内，林见星仍坐在长桌尽头，面对密钥；六名密钥持有人看着她，表决状态保持三比三。";
async function fixture(mode: "stale" | "missing" | "legacy" = "stale") {
  const drama = createDrama({ title: "E36 已完成前镜依赖", enginePreferences: { automationMode: "codex", "kernel.engine.pipeline.image-attempt-limit": "2" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E36", title: "连续链" });
  const shots = [1, 2, 3].map(i => createShot({ episodeId: episode.id, code: `SH00${i}`, title: `连续${i}`,
    prompt: boundary, keyframePrompt: boundary, specJson: toJson({ firstFrame: boundary, lastFrame: boundary }) }));
  const sourcePath = join(directory, `${shots[0].id}.png`);
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), sourcePath);
  const image = createShotAsset({ dramaId: drama.id, shotId: shots[0].id, kind: "image", mime: "image/png",
    path: sourcePath, bytes: 1, sha256: shots[0].id });
  selectAsset(shots[0].id, image.id);
  adapter.run = async () => answer();
  if (mode !== "missing") await runKeyframeImageQc(shots[0].id, image.id);
  if (mode === "legacy") {
    const qc = getKeyframeImageQc(image.id)!;
    run("UPDATE keyframe_image_qc SET report_json=? WHERE asset_id=?", toJson({ ...qc.report, version: "keyframe-image-qc-v2" }), image.id);
  }
  if (mode === "stale") updateShot(shots[0].id, { prompt: `${boundary} 冷白灯光保持。` });
  const video = createShotAsset({ dramaId: drama.id, shotId: shots[0].id, kind: "video", mime: "video/mp4",
    path: sourcePath, bytes: 1, sha256: "original-paid-video", durationMs: 10000 });
  selectAsset(shots[0].id, video.id);
  const parent = startEpisodePipeline(episode.id, { resplitPolicy: "continue", executionMode: "end-to-end", autoReviewEnabled: true });
  assert.ok(parent);
  run("UPDATE episode_pipelines SET stage='generate-keyframes' WHERE episode_id=?", episode.id);
  assert.equal(sceneRelation(shots[1].id)?.mode, "continuous");
  assert.equal(sceneRelation(shots[1].id)?.ready, false);
  return { episode, shots, image, video, parent };
}
function child(shotId: string) {
  const row = get<any>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", shotId)!;
  return { ...row, state: JSON.parse(row.state_json) };
}
function noPaidDuplication(f: Awaited<ReturnType<typeof fixture>>) {
  assert.equal(child(f.shots[0].id).status, "completed");
  assert.equal(selectedAssets(f.shots[0].id, "video")?.id, f.video.id);
  assert.equal(selectedAssets(f.shots[0].id, "image")?.id, f.image.id);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability IN ('image','video')")!.n, 0);
  assert.equal(getEpisodePipeline(f.episode.id)?.runId, f.parent.runId);
}
for (const mode of ["stale", "missing", "legacy"] as const)
test(`已完成前镜的${mode}质检由等待镜复审，原运行及视频保留，链尾不抢跑`, async () => {
  const f = await fixture(mode);
  let calls = 0;
  adapter.run = async () => { calls++; return answer(); };
  await step();
  assert.equal(calls, 1);
  assert.equal(getKeyframeImageQc(f.image.id)?.status, "passed");
  assert.equal(sceneRelation(f.shots[1].id)?.ready, true);
  assert.equal(child(f.shots[1].id).state.dependencyReviews[f.image.id].status, "passed");
  assert.equal(child(f.shots[2].id).state.dependencyWait.shotId, f.shots[1].id);
  noPaidDuplication(f);
  await step();
  assert.equal(calls, 1, "successful original review is not repeated");
  assert.equal(child(f.shots[1].id).state.dependencyWait, undefined);
  assert.ok(child(f.shots[1].id).active_job_id || child(f.shots[1].id).state.assetDiscovery,
    "the original child advances to actual preparation work after dependency clears");
  noPaidDuplication(f);
});

async function gatedSource() {
  const f = await fixture(); adapter.run = async () => answer(); await step();
  updateShot(f.shots[0].id, { keyframePrompt: `${boundary} 灯光重新校准。` });
  run("UPDATE assets SET selected=0 WHERE id=?", f.video.id);
  const source = child(f.shots[0].id), waiter = child(f.shots[1].id);
  const config = { ...getEpisodePipeline(f.episode.id)!.config, executionMode: "keyframe-gated" };
  run("UPDATE episode_pipelines SET status='running',config_json=?,state_json=? WHERE id=?", toJson(config),
    toJson({ shotSchedulerVersion: 1, shotResumeFence: { runId: f.parent.runId, allowedCheckpointIds: [waiter.id] } }), f.parent.id);
  run("UPDATE episode_shot_pipelines SET status='paused',stage='keyframe-review' WHERE id=?", source.id);
  return { ...f, source, waiter };
}

test("等待整集确认且在续跑范围外的前镜自动复审；通过后后镜继续，前镜门槛及次数不变", async () => {
  const f = await gatedSource(), originalSource = child(f.shots[0].id); let calls = 0;
  adapter.run = async () => { calls++; return answer(); };
  await step(); assert.equal(calls, 1); assert.equal(getKeyframeImageQc(f.image.id)?.status, "passed");
  assert.deepEqual(child(f.shots[0].id), originalSource);
  assert.equal(sceneRelation(f.shots[1].id)?.ready, true);
  await step(); assert.equal(calls, 1);
  assert.equal(child(f.shots[1].id).state.dependencyWait, undefined);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability IN ('image','video')")!.n, 0);
});

test("自然确认门槛前镜复审失败：任务中心明确定位前镜，不能反复复审成通过", async () => {
  const f = await gatedSource(); let calls = 0;
  adapter.run = async () => { calls++; return { ok: true, output: { kind: "text", text: toJson({ overall: "fail", score: 20,
    summary: "案面缺少三份独立记录", hardIssues: ["记录缺份"], warnings: [], feedback: "补齐八份", propStates: [], findings: [{
      ruleId: "CONTINUITY", applicability: "applicable", condition: "八份独立记录", severity: "error", message: "记录缺份",
      evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "只见五份，缺三份" }],
      expected: "八份独立记录", repair: { action: "correct-asset", instruction: "补齐八份独立记录" },
    }] }) } }; };
  await step(); assert.equal(calls, 1); assert.equal(child(f.shots[0].id).status, "paused");
  const feed = getPipelineExecutionSnapshot().pipelines.find(p => p.id === f.parent.id)!;
  const sourceEntry = feed.checkpoints!.find(c => c.id === f.source.id)!;
  assert.equal(sourceEntry.messageInfo?.attention, true);
  assert.match(sourceEntry.messageInfo!.summary, /缺少三份/);
  assert.equal(sourceEntry.messageInfo!.blockers[0].href, `#/shot/${f.shots[0].id}`);
  assert.equal(child(f.shots[1].id).status, "attention");
  await step(); assert.equal(calls, 1);
  reviewKeyframeManually(f.shots[0].id, f.image.id, { decision: "approve", reason: "人工已核对画面数量",
    confirmed: true, expectedSignature: getKeyframeImageQc(f.image.id)!.reviewSignature! });
  await step();
  assert.equal(child(f.shots[1].id).status, "running", "人工复核保存后后镜自动接回，不留旧失败卡点");
  assert.equal(child(f.shots[1].id).error_json, null);
  assert.equal(child(f.shots[0].id).status, "paused", "整集确认仍保留");
});

test("自然确认门槛上的主动人工暂停仍禁止后镜启动复审", async () => {
  const f = await gatedSource(), source = child(f.shots[0].id);
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson({ ...source.state,
    manualShotHold: { kind: "image", note: "人工主动暂停" } }), source.id);
  adapter.run = async () => assert.fail("主动暂停不能被依赖复审越过");
  await step(); assert.equal(getKeyframeImageQc(f.image.id)?.status, "stale");
  assert.equal(child(f.shots[0].id).status, "paused");
});

test("前镜复审超时按等待镜原检查点退避；复审成功清理恢复记录且不补充付费预算", async () => {
  const f = await fixture(); let calls = 0;
  adapter.run = async () => { calls++; return { ok: false, error: { code: "CODEX_TIMEOUT", message: "临时超时", retryable: true } }; };
  await step(); const waiting = child(f.shots[1].id);
  const issue = waiting.state.recoveryIssues[waiting.state.activeRecoveryKey];
  assert.equal(waiting.status, "running"); assert.equal(issue.attempts.technical, 1);
  assert.equal(issue.attempts.paid, 0); assert.equal(issue.attempts.content, 0);
  await step(); assert.equal(calls, 1);
  issue.nextCheckAt = "2000-01-01T00:00:00Z";
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(waiting.state), waiting.id);
  adapter.run = async () => { calls++; return answer(); };
  await step(); assert.equal(calls, 2);
  const recovered = child(f.shots[1].id);
  assert.equal(recovered.state.activeRecoveryKey, undefined);
  assert.equal(recovered.state.recoveryIssues[issue.key].status, "resolved");
  assert.equal(recovered.state.recoveryIssues[issue.key].attempts.technical, 1);
  assert.equal(sceneRelation(f.shots[1].id)?.ready, true); noPaidDuplication(f);
});

test("有效失败进入可处理阻断，不被静默等待或自动批准", async () => {
    const f = await fixture(); adapter.run = async () => answer();
    await runKeyframeImageQc(f.shots[0].id, f.image.id);
    run("UPDATE keyframe_image_qc SET status='failed',report_json=? WHERE asset_id=?",
      toJson({ ...getKeyframeImageQc(f.image.id)!.report, overall: "fail", hardIssues: ["真实剧情缺失"] }), f.image.id);
    adapter.run = async () => { assert.fail("current rejection must not be reapproved automatically"); };
    await step();
    assert.equal(child(f.shots[1].id).status, "attention");
    assert.equal(JSON.parse(child(f.shots[1].id).error_json).code, "KEYFRAME_DEPENDENCY_REVIEW_BLOCKED");
    assert.equal(getEpisodePipeline(f.episode.id)?.status, "attention"); noPaidDuplication(f);
});

test("复审期间暂停或取消不复活检查点", async () => {
  for (const action of [pauseEpisodePipeline, cancelEpisodePipeline]) {
    const f = await fixture();
    adapter.run = async () => { action(f.episode.id); return answer(); };
    await step();
    const status = action === pauseEpisodePipeline ? "paused" : "cancelled";
    assert.equal(getEpisodePipeline(f.episode.id)?.status, status);
    assert.equal(child(f.shots[1].id).status, status === "paused" ? "running" : "cancelled");
    assert.equal(child(f.shots[1].id).state.dependencyReviews[f.image.id].status, "running",
      "the late result does not advance the stopped child's checkpoint");
    assert.equal(selectedAssets(f.shots[0].id, "video")?.id, f.video.id);
  }
});

test("人工撤销保持暂停和原决定，不代替用户优选", async () => {
  const f = await fixture(); adapter.run = async () => answer();
  await runKeyframeImageQc(f.shots[0].id, f.image.id);
  for (const decision of ["approve", "revoke"] as const) reviewKeyframeManually(f.shots[0].id, f.image.id, {
    decision, reason: "导演要求检查", confirmed: true, expectedSignature: getKeyframeImageQc(f.image.id)!.reviewSignature!,
  });
  adapter.run = async () => { assert.fail("human pause must not launch a review"); };
  await step();
  assert.equal(getEpisodePipeline(f.episode.id)?.status, "paused");
  assert.equal(getKeyframeImageQc(f.image.id)?.manualReview?.decision, "revoke");
  assert.equal(selectedAssets(f.shots[0].id, "image"), undefined);
  assert.equal(selectedAssets(f.shots[0].id, "video")?.id, f.video.id);
});

test("暂停及取消的前镜不被等待镜复审或复活", async () => {
  for (const status of ["paused", "cancelled"] as const) {
    const f = await fixture(); adapter.run = async () => answer(); await step();
    updateShot(f.shots[0].id, { keyframePrompt: `${boundary} 原确认机位改变。` });
    run("UPDATE episode_shot_pipelines SET status=? WHERE scope_shot_id=?", status, f.shots[0].id);
    adapter.run = async () => { assert.fail("stopped predecessor must not be reviewed"); };
    await step();
    assert.equal(child(f.shots[0].id).status, status);
    assert.equal(child(f.shots[1].id).state.dependencyWait.shotId, f.shots[0].id);
    assert.equal(selectedAssets(f.shots[0].id, "video")?.id, f.video.id);
    run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  }
});

async function failedPaidSource(legacy = false, exhausted = false) {
  const f = await fixture(); adapter.run = async () => answer();
  await runKeyframeImageQc(f.shots[0].id, f.image.id);
  const image = createJob({ capability: "image", targetType: "shot", targetId: f.shots[0].id,
    profileId: "image-codex-local", request: { prompt: boundary, options: { keyframeSourceSignature: keyframeInputSignature(f.shots[0]) } } });
  const video = createJob({ capability: "video", targetType: "shot", targetId: f.shots[0].id,
    profileId: "video-jimeng-browser", request: { prompt: boundary } });
  assert.ok(image.ok); assert.ok(video.ok);
  for (const [jobId, assetId] of [[image.job.id, f.image.id], [video.job.id, f.video.id]]) {
    run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "file", assetId }), jobId);
    run("UPDATE assets SET job_id=? WHERE id=?", jobId, assetId);
  }
  const qc = getKeyframeImageQc(f.image.id)!;
  run("UPDATE keyframe_image_qc SET status='failed',report_json=? WHERE asset_id=?", toJson({ ...qc.report,
    overall: "fail", summary: "候选背景与确认锚点冲突", hardIssues: ["候选舱室错误"], findings: [{
      ruleId: "CONTINUITY", applicability: "applicable", condition: "确认舱室空间结构", severity: "error", message: "候选舱室错误",
      evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "候选圆形墙体与确认矩形舱室矛盾" }],
      expected: "保持确认的矩形舱室", repair: { action: "correct-asset", instruction: "保留正式锚点，纠正候选背景为矩形舱室" },
    }] }), f.image.id);
  let round = recordKeyframeQc(recordKeyframeGeneration(newKeyframeRound(`round-${f.shots[0].id}`, new Date().toISOString(), 0),
    image.job.id, keyframeInputSignature(f.shots[0])), image.job.id, f.image.id, "warning");
  if (exhausted) round = recordKeyframeGeneration(round, "already-owned-second-image", "second-signature");
  run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?", toJson({
    ...(!legacy ? { keyframeRounds: { [f.shots[0].id]: [round] } } : {}),
    keyframeRemediationAttempts: { [f.shots[0].id]: { inputSignature: keyframeInputSignature(f.shots[0]), attempts: 1 } },
  }), f.episode.id);
  return { ...f, imageJobId: image.job.id, videoJobId: video.job.id };
}

for (const legacy of [false, true]) test(`真实前镜内容失败自动接原修复链路：${legacy ? "旧版回执" : "当前轮"}保留预算及原视频`, async () => {
  const f = await failedPaidSource(legacy);
  adapter.run = async () => { assert.fail("a current genuine failure is repaired, not repeatedly reviewed into approval"); };
  await step();
  const source = child(f.shots[0].id);
  assert.equal(source.status, "running"); assert.equal(source.stage, "generate-keyframes");
  assert.equal(source.state.dependencyKeyframeRepair.sourceVideoJobId, f.videoJobId);
  assert.equal(source.state.keyframeRemediationAttempts[f.shots[0].id].attempts, 1);
  const round = source.state.keyframeRounds[f.shots[0].id].at(-1);
  assert.equal(round.generations.length, 1); assert.equal(round.generations[0].jobId, f.imageJobId);
  assert.equal(round.generations[0].qc, "failed");
  if (legacy) { assert.equal(round.replanBaseline, 0); assert.equal(round.replanLimit, undefined); assert.equal(canReplanKeyframe(round, 2), true); }
  assert.equal(getEpisodePipeline(f.episode.id)?.counts.videos, 0, "retained invalid video is not counted as repaired");
  assert.equal(getEpisodePipeline(f.episode.id, true)?.counts.videos, 0);
  assert.equal(selectedAssets(f.shots[0].id, "video")?.id, f.video.id, "original file/selection remains available as fallback");
  await step();
  const working = child(f.shots[0].id);
  assert.ok(working.state.assetDiscovery && working.active_job_id, "canonical-background correction enters actual existing analysis workflow");
  assert.equal(getJobExecution(working.active_job_id)?.job.capability, "text");
  assert.equal((getJobExecution(working.active_job_id)?.request.options?.pipelineOwner as { shotNodeId?: string } | undefined)?.shotNodeId, working.id);
  assert.equal(getJobExecution(f.videoJobId)?.job.status, "succeeded");
  assert.equal(child(f.shots[1].id).state.dependencyWait.shotId, f.shots[0].id);

  // Actual corrected candidate/result are supplied by the fixture. Verify the
  // pipeline adopts them and never mistakes the original completed job for them.
  adapter.run = async () => answer();
  const fixed = createShotAsset({ dramaId: f.episode.dramaId, shotId: f.shots[0].id, kind: "image", mime: "image/png",
    path: f.image.path, bytes: 1, sha256: "corrected-source-frame" });
  await runKeyframeImageQc(f.shots[0].id, fixed.id); selectAsset(f.shots[0].id, fixed.id);
  const cleared = { ...working.state, assetDiscovery: undefined, activeAction: undefined, activeTargetId: undefined, keyframeBlocks: {} };
  run("UPDATE episode_shot_pipelines SET stage='generate-videos',active_job_id=NULL,state_json=? WHERE id=?", toJson(cleared), working.id);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async url => { assert.fail(`must not reconnect original paid video: ${url}`); };
  try { await step(); } finally { globalThis.fetch = oldFetch; }
  assert.notEqual(child(f.shots[0].id).status, "completed", "corrected frame alone does not validate original video");
  const replacement = createShotAsset({ dramaId: f.episode.dramaId, shotId: f.shots[0].id, kind: "video", mime: "video/mp4",
    path: f.image.path, bytes: 1, sha256: "corrected-source-video", durationMs: 10000 });
  selectAsset(f.shots[0].id, replacement.id); await step();
  assert.equal(child(f.shots[0].id).status, "completed");
  assert.equal(child(f.shots[0].id).state.dependencyKeyframeRepair.status, "resolved");
  assert.equal(getJobExecution(f.videoJobId)?.job.status, "succeeded");
  assert.equal(getEpisodePipeline(f.episode.id)?.runId, f.parent.runId);
});

test("前镜原轮两张预算已用完，不为依赖复审重置预算或重生成", async () => {
  const f = await failedPaidSource(false, true);
  adapter.run = async () => { assert.fail("exhausted source must not review/generate again"); };
  await step();
  assert.equal(child(f.shots[0].id).status, "completed");
  assert.equal(child(f.shots[0].id).state.dependencyKeyframeRepair, undefined);
  assert.equal(child(f.shots[1].id).status, "attention");
  assert.equal(child(f.shots[0].id).state.keyframeRounds[f.shots[0].id][0].generations.length, 2);
});
