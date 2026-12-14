import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDir = mkdtempSync(join(tmpdir(), "starforge-video-dynamics-"));
process.env.KERNEL_DATA_DIR = testDir;
const { db, all, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, selectAsset, updateShot, updateDrama } = await import("../domain.ts");
const { addRejection, setRejectionResolved } = await import("../assets/asset-items.ts");
const { prepareShotPromptRequest, applyShotPromptResult, parseShotPromptOutput, videoPromptIssues, stripManagedVideoPrompt } = await import("./prompt-writer.ts");
const { videoSourceSignature, videoFeedbackContext, videoPromptReadiness, recordVideoRepairScope } = await import("./video-prompt-contract.ts");
const { buildReferencePackingManifest } = await import("./reference-packer.ts");
const { api } = await import("../api.ts");
const { upsertProfile, getProfile } = await import("../providers/registry.ts");
const { tick: tickWorker, getJobExecution, recoverInterruptedLocalJobs } = await import("../engine/runner.ts");
const { tickVideoPromptAudits } = await import("./video-prompt-audit.ts");
const { videoPromptAuditTask } = await import("./video-prompt-audit.ts");
const { PENDING_VIDEO_AUDIT_PREDICATE } = await import("../performance/input-revision.ts");
const { withJobBusinessOwner } = await import("../engine/job-business-owner.ts");
const { runAutoReview } = await import("../workflow/auto-review.ts");
const { getEpisodePipeline, startEpisodePipeline, tickEpisodePipelines } = await import("../pipeline/episode-pipeline.ts");

after(() => { db.close(); rmSync(testDir, { recursive: true, force: true }); });

function fixture(title = "独立视频写作") {
  const drama = createDrama({ title, enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, title: "E01" });
  const shot = createShot({ episodeId: episode.id, title: "开门", durationMs: 10_000,
    prompt: "沈雾白推开门，回头说话。",
    specJson: toJson({ firstFrame: "沈雾白扶着门把手", lastFrame: "门打开，她回头",
      camera: "原位中景，确认分镜允许切到背面",
      dialogue: [{ speaker: "沈雾白", line: "门开了。", startSec: 2, endSec: 4 }],
      narration: [{ line: "她终于回来了。", startSec: 6, endSec: 8 }] }) });
  const path = join(testDir, `${shot.id}.png`);
  writeFileSync(path, "fixture image; no generation");
  const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path, bytes: 28, sha256: shot.id });
  selectAsset(shot.id, image.id);
  return { drama, episode, shot, image };
}

const output = "【0-2秒｜接触】沈雾白转动门把，门缝打开。\n【2-5秒｜推进】她推门并回头，2-4秒沈雾白说「门开了。」（用于口型，不出字幕）。\n【5-10秒｜结果】门已打开，确认分镜切到背面；6-8秒画外旁白「她终于回来了。」（不做人物口型）。";

test("视频输入不读取生图文本或四格文字，准备请求无数据库副作用", () => {
  const { shot } = fixture();
  updateShot(shot.id, { keyframePrompt: "旧图修正：全部换红衣；请加凤冠", keyframePanels: [] });
  const before = getShot(shot.id)!;
  const signature = videoSourceSignature(before);
  const prepared = prepareShotPromptRequest(shot.id, "video");
  assert.equal(prepared.ok, true);
  if (!prepared.ok) return;
  assert.doesNotMatch(prepared.request.prompt, /全部换红衣|请加凤冠|四格各自对应的秒数区间/u);
  assert.match(prepared.request.prompt, /沈雾白推开门/u);
  assert.deepEqual(getShot(shot.id), before);
  updateShot(shot.id, { keyframePrompt: "纯粹生图改稿", keyframePanels: [
    { position: "左上", role: "First", description: "图片版本的细节，不是视频剧情" } as never,
  ] });
  assert.equal(videoSourceSignature(getShot(shot.id)!), signature);
});

test("自然三阶段可通过；旧四格也兼容，不允许漏时段、改台词或缺旁白口型规则", () => {
  const { shot } = fixture();
  assert.deepEqual(videoPromptIssues(output, shot), []);
  const legacy = output.replace("【0-2秒｜接触】", "【0-2秒｜关键帧区域：左上 First】");
  assert.deepEqual(videoPromptIssues(legacy, shot), []);
  assert.ok(videoPromptIssues(output.replace("【2-5秒", "【3-5秒"), shot).length);
  assert.ok(videoPromptIssues(output.replace("门开了。", "门关了。"), shot).some((item) => item.includes("台词")));
  assert.ok(videoPromptIssues(output + "再次说「门开了。」", shot).some((item) => item.includes("重复")));
  assert.ok(videoPromptIssues(output.replace("不做人物口型", "做人物口型"), shot).some((item) => item.includes("口型")));
});

test("图片驳回不污染视频；有效视频问题去重、只作为改写输入，不粘到正文", () => {
  const { drama, shot } = fixture();
  const badImage = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", path: "bad.png", mime: "image/png", bytes: 1, sha256: "bad" });
  addRejection({ targetType: "shot", targetId: shot.id, assetId: badImage.id, reason: "红衣颜色错误" });
  const video = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", path: "bad.mp4", mime: "video/mp4", bytes: 1, sha256: "video" });
  const a = addRejection({ targetType: "shot", targetId: shot.id, assetId: video.id, reason: "推门方向错误。" });
  const b = addRejection({ targetType: "shot", targetId: shot.id, assetId: video.id, reason: "推门方向错误！" });
  assert.equal(a.ok && b.ok, true);
  const feedback = videoFeedbackContext(getShot(shot.id)!);
  assert.doesNotMatch(feedback, /红衣颜色错误/u);
  assert.equal(feedback.match(/推门方向错误/gu)?.length, 1);
  const parsed = parseShotPromptOutput(shot.id, "video", JSON.stringify({ prompt: output }));
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.doesNotMatch(parsed.result.prompt, /推门方向错误|必须优先规避/u);
  if (a.ok && b.ok) { setRejectionResolved(a.rejection.id, true); setRejectionResolved(b.rejection.id, true); }
  assert.equal(videoFeedbackContext(getShot(shot.id)!), "");
});

