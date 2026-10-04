import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after,test} from 'node:test';
const directory=mkdtempSync(join(tmpdir(),'starforge-takeover-cooldown-'));
process.env.KERNEL_DATA_DIR=directory;
process.env.KERNEL_JIMENG_AUTO_TAKEOVER='1';
const {db}=await import('../db.ts');
const api=await import('./adapters/jimeng-browser.ts');
const {reserveJimengTakeover,finishJimengTakeover,isJimengTakeoverTaskCoolingDown}=await import('./takeover-owner.ts');
const {createJimengTakeoverPump}=await import('./takeover-pump.ts');
after(()=>{db.close();rmSync(directory,{recursive:true,force:true});});
const workers=[{slot:'A' as const,cdpPort:9322,profileDir:'private-test-a'},
 {slot:'B' as const,cdpPort:9323,profileDir:'private-test-b'}];
let sequence=0;
async function task(slot?:'A'|'B'){
 const id=`job_cooldown_${++sequence}`;
 const result=await api.jimengBrowserAdapter.submit!({profile:{id:'test-browser',label:'隔离包',capability:'video',adapter:'jimeng-browser',enabled:true,priority:1,
  config:{model:'Seedance 2.5 (样片模式)'},transfer:{dataClasses:['prompt'],payloadShape:'multipart'},features:{}},jobId:id,dataDir:directory,
  fetch:async()=>{throw new Error('No platform requests');},signal:new AbortController().signal,log:()=>{}},
  {prompt:'隔离双通道任务',referenceImages:[],options:{browserModel:'Seedance 2.5 (样片模式)',aspectRatio:'3:4',durationSeconds:10}});
 assert.ok(result.ok);if(slot)assert.ok(api.assignJimengWorkerSlot(id,slot));return api.getJimengBrowserTask(id)!;
}
function pump(tasks:ReturnType<typeof api.getJimengBrowserTask>[],start:Parameters<typeof createJimengTakeoverPump>[0]['start']){
 return createJimengTakeoverPump({workers,list:()=>tasks.map(t=>api.getJimengBrowserTask(t!.id)!),get:api.getJimengBrowserTask,
  assign:api.assignJimengWorkerSlot,start,onError:e=>{throw e;}});
}
test('冷却中的A原回收让出空闲页：A/B实际claim均能执行，冷却到期仍接回同一原任务',async()=>{
 const old=await task('A');
 api.updateJimengBrowserTask(old.id,{state:'awaiting_collection',submittedAt:new Date().toISOString(),automationCheckpoint:'submitted'});
 const current=api.getJimengBrowserTask(old.id)!;
 const reserved=await reserveJimengTakeover(current,workers[0]!,{ownerIdentity:{pid:process.pid,birth:'isolated-owner'}});
 assert.ok(reserved.ok);
 assert.ok(finishJimengTakeover(reserved.reservation,{exitCode:1,error:'原回收暂未找到结果'}));
 assert.ok(isJimengTakeoverTaskCoolingDown(old.id));
 const frozen=JSON.stringify(api.getJimengBrowserTask(old.id));
 const freshA=await task('A'),freshB=await task('B'),unassigned=await task();
 const started:string[]=[];
 const p=pump([old,freshA,freshB,unassigned],async(t,w)=>{
  const claim=api.claimJimengBrowserTask(t.id,'isolated',60,w.slot);
  assert.ok(claim.ok,JSON.stringify(claim));started.push(`${w.slot}:${t.id}`);
  api.releaseJimengBrowserTask(t.id,claim.leaseToken);api.updateJimengBrowserTask(t.id,{state:'completed'});
 });
 p.pump();await p.drain();
 assert.deepEqual(started,[`A:${freshA.id}`,`B:${freshB.id}`]);
 p.pump();await p.drain();
 assert.equal(started.at(-1),`A:${unassigned.id}`);
 assert.equal(JSON.stringify(api.getJimengBrowserTask(old.id)),frozen,'Original submitted task is not rewritten or moved');
 db.prepare('UPDATE jimeng_takeover_attempts SET cooldown_until=0 WHERE id=?').run(reserved.reservation.attemptId);
 assert.equal(isJimengTakeoverTaskCoolingDown(old.id),false);
 let originalOnly=0;
 const recovery=pump([old],async(t,w)=>{assert.equal(t.id,old.id);assert.equal(w.slot,'A');assert.ok(t.submittedAt);originalOnly++;});
 recovery.pump();await recovery.drain();assert.equal(originalOnly,1);
 assert.equal(JSON.stringify(api.getJimengBrowserTask(old.id)),frozen);
});
test('冷却不释放活跃租约：同页不能启动新任务，另一页仍可推进',async()=>{
 // Complete the preceding fixture, keeping every case's FIFO private.
 for(const t of api.listJimengBrowserTasks())api.updateJimengBrowserTask(t.id,{state:'completed'});
 const old=await task('A'),fresh=await task(),b=await task('B');
 const owner=await reserveJimengTakeover(old,workers[0]!,{ownerIdentity:{pid:process.pid,birth:'isolated-owner'}});
 assert.ok(owner.ok);finishJimengTakeover(owner.reservation,{exitCode:1});
 const lease={owner:'still-alive',token:'fixture',acquiredAt:new Date().toISOString(),heartbeatAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()};
 const occupied={...old,automation:{...old.automation,lease}};
 const started:string[]=[];
 const p=createJimengTakeoverPump({workers,list:()=>[occupied,api.getJimengBrowserTask(fresh.id)!,api.getJimengBrowserTask(b.id)!],
  get:id=>id===old.id?occupied:api.getJimengBrowserTask(id),assign:api.assignJimengWorkerSlot,
  start:async(t,w)=>{started.push(`${w.slot}:${t.id}`);},onError:e=>{throw e;}});
 p.pump();await p.drain();assert.deepEqual(started,[`B:${b.id}`]);
 assert.equal(api.getJimengBrowserTask(fresh.id)?.workerSlot,undefined);
});

