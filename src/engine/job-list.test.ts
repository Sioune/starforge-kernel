import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const testDir = mkdtempSync(join(tmpdir(),'starforge-job-list-'));
process.env.KERNEL_DATA_DIR = testDir;
process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED = '0';
let mkdirCalls = 0, measure = false;
const originalMkdir = fs.mkdirSync;
fs.mkdirSync = ((...args: Parameters<typeof fs.mkdirSync>) => {
  if (measure) mkdirCalls++;
  return originalMkdir(...args);
}) as typeof fs.mkdirSync;
syncBuiltinESMExports();
const { db } = await import('../db.ts');
const { listJobs, getJob } = await import('./runner.ts');
const { jobListQuery } = await import('./job-list.ts');
const { createDrama, createEpisode, createShot, updateDrama, updateShot } = await import('../domain.ts');
const { api } = await import('../api.ts');
after(() => { fs.mkdirSync = originalMkdir; syncBuiltinESMExports(); db.close(); rmSync(testDir,{recursive:true,force:true}); });

const drama = createDrama({title:'试点项目'});
const other = createDrama({title:'隔离项目'});
const episode = createEpisode({dramaId:drama.id,title:'旧集标题',code:'EP01',ord:1});
const shot = createShot({episodeId:episode.id,title:'测试镜头',code:'SH001',ord:1});
function insertJob(id: string, options: Record<string, unknown> = {}, fields: Record<string,unknown> = {}) {
  const row = { dramaId:drama.id,targetType:'shot',targetId:shot.id,status:'succeeded',priority:0,
    createdAt:'2026-01-01T00:00:00.000Z',finishedAt:'2026-01-02T00:00:00.000Z',profile:'codex-agent',capability:'text',
    input:JSON.stringify({prompt:'private prompt '.repeat(3000),referenceImages:['private/path'],options}),
    output:JSON.stringify({kind:'text',text:'original complete output '.repeat(3000),raw:{secret:'do not send in polling'},assetId:'ast_demo'}), ...fields };
  db.prepare(`INSERT INTO jobs (id,drama_id,target_type,target_id,status,priority,created_at,finished_at,profile_id,
    capability,profile_snapshot_json,input_json,output_json) VALUES (?,?,?,?,?,?,?,?,'profile-pilot',?,?,?,?)`).run(
    id,row.dramaId,row.targetType,row.targetId,row.status,row.priority,row.createdAt,row.finishedAt,row.capability,
    JSON.stringify({adapter:row.profile,capability:row.capability,label:'历史供应商',config:{secret:'private provider secret'}}),row.input,row.output);
}

test('summary preserves navigation, lane/review/retry/status metadata, but detail retains full output', async () => {
  insertJob('job_prompt',{taskRole:'video-prompt-writing',promptTarget:'video'});
  const full = getJob('job_prompt')!;
  const summary = listJobs(20,shot.id,'all',drama.id,'summary').find(job=>job.id===full.id)!;
  for (const key of Object.keys(full) as Array<keyof typeof full>) {
    if (key !== 'output') assert.deepEqual(summary[key],full[key],key);
  }
  assert.equal(summary.workerLane,'codex-video-prompt');
  assert.equal(summary.reviewKind,'video-prompt');
  assert.equal((summary.output as {assetId?:string})?.assetId,'ast_demo');
  assert.equal(summary.output?.text,undefined);
  assert.equal(summary.output?.raw,undefined);
  assert.ok(full.output!.text!.length>50_000);
  const detail = await (await api.request('/jobs/job_prompt')).json();
  assert.equal(detail.job.output.text,full.output!.text);
  const response = await api.request(`/jobs?scope=completed&dramaId=${drama.id}&view=summary`);
  const text = await response.text();
  assert.doesNotMatch(text,/private prompt|private provider secret|original complete output|do not send/);
});

test('missing mountingAttempt remains undefined, DeepSeek and Codex classification agree with full detail', () => {
  insertJob('job_episode',{}, {targetType:'episode',targetId:episode.id});
  insertJob('job_deepseek',{promptTarget:'video'},{profile:'deepseek-chat'});
  insertJob('job_resplit',{resplit:{enabled:true}},{targetType:'episode',targetId:episode.id});
  insertJob('job_mount',{mountingAttempt:0},{targetType:'episode',targetId:episode.id});
  for (const id of ['job_episode','job_deepseek','job_resplit','job_mount']) {
    const full=getJob(id)!, summary=listJobs(100,undefined,'all',drama.id,'summary').find(row=>row.id===id)!;
    assert.equal(summary.reviewKind,full.reviewKind,id);
    assert.equal(summary.workerLane,full.workerLane,id);
  }
  assert.equal(getJob('job_episode')!.reviewKind,null);
});

test('completed list sorts by finish time, preserves old long-running jobs, and excludes active/other projects', () => {
  insertJob('job_old_just_finished',{}, {createdAt:'2025-01-01',finishedAt:'2030-01-01'});
  insertJob('job_other',{}, {dramaId:other.id,createdAt:'2040-01-01',finishedAt:'2041-01-01'});
  insertJob('job_running',{}, {status:'running',createdAt:'2040-01-01',finishedAt:null});
  insertJob('job_pinned',{}, {status:'queued',priority:10,createdAt:'2020-01-01',finishedAt:null});
  assert.equal(listJobs(1,undefined,'completed',drama.id,'summary')[0].id,'job_old_just_finished');
  assert.equal(listJobs(10,undefined,'active',drama.id,'summary')[0].id,'job_pinned');
  assert.ok(!listJobs(100,undefined,'completed',drama.id,'summary').some(job=>['job_running','job_other','job_pinned'].includes(job.id)));
});

