import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";

assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Run with --import ./scripts/test-runtime-isolation.mjs");
const temporaryRoot = realpathSync(tmpdir()), directory = mkdtempSync(join(temporaryRoot, "starforge-asset-audit-resume-"));
Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory, CODEX_HOME: join(directory, "private-no-login"),
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
const { db, all, get, run, toJson, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
const { createAssetItem, getAssetItem, composeAssetDesignFeedback, addRejection } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter, listAdapters } = await import("../providers/adapters/index.ts");
const { createJob, tick } = await import("../engine/runner.ts");
const { startEpisodePipeline, cancelEpisodePipeline, resumeEpisodePipeline, resumeEpisodeShotPipeline,
  getEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("./episode-pipeline.ts");
const { api } = await import("../api.ts");
const { assetDiscoveryInput, assetDiscoveryRequest } = await import("../assets/runtime-asset-discovery.ts");
const { prepareAssetBriefRequest, ASSET_BRIEF_SYSTEM_PROMPT, ASSET_BRIEF_OUTPUT_SCHEMA } = await import("../assets/brief-writer.ts");
const { assetPreparationInputVersion } = await import("./asset-preparation-policy.ts");
const originals = listAdapters().map(adapter => ({ adapter, run: adapter.run, submit: adapter.submit, poll: adapter.poll }));
const originalFetch = globalThis.fetch, textAdapter = getAdapter("codex-agent")!;
let audits = 0, generations = 0, approveReview = false, terminalFailure = false;
const brief = { visualIdentity: "八份厚度一致的纸质记录，整齐叠放，边角完整。", artDirection: "统一古装二维画风，形制准确。",
  materialsAndPalette: "米色纸张、细密纤维、柔和中性色。",
  prompt: "八份纸质记录整齐叠放，纸张材质、长宽和厚度稳定，完整居中展示。记录边角完整，纸张有清晰的自然纤维，米黄色调稳定，保持同一造型和比例。使用统一古装二维画风，干净中性背景，光照柔和，边界清楚，不放入任何人物或手部，不增加场景叙事、额外物件或水印。",
  negativePrompt: "人物，手，水印", warnings: [] };
beforeEach(() => {
  audits = 0; generations = 0; approveReview = false; terminalFailure = false;
  for (const { adapter } of originals) {
    const deny = async (): Promise<never> => assert.fail(`Private fixture forbids real adapter ${adapter.id}`);
    if (adapter.run) adapter.run = deny;
    if (adapter.submit) adapter.submit = deny;
    if (adapter.poll) adapter.poll = deny;
  }
  textAdapter.run = async (_context, request) => {
    if (request.options?.assetBriefTask) { generations++; return { ok: true, output: { kind: "text", text: toJson(brief) } }; }
    assert.equal(request.options?.taskRole, "workflow-auto-review"); audits++;
    if (!approveReview) return { ok: false, error: { code: "CODEX_RUN_FAILED", retryable: !terminalFailure,
      message: "exceeded retry limit, last status: 429 Too Many Requests" } };
    return { ok: true, output: { kind: "text", text: toJson({ status: "pass", score: 98, issues: [], warnings: [], feedback: "", findings: [] }) } };
  };
  globalThis.fetch = async (url, options) => {
    const parsed = new URL(String(url)); assert.equal(parsed.origin, "http://private-fixture.invalid");
    assert.match(parsed.pathname, /\/asset-items\/[^/]+\/design-brief\//, "Only the original completed brief may be read");
    return api.request(parsed.pathname.replace(/^\/api/, ""), options);
  };
});
afterEach(async () => {
  assert(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active));
  run("UPDATE episode_pipelines SET status='paused'");
  run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");
  for (const saved of originals) Object.assign(saved.adapter, { run: saved.run, submit: saved.submit, poll: saved.poll });
  globalThis.fetch = originalFetch;
});
after(() => {
  db.close(); assert.equal(dirname(directory), temporaryRoot); assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-asset-audit-resume-")); rmSync(directory, { recursive: true, force: true });
});
type Row = { id: string; run_id: string; state_json: string; status: string; active_job_id: string | null; updated_at: string };
async function step() {
  await tickEpisodePipelines("http://private-fixture.invalid");
  const deadline = Date.now() + 5000;
  while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active));
}
async function exhausted() {
  upsertProfile({ id: "text-codex-local", label: "Private text", capability: "text", adapter: "codex-agent",
    config: { accountConcurrencyKey: "private-asset-audit", timeoutMs: 1000 } });
  const drama = createDrama({ title: "凤阙九死隔离E17", enginePreferences: { automationMode: "codex", "kernel.engine.pipeline.image-attempt-limit": "8" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E17", title: "八份记录" });
  const shot = createShot({ episodeId: episode.id, code: "SH006", title: "记录", prompt: "八份记录放在桌面上。" });
  const item = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "RECORDS", entityName: "八份记录", itemType: "prop-master", title: "八份记录形制锚点" });
  addShotAssetRef({ shotId: shot.id, itemId: item.id });
  const pipeline = startEpisodePipeline(episode.id, { executionMode: "keyframe-gated", autoReviewEnabled: true })!;
  run("UPDATE episode_pipelines SET stage='prepare-assets',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), pipeline.id);
  getEpisodePipeline(episode.id);
  const childId = newId("spipe"), at = nowIso();
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,progress,message,created_at,updated_at)
    VALUES(?,?,?,?,?,'running','prepare-assets',?,'{}',18,'原设定审核',?,?)`, childId, pipeline.id, shot.id, episode.id, pipeline.runId, toJson(pipeline.config), at, at);
  const prepared = prepareAssetBriefRequest(item.id); assert(prepared.ok);
  const made = createJob({ capability: "text", profileId: "text-codex-local", targetType: "asset-item", targetId: item.id,
    request: { prompt: prepared.request.prompt, options: { taskRole: "asset-brief", assetBriefTask: true, assetBriefDeferredApproval: true,
      codexSystemPrompt: ASSET_BRIEF_SYSTEM_PROMPT, codexOutputSchema: ASSET_BRIEF_OUTPUT_SCHEMA, assetBriefAttempt: 0,
      assetBriefFeedbackSignature: prepared.request.feedbackSignature,
      pipelineOwner: { pipelineId: pipeline.id, runId: pipeline.runId, shotNodeId: childId } } } }); assert(made.ok);
  run("UPDATE episode_shot_pipelines SET active_job_id=?,state_json=? WHERE id=?", made.job.id,
    toJson({ activeAction: "asset-brief", activeTargetId: item.id, assetPhases: { [item.id]: "brief" },
      retryAttempts: { preserved: { attempts: 2 } }, keyframeRounds: { preserved: [{ imageLimit: 8, generations: ["paid-1", "paid-2"] }] } }), childId);
  await tick(undefined, "codex-asset-brief"); assert.equal(generations, 1);
  assert.equal(get<{ status: string }>("SELECT status FROM jobs WHERE id=?", made.job.id)?.status, "succeeded");
  const child = () => get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?", childId)!;
  const state = () => JSON.parse(child().state_json);
  for (let i = 0; i < 3; i++) {
    const current = state();
    if (current.activeRecoveryKey) {
      current.recoveryIssues[current.activeRecoveryKey].nextCheckAt = "2000-01-01T00:00:00Z";
      run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(current), childId);
    }
    await step();
  }
  const stopped = state(), key = stopped.activeRecoveryKey;
  assert.equal(audits, 3, toJson({ status: child().status, issue: stopped.recoveryIssues?.[key], audits, generations }));
  assert.equal(child().status, "attention"); assert.equal(stopped.recoveryIssues[key].status, "needs_decision");
  assert.deepEqual(stopped.recoveryIssues[key].attempts, { technical: 3, content: 0, paid: 0 });
  assert.equal(audits, 3); assert.equal(generations, 1);
  return { drama, episode, shot, item, pipeline, childId, jobId: made.job.id, child, state, key, stopped };
}

test("取消后重启只重审成功原brief；不重生成设定、图片或重置原质量预算", async () => {
  const f = await exhausted(), jobs = all("SELECT * FROM jobs ORDER BY id");
  await step(); assert.equal(audits, 3);
  cancelEpisodePipeline(f.episode.id); approveReview = true;
  const resumed = startEpisodePipeline(f.episode.id)!; assert.equal(resumed.runId, f.pipeline.runId);
  assert.equal(f.child().active_job_id, f.jobId);
  await step();
  assert.equal(audits, 4, "Explicit restart must actually reach the original brief review");
  assert.equal(generations, 1); assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
  const state = f.state();
  assert.equal(state.recoveryIssues[f.key].status, "resolved");
  assert.deepEqual(state.recoveryIssues[f.key].attempts, f.stopped.recoveryIssues[f.key].attempts);
  assert.deepEqual(state.retryAttempts, f.stopped.retryAttempts); assert.deepEqual(state.keyframeRounds, f.stopped.keyframeRounds);
  assert.equal(state.assetPhases[f.item.id], "image");
  assert(getAssetItem(f.item.id)?.specJson.includes(brief.prompt));
  assert.equal(all("SELECT id FROM assets WHERE asset_item_id=?", f.item.id).length, 0);
});

test("单镜明确续跑只增一次原审核；再次429保留technical4并停止，重复tick不循环", async () => {
  const f = await exhausted(), child = f.child(), jobs = all("SELECT * FROM jobs ORDER BY id");
  const options = { runId: f.pipeline.runId, checkpointId: child.id, checkpointUpdatedAt: child.updated_at };
  resumeEpisodeShotPipeline(f.episode.id, f.shot.id, options);
  resumeEpisodeShotPipeline(f.episode.id, f.shot.id, options);
  await step();
  assert.equal(audits, 4); assert.equal(f.child().status, "attention");
  assert.equal(f.state().recoveryIssues[f.key].status, "needs_decision");
  assert.deepEqual(f.state().recoveryIssues[f.key].attempts, { technical: 4, content: 0, paid: 0 });
  for (let i = 0; i < 4; i++) await step();
  assert.equal(audits, 4); assert.equal(generations, 1); assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
});

for (const scenario of ["quality-decision", "nonretryable", "cancelled-job", "foreign-owner", "old-run", "new-feedback", "changed-prompt", "changed-brief", "manual-hold"])
test(`明确重启不把安全或人工终态当技术审核放行：${scenario}`, async () => {
  const f = await exhausted(), state = f.state();
  if (scenario === "quality-decision") Object.assign(state.recoveryIssues[f.key], { category: "content", code: "ASSET_BRIEF_REVIEW_FAILED", action: "repair-input" });
  if (scenario === "nonretryable") state.recoveryIssues[f.key].retryable = false;
  if (scenario === "old-run") state.recoveryIssues[f.key].runId = "previous-run";
  if (scenario === "manual-hold") state.manualShotHold = { reason: "用户明确保留" };
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(state), f.childId);
  if (scenario === "cancelled-job") run("UPDATE jobs SET status='cancelled' WHERE id=?", f.jobId);
  if (scenario === "foreign-owner") run("UPDATE jobs SET input_json=json_set(input_json,'$.options.pipelineOwner.shotNodeId','another-node') WHERE id=?", f.jobId);
  if (scenario === "new-feedback") addRejection({ targetType: "asset-item", targetId: f.item.id, reason: "人工已改变资产要求" });
  if (scenario === "changed-prompt") run("UPDATE asset_items SET prompt='人工当前新描述' WHERE id=?", f.item.id);
  if (scenario === "changed-brief") run("UPDATE asset_items SET spec_json=json_set(spec_json,'$.aiDesignBrief',json(?)) WHERE id=?", toJson({ prompt: "人工当前新设定" }), f.item.id);
  cancelEpisodePipeline(f.episode.id); startEpisodePipeline(f.episode.id);
  await step();
  assert.equal(audits, 3); assert.equal(generations, 1);
  assert.equal(f.state().recoveryIssues[f.key].status, "needs_decision");
});

test("自动交回不消费人工作业许可，耗尽的原审核保持停止", async () => {
  const f = await exhausted(), child = f.child();
  resumeEpisodeShotPipeline(f.episode.id, f.shot.id, {
    runId: f.pipeline.runId, checkpointId: child.id, checkpointUpdatedAt: child.updated_at,
  }, true);
  await step(); assert.equal(audits, 3); assert.equal(generations, 1);
  assert.equal(f.state().recoveryIssues[f.key].status, "needs_decision");
});

for (const entry of ["single", "start", "resume"] as const)
test(`旧重启留下running+needs_decision时，${entry}显式入口只恢复原设定审核`, async () => {
  const f = await exhausted(), jobs = all("SELECT * FROM jobs ORDER BY id");
  cancelEpisodePipeline(f.episode.id);
  const old = f.state();
  old.episodeCancellationResume = { runId: f.pipeline.runId, cancelledAt: old.episodeCancellation.cancelledAt, resumedAt: nowIso() };
  delete old.episodeCancellation;
  old.recoveryIssues[f.key].nextCheckAt = nowIso(); // Exact old resume: due changes, status does not.
  run("UPDATE episode_shot_pipelines SET status='running',error_json=NULL,state_json=? WHERE id=?", toJson(old), f.childId);
  run("UPDATE episode_pipelines SET status='running',error_json=NULL WHERE id=?", f.pipeline.id);
  await step(); assert.equal(audits, 3, "Background ticks never authorize the old stalled review");
  approveReview = true;
  if (entry === "single") {
    const child = f.child(); resumeEpisodeShotPipeline(f.episode.id, f.shot.id,
      { runId: f.pipeline.runId, checkpointId: child.id, checkpointUpdatedAt: child.updated_at });
  } else if (entry === "start") startEpisodePipeline(f.episode.id);
  else resumeEpisodePipeline(f.episode.id);
  await step(); assert.equal(audits, 4); assert.equal(generations, 1);
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
  assert.equal(f.state().recoveryIssues[f.key].status, "resolved");
});

test("获准重审后明确retryable:false成为终态，再续跑也不重审；兼容旧issue未同步false", async () => {
  const f = await exhausted(), child = f.child(); terminalFailure = true;
  resumeEpisodeShotPipeline(f.episode.id, f.shot.id,
    { runId: f.pipeline.runId, checkpointId: child.id, checkpointUpdatedAt: child.updated_at });
  await step(); assert.equal(audits, 4); assert.equal(f.child().status, "attention");
  assert.equal(f.state().recoveryIssues[f.key].retryable, false);
  assert.equal(f.state().recoveryIssues[f.key].status, "needs_decision");
  const technicalAttempts = f.state().recoveryIssues[f.key].attempts;
  // Reproduce the old terminal branch, which retained the prior technical issue.
  const legacy = f.state(); Object.assign(legacy.recoveryIssues[f.key], { retryable: true, category: "technical",
    action: "poll-original", status: "retry_at", nextCheckAt: nowIso() });
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(legacy), f.childId);
  resumeEpisodePipeline(f.episode.id);
  for (let i = 0; i < 3; i++) await step();
  assert.equal(audits, 4); assert.equal(generations, 1);
  assert.equal(f.state().recoveryIssues[f.key].retryable, false);
  assert.equal(f.state().recoveryIssues[f.key].status, "needs_decision");
  assert.deepEqual(f.state().recoveryIssues[f.key].attempts, technicalAttempts);
});

function failedOwnedText(status: "running" | "attention" = "running") {
  upsertProfile({ id: "text-codex-local", label: "Private owned text", capability: "text", adapter: "codex-agent",
    config: { accountConcurrencyKey: "private-failed-owned-text", timeoutMs: 1000 } });
  const drama = createDrama({ title: "只恢复原文字技术检查点", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E19", title: "原清点" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "空室", prompt: "空无一人的空室，没有人物或道具。" });
  const other = createShot({ episodeId: episode.id, code: "SH002", title: "人工确认保持", prompt: "另一个空室。" });
  const parent = startEpisodePipeline(episode.id, { executionMode: "keyframe-gated", autoReviewEnabled: true })!;
  run("UPDATE episode_pipelines SET status='running',stage='prepare-assets',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), parent.id);
  getEpisodePipeline(episode.id);
  const childId = newId("spipe"), otherId = newId("spipe"), at = nowIso();
  for (const [id, target, childStatus, stage, state] of [[childId, shot.id, status, "prepare-assets", {}],
    [otherId, other.id, "paused", "keyframe-review", { manualShotHold: { kind: "image", reason: "人工确认" }, retryAttempts: { paid: 4 } }]] as const)
    run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,progress,message,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,18,'原检查点',?,?)`, id, parent.id, target, episode.id, parent.runId, childStatus, stage, toJson(parent.config), toJson(state), at, at);
  const input = assetDiscoveryInput(shot.id, "明确清点原确认画面", "inventory"), request = assetDiscoveryRequest(input);
  const made = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: "text-codex-local",
    request: { ...request, options: { ...request.options, pipelineOwner: { pipelineId: parent.id, runId: parent.runId, shotNodeId: childId } } } });
  assert(made.ok);
  const error = { code: "CODEX_RUN_FAILED", retryable: true, message: "exceeded retry limit, last status: 429 Too Many Requests" };
  run("UPDATE jobs SET status='failed',attempt=1,started_at=?,finished_at=?,cost_micros=137000,error_json=? WHERE id=?", at, at, toJson(error), made.job.id);
  const key = `prepare-assets:asset-discovery:${shot.id}`;
  const issue = { key, runId: parent.runId, inputVersion: input.inputSignature, code: error.code, message: error.message,
    category: "technical", action: "poll-original", status: "needs_decision", attempts: { technical: 3, content: 0, paid: 0 },
    retryJobId: made.job.id, firstSeenAt: at, updatedAt: at, nextCheckAt: "2000-01-01T00:00:00Z" };
  run("UPDATE episode_shot_pipelines SET active_job_id=?,state_json=?,error_json=? WHERE id=?", made.job.id,
    toJson({ activeAction: "asset-discovery", activeTargetId: shot.id, assetDiscovery: { input }, activeRecoveryKey: key,
      recoveryIssues: { [key]: issue }, retryAttempts: { preserved: { attempts: 2 } },
      keyframeRounds: { preserved: [{ imageLimit: 8, generations: ["paid-original-1", "paid-original-2"] }] } }),
    status === "attention" ? toJson(error) : null, childId);
  const child = () => get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?", childId)!;
  const state = () => JSON.parse(child().state_json);
  const options = () => ({ runId: parent.runId, checkpointId: childId, checkpointUpdatedAt: child().updated_at });
  return { drama, episode, shot, parent, childId, otherId, jobId: made.job.id, key, child, state, options };
}

