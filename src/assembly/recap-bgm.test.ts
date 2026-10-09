import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(),"starforge-recap-bgm-"));
process.env.KERNEL_DATA_DIR=dir;
process.env.KERNEL_DISTRIBUTION_POSTERS_DIR=join(dir,"posters");
for(const name of ["KERNEL_BACKGROUND_AUTOMATION_ENABLED","KERNEL_DISTRIBUTION_AUTOMATION_ENABLED","KERNEL_JIMENG_AUTO_TAKEOVER"]) process.env[name]="0";
const {db,get,run,toJson,nowIso}=await import("../db.ts");
const {api}=await import("../api.ts");
const {createAssemblyFromEpisode}=await import("./assembly.ts");
const {defaultBgmVolumeDb}=await import("./bgm-preferences.ts");
const {FFMPEG_EXECUTABLE,FFPROBE_EXECUTABLE}=await import("../system-tools.ts");
const {BGM_DIR,assemblyBgmInfo,assemblyBgmPath,uploadAssemblyBgm}=await import("./feature-bgm.ts");
const {findRecapPoster}=await import("./recap-poster.ts");
const {recapPlan,recapFrames,queueRecapRender,getRecapSegment,tickRecapRender,resolveMergeInputs}=await import("./recap.ts");
const {queueAssemblySubtitleRender,tickAssemblySubtitleRender,getAssemblySubtitleTrack}=await import("./subtitles.ts");
const stamp=nowIso();
function ffmpeg(args:string[]) {
  const result=spawnSync(FFMPEG_EXECUTABLE,["-v","error","-y",...args],{windowsHide:true,encoding:"utf8",timeout:30_000});
  assert.equal(result.status,0,result.stderr);
}
function tone() {
  const rate=8000,samples=16000,buffer=Buffer.alloc(44+samples*2);
  buffer.write("RIFF");buffer.writeUInt32LE(buffer.length-8,4);buffer.write("WAVEfmt ",8);buffer.writeUInt32LE(16,16);
  buffer.writeUInt16LE(1,20);buffer.writeUInt16LE(1,22);buffer.writeUInt32LE(rate,24);buffer.writeUInt32LE(rate*2,28);
  buffer.writeUInt16LE(2,32);buffer.writeUInt16LE(16,34);buffer.write("data",36);buffer.writeUInt32LE(samples*2,40);
  for(let i=0;i<samples;i++) buffer.writeInt16LE(Math.round(3200*Math.sin(2*Math.PI*440*i/rate)),44+i*2);
  return buffer;
}
mkdirSync(process.env.KERNEL_DISTRIBUTION_POSTERS_DIR!,{recursive:true});
const image=join(dir,"frame.png");
ffmpeg(["-f","lavfi","-i","color=c=red:s=96x128","-frames:v","1",image]);
const insertDrama=(id:string,title:string)=>run("INSERT INTO dramas(id,title,created_at,updated_at) VALUES(?,?,?,?)",id,title,stamp,stamp);
insertDrama("dra_bgm","凤阙九死测试");
insertDrama("dra_other","流放垃圾星测试");
for(const [id,drama,ord,title] of [["ep_b1","dra_bgm",1,"第一集"],["ep_b2","dra_bgm",2,"第二集"],["ep_b3","dra_bgm",3,"第三集"],["ep_o1","dra_other",1,"第一集"],["ep_o3","dra_other",3,"第三集"]] as const) {
  run("INSERT INTO episodes(id,drama_id,code,title,ord,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",id,drama,`E0${ord}`,title,ord,stamp,stamp);
  run("INSERT INTO shots(id,episode_id,code,title,ord,created_at,updated_at) VALUES(?,?,?,'首镜',1,?,?)","shot_"+id,id,"SH001",stamp,stamp);
  run("INSERT INTO assets(id,drama_id,shot_id,kind,mime,path,selected,created_at) VALUES(?,?,?,'image','image/png',?,1,?)",
    "ast_"+id,drama,"shot_"+id,image,stamp);
}
const edl=toJson({version:1,clips:[]});
for(const id of ["asm_bgm","asm_other"]) run("INSERT INTO assemblies(id,episode_id,title,edl_json,canvas_width,canvas_height,fps,created_at,updated_at) VALUES(?,?,?, ?,96,128,12,?,?)",
  id,id==="asm_bgm"?"ep_b2":"ep_o1","音频测试总装",edl,stamp,stamp);
