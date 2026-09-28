import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isSelfHarmExecutionImageRefusal, missingCodexImageError } from "../providers/image-safety-refusal.ts";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-image-safety-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, updateShot } = await import("../domain.ts");
const { addRejection, setRejectionResolved } = await import("../assets/asset-items.ts");
const { upsertProfile } = await import("../providers/registry.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { currentSafetyAdaptation, directHarmPresentationIssue, IMAGE_SAFETY_CATEGORY,
  parseSafetyAdaptation, safetyAdaptationPatch, safetyPresentationGuard } = await import("./image-safety-adaptation.ts");
const { buildCompositeKeyframePrompt, parseShotPromptOutput, prepareShotPromptRequest } = await import("./prompt-writer.ts");
const { videoStory, videoStoryContext } = await import("./video-prompt-contract.ts");
const { api } = await import("../api.ts");
const { getEpisodePipeline, keyframeInputSignature, pauseEpisodePipeline, resumeEpisodePipeline,
  startEpisodePipeline, tickEpisodePipelines } = await import("../pipeline/episode-pipeline.ts");
after(() => { db.close(); rmSync(testDataDir, { recursive: true, force: true }); });

const refusal = "生成未完成：请求因涉及自伤与行刑画面，被图像安全系统拦截。已严格只调用一次。";
const plan = {
  requiresHuman: false, storyPreserved: true, reason: "保留起誓动机，用决心表情和旁人反应替代直接伤害特写",
  narrativeIntent: "苏昭宁坚定起誓，旁人感受到她的决心",
  visualDescription: "苏昭宁在原房间坚定起誓，镜头转向旁人反应，再回到她的坚定表情。",
  firstFrame: "苏昭宁在原房间注视旁人", lastFrame: "苏昭宁保持坚定表情，旁人肃然",
  performance: "坚定眼神到旁人肃然的反应", camera: "中景切反应近景后回中景",
  beats: [{ startSec: 0, endSec: 4, action: "苏昭宁坚定起誓" },
    { startSec: 4, endSec: 7, action: "旁人肃然注视" }, { startSec: 7, endSec: 10, action: "回到苏昭宁的坚定表情" }],
  panels: [
    { position: "左上", role: "First", description: "苏昭宁在原房间中景，注视面前旁人，神情坚定而清晰。" },
    { position: "右上", role: "过渡1", description: "苏昭宁眼神近景，神情坚定，口型自然传达起誓的决心。" },
    { position: "左下", role: "过渡2", description: "旁人同一房间反应近景，目光由惊讶转为肃然，光线保持一致。" },
    { position: "右下", role: "Last", description: "回到苏昭宁中景，她保持坚定表情，旁人肃然注视并确认决心。" },
  ],
};

