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
  const made = createJob({ capability: "text", profileId: "text-codex-local", targetType: "asset-item", targetId: item.id,
    request: { prompt: "用户原资产设定", options: { taskRole: "asset-brief", assetBriefTask: true, assetBriefDeferredApproval: true,
      assetBriefFeedbackSignature: composeAssetDesignFeedback(item.id).signature,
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
