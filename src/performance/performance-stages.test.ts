import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { FileTaskIndex } from "./file-task-index.ts";
const data=mkdtempSync(join(tmpdir(),"starforge-performance-test-"));
process.env.KERNEL_DATA_DIR=data;
for(const key of ["KERNEL_BACKGROUND_AUTOMATION_ENABLED","KERNEL_DISTRIBUTION_AUTOMATION_ENABLED","KERNEL_JIMENG_AUTO_TAKEOVER"])process.env[key]="0";
const {db,get,run,withRequestReads,requestMemo}=await import("../db.ts");
const {createDrama,createEpisode,createShot,createShotAsset,listShots,listEpisodes,listDramas,selectedAssets}=await import("../domain.ts");
const {createAssetItem,addDependency,addRejection,listAssetItems,listDependencies}=await import("../assets/asset-items.ts");
const {listAssetSummaries,assetNavigation,AssetCursorError}=await import("../assets/asset-list.ts");
const {listAssemblyCandidates}=await import("../assembly/assembly.ts");
const {listAssemblySubtitleFeed}=await import("../assembly/subtitles.ts");
const {summarizeCosts}=await import("../costs.ts");
const {mediaResponse,parseByteRange}=await import("../media/serve.ts");
const {thumbnail}=await import("../media/thumbnails.ts");
const {distributionPoster}=await import("../distribution/posters.ts");
const {api}=await import("../api.ts");
after(()=>{db.close();assert.ok(data.startsWith(join(tmpdir(),"starforge-performance-test-")));rmSync(data,{recursive:true,force:true});});
const drama=createDrama({title:"性能开发验证"}),other=createDrama({title:"另一个项目"});
const episode=createEpisode({dramaId:drama.id,code:"E01",title:"验证集"});
const shot=createShot({episodeId:episode.id,title:"分镜",code:"SH001"});
const items=Array.from({length:135},(_,i)=>createAssetItem({dramaId:drama.id,kind:"prop",entityCode:`P${i}`,entityName:`道具${String(i).padStart(3,"0")}`,itemType:"prop-master",title:i===0 ? "100%_验证" : `道具${i}`,prompt:"长提示词".repeat(300),specJson:JSON.stringify({privateLarge:"x".repeat(3000)})}));
const foreign=createAssetItem({dramaId:other.id,kind:"prop",entityCode:"P1",entityName:"另剧道具",itemType:"prop-master",title:"不能跨剧"});

