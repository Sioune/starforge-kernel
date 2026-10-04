import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-cancelled-prompt-resume-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, all, get, run, toJson, newId } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { api } = await import("../api.ts");
const { startEpisodePipeline, cancelEpisodePipeline, resumeEpisodePipeline, resumeEpisodeShotPipeline,
  getEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("./episode-pipeline.ts");
const { createJob, getJobExecution } = await import("../engine/runner.ts");
const { withJobBusinessOwner } = await import("../engine/job-business-owner.ts");
const { prepareShotPromptRequest } = await import("../shots/prompt-writer.ts");

const originalFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail("Explicit resume itself must not submit work");
afterEach(() => { run("UPDATE episode_pipelines SET status='paused'"); globalThis.fetch = async () => assert.fail("No provider calls"); });
after(() => { globalThis.fetch = originalFetch; db.close(); rmSync(dir, { recursive: true, force: true }); });

type Row = { id: string; status: string; stage: string; run_id: string; active_job_id: string | null;
  state_json: string; updated_at: string; error_json: string | null };
function rows(table: string) { return all(`SELECT * FROM ${table} ORDER BY id`); }
function fixture(target: "keyframe" | "video" = "keyframe") {
  const drama = createDrama({ title: "凤阙 E07 取消文字续跑" });
  const ep = createEpisode({ dramaId: drama.id, code: "E07", title: "原运行" });
  const shot = createShot({ episodeId: ep.id, code: "SH001", title: "旧纸异笔", durationMs: 10000,
    prompt: "空房间的门被风吹开。", specJson: toJson({ firstFrame: "门关着", lastFrame: "门打开", camera: "固定机位" }) });
  const p = startEpisodePipeline(ep.id, { resplitPolicy: "continue", executionMode: "end-to-end", autoReviewEnabled: false })!;
  const stage = target === "keyframe" ? "write-keyframe-prompts" : "write-video-prompts";
  run("UPDATE episode_pipelines SET stage=?,state_json=? WHERE id=?", stage, toJson({ shotSchedulerVersion: 1 }), p.id);
  getEpisodePipeline(ep.id, true);
  const nodeId = newId("spipe");
  const budget = { original: { attempts: 2 } };
  run(`INSERT INTO episode_shot_pipelines
    (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,progress,message,created_at,updated_at)
    VALUES(?,?,?,?,?,'running',?,?,?,0.36,'Original checkpoint','2026-10-04','2026-10-04')`,
    nodeId, p.id, shot.id, ep.id, p.runId, stage, toJson(p.config), toJson({ retryAttempts: budget }));
  if (target === "video") {
    const path = join(dir, `${shot.id}.png`); writeFileSync(path, "fixture image");
    const a = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path, bytes: 13, sha256: shot.id });
    selectAsset(shot.id, a.id);
  }
  const prepared = prepareShotPromptRequest(shot.id, target, { videoModel: p.config.jimengModel, videoProfileId: p.config.videoProfileId });
  assert.ok(prepared.ok, JSON.stringify(prepared));
  const req = prepared.request;
  const result = withJobBusinessOwner({ pipelineId: p.id, runId: p.runId, shotNodeId: nodeId }, () => createJob({
    capability: "text", targetType: "shot", targetId: shot.id, profileId: p.config.textProfileId,
    request: { prompt: req.prompt, options: { taskRole: `${target}-prompt-writing`, promptTarget: target,
      videoFeedbackAudit: false, videoPromptWorkflowId: "old-workflow", videoSourceSignature: req.videoSourceSignature,
      videoReferenceManifest: req.videoReferenceManifest, videoPromptModel: req.videoModel } },
  }));
  assert.ok(result.ok, JSON.stringify(result));
  run("UPDATE episode_shot_pipelines SET active_job_id=?,state_json=? WHERE id=?", result.job.id, toJson({
    retryAttempts: budget, activeAction: `${target}-prompt`, activeTargetId: shot.id,
    ...(target === "video" ? { videoPromptWorkflows: { [shot.id]: { id: "old-workflow", jobId: result.job.id, phase: "writing" } } } : {}),
  }), nodeId);
  return { drama, ep, shot, p, nodeId, jobId: result.job.id, target, stage, budget };
}
function node(f: ReturnType<typeof fixture>) { return get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.nodeId)!; }
function attention(f: ReturnType<typeof fixture>) {
  run("UPDATE episode_pipelines SET status='attention' WHERE id=?", f.p.id);
  run("UPDATE jobs SET status='cancelled',finished_at='2026-10-04T18:38:02.209Z' WHERE id=?", f.jobId);
  run("UPDATE episode_shot_pipelines SET status='attention',error_json=? WHERE id=?", toJson({ code: "CODEX_JOB_CANCELLED", message: "原取消" }), f.nodeId);
}
function single(f: ReturnType<typeof fixture>) {
  const r = node(f);
  return resumeEpisodeShotPipeline(f.ep.id, f.shot.id, { runId: f.p.runId, checkpointId: r.id, checkpointUpdatedAt: r.updated_at });
}
async function tick() {
  await tickEpisodePipelines("http://fixture.local");
  for (let n = 0; n < 300 && getPipelineExecutionSnapshot().lanes.some(l => l.active); n++) await new Promise(r => setTimeout(r, 5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every(l => !l.active));
}
async function localFetch(input: string | URL | Request, init?: RequestInit) {
  const url = String(input); assert.match(url, /^http:\/\/fixture.local\/api\//);
  assert.doesNotMatch(url, /\/generate/);
  return api.request(url.replace("/api/", "/"), init);
}

for (const target of ["keyframe", "video"] as const) for (const mode of ["episode", "shot"] as const)
test(`${target}: ${mode} explicit resume detaches only the never-started owned text; normal tick creates one new writer`, async () => {
  const f = fixture(target); attention(f);
  const jobs = rows("jobs"), assets = rows("assets");
  if (mode === "shot") single(f); else resumeEpisodePipeline(f.ep.id);
  assert.equal(node(f).active_job_id, null);
  assert.deepEqual(rows("jobs"), jobs); assert.deepEqual(rows("assets"), assets);
  const state = JSON.parse(node(f).state_json);
  assert.equal(state.cancelledPromptResumes[f.shot.id].jobId, f.jobId);
  assert.deepEqual(state.retryAttempts, f.budget);
  const accepted = node(f); resumeEpisodePipeline(f.ep.id); assert.deepEqual(node(f), accepted);
  globalThis.fetch = localFetch;
  await tick(); const writer = node(f).active_job_id;
  assert.ok(writer); assert.notEqual(writer, f.jobId);
  assert.equal(getJobExecution(f.jobId)!.job.status, "cancelled");
  await tick(); assert.equal(node(f).active_job_id, writer);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 2);
});

test("cancel whole episode then explicitly restart: first resume handles cancelled prompt without an extra attention cycle", () => {
  const f = fixture(); cancelEpisodePipeline(f.ep.id);
  assert.equal(node(f).status, "cancelled"); const jobs = rows("jobs");
  resumeEpisodePipeline(f.ep.id);
  assert.equal(node(f).status, "running"); assert.equal(node(f).active_job_id, null);
  assert.deepEqual(rows("jobs"), jobs); assert.deepEqual(JSON.parse(node(f).state_json).retryAttempts, f.budget);
});

test("E07 old explicit-resume marker is accepted again at the exact attention checkpoint", () => {
  const f = fixture(); attention(f);
  const state = JSON.parse(node(f).state_json);
  state.episodeCancellationResume = { runId: f.p.runId, cancelledAt: "2026-10-04T18:38:02.211Z", resumedAt: "2026-10-04T18:39:00.271Z" };
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(state), f.nodeId);
  single(f); assert.equal(node(f).active_job_id, null);
  assert.deepEqual(JSON.parse(node(f).state_json).episodeCancellationResume, state.episodeCancellationResume);
});

