import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { strategyReport } from "../shots/fixtures/strategy-audit.ts";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-pipeline-mode-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { createDrama, createEpisode, createShot, createShotAsset, getShot, selectAsset, selectedAssets, updateDrama } = await import("../domain.ts");
const { db, get, run, toJson } = await import("../db.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { upsertProfile } = await import("../providers/registry.ts");
const { createAssemblyFromEpisode, getAssembly, saveAssembly } = await import("../assembly/assembly.ts");
const { addShotAssetRef, listShotAssetRefs, removeShotAssetRef } = await import("../assets/shot-refs.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { recordAssetCoverageBasis } = await import("../assets/asset-coverage-basis.ts");
const { hasVisibleCharacterMention } = await import("../assets/character-mentions.ts");
const { setSceneRelation } = await import("../shots/scene-continuity.ts");
const { getEpisodePipeline, getPipelineExecutionSnapshot, isAutoRepairableKeyframeFailure, keyframeAssetCoverageIssue, keyframeConsecutiveHardFailures, keyframeGenerationInputStale, keyframeInputSignature, keyframeQcTimeoutForRetry, pauseEpisodePipeline, regenerateDramaVideos, resolveDirectorAdvice, resumeEpisodePipeline, retrySkippedKeyframe, startAssemblyAutomation, startEpisodePipeline, submittedJimengJobWithoutVideo, tickEpisodePipelines } = await import("./episode-pipeline.ts");

afterEach(async () => {
  // Media work now yields to other lanes. Never close the shared fixture database
  // or let the next test dispatch old fixtures while a previous tick is unwinding.
  run("UPDATE episode_pipelines SET status='paused' WHERE status='running'");
  for (let attempt = 0; attempt < 500 && getPipelineExecutionSnapshot().lanes.some((lane) => lane.active); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(getPipelineExecutionSnapshot().lanes.every((lane) => !lane.active), "all local pipeline ticks must settle before test teardown");
});

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

function fixture(title: string) {
  const drama = createDrama({
    title,
    enginePreferences: { automationMode: "deepseek", "kernel.engine.pipeline.text": "text-deepseek" },
  });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "测试集", sourceScript: "角色甲进入房间。" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "进入房间", durationMs: 10_000 });
  return { drama, episode, shot };
}

test("任务摘要按当前优选事实标记整集关键帧等待，不改写检查点或启动生成", () => {
  const { drama, episode, shot } = fixture("任务中心关键帧确认摘要");
  const missing = createShot({ episodeId: episode.id, code: "SH002", title: "只有候选", ord: 2 });
  const blocked = createShot({ episodeId: episode.id, code: "SH003", title: "真实问题", ord: 3 });
  startEpisodePipeline(episode.id, { executionMode: "keyframe-gated", runScope: "production" });
  const parent = get<{ id: string; run_id: string }>("SELECT id,run_id FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',state_json=? WHERE id=?",
    toJson({ shotSchedulerVersion: 1 }), parent.id);
  // Initialize the existing lazy child schema before measuring read-only work.
  getPipelineExecutionSnapshot(drama.id);
  const at = new Date().toISOString();
  for (const current of [shot, missing, blocked]) run(`INSERT INTO episode_shot_pipelines
    (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,
     progress,message,error_json,created_at,updated_at) VALUES (?,?,?,?,?,'paused','keyframe-review','{}',?,NULL,.62,?,?,?,?)`,
    `gate_${current.id}`, parent.id, current.id, episode.id, parent.run_id, toJson({ completionTarget: "keyframes" }),
    "旧记录：已优选 1，待人工确认 0", current.id === blocked.id ? toJson({ code: "SOURCE_INVALID", message: "来源核验未通过" }) : null, at, at);
  const selected = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png",
    path: join(testDataDir, "gate-display-only-missing.png"), bytes: 1, sha256: "selected-display-fact" });
  selectAsset(shot.id, selected.id);
  createShotAsset({ dramaId: drama.id, shotId: missing.id, kind: "image", mime: "image/png",
    path: join(testDataDir, "gate-unselected-candidate.png"), bytes: 1, sha256: "candidate-only" });
  const video = createShotAsset({ dramaId: drama.id, shotId: missing.id, kind: "video", mime: "video/mp4",
    path: join(testDataDir, "gate-selected-video.mp4"), bytes: 1, sha256: "video-only" });
  selectAsset(missing.id, video.id);
  const blockedImage = createShotAsset({ dramaId: drama.id, shotId: blocked.id, kind: "image", mime: "image/png",
    path: join(testDataDir, "gate-blocked-image.png"), bytes: 1, sha256: "selected-with-real-problem" });
  selectAsset(blocked.id, blockedImage.id);
  const before = get<{ n: number }>("SELECT total_changes() n")!.n;
  const jobsBefore = get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n;
  const read = () => getPipelineExecutionSnapshot(drama.id).pipelines.find(item => item.id === parent.id)!.checkpoints!;
  let children = read();
  assert.equal(children.find(child => child.shotId === shot.id)?.keyframeGateWaiting, true,
    "Selection is a display fact, not a file/QC readiness claim");
  assert.equal(children.find(child => child.shotId === missing.id)?.keyframeGateWaiting, false,
    "A stale success message, unselected image or selected video cannot stand in for a selected image");
  assert.equal(children.find(child => child.shotId === blocked.id)?.keyframeGateWaiting, false,
    "An actual error takes precedence over selection");
  assert(children.every(child => typeof child.keyframeGateWaiting === "boolean"));
  assert.equal(get<{ n: number }>("SELECT total_changes() n")!.n, before);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, jobsBefore);
  run("UPDATE assets SET selected=0 WHERE id=?", selected.id);
  assert.equal(read().find(child => child.shotId === shot.id)?.keyframeGateWaiting, false);
  selectAsset(shot.id, selected.id);
  assert.equal(read().find(child => child.shotId === shot.id)?.keyframeGateWaiting, true);
  run("DELETE FROM assets WHERE id=?", selected.id);
  children = read();
  assert.equal(children.find(child => child.shotId === shot.id)?.keyframeGateWaiting, false,
    "Deleted selection cannot survive in feed presentation state");
  run("UPDATE episode_pipelines SET status='paused' WHERE id=?", parent.id);
});

