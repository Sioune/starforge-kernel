import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-recovery-runtime-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, nowIso, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { addRejection, approveAssetDesignBrief, approveAssetItem, createAssetItem } = await import("../assets/asset-items.ts");
const { createJob } = await import("../engine/runner.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { startEpisodePipeline, getEpisodePipeline, pauseEpisodePipeline, cancelEpisodePipeline } = await import("../pipeline/episode-pipeline.ts");
const { auditKeyframeRemediation, getRejectionRemediationCycle, remediationAssetReady, updateRejectionAssetRecovery } = await import("./rejection-remediation.ts");
const { tickRejectionAssetRecoveries } = await import("./rejection-asset-recovery.ts");

upsertProfile({ id: "text-test", label: "fixture", capability: "text", adapter: "local-text", enabled: true, config: {} });
upsertProfile({ id: "image-test", label: "fixture", capability: "image", adapter: "local-image", enabled: true, config: {} });
upsertProfile({ id: "text-codex-local", label: "mocked Codex", capability: "text", adapter: "codex-agent", enabled: true,
  config: { maxTokens: 32768, timeoutMs: 1_200_000 } });
const adapter = getAdapter("codex-agent")!;
const originalRun = adapter.run;
const originalFetch = globalThis.fetch;
afterEach(() => {
  adapter.run = originalRun; globalThis.fetch = originalFetch;
  run("UPDATE prompt_remediation_cycles SET status='applied' WHERE status='assets_pending'");
});
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

let serial = 0;
function fixture(review = false) {
  const number = ++serial;
  const drama = createDrama({ title: `恢复并行测试 ${number}` });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "恢复", sourceScript: "桌前对话" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "桌案", durationMs: 5000 });
  startEpisodePipeline(episode.id, { resplitPolicy: "continue", autoReviewEnabled: review });
  const item = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: `DESK${number}`, entityName: `桌案${number}`,
    itemType: "prop-master", title: "桌案形制锚点", prompt: "唯一木桌，完整单体" });
  approveAssetDesignBrief(item.id, { prompt: "唯一木桌，完整单体，不含人物" });
  addShotAssetRef({ shotId: shot.id, itemId: item.id, role: "prop" });
  const cycleId = `rem_runtime_${number}`;
  const parent = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: "text-test",
    request: { prompt: "四格桌案提示词", options: { remediationCycleId: cycleId } } });
  assert.ok(parent.ok);
  const assetId = `ast_recovery_runtime_${number}`;
  const imagePath = join(directory, `${assetId}.png`);
  writeFileSync(imagePath, "mock image");
  run(`INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, assetId, drama.id, item.id, "image", "image/png", imagePath, 10, assetId, 0, nowIso());
  run(`INSERT INTO prompt_remediation_cycles
    (id,shot_id,trigger_media_kind,target,status,rejection_ids_json,rejection_snapshot_json,job_id,profile_id,audit_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, cycleId, shot.id, "image", "keyframe", "assets_pending", "[]", "[]", parent.job.id,
    "text-test", toJson({ covered: false, checks: [], missing: [], assetCooperation: { requested: 1, createdItems: 0,
      createdUids: [], addedRefs: 1, mounted: [{ itemId: item.id, uid: item.uid, title: item.title, created: false }],
      skipped: [], complete: true }, assetRecovery: { wave: 1 } }), nowIso(), nowIso());
  return { drama, episode, shot, item, cycleId, assetId, imagePath, parentId: parent.job.id };
}
const reviewText = (pass: boolean) => JSON.stringify({ status: pass ? "pass" : "fail", score: pass ? 90 : 30,
  issues: pass ? [] : ["木桌被错误画成石桌"], feedback: pass ? "" : "保持唯一木桌的木质结构与纹理", warnings: [],
  findings: pass ? [] : [{ ruleId: "ASSET_FORM", applicability: "applicable", condition: "已批准设定要求唯一木桌",
    severity: "error", message: "木桌被错误画成石桌",
    evidence: [{ sourceId: "image:1", location: "候选资产图的桌面与桌腿", observation: "可见石质结构而非已批准的木质结构" }],
    expected: "保持已确认的木桌形制与材质", repair: { action: "correct-asset", instruction: "保持唯一木桌的木质结构与纹理" } }] });