test("资产游标分页无遗漏、无重复、只返回摘要、不跨项目",()=>{
  const ids:string[]=[];let cursor:string|undefined;
  do {const page=listAssetSummaries({dramaId:drama.id,limit:60,cursor});
    assert.ok(page.items.length<=60);page.items.forEach(item=>{assert.ok(!("prompt" in item));assert.ok(!("specJson" in item));assert.notEqual(item.id,foreign.id);ids.push(item.id);});
    assert.equal(page.totals.total,135);cursor=page.nextCursor??undefined;
  }while(cursor);
  assert.equal(ids.length,135);assert.equal(new Set(ids).size,135);
});
test("游标绑定项目和筛选；通配符按字面搜索",()=>{
  const cursor=listAssetSummaries({dramaId:drama.id}).nextCursor!;
  assert.throws(()=>listAssetSummaries({dramaId:other.id,cursor}),AssetCursorError);
  assert.throws(()=>listAssetSummaries({dramaId:drama.id,q:"道具",cursor}),AssetCursorError);
  assert.throws(()=>listAssetSummaries({dramaId:drama.id,cursor:"not-json"}),AssetCursorError);
  assert.equal(listAssetSummaries({dramaId:drama.id,q:"%_"}).items.length,1);
});
test("摘要依赖/驳回与详情一致，更新后下一请求立即可见",()=>{
  assert.equal(addDependency({itemId:items[0].id,dependsOnId:items[1].id}).ok,true);
  addRejection({targetType:"asset-item",targetId:items[0].id,reason:"不能太短"});
  const row=listAssetSummaries({dramaId:drama.id,q:"100%_"}).items[0];
  assert.equal(row.rejectionCount,1);assert.equal(row.dependencies.length,1);
  const detail=listDependencies(items[0].id)[0];assert.equal(row.dependencies[0].dependsOnId,detail.dependsOnId);assert.equal(row.dependencies[0].upstream?.status,detail.dependsOn?.status);
  run("UPDATE asset_items SET status='approved' WHERE id=?",items[1].id);
  assert.equal(listAssetSummaries({dramaId:drama.id,q:"100%_"}).items[0].dependencies[0].upstream?.status,"approved");
});
test("侧栏聚合计数和实体归属正确",()=>{
  const nav=assetNavigation(drama.id);assert.equal(nav.reduce((n,row)=>n+row.total,0),135);
  assert.ok(nav.every(row=>!row.itemIds.includes(foreign.id)));assert.equal(nav.reduce((n,row)=>n+row.itemIds.length,0),135);
});
test("请求级复用不跨请求，常规写入和直接 SQL 写入均失效",()=>{
  const sql="SELECT title FROM shots WHERE id=?";
  withRequestReads(()=>{const a=get<{title:string}>(sql,shot.id)!;a.title="mutated-client-object";assert.equal(get<{title:string}>(sql,shot.id)!.title,"分镜");
    run("UPDATE shots SET title='新标题' WHERE id=?",shot.id);assert.equal(get<{title:string}>(sql,shot.id)!.title,"新标题");
    db.prepare("UPDATE shots SET title='直接更新' WHERE id=?").run(shot.id);assert.equal(get<{title:string}>(sql,shot.id)!.title,"直接更新");});
  let times=0;withRequestReads(()=>{requestMemo("qc-context",()=>++times);requestMemo("qc-context",()=>++times);assert.equal(times,1);});
  requestMemo("qc-context",()=>++times);requestMemo("qc-context",()=>++times);assert.equal(times,3);
});
test("总装候选聚合与旧逐条结果完全相同，包括空剧集",()=>{
  createEpisode({dramaId:other.id,code:"E01",title:"空集"});
  const asset=createShotAsset({dramaId:drama.id,shotId:shot.id,kind:"video",mime:"video/mp4",path:join(data,"missing.mp4"),bytes:0,sha256:"test"});
  run("UPDATE assets SET selected=1 WHERE id=?",asset.id);
  const expected=listDramas().flatMap(d=>listEpisodes(d.id).map(e=>{const shots=listShots(e.id);return {dramaId:d.id,dramaTitle:d.title,episodeId:e.id,episodeCode:e.code,episodeTitle:e.title,episodeOrd:e.ord,
    assemblyId:null,assemblyStatus:null,shotCount:shots.length,selectedVideoCount:shots.filter(s=>selectedAssets(s.id,"video")).length,missingCodes:shots.filter(s=>!selectedAssets(s.id,"video")).map(s=>s.code)};}));
  assert.deepEqual(listAssemblyCandidates(),expected);
});
test("费用缓存按计价事实版本失效，历史快照和币种不变",()=>{
  const now=new Date().toISOString();
  run("INSERT INTO jobs(id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,cost_micros,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
    "job_perf_cost","image","test",JSON.stringify({label:"旧价格",pricing:{currency:"CNY"}}),"shot",shot.id,"{}","queued",120,now);
  const a=summarizeCosts();assert.equal(a.overall.queuedJobs,1);assert.equal(a.overall.amounts[0].committedMicros,120);
  a.overall.jobs=99;assert.equal(summarizeCosts().overall.jobs,1);
  db.prepare("UPDATE jobs SET status='succeeded' WHERE id='job_perf_cost'").run();
  assert.equal(summarizeCosts().overall.succeededJobs,1);assert.equal(summarizeCosts().byProfile[0].label,"旧价格");
});
test("分镜导航摘要不包含提示词、候选或 QC，也不创建任务",async()=>{
  const count=get<{n:number}>("SELECT COUNT(*) n FROM jobs")!.n;
  const result=await(await api.request(`/shots/${shot.id}?view=nav`)).json();
  assert.equal(result.shot.episodeId,episode.id);assert.ok(!("prompt" in result.shot));assert.ok(!("assets" in result));assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM jobs")!.n,count);
});

