import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import type { ProviderProfile } from "../providers/types.ts";
import { FairScheduler } from "./fair-scheduler.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-runner-reliability-"));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED = "0";
const { db, run, get, all, toJson } = await import("../db.ts");
const { createDrama, createEpisode } = await import("../domain.ts");
const { createAssetItem, getAssetItem } = await import("../assets/asset-items.ts");
const { prepareAssetBriefRequest } = await import("../assets/brief-writer.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { createJob, getJob, tick, recoverInterruptedLocalJobs, configureWorkerLaneCapacity, cancelQueuedJob } = await import("./runner.ts");
const { invokeText } = await import("./invoke.ts");
const { listDurableTextInvocations } = await import("./durable-invoke.ts");
const { listProviderLeases, listProviderLeaseRequests, tryAcquireProviderLease, releaseProviderLease, cancelProviderLeaseRequest } = await import("./provider-account-lease.ts");
const { listMediaWork } = await import("../runtime/media-work.ts");
const { withJobBusinessOwner } = await import("./job-business-owner.ts");
const codex = getAdapter("codex-agent")!, image = getAdapter("codex-image-agent")!, browser = getAdapter("jimeng-browser")!;
const originals = [codex, image, browser].map((adapter) => ({ adapter, run: adapter.run, submit: adapter.submit, poll: adapter.poll }));
let serial = 0, jobOrder = 0;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
async function until(condition: () => boolean) { const deadline = Date.now() + 3000; while (!condition()) { if (Date.now() > deadline) throw new Error("fixture timed out"); await delay(5); } }
function fixture() {
  const group = `runner-fixture-${++serial}`;
  const text = upsertProfile({ id: `${group}-text`, label: "测试 Codex", capability: "text", adapter: "codex-agent",
    config: { accountConcurrencyKey: group, accountConcurrency: 1, timeoutMs: 5000 } });
  const picture = upsertProfile({ id: `${group}-image`, label: "测试图片", capability: "image", adapter: "codex-image-agent",
    config: { accountConcurrencyKey: group, accountConcurrency: 1, timeoutMs: 5000 } });
  const video = upsertProfile({ id: `${group}-video`, label: "测试即梦", capability: "video", adapter: "jimeng-browser",
    config: { accountConcurrencyKey: `${group}-browser`, accountConcurrency: 2 } });
  const first = createDrama({ title: `${group}-甲`, enginePreferences: { automationMode: "codex" } });
  const second = createDrama({ title: `${group}-乙`, enginePreferences: { automationMode: "codex" } });
  const a = createEpisode({ dramaId: first.id, code: "E01", title: "甲集" });
  const b = createEpisode({ dramaId: second.id, code: "E01", title: "乙集" });
  return { text, picture, video, first, second, a, b };
}
function queue(profile: ProviderProfile, targetId: string, prompt: string, options: Record<string, unknown> = {}, targetType: "episode" | "asset-item" = "episode") {
  const result = createJob({ capability: profile.capability, profileId: profile.id, targetType, targetId, request: { prompt, options } });
  assert.ok(result.ok, JSON.stringify(result));
  run("UPDATE jobs SET created_at=? WHERE id=?", new Date(++jobOrder * 1000).toISOString(), result.job.id);
  return result.job.id;
}
afterEach(async () => {
  configureWorkerLaneCapacity({});
  for (const saved of originals) Object.assign(saved.adapter, { run: saved.run, submit: saved.submit, poll: saved.poll });
  await until(() => listProviderLeases().length === 0);
  run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");
  run("DELETE FROM provider_account_waiters");
});
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("实际 runner 按剧轮转：单剧旧积压不能耗尽另一部剧同账号名额", async () => {
  const f = fixture(), calls: string[] = [];
  codex.run = async (_ctx, request) => { calls.push(request.prompt); return { ok: true, output: { kind: "text", text: "ok" } }; };
  queue(f.text, f.a.id, "甲1"); queue(f.text, f.a.id, "甲2"); queue(f.text, f.a.id, "甲3"); queue(f.text, f.b.id, "乙1");
  await tick(undefined, "codex-analysis"); await tick(undefined, "codex-analysis"); await tick(undefined, "codex-analysis");
  assert.deepEqual(calls, ["甲1", "乙1", "甲2"]);
});

test("同账号跨 lane 轮转，固定唤醒顺序不能让生图通道一直插在另一剧文本前面", async () => {
  const f = fixture(), calls: string[] = [];
  image.run = codex.run = async (_ctx, request) => { calls.push(request.prompt); return { ok: true, output: { kind: "text", text: "ok" } }; };
  queue(f.picture, f.a.id, "甲图1"); queue(f.picture, f.a.id, "甲图2"); queue(f.text, f.b.id, "乙分析");
  await tick(undefined, "codex-keyframe-image");
  assert.equal((await tick(undefined, "codex-keyframe-image")).did, false);
  await tick(undefined, "codex-analysis"); await tick(undefined, "codex-keyframe-image");
  assert.deepEqual(calls, ["甲图1", "乙分析", "甲图2"]);
});

test("置顶保留优先但有界：连续两次置顶后普通任务也得到推进", async () => {
  const f = fixture(), calls: string[] = [];
  codex.run = async (_ctx, request) => { calls.push(request.prompt); return { ok: true, output: { kind: "text", text: "ok" } }; };
  for (const name of ["置顶1", "置顶2", "置顶3"]) run("UPDATE jobs SET priority=1,prioritized_at='2026-01-01' WHERE id=?", queue(f.text, f.a.id, name));
  queue(f.text, f.b.id, "普通");
  await tick(); await tick(); await tick();
  assert.deepEqual(calls, ["置顶1", "置顶2", "普通"]);
});

test("公平队首 lane 已满时借让空余通道，不能因为公平性反而空置账号名额", async () => {
  const f = fixture(), released = deferred<void>(); let busy = false; const calls: string[] = [];
  const text = upsertProfile({ ...f.text, config: { ...f.text.config, accountConcurrency: 2 } });
  const picture = upsertProfile({ ...f.picture, config: { ...f.picture.config, accountConcurrency: 2 } });
  configureWorkerLaneCapacity({ "codex-analysis": 1, "codex-keyframe-image": 2 });
  codex.run = async (_ctx, request) => { calls.push(request.prompt); if (request.prompt === "长分析") { busy = true; await released.promise; } return { ok: true, output: { kind: "text", text: "ok" } }; };
  image.run = async (_ctx, request) => { calls.push(request.prompt); return { ok: true, output: { kind: "text", text: "ok" } }; };
  queue(text, f.a.id, "长分析"); const pending = tick(undefined, "codex-analysis"); await until(() => busy);
  queue(text, f.b.id, "公平分析队首"); queue(picture, f.a.id, "可利用的图片通道");
  const borrowed = await tick(undefined, "codex-keyframe-image"); assert.ok(borrowed.did);
  assert.deepEqual(calls, ["长分析", "可利用的图片通道"]);
  released.resolve(); await pending; await tick(undefined, "codex-analysis");
  assert.equal(calls.at(-1), "公平分析队首");
});

test("持续 queued 与长时间 poll 双向轮转，已提交作品会回收且新任务仍可入场", async () => {
  const f = fixture(), calls: string[] = [];
  browser.submit = async (ctx) => { calls.push("submit"); return { ok: true, output: { taskId: `remote-${ctx.jobId}` } }; };
  browser.poll = async () => { calls.push("poll"); return { ok: true, output: { done: false, progress: 0.5 } }; };
  for (let i = 0; i < 10; i++) queue(f.video, f.a.id, `排队${i}`);
  const running = queue(f.video, f.b.id, "已提交");
  run("UPDATE jobs SET status='running',remote_task_id='remote-existing',attempt=1,started_at='1970-01-01' WHERE id=?", running);
  for (let i = 0; i < 6; i++) await tick(undefined, "browser-automation");
  assert.equal(calls.filter((kind) => kind === "submit").length, 3);
  assert.equal(calls.filter((kind) => kind === "poll").length, 3);
  for (let i = 1; i < calls.length; i++) assert.notEqual(calls[i], calls[i - 1]);
});

test("同步 runner 与即时审核共享真实账号名额；排队审核不计入执行超时", async () => {
  const f = fixture(), released = deferred<void>(); let calls = 0;
  codex.run = async (_ctx, request) => { calls++; if (request.prompt === "占用") await released.promise; return { ok: true, output: { kind: "text", text: "ok" } }; };
  queue(f.text, f.a.id, "占用"); const work = tick(); await until(() => calls === 1);
  const review = invokeText({ prompt: "审核", profileId: f.text.id, timeoutMs: 30, queueTimeoutMs: 1000,
    scope: { dramaId: f.second.id, targetType: "episode", targetId: f.b.id, taskRole: "fixture-qc" } });
  await delay(100); assert.equal(calls, 1);
  assert.equal(listDurableTextInvocations({ dramaId: f.second.id })[0].status, "queued");
  released.resolve(); await work; assert.equal((await review).ok, true); assert.equal(calls, 2);
});

test("持久 FIFO：连续即时审核不能抢走已排队 runner 的账号名额，置顶变更也不能藏住旧队首", async () => {
  const f = fixture(), calls: string[] = [];
  codex.run = async (_ctx, request) => { calls.push(request.prompt); return { ok: true, output: { kind: "text", text: "ok" } }; };
  const blocker = tryAcquireProviderLease(f.text, { ownerId: "fixture", taskId: "fairness-blocker" }); assert.ok(blocker);
  const oldest = queue(f.text, f.a.id, "排队生成");
  assert.equal((await tick()).did, false);
  const sequence = listProviderLeaseRequests().find((request) => request.task_id === oldest)?.sequence; assert.ok(sequence);
  const reviews = Array.from({ length: 4 }, (_, i) => invokeText({ prompt: `即时审核${i}`, profileId: f.text.id, queueTimeoutMs: 5000 }));
  await until(() => listProviderLeaseRequests().length === 5);
  const pinned = queue(f.text, f.b.id, "后到置顶"); run("UPDATE jobs SET priority=1 WHERE id=?", pinned);
  releaseProviderLease(blocker);
  await delay(300); assert.equal(calls.length, 0, "较快轮询的审核必须把空槽留给更早的生成请求");
  await tick(); assert.equal(calls[0], "排队生成");
  assert.equal(listProviderLeaseRequests().some((request) => request.task_id === oldest), false);
  assert.ok((await Promise.all(reviews)).every((result) => result.ok));
  assert.deepEqual(calls.slice(1), ["即时审核0", "即时审核1", "即时审核2", "即时审核3"]);
  await tick(); assert.equal(calls.at(-1), "后到置顶");
});

test("持久 FIFO：早到审核也不能被持续生成插队；取消等待只撤下 waiter 不撤运行租约", async () => {
  const f = fixture(), calls: string[] = [];
  codex.run = async (_ctx, request) => { calls.push(request.prompt); return { ok: true, output: { kind: "text", text: "ok" } }; };
  const blocker = tryAcquireProviderLease(f.text, { ownerId: "fixture", taskId: "reverse-fairness-blocker" }); assert.ok(blocker);
  const review = invokeText({ prompt: "较早审核", profileId: f.text.id, queueTimeoutMs: 5000 });
  await until(() => listProviderLeaseRequests().length === 1);
  const cancelled = queue(f.text, f.a.id, "撤销等待"); await tick();
  assert.ok(listProviderLeaseRequests().some((request) => request.task_id === cancelled));
  assert.equal(cancelQueuedJob(cancelled).ok, true);
  assert.equal(listProviderLeaseRequests().some((request) => request.task_id === cancelled), false);
  assert.equal(listProviderLeases().length, 1, "取消等待不能释放活 adapter 持有的租约");
  queue(f.text, f.a.id, "生成1"); queue(f.text, f.b.id, "生成2"); await tick();
  releaseProviderLease(blocker);
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(calls.length, 0, "快速 runner 不能越过更早审核");
  assert.equal((await review).ok, true); assert.equal(calls[0], "较早审核");
  await tick(); await tick(); assert.equal(calls.length, 3);
});

test("FIFO 空位按序保留：多容量不超额，慢轮询旧请求重试保持原位", () => {
  const f = fixture();
  const profile = { ...f.text, config: { ...f.text.config, accountConcurrency: 2 } };
  const a = tryAcquireProviderLease(profile, { ownerId: "fixture", taskId: "capacity-a" }); assert.ok(a);
  const b = tryAcquireProviderLease(profile, { ownerId: "fixture", taskId: "capacity-b" }); assert.ok(b);
  assert.equal(tryAcquireProviderLease(profile, { ownerId: "fixture", taskId: "capacity-old" }), null);
  const original = listProviderLeaseRequests()[0].sequence;
  assert.equal(tryAcquireProviderLease(profile, { ownerId: "fixture", taskId: "capacity-later" }), null);
  assert.equal(tryAcquireProviderLease(profile, { ownerId: "fixture", taskId: "capacity-old" }), null);
  assert.equal(listProviderLeaseRequests()[0].sequence, original);
  releaseProviderLease(a);
  assert.equal(tryAcquireProviderLease(profile, { ownerId: "fixture", taskId: "capacity-later" }), null, "仅剩的一席必须留给旧请求");
  const old = tryAcquireProviderLease(profile, { ownerId: "fixture", taskId: "capacity-old" }); assert.ok(old);
  assert.equal(listProviderLeases().length, 2);
  releaseProviderLease(b);
  const later = tryAcquireProviderLease(profile, { ownerId: "fixture", taskId: "capacity-later" }); assert.ok(later);
  releaseProviderLease(old); releaseProviderLease(later);
});

test("FIFO 清理过期/死 owner/暂停请求，不让无活任务的队首挡住其他调用", async () => {
  const f = fixture(), blocker = tryAcquireProviderLease(f.text, { ownerId: "fixture", taskId: "cleanup-blocker" }); assert.ok(blocker);
  const pipelineId = `fairness-parent-${serial}`, runId = "fairness-run";
  run("INSERT INTO episode_pipelines(id,episode_id,run_id,status,created_at,updated_at) VALUES (?,?,?,'running','now','now')", pipelineId, f.a.id, runId);
  const paused = withJobBusinessOwner({ pipelineId, runId }, () => queue(f.text, f.a.id, "将暂停的请求"));
  await tick(); assert.equal(listProviderLeaseRequests()[0].task_id, paused);
  run("UPDATE episode_pipelines SET status='paused' WHERE id=?", pipelineId);
  assert.equal(listProviderLeaseRequests().length, 0, "暂停业务不保留账号席位");
  assert.equal(tryAcquireProviderLease(f.text, { ownerId: "fixture", taskId: "expired-waiter" }), null);
  run("UPDATE provider_account_waiters SET expires_at=0 WHERE task_id='expired-waiter'");
  assert.equal(listProviderLeaseRequests().length, 0);
  assert.equal(tryAcquireProviderLease(f.text, { ownerId: "fixture", taskId: "dead-waiter" }), null);
  run("UPDATE provider_account_waiters SET process_id=2147483647 WHERE task_id='dead-waiter'");
  assert.equal(listProviderLeaseRequests().length, 0);
  assert.equal(tryAcquireProviderLease(f.text, { ownerId: "fixture", taskId: "cancelled-waiter" }), null);
  cancelProviderLeaseRequest("cancelled-waiter");
  assert.equal(listProviderLeaseRequests().length, 0);
  releaseProviderLease(blocker);
  const next = tryAcquireProviderLease(f.text, { ownerId: "fixture", taskId: "new-runnable" }); assert.ok(next); releaseProviderLease(next);
});

test("同账号配置容量不同取保守值；窄容量请求不能被宽容量后到者越过", () => {
  const f = fixture(), wide = { ...f.text, config: { ...f.text.config, accountConcurrency: 2 } };
  const a = tryAcquireProviderLease(wide, { ownerId: "fixture", taskId: "mixed-a" }); assert.ok(a);
  const b = tryAcquireProviderLease(wide, { ownerId: "fixture", taskId: "mixed-b" }); assert.ok(b);
  assert.equal(tryAcquireProviderLease(f.text, { ownerId: "fixture", taskId: "mixed-narrow" }), null);
  releaseProviderLease(a);
  assert.equal(tryAcquireProviderLease(wide, { ownerId: "fixture", taskId: "mixed-wide-late" }), null);
  assert.equal(tryAcquireProviderLease(f.text, { ownerId: "fixture", taskId: "mixed-narrow" }), null);
  releaseProviderLease(b);
  const narrow = tryAcquireProviderLease(f.text, { ownerId: "fixture", taskId: "mixed-narrow" }); assert.ok(narrow);
  assert.equal(tryAcquireProviderLease(wide, { ownerId: "fixture", taskId: "mixed-wide-late" }), null);
  releaseProviderLease(narrow);
  const later = tryAcquireProviderLease(wide, { ownerId: "fixture", taskId: "mixed-wide-late" }); assert.ok(later); releaseProviderLease(later);
});

test("async submit 也持有执行 owner：另一轮恢复不能将尚在提交的任务误排队", async () => {
  const f = fixture(), released = deferred<void>(); let calls = 0;
  browser.submit = async () => { calls++; await released.promise; return { ok: true, output: { taskId: "remote-original" } }; };
  const id = queue(f.video, f.a.id, "异步提交"); const pending = tick(undefined, "browser-automation");
  await until(() => calls === 1);
  assert.equal(recoverInterruptedLocalJobs(), 0); assert.equal(getJob(id)?.status, "running");
  assert.equal((await tick(undefined, "browser-automation")).did, false);
  released.resolve(); await pending;
  assert.equal(get<{ remote_task_id: string }>("SELECT remote_task_id FROM jobs WHERE id=?", id)?.remote_task_id, "remote-original");
});

test("真实 runner assetBriefDeferredApproval 保存候选但不得提前审批，普通日常任务仍兼容", async () => {
  const f = fixture();
  const item = createAssetItem({ dramaId: f.first.id, kind: "prop", entityCode: "SWORD", entityName: "短剑", itemType: "prop-master", title: "短剑", prompt: "原来设定" });
  const prepared = prepareAssetBriefRequest(item.id); assert.ok(prepared.ok);
  const brief = { visualIdentity: "宽厚短剑", artDirection: "古风写实", materialsAndPalette: "青铜剑柄", atmosphere: "中性展示", usageContext: "持剑",
    consistencyRules: ["保持宽厚短剑"], prompt: "宽厚短剑完整居中展示，青铜色剑柄，冷灰金属剑身，保持紧凑而稳定的形体比例。侧面与正面轮廓清晰，哑光金属呈现自然细腻的铸造质感，中性柔光，干净背景，不绑定单镜剧情，不出现人物或手部，古风写实风格。", negativePrompt: "文字水印", warnings: [] };
  codex.run = async () => ({ ok: true, output: { kind: "text", text: JSON.stringify(brief) } });
  const options = { assetBriefTask: true, assetBriefFeedbackSignature: prepared.request.feedbackSignature };
  const deferredId = queue(f.text, item.id, prepared.request.prompt, { ...options, assetBriefDeferredApproval: true }, "asset-item");
  await tick(undefined, "codex-asset-brief");
  assert.equal(getJob(deferredId)?.status, "succeeded"); assert.ok(getJob(deferredId)?.output?.text);
  assert.equal(getAssetItem(item.id)?.prompt, "原来设定");
  queue(f.text, item.id, prepared.request.prompt, options, "asset-item"); await tick(undefined, "codex-asset-brief");
  assert.equal(getAssetItem(item.id)?.prompt, brief.prompt);
});

test("取消后的同步晚到成功/失败不写产物、不假报成功，也不复活任务", async () => {
  const f = fixture();
  for (const success of [true, false]) {
    const released = deferred<void>(); let started = false;
    codex.run = async () => { started = true; await released.promise; return success
      ? { ok: true, output: { kind: "file", path: join(directory, "late-should-not-be-read.png") } }
      : { ok: false, error: { code: "OLD_FAILURE", message: "旧错误" } }; };
    const id = queue(f.text, f.a.id, `取消${success}`); const pending = tick(); await until(() => started);
    run("UPDATE jobs SET status='cancelled',finished_at='2026-01-01' WHERE id=?", id); released.resolve();
    const result = await pending; assert.ok(result.did); assert.equal(result.status, "cancelled");
    assert.equal(getJob(id)?.output, null); assert.equal(getJob(id)?.error, null);
    assert.equal(all("SELECT id FROM assets WHERE job_id=?", id).length, 0);
  }
});

test("旧 attempt 的成功/失败不得覆盖已经重开的新一轮", async () => {
  const f = fixture();
  for (const success of [true, false]) {
    const released = deferred<void>(); let started = false;
    codex.run = async () => { started = true; await released.promise; return success
      ? { ok: true, output: { kind: "text", text: "旧结果" } }
      : { ok: false, error: { code: "OLD_FAILURE", message: "旧错误" } }; };
    const id = queue(f.text, f.a.id, `换轮${success}`); const pending = tick(); await until(() => started);
    run("UPDATE jobs SET attempt=attempt+1,progress=0.6,output_json=? WHERE id=?", toJson({ kind: "text", text: "新轮检查点" }), id);
    released.resolve(); const result = await pending; assert.ok(result.did); assert.equal(result.status, "running");
    assert.equal(getJob(id)?.output?.text, "新轮检查点"); assert.equal(getJob(id)?.error, null); assert.equal(getJob(id)?.progress, 0.6);
    run("UPDATE jobs SET status='cancelled' WHERE id=?", id);
  }
});

test("异步提交后取消保留远端 receipt 不复活；旧 poll 不能覆写进度或产物", async () => {
  const f = fixture(), submitted = deferred<void>(); let started = false;
  browser.submit = async () => { started = true; await submitted.promise; return { ok: true, output: { taskId: "paid-receipt" } }; };
  const id = queue(f.video, f.a.id, "提交中取消"), pending = tick(undefined, "browser-automation"); await until(() => started);
  run("UPDATE jobs SET status='cancelled',progress=NULL WHERE id=?", id); submitted.resolve();
  const result = await pending; assert.ok(result.did); assert.equal(result.status, "cancelled");
  assert.equal(get<{ remote_task_id: string }>("SELECT remote_task_id FROM jobs WHERE id=?", id)?.remote_task_id, "paid-receipt");
  for (const done of [false, true]) {
    const polled = deferred<void>(); let polling = false;
    browser.poll = async () => { polling = true; await polled.promise; return { ok: true, output: { done, progress: 0.9, output: { kind: "text", text: "晚到" } } }; };
    const pollId = queue(f.video, f.b.id, `poll取消${done}`);
    run("UPDATE jobs SET status='running',remote_task_id='remote-poll',attempt=1,progress=0.2 WHERE id=?", pollId);
    const work = tick(undefined, "browser-automation"); await until(() => polling);
    run("UPDATE jobs SET status='cancelled',progress=NULL WHERE id=?", pollId); polled.resolve();
    const finished = await work; assert.ok(finished.did); assert.equal(finished.status, "cancelled");
    assert.equal(getJob(pollId)?.progress, null); assert.equal(getJob(pollId)?.output, null);
  }
});

test("同任务 lease 跨 owner 也唯一，不能用另一个 worker owner 绕开账号执行栅栏", () => {
  const f = fixture(), profile = { ...f.text, config: { ...f.text.config, accountConcurrency: 5 } };
  const first = tryAcquireProviderLease(profile, { ownerId: "owner1", taskId: "same-task" })!;
  assert.ok(first); assert.equal(tryAcquireProviderLease(profile, { ownerId: "owner2", taskId: "same-task" }), null);
  releaseProviderLease(first);
});

test("视频参考图预处理异步可观察；处理中取消不再提交模型", async () => {
  const f = fixture();
  const profile = upsertProfile({ id: `face-grid-${serial}`, label: "无付费预处理测试", capability: "video", adapter: "local-video", config: { timeoutMs: 5000 } });
  const local = getAdapter("local-video")!, previous = local.run;
  let calls = 0;
  local.run = async () => { calls++; return { ok: true, output: { kind: "text", text: "不应提交" } }; };
  try {
    const id = queue(profile, f.a.id, "预处理取消");
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson({ prompt: "预处理取消", options: { faceGridPreprocess: true },
      referenceImages: [{ path: join(directory, "deliberately-missing-no-network.png"), role: "character" }] }), id);
    const pending = tick(undefined, "external-video");
    await until(() => listMediaWork().some((work) => work.targetId === id && work.status === "running"));
    run("UPDATE jobs SET status='cancelled' WHERE id=?", id);
    const result = await pending;
    assert.ok(result.did); assert.equal(result.status, "cancelled"); assert.equal(calls, 0);
    assert.equal(all("SELECT id FROM assets WHERE job_id=?", id).length, 0);
  } finally { local.run = previous; }
});

