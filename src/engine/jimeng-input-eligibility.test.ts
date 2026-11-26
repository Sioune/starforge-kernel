import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'starforge-video-superseded-'));
process.env.KERNEL_DATA_DIR = dir;
process.env.KERNEL_JIMENG_AUTO_TAKEOVER = '1';
const { db, run, get } = await import('../db.ts');
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import('../domain.ts');
const { api } = await import('../api.ts');
const { startEpisodePipeline, tickEpisodePipelines } = await import('../pipeline/episode-pipeline.ts');
await tickEpisodePipelines('http://127.0.0.1:1'); // Initialize scheduler schema while the queue is empty.
const { jimengPreparationIssue } = await import('./jimeng-input-eligibility.ts');
const { jimengTakeoverAction } = await import('../providers/takeover-owner.ts');
const browser = await import('../providers/adapters/jimeng-browser.ts');
const { reconcileSupersededJimengJob } = await import('./runner.ts');

after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
const profile = { id:'video-jimeng-browser', label:'隔离', capability:'video' as const, adapter:'jimeng-browser',
  enabled:true,priority:1,config:{model:'Seedance 2.5 (样片模式)'},transfer:{dataClasses:['prompt' as const],payloadShape:'multipart' as const},features:{} };
async function fixture(title: string) {
  run("UPDATE episode_pipelines SET status='paused' WHERE status='running'");
  const d = createDrama({ title });
  const e = createEpisode({ dramaId:d.id, code:'E13', title, sourceScript:'旧证据交给侍卫。' });
  const s = createShot({ episodeId:e.id, code:'SH008',title:'交出旧证',durationMs:15000 });
  const p = startEpisodePipeline(e.id, {executionMode:'end-to-end'})!;
  // A real parent/run and independent child checkpoint, no provider invocation.
  const node = 'node_' + s.id;
  run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,
    config_json,state_json,active_job_id,progress,message,created_at,updated_at)
    VALUES(?,?,?,?,?,'running','generate-videos','{}','{}',NULL,0,'',?,?)`,node,p.id,s.id,e.id,p.runId,new Date().toISOString(),new Date().toISOString());
  const owner = { pipelineId:p.id, runId:p.runId, shotNodeId:node };
  async function request(id: string) {
    const req = {prompt:'已审核视频提示词',referenceImages:[],options:{pipelineOwner:owner}};
    run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,remote_task_id,created_at)
      VALUES(?,?,'video',?,?,'shot',?,?,'running',?,?)`,id,d.id,profile.id,JSON.stringify(profile),s.id,JSON.stringify(req),id,new Date().toISOString());
    await browser.jimengBrowserAdapter.submit!({profile,jobId:id,dataDir:dir,fetch,signal:new AbortController().signal,log:()=>{}},req);
    run("UPDATE episode_shot_pipelines SET active_job_id=? WHERE id=?",id,node);
    browser.assignJimengWorkerSlot(id,'A');
    return browser.getJimengBrowserTask(id)!;
  }
  return {d,e,s,p,node,request};
}
function intent(t: ReturnType<typeof browser.getJimengBrowserTask>) {
  return {version:1 as const,jobId:t!.id,nonce:'a1b2c3d4-e5f6-1234-5678-abcdef123456',promptSha256:t!.promptSha256,
    referenceSha256s:[],baselineRecordKeys:[],startedAt:new Date().toISOString(),pageUrl:'https://jimeng.jianying.com/ai-tool/generate'};
}
test('新请求占有正在运行的子节点时，旧请求不能复活、排队或保存付费意图；计数和输入保留',async()=>{
  const f = await fixture('旧请求复活实况');
  const old = await f.request('job_old_input');
  browser.updateJimengBrowserTask(old.id,{state:'blocked_interference',error:'旧上传故障'});
  const fresh = await f.request('job_current_input');
  run("UPDATE episode_shot_pipelines SET active_job_id=? WHERE id=?",old.id,f.node);
  assert.match(jimengPreparationIssue(fresh.id)!,/CHECKPOINT_CHANGED/);
  assert.equal(browser.suspendObsoleteJimengPreparation(fresh.id),false,'new input waits for checkpoint adoption instead of getting permanently parked');
  run("UPDATE episode_shot_pipelines SET active_job_id=? WHERE id=?",fresh.id,f.node);
  assert.match(jimengPreparationIssue(old.id)!,/INPUT_SUPERSEDED/);
  assert.equal(jimengTakeoverAction(old),null);
  assert.equal(browser.claimJimengBrowserTask(old.id,'old',300,'A').ok,false);
  assert.throws(()=>browser.updateJimengBrowserTask(old.id,{submissionAttempt:intent(old)}),/INPUT_SUPERSEDED/);
  assert.equal(browser.suspendObsoleteJimengPreparation(old.id),true);
  const parked = browser.getJimengBrowserTask(old.id)!;
  assert.equal(parked.state,'awaiting_manual');
  assert.equal(parked.automation.stageAttempt,old.automation.stageAttempt);
  assert.equal(parked.promptSha256,old.promptSha256);
  assert.equal(parked.submissionAttempt,undefined);
  assert.equal(jimengTakeoverAction(fresh),'prepare');
  const currentClaim=browser.claimJimengBrowserTask(fresh.id,'current',300,'A');
  assert.equal(currentClaim.ok,true,'obsolete FIFO head cannot obstruct current request');
  if(currentClaim.ok)browser.releaseJimengBrowserTask(fresh.id,currentClaim.leaseToken);
});
test('同一请求在关键帧阶段或失去当前任务指针后也不能提交；暂停和旧运行批次不绕过',async()=>{
  const f = await fixture('检查点约束');const t = await f.request('job_checkpoint');
  assert.equal(jimengPreparationIssue(t.id),null);
  run("UPDATE episode_shot_pipelines SET stage='generate-keyframes' WHERE id=?",f.node);
  assert.match(jimengPreparationIssue(t.id)!,/CHECKPOINT_CHANGED/);
  run("UPDATE episode_shot_pipelines SET stage='generate-videos',active_job_id='a-different-job' WHERE id=?",f.node);
  assert.match(jimengPreparationIssue(t.id)!,/CHECKPOINT_CHANGED/);
  run("UPDATE episode_shot_pipelines SET active_job_id=? WHERE id=?",t.id,f.node);
  run("UPDATE episode_pipelines SET status='paused' WHERE id=?",f.p.id);
  assert.match(jimengPreparationIssue(t.id,'repair')!,/OWNER_CHANGED/);
  run("UPDATE episode_pipelines SET status='running',run_id='new-run' WHERE id=?",f.p.id);
  assert.match(jimengPreparationIssue(t.id)!,/OWNER_CHANGED/);
});
test('当前参考改变或质检驳回会阻止旧输入；不会把兄弟候选的失败套到当前优选',async()=>{
  const f=await fixture('参考与质检');const t=await f.request('job_keyframe_guard');
  const a=createShotAsset({dramaId:f.d.id,shotId:f.s.id,kind:'image',mime:'image/png',path:join(dir,'current.png'),bytes:1,sha256:'a'.repeat(64)});
  selectAsset(f.s.id,a.id);
  run('UPDATE jobs SET input_json=? WHERE id=?',JSON.stringify({prompt:t.prompt,referenceImages:[{role:'keyframe',path:a.path}]}),t.id);
  assert.equal(jimengPreparationIssue(t.id),null);
  run("INSERT INTO keyframe_image_qc(asset_id,shot_id,status,created_at,updated_at) VALUES(?,?,'failed',?,?)",a.id,f.s.id,new Date().toISOString(),new Date().toISOString());
  assert.match(jimengPreparationIssue(t.id)!,/KEYFRAME_NOT_READY/);
  assert.equal(browser.suspendObsoleteJimengPreparation(t.id),false,'a quality decision does not retire unchanged input');
  run("UPDATE keyframe_image_qc SET status='running' WHERE asset_id=?",a.id);
  assert.match(jimengPreparationIssue(t.id)!,/KEYFRAME_WAITING/);
  assert.equal(jimengTakeoverAction(t),null);
  assert.equal(browser.suspendObsoleteJimengPreparation(t.id),false,'pending QA is not an irreversible manual stop');
  assert.equal(browser.getJimengBrowserTask(t.id)?.state,'awaiting_browser');
  run("UPDATE keyframe_image_qc SET status='passed',report_json=? WHERE asset_id=?",JSON.stringify({version:'keyframe-image-qc-v2',overall:'pass',summary:'通过',hardIssues:[],warnings:[],score:90}),a.id);
  assert.equal(jimengPreparationIssue(t.id),null);
  assert.equal(jimengTakeoverAction(t),'prepare','same request becomes runnable on QA completion');
  const b=createShotAsset({dramaId:f.d.id,shotId:f.s.id,kind:'image',mime:'image/png',path:join(dir,'replacement.png'),bytes:1,sha256:'b'.repeat(64)});
  run("INSERT INTO keyframe_image_qc(asset_id,shot_id,status,created_at,updated_at) VALUES(?,?,'failed',?,?)",b.id,f.s.id,new Date().toISOString(),new Date().toISOString());
  assert.equal(jimengPreparationIssue(t.id),null,'failed sibling cannot invalidate the current passed selection');
  selectAsset(f.s.id,b.id);
  assert.match(jimengPreparationIssue(t.id)!,/INPUT_CHANGED/);
});
test('领取后新增请求仍会被付费意图与点击前检查拦住；已付原件继续仅回收',async()=>{
  const f=await fixture('付费边界');const t=await f.request('job_intent_fence');
  const claim=browser.claimJimengBrowserTask(t.id,'isolated',300,'A');assert.ok(claim.ok,claim.ok?'':claim.reason);if(!claim.ok)return;
  const receipt=intent(t);
  browser.updateJimengBrowserTask(t.id,{state:'awaiting_confirmation',submissionAttempt:receipt});
  const preflight=()=>api.request(`/browser-automation/jimeng/tasks/${t.id}/submission-preflight`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({leaseToken:claim.leaseToken,nonce:receipt.nonce})});
  assert.equal((await preflight()).status,200);
  await f.request('job_intent_successor');
  assert.equal((await preflight()).status,409,'no click after a successor arrives');
  run("UPDATE episode_pipelines SET status='completed' WHERE id=?",f.p.id);
  run("UPDATE episode_shot_pipelines SET status='completed',active_job_id=NULL WHERE id=?",f.node);
  const paid=browser.updateJimengBrowserTask(t.id,{state:'awaiting_collection',submittedAt:new Date().toISOString()})!;
  browser.releaseJimengBrowserTask(t.id,claim.leaseToken);
  assert.equal(jimengTakeoverAction(paid),'collect','paid original independent of business owner completion');
  assert.equal(browser.suspendObsoleteJimengPreparation(t.id),false);
  assert.equal(browser.claimJimengBrowserTask(t.id,'archive-only',300,'A').ok,true);
  assert.equal(browser.getJimengBrowserTask(t.id)?.submissionAttempt?.nonce,receipt.nonce);
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM jobs WHERE target_id=?",f.s.id)?.n,2,'no regenerated Job');
  assert.equal(jimengTakeoverAction({...paid,state:'paused'}),null);
  assert.equal(jimengTakeoverAction({...paid,state:'cancelled'}),null);
});

