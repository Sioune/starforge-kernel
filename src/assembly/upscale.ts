import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { mkdir, open, unlink } from "node:fs/promises";
import { get, newId, nowIso, projectAssetDir, run, toJson } from "../db.ts";
import { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE } from "../system-tools.ts";
import { captureObservedProcess } from "../runtime/process-watchdog.ts";
import { assertMediaWorkCurrent, withMediaWork } from "../runtime/media-work.ts";
import { assemblySubtitleRenderInputVersion, getAssemblySubtitleTrack, assemblyFeatureContentVersion,
  assemblyFeatureExportVersion, assemblySubtitleFeatureInputVersion, renderAssemblyFeatureExport } from "./subtitles.ts";
import { ensureAssemblyFeatureMaster } from "./assembly.ts";
import { assemblyDeliveryMode, acceptedUpscaleUpload, episodeUsesSampleVideo, receiptFileCurrent,
  readUpscaleState, writeUpscaleState, upscaleUploadFeature, type AssemblyDeliveryMode } from "./upscale-state.ts";
import { mediaInputFileVersion } from "./render-input-version.ts";
import { resolveMergeInputs } from "./recap.ts";
import { resizeAssemblyCanvas } from "./subtitle-layout.ts";
import { assemblyBgmSettings, assertFeatureSoundtrackPlan, featureSoundtrackPlan } from "./upscale-soundtrack.ts";
import { renderUpscaledFinal } from "./upscale-final-render.ts";
import { withAssemblyStatusReads } from "./status-read-context.ts";
import { currentFeatureDownload, prepareFeatureDownload } from "./feature-download.ts";

