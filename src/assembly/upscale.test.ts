import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { after, test } from "node:test";

const dir=mkdtempSync(join(tmpdir(),"starforge-upscale-"));
process.env.KERNEL_DATA_DIR=dir;
const {db,get,run,nowIso,toJson}=await import("../db.ts");
const {createDrama,updateDrama,createEpisode,createShot,createShotAsset,selectAsset}=await import("../domain.ts");
const {FFMPEG_EXECUTABLE,FFPROBE_EXECUTABLE}=await import("../system-tools.ts");
const {captureObservedProcess}=await import("../runtime/process-watchdog.ts");
const {createAssemblyFromEpisode,queueAssemblyRender,tickAssemblyRender,getAssembly}=await import("./assembly.ts");
const {generateAssemblySubtitles,queueAssemblySubtitleRender,tickAssemblySubtitleRender,getAssemblySubtitleTrack,
  assemblySubtitleFeatureInputVersion,assemblySubtitleRenderInputVersion,saveAssemblySubtitles}=await import("./subtitles.ts");
const {episodeUsesSampleVideo,readUpscaleState}=await import("./upscale-state.ts");
const {assemblyUpscaleInfo,uploadAssemblyUpscale,assemblyFeatureFile,assemblyFormalDeliveryReady}=await import("./upscale.ts");
const {queueRecapRender,tickRecapRender,listRecapSegments}=await import("./recap.ts");
const {startEpisodePipeline,tickEpisodePipelines,getPipelineExecutionSnapshot,getEpisodePipeline,resumeAwaitingAssemblyUpscale}=await import("../pipeline/episode-pipeline.ts");
const {listDistributionCandidates,createDistributionTask}=await import("../distribution/distribution.ts");
const {api}=await import("../api.ts");
const {setAssemblyDeliveryMode}=await import("./upscale.ts");
const {ensureSampleAssemblyDeliveryRoute}=await import("./upscale-state.ts");
const {resizeSubtitleStyle}=await import("./subtitle-layout.ts");
const {renderUpscaledFinal}=await import("./upscale-final-render.ts");
after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});

test("待超分下载逐字节返回原母版；兼容预览须明确请求且缓存永不替代超分源",{timeout:180_000},async()=>{
 const {exportLatestAssemblyFeature}=await import("./upscale.ts");const f=await fixture();
 await exportLatestAssemblyFeature(f.id);const original=readUpscaleState(f.id).feature!,bytes=readFileSync(original.path);
 assert.equal(original.download,undefined,"普通导出不创建有损预览");
 const url=`/assemblies/${f.id}/upscale/feature?featureId=${original.id}&download=1`;
 const first=await api.request(url);assert.equal(first.status,200);assert.deepEqual(Buffer.from(await first.arrayBuffer()),bytes);
 const missing=await api.request(url+'&variant=preview');assert.equal(missing.status,409);
 const explicit=await api.request(`/assemblies/${f.id}/upscale/feature/export`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({preview:true})});
 assert.equal(explicit.status,200,await explicit.clone().text());const prepared=readUpscaleState(f.id).feature!;assert(prepared.download);
 const preview=await api.request(url+'&variant=preview');assert.equal(preview.status,200);
 assert.match(decodeURIComponent(preview.headers.get("content-disposition")!),/兼容预览_勿用于超分/);
 assert.deepEqual(Buffer.from(await preview.arrayBuffer()),readFileSync(prepared.download.path));
 const withCache=await api.request(url);assert.equal(withCache.status,200);assert.deepEqual(Buffer.from(await withCache.arrayBuffer()),bytes,"已有有损缓存也不可替代待超分母版");
 const ranged=await api.request(url,{headers:{range:`bytes=${bytes.length-128}-`}});assert.equal(ranged.status,206);assert.deepEqual(Buffer.from(await ranged.arrayBuffer()),bytes.subarray(-128));
 assert.doesNotMatch(decodeURIComponent(withCache.headers.get("content-disposition")!),/兼容预览/);
 assert.deepEqual(readFileSync(original.path),bytes);assert.equal(prepared.id,original.id);
 const previewRuns=get<{n:number}>("SELECT count(*) n FROM media_work_runs WHERE kind='upscale-feature-preview' AND target_id=?",f.id)!.n;
 await exportLatestAssemblyFeature(f.id);assert.equal(get<{n:number}>("SELECT count(*) n FROM media_work_runs WHERE kind='upscale-feature-preview' AND target_id=?",f.id)!.n,previewRuns);
});