test("模型宣称成功但产物缺失，不将空文件登记为成功资产", async () => {
  const f = fixture();
  image.run = async () => ({ ok: true, output: { kind: "file", path: join(directory, "missing-output.png") } });
  const id = queue(f.picture, f.a.id, "缺文件");
  const result = await tick(undefined, "codex-keyframe-image");
  assert.ok(result.did); assert.equal(result.status, "failed");
  assert.equal(getJob(id)?.error?.code, "OUTPUT_FILE_UNAVAILABLE");
  assert.equal(all("SELECT id FROM assets WHERE job_id=?", id).length, 0);
});

test("持久业务 owner 阻止取消/换run后的孤儿任务付费；暂停保留任务且恢复后只执行一次", async () => {
  const f = fixture(); const pipelineId = `owner-${serial}`, runId = "first-run";
  run(`INSERT INTO episode_pipelines(id,episode_id,run_id,status,created_at,updated_at) VALUES (?,?,?,'running','now','now')`, pipelineId, f.a.id, runId);
  const owner = { pipelineId, runId }; let calls = 0;
  codex.run = async () => { calls++; return { ok: true, output: { kind: "text", text: "ok" } }; };
  const cancelled = withJobBusinessOwner(owner, () => queue(f.text, f.a.id, "取消间隙"));
  run("UPDATE episode_pipelines SET status='cancelled' WHERE id=?", pipelineId);
  assert.equal((await tick()).did, false); assert.equal(calls, 0); assert.equal(getJob(cancelled)?.status, "cancelled");
  const noCreate = withJobBusinessOwner(owner, () => createJob({ capability: "text", profileId: f.text.id, targetType: "episode", targetId: f.a.id, request: { prompt: "迟到请求" } }));
  assert.equal(noCreate.ok, false);
  if (!noCreate.ok) assert.equal(noCreate.error.code, "PIPELINE_JOB_CANCELLED");
  run("UPDATE episode_pipelines SET status='running' WHERE id=?", pipelineId);
  const oldRun = withJobBusinessOwner(owner, () => queue(f.text, f.a.id, "旧轮"));
  run("UPDATE episode_pipelines SET run_id='second-run' WHERE id=?", pipelineId);
  assert.equal((await tick()).did, false); assert.equal(calls, 0); assert.equal(getJob(oldRun)?.status, "cancelled");
  const paused = withJobBusinessOwner({ pipelineId, runId: "second-run" }, () => queue(f.text, f.a.id, "暂停保留"));
  run("UPDATE episode_pipelines SET status='paused' WHERE id=?", pipelineId);
  assert.equal((await tick()).did, false); assert.equal(getJob(paused)?.status, "queued"); assert.equal(calls, 0);
  run("UPDATE episode_pipelines SET status='running' WHERE id=?", pipelineId);
  assert.equal((await tick()).did, true); assert.equal(getJob(paused)?.status, "succeeded"); assert.equal(calls, 1);
});

