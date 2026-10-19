import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, afterEach, test } from "node:test";

assert(process.env.KERNEL_MEDIA_RESOURCE_DB, "Run with the explicit test-runtime-isolation preload");
const tempRoot = realpathSync(tmpdir()), directory = mkdtempSync(join(tempRoot, "starforge-manual-qc-dispatch-"));
Object.assign(process.env, { KERNEL_DATA_DIR: directory, NODE_ENV: "test" });
const { db, get, run, toJson, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, updateShot, selectedAssets } = await import("../domain.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { createJob, getJobExecution } = await import("../engine/runner.ts");
const { getKeyframeImageQc, runKeyframeImageQc } = await import("../shots/keyframe-image-qc.ts");
const { manualKeyframeQcContext, dispatchManualKeyframeQc, manualKeyframeQcDispatchSnapshot,
  manualKeyframeQcPending } = await import("./manual-keyframe-qc.ts");
const adapter = getAdapter("codex-agent")!, originalRun = adapter.run;
afterEach(async () => { await settled(); adapter.run = originalRun; });
after(() => {
  db.close(); assert.equal(dirname(directory), tempRoot); assert.equal(realpathSync(directory), directory);
  assert(basename(directory).startsWith("starforge-manual-qc-dispatch-")); rmSync(directory, { recursive: true, force: true });
});

function answer() {
  return { overall: "pass", score: 99, summary: "四格成立", hardIssues: [], warnings: [], feedback: "", findings: [], propStates: [] };
}
function fixture() {
  upsertProfile({ id: "text-codex-local", label: "Private visual model", capability: "text", adapter: "codex-agent", enabled: true, config: {} });
  const drama = createDrama({ title: "手动图片独立QC", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "无需运行中流水线" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "无人空景", prompt: "无人空房，窗户保持关闭。",
    keyframePrompt: "四宫格空房，关闭窗户，机位逐格靠近。", keyframePanels: ["左上", "右上", "左下", "右下"].map((position, i) => ({
      position, role: ["First", "过渡1", "过渡2", "Last"][i]!, description: "空房窗户始终关闭。" })),
    specJson: toJson({ firstFrame: "空房关闭窗户", lastFrame: "机位靠近关闭窗户" }) });
  function image() {
    const context = manualKeyframeQcContext(shot.id); assert(context);
    const made = createJob({ capability: "image", targetType: "shot", targetId: shot.id, profileId: "image-codex-local",
      manualKeyframeQc: context, request: { prompt: "本次手动提交的四宫格草稿", options: { taskRole: "keyframe-image" } } });
    assert(made.ok);
    const path = join(directory, newId("manual") + ".png");
    copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
    const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path,
      bytes: 1, width: 768, height: 1024, sha256: newId("sha") });
    run("UPDATE assets SET job_id=? WHERE id=?", made.job.id, asset.id);
    run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=?,cost_micros=1234 WHERE id=?",
      toJson({ kind: "file", path, assetId: asset.id }), nowIso(), made.job.id);
    return { jobId: made.job.id, asset, context };
  }
  let calls = 0;
  adapter.run = async (_ctx, request) => { assert.equal(request.options?.taskRole, "keyframe-image-qc"); calls++;
    return { ok: true, output: { kind: "text", text: toJson(answer()) } }; };
  return { drama, episode, shot, image, calls: () => calls };
}
async function until(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 30_000;
  while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert(predicate(), message);
}
async function settled() { await until(() => manualKeyframeQcDispatchSnapshot().active.length === 0, "Private reviews settle"); }
async function dispatchAndSettle() {
  // A bounded round-robin cursor may wrap on a subsequent tick; no test needs
  // to sleep for the production timer or bypass the real dispatch function.
  dispatchManualKeyframeQc(); await settled(); dispatchManualKeyframeQc(); await settled();
}

test("无流水线的明确手动新图也独立QC；只写报告，不优选、不改原图像任务及付款", async () => {
  const f = fixture(), image = f.image();
  assert.equal(image.context.pipelineId, undefined);
  const before = get("SELECT * FROM jobs WHERE id=?", image.jobId);
  assert.equal(manualKeyframeQcPending(f.shot.id), true);
  await dispatchAndSettle();
  assert.equal(f.calls(), 1); assert.equal(getKeyframeImageQc(image.asset.id)?.status, "passed");
  assert.equal(selectedAssets(f.shot.id, "image"), undefined); assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", image.jobId), before);
  assert.equal(manualKeyframeQcPending(f.shot.id), false);
});

