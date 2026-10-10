import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const testDir = mkdtempSync(join(tmpdir(), "starforge-keyframe-manual-"));
process.env.KERNEL_DATA_DIR = testDir;
const { db, get, run, toJson, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, getAsset, selectAsset, selectedAssets, updateShot } = await import("../domain.ts");
const { addRejection, setRejectionResolved, createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { upsertProfile } = await import("../providers/registry.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { getAdapter } = await import("../providers/adapters/index.ts");
const { getJimengBrowserTask } = await import("../providers/adapters/jimeng-browser.ts");
const { getKeyframeImageQc, keyframeContinuitySignature, keyframeQcAccepted, listKeyframeManualReviews,
  latestKeyframeImageQcForPrompt, passedKeyframeReplacement, reviewKeyframeManually, runKeyframeImageQc } = await import("./keyframe-image-qc.ts");
const { keyframeQcFeedbackBlock } = await import("./prompt-writer.ts");
const { sceneRelation, setSceneRelation } = await import("./scene-continuity.ts");
const { getEpisodePipeline, startEpisodePipeline, resumeEpisodePipeline, tickEpisodePipelines,
  keyframeInputSignature } = await import("../pipeline/episode-pipeline.ts");
const { api } = await import("../api.ts");
import type { Shot, Asset } from "../domain.ts";
import type { KeyframeImageQc } from "./keyframe-image-qc.ts";

afterEach(() => run("UPDATE episode_pipelines SET status='paused' WHERE status='running'"));
after(() => { db.close(); rmSync(testDir, { recursive: true, force: true }); });

function fixture() {
  upsertProfile({ id: "text-codex-local", label: "Mock Codex", capability: "text", adapter: "codex-agent", config: {} });
  const drama = createDrama({ title: "人工关键帧验收", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "测试" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "空厅",
    prompt: "会议室内，光线由暗变亮。", durationMs: 10_000,
    keyframePrompt: "会议室内光线变化的单张2×2总图。",
    keyframePanels: [
      { position: "左上", role: "First", description: "会议室内光线昏暗" },
      { position: "右上", role: "过渡1", description: "会议室内光线渐亮" },
      { position: "左下", role: "过渡2", description: "会议室内光线明亮" },
      { position: "右下", role: "Last", description: "会议室内保持明亮" },
    ], specJson: toJson({ firstFrame: "会议室内光线昏暗", lastFrame: "会议室内保持明亮" }) });
  const image = candidate(drama.id, shot);
  recordQc(shot, image);
  return { drama, episode, shot, image };
}
function candidate(dramaId: string, shot: Shot) {
  const path = join(testDir, `${newId("img")}.png`);
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
  return createShotAsset({ dramaId, shotId: shot.id, kind: "image", mime: "image/png", path,
    bytes: 100, sha256: newId("sha"), width: 600, height: 800 });
}
function recordQc(shot: Shot, image: Asset, status: KeyframeImageQc["status"] = "failed", at = nowIso()) {
  const report = { version: "keyframe-image-qc-v3", overall: status === "passed" ? "pass" : "fail",
    score: 40, summary: "原始 AI 审核", hardIssues: status === "passed" ? [] : ["误判合法四格分隔线"],
    warnings: [], feedback: "重新构图", checkedAt: at, referenceManifest: "",
    continuitySignature: keyframeContinuitySignature(shot.id, image.id) };
  run(`INSERT OR REPLACE INTO keyframe_image_qc
    (asset_id,shot_id,status,report_json,error_json,references_json,profile_id,created_at,updated_at,finished_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, image.id, shot.id, status, toJson(report),
    status === "error" ? toJson({ code: "TIMEOUT", message: "测试超时" }) : null, "[]", "text-codex-local", at, at, at);
}
function approve(shot: Shot, image: Asset, reason = "逐格核对后确认符合剧情与参考资产") {
  return reviewKeyframeManually(shot.id, image.id, { decision: "approve", reason, confirmed: true,
    expectedSignature: getKeyframeImageQc(image.id)?.reviewSignature ?? "" });
}
async function post(path: string, body: unknown) {
  return api.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
function mountReady(f: ReturnType<typeof fixture>) {
  const item = createAssetItem({ dramaId: f.drama.id, kind: "location", entityCode: newId("LOC"),
    entityName: "会议室", itemType: "location-master", title: "会议室" });
  const refImage = candidate(f.drama.id, f.shot);
  run("UPDATE assets SET shot_id=NULL,asset_item_id=? WHERE id=?", item.id, refImage.id);
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", refImage.id, item.id);
  assert.ok(addShotAssetRef({ shotId: f.shot.id, itemId: item.id }).ok);
  recordQc(getShot(f.shot.id)!, f.image);
  return item;
}
function pipelineState(episodeId: string) {
  return JSON.parse(get<{ state_json: string }>("SELECT state_json FROM episode_pipelines WHERE episode_id=?", episodeId)!.state_json);
}
function insertJob(f: ReturnType<typeof fixture>, status: string, capability = "image") {
  const id = newId("job");
  run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,
    input_json,status,output_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, f.drama.id, capability,
    capability === "text" ? "text-codex-local" : "image-codex-local", "{}", "shot", f.shot.id,
    toJson({ prompt: f.shot.keyframePrompt, options: { keyframeSourceSignature: keyframeInputSignature(getShot(f.shot.id)!), autoApplyPrompt: false } }),
    status, toJson({ kind: "image", assetId: f.image.id }), nowIso());
  return id;
}
async function tick() {
  await tickEpisodePipelines("http://manual-test.local");
  await new Promise((resolve) => setTimeout(resolve, 40));
}

test("AI 硬失败的图可经明确人工复核优选，保留原结论与快照，不创建生成任务", async () => {
  const f = fixture();
  assert.equal((await post(`/shots/${f.shot.id}/assets/${f.image.id}/select`, {})).status, 409);
  const before = get<{ report_json: string }>("SELECT report_json FROM keyframe_image_qc WHERE asset_id=?", f.image.id)!.report_json;
  const jobs = get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs")!.n;
  const response = await post(`/shots/${f.shot.id}/assets/${f.image.id}/keyframe-manual-review`, {
    decision: "approve", reason: "四格分隔线合法，逐格剧情正确", confirmed: true,
    expectedSignature: getKeyframeImageQc(f.image.id)!.reviewSignature,
  });
  assert.equal(response.status, 200);
  const qc = getKeyframeImageQc(f.image.id)!;
  assert.equal(qc.status, "failed");
  assert.equal(keyframeQcAccepted(qc), true);
  assert.equal(qc.manualReview!.reviewedQc.status, "failed");
  assert.equal(qc.manualReview!.actor, "local-user");
  assert.equal(selectedAssets(f.shot.id, "image")!.id, f.image.id);
  assert.equal(get<{ report_json: string }>("SELECT report_json FROM keyframe_image_qc WHERE asset_id=?", f.image.id)!.report_json, before);
  assert.equal((await post(`/shots/${f.shot.id}/assets/${f.image.id}/select`, {})).status, 200);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs")!.n, jobs);
});

test("审核异常与旧版本过期报告也能人工复核，而不是伪造 AI 通过", () => {
  for (const status of ["error", "stale"] as const) {
    const f = fixture();
    if (status === "error") recordQc(f.shot, f.image, "error");
    else updateShot(f.shot.id, { prompt: "会议室光线明亮，已人工微调剧情。" });
    assert.equal(getKeyframeImageQc(f.image.id)!.status, status);
    const result = approve(f.shot, f.image);
    assert.equal(result.qc.status, status);
    assert.equal(result.qc.manualReview!.valid, true);
  }
});

test("复核理由、明确确认、最新上下文缺一不可；无效请求不改优选或审计", async () => {
  const f = fixture();
  const body = { decision: "approve", reason: "人工确认", confirmed: true, expectedSignature: getKeyframeImageQc(f.image.id)!.reviewSignature };
  for (const bad of [null, {}, { ...body, reason: " " }, { ...body, reason: "a".repeat(2001) },
    { ...body, confirmed: false }, { ...body, confirmed: "true" }, { ...body, decision: "pass" },
    { ...body, expectedSignature: "" }, { ...body, expectedSignature: "obsolete" }]) {
    const response = await post(`/shots/${f.shot.id}/assets/${f.image.id}/keyframe-manual-review`, bad);
    assert.ok([400, 409].includes(response.status), JSON.stringify(bad));
  }
  assert.equal(listKeyframeManualReviews(f.image.id).length, 0);
  assert.equal(selectedAssets(f.shot.id, "image"), undefined);
});

test("文件缺失、跨分镜、跨项目及非图片不得人工放行", async () => {
  const f = fixture(), other = fixture();
  const video = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "video", mime: "video/mp4",
    path: f.image.path, bytes: 1, sha256: "video" });
  for (const [shot, image] of [[other.shot, f.image], [f.shot, video]] as const) {
    assert.throws(() => approve(shot, image), { code: "KEYFRAME_NOT_FOUND" });
  }
  run("UPDATE assets SET drama_id=? WHERE id=?", other.drama.id, f.image.id);
  assert.throws(() => approve(f.shot, f.image), { code: "KEYFRAME_NOT_FOUND" });
  run("UPDATE assets SET drama_id=? WHERE id=?", f.drama.id, f.image.id);
  rmSync(f.image.path);
  assert.throws(() => approve(f.shot, f.image), { code: "KEYFRAME_FILE_MISSING" });
  assert.equal((await api.request(`/shots/${other.shot.id}/assets/${f.image.id}/keyframe-manual-reviews`)).status, 404);
});

test("图片没有自动审核记录时仍走原人工优选，不产生虚构审核", async () => {
  const f = fixture();
  run("DELETE FROM keyframe_image_qc WHERE asset_id=?", f.image.id);
  assert.throws(() => reviewKeyframeManually(f.shot.id, f.image.id, {
    decision: "approve", reason: "人工确认", confirmed: true, expectedSignature: "any",
  }), { code: "KEYFRAME_QC_REQUIRED" });
  assert.equal((await post(`/shots/${f.shot.id}/assets/${f.image.id}/select`, {})).status, 200);
});

test("人工驳回不能被复核入口静默解除；取消驳回后方可救回，驳回重新激活使采纳失效", () => {
  const f = fixture();
  const rejected = addRejection({ targetType: "shot", targetId: f.shot.id, assetId: f.image.id, reason: "人物错误" });
  assert.ok(rejected.ok);
  assert.throws(() => approve(f.shot, f.image), { code: "ASSET_REJECTED" });
  setRejectionResolved(rejected.rejection.id, true);
  approve(f.shot, f.image);
  assert.equal(keyframeQcAccepted(getKeyframeImageQc(f.image.id)), true);
  setRejectionResolved(rejected.rejection.id, false);
  assert.equal(getKeyframeImageQc(f.image.id)!.manualReview!.valid, false);
});

test("双击确认幂等；撤销后重新采纳新增审计，历次记录可查询", async () => {
  const f = fixture();
  approve(f.shot, f.image); approve(f.shot, f.image);
  assert.equal(listKeyframeManualReviews(f.image.id).length, 1);
  const revoke = { decision: "revoke" as const, reason: "复看发现细节不合适", confirmed: true,
    expectedSignature: getKeyframeImageQc(f.image.id)!.reviewSignature };
  reviewKeyframeManually(f.shot.id, f.image.id, revoke);
  reviewKeyframeManually(f.shot.id, f.image.id, revoke);
  assert.equal(listKeyframeManualReviews(f.image.id).length, 2);
  assert.equal(selectedAssets(f.shot.id, "image"), undefined);
  assert.equal(keyframeQcAccepted(getKeyframeImageQc(f.image.id)), false);
  approve(f.shot, f.image);
  const response = await api.request(`/shots/${f.shot.id}/assets/${f.image.id}/keyframe-manual-reviews`);
  const result = await response.json() as { reviews: Array<{ decision: string; valid: boolean }> };
  assert.deepEqual(result.reviews.map((r) => r.decision), ["approve", "revoke", "approve"]);
  assert.deepEqual(result.reviews.map((r) => r.valid), [true, false, false]);
});

test("撤销当前人工优选暂停运行流水线，不自动换图或重新付费；非当前图不打断", () => {
  const f = fixture();
  approve(f.shot, f.image);
  startEpisodePipeline(f.episode.id, { executionMode: "keyframe-gated" });
  const result = reviewKeyframeManually(f.shot.id, f.image.id, { decision: "revoke", reason: "重新验收", confirmed: true,
    expectedSignature: getKeyframeImageQc(f.image.id)!.reviewSignature });
  assert.equal(result.pipelinePaused, true);
  assert.equal(getEpisodePipeline(f.episode.id)!.status, "paused");
  assert.equal(selectedAssets(f.shot.id, "image"), undefined);
  approve(f.shot, f.image);
  const other = candidate(f.drama.id, f.shot);
  selectAsset(f.shot.id, other.id);
  run("UPDATE episode_pipelines SET status='running' WHERE episode_id=?", f.episode.id);
  assert.equal(reviewKeyframeManually(f.shot.id, f.image.id, { decision: "revoke", reason: "旧图不用", confirmed: true,
    expectedSignature: getKeyframeImageQc(f.image.id)!.reviewSignature }).pipelinePaused, false);
  assert.equal(selectedAssets(f.shot.id, "image")!.id, other.id);
});

test("完整自动化撤销采纳只等待本镜，复核保存后接回原自动化，其他独立检查点和预算保留", async () => {
  const f = fixture(); approve(f.shot, f.image);
  const sibling = createShot({ episodeId: f.episode.id, code: "SH002", title: "独立空景", prompt: "空景" });
  const p = startEpisodePipeline(f.episode.id, { executionMode: "end-to-end" })!;
  getEpisodePipeline(f.episode.id, true);
  const at = nowIso(), checkpointId = newId("spipe"), siblingId = newId("spipe");
  run("UPDATE episode_pipelines SET stage='generate-keyframes',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), p.id);
  getEpisodePipeline(f.episode.id, true);
  for (const [s, id] of [[f.shot, checkpointId], [sibling, siblingId]] as const)
    run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,progress,message,created_at,updated_at)
      VALUES(?,?,?,?,?,'running','generate-keyframes',?,?,0.4,'原检查点',?,?)`, id, p.id, s.id, f.episode.id, p.runId,
      toJson(p.config), toJson({ retryAttempts: { original: 2 }, keyframeRounds: { [s.id]: [{ id: "original-budget", generations: ["paid-1", "paid-2"] }] } }), at, at);
  const originalSibling = get("SELECT * FROM episode_shot_pipelines WHERE id=?", siblingId);
  const jobs = get<{ n: number }>("SELECT count(*) n FROM jobs")!.n;
  const withdrawn = reviewKeyframeManually(f.shot.id, f.image.id, { decision: "revoke", reason: "复查等待",
    confirmed: true, expectedSignature: getKeyframeImageQc(f.image.id)!.reviewSignature });
  assert.equal(withdrawn.shotHeld, true); assert.equal(withdrawn.pipelinePaused, false);
  assert.equal(getEpisodePipeline(f.episode.id)!.status, "running");
  assert.equal(get<any>("SELECT status FROM episode_shot_pipelines WHERE id=?", checkpointId)!.status, "paused");
  const { reconcileAutomaticShotContinuations } = await import("../pipeline/episode-pipeline.ts");
  run("UPDATE episode_pipelines SET status='attention' WHERE id=?", p.id);
  run("UPDATE episode_shot_pipelines SET status='attention' WHERE id=?", siblingId);
  const stoppedSibling = get("SELECT * FROM episode_shot_pipelines WHERE id=?", siblingId);
  reconcileAutomaticShotContinuations(f.episode.id);
  assert.equal(getEpisodePipeline(f.episode.id)!.status, "attention", "未复核前不自动补图或绕过拒绝");
  const response = await post(`/shots/${f.shot.id}/assets/${f.image.id}/keyframe-manual-review`, {
    decision: "approve", reason: "逐格核对可采纳", confirmed: true, expectedSignature: getKeyframeImageQc(f.image.id)!.reviewSignature });
  assert.equal(response.status, 200); assert.equal(getEpisodePipeline(f.episode.id)!.status, "running");
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", siblingId), stoppedSibling);
  assert.equal(get<{ n: number }>("SELECT count(*) n FROM jobs")!.n, jobs);
  assert.equal(JSON.parse(get<any>("SELECT state_json FROM episode_shot_pipelines WHERE id=?", checkpointId)!.state_json).keyframeRounds[f.shot.id][0].id, "original-budget");
  assert.ok(originalSibling);
});

test("剧情或关键帧文字修改使人工验收过期，旧弹窗确认被拒绝，新复核才可重新采纳", async () => {
  const f = fixture();
  approve(f.shot, f.image);
  const old = getKeyframeImageQc(f.image.id)!.reviewSignature;
  updateShot(f.shot.id, { keyframePrompt: "已修改机位的四格" });
  assert.equal(getKeyframeImageQc(f.image.id)!.manualReview!.valid, false);
  assert.equal((await post(`/shots/${f.shot.id}/assets/${f.image.id}/select`, {})).status, 409);
  assert.throws(() => reviewKeyframeManually(f.shot.id, f.image.id, {
    decision: "approve", reason: "旧弹窗未刷新", confirmed: true, expectedSignature: old,
  }), { code: "MANUAL_REVIEW_CONTEXT_CHANGED" });
  approve(f.shot, f.image, "新版本重新核对完毕");
  assert.equal(listKeyframeManualReviews(f.image.id).length, 2);
  assert.equal(getKeyframeImageQc(f.image.id)!.manualReview!.valid, true);
});

test("正式参考资产或前镜优选变化使人工复核失效，不沿用旧连续性判断", () => {
  const f = fixture();
  const item = mountReady(f);
  approve(f.shot, f.image);
  run("UPDATE asset_items SET approved_asset_id=NULL,status='draft' WHERE id=?", item.id);
  assert.equal(getKeyframeImageQc(f.image.id)!.manualReview!.valid, false);
  const previous = getShot(f.shot.id)!;
  const next = createShot({ episodeId: f.episode.id, title: "下一镜", prompt: "会议室内保持明亮" });
  addShotAssetRef({ shotId: next.id, itemId: item.id });
  const image = candidate(f.drama.id, next); recordQc(next, image); approve(next, image);
  const other = candidate(f.drama.id, previous); selectAsset(previous.id, other.id);
  assert.equal(getKeyframeImageQc(image.id)!.manualReview!.valid, false);
});

test("强制 AI 复检即使再次失败也不擦除人工采纳及原快照；自动复检不再重复调用", async () => {
  const f = fixture(); approve(f.shot, f.image);
  const adapter = getAdapter("codex-agent")!, original = adapter.run;
  let calls = 0;
  adapter.run = async () => { calls++; return { ok: true, output: { kind: "text", text: JSON.stringify({
    overall: "fail", score: 20, summary: "新的 AI 失败", hardIssues: ["新一次 AI 判断"], warnings: [], feedback: "再画",
    findings: [{ ruleId: "STORY_STATE", applicability: "applicable", condition: "确认本镜明亮会议室", severity: "error",
      message: "新一次 AI 判断", evidence: [{ sourceId: "image:1", location: "右下", observation: "会议室变黑且无法辨认" }],
      expected: "会议室保持明亮可读", repair: { action: "replan-shot", instruction: "调整光照以呈现会议室状态" } }],
  }) } }; };
  try {
    await runKeyframeImageQc(f.shot.id, f.image.id);
    assert.equal(calls, 0);
    const qc = await runKeyframeImageQc(f.shot.id, f.image.id, { force: true });
    assert.equal(calls, 1);
    assert.equal(qc.status, "failed");
    assert.equal(qc.manualReview!.valid, true);
    assert.equal(qc.manualReview!.reviewedQc.report!.summary, "原始 AI 审核");
    assert.equal(qc.report!.summary, "新的 AI 失败");
    assert.equal(selectedAssets(f.shot.id, "image")!.id, f.image.id);
  } finally { adapter.run = original; }
});

test("下一镜无缝 Last 承接可使用人工采纳的前镜，不要求伪造 AI 通过", () => {
  const f = fixture();
  const next = createShot({ episodeId: f.episode.id, title: "承接", prompt: "会议室内保持明亮" });
  setSceneRelation(next.id, "continuous");
  assert.equal(sceneRelation(next.id)!.ready, false);
  approve(f.shot, f.image);
  assert.equal(sceneRelation(next.id)!.ready, true);
  assert.equal(sceneRelation(next.id)!.previousAssetId, f.image.id);
  assert.equal(getKeyframeImageQc(f.image.id)!.status, "failed");
});

test("生视频 API 接受有效人工复核；过期后重新拦截，不绕过未就绪参考资产", async () => {
  const f = fixture();
  const item = mountReady(f);
  updateShot(f.shot.id, { videoPrompt: "0-10秒会议室光线由暗渐亮，末尾保持明亮。" });
  upsertProfile({ id: "video-jimeng-browser", label: "Mock Jimeng（仅排队）", capability: "video", adapter: "jimeng-browser",
    config: { model: "Seedance 2.0 mini" }, features: { supportsMultiReference: true, maxReferenceImages: 8 } });
  selectAsset(f.shot.id, f.image.id);
  const path = `/shots/${f.shot.id}/generate`;
  const request = { capability: "video", profileId: "video-jimeng-browser" };
  let response = await post(path, request);
  const blocked = await response.json() as { error: { code: string; message: string } };
  assert.equal(blocked.error.code, "KEYFRAME_CONTINUITY_BLOCKED");
  assert.ok(blocked.error.message.includes(f.image.id));
  assert.match(blocked.error.message, /其他候选通过不等于当前优选通过/u);
  assert.match(blocked.error.message, /人工复核/u);
  approve(f.shot, f.image);
  response = await post(path, request);
  assert.equal(response.status, 202, await response.clone().text());
  const created = await response.json() as { job: { id: string } };
  assert.equal(get<{ status: string }>("SELECT status FROM jobs WHERE id=?", created.job.id)!.status, "queued");
  assert.equal(getJimengBrowserTask(created.job.id), undefined);
  updateShot(f.shot.id, { prompt: "会议室光线现在由亮变暗，剧情已变" });
  response = await post(path, request);
  assert.equal((await response.json() as { error: { code: string } }).error.code, "KEYFRAME_CONTINUITY_BLOCKED");
  approve(f.shot, f.image);
  run("UPDATE asset_items SET status='draft' WHERE id=?", item.id);
  response = await post(path, request);
  assert.equal((await response.json() as { error: { code: string } }).error.code, "ASSET_REF_NOT_READY");
});

test("晚到的自动优选与其他候选失败报告不得覆盖人工决定，用户仍可主动换图", async () => {
  const f = fixture(); approve(f.shot, f.image);
  const other = candidate(f.drama.id, f.shot); recordQc(f.shot, other, "failed", "2099-01-01T00:00:00Z");
  assert.equal(latestKeyframeImageQcForPrompt(f.shot.id)!.assetId, f.image.id);
  assert.equal(keyframeQcFeedbackBlock(f.shot.id), "");
  recordQc(f.shot, other, "passed");
  const result = await post(`/shots/${f.shot.id}/assets/${other.id}/select`, { selectionSource: "automation" });
  assert.equal((await result.json() as { preservedManualSelection: boolean }).preservedManualSelection, true);
  assert.equal(selectedAssets(f.shot.id, "image")!.id, f.image.id);
  assert.equal((await post(`/shots/${f.shot.id}/assets/${other.id}/select`, {})).status, 200);
  assert.equal(selectedAssets(f.shot.id, "image")!.id, other.id);
});

test("人工救回后从失败检查点续跑，解除旧重规划关联且不取消运行任务", () => {
  const f = fixture(); mountReady(f);
  startEpisodePipeline(f.episode.id, { executionMode: "keyframe-gated", resplitPolicy: "continue" });
  const jobId = insertJob(f, "running", "text");
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',active_job_id=?,state_json=? WHERE episode_id=?",
    jobId, toJson({ activeTargetId: f.shot.id, activeAction: "keyframe-replan", keyframeRemediationJob: {
      jobId, shotId: f.shot.id, inputSignature: keyframeInputSignature(getShot(f.shot.id)!),
    }, keyframeHardFailure: { shotId: f.shot.id, category: "状态演化", consecutive: 2 } }), f.episode.id);
  approve(f.shot, f.image);
  const resumed = resumeEpisodePipeline(f.episode.id)!;
  assert.equal(resumed.status, "running");
  assert.equal(resumed.stage, "write-video-prompts");
  assert.equal(resumed.counts.keyframes, 1);
  assert.equal(resumed.activeJobId, null);
  assert.equal(pipelineState(f.episode.id).keyframeRemediationJob, undefined);
  assert.equal(pipelineState(f.episode.id).keyframeHardFailure, undefined);
  assert.equal(get<{ status: string }>("SELECT status FROM jobs WHERE id=?", jobId)!.status, "running");
});

