import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-media-runtime-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run, nowIso, toJson } = await import("../db.ts");
const { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { listMediaWork } = await import("../runtime/media-work.ts");
const { runQc, autoTrimAssembly, repairAssemblyOutOfRange, getAssembly, saveAssemblySnapshot, queueAssemblyRender, tickAssemblyRender } = await import("./assembly.ts");
const video = join(directory, "source.mp4");
await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=96x128:r=12:d=2",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:v", "libx264", "-c:a", "aac", "-shortest", video], { timeoutMs: 30_000 });
let serial = 0;
function fixture() {
  const n = ++serial, stamp = nowIso(), id = `asm_media_${n}`, shotId = `shot_media_${n}`, assetId = `asset_media_${n}`;
  run("INSERT INTO dramas(id,title,created_at,updated_at) VALUES(?,?,?,?)", `dra_media_${n}`, "非阻塞测试", stamp, stamp);
  run("INSERT INTO episodes(id,drama_id,code,title,ord,created_at,updated_at) VALUES(?,?,?,'测试',1,?,?)", `episode_media_${n}`, `dra_media_${n}`, "E01", stamp, stamp);
  run("INSERT INTO shots(id,episode_id,code,title,ord,created_at,updated_at) VALUES(?,?,'SH001','测试',1,?,?)", shotId, `episode_media_${n}`, stamp, stamp);
  run("INSERT INTO assets(id,drama_id,shot_id,kind,mime,path,selected,duration_ms,width,height,created_at) VALUES(?,?,?,'video','video/mp4',?,1,2000,96,128,?)",
    assetId, `dra_media_${n}`, shotId, video, stamp);
  const clips = [{ id: `clip_media_${n}`, shotId, assetId, sourceInMs: 0, sourceOutMs: 2000,
    transitionIn: { type: "hard-cut" as const, durationMs: 0 }, audioEnabled: true, speed: 1 }];
  run("INSERT INTO assemblies(id,episode_id,title,edl_json,canvas_width,canvas_height,fps,created_at,updated_at) VALUES(?,?,'测试',?,96,128,12,?,?)",
    id, `episode_media_${n}`, toJson({ version: 1, clips, excludedShotIds: [] }), stamp, stamp);
  return { id, clips };
}
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("未审核和保存后清空的 QC 读为 null，不丢失剪辑或伪造通过", async () => {
  const f = fixture();
  assert.equal(getAssembly(f.id)?.qc, null);
  const report = await runQc(f.id);
  assert.equal(report?.ok, true);
  assert.deepEqual(getAssembly(f.id)?.qc, report);
  assert.ok(saveAssemblySnapshot(f.id, { clips: [{ ...f.clips[0], sourceOutMs: 1500 }] }).ok);
  assert.equal(getAssembly(f.id)?.qc, null);
  assert.equal(getAssembly(f.id)?.clips[0].sourceOutMs, 1500);
  for (const incomplete of [{}, { ok: false }, { ok: true, issues: [] }]) {
    run("UPDATE assemblies SET qc_json=? WHERE id=?", toJson(incomplete), f.id);
    assert.equal(getAssembly(f.id)?.qc, null);
    assert.equal(get<{ qc_json: string }>("SELECT qc_json FROM assemblies WHERE id=?", f.id)?.qc_json, toJson(incomplete));
  }
});

test("实际 QC 与完整渲染解码不阻塞事件循环，运行目标/阶段可见", async () => {
  const f = fixture();
  let ticks = 0;
  const pulse = setInterval(() => ticks++, 5);
  try {
    const qc = await runQc(f.id); assert.equal(qc?.ok, true);
    const queued = await queueAssemblyRender(f.id); assert.ok(queued.ok);
    const result = await tickAssemblyRender(); assert.equal(result.status, "succeeded",
      get<{ error_json: string }>("SELECT error_json FROM assembly_renders WHERE id=?", queued.render.id)?.error_json);
    assert.ok(ticks > 3, "ffprobe / ffmpeg 执行期间主线程仍应能响应");
    assert.equal(getAssembly(f.id)?.status, "rendered");
    assert.ok(listMediaWork().some((item) => item.targetId === f.id && item.kind === "assembly-render" && item.status === "succeeded"));
  } finally { clearInterval(pulse); }
});