test("有界派发立即返回，两张并发占位；同镜后续每张成功图都审核而非只取最新", async () => {
  const f = fixture(), images = Array.from({ length: 5 }, () => f.image());
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  adapter.run = async () => { calls++; await gate; return { ok: true, output: { kind: "text", text: toJson(answer()) } }; };
  const dispatched = dispatchManualKeyframeQc();
  assert.equal(dispatched.started, 2); assert.equal(dispatched.inFlight, 2);
  assert.equal(dispatchManualKeyframeQc().started, 0); assert.equal(manualKeyframeQcDispatchSnapshot().active.length, 2);
  try { await until(() => calls > 0, "Actual private visual review begins"); }
  finally { release(); }
  await settled();
  for (let i = 0; i < 5; i++) await dispatchAndSettle();
  assert.equal(calls, images.length);
  for (const image of images) assert.equal(getKeyframeImageQc(image.asset.id)?.status, "passed");
  assert.equal(selectedAssets(f.shot.id, "image"), undefined);
});

for (const corruption of ["final-request", "job-id", "asset-job", "source-drift", "missing-file", "no-receipt"] as const)
test(`无效/陈旧手动回执不发模型且不让UI永久等待：${corruption}`, async () => {
  const f = fixture(), image = f.image(), request = getJobExecution(image.jobId)!.request;
  if (corruption === "asset-job") run("UPDATE assets SET job_id=NULL WHERE id=?", image.asset.id);
  else if (corruption === "source-drift") updateShot(f.shot.id, { prompt: "用户已确认另一处画面输入" });
  else if (corruption === "missing-file") unlinkSync(image.asset.path);
  else {
    if (corruption === "final-request") request.prompt += "被改写的已绑定请求";
    if (corruption === "job-id") (request.options!.manualKeyframeQc as any).jobId = "foreign-job";
    if (corruption === "no-receipt") delete request.options!.manualKeyframeQc;
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson(request), image.jobId);
  }
  assert.equal(manualKeyframeQcPending(f.shot.id), false); await dispatchAndSettle();
  assert.equal(f.calls(), 0); assert.equal(getKeyframeImageQc(image.asset.id), null);
});

test("QC技术错误最多自动3次，20/40秒退避保留pending；到上限停止且图像任务不变", async () => {
  const f = fixture(), image = f.image(), before = get("SELECT * FROM jobs WHERE id=?", image.jobId);
  let calls = 0;
  adapter.run = async () => { calls++; return { ok: false, error: { code: "CODEX_TIMEOUT", message: "私有超时", retryable: true } }; };
  for (let attempt = 1; attempt <= 3; attempt++) {
    await dispatchAndSettle();
    const row = get<{ error_json: string }>("SELECT error_json FROM keyframe_image_qc WHERE asset_id=?", image.asset.id)!;
    const error = JSON.parse(row.error_json); assert.equal(calls, attempt); assert.equal(error.manualAutoQc.attempts, attempt);
    assert.equal(error.manualAutoQc.jobId, image.jobId);
    assert.equal(manualKeyframeQcPending(f.shot.id), attempt < 3);
    if (attempt < 3) {
      assert(Date.parse(error.manualAutoQc.nextCheckAt) >= Date.now() + (attempt === 1 ? 15_000 : 35_000));
      await dispatchAndSettle(); assert.equal(calls, attempt, "Backoff prevents immediate visual calls");
      error.manualAutoQc.nextCheckAt = "1970-01-01T00:00:00.000Z";
      run("UPDATE keyframe_image_qc SET error_json=? WHERE asset_id=?", toJson(error), image.asset.id);
    }
  }
  await dispatchAndSettle(); assert.equal(calls, 3); assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", image.jobId), before);
});

