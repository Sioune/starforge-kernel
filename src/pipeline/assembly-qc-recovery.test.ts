import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-qc-recovery-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, all, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { assemblyQcInputState, createAssemblyFromEpisode, getAssembly } = await import("../assembly/assembly.ts");
const { getEpisodePipeline, getPipelineExecutionSnapshot, reconcileAssemblyQcAttention, resumeEpisodePipeline, startAssemblyAutomation, startEpisodePipeline, tickEpisodePipelines } = await import("./episode-pipeline.ts");
seedProfilesIfEmpty();
const original = join(directory, "original.mp4");
before(async () => {
  await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=120x160:r=12:d=2",
    "-c:v", "libx264", "-an", original], { timeoutMs: 30_000 });
});
async function settle() {
  for (let n = 0; n < 3000 && getPipelineExecutionSnapshot().lanes.some(lane => lane.active); n++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active), "owned QC lanes must settle");
}
afterEach(async () => {
  run("UPDATE episode_pipelines SET status='paused' WHERE status='running'"); await settle();
  run("UPDATE episode_pipelines SET active_job_id=NULL WHERE active_job_id='original-job'");
  run("DELETE FROM jobs WHERE id='original-job'");
});
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
async function fixture(title: string, corrupt = false) {
  const drama = createDrama({ title, enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "原片", durationMs: 2000 });
  const file = join(directory, `${shot.id}.mp4`);
  if (corrupt) writeFileSync(file, "non-empty but invalid video"); else copyFileSync(original, file);
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path: file,
    bytes: statSync(file).size, durationMs: 2000, width: 120, height: 160, sha256: `original-${shot.id}` });
  selectAsset(shot.id, asset.id);
  const created = await createAssemblyFromEpisode(episode.id);
  assert(created.ok);
  const assembly = created.assembly;
  startEpisodePipeline(episode.id, { executionMode: "end-to-end", includeRecap: false, includePreview: false,
    includeBgm: false, includeCharacterLabels: false });
  run("UPDATE episode_pipelines SET status='attention',stage='assembly-qc',state_json=?,error_json=?,active_job_id=NULL WHERE episode_id=?",
    toJson({ assemblyId: assembly.id }), toJson({ code: "ASSEMBLY_QC_FAILED", message: "SH001 还没有优选视频" }), episode.id);
  return { drama, episode, shot, file, asset, assembly,
    row: () => get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!,
    state: () => JSON.parse(get<any>("SELECT state_json FROM episode_pipelines WHERE episode_id=?", episode.id)!.state_json) };
}

test("旧总装缺片回退不清空失败台账、内容次数和改稿反馈；重复续跑不获得新预算", async () => {
  const f = await fixture("E35-E51 历史缺片续跑");
  createShot({ episodeId: f.episode.id, code: "SH002", title: "缺失且未通过的原镜", durationMs: 2000 });
  const prior = f.row(), edl = get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assembly.id)!.edl_json;
  const ledger = {
    retryAttempts: { original: { attempts: 3, stage: "prepare-assets", action: "asset-image", targetId: "original-item",
      code: "ASSET_IMAGE_REVIEW_FAILED", message: "原图真实形制不符", updatedAt: prior.updated_at } },
    stageRetryAttempts: { "assembly-qc": 3 },
    skippedTasks: { original: { targetId: "original-item", label: "原道具", stage: "prepare-assets", action: "asset-image",
      code: "ASSET_IMAGE_REVIEW_FAILED", message: "原失败不得静默消失", attempts: 4, skippedAt: prior.updated_at } },
    partialCompletion: true,
    videoPromptRepairs: { [f.shot.id]: { sourceSignature: "original", attempts: 3, feedback: "不要重复原台词" } },
    assetBriefFeedback: { "original-item": "保留原审核修正意见" },
    recoveryIssues: { original: { status: "waiting_dependency", attempts: { technical: 2, content: 3, paid: 2 } } },
    propEvidenceAudits: { [f.shot.id]: { inputSignature: "original", attempts: 2, status: "failed" } },
    renderAttempts: { "render-master": 3 }, assemblyRepairVersions: ["original-edl"],
    subtitleRenderRetries: { inputVersion: "original-burn", attemptsByInput: { "original-burn": 3, "repaired-burn": 1 } },
    keyframeEvidenceMigrations: { [f.shot.id]: { assetId: "original-image", inputSignature: "original", migratedAt: prior.updated_at } },
  };
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson({ assemblyId: f.assembly.id, ...ledger }), prior.id);
  for (let round = 0; round < 2; round++) {
    resumeEpisodePipeline(f.episode.id);
    const next = f.row(), state = f.state();
    assert.equal(next.run_id, prior.run_id); assert.equal(next.started_at, prior.started_at);
    assert.notEqual(next.stage, "assembly-qc"); assert.notEqual(next.stage, "render-master");
    for (const [key, value] of Object.entries(ledger)) assert.deepEqual(state[key], value, key);
    assert.equal(get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assembly.id)!.edl_json, edl);
    assert.equal(get<any>("SELECT selected FROM assets WHERE id=?", f.asset.id)!.selected, 1);
    assert.equal(get<any>("SELECT COUNT(*) n FROM jobs").n, 0);
    run("UPDATE episode_pipelines SET status='paused' WHERE id=?", prior.id);
  }
});