test("人工救回后的自动关键帧阶段清掉阻断及排队重规划，不重写、不重生成", async () => {
  const f = fixture(); mountReady(f);
  startEpisodePipeline(f.episode.id, { executionMode: "keyframe-gated", resplitPolicy: "continue" });
  const jobId = insertJob(f, "queued", "text");
  const originalPrompt = getShot(f.shot.id)!.keyframePrompt;
  run("UPDATE episode_pipelines SET stage='generate-keyframes',active_job_id=?,state_json=? WHERE episode_id=?", jobId,
    toJson({ activeTargetId: f.shot.id, activeAction: "keyframe-replan", keyframeBlocks: {
      [f.shot.id]: { shotId: f.shot.id, shotCode: "SH001", category: "状态演化", reason: "旧失败", inputSignature: keyframeInputSignature(getShot(f.shot.id)!) },
    }, keyframeRemediationJob: { jobId, shotId: f.shot.id, inputSignature: keyframeInputSignature(getShot(f.shot.id)!) } }), f.episode.id);
  approve(f.shot, f.image);
  const jobs = get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs")!.n;
  await tick(); await tick(); await tick();
  assert.equal(getEpisodePipeline(f.episode.id)!.stage, "keyframe-review");
  assert.equal(getEpisodePipeline(f.episode.id)!.status, "paused");
  assert.equal(getEpisodePipeline(f.episode.id)!.keyframeBlocks.length, 0);
  assert.equal(get<{ status: string }>("SELECT status FROM jobs WHERE id=?", jobId)!.status, "cancelled");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs")!.n, jobs);
  assert.equal(getShot(f.shot.id)!.keyframePrompt, originalPrompt);
});

