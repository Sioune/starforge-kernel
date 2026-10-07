// Exercise the built subtitle editor with isolated draft/save acknowledgements.
// All production writes and all external origins are denied.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const output=resolve(process.argv[2]);mkdirSync(output,{recursive:true});
const production='http://127.0.0.1:8788',assemblyId='asm_jIte9Jtm';
const response=await fetch(production+'/api/assemblies/'+assemblyId,{signal:AbortSignal.timeout(30000)});
assert.equal(response.status,200);const detail=await response.json();assert.equal(detail.ok,true);
const root=resolve(import.meta.dirname,'..');
let server,origin=process.argv[3];
if(!origin){
 server=createServer(async(req,res)=>{
  try{
   const pathname=new URL(req.url,'http://localhost').pathname;
   if(!['GET','HEAD'].includes(req.method)){res.writeHead(403);res.end('Read-only acceptance');return;}
   if(pathname.startsWith('/api/')){
    const upstream=await fetch(production+req.url,{signal:AbortSignal.timeout(30000)});
    res.writeHead(upstream.status,{'Content-Type':upstream.headers.get('Content-Type')??'application/json'});res.end(Buffer.from(await upstream.arrayBuffer()));return;
   }
   const path=pathname.startsWith('/assets/')&&/^\/assets\/[\w.-]+$/.test(pathname)?join(root,'dist/web',pathname):join(root,'dist/web/index.html');
   res.writeHead(200,{'Content-Type':path.endsWith('.js')?'application/javascript':path.endsWith('.css')?'text/css':'text/html'});res.end(readFileSync(path));
  }catch(error){res.writeHead(500);res.end(String(error));}
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));origin=`http://127.0.0.1:${server.address().port}`;
}
assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
const {chromium}=await import(pathToFileURL('C:/Users/赵元章/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs'));
const browser=await chromium.launch({headless:true,executablePath:'C:/Users/赵元章/AppData/Local/Google/Chrome/Application/chrome.exe'});
const results=[],errors=[],deniedWrites=[];
const cues=()=>Array.from({length:27},(_,i)=>({id:`fixture_${i}`,kind:i===2?'narration':'dialogue',speaker:i===2?'旁白':'苏昭宁',text:i===4?'十年前的谢沉渊和十九岁的谢沉渊，从未见过。':`这是第${i+1}条完整字幕。`,startMs:i===4?25500:i*6000+1000,endMs:i===4?30500:i*6000+6000,shotId:`shot_${Math.floor(i/3)}`,shotCode:`SH${String(Math.floor(i/3)+1).padStart(3,'0')}`}));
const sourceTrack={id:'fixture_track',assemblyId,sourceRenderId:null,alignmentMode:'structured',status:'draft',progress:0,sourceRenderCurrent:true,stale:false,cues:cues(),style:{fontName:'Microsoft YaHei',fontSize:32,primaryColor:'#FFFFFF',narrationColor:'#FFE0B2',outlineColor:'#11151A',outlineWidth:2,marginBottom:81,maxCharsPerLine:16,showSpeaker:false},files:{srt:false,ass:false,video:false},fileName:null,pinned:false,error:null};
async function caseRun(name,test,viewport={width:1600,height:1100}){
 const context=await browser.newContext({viewport});await context.addInitScript(id=>localStorage.setItem('kernel.dramaId',id),detail.assembly.dramaId);
 const page=await context.newPage(),state={track:structuredClone(sourceTrack),payloads:[],holdSave:false,release:null};
 page.setDefaultTimeout(10000);
 page.on('pageerror',error=>errors.push({name,message:error.message}));
 await context.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url());if(url.origin!==origin)return route.abort();
  const subtitlesPath=`/api/assemblies/${assemblyId}/subtitles`;
  if(request.method()==='PATCH'&&url.pathname===subtitlesPath){
   const payload=request.postDataJSON();state.payloads.push(structuredClone(payload));
   if(state.holdSave)await new Promise(r=>state.release=r);
   state.track={...state.track,cues:payload.cues.map(c=>({...c,text:c.text.replace(/\s+/g,' ').trim()})).filter(c=>c.text&&c.endMs>=c.startMs+300).sort((a,b)=>a.startMs-b.startMs||a.endMs-b.endMs),style:payload.style};
   return route.fulfill({json:{ok:true,track:state.track}});
  }
  if(!['GET','HEAD'].includes(request.method())){deniedWrites.push({name,method:request.method(),path:url.pathname});return route.fulfill({status:403,json:{ok:false,error:{message:'Isolated browser validation denies production writes'}}});}
  const feeds={'/api/pipeline-feed':{lanes:[],pipelines:[]},'/api/jobs':{jobs:[]},'/api/assembly-renders':{renders:[]},'/api/assembly-subtitles':{tracks:[]},'/api/distribution/tasks':{tasks:[]}};
  if(feeds[url.pathname])return route.fulfill({json:{ok:true,...feeds[url.pathname]}});
  if(url.pathname===subtitlesPath)return route.fulfill({json:{ok:true,track:state.track}});
  if(url.pathname===`/api/assemblies/${assemblyId}`){const value=structuredClone(detail);value.assembly.renders=[];return route.fulfill({json:value});}
  return route.continue();
 });
 const open=async()=>{await page.goto(`${origin}/#/assembly/${assemblyId}`);await page.locator('.assembly-subtitle-cue').first().waitFor();await page.locator('.assembly-subtitle-toolbar').scrollIntoViewIfNeeded();};
 const row=i=>page.locator('.assembly-subtitle-cue').nth(i);
 const values=()=>page.locator('.assembly-subtitle-cue textarea').evaluateAll(nodes=>nodes.map(node=>node.value));
 const count=async n=>{await page.waitForFunction(n=>document.querySelectorAll('.assembly-subtitle-cue').length===n,n);};
 const focused=async i=>assert.equal(await row(i).locator('textarea').evaluate(node=>document.activeElement===node),true);
 try{await test({page,state,open,row,values,count,focused});results.push({name,passed:true});}
 catch(error){results.push({name,passed:false,error:String(error)});await page.screenshot({path:join(output,name+'-failed.png'),fullPage:true});}
 finally{state.release?.();await context.close();console.log(JSON.stringify(results.at(-1)));}
}
try{
 await caseRun('unselected-add-appends',async({page,open,row,count,focused})=>{await open();await page.getByRole('button',{name:'新增字幕',exact:true}).click();await count(28);assert.equal(await row(27).locator('textarea').inputValue(),'');await focused(27);});
 await caseRun('selected-middle-inserts-below',async({page,open,row,values,count,focused})=>{
  await open();await row(4).locator('textarea').click();assert(await row(4).evaluate(node=>node.classList.contains('selected')));
  await page.getByRole('button',{name:'新增字幕',exact:true}).click();await count(28);const texts=await values();assert.equal(texts[4],sourceTrack.cues[4].text);assert.equal(texts[5],'');assert.equal(texts[6],sourceTrack.cues[5].text);
  assert.equal(await row(5).locator('.assembly-subtitle-speaker').inputValue(),'苏昭宁');assert.match(await row(5).locator('.assembly-subtitle-time').innerText(),/SH002/);await focused(5);
 });
 await caseRun('split-and-save-reload',async({page,state,open,row,values,count,focused})=>{
  await open();await row(4).getByRole('button',{name:'拆分',exact:true}).click();await count(28);await focused(5);
  const texts=await values();assert.equal(texts[4]+texts[5],sourceTrack.cues[4].text);
  assert.equal(await row(4).locator('input[type=number]').nth(0).inputValue(),'25.5');assert.equal(await row(4).locator('input[type=number]').nth(1).inputValue(),'28.0');assert.equal(await row(5).locator('input[type=number]').nth(0).inputValue(),'28.0');assert.equal(await row(5).locator('input[type=number]').nth(1).inputValue(),'30.5');
  await page.locator('.assembly-subtitle-layout').screenshot({path:join(output,'split-preview.png')});
  await row(5).locator('textarea').fill(texts[5]+'可继续编辑');await page.getByRole('button',{name:'保存字幕',exact:true}).click();await page.getByText('字幕保存成功：文本、时间、样式及 SRT/ASS 文件已更新，并已绑定当前母版。',{exact:true}).waitFor();
  assert.equal(state.payloads.length,1);const saved=state.payloads[0].cues;
  assert.equal(saved[4].endMs,saved[5].startMs);assert.equal(saved[5].speaker,saved[4].speaker);assert.equal(saved[5].shotId,saved[4].shotId);assert.notEqual(saved[4].id,saved[5].id);
  await open();await count(28);assert.equal((await values())[5],texts[5]+'可继续编辑');
 });
 await caseRun('split-narration-repeatedly',async({open,row,count,focused})=>{await open();await row(2).getByRole('button',{name:'拆分',exact:true}).click();await count(28);assert.equal(await row(3).locator('select').inputValue(),'narration');assert.equal(await row(3).locator('.assembly-subtitle-speaker').inputValue(),'旁白');await row(3).getByRole('button',{name:'拆分',exact:true}).click();await count(29);await focused(4);});
 await caseRun('invalid-split-disabled',async({state,open,row})=>{state.track.cues[0].text='字';state.track.cues[1].endMs=state.track.cues[1].startMs+599;await open();assert(await row(0).getByRole('button',{name:'拆分',exact:true}).isDisabled());assert(await row(1).getByRole('button',{name:'拆分',exact:true}).isDisabled());});
 await caseRun('running-render-edit-disabled',async({page,state,open,row})=>{state.track.status='queued';await open();assert(await page.getByRole('button',{name:'新增字幕',exact:true}).isDisabled());assert(await row(4).getByRole('button',{name:'拆分',exact:true}).isDisabled());});
 await caseRun('split-during-save-keeps-new-draft',async({page,state,open,row,count,values})=>{
  await open();await row(4).locator('textarea').fill('一二三四五六七八');state.holdSave=true;await page.getByRole('button',{name:'保存字幕',exact:true}).click();
  const deadline=Date.now()+5000;while(!state.release){assert(Date.now()<deadline);await page.waitForTimeout(25);}
  await row(4).getByRole('button',{name:'拆分',exact:true}).click();await count(28);state.release();await page.getByText('已保存提交时的字幕；保存期间的新修改已保留，尚未保存。',{exact:true}).waitFor();assert.equal((await values())[4],'一二三四');assert.equal((await values())[5],'五六七八');assert(await page.getByRole('button',{name:'保存字幕',exact:true}).isEnabled());
 });
 await caseRun('delete-keeps-neighbour-selection',async({page,open,row,count})=>{await open();await row(4).getByRole('button',{name:'删除',exact:true}).click();await count(26);assert(await row(4).evaluate(node=>node.classList.contains('selected')));await page.getByRole('button',{name:'新增字幕',exact:true}).click();await count(27);assert.equal(await row(5).locator('textarea').inputValue(),'');});
 await caseRun('narrow-editor-split-visible',async({page,open,row,count})=>{await open();const button=row(4).getByRole('button',{name:'拆分',exact:true});await button.click();await count(28);
  const fits=await row(5).evaluate(node=>{const list=node.closest('.assembly-subtitle-cues').getBoundingClientRect(),actions=node.querySelector('.assembly-subtitle-cue-actions').getBoundingClientRect(),text=node.querySelector('textarea').getBoundingClientRect();return {inside:actions.right<=list.right&&actions.left>=list.left,separate:text.right<=actions.left};});assert.deepEqual(fits,{inside:true,separate:true});
  await page.locator('.assembly-subtitle-layout').screenshot({path:join(output,'split-narrow.png')});},{width:1000,height:1000});
 assert.deepEqual(deniedWrites,[]);assert.deepEqual(errors,[]);assert(results.every(result=>result.passed),JSON.stringify(results));
}finally{await browser.close();if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}writeFileSync(join(output,'browser-results.json'),JSON.stringify({at:new Date().toISOString(),origin,productionWrites:0,results,errors,deniedWrites},null,2));}
console.log(JSON.stringify({passed:true,cases:results.length,productionWrites:0,results}));
