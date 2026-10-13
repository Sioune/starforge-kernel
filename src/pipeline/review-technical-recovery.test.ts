import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const directory = mkdtempSync(join(tmpdir(), "starforge-review-recovery-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset, selectedAssets, updateShot, getShot } = await import("../domain.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { createJob } = await import("../engine/runner.ts");
const { createAssetItem, approveAssetDesignBrief, getAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { getKeyframeImageQc, runKeyframeImageQc, reviewKeyframeManually } = await import("../shots/keyframe-image-qc.ts");
const { startEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot, keyframeInputSignature, cancelEpisodePipeline } = await import("./episode-pipeline.ts");
seedProfilesIfEmpty();
const adapter = getAdapter("codex-agent")!, originalAdapter = adapter.run, originalFetch = globalThis.fetch;
afterEach(() => {
  adapter.run = originalAdapter; globalThis.fetch = originalFetch;
  run("UPDATE episode_pipelines SET status='paused'");
});
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

for(const used of [1,2])test(`生视频前真实否决返回原图轮次；原轮已用 ${used} 次，不另开付费预算`,async()=>{
  const f=fixture();adapter.run=async()=>({ok:true,output:{kind:"text",text:toJson({overall:"pass",score:99,summary:"空景",hardIssues:[],warnings:[],feedback:"",propStates:[],findings:[]})}});
  globalThis.fetch=async()=>Response.json({ok:false,error:{code:"FIXTURE_HOLD",message:"测试建检查点",retryable:false}},{status:503});await step();
  let row=checkpoint(f.episode.id);const parent=get<{id:string;run_id:string}>("SELECT id,run_id FROM episode_pipelines WHERE episode_id=?",f.episode.id)!;
  const original=createJob({capability:"image",targetType:"shot",targetId:f.shot.id,profileId:"image-codex-local",request:{prompt:"原云层图",
    options:{pipelineOwner:{pipelineId:parent.id,runId:parent.run_id,shotNodeId:row.id}}}});assert.ok(original.ok);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",toJson({kind:"file",assetId:f.image.id}),original.job.id);
  run("UPDATE assets SET job_id=? WHERE id=?",original.job.id,f.image.id);
  const issue="确认无人空景中出现无关人物",instruction="局部移除无关人物，保留云层和摄影方案";
  adapter.run=async()=>({ok:true,output:{kind:"text",text:toJson({overall:"fail",score:30,summary:issue,hardIssues:[issue],warnings:[],feedback:instruction,propStates:[],
    findings:[{ruleId:"IDENTITY",applicability:"applicable",condition:"确认分镜是无人云层空景",severity:"error",message:issue,
      evidence:[{sourceId:"image:1",location:"左下",observation:"出现完整无关人物"}],expected:"四格无人空景",repair:{action:"replan-shot",instruction}}]})}});
  assert.equal((await runKeyframeImageQc(f.shot.id,f.image.id,{profileId:"text-codex-local",force:true})).status,"failed");
  const state={...row.state,activeAction:undefined,activeTargetId:undefined,keyframeRounds:{[f.shot.id]:[{id:"original-round",startedAt:new Date().toISOString(),replanBaseline:0,
    generations:[...(used===2?[{jobId:"retained-first-job",assetId:"retained-first-candidate",inputSignature:"original",qc:"failed"}]:[]),
      {jobId:original.job.id,assetId:f.image.id,inputSignature:keyframeInputSignature(getShot(f.shot.id)!),qc:"warning"}]}]}};
  run("UPDATE episode_shot_pipelines SET status='attention',stage='generate-videos',active_job_id=NULL,state_json=?,error_json=? WHERE id=?",toJson(state),
    toJson({code:"KEYFRAME_CONTINUITY_BLOCKED",message:issue}),row.id);
  run("UPDATE episode_pipelines SET status='attention' WHERE episode_id=?",f.episode.id);
  globalThis.fetch=async()=>{throw new Error("修复接回阶段不提交收费请求");};await step();row=checkpoint(f.episode.id);
  assert.equal(row.stage,"generate-keyframes");assert.equal(row.state.keyframeRounds[f.shot.id].length,1);
  assert.equal(row.state.keyframeRounds[f.shot.id][0].generations.length,used);
  assert.equal(row.state.keyframeBlocks[f.shot.id].candidateAssetId,f.image.id);
  assert.equal(row.state.keyframeBlocks[f.shot.id].repairEvidence.findings[0].repair.action,"replan-shot");
  assert.equal(selectedAssets(f.shot.id,"image"),undefined);
  if(used===2){assert.equal(row.status,"attention");assert.equal(JSON.parse(row.error_json!).code,"KEYFRAME_IMAGE_ROUND_EXHAUSTED");}
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='image'",f.shot.id)!.n,1);
});

async function step() {
  await tickEpisodePipelines("http://fixture.invalid");
  const deadline = Date.now() + 10_000;
  while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active));
}
function fixture(dramaId?: string, code = "E01") {
  const drama = dramaId ? { id: dramaId } : createDrama({ title: "原关键帧复审恢复", enginePreferences: { automationMode: "codex", "kernel.engine.pipeline.image-attempt-limit": "2" } });
  const episode = createEpisode({ dramaId: drama.id, code, title: "窗外云层" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "云层", prompt: "云层缓慢流动", videoPrompt: "固定机位，云层缓慢流动。" });
  const path = join(directory, `${shot.id}.png`);
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
  const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path, bytes: 1, sha256: shot.id });
  selectAsset(shot.id, image.id);
  startEpisodePipeline(episode.id, { resplitPolicy: "continue", executionMode: "end-to-end", autoReviewEnabled: true });
  run("UPDATE episode_pipelines SET stage='generate-videos' WHERE episode_id=?", episode.id);
  return { episode, shot, image };
}
function checkpoint(episodeId: string) {
  const row = get<{ id: string; status: string; stage: string; state_json: string; active_job_id: string | null; error_json: string | null }>(
    "SELECT * FROM episode_shot_pipelines WHERE episode_id=?", episodeId)!;
  return { ...row, state: JSON.parse(row.state_json) };
}