test("仅标准分段关键帧闸门标记待整集确认，人工暂停和独立人工问题保持区分", () => {
  const { drama, episode, shot } = fixture("任务中心关键帧暂停边界");
  startEpisodePipeline(episode.id, { executionMode: "keyframe-gated", runScope: "production" });
  const parent = get<{ id: string; run_id: string; config_json: string }>("SELECT id,run_id,config_json FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const originalConfig = JSON.parse(parent.config_json);
  const gateState = { shotSchedulerVersion: 1, completionTarget: "keyframes" };
  run("UPDATE episode_pipelines SET status='paused',stage='keyframe-review',state_json=? WHERE id=?", toJson(gateState), parent.id);
  getPipelineExecutionSnapshot(drama.id);
  const childId = `gate_${shot.id}`, at = new Date().toISOString();
  run(`INSERT INTO episode_shot_pipelines
    (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,
     progress,message,error_json,created_at,updated_at) VALUES (?,?,?,?,?,'paused','keyframe-review','{}','{}',NULL,.62,'',NULL,?,?)`,
    childId, parent.id, shot.id, episode.id, parent.run_id, at, at);
  const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png",
    path: join(testDataDir, "gate-boundary-image.png"), bytes: 1, sha256: "gate-boundary-image" });
  selectAsset(shot.id, image.id);
  const read = () => getPipelineExecutionSnapshot(drama.id).pipelines.find(item => item.id === parent.id)!.checkpoints![0];
  assert.equal(read().keyframeGateWaiting, true, "The normal whole-episode gate is itself paused");
  run("UPDATE episode_pipelines SET stage='generate-keyframes' WHERE id=?", parent.id);
  assert.equal(read().keyframeGateWaiting, false, "An explicit pause at another stage is not the completed keyframe gate");
  run("UPDATE episode_pipelines SET stage='keyframe-review',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), parent.id);
  assert.equal(read().keyframeGateWaiting, false, "A paused stage without the completion receipt is not inferred from its label");
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson(gateState), parent.id);
  for (const patch of [{ executionMode: "end-to-end" }, { runScope: "assembly" }]) {
    run("UPDATE episode_pipelines SET config_json=? WHERE id=?", toJson({ ...originalConfig, ...patch }), parent.id);
    assert.equal(read().keyframeGateWaiting, false);
  }
  run("UPDATE episode_pipelines SET config_json=? WHERE id=?", parent.config_json, parent.id);
  run("UPDATE episode_shot_pipelines SET status='running' WHERE id=?", childId);
  assert.equal(read().status, "paused", "Whole-episode pause still projects its original child state");
  assert.equal(read().keyframeGateWaiting, false, "A projected pause cannot qualify a raw running child");
  run("UPDATE episode_shot_pipelines SET status='paused',active_job_id='original-live-job' WHERE id=?", childId);
  assert.equal(read().keyframeGateWaiting, false);
  const item = createAssetItem({ dramaId: drama.id, kind: "prop", itemType: "prop-master", entityCode: "GATE", entityName: "控制台", title: "待核对原资产" });
  run("UPDATE episode_shot_pipelines SET active_job_id=NULL,state_json=? WHERE id=?", toJson({
    assetPreparationFailures: { [item.id]: { code: "CODEX_IMAGE_FILE_MISSING", message: "原图缺失", jobId: null, failedAt: at, retryable: false } },
  }), childId);
  const problem = read();
  assert.equal(problem.messageInfo?.attention, false, "Paused checkpoints retain the existing attention policy");
  assert(problem.messageInfo?.blockers.some(blocker => blocker.mode === "manual"));
  assert.equal(problem.keyframeGateWaiting, false, "An independent unresolved manual problem must not get the reassuring gate label");
});

test("即梦已提交后本地回收失败不得自动创建第二个付费视频任务", async () => {
  const { drama, episode, shot } = fixture("即梦提交后回收超时保护");
  startEpisodePipeline(episode.id, { resplitPolicy: "continue", videoProfileId: "video-jimeng-browser" });
  const jobId = "job_submitted_timeout_test";
  const taskDir = join(testDataDir, "assets", "jimeng-browser", "tasks");
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(taskDir, `${jobId}.json`), JSON.stringify({
    id: jobId, jobId, state: "failed", browserModel: "Seedance 2.5", options: {},
    createdAt: new Date().toISOString(), submittedAt: new Date().toISOString(),
    referenceImages: [], error: "网页回收超时",
  }));
  run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,error_json,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, jobId, drama.id, "video", "video-jimeng-browser", "{}", "shot", shot.id,
    "{}", "failed", toJson({ code: "JIMENG_BROWSER_FAILED", message: "回收超时" }), new Date().toISOString());
  assert.equal(submittedJimengJobWithoutVideo(shot.id), jobId);
  run("UPDATE episode_pipelines SET status='running',stage='generate-videos',active_job_id=?,state_json=? WHERE episode_id=?",
    jobId, toJson({ activeAction: "video", activeTargetId: shot.id }), episode.id);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, job: { id: jobId, status: "failed",
    error: { code: "JIMENG_BROWSER_FAILED", message: "回收超时" } } }),
  { status: 200, headers: { "content-type": "application/json" } });
  try {
    await tickEpisodePipelines("http://127.0.0.1:1");
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    globalThis.fetch = originalFetch;
  }
  const stopped = getEpisodePipeline(episode.id)!;
  assert.equal(stopped.status, "attention");
  assert.equal(stopped.error?.code, "JIMENG_SUBMITTED_RESULT_UNRESOLVED");
  run("UPDATE episode_pipelines SET status='running',active_job_id=NULL,state_json=? WHERE episode_id=?", toJson({}), episode.id);
  await tickEpisodePipelines("http://127.0.0.1:1");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(getEpisodePipeline(episode.id)?.status, "attention");
  assert.equal(get<{ count: number }>("SELECT COUNT(*) AS count FROM jobs WHERE target_id=? AND capability='video'", shot.id)?.count, 1);
  const localVideo = join(testDataDir, "recovered.mp4");
  writeFileSync(localVideo, "video");
  const recovered = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
    path: localVideo, bytes: 5, durationMs: 10_000, sha256: "recovered-submitted-video" });
  selectAsset(shot.id, recovered.id);
  assert.equal(submittedJimengJobWithoutVideo(shot.id), undefined);
});

test("关键帧质检首次遵循组合超时，技术超时后只对同一候选递增等待预算", () => {
  assert.equal(keyframeQcTimeoutForRetry(1_200_000, 0), undefined);
  assert.equal(keyframeQcTimeoutForRetry(1_200_000, 1), 1_800_000);
  assert.equal(keyframeQcTimeoutForRetry(1_200_000, 2), 2_400_000);
  assert.equal(keyframeQcTimeoutForRetry(1_200_000, 3), 2_400_000);
});

test("一站到底只把可重规划的关键帧硬门禁送入自动修复，不掩盖资产或人工决策缺口", () => {
  for (const code of ["KEYFRAME_REPEAT_HARD_GATE", "KEYFRAME_STRATEGY_CHANGE_REQUIRED", "KEYFRAME_REMEDIATION_REQUIRED"])
    assert.equal(isAutoRepairableKeyframeFailure(code), true, code);
  for (const code of ["KEYFRAME_ASSET_COVERAGE_BLOCKED", "SCENE_RELATION_REVIEW_REQUIRED", "KEYFRAME_IMAGE_QC_ERROR"])
    assert.equal(isAutoRepairableKeyframeFailure(code), false, code);
});

