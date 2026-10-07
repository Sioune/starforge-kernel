import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { spawnSync } from "node:child_process";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-video-recovery-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { db, get, run, toJson } = await import("../db.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset, selectedAssets } = await import("../domain.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { getEpisodePipeline, startEpisodePipeline, tickEpisodePipelines, pauseEpisodePipeline, resumeEpisodePipeline,
  submittedJimengJobWithoutVideo, getPipelineExecutionSnapshot } = await import("./episode-pipeline.ts");
const { api } = await import("../api.ts");
const { reconcileVideoResult, existingVideoJob } = await import("./video-result-recovery.ts");
const { getJimengBrowserTask, jimengBrowserAdapter } = await import("../providers/adapters/jimeng-browser.ts");
const { tick } = await import("../engine/runner.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");

upsertProfile({ id: "text-codex-local", label: "测试文本", capability: "text", adapter: "codex-agent", config: {} });
upsertProfile({ id: "image-codex-local", label: "测试图片", capability: "image", adapter: "codex-image-agent", config: {} });
let serial = 0;
function fixture(state = "completed", status = "succeeded", selected = false) {
  const drama = createDrama({ title: `视频回收-${++serial}`, enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E32", title: "原任务续跑" });
  const shot = createShot({ episodeId: episode.id, code: "SH004", title: "零能见度贴近", durationMs: 10_000 });
  const jobId = `job_recovery_${serial}`;
  const path = join(testDataDir, `${serial}.mp4`);
  writeFileSync(path, Buffer.alloc(2048, 1));
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", path, mime: "video/mp4",
    bytes: 2048, durationMs: 10_000, sha256: `test-${serial}` });
  if (selected) selectAsset(shot.id, asset.id);
  const snapshot = { id: "video-jimeng-browser", label: "测试即梦", adapter: "jimeng-browser", capability: "video",
    enabled: true, priority: 1, config: {}, features: {}, transfer: { dataClasses: ["prompt"], payloadShape: "multipart" } };
  run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,remote_task_id,output_json,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, jobId, drama.id, "video", "video-jimeng-browser", toJson(snapshot), "shot", shot.id,
    '{"prompt":"原任务"}', status, jobId, status === "succeeded" ? toJson({ kind: "file", assetId: asset.id, path }) : null, new Date().toISOString());
  run("UPDATE assets SET job_id=? WHERE id=?", jobId, asset.id);
  const taskDir = join(testDataDir, "assets", "jimeng-browser", "tasks");
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(taskDir, `${jobId}.json`), toJson({ id: jobId, jobId, state,
    options: { durationSeconds: 10, resolution: "480P" }, submittedAt: new Date().toISOString(),
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), resultPath: state === "completed" ? path : undefined,
    remoteUrl: "https://jimeng.jianying.com/ai-tool/generate?conversation=test", referenceImages: [],
    resultCallback: {}, automation: { checkpoint: "submitted", uploadedReferenceCount: 0 } }));
  startEpisodePipeline(episode.id, { executionMode: "end-to-end", videoIdentityQcEnabled: true, videoProfileId: "video-jimeng-browser" });
  run("UPDATE episode_pipelines SET status='running',stage='generate-videos',active_job_id=NULL,state_json='{}' WHERE episode_id=?", episode.id);
  return { drama, episode, shot, asset, jobId, path };
}
after(() => { db.close(); rmSync(testDataDir, { recursive: true, force: true }); });

async function pipelineTick() {
  await tickEpisodePipelines("http://127.0.0.1:1");
  const deadline = Date.now() + 10000;
  while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active));
}
async function withSelectionOnly(work: (calls: string[]) => Promise<void>) {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push(`${init?.method} ${path}`);
    const match = path.match(/^\/api\/shots\/([^/]+)\/assets\/([^/]+)\/select$/);
    assert.ok(match, `禁止质量核验、重写或重新提交：${path}`);
    assert.equal(init?.method, "POST");
    assert.equal(selectAsset(match[1], match[2]), true);
    return new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
  };
  try { await work(calls); } finally { globalThis.fetch = original; }
}
function stop(episodeId: string) {
  run("UPDATE episode_pipelines SET status='completed' WHERE episode_id=?", episodeId);
  run("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running') AND target_id IN (SELECT id FROM shots WHERE episode_id=?)", episodeId);
}