test("两剧四集跨阶段恢复：审核连续两次进程退出，取消保持，其他集回收原视频，恢复仅提交一次", { timeout: 60_000 }, async () => {
  const dramas = [0, 1].map(i => createDrama({ title: `跨阶段崩溃${i}`, enginePreferences: { automationMode: "codex" } }));
  const fixtures = [fixture(dramas[0].id), fixture(dramas[0].id, "E02"), fixture(dramas[1].id), fixture(dramas[1].id, "E02")];
  const [recovering, cancelled, ...collecting] = fixtures;
  run("CREATE TABLE test_cross_stage_events(kind TEXT, target TEXT, phase TEXT)");
  const receipts = collecting.map(f => {
    const job = createJob({ capability: "video", targetType: "shot", targetId: f.shot.id,
      profileId: "video-jimeng-browser", request: { prompt: f.shot.videoPrompt } }); assert.ok(job.ok);
    // File presence is sufficient for the authorized one-stop selection policy;
    // this fixture tests receipt ownership, not codec/visual quality.
    const video = createShotAsset({ dramaId: f.episode.dramaId, shotId: f.shot.id, kind: "video", mime: "video/mp4",
      path: f.image.path, bytes: f.image.bytes, sha256: f.image.sha256!, durationMs: 10000 });
    run("UPDATE assets SET job_id=? WHERE id=?", job.job.id, video.id);
    run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "file", assetId: video.id }), job.job.id);
    run("UPDATE episode_pipelines SET active_job_id=?,state_json=? WHERE episode_id=?", job.job.id,
      toJson({ activeAction: "video", activeTargetId: f.shot.id }), f.episode.id);
    return { shotId: f.shot.id, assetId: video.id, jobId: job.job.id };
  });
  const execute = async (phase: string, exitCode = 0) => {
    const source = `
      import assert from 'node:assert/strict';
      const {db,get,run,toJson}=await import(${JSON.stringify(new URL("../db.ts", import.meta.url).href)});
      const {selectAsset}=await import(${JSON.stringify(new URL("../domain.ts", import.meta.url).href)});
      const {getAdapter}=await import(${JSON.stringify(new URL("../providers/adapters/index.ts", import.meta.url).href)});
      const {recoverInterruptedTextInvocations}=await import(${JSON.stringify(new URL("../engine/durable-invoke.ts", import.meta.url).href)});
      const {recoverInterruptedKeyframeImageQcs}=await import(${JSON.stringify(new URL("../shots/keyframe-image-qc.ts", import.meta.url).href)});
      const {tickEpisodePipelines,getPipelineExecutionSnapshot}=await import(${JSON.stringify(new URL("./episode-pipeline.ts", import.meta.url).href)});
      const phase=${JSON.stringify(phase)}, fixtures=${JSON.stringify(fixtures)}, receipts=${JSON.stringify(receipts)};
      recoverInterruptedTextInvocations(); recoverInterruptedKeyframeImageQcs();
      const started = new Set();
      getAdapter('codex-agent').run=async (_ctx,request)=>{
        const match=fixtures.find(f => JSON.stringify(request).includes(JSON.stringify(f.image.path)));
        assert.ok(match,'must review a known original image');
        const target=match.shot.id;
        run('INSERT INTO test_cross_stage_events VALUES(?,?,?)','review',target,phase);
        if(phase!=='crash-first') assert.notEqual(target,fixtures[1].shot.id,'cancelled episode must never review again');
        if(phase.startsWith('crash')) {
          started.add(target);
          if(phase==='crash-second' || started.size===2) process.exit(77);
          await new Promise(()=>{});
        }
        assert.equal(target,fixtures[0].shot.id,'only the recovering original candidate needs review');
        if(phase==='timeout') return {ok:false,error:{code:'CODEX_TIMEOUT',message:'恢复中临时超时',retryable:true}};
        return {ok:true,output:{kind:'text',text:toJson({overall:'pass',score:95,summary:'空景通过',hardIssues:[],warnings:[],feedback:'',propStates:[],findings:[]})}};
      };
      globalThis.fetch=async(url,init)=>{
        const route=new URL(String(url)).pathname, method=init?.method??'GET';
        if(method==='GET' && route.startsWith('/api/jobs/')) {
          const job=get('SELECT * FROM jobs WHERE id=?',route.split('/').at(-1)); assert.ok(job);
          return Response.json({job:{...job,output:job.output_json?JSON.parse(job.output_json):undefined}});
        }
        const receipt=receipts.find(r=>route==='/api/shots/'+r.shotId+'/assets/'+r.assetId+'/select');
        if(method==='POST' && receipt) {
          assert.equal(selectAsset(receipt.shotId,receipt.assetId),true);
          run('INSERT INTO test_cross_stage_events VALUES(?,?,?)','select',receipt.shotId,phase);
          return Response.json({ok:true});
        }
        if(method==='POST' && route==='/api/shots/'+fixtures[0].shot.id+'/generate') {
          assert.equal(phase,'finish'); assert.equal(JSON.parse(String(init.body)).capability,'video');
          assert.equal(get("SELECT COUNT(*) n FROM test_cross_stage_events WHERE kind='submit'").n,0);
          run('INSERT INTO test_cross_stage_events VALUES(?,?,?)','submit',fixtures[0].shot.id,phase);
          const at=new Date().toISOString();
          run("INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at) VALUES ('cross-stage-video',?,'video','video-jimeng-browser','{}','shot',?,'{}','queued',?)",fixtures[0].image.dramaId,fixtures[0].shot.id,at);
          return Response.json({job:{id:'cross-stage-video'}});
        }
        assert.fail('unexpected request '+method+' '+route);
      };
      for(let round=0;round<5;round++) {
        await tickEpisodePipelines('http://fixture.invalid');
        const deadline=Date.now()+10000;
        while(getPipelineExecutionSnapshot().lanes.some(l=>l.active)&&Date.now()<deadline) await new Promise(r=>setTimeout(r,5));
        assert.ok(getPipelineExecutionSnapshot().lanes.every(l=>!l.active),'all local steps settled');
        // Stop at the media-generation boundary; this test must not manufacture
        // downstream delivery evidence or run a model/platform worker.
        run("UPDATE episode_pipelines SET status='paused' WHERE stage='create-assembly'");
      }
      assert.ok(!phase.startsWith('crash'),'expected an actual process exit in review'); db.close();
    `;
    try {
      await promisify(execFile)(process.execPath, ["--input-type=module", "-e", source], {
        env: { ...process.env, KERNEL_DATA_DIR: directory }, timeout: 20000, maxBuffer: 1024 * 1024, windowsHide: true });
      assert.equal(exitCode, 0);
    } catch (error: any) {
      assert.equal(error.code, exitCode, error.stderr || String(error));
    }
  };
  await execute("crash-first", 77);
  for (const f of [recovering, cancelled]) assert.equal(getKeyframeImageQc(f.image.id)?.status, "running");
  cancelEpisodePipeline(cancelled.episode.id);
  await execute("crash-second", 77);
  assert.equal(getKeyframeImageQc(recovering.image.id)?.status, "running");
  await execute("backoff");
  const cooled = checkpoint(recovering.episode.id);
  const coolingIssue = cooled.state.recoveryIssues[cooled.state.activeRecoveryKey];
  assert.equal(coolingIssue?.code, "TEXT_INVOKE_RECOVERY_BACKOFF");
  assert.equal(cooled.status, "running");
  const invocation = get<{ id: string; status: string; attempt: number; recovery_next_at: number }>(
    "SELECT id,status,attempt,recovery_next_at FROM durable_text_invocations WHERE json_extract(scope_json,'$.targetId')=? AND status='interrupted'", recovering.shot.id)!;
  assert.equal(invocation.attempt, 2); assert.ok(invocation.recovery_next_at > Date.now());
  // Move only the isolated fixture deadlines, never reset attempts or recreate the call.
  run("UPDATE durable_text_invocations SET recovery_next_at=1 WHERE id=?", invocation.id);
  coolingIssue.nextCheckAt = "2000-01-01T00:00:00Z";
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(cooled.state), cooled.id);
  await execute("timeout");
  const waiting = checkpoint(recovering.episode.id);
  const issue = waiting.state.recoveryIssues[waiting.state.activeRecoveryKey];
  assert.ok(issue, JSON.stringify({ waiting, qc: getKeyframeImageQc(recovering.image.id) }));
  assert.equal(issue.code, "CODEX_TIMEOUT"); assert.equal(issue.attempts.content, 0); assert.equal(issue.attempts.paid, 0);
  assert.equal(get<{ attempt: number }>("SELECT attempt FROM durable_text_invocations WHERE id=?", invocation.id)!.attempt, 3);
  assert.equal(selectedAssets(recovering.shot.id, "image")?.id, recovering.image.id);
  for (const r of receipts) assert.equal(selectedAssets(r.shotId, "video")?.id, r.assetId, "unrelated episodes collect their original results during recovery");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM test_cross_stage_events WHERE kind='submit'")!.n, 0);
  issue.nextCheckAt = "2000-01-01T00:00:00Z";
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(waiting.state), waiting.id);
  await execute("finish");
  assert.equal(getKeyframeImageQc(recovering.image.id)?.status, "passed");
  assert.equal(checkpoint(recovering.episode.id).active_job_id, "cross-stage-video");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM test_cross_stage_events WHERE kind='submit'")!.n, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM test_cross_stage_events WHERE kind='review' AND target=?", cancelled.shot.id)!.n, 1);
  assert.equal(get<{ status: string }>("SELECT status FROM episode_pipelines WHERE episode_id=?", cancelled.episode.id)!.status, "cancelled");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM keyframe_image_qc WHERE status='running'")!.n, 0);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='image' AND target_id IN (?,?,?,?)",...fixtures.map(f=>f.shot.id))!.n, 0);
});