test("同镜同方案硬质检改换分类仍累计；改动生成输入后才重置", () => {
  const earlier = { shotId: "sht_e01_sh005", category: "剧情状态", consecutive: 1,
    remediationSignature: "metal-cup-and-sword-plan" };
  assert.equal(keyframeConsecutiveHardFailures(earlier, earlier.shotId, "metal-cup-and-sword-plan"), 2);
  assert.equal(keyframeConsecutiveHardFailures({ ...earlier, category: "道具连续性", consecutive: 2 },
    earlier.shotId, "metal-cup-and-sword-plan"), 3);
  assert.equal(keyframeConsecutiveHardFailures(earlier, earlier.shotId, "replanned-sword-action"), 1);
  assert.equal(keyframeConsecutiveHardFailures(earlier, "sht_other", "metal-cup-and-sword-plan"), 1);
});

test("生图期间资产改挂后旧候选失效；新任务签名也覆盖提示词和上一镜变化", () => {
  const legacy = { options: { referencePacking: { slots: [
    { members: [{ logicalId: "ait_person" }, { logicalId: "ait_porcelain" }] },
  ] } } };
  assert.equal(keyframeGenerationInputStale(legacy, "current", ["ait_person", "ait_metal"]), true);
  assert.equal(keyframeGenerationInputStale(legacy, "current", ["ait_person", "ait_porcelain"]), false);
  assert.equal(keyframeGenerationInputStale({ options: { keyframeSourceSignature: "before" } }, "after", []), true);
  assert.equal(keyframeGenerationInputStale({ options: { keyframeSourceSignature: "after" } }, "after", []), false);
});