async function repairFixture() {
  const f = fixture("completed", "succeeded", true);
  await withSelectionOnly(async calls => { await pipelineTick(); assert.equal(calls.length, 0); });
  const parent = getEpisodePipeline(f.episode.id)!;
  const nodeId = get<{id: string}>("SELECT id FROM episode_shot_pipelines WHERE parent_pipeline_id=? AND scope_shot_id=?", parent.id, f.shot.id)!.id;
  const now = new Date().toISOString();
  const state = { dependencyKeyframeRepair: { status: "repairing", requesterId: "finished-downstream",
    sourceImageId: "old-failed-image", sourceVideoId: f.asset.id, sourceVideoJobId: f.jobId,
    reviewSignature: "original-failed-review", startedAt: now }, activeAction: "video", activeTargetId: f.shot.id,
    pendingVideoIdentityQcAssetId: f.asset.id,
    keyframeRemediationAttempts: { [f.shot.id]: { attempts: 2 } }, retryAttempts: { original: { attempts: 3 } } };
  run("UPDATE episode_pipelines SET stage='generate-videos',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), parent.id);
  run("UPDATE episode_shot_pipelines SET status='running',stage='generate-videos',state_json=?,finished_at=NULL WHERE id=?", toJson(state), nodeId);
  const node = () => { const row = get<any>("SELECT * FROM episode_shot_pipelines WHERE id=?", nodeId)!;
    return { ...row, state: JSON.parse(row.state_json) }; };
  return { ...f, parent, nodeId, node, state };
}

test("E36：修复隔离的已付费旧片及遗留待优选指针不再自循环回收", async () => {
  const f = await repairFixture();
  assert.equal(submittedJimengJobWithoutVideo(f.shot.id), undefined, "submitted fallback also excludes the repair source");
  await withSelectionOnly(async calls => { await pipelineTick(); assert.equal(calls.length, 0); });
  assert.equal(f.node().state.pendingVideoIdentityQcAssetId, undefined);
  assert.equal(f.node().state.activeTargetId, undefined);
  assert.equal(f.node().state.dependencyKeyframeRepair.status, "repairing", "automatic recovery cannot approve old content");
  assert.equal(getEpisodePipeline(f.episode.id)!.counts.videos, 0);
  assert.equal(selectedAssets(f.shot.id, "video")?.id, f.asset.id);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 1);
  stop(f.episode.id);
});

test("E36：人工再次确认当前视频优选后清理旧修复标记，并沿原运行进入总装", async () => {
  const f = await repairFixture();
  const response = await api.request(`/shots/${f.shot.id}/assets/${f.asset.id}/select`, { method: "POST" });
  assert.equal(response.status, 200, await response.text());
  assert.equal(f.node().state.dependencyKeyframeRepair.status, "resolved");
  assert.equal(f.node().state.dependencyKeyframeRepair.resolution.assetId, f.asset.id);
  assert.deepEqual(f.node().state.keyframeRemediationAttempts, f.state.keyframeRemediationAttempts);
  assert.deepEqual(f.node().state.retryAttempts, f.state.retryAttempts);
  assert.equal(f.node().state.pendingVideoIdentityQcAssetId, undefined);
  assert.equal(f.node().status, "completed");
  await withSelectionOnly(async calls => { await pipelineTick(); assert.equal(calls.length, 0); });
  assert.ok(["create-assembly", "technical-trim"].includes(getEpisodePipeline(f.episode.id)!.stage));
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM assemblies WHERE episode_id=?", f.episode.id)!.n, 1);
  assert.equal(getEpisodePipeline(f.episode.id)!.runId, f.parent.runId);
  assert.equal(getEpisodePipeline(f.episode.id)!.counts.videos, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 1);
  stop(f.episode.id);
});

test("流水线自动优选或声明 automation 不能冒充人工确认旧修复视频", async () => {
  const f = await repairFixture();
  const contexts: Record<string, string>[] = [{ "content-type": "application/json" }, { "content-type": "application/json",
    "x-kernel-pipeline-id": f.parent.id, "x-kernel-pipeline-run": f.parent.runId, "x-kernel-shot-node-id": f.nodeId }];
  for (const headers of contexts) {
    const response = await api.request(`/shots/${f.shot.id}/assets/${f.asset.id}/select`, { method: "POST", headers,
      body: JSON.stringify(headers["x-kernel-pipeline-id"] ? {} : { selectionSource: "automation" }) });
    assert.equal(response.status, 200, await response.text());
    assert.equal(f.node().state.dependencyKeyframeRepair.status, "repairing");
    assert.equal(getEpisodePipeline(f.episode.id)!.counts.videos, 0);
  }
  stop(f.episode.id);
});