export class UpscaleError extends Error {
  code: string; status: number;
  constructor(code: string, message: string, status = 409) { super(message); this.code=code; this.status=status; }
}
export function assemblyUpscaleInfo(id: string) {
  return withAssemblyStatusReads(() => {
  const mode = assemblyDeliveryMode(id);
  const stored = readUpscaleState(id), feature = receiptFileCurrent(stored.feature) ? stored.feature : undefined,
    upload = acceptedUpscaleUpload(id);
  const track = getAssemblySubtitleTrack(id);
  const finalReady = Boolean(mode === "upscale" && upload && track?.outputRole === "final" && track.files.video);
  const assembly=get<{episode_id:string;ord:number}>("SELECT a.episode_id,e.ord FROM assemblies a JOIN episodes e ON e.id=a.episode_id WHERE a.id=?",id);
  const merge=finalReady && assembly ? resolveMergeInputs(id,assembly.episode_id,assembly.ord,"packaging") : undefined;
  let featureConfigStale=true;
  try{featureConfigStale=!feature || feature.exportVersion!==assemblyFeatureExportVersion(id);}catch{ /* Surface errors during the explicit export. */ }
  const exportRun=get<{status:string;phase:string;progress:number;error:string|null}>(
    "SELECT status,phase,progress,error FROM media_work_runs WHERE kind='upscale-feature-export' AND target_id=? ORDER BY created_at DESC LIMIT 1",id);
  return { mode, feature: feature ? { id: feature.id, fileName: basename(feature.path), width: feature.width,
    height: feature.height, durationMs: feature.durationMs, createdAt: feature.createdAt } : null,
    featureStale: Boolean(stored.feature && !feature),
    featureSoundtrackStale: Boolean(feature && featureSoundtrackPlan(id,feature)),
    featureConfigStale, featureExport:exportRun ?? null,
    upload: upload ? { fileName: upload.name, width: upload.width, height: upload.height,
      durationMs: upload.durationMs, createdAt: upload.createdAt } : null,
    uploadStale: Boolean(stored.upload && !upload), finalReady,
    final: finalReady && upload ? {width:upload.width,height:upload.height,
      durationMs:upload.durationMs+(merge?.lead?.durationMs ?? 0)+(merge?.tail?.durationMs ?? 0)} : null };
  });
}
export function setAssemblyDeliveryMode(id: string, mode: AssemblyDeliveryMode) {
  const row = get<{ episode_id: string }>("SELECT episode_id FROM assemblies WHERE id=?", id);
  if (!row) throw new UpscaleError("ASSEMBLY_NOT_FOUND", "总装不存在", 404);
  if (mode !== "direct" && mode !== "upscale") throw new UpscaleError("DELIVERY_MODE_INVALID", "未知总装模式", 400);
  if (mode === "direct" && episodeUsesSampleVideo(row.episode_id)) throw new UpscaleError("SAMPLE_UPSCALE_REQUIRED", "优选视频包含 Seedance 2.5 480P 样片，应先输出正片并超分，再总装正式成片");
  if (get("SELECT id FROM assembly_renders WHERE assembly_id=? AND status IN ('queued','running')", id)
    || get("SELECT id FROM assembly_subtitle_tracks WHERE assembly_id=? AND status IN ('queued','running')", id))
    throw new UpscaleError("ASSEMBLY_BUSY", "总装正在排队或渲染，请完成后再更改模式");
  if (mode === "upscale" && assemblyDeliveryMode(id) !== mode) {
    const canvas=get<{canvas_width:number;canvas_height:number}>("SELECT canvas_width,canvas_height FROM assemblies WHERE id=?",id)!;
    const ratio=canvas.canvas_width/canvas.canvas_height;
    resizeAssemblyCanvas(id, ratio>=1?Math.round(480*ratio/2)*2:480,ratio>=1?480:Math.round(480/ratio/2)*2);
    run("UPDATE assemblies SET include_bgm=1 WHERE id=?",id);
  }
  run("UPDATE assemblies SET delivery_mode=?,updated_at=? WHERE id=?", mode, nowIso(), id);
  return assemblyUpscaleInfo(id);
}
export function assemblyFeatureFile(id: string, featureId: string, preview = false) {
  const stored = readUpscaleState(id).feature;
  const feature = receiptFileCurrent(stored) ? stored : undefined;
  if (assemblyDeliveryMode(id) !== "upscale" || !feature || feature.id !== featureId)
    throw new UpscaleError("UPSCALE_FEATURE_UNAVAILABLE", "该待超分正片文件不存在或已被替换，请刷新后选择可用文件", 409);
  if(featureSoundtrackPlan(id,feature))
    throw new UpscaleError("UPSCALE_FEATURE_SOUNDTRACK_STALE", "待超分正片尚未使用当前配乐，请点击更新配乐并下载待超分正片", 409);
  if(feature.exportVersion ? feature.exportVersion!==assemblyFeatureExportVersion(id)
    : feature.inputVersion!==assemblySubtitleFeatureInputVersion(id))
    throw new UpscaleError("UPSCALE_FEATURE_CONFIG_STALE","待超分正片尚未使用当前剪辑、字幕或配乐，请点击下载按最新配置导出",409);
  // Super-resolution must receive the original production source, never the
  // lossy playback proxy, even when a proxy was cached by an earlier release.
  if(!preview)return feature.path;
  const download=currentFeatureDownload(feature);
  if(!download)throw new UpscaleError("UPSCALE_FEATURE_DOWNLOAD_REQUIRED","请点击下载兼容预览版；待超分母版可直接下载，无需再次压缩",409);
  return download;
}

/** Explicit local audio refresh, separate from final packaging. Never reburn video,
 * replace an accepted upload, rerun shots, or dispatch paid generation. */