test("改挂正式资产时清除旧 QC 的系统修正文字，不再把矛盾造型注入下一次生图", () => {
  const { drama, shot } = fixture("资产改挂清理旧质检指令测试");
  const itemId = "ait_review_clear_test";
  run(`INSERT INTO asset_items (id,drama_id,kind,entity_code,entity_name,item_type,uid,title,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, itemId, drama.id, "prop", "CUP", "酒杯", "prop-master", "S-PROP-CUP-A-00", "酒杯锚点",
    "approved", new Date().toISOString(), new Date().toISOString());
  const corrected = "左上金属杯；右上金属杯；左下金属杯；右下金属杯。\n【系统自动审核修正·开始】\n改成瓷杯\n【系统自动审核修正·结束】";
  run("UPDATE shots SET keyframe_prompt=?,spec_json=? WHERE id=?", corrected,
    toJson({ autoReview: { "keyframe-image": { status: "fail" }, keyframe: { status: "pass" } } }), shot.id);
  const added = addShotAssetRef({ shotId: shot.id, itemId });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  assert.doesNotMatch(getShot(shot.id)!.keyframePrompt, /改成瓷杯/);
  assert.equal(JSON.parse(getShot(shot.id)!.specJson).autoReview.keyframe.status, "pass");
  assert.equal(JSON.parse(getShot(shot.id)!.specJson).autoReview["keyframe-image"], undefined);
  run("UPDATE shots SET keyframe_prompt=? WHERE id=?", corrected, shot.id);
  assert.equal(removeShotAssetRef(shot.id, added.ref.id), true);
  assert.doesNotMatch(getShot(shot.id)!.keyframePrompt, /改成瓷杯/);
});

test("自动附加质检意见不算改变生图策略，修改四格机位才算", () => {
  const { shot } = fixture("空间关系重试签名测试");
  run("UPDATE shots SET prompt=?,keyframe_prompt=?,spec_json=? WHERE id=?",
    "废船机翼托住转运艇船腹", "左上驾驶舱；右下驾驶舱透窗看接触", "{}", shot.id);
  const before = keyframeInputSignature(getShot(shot.id)!);
  run("UPDATE shots SET keyframe_prompt=?,spec_json=? WHERE id=?",
    "左上驾驶舱；右下驾驶舱透窗看接触\n【系统自动审核修正·开始】\n请画清接触\n【系统自动审核修正·结束】",
    '{"autoReview":{"keyframe-image":{"status":"fail"}}}', shot.id);
  assert.equal(keyframeInputSignature(getShot(shot.id)!), before);
  run("UPDATE shots SET keyframe_prompt=? WHERE id=?", "左上驾驶舱；右下舱外侧视，翼根和船腹接触点同框", shot.id);
  assert.notEqual(keyframeInputSignature(getShot(shot.id)!), before);
});

test("E55 旧硬门禁续跑先自动重规划四格，而非原样重复付费生图", async () => {
  const { drama, episode, shot } = fixture("E55 状态演化隔离测试");
  updateDrama(drama.id, { enginePreferences: { automationMode: "codex", "kernel.engine.pipeline.text": "text-codex-local" } });
  upsertProfile({ id: "text-codex-local", label: "测试 Codex 文本", capability: "text", adapter: "codex-agent", config: {} });
  run("UPDATE shots SET prompt=?,keyframe_prompt=? WHERE id=?", "通风口逐格闭合", "右下终端独占画面，通风口保持闭合", shot.id);
  startEpisodePipeline(episode.id, { executionMode: "keyframe-gated" });
  const signature = keyframeInputSignature(getShot(shot.id)!);
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',state_json=?,error_json=? WHERE episode_id=?",
    toJson({ keyframeHardFailure: { shotId: shot.id, category: "状态演化", consecutive: 2, remediationSignature: signature },
      retryAttempts: { [`generate-keyframes:keyframe-image:${shot.id}`]: { attempts: 3, stage: "generate-keyframes",
        action: "keyframe-image", targetId: shot.id, code: "KEYFRAME_IMAGE_REVIEW_FAILED", message: "旧方案重试", updatedAt: new Date().toISOString() } } }),
    toJson({ code: "KEYFRAME_REPEAT_HARD_GATE", message: "通风口未闭合" }), episode.id);
  const resumed = resumeEpisodePipeline(episode.id);
  assert.equal(resumed?.keyframeBlocks.length, 1);
  assert.equal(resumed?.keyframeBlocks[0]?.shotCode, "SH001");
  assert.equal(resumed?.keyframePhaseComplete, false);

  // 直接回到生图阶段模拟其它依赖项已经备齐；被隔离镜头不得触发付费接口。
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id<>?", episode.id);
  run("UPDATE episode_pipelines SET status='running',stage='generate-keyframes' WHERE episode_id=?", episode.id);
  await tickEpisodePipelines("http://127.0.0.1:1");
  const blocked = getEpisodePipeline(episode.id)!;
  assert.equal(blocked.status, "running");
  assert.equal(blocked.stage, "generate-keyframes");
  assert.ok(blocked.activeJobId, blocked.message);
  assert.equal(get<{ capability: string }>("SELECT capability FROM jobs WHERE id=?", blocked.activeJobId)?.capability, "text");
  assert.equal(blocked.counts.keyframes, 0);
  const panels = [
    { position: "左上", role: "First", description: "客舱广角，通风口叶片开始闭合，风道缝隙变小。" },
    { position: "右上", role: "过渡1", description: "同一组通风口接近闭合，人物回头确认终端的状态灯。" },
    { position: "左下", role: "过渡2", description: "风口叶片沿同一固定轴线完全闭合，遮住风道缝隙。" },
    { position: "右下", role: "Last", description: "斜侧中景，终端与完全闭合的通风口同框，人物确认安全状态。" },
  ];
  run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=? WHERE id=?",
    toJson({ kind: "text", text: JSON.stringify({ panels, prompt: "四格重新规划" }) }), new Date().toISOString(), blocked.activeJobId);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await tickEpisodePipelines("http://127.0.0.1:1");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const auditPipeline = getEpisodePipeline(episode.id)!;
  const auditCheckpoint = get<{state_json:string}>("SELECT state_json FROM episode_shot_pipelines WHERE episode_id=?", episode.id)
    ?? get<{state_json:string}>("SELECT state_json FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const auditState = JSON.parse(auditCheckpoint.state_json);
  assert.ok(auditState.keyframeRemediationJob?.validationInput);
  assert.equal(getShot(shot.id)?.keyframePanels.length, 0, "独立审核前不覆盖输入");
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",
    toJson({ kind: "text", text: toJson(strategyReport(auditState.keyframeRemediationJob.validationInput)) }), auditPipeline.activeJobId);
  await tickEpisodePipelines("http://127.0.0.1:1");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const changed = getEpisodePipeline(episode.id)!;
  assert.equal(changed.keyframeBlocks.length, 0, changed.message);
  assert.equal(changed.activeJobId, null);
  assert.equal(getShot(shot.id)?.keyframePanels.length, 4);
  assert.equal(changed.counts.keyframes, 0, "文本重规划不应伪称已经生图");
  const savedState = JSON.parse(get<{ state_json: string }>("SELECT state_json FROM episode_pipelines WHERE episode_id=?", episode.id)!.state_json);
  assert.equal(savedState.retryAttempts?.[`generate-keyframes:keyframe-image:${shot.id}`], undefined,
    "新方案必须清除旧图的重试预算，否则首次失败就会被误跳过");
  const childState = JSON.parse(get<{ state_json: string }>("SELECT state_json FROM episode_shot_pipelines WHERE scope_shot_id=?", shot.id)!.state_json);
  assert.equal(childState.retryAttempts?.[`generate-keyframes:keyframe-image:${shot.id}`], undefined,
    "本镜检查点与整集汇总必须一致");
  assert.equal(childState.keyframeRemediationAttempts[shot.id].attempts, 1,
    "图像新方案不清空外层重规划历史");
  pauseEpisodePipeline(episode.id);
});

test("人物名只作玉佩归属时不补挂人物；本人另行出场时仍识别", () => {
  assert.equal(hasVisibleCharacterMention("苏靖", "苏昭宁左掌握着苏靖玉佩，独自夺剑。"), false);
  assert.equal(hasVisibleCharacterMention("苏靖", "苏昭宁左掌握着苏靖玉佩，苏靖从门外进来。"), true);
});

test("E01 一站到底旧硬门禁两次文本失败后仍可继续重规划，不复用失败任务或付费生图", async () => {
  const { drama, episode, shot } = fixture("E01 一站到底自动返工上限测试");
  updateDrama(drama.id, { enginePreferences: { automationMode: "codex", "kernel.engine.pipeline.text": "text-codex-local" } });
  upsertProfile({ id: "text-codex-local", label: "测试 Codex 文本", capability: "text", adapter: "codex-agent", config: {} });
  run("UPDATE shots SET prompt=?,keyframe_prompt=? WHERE id=?", "沿用上镜金属空杯后完成反杀", "四格表现交接与反杀", shot.id);
  startEpisodePipeline(episode.id, { executionMode: "end-to-end" });
  const signature = keyframeInputSignature(getShot(shot.id)!);
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',state_json=?,error_json=? WHERE episode_id=?",
    toJson({ keyframeHardFailure: { shotId: shot.id, category: "道具连续性", consecutive: 2, remediationSignature: signature } }),
    toJson({ code: "KEYFRAME_REPEAT_HARD_GATE", message: "杯子形制跳变" }), episode.id);
  const resumed = resumeEpisodePipeline(episode.id);
  assert.equal(resumed?.status, "running");
  assert.equal(resumed?.keyframeBlocks[0]?.shotCode, "SH001");
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id<>?", episode.id);
  // 其余资产/提示词在真实 E01 已就绪；测试只聚焦既有硬门禁后的返工调度。
  run("UPDATE episode_pipelines SET status='running',stage='generate-keyframes' WHERE episode_id=?", episode.id);
  for (let attempt = 1; attempt <= 2; attempt++) {
    await tickEpisodePipelines("http://127.0.0.1:1");
    const planning = getEpisodePipeline(episode.id)!;
    assert.equal(planning.status, "running");
    assert.ok(planning.activeJobId, planning.message);
    assert.equal(get<{ capability: string }>("SELECT capability FROM jobs WHERE id=?", planning.activeJobId)?.capability, "text");
    run("UPDATE jobs SET status='failed',error_json=?,finished_at=? WHERE id=?",
      toJson({ code: "MOCK_TEXT_FAILURE", message: "规划服务暂不可用" }), new Date().toISOString(), planning.activeJobId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await tickEpisodePipelines("http://127.0.0.1:1");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await tickEpisodePipelines("http://127.0.0.1:1");
  const continuing = getEpisodePipeline(episode.id)!;
  assert.equal(continuing.status, "running");
  assert.equal(continuing.counts.keyframes, 0);
  assert.equal(get<{ count: number }>("SELECT COUNT(*) AS count FROM jobs WHERE target_id=? AND capability='text'", shot.id)?.count, 3);
  assert.equal(get<{ count: number }>("SELECT COUNT(*) AS count FROM jobs WHERE target_id=? AND capability='image'", shot.id)?.count, 0);
});

test("三镜无缝承接链等待最前镜修复，末镜不能越过中间镜抢跑", async () => {
  const { drama, episode, shot: first } = fixture("E01 无缝承接链测试");
  updateDrama(drama.id, { enginePreferences: { automationMode: "codex", "kernel.engine.pipeline.text": "text-codex-local" } });
  upsertProfile({ id: "text-codex-local", label: "测试 Codex 文本", capability: "text", adapter: "codex-agent", config: {} });
  const second = createShot({ episodeId: episode.id, code: "SH002", title: "承接一", durationMs: 10_000 });
  const third = createShot({ episodeId: episode.id, code: "SH003", title: "承接二", durationMs: 10_000 });
  setSceneRelation(second.id, "continuous", "承接前镜结尾");
  setSceneRelation(third.id, "continuous", "承接前镜结尾");
  startEpisodePipeline(episode.id, { executionMode: "end-to-end" });
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id<>?", episode.id);
  run("UPDATE episode_pipelines SET status='running',stage='generate-keyframes',state_json=? WHERE episode_id=?",
    toJson({ keyframeBlocks: { [first.id]: { shotId: first.id, shotCode: first.code,
      category: "道具连续性", reason: "首镜待重规划", inputSignature: keyframeInputSignature(getShot(first.id)!),
      blockedAt: new Date().toISOString() } } }), episode.id);
  await tickEpisodePipelines("http://127.0.0.1:1");
  const pipeline = getEpisodePipeline(episode.id)!;
  assert.equal(pipeline.status, "running", pipeline.message);
  assert.ok(pipeline.activeJobId, pipeline.message);
  assert.equal(get<{ capability: string; target_id: string }>("SELECT capability,target_id FROM jobs WHERE id=?", pipeline.activeJobId)?.capability, "text");
  assert.equal(get<{ target_id: string }>("SELECT target_id FROM jobs WHERE id=?", pipeline.activeJobId)?.target_id, first.id);
  assert.equal(get<{ count: number }>("SELECT COUNT(*) AS count FROM jobs WHERE target_id IN (?,?) AND capability='image'", second.id, third.id)?.count, 0);
  pauseEpisodePipeline(episode.id);
});

test("隔离镜头不挡住其它独立镜头的生成调度", async () => {
  const { episode, shot: blockedShot } = fixture("逐镜隔离继续调度测试");
  const independent = createShot({ episodeId: episode.id, code: "SH002", title: "独立空景", prompt: "空景，灯光变化。",
    durationMs: 8_000, keyframePanels: [
      { position: "左上", role: "First", description: "空景。" },
      { position: "右上", role: "过渡1", description: "灯光变化。" },
      { position: "左下", role: "过渡2", description: "空景。" },
      { position: "右下", role: "Last", description: "空景结束。" },
    ] });
  recordAssetCoverageBasis(independent.id, "test:confirmed-empty-scene-inventory");
  startEpisodePipeline(episode.id, { executionMode: "keyframe-gated" });
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id<>?", episode.id);
  run("UPDATE episode_pipelines SET status='running',stage='generate-keyframes',state_json=? WHERE episode_id=?",
    toJson({ keyframeBlocks: { [blockedShot.id]: { shotId: blockedShot.id, shotCode: blockedShot.code,
      category: "状态演化", reason: "固定机位尚未调整", inputSignature: keyframeInputSignature(getShot(blockedShot.id)!),
      blockedAt: "2026-01-01T00:00:00.000Z" } } }), episode.id);
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = async (input) => {
    requested.push(String(input));
    return new Response(JSON.stringify({ job: { id: "job_mock_independent" } }),
      { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await tickEpisodePipelines("http://127.0.0.1:1");
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(requested.length, 1);
  assert.match(requested[0]!, new RegExp(independent.id));
  assert.doesNotMatch(requested[0]!, new RegExp(blockedShot.id));
  assert.equal(getEpisodePipeline(episode.id)?.status, "running");
  assert.equal(getEpisodePipeline(episode.id)?.keyframeBlocks.length, 1);
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", episode.id);
});

test("道具无来由坠落只隔离冲突镜头，独立镜头仍可排队生成", async () => {
  const { drama, episode, shot: blockedShot } = fixture("道具连续性逐镜隔离测试");
  createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "CROWN", entityName: "凤冠",
    itemType: "prop-master", title: "凤冠" });
  run("UPDATE shots SET video_prompt=? WHERE id=?", "凤冠从苏昭宁头上坠落。", blockedShot.id);
  const independent = createShot({ episodeId: episode.id, code: "SH002", title: "独立空景", prompt: "空景，灯光变化。",
    durationMs: 8_000, keyframePanels: [
      { position: "左上", role: "First", description: "空景。" },
      { position: "右上", role: "过渡1", description: "灯光变化。" },
      { position: "左下", role: "过渡2", description: "空景。" },
      { position: "右下", role: "Last", description: "空景结束。" },
    ] });
  recordAssetCoverageBasis(independent.id, "test:confirmed-empty-scene-inventory");
  startEpisodePipeline(episode.id, { executionMode: "keyframe-gated" });
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id<>?", episode.id);
  run("UPDATE episode_pipelines SET status='running',stage='generate-keyframes' WHERE episode_id=?", episode.id);
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = async (input) => {
    requested.push(String(input));
    return new Response(JSON.stringify({ job: { id: "job_mock_prop_independent", status: "queued" } }),
      { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await tickEpisodePipelines("http://127.0.0.1:1"); // 先记录可见隔离项
    await tickEpisodePipelines("http://127.0.0.1:1"); // 再调度独立镜头
  } finally {
    globalThis.fetch = originalFetch;
  }
  // A scheduler yield may let the first dispatch finish before the second tick.
  // Polling that same queued job is permitted; a second generation is not.
  assert.deepEqual(requested.filter(url => !url.endsWith("/api/jobs/job_mock_prop_independent")),
    [`http://127.0.0.1:1/api/shots/${independent.id}/generate`]);
  assert.ok(requested.every(url => !url.includes(blockedShot.id)));
  assert.equal(getEpisodePipeline(episode.id)?.propContinuityBlocks.length, 1);
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", episode.id);
});

test("异步任务发起期间暂停流水线，旧 tick 不得将状态写回运行中", async () => {
  const { episode, shot } = fixture("并发暂停状态守卫测试");
  run("UPDATE shots SET prompt=?,keyframe_prompt=? WHERE id=?", "空景中的一盏灯点亮。", "空景四格：灯从暗到亮。", shot.id);
  recordAssetCoverageBasis(shot.id, "test:confirmed-empty-scene-inventory");
  startEpisodePipeline(episode.id, { executionMode: "end-to-end" });
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id<>?", episode.id);
  run("UPDATE episode_pipelines SET status='running',stage='generate-keyframes' WHERE episode_id=?", episode.id);
  const originalFetch = globalThis.fetch;
  let signalRequested!: () => void;
  let releaseFetch!: () => void;
  const requested = new Promise<void>((resolve) => { signalRequested = resolve; });
  globalThis.fetch = async () => {
    signalRequested();
    await new Promise<void>((resolve) => { releaseFetch = resolve; });
    return new Response(JSON.stringify({ job: { id: "job_mock_after_pause" } }),
      { status: 202, headers: { "content-type": "application/json" } });
  };
  try {
    await tickEpisodePipelines("http://127.0.0.1:1");
    await Promise.race([requested, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("未发起生图请求")), 1000))]);
    assert.equal(pauseEpisodePipeline(episode.id)?.status, "paused");
    releaseFetch();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(getEpisodePipeline(episode.id)?.status, "paused");
  } finally {
    releaseFetch?.();
    globalThis.fetch = originalFetch;
  }
});