for (const stage of ["resplit", "mount-assets"] as const)
for (const source of ["http", "result"] as const) for (const retryable of [true, false])
test(`${stage}${source === "http" ? "接口" : "任务回执"}保留显式可重试性：${retryable ? "临时故障自动等待" : "明确不可重试不循环"}`, async () => {
  const drama = createDrama({ title: "跨入口错误语义", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "保留原文" });
  startEpisodePipeline(episode.id, { executionMode: "end-to-end" });
  const created = createJob({ capability: "text", targetType: "episode", targetId: episode.id,
    profileId: "text-codex-local", request: { prompt: "原拆镜输入" } }); assert.ok(created.ok);
  const error = { code: retryable ? "PROVIDER_TRANSIENT_CUSTOM" : "CODEX_TIMEOUT", message: "供应商明确判定", retryable };
  run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson(error), created.job.id);
  run("UPDATE episode_pipelines SET stage=?,active_job_id=?,state_json=? WHERE episode_id=?", stage, created.job.id,
    toJson({ activeAction: stage, activeTargetId: episode.id }), episode.id);
  let reads = 0;
  globalThis.fetch = async url => {
    assert.equal(new URL(String(url)).pathname, `/api/episodes/${episode.id}/${stage}/codex/${created.job.id}`);
    reads++;
    return source === "http" ? Response.json({ ok: false, error }, { status: 503 })
      : Response.json({ ok: true, status: "failed", error });
  };
  await step();
  const stored = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const state = JSON.parse(stored.state_json);
  assert.equal(stored.status, retryable ? "running" : "attention");
  if (retryable) {
    const issue = state.recoveryIssues[state.activeRecoveryKey];
    assert.equal(issue.code, error.code); assert.equal(issue.retryable, true);
    assert.deepEqual(issue.attempts, { technical: 1, content: 0, paid: 0 });
    assert.equal(issue.category, "technical"); assert.equal(issue.resolutionEvidence, undefined);
  } else {
    assert.equal(JSON.parse(stored.error_json).code, error.code);
    assert.equal(state.activeRecoveryKey, undefined);
  }
  for (let i = 0; i < 3; i++) await step();
  assert.equal(reads, 1, "退避或明确停点期间不重复请求");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", episode.id)!.n, 1);
  assert.equal(stored.active_job_id, created.job.id, "原任务和输入保留，不新建生成或假成功");
});

for (const source of ["brief", "candidate", "image-receipt"] as const) for (const retryable of [true, false])
test(`资产${source}审核保留原错误和可重试性：${retryable}`, async () => {
  const f = fixture();
  const item = createAssetItem({ dramaId: f.episode.dramaId, kind: "prop", entityCode: "CLOUD",
    entityName: "云层", itemType: "prop-master", title: "云层形制" });
  addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  run("UPDATE assets SET shot_id=NULL,asset_item_id=?,selected=0 WHERE id=?", item.id, f.image.id);
  if (source !== "brief") approveAssetDesignBrief(item.id, { prompt: "云层横向舒展，厚薄和层次稳定。" });
  const job = source === "candidate" ? undefined : createJob({ capability: source === "brief" ? "text" : "image",
    targetType: "asset-item", targetId: item.id, profileId: source === "brief" ? "text-codex-local" : "image-codex-local",
    request: { prompt: "原输入" } });
  assert.ok(!job || job.ok);
  const jobId = job?.ok ? job.job.id : null;
  if (jobId) run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ assetId: f.image.id }), jobId);
  run("UPDATE episode_pipelines SET stage='prepare-assets',active_job_id=?,state_json=? WHERE episode_id=?", jobId,
    toJson({ activeAction: source === "brief" ? "asset-brief" : "asset-image", activeTargetId: item.id }), f.episode.id);
  let audits = 0, approvals = 0;
  const error = { code: retryable ? "PROVIDER_TRANSIENT_CUSTOM" : "CODEX_TIMEOUT", message: "原审核故障", retryable };
  adapter.run = async () => {
    audits++;
    return audits === 1 ? { ok: false, error } : { ok: true, output: { kind: "text", text: JSON.stringify({
      status: "pass", score: 100, issues: [], feedback: "", warnings: [], findings: [],
    }) } };
  };
  globalThis.fetch = async url => {
    const path = new URL(String(url)).pathname;
    if (source === "brief" && path === `/api/asset-items/${item.id}/design-brief/${jobId}`)
      return Response.json({ ok: true, status: "succeeded", result: { prompt: "云层横向舒展，厚薄和层次稳定。" } });
    if (source === "image-receipt" && path === `/api/jobs/${jobId}`)
      return Response.json({ ok: true, job: { id: jobId, status: "succeeded", output: { assetId: f.image.id } } });
    assert.equal(path, `/api/asset-items/${item.id}/approve`, "禁止重写设定、重生图或驳回原候选");
    approvals++; run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", f.image.id, item.id);
    return Response.json({ ok: true });
  };
  const read = () => checkpoint(f.episode.id);
  await step();
  const blocked = read();
  assert.equal(blocked.status, retryable ? "running" : "attention");
  assert.equal(blocked.active_job_id, jobId); assert.equal(approvals, 0); assert.equal(audits, 1);
  assert.equal(getAssetItem(item.id)?.status, "draft");
  if (retryable) {
    const issue = blocked.state.recoveryIssues[blocked.state.activeRecoveryKey];
    assert.equal(issue.code, error.code); assert.equal(issue.retryable, true);
    assert.deepEqual(issue.attempts, { technical: 1, content: 0, paid: 0 });
    for (let i = 0; i < 3; i++) await step();
    assert.equal(audits, 1);
    issue.nextCheckAt = "2000-01-01T00:00:00Z";
    run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(blocked.state), blocked.id);
    await step();
    assert.equal(audits, 2, "只重审原产物");
    assert.equal(read().status, "running");
    assert.equal(approvals, source === "brief" ? 0 : 1);
    assert.equal(read().state.assetPhases[item.id], source === "brief" ? "image" : "done");
  } else {
    assert.equal(JSON.parse(blocked.error_json!).code, error.code);
    for (let i = 0; i < 3; i++) await step();
    assert.equal(audits, 1); assert.equal(approvals, 0);
  }
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", item.id)!.n, jobId ? 1 : 0);
});

