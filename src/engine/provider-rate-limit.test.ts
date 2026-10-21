import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";

assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Run with --import ./scripts/test-runtime-isolation.mjs");
const tempRoot = realpathSync(tmpdir()), directory = mkdtempSync(join(tempRoot, "starforge-manual-qc-immediate-"));
const savedEnv = Object.fromEntries(["NODE_ENV", "KERNEL_DATA_DIR", "CODEX_HOME", "KERNEL_BACKGROUND_AUTOMATION_ENABLED",
  "KERNEL_DISTRIBUTION_AUTOMATION_ENABLED", "KERNEL_JIMENG_AUTO_TAKEOVER"].map(key => [key, process.env[key]]));
Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory, CODEX_HOME: join(directory, "no-live-login"),
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
const { db, get, all, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter, listAdapters } = await import("../providers/adapters/index.ts");
const { createJob, getJob, tick } = await import("./runner.ts");
const { tryAcquireProviderLease, releaseProviderLease, listProviderLeases, listProviderLeaseRequests } = await import("./provider-account-lease.ts");
const { invokeText } = await import("./invoke.ts");
const { startEpisodePipeline } = await import("../pipeline/episode-pipeline.ts");
const { manualKeyframeQcContext, manualKeyframeQcPending, dispatchManualKeyframeQc,
  manualKeyframeQcDispatchSnapshot } = await import("../pipeline/manual-keyframe-qc.ts");