test("QC 期间人工保存新 EDL，旧报告不能覆盖新版本", async () => {
  const f = fixture();
  const pending = runQc(f.id);
  const edited = saveAssemblySnapshot(f.id, { clips: [{ ...f.clips[0], sourceOutMs: 1500 }] }); assert.ok(edited.ok);
  await assert.rejects(pending, /ASSEMBLY_INPUT_CHANGED/u);
  assert.equal(getAssembly(f.id)?.clips[0].sourceOutMs, 1500);
  assert.equal(getAssembly(f.id)?.status, "draft");
});

test("硬切和淡入淡出交错的变速总装统一时间基准并生成可解码音视频", async () => {
  const f = fixture();
  const speeds = [1, 1, 1.08, 1.15, 1];
  const clips = speeds.map((speed, index) => ({ ...f.clips[0], id: `mixed-${index}`, speed,
    transitionIn: index === 2 || index === 4 ? { type: "fade" as const, durationMs: 240 } : { type: "hard-cut" as const, durationMs: 0 } }));
  assert.ok(saveAssemblySnapshot(f.id, { clips }).ok);
  assert.equal((await runQc(f.id))?.ok, true);
  const queued = await queueAssemblyRender(f.id); assert.ok(queued.ok);
  const result = await tickAssemblyRender();
  assert.equal(result.status, "succeeded", get<{ error_json: string }>("SELECT error_json FROM assembly_renders WHERE id=?", queued.render.id)?.error_json);
  const receipt = get<{ output_path: string }>("SELECT output_path FROM assembly_renders WHERE id=?", queued.render.id)!;
  const probe = JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,
    ["-v", "error", "-show_streams", "-show_format", "-of", "json", receipt.output_path], { timeoutMs: 30_000 })).stdout);
  assert.ok(probe.streams.some((stream: { codec_type: string }) => stream.codec_type === "video"));
  assert.ok(probe.streams.some((stream: { codec_type: string }) => stream.codec_type === "audio"));
  assert.equal(probe.streams.find((stream: { codec_type: string }) => stream.codec_type === "audio").codec_name,"flac",
    "timing changes and crossfades must use lossless intermediate audio");
  const expected = speeds.reduce((sum, speed) => sum + 2 / speed, 0) - 0.48;
  assert.ok(Math.abs(Number(probe.format.duration) - expected) < 0.2, `expected ${expected}, got ${probe.format.duration}`);
  for (const kind of ["video", "audio"]) assert.ok(Math.abs(Number(probe.streams.find((s: {codec_type: string}) => s.codec_type === kind).duration) - expected) < 0.2,
    `${kind} must cover the full edit, not only the container duration`);
});

test("母版需要适配不同画幅但无需混音时，原AAC音频包独立复制", async () => {
  const f=fixture(),other=join(directory,"audio-copy-other-canvas.mp4");
  await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-y","-i",video,"-vf","scale=128:256","-c:v","libx264","-c:a","copy",other],{timeoutMs:30_000});
  const otherId=`audio-copy-${serial}`,shotId=`audio-copy-shot-${serial}`,stamp=nowIso();
  run("INSERT INTO shots(id,episode_id,code,title,ord,created_at,updated_at) VALUES(?,?,'SH002','另一画幅',2,?,?)",
    shotId,`episode_media_${serial}`,stamp,stamp);
  run("INSERT INTO assets(id,drama_id,shot_id,kind,mime,path,selected,duration_ms,width,height,created_at) VALUES(?,?,?,'video','video/mp4',?,1,2000,128,256,?)",
    otherId,`dra_media_${serial}`,shotId,other,stamp);
  assert.ok(saveAssemblySnapshot(f.id,{clips:[f.clips[0],{...f.clips[0],id:`audio-copy-clip-${serial}`,shotId,assetId:otherId}]}).ok);
  const queued=await queueAssemblyRender(f.id);assert.ok(queued.ok,JSON.stringify(queued));
  assert.equal((await tickAssemblyRender()).status,"succeeded",
    get<{error_json:string}>("SELECT error_json FROM assembly_renders WHERE id=?",queued.render.id)?.error_json);
  const out=get<{output_path:string}>("SELECT output_path FROM assembly_renders WHERE id=?",queued.render.id)!.output_path;
  const hashes=async(path:string)=>JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,["-v","error","-select_streams","a:0",
    "-show_packets","-show_data_hash","sha256","-show_entries","packet=data_hash","-of","json",path],{timeoutMs:30_000})).stdout).packets.map((p:{data_hash:string})=>p.data_hash);
  const original=await hashes(video);
  assert.deepEqual(await hashes(out),[...original,...original]);
});