test('legacy parent inference matches existing semantics and batch labels never write directories', () => {
  insertJob('job_parent',{promptTarget:'video',promptAttempt:0},{createdAt:'2026-05-01'});
  insertJob('job_child',{promptTarget:'video',promptAttempt:1},{createdAt:'2026-05-02'});
  insertJob('job_explicit',{promptTarget:'video',promptAttempt:2,retryOfJobId:'job_parent'},{createdAt:'2026-05-03'});
  assert.equal(getJob('job_child')!.retryOfJobId,'job_parent');
  for (let i=0;i<200;i++) insertJob(`job_scale_${i}`,{}, {createdAt:`2026-04-${String(i%28+1).padStart(2,'0')}`,output:null});
  let queries=0;
  const prepare=db.prepare.bind(db);
  db.prepare=((sql:string) => {
    queries++;
    return prepare(sql);
  }) as typeof db.prepare;
  mkdirCalls=0; measure=true;
  let jobs;
  try { jobs=listJobs(300,undefined,'all',drama.id,'summary'); }
  finally { measure=false; db.prepare=prepare; }
  assert.equal(jobs.find(job=>job.id==='job_child')!.retryOfJobId,'job_parent');
  assert.equal(jobs.find(job=>job.id==='job_explicit')!.retryOfJobId,'job_parent');
  assert.equal(mkdirCalls,0);
  assert.ok(queries<=6,`Unexpected N+1 queries: ${queries}`);
});

test('labels reflect renames immediately; stale or malformed legacy metadata cannot crash the list', () => {
  updateDrama(drama.id,{title:'新项目名称'}); updateShot(shot.id,{title:'新镜头标题'});
  insertJob('job_bad_json',{}, {input:'not-json',output:'not-json'});
  insertJob('job_orphan',{}, {targetId:'sht_deleted'});
  const rows=listJobs(500,undefined,'all',drama.id,'summary');
  assert.equal(rows.find(row=>row.id==='job_orphan')!.targetLabel,null);
  assert.match(rows.find(row=>row.id==='job_prompt')!.targetLabel!,/新项目名称.*新镜头标题/);
  assert.equal(rows.find(row=>row.id==='job_bad_json')!.output,null);
  assert.equal(rows.find(row=>row.id==='job_prompt')!.dramaTitle,'新项目名称');
});

test('history/completed indexes avoid temporary sorting, including a project-scoped completion query', () => {
  for (const scope of ['all','completed'] as const) for (const dramaId of [undefined,drama.id]) {
    const query=jobListQuery({limit:100,scope,dramaId,summary:true});
    const plan=db.prepare('EXPLAIN QUERY PLAN '+query.sql).all(...query.params).map(row=>String(row.detail)).join('\n');
    assert.doesNotMatch(plan,/TEMP B-TREE/,plan);
    assert.match(plan,/idx_jobs_(?:drama_)?(?:completed_)?recent/,plan);
  }
});

test('limit is bounded and full list remains compatible for callers needing model output', async () => {
  assert.equal(listJobs(-5).length,1);
  const response=await api.request(`/jobs?limit=1&targetId=${shot.id}`);
  const body=await response.json();
  assert.equal(body.view,'full');
  assert.equal(body.jobs.length,1);
  const unknown=await api.request('/jobs?dramaId=dra_missing&view=summary');
  assert.equal(unknown.status,404);
});

test('完成历史游标穿过同时间记录，不漏不重复、不跨项目且不受新完成任务插入影响', async () => {
  const history = createDrama({title:'历史分页项目'});
  for (let i=0;i<235;i++) insertJob(`job_history_${String(i).padStart(3,'0')}`,{},
    {dramaId:history.id,finishedAt:'2026-09-29T00:00:00.000Z'});
  const read = async (cursor?: string, dramaId=history.id) => api.request(`/jobs?view=summary&scope=completed&paged=true&limit=100&dramaId=${dramaId}${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`);
  const first = await (await read()).json();
  assert.equal(first.jobs.length,100); assert.ok(first.nextCursor);
  insertJob('job_history_new',{}, {dramaId:history.id,finishedAt:'2026-10-01T00:00:00.000Z'});
  const second = await (await read(first.nextCursor)).json();
  const third = await (await read(second.nextCursor)).json();
  const rows = [...first.jobs,...second.jobs,...third.jobs];
  assert.equal(rows.length,235); assert.equal(new Set(rows.map(row=>row.id)).size,235);
  assert.equal(third.jobs.length,35); assert.equal(third.nextCursor,null);
  assert.ok(rows.every(row=>row.dramaId===history.id && !row.output?.text));
  assert.equal((await read(first.nextCursor,other.id)).status,400);
  assert.equal((await read('invalid')).status,400);
  assert.equal((await api.request('/jobs?view=summary&scope=active&paged=true')).status,400);
  const query=jobListQuery({limit:100,scope:'completed',summary:true,dramaId:history.id,
    before:{time:'2026-09-29T00:00:00.000Z',id:'job_history_134'}});
  const plan=db.prepare('EXPLAIN QUERY PLAN '+query.sql).all(...query.params).map(row=>row.detail).join('\n');
  assert.doesNotMatch(plan,/TEMP B-TREE/);
});
