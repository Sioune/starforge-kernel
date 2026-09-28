import assert from "node:assert/strict";
import { DatabaseSync, backup } from "node:sqlite";
import fs, { mkdtempSync, copyFileSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
const arg=name=>process.argv.includes(name) ? process.argv[process.argv.indexOf(name)+1] : undefined;
const percentile=(values,p)=>values.slice().sort((a,b)=>a-b)[Math.max(0,Math.ceil(values.length*p)-1)];
const canonical=value=>Array.isArray(value) ? value.map(canonical) : value && typeof value==="object" ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])) : value;
if(process.argv.includes("--child")) {
  process.env.KERNEL_DATA_DIR=arg("--data");process.env.NODE_ENV="test";
  process.env.KERNEL_DISTRIBUTION_POSTERS_DIR=arg("--posters") || join(process.env.KERNEL_DATA_DIR,"assets","posters");
  for(const key of ["KERNEL_BACKGROUND_AUTOMATION_ENABLED","KERNEL_DISTRIBUTION_AUTOMATION_ENABLED","KERNEL_JIMENG_AUTO_TAKEOVER"])process.env[key]="0";
  globalThis.fetch=()=>{throw new Error("No external service allowed in performance benchmark");};
  const root=resolve(arg("--root"));
  const {db}=await import(pathToFileURL(join(root,"src/db.ts")));
  let stats;
  const originalPrepare=db.prepare.bind(db);
  db.prepare=sql=>{const statement=originalPrepare(sql);return new Proxy(statement,{get(target,key){
    const value=Reflect.get(target,key,target);
    if(!["get","all","run","iterate"].includes(key))return typeof value==="function" ? value.bind(target) : value;
    return(...params)=>{if(stats)stats.sql++;return value.apply(target,params);};}});};
  for(const name of ["mkdirSync","readFileSync","statSync","existsSync","readdirSync","openSync","readSync"]) {
    const original=fs[name];fs[name]=(...args)=>{if(stats){stats.fs++;if(name==="mkdirSync")stats.mkdir++;}const result=original(...args);if(stats&&name==="readSync")stats.readBytes+=result;if(stats&&name==="readFileSync"&&Buffer.isBuffer(result))stats.readBytes+=result.length;return result;};
  }
  const originalRead=fs.read;
  fs.read=(...args)=>{const callback=args.pop();args.push((error,bytes,...rest)=>{if(stats)stats.readBytes+=bytes||0;callback(error,bytes,...rest);});return originalRead(...args);};
  const originalReadFile=fsp.readFile;
  fsp.readFile=async(...args)=>{const value=await originalReadFile(...args);if(stats)stats.readBytes+=value.length;return value;};
  syncBuiltinESMExports();
  const {api}=await import(pathToFileURL(join(root,"src/api.ts")));
  const jobCount=()=>Number(db.prepare("SELECT COUNT(*) n FROM jobs").get().n);
  const before=jobCount();
  const episode=db.prepare("SELECT episode_id id FROM episode_pipelines WHERE episode_id='eps_-zZaUiLS'").get()??db.prepare("SELECT episode_id id FROM episode_pipelines LIMIT 1").get();
  const drama=db.prepare("SELECT drama_id id FROM episodes WHERE id=?").get(episode.id);
  const shot=db.prepare("SELECT id FROM shots WHERE episode_id=? ORDER BY ord DESC LIMIT 1").get(episode.id);
  const video=db.prepare("SELECT id,path FROM assets WHERE kind='video' ORDER BY bytes DESC").all().find(row=>fs.existsSync(row.path));
  const optimized=process.argv.includes("--optimized");
  const routes=[
    ["health","/health"], ["navigation",`/episodes/${episode.id}/nav`],
    ["taskSummary","/jobs?view=summary&limit=300"],
    ["pipelineProgress",`/episodes/${episode.id}/pipeline${optimized?"?view=summary":""}`],
    ["shotDetail",`/shots/${shot.id}`],
    ["assetPage",`/asset-items?dramaId=${drama.id}${optimized?"&view=summary&limit=60":""}`],
    ["assetNavigation",`/asset-items?dramaId=${drama.id}${optimized?"&view=nav":""}`],
    ["assemblyCandidates","/assemblies/candidates"],
    ["subtitleFeed",`/assembly-subtitles?limit=100${optimized?"&view=summary":""}`],
    ["distributionFeed","/distribution/tasks"],
    ["jimengActive","/browser-automation/jimeng/tasks"],
    ["costSummary","/costs"],
    ...(video ? [["range1KB",`/assets/${video.id}/file`]] : []),
  ];
  const results=[];
  for(const [name,path]of routes) {
    const samples=[];
    for(let i=0;i<Number(arg("--samples")||20)+1;i++) {
      stats={sql:0,fs:0,mkdir:0,readBytes:0};const start=performance.now();
      const response=await api.request(path,name==="range1KB" ? {headers:{range:"bytes=0-1023"}} : {});
      const bytes=await response.arrayBuffer();assert.equal(response.status,name==="range1KB"?206:200,`${name}: ${new TextDecoder().decode(bytes).slice(0,300)}`);
      samples.push({ms:performance.now()-start,bytes:bytes.byteLength,...stats});stats=undefined;
    }
    const hot=samples.slice(1);
    const result={name,cold:samples[0],hot:{medianMs:percentile(hot.map(s=>s.ms),.5),p95Ms:percentile(hot.map(s=>s.ms),.95),
      sql:percentile(hot.map(s=>s.sql),.95),fs:percentile(hot.map(s=>s.fs),.95),readBytes:percentile(hot.map(s=>s.readBytes),.95),bytes:hot.at(-1).bytes}};
    results.push(result);console.log(`CASE ${arg("--label")} ${name} ${result.hot.p95Ms.toFixed(1)} ms`);
  }
  // Compare fresh QC semantics, not the intentionally lightweight counters.
  const shotDetail=await(await api.request(`/shots/${shot.id}`)).json();
  const qc=shotDetail.assets.map(a=>({id:a.id,selected:a.selected,keyframe:a.keyframeQc?.status??null,manual:a.keyframeQc?.manualReview?.valid??null,video:a.identityQc?.status??null}));
  const candidates=await(await api.request("/assemblies/candidates")).json();
  const costs=await(await api.request("/costs")).json();delete costs.costs?.generatedAt;delete costs.summary?.generatedAt;
  const taskList=await(await api.request("/browser-automation/jimeng/tasks?active=false")).json();
  const tasks=taskList.tasks.map(task=>({id:task.id,state:task.state,submittedAt:task.submittedAt??null,workerSlot:task.workerSlot??null,checkpoint:task.automation?.checkpoint??null})).sort((a,b)=>a.id.localeCompare(b.id));
  const semantics={qc,candidates,costs,tasks};
  const hash=createHash("sha256").update(JSON.stringify(canonical(semantics))).digest("hex");
  assert.equal(jobCount(),before,"Read benchmark must not create jobs");
  console.log(JSON.stringify({label:arg("--label"),results,semanticHash:hash,jobDelta:jobCount()-before,semantics}));
  db.close();
} else {
  if(!arg("--db")||!arg("--out"))throw new Error("Explicit --db and --out required; production is read-only");
  const work=mkdtempSync(join(tmpdir(),"starforge-performance-stages-"));
  const source=new DatabaseSync(resolve(arg("--db")),{readOnly:true});
  await backup(source,join(work,"frozen.sqlite"));source.close();
  const root=resolve(import.meta.dirname,"..");
  const baseline=join(work,"baseline");mkdirSync(baseline);
  const archive=join(work,"baseline.tar");
  execFileSync("git",["archive","--format=tar","--output",archive,arg("--baseline-ref")||"3d66122","src","web","scripts","package.json"],{cwd:root});
  execFileSync("tar",["-xf",archive,"-C",baseline]);
  symlinkSync(join(root,"node_modules"),join(baseline,"node_modules"),"junction");
  // Freeze task files once too. Production can progress while the SQL baseline runs.
  const frozenTasks=join(work,"frozen-tasks");mkdirSync(frozenTasks);
  if(arg("--tasks"))for(const name of fs.readdirSync(resolve(arg("--tasks"))).filter(name=>/^job_[A-Za-z0-9_-]+\.json$/.test(name))){
    copyFileSync(join(resolve(arg("--tasks")),name),join(frozenTasks,name));
  }
  const measurements=[];
  for(const [label,code,optimized]of [["baseline",baseline,false],["optimized",root,true]]) {
    const data=join(work,label+"-data");mkdirSync(data);copyFileSync(join(work,"frozen.sqlite"),join(data,"kernel.sqlite"));
    const targetTasks=join(data,"assets","jimeng-browser","tasks");mkdirSync(targetTasks,{recursive:true});
    for(const name of fs.readdirSync(frozenTasks))copyFileSync(join(frozenTasks,name),join(targetTasks,name));
    const output=await new Promise((resolveChild,reject)=> {
      const child=spawn(process.execPath,[import.meta.filename,"--child","--data",data,"--root",code,"--label",label,"--samples",arg("--samples")||"20",
        ...(arg("--posters")?["--posters",arg("--posters")]:[]),...(optimized?["--optimized"]:[])],{cwd:code,windowsHide:true,stdio:["ignore","pipe","inherit"]});
      let output="";child.stdout.on("data",chunk=>{output+=chunk;String(chunk).split("\n").filter(line=>line.startsWith("CASE")).forEach(line=>console.log(line));});
      child.once("error",reject);child.once("close",code=>code===0?resolveChild(output):reject(new Error(`Child exited ${code}`)));
    });
    const line=output.trim().split("\n").findLast(line=>line.startsWith('{"label":'));
    measurements.push(JSON.parse(line));
  }
  const equivalence=measurements[0].semanticHash===measurements[1].semanticHash;
  const report={at:new Date().toISOString(),workDir:work,sourceReadOnly:true,externalCallsDisabled:true,equivalence,
    measurements:measurements.map(({semantics,...rest})=>rest)};
  writeFileSync(resolve(arg("--out")),JSON.stringify(report,null,2)+"\n");
  if(!equivalence) {writeFileSync(join(work,"semantic-differences.json"),JSON.stringify(measurements.map(m=>m.semantics),null,2));throw new Error(`Fresh semantics differ; see ${join(work,"semantic-differences.json")}`);}
  console.log(`REPORT ${arg("--out")}\nSNAPSHOT ${work}`);
}