for (const status of ["running", "attention"] as const)
test(`已变更输入的旧空文字技术失败自动交接：${status}`, async () => {
  const f = failedOwnedText(status), original = get("SELECT * FROM jobs WHERE id=?", f.jobId), before = f.state();
  const other = get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.otherId);
  run("UPDATE shots SET prompt='新的确认画面：空室的门已关闭，室内无人。' WHERE id=?", f.shot.id);
  if (status === "attention") run("UPDATE episode_pipelines SET status='attention' WHERE id=?", f.parent.id);
  await step();
  assert(f.state().assetDiscoveryTechnicalHandoffs[f.jobId]);
  assert.notEqual(f.child().active_job_id, f.jobId);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", f.jobId), original);
  assert.deepEqual(f.state().keyframeRounds, before.keyframeRounds);
  assert.deepEqual(f.state().retryAttempts, before.retryAttempts);
  assert.deepEqual(f.state().recoveryIssues[f.key].attempts, before.recoveryIssues[f.key].attempts);
  assert.equal(f.state().recoveryIssues[f.key].resolutionEvidence, "superseded-analysis-input");
  assert.equal(f.state().recoveryIssues[f.key].status, "resolved", "Obsolete technical issues must leave the actionable list");
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.otherId), other);
  assert.equal(all("SELECT id FROM jobs WHERE target_id=? AND capability IN ('image','video')", f.shot.id).length, 0);
  const count = all("SELECT id FROM jobs WHERE target_id=?", f.shot.id).length;
  await step(); assert.equal(all("SELECT id FROM jobs WHERE target_id=?", f.shot.id).length, count, "Repeated ticks retain the new original request");
});