test("自动审核等待期间人工选另一张失败图，晚到 AI 失败不得回写或重试", async () => {
  const f = fixture(); mountReady(f);
  const rescued = candidate(f.drama.id, f.shot); recordQc(getShot(f.shot.id)!, rescued);
  recordQc(getShot(f.shot.id)!, f.image, "error");
  startEpisodePipeline(f.episode.id, { executionMode: "keyframe-gated", resplitPolicy: "continue" });
  const jobId = insertJob(f, "succeeded");
  run("UPDATE episode_pipelines SET stage='generate-keyframes',active_job_id=?,state_json=? WHERE episode_id=?", jobId,
    toJson({ activeTargetId: f.shot.id, activeAction: "keyframe-image" }), f.episode.id);
  const adapter = getAdapter("codex-agent")!, original = adapter.run, originalFetch = globalThis.fetch;
  let calls = 0;
  const before = getShot(f.shot.id)!;
  adapter.run = async () => {
    calls++; approve(f.shot, rescued);
    return { ok: true, output: { kind: "text", text: JSON.stringify({ overall: "fail", score: 10,
      summary: "晚到的另一张图失败", hardIssues: ["状态未闭合"], warnings: [], feedback: "重做" }) } };
  };
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "manual-test.local");
    assert.doesNotMatch(url.pathname, /\/generate$/);
    return api.request(url.pathname.replace(/^\/api/, ""), init);
  }) as typeof fetch;
  try {
    await tick();
    // The persistent text runner resolves on its completion poll, independently of this tick.
    const deadline = Date.now() + 2_000;
    while (getEpisodePipeline(f.episode.id)!.activeJobId && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(calls, 1);
    assert.equal(getEpisodePipeline(f.episode.id)!.status, "running");
    assert.equal(getEpisodePipeline(f.episode.id)!.activeJobId, null);
    assert.equal(selectedAssets(f.shot.id, "image")!.id, rescued.id);
    assert.equal(getShot(f.shot.id)!.keyframePrompt, before.keyframePrompt);
    assert.equal(pipelineState(f.episode.id).keyframeHardFailure, undefined);
  } finally { adapter.run = original; globalThis.fetch = originalFetch; }
});