function fixture() {
  upsertProfile({ id: "text-codex-local", label: "测试 Codex 文本", capability: "text", adapter: "codex-agent", config: {} });
  upsertProfile({ id: "image-codex-local", label: "测试 Codex 生图（仅排队）", capability: "image", adapter: "codex-image-agent", config: {}, features: { supportsMultiReference: true } });
  const drama = createDrama({ title: "安全拒绝测试", enginePreferences: { automationMode: "codex", "kernel.engine.pipeline.text": "text-codex-local" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "起誓", sourceScript: "苏昭宁坚定起誓。" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "起誓", durationMs: 10_000 });
  const spec = { manualPrompt: "苏昭宁用剑刺手掌起誓", firstFrame: "举剑", lastFrame: "手掌受伤后起誓",
    beats: [{ startSec: 0, endSec: 10, action: "剑刺入手掌" }], actionTimeline: "刺手掌特写",
    dialogue: [{ speaker: "苏昭宁", line: "我绝不退让。", startSec: 0, endSec: 4 }],
    narration: [], autoReview: { keyframe: { status: "fail" } }, videoPromptContract: { sourceSignature: "old" } };
  updateShot(shot.id, { prompt: spec.manualPrompt, keyframePrompt: "苏昭宁用剑刺手掌的四格图", videoPrompt: "剑刺入手掌特写", specJson: toJson(spec) });
  return { drama, episode, shot: getShot(shot.id)! };
}

async function tick() {
  await tickEpisodePipelines("http://127.0.0.1:1");
  await new Promise((resolve) => setTimeout(resolve, 25));
}
function pipelineState(episodeId: string) {
  return JSON.parse(get<{ state_json: string }>("SELECT state_json FROM episode_pipelines WHERE episode_id=?", episodeId)!.state_json);
}
function blockFixture() {
  const { drama, episode, shot } = fixture();
  startEpisodePipeline(episode.id, { executionMode: "end-to-end" });
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id<>?", episode.id);
  const at = new Date().toISOString();
  const signature = keyframeInputSignature(shot);
  const jobId = `job_refused_${shot.id}`;
  run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,error_json,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, jobId, drama.id, "image", "image-codex-local", "{}", "shot", shot.id,
    toJson({ prompt: shot.keyframePrompt, options: { keyframeSourceSignature: signature } }), "failed",
    toJson({ code: "CODEX_IMAGE_FILE_MISSING", message: `未找到图片。Codex 返回：${refusal}` }), at);
  run("UPDATE episode_pipelines SET status='running',stage='generate-keyframes',active_job_id=NULL,state_json=? WHERE episode_id=?", toJson({}), episode.id);
  return { drama, episode, shot, jobId };
}

test("仅明确的自伤/行刑图像安全拒绝触发；缺文件、其他安全错误、否定句均不触发", () => {
  assert.equal(isSelfHarmExecutionImageRefusal(refusal), true);
  assert.equal(isSelfHarmExecutionImageRefusal("请求因自残画面，遭图片安全策略拒绝。"), true);
  for (const text of ["未找到图片，请求描述中有自伤和行刑", "网络超时", "图像安全系统拦截了商标画面",
    "自伤画面没有被图像安全系统拦截", "自伤画面未触发图像安全系统拒绝"]) {
    assert.equal(isSelfHarmExecutionImageRefusal(text), false, text);
  }
  const long = "诊断信息".repeat(200) + refusal;
  const error = missingCodexImageError("test-thread", long);
  assert.equal(error.code, "IMAGE_SAFETY_REFUSED");
  assert.equal(error.retryable, false);
  assert.ok(error.message.endsWith(long));
  assert.equal(missingCodexImageError("test-thread", "网络失败，没有生成文件").code, "CODEX_IMAGE_FILE_MISSING");
});

test("改编验证拒绝换词直绘、缺格、越界时间及擅改剧情；禁画说明本身不误报", () => {
  assert.equal(parseSafetyAdaptation(JSON.stringify(plan), 10_000).ok, true);
  assert.equal(directHarmPresentationIssue("禁止刺手掌、禁止血腥特写"), undefined);
  assert.ok(directHarmPresentationIssue("禁止血腥特写，但剑刺入手掌"));
  assert.equal(parseSafetyAdaptation(JSON.stringify({ ...plan, visualDescription: "用利刃刺入手掌，镜头不拍伤口。" }), 10_000).ok, false);
  assert.equal(parseSafetyAdaptation(JSON.stringify({ ...plan, panels: plan.panels.slice(1) }), 10_000).ok, false);
  assert.equal(parseSafetyAdaptation(JSON.stringify({ ...plan, beats: [{ startSec: 0, endSec: 11, action: "表情反应" }] }), 10_000).ok, false);
  const human = parseSafetyAdaptation(JSON.stringify({ ...plan, requiresHuman: true, reason: "必须改变前镜尾帧" }), 10_000);
  assert.equal(human.ok, false);
  if (!human.ok) assert.equal(human.requiresHuman, true);
});

