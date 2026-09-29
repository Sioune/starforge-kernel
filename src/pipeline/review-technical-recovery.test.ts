import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-review-recovery-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset, selectedAssets, updateShot, getShot } = await import("../domain.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { createJob } = await import("../engine/runner.ts");
const { getKeyframeImageQc, runKeyframeImageQc, reviewKeyframeManually } = await import("../shots/keyframe-image-qc.ts");
const { startEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot, keyframeInputSignature } = await import("./episode-pipeline.ts");
seedProfilesIfEmpty();
const adapter = getAdapter("codex-agent")!, originalAdapter = adapter.run, originalFetch = globalThis.fetch;
afterEach(() => {
  adapter.run = originalAdapter; globalThis.fetch = originalFetch;
  run("UPDATE episode_pipelines SET status='paused'");
});
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

async function step() {
  await tickEpisodePipelines("http://fixture.invalid");
  const deadline = Date.now() + 10_000;
  while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active));
}
function fixture() {
  const drama = createDrama({ title: "原关键帧复审恢复", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "窗外云层" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "云层", prompt: "云层缓慢流动", videoPrompt: "固定机位，云层缓慢流动。" });
  const path = join(directory, `${shot.id}.png`);
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
  const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path, bytes: 1, sha256: shot.id });
  selectAsset(shot.id, image.id);
  startEpisodePipeline(episode.id, { resplitPolicy: "continue", executionMode: "end-to-end", autoReviewEnabled: true });
  run("UPDATE episode_pipelines SET stage='generate-videos' WHERE episode_id=?", episode.id);
  return { episode, shot, image };
}
function checkpoint(episodeId: string) {
  const row = get<{ id: string; status: string; stage: string; state_json: string; active_job_id: string | null; error_json: string | null }>(
    "SELECT * FROM episode_shot_pipelines WHERE episode_id=?", episodeId)!;
  return { ...row, state: JSON.parse(row.state_json) };
}

test("通用拆镜文字恢复累计每次失败，重试指针持久化但不算成功，四轮后低频而非每 tick 重放", async () => {
  const drama = createDrama({ title: "拆镜恢复", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "原文" });
  startEpisodePipeline(episode.id, { executionMode: "end-to-end" });
  const created = createJob({ capability: "text", targetType: "episode", targetId: episode.id,
    profileId: "text-codex-local", request: { prompt: "原拆镜分析" } }); assert.ok(created.ok);
  run("UPDATE episode_pipelines SET stage='resplit',active_job_id=?,state_json=? WHERE episode_id=?", created.job.id,
    toJson({ activeAction: "resplit", activeTargetId: episode.id }), episode.id);
  const row = () => { const r = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!; return { ...r, state: JSON.parse(r.state_json) }; };
  const count = () => get<any>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", episode.id)!.n;
  globalThis.fetch = async url => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/resplit/apply")) return Response.json({ ok: true, applied: true, shots: [] });
    assert.ok(path.startsWith(`/api/episodes/${episode.id}/resplit/codex/`));
    const job = get<any>("SELECT * FROM jobs WHERE id=?", path.split("/").at(-1))!;
    return Response.json({ ok: true, status: job.status, error: job.error_json ? JSON.parse(job.error_json) : null,
      ...(job.status === "succeeded" ? { plan: { shots: [] } } : {}) });
  };
  for (let attempt = 1; attempt <= 4; attempt++) {
    run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_TIMEOUT", message: "模拟持续超时" }), row().active_job_id);
    await step(); const r = row(), issue = r.state.recoveryIssues[r.state.activeRecoveryKey];
    assert.equal(issue.attempts.technical, attempt); assert.equal(issue.resolutionEvidence, undefined);
    assert.equal(issue.status, attempt >= 3 ? "waiting_provider" : "retry_at");
    await step(); assert.equal(count(), attempt);
    issue.nextCheckAt = "2000-01-01T00:00:00Z";
    run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson(r.state), r.id);
    await step(); assert.equal(count(), attempt + 1);
    const retried = row();
    assert.equal(retried.state.recoveryIssues[retried.state.activeRecoveryKey].retryJobId, retried.active_job_id);
  }
  run("UPDATE jobs SET status='succeeded',error_json=NULL WHERE id=?", row().active_job_id);
  await step(); const result = row(); assert.equal(result.stage, "mount-assets");
  const issue = Object.values(result.state.recoveryIssues)[0] as any;
  assert.equal(issue.attempts.technical, 4); assert.equal(issue.resolutionEvidence, "stage-advanced");
  assert.equal(count(), 5);
});

