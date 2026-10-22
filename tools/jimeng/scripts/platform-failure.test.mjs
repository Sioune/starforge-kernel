import assert from 'node:assert/strict';
import test from 'node:test';
import {readBoundResultRefusal,jimengPlatformFailure} from './platform-failure.mjs';

test('通用内容拒绝：仅原UUID及交接号的可见错误结束等待，不推断是哪张图或版权问题', {timeout:60000}, async()=>{
  const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});
  try {
    const page=await browser.newPage();await page.route('**/*',r=>r.abort());
    const text='内容不符合平台规则，请修改后重试';
    const card=body=>`<div data-generated-record-key="original" data-generated-record-handoff-key="handoff">${body}</div>`;
    const tips=value=>`<div class="error-tips-text-current">${value}</div>`;
    const read=async html=>{await page.setContent(html);return page.evaluate(readBoundResultRefusal,{recordKey:'original',handoffKey:'handoff'});};
    for(const value of [text,text+'。',text.replace('，',',')]) {
      const failure=await read(card(tips(value)));assert.equal(failure.code,'JIMENG_CONTENT_POLICY_REJECTED');assert.equal(failure.retryable,false);
      assert.match(failure.message,/已结束回收等待/);assert.match(failure.message,/平台未说明具体哪项输入触发/);
    }
    for(const [name,html] of [
      ['wrong UUID',card(tips(text)).replace('key="original"','key="other"')],
      ['wrong handoff',card(tips(text)).replace('key="handoff"','key="other"')],
      ['hidden',`<section style="display:none">${card(tips(text))}</section>`],
      ['prompt quotation',card(`<div class="prompt-value-container-test">${tips(text)}</div>`)],
      ['composer',`<section class="ProseMirror">${card(tips(text))}</section>`],
      ['network error',card(tips('网络错误，请稍后重试'))],
      ['partial refusal',card(tips('内容不符合平台规则'))],
      ['pending status',card(tips(text))+card('<div data-ccfmp-feed-data-status="processing">生成中</div>')],
      ['playable result',card(tips(text))+card('<video src="https://example.invalid/original.mp4"></video>')],
      ['loading',card(tips(text))+card('<div class="record-loading-animation-current">生成中</div>')],
      ['mixed categories',card(tips(text)+tips('你上传的图片不符合平台规则，请修改后重试'))],
    ])assert.equal(await read(html),null,name);
  } finally {await browser.close();}
});

test('通用拒绝回执仍须原付费身份；回收超时、错归属或非终态不得变为平台拒绝',()=>{
  const nonce='12345678-1234-1234-1234-123456789abc',hash='a'.repeat(64);
  const task={id:'job_original',state:'failed',submittedAt:new Date().toISOString(),promptSha256:hash,
    submissionAttempt:{jobId:'job_original',nonce,promptSha256:hash,baselineRecordKeys:[]},
    boundRecord:{recordKey:'original',submissionNonce:nonce},error:'即梦明确拒绝此镜：内容不符合平台规则，请修改后重试。原记录没有可下载视频。'};
  assert.equal(jimengPlatformFailure(task).code,'JIMENG_CONTENT_POLICY_REJECTED');assert.equal(jimengPlatformFailure(task).retryable,false);
  for(const altered of [{...task,state:'awaiting_collection'},{...task,boundRecord:undefined},{...task,error:'等待900秒无视频'},
    {...task,submissionAttempt:{...task.submissionAttempt,jobId:'other'}},{...task,boundRecord:{...task.boundRecord,submissionNonce:'other'}}])assert.equal(jimengPlatformFailure(altered),undefined);
});