test("公平调度状态独立于队列/回收轮转；没有另一类工作时可连续推进", () => {
  const scheduler = new FairScheduler(); assert.equal(scheduler.prefersPoll("browser"), false);
  scheduler.noteKind("browser", "queued"); assert.equal(scheduler.prefersPoll("browser"), true);
  assert.equal(scheduler.prefersPoll("text"), false);
  scheduler.noteKind("browser", "poll"); assert.equal(scheduler.prefersPoll("browser"), false);
});

test('账号名额全部占用仍能结束原平台拒绝；不触碰其它执行租约和付费任务', async () => {
  const { createShot } = await import('../domain.ts');
  const { ASSET_DIR } = await import('../db.ts');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { getJimengBrowserTask, updateJimengBrowserTask } = await import('../providers/adapters/jimeng-browser.ts');
  const f=fixture(), shot=createShot({episodeId:f.a.id,code:'SH001',title:'原平台拒绝'});
  const first=tryAcquireProviderLease(f.video,{ownerId:'fixture-active-one',taskId:'other-one'});
  const second=tryAcquireProviderLease(f.video,{ownerId:'fixture-active-two',taskId:'other-two'});
  assert.ok(first);assert.ok(second);
  const created=createJob({capability:'video',profileId:f.video.id,targetType:'shot',targetId:shot.id,request:{prompt:'原输入',referenceImages:[],options:{durationSeconds:1,browserModel:'Seedance 2.5'}}});
  assert.ok(created.ok);const id=created.job.id;
  const taskDir=join(ASSET_DIR,'jimeng-browser','tasks');mkdirSync(taskDir,{recursive:true});
  writeFileSync(join(taskDir,id+'.json'),JSON.stringify({id,jobId:id,state:'submitted',createdAt:new Date().toISOString(),
    options:{},referenceImages:[],promptSha256:'a'.repeat(64)}));
  const task=getJimengBrowserTask(id)!;
  const nonce='12345678-1234-1234-1234-123456789abc';
  updateJimengBrowserTask(id,{state:'failed',submittedAt:new Date().toISOString(),
    submissionAttempt:{version:1,jobId:id,nonce,promptSha256:task.promptSha256,referenceSha256s:[],baselineRecordKeys:[],startedAt:new Date().toISOString(),pageUrl:'https://jimeng.jianying.com/ai-tool/generate'},
    boundRecord:{recordKey:'original-'+id,submissionNonce:nonce},error:'即梦明确拒绝此镜：你上传的图片不符合平台规则，请修改后重试。'});
  run("UPDATE jobs SET status='running',remote_task_id=?,attempt=1 WHERE id=?",id,id);
  let polls=0;browser.poll=async()=>{polls++;throw Error('No provider call for terminal receipt');};
  try {
    await tick(undefined,'browser-automation');
    assert.equal(getJob(id)?.status,'failed');assert.equal(getJob(id)?.error?.code,'JIMENG_REFERENCE_POLICY_REJECTED');assert.equal(polls,0);
    assert.deepEqual(listProviderLeases().map(lease=>lease.id).sort(),[first.id,second.id].sort());
    assert.equal(all<{count:number}>("SELECT COUNT(*) AS count FROM jobs WHERE target_id=?",shot.id)[0].count,1);
  } finally {releaseProviderLease(first);releaseProviderLease(second);}
});


