import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
const directory = mkdtempSync(join(tmpdir(), "starforge-director-repair-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset, selectedAssets, updateShot } = await import("../domain.ts");
const { createAssemblyFromEpisode, getAssembly, saveAssemblySnapshot, tickAssemblyRender, getAssemblyRender } = await import("../assembly/assembly.ts");
const { tickAssemblySubtitleRender, getAssemblySubtitleTrack } = await import("../assembly/subtitles.ts");
const { assemblyDirectorInputVersion } = await import("../assembly/advisor.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { createJob } = await import("../engine/runner.ts");
const { api } = await import("../api.ts");
const { getJimengBrowserTask, updateJimengBrowserTask } = await import("../providers/adapters/jimeng-browser.ts");
const { getKeyframeImageQc, runKeyframeImageQc } = await import("../shots/keyframe-image-qc.ts");
const { startEpisodePipeline, resumeEpisodePipeline, pauseEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("./episode-pipeline.ts");
seedProfilesIfEmpty();
const path = join(directory, "original.mp4"), frame = join(directory, "original.png"), adapter = getAdapter("codex-agent")!;
const originalRun = adapter.run, originalFetch = globalThis.fetch;
const passingReview = () => ({ ok: true as const, output: { kind: "text" as const, text: toJson({
  overall: "pass", score: 95, summary: "原图四格剧情成立", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } });
before(async () => {
  await captureObservedProcess(FFMPEG_EXECUTABLE,
    ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=120x160:r=12:d=2", "-c:v", "libx264", "-an", path], { timeoutMs: 30_000 });
  await captureObservedProcess(FFMPEG_EXECUTABLE,
    ["-v", "error", "-y", "-i", path, "-frames:v", "1", "-update", "1", frame], { timeoutMs: 30_000 });
});
async function step() {
  await tickEpisodePipelines("http://fixture.invalid");
  const deadline = Date.now() + 20_000;
  while (getPipelineExecutionSnapshot().lanes.some(l => l.active) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert(getPipelineExecutionSnapshot().lanes.every(l => !l.active));
}
afterEach(async () => { run("UPDATE episode_pipelines SET status='paused' WHERE status='running'");
  await step(); adapter.run = originalRun; globalThis.fetch = originalFetch; });
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
async function fixture(title: string) {
  const drama = createDrama({ title, enginePreferences: { automationMode: "codex", "kernel.engine.assembly-director.text": "text-codex-local" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E03", title });
  const shot = createShot({ episodeId: episode.id, code: "SH003", title, durationMs: 2000,
    prompt: "云层缓慢流动", videoPrompt: "固定机位，云层缓慢流动。", keyframePanels: [
      { position: "左上", role: "First", description: "云层" },
      { position: "右上", role: "过渡1", description: "云层缓慢移动" },
      { position: "左下", role: "过渡2", description: "云层继续移动" },
      { position: "右下", role: "Last", description: "云层移至远端" },
    ] });
  const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path,
    bytes: statSync(path).size, durationMs: 2000, width: 120, height: 160, sha256: `original-${shot.id}` });
  const imagePath = join(directory, `${shot.id}.png`);
  copyFileSync(frame, imagePath);
  const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path: imagePath,
    bytes: statSync(imagePath).size, width: 120, height: 160, sha256: `image-${shot.id}` });
  selectAsset(shot.id, asset.id); selectAsset(shot.id, image.id);
  adapter.run = async () => passingReview();
  const qc = await runKeyframeImageQc(shot.id, image.id); assert.equal(qc.status, "passed");
  updateShot(shot.id, { keyframePrompt: "当前确认的云层四格规划" });
  assert.equal(getKeyframeImageQc(image.id)?.status, "stale");
  const created = await createAssemblyFromEpisode(episode.id); assert(created.ok);
  run("UPDATE assemblies SET canvas_width=120,canvas_height=160,fps=12 WHERE id=?", created.assembly.id);
  startEpisodePipeline(episode.id, { executionMode: "end-to-end", includeRecap: false, includePreview: false,
    includeBgm: false, includeCharacterLabels: false });
  const row = () => get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const task = { shotId: shot.id, shotCode: shot.code, instructions: ["补齐原镜缺失的云层移动"], originalAssetId: asset.id };
  const warning = { shotCode: shot.code, action: "regenerate", instruction: task.instructions[0], reason: "导演建议", status: "regenerating", originalAssetId: asset.id };
  const version = assemblyDirectorInputVersion(created.assembly.id), key = `${row().id}:auto-director-v4:${row().run_id}:${version}`;
  run("UPDATE episode_pipelines SET status='running',stage='director-review',state_json=?,active_job_id=NULL WHERE episode_id=?",
    toJson({ assemblyId: created.assembly.id, directorRunKey: key, directorRegeneration: { tasks: [task], index: 0, inputVersion: version }, directorWarnings: [warning] }), episode.id);
  return { drama, episode, shot, asset, image, assembly: created.assembly, task, warning, version, key, row, state: () => JSON.parse(row().state_json) };
}
test("导演返工先重审过期原图，通过后才提交一次原建议，不把过期当内容失败", async () => {
  const f = await fixture("导演过期原图接回"); let reviews = 0, submissions = 0, jobId = "";
  adapter.run = async ctx => { reviews++; assert.equal(ctx.profile.id, "text-codex-local"); return passingReview(); };
  globalThis.fetch = async (_, init) => { assert.equal(getKeyframeImageQc(f.image.id)?.status, "passed");
    submissions++; const body = JSON.parse(String(init?.body)); assert.match(body.prompt, /补齐原镜缺失的云层移动/u);
    assert.ok(body.idempotencyKey);
    const result=createJob({capability:"video",targetType:"shot",targetId:f.shot.id,profileId:"video-local",request:{prompt:body.prompt},idempotencyKey:body.idempotencyKey});
    assert(result.ok);jobId=result.job.id;return Response.json({ ok:true, job:{id:jobId} }); };
  await step(); assert.equal(reviews, 1); assert.equal(submissions, 1);
  assert.equal(f.row().active_job_id, jobId);
  assert.equal(f.state().directorWarnings[0].status, "regenerating");
  assert.equal(f.state().directorRegeneration.tasks[0].jobId, jobId);
  assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs WHERE capability='image'").n, 0);
});
test("导演原图审核技术超时退避后原图重审，不跳过、不扣内容次数", async () => {
  const f = await fixture("导演审核技术恢复"); let reviews = 0, submissions = 0;
  adapter.run = async () => { reviews++; return { ok:false, error:{code:"CODEX_TIMEOUT", message:"模拟审核服务超时", retryable:true} }; };
  globalThis.fetch = async (_, init) => { submissions++; const body=JSON.parse(String(init?.body));
    const result=createJob({capability:"video",targetType:"shot",targetId:f.shot.id,profileId:"video-local",request:{prompt:body.prompt},idempotencyKey:body.idempotencyKey});
    assert(result.ok);return Response.json({ok:true,job:{id:result.job.id}}); };
  await step(); assert.equal(f.row().status, "running"); assert.equal(f.row().stage, "director-review");
  assert.equal(f.state().directorWarnings[0].status, "regenerating"); assert.equal(submissions, 0);
  const s = f.state(), issue = s.recoveryIssues[s.activeRecoveryKey];
  assert.equal(issue.attempts.technical, 1); assert.equal(issue.attempts.content, 0); assert.equal(issue.attempts.paid, 0);
  await step(); assert.equal(reviews, 1);
  issue.nextCheckAt = "2000-01-01T00:00:00Z"; run("UPDATE episode_pipelines SET state_json=? WHERE id=?",toJson(s),f.row().id);
  adapter.run = async () => { reviews++; return passingReview(); };
  await step(); assert.equal(reviews, 2); assert.equal(submissions, 1);
  assert.equal(f.state().directorWarnings[0].status, "regenerating");
  assert.equal(f.state().recoveryIssues[s.activeRecoveryKey].resolutionEvidence, "original-review-passed");
});
test("真实原图硬失败保留原片和未解决导演计划，不得进入QC冒充修复完成", async () => {
  const f = await fixture("导演真实门禁不假完成"); let submissions = 0;
  adapter.run = async () => ({ok:true,output:{kind:"text",text:toJson({overall:"fail",score:20,summary:"候选图缺少核心状态",
    hardIssues:["候选图缺少核心状态"],warnings:[],feedback:"补齐状态",propStates:[],findings:[{ruleId:"STORY_STATE",applicability:"applicable",condition:"确认四格状态",
      severity:"error",message:"候选图缺少核心状态",evidence:[{sourceId:"image:1",location:"右下 Last",observation:"仍是起始状态"}],expected:"结束状态",repair:{action:"replan-shot",instruction:"调整状态规划"}}]})}});
  globalThis.fetch = async () => { submissions++; throw new Error("不得付费提交"); };
  await step(); await step(); assert.equal(submissions, 0);
  assert.equal(f.row().status, "attention"); assert.equal(f.row().stage, "director-review");
  assert.equal(f.state().directorWarnings[0].status, "failed"); assert.ok(f.state().directorRegeneration);
  assert.equal(selectedAssets(f.shot.id,"video")?.id,f.asset.id);
  assert.equal(getAssembly(f.assembly.id)?.clips[0]?.assetId,f.asset.id);
});
test("视频创建回执丢失后按持久幂等键接回原任务，暂停续跑不再POST", async () => {
  const f = await fixture("导演丢回执接回"); let submissions = 0, jobId = "";
  adapter.run = async () => passingReview();
  globalThis.fetch = async (_, init) => {
    if (init?.method === "POST") { submissions++; const body=JSON.parse(String(init.body));
      const result=createJob({capability:"video",targetType:"shot",targetId:f.shot.id,profileId:"video-local",request:{prompt:body.prompt},idempotencyKey:body.idempotencyKey});
      assert(result.ok); jobId=result.job.id; throw new TypeError("模拟已建任务但本机响应丢失"); }
    return Response.json({ok:true,job:{id:jobId,status:"queued"}});
  };
  await step(); assert.equal(submissions,1); assert.equal(f.row().status,"running");
  const s=f.state(); s.recoveryIssues[s.activeRecoveryKey].nextCheckAt="2000-01-01T00:00:00Z";
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?",toJson(s),f.row().id);
  await step(); assert.equal(f.row().active_job_id,jobId); assert.equal(submissions,1);
  pauseEpisodePipeline(f.episode.id); resumeEpisodePipeline(f.episode.id); await step();
  assert.equal(submissions,1); assert.equal(f.row().active_job_id,jobId);
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='video'",f.shot.id).n,1);
});
test("原图重审期间人工暂停，不发送生成或写入迟到导演结果", async () => {
  const f=await fixture("导演审核暂停保护"); let submissions=0;
  adapter.run=async()=>{pauseEpisodePipeline(f.episode.id);return passingReview();};
  globalThis.fetch=async()=>{submissions++;throw new Error("不应生成");};
  const edl=get<any>("SELECT edl_json FROM assemblies WHERE id=?",f.assembly.id).edl_json;
  await step(); assert.equal(f.row().status,"paused");assert.equal(submissions,0);
  assert.equal(f.state().directorWarnings[0].status,"regenerating");
  assert.equal(get<any>("SELECT edl_json FROM assemblies WHERE id=?",f.assembly.id).edl_json,edl);
});
test("明确续跑当前版本的旧completed过期审核返工，保留原运行和EDL且不重审旧导演回答", async () => {
  const f=await fixture("E03 假完成原检查点恢复"), stamp=new Date().toISOString();
  const second = { ...f.warning, instruction: "同时保留云层结束状态" };
  run(`INSERT INTO assembly_automation_runs(run_key,assembly_id,kind,status,result_json,created_at,updated_at)
    VALUES(?,?,'safe-director-v2','succeeded',?,?,?)`,f.key,f.assembly.id,toJson({runKey:f.key,inputVersion:f.version,resultVersion:f.version,
      reply:"当前独立审片",severity:"critical",applied:[],skipped:[{action:"regenerate",shotCode:f.shot.code,instruction:f.task.instructions[0],reason:"缺少关键画面"},
        {action:"regenerate",shotCode:f.shot.code,instruction:second.instruction,reason:"缺少结束状态"}]}),stamp,stamp);
  run("UPDATE episode_pipelines SET status='completed',stage='completed',state_json=?,finished_at=? WHERE id=?",
    toJson({...f.state(),directorRegeneration:undefined,directorWarnings:[f.warning,second].map(warning=>({...warning,status:"failed",
      reason:"优选关键帧的跨镜质检已过期：同实体前序镜头或固定属性已变化，请重新质检跨镜连续性。"}))}),stamp,f.row().id);
  const before=f.row(),edl=get<any>("SELECT edl_json FROM assemblies WHERE id=?",f.assembly.id).edl_json;
  resumeEpisodePipeline(f.episode.id);
  assert.equal(f.row().status,"running");assert.equal(f.row().stage,"director-review");assert.equal(f.row().run_id,before.run_id);
  assert.equal(f.row().started_at,before.started_at);assert.equal(f.state().directorRegeneration.tasks[0].shotId,f.shot.id);
  assert.equal(f.state().directorWarnings[0].status,"regenerating");
  assert.equal(f.state().directorRegeneration.tasks.length,1);
  assert.deepEqual(f.state().directorRegeneration.tasks[0].instructions,[f.task.instructions[0],second.instruction]);
  assert.equal(get<any>("SELECT edl_json FROM assemblies WHERE id=?",f.assembly.id).edl_json,edl);
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs WHERE target_id=?",f.shot.id).n,0);
});

test("真实生成 API 固化导演幂等键，重发请求不创建第二个视频任务", async () => {
  const f = await fixture("导演实际 API 防重投");
  adapter.run = async () => passingReview();
  await runKeyframeImageQc(f.shot.id, f.image.id);
  const body = { capability: "video", profileId: "video-local", prompt: f.shot.videoPrompt,
    idempotencyKey: `director-regeneration:${f.row().id}:${f.row().run_id}:test:${f.shot.id}` };
  const request = () => api.request(`/shots/${f.shot.id}/generate`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: toJson(body) });
  const one = await (await request()).json() as any, two = await (await request()).json() as any;
  assert.equal(one.ok, true, toJson(one)); assert.equal(two.ok, true, toJson(two));
  assert.equal(one.job.id, two.job.id);
  const stored = get<any>("SELECT input_json FROM jobs WHERE id=?", one.job.id);
  assert.equal(JSON.parse(stored.input_json).options.idempotencyKey, body.idempotencyKey);
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='video'", f.shot.id).n, 1);
});

test("原图重审期间剪辑变化，旧导演方案不得提交视频或覆盖新剪辑", async () => {
  const f = await fixture("导演审核变版保护"); let submissions = 0;
  adapter.run = async () => {
    const current = getAssembly(f.assembly.id)!;
    assert(saveAssemblySnapshot(f.assembly.id, { clips: current.clips.map(c => ({ ...c, sourceOutMs: 1800 })),
      historyReason: "测试人工修改" }).ok);
    return passingReview();
  };
  globalThis.fetch = async () => { submissions++; throw new Error("旧指令不能提交"); };
  await step(); assert.equal(submissions, 0); assert.equal(f.row().status, "running");
  const s = f.state(); assert.equal(s.recoveryIssues[s.activeRecoveryKey].code, "ASSEMBLY_INPUT_CHANGED");
  s.recoveryIssues[s.activeRecoveryKey].nextCheckAt = "2000-01-01T00:00:00Z";
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson(s), f.row().id);
  await step(); assert.equal(f.state().directorRegeneration, undefined);
  assert.equal(getAssembly(f.assembly.id)?.clips[0].sourceOutMs, 1800);
  assert.equal(selectedAssets(f.shot.id, "video")?.id, f.asset.id); assert.equal(submissions, 0);
});

test("生成期间人工修改剪辑，返工原任务回收只留候选而不覆盖人工成果", async () => {
  const f = await fixture("导演视频回收变版保护");
  const made = createJob({ capability: "video", targetType: "shot", targetId: f.shot.id,
    profileId: "video-local", request: { prompt: "原返工指令" } }); assert(made.ok);
  const replacement = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id,
    kind: "video", mime: "video/mp4", path, bytes: statSync(path).size, width: 120, height: 160,
    durationMs: 2000, sha256: `new-${made.job.id}` });
  run("UPDATE assets SET job_id=? WHERE id=?", made.job.id, replacement.id);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ assetId: replacement.id }), made.job.id);
  run("UPDATE episode_pipelines SET active_job_id=? WHERE id=?", made.job.id, f.row().id);
  const current = getAssembly(f.assembly.id)!;
  assert(saveAssemblySnapshot(f.assembly.id, { clips: current.clips.map(c => ({ ...c, sourceOutMs: 1800 })),
    historyReason: "生成中人工改剪" }).ok);
  globalThis.fetch = async (_, init) => { assert.notEqual(init?.method, "POST");
    return Response.json({ ok: true, job: { id: made.job.id, status: "succeeded", output: { assetId: replacement.id } } }); };
  await step(); assert.equal(f.state().directorWarnings[0].failureCode, "DIRECTOR_REPAIR_INPUT_CHANGED");
  assert.equal(selectedAssets(f.shot.id, "video")?.id, f.asset.id);
  assert.equal(getAssembly(f.assembly.id)?.clips[0].sourceOutMs, 1800);
  assert.equal(getAssembly(f.assembly.id)?.clips[0].assetId, f.asset.id);
});

