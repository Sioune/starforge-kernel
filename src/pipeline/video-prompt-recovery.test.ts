import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-video-prompt-recovery-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, all, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset, getShot, updateShot, updateDrama } = await import("../domain.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { api } = await import("../api.ts");
const { getJobExecution } = await import("../engine/runner.ts");
const { getEpisodePipeline, startEpisodePipeline, tickEpisodePipelines } = await import("./episode-pipeline.ts");
const { videoPromptReadiness } = await import("../shots/video-prompt-contract.ts");
const { recoverVideoPromptJob } = await import("./video-prompt-recovery.ts");
const { prepareShotPromptRequest, parseShotPromptOutput, stripManagedVideoPrompt } = await import("../shots/prompt-writer.ts");

after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
upsertProfile({ id: "text-codex-local", label: "离线Codex", capability: "text", adapter: "codex-agent", config: {} });
process.env.VIDEO_PROMPT_RECOVERY_TEST_KEY = "fixture-not-a-real-key";
upsertProfile({ id: "text-deepseek", label: "离线DeepSeek", capability: "text", adapter: "deepseek-chat",
  secretRef: "VIDEO_PROMPT_RECOVERY_TEST_KEY", config: { model: "fixture" },
  transfer: { dataClasses: ["prompt"], payloadShape: "json-inline" }, features: {} });
const prompt = "【0-3秒｜靠近】她走到门前。\n【3-7秒｜打开】她推开门，回头看一眼。\n【7-10秒｜离开】她迈出门口，门保持打开。";
function fixture(mode: "codex" | "deepseek" = "codex") {
  run("UPDATE episode_pipelines SET status='paused' WHERE status='running'");
  const profileId = mode === "codex" ? "text-codex-local" : "text-deepseek";
  const drama = createDrama({ title: "视频文字恢复离线测试", enginePreferences: { automationMode: mode, "kernel.engine.pipeline.text": profileId } });
  const episode = createEpisode({ dramaId: drama.id, code: "E33", title: "回收" });
  const shot = createShot({ episodeId: episode.id, code: "SH002", title: "开门", durationMs: 10000,
    prompt: "她打开门后离开。", specJson: toJson({ camera: "固定机位", firstFrame: "门关着", lastFrame: "门打开" }) });
  const path = join(dir, `${shot.id}.png`); writeFileSync(path, "fixture only");
  const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", path, mime: "image/png", bytes: 12, sha256: shot.id });
  selectAsset(shot.id, image.id);
  startEpisodePipeline(episode.id, { resplitPolicy: "continue", automationMode: mode, textProfileId: profileId });
  run("UPDATE episode_pipelines SET stage='write-video-prompts',state_json='{}',active_job_id=NULL WHERE episode_id=?", episode.id);
  return { drama, episode, shot, profileId };
}
function completeWriter(id: string, text = prompt) {
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson({ prompt: text }) }), id);
}
function completeAudit(id: string, pass = true) {
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson({ status: pass ? "pass" : "fail", score: pass ? 100 : 30,
    issues: pass ? [] : ["修改动作"], feedback: pass ? "" : "保持机位修正开门动作",
    findings: pass ? [] : [{ ruleId: "STORY_STATE", applicability: "applicable", condition: "确认分镜要求门打开后离开",
      severity: "error", message: "修改动作", evidence: [{ sourceId: "artifact", location: "开门段",
        observation: "候选开门动作未落实确认的结果状态" }], expected: "先打开门再离开",
      repair: { action: "rewrite-prompt", instruction: "保持机位修正开门动作" } }] }) }), id);
}
function writers(shotId: string) {
  return all<{ id: string }>("SELECT id FROM jobs WHERE target_id=? AND json_extract(input_json,'$.options.taskRole')='video-prompt-writing'", shotId);
}
function auditId(parent: string) {
  return (getJobExecution(parent)?.job.output as any)?.meta?.videoPromptAudit?.jobId as string;
}
function checkpointTable(episodeId: string): string {
  return get("SELECT name FROM sqlite_master WHERE type='table' AND name='episode_shot_pipelines'")
    && get("SELECT id FROM episode_shot_pipelines WHERE episode_id=?", episodeId) ? "episode_shot_pipelines" : "episode_pipelines";
}
function expireBackoff(episodeId: string) {
  const row = get<{ state_json: string }>(`SELECT state_json FROM ${checkpointTable(episodeId)} WHERE episode_id=?`, episodeId)!;
  const state = JSON.parse(row.state_json);
  if (state.videoPromptTransportRetry) state.videoPromptTransportRetry.retryAt = "2000-01-01T00:00:00.000Z";
  for (const issue of Object.values(state.recoveryIssues ?? {}) as any[]) if (issue.nextCheckAt) issue.nextCheckAt = "2000-01-01T00:00:00.000Z";
  run(`UPDATE ${checkpointTable(episodeId)} SET state_json=? WHERE episode_id=?`, toJson(state), episodeId);
}
async function tick() { await tickEpisodePipelines("http://fixture.local"); await new Promise((resolve) => setTimeout(resolve, 40)); }
async function localFetch(input: string | URL | Request, init?: RequestInit) {
  const url = String(input); assert.match(url, /^http:\/\/fixture.local\/api\//u);
  assert.doesNotMatch(url, /\/generate/u, "测试绝不能创建付费图片/视频任务");
  return api.request(url.replace("/api/", "/"), init);
}

test("凤阙SH007真人长契约不再污染正文；历史系统残句剥离，冲突风格仍清理", () => {
  const f = fixture();
  const visual = "完全真人实拍古装电视剧质感。所有人物必须呈现为真实中国真人演员，真实人体比例、真实骨骼结构、真实皮肤纹理、毛孔、细小皱褶、毛发、湿发、眼球反光和自然微表情；禁止动漫脸、建模脸、游戏CG脸、塑料皮肤、瓷娃娃皮肤及过度磨皮。  摄影遵循真人影视剧摄影逻辑：真实摄影机透视、真实景深、真实焦点变化、真实曝光、真实运动模糊；以35mm、50mm、85mm等影视镜头语言组织远景、中景、近景和特写。人物运动具有真实重量和惯性。";
  assert.ok(visual.slice(0, 200).endsWith("人物运动具有"));
  updateDrama(f.drama.id, { productionContract: { ...f.drama.productionContract, visualLanguage: visual } });
  const legacy = prompt + "\n\n【本片视觉语言硬约束（优先级高于上文任何风格描述）】" + visual.slice(0, 200);
  for (const raw of [prompt, legacy, prompt.replace("她走到门前", "动漫风，她走到门前")]) {
    const result = parseShotPromptOutput(f.shot.id, "video", toJson({ prompt: raw }));
    assert.ok(result.ok, JSON.stringify(result)); if (!result.ok) continue;
    assert.doesNotMatch(result.result.prompt, /视觉语言硬约束|人物运动具有|湿发|35mm|动漫风/u);
    assert.match(result.result.prompt, /她走到门前/u);
  }
  assert.equal(stripManagedVideoPrompt(legacy), prompt);
  const prepared = prepareShotPromptRequest(f.shot.id, "video", { reviewFeedback: "先建立全景再切近景" });
  assert.ok(prepared.ok); if (prepared.ok) assert.match(prepared.request.prompt, /审核建议不得改变其起幅、机位或切换/u);
});

for (const mode of ["codex", "deepseek"] as const) test(`${mode}：POST已创建但响应断开、指针遗失、原审核中均只复用一个写作任务`, async () => {
  const f = fixture(mode), original = globalThis.fetch;
  let drop = true;
  globalThis.fetch = async (input, init) => {
    const response = await localFetch(input, init);
    if (init?.method === "POST" && drop) { drop = false; throw Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } }); }
    return response;
  };
  try {
    await tick();
    assert.equal(writers(f.shot.id).length, 1);
    assert.equal(getEpisodePipeline(f.episode.id)?.status, "running");
    const jobId = writers(f.shot.id)[0].id;
    assert.match(getEpisodePipeline(f.episode.id)!.message, /不重复付费生成/u);
    const state = JSON.parse(get<{ state_json: string }>(`SELECT state_json FROM ${checkpointTable(f.episode.id)} WHERE episode_id=?`, f.episode.id)!.state_json);
    assert.equal(state.videoPromptRepairs, undefined);
    assert.equal(Object.keys(state.skippedTasks ?? {}).length, 0);
    completeWriter(jobId); expireBackoff(f.episode.id); await tick();
    const audit = auditId(jobId); assert.ok(audit);
    assert.equal(getEpisodePipeline(f.episode.id)?.activeJobId, jobId);
    // 模拟旧catch遗失父任务，同时保留实际审核子任务。
    run(`UPDATE ${checkpointTable(f.episode.id)} SET active_job_id=NULL,state_json='{}' WHERE episode_id=?`, f.episode.id);
    await tick(); await tick();
    assert.equal(getEpisodePipeline(f.episode.id)?.activeJobId, jobId);
    assert.equal(auditId(jobId), audit);
    assert.equal(writers(f.shot.id).length, 1);
    // API的永久幂等也覆盖writer succeeded，并不只靠内存/activeTaskKey。
    const options = getJobExecution(jobId)!.request.options as any;
    const same = await (await api.request(`/shots/${f.shot.id}/write-prompt${mode === "codex" ? "/codex" : ""}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: toJson({ target: "video", profileId: f.profileId,
        videoModel: "Seedance 2.0 mini", videoProfileId: "video-jimeng-browser", pipelineTextReview: true, videoPromptWorkflowId: options.videoPromptWorkflowId }) })).json() as any;
    assert.equal(same.job.id, jobId);
    completeAudit(audit); await tick();
    assert.equal(videoPromptReadiness(getShot(f.shot.id)!).ready, true);
    assert.equal(writers(f.shot.id).length, 1);
  } finally { globalThis.fetch = original; run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id); }
});

for (const retryable of [true, false]) test(`视频独立审核保留显式错误分类并按原候选接回：${retryable}`, async () => {
  const f = fixture(), original = globalThis.fetch;
  globalThis.fetch = localFetch;
  try {
    await tick(); const writer = getEpisodePipeline(f.episode.id)!.activeJobId!;
    completeWriter(writer); await tick();
    const error = { code: retryable ? "PROVIDER_TRANSIENT_CUSTOM" : "CODEX_TIMEOUT", message: "明确审核故障", retryable };
    const attempts = retryable ? 3 : 1;
    for (let i = 0; i < attempts; i++) {
      const id = auditId(writer); assert.ok(id);
      run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson(error), id);
      await tick();
    }
    const stopped = getEpisodePipeline(f.episode.id)!;
    assert.equal(stopped.status, retryable ? "running" : "attention");
    assert.equal(stopped.activeJobId, writer); assert.equal(writers(f.shot.id).length, 1);
    const lastAudit = auditId(writer);
    const row = get<{ state_json: string }>(`SELECT state_json FROM ${checkpointTable(f.episode.id)} WHERE episode_id=?`, f.episode.id)!;
    const state = JSON.parse(row.state_json);
    if (retryable) {
      const issue = state.recoveryIssues[state.activeRecoveryKey];
      assert.equal(issue.code, error.code); assert.equal(issue.retryable, true);
      assert.equal(issue.attempts.content, 0); assert.equal(issue.attempts.paid, 0);
      await tick(); assert.equal(auditId(writer), lastAudit, "冷却期间不立即创建新审核");
      expireBackoff(f.episode.id); await tick();
      assert.notEqual(auditId(writer), lastAudit, "冷却后实际派发原候选的新审核，不只反复读取失败回执");
      completeAudit(auditId(writer)); await tick();
      assert.equal(videoPromptReadiness(getShot(f.shot.id)!).ready, true);
      assert.equal(writers(f.shot.id).length, 1);
    } else {
      assert.equal(stopped.error?.code, error.code);
      expireBackoff(f.episode.id); await tick();
      assert.equal(auditId(writer), lastAudit);
      assert.equal(getEpisodePipeline(f.episode.id)?.status, "attention");
      assert.notEqual(JSON.parse(getShot(f.shot.id)!.specJson || "{}").autoReview?.video?.status, "pass");
      assert.equal((getJobExecution(writer)!.job.output as any).meta.videoPromptAudit.review.retryable, false);
      assert.equal(all("SELECT id FROM jobs WHERE target_id=? AND capability='video'", f.shot.id).length, 0);
    }
  } finally { globalThis.fetch = original; run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id); }
});

test("旧视频文字传输冷却只读兼容，到期后的故障转入统一恢复而不再累加旧停点", async () => {
  const f = fixture(), original = globalThis.fetch;
  const legacy = { attempts: 7, retryAt: new Date(Date.now() + 600_000).toISOString(), code: "HTTP_503", message: "旧传输状态" };
  let calls = 0;
  try {
    globalThis.fetch = localFetch;
    await tick(); // Establish the real scoped checkpoint before loading its legacy state.
    const table = checkpointTable(f.episode.id);
    const prior = JSON.parse(get<{ state_json: string }>(`SELECT state_json FROM ${table} WHERE episode_id=?`, f.episode.id)!.state_json);
    run(`UPDATE ${table} SET state_json=? WHERE episode_id=?`, toJson({ ...prior, videoPromptTransportRetry: legacy }), f.episode.id);
    globalThis.fetch = async () => { calls++; throw new TypeError("fetch failed"); };
    await tick(); assert.equal(calls, 0);
    expireBackoff(f.episode.id); await tick();
    assert.equal(calls, 1); assert.equal(getEpisodePipeline(f.episode.id)?.status, "running");
    const state = JSON.parse(get<{ state_json: string }>(`SELECT state_json FROM ${checkpointTable(f.episode.id)} WHERE episode_id=?`, f.episode.id)!.state_json);
    assert.equal(state.videoPromptTransportRetry?.attempts, 7, "旧预算只读，不创建第八次人工停点");
    assert.equal(state.recoveryIssues[state.activeRecoveryKey].attempts.technical, 1);
    assert.equal(writers(f.shot.id).length, 1, "原写作任务保留，不新建");
  } finally { globalThis.fetch = original; run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id); }
});

test("审核等待的连续连接错误保持原父子ID，退避耗尽也不跳过/重写，记录具体故障步骤", async () => {
  const f = fixture(), original = globalThis.fetch;
  let fail = false;
  globalThis.fetch = async (input, init) => {
    if (fail) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    return localFetch(input, init);
  };
  try {
    await tick(); const writer = getEpisodePipeline(f.episode.id)!.activeJobId!;
    completeWriter(writer); await tick(); const audit = auditId(writer);
    fail = true;
    for (let i = 0; i < 8; i++) { expireBackoff(f.episode.id); await tick(); }
    const stopped = getEpisodePipeline(f.episode.id)!;
    assert.equal(stopped.status, "running"); assert.equal(stopped.activeJobId, writer);
    assert.equal(stopped.skippedTasks.length, 0); assert.equal(writers(f.shot.id).length, 1);
    assert.equal(auditId(writer), audit);
    assert.match(stopped.message, /POST.*write-prompt.*ECONNRESET/u);
    const state = JSON.parse(get<{ state_json: string }>(`SELECT state_json FROM ${checkpointTable(f.episode.id)} WHERE episode_id=?`, f.episode.id)!.state_json);
    assert.equal(state.recoveryIssues[state.activeRecoveryKey].status, "waiting_provider");
    assert.equal(state.recoveryIssues[state.activeRecoveryKey].attempts.paid, 0);
  } finally { globalThis.fetch = original; run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id); }
});

test("审核通过后PATCH响应丢失只补保存；清理E33旧跳过而保留其它未解决镜头", async () => {
  const f = fixture(), original = globalThis.fetch;
  let dropSave = true;
  globalThis.fetch = async (input, init) => {
    const response = await localFetch(input, init);
    if (init?.method === "PATCH" && dropSave) { dropSave = false; throw new TypeError("fetch failed"); }
    return response;
  };
  try {
    await tick(); const writer = getEpisodePipeline(f.episode.id)!.activeJobId!;
    completeWriter(writer); await tick(); const audit = auditId(writer); completeAudit(audit);
    await tick();
    assert.equal(getEpisodePipeline(f.episode.id)?.activeJobId, writer);
    assert.equal(videoPromptReadiness(getShot(f.shot.id)!).ready, true);
    const row = get<{ state_json: string }>(`SELECT state_json FROM ${checkpointTable(f.episode.id)} WHERE episode_id=?`, f.episode.id)!;
    const state = JSON.parse(row.state_json);
    state.skippedTasks = { [f.shot.id]: { targetId: f.shot.id, label: "SH002", stage: "write-video-prompts", code: "PIPELINE_ERROR", message: "fetch failed" },
      other: { targetId: "other", label: "另一镜", stage: "generate-keyframes", code: "QUALITY_FAILED" } };
    state.retryAttempts = { old: { stage: "write-video-prompts", targetId: f.shot.id }, other: { stage: "generate-keyframes", targetId: "other" } };
    state.partialCompletion = true;
    run(`UPDATE ${checkpointTable(f.episode.id)} SET state_json=? WHERE episode_id=?`, toJson(state), f.episode.id);
    expireBackoff(f.episode.id); await tick();
    assert.equal(writers(f.shot.id).length, 1); assert.equal(auditId(writer), audit);
    assert.equal(getEpisodePipeline(f.episode.id)?.activeJobId, null);
    const cleaned = JSON.parse(get<{ state_json: string }>(`SELECT state_json FROM ${checkpointTable(f.episode.id)} WHERE episode_id=?`, f.episode.id)!.state_json);
    assert.equal(cleaned.skippedTasks[f.shot.id], undefined); assert.equal(cleaned.retryAttempts.old, undefined);
    assert.ok(cleaned.skippedTasks.other); assert.ok(cleaned.retryAttempts.other); assert.equal(cleaned.partialCompletion, true);
    delete cleaned.skippedTasks.other; delete cleaned.retryAttempts.other;
    cleaned.skippedTasks[f.shot.id] = state.skippedTasks[f.shot.id];
    run(`UPDATE ${checkpointTable(f.episode.id)} SET state_json=? WHERE episode_id=?`, toJson(cleaned), f.episode.id);
    await tick();
    assert.equal(getEpisodePipeline(f.episode.id)?.partialCompletion, false);
    // 真实生产E33已停在另一镜人工驳回：清理SH002误跳过不能复活整集。
    cleaned.skippedTasks = { [f.shot.id]: state.skippedTasks[f.shot.id] }; cleaned.retryAttempts = {};
    cleaned.partialCompletion = true;
    run("UPDATE episode_pipelines SET status='attention',stage='generate-videos',state_json=?,error_json=? WHERE episode_id=?",
      toJson(cleaned), toJson({ code: "JIMENG_SUBMITTED_RESULT_UNRESOLVED", message: "另一镜视频已被人工驳回" }), f.episode.id);
    const count = writers(f.shot.id).length; await tick();
    assert.equal(getEpisodePipeline(f.episode.id)?.partialCompletion, false);
    assert.equal(getEpisodePipeline(f.episode.id)?.status, "attention");
    assert.equal(getEpisodePipeline(f.episode.id)?.error?.code, "JIMENG_SUBMITTED_RESULT_UNRESOLVED");
    assert.equal(writers(f.shot.id).length, count);
  } finally { globalThis.fetch = original; run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id); }
});

test("旧失败审核因正文边界升级重审同一候选，不再制造内容改写；确认机位优先", async () => {
  const f = fixture();
  const response = await (await api.request(`/shots/${f.shot.id}/write-prompt/codex`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: toJson({ target: "video", profileId: f.profileId }) })).json() as any;
  completeWriter(response.job.id);
  const execution = getJobExecution(response.job.id)!;
  run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ ...execution.job.output, meta: { videoPromptAudit: {
    version: 2, key: "old-style", attempt: 0, round: 0, prompt, profileId: f.profileId,
    review: { status: "fail", score: 76, issues: ["人物运动具有残句"], feedback: "删除风格段" },
  } } }), response.job.id);
  const result = await (await api.request(`/shots/${f.shot.id}/write-prompt/codex/${response.job.id}`, { method: "POST" })).json() as any;
  assert.equal(result.status, "queued"); assert.equal(result.job.id, response.job.id);
  assert.match(getJobExecution(result.auditJob.id)!.request.prompt, /feedback也必须遵守原起幅、机位和切换/u);
  completeAudit(result.auditJob.id);
  const passed = await (await api.request(`/shots/${f.shot.id}/write-prompt/codex/${response.job.id}`, { method: "POST" })).json() as any;
  assert.equal(passed.status, "succeeded"); assert.equal(writers(f.shot.id).length, 1);
});

test("发布前遗失指针的流水线接回同源候选；人工写作、别的运行版本不混用", async () => {
  const f = fixture(), original = globalThis.fetch; globalThis.fetch = localFetch;
  try {
    await tick(); const writer = getEpisodePipeline(f.episode.id)!.activeJobId!;
    const execution = getJobExecution(writer)!;
    const options = { ...execution.request.options }; delete options.videoPromptWorkflowId;
    delete options.videoPromptReviewFeedback; delete options.idempotencyKey;
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson({ ...execution.request, options }), writer);
    completeWriter(writer);
    run(`UPDATE ${checkpointTable(f.episode.id)} SET active_job_id=NULL,state_json='{}' WHERE episode_id=?`, f.episode.id);
    await tick(); assert.equal(getEpisodePipeline(f.episode.id)?.activeJobId, writer);
    assert.equal(writers(f.shot.id).length, 1); assert.ok(auditId(writer));
    const parent = getJobExecution(writer)!;
    const base = { shotId: f.shot.id, profileId: f.profileId, workflowId: "unrelated-run",
      sourceSignature: String(parent.request.options!.videoSourceSignature), manifest: String(parent.request.options!.videoReferenceManifest),
      model: "Seedance 2.0 mini", feedback: "", notBefore: "2000-01-01" };
    assert.equal(recoverVideoPromptJob(base), writer);
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson({ ...parent.request, options: { ...options, videoFeedbackAudit: true } }), writer);
    assert.equal(recoverVideoPromptJob(base), undefined);
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson({ ...parent.request, options: { ...options, videoPromptWorkflowId: "different-run" } }), writer);
    assert.equal(recoverVideoPromptJob(base), undefined);
  } finally { globalThis.fetch = original; run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id); }
});

test("真实内容失败才新建下一轮；原任务取消不自动复活，旧版本不覆盖新参考依据", async () => {
  const f = fixture(), original = globalThis.fetch; globalThis.fetch = localFetch;
  try {
    await tick(); const writer = getEpisodePipeline(f.episode.id)!.activeJobId!;
    completeWriter(writer); await tick(); completeAudit(auditId(writer), false); await tick(); await tick();
    assert.equal(writers(f.shot.id).length, 2);
    const second = getEpisodePipeline(f.episode.id)!.activeJobId!;
    assert.notEqual(second, writer);
    run("UPDATE jobs SET status='cancelled' WHERE id=?", second);
    await tick();
    assert.equal(getEpisodePipeline(f.episode.id)?.status, "attention"); assert.equal(writers(f.shot.id).length, 2);
    const prepared = prepareShotPromptRequest(f.shot.id, "video", { videoModel: "Seedance 2.0 mini" }); assert.ok(prepared.ok);
    if (!prepared.ok) return;
    const op = getJobExecution(writer)!.request.options as any;
    updateShot(f.shot.id, { prompt: "确认改为留在门内" });
    const current = prepareShotPromptRequest(f.shot.id, "video", { videoModel: "Seedance 2.0 mini" }); assert.ok(current.ok); if (!current.ok) return;
    assert.notEqual(current.request.videoSourceSignature, prepared.request.videoSourceSignature);
    assert.equal(recoverVideoPromptJob({ shotId: f.shot.id, profileId: f.profileId, workflowId: op.videoPromptWorkflowId,
      sourceSignature: current.request.videoSourceSignature, manifest: current.request.videoReferenceManifest,
      model: "Seedance 2.0 mini", feedback: "", notBefore: "2000-01-01" }), undefined);
  } finally { globalThis.fetch = original; run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id); }
});