test('人工等待/暂停不请求轮询名额，同通道后续原任务立即获得调度', async()=>{
  const {createShot}=await import('../domain.ts');const {ASSET_DIR}=await import('../db.ts');
  const {mkdirSync,writeFileSync}=await import('node:fs');const {getJimengBrowserTask}=await import('../providers/adapters/jimeng-browser.ts');
  const f=fixture();const dir=join(ASSET_DIR,'jimeng-browser','tasks');mkdirSync(dir,{recursive:true});
  const ids=[];
  for(const [index,state] of ['awaiting_manual','paused','awaiting_confirmation','submitted'].entries()){
    const shot=createShot({episodeId:f.a.id,code:'SH'+index,title:state});
    const c=createJob({capability:'video',profileId:f.video.id,targetType:'shot',targetId:shot.id,request:{prompt:'原输入',referenceImages:[]}});assert.ok(c.ok);ids.push(c.job.id);
    run("UPDATE jobs SET status='running',remote_task_id=?,attempt=1 WHERE id=?",c.job.id,c.job.id);
    writeFileSync(join(dir,c.job.id+'.json'),JSON.stringify({id:c.job.id,jobId:c.job.id,state,confirmationDecision:state==='awaiting_confirmation'?'manual_required':undefined,options:{},referenceImages:[],createdAt:new Date().toISOString()}));
  }
  const calls:string[]=[];browser.poll=async(_ctx,id)=>{calls.push(id);return {ok:true,output:{done:false,progress:0.5}}};
  await tick(undefined,'browser-automation');await tick(undefined,'browser-automation');
  assert.deepEqual(calls,[ids[3],ids[3]]);assert.equal(listProviderLeaseRequests().length,0);
  assert.deepEqual(ids.slice(0,3).map(id=>getJimengBrowserTask(id)?.state),['awaiting_manual','paused','awaiting_confirmation']);
  assert.equal(all('SELECT id FROM jobs WHERE profile_id=?',f.video.id).length,4,'No replacement paid Jobs');
});

