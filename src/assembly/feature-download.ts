import { mkdir, open, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE } from "../system-tools.ts";
import { captureObservedProcess } from "../runtime/process-watchdog.ts";
import { mediaInputFileVersion } from "./render-input-version.ts";
import { receiptFileCurrent, type FeatureReceipt } from "./upscale-state.ts";

export const FEATURE_DOWNLOAD_POLICY = "mp4-h264-aac-v2";
type VideoStream = {codec_type?: string;codec_name?: string;profile?: string;pix_fmt?: string;level?: number;width?: number;height?: number};
export function compatiblePlaybackVideo(video: VideoStream | undefined): boolean {
  return video?.codec_name === "h264" && ["Constrained Baseline","Baseline","Main","High"].includes(video.profile ?? "")
    && video.pix_fmt === "yuv420p" && Number.isFinite(video.level) && video.level! <= 51;
}
export function currentFeatureDownload(feature: FeatureReceipt): string | undefined {
  const download = feature.download;
  return receiptFileCurrent(feature) && download?.policy === FEATURE_DOWNLOAD_POLICY && receiptFileCurrent(download)
    && JSON.stringify(download.sourceFile) === JSON.stringify(feature.file) ? download.path : undefined;
}

/** Preserve the internal master; download copies must decode in ordinary Windows players. */
export async function prepareFeatureDownload(feature: FeatureReceipt, outputPath: string, guard: () => void,
  progress: (phase: string, progress?: number) => void): Promise<NonNullable<FeatureReceipt["download"]>> {
  guard();
  if (!receiptFileCurrent(feature)) throw new Error("UPSCALE_FEATURE_CHANGED：原待超分文件已变化，请重新导出");
  if (currentFeatureDownload(feature)) return feature.download!;
  const probe = async (path: string) => JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,
    ["-v","error","-show_streams","-show_format","-of","json",path], {timeoutMs:30_000})).stdout);
  const source = await probe(feature.path), audio = source.streams?.find((s: {codec_type: string})=>s.codec_type==="audio"),
    video = source.streams?.find((s: VideoStream)=>s.codec_type==="video"), copyVideo = compatiblePlaybackVideo(video),
    copyAudio = !audio || (audio.codec_name === "aac" && audio.profile === "LC");
  if (!video) throw new Error("待超分文件缺少视频流，不能作为兼容下载文件");
  if (copyVideo && copyAudio) {
    guard();
    return {policy:FEATURE_DOWNLOAD_POLICY,path:feature.path,file:feature.file,sourceFile:feature.file};
  }
  if (resolve(outputPath).toLowerCase() === resolve(feature.path).toLowerCase()) throw new Error("兼容下载文件不能覆盖无损母版");
  await mkdir(dirname(outputPath),{recursive:true});
  const reserved=await open(outputPath,"wx");await reserved.close();
  let completed = false;
  try {
    progress("准备兼容播放器的下载文件，原母版保留",.96);
    const width = copyVideo ? feature.width : Math.ceil(feature.width/2)*2,
      height = copyVideo ? feature.height : Math.ceil(feature.height/2)*2;
    await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-nostdin","-y","-i",feature.path,
      "-map","0:v:0","-map","0:a:0?","-map_metadata","0",
      ...(copyVideo ? ["-c:v","copy"] : ["-c:v","libx264","-preset","medium","-crf","12","-profile:v","high",
        "-pix_fmt","yuv420p","-vf",`pad=${width}:${height}:0:0`]),
      ...(copyAudio ? ["-c:a","copy"] : ["-c:a","aac","-profile:a","aac_low","-b:a","320k"]),
      "-threads","2","-movflags","+faststart",outputPath],{timeoutMs:240_000});
    const result=await probe(outputPath), encodedVideo=result.streams?.find((s:VideoStream)=>s.codec_type==="video"),
      encoded=result.streams?.find((s:{codec_type:string})=>s.codec_type==="audio");
    const durationMs=Number(result.format?.duration)*1000;
    if((audio && (encoded?.codec_name!=="aac" || encoded.profile!=="LC")) || !compatiblePlaybackVideo(encodedVideo)
      || encodedVideo?.width!==width || encodedVideo?.height!==height
      || !Number.isFinite(durationMs) || Math.abs(durationMs-feature.durationMs)>200)
      throw new Error("兼容下载文件的视频编码、音轨、画幅或时长核验失败，原母版已保留");
    await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-nostdin","-i",outputPath,"-map","0:v:0","-map","0:a:0?",
      "-f","null",process.platform==="win32"?"NUL":"/dev/null"],{timeoutMs:240_000});
    guard();
    if(!receiptFileCurrent(feature)) throw new Error("UPSCALE_FEATURE_CHANGED：导出期间原文件已变化，请重新导出");
    completed=true;
    return {policy:FEATURE_DOWNLOAD_POLICY,path:outputPath,file:mediaInputFileVersion(outputPath),sourceFile:feature.file};
  }finally{if(!completed)await unlink(outputPath).catch(()=>undefined);}
}
