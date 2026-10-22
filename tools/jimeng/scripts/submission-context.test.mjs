import test, {before,after} from 'node:test';
import assert from 'node:assert/strict';
import {assertPreparedSubmissionContext,generationSubmitButton} from './submission-context.mjs';
import {preparationFailurePatch} from './reference-upload.mjs';
const task={id:'job_fixture',state:'awaiting_confirmation',automation:{checkpoint:'prompt_filled',stageAttempt:0,maxStageAttempts:3}};
const editor='<div data-content-generator-references="true"><img alt="原参考"></div><div role="combobox">视频生成</div><button id="settings">3:4 480P</button><button class="submit-button-hEPL4O" onclick="payments++">生成</button><div contenteditable="true">原提示词</div><script>window.payments=0;window.changes=0;document.addEventListener("click",()=>changes++);</script>';
let browser;
before(async()=>{
 const {default:pw}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 browser=await pw.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});
});
after(async()=>{await browser?.close();});
async function fixture(run){
 const page=await browser.newPage();
 try{await page.route('https://jimeng.jianying.com/__fixture',r=>r.fulfill({contentType:'text/html',body:editor}));await page.goto('https://jimeng.jianying.com/__fixture');await run(page);}finally{await page.close();}
}
test('真实结果详情盖住已准备编辑器：进入原任务有界恢复，禁止修改或付费', {timeout:90000}, async()=>fixture(async page=>{
 await page.locator('body').evaluate(e=>e.insertAdjacentHTML('beforeend','<div role="dialog"><section data-detail-surface-appearance="main-frame-2026"><video></video><button>再次生成</button></section></div>'));
 const before=await page.content();let failure;
 try{await assertPreparedSubmissionContext(page,task);}catch(e){failure=e;}
 assert.match(String(failure),/SUBMIT_CONTEXT_LOST/);
 const patch=preparationFailurePatch(task,failure,'submit');assert.equal(patch.state,'blocked_interference');assert.match(patch.error,/结果详情 1/);
 assert.equal(task.automation.stageAttempt,0);assert.equal(await page.content(),before);assert.equal(await page.evaluate(()=>payments+changes),0);
}));
test('准备后丢失参数、切为Agent、编辑器不唯一均恢复；隐藏历史不冒充当前编辑器', {timeout:90000}, async()=>fixture(async page=>{
 for(const html of [editor.replace('<button id="settings">3:4 480P</button>',''),editor.replace('视频生成','Agent 模式'),
  editor.replace('data-content-generator-references="true"','data-other="true"'),editor+'<div data-content-generator-references="true">别的编辑器</div>']){
  await page.setContent(html);await assert.rejects(assertPreparedSubmissionContext(page,task),/SUBMIT_CONTEXT_LOST/);assert.equal(await page.evaluate(()=>payments+changes),0);
 }
 await page.setContent(editor+'<div hidden data-content-generator-references="true"></div><div hidden data-detail-surface-appearance="main-frame-2026"></div>');
 const context=await assertPreparedSubmissionContext(page,task);assert.equal(context.composers,1);assert.equal(context.detail,0);assert.equal(await page.evaluate(()=>payments+changes),0);
}));
test('已提交、暂停、取消与人工预算检查点均不得恢复提交页面',async()=>{
 for(const patch of [{submissionAttempt:{nonce:'paid'}},{submittedAt:'paid'},{boundRecord:{recordKey:'paid'}},
  {state:'paused'},{state:'cancelled'},{state:'awaiting_manual'},{confirmationDecision:'manual_required'},
  {automation:{...task.automation,checkpoint:'submitted'}}])
  await assert.rejects(assertPreparedSubmissionContext({evaluate(){assert.fail('stopped or paid task must not inspect or change page');}}, {...task,...patch}),/ALREADY_SUBMITTED|INPUT_CHANGED/);
});
test('专属会话换页或核验中丢失租约不能推进原提交', {timeout:90000}, async()=>fixture(async page=>{
 await assert.rejects(assertPreparedSubmissionContext(page,{...task,automation:{...task.automation,conversationWorkspace:{pageUrl:'https://jimeng.jianying.com/__other'}}}),/CONTEXT_LOST/);
 let checks=0;await assert.rejects(assertPreparedSubmissionContext(page,task,{isCurrent:async()=>++checks<2}),/INPUT_CHANGED/);
 assert.equal(await page.evaluate(()=>payments+changes),0);
}));
test('旧版未分类的缺按钮错误接回原预算，不循环显示35%；支付与超额仍不重投',()=>{
 for(const message of ['没有找到画幅/分辨率按钮','没有找到生成提交按钮','没有找到提示词输入框','生成模式实际为 Agent 模式，不是 视频生成']){
  assert.equal(preparationFailurePatch(task,new Error(message),'submit').state,'blocked_interference');
  assert.equal(preparationFailurePatch({...task,automation:{...task.automation,stageAttempt:3}},new Error(message),'submit').state,'awaiting_manual');
  assert.equal(preparationFailurePatch({...task,submissionAttempt:{nonce:'paid'}},new Error(message),'submit'),null);
 }
 assert.equal(preparationFailurePatch(task,new Error('未知业务否决'),'submit'),null);
 assert.equal(preparationFailurePatch(task,new Error('页面预计需要 500 积分，超过自动确认上限 300'),'submit'),null);
});