function successfulReview() {
  adapter.run = async () => ({ ok: true, output: { kind: "text", text: reviewText(true) } });
}

test("最老周期等待生图不再阻挡另一部剧的补资产与审批", async () => {
  const first = fixture(), second = fixture();
  const image = createJob({ capability: "image", targetType: "asset-item", targetId: first.item.id,
    profileId: "image-test", request: { prompt: "桌案" } });
  assert.ok(image.ok);
  updateRejectionAssetRecovery(first.cycleId, { recovery: { wave: 1, itemId: first.item.id, phase: "image", jobId: image.job.id } });
  run("UPDATE prompt_remediation_cycles SET updated_at='2020-01-01T00:00:00.000Z' WHERE id=?", first.cycleId);
  const calls: string[] = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url)); assert.ok(String(url).endsWith(`/${second.item.id}/approve`));
    assert.ok(init?.signal, "内部接口必须有deadline");
    assert.ok(approveAssetItem(second.item.id, second.assetId).ok);
    return Response.json({ ok: true });
  };
  await tickRejectionAssetRecoveries("http://fixture.local");
  assert.equal(calls.length, 1);
  assert.equal(remediationAssetReady(second.item.id), true);
  assert.equal(getRejectionRemediationCycle(first.cycleId)?.audit.assetRecovery?.action, "wait-original");
  assert.ok(getRejectionRemediationCycle(first.cycleId)?.audit.assetRecovery?.nextCheckAt);
});

test("视觉审核技术超时仅重试同候选审核，不审批、不扣质量重画预算", async () => {
  const f = fixture(true);
  adapter.run = async () => ({ ok: false, error: { code: "CODEX_TIMEOUT", message: "模拟等待超时", retryable: true } });
  let approved = 0;
  globalThis.fetch = async () => { approved++; return Response.json({ ok: true }); };
  await tickRejectionAssetRecoveries("http://fixture.local");
  const recovery = getRejectionRemediationCycle(f.cycleId)?.audit.assetRecovery;
  assert.equal(approved, 0);
  assert.equal(recovery?.technicalAttempts, 1);
  assert.equal(recovery?.qualityAttempts ?? 0, 0);
  assert.equal(recovery?.action, "retry-review");
  assert.equal(remediationAssetReady(f.item.id), false);
  successfulReview();
  updateRejectionAssetRecovery(f.cycleId, { recovery: { ...recovery!, nextCheckAt: undefined } });
  globalThis.fetch = async (url) => {
    assert.ok(String(url).endsWith("/approve")); approved++;
    assert.ok(approveAssetItem(f.item.id, f.assetId).ok); return Response.json({ ok: true });
  };
  await tickRejectionAssetRecoveries("http://fixture.local");
  assert.equal(approved, 1);
  assert.equal(remediationAssetReady(f.item.id), true);
  assert.equal(get<{ n: number }>("SELECT count(*) n FROM jobs WHERE target_id=?", f.item.id)?.n, 0);
});