test('快照后旧任务重新取得租约，不能在同一页启动新任务；原owner未退出也不可复用',async()=>{
 for(const t of api.listJimengBrowserTasks())api.updateJimengBrowserTask(t.id,{state:'completed'});
 let old=await task('A');const fresh=await task('A');
 old=api.updateJimengBrowserTask(old.id,{state:'awaiting_collection',submittedAt:new Date().toISOString(),automationCheckpoint:'submitted'})!;
 const owner=await reserveJimengTakeover(old,workers[0]!,{ownerIdentity:{pid:process.pid,birth:'isolated-owner'}});
 assert.ok(owner.ok);finishJimengTakeover(owner.reservation,{exitCode:1});
 let occupied=old;
 const starts:string[]=[];
 const p=createJimengTakeoverPump({workers:[workers[0]!],list:()=>[occupied,api.getJimengBrowserTask(fresh.id)!],
  get:api.getJimengBrowserTask,assign:api.assignJimengWorkerSlot,start:async t=>{starts.push(t.id);},onError:e=>{throw e;}});
 p.pump();
 occupied={...old,automation:{...old.automation,lease:{owner:'alive',token:'private',acquiredAt:new Date().toISOString(),
  heartbeatAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString()}}};
 await p.drain();assert.deepEqual(starts,[]);
 // The claim endpoint independently fences a different living task lease.
 const originalLease=api.claimJimengBrowserTask(old.id,'isolated-old',60,'A');assert.ok(originalLease.ok);
 const denied=api.claimJimengBrowserTask(fresh.id,'isolated-next',60,'A');assert.equal(denied.ok,false);
 if(!denied.ok)assert.equal(denied.reason,'locked');
 api.releaseJimengBrowserTask(old.id,originalLease.leaseToken);
 // Even an expired task lease cannot override the durable process owner.
 db.prepare('UPDATE jimeng_takeover_attempts SET cooldown_until=0 WHERE id=?').run(owner.reservation.attemptId);
 const living=await reserveJimengTakeover(api.getJimengBrowserTask(old.id)!,workers[0]!,{ownerIdentity:{pid:process.pid,birth:'still-living'}});
 assert.ok(living.ok);
 const cannotOverlap=await reserveJimengTakeover(api.getJimengBrowserTask(fresh.id)!,workers[0]!,{
  ownerIdentity:{pid:process.pid,birth:'second'},probeProcess:async()=>({state:'alive',identity:{pid:process.pid,birth:'still-living'}})});
 assert.equal(cannotOverlap.ok,false);if(!cannotOverlap.ok)assert.equal(cannotOverlap.reason,'owner_alive');
 finishJimengTakeover(living.reservation,{exitCode:0});
});