for (const stage of ["assembly-qc", "delivery-qc"]) test(`${stage} 不能以文件终检冒充未完成导演返工`, async () => {
  const f = await fixture(`返工交付防假完成 ${stage}`);
  run("UPDATE episode_pipelines SET stage=?,state_json=? WHERE id=?", stage, toJson({ ...f.state(),
    directorRegeneration: undefined, directorWarnings: [{ ...f.warning, status: "failed", reason: "必需修复未完成" }] }), f.row().id);
  globalThis.fetch = async () => { throw new Error("不能新增生成"); };
  await step(); assert.equal(f.row().status, "attention");
  assert.equal(JSON.parse(f.row().error_json).code, "DIRECTOR_REPAIR_INCOMPLETE");
  assert.equal(f.state().deliveryQc, undefined);
});

test("旧假完成记录已有后续视频任务时不盲目重建返工，保留原任务", async () => {
  const f = await fixture("旧返工有付费歧义");
  const stamp = "2000-01-01T00:00:00Z";
  run(`INSERT INTO assembly_automation_runs(run_key,assembly_id,kind,status,result_json,created_at,updated_at)
    VALUES(?,?,'safe-director-v2','succeeded',?,?,?)`, f.key, f.assembly.id,
    toJson({ resultVersion: f.version, skipped: [{ action: "regenerate", shotCode: f.shot.code, instruction: f.task.instructions[0] }] }), stamp, stamp);
  run("UPDATE episode_pipelines SET status='completed',stage='completed',state_json=? WHERE id=?", toJson({ ...f.state(),
    directorRegeneration: undefined, directorWarnings: [{ ...f.warning, status: "failed", reason: "跨镜质检已过期" }] }), f.row().id);
  const receipt = createJob({ capability: "video", targetType: "shot", targetId: f.shot.id, profileId: "video-local", request: { prompt: "已有提交" } });
  assert(receipt.ok); assert.throws(() => resumeEpisodePipeline(f.episode.id), /无法确认是否曾提交/u);
  assert.equal(f.row().status, "completed");
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id).n, 1);
});