for (const retryable of [true, false]) test(`驳回补资产审核遵守明确可重试性，保留原候选：${retryable}`, async () => {
  const f = fixture(true);
  let reviews = 0, writes = 0;
  const code = retryable ? "PROVIDER_TRANSIENT_CUSTOM" : "CODEX_TIMEOUT";
  adapter.run = async () => {
    reviews++;
    return { ok: false, error: { code, message: "供应商明确分类", retryable } };
  };
  globalThis.fetch = async () => { writes++; throw new Error("审核不可用不能写入批准、驳回或新增生成"); };
  await tickRejectionAssetRecoveries("http://fixture.local");
  const cycle = getRejectionRemediationCycle(f.cycleId)!;
  assert.equal(cycle.status, retryable ? "assets_pending" : "audit_failed");
  assert.equal(cycle.audit.assetRecovery?.action, retryable ? "retry-review" : "manual");
  assert.equal(cycle.audit.assetRecovery?.lastError?.code, code);
  assert.equal(cycle.audit.assetRecovery?.technicalAttempts ?? 0, retryable ? 1 : 0);
  assert.equal(cycle.audit.assetRecovery?.qualityAttempts ?? 0, 0);
  for (let i = 0; i < 3; i++) await tickRejectionAssetRecoveries("http://fixture.local");
  assert.equal(reviews, 1); assert.equal(writes, 0);
  assert.equal(remediationAssetReady(f.item.id), false);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.item.id)!.n, 0);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assets WHERE asset_item_id=?", f.item.id)!.n, 1);
});

test("质量失败保存反馈后强制重写设计，即使旧设计已批准也不会原样抽图", async () => {
  const f = fixture(true);
  adapter.run = async () => ({ ok: true, output: { kind: "text", text: reviewText(false) } });
  const calls: string[] = [];
  globalThis.fetch = async (url, init) => {
    const path = String(url); calls.push(path);
    const body = JSON.parse(String(init?.body));
    if (path.endsWith("/reject")) {
      assert.ok(addRejection({ targetType: "asset-item", targetId: f.item.id, assetId: body.assetId, reason: body.reason }).ok);
      return Response.json({ ok: true });
    }
    assert.ok(path.endsWith("/design-brief"));
    assert.equal(body.recoveryCycleId, `${f.cycleId}:quality:1`);
    assert.ok(approveAssetDesignBrief(f.item.id, { prompt: "已修正：唯一木桌，固定木质结构与纹理" }));
    return Response.json({ ok: true, mode: "immediate" });
  };
  await tickRejectionAssetRecoveries("http://fixture.local");
  const recovery = getRejectionRemediationCycle(f.cycleId)?.audit.assetRecovery;
  assert.equal(recovery?.qualityAttempts, 1);
  assert.equal(recovery?.action, "rewrite-design");
  assert.equal(getRejectionRemediationCycle(f.cycleId)?.status, "assets_pending");
  await tickRejectionAssetRecoveries("http://fixture.local");
  assert.deepEqual(calls.map((path) => path.split("/").at(-1)), ["reject", "design-brief"]);
  assert.equal(getRejectionRemediationCycle(f.cycleId)?.audit.assetRecovery?.action, "generate-candidate");
  assert.equal(remediationAssetReady(f.item.id), false);
});

test("接口超时保留同一恢复检查点与候选，不转成质量驳回", async () => {
  const f = fixture();
  globalThis.fetch = async (_url, init) => {
    assert.ok(init?.signal); throw new DOMException("模拟接口超时", "TimeoutError");
  };
  await tickRejectionAssetRecoveries("http://fixture.local");
  const cycle = getRejectionRemediationCycle(f.cycleId)!;
  assert.equal(cycle.status, "assets_pending");
  assert.equal(cycle.audit.assetRecovery?.lastError?.code, "RECOVERY_HTTP_TIMEOUT");
  assert.equal(cycle.audit.assetRecovery?.qualityAttempts ?? 0, 0);
  assert.equal(cycle.jobId, f.parentId);
});

