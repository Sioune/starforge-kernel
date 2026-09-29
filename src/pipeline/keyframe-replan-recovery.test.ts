import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { strategyReport } from "../shots/fixtures/strategy-audit.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-replan-recovery-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, selectedAssets } = await import("../domain.ts");
const { getKeyframeImageQc, keyframeContinuitySignature, reviewKeyframeManually } = await import("../shots/keyframe-image-qc.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { upsertProfile } = await import("../providers/registry.ts");
const { startEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot, keyframeInputSignature } = await import("./episode-pipeline.ts");
afterEach(() => run("UPDATE episode_pipelines SET status='paused'"));
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
async function step() {
  await tickEpisodePipelines("http://127.0.0.1:1");
  const deadline = Date.now() + 5000;
  while (getPipelineExecutionSnapshot().lanes.some(l => l.active) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every(l => !l.active));
}
function fixture() {
  const drama = createDrama({ title: "重规划恢复隔离", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "云层" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "云层", prompt: "云层逐格散开", keyframePrompt: "四格云层",
    specJson: toJson({ lastFrame: "蓝天显现", oldVideoPrompt: "过期衍生提示不应成为剧情约束", autoReview: { feedback: "旧审核附加文字" } }) });
  startEpisodePipeline(episode.id, { executionMode: "end-to-end", textProfileId: "text-codex-local" });
  run("UPDATE episode_pipelines SET stage='generate-keyframes',state_json=? WHERE episode_id=?", toJson({
    keyframeBlocks: { [shot.id]: { shotId: shot.id, shotCode: shot.code, category: "状态演化", reason: "云层未散开",
      inputSignature: keyframeInputSignature(getShot(shot.id)!), blockedAt: new Date().toISOString() } },
  }), episode.id);
  return { drama, episode, shot };
}
function checkpoint(episodeId: string) {
  const child = get<any>("SELECT * FROM episode_shot_pipelines WHERE episode_id=?", episodeId);
  const row = child ?? get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episodeId)!;
  return { ...row, table: child ? "episode_shot_pipelines" : "episode_pipelines", state: JSON.parse(row.state_json) };
}
function due(row: ReturnType<typeof checkpoint>) {
  row.state.recoveryIssues[row.state.activeRecoveryKey].nextCheckAt = "2000-01-01T00:00:00Z";
  run(`UPDATE ${row.table} SET state_json=? WHERE id=?`, toJson(row.state), row.id);
}
function count(shotId: string, capability = "text") {
  return get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability=?", shotId, capability)!.n;
}
function completeAudit(row: ReturnType<typeof checkpoint>, verdict: "changed" | "equivalent" | "conflict" = "changed") {
  const input = row.state.keyframeRemediationJob.validationInput;
  assert.ok(input);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson(strategyReport(input, verdict)) }), row.active_job_id);
}
async function proposed() {
  const f = fixture(); await step();
  const row = checkpoint(f.episode.id);
  const panels = ["左上", "右上", "左下", "右下"].map((position, i) => ({ position,
    role: ["First", "过渡1", "过渡2", "Last"][i], description: `第${i + 1}格广角天空，云层逐渐散开，露出更多清晰蓝天。` }));
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson({ panels }) }), row.active_job_id);
  await step();
  return { ...f, proposalId: row.active_job_id, audit: checkpoint(f.episode.id) };
}