function reviewedReplacement(f: ReturnType<typeof fixture>, status: "passed" | "warning" = "passed") {
  run("UPDATE assets SET created_at='2000-01-01T00:00:00Z' WHERE id=?", f.image.id);
  selectAsset(f.shot.id, f.image.id);
  const replacement = candidate(f.drama.id, getShot(f.shot.id)!);
  const jobId = insertJob({ ...f, image: replacement }, "succeeded");
  run("UPDATE assets SET job_id=? WHERE id=?", jobId, replacement.id);
  recordQc(getShot(f.shot.id)!, replacement, status);
  const qc = getKeyframeImageQc(replacement.id)!;
  run("UPDATE keyframe_image_qc SET report_json=? WHERE asset_id=?", toJson({ ...qc.report,
    overall: status === "passed" ? "pass" : "warning", hardIssues: [], reviewContractVersion: "production-review-v1" }), replacement.id);
  return replacement;
}

test("旧优选失败，新版通过仍未优选：恢复精确通过回执，不选更新但未审候选", () => {
  const f = fixture(); mountReady(f);
  const replacement = reviewedReplacement(f, "warning");
  candidate(f.drama.id, f.shot);
  assert.equal(passedKeyframeReplacement(f.shot.id)?.id, replacement.id);
  assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id, "发现函数不偷偷改优选");
  assert.equal(getKeyframeImageQc(f.image.id)?.status, "failed");
  selectAsset(f.shot.id, replacement.id);
  const lateFailure = candidate(f.drama.id, f.shot); recordQc(f.shot, lateFailure, "failed", "2099-01-01T00:00:00Z");
  assert.equal(latestKeyframeImageQcForPrompt(f.shot.id)?.assetId, replacement.id);
  assert.equal(passedKeyframeReplacement(f.shot.id), undefined);
});

