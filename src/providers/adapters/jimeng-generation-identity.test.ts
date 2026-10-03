import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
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