test("改编同步确认分镜与视频动态依据，原版留档、对白时间不变，旧动作不再注入", () => {
  const { shot } = fixture();
  const parsed = parseSafetyAdaptation(JSON.stringify(plan), shot.durationMs);
  assert.ok(parsed.ok);
  const patch = safetyAdaptationPatch(shot, parsed.plan, "job_original", refusal, new Date().toISOString());
  const changed = updateShot(shot.id, { ...patch, keyframePrompt: buildCompositeKeyframePrompt("3:4", plan.panels) })!;
  const spec = JSON.parse(changed.specJson);
  assert.deepEqual(spec.dialogue, JSON.parse(shot.specJson).dialogue);
  assert.equal(spec.autoReview, undefined);
  assert.equal(spec.actionTimeline, undefined);
  assert.equal(spec.videoPromptContract, undefined);
  assert.equal(changed.videoPrompt, "");
  assert.equal(currentSafetyAdaptation(changed)?.original.prompt, shot.prompt);
  assert.equal(currentSafetyAdaptation(changed)?.original.videoPrompt, shot.videoPrompt);
  assert.match(safetyPresentationGuard(changed), /不能因为未直绘伤害而要求返工/);
  assert.doesNotMatch(JSON.stringify(videoStory(changed)), /刺入|刺手掌/);
  assert.doesNotMatch(videoStoryContext(changed, "3:4"), /用剑刺手掌/);
  const request = prepareShotPromptRequest(shot.id, "keyframe");
  assert.ok(request.ok);
  assert.doesNotMatch(request.request.prompt, /用剑刺手掌/);
  const written = parseShotPromptOutput(shot.id, "keyframe", JSON.stringify({ prompt: "四格", panels: plan.panels }));
  assert.ok(written.ok);
  assert.match(written.result.prompt, /已确认的非直接伤害镜头表达/);
  assert.equal(currentSafetyAdaptation({ ...changed, prompt: "人工已另改新版本" }), undefined);
});

test("最终生成请求排除改编前驳回，仍吸收新反馈；恢复危险动作时在付费前拦截", async () => {
  const { shot } = fixture();
  const old = addRejection({ targetType: "shot", targetId: shot.id, reason: "必须恢复用剑刺入手掌特写" });
  assert.ok(old.ok);
  run("UPDATE asset_rejections SET created_at=? WHERE id=?", "2026-01-01T00:00:00.000Z", old.rejection.id);
  const parsed = parseSafetyAdaptation(JSON.stringify(plan), shot.durationMs); assert.ok(parsed.ok);
  const patch = safetyAdaptationPatch(shot, parsed.plan, "original", refusal, new Date().toISOString());
  updateShot(shot.id, { ...patch, keyframePrompt: buildCompositeKeyframePrompt("3:4", plan.panels) });
  const response = await api.request(`/shots/${shot.id}/generate`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ capability: "image", profileId: "image-codex-local" }) });
  const json = await response.json() as { ok: boolean; error?: { message: string }; job?: { id: string } };
  assert.equal(json.ok, true, JSON.stringify(json));
  const actual = get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", json.job!.id)!;
  assert.doesNotMatch(JSON.parse(actual.input_json).prompt, /恢复用剑刺入手掌/);
  assert.match(JSON.parse(actual.input_json).prompt, /已确认的非直接伤害镜头表达/);
  const fresh = addRejection({ targetType: "shot", targetId: shot.id, reason: "本镜人物衣服颜色要保持红色" });
  assert.ok(fresh.ok);
  run("UPDATE asset_rejections SET created_at=? WHERE id=?", "2099-01-01T00:00:00.000Z", fresh.rejection.id);
  const writing = prepareShotPromptRequest(shot.id, "keyframe"); assert.ok(writing.ok);
  assert.match(writing.request.prompt, /保持红色/);
  const bad = await api.request(`/shots/${shot.id}/generate`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ capability: "image", profileId: "image-codex-local", prompt: "苏昭宁用剑刺入手掌特写" }) });
  const blocked = await bad.json() as { error: { code: string } };
  assert.equal(blocked.error.code, "IMAGE_SAFETY_PRESENTATION_INVALID");
  assert.equal(get<{ count: number }>("SELECT COUNT(*) AS count FROM jobs WHERE target_id=? AND capability='image'", shot.id)?.count, 1);
  setRejectionResolved(fresh.rejection.id, true);
});

