import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const directory = mkdtempSync(join(tmpdir(), 'starforge-generation-identity-'));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_JIMENG_AUTO_TAKEOVER = '1';
const { db, ASSET_DIR } = await import('../../db.ts');
const { getJimengBrowserTask, updateJimengBrowserTask, jimengBrowserAdapter, collectJimengBrowserResultFile } = await import('./jimeng-browser.ts');
const { captureObservedProcess } = await import('../../runtime/process-watchdog.ts');
const { FFMPEG_EXECUTABLE } = await import('../../system-tools.ts');
const { sha256Hex } = await import('./shared.ts');
const { api } = await import('../../api.ts');
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
let serial = 0;
async function fixture(existingId?: string) {
  const id = existingId ?? `job_identity_${++serial}`;
  await jimengBrowserAdapter.submit!({ jobId: id, dataDir: ASSET_DIR, profile: { id: 'p', label: 'test', capability: 'video', adapter: 'jimeng-browser', enabled: true, priority: 1, config: {}, transfer: { dataClasses: ['prompt'], payloadShape: 'multipart' }, features: {} }, fetch: async () => { throw new Error('no network'); }, signal: new AbortController().signal, log: () => {} },
    { prompt: '同一提示词也可以人工再生成', referenceImages: [], options: { browserModel: 'Seedance 2.5 (样片模式)', durationSeconds: 1, aspectRatio: '3:4' } });
  const task = getJimengBrowserTask(id)!;
  return { task, attempt: { version: 1 as const, jobId: id, nonce: `12345678-1234-1234-1234-${String(serial).padStart(12, '0')}`, promptSha256: task.promptSha256, referenceSha256s: [], baselineRecordKeys: ['old'], startedAt: new Date().toISOString(), pageUrl: 'https://jimeng.jianying.com/ai-tool/generate' } };
}
test('真实 API 保存提交身份、结果绑定和来源；错误归属不能篡改，旧卡不可绑定', async () => {
  const { task, attempt } = await fixture();
  const patch = async (body: unknown) => api.request(`/browser-automation/jimeng/tasks/${task.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await patch({ submissionAttempt: attempt })).status, 200);
  assert.deepEqual(getJimengBrowserTask(task.id)!.submissionAttempt, attempt);
  const stored = readFileSync(join(ASSET_DIR, 'jimeng-browser', 'tasks', `${task.id}.json`), 'utf8');
  await fixture(task.id);
  assert.equal(readFileSync(join(ASSET_DIR, 'jimeng-browser', 'tasks', `${task.id}.json`), 'utf8'), stored, 'lost adapter response must not reset original intent');
  assert.equal((await patch({ boundRecord: { recordKey: 'old', submissionNonce: attempt.nonce } })).status, 409);
  const boundRecord = { recordKey: 'new', handoffKey: 'remote-1', submissionNonce: attempt.nonce };
  assert.equal((await patch({ boundRecord })).status, 200);
  const resultSource = { recordKey: 'new', submissionNonce: attempt.nonce, sha256: 'c'.repeat(64) };
  assert.equal((await patch({ resultSource })).status, 200);
  assert.deepEqual(getJimengBrowserTask(task.id)!.resultSource, resultSource);
  assert.equal((await patch({ submissionAttempt: { ...attempt, nonce: 'ffffffff-1234-1234-1234-123456789abc' } })).status, 409);
  assert.equal((await patch({ boundRecord: { ...boundRecord, recordKey: 'other' } })).status, 409);
  assert.equal((await patch({ resultSource: { ...resultSource, recordKey: 'old' } })).status, 409);
  for (const key of ['submissionAttempt', 'boundRecord', 'resultSource']) assert.equal((await patch({ [key]: null })).status, 409);
  const second = await fixture(); updateJimengBrowserTask(second.task.id, { submissionAttempt: second.attempt });
  assert.throws(() => updateJimengBrowserTask(second.task.id, { boundRecord: { ...boundRecord, submissionNonce: second.attempt.nonce } }), /ALREADY_OWNED/);
});

test('真实 API 回写旧任务的执行版本到 automation；不能静默丢标记或重置计数和预算',async()=>{
 const {task}=await fixture();const path=join(ASSET_DIR,'jimeng-browser','tasks',task.id+'.json');
 const legacy=JSON.parse(readFileSync(path,'utf8'));delete legacy.automation.referenceLayoutVersion;delete legacy.automation.submissionContextVersion;legacy.automation.stageAttempt=3;
 writeFileSync(path,JSON.stringify(legacy));
 const {JIMENG_UPLOAD_REPAIR_VERSION,JIMENG_SUBMISSION_REPAIR_VERSION}=await import('../../shared/jimeng-recovery.ts');
 const patch=async(body:unknown)=>api.request(`/browser-automation/jimeng/tasks/${task.id}`,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 assert.equal((await patch({referenceLayoutVersion:'unverified'})).status,400);assert.equal((await patch({submissionContextVersion:'unverified'})).status,400);
 assert.equal((await patch({referenceLayoutVersion:JIMENG_UPLOAD_REPAIR_VERSION,submissionContextVersion:JIMENG_SUBMISSION_REPAIR_VERSION})).status,200);
 const updated=getJimengBrowserTask(task.id)!;
 assert.equal(updated.automation.referenceLayoutVersion,JIMENG_UPLOAD_REPAIR_VERSION);assert.equal(updated.automation.submissionContextVersion,JIMENG_SUBMISSION_REPAIR_VERSION);
 assert.equal(updated.automation.stageAttempt,3);assert.deepEqual(updated.confirmationPolicy,legacy.confirmationPolicy);assert.equal(updated.state,legacy.state);
 assert.equal('referenceLayoutVersion' in updated,false);assert.equal('submissionContextVersion' in updated,false);assert.equal(updated.submissionAttempt,undefined);
});
test('自动标题的原会话定位回执独立于重命名和视频出现；原提交列表与定位身份不可替换',async()=>{
 const {task,attempt}=await fixture();const receipt={...attempt,workspaceNames:['默认创作','原先会话']};
 const patch=async(body:unknown)=>api.request(`/browser-automation/jimeng/tasks/${task.id}`,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 assert.equal((await patch({submissionAttempt:{...receipt,workspaceNames:['']}})).status,409);
 assert.equal((await patch({submissionAttempt:receipt})).status,200);
 const locator={version:1,jobId:task.id,submissionNonce:receipt.nonce,name:'网站自动生成的普通标题',observedAt:new Date().toISOString()};
 assert.equal((await patch({conversationLocator:locator})).status,200);
 assert.equal(getJimengBrowserTask(task.id)!.boundRecord,undefined);
 const located={...locator,pageUrl:'https://jimeng.jianying.com/ai-tool/generate?workspace=owned-original'};
 assert.equal((await patch({conversationLocator:located})).status,200);
 assert.deepEqual(getJimengBrowserTask(task.id)!.automation.conversationLocator,located);
 for(const changed of [null,{...located,jobId:'job_foreign'},{...located,submissionNonce:'foreign'},{...located,pageUrl:'https://example.invalid/?workspace=owned-original'},{...located,pageUrl:'https://jimeng.jianying.com/ai-tool/generate?workspace=0'},{...located,pageUrl:'https://jimeng.jianying.com/ai-tool/generate?workspace=other'},{...located,name:'换掉原标题'},{...located,observedAt:'invalid'}])assert.equal((await patch({conversationLocator:changed})).status,409);
 assert.equal((await patch({submissionAttempt:{...receipt,workspaceNames:[]}})).status,409);
 assert.deepEqual(getJimengBrowserTask(task.id)!.submissionAttempt,receipt);
});

test('真实文件回收：同一原任务幂等；其他任务同一文件拒绝冒充新片；不同新片正常完成', { timeout: 60000 }, async () => {
  const source = join(directory, 'video.mp4'), different = join(directory, 'different.mp4');
  for (const [path, color] of [[source, 'red'], [different, 'blue']]) await captureObservedProcess(FFMPEG_EXECUTABLE,
    ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=480x640:r=10:d=1`, '-c:v', 'libx264', path], { timeoutMs: 30000 });
  const collect = async (path: string) => {
    const { task, attempt } = await fixture();
    const boundRecord = { recordKey: `record-${task.id}`, submissionNonce: attempt.nonce };
    updateJimengBrowserTask(task.id, { state: 'submitted', submittedAt: attempt.startedAt, submissionAttempt: attempt, boundRecord,
      resultSource: { ...boundRecord, sha256: sha256Hex(readFileSync(path)) } });
    return { task, result: collectJimengBrowserResultFile(task.id, path) };
  };
  const first = await collect(source); assert.equal((await first.result).state, 'completed');
  assert.equal((await collectJimengBrowserResultFile(first.task.id, source)).state, 'completed');
  const second = await collect(source); await assert.rejects(second.result, /STALE_RESULT/);
  assert.equal(getJimengBrowserTask(second.task.id)!.state, 'awaiting_collection');
  const third = await collect(different); assert.equal((await third.result).state, 'completed');
});