test("旧文本任务不得覆盖新剧情/新优选图；重复轮询自身写回不误判", () => {
  const { drama, shot } = fixture();
  const request = prepareShotPromptRequest(shot.id, "video");
  assert.equal(request.ok, true);
  if (!request.ok) return;
  const opts = { videoSourceSignature: request.request.videoSourceSignature, videoReferenceManifest: request.request.videoReferenceManifest };
  assert.equal(applyShotPromptResult(shot.id, "video", JSON.stringify({ prompt: output }), opts).ok, true);
  assert.equal(videoPromptReadiness(getShot(shot.id)!).ready, true);
  assert.equal(applyShotPromptResult(shot.id, "video", JSON.stringify({ prompt: output }), opts).ok, true);
  const image2 = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", path: "new.png", mime: "image/png", bytes: 1, sha256: "new" });
  selectAsset(shot.id, image2.id);
  assert.equal(videoPromptReadiness(getShot(shot.id)!).ready, false);
  const stale = applyShotPromptResult(shot.id, "video", JSON.stringify({ prompt: output }), opts);
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.error.code, "VIDEO_PROMPT_SOURCE_CHANGED");
  updateShot(shot.id, { prompt: "当前剧情变更，角色不再推门" });
  assert.equal(applyShotPromptResult(shot.id, "video", JSON.stringify({ prompt: output }), opts).ok, false);
});

test("剧情/参考错误拦截付费；技术错误不进入创作输入；改稿后旧意见不强灌", () => {
  const { drama, shot } = fixture();
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", path: "rejected.mp4", bytes: 1, mime: "video/mp4", sha256: "r" });
  const rejected = addRejection({ targetType: "shot", targetId: shot.id, assetId: asset.id, reason: "服务器回收超时" });
  assert.equal(rejected.ok, true); if (!rejected.ok) return;
  recordVideoRepairScope(shot.id, rejected.rejection.id, "technical");
  assert.equal(videoFeedbackContext(getShot(shot.id)!), "");
  assert.equal(videoPromptReadiness(getShot(shot.id)!).ready, true);
  recordVideoRepairScope(shot.id, rejected.rejection.id, "story");
  assert.equal(videoPromptReadiness(getShot(shot.id)!).ready, false);
  recordVideoRepairScope(shot.id, rejected.rejection.id, "motion");
  updateShot(shot.id, { prompt: "已确认删除推门动作" });
  assert.equal(videoFeedbackContext(getShot(shot.id)!), "");
});

test("视频历史系统区块从提交正文剥离，物理参考位短映射不丢分区", () => {
  const legacy = output + "\n【跨镜头资产固定属性（不得随构图或镜头变化）】\n一千字属性\n【系统自动审核修正·开始】\n旧图左下错误\n【系统自动审核修正·结束】";
  assert.equal(stripManagedVideoPrompt(legacy), output);
  const manifest = buildReferencePackingManifest({ logicalCount: 3, maxReferences: 5, strategy: "individual", slots: [
    { key: "keyframe", kind: "original", role: "keyframe", label: "关键帧", members: [{ label: "A", title: "本镜总图", role: "keyframe" }] },
    { key: "character", kind: "board", role: "character-board", label: "人物板", members: [{ label: "FACE", title: "沈雾白", role: "character" }, { label: "LOOK", title: "沈雾白全身", role: "character" }] },
  ] } as never, "图片", true);
  assert.match(manifest, /图片1：A=本镜总图/u);
  assert.match(manifest, /图片2：FACE=沈雾白.*LOOK=沈雾白全身/u);
  assert.ok(manifest.length < 400);
});

upsertProfile({ id: "text-codex-local", label: "测试Codex", capability: "text", adapter: "codex-agent", enabled: true,
  priority: 1, config: {}, transfer: { dataClasses: ["prompt", "referenceImage"], payloadShape: "json-inline" }, features: {} });

test("API动作驳回只排队文字任务，不取消关键帧、不生成图片视频；技术问题不排队", async () => {
  const { drama, shot, image } = fixture();
  const video = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", path: "bad-api.mp4", mime: "video/mp4", bytes: 1, sha256: "api" });
  const response = await api.request(`/shots/${shot.id}/assets/${video.id}/reject`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "口型过早", repairScope: "motion" }) });
  const body = await response.json() as any;
  assert.equal(response.status, 201);
  assert.equal(body.remediation?.target, "video");
  assert.equal(body.remediation?.job?.capability, "text");
  assert.equal(get<{ selected: number }>("SELECT selected FROM assets WHERE id=?", image.id)?.selected, 1);
  assert.equal(get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=? AND capability IN ('image','video')", shot.id)?.n, 0);
  const before = get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=?", shot.id)?.n;
  await api.request(`/shots/${shot.id}/assets/${video.id}/reject`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "下载失败", repairScope: "technical" }) });
  assert.equal(get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=?", shot.id)?.n, before);
  assert.equal(get<{ selected: number }>("SELECT selected FROM assets WHERE id=?", image.id)?.selected, 1);
});