test("进度摘要明确不是质检结果；完整诊断即时反映文件与选择变更",async()=>{
  const ep=createEpisode({dramaId:drama.id,code:"E99",title:"摘要验证"});
  const sh=createShot({episodeId:ep.id,title:"缺文件",code:"SH001"});
  const image=createShotAsset({dramaId:drama.id,shotId:sh.id,kind:"image",path:join(data,"missing.png"),mime:"image/png",bytes:24,sha256:"test-summary"});
  const stamp=new Date().toISOString();
  run("UPDATE assets SET selected=1 WHERE id=?",image.id);
  run("INSERT INTO episode_pipelines(id,episode_id,status,stage,created_at,updated_at) VALUES(?,?,?,?,?,?)","pip_perf",ep.id,"paused","generate-keyframes",stamp,stamp);
  const read=async(detail=false)=>(await(await api.request(`/episodes/${ep.id}/pipeline${detail ? "" : "?view=summary"}`)).json()).pipeline;
  const summary=await read();assert.equal(summary.countsBasis,"registered-selections-not-qc");
  assert.equal(summary.counts.keyframes,1);assert.ok(!("sceneContinuity" in summary));assert.ok(!("keyframeReadiness" in summary));
  assert.equal((await read(true)).counts.keyframes,0);
  writeFileSync(image.path,"image-fixture");assert.equal((await read(true)).counts.keyframes,1);
  rmSync(image.path);assert.equal((await read(true)).counts.keyframes,0);
  run("UPDATE assets SET selected=0 WHERE id=?",image.id);assert.equal((await read()).counts.keyframes,0);
});

test("另一连接写入也使请求级读取缓存失效",async()=>{
  const {DatabaseSync}=await import("node:sqlite");const external=new DatabaseSync(join(data,"kernel.sqlite"));
  try {withRequestReads(()=>{
    const sql="SELECT title FROM shots WHERE id=?";
    const original=get<{title:string}>(sql,shot.id)!.title;
    external.prepare("UPDATE shots SET title=? WHERE id=?").run("另一连接更新",shot.id);
    assert.notEqual(original,"另一连接更新");assert.equal(get<{title:string}>(sql,shot.id)!.title,"另一连接更新");
  });}finally{external.close();}
});