test("通用拆镜文字恢复累计每次失败，重试指针持久化但不算成功，四轮后低频而非每 tick 重放", async () => {
  const drama = createDrama({ title: "拆镜恢复", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "原文" });
  startEpisodePipeline(episode.id, { executionMode: "end-to-end" });
  const created = createJob({ capability: "text", targetType: "episode", targetId: episode.id,
    profileId: "text-codex-local", request: { prompt: "原拆镜分析" } }); assert.ok(created.ok);
  run("UPDATE episode_pipelines SET stage='resplit',active_job_id=?,state_json=? WHERE episode_id=?", created.job.id,
    toJson({ activeAction: "resplit", activeTargetId: episode.id }), episode.id);
  const row = () => { const r = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!; return { ...r, state: JSON.parse(r.state_json) }; };
  const count = () => get<any>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", episode.id)!.n;
  globalThis.fetch = async url => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/resplit/apply")) return Response.json({ ok: true, applied: true, shots: [] });
    assert.ok(path.startsWith(`/api/episodes/${episode.id}/resplit/codex/`));
    const job = get<any>("SELECT * FROM jobs WHERE id=?", path.split("/").at(-1))!;
    return Response.json({ ok: true, status: job.status, error: job.error_json ? JSON.parse(job.error_json) : null,
      ...(job.status === "succeeded" ? { plan: { shots: [] } } : {}) });
  };
  for (let attempt = 1; attempt <= 4; attempt++) {
    run("UPDATE jobs SET status='failed',error_json=? WHERE id=?", toJson({ code: "CODEX_TIMEOUT", message: "模拟持续超时" }), row().active_job_id);
    await step(); const r = row(), issue = r.state.recoveryIssues[r.state.activeRecoveryKey];
    assert.equal(issue.attempts.technical, attempt); assert.equal(issue.resolutionEvidence, undefined);
    assert.equal(issue.status, attempt >= 3 ? "waiting_provider" : "retry_at");
    await step(); assert.equal(count(), attempt);
    issue.nextCheckAt = "2000-01-01T00:00:00Z";
    run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson(r.state), r.id);
    await step(); assert.equal(count(), attempt + 1);
    const retried = row();
    assert.equal(retried.state.recoveryIssues[retried.state.activeRecoveryKey].retryJobId, retried.active_job_id);
  }
  run("UPDATE jobs SET status='succeeded',error_json=NULL WHERE id=?", row().active_job_id);
  await step(); const result = row(); assert.equal(result.stage, "mount-assets");
  const issue = Object.values(result.state.recoveryIssues)[0] as any;
  assert.equal(issue.attempts.technical, 4); assert.equal(issue.resolutionEvidence, "stage-advanced");
  assert.equal(count(), 5);
});