test("驳回已落库但响应超时后不重复驳回，并恢复设计改写而非原样重画", async () => {
  const f = fixture(true);
  let auditCalls = 0, rejectCalls = 0, designCalls = 0;
  adapter.run = async () => {
    auditCalls++;
    return { ok: true, output: { kind: "text", text: reviewText(false) } };
  };
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith("/reject")) {
      rejectCalls++;
      assert.ok(addRejection({ targetType: "asset-item", targetId: f.item.id, assetId: body.assetId, reason: body.reason }).ok);
      throw new DOMException("驳回已执行但响应超时", "TimeoutError");
    }
    assert.ok(String(url).endsWith("/design-brief"));
    designCalls++;
    return Response.json({ ok: true, mode: "immediate" });
  };
  await tickRejectionAssetRecoveries("http://fixture.local");
  let recovery = getRejectionRemediationCycle(f.cycleId)!.audit.assetRecovery!;
  assert.ok(recovery.pendingRejection);
  assert.equal(recovery.qualityAttempts, 1);
  assert.equal(recovery.technicalAttempts, 1);
  updateRejectionAssetRecovery(f.cycleId, { recovery: { ...recovery, nextCheckAt: undefined } });
  await tickRejectionAssetRecoveries("http://fixture.local");
  recovery = getRejectionRemediationCycle(f.cycleId)!.audit.assetRecovery!;
  assert.equal(recovery.pendingRejection, undefined);
  assert.equal(recovery.action, "rewrite-design");
  assert.equal(recovery.lastError?.kind, "quality");
  await tickRejectionAssetRecoveries("http://fixture.local");
  assert.deepEqual({ auditCalls, rejectCalls, designCalls }, { auditCalls: 1, rejectCalls: 1, designCalls: 1 });
});

test("后台非阻塞调度允许另一部剧在慢审核期间继续完成", async () => {
  const first = fixture(true), second = fixture(true);
  let release!: () => void, completedSecond!: () => void, completedFirst!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const secondDone = new Promise<void>((resolve) => { completedSecond = resolve; });
  const firstDone = new Promise<void>((resolve) => { completedFirst = resolve; });
  adapter.run = async (_ctx, request) => {
    if (request.referenceImages?.some((ref) => ref.path === first.imagePath)) await gate;
    return { ok: true, output: { kind: "text", text: reviewText(true) } };
  };
  globalThis.fetch = async (url) => {
    const f = String(url).includes(first.item.id) ? first : second;
    assert.ok(approveAssetItem(f.item.id, f.assetId).ok);
    if (f === second) completedSecond(); else completedFirst();
    return Response.json({ ok: true });
  };
  try {
    await tickRejectionAssetRecoveries("http://fixture.local", { wait: false });
    await Promise.race([secondDone, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("另一部剧被慢审核阻塞")), 2000))]);
    assert.equal(remediationAssetReady(first.item.id), false);
    assert.equal(remediationAssetReady(second.item.id), true);
  } finally {
    release();
    // A failed approval assertion must not leave the entire release verifier waiting forever.
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("首个恢复任务未在释放审核后完成审批")), 2000);
      firstDone.then(() => { clearTimeout(timeout); resolve(); }, error => { clearTimeout(timeout); reject(error); });
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
});

test("驳回独立审计服从供应商token/等待配置，同候选并发观察只调用一次", async () => {
  const f = fixture(true);
  let calls = 0, release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  adapter.run = async (ctx) => {
    calls++;
    assert.equal(ctx.profile.id, "text-codex-local");
    assert.equal(ctx.profile.config.maxTokens, 32768);
    assert.equal(ctx.profile.config.timeoutMs, 1_200_000);
    await gate;
    return { ok: true, output: { kind: "text", text: JSON.stringify({ covered: true, summary: "修正已吸收", checks: [], assetGaps: [] }) } };
  };
  const one = auditKeyframeRemediation(f.cycleId, "稳定木质桌案", []);
  const two = auditKeyframeRemediation(f.cycleId, "稳定木质桌案", []);
  await new Promise<void>((resolve) => setImmediate(resolve));
  try { assert.equal(calls, 1); } finally { release(); }
  assert.equal((await one).ok, true);
  assert.equal(await two, await one);
});

