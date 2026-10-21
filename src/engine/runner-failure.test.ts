import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import type { AdapterError, ProviderProfile } from "../providers/types.ts";

assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Run with --import ./scripts/test-runtime-isolation.mjs");
const temporaryRoot = realpathSync(tmpdir()), directory = mkdtempSync(join(temporaryRoot, "starforge-runner-failure-"));
Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory, CODEX_HOME: join(directory, "private-no-login"),
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
const { db, all, get, run, toJson, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
const { createAssetItem, getAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { prepareAssetBriefRequest } = await import("../assets/brief-writer.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter, listAdapters } = await import("../providers/adapters/index.ts");
const { createJob, getJob, tick } = await import("./runner.ts");
const { listProviderLeases } = await import("./provider-account-lease.ts");
const originals = listAdapters().map(adapter => ({ adapter, run: adapter.run, submit: adapter.submit, poll: adapter.poll }));
const codex = getAdapter("codex-agent")!, browser = getAdapter("jimeng-browser")!;
const originalFetch = globalThis.fetch;
let serial = 0;
const receipt = () => ({ version: 1, attemptCount: 1, attempts: [{ attempt: 1, threadId: "thread-private-1", model: "gpt-5.6-sol",
  executableMode: "explicit", executableKey: "a".repeat(64), status: "failed", terminalCode: "HTTP_429", executionCode: "NATIVE_EXIT_FAILED",
  reconnectCodes: ["HTTP_429"], rateLimited: true, noOutput: true, assistantItems: 0, reasoningItems: 0, toolItems: 0,
  otherItems: 0, unknownEvents: 0, streamSettled: true, retryEligible: true }] });
function failure(raw: unknown = { codexTextExecution: receipt() }): AdapterError {
  return { code: "CODEX_TEXT_RATE_LIMIT_EXHAUSTED", message: "Private fixture: bounded text execution stopped", retryable: false, raw };
}
function fixture() {
  const id = `runner-failure-${++serial}`;
  const drama = createDrama({ title: id, enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E17", title: id });
  const text = upsertProfile({ id: `${id}-text`, label: "Private text", capability: "text", adapter: "codex-agent",
    config: { accountConcurrencyKey: id, timeoutMs: 1000 } });
  const video = upsertProfile({ id: `${id}-video`, label: "Private browser", capability: "video", adapter: "jimeng-browser",
    config: { accountConcurrencyKey: `${id}-video`, timeoutMs: 1000 } });
  return { drama, episode, text, video };
}
function queue(profile: ProviderProfile, targetId: string, targetType: "episode" | "asset-item" = "episode",
  request = { prompt: "Private fixture, never sent", options: {} as Record<string, unknown> }) {
  const made = createJob({ capability: profile.capability, profileId: profile.id, targetType, targetId, request });
  assert(made.ok); return made.job.id;
}
beforeEach(() => {
  for (const { adapter } of originals) {
    const deny = async (): Promise<never> => assert.fail(`Private fixture forbids real adapter ${adapter.id}`);
    if (adapter.run) adapter.run = deny;
    if (adapter.submit) adapter.submit = deny;
    if (adapter.poll) adapter.poll = deny;
  }
  globalThis.fetch = async () => assert.fail("Private fixture forbids external HTTP");
});
afterEach(() => {
  assert.equal(listProviderLeases().length, 0);
  run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");
  run("UPDATE episode_pipelines SET status='paused'");
  for (const saved of originals) Object.assign(saved.adapter, { run: saved.run, submit: saved.submit, poll: saved.poll });
  globalThis.fetch = originalFetch;
});
after(() => {
  db.close(); assert.equal(dirname(directory), temporaryRoot); assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-runner-failure-")); rmSync(directory, { recursive: true, force: true });
});

test("sync runner persists explicit false and only the bounded Codex receipt, never arbitrary raw secrets", async () => {
  const f = fixture(), diagnostic = receipt();
  const raw = { codexTextExecution: { ...diagnostic, prompt: "SECRET_PROMPT", attempts: [{ ...diagnostic.attempts[0],
    headers: { authorization: "SECRET_HEADER" }, token: "SECRET_TOKEN", request: "SECRET_REQUEST", stderr: "SECRET_STDERR" }] },
    headers: "SECRET_TOP_HEADER", env: { OPENAI_API_KEY: "SECRET_KEY" } };
  codex.run = async () => ({ ok: false, error: failure(raw) });
  const id = queue(f.text, f.episode.id); run("UPDATE jobs SET cost_micros=12345 WHERE id=?", id);
  const outcome = await tick(undefined, "codex-analysis"); assert(outcome.did); assert.equal(outcome.status, "failed");
  assert.deepEqual(getJob(id)?.error, { code: failure().code, message: failure().message, retryable: false, raw: { codexTextExecution: diagnostic } });
  const stored = get<{ error_json: string; cost_micros: number; attempt: number }>("SELECT error_json,cost_micros,attempt FROM jobs WHERE id=?", id)!;
  assert(!stored.error_json.includes("SECRET")); assert.equal(stored.cost_micros, 12345); assert.equal(stored.attempt, 1);
  assert.equal((await tick(undefined, "codex-analysis")).did, false, "Terminal job must not be queued again by runner");
});

test("legacy adapter errors retain their old shape and true/false remain booleans", async () => {
  const f = fixture();
  for (const retryable of [undefined, true, false]) {
    const error = { code: "LEGACY_FAILURE", message: "Existing adapter contract", ...(retryable === undefined ? {} : { retryable }) };
    codex.run = async () => ({ ok: false, error }); const id = queue(f.text, f.episode.id); await tick(undefined, "codex-analysis");
    assert.deepEqual(getJob(id)?.error, error);
    assert.equal(Object.hasOwn(getJob(id)!.error!, "retryable"), retryable !== undefined);
  }
});

test("text failure records only the fixed requested standard tier, never arbitrary tier or billing data", async () => {
  const f = fixture(), diagnostic = receipt();
  for (const tier of ["default", "priority", { token: "SECRET_TIER_TOKEN" }]) {
    codex.run = async () => ({ ok: false, error: failure({ codexTextExecution: diagnostic,
      codexServiceTier: tier, billing: { authorization: "SECRET_BILLING" } }) });
    const id = queue(f.text, f.episode.id); await tick(undefined, "codex-analysis");
    assert.deepEqual(getJob(id)?.error?.raw, { ...(tier === "default" ? { codexServiceTier: "default" } : {}),
      codexTextExecution: diagnostic });
    assert(!get<{ error_json: string }>("SELECT error_json FROM jobs WHERE id=?", id)!.error_json.includes("SECRET"));
  }
});

test("bounded three-attempt history remains complete in the terminal failure receipt", async () => {
  const f = fixture(), first = receipt().attempts[0];
  const diagnostic = { version: 1, attemptCount: 3, attempts: Array.from({ length: 3 }, (_, index) => ({ ...first,
    attempt: index + 1, threadId: `thread-private-${index + 1}`, retryEligible: index < 2 })) };
  codex.run = async () => ({ ok: false, error: failure({ codexTextExecution: diagnostic }) });
  const id = queue(f.text, f.episode.id); await tick(undefined, "codex-analysis");
  assert.deepEqual(getJob(id)?.error?.raw, { codexTextExecution: diagnostic });
  assert.equal(getJob(id)?.attempt, 1, "Bounded native attempts must not mutate the business job attempt or recreate jobs");
});

test("async submit retains retryable=false without inventing a remote receipt or storing provider raw", async () => {
  const f = fixture(); browser.submit = async () => ({ ok: false, error: failure({ headers: "SECRET", codexTextExecution: receipt() }) });
  const id = queue(f.video, f.episode.id); run("UPDATE jobs SET cost_micros=4567 WHERE id=?", id); await tick(undefined, "browser-automation");
  assert.deepEqual(getJob(id)?.error, { code: failure().code, message: failure().message, retryable: false });
  assert.equal(getJob(id)?.costMicros, 4567);
  assert.equal(get<{ remote_task_id: string | null }>("SELECT remote_task_id FROM jobs WHERE id=?", id)?.remote_task_id, null);
});

test("async poll retains explicit failure policy and the original paid receipt, progress and cost", async () => {
  const f = fixture();
  for (const retryable of [true, false]) {
    browser.poll = async () => ({ ok: false, error: { code: "POLL_TERMINAL", message: "Private remote failure", retryable, raw: { authorization: "SECRET" } } });
    const id = queue(f.video, f.episode.id);
    run("UPDATE jobs SET status='running',attempt=1,remote_task_id='original-paid-receipt',progress=0.4,cost_micros=7654 WHERE id=?", id);
    await tick(undefined, "browser-automation");
    assert.deepEqual(getJob(id)?.error, { code: "POLL_TERMINAL", message: "Private remote failure", retryable });
    assert.equal(getJob(id)?.progress, 0.4); assert.equal(getJob(id)?.costMicros, 7654);
    assert.equal(get<{ remote_task_id: string }>("SELECT remote_task_id FROM jobs WHERE id=?", id)?.remote_task_id, "original-paid-receipt");
  }
});

test("malformed or unbounded Codex receipts cannot smuggle unknown payload into failure storage", async () => {
  const f = fixture(), original = receipt();
  const invalid: unknown[] = [
    { ...original, attemptCount: 2 }, { ...original, attempts: Array(4).fill(original.attempts[0]), attemptCount: 4 },
    { ...original, attempts: [{ ...original.attempts[0], threadId: "thread\nSECRET" }] },
    { ...original, attempts: [{ ...original.attempts[0], terminalCode: "SECRET" }] },
    { ...original, attempts: [{ ...original.attempts[0], model: "gpt SECRET" }] },
    { ...original, attempts: [{ ...original.attempts[0], executableKey: "C:/SECRET/auth.json" }] },
    { ...original, attempts: [{ ...original.attempts[0], reconnectCodes: ["HTTP_429", "HTTP_429"] }] },
    { ...original, attempts: [{ ...original.attempts[0], assistantItems: -1 }] },
    { ...original, attempts: [{ ...original.attempts[0], streamSettled: "SECRET" }] },
    { ...original, attempts: [{ ...original.attempts[0], status: { toString: () => "failed", secret: "SECRET" } }] },
  ];
  for (const codexTextExecution of invalid) {
    codex.run = async () => ({ ok: false, error: failure({ codexTextExecution }) });
    const id = queue(f.text, f.episode.id); await tick(undefined, "codex-analysis");
    assert.deepEqual(getJob(id)?.error, { code: failure().code, message: failure().message, retryable: false });
  }
});

test("asset failure returns only a still-generating target to draft and preserves monetary history", async () => {
  const f = fixture();
  const item = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "PRIVATE", entityName: "Private", itemType: "prop-master", title: "Private" });
  codex.run = async () => ({ ok: false, error: failure() });
  const id = queue(f.text, item.id, "asset-item"); run("UPDATE asset_items SET status='generating' WHERE id=?", item.id);
  run("UPDATE jobs SET cost_micros=3456 WHERE id=?", id); await tick(undefined, "codex-analysis");
  assert.equal(getAssetItem(item.id)?.status, "draft"); assert.equal(getJob(id)?.costMicros, 3456);
  assert.equal(getJob(id)?.error?.retryable, false); assert.equal(all("SELECT id FROM assets WHERE job_id=?", id).length, 0);
});

test("late false failure cannot overwrite cancellation or the error of a newer attempt", async () => {
  const f = fixture();
  for (const change of ["cancel", "new-attempt"]) {
    let finish!: () => void, started = false;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    codex.run = async () => { started = true; await gate; return { ok: false, error: failure() }; };
    const id = queue(f.text, f.episode.id), pending = tick(undefined, "codex-analysis");
    const deadline = Date.now() + 3000; while (!started && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert(started);
    const currentError = change === "cancel" ? null : toJson({ code: "NEW_ATTEMPT", message: "Preserve new checkpoint", retryable: true });
    if (change === "cancel") run("UPDATE jobs SET status='cancelled' WHERE id=?", id);
    else run("UPDATE jobs SET attempt=attempt+1,error_json=?,progress=0.7 WHERE id=?", currentError, id);
    finish(); await pending;
    assert.equal(get<{ error_json: string | null }>("SELECT error_json FROM jobs WHERE id=?", id)?.error_json, currentError);
    assert.equal(getJob(id)?.status, change === "cancel" ? "cancelled" : "running");
    if (change === "new-attempt") { assert.equal(getJob(id)?.progress, 0.7); run("UPDATE jobs SET status='cancelled' WHERE id=?", id); }
  }
});

test("real runner false failure reaches pipeline as terminal and cannot regenerate the original brief", async () => {
  const { startEpisodePipeline, getEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("../pipeline/episode-pipeline.ts");
  const { api } = await import("../api.ts");
  const f = fixture(), shot = createShot({ episodeId: f.episode.id, code: "SH006", title: "Private prop", prompt: "Private fixture" });
  const item = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "RECORD", entityName: "Private record", itemType: "prop-master", title: "Private record" });
  addShotAssetRef({ shotId: shot.id, itemId: item.id });
  const pipeline = startEpisodePipeline(f.episode.id, { executionMode: "keyframe-gated", autoReviewEnabled: true })!;
  run("UPDATE episode_pipelines SET stage='prepare-assets',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), pipeline.id);
  getEpisodePipeline(f.episode.id);
  const childId = newId("spipe"), at = nowIso();
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,progress,message,created_at,updated_at)
    VALUES(?,?,?,?,?,'running','prepare-assets',?,'{}',18,'Private original brief',?,?)`,
  childId, pipeline.id, shot.id, f.episode.id, pipeline.runId, toJson(pipeline.config), at, at);
  const prepared = prepareAssetBriefRequest(item.id); assert(prepared.ok);
  const id = queue(f.text, item.id, "asset-item", { prompt: prepared.request.prompt, options: { assetBriefTask: true,
    assetBriefDeferredApproval: true, assetBriefFeedbackSignature: prepared.request.feedbackSignature,
    pipelineOwner: { pipelineId: pipeline.id, runId: pipeline.runId, shotNodeId: childId } } });
  const preserved = { retryAttempts: { original: { attempts: 2 } }, keyframeRounds: { original: [{ imageLimit: 8, generations: ["paid-1"] }] } };
  run("UPDATE episode_shot_pipelines SET active_job_id=?,state_json=? WHERE id=?", id,
    toJson({ activeAction: "asset-brief", activeTargetId: item.id, assetPhases: { [item.id]: "brief" }, ...preserved }), childId);
  let calls = 0; codex.run = async () => { calls++; return { ok: false, error: failure() }; };
  await tick(undefined, "codex-asset-brief"); assert.equal(getJob(id)?.error?.retryable, false);
  const jobsBefore = all("SELECT * FROM jobs ORDER BY id");
  globalThis.fetch = async (url, options) => {
    const parsed = new URL(String(url)); assert.equal(parsed.origin, "http://private-fixture.invalid");
    assert.equal(options?.method, "POST");
    assert.equal(parsed.pathname, `/api/asset-items/${item.id}/design-brief/${id}`, "Only the exact original result endpoint is allowed; never queue or approve");
    return api.request(parsed.pathname.replace(/^\/api/, ""), options);
  };
  for (let i = 0; i < 4; i++) {
    await tickEpisodePipelines("http://private-fixture.invalid");
    const deadline = Date.now() + 5000;
    while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active));
  }
  const child = get<{ status: string; error_json: string; state_json: string; active_job_id: string }>("SELECT status,error_json,state_json,active_job_id FROM episode_shot_pipelines WHERE id=?", childId)!;
  assert.equal(child.status, "attention", toJson(child)); assert.equal(JSON.parse(child.error_json).retryable, false);
  assert.equal(child.active_job_id, id); assert.equal(calls, 1);
  const state = JSON.parse(child.state_json); assert.deepEqual(state.retryAttempts, preserved.retryAttempts); assert.deepEqual(state.keyframeRounds, preserved.keyframeRounds);
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobsBefore); assert.equal(all("SELECT id FROM assets WHERE asset_item_id=?", item.id).length, 0);
});