for (const scenario of ["unchanged", "manual-hold", "paused-parent", "cancelled-child", "owner", "run", "output", "remote", "nonretryable", "profile", "inflight"])
test(`输入变化自动交接保护：${scenario}`, async () => {
  const f = failedOwnedText(), state = f.state();
  if (scenario !== "unchanged") run("UPDATE shots SET prompt='当前新确认画面：空室门已关闭。' WHERE id=?", f.shot.id);
  if (scenario === "manual-hold") state.manualShotHold = { reason: "人工保留" };
  if (scenario === "paused-parent") run("UPDATE episode_pipelines SET status='paused' WHERE id=?", f.parent.id);
  if (scenario === "cancelled-child") run("UPDATE episode_shot_pipelines SET status='cancelled' WHERE id=?", f.childId);
  if (scenario === "owner") run("UPDATE jobs SET input_json=json_set(input_json,'$.options.pipelineOwner.shotNodeId','foreign') WHERE id=?", f.jobId);
  if (scenario === "run") state.recoveryIssues[f.key].runId = "old-run";
  if (scenario === "output") run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ kind: "text", text: "negative evidence must remain" }), f.jobId);
  if (scenario === "remote") run("UPDATE jobs SET remote_task_id='uncollected-original' WHERE id=?", f.jobId);
  if (scenario === "nonretryable") state.recoveryIssues[f.key].retryable = false;
  if (scenario === "profile") run("UPDATE provider_profiles SET config_json=json_set(config_json,'$.model','changed-model') WHERE id='text-codex-local'");
  if (scenario === "inflight") {
    const made = createJob({ capability: "text", targetType: "shot", targetId: f.shot.id, profileId: "text-codex-local",
      request: { prompt: "Existing execution", options: { pipelineOwner: { pipelineId: f.parent.id, runId: f.parent.runId, shotNodeId: f.childId } } } });
    assert(made.ok);
  }
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(state), f.childId);
  const jobs = all("SELECT * FROM jobs WHERE target_id=? ORDER BY id", f.shot.id);
  await step();
  assert.equal(f.state().assetDiscoveryTechnicalHandoffs, undefined);
  assert.equal(f.child().active_job_id, f.jobId);
  assert.deepEqual(all("SELECT * FROM jobs WHERE target_id=? ORDER BY id", f.shot.id), jobs);
  if (scenario === "unchanged") {
    const parent = get<{ status: string; message: string }>("SELECT status,message FROM episode_pipelines WHERE id=?", f.parent.id)!;
    assert.equal(parent.status, "attention"); assert.match(parent.message, /0 镜独立推进/);
  }
});

