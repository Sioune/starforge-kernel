import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-durable-invoke-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, run, get, all } = await import("../db.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { invokeText } = await import("./invoke.ts");
const { withJobBusinessOwner } = await import("./job-business-owner.ts");
const { createDrama, createEpisode } = await import("../domain.ts");
const { ensureDurableInvokeSchema, invokeDurableText, listDurableTextInvocations, getDurableTextInvocationResult,
  recoverInterruptedTextInvocations, cancelDurableTextInvocation, authorizeDurableTextRetry } = await import("./durable-invoke.ts");
const { providerAccountKey, tryAcquireProviderLease, releaseProviderLease, renewProviderLease, listProviderLeases,
  recoverDeadProviderLeases, withProviderLeaseContext } = await import("./provider-account-lease.ts");
const profile = upsertProfile({ id: "durable-codex", label: "持久审核", capability: "text", adapter: "codex-agent",
  config: { maxTokens: 9000, timeoutMs: 1000, accountConcurrency: 1 } });
process.env.DURABLE_TEST_SECRET = "only-in-memory-secret";
const external = upsertProfile({ id: "durable-deepseek", label: "外部审核", capability: "text", adapter: "deepseek-chat",
  secretRef: "DURABLE_TEST_SECRET", config: { timeoutMs: 1000, accountConcurrency: 1 } });
const adapter = getAdapter("codex-agent")!, original = adapter.run;
ensureDurableInvokeSchema();
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function until(condition: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!condition()) { if (Date.now() > deadline) throw new Error("test wait timed out"); await delay(5); }
}
afterEach(async () => {
  adapter.run = original;
  await until(() => listProviderLeases().length === 0);
  run("DELETE FROM durable_text_invocations");
  run("DELETE FROM provider_account_waiters");
});
after(() => { delete process.env.DURABLE_TEST_SECRET; db.close(); rmSync(directory, { recursive: true, force: true }); });

test("后台 worker 关闭时手动调用仍执行；完整保存 schema、系统提示词、图片、覆盖配置", async () => {
  adapter.run = async (ctx, request) => {
    assert.equal(ctx.profile.config.maxTokens, 32768);
    assert.equal(ctx.profile.config.systemPrompt, "明确系统规则");
    assert.equal(request.options?.codexSystemPrompt, "明确系统规则");
    assert.deepEqual(request.options?.codexOutputSchema, { type: "object" });
    assert.equal(request.referenceImages?.[0].path, "参考图.png");
    return { ok: true, output: { kind: "text", text: "审核完成" } };
  };
  const result = await invokeText({ prompt: "测试资产QC", profileId: profile.id, systemPromptOverride: "明确系统规则",
    requestOptions: { codexSystemPrompt: "过期规则", codexOutputSchema: { type: "object" }, taskRole: "asset-image-qc" },
    localImagePaths: ["参考图.png"], configOverrides: { maxTokens: 32768 },
    scope: { targetType: "asset-item", targetId: "asset-test", taskRole: "asset-image-qc" } });
  assert.equal(result.ok, true);
  assert.ok(result.callId);
  const record = listDurableTextInvocations()[0];
  assert.equal(record.status, "succeeded");
  assert.equal(record.attempt, 1);
  assert.equal(record.scope.targetId, "asset-test");
  assert.ok(record.adapterSettledAt);
  assert.equal("prompt" in record, false);
  assert.equal(JSON.stringify(record).includes("明确系统规则"), false, "列表不能泄露提示词/图片明细");
});

test("同一输入的并发等待者复用唯一持久执行，完成后普通手动重审仍可重跑", async () => {
  const released = deferred<void>(); let calls = 0;
  adapter.run = async () => { calls++; await released.promise; return { ok: true, output: { kind: "text", text: "ok" } }; };
  const input = { prompt: "相同候选", profileId: profile.id };
  const first = invokeText(input), second = invokeText(input);
  await until(() => calls === 1);
  assert.equal(listDurableTextInvocations().length, 1);
  released.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.callId, b.callId);
  assert.equal(calls, 1);
  const c = await invokeText(input);
  assert.notEqual(c.callId, a.callId);
  assert.equal(calls, 2);
});

