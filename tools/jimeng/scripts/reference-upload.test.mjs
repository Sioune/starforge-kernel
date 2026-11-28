import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chooseReferenceFilesStandard, clearOwnedReferenceImages, readVisibleReferenceSnapshot, uploadReferenceFiles, preparationFailurePatch, expandReferencePanel, matchUniqueLibraryFingerprints } from './reference-upload.mjs';

test('缩略图对账要求逐张唯一且充分区分，模糊或重复的结果不放行',()=>{
 const local=['a','b','c'], remote=['c','a','b','other'], sources=['u3','u1','u2','u4'];
 const distance=(a,b)=>a===b?20:200;
 assert.deepEqual(matchUniqueLibraryFingerprints(local,remote,sources,distance,96,80),['u1','u2','u3']);
 assert.equal(matchUniqueLibraryFingerprints(local,['c','a','a','b'],sources,distance,96,80),undefined);
 assert.equal(matchUniqueLibraryFingerprints(local,remote,sources,(a,b)=>a===b?97:200,96,80),undefined);
 assert.equal(matchUniqueLibraryFingerprints(['a','b'],['a','a','b'],['u1','u2','u3'],distance,96,80),undefined);
});

test('素材库对账模式不清理未证实的参考图或重新上传',async()=>{
 let clears=0,selects=0;
 await assert.rejects(uploadReferenceFiles(['requested'],{read:async()=>[{src:'different',ready:true}],clear:async()=>{clears++},
  audit:async()=>({orderVerified:false,uniqueCount:1,duplicateCount:0}),select:async()=>{selects++},wait:async()=>{},reconcileOnly:true}),/JIMENG_LIBRARY_MATCH_UNCERTAIN/);
 assert.equal(clears,0);assert.equal(selects,0);
});

test('素材库有唯一精确匹配时直接选取，不重复上传', {timeout:30000}, async()=>{
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true});
 try{
  const page=await browser.newPage();await page.setContent(`<div data-content-generator-references="true" style="width:250px;height:120px"><div role="button" aria-label="资产库" aria-haspopup="dialog" aria-controls="dialog" aria-expanded="true" class="reference-upload-current" style="width:40px;height:40px"></div></div><div id="dialog" role="dialog"><div role="button" aria-label="上传素材" style="width:80px;height:30px" onclick="window.uploads++">上传</div><img style="width:20px;height:20px" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='2' height='2'/%3E" onclick="document.getElementById('count').textContent='选中 1 项'"><span id="count">选中 0 项</span><button onclick="document.getElementById('dialog').hidden=true">确认</button></div><script>window.uploads=0</script>`);
  await chooseReferenceFilesStandard(page,['fixture'],{matchLibraryImages:async(_f,s,o)=>o?.exact?s:undefined});assert.equal(await page.evaluate(()=>uploads),0);
 }finally{await browser.close()}
});

test('用户确认无上传后触发文件选择器并核对新素材，不采用旧素材', {timeout:30000}, async()=>{
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true});
 try{
  const page=await browser.newPage();await page.setContent(`<div data-content-generator-references="true" style="width:250px;height:120px"><div role="button" aria-label="资产库" aria-haspopup="dialog" aria-controls="dialog" aria-expanded="true" class="reference-upload-current" style="width:40px;height:40px"></div></div><div id="dialog" role="dialog"><div role="button" aria-label="上传素材" style="width:80px;height:30px" onclick="document.getElementById('files').click()">上传</div><input id="files" type="file" hidden onchange="upload(this)"><img id="old" style="width:20px;height:20px" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='2' height='2'/%3E"><span id="count">选中 0 项</span><button onclick="document.getElementById('dialog').hidden=true">确认</button></div><script>window.uploads=0;function upload(input){uploads++;for(const f of input.files){const i=document.createElement('img');i.style.cssText='width:30px;height:30px';i.src=URL.createObjectURL(f);i.onclick=()=>{document.getElementById('count').textContent='选中 1 项'};document.getElementById('dialog').append(i)}}</script>`);
  const file={name:'ref.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ioAAAAASUVORK5CYII=','base64')};
  await chooseReferenceFilesStandard(page,[file],{reconcileOnly:true,allowFreshUpload:true,matchLibraryImages:async(_f,s,o)=>o?.exact?s:s.filter(x=>x.startsWith('blob:'))});
  assert.equal(await page.evaluate(()=>uploads),1);
 }finally{await browser.close()}
});

test('已通过审计的前六张保留，仅继续上传其余参考图',async()=>{
 const paths=Array.from({length:12},(_,i)=>`ref-${i}`),refs=paths.slice(0,6).map(src=>({src,ready:true}));let clears=0,uploaded=[];let clock=0;
 const result=await uploadReferenceFiles(paths,{read:async()=>refs,clear:async()=>{clears++;refs.length=0},
  audit:async count=>({orderVerified:refs.slice(0,count).every((r,i)=>r.src===paths[i]),uniqueCount:count,duplicateCount:0}),
  select:async files=>{uploaded.push(...files);refs.push(...files.map(src=>({src,ready:true})))},wait:async ms=>{clock+=ms},now:()=>clock,settleMs:1,timeoutMs:5000});
 assert.equal(clears,0);assert.equal(result.resumedFrom,6);assert.deepEqual(uploaded,paths.slice(6));
});

