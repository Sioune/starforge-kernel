import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { taskConversationTitle, persistedTaskConversationTitle, startFreshTaskConversation, renameFreshTaskConversation, verifyNamedTaskConversation } from './task-conversation.mjs';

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

test('隔离 DOM 命名：从创作进入，仅改新独立对话；共享默认/历史/已付费拒绝', { timeout: 30000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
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
    await page.evaluate(() => { const record=document.createElement('div'); record.dataset.generatedRecordKey='original-uuid';document.body.append(record); });
    const paidProof = await renameFreshTaskConversation(page, paid, witness, { afterSubmission: true });
    assert.equal(paidProof.recordKey, 'original-uuid');
    assert.equal(paidProof.submissionNonce, 'original-nonce');
    assert.equal(paidProof.name, renamed.name);
    await page.evaluate(() => { const record=document.createElement('div');record.dataset.generatedRecordKey='foreign-uuid';document.body.append(record); });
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
