// Regression tests for the current (post-revamp) Jimeng asset-library flow.
// The real site: cards carry the original file name + a stable data-asset-id,
// content-deduplicated uploads produce no new card, thumbnails are re-encoded,
// and the composer exposes data-native-reference-body / data-reference-expander.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chooseReferenceFilesStandard, readVisibleReferenceSnapshot, clearOwnedReferenceImages, clearComposerLibrarySelection, pickLibraryCards, readLibraryCards, libraryCardName, expandReferencePanel, removeLibraryMaterials } from './reference-upload.mjs';

const CHROME = process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PIXEL = 'data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%272%27 height=%272%27%3E%3Crect width=%272%27 height=%272%27 fill=%27%23222%27/%3E%3C/svg%3E';

const uploadDir = mkdtempSync(join(tmpdir(), 'starforge-ref-'));
writeFileSync(join(uploadDir, '01-reference.jpg'), Buffer.from([0xFF, 0xD8, 0xFF, 0xDB, 0x00, 0x43, 0x00, 0xFF, 0xD9]));

async function withPage(html, run) {
  const { default: playwright } = await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser = await playwright.chromium.launch({ executablePath: CHROME, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(html);
    return await run(page);
  } finally {
    await browser.close();
  }
}

test('lib: 文件名与稳定素材ID优先，无关素材不阻塞', async () => {
  const cards = [
    { name: '01-reference.jpg', assetId: 'uploaded:1', src: 'u1', selected: false, uploading: false, loading: false, ready: true },
    { name: 'other.png', assetId: 'uploaded:9', src: 'u9', selected: false, uploading: false, loading: false, ready: true },
  ];
  const match = async (_paths, sources) => (sources[0] === 'u1' ? sources : undefined);
  const picks = await pickLibraryCards(['C:\\tasks\\job-upload\\01-reference.jpg'], cards, { matchLibraryImages: match });
  assert.equal(picks.length, 1);
  assert.equal(picks[0].assetId, 'uploaded:1');
  // 同名但画面不同的旧素材不能被占位
  const stale = [cards[0]];
  assert.equal(await pickLibraryCards(['C:\\tasks\\job-upload\\01-reference.jpg'], stale, { matchLibraryImages: async () => undefined }), undefined);
  // 同名多张时只接受唯一通过画面核验的一张
  const dupes = [cards[0], { ...cards[0], assetId: 'uploaded:2', src: 'u2' }];
  // 同名同内容的重复（双工作位共用账号）按稳定ID取第一张；只有一张通过画面核验时取那一张
  assert.equal((await pickLibraryCards(['01-reference.jpg'], dupes, { matchLibraryImages: async (_p, s) => s }))[0].assetId, 'uploaded:1');
  assert.equal((await pickLibraryCards(['01-reference.jpg'], dupes, { matchLibraryImages: async (_p, s) => (s[0] === 'u2' ? s : undefined) }))[0].assetId, 'uploaded:2');
  // 已选中的卡片不参与匹配
  assert.equal(await pickLibraryCards(['01-reference.jpg'], [{ ...cards[0], selected: true }], { matchLibraryImages: async (_p, s) => s }), undefined);
  assert.equal(libraryCardName('C:\\a\\b\\09-reference.jpg'), '09-reference.jpg');
});

test('素材已上传但缩略图被裁切：按原任务顺序唯一匹配并选择，不再上传', {timeout:90000}, async () => {
  const cards = [3,1,2].map(n=>`<div aria-label="old-${n}.jpg" data-asset-id="uploaded:${n}" data-selected="false" style="display:inline-block;width:50px;height:50px" onclick="toggle(this)"><img style="width:40px;height:40px" src="${PIXEL}?${n}"></div>`).join('');
  const html=`<div data-content-generator-references="true" style="width:260px;height:120px"><div id="trigger" role="button" class="reference-upload-current" aria-label="资产库" aria-haspopup="dialog" aria-expanded="false" style="width:40px;height:40px" onclick="openLib()"></div></div>
  <div id="lib" role="dialog" hidden><div role="button" aria-label="上传素材" style="width:80px;height:30px" onclick="uploads++">上传素材</div>${cards}<span id="count">选中 0 项</span><button onclick="confirmSel()">确认</button></div>
  <script>window.uploads=0;window.order=[];function openLib(){trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls','lib');lib.hidden=false} function toggle(el){el.setAttribute('data-selected','true');order.push(el.getAttribute('data-asset-id'));count.textContent='选中 '+order.length+' 项'}function confirmSel(){lib.hidden=true;trigger.setAttribute('aria-expanded','false')}</script>`;
  await withPage(html,async page=>{
    const paths=['01-reference.jpg','02-reference.jpg','03-reference.jpg'];
    const result=await chooseReferenceFilesStandard(page,paths,{reconcileOnly:true,matchLibraryImages:async(_paths,sources,opts)=>
      opts?.libraryThumbnail ? [sources[1],sources[2],sources[0]] : undefined});
    assert.deepEqual(result.selectedAssetIds,['uploaded:1','uploaded:2','uploaded:3']);
    assert.deepEqual(result.cleanupAssetIds,[]);
    assert.deepEqual(await page.evaluate(()=>({uploads,order})),{uploads:0,order:['uploaded:1','uploaded:2','uploaded:3']});
  });
  await withPage(html,async page=>{
    await assert.rejects(chooseReferenceFilesStandard(page,['01-reference.jpg','02-reference.jpg','03-reference.jpg'],
      {reconcileOnly:true,matchLibraryImages:async()=>undefined}),/JIMENG_LIBRARY_MATCH_UNCERTAIN/);
    assert.deepEqual(await page.evaluate(()=>({uploads,order})),{uploads:0,order:[]});
  });
});

test('新版素材库确认按钮展示数量：安全选择既有素材，不重复上传或清理', {timeout:60000}, async () => {
  const cards=[3,1,2].map(n=>`<button aria-label="old-${n}.jpg" data-asset-id="uploaded:${n}" data-selected="false" style="width:50px;height:50px" onclick="toggle(this)"><img style="width:40px;height:40px" src="${PIXEL}?${n}"></button>`).join('');
  const html=`<div data-content-generator-references="true" style="width:260px;height:120px"><div id="trigger" role="button" class="reference-upload-current" aria-haspopup="dialog" aria-expanded="false" style="width:40px;height:40px" onclick="openLib()"></div></div>
  <div id="lib" role="dialog" hidden><div role="button" aria-label="上传素材" style="width:80px;height:30px" onclick="uploads++">上传素材</div>${cards}<button id="confirmButton" disabled onclick="confirmSel()">确认 (0)</button></div>
  <script>window.uploads=0;window.order=[];function openLib(){trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls','lib');lib.hidden=false} function toggle(el){el.setAttribute('data-selected','true');order.push(el.getAttribute('data-asset-id'));confirmButton.textContent='确认 ('+order.length+')';confirmButton.disabled=false}function confirmSel(){lib.hidden=true;trigger.setAttribute('aria-expanded','false')}</script>`;
  await withPage(html,async page=>{
    const result=await chooseReferenceFilesStandard(page,['01-reference.jpg','02-reference.jpg','03-reference.jpg'],{reconcileOnly:true,matchLibraryImages:async(_p,s,o)=>o?.libraryThumbnail?[s[1],s[2],s[0]]:undefined});
    assert.deepEqual(result.selectedAssetIds,['uploaded:1','uploaded:2','uploaded:3']);
    assert.deepEqual(result.cleanupAssetIds,[]);
    assert.deepEqual(await page.evaluate(()=>({uploads,order})),{uploads:0,order:['uploaded:1','uploaded:2','uploaded:3']});
  });
});

test('新任务素材库残留同名旧选择：先取消勾选，再按本任务顺序选图', {timeout:60000}, async () => {
  const card=(name,id,on)=>`<button aria-label="${name}" data-asset-id="uploaded:${id}" data-selected="${on}" style="width:50px;height:50px" onclick="toggle(this)"><img style="width:40px;height:40px" src="${PIXEL}?${id}"></button>`;
  const html=`<div data-content-generator-references="true" style="width:260px;height:120px"><div id="trigger" role="button" class="reference-upload-current" aria-haspopup="dialog" aria-expanded="false" style="width:40px;height:40px" onclick="openLib()"></div></div>
  <div id="lib" role="dialog" hidden><div role="button" aria-label="上传素材" style="width:80px;height:30px" onclick="uploads++">上传素材</div>${card('01-reference.jpg','old1',true)}${card('02-reference.jpg','old2',true)}${card('01-reference.jpg','new1',false)}${card('02-reference.jpg','new2',false)}<button id="confirmButton" onclick="confirmSel()">确认 (2)</button></div>
  <script>window.uploads=0;window.actions=[];window.selected=2;function openLib(){trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls','lib');lib.hidden=false} function toggle(el){const was=el.getAttribute('data-selected')==='true';el.setAttribute('data-selected',was?'false':'true');actions.push([el.getAttribute('data-asset-id'),!was]);selected+=was?-1:1;setTimeout(()=>{confirmButton.textContent='确认 ('+selected+')'},200)}function confirmSel(){lib.hidden=true;trigger.setAttribute('aria-expanded','false')}</script>`;
  await withPage(html,async page=>{
    const result=await chooseReferenceFilesStandard(page,['01-reference.jpg','02-reference.jpg'],{reconcileOnly:true,matchLibraryImages:async(paths,sources,o)=>{
      if(o?.libraryThumbnail) return [sources.find(x=>x.endsWith('?new1')),sources.find(x=>x.endsWith('?new2'))];
      return sources[0]?.endsWith('?new1') || sources[0]?.endsWith('?new2') ? sources : undefined;
    }});
    assert.deepEqual(result.selectedAssetIds,['uploaded:new1','uploaded:new2']);
    assert.deepEqual(result.cleanupAssetIds,[]);
    assert.deepEqual(await page.evaluate(()=>({uploads,actions})),{uploads:0,actions:[['uploaded:old1',false],['uploaded:old2',false],['uploaded:new1',true],['uploaded:new2',true]]});
    assert.equal(await page.locator('[data-asset-id]').count(),4);
  });
});

test('生成后清除素材库勾选而保留图片，归属变化时停止', {timeout:60000}, async () => {
  const cards=[1,2].map(n=>`<button data-asset-id="uploaded:${n}" data-selected="true" aria-label="${n}-reference.jpg" style="width:50px;height:50px" onclick="toggle(this)"><img style="width:40px;height:40px" src="${PIXEL}?${n}"></button>`).join('');
  const html=`<div data-content-generator-references="true" style="width:260px;height:120px"><div id="trigger" role="button" aria-label="资产库" aria-haspopup="dialog" aria-expanded="false" style="width:40px;height:40px" onclick="openLib()"></div></div>
  <div id="lib" role="dialog" hidden>${cards}<button id="confirmButton">确认 (2)</button></div>
  <script>window.selected=2;function openLib(){trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls','lib');lib.hidden=false}function toggle(el){el.setAttribute('data-selected','false');selected--;confirmButton.textContent='确认 ('+selected+')'}document.addEventListener('keydown',e=>{if(e.key==='Escape'){lib.hidden=true;trigger.setAttribute('aria-expanded','false')}})</script>`;
  await withPage(html,async page=>{
    const result=await clearComposerLibrarySelection(page,{isCurrent:async()=>true});
    assert.equal(result.removed,2);
    assert.equal(await page.locator('[data-asset-id]').count(),2);
    assert.equal(await page.locator('[data-selected="true"]').count(),0);
    assert.equal(await page.locator('#lib').isVisible(),false);
  });
  await withPage(html,async page=>{
    await assert.rejects(clearComposerLibrarySelection(page,{isCurrent:async()=>false}),/JIMENG_UPLOAD_INPUT_CHANGED/);
    assert.equal(await page.locator('[data-selected="true"]').count(),2);
  });
  await withPage(html,async page=>{
    await assert.rejects(clearComposerLibrarySelection(page,{isCurrent:async()=>true,verifySelected:async()=>false}),/旧选择与原任务素材不一致/);
    assert.equal(await page.locator('[data-selected="true"]').count(),2);
  });
});

test('生成后素材库弹窗先出现、确认按钮稍后加载时仍能清除勾选', {timeout:30000}, async () => {
  const html=`<div data-content-generator-references="true" style="width:260px;height:120px"><div id="trigger" role="button" aria-label="资产库" aria-haspopup="dialog" aria-expanded="false" style="width:40px;height:40px" onclick="openLib()"></div></div>
  <div id="lib" role="dialog" hidden><button data-asset-id="uploaded:one" data-selected="true" aria-label="01-reference.jpg" style="width:50px;height:50px" onclick="toggle(this)"><img style="width:40px;height:40px" src="${PIXEL}"></button><button id="confirmButton" hidden>确认 (1)</button></div>
  <script>function openLib(){trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls','lib');lib.hidden=false;setTimeout(()=>confirmButton.hidden=false,700)}function toggle(el){el.setAttribute('data-selected','false');confirmButton.textContent='确认 (0)'}document.addEventListener('keydown',e=>{if(e.key==='Escape'){lib.hidden=true;trigger.setAttribute('aria-expanded','false')}})</script>`;
  await withPage(html,async page=>{
    const result=await clearComposerLibrarySelection(page,{isCurrent:async()=>true,verifySelected:async cards=>cards.length===1});
    assert.equal(result.removed,1);
    assert.equal(await page.locator('[data-asset-id]').count(),1);
    assert.equal(await page.locator('[data-selected="true"]').count(),0);
  });
});

test('素材库选择没有全部显示时停止，不取消已选素材、不补传', {timeout:60000}, async () => {
  const html=`<div data-content-generator-references="true" style="width:260px;height:120px"><div id="trigger" role="button" class="reference-upload-current" aria-haspopup="dialog" aria-expanded="false" style="width:40px;height:40px" onclick="openLib()"></div></div>
  <div id="lib" role="dialog" hidden><div role="button" aria-label="上传素材" style="width:80px;height:30px" onclick="uploads++">上传素材</div><button aria-label="01-reference.jpg" data-asset-id="uploaded:old1" data-selected="true" style="width:50px;height:50px" onclick="toggles++"><img style="width:40px;height:40px" src="${PIXEL}"></button><button>确认 (2)</button></div>
  <script>window.uploads=0;window.toggles=0;function openLib(){trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls','lib');lib.hidden=false}</script>`;
  await withPage(html,async page=>{
    await assert.rejects(chooseReferenceFilesStandard(page,['01-reference.jpg'],{reconcileOnly:true,matchLibraryImages:async()=>undefined}),/旧选择未全部显示/);
    assert.deepEqual(await page.evaluate(()=>({uploads,toggles})),{uploads:0,toggles:0});
  });
});

test('lib: 内容去重后素材库不新增卡片，仍按文件名复用已有素材且不上传', { timeout: 60000 }, async () => {
  await withPage(`<div data-content-generator-references="true" style="width:260px;height:120px">
    <div id="trigger" role="button" aria-label="资产库" aria-haspopup="dialog" aria-expanded="false" class="reference-upload-x" style="width:40px;height:40px" onclick="openLib()"></div>
  </div>
  <div id="lib" role="dialog" hidden>
    <div role="button" aria-label="上传素材" style="width:80px;height:30px" onclick="document.getElementById('files').click()">上传素材</div>
    <input id="files" type="file" hidden onchange="doUpload(this)">
    <div class="card-x" aria-label="01-reference.jpg" data-asset-id="uploaded:1" data-selected="false" onclick="toggle(this)"><img style="width:40px;height:40px" src="${PIXEL}"></div>
    <div class="card-x" aria-label="unrelated.png" data-asset-id="uploaded:9" data-selected="false" onclick="toggle(this)"><img style="width:40px;height:40px" src="${PIXEL}"></div>
    <span id="count">选中 0 项</span>
    <button onclick="confirmSel()">确认</button>
  </div>
  <script>
    window.uploads=0;window.confirms=0;window.selected=0;
    function openLib(){trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls','lib');lib.hidden=false}
    function toggle(el){el.setAttribute('data-selected','true');selected++;count.textContent='选中 '+selected+' 项'}
    function confirmSel(){confirms++;window.confirmedSelection=count.textContent;lib.hidden=true;trigger.setAttribute('aria-expanded','false')}
    function doUpload(input){uploads+=input.files.length}
  </script>`, async page => {
    const picked = await chooseReferenceFilesStandard(page, [join(uploadDir, '01-reference.jpg')], {
      matchLibraryImages: async (_paths, sources) => sources,
    });
    assert.equal(picked.assetLibrary, true);
    assert.deepEqual(picked.cleanupAssetIds, []);
    assert.deepEqual(await page.evaluate(() => ({ uploads, confirms, selected: confirmedSelection })), { uploads: 0, confirms: 1, selected: '选中 1 项' });
  });
});

test('lib: 同名旧素材画面不符时必须重新上传，并按新卡片归属选图', { timeout: 60000 }, async () => {
  await withPage(`<div data-content-generator-references="true" style="width:260px;height:120px">
    <div id="trigger" role="button" aria-label="资产库" aria-haspopup="dialog" aria-expanded="false" class="reference-upload-x" style="width:40px;height:40px" onclick="openLib()"></div>
  </div>
  <div id="lib" role="dialog" hidden>
    <div role="button" aria-label="上传素材" style="width:80px;height:30px" onclick="document.getElementById('files').click()">上传素材</div>
    <input id="files" type="file" hidden onchange="doUpload(this)">
    <div class="card-x" aria-label="01-reference.jpg" data-asset-id="uploaded:old" data-selected="false" onclick="toggle(this)"><img style="width:40px;height:40px" src="${PIXEL}?old"></div>
    <span id="count">选中 0 项</span>
    <button onclick="confirmSel()">确认</button>
  </div>
  <script>
    window.uploads=0;window.confirms=0;window.selected=0;
    function openLib(){trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls','lib');lib.hidden=false}
    function toggle(el){el.setAttribute('data-selected','true');selected++;count.textContent='选中 '+selected+' 项'}
    function confirmSel(){confirms++;window.confirmedSelection=count.textContent;lib.hidden=true;trigger.setAttribute('aria-expanded','false')}
    function doUpload(input){uploads+=input.files.length;
      for(const f of input.files){const c=document.createElement('div');c.className='card-x';c.setAttribute('aria-label',f.name);
        c.setAttribute('data-asset-id','uploaded:new-'+uploads);c.setAttribute('data-selected','false');
        c.onclick=()=>toggle(c);const img=document.createElement('img');img.style.cssText='width:40px;height:40px';
        img.src=URL.createObjectURL(f);c.appendChild(img);lib.insertBefore(c,count)}}
  </script>`, async page => {
    await chooseReferenceFilesStandard(page, [join(uploadDir, '01-reference.jpg')], {
      matchLibraryImages: async (_paths, sources) => (String(sources[0]).startsWith('blob:') ? sources : undefined),
    });
    assert.deepEqual(await page.evaluate(() => ({ uploads, confirms, selected: confirmedSelection })), { uploads: 1, confirms: 1, selected: '选中 1 项' });
  });
});

test('composer: 新附件卡结构（data-native-reference-body）可读取、展开与删除', { timeout: 60000 }, async () => {
  const body = name => `<div class="content-y">
    <button type="button" data-native-reference-body="true" aria-label="添加到输入框 · ${name}"><img style="width:24px;height:32px" src="${PIXEL}?${name}"></button>
    <button type="button" data-native-reference-action="remove" aria-label="移除 · 参考内容" style="width:10px;height:10px" onclick="this.closest('.card-y').remove();sync()"></button>
  </div>`;
  const card = (index, name) => `<div class="card-y" data-index="${index}"><div role="group"><div class="trigger-y"><div class="reference-y">${body(name)}</div></div></div></div>`;
  const html = `<style>#cards.collapsed .card-y + .card-y { display: none; }</style>
  <div data-content-generator-references="true" data-has-references="true" style="width:400px;height:160px">
    <button type="button" data-reference-expander="true" aria-label="查看全部" style="width:20px;height:20px" onclick="togglePanel()"></button>
    <div id="cards" class="collapsed">${card(0, '01-reference')}${card(1, '02-reference')}</div>
  </div>
  <script>
    function togglePanel(){const cards=document.getElementById('cards');const expander=document.querySelector('[data-reference-expander]');
      const collapsed=cards.classList.toggle('collapsed');expander.setAttribute('aria-label',collapsed?'查看全部':'收起素材面板')}
    function sync(){if(!document.querySelectorAll('[data-native-reference-body]').length){document.getElementById('cards').classList.add('collapsed');
      document.querySelector('[data-reference-expander]').setAttribute('aria-label','查看全部')}}
  </script>`;
  await withPage(html, async page => {
    await page.waitForTimeout(400);
    const snapshot = await readVisibleReferenceSnapshot(page);
    assert.equal(snapshot.length, 2, '展开后应读取全部附件');
    assert.deepEqual(snapshot.map(item => item.name), ['01-reference', '02-reference']);
    assert.ok(snapshot.every(item => item.removable), '新卡片必须暴露删除入口');
    assert.equal(await page.locator('#cards').evaluate(el => el.classList.contains('collapsed')), false);
    const cleared = await clearOwnedReferenceImages(page);
    assert.equal(cleared.removed, 2);
    assert.equal(await page.locator('[data-native-reference-body]').count(), 0);
  });
});
test('lib: 平台去重返回 reused_material 时按素材ID选回原素材，不依赖缩略图像素', { timeout: 60000 }, async () => {
  await withPage(`<div data-content-generator-references="true" style="width:260px;height:120px">
    <div id="trigger" role="button" aria-label="资产库" aria-haspopup="dialog" aria-expanded="false" class="reference-upload-x" style="width:40px;height:40px" onclick="openLib()"></div>
  </div>
  <div id="lib" role="dialog" hidden>
    <div role="button" aria-label="上传素材" style="width:80px;height:30px" onclick="document.getElementById('files').click()">上传素材</div>
    <input id="files" type="file" hidden onchange="doUpload(this)">
    <div class="card-x" aria-label="01-reference.jpg" data-asset-id="uploaded:777" data-selected="false" onclick="toggle(this)"><img style="width:40px;height:40px" src="${PIXEL}?stale"></div>
    <span id="count">选中 0 项</span>
    <button onclick="confirmSel()">确认</button>
  </div>
  <script>
    window.uploads=0;window.confirms=0;window.selected=0;
    function openLib(){trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls','lib');lib.hidden=false}
    function toggle(el){el.setAttribute('data-selected','true');selected++;count.textContent='选中 '+selected+' 项'}
    function confirmSel(){confirms++;window.confirmedSelection=count.textContent;lib.hidden=true;trigger.setAttribute('aria-expanded','false')}
    async function doUpload(input){uploads+=input.files.length;
      await fetch('http://starforge.invalid/mweb/v1/uploaded_material/prepare',{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({filename:input.files[0].name})});
    }
  </script>`, async page => {
    await page.route('**/mweb/v1/uploaded_material/prepare', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ret: '0', data: { reused_material: { material_id: '777', filename: '01-reference.jpg' } } }),
    }));
    const picked = await chooseReferenceFilesStandard(page, [join(uploadDir, '01-reference.jpg')], {
      matchLibraryImages: async () => undefined,
    });
    assert.equal(picked.assetLibrary, true);
    assert.deepEqual(picked.cleanupAssetIds, []);
    assert.deepEqual(await page.evaluate(() => ({ uploads, confirms, selected: confirmedSelection })), { uploads: 1, confirms: 1, selected: '选中 1 项' });
  });
});