test('资产库已有选中素材必须与现有参考图逐一核验', {timeout:30000}, async()=>{
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true});
 try{
  const page=await browser.newPage();await page.setContent(`<div data-content-generator-references="true" style="width:250px;height:120px"><div role="button" aria-label="资产库" aria-haspopup="dialog" aria-controls="owned-dialog" aria-expanded="true" class="reference-upload-current" style="width:40px;height:40px"></div><div data-native-reference-body style="width:20px;height:20px"><img style="width:20px;height:20px" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='2' height='2'/%3E"></div></div><div id="owned-dialog" role="dialog"><div role="button" aria-label="上传素材" style="width:80px;height:30px" onclick="document.getElementById('files').click()">上传</div><input id="files" type="file" hidden onchange="upload(this)"><div class="selected-card"><img style="width:20px;height:20px" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='2' height='2'/%3E"></div><span id="count">选中 1 项</span><button onclick="document.getElementById('owned-dialog').hidden=true">确认</button></div><script>window.uploads=0;window.selected=1;function upload(input){uploads++;for(const f of input.files){const i=document.createElement('img');i.style.cssText='width:30px;height:30px';i.src=URL.createObjectURL(f);i.onclick=()=>{selected++;document.getElementById('count').textContent='选中 '+selected+' 项'};document.getElementById('owned-dialog').append(i)}}</script>`);
  const file={name:'ref.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ioAAAAASUVORK5CYII=','base64')};
  await assert.rejects(chooseReferenceFilesStandard(page,[file],{matchLibraryImages:async(_f,s)=>s,verifyLibrarySelection:async()=>false}),/无法一一核对/);
  assert.equal(await page.evaluate(()=>uploads),0);
  await chooseReferenceFilesStandard(page,[file],{matchLibraryImages:async(_f,s)=>s,verifyLibrarySelection:async(s,n)=>s.length===1&&n===1});
  assert.equal(await page.evaluate(()=>uploads),1);
 }finally{await browser.close()}
});

test('素材库按原参考顺序匹配，重图或近似歧义不猜选',()=>{
 const distance=(a,b)=>Math.abs(a-b);const sources=['new-B','new-A'];
 assert.deepEqual(matchUniqueLibraryFingerprints([0,100], [100,0], sources, distance),['new-A','new-B']);
 assert.equal(matchUniqueLibraryFingerprints([0,100],[0,3],sources,distance),undefined);
 assert.equal(matchUniqueLibraryFingerprints([0,0],[0,100],sources,distance),undefined);
 assert.equal(matchUniqueLibraryFingerprints([0],[200,300],sources,distance),undefined);
 assert.equal(matchUniqueLibraryFingerprints([0],[1,100],sources,distance,0),undefined,'历史素材必须精确匹配');
 assert.deepEqual(matchUniqueLibraryFingerprints([0],[0,100],sources,distance,0),['new-B']);
});

test('资产库选图归属不明时停止，不能自动再次上传或点击生成',async()=>{
 let calls=0;
 await assert.rejects(uploadReferenceFiles(['ref'],{select:async()=>{calls++;throw new Error('JIMENG_LIBRARY_MATCH_UNCERTAIN: ambiguous')},
  read:async()=>[],clear:async()=>{},audit:async()=>({}),wait:async()=>{}}),/JIMENG_LIBRARY_MATCH_UNCERTAIN/);
 assert.equal(calls,1);
 const task={state:'filling',automation:{checkpoint:'model_selected',stageAttempt:0,maxStageAttempts:3}};
 const patch=preparationFailurePatch(task,new Error('JIMENG_LIBRARY_MATCH_UNCERTAIN: ambiguous'));
 assert.equal(patch.state,'awaiting_manual');assert.match(patch.error,/停止自动补传/);
});