test("原返工任务不得把另一镜头的视频回执设为本镜优选", async () => {
  const f = await fixture("导演防串单"), other = await fixture("另一镜原片");
  run("UPDATE episode_pipelines SET status='paused' WHERE id=?", other.row().id);
  const receipt = createJob({ capability: "video", targetType: "shot", targetId: f.shot.id,
    profileId: "video-local", request: { prompt: "原返工" } }); assert(receipt.ok);
  run("UPDATE episode_pipelines SET active_job_id=? WHERE id=?", receipt.job.id, f.row().id);
  globalThis.fetch = async () => Response.json({ ok: true, job: { id: receipt.job.id,
    status: "succeeded", output: { assetId: other.asset.id } } });
  await step(); assert.equal(f.state().directorWarnings[0].failureCode, "DIRECTOR_REPAIR_RESULT_INVALID");
  assert.equal(selectedAssets(f.shot.id, "video")?.id, f.asset.id);
  assert.equal(getAssembly(f.assembly.id)?.clips[0].assetId, f.asset.id);
});

test("原图重审后只建一次返工任务，真实本地媒体完成优选、总装、字幕与交付终检", { timeout: 90_000 }, async () => {
  const f = await fixture("返工交付实际媒体链"); let submissions = 0, jobId = "", replacementId = "";
  updateShot(f.shot.id, { specJson: toJson({ dialogue: [{ speaker: "旁白", line: "云层远去", startSec: 0.2, endSec: 1.2 }] }) });
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson({ ...f.state(), directorRegeneration: {
    ...f.state().directorRegeneration, inputVersion: assemblyDirectorInputVersion(f.assembly.id) } }), f.row().id);
  adapter.run = async () => passingReview();
  globalThis.fetch = async (_, init) => {
    if (init?.method === "POST") {
      submissions++; const body = JSON.parse(String(init.body));
      const made = createJob({ capability: "video", targetType: "shot", targetId: f.shot.id, profileId: "video-local",
        request: { prompt: body.prompt }, idempotencyKey: body.idempotencyKey }); assert(made.ok); jobId = made.job.id;
      const replacement = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "video", mime: "video/mp4",
        path, bytes: statSync(path).size, width: 120, height: 160, durationMs: 2000, sha256: `replacement-${jobId}` });
      replacementId = replacement.id; run("UPDATE assets SET job_id=? WHERE id=?", jobId, replacement.id);
      run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ assetId: replacement.id }), jobId);
      return Response.json({ ok: true, job: { id: jobId } });
    }
    return Response.json({ ok: true, job: { id: jobId, status: "succeeded", output: { assetId: replacementId } } });
  };
  for (let round = 0; round < 45 && f.row().status !== "completed"; round++) {
    await step(); assert.notEqual(f.row().status, "attention", f.row().error_json);
    await tickAssemblyRender(); await tickAssemblySubtitleRender();
  }
  assert.equal(f.row().status, "completed", f.row().message); assert.equal(submissions, 1);
  assert.equal(f.state().directorWarnings[0].status, "regenerated");
  assert.equal(selectedAssets(f.shot.id, "video")?.id, replacementId);
  assert.equal(getAssembly(f.assembly.id)?.clips[0].assetId, replacementId);
  assert.equal(getAssembly(f.assembly.id)?.qc?.ok, true);
  const master = getAssemblyRender(f.state().masterRenderId)!, subtitle = getAssemblySubtitleTrack(f.assembly.id)!;
  assert.equal(master.status, "succeeded"); assert(statSync(master.outputPath!).size > 1024);
  assert.equal(subtitle.status, "succeeded"); assert.equal(subtitle.stale, false); assert.equal(subtitle.files.video, true);
  assert.equal(f.state().completionTarget, "subtitled-final"); assert.equal(f.state().deliveryQc.subtitleReady, true);
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='video'", f.shot.id).n, 1);
});

