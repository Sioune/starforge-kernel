import assert from 'node:assert/strict';
import test from 'node:test';
import { recoverRenamedSubmissionWorkspace, restoreGenerationWorkspace } from './result-collection.mjs';

test('已付费临时标题改名：全提示词及全部附件核验后绑定原UUID；错图、旧对话、歧义及租约变化不绑定', { timeout: 90000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    const page = await browser.newPage();
    await page.route('https://example.invalid/**', r => r.abort());
    for (const scenario of ['recovered', 'wrong-images', 'ambiguous', 'cancelled', 'no-witness']) {
      const submittedAt = new Date(Date.now() - 3600000).toISOString();
      const task = { id: 'job_current', prompt: '完整原提示词与附件映射', promptSha256: 'a'.repeat(64),
        referenceImages: [{ sha256: 'b'.repeat(64) }], submittedAt,
        submissionAttempt: { version: 1, jobId: 'job_current', nonce: '12345678-1234-1234-1234-123456789abc',
          promptSha256: 'a'.repeat(64), pageUrl: 'https://jimeng.jianying.com/ai-tool/home?type=video', baselineRecordKeys: [], workspaceNames: ['默认创作', '旧同文对话'] },
        automation: { conversationWitness: { version: 1, jobId: 'job_current', reused: false, desiredName: '🤖 E37SH006 · job_current', beforeNames: ['默认创作', '旧同文对话'] },
          conversationLocator: { version: 1, jobId: 'job_current', submissionNonce: '12345678-1234-1234-1234-123456789abc', name: '未命名对话', observedAt: new Date(Date.parse(submittedAt) + 5000).toISOString() } } };
      const records = ['旧同文对话', '科幻分镜制作指令', '🤖 别的任务 · job_other', ...(scenario === 'ambiguous' ? ['另一条新增对话'] : [])];
      const html = '<aside>' + records.map((name, i) => `<div class="workspace-row-test" onclick="load(this,${i})"><span>${name}</span></div>`).join('') +
        '</aside><section id="feed"></section><script>window.visits=[];function load(row,i){visits.push(row.textContent);document.querySelectorAll(".workspace-row-test").forEach(x=>x.classList.toggle("workspace-row-active-test",x===row));history.replaceState({},"","?workspace=original-"+i);document.querySelector("#feed").innerHTML=' +
        JSON.stringify('<div class="video-record-test" data-generated-record-key="original-') + '+i+' +
        JSON.stringify('"><p>完整原提示词与附件映射</p><div class="record-reference-test" style="--reference-count:1"><img src="https://example.invalid/original-reference.jpg"></div></div>') + ';}</script>';
      await page.unroute('https://jimeng.jianying.com/**');
      await page.route('https://jimeng.jianying.com/**', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
      await page.goto(task.submissionAttempt.pageUrl);
      const paidReceipt = JSON.stringify(task.submissionAttempt), locatorBefore = task.automation.conversationLocator;
      let current = true, writes = 0, checks = 0;
      const options = { isCurrent: async () => current, persist: async patch => {
        writes++; task.boundRecord = patch.boundRecord; task.automation.conversationLocator = patch.conversationLocator;
        task.automation.workPageFingerprint = patch.workPageFingerprint; return task;
      }, verifyRecordReferences: async record => {
        checks++; assert.equal(record.promptMatch, 'exact'); assert.equal(record.referenceSources.length, 1);
        if (scenario === 'cancelled') current = false;
        return scenario !== 'wrong-images';
      } };
      if (scenario === 'no-witness') delete task.automation.conversationWitness;
      if (scenario === 'ambiguous') await assert.rejects(recoverRenamedSubmissionWorkspace(page, task, options), /RESULT_AMBIGUOUS/);
      else if (scenario === 'cancelled') await assert.rejects(recoverRenamedSubmissionWorkspace(page, task, options), /INPUT_CHANGED/);
      else assert.equal(await recoverRenamedSubmissionWorkspace(page, task, options), scenario === 'recovered');
      assert.equal(JSON.stringify(task.submissionAttempt), paidReceipt, '原付费提交不可修改');
      assert.equal(writes, scenario === 'recovered' ? 1 : 0);
      assert(!(await page.evaluate(() => visits)).includes('旧同文对话'));
      assert(!(await page.evaluate(() => visits)).includes('🤖 别的任务 · job_other'));
      if (scenario === 'recovered') {
        assert.equal(task.boundRecord.recordKey, 'original-1'); assert.equal(task.boundRecord.submissionNonce, task.submissionAttempt.nonce);
        assert.equal(task.automation.conversationLocator.name, locatorBefore.name);
        assert.match(task.automation.conversationLocator.pageUrl, /workspace=original-1$/);
        assert(checks >= 2, '保存前再次核验');
        assert.equal(await restoreGenerationWorkspace(page, task, options), true);
      }
    }
  } finally { await browser.close(); }
});

test('切换会话时残留的同文旧卡不绑定；只认新会话实际加载的原结果', { timeout: 30000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    const page = await browser.newPage(), now = Date.now();
    const task = { id: 'job_delayed', prompt: '完整原提示词', promptSha256: 'a'.repeat(64), referenceImages: [{}], submittedAt: new Date(now - 10000).toISOString(),
      submissionAttempt: { version: 1, jobId: 'job_delayed', nonce: '12345678-1234-1234-1234-123456789abc', promptSha256: 'a'.repeat(64),
        pageUrl: 'https://jimeng.jianying.com/ai-tool/home', baselineRecordKeys: [], workspaceNames: ['旧对话'] },
      automation: { conversationWitness: { version: 1, jobId: 'job_delayed', reused: false, desiredName: '视频 · job_delayed', beforeNames: ['旧对话'] },
        conversationLocator: { version: 1, jobId: 'job_delayed', submissionNonce: '12345678-1234-1234-1234-123456789abc', name: '未命名对话', observedAt: new Date(now - 5000).toISOString() } } };
    const card = key => `<div class="video-record-test" data-generated-record-key="${key}"><p>完整原提示词</p><div class="record-reference-test" style="--reference-count:1"><img src="https://example.invalid/reference.jpg"></div></div>`;
    await page.route('https://example.invalid/**', r => r.abort());
    await page.route('https://jimeng.jianying.com/**', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body:
      `<div class="workspace-row-test workspace-row-active-test">旧对话</div><div class="workspace-row-test" onclick="openNew(this)"><span>平台新标题</span></div><section id="feed">${card('stale')}</section><script>function openNew(row){document.querySelectorAll('.workspace-row-test').forEach(r=>r.classList.toggle('workspace-row-active-test',r===row));history.replaceState({},'', '?workspace=paid-original');setTimeout(()=>document.querySelector('#feed').innerHTML=${JSON.stringify(card('actual-original'))},500);}</script>` }));
    await page.goto(task.submissionAttempt.pageUrl);
    assert.equal(await recoverRenamedSubmissionWorkspace(page, task, { isCurrent: async () => true,
      verifyRecordReferences: async () => true, persist: async patch => {
        task.boundRecord = patch.boundRecord; task.automation.conversationLocator = patch.conversationLocator;
        task.automation.workPageFingerprint = patch.workPageFingerprint; return task;
      } }), true);
    assert.equal(task.boundRecord.recordKey, 'actual-original');
  } finally { await browser.close(); }
});