process.env.VIDEO_PROMPT_TEST_KEY = "fixture-not-a-real-key";
upsertProfile({ id: "text-deepseek", label: "假DeepSeek（无网络）", capability: "text", adapter: "deepseek-chat", enabled: true, secretRef: "VIDEO_PROMPT_TEST_KEY",
  priority: 1, config: { baseUrl: "http://review.invalid/v1", model: "test" },
  transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" }, features: {} });
function mockReview(pass: boolean) {
  return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
    status: pass ? "pass" : "fail", score: pass ? 95 : 40, issues: pass ? [] : ["推门方向须朝外"], feedback: pass ? "" : "推门朝外，保持回头对白时段",
    findings: pass ? [] : [actionFinding("推门方向须朝外", "推门朝外，保持回头对白时段")],
  }) } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
}
function actionFinding(message: string, instruction: string) {
  return { ruleId: "STORY_STATE", applicability: "applicable", condition: "确认分镜要求向外推门", severity: "error", message,
    evidence: [{ sourceId: "artifact", location: "动作正文的推门段", observation: "正文动作方向与确认向外推门不符" }],
    expected: "向外推门且保持原对白时段", repair: { action: "rewrite-prompt", instruction } };
}
function completeTextJob(id: string, text = output) {
  run("UPDATE jobs SET status='succeeded', output_json=? WHERE id=?", toJson({ kind: "text", text: JSON.stringify({ prompt: text }) }), id);
}

test("凤阙短句误判修复：复用已有候选进入独立审核，不重写、不付费生视频", async () => {
  const { drama, shot } = fixture("凤阙完整台词回归");
  updateDrama(drama.id, { enginePreferences: { automationMode: "deepseek", "kernel.engine.video-prompt.text": "text-deepseek" } });
  updateShot(shot.id, { durationMs: 15_000, specJson: toJson({ dialogue: [
    { speaker: "苏昭宁", line: "爹。", startSec: 4, endSec: 5 },
    { speaker: "苏靖", line: "那记得先告诉爹。爹看看能不能替你把罪顶了。", startSec: 10, endSec: 15 },
  ], narration: [] }) });
  const candidate = "【0-5秒｜相拥】苏昭宁对白（4-5秒）：「爹。」\n【5-10秒｜倾听】两人保持相拥。\n【10-15秒｜承诺】苏靖对白（10-15秒）：「那记得先告诉爹。爹看看能不能替你把罪顶了。」";
  const queued = await (await api.request(`/shots/${shot.id}/write-prompt`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ target: "video", profileId: "text-deepseek" }) })).json() as any;
  completeTextJob(queued.job.id, candidate);
  const path = `/shots/${shot.id}/write-prompt/codex/${queued.job.id}`;
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (input) => {
    assert.match(String(input), /^http:\/\/review.invalid\//u);
    calls++;
    return mockReview(true);
  };
  try {
    const review = await (await api.request(path, { method: "POST" })).json() as any;
    assert.equal(review.status, "queued");
    assert.equal(review.job.id, queued.job.id);
    assert.equal(review.auditJob.capability, "text");
    await tickWorker(() => {}, "external-text");
    const done = await (await api.request(path, { method: "POST" })).json() as any;
    assert.equal(done.status, "succeeded");
    assert.equal(done.job.id, queued.job.id);
    assert.match(done.result.prompt, /那记得先告诉爹。/u);
    await api.request(path, { method: "POST" });
    assert.equal(calls, 1);
    assert.equal(get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=? AND json_extract(input_json,'$.options.promptTarget')='video' AND coalesce(json_extract(input_json,'$.options.taskRole'),'')<>'video-prompt-audit'", shot.id)?.n, 1);
    assert.equal(get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=? AND capability IN ('image','video')", shot.id)?.n, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("手动视频写作复审失败→正文重写→再次复审；重复轮询只审一次、不提前写回", async () => {
  const { drama, shot } = fixture("手动复审闭环");
  updateDrama(drama.id, { enginePreferences: { automationMode: "deepseek", "kernel.engine.video-prompt.text": "text-deepseek" } });
  const queued = await api.request(`/shots/${shot.id}/write-prompt`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ target: "video", profileId: "text-deepseek" }) });
  const first = await queued.json() as any;
  assert.equal(first.mode, "background", JSON.stringify(first));
  completeTextJob(first.job.id);
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (input) => {
    assert.match(String(input), /^http:\/\/review.invalid\//u);
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return mockReview(calls > 1);
  };
  try {
    const path = `/shots/${shot.id}/write-prompt/codex/${first.job.id}`;
    const [a, b] = await Promise.all([api.request(path, { method: "POST" }), api.request(path, { method: "POST" })]);
    const retry = await a.json() as any, sameRetry = await b.json() as any;
    assert.equal(retry.status, "queued");
    assert.equal(retry.auditJob.id, sameRetry.auditJob.id);
    assert.equal(calls, 0);
    await tickWorker(() => {}, "external-text");
    const rewritten = await (await api.request(path, { method: "POST" })).json() as any;
    assert.equal(rewritten.status, "retrying");
    assert.equal(calls, 1);
    retry.job = rewritten.job;
    const input = get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", retry.job.id)!;
    assert.match(input.input_json, /推门朝外/u);
    assert.equal(getShot(shot.id)?.videoPrompt, "");
    completeTextJob(retry.job.id, output.replace("她推门并回头", "她将门朝外推开并回头"));
    const passed = await api.request(`/shots/${shot.id}/write-prompt/codex/${retry.job.id}`, { method: "POST" });
    assert.equal((await passed.json() as any).status, "queued");
    await tickWorker(() => {}, "external-text");
    const done = await (await api.request(`/shots/${shot.id}/write-prompt/codex/${retry.job.id}`, { method: "POST" })).json() as any;
    assert.equal(done.status, "succeeded");
    assert.doesNotMatch(done.result.prompt, /系统自动审核修正|推门方向须朝外/u);
    await api.request(`/shots/${shot.id}/write-prompt/codex/${retry.job.id}`, { method: "POST" });
    assert.equal(calls, 2);
    assert.equal(getShot(shot.id)?.videoPrompt, "");
  } finally { globalThis.fetch = originalFetch; }
});