after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});

test("BGM 初始音量为 -15 dB；最后一次调节持久保存，人工与自动新总装跨剧沿用",async()=>{
  assert.equal(defaultBgmVolumeDb(),-15);
  const options=async(id:string)=>(await (await api.request(`/assemblies/${id}/recaps`)).json()) as {bgmVolumeDb:number};
  const patch=async(body:object,id="asm_bgm")=>api.request(`/assemblies/${id}/recap-options`,{
    method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify(body),
  });
  assert.equal((await options("asm_bgm")).bgmVolumeDb,-15);
  const first=await createAssemblyFromEpisode("ep_b1");
  assert.ok(first.ok);if(!first.ok)return;
  assert.equal((await options(first.assembly.id)).bgmVolumeDb,-15);
  assert.equal((await patch({bgmVolumeDb:-18})).status,200);
  assert.equal((await patch({bgmVolumeDb:-12})).status,200);
  assert.equal((await options("asm_bgm")).bgmVolumeDb,-12);
  assert.equal(defaultBgmVolumeDb(),-12);
  assert.equal((await patch({includeBgm:true,bgmDucking:false})).status,200);
  assert.equal(defaultBgmVolumeDb(),-12,"其他选项不应改写记住的音量");
  const manualResponse=await api.request("/assemblies",{method:"POST",headers:{"content-type":"application/json"},body:'{"episodeId":"ep_b3"}'});
  assert.equal(manualResponse.status,201);
  const manual=await manualResponse.json() as {assembly:{id:string}};
  assert.equal((await options(manual.assembly.id)).bgmVolumeDb,-12);
  const automatic=await createAssemblyFromEpisode("ep_o3");
  assert.ok(automatic.ok);if(!automatic.ok)return;
  assert.equal((await options(automatic.assembly.id)).bgmVolumeDb,-12);
  assert.equal((await options(first.assembly.id)).bgmVolumeDb,-15,"已有总装保留原音量");
  assert.equal((await createAssemblyFromEpisode("ep_b1")).ok,true);
  assert.equal((await options(first.assembly.id)).bgmVolumeDb,-15,"重入自动总装不改写既有设置");
  assert.equal((await patch({bgmVolumeDb:"invalid"})).status,400);
  assert.equal((await patch({bgmVolumeDb:-2},"missing")).status,404);
  assert.equal(defaultBgmVolumeDb(),-12,"未接受的修改不能改变默认音量");
  const restarted=spawnSync(process.execPath,["--disable-warning=ExperimentalWarning","--input-type=module","-e",
    `const {defaultBgmVolumeDb}=await import(${JSON.stringify(new URL("./bgm-preferences.ts",import.meta.url).href)});console.log(defaultBgmVolumeDb());`],
    {encoding:"utf8",windowsHide:true,timeout:30_000,env:{...process.env}});
  assert.equal(restarted.status,0,restarted.stderr);
  assert.equal(restarted.stdout.trim(),"-12","独立新进程必须读取已保存的最近值");
  assert.equal((await patch({includeBgm:false,bgmDucking:true})).status,200);
});