async function legacyEvidenceFixture(stage = "generate-keyframes") {
  const f = fixture();
  if (stage === "generate-keyframes") run("UPDATE assets SET selected=0 WHERE id=?", f.image.id);
  adapter.run = async () => ({ ok: true, output: { kind: "text", text: toJson({ overall: "pass", score: 90,
    summary: "空景", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } });
  const qc = await runKeyframeImageQc(f.shot.id, f.image.id);
  assert.equal(qc.status, "passed");
  const findings = [{ ruleId: "IDENTITY", applicability: "applicable", condition: "确认无人空景", severity: "error",
    message: "边缘轮廓需复核", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "云层边缘轮廓" }],
    expected: "确认无人空景", repair: { action: "review-evidence", instruction: "重新核对原图云层边缘" } }];
  run("UPDATE keyframe_image_qc SET status='failed',report_json=? WHERE asset_id=?", toJson({ ...qc.report,
    overall: "fail", hardIssues: ["边缘轮廓需复核"], findings }), f.image.id);
  const jobId = `legacy-image-${f.shot.id}`, signature = keyframeInputSignature(f.shot);
  run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at,output_json)
    VALUES(?,?,'image','image-codex-local',?,'shot',?,?,'succeeded',?,?)`, jobId, f.image.dramaId,
    toJson({ id: "image-codex-local", adapter: "codex-image-agent" }), f.shot.id,
    toJson({ options: { keyframeSourceSignature: signature } }), new Date().toISOString(), toJson({ assetId: f.image.id }));
  const state = stage === "generate-keyframes" ? { keyframeBlocks: { [f.shot.id]: { shotId: f.shot.id, shotCode: f.shot.code,
    category: "人物身份", reason: "旧版按内容失败隔离", candidateAssetId: f.image.id, inputSignature: signature,
    blockedAt: "2026-09-01T00:00:00Z" } }, keyframeHardFailure: { shotId: f.shot.id, category: "人物身份", consecutive: 2,
    remediationSignature: signature }, keyframeRemediationAttempts: { [f.shot.id]: { inputSignature: signature, attempts: 2 } } } : {};
  run("UPDATE episode_pipelines SET status='attention',stage=?,active_job_id=NULL,state_json=?,error_json=? WHERE episode_id=?",
    stage, toJson(state), toJson({ code: stage === "generate-keyframes" ? "KEYFRAME_REPAIR_REQUIRED" : "KEYFRAME_CONTINUITY_BLOCKED", message: "旧隔离" }), f.episode.id);
  return { ...f, jobId, signature };
}

test("实际关键帧审核分派尊重结构化动作：关闭/承托措辞不把首轮改稿升级，重规划及资产纠形仍隔离", async () => {
  for (const action of ["rewrite-prompt", "replan-shot", "correct-asset"] as const) {
    const f = fixture();
    run("UPDATE assets SET selected=0 WHERE id=?", f.image.id);
    const signature = keyframeInputSignature(getShot(f.shot.id)!);
    const jobId = `action-routing-${f.shot.id}`;
    run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at,output_json)
      VALUES(?,?,'image','image-codex-local',?,'shot',?,?,'succeeded',?,?)`, jobId, f.image.dramaId,
      toJson({ id: "image-codex-local", adapter: "codex-image-agent" }), f.shot.id,
      toJson({ options: { keyframeSourceSignature: signature } }), new Date().toISOString(), toJson({ assetId: f.image.id }));
    run("UPDATE episode_pipelines SET stage='generate-keyframes',active_job_id=?,state_json=? WHERE episode_id=?",
      jobId, toJson({ activeAction: "keyframe-image", activeTargetId: f.shot.id }), f.episode.id);
    const issue = "末格关闭状态和承托关系描述不符";
    const instruction = action === "rewrite-prompt" ? "只修正文案，保留确认机位和四格安排" : "按已确认依据修复";
    let reviews = 0, patches = 0;
    adapter.run = async () => {
      reviews++;
      return { ok: true, output: { kind: "text", text: toJson({ overall: "fail", score: 45,
        summary: "已确认的硬缺陷", hardIssues: [issue], warnings: [], feedback: instruction, propStates: [], findings: [{
          ruleId: "STORY_STATE", applicability: "applicable", condition: "已确认末格状态应成立", severity: "error",
          message: issue, evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "状态与给定要求不一致" }],
          expected: "保持确认的末格状态", repair: { action, instruction },
        }] }) } };
    };
    globalThis.fetch = async (url, init) => {
      const route = new URL(String(url)).pathname;
      if (route === `/api/jobs/${jobId}`) return Response.json({ job: { id: jobId, status: "succeeded", output: { assetId: f.image.id } } });
      if (route === `/api/shots/${f.shot.id}` && init?.method === "PATCH") {
        patches++; updateShot(f.shot.id, JSON.parse(String(init.body))); return Response.json({ ok: true });
      }
      assert.fail(`审核失败不能自动优选或直接重生：${route}`);
    };
    await step();
    const row = checkpoint(f.episode.id);
    assert.equal(reviews, 1); assert.equal(patches, 1);
    // The original review remains a real failure. Applying its prompt correction
    // changes the input version, so the public projection must not reuse that
    // review as a current verdict for the revised input.
    assert.equal(get<{ status: string }>("SELECT status FROM keyframe_image_qc WHERE asset_id=?", f.image.id)?.status, "failed");
    const currentQc = getKeyframeImageQc(f.image.id)!;
    assert.equal(currentQc.status, "stale");
    assert.equal(currentQc.report?.overall, "fail");
    assert.equal(currentQc.report?.findings?.[0]?.repair.action, action);
    assert.equal(selectedAssets(f.shot.id, "image"), undefined);
    assert.equal(row.state.keyframeHardFailure.consecutive, 1);
    assert.equal(row.state.keyframeHardFailure.repairEvidence.findings[0].repair.action, action);
    assert.match(getShot(f.shot.id)!.keyframePrompt, new RegExp(instruction));
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 1);
    if (action === "rewrite-prompt") {
      assert.equal(row.state.keyframeBlocks?.[f.shot.id], undefined);
      const retry = Object.values(row.state.retryAttempts) as Array<{ code: string }>;
      assert.ok(retry.some(value => value.code === "KEYFRAME_IMAGE_REVIEW_FAILED"));
    } else assert.ok(row.state.keyframeBlocks?.[f.shot.id], action);
    run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  }
});

test("旧内容隔离接回原图证据复核，超时保留原任务，恢复后才优选，不重置内容次数", async () => {
  const f = await legacyEvidenceFixture(); let calls = 0, selects = 0;
  adapter.run = async (_ctx, request) => {
    calls++; assert.match(request.prompt, /重新核对原图云层边缘/);
    return calls === 1 ? { ok: false, error: { code: "CODEX_TIMEOUT", message: "迁移后审核超时", retryable: true } }
      : { ok: true, output: { kind: "text", text: toJson({ overall: "pass", score: 90,
        summary: "空景", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } };
  };
  globalThis.fetch = async url => {
    const route = new URL(String(url)).pathname;
    if (route === `/api/jobs/${f.jobId}`) return Response.json({ job: { id: f.jobId, status: "succeeded", output: { assetId: f.image.id } } });
    if (route === `/api/shots/${f.shot.id}/assets/${f.image.id}/select`) {
      selects++; selectAsset(f.shot.id, f.image.id); return Response.json({ ok: true });
    }
    assert.fail(`旧复核不得改稿或付费生成：${route}`);
  };
  await step();
  let row = checkpoint(f.episode.id);
  assert.equal(calls, 1); assert.equal(selects, 0); assert.equal(row.active_job_id, f.jobId);
  assert.equal(row.state.keyframeBlocks?.[f.shot.id], undefined);
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 2);
  assert.equal(row.state.keyframeEvidenceMigrations[f.shot.id].previousBlock.reason, "旧版按内容失败隔离");
  await step(); assert.equal(calls, 1, "退避不重复审核");
  row.state.recoveryIssues[row.state.activeRecoveryKey].nextCheckAt = "2000-01-01T00:00:00Z";
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(row.state), row.id);
  await step(); row = checkpoint(f.episode.id);
  assert.equal(calls, 2); assert.equal(selects, 1); assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 2);
  assert.equal(getShot(f.shot.id)?.keyframePrompt, f.shot.keyframePrompt);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 1);
  assert.equal(get<{ resolution_evidence: string }>("SELECT resolution_evidence FROM automation_recovery_observations WHERE run_id=? AND attempts_technical=1",
    get<{ run_id: string }>("SELECT run_id FROM episode_pipelines WHERE episode_id=?", f.episode.id)!.run_id)?.resolution_evidence, "original-review-passed");
});

test("旧生视频前待核证据恢复原优选图，不用内容重规划解除隔离", async () => {
  const f = await legacyEvidenceFixture("generate-videos"); let audits = 0, submits = 0;
  adapter.run = async () => { audits++; return { ok: true, output: { kind: "text", text: toJson({ overall: "pass", score: 90,
    summary: "空景", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } }; };
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(String(url)).pathname, `/api/shots/${f.shot.id}/generate`);
    assert.equal(JSON.parse(String(init?.body)).capability, "video"); submits++;
    return Response.json({ job: { id: "recovered-preflight-video" } });
  };
  await step();
  assert.equal(audits, 1, toJson(get("SELECT * FROM episode_pipelines WHERE episode_id=?", f.episode.id)) + toJson(checkpoint(f.episode.id))); assert.equal(submits, 1);
  assert.equal(getKeyframeImageQc(f.image.id)?.status, "passed");
  assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
});

