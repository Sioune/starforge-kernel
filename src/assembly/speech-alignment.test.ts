import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {after,test} from "node:test";
const folder=mkdtempSync(join(tmpdir(),"speech-align-"));
process.env.KERNEL_DATA_DIR=folder;
process.env.KERNEL_SPEECH_MODEL_PATH=join(folder,"missing-model");
const {db,get,run,toJson,nowIso}=await import("../db.ts");
const {assemblyRenderInputVersion}=await import("./render-input-version.ts");
const {queueSpeechAlignment,ensureSpeechAlignment,tickSpeechAlignment,recoverInterruptedSpeechAlignments,subtitleCuesHash,speechAlignmentStatus,subtitleBurnAlignmentGate,retainSpeechAlignmentForCharacterUpdate}=await import("./speech-alignment.ts");
const {applySpeechAlignedSubtitles,prepareRenderedAssemblySubtitles,saveAssemblySubtitles,alignAssemblySubtitles,getAssemblySubtitleTrack}=await import("./subtitles.ts");
after(()=>{db.close();rmSync(folder,{recursive:true,force:true});});
let sequence=0;
function fixture(){
  const n=++sequence,now=nowIso(),a=`asm_s${n}`,r=`rnd_s${n}`,d=`dra_s${n}`,e=`eps_s${n}`;
  const edl=toJson({version:1,clips:[]}),path=join(folder,`${r}.mp4`);writeFileSync(path,"fixture");
  run("INSERT INTO dramas(id,title,created_at,updated_at) VALUES(?,?,?,?)",d,"speech",now,now);
  run("INSERT INTO episodes(id,drama_id,code,title,ord,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",e,d,"E01","speech",1,now,now);
  run("INSERT INTO assemblies(id,episode_id,title,edl_json,created_at,updated_at) VALUES(?,?,?,?,?,?)",a,e,"speech",edl,now,now);
  run("INSERT INTO assembly_renders(id,assembly_id,status,output_path,duration_ms,source_edl_hash,source_input_version,created_at) VALUES(?,?,'succeeded',?,?,?,?,?)",r,a,path,5000,createHash("sha256").update(edl).digest("hex"),assemblyRenderInputVersion(a),now);
  const cues=[{id:"manual_a",kind:"dialogue" as const,text:"别怕",speaker:"苏昭宁",startMs:0,endMs:1500,shotId:"shot",shotCode:"SH001"},
    {id:"manual_b",kind:"dialogue" as const,text:"我在",speaker:"苏昭宁",startMs:1500,endMs:3000,shotId:"shot",shotCode:"SH001"}];
  run("INSERT INTO assembly_subtitle_tracks(id,assembly_id,source_render_id,source_edl_hash,cues_json,style_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",`str_s${n}`,a,r,createHash("sha256").update(edl).digest("hex"),toJson(cues),toJson({fontSize:31}),now,now);
  return {a,r,cues};
}
test("render completion queues idempotently and keeps edited split cues and style",()=>{
  const {a,r,cues}=fixture();prepareRenderedAssemblySubtitles(a,r);prepareRenderedAssemblySubtitles(a,r);
  const row=get<{cues_json:string;style_json:string}>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?",a)!;
  assert.deepEqual(JSON.parse(row.cues_json),cues);assert.equal(JSON.parse(row.style_json).fontSize,31);
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM assembly_subtitle_alignments WHERE assembly_id=?",a)?.n,1);
  run("UPDATE assembly_subtitle_alignments SET status='superseded' WHERE assembly_id=?",a);
});
test("saved edits fence old ASR results, while a style-only edit permits timing commit",()=>{
  const {a,r,cues}=fixture(),hash=subtitleCuesHash(toJson(cues));
  assert.equal(saveAssemblySubtitles(a,{style:{fontSize:40}}).ok,true);
  assert.equal(applySpeechAlignedSubtitles(a,r,hash,cues.map(c=>({...c,startMs:c.startMs+500,endMs:c.endMs+500})),true),true);
  assert.equal(JSON.parse(get<{style_json:string}>("SELECT style_json FROM assembly_subtitle_tracks WHERE assembly_id=?",a)!.style_json).fontSize,40);
  assert.equal(applySpeechAlignedSubtitles(a,r,hash,cues,true),false);
});
test("手工保存时间后导出及新母版保留字幕，只有主动校准才重新排队",async()=>{
  const {a,r,cues}=fixture();const changed=cues.map((c,i)=>i===0?{...c,startMs:250,endMs:1200}:c);
  assert.ok(saveAssemblySubtitles(a,{cues:changed}).ok);
  const saved=get<{cues_json:string;alignment_mode:string}>("SELECT cues_json,alignment_mode FROM assembly_subtitle_tracks WHERE assembly_id=?",a)!;
  assert.equal(saved.alignment_mode,"manual");prepareRenderedAssemblySubtitles(a,r);await ensureSpeechAlignment(a,r);
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM assembly_subtitle_alignments WHERE assembly_id=?",a)!.n,0);
  const r2=r+"_new",now=nowIso(),path=join(folder,`${r2}.mp4`);writeFileSync(path,"new-master");
  run("INSERT INTO assembly_renders(id,assembly_id,status,output_path,duration_ms,source_edl_hash,source_input_version,created_at) SELECT ?,assembly_id,'succeeded',?,duration_ms,source_edl_hash,source_input_version,? FROM assembly_renders WHERE id=?",r2,path,now,r);
  prepareRenderedAssemblySubtitles(a,r2);await ensureSpeechAlignment(a,r2);
  const after=get<{cues_json:string;alignment_mode:string}>("SELECT cues_json,alignment_mode FROM assembly_subtitle_tracks WHERE assembly_id=?",a)!;
  assert.equal(after.cues_json,saved.cues_json);assert.equal(after.alignment_mode,"manual");
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM assembly_subtitle_alignments WHERE assembly_id=?",a)!.n,0);
  assert.ok(alignAssemblySubtitles(a).ok);
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM assembly_subtitle_alignments WHERE assembly_id=?",a)!.n,1);
  run("UPDATE assembly_subtitle_alignments SET status='superseded' WHERE assembly_id=?",a);
});
test("旧版校准后重新保存的原时间在首次导出时也不再被覆盖",async()=>{
  const {a,r,cues}=fixture(),q=queueSpeechAlignment(a,r);assert.ok(q.ok);
  run("UPDATE assembly_subtitle_alignments SET status='succeeded',output_cues_hash='different-output',finished_at='2026-01-01T00:00:00Z' WHERE id=?",q.id);
  run("UPDATE assembly_subtitle_tracks SET updated_at='2026-01-02T00:00:00Z' WHERE assembly_id=?",a);
  await ensureSpeechAlignment(a,r);
  assert.deepEqual(JSON.parse(get<{cues_json:string}>("SELECT cues_json FROM assembly_subtitle_tracks WHERE assembly_id=?",a)!.cues_json),cues);
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM assembly_subtitle_alignments WHERE assembly_id=?",a)!.n,1);
});
test("missing runtime becomes a visible failed alignment without corrupting the master or blocking other cues",async()=>{
  const {a,r,cues}=fixture();const q=queueSpeechAlignment(a,r);assert.equal(q.ok,true);
  assert.equal(queueSpeechAlignment(a,r).ok,true);await tickSpeechAlignment();
  assert.equal(speechAlignmentStatus(a)?.status,"failed");assert.equal(speechAlignmentStatus(a)?.error?.code,"SPEECH_MODEL_MISSING");
  assert.equal(get<{status:string}>("SELECT status FROM assembly_renders WHERE id=?",r)?.status,"succeeded");
  assert.deepEqual(JSON.parse(get<{cues_json:string}>("SELECT cues_json FROM assembly_subtitle_tracks WHERE assembly_id=?",a)!.cues_json),cues);
});
test("recovery is bounded and retains running work held by its actual media receipt",()=>{
  const {a,r}=fixture();const q=queueSpeechAlignment(a,r);if(!q.ok)throw new Error(q.error);
  run("UPDATE assembly_subtitle_alignments SET status='running',attempts=1 WHERE id=?",q.id);
  recoverInterruptedSpeechAlignments();assert.equal(speechAlignmentStatus(a)?.status,"queued");
  run("UPDATE assembly_subtitle_alignments SET status='running',attempts=2 WHERE id=?",q.id);
  recoverInterruptedSpeechAlignments();assert.equal(speechAlignmentStatus(a)?.status,"failed");
  assert.equal(queueSpeechAlignment(a,r).id,q.id);assert.equal(speechAlignmentStatus(a)?.status,"failed");
  queueSpeechAlignment(a,r,true);assert.equal(speechAlignmentStatus(a)?.status,"queued");
  const now=nowIso();
  run("UPDATE assembly_subtitle_alignments SET status='running',attempts=1 WHERE id=?",q.id);
  run(`INSERT INTO media_work_runs(id,work_key,kind,target_id,input_version,status,phase,owner_token,owner_pid,created_at,heartbeat_at)
    VALUES('speech-live','speech-live','subtitle-alignment',?,'v','running','识别','owner',?,?,?)`,a,process.pid,now,now);
  recoverInterruptedSpeechAlignments();assert.equal(speechAlignmentStatus(a)?.status,"running");
  run("UPDATE media_work_runs SET status='succeeded' WHERE id='speech-live'");
  run("UPDATE assembly_subtitle_alignments SET status='superseded' WHERE id=?",q.id);
});
test("queued subtitle burn receives the calibrated input version and short audible cues survive",()=>{
  const {a,r,cues}=fixture();
  run("UPDATE assemblies SET include_bgm=0,include_recap=0,include_preview=0 WHERE id=?",a);
  run("UPDATE assembly_renders SET source_input_version=? WHERE id=?",assemblyRenderInputVersion(a),r);
  run("UPDATE assembly_subtitle_tracks SET status='queued',source_input_version='before' WHERE assembly_id=?",a);
  const next=cues.map((c,i)=>i===0?{...c,startMs:500,endMs:680}:c);
  assert.equal(applySpeechAlignedSubtitles(a,r,subtitleCuesHash(toJson(cues)),next,true),true);
  const after=get<{source_input_version:string;cues_json:string;status:string}>("SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?",a)!;
  assert.notEqual(after.source_input_version,"before");assert.equal(after.status,"queued");
  assert.equal(JSON.parse(after.cues_json)[0].endMs,680);
});
test("changing style after partial timing shifts does not invalidate the speech calibration",()=>{
  const {a,r,cues}=fixture();const q=queueSpeechAlignment(a,r);if(!q.ok)throw new Error(q.error);
  // An unmatched planned cue can end up after the following audible line.
  const moved=[{...cues[0],startMs:2100,endMs:2600},{...cues[1],startMs:1600,endMs:2000}];
  assert.ok(applySpeechAlignedSubtitles(a,r,subtitleCuesHash(toJson(cues)),moved,true));
  const json=get<{cues_json:string}>("SELECT cues_json FROM assembly_subtitle_tracks WHERE assembly_id=?",a)!.cues_json;
  run("UPDATE assembly_subtitle_alignments SET status='partial',output_cues_hash=?,result_json=? WHERE id=?",
    subtitleCuesHash(json),toJson({matched:1,total:2,evidence:[{cueId:"manual_a",matched:false,reason:"需核对"}]}),q.id);
  assert.equal(speechAlignmentStatus(a)?.status,"partial");
  assert.ok(saveAssemblySubtitles(a,{style:{fontSize:39}}).ok);
  assert.equal(speechAlignmentStatus(a)?.status,"partial");
  assert.deepEqual(JSON.parse(get<{cues_json:string}>("SELECT cues_json FROM assembly_subtitle_tracks WHERE assembly_id=?",a)!.cues_json),JSON.parse(json));
});
test("partial or failed sound alignment is not certified for subtitle burn",async()=>{
  const {a,r}=fixture(),q=queueSpeechAlignment(a,r);if(!q.ok)throw new Error(q.error);
  assert.equal(subtitleBurnAlignmentGate(a),"waiting","queued alignment is a wait, not a failure");
  run("UPDATE assembly_subtitle_alignments SET status='running' WHERE id=?",q.id);
  assert.equal(subtitleBurnAlignmentGate(a),"waiting","running alignment is a wait, not a failure");
  const cues=get<{cues_json:string}>("SELECT cues_json FROM assembly_subtitle_tracks WHERE assembly_id=?",a)!.cues_json;
  run("UPDATE assembly_subtitle_tracks SET alignment_mode='speech-aligned' WHERE assembly_id=?",a);
  run("UPDATE assembly_subtitle_alignments SET status='partial',output_cues_hash=? WHERE id=?",subtitleCuesHash(cues),q.id);
  assert.equal(speechAlignmentStatus(a)?.status,"partial");
  assert.equal(subtitleBurnAlignmentGate(a),"blocked");
  assert.equal(getAssemblySubtitleTrack(a)?.alignmentMode,"structured");
  await assert.rejects(()=>ensureSpeechAlignment(a,r),/SPEECH_ALIGNMENT_NOT_CERTIFIED/);
  run("UPDATE assembly_subtitle_alignments SET status='failed',error_json=? WHERE id=?",toJson({code:"SPEECH_TEST",message:"校准失败样例"}),q.id);
  assert.equal(subtitleBurnAlignmentGate(a),"blocked");
  await assert.rejects(()=>ensureSpeechAlignment(a,r),/SPEECH_ALIGNMENT_NOT_CERTIFIED/);
  run("UPDATE assembly_subtitle_alignments SET status='succeeded',error_json=NULL,output_cues_hash=? WHERE id=?",subtitleCuesHash(cues),q.id);
  await ensureSpeechAlignment(a,r);
  assert.equal(subtitleBurnAlignmentGate(a),"ready");
  assert.equal(getAssemblySubtitleTrack(a)?.alignmentMode,"speech-aligned");
});
test("card-only alignment reuse retains evidence; changed spoken timing and in-flight results retain their fences",()=>{
  const {a,r,cues}=fixture(),q=queueSpeechAlignment(a,r);assert(q.ok);
  run("UPDATE assembly_subtitle_alignments SET status='partial',result_json=? WHERE id=?",toJson({matched:1,total:2,evidence:[]}),q.id);
  const next=toJson([...cues,{id:"card",kind:"character",speaker:"苏昭宁",text:"嫡女",startMs:500,endMs:2000}]);
  run("UPDATE assembly_subtitle_tracks SET cues_json=? WHERE assembly_id=?",next,a);
  retainSpeechAlignmentForCharacterUpdate(a,toJson(cues),next);
  assert.equal(speechAlignmentStatus(a)?.status,"partial");assert.equal(queueSpeechAlignment(a,r).id,q.id);
  const changed=toJson([{...cues[0],startMs:800},cues[1]]);
  run("UPDATE assembly_subtitle_tracks SET cues_json=? WHERE assembly_id=?",changed,a);
  retainSpeechAlignmentForCharacterUpdate(a,next,changed);
  assert.equal(speechAlignmentStatus(a)?.status,"superseded");
  run("UPDATE assembly_subtitle_alignments SET status='running',output_cues_hash=NULL WHERE id=?",q.id);
  run("UPDATE assembly_subtitle_tracks SET cues_json=? WHERE assembly_id=?",next,a);
  retainSpeechAlignmentForCharacterUpdate(a,toJson(cues),next);
  assert.equal(applySpeechAlignedSubtitles(a,r,subtitleCuesHash(toJson(cues)),cues,true),false);
});