test("E05 音频尾部比画面长：第五镜转场后八镜画面均进入母版，剪辑与原选片不变", async () => {
  const f = fixture();
  const colors = ["red", "lime", "blue", "yellow", "magenta", "cyan", "white", "gray"];
  const rgb = [[255,0,0],[0,255,0],[0,0,255],[255,255,0],[255,0,255],[0,255,255],[255,255,255],[128,128,128]];
  const clips = [];
  for (let index = 0; index < colors.length; index++) {
    const path = join(directory, `tail-${index}.mp4`);
    await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v","error","-y","-f","lavfi","-i",`color=c=${colors[index]}:s=96x128:r=60:d=2.016667`,
      "-f","lavfi","-i","sine=frequency=440:duration=2.08","-c:v","libx264","-c:a","aac",path], {timeoutMs:30000});
    const assetId = `tail-${serial}-${index}`, stamp = nowIso();
    // Repeated references to a single shot cannot hide a missing later shot.
    const shotId = index === 0 ? f.clips[0].shotId : `tail-shot-${serial}-${index}`;
    const first = get<{episode_id:string}>("SELECT episode_id FROM shots WHERE id=?",f.clips[0].shotId)!;
    if (index) run("INSERT INTO shots(id,episode_id,code,title,ord,created_at,updated_at) VALUES(?,?,?,'尾部测试',?,?,?)",
      shotId,first.episode_id,`SH00${index+1}`,index+1,stamp,stamp);
    run("UPDATE assets SET selected=0 WHERE shot_id=? AND kind='video'",shotId);
    run("INSERT INTO assets(id,drama_id,shot_id,kind,mime,path,selected,duration_ms,width,height,created_at) VALUES(?,?,?,'video','video/mp4',?,1,2080,96,128,?)",
      assetId,`dra_media_${serial}`,shotId,path,stamp);
    clips.push({...f.clips[0],id:`tail-clip-${index}`,shotId,assetId,sourceInMs:index===4?600:0,sourceOutMs:2080,
      speed:index===4?1.08:index===5?1.15:1,
      transitionIn:index===4?{type:"fade" as const,durationMs:160}:{type:"hard-cut" as const,durationMs:0}});
  }
  assert.ok(saveAssemblySnapshot(f.id,{clips}).ok);
  const originalEdl=get<{edl_json:string}>("SELECT edl_json FROM assemblies WHERE id=?",f.id)!.edl_json;
  assert.equal((await runQc(f.id))?.ok,true);
  const queued=await queueAssemblyRender(f.id);assert.ok(queued.ok);
  const rendered=await tickAssemblyRender();
  assert.equal(rendered.status,"succeeded",get<{error_json:string}>("SELECT error_json FROM assembly_renders WHERE id=?",queued.render.id)?.error_json);
  const output=get<{output_path:string}>("SELECT output_path FROM assembly_renders WHERE id=?",queued.render.id)!.output_path;
  const probe=JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,["-v","error","-show_streams","-of","json",output],{timeoutMs:30000})).stdout);
  const expected=clips.reduce((sum,c)=>sum+(c.sourceOutMs-c.sourceInMs)/1000/c.speed,0)-.16;
  for(const kind of ["video","audio"])assert.ok(Math.abs(Number(probe.streams.find((s:{codec_type:string})=>s.codec_type===kind).duration)-expected)<.3,
    `${kind} did not reach SH008: expected ${expected}, got ${JSON.stringify(probe.streams)}`);
  let cursor=0;
  for(let index=0;index<clips.length;index++){
    const clip=clips[index],duration=(clip.sourceOutMs-clip.sourceInMs)/1000/clip.speed;
    if(index===4)cursor-=.16;
    const pixelPath=join(directory,`pixel-${index}.rgb`);
    await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-y","-ss",String(cursor+duration/2),"-i",output,
      "-vf","scale=1:1","-frames:v","1","-pix_fmt","rgb24","-f","rawvideo",pixelPath],{timeoutMs:30000});
    const pixel=readFileSync(pixelPath);assert.equal(pixel.length,3,`missing SH00${index+1}`);
    for(let channel=0;channel<3;channel++)assert.ok(Math.abs(pixel[channel]-rgb[index][channel])<15,`wrong picture in SH00${index+1}: ${[...pixel]}`);
    cursor+=duration;
  }
  assert.equal(get<{edl_json:string}>("SELECT edl_json FROM assemblies WHERE id=?",f.id)!.edl_json,originalEdl);
});