async function legacyEvidenceFixture(stage = "generate-keyframes") {
  const f = fixture();
  if (stage === "generate-keyframes") run("UPDATE assets SET selected=0 WHERE id=?", f.image.id);
  adapter.run = async () => ({ ok: true, output: { kind: "text", text: toJson({ overall: "pass", score: 90,
    summary: "空景", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } });
  const qc = await runKeyframeImageQc(f.shot.id, f.image.id);
  assert.equal(qc.status, "passed");
  const findings = [{ ruleId: "IDENTITY", applicability: "applicable", condition: "确认无人空景", severity: "error",
    message: "边缘轮廓需复核", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "云层边缘轮廓" }],
    expected: "确认无人空景", repair: { action: "review-evidence", instruction: "重新核对原图云层边缘" } }];
  run("UPDATE keyframe_image_qc SET status='failed',report_json=? WHERE asset_id=?", toJson({ ...qc.report,
    overall: "fail", hardIssues: ["边缘轮廓需复核"], findings }), f.image.id);
  const jobId = `legacy-image-${f.shot.id}`, signature = keyframeInputSignature(f.shot);
  run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at,output_json)
    VALUES(?,?,'image','image-codex-local',?,'shot',?,?,'succeeded',?,?)`, jobId, f.image.dramaId,
    toJson({ id: "image-codex-local", adapter: "codex-image-agent" }), f.shot.id,
    toJson({ options: { keyframeSourceSignature: signature } }), new Date().toISOString(), toJson({ assetId: f.image.id }));
  const state = stage === "generate-keyframes" ? { keyframeBlocks: { [f.shot.id]: { shotId: f.shot.id, shotCode: f.shot.code,
    category: "人物身份", reason: "旧版按内容失败隔离", candidateAssetId: f.image.id, inputSignature: signature,
    blockedAt: "2026-09-01T00:00:00Z" } }, keyframeHardFailure: { shotId: f.shot.id, category: "人物身份", consecutive: 2,
    remediationSignature: signature }, keyframeRemediationAttempts: { [f.shot.id]: { inputSignature: signature, attempts: 2 } } } : {};
  run("UPDATE episode_pipelines SET status='attention',stage=?,active_job_id=NULL,state_json=?,error_json=? WHERE episode_id=?",
    stage, toJson(state), toJson({ code: stage === "generate-keyframes" ? "KEYFRAME_REPAIR_REQUIRED" : "KEYFRAME_CONTINUITY_BLOCKED", message: "旧隔离" }), f.episode.id);
  return { ...f, jobId, signature };
}

test("旧内容隔离接回原图证据复核，超时保留原任务，恢复后才优选，不重置内容次数", async () => {
  const f = await legacyEvidenceFixture(); let calls = 0, selects = 0;
  adapter.run = async (_ctx, request) => {
    calls++; assert.match(request.prompt, /重新核对原图云层边缘/);
    return calls === 1 ? { ok: false, error: { code: "CODEX_TIMEOUT", message: "迁移后审核超时", retryable: true } }
      : { ok: true, output: { kind: "text", text: toJson({ overall: "pass", score: 90,
        summary: "空景", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } };
  };
  globalThis.fetch = async url => {
    const route = new URL(String(url)).pathname;
    if (route === `/api/jobs/${f.jobId}`) return Response.json({ job: { id: f.jobId, status: "succeeded", output: { assetId: f.image.id } } });
    if (route === `/api/shots/${f.shot.id}/assets/${f.image.id}/select`) {
      selects++; selectAsset(f.shot.id, f.image.id); return Response.json({ ok: true });
    }
    assert.fail(`旧复核不得改稿或付费生成：${route}`);
  };
  await step();
  let row = checkpoint(f.episode.id);
  assert.equal(calls, 1); assert.equal(selects, 0); assert.equal(row.active_job_id, f.jobId);
  assert.equal(row.state.keyframeBlocks?.[f.shot.id], undefined);
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 2);
  assert.equal(row.state.keyframeEvidenceMigrations[f.shot.id].previousBlock.reason, "旧版按内容失败隔离");
  await step(); assert.equal(calls, 1, "退避不重复审核");
  row.state.recoveryIssues[row.state.activeRecoveryKey].nextCheckAt = "2000-01-01T00:00:00Z";
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(row.state), row.id);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(calls, 2); assert.equal(selects, 1); assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 2);
  assert.equal(getShot(f.shot.id)?.keyframePrompt, f.shot.keyframePrompt);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 1);
  assert.equal(get<{ resolution_evidence: string }>("SELECT resolution_evidence FROM automation_recovery_observations WHERE run_id=? AND attempts_technical=1",
    get<{ run_id: string }>("SELECT run_id FROM episode_pipelines WHERE episode_id=?", f.episode.id)!.run_id)?.resolution_evidence, "original-review-passed");
});

test("旧生视频前待核证据恢复原优选图，不用内容重规划解除隔离", async () => {
  const f = await legacyEvidenceFixture("generate-videos"); let audits = 0, submits = 0;
  adapter.run = async () => { audits++; return { ok: true, output: { kind: "text", text: toJson({ overall: "pass", score: 90,
    summary: "空景", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } }; };
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(String(url)).pathname, `/api/shots/${f.shot.id}/generate`);
    assert.equal(JSON.parse(String(init?.body)).capability, "video"); submits++;
    return Response.json({ job: { id: "recovered-preflight-video" } });
  };
  await step();
  assert.equal(audits, 1, toJson(get("SELECT * FROM episode_pipelines WHERE episode_id=?", f.episode.id)) + toJson(checkpoint(f.episode.id))); assert.equal(submits, 1);
  assert.equal(getKeyframeImageQc(f.image.id)?.status, "passed");
  assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
});

test("旧隔离迁移不复活暂停/取消、不使用变版或缺文件候选、不抢占新任务、不迁移真实内容失败", async () => {
  for (const variant of ["paused", "cancelled", "input-changed", "file-missing", "new-job", "real-defect", "unversioned", "active-replan", "human-revoked"]) {
    const f = await legacyEvidenceFixture();
    if (["paused", "cancelled"].includes(variant)) run("UPDATE episode_pipelines SET status=? WHERE episode_id=?", variant, f.episode.id);
    if (variant === "input-changed") updateShot(f.shot.id, { keyframePrompt: "人工已修改为远景" });
    if (variant === "file-missing") rmSync(f.image.path);
    if (variant === "new-job") run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
      VALUES(?,?,'image','image-codex-local','{}','shot',?,'{}','queued',?)`, `new-${f.shot.id}`, f.image.dramaId, f.shot.id, new Date().toISOString());
    if (variant === "real-defect" || variant === "unversioned") {
      const report = getKeyframeImageQc(f.image.id)!.report!;
      if (variant === "real-defect") report.findings![0].repair.action = "replan-shot";
      else delete report.reviewContractVersion;
      run("UPDATE keyframe_image_qc SET report_json=? WHERE asset_id=?", toJson(report), f.image.id);
    }
    if (variant === "active-replan") run("UPDATE episode_pipelines SET active_job_id=?,state_json=json_set(state_json,'$.keyframeRemediationJob',json(?)) WHERE episode_id=?",
      f.jobId, toJson({ shotId: f.shot.id, inputSignature: f.signature, jobId: f.jobId }), f.episode.id);
    if (variant === "human-revoked") for (const decision of ["approve", "revoke"] as const)
      reviewKeyframeManually(f.shot.id, f.image.id, { decision, reason: "人工选择", confirmed: true, expectedSignature: getKeyframeImageQc(f.image.id)!.reviewSignature });
    const before = get("SELECT status,state_json,active_job_id FROM episode_pipelines WHERE episode_id=?", f.episode.id);
    adapter.run = async () => { assert.fail(`不得调用模型：${variant}`); };
    globalThis.fetch = async () => { assert.fail(`不得派发：${variant}`); };
    await step();
    assert.deepEqual(get("SELECT status,state_json,active_job_id FROM episode_pipelines WHERE episode_id=?", f.episode.id), before, variant);
    run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  }
});