test("旧隔离迁移不复活暂停/取消、不使用变版或缺文件候选、不抢占新任务、不迁移真实内容失败", async () => {
  for (const variant of ["paused", "cancelled", "input-changed", "file-missing", "new-job", "real-defect", "unversioned", "active-replan", "human-revoked"]) {
    const f = await legacyEvidenceFixture();
    if (["paused", "cancelled"].includes(variant)) run("UPDATE episode_pipelines SET status=? WHERE episode_id=?", variant, f.episode.id);
    if (variant === "input-changed") updateShot(f.shot.id, { keyframePrompt: "人工已修改为远景" });
    if (variant === "file-missing") rmSync(f.image.path);
    if (variant === "new-job") run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
      VALUES(?,?,'image','image-codex-local','{}','shot',?,'{}','queued',?)`, `new-${f.shot.id}`, f.image.dramaId, f.shot.id, new Date().toISOString());
    if (variant === "real-defect" || variant === "unversioned") {
      const report = getKeyframeImageQc(f.image.id)!.report!;
      if (variant === "real-defect") report.findings![0].repair.action = "replan-shot";
      else delete report.reviewContractVersion;
      run("UPDATE keyframe_image_qc SET report_json=? WHERE asset_id=?", toJson(report), f.image.id);
    }
    if (variant === "active-replan") run("UPDATE episode_pipelines SET active_job_id=?,state_json=json_set(state_json,'$.keyframeRemediationJob',json(?)) WHERE episode_id=?",
      f.jobId, toJson({ shotId: f.shot.id, inputSignature: f.signature, jobId: f.jobId }), f.episode.id);
    if (variant === "human-revoked") for (const decision of ["approve", "revoke"] as const)
      reviewKeyframeManually(f.shot.id, f.image.id, { decision, reason: "人工选择", confirmed: true, expectedSignature: getKeyframeImageQc(f.image.id)!.reviewSignature });
    const before = get("SELECT status,state_json,active_job_id FROM episode_pipelines WHERE episode_id=?", f.episode.id);
    adapter.run = async () => { assert.fail(`不得调用模型：${variant}`); };
    globalThis.fetch = async () => { assert.fail(`不得派发：${variant}`); };
    await step();
    assert.deepEqual(get("SELECT status,state_json,active_job_id FROM episode_pipelines WHERE episode_id=?", f.episode.id), before, variant);
    run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  }
});

test("已持久化的子镜隔离可接回，复核确认真缺陷则重新隔离而不是假通过", async () => {
  const f = await legacyEvidenceFixture();
  run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  await step(); // Ensure lazy child schema without executing the paused business task.
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,
    active_job_id,progress,message,error_json,created_at,updated_at,started_at,finished_at)
    SELECT ?,id,?,episode_id,run_id,'attention',stage,config_json,state_json,active_job_id,progress,message,error_json,
      created_at,updated_at,started_at,finished_at FROM episode_pipelines WHERE episode_id=?`, `child-${f.shot.id}`, f.shot.id, f.episode.id);
  run("UPDATE episode_pipelines SET status='attention' WHERE episode_id=?", f.episode.id);
  let reviews = 0, patches = 0;
  adapter.run = async () => {
    reviews++; return { ok: true, output: { kind: "text", text: toJson({ overall: "fail", score: 30, summary: "确认人物误入空景",
      hardIssues: ["空景出现人物"], warnings: [], feedback: "重新规划空景机位", propStates: [], findings: [{ ruleId: "IDENTITY",
        applicability: "applicable", condition: "确认空景", severity: "error", message: "空景出现人物",
        evidence: [{ sourceId: "image:1", location: "左上 First", observation: "画面中央有人物" }], expected: "无人空景",
        repair: { action: "replan-shot", instruction: "重新规划空景机位" } }] }) } };
  };
  globalThis.fetch = async (url, init) => {
    const route = new URL(String(url)).pathname;
    if (route === `/api/jobs/${f.jobId}`) return Response.json({ job: { id: f.jobId, status: "succeeded", output: { assetId: f.image.id } } });
    if (route === `/api/shots/${f.shot.id}` && init?.method === "PATCH") {
      patches++; updateShot(f.shot.id, JSON.parse(String(init.body))); return Response.json({ ok: true });
    }
    assert.fail(`真缺陷不得优选/付费生成：${route}`);
  };
  await step(); const row = checkpoint(f.episode.id);
  assert.equal(reviews, 1); assert.equal(patches, 1);
  assert.equal(row.id, `child-${f.shot.id}`); assert.equal(selectedAssets(f.shot.id, "image"), undefined);
  assert.equal(row.state.keyframeBlocks[f.shot.id].repairEvidence.findings[0].repair.action, "replan-shot");
  assert.equal(row.state.keyframeRemediationAttempts[f.shot.id].attempts, 2);
  assert.equal(getKeyframeImageQc(f.image.id)?.report?.overall, "fail");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 1);
});

test("生视频前复审超时四次后恢复原图；退避期间零提交，通过后只提交一次", async () => {
  const f = fixture(); let calls = 0, submits = 0;
  adapter.run = async () => {
    calls++;
    if (calls <= 4) return { ok: false, error: { code: "CODEX_TIMEOUT", message: "故障注入超时", retryable: true } };
    return { ok: true, output: { kind: "text", text: toJson({ overall: "pass", score: 99, summary: "云层通过", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } };
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), `http://fixture.invalid/api/shots/${f.shot.id}/generate`);
    assert.equal(JSON.parse(String(init?.body)).capability, "video");
    submits++;
    return Response.json({ job: { id: "fixture-video-only" } });
  };
  for (let attempt = 1; attempt <= 4; attempt++) {
    await step();
    const row = checkpoint(f.episode.id), issue = row.state.recoveryIssues[row.state.activeRecoveryKey];
    assert.equal(row.status, "running"); assert.equal(row.stage, "generate-videos");
    assert.equal(issue.code, "CODEX_TIMEOUT"); assert.equal(issue.retryable, true);
    assert.deepEqual(issue.attempts, { technical: attempt, content: 0, paid: 0 });
    assert.equal(issue.status, attempt >= 3 ? "waiting_provider" : "retry_at");
    assert.equal(getKeyframeImageQc(f.image.id)?.error?.retryable, true);
    assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
    assert.equal(submits, 0);
    await step(); assert.equal(calls, attempt, "not due: no repeated model call");
    issue.nextCheckAt = "2000-01-01T00:00:00Z";
    run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(row.state), row.id);
  }
  await step();
  assert.equal(calls, 5); assert.equal(submits, 1);
  assert.equal(getKeyframeImageQc(f.image.id)?.status, "passed");
  assert.equal(checkpoint(f.episode.id).active_job_id, "fixture-video-only");
  const recovered = checkpoint(f.episode.id).state;
  assert.equal(recovered.activeRecoveryKey, undefined);
  assert.ok(Object.values(recovered.recoveryIssues).every((issue: any) => issue.status === "resolved"));
  const recoveredMetric = get<{ status: string; attempts_technical: number; resolution_evidence: string }>(
    "SELECT status,attempts_technical,resolution_evidence FROM automation_recovery_observations WHERE run_id=?",
    get<{ run_id: string }>("SELECT run_id FROM episode_pipelines WHERE episode_id=?", f.episode.id)!.run_id)!;
  assert.equal(recoveredMetric.status, "resolved");
  assert.equal(recoveredMetric.attempts_technical, 4);
  assert.equal(recoveredMetric.resolution_evidence, "original-review-passed", "只有实际原图复审通过才计恢复成功");
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='image' AND target_id=?", f.shot.id)!.n, 0);
});