test('资产库入口先打开绑定面板，再通过面板内唯一上传素材触发文件选择器', {timeout:30000}, async()=>{
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true});
 try{
  const page=await browser.newPage();await page.setContent(`<div data-content-generator-references="true" style="width:250px;height:120px"><div id="trigger" role="button" aria-label="资产库" aria-haspopup="dialog" aria-expanded="false" class="reference-upload-Jp_yFQ light-eWKixE" style="width:40px;height:40px" onclick="this.setAttribute('aria-expanded','true');this.setAttribute('aria-controls',':r1p:');document.getElementById(':r1p:').hidden=false"></div></div><div id=":r1p:" role="dialog" hidden><div role="button" aria-label="上传素材" style="width:80px;height:30px" onclick="document.getElementById('files').click()">上传素材</div><input id="files" type="file" hidden onchange="upload(this)"><span id="count">选中 0 项</span><button onclick="confirmSelection()">确认</button></div><button onclick="window.pays++">生成</button><script>window.uploads=0;window.pays=0;window.confirms=0;window.selected=0;function upload(input){uploads++;for(const f of input.files){const i=document.createElement('img');i.style.cssText='width:30px;height:30px';i.src=URL.createObjectURL(f);i.onclick=()=>{selected++;document.getElementById('count').textContent='选中 '+selected+' 项'};document.getElementById(':r1p:').append(i)}}function confirmSelection(){confirms++;document.getElementById(':r1p:').hidden=true;document.getElementById('trigger').setAttribute('aria-expanded','false');}</script>`);
  const file={name:'ref.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ioAAAAASUVORK5CYII=','base64')};
  await chooseReferenceFilesStandard(page,[file],{matchLibraryImages:async(_files,sources)=>sources});assert.deepEqual(await page.evaluate(()=>({uploads,confirms,pays})),{uploads:1,confirms:1,pays:0});
  await page.evaluate(()=>document.getElementById(':r1p:').insertAdjacentHTML('beforeend','<div role="button" aria-label="上传素材" style="width:80px;height:30px">第二个</div>'));
  await assert.rejects(chooseReferenceFilesStandard(page,[file],{matchLibraryImages:async()=>[]}),/上传素材入口不唯一/);assert.equal(await page.evaluate(()=>uploads+pays),1);
 }finally{await browser.close()}
});

test('真实空编辑器上传控件无ID无标签时使用唯一类名，重复或其他编辑器不误选', {timeout:30000}, async()=>{
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true});
 try{
  const page=await browser.newPage();await page.setContent(`<div hidden data-content-generator-references="true"><div role="button" class="reference-upload-old"></div></div><div data-content-generator-references="true" style="width:250px;height:120px"><button class="material-expand-O_182j">展开</button><div role="button" class="reference-upload-Jp_yFQ light-eWKixE" style="width:30px;height:30px" onclick="document.querySelector('#input').click()"></div><input id="input" type="file" hidden onchange="window.uploads++"></div><button onclick="window.pays++">生成</button><script>window.uploads=0;window.pays=0</script>`);
  const file={name:'ref.png',mimeType:'image/png',buffer:Buffer.from('test')};await chooseReferenceFilesStandard(page,[file]);assert.equal(await page.evaluate(()=>uploads),1);
  await page.evaluate(()=>{document.querySelector('[data-content-generator-references]:not([hidden])').insertAdjacentHTML('beforeend','<div role="button" class="reference-upload-other" style="width:30px;height:30px"></div>')});
  await assert.rejects(chooseReferenceFilesStandard(page,[file]),/多个上传控件/);assert.equal(await page.evaluate(()=>uploads+pays),1);
 }finally{await browser.close()}
});

test('无生成ID的唯一参考内容入口走本镜文件选择器，多入口和禁用入口拒绝', {timeout:30000}, async()=>{
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true});
 try{
  const page=await browser.newPage();await page.setContent(`<div hidden data-content-generator-references="true"><div role="button" aria-label="参考内容"><svg></svg></div></div><div data-content-generator-references="true" style="width:250px;height:120px"><div role="button" aria-label="参考内容" onclick="document.querySelector('#input').click()"><svg width="10" height="10"></svg></div><input id="input" type="file" hidden onchange="window.uploads++"></div><button onclick="window.pays++">生成</button><script>window.uploads=0;window.pays=0</script>`);
  const file={name:'ref.png',mimeType:'image/png',buffer:Buffer.from('test')};await chooseReferenceFilesStandard(page,[file]);assert.equal(await page.evaluate(()=>uploads),1);
  await page.evaluate(()=>{const root=document.querySelector('[data-content-generator-references]:not([hidden])');root.insertAdjacentHTML('beforeend','<div role="button" aria-label="参考内容"><svg width="10" height="10"></svg></div>')});
  await assert.rejects(chooseReferenceFilesStandard(page,[file]),/多个参考内容入口/);
  assert.equal(await page.evaluate(()=>uploads+pays),1);
 }finally{await browser.close()}
});

test('上传控件暂缺时只使用当前唯一文件输入；多个控件或输入绝不猜选', { timeout:30000 }, async () => {
  const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true});
  try {
    const page=await browser.newPage();
    const file={name:'ref.png',mimeType:'image/png',buffer:Buffer.from('test')};
    await page.setContent('<div data-content-generator-references="true" style="width:200px;height:100px"><input type="file" multiple onchange="window.changes++"></div><button onclick="payments++">生成</button><script>window.changes=0;window.payments=0</script>');
    await chooseReferenceFilesStandard(page,[file]);
    assert.equal(await page.evaluate(()=>changes),1);
    await page.evaluate(()=>document.querySelector('[data-content-generator-references]').insertAdjacentHTML('beforeend','<button id="a-reference-upload-0">A</button><button id="b-reference-upload-0">B</button>'));
    await assert.rejects(chooseReferenceFilesStandard(page,[file]),/上传入口数量为 2/);
    await page.evaluate(()=>{document.querySelector('#a-reference-upload-0').remove();document.querySelector('#b-reference-upload-0').remove();document.querySelector('[data-content-generator-references]').insertAdjacentHTML('beforeend','<input type="file">')});
    await assert.rejects(chooseReferenceFilesStandard(page,[file]),/上传入口数量为 0/);
    assert.equal(await page.evaluate(()=>changes+payments),1);
  } finally { await browser.close(); }
});