for (const status of ["running", "attention"] as const)
test(`原failed文字${status}+needs_decision明确恢复真实推进，原任务/其他镜头/付费预算不变`, async () => {
  const f = failedOwnedText(status), originalJob = get("SELECT * FROM jobs WHERE id=?", f.jobId), before = f.state();
  const other = get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.otherId);
  let executions = 0;
  textAdapter.run = async (_ctx, request) => {
    assert.equal(request.options?.taskRole, "runtime-asset-discovery"); executions++;
    return { ok: true, output: { kind: "text", text: toJson({ decision: "covered", reason: "原确认画面没有需要稳定参考的可见实体", entities: [] }) } };
  };
  const token = f.options(); resumeEpisodeShotPipeline(f.episode.id, f.shot.id, token);
  const accepted = f.child(); resumeEpisodeShotPipeline(f.episode.id, f.shot.id, token); assert.deepEqual(f.child(), accepted);
  const permit = f.state().ownedTechnicalTextResumes[f.jobId];
  assert.equal(permit.previousRetryJobId, f.jobId); assert.equal(permit.technicalAttempts, 3);
  assert.equal(f.state().recoveryIssues[f.key].status, "retry_at");
  assert.deepEqual(f.state().recoveryIssues[f.key].attempts, before.recoveryIssues[f.key].attempts);
  await step(); const retriedId = f.child().active_job_id!; assert.notEqual(retriedId, f.jobId);
  assert.equal(f.state().ownedTechnicalTextResumes[f.jobId].dispatchedJobId, retriedId);
  await tick(undefined, "codex-analysis"); assert.equal(executions, 1); await step();
  assert.equal(f.state().recoveryIssues[f.key].status, "resolved");
  assert.equal(get<{ status: string }>("SELECT status FROM jobs WHERE id=?", retriedId)?.status, "succeeded");
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", f.jobId), originalJob);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.otherId), other);
  assert.deepEqual(f.state().retryAttempts, before.retryAttempts); assert.deepEqual(f.state().keyframeRounds, before.keyframeRounds);
  assert.equal(all("SELECT id FROM assets WHERE shot_id=?", f.shot.id).length, 0);
});

test("明确原文字恢复后第4次429立刻停止，重复tick不循环，重复旧token不再消费", async () => {
  const f = failedOwnedText(), original = get("SELECT * FROM jobs WHERE id=?", f.jobId), before = f.state(); let executions = 0;
  textAdapter.run = async () => { executions++; return { ok: false, error: { code: "CODEX_RUN_FAILED", retryable: true, message: "429 Too Many Requests" } }; };
  const token = f.options(); resumeEpisodeShotPipeline(f.episode.id, f.shot.id, token); await step();
  await tick(undefined, "codex-analysis"); await step();
  assert.equal(executions, 1); assert.equal(f.child().status, "attention");
  assert.equal(f.state().recoveryIssues[f.key].status, "needs_decision");
  assert.deepEqual(f.state().recoveryIssues[f.key].attempts, { technical: 4, content: 0, paid: 0 });
  const jobs = all("SELECT * FROM jobs ORDER BY id");
  for (let i = 0; i < 4; i++) await step();
  assert.equal(executions, 1); assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
  assert.throws(() => resumeEpisodeShotPipeline(f.episode.id, f.shot.id, token));
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", f.jobId), original);
  assert.deepEqual(f.state().keyframeRounds, before.keyframeRounds);
});