test("已持久化的子镜隔离可接回，复核确认真缺陷则重新隔离而不是假通过", async () => {
  const f = await legacyEvidenceFixture();
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  await step(); // Ensure lazy child schema without executing the paused business task.
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,
    active_job_id,progress,message,error_json,created_at,updated_at,started_at,finished_at)
    SELECT ?,id,?,episode_id,run_id,'attention',stage,config_json,state_json,active_job_id,progress,message,error_json,
      created_at,updated_at,started_at,finished_at FROM episode_pipelines WHERE episode_id=?`, `child-${f.shot.id}`, f.shot.id, f.episode.id);
  run("UPDATE episode_pipelines SET status='attention' WHERE episode_id=?", f.episode.id);
  let reviews = 0, patches = 0;
  adapter.run = async () => {
    reviews++; return { ok: true, output: { kind: "text", text: toJson({ overall: "fail", score: 30, summary: "确认人物误入空景",
      hardIssues: ["空景出现人物"], warnings: [], feedback: "重新规划空景机位", propStates: [], findings: [{ ruleId: "IDENTITY",
        applicability: "applicable", condition: "确认空景", severity: "error", message: "空景出现人物",
        evidence: [{ sourceId: "image:1", location: "左上 First", observation: "画面中央有人物" }], expected: "无人空景",
        repair: { action: "replan-shot", instruction: "重新规划空景机位" } }] }) } };
  };
  globalThis.fetch = async (url, init) => {
    const route = new URL(String(url)).pathname;
    if (route === `/api/jobs/${f.jobId}`) return Response.json({ job: { id: f.jobId, status: "succeeded", output: { assetId: f.image.id } } });
    if (route === `/api/shots/${f.shot.id}` && init?.method === "PATCH") {
      patches++; updateShot(f.shot.id, JSON.parse(String(init.body))); return Response.json({ ok: true });
    }
    assert.fail(`真缺陷不得优选/付费生成：${route}`);
  };
  await step(); const row = checkpoint(f.episode.id);
  assert.equal(reviews, 1); assert.equal(patches, 1);
  assert.equal(row.id, `child-${f.shot.id}`); assert.equal(selectedAssets(f.shot.id, "image"), undefined);
  assert.equal(row.state.keyframeBlocks[f.shot.id].repairEvidence.findings[0].repair.action, "replan-shot");
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 2);
  assert.equal(getKeyframeImageQc(f.image.id)?.report?.overall, "fail");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 1);
});

test("生视频前复审超时四次后恢复原图；退避期间零提交，通过后只提交一次", async () => {
  const f = fixture(); let calls = 0, submits = 0;
  adapter.run = async () => {
    calls++;
    if (calls <= 4) return { ok: false, error: { code: "CODEX_TIMEOUT", message: "故障注入超时", retryable: true } };
    return { ok: true, output: { kind: "text", text: toJson({ overall: "pass", score: 99, summary: "云层通过", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } };
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), `http://fixture.invalid/api/shots/${f.shot.id}/generate`);
    assert.equal(JSON.parse(String(init?.body)).capability, "video");
    submits++;
    return Response.json({ job: { id: "fixture-video-only" } });
  };
  for (let attempt = 1; attempt <= 4; attempt++) {
    await step();
    const row = checkpoint(f.episode.id), issue = row.state.recoveryIssues[row.state.activeRecoveryKey];
    assert.equal(row.status, "running"); assert.equal(row.stage, "generate-videos");
    assert.equal(issue.code, "CODEX_TIMEOUT"); assert.equal(issue.retryable, true);
    assert.deepEqual(issue.attempts, { technical: attempt, content: 0, paid: 0 });
    assert.equal(issue.status, attempt >= 3 ? "waiting_provider" : "retry_at");
    assert.equal(getKeyframeImageQc(f.image.id)?.error?.retryable, true);
    assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
    assert.equal(submits, 0);
    await step(); assert.equal(calls, attempt, "not due: no repeated model call");
    issue.nextCheckAt = "2000-01-01T00:00:00Z";
    run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(row.state), row.id);
  }
  await step();
  assert.equal(calls, 5); assert.equal(submits, 1);
  assert.equal(getKeyframeImageQc(f.image.id)?.status, "passed");
  assert.equal(checkpoint(f.episode.id).active_job_id, "fixture-video-only");
  const recovered = checkpoint(f.episode.id).state;
  assert.equal(recovered.activeRecoveryKey, undefined);
  assert.ok(Object.values(recovered.recoveryIssues).every((issue: any) => issue.status === "resolved"));
  const recoveredMetric = get<{ status: string; attempts_technical: number; resolution_evidence: string }>(
    "SELECT status,attempts_technical,resolution_evidence FROM automation_recovery_observations WHERE run_id=?",
    get<{ run_id: string }>("SELECT run_id FROM episode_pipelines WHERE episode_id=?", f.episode.id)!.run_id)!;
  assert.equal(recoveredMetric.status, "resolved");
  assert.equal(recoveredMetric.attempts_technical, 4);
  assert.equal(recoveredMetric.resolution_evidence, "original-review-passed", "只有实际原图复审通过才计恢复成功");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='image' AND target_id=?", f.shot.id)!.n, 0);
});