test('lib: 重开素材库残留上一批选中时先取消，再选本批素材', { timeout: 60000 }, async () => {
  const extra = ['03-reference.jpg', '04-reference.jpg'];
  for (const name of extra) writeFileSync(join(uploadDir, name), Buffer.from([0xFF, 0xD8, 0xFF, 0xDB, 0x00, 0x43, 0x00, 0xFF, 0xD9]));
  const card = (name, asset, selected) => `<div class="card-x" aria-label="${name}" data-asset-id="uploaded:${asset}" data-selected="${selected}" onclick="toggle(this)"><img style="width:40px;height:40px" src="${PIXEL}?${asset}"></div>`;
  await withPage(`<div data-content-generator-references="true" style="width:260px;height:120px">
    <div id="trigger" role="button" aria-label="资产库" aria-haspopup="dialog" aria-expanded="false" class="reference-upload-x" style="width:40px;height:40px" onclick="openLib()"></div>
  </div>
  <div id="lib" role="dialog" hidden>
    <div role="button" aria-label="上传素材" style="width:80px;height:30px" onclick="document.getElementById('files').click()">上传素材</div>
    <input id="files" type="file" hidden onchange="doUpload(this)">
    ${card('01-reference.jpg', 'a1', true)}${card('02-reference.jpg', 'a2', true)}${card('03-reference.jpg', 'a3', false)}${card('04-reference.jpg', 'a4', false)}
    <span id="count">选中 2 项</span>
    <button onclick="confirmSel()">确认</button>
  </div>
  <script>
    window.uploads=0;window.confirms=0;window.selected=2;
    function openLib(){trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls','lib');lib.hidden=false}
    function toggle(el){const on=el.getAttribute('data-selected')==='true';el.setAttribute('data-selected',on?'false':'true');
      selected+=on?-1:1;count.textContent='选中 '+Math.max(0,selected)+' 项'}
    function confirmSel(){confirms++;window.confirmedSelection=count.textContent;lib.hidden=true;trigger.setAttribute('aria-expanded','false')}
    function doUpload(input){uploads+=input.files.length}
  </script>`, async page => {
    const picked = await chooseReferenceFilesStandard(page, [join(uploadDir, '03-reference.jpg'), join(uploadDir, '04-reference.jpg')], {
      matchLibraryImages: async (_paths, sources) => sources,
    });
    assert.equal(picked.assetLibrary, true);
    assert.deepEqual(await page.evaluate(() => ({ uploads, confirms, selected: confirmedSelection })), { uploads: 0, confirms: 1, selected: '选中 2 项' });
  });
});