test("自动化视频文字审核失败不直接付费；吸收意见重写后复审成功才推进", async () => {
  const { drama, episode, shot } = fixture("自动复审闭环");
  updateDrama(drama.id, { enginePreferences: { automationMode: "deepseek", "kernel.engine.pipeline.text": "text-deepseek" } });
  startEpisodePipeline(episode.id, { resplitPolicy: "continue", automationMode: "deepseek", textProfileId: "text-deepseek", autoReviewEnabled: true });
  run("UPDATE episode_pipelines SET status='running',stage='write-video-prompts',state_json='{}' WHERE episode_id=?", episode.id);
  const originalFetch = globalThis.fetch;
  let audits = 0, paid = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("http://review.invalid/")) { audits++; return mockReview(audits > 1); }
    if (url.includes("/generate")) { paid++; throw new Error("禁止付费生成"); }
    assert.match(url, /^http:\/\/fixture.local\/api\//u);
    return api.request(url.replace("/api/", "/"), init);
  };
  const tick = async () => {
    await tickEpisodePipelines("http://fixture.local");
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (get("SELECT id FROM jobs WHERE status='queued' AND json_extract(input_json,'$.options.taskRole')='video-prompt-audit' AND target_id=?", shot.id)) {
      await tickWorker(() => {}, "external-text");
      await tickEpisodePipelines("http://fixture.local");
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  };
  try {
    await tick();
    let job = getEpisodePipeline(episode.id)?.activeJobId;
    assert.ok(job, JSON.stringify(getEpisodePipeline(episode.id)));
    completeTextJob(job);
    await tick();
    assert.equal(getEpisodePipeline(episode.id)?.stage, "write-video-prompts");
    assert.equal(videoPromptReadiness(getShot(shot.id)!).ready, false);
    assert.doesNotMatch(getShot(shot.id)!.videoPrompt, /系统自动审核修正|推门方向须朝外/u);
    await tick();
    job = getEpisodePipeline(episode.id)?.activeJobId;
    assert.ok(job);
    assert.match(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", job)!.input_json, /推门朝外/u);
    completeTextJob(job, output.replace("她推门并回头", "她将门朝外推开并回头"));
    await tick();
    await tick();
    assert.equal(getEpisodePipeline(episode.id)?.stage, "generate-videos");
    assert.equal(videoPromptReadiness(getShot(shot.id)!).ready, true);
    assert.equal(audits, 2);
    assert.equal(paid, 0);
  } finally { globalThis.fetch = originalFetch; run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", episode.id); }
});

test("两次自动改写仍未通过时明确待处理，不绕过审核、不付费抽片", async () => {
  const { drama, episode, shot } = fixture("复审次数上限");
  updateDrama(drama.id, { enginePreferences: { automationMode: "deepseek", "kernel.engine.pipeline.text": "text-deepseek" } });
  startEpisodePipeline(episode.id, { resplitPolicy: "continue", automationMode: "deepseek", textProfileId: "text-deepseek", autoReviewEnabled: true });
  run("UPDATE episode_pipelines SET status='running',stage='write-video-prompts',state_json='{}' WHERE episode_id=?", episode.id);
  const originalFetch = globalThis.fetch;
  let audits = 0, paid = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("http://review.invalid/")) { audits++; return mockReview(false); }
    if (url.includes("/generate")) { paid++; throw new Error("禁止付费生成"); }
    assert.match(url, /^http:\/\/fixture.local\/api\//u);
    return api.request(url.replace("/api/", "/"), init);
  };
  const tick = async () => {
    await tickEpisodePipelines("http://fixture.local");
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (get("SELECT id FROM jobs WHERE status='queued' AND json_extract(input_json,'$.options.taskRole')='video-prompt-audit' AND target_id=?", shot.id)) {
      await tickWorker(() => {}, "external-text");
      await tickEpisodePipelines("http://fixture.local");
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  };
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      await tick();
      const job = getEpisodePipeline(episode.id)?.activeJobId;
      assert.ok(job, JSON.stringify(getEpisodePipeline(episode.id)));
      completeTextJob(job);
      await tick();
    }
    await tick();
    assert.equal(getEpisodePipeline(episode.id)?.status, "attention");
    assert.equal(getEpisodePipeline(episode.id)?.error?.code, "VIDEO_PROMPT_REPAIR_REQUIRED");
    assert.equal(audits, 3);
    assert.equal(paid, 0);
  } finally { globalThis.fetch = originalFetch; run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", episode.id); }
});

test("生视频前依据变化返回文字重写阶段，不以旧提示词付费提交", async () => {
  const { drama, episode, shot } = fixture("付费前版本复核");
  const prepared = prepareShotPromptRequest(shot.id, "video");
  assert.equal(prepared.ok, true);
  if (!prepared.ok) return;
  assert.equal(applyShotPromptResult(shot.id, "video", JSON.stringify({ prompt: output }), {
    videoSourceSignature: prepared.request.videoSourceSignature, videoReferenceManifest: prepared.request.videoReferenceManifest,
  }).ok, true);
  updateShot(shot.id, { prompt: "已确认开门方向朝外，回头说话" });
  updateDrama(drama.id, { enginePreferences: { automationMode: "deepseek", "kernel.engine.pipeline.text": "text-deepseek" } });
  startEpisodePipeline(episode.id, { resplitPolicy: "continue", automationMode: "deepseek", textProfileId: "text-deepseek" });
  run("UPDATE episode_pipelines SET status='running',stage='generate-videos',state_json='{}' WHERE episode_id=?", episode.id);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("依据变化不应提交任务或付费调用"); };
  try {
    await tickEpisodePipelines("http://fixture.local");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(getEpisodePipeline(episode.id)?.stage, "write-video-prompts");
    assert.equal(getEpisodePipeline(episode.id)?.activeJobId, null);
  } finally { globalThis.fetch = originalFetch; run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", episode.id); }
});

function completeAudit(id: string, pass = true) {
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text",
    text: JSON.stringify({ status: pass ? "pass" : "fail", score: pass ? 96 : 30,
      issues: pass ? [] : ["动作方向错误"], feedback: pass ? "" : "朝外推门",
      findings: pass ? [] : [actionFinding("动作方向错误", "朝外推门")] }) }), id);
}
async function codexCandidate() {
  const f = fixture("Codex审核恢复");
  const queued = await (await api.request(`/shots/${f.shot.id}/write-prompt/codex`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ target: "video", profileId: "text-codex-local" }) })).json() as any;
  completeTextJob(queued.job.id);
  return { ...f, jobId: queued.job.id, path: `/shots/${f.shot.id}/write-prompt/codex/${queued.job.id}` };
}