test("导演即梦已付费回收超时接回同一任务，人工取消后不恢复也不重投", async () => {
  const f = await fixture("导演即梦原提交回收"), now = new Date().toISOString(); let submissions = 0;
  const made = createJob({ capability: "video", targetType: "shot", targetId: f.shot.id,
    profileId: "video-jimeng-browser", request: { prompt: "原导演返工" } }); assert(made.ok);
  const taskDirectory = join(directory, "assets", "jimeng-browser", "tasks"); mkdirSync(taskDirectory, { recursive: true });
  writeFileSync(join(taskDirectory, `${made.job.id}.json`), toJson({ id: made.job.id, jobId: made.job.id,
    state: "failed", createdAt: now, updatedAt: now, submittedAt: now,
    remoteUrl: "https://jimeng.jianying.com/ai-tool/generate?conversation=fixture", referenceImages: [],
    options: { durationSeconds: 2 }, automation: { checkpoint: "submitted", uploadedReferenceCount: 0 }, resultCallback: {} }));
  run("UPDATE jobs SET status='failed',remote_task_id=? WHERE id=?", made.job.id, made.job.id);
  run("UPDATE episode_pipelines SET active_job_id=? WHERE id=?", made.job.id, f.row().id);
  globalThis.fetch = async (_, init) => {
    if (init?.method === "POST") { submissions++; throw new Error("已提交，不得再次付费"); }
    return Response.json({ ok: true, job: { id: made.job.id, status: get<any>("SELECT status FROM jobs WHERE id=?", made.job.id).status } });
  };
  await step(); assert.equal(submissions, 0); assert.equal(f.row().status, "running");
  assert.equal(get<any>("SELECT status FROM jobs WHERE id=?", made.job.id).status, "running");
  assert.equal(getJimengBrowserTask(made.job.id)?.state, "awaiting_collection");
  assert.equal(f.state().directorRegeneration.tasks[0].recovery.attempts, 1);
  run("UPDATE jobs SET status='cancelled' WHERE id=?", made.job.id);
  updateJimengBrowserTask(made.job.id, { state: "cancelled" });
  await step(); await step(); assert.equal(f.row().status, "attention"); assert.equal(submissions, 0);
  assert.equal(f.state().directorWarnings[0].jobId, made.job.id);
  assert.equal(get<any>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id).n, 1);
  assert.equal(get<any>("SELECT status FROM jobs WHERE id=?", made.job.id).status, "cancelled");
});

