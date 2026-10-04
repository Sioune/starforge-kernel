import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { readTaskGenerationRecords, restoreGenerationWorkspace, readSubmissionWorkspaceName } from './result-collection.mjs';
import { selectGenerationRecord, beginGenerationSubmission } from './generation-identity.mjs';

const task = () => ({ id: 'job_current', prompt: '完整且很长的视频提示词，包含台词及全部参考图映射', promptSha256: 'a'.repeat(64),
  referenceImages: [{ sha256: 'b'.repeat(64) }], createdAt: new Date(Date.now() - 1000).toISOString(),
  submissionAttempt: { version: 1, jobId: 'job_current', nonce: '12345678-1234-1234-1234-123456789abc',
    promptSha256: 'a'.repeat(64), baselineRecordKeys: ['old'], referenceSha256s: ['b'.repeat(64)],
    startedAt: new Date().toISOString(), pageUrl: 'https://jimeng.jianying.com/ai-tool/generate' },
  boundRecord: { recordKey: 'current', submissionNonce: '12345678-1234-1234-1234-123456789abc' } });

test('真实 DOM 回收：绑定 UUID 无需提示词全文或全部缩略图；不取同文旧片、编辑器或加载动画副本', { timeout: 90000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    const page = await browser.newPage();
    await page.route('https://jimeng.jianying.com/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<html></html>' }));
    await page.route('https://example.invalid/**', route => route.abort());
    await page.goto(task().submissionAttempt.pageUrl);
    await page.setContent(`<div data-generated-record-key="old" class="video-record-test"><p>${task().prompt}</p><video src="https://example.invalid/old.mp4"></video></div>
      <div data-generated-record-key="current" class="changed-platform-class"><p>完整且很长…</p><video src="https://example.invalid/jimeng/static/media/record-loading-animation.mp4"></video></div>
      <div data-generated-record-key="current" class="video-record-test"><p>完整且很长…</p><video src="https://example.invalid/current.mp4"></video></div>
      <div data-generated-record-key="current"><div class="ProseMirror">${task().prompt}</div><video src="https://example.invalid/composer.mp4"></video></div>`);
    await page.evaluate(() => {
      for (const video of document.querySelectorAll('video')) {
        Object.defineProperty(video, 'duration', { value: 11 }); Object.defineProperty(video, 'readyState', { value: 4 });
      }
    });
    const records = await readTaskGenerationRecords(page, task());
    assert.equal(records.length, 2);
    assert.ok(records.every(record => record.recordKey === 'current' && record.promptMatch === 'bound-record'));
    assert.equal(selectGenerationRecord(task(), records).videos[0].src, 'https://example.invalid/current.mp4');
    const unbound = task(); delete unbound.boundRecord;
    assert.equal(selectGenerationRecord(unbound, await readTaskGenerationRecords(page, unbound)), null);
    await page.evaluate(() => document.querySelectorAll('[data-generated-record-key="current"]').forEach(element => element.remove()));
    assert.equal(selectGenerationRecord(task(), await readTaskGenerationRecords(page, task())), null);

    // Production legacy tasks have a generic URL and no real workspace witness.
    const html = `<button class="workspace-row-test workspace-row-active-test" onclick="load('old')">默认创作</button>
      <button class="workspace-row-test" onclick="load('current')">原提交会话</button><section id="feed"></section>
      <script>window.visits=[];function load(key){visits.push(key);document.querySelectorAll('button.workspace-row-test').forEach(row=>row.classList.toggle('workspace-row-active-test',row.textContent===(key==='old'?'默认创作':'原提交会话')));document.querySelector('#feed').innerHTML='<div data-generated-record-key="'+key+'"><p>折叠的提示词</p><video src="https://example.invalid/'+key+'.mp4"></video></div>';}load('old');</script>`;
    await page.unroute('https://jimeng.jianying.com/**');
    await page.route('https://jimeng.jianying.com/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
    assert.equal(await restoreGenerationWorkspace(page, task()), true);
    assert.ok((await page.evaluate(() => window.visits)).includes('current'));
    assert.equal((await readTaskGenerationRecords(page, task()))[0].recordKey, 'current');
    assert.equal(await readSubmissionWorkspaceName(page), '原提交会话');
    const unknown = task(); delete unknown.boundRecord;
    await assert.rejects(restoreGenerationWorkspace(page, unknown), /WORKSPACE_NOT_FOUND/);
    assert.deepEqual(await page.evaluate(() => window.visits), ['old'], 'unbound must not scan same-prompt histories');
    const persisted = { ...unknown, submissionAttempt: { ...unknown.submissionAttempt, workspaceName: '原提交会话' } };
    await restoreGenerationWorkspace(page, persisted);
    assert.deepEqual(await page.evaluate(() => window.visits), ['old', 'current']);
    await assert.rejects(restoreGenerationWorkspace(page, { ...task(), submissionAttempt: { ...task().submissionAttempt, pageUrl: 'https://example.invalid/' } }), /不属于即梦/);
    assert.equal(await page.evaluate(() => window.visits.join(',')), 'old,current');
    const named = task();
    named.submissionAttempt.workspaceName = '默认创作';
    named.automation = { conversationWorkspace: { version: 1, jobId: named.id, name: `🤖 E05 SH003 · ${named.id}`,
      pageUrl: 'https://jimeng.jianying.com/ai-tool/generate?workspace=named', recordKey: named.boundRecord.recordKey,
      submissionNonce: named.submissionAttempt.nonce } };
    await page.unroute('https://jimeng.jianying.com/**');
    await page.route('https://jimeng.jianying.com/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body:
      `<div class="workspace-row-test">默认创作</div><div class="workspace-row-test workspace-row-active-test">${named.automation.conversationWorkspace.name}</div><div data-generated-record-key="current">本任务原片</div>` }));
    const attemptBefore = JSON.stringify(named.submissionAttempt);
    assert.equal(await restoreGenerationWorkspace(page, named), true);
    assert.equal(new URL(page.url()).searchParams.get('workspace'), 'named');
    assert.equal(JSON.stringify(named.submissionAttempt), attemptBefore, 'rename does not rewrite paid attempt');
    const receiptLost = { ...named, automation: {
      workPageFingerprint: named.automation.conversationWorkspace.pageUrl,
      conversationWitness: { jobId: named.id, desiredName: named.automation.conversationWorkspace.name },
    } };
    assert.equal(await restoreGenerationWorkspace(page, receiptLost), true, 'lost rename acknowledgement restores original observed workspace/UUID');
    assert.equal(new URL(page.url()).searchParams.get('workspace'), 'named');
    const notBoundYet = { ...receiptLost }; delete notBoundYet.boundRecord;
    assert.equal(await restoreGenerationWorkspace(page, notBoundYet), true, 'unbound original private workspace must not switch into default history');
    assert.equal(new URL(page.url()).searchParams.get('workspace'), 'named');
  } finally { await browser.close(); }
});