test("已完成复审的手动候选切页恢复：父子 GET 都返回正文，不推进、不写库、不新增任务", async () => {
  const f = await codexCandidate();
  const pending = await (await api.request(f.path, { method: "POST" })).json() as any;
  const childPath = `/shots/${f.shot.id}/write-prompt/codex/${pending.auditJob.id}`;
  // The user can continue while the audit is still queued, then leave the page.
  await api.request(childPath, { method: "POST" });
  completeAudit(pending.auditJob.id);
  tickVideoPromptAudits();
  const before = toJson(all("SELECT * FROM jobs WHERE target_id=? ORDER BY id", f.shot.id));
  const receipts = toJson(all("SELECT * FROM job_result_receipts ORDER BY job_id"));
  for (const path of [f.path, childPath]) {
    const restored = await (await api.request(path)).json() as any;
    assert.equal(restored.status, "succeeded", toJson(restored));
    assert.equal(restored.job.id, f.jobId);
    assert.equal(restored.result.prompt, output);
  }
  assert.equal(toJson(all("SELECT * FROM jobs WHERE target_id=? ORDER BY id", f.shot.id)), before);
  assert.equal(toJson(all("SELECT * FROM job_result_receipts ORDER BY job_id")), receipts);
  assert.equal(getShot(f.shot.id)?.videoPrompt, "", "manual save remains a separate action");
  const continued = await (await api.request(childPath, { method: "POST" })).json() as any;
  assert.equal(continued.status, "succeeded");
  const receipt = get<{ response_json: string }>("SELECT response_json FROM job_result_receipts WHERE job_id=?", f.jobId)!;
  assert.equal(JSON.parse(receipt.response_json).status, "succeeded", "child command closes the writer receipt");
  assert.equal(all("SELECT id FROM jobs WHERE target_id=?", f.shot.id).length, 2);
  const originalProfile = getProfile("text-codex-local")!;
  upsertProfile({ ...originalProfile, config: { ...originalProfile.config, reasoningEffort: "low" } });
  assert.equal((await (await api.request(childPath)).json() as any).result, undefined, "changed audit configuration invalidates cached pass");
  upsertProfile(originalProfile);
  completeAudit(pending.auditJob.id, false);
  assert.equal((await (await api.request(f.path)).json() as any).result, undefined, "changed child evidence invalidates cached pass");
  completeAudit(pending.auditJob.id);
  const other = fixture().shot;
  assert.equal((await api.request(childPath.replace(f.shot.id, other.id))).status, 404);
  updateShot(f.shot.id, { prompt: "人工已经修改剧情依据" });
  for (const path of [f.path, childPath]) {
    const stale = await (await api.request(path)).json() as any;
    assert.equal(stale.status, "stale", "changed inputs are historical, not a manual handoff wait");
    assert.equal(stale.result, undefined);
  }
});

test("新审核缺结构化证据只重审原候选；不重写、不消耗内容次数、不生成媒体", async () => {
  const f = await codexCandidate();
  const pending = await (await api.request(f.path, { method: "POST" })).json() as any;
  const original = getJobExecution(f.jobId)!;
  assert.equal(getJobExecution(pending.auditJob.id)!.request.options?.reviewContractVersion, "production-review-v1");
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson({
    status: "fail", score: 20, issues: ["看起来不够好"], feedback: "全部重新生成", warnings: [],
  }) }), pending.auditJob.id);
  tickVideoPromptAudits();
  const retry = await (await api.request(f.path, { method: "POST" })).json() as any;
  assert.equal(retry.status, "queued");
  assert.equal(retry.job.id, f.jobId);
  assert.notEqual(retry.auditJob.id, pending.auditJob.id);
  assert.equal(getJobExecution(f.jobId)!.request.options?.videoAuditAttempt, original.request.options?.videoAuditAttempt);
  assert.equal(getJobExecution(f.jobId)!.job.output?.text, original.job.output?.text);
  assert.equal(getShot(f.shot.id)!.videoPrompt, "");
  completeAudit(retry.auditJob.id);
  const done = await (await api.request(f.path, { method: "POST" })).json() as any;
  assert.equal(done.status, "succeeded");
  assert.equal(done.job.id, f.jobId);
  assert.equal(done.result.prompt, output);
  const jobs = all<{ capability: string; input_json: string }>("SELECT capability,input_json FROM jobs WHERE target_id=?", f.shot.id);
  assert.equal(jobs.length, 3);
  assert.ok(jobs.every(job => job.capability === "text"));
  assert.equal(jobs.filter(job => JSON.parse(job.input_json).options.taskRole === "video-prompt-audit").length, 2);
});