for (const scenario of ["source", "profile", "owner", "run", "foreign-parent-episode", "request", "succeeded", "cancelled", "manual-hold", "paused", "keyframe-review", "nonretryable", "inflight"])
test(`原文字恢复来源失败明确拒绝且不改原行：${scenario}`, () => {
  const f = failedOwnedText(scenario === "source" ? "attention" : "running"), state = f.state();
  if (scenario === "source") run("UPDATE shots SET prompt='人工已改为另一个确认画面' WHERE id=?", f.shot.id);
  if (scenario === "profile") run("UPDATE provider_profiles SET config_json=json_set(config_json,'$.model','another-model') WHERE id='text-codex-local'");
  if (scenario === "owner") run("UPDATE jobs SET input_json=json_set(input_json,'$.options.pipelineOwner.shotNodeId','foreign-child') WHERE id=?", f.jobId);
  if (scenario === "run") state.recoveryIssues[f.key].runId = "old-run";
  if (scenario === "foreign-parent-episode") run("UPDATE episode_shot_pipelines SET episode_id='foreign-episode' WHERE id=?", f.childId);
  if (scenario === "request") run("UPDATE jobs SET input_json=json_set(input_json,'$.prompt','unsealed different request') WHERE id=?", f.jobId);
  if (scenario === "succeeded") run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: "original success" }), f.jobId);
  if (scenario === "cancelled") run("UPDATE jobs SET status='cancelled' WHERE id=?", f.jobId);
  if (scenario === "manual-hold") state.manualShotHold = { reason: "人工保留" };
  if (scenario === "nonretryable") state.recoveryIssues[f.key].retryable = false;
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(state), f.childId);
  if (scenario === "paused") run("UPDATE episode_shot_pipelines SET status='paused' WHERE id=?", f.childId);
  if (scenario === "keyframe-review") run("UPDATE episode_shot_pipelines SET stage='keyframe-review' WHERE id=?", f.childId);
  if (scenario === "inflight") {
    const made = createJob({ capability: "text", targetType: "shot", targetId: f.shot.id, profileId: "text-codex-local",
      request: { prompt: "existing in-flight text", options: { pipelineOwner: { pipelineId: f.parent.id, runId: f.parent.runId, shotNodeId: f.childId } } } });
    assert(made.ok);
  }
  const old = f.child(), jobs = all("SELECT * FROM jobs ORDER BY id");
  assert.throws(() => resumeEpisodeShotPipeline(f.episode.id, f.shot.id, f.options()));
  assert.deepEqual(f.child(), old); assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
});

test("单镜恢复到派发之间改变来源，许可明确拒绝而非重放旧文本", async () => {
  const f = failedOwnedText(); resumeEpisodeShotPipeline(f.episode.id, f.shot.id, f.options());
  const jobs = all("SELECT * FROM jobs ORDER BY id"), attempts = f.state().recoveryIssues[f.key].attempts;
  run("UPDATE shots SET prompt='恢复之后人工改变确认剧情' WHERE id=?", f.shot.id); await step();
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs); assert.equal(f.child().status, "attention");
  assert(f.state().ownedTechnicalTextResumes[f.jobId].refusedAt);
  assert.equal(f.state().recoveryIssues[f.key].status, "needs_decision");
  assert.deepEqual(f.state().recoveryIssues[f.key].attempts, attempts);
});

for (const entry of ["resume", "cancel-and-start"] as const)
test(`整集${entry}只按原来源恢复失败文本，保持原次数`, async () => {
  const f = failedOwnedText(), before = f.state();
  if (entry === "cancel-and-start") { cancelEpisodePipeline(f.episode.id); startEpisodePipeline(f.episode.id); }
  else resumeEpisodePipeline(f.episode.id);
  assert.equal(f.state().recoveryIssues[f.key].status, "retry_at");
  assert.deepEqual(f.state().recoveryIssues[f.key].attempts, before.recoveryIssues[f.key].attempts);
  assert(f.state().ownedTechnicalTextResumes[f.jobId]); await step();
  assert.notEqual(f.child().active_job_id, f.jobId);
});

function failedBriefChain(count = 3) {
  const f = failedOwnedText("attention"), item = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "PRIVATE_RECORDS",
    entityName: "八份记录", itemType: "prop-master", title: "原记录形制" });
  addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  const prepared = prepareAssetBriefRequest(item.id); assert(prepared.ok);
  const request = { prompt: prepared.request.prompt, options: { taskRole: "asset-brief", codexSystemPrompt: ASSET_BRIEF_SYSTEM_PROMPT,
    codexOutputSchema: ASSET_BRIEF_OUTPUT_SCHEMA, assetBriefTask: true, assetBriefAttempt: 0,
    assetBriefFeedbackSignature: prepared.request.feedbackSignature, assetBriefDeferredApproval: true,
    pipelineOwner: { pipelineId: f.parent.id, runId: f.parent.runId, shotNodeId: f.childId } } };
  const error = { code: "CODEX_RUN_FAILED", retryable: true, message: "429 Too Many Requests" }, ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const made = createJob({ capability: "text", targetType: "asset-item", targetId: item.id, profileId: "text-codex-local",
      request, retryOfJobId: ids.at(-1) }); assert(made.ok); ids.push(made.job.id);
    run("UPDATE jobs SET status='failed',attempt=1,started_at=?,finished_at=?,error_json=?,cost_micros=? WHERE id=?",
      nowIso(), nowIso(), toJson(error), 1000 + i, made.job.id);
  }
  const state = f.state(), key = `prepare-assets:asset-brief:${item.id}`, version = assetPreparationInputVersion(getAssetItem(item.id)!);
  delete state.assetDiscovery;
  Object.assign(state, { activeAction: "asset-brief", activeTargetId: item.id, activeRecoveryKey: key,
    recoveryIssues: { [key]: { key, runId: f.parent.runId, inputVersion: ids[0], code: error.code, message: error.message,
      category: "technical", action: "poll-original", status: "needs_decision", attempts: { technical: 3, content: 0, paid: 0 },
      firstSeenAt: nowIso(), updatedAt: nowIso(), retryJobId: ids.at(-1) } },
    assetPreparationFailures: { [item.id]: { jobId: ids.at(-1), action: "asset-brief", recoveryKey: key,
      code: error.code, failedAt: nowIso(), inputVersion: version } } });
  run("UPDATE episode_shot_pipelines SET active_job_id=?,state_json=? WHERE id=?", ids.at(-1)!, toJson(state), f.childId);
  return { ...f, key, jobId: ids.at(-1)!, ids, request, item };
}