for (const change of ["started", "attempted", "remote", "output", "image", "foreign-owner", "old-run", "wrong-shot", "wrong-role", "missing-finished"])
test(`explicit resume must preserve unsafe or unrelated cancelled receipt: ${change}`, () => {
  const f = fixture(); attention(f);
  const job = getJobExecution(f.jobId)!;
  if (change === "started") run("UPDATE jobs SET started_at='2026-10-04' WHERE id=?", f.jobId);
  if (change === "attempted") run("UPDATE jobs SET attempt=1 WHERE id=?", f.jobId);
  if (change === "remote") run("UPDATE jobs SET remote_task_id='original-paid-id' WHERE id=?", f.jobId);
  if (change === "output") run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ kind: "text", text: "original result" }), f.jobId);
  if (change === "image") run("UPDATE jobs SET capability='image' WHERE id=?", f.jobId);
  if (change === "wrong-shot") run("UPDATE jobs SET target_id='another-shot' WHERE id=?", f.jobId);
  if (change === "missing-finished") run("UPDATE jobs SET finished_at=NULL WHERE id=?", f.jobId);
  if (["foreign-owner", "old-run", "wrong-role"].includes(change)) {
    const options = { ...job.request.options } as any;
    if (change === "foreign-owner") options.pipelineOwner = { ...options.pipelineOwner, shotNodeId: "other-node" };
    if (change === "old-run") options.pipelineOwner = { ...options.pipelineOwner, runId: "old-run" };
    if (change === "wrong-role") options.taskRole = "asset-analysis";
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson({ ...job.request, options }), f.jobId);
  }
  const jobs = rows("jobs"); single(f);
  assert.equal(node(f).active_job_id, f.jobId); assert.equal(JSON.parse(node(f).state_json).cancelledPromptResumes, undefined);
  assert.deepEqual(rows("jobs"), jobs);
});