test("人工优选不解除在途任务或暂停/取消检查点", async () => {
  const f = await repairFixture();
  run("UPDATE jobs SET status='running' WHERE id=?", f.jobId);
  let response = await api.request(`/shots/${f.shot.id}/assets/${f.asset.id}/select`, { method: "POST" });
  assert.equal(response.status, 409);
  assert.equal(f.node().state.dependencyKeyframeRepair.status, "repairing");
  run("UPDATE jobs SET status='succeeded' WHERE id=?", f.jobId);
  run("UPDATE episode_shot_pipelines SET status='paused' WHERE id=?", f.nodeId);
  response = await api.request(`/shots/${f.shot.id}/assets/${f.asset.id}/select`, { method: "POST" });
  assert.equal(response.status, 200);
  assert.equal(f.node().status, "paused");
  run("UPDATE episode_shot_pipelines SET status='cancelled',state_json=? WHERE id=?", toJson(f.state), f.nodeId);
  response = await api.request(`/shots/${f.shot.id}/assets/${f.asset.id}/select`, { method: "POST" });
  assert.equal(response.status, 200);
  assert.equal(f.node().status, "cancelled");
  assert.equal(f.node().state.dependencyKeyframeRepair.status, "repairing");
  stop(f.episode.id);
});

test("SH004 已落档但指针丢失：直接优选原片，不核验、不重复提交，然后进入总装", async () => {
  const f = fixture();
  assert.equal(getEpisodePipeline(f.episode.id)?.config.videoIdentityQcEnabled, false, "一站到底覆盖旧视频 QC 配置");
  await withSelectionOnly(async (calls) => {
    await pipelineTick();
    assert.equal(selectedAssets(f.shot.id, "video")?.id, f.asset.id);
    assert.equal(getEpisodePipeline(f.episode.id)?.status, "running");
    await pipelineTick();
    assert.ok(["create-assembly", "technical-trim"].includes(getEpisodePipeline(f.episode.id)!.stage));
    assert.equal(calls.length, 1);
  });
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)?.n, 1);
  stop(f.episode.id);
});

test("旧版过早 attention 自动接回原任务并优选，已有人工优选不被覆盖", async () => {
  const f = fixture();
  run("UPDATE episode_pipelines SET status='attention',error_json=? WHERE episode_id=?",
    toJson({ code: "JIMENG_SUBMITTED_RESULT_UNRESOLVED" }), f.episode.id);
  await withSelectionOnly(async () => { await pipelineTick(); });
  assert.equal(selectedAssets(f.shot.id, "video")?.id, f.asset.id);
  stop(f.episode.id);
  const kept = fixture();
  const manual = createShotAsset({ dramaId: kept.drama.id, shotId: kept.shot.id, kind: "video", path: kept.path,
    mime: "video/mp4", bytes: 2048, durationMs: 10_000, sha256: "manual" });
  selectAsset(kept.shot.id, manual.id);
  await withSelectionOnly(async (calls) => { await pipelineTick(); assert.equal(calls.length, 0); });
  assert.equal(selectedAssets(kept.shot.id, "video")?.id, manual.id);
  stop(kept.episode.id);
});

test("即梦平台正在生成：保持运行并恢复原指针，不报 attention、不创建任务", async () => {
  const f = fixture("submitted", "running");
  await withSelectionOnly(async (calls) => { await pipelineTick(); await pipelineTick(); assert.equal(calls.length, 0); });
  assert.equal(getEpisodePipeline(f.episode.id)?.status, "running");
  assert.equal(getEpisodePipeline(f.episode.id)?.activeJobId, f.jobId);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)?.n, 1);
  stop(f.episode.id);
});

test("回收超时自动恢复 collection 和同一 job 的 poll-only，不清除付费提交标记", () => {
  const f = fixture("failed", "failed");
  const result = reconcileVideoResult(f.shot, f.jobId);
  assert.equal(result.status, "waiting");
  assert.equal(get<{ status: string; remote_task_id: string }>("SELECT status,remote_task_id FROM jobs WHERE id=?", f.jobId)?.status, "running");
  assert.equal(getJimengBrowserTask(f.jobId)?.state, "awaiting_collection");
  assert.ok(getJimengBrowserTask(f.jobId)?.submittedAt);
  if (result.status !== "waiting") return;
  run("UPDATE jobs SET status='failed' WHERE id=?", f.jobId);
  const backedOff = reconcileVideoResult(f.shot, f.jobId, result.checkpoint);
  assert.equal(backedOff.status, "waiting");
  assert.equal(get<{ status: string }>("SELECT status FROM jobs WHERE id=?", f.jobId)?.status, "failed", "退避时间内不反复重启回收");
  assert.equal(reconcileVideoResult(f.shot, f.jobId, { ...result.checkpoint, attempts: 3, nextRetryAt: undefined }).status, "blocked");
  stop(f.episode.id);
});

