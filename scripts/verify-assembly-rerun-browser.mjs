// Validate the built reassembly entry with real read-only episode data and
// isolated pipeline acknowledgements. Never send a production mutation.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const output=resolve(process.argv[2]);mkdirSync(output,{recursive:true});
const production='http://127.0.0.1:8788',root=resolve(import.meta.dirname,'..');
const ids=['eps_flfRNQG9','eps_TT3lGvGx'],fixtures={};
for(const id of ids){
 const read=async suffix=>{const response=await fetch(`${production}/api/episodes/${id}${suffix}`,{signal:AbortSignal.timeout(30000)});assert.equal(response.status,200);return response.json();};
 const [episode,pipeline]=await Promise.all([read(''),read('/pipeline?view=summary')]);
 assert.equal(episode.ok,true);assert.equal(pipeline.ok,true);fixtures[id]={episode,pipeline};
}
assert(fixtures[ids[0]].pipeline.pipeline,'A persisted pipeline supplies the full response shape');
let server,origin=process.argv[3];
if(!origin){
 server=createServer(async(req,res)=>{
  try{
   if(!['GET','HEAD'].includes(req.method)){res.writeHead(403);res.end('Read-only acceptance');return;}
   const pathname=new URL(req.url,'http://localhost').pathname;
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
async function check(name,id,configure,verify){
 const state={episode:structuredClone(fixtures[id].episode),pipeline:structuredClone(fixtures[ids[0]].pipeline.pipeline),writes:[],previews:0};
 state.pipeline.episodeId=id;state.pipeline.status='attention';state.pipeline.stage='render-subtitles';state.pipeline.activeJobId=null;
 state.pipeline.directorWarnings=[];state.pipeline.counts.shots=state.episode.shots.length;state.pipeline.counts.videos=state.episode.shots.length;
 state.pipeline.outputs.assemblyId=id===ids[0]?'asm_33HRV3i0':'asm_jsw7ZANg';
 configure(state);
 const context=await browser.newContext({viewport:{width:1600,height:1100}});
 await context.addInitScript(id=>localStorage.setItem('kernel.dramaId',id),state.episode.episode.dramaId);
 const page=await context.newPage();page.setDefaultTimeout(10000);
 page.on('pageerror',error=>errors.push({name,message:error.message}));
 await context.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url());if(url.origin!==origin)return route.abort();
  if(request.method()==='POST'&&url.pathname===`/api/episodes/${id}/pipeline/start-assembly`){
   state.writes.push({method:request.method(),path:url.pathname,payload:request.postDataJSON()});
   return route.fulfill({status:202,json:{ok:true,pipeline:state.pipeline}});
  }
  if(!['GET','HEAD'].includes(request.method())){deniedWrites.push({name,method:request.method(),path:url.pathname});return route.fulfill({status:403,json:{ok:false,error:{message:'Production writes denied'}}});}
  if(url.pathname===`/api/episodes/${id}`)return route.fulfill({json:state.episode});
  if(url.pathname===`/api/episodes/${id}/pipeline`)return route.fulfill({json:{ok:true,pipeline:state.pipeline}});
  if(url.pathname===`/api/episodes/${id}/pipeline/preview`)state.previews++;
  const feeds={'/api/pipeline-feed':{lanes:[],pipelines:[]},'/api/jobs':{jobs:[]},'/api/assembly-renders':{renders:[]},'/api/assembly-subtitles':{tracks:[]},'/api/distribution/tasks':{tasks:[]}};
  if(feeds[url.pathname])return route.fulfill({json:{ok:true,...feeds[url.pathname]}});
  return route.continue();
 });
 try{
  await page.goto(`${origin}/#/episode/${id}`);await page.locator('.episode-pipeline-card').waitFor();
  // Wait for the summary request before checking missing/disabled actions.
  const statusLabel=state.pipeline?.status==='running'?'自动运行中':state.pipeline?.status==='waiting-upload'?'待上传超分正片':state.pipeline?'需要处理':'尚未启动';
  await page.getByText(statusLabel,{exact:true}).first().waitFor();
  await verify({page,state});assert.equal(state.previews,0,'Entry cannot depend on manually opening resume diagnostics');
  results.push({name,passed:true,isolatedActionCalls:state.writes.length});
 }catch(error){results.push({name,passed:false,error:String(error)});await page.screenshot({path:join(output,name+'-failed.png'),fullPage:true});}
 finally{await context.close();console.log(JSON.stringify(results.at(-1)));}
}
try{
 await check('E03-manual-assembly-without-pipeline',ids[1],s=>{s.pipeline=null;s.episode.episode.assemblyComplete=true;},async({page})=>{
  const button=page.getByRole('button',{name:'按最新内容重新自动总装',exact:true});await button.waitFor();assert(await button.isEnabled());
  await page.locator('.episode-pipeline-card').screenshot({path:join(output,'legacy-reassembly-entry.png')});
 });
 await check('E02-running-entry-remains-visible',ids[0],s=>{s.pipeline.status='running';s.episode.episode.assemblyComplete=false;},async({page})=>{
  const button=page.getByRole('button',{name:'按最新内容重新自动总装',exact:true});await button.waitFor();assert(await button.isDisabled());
  assert(await page.getByText('当前自动化仍在运行，完成或暂停后可按最新内容重新总装。',{exact:true}).isVisible());
 });
 await check('E02-failed-render-can-reassemble',ids[0],s=>{s.episode.episode.assemblyComplete=false;},async({page,state})=>{
  const button=page.getByRole('button',{name:'按最新内容重新自动总装',exact:true});assert(await button.isEnabled());
  page.once('dialog',dialog=>dialog.accept());
  const response=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith(`/api/episodes/${ids[0]}/pipeline/start-assembly`));
  await button.click();assert.equal((await response).status(),202);
  assert.equal(state.writes.length,1);assert.equal(state.writes[0].path,`/api/episodes/${ids[0]}/pipeline/start-assembly`);
  assert.deepEqual(state.writes[0].payload,{includeRecap:false,includePreview:true,includeBgm:true,includeCharacterLabels:true});
 });
 await check('E03-awaiting-upscale-can-reassemble',ids[1],s=>{s.pipeline.status='waiting-upload';s.pipeline.stage='await-upscale';},async({page})=>{
  assert(await page.getByRole('button',{name:'按最新内容重新自动总装',exact:true}).isEnabled());
 });
 await check('missing-current-selection-rejects-stale-counts',ids[0],s=>{s.episode.shots[0].hasPreferredVideo=false;},async({page})=>{
  assert.equal(await page.getByRole('button',{name:'按最新内容重新自动总装',exact:true}).count(),0);
 });
 await check('first-assembly-has-clear-label',ids[1],s=>{s.pipeline=null;s.episode.episode.assemblyComplete=false;},async({page})=>{
  assert(await page.getByRole('button',{name:'启动独立总装自动化',exact:true}).isEnabled());
 });
 assert.deepEqual(deniedWrites,[]);assert.deepEqual(errors,[]);assert(results.every(r=>r.passed),JSON.stringify(results));
}finally{
 await browser.close();if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}
 writeFileSync(join(output,'browser-results.json'),JSON.stringify({at:new Date().toISOString(),origin,productionWrites:0,results,errors,deniedWrites},null,2));
}
console.log(JSON.stringify({passed:true,cases:results.length,productionWrites:0}));