test("字幕导出拒绝仅声音完整的历史母版，不以可解码冒充完整成片", async () => {
  const f=fixture(),bad=join(directory,`short-video-${serial}.mp4`);
  await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-y","-f","lavfi","-i","color=c=red:s=96x128:r=12:d=0.8",
    "-f","lavfi","-i","sine=frequency=440:duration=2","-c:v","libx264","-c:a","aac",bad],{timeoutMs:30000});
  const {createHash}=await import("node:crypto");
  const {assemblyRenderInputVersion}=await import("./render-input-version.ts");
  const {queueAssemblySubtitleRender,tickAssemblySubtitleRender}=await import("./subtitles.ts");
  const stamp=nowIso(),renderId=`short-master-${serial}`,trackId=`short-track-${serial}`;
  const edl=get<{edl_json:string}>("SELECT edl_json FROM assemblies WHERE id=?",f.id)!.edl_json;
  const hash=createHash("sha256").update(edl).digest("hex");
  run("UPDATE assemblies SET include_recap=0,include_preview=0,include_bgm=0 WHERE id=?",f.id);
  run("INSERT INTO assembly_renders(id,assembly_id,status,output_path,duration_ms,source_edl_hash,source_input_version,created_at) VALUES(?,?,'succeeded',?,2000,?,?,?)",
    renderId,f.id,bad,hash,assemblyRenderInputVersion(f.id),stamp);
  run("INSERT INTO assembly_subtitle_tracks(id,assembly_id,source_render_id,source_edl_hash,status,cues_json,style_json,created_at,updated_at) VALUES(?,?,?,?,'draft',?,'{}',?,?)",
    trackId,f.id,renderId,hash,toJson([{id:"short-cue",kind:"dialogue",speaker:"演员",text:"画面必须完整",startMs:0,endMs:1500,shotId:f.clips[0].shotId,shotCode:"SH001"}]),stamp,stamp);
  assert.equal(queueAssemblySubtitleRender(f.id).ok,true);
  const result=await tickAssemblySubtitleRender();assert.equal(result.status,"failed");
  assert.match(get<{error_json:string}>("SELECT error_json FROM assembly_subtitle_tracks WHERE id=?",trackId)!.error_json,/ASSEMBLY_STREAM_DURATION_MISMATCH/u);
});