test("复审期间用户暂停，晚到合格结果不启动付费任务也不唤醒流水线", async () => {
  const f = fixture(); let started = false, finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  adapter.run = async () => {
    started = true; await wait;
    return { ok: true, output: { kind: "text", text: toJson({ overall: "pass", score: 99, summary: "通过", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } };
  };
  globalThis.fetch = async () => { assert.fail("paused owner must not submit"); };
  const ticking = step();
  try {
    const deadline = Date.now() + 5000;
    while (!started && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(started);
    run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  } finally { finish(); await ticking; }
  assert.equal(get<{ status: string }>("SELECT status FROM episode_pipelines WHERE episode_id=?", f.episode.id)?.status, "paused");
  assert.equal(checkpoint(f.episode.id).active_job_id, null);
});

test("真实连续性失败保留内容隔离，不能套技术退避自动放行", async () => {
  const f = fixture();
  adapter.run = async () => ({ ok: true, output: { kind: "text", text: toJson({ overall: "fail", score: 30,
    summary: "出现错误人物", hardIssues: ["确认空镜却出现人物"], warnings: [], feedback: "移除无依据人物", propStates: [],
    findings: [{ ruleId: "IDENTITY", applicability: "applicable", condition: "确认分镜是无人空镜", severity: "error",
      message: "确认空镜却出现人物", evidence: [{ sourceId: "image:1", location: "左上", observation: "空镜候选中出现人物" }],
      expected: "无人空镜", repair: { action: "rewrite-prompt", instruction: "移除无依据人物" } }] }) } });
  globalThis.fetch = async () => { assert.fail("failed QC must not submit video"); };
  await step();
  const row = checkpoint(f.episode.id);
  assert.equal(row.status, "attention");
  assert.equal(JSON.parse(row.error_json!).code, "KEYFRAME_CONTINUITY_BLOCKED");
  assert.equal(row.state.activeRecoveryKey, undefined);
});

test("关键帧自检的无证据否决走技术恢复，只重审原优选图，不创建重画或重规划", async () => {
  const f = fixture(); let calls = 0, submits = 0;
  adapter.run = async () => {
    calls++;
    return { ok: true, output: { kind: "text", text: toJson(calls === 1
      ? { overall: "fail", score: 20, summary: "不够好看", hardIssues: ["构图不好"], warnings: [], feedback: "重新生图", propStates: [], findings: [] }
      : { overall: "pass", score: 90, summary: "核心状态成立", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } };
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), `http://fixture.invalid/api/shots/${f.shot.id}/generate`);
    assert.equal(JSON.parse(String(init?.body)).capability, "video");
    submits++; return Response.json({ job: { id: "valid-after-review-recovery" } });
  };
  await step();
  const row = checkpoint(f.episode.id), issue = row.state.recoveryIssues[row.state.activeRecoveryKey];
  assert.equal(row.status, "running"); assert.equal(row.stage, "generate-videos");
  assert.equal(issue.code, "KEYFRAME_IMAGE_QC_INVALID");
  assert.deepEqual(issue.attempts, { technical: 1, content: 0, paid: 0 });
  assert.equal(submits, 0); assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
  await step(); assert.equal(calls, 1, "退避期间不重复审核");
  issue.nextCheckAt = "2000-01-01T00:00:00Z";
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(row.state), row.id);
  await step();
  assert.equal(calls, 2); assert.equal(submits, 1);
  assert.equal(getKeyframeImageQc(f.image.id)?.status, "passed");
  assert.equal(checkpoint(f.episode.id).state.activeRecoveryKey, undefined);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)?.n, 0);
});