test("历史跳过的关键帧须逐镜显式解除，保留其它检查点", () => {
  const { episode, shot } = fixture("旧跳过恢复测试");
  startEpisodePipeline(episode.id, { executionMode: "keyframe-gated" });
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',state_json=? WHERE episode_id=?",
    toJson({ skippedTasks: { [shot.id]: { targetId: shot.id, label: shot.code, stage: "generate-keyframes",
      action: "keyframe-image", code: "KEYFRAME_IMAGE_REVIEW_FAILED", message: "身份错误", attempts: 4,
      skippedAt: new Date().toISOString() } }, assemblyId: "keep-me" }), episode.id);
  const retried = retrySkippedKeyframe(episode.id, shot.id);
  assert.equal(retried?.status, "paused");
  assert.equal(retried?.skippedTasks.length, 0);
  assert.equal(retried?.outputs.assemblyId, "keep-me");
});

test("高品质流水线保存关键帧分段策略", () => {
  const { episode } = fixture("分段模式测试");
  const pipeline = startEpisodePipeline(episode.id, { executionMode: "keyframe-gated" });
  assert.equal(pipeline?.config.executionMode, "keyframe-gated");
  assert.equal(pipeline?.config.runScope, "production");
});

test("旧流水线从检查点续跑时保存用户新选择的关键帧分段模式", () => {
  const { episode } = fixture("旧流水线切换模式测试");
  startEpisodePipeline(episode.id, { executionMode: "end-to-end" });
  const legacyConfig = { ...getEpisodePipeline(episode.id)!.config };
  delete legacyConfig.executionMode;
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',config_json=? WHERE episode_id=?", toJson(legacyConfig), episode.id);
  const resumed = resumeEpisodePipeline(episode.id, { executionMode: "keyframe-gated" });
  assert.equal(resumed?.config.executionMode, "keyframe-gated");
  assert.equal(resumed?.status, "running");
});