test("E02 多镜母版字幕保留逐镜边界容差与原AAC音频，不误判为不完整", async () => {
  const f=fixture(),master=join(directory,`multi-clip-audio-boundary-${serial}.mp4`);
  await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-y","-f","lavfi","-i","testsrc2=s=96x128:r=24:d=2",
    "-f","lavfi","-i","sine=frequency=440:duration=1.77","-c:v","libx264","-c:a","aac",master],{timeoutMs:30000});
  const clips=Array.from({length:10},(_,index)=>({...f.clips[0],id:`boundary-${index}`,sourceInMs:index*200,sourceOutMs:(index+1)*200}));
  run("UPDATE assemblies SET fps=24,edl_json=?,include_recap=0,include_preview=0,include_bgm=0 WHERE id=?",
    toJson({version:1,clips,excludedShotIds:[]}),f.id);
  const {createHash}=await import("node:crypto");
  const {assemblyRenderInputVersion}=await import("./render-input-version.ts");
  const {assertAssemblyStreamCoverage}=await import("./render-coverage.ts");
  const {queueAssemblySubtitleRender,tickAssemblySubtitleRender}=await import("./subtitles.ts");
  const metadata=JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,["-v","error","-show_streams","-of","json",master],{timeoutMs:30000})).stdout);
  const streams={videoDurationMs:Number(metadata.streams.find((s:{codec_type:string})=>s.codec_type==="video").duration)*1000,
    audioDurationMs:Number(metadata.streams.find((s:{codec_type:string})=>s.codec_type==="audio").duration)*1000};
  assert.throws(()=>assertAssemblyStreamCoverage(streams,2000,24,1),/ASSEMBLY_STREAM_DURATION_MISMATCH.*声音/u);
  assert.doesNotThrow(()=>assertAssemblyStreamCoverage(streams,2000,24,clips.length));
  const stamp=nowIso(),renderId=`boundary-master-${serial}`,trackId=`boundary-track-${serial}`;
  const edl=get<{edl_json:string}>("SELECT edl_json FROM assemblies WHERE id=?",f.id)!.edl_json;
  const hash=createHash("sha256").update(edl).digest("hex");
  run("INSERT INTO assembly_renders(id,assembly_id,status,output_path,duration_ms,source_edl_hash,source_input_version,created_at) VALUES(?,?,'succeeded',?,2000,?,?,?)",
    renderId,f.id,master,hash,assemblyRenderInputVersion(f.id),stamp);
  const cues=[{id:"boundary-cue",kind:"dialogue",speaker:"演员",text:"原音轨保持完整",startMs:0,endMs:1500,shotId:f.clips[0].shotId,shotCode:"SH001"}];
  run("INSERT INTO assembly_subtitle_tracks(id,assembly_id,source_render_id,source_edl_hash,status,cues_json,style_json,created_at,updated_at) VALUES(?,?,?,?,'draft',?,'{}',?,?)",
    trackId,f.id,renderId,hash,toJson(cues),stamp,stamp);
  assert.equal(queueAssemblySubtitleRender(f.id).ok,true);
  const result=await tickAssemblySubtitleRender();
  const track=get<{status:string;error_json:string;output_path:string;cues_json:string}>("SELECT status,error_json,output_path,cues_json FROM assembly_subtitle_tracks WHERE id=?",trackId)!;
  assert.equal(result.status,"succeeded",track.error_json);
  const hashes=async(path:string)=>JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,["-v","error","-select_streams","a:0",
    "-show_packets","-show_data_hash","sha256","-show_entries","packet=data_hash","-of","json",path],{timeoutMs:30000})).stdout).packets.map((p:{data_hash:string})=>p.data_hash);
  assert.deepEqual(await hashes(track.output_path),await hashes(master),"Burning captions must copy the existing AAC payloads");
  assert.equal(get<{edl_json:string}>("SELECT edl_json FROM assemblies WHERE id=?",f.id)!.edl_json,edl);
  assert.deepEqual(JSON.parse(track.cues_json),cues);
});

test("技术修剪期间人工修改 EDL，旧检测不得写回", async () => {
  const f = fixture();
  const pending = autoTrimAssembly(f.id);
  assert.ok(saveAssemblySnapshot(f.id, { clips: [{ ...f.clips[0], sourceInMs: 300 }] }).ok);
  await assert.rejects(pending, /ASSEMBLY_INPUT_CHANGED/u);
  assert.equal(getAssembly(f.id)?.clips[0].sourceInMs, 300);
});

test("排队后 EDL 已更新的渲染失败但不能把新版标为失败", async () => {
  const f = fixture();
  const queued = await queueAssemblyRender(f.id); assert.ok(queued.ok);
  assert.ok(saveAssemblySnapshot(f.id, { clips: [{ ...f.clips[0], sourceOutMs: 1400 }] }).ok);
  const result = await tickAssemblyRender(); assert.equal(result.status, "failed");
  assert.equal(getAssembly(f.id)?.status, "draft");
  assert.match(get<{ error_json: string }>("SELECT error_json FROM assembly_renders WHERE id=?", queued.render.id)!.error_json, /ASSEMBLY_INPUT_CHANGED/u);
});

