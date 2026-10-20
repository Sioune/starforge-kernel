import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, test } from "node:test";
import type { AdapterError, ProviderProfile } from "../providers/types.ts";

assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Run with --import ./scripts/test-runtime-isolation.mjs");
const tempRoot = realpathSync(tmpdir()), directory = mkdtempSync(join(tempRoot, "starforge-provider-rate-limit-"));
Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory, CODEX_HOME: join(directory, "no-live-login") });
const { db, get, all, run, toJson, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { providerAccountKey, providerAccountCooldownUntil, tryAcquireProviderLease, renewProviderLease,
  releaseProviderLease, listProviderLeases, listProviderLeaseRequests } = await import("./provider-account-lease.ts");
const { ensureDurableInvokeSchema } = await import("./durable-invoke.ts");
const { invokeText } = await import("./invoke.ts");
const adapter = getAdapter("codex-agent")!, originalRun = adapter.run, originalFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail("A private account-cooldown test must not make any external request");
const configA = { accountConcurrencyKey: "private-account-A", accountConcurrency: 1 };
const text = upsertProfile({ id: "cooldown-text", label: "Private QC", capability: "text", adapter: "codex-agent", config: configA });
const image = upsertProfile({ id: "cooldown-image", label: "Private image", capability: "image", adapter: "codex-image-agent", config: configA });
const other = upsertProfile({ id: "cooldown-other", label: "Other private account", capability: "text", adapter: "codex-agent",
  config: { accountConcurrencyKey: "private-account-B", accountConcurrency: 1 } });
const drama = createDrama({ title: "Private rate-limit fixture", enginePreferences: { automationMode: "codex" } });
const episode = createEpisode({ dramaId: drama.id, title: "Private" }), shot = createShot({ episodeId: episode.id, title: "Private empty room" });
const changes = () => get<{ n: number }>("SELECT total_changes() n")!.n;
const future = (ms = 60_000) => new Date(Date.now() + ms).toISOString();

afterEach(() => {
  adapter.run = originalRun;
  for (const lease of all<any>("SELECT * FROM provider_account_leases")) releaseProviderLease({ id: lease.id, accountKey: lease.account_key,
    ownerId: lease.owner_id, taskId: lease.task_id, processId: lease.process_id, processToken: lease.process_token });
  run("DELETE FROM provider_account_waiters"); run("DELETE FROM jobs");
  if (get("SELECT name FROM sqlite_master WHERE name='durable_text_invocations'")) run("DELETE FROM durable_text_invocations");
  assert.equal(providerAccountCooldownUntil(text), null);
});
after(() => {
  adapter.run = originalRun; globalThis.fetch = originalFetch; db.close();
  assert.equal(dirname(directory), tempRoot); assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-provider-rate-limit-")); rmSync(directory, { recursive: true, force: true });
});

function queuedJob(profile = image) {
  const id = newId("job");
  run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES(?,?,?,?,?,'shot',?,'{}','queued',?)`, id, drama.id, profile.capability, profile.id, toJson(profile), shot.id, nowIso());
  return id;
}
function callRow(profile: ProviderProfile, error?: AdapterError, finishedAt = Date.now()) {
  ensureDurableInvokeSchema(); const id = newId("inv"), now = Date.now();
  run(`INSERT INTO durable_text_invocations(id,request_key,account_key,scope_json,profile_json,request_json,status,attempt,created_at,
    queue_deadline_at,deadline_at,timeout_ms,max_attempts,result_json,finished_at)
    VALUES(?,?,?,?,?,? ,?,1,?,?,?,1000,2,?,?)`, id, id, providerAccountKey(profile), toJson({ dramaId: drama.id, targetType: "shot", targetId: shot.id, taskRole: "keyframe-image-qc" }),
    toJson(profile), toJson({ prompt: "Private QC only" }), error ? "failed" : "queued", now, now + 10_000, now + 15_000,
    error ? toJson({ ok: false, error }) : null, error ? finishedAt : null);
  return id;
}
const limited = (deadline = future()): AdapterError => ({ code: "CODEX_RATE_LIMITED", retryable: true,
  message: "Codex 上游限流", rateLimit: { nextCheckAt: deadline } });
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert(predicate(), "The private durable caller must reach its expected state");
}

test("cooldown getter缺可选表时仍纯读，不创建schema/owner或发外部请求", () => {
  const before = changes(), schema = all("SELECT name FROM sqlite_master ORDER BY name");
  assert.equal(providerAccountCooldownUntil(text), null); assert.equal(providerAccountCooldownUntil(image), null);
  for (let i = 0; i < 20; i++) assert.equal(providerAccountCooldownUntil(text), null);
  assert.equal(changes(), before); assert.deepEqual(all("SELECT name FROM sqlite_master ORDER BY name"), schema);
  // Later tests exercise lease writes; initialize them only after the pure-read assertion.
  const lease = tryAcquireProviderLease(other, { ownerId: "private", taskId: "initial" }); assert(lease); releaseProviderLease(lease);
});

test("真实shared入口阻止同账号QC/text/image的新lease，其他账号继续，FIFO等待不占执行slot", () => {
  const deadline = future(), marker = callRow(text, limited(deadline));
  const imageJob = queuedJob(), qc = callRow(text);
  assert.equal(providerAccountCooldownUntil(text), Date.parse(deadline)); assert.equal(providerAccountCooldownUntil(image), Date.parse(deadline));
  assert.equal(tryAcquireProviderLease(image, { ownerId: "image-worker", taskId: imageJob, taskKind: "job" }), null);
  assert.equal(tryAcquireProviderLease(text, { ownerId: "qc-worker", taskId: qc, taskKind: "text-invocation" }), null);
  assert.equal(listProviderLeases().length, 0); assert.deepEqual(listProviderLeaseRequests().map(row => row.task_id), [imageJob, qc]);
  const otherLease = tryAcquireProviderLease(other, { ownerId: "other", taskId: "another-account" }); assert(otherLease); releaseProviderLease(otherLease);
  run("UPDATE durable_text_invocations SET result_json=? WHERE id=?", toJson({ ok: false, error: limited("2000-01-01T00:00:00.000Z") }), marker);
  assert.equal(providerAccountCooldownUntil(text), null);
  assert.equal(tryAcquireProviderLease(text, { ownerId: "qc-worker", taskId: qc, taskKind: "text-invocation" }), null, "A later fast poll cannot jump the earlier image waiter");
  const imageLease = tryAcquireProviderLease(image, { ownerId: "image-worker", taskId: imageJob, taskKind: "job" }); assert(imageLease); releaseProviderLease(imageLease);
  const qcLease = tryAcquireProviderLease(text, { ownerId: "qc-worker", taskId: qc, taskKind: "text-invocation" }); assert(qcLease); releaseProviderLease(qcLease);
});

test("限流不抢占live lease，其renew/release保持原语义；native和QC取最晚deadline", () => {
  const live = tryAcquireProviderLease(text, { ownerId: "live", taskId: "running-original" }); assert(live);
  const qcDeadline = future(), nativeDeadline = future(90_000); callRow(text, limited(qcDeadline));
  const original = queuedJob();
  run("UPDATE jobs SET status='cancelled',finished_at=?,error_json=? WHERE id=?", nowIso(), toJson({ code: "CODEX_IMAGE_RATE_LIMITED",
    rateLimit: { nextCheckAt: nativeDeadline } }), original);
  assert.equal(providerAccountCooldownUntil(text), Date.parse(nativeDeadline));
  assert.equal(renewProviderLease(live), true); assert.equal(listProviderLeases().length, 1);
  assert.equal(tryAcquireProviderLease(image, { ownerId: "next", taskId: "next-original" }), null);
  releaseProviderLease(live); assert.equal(listProviderLeases().length, 0);
});

test("legacy RUN_FAILED429按finished+60秒，未知/auth/config终错不冷却也不修改旧回执", () => {
  const finished = Date.now(), marker = callRow(text, { code: "CODEX_RUN_FAILED", message: "HTTP 429 Too Many Requests", retryable: true }, finished);
  const before = get("SELECT * FROM durable_text_invocations WHERE id=?", marker), baseline = changes();
  assert.equal(providerAccountCooldownUntil(text), finished + 60_000); assert.equal(changes(), baseline);
  assert.deepEqual(get("SELECT * FROM durable_text_invocations WHERE id=?", marker), before);
  run("UPDATE durable_text_invocations SET finished_at=? WHERE id=?", Date.now() - 61_000, marker); assert.equal(providerAccountCooldownUntil(text), null);
  for (const message of ["Unknown provider failure", "Reconnecting... (429) then Unauthorized: login required", "429 then model_not_found"]) {
    run("UPDATE durable_text_invocations SET finished_at=?,result_json=? WHERE id=?", Date.now(), toJson({ ok: false, error: { code: "CODEX_RUN_FAILED", message } }), marker);
    assert.equal(providerAccountCooldownUntil(text), null);
  }
});

test("模块重载仍从持久deadline读取，跨连接新限流立即使cached cold失效，getter零写", async () => {
  assert.equal(providerAccountCooldownUntil(text), null);
  const marker = callRow(text, limited("2000-01-01T00:00:00.000Z")); assert.equal(providerAccountCooldownUntil(text), null);
  const second = new DatabaseSync(join(directory, "kernel.sqlite")), deadline = future();
  try { second.prepare("UPDATE durable_text_invocations SET result_json=? WHERE id=?").run(toJson({ ok: false, error: limited(deadline) }), marker); }
  finally { second.close(); }
  assert.equal(providerAccountCooldownUntil(text), Date.parse(deadline));
  const restarted = await import(`./provider-account-lease.ts?private-restart=${newId("case")}`), before = changes();
  assert.equal(restarted.providerAccountCooldownUntil(image), Date.parse(deadline)); assert.equal(changes(), before);
});

test("无效旧JSON或无效deadline不冒充有效冷却，也不使只读getter异常", () => {
  const native = queuedJob(), marker = callRow(text, limited("not-a-date"));
  run("UPDATE jobs SET error_json=?,profile_snapshot_json=? WHERE id=?", "not json", "not json", native);
  run("UPDATE durable_text_invocations SET result_json=? WHERE id=?", "not json", marker);
  assert.doesNotThrow(() => assert.equal(providerAccountCooldownUntil(text), null));
  run("UPDATE durable_text_invocations SET result_json=?,finished_at=? WHERE id=?", toJson({ ok: false,
    error: { code: "CODEX_RUN_FAILED", message: "429", rateLimit: { nextCheckAt: "not-a-date" } } }), Date.now() - 61_000, marker);
  assert.equal(providerAccountCooldownUntil(text), null);
});

test("真实durable QC等待共享冷却，deadline到期只实际执行一次并释放给后续image", async () => {
  const marker = callRow(text, limited()), imageJob = queuedJob(); let calls = 0;
  adapter.run = async () => { calls++; return { ok: true, output: { kind: "text", text: "Private actual QC receipt" } }; };
  const pending = invokeText({ profileId: text.id, prompt: "Private actual QC", timeoutMs: 2000, queueTimeoutMs: 10_000,
    scope: { dramaId: drama.id, targetType: "shot", targetId: shot.id, taskRole: "keyframe-image-qc" } });
  await until(() => listProviderLeaseRequests().length === 1);
  assert.equal(calls, 0); assert.equal(listProviderLeases().length, 0);
  assert.equal(tryAcquireProviderLease(image, { ownerId: "image-after-qc", taskId: imageJob, taskKind: "job" }), null);
  run("UPDATE durable_text_invocations SET result_json=? WHERE id=?", toJson({ ok: false, error: limited("2000-01-01T00:00:00.000Z") }), marker);
  assert.equal(providerAccountCooldownUntil(text), null, "A fresh status read immediately observes the private test's advanced deadline");
  const result = await pending; assert.equal(result.ok, true); assert.equal(calls, 1);
  await until(() => listProviderLeases().length === 0);
  const imageLease = tryAcquireProviderLease(image, { ownerId: "image-after-qc", taskId: imageJob, taskKind: "job" }); assert(imageLease);
  assert.equal(tryAcquireProviderLease(image, { ownerId: "duplicate", taskId: imageJob, taskKind: "job" }), null);
  releaseProviderLease(imageLease); assert.equal(calls, 1);
});

test("短缓存只能拒绝，缓存到期后的实际claim必须fresh核对跨连接改变的回执", (t) => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  const marker = callRow(text, limited()), job = queuedJob();
  assert.equal(tryAcquireProviderLease(image, { ownerId: "private", taskId: job, taskKind: "job" }), null);
  run("UPDATE durable_text_invocations SET result_json=? WHERE id=?", toJson({ ok: false, error: limited("2000-01-01T00:00:00.000Z") }), marker);
  assert.equal(tryAcquireProviderLease(image, { ownerId: "private", taskId: job, taskKind: "job" }), null, "A bounded stale refusal cannot grant a lease");
  now += 2_001;
  const lease = tryAcquireProviderLease(image, { ownerId: "private", taskId: job, taskKind: "job" }); assert(lease); releaseProviderLease(lease);
  // A cached lack of cooldown is never permission to ignore a new committed one.
  run("UPDATE durable_text_invocations SET result_json=? WHERE id=?", toJson({ ok: false, error: limited() }), marker);
  assert.equal(tryAcquireProviderLease(image, { ownerId: "private", taskId: job, taskKind: "job" }), null);
  assert.equal(listProviderLeases().length, 0);
});

test("schema存在但查询错误会明确抛出，不能catch后假装账号已经冷却结束", () => {
  ensureDurableInvokeSchema(); const lease = tryAcquireProviderLease(text, { ownerId: "live", taskId: "full-capacity" }); assert(lease);
  db.exec("ALTER TABLE durable_text_invocations RENAME TO preserved_private_invocations");
  try {
    db.exec("CREATE TABLE durable_text_invocations(id TEXT)");
    assert.equal(tryAcquireProviderLease(image, { ownerId: "waiting", taskId: "next-eligible" }), null,
      "An indexed full-capacity/FIFO refusal does not need a historical JSON scan");
    releaseProviderLease(lease);
    assert.throws(() => providerAccountCooldownUntil(text), /no such column/u);
    assert.throws(() => tryAcquireProviderLease(image, { ownerId: "waiting", taskId: "next-eligible" }), /no such column/u);
    assert.equal(listProviderLeases().length, 0, "No lease is granted when the mandatory fresh check fails");
  } finally { db.exec("DROP TABLE durable_text_invocations; ALTER TABLE preserved_private_invocations RENAME TO durable_text_invocations"); }
});
