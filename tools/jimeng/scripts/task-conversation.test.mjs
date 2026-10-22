import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { taskConversationTitle, persistedTaskConversationTitle, startFreshTaskConversation, renameFreshTaskConversation, verifyNamedTaskConversation, readCurrentGeneratedRecordKeys } from './task-conversation.mjs';

test('对话名称保留剧集镜号和完整任务编号；同镜重生和多剧不共名', () => {
  const task = { id: 'job_A1234567', conversationTitle: 'E05 SH003 供出茶楼' };
  const name = taskConversationTitle(task, '凤阙九死');
  assert.match(name, /凤阙九死 E05SH003/u);
  assert.doesNotMatch(name, /供出茶楼/u);
  assert.ok(name.endsWith(task.id));
  assert.notEqual(name, taskConversationTitle({ ...task, id: 'job_B1234567' }, '凤阙九死'));
  assert.notEqual(name, taskConversationTitle(task, '流放垃圾星'));
  assert.ok(taskConversationTitle({ ...task, conversationTitle: '镜头'.repeat(100) }).length <= 50);
  assert.match(taskConversationTitle({ ...task, conversationTitle: `${'超长剧名'.repeat(20)} E34 SH007 结尾` }), /E34SH007/u);
  const structured = { ...task, conversationTitle: '模型给出的剧情标题', options: { jimengConversationIdentity: {
    version: 1, dramaTitle: '凤阙九死', episodeCode: 'E01', shotCode: 'SH005' } } };
  assert.equal(taskConversationTitle(structured), '🤖 凤阙九死 E01SH005 · job_A1234567');
  assert.doesNotMatch(taskConversationTitle(structured), /剧情标题/);
  assert.doesNotMatch(taskConversationTitle({ ...task, conversationTitle: '剧情'.repeat(80) }), /剧情/);
  const legacyName = '🤖 凤阙九死 E05 SH003 供出茶楼 · job_A1234567';
  assert.equal(persistedTaskConversationTitle({ ...task, automation: { conversationWitness: { jobId: task.id, desiredName: legacyName } } }), legacyName);
  assert.equal(persistedTaskConversationTitle({ ...task, automation: { conversationWitness: { jobId: 'job_foreign', desiredName: legacyName } } }), taskConversationTitle(task));
});

