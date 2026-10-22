import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { selectGenerationRecord, beginGenerationSubmission, assertSubmissionAttempt, openBoundResultDownload, captureBoundResultDownload } from './generation-identity.mjs';
const task = () => ({ id: 'job_new', state: 'awaiting_confirmation', promptSha256: 'a'.repeat(64), referenceImages: [{ sha256: 'b'.repeat(64) }], createdAt: new Date(Date.now() - 1000).toISOString() });
const record = key => ({ recordKey: key, videos: [{ duration: 10, readyState: 4 }] });
const attempt = current => ({ version: 1, jobId: current.id, nonce: '12345678-1234-1234-1234-123456789abc', promptSha256: current.promptSha256, referenceSha256s: current.referenceImages.map(ref => ref.sha256), baselineRecordKeys: ['old'], pageUrl: 'https://jimeng.jianying.com/ai-tool/generate?workspace=new', startedAt: new Date().toISOString() });

test('同提示词重生是新任务：旧卡留在基线，本任务持久保存后真实点击一次；原任务重启不再付费', async () => {
  let current = task(), clicks = 0, writes = 0;
  const input = { task: current, baselineRecordKeys: ['old'], pageUrl: 'https://jimeng.jianying.com/ai-tool/generate', nonce: '12345678-1234-1234-1234-123456789abc',
    getTask: async () => current, persist: async submissionAttempt => { writes++; current = { ...current, submissionAttempt }; return current; }, click: async () => { assert.ok(current.submissionAttempt); clicks++; } };
  await beginGenerationSubmission(input);
  assert.equal(writes, 1); assert.equal(clicks, 1);
  assert.equal(selectGenerationRecord(current, [record('old')]), null);
  assert.equal(selectGenerationRecord(current, [{ ...record('new'), referenceCount: 0 }, { ...record('new'), referenceCount: 1 }]).referenceCount, 1);
  assert.equal(selectGenerationRecord(current, [record('old'), record('new')]).recordKey, 'new');
  await assert.rejects(beginGenerationSubmission(input), /ALREADY_SUBMITTED/);
  assert.equal(clicks, 1);
});
test('持久写回失败、点击前取消、已提交回执均不点击；点击返回丢失仍不再次支付', async () => {
  for (const scenario of ['write-failed', 'cancel', 'submitted', 'click-failed']) {
    let current = task(), clicks = 0;
    const input = { task: current, baselineRecordKeys: ['old'], pageUrl: 'https://jimeng.jianying.com/ai-tool/generate', nonce: '12345678-1234-1234-1234-123456789abc',
      getTask: async () => current, persist: async submissionAttempt => {
        if (scenario === 'write-failed') throw new Error('write-failed');
        current = { ...current, submissionAttempt, ...(scenario === 'cancel' ? { state: 'cancelled' } : scenario === 'submitted' ? { submittedAt: 'already' } : {}) };
        return current;
      }, click: async () => { clicks++; throw new Error('click-failed'); } };
    await assert.rejects(beginGenerationSubmission(input));
    assert.equal(clicks, scenario === 'click-failed' ? 1 : 0);
    if (current.submissionAttempt) await assert.rejects(beginGenerationSubmission(input), /ALREADY_SUBMITTED/);
  }
});
test('绑定结果不随旧片/其他新片而变化；多新结果与没有本任务身份不自动猜测', () => {
  const current = task(); current.submissionAttempt = attempt(current);
  assert.throws(() => selectGenerationRecord(task(), [record('old')]), /IDENTITY_REQUIRED/);
  assert.throws(() => selectGenerationRecord(current, [record('one'), record('two')]), /AMBIGUOUS/);
  current.boundRecord = { recordKey: 'new', submissionNonce: current.submissionAttempt.nonce };
  assert.equal(selectGenerationRecord(current, [record('old'), record('new'), record('another')]).recordKey, 'new');
  assert.equal(selectGenerationRecord(current, [record('old')]), null);
  assert.throws(() => assertSubmissionAttempt(current, { ...current.submissionAttempt, jobId: 'job_other' }), /INVALID/);
  assert.throws(() => assertSubmissionAttempt(current, { ...current.submissionAttempt, baselineRecordKeys: [] }), /INVALID/);
});
test('浏览器控制器无同文旧片恢复、force伪造和下载目录捡片；只在原会话重载', () => {
  const source = readFileSync(new URL('./chrome-takeover.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /recoveredFromDuplicate|options\.force|recoverBrowserDownload\(downloadStartedAt/);
  assert.match(source, /beginGenerationSubmission\(/);
  assert.match(source, /selectGenerationRecord\(task, records/);
  assert.match(source, /captureBoundResultDownload\(page, record, targetVideo/);
});

test('真实浏览器 DOM：即使上一片的下载已显示，先关闭再打开本次结果；详情错片拒绝下载', { timeout: 90000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => route.abort());
    await page.setContent(`<div data-generated-record-key="new"><div class="video-card-container-test" onclick="document.querySelector('[role=dialog]').style.display='block';document.querySelector('#detail').src=window.wrong?'https://example.invalid/old.mp4':'https://example.invalid/new.mp4'"><video src="https://example.invalid/new.mp4"></video></div></div><div role="dialog"><video id="detail" src="https://example.invalid/old.mp4"></video><button onclick="window.downloads=(window.downloads||0)+1">下载</button></div><script>document.addEventListener('keydown',event=>{if(event.key==='Escape')document.querySelector('[role=dialog]').style.display='none'})</script>`);
    const download = await openBoundResultDownload(page, { recordKey: 'new' }, { src: 'https://example.invalid/new.mp4' }, element => element.click());
    await download.click(); assert.equal(await page.evaluate(() => window.downloads), 1);
    await page.evaluate(() => {
      const detail = document.querySelector('#detail');
      detail.__reactFiber$test = { memoizedProps: {}, stateNode: detail, return: { memoizedProps: { uniqueKey: '12345678-1234-1234-1234-123456789abc' }, return: null } };
      document.querySelector('[data-generated-record-key]').setAttribute('data-generated-record-key', '12345678-1234-1234-1234-123456789abc');
      window.wrong = true;
    });
    // The platform's detail may use another transcode; a local active UUID is
    // decisive. A global unrelated store must not count as ownership.
    const transcoded = await openBoundResultDownload(page, { recordKey: '12345678-1234-1234-1234-123456789abc' }, { src: 'https://example.invalid/new.mp4' }, element => element.click());
    assert.ok(await transcoded.isVisible());
    await page.evaluate(() => {
      const detail = document.querySelector('#detail');
      detail.parentElement.__reactFiber$test = detail.__reactFiber$test;
      delete detail.__reactFiber$test;
    });
    assert.ok(await (await openBoundResultDownload(page, { recordKey: '12345678-1234-1234-1234-123456789abc' }, { src: 'https://example.invalid/new.mp4' }, element => element.click())).isVisible());
    await page.evaluate(() => { document.querySelector('#detail').parentElement.__reactFiber$test.return.memoizedProps.uniqueKey = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'; document.querySelector('[data-generated-record-key]').setAttribute('data-generated-record-key', 'new'); });
    await assert.rejects(openBoundResultDownload(page, { recordKey: 'new' }, { src: 'https://example.invalid/new.mp4' }, element => element.click()), /DOWNLOAD_IDENTITY_MISMATCH/);
    await page.evaluate(() => { delete document.querySelector('#detail').parentElement.__reactFiber$test; });
    await page.evaluate(() => { window.wrong = true; });
    await assert.rejects(openBoundResultDownload(page, { recordKey: 'new' }, { src: 'https://example.invalid/new.mp4' }, element => element.click()), /DOWNLOAD_IDENTITY_MISMATCH/);
    assert.equal(await page.evaluate(() => window.downloads), 1);
  } finally { await browser.close(); }
});

test('改版卡片含隐藏播放器及同UUID副本：点击匹配原视频的可见卡片，下载超时仅重试该原结果',{timeout:90000},async()=>{
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});
 try{
  const page=await browser.newPage({acceptDownloads:true});const src='http://127.0.0.1:18999/preview-original.mp4';
  const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
  await page.route('**/*',r=>r.request().url().includes('preview')?r.abort():r.fulfill({contentType:'text/html; charset=utf-8',body:'<html></html>'}));
  await page.goto('http://127.0.0.1:18999/fixture');
  await page.setContent(`<div data-generated-record-key="original"><div class="video-card-container-test" onclick="wrong++">待挂载副本<video src="https://jimeng.jianying.com/preview-other.mp4" style="display:none"></video></div></div>
   <div data-generated-record-key="original"><div class="video-card-container-test" onclick="opens++;document.querySelector('[role=dialog]').hidden=false">原视频卡<video src="${src}" style="display:none"></video></div></div>
   <div role="dialog" hidden><video src="${src}"></video><button onclick="downloads++;if(downloads===2){const a=document.createElement('a');a.href=window.URL.createObjectURL(new Blob([new Uint8Array(1024)],{type:'video/mp4'}));a.download='original.mp4';document.body.appendChild(a);a.click();a.remove()}">下载</button></div>
   <button onclick="paid++">生成</button><script>window.wrong=0;window.opens=0;window.downloads=0;window.paid=0;document.addEventListener('keydown',e=>{if(e.key==='Escape')document.querySelector('[role=dialog]').hidden=true})</script>`);
  const record={recordKey:'original'},target={src};let download;
  try { download=await captureBoundResultDownload(page,record,target,l=>l.click(),{timeoutMs:3000,attempts:2,isCurrent:async()=>true}); }
  catch(error){assert.fail(`${error.message}; errors=${JSON.stringify(errors)}; fixture=${JSON.stringify(await page.evaluate(()=>({wrong,opens,downloads,paid,url:location.href})))}`);}
  assert.equal(download.suggestedFilename(),'original.mp4');assert.deepEqual(await page.evaluate(()=>({wrong,opens,downloads,paid})),{wrong:0,opens:2,downloads:2,paid:0});
  assert.equal(await download.failure(),null);
  const before=await page.evaluate(()=>opens);await assert.rejects(captureBoundResultDownload(page,record,target,l=>l.click(),{isCurrent:async()=>false}),/INPUT_CHANGED/);assert.equal(await page.evaluate(()=>opens),before);
 }finally{await browser.close();}
});