test("导演返工遇到未吸收的视频驳回时，先自动改写并复审提示词，不直接付费提交", async () => {
  const f = await fixture("导演返工先复审提示词");
  const { addRejection } = await import("../assets/asset-items.ts");
  const rejected = addRejection({ targetType: "shot", targetId: f.shot.id, assetId: f.asset.id,
    reason: "末句由林见星说出，特写中的祁野不能对上口型" });
  assert.ok(rejected.ok);
  selectAsset(f.shot.id, f.asset.id);
  const s = f.state();
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson({ ...s,
    directorRegeneration: { ...s.directorRegeneration, inputVersion: assemblyDirectorInputVersion(f.assembly.id) } }), f.row().id);
  const previous = process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR;
  process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR = "1";
  try {
    await step();
    assert.equal(f.row().status, "running", f.row().error_json);
    assert.equal(f.row().stage, "write-video-prompts");
    const after = f.state();
    assert.equal(after.directorRegeneration.index, 0);
    assert.equal(after.directorWarnings[0].status, "regenerating");
    assert.match(after.videoPromptRepairs[f.shot.id].feedback, /AI 总装导演返工指令/);
    assert.equal(get<any>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='video'", f.shot.id).n, 0,
      "routing to prompt rewrite must not submit a paid video job");
  } finally {
    if (previous === undefined) delete process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR;
    else process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR = previous;
  }
});