test("分页非数值输入安全降为默认值，不产生无界列表或 NaN SQL",async()=>{
  assert.equal(listAssetSummaries({dramaId:drama.id,limit:NaN}).items.length,60);
  for(const path of [`/asset-items?dramaId=${drama.id}&view=summary&limit=bad`,"/browser-automation/jimeng/tasks?view=summary&active=false&limit=bad&offset=bad"]){
    const response=await api.request(path);assert.equal(response.status,200);
  }
});
test("Range 解析覆盖后缀、边界、无效/多段和空文件",()=>{
  assert.deepEqual(parseByteRange("bytes=0-1023",2048),{start:0,end:1023});
  assert.deepEqual(parseByteRange("bytes=-10",20),{start:10,end:19});
  assert.deepEqual(parseByteRange("bytes=10-999",20),{start:10,end:19});
  for(const value of ["bytes=-","bytes=-0","bytes=20-","bytes=9-1","bytes=0-1,4-5","bytes=9007199254740992-"])assert.equal(parseByteRange(value,20),null);
  assert.equal(parseByteRange("bytes=0-0",0),null);
});
test("媒体流只传请求区间、支持 HEAD/304/If-Range 并使文件改动失效",async()=>{
  const path=join(data,"range.mp4"),buffer=Buffer.alloc(16*1024*1024,7);writeFileSync(path,buffer);
  const response=await mediaResponse(new Request("http://local",{headers:{range:"bytes=0-1023"}}),path,"video/mp4");
  assert.equal(response.status,206);assert.equal((await response.arrayBuffer()).byteLength,1024);const etag=response.headers.get("etag")!;
  const head=await mediaResponse(new Request("http://local",{method:"HEAD"}),path,"video/mp4");assert.equal((await head.arrayBuffer()).byteLength,0);assert.equal(head.headers.get("content-length"),String(buffer.length));
  const unchanged=await mediaResponse(new Request("http://local",{headers:{"if-none-match":etag}}),path,"video/mp4");assert.equal(unchanged.status,304);
  const invalid=await mediaResponse(new Request("http://local",{headers:{range:"bytes=-0"}}),path,"video/mp4");assert.equal(invalid.status,416);
  writeFileSync(path,Buffer.from([1,2,3]));const changed=await mediaResponse(new Request("http://local",{headers:{"if-none-match":etag,"if-range":etag,range:"bytes=0-0"}}),path,"video/mp4");
  assert.equal(changed.status,200);assert.notEqual(changed.headers.get("etag"),etag);assert.equal((await changed.arrayBuffer()).byteLength,3);
});
test("封面尺寸缓存识别替换和删除，不沿用旧通过结果",()=>{
  const path=join(data,"poster.png");const png=Buffer.alloc(24);png.write("PNG",1,"ascii");png.writeUInt32BE(300,16);png.writeUInt32BE(400,20);writeFileSync(path,png);
  assert.equal(distributionPoster(path)?.valid,true);
  png.writeUInt32BE(400,16);png.writeUInt32BE(300,20);writeFileSync(path,png);assert.equal(distributionPoster(path)?.valid,false);
  rmSync(path);assert.equal(distributionPoster(path)?.exists,false);
});
test("相同文件元数据下的 PNG/JPEG 替换仍校验真实尺寸；JPEG 只读取头部而非大载荷", t => {
  const actualStat = fs.statSync, actualFstat = fs.fstatSync, actualRead = fs.readSync;
  let baseline: ReturnType<typeof actualFstat> | undefined, readBytes = 0;
  t.mock.method(fs, "statSync", (...args: Parameters<typeof actualStat>) => {
    const info = actualStat(...args); if (!info) return info;
    baseline ??= info; return Object.assign(info, baseline);
  });
  t.mock.method(fs, "fstatSync", (...args: Parameters<typeof actualFstat>) => {
    const info = actualFstat(...args); baseline ??= info; return Object.assign(info, baseline);
  });
  t.mock.method(fs, "readSync", (...args: Parameters<typeof actualRead>) => {
    const count = actualRead(...args); readBytes += count; return count;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const pngPath = join(data, "poster-same-version.png"), png = Buffer.alloc(24);
  png.write("PNG", 1, "ascii"); png.writeUInt32BE(300, 16); png.writeUInt32BE(400, 20); writeFileSync(pngPath, png);
  assert.equal(distributionPoster(pngPath)?.valid, true);
  png.writeUInt32BE(400, 16); png.writeUInt32BE(300, 20); writeFileSync(pngPath, png);
  assert.equal(distributionPoster(pngPath)?.valid, false, "同时间戳、同大小不能沿用旧 PNG 尺寸");
  const jpegPath = join(data, "poster-marker.jpg"), jpeg = Buffer.alloc(60_100);
  jpeg[0] = 0xff; jpeg[1] = 0xd8; jpeg[2] = 0xff; jpeg[3] = 0xe1; jpeg.writeUInt16BE(60_000, 4);
  const sof = 60_004; jpeg[sof] = 0xff; jpeg[sof + 1] = 0xc0; jpeg.writeUInt16BE(17, sof + 2);
  jpeg[sof + 4] = 8; jpeg.writeUInt16BE(400, sof + 5); jpeg.writeUInt16BE(300, sof + 7);
  baseline = undefined; writeFileSync(jpegPath, jpeg); readBytes = 0;
  assert.equal(distributionPoster(jpegPath)?.valid, true);
  jpeg.writeUInt16BE(300, sof + 5); jpeg.writeUInt16BE(400, sof + 7); writeFileSync(jpegPath, jpeg);
  assert.equal(distributionPoster(jpegPath)?.valid, false, "首 24 字节相同也必须检查 JPEG 真正尺寸头");
  assert.ok(readBytes < 512, "两次检查不读取 60KB APP/ICC 载荷");
  rmSync(jpegPath); assert.equal(distributionPoster(jpegPath)?.exists, false);
});
test("即梦索引内部变更、外部变化、删除及强制新鲜读取均可见",async()=>{
  const dir=join(data,"index");mkdirSync(dir);
  let loads=0;const index=new FileTaskIndex<{id:string;createdAt:string;state:string}>(dir,id=>{loads++;try{return JSON.parse(readFileSync(join(dir,`${id}.json`),"utf8"));}catch{return undefined;}});
  try{
    const write=(state:string)=>writeFileSync(join(dir,"job_index.json"),JSON.stringify({id:"job_index",createdAt:"2026-01-01",state}));
    write("submitted");assert.equal(index.list()[0].state,"submitted");const initial=loads;index.list();assert.equal(loads,initial);
    write("completed");index.invalidate("job_index");assert.equal(index.list()[0].state,"completed");
    write("paused");assert.equal(index.list(true)[0].state,"paused");
    write("awaiting_browser");await new Promise(resolve=>setTimeout(resolve,100));assert.equal(index.list()[0].state,"awaiting_browser");
    rmSync(join(dir,"job_index.json"));assert.equal(index.list(true).length,0);
  }finally{index.close();}
});

test("即梦队列状态热读取和定时核对不重新解析历史；只返回待处理任务", async t => {
  const dir = join(data, "queue-index"); mkdirSync(dir);
  let loads = 0, now = Date.now();
  t.mock.method(Date, "now", () => now);
  const index = new FileTaskIndex<{ id: string; createdAt: string; state: string }>(dir, id => {
    loads++; try { return JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")); } catch { return undefined; }
  });
  const write = (id: string, state: string) => writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, state, createdAt: "2026-01-01" }));
  try {
    for (let i = 0; i < 600; i++) write(`job_history_${i}`, "completed");
    write("job_waiting", "awaiting_browser");
    const pending = () => index.list(false, row => row.state === "awaiting_browser");
    assert.deepEqual(pending().map(row => row.id), ["job_waiting"]);
    const initial = loads;
    for (let i = 0; i < 10; i++) pending();
    assert.equal(loads, initial);
    now += 31_000; pending(); assert.equal(loads, initial, "reconciliation must not parse unchanged history");
    // Simulate a missed OS event: the metadata reconciliation still picks up the edit.
    index.close(); write("job_waiting", "submitted"); now += 31_000;
    assert.deepEqual(pending(), []); assert.equal(loads, initial + 1);
  } finally { index.close(); }
});