test('修复后的上传路径仅自动接回未提交原任务一次；保留次数、输入与 owner，暂停/取消不复活',async()=>{
  const {createShot}=await import('../domain.ts');const {ASSET_DIR}=await import('../db.ts');const {mkdirSync,writeFileSync}=await import('node:fs');
  const {getJimengBrowserTask,updateJimengBrowserTask}=await import('../providers/adapters/jimeng-browser.ts');
  const f=fixture(),shot=createShot({episodeId:f.a.id,code:'SH001',title:'上传恢复'});const parent='upload-owner-'+serial,owner={pipelineId:parent,runId:'original-run'};
  run("INSERT INTO episode_pipelines(id,episode_id,run_id,status,created_at,updated_at) VALUES (?,?,?,'paused','now','now')",parent,f.a.id,owner.runId);
  // Fixture represents an already admitted original job, not a fresh job under a paused owner.
  const c=createJob({capability:'video',profileId:f.video.id,targetType:'shot',targetId:shot.id,request:{prompt:'原输入',referenceImages:[],options:{pipelineOwner:owner}}});
  assert.ok(c.ok);const id=c.job.id;run("UPDATE jobs SET status='running',remote_task_id=?,attempt=1,cost_micros=123 WHERE id=?",id,id);
  const before=get<{input_json:string,profile_snapshot_json:string}>('SELECT input_json,profile_snapshot_json FROM jobs WHERE id=?',id)!;
  const dir=join(ASSET_DIR,'jimeng-browser','tasks');mkdirSync(dir,{recursive:true});const error='提交前准备失败：JIMENG_UPLOAD_INPUT_UNAVAILABLE: 缺少固定输入框。已用尽自动恢复次数';
  writeFileSync(join(dir,id+'.json'),JSON.stringify({id,jobId:id,state:'awaiting_manual',error,workerSlot:'B',options:{},referenceImages:[],promptSha256:'a'.repeat(64),createdAt:new Date().toISOString(),confirmationPolicy:{mode:'auto-below-limit',maxCreditsPerVideo:300},automation:{checkpoint:'model_selected',stageAttempt:3,maxStageAttempts:3}}));
  let polls=0;browser.poll=async()=>{polls++;return {ok:true,output:{done:false}}};
  const background=process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED,takeover=process.env.KERNEL_JIMENG_AUTO_TAKEOVER;
  try{
    process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED='1';process.env.KERNEL_JIMENG_AUTO_TAKEOVER='1';
    await tick(undefined,'browser-automation');assert.equal(getJimengBrowserTask(id)?.state,'awaiting_manual');assert.equal(polls,0);
    run("UPDATE episode_pipelines SET status='running' WHERE id=?",parent);
    await tick(undefined,'browser-automation');const repaired=getJimengBrowserTask(id)!;
    assert.equal(repaired.state,'awaiting_browser');assert.equal(repaired.automation.stageAttempt,3);assert.equal(repaired.workerSlot,'B');assert.equal(repaired.automation.uploadRepair?.previousError,error);assert.equal(polls,1);
    updateJimengBrowserTask(id,{state:'awaiting_manual',error});await tick(undefined,'browser-automation');assert.equal(polls,1,'Repair exhaustion does not repeat or acquire a seat');
    assert.equal(getJimengBrowserTask(id)?.state,'awaiting_manual');assert.deepEqual(get('SELECT input_json,profile_snapshot_json FROM jobs WHERE id=?',id),before);
    assert.equal(getJob(id)?.costMicros,123);assert.equal(getJob(id)?.attempt,1);
    for(const state of ['paused','cancelled'] as const){updateJimengBrowserTask(id,{state});await tick(undefined,'browser-automation');assert.equal(getJimengBrowserTask(id)?.state,state);assert.equal(polls,1);}
    assert.equal(all('SELECT id FROM jobs WHERE target_id=?',shot.id).length,1);
  }finally{process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED=background;if(takeover===undefined)delete process.env.KERNEL_JIMENG_AUTO_TAKEOVER;else process.env.KERNEL_JIMENG_AUTO_TAKEOVER=takeover;}
});