test('悬浮层拦截并引发布局移动时仍打开唯一素材面板，保留14张原图且不点击生成', { timeout: 30000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    const page = await browser.newPage();
    await page.setContent(`<style>
      #active { position:relative; width:420px; height:160px; }
      .expand-entry-current { position:absolute; left:8px; top:8px; width:48px; height:64px; }
      .reference-group-hover-trigger-current { position:absolute; inset:0; z-index:10; }
      #active:hover .expand-entry-current { transform:translateX(40px); transition:transform .1s; }
      </style>
      <div hidden data-content-generator-references="true"><div class="expand-entry-history" onclick="historical++">旧入口</div></div>
      <div data-content-generator-references="true" id="active">
        <div class="expand-entry-current" onclick="openPanel()">展开素材</div>
        <div class="reference-group-hover-trigger-current"></div>
      </div><button onclick="payments++">生成</button>
      <script>
      window.payments=0; window.historical=0; window.expansions=0;
      window.refs=Array.from({length:14},(_,i)=>'reference-'+i);
      function openPanel(){
        expansions++;
        const root=document.querySelector('#active');
        root.innerHTML='<button aria-label="收起素材面板">收起</button>';
        for(const name of refs){
          const card=document.createElement('div');card.className='reference-item-current';
          const image=document.createElement('img');image.alt=name;
          image.src='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>');
          card.append(image);root.append(card);
        }
      }</script>`);
    // Reproduce the original pointer interception, without spending five seconds.
    await assert.rejects(page.locator('#active [class*="expand-entry-"]').click({ timeout: 300 }), /intercepts pointer events/);
    await expandReferencePanel(page);
    assert.deepEqual((await readVisibleReferenceSnapshot(page)).map(r => r.alt), Array.from({ length: 14 }, (_, i) => `reference-${i}`));
    await expandReferencePanel(page);
    assert.deepEqual(await page.evaluate(() => ({ payments, historical, expansions, count: refs.length })),
      { payments: 0, historical: 0, expansions: 1, count: 14 });
    await page.setContent('<div data-content-generator-references="true"><div class="expand-entry-one">1</div><div class="expand-entry-two">2</div></div>');
    await assert.rejects(expandReferencePanel(page), /EXPAND_UNCERTAIN/);
  } finally { await browser.close(); }
});

test('当前附件卡换CSS哈希仍读全数并清理；7张含重复卡不能误报0，也不读取其他编辑器与预览', {timeout:90000}, async()=>{
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});
 try{
  for(const hash of ['ZXWZpE','New_hash42']){
   const page=await browser.newPage();
   await page.setContent(`<div hidden data-content-generator-references="true"><img id="history"></div><img id="tooltip">
    <div data-content-generator-references="true" class="panel-visible-New" id="active"><button aria-label="收起素材面板">收起</button><div class="list-p8xpkm" id="list"></div></div>
    <button onclick="payments++">生成</button><script>window.payments=0;const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ioAAAAASUVORK5CYII=';
    for(let i=0;i<7;i++){const item=document.createElement('div');item.className='item-LtCXxo';item.innerHTML='<div class="trigger-ORX4CK"><div role="button" aria-roledescription="sortable"><div class="item-visual-Mo55FH"><div class="reference-${hash}"><div class="content-qKLRo8"><img alt="'+i+'" src="'+png+'"></div><div class="remove-button-container-NDXmFk"><div class="remove-button-AqxP2p">删除</div></div></div></div></div></div>';item.querySelector('.remove-button-AqxP2p').onclick=()=>item.remove();document.querySelector('#list').append(item);}
    document.querySelector('#active').insertAdjacentHTML('beforeend','<div class="reference-upload"><img src="'+png+'"></div><div class="reference-preview"><img src="'+png+'"></div>');</script>`);
   const snapshot=await readVisibleReferenceSnapshot(page);
   assert.equal(snapshot.length,7);assert.equal(new Set(snapshot.map(i=>i.src)).size,1,'Duplicates are kept for rejection, never erased by URL deduplication');
   assert.deepEqual(snapshot.map(i=>i.dataIndex),[0,1,2,3,4,5,6]);
   assert.equal((await clearOwnedReferenceImages(page)).removed,7);assert.equal((await readVisibleReferenceSnapshot(page)).length,0);
   assert.equal(await page.locator('#history,#tooltip').count(),2);assert.equal(await page.evaluate(()=>payments),0);await page.close();
  }
 }finally{await browser.close();}
});