test("旧缺片停点自动接回原 run，真实 QC 通过才清错误并推进；原视频和人工剪辑保持", async () => {
  const f = await fixture("E25/E29 旧缺片停点");
  const prior = f.row(), edl = get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assembly.id)!.edl_json;
  assert.equal(reconcileAssemblyQcAttention(), 1);
  assert.equal(f.row().status, "running");
  assert.equal(JSON.parse(f.row().error_json).code, "ASSEMBLY_QC_FAILED", "dispatch does not imply quality success");
  assert.equal(f.state().assemblyQcRecovery.status, "rechecking");
  assert.equal(get<any>("SELECT resolution_evidence FROM automation_recovery_observations WHERE run_id=?", prior.run_id).resolution_evidence, null);
  await tickEpisodePipelines("http://fixture.invalid"); await settle();
  assert.equal(f.row().stage, "assembly-package"); assert.equal(f.row().error_json, null);
  assert.equal(f.row().run_id, prior.run_id); assert.equal(f.row().started_at, prior.started_at);
  assert.equal(f.state().assemblyQcRecovery.status, "passed");
  assert.equal(get<any>("SELECT resolution_evidence FROM automation_recovery_observations WHERE run_id=?", prior.run_id).resolution_evidence, "stage-advanced");
  assert.equal(getAssembly(f.assembly.id)!.qc!.ok, true);
  assert.equal(get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assembly.id)!.edl_json, edl);
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs").n, 0);
});

test("损坏原视频不放行，同输入不反复探测；原路径文件修复后自动重新 QC", async () => {
  const f = await fixture("实际损坏原媒体", true);
  await tickEpisodePipelines("http://fixture.invalid"); await settle();
  assert.equal(f.row().status, "attention"); assert.equal(f.row().stage, "assembly-qc");
  assert.equal(f.state().assemblyQcRecovery.status, "failed");
  assert(getAssembly(f.assembly.id)!.qc!.issues.some(issue => issue.code === "MEDIA_UNREADABLE"));
  assert.equal(get<any>("SELECT COUNT(*) n FROM automation_recovery_observations WHERE run_id=? AND resolution_evidence IS NOT NULL", f.row().run_id).n, 0);
  const probes = get<any>("SELECT COUNT(*) n FROM media_work_runs WHERE kind='assembly-qc' AND target_id=?", f.assembly.id).n;
  for (let i = 0; i < 3; i++) { await tickEpisodePipelines("http://fixture.invalid"); await settle(); }
  assert.equal(get<any>("SELECT COUNT(*) n FROM media_work_runs WHERE kind='assembly-qc' AND target_id=?", f.assembly.id).n, probes);
  const old = assemblyQcInputState(f.assembly.id)!.version;
  copyFileSync(original, f.file);
  assert.notEqual(assemblyQcInputState(f.assembly.id)!.version, old);
  // External files are re-observed after the bounded scheduler cache expiry.
  await new Promise(resolve => setTimeout(resolve, 5100));
  await tickEpisodePipelines("http://fixture.invalid"); await settle();
  assert.equal(f.row().stage, "assembly-package"); assert.equal(f.state().assemblyQcRecovery.status, "passed");
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs").n, 0);
});