test("旧版无签名 QC 不得要求恢复直接伤害，但改编后的新 QC 仍用于修正", () => {
  const { drama, shot } = fixture();
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path: "test-image.png", bytes: 1, sha256: "test-legacy-qc" });
  const report = { version: "keyframe-image-qc-v2", overall: "fail", score: 20,
    summary: "旧版", hardIssues: ["必须恢复用剑刺入手掌"], warnings: [], feedback: "拍清刺手掌", checkedAt: "2026-01-01T00:00:00.000Z", referenceManifest: "" };
  run(`INSERT INTO keyframe_image_qc (asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at,finished_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, asset.id, shot.id, "failed", toJson(report), "[]", "text-codex-local", report.checkedAt, report.checkedAt, report.checkedAt);
  const parsed = parseSafetyAdaptation(JSON.stringify(plan), shot.durationMs); assert.ok(parsed.ok);
  updateShot(shot.id, { ...safetyAdaptationPatch(shot, parsed.plan, "original", refusal, new Date().toISOString()),
    keyframePrompt: buildCompositeKeyframePrompt("3:4", plan.panels) });
  const writing = prepareShotPromptRequest(shot.id, "keyframe"); assert.ok(writing.ok);
  assert.doesNotMatch(writing.request.prompt, /恢复用剑刺入手掌/);
  run("UPDATE keyframe_image_qc SET report_json=?,finished_at=?,updated_at=? WHERE asset_id=?",
    toJson({ ...report, hardIssues: ["人物衣装颜色错误"], feedback: "衣装应保持红色" }), "2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z", asset.id);
  const fresh = prepareShotPromptRequest(shot.id, "keyframe"); assert.ok(fresh.ok);
  assert.match(fresh.request.prompt, /衣装应保持红色/);
});

test("原失败任务指针丢失仍接回安全拒绝；只创建文本改编、不再次提交原图、不跳过", async () => {
  const { episode, shot, jobId } = blockFixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("安全拒绝不允许调用再次生图 API"); };
  try {
    for (let index = 0; index < 4 && !getEpisodePipeline(episode.id)?.activeJobId; index++) await tick();
    const planning = getEpisodePipeline(episode.id)!;
    assert.equal(planning.status, "running");
    assert.ok(planning.activeJobId, planning.message);
    assert.equal(planning.keyframeBlocks[0]?.category, IMAGE_SAFETY_CATEGORY);
    const textJob = get<{ capability: string; input_json: string; profile_id: string }>("SELECT capability,input_json,profile_id FROM jobs WHERE id=?", planning.activeJobId)!;
    assert.equal(textJob.capability, "text");
    assert.equal(textJob.profile_id, "text-codex-local");
    assert.match(JSON.parse(textJob.input_json).prompt, /必须改变实际画面表达/);
    assert.equal(JSON.parse(textJob.input_json).options.autoApplyPrompt, false);
    run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=? WHERE id=?", toJson({ kind: "text", text: JSON.stringify(plan) }), new Date().toISOString(), planning.activeJobId);
    await tick();
    const changed = getEpisodePipeline(episode.id)!;
    assert.equal(changed.keyframeBlocks.length, 0, changed.message);
    assert.equal(changed.counts.keyframes, 0, "改编不能伪称已生成或通过质量门禁");
    assert.equal(getShot(shot.id)?.videoPrompt, "");
    assert.equal(currentSafetyAdaptation(getShot(shot.id)!)?.sourceJobId, jobId);
    assert.equal(pipelineState(episode.id).keyframeSafetyAttempts[shot.id].attempts, 1);
    assert.deepEqual(pipelineState(episode.id).skippedTasks ?? {}, {});
    assert.equal(get<{ count: number }>("SELECT COUNT(*) AS count FROM jobs WHERE target_id=? AND capability='image'", shot.id)?.count, 1);
  } finally { globalThis.fetch = originalFetch; pauseEpisodePipeline(episode.id); }
});

test("安全改编连续两轮无效后明确交人工，不能无限生图或误判关键帧完成", async () => {
  const { episode, shot } = blockFixture();
  for (let attempt = 1; attempt <= 2; attempt++) {
    for (let index = 0; index < 4 && !getEpisodePipeline(episode.id)?.activeJobId; index++) await tick();
    const active = getEpisodePipeline(episode.id)!;
    assert.ok(active.activeJobId, active.message);
    run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=? WHERE id=?",
      toJson({ kind: "text", text: JSON.stringify({ ...plan, visualDescription: "仍然用剑刺入手掌" }) }), new Date().toISOString(), active.activeJobId);
    await tick();
  }
  await tick();
  const stopped = getEpisodePipeline(episode.id)!;
  assert.equal(stopped.status, "attention", stopped.message);
  assert.equal(stopped.error?.code, "IMAGE_SAFETY_ADAPTATION_REQUIRED");
  assert.equal(stopped.keyframePhaseComplete, false);
  assert.match(stopped.message, /2 次自动重规划上限/);
  assert.equal(getShot(shot.id)?.prompt, shot.prompt, "无效方案不得先落库");
  assert.equal(get<{ count: number }>("SELECT COUNT(*) AS count FROM jobs WHERE target_id=? AND capability='image'", shot.id)?.count, 1);
  assert.equal(get<{ count: number }>("SELECT COUNT(*) AS count FROM jobs WHERE target_id=? AND capability='text'", shot.id)?.count, 2);
  resumeEpisodePipeline(episode.id);
  assert.equal(pipelineState(episode.id).keyframeSafetyAttempts[shot.id].attempts, 2, "恢复不能重置安全预算");
  pauseEpisodePipeline(episode.id);
});

test("无法保留剧情立即要求人工；暂停期间以及人工改稿后旧任务不能覆盖", async () => {
  const { episode, shot } = blockFixture();
  for (let index = 0; index < 4 && !getEpisodePipeline(episode.id)?.activeJobId; index++) await tick();
  const activeId = getEpisodePipeline(episode.id)!.activeJobId!;
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: JSON.stringify(plan) }), activeId);
  pauseEpisodePipeline(episode.id);
  await tick();
  assert.equal(getShot(shot.id)?.prompt, shot.prompt);
  updateShot(shot.id, { prompt: "人工确认的全新表情镜头" });
  run("UPDATE episode_pipelines SET status='running' WHERE episode_id=?", episode.id);
  await tick();
  assert.equal(getShot(shot.id)?.prompt, "人工确认的全新表情镜头");
  pauseEpisodePipeline(episode.id);

  const next = blockFixture();
  for (let index = 0; index < 4 && !getEpisodePipeline(next.episode.id)?.activeJobId; index++) await tick();
  const humanJob = getEpisodePipeline(next.episode.id)!.activeJobId!;
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: JSON.stringify({ ...plan, requiresHuman: true, reason: "必须修改已优选前镜" }) }), humanJob);
  await tick(); await tick();
  assert.equal(getEpisodePipeline(next.episode.id)?.status, "attention");
  assert.equal(pipelineState(next.episode.id).keyframeSafetyAttempts[next.shot.id].attempts, 1);
  assert.equal(pipelineState(next.episode.id).keyframeSafetyAttempts[next.shot.id].requiresHuman, true);
  assert.equal(get<{ count: number }>("SELECT COUNT(*) AS count FROM jobs WHERE target_id=? AND capability='text'", next.shot.id)?.count, 1);
  pauseEpisodePipeline(next.episode.id);
});
