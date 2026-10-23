import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
const dir = mkdtempSync(join(tmpdir(), "starforge-prompt-handoff-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, all, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, getShot, updateShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { api } = await import("../api.ts");
const { createPromptResultHandoff, currentPromptResult } = await import("./prompt-result-handoff.ts");
const { readResultReceipt } = await import("./result-receipts.ts");
upsertProfile({ id: "text-codex-local", label: "隔离写作", capability: "text", adapter: "codex-agent", config: {} });
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
const valid = { prompt: "无人房间的门被风吹开。", panels: ["左上", "右上", "左下", "右下"].map((position,i) => ({
  position, role: ["First", "过渡1", "过渡2", "Last"][i], description: `无人房间，门逐渐打开的第${i+1}个状态。` })) };
async function fixture(target = "keyframe") {
  const drama = createDrama({ title: "后台自动交接", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, title: "空景" });
  const shot = createShot({ episodeId: episode.id, title: "风开门", durationMs: 10000, prompt: "无人房间的门被风吹开。" });
  if (target === "video") {
    const path = join(dir, `${shot.id}.png`); writeFileSync(path, "fixture");
    const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", path, bytes: 7, mime: "image/png", sha256: shot.id });
    selectAsset(shot.id, image.id);
  }
  const q = await (await api.request(`/shots/${shot.id}/write-prompt/codex`, { method: "POST", headers: { "content-type": "application/json" },
    body: toJson({ target }) })).json() as any;
  assert.ok(q.ok, toJson(q));
  const path = `/shots/${shot.id}/write-prompt/codex/${q.job.id}`;
  return { shot, episode, jobId: q.job.id as string, path };
}
function complete(id: string, output: unknown = valid) {
  run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=? WHERE id=?", toJson({kind:"text",text:typeof output === "string" ? output : toJson(output)}), new Date().toISOString(), id);
}
function worker() {
  return createPromptResultHandoff(async (shotId, jobId) => {
    const r = await api.request(`/shots/${shotId}/write-prompt/codex/${jobId}`, { method: "POST", headers: { "x-kernel-prompt-handoff": "1" } });
    assert.equal(r.status, 200, await r.clone().text());
  });
}
test("页面不打开也完成原结果交接；重复调度及服务重启不新增任务、不覆盖草稿", async () => {
  const f = await fixture(); complete(f.jobId);
  const before = getShot(f.shot.id), jobs = all("SELECT * FROM jobs ORDER BY id");
  assert.equal((await (await api.request(f.path)).json() as any).status, "pending");
  const pump = worker(); await Promise.all([pump.tick(), pump.tick()]);
  assert.equal((await (await api.request(f.path)).json() as any).status, "succeeded");
  await worker().tick(); assert.equal(readResultReceipt(f.jobId)?.status, "succeeded");
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs); assert.deepEqual(getShot(f.shot.id), before);
  updateShot(f.shot.id,{specJson:toJson({unrelatedMetadata:true})});
  assert.equal(readResultReceipt(f.jobId),undefined);
  assert.equal((await(await api.request(f.path)).json() as any).status,"succeeded","Unrelated metadata does not undo the completed handoff");
  await createPromptResultHandoff(async()=>assert.fail("Completed result must not be processed again")).tick();
});

test("旧人工任务只接回仍在运行的原集，已完结历史不自动处理",async()=>{
  const f=await fixture();complete(f.jobId);
  const input=JSON.parse(get<{input_json:string}>("SELECT input_json FROM jobs WHERE id=?",f.jobId)!.input_json);
  delete input.options.autoResultHandoff;run("UPDATE jobs SET input_json=? WHERE id=?",toJson(input),f.jobId);
  assert.equal(currentPromptResult(f.jobId),false);
  const {startEpisodePipeline}=await import("../pipeline/episode-pipeline.ts");
  const p=startEpisodePipeline(f.episode.id)!;run("UPDATE episode_pipelines SET started_at='2020-01-01' WHERE id=?",p.id);
  assert.equal(currentPromptResult(f.jobId),true);
  run("UPDATE episode_pipelines SET status='completed' WHERE id=?",p.id);
  assert.equal(currentPromptResult(f.jobId),false);
  await worker().tick();assert.equal(readResultReceipt(f.jobId),undefined);
});
test("结果结构修正沿原请求自动交接至通过，只有一次文字修正、无媒体生成", async () => {
  const f = await fixture(); complete(f.jobId, "无效输出");
  await worker().tick();
  const receipt = readResultReceipt(f.jobId) as any; assert.equal(receipt.status, "retrying");
  complete(receipt.job.id); await worker().tick();
  assert.equal(readResultReceipt(receipt.job.id)?.status, "succeeded");
  assert.equal(get<{ n: number }>("SELECT count(*) n FROM jobs WHERE target_id=?", f.shot.id)!.n, 2);
  assert.equal(get<{ n: number }>("SELECT count(*) n FROM jobs WHERE target_id=? AND capability<>'text'", f.shot.id)!.n, 0);
});
test("新失败、取消、改稿及原owner暂停/换代均不自动重接旧成功", async () => {
  for (const mode of ["failed", "cancelled", "edited", "paused", "old-run"]) {
    const f = await fixture(); complete(f.jobId);
    if (mode === "edited") updateShot(f.shot.id, { prompt: "人工改为窗户打开" });
    else if (["failed", "cancelled"].includes(mode)) {
      const input = get<{input_json:string}>("SELECT input_json FROM jobs WHERE id=?",f.jobId)!.input_json;
      run(`INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
        VALUES(?, 'text','text-codex-local','{}','shot',?,?,?,?)`, "new_"+f.jobId, f.shot.id,input,mode,"2099-01-01");
    } else {
      const { startEpisodePipeline } = await import("../pipeline/episode-pipeline.ts");
      const p = startEpisodePipeline(f.episode.id)!;
      const input = JSON.parse(get<{input_json:string}>("SELECT input_json FROM jobs WHERE id=?",f.jobId)!.input_json);
      input.options.pipelineOwner = { pipelineId:p.id,runId:mode === "old-run" ? "old" : p.runId };
      run("UPDATE jobs SET input_json=? WHERE id=?",toJson(input),f.jobId);
      run("UPDATE episode_pipelines SET status='paused' WHERE id=?",p.id);
    }
    assert.equal(currentPromptResult(f.jobId),false,mode);
    const before = all("SELECT * FROM jobs ORDER BY id"); await worker().tick();
    assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"),before,mode);
    assert.equal(readResultReceipt(f.jobId),undefined,mode);
    assert.equal((await (await api.request(f.path)).json() as any).status,"stale",mode);
  }
});
test("视频写作完成自动排队原候选审核；审核子任务不被误认为新写作而截断交接", async () => {
  const f = await fixture("video");
  complete(f.jobId, { prompt: "【0-3秒｜起始】无人房间，门关闭。\n【3-7秒｜推进】风推动门逐渐打开。\n【7-10秒｜结果】门完全打开，房间无人，无对白。" });
  await worker().tick();
  const child = get<{ id:string }>(`SELECT id FROM jobs WHERE target_id=? AND json_extract(input_json,'$.options.videoPromptAuditParentJobId')=?`, f.shot.id,f.jobId);
  assert.ok(child); assert.equal(currentPromptResult(f.jobId),true);
  await worker().tick();
  assert.equal(get<{n:number}>("SELECT count(*) n FROM jobs WHERE target_id=?",f.shot.id)!.n,2);
  assert.equal(get<{n:number}>("SELECT count(*) n FROM jobs WHERE target_id=? AND capability<>'text'",f.shot.id)!.n,0);
  complete(child.id, { status: "pass", score: 95, issues: [], feedback: "", warnings: [], findings: [] });
  await worker().tick();
  assert.equal((await (await api.request(f.path)).json() as any).status,"succeeded");
  await worker().tick(); // Audit persistence changed the writer receipt version.
  assert.equal(readResultReceipt(f.jobId)?.status,"succeeded");
  assert.equal(get<{n:number}>("SELECT count(*) n FROM jobs WHERE target_id=?",f.shot.id)!.n,2);
});

test("已完成的驳回审计只读接回有效正文；修改后的旧审计归档，不再要求手动交接",async()=>{
  const f=await fixture();complete(f.jobId);
  const {parseShotPromptOutput}=await import("../shots/prompt-writer.ts");
  const {createHash}=await import("node:crypto");
  const parsed=parseShotPromptOutput(f.shot.id,"keyframe",toJson(valid));assert.ok(parsed.ok);if(!parsed.ok)return;
  const input=JSON.parse(get<{input_json:string}>("SELECT input_json FROM jobs WHERE id=?",f.jobId)!.input_json);
  input.options.remediationCycleId="rem_"+f.jobId;
  run("UPDATE jobs SET input_json=? WHERE id=?",toJson(input),f.jobId);
  const at=new Date().toISOString();
  run(`INSERT INTO prompt_remediation_cycles(id,shot_id,trigger_asset_id,trigger_media_kind,target,status,rejection_ids_json,rejection_snapshot_json,job_id,profile_id,audit_json,created_at,updated_at)
    VALUES(?,?,'fixture','image','keyframe','ready','[]','[]',?,'text-codex-local',?,?,?)`,input.options.remediationCycleId,f.shot.id,f.jobId,
    toJson({covered:true,promptSha256:createHash('sha256').update(parsed.result.prompt).digest('hex'),checkedAt:at}),at,at);
  const before=all("SELECT * FROM jobs ORDER BY id");
  assert.equal((await(await api.request(f.path)).json() as any).status,"succeeded");
  run("UPDATE shots SET prompt='确认剧情已改变',updated_at='2099-01-01' WHERE id=?",f.shot.id);
  assert.equal((await(await api.request(f.path)).json() as any).status,"stale");
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"),before);
});

test("历史分批扫描期间新结果仍在下一轮交接；分页无遗漏", async () => {
  // Reuse one real request for distinct isolated shots; all candidates remain
  // text-only. More than one page is required to catch cursor starvation.
  const entries = [];
  for (let i=0;i<52;i++) { const f=await fixture(); complete(f.jobId); entries.push(f); }
  const pump=worker(); await pump.tick();
  const fresh=await fixture();
  run("UPDATE jobs SET created_at='2020-01-01' WHERE id=?",fresh.jobId);
  complete(fresh.jobId); // An old request can finish after many newer requests.
  await pump.tick(); assert.equal(readResultReceipt(fresh.jobId)?.status,"succeeded");
  for(let i=0;i<6;i++)await pump.tick();
  for (const f of entries) assert.equal(readResultReceipt(f.jobId)?.status,"succeeded");
});

test("专用索引只包含明确交接任务，大量旧记录不会进入后台扫描",async()=>{
  const {PROMPT_HANDOFF_PREDICATE}=await import("../performance/prompt-handoff-index.ts");
  const before=get<{n:number}>(`SELECT count(*) n FROM jobs WHERE ${PROMPT_HANDOFF_PREDICATE}`)!.n;
  db.exec('BEGIN');
  try {
    for(let i=0;i<1500;i++)run(`INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
      VALUES(?,'text','text-codex-local','{}','shot','archival-target',?,'succeeded','2020-01-01')`,"historical_"+i,toJson({options:{promptTarget:"keyframe"}}));
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
  const sql=`SELECT id FROM jobs INDEXED BY idx_jobs_auto_prompt_handoff WHERE ${PROMPT_HANDOFF_PREDICATE}
    ORDER BY COALESCE(finished_at,created_at) DESC,id DESC LIMIT 10`;
  const plan=toJson(db.prepare('EXPLAIN QUERY PLAN '+sql).all());
  assert.match(plan,/idx_jobs_auto_prompt_handoff/);assert.doesNotMatch(plan,/TEMP B-TREE/);
  assert.equal(get<{n:number}>(`SELECT count(*) n FROM jobs WHERE ${PROMPT_HANDOFF_PREDICATE}`)!.n,before);
});
