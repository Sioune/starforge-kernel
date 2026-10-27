import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { strategyReport } from "../shots/fixtures/strategy-audit.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-replan-recovery-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, updateShot, selectedAssets } = await import("../domain.ts");
const { getKeyframeImageQc, keyframeContinuitySignature, reviewKeyframeManually } = await import("../shots/keyframe-image-qc.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { upsertProfile } = await import("../providers/registry.ts");
const { startEpisodePipeline, resumeEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot, keyframeInputSignature } = await import("./episode-pipeline.ts");
const { legacyKeyframeReplanReceipt } = await import("./legacy-keyframe-replan.ts");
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
test("旧逐格否决只接回原方案完整正文核验一次；新否决后继续修正而不重复旧核验",async()=>{
  const f=fixture();
  const panels=["左上","右上","左下","右下"].map((position,i)=>({position,role:["First","过渡1","过渡2","Last"][i],description:`第${i+1}格终端独占画面`}));
  updateShot(f.shot.id,{keyframePanels:panels});
  let row={...get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?",f.episode.id),table:"episode_pipelines",state:JSON.parse(get<any>("SELECT state_json FROM episode_pipelines WHERE episode_id=?",f.episode.id).state_json)};
  row.state.keyframeBlocks[f.shot.id].inputSignature=keyframeInputSignature(getShot(f.shot.id)!);
  run(`UPDATE ${row.table} SET state_json=? WHERE id=?`,toJson(row.state),row.id);
  await step();row=checkpoint(f.episode.id);
  const proposalId=row.active_job_id;
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",toJson({kind:"text",text:toJson({panels:panels.map(p=>({...p,description:p.description+"，云层完全散开"})),prompt:"所有格保持固定折痕"})}),proposalId);
  await step();row=checkpoint(f.episode.id);
  const {strategyAuditRequest}=await import("../shots/keyframe-strategy-audit.ts");
  const oldInput={...row.state.keyframeRemediationJob.validationInput};delete oldInput.beforePrompt;delete oldInput.afterPrompt;
  const originalRequest=JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?",row.active_job_id).input_json);
  const oldRequest=strategyAuditRequest(oldInput);oldRequest.options={...oldRequest.options,pipelineOwner:originalRequest.options.pipelineOwner};
  run("UPDATE jobs SET input_json=? WHERE id=?",toJson(oldRequest),row.active_job_id);
  const oldAuditId=row.active_job_id;completeAudit(row,"equivalent");await step();
  row=checkpoint(f.episode.id);row.state.keyframeRemediationAttempts[f.shot.id].attempts=2;
  run(`UPDATE ${row.table} SET status='attention',error_json=?,state_json=? WHERE id=?`,toJson({code:"KEYFRAME_REPAIR_REQUIRED"}),toJson(row.state),row.id);
  run("UPDATE episode_pipelines SET status='attention' WHERE episode_id=?",f.episode.id);
  await step();row=checkpoint(f.episode.id);
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts,2);
  assert.equal(row.state.keyframeRemediationJob.proposalJobId,proposalId);
  assert.ok(row.state.keyframeRemediationJob.validationInput.afterPrompt.includes("所有格保持固定折痕"));
  assert.equal(row.state.keyframeStrategyContextRecoveries[f.shot.id].oldAuditJobId,oldAuditId);
  assert.equal(count(f.shot.id,"image"),0);
  const original=get<any>("SELECT input_json,output_json FROM jobs WHERE id=?",oldAuditId);
  completeAudit(row,"equivalent");await step();await step();
  assert.deepEqual(get<any>("SELECT input_json,output_json FROM jobs WHERE id=?",oldAuditId),original);
  assert.equal(count(f.shot.id),4);
  assert.equal(checkpoint(f.episode.id).state.keyframeRemediationAttempts[f.shot.id].attempts,3);
  assert.notEqual(checkpoint(f.episode.id).active_job_id,oldAuditId);
  assert.equal(count(f.shot.id,"image"),0);
});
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

test("已有有效否决从旧解析错误立即接回，保留原报告和12次记录，有限改稿而不重审或收费",async()=>{
  const f=await proposed(),row=checkpoint(f.episode.id),original=keyframeInputSignature(getShot(f.shot.id)!);
  const report=strategyReport(row.state.keyframeRemediationJob.validationInput,"uncertain");report.changes[0]!.issueIds=[];
  report.changes[0]!.before={source:"confirmed",quote:row.state.keyframeRemediationJob.validationInput.confirmed};
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",toJson({kind:"text",text:toJson(report)}),row.active_job_id);
  const raw=get<any>("SELECT input_json,output_json FROM jobs WHERE id=?",row.active_job_id);
  const key=`replan:${f.shot.id}`;
  row.state.keyframeRemediationJob.technicalError={code:"KEYFRAME_STRATEGY_AUDIT_INVALID",message:"变化没有对应原问题",retryable:true};
  row.state.activeRecoveryKey=key;row.state.recoveryIssues={[key]:{key,runId:row.run_id,inputVersion:original,code:"KEYFRAME_STRATEGY_AUDIT_INVALID",message:"旧解析错误",retryable:true,category:"technical",action:"poll-original",attempts:{technical:12,content:0,paid:0},status:"waiting_provider",firstSeenAt:new Date().toISOString(),updatedAt:new Date().toISOString(),nextCheckAt:"2099-01-01T00:00:00Z"}};
  run(`UPDATE ${row.table} SET state_json=? WHERE id=?`,toJson(row.state),row.id);
  await step();const recovered=checkpoint(f.episode.id);
  assert.equal(recovered.state.keyframeRemediationJob,undefined,JSON.stringify({nodeId:row.id,parent:row.parent_pipeline_id,run:row.run_id,scope:row.scope_shot_id,options:JSON.parse(raw.input_json).options,signature:original,activeSignature:row.state.keyframeRemediationJob.inputSignature}));assert.equal(recovered.state.keyframeStrategyAudits[f.shot.id].report.verdict,"uncertain");
  assert.equal(recovered.state.recoveryIssues[key].attempts.technical,12);assert.equal(recovered.state.recoveryIssues[key].resolutionJobId,row.active_job_id);
  assert.equal(recovered.state.recoveryIssues[key].status,"resolved");assert.equal(keyframeInputSignature(getShot(f.shot.id)!),original);
  assert.equal(count(f.shot.id),2);assert.equal(count(f.shot.id,"image"),0);assert.deepEqual(get<any>("SELECT input_json,output_json FROM jobs WHERE id=?",row.active_job_id),raw);
  await step();assert.equal(count(f.shot.id),3);assert.equal(checkpoint(f.episode.id).state.keyframeRemediationAttempts[f.shot.id].attempts,2);
});

test("旧报告接回不得使用别的流程、代次或任务角色的回执",async()=>{
  for(const change of ["foreign-owner","foreign-run","foreign-role"]){
    const f=await proposed(),row=checkpoint(f.episode.id),key=`replan:${f.shot.id}`;
    const report=strategyReport(row.state.keyframeRemediationJob.validationInput,"uncertain");report.changes[0]!.issueIds=[];
    const request=JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?",row.active_job_id).input_json);
    if(change==="foreign-owner")request.options.pipelineOwner.pipelineId="other-pipeline";
    if(change==="foreign-run")request.options.pipelineOwner.runId="other-run";
    if(change==="foreign-role")request.options.taskRole="other-audit";
    run("UPDATE jobs SET status='succeeded',output_json=?,input_json=? WHERE id=?",toJson({kind:"text",text:toJson(report)}),toJson(request),row.active_job_id);
    row.state.keyframeRemediationJob.technicalError={code:"KEYFRAME_STRATEGY_AUDIT_INVALID",message:"旧解析错误",retryable:true};
    row.state.activeRecoveryKey=key;row.state.recoveryIssues={[key]:{key,runId:row.run_id,inputVersion:row.state.keyframeRemediationJob.inputSignature,code:"KEYFRAME_STRATEGY_AUDIT_INVALID",message:"旧解析错误",retryable:true,category:"technical",action:"poll-original",attempts:{technical:12,content:0,paid:0},status:"waiting_provider",firstSeenAt:new Date().toISOString(),updatedAt:new Date().toISOString(),nextCheckAt:"2099-01-01T00:00:00Z"}};
    run(`UPDATE ${row.table} SET state_json=? WHERE id=?`,toJson(row.state),row.id);
    await step();const current=checkpoint(f.episode.id);
    assert.equal(current.state.keyframeRemediationJob.jobId,row.active_job_id);assert.equal(current.state.recoveryIssues[key].status,"waiting_provider");
    assert.equal(current.state.keyframeStrategyAudits?.[f.shot.id],undefined);assert.equal(count(f.shot.id),2);assert.equal(count(f.shot.id,"image"),0);
    run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?",f.episode.id);
  }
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

test("新版首轮改稿检查点不被空间/状态关键词升级为重规划，重复硬失败仍受限", async () => {
  for (const category of ["空间关系", "状态演化"]) for (const consecutive of [1, 2]) {
    const f = fixture();
    const before = keyframeInputSignature(getShot(f.shot.id)!);
    const finding = { ruleId: "STORY_STATE", applicability: "applicable", condition: "末格应露出蓝天", severity: "error",
      message: "云层遮蔽蓝天，需要修正文案中的关闭状态描述", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "云层遮蔽蓝天" }],
      expected: "末格露出蓝天", repair: { action: "rewrite-prompt", instruction: "只纠正末格状态描述，保留已确认机位及四格安排" } };
    run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?", toJson({ keyframeHardFailure: {
      shotId: f.shot.id, category, consecutive, remediationSignature: before,
      repairEvidence: { sourceAssetId: "ast-original", contractVersion: "production-review-v1", findings: [finding] },
    } }), f.episode.id);
    await step(); await step();
    const row = checkpoint(f.episode.id);
    if (consecutive === 1) {
      assert.equal(row.state.keyframeBlocks?.[f.shot.id], undefined, `${category}: first explicit rewrite is not a strategy block`);
      assert.equal(row.state.keyframeRemediationJob, undefined, `${category}: do not spend a replan attempt`);
      assert.equal(row.state.keyframeRemediationAttempts?.[f.shot.id], undefined);
    } else {
      assert.ok(row.state.keyframeBlocks?.[f.shot.id], "Repeated hard failure still stops blind image retries");
      assert.ok(row.state.keyframeRemediationJob, "After two hard failures use bounded input repair");
    }
    assert.equal(keyframeInputSignature(getShot(f.shot.id)!), before);
    assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
    run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  }
});

