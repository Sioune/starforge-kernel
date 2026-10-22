import assert from 'node:assert/strict';
import test from 'node:test';
import { recoverRenamedSubmissionWorkspace, restoreGenerationWorkspace } from './result-collection.mjs';

test('已付费临时标题改名：全提示词及全部附件核验后绑定原UUID；错图、旧对话、歧义及租约变化不绑定', { timeout: 90000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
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

test('核验后返回原会话：慢挂载及残留旧卡不误报会话变化；改地址或丢租约仍不保存', { timeout: 60000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    for (const scenario of ['delayed-feed', 'address-changed', 'lost-lease', 'never-mounted']) {
      const page = await browser.newPage(), now = Date.now();
      const task = { id: 'job_reload', prompt: '原付费提示词与全部参考图', promptSha256: 'a'.repeat(64), referenceImages: [{}], submittedAt: new Date(now - 10000).toISOString(),
        submissionAttempt: { version: 1, jobId: 'job_reload', nonce: '12345678-1234-1234-1234-123456789abc', promptSha256: 'a'.repeat(64),
          pageUrl: 'https://jimeng.jianying.com/ai-tool/home', baselineRecordKeys: [], workspaceNames: ['默认创作'] },
        automation: { conversationWitness: { version: 1, jobId: 'job_reload', reused: false, desiredName: '视频 · job_reload', beforeNames: ['默认创作'] },
          conversationLocator: { version: 1, jobId: 'job_reload', submissionNonce: '12345678-1234-1234-1234-123456789abc', name: '未命名对话', observedAt: new Date(now - 5000).toISOString() } } };
      const paidReceipt = JSON.stringify(task.submissionAttempt);
      const card = (key, prompt = task.prompt) => `<div class="video-record-test" data-generated-record-key="${key}"><p>${prompt}</p><div class="record-reference-test" style="--reference-count:1"><img src="https://example.invalid/reference.jpg"></div></div>`;
      const sidebar = '<div class="workspace-row-test">默认创作</div><div class="workspace-row-test" onclick="visit(this,0)"><span>原视频的新标题</span></div><div class="workspace-row-test" onclick="visit(this,1)"><span>另一个无关新标题</span></div>';
      let finalReload = false, writes = 0, audits = 0;
      await page.route('https://example.invalid/**', r => r.abort());
      await page.route('https://jimeng.jianying.com/**', r => {
        const reloading = new URL(r.request().url()).searchParams.get('workspace') === 'paid-original';
        if (reloading) finalReload = true;
        const initial = `<script>function visit(row,i){document.querySelectorAll('.workspace-row-test').forEach(x=>x.classList.toggle('workspace-row-active-test',x===row));history.replaceState({},'', '?workspace='+(i===0?'paid-original':'unrelated'));document.querySelector('#feed').innerHTML=i===0?${JSON.stringify(card('paid-original-uuid'))}:${JSON.stringify(card('unrelated-uuid', '另一条提示词'))};}</script>`;
        const returned = scenario === 'address-changed' ? `<script>history.replaceState({},'', '?workspace=unexpected');</script>`
          : scenario === 'never-mounted' ? '' : `<script>setTimeout(()=>document.querySelector('#feed').innerHTML=${JSON.stringify(card('paid-original-uuid'))},2200);</script>`;
        return r.fulfill({ contentType: 'text/html; charset=utf-8', body: `${sidebar}<section id="feed">${reloading ? card('stale-same-prompt-uuid') : ''}</section>${reloading ? returned : initial}` });
      });
      await page.goto(task.submissionAttempt.pageUrl);
      const options = { isCurrent: async () => !(scenario === 'lost-lease' && finalReload),
        verifyRecordReferences: async record => { audits++; assert.equal(record.recordKey, 'paid-original-uuid', '旧卡不得进入附件核验'); return true; },
        persist: async patch => { writes++; task.boundRecord = patch.boundRecord; task.automation.conversationLocator = patch.conversationLocator;
          task.automation.workPageFingerprint = patch.workPageFingerprint; return task; } };
      if (scenario === 'delayed-feed') {
        assert.equal(await recoverRenamedSubmissionWorkspace(page, task, options), true);
        assert.equal(task.boundRecord.recordKey, 'paid-original-uuid'); assert(audits >= 2); assert.equal(writes, 1);
      } else {
        await assert.rejects(recoverRenamedSubmissionWorkspace(page, task, options), scenario === 'never-mounted' ? /RESULT_NOT_READY/ : /INPUT_CHANGED/);
        assert.equal(writes, 0);
      }
      assert.equal(JSON.stringify(task.submissionAttempt), paidReceipt);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('原视频已显示但临时标题丢失：先核验当前结果，不重置页面或点击历史', { timeout: 30000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    const page = await browser.newPage(), now = Date.now();
    const task = { id: 'job_rendered', prompt: '原视频完整提示词', promptSha256: 'a'.repeat(64), referenceImages: [{}], submittedAt: new Date(now - 10000).toISOString(),
      submissionAttempt: { version: 1, jobId: 'job_rendered', nonce: '12345678-1234-1234-1234-123456789abc', promptSha256: 'a'.repeat(64),
        pageUrl: 'https://jimeng.jianying.com/ai-tool/home', baselineRecordKeys: [], workspaceNames: ['默认创作'] },
      automation: { conversationWitness: { version: 1, jobId: 'job_rendered', reused: false, desiredName: '视频 · job_rendered', beforeNames: ['默认创作'] },
        conversationLocator: { version: 1, jobId: 'job_rendered', submissionNonce: '12345678-1234-1234-1234-123456789abc', name: '未命名对话', observedAt: new Date(now - 5000).toISOString() } } };
    let navigations = 0;
    await page.route('https://example.invalid/**', r => r.abort());
    await page.route('https://jimeng.jianying.com/**', r => { navigations++; return r.fulfill({ contentType: 'text/html; charset=utf-8', body:
      `<div class="workspace-row-test">默认创作</div><div class="workspace-row-test workspace-row-active-test"><span>平台完成标题</span></div><button class="show-more-test" onclick="throw Error('禁止打开历史')">更多</button><div class="video-record-test" data-generated-record-key="rendered-original"><p>${task.prompt}</p><div class="record-reference-test" style="--reference-count:1"><img src="https://example.invalid/reference.jpg"></div></div>` }); });
    await page.goto('https://jimeng.jianying.com/ai-tool/generate?workspace=rendered-paid');
    assert.equal(await restoreGenerationWorkspace(page, task, { isCurrent: async () => true, verifyRecordReferences: async () => true,
      persist: async patch => { task.boundRecord = patch.boundRecord; task.automation.conversationLocator = patch.conversationLocator;
        task.automation.workPageFingerprint = patch.workPageFingerprint; return task; } }), true);
    assert.equal(navigations, 1); assert.equal(task.boundRecord.recordKey, 'rendered-original');
  } finally { await browser.close(); }
});

test('折叠侧栏已有改名的原会话：先验证原结果，不被历史入口拖住', { timeout: 30000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    const page = await browser.newPage(), now = Date.now();
    const task = { id: 'job_sidebar', prompt: '原视频完整提示词', promptSha256: 'a'.repeat(64), referenceImages: [{}], submittedAt: new Date(now - 10000).toISOString(),
      submissionAttempt: { version: 1, jobId: 'job_sidebar', nonce: '12345678-1234-1234-1234-123456789abc', promptSha256: 'a'.repeat(64),
        pageUrl: 'https://jimeng.jianying.com/ai-tool/home', baselineRecordKeys: [], workspaceNames: ['默认创作'] },
      automation: { conversationWitness: { version: 1, jobId: 'job_sidebar', reused: false, desiredName: '视频 · job_sidebar', beforeNames: ['默认创作'] },
        conversationLocator: { version: 1, jobId: 'job_sidebar', submissionNonce: '12345678-1234-1234-1234-123456789abc', name: '未命名对话', observedAt: new Date(now - 5000).toISOString() } } };
    const card = `<div class="video-record-test" data-generated-record-key="sidebar-original"><p>${task.prompt}</p><div class="record-reference-test" style="--reference-count:1"><img src="https://example.invalid/reference.jpg"></div></div>`;
    await page.route('https://example.invalid/**', r => r.abort());
    await page.route('https://jimeng.jianying.com/**', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body:
      `<div class="workspace-row-test workspace-row-active-test">默认创作</div><div class="workspace-row-test" onclick="document.querySelectorAll('.workspace-row-test').forEach(x=>x.classList.toggle('workspace-row-active-test',x===this));history.replaceState({},'', '?workspace=sidebar-paid');document.querySelector('#feed').innerHTML=${JSON.stringify(card).replaceAll('"', '&quot;')}"><span>原会话完成标题</span></div><button class="show-more-test" onclick="window.moreClicks++">更多</button><section id="feed"></section><script>window.moreClicks=0;</script>` }));
    await page.goto(task.submissionAttempt.pageUrl);
    assert.equal(await restoreGenerationWorkspace(page, task, { isCurrent: async () => true, verifyRecordReferences: async () => true,
      persist: async patch => { task.boundRecord = patch.boundRecord; task.automation.conversationLocator = patch.conversationLocator;
        task.automation.workPageFingerprint = patch.workPageFingerprint; return task; } }), true);
    assert.equal(await page.evaluate(() => moreClicks), 0); assert.equal(task.boundRecord.recordKey, 'sidebar-original');
  } finally { await browser.close(); }
});

test('切换会话时残留的同文旧卡不绑定；只认新会话实际加载的原结果', { timeout: 30000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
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