test("越界修复只按源视频边界求交，保留速度/转场/静音/顺序/排除与有效人工区间", async () => {
  const f = fixture();
  const clips = [{ ...f.clips[0], id: "manual-second", sourceInMs: 700, sourceOutMs: 2600,
    speed: 1.6, audioEnabled: false, transitionIn: { type: "fade", durationMs: 180 } },
    { ...f.clips[0], id: "manual-first", sourceInMs: 50, sourceOutMs: 650 }];
  const original = { version: 1, clips, excludedShotIds: ["manual-excluded"] };
  run("UPDATE assemblies SET edl_json=? WHERE id=?", toJson(original), f.id);
  const repaired = await repairAssemblyOutOfRange(f.id);
  assert.equal(repaired.ok, true); assert.equal(repaired.changed, true); assert.equal(repaired.changes.length, 1);
  const updated = JSON.parse(get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", f.id)!.edl_json);
  assert.deepEqual(updated, { ...original, clips: [{ ...clips[0], sourceOutMs: 2000 }, clips[1]] });
  assert.equal(get<{ count: number }>("SELECT COUNT(*) AS count FROM assembly_edl_history WHERE assembly_id=?", f.id)!.count, 1);
});

test("越界片段交集不足 400ms 不凭空移入其他内容，也不保存部分修复", async () => {
  const f = fixture();
  const clips = [{ ...f.clips[0], sourceInMs: 1900, sourceOutMs: 2800 }];
  run("UPDATE assemblies SET edl_json=? WHERE id=?", toJson({ version: 1, clips }), f.id);
  const repaired = await repairAssemblyOutOfRange(f.id);
  assert.equal(repaired.ok, false); assert.equal(repaired.changed, false);
  assert.match(repaired.reason ?? "", /400ms/u);
  assert.equal(getAssembly(f.id)!.clips[0].sourceOutMs, 2800);
});

test("边界核对期间人工编辑 EDL，修复不可覆盖新版", async () => {
  const f = fixture();
  run("UPDATE assemblies SET edl_json=? WHERE id=?", toJson({ version: 1, clips: [{ ...f.clips[0], sourceOutMs: 2600 }] }), f.id);
  const pending = repairAssemblyOutOfRange(f.id);
  assert.ok(saveAssemblySnapshot(f.id, { clips: [{ ...f.clips[0], sourceInMs: 300 }] }).ok);
  await assert.rejects(pending, /ASSEMBLY_INPUT_CHANGED/u);
  assert.equal(getAssembly(f.id)!.clips[0].sourceInMs, 300);
});
async function frameHashes(path: string, filter?: string) {
  const result = await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-i", path,
    "-map", "0:v:0", ...(filter ? ["-vf", filter] : []), "-fps_mode", "passthrough", "-f", "framemd5", "-"], { timeoutMs: 30_000 });
  return result.stdout.split(/\r?\n/).filter(s => s && !s.startsWith("#")).map(s => s.split(",").at(-1)!.trim());
}

test("原速整段硬切复制码流：两个镜头全部解码像素与源相同", async () => {
  const f = fixture();
  assert.ok(saveAssemblySnapshot(f.id, { clips: [f.clips[0], { ...f.clips[0], id: "copy-second" }] }).ok);
  const queued = await queueAssemblyRender(f.id); assert.ok(queued.ok);
  assert.equal((await tickAssemblyRender()).status, "succeeded");
  const output = get<{ output_path: string }>("SELECT output_path FROM assembly_renders WHERE id=?", queued.render.id)!.output_path;
  const expected = await frameHashes(video);
  assert.deepEqual(await frameHashes(output), [...expected, ...expected]);
  const codec = JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,
    ["-v", "error", "-show_streams", "-of", "json", output], { timeoutMs: 30_000 })).stdout).streams[0];
  assert.equal(codec.profile, "High", "matching original clips should be copied, not encoded again");
});