test("排队不消耗模型超时；runner 可通过同一账号租约限制即时审核", async () => {
  const lease = tryAcquireProviderLease(profile, { ownerId: "runner-fixture", taskId: "job-fixture" })!;
  assert.ok(lease);
  let calls = 0;
  adapter.run = async () => { calls++; await delay(15); return { ok: true, output: { kind: "text", text: "ok" } }; };
  // Keep queue wait longer than the execution budget without a 60ms real-time
  // budget that spuriously expires while the full media suite competes for CPU.
  const pending = invokeText({ prompt: "排队测试", profileId: profile.id, timeoutMs: 1000, queueTimeoutMs: 10000 });
  await delay(1200);
  assert.equal(calls, 0);
  assert.equal(listDurableTextInvocations()[0].status, "queued");
  releaseProviderLease(lease);
  const result = await pending;
  assert.equal(result.ok, true);
  const record = listDurableTextInvocations()[0];
  assert.ok(record.startedAt! - record.createdAt >= 1200);
  assert.equal(record.executionDeadlineAt! - record.startedAt!, 1000);
});

test("有界排队超时不会调用模型", async () => {
  const lease = tryAcquireProviderLease(profile, { ownerId: "runner-fixture", taskId: "job-fixture" })!;
  adapter.run = async () => { throw new Error("不应获得执行名额"); };
  try {
    const result = await invokeText({ prompt: "排队满额", profileId: profile.id, queueTimeoutMs: 25 });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "TEXT_INVOKE_QUEUE_TIMEOUT");
    assert.equal(listDurableTextInvocations()[0].attempt, 0);
  } finally { releaseProviderLease(lease); }
});

test("模型超时返回有界；适配器未退出时仍占名额，晚到结果不覆盖超时", async () => {
  const released = deferred<void>();
  adapter.run = async () => { await released.promise; return { ok: true, output: { kind: "text", text: "晚到结果" } }; };
  const result = await invokeText({ prompt: "超时测试", profileId: profile.id, timeoutMs: 25 });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "CODEX_TIMEOUT");
  assert.equal(listProviderLeases().length, 1);
  assert.equal(tryAcquireProviderLease(profile, { ownerId: "runner", taskId: "other" }), null);
  released.resolve();
  await until(() => listProviderLeases().length === 0);
  const stored = getDurableTextInvocationResult(result.callId!);
  assert.equal(stored?.ok, false);
  assert.ok(listDurableTextInvocations()[0].adapterSettledAt);
});

test("等待者中断后原执行持续，匹配业务键可重接且取回已完成结果", async () => {
  const released = deferred<void>(); let calls = 0;
  adapter.run = async () => { calls++; await released.promise; return { ok: true, output: { kind: "text", text: "重接结果" } }; };
  const controller = new AbortController();
  const input = { prompt: "可重接审核", profileId: profile.id, scope: { idempotencyKey: "qc:version1" } };
  const first = invokeText({ ...input, signal: controller.signal });
  await until(() => calls === 1); controller.abort();
  const interrupted = await first;
  assert.equal(interrupted.ok, false);
  if (!interrupted.ok) assert.equal(interrupted.error.code, "TEXT_INVOKE_WAITER_ABORTED");
  const next = invokeText(input); released.resolve();
  const completed = await next;
  assert.equal(completed.ok, true);
  assert.equal(completed.callId, interrupted.callId);
  assert.equal((await invokeText(input)).callId, completed.callId);
  assert.equal(calls, 1);
  const changed = await invokeText({ ...input, prompt: "变更输入" });
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.equal(changed.error.code, "TEXT_INVOKE_INPUT_CHANGED");
});

test("重启恢复只标记，不自动执行孤儿；同一输入重接有限恢复", async () => {
  let calls = 0;
  adapter.run = async () => { calls++; return { ok: true, output: { kind: "text", text: "恢复结果" } }; };
  const input = { prompt: "待恢复审核", profileId: profile.id, scope: { idempotencyKey: "recovery-key" } };
  const first = await invokeText(input);
  run("UPDATE durable_text_invocations SET status='running',owner_id='dead-owner',process_id=2147483647,result_json=NULL,adapter_settled_at=NULL WHERE id=?", first.callId!);
  assert.equal(recoverInterruptedTextInvocations(), 1);
  assert.equal(listDurableTextInvocations()[0].status, "interrupted");
  assert.equal(calls, 1);
  assert.equal((await invokeText(input)).ok, true);
  assert.equal(calls, 2);
  assert.equal(listDurableTextInvocations()[0].attempt, 2);
  run("UPDATE durable_text_invocations SET status='running',owner_id='dead-owner',process_id=2147483647,result_json=NULL WHERE id=?", first.callId!);
  const exhausted = await invokeText(input);
  assert.equal(exhausted.ok, false);
  if (!exhausted.ok) assert.equal(exhausted.error.code, "TEXT_INVOKE_RECOVERY_EXHAUSTED");
  assert.equal(calls, 2);
});