test("重规划独立核验未通过时保留原输入，明确的等价/冲突反馈进入下一份改稿", async () => {
  upsertProfile({ id: "higher-priority-deepseek", capability: "text", adapter: "deepseek-chat", label: "不能误路由", priority: -999, config: {} });
  for (const verdict of ["equivalent", "conflict"] as const) {
    const f = await proposed();
    const original = keyframeInputSignature(getShot(f.shot.id)!);
    const input = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", f.audit.active_job_id).input_json);
    assert.equal(input.options.taskRole, "keyframe-strategy-audit");
    assert.equal(input.options.autoApplyPrompt, false);
    assert.equal(get<any>("SELECT profile_id FROM jobs WHERE id=?", f.audit.active_job_id).profile_id, "text-codex-local");
    assert.ok(input.prompt.includes("云层未散开"));
    assert.ok(input.prompt.includes("四格云层"));
    assert.ok(input.prompt.includes("蓝天显现"));
    assert.ok(!input.prompt.includes("过期衍生提示不应成为剧情约束"));
    assert.ok(!input.prompt.includes("旧审核附加文字"));
    await step(); assert.equal(count(f.shot.id), 2, "等待审核不重建任务");
    completeAudit(f.audit, verdict); await step();
    const rejected = checkpoint(f.episode.id);
    assert.equal(keyframeInputSignature(getShot(f.shot.id)!), original);
    assert.ok(rejected.state.keyframeBlocks[f.shot.id]);
    assert.equal(rejected.state.keyframeStrategyAudits[f.shot.id].report.verdict, verdict);
    await step();
    const rewrite = checkpoint(f.episode.id);
    assert.equal(rewrite.state.keyframeRemediationAttempts[f.shot.id].attempts, 2);
    const request = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", rewrite.active_job_id).input_json);
    assert.ok(request.prompt.includes(`实质变化核验 ${verdict}`));
    assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
    run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  }
});

test("对照报告连续四次截断仅重审原改稿，累计技术退避且不扣内容次数", async () => {
  const f = await proposed();
  for (let attempt = 1; attempt <= 4; attempt++) {
    let row = checkpoint(f.episode.id);
    run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: "{truncated" }), row.active_job_id);
    await step(); await step(); row = checkpoint(f.episode.id);
    assert.equal(row.state.recoveryIssues[row.state.activeRecoveryKey].attempts.technical, attempt);
    assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 1);
    assert.equal(row.state.keyframeRemediationJob.proposalJobId, f.proposalId);
    due(row); await step(); row = checkpoint(f.episode.id);
    assert.equal(count(f.shot.id), 2 + attempt);
    assert.equal(row.state.keyframeRemediationJob.jobId, row.active_job_id);
    assert.equal(row.state.keyframeRemediationJob.proposalJobId, f.proposalId);
    const request = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", row.active_job_id).input_json);
    assert.equal(request.options.taskRole, "keyframe-strategy-audit");
    assert.equal(count(f.shot.id, "image"), 0);
  }
  completeAudit(checkpoint(f.episode.id)); await step();
  const finished = checkpoint(f.episode.id);
  assert.equal(finished.state.keyframeBlocks[f.shot.id], undefined);
  assert.equal(finished.state.recoveryIssues[`replan:${f.shot.id}`].status, "resolved");
  assert.equal(finished.state.keyframeStrategyAudits[f.shot.id].report.verdict, "changed");
  const parent = JSON.parse(get<any>("SELECT state_json FROM episode_pipelines WHERE episode_id=?", f.episode.id).state_json);
  assert.equal(parent.keyframeStrategyAudits[f.shot.id].auditJobId, finished.state.keyframeStrategyAudits[f.shot.id].auditJobId);
});