test("本地 job 失败后晚到 completed：runner 仅 poll 回收原文件，自动优选不提交即梦", async () => {
  const f = fixture("completed", "failed");
  run("DELETE FROM assets WHERE id=?", f.asset.id);
  const encoded = spawnSync(FFMPEG_EXECUTABLE, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
    "color=black:size=64x64:rate=5", "-t", "1", "-c:v", "libx264", f.path], { encoding: "utf8" });
  assert.equal(encoded.status, 0, encoded.stderr);
  const originalSubmit = jimengBrowserAdapter.submit;
  jimengBrowserAdapter.submit = async () => { assert.fail("绝不能重新 submit"); };
  try {
    assert.equal(reconcileVideoResult(f.shot, f.jobId).status, "waiting");
    const polled = await tick(() => {}, "browser-automation");
    assert.ok(polled.did);
    assert.equal(polled.jobId, f.jobId);
    assert.equal(polled.status, "succeeded");
    await withSelectionOnly(async () => { await pipelineTick(); });
    assert.equal(selectedAssets(f.shot.id, "video")?.jobId, f.jobId);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)?.n, 1);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assets WHERE job_id=?", f.jobId)?.n, 1);
  } finally { jimengBrowserAdapter.submit = originalSubmit; stop(f.episode.id); }
});

test("暂停流水线、取消任务、人工驳回、归属错误不会被自动恢复或优选", async () => {
  const f = fixture();
  pauseEpisodePipeline(f.episode.id);
  await withSelectionOnly(async (calls) => { await pipelineTick(); assert.equal(calls.length, 0); });
  assert.equal(getEpisodePipeline(f.episode.id)?.status, "paused");
  run("UPDATE jobs SET status='cancelled' WHERE id=?", f.jobId);
  assert.equal(existingVideoJob(f.shot.id), f.jobId);
  assert.equal(reconcileVideoResult(f.shot, f.jobId).status, "blocked");
  run("UPDATE jobs SET status='succeeded' WHERE id=?", f.jobId);
  run("INSERT INTO asset_rejections (id,target_type,target_id,asset_id,reason,resolved,created_at) VALUES (?,?,?,?,?,0,?)",
    "rej_video_test", "shot", f.shot.id, f.asset.id, "人工驳回", new Date().toISOString());
  assert.equal(reconcileVideoResult(f.shot, f.jobId).status, "blocked");
  run("DELETE FROM asset_rejections WHERE id='rej_video_test'");
  run("UPDATE assets SET shot_id=NULL WHERE id=?", f.asset.id);
  assert.notEqual(reconcileVideoResult(f.shot, f.jobId).status, "ready");
  stop(f.episode.id);
});

test("优选接口失败只重试原片，保留指针与产物，不能泛化成重新生视频或跳过", async () => {
  const f = fixture();
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("select 网络断开"); };
  try { await pipelineTick(); } finally { globalThis.fetch = original; }
  const pipeline = getEpisodePipeline(f.episode.id)!;
  assert.equal(pipeline.status, "running");
  assert.match(pipeline.message, /原视频保留/);
  const node = getEpisodePipeline(f.episode.id)!.shotCheckpoints.find((item) => item.shotId === f.shot.id)!;
  const state = JSON.parse(get<{ state_json: string }>("SELECT state_json FROM episode_shot_pipelines WHERE id=?", node.id)!.state_json);
  assert.equal(state.pendingVideoIdentityQcAssetId, f.asset.id);
  assert.equal(state.skippedTasks, undefined);
  assert.equal(state.recoveryIssues[state.activeRecoveryKey].attempts.technical, 1);
  state.recoveryIssues[state.activeRecoveryKey].nextCheckAt = new Date(0).toISOString();
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(state), node.id);
  await withSelectionOnly(async () => { await pipelineTick(); });
  assert.equal(selectedAssets(f.shot.id, "video")?.id, f.asset.id);
  stop(f.episode.id);
});