test("复审期间用户暂停，晚到合格结果不启动付费任务也不唤醒流水线", async () => {
  const f = fixture(); let started = false, finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  adapter.run = async () => {
    started = true; await wait;
    return { ok: true, output: { kind: "text", text: toJson({ overall: "pass", score: 99, summary: "通过", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } };
  };
  globalThis.fetch = async () => { assert.fail("paused owner must not submit"); };
  const ticking = step();
  try {
    const deadline = Date.now() + 5000;
    while (!started && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(started);
    run("UPDATE episode_pipelines SET status='paused' WHERE episode_id=?", f.episode.id);
  } finally { finish(); await ticking; }
  assert.equal(get<{ status: string }>("SELECT status FROM episode_pipelines WHERE episode_id=?", f.episode.id)?.status, "paused");
  assert.equal(checkpoint(f.episode.id).active_job_id, null);
});

test("真实连续性失败保留内容隔离，不能套技术退避自动放行", async () => {
  const f = fixture();
  adapter.run = async () => ({ ok: true, output: { kind: "text", text: toJson({ overall: "fail", score: 30,
    summary: "出现错误人物", hardIssues: ["确认空镜却出现人物"], warnings: [], feedback: "移除无依据人物", propStates: [],
    findings: [{ ruleId: "IDENTITY", applicability: "applicable", condition: "确认分镜是无人空镜", severity: "error",
      message: "确认空镜却出现人物", evidence: [{ sourceId: "image:1", location: "左上", observation: "空镜候选中出现人物" }],
      expected: "无人空镜", repair: { action: "rewrite-prompt", instruction: "移除无依据人物" } }] }) } });
  globalThis.fetch = async () => { assert.fail("failed QC must not submit video"); };
  await step();
  const row = checkpoint(f.episode.id);
  assert.equal(row.status, "attention");
  assert.equal(JSON.parse(row.error_json!).code, "KEYFRAME_CONTINUITY_BLOCKED");
  assert.equal(row.state.activeRecoveryKey, undefined);
});

test("关键帧自检的无证据否决走技术恢复，只重审原优选图，不创建重画或重规划", async () => {
  const f = fixture(); let calls = 0, submits = 0;
  adapter.run = async () => {
    calls++;
    return { ok: true, output: { kind: "text", text: toJson(calls === 1
      ? { overall: "fail", score: 20, summary: "不够好看", hardIssues: ["构图不好"], warnings: [], feedback: "重新生图", propStates: [], findings: [] }
      : { overall: "pass", score: 90, summary: "核心状态成立", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } };
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), `http://fixture.invalid/api/shots/${f.shot.id}/generate`);
    assert.equal(JSON.parse(String(init?.body)).capability, "video");
    submits++; return Response.json({ job: { id: "valid-after-review-recovery" } });
  };
  await step();
  const row = checkpoint(f.episode.id), issue = row.state.recoveryIssues[row.state.activeRecoveryKey];
  assert.equal(row.status, "running"); assert.equal(row.stage, "generate-videos");
  assert.equal(issue.code, "KEYFRAME_IMAGE_QC_INVALID");
  assert.deepEqual(issue.attempts, { technical: 1, content: 0, paid: 0 });
  assert.equal(submits, 0); assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
  await step(); assert.equal(calls, 1, "退避期间不重复审核");
  issue.nextCheckAt = "2000-01-01T00:00:00Z";
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(row.state), row.id);
  await step();
  assert.equal(calls, 2); assert.equal(submits, 1);
  assert.equal(getKeyframeImageQc(f.image.id)?.status, "passed");
  assert.equal(checkpoint(f.episode.id).state.activeRecoveryKey, undefined);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)?.n, 0);
});

test("证据复核动作保留原图和提示词，跨超时仍带核对要求，通过后仅续交一次视频", async () => {
  const f = fixture(); let calls = 0, submits = 0;
  const before = getShot(f.shot.id)!;
  adapter.run = async (_ctx, request) => {
    calls++;
    if (calls > 1) assert.match(request.prompt, /待核证据：image:1 右下 Last：云层边缘疑似人物轮廓/);
    if (calls === 2) return { ok: false, error: { code: "CODEX_TIMEOUT", message: "复核暂时超时", retryable: true } };
    return { ok: true, output: { kind: "text", text: toJson(calls === 1 ? {
      overall: "fail", score: 40, summary: "需核实", hardIssues: ["需核实云层轮廓"], warnings: [], feedback: "对照原图确认轮廓", propStates: [],
      findings: [{ ruleId: "IDENTITY", applicability: "applicable", condition: "本镜是无人空景", severity: "error",
        message: "需核实云层轮廓", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "云层边缘疑似人物轮廓" }],
        expected: "确认无人空景", repair: { action: "review-evidence", instruction: "对照原图确认轮廓" } }],
    } : { overall: "pass", score: 90, summary: "原图可确认只是云层", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } };
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), `http://fixture.invalid/api/shots/${f.shot.id}/generate`);
    assert.equal(JSON.parse(String(init?.body)).capability, "video");
    submits++; return Response.json({ job: { id: "video-after-evidence" } });
  };
  for (const code of ["REVIEW_EVIDENCE_REQUIRED", "CODEX_TIMEOUT"]) {
    await step();
    const row = checkpoint(f.episode.id), issue = row.state.recoveryIssues[row.state.activeRecoveryKey];
    assert.equal(issue.code, code); assert.equal(row.status, "running");
    assert.equal(issue.attempts.content, 0); assert.equal(issue.attempts.paid, 0);
    assert.equal(getKeyframeImageQc(f.image.id)?.error?.findings?.[0].repair.action, "review-evidence");
    assert.equal(row.state.keyframeHardFailure, undefined); assert.equal(row.state.keyframeRemediationJob, undefined);
    assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
    assert.equal(getShot(f.shot.id)?.keyframePrompt, before.keyframePrompt);
    assert.equal(submits, 0);
    await step(); assert.equal(calls, code === "REVIEW_EVIDENCE_REQUIRED" ? 1 : 2);
    issue.nextCheckAt = "2000-01-01T00:00:00Z";
    run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(row.state), row.id);
  }
  await step(); assert.equal(calls, 3); assert.equal(submits, 1);
  assert.equal(getKeyframeImageQc(f.image.id)?.status, "passed");
  assert.equal(getKeyframeImageQc(f.image.id)?.error, null);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)?.n, 0);
});

