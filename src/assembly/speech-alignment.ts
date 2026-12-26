import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fromJson, get, newId, nowIso, projectAssetDir, run, toJson } from "../db.ts";
import { FFMPEG_EXECUTABLE, PYTHON_EXECUTABLE } from "../system-tools.ts";
import { captureObservedProcess, runObservedProcess } from "../runtime/process-watchdog.ts";
import { assertMediaWorkCurrent, withMediaWork } from "../runtime/media-work.ts";
import { assemblyRenderInputVersion, mediaInputFileVersion } from "./render-input-version.ts";
import { matchSpeechCues, SPEECH_ALIGNMENT_VERSION, type CueAlignment, type SpeechWord, type TimedCue } from "./speech-match.ts";
import { parseSilencedetect, snapCuesToSpeech } from "./speech-onsets.ts";

type AlignmentRow = { id:string; assembly_id:string; render_id:string; input_version:string; cues_hash:string;
  output_cues_hash:string|null; cues_json:string; status:string; attempts:number; progress:number; phase:string|null;
  result_json:string|null; error_json:string|null; started_at:string|null; updated_at:string };
type Source = { id:string; assembly_id:string; output_path:string; duration_ms:number; source_input_version:string };
export const subtitleCuesHash = (json:string) => {
  const ordered=(value:unknown):unknown=>Array.isArray(value)?value.map(ordered):value && typeof value==="object"
    ?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,ordered(item)])):value;
  let canonical=json;try {canonical=JSON.stringify(ordered(JSON.parse(json)));}catch{ /* Invalid inputs retain a distinct fence. */ }
  return createHash("sha256").update(canonical).digest("hex");
};
/** 用 ffmpeg 的静音检测得到"有人声"的区间，用来校准字幕起点/收尾。 */
async function detectSpeechRegions(sourcePath: string, durationMs: number) {
  const result = await captureObservedProcess(FFMPEG_EXECUTABLE,
    ["-hide_banner", "-nostats", "-i", sourcePath, "-af", "silencedetect=noise=-35dB:d=0.25", "-f", "null",
      process.platform === "win32" ? "NUL" : "/dev/null"], { timeoutMs: 300_000 });
  return parseSilencedetect(String(result.stderr ?? ""), durationMs);
}
/** Recognize an existing saved snapshot restored after an older automatic alignment. */
export function hasSavedManualSubtitleTiming(assemblyId:string):boolean {
  const track=get<{cues_json:string;source_render_id:string;alignment_mode:string;updated_at:string}>("SELECT cues_json,source_render_id,alignment_mode,updated_at FROM assembly_subtitle_tracks WHERE assembly_id=?",assemblyId);
  if(!track)return false;
  if(track.alignment_mode==="manual")return true;
  const previous=get<AlignmentRow & {finished_at:string|null}>("SELECT * FROM assembly_subtitle_alignments WHERE assembly_id=? AND render_id=? ORDER BY rowid DESC LIMIT 1",assemblyId,track.source_render_id);
  return Boolean(previous && ["succeeded","partial"].includes(previous.status) && previous.finished_at
    && track.updated_at>previous.finished_at && previous.output_cues_hash && previous.output_cues_hash!==previous.cues_hash
    && subtitleCuesHash(track.cues_json)===previous.cues_hash);
}
function sourceVersion(renderId:string): {source:Source;version:string}|null {
  const source=get<Source>("SELECT * FROM assembly_renders WHERE id=? AND status='succeeded'",renderId);
  if(!source?.output_path || !existsSync(source.output_path) || source.source_input_version!==assemblyRenderInputVersion(source.assembly_id))return null;
  return {source,version:subtitleCuesHash(toJson([SPEECH_ALIGNMENT_VERSION,source.id,source.source_input_version,
    mediaInputFileVersion(source.output_path),process.env.KERNEL_SPEECH_MODEL_PATH??"unconfigured",
    process.env.KERNEL_SPEECH_MODEL_PATH?mediaInputFileVersion(join(process.env.KERNEL_SPEECH_MODEL_PATH,"model.bin")):null]))};
}
/** A visual card edit cannot invalidate completed calibration of unchanged spoken cues. */
export function retainSpeechAlignmentForCharacterUpdate(assemblyId:string, before:string, after:string) {
  const spoken=(json:string)=>subtitleCuesHash(toJson(fromJson<TimedCue[]>(json,[]).filter(c=>c.kind!=="character")));
  if(spoken(before)!==spoken(after))return;
  const track=get<{source_render_id:string}>("SELECT source_render_id FROM assembly_subtitle_tracks WHERE assembly_id=?",assemblyId);
  if(!track)return;
  const row=get<AlignmentRow>("SELECT * FROM assembly_subtitle_alignments WHERE assembly_id=? AND render_id=? ORDER BY rowid DESC LIMIT 1",assemblyId,track.source_render_id);
  if(!row || !["succeeded","partial"].includes(row.status) || sourceVersion(row.render_id)?.version!==row.input_version)return;
  const previous=subtitleCuesHash(before);
  if(previous!==row.cues_hash && previous!==row.output_cues_hash)return;
  run("UPDATE assembly_subtitle_alignments SET output_cues_hash=? WHERE id=? AND status=? AND cues_hash=?",
    subtitleCuesHash(after),row.id,row.status,row.cues_hash);
}
export function speechAlignmentStatus(assemblyId:string) {
  const track=get<{cues_json:string;source_render_id:string}>("SELECT cues_json,source_render_id FROM assembly_subtitle_tracks WHERE assembly_id=?",assemblyId);
  if(!track)return null;
  const row=get<AlignmentRow>("SELECT * FROM assembly_subtitle_alignments WHERE assembly_id=? AND render_id=? ORDER BY rowid DESC LIMIT 1",assemblyId,track.source_render_id);
  if(!row)return null;
  const hash=subtitleCuesHash(track.cues_json), current=(hash===row.cues_hash || hash===row.output_cues_hash)
    && sourceVersion(row.render_id)?.version===row.input_version;
  const result=fromJson<{matched:number;total:number;evidence:Array<{cueId:string;matched:boolean;reason?:string}>}|null>(row.result_json,null);
  return {id:row.id,status:current?row.status:"superseded",progress:row.progress,phase:row.phase,
    matched:result?.matched??0,total:result?.total??0,
    unresolved:result?.evidence.filter(e=>!e.matched)??[],error:fromJson<{code:string;message:string}|null>(row.error_json,null)};
}