test('仅在同镜头较新结果已成功优选且文件完整时收尾无提交的旧请求',async()=>{
  const f=await fixture('旧请求收尾');
  const old=await f.request('job_obsolete_reconcile');
  const next=await f.request('job_successor_reconcile');
  assert.equal(browser.suspendObsoleteJimengPreparation(old.id),true);
  assert.equal(reconcileSupersededJimengJob(old.id),false,'running successor is insufficient');
  const path=join(dir,'successor-video.mp4'); writeFileSync(path,'video');
  const asset=createShotAsset({dramaId:f.d.id,shotId:f.s.id,kind:'video',mime:'video/mp4',path,bytes:5,sha256:'a'.repeat(64)});
  run('UPDATE assets SET job_id=? WHERE id=?',next.id,asset.id);
  run("UPDATE jobs SET status='succeeded' WHERE id=?",next.id);
  assert.equal(reconcileSupersededJimengJob(old.id),false,'unselected result is insufficient');
  selectAsset(f.s.id,asset.id);
  writeFileSync(path,'bad');
  assert.equal(reconcileSupersededJimengJob(old.id),false,'wrong file size is insufficient');
  writeFileSync(path,'video');
  assert.equal(reconcileSupersededJimengJob(old.id),true);
  assert.equal(get<{status:string}>('SELECT status FROM jobs WHERE id=?',old.id)?.status,'cancelled');
  assert.equal(browser.getJimengBrowserTask(old.id)?.state,'cancelled');
  assert.match(browser.getJimengBrowserTask(old.id)?.cancelReason ?? '',/已被同镜头/);
  assert.equal(get<{status:string}>('SELECT status FROM jobs WHERE id=?',next.id)?.status,'succeeded');
  assert.equal(get<{selected:number}>('SELECT selected FROM assets WHERE id=?',asset.id)?.selected,1);
  assert.equal(reconcileSupersededJimengJob(old.id),false,'terminal job is idempotent');
});