test("多个恢复周期共享同一资产时只有一个审核/审批执行者", async () => {
  const first = fixture(true), second = fixture(true);
  const sharedAudit = getRejectionRemediationCycle(first.cycleId)!.audit;
  run("UPDATE prompt_remediation_cycles SET audit_json=? WHERE id=?", toJson(sharedAudit), second.cycleId);
  let reviews = 0, approvals = 0;
  adapter.run = async () => {
    reviews++;
    return { ok: true, output: { kind: "text", text: reviewText(true) } };
  };
  globalThis.fetch = async (url) => {
    assert.ok(String(url).endsWith(`/${first.item.id}/approve`));
    approvals++;
    assert.ok(approveAssetItem(first.item.id, first.assetId).ok);
    return Response.json({ ok: true });
  };
  await tickRejectionAssetRecoveries("http://fixture.local");
  assert.deepEqual({ reviews, approvals }, { reviews: 1, approvals: 1 });
});

test("补资产接口畸形retryable字符串不能授权未知错误循环", async () => {
  const f = fixture();
  updateRejectionAssetRecovery(f.cycleId, { recovery: { wave: 1, itemId: f.item.id, phase: "brief", jobId: "old-brief" } });
  globalThis.fetch = async () => Response.json({ ok: false,
    error: { code: "UNKNOWN_TERMINAL", message: "未知故障", retryable: "true" } }, { status: 400 });
  await tickRejectionAssetRecoveries("http://fixture.local");
  const cycle = getRejectionRemediationCycle(f.cycleId)!;
  assert.equal(cycle.status, "audit_failed");
  assert.equal(cycle.audit.assetRecovery?.technicalAttempts ?? 0, 0);
  assert.equal(cycle.audit.assetRecovery?.lastError?.code, "UNKNOWN_TERMINAL");
});

test("设定任务技术失败从原步骤退避重试，不消耗图片质量预算；取消任务不复活", async () => {
  const f = fixture();
  updateRejectionAssetRecovery(f.cycleId, { recovery: { wave: 1, itemId: f.item.id, phase: "brief", jobId: "old-brief" } });
  const methods: string[] = [];
  globalThis.fetch = async (url, init) => {
    methods.push(init!.method!);
    if (String(url).endsWith("/design-brief/old-brief")) return Response.json({ status: "failed", job: { id: "old-brief" },
      error: { code: "CODEX_TIMEOUT", message: "等待超时", retryable: true } });
    assert.ok(String(url).endsWith("/design-brief"));
    assert.equal(JSON.parse(String(init?.body)).recoveryCycleId, `${f.cycleId}:brief-retry:1`);
    return Response.json({ mode: "background", job: { id: "retry-brief" } });
  };
  await tickRejectionAssetRecoveries("http://fixture.local");
  const recovery = getRejectionRemediationCycle(f.cycleId)!.audit.assetRecovery!;
  assert.equal(recovery.technicalAttempts, 1);
  assert.equal(recovery.qualityAttempts ?? 0, 0);
  assert.equal(recovery.action, "rewrite-design");
  updateRejectionAssetRecovery(f.cycleId, { recovery: { ...recovery, nextCheckAt: undefined } });
  await tickRejectionAssetRecoveries("http://fixture.local");
  assert.deepEqual(methods, ["POST", "POST"]);
  assert.equal(getRejectionRemediationCycle(f.cycleId)!.audit.assetRecovery!.technicalAttempts, 1);
  globalThis.fetch = async () => Response.json({ status: "cancelled", job: { id: "retry-brief" } });
  await tickRejectionAssetRecoveries("http://fixture.local");
  assert.equal(getRejectionRemediationCycle(f.cycleId)!.status, "audit_failed");
  assert.equal(getRejectionRemediationCycle(f.cycleId)!.audit.assetRecovery!.lastError?.code, "ASSET_BRIEF_CANCELLED");
});