test("最新优选同步保留人工重排/多段/速度/转场/静音/画幅及排除，并保存撤销记录", async () => {
  const f = await fixture("选片变化但人工排除保留");
  const reordered = createShot({ episodeId: f.episode.id, code: "SH002", title: "人工排到首镜", durationMs: 2000 });
  const reorderedAsset = createShotAsset({ dramaId: f.drama.id, shotId: reordered.id, kind: "video", mime: "video/mp4",
    path: original, bytes: statSync(original).size, durationMs: 2000, sha256: "reordered" });
  selectAsset(reordered.id, reorderedAsset.id);
  const omitted = createShot({ episodeId: f.episode.id, code: "SH003", title: "人工移出", durationMs: 2000 });
  const edl = JSON.parse(get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assembly.id)!.edl_json);
  const first = { ...edl.clips[0], speed: 1.35, audioEnabled: false, transitionIn: { type: "fade", durationMs: 300 } };
  edl.excludedShotIds = [omitted.id];
  edl.clips = [{ ...first, id: "manual-reorder", shotId: reordered.id, assetId: reorderedAsset.id },
    { ...first, id: "manual-part1", sourceOutMs: 800 }, { ...first, id: "manual-part2", sourceInMs: 1100 }];
  run("UPDATE assemblies SET edl_json=?,canvas_width=240,canvas_height=320,fps=12 WHERE id=?", toJson(edl), f.assembly.id);
  const replacement = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "video", mime: "video/mp4",
    path: original, bytes: statSync(original).size, durationMs: 2000, sha256: "replacement" });
  selectAsset(f.shot.id, replacement.id);
  await tickEpisodePipelines("http://fixture.invalid"); await settle();
  assert.equal(f.row().stage, "assembly-package");
  const current = getAssembly(f.assembly.id)!;
  assert.deepEqual(current.clips.map(clip => [clip.id, clip.shotId, clip.sourceInMs, clip.sourceOutMs, clip.speed, clip.audioEnabled, clip.transitionIn]),
    edl.clips.map((clip: any) => [clip.id, clip.shotId, clip.sourceInMs, clip.sourceOutMs, clip.speed, clip.audioEnabled, clip.transitionIn]));
  assert.equal(current.clips[1].assetId, replacement.id); assert.equal(current.clips[2].assetId, replacement.id);
  assert.deepEqual(current.canvas, { width: 240, height: 320, fps: 12 });
  assert.deepEqual(current.excludedShotIds, [omitted.id]); assert.equal(current.clips.length, 3);
  assert.equal(get<any>("SELECT edl_json FROM assembly_edl_history WHERE assembly_id=? ORDER BY created_at DESC LIMIT 1", f.assembly.id).edl_json, toJson(edl));
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs").n, 0);
});

test("E33 总装续跑保留人工移出镜头与多段剪辑，不把已有优选误报缺片", async () => {
  const f = await fixture("E33 人工移出 SH005");
  const omitted = createShot({ episodeId: f.episode.id, code: "SH005", title: "人工移出", durationMs: 2000 });
  const asset = createShotAsset({ dramaId: f.drama.id, shotId: omitted.id, kind: "video", mime: "video/mp4",
    path: original, bytes: statSync(original).size, durationMs: 2000, sha256: "excluded-selected" });
  selectAsset(omitted.id, asset.id);
  const edl = JSON.parse(get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assembly.id)!.edl_json);
  edl.excludedShotIds = [omitted.id];
  edl.clips = [{ ...edl.clips[0], id: "manual-first", sourceOutMs: 800, speed: 1.3 },
    { ...edl.clips[0], id: "manual-second", sourceInMs: 1100, audioEnabled: false }];
  run("UPDATE assemblies SET edl_json=? WHERE id=?", toJson(edl), f.assembly.id);
  startAssemblyAutomation(f.episode.id);
  const prior = f.row();
  run("UPDATE episode_pipelines SET status='attention',error_json=? WHERE id=?",
    toJson({ code: "ASSEMBLY_SHOTS_MISSING", message: "SH005 缺少可用优选视频" }), prior.id);
  resumeEpisodePipeline(f.episode.id);
  await tickEpisodePipelines("http://fixture.invalid"); await settle();
  assert.equal(f.row().stage, "technical-trim"); assert.equal(f.row().status, "running");
  assert.equal(f.row().run_id, prior.run_id); assert.equal(f.row().started_at, prior.started_at);
  assert.equal(f.row().error_json, null);
  assert.match(f.row().message, /保留人工移出 1 镜/);
  assert.equal(get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assembly.id)!.edl_json, toJson(edl));
  assert.equal(get<any>("SELECT selected FROM assets WHERE id=?", asset.id)!.selected, 1);
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs").n, 0);
});