test("人物认知 GET 全程只读；显式生成计划同步新资产、保留已有人工档案", async () => {
  const d = createDrama({ title: "只读人物认知" });
  const e = createEpisode({ dramaId: d.id, code: "E01", title: "相见", sourceScript: "苏昭宁走入房间。" });
  createShot({ episodeId: e.id, code: "SH001", title: "苏昭宁出场", prompt: "苏昭宁走入房间。" });
  createAssetItem({ dramaId: d.id, kind: "character", entityName: "苏昭宁", entityCode: "SU", itemType: "identity-face", title: "面部" });
  const changes = () => get<{ n: number }>("SELECT total_changes() n")!.n;
  const read = async () => (await (await api.request(`/episodes/${e.id}/cognition`)).json());
  let before = changes(); assert.deepEqual((await read()).profiles, []); assert.equal(changes(), before);
  const plan = await api.request(`/episodes/${e.id}/cognition/plan`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true, applyToShots: true }) });
  assert.equal(plan.status, 200);
  run("UPDATE character_cognition_profiles SET identity_hook='人工保留身份描述' WHERE drama_id=?", d.id);
  const snapshot = db.prepare("SELECT * FROM character_cognition_profiles WHERE drama_id=?").all(d.id);
  before = changes();
  for (let i = 0; i < 5; i++) assert.equal((await read()).profiles[0].identityHook, "人工保留身份描述");
  assert.equal(changes(), before);
  assert.deepEqual(db.prepare("SELECT * FROM character_cognition_profiles WHERE drama_id=?").all(d.id), snapshot);
  assert.ok((await read()).plan.shots.length > 0);
});

