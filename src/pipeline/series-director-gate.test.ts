import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-series-director-gate-"));
process.env.KERNEL_DATA_DIR = directory;

const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset, selectedAssets } = await import("../domain.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { createJob } = await import("../engine/runner.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { createAssemblyFromEpisode, getAssembly } = await import("../assembly/assembly.ts");
const { setDirectorMode, saveSeriesBrief, getSeriesCard } = await import("../narrative/series-director.ts");
const { directorGate } = await import("../narrative/director-readiness.ts");
const { saveEpisodeCausalityPlan } = await import("../narrative/story-causality.ts");
const {
  getPipelineExecutionSnapshot, pauseEpisodePipeline,
  resumeEpisodePipeline, startEpisodePipeline, tickEpisodePipelines,
} = await import("./episode-pipeline.ts");

const SCRIPT = "她推开门，看到桌上的信。";
const fixtureVideo = join(directory, "fixture.mp4");
const originalFetch = globalThis.fetch;

before(async () => {
  await captureObservedProcess(FFMPEG_EXECUTABLE, [
    "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=120x160:r=12:d=2",
    "-c:v", "libx264", "-an", fixtureVideo,
  ], { timeoutMs: 30_000 });
});

async function settle() {
  const deadline = Date.now() + 20_000;
  while (getPipelineExecutionSnapshot().lanes.some((lane) => lane.active) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every((lane) => !lane.active), "pipeline lanes must settle");
}

async function step() {
  await tickEpisodePipelines("http://fixture.invalid");
  await settle();
}

afterEach(async () => {
  globalThis.fetch = originalFetch;
  run("UPDATE episode_pipelines SET status='paused' WHERE status='running'");
  run("UPDATE episode_shot_pipelines SET status='paused' WHERE status='running'");
  await step();
});

after(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

function saveBrief(episodeId: string) {
  const card = getSeriesCard(episodeId);
  saveSeriesBrief(episodeId, {
    goal: "让观众看清她发现信后的选择",
    opening: "她推门走进房间",
    turningPoint: "她看到桌上的信",
    ending: "她停在桌前",
    hook: "信是谁留下的",
    carryover: "",
    intentionalBreak: "",
  }, card.revision);
}

function confirmCausality(episodeId: string, shotCode: string, endSec = 1.5) {
  saveEpisodeCausalityPlan(episodeId, {
    version: 1,
    derived: false,
    needsReview: false,
    warnings: [],
    scenes: [{
      id: "scene-1", order: 1, title: "发现信", summary: "她推门看到桌上的信",
      sourceQuote: SCRIPT, shotCodes: [shotCode],
    }],
    nodes: [{
      id: "fact-1", kind: "fact", sceneId: "scene-1", summary: "她推门看到桌上的信",
      sourceQuote: SCRIPT,
      cues: [{ shotCode, startSec: 0, endSec, evidence: "她推开门，看见桌上的信。" }],
      prerequisites: [], intentionalSuspense: false, suspenseReason: "", expectsReaction: false,
    }],
  }, { confirm: true });
}

function writeImage(dramaId: string, shotId: string) {
  const path = join(directory, `${shotId}.png`);
  writeFileSync(path, "keyframe");
  const asset = createShotAsset({
    dramaId, shotId, kind: "image", mime: "image/png", path, bytes: 8, sha256: `image-${shotId}`,
  });
  assert.equal(selectAsset(shotId, asset.id), true);
  return asset;
}

function attemptTotal(stateJson: string | null): number {
  const retries = (JSON.parse(stateJson ?? "{}") as {
    retryAttempts?: Record<string, { attempts?: number }>;
  }).retryAttempts ?? {};
  return Object.values(retries).reduce((sum, item) => sum + (item.attempts ?? 0), 0);
}

test("strict 导演台在新视频提交前阻断且不扣重试，修复因果后可手动续跑派发一次", async () => {
  const drama = createDrama({ title: "严格导演门禁", enginePreferences: { automationMode: "deepseek" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "门禁测试", sourceScript: SCRIPT });
  const shot = createShot({
    episodeId: episode.id, code: "SH001", title: "发现信", durationMs: 10_000,
    prompt: "她推门看到信", videoPrompt: "固定机位，她推开门看到桌上的信。",
  });
  writeImage(drama.id, shot.id);
  saveBrief(episode.id);
  assert.equal(setDirectorMode(drama.id, "strict"), "strict");
  assert.equal(directorGate(episode.id, "video").blocked, true);
  startEpisodePipeline(episode.id, {
    executionMode: "end-to-end", runScope: "production", autoReviewEnabled: false,
    videoProfileId: "video-local", includeRecap: false, includePreview: false,
    includeBgm: false, includeCharacterLabels: false,
  });
  run("UPDATE episode_pipelines SET status='running',stage='generate-videos',active_job_id=NULL WHERE episode_id=?", episode.id);

  let submissions = 0;
  let jobId = "";
  globalThis.fetch = async (url, init) => {
    assert.equal(init?.method, "POST", `unexpected request ${String(url)}`);
    submissions += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string; idempotencyKey?: string };
    const made = createJob({
      capability: "video", targetType: "shot", targetId: shot.id, profileId: "video-local",
      request: { prompt: body.prompt ?? shot.videoPrompt },
      ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey } : {}),
    });
    assert(made.ok);
    jobId = made.job.id;
    return Response.json({ ok: true, job: { id: jobId } });
  };

  await step();
  assert.equal(submissions, 0);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='video'")?.n, 0);
  const blockedParent = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const blockedChild = get<any>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", shot.id)!;
  assert.equal(blockedParent.status, "attention");
  assert.equal(JSON.parse(blockedParent.error_json).code, "DIRECTOR_REVIEW_REQUIRED");
  assert.match(blockedParent.message, /导演台严格模式阻止/u);
  assert.match(blockedParent.message, /项目首页「全剧导演台」复核/u);
  assert.equal(JSON.parse(blockedChild.error_json).code, "DIRECTOR_REVIEW_REQUIRED");
  assert.equal(attemptTotal(blockedParent.state_json), 0);
  assert.equal(attemptTotal(blockedChild.state_json), 0);

  confirmCausality(episode.id, shot.code);
  assert.equal(directorGate(episode.id, "video").blocked, false);
  resumeEpisodePipeline(episode.id);
  await step();
  assert.equal(submissions, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='video' AND target_id=?", shot.id)?.n, 1);
  const resumedChild = get<any>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", shot.id)!;
  assert.equal(resumedChild.status, "running");
  assert.equal(resumedChild.active_job_id, jobId);
  assert.equal(attemptTotal(resumedChild.state_json), 0);
});

test("advisory 默认模式保持原行为，即使导演检查有硬性问题也照常提交视频", async () => {
  const drama = createDrama({ title: "默认顾问模式", enginePreferences: { automationMode: "deepseek" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "顾问测试", sourceScript: SCRIPT });
  const shot = createShot({
    episodeId: episode.id, code: "SH001", title: "发现信", durationMs: 10_000,
    prompt: "她推门看到信", videoPrompt: "固定机位，她推开门看到桌上的信。",
  });
  writeImage(drama.id, shot.id);
  const gate = directorGate(episode.id, "video");
  assert.equal(gate.mode, "advisory");
  assert.equal(gate.blocked, false);
  assert.ok(gate.issues.some((issue) => issue.stage === "story" && issue.severity === "error"));
  startEpisodePipeline(episode.id, {
    executionMode: "end-to-end", runScope: "production", autoReviewEnabled: false,
    videoProfileId: "video-local", includeRecap: false, includePreview: false,
    includeBgm: false, includeCharacterLabels: false,
  });
  run("UPDATE episode_pipelines SET status='running',stage='generate-videos',active_job_id=NULL WHERE episode_id=?", episode.id);

  let submissions = 0;
  let jobId = "";
  globalThis.fetch = async () => {
    submissions += 1;
    const made = createJob({
      capability: "video", targetType: "shot", targetId: shot.id, profileId: "video-local",
      request: { prompt: shot.videoPrompt },
    });
    assert(made.ok);
    jobId = made.job.id;
    return Response.json({ ok: true, job: { id: jobId } });
  };
  await step();
  assert.equal(submissions, 1);
  const child = get<any>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", shot.id)!;
  assert.equal(child.status, "running");
  assert.equal(child.active_job_id, jobId);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='video' AND target_id=?", shot.id)?.n, 1);
});

test("strict 下其他并行分镜缺少关键帧只保留提醒，不阻止当前镜独立提交", async () => {
  const drama = createDrama({ title: "并行分镜不死锁", enginePreferences: { automationMode: "deepseek" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "并行测试", sourceScript: SCRIPT });
  const ready = createShot({
    episodeId: episode.id, code: "SH001", title: "发现信", ord: 1, durationMs: 10_000,
    prompt: "她推门看到信", videoPrompt: "固定机位，她推开门看到桌上的信。",
  });
  const missing = createShot({
    episodeId: episode.id, code: "SH002", title: "尚未出图", ord: 2, durationMs: 10_000,
    prompt: "她拿起信", videoPrompt: "固定机位，她拿起桌上的信。",
  });
  writeImage(drama.id, ready.id);
  confirmCausality(episode.id, ready.code);
  saveBrief(episode.id);
  setDirectorMode(drama.id, "strict");
  const gate = directorGate(episode.id, "video");
  assert.equal(gate.blocked, true);
  assert.ok(gate.issues.some((issue) => issue.severity === "error" && issue.shotCode === missing.code));
  assert.ok(!gate.issues.some((issue) => issue.severity === "error" && issue.shotCode === ready.code));

  startEpisodePipeline(episode.id, {
    executionMode: "end-to-end", runScope: "production", autoReviewEnabled: false,
    videoProfileId: "video-local", includeRecap: false, includePreview: false,
    includeBgm: false, includeCharacterLabels: false,
  });
  const parent = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const now = new Date().toISOString();
  run(`INSERT INTO episode_shot_pipelines
    (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,
     progress,message,error_json,created_at,updated_at,started_at,finished_at)
    VALUES (?,?,?,?,?,'running','generate-videos',?,'{}',NULL,.82,'',NULL,?,?,?,NULL)`,
    `gate_${ready.id}`, parent.id, ready.id, episode.id, parent.run_id, parent.config_json, now, now, now);
  run(`INSERT INTO episode_shot_pipelines
    (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,
     progress,message,error_json,created_at,updated_at,started_at,finished_at)
    VALUES (?,?,?,?,?,'paused','generate-videos',?,'{}',NULL,.82,'等待其他镜',NULL,?,?,?,NULL)`,
    `gate_${missing.id}`, parent.id, missing.id, episode.id, parent.run_id, parent.config_json, now, now, now);
  run("UPDATE episode_pipelines SET status='running',stage='generate-videos',active_job_id=NULL,state_json=? WHERE id=?",
    toJson({ shotSchedulerVersion: 1 }), parent.id);

  let submissions = 0;
  let jobId = "";
  globalThis.fetch = async () => {
    submissions += 1;
    const made = createJob({
      capability: "video", targetType: "shot", targetId: ready.id, profileId: "video-local",
      request: { prompt: ready.videoPrompt },
    });
    assert(made.ok);
    jobId = made.job.id;
    return Response.json({ ok: true, job: { id: jobId } });
  };
  await step();
  assert.equal(submissions, 1);
  const child = get<any>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", ready.id)!;
  assert.equal(child.status, "running");
  assert.equal(child.active_job_id, jobId);
  assert.equal(selectedAssets(ready.id, "video"), undefined);
});

test("strict 导演台在自动母版派发前阻断，修复后可续且不重复派单", async () => {
  const drama = createDrama({ title: "母版派发门禁", enginePreferences: { automationMode: "codex" } });
  const jobsBefore = get<{ n: number }>("SELECT COUNT(*) n FROM jobs")?.n;
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "母版测试", sourceScript: SCRIPT });
  const shot = createShot({
    episodeId: episode.id, code: "SH001", title: "发现信", durationMs: 2000,
    prompt: "她推门看到信", videoPrompt: "固定机位，她推开门看到桌上的信。",
  });
  const video = createShotAsset({
    dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path: fixtureVideo,
    bytes: statSync(fixtureVideo).size, durationMs: 2000, width: 120, height: 160, sha256: `director-gate-video-${shot.id}`,
  });
  assert.equal(selectAsset(shot.id, video.id), true);
  saveBrief(episode.id);
  const created = await createAssemblyFromEpisode(episode.id);
  assert(created.ok);
  run("UPDATE assemblies SET canvas_width=120,canvas_height=160,fps=12 WHERE id=?", created.assembly.id);
  assert.equal(setDirectorMode(drama.id, "strict"), "strict");
  assert.equal(directorGate(episode.id, "assembly").blocked, true);
  startEpisodePipeline(episode.id, {
    executionMode: "end-to-end", runScope: "production", autoReviewEnabled: false,
    videoProfileId: "video-local", includeRecap: false, includePreview: false,
    includeBgm: false, includeCharacterLabels: false,
  });
  run("UPDATE episode_pipelines SET status='running',stage='render-master',active_job_id=NULL,state_json=? WHERE episode_id=?",
    toJson({ assemblyId: created.assembly.id }), episode.id);

  await step();
  const blocked = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  assert.equal(blocked.status, "attention");
  assert.equal(JSON.parse(blocked.error_json).code, "DIRECTOR_REVIEW_REQUIRED");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assembly_renders WHERE assembly_id=?", created.assembly.id)?.n, 0);
  assert.equal(JSON.parse(blocked.state_json).masterRenderId, undefined);

  confirmCausality(episode.id, shot.code, 1.5);
  assert.equal(directorGate(episode.id, "assembly").blocked, false);
  resumeEpisodePipeline(episode.id);
  await step();
  const resumed = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  assert.equal(resumed.status, "running", resumed.error_json);
  assert.equal(resumed.stage, "render-master");
  assert.match(JSON.parse(resumed.state_json).masterRenderId, /^rnd_/u);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assembly_renders WHERE assembly_id=?", created.assembly.id)?.n, 1);
  assert.equal(getAssembly(created.assembly.id)?.renders.length, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")?.n, jobsBefore);
});

test("总装导演自动视频重生成在 strict 阻断时保留计划，修复续跑只提交一次", async () => {
  const drama = createDrama({ title: "导演返工门禁", enginePreferences: { automationMode: "deepseek" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "返工测试", sourceScript: SCRIPT });
  const shot = createShot({
    episodeId: episode.id, code: "SH001", title: "发现信", durationMs: 10_000,
    prompt: "她推门看到信", videoPrompt: "固定机位，她推开门看到桌上的信。",
  });
  writeImage(drama.id, shot.id);
  const originalVideo = createShotAsset({
    dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path: fixtureVideo,
    bytes: statSync(fixtureVideo).size, durationMs: 2000, width: 120, height: 160, sha256: `original-video-${shot.id}`,
  });
  assert.equal(selectAsset(shot.id, originalVideo.id), true);
  saveBrief(episode.id);
  setDirectorMode(drama.id, "strict");
  startEpisodePipeline(episode.id, {
    executionMode: "end-to-end", runScope: "production", autoReviewEnabled: false,
    videoProfileId: "video-local", includeRecap: false, includePreview: false,
    includeBgm: false, includeCharacterLabels: false,
  });
  const parent = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const instructions = ["补齐原镜缺失的云层移动"];
  run("UPDATE episode_pipelines SET status='running',stage='director-review',active_job_id=NULL,state_json=? WHERE id=?",
    toJson({
      assemblyId: "asm_director_gate_fixture",
      directorRegeneration: {
        tasks: [{ shotId: shot.id, shotCode: shot.code, instructions, originalAssetId: originalVideo.id }],
        index: 0,
      },
      directorWarnings: [{
        shotCode: shot.code, action: "regenerate", instruction: instructions[0], reason: "导演建议",
        status: "regenerating", originalAssetId: originalVideo.id,
      }],
    }), parent.id);

  let submissions = 0;
  let jobId = "";
  globalThis.fetch = async (url, init) => {
    assert.equal(init?.method, "POST", `unexpected request ${String(url)}`);
    submissions += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string; idempotencyKey?: string };
    assert.match(body.prompt ?? "", /补齐原镜缺失的云层移动/u);
    assert.ok(body.idempotencyKey);
    const prompt = body.prompt;
    assert.ok(prompt);
    const made = createJob({
      capability: "video", targetType: "shot", targetId: shot.id, profileId: "video-local",
      request: { prompt }, idempotencyKey: body.idempotencyKey,
    });
    assert(made.ok);
    jobId = made.job.id;
    return Response.json({ ok: true, job: { id: jobId } });
  };

  await step();
  assert.equal(submissions, 0);
  const blocked = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  assert.equal(blocked.status, "attention");
  assert.equal(JSON.parse(blocked.error_json).code, "DIRECTOR_REVIEW_REQUIRED");
  assert.equal(JSON.parse(blocked.state_json).directorWarnings[0].status, "regenerating");
  assert.ok(JSON.parse(blocked.state_json).directorRegeneration);
  assert.equal(attemptTotal(blocked.state_json), 0);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='video' AND target_id=?", shot.id)?.n, 0);

  confirmCausality(episode.id, shot.code);
  assert.equal(directorGate(episode.id, "video").blocked, false);
  resumeEpisodePipeline(episode.id);
  await step();
  assert.equal(submissions, 1);
  const resumed = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  assert.equal(resumed.status, "running");
  assert.equal(resumed.active_job_id, jobId);
  assert.equal(JSON.parse(resumed.state_json).directorRegeneration.tasks[0].jobId, jobId);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='video' AND target_id=?", shot.id)?.n, 1);
  pauseEpisodePipeline(episode.id);
});