test("总装只检查保留镜头，但未明确移出或全镜移出不能放行", async () => {
  const f = await fixture("总装排除语义");
  const omitted = createShot({ episodeId: f.episode.id, code: "SH002", title: "无视频的人工移出镜", durationMs: 2000 });
  const edl = JSON.parse(get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assembly.id)!.edl_json);
  edl.excludedShotIds = [omitted.id];
  run("UPDATE assemblies SET edl_json=? WHERE id=?", toJson(edl), f.assembly.id);
  startAssemblyAutomation(f.episode.id);
  await tickEpisodePipelines("http://fixture.invalid"); await settle();
  assert.equal(f.row().stage, "technical-trim");
  run("UPDATE episode_pipelines SET status='paused' WHERE id=?", f.row().id);
  edl.excludedShotIds = [];
  run("UPDATE assemblies SET edl_json=? WHERE id=?", toJson(edl), f.assembly.id);
  assert.throws(() => startAssemblyAutomation(f.episode.id), /没有优选视频/);
  edl.excludedShotIds = [f.shot.id, omitted.id]; edl.clips = [];
  run("UPDATE assemblies SET edl_json=? WHERE id=?", toJson(edl), f.assembly.id);
  assert.throws(() => startAssemblyAutomation(f.episode.id), /不能交付空成片/);
});

test("全流程生产仍要求全镜头，人工移出和历史跳过均不能伪装完成", async () => {
  for (const editorial of [true, false]) {
    const f = await fixture(`全流程缺片 ${editorial}`);
    const omitted = createShot({ episodeId: f.episode.id, code: "SH005", title: "尚未完成", durationMs: 2000 });
    const edl = JSON.parse(get<any>("SELECT edl_json FROM assemblies WHERE id=?", f.assembly.id)!.edl_json);
    edl.excludedShotIds = editorial ? [omitted.id] : [];
    run("UPDATE assemblies SET edl_json=? WHERE id=?", toJson(edl), f.assembly.id);
    run("UPDATE episode_pipelines SET status='running',stage='create-assembly',state_json=? WHERE id=?",
      toJson({ skippedTasks: { [omitted.id]: { targetId: omitted.id, action: "video" } } }), f.row().id);
    await tickEpisodePipelines("http://fixture.invalid"); await settle();
    assert.equal(f.row().status, "attention"); assert.equal(f.row().stage, "create-assembly");
    assert.equal(JSON.parse(f.row().error_json).code, "ASSEMBLY_SHOTS_MISSING");
    assert.equal(get<any>("SELECT COUNT(*) n FROM jobs").n, 0);
  }
});

test("空旧 EDL 在原视频已齐后自动同步并 QC；缺文件不唤醒，无关剧变更不改输入版本", async () => {
  const f = await fixture("空 EDL 当前原片齐全");
  run("UPDATE assemblies SET edl_json=? WHERE id=?", toJson({ version: 1, clips: [] }), f.assembly.id);
  const before = assemblyQcInputState(f.assembly.id)!.version;
  createDrama({ title: "无关剧修改" }); assert.equal(assemblyQcInputState(f.assembly.id)!.version, before);
  const missing = await fixture("缺原文件，不生成替身");
  run("UPDATE assets SET path=? WHERE id=?", join(directory, "missing.mp4"), missing.asset.id);
  await tickEpisodePipelines("http://fixture.invalid"); await settle();
  assert.equal(f.row().stage, "assembly-package"); assert.equal(getAssembly(f.assembly.id)!.clips.length, 1);
  assert.equal(missing.row().status, "attention"); assert.equal(missing.state().assemblyQcRecovery, undefined);
});

