import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { readTaskGenerationRecords, restoreGenerationWorkspace, readSubmissionWorkspaceName, captureSubmittedConversation } from './result-collection.mjs';
import { selectGenerationRecord, beginGenerationSubmission } from './generation-identity.mjs';

const task = () => ({ id: 'job_current', prompt: '完整且很长的视频提示词，包含台词及全部参考图映射', promptSha256: 'a'.repeat(64),
  referenceImages: [{ sha256: 'b'.repeat(64) }], createdAt: new Date(Date.now() - 1000).toISOString(),
  submissionAttempt: { version: 1, jobId: 'job_current', nonce: '12345678-1234-1234-1234-123456789abc',
    promptSha256: 'a'.repeat(64), baselineRecordKeys: ['old'], referenceSha256s: ['b'.repeat(64)],
    startedAt: new Date().toISOString(), pageUrl: 'https://jimeng.jianying.com/ai-tool/generate' },
  boundRecord: { recordKey: 'current', submissionNonce: '12345678-1234-1234-1234-123456789abc' } });

test('真实 DOM 回收：绑定 UUID 无需提示词全文或全部缩略图；不取同文旧片、编辑器或加载动画副本', { timeout: 90000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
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
    await page.evaluate(prompt => {
      const hidden=document.createElement('section');hidden.style.display='none';
      hidden.innerHTML='<div data-generated-record-key="cached-same-prompt" class="video-record-test"><p>'+prompt+'</p><video src="https://example.invalid/cached-old.mp4"></video></div>';
      document.body.append(hidden);
    }, task().prompt);
    assert.equal(selectGenerationRecord(unbound, await readTaskGenerationRecords(page, unbound)), null,
      'Delayed post-payment handoff must not bind a hidden same-prompt old result outside the current baseline');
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
    await assert.rejects(restoreGenerationWorkspace(page, unknown, { preferredName: '原提交会话' }), /IDENTITY_REQUIRED/);
    assert.deepEqual(await page.evaluate(() => window.visits), ['old', 'current'], 'unbound directional recovery must not navigate or bind by title');
    assert.equal(await restoreGenerationWorkspace(page, task(), { preferredName: '原提交会话' }), true);
    await assert.rejects(restoreGenerationWorkspace(page, task(), { preferredName: '不存在的会话' }), /BOUND_WORKSPACE_NOT_FOUND/);
    assert.deepEqual(await page.evaluate(() => window.visits), ['old'], 'wrong directional title cannot select another record');
    await assert.rejects(restoreGenerationWorkspace(page, { ...task(), submissionAttempt: { ...task().submissionAttempt, pageUrl: 'https://example.invalid/' } }), /不属于即梦/);
    assert.equal(await page.evaluate(() => window.visits.join(',')), 'old');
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
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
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
  assert.match(source, /const submissionNonce = randomUUID\(\)/);
  assert.match(source, /workspaceName, nonce: submissionNonce/);
  assert.match(source, /body: JSON\.stringify\(\{ leaseToken, nonce: submissionNonce \}\)/);
  assert.match(source, /await submissionPreflight\(\);\s+await submit\.click\(\)/);
  assert.match(source, /await submissionPreflight\(\);\s+await confirmation\.click\(\)/);
  assert.doesNotMatch(source, /未找到与任务提示词完全一致/);
  const submit = source.slice(source.indexOf('const submitted = await patchTask'), source.indexOf('if (command === "recover-submitted")'));
  assert.ok(submit.indexOf('captureSubmittedConversation') < submit.indexOf('releaseLease'), 'capture delayed result before release');
  assert.match(submit, /current\.submissionAttempt\?\.nonce === submissionAttempt\.nonce/);
});