/**
 * Whether a subtitle render may start now. A still-running alignment is a
 * WAIT, not a certification failure: an earlier pipeline tick can observe it
 * while the background alignment worker is legitimately still processing.
 */
export function subtitleBurnAlignmentGate(assemblyId: string): "ready" | "waiting" | "blocked" {
  const alignment = speechAlignmentStatus(assemblyId);
  if (!alignment) return "ready";
  if (alignment.status === "succeeded") return "ready";
  if (alignment.status === "queued" || alignment.status === "running") return "waiting";
  return hasSavedManualSubtitleTiming(assemblyId) ? "ready" : "blocked";
}

export function queueSpeechAlignment(assemblyId:string, renderId:string, retry=false) {
  const bound=sourceVersion(renderId);
  const track=get<{cues_json:string;status:string;alignment_mode:string}>("SELECT cues_json,status,alignment_mode FROM assembly_subtitle_tracks WHERE assembly_id=?",assemblyId);
  if(!bound || bound.source.assembly_id!==assemblyId || !track)return {ok:false as const,error:"请先完成当前剪辑版本的无字幕总装"};
  if(track.status==="running")return {ok:false as const,error:"字幕正在烧录，请完成后再校准"};
  // A saved manual timeline is authoritative until the user explicitly asks to align it.
  if(!retry && hasSavedManualSubtitleTiming(assemblyId))return {ok:true as const,id:"",skipped:true as const};
  const current=speechAlignmentStatus(assemblyId);
  if(current && ["succeeded","partial"].includes(current.status) && !retry)return {ok:true as const,id:current.id};
  const hash=subtitleCuesHash(track.cues_json);
  const prior=get<AlignmentRow>("SELECT * FROM assembly_subtitle_alignments WHERE assembly_id=? AND input_version=? AND cues_hash=?",assemblyId,bound.version,hash);
  if(prior) {
    if(retry && ["failed","partial","superseded"].includes(prior.status))run("UPDATE assembly_subtitle_alignments SET status='queued',attempts=0,error_json=NULL,progress=0,updated_at=? WHERE id=?",nowIso(),prior.id);
    return {ok:true as const,id:prior.id};
  }
  run("UPDATE assembly_subtitle_alignments SET status='superseded',finished_at=?,updated_at=? WHERE assembly_id=? AND status='queued'",nowIso(),nowIso(),assemblyId);
  const id=newId("sal"),now=nowIso();
  run(`INSERT INTO assembly_subtitle_alignments (id,assembly_id,render_id,input_version,cues_hash,cues_json,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,'queued',?,?)`,id,assemblyId,renderId,bound.version,hash,track.cues_json,now,now);
  // Hosts without an installed runtime must expose that limitation immediately,
  // rather than holding all subtitle burns behind an unserviceable queue.
  if(!process.env.KERNEL_SPEECH_MODEL_PATH?.trim())run("UPDATE assembly_subtitle_alignments SET status='failed',error_json=?,finished_at=? WHERE id=?",
    toJson({code:"SPEECH_MODEL_MISSING",message:"本地语音校准模型未配置；原字幕时间保留，可配置后点击按声音校准"}),now,id);
  return {ok:true as const,id};
}
function inputsCurrent(row:AlignmentRow) {
  const track=get<{cues_json:string;source_render_id:string;alignment_mode:string}>("SELECT cues_json,source_render_id,alignment_mode FROM assembly_subtitle_tracks WHERE assembly_id=?",row.assembly_id);
  return track?.alignment_mode!=="manual" && track?.source_render_id===row.render_id && subtitleCuesHash(track.cues_json)===row.cues_hash && sourceVersion(row.render_id)?.version===row.input_version;
}
export function recoverInterruptedSpeechAlignments() {
  return Number(run(`UPDATE assembly_subtitle_alignments SET status=CASE WHEN attempts<2 THEN 'queued' ELSE 'failed' END,
    error_json=?,phase='执行中断，按原输入有限接回',updated_at=?,started_at=NULL
    WHERE status='running' AND NOT EXISTS(SELECT 1 FROM media_work_runs m WHERE m.status='running'
      AND m.kind='subtitle-alignment' AND m.target_id=assembly_subtitle_alignments.assembly_id)`,
    toJson({code:"SPEECH_INTERRUPTED",message:"原执行进程已结束；最多自动接回两次，可点击按声音校准重试"}),nowIso()).changes);
}
const executing=new Map<string,Promise<void>>();
let speechLane:Promise<void>=Promise.resolve();
async function execute(row:AlignmentRow):Promise<void> {
  if(executing.has(row.id))return executing.get(row.id)!;
  const promise=speechLane.catch(()=>{}).then(async()=>{
    let startedAt:string|null=null;
    try {
      await withMediaWork("subtitle-alignment",row.assembly_id,`${row.input_version}:${row.cues_hash}`,async progress=>{
        if(!inputsCurrent(row)) {run("UPDATE assembly_subtitle_alignments SET status='superseded',finished_at=? WHERE id=?",nowIso(),row.id);return;}
        startedAt=nowIso();
        if(Number(run("UPDATE assembly_subtitle_alignments SET status='running',attempts=attempts+1,started_at=?,updated_at=? WHERE id=? AND status='queued'",startedAt,startedAt,row.id).changes)!==1)return;
        const source=sourceVersion(row.render_id)!.source;
        const drama=get<{drama_id:string}>("SELECT e.drama_id FROM assemblies a JOIN episodes e ON e.id=a.episode_id WHERE a.id=?",row.assembly_id)!;
        const folder=join(projectAssetDir(drama.drama_id),"subtitle-speech",row.id);
        mkdirSync(folder,{recursive:true});
        const audio=join(folder,"audio.wav"),output=join(folder,"words.json"),prompt=join(folder,"prompt.txt");
        const cues=fromJson<TimedCue[]>(row.cues_json,[]);
        // Kept for CLI compatibility only. Do not turn this into Whisper's
        // initial_prompt: full cue text is echoed as hallucinated sentences on
        // quiet/BGM-heavy audio and corrupts the word timeline.
        writeFileSync(prompt,"请用简体中文转写。的"+cues.filter(c=>c.kind!=="character").map(c=>c.text).join(" ").slice(0,1600),"utf8");
        const report=(phase:string,value:number)=>{progress(phase,value);run("UPDATE assembly_subtitle_alignments SET progress=?,phase=?,updated_at=? WHERE id=? AND status='running' AND started_at=?",value,phase,nowIso(),row.id,startedAt);};
        const model=process.env.KERNEL_SPEECH_MODEL_PATH?.trim();
        let matched: { cues: TimedCue[]; evidence: CueAlignment[]; matched: number; total: number } | null = null;
        if (model && existsSync(join(model,"model.bin"))) {
          report("提取整片声音，保留原视频",.01);
          await runObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-y","-i",source.output_path,"-vn","-ac","1","-ar","16000","-c:a","pcm_s16le",audio],{timeoutMs:120000,idleTimeoutMs:120000,resourceUnits:1});
          let buffer="";
          await runObservedProcess(process.env.KERNEL_SPEECH_PYTHON_PATH?.trim()||PYTHON_EXECUTABLE,
            [resolve(import.meta.dirname,"../../scripts/subtitle-speech.py"),"--model",model,"--audio",audio,"--output",output,"--prompt",prompt],
            {timeoutMs:900000,idleTimeoutMs:240000,resourceUnits:1,env:{...process.env,PYTHONIOENCODING:"utf-8"},onOutput:chunk=>{
              buffer+=String(chunk);let end:number;while((end=buffer.indexOf("\n"))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);
                let state:{phase:string;progress:number};try {state=JSON.parse(line);}catch{continue;}
                if(Number.isFinite(state.progress))report(String(state.phase),state.progress*.95);
              }
            }});
          const transcript=JSON.parse(readFileSync(output,"utf8")) as {words:SpeechWord[]};
          if(!Array.isArray(transcript.words))throw new Error("语音识别结果缺少实际词时间");
          matched = matchSpeechCues(cues,transcript.words,source.duration_ms);
          if (matched.matched < matched.total || matched.evidence.some(item => item.matched)) {
            // Whisper's whole-file pass can merge a short line (for example a
            // broadcast announcement) into the following speech with a bad
            // timestamp. Re-transcribe ONLY the unresolved cue from a short
            // window around its current time, with that cue's own text as the
            // pass-specific initial_prompt, then feed those words back through
            // the same phonetic local matcher. Never apply the prompt to the
            // whole-episode pass (it causes sentence echo/hallucination).
            const rechecked = new Set<string>();
            let nextCueIds = matched.evidence.filter(item => !item.matched).map(item => item.cueId);
            let recovered = 0;
            // A cue's saved time can be wrong by more than the ±12s matcher
            // window (for example "下一世..." was at 82s while its SH006 shot
            // audio actually ends at 72s). Use the shot's EDL time range as the
            // authoritative widened search window for targeted recognition.
            const shotRanges = new Map<string, { startMs: number; endMs: number }>();
            try {
              const assemblyRow = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", row.assembly_id);
              const edl = fromJson<{ clips?: Array<{ shotId?: string; sourceInMs?: number; sourceOutMs?: number; speed?: number }> }>(
                assemblyRow?.edl_json ?? "{}", { clips: [] });
              let cursorMs = 0;
              for (const clip of edl.clips ?? []) {
                const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
                const duration = Math.max(0, (Number(clip.sourceOutMs ?? 0) - Number(clip.sourceInMs ?? 0)) / speed);
                if (typeof clip.shotId === "string") {
                  const previous = shotRanges.get(clip.shotId);
                  if (previous) previous.endMs = Math.max(previous.endMs, cursorMs + duration);
                  else shotRanges.set(clip.shotId, { startMs: cursorMs, endMs: cursorMs + duration });
                }
                cursorMs += duration;
              }
            } catch { /* use the cue-centered window when EDL is unavailable */ }
            // Pass 1 fixes unresolved cues. Its correction can reveal a second
            // bad match: E11's "成功了！" had been matched to an ASR hallucination
            // stretching across the broadcast. Once the broadcast moved to its
            // real 78.04–81.46s, that old interval overlapped it. Recheck newly
            // overlapping cues too, keeping their retry window outside the
            // already-confirmed neighbour.
            for (let round = 0; round < 3; round += 1) {
              let queued = nextCueIds.filter(id => !rechecked.has(id));
              nextCueIds = [];
              if (!queued.length) {
                const spoken = matched.cues.filter(cue => cue.kind !== "character")
                  .slice().sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
                const conflicts = new Set<string>();
                for (let i = 1; i < spoken.length; i += 1) {
                  const left = spoken[i - 1], right = spoken[i];
                  if (Math.min(left.endMs, right.endMs) - Math.max(left.startMs, right.startMs) > 120) {
                    conflicts.add(left.id); conflicts.add(right.id);
                  }
                }
                queued = [...conflicts].filter(id => !rechecked.has(id));
              }
              if (!queued.length) break;
              for (let index = 0; index < queued.length; index += 1) {
                const cue = matched.cues.find(candidate => candidate.id === queued[index]);
                if (!cue) continue;
                const wasMatched = Boolean(matched.evidence.find(item => item.cueId === cue.id)?.matched);
                rechecked.add(cue.id);
                let windowStartMs = Math.max(0, cue.startMs - 6_000);
                let windowEndMs = Math.min(source.duration_ms, cue.endMs + 8_000);
                const cueShotId = (cue as TimedCue & { shotId?: string }).shotId;
                const shotRange = cueShotId ? shotRanges.get(cueShotId) : undefined;
                if (shotRange) {
                  windowStartMs = Math.max(0, shotRange.startMs - 800);
                  windowEndMs = Math.min(source.duration_ms, shotRange.endMs + 800);
                }
                if (wasMatched) {
                  for (const other of matched.cues) {
                    if (other.id === cue.id || other.kind === "character") continue;
                    const overlap = Math.min(cue.endMs, other.endMs) - Math.max(cue.startMs, other.startMs);
                    if (overlap <= 120) continue;
                    if (other.startMs > cue.startMs) windowEndMs = Math.min(windowEndMs, other.startMs - 40);
                    else if (other.endMs < cue.endMs) windowStartMs = Math.max(windowStartMs, other.endMs + 40);
                  }
                }
                if (windowEndMs - windowStartMs < 700) continue;
                const cueAudio = join(folder, `cue-${row.id}-r${round}-${index}.wav`);
                const cueOutput = join(folder, `cue-${row.id}-r${round}-${index}.json`);
                try {
                  report(`局部复核字幕 ${index + 1}/${queued.length}`, .95);
                  await runObservedProcess(FFMPEG_EXECUTABLE,
                    ["-v","error","-y","-ss",(windowStartMs / 1000).toFixed(3),"-t",((windowEndMs - windowStartMs) / 1000).toFixed(3),
                      "-i",audio,"-ac","1","-ar","16000","-c:a","pcm_s16le",cueAudio],
                    {timeoutMs:120000,idleTimeoutMs:120000,resourceUnits:1});
                  const recognize = async (noVad: boolean) => {
                    const targetOutput = noVad ? cueOutput.replace(/\.json$/u, "-novad.json") : cueOutput;
                    await runObservedProcess(process.env.KERNEL_SPEECH_PYTHON_PATH?.trim()||PYTHON_EXECUTABLE,
                      [resolve(import.meta.dirname,"../../scripts/subtitle-speech.py"),"--model",model,"--audio",cueAudio,
                        "--output",targetOutput,"--prompt",prompt,"--initial-prompt",cue.text,
                        ...(noVad ? ["--no-vad"] : [])],
                      {timeoutMs:240000,idleTimeoutMs:120000,resourceUnits:1 });
                    const targeted = JSON.parse(readFileSync(targetOutput,"utf8")) as {words?:SpeechWord[]};
                    if (!Array.isArray(targeted.words)) return undefined;
                    const localizedWords = targeted.words.map(word => ({ ...word,
                      start: word.start + windowStartMs / 1000, end: word.end + windowStartMs / 1000 }));
                    const localized = matchSpeechCues([cue],localizedWords,source.duration_ms);
                    return localized.matched === 1 ? localized : undefined;
                  };
                  // VAD is good for the whole episode but can delete short
                  // shouts and soft dying words. Retry the same short window
                  // with VAD disabled before declaring this cue unresolvable.
                  let localized = await recognize(false);
                  if (!localized) localized = await recognize(true);
                  if (!localized) continue;
                  const found = localized.cues[0];
                  matched.cues = matched.cues.map(candidate => candidate.id === cue.id ? found : candidate);
                  const evidenceIndex = matched.evidence.findIndex(item => item.cueId === cue.id);
                  if (evidenceIndex >= 0) matched.evidence[evidenceIndex] = localized.evidence[0];
                  matched.matched = matched.evidence.filter(item => item.matched).length;
                  recovered += 1;
                } catch (error) {
                  // Keep the primary partial result; a failed fallback must not
                  // discard nine correctly aligned cues.
                  console.error("[字幕时间校准] 未匹配字幕局部复核失败", cue.id, error);
                } finally {
                  rmSync(cueAudio,{force:true});
                }
              }
            }
            if (recovered > 0) report(`局部复核找回 ${recovered} 条字幕`, .96);
          }
        } else {
          report("没有本地语音模型，改用静音检测校准时间",.5);
        }
        // 静音检测校准：把落进静音的字幕挪到说话起点、把尾巴收回到说话结束。
        // 不依赖语音模型，任何机器都能用；移位上限 2 秒，避免甩到别的句子。
        let calibrated = matched?.cues ?? cues.map(cue=>({...cue}));
        let calibrationChanged = false;
        try {
          const regions = await detectSpeechRegions(source.output_path, source.duration_ms);
          const snapped = snapCuesToSpeech(calibrated, regions);
          if (snapped.shifted > 0 || snapped.trimmed > 0) {
            calibrated = snapped.cues;
            calibrationChanged = true;
            report(`按静音检测校准了 ${snapped.shifted + snapped.trimmed} 条字幕时间`,.97);
          }
        } catch { /* 静音检测失败时保留原时间 */ }
        if (!matched && !calibrationChanged) {
          run("UPDATE assembly_subtitle_alignments SET status='failed',error_json=?,finished_at=?,updated_at=? WHERE id=? AND status='running' AND started_at=?",
            toJson({ code: "SPEECH_MODEL_MISSING", message: "本地语音模型未安装，静音检测也未能校准（音频不可解析或没有可用人声）；原字幕时间保留" }),
            nowIso(), nowIso(), row.id, startedAt);
          rmSync(audio,{force:true});
          return;
        }
        assertMediaWorkCurrent();
        if(!inputsCurrent(row)){run("UPDATE assembly_subtitle_alignments SET status='superseded',finished_at=? WHERE id=? AND started_at=?",nowIso(),row.id,startedAt);return;}
        const {applySpeechAlignedSubtitles}=await import("./subtitles.ts");
        assertMediaWorkCurrent();
        if(!inputsCurrent(row) || !applySpeechAlignedSubtitles(row.assembly_id,row.render_id,row.cues_hash,calibrated,Boolean(matched && matched.matched>0))) {
          run("UPDATE assembly_subtitle_alignments SET status='superseded',finished_at=? WHERE id=? AND started_at=?",nowIso(),row.id,startedAt);return;
        }
        const finalCues=get<{cues_json:string}>("SELECT cues_json FROM assembly_subtitle_tracks WHERE assembly_id=?",row.assembly_id)!;
        const summary = matched ?? { matched: 0, total: calibrated.filter(cue => cue.kind !== "character").length };
        run("UPDATE assembly_subtitle_alignments SET status=?,progress=1,phase=?,result_json=?,output_cues_hash=?,finished_at=?,updated_at=? WHERE id=? AND status='running' AND started_at=?",
          summary.matched===summary.total?"succeeded":"partial",`已校准 ${summary.matched}/${summary.total} 条`+(matched && matched.matched>0 ? "" : "（静音检测）"),
          toJson({...summary,cues:undefined,wordsPath:output}),subtitleCuesHash(finalCues.cues_json),nowIso(),nowIso(),row.id,startedAt);
        rmSync(audio,{force:true});
      });
    } catch(error) {
      const code=(error as {code?:string}).code??"SPEECH_ALIGNMENT_FAILED";
      if(code==="MEDIA_WORK_BUSY")return;
      const transient=["PROCESS_TIMEOUT","PROCESS_STALLED","SPEECH_INTERRUPTED"].includes(code);
      run("UPDATE assembly_subtitle_alignments SET status=CASE WHEN ? AND attempts<2 THEN 'queued' ELSE 'failed' END,error_json=?,finished_at=?,updated_at=? WHERE id=? AND status='running' AND started_at=?",
        transient?1:0,toJson({code,message:error instanceof Error?error.message:String(error)}),nowIso(),nowIso(),row.id,startedAt);
    }
  }).finally(()=>executing.delete(row.id));
  speechLane=promise;
  executing.set(row.id,promise);return promise;
}
export async function tickSpeechAlignment() {
  const row=get<AlignmentRow>(`SELECT * FROM assembly_subtitle_alignments WHERE status='queued'
    AND NOT EXISTS(SELECT 1 FROM media_work_runs m WHERE m.status='running' AND m.kind='subtitle-alignment' AND m.target_id=assembly_subtitle_alignments.assembly_id)
    ORDER BY created_at,id LIMIT 1`);
  if(!row)return {did:false};
  await execute(row);return {did:true,id:row.id};
}
/** Download renders wait only for this assembly; unrelated production stays live. */
export async function ensureSpeechAlignment(assemblyId:string,renderId:string) {
  const queued=queueSpeechAlignment(assemblyId,renderId);
  if(!queued.ok)throw new Error(queued.error);
  if("skipped" in queued)return;
  const deadline=Date.now()+960000;
  while(Date.now()<deadline) {
    const row=get<AlignmentRow>("SELECT * FROM assembly_subtitle_alignments WHERE id=?",queued.id)!;
    if(row.status==="succeeded")return;
    if(row.status==="partial"||row.status==="failed") {
      const error=fromJson<{code?:string;message?:string}|null>(row.error_json,null);
      throw new Error(`SPEECH_ALIGNMENT_NOT_CERTIFIED：按声音时间校准未全部通过（${row.status}），不会烧录正式字幕成片。${error?.message ?? ""}`);
    }
    if(row.status==="superseded")throw new Error("校准期间字幕或剪辑已修改，请按当前配置重新导出");
    if(row.status==="queued")await execute(row);
    else await new Promise(resolve=>setTimeout(resolve,500));
  }
  throw new Error("实际语音校准仍在执行，保留原任务，请稍后再次导出");
}
