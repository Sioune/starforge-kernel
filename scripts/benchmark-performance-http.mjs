import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
const arg=name=>{const index=process.argv.indexOf(name);return index<0?undefined:process.argv[index+1];};
assert.ok(arg('--snapshot')&&arg('--out'),'Explicit isolated --snapshot and --out required');
const work=resolve(arg('--snapshot')),root=resolve(import.meta.dirname,'..');
assert.match(work.replaceAll('\\','/'),/\/Temp\/starforge-performance-stages-[^/]+$/);
assert.ok(existsSync(join(work,'frozen.sqlite'))&&existsSync(join(work,'baseline','src','server.ts')));
const p95=values=>values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1];
const markers=dir=>createHash('sha256').update(readdirSync(dir).filter(name=>name.endsWith('.json')).sort()
  .map(name=>name+readFileSync(join(dir,name),'utf8')).join('\n')).digest('hex');
const results=[];
for(const [label,code,port,optimized]of [['baseline',join(work,'baseline'),8796,false],['optimized',root,8797,true]]){
  await new Promise((ok,fail)=>{const probe=createServer();probe.once('error',fail);probe.listen(port,'127.0.0.1',()=>probe.close(ok));});
  const data=mkdtempSync(join(work,`${label}-http-data-`));
  copyFileSync(join(work,'frozen.sqlite'),join(data,'kernel.sqlite'));
  const tasks=join(data,'assets','jimeng-browser','tasks');mkdirSync(tasks,{recursive:true});
  const taskSource=join(work,`${label}-data`,'assets','jimeng-browser','tasks');
  for(const name of readdirSync(taskSource).filter(name=>name.endsWith('.json')))copyFileSync(join(taskSource,name),join(tasks,name));
  const taskHash=markers(tasks),database=new DatabaseSync(join(data,'kernel.sqlite'),{readOnly:true});
  // Manual FFmpeg work is independent of the background flag; reject snapshots with pending edits.
  assert.equal(database.prepare("SELECT COUNT(*) n FROM shot_video_edits WHERE status IN ('queued','running')").get().n,0);
  const before=database.prepare('SELECT COUNT(*) n FROM jobs').get().n;
  const episode=database.prepare("SELECT id,drama_id FROM episodes WHERE id='eps_-zZaUiLS'").get();assert.ok(episode);
  const video=database.prepare("SELECT id,path FROM assets WHERE kind='video' ORDER BY bytes DESC").all().find(row=>existsSync(row.path));
  database.close();let logs='';
  const child=spawn(process.execPath,[join(code,'src','server.ts')],{cwd:code,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,
    NODE_ENV:'test',HOST:'127.0.0.1',PORT:String(port),KERNEL_DATA_DIR:data,
    KERNEL_SERVE_WEB:optimized?'1':'0',KERNEL_WEB_DIST_DIR:join(root,'dist','web'),
    KERNEL_BACKGROUND_AUTOMATION_ENABLED:'0',KERNEL_DISTRIBUTION_AUTOMATION_ENABLED:'0',KERNEL_JIMENG_AUTO_TAKEOVER:'0',
    KERNEL_DISTRIBUTION_POSTERS_DIR:arg('--posters')||join(data,'assets','posters')}});
  child.stdout.on('data',chunk=>logs+=chunk);child.stderr.on('data',chunk=>logs+=chunk);
  const base=`http://127.0.0.1:${port}`;
  try {
    let ready=false;
    for(let i=0;i<60;i++){
      if(child.exitCode!==null)throw new Error(logs.slice(-2000));
      try{const health=await(await fetch(base+'/api/health',{signal:AbortSignal.timeout(1000)})).json();
        assert.deepEqual(health.runtime,{backgroundAutomationEnabled:false,distributionAutomationEnabled:false,jimengAutoTakeoverEnabled:false});ready=true;break;
      }catch{await delay(200);}
    }assert.ok(ready,logs.slice(-2000));
    const paths=[
      ['pipeline',`/api/episodes/${episode.id}/pipeline${optimized?'?view=summary':''}`],
      ['assetPage',`/api/asset-items?dramaId=${episode.drama_id}${optimized?'&view=summary&limit=60':''}`],
      ['jimeng','/api/browser-automation/jimeng/tasks'],
      ['history300','/api/jobs?view=summary&limit=300'],['health','/api/health'],['navigation',`/api/episodes/${episode.id}/nav`],
    ];
    const sample=async path=>{const started=performance.now();const response=await fetch(base+path,{signal:AbortSignal.timeout(30000)});
      const buffer=await response.arrayBuffer();assert.equal(response.status,200);return{ms:performance.now()-started,bytes:buffer.byteLength};};
    const trials=[];
    for(let i=0;i<20;i++)trials.push(await Promise.all(paths.map(([,path])=>sample(path))));
    const metrics=paths.map(([name],index)=>({name,samples:20,p95Ms:+p95(trials.map(row=>row[index].ms)).toFixed(2),bytes:trials[0][index].bytes}));
    let transport;
    if(optimized){
      const html=await(await fetch(base+'/')).text();const script=html.match(/src="(\/assets\/[^" ]+\.js)"/)?.[1];assert.ok(script);
      const expected=readFileSync(join(root,'dist','web',script.slice(1)));
      for(const encoding of ['br','gzip']){const response=await fetch(base+script,{headers:{'accept-encoding':encoding}});
        assert.equal(response.headers.get('content-encoding'),encoding);assert.equal(response.headers.get('vary'),'Accept-Encoding');
        assert.deepEqual(Buffer.from(await response.arrayBuffer()),expected);
      }
      const plain=await fetch(base+script,{headers:{'accept-encoding':'br;q=0,gzip;q=0'}});
      assert.equal(plain.headers.get('content-encoding'),null);assert.equal(plain.headers.get('vary'),'Accept-Encoding');
      assert.deepEqual(Buffer.from(await plain.arrayBuffer()),expected);
      assert.ok(video);const beforeMetrics=await(await fetch(base+'/api/diagnostics/performance')).json();
      const response=await fetch(`${base}/api/assets/${video.id}/file`,{headers:{range:'bytes=0-1023'}});
      assert.equal(response.status,206);assert.equal((await response.arrayBuffer()).byteLength,1024);
      const etag=response.headers.get('etag');assert.ok(etag);
      const cached=await fetch(`${base}/api/assets/${video.id}/file`,{headers:{'if-none-match':etag}});assert.equal(cached.status,304);
      const afterMetrics=await(await fetch(base+'/api/diagnostics/performance')).json();
      const actualReadBytes=afterMetrics.mediaBytes-beforeMetrics.mediaBytes;
      assert.equal(actualReadBytes,1024);transport={brotli:true,gzip:true,qZeroPlain:true,etag304:true,rangeReadBytes:actualReadBytes};
    }
    const after=new DatabaseSync(join(data,'kernel.sqlite'),{readOnly:true});
    assert.equal(after.prepare('SELECT COUNT(*) n FROM jobs').get().n,before);after.close();assert.equal(markers(tasks),taskHash);
    results.push({label,metrics,transport,newJobsCreated:0,taskSubmitMarkersUnchanged:true});console.log(JSON.stringify(results.at(-1)));
  }finally{if(child.exitCode===null){const ended=new Promise(ok=>child.once('exit',ok));child.kill();await ended;}}
}
writeFileSync(resolve(arg('--out')),JSON.stringify({at:new Date().toISOString(),work,backgroundAutomationDisabled:true,results},null,2)+'\n');