export async function refreshAssemblyFeatureSoundtrack(id:string,featureId:string) {
  const state=readUpscaleState(id),feature=state.feature;
  if(assemblyDeliveryMode(id)!=="upscale" || !feature || feature.id!==featureId || !receiptFileCurrent(feature))
    throw new UpscaleError("UPSCALE_FEATURE_UNAVAILABLE","待超分正片不可用，请刷新后选择当前正片");
  const assertIdle=()=>{
    if(get("SELECT id FROM assembly_subtitle_tracks WHERE assembly_id=? AND status IN ('queued','running','paused','cancelled')",id))
      throw new UpscaleError("ASSEMBLY_BUSY","原合成任务正在执行、暂停或取消，请先处理原任务");
  };
  assertIdle();
  const plan=assertFeatureSoundtrackPlan(id,feature);
  if(!plan)return assemblyUpscaleInfo(id);
  const bgmVersion=toJson(assemblyBgmSettings(id)),inputVersion=createHash("sha256").update(toJson({
    phase:"pre-upscale-soundtrack-v1",feature,plan})).digest("hex");
  let expectedFeature=feature;
  const guard=()=>{
    assertIdle();
    if(assemblyDeliveryMode(id)!=="upscale" || readUpscaleState(id).feature?.id!==expectedFeature.id
      || !receiptFileCurrent(expectedFeature) || !receiptFileCurrent(plan.source!) || toJson(assemblyBgmSettings(id))!==bgmVersion)
      throw new UpscaleError("ASSEMBLY_INPUT_CHANGED","更新期间正片或配乐已变化，保留原文件；请按当前设置重新更新");
  };
  return withMediaWork("upscale-feature-soundtrack",id,inputVersion,async progress=>{
    guard();
    const attemptId=newId("feature"),stem=basename(feature.path,extname(feature.path)).split("_配乐更新_")[0],
      outputPath=join(dirname(feature.path),`${stem}_配乐更新_${attemptId}.mp4`);
    let published=false;
    try {
      progress("更新待超分正片配乐，复制原画面和字幕",.1);
      const result=await renderUpscaledFinal({uploadPath:feature.path,featureAudioPath:feature.path,
        soundtrackEdit:{sourcePath:plan.source!.path,bgm:plan.bgm.enabled
          ?{path:plan.bgm.path!,volumeDb:plan.bgm.volumeDb,ducking:plan.bgm.ducking}:null},
        lead:null,tail:null,outputPath});
      if(result.width!==feature.width || result.height!==feature.height || Math.abs(result.durationMs-feature.durationMs)>200)
        throw new UpscaleError("UPSCALE_FEATURE_INVALID","配乐更新后的画幅或时长异常，原文件已保留",422);
      progress("检查待超分正片画面和声音",.9);
      await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-i",outputPath,"-map","0:v:0","-map","0:a:0",
        "-f","null",process.platform==="win32"?"NUL":"/dev/null"],{timeoutMs:240_000});
      guard();assertMediaWorkCurrent();
      const {download:_previousDownload,...original}=feature;
      const updated={...original,id:attemptId,inputVersion,path:outputPath,file:mediaInputFileVersion(outputPath),createdAt:nowIso(),
        exportVersion:feature.contentVersion===assemblyFeatureContentVersion(id) ? assemblyFeatureExportVersion(id) : undefined,
        soundtrack:{source:plan.source!,bgm:plan.bgm}};
      guard();assertMediaWorkCurrent();
      const current=readUpscaleState(id),uploadFeature=upscaleUploadFeature(id);
      writeUpscaleState(id,{...current,feature:updated,...(current.upload ? {uploadFeature} : {})});
      expectedFeature=updated;published=true;
      return assemblyUpscaleInfo(id);
    } finally {if(!published)await unlink(outputPath).catch(()=>undefined);}
  },guard);
}

/** One explicit download action prepares the complete current body. Only local
 * render work is permitted here; returned 720P and packaging remain frozen. */