test("升级前已提交的审核按原契约接回，不强制重审或重复生成", async () => {
  const f = await codexCandidate();
  const pending = await (await api.request(f.path, { method: "POST" })).json() as any;
  const execution = getJobExecution(pending.auditJob.id)!;
  delete execution.request.options!.reviewContractVersion;
  run("UPDATE jobs SET input_json=?,status='succeeded',output_json=? WHERE id=?", toJson(execution.request),
    toJson({ kind: "text", text: toJson({ status: "pass", score: 90, issues: [], feedback: "" }) }), pending.auditJob.id);
  tickVideoPromptAudits();
  for (let i = 0; i < 2; i++) {
    const done = await (await api.request(f.path, { method: "POST" })).json() as any;
    assert.equal(done.status, "succeeded");
    assert.equal(done.result.prompt, output);
  }
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 2);
});
test("同步自动审核继承组合等待时限，不再写死五分钟", async () => {
  upsertProfile({ ...getProfile("text-deepseek")!, id: "review-short", config: { ...getProfile("text-deepseek")!.config, timeoutMs: 25 } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (_input, init) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(mockReview(true)), 150);
    init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("timeout", "AbortError")); }, { once: true });
  });
  try {
    const review = await runAutoReview({ kind: "video-prompt", profileId: "review-short", content: "候选", rubric: "审核" });
    assert.equal(review.status, "skipped");
    assert.equal(review.errorCode, "REQUEST_TIMEOUT");
    assert.equal(review.retryable, true);
  } finally { globalThis.fetch = originalFetch; }
});
test("旧五分钟超时缓存可恢复；继承20分钟配置，轮询与页面恢复不重复审核", async () => {
  upsertProfile({ ...getProfile("text-codex-local")!, config: { reasoningEffort: "high", timeoutMs: 1200000 } });
  const f = await codexCandidate();
  const before = getJobExecution(f.jobId)!.job.output!;
  run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ ...before, meta: { videoPromptAudit: {
    key: "legacy", review: { status: "skipped", score: 0, issues: ["超时"], feedback: "", skippedReason: "Codex timeout" } } } }), f.jobId);
  const [one, two] = await Promise.all([api.request(f.path, { method: "POST" }), api.request(f.path, { method: "POST" })]);
  const a = await one.json() as any, b = await two.json() as any;
  assert.equal(a.status, "queued");
  assert.equal(a.job.id, f.jobId);
  assert.equal(a.auditJob.id, b.auditJob.id);
  assert.equal(a.auditJob.workerLane, "codex-analysis");
  assert.equal(a.auditJob.profileId, "text-codex-local");
  const snapshot = get<{ profile_snapshot_json: string }>("SELECT profile_snapshot_json FROM jobs WHERE id=?", a.auditJob.id)!;
  assert.equal(JSON.parse(snapshot.profile_snapshot_json).config.timeoutMs, 1200000);
  completeAudit(a.auditJob.id);
  const restored = await (await api.request(`/shots/${f.shot.id}/write-prompt/codex/${a.auditJob.id}`, { method: "POST" })).json() as any;
  assert.equal(restored.status, "succeeded");
  assert.equal(restored.job.id, f.jobId);
  assert.equal(restored.result.prompt, output);
  assert.equal(getShot(f.shot.id)?.videoPrompt, "");
  assert.equal(get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=?", f.shot.id)!.n, 2);
});
test("视频文字证据复核只重审原候选，后台重试保留具体要求而不改写正文", async () => {
  const f = await codexCandidate();
  const first = await (await api.request(f.path, { method: "POST" })).json() as any;
  const finding = { ...actionFinding("门的方向需核对", "核对确认分镜的推门方向"),
    repair: { action: "review-evidence", instruction: "核对确认分镜的推门方向" } };
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson({
    status: "fail", score: 45, issues: [finding.message], warnings: [], feedback: finding.repair.instruction, findings: [finding],
  }) }), first.auditJob.id);
  tickVideoPromptAudits();
  const retry = await (await api.request(f.path, { method: "POST" })).json() as any;
  assert.equal(retry.status, "queued"); assert.equal(retry.job.id, f.jobId);
  assert.notEqual(retry.auditJob.id, first.auditJob.id);
  const request = getJobExecution(retry.auditJob.id)!.request;
  assert.match(request.prompt, /上轮审核要求复核原产物证据/);
  assert.match(request.prompt, /核对确认分镜的推门方向/);
  completeAudit(retry.auditJob.id);
  const done = await (await api.request(f.path, { method: "POST" })).json() as any;
  assert.equal(done.status, "succeeded"); assert.equal(done.result.prompt, output);
  const jobs = all<{ capability: string; input_json: string }>("SELECT capability,input_json FROM jobs WHERE target_id=?", f.shot.id);
  assert.equal(jobs.length, 3); assert.ok(jobs.every(job => job.capability === "text"));
  assert.equal(jobs.filter(job => JSON.parse(job.input_json).options.taskRole === "video-prompt-audit").length, 2);
});

for (const [code, retry] of [["HTTP_408", true], ["PROVIDER_ACCOUNT_BUSY", true],
  ["CODEX_INVALID_OUTPUT_SCHEMA", false], ["CUSTOM_TIMEOUT_POLICY_DENIED", false]] as const)
test(`视频审核旧回执遵循统一分类：${code}`, async () => {
  const f = await codexCandidate();
  const first = videoPromptAuditTask(f.jobId, f.shot.id, output, "text-codex-local");
  assert.equal(first.status, "pending"); if (first.status !== "pending") return;
  run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code, message: "旧回执无显式标记" }), first.job.id);
  const next = videoPromptAuditTask(f.jobId, f.shot.id, output, "text-codex-local");
  assert.equal(next.status, retry ? "pending" : "completed");
  if (next.status === "pending") assert.notEqual(next.job.id, first.job.id);
  else { assert.equal(next.review.retryable, false); assert.equal(next.review.errorCode, code); }
  assert.equal(get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=? AND capability!='text'", f.shot.id)!.n, 0);
});

