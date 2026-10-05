// Production is opened read-only. Render queues, resources and all outputs use
// a private snapshot; source videos and packaging files are read without edits.
import assert from 'node:assert/strict';
import {backup,DatabaseSync} from 'node:sqlite';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {parseEnv} from 'node:util';
const sourcePath=process.argv[2];if(!sourcePath)throw Error('Pass the production SQLite path explicitly');
const dir=mkdtempSync(join(tmpdir(),'starforge-e05-picture-tail-'));
const source=new DatabaseSync(sourcePath,{readOnly:true});source.exec('PRAGMA query_only=ON');
await backup(source,join(dir,'kernel.sqlite'));source.close();
const health=await(await fetch('http://127.0.0.1:8788/api/health')).json();
process.env.KERNEL_DATA_DIR=dir;process.env.KERNEL_MEDIA_RESOURCE_DB=join(dir,'isolated-resources.sqlite');
process.env.KERNEL_FFMPEG_PATH=health.systemTools.ffmpeg.executable;
process.env.KERNEL_FFPROBE_PATH=health.systemTools.ffprobe.executable;
for(const key of ['KERNEL_BACKGROUND_AUTOMATION_ENABLED','KERNEL_DISTRIBUTION_AUTOMATION_ENABLED','KERNEL_JIMENG_AUTO_TAKEOVER'])process.env[key]='0';
// Read only the packaging path from the environment, never copy credentials.
const config=parseEnv(readFileSync('C:/Starforge/shared/production.env','utf8'));
if(config.KERNEL_DISTRIBUTION_POSTERS_DIR)process.env.KERNEL_DISTRIBUTION_POSTERS_DIR=config.KERNEL_DISTRIBUTION_POSTERS_DIR;
process.env.KERNEL_BGM_DIR=config.KERNEL_BGM_DIR??join(dirname(sourcePath),'assets','bgm');
globalThis.fetch=async()=>{throw Error('No provider or production HTTP calls allowed in validation');};
const {db,get,run}=await import('../src/db.ts');
const id='asm_jwzEwttj';
// Other copied queues are held only inside this disposable database.
run("UPDATE assembly_renders SET status='paused' WHERE status IN ('queued','running')");
run("UPDATE assembly_subtitle_tracks SET status='paused' WHERE status IN ('queued','running') AND assembly_id<>?",id);
const original=get('SELECT * FROM assemblies WHERE id=?',id);
if(original.bgm_custom_path){
 const project=get('SELECT drama_id FROM episodes WHERE id=?',original.episode_id).drama_id;
 const bgmDir=join(dir,'projects',project,'assets','bgm',id);mkdirSync(bgmDir,{recursive:true});
 const target=join(bgmDir,basename(original.bgm_custom_path));copyFileSync(original.bgm_custom_path,target);
 assert(readFileSync(target).equals(readFileSync(original.bgm_custom_path)));
 run('UPDATE assemblies SET bgm_custom_path=? WHERE id=?',target,id);
}
const track=get('SELECT * FROM assembly_subtitle_tracks WHERE assembly_id=?',id);
assert(track&&track.status==='succeeded','Expected current original completed subtitle track');
const {runQc,queueAssemblyRender,tickAssemblyRender}=await import('../src/assembly/assembly.ts');
const {saveAssemblySubtitles,queueAssemblySubtitleRender,tickAssemblySubtitleRender}=await import('../src/assembly/subtitles.ts');
const {captureObservedProcess}=await import('../src/runtime/process-watchdog.ts');
const {FFMPEG_EXECUTABLE,FFPROBE_EXECUTABLE}=await import('../src/system-tools.ts');
const {resolveMergeInputs,queueRecapRender,tickRecapRender}=await import('../src/assembly/recap.ts');
const evidence={at:new Date().toISOString(),directory:dir,productionReadOnly:true,productionWrites:0,providerCalls:0,assemblyId:id};
try{
 assert.equal((await runQc(id)).ok,true);
 const queued=await queueAssemblyRender(id);assert(queued.ok,JSON.stringify(queued));
 console.log(JSON.stringify({stage:'master',directory:dir,renderId:queued.render.id}));
 assert.equal((await tickAssemblyRender()).status,'succeeded');
 const master=get('SELECT * FROM assembly_renders WHERE id=?',queued.render.id);
 // Packaging identity includes the release's static template path. Rebuild only
 // E05 packaging in this snapshot, retaining the same sources and user settings.
 run("UPDATE assembly_recaps SET status='paused' WHERE status IN ('queued','running')");
 for(const [enabled,kind]of [[original.include_recap,'recap'],[original.include_preview,'preview']])if(enabled){
  const prior=get('SELECT * FROM assembly_recaps WHERE episode_id=? AND kind=?',original.episode_id,kind);
  const queue=queueRecapRender(original.episode_id,kind,JSON.parse(prior.config_json));assert(queue.ok,JSON.stringify(queue));
  assert.equal((await tickRecapRender()).status,'succeeded');
  const current=get('SELECT * FROM assembly_recaps WHERE id=?',prior.id);
  assert.deepEqual(JSON.parse(current.source_manifest_json).assetIds,JSON.parse(prior.source_manifest_json).assetIds);
  assert.deepEqual(JSON.parse(current.source_manifest_json).bgm,JSON.parse(prior.source_manifest_json).bgm);
  assert.equal(JSON.parse(current.source_manifest_json).coverPath,JSON.parse(prior.source_manifest_json).coverPath);
  assert.deepEqual(JSON.parse(current.config_json),JSON.parse(prior.config_json));
 }
 const cues=JSON.parse(track.cues_json),style=JSON.parse(track.style_json);
 assert.equal(saveAssemblySubtitles(id,{cues,style}).ok,true);
 assert.equal(get('SELECT source_render_id FROM assembly_subtitle_tracks WHERE id=?',track.id).source_render_id,master.id);
 const subtitleQueue=queueAssemblySubtitleRender(id);assert.equal(subtitleQueue.ok,true,JSON.stringify(subtitleQueue));
 console.log(JSON.stringify({stage:'subtitles',master:master.output_path}));
 assert.equal((await tickAssemblySubtitleRender()).status,'succeeded');
 const subtitle=get('SELECT * FROM assembly_subtitle_tracks WHERE id=?',track.id);
 assert.deepEqual(JSON.parse(subtitle.cues_json),cues);assert.deepEqual(JSON.parse(subtitle.style_json),style);
 assert.equal(get('SELECT edl_json FROM assemblies WHERE id=?',id).edl_json,original.edl_json);
 const results=[];
 for(const [kind,path]of [['master',master.output_path],['subtitles',subtitle.output_path]]){
  const probe=JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,['-v','error','-show_streams','-show_format','-of','json',path],{timeoutMs:30000})).stdout);
  const video=probe.streams.find(s=>s.codec_type==='video'),audio=probe.streams.find(s=>s.codec_type==='audio');
  assert(Math.abs(Number(video.duration)-Number(audio.duration))<.4,`${kind} stream duration mismatch`);
  await captureObservedProcess(FFMPEG_EXECUTABLE,['-v','error','-y','-i',path,'-vf','fps=1/10:start_time=5,scale=224:-1,tile=3x4','-frames:v','1',join(dir,kind+'-sheet.jpg')],{timeoutMs:30000});
  results.push({kind,path,videoSeconds:Number(video.duration),audioSeconds:Number(audio.duration),width:video.width,height:video.height});
 }
 evidence.masterRenderId=master.id;evidence.results=results;evidence.edlUnchanged=true;evidence.cuesAndStyleUnchanged=true;
 evidence.packaging=resolveMergeInputs(id,original.episode_id,get('SELECT ord FROM episodes WHERE id=?',original.episode_id).ord);
 writeFileSync(join(dir,'evidence.json'),JSON.stringify(evidence,null,2));console.log(JSON.stringify(evidence));
}finally{db.close();}