test("旧版提示词驳回导致的导演返工失败可自动重排原任务，不新建视频任务", async () => {
  const f = await fixture("导演返工旧失败自动重排");
  const { addRejection } = await import("../assets/asset-items.ts");
  assert.ok(addRejection({ targetType: "shot", targetId: f.shot.id, assetId: f.asset.id,
    reason: "旧视频口型错配" }).ok);
  selectAsset(f.shot.id, f.asset.id);
  const s = f.state();
  s.directorRegeneration.index = 1;
  s.directorRegeneration.inputVersion = assemblyDirectorInputVersion(f.assembly.id);
  s.directorWarnings[0] = { ...s.directorWarnings[0], status: "failed", failureCode: "VIDEO_PROMPT_REVIEW_REQUIRED" };
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson(s), f.row().id);
  const previous = process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR;
  process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR = "1";
  try {
    await step();
    assert.equal(f.row().status, "running", f.row().error_json);
    assert.equal(f.state().directorRegeneration.index, 0);
    assert.equal(f.state().directorWarnings[0].status, "regenerating");
    assert.equal(f.state().directorWarnings[0].failureCode, undefined);
    assert.equal(get<any>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='video'", f.shot.id).n, 0,
      "re-arming the old director task must not create a new video job");
  } finally {
    if (previous === undefined) delete process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR;
    else process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR = previous;
  }
});

