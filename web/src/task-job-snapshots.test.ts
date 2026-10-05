import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeTaskJobSnapshots, readTaskJobSnapshots } from './task-job-snapshots.ts';

test('E07 失败、E35 取消替换旧执行条目；完成接口先返回也不留下双份任务', () => {
  const old = [{id:'E07',status:'running',attempt:1},{id:'E35',status:'running',attempt:1}];
  const settled = [{...old[0]!,status:'failed'},{...old[1]!,status:'cancelled'}];
  for (const active of [[], old]) {
    assert.deepEqual(mergeTaskJobSnapshots(old,active,settled),settled);
  }
});

test('顶部浮层历史读取失败仍刷新执行队列；旧 80% 不因历史异常永久留在进行中', async () => {
  const old = {id:'E07',status:'running',attempt:1};
  const result = await readTaskJobSnapshots([old],async()=>({jobs:[]}),async()=>{throw Error('history unavailable')});
  assert.deepEqual(result.jobs,[]);assert.equal(result.historyReadFailed,true);assert.equal(result.activeReadFailed,false);
  const closure = await readTaskJobSnapshots([old],async()=>{throw Error('active unavailable')},async()=>({jobs:[{...old,status:'failed'}]}));
  assert.equal(closure.jobs[0]?.status,'failed');assert.equal(closure.activeReadFailed,true);
  const failed = async()=>{throw Error('offline')};
  const offline = await readTaskJobSnapshots([old],failed,failed);
  assert.deepEqual(offline.jobs,[old]);assert(offline.activeReadFailed && offline.historyReadFailed);
});
test('重试的新轮次优先于旧历史；新快照不永久钉住旧失败或未返回的活跃条目', () => {
  const old = {id:'same',status:'failed',attempt:1};
  const next = {...old,status:'running',attempt:2};
  assert.deepEqual(mergeTaskJobSnapshots([old],[next],[old]),[next]);
  assert.deepEqual(mergeTaskJobSnapshots([old],[{...next,attempt:1}],[]),[{...next,attempt:1}]);
  assert.deepEqual(mergeTaskJobSnapshots([next],[],[]),[]);
});
test('单个接口失败时保留该快照，另一个接口仍可结清原任务；恢复后移除旧记录', () => {
  const old = {id:'same',status:'running',attempt:1};
  const ended = {...old,status:'failed'};
  assert.deepEqual(mergeTaskJobSnapshots([old],undefined,[ended]),[ended]);
  assert.deepEqual(mergeTaskJobSnapshots([old],[old],undefined),[old]);
  assert.deepEqual(mergeTaskJobSnapshots([ended],undefined,[]),[]);
});