test('新版无文字提交按钮按稳定标记选择；display:contents、外部历史及顶部生成按钮不串单', {timeout:90000}, async()=>fixture(async page=>{
 const current=editor.replace('class="submit-button-hEPL4O"','id="current" data-generator-submit-available="true" class="button-new submit-button-Gpcdtv submit-button-PqSGK1"').replace('>生成</button><div contenteditable','><svg width="16" height="16"></svg></button><div contenteditable');
 await page.setContent(`<header><button onclick="historyPayments++">生成</button></header><button data-generator-submit-available="true" class="submit-button-history" onclick="historyPayments++">历史</button><div data-create-mode-generator="active" style="display:contents">${current}</div><div hidden data-create-mode-generator="active">${editor}</div><script>window.historyPayments=0;</script>`);
 const context=await assertPreparedSubmissionContext(page,task);assert.equal(context.submit,1);assert.equal(context.generators,1);
 const button=await generationSubmitButton(page);assert.equal(await button.getAttribute('id'),'current');assert.equal(await button.isEnabled(),true);
 assert.equal(await page.evaluate(()=>payments+historyPayments),0);
 await button.click();assert.equal(await page.evaluate(()=>payments),1);assert.equal(await page.evaluate(()=>historyPayments),0);
}));
test('旧版按钮类名后缀变化仍识别；缺失、双提交、标记不可用都拒绝选择', {timeout:90000}, async()=>fixture(async page=>{
 await page.setContent(editor.replace('submit-button-hEPL4O','submit-button-newHash'));
 assert.equal((await assertPreparedSubmissionContext(page,task)).submit,1);assert.equal(await (await generationSubmitButton(page)).count(),1);
 for(const html of [editor.replace('submit-button-hEPL4O','other-button'),editor+'<button class="submit-button-other">另一个</button>',editor.replace('class="submit-button-hEPL4O"','data-generator-submit-available="false" class="submit-button-new"')]){
  await page.setContent(html);await assert.rejects(assertPreparedSubmissionContext(page,task),/CONTEXT_LOST/);
  await assert.rejects(generationSubmitButton(page),/CONTEXT_LOST/);assert.equal(await page.evaluate(()=>payments+changes),0);
 }
}));
test('嵌套双活跃编辑器与历史详情不能获得提交权', {timeout:90000}, async()=>fixture(async page=>{
 await page.setContent(`<div data-create-mode-generator="active"><div data-create-mode-generator="active">${editor}</div></div>`);
 await assert.rejects(assertPreparedSubmissionContext(page,task),/CONTEXT_LOST/);await assert.rejects(generationSubmitButton(page),/CONTEXT_LOST/);
 await page.setContent(`<div data-create-mode-generator="active">${editor}</div><div data-detail-surface-appearance="main-frame-2026">历史详情<button data-generator-submit-available="true">重做</button></div>`);
 await assert.rejects(assertPreparedSubmissionContext(page,task),/CONTEXT_LOST/);assert.equal(await page.evaluate(()=>payments+changes),0);
}));