test("证据复核动作保留原图和提示词，跨超时仍带核对要求，通过后仅续交一次视频", async () => {
  const f = fixture(); let calls = 0, submits = 0;
  const before = getShot(f.shot.id)!;
  adapter.run = async (_ctx, request) => {
    calls++;
    if (calls > 1) assert.match(request.prompt, /待核证据：image:1 右下 Last：云层边缘疑似人物轮廓/);
    if (calls === 2) return { ok: false, error: { code: "CODEX_TIMEOUT", message: "复核暂时超时", retryable: true } };
    return { ok: true, output: { kind: "text", text: toJson(calls === 1 ? {
      overall: "fail", score: 40, summary: "需核实", hardIssues: ["需核实云层轮廓"], warnings: [], feedback: "对照原图确认轮廓", propStates: [],
      findings: [{ ruleId: "IDENTITY", applicability: "applicable", condition: "本镜是无人空景", severity: "error",
        message: "需核实云层轮廓", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "云层边缘疑似人物轮廓" }],
        expected: "确认无人空景", repair: { action: "review-evidence", instruction: "对照原图确认轮廓" } }],
    } : { overall: "pass", score: 90, summary: "原图可确认只是云层", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } };
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), `http://fixture.invalid/api/shots/${f.shot.id}/generate`);
    assert.equal(JSON.parse(String(init?.body)).capability, "video");
    submits++; return Response.json({ job: { id: "video-after-evidence" } });
  };
  for (const code of ["REVIEW_EVIDENCE_REQUIRED", "CODEX_TIMEOUT"]) {
    await step();
    const row = checkpoint(f.episode.id), issue = row.state.recoveryIssues[row.state.activeRecoveryKey];
    assert.equal(issue.code, code); assert.equal(row.status, "running");
    assert.equal(issue.attempts.content, 0); assert.equal(issue.attempts.paid, 0);
    assert.equal(getKeyframeImageQc(f.image.id)?.error?.findings?.[0].repair.action, "review-evidence");
    assert.equal(row.state.keyframeHardFailure, undefined); assert.equal(row.state.keyframeRemediationJob, undefined);
    assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
    assert.equal(getShot(f.shot.id)?.keyframePrompt, before.keyframePrompt);
    assert.equal(submits, 0);
    await step(); assert.equal(calls, code === "REVIEW_EVIDENCE_REQUIRED" ? 1 : 2);
    issue.nextCheckAt = "2000-01-01T00:00:00Z";
    run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(row.state), row.id);
  }
  await step(); assert.equal(calls, 3); assert.equal(submits, 1);
  assert.equal(getKeyframeImageQc(f.image.id)?.status, "passed");
  assert.equal(getKeyframeImageQc(f.image.id)?.error, null);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)?.n, 0);
});

