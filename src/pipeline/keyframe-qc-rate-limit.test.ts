import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { Codex } from "@openai/codex-sdk";

assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Run with --import ./scripts/test-runtime-isolation.mjs");
const tempRoot = realpathSync(tmpdir()), directory = mkdtempSync(join(tempRoot, "starforge-qc-rate-limit-"));
const savedEnv = Object.fromEntries(["KERNEL_DATA_DIR", "CODEX_HOME", "NODE_ENV", "KERNEL_BACKGROUND_AUTOMATION_ENABLED",
  "KERNEL_DISTRIBUTION_AUTOMATION_ENABLED", "KERNEL_JIMENG_AUTO_TAKEOVER"].map(key => [key, process.env[key]]));
Object.assign(process.env, { KERNEL_DATA_DIR: directory, CODEX_HOME: join(directory, "private-no-login"), NODE_ENV: "test",
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
const { db, all, get, run, newId, nowIso, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot } = await import("../domain.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter, listAdapters } = await import("../providers/adapters/index.ts");
const { createJob } = await import("../engine/runner.ts");
const { providerAccountCooldownUntil, listProviderLeases } = await import("../engine/provider-account-lease.ts");
const { cancelDurableTextInvocation } = await import("../engine/durable-invoke.ts");
const { startEpisodePipeline, getEpisodePipeline, keyframeInputSignature } = await import("./episode-pipeline.ts");
const { manualKeyframeQcContext, manualKeyframeQcPending, dispatchManualKeyframeQc,
  manualKeyframeQcDispatchSnapshot } = await import("./manual-keyframe-qc.ts");
const { runKeyframeImageQc, getKeyframeImageQc } = await import("../shots/keyframe-image-qc.ts");
const { api } = await import("../api.ts");

const originalAdapters = listAdapters().map(adapter => ({ adapter, run: adapter.run, submit: adapter.submit, poll: adapter.poll }));
const originalFetch = globalThis.fetch, originalStart = Codex.prototype.startThread, originalResume = Codex.prototype.resumeThread;
const text = getAdapter("codex-agent")!;
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type Answer = "legacy429" | "rate-limit" | "pass" | "content-failed" | "timeout";
let serial = 0, calls = 0, unexpectedNetwork = 0;
let answers: Answer[] = [], modelWait: Promise<void> | undefined, modelEntered: (() => void) | undefined;

function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function until(check: () => boolean, label: string) {
  const deadline = Date.now() + 30_000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert(check(), label);
}
function answer(failed = false) {
  const finding = { ruleId: "STORY_STATE", applicability: "applicable", condition: "窗户应保持关闭", severity: "error",
    message: "窗户错误打开", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "窗户明显已打开" }],
    expected: "窗户保持关闭", repair: { action: "rewrite-prompt", instruction: "保持窗户关闭" } };
  return { overall: failed ? "fail" : "pass", score: failed ? 40 : 99, summary: failed ? "窗户状态错误" : "四格状态成立",
    hardIssues: failed ? [finding.message] : [], warnings: [], feedback: failed ? finding.repair.instruction : "",
    findings: failed ? [finding] : [], propStates: [] };
}
beforeEach(() => {
  calls = 0; unexpectedNetwork = 0; answers = []; modelWait = undefined; modelEntered = undefined;
  globalThis.fetch = async () => { unexpectedNetwork++; throw new Error("PRIVATE_QC_TEST_FORBIDS_NETWORK"); };
  Codex.prototype.startThread = Codex.prototype.resumeThread = () => { throw new Error("PRIVATE_QC_TEST_FORBIDS_REAL_CODEX"); };
  for (const { adapter } of originalAdapters) {
    const deny = async (): Promise<never> => { throw new Error(`PRIVATE_QC_TEST_FORBIDS_ADAPTER:${adapter.id}`); };
    if (adapter.run) adapter.run = deny;
    if (adapter.submit) adapter.submit = deny;
    if (adapter.poll) adapter.poll = deny;
  }
  text.run = async (_ctx, request) => {
    assert.equal(request.options?.taskRole, "keyframe-image-qc");
    assert.equal(request.options?.pipelineOwner, undefined, "An audit must not inherit permission to resume the blocked pipeline");
    const next = answers[calls++] ?? "pass";
    modelEntered?.(); if (modelWait) await modelWait;
    if (next === "legacy429") return { ok: false, error: { code: "CODEX_RUN_FAILED", retryable: true,
      message: "Codex invocation failed: exceeded retry limit, last status: 429 Too Many Requests" } };
    if (next === "rate-limit") return { ok: false, error: { code: "CODEX_RATE_LIMITED", retryable: true,
      message: "Upstream 429 Too Many Requests", rateLimit: { nextCheckAt: new Date(Date.now() + 60_000).toISOString() } } };
    if (next === "timeout") return { ok: false, error: { code: "CODEX_TIMEOUT", retryable: true, message: "Private technical timeout" } };
    return { ok: true, output: { kind: "text", text: toJson(answer(next === "content-failed")) } };
  };
});
afterEach(async () => {
  // These are exclusively this file's private records. Clean up a failed test's
  // queued call before restoring adapter methods; never wait out a live cooldown.
  for (const row of all<{ id: string }>("SELECT id FROM durable_text_invocations WHERE status IN ('queued','running')")) cancelDurableTextInvocation(row.id);
  await until(() => manualKeyframeQcDispatchSnapshot().active.length === 0, "Private dispatchers settle");
  await until(() => listProviderLeases().length === 0, "Private invocation releases its actual account lease");
  assert.equal(unexpectedNetwork, 0);
  run("UPDATE jobs SET status='cancelled'");
  run("DELETE FROM provider_account_waiters");
  globalThis.fetch = originalFetch; Codex.prototype.startThread = originalStart; Codex.prototype.resumeThread = originalResume;
  for (const saved of originalAdapters) Object.assign(saved.adapter, { run: saved.run, submit: saved.submit, poll: saved.poll });
});
after(() => {
  db.close();
  for (const [key, value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  assert.equal(dirname(directory), tempRoot); assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-qc-rate-limit-")); rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const group = `private-qc-rate-${++serial}`;
  const review = upsertProfile({ id: `${group}-review`, label: "Private visual QC", capability: "text", adapter: "codex-agent", enabled: true,
    config: { model: "gpt-5.6-sol", accountConcurrencyKey: group, accountConcurrency: 1, timeoutMs: 5000 } });
  const image = upsertProfile({ id: `${group}-image`, label: "Original private image account", capability: "image", adapter: "codex-image-agent", enabled: true,
    config: { model: "gpt-5.6-sol", accountConcurrencyKey: group, accountConcurrency: 1 } });
  const drama = createDrama({ title: "原图QC429隔离集成", enginePreferences: { automationMode: "codex",
    "kernel.engine.pipeline.image-attempt-limit": "4" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E16", title: "未来禁令" });
  const shot = createShot({ episodeId: episode.id, code: "SH004", title: "空房", prompt: "空房，关闭的窗户保持关闭。",
    keyframePrompt: "左上：空房关闭窗户。右上：镜头靠近。左下：窗户仍关闭。右下：保持关闭。",
    keyframePanels: ["左上", "右上", "左下", "右下"].map((position, i) => ({ position,
      role: ["First", "过渡1", "过渡2", "Last"][i]!, description: "空房窗户始终关闭。" })),
    specJson: toJson({ firstFrame: "空房关闭窗户", lastFrame: "空房窗户保持关闭" }) });
  const parent = startEpisodePipeline(episode.id, { executionMode: "keyframe-gated", autoReviewEnabled: true })!;
  const config = { ...parent.config, reviewProfileId: review.id, textProfileId: review.id, imageProfileId: image.id };
  run("UPDATE episode_pipelines SET config_json=?,stage='generate-keyframes',state_json=? WHERE id=?", toJson(config),
    toJson({ shotSchedulerVersion: 1 }), parent.id);
  getEpisodePipeline(episode.id, true); // Initialize the real child checkpoint schema in this private fixture.
  const childId = newId("spipe"), at = nowIso(), signature = keyframeInputSignature(getShot(shot.id)!);
  const generations = Array.from({ length: 4 }, () => {
    const id = newId("job");
    run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,output_json,cost_micros,created_at,finished_at)
      VALUES(?,?,'image',?,?,'shot',?,?,'succeeded','{}',50000,?,?)`, id, drama.id, image.id, toJson(image), shot.id,
    toJson({ prompt: "原自动生图", options: { pipelineOwner: { pipelineId: parent.id, runId: parent.runId, shotNodeId: childId } } }), at, at);
    return { jobId: id, inputSignature: signature, qc: "failed" };
  });
  const error = toJson({ code: "KEYFRAME_IMAGE_ROUND_EXHAUSTED", message: "原生图4/4已耗尽" });
  const state = { keyframeRounds: { [shot.id]: [{ id: newId("round"), imageLimit: 4, replanLimit: 4,
    replanBaseline: 0, startedAt: at, generations }] }, keyframeRemediationAttempts: { [shot.id]: { attempts: 4 } } };
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,
    active_job_id,progress,message,error_json,created_at,updated_at) VALUES(?,?,?,?,?,'attention','generate-keyframes',?,?,NULL,40,'原人工停点',?,?,?)`,
  childId, parent.id, shot.id, episode.id, parent.runId, toJson(config), toJson(state), error, at, at);
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',error_json=?,state_json=? WHERE id=?", error,
    toJson({ shotSchedulerVersion: 1, shotResumeFence: { runId: parent.runId, allowedCheckpointIds: ["another-allowed-checkpoint"] } }), parent.id);
  const context = manualKeyframeQcContext(shot.id); assert(context);
  const made = createJob({ capability: "image", profileId: image.id, targetType: "shot", targetId: shot.id,
    manualKeyframeQc: context, request: { prompt: "用户明确提交的当前四宫格", options: { taskRole: "keyframe-image" } } });
  assert(made.ok);
  const path = join(directory, `${newId("candidate")}.png`); copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
  const bytes = readFileSync(path), asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path,
    width: 768, height: 1024, bytes: bytes.length, sha256: hash(bytes) });
  run("UPDATE assets SET job_id=? WHERE id=?", made.job.id, asset.id);
  run("UPDATE jobs SET status='succeeded',attempt=1,cost_micros=123456,output_json=?,finished_at=? WHERE id=?",
    toJson({ kind: "file", path, assetId: asset.id }), at, made.job.id);
  const snapshot = () => ({ parent: get("SELECT * FROM episode_pipelines WHERE id=?", parent.id),
    children: all("SELECT * FROM episode_shot_pipelines WHERE parent_pipeline_id=? ORDER BY id", parent.id),
    imageJobs: all("SELECT * FROM jobs WHERE drama_id=? AND capability='image' ORDER BY id", drama.id),
    imageAssets: all("SELECT * FROM assets WHERE shot_id=? AND kind='image' ORDER BY id", shot.id), fileSha256: hash(readFileSync(path)) });
  return { drama, episode, shot, review, image, asset, jobId: made.job.id, snapshot };
}
type Fixture = ReturnType<typeof fixture>;
function invocations(f: Fixture) {
  return all<{ id: string; status: string; attempt: number; result_json: string; finished_at: number }>(`SELECT id,status,attempt,result_json,finished_at
    FROM durable_text_invocations WHERE json_extract(scope_json,'$.targetId')=? AND json_extract(scope_json,'$.taskRole')='keyframe-image-qc'
    ORDER BY created_at,rowid`, f.shot.id);
}
function qcError(f: Fixture) { return getKeyframeImageQc(f.asset.id)!.error!; }
function due(f: Fixture) {
  const q = get<{ error_json: string }>("SELECT error_json FROM keyframe_image_qc WHERE asset_id=?", f.asset.id)!;
  const error = JSON.parse(q.error_json);
  if (error.manualAutoQc?.nextCheckAt) error.manualAutoQc.nextCheckAt = "1970-01-01T00:00:00.000Z";
  if (error.rateLimit?.nextCheckAt) error.rateLimit.nextCheckAt = "1970-01-01T00:00:00.000Z";
  run("UPDATE keyframe_image_qc SET error_json=? WHERE asset_id=?", toJson(error), f.asset.id);
  for (const row of invocations(f).filter(row => row.status === "failed")) {
    const result = JSON.parse(row.result_json);
    if (result.error?.rateLimit?.nextCheckAt) result.error.rateLimit.nextCheckAt = "1970-01-01T00:00:00.000Z";
    // Advance only private cooldown evidence, never counters, costs or the real clock.
    run("UPDATE durable_text_invocations SET result_json=?,finished_at=? WHERE id=?", toJson(result), Date.now() - 180_000, row.id);
  }
  assert.equal(providerAccountCooldownUntil(f.review), null);
}
async function dispatchOne(f: Fixture) {
  let started = 0;
  for (let i = 0; i < 3 && !started; i++) started += dispatchManualKeyframeQc().started;
  assert.equal(started, 1, "Exactly the eligible current image is dispatched");
  await until(() => manualKeyframeQcDispatchSnapshot().active.length === 0, "Real QC and durable adapter settle");
  assert.equal(listProviderLeases().length, 0);
  assert(invocations(f).every(row => row.status !== "queued" && row.status !== "running"));
}

for (const first of ["legacy429", "rate-limit"] as const) test(`${first}经过真实durable调用持久冷却60秒；重复dispatch零调用，到期新invocation只复审原图通过`, async () => {
  const f = fixture(), original = f.snapshot(); answers = [first, "pass"];
  assert.equal(manualKeyframeQcPending(f.shot.id), true);
  await dispatchOne(f);
  assert.equal(calls, 1); assert.equal(getKeyframeImageQc(f.asset.id)?.status, "error");
  const error = qcError(f); assert.equal(error.manualAutoQc?.attempts, 1);
  assert(Date.parse(error.manualAutoQc!.nextCheckAt!) >= Date.now() + 55_000);
  if (first === "rate-limit") assert(Date.parse(error.rateLimit!.nextCheckAt) >= Date.now() + 55_000);
  assert((providerAccountCooldownUntil(f.review) ?? 0) >= Date.now() + 55_000);
  assert.equal(providerAccountCooldownUntil(f.review), providerAccountCooldownUntil(f.image), "Visual text and image jobs share the same account cooldown");
  const firstCall = invocations(f)[0]; assert.equal(firstCall.status, "failed"); assert.equal(firstCall.attempt, 1);
  for (let i = 0; i < 4; i++) assert.equal(dispatchManualKeyframeQc().started, 0);
  assert.equal(calls, 1); assert.equal(manualKeyframeQcPending(f.shot.id), true);
  const response = await api.request(`/shots/${f.shot.id}`); assert.equal(response.status, 200);
  assert.equal((await response.json()).manualKeyframeQcPending, true);
  assert.deepEqual(f.snapshot(), original);
  due(f); await dispatchOne(f);
  assert.equal(calls, 2); assert.equal(getKeyframeImageQc(f.asset.id)?.status, "passed");
  assert.equal(manualKeyframeQcPending(f.shot.id), false);
  const records = invocations(f); assert.equal(records.length, 2); assert.notEqual(records[0].id, records[1].id);
  assert.equal(records[0].status, "failed"); assert.equal(records[1].status, "succeeded");
  assert.deepEqual(f.snapshot(), original, "QC cannot draw, select, resume or replenish the original four paid attempts");
});

test("三次真实429保持原图/全部图像任务及4次预算；60/120退避到3后停止，人工force重审仍保留auto3", async () => {
  const f = fixture(), original = f.snapshot(); answers = ["rate-limit", "legacy429", "rate-limit", "timeout"];
  for (let attempt = 1; attempt <= 3; attempt++) {
    await dispatchOne(f); assert.equal(calls, attempt); assert.equal(invocations(f).length, attempt);
    const error = qcError(f); assert.equal(error.manualAutoQc?.attempts, attempt); assert.equal(error.manualAutoQc?.jobId, f.jobId);
    assert.equal(getKeyframeImageQc(f.asset.id)?.status, "error"); assert.deepEqual(f.snapshot(), original);
    if (attempt < 3) {
      assert(Date.parse(error.manualAutoQc!.nextCheckAt!) >= Date.now() + (attempt === 1 ? 55_000 : 115_000));
      assert.equal(manualKeyframeQcPending(f.shot.id), true); assert.equal(dispatchManualKeyframeQc().started, 0); due(f);
    }
  }
  assert.equal(qcError(f).manualAutoQc?.nextCheckAt, undefined); assert.equal(manualKeyframeQcPending(f.shot.id), false);
  for (let i = 0; i < 4; i++) assert.equal(dispatchManualKeyframeQc().started, 0);
  assert.equal(calls, 3);
  due(f);
  const forced = await runKeyframeImageQc(f.shot.id, f.asset.id, { profileId: f.review.id, force: true });
  assert.equal(calls, 4); assert.equal(forced.status, "error"); assert.equal(forced.error?.code, "CODEX_TIMEOUT");
  assert.equal(forced.error?.manualAutoQc?.attempts, 3); assert.equal(forced.error?.manualAutoQc?.nextCheckAt, undefined);
  assert.equal(manualKeyframeQcPending(f.shot.id), false); assert.equal(dispatchManualKeyframeQc().started, 0);
  assert.deepEqual(f.snapshot(), original);
});

test("正常内容failed保持内容结论且不自动复审或重画", async () => {
  const f = fixture(), original = f.snapshot(); answers = ["content-failed", "pass"];
  await dispatchOne(f); const qc = getKeyframeImageQc(f.asset.id)!;
  assert.equal(qc.status, "failed"); assert.equal(qc.report?.overall, "fail"); assert.equal(qc.error, null);
  for (let i = 0; i < 4; i++) assert.equal(dispatchManualKeyframeQc().started, 0);
  assert.equal(calls, 1); assert.equal(invocations(f).length, 1); assert.equal(manualKeyframeQcPending(f.shot.id), false);
  assert.deepEqual(f.snapshot(), original);
});

test("真实API把有效QC技术error保存为200oktrue业务回执，等待期间GET显示running，不制造网络不确定写", async () => {
  const f = fixture(), original = f.snapshot(), entered = deferred(), release = deferred();
  answers = ["timeout"]; modelWait = release.promise; modelEntered = entered.resolve;
  const pending = Promise.resolve(api.request(`/shots/${f.shot.id}/assets/${f.asset.id}/keyframe-qc`, { method: "POST",
    headers: { "content-type": "application/json" }, body: toJson({ profileId: f.review.id, force: true }) }));
  try {
    await Promise.race([entered.promise, pending.then(() => { throw new Error("API returned before the private durable adapter was entered"); })]);
    assert.equal(getKeyframeImageQc(f.asset.id)?.status, "running");
    const during = await api.request(`/shots/${f.shot.id}`); assert.equal(during.status, 200);
    assert.equal((await during.json()).manualKeyframeQcPending, true);
  } finally { release.resolve(); }
  const response = await pending, body = await response.json();
  assert.equal(response.status, 200); assert.equal(body.ok, true); assert.equal(body.qc.status, "error");
  assert.equal(body.qc.error.code, "CODEX_TIMEOUT"); assert.equal(body.qc.assetId, f.asset.id); assert.equal(calls, 1);
  assert.deepEqual(f.snapshot(), original);
});