test("新生图的 review-evidence 原任务指针不丢失，重审通过再优选，零重画", async () => {
  const f = fixture();
  run("UPDATE assets SET selected=0 WHERE id=?", f.image.id);
  const jobId = `evidence-${f.shot.id}`;
  run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at,output_json)
    VALUES(?,?,'image','image-codex-local',?,'shot',?,?,'succeeded',?,?)`, jobId, f.image.dramaId,
    toJson({ id: "image-codex-local", adapter: "codex-image-agent" }), f.shot.id,
    toJson({ prompt: f.shot.keyframePrompt, options: { keyframeSourceSignature: keyframeInputSignature(f.shot) } }), new Date().toISOString(),
    toJson({ kind: "image", assetId: f.image.id }));
  run("UPDATE episode_pipelines SET stage='generate-keyframes',active_job_id=?,state_json=? WHERE episode_id=?", jobId,
    toJson({ activeAction: "keyframe-image", activeTargetId: f.shot.id }), f.episode.id);
  let calls = 0, selects = 0;
  adapter.run = async () => ({ ok: true, output: { kind: "text", text: toJson(++calls === 1 ? {
    overall: "fail", score: 40, summary: "需复核", hardIssues: ["云层轮廓需核对"], warnings: [], feedback: "复核云层", propStates: [],
    findings: [{ ruleId: "IDENTITY", applicability: "applicable", condition: "空景", severity: "error", message: "云层轮廓需核对",
      evidence: [{ sourceId: "image:1", location: "右下", observation: "边缘轮廓" }], expected: "无人空景",
      repair: { action: "review-evidence", instruction: "复核云层" } }],
  } : { overall: "pass", score: 90, summary: "无人空景", hardIssues: [], warnings: [], feedback: "", propStates: [], findings: [] }) } });
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === `/api/jobs/${jobId}`) return Response.json({ job: { id: jobId, status: "succeeded", output: { assetId: f.image.id } } });
    if (path === `/api/shots/${f.shot.id}/assets/${f.image.id}/select`) {
      selects++; selectAsset(f.shot.id, f.image.id); return Response.json({ ok: true });
    }
    assert.fail(`不应改稿或新增生图任务：${path}`);
  };
  await step();
  const row = checkpoint(f.episode.id), issue = row.state.recoveryIssues[row.state.activeRecoveryKey];
  assert.equal(issue.code, "REVIEW_EVIDENCE_REQUIRED"); assert.equal(issue.action, "review-original");
  assert.equal(row.active_job_id, jobId); assert.equal(selects, 0);
  assert.equal(row.state.keyframeHardFailure, undefined); assert.equal(row.state.keyframeBlocks?.[f.shot.id], undefined);
  issue.nextCheckAt = "2000-01-01T00:00:00Z";
  run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?", toJson(row.state), row.id);
  await step();
  assert.equal(calls, 2); assert.equal(selects, 1); assert.equal(selectedAssets(f.shot.id, "image")?.id, f.image.id);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=?", f.shot.id)?.n, 1);
});

test("新关键帧首次失败的 replan-shot 动作直达文字重规划，零额外付费生图且保留规则证据", async () => {
  const drama = createDrama({ title: "结构化修复分派", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "蓝天" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "天空", prompt: "末格露出蓝天", keyframePrompt: "四格天空，末格露出蓝天" });
  const path = join(directory, `${shot.id}.png`);
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
  const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path, bytes: 1, sha256: shot.id });
  const jobId = `job-${shot.id}`;
  run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at,output_json)
    VALUES(?,?,'image','image-codex-local',?,'shot',?,?,'succeeded',?,?)`, jobId, drama.id,
    toJson({ id: "image-codex-local", adapter: "codex-image-agent" }), shot.id,
    toJson({ prompt: shot.keyframePrompt, options: { keyframeSourceSignature: keyframeInputSignature(shot) } }), new Date().toISOString(),
    toJson({ kind: "image", assetId: image.id }));
  startEpisodePipeline(episode.id, { executionMode: "end-to-end", autoReviewEnabled: true });
  run("UPDATE episode_pipelines SET stage='generate-keyframes',active_job_id=?,state_json=? WHERE episode_id=?", jobId,
    toJson({ activeAction: "keyframe-image", activeTargetId: shot.id }), episode.id);
  let audits = 0, patches = 0;
  adapter.run = async () => {
    audits++;
    return { ok: true, output: { kind: "text", text: toJson({ overall: "fail", score: 50, summary: "末格结果缺失",
      hardIssues: ["末格关键结果不可辨认"], warnings: [], feedback: "调整末格取景使蓝天可辨", propStates: [],
      findings: [{ ruleId: "STORY_STATE", applicability: "applicable", condition: "确认末格应露出蓝天", severity: "error",
        message: "末格关键结果不可辨认", evidence: [{ sourceId: "image:1", location: "右下 Last", observation: "蓝天仍被遮住" }],
        expected: "末格露出蓝天", repair: { action: "replan-shot", instruction: "调整末格取景使蓝天可辨" } }] }) } };
  };
  globalThis.fetch = async (url, init) => {
    const route = new URL(String(url)).pathname;
    if (route === `/api/jobs/${jobId}`) return Response.json({ job: { id: jobId, status: "succeeded", output: { assetId: image.id } } });
    if (route === `/api/shots/${shot.id}` && init?.method === "PATCH") {
      patches++; updateShot(shot.id, JSON.parse(String(init.body))); return Response.json({ shot: getShot(shot.id) });
    }
    assert.fail(`不允许重画、优选或视频提交：${route}`);
  };
  await step();
  let row = checkpoint(episode.id);
  assert.equal(audits, 1); assert.equal(patches, 1);
  assert.equal(row.status, "running"); assert.equal(row.active_job_id, null);
  assert.equal(row.state.keyframeHardFailure.consecutive, 1);
  assert.equal(row.state.keyframeHardFailure.category, "剧情状态");
  assert.equal(row.state.keyframeBlocks[shot.id].candidateAssetId, image.id);
  assert.equal(row.state.keyframeBlocks[shot.id].repairEvidence.findings[0].repair.action, "replan-shot");
  assert.equal(selectedAssets(shot.id, "image"), undefined);
  await step(); row = checkpoint(episode.id);
  assert.ok(row.active_job_id, JSON.stringify(row));
  assert.equal(row.state.keyframeRemediationJob.jobId, row.active_job_id);
  const request = JSON.parse(get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", row.active_job_id)!.input_json);
  assert.ok(request.prompt.includes(image.id)); assert.match(request.prompt, /STORY_STATE.*末格关键结果不可辨认/);
  assert.match(request.prompt, /image:1 右下 Last：蓝天仍被遮住/);
  await step(); await step();
  assert.equal(audits, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='image'", shot.id)?.n, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='text'", shot.id)?.n, 1);
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='video'", shot.id)?.n, 0);
});
