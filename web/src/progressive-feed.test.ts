import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProgressiveFeed, feedTask } from './progressive-feed.ts';
import { api } from './api.ts';
function deferred<T>() {
  let resolve!: (value:T)=>void;
  const promise=new Promise<T>(done=>resolve=done);
  return {promise,resolve};
}
test('fast category updates before slow category and repeated refreshes do not overlap',async () => {
  const slow=deferred<string>(); const applied:string[]=[]; let slowReads=0,finished=0;
  const feed=createProgressiveFeed([
    feedTask('fast',async()=> 'fast',value=>applied.push(value)),
    feedTask('slow',async()=>{slowReads++;return slow.promise;},value=>applied.push(value)),
  ],()=>finished++);
  const first=feed.refresh(); assert.equal(feed.refresh(),first);
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(applied,['fast']); assert.equal(finished,0); assert.equal(slowReads,1);
  slow.resolve('slow'); await first;
  assert.deepEqual(applied,['fast','slow']); assert.equal(finished,1);
});
test('dispose aborts reads and prevents late updates after a project/page switch',async () => {
  const slow=deferred<number>(); let observed!:AbortSignal,updates=0;
  const feed=createProgressiveFeed([feedTask('slow',signal=>{observed=signal;return slow.promise;},()=>updates++)],()=>updates++);
  const pending=feed.refresh(); feed.dispose();
  assert.equal(observed.aborted,true);
  slow.resolve(1); await pending; await feed.refresh();
  assert.equal(updates,0);
});
test('manual refresh during a pending read queues exactly one fresh followup; errors preserve other category updates',async () => {
  const slow=deferred<number>(); let reads=0,applied=0; const errors:string[][]=[];
  const feed=createProgressiveFeed([
    feedTask('good',async()=>++reads===1?slow.promise:2,()=>applied++),
    feedTask('failed',async()=>{throw new Error('offline');},()=>assert.fail()),
  ],failure=>errors.push(failure));
  const pending=feed.refresh(); feed.refresh(true); feed.refresh(true); slow.resolve(1); await pending;
  assert.equal(reads,2); assert.equal(applied,2); assert.equal(errors.length,2); assert.match(errors[0][0],/failed.*offline/);
});
test('summary API uses compact endpoint and page abort does not cancel a shared global notification read',async () => {
  const original=globalThis.fetch;
  const sharedResult=deferred<Response>();
  const calls:Array<{url:string;signal:AbortSignal|null|undefined}>=[];
  globalThis.fetch=((url,init)=>{
    calls.push({url:String(url),signal:init?.signal});
    return sharedResult.promise;
  }) as typeof fetch;
  try {
    const globalRead=api.jobSummaries(7,'active');
    const deduplicated=api.jobSummaries(7,'active');
    const controller=new AbortController();
    const ownedRead=api.jobSummaries(7,'active',undefined,{signal:controller.signal});
    assert.equal(calls.length,1); assert.match(calls[0].url,/view=summary/);
    assert.ok(calls[0].signal); assert.equal(calls[0].signal.aborted,false);
    controller.abort();
    await assert.rejects(ownedRead,error=>error instanceof Error && error.name==='AbortError');
    assert.equal(calls[0].signal.aborted,false,'global subscribers must retain their transport');
    sharedResult.resolve(new Response(JSON.stringify({ok:true,jobs:[{id:'job_global'}]})));
    const [a,b]=await Promise.all([globalRead,deduplicated]);
    assert.equal(a.jobs[0].id,'job_global'); assert.equal(b.jobs[0].id,'job_global');
    assert.equal(calls.length,1);
  } finally { globalThis.fetch=original; }
});