test("人工暂停/取消、异类错误、在途任务与跨剧总装不复活；未变版失败只检查一次", async () => {
  const fixtures = [];
  for (const status of ["paused", "cancelled", "completed"]) {
    const f = await fixture(`尊重 ${status}`); run("UPDATE episode_pipelines SET status=? WHERE episode_id=?", status, f.episode.id);
    fixtures.push({ f, before: f.row() });
  }
  const wrong = await fixture("非 QC 故障");
  run("UPDATE episode_pipelines SET error_json=? WHERE episode_id=?", toJson({ code: "ASSEMBLY_DIRECTOR_FAILED", message: "导演失败" }), wrong.episode.id);
  fixtures.push({ f: wrong, before: wrong.row() });
  const busy = await fixture("保留原在途任务");
  run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES('original-job',?,'text','text-codex-local','{}','episode',?,'{}','running',?)`, busy.drama.id, busy.episode.id, new Date().toISOString());
  run("UPDATE episode_pipelines SET active_job_id='original-job' WHERE episode_id=?", busy.episode.id);
  fixtures.push({ f: busy, before: busy.row() });
  const foreign = await fixture("跨剧不能套用 QC");
  run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?", toJson({ assemblyId: wrong.assembly.id }), foreign.episode.id);
  fixtures.push({ f: foreign, before: foreign.row() });
  const same = await fixture("原输入未变");
  run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?", toJson({ assemblyId: same.assembly.id,
    assemblyQcRecovery: { inputVersion: assemblyQcInputState(same.assembly.id)!.version, status: "failed", checks: 1, checkedAt: new Date().toISOString() } }), same.episode.id);
  fixtures.push({ f: same, before: same.row() });
  assert.equal(reconcileAssemblyQcAttention(), 0);
  for (const { f, before } of fixtures) assert.deepEqual(f.row(), before);
});

test("QC 异步期间暂停或换运行代次，旧检查不得推进和解除错误", async () => {
  for (const mutation of ["pause", "replace-run"]) {
    const f = await fixture(`QC 期间 ${mutation}`);
    await tickEpisodePipelines("http://fixture.invalid");
    assert(getPipelineExecutionSnapshot().lanes.some(lane => lane.active));
    if (mutation === "pause") run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
    else run("UPDATE episode_pipelines SET run_id='new-user-run',status='paused',state_json='{}' WHERE episode_id=?", f.episode.id);
    const expected = f.row(); await settle();
    assert.deepEqual(f.row(), expected); assert.equal(JSON.parse(f.row().error_json).code, "ASSEMBLY_QC_FAILED");
  }
  assert.equal(all("SELECT id FROM jobs").length, 0);
});

test("小队列跨游标的一轮扫描仍检查就绪原片；缺媒体任务不能让它多等一轮", async () => {
  run("UPDATE episode_pipelines SET status='paused' WHERE status='attention'");
  const cursor = await fixture("只有旧失败游标");
  run("UPDATE episode_pipelines SET id='mmm-qc-cursor',state_json=? WHERE episode_id=?",
    toJson({ assemblyId: cursor.assembly.id, assemblyQcRecovery: {
      inputVersion: assemblyQcInputState(cursor.assembly.id)!.version, status: "failed", checks: 1,
      checkedAt: new Date().toISOString() } }), cursor.episode.id);
  assert.equal(reconcileAssemblyQcAttention(), 0);
  const ready = await fixture("游标之前但原片已齐");
  run("UPDATE episode_pipelines SET id='aaa-qc-ready' WHERE episode_id=?", ready.episode.id);
  const missing = await fixture("游标之后但原片缺失");
  run("UPDATE episode_pipelines SET id='zzz-qc-missing' WHERE episode_id=?", missing.episode.id);
  run("UPDATE assets SET path=? WHERE id=?", join(directory, "cursor-missing.mp4"), missing.asset.id);
  const originalRun = ready.row().run_id;
  assert.equal(reconcileAssemblyQcAttention(), 1, "bounded scan must wrap before exhausting a small queue");
  assert.equal(ready.row().status, "running");
  assert.equal(missing.row().status, "attention");
  await tickEpisodePipelines("http://fixture.invalid"); await settle();
  assert.equal(ready.row().stage, "assembly-package");
  assert.equal(ready.row().run_id, originalRun);
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs").n, 0);
});

test("待处理历史按每批32条轮转，队首不可恢复记录不会饿死后方可恢复任务", async () => {
  const f = await fixture("有界轮转的后方真实原片");
  for (let i = 0; i < 33; i++) {
    const episode = createEpisode({ dramaId: f.drama.id, code: `OLD${i}`, title: "不能套用别集 QC" });
    run(`INSERT INTO episode_pipelines(id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at)
      SELECT ?,?,?,'attention',stage,config_json,state_json,NULL,progress,message,error_json,created_at,updated_at
      FROM episode_pipelines WHERE episode_id=?`, `000-qc-${String(i).padStart(3, "0")}`, episode.id, `old-${i}`, f.episode.id);
  }
  for (let i = 0; i < 5 && f.row().status === "attention"; i++) assert(reconcileAssemblyQcAttention() <= 32);
  assert.equal(f.row().status, "running");
  assert.equal(get<any>("SELECT COUNT(*) n FROM episode_pipelines WHERE id LIKE '000-qc-%' AND status='attention'").n, 33);
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs").n, 0);
});