test("480P 名义画布不缩小 560x752 原镜头：变速后保留每帧像素，字幕第二次编码也无损", async () => {
  const f = fixture(), native = join(directory, "native-560.mp4");
  await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=560x752:r=24:d=1",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:v", "libx264", "-c:a", "aac", "-shortest", native], { timeoutMs: 30_000 });
  run("UPDATE assets SET path=?,duration_ms=1000,width=560,height=752 WHERE id=?", native, f.clips[0].assetId);
  run("UPDATE assemblies SET canvas_width=480,canvas_height=640,fps=24,include_recap=0,include_preview=0,include_bgm=0 WHERE id=?", f.id);
  assert.ok(saveAssemblySnapshot(f.id, { clips: [{ ...f.clips[0], sourceOutMs: 1000, speed: 1.3 }] }).ok);
  const queued = await queueAssemblyRender(f.id); assert.ok(queued.ok);
  assert.equal((await tickAssemblyRender()).status, "succeeded",
    get<{error_json:string}>("SELECT error_json FROM assembly_renders WHERE id=?", queued.render.id)?.error_json);
  const master = get<{ output_path: string; width: number; height: number; source_edl_hash: string }>("SELECT * FROM assembly_renders WHERE id=?", queued.render.id)!;
  assert.equal(master.width, 564); assert.equal(master.height, 752);
  const originalFrames = await frameHashes(native);
  const masterFrames = await frameHashes(master.output_path, "crop=560:752:2:0");
  assert.deepEqual(masterFrames.slice(0, originalFrames.length), originalFrames, "speed must change timestamps without dropping or changing original pixels");
  assert.ok(masterFrames.length >= originalFrames.length);
  const { queueAssemblySubtitleRender, tickAssemblySubtitleRender } = await import("./subtitles.ts");
  const trackId = `lossless-sub-${serial}`, stamp = nowIso();
  assert.ok(get("SELECT id FROM assembly_subtitle_tracks WHERE assembly_id=?",f.id),"master completion now seeds the subtitle draft");
  run("INSERT INTO assembly_subtitle_tracks(id,assembly_id,source_render_id,source_edl_hash,status,cues_json,style_json,created_at,updated_at) VALUES(?,?,?,?,'draft',?,'{}',?,?) ON CONFLICT(assembly_id) DO UPDATE SET id=excluded.id,cues_json=excluded.cues_json,style_json=excluded.style_json",
    trackId, f.id, queued.render.id, master.source_edl_hash,
    toJson([{id:"lossless-cue",kind:"dialogue",speaker:"角色",text:"字幕不应损伤其余画面",startMs:0,endMs:600,shotId:f.clips[0].shotId,shotCode:"SH001"}]), stamp, stamp);
  assert.equal(queueAssemblySubtitleRender(f.id).ok, true);
  assert.equal((await tickAssemblySubtitleRender()).status, "succeeded",
    get<{error_json:string}>("SELECT error_json FROM assembly_subtitle_tracks WHERE id=?", trackId)?.error_json);
  const burn = get<{ output_path:string }>("SELECT output_path FROM assembly_subtitle_tracks WHERE id=?", trackId)!.output_path;
  assert.deepEqual(await frameHashes(burn, "crop=564:300:0:0"), await frameHashes(master.output_path, "crop=564:300:0:0"),
    "outside the subtitle area every pixel/frame must survive the second encode");
});

test("逐帧精确裁剪保留所有区间内原帧，不能退回有损压缩", async () => {
  const f = fixture();
  assert.ok(saveAssemblySnapshot(f.id, { clips: [{ ...f.clips[0], sourceInMs: 500, sourceOutMs: 1500 }] }).ok);
  const queued = await queueAssemblyRender(f.id); assert.ok(queued.ok);
  assert.equal((await tickAssemblyRender()).status, "succeeded");
  const output = get<{output_path:string}>("SELECT output_path FROM assembly_renders WHERE id=?", queued.render.id)!.output_path;
  const expected = await frameHashes(video, "trim=start=0.5:end=1.5,setpts=PTS-STARTPTS");
  const actual = await frameHashes(output);
  assert.deepEqual(actual.slice(0, expected.length), expected);
  assert.ok(actual.length >= expected.length);
});