test("旧大画布切换480P：人工模式、自动检查点与显式总装都同步默认及人工字幕比例",{timeout:180_000},async()=>{
  for(const route of ["manual","checkpoint","render"]) {
    const f=await fixture(false);
    const track=getAssemblySubtitleTrack(f.id)!;
    const legacy={...track.style,fontSize:46,marginBottom:116,outlineWidth:3};delete legacy.fitToCanvas;
    run("UPDATE assemblies SET canvas_width=834,canvas_height=1112 WHERE id=?",f.id);
    run("UPDATE assembly_subtitle_tracks SET style_json=? WHERE id=?",toJson(legacy),f.trackId);
    const cues=get<{cues_json:string}>("SELECT cues_json FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!.cues_json;
    if(route!=="manual")run("UPDATE jobs SET input_json=? WHERE id=(SELECT job_id FROM assets WHERE shot_id=? AND selected=1 AND kind='video')",
      toJson({options:{browserModel:"Seedance 2.5 (样片模式)"}}),f.shot.id);
    if(route==="manual")setAssemblyDeliveryMode(f.id,"upscale");
    else if(route==="checkpoint")assert.equal(ensureSampleAssemblyDeliveryRoute(f.id),true);
    else assert.ok((await queueAssemblyRender(f.id)).ok);
    const current=getAssemblySubtitleTrack(f.id)!;
    assert.equal(getAssembly(f.id)!.canvas.height,640);
    assert.equal(current.style.fontSize,32);assert.equal(current.style.outlineWidth,2);assert.equal(current.style.marginBottom,81);
    assert.equal(current.style.fitToCanvas,true);
    assert.equal(get<{cues_json:string}>("SELECT cues_json FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!.cues_json,cues);
    assert.equal(ensureSampleAssemblyDeliveryRoute(f.id),false,"already-routed reads do not scale twice");
    if(route==="render")assert.equal((await tickAssemblyRender()).status,"succeeded");
  }
  const custom={fontSize:60,marginBottom:150,outlineWidth:4,fontName:"custom",primaryColor:"#ABCDEF",maxCharsPerLine:12};
  const adapted=resizeSubtitleStyle(custom,1112,640);
  assert.equal(adapted.fontSize,42);assert.equal(adapted.marginBottom,105);assert.equal(adapted.outlineWidth,2.8);
  assert.equal(adapted.fontName,custom.fontName);assert.equal(adapted.primaryColor,custom.primaryColor);assert.equal(adapted.maxCharsPerLine,12);
});

test("480P长句完整烧录且左右不裁切，720P缩放保持安全边界；超长文字不丢末句",{timeout:90_000},async()=>{
  const f=await fixture(),track=getAssemblySubtitleTrack(f.id)!;
  // 每条字幕结尾不显示标点：烧录与保存的文字都是原句去掉结尾标点，其余字符一个不少。
  const line="磁轨已放开，按账本分区走，别挤。",shown="磁轨已放开，按账本分区走，别挤";
  assert.ok(saveAssemblySubtitles(f.id,{cues:track.cues.map(c=>({...c,text:line}))}).ok);
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const rendered=getAssemblySubtitleTrack(f.id)!;
  const ass=readFileSync(get<{ass_path:string}>("SELECT ass_path FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!.ass_path,"utf8");
  const event=ass.split(/\r?\n/).find(l=>l.startsWith("Dialogue: 0,"))!;
  const text=event.split(",").slice(9).join(",");assert.equal(text.replaceAll("\\N",""),shown);assert.ok(text.includes("\\N"));
  const feature=readUpscaleState(f.id).feature!,upscaled=join(dir,"safe-subtitles-720.mp4");
  await ff(["-i",feature.path,"-vf","scale=720:960","-c:v","libx264","-an",upscaled]);
  for(const [path,width,height] of [[feature.path,480,640],[upscaled,720,960]] as const) {
    const raw=join(dir,`safe-subtitles-${width}.raw`);await ff(["-ss","1","-i",path,"-vf","format=gray","-frames:v","1","-f","rawvideo",raw]);
    const pixels=readFileSync(raw);let count=0,minX:number=width,maxX=0;
    for(let y=Math.floor(height*.6);y<height;y++)for(let x=0;x<width;x++)if(pixels[y*width+x]>200){count++;minX=Math.min(minX,x);maxX=Math.max(maxX,x);}
    assert.ok(count>80,"actual subtitle pixels must exist");assert.ok(minX>=width*.06 && maxX<width*.94,`safe text bounds ${minX}..${maxX}/${width}`);
  }
  const long=line.repeat(6)+"保留最后一句。";
  assert.ok(saveAssemblySubtitles(f.id,{cues:rendered.cues.map(c=>({...c,text:long}))}).ok);
  const savedAss=readFileSync(get<{ass_path:string}>("SELECT ass_path FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!.ass_path,"utf8");
  const savedText=savedAss.split(/\r?\n/).find(l=>l.startsWith("Dialogue: 0,"))!.split(",").slice(9).join(",");
  assert.equal(savedText.replaceAll("\\N",""),long.slice(0,-1));
});
async function ff(args:string[]) {return captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-y",...args],{timeoutMs:60_000});}
async function probe(path:string) {return JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,["-v","error","-show_streams","-show_format","-of","json",path],{timeoutMs:30_000})).stdout);}
async function spectrum(path:string, start:number, frequency:number) {
  const raw=join(dir,`audio-${serial}-${start}-${frequency}.pcm`);
  await ff(["-ss",String(start),"-i",path,"-t","0.5","-vn","-ac","1","-ar","8000","-f","s16le",raw]);
  const bytes=readFileSync(raw),count=Math.floor(bytes.length/2);let real=0,imag=0;
  for(let i=0;i<count;i++) {const value=bytes.readInt16LE(i*2),angle=2*Math.PI*frequency*i/8000;real+=value*Math.cos(angle);imag+=value*Math.sin(angle);}
  return Math.hypot(real,imag)/count;
}

test("回传后明确更换自选BGM：移除旧配乐、保留对白和720P编码包，音量与关闭生效",{timeout:180_000},async()=>{
  const f=await fixture(),{uploadAssemblyBgm}=await import("./feature-bgm.ts");
  const old=join(dir,"old-music.wav"),custom=join(dir,"custom-music.wav");
  await ff(["-f","lavfi","-i","sine=frequency=220:duration=5",old]);
  await ff(["-f","lavfi","-i","sine=frequency=880:duration=5",custom]);
  await uploadAssemblyBgm(f.id,new File([readFileSync(old)],"old.wav"));
  run("UPDATE assemblies SET bgm_ducking=0 WHERE id=?",f.id);
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const feature=readUpscaleState(f.id).feature!,returned=join(dir,"music-return.mp4");
  await ff(["-i",feature.path,"-vf","scale=720:960","-c:v","libx264","-c:a","aac",returned]);
  await uploadAssemblyUpscale(f.id,feature.id,new File([readFileSync(returned)],"music-return.mp4"));
  const upload=readUpscaleState(f.id).upload,version=assemblySubtitleRenderInputVersion(f.id);
  const pictures=await packetHashes(returned),timestamps=await packetTimestamps(returned);
  await uploadAssemblyBgm(f.id,new File([readFileSync(custom)],"new.wav"));
  assert.notEqual(assemblySubtitleRenderInputVersion(f.id),version);
  assert.deepEqual(readUpscaleState(f.id).feature,feature);assert.deepEqual(readUpscaleState(f.id).upload,upload);
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const output=get<{output_path:string}>("SELECT output_path FROM assembly_subtitle_tracks WHERE assembly_id=?",f.id)!.output_path;
  assert.deepEqual(await packetHashes(output),pictures);assert.deepEqual(await packetTimestamps(output),timestamps);
  assert.ok(await spectrum(output,1,440)>100,"original dialogue survives");
  const music=await spectrum(output,1,880);assert.ok(music>30);
  assert.ok(await spectrum(output,1,220)<music/20,"old music must not be layered into the replacement");
  // 回传正片的正式成片交付 AAC（Windows、浏览器、手机都能出声）；无损 FLAC 只留给内部母版。
  assert.equal((await probe(output)).streams.find((s:{codec_type:string})=>s.codec_type==="audio").codec_name,"aac");
  const quieter=await api.request(`/assemblies/${f.id}/recap-options`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({bgmVolumeDb:-30})});
  assert.equal(quieter.status,200);assert.equal(getAssemblySubtitleTrack(f.id)?.files.video,false);
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const quiet=get<{output_path:string}>("SELECT output_path FROM assembly_subtitle_tracks WHERE assembly_id=?",f.id)!.output_path;
  assert.ok(await spectrum(quiet,1,880)<music/4);
  assert.equal((await api.request(`/assemblies/${f.id}/recap-options`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({includeBgm:false})})).status,200);
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const dry=get<{output_path:string}>("SELECT output_path FROM assembly_subtitle_tracks WHERE assembly_id=?",f.id)!.output_path;
  assert.deepEqual(await packetHashes(dry,"a:0"),await packetHashes(feature.soundtrack!.source.path,"a:0"));
  assert.deepEqual(await packetHashes(dry),pictures);
  // Replaced historical dialogue must not be silently sourced from a newer master.
  const original=feature.soundtrack!.source.path,bytes=readFileSync(original);
  const {writeFileSync}=await import("node:fs");writeFileSync(original,Buffer.concat([bytes,Buffer.from("changed")]));
  const blocked=queueAssemblySubtitleRender(f.id);assert.equal(blocked.ok,false);
  if(!blocked.ok)assert.match(blocked.error,/BGM_SOURCE_UNAVAILABLE/);
});

test("历史回传换音乐找回对应原母版，不改绑最新母版；无法证明归属时明确阻止",{timeout:120_000},async()=>{
  const f=await fixture(),{uploadAssemblyBgm}=await import("./feature-bgm.ts");
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const state=readUpscaleState(f.id),feature={...state.feature!};delete feature.soundtrack;
  run("UPDATE assemblies SET upscale_json=? WHERE id=?",toJson({...state,feature}),f.id);
  // A newer master with the same timeline is not proof of the historical feature's source.
  const later=await queueAssemblyRender(f.id);assert.ok(later.ok);assert.equal((await tickAssemblyRender()).status,"succeeded");
  run("UPDATE assembly_subtitle_tracks SET source_render_id=? WHERE assembly_id=?",later.render.id,f.id);
  const returned=join(dir,"historical-music-return.mp4"),custom=join(dir,"historical-custom.wav");
  await ff(["-i",feature.path,"-vf","scale=720:960","-c:v","libx264","-c:a","copy",returned]);
  await uploadAssemblyUpscale(f.id,feature.id,new File([readFileSync(returned)],"historical.mp4"));
  await ff(["-f","lavfi","-i","sine=frequency=880:duration=5",custom]);
  await uploadAssemblyBgm(f.id,new File([readFileSync(custom)],"historical-custom.wav"));
  // Reproduce the already-saved selection made before this fix, without a new edit receipt.
  const saved=readUpscaleState(f.id);delete saved.soundtrackEdit;
  run("UPDATE assemblies SET upscale_json=? WHERE id=?",toJson(saved),f.id);
  const {assertUpscaleSoundtrackPlan}=await import("./upscale-soundtrack.ts");
  assert.equal(assertUpscaleSoundtrackPlan(f.id,3000)?.source?.renderId,f.masterId);
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const output=get<{output_path:string}>("SELECT output_path FROM assembly_subtitle_tracks WHERE assembly_id=?",f.id)!.output_path;
  assert.ok(await spectrum(output,1,880)>2);assert.deepEqual(await packetHashes(output),await packetHashes(returned));
  const upload=saved.upload;const originalPath=saved.feature!.path;
  saved.feature!.path=join(dir,"unrelated-feature.mp4");
  run("UPDATE assemblies SET upscale_json=? WHERE id=?",toJson(saved),f.id);
  const blocked=queueAssemblySubtitleRender(f.id);assert.equal(blocked.ok,false);
  if(!blocked.ok)assert.match(blocked.error,/BGM_SOURCE_UNAVAILABLE/);
  assert.deepEqual(readUpscaleState(f.id).upload,upload);assert.equal(getAssemblySubtitleTrack(f.id)?.status,"succeeded");
  saved.feature!.path=originalPath;run("UPDATE assemblies SET upscale_json=? WHERE id=?",toJson(saved),f.id);
});

test("已回传后的待超分下载独立更新配乐：旧音轨不可误下载，原画面字幕与正式成片保留",{timeout:180_000},async()=>{
  const f=await fixture(),{uploadAssemblyBgm}=await import("./feature-bgm.ts");
  const old=join(dir,"download-old.wav"),custom=join(dir,"download-new.wav");
  await ff(["-f","lavfi","-i","sine=frequency=220:duration=5",old]);
  await ff(["-f","lavfi","-i","sine=frequency=880:duration=5",custom]);
  await uploadAssemblyBgm(f.id,new File([readFileSync(old)],"old.wav"));
  run("UPDATE assemblies SET bgm_ducking=0 WHERE id=?",f.id);
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const feature=readUpscaleState(f.id).feature!,returned=join(dir,"download-returned.mp4");
  await ff(["-i",feature.path,"-vf","scale=720:960","-c:v","libx264","-c:a","aac",returned]);
  await uploadAssemblyUpscale(f.id,feature.id,new File([readFileSync(returned)],"returned.mp4"));
  await uploadAssemblyBgm(f.id,new File([readFileSync(custom)],"new.wav"));
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  assert.equal(assemblyUpscaleInfo(f.id).featureSoundtrackStale,true);
  const before=readUpscaleState(f.id),final=get("SELECT * FROM assembly_subtitle_tracks WHERE id=?",f.trackId),version=assemblySubtitleRenderInputVersion(f.id);
  const originalBytes=readFileSync(feature.path),uploadBytes=readFileSync(before.upload!.path);
  const getOld=await api.request(`/assemblies/${f.id}/upscale/feature?featureId=${feature.id}&download=1`);
  assert.equal(getOld.status,409);assert.match((await getOld.json()).error.code,/SOUNDTRACK_STALE/);
  assert.deepEqual(readUpscaleState(f.id),before,"GET must not update or dispatch work");
  const refresh=()=>api.request(`/assemblies/${f.id}/upscale/feature/refresh`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({featureId:feature.id})});
  const replies=await Promise.all([refresh(),refresh()]);for(const reply of replies)assert.equal(reply.status,200);
  const a=await replies[0].json(),b=await replies[1].json();assert.equal(a.upscale.feature.id,b.upscale.feature.id,"duplicate in-flight clicks share one local execution");
  const current=readUpscaleState(f.id),updated=current.feature!;
  assert.notEqual(updated.id,feature.id);assert.equal(a.upscale.featureSoundtrackStale,false);
  assert.equal(a.upscale.finalReady,true);assert.equal(assemblySubtitleRenderInputVersion(f.id),version);
  assert.deepEqual(get("SELECT * FROM assembly_subtitle_tracks WHERE id=?",f.trackId),final);
  assert.deepEqual(current.upload,before.upload);assert.deepEqual(current.uploadFeature,feature);
  assert.deepEqual(readFileSync(feature.path),originalBytes);assert.deepEqual(readFileSync(before.upload!.path),uploadBytes);
  assert.deepEqual(await packetHashes(updated.path),await packetHashes(feature.path));
  assert.deepEqual(await packetTimestamps(updated.path),await packetTimestamps(feature.path));
  assert.equal(updated.width,feature.width);assert.equal(updated.height,feature.height);assert.equal(updated.durationMs,feature.durationMs);
  const music=await spectrum(updated.path,1,880);assert.ok(music>30);assert.ok(await spectrum(updated.path,1,440)>100);
  assert.ok(await spectrum(updated.path,1,220)<music/20,"remove old music instead of mixing into the old soundtrack");
  assert.equal((await probe(updated.path)).streams.find((s:{codec_type:string})=>s.codec_type==="audio").codec_name,"flac");
  const download=await api.request(`/assemblies/${f.id}/upscale/feature?featureId=${updated.id}&download=1`,{headers:{range:"bytes=0-127"}});
  assert.equal(download.status,206);assert.equal(updated.download,undefined);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()),readFileSync(updated.path).subarray(0,128));
  assert.match(download.headers.get("content-disposition")!,/attachment/);
  const repeat=await api.request(`/assemblies/${f.id}/upscale/feature/refresh`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({featureId:updated.id})});
  assert.equal(repeat.status,200);assert.equal((await repeat.json()).upscale.feature.id,updated.id);
  assert.equal((await api.request(`/assemblies/${f.id}/upscale/feature?featureId=${feature.id}`)).status,409);
  // The next returned file belongs to the new download, with no old frozen audio fallback.
  const next=join(dir,"download-next-return.mp4");
  await ff(["-i",updated.path,"-vf","scale=720:960","-c:v","libx264","-c:a","copy",next]);
  await uploadAssemblyUpscale(f.id,updated.id,new File([readFileSync(next)],"next.mp4"));
  assert.equal(readUpscaleState(f.id).uploadFeature,undefined);
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const output=get<{output_path:string}>("SELECT output_path FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!.output_path;
  // 交付音轨会重编码成 AAC，不能逐包比对；改为验证声音确实来自新下载：新配乐在、旧配乐不在。
  const delivered=await spectrum(output,1,880);
  assert.ok(delivered>music/2,"audio comes from the new download's soundtrack");assert.ok(await spectrum(output,1,220)<delivered/20,"no old frozen audio");
});