test('提交后的异步会话/结果交接：先保存独立URL，再绑定迟到原UUID并命名；不再点击生成', { timeout: 90000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const { renameFreshTaskConversation } = await import('./task-conversation.mjs');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    const page = await browser.newPage();
    const original = task(); delete original.boundRecord;
    original.conversationTitle = '凤阙九死 E06 SH006 第九次变化';
    original.automation = { conversationWitness: { version: 1, jobId: original.id, beforeNames: ['默认创作', '旧剧情分组'],
      desiredName: `🤖 凤阙九死 E06SH006 · ${original.id}`, createdAt: new Date().toISOString(), reused: false },
      workPageFingerprint: 'https://jimeng.jianying.com/ai-tool/generate' };
    await page.route('https://jimeng.jianying.com/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <aside><div class="workspace-row-test">默认创作</div></aside><section id="feed"></section><section id="menu" hidden><button onclick="rename()">重命名</button></section><section id="dialog"></section>
      <button onclick="window.paid++">生成</button><script>window.paid=1;window.names=[];
      setTimeout(()=>{history.replaceState({},'', '?workspace=original-new');document.querySelector('aside').innerHTML+='<div class="workspace-row-test workspace-row-active-test"><span>古装剧情分镜拍摄要求</span><button aria-label="更多" onclick="document.querySelector(\\'#menu\\').hidden=false"></button></div>';},450);
      setTimeout(()=>{document.querySelector('#feed').innerHTML='<div class="video-record-test" data-generated-record-key="late-original"><p class="prompt-vizNeD">${original.prompt}</p></div>';},1200);
      function rename(){document.querySelector('.workspace-row-active-test span').innerHTML='<input maxlength="50" value="古装剧情分镜拍摄要求" onkeydown="if(event.key===\\'Enter\\')save(this.value)">'}
      function save(name){names.push(name);document.querySelector('.workspace-row-active-test span').textContent=name;document.querySelector('#dialog').innerHTML='';document.querySelector('#menu').hidden=true;}</script>` }));
    await page.goto(original.submissionAttempt.pageUrl);
    const attemptBefore = JSON.stringify(original.submissionAttempt), patches=[];
    const persist = async patch => {
      patches.push(patch); if(patch.boundRecord) original.boundRecord=patch.boundRecord;
      if(patch.workPageFingerprint) original.automation.workPageFingerprint=patch.workPageFingerprint;
      if(patch.conversationLocator) original.automation.conversationLocator=patch.conversationLocator;
      return original;
    };
    const result = await captureSubmittedConversation(page, original, { persist, isCurrent: async () => true, timeoutMs: 3500, intervalMs: 50 });
    assert.equal(result.bound, true);
    assert.ok(patches[0].workPageFingerprint.endsWith('workspace=original-new'));
    assert.equal(original.boundRecord.recordKey, 'late-original');
    assert.equal(original.boundRecord.submissionNonce, original.submissionAttempt.nonce);
    const receipt = await renameFreshTaskConversation(page, original, original.automation.conversationWitness, { afterSubmission: true });
    assert.equal(receipt.name, `🤖 凤阙九死 E06SH006 · ${original.id}`);
    assert.deepEqual(await page.evaluate(()=>names), [receipt.name]);
    assert.equal(await page.evaluate(()=>paid),1);
    assert.equal(JSON.stringify(original.submissionAttempt),attemptBefore);
    assert.equal(await restoreGenerationWorkspace(page, original),true,'original URL remains recoverable even if rename receipt response is lost');

    await page.goto(original.submissionAttempt.pageUrl);
    await assert.rejects(captureSubmittedConversation(page, original, { persist: async()=>{throw new Error('must not persist');}, isCurrent: async()=>false, timeoutMs:1 }), /INPUT_CHANGED/);
    const unbound=task();delete unbound.boundRecord;
    await page.setContent('<div class="workspace-row-test workspace-row-active-test">默认创作</div>');
    const pending=await captureSubmittedConversation(page, unbound, { persist: async()=>{throw new Error('must not guess');}, isCurrent: async()=>true, timeoutMs:1 });
    assert.equal(pending.pending,true);assert.equal(pending.pageUrl,undefined);assert.equal(unbound.boundRecord,undefined);
    const notSaved=task();delete notSaved.boundRecord;
    await page.setContent(`<div class="video-record-test" data-generated-record-key="new"><p>${notSaved.prompt}</p></div>`);
    await assert.rejects(captureSubmittedConversation(page, notSaved, { persist: async()=>notSaved, isCurrent: async()=>true, timeoutMs:1 }), /HANDOFF_NOT_SAVED/);

    const historyTask=task(); delete historyTask.boundRecord;
    historyTask.automation={conversationWitness:{...original.automation.conversationWitness,beforeNames:['旧剧情分组']}};
    await page.evaluate(()=>history.replaceState({},'', '?workspace=old-workspace'));
    await page.setContent(`<div class="workspace-row-test workspace-row-active-test">旧剧情分组</div><div class="video-record-test" data-generated-record-key="unrelated-new"><p>${historyTask.prompt}</p></div>`);
    const historical=await captureSubmittedConversation(page,historyTask,{persist:async()=>{throw new Error('must not bind history');},isCurrent:async()=>true,timeoutMs:1});
    assert.equal(historical.pending,true);assert.equal(historyTask.boundRecord,undefined);assert.equal(historical.pageUrl,undefined);

    const ambiguous=task();delete ambiguous.boundRecord;
    await page.setContent(`<div class="video-record-test" data-generated-record-key="one"><p>${ambiguous.prompt}</p></div><div class="video-record-test" data-generated-record-key="two"><p>${ambiguous.prompt}</p></div>`);
    await assert.rejects(captureSubmittedConversation(page,ambiguous,{persist:async()=>{throw new Error('must not guess');},isCurrent:async()=>true,timeoutMs:1}),/RESULT_AMBIGUOUS/);

    const switched=task();delete switched.boundRecord;
    switched.automation={conversationWitness:original.automation.conversationWitness};
    await page.evaluate(()=>history.replaceState({},'', '?workspace=first-new'));
    await page.setContent('<div class="workspace-row-test workspace-row-active-test">新提交对话</div>');
    await assert.rejects(captureSubmittedConversation(page,switched,{isCurrent:async()=>true,timeoutMs:1000,intervalMs:1,persist:async patch=>{
      switched.automation.workPageFingerprint=patch.workPageFingerprint;
      switched.automation.conversationLocator=patch.conversationLocator;
      await page.evaluate(()=>history.replaceState({},'', '?workspace=other'));
      return switched;
    }}),/INPUT_CHANGED/);
  } finally { await browser.close(); }
});

test('首页提交停留原URL：仅接回付费后唯一新增会话，迟到记录核对提示词与参考图；旧片、歧义和丢租约不得绑定', { timeout: 90000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    const page = await browser.newPage();
    await page.route('https://jimeng.jianying.com/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<html></html>' }));
    async function scenario({ extraName = false, referenceCount = 1, promptMatch = true, oldCard = false, stale = false, current = true, beforeSnapshot = true, delay = 200, privateUrl = true, staleWorkspace = false, routeOnlyClick = false, cancelAfterRoute = false, privateSubmission = false } = {}) {
      const original = task(); delete original.boundRecord;
      original.submissionAttempt.pageUrl = 'https://jimeng.jianying.com/ai-tool/home?type=video' + (staleWorkspace ? '&workspace=previous-workspace' : '');
      if (privateSubmission) original.submissionAttempt.pageUrl = 'https://jimeng.jianying.com/ai-tool/generate?workspace=original-private';
      original.submittedAt = new Date(Date.now() - (stale ? 180000 : 1000)).toISOString();
      original.submissionAttempt.baselineRecordKeys = [];
      original.automation = { conversationWitness: { version: 1, jobId: original.id, reused: false, beforeNames: ['默认创作', '旧剧情分组'], desiredName: `🤖 视频任务 · ${original.id}` } };
      await page.goto(original.submissionAttempt.pageUrl);
      const card = (key, text = original.prompt) => `<div class="video-record-test" data-generated-record-key="${key}"><p>${text}</p><div class="record-reference-test" style="--reference-count:${referenceCount}"></div></div>`;
      await page.setContent(`<aside><div class="workspace-row-test">默认创作</div><div class="workspace-row-test">旧剧情分组</div><div class="workspace-row-test">准备期间已有的对话</div>
        <div class="workspace-row-test" id="fresh" onclick="openFresh()">仓库落门对峙视频生成指令</div>${extraName ? '<div class="workspace-row-test">另一新会话</div>' : ''}</aside>
        <section id="feed">${oldCard ? card('old-before-navigation') : ''}</section><button onclick="paid++">生成</button>
        <script>window.paid=1;window.visits=[];function openFresh(){visits.push('fresh');${routeOnlyClick ? "if(location.pathname==='/ai-tool/home'){history.replaceState({},'', '/ai-tool/generate');return;}" : ''}document.querySelector('#fresh').classList.add('workspace-row-active-test');${privateUrl ? "history.replaceState({},'', '/ai-tool/generate?workspace=new-private');" : ''}setTimeout(()=>{document.querySelector('#feed').innerHTML=${JSON.stringify(card('actual-original', promptMatch ? original.prompt : '别的提示词'))}},${delay});}</script>`);
      const attempt = JSON.stringify(original.submissionAttempt), patches=[];
      const result = await captureSubmittedConversation(page, original, {
        ...(beforeSnapshot ? { beforeNames: ['默认创作', '旧剧情分组', '准备期间已有的对话'] } : {}),
        timeoutMs: 650, intervalMs: 20, isCurrent: async () => current && (!cancelAfterRoute || new URL(page.url()).pathname !== '/ai-tool/generate'),
        persist: async patch => { patches.push(patch); if(patch.boundRecord) original.boundRecord=patch.boundRecord;
          if(patch.workPageFingerprint) original.automation.workPageFingerprint=patch.workPageFingerprint;
          if(patch.conversationLocator) original.automation.conversationLocator=patch.conversationLocator; return original; },
      });
      assert.equal(JSON.stringify(original.submissionAttempt), attempt);
      assert.equal(await page.evaluate(()=>paid),1);
      return {result,original,patches,visits:await page.evaluate(()=>visits)};
    }
    for (const options of [{}, {oldCard:true}, {delay:400}]) {
      const {result,original,patches,visits}=await scenario(options);
      assert.equal(result.bound,true); assert.equal(original.boundRecord.recordKey,'actual-original');
      assert.equal(original.boundRecord.submissionNonce,original.submissionAttempt.nonce);
      assert(patches.length>=2); assert.equal(patches[0].conversationLocator.name,'仓库落门对峙视频生成指令');
      assert.match(original.automation.conversationLocator.pageUrl,/workspace=new-private$/);
      assert.deepEqual(visits,['fresh']);
    }
    for (const routeOnlyClick of [false, true]) {
      const {result,original,patches,visits}=await scenario({staleWorkspace:true,routeOnlyClick});
      assert.equal(result.bound,true,'Home 的旧 workspace 参数不能阻止接回原付费后新增会话');
      assert.equal(original.boundRecord.recordKey,'actual-original');
      assert.equal(original.automation.conversationLocator.pageUrl,'https://jimeng.jianying.com/ai-tool/generate?workspace=new-private');
      assert.equal(patches[0].conversationLocator.pageUrl,undefined,'先记录原付款后新标题，再切换页面');
      assert.deepEqual(visits,routeOnlyClick?['fresh','fresh']:['fresh']);
    }
    const unchangedHome = await scenario({staleWorkspace:true,privateUrl:false});
    assert.equal(unchangedHome.result.bound,true);
    assert.equal(unchangedHome.original.automation.conversationLocator.pageUrl,undefined,'Home 残留地址不能保存为新会话定位回执');
    assert.equal(unchangedHome.original.automation.workPageFingerprint,undefined);
    const privateOrigin = await scenario({privateSubmission:true});
    assert.equal(privateOrigin.result.bound,false,'真实私有会话提交仍不能靠新增标题猜测归属');
    assert.deepEqual(privateOrigin.visits,[]);
    await assert.rejects(scenario({staleWorkspace:true,routeOnlyClick:true,cancelAfterRoute:true}),/INPUT_CHANGED/);
    assert.deepEqual(await page.evaluate(()=>visits),['fresh'],'路由挂载后取消，不能再点击第二次');
    assert.equal(await page.evaluate(()=>paid),1);
    const generic = await scenario({ privateUrl: false, oldCard: true });
    assert.equal(generic.result.bound, true, 'new exact card in the witnessed fresh row must bind without a private URL');
    assert.equal(generic.original.boundRecord.recordKey, 'actual-original');
    assert.equal(generic.original.automation.conversationLocator.pageUrl, undefined);
    assert.equal(generic.result.pending, undefined);
    const savedAttempt = JSON.stringify(generic.original.submissionAttempt);
    // The platform can rename the placeholder before the collecting process
    // starts. UUID authority retains the current feed without navigating home.
    await page.evaluate(() => document.querySelector('#fresh').textContent = '平台更新的自动标题');
    assert.equal(await restoreGenerationWorkspace(page, generic.original), true);
    assert.equal(JSON.stringify(generic.original.submissionAttempt), savedAttempt);
    assert.equal(await page.evaluate(() => paid), 1);
    assert.deepEqual(await page.evaluate(() => visits), ['fresh']);
    for (const options of [{referenceCount:0}, {promptMatch:false}, {stale:true}, {beforeSnapshot:false}]) {
      const {result,original,patches,visits}=await scenario(options);
      assert.equal(result.pending,true); assert.equal(original.boundRecord,undefined);
      if(options.stale||options.beforeSnapshot===false)assert.equal(patches.length,0);
      if(options.stale||options.beforeSnapshot===false) assert.deepEqual(visits,[]);
    }
    for (const options of [{referenceCount:0}, {promptMatch:false}, {stale:true}, {beforeSnapshot:false}]) {
      const {result,original}=await scenario({...options, privateUrl:false});
      assert.equal(result.pending,true);assert.equal(original.boundRecord,undefined);
    }
    await assert.rejects(scenario({extraName:true}),/CONVERSATION_AMBIGUOUS/);
    assert.deepEqual(await page.evaluate(()=>visits),[]);
    await assert.rejects(scenario({current:false}),/INPUT_CHANGED/);
    assert.deepEqual(await page.evaluate(()=>visits),[]);
  } finally { await browser.close(); }
});

test('持久交接跨进程恢复：先存新标题及URL，慢记录不丢失；原UUID回收不依赖重命名，取消后不再切会话', { timeout: 90000 }, async () => {
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});
 try{
  const page=await browser.newPage();const original=task();delete original.boundRecord;
  original.submittedAt=new Date().toISOString();original.submissionAttempt.baselineRecordKeys=[];
  original.automation={conversationWitness:{version:1,jobId:original.id,reused:false,beforeNames:['默认创作'],desiredName:`🤖 视频任务 · ${original.id}`}};
  const html=`<aside><div class="workspace-row-test">默认创作</div><div id="fresh" class="workspace-row-test" onclick="visits++;this.classList.add('workspace-row-active-test');history.replaceState({},'', '?workspace=durable')">网站自动标题</div></aside><div id="feed"></div><script>window.visits=0;</script>`;
  await page.route('https://jimeng.jianying.com/**',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:html}));
  await page.goto(original.submissionAttempt.pageUrl);
  const receipt=JSON.stringify(original.submissionAttempt),persist=async patch=>{original.automation={...original.automation,...Object.fromEntries(Object.entries(patch).filter(([key])=>key!=='boundRecord'))};if(patch.boundRecord)original.boundRecord=patch.boundRecord;return original;};
  const result=await captureSubmittedConversation(page,original,{persist,isCurrent:async()=>true,beforeNames:['默认创作'],timeoutMs:1500,intervalMs:10});
  assert.equal(result.pending,true);assert.equal(original.boundRecord,undefined);assert.equal(original.automation.conversationLocator.name,'网站自动标题');
  assert.match(original.automation.conversationLocator.pageUrl,/workspace=durable$/);
  const restarted=JSON.parse(JSON.stringify(original));
  restarted.automation.conversationWorkspace={version:1,jobId:restarted.id,name:`🤖 视频任务 · ${restarted.id}`,pageUrl:'https://jimeng.jianying.com/ai-tool/generate?workspace=before-payment',verifiedAt:new Date().toISOString()};
  assert.equal(await restoreGenerationWorkspace(page,restarted),true);assert.match(page.url(),/workspace=durable$/);
  delete restarted.automation.conversationWorkspace;
  // A crash after title persistence but before the click leaves a locator without URL.
  delete restarted.automation.conversationLocator.pageUrl;delete restarted.automation.workPageFingerprint;
  assert.equal(await restoreGenerationWorkspace(page,restarted,{isCurrent:async()=>true,persist:async patch=>{restarted.automation={...restarted.automation,...patch};return restarted;}}),true);
  assert.match(restarted.automation.conversationLocator.pageUrl,/workspace=durable$/);
  restarted.boundRecord={recordKey:'late-uuid',submissionNonce:restarted.submissionAttempt.nonce};
  await page.unroute('https://jimeng.jianying.com/**');await page.route('https://jimeng.jianying.com/**',r=>r.fulfill({contentType:'text/html',body:'<div class="workspace-row-test workspace-row-active-test">改过的任意标题</div><div data-generated-record-key="late-uuid">折叠内容</div>'}));
  assert.equal(await restoreGenerationWorkspace(page,restarted),true);assert.equal(JSON.stringify(restarted.submissionAttempt),receipt);
  await assert.rejects(restoreGenerationWorkspace(page,{...restarted,automation:{...restarted.automation,conversationLocator:{...restarted.automation.conversationLocator,submissionNonce:'foreign'}}}),/IDENTITY_MISMATCH/);
  await page.unroute('https://jimeng.jianying.com/**');await page.route('https://jimeng.jianying.com/**',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:html}));await page.goto(original.submissionAttempt.pageUrl);
  const cancelled=task();delete cancelled.boundRecord;cancelled.submittedAt=original.submittedAt;cancelled.submissionAttempt.baselineRecordKeys=[];cancelled.automation={conversationWitness:original.automation.conversationWitness};let current=true;
  await assert.rejects(captureSubmittedConversation(page,cancelled,{beforeNames:['默认创作'],isCurrent:async()=>current,timeoutMs:150,persist:async patch=>{cancelled.automation={...cancelled.automation,...patch};current=false;return cancelled;}}),/INPUT_CHANGED/);
  assert.equal(await page.evaluate(()=>visits),0);
 }finally{await browser.close();}
});

test('重试进程只用原付费前列表恢复新会话；旧标题/错提示词不得绑定，付费回执保持不变', {timeout:90000},async()=>{
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});
 try{
  const page=await browser.newPage();
  for(const matching of [false,true]){
   const original=task();delete original.boundRecord;original.submittedAt=new Date(Date.now()-180000).toISOString();
   original.submissionAttempt.baselineRecordKeys=[];original.submissionAttempt.workspaceNames=['默认创作','旧对话'];
   original.automation={conversationWitness:{version:1,jobId:original.id,reused:false,beforeNames:['默认创作','旧对话'],desiredName:`🤖 视频任务 · ${original.id}`}};
   const html=`<div class="workspace-row-test">默认创作</div><div class="workspace-row-test">旧对话</div><div class="workspace-row-test" onclick="loadFresh(this)">新平台标题</div><div id="feed"></div><script>function loadFresh(row){row.classList.add('workspace-row-active-test');history.replaceState({},'', '?workspace=recovered');document.querySelector('#feed').innerHTML=${JSON.stringify('<div class="video-record-test" data-generated-record-key="recovered-uuid"><p>'+(matching?original.prompt:'其他视频')+'</p><div class="record-reference-test" style="--reference-count:1"></div></div>')};}</script>`;
   await page.unroute('https://jimeng.jianying.com/**');await page.route('https://jimeng.jianying.com/**',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:html}));await page.goto(original.submissionAttempt.pageUrl);
   const receipt=JSON.stringify(original.submissionAttempt),patches=[];
   const result=await captureSubmittedConversation(page,original,{recovering:true,beforeNames:original.submissionAttempt.workspaceNames,isCurrent:async()=>true,timeoutMs:200,intervalMs:10,persist:async patch=>{patches.push(patch);original.automation={...original.automation,...Object.fromEntries(Object.entries(patch).filter(([k])=>k!=='boundRecord'))};if(patch.boundRecord)original.boundRecord=patch.boundRecord;return original;}});
   assert.equal(JSON.stringify(original.submissionAttempt),receipt);
   if(matching){assert.equal(result.bound,true);assert.equal(original.boundRecord.recordKey,'recovered-uuid');assert.match(original.automation.conversationLocator.pageUrl,/workspace=recovered$/);}
   else{assert.equal(result.pending,true);assert.equal(patches.length,0);assert.equal(original.boundRecord,undefined);}
  }
 }finally{await browser.close();}
});

test('原记录明确拒绝立即终止；错记录、未完成副本、真实视频和提示词引述仍等待', { timeout: 90000 }, async () => {
  const { readBoundResultRefusal } = await import('./platform-failure.mjs');
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    const page = await browser.newPage(); await page.route('**/*', route => route.abort());
    const text = '你上传的图片不符合平台规则，请修改后重试';
    const card = body => '<div data-generated-record-key="current" data-generated-record-handoff-key="handoff">'+body+'</div>';
    const rejected = '<div class="error-tips-PkDrXW"><div class="error-tips-text-EZGM86">'+text+'</div><button>重新编辑</button><button>重新生成</button></div>';
    const read = async html => { await page.setContent(html); return page.evaluate(readBoundResultRefusal, { recordKey: 'current', handoffKey: 'handoff' }); };
    assert.equal((await read(card(rejected))).code, 'JIMENG_REFERENCE_POLICY_REJECTED');
    assert.equal((await read(card('<div data-ccfmp-feed-data-status="error">生成的视频里包含受版权保护元素</div>'))).code, 'JIMENG_VIDEO_COPYRIGHT_REJECTED');
    for (const [name,html] of [
      ['wrong record',card(rejected).replace('key="current"','key="other"')],
      ['wrong handoff',card(rejected).replace('key="handoff"','key="other"')],
      ['hidden', '<section style="display:none">'+card(rejected)+'</section>'],
      ['composer', '<section class="ProseMirror">'+card(rejected)+'</section>'],
      ['quoted prompt', card('<div class="prompt-value-container-test">'+rejected+'</div>')],
      ['unknown provider error', card(rejected.replace(text,'网络错误，请稍后重试'))],
      ['pending copy', card(rejected)+card('<div data-ccfmp-feed-data-status="processing">生成中</div>')],
      ['playable copy', card(rejected)+card('<video src="https://example.invalid/current.mp4"></video>')],
      ['pending animation', card(rejected)+card('<div class="generating-test">生成中</div>')],
      ['hidden refusal with visible pending', '<section style="display:none">'+card(rejected)+'</section>'+card('生成中')],
    ]) assert.equal(await read(html), null, name);
  } finally { await browser.close(); }
});