export async function exportLatestAssemblyFeature(id:string, preview = false) {
  if(assemblyDeliveryMode(id)!=="upscale")throw new UpscaleError("UPSCALE_MODE_REQUIRED","请先选择正片超分后总装模式");
  if(get("SELECT id FROM assembly_subtitle_tracks WHERE assembly_id=? AND status IN ('queued','running','paused','cancelled')",id))
    throw new UpscaleError("ASSEMBLY_BUSY","原合成任务正在执行、暂停或取消，请先处理该任务；未重置原任务");
  // Calibration changes subtitle inputs. Finish it before freezing the export's
  // input version so a valid calibration is not mistaken for a concurrent edit.
  if(!acceptedUpscaleUpload(id)) {
    const speechSource=await ensureAssemblyFeatureMaster(id);
    const {prepareRenderedAssemblySubtitles}=await import("./subtitles.ts");
    prepareRenderedAssemblySubtitles(id,speechSource.id);
    const {ensureSpeechAlignment}=await import("./speech-alignment.ts");
    await ensureSpeechAlignment(id,speechSource.id);
  }
  const requested=assemblyFeatureExportVersion(id);
  if(!requested)throw new UpscaleError("ASSEMBLY_NOT_FOUND","总装不存在",404);
  const guard=()=>{
    if(assemblyDeliveryMode(id)!=="upscale" || assemblyFeatureExportVersion(id)!==requested)
      throw new UpscaleError("ASSEMBLY_INPUT_CHANGED","导出期间剪辑、字幕或BGM已变化，原文件保留；请按最新配置再次下载");
    if(get("SELECT id FROM assembly_subtitle_tracks WHERE assembly_id=? AND status IN ('queued','running','paused','cancelled')",id))
      throw new UpscaleError("ASSEMBLY_BUSY","原合成任务正在执行、暂停或取消，请先处理该任务；未重置原任务");
  };
  await withMediaWork("upscale-feature-export",id,requested,async progress=>{
    guard();
    const feature=readUpscaleState(id).feature;
    if(receiptFileCurrent(feature) && feature?.exportVersion===requested){
      progress("检查当前待超分正片的下载格式",.95);
    }else if(receiptFileCurrent(feature) && feature?.contentVersion===assemblyFeatureContentVersion(id)){
      progress("使用当前BGM更新待超分正片",.1);
      await refreshAssemblyFeatureSoundtrack(id,feature!.id);
    }else{
      progress("准备当前剪辑的正片母版",.05);
      const source=await ensureAssemblyFeatureMaster(id);
      guard();progress("按当前字幕、对白与BGM合成正片",.2);
      await renderAssemblyFeatureExport(id,source.id,progress);
    }
    guard();assertMediaWorkCurrent();
    const ready=readUpscaleState(id).feature;
    if(!receiptFileCurrent(ready) || ready?.exportVersion!==requested)
      throw new UpscaleError("UPSCALE_FEATURE_EXPORT_FAILED","最新配置正片尚未完成，原文件保留；未返回旧文件");
    return assemblyUpscaleInfo(id);
  },guard);
  if(preview)await withMediaWork("upscale-feature-preview",id,requested,async progress=>{
    guard();assertMediaWorkCurrent();
    const ready=readUpscaleState(id).feature;
    if(!receiptFileCurrent(ready) || ready?.exportVersion!==requested)
      throw new UpscaleError("UPSCALE_FEATURE_EXPORT_FAILED","最新配置正片尚未完成，请先导出待超分母版");
    const download=await prepareFeatureDownload(ready,join(dirname(ready.path),"download",newId("download"),basename(ready.path)),
      ()=>{guard();assertMediaWorkCurrent();if(readUpscaleState(id).feature?.id!==ready.id)
        throw new UpscaleError("UPSCALE_FEATURE_STALE","原正片已更新，请重新下载");},progress);
    const current=readUpscaleState(id),uploadFeature=upscaleUploadFeature(id);
    writeUpscaleState(id,{...current,feature:{...ready,download},...(current.upload?{uploadFeature}: {})});
    return assemblyUpscaleInfo(id);
  },guard);
  return assemblyUpscaleInfo(id);
}
export type UpscaleUploadSource = File | { path: string; name: string; size: number };