test("即梦单任务 API 只解析目标与变化文件，不扫描已缓存历史，实时队列顺序正确", async t => {
  const dir = join(data, "assets", "jimeng-browser", "tasks"); mkdirSync(dir, { recursive: true });
  const adapter = await import("../providers/adapters/jimeng-browser.ts");
  const write = (id: string, state: string, createdAt: string, priority = 0) => writeFileSync(join(dir, `${id}.json`), JSON.stringify({
    id, jobId: id, state, createdAt, updatedAt: createdAt, priority, options: {}, referenceImages: [],
    ...(state === "completed" ? { testHistoryMarker: "history-read-regression" } : {}),
  }));
  for (let i = 0; i < 250; i++) write(`job_api_history_${i}`, "completed", "2026-01-01");
  write("job_api_first", "awaiting_browser", "2026-09-29T00:00:00Z");
  write("job_api_pinned", "awaiting_browser", "2026-09-29T01:00:00Z", 1);
  adapter.listJimengBrowserTasks(true); // Startup reconciliation is outside a warm status poll.
  await new Promise(resolve => setTimeout(resolve, 50));
  adapter.listJimengBrowserTasks(false); // Drain watcher events from fixture writes.
  let historyReads = 0;
  const parse = JSON.parse;
  t.mock.method(JSON, "parse", (text: string, ...rest: any[]) => {
    if (text.includes("history-read-regression")) historyReads++;
    return parse(text, ...rest);
  });
  const request = async () => (await (await api.request("/browser-automation/jimeng/tasks/job_api_first")).json());
  for (let i = 0; i < 5; i++) {
    const result = await request(); assert.equal(result.queueDepth, 2); assert.equal(result.queuePosition, 2);
  }
  assert.equal(historyReads, 0);
  write("job_api_pinned", "submitted", "2026-09-29T01:00:00Z");
  await new Promise(resolve => setTimeout(resolve, 100));
  const changed = await request(); assert.equal(changed.queueDepth, 1); assert.equal(changed.queuePosition, 1);
  assert.equal(historyReads, 0);
});
test("真实缩略图生成是派生文件，重复请求复用；原图修改使缓存失效",async()=>{
  const path=join(data,"source.ppm");writeFileSync(path,Buffer.concat([Buffer.from("P6\n800 600\n255\n"),Buffer.alloc(800*600*3,128)]));
  const before=readFileSync(path);const [a,b]=await Promise.all([thumbnail(path,256),thumbnail(path,256)]);assert.equal(a,b);assert.ok(readFileSync(a).length<before.length/10);assert.deepEqual(readFileSync(path),before);
  writeFileSync(path,Buffer.concat([Buffer.from("P6\n800 600\n255\n"),Buffer.alloc(800*600*3,64)]));assert.notEqual(await thumbnail(path,256),a);
});