test('疑似提交或遗留结果不得自动收尾；中断后可恢复原收尾',async()=>{
  const f=await fixture('收尾保护');
  const old=await f.request('job_reconcile_guard'); const next=await f.request('job_reconcile_guard_next');
  browser.suspendObsoleteJimengPreparation(old.id);
  const path=join(dir,'guard-video.mp4'); writeFileSync(path,'video');
  const asset=createShotAsset({dramaId:f.d.id,shotId:f.s.id,kind:'video',mime:'video/mp4',path,bytes:5,sha256:'b'.repeat(64)});
  run('UPDATE assets SET job_id=?,selected=1 WHERE id=?',next.id,asset.id);
  run("UPDATE jobs SET status='succeeded' WHERE id=?",next.id);
  const resultDir=join(old.dataDir ?? join(dir,'assets'),'jimeng-browser','results',old.id);
  mkdirSync(resultDir,{recursive:true});
  assert.equal(reconcileSupersededJimengJob(old.id),false,'unidentified result directory requires review');
  rmSync(resultDir,{recursive:true});
  browser.updateJimengBrowserTask(old.id,{remoteUrl:'https://example.invalid/possible-receipt'});
  assert.equal(reconcileSupersededJimengJob(old.id),false,'remote evidence must be preserved');
  browser.updateJimengBrowserTask(old.id,{remoteUrl:''});
  const taskPath=join(dir,'assets','jimeng-browser','tasks',old.id+'.json');
  const stored=JSON.parse(readFileSync(taskPath,'utf8'));
  stored.automation.conversationLocator={version:1,jobId:old.id,submissionNonce:'unknown',name:'possible paid task',observedAt:new Date().toISOString()};
  writeFileSync(taskPath,JSON.stringify(stored));
  assert.equal(reconcileSupersededJimengJob(old.id),false,'conversation receipt cannot be discarded');
  delete stored.automation.conversationLocator;
  stored.automation.preparationResumes=[{at:new Date().toISOString(),previousError:'unknown',previousAttempts:1}];
  writeFileSync(taskPath,JSON.stringify(stored));
  assert.equal(reconcileSupersededJimengJob(old.id),false,'previous preparation history requires review');
  delete stored.automation.preparationResumes; writeFileSync(taskPath,JSON.stringify(stored));
  const reason='旧视频请求已被同镜头已优选的较新结果替代，原请求未提交';
  assert.equal(browser.cancelJimengBrowserTask(old.id,reason).ok,true);
  assert.equal(reconcileSupersededJimengJob(old.id),true,'completes after interruption between package and job');
});