test("UI pending读取零写入；项目改为DeepSeek或视觉通道停用后不派发也不假通过", async () => {
  const f = fixture(), image = f.image();
  const changes = () => get<{ n: number }>("SELECT total_changes() n")!.n;
  const before = changes(); assert(manualKeyframeQcPending(f.shot.id)); assert.equal(changes(), before);
  run("UPDATE dramas SET engine_preferences_json=? WHERE id=?", toJson({ automationMode: "deepseek" }), f.drama.id);
  assert.equal(manualKeyframeQcContext(f.shot.id), undefined); assert.equal(manualKeyframeQcPending(f.shot.id), false);
  await dispatchAndSettle(); assert.equal(f.calls(), 0); assert.equal(getKeyframeImageQc(image.asset.id), null);
  run("UPDATE dramas SET engine_preferences_json=? WHERE id=?", toJson({ automationMode: "codex" }), f.drama.id);
  upsertProfile({ id: "text-codex-local", label: "Disabled visual route", capability: "text", adapter: "codex-agent", enabled: false, config: {} });
  assert.equal(manualKeyframeQcPending(f.shot.id), false); await dispatchAndSettle(); assert.equal(f.calls(), 0);
});

test("QC等待期间输入变化，旧结论由实际QC输入围栏拒绝，派发器不选择或恢复", async () => {
  const f = fixture(), image = f.image();
  let release!: () => void, entered = false; const gate = new Promise<void>(resolve => { release = resolve; });
  adapter.run = async () => { entered = true; await gate; return { ok: true, output: { kind: "text", text: toJson(answer()) } }; };
  dispatchManualKeyframeQc();
  try { await until(() => entered, "Private QC reaches await"); updateShot(f.shot.id, { prompt: "新的确认剧情" }); }
  finally { release(); }
  await settled(); assert.equal(getKeyframeImageQc(image.asset.id)?.status, "error");
  assert.equal(getKeyframeImageQc(image.asset.id)?.error?.code, "KEYFRAME_IMAGE_QC_INPUT_CHANGED");
  assert.equal(manualKeyframeQcPending(f.shot.id), false); assert.equal(selectedAssets(f.shot.id, "image"), undefined);
});

test("重新载入派发器发现未完成新回执；之后新任务仍可派发且不反复复核已完成图片", async () => {
  const f = fixture(), first = f.image();
  const restarted = await import(`./manual-keyframe-qc.ts?private-restart=${newId("test")}`);
  restarted.dispatchManualKeyframeQc();
  await until(() => restarted.manualKeyframeQcDispatchSnapshot().active.length === 0, "Restart discovers pending receipt");
  assert.equal(getKeyframeImageQc(first.asset.id)?.status, "passed"); assert.equal(f.calls(), 1);
  const second = f.image();
  for (let tick = 0; tick < 3; tick++) {
    restarted.dispatchManualKeyframeQc();
    await until(() => restarted.manualKeyframeQcDispatchSnapshot().active.length === 0, "New job remains reachable after cursor wrap");
  }
  assert.equal(getKeyframeImageQc(second.asset.id)?.status, "passed"); assert.equal(f.calls(), 2);
  assert.equal(restarted.manualKeyframeQcPending(f.shot.id), false);
});

