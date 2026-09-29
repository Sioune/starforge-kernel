import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-remediation-assets-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { db, get, nowIso, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { approveAssetDesignBrief, approveAssetItem, createAssetItem } = await import("../assets/asset-items.ts");
const { createJob } = await import("../engine/runner.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { startEpisodePipeline } = await import("../pipeline/episode-pipeline.ts");
const { getRejectionRemediationCycle, remediationAssetReady } = await import("./rejection-remediation.ts");
const { tickRejectionAssetRecoveries } = await import("./rejection-asset-recovery.ts");
const { api } = await import("../api.ts");

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

test("后期发现的资产就绪后自动重写复审，不重复生成或绕过审计", async () => {
  upsertProfile({ id: "text-local", label: "测试文本", capability: "text", adapter: "local-text", enabled: true, config: {} });
  const drama = createDrama({ title: "驳回缺口闭环" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "测试集", sourceScript: "角色持玉佩站在桌边。" });
  const shot = createShot({ episodeId: episode.id, code: "SH005", title: "玉佩", durationMs: 5000 });
  startEpisodePipeline(episode.id, { resplitPolicy: "continue", autoReviewEnabled: false, textProfileId: "text-local" });
  const itemId = "ait_late_prop";
  const assetId = "ast_late_prop";
  const imagePath = join(testDataDir, "late-prop.png");
  writeFileSync(imagePath, "image");
  const now = nowIso();
  run(`INSERT INTO asset_items
    (id,drama_id,kind,entity_code,entity_name,item_type,uid,title,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, itemId, drama.id, "prop", "PROP01", "桌案陈设", "prop-master", "S-PROP-PROP01-A-00", "桌案陈设形制锚点", "generated", now, now);
  run(`INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, assetId, drama.id, itemId, "image", "image/png", imagePath, 5, assetId, 0, now);
  assert.equal(addShotAssetRef({ shotId: shot.id, itemId, role: "prop" }).ok, true);
  const cycleId = "rem_late_asset";
  const first = createJob({ capability: "text", targetType: "shot", targetId: shot.id,
    profileId: "text-local", request: { prompt: "原始四格提示词",
      options: { promptTarget: "keyframe", remediationCycleId: cycleId } } });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  run(`INSERT INTO prompt_remediation_cycles
    (id,shot_id,trigger_media_kind,target,status,rejection_ids_json,rejection_snapshot_json,job_id,profile_id,audit_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, cycleId, shot.id, "image", "keyframe", "assets_pending",
    toJson(["rej_jade"]), toJson([{ id: "rej_jade", reason: "玉佩形制不符", mediaKind: "image" }]),
    first.job.id, "text-local", toJson({ covered: false, summary: "发现晚到资产", checks: [],
      missing: [{ rejectionId: "ASSET-COVERAGE", covered: false, evidence: "桌案陈设未挂载", missingInstruction: "补齐资产并重写" }],
      assetCooperation: { requested: 1, createdItems: 0, createdUids: [], addedRefs: 1,
        mounted: [{ itemId, uid: "S-PROP-PROP01-A-00", title: "桌案陈设形制锚点", created: false }], skipped: [], complete: true },
      assetRecovery: { wave: 1 } }), now, now);
  assert.equal(remediationAssetReady(itemId), false);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    assert.equal(init?.method, "POST");
    const approved = approveAssetItem(itemId, assetId);
    assert.equal(approved.ok, true);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await tickRejectionAssetRecoveries("http://127.0.0.1:1");
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(remediationAssetReady(itemId), true);
  assert.equal(getRejectionRemediationCycle(cycleId)?.status, "assets_pending");
  await tickRejectionAssetRecoveries("http://127.0.0.1:1");
  assert.equal(getRejectionRemediationCycle(cycleId)?.status, "audit_retry");
  const nextJobId = getRejectionRemediationCycle(cycleId)?.jobId;
  assert.notEqual(nextJobId, first.job.id);
  const stalePoll = await api.request(`/shots/${shot.id}/write-prompt/codex/${first.job.id}`, { method: "POST" });
  assert.equal(stalePoll.status, 200);
  const staleBody = await stalePoll.json() as { status: string; job: { id: string } };
  assert.equal(staleBody.status, "retrying");
  assert.equal(staleBody.job.id, nextJobId);
  const count = get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE target_id=?", shot.id)?.n;
  assert.equal(count, 2);
  assert.equal(await tickRejectionAssetRecoveries("http://127.0.0.1:1"), false);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE target_id=?", shot.id)?.n, 2);
});

test("历史 audit_failed 周期在资产补齐后从原检查点恢复一次", async () => {
  const drama = createDrama({ title: "旧版资产断点恢复" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "恢复集", sourceScript: "桌案前对话。" });
  const shot = createShot({ episodeId: episode.id, code: "SH005", title: "桌案", durationMs: 5000 });
  startEpisodePipeline(episode.id, { resplitPolicy: "continue", autoReviewEnabled: false, textProfileId: "text-local" });
  const itemId = "ait_legacy_prop";
  const assetId = "ast_legacy_prop";
  const imagePath = join(testDataDir, "legacy-prop.png");
  writeFileSync(imagePath, "image");
  const now = nowIso();
  run(`INSERT INTO asset_items
    (id,drama_id,kind,entity_code,entity_name,item_type,uid,title,status,approved_asset_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, itemId, drama.id, "prop", "PROP02", "东宫桌案陈设", "prop-master",
    "S-PROP-PROP02-A-00", "东宫桌案陈设形制锚点", "approved", assetId, now, now);
  run(`INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, assetId, drama.id, itemId, "image", "image/png", imagePath, 5, assetId, 1, now);
  assert.equal(addShotAssetRef({ shotId: shot.id, itemId, role: "prop" }).ok, true);
  const cycleId = "rem_legacy_asset";
  const first = createJob({ capability: "text", targetType: "shot", targetId: shot.id,
    profileId: "text-local", request: { prompt: "旧版四格提示词",
      options: { promptTarget: "keyframe", remediationCycleId: cycleId, remediationAttempt: 1 } } });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  run("UPDATE jobs SET status='succeeded', finished_at=? WHERE id=?", now, first.job.id);
  run(`INSERT INTO prompt_remediation_cycles
    (id,shot_id,trigger_media_kind,target,status,rejection_ids_json,rejection_snapshot_json,job_id,profile_id,audit_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, cycleId, shot.id, "image", "keyframe", "audit_failed",
    toJson(["rej_jade"]), toJson([{ id: "rej_jade", reason: "玉佩形制不符", mediaKind: "image" }]),
    first.job.id, "text-local", toJson({ covered: false, summary: "桌案资产缺口", checks: [],
      missing: [{ rejectionId: "ASSET-COVERAGE", covered: false, evidence: "桌案未挂载", missingInstruction: "补齐并重写" }],
      assetCooperation: { requested: 1, createdItems: 0, createdUids: [], addedRefs: 1,
        mounted: [{ itemId, uid: "S-PROP-PROP02-A-00", title: "桌案", created: false }], skipped: [], complete: true } }), now, now);
  assert.equal(await tickRejectionAssetRecoveries("http://127.0.0.1:1"), true);
  assert.equal(getRejectionRemediationCycle(cycleId)?.status, "assets_pending");
  assert.equal(getRejectionRemediationCycle(cycleId)?.audit.assetRecovery?.wave, 2);
  assert.equal(await tickRejectionAssetRecoveries("http://127.0.0.1:1"), true);
  assert.equal(getRejectionRemediationCycle(cycleId)?.status, "audit_retry");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE target_id=?", shot.id)?.n, 2);
});

test("新建缺口资产按设定、生图、质检、审批顺序推进", async () => {
  upsertProfile({ id: "image-local", label: "测试生图", capability: "image", adapter: "local-image", enabled: true, config: {} });
  const drama = createDrama({ title: "新资产自动补齐" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "补齐集", sourceScript: "桌案陈设。" });
  const shot = createShot({ episodeId: episode.id, code: "SH002", title: "桌案", durationMs: 5000 });
  startEpisodePipeline(episode.id, { resplitPolicy: "continue", autoReviewEnabled: false, textProfileId: "text-local" });
  const item = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "DESK01", entityName: "桌案陈设",
    itemType: "prop-master", title: "桌案陈设形制锚点", prompt: "青铜烛台、漆器托盘、白瓷酒壶" });
  assert.equal(addShotAssetRef({ shotId: shot.id, itemId: item.id, role: "prop" }).ok, true);
  const cycleId = "rem_new_asset";
  const first = createJob({ capability: "text", targetType: "shot", targetId: shot.id,
    profileId: "text-local", request: { prompt: "四格桌案提示词", options: { remediationCycleId: cycleId, remediationAttempt: 0 } } });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const now = nowIso();
  run(`INSERT INTO prompt_remediation_cycles
    (id,shot_id,trigger_media_kind,target,status,rejection_ids_json,rejection_snapshot_json,job_id,profile_id,audit_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, cycleId, shot.id, "image", "keyframe", "assets_pending",
    toJson(["rej_prop"]), toJson([{ id: "rej_prop", reason: "桌案缺失", mediaKind: "image" }]),
    first.job.id, "text-local", toJson({ covered: false, summary: "需要资产", checks: [],
      missing: [{ rejectionId: "ASSET-COVERAGE", covered: false, evidence: "缺少陈设", missingInstruction: "补齐" }],
      assetCooperation: { requested: 1, createdItems: 1, createdUids: [item.uid], addedRefs: 1,
        mounted: [{ itemId: item.id, uid: item.uid, title: item.title, created: true }], skipped: [], complete: true },
      assetRecovery: { wave: 1 } }), now, now);
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  let imageJobId = "";
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    calls.push(path);
    if (path.endsWith("/approve")) {
      assert.equal(init?.method, "POST");
      assert.equal(approveAssetItem(item.id, "ast_new_prop").ok, true);
      return Response.json({ ok: true });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { recoveryCycleId?: string; autoApprove?: boolean };
    assert.equal(body.recoveryCycleId, cycleId);
    if (path.endsWith("/design-brief")) {
      assert.ok(approveAssetDesignBrief(item.id, { prompt: "青铜烛台、漆器托盘、白瓷酒壶，干净单体参考图" }));
      return Response.json({ ok: true, mode: "immediate" });
    }
    assert.ok(path.endsWith("/generate"));
    assert.equal(body.autoApprove, false);
    const created = createJob({ capability: "image", targetType: "asset-item", targetId: item.id,
      profileId: "image-local", request: { prompt: "桌案资产图" } });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error("生图任务创建失败");
    imageJobId = created.job.id;
    return Response.json({ ok: true, job: created.job });
  };
  try {
    await tickRejectionAssetRecoveries("http://127.0.0.1:1");
    await tickRejectionAssetRecoveries("http://127.0.0.1:1");
    assert.deepEqual(calls.map((path) => path.split("/").at(-1)), ["design-brief", "generate"]);
    assert.equal(getRejectionRemediationCycle(cycleId)?.audit.assetRecovery?.jobId, imageJobId);
    const imagePath = join(testDataDir, "new-prop.png");
    writeFileSync(imagePath, "image");
    run("UPDATE jobs SET status='succeeded', finished_at=? WHERE id=?", nowIso(), imageJobId);
    run(`INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,job_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, "ast_new_prop", drama.id, item.id, "image", "image/png", imagePath, 5, "new-prop", 0, imageJobId, nowIso());
    await tickRejectionAssetRecoveries("http://127.0.0.1:1");
    await tickRejectionAssetRecoveries("http://127.0.0.1:1");
    assert.equal(remediationAssetReady(item.id), true);
    await tickRejectionAssetRecoveries("http://127.0.0.1:1");
    assert.equal(getRejectionRemediationCycle(cycleId)?.status, "audit_retry");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("旧周期之后已有优选成片时，禁止覆盖当前镜头并将旧结果作废", async () => {
  const drama = createDrama({ title: "旧周期作废保护" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "成片集", sourceScript: "玉佩入镜。" });
  const shot = createShot({ episodeId: episode.id, code: "SH005", title: "玉佩", durationMs: 5000 });
  const cycleId = "rem_superseded";
  const createdAt = "2026-01-01T00:00:00.000Z";
  const selectedAt = "2026-01-02T00:00:00.000Z";
  run(`INSERT INTO prompt_remediation_cycles
    (id,shot_id,trigger_media_kind,target,status,rejection_ids_json,rejection_snapshot_json,profile_id,audit_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, cycleId, shot.id, "image", "keyframe", "ready", toJson([]), toJson([]),
    "text-local", toJson({ covered: true, summary: "旧提示词已审计", checks: [], missing: [], checkedAt: nowIso() }),
    createdAt, createdAt);
  run(`INSERT INTO assets (id,drama_id,shot_id,kind,mime,path,bytes,sha256,selected,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, "ast_later_video", drama.id, shot.id, "video", "video/mp4", "later.mp4", 1,
    "later", 1, selectedAt);
  const before = get<{ keyframe_prompt: string }>("SELECT keyframe_prompt FROM shots WHERE id=?", shot.id)?.keyframe_prompt;
  const response = await api.request(`/shots/${shot.id}`, { method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ remediationId: cycleId, keyframePrompt: "过期的旧提示词" }) });
  assert.equal(response.status, 409);
  assert.equal(get<{ keyframe_prompt: string }>("SELECT keyframe_prompt FROM shots WHERE id=?", shot.id)?.keyframe_prompt, before);
  assert.equal(await tickRejectionAssetRecoveries("http://127.0.0.1:1"), true);
  assert.equal(getRejectionRemediationCycle(cycleId)?.status, "audit_failed");
});