test('隔离 DOM 命名：从创作进入，仅改新独立对话；共享默认/历史/已付费拒绝', { timeout: 90000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    const task = { id: 'job_A1234567', conversationTitle: '凤阙九死 E05 SH003 供出茶楼' };
    const page = await browser.newPage();
    await page.route('https://jimeng.jianying.com/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <button onclick="create()">创作</button><aside><div class="workspace-row-test workspace-row-active-test">默认创作</div><div class="workspace-row-test">别的任务</div></aside>
      <section id="editor" contenteditable="true"></section><section id="menu" hidden><button onclick="rename()">重命名</button><button onclick="window.deleted=true">删除</button></section><section id="dialog"></section>
      <script>window.deleted=false;window.saved=[];window.menuOpens=0;window.inlineRename=false;function create(){document.querySelectorAll('.workspace-row-active-test').forEach(row=>row.classList.remove('workspace-row-active-test'));const row=document.createElement('div');row.className='workspace-row-test workspace-row-active-test';row.innerHTML='<span>新对话</span><button aria-label="更多" onclick="menuOpens++;document.querySelector(\\'#menu\\').hidden=false"><svg><circle/></svg></button>';document.querySelector('aside').append(row);history.replaceState({},'', '?workspace=owned-A');}function rename(){const field='<input maxlength="50" value="新对话" onkeydown="if(event.key===\\'Enter\\')save(this.value)">';document.querySelector(inlineRename?'.workspace-row-active-test span':'#dialog').innerHTML=field;}function save(name){saved.push(name);document.querySelector('.workspace-row-active-test span').textContent=name;document.querySelector('#dialog').innerHTML='';document.querySelector('#menu').hidden=true;}</script>` }));
    await page.goto('https://jimeng.jianying.com/ai-tool/generate');
    const fixture = await page.content();
    const pageB = await browser.newPage();
    await pageB.route('https://jimeng.jianying.com/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: fixture }));
    await pageB.goto('https://jimeng.jianying.com/ai-tool/generate');
    const taskB = { id: 'job_B1234567', conversationTitle: '垃圾星 E34 SH003 另一个任务', workerSlot: 'B' };
    const witnessB = await startFreshTaskConversation(pageB, taskB);
    await pageB.evaluate(() => { inlineRename=true; });
    const witness = await startFreshTaskConversation(page, task);
    assert.deepEqual(witness.beforeNames, ['默认创作', '别的任务']);
    const [renamed, renamedB] = await Promise.all([renameFreshTaskConversation(page, task, witness), renameFreshTaskConversation(pageB, taskB, witnessB)]);
    assert.notEqual(renamed.name, renamedB.name, 'parallel A/B tasks have separate names');
    assert.deepEqual(await pageB.evaluate(() => saved), [renamedB.name]);
    assert.equal(renamed.name, taskConversationTitle(task));
    assert.equal(new URL(renamed.pageUrl).searchParams.get('workspace'), 'owned-A');
    assert.deepEqual(await page.evaluate(() => saved), [renamed.name]);
    assert.equal(await page.evaluate(() => deleted), false);
    const opens = await page.evaluate(() => menuOpens);
    assert.equal((await renameFreshTaskConversation(page, task, witness)).name, renamed.name);
    assert.equal(await page.evaluate(() => menuOpens), opens, 'same task naming is idempotent');
    const reused = await startFreshTaskConversation(page, task);
    assert.equal(reused.reused, true, 'unsubmitted retry reuses only its full job-ID conversation');
    assert.equal(await page.locator('[class*="workspace-row-"]').count(), 3, 'retry does not create a second conversation');
    assert.equal(await verifyNamedTaskConversation(page, task, renamed), renamed.name);
    await assert.rejects(startFreshTaskConversation(page, { ...task, submittedAt: new Date().toISOString() }), /ALREADY_SUBMITTED/);
    await assert.rejects(renameFreshTaskConversation(page, { ...task, submissionAttempt: {} }, witness), /ALREADY_SUBMITTED/);
    await page.evaluate(() => { document.querySelector('.workspace-row-active-test span').textContent='默认创作'; });
    await assert.rejects(renameFreshTaskConversation(page, task, witness), /SHARED_WORKSPACE/);
    await page.evaluate(() => { document.querySelector('.workspace-row-active-test span').textContent='别的任务'; });
    await assert.rejects(renameFreshTaskConversation(page, task, witness), /EXISTING_CONVERSATION/);
    assert.equal(await page.evaluate(() => menuOpens), opens, 'reject before touching unrelated menus');
    await page.evaluate(() => { document.querySelector('.workspace-row-active-test span').textContent='新对话'; });
    await assert.rejects(renameFreshTaskConversation(page, task, witness, { isCurrent: async () => false }), /INPUT_CHANGED/);
    assert.equal(await page.evaluate(() => menuOpens), opens, 'cancelled task does not open menu');
    const paid = { ...task, submissionAttempt: { nonce: 'original-nonce' }, boundRecord: { recordKey: 'original-uuid', submissionNonce: 'original-nonce' } };
    await page.evaluate(() => { const record=document.createElement('div'); record.dataset.generatedRecordKey='original-uuid';record.textContent='Original generated video';document.body.append(record); });
    const paidProof = await renameFreshTaskConversation(page, paid, witness, { afterSubmission: true });
    assert.equal(paidProof.recordKey, 'original-uuid');
    assert.equal(paidProof.submissionNonce, 'original-nonce');
    assert.equal(paidProof.name, renamed.name);
    await page.evaluate(() => { const record=document.createElement('div');record.dataset.generatedRecordKey='foreign-uuid';record.textContent='Foreign generated video';document.body.append(record); });
    await assert.rejects(renameFreshTaskConversation(page, paid, witness, { afterSubmission: true }), /EXISTING_RECORDS/);
    await page.evaluate(() => { document.querySelector('.workspace-row-active-test span').textContent='默认创作'; });
    await assert.rejects(verifyNamedTaskConversation(page, task, paidProof), /CONVERSATION_CHANGED/);
    await assert.rejects(renameFreshTaskConversation(page, paid, witness, { afterSubmission: true }), /SHARED_WORKSPACE/);
    const legacyName = '🤖 凤阙九死 E05 SH003 供出茶楼 · job_A1234567';
    const legacyWitness = { ...witness, desiredName: legacyName };
    const legacy = { ...paid, automation: { conversationWitness: legacyWitness } };
    await page.evaluate(() => {
      document.querySelector('.workspace-row-active-test span').textContent='新对话';
      document.querySelector('[data-generated-record-key="foreign-uuid"]').remove();
    });
    assert.equal((await renameFreshTaskConversation(page, legacy, legacyWitness, { afterSubmission: true })).name, legacyName,
      'historical paid witness remains valid; do not reinterpret its immutable name');
    assert.equal(await page.evaluate(() => deleted), false);
  } finally { await browser.close(); }
});

test('改版重命名入口不可用只延后列表整理；原会话回收仍按UUID，取消后不点击或保存', {timeout:90000},async()=>{
 const {nameTaskConversationIfAvailable}=await import('./task-conversation.mjs');
 const {restoreGenerationWorkspace}=await import('./result-collection.mjs');
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});
 try{
  const page=await browser.newPage();const current={id:'job_optional',conversationTitle:'凤阙 E01SH001',referenceImages:[],prompt:'text',promptSha256:'a'.repeat(64)};
  const witness={version:1,jobId:current.id,beforeNames:['默认创作'],desiredName:`🤖 凤阙 E01SH001 · ${current.id}`};
  await page.route('https://jimeng.jianying.com/**',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:'<div class="workspace-row-test workspace-row-active-test">自动标题</div><button onclick="paid++">生成</button><script>window.paid=0</script>'}));
  await page.goto('https://jimeng.jianying.com/ai-tool/generate?workspace=optional');
  const pre=await nameTaskConversationIfAvailable(page,current,witness,{isCurrent:async()=>true});assert.equal(pre.named,false);assert.match(pre.reason,/MENU_UNCERTAIN/);assert.equal(await page.evaluate(()=>paid),0);
  current.submissionAttempt={jobId:current.id,nonce:'paid-original',pageUrl:page.url(),promptSha256:current.promptSha256,baselineRecordKeys:[]};current.boundRecord={recordKey:'own-uuid',submissionNonce:'paid-original'};
  current.automation={conversationLocator:{version:1,jobId:current.id,submissionNonce:'paid-original',name:'自动标题',pageUrl:page.url()}};
  await page.unroute('https://jimeng.jianying.com/**');await page.route('https://jimeng.jianying.com/**',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:'<div class="workspace-row-test workspace-row-active-test">自动标题</div><div data-generated-record-key="own-uuid">原视频</div>'}));await page.goto(page.url());
  assert.equal((await nameTaskConversationIfAvailable(page,current,witness,{afterSubmission:true,isCurrent:async()=>true})).named,false);
  assert.equal(await restoreGenerationWorkspace(page,current),true);
  await assert.rejects(nameTaskConversationIfAvailable(page,current,witness,{afterSubmission:true,isCurrent:async()=>false}),/INPUT_CHANGED/);
 }finally{await browser.close();}
});

