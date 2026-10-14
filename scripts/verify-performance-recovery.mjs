// Real HTTP against exact deployed source and candidate; fresh synthetic data only.
import assert from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { releaseSourceFingerprint, assertReleaseSourceUnchanged } from "./release-source-fingerprint.mjs";

const arg = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const candidate = resolve(import.meta.dirname, "..");
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const privateDirectory = value => {
  const directory = resolve(value);
  assert.match(relative(resolve(tmpdir()), directory), /^starforge-performance-recovery-[^/\\]+$/);
  return directory;
};
const summarize = samples => ({ samples: samples.length, p50Ms: quantile(samples.map(x => x.totalMs), .5),
  p95Ms: quantile(samples.map(x => x.totalMs), .95), ttfbP95Ms: quantile(samples.map(x => x.headersMs), .95),
  bodyP95Ms: quantile(samples.map(x => x.bodyMs), .95), bytes: samples.at(-1).bytes, raw: samples });
function quantile(values, fraction) { return Number(values.slice().sort((a,b)=>a-b)[Math.max(0,Math.ceil(values.length*fraction)-1)].toFixed(2)); }

if (arg("--child")) {
  const directory = privateDirectory(arg("--data")), code = realpathSync(resolve(arg("--code"))), port = Number(arg("--port"));
  assert.ok(port > 1024 && port < 65536);
  const origin = `http://127.0.0.1:${port}`;
  Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory, KERNEL_MEDIA_RESOURCE_DB: join(directory,"resources.sqlite"),
    KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0",
    KERNEL_SERVE_WEB: "1", KERNEL_WEB_DIST_DIR: join(code,"dist/web"), KERNEL_BGM_DIR: join(directory,"bgm"),
    KERNEL_DISTRIBUTION_POSTERS_DIR: join(directory,"posters"), HOST:"127.0.0.1", PORT:String(port) });
  const denied = { externalFetch:0, subprocess:0 }, probes = [], selfProbes = [], workload = { sqlCalls:0 };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input,init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin !== origin) { denied.externalFetch++; throw new Error("External request blocked by acceptance boundary"); }
    return originalFetch(input,init);
  };
  const originalSpawnSync = cp.spawnSync;
  const versionArgs = new Set([JSON.stringify(["-version"]),JSON.stringify(["--version"]),JSON.stringify(["-NoProfile","-Command","$PSVersionTable.PSVersion.ToString()"])]);
  cp.spawnSync = (file,args,options) => {
    if (!versionArgs.has(JSON.stringify(args)) || options?.shell) { denied.subprocess++; throw new Error("Unexpected subprocess blocked"); }
    probes.push({versionProbe:true}); return originalSpawnSync(file,args,{...options,windowsHide:true});
  };
  const originalSpawn=cp.spawn;
  const selfScript=`$ErrorActionPreference = 'Stop'; $started = (Get-Process -Id ${process.pid} -ErrorAction Stop).StartTime.ToUniversalTime(); `
    + `@{ birth = 'windows:' + $started.Ticks.ToString([System.Globalization.CultureInfo]::InvariantCulture); `
    + `startedAtMs = ([DateTimeOffset]$started).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress`;
  cp.spawn=(file,args,options)=>{
    if(/(?:^|[/\\])powershell\.exe$/i.test(String(file))&&JSON.stringify(args)===JSON.stringify(["-NoLogo","-NoProfile","-NonInteractive","-Command",selfScript])&&!options?.shell){
      selfProbes.push({selfProcessBirthRead:true});return originalSpawn(file,args,{...options,windowsHide:true});
    }
    denied.subprocess++;throw new Error("Unexpected subprocess blocked");
  };
  for (const method of ["fork","exec","execFile","execSync","execFileSync"]) cp[method] = () => { denied.subprocess++; throw new Error("Unexpected subprocess blocked"); };
  syncBuiltinESMExports();
  const load = path => import(pathToFileURL(join(code,path)));
  const {db,run,toJson} = await load("src/db.ts");
  const nativePrepare = db.prepare.bind(db);
  db.prepare = sql => {
    const statement = nativePrepare(sql);
    return new Proxy(statement,{get(target,key){const value=Reflect.get(target,key,target);
      return typeof value === "function" ? (...args)=>{if(["get","all","run","iterate"].includes(key))workload.sqlCalls++;return value.apply(target,args);} : value;}});
  };
  const resourceModule=await load("src/runtime/machine-media-resources.ts");
  assert.equal(resourceModule.mediaResourceDatabasePath(),resolve(directory,"resources.sqlite"));
  if (arg("--child") === "prepare") {
    const resourceFixture=new DatabaseSync(join(directory,"resources.sqlite"));
    resourceFixture.exec("CREATE TABLE media_resource_requests(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,owner_pid INTEGER NOT NULL,owner_birth TEXT,registered_at INTEGER NOT NULL,units INTEGER NOT NULL,capacity INTEGER NOT NULL,state TEXT NOT NULL,child_pid INTEGER,child_registered_at INTEGER)");resourceFixture.close();
    const {createDrama,createEpisode,createShot,createShotAsset} = await load("src/domain.ts");
    const {upsertCharacterLabel} = await load("src/assembly/character-labels.ts");
    const {mediaInputFileVersion} = await load("src/assembly/render-input-version.ts");
    const {assemblySubtitleRenderInputVersion} = await load("src/assembly/subtitles.ts");
    const media=join(directory,"private-fixture.mp4"), poster=join(directory,"private-poster.png");
    writeFileSync(media,Buffer.alloc(4096,7));
    const png=Buffer.alloc(24);Buffer.from([137,80,78,71,13,10,26,10]).copy(png);png.writeUInt32BE(1440,16);png.writeUInt32BE(1080,20);writeFileSync(poster,png);
    const dramas=[createDrama({title:"隔离剧A"}),createDrama({title:"隔离剧B"})], groups=[];
    for (const [index,count] of [50,68].entries()) for(let i=0;i<count;i++) {
      assert.equal(upsertCharacterLabel(dramas[index].id,{characterName:`人物${String(i).padStart(3,"0")}`,subtitle:"隔离角色",sortOrder:i}).ok,true);
    }
    const now="2026-10-14T00:00:00.000Z", assemblies=[];
    for(let index=0;index<21;index++) {
      const drama=dramas[index<10?0:1], episode=createEpisode({dramaId:drama.id,code:`T${index}`,title:"隔离总装",sourceScript:"隔离剧本。".repeat(150)}), clips=[];
      for(let n=0;n<9;n++) {
        const shot=createShot({episodeId:episode.id,code:`SH${n+1}`,title:"隔离片段",specJson:toJson({dialogue:[{speaker:"人物000",text:"隔离对白"}],narrative:"隔离规格".repeat(80)})});
        const asset=createShotAsset({dramaId:drama.id,shotId:shot.id,kind:"video",mime:"video/mp4",path:media,bytes:4096,sha256:"synthetic",width:720,height:968,durationMs:10000});
        run("UPDATE assets SET selected=1 WHERE id=?",asset.id);
        clips.push({id:`acl_test_${index}_${n}`,shotId:shot.id,assetId:asset.id,sourceInMs:0,sourceOutMs:10000,audioEnabled:true,speed:1,transitionIn:{type:"hard-cut",durationMs:0}});
      }
      const id=`asm_test_${index}`,renderId=`rnd_test_${index}`,subtitleId=`sub_test_${index}`,edl=toJson({version:1,clips,excludedShotIds:[]});
      const feature={id:`feature_${index}`,inputVersion:"synthetic",exportVersion:"synthetic",path:media,file:mediaInputFileVersion(media),width:480,height:640,durationMs:90000,createdAt:now};
      const upload={featureId:feature.id,path:media,file:mediaInputFileVersion(media),sha256:"synthetic",name:"private-fixture.mp4",width:720,height:968,durationMs:90000,hasAudio:true,createdAt:now};
      run("INSERT INTO assemblies(id,episode_id,title,status,canvas_width,canvas_height,fps,edl_json,qc_json,created_at,updated_at,delivery_mode,upscale_json,include_bgm,include_recap,include_preview) VALUES(?,?,?,'rendered',720,968,24,?,'{}',?,?,'upscale',?,0,0,0)",id,episode.id,"隔离总装",edl,now,now,toJson({feature,upload,uploadFeature:feature}));
      run("INSERT INTO assembly_renders(id,assembly_id,status,progress,output_path,width,height,duration_ms,source_edl_hash,source_input_version,created_at,finished_at) VALUES(?,?,'succeeded',1,?,720,968,90000,?,'synthetic',?,?)",renderId,id,media,createHash("sha256").update(edl).digest("hex"),now,now);
      const cues=clips.map((clip,n)=>({id:`cue_${n}`,kind:"dialogue",speaker:"人物000",text:"隔离对白",startMs:n*10000,endMs:n*10000+3000,shotId:clip.shotId,shotCode:`SH${n+1}`}));
      run("INSERT INTO assembly_subtitle_tracks(id,assembly_id,source_render_id,status,progress,cues_json,output_path,created_at,updated_at,source_input_version) VALUES(?,?,?,'succeeded',1,?,?,?,?, 'synthetic')",subtitleId,id,renderId,toJson(cues),media,now,now);
      run("UPDATE assembly_subtitle_tracks SET source_input_version=? WHERE id=?",assemblySubtitleRenderInputVersion(id),subtitleId);
      assemblies.push({id,renderId,subtitleId,dramaId:drama.id,episodeId:episode.id});
      if(index===0||index===10)groups.push({assemblyId:id,episodeId:episode.id,dramaId:drama.id,count:index===0?50:68});
    }
    for(let i=0;i<51;i++) {
      const assembly=assemblies[i%21];
      run("INSERT INTO distribution_tasks(id,drama_id,platform,render_id,subtitle_track_id,status,title,cover_path,cover_landscape_path,browser_json,created_at,updated_at,published_at) VALUES(?,?,'bilibili',?,?,'published','隔离发行',?,?,?,?,?,?)",`dst_test_${i}`,assembly.dramaId,assembly.renderId,assembly.subtitleId,poster,poster,toJson({checkpoint:"published",history:"synthetic-only".repeat(230)}),now,now,now);
    }
    writeFileSync(join(directory,"fixture.json"),JSON.stringify({groups,assemblies:21,clipsPerAssembly:9,tasks:51}));
    assert.deepEqual(denied,{externalFetch:0,subprocess:0});db.close();process.disconnect?.();
  } else {
    await load("src/server.ts");
    process.on("message",message=>{if(message.kind==="counters")process.send?.({requestId:message.requestId,workload:{...workload},denied:{...denied},versionProbes:probes.length,selfBirthProbes:selfProbes.length});});
    process.send?.({ready:true});
  }
} else {
  assert.ok(arg("--out"),"Explicit evidence directory required");
  const requestedOutput=resolve(arg("--out")),outputFile=/\.json$/i.test(requestedOutput)?requestedOutput:join(requestedOutput,"http-performance-result.json"),output=dirname(outputFile);
  assert.ok(!/[/\\](?:current|shared|releases)(?:[/\\]|$)/i.test(output),"Output cannot be a production directory");mkdirSync(output,{recursive:true});
  const baseline=realpathSync(resolve(arg("--baseline")??"C:/Starforge/current"));
  assert.ok(existsSync(join(baseline,"src/server.ts")));assert.ok(existsSync(join(candidate,"dist/web/index.html")));
  const sourceFingerprint=releaseSourceFingerprint(candidate),baselineManifest=JSON.parse(readFileSync(join(baseline,"dist/release-manifest.json"),"utf8"));
  assert.equal(baselineManifest.sourceFingerprint?.revision,baselineManifest.revision,"Baseline manifest must identify an accepted release");
  const baselineSourceFingerprint=releaseSourceFingerprint(baseline);
  assert.deepEqual(baselineSourceFingerprint,baselineManifest.sourceFingerprint,"Baseline source must match its accepted immutable manifest");
  const reports=[];let fatal;
  const cleanEnv={};for(const key of ["PATH","Path","SystemRoot","WINDIR","TEMP","TMP","USERPROFILE","LOCALAPPDATA","APPDATA","COMSPEC","PATHEXT"])if(process.env[key])cleanEnv[key]=process.env[key];
  for(const [label,code,optimized]of [["baseline",baseline,false],["candidate",candidate,true]]) {
    const directory=mkdtempSync(join(tmpdir(),"starforge-performance-recovery-"));
    const port=await new Promise((ok,fail)=>{const listener=createServer();listener.once("error",fail);listener.listen(0,"127.0.0.1",()=>{const port=listener.address().port;listener.close(()=>ok(port));});});
    const origin=`http://127.0.0.1:${port}`,fixtureFile=join(directory,"fixture.json");let server,database,log="";
    const launch=mode=>cp.fork(import.meta.filename,["--child",mode,"--data",directory,"--code",code,"--port",String(port)],{cwd:code,env:cleanEnv,windowsHide:true,execArgv:[],stdio:["ignore","pipe","pipe","ipc"]});
    const record=child=>{for(const stream of [child.stdout,child.stderr])stream.on("data",x=>{log=(log+x).slice(-20000);});};
    const sample=async(path,method="GET",body)=>{const start=performance.now(),response=await fetch(origin+path,{method,headers:{"x-starforge-request-started-at":String(Date.now()),...(body?{"content-type":"application/json"}:{})},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(30000)}),headersMs=performance.now()-start;
      const bytes=Buffer.from(await response.arrayBuffer()),end=performance.now();assert.equal(response.status,200,`${label} ${method} ${path}: ${bytes.toString("utf8").slice(0,300)}`);
      let data;try{data=JSON.parse(bytes.toString("utf8"));}catch{}assert.notEqual(data?.ok,false);return{sample:{headersMs:+headersMs.toFixed(2),bodyMs:+(end-start-headersMs).toFixed(2),totalMs:+(end-start).toFixed(2),bytes:bytes.length},data};};
    let sequence=0;
    const counters=()=>new Promise((ok,fail)=>{const requestId=++sequence,timer=setTimeout(()=>{server.off("message",receive);fail(new Error("Counter IPC deadline"));},10000);
      const receive=message=>{if(message.requestId!==requestId)return;clearTimeout(timer);server.off("message",receive);ok(message);};server.on("message",receive);server.send({kind:"counters",requestId});});
    try {
      const prepare=launch("prepare");record(prepare);await new Promise((ok,fail)=>{prepare.once("error",fail);prepare.once("exit",code=>code===0?ok():fail(new Error(`Fixture prepare failed: ${log}`)));});
      const fixture=JSON.parse(readFileSync(fixtureFile,"utf8"));server=launch("serve");record(server);
      let ready=false;for(let i=0;i<120;i++){if(server.exitCode!==null)throw new Error(log);try{const {data}=await sample("/api/health");assert.deepEqual(data.runtime,{backgroundAutomationEnabled:false,distributionAutomationEnabled:false,jimengAutoTakeoverEnabled:false});ready=true;break;}catch{await delay(250);}}assert.ok(ready,log);
      database=new DatabaseSync(join(directory,"kernel.sqlite"),{readOnly:true});database.exec("PRAGMA query_only=ON");
      const tableHash=table=>hash(database.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
      const protectedTables=["jobs","episode_pipelines","assets","shots","episodes","dramas","assemblies","assembly_renders","assembly_subtitle_tracks","distribution_tasks"];
      const before=Object.fromEntries(protectedTables.map(table=>[table,tableHash(table)]));
      const saveResults=[];
      for(const group of fixture.groups) {
        const path=`/api/assemblies/${group.assemblyId}/character-labels`,trials=[];
        for(let round=0;round<3;round++) {
          const {data}=await sample(path),labels=data.labels;assert.equal(labels.length,group.count);
          const desired={...labels[0],anchor:round%2===0?"top-left":"bottom-left"};
          const outside=hash(database.prepare("SELECT * FROM character_labels WHERE id<>? ORDER BY id").all(desired.id));
          const originalNames=database.prepare("SELECT id,character_name,subtitle,enabled,style_id,anchor,hold_ms,fade_ms,sort_order FROM character_labels ORDER BY id").all();
          const startCounters=await counters(),requests=[],start=performance.now();
          if(optimized)requests.push((await sample(path+"/batch","PATCH",{labels:[desired],expectedUpdatedAt:{[desired.id]:labels[0].updatedAt}})).sample);
          else for(const current of labels)requests.push((await sample(path,"POST",current.id===desired.id?desired:current)).sample);
          const durationMs=performance.now()-start,endCounters=await counters();
          const after=database.prepare("SELECT id,character_name,subtitle,enabled,style_id,anchor,hold_ms,fade_ms,sort_order FROM character_labels ORDER BY id").all();
          const expected=originalNames.map(row=>row.id===desired.id?{...row,anchor:desired.anchor}:row);assert.equal(hash(after),hash(expected),"Only intended label semantics may change");
          if(optimized)assert.equal(hash(database.prepare("SELECT * FROM character_labels WHERE id<>? ORDER BY id").all(desired.id)),outside,"Untouched label timestamps/versions must stay unchanged");
          assert.equal(requests.length,optimized?1:group.count);
          trials.push({round,requests:requests.length,totalMs:+durationMs.toFixed(2),sqlCalls:endCounters.workload.sqlCalls-startCounters.workload.sqlCalls,raw:requests});
        }
        saveResults.push({labels:group.count,trials,p95Ms:quantile(trials.map(x=>x.totalMs),.95)});
      }
      const group=fixture.groups[0],statusSamples=[],feedSamples=[],groups=[];
      for(let round=0;round<5;round++) {
        const a=await counters(),start=performance.now();
        const reads=optimized?[await sample(`/api/assemblies/${group.assemblyId}/status`)]:await Promise.all([sample(`/api/assemblies/${group.assemblyId}/subtitles`),sample(`/api/assemblies/${group.assemblyId}/upscale`)]);
        const b=await counters();statusSamples.push({headersMs:Math.max(...reads.map(x=>x.sample.headersMs)),bodyMs:reads.reduce((s,x)=>s+x.sample.bodyMs,0),totalMs:performance.now()-start,bytes:reads.reduce((s,x)=>s+x.sample.bytes,0),requests:reads.length,sqlCalls:b.workload.sqlCalls-a.workload.sqlCalls});
        const feed=await sample(`/api/distribution/tasks${optimized?"?view=summary":""}`);assert.equal(feed.data.tasks.length,51);
        if(optimized)assert.ok(feed.data.tasks.every(task=>!Object.hasOwn(task,"browser")&&!Object.hasOwn(task,"media")&&!Object.hasOwn(task,"cover")));
        feedSamples.push(feed.sample);
        const background=[sample(`/api/assemblies/${group.assemblyId}/character-labels`),sample(`/api/episodes/${group.episodeId}/nav`)];
        // Use known safe real read routes; no repair/reconciliation POSTs.
        background.push(sample(`/api/distribution/tasks${optimized?"?view=summary":""}`),sample(`/api/assemblies/${group.assemblyId}${optimized?"/status":"/subtitles"}`));
        const foreground=await Promise.all([sample("/"),sample("/api/health"),...background]);groups.push({round,home:foreground[0].sample,health:foreground[1].sample});
      }
      const metrics=(await sample("/api/diagnostics/performance")).data;
      for(const table of protectedTables)assert.equal(tableHash(table),before[table],`${table} changed during acceptance`);
      assert.equal(database.prepare("SELECT COUNT(*) n FROM jobs").get().n,0);
      const budget=new DatabaseSync(join(directory,"resources.sqlite"),{readOnly:true});assert.equal(budget.prepare("SELECT COUNT(*) n FROM media_resource_requests").get().n,0);budget.close();
      const end=await counters();assert.deepEqual(end.denied,{externalFetch:0,subprocess:0});
      const finalLabelState=hash(database.prepare("SELECT d.title,l.character_name,l.subtitle,l.enabled,l.style_id,l.anchor,l.hold_ms,l.fade_ms,l.sort_order FROM character_labels l JOIN dramas d ON d.id=l.drama_id ORDER BY d.title,l.sort_order,l.character_name").all());
      const result={label,fixture:{dramas:2,labelCounts:[50,68],assemblies:21,clipsPerAssembly:9,distributionTasks:51},saveResults,
        status:summarize(statusSamples),notificationFeed:summarize(feedSamples),concurrentPageReads:groups,handlerMetrics:metrics.api,
        eventLoop:metrics.eventLoop,workload:end.workload,finalLabelState,guards:{productionTouched:false,newJobs:0,mediaBudgetRequests:0,externalRequests:0,unexpectedSubprocesses:0,toolVersionProbes:end.versionProbes,readOnlySelfBirthProbes:end.selfBirthProbes}};
      reports.push(result);writeFileSync(join(output,`${label}-http.json`),JSON.stringify(result,null,2)+"\n");
    } catch(error) {fatal=error;break;}
    finally {database?.close();if(server?.exitCode===null){const ended=new Promise(ok=>server.once("exit",ok));server.kill();await ended;}}
  }
  if(!fatal) {
    try {
    const [old,current]=reports;assert.equal(current.saveResults[0].trials[0].requests,1);assert.equal(old.saveResults[0].trials[0].requests,50);
    assert.equal(current.finalLabelState,old.finalLabelState,"Baseline and candidate must finish with equivalent label content");
    assert.ok(current.notificationFeed.bytes<old.notificationFeed.bytes/2,"Notification summary must remove heavy detail payload");
    assert.ok(current.saveResults.every((group,groupIndex)=>group.trials.every((trial,index)=>trial.sqlCalls<old.saveResults[groupIndex].trials[index].sqlCalls/2)),"Batch saving must reduce actual SQL work for both 50- and 68-label projects");
    assert.ok(current.status.raw.every((trial,index)=>trial.sqlCalls<=old.status.raw[index].sqlCalls),"Combined status must not increase dependency SQL work");
    // End-to-end budgets apply only to this bounded private fixture. Workload
    // counters alone cannot certify a fix if foreground requests still stall.
    for (const trial of current.concurrentPageReads) {
      assert.ok(trial.home.totalMs < 2000, "Private concurrent homepage request exceeded 2 seconds");
      assert.ok(trial.health.totalMs < 2000, "Private concurrent health request exceeded 2 seconds");
    }
    assert.ok(current.saveResults.every(group=>group.trials.every(trial=>trial.totalMs<2000)), "Private one-label batch save exceeded 2 seconds");
    assert.ok(current.status.raw.every(trial=>trial.totalMs<3000), "Private combined status request exceeded 3 seconds");
    assert.ok(current.notificationFeed.raw.every(trial=>trial.totalMs<2000), "Private notification summary request exceeded 2 seconds");
    assertReleaseSourceUnchanged(baseline,baselineSourceFingerprint);
    assertReleaseSourceUnchanged(candidate,sourceFingerprint);
    } catch(error) {fatal=error;}
  }
  const summary={at:new Date().toISOString(),baselineSource:baseline,baselineRevision:baselineManifest.revision,baselineSourceFingerprint,
    candidateSource:candidate,sourceFingerprint,rootRevision:sourceFingerprint.revision,passed:!fatal,productionTouched:false,externalCallsDisabled:true,
    syntheticFixtures:true,rawClientAndHandlerSeparated:true,fixtureBudgetsMs:{concurrentHome:2000,concurrentHealth:2000,oneLabelSave:2000,notificationSummary:2000,combinedStatus:3000},
    timingNote:"Finite samples include local CPU/OS contention. Workload, state invariants and bounded fixture latency are required; these budgets do not promise a fixed production speedup.",reports,
    ...(fatal?{failure:String(fatal)}:{})};writeFileSync(outputFile,JSON.stringify(summary,null,2)+"\n");
  if(fatal)throw fatal;console.log(JSON.stringify({passed:true,productionTouched:false,labels:[50,68],baselineRequests:[50,68],candidateRequests:[1,1],out:outputFile}));
}