test("独立对照期间人工复核优选优先，迟到否决不撤图、不重规划", async () => {
  const f = await proposed();
  const path = join(directory, `${f.shot.id}.png`);
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
  const asset = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path,
    bytes: 100, sha256: f.shot.id, width: 600, height: 800 });
  const at = new Date().toISOString();
  run(`INSERT INTO keyframe_image_qc (asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at,finished_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, asset.id, f.shot.id, "failed", toJson({ version: "keyframe-image-qc-v3", overall: "fail",
      score: 40, summary: "原图被误判", hardIssues: ["误判"], warnings: [], feedback: "调整", checkedAt: at,
      referenceManifest: "", continuitySignature: keyframeContinuitySignature(f.shot.id, asset.id) }), "[]", "text-codex-local", at, at, at);
  reviewKeyframeManually(f.shot.id, asset.id, { decision: "approve", reason: "人工确认逐格状态正确", confirmed: true,
    expectedSignature: getKeyframeImageQc(asset.id)!.reviewSignature });
  const before = keyframeInputSignature(getShot(f.shot.id)!);
  completeAudit(f.audit, "conflict"); await step(); await step(); // 先对账隔离块，再结清旧重规划。
  assert.equal(keyframeInputSignature(getShot(f.shot.id)!), before);
  assert.equal(selectedAssets(f.shot.id, "image")!.id, asset.id);
  assert.equal(checkpoint(f.episode.id).state.keyframeRemediationJob, undefined);
  assert.equal(checkpoint(f.episode.id).state.keyframeBlocks[f.shot.id], undefined);
  assert.equal(count(f.shot.id), 2);
  assert.equal(count(f.shot.id, "image"), 0);
});

test("审核期间人工改稿或暂停取消后，迟到通过不能覆盖当前输入", async () => {
  for (const action of ["edit", "paused", "cancelled"] as const) {
    const f = await proposed();
    if (action === "edit") run("UPDATE shots SET prompt='人工改为仰拍新剧情' WHERE id=?", f.shot.id);
    else run("UPDATE episode_pipelines SET status=? WHERE episode_id=?", action, f.episode.id);
    const before = keyframeInputSignature(getShot(f.shot.id)!);
    completeAudit(f.audit); await step();
    assert.equal(keyframeInputSignature(getShot(f.shot.id)!), before);
    assert.equal(count(f.shot.id), 2);
    assert.equal(count(f.shot.id, "image"), 0);
    run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  }
});

test("重规划连续四次技术故障每次仅重放一个文本任务，任务指针一致且不消耗内容次数", async () => {
  const f = fixture(); await step();
  for (let attempt = 1; attempt <= 4; attempt++) {
    let row = checkpoint(f.episode.id);
    assert.ok(row.active_job_id);
    assert.equal(row.state.keyframeRemediationJob.jobId, row.active_job_id);
    run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CUSTOM_TRANSIENT", message: "暂不可用", retryable: true }), row.active_job_id);
    await step(); row = checkpoint(f.episode.id);
    const issue = row.state.recoveryIssues[row.state.activeRecoveryKey];
    assert.equal(issue.code, "CUSTOM_TRANSIENT");
    assert.equal(issue.attempts.technical, attempt);
    assert.equal(issue.attempts.content, 0);
    assert.equal(issue.status, attempt >= 3 ? "waiting_provider" : "retry_at");
    assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 1);
    await step(); assert.equal(count(f.shot.id), attempt, "退避未到期不能重放");
    due(row); await step(); row = checkpoint(f.episode.id);
    assert.equal(count(f.shot.id), attempt + 1, "通用与专用恢复器不能各提交一次");
    assert.equal(row.state.keyframeRemediationJob.jobId, row.active_job_id);
    assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 1);
    assert.equal(row.state.activeRecoveryKey, undefined);
    assert.equal(count(f.shot.id, "image"), 0);
  }
  const row = checkpoint(f.episode.id);
  const panels = ["左上", "右上", "左下", "右下"].map((position, i) => ({ position,
    role: ["First", "过渡1", "过渡2", "Last"][i], description: `第${i + 1}格广角天空，云层逐渐散开，露出更多清晰蓝天。` }));
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson({ panels }) }), row.active_job_id);
  await step();
  const audit = checkpoint(f.episode.id);
  assert.equal(audit.state.keyframeRemediationJob.proposalJobId, row.active_job_id);
  completeAudit(audit);
  await step();
  const recovered = checkpoint(f.episode.id);
  assert.equal(recovered.active_job_id, null);
  assert.equal(recovered.state.keyframeRemediationJob, undefined);
  assert.equal(recovered.state.keyframeBlocks[f.shot.id], undefined);
  assert.equal(recovered.state.recoveryIssues[`replan:${f.shot.id}`].status, "resolved");
  assert.equal(count(f.shot.id), 6);
  assert.equal(count(f.shot.id, "image"), 0);
});

test("重规划创建失败保留配置问题，不按调度次数耗尽内容修正预算", async () => {
  const f = fixture();
  const row = checkpoint(f.episode.id), config = JSON.parse(row.config_json);
  upsertProfile({ id: "disabled-replan", capability: "text", adapter: "codex-agent", label: "临时停用", enabled: false, config: {} });
  config.textProfileId = "disabled-replan";
  run(`UPDATE ${row.table} SET config_json=? WHERE id=?`, toJson(config), row.id);
  await step();
  for (let i = 0; i < 4; i++) await step();
  const stopped = checkpoint(f.episode.id);
  assert.equal(count(f.shot.id), 0);
  assert.equal(stopped.state.keyframeRemediationAttempts?.[f.shot.id], undefined);
  assert.equal(stopped.state.recoveryIssues[stopped.state.activeRecoveryKey].status, "needs_decision");
  assert.match(stopped.message, /未消耗内容修正次数/);
});

test("供应商显式不可重试优先于超时错误码，不重放也不启动付费生成", async () => {
  const f = fixture(); await step();
  const row = checkpoint(f.episode.id);
  run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_TIMEOUT", message: "不可重试", retryable: false }), row.active_job_id);
  await step();
  const stopped = checkpoint(f.episode.id);
  assert.equal(stopped.state.recoveryIssues[stopped.state.activeRecoveryKey].status, "needs_decision");
  run("UPDATE episode_pipelines SET status='cancelled' WHERE episode_id=?", f.episode.id);
  await step();
  assert.equal(count(f.shot.id), 1);
  assert.equal(count(f.shot.id, "image"), 0);
});

test("技术退避到期时取消本集不重放；另一部剧仍独立恢复", async () => {
  const first = fixture(), second = fixture(); await step(); await step();
  for (const f of [first, second]) {
    const row = checkpoint(f.episode.id);
    assert.ok(row.active_job_id);
    run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_TIMEOUT", message: "隔离超时", retryable: true }), row.active_job_id);
  }
  await step(); await step();
  due(checkpoint(first.episode.id)); due(checkpoint(second.episode.id));
  run("UPDATE episode_pipelines SET status='cancelled' WHERE episode_id=?", first.episode.id);
  await step(); await step();
  assert.equal(count(first.shot.id), 1);
  assert.equal(count(second.shot.id), 2);
  assert.equal(count(first.shot.id, "image") + count(second.shot.id, "image"), 0);
});

test("恢复首轮结构化重规划检查点：非关键词失败也先改策略，保留证据且不重复任务", async () => {
  const f = fixture();
  const finding = { ruleId: "STORY_STATE", applicability: "applicable", condition: "末格应露出蓝天", severity: "error",
    message: "末格关键结果不可辨认", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "蓝天仍被遮住" }],
    expected: "末格露出蓝天", repair: { action: "replan-shot", instruction: "调整末格取景使蓝天可辨" } };
  run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?", toJson({ keyframeHardFailure: {
    shotId: f.shot.id, category: "剧情状态", consecutive: 1, remediationSignature: keyframeInputSignature(getShot(f.shot.id)!),
    repairEvidence: { sourceAssetId: "ast-original", contractVersion: "production-review-v1", findings: [finding] },
  } }), f.episode.id);
  await step(); // 首次接回先重建隔离块，下一调度轮执行重规划。
  await step();
  const row = checkpoint(f.episode.id);
  assert.ok(row.active_job_id, JSON.stringify(row));
  assert.equal(row.state.keyframeRemediationJob.jobId, row.active_job_id);
  assert.equal(row.state.keyframeBlocks[f.shot.id].candidateAssetId, "ast-original");
  assert.equal(row.state.keyframeBlocks[f.shot.id].repairEvidence.findings[0].ruleId, "STORY_STATE");
  const input = JSON.parse(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", row.active_job_id)!.input_json);
  for (const value of ["ast-original", "STORY_STATE", "右下 Last", "蓝天仍被遮住", "调整末格取景使蓝天可辨"]) assert.ok(input.prompt.includes(value), value);
  await step(); await step();
  assert.equal(checkpoint(f.episode.id).active_job_id, row.active_job_id);
  assert.equal(count(f.shot.id), 1);
  assert.equal(count(f.shot.id, "image"), 0);
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  await step();
  assert.equal(count(f.shot.id), 1);
});