async function legacyFixture(error = { code: "CODEX_RUN_FAILED", message: "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account." }) {
  const f = await proposed();
  completeAudit(f.audit, "equivalent"); await step(); await step();
  let row = checkpoint(f.episode.id);
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 2);
  const jobId = row.active_job_id;
  run("UPDATE jobs SET status='failed',output_json=NULL,error_json=?,finished_at=? WHERE id=?", toJson(error), new Date().toISOString(), jobId);
  await step(); await step(); row = checkpoint(f.episode.id);
  assert.equal(row.status, "attention"); assert.ok(row.state.blockedInputSignature, "保留真实旧停点的当前输入签名");
  const originalState = { ...row.state, keyframeRemediationJob: undefined, activeRecoveryKey: undefined,
    keyframeRemediationAttempts: { [f.shot.id]: { ...row.state.keyframeRemediationAttempts[f.shot.id], lastError: error.message } } };
  run(`UPDATE ${row.table} SET status='attention',active_job_id=NULL,state_json=?,error_json=? WHERE id=?`,
    toJson(originalState), toJson({ code: "KEYFRAME_REPAIR_REQUIRED", message: "仍有关键帧待修复" }), row.id);
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',active_job_id=NULL WHERE episode_id=?", f.episode.id);
  return { ...f, jobId, error, before: checkpoint(f.episode.id) };
}