test('真实分组恢复：默认创作慢加载、列表重排与历史查找失败均不滞留旧分组', { timeout: 120000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    const page = await browser.newPage();
    let mode = 'slow';
    await page.route('https://jimeng.jianying.com/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <aside><div class="workspace-row-test" onclick="load(this)">默认创作</div><div class="workspace-row-test workspace-row-active-test" onclick="load(this)">最早的分组</div></aside><section id="feed"></section>
      <script>window.visits=[];window.mode=${JSON.stringify(mode)};function load(row){const name=row.textContent.trim();visits.push(name);document.querySelectorAll('.workspace-row-test').forEach(item=>item.classList.toggle('workspace-row-active-test',item===row));document.querySelector('#feed').innerHTML='';document.querySelector('aside').prepend(row);if(mode==='slow'&&name==='默认创作')setTimeout(()=>document.querySelector('#feed').innerHTML='<div data-generated-record-key="current">已完成</div>',1200);else if(name==='最早的分组')document.querySelector('#feed').innerHTML='<div data-generated-record-key="old">同文旧片</div>';}</script>` }));
    const original = task();
    original.submissionAttempt.workspaceName = '默认创作';
    assert.equal(await restoreGenerationWorkspace(page, original), true, 'must wait beyond old 600 ms and stay in original feed');
    assert.deepEqual(await page.evaluate(() => window.visits), ['默认创作']);
    assert.equal(await readSubmissionWorkspaceName(page), '默认创作');
    mode = 'pending';
    assert.equal(await restoreGenerationWorkspace(page, original), false);
    assert.deepEqual(await page.evaluate(() => window.visits), ['默认创作'], 'known original pending result must not search unrelated conversations');
    const legacy = task();
    assert.equal(await restoreGenerationWorkspace(page, legacy), false);
    assert.deepEqual(await page.evaluate(() => window.visits), ['默认创作', '最早的分组', '默认创作']);
    assert.equal(await readSubmissionWorkspaceName(page), '默认创作', 'failed search must return to default, not oldest conversation');
    legacy.automation = { workPageFingerprint: 'https://jimeng.jianying.com/ai-tool/generate?workspace=0' };
    assert.equal(await restoreGenerationWorkspace(page, legacy), false);
    assert.deepEqual(await page.evaluate(() => window.visits), ['默认创作'], 'original workspace witness avoids repeated historical wandering');
  } finally { await browser.close(); }
});

test('新提交持久记录真实会话；同原任务恢复不再次点击生成', async () => {
  let current = { ...task(), state: 'awaiting_confirmation' }; delete current.submissionAttempt; delete current.boundRecord;
  let clicks = 0;
  const input = { task: current, baselineRecordKeys: ['old'], pageUrl: task().submissionAttempt.pageUrl,
    workspaceName: '原提交会话', nonce: task().submissionAttempt.nonce, getTask: async () => current,
    persist: async submissionAttempt => (current = { ...current, submissionAttempt }), click: async () => clicks++ };
  await beginGenerationSubmission(input);
  assert.equal(current.submissionAttempt.workspaceName, '原提交会话');
  await assert.rejects(beginGenerationSubmission(input), /ALREADY_SUBMITTED/);
  assert.equal(clicks, 1);
});

test('生产控制器回收及原任务恢复共用身份读取/会话定位；无全字文本门禁或误导重生提示', () => {
  const source = readFileSync(new URL('./chrome-takeover.mjs', import.meta.url), 'utf8');
  assert.match(source, /const readExactRecord = \(\) => readTaskGenerationRecords\(page, task\)/);
  assert.match(source, /await restoreGenerationWorkspace\(page, task\)/);
  assert.match(source, /workspaceName, nonce: randomUUID\(\)/);
  assert.doesNotMatch(source, /未找到与任务提示词完全一致/);
});