export async function uploadAssemblyUpscale(id: string, featureId: string, source: UpscaleUploadSource) {
  if (!get("SELECT id FROM assemblies WHERE id=?", id)) throw new UpscaleError("ASSEMBLY_NOT_FOUND", "总装不存在", 404);
  if (assemblyDeliveryMode(id) !== "upscale") throw new UpscaleError("UPSCALE_MODE_REQUIRED", "请先选择正片超分后总装模式");
  const feature = readUpscaleState(id).feature;
  if (!feature || !featureId || feature.id !== featureId) throw new UpscaleError("UPSCALE_FEATURE_STALE", "待超分正片记录已更新，请刷新页面后重新上传；无需重新超分");
  const assertEditable = () => {
    if (get("SELECT id FROM assembly_subtitle_tracks WHERE assembly_id=? AND status IN ('queued','running','paused','cancelled')", id))
      throw new UpscaleError("ASSEMBLY_BUSY", "原合成任务正在执行、暂停或取消，请先处理原任务");
    if (assemblyDeliveryMode(id) !== "upscale" || readUpscaleState(id).feature?.id !== feature.id)
      throw new UpscaleError("UPSCALE_FEATURE_STALE", "上传期间已切换正片记录或总装模式，请刷新后重新上传；无需重新超分");
  };
  assertEditable();
  const ext = extname(source.name).toLowerCase();
  if (![".mp4", ".mov", ".mkv", ".webm"].includes(ext)) throw new UpscaleError("UPSCALE_FORMAT_INVALID", "支持 MP4、MOV、MKV、WebM 视频", 415);
  if (!source.size || source.size > 2 * 1024 ** 3) throw new UpscaleError("UPSCALE_SIZE_INVALID", "视频不能为空，且不能超过 2GB", 413);
  const row = get<{ drama_id: string }>("SELECT e.drama_id FROM assemblies a JOIN episodes e ON e.id=a.episode_id WHERE a.id=?", id)!;
  const dir = join(projectAssetDir(row.drama_id), "assembly-upscale", id), path = join(dir, `${newId("upscale")}${ext}`);
  await mkdir(dir, { recursive: true });
  let created = false, persisted = false;
  try {
    const handle=await open(path,"wx"), digest=createHash("sha256");
    created=true;
    try {
      if (source instanceof File) {
        const reader=source.stream().getReader();
        try { while(true) {const chunk=await reader.read();if(chunk.done) break;digest.update(chunk.value);await handle.writeFile(chunk.value);} }
        finally {reader.releaseLock();}
      } else {
        for await (const chunk of createReadStream(source.path)) { digest.update(chunk); await handle.writeFile(chunk); }
      }
    } finally {await handle.close();}
    const sha256=digest.digest("hex"), previousUpload=acceptedUpscaleUpload(id);
    assertEditable();
    if(previousUpload?.sha256===sha256 && previousUpload.featureId===feature.id) {await unlink(path);return assemblyUpscaleInfo(id);}
    const probe = await withMediaWork("assembly-upscale-probe", id, sha256, async () =>
      captureObservedProcess(FFPROBE_EXECUTABLE, ["-v", "error", "-show_streams", "-show_format", "-of", "json", path], { timeoutMs: 30_000 }));
    const info = JSON.parse(probe.stdout), video = info.streams?.find((s: { codec_type: string }) => s.codec_type === "video");
    const width = Number(video?.width), height = Number(video?.height), durationMs = Math.round(Number(video?.duration ?? info.format?.duration) * 1000);
    if (!video || video.disposition?.attached_pic || !Number.isFinite(width) || !Number.isFinite(height)
      || !Number.isFinite(durationMs) || durationMs <= 0 || Math.min(width, height) < 720 || width % 2 || height % 2 || Math.max(width,height) > 8192)
      throw new UpscaleError("UPSCALE_RESOLUTION_INVALID", "请上传短边至少 720 像素、尺寸为偶数的有效超分视频", 422);
    const hasAudio = info.streams?.some((s: { codec_type: string }) => s.codec_type === "audio") === true;
    if (!hasAudio && (!receiptFileCurrent(feature) || Math.abs(durationMs - feature.durationMs) > 200))
      throw new UpscaleError("UPSCALE_AUDIO_REQUIRED", "无声回传视频缺少可匹配的原正片音轨，请上传含对白和 BGM 音轨的正片", 422);
    assertEditable();
    const previous = readUpscaleState(id).upload;
    // Identical retries retain their receipt, so a lost upload reply does not stale a final export.
    if (previous?.sha256 !== sha256 || previous.featureId !== feature.id || !acceptedUpscaleUpload(id)) {
      writeUpscaleState(id, { ...readUpscaleState(id), feature,uploadFeature:undefined,
      upload: { featureId: feature.id, path, file: mediaInputFileVersion(path), sha256,
        name: basename(source.name).replace(/[\x00-\x1f]/g, "").slice(0,200), width, height, durationMs, hasAudio, createdAt: nowIso() } });
      persisted = true;
    } else await unlink(path);
    return assemblyUpscaleInfo(id);
  } catch (error) {
    if (created && !persisted) await unlink(path).catch(() => undefined);
    if (error instanceof UpscaleError) throw error;
    const code = (error as { code?: string }).code;
    if (code === "PROCESS_CANCELLED" || code?.startsWith("MEDIA_WORK_")) throw error;
    throw new UpscaleError("UPSCALE_MEDIA_INVALID", "超分视频读取失败，请检查文件是否完整且可播放", 422);
  }
}

/** Distribution must never publish the external-upscale intermediate. */
export function assemblyFormalDeliveryReady(id: string): boolean {
  return withAssemblyStatusReads(() => {
  if (assemblyDeliveryMode(id) !== "upscale") return true;
  try { const track = getAssemblySubtitleTrack(id);
  return Boolean(acceptedUpscaleUpload(id)
    && track?.outputRole === "final" && track.files.video && track.status === "succeeded"
    && assemblySubtitleRenderInputVersion(id)); } catch { return false; }
  });
}