test("历史技术失败仅在明确续跑时接回原文本，保留真实第一次内容尝试和未通过候选", async () => {
  const f = await legacyFixture(), original = keyframeInputSignature(getShot(f.shot.id)!);
  await step(); assert.equal(checkpoint(f.episode.id).status, "attention", "后台不能唤醒旧停点");
  resumeEpisodePipeline(f.episode.id);
  let row = checkpoint(f.episode.id);
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 1);
  assert.equal(row.state.keyframeRemediationJob.jobId, f.jobId); assert.equal(row.active_job_id, f.jobId);
  assert.equal(row.state.keyframeReplanRecoveries[f.shot.id].contentAttemptsBefore, 2);
  assert.equal(row.state.keyframeReplanRecoveries[f.shot.id].originalError.code, "CODEX_MODEL_UNAVAILABLE");
  assert.equal(keyframeInputSignature(getShot(f.shot.id)!), original);
  const jobsBefore = count(f.shot.id);
  await step(); row = checkpoint(f.episode.id); due(row); await step(); row = checkpoint(f.episode.id);
  assert.equal(count(f.shot.id), jobsBefore + 1); assert.notEqual(row.active_job_id, f.jobId);
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 1);
  const oldRequest = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", f.jobId).input_json);
  const retryRequest = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", row.active_job_id).input_json);
  assert.equal(retryRequest.prompt, oldRequest.prompt); assert.equal(retryRequest.options.retryOfJobId, f.jobId);
  assert.equal(retryRequest.options.codexOutputSchema.properties.panels.maxItems, 4);
  await step(); assert.equal(count(f.shot.id), jobsBefore + 1, "同一排队不重复重放");
  const panels = ["左上", "右上", "左下", "右下"].map((position, i) => ({ position,
    role: ["First", "过渡1", "过渡2", "Last"][i], description: `第${i + 1}格广角天空，云层渐散，蓝天清楚可见。` }));
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson({ panels }) }), row.active_job_id);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 2, "实际产出新方案才消费第二个内容槽位");
  assert.ok(row.state.keyframeRemediationJob.proposalJobId);
  completeAudit(row, "changed"); await step(); row = checkpoint(f.episode.id);
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 2);
  assert.equal(row.state.keyframeRemediationJob, undefined); assert.equal(row.state.keyframeBlocks[f.shot.id], undefined);
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
  assert.equal(get<any>("SELECT status FROM jobs WHERE id=?", f.jobId).status, "failed", "原失败回执保留");
});