test("原brief有限同源retryOf链承接原issue版号，第4次失败保留原链和全部计数", async () => {
  const f = failedBriefChain(), jobs = f.ids.map(id => get("SELECT * FROM jobs WHERE id=?", id)); let executions = 0;
  textAdapter.run = async () => { executions++; return { ok: false, error: { code: "CODEX_RUN_FAILED", retryable: true, message: "429 Too Many Requests" } }; };
  resumeEpisodeShotPipeline(f.episode.id, f.shot.id, f.options());
  assert.equal(f.state().recoveryIssues[f.key].inputVersion, f.ids[0]);
  await step(); const retry = f.child().active_job_id!; assert.notEqual(retry, f.jobId);
  await tick(undefined, "codex-asset-brief"); await step();
  assert.equal(executions, 1); assert.equal(f.state().recoveryIssues[f.key].status, "needs_decision");
  assert.deepEqual(f.state().recoveryIssues[f.key].attempts, { technical: 4, content: 0, paid: 0 });
  assert.equal(f.state().recoveryIssues[f.key].inputVersion, f.ids[0]);
  for (let i = 0; i < 3; i++) await step(); assert.equal(executions, 1);
  assert.deepEqual(f.ids.map(id => get("SELECT * FROM jobs WHERE id=?", id)), jobs);
});

for (const scenario of ["cycle", "missing", "too-long", "middle-source", "middle-owner", "middle-profile", "middle-output"])
test(`原brief重试链逐节点严格拒绝：${scenario}`, () => {
  const f = failedBriefChain(scenario === "too-long" ? 4 : 3), middle = f.ids[1];
  if (scenario === "cycle") run("UPDATE jobs SET input_json=json_set(input_json,'$.options.retryOfJobId',?) WHERE id=?", f.jobId, middle);
  if (scenario === "missing") run("UPDATE jobs SET input_json=json_set(input_json,'$.options.retryOfJobId','missing-original') WHERE id=?", middle);
  if (scenario === "middle-source") run("UPDATE jobs SET input_json=json_set(input_json,'$.prompt','different-source') WHERE id=?", middle);
  if (scenario === "middle-owner") run("UPDATE jobs SET input_json=json_set(input_json,'$.options.pipelineOwner.shotNodeId','foreign') WHERE id=?", middle);
  if (scenario === "middle-profile") run("UPDATE jobs SET profile_snapshot_json=json_set(profile_snapshot_json,'$.config.model','foreign') WHERE id=?", middle);
  if (scenario === "middle-output") run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: "already completed" }), middle);
  const before = f.child(), jobs = all("SELECT * FROM jobs ORDER BY id");
  assert.throws(() => resumeEpisodeShotPipeline(f.episode.id, f.shot.id, f.options()), { code: "CODEX_TEXT_RESUME_SOURCE_CHANGED" });
  assert.deepEqual(f.child(), before); assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
});

test("获准后同源retryOf链被替换也拒绝，sourceSeal绑定原关系而非只绑定归一化prompt", async () => {
  const f = failedBriefChain();
  const alternate = createJob({ capability: "text", targetType: "asset-item", targetId: f.item.id,
    profileId: "text-codex-local", request: f.request, retryOfJobId: f.ids[0], idempotencyKey: "private-alternate-link" }); assert(alternate.ok);
  run("UPDATE jobs SET status='failed',attempt=1,error_json=? WHERE id=?", toJson({ code: "CODEX_RUN_FAILED", retryable: true, message: "429" }), alternate.job.id);
  resumeEpisodeShotPipeline(f.episode.id, f.shot.id, f.options());
  run("UPDATE jobs SET input_json=json_set(input_json,'$.options.retryOfJobId',?) WHERE id=?", alternate.job.id, f.jobId);
  const jobs = all("SELECT * FROM jobs ORDER BY id"); await step();
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs); assert.equal(f.child().status, "attention");
  assert(f.state().ownedTechnicalTextResumes[f.jobId].refusedAt);
});

async function successfulBriefChain() {
  const f = failedBriefChain(4);
  run("UPDATE jobs SET status='succeeded',error_json=NULL,output_json=?,finished_at=? WHERE id=?", toJson({ kind: "text", text: toJson(brief) }), nowIso(), f.jobId);
  const state = f.state();
  Object.assign(state.recoveryIssues[f.key], { status: "retry_at", nextCheckAt: "2000-01-01T00:00:00Z" });
  run("UPDATE episode_shot_pipelines SET status='running',state_json=? WHERE id=?", toJson(state), f.childId);
  textAdapter.run = async (_context, request) => {
    assert.equal(request.options?.taskRole, "workflow-auto-review"); audits++;
    if (!approveReview) return { ok: false, error: { code: "CODEX_TIMEOUT", retryable: true, message: "Private original audit timed out" } };
    return { ok: true, output: { kind: "text", text: toJson({ status: "pass", score: 98, issues: [], warnings: [], feedback: "", findings: [] }) } };
  };
  await step();
  assert.equal(audits, 1); assert.equal(f.child().status, "attention");
  assert.equal(f.state().recoveryIssues[f.key].code, "CODEX_TIMEOUT");
  assert.equal(f.state().recoveryIssues[f.key].status, "needs_decision");
  assert.equal(f.state().recoveryIssues[f.key].inputVersion, f.ids[0]);
  assert.notEqual(f.jobId, f.ids[0]);
  return f;
}

test("成功brief跨原failed技术链后仅重审原结果，旧job/其他镜头/全部预算保持", async () => {
  const f = await successfulBriefChain(), jobs = all("SELECT * FROM jobs ORDER BY id"), original = f.state();
  const other = get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.otherId);
  approveReview = true;
  const response = await api.request(`/episodes/${f.episode.id}/pipeline/shots/${f.shot.id}/resume`, {
    method: "POST", headers: { "content-type": "application/json" }, body: toJson(f.options()),
  });
  assert.equal(response.status, 202);
  assert.equal(f.state().recoveryIssues[f.key].status, "retry_at");
  assert(f.state().originalAssetBriefAuditResumes[f.jobId].sourceSeal);
  assert.deepEqual(f.state().recoveryIssues[f.key].attempts, original.recoveryIssues[f.key].attempts);
  await step();
  assert.equal(audits, 2); assert.equal(generations, 0);
  assert.equal(f.state().recoveryIssues[f.key].status, "resolved");
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.otherId), other);
  assert.deepEqual(f.state().retryAttempts, original.retryAttempts);
  assert.deepEqual(f.state().keyframeRounds, original.keyframeRounds);
});