test("分镜调度器不得在导演返工期间把写提示词直接聚合回总装，重复反馈也必须收敛", async () => {
  const f = await fixture("导演返工分镜调度环路");
  const { addRejection } = await import("../assets/asset-items.ts");
  assert.ok(addRejection({ targetType: "shot", targetId: f.shot.id, assetId: f.asset.id,
    reason: "旧版视频提示词尚有未吸收的驳回" }).ok);
  selectAsset(f.shot.id, f.asset.id);
  // fixture 使用旧的总装父行；这只测试新分镜调度版本。
  const initial = { ...f.state(), shotSchedulerVersion: 1 as const };
  initial.directorRegeneration.inputVersion = assemblyDirectorInputVersion(f.assembly.id);
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson(initial), f.row().id);
  const previous = process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR;
  process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR = "1";
  const originalFetch = globalThis.fetch;
  try {
    await step();
    assert.equal(f.row().stage, "write-video-prompts");
    const bad = f.state().videoPromptRepairs[f.shot.id];
    assert.ok(bad?.feedback);
    // 复现 E29 在被暂停前积累的重复反馈（原状态有 2474 份）。
    run("UPDATE episode_pipelines SET state_json=json_set(state_json,?,?) WHERE id=?",
      `$.videoPromptRepairs.${f.shot.id}.feedback`, Array(20).fill(bad.feedback).join("\n\n"), f.row().id);
    let writes = 0, createdJobId = "";
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === `http://fixture.invalid/api/shots/${f.shot.id}/write-prompt/codex`) {
        writes++;
        const body = JSON.parse(String(init?.body));
        assert.equal(body.reviewFeedback.split("AI 总装导演返工指令").length - 1, 1,
          "重复的导演反馈必须先收敛为一份，不能再次发送数十万字");
        const made = createJob({ capability: "text", targetType: "shot", targetId: f.shot.id,
          profileId: "text-codex-local", request: { prompt: "mock prompt-writing fixture" } });
        assert(made.ok);
        createdJobId = made.job.id;
        return new Response(JSON.stringify({ ok: true, job: { id: createdJobId } }),
          { status: 202, headers: { "content-type": "application/json" } });
      }
      throw new Error(`私有环路测试禁止额外请求：${url}`);
    };
    await step();
    assert.equal(f.row().stage, "write-video-prompts");
    assert.equal(f.row().status, "running", f.row().error_json ?? f.row().message);
    assert.equal(f.row().active_job_id, createdJobId);
    assert.equal(writes, 1);
    assert.equal(f.state().videoPromptRepairs[f.shot.id].feedback.split("AI 总装导演返工指令").length - 1, 1);
    run("UPDATE jobs SET status='cancelled' WHERE id=?", createdJobId);
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR;
    else process.env.KERNEL_PIPELINE_CONTINUOUS_REPAIR = previous;
  }
});

test("暂停续跑不能因已有素材跳到母版而丢弃未完成的导演返工", async () => {
  const f = await fixture("暂停续跑保留导演返工");
  const before = f.state();
  assert.equal(before.directorRegeneration.index, 0);
  assert.equal(before.directorWarnings[0].status, "regenerating");
  run("UPDATE episode_pipelines SET state_json=json_set(state_json,'$.masterRenderId','rnd_private_stale_master') WHERE id=?", f.row().id);
  run("UPDATE episode_pipelines SET status='paused',stage='render-master',active_job_id=NULL,error_json=NULL WHERE id=?", f.row().id);
  const resumed = resumeEpisodePipeline(f.episode.id);
  assert.ok(resumed);
  assert.equal(resumed.status, "running");
  assert.equal(f.row().stage, "director-review");
  assert.deepEqual(f.state().directorRegeneration, before.directorRegeneration);
  assert.deepEqual(f.state().directorWarnings, before.directorWarnings);
  assert.equal(f.state().directorRunKey, before.directorRunKey);
  assert.equal(f.state().masterRenderId, undefined, "暂停时从旧扫描产生的过期母版指针必须被解除");
});