test("路径更新后明确续跑接回原文本请求；保留失败回执和真实内容预算，不生图", async () => {
  const f = await legacyFixture({ code: "CODEX_RUNTIME_UNAVAILABLE",
    message: "Error: Codex 运行时路径无效：C:\\removed-runtime\\codex.exe。请配置已验证的 CLI 绝对路径；不会退回旧运行时或更换模型。" });
  const oldRequest = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", f.jobId).input_json);
  resumeEpisodePipeline(f.episode.id);
  let row = checkpoint(f.episode.id);
  assert.equal(row.state.keyframeReplanRecoveries[f.shot.id].originalError.code, "CODEX_RUNTIME_UNAVAILABLE");
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 1);
  const jobsBefore = count(f.shot.id);
  await step(); row = checkpoint(f.episode.id); due(row); await step(); row = checkpoint(f.episode.id);
  assert.equal(count(f.shot.id), jobsBefore + 1);
  const retryRequest = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", row.active_job_id).input_json);
  assert.equal(retryRequest.prompt, oldRequest.prompt);
  assert.equal(retryRequest.options.retryOfJobId, f.jobId);
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 1);
  assert.equal(get<any>("SELECT status FROM jobs WHERE id=?", f.jobId).status, "failed");
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});

test("接回的文本配置仍不可用时明确停在配置问题，不耗内容次数、不假运行卡死", async () => {
  const f = await legacyFixture(); resumeEpisodePipeline(f.episode.id);
  await step(); let row = checkpoint(f.episode.id); due(row); await step(); row = checkpoint(f.episode.id);
  run("UPDATE jobs SET status='failed',error_json=?,finished_at=? WHERE id=?", toJson({
    code: "CODEX_MODEL_UNAVAILABLE", message: f.error.message, retryable: false,
  }), new Date().toISOString(), row.active_job_id);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(row.status, "attention"); assert.equal(JSON.parse(row.error_json).code, "CODEX_MODEL_UNAVAILABLE");
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 1);
  const n = count(f.shot.id); await step(); assert.equal(count(f.shot.id), n);
  assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
  run("UPDATE jobs SET status='queued' WHERE id=?", f.proposalId);
  resumeEpisodePipeline(f.episode.id); row = checkpoint(f.episode.id);
  assert.equal(row.state.keyframeRemediationJob.configurationResumeAt, undefined, "独立任务仍在途时不授权额外重放");
  await step(); assert.equal(count(f.shot.id), n);
  assert.equal(get<any>("SELECT status FROM jobs WHERE id=?", f.proposalId).status, "queued", "不取消在途人工任务");
  run("UPDATE jobs SET status='succeeded' WHERE id=?", f.proposalId);
  resumeEpisodePipeline(f.episode.id); row = checkpoint(f.episode.id);
  assert.ok(row.state.keyframeRemediationJob.configurationResumeAt, "修正配置后明确续跑仍可重接同一请求");
  await step(); row = checkpoint(f.episode.id); due(row); await step();
  assert.equal(count(f.shot.id), n + 1); assert.equal(checkpoint(f.episode.id).state.keyframeRemediationAttempts[f.shot.id].attempts, 1);
  await step(); assert.equal(count(f.shot.id), n + 1);
});