test("成功brief重审再次技术失败只加原计数并停止，不重生成proposal或循环", async () => {
  const f = await successfulBriefChain(), jobs = all("SELECT * FROM jobs ORDER BY id"), attempts = f.state().recoveryIssues[f.key].attempts;
  const token = f.options(); resumeEpisodeShotPipeline(f.episode.id, f.shot.id, token);
  resumeEpisodeShotPipeline(f.episode.id, f.shot.id, token);
  await step();
  assert.equal(audits, 2); assert.equal(generations, 0);
  assert.equal(f.state().recoveryIssues[f.key].status, "needs_decision");
  assert.deepEqual(f.state().recoveryIssues[f.key].attempts, { ...attempts, technical: attempts.technical + 1 });
  for (let i = 0; i < 3; i++) await step();
  assert.equal(audits, 2); assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
});

for (const scenario of ["cycle", "missing", "too-long", "middle-source", "middle-owner", "middle-profile", "middle-output",
  "current-profile", "current-source", "manual-hold", "superseded", "foreign-parent", "current-output"])
test(`成功brief审核链无法证明时明确409且原行不变：${scenario}`, async () => {
  const f = await successfulBriefChain(), middle = f.ids[1];
  const state = f.state();
  if (scenario === "cycle") run("UPDATE jobs SET input_json=json_set(input_json,'$.options.retryOfJobId',?) WHERE id=?", f.jobId, middle);
  if (scenario === "missing") run("UPDATE jobs SET input_json=json_set(input_json,'$.options.retryOfJobId','missing') WHERE id=?", middle);
  if (scenario === "too-long") state.recoveryIssues[f.key].attempts.technical = 3;
  if (scenario === "middle-source") run("UPDATE jobs SET input_json=json_set(input_json,'$.prompt','changed') WHERE id=?", middle);
  if (scenario === "middle-owner") run("UPDATE jobs SET input_json=json_set(input_json,'$.options.pipelineOwner.shotNodeId','foreign') WHERE id=?", middle);
  if (scenario === "middle-profile") run("UPDATE jobs SET profile_snapshot_json=json_set(profile_snapshot_json,'$.config.model','changed') WHERE id=?", middle);
  if (scenario === "middle-output") run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson(brief) }), middle);
  if (scenario === "current-profile") upsertProfile({ id: "text-codex-local", label: "Changed review profile", capability: "text", adapter: "codex-agent", config: { timeoutMs: 2345 } });
  if (scenario === "current-source") run("UPDATE shots SET prompt='人工当前画面改变' WHERE id=?", f.shot.id);
  if (scenario === "manual-hold") state.manualShotHold = { reason: "人工保留" };
  if (scenario === "foreign-parent") run("UPDATE episode_pipelines SET episode_id=? WHERE id=?", createEpisode({ dramaId: f.drama.id, code: "E20", title: "外集" }).id, f.parent.id);
  if (scenario === "current-output") run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ kind: "text", text: toJson({ ...brief, visualIdentity: "已替换原结果" }) }), f.jobId);
  if (scenario === "superseded") {
    const newer = createJob({ capability: "text", targetType: "asset-item", targetId: f.item.id, profileId: "text-codex-local", request: f.request });
    assert(newer.ok); run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_RUN_FAILED", retryable: true, message: "newer proposal" }), newer.job.id);
  }
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(state), f.childId);
  const before = f.child(), jobs = all("SELECT * FROM jobs ORDER BY id");
  const response = await api.request(`/episodes/${f.episode.id}/pipeline/shots/${f.shot.id}/resume`, {
    method: "POST", headers: { "content-type": "application/json" }, body: toJson(f.options()),
  });
  assert.equal(response.status, scenario === "foreign-parent" ? 404 : 409);
  const body = await response.json();
  assert(["ASSET_BRIEF_AUDIT_RESUME_UNAVAILABLE", "SHOT_CHECKPOINT_NOT_FOUND", "PIPELINE_NOT_FOUND"].includes(body.error.code));
  assert.deepEqual(f.child(), before); assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
  assert.equal(audits, 1); assert.equal(generations, 0);
});

test("原审核获准后链或结果变化在真正审核前拒绝，零新审核和proposal", async () => {
  const f = await successfulBriefChain();
  resumeEpisodeShotPipeline(f.episode.id, f.shot.id, f.options());
  run("UPDATE jobs SET input_json=json_set(input_json,'$.options.retryOfJobId',?) WHERE id=?", f.ids[0], f.jobId);
  const jobs = all("SELECT * FROM jobs ORDER BY id");
  await step();
  assert.equal(audits, 1); assert.equal(generations, 0); assert.equal(f.child().status, "attention");
  assert.equal(get<{ error_json: string }>("SELECT error_json FROM episode_shot_pipelines WHERE id=?", f.childId)?.error_json.includes("ASSET_BRIEF_AUDIT_RESUME_SOURCE_CHANGED"), true);
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
});

const { CODEX_TEXT_QUIESCENCE_EXECUTABLE_SHA256 } = await import("../providers/codex-text-quiescence.ts");
function failedOwnedTimeout() {
  const f = failedOwnedText("attention"), executableKey = "a".repeat(64);
  const error = { code: "CODEX_TIMEOUT", retryable: true, message: "Private actual execution deadline expired",
    raw: { codexTextExecution: { version: 1, attemptCount: 1, attempts: [{ attempt: 1, threadId: "private-original-timeout-thread",
      status: "aborted", terminalCode: null, executionCode: "UNKNOWN", reconnectCodes: ["UNKNOWN"],
      noOutput: true, streamSettled: true, assistantItems: 0, reasoningItems: 0, toolItems: 0, otherItems: 2,
      unknownEvents: 0, executableMode: "explicit", executableKey }] } } };
  run("UPDATE jobs SET error_json=? WHERE id=?", toJson(error), f.jobId);
  const state = f.state(); Object.assign(state.recoveryIssues[f.key], { code: error.code, message: error.message });
  state.recoveryIssues[f.key].attempts.technical = 5;
  run("UPDATE episode_shot_pipelines SET state_json=?,error_json=? WHERE id=?", toJson(state), toJson(error), f.childId);
  // This is a trusted internal test fixture, never client-supplied OS evidence.
  const proof = { version: 1 as const, jobId: f.jobId, attempt: 1, executableKey,
    executableSha256: CODEX_TEXT_QUIESCENCE_EXECUTABLE_SHA256, runtimeEnvironmentUnchanged: true as const,
    observedAt: nowIso(), inventoryDigest: "b".repeat(64) };
  return { ...f, proof, error };
}