test("活进程即使心跳过期也不抢占，不能形成并发重复执行", () => {
  const lease = tryAcquireProviderLease(profile, { ownerId: "alive", taskId: "slow-adapter" })!;
  run("UPDATE provider_account_leases SET heartbeat_at=1,expires_at=2 WHERE id=?", lease.id);
  assert.equal(recoverDeadProviderLeases(), 0);
  assert.equal(tryAcquireProviderLease(profile, { ownerId: "other", taskId: "next" }), null);
  assert.equal(renewProviderLease(lease), true);
  releaseProviderLease(lease);
});

for (const keyed of [false, true]) test(`自动任务多次进程中断后持久冷却，同输入同记录恢复且暂停/换代不复活（${keyed ? "有" : "无"}键）`, async () => {
  const drama = createDrama({ title: "冷却恢复" }), episode = createEpisode({ dramaId: drama.id, code: "E01", title: "原图" });
  const pipelineId = `cooldown-owner-${keyed}`;
  run("INSERT INTO episode_pipelines(id,episode_id,run_id,status,created_at,updated_at) VALUES (?,?,'run-one','running','now','now')", pipelineId, episode.id);
  const owner = { pipelineId, runId: "run-one" };
  let calls = 0;
  adapter.run = async () => { calls++; return { ok: true, output: { kind: "text", text: "恢复结果" } }; };
  const input = { prompt: "原图审核的原输入", profileId: profile.id,
    scope: { dramaId: drama.id, taskRole: "keyframe-image-qc", ...(keyed ? { idempotencyKey: "cooldown-audit" } : {}) } };
  const invoke = () => withJobBusinessOwner(owner, () => invokeText(input));
  const first = await invoke(); assert.equal(first.ok, true);
  run("UPDATE durable_text_invocations SET status='running',attempt=2,owner_id='dead',process_id=2147483647,result_json=NULL,adapter_settled_at=NULL WHERE id=?", first.callId!);
  recoverInterruptedTextInvocations();
  const cooled = await invoke();
  assert.equal(cooled.ok, false); if (!cooled.ok) { assert.equal(cooled.error.code, "TEXT_INVOKE_RECOVERY_BACKOFF"); assert.equal(cooled.error.retryable, true); }
  const saved = listDurableTextInvocations()[0];
  assert.equal(saved.status, "interrupted"); assert.equal(saved.attempt, 2); assert.ok(saved.recoveryNextAt! > Date.now());
  for (let i = 0; i < 3; i++) assert.equal((await invoke()).callId, first.callId);
  assert.equal(calls, 1); assert.equal(listDurableTextInvocations()[0].recoveryNextAt, saved.recoveryNextAt);
  assert.equal(listProviderLeases().length, 0);
  run("UPDATE durable_text_invocations SET recovery_next_at=1 WHERE id=?", first.callId!);
  run("UPDATE episode_pipelines SET status='paused' WHERE id=?", pipelineId);
  assert.equal((await invoke()).ok, false); assert.equal(calls, 1);
  assert.equal(listDurableTextInvocations()[0].status, "interrupted");
  run("UPDATE episode_pipelines SET status='running' WHERE id=?", pipelineId);
  const joined = await Promise.all([invoke(), invoke()]);
  assert.ok(joined.every(r => r.ok && r.callId === first.callId)); assert.equal(calls, 2);
  assert.equal(listDurableTextInvocations().length, 1); assert.equal(listDurableTextInvocations()[0].attempt, 3);
  run("UPDATE durable_text_invocations SET status='running',owner_id='dead',process_id=2147483647,result_json=NULL,adapter_settled_at=NULL WHERE id=?", first.callId!);
  const before = Date.now(); assert.equal((await invoke()).ok, false);
  assert.ok(listDurableTextInvocations()[0].recoveryNextAt! >= before + 10 * 60_000, "further interruption lengthens cooldown without resetting count");
  run("UPDATE durable_text_invocations SET recovery_next_at=1 WHERE id=?", first.callId!);
  run("UPDATE episode_pipelines SET run_id='new-run' WHERE id=?", pipelineId);
  const stale = await invoke(); assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.error.code, "PIPELINE_JOB_CANCELLED");
  assert.equal(listDurableTextInvocations()[0].status, "cancelled"); assert.equal(calls, 2);
  assert.equal((await invoke()).ok, false); assert.equal(calls, 2);
});