test("同集号、同标题跨项目海报不能误用；前情与预告四宫图只属于各自源集",()=>{
  const wrong=join(process.env.KERNEL_DISTRIBUTION_POSTERS_DIR!,"流放垃圾星_E01_第一集_3x4.png");
  writeFileSync(wrong,readFileSync(image));
  assert.equal(findRecapPoster("ep_b1"),null);
  const recap=recapPlan("ep_b2","recap"),preview=recapPlan("ep_b2","preview");
  assert.ok(recap.ok&&preview.ok);
  if(!recap.ok||!preview.ok)return;
  assert.equal(recap.source.id,"ep_b1");assert.equal(preview.source.id,"ep_b3");
  assert.deepEqual(recap.frames.map(x=>x.asset_id),["ast_ep_b1"]);
  assert.deepEqual(preview.frames.map(x=>x.asset_id),["ast_ep_b3"]);
  assert.equal(recap.cover?.source,"keyframe");
  const correct=join(process.env.KERNEL_DISTRIBUTION_POSTERS_DIR!,"凤阙九死_E01_第一集_3x4.png");
  writeFileSync(correct,readFileSync(image));
  assert.equal(findRecapPoster("ep_b1")?.path,correct);
  insertDrama("dra_ambiguous","凤阙九死外传");
  assert.equal(findRecapPoster("ep_b1"),null,"共享目录中的短剧名歧义必须拒绝");
  run("DELETE FROM dramas WHERE id='dra_ambiguous'");
  run("INSERT INTO episodes(id,drama_id,code,title,ord,season_no,created_at,updated_at) VALUES('ep_b1_s2','dra_bgm','e01','第一集外传',1,2,?,?)",stamp,stamp);
  assert.equal(findRecapPoster("ep_b1")?.path,correct,"同剧不同季集号相同时必须准确匹配源集标题");
  assert.equal(findRecapPoster("ep_b1_s2"),null,"标题前缀相似不能把其他季的 E01 当作当前集");
  run("DELETE FROM episodes WHERE id='ep_b1_s2'");
});
test("严格拒绝不符资产项目、错季相邻集及旧跨集输出，不删除旧文件",()=>{
  run("INSERT INTO assets(id,drama_id,shot_id,kind,mime,path,selected,created_at) VALUES('ast_wrong','dra_other','shot_ep_b1','image','image/png',?,1,?)",image,stamp);
  assert.equal(recapFrames("ep_b1").length,1);
  run("UPDATE episodes SET season_no=2 WHERE id='ep_b3'");
  assert.equal(recapPlan("ep_b2","preview").ok,false);
  run("UPDATE episodes SET season_no=NULL WHERE id='ep_b3'");
  const old=join(dir,"old-preview.mp4");writeFileSync(old,"old");
  run("INSERT INTO assembly_recaps(id,drama_id,episode_id,kind,source_episode_id,status,output_path,created_at,updated_at) VALUES('rcp_bad','dra_bgm','ep_b2','preview','ep_o3','succeeded',?,?,?)",old,stamp,stamp);
  assert.equal(getRecapSegment("ep_b2","preview")?.exists,false);
  run("UPDATE assemblies SET include_preview=1 WHERE id='asm_bgm'");
  assert.throws(()=>resolveMergeInputs("asm_bgm","ep_b2",2),/相邻剧集/);
  assert.ok(existsSync(old));
  run("UPDATE assemblies SET include_preview=0 WHERE id='asm_bgm'");
});
test("片头片尾实际渲染保存源集清单与固定片长；新封面落档后必须重新生成",async()=>{
  assert.equal(queueRecapRender("ep_b2","recap",{beatMs:200,coverMs:200,fadeMs:0}).ok,true);
  assert.equal((await tickRecapRender()).status,"succeeded",JSON.stringify(getRecapSegment("ep_b2","recap")?.error));
  const segment=getRecapSegment("ep_b2","recap");assert.equal(segment?.exists,true);
  assert.equal(segment?.durationMs,400);
  const manifest=JSON.parse(get<{source_manifest_json:string}>("SELECT source_manifest_json FROM assembly_recaps WHERE episode_id='ep_b2' AND kind='recap'")!.source_manifest_json);
  assert.equal(manifest.sourceEpisodeId,"ep_b1");assert.deepEqual(manifest.assetIds,["ast_ep_b1"]);
  // First preview is rendered without a poster, then a correct poster is archived.
  assert.equal(queueRecapRender("ep_b2","preview",{beatMs:200,coverMs:200,fadeMs:0}).ok,true);
  assert.equal((await tickRecapRender()).status,"succeeded");
  writeFileSync(join(process.env.KERNEL_DISTRIBUTION_POSTERS_DIR!,"凤阙九死_E03_第三集_3x4.png"),readFileSync(image));
  assert.equal(getRecapSegment("ep_b2","preview")?.stale,true);
  assert.equal(queueRecapRender("ep_b2","preview").ok,true);
  assert.equal((await tickRecapRender()).status,"succeeded");
  assert.equal(getRecapSegment("ep_b2","preview")?.cover?.source,"poster");
  assert.equal(getRecapSegment("ep_b2","preview")?.exists,true);
});
test("BGM 默认模式保留单双集规则；上传自选后切换默认仍保留自选文件",async()=>{
  writeFileSync(join(BGM_DIR,"BGM1.wav"),tone());writeFileSync(join(BGM_DIR,"BGM2.wav"),tone());
  assert.equal(assemblyBgmInfo("asm_bgm").mode,"default");
  assert.equal(assemblyBgmInfo("asm_bgm").defaultFileName,"BGM2.wav");
  assert.equal(assemblyBgmInfo("asm_other").defaultFileName,"BGM1.wav");
  const result=await uploadAssemblyBgm("asm_bgm",new File([tone()],"我的主题曲.wav"));
  assert.equal(result.mode,"custom");assert.equal(result.customAvailable,true);
  const custom=assemblyBgmPath("asm_bgm");
  assert.notEqual(custom,assemblyBgmPath("asm_other"));
  const response=await api.request("/assemblies/asm_bgm/recap-options",{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({bgmMode:"default"})});
  assert.equal(response.status,200);assert.equal(assemblyBgmInfo("asm_bgm").mode,"default");
  assert.ok(existsSync(custom));assert.equal(assemblyBgmInfo("asm_bgm").customFileName,"我的主题曲.wav");
  run("UPDATE assemblies SET bgm_mode='custom' WHERE id='asm_bgm'");
  assert.equal(resolveMergeInputs("asm_bgm","ep_b2",2).bgmPath,custom);
  assert.throws(()=>resolveMergeInputs("asm_bgm","ep_o1",1),/归属/);
});
test("无效音频、路径篡改、跨总装引用、未知模式均拒绝；不默默替换或回退",async()=>{
  const prior=assemblyBgmPath("asm_bgm");
  await assert.rejects(uploadAssemblyBgm("asm_bgm",new File(["not audio"],"fake.wav")),/有效/);
  assert.equal(assemblyBgmPath("asm_bgm"),prior);
  await assert.rejects(uploadAssemblyBgm("asm_bgm",new File([tone()],"bad.exe")),/支持/);
  run("UPDATE assemblies SET bgm_mode='custom',bgm_custom_path=? WHERE id='asm_other'",prior);
  assert.equal(assemblyBgmInfo("asm_other").available,false);
  assert.throws(()=>assemblyBgmPath("asm_other"),/不会擅自/);
  const response=await api.request("/assemblies/asm_bgm/recap-options",{method:"PATCH",headers:{"content-type":"application/json"},body:'{"bgmMode":"unsafe"}'});
  assert.equal(response.status,400);
});
test("真实 API 上传与试听可用；在途渲染禁止更改 BGM",async()=>{
  const form=new FormData();form.append("file",new File([tone()],"API主题曲.wav"));
  const uploaded=await api.request("/assemblies/asm_bgm/bgm/upload",{method:"POST",body:form});
  assert.equal(uploaded.status,201);
  const preview=await api.request("/assemblies/asm_bgm/bgm/file?mode=custom");
  assert.equal(preview.status,200);assert.equal((await preview.arrayBuffer()).byteLength,tone().length);
  run("INSERT INTO assembly_subtitle_tracks(id,assembly_id,status,created_at,updated_at) VALUES('str_busy','asm_bgm','running',?,?)",stamp,stamp);
  await assert.rejects(uploadAssemblyBgm("asm_bgm",new File([tone()],"禁止替换.wav")),/正在排队或合成/);
  const remembered=defaultBgmVolumeDb();
  const response=await api.request("/assemblies/asm_bgm/recap-options",{method:"PATCH",headers:{"content-type":"application/json"},body:'{"bgmMode":"default","bgmVolumeDb":-3}'});
  assert.equal(response.status,409);
  assert.equal(defaultBgmVolumeDb(),remembered,"在途合成拒绝的修改不能覆盖默认音量");
  run("DELETE FROM assembly_subtitle_tracks WHERE id='str_busy'");
});
test("真实字幕成片使用自选 BGM，关闭 ducking 时也无 FFmpeg 悬空标签；片头片尾仍可拼接",async()=>{
  const master=join(dir,"silent-master.mp4");
  ffmpeg(["-f","lavfi","-i","color=c=black:s=96x128:r=12:d=1.5","-f","lavfi","-i","anullsrc=r=48000:cl=stereo","-t","1.5","-c:v","libx264","-c:a","aac",master]);
  const hash=createHash("sha256").update(edl).digest("hex");
  run("INSERT INTO assembly_renders(id,assembly_id,status,output_path,duration_ms,source_edl_hash,created_at,finished_at) VALUES('rnd_bgm','asm_bgm','succeeded',?,1500,?,?,?)",master,hash,stamp,stamp);
  const { assemblyRenderInputVersion } = await import("./render-input-version.ts");
  run("UPDATE assembly_renders SET source_input_version=? WHERE id='rnd_bgm'", assemblyRenderInputVersion("asm_bgm"));
  run("UPDATE assemblies SET include_recap=1,include_preview=1,include_bgm=1,bgm_ducking=0 WHERE id='asm_bgm'");
  run("INSERT INTO assembly_subtitle_tracks(id,assembly_id,source_render_id,source_edl_hash,status,cues_json,style_json,created_at,updated_at) VALUES('str_bgm','asm_bgm','rnd_bgm',?,'draft','[]','{}',?,?)",hash,stamp,stamp);
  run("UPDATE assembly_subtitle_tracks SET cues_json=? WHERE id='str_bgm'",
    toJson([{id:"cue_bgm",kind:"narration",speaker:"",text:"BGM测试",startMs:0,endMs:1000,shotId:"shot_ep_b2",shotCode:"SH001"}]));
  const queued=queueAssemblySubtitleRender("asm_bgm");assert.equal(queued.ok,true,JSON.stringify(queued));
  assert.equal((await tickAssemblySubtitleRender()).status,"succeeded");
  const track=getAssemblySubtitleTrack("asm_bgm")!;assert.equal(track.status,"succeeded",JSON.stringify(track.error));
  const path=get<{output_path:string}>("SELECT output_path FROM assembly_subtitle_tracks WHERE id='str_bgm'")!.output_path;
  const probe=spawnSync(FFPROBE_EXECUTABLE,["-v","error","-show_entries","format=duration:stream=codec_type","-of","json",path],{encoding:"utf8",windowsHide:true});
  assert.equal(probe.status,0);const info=JSON.parse(probe.stdout);
  assert.ok(Number(info.format.duration)>2.1&&Number(info.format.duration)<3);
  assert.ok(info.streams.some((s:{codec_type:string})=>s.codec_type==="audio"));
  const sound=spawnSync(FFMPEG_EXECUTABLE,["-v","error","-ss","0.8","-i",path,"-t","0.3","-f","s16le","-ac","1","-ar","8000","pipe:1"],{windowsHide:true});
  let energy=0;for(let i=0;i<sound.stdout.length;i+=2)energy+=sound.stdout.readInt16LE(i)**2;
  assert.ok(Math.sqrt(energy/(sound.stdout.length/2))>30,"静音母版应能听到上传 BGM");
  const intro=spawnSync(FFMPEG_EXECUTABLE,["-v","error","-i",path,"-t","0.2","-f","s16le","-ac","1","-ar","8000","pipe:1"],{windowsHide:true});
  let introEnergy=0;for(let i=0;i<intro.stdout.length;i+=2)introEnergy+=intro.stdout.readInt16LE(i)**2;
  assert.ok(Math.sqrt(introEnergy/(intro.stdout.length/2))<3,"正片 BGM 不应侵入无专属音乐的片头");
  run("UPDATE assemblies SET bgm_ducking=1 WHERE id='asm_bgm'");
  assert.equal(queueAssemblySubtitleRender("asm_bgm").ok,true);
  assert.equal((await tickAssemblySubtitleRender()).status,"succeeded","自动压低 BGM 模式也必须真实合成成功");
});
