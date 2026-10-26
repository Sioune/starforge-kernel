import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
const directory = mkdtempSync(join(tmpdir(), "starforge-manual-metrics-"));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_JIMENG_AUTO_TAKEOVER = "1"; // Local task package only; no worker is started.
const { db, run, get, all, toJson } = await import("../db.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
const { createAssetItem, addDependency } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { startEpisodePipeline } = await import("./episode-pipeline.ts");
const { observePipelineExecution, executionMetricsSnapshot } = await import("./execution-metrics.ts");
const { beginManualIntervention, settleManualIntervention, manualMutationTarget } = await import("./manual-interventions.ts");
const { api } = await import("../api.ts");
const { jimengBrowserAdapter, claimJimengBrowserTask, getJimengBrowserTask, updateJimengBrowserTask } = await import("../providers/adapters/jimeng-browser.ts");
const { getProfile } = await import("../providers/registry.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
let seq = 0;
function fixture(dramaId?: string) {
  const drama = dramaId ? { id: dramaId } : createDrama({ title: "人工介入测试" });
  const episode = createEpisode({ dramaId: drama.id, code: `E${++seq}`, title: "统计" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "统计", prompt: "无人空景" });
  startEpisodePipeline(episode.id, { executionMode: "end-to-end" });
  const row = () => get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  return { drama, episode, shot, row };
}
function finish(f: ReturnType<typeof fixture>, delivered = true, status = "completed") {
  run("UPDATE episode_pipelines SET status=?,state_json=? WHERE episode_id=?", status,
    toJson(delivered ? { completionTarget: "subtitled-final", deliveryQc: { masterReady: true, subtitleReady: true, subtitleStale: false } } : {}), f.episode.id);
  observePipelineExecution(f.row());
}
const events = (runId: string) => all<any>("SELECT * FROM automation_manual_interventions WHERE run_id=?", runId);

test("实际改稿/特批/调用控制覆盖；自动归属写入、GET和跨剧操作不污染人工统计", async () => {
  const f = fixture(), other = fixture();
  const request = (headers: Record<string,string> = {}) => api.request(`/shots/${f.shot.id}`, { method: "PATCH",
    headers: { "content-type": "application/json", ...headers }, body: toJson({ title: "人工改名，不记录私密正文" }) });
  const auto = await request({ "x-kernel-pipeline-id": f.row().id, "x-kernel-pipeline-run": f.row().run_id });
  assert.equal(auto.status, 200); assert.equal(events(f.row().run_id).length, 0);
  const manual = await request(); assert.equal(manual.status, 200);
  assert.equal(events(f.row().run_id).length, 1); assert.equal(events(f.row().run_id)[0].outcome, "accepted");
  assert.equal(events(other.row().run_id).length, 0);
  const approval = await api.request(`/shots/${f.shot.id}/prop-continuity/approval`, { method: "POST",
    headers: { "content-type": "application/json" }, body: toJson({ approved: true, reason: "人工特批" }) });
  // Even a rejected handling attempt is not an unattended run; it is labelled
  // rejected, never counted as a successful edit or used to relax quality gates.
  assert.equal(events(f.row().run_id).length, 2);
  assert.equal(events(f.row().run_id).at(-1)!.outcome, approval.ok ? "accepted" : "rejected");
  const changes = get<any>("SELECT total_changes() n")!.n;
  await api.request(`/shots/${f.shot.id}`); await api.request(`/runtime/automation/metrics?dramaId=${f.drama.id}`);
  assert.equal(get<any>("SELECT total_changes() n")!.n, changes);
  assert.ok(!toJson(events(f.row().run_id)).includes("私密正文"));
});

test("删除前捕获目标；跨代次迟到回执不计到新运行，pending跨恢复保留", async () => {
  const f = fixture(), oldRun = f.row().run_id;
  const pending = beginManualIntervention({ type: "shot", id: f.shot.id }, "PATCH:shot:edit")!;
  assert.ok(pending); assert.equal(events(oldRun)[0].outcome, "pending");
  run("UPDATE episode_pipelines SET run_id=? WHERE episode_id=?", `${oldRun}_new`, f.episode.id);
  observePipelineExecution(f.row(), { fresh: true });
  settleManualIntervention(pending, true);
  assert.equal(events(oldRun)[0].outcome, "accepted"); assert.equal(events(f.row().run_id).length, 0);
  const deleted = await api.request(`/shots/${f.shot.id}`, { method: "DELETE" });
  assert.equal(events(f.row().run_id).length, 1);
  assert.equal(events(f.row().run_id)[0].outcome, deleted.ok ? "accepted" : "rejected");
});

test("共享资产及间接依赖只记影响到的运行，不牵连其他集", async () => {
  const f = fixture(), sibling = fixture(f.drama.id), unrelated = fixture(f.drama.id), foreign = fixture();
  const parent = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "PARENT", entityName: "母形", itemType: "prop-master", title: "母形" });
  const child = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "CHILD", entityName: "变形", itemType: "prop-master", title: "变形" });
  assert.ok(addDependency({ itemId: child.id, dependsOnId: parent.id, role: "reference", required: true }).ok);
  for (const s of [f, sibling]) assert.ok(addShotAssetRef({ shotId: s.shot.id, itemId: child.id }).ok);
  const response = await api.request(`/asset-items/${parent.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: toJson({ title: "人工修订母形" }) });
  assert.equal(response.status, 200);
  assert.equal(events(f.row().run_id).length, 1); assert.equal(events(sibling.row().run_id).length, 1);
  assert.equal(events(unrelated.row().run_id).length, 0); assert.equal(events(foreign.row().run_id).length, 0);
});

test("无人介入完成率使用完整新口径终态运行，失败取消计分母，旧记录与分段不混算", () => {
  const good = fixture(), assisted = fixture(good.drama.id), failed = fixture(good.drama.id), cancelled = fixture(good.drama.id);
  const pending = beginManualIntervention({ type: "shot", id: assisted.shot.id }, "POST:shot:select"); assert.ok(pending);
  finish(good); finish(assisted); finish(failed, false, "failed"); finish(cancelled, false, "cancelled");
  for (const excluded of ["legacy", "partial", "staged", "assembly", "in-progress"]) {
    const f = fixture(good.drama.id);
    if (excluded === "legacy") run("UPDATE automation_run_observations SET observation_version=1 WHERE run_id=?", f.row().run_id);
    if (excluded === "partial") run("UPDATE automation_run_observations SET coverage='partial' WHERE run_id=?", f.row().run_id);
    if (excluded === "staged") run("UPDATE automation_run_observations SET execution_mode='keyframe-first' WHERE run_id=?", f.row().run_id);
    if (excluded === "assembly") run("UPDATE automation_run_observations SET run_scope='assembly' WHERE run_id=?", f.row().run_id);
    if (excluded !== "in-progress") finish(f);
  }
  const result = executionMetricsSnapshot(good.drama.id);
  assert.deepEqual({ ...result.completion }, { eligible: 4, unattended: 1, assisted: 1, notDelivered: 2 });
  assert.equal(result.unattendedCompletionRate, 0.25);
  assert.equal(executionMetricsSnapshot("missing").unattendedCompletionRate, null);
  const before = get<any>("SELECT total_changes() n")!.n; executionMetricsSnapshot();
  assert.equal(get<any>("SELECT total_changes() n")!.n, before);
});

test("新增同域写入口默认纳入，预览/回调/被动对账/首次启动明确排除", () => {
  for (const path of ["/shots/s/new-command", "/episodes/e/pipeline/director-advice/a/resolve", "/episodes/e/pipeline/skipped-keyframes/s/retry",
    "/assemblies/a/subtitles", "/asset-items/i/unapprove", "/rejections/r", "/profiles/text-codex-local/secret", "/jobs/j/cancel",
    "/runtime/text-invocations/i/retry", "/browser-automation/jimeng/tasks/j/resolve-manual"])
    assert.ok(manualMutationTarget("POST", path), path);
  for (const path of ["/episodes/e/pipeline/start", "/episodes/e/pipeline/start-assembly", "/episodes/e/resplit/preview",
    "/shots/s/write-prompt/codex/j", "/asset-items/i/design-brief/j", "/browser-automation/jimeng/tasks/j/heartbeat",
    "/browser-automation/jimeng/tasks/j/result-callback", "/jobs/tick", "/profiles/test-connection",
    "/profiles/grok-cli-login/start", "/profiles/grok-cli-login/poll"])
    assert.equal(manualMutationTarget("POST", path), undefined, path);
  assert.deepEqual(manualMutationTarget("POST", "/uploads", { shotId: "s" }), { type: "shot", id: "s" });
});

test("实际首次启动不算介入，暂停/取消后重复启动按原代次计入", async () => {
  const drama = createDrama({ title: "启动口径" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "启动" });
  const start = () => api.request(`/episodes/${episode.id}/pipeline/start`, { method: "POST",
    headers: { "content-type": "application/json" }, body: toJson({ executionMode: "end-to-end" }) });
  assert.equal((await start()).status, 202);
  const row = () => get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const runId = row().run_id;
  assert.equal(events(runId).length, 0);
  for (const status of ["paused", "cancelled"]) {
    run("UPDATE episode_pipelines SET status=? WHERE episode_id=?", status, episode.id);
    observePipelineExecution(row());
    const resumed = await start();
    assert.equal(resumed.status, 202, await resumed.text());
    assert.equal(row().run_id, runId);
  }
  assert.equal(events(runId).length, 2);
  assert.ok(events(runId).every(event => event.outcome === "accepted"));
});

test("全部生产写路由都有明确分类，新增未知域不得静默漏记", () => {
  const source = readFileSync(new URL("../api.ts", import.meta.url), "utf8");
  const exemptions = new Set(["/dramas", "/profiles/test-connection", "/profiles/grok-cli-login",
    "/profiles/grok-cli-login/start", "/profiles/grok-cli-login/poll", "/reference-host/probe", "/jobs/tick",
    "/episodes/:id/pipeline/start", "/episodes/:id/pipeline/start-assembly", "/episodes/:id/mount-assets/codex/:jobId",
    "/episodes/:id/resplit/codex/:jobId", "/shots/:id/write-prompt/codex/:jobId", "/asset-items/:id/design-brief/:jobId"]);
  let covered = 0;
  for (const match of source.matchAll(/api\.(post|patch|put|delete)\("([^"]+)"/gu)) {
    const [, method, path] = match;
    if (exemptions.has(path!) || path!.startsWith("/distribution/") || path!.endsWith("/preview")
      || /^\/browser-automation\/jimeng\/tasks\/:id\/(claim|heartbeat|release|result-callback)$/u.test(path!)) continue;
    assert.ok(manualMutationTarget(method!.toUpperCase(), path!, { shotId: "s", episodeId: "e", dramaId: "d" }), path);
    covered++;
  }
  assert.ok(covered > 80);
  const plan = all<{ detail: string }>("EXPLAIN QUERY PLAN UPDATE automation_manual_interventions SET outcome='accepted' WHERE request_id=? AND outcome='pending'", "request");
  assert.ok(plan.some(row => row.detail.includes("idx_manual_intervention_request")));
});

test("有效即梦工作位状态回传不算人工；无租约写入保留拒绝记录", async () => {
  const f = fixture(), id = `job_manual_metrics_${seq}`;
  const profile = getProfile("video-jimeng-browser")!;
  run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES (?,?,?,?,?,'shot',?,'{}','running',?)`, id, f.drama.id, "video", profile.id, toJson(profile), f.shot.id, new Date().toISOString());
  const result = await jimengBrowserAdapter.submit!({ jobId: id, dataDir: directory, profile,
    fetch: async () => { throw new Error("network forbidden"); }, signal: new AbortController().signal, log: () => {} },
    { prompt: "本地状态传输测试", referenceImages: [], options: { browserModel: "Seedance 2.5 (样片模式)" } });
  assert.ok(result.ok, toJson(result));
  const claim = claimJimengBrowserTask(id, "isolated-worker"); assert.ok(claim.ok);
  const patch = (leaseToken?: string) => api.request(`/browser-automation/jimeng/tasks/${id}`, { method: "PATCH",
    headers: { "content-type": "application/json" }, body: toJson({ remoteProgressPercent: 17, leaseToken }) });
  const auto = await patch(claim.leaseToken); assert.equal(auto.status, 200, await auto.text());
  assert.equal(getJimengBrowserTask(id)!.remoteProgressPercent, 17);
  assert.equal(events(f.row().run_id).length, 0);
  assert.equal((await patch()).status, 423);
  assert.equal(events(f.row().run_id).length, 1); assert.equal(events(f.row().run_id)[0].outcome, "rejected");
  updateJimengBrowserTask(id, { state: "cancelled" });
});