test('未知附件结构有预览时明确中止，不能把读取失败当成0张并反复补传',async()=>{
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});
 try{const page=await browser.newPage();await page.setContent('<div data-content-generator-references="true"><div class="unknown-card"><img class="image-new" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ioAAAAASUVORK5CYII="></div></div>');
  await assert.rejects(readVisibleReferenceSnapshot(page),/JIMENG_REFERENCE_LAYOUT_UNSUPPORTED/);
  await assert.rejects(clearOwnedReferenceImages(page),/JIMENG_REFERENCE_LAYOUT_UNSUPPORTED/);
  assert.equal(await page.locator('.unknown-card').count(),1);
 }finally{await browser.close();}
});

test('新版附件卡真实多选上传13/20张，首批6张被读取后接续，不触发重复逐张补传', {timeout:90000}, async()=>{
 const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
 const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});
 try{
  for(const total of [13,20]){
   const page=await browser.newPage();
   await page.setContent(`<div data-content-generator-references="true" id="active"><button aria-label="收起素材面板">收起</button><button id="new-reference-upload-0" onclick="document.querySelector('#files').click()">上传</button><input id="files" hidden type="file" multiple onchange="for(const file of this.files){const item=document.createElement('div');item.className='reference-ZXWZpE';const image=document.createElement('img');const reader=new FileReader();reader.onload=()=>image.src=reader.result;reader.readAsDataURL(file);image.alt=file.name;const remove=document.createElement('div');remove.className='remove-button-AqxP2p';remove.onclick=()=>item.remove();item.append(image,remove);document.querySelector('#active').append(item);}this.value=''"/></div><button onclick="payments++">生成</button><script>window.payments=0</script>`);
   const paths=Array.from({length:total},(_,i)=>({name:String(i+1)+'.svg',mimeType:'image/svg+xml',buffer:Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="rgb('+i+',0,0)"/></svg>')}));
   const batches=[];
   const result=await uploadReferenceFiles(paths,{select:async(files,transport)=>{batches.push({count:files.length,transport});await chooseReferenceFilesStandard(page,files,{transport});},
    read:()=>readVisibleReferenceSnapshot(page),clear:()=>clearOwnedReferenceImages(page),wait:ms=>page.waitForTimeout(ms),settleMs:1,timeoutMs:5000,
    audit:async expected=>{const rows=await readVisibleReferenceSnapshot(page);return{orderVerified:rows.every((r,i)=>r.alt===paths[i].name),uniqueCount:new Set(rows.map(r=>r.src)).size,duplicateCount:rows.length-new Set(rows.map(r=>r.src)).size};}});
   assert.equal(result.count,total);assert.equal(result.uploadMode,'batch');assert.deepEqual(batches.map(b=>b.count),total===13?[6,6,1]:[6,6,6,2]);
   assert(batches.every(b=>b.transport==='filechooser'));assert.equal(await page.evaluate(()=>payments),0);await page.close();
  }
 }finally{await browser.close();}
});

test('真实折叠附件结构：两张预览不是总数；展开后核验 5/7/10 张，正确删除内层按钮', { timeout: 90000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    for (const total of [5, 7, 10]) {
      const page = await browser.newPage();
      await page.setContent(`<div hidden data-content-generator-references="true"><img id="historical"></div>
        <div data-content-generator-references="true" id="active"></div><button onclick="payments++">生成</button>
        <script>
        window.payments=0; window.expansions=0; window.refs=Array.from({length:${total}},(_,i)=>i); window.stage=0;
        const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ioAAAAASUVORK5CYII=';
        function render(){
          const root=document.querySelector('#active'); root.innerHTML='';
          if(stage===2){
            const close=document.createElement('button'); close.setAttribute('aria-label','收起素材面板'); close.onclick=()=>{stage=0;render()}; root.append(close);
            const tab=document.createElement('button'); tab.setAttribute('role','tab'); tab.textContent='图片 ('+refs.length+')';root.append(tab);
          }else if(refs.length>1){
            const trigger=document.createElement('div'); trigger.className='reference-group-hover-trigger-KA069I';trigger.textContent='展开堆叠';
            trigger.onclick=()=>{stage=1;render()};root.append(trigger);
            const entry=document.createElement('div');entry.className=stage===1?'reference-EKnjfr expand-entry-Hzgjne':'collapsed-more-entry-Os2eiu';
            entry.textContent='展开素材面板';entry.onclick=()=>{stage=2;expansions++;render()};root.append(entry);
          }
          const shown=stage===2?refs:refs.length>1?[refs[0],refs.at(-1)]:refs;
          for(const i of shown){
            const outer=document.createElement('div');outer.className=stage===2?'item-m17hHx':'reference-item-XrDz6P';outer.dataset.index=i;
            const inner=document.createElement('div');inner.className='reference-EKnjfr';outer.append(inner);
            const image=document.createElement('img');image.src=png;image.alt='image'+i;inner.append(image);
            const container=document.createElement('div');container.className='remove-button-container-T39yFR';inner.append(container);
            const remove=document.createElement('div');remove.className='remove-button-SmtmHl';remove.textContent='删除';
            remove.onclick=()=>{refs=refs.filter(n=>n!==i);render()};container.append(remove);root.append(outer);
          }
        }render();</script>`);
      if (total !== 5) await page.evaluate(() => { stage=1;render(); });
      assert.equal((await readVisibleReferenceSnapshot(page, { expand: false })).length, 2);
      const snapshot = await readVisibleReferenceSnapshot(page);
      assert.equal(snapshot.length, total);
      assert.deepEqual(snapshot.map(item => item.alt), Array.from({ length: total }, (_, i) => `image${i}`));
      assert.equal(await page.evaluate(() => expansions), 1);
      await readVisibleReferenceSnapshot(page);
      assert.equal(await page.evaluate(() => expansions), 1, 'already expanded must not toggle closed');
      await page.getByRole('button', { name: '收起素材面板' }).click();
      await assert.rejects(readVisibleReferenceSnapshot(page, { isCurrent: async () => false }), /INPUT_CHANGED/);
      assert.equal(await page.evaluate(() => stage), 0, 'cancel before any expansion');
      assert.equal((await clearOwnedReferenceImages(page)).removed, total);
      assert.equal(await page.evaluate(() => refs.length + payments), 0);
      assert.equal(await page.locator('#historical').count(), 1);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('真实标准文件选择器：忽略隐藏旧编辑器；A/B 独立上传 7/10 张，不触发付费', { timeout: 90000 }, async () => {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe', headless: true, args: ['--disable-gpu'] });
  try {
    const fixture = `<div hidden data-content-generator-references="true"><button id="old-reference-upload-0">旧上传</button><input type="file" multiple></div>
      <div data-content-generator-references="true" id="active"><button id="new-reference-upload-0" onclick="document.querySelector('#files').click()">上传</button><input id="files" hidden type="file" multiple onchange="for(const file of this.files){const item=document.createElement('div');item.className='reference-item-test';const image=document.createElement('img');const reader=new FileReader();reader.onload=()=>image.src=reader.result;reader.readAsDataURL(file);image.alt=file.name;item.append(image);document.querySelector('#active').append(item);}this.value=''"/></div>
      <button onclick="window.payments++">生成</button><script>window.payments=0;window.internalCalls=0;document.querySelector('#old-reference-upload-0').__reactFiber$old={memoizedProps:{multiple:true,onChange:()=>internalCalls++}};</script>`;
    const pages = await Promise.all([browser.newPage(), browser.newPage()]);
    await Promise.all(pages.map(page => page.setContent(fixture)));
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ioAAAAASUVORK5CYII=', 'base64');
    const files = count => Array.from({ length: count }, (_, index) => ({ name: `${String(index + 1).padStart(2, '0')}-reference.png`, mimeType: 'image/png', buffer: png }));
    await Promise.all([chooseReferenceFilesStandard(pages[0], files(7)), chooseReferenceFilesStandard(pages[1], files(10))]);
    for (const [index, page] of pages.entries()) {
      await page.waitForFunction(expected => document.querySelectorAll('#active img').length === expected
        && [...document.querySelectorAll('#active img')].every(image => image.complete && image.naturalWidth > 0), index ? 10 : 7, { timeout: 5000 });
      const refs = await readVisibleReferenceSnapshot(page);
      assert.equal(refs.length, index ? 10 : 7);
      assert.deepEqual(refs.map(item => item.alt), files(index ? 10 : 7).map(file => file.name));
      assert.equal(await page.evaluate(() => internalCalls + payments), 0);
      assert.equal(await page.locator('[hidden][data-content-generator-references] img').count(), 0);
    }
    await chooseReferenceFilesStandard(pages[0], files(1), { transport: 'html-input' });
    await pages[0].waitForFunction(() => document.querySelectorAll('#active img').length === 8 && [...document.querySelectorAll('#active img')].every(image => image.src));
    assert.equal((await readVisibleReferenceSnapshot(pages[0])).length, 8, 'duplicate cards are not hidden by URL deduplication');
    await assert.rejects(chooseReferenceFilesStandard(pages[0], files(1), { isCurrent: async () => false }), /INPUT_CHANGED/);
    await pages[0].evaluate(() => document.querySelector('[hidden][data-content-generator-references]').hidden = false);
    await assert.rejects(chooseReferenceFilesStandard(pages[0], files(1)), /SCOPE_UNCERTAIN/);
    await pages[0].evaluate(() => {
      document.querySelector('#old-reference-upload-0').parentElement.hidden = true;
      for (const item of document.querySelectorAll('#active .reference-item-test')) {
        const button = document.createElement('button'); button.className = 'remove-button-test';
        button.onclick = () => item.remove(); item.append(button);
      }
      const old = document.createElement('div'); old.className = 'reference-item-test';
      old.innerHTML = '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ioAAAAASUVORK5CYII="><button class="remove-button-test">remove</button>';
      document.querySelector('#old-reference-upload-0').parentElement.append(old);
    });
    await assert.rejects(clearOwnedReferenceImages(pages[0], {
      isCurrent: async () => await pages[0].locator('#active img').count() === 8,
    }), /INPUT_CHANGED/);
    assert.equal((await readVisibleReferenceSnapshot(pages[0])).length, 7, 'cancellation stops before deleting a second attachment');
    assert.equal((await clearOwnedReferenceImages(pages[0])).removed, 7);
    assert.equal(await pages[0].locator('[hidden][data-content-generator-references] img').count(), 1, 'hidden old composer is never cleared');
    assert.equal((await readVisibleReferenceSnapshot(pages[1])).length, 10, 'other browser worker is untouched');
  } finally { await browser.close(); }
});

function harness({ batchUploads = 0, current = () => true, auditValid = true } = {}) {
  let time = 10000, refs = [], clears = 0;
  const calls = [], progress = [];
  return { calls, progress, clears: () => clears,
    deps: {
      now: () => time, wait: async ms => { time += ms; }, timeoutMs: 2000, settleMs: 500,
      isCurrent: current,
      clear: async () => { refs = []; clears++; },
      read: async () => refs.map(src => ({ src, ready: true })),
      select: async (paths, transport) => {
        calls.push({ paths, transport });
        refs.push(...(transport === 'filechooser' ? paths.slice(0, batchUploads) : paths));
      },
      audit: async count => ({ orderVerified: auditValid && refs.length === count && refs.every((src, index) => src === `file${index}`),
        uniqueCount: new Set(refs).size, duplicateCount: refs.length - new Set(refs).size, reason: 'order mismatch' }),
      progress: async item => progress.push(item),
    },
  };
}

test('批量失败真的切换标准输入逐张上传；有序已上传前缀不重复上传', async () => {
  for (const batchUploads of [0, 2]) {
    const h = harness({ batchUploads });
    const result = await uploadReferenceFiles(['file0', 'file1', 'file2'], h.deps);
    assert.equal(result.count, 3); assert.equal(result.uploadMode, 'serial');
    assert.equal(h.calls.filter(call => call.transport === 'filechooser').length, 1);
    assert.deepEqual(h.calls.filter(call => call.transport === 'html-input').map(call => call.paths[0]),
      batchUploads ? ['file2'] : ['file0', 'file1', 'file2']);
    assert.equal(h.clears(), batchUploads ? 1 : 2);
    assert.match(result.audit.batchFallbackReason, /TIMEOUT/);
  }
});

test('正常批量上传、不确定顺序、取消、备用输入不可用均有界处理', async () => {
  const normal = harness({ batchUploads: 10 });
  assert.equal((await uploadReferenceFiles(['file0', 'file1'], normal.deps)).uploadMode, 'batch');
  const invalid = harness({ batchUploads: 2, auditValid: false });
  await assert.rejects(uploadReferenceFiles(['file0', 'file1'], invalid.deps), /ORDER_INVALID/);
  let checks = 0;
  const cancelled = harness({ current: () => ++checks < 3 });
  await assert.rejects(uploadReferenceFiles(['file0'], cancelled.deps), /INPUT_CHANGED/);
  assert.equal(cancelled.calls.filter(call => call.transport === 'html-input').length, 0);
  const missing = harness();
  missing.deps.select = async (_, mode) => { missing.calls.push(mode); if (mode === 'html-input') throw new Error('JIMENG_UPLOAD_INPUT_UNAVAILABLE'); };
  await assert.rejects(uploadReferenceFiles(['file0'], missing.deps), /INPUT_UNAVAILABLE/);
  assert.deepEqual(missing.calls, ['filechooser', 'html-input']);
});

test('提交前失败可恢复且有次数上限；已提交/取消/人工任务不被改写', () => {
  const task = { state: 'filling', automation: { stageAttempt: 1, maxStageAttempts: 3 } };
  assert.equal(preparationFailurePatch(task, new Error('first image failed')).state, 'blocked_interference');
  assert.match(preparationFailurePatch(task, 'first image failed').error, /first image failed/);
  assert.equal(preparationFailurePatch({ ...task, automation: { stageAttempt: 3, maxStageAttempts: 3 } }, 'failed').state, 'awaiting_manual');
  for (const patch of [{ submittedAt: 'original' }, { submissionAttempt: {} }, { boundRecord: {} }, { state: 'cancelled' }, { state: 'awaiting_manual' }])
    assert.equal(preparationFailurePatch({ ...task, ...patch }, 'late failure'), null);
});

test('生产准备链路不调用 React 内部上传或读取不存在的 manager 为零；失败写回在释放前', () => {
  const source = readFileSync(new URL('./chrome-takeover.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /chooseReferenceFilesFiber|resolveJimengModuleObjectId|_videoGeneratorManager/);
  assert.doesNotMatch(source.slice(source.indexOf('async function clearReferenceImages'), source.indexOf('async function uploadReferences')), /scopes\[0\]|reader\.clear/);
  assert.match(source, /isCurrent: isCurrentUpload/);
  assert.match(source, /preparationFailurePatch\(latest, error, command\)/);
  assert.ok(source.lastIndexOf('preparationFailurePatch(latest, error, command)') < source.lastIndexOf('/release`'));
  assert.doesNotMatch(source, /\["submit", "watch", "recover-submitted"\]\.includes\(command\)/);
  assert.match(source, /clearInterval\(preparationHeartbeat\)/);
});

test('提交前技术失败写回有界恢复；支付意图、人工预算与取消仍不可重投', () => {
  const task = { state: 'awaiting_confirmation', automation: { stageAttempt: 0, maxStageAttempts: 3, checkpoint: 'prompt_filled' } };
  const error = new Error('JIMENG_CREATE_NOT_FRESH: hidden history');
  assert.equal(preparationFailurePatch(task, error), null, 'confirmation is not a preparation failure');
  assert.equal(preparationFailurePatch(task, error, 'submit').state, 'blocked_interference');
  assert.equal(preparationFailurePatch({ ...task, state: 'auto_confirming' }, error, 'submit').state, 'blocked_interference');
  assert.equal(preparationFailurePatch({ ...task, automation: { ...task.automation, stageAttempt: 3 } }, error, 'submit').state, 'awaiting_manual');
  for (const patch of [{ submissionAttempt: { nonce: 'paid' } }, { submittedAt: 'paid' }, { boundRecord: { recordKey: 'paid' } },
    { state: 'cancelled' }, { state: 'paused' }, { state: 'awaiting_manual' }, { confirmationDecision: 'manual_required' },
    { automation: { ...task.automation, checkpoint: 'submitted' } }])
    assert.equal(preparationFailurePatch({ ...task, ...patch }, error, 'submit'), null);
  assert.equal(preparationFailurePatch(task, new Error('页面预计需要 500 积分，超过自动确认上限 300'), 'submit'), null);
});

test('12 张参考图首批 6 张成功、后批失败且只有临时 chooser 时，逐张补齐保留原前缀', {timeout:90000}, async()=>{
  const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-gpu']});
  try{
    const page=await browser.newPage();
    await page.setContent('<div hidden data-content-generator-references="true"><input type="file" multiple></div><div data-content-generator-references="true" id="active"><button id="active-reference-upload-0">上传</button></div><button onclick="payments++">生成</button><script>window.payments=0;window.picks=[];document.querySelector("#active-reference-upload-0").onclick=()=>{const f=document.createElement("input");f.type="file";f.multiple=true;f.hidden=true;document.body.append(f);f.onchange=()=>{picks.push([...f.files].map(x=>x.name));for(const file of f.files){const img=document.createElement("img");img.alt=file.name;document.querySelector("#active").append(img)}f.remove()};f.click()};</script>');
    const files=Array.from({length:12},(_,i)=>({name:'reference'+i+'.png',mimeType:'image/png',buffer:Buffer.from('image'+i)}));
    let batches=0,clears=0;
    const read=async()=>await page.locator('#active img').evaluateAll(imgs=>imgs.map(img=>({src:img.alt,ready:true,uploading:false})));
    const result=await uploadReferenceFiles(files,{
      select:async(paths,mode)=>{if(mode==='filechooser'&&++batches===2)throw Error('JIMENG_REFERENCE_UPLOAD_TIMEOUT: second batch');await chooseReferenceFilesStandard(page,paths,{transport:mode});},
      read,clear:async()=>{clears++;await page.locator('#active img').evaluateAll(imgs=>imgs.forEach(img=>img.remove()));},
      audit:async count=>{const refs=await read();return {orderVerified:refs.length===count&&refs.every((r,i)=>r.src===files[i].name),uniqueCount:new Set(refs.map(r=>r.src)).size,duplicateCount:0};},
      wait:ms=>page.waitForTimeout(ms),settleMs:0,
    });
    assert.equal(result.count,12);assert.equal(result.uploadMode,'serial');assert.equal(clears,1);
    const picked=await page.evaluate(()=>picks);assert.deepEqual(picked.map(x=>x.length),[6,1,1,1,1,1,1]);
    assert.deepEqual(picked.flat(),files.map(x=>x.name));assert.equal(await page.evaluate(()=>payments),0);
    assert.equal(await page.locator('#active input').count(),0);
    await page.evaluate(()=>{for(let i=0;i<2;i++){const f=document.createElement('input');f.type='file';document.querySelector('#active').append(f)}});
    await assert.rejects(chooseReferenceFilesStandard(page,[files[0]],{transport:'html-input'}),/INPUT_UNAVAILABLE/);
  }finally{await browser.close()}
});