test("技术超时仅重试审核，页面关闭也恢复；不占内容返工预算、不生成媒体", async () => {
  const f = await codexCandidate();
  const first = await (await api.request(f.path, { method: "POST" })).json() as any;
  const original = getJobExecution(f.jobId)!;
  run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_TIMEOUT", message: "等待超时" }), first.auditJob.id);
  tickVideoPromptAudits();
  const retry = await (await api.request(f.path, { method: "POST" })).json() as any;
  assert.equal(retry.status, "queued");
  assert.notEqual(retry.auditJob.id, first.auditJob.id);
  assert.equal(retry.job.id, f.jobId);
  assert.equal(getJobExecution(f.jobId)!.request.options?.videoAuditAttempt, original.request.options?.videoAuditAttempt);
  assert.equal(getJobExecution(f.jobId)!.job.output?.text, original.job.output?.text);
  run("UPDATE jobs SET status='running' WHERE id=?", retry.auditJob.id);
  recoverInterruptedLocalJobs();
  assert.equal(getJobExecution(retry.auditJob.id)?.job.status, "queued");
  completeAudit(retry.auditJob.id);
  assert.equal((await (await api.request(f.path, { method: "POST" })).json() as any).status, "succeeded");
  assert.equal(get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=? AND capability IN ('image','video')", f.shot.id)!.n, 0);
});
test("技术重试有上限；人工仅重试审核幂等，不能当质量通过或取消后自动重启", async () => {
  const f = await codexCandidate();
  let pending = await (await api.request(f.path, { method: "POST" })).json() as any;
  for (let attempt = 0; attempt < 3; attempt++) {
    run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_TIMEOUT", message: "等待超时" }), pending.auditJob.id);
    pending = await (await api.request(f.path, { method: "POST" })).json() as any;
  }
  assert.equal(pending.status, "failed");
  assert.equal(pending.error.code, "VIDEO_PROMPT_AUDIT_UNAVAILABLE");
  assert.equal(pending.auditRetryJobId, f.jobId);
  const count = get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=?", f.shot.id)!.n;
  await api.request(f.path, { method: "POST" });
  assert.equal(get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=?", f.shot.id)!.n, count);
  for (let i = 0; i < 2; i++) assert.equal((await api.request(f.path + "/retry-audit", { method: "POST" })).status, 200);
  const again = await (await api.request(f.path, { method: "POST" })).json() as any;
  assert.equal(again.status, "queued");
  assert.equal(get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=?", f.shot.id)!.n, count + 1);
  run("UPDATE jobs SET status='cancelled',error_json=NULL WHERE id=?", again.auditJob.id);
  tickVideoPromptAudits();
  assert.equal((await (await api.request(f.path, { method: "POST" })).json() as any).status, "failed");
  assert.equal(get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=?", f.shot.id)!.n, count + 1);
});
test("独立审核中参考图变化，旧审核通过也不放行或重写旧候选", async () => {
  const f = await codexCandidate();
  const pending = await (await api.request(f.path, { method: "POST" })).json() as any;
  completeAudit(pending.auditJob.id);
  updateShot(f.shot.id, { prompt: "已经确认不再推门，而是跑出房间" });
  const result = await (await api.request(f.path, { method: "POST" })).json() as any;
  assert.equal(result.status, "failed");
  assert.match(result.error.message, /写作期间|依据|参考/u);
  assert.equal(getShot(f.shot.id)?.videoPrompt, "");
  assert.equal(get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=?", f.shot.id)!.n, 2);
});

test("依据变更终结旧待审索引，只取消准确归属的排队审核，历史候选保留", async () => {
  const f = await codexCandidate();
  const pending = await (await api.request(f.path, { method: "POST" })).json() as any;
  const original = getJobExecution(f.jobId)!.job.output!.text;
  updateShot(f.shot.id, { prompt: "确认分镜已经改为关门" });
  tickVideoPromptAudits();
  assert.equal(get<{ n: number }>(`SELECT COUNT(*) n FROM jobs WHERE id=? AND ${PENDING_VIDEO_AUDIT_PREDICATE}`, f.jobId)!.n, 0);
  assert.equal(getJobExecution(pending.auditJob.id)!.job.status, "cancelled");
  const settled = (getJobExecution(f.jobId)!.job.output as any).meta.videoPromptAudit.review;
  assert.equal(settled.errorCode, "VIDEO_PROMPT_SOURCE_CHANGED"); assert.equal(settled.retryable, false);
  const before = getJobExecution(f.jobId);
  for (let pass = 0; pass < 20; pass++) tickVideoPromptAudits();
  assert.deepEqual(getJobExecution(f.jobId), before);
  assert.equal(getJobExecution(f.jobId)!.job.output!.text, original);
  assert.equal(getShot(f.shot.id)!.videoPrompt, "");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 2);
});

test("依据变化时已在执行的原审核不伪造取消，晚到结果只留历史不复活待审", async () => {
  const f = await codexCandidate();
  const pending = await (await api.request(f.path, { method: "POST" })).json() as any;
  run("UPDATE jobs SET status='running' WHERE id=?", pending.auditJob.id);
  updateShot(f.shot.id, { prompt: "新的确认剧情不再开门" });
  tickVideoPromptAudits();
  assert.equal(getJobExecution(pending.auditJob.id)!.job.status, "running");
  assert.equal(get<{ n: number }>(`SELECT COUNT(*) n FROM jobs WHERE id=? AND ${PENDING_VIDEO_AUDIT_PREDICATE}`, f.jobId)!.n, 0);
  completeAudit(pending.auditJob.id); tickVideoPromptAudits();
  assert.equal((getJobExecution(f.jobId)!.job.output as any).meta.videoPromptAudit.review.errorCode, "VIDEO_PROMPT_SOURCE_CHANGED");
  assert.equal(getShot(f.shot.id)!.videoPrompt, "");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 2);
});

test("后台审核重试继承原代次，暂停不派发，取消结案且不复活审核", async () => {
  const f = await codexCandidate();
  const pipeline = startEpisodePipeline(f.episode.id, { resplitPolicy: "continue", textProfileId: "text-codex-local", automationMode: "codex" })!;
  const owner = { pipelineId: pipeline.id, runId: pipeline.runId };
  const request = getJobExecution(f.jobId)!.request;
  run("UPDATE jobs SET input_json=? WHERE id=?", toJson({ ...request, options: { ...request.options, pipelineOwner: owner } }), f.jobId);
  const first = withJobBusinessOwner(owner, () => videoPromptAuditTask(f.jobId, f.shot.id, output, "text-codex-local"));
  assert.equal(first.status, "pending"); if (first.status !== "pending") return;
  run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_TIMEOUT", message: "fixture" }), first.job.id);
  run("UPDATE episode_pipelines SET status='paused' WHERE id=?", pipeline.id);
  const count = get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n;
  tickVideoPromptAudits();
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, count);
  run("UPDATE episode_pipelines SET status='running' WHERE id=?", pipeline.id);
  tickVideoPromptAudits();
  const retryId = (getJobExecution(f.jobId)!.job.output as any).meta.videoPromptAudit.jobId;
  assert.notEqual(retryId, first.job.id);
  assert.deepEqual(getJobExecution(retryId)!.request.options!.pipelineOwner, owner);
  run("UPDATE episode_pipelines SET status='cancelled' WHERE id=?", pipeline.id);
  tickVideoPromptAudits();
  assert.equal(getJobExecution(retryId)!.job.status, "cancelled");
  assert.equal(get<{ n: number }>(`SELECT COUNT(*) n FROM jobs WHERE id=? AND ${PENDING_VIDEO_AUDIT_PREDICATE}`, f.jobId)!.n, 0);
  for (let pass = 0; pass < 5; pass++) tickVideoPromptAudits();
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, count + 1);
  assert.equal(getShot(f.shot.id)!.videoPrompt, "");
});

test("旧审核指针损坏不能取消其他分镜的排队任务", async () => {
  const f = await codexCandidate(), other = await codexCandidate();
  await api.request(f.path, { method: "POST" });
  const otherPending = await (await api.request(other.path, { method: "POST" })).json() as any;
  const saved = getJobExecution(f.jobId)!.job.output as any;
  run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ ...saved, meta: { ...saved.meta, videoPromptAudit: {
    ...saved.meta.videoPromptAudit, jobId: otherPending.auditJob.id } } }), f.jobId);
  updateShot(f.shot.id, { prompt: "本镜已经变更" }); tickVideoPromptAudits();
  assert.equal(getJobExecution(otherPending.auditJob.id)!.job.status, "queued");
  assert.equal(get<{ n: number }>(`SELECT COUNT(*) n FROM jobs WHERE id=? AND ${PENDING_VIDEO_AUDIT_PREDICATE}`, f.jobId)!.n, 0);
});