test("补资产审核连续五次超时后低频重审原候选，服务恢复自动批准，不转人工或重新生图", async () => {
  const f = fixture(true); let reviews = 0, approvals = 0;
  adapter.run = async () => {
    reviews++;
    return reviews <= 5 ? { ok: false, error: { code: "CODEX_TIMEOUT", message: "服务暂不可用", retryable: true } }
      : { ok: true, output: { kind: "text", text: reviewText(true) } };
  };
  globalThis.fetch = async url => {
    assert.ok(String(url).endsWith(`/${f.item.id}/approve`), "only approve original candidate, never generate");
    approvals++; assert.ok(approveAssetItem(f.item.id, f.assetId).ok);
    return Response.json({ ok: true });
  };
  for (let attempt = 1; attempt <= 5; attempt++) {
    await tickRejectionAssetRecoveries("http://fixture.local");
    const cycle = getRejectionRemediationCycle(f.cycleId)!;
    const recovery = cycle.audit.assetRecovery!;
    assert.equal(cycle.status, "assets_pending"); assert.equal(recovery.technicalAttempts, attempt);
    assert.equal(recovery.qualityAttempts ?? 0, 0); assert.equal(recovery.action, "retry-review");
    if (attempt >= 3) assert.ok(Date.parse(recovery.nextCheckAt!) - Date.now() > 290_000);
    await tickRejectionAssetRecoveries("http://fixture.local");
    assert.equal(reviews, attempt, "not due: no repeated paid review"); assert.equal(approvals, 0);
    updateRejectionAssetRecovery(f.cycleId, { recovery: { ...recovery, nextCheckAt: undefined } });
  }
  await tickRejectionAssetRecoveries("http://fixture.local");
  assert.equal(reviews, 6); assert.equal(approvals, 1); assert.equal(remediationAssetReady(f.item.id), true);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.item.id)!.n, 0);
});

test("审核期间人工批准资产后，迟到的驳回结果不能撤回人工成果", async () => {
  const f = fixture(true);
  adapter.run = async () => {
    assert.ok(approveAssetItem(f.item.id, f.assetId).ok);
    return { ok: true, output: { kind: "text", text: reviewText(false) } };
  };
  let writes = 0;
  globalThis.fetch = async () => { writes++; return Response.json({ ok: true }); };
  await tickRejectionAssetRecoveries("http://fixture.local");
  assert.equal(writes, 0);
  assert.equal(remediationAssetReady(f.item.id), true);
  assert.equal(getRejectionRemediationCycle(f.cycleId)?.audit.assetRecovery?.qualityAttempts ?? 0, 0);
});

test("自动补资产保留原运行归属；审核期间暂停不审批，取消后不继续检查", async () => {
  const f = fixture(true);
  const pipeline = getEpisodePipeline(f.episode.id)!;
  const request = JSON.parse(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", f.parentId)!.input_json);
  request.options.pipelineOwner = { pipelineId: pipeline.id, runId: pipeline.runId };
  run("UPDATE jobs SET input_json=? WHERE id=?", toJson(request), f.parentId);
  let reviews = 0, writes = 0;
  adapter.run = async () => {
    reviews++; pauseEpisodePipeline(f.episode.id);
    return { ok: true, output: { kind: "text", text: reviewText(true) } };
  };
  globalThis.fetch = async () => { writes++; return Response.json({ ok: true }); };
  await tickRejectionAssetRecoveries("http://fixture.local");
  assert.equal(writes, 0); assert.equal(reviews, 1); assert.equal(remediationAssetReady(f.item.id), false);
  const snapshot = getRejectionRemediationCycle(f.cycleId)!;
  await tickRejectionAssetRecoveries("http://fixture.local");
  assert.deepEqual(getRejectionRemediationCycle(f.cycleId), snapshot);
  cancelEpisodePipeline(f.episode.id);
  await tickRejectionAssetRecoveries("http://fixture.local");
  assert.equal(writes, 0); assert.equal(reviews, 1);
});
