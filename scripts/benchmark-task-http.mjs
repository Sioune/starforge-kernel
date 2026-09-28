import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
const arg=name=>{ const index=process.argv.indexOf(name); return index<0 ? undefined : process.argv[index+1]; };
assert.ok(arg('--data-root'),'Explicit --data-root required');
const dataRoot=resolve(arg('--data-root'));
assert.match(dataRoot.replaceAll('\\','/'),/\/Temp\/starforge-task-feed-pilot-[^/]+$/,
  'HTTP benchmark must use the previously created isolated snapshot directory');
assert.ok(arg('--baseline-root'),'Explicit --baseline-root required');
const results=[];
for (const [label,root,data,port,summary] of [
  ['baseline',resolve(arg('--baseline-root')),join(dataRoot,'baseline'),8796,false],
  ['optimized',resolve(import.meta.dirname,'..'),join(dataRoot,'optimized-summary'),8797,true],
]) {
  // Refuse to connect a benchmark to a pre-existing process at either test port.
  await new Promise((resolvePort,reject)=>{
    const probe=createServer(); probe.on('error',reject);
    probe.listen(port,'127.0.0.1',()=>probe.close(resolvePort));
  });
  const db=new DatabaseSync(join(data,'kernel.sqlite'),{readOnly:true});
  const drama=db.prepare("SELECT id FROM dramas WHERE title LIKE '%流放%'").get();
  const episode=db.prepare('SELECT id FROM episodes WHERE drama_id=? ORDER BY ord LIMIT 1').get(drama.id);
  const before=db.prepare('SELECT count(*) AS n FROM jobs').get().n; db.close();
  let logs='';
  const child=spawn(process.execPath,[join(root,'src/server.ts')],{
    cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,
      NODE_ENV:'test',PORT:String(port),HOST:'127.0.0.1',KERNEL_DATA_DIR:data,
      KERNEL_BACKGROUND_AUTOMATION_ENABLED:'0',KERNEL_DISTRIBUTION_AUTOMATION_ENABLED:'0',KERNEL_JIMENG_AUTO_TAKEOVER:'0',
      KERNEL_SERVE_WEB:'0',KERNEL_JIMENG_CDP_PORT:'9322',KERNEL_JIMENG_CDP_PORT_B:'9323'},
  });
  child.stdout.on('data',chunk=>logs+=chunk); child.stderr.on('data',chunk=>logs+=chunk);
  const base=`http://127.0.0.1:${port}`;
  try {
    let ready=false;
    for(let i=0;i<60;i++){
      if(child.exitCode!==null) throw new Error(logs.slice(-2000));
      try {
        const response=await fetch(base+'/api/health',{signal:AbortSignal.timeout(1000)});
        const health=await response.json();
        assert.deepEqual(health.runtime,{backgroundAutomationEnabled:false,distributionAutomationEnabled:false,jimengAutoTakeoverEnabled:false});
        ready=true;break;
      } catch { await delay(200); }
    }
    assert.ok(ready,logs.slice(-2000));
    const sample=async path=>{
      const start=performance.now();
      const response=await fetch(base+path,{signal:AbortSignal.timeout(30_000)});
      const body=await response.arrayBuffer(); assert.equal(response.status,200);
      return {ms:performance.now()-start,bytes:body.byteLength};
    };
    const trials=[];
    for(let i=0;i<20;i++){
      const heavy=sample('/api/jobs?limit=300'+(summary?'&view=summary':''));
      await delay(5);
      const light=sample('/api/health');
      const navigation=sample(`/api/episodes/${episode.id}/nav`);
      const notification=sample(`/api/jobs?scope=completed&limit=25${summary?'&view=summary':''}`);
      const values=await Promise.all([heavy,light,navigation,notification]);
      trials.push(values);
    }
    const lanes=['history300','healthDuringHistory','navigationDuringHistory','notificationsDuringHistory'];
    const metrics=lanes.map((name,index)=>{
      const samples=trials.map(value=>value[index].ms).sort((a,b)=>a-b);
      return {name,samples:samples.length,medianMs:+samples[10].toFixed(2),p95Ms:+samples[18].toFixed(2),
        maxMs:+samples.at(-1).toFixed(2),bytes:trials[0][index].bytes};
    });
    const afterDb=new DatabaseSync(join(data,'kernel.sqlite'),{readOnly:true});
    assert.equal(afterDb.prepare('SELECT count(*) AS n FROM jobs').get().n,before,'Benchmark created a job'); afterDb.close();
    results.push({label,metrics,newJobsCreated:0,backgroundAutomationDisabled:true});
    console.log(JSON.stringify(results.at(-1)));
  } catch(error) {
    throw new Error(`${label} HTTP benchmark failed: ${error}; child exit=${child.exitCode}; ${logs.slice(-2000)}`,{cause:error});
  } finally {
    if(child.exitCode===null) {
      const exited=new Promise(resolveExit=>child.once('exit',resolveExit));
      child.kill(); await exited;
    }
  }
}
const report={at:new Date().toISOString(),dataRoot,results,notes:'Same snapshot, isolated local HTTP servers; no external generation or browser submission.'};
writeFileSync(resolve(arg('--out')||join(dataRoot,'http-results.json')),JSON.stringify(report,null,2)+'\n');
