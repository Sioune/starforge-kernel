import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { after, afterEach, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "starforge-single-shot-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, all, get, run, toJson, newId } = await import("../db.ts");
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { startEpisodePipeline, getEpisodePipeline, resumeEpisodeShotPipeline, resumeEpisodePipeline,
  tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("./episode-pipeline.ts");
const { api } = await import("../api.ts");
seedProfilesIfEmpty();
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { assert.fail("单镜续跑本身不能访问供应商、平台或提交生成"); };
afterEach(() => { run("UPDATE episode_pipelines SET status='paused'"); });
after(() => { globalThis.fetch = originalFetch; db.close(); rmSync(dir, { recursive: true, force: true }); });
type Row = { id: string; run_id: string; status: string; stage: string; updated_at: string; active_job_id: string | null; state_json: string; config_json: string; error_json: string | null };

function fixture(parentStatus = "attention", childStatus = "attention", activeStatus?: string) {
  const drama = createDrama({ title: "精确单镜恢复" });
  const ep = createEpisode({ dramaId: drama.id, code: "E01", title: "不唤醒其他镜头" });
  const shots = Array.from({ length: 8 }, (_, i) => createShot({ episodeId: ep.id, code: `SH00${i + 1}`, title: "空景", prompt: "空景" }));
  const parent = startEpisodePipeline(ep.id, { autoReviewEnabled: false, executionMode: "keyframe-gated" })!;
  const stamp = "2026-10-01T00:00:00.000Z";
  run("UPDATE episode_pipelines SET status=?,stage='generate-keyframes',state_json=? WHERE id=?", parentStatus,
    toJson({ shotSchedulerVersion: 1, marker: "原父级" }), parent.id);
  getEpisodePipeline(ep.id, true); // create the normal scheduler table without ticking.
  let jobId: string | null = null;
  if (activeStatus) {
    jobId = newId("job");
    run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
      VALUES(?,?,'text','text-codex-local','{}','shot',?,'{}',?,?)`, jobId, drama.id, shots[2].id, activeStatus, stamp);
  }
  shots.forEach((shot, i) => run(`INSERT INTO episode_shot_pipelines
    (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,0.4,'原检查点',?,?,?)`, newId("spipe"), parent.id, shot.id, ep.id, parent.runId,
    i === 2 ? childStatus : ["paused", "attention", "running", "cancelled", "completed", "paused", "running", "attention"][i],
    i === 0 || i === 5 ? "keyframe-review" : "generate-keyframes", toJson(parent.config),
    toJson({ marker: shot.code, retryAttempts: { original: 2 }, keyframeRemediationAttempts: { [shot.id]: { attempts: 2 } },
      assetDiscovery: { jobId, input: { immutable: true } }, completionTarget: "keyframes" }), i === 2 ? jobId : null,
    toJson({ code: "ORIGINAL_BLOCK", message: `原错误 ${shot.code}` }), stamp, stamp));
  const child = get<Row>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", shots[2].id)!;
  const request = { runId: parent.runId, checkpointId: child.id, checkpointUpdatedAt: child.updated_at };
  return { drama, ep, parent, shots, child, request, jobId };
}
function rows(table: string) { return all<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY id`); }
function unchangedChildren(f: ReturnType<typeof fixture>) {
  return all<Record<string, unknown>>("SELECT * FROM episode_shot_pipelines WHERE parent_pipeline_id=? AND id!=? ORDER BY id", f.parent.id, f.child.id);
}
function parentRow(f: ReturnType<typeof fixture>) { return get<Row>("SELECT * FROM episode_pipelines WHERE id=?", f.parent.id)!; }

for (const quality of ["warning", "failed", "warning-inflight"]) {
  test(`运行中的镜头已有优选图：${quality}`, async () => {
    const f = fixture("running", "running"), shot = f.shots[2];
    run("UPDATE episode_shot_pipelines SET status='cancelled' WHERE parent_pipeline_id=? AND id!=?", f.parent.id, f.child.id);
    run("UPDATE episode_shot_pipelines SET state_json=?,error_json=NULL WHERE id=?", toJson({ completionTarget: "keyframes", retryAttempts: { original: 2 } }), f.child.id);
    const file = join(dir, `${f.child.id}.png`); writeFileSync(file, "fixture");
    const assetId = newId("ast"), stamp = new Date().toISOString();
    run(`INSERT INTO assets(id,drama_id,shot_id,kind,mime,path,bytes,sha256,selected,created_at)
      VALUES(?,?,?,'image','image/png',?,7,'fixture',1,?)`, assetId, f.drama.id, shot.id, file, stamp);
    run(`INSERT INTO keyframe_image_qc(asset_id,shot_id,status,created_at,updated_at) VALUES(?,?,?,?,?)`, assetId, shot.id, quality === "warning-inflight" ? "warning" : quality, stamp, stamp);
    // Failed quality must not be sent to a provider by this isolated test.
    if (quality !== "warning") {
      const jobId = newId("job");
      run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
        VALUES(?,?,'text','text-codex-local','{}','shot',?,'{}','queued',?)`, jobId, f.drama.id, shot.id, stamp);
      if (quality === "warning-inflight") run("UPDATE episode_shot_pipelines SET active_job_id=?,state_json=? WHERE id=?", jobId,
        toJson({ completionTarget: "keyframes", activeAction: "keyframe-prompt", activeTargetId: shot.id, retryAttempts: { original: 2 } }), f.child.id);
    }
    await tickEpisodePipelines("http://fixture.local");
    for (let i = 0; i < 100 && getPipelineExecutionSnapshot().lanes.some(lane => lane.active); i++) await new Promise(resolve => setTimeout(resolve, 5));
    const child = get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.child.id)!;
    if (quality === "warning") {
      assert.equal(child.stage, "keyframe-review"); assert.equal(child.status, "paused");
      assert.deepEqual(JSON.parse(child.state_json).retryAttempts, { original: 2 });
    } else assert.notEqual(child.stage, "keyframe-review");
  });
}
test("人工继续质检失败镜头开启两张真实生图的新轮次，历史次数保留，重复点击不再加轮次", () => {
  const f = fixture();
  run("UPDATE episode_shot_pipelines SET error_json=? WHERE id=?", toJson({ code: "KEYFRAME_REPAIR_REQUIRED", message: "两次文字修正后仅生图一次" }), f.child.id);
  resumeEpisodeShotPipeline(f.ep.id, f.shots[2].id, f.request);
  const read = () => JSON.parse(get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.child.id)!.state_json);
  const first = read();
  assert.equal(first.keyframeRemediationAttempts[f.shots[2].id].attempts, 2);
  assert.equal(first.keyframeRounds[f.shots[2].id][0].replanBaseline, 2);
  assert.deepEqual(first.keyframeRounds[f.shots[2].id][0].generations, []);
  resumeEpisodeShotPipeline(f.ep.id, f.shots[2].id, f.request);
  assert.deepEqual(read(), first);
});
test("原图中断和未核验付费调用的人工继续不会开启额外生图轮次", () => {
  const f = fixture("attention", "attention", "failed");
  run("UPDATE jobs SET capability='image' WHERE id=?", f.jobId);
  run("UPDATE episode_shot_pipelines SET error_json=? WHERE id=?", toJson({ code: "CODEX_IMAGE_ORIGINAL_INTERRUPTED", message: "尚无回执" }), f.child.id);
  resumeEpisodeShotPipeline(f.ep.id, f.shots[2].id, f.request);
  const state = JSON.parse(get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.child.id)!.state_json);
  assert.equal(state.keyframeRounds, undefined);
  assert.equal(get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.child.id)!.active_job_id, f.jobId);
});
async function queuedTextWaits(f: ReturnType<typeof fixture>) {
  const { createJob } = await import("../engine/runner.ts");
  for (const row of all<Row & { scope_shot_id: string }>("SELECT * FROM episode_shot_pipelines WHERE parent_pipeline_id=? AND (status='running' OR id=?)", f.parent.id, f.child.id)) {
    const queued = createJob({ capability: "text", targetType: "shot", targetId: row.scope_shot_id,
      profileId: "text-codex-local", request: { prompt: "等待原文字回执" } });
    assert.ok(queued.ok);
    run("UPDATE episode_shot_pipelines SET stage='write-keyframe-prompts',active_job_id=?,state_json=? WHERE id=?", queued.job.id,
      toJson({ activeAction: "keyframe-prompt", activeTargetId: row.scope_shot_id, completionTarget: "keyframes" }), row.id);
  }
}

for (const parentStatus of ["attention", "running"]) for (const activeStatus of [undefined, "queued", "running", "failed", "succeeded"]) {
  test(`仅恢复指定 SH003，原任务/预算与另外七镜不变：${parentStatus}/${activeStatus ?? "无任务"}`, () => {
    const f = fixture(parentStatus, "attention", activeStatus), before = unchangedChildren(f), jobs = rows("jobs"), oldParent = parentRow(f);
    const result = resumeEpisodeShotPipeline(f.ep.id, f.shots[2].id, f.request)!;
    const child = get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.child.id)!;
    assert.equal(result.status, "running"); assert.equal(result.runId, f.parent.runId);
    assert.equal(child.status, "running"); assert.equal(child.stage, f.child.stage);
    assert.equal(child.active_job_id, f.jobId); assert.equal(child.config_json, f.child.config_json);
    const state = JSON.parse(child.state_json), old = JSON.parse(f.child.state_json);
    assert.deepEqual(state.shotCheckpointResume.previousError, JSON.parse(f.child.error_json!));
    delete state.shotCheckpointResume; assert.deepEqual(state, old);
    assert.deepEqual(unchangedChildren(f), before); assert.deepEqual(rows("jobs"), jobs);
    const parentState = JSON.parse(parentRow(f).state_json);
    assert.equal(parentState.shotResumeFence.runId, f.parent.runId);
    assert.deepEqual(parentState.shotResumeFence.allowedCheckpointIds, [...before.filter(row=>row.status==="running").map(row=>row.id), child.id].sort());
    delete parentState.shotResumeFence; assert.deepEqual(parentState, JSON.parse(oldParent.state_json));
    assert.equal(parentRow(f).config_json, oldParent.config_json);
    assert.equal(result.shotCheckpoints.find(node => node.id === child.id)!.updatedAt, child.updated_at);
    const accepted = rows("episode_shot_pipelines"), acceptedParent = rows("episode_pipelines");
    resumeEpisodeShotPipeline(f.ep.id, f.shots[2].id, f.request);
    assert.deepEqual(rows("episode_shot_pipelines"), accepted); assert.deepEqual(rows("episode_pipelines"), acceptedParent);
  });
}
test("单镜续跑后真实后台多轮同步不复活其他暂停、内容隔离和完成镜；原正在运行镜仍可独立推进", async () => {
  const f = fixture(), protectedIds = unchangedChildren(f).filter(row=>row.status!=="running").map(row=>row.id);
  const before = unchangedChildren(f).filter(row=>protectedIds.includes(row.id));
  // Target and existing running siblings wait on immutable queued text receipts;
  // no external provider needs to run to exercise the actual scheduler loop.
  await queuedTextWaits(f);
  const target = get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.child.id)!;
  resumeEpisodeShotPipeline(f.ep.id, f.shots[2].id, { ...f.request, checkpointUpdatedAt: target.updated_at });
  for (let n = 0; n < 4; n++) {
    await tickEpisodePipelines("http://fixture.local");
    for (let i = 0; i < 100 && getPipelineExecutionSnapshot().lanes.some(lane=>lane.active); i++) await new Promise(resolve=>setTimeout(resolve,5));
    assert.ok(getPipelineExecutionSnapshot().lanes.every(lane=>!lane.active));
    assert.deepEqual(unchangedChildren(f).filter(row=>protectedIds.includes(row.id)), before);
  }
});
test("服务独立进程重启后仍执行持久单镜边界；新增镜头不被旁路启动", async () => {
  const f = fixture(); await queuedTextWaits(f);
  const target = get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?", f.child.id)!;
  resumeEpisodeShotPipeline(f.ep.id, f.shots[2].id, { ...f.request, checkpointUpdatedAt: target.updated_at });
  const before = unchangedChildren(f).filter(row=>row.status!=="running");
  const added = createShot({ episodeId: f.ep.id, code: "SH009", title: "后来新增，不在续跑授权内", prompt: "空景" });
  const code = `
    import assert from 'node:assert/strict';
    const {db,all,get}=await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname,"../db.ts")).href)});
    const {tickEpisodePipelines,getPipelineExecutionSnapshot}=await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname,"episode-pipeline.ts")).href)});
    globalThis.fetch=async()=>assert.fail('No provider call for queued receipts');
    for(let n=0;n<3;n++){
      await tickEpisodePipelines('http://fixture.local');
      for(let i=0;i<100&&getPipelineExecutionSnapshot().lanes.some(l=>l.active);i++)await new Promise(r=>setTimeout(r,5));
      assert(getPipelineExecutionSnapshot().lanes.every(l=>!l.active));
    }
    const protectedIds=${JSON.stringify(before.map(row=>row.id))};
    const rows=all('SELECT * FROM episode_shot_pipelines WHERE parent_pipeline_id=? ORDER BY id',${JSON.stringify(f.parent.id)});
    assert.deepEqual(JSON.parse(JSON.stringify(rows.filter(row=>protectedIds.includes(row.id)))),${JSON.stringify(before)});
    assert(!get('SELECT id FROM episode_shot_pipelines WHERE scope_shot_id=?',${JSON.stringify(added.id)}));
    db.close();console.log('Persistent scoped scheduler passed');`;
  const result = spawnSync(process.execPath,["--input-type=module","-e",code],{
    env:{...process.env,KERNEL_DATA_DIR:dir,KERNEL_BACKGROUND_AUTOMATION_ENABLED:"0",KERNEL_DISTRIBUTION_AUTOMATION_ENABLED:"0",KERNEL_JIMENG_AUTO_TAKEOVER:"0"},
    encoding:"utf8",timeout:30000});
  assert.equal(result.status,0,result.stdout+result.stderr);
  assert.match(result.stdout,/Persistent scoped scheduler passed/u);
});
test("原运行单镜边界也阻止异常被唤醒的旁镜进入供应商；队列原编号仍保留", async () => {
  const f = fixture(); resumeEpisodeShotPipeline(f.ep.id,f.shots[2].id,f.request);
  const excluded = get<Row>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?",f.shots[0].id)!;
  run("UPDATE episode_shot_pipelines SET status='running' WHERE id=?",excluded.id);
  const {jobBusinessOwnerDisposition}=await import("../engine/job-business-owner.ts");
  const owner={pipelineId:f.parent.id,runId:f.parent.runId,shotNodeId:excluded.id};
  assert.equal(jobBusinessOwnerDisposition(owner),"waiting");
  assert.equal(jobBusinessOwnerDisposition({...owner,shotNodeId:f.child.id}),"runnable");
  const before=get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?",excluded.id);
  await queuedTextWaits(f);
  // The helper changes the fixture's now-running sibling to an immutable queue;
  // real ticks must leave that exact checkpoint untouched despite its raw status.
  const parked=get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?",excluded.id)!;
  await tickEpisodePipelines("http://fixture.local");
  for(let i=0;i<100&&getPipelineExecutionSnapshot().lanes.some(l=>l.active);i++)await new Promise(r=>setTimeout(r,5));
  assert.deepEqual(get<Row>("SELECT * FROM episode_shot_pipelines WHERE id=?",excluded.id),parked);
  assert.equal(get<{status:string}>("SELECT status FROM jobs WHERE id=?",parked.active_job_id)!.status,"queued");
  assert.equal(before!.run_id,f.parent.runId);
});
test("其他被排除镜头的输入变化不能自行唤醒已隔离父级", async () => {
  const f=fixture();resumeEpisodeShotPipeline(f.ep.id,f.shots[2].id,f.request);
  run("UPDATE episode_pipelines SET status='attention' WHERE id=?",f.parent.id);
  const before=parentRow(f),siblings=unchangedChildren(f);
  await tickEpisodePipelines("http://fixture.local");
  assert.equal(parentRow(f).status,"attention");
  assert.equal(parentRow(f).state_json,before.state_json);
  assert.deepEqual(unchangedChildren(f),siblings);
});
test("旧代次边界不约束新运行，损坏的同轮范围不授予执行", async () => {
  const {shotResumeScopeAllows}=await import("../engine/shot-resume-scope.ts");
  assert.equal(shotResumeScopeAllows({shotResumeFence:{runId:"old",allowedCheckpointIds:["old-node"]}},"new","new-node"),true);
  for(const fence of [null,{}, {runId:"current"}, {runId:"current",allowedCheckpointIds:"node"}, {runId:"current",allowedCheckpointIds:["node",null]}])
    assert.equal(shotResumeScopeAllows({shotResumeFence:fence},"current","node"),false);
});
test("再次单镜续跑只加入新的目标；其他暂停范围持久保留", () => {
  const f = fixture(); resumeEpisodeShotPipeline(f.ep.id, f.shots[2].id, f.request);
  const second = get<Row>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", f.shots[1].id)!;
  resumeEpisodeShotPipeline(f.ep.id, f.shots[1].id, { runId: f.parent.runId, checkpointId: second.id, checkpointUpdatedAt: second.updated_at });
  const fence = JSON.parse(parentRow(f).state_json).shotResumeFence;
  assert.equal(fence.allowedCheckpointIds.includes(second.id), true); assert.equal(fence.allowedCheckpointIds.includes(f.child.id), true);
  assert.equal(fence.allowedCheckpointIds.includes(get<Row>("SELECT * FROM episode_shot_pipelines WHERE scope_shot_id=?", f.shots[0].id)!.id), false);
});

test("完整自动化的人工作业续跑不留下永久单镜范围，历史限制留痕且旧阻断/暂停不被修改", () => {
  const f = fixture();
  const config = { ...JSON.parse(parentRow(f).config_json), executionMode: "end-to-end", runScope: "production" };
  run("UPDATE episode_pipelines SET config_json=? WHERE id=?", toJson(config), f.parent.id);
  const before = unchangedChildren(f);
  const fence = { runId: f.parent.runId, allowedCheckpointIds: [f.child.id] };
  run("UPDATE episode_pipelines SET state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1, shotResumeFence: fence }), f.parent.id);
  resumeEpisodeShotPipeline(f.ep.id, f.shots[2].id, f.request);
  const state = JSON.parse(parentRow(f).state_json);
  assert.equal(state.shotResumeFence, undefined); assert.deepEqual(state.retiredShotResumeFence.fence, fence);
  assert.deepEqual(unchangedChildren(f), before);
});
test("明确整集续跑才解除单镜范围；被拒绝的请求不撤防护", () => {
  const f = fixture(); resumeEpisodeShotPipeline(f.ep.id, f.shots[2].id, f.request);
  const original = parentRow(f);
  assert.throws(()=>resumeEpisodePipeline(f.ep.id,{ textProfileId: "nonexistent-profile" }));
  assert.deepEqual(parentRow(f), original);
  resumeEpisodePipeline(f.ep.id);
  assert.equal(JSON.parse(parentRow(f).state_json).shotResumeFence, undefined);
});

for (const parentStatus of ["paused", "cancelled", "completed"]) test(`整集 ${parentStatus} 不由单镜入口解除`, () => {
  const f = fixture(parentStatus), before = rows("episode_shot_pipelines"), parent = parentRow(f);
  assert.throws(() => resumeEpisodeShotPipeline(f.ep.id, f.shots[2].id, f.request), { code: "SHOT_CHECKPOINT_RESUME_UNAVAILABLE" });
  assert.deepEqual(rows("episode_shot_pipelines"), before); assert.deepEqual(parentRow(f), parent);
});
for (const childStatus of ["paused", "cancelled", "completed", "running"]) test(`本镜 ${childStatus} 不冒充待处理恢复`, () => {
  const f = fixture("attention", childStatus), parent = parentRow(f);
  assert.throws(() => resumeEpisodeShotPipeline(f.ep.id, f.shots[2].id, f.request), { code: "SHOT_CHECKPOINT_RESUME_UNAVAILABLE" });
  assert.deepEqual(parentRow(f), parent);
});
for (const change of ["run", "checkpoint", "time", "foreign-shot", "keyframe-gate", "parent-assembly", "legacy-scheduler"]) {
  test(`拒绝旧/不适用入口，原检查点全部不变：${change}`, () => {
    const f = fixture(), request = { ...f.request }; let shotId = f.shots[2].id;
    if (change === "run") request.runId = "prun_other";
    if (change === "checkpoint") request.checkpointId = "spipe_other";
    if (change === "time") request.checkpointUpdatedAt = "2020-01-01T00:00:00.000Z";
    if (change === "foreign-shot") shotId = fixture().shots[2].id;
    if (change === "keyframe-gate") run("UPDATE episode_shot_pipelines SET stage='keyframe-review' WHERE id=?", f.child.id);
    if (change === "parent-assembly") run("UPDATE episode_pipelines SET stage='director-review' WHERE id=?", f.parent.id);
    if (change === "legacy-scheduler") run("UPDATE episode_pipelines SET state_json='{}' WHERE id=?", f.parent.id);
    const before = rows("episode_shot_pipelines"), parent = parentRow(f), jobs = rows("jobs");
    assert.throws(() => resumeEpisodeShotPipeline(f.ep.id, shotId, request));
    assert.deepEqual(rows("episode_shot_pipelines"), before); assert.deepEqual(parentRow(f), parent); assert.deepEqual(rows("jobs"), jobs);
  });
}
test("单镜写入失败，父级唤醒和检查点一起回滚", () => {
  const f = fixture(), parent = parentRow(f), before = rows("episode_shot_pipelines");
  db.exec(`CREATE TRIGGER fail_single_resume BEFORE UPDATE ON episode_shot_pipelines WHEN NEW.id='${f.child.id}'
    BEGIN SELECT RAISE(ABORT,'fixture write failure'); END`);
  try { assert.throws(() => resumeEpisodeShotPipeline(f.ep.id, f.shots[2].id, f.request), /fixture write failure/u); }
  finally { db.exec("DROP TRIGGER fail_single_resume"); }
  assert.deepEqual(parentRow(f), parent); assert.deepEqual(rows("episode_shot_pipelines"), before);
});
test("单镜 HTTP 入口正确记录原轮次人工介入，不创建任务且不代批", async () => {
  const f = fixture(), before = unchangedChildren(f), jobs = rows("jobs");
  const response = await api.request(`/episodes/${f.ep.id}/pipeline/shots/${f.shots[2].id}/resume`, {
    method: "POST", headers: { "content-type": "application/json" }, body: toJson(f.request),
  });
  assert.equal(response.status, 202); assert.equal((await response.json()).pipeline.runId, f.parent.runId);
  assert.deepEqual(unchangedChildren(f), before); assert.deepEqual(rows("jobs"), jobs);
  const intervention = get<{ run_id: string; outcome: string; target_type: string; target_id: string }>("SELECT * FROM automation_manual_interventions WHERE run_id=? ORDER BY created_at DESC LIMIT 1", f.parent.runId)!;
  assert.equal(intervention.outcome, "accepted"); assert.equal(intervention.run_id, f.parent.runId);
  assert.equal(intervention.target_type, "shot"); assert.equal(intervention.target_id, f.shots[2].id);
});
for (const invalid of [null, [], {}, { runId: "old" }, { runId: "r", checkpointId: "c", checkpointUpdatedAt: "t", approved: true }]) {
  test(`HTTP 拒绝缺失版本和越权特批字段：${JSON.stringify(invalid)}`, async () => {
    const f = fixture(), before = rows("episode_shot_pipelines"), parent = parentRow(f);
    const response = await api.request(`/episodes/${f.ep.id}/pipeline/shots/${f.shots[2].id}/resume`, {
      method: "POST", headers: { "content-type": "application/json" }, body: toJson(invalid),
    });
    assert.equal(response.status, 400); assert.equal((await response.json()).error.code, "SHOT_CHECKPOINT_RESUME_INVALID");
    assert.deepEqual(rows("episode_shot_pipelines"), before); assert.deepEqual(parentRow(f), parent);
  });
}