test("恢复通过候选必须绑定现行剧情、真实成功回执及就绪资产", () => {
  const f = fixture(); const item = mountReady(f); const replacement = reviewedReplacement(f);
  const jobId = getAsset(replacement.id)!.jobId!;
  run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ kind: "image", assetId: f.image.id }), jobId);
  assert.equal(passedKeyframeReplacement(f.shot.id), undefined);
  run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ kind: "image", assetId: replacement.id }), jobId);
  assert.equal(passedKeyframeReplacement(f.shot.id)?.id, replacement.id);
  run("UPDATE asset_items SET status='draft' WHERE id=?", item.id);
  assert.equal(passedKeyframeReplacement(f.shot.id), undefined);
  run("UPDATE asset_items SET status='approved' WHERE id=?", item.id);
  updateShot(f.shot.id, { prompt: "会议室光线改为由亮变暗" });
  assert.equal(getKeyframeImageQc(replacement.id)?.status, "stale");
  assert.equal(passedKeyframeReplacement(f.shot.id), undefined);
});

test("人工驳回或撤销采纳阻止自动换图，保留人的决定", () => {
  const f = fixture(); const replacement = reviewedReplacement(f);
  const rejected = addRejection({ targetType: "shot", targetId: f.shot.id, assetId: replacement.id, reason: "此版不要用" });
  assert.ok(rejected.ok); assert.equal(passedKeyframeReplacement(f.shot.id), undefined);
  setRejectionResolved(rejected.rejection.id, true);
  approve(f.shot, replacement);
  reviewKeyframeManually(f.shot.id, replacement.id, { decision: "revoke", confirmed: true, reason: "撤销",
    expectedSignature: getKeyframeImageQc(replacement.id)!.reviewSignature });
  selectAsset(f.shot.id, f.image.id);
  assert.equal(passedKeyframeReplacement(f.shot.id), undefined);
});