test("续跑不再因原任务已提交就拒绝；分段模式保留可选视频 QC", () => {
  const f = fixture();
  run("UPDATE episode_pipelines SET status='attention',error_json=? WHERE episode_id=?",
    toJson({ code: "JIMENG_SUBMITTED_RESULT_UNRESOLVED" }), f.episode.id);
  assert.doesNotThrow(() => resumeEpisodePipeline(f.episode.id));
  assert.equal(getEpisodePipeline(f.episode.id)?.status, "running");
  const config = getEpisodePipeline(f.episode.id)!.config;
  run("UPDATE episode_pipelines SET config_json=? WHERE episode_id=?", toJson({ ...config, executionMode: "keyframe-gated", videoIdentityQcEnabled: true }), f.episode.id);
  assert.equal(getEpisodePipeline(f.episode.id)?.config.videoIdentityQcEnabled, true);
  stop(f.episode.id);
});

for (const originalStatus of ["succeeded", "failed"])
test(`优选接口连续六次断网后仍自动接回原片，其他剧集不被拖停：原任务${originalStatus}`, async () => {
  const f = fixture("completed", originalStatus), other = fixture(), original = globalThis.fetch;
  const originalSubmit = jimengBrowserAdapter.submit;
  jimengBrowserAdapter.submit = async () => { assert.fail("不可重新提交即梦"); };
  let attempts = 0;
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const match = path.match(/^\/api\/shots\/([^/]+)\/assets\/([^/]+)\/select$/);
    assert.ok(match, `仅可优选原视频：${path}`); assert.equal(init?.method, "POST");
    if (match[1] === f.shot.id && ++attempts <= 6) throw new TypeError("fetch failed");
    assert.equal(selectAsset(match[1], match[2]), true);
    return Response.json({ ok: true });
  };
  try {
    if (originalStatus === "failed") {
      run("DELETE FROM assets WHERE id=?", f.asset.id);
      const encoded = spawnSync(FFMPEG_EXECUTABLE, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
        "color=black:size=64x64:rate=5", "-t", "1", "-c:v", "libx264", f.path], { encoding: "utf8" });
      assert.equal(encoded.status, 0, encoded.stderr);
      assert.equal(reconcileVideoResult(f.shot, f.jobId).status, "waiting");
      const polled = await tick(() => {}, "browser-automation");
      assert.ok(polled.did);
      assert.equal(polled.jobId, f.jobId); assert.equal(polled.status, "succeeded");
      f.asset.id = get<{ id: string }>("SELECT id FROM assets WHERE job_id=?", f.jobId)!.id;
    }
    for (let i = 0; i < 6; i++) {
      await pipelineTick();
      assert.equal(getEpisodePipeline(f.episode.id)!.status, "running");
      if (i === 0) { assert.equal(selectedAssets(other.shot.id, "video")?.id, other.asset.id); stop(other.episode.id); }
      const node = getEpisodePipeline(f.episode.id)!.shotCheckpoints.find(n => n.shotId === f.shot.id)!;
      const state = JSON.parse(get<{ state_json: string }>("SELECT state_json FROM episode_shot_pipelines WHERE id=?", node.id)!.state_json);
      const issue = state.recoveryIssues?.[state.activeRecoveryKey];
      assert.ok(issue, "优选技术失败必须进入统一恢复台账");
      assert.equal(issue.category, "submitted-result");
      assert.equal(issue.attempts.technical, i + 1);
      if (i >= 2) assert.ok(Date.parse(issue.nextCheckAt) - Date.now() > 4 * 60_000, "持续故障须降频");
      assert.equal(issue.attempts.content, 0); assert.equal(issue.attempts.paid, 0);
      assert.equal(state.pendingVideoIdentityQcAssetId, f.asset.id);
      issue.nextCheckAt = new Date(0).toISOString();
      run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(state), node.id);
    }
    await pipelineTick();
    assert.equal(selectedAssets(f.shot.id, "video")?.id, f.asset.id);
    assert.equal(attempts, 7);
    assert.equal(get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=?", f.shot.id)!.n, 1);
  } finally { globalThis.fetch = original; jimengBrowserAdapter.submit = originalSubmit; stop(f.episode.id); stop(other.episode.id); }
});

test("优选接口明确不可重试仍停在原片，不被网络码和HTTP状态覆盖", async () => {
  const f = fixture(), original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ ok: false,
    error: { code: "CODEX_TIMEOUT", message: "明确终止", retryable: false } }, { status: 503 }); };
  try {
    await pipelineTick(); await pipelineTick();
    assert.equal(calls, 1);
    assert.equal(getEpisodePipeline(f.episode.id)?.status, "attention");
    assert.equal(selectedAssets(f.shot.id, "video"), undefined);
    assert.equal(get<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE target_id=?", f.shot.id)!.n, 1);
  } finally { globalThis.fetch = original; stop(f.episode.id); }
});