const { getKeyframeImageQc } = await import("../shots/keyframe-image-qc.ts");
const originals = listAdapters().map(adapter => ({ adapter, run: adapter.run, submit: adapter.submit, poll: adapter.poll }));
const originalFetch = globalThis.fetch;
const imageAdapter = getAdapter("codex-image-agent")!, textAdapter = getAdapter("codex-agent")!;
let serial = 0, imageCalls = 0, qcCalls = 0;
async function until(check: () => boolean, reason: string) {
  const deadline = Date.now() + 5000;
  while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert(check(), reason);
}
beforeEach(() => {
  imageCalls = 0; qcCalls = 0;
  globalThis.fetch = async () => assert.fail("Private immediate-QC test forbids network");
  for (const { adapter } of originals) {
    const deny = async (): Promise<never> => assert.fail(`Private test forbids real adapter ${adapter.id}`);
    if (adapter.run) adapter.run = deny;
    if (adapter.submit) adapter.submit = deny;
    if (adapter.poll) adapter.poll = deny;
  }
  imageAdapter.run = async () => {
    imageCalls++;
    const path = join(directory, `private-image-${serial}-${imageCalls}.png`);
    copyFileSync(fileURLToPath(new URL("../../web/public/starforge-hero.png", import.meta.url)), path);
    return { ok: true, output: { kind: "file", path,
      mime: "image/png", width: 768, height: 1024 } };
  };
  textAdapter.run = async (_ctx, request) => {
    if (request.options?.taskRole === "old-private-failure") return { ok: false,
      error: { code: "CODEX_RUN_FAILED", retryable: true, message: "exceeded retry limit, last status: 429 Too Many Requests" } };
    assert.equal(request.options?.taskRole, "keyframe-image-qc"); assert.equal(request.options?.pipelineOwner, undefined);
    qcCalls++;
    return { ok: true, output: { kind: "text", text: toJson({ overall: "pass", score: 99, summary: "私有四格成立",
      hardIssues: [], warnings: [], feedback: "", findings: [], propStates: [] }) } };
  };
});
afterEach(async () => {
  await until(() => manualKeyframeQcDispatchSnapshot().active.length === 0, "Private QC settles before adapter restoration");
  assert.equal(listProviderLeases().length, 0);
  run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')"); run("DELETE FROM provider_account_waiters");
  for (const saved of originals) Object.assign(saved.adapter, { run: saved.run, submit: saved.submit, poll: saved.poll });
  globalThis.fetch = originalFetch;
});
after(() => {
  db.close();
  for (const [key, value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  assert.equal(dirname(directory), tempRoot); assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-manual-qc-immediate-")); rmSync(directory, { recursive: true, force: true });
});
function fixture() {
  const group = `private-immediate-${++serial}`, config = { accountConcurrencyKey: group, accountConcurrency: 1, timeoutMs: 2000 };
  const image = upsertProfile({ id: group + "-image", label: "Private image", capability: "image", adapter: "codex-image-agent", config });
  const review = upsertProfile({ id: group + "-review", label: "Private QC", capability: "text", adapter: "codex-agent", config });
  const drama = createDrama({ title: "人工图立即质检", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, title: "Private E16" });
  const shot = createShot({ episodeId: episode.id, title: "空房", prompt: "无人空房，窗户关闭。",
    keyframePrompt: "四宫格空房，窗户一直关闭，机位逐格靠近。", specJson: toJson({ firstFrame: "空房关闭窗户", lastFrame: "空房关闭窗户" }),
    keyframePanels: ["左上", "右上", "左下", "右下"].map((position, i) => ({ position,
      role: ["First", "过渡1", "过渡2", "Last"][i]!, description: "空房窗户关闭。" })) });
  const parent = startEpisodePipeline(episode.id, { executionMode: "keyframe-gated", runScope: "production",
    autoReviewEnabled: true, reviewProfileId: review.id })!;
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',config_json=?,state_json=? WHERE id=?",
    toJson({ ...parent.config, imageProfileId: image.id, textProfileId: review.id, reviewProfileId: review.id }),
    toJson({ shotSchedulerVersion: 1, shotResumeFence: { runId: parent.runId, allowedCheckpointIds: ["other-only"] },
      keyframeRemediationAttempts: { [shot.id]: { attempts: 4 } }, keyframeRounds: { [shot.id]: [{ id: "original-round", imageLimit: 4,
        generations: [1, 2, 3, 4].map(n => ({ jobId: `old-${n}`, qc: "failed" })) }] } }), parent.id);
  const snapshot = () => get("SELECT * FROM episode_pipelines WHERE id=?", parent.id);
  const context = manualKeyframeQcContext(shot.id); assert(context);
  const automatic = () => {
    const made = createJob({ capability: "image", targetType: "shot", targetId: shot.id, profileId: image.id,
      request: { prompt: "私有自动图", options: { taskRole: "keyframe-image" } } }); assert(made.ok); return made.job.id;
  };
  const manual = () => {
    const made = createJob({ capability: "image", targetType: "shot", targetId: shot.id, profileId: image.id,
      manualKeyframeQc: context, request: { prompt: "人工明确提交的新四宫格", options: { taskRole: "keyframe-image" } } });
    assert(made.ok); return made.job.id;
  };
  const markCooling = (id: string) => run("UPDATE jobs SET attempt=1,error_json=? WHERE id=?", toJson({ code: "CODEX_IMAGE_RATE_LIMITED",
    rateLimit: { receiptAttempt: 1, attempts: 1, maxAttempts: 3, model: "gpt-5.6-sol", nextCheckAt: new Date(Date.now() + 120_000).toISOString() } }), id);
  return { group, image, review, drama, episode, shot, parent, snapshot, automatic, manual, markCooling };
}

test("同账号旧429和旧等待队头不阻挡新人工首发生图，成功后真实durable QC立即进adapter且不推进原4/4流程", async () => {
  const f = fixture(), before = f.snapshot();
  const oldQc = await invokeText({ profileId: f.review.id, prompt: "私有旧失败", requestOptions: { taskRole: "old-private-failure" },
    scope: { dramaId: f.drama.id, targetType: "shot", targetId: f.shot.id, taskRole: "old-private-failure" } }); assert.equal(oldQc.ok, false);
  const oldDurable = all("SELECT * FROM durable_text_invocations");
  const old = f.automatic(), occupied = tryAcquireProviderLease(f.image, { ownerId: "private-live", taskId: "private-live" }); assert(occupied);
  assert.equal(tryAcquireProviderLease(f.image, { ownerId: `worker:${process.pid}`, taskId: old, taskKind: "job" }), null);
  releaseProviderLease(occupied); f.markCooling(old);
  const oldJob = get("SELECT * FROM jobs WHERE id=?", old), manual = f.manual();
  assert.equal((await tick(undefined, "codex-keyframe-image")).did, true);
  assert.equal(getJob(manual)?.status, "succeeded"); assert.equal(getJob(manual)?.attempt, 1); assert.equal(imageCalls, 1);
  assert.equal(getJob(old)?.status, "queued"); assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", old), oldJob);
  assert(!listProviderLeaseRequests().some(row => row.task_id === old), "A cooling task cannot retain a waiting seat ahead of explicit manual work");
  assert.equal(manualKeyframeQcPending(f.shot.id), true); assert.equal(dispatchManualKeyframeQc().started, 1);
  await until(() => qcCalls === 1 && manualKeyframeQcDispatchSnapshot().active.length === 0, "QC enters its real adapter without an account cooldown");
  const asset = get<{ id: string; selected: number }>("SELECT id,selected FROM assets WHERE job_id=?", manual)!;
  assert.equal(getKeyframeImageQc(asset.id)?.status, "passed"); assert.equal(asset.selected, 0);
  assert.equal(manualKeyframeQcPending(f.shot.id), false); assert.equal(dispatchManualKeyframeQc().started, 0);
  assert.deepEqual(f.snapshot(), before); assert.equal(imageCalls, 1); assert.equal(qcCalls, 1);
  assert.deepEqual(all("SELECT * FROM durable_text_invocations ORDER BY rowid LIMIT 1"), oldDurable);
});

test("移除历史账号冷却不赋予伪造/改稿receipt质检权限，原job自己的429日期仍不可绕过", async () => {
  const f = fixture(), old = f.automatic(); f.markCooling(old);
  const forged = createJob({ capability: "image", targetType: "shot", targetId: f.shot.id, profileId: f.image.id,
    request: { prompt: "客户端伪造", options: { manualKeyframeQc: { shotId: f.shot.id, jobId: "forged", requestSignature: "fake" } } } });
  assert(forged.ok);
  assert.equal(JSON.parse(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", forged.job.id)!.input_json).options.manualKeyframeQc, undefined);
  const tampered = f.manual(), row = get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", tampered)!;
  const input = JSON.parse(row.input_json); input.prompt += "另改稿"; run("UPDATE jobs SET input_json=? WHERE id=?", toJson(input), tampered);
  const attempted = f.manual(); f.markCooling(attempted);
  for (let i = 0; i < 3; i++) await tick(undefined, "codex-keyframe-image");
  assert.equal(imageCalls, 2); assert.equal(getJob(forged.job.id)?.status, "succeeded"); assert.equal(getJob(tampered)?.status, "succeeded");
  assert.equal(getJob(attempted)?.status, "queued"); assert.equal(getJob(attempted)?.attempt, 1);
  assert.equal(getJob(old)?.status, "queued"); assert.equal(getJob(old)?.attempt, 1);
  assert.equal(dispatchManualKeyframeQc().started, 0); assert.equal(qcCalls, 0, "Neither forged nor edited request has a valid server QC receipt");
});

test("其他任务没有账号冷却，真实live lease的并发限制仍生效", async () => {
  const f = fixture(), old = f.automatic(); f.markCooling(old);
  const id = f.manual(), live = tryAcquireProviderLease(f.image, { ownerId: "private-live", taskId: "active-original" }); assert(live);
  assert.equal((await tick(undefined, "codex-keyframe-image")).did, false); assert.equal(imageCalls, 0);
  assert.equal(getJob(id)?.attempt, 0); assert.equal(listProviderLeases().length, 1);
  releaseProviderLease(live);
  await tick(undefined, "codex-keyframe-image"); assert.equal(getJob(id)?.status, "succeeded"); assert.equal(imageCalls, 1);
});