test("历史计数修正拒绝换稿、换运行、外来归属、重复/缺失回执、有效结果及人工停止", async () => {
  const f = await legacyFixture(), row = f.before;
  const base = { pipelineId: row.parent_pipeline_id, shotNodeId: row.id, runId: row.run_id, shotId: f.shot.id,
    status: row.status, stage: row.stage, activeJobId: null, profileId: "text-codex-local",
    currentSignature: keyframeInputSignature(getShot(f.shot.id)!), blockSignature: row.state.keyframeBlocks[f.shot.id].inputSignature,
    attempts: row.state.keyframeRemediationAttempts[f.shot.id], hasRemediation: false, hasRecoveryRecord: false };
  assert.equal(legacyKeyframeReplanReceipt(base)!.contentAttemptsAfter, 1);
  for (const patch of [{ status: "paused" }, { status: "cancelled" }, { stage: "write-keyframe-prompts" },
    { currentSignature: "f".repeat(64) }, { runId: "another-run" }, { shotNodeId: "foreign" },
    { profileId: "different-provider" }, { activeJobId: f.jobId }, { hasRemediation: true }, { hasRecoveryRecord: true }])
    assert.equal(legacyKeyframeReplanReceipt({ ...base, ...patch }), undefined);
  const original = get<any>("SELECT input_json,output_json,error_json FROM jobs WHERE id=?", f.jobId);
  (await import("../engine/durable-invoke.ts")).ensureDurableInvokeSchema();
  run(`INSERT INTO durable_text_invocations (id,request_key,scope_json,profile_json,request_json,status,created_at,
    queue_deadline_at,deadline_at,timeout_ms,max_attempts) VALUES (?,?,?,?,?,'queued',0,0,0,1000,2)`,
    "inflight-review", "inflight-review", toJson({ targetType: "shot", targetId: f.shot.id }), "{}", "{}");
  assert.equal(legacyKeyframeReplanReceipt(base), undefined, "直调审核在途也不重复执行");
  run("UPDATE durable_text_invocations SET status='cancelled',process_id=123 WHERE id='inflight-review'");
  assert.equal(legacyKeyframeReplanReceipt(base), undefined, "取消已请求但进程未结束也先等待");
  run("UPDATE durable_text_invocations SET adapter_settled_at=1 WHERE id='inflight-review'");
  assert.ok(legacyKeyframeReplanReceipt(base));
  run("DELETE FROM durable_text_invocations WHERE id='inflight-review'");
  run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ kind: "text", text: "已有实际方案" }), f.jobId);
  assert.equal(legacyKeyframeReplanReceipt(base), undefined); run("UPDATE jobs SET output_json=NULL WHERE id=?", f.jobId);
  run("UPDATE jobs SET output_json='not-json' WHERE id=?", f.jobId); assert.equal(legacyKeyframeReplanReceipt(base), undefined);
  run("UPDATE jobs SET output_json=NULL WHERE id=?", f.jobId);
  run("UPDATE jobs SET status='queued' WHERE id=?", f.jobId); assert.equal(legacyKeyframeReplanReceipt(base), undefined);
  run("UPDATE jobs SET status='failed' WHERE id=?", f.jobId);
  run("UPDATE jobs SET error_json=? WHERE id=?", toJson({ code: "CONTENT_REFUSAL", message: "拒绝内容", retryable: false }), f.jobId);
  assert.equal(legacyKeyframeReplanReceipt({ ...base, attempts: { ...base.attempts, lastError: "拒绝内容" } }), undefined);
  run("UPDATE jobs SET error_json=? WHERE id=?", original.error_json, f.jobId);
  const prior = get<any>("SELECT input_json FROM jobs WHERE id=?", f.proposalId).input_json;
  run("UPDATE jobs SET input_json=? WHERE id=?", "{}", f.proposalId); assert.equal(legacyKeyframeReplanReceipt(base), undefined);
  run("UPDATE jobs SET input_json=? WHERE id=?", prior, f.proposalId);
  run("UPDATE jobs SET input_json=? WHERE id=?", original.input_json, f.proposalId);
  assert.equal(legacyKeyframeReplanReceipt(base), undefined, "同序号重复回执不猜测返还预算");
  run("UPDATE jobs SET input_json=? WHERE id=?", prior, f.proposalId);
  run(`UPDATE ${row.table} SET status='paused' WHERE id=?`, row.id);
  resumeEpisodePipeline(f.episode.id);
  const stopped = checkpoint(f.episode.id);
  assert.equal(stopped.status, "paused"); assert.equal(stopped.state.keyframeRemediationAttempts[f.shot.id].attempts, 2);
});