test("自动模式采用当前已过审候选，保留旧失败报告和内容预算，人工暂停不复活", async () => {
  const f = fixture(); mountReady(f); const replacement = reviewedReplacement(f, "warning");
  startEpisodePipeline(f.episode.id, { executionMode: "end-to-end", resplitPolicy: "continue" });
  const state = { retryAttempts: { original: 2 }, stageRetryAttempts: { "generate-keyframes": 3 } };
  run("UPDATE episode_pipelines SET status='paused',stage='generate-keyframes',state_json=? WHERE episode_id=?", toJson(state), f.episode.id);
  await tick(); assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
  run("UPDATE episode_pipelines SET status='attention',error_json=? WHERE episode_id=?",
    toJson({ code: "KEYFRAME_CONTINUITY_BLOCKED", message: "旧优选失败" }), f.episode.id);
  const priorFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
  try { await tick(); } finally { globalThis.fetch = priorFetch; }
  assert.equal(selectedAssets(f.shot.id, "image")?.id, replacement.id);
  assert.equal(getKeyframeImageQc(f.image.id)?.status, "failed");
  const final = pipelineState(f.episode.id);
  assert.deepEqual(final.retryAttempts, state.retryAttempts);
  assert.deepEqual(final.stageRetryAttempts, state.stageRetryAttempts);
  assert.equal(final.keyframeSelectionRecoveries[replacement.id].previousAssetId, f.image.id);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='image'", f.shot.id)!.n, 1);
});

test("通过候选不得替换已在执行的视频参考或复活取消的自动化", async () => {
  for (const guard of ["video", "cancelled"] as const) {
    const f = fixture(); mountReady(f); reviewedReplacement(f);
    startEpisodePipeline(f.episode.id, { executionMode: "end-to-end", resplitPolicy: "continue" });
    run("UPDATE episode_pipelines SET status=?,stage='generate-keyframes' WHERE episode_id=?", guard === "cancelled" ? "cancelled" : "attention", f.episode.id);
    if (guard === "video") insertJob(f, "running", "video");
    await tick();
    assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
    assert.equal(getEpisodePipeline(f.episode.id)?.status, guard === "cancelled" ? "cancelled" : "attention");
  }
});