test('生产控制器命名贯穿新建、提交与原任务回收；预付费命名不设置已提交检查点', () => {
  const source = readFileSync(new URL('./chrome-takeover.mjs', import.meta.url), 'utf8');
  assert.match(source, /ensureNewConversation\(page, task, kernelApi, jobId\)/);
  assert.match(source, /conversationWitness: conversation\.witness/);
  assert.match(source, /await verifyNamedTaskConversation\(page, task, task\.automation\.conversationWorkspace\)/);
  assert.match(source, /nameTaskConversation\(page, task, kernelApi, jobId, leaseToken, true\)/);
  const nameFunction = source.slice(source.indexOf('async function nameTaskConversation'), source.indexOf('async function submitReadiness'));
  assert.doesNotMatch(nameFunction, /automationCheckpoint:\s*"conversation_renamed"/);
  assert.match(nameFunction, /current\.automation\?\.lease\?\.token !== leaseToken/);
  assert.match(nameFunction, /afterSubmission.*second submission/s);
});

test('首页正文的创作文字不冒充按钮；延迟加载、重复按钮、取消均有界处理', {timeout:90000}, async()=>{
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});
 try{
  const page=await browser.newPage();
  await page.route('https://jimeng.jianying.com/**',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:`
   <h1>今天想要<span>创作</span>什么？</h1><aside><div class="workspace-row-fixture">默认创作</div></aside>
   <section contenteditable="true"></section><script>window.created=0;window.paid=0;
   setTimeout(()=>{const b=document.createElement('button');b.innerHTML='<span>创作</span>';b.onclick=()=>{created++;history.replaceState({},'', '?workspace=new-owned');};document.body.append(b);},300);</script>`}));
  await page.goto('https://jimeng.jianying.com/ai-tool/home?type=video');
  const t={id:'job_home_creation',conversationTitle:'凤阙九死 E06SH005'};
  const witness=await startFreshTaskConversation(page,t);
  assert.equal(witness.jobId,t.id);assert.equal(await page.evaluate(()=>created),1);
  assert.equal(await page.getByText('创作',{exact:true}).and(page.locator(':visible')).count(),2,'Actual home-page failure reproduced');
  assert.equal(await page.evaluate(()=>paid),0);
  await page.evaluate(()=>document.body.append(document.querySelector('button').cloneNode(true)));
  await assert.rejects(startFreshTaskConversation(page,t),/创作按钮匹配 2 个/);
  assert.equal(await page.evaluate(()=>created),1,'Ambiguity never clicks');
  await assert.rejects(startFreshTaskConversation(page,t,{isCurrent:async()=>false}),/INPUT_CHANGED/);
  assert.equal(await page.evaluate(()=>created),1,'Cancellation never clicks');
 }finally{await browser.close();}
});