test("自动任务首次中断但总时限已过，冷却后重建执行时间窗而不重置累计次数", async () => {
  const drama = createDrama({ title: "过期窗口恢复" }), episode = createEpisode({ dramaId: drama.id, title: "恢复" });
  const pipelineId = "expired-window-owner";
  run("INSERT INTO episode_pipelines(id,episode_id,run_id,status,created_at,updated_at) VALUES (?,?,'run-one','running','now','now')", pipelineId, episode.id);
  let calls = 0;
  adapter.run = async () => { calls++; return { ok: true, output: { kind: "text", text: "原输入结果" } }; };
  const invoke = () => withJobBusinessOwner({ pipelineId, runId: "run-one" }, () => invokeText({
    prompt: "恢复时限与内容重试分离", profileId: profile.id, timeoutMs: 1000,
    scope: { idempotencyKey: "expired-window", dramaId: drama.id },
  }));
  const first = await invoke(); assert.equal(first.ok, true);
  run("UPDATE durable_text_invocations SET status='running',deadline_at=1,owner_id='dead',process_id=2147483647,result_json=NULL WHERE id=?", first.callId!);
  const waiting = await invoke(); assert.equal(waiting.ok, false);
  if (!waiting.ok) assert.equal(waiting.error.code, "TEXT_INVOKE_RECOVERY_BACKOFF");
  assert.equal(calls, 1); assert.equal(listDurableTextInvocations()[0].attempt, 1);
  run("UPDATE durable_text_invocations SET recovery_next_at=1 WHERE id=?", first.callId!);
  const recovered = await invoke(); assert.equal(recovered.ok, true); assert.equal(recovered.callId, first.callId);
  const saved = listDurableTextInvocations()[0];
  assert.equal(calls, 2); assert.equal(saved.attempt, 2); assert.equal(saved.recoveryNextAt, null);
  assert.equal(saved.executionDeadlineAt! - saved.startedAt!, 1000);
  assert.ok(saved.deadlineAt > saved.startedAt!);
});

test("冷却恢复仍检查当前组合禁用，不能借旧快照执行或占用账号", async () => {
  const drama = createDrama({ title: "冷却组合边界" }), episode = createEpisode({ dramaId: drama.id, title: "不执行" });
  const pipelineId = "cooldown-disabled-profile-owner";
  run("INSERT INTO episode_pipelines(id,episode_id,run_id,status,created_at,updated_at) VALUES (?,?,'run-one','running','now','now')", pipelineId, episode.id);
  let calls = 0;
  adapter.run = async () => { calls++; return { ok: true, output: { kind: "text", text: "原结果" } }; };
  // Reattach the persisted snapshot directly, as a business recovery caller may do.
  const invoke = () => withJobBusinessOwner({ pipelineId, runId: "run-one" }, () => invokeDurableText({
    profile, request: { prompt: "不允许禁用后执行" }, timeoutMs: 1000,
    scope: { idempotencyKey: "disabled-cooldown", dramaId: drama.id },
  }));
  const first = await invoke(); assert.equal(first.ok, true);
  run("UPDATE durable_text_invocations SET status='running',attempt=2,owner_id='dead',process_id=2147483647,result_json=NULL WHERE id=?", first.callId!);
  assert.equal((await invoke()).ok, false);
  run("UPDATE durable_text_invocations SET recovery_next_at=1 WHERE id=?", first.callId!);
  upsertProfile({ ...profile, enabled: false });
  try {
    const result = await invoke(); assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "TEXT_INVOKE_PROFILE_CHANGED");
    assert.equal(calls, 1); assert.equal(listDurableTextInvocations()[0].attempt, 2);
    assert.equal(listProviderLeases().length, 0);
  } finally { upsertProfile(profile); }
});