test("第2次QC执行中断后从持久claim恢复，重启仅剩第3次自动审核；人工force仍允许", async () => {
  const f = fixture(), image = f.image(), originalJob = get("SELECT * FROM jobs WHERE id=?", image.jobId);
  let calls = 0, release!: () => void;
  const secondAttempt = new Promise<void>(resolve => { release = resolve; });
  adapter.run = async () => {
    calls++; if (calls === 2) await secondAttempt;
    return { ok: false, error: { code: "CODEX_TIMEOUT", message: "可控私有中断/超时", retryable: true } };
  };
  function makeDue() {
    const row = get<{ error_json: string }>("SELECT error_json FROM keyframe_image_qc WHERE asset_id=?", image.asset.id)!;
    const error = JSON.parse(row.error_json); error.manualAutoQc.nextCheckAt = "1970-01-01T00:00:00.000Z";
    run("UPDATE keyframe_image_qc SET error_json=? WHERE asset_id=?", toJson(error), image.asset.id);
  }
  await dispatchAndSettle(); assert.equal(calls, 1); makeDue();
  dispatchManualKeyframeQc(); dispatchManualKeyframeQc();
  try {
    await until(() => calls === 2, "Second actual automatic review is running");
    const running = get<{ status: string; error_json: string | null; report_json: string }>(
      "SELECT status,error_json,report_json FROM keyframe_image_qc WHERE asset_id=?", image.asset.id)!;
    assert.equal(running.status, "running"); assert.equal(running.error_json, null);
    assert.deepEqual(JSON.parse(running.report_json)._execution.manualAutoQc, { jobId: image.jobId, attempts: 2 },
      "The current attempt is persisted before the model, even while error_json is cleared");
    // A fresh module has the empty process-local singleflight map of a restarted
    // server. The original worker is deliberately held, then its late result
    // must lose the persisted owner/status guard after recovery.
    const restartedQc = await import(`../shots/keyframe-image-qc.ts?private-recovery=${newId("test")}`);
    assert.equal(restartedQc.recoverInterruptedKeyframeImageQcs(), 1);
    const recovered = getKeyframeImageQc(image.asset.id)!;
    assert.equal(recovered.error?.code, "KEYFRAME_IMAGE_QC_INTERRUPTED");
    const saved = JSON.parse(get<{ error_json: string }>("SELECT error_json FROM keyframe_image_qc WHERE asset_id=?", image.asset.id)!.error_json);
    assert.equal(saved.manualAutoQc.attempts, 2); assert(saved.manualAutoQc.nextCheckAt);
  } finally { release(); }
  await settled();
  const restarted = await import(`./manual-keyframe-qc.ts?private-midflight-restart=${newId("test")}`);
  restarted.dispatchManualKeyframeQc(); await until(() => !restarted.manualKeyframeQcDispatchSnapshot().active.length, "Recovered cooldown is respected");
  assert.equal(calls, 2); assert.equal(restarted.manualKeyframeQcPending(f.shot.id), true);
  makeDue();
  for (let i = 0; i < 3; i++) {
    restarted.dispatchManualKeyframeQc(); await until(() => !restarted.manualKeyframeQcDispatchSnapshot().active.length, "Last automatic attempt settles");
  }
  assert.equal(calls, 3); assert.equal(restarted.manualKeyframeQcPending(f.shot.id), false);
  const again = await import(`./manual-keyframe-qc.ts?private-budget-restart=${newId("test")}`);
  assert.equal(again.dispatchManualKeyframeQc().started, 0); assert.equal(calls, 3);
  await runKeyframeImageQc(f.shot.id, image.asset.id, { force: true }); assert.equal(calls, 4, "An explicit human recheck is not blocked by the automatic budget");
  assert.equal(again.dispatchManualKeyframeQc().started, 0); assert.equal(again.manualKeyframeQcPending(f.shot.id), false);
  assert.deepEqual(get("SELECT * FROM jobs WHERE id=?", image.jobId), originalJob);
});

test("无回执初始化高检索起点后删除任务，新人工任务复用低rowid也即时发现", async () => {
  // This file owns an entirely private DB. Remove only its finished fixtures,
  // then model the same implicit-rowid reuse caused by deleting a project.
  run("DELETE FROM assets"); run("DELETE FROM jobs");
  const f = fixture();
  const old = createJob({ capability: "image", targetType: "shot", targetId: f.shot.id,
    profileId: "image-codex-local", request: { prompt: "没有新版QC回执的历史任务" } });
  assert(old.ok); run("UPDATE jobs SET rowid=9000 WHERE id=?", old.job.id);
  const cold = await import(`./manual-keyframe-qc.ts?private-rowid-floor=${newId("test")}`);
  assert.equal(cold.dispatchManualKeyframeQc().started, 0, "No receipt initializes the old search floor above 9000");
  run("DELETE FROM jobs WHERE id=?", old.job.id);
  const image = f.image();
  assert(get<{ sequence: number }>("SELECT rowid AS sequence FROM jobs WHERE id=?", image.jobId)!.sequence < 9000);
  assert.equal(cold.manualKeyframeQcPending(f.shot.id), true, "Actual server insertion invalidates cached search bounds");
  assert.equal(cold.dispatchManualKeyframeQc().started, 1);
  await until(() => cold.manualKeyframeQcDispatchSnapshot().active.length === 0, "Lower-rowid manual image is reviewed without restarting");
  assert.equal(f.calls(), 1); assert.equal(getKeyframeImageQc(image.asset.id)?.status, "passed");
  assert.equal(cold.manualKeyframeQcPending(f.shot.id), false);
});