test("逐镜调度前的旧父检查点也只重接有归属证明的原文本，不唤醒其他运行", async () => {
  const f = await legacyFixture(), state = { ...f.before.state, shotSchedulerVersion: undefined };
  for (const jobId of [f.proposalId, f.jobId]) {
    const request = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", jobId).input_json);
    delete request.options.pipelineOwner.shotNodeId;
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson(request), jobId);
  }
  run("DELETE FROM episode_shot_pipelines WHERE parent_pipeline_id=?", f.before.parent_pipeline_id);
  run("UPDATE episode_pipelines SET state_json=?,active_job_id=NULL,status='attention',stage='generate-keyframes' WHERE id=?",
    toJson(state), f.before.parent_pipeline_id);
  const n = count(f.shot.id);
  resumeEpisodePipeline(f.episode.id);
  const parent = checkpoint(f.episode.id);
  assert.equal(parent.table, "episode_pipelines"); assert.equal(parent.run_id, f.before.run_id);
  assert.equal(parent.active_job_id, f.jobId); assert.equal(parent.state.keyframeRemediationAttempts[f.shot.id].attempts, 1);
  assert.equal(parent.state.keyframeRemediationJob.restoredAttemptNumber, 2);
  assert.equal(count(f.shot.id), n); assert.equal(count(f.shot.id, "image"), 0); assert.equal(count(f.shot.id, "video"), 0);
});
