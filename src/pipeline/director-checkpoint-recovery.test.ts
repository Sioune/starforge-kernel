import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
const directory = mkdtempSync(join(tmpdir(), "starforge-director-checkpoint-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { createAssemblyFromEpisode, getAssembly } = await import("../assembly/assembly.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { startEpisodePipeline, resumeEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("./episode-pipeline.ts");
seedProfilesIfEmpty();
const path = join(directory, "original.mp4");
before(async () => { await captureObservedProcess(FFMPEG_EXECUTABLE,
  ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=120x160:r=12:d=2", "-c:v", "libx264", "-an", path], { timeoutMs: 30_000 }); });
async function settle() {
  for (let n = 0; n < 4000 && getPipelineExecutionSnapshot().lanes.some(l => l.active); n++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert(getPipelineExecutionSnapshot().lanes.every(l => !l.active));
}
afterEach(async () => { run("UPDATE episode_pipelines SET status='paused' WHERE status='running'"); await settle(); });
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
async function fixture(title: string) {
  const drama = createDrama({ title, enginePreferences: { automationMode: "codex", "kernel.engine.assembly-director.text": "text-codex-local" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E03", title });
  const shot = createShot({ episodeId: episode.id, code: "SH006", title, durationMs: 2000 });
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path,
    bytes: statSync(path).size, durationMs: 2000, width: 120, height: 160, sha256: "original" });
  selectAsset(shot.id, asset.id);
  const created = await createAssemblyFromEpisode(episode.id); assert(created.ok);
  startEpisodePipeline(episode.id, { executionMode: "end-to-end", includeRecap: false, includePreview: false, includeBgm: false, includeCharacterLabels: false });
  const row = () => get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const original = row();
  const key = `${original.id}:auto-director-v3:${original.started_at}:old-7-clip-input`;
  run("UPDATE assemblies SET qc_json=? WHERE id=?", toJson({ ok: true, generatedAt: new Date().toISOString(), totalDurationMs: 2000,
    clipCount: 1, missingShots: [], issues: [] }), created.assembly.id);
  run("UPDATE episode_pipelines SET status='attention',stage='director-review',state_json=?,error_json=?,active_job_id=NULL WHERE episode_id=?",
    toJson({ assemblyId: created.assembly.id, directorRunKey: key, retryAttempts: { "content-original": 2 }, keyframeRemediationAttempts: { [shot.id]: 1 } }),
    toJson({ code: "ASSEMBLY_DIRECTOR_FAILED", message: "出点必须大于入点" }), episode.id);
  return { drama, episode, shot, asset, assembly: created.assembly, key, row, state: () => JSON.parse(row().state_json) };
}
test("原生产导演失败续跑不得被完整素材/QC扫描跳过；保留原运行、人工剪辑与修复预算", async () => {
  const f = await fixture("E03 完整素材也必须重审");
  const prior = f.row(), edl = get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assembly.id).edl_json;
  resumeEpisodePipeline(f.episode.id);
  assert.equal(f.row().stage, "director-review"); assert.equal(f.row().status, "running");
  assert.equal(f.row().run_id, prior.run_id); assert.equal(f.row().started_at, prior.started_at);
  assert.deepEqual(f.state().retryAttempts, { "content-original": 2 });
  assert.deepEqual(f.state().keyframeRemediationAttempts, { [f.shot.id]: 1 });
  assert.equal(get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assembly.id).edl_json, edl);
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs").n, 0);
});
test("旧成功键不代表人工新剪辑通过：建立当前证据键后真实评审，再进总装QC", async () => {
  const f = await fixture("E03 当前剪辑版本重新审片");
  const stamp = new Date().toISOString();
  run(`INSERT INTO assembly_automation_runs(run_key,assembly_id,kind,status,result_json,created_at,updated_at)
    VALUES(?,?,'safe-director-v2','succeeded',?,?,?)`, f.key, f.assembly.id,
    toJson({ runKey:f.key,reply:"历史答复",severity:"info",applied:[],skipped:[] }), stamp, stamp);
  run("UPDATE episode_pipelines SET status='running',error_json=NULL WHERE episode_id=?", f.episode.id);
  const adapter = getAdapter("codex-agent")!, original = adapter.run;
  let calls = 0;
  adapter.run = async (ctx, request) => {
    calls++; assert.equal(ctx.profile.id, "text-codex-local"); assert.match(request.prompt, new RegExp(f.assembly.clips[0]!.id));
    return { ok:true,output:{kind:"text",text:toJson({reply:"当前原片已逐镜审查",severity:"info",suggestions:[],
      reviewCoverage:{continuity:{checked:true,checkedClipCount:1,checkedBoundaryCount:0},paceAndRepetition:{checked:true,checkedClipCount:1}}})} };
  };
  try {
    await tickEpisodePipelines("http://fixture.invalid"); await settle();
    assert.notEqual(f.state().directorRunKey, f.key, "legacy key must be replaced before calling current review");
    assert.equal(calls, 0);
    await tickEpisodePipelines("http://fixture.invalid"); await settle();
    assert.equal(calls, 1); assert.equal(f.row().stage, "assembly-qc");
    assert.equal(getAssembly(f.assembly.id)!.clips[0]!.assetId, f.asset.id);
    assert.equal(get<any>("SELECT COUNT(*) n FROM jobs").n, 0);
  } finally { adapter.run = original; }
});

test("保留导演检查点不隐瞒真实上游缺片，也不在无续跑请求时解除人工暂停", async () => {
  const missing = await fixture("原媒体失效退回真实缺口");
  run("UPDATE assets SET path=? WHERE id=?", join(directory, "missing-original.mp4"), missing.asset.id);
  resumeEpisodePipeline(missing.episode.id);
  assert.notEqual(missing.row().stage, "director-review");
  assert.notEqual(missing.row().stage, "render-master");
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", missing.episode.id);
  const paused = await fixture("人工暂停不可自动解除");
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", paused.episode.id);
  const before = paused.row();
  await tickEpisodePipelines("http://fixture.invalid"); await settle();
  assert.deepEqual(paused.row(), before);
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs").n, 0);
});