test("手动与自动通道都能在超分前更新音量或关闭BGM；缺失对白母版和暂停任务保留原记录",{timeout:180_000},async()=>{
  const {refreshAssemblyFeatureSoundtrack}=await import("./upscale.ts"),{uploadAssemblyBgm}=await import("./feature-bgm.ts");
  for(const sample of [true,false]) {
    const f=await fixture(sample);if(!sample)setAssemblyDeliveryMode(f.id,"upscale");
    const custom=join(dir,`download-before-${sample}.wav`);
    await ff(["-f","lavfi","-i","sine=frequency=880:duration=5",custom]);
    await uploadAssemblyBgm(f.id,new File([readFileSync(custom)],"new.wav"));
    run("UPDATE assemblies SET bgm_ducking=0,bgm_volume_db=-15 WHERE id=?",f.id);
    assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
    const feature=readUpscaleState(f.id).feature!,music=await spectrum(feature.path,1,880);
    assert.equal((await api.request(`/assemblies/${f.id}/recap-options`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({bgmVolumeDb:-30})})).status,200);
    await refreshAssemblyFeatureSoundtrack(f.id,feature.id);
    const quiet=readUpscaleState(f.id).feature!;assert.ok(await spectrum(quiet.path,1,880)<music/4);
    assert.equal((await api.request(`/assemblies/${f.id}/recap-options`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({includeBgm:false})})).status,200);
    run("UPDATE assembly_subtitle_tracks SET status='paused' WHERE id=?",f.trackId);
    const paused=readUpscaleState(f.id);await assert.rejects(refreshAssemblyFeatureSoundtrack(f.id,quiet.id),/暂停/);
    assert.deepEqual(readUpscaleState(f.id),paused);run("UPDATE assembly_subtitle_tracks SET status='succeeded' WHERE id=?",f.trackId);
    await refreshAssemblyFeatureSoundtrack(f.id,quiet.id);
    const dry=readUpscaleState(f.id).feature!;
    assert.deepEqual(await packetHashes(dry.path,"a:0"),await packetHashes(feature.soundtrack!.source.path,"a:0"));
    assert.deepEqual(await packetHashes(dry.path),await packetHashes(feature.path));
    assert.equal((await api.request(`/assemblies/${f.id}/recap-options`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({includeBgm:true})})).status,200);
    const {writeFileSync}=await import("node:fs"),source=dry.soundtrack!.source.path;writeFileSync(source,Buffer.concat([readFileSync(source),Buffer.from("changed")]));
    const saved=readUpscaleState(f.id);await assert.rejects(refreshAssemblyFeatureSoundtrack(f.id,dry.id),/BGM_SOURCE_UNAVAILABLE/);
    assert.deepEqual(readUpscaleState(f.id),saved);
  }
});
async function subtitlePixels(path:string,start:number) {
  const raw=join(dir,`pixels-${serial}-${start}.raw`);
  await ff(["-ss",String(start),"-i",path,"-vf","scale=480:640,crop=480:200:0:440,format=gray","-frames:v","1","-f","rawvideo",raw]);
  return readFileSync(raw).filter(value=>value>200).length;
}
test("下载待超分正片使用人工保存的字幕时间",{timeout:180_000},async()=>{
  const {exportLatestAssemblyFeature}=await import("./upscale.ts"),f=await fixture();
  const track=getAssemblySubtitleTrack(f.id)!;
  assert.ok(saveAssemblySubtitles(f.id,{cues:track.cues.map(c=>({...c,startMs:1600,endMs:2500}))}).ok);
  const saved=get<{cues_json:string}>("SELECT cues_json FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!.cues_json;
  const result=await exportLatestAssemblyFeature(f.id);assert.ok(result.feature);
  assert.equal(get<{cues_json:string}>("SELECT cues_json FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!.cues_json,saved);
  const feature=readUpscaleState(f.id).feature!;
  assert.ok(await subtitlePixels(feature.path,.7)<20,"字幕开始前没有字幕");
  assert.ok(await subtitlePixels(feature.path,1.9)>50,"人工设定的时间点已烧录字幕");
});

test("统一待超分导出：手动和自动、已有720P回传、旧文件都按最新字幕与BGM完成后下载",{timeout:180_000},async()=>{
  const {exportLatestAssemblyFeature}=await import("./upscale.ts"),{uploadAssemblyBgm}=await import("./feature-bgm.ts");
  for(const sample of [true,false]){
    const f=await fixture(sample);if(!sample)setAssemblyDeliveryMode(f.id,"upscale");
    const music=join(dir,`latest-export-${sample}.wav`);await ff(["-f","lavfi","-i","sine=frequency=880:duration=5",music]);
    await uploadAssemblyBgm(f.id,new File([readFileSync(music)],"current.wav"));
    run("UPDATE assemblies SET bgm_ducking=0,bgm_volume_db=-15 WHERE id=?",f.id);
    assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
    const old=readUpscaleState(f.id).feature!,returned=join(dir,`latest-export-return-${sample}.mp4`);
    await ff(["-i",old.path,"-vf","scale=720:960","-c:v","libx264","-c:a","copy",returned]);
    await uploadAssemblyUpscale(f.id,old.id,new File([readFileSync(returned)],"returned.mp4"));
    assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
    // Legacy bodies have no proof of their full export configuration.
    const legacy=readUpscaleState(f.id);delete legacy.feature!.exportVersion;delete legacy.feature!.contentVersion;
    run("UPDATE assemblies SET upscale_json=? WHERE id=?",toJson(legacy),f.id);
    const track=getAssemblySubtitleTrack(f.id)!;
    assert.ok(saveAssemblySubtitles(f.id,{cues:track.cues.map(c=>({...c,text:"使用当前字幕"})),style:{...track.style,fontSize:40}}).ok);
    const before={...get<Record<string,unknown>>("SELECT * FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!},jobs=get<{n:number}>("SELECT COUNT(*) n FROM jobs")!.n;
    const [one,two]=await Promise.all([exportLatestAssemblyFeature(f.id),exportLatestAssemblyFeature(f.id)]);
    const fresh=readUpscaleState(f.id).feature!;
    assert.equal(one.feature?.id,two.feature?.id);assert.notEqual(fresh.id,old.id);assert.equal(one.featureConfigStale,false);
    assert.deepEqual({...get("SELECT * FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!},before,"export preserves manually edited cues and existing final execution");
    assert.deepEqual(readUpscaleState(f.id).upload,legacy.upload);assert.deepEqual(readUpscaleState(f.id).uploadFeature,legacy.feature);
    assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM jobs")!.n,jobs,"local export never dispatches paid generation");
    assert.ok(await subtitlePixels(fresh.path,1)>50);assert.ok(await spectrum(fresh.path,1,880)>20);
    assert.equal((await exportLatestAssemblyFeature(f.id)).feature?.id,fresh.id,"unchanged configuration reuses the completed current body");
    assert.equal((await api.request(`/assemblies/${f.id}/recap-options`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({bgmVolumeDb:-30})})).status,200);
    const stale=await api.request(`/assemblies/${f.id}/upscale/feature?featureId=${fresh.id}`);assert.equal(stale.status,409);
    const response=await api.request(`/assemblies/${f.id}/upscale/feature/export`,{method:"POST"});assert.equal(response.status,200);
    const quiet=readUpscaleState(f.id).feature!;assert.notEqual(quiet.id,fresh.id);
    assert.deepEqual(await packetHashes(quiet.path),await packetHashes(fresh.path),"BGM-only export copies the already-current subtitle video");
    assert.ok(await spectrum(quiet.path,1,880)<await spectrum(fresh.path,1,880)/4);
    const download=await api.request(`/assemblies/${f.id}/upscale/feature?featureId=${quiet.id}&download=1`,{headers:{range:"bytes=0-127"}});
    assert.equal(download.status,206);assert.equal(quiet.download,undefined);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()),readFileSync(quiet.path).subarray(0,128));
    assert.equal((await mediaInfo(quiet.path)).streams.find((s:{codec_type:string})=>s.codec_type==="audio").codec_name,"flac","内部无损母版保留");
  }
});

test("统一待超分导出自动补合成当前剪辑母版，保留已回传成片；不会推进其他剧集队列",{timeout:180_000},async()=>{
  const {exportLatestAssemblyFeature}=await import("./upscale.ts");
  const f=await fixture();await exportLatestAssemblyFeature(f.id);
  const old=readUpscaleState(f.id).feature!,returned=join(dir,"current-edit-return.mp4");
  await ff(["-i",old.path,"-vf","scale=720:960","-c:v","libx264","-c:a","copy",returned]);
  await uploadAssemblyUpscale(f.id,old.id,new File([readFileSync(returned)],"returned.mp4"));
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const other=await fixture(),otherQueued=await queueAssemblyRender(other.id);assert.ok(otherQueued.ok);
  const beforeState=readUpscaleState(f.id),beforeTrack={...get("SELECT * FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!};
  const edl=JSON.parse(get<{edl_json:string}>("SELECT edl_json FROM assemblies WHERE id=?",f.id)!.edl_json);
  edl.clips[0].sourceOutMs=2000;run("UPDATE assemblies SET edl_json=? WHERE id=?",toJson(edl),f.id);
  const response=await api.request(`/assemblies/${f.id}/upscale/feature/export`,{method:"POST"});assert.equal(response.status,200,await response.clone().text());
  const info=(await response.json()).upscale,feature=readUpscaleState(f.id).feature!;
  assert.equal(info.featureConfigStale,false);assert.ok(Math.abs(info.feature.durationMs-2000)<200);
  assert.notEqual(feature.soundtrack!.source.renderId,old.soundtrack!.source.renderId);
  assert.deepEqual(readUpscaleState(f.id).upload,beforeState.upload);assert.deepEqual(readUpscaleState(f.id).uploadFeature,old);
  assert.deepEqual({...get("SELECT * FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!},beforeTrack);
  assert.equal(get<{status:string}>("SELECT status FROM assembly_renders WHERE id=?",otherQueued.render.id)!.status,"queued");
  // Clean only the fixture's unrelated queue, never production work.
  run("UPDATE assembly_renders SET status='cancelled' WHERE id=?",otherQueued.render.id);
});

test("统一导出没有历史正片时一键生成；缺失素材、暂停和并发配置变化明确报错且不返回旧文件",{timeout:180_000},async()=>{
  const {exportLatestAssemblyFeature}=await import("./upscale.ts");
  const f=await fixture();assert.equal(readUpscaleState(f.id).feature,undefined);
  const first=await api.request(`/assemblies/${f.id}/upscale/feature/export`,{method:"POST"});assert.equal(first.status,200);
  const old=readUpscaleState(f.id),track={...get<{status:string}>("SELECT * FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!};
  run("UPDATE assembly_subtitle_tracks SET status='paused' WHERE id=?",f.trackId);
  const stopped=await api.request(`/assemblies/${f.id}/upscale/feature/export`,{method:"POST"});assert.equal(stopped.status,409);assert.match(await stopped.text(),/暂停/);
  assert.deepEqual(readUpscaleState(f.id),old);run("UPDATE assembly_subtitle_tracks SET status=? WHERE id=?",track.status,f.trackId);
  const start=exportLatestAssemblyFeature(f.id);
  run("UPDATE assemblies SET bgm_ducking=0,include_bgm=1,bgm_mode='custom',bgm_custom_path=NULL WHERE id=?",f.id);
  await assert.rejects(start,/配置|变化|BGM/);assert.deepEqual(readUpscaleState(f.id),old);
  const missing=await api.request(`/assemblies/${f.id}/upscale/feature/export`,{method:"POST"});assert.equal(missing.status,409);assert.match(await missing.text(),/BGM|自选/);
  assert.deepEqual(readUpscaleState(f.id),old);
});
async function tick() {
  await tickEpisodePipelines("http://fixture.invalid");
  for(let n=0;n<6000 && getPipelineExecutionSnapshot().lanes.some(l=>l.active);n++) await new Promise(r=>setTimeout(r,5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every(l=>!l.active));
}
let serial=0;
async function fixture(sample=true) {
  const n=++serial,stamp=nowIso(),video=join(dir,`body-${n}.mp4`);
  await ff(["-f","lavfi","-i","color=c=blue:s=480x640:r=24:d=3","-f","lavfi","-i","sine=frequency=440:duration=3","-c:v","libx264","-c:a","aac","-shortest",video]);
  const drama=createDrama({title:`超分测试${n}`});
  const episode=createEpisode({dramaId:drama.id,code:"E02",title:"正片"});
  run("UPDATE episodes SET ord=2 WHERE id=?",episode.id);
  const shot=createShot({episodeId:episode.id,code:"SH001",title:"正片",durationMs:3000,
    specJson:toJson({dialogue:[{speaker:"角色",line:"保留字幕",startSec:.3,endSec:2}]})});
  const job=`job_upscale_${n}`;
  run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES(?,?,'video','fixture','{}','shot',?,?,'succeeded',?)`,job,drama.id,shot.id,toJson({options:{browserModel:sample?"Seedance 2.5 (样片模式)":"Seedance 2.5",resolution:sample?"480P":"720P"}}),stamp);
  const asset=createShotAsset({dramaId:drama.id,shotId:shot.id,kind:"video",mime:"video/mp4",path:video,bytes:statSync(video).size,
    width:480,height:640,durationMs:3000,sha256:"fixture"});
  run("UPDATE assets SET job_id=? WHERE id=?",job,asset.id);selectAsset(shot.id,asset.id);
  const created=await createAssemblyFromEpisode(episode.id);assert.ok(created.ok);
  const id=created.assembly.id;
  // Test fixed timing, not production's 1.2x pacing policy.
  const edl=get<{edl_json:string}>("SELECT edl_json FROM assemblies WHERE id=?",id)!;
  const parsed=JSON.parse(edl.edl_json);parsed.clips[0].speed=1;
  run("UPDATE assemblies SET edl_json=?,include_recap=0,include_preview=0,include_bgm=0 WHERE id=?",toJson(parsed),id);
  const master=await queueAssemblyRender(id);assert.ok(master.ok);
  assert.equal((await tickAssemblyRender()).status,"succeeded");
  const sub=generateAssemblySubtitles(id);assert.ok(sub.ok);
  return {id,drama,episode,shot,masterId:master.render.id,trackId:sub.track.id,video};
}

test("480P样片按冻结生成记录分流，人工正片输出无片头尾，上传后原自动运行续接并正式交付",{timeout:180_000},async()=>{
  const f=await fixture();
  assert.equal(getAssembly(f.id)?.deliveryMode,"upscale");assert.equal(episodeUsesSampleVideo(f.episode.id),true);
  // Build real neighboring episode frames and actual packaging receipts.
  for(const code of ["E01","E03"]) {
    const ep=createEpisode({dramaId:f.drama.id,code,title:code});
    run("UPDATE episodes SET ord=? WHERE id=?",Number(code.slice(1)),ep.id);
    const sh=createShot({episodeId:ep.id,code:"SH001",title:"封面"}),path=join(dir,`${code}.png`);
    await ff(["-f","lavfi","-i",`color=c=${code==="E01"?"red":"green"}:s=480x640`,"-frames:v","1",path]);
    const a=createShotAsset({dramaId:f.drama.id,shotId:sh.id,kind:"image",mime:"image/png",path,bytes:statSync(path).size,sha256:code,width:480,height:640});selectAsset(sh.id,a.id);
  }
  for(const kind of ["recap","preview"] as const) {const queued=queueRecapRender(f.episode.id,kind,{beatMs:720,coverMs:800});assert.ok(queued.ok,JSON.stringify(queued));assert.equal((await tickRecapRender()).status,"succeeded");}
  const bgm=join(dir,"bgm.wav");await ff(["-f","lavfi","-i","sine=frequency=220:duration=5",bgm]);
  // Upload a real BGM through the ordinary supported function.
  const {uploadAssemblyBgm}=await import("./feature-bgm.ts");await uploadAssemblyBgm(f.id,new File([readFileSync(bgm)],"bgm.wav"));
  run("UPDATE assemblies SET include_recap=1,include_preview=1 WHERE id=?",f.id);
  const featureVersion=assemblySubtitleFeatureInputVersion(f.id);
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded",
    get<{error_json:string}>("SELECT error_json FROM assembly_subtitle_tracks WHERE assembly_id=?",f.id)?.error_json);
  const info=assemblyUpscaleInfo(f.id);assert.ok(info.feature);assert.equal(info.feature.width,480);
  assert.ok(Math.abs(info.feature.durationMs-3000)<100,"feature has no recap/preview duration");
  const feature=readUpscaleState(f.id).feature!;
  assert.equal(assemblyFeatureFile(f.id,feature.id),feature.path);
  assert.throws(()=>assemblyFeatureFile(f.id,feature.id,true),(error:unknown)=>(error as {code?:string}).code==="UPSCALE_FEATURE_DOWNLOAD_REQUIRED");
  assert.ok(await subtitlePixels(feature.path,1)>50,"subtitle text is actually burned into the blue body");
  assert.ok(await spectrum(feature.path,1,220)>await spectrum(f.video,1,220)*2+2,"BGM tone is mixed into the feature");
  assert.equal((await mediaInfo(feature.path)).streams.find((s:{codec_type:string})=>s.codec_type==="audio").codec_name,"flac","BGM must not purchase another lossy AAC round");
  assert.equal(getAssemblySubtitleTrack(f.id)?.outputRole,"feature");assert.equal(assemblyFormalDeliveryReady(f.id),false);
  assert.equal(listDistributionCandidates(f.drama.id).length,0);assert.equal(createDistributionTask({dramaId:f.drama.id,platform:"kuaishou",renderId:f.masterId}).ok,false);
  // Packaging edits cannot invalidate an external upscale or force another burn.
  run("UPDATE assemblies SET include_preview=0 WHERE id=?",f.id);assert.equal(assemblySubtitleFeatureInputVersion(f.id),featureVersion);
  run("UPDATE assemblies SET include_preview=1 WHERE id=?",f.id);
  startEpisodePipeline(f.episode.id,{executionMode:"end-to-end",autoReviewEnabled:false,includeBgm:true});
  const parent=get<{run_id:string;state_json:string}>("SELECT run_id,state_json FROM episode_pipelines WHERE episode_id=?",f.episode.id)!;
  const state={...JSON.parse(parent.state_json),assemblyId:f.id,masterRenderId:f.masterId,subtitleTrackId:f.trackId,
    renderAttempts:{"render-subtitles":2}};
  run("UPDATE episode_pipelines SET status='running',stage='render-subtitles',state_json=? WHERE episode_id=?",toJson(state),f.episode.id);
  await tick();assert.equal(getEpisodePipeline(f.episode.id,true)?.status,"waiting-upload");
  assert.equal(getEpisodePipeline(f.episode.id,true)?.finalComplete,false);
  const returned=join(dir,"returned.mp4");await ff(["-i",feature.path,"-vf","scale=720:960","-an","-c:v","libx264",returned]);
  const file=new File([readFileSync(returned)],"returned.mp4");
  const form=new FormData();form.append("file",file);form.append("featureId",feature.id);
  const response=await api.request(`/assemblies/${f.id}/upscale/upload`,{method:"POST",body:form});assert.equal(response.status,201);
  const receipt=await response.json() as {resumed:boolean};assert.equal(receipt.resumed,true);
  const resumed=get<{run_id:string;state_json:string}>("SELECT run_id,state_json FROM episode_pipelines WHERE episode_id=?",f.episode.id)!;
  assert.equal(resumed.run_id,parent.run_id);assert.deepEqual(JSON.parse(resumed.state_json).renderAttempts,state.renderAttempts);
  await tick();assert.equal(getAssemblySubtitleTrack(f.id)?.status,"queued");
  assert.equal((await tickAssemblySubtitleRender()).status,"succeeded",
    get<{error_json:string}>("SELECT error_json FROM assembly_subtitle_tracks WHERE assembly_id=?",f.id)?.error_json);
  await tick();await tick();assert.equal(getEpisodePipeline(f.episode.id,true)?.status,"completed");
  assert.equal(getEpisodePipeline(f.episode.id,true)?.finalComplete,true);assert.equal(assemblyFormalDeliveryReady(f.id),true);
  const final=get<{output_path:string}>("SELECT output_path FROM assembly_subtitle_tracks WHERE assembly_id=?",f.id)!;
  const media=await probe(final.output_path);assert.equal(media.streams.find((s:{codec_type:string})=>s.codec_type==="video").width,720);
  assert.ok(media.streams.some((s:{codec_type:string})=>s.codec_type==="audio"),"silent upscale uses original feature dialogue/BGM");
  const packagingMs=listRecapSegments(f.episode.id).reduce((s,r)=>s+r.durationMs,0);
  assert.ok(Math.abs(Number(media.format.duration)*1000-feature.durationMs-packagingMs)<200);
  const lead=listRecapSegments(f.episode.id).find(r=>r.kind==="recap")!.durationMs/1000;
  assert.ok(await subtitlePixels(final.output_path,lead+1)>50,"final body retains the already-burned subtitles");
  assert.ok(await spectrum(final.output_path,lead+1,220)>2,"final retains original BGM");
  assert.ok(await spectrum(final.output_path,lead+1,440)>100,"final retains original dialogue audio");
  assert.equal(readUpscaleState(f.id).feature?.id,feature.id);assert.equal(listDistributionCandidates(f.drama.id).length,1);
  const version=get<{source_input_version:string}>("SELECT source_input_version FROM assembly_subtitle_tracks WHERE assembly_id=?",f.id)!.source_input_version;
  await uploadAssemblyUpscale(f.id,feature.id,file);assert.equal(getAssemblySubtitleTrack(f.id)?.renderStale,false);
  assert.equal(get<{source_input_version:string}>("SELECT source_input_version FROM assembly_subtitle_tracks WHERE assembly_id=?",f.id)!.source_input_version,version);
  const current=getAssemblySubtitleTrack(f.id)!;
  assert.ok(saveAssemblySubtitles(f.id,{cues:current.cues.map(c=>({...c,text:c.text+"改"}))}).ok);
  assert.equal(assemblyUpscaleInfo(f.id).featureStale,false);assert.equal(assemblyFormalDeliveryReady(f.id),false);
  assert.equal(assemblySubtitleRenderInputVersion(f.id),version,"subtitle edits cannot reinterpret the returned body");
  await uploadAssemblyUpscale(f.id,feature.id,file);
});

async function mediaInfo(path:string) {
  return JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,["-v","error","-show_streams","-of","json",path],{timeoutMs:30_000})).stdout);
}
async function packetTimestamps(path:string,stream="v:0") {
  const info=JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,["-v","error","-select_streams",stream,
    "-show_packets","-show_entries","packet=pts,dts","-of","json",path],{timeoutMs:30_000})).stdout);
  return info.packets.map((p:{pts:number;dts:number})=>[p.pts,p.dts]);
}
async function packetHashes(path:string,stream="v:0") {
  return JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,["-v","error","-select_streams",stream,
    "-show_packets","-show_data_hash","sha256","-show_entries","packet=data_hash","-of","json",path],{timeoutMs:30_000})).stdout).packets.map((p:{data_hash:string})=>p.data_hash);
}
async function decodedFrames(path:string,pixelFormat="yuv420p",filter?:string) {
  const r=await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-i",path,"-map","0:v:0",...(filter?["-vf",filter]:[]),"-pix_fmt",pixelFormat,"-fps_mode","passthrough","-f","framemd5","-"],{timeoutMs:30_000});
  return r.stdout.split(/\r?\n/).filter(x=>x&&!x.startsWith("#")).map(x=>x.split(",").at(-1)!.trim());
}
async function presentationTimes(path:string) {
  const info=JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,["-v","error","-select_streams","v:0",
    "-show_packets","-show_entries","packet=pts_time","-of","json",path],{timeoutMs:30_000})).stdout);
  return info.packets.map((p:{pts_time:string})=>Number(p.pts_time)).sort((a:number,b:number)=>a-b) as number[];
}
async function codedPictureHashes(path:string,codec="h264") {
  const r=await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-i",path,"-map","0:v:0","-c:v","copy",
    "-bsf:v",codec==="hevc"?"hevc_mp4toannexb,filter_units=pass_types=0-31":"h264_mp4toannexb,filter_units=pass_types=1-5",
    "-f","framehash","-"],{timeoutMs:30_000});
  return r.stdout.split(/\r?\n/).filter(x=>x&&!x.startsWith("#")).map(x=>x.split(",").at(-1)!.trim());
}
async function packagingFrameSsim(output:string,source:string,bodyFrames:number,width:number,height:number) {
  // Compare frame ordinals: different container time bases can round equal display times apart.
  const result=await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-i",output,"-i",source,
    "-filter_complex_threads","1","-filter_complex",
    `[0:v:0]trim=start_frame=${bodyFrames},settb=1/1000,setpts=N,format=yuv420p[actual];`+
    `[1:v:0]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,settb=1/1000,setpts=N[expected];`+
    "[actual][expected]ssim=stats_file=-:shortest=1[checked]","-map","[checked]","-an","-fps_mode","passthrough","-f","null",
    process.platform==="win32"?"NUL":"/dev/null"],{timeoutMs:30_000});
  return result.stdout.split(/\r?\n/).flatMap(line=>{const match=/\bAll:([\d.]+)/.exec(line);return match?[Number(match[1])]:[];});
}
async function highProfilePackagingFixture(name:string) {
  const body=join(dir,`${name}-body.mp4`),preview=join(dir,`${name}-preview.mp4`),output=join(dir,`${name}-final.mp4`);
  await ff(["-f","lavfi","-i","testsrc2=s=720x960:r=60:d=1","-f","lavfi","-i","sine=frequency=440:sample_rate=48000:duration=1",
    "-vf","select='eq(mod(n,5),0)+eq(mod(n,5),2)'","-fps_mode","vfr","-c:v","libx264","-profile:v","high","-level:v","3.2",
    "-crf","22","-pix_fmt","yuv420p","-video_track_timescale","1000000","-c:a","aac","-t","1",body]);
  await ff(["-f","lavfi","-i","testsrc2=s=480x640:r=24:d=0.625","-f","lavfi","-i","sine=frequency=220:sample_rate=48000:duration=0.625",
    "-c:v","libx264","-qp","0","-c:a","aac","-t","0.625",preview]);
  await renderUpscaledFinal({uploadPath:body,featureAudioPath:body,lead:null,tail:{path:preview,durationMs:625},outputPath:output});
  return {body,preview,output};
}

test("720P正式总装：兼容片头/正片/片尾的视频与原配音编码包直接复制",{timeout:180_000},async()=>{
  const body=join(dir,"copy-720.mp4"),out=join(dir,"copy-720-final.mp4");
  await ff(["-f","lavfi","-i","testsrc2=s=720x960:r=24:d=1","-f","lavfi","-i","sine=frequency=440:sample_rate=48000:duration=1",
    "-c:v","libx264","-c:a","aac","-t","1",body]);
  const result=await renderUpscaledFinal({uploadPath:body,featureAudioPath:body,
    lead:{path:body,durationMs:1000},tail:{path:body,durationMs:1000},outputPath:out});
  assert.equal(result.videoCopied,true);assert.equal(result.audioCopied,true);assert.equal(result.width,720);assert.equal(result.height,960);
  const video=await packetHashes(body),audio=await packetHashes(body,"a:0");
  assert.deepEqual(await packetHashes(out),[...video,...video,...video]);
  assert.deepEqual(await packetHashes(out,"a:0"),[...audio,...audio,...audio]);
  assert.deepEqual(await decodedFrames(out),[...await decodedFrames(body),...await decodedFrames(body),...await decodedFrames(body)]);
});

test("720P正式总装：更大片头和不同编码头只处理片头，VFR回传画面与声音码流不变",{timeout:180_000},async()=>{
  const body=join(dir,"vfr-return.mp4"),feature=join(dir,"vfr-feature.mp4"),lead=join(dir,"large-lead.mp4"),out=join(dir,"vfr-final.mp4");
  await ff(["-f","lavfi","-i","testsrc2=s=720x960:r=60:d=1.5","-f","lavfi","-i","sine=frequency=880:sample_rate=48000:duration=1.5",
    "-vf","select='not(eq(mod(n,7),0))'","-fps_mode","vfr","-c:v","libx264","-c:a","aac","-t","1.5",body]);
  await ff(["-i",body,"-f","lavfi","-i","sine=frequency=220:sample_rate=48000:duration=1.5","-map","0:v","-map","1:a",
    "-c:v","copy","-c:a","flac","-sample_fmt","s32","-strict","-2","-t","1.5",feature]);
  await ff(["-f","lavfi","-i","color=c=red:s=1440x1920:r=24:d=1","-f","lavfi","-i","sine=frequency=440:sample_rate=44100:duration=1",
    "-c:v","libx264","-c:a","aac","-t","1",lead]);
  const result=await renderUpscaledFinal({uploadPath:body,featureAudioPath:feature,lead:{path:lead,durationMs:1000},tail:null,outputPath:out});
  assert.equal(result.videoCopied,true);assert.equal(result.audioCopied,true);
  const metadata=await mediaInfo(out);assert.equal(metadata.streams[0].width,720);assert.equal(metadata.streams[0].height,960);
  assert.equal(metadata.streams.find((s:{codec_type:string})=>s.codec_type==="audio").codec_name,"aac");
  const original=await decodedFrames(body),actual=await decodedFrames(out);
  assert.deepEqual(actual.slice(-original.length),original,"every returned frame must survive without pixel changes");
  const coded=await codedPictureHashes(body);
  assert.deepEqual((await codedPictureHashes(out)).slice(-coded.length),coded,"decoded equality alone is insufficient: compressed picture data must be copied");
  const audio=await packetHashes(body,"a:0");
  assert.deepEqual((await packetHashes(out,"a:0")).slice(-audio.length),audio);
  const before=await presentationTimes(body),after=(await presentationTimes(out)).slice(-original.length);
  assert.equal(after.length,before.length);
  for(let i=1;i<before.length;i++)assert.ok(Math.abs((after[i]-after[i-1])-(before[i]-before[i-1]))<0.0001,
    `returned frame ${i} must retain its variable presentation interval`);
  assert.ok(await spectrum(out,1.1,880)>await spectrum(out,1.1,220)*5,"returned soundtrack is authoritative when present");
});

test("E01式720x968非标准时间基准：480P预告高保真适配，正片编码包与时钟不动",{timeout:180_000},async()=>{
  const body=join(dir,"e01-rational-clock.mp4"),preview=join(dir,"e01-small-preview.mp4"),out=join(dir,"e01-hard-final.mp4");
  await ff(["-f","lavfi","-i","testsrc2=s=720x968:r=903623/33093:d=2","-f","lavfi","-i","sine=frequency=440:sample_rate=48000:duration=2",
    "-c:v","libx264","-crf","22","-video_track_timescale","903623","-c:a","aac","-t","2",body]);
  await ff(["-f","lavfi","-i","testsrc2=s=480x644:r=24:d=1","-f","lavfi","-i","sine=frequency=220:sample_rate=48000:duration=1",
    "-c:v","libx264","-qp","0","-c:a","flac","-sample_fmt","s32","-strict","-2","-t","1",preview]);
  const result=await renderUpscaledFinal({uploadPath:body,featureAudioPath:"no-need-to-open-original.mp4",lead:null,tail:{path:preview,durationMs:1000},outputPath:out});
  assert.equal(result.videoCopied,true);assert.equal(result.audioCopied,true);
  const info=await mediaInfo(out);assert.equal(info.streams[0].width,720);assert.equal(info.streams[0].height,968);
  const coded=await codedPictureHashes(body);assert.deepEqual((await codedPictureHashes(out)).slice(0,coded.length),coded);
  const bodyFrames=await decodedFrames(body),previewFrames=await decodedFrames(preview),actualFrames=await decodedFrames(out);
  assert.deepEqual(actualFrames.slice(0,bodyFrames.length),bodyFrames,"every returned body pixel remains unchanged");
  assert.equal(actualFrames.length,bodyFrames.length+previewFrames.length,"every preview frame, including the last, must decode");
  const scores=await packagingFrameSsim(out,preview,bodyFrames.length,720,968);
  assert.equal(scores.length,previewFrames.length,"quality is checked across every preview frame");
  assert.ok(scores.every(score=>score>=.999),`preview adaptation stays high fidelity: minimum SSIM ${Math.min(...scores)}`);
  const audio=await packetHashes(body,"a:0");assert.deepEqual((await packetHashes(out,"a:0")).slice(0,audio.length),audio);
  for(const stream of ["v:0","a:0"]) {
    const original=await packetTimestamps(body,stream);
    assert.deepEqual((await packetTimestamps(out,stream)).slice(0,original.length),original,
      "preserve the feature clock and AAC preroll; copying payload alone must not delay audio");
  }
  const times=await presentationTimes(body),actual=await presentationTimes(out);
  for(let i=0;i<times.length;i++)assert.ok(Math.abs(actual[i]-times[i])<0.000003,"body timing keeps its original clock");
  const rawPreviewBytes=previewFrames.length*720*968*3/2;
  assert.ok(statSync(out).size<statSync(body).size+rawPreviewBytes/2,"packaging remains compressed; exact picture hashes above protect the body from re-encoding");
});

test("E15式High 720x960 VFR回传追加High444预告：主体码流与时钟不变且尾片逐帧高保真",{timeout:180_000},async()=>{
  const {body,preview,output}=await highProfilePackagingFixture("high-vfr-packaging");
  const inputInfo=await mediaInfo(body),previewInfo=await mediaInfo(preview);
  assert.equal(inputInfo.streams[0].profile,"High");assert.equal(inputInfo.streams[0].level,32);
  assert.equal(previewInfo.streams[0].profile,"High 4:4:4 Predictive");
  const bodyFrames=await decodedFrames(body),previewFrames=await decodedFrames(preview),actualFrames=await decodedFrames(output);
  assert.equal(actualFrames.length,bodyFrames.length+previewFrames.length);
  assert.deepEqual(actualFrames.slice(0,bodyFrames.length),bodyFrames);
  const pictures=await codedPictureHashes(body);assert.deepEqual((await codedPictureHashes(output)).slice(0,pictures.length),pictures);
  assert.deepEqual((await packetTimestamps(output)).slice(0,bodyFrames.length),await packetTimestamps(body),"body PTS and DTS retain the returned VFR clock");
  const audio=await packetHashes(body,"a:0");assert.deepEqual((await packetHashes(output,"a:0")).slice(0,audio.length),audio);
  const scores=await packagingFrameSsim(output,preview,bodyFrames.length,720,960);
  assert.equal(scores.length,previewFrames.length);
  assert.ok(scores.every(score=>score>=.999),`all preview frames including the final frame remain high fidelity: ${Math.min(...scores)}`);
});

// Hardware availability is explicit: ordinary CI runs the portable media checks above.
if(process.env.KERNEL_TEST_HARDWARE_DECODE==="1")test("Windows D3D11：High正片与追加预告连续硬解至最后一帧",{timeout:180_000},async()=>{
  assert.equal(process.platform,"win32","the opt-in regression requires Windows D3D11");
  const {body,preview,output}=await highProfilePackagingFixture("d3d11-packaging");
  const expected=(await decodedFrames(body)).length+(await decodedFrames(preview)).length;
  const result=await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-hwaccel","d3d11va","-hwaccel_output_format","d3d11",
    "-i",output,"-map","0:v:0","-an","-fps_mode","passthrough","-progress","pipe:1","-nostats","-f","null","NUL"],{timeoutMs:60_000});
  const counts=[...result.stdout.matchAll(/^frame=(\d+)\s*$/gm)].map(match=>Number(match[1]));
  assert.ok(counts.length>0,"the real hardware decoder must report completed frames");
  assert.equal(counts.at(-1),expected,"D3D11 must decode the entire preview, rather than freezing at the body boundary");
  assert.doesNotMatch(result.stderr,/Failed setup|Error reinitializing|Error while decoding|hwaccel initialisation/i);
});

test("没有包装时原超分视频/音频编码包原样复制，不读取或替换其已有声音",{timeout:180_000},async()=>{
  const body=join(dir,"unwrapped-return.mp4"),out=join(dir,"unwrapped-final.mp4");
  await ff(["-f","lavfi","-i","testsrc2=s=96x128:r=24:d=1","-f","lavfi","-i","sine=frequency=440:sample_rate=48000:duration=1",
    "-c:v","libx264","-c:a","aac","-t","1",body]);
  const result=await renderUpscaledFinal({uploadPath:body,featureAudioPath:"absent-original.mp4",lead:null,tail:null,outputPath:out});
  assert.equal(result.videoCopied,true);assert.equal(result.audioCopied,true);
  assert.deepEqual(await packetHashes(out),await packetHashes(body));
  assert.deepEqual(await packetHashes(out,"a:0"),await packetHashes(body,"a:0"));
});

test("HEVC十位回传只复制正片，H264预告单独适配且接缝可完整解码",{timeout:180_000},async()=>{
  const body=join(dir,"hevc-return.mp4"),preview=join(dir,"hevc-preview.mp4"),out=join(dir,"hevc-final.mp4");
  await ff(["-f","lavfi","-i","testsrc2=s=96x128:r=12:d=1","-f","lavfi","-i","sine=frequency=440:sample_rate=48000:duration=1",
    "-c:v","libx265","-x265-params","pools=1:frame-threads=1","-pix_fmt","yuv420p10le","-c:a","aac","-t","1",body]);
  await ff(["-f","lavfi","-i","color=c=red:s=192x256:r=24:d=1","-f","lavfi","-i","sine=frequency=220:sample_rate=48000:duration=1",
    "-c:v","libx264","-c:a","aac","-t","1",preview]);
  const result=await renderUpscaledFinal({uploadPath:body,featureAudioPath:body,lead:{path:preview,durationMs:1000},tail:{path:preview,durationMs:1000},outputPath:out});
  assert.equal(result.videoCopied,true);
  const original=await decodedFrames(body,"yuv420p10le");assert.deepEqual((await decodedFrames(out,"yuv420p10le")).slice(24,24+original.length),original);
  const coded=await codedPictureHashes(body,"hevc");assert.deepEqual((await codedPictureHashes(out,"hevc")).slice(24,24+coded.length),coded);
  const info=await mediaInfo(out);assert.equal(info.streams[0].codec_name,"hevc");assert.equal(info.streams[0].pix_fmt,"yuv420p10le");
});

test("只烧字幕不混音：原音轨直接复制，已签发超分正片版本不因最终包装策略改变",{timeout:180_000},async()=>{
  const f=await fixture(false),master=get<{output_path:string}>("SELECT output_path FROM assembly_renders WHERE id=?",f.masterId)!.output_path;
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const output=get<{output_path:string}>("SELECT output_path FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!.output_path;
  assert.deepEqual(await packetHashes(output,"a:0"),await packetHashes(master,"a:0"));
  const u=await fixture();assert.ok(queueAssemblySubtitleRender(u.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const before=readUpscaleState(u.id).feature!;
  assert.equal(before.inputVersion,assemblySubtitleFeatureInputVersion(u.id));
  assert.equal(assemblyFeatureFile(u.id,before.id),before.path);
});

test("非样片保留一站到底；仅改当前模型设置不改变已生成视频的通道",async()=>{
  const f=await fixture(false);assert.equal(getAssembly(f.id)?.deliveryMode,"direct");
  updateDrama(f.drama.id,{enginePreferences:{jimengVideoModel:"Seedance 2.5 (样片模式)"}});
  assert.equal(episodeUsesSampleVideo(f.episode.id),false);assert.equal(getAssembly(f.id)?.deliveryMode,"direct");
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  assert.equal(getAssemblySubtitleTrack(f.id)?.outputRole,"final");
  assert.equal(assemblyUpscaleInfo(f.id).feature,null);
});

test("回传保留基本媒体检查和原记录归属；无声文件须有对应音轨，暂停取消不会被回传自动启动",async()=>{
  const f=await fixture();assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const feature=readUpscaleState(f.id).feature!;
  await assert.rejects(uploadAssemblyUpscale(f.id,feature.id,new File([readFileSync(feature.path)],"480.mp4")),/720/);
  const audioOnly=join(dir,"audio-only.mp4");await ff(["-f","lavfi","-i","sine=frequency=440:duration=3","-c:a","aac",audioOnly]);
  await assert.rejects(uploadAssemblyUpscale(f.id,feature.id,new File([readFileSync(audioOnly)],"audio-only.mp4")),/720/);
  const wrong=join(dir,"wrong.mp4");await ff(["-f","lavfi","-i","color=c=red:s=960x720:r=24:d=3","-c:v","libx264",wrong]);
  await uploadAssemblyUpscale(f.id,feature.id,new File([readFileSync(wrong)],"wrong.mp4"));
  await ff(["-f","lavfi","-i","color=c=red:s=720x960:r=24:d=5","-c:v","libx264",wrong]);
  await assert.rejects(uploadAssemblyUpscale(f.id,feature.id,new File([readFileSync(wrong)],"wrong.mp4")),/音轨/);
  await assert.rejects(uploadAssemblyUpscale(f.id,"old",new File([readFileSync(wrong)],"wrong.mp4")),/记录/);
  startEpisodePipeline(f.episode.id,{executionMode:"end-to-end",autoReviewEnabled:false});
  await ff(["-i",feature.path,"-vf","scale=720:960","-an","-c:v","libx264",wrong]);
  const state=toJson({assemblyId:f.id,masterRenderId:f.masterId,subtitleTrackId:f.trackId,upscaleWait:{featureId:feature.id,runId:"old"}});
  for(const status of ["paused","cancelled"]) {
    run("UPDATE episode_pipelines SET status=?,stage='await-upscale',state_json=? WHERE episode_id=?",status,state,f.episode.id);
    const before=get("SELECT * FROM episode_pipelines WHERE episode_id=?",f.episode.id);
    const form=new FormData();form.append("file",new File([readFileSync(wrong)],"return.mp4"));form.append("featureId",feature.id);
    const response=await api.request(`/assemblies/${f.id}/upscale/upload`,{method:"POST",body:form});assert.equal(response.status,201);
    assert.equal(getAssemblySubtitleTrack(f.id)?.status,"succeeded","upload must not create a manual final job under a paused/cancelled original owner");
    assert.equal(resumeAwaitingAssemblyUpscale(f.id),false);
    assert.deepEqual(get("SELECT * FROM episode_pipelines WHERE episode_id=?",f.episode.id),before);
  }
});

test("明确上传并总装可独立包装：旧暂停取消运行不复活、不重生成、重复回传不重复排队",{timeout:180_000},async()=>{
  for(const status of ["paused","cancelled"]) {
    const f=await fixture();assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
    const feature=readUpscaleState(f.id).feature!,returned=join(dir,`manual-final-${status}.mp4`);
    await ff(["-i",feature.path,"-vf","scale=720:960","-c:v","libx264","-c:a","copy",returned]);
    const bodyPictures=await codedPictureHashes(returned),audioPackets=await packetHashes(returned,"a:0");
    startEpisodePipeline(f.episode.id,{executionMode:"end-to-end",autoReviewEnabled:false});
    run("UPDATE episode_pipelines SET status=?,stage='director-review',state_json=? WHERE episode_id=?",status,
      toJson({assemblyId:f.id,renderAttempts:{"render-subtitles":2}}),f.episode.id);
    const parent=get("SELECT * FROM episode_pipelines WHERE episode_id=?",f.episode.id);
    const jobs=get("SELECT COUNT(*) AS n FROM jobs"),masters=get("SELECT COUNT(*) AS n FROM assembly_renders");
    const upload=async()=>{
      const form=new FormData();form.append("file",new File([readFileSync(returned)],"return.mp4"));form.append("featureId",feature.id);form.append("assembleFinal","true");
      const response=await api.request(`/assemblies/${f.id}/upscale/upload`,{method:"POST",body:form});
      return {response,value:await response.json() as {queued:boolean;resumed:boolean;independentFinal:boolean;message:string}};
    };
    const queued=await upload();assert.equal(queued.response.status,201);assert.equal(queued.value.queued,true);
    assert.equal(queued.value.resumed,false);assert.equal(queued.value.independentFinal,true);
    const task=get<{status:string;business_owner_json:string|null;source_input_version:string;updated_at:string}>(
      "SELECT status,business_owner_json,source_input_version,updated_at FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!;
    assert.equal(task.status,"queued");assert.equal(task.business_owner_json,null,"manual packaging is independent of the stopped run");
    assert.equal(task.source_input_version,assemblySubtitleRenderInputVersion(f.id));
    assert.equal((await upload()).response.status,409,"an in-flight final rejects replacement uploads");
    assert.deepEqual(get("SELECT status,business_owner_json,source_input_version,updated_at FROM assembly_subtitle_tracks WHERE id=?",f.trackId),task);
    assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");assert.equal(assemblyFormalDeliveryReady(f.id),true);
    const output=get<{output_path:string}>("SELECT output_path FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!.output_path;
    assert.deepEqual(await codedPictureHashes(output),bodyPictures);assert.deepEqual(await packetHashes(output,"a:0"),audioPackets);
    const finished=get("SELECT * FROM assembly_subtitle_tracks WHERE id=?",f.trackId),receipt=readUpscaleState(f.id).upload;
    const repeat=await upload();assert.equal(repeat.response.status,201);assert.equal(repeat.value.queued,false);
    assert.match(repeat.value.message,/已完成/);assert.deepEqual(readUpscaleState(f.id).upload,receipt);
    assert.deepEqual(get("SELECT * FROM assembly_subtitle_tracks WHERE id=?",f.trackId),finished);
    assert.deepEqual(get("SELECT * FROM episode_pipelines WHERE episode_id=?",f.episode.id),parent);
    assert.deepEqual(get("SELECT COUNT(*) AS n FROM jobs"),jobs);assert.deepEqual(get("SELECT COUNT(*) AS n FROM assembly_renders"),masters);
  }
});

test("明确上传并总装仍等待活跃原运行，不抢占待人工判断节点",async()=>{
  const f=await fixture();assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const feature=readUpscaleState(f.id).feature!,returned=join(dir,"active-owner-return.mp4");
  await ff(["-i",feature.path,"-vf","scale=720:960","-c:v","libx264","-c:a","copy",returned]);
  startEpisodePipeline(f.episode.id,{executionMode:"end-to-end",autoReviewEnabled:false});
  for(const status of ["running","attention"]) {
    run("UPDATE episode_pipelines SET status=?,stage='director-review',state_json=? WHERE episode_id=?",status,toJson({assemblyId:f.id}),f.episode.id);
    const parent=get("SELECT * FROM episode_pipelines WHERE episode_id=?",f.episode.id);
    const form=new FormData();form.append("file",new File([readFileSync(returned)],"return.mp4"));form.append("featureId",feature.id);form.append("assembleFinal","true");
    const response=await api.request(`/assemblies/${f.id}/upscale/upload`,{method:"POST",body:form});assert.equal(response.status,201);
    const value=await response.json() as {queued:boolean;resumed:boolean;independentFinal:boolean};
    assert.equal(value.queued,false);assert.equal(value.resumed,false);assert.equal(value.independentFinal,false);
    assert.equal(getAssemblySubtitleTrack(f.id)?.status,"succeeded");assert.deepEqual(get("SELECT * FROM episode_pipelines WHERE episode_id=?",f.episode.id),parent);
  }
});

test("等待回传期间人工改字幕重新输出正片，新版超分仍接回原运行而不清重试次数",async()=>{
  const f=await fixture();assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  startEpisodePipeline(f.episode.id,{executionMode:"end-to-end",autoReviewEnabled:false});
  const parent=get<{run_id:string;state_json:string}>("SELECT run_id,state_json FROM episode_pipelines WHERE episode_id=?",f.episode.id)!;
  run("UPDATE episode_pipelines SET stage='render-subtitles',status='running',state_json=? WHERE episode_id=?",
    toJson({...JSON.parse(parent.state_json),assemblyId:f.id,masterRenderId:f.masterId,subtitleTrackId:f.trackId,renderAttempts:{"render-subtitles":2}}),f.episode.id);
  await tick();assert.equal(getEpisodePipeline(f.episode.id,true)?.status,"waiting-upload");
  const old=readUpscaleState(f.id).feature!;
  assert.ok(saveAssemblySubtitles(f.id,{cues:getAssemblySubtitleTrack(f.id)!.cues.map(c=>({...c,text:"人工修改"}))}).ok);
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const feature=readUpscaleState(f.id).feature!;assert.notEqual(feature.id,old.id);
  const returned=join(dir,"edited-return.mp4");await ff(["-i",feature.path,"-vf","scale=720:960","-an","-c:v","libx264",returned]);
  await uploadAssemblyUpscale(f.id,feature.id,new File([readFileSync(returned)],"edited-return.mp4"));
  assert.equal(resumeAwaitingAssemblyUpscale(f.id),true);
  const resumed=get<{run_id:string;state_json:string}>("SELECT run_id,state_json FROM episode_pipelines WHERE episode_id=?",f.episode.id)!;
  assert.equal(resumed.run_id,parent.run_id);assert.equal(JSON.parse(resumed.state_json).renderAttempts["render-subtitles"],2);
  // Finish the queued final so this fixture leaves no active owner behind.
  await tick();assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");await tick();await tick();
  assert.equal(getEpisodePipeline(f.episode.id,true)?.finalComplete,true);
});

test("回传最终总装与上游版本解耦：不重烧字幕、不重做母版，只追加预告且正片编码包不变",{timeout:180_000},async()=>{
  const f=await fixture();assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const feature=readUpscaleState(f.id).feature!,originalHash=createHash("sha256").update(readFileSync(feature.path)).digest("hex");
  const next=createEpisode({dramaId:f.drama.id,code:"E03",title:"下集"});run("UPDATE episodes SET ord=3 WHERE id=?",next.id);
  const shot=createShot({episodeId:next.id,code:"SH001",title:"预告"}),image=join(dir,"frozen-next.png");
  await ff(["-f","lavfi","-i","color=c=green:s=480x640","-frames:v","1",image]);
  const asset=createShotAsset({dramaId:f.drama.id,shotId:shot.id,kind:"image",mime:"image/png",path:image,bytes:statSync(image).size,sha256:"frozen-next",width:480,height:640});selectAsset(shot.id,asset.id);
  assert.ok(queueRecapRender(f.episode.id,"preview",{beatMs:720,coverMs:800}).ok);assert.equal((await tickRecapRender()).status,"succeeded");
  run("UPDATE assemblies SET include_preview=1 WHERE id=?",f.id);
  const returned=join(dir,"frozen-body.mp4");await ff(["-i",feature.path,"-vf","scale=720:960","-c:v","libx264","-c:a","aac",returned]);
  const bodyPackets=await codedPictureHashes(returned),bodyFrames=await decodedFrames(returned),audioPackets=await packetHashes(returned,"a:0");
  startEpisodePipeline(f.episode.id,{executionMode:"end-to-end",autoReviewEnabled:false});
  const parent=get<{id:string;run_id:string;state_json:string}>("SELECT id,run_id,state_json FROM episode_pipelines WHERE episode_id=?",f.episode.id)!;
  run("UPDATE episode_pipelines SET status='waiting-upload',stage='await-upscale',state_json=? WHERE id=?",toJson({...JSON.parse(parent.state_json),
    assemblyId:f.id,masterRenderId:f.masterId,subtitleTrackId:f.trackId,upscaleWait:{featureId:feature.id,runId:parent.run_id},
    renderAttempts:{"render-subtitles":2}}),parent.id);
  // Reproduce the failed gate: upstream inputs have changed while the downloaded file has not.
  run("UPDATE assemblies SET edl_json=?,canvas_width=480,canvas_height=854,fps=30,include_bgm=0 WHERE id=?",toJson({version:1,clips:[]}),f.id);
  assert.notEqual(assemblySubtitleFeatureInputVersion(f.id),feature.inputVersion);
  // A new download must export current edits; an already downloaded body may
  // still return from upscaling and finish packaging against its frozen receipt.
  assert.throws(()=>assemblyFeatureFile(f.id,feature.id),(error:unknown)=>(error as {code?:string}).code==="UPSCALE_FEATURE_CONFIG_STALE");
  assert.equal(assemblyUpscaleInfo(f.id).featureConfigStale,true);assert.equal(assemblyUpscaleInfo(f.id).featureStale,false);
  const form=new FormData();form.append("featureId",feature.id);form.append("file",new File([readFileSync(returned)],"frozen-body.mp4"));
  const response=await api.request(`/assemblies/${f.id}/upscale/upload`,{method:"POST",body:form});assert.equal(response.status,201);assert.equal((await response.json() as {resumed:boolean}).resumed,true);
  const version=assemblySubtitleRenderInputVersion(f.id);
  // The body owns its subtitles/audio. Missing obsolete masters, changed cues and BGM settings cannot touch it.
  run("UPDATE assembly_renders SET output_path=NULL WHERE id=?",f.masterId);
  run("UPDATE assembly_subtitle_tracks SET cues_json='[]',style_json='{}',source_render_id=NULL WHERE id=?",f.trackId);
  run("UPDATE assemblies SET include_bgm=1,bgm_custom_path='/missing-bgm.wav',bgm_mode='custom',bgm_volume_db=-3,bgm_ducking=0 WHERE id=?",f.id);
  assert.equal(assemblySubtitleRenderInputVersion(f.id),version);assert.equal(getAssemblySubtitleTrack(f.id)?.stale,false);
  await tick();assert.equal(getAssemblySubtitleTrack(f.id)?.status,"queued");
  run("UPDATE assemblies SET fps=60,canvas_width=834,canvas_height=1112 WHERE id=?",f.id);
  assert.equal((await tickAssemblySubtitleRender()).status,"succeeded",
    get<{error_json:string}>("SELECT error_json FROM assembly_subtitle_tracks WHERE id=?",f.trackId)?.error_json);
  await tick();await tick();assert.equal(getEpisodePipeline(f.episode.id,true)?.finalComplete,true);assert.equal(assemblyFormalDeliveryReady(f.id),true);
  assert.equal(get<{run_id:string}>("SELECT run_id FROM episode_pipelines WHERE id=?",parent.id)?.run_id,parent.run_id);
  const output=get<{output_path:string}>("SELECT output_path FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!.output_path;
  const metadata=await mediaInfo(output);assert.equal(metadata.streams[0].width,720);assert.equal(metadata.streams[0].height,960);
  assert.deepEqual((await codedPictureHashes(output)).slice(0,bodyPackets.length),bodyPackets);
  assert.deepEqual((await decodedFrames(output)).slice(0,bodyFrames.length),bodyFrames);
  assert.deepEqual((await packetHashes(output,"a:0")).slice(0,audioPackets.length),audioPackets);
  assert.equal(createHash("sha256").update(readFileSync(feature.path)).digest("hex"),originalHash);
  assert.equal(get<{output_path:string|null}>("SELECT output_path FROM assembly_renders WHERE id=?",f.masterId)?.output_path,null,"no replacement master was rendered");
  run("UPDATE assemblies SET include_preview=0 WHERE id=?",f.id);
  assert.notEqual(assemblySubtitleRenderInputVersion(f.id),version);assert.equal(getAssemblySubtitleTrack(f.id)?.renderStale,true,"actual packaging changes still invalidate the export");
});

test("真实v3当前及legacy回执继续交付，包装输入变化仍失效且显式重封装签发v4",{timeout:180_000},async()=>{
  const f=await fixture();assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const feature=readUpscaleState(f.id).feature!,returned=join(dir,"legacy-final.mp4");
  await ff(["-i",feature.path,"-vf","scale=720:960","-c:v","libx264","-c:a","aac",returned]);
  await uploadAssemblyUpscale(f.id,feature.id,new File([readFileSync(returned)],"legacy-final.mp4"));
  assert.ok(queueAssemblySubtitleRender(f.id).ok);assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const {resolveMergeInputs}=await import("./recap.ts"),{mediaInputFileVersion}=await import("./render-input-version.ts");
  const {withAssemblyStatusReads}=await import("./status-read-context.ts");
  const upload=readUpscaleState(f.id).upload!,merge=resolveMergeInputs(f.id,f.episode.id,2,"packaging");
  const files=[mediaInputFileVersion(merge.lead?.path),mediaInputFileVersion(merge.tail?.path)];
  assert.equal(upload.hasAudio,true);
  const v3Current=createHash("sha256").update(toJson({phase:"upscaled-final",policy:"returned-feature-bitstream-copy-v3",assemblyId:f.id,upload,
    soundtrack:null,merge:{lead:merge.lead,tail:merge.tail},files})).digest("hex");
  const legacy=(policy:string)=>createHash("sha256").update(toJson({phase:"upscaled-final",policy,featureVersion:feature.inputVersion,upload,feature,merge,files})).digest("hex");
  const currentVersion=assemblySubtitleRenderInputVersion(f.id);
  assert.notEqual(currentVersion,v3Current,"the regression seals literal v3, not the current policy under a historical name");
  withAssemblyStatusReads(()=>{
    assert.equal(assemblySubtitleRenderInputVersion(f.id),currentVersion);
    assert.equal(assemblySubtitleRenderInputVersion(f.id,"returned-feature-bitstream-copy-v3"),v3Current,"policy-specific versions cannot share a memo entry");
    assert.equal(assemblySubtitleRenderInputVersion(f.id),currentVersion);
  });
  const next=createEpisode({dramaId:f.drama.id,code:"E03",title:"包装输入变化"}),preview=join(dir,"legacy-input-preview.mp4");
  copyFileSync(returned,preview);
  run("INSERT INTO assembly_recaps(id,drama_id,episode_id,kind,source_episode_id,status,duration_ms,output_path,created_at,updated_at) VALUES(?,?,?,'preview',?,'succeeded',3000,?,?,?)",
    `rcp_legacy_${serial}`,f.drama.id,f.episode.id,next.id,preview,nowIso(),nowIso());
  run("UPDATE assemblies SET fps=30,edl_json=? WHERE id=?",toJson({version:1,clips:[]}),f.id);
  const versions=[v3Current,legacy("returned-feature-bitstream-copy-v3"),legacy("returned-feature-bitstream-copy-v4-compatible-packaging")];
  const originalOutput=get<{output_path:string}>("SELECT output_path FROM assembly_subtitle_tracks WHERE id=?",f.trackId)!.output_path;
  for(const version of versions) {
    run("UPDATE assembly_subtitle_tracks SET source_input_version=? WHERE id=?",version,f.trackId);
    assert.equal(getAssemblySubtitleTrack(f.id)?.renderStale,false);assert.equal(assemblyFormalDeliveryReady(f.id),true);
    assert.equal(getAssemblySubtitleTrack(f.id)?.files.video,true);
    const response=await api.request(`/assembly-subtitles/${f.trackId}/file?kind=video&download=1`,{headers:{range:"bytes=0-127"}});
    assert.equal(response.status,206);assert.deepEqual(Buffer.from(await response.arrayBuffer()),readFileSync(originalOutput).subarray(0,128));
    assert.equal(get<{source_input_version:string}>("SELECT source_input_version FROM assembly_subtitle_tracks WHERE id=?",f.trackId)?.source_input_version,version,"GET does not rewrite the historical receipt");
    run("UPDATE assemblies SET include_preview=1 WHERE id=?",f.id);
    assert.notEqual(assemblySubtitleRenderInputVersion(f.id,"returned-feature-bitstream-copy-v3"),v3Current);
    assert.equal(getAssemblySubtitleTrack(f.id)?.renderStale,true);assert.equal(getAssemblySubtitleTrack(f.id)?.files.video,false);
    assert.equal(assemblyFormalDeliveryReady(f.id),false,"compatibility cannot authorize changed packaging inputs");
    run("UPDATE assemblies SET include_preview=0 WHERE id=?",f.id);
  }
  assert.ok(queueAssemblySubtitleRender(f.id).ok,"an explicit packaging request must not short-circuit on a valid historical result");
  assert.equal(get<{source_input_version:string}>("SELECT source_input_version FROM assembly_subtitle_tracks WHERE id=?",f.trackId)?.source_input_version,currentVersion);
  assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  assert.notEqual(get<{output_path:string}>("SELECT output_path FROM assembly_subtitle_tracks WHERE id=?",f.trackId)?.output_path,originalOutput);
  assert.equal(assemblyFormalDeliveryReady(f.id),true);
});
