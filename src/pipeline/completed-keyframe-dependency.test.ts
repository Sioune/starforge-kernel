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
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { getKeyframeImageQc, runKeyframeImageQc, reviewKeyframeManually } = await import("../shots/keyframe-image-qc.ts");
const { sceneRelation } = await import("../shots/scene-continuity.ts");
const { startEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot, getEpisodePipeline,
  pauseEpisodePipeline, cancelEpisodePipeline } = await import("./episode-pipeline.ts");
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
  const drama = createDrama({ title: "E36 已完成前镜依赖", enginePreferences: { automationMode: "codex" } });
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