test("可信内部timeout结束证明仅派发一个retryOf，technical5与原行/预算完整保留并真实推进", async () => {
  const f = failedOwnedTimeout(), originalJob = get("SELECT * FROM jobs WHERE id=?", f.jobId), before = f.state();
  const other = get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.otherId); let executions = 0;
  textAdapter.run = async (_ctx, request) => {
    assert.equal(request.options?.taskRole, "runtime-asset-discovery"); executions++;
    return { ok: true, output: { kind: "text", text: toJson({ decision: "covered", reason: "原确认空室没有可见实体", entities: [] }) } };
  };
  const token = f.options(); resumeEpisodeShotPipeline(f.episode.id, f.shot.id, token, false, f.proof);
  const accepted = f.child(); resumeEpisodeShotPipeline(f.episode.id, f.shot.id, token); assert.deepEqual(f.child(), accepted);
  const permit = f.state().ownedTechnicalTextResumes[f.jobId];
  assert.equal(permit.technicalAttempts, 5); assert.deepEqual(permit.timeoutQuiescence, f.proof);
  assert.deepEqual(f.state().recoveryIssues[f.key].attempts, before.recoveryIssues[f.key].attempts);
  await step(); const retry = f.child().active_job_id!; assert.notEqual(retry, f.jobId);
  assert.equal(get<{ retry: string }>("SELECT json_extract(input_json,'$.options.retryOfJobId') retry FROM jobs WHERE id=?", retry)?.retry, f.jobId);
  await tick(undefined, "codex-analysis"); await step(); assert.equal(executions, 1);
  assert.equal(f.state().recoveryIssues[f.key].status, "resolved");
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", f.jobId), originalJob);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", f.otherId), other);
  assert.deepEqual(f.state().retryAttempts, before.retryAttempts); assert.deepEqual(f.state().keyframeRounds, before.keyframeRounds);
});

test("timeout明确恢复后再失败technical6立即停，旧结束证明不自动续跑或重消费", async () => {
  const f = failedOwnedTimeout(), original = get("SELECT * FROM jobs WHERE id=?", f.jobId); let executions = 0;
  textAdapter.run = async () => { executions++; return { ok: false, error: { code: "CODEX_RUN_FAILED", retryable: true, message: "Private routing discovery failed" } }; };
  const token = f.options(); resumeEpisodeShotPipeline(f.episode.id, f.shot.id, token, false, f.proof);
  await step(); await tick(undefined, "codex-analysis"); await step();
  assert.equal(executions, 1); assert.equal(f.child().status, "attention");
  assert.equal(f.state().recoveryIssues[f.key].status, "needs_decision");
  assert.deepEqual(f.state().recoveryIssues[f.key].attempts, { technical: 6, content: 0, paid: 0 });
  const jobs = all("SELECT * FROM jobs ORDER BY id");
  for (let i = 0; i < 3; i++) await step(); assert.equal(executions, 1);
  assert.throws(() => resumeEpisodeShotPipeline(f.episode.id, f.shot.id, token, false, f.proof));
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", f.jobId), original);
});

for (const scenario of ["missing", "stale", "wrong-job", "wrong-key", "wrong-attempt", "wrong-binary", "runtime-changed",
  "partial-output", "assistant-work", "reasoning-work", "tool-work", "unknown-event", "native-unsettled", "source", "hold"])
test(`timeout结束证明或当前来源不足时拒绝且零新任务：${scenario}`, () => {
  const f = failedOwnedTimeout(), proof = { ...f.proof }, error = structuredClone(f.error), state = f.state();
  if (scenario === "stale") proof.observedAt = new Date(Date.now() - 60_000).toISOString();
  if (scenario === "wrong-job") proof.jobId = "other-original-job";
  if (scenario === "wrong-key") proof.executableKey = "c".repeat(64);
  if (scenario === "wrong-attempt") proof.attempt = 2;
  if (scenario === "wrong-binary") proof.executableSha256 = "c".repeat(64);
  if (scenario === "runtime-changed") Object.assign(proof, { runtimeEnvironmentUnchanged: false });
  if (scenario === "partial-output") run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ kind: "text", text: "partial actual output" }), f.jobId);
  if (scenario === "assistant-work") error.raw.codexTextExecution.attempts[0].assistantItems = 1;
  if (scenario === "reasoning-work") error.raw.codexTextExecution.attempts[0].reasoningItems = 1;
  if (scenario === "tool-work") error.raw.codexTextExecution.attempts[0].toolItems = 1;
  if (scenario === "unknown-event") error.raw.codexTextExecution.attempts[0].unknownEvents = 1;
  if (scenario === "native-unsettled") error.raw.codexTextExecution.attempts[0].streamSettled = false;
  if (scenario === "source") run("UPDATE shots SET prompt='人工已改变原输入' WHERE id=?", f.shot.id);
  if (scenario === "hold") state.manualShotHold = { reason: "人工明确保留" };
  run("UPDATE jobs SET error_json=? WHERE id=?", toJson(error), f.jobId);
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(state), f.childId);
  const before = f.child(), jobs = all("SELECT * FROM jobs ORDER BY id");
  assert.throws(() => resumeEpisodeShotPipeline(f.episode.id, f.shot.id, f.options(), false,
    scenario === "missing" ? undefined : proof), (error: unknown) => {
      assert(["CODEX_TEXT_RESUME_EXIT_UNPROVEN", "CODEX_TEXT_RESUME_SOURCE_CHANGED"].includes((error as { code: string }).code)); return true;
    });
  assert.deepEqual(f.child(), before); assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
});

test("HTTP客户端不能传入可信timeout OSproof，即使内容完全匹配也400且无状态写入", async () => {
  const f = failedOwnedTimeout(), before = f.child(), jobs = all("SELECT * FROM jobs ORDER BY id");
  const response = await api.request(`/episodes/${f.episode.id}/pipeline/shots/${f.shot.id}/resume`, {
    method: "POST", headers: { "content-type": "application/json" }, body: toJson({ ...f.options(), serverTimeoutProof: f.proof }),
  });
  assert.equal(response.status, 400); assert.equal((await response.json()).error.code, "SHOT_CHECKPOINT_RESUME_INVALID");
  assert.deepEqual(f.child(), before); assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs);
});

test("timeout许可保存后派发前来源再变仍零新任务，不能把旧OSproof当新来源授权", async () => {
  const f = failedOwnedTimeout(); resumeEpisodeShotPipeline(f.episode.id, f.shot.id, f.options(), false, f.proof);
  run("UPDATE shots SET prompt='许可后人工改变当前来源' WHERE id=?", f.shot.id);
  const jobs = all("SELECT * FROM jobs ORDER BY id"); await step();
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs); assert.equal(f.child().status, "attention");
  assert(f.state().ownedTechnicalTextResumes[f.jobId].refusedAt);
});