test("取消调用保留取消结果，不由幂等重接自动复活", async () => {
  const released = deferred<void>(); let calls = 0;
  adapter.run = async () => { calls++; await released.promise; return { ok: true, output: { kind: "text", text: "不可覆盖取消" } }; };
  const input = { prompt: "取消审核", profileId: profile.id, scope: { idempotencyKey: "cancel-key" } };
  const pending = invokeText(input);
  await until(() => calls === 1);
  const id = listDurableTextInvocations()[0].id;
  assert.equal(cancelDurableTextInvocation(id), true);
  released.resolve();
  const result = await pending;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "TEXT_INVOKE_CANCELLED");
  assert.equal((await invokeText(input)).ok, false);
  assert.equal(calls, 1);
});

test("没有显式幂等键的取消也不会被后台同输入重启；人工新业务键可重新执行", async () => {
  const released = deferred<void>(); let calls = 0;
  adapter.run = async () => { calls++; await released.promise; return { ok: true, output: { kind: "text", text: "ok" } }; };
  const input = { prompt: "无键取消", profileId: profile.id };
  const first = invokeText(input);
  await until(() => calls === 1);
  cancelDurableTextInvocation(listDurableTextInvocations()[0].id);
  released.resolve();
  assert.equal((await first).ok, false);
  assert.equal((await invokeText(input)).ok, false);
  assert.equal(calls, 1);
  assert.equal((await invokeText({ ...input, scope: { idempotencyKey: "explicit-manual-restart" } })).ok, true);
  assert.equal(calls, 2);
});

for (const keyed of [false, true]) test(`明确允许重试建立新记录；旧调用退出前不重叠，授权一次消费（${keyed ? "有" : "无"}业务键）`, async () => {
  const released = deferred<void>(); let calls = 0;
  adapter.run = async () => {
    calls++;
    if (calls === 1) await released.promise;
    return { ok: true, output: { kind: "text", text: "新一轮结果" } };
  };
  const input = { prompt: "允许重试", profileId: profile.id,
    scope: { taskRole: "asset-image-qc", ...(keyed ? { idempotencyKey: "retry-key" } : {}) } };
  const first = invokeText(input);
  await until(() => calls === 1);
  const id = listDurableTextInvocations()[0].id;
  assert.equal(authorizeDurableTextRetry(id), false, "正在运行不允许借重试按钮重复执行");
  assert.equal(cancelDurableTextInvocation(id), true);
  assert.equal((await first).ok, false);
  assert.equal((await invokeText(input)).callId, id, "后台无授权重接仍得到取消结果");
  assert.equal(authorizeDurableTextRetry(id), true);
  assert.equal(calls, 1, "允许重试本身不运行模型");
  const retry = invokeText(input), concurrent = invokeText(input);
  await delay(150);
  assert.equal(calls, 1, "旧适配器未退出期间账号租约仍有效");
  assert.equal(listDurableTextInvocations().length, 2);
  const old = listDurableTextInvocations().find((record) => record.id === id)!;
  assert.equal(old.status, "cancelled");
  assert.ok(old.supersededBy);
  assert.equal(authorizeDurableTextRetry(id), false, "旧记录的授权不可二次消费");
  released.resolve();
  const [a, b] = await Promise.all([retry, concurrent]);
  assert.equal(a.ok, true); assert.equal(b.ok, true);
  assert.equal(a.callId, b.callId); assert.equal(a.callId, old.supersededBy);
  assert.equal(calls, 2);
  assert.equal(getDurableTextInvocationResult(id)?.ok, false, "晚到结果也不得改写旧取消状态");
  if (keyed) assert.equal((await invokeText(input)).callId, a.callId, "业务幂等键迁移到新记录");
});

test("同应用 PID 复用由注册的进程 birth token 识别，不误把旧 owner 当活执行", () => {
  const lease = tryAcquireProviderLease(profile, { ownerId: "old-process", taskId: "orphan" })!;
  run("UPDATE provider_account_leases SET process_token='previous-process-birth' WHERE id=?", lease.id);
  assert.equal(recoverDeadProviderLeases(), 1);
  assert.equal(listProviderLeases().length, 0);
});

test("同业务 key 的组合配置改变不会重接旧结果或退回其他组合", async () => {
  let calls = 0;
  adapter.run = async () => { calls++; return { ok: true, output: { kind: "text", text: "第一次结果" } }; };
  const input = { prompt: "配置绑定", profileId: profile.id, scope: { idempotencyKey: "config-version" } };
  assert.equal((await invokeText(input)).ok, true);
  const changed = await invokeText({ ...input, configOverrides: { maxTokens: 32768 } });
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.equal(changed.error.code, "TEXT_INVOKE_INPUT_CHANGED");
  assert.equal(calls, 1);
});