test("新生图的 review-evidence 原任务指针不丢失，重审通过再优选，零重画", async () => {
  const f = fixture();
  run("UPDATE assets SET selected=0 WHERE id=?", f.image.id);
  const jobId = `evidence-${f.shot.id}`;
  run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at,output_json)
    VALUES(?,?,'image','image-codex-local',?,'shot',?,?,'succeeded',?,?)`, jobId, f.image.dramaId,
    toJson({ id: "image-codex-local", adapter: "codex-image-agent" }), f.shot.id,
    toJson({ prompt: f.shot.keyframePrompt, options: { keyframeSourceSignature: keyframeInputSignature(f.shot) } }), new Date().toISOString(),
    toJson({ kind: "image", assetId: f.image.id }));
  run("UPDATE episode_pipelines SET stage='generate-keyframes',active_job_id=?,state_json=? WHERE episode_id=?", jobId,
    toJson({ activeAction: "keyframe-image", activeTargetId: f.shot.id }), f.episode.id);
  let calls = 0, selects = 0;
  adapter.run = async () => ({ ok: true, output: { kind: "text", text: toJson(++calls === 1 ? {
    overall: "fail", score: 40, summary: "需复核", hardIssues: ["云层轮廓需核对"], warnings: [], feedback: "复核云层", propStates: [],
    findings: [{ ruleId: "IDENTITY", applicability: "applicable", condition: "空景", severity: "error", message: "云层轮廓需核对",
      evidence: [{ sourceId: "image:1", location: "右下", observation: "边缘轮廓" }], expected: "无人空景",
      repair: { action: "review-evidence", instruction: "复核云层" } }],
  } : { overall: "pass", score: 90, summary: "无人空景", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } });
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === `/api/jobs/${jobId}`) return Response.json({ job: { id: jobId, status: "succeeded", output: { assetId: f.image.id } } });
    if (path === `/api/shots/${f.shot.id}/assets/${f.image.id}/select`) {
      selects++; selectAsset(f.shot.id, f.image.id); return Response.json({ ok: true });
    }
    assert.fail(`不应改稿或新增生图任务：${path}`);
  };
  await step();
  const row = checkpoint(f.episode.id), issue = row.state.recoveryIssues[row.state.activeRecoveryKey];
  assert.equal(issue.code, "REVIEW_EVIDENCE_REQUIRED"); assert.equal(issue.action, "review-original");
  assert.equal(row.active_job_id, jobId); assert.equal(selects, 0);
  assert.equal(row.state.keyframeHardFailure, undefined); assert.equal(row.state.keyframeBlocks?.[f.shot.id], undefined);
  issue.nextCheckAt = "2000-01-01T00:00:00Z";
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(row.state), row.id);
  await step();
  assert.equal(calls, 2); assert.equal(selects, 1); assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)?.n, 1);
});

test("新关键帧首次失败的 replan-shot 动作直达文字重规划，零额外付费生图且保留规则证据", async () => {
  const drama = createDrama({ title: "结构化修复分派", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "蓝天" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "天空", prompt: "末格露出蓝天", keyframePrompt: "四格天空，末格露出蓝天" });
  const path = join(directory, `${shot.id}.png`);
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
  const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path, bytes: 1, sha256: shot.id });
  const jobId = `job-${shot.id}`;
  run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at,output_json)
    VALUES(?,?,'image','image-codex-local',?,'shot',?,?,'succeeded',?,?)`, jobId, drama.id,
    toJson({ id: "image-codex-local", adapter: "codex-image-agent" }), shot.id,
    toJson({ prompt: shot.keyframePrompt, options: { keyframeSourceSignature: keyframeInputSignature(shot) } }), new Date().toISOString(),
    toJson({ kind: "image", assetId: image.id }));
  startEpisodePipeline(episode.id, { executionMode: "end-to-end", autoReviewEnabled: true });
  run("UPDATE episode_pipelines SET stage='generate-keyframes',active_job_id=?,state_json=? WHERE episode_id=?", jobId,
    toJson({ activeAction: "keyframe-image", activeTargetId: shot.id }), episode.id);
  let audits = 0, patches = 0;
  adapter.run = async () => {
    audits++;
    return { ok: true, output: { kind: "text", text: toJson({ overall: "fail", score: 50, summary: "末格结果缺失",
      hardIssues: ["末格关键结果不可辨认"], warnings: [], feedback: "调整末格取景使蓝天可辨", propStates: [],
      findings: [{ ruleId: "STORY_STATE", applicability: "applicable", condition: "确认末格应露出蓝天", severity: "error",
        message: "末格关键结果不可辨认", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "蓝天仍被遮住" }],
        expected: "末格露出蓝天", repair: { action: "replan-shot", instruction: "调整末格取景使蓝天可辨" } }] }) } };
  };
  globalThis.fetch = async (url, init) => {
    const route = new URL(String(url)).pathname;
    if (route === `/api/jobs/${jobId}`) return Response.json({ job: { id: jobId, status: "succeeded", output: { assetId: image.id } } });
    if (route === `/api/shots/${shot.id}` && init?.method === "PATCH") {
      patches++; updateShot(shot.id, JSON.parse(String(init.body))); return Response.json({ shot: getShot(shot.id) });
    }
    assert.fail(`不允许重画、优选或视频提交：${route}`);
  };
  await step();
  let row = checkpoint(episode.id);
  assert.equal(audits, 1); assert.equal(patches, 1);
  assert.equal(row.status, "running"); assert.equal(row.active_job_id, null);
  assert.equal(row.state.keyframeHardFailure.consecutive, 1);
  assert.equal(row.state.keyframeHardFailure.category, "剧情状态");
  assert.equal(row.state.keyframeBlocks[shot.id].candidateAssetId, image.id);
  assert.equal(row.state.keyframeBlocks[shot.id].repairEvidence.findings[0].repair.action, "replan-shot");
  assert.equal(selectedAssets(shot.id, "image"), undefined);
  await step(); row = checkpoint(episode.id);
  assert.ok(row.active_job_id, JSON.stringify(row));
  assert.equal(row.state.keyframeRemediationJob.jobId, row.active_job_id);
  const request = JSON.parse(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", row.active_job_id)!.input_json);
  assert.ok(request.prompt.includes(image.id)); assert.match(request.prompt, /STORY_STATE.*末格关键结果不可辨认/);
  assert.match(request.prompt, /image:1 右下 Last：蓝天仍被遮住/);
  await step(); await step();
  assert.equal(audits, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='image'", shot.id)?.n, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='text'", shot.id)?.n, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='video'", shot.id)?.n, 0);
});