test('lib: 按素材ID定向删除上传历史，未指定素材保留', { timeout: 60000 }, async () => {
  const cell = (asset, name) => `<div class="card-cell-x">
    <button class="card-x" aria-label="${name}" data-asset-id="uploaded:${asset}" onclick="toggle(this)"><img style="width:40px;height:40px" src="${PIXEL}?${asset}"></button>
    <div class="card-actions-x">
      <button aria-label="从上传历史移除 · ${name}" onclick="askDelete('${asset}','${name}')" style="width:12px;height:12px"></button>
    </div>
  </div>`;
  await withPage(`<div data-content-generator-references="true" style="width:260px;height:120px">
    <div id="trigger" role="button" aria-label="资产库" aria-haspopup="dialog" aria-expanded="false" class="reference-upload-x" style="width:40px;height:40px" onclick="openLib()"></div>
  </div>
  <div id="lib" role="dialog" hidden>
    ${cell('1', '01-reference.jpg')}${cell('2', '02-reference.jpg')}
    <span id="count">选中 0 项</span>
  </div>
  <script>
    function openLib(){trigger.setAttribute('aria-expanded','true');trigger.setAttribute('aria-controls','lib');lib.hidden=false}
    function toggle(el){}
    function askDelete(asset, name){window.pending={asset,name};document.getElementById('confirm').hidden=false;
      document.getElementById('confirmText').textContent='确认删除 将从上传历史移除 1 项素材 '+name;}
    function doDelete(){const p=window.pending;const card=document.querySelector('[data-asset-id="uploaded:'+p.asset+'"]');
      if(card)card.closest('.card-cell-x').remove();document.getElementById('confirm').hidden=true;window.deleted=(window.deleted||0)+1;}
  </script>
  <div id="confirm" role="dialog" hidden><div id="confirmText"></div>
    <button onclick="document.getElementById('confirm').hidden=true">取消</button>
    <button onclick="doDelete()">删除</button>
  </div>`, async page => {
    const result = await removeLibraryMaterials(page, [{ assetId: 'uploaded:1' }]);
    assert.deepEqual({ removed: result.removed, skipped: result.skipped }, { removed: 1, skipped: 0 });
    assert.equal(await page.locator('[data-asset-id="uploaded:1"]').count(), 0);
    assert.equal(await page.locator('[data-asset-id="uploaded:2"]').count(), 1);
  });
});

test('lib: 同名同内容的重复素材（双工作位）可任选其一，且同批不重复点同一张', async () => {
  const card = (asset, src) => ({ name: '01-reference.jpg', assetId: `uploaded:${asset}`, src, selected: false, uploading: false, loading: false, ready: true });
  const cards = [card('200', 'u200'), card('100', 'u100')];
  const match = async (_paths, sources) => sources;
  const one = await pickLibraryCards(['01-reference.jpg'], cards, { matchLibraryImages: match });
  assert.equal(one.length, 1);
  assert.equal(one[0].assetId, 'uploaded:100', '按稳定素材ID排序取第一张，结果确定');
  // 两个路径内容相同、库里也是两张同内容卡片：必须各取一张，不能重复点同一张
  const two = await pickLibraryCards(['01-reference.jpg', '01-reference.jpg'], cards, { matchLibraryImages: match });
  assert.deepEqual(two.map(c => c.assetId), ['uploaded:100', 'uploaded:200']);
  // 只有一张可用卡片时，两个路径不能都点它
  assert.equal(await pickLibraryCards(['01-reference.jpg', '01-reference.jpg'], [card('100', 'u100')], { matchLibraryImages: match }), undefined);
});
