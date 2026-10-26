import { mkdir, open, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE } from "../system-tools.ts";
import { captureObservedProcess } from "../runtime/process-watchdog.ts";
import { mediaInputFileVersion } from "./render-input-version.ts";
import { receiptFileCurrent, type FeatureReceipt } from "./upscale-state.ts";

export const FEATURE_DOWNLOAD_POLICY = "mp4-aac-v1";
export function currentFeatureDownload(feature: FeatureReceipt): string | undefined {
  const download = feature.download;
  return receiptFileCurrent(feature) && download?.policy === FEATURE_DOWNLOAD_POLICY && receiptFileCurrent(download)
    && JSON.stringify(download.sourceFile) === JSON.stringify(feature.file) ? download.path : undefined;
}

/** Keep the internal lossless soundtrack. Only the user-facing MP4 needs AAC. */
export async function prepareFeatureDownload(feature: FeatureReceipt, outputPath: string, guard: () => void,
  progress: (phase: string, progress?: number) => void): Promise<NonNullable<FeatureReceipt["download"]>> {
  guard();
  if (!receiptFileCurrent(feature)) throw new Error("UPSCALE_FEATURE_CHANGED：原待超分文件已变化，请重新导出");
  if (currentFeatureDownload(feature)) return feature.download!;
  const probe = async (path: string) => JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,
    ["-v","error","-show_streams","-show_format","-of","json",path], {timeoutMs:30_000})).stdout);
  const source = await probe(feature.path), audio = source.streams?.find((s: {codec_type: string})=>s.codec_type==="audio");
  if (!audio || audio.codec_name === "aac") {
    guard();
    return {policy:FEATURE_DOWNLOAD_POLICY,path:feature.path,file:feature.file,sourceFile:feature.file};
  }
  if (resolve(outputPath).toLowerCase() === resolve(feature.path).toLowerCase()) throw new Error("兼容下载文件不能覆盖无损母版");
  await mkdir(dirname(outputPath),{recursive:true});
  const reserved=await open(outputPath,"wx");await reserved.close();
  let completed = false;
  try {
    progress("准备兼容播放器的下载音轨，原画面保持不变",.96);
    await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-nostdin","-y","-i",feature.path,
      "-map","0:v:0","-map","0:a:0","-map_metadata","0","-c:v","copy","-c:a","aac","-b:a","320k",
      "-threads","2","-movflags","+faststart",outputPath],{timeoutMs:240_000});
    const result=await probe(outputPath), video=result.streams?.find((s:{codec_type:string})=>s.codec_type==="video"),
      encoded=result.streams?.find((s:{codec_type:string})=>s.codec_type==="audio");
    const durationMs=Number(result.format?.duration)*1000;
    if(encoded?.codec_name!=="aac" || video?.width!==feature.width || video?.height!==feature.height
      || !Number.isFinite(durationMs) || Math.abs(durationMs-feature.durationMs)>200)
      throw new Error("兼容下载文件的音轨、画幅或时长核验失败，原母版已保留");
    await captureObservedProcess(FFMPEG_EXECUTABLE,["-v","error","-nostdin","-i",outputPath,"-map","0:v:0","-map","0:a:0",
      "-f","null",process.platform==="win32"?"NUL":"/dev/null"],{timeoutMs:240_000});
    guard();
    if(!receiptFileCurrent(feature)) throw new Error("UPSCALE_FEATURE_CHANGED：导出期间原文件已变化，请重新导出");
    completed=true;
    return {policy:FEATURE_DOWNLOAD_POLICY,path:outputPath,file:mediaInputFileVersion(outputPath),sourceFile:feature.file};
  }finally{if(!completed)await unlink(outputPath).catch(()=>undefined);}
}