test("polling and background alone keep cancellation; precise resume does not revive another cancelled shot", async () => {
  const f = fixture(); attention(f);
  // Let the actual stage record its attention signature, rather than fabricating
  // an input-change wakeup by leaving the signature absent in the fixture.
  run("UPDATE episode_pipelines SET status='running' WHERE id=?", f.p.id);
  run("UPDATE episode_shot_pipelines SET status='running' WHERE id=?", f.nodeId);
  globalThis.fetch = localFetch; await tick();
  assert.equal(node(f).status, "attention");
  const other = fixture(); cancelEpisodePipeline(other.ep.id);
  const before = node(other), jobs = rows("jobs");
  for (const method of ["GET", "POST"]) {
    const result = await (await api.request(`/shots/${f.shot.id}/write-prompt/codex/${f.jobId}`, { method })).json() as any;
    assert.equal(result.status, "cancelled");
  }
  await tick(); assert.deepEqual(rows("jobs"), jobs); assert.equal(node(f).active_job_id, f.jobId);
  single(f); assert.deepEqual(node(other), before); assert.deepEqual(rows("jobs"), jobs);
});

test("resumed keyframe response loss after completion reuses its new writer and retains cancelled original", async () => {
  const f = fixture(); attention(f); single(f);
  globalThis.fetch = localFetch; await tick();
  const writer = node(f).active_job_id!;
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: "completed original new writer" }), writer);
  // Emulate losing the POST response while retaining its accepted resume state.
  run("UPDATE episode_shot_pipelines SET active_job_id=NULL WHERE id=?", f.nodeId);
  await tick(); assert.equal(node(f).active_job_id, writer);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 2);
});

test("cancellation racing the resumed POST keeps its new writer cancelled and does not continue", async () => {
  const f = fixture(); attention(f); single(f);
  let cancelled = false;
  globalThis.fetch = async (input, init) => {
    const response = await localFetch(input, init);
    if (!cancelled && String(input).endsWith('/write-prompt/codex')) {
      cancelled = true; cancelEpisodePipeline(f.ep.id);
    }
    return response;
  };
  await tick(); await tick();
  assert.equal(node(f).status, 'cancelled');
  const jobs = all<{ status: string }>('SELECT status FROM jobs WHERE target_id=?', f.shot.id);
  assert.equal(jobs.length, 2); assert.ok(jobs.every(j => j.status === 'cancelled'));
});