test("排队后禁用原组合时不执行快照也不跨模式回退", async () => {
  const lease = tryAcquireProviderLease(profile, { ownerId: "runner", taskId: "blocking" })!;
  adapter.run = async () => { throw new Error("禁用组合不能执行"); };
  const pending = invokeText({ prompt: "禁用后执行", profileId: profile.id });
  try {
    await until(() => listDurableTextInvocations().length === 1);
    upsertProfile({ ...profile, enabled: false });
    releaseProviderLease(lease);
    const result = await pending;
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "TEXT_INVOKE_PROFILE_CHANGED");
  } finally { releaseProviderLease(lease); upsertProfile(profile); }
});

test("意外把 API key 放配置或请求 options 时拒绝落盘，专用密钥仍只在内存解析", async () => {
  adapter.run = async () => { throw new Error("不能发送内联凭据"); };
  for (const unsafe of [
    { configOverrides: { apiKey: "should-not-persist" } },
    { requestOptions: { headers: { Authorization: "Bearer should-not-persist" } } },
    { configOverrides: { baseUrl: "https://example.test?api_key=should-not-persist" } },
  ]) {
    const result = await invokeText({ prompt: "不保存密钥", profileId: profile.id, ...unsafe });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "TEXT_INVOKE_INLINE_SECRET");
  }
  assert.equal(all("SELECT id FROM durable_text_invocations").length, 0);
});

test("同账号嵌套调用明确拒绝，不能占用外层名额后互相等待", async () => {
  const lease = tryAcquireProviderLease(profile, { ownerId: "outer", taskId: "outer-task" })!;
  try {
    const result = await withProviderLeaseContext(lease, () => invokeText({ prompt: "嵌套", profileId: profile.id }));
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "TEXT_INVOKE_NESTED_ACCOUNT_WAIT");
    assert.equal(listDurableTextInvocations().length, 0);
  } finally { releaseProviderLease(lease); }
});

test("流水线所有权贯通即时审核，账号排队期间父取消则不运行模型", async () => {
  const drama = createDrama({ title: "等待审核的取消" }), episode = createEpisode({ dramaId: drama.id, code: "E01", title: "取消" });
  run("INSERT INTO episode_pipelines(id,episode_id,run_id,status,created_at,updated_at) VALUES ('audit-owner',?,'run-one','running','now','now')", episode.id);
  const lease = tryAcquireProviderLease(profile, { ownerId: "blocker", taskId: "blocker" })!;
  let calls = 0; adapter.run = async () => { calls++; return { ok: true, output: { kind: "text", text: "不应执行" } }; };
  const pending = withJobBusinessOwner({ pipelineId: "audit-owner", runId: "run-one" }, () =>
    invokeText({ prompt: "取消前排队", profileId: profile.id }));
  await until(() => listDurableTextInvocations().length === 1);
  run("UPDATE episode_pipelines SET status='cancelled' WHERE id='audit-owner'");
  releaseProviderLease(lease);
  const result = await pending;
  assert.equal(result.ok, false); if (!result.ok) assert.equal(result.error.code, "PIPELINE_JOB_CANCELLED");
  assert.equal(calls, 0); assert.equal(listDurableTextInvocations()[0].status, "cancelled");
});

test("账号 key 不含密钥；Codex 生图/文本共享账号，外部账号独立且不回退", async () => {
  assert.equal(providerAccountKey(profile), providerAccountKey({ ...profile, id: "other-codex", adapter: "codex-image-agent", capability: "image" }));
  assert.notEqual(providerAccountKey(profile), providerAccountKey(external));
  assert.equal(providerAccountKey(external).includes(process.env.DURABLE_TEST_SECRET!), false);
  const externalAdapter = getAdapter("deepseek-chat")!, previous = externalAdapter.run;
  externalAdapter.run = async (ctx) => {
    assert.equal(ctx.profile.id, external.id);
    assert.equal(ctx.secret, "only-in-memory-secret");
    return { ok: true, output: { kind: "text", text: "外部成功" } };
  };
  try {
    assert.equal((await invokeText({ profileId: external.id, prompt: "外部文本" })).ok, true);
    const raw = get<{ profile_json: string; request_json: string }>("SELECT profile_json,request_json FROM durable_text_invocations")!;
    assert.equal(JSON.stringify(raw).includes("only-in-memory-secret"), false);
  } finally { externalAdapter.run = previous; }
});