test("新运行代次不接回旧审核；无归属的人工审核不继承后台调用者", async () => {
  const owned = await codexCandidate(), manual = await codexCandidate();
  const pipeline = startEpisodePipeline(owned.episode.id, { resplitPolicy: "continue", automationMode: "codex" })!;
  const owner = { pipelineId: pipeline.id, runId: pipeline.runId };
  const request = getJobExecution(owned.jobId)!.request;
  run("UPDATE jobs SET input_json=? WHERE id=?", toJson({ ...request, options: { ...request.options, pipelineOwner: owner } }), owned.jobId);
  const original = withJobBusinessOwner(owner, () => videoPromptAuditTask(owned.jobId, owned.shot.id, output, "text-codex-local"));
  const independent = videoPromptAuditTask(manual.jobId, manual.shot.id, output, "text-codex-local");
  assert.equal(original.status, "pending"); assert.equal(independent.status, "pending");
  if (original.status !== "pending" || independent.status !== "pending") return;
  run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_TIMEOUT", message: "fixture" }), independent.job.id);
  run("UPDATE episode_pipelines SET run_id=? WHERE id=?", `${pipeline.runId}-new`, pipeline.id);
  withJobBusinessOwner(owner, () => tickVideoPromptAudits());
  assert.equal(getJobExecution(original.job.id)!.job.status, "cancelled");
  assert.equal((getJobExecution(owned.jobId)!.job.output as any).meta.videoPromptAudit.review.errorCode, "PIPELINE_JOB_CANCELLED");
  const retryId = (getJobExecution(manual.jobId)!.job.output as any).meta.videoPromptAudit.jobId;
  assert.notEqual(retryId, independent.job.id);
  assert.equal(getJobExecution(retryId)!.request.options?.pipelineOwner, undefined);
  completeAudit(retryId); tickVideoPromptAudits();
  assert.equal((getJobExecution(manual.jobId)!.job.output as any).meta.videoPromptAudit.review.status, "pass");
  assert.equal(getShot(owned.shot.id)!.videoPrompt, "");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", owned.shot.id)!.n, 2);
});

test("全局制作规范或画幅更新不让已核验的视频提示词失效，分镜内容变化仍然失效", () => {
  const { drama, shot } = fixture("全局规范更新视频提示词测试");
  const request = prepareShotPromptRequest(shot.id, "video");
  assert.equal(request.ok, true);
  if (!request.ok) return;
  const opts = { videoSourceSignature: request.request.videoSourceSignature, videoReferenceManifest: request.request.videoReferenceManifest };
  assert.equal(applyShotPromptResult(shot.id, "video", JSON.stringify({ prompt: output }), opts).ok, true);
  assert.equal(videoPromptReadiness(getShot(shot.id)!).ready, true);
  const contract = JSON.parse(get<{ production_contract_json: string }>(
    "SELECT production_contract_json FROM dramas WHERE id=?", drama.id)!.production_contract_json);
  updateDrama(drama.id, { productionContract: { ...contract, genre: "新制作规范" } });
  assert.equal(videoPromptReadiness(getShot(shot.id)!).ready, true);
  updateDrama(drama.id, { aspectRatio: "16:9" });
  assert.equal(videoPromptReadiness(getShot(shot.id)!).ready, true);
  updateShot(shot.id, { prompt: "剧情被改写，动作与对白都变化" });
  assert.equal(videoPromptReadiness(getShot(shot.id)!).ready, false);
});