test("关键帧生成前补挂同剧已批准的人物面部和全身资产，重复检查不产生重复引用", () => {
  const { drama, shot } = fixture("遗漏配角自动补挂测试");
  run("UPDATE shots SET prompt=? WHERE id=?", "患者和螺丝同框。", shot.id);
  for (const [index, name] of ["患者", "螺丝"].entries()) {
    for (const [typeIndex, itemType] of ["identity-face", "stage-outfit"].entries()) {
      const id = `ait_coverage_${index}_${typeIndex}`;
      const assetId = `ast_coverage_${index}_${typeIndex}`;
      const path = join(testDataDir, `${id}.png`);
      writeFileSync(path, "image");
      run(
        `INSERT INTO asset_items (id,drama_id,kind,entity_code,entity_name,item_type,uid,title,status,approved_asset_id,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, drama.id, "character", `C${index}`, name, itemType, `P-C${index}-A-${typeIndex}`, `${name}${itemType}`, "approved", assetId, new Date().toISOString(), new Date().toISOString(),
      );
      run(
        `INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`,
        assetId, drama.id, id, "image", "image/png", path, 5, assetId, 1, new Date().toISOString(),
      );
    }
  }
  run("UPDATE asset_items SET spec_json=? WHERE id=?", '{"relationship":"认识螺丝"}', "ait_coverage_0_0");
  assert.equal(keyframeAssetCoverageIssue(getShot(shot.id)!), null);
  assert.equal(listShotAssetRefs(shot.id).length, 4);
  assert.equal(keyframeAssetCoverageIssue(getShot(shot.id)!), null);
  assert.equal(listShotAssetRefs(shot.id).length, 4);
});

test("居民公投界面不是居民本人出场，派生提示词也不能凭空补挂人物", () => {
  const { drama, shot } = fixture("界面词不补挂人物测试");
  assert.equal(hasVisibleCharacterMention("居民", "启动居民公投，打开全城居民投票入口"), false);
  assert.equal(hasVisibleCharacterMention("居民", "一名居民站在终端前投票"), true);
  for (const [index, itemType] of ["identity-face", "stage-outfit"].entries()) {
    const itemId = `ait_interface_resident_${index}`;
    const assetId = `ast_interface_resident_${index}`;
    const path = join(testDataDir, `${assetId}.png`);
    writeFileSync(path, "image");
    run(`INSERT INTO asset_items (id,drama_id,kind,entity_code,entity_name,item_type,uid,title,status,approved_asset_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, itemId, drama.id, "character", "NH2KG1", "居民", itemType,
      `P-NH2KG1-A-0${index}`, `居民${itemType}`, "approved", assetId, new Date().toISOString(), new Date().toISOString());
    run(`INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, assetId, drama.id, itemId, "image", "image/png", path, 5, assetId, 1, new Date().toISOString());
  }
  run("UPDATE shots SET prompt=?,keyframe_prompt=? WHERE id=?",
    "林见星在会议室启动居民公投，公共界面出现全城居民投票入口。",
    "众人目光转向屏幕，居民公投状态已开放。", shot.id);
  assert.equal(keyframeAssetCoverageIssue(getShot(shot.id)!), null);
  assert.equal(listShotAssetRefs(shot.id).length, 0);
  run("UPDATE shots SET prompt=? WHERE id=?", "一名居民站在终端前投票。", shot.id);
  assert.equal(keyframeAssetCoverageIssue(getShot(shot.id)!), null);
  assert.equal(listShotAssetRefs(shot.id).length, 2);
});

test("关键帧质量闸门要求每镜人工优选后才能继续", () => {
  const { drama, episode, shot } = fixture("关键帧闸门测试");
  startEpisodePipeline(episode.id, { executionMode: "keyframe-gated" });
  const config = getEpisodePipeline(episode.id)!.config;
  run(
    "UPDATE episode_pipelines SET status='paused',stage='keyframe-review',config_json=?,state_json=? WHERE episode_id=?",
    toJson(config), toJson({ completionTarget: "keyframes" }), episode.id,
  );
  assert.throws(() => resumeEpisodePipeline(episode.id), /没有人工优选关键帧/);

  const imagePath = join(testDataDir, "keyframe.png");
  writeFileSync(imagePath, "image");
  const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path: imagePath, bytes: 5, sha256: "image" });
  selectAsset(shot.id, image.id);
  const resumed = resumeEpisodePipeline(episode.id);
  assert.equal(resumed?.status, "running");
  assert.notEqual(resumed?.stage, "keyframe-review");
});

test("独立总装按最新优选视频反复启动，并锁定为 assembly scope", () => {
  const { drama, episode, shot } = fixture("可重复总装测试");
  const videoPath = join(testDataDir, "shot.mp4");
  writeFileSync(videoPath, "video");
  const video = createShotAsset({
    dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path: videoPath,
    bytes: 5, durationMs: 10_000, sha256: "video",
  });
  selectAsset(shot.id, video.id);

  const pipeline = startAssemblyAutomation(episode.id);
  assert.equal(pipeline?.stage, "create-assembly");
  assert.equal(pipeline?.config.runScope, "assembly");
  assert.equal(pipeline?.config.includeRecap, false);
  assert.equal(pipeline?.config.includePreview, true);
  assert.equal(pipeline?.config.includeBgm, true);
  assert.equal(pipeline?.config.includeCharacterLabels, true);
  assert.throws(() => startAssemblyAutomation(episode.id), /仍有自动化在运行/);
});

test("导演未执行建议必须逐项决定，否则不能进入总装 QC；决定后安全续跑", async () => {
  const { drama, episode, shot } = fixture("总装导演待处理闸门测试");
  const path = join(testDataDir, "director-gate.mp4");
  writeFileSync(path, "video");
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
    path, bytes: 5, durationMs: 10_000, sha256: "director-gate" });
  selectAsset(shot.id, asset.id);
  startAssemblyAutomation(episode.id);
  const created = await createAssemblyFromEpisode(episode.id);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const edlJson = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", created.assembly.id)!.edl_json;
  const directorReview = { assemblyId: created.assembly.id, runKey: "director-test-run", edlHash: createHash("sha256").update(edlJson).digest("hex"),
    pending: [{ id: "0", action: "manual", shotCode: shot.code, instruction: "核对对白是否保留", reason: "语义不可自动决定" }], decisions: {} };
  run("UPDATE episode_pipelines SET status='attention',stage='director-review',state_json=? WHERE episode_id=?",
    toJson({ assemblyId: created.assembly.id, directorRunKey: "director-test-run", directorReview, directorApplied: 1, directorSkipped: 1 }), episode.id);
  assert.throws(() => resumeEpisodePipeline(episode.id), /还有 1 项导演建议未处理/);
  assert.throws(() => resolveDirectorAdvice(episode.id, "0", "keep", ""), /至少写 4 个字/);
  const decided = resolveDirectorAdvice(episode.id, "0", "keep", "对白承载关键信息，保留原片");
  assert.equal(decided?.directorReview?.decisions["0"]?.choice, "keep");
  const resumed = resumeEpisodePipeline(episode.id);
  assert.equal(resumed?.stage, "assembly-qc");
  assert.equal(resumed?.status, "running");
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", episode.id);
});

test("人工修改总装后旧导演决策失效并重新审片", async () => {
  const { drama, episode, shot } = fixture("总装导演修改重审测试");
  const path = join(testDataDir, "director-recheck.mp4");
  writeFileSync(path, "video");
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
    path, bytes: 5, durationMs: 10_000, sha256: "director-recheck" });
  selectAsset(shot.id, asset.id);
  startAssemblyAutomation(episode.id);
  const created = await createAssemblyFromEpisode(episode.id);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const edlJson = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", created.assembly.id)!.edl_json;
  run("UPDATE episode_pipelines SET status='attention',stage='director-review',state_json=? WHERE episode_id=?",
    toJson({ assemblyId: created.assembly.id, directorRunKey: "old-director-run:safe-director-v2:old", directorReview: {
      assemblyId: created.assembly.id, runKey: "old-director-run", edlHash: createHash("sha256").update(edlJson).digest("hex"),
      pending: [{ id: "0", action: "manual", shotCode: shot.code, instruction: "调整节奏", reason: "人工判断" }], decisions: {},
    } }), episode.id);
  const clips = created.assembly.clips.map((clip) => ({ id: clip.id, shotId: clip.shotId, assetId: clip.assetId,
    sourceInMs: clip.sourceInMs, sourceOutMs: clip.sourceOutMs, transitionIn: clip.transitionIn,
    audioEnabled: clip.audioEnabled, speed: clip.speed + 0.05 }));
  assert.equal((await saveAssembly(created.assembly.id, { clips })).ok, true);
  const resumed = resumeEpisodePipeline(episode.id);
  assert.equal(resumed?.stage, "director-review");
  assert.equal(resumed?.directorReview, null);
  assert.equal(resumed?.status, "running");
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", episode.id);
});

test("自动导演返工缺关键帧时保留原视频和返工计划，不能继续总装假报完成", async () => {
  const { drama, episode, shot } = fixture("总装导演自动返工失败回退测试");
  const path = join(testDataDir, "director-regeneration-original.mp4");
  writeFileSync(path, "video");
  const original = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
    path, bytes: 5, durationMs: 10_000, sha256: "director-regeneration-original" });
  selectAsset(shot.id, original.id);
  startAssemblyAutomation(episode.id);
  const created = await createAssemblyFromEpisode(episode.id);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  run("UPDATE episode_pipelines SET status='running',stage='director-review',state_json=? WHERE episode_id=?",
    toJson({ assemblyId: created.assembly.id, directorRegeneration: { index: 0, tasks: [{ shotId: shot.id,
      shotCode: shot.code, instructions: ["修正人物出场"], originalAssetId: original.id }] },
    directorWarnings: [{ shotCode: shot.code, action: "manual", instruction: "修正人物出场", reason: "导演建议",
      status: "regenerating" }] }), episode.id);
  await tickEpisodePipelines("http://127.0.0.1:0");
  await new Promise((resolve) => setTimeout(resolve, 20));
  let pipeline = getEpisodePipeline(episode.id);
  assert.equal(pipeline?.status, "running");
  assert.equal(pipeline?.directorWarnings[0]?.status, "failed");
  assert.equal(selectedAssets(shot.id, "video")?.id, original.id);
  await tickEpisodePipelines("http://127.0.0.1:0");
  await new Promise((resolve) => setTimeout(resolve, 20));
  pipeline = getEpisodePipeline(episode.id);
  assert.equal(pipeline?.stage, "director-review");
  assert.equal(pipeline?.status, "attention");
  assert.equal(pipeline?.error?.code, "DIRECTOR_REPAIR_INCOMPLETE");
  assert.equal(pipeline?.directorWarnings[0]?.status, "failed");
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", episode.id);
});

test("自动导演返工成功后优选新视频并写入总装，保留原片对比记录", async () => {
  const { drama, episode, shot } = fixture("总装导演自动返工成功测试");
  const originalPath = join(testDataDir, "director-regeneration-before.mp4");
  const replacementPath = join(testDataDir, "director-regeneration-after.mp4");
  const keyframePath = join(testDataDir, "director-regeneration-keyframe.png");
  for (const path of [originalPath, replacementPath]) writeFileSync(path, Buffer.alloc(2048));
  writeFileSync(keyframePath, "asset");
  const original = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
    path: originalPath, bytes: 2048, durationMs: 10_000, sha256: "director-regeneration-before" });
  const replacement = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
    path: replacementPath, bytes: 2048, durationMs: 9_000, sha256: "director-regeneration-after" });
  const keyframe = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png",
    path: keyframePath, bytes: 5, sha256: "director-regeneration-keyframe" });
  selectAsset(shot.id, original.id);
  selectAsset(shot.id, keyframe.id);
  startAssemblyAutomation(episode.id);
  const created = await createAssemblyFromEpisode(episode.id);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, "job_director_mock", drama.id, "video", "video-jimeng-browser", "{}", "shot", shot.id,
  "{}", "succeeded", new Date().toISOString());
  run("UPDATE assets SET job_id=? WHERE id=?", "job_director_mock", replacement.id);
  run("UPDATE episode_pipelines SET status='running',stage='director-review',state_json=? WHERE episode_id=?",
    toJson({ assemblyId: created.assembly.id, directorRegeneration: { index: 0, tasks: [{ shotId: shot.id,
      shotCode: shot.code, instructions: ["修正镜头人物"], originalAssetId: original.id }] },
    directorWarnings: [{ shotCode: shot.code, action: "regenerate", instruction: "修正镜头人物", reason: "导演建议",
      status: "regenerating", originalAssetId: original.id }] }), episode.id);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => new Response(JSON.stringify(init?.method === "POST"
    ? { ok: true, job: { id: "job_director_mock" } }
    : { ok: true, job: { id: "job_director_mock", status: "succeeded", output: { assetId: replacement.id } } }),
  { status: 200, headers: { "content-type": "application/json" } });
  try {
    await tickEpisodePipelines("http://127.0.0.1:0");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(getEpisodePipeline(episode.id)?.activeJobId, "job_director_mock");
    pauseEpisodePipeline(episode.id);
    const resumed = resumeEpisodePipeline(episode.id);
    assert.equal(resumed?.stage, "director-review");
    assert.equal(resumed?.activeJobId, "job_director_mock");
    for (let attempt = 0; attempt < 100 && getEpisodePipeline(episode.id)?.stage === "director-review"; attempt++) {
      await tickEpisodePipelines("http://127.0.0.1:0");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  const pipeline = getEpisodePipeline(episode.id);
  assert.equal(pipeline?.stage, "assembly-qc");
  assert.equal(pipeline?.directorWarnings[0]?.status, "regenerated", JSON.stringify(pipeline?.directorWarnings));
  assert.equal(pipeline?.directorWarnings[0]?.originalAssetId, original.id);
  assert.equal(pipeline?.directorWarnings[0]?.newAssetId, replacement.id);
  assert.equal(selectedAssets(shot.id, "video")?.id, replacement.id);
  assert.equal(getAssembly(created.assembly.id)?.clips[0]?.assetId, replacement.id);
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", episode.id);
});

test('明确平台拒绝显示原拒绝原因，停止空回收且不新建付费视频', async () => {
  for (const [expectedCode,error] of [
    ['JIMENG_REFERENCE_POLICY_REJECTED','即梦明确拒绝此镜：你上传的图片不符合平台规则，请修改后重试。原记录没有可下载视频，已结束回收等待。'],
    ['JIMENG_CONTENT_POLICY_REJECTED','即梦明确拒绝此镜：内容不符合平台规则，请修改后重试。原记录没有可下载视频，已结束回收等待。'],
  ]) {
  const {drama,episode,shot}=fixture('真实即梦平台拒绝');
  startEpisodePipeline(episode.id,{resplitPolicy:'continue',videoProfileId:'video-jimeng-browser'});
  const jobId='job_platform_refusal_'+expectedCode, hash='a'.repeat(64), nonce='12345678-1234-1234-1234-123456789abc';
  const taskDir=join(testDataDir,'assets','jimeng-browser','tasks');mkdirSync(taskDir,{recursive:true});
  writeFileSync(join(taskDir,jobId+'.json'),JSON.stringify({id:jobId,state:'failed',browserModel:'Seedance 2.5',options:{},promptSha256:hash,
    createdAt:new Date().toISOString(),submittedAt:new Date().toISOString(),referenceImages:[],error,
    submissionAttempt:{version:1,jobId,nonce,promptSha256:hash,referenceSha256s:[],baselineRecordKeys:[],startedAt:new Date().toISOString(),pageUrl:'https://jimeng.jianying.com/ai-tool/generate'},
    boundRecord:{recordKey:'original-refused-record',submissionNonce:nonce}}));
  run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,error_json,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`,jobId,drama.id,'video','video-jimeng-browser','{}','shot',shot.id,'{}','failed',toJson({code:'JIMENG_BROWSER_FAILED',message:error}),new Date().toISOString());
  run("UPDATE episode_pipelines SET status='running',stage='generate-videos',active_job_id=?,state_json=? WHERE episode_id=?",jobId,toJson({activeAction:'video',activeTargetId:shot.id}),episode.id);
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async()=>new Response(JSON.stringify({ok:true,job:{id:jobId,status:'failed',error:{code:'JIMENG_BROWSER_FAILED',message:error}}}),{headers:{'content-type':'application/json'}});
  try{await tickEpisodePipelines('http://127.0.0.1:1');await new Promise(resolve=>setTimeout(resolve,30));}finally{globalThis.fetch=originalFetch;}
  const stopped=getEpisodePipeline(episode.id)!;assert.equal(stopped.status,'attention');assert.equal(stopped.error?.code,expectedCode);
  assert.ok(stopped.error?.message.includes(error));assert.equal(get<{count:number}>("SELECT COUNT(*) AS count FROM jobs WHERE target_id=? AND capability='video'",shot.id)?.count,1);
  }
});

test("自动总装启动前先采集每个分镜的最新视频结果", () => {
  const { drama, episode, shot } = fixture("总装前采集最新视频测试");
  const olderPath = join(testDataDir, "assembly-collect-older.mp4");
  writeFileSync(olderPath, "older");
  const older = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
    path: olderPath, bytes: 5, durationMs: 10_000, sha256: "assembly-collect-older" });
  selectAsset(shot.id, older.id);
  const latestPath = join(testDataDir, "assembly-collect-latest.mp4");
  writeFileSync(latestPath, "latest");
  const latest = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
    path: latestPath, bytes: 6, durationMs: 11_000, sha256: "assembly-collect-latest" });
  assert.equal(selectedAssets(shot.id, "video")?.id, older.id);

  const pipeline = startAssemblyAutomation(episode.id);
  assert.equal(pipeline?.stage, "create-assembly");
  assert.equal(selectedAssets(shot.id, "video")?.id, latest.id);
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", episode.id);
});

test("自动总装等待在途视频结果，不先用旧片总装", () => {
  const { drama, episode, shot } = fixture("总装等待在途视频测试");
  const path = join(testDataDir, "assembly-pending-video.mp4");
  writeFileSync(path, "video");
  const older = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
    path, bytes: 5, durationMs: 10_000, sha256: "assembly-pending-old" });
  selectAsset(shot.id, older.id);
  run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, "job_assembly_pending_video", drama.id, "video", "video-jimeng-browser", "{}",
    "shot", shot.id, "{}", "running", new Date().toISOString());

  assert.throws(() => startAssemblyAutomation(episode.id), /在生成/);
  run("UPDATE jobs SET status='succeeded' WHERE id='job_assembly_pending_video'");
});
