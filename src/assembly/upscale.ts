import { createHash } from "node:crypto";
import { basename, extname, join } from "node:path";
import { mkdir, open, unlink } from "node:fs/promises";
import { get, newId, nowIso, projectAssetDir, run } from "../db.ts";
import { FFPROBE_EXECUTABLE } from "../system-tools.ts";
import { captureObservedProcess } from "../runtime/process-watchdog.ts";
import { withMediaWork } from "../runtime/media-work.ts";
import { assemblySubtitleFeatureInputVersion, assemblySubtitleRenderInputVersion, getAssemblySubtitleTrack } from "./subtitles.ts";
import { assemblyDeliveryMode, currentUpscaleFeature, currentUpscaleUpload, episodeUsesSampleVideo,
  readUpscaleState, writeUpscaleState, type AssemblyDeliveryMode } from "./upscale-state.ts";
import { mediaInputFileVersion } from "./render-input-version.ts";
import { resolveMergeInputs } from "./recap.ts";
import { resizeAssemblyCanvas } from "./subtitle-layout.ts";

export class UpscaleError extends Error {
  code: string; status: number;
  constructor(code: string, message: string, status = 409) { super(message); this.code=code; this.status=status; }
}
export function assemblyUpscaleInfo(id: string) {
  const mode = assemblyDeliveryMode(id);
  let version: string | undefined;
  try { version = assemblySubtitleFeatureInputVersion(id); } catch { /* Read remains available for repair. */ }
  const stored = readUpscaleState(id), feature = currentUpscaleFeature(id, version), upload = currentUpscaleUpload(id, version);
  const track = getAssemblySubtitleTrack(id);
  const finalReady = Boolean(mode === "upscale" && upload && track?.outputRole === "final" && track.files.video);
  const assembly=get<{episode_id:string;ord:number}>("SELECT a.episode_id,e.ord FROM assemblies a JOIN episodes e ON e.id=a.episode_id WHERE a.id=?",id);
  const merge=finalReady && assembly ? resolveMergeInputs(id,assembly.episode_id,assembly.ord,"packaging") : undefined;
  return { mode, feature: feature ? { id: feature.id, fileName: basename(feature.path), width: feature.width,
    height: feature.height, durationMs: feature.durationMs, createdAt: feature.createdAt } : null,
    featureStale: Boolean(stored.feature && !feature),
    upload: upload ? { fileName: upload.name, width: upload.width, height: upload.height,
      durationMs: upload.durationMs, createdAt: upload.createdAt } : null,
    uploadStale: Boolean(stored.upload && !upload), finalReady,
    final: finalReady && upload && feature ? {width:upload.width,height:upload.height,
      durationMs:feature.durationMs+(merge?.lead?.durationMs ?? 0)+(merge?.tail?.durationMs ?? 0)} : null };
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
export function assemblyFeatureFile(id: string, featureId: string) {
  const feature = currentUpscaleFeature(id, assemblySubtitleFeatureInputVersion(id));
  if (assemblyDeliveryMode(id) !== "upscale" || !feature || feature.id !== featureId)
    throw new UpscaleError("UPSCALE_FEATURE_STALE", "该正片版本已变化，请下载当前待超分正片", 409);
  return feature.path;
}
export async function uploadAssemblyUpscale(id: string, featureId: string, file: File) {
  if (!get("SELECT id FROM assemblies WHERE id=?", id)) throw new UpscaleError("ASSEMBLY_NOT_FOUND", "总装不存在", 404);
  if (assemblyDeliveryMode(id) !== "upscale") throw new UpscaleError("UPSCALE_MODE_REQUIRED", "请先选择正片超分后总装模式");
  const featureVersion = assemblySubtitleFeatureInputVersion(id);
  const feature = currentUpscaleFeature(id, featureVersion);
  if (!feature || !featureId || feature.id !== featureId) throw new UpscaleError("UPSCALE_FEATURE_STALE", "上传文件对应的正片版本已变化，请使用当前正片重新超分");
  const assertEditable = () => {
    if (get("SELECT id FROM assembly_subtitle_tracks WHERE assembly_id=? AND status IN ('queued','running','paused','cancelled')", id))
      throw new UpscaleError("ASSEMBLY_BUSY", "原合成任务正在执行、暂停或取消，请先处理原任务");
    if (assemblyDeliveryMode(id) !== "upscale" || currentUpscaleFeature(id, assemblySubtitleFeatureInputVersion(id))?.id !== feature.id)
      throw new UpscaleError("UPSCALE_FEATURE_STALE", "校验期间正片已更新，上传结果没有替换当前成片");
  };
  assertEditable();
  const ext = extname(file.name).toLowerCase();
  if (![".mp4", ".mov", ".mkv", ".webm"].includes(ext)) throw new UpscaleError("UPSCALE_FORMAT_INVALID", "支持 MP4、MOV、MKV、WebM 视频", 415);
  if (!file.size || file.size > 2 * 1024 ** 3) throw new UpscaleError("UPSCALE_SIZE_INVALID", "视频不能为空，且不能超过 2GB", 413);
  const row = get<{ drama_id: string }>("SELECT e.drama_id FROM assemblies a JOIN episodes e ON e.id=a.episode_id WHERE a.id=?", id)!;
  const dir = join(projectAssetDir(row.drama_id), "assembly-upscale", id), path = join(dir, `${newId("upscale")}${ext}`);
  await mkdir(dir, { recursive: true });
  let created = false, validated = false;
  try {
    const handle=await open(path,"wx"), reader=file.stream().getReader(), digest=createHash("sha256");
    created=true;
    try {
      while(true) {const chunk=await reader.read();if(chunk.done) break;digest.update(chunk.value);await handle.writeFile(chunk.value);}
    } finally {reader.releaseLock();await handle.close();}
    const sha256=digest.digest("hex"), previousUpload=currentUpscaleUpload(id,featureVersion);
    if(previousUpload?.sha256===sha256) {await unlink(path);return assemblyUpscaleInfo(id);}
    const probe = await withMediaWork("assembly-upscale-probe", id, sha256, async () =>
      captureObservedProcess(FFPROBE_EXECUTABLE, ["-v", "error", "-show_streams", "-show_format", "-of", "json", path], { timeoutMs: 30_000 }));
    const info = JSON.parse(probe.stdout), video = info.streams?.find((s: { codec_type: string }) => s.codec_type === "video");
    const width = Number(video?.width), height = Number(video?.height), durationMs = Math.round(Number(video?.duration ?? info.format?.duration) * 1000);
    if (!video || video.disposition?.attached_pic || !Number.isFinite(width) || !Number.isFinite(height)
      || !Number.isFinite(durationMs) || durationMs <= 0 || Math.min(width, height) < 720 || width % 2 || height % 2 || Math.max(width,height) > 8192)
      throw new UpscaleError("UPSCALE_RESOLUTION_INVALID", "请上传短边至少 720 像素、尺寸为偶数的有效超分视频", 422);
    if (Math.abs(width / height - feature.width / feature.height) > .01)
      throw new UpscaleError("UPSCALE_ASPECT_INVALID", "上传视频的画幅与待超分正片不一致", 422);
    if (Math.abs(durationMs - feature.durationMs) > 200)
      throw new UpscaleError("UPSCALE_DURATION_INVALID", "上传视频时长与正片不一致；请只超分本版正片，不添加片头片尾或改变速度", 422);
    validated = true;
    assertEditable();
    const previous = readUpscaleState(id).upload;
    // Identical retries retain their receipt, so a lost upload reply does not stale a final export.
    if (previous?.sha256 !== sha256 || previous.featureId !== feature.id || !currentUpscaleUpload(id,featureVersion)) writeUpscaleState(id, { feature,
      upload: { featureId: feature.id, path, file: mediaInputFileVersion(path), sha256,
        name: basename(file.name).replace(/[\x00-\x1f]/g, "").slice(0,200), width, height, durationMs, createdAt: nowIso() } });
    return assemblyUpscaleInfo(id);
  } catch (error) {
    if (created && !validated) await unlink(path).catch(() => undefined);
    if (error instanceof UpscaleError) throw error;
    const code = (error as { code?: string }).code;
    if (code === "PROCESS_CANCELLED" || code?.startsWith("MEDIA_WORK_")) throw error;
    throw new UpscaleError("UPSCALE_MEDIA_INVALID", "超分视频读取失败，请检查文件是否完整且可播放", 422);
  }
}

/** Distribution must never publish the external-upscale intermediate. */
export function assemblyFormalDeliveryReady(id: string): boolean {
  if (assemblyDeliveryMode(id) !== "upscale") return true;
  try { const track = getAssemblySubtitleTrack(id);
  return Boolean(currentUpscaleUpload(id, assemblySubtitleFeatureInputVersion(id))
    && track?.outputRole === "final" && track.files.video && track.status === "succeeded"
    && assemblySubtitleRenderInputVersion(id)); } catch { return false; }
}