test('仅当前镜明确移除的人工回传历史不阻挡原任务回收，其他同哈希资产仍阻挡', { timeout: 60000 }, async () => {
  const path = join(directory, 'removed-manual.mp4');
  await captureObservedProcess(FFMPEG_EXECUTABLE, ['-v','error','-y','-f','lavfi','-i','color=c=green:s=480x640:r=10:d=1','-c:v','libx264',path], { timeoutMs:30000 });
  const {task, attempt} = await fixture();
  const boundRecord = {recordKey:`record-${task.id}`,submissionNonce:attempt.nonce};
  const hash = sha256Hex(readFileSync(path));
  updateJimengBrowserTask(task.id, {state:'submitted',submittedAt:attempt.startedAt,submissionAttempt:attempt,boundRecord,
    resultSource:{...boundRecord,sha256:hash}});
  db.prepare(`INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at,remote_task_id)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(task.id,'video','p','{}','shot','shot-current','{}','running',task.createdAt,task.id);
  const stamp = new Date(Date.now()+1000).toISOString();
  db.prepare("INSERT INTO assets(id,kind,path,sha256,created_at) VALUES (?,?,?,?,?)").run('removed-upload','video',path,hash,stamp);
  db.prepare("INSERT INTO shot_video_upload_removals(asset_id,shot_id,drama_id,was_selected,removed_at) VALUES (?,?,?,?,?)")
    .run('removed-upload','different-shot','drama',1,stamp);
  await assert.rejects(collectJimengBrowserResultFile(task.id,path), /STALE_RESULT/);
  db.prepare("UPDATE shot_video_upload_removals SET shot_id='shot-current' WHERE asset_id='removed-upload'").run();
  db.prepare("UPDATE assets SET created_at='2000-01-01T00:00:00.000Z' WHERE id='removed-upload'").run();
  await assert.rejects(collectJimengBrowserResultFile(task.id,path), /STALE_RESULT/);
  db.prepare("UPDATE assets SET created_at=? WHERE id='removed-upload'").run(stamp);
  db.prepare("INSERT INTO assets(id,kind,path,sha256,created_at) VALUES (?,?,?,?,?)").run('other-asset','video',path,hash,stamp);
  await assert.rejects(collectJimengBrowserResultFile(task.id,path), /STALE_RESULT/);
  db.prepare("DELETE FROM assets WHERE id='other-asset'").run();
  assert.equal((await collectJimengBrowserResultFile(task.id,path)).state,'completed');
  assert.equal(db.prepare("SELECT shot_id FROM assets WHERE id='removed-upload'").get()!.shot_id,null);
});

test('明确平台拒绝由原身份映射为不可重试；真实 PATCH 即刻同步生产任务且保留付费记录', async () => {
  const { reconcileJimengPlatformFailure } = await import('../../engine/runner.ts');
  const { jimengPlatformFailure } = await import('../../../tools/jimeng/scripts/platform-failure.mjs');
  for (const [expectedCode, error] of [
    ['JIMENG_REFERENCE_POLICY_REJECTED', '即梦明确拒绝此镜：你上传的图片不符合平台规则，请修改后重试。原记录没有可下载视频，已结束回收等待。'],
    ['JIMENG_CONTENT_POLICY_REJECTED', '即梦明确拒绝此镜：内容不符合平台规则，请修改后重试。原记录没有可下载视频，已结束回收等待。'],
  ]) {
  const f = await fixture();
  const boundRecord = { recordKey: 'record-'+f.task.id, handoffKey: 'original-handoff', submissionNonce: f.attempt.nonce };
  updateJimengBrowserTask(f.task.id, { state: 'submitted', submittedAt: f.attempt.startedAt, submissionAttempt: f.attempt, boundRecord });
  db.prepare(`INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,attempt,remote_task_id,cost_micros,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(f.task.id, 'video', 'p', JSON.stringify({adapter:'jimeng-browser'}), 'shot', 'original-shot', '{"paidInput":"unchanged"}', 'running', 2, f.task.id, 108000, f.task.createdAt);
  const original = db.prepare('SELECT * FROM jobs WHERE id=?').get(f.task.id)!;
  const response = await api.request('/browser-automation/jimeng/tasks/'+f.task.id, { method:'PATCH', headers:{'content-type':'application/json'}, body:JSON.stringify({state:'failed',error}) });
  assert.equal(response.status,200);
  const current = db.prepare('SELECT * FROM jobs WHERE id=?').get(f.task.id)!;
  assert.equal(current.status,'failed');assert.equal(JSON.parse(current.error_json as string).code,expectedCode);
  for(const key of ['id','input_json','remote_task_id','cost_micros','attempt','output_json']) assert.equal(current[key],original[key],key);
  const receipt=getJimengBrowserTask(f.task.id)!;assert.deepEqual(receipt.submissionAttempt,f.attempt);assert.deepEqual(receipt.boundRecord,boundRecord);
  assert.equal(reconcileJimengPlatformFailure(f.task.id),false,'idempotent terminal sync');
  assert.equal(jimengPlatformFailure(receipt)?.retryable,false);
  const polled=await jimengBrowserAdapter.poll!({} as never,f.task.id);assert.equal(polled.ok,false);if(!polled.ok)assert.equal(polled.error.code,expectedCode);
  for(const task of [{...receipt,state:'awaiting_collection'}, {...receipt,boundRecord:undefined}, {...receipt,error:'回收超时'},
    {...receipt,boundRecord:{...boundRecord,submissionNonce:'wrong'}}, {...receipt,submissionAttempt:{...f.attempt,jobId:'other'}}])
    assert.equal(jimengPlatformFailure(task),undefined);
  for(const status of ['cancelled','succeeded','queued']) {
    db.prepare('UPDATE jobs SET status=? WHERE id=?').run(status,f.task.id);assert.equal(reconcileJimengPlatformFailure(f.task.id),false);
    assert.equal(db.prepare('SELECT status FROM jobs WHERE id=?').get(f.task.id)!.status,status);
  }
  db.prepare("UPDATE jobs SET status='running',remote_task_id='other' WHERE id=?").run(f.task.id);assert.equal(reconcileJimengPlatformFailure(f.task.id),false);
  }
});
