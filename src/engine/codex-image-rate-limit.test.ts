import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { Codex, type ThreadEvent } from "@openai/codex-sdk";
import type { AdapterContext, ProviderProfile } from "../providers/types.ts";
import type { CodexThreadProbe } from "./codex-image-receipt.ts";

assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Use --import ./scripts/test-runtime-isolation.mjs; never use the machine ledger");
const tempRoot = realpathSync(tmpdir()), directory = mkdtempSync(join(tempRoot, "starforge-image-rate-limit-"));
const previousEnv = Object.fromEntries(["KERNEL_DATA_DIR", "CODEX_HOME", "KERNEL_CODEX_IMAGE_EXECUTABLE",
  "KERNEL_CODEX_TEXT_EXECUTABLE", "KERNEL_BACKGROUND_AUTOMATION_ENABLED", "KERNEL_DISTRIBUTION_AUTOMATION_ENABLED",
  "KERNEL_JIMENG_AUTO_TAKEOVER", "NODE_ENV"].map(key => [key, process.env[key]]));
Object.assign(process.env, { KERNEL_DATA_DIR: directory, CODEX_HOME: join(directory, "no-real-codex-account"), NODE_ENV: "test",
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
delete process.env.KERNEL_CODEX_IMAGE_EXECUTABLE; delete process.env.KERNEL_CODEX_TEXT_EXECUTABLE;
const { db, all, get, run, toJson, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, updateShot } = await import("../domain.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter, listAdapters } = await import("../providers/adapters/index.ts");
const { createJob, getJob, tick, retryRateLimitedCodexImageJob, prioritizeQueuedJob, cancelQueuedJob } = await import("./runner.ts");
const { listProviderLeases } = await import("./provider-account-lease.ts");
const { runCodexImageAgent } = await import("../providers/adapters/codex-image-agent.ts");
const { startEpisodePipeline, getEpisodePipeline, keyframeInputSignature, tickEpisodePipelines } = await import("../pipeline/episode-pipeline.ts");
const { withJobBusinessOwner } = await import("./job-business-owner.ts");
const { manualKeyframeQcContext, dispatchManualKeyframeQc, manualKeyframeQcDispatchSnapshot } = await import("../pipeline/manual-keyframe-qc.ts");
const { getKeyframeImageQc } = await import("../shots/keyframe-image-qc.ts");

const originals = listAdapters().map(adapter => ({ adapter, run: adapter.run, submit: adapter.submit, poll: adapter.poll }));
const originalStart = Codex.prototype.startThread, originalResume = Codex.prototype.resumeThread, originalFetch = globalThis.fetch;
const imageAdapter = getAdapter("codex-image-agent")!, textAdapter = getAdapter("codex-agent")!;
const pixels = readFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url));
const MODEL = "gpt-5.6-sol", RATE_ERROR = "exceeded retry limit, last status: 429 Too Many Requests";
type Outcome = "rate-limit" | "success";
type NativeCall = { jobId: string; attempt: number; threadId: string; model: string | undefined };
let activeContext: AdapterContext | undefined, nativeCalls: NativeCall[] = [], textCalls: string[] = [], qcCalls = 0, serial = 0;
const outcomes = new Map<string, Outcome[]>();
const nativeOwners = new Map<string, { jobId: string; attempt: number }>();
let probeHook: ((ctx: AdapterContext, threadId: string) => Promise<void> | void) | undefined;
const probe: CodexThreadProbe = async (ctx, threadId) => {
  assert.equal(nativeOwners.get(threadId)?.jobId, ctx.jobId, "Only the exact original thread may be inspected");
  await probeHook?.(ctx, threadId);
  return { threadId, status: "interrupted", toolStarted: false, imageToolCompleted: false, error: RATE_ERROR, model: MODEL };
};
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function until(check: () => boolean, reason: string) {
  const deadline = Date.now() + 30_000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert(check(), reason);
}
function completedTool(): ThreadEvent {
  return { type: "item.completed", item: { id: newId("image-tool"), type: "mcp_tool_call", server: "image_gen", tool: "imagegen",
    status: "completed", arguments: {}, result: { content: [{ type: "text", text: "Private fixture image completed" }], structured_content: {} } } };
}
function callsFor(jobId: string) { return nativeCalls.filter(call => call.jobId === jobId); }
function receipts(jobId: string) { return all<Record<string, unknown>>("SELECT * FROM codex_image_receipts WHERE job_id=? ORDER BY attempt", jobId); }
function receiptIdentity(row: Record<string, unknown>) {
  const { probe_at: _probe, updated_at: _observed, ...original } = row;
  return original;
}
function assets(jobId: string) { return all<{ id: string; selected: number }>("SELECT id,selected FROM assets WHERE job_id=? ORDER BY id", jobId); }
function due(jobId: string) {
  const row = get<{ error_json: string }>("SELECT error_json FROM jobs WHERE id=?", jobId)!;
  const error = JSON.parse(row.error_json); assert.equal(error.code, "CODEX_IMAGE_RATE_LIMITED");
  // Only this private fixture's durable permit date moves; counters/deadlines in code do not.
  error.rateLimit.nextCheckAt = "1970-01-01T00:00:00.000Z";
  run("UPDATE jobs SET error_json=? WHERE id=?", toJson(error), jobId);
}
const imageTick = () => tick(undefined, "codex-keyframe-image", { originalImageThreadProbe: probe });

beforeEach(() => {
  nativeCalls = []; textCalls = []; qcCalls = 0; outcomes.clear(); nativeOwners.clear(); probeHook = undefined;
  globalThis.fetch = async () => { throw new Error("PRIVATE_TEST_FORBIDS_NETWORK"); };
  for (const { adapter } of originals) {
    const deny = async (): Promise<never> => { throw new Error(`PRIVATE_TEST_FORBIDS_REAL_ADAPTER:${adapter.id}`); };
    if (adapter.run) adapter.run = deny;
    if (adapter.submit) adapter.submit = deny;
    if (adapter.poll) adapter.poll = deny;
  }
  imageAdapter.run = async (ctx, request) => {
    assert(!activeContext, "Fixture uses one real image adapter execution at a time");
    activeContext = ctx;
    try { return await runCodexImageAgent(ctx, request, probe); }
    finally { activeContext = undefined; }
  };
  textAdapter.run = async (ctx, request) => {
    if (request.options?.taskRole === "keyframe-image-qc") {
      qcCalls++;
      return { ok: true, output: { kind: "text", text: toJson({ overall: "pass", score: 99, summary: "私有四格成立",
        hardIssues: [], warnings: [], feedback: "", findings: [], propStates: [] }) } };
    }
    textCalls.push(ctx.jobId ?? "non-job");
    return { ok: true, output: { kind: "text", text: "Private account work" } };
  };
  Codex.prototype.resumeThread = () => { throw new Error("Retry must preserve the failed one-turn receipt, never resume its thread"); };
  Codex.prototype.startThread = function (options) {
    assert(activeContext?.jobId && activeContext.jobAttempt);
    const ctx = activeContext, threadId = newId("private-rate-thread");
    const call = { jobId: ctx.jobId!, attempt: ctx.jobAttempt!, threadId, model: options?.model };
    nativeCalls.push(call); nativeOwners.set(threadId, { jobId: call.jobId, attempt: call.attempt });
    assert.equal(options?.model, MODEL);
    assert.equal(options?.sandboxMode, "read-only"); assert.equal(options?.networkAccessEnabled, false);
    const outcome = outcomes.get(call.jobId)?.[call.attempt - 1] ?? "rate-limit";
    return { id: threadId, runStreamed: async () => ({ events: (async function* () {
      yield { type: "thread.started", thread_id: threadId } as ThreadEvent;
      if (outcome === "rate-limit") {
        yield { type: "error", message: RATE_ERROR } as ThreadEvent;
        return;
      }
      const folder = join(process.env.CODEX_HOME!, "generated_images", threadId); mkdirSync(folder, { recursive: true });
      copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), join(folder, "private-generated.png"));
      yield completedTool();
      yield { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 0 } } as ThreadEvent;
    })() }) } as never;
  };
});
afterEach(async () => {
  await until(() => manualKeyframeQcDispatchSnapshot().active.length === 0, "Private QC settles before restoring adapters");
  assert.equal(activeContext, undefined);
  assert.equal(listProviderLeases().length, 0, "Cooling/rejected work cannot retain provider seats");
  run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");
  run("DELETE FROM provider_account_waiters");
  Codex.prototype.startThread = originalStart; Codex.prototype.resumeThread = originalResume; globalThis.fetch = originalFetch;
  for (const saved of originals) Object.assign(saved.adapter, { run: saved.run, submit: saved.submit, poll: saved.poll });
});
after(() => {
  db.close();
  for (const [key, value] of Object.entries(previousEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  assert.equal(dirname(directory), tempRoot); assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-image-rate-limit-")); rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const group = `private-rate-${++serial}`;
  const image = upsertProfile({ id: `${group}-image`, label: "Private original image", capability: "image", adapter: "codex-image-agent", enabled: true,
    config: { model: MODEL, accountConcurrencyKey: group, accountConcurrency: 1, timeoutMs: 5000 } });
  const text = upsertProfile({ id: `${group}-text`, label: "Same account text", capability: "text", adapter: "codex-agent", enabled: true,
    config: { model: MODEL, accountConcurrencyKey: group, accountConcurrency: 1, timeoutMs: 5000 } });
  const other = upsertProfile({ id: `${group}-other`, label: "Other account text", capability: "text", adapter: "codex-agent", enabled: true,
    config: { accountConcurrencyKey: group + "-other", accountConcurrency: 1, timeoutMs: 5000 } });
  const review = upsertProfile({ id: `${group}-review`, label: "Private visual QC", capability: "text", adapter: "codex-agent", enabled: true,
    config: { accountConcurrencyKey: group + "-review", timeoutMs: 5000 } });
  const drama = createDrama({ title: "人工原生图429隔离集成", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E16", title: "未来禁令" });
  const shot = createShot({ episodeId: episode.id, code: "SH004", title: "空房", prompt: "无人空房，窗户关闭。",
    keyframePrompt: "四宫格空房，窗户一直关闭，机位逐格靠近。", specJson: toJson({ firstFrame: "空房关闭窗户", lastFrame: "空房关闭窗户" }),
    keyframePanels: ["左上", "右上", "左下", "右下"].map((position, i) => ({ position,
      role: ["First", "过渡1", "过渡2", "Last"][i]!, description: "空房窗户关闭。" })) });
  const parent = startEpisodePipeline(episode.id, { executionMode: "keyframe-gated", runScope: "production",
    autoReviewEnabled: true, reviewProfileId: review.id })!;
  // Fresh production pipelines deliberately choose mode defaults. This isolated
  // fixture binds its own enabled profiles without seeding any real account.
  run("UPDATE episode_pipelines SET config_json=? WHERE id=?", toJson({ ...parent.config,
    textProfileId: text.id, imageProfileId: image.id, reviewProfileId: review.id }), parent.id);
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1,
    shotResumeFence: { runId: parent.runId, allowedCheckpointIds: ["another-shot-only"] },
    keyframeRemediationAttempts: { [shot.id]: { attempts: 4 } },
    keyframeRounds: { [shot.id]: [{ id: newId("round"), imageLimit: 4, generations: [1, 2, 3, 4].map(n => ({ jobId: `old-${n}`, qc: "failed" })) }] } }), parent.id);
  const pipeline = () => get<{ status: string; stage: string; run_id: string; state_json: string; error_json: string | null;
    config_json: string; active_job_id: string | null }>("SELECT status,stage,run_id,state_json,error_json,config_json,active_job_id FROM episode_pipelines WHERE id=?", parent.id);
  const beforePipeline = pipeline();
  function queue(target = shot, profile: ProviderProfile = image) {
    const manual = manualKeyframeQcContext(target.id); assert(manual);
    const result = createJob({ capability: "image", targetType: "shot", targetId: target.id, profileId: profile.id,
      manualKeyframeQc: manual, request: { prompt: "用户当前明确提交的四宫格", options: { taskRole: "keyframe-image" } } });
    assert(result.ok); return result.job.id;
  }
  const id = queue();
  return { group, image, text, other, drama, episode, shot, id, queue, parent, pipeline, beforePipeline };
}

/** The ordinary automated checkpoint has its own paid ledger. It deliberately
 * has neither of the separate permissions attached to a manual image request. */
function automaticFixture() {
  const f = fixture(); assert(cancelQueuedJob(f.id).ok);
  run("UPDATE episode_pipelines SET status='running',stage='generate-keyframes',state_json=? WHERE id=?",
    toJson({ shotSchedulerVersion: 1 }), f.parent.id);
  getEpisodePipeline(f.episode.id);
  const childId = newId("private-auto-child"), at = nowIso();
  const config = get<{ config_json: string }>("SELECT config_json FROM episode_pipelines WHERE id=?", f.parent.id)!.config_json;
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,
    config_json,state_json,active_job_id,progress,message,created_at,updated_at,started_at)
    VALUES(?,?,?,?,?,'running','generate-keyframes',?,'{}',NULL,0.52,'private automatic checkpoint',?,?,?)`,
  childId, f.parent.id, f.shot.id, f.episode.id, f.parent.runId, config, at, at, at);
  const owner = { pipelineId: f.parent.id, runId: f.parent.runId, shotNodeId: childId };
  const signature = keyframeInputSignature(f.shot);
  const made = withJobBusinessOwner(owner, () => createJob({ capability: "image", targetType: "shot", targetId: f.shot.id,
    profileId: f.image.id, request: { prompt: f.shot.keyframePrompt,
      options: { taskRole: "keyframe-image", keyframeSourceSignature: signature } } }));
  assert(made.ok); const id = made.job.id;
  const round = { id: newId("private-round"), startedAt: at, replanBaseline: 2, imageLimit: 4, replanLimit: 4,
    generations: [{ jobId: "private-previous-paid-candidate", inputSignature: signature, assetId: "private-rejected-asset", qc: "failed" },
      { jobId: id, inputSignature: signature }] };
  run("UPDATE episode_shot_pipelines SET active_job_id=?,state_json=? WHERE id=?", id, toJson({
    activeAction: "keyframe-image", activeTargetId: f.shot.id,
    keyframeRounds: { [f.shot.id]: [round] }, keyframeRemediationAttempts: { [f.shot.id]: { attempts: 2 } },
  }), childId);
  const checkpoint = () => get<Record<string, unknown> & { status: string; updated_at: string; state_json: string }>("SELECT * FROM episode_shot_pipelines WHERE id=?", childId);
  const input = JSON.parse(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", id)!.input_json);
  assert.equal(input.options.manualKeyframeQc, undefined); assert.equal(input.options.manualKeyframeContinuation, undefined);
  assert.deepEqual(input.options.pipelineOwner, owner);
  assert.equal(all("SELECT id FROM assets WHERE shot_id=? AND selected=1 AND kind IN ('image','video')", f.shot.id).length, 0);
  return { ...f, id, childId, owner, round, signature, checkpoint, beforeCheckpoint: checkpoint(), beforeParent: f.pipeline() };
}

function mutateAutomatic(f: ReturnType<typeof automaticFixture>, kind: string) {
  if (kind === "owner") {
    run("UPDATE jobs SET input_json=json_set(input_json,'$.options.pipelineOwner.shotNodeId','foreign-node') WHERE id=?", f.id); return;
  }
  if (kind === "run") { run("UPDATE episode_pipelines SET run_id=? WHERE id=?", newId("new-run"), f.parent.id); return; }
  if (kind === "checkpoint") { run("UPDATE episode_shot_pipelines SET active_job_id='another-job' WHERE id=?", f.childId); return; }
  if (kind === "checkpoint-shot") { run("UPDATE episode_shot_pipelines SET scope_shot_id='another-shot' WHERE id=?", f.childId); return; }
  if (kind === "checkpoint-episode") { run("UPDATE episode_shot_pipelines SET episode_id='foreign-episode' WHERE id=?", f.childId); return; }
  if (kind === "checkpoint-stage") { run("UPDATE episode_shot_pipelines SET stage='generate-videos' WHERE id=?", f.childId); return; }
  if (kind === "checkpoint-action" || kind === "checkpoint-target") {
    run("UPDATE episode_shot_pipelines SET state_json=json_set(state_json,?,?) WHERE id=?",
      kind === "checkpoint-action" ? "$.activeAction" : "$.activeTargetId",
      kind === "checkpoint-action" ? "video" : "another-shot", f.childId); return;
  }
  if (kind === "checkpoint-pause") { run("UPDATE episode_shot_pipelines SET status='paused' WHERE id=?", f.childId); return; }
  if (kind === "resume-scope") {
    run("UPDATE episode_pipelines SET state_json=json_set(state_json,'$.shotResumeFence',json(?)) WHERE id=?",
      toJson({ runId: f.parent.runId, allowedCheckpointIds: ["another-checkpoint"] }), f.parent.id); return;
  }
  if (kind === "round") {
    run("UPDATE episode_shot_pipelines SET state_json=json_set(state_json,?,'new-round-job') WHERE id=?",
      `$.keyframeRounds.${f.shot.id}[0].generations[1].jobId`, f.childId); return;
  }
  if (kind === "round-source") {
    run("UPDATE episode_shot_pipelines SET state_json=json_set(state_json,?,'different-source') WHERE id=?",
      `$.keyframeRounds.${f.shot.id}[0].generations[1].inputSignature`, f.childId); return;
  }
  if (kind === "round-has-output") {
    run("UPDATE episode_shot_pipelines SET state_json=json_set(state_json,?,'existing-candidate') WHERE id=?",
      `$.keyframeRounds.${f.shot.id}[0].generations[1].assetId`, f.childId); return;
  }
  if (kind === "round-qc") {
    run("UPDATE episode_shot_pipelines SET state_json=json_set(state_json,?,'failed') WHERE id=?",
      `$.keyframeRounds.${f.shot.id}[0].generations[1].qc`, f.childId); return;
  }
  if (kind === "source") { updateShot(f.shot.id, { prompt: getShot(f.shot.id)!.prompt + " current edited input" }); return; }
  if (kind === "selected-image" || kind === "selected-video") {
    const path = join(directory, newId("selected") + ".png");
    copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
    const asset = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: kind === "selected-image" ? "image" : "video",
      mime: kind === "selected-image" ? "image/png" : "video/mp4", path, bytes: pixels.length,
      width: 768, height: 1024, sha256: newId("private-sha") });
    run("UPDATE assets SET selected=1 WHERE id=?", asset.id); return;
  }
  if (kind === "pause") { run("UPDATE episode_pipelines SET status='paused' WHERE id=?", f.parent.id); return; }
  if (kind === "new-job") {
    const made = createJob({ capability: "image", targetType: "shot", targetId: f.shot.id, profileId: f.image.id,
      request: { prompt: "new explicitly submitted image" } }); assert(made.ok); return;
  }
  assert.fail(`Unknown private automatic drift: ${kind}`);
}

test("自动owner原检查点无人工receipt也可同job冷却重试；原轮次、内容次数和父子状态不变", async () => {
  const f = automaticFixture(); outcomes.set(f.id, ["rate-limit", "success"]);
  const original = get("SELECT input_json,profile_snapshot_json,created_at,cost_micros FROM jobs WHERE id=?", f.id);
  const count = all("SELECT id FROM jobs WHERE target_id=? AND capability='image'", f.shot.id).length;
  await imageTick();
  assert.equal(getJob(f.id)?.status, "queued"); assert.equal(getJob(f.id)?.attempt, 1);
  assert.equal(getJob(f.id)?.error?.code, "CODEX_IMAGE_RATE_LIMITED");
  assert.equal(getJob(f.id)?.error?.rateLimit?.attempts, 1); assert.equal(listProviderLeases().length, 0);
  assert.equal((await imageTick()).did, false); assert.equal(callsFor(f.id).length, 1);
  due(f.id); await imageTick();
  assert.equal(getJob(f.id)?.status, "succeeded"); assert.equal(getJob(f.id)?.attempt, 2);
  assert.equal(callsFor(f.id).length, 2); assert.equal(receipts(f.id).length, 2);
  assert.equal(new Set(callsFor(f.id).map(call => call.threadId)).size, 2);
  assert.equal(assets(f.id).length, 1); assert.equal(assets(f.id)[0].selected, 0);
  assert.equal(all("SELECT id FROM jobs WHERE target_id=? AND capability='image'", f.shot.id).length, count);
  assert.deepEqual(get("SELECT input_json,profile_snapshot_json,created_at,cost_micros FROM jobs WHERE id=?", f.id), original);
  assert.deepEqual(f.checkpoint(), f.beforeCheckpoint); assert.deepEqual(f.pipeline(), f.beforeParent);
  assert.equal(dispatchManualKeyframeQc().started, 0); assert.equal(qcCalls, 0);
});

test("既有自动failed原任务可显式核对原线程后仅恢复同job，不补造人工receipt或新轮次", async () => {
  const f = automaticFixture(); outcomes.set(f.id, ["rate-limit", "success"]);
  await imageTick(); oldFailed(f.id);
  const original = get("SELECT input_json,profile_snapshot_json,created_at,attempt,cost_micros FROM jobs WHERE id=?", f.id);
  const count = all("SELECT id FROM jobs WHERE target_id=? AND capability='image'", f.shot.id).length;
  assert.equal((await retryRateLimitedCodexImageJob(f.id, { probe })).status, "requeued");
  assert.equal((await retryRateLimitedCodexImageJob(f.id, { probe })).status, "pending");
  assert.equal(callsFor(f.id).length, 1); assert.equal(receipts(f.id).length, 1);
  assert.deepEqual(get("SELECT input_json,profile_snapshot_json,created_at,attempt,cost_micros FROM jobs WHERE id=?", f.id), original);
  due(f.id); await imageTick();
  assert.equal(getJob(f.id)?.status, "succeeded"); assert.equal(getJob(f.id)?.attempt, 2);
  assert.equal(callsFor(f.id).length, 2); assert.equal(receipts(f.id).length, 2); assert.equal(assets(f.id).length, 1);
  assert.equal(all("SELECT id FROM jobs WHERE target_id=? AND capability='image'", f.shot.id).length, count);
  assert.deepEqual(f.checkpoint(), f.beforeCheckpoint); assert.deepEqual(f.pipeline(), f.beforeParent);
});

async function stoppedAutomaticFixture() {
  const f = automaticFixture(); await imageTick(); oldFailed(f.id);
  const error = toJson({ code: "CODEX_IMAGE_RETRY_SOURCE_CHANGED", message: "Private original automatic job was misclassified", retryable: true });
  run("UPDATE jobs SET error_json=? WHERE id=?", error, f.id);
  run("UPDATE episode_shot_pipelines SET status='attention',error_json=? WHERE id=?", error, f.childId);
  run("UPDATE episode_pipelines SET status='attention' WHERE id=?", f.parent.id);
  return { ...f, checkpointToken: { runId: f.parent.runId, checkpointId: f.childId,
    checkpointUpdatedAt: f.checkpoint()!.updated_at as string } };
}

test("精确检查点恢复先核原线程：proof期间仍attention，事务内恢复同job排队，正常tick不再读到旧failed", async () => {
  const f = await stoppedAutomaticFixture();
  run("UPDATE episode_pipelines SET status='paused' WHERE id<>?", f.parent.id);
  const original = get("SELECT input_json,profile_snapshot_json,attempt,cost_micros FROM jobs WHERE id=?", f.id);
  const priorRound = JSON.parse(f.checkpoint()!.state_json as string).keyframeRounds;
  const beforeParent = f.pipeline(), beforeChild = f.checkpoint();
  const entered = deferred(), release = deferred(); probeHook = async () => { entered.resolve(); await release.promise; };
  const pending = retryRateLimitedCodexImageJob(f.id, { probe, checkpoint: f.checkpointToken });
  try {
    await Promise.race([entered.promise, pending.then(result => { throw new Error(`Proof ended early: ${toJson(result)}`); })]);
    await tickEpisodePipelines("http://private.invalid", { originalImageThreadProbe: probe });
    assert.deepEqual(f.pipeline(), beforeParent); assert.deepEqual(f.checkpoint(), beforeChild);
    assert.equal(getJob(f.id)?.status, "failed");
  } finally { release.resolve(); }
  assert.equal((await pending).status, "requeued");
  assert.equal(f.pipeline()!.status, "running"); assert.equal(f.checkpoint()!.status, "running");
  assert.equal(getJob(f.id)?.status, "queued");
  assert.deepEqual(JSON.parse(f.checkpoint()!.state_json as string).keyframeRounds, priorRound);
  assert.deepEqual(get("SELECT input_json,profile_snapshot_json,attempt,cost_micros FROM jobs WHERE id=?", f.id), original);
  await tickEpisodePipelines("http://private.invalid", { originalImageThreadProbe: probe });
  assert.equal(f.checkpoint()!.status, "running"); assert.equal(getJob(f.id)?.status, "queued");
  assert.equal(callsFor(f.id).length, 1); assert.equal(receipts(f.id).length, 1); assert.equal(assets(f.id).length, 0);
});

test("无精确token仍不能解除attention；精确恢复遇输入改变时回滚已写入的父子resume", async () => {
  const f = await stoppedAutomaticFixture(), beforeParent = f.pipeline(), beforeChild = f.checkpoint();
  assert.equal((await retryRateLimitedCodexImageJob(f.id, { probe })).status, "blocked");
  assert.deepEqual(f.pipeline(), beforeParent); assert.deepEqual(f.checkpoint(), beforeChild);
  updateShot(f.shot.id, { keyframePrompt: f.shot.keyframePrompt + " 用户已换当前机位" });
  const beforeJob = get("SELECT * FROM jobs WHERE id=?", f.id);
  const result = await retryRateLimitedCodexImageJob(f.id, { probe, checkpoint: f.checkpointToken });
  assert.equal(result.status, "blocked"); assert.equal(result.code, "CODEX_IMAGE_RETRY_SOURCE_CHANGED");
  assert.deepEqual(f.pipeline(), beforeParent); assert.deepEqual(f.checkpoint(), beforeChild);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", f.id), beforeJob);
  assert(getShot(f.shot.id)!.keyframePrompt.endsWith("用户已换当前机位"), "Do not roll back a user's earlier input change");
  assert.equal(callsFor(f.id).length, 1); assert.equal(receipts(f.id).length, 1);
});

for (const change of ["checkpoint-token", "parent-pause", "child-cancel", "manual-hold"] as const) {
  test(`精确原任务proof等待期间${change}必须保留新状态，不能顺带resume`, async () => {
    const f = await stoppedAutomaticFixture();
    let observedParent: unknown, observedChild: unknown;
    probeHook = () => {
      if (change === "checkpoint-token") run("UPDATE episode_shot_pipelines SET updated_at='2099-01-01T00:00:00.000Z' WHERE id=?", f.childId);
      else if (change === "parent-pause") run("UPDATE episode_pipelines SET status='paused' WHERE id=?", f.parent.id);
      else if (change === "child-cancel") run("UPDATE episode_shot_pipelines SET status='cancelled' WHERE id=?", f.childId);
      else run("UPDATE episode_shot_pipelines SET state_json=json_set(state_json,'$.manualShotHold',json('true')) WHERE id=?", f.childId);
      observedParent = f.pipeline(); observedChild = f.checkpoint();
    };
    const result = await retryRateLimitedCodexImageJob(f.id, { probe, checkpoint: f.checkpointToken });
    assert.equal(result.status, "blocked"); assert.equal(getJob(f.id)?.status, "failed");
    assert.deepEqual(f.pipeline(), observedParent); assert.deepEqual(f.checkpoint(), observedChild);
    assert.equal(callsFor(f.id).length, 1); assert.equal(receipts(f.id).length, 1); assert.equal(assets(f.id).length, 0);
  });
}

test("两份相同精确token并发核原线程只提交一份同jobpermit，第二份不重放resume", async () => {
  const f = await stoppedAutomaticFixture(); let seen = 0;
  const entered = deferred(), release = deferred();
  probeHook = async () => { if (++seen === 1) { entered.resolve(); await release.promise; } };
  const first = retryRateLimitedCodexImageJob(f.id, { probe, checkpoint: f.checkpointToken });
  await entered.promise;
  const second = retryRateLimitedCodexImageJob(f.id, { probe, checkpoint: f.checkpointToken });
  release.resolve();
  const results = await Promise.all([first, second]);
  assert.equal(results.filter(result => result.status === "requeued").length, 1);
  const resumed = JSON.parse(f.checkpoint()!.state_json as string).shotCheckpointResume;
  assert.equal(resumed.checkpointUpdatedAt, f.checkpointToken.checkpointUpdatedAt);
  assert.equal(getJob(f.id)?.status, "queued"); assert.equal(callsFor(f.id).length, 1); assert.equal(receipts(f.id).length, 1);
});

test("精确resume后发现原native3次已耗尽必须回滚父子及scope，不能解除人工停点或改写原费用", async () => {
  const f = automaticFixture();
  for (let attempt = 1; attempt <= 3; attempt++) { await imageTick(); if (attempt < 3) due(f.id); }
  assert.equal(getJob(f.id)?.attempt, 3); assert.equal(getJob(f.id)?.status, "failed");
  const error = toJson(getJob(f.id)!.error);
  run("UPDATE episode_pipelines SET status='attention' WHERE id=?", f.parent.id);
  run("UPDATE episode_shot_pipelines SET status='attention',error_json=? WHERE id=?", error, f.childId);
  run("UPDATE jobs SET cost_micros=123456 WHERE id=?", f.id);
  const beforeParent = f.pipeline(), beforeChild = f.checkpoint(), beforeJob = get("SELECT * FROM jobs WHERE id=?", f.id);
  const result = await retryRateLimitedCodexImageJob(f.id, { probe, checkpoint: { runId: f.parent.runId,
    checkpointId: f.childId, checkpointUpdatedAt: beforeChild!.updated_at as string } });
  assert.equal(result.status, "blocked"); assert.equal(result.code, "CODEX_IMAGE_RATE_LIMIT_EXHAUSTED");
  assert.deepEqual(f.pipeline(), beforeParent); assert.deepEqual(f.checkpoint(), beforeChild);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", f.id), beforeJob);
  assert.equal(callsFor(f.id).length, 3); assert.equal(receipts(f.id).length, 3); assert.equal(assets(f.id).length, 0);
});

for (const kind of ["owner", "run", "checkpoint", "checkpoint-shot", "checkpoint-episode", "checkpoint-stage",
  "checkpoint-action", "checkpoint-target", "checkpoint-pause", "resume-scope", "round", "round-source",
  "round-has-output", "round-qc", "source", "selected-image", "selected-video", "pause", "new-job"]) {
  test(`自动原429已有回执但${kind}变化时不得额外执行`, async () => {
    const f = automaticFixture(); await imageTick(); assert.equal(getJob(f.id)?.status, "queued");
    mutateAutomatic(f, kind); due(f.id);
    const observedParent = f.pipeline(), observedChild = f.checkpoint();
    await imageTick();
    assert.equal(callsFor(f.id).length, 1); assert.equal(receipts(f.id).length, 1); assert.equal(assets(f.id).length, 0);
    assert.equal(listProviderLeases().length, 0);
    assert.notEqual(getJob(f.id)?.status, "succeeded");
    assert.deepEqual(f.pipeline(), observedParent); assert.deepEqual(f.checkpoint(), observedChild);
  });
}

for (const kind of ["run", "checkpoint", "round", "source", "selected-image", "pause", "new-job"]) {
  test(`自动原429的只读probe挂起期间${kind}变化不可被旧proof越过`, async () => {
    const f = automaticFixture(); await imageTick(); assert.equal(getJob(f.id)?.status, "queued"); oldFailed(f.id);
    const entered = deferred(), release = deferred();
    probeHook = async () => { entered.resolve(); await release.promise; };
    const pending = retryRateLimitedCodexImageJob(f.id, { probe });
    try {
      await Promise.race([entered.promise, pending.then(result => { throw new Error(`Automatic proof ended early: ${toJson(result)}`); })]);
      mutateAutomatic(f, kind);
    } finally { release.resolve(); }
    const result = await pending;
    assert.notEqual(result.status, "requeued"); assert.equal(callsFor(f.id).length, 1); assert.equal(receipts(f.id).length, 1);
    assert.equal(assets(f.id).length, 0); assert.equal(listProviderLeases().length, 0);
  });
}
function oldFailed(id: string) {
  assert.equal(getJob(id)?.attempt, 1);
  run("UPDATE jobs SET status='failed',error_json=?,finished_at=? WHERE id=?", toJson({ code: "CODEX_IMAGE_ORIGINAL_INTERRUPTED", message: RATE_ERROR }), nowIso(), id);
}
function mutate(f: ReturnType<typeof fixture>, kind: string) {
  if (kind === "new-image-job") return f.queue();
  if (kind === "shot-input") { updateShot(f.shot.id, { prompt: getShot(f.shot.id)!.prompt + "人工已改输入" }); return; }
  if (kind === "preferred-image") {
    const path = join(directory, newId("preferred") + ".png");
    copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
    const asset = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path,
      bytes: pixels.length, width: 768, height: 1024, sha256: newId("private-sha") });
    run("UPDATE assets SET selected=1 WHERE id=?", asset.id); return;
  }
  assert.equal(kind, "cancel");
  run("UPDATE jobs SET status='cancelled',finished_at=? WHERE id=?", nowIso(), f.id);
}

test("真实runner首次429释放lease并持久冷却；同账号跨text/image等待，置顶不绕过，其他账号继续；到期同job第2次成功并独立QC", async () => {
  const f = fixture(); outcomes.set(f.id, ["rate-limit", "success"]);
  const original = get<{ input_json: string; profile_snapshot_json: string; created_at: string }>("SELECT input_json,profile_snapshot_json,created_at FROM jobs WHERE id=?", f.id)!;
  await imageTick();
  const first = getJob(f.id)!; assert.equal(first.status, "queued"); assert.equal(first.attempt, 1);
  assert.equal(first.error?.code, "CODEX_IMAGE_RATE_LIMITED"); assert.equal(first.error.rateLimit?.attempts, 1);
  assert.equal(first.error.rateLimit?.maxAttempts, 3); assert.equal(first.error.rateLimit?.model, MODEL);
  assert(Date.parse(first.error.rateLimit!.nextCheckAt) >= Date.now() + 55_000);
  assert.equal(callsFor(f.id).length, 1); assert.equal(receipts(f.id).length, 1); assert.equal(listProviderLeases().length, 0);
  const firstReceipt = receipts(f.id)[0];
  assert(prioritizeQueuedJob(f.id, true).ok);
  const otherShot = createShot({ episodeId: f.episode.id, code: "SH005", title: "同账号排队", prompt: "空房" });
  // This is ordinary automatic work. A separately authorized new manual image
  // has its own regression and must not inherit an older job's account delay.
  const automaticImage = createJob({ capability: "image", targetType: "shot", targetId: otherShot.id,
    profileId: f.image.id, request: { prompt: "私有普通自动生图", options: { taskRole: "keyframe-image" } } });
  assert(automaticImage.ok); const sameImage = automaticImage.job.id;
  const queueText = (profile: ProviderProfile) => {
    const result = createJob({ capability: "text", profileId: profile.id, targetType: "episode", targetId: f.episode.id, request: { prompt: "私有普通文字任务" } });
    assert(result.ok); return result.job.id;
  };
  const sameText = queueText(f.text), otherText = queueText(f.other);
  for (let i = 0; i < 3; i++) { assert.equal((await imageTick()).did, false); await tick(undefined, "codex-analysis"); }
  assert.equal(getJob(sameText)?.status, "queued"); assert.equal(getJob(sameImage)?.status, "queued");
  assert.equal(getJob(otherText)?.status, "succeeded"); assert.deepEqual(textCalls, [otherText]);
  assert.equal(callsFor(f.id).length, 1); assert.equal(nativeCalls.length, 1); assert.equal(listProviderLeases().length, 0);
  assert(cancelQueuedJob(sameText).ok); assert(cancelQueuedJob(sameImage).ok);
  due(f.id); await imageTick();
  assert.equal(getJob(f.id)?.status, "succeeded"); assert.equal(getJob(f.id)?.attempt, 2);
  assert.equal(callsFor(f.id).length, 2); assert.equal(new Set(callsFor(f.id).map(call => call.threadId)).size, 2);
  assert.equal(assets(f.id).length, 1); assert.equal(assets(f.id)[0].selected, 0);
  assert.equal(receipts(f.id).length, 2); assert.deepEqual(receiptIdentity(receipts(f.id)[0]), receiptIdentity(firstReceipt),
    "New attempt retains original receipt identity/outcome; fresh readonly probes may advance observation timestamps");
  assert.deepEqual(get("SELECT input_json,profile_snapshot_json,created_at FROM jobs WHERE id=?", f.id), original);
  assert.equal(all("SELECT id FROM jobs WHERE target_id=? AND capability='image'", f.shot.id).length, 1);
  assert.deepEqual(f.pipeline(), f.beforePipeline, "Technical retry cannot expand scope or replenish the original four image attempts");
  assert.equal(dispatchManualKeyframeQc().started, 1);
  await until(() => manualKeyframeQcDispatchSnapshot().active.length === 0, "Independent QC completes");
  assert.equal(qcCalls, 1); assert.equal(getKeyframeImageQc(assets(f.id)[0].id)?.status, "passed");
  assert.equal(dispatchManualKeyframeQc().started, 0); assert.deepEqual(f.pipeline(), f.beforePipeline);
});

test("连续3次纯429使用同job的3份原线程回执；60/120秒持久冷却，到上限终态不清计数或增内容轮次", async () => {
  const f = fixture(); outcomes.set(f.id, ["rate-limit", "rate-limit", "rate-limit", "success"]);
  for (let attempt = 1; attempt <= 3; attempt++) {
    await imageTick(); const row = getJob(f.id)!;
    assert.equal(row.attempt, attempt); assert.equal(row.error?.rateLimit?.attempts, attempt);
    assert.equal(row.error?.rateLimit?.receiptAttempt, attempt); assert.equal(receipts(f.id).length, attempt);
    assert.equal(callsFor(f.id).length, attempt); assert.equal(row.costMicros, 0); assert.equal(assets(f.id).length, 0);
    assert.equal(row.status, attempt === 3 ? "failed" : "queued");
    if (attempt < 3) {
      assert(Date.parse(row.error!.rateLimit!.nextCheckAt) >= Date.now() + (attempt === 1 ? 55_000 : 115_000));
      assert.equal((await imageTick()).did, false); assert.equal(callsFor(f.id).length, attempt); due(f.id);
    }
  }
  const exhausted = get("SELECT * FROM jobs WHERE id=?", f.id);
  assert.equal(getJob(f.id)?.error?.code, "CODEX_IMAGE_RATE_LIMIT_EXHAUSTED");
  for (let i = 0; i < 2; i++) { assert.equal((await imageTick()).did, false); assert.equal((await retryRateLimitedCodexImageJob(f.id, { probe })).status, "blocked"); }
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", f.id), exhausted);
  assert.equal(callsFor(f.id).length, 3); assert.equal(all("SELECT id FROM jobs WHERE target_id=?", f.shot.id).length, 1);
  assert.deepEqual(f.pipeline(), f.beforePipeline);
});

test("旧failed任务仅显式恢复一次；并发重复proof只落一个durable permit，不新建job或启动模型", async () => {
  const f = fixture(); await imageTick(); oldFailed(f.id);
  const original = get("SELECT input_json,profile_snapshot_json,attempt,cost_micros FROM jobs WHERE id=?", f.id);
  const entered = deferred(), release = deferred(); let probes = 0;
  probeHook = async () => { if (++probes === 1) { entered.resolve(); await release.promise; } };
  const first = retryRateLimitedCodexImageJob(f.id, { probe });
  await Promise.race([entered.promise, first.then(result => { throw new Error(`Explicit recovery ended before original-thread proof: ${toJson(result)}`); })]);
  const second = retryRateLimitedCodexImageJob(f.id, { probe });
  release.resolve();
  const results = await Promise.all([first, second]); assert.equal(results.filter(result => result.status === "requeued").length, 1);
  assert.equal(callsFor(f.id).length, 1); assert.equal(receipts(f.id).length, 1);
  assert.deepEqual(get("SELECT input_json,profile_snapshot_json,attempt,cost_micros FROM jobs WHERE id=?", f.id), original);
  const permit = get<{ error_json: string }>("SELECT error_json FROM jobs WHERE id=?", f.id)!.error_json;
  assert.equal((await retryRateLimitedCodexImageJob(f.id, { probe })).status, "pending");
  assert.equal(get<{ error_json: string }>("SELECT error_json FROM jobs WHERE id=?", f.id)!.error_json, permit);
  assert.equal((await imageTick()).did, false); assert.equal(callsFor(f.id).length, 1);
});

test("取消已执行过的限流冷却任务保留非零原费用、错误计数和全部原线程收据", async () => {
  const f = fixture(); await imageTick(); run("UPDATE jobs SET cost_micros=123456 WHERE id=?", f.id);
  const before = get<{ error_json: string; attempt: number }>("SELECT error_json,attempt FROM jobs WHERE id=?", f.id)!;
  const oldReceipts = receipts(f.id); assert(cancelQueuedJob(f.id).ok);
  assert.equal(getJob(f.id)?.status, "cancelled"); assert.equal(getJob(f.id)?.costMicros, 123456);
  assert.equal(getJob(f.id)?.attempt, before.attempt);
  assert.equal(get<{ error_json: string }>("SELECT error_json FROM jobs WHERE id=?", f.id)!.error_json, before.error_json);
  assert.deepEqual(receipts(f.id), oldReceipts); assert.equal((await imageTick()).did, false);
  assert.equal((await retryRateLimitedCodexImageJob(f.id, { probe })).status, "stale"); assert.equal(callsFor(f.id).length, 1);
});

for (const phase of ["explicit-proof", "prepared-retry"] as const) for (const kind of ["new-image-job", "shot-input", "preferred-image", "cancel"]) {
  test(`${phase}等待期间${kind}不能复活原限流任务或增加任何旧job的native execution`, async () => {
    const f = fixture(); await imageTick(); const firstReceiptCount = receipts(f.id).length;
    const entered = deferred(), release = deferred(); let seen = 0;
    if (phase === "explicit-proof") oldFailed(f.id); else due(f.id);
    probeHook = async () => {
      // A prepared retry rechecks the old thread after initial recovery, permit
      // verification and the asynchronous reference/skill preparation path.
      if (++seen === (phase === "explicit-proof" ? 1 : 3)) { entered.resolve(); await release.promise; }
    };
    const pending = phase === "explicit-proof" ? retryRateLimitedCodexImageJob(f.id, { probe }) : imageTick();
    try {
      await Promise.race([entered.promise, pending.then(result => { throw new Error(`Retry ended before guarded await: ${toJson(result)}`); })]);
      mutate(f, kind);
    } finally { release.resolve(); }
    await pending;
    assert.equal(callsFor(f.id).length, 1); assert.equal(receipts(f.id).length, firstReceiptCount);
    assert.equal(getJob(f.id)?.status, kind === "cancel" ? "cancelled" : "failed");
    assert.equal(assets(f.id).length, 0); assert.equal(listProviderLeases().length, 0);
    assert.deepEqual(f.pipeline(), f.beforePipeline); assert.equal(qcCalls, 0);
  });
}