test('付费边界与新建检查统一当前画面；同提示词隐藏旧片不误绑定新结果', {timeout:90000}, async()=>{
 const source=readFileSync(new URL('./chrome-takeover.mjs',import.meta.url),'utf8');
 const submit=source.slice(source.indexOf('const baselineRecordKeys ='),source.indexOf('const workspaceName =',source.indexOf('const baselineRecordKeys =')));
 assert.match(submit,/await readCurrentGeneratedRecordKeys\(page\)/);
 assert.doesNotMatch(submit,/querySelectorAll/,'Paid boundary must not reintroduce a raw cached DOM query');
 // Exercise the actual controller matcher without starting its CLI main or
 // contacting production. Its function is deliberately closure-free.
 const matcherSource=source.slice(source.indexOf('async function hasSubmittedRecord('),source.indexOf('async function releaseLease('));
 const match=Function(`return (${matcherSource.trim()})`)();
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});
 try{
  const page=await browser.newPage(),prompt='The identical original video prompt must never bind cached old video';
  await page.setContent(`<section style="display:none"><div class="video-record-test" data-generated-record-key="cached-old"><p>${prompt}</p><video></video></div></section><div class="video-record-test" data-generated-record-key="composer"><div class="ProseMirror">${prompt}</div></div>`);
  assert.deepEqual(await readCurrentGeneratedRecordKeys(page),[]);
  assert.deepEqual((await match(page,prompt)).exactHits,[],'Hidden same-prompt result is not current submission evidence');
  assert.equal(await page.locator('[data-generated-record-key="cached-old"]').count(),1,'Never delete previous originals');
  await page.evaluate(p=>{const r=document.createElement('div');r.className='video-record-test';r.dataset.generatedRecordKey='current-original';r.innerHTML='<p>'+p+'</p><video></video>';document.body.append(r);},prompt);
  assert.deepEqual(await readCurrentGeneratedRecordKeys(page),['current-original']);
  assert.deepEqual((await match(page,prompt)).exactHits.map(r=>r.recordKey),['current-original']);
  await page.evaluate(()=>{const r=document.querySelector('[data-generated-record-key="current-original"]');r.style.position='absolute';r.style.top='5000px';});
  assert.deepEqual(await readCurrentGeneratedRecordKeys(page),['current-original'],'Offscreen rendered history must still block foreign submission');
  assert.equal((await match(page,prompt)).exactHitCount,1);
  await page.evaluate(()=>document.querySelector('[data-generated-record-key="current-original"]').style.visibility='hidden');
  assert.deepEqual(await readCurrentGeneratedRecordKeys(page),[]);
  assert.equal((await match(page,prompt)).exactHitCount,0);
 }finally{await browser.close();}
});

test('复用编辑器的异步清空不误报历史污染；真正历史、取消和已提交仍拦截', {timeout:90000}, async()=>{
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});
 try{
  const page=await browser.newPage();
  const task={id:'job_async_fresh',conversationTitle:'凤阙 E06SH005'};
  const setup=async(remove=true)=>page.setContent(`<button onclick="window.created++;${remove ? "setTimeout(()=>document.querySelector('[data-generated-record-key]').remove(),250)" : ''}">创作</button><section contenteditable="true"></section><div data-generated-record-key="old-result">历史视频</div><script>window.created=0</script>`);
  await setup();
  await startFreshTaskConversation(page,task,{freshnessTimeout:1500});
  assert.equal(await page.evaluate(()=>created),1);
  await setup(false);
  await assert.rejects(startFreshTaskConversation(page,task,{freshnessTimeout:300}),/CREATE_NOT_FRESH/);
  assert.equal(await page.locator('[data-generated-record-key]').count(),1,'History never deleted by automation');
  await page.evaluate(()=>{const cached=document.createElement('section');cached.style.display='none';document.querySelector('[data-generated-record-key]').replaceWith(cached);cached.innerHTML='<div data-generated-record-key="cached-original">Hidden original video</div>';});
  await startFreshTaskConversation(page,task,{freshnessTimeout:300});
  assert.equal(await page.locator('[data-generated-record-key]').count(),1,'Hidden route cache is retained, never deleted');
  await page.evaluate(()=>{document.querySelector('section[style]').style.display='block';document.querySelector('section[style]').style.position='absolute';document.querySelector('section[style]').style.top='5000px';});
  await assert.rejects(startFreshTaskConversation(page,task,{freshnessTimeout:300}),/CREATE_NOT_FRESH/,'Offscreen but rendered history is still a foreign record');
  await setup(); let checks=0;
  await assert.rejects(startFreshTaskConversation(page,task,{isCurrent:async()=>++checks<3,freshnessTimeout:1500}),/INPUT_CHANGED/);
  await assert.rejects(startFreshTaskConversation(page,{...task,submissionAttempt:{nonce:'paid'}}),/ALREADY_SUBMITTED/);
 }finally{await browser.close();}
});
