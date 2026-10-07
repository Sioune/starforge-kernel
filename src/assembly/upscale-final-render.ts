import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE } from "../system-tools.ts";
import { captureObservedProcess, runObservedProcess } from "../runtime/process-watchdog.ts";
import { audioCopyCompatible, losslessAudioArgs, writeMediaConcat, type AudioStream } from "./audio-quality.ts";
import { losslessVideoArgs, sourcePreservingPixelFormat } from "./video-quality.ts";

/** Final packaging changes must not invalidate a frozen external-upscale feature. */
export const UPSCALE_FINAL_POLICY = "returned-feature-pixels-and-audio-v1";
type Segment = { path: string; durationMs: number };
type VideoStream = { codec_name?: string; profile?: string; width: number; height: number; pix_fmt?: string;
  sample_aspect_ratio?: string; time_base?: string; extradata_hash?: string;
  color_range?: string; color_space?: string; color_transfer?: string; color_primaries?: string;
  side_data_list?: { rotation?: number }[] };
async function probe(path: string) {
  const result = await captureObservedProcess(FFPROBE_EXECUTABLE,
    ["-v", "error", "-show_streams", "-show_data_hash", "sha256", "-show_format", "-of", "json", path], { timeoutMs: 30_000 });
  const info = JSON.parse(result.stdout), video = info.streams?.find((s: { codec_type: string }) => s.codec_type === "video") as VideoStream;
  const audio = info.streams?.find((s: { codec_type: string }) => s.codec_type === "audio") as AudioStream | undefined;
  const durationMs = Math.round(Number(info.streams?.find((s: { codec_type: string }) => s.codec_type === "video")?.duration ?? info.format?.duration) * 1000);
  if (!video?.width || !video.height || !(durationMs > 0)) throw new Error("正式总装输入缺少有效画面或时长");
  return { path, video, audio, durationMs };
}
function videoSignature(v: VideoStream) {
  return JSON.stringify([v.codec_name, v.profile, v.width, v.height, v.pix_fmt, v.sample_aspect_ratio ?? "1:1",
    v.time_base, v.extradata_hash, v.color_range, v.color_space, v.color_transfer, v.color_primaries]);
}
function colorArgs(v: VideoStream) {
  return ([["color_range", "-color_range"], ["color_space", "-colorspace"], ["color_transfer", "-color_trc"],
    ["color_primaries", "-color_primaries"]] as const).flatMap(([key, flag]) => v[key] && v[key] !== "unknown" ? [flag, v[key]!] : []);
}

export async function renderUpscaledFinal(input: {
  uploadPath: string; featureAudioPath: string; lead: Segment | null; tail: Segment | null;
  outputPath: string; onOutput?: (chunk: string) => void;
}): Promise<{ width: number; height: number; durationMs: number; videoCopied: boolean; audioCopied: boolean }> {
  const body = await probe(input.uploadPath), originalAudio = await probe(input.featureAudioPath);
  if (!originalAudio.audio) throw new Error("待超分正片的原配音/BGM音轨缺失，不能用回传音轨替代");
  const v = body.video, width = v.width, height = v.height;
  if (v.side_data_list?.some(s => s.rotation)) throw new Error("回传正片含旋转信息，请先确认原画幅；正式总装不会擅自旋转或缩放正片");
  const workDir = await mkdtemp(join(dirname(input.outputPath), ".upscale-final-"));
  const execute = (args: string[]) => runObservedProcess(FFMPEG_EXECUTABLE,
    ["-hide_banner", "-nostdin", "-y", ...args, "-progress", "pipe:1", "-nostats"],
    { timeoutMs: 60 * 60_000, idleTimeoutMs: 2 * 60_000, onOutput: input.onOutput });
  try {
    const videos: Awaited<ReturnType<typeof probe>>[] = [], audios: { path: string; durationMs: number; stream?: AudioStream }[] = [];
    const addPackaging = async (segment: Segment | null, label: string) => {
      if (!segment) return;
      const media = await probe(segment.path);
      let path = segment.path;
      if (videoSignature(media.video) !== videoSignature(v)) {
        // Only packaging is adapted. The returned feature never enters scale/fps/format filters.
        const pixel = sourcePreservingPixelFormat([v.pix_fmt]), sar = v.sample_aspect_ratio && v.sample_aspect_ratio !== "N/A" ? v.sample_aspect_ratio : "1:1";
        path = join(workDir, `${label}.mp4`);
        await execute(["-i", segment.path, "-an", "-vf",
          `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=${sar},format=${pixel}`,
          ...losslessVideoArgs(pixel), ...colorArgs(v), "-movflags", "+faststart", path]);
      }
      const normalized = path === media.path ? media : await probe(path);
      videos.push(normalized);
      audios.push({ path: segment.path, durationMs: normalized.durationMs, stream: media.audio });
    };
    await addPackaging(input.lead, "lead");
    videos.push(body);
    audios.push({ path: input.featureAudioPath, durationMs: body.durationMs, stream: originalAudio.audio });
    await addPackaging(input.tail, "tail");
    const videoCopied = videos.every(s => videoSignature(s.video) === videoSignature(v));
    const audioCopied = audioCopyCompatible(audios.map(s => s.stream));
    const args: string[] = [], filters: string[] = [];
    let index = 0, videoMap: string, audioMap: string;
    if (videoCopied) {
      if (videos.length === 1) args.push("-i", body.path);
      else { const path = join(workDir, "video.ffconcat"); writeMediaConcat(path, videos);
        args.push("-f", "concat", "-safe", "0", "-auto_convert", "0", "-i", path); }
      videoMap = `${index++}:v:0`;
    } else {
      sourcePreservingPixelFormat([v.pix_fmt]);
      for (const media of videos) {
        args.push("-i", media.path);
        filters.push(`[${index}:v:0]setpts=PTS-STARTPTS,settb=AVTB[v${index}]`);
        index++;
      }
      filters.push(`${videos.map((_, i) => `[v${i}]`).join("")}concat=n=${videos.length}:v=1:a=0[vout]`);
      videoMap = "[vout]";
    }
    if (audioCopied) {
      if (audios.length === 1) args.push("-i", audios[0].path);
      else { const path = join(workDir, "audio.ffconcat"); writeMediaConcat(path, audios);
        args.push("-f", "concat", "-safe", "0", "-auto_convert", "0", "-i", path); }
      audioMap = `${index++}:a:0`;
    } else {
      const firstAudioIndex = index;
      const rate = Math.max(...audios.map(a => Number(a.stream?.sample_rate ?? 48000)));
      const channels = Math.max(...audios.map(a => a.stream?.channels ?? 2)), layout = channels === 1 ? "mono" : `${channels}c`;
      for (const segment of audios) {
        const span = (segment.durationMs / 1000).toFixed(6);
        args.push("-i", segment.path);
        filters.push(segment.stream
          ? `[${index}:a:0]asetpts=PTS-STARTPTS,aresample=${rate},aformat=channel_layouts=${layout},apad=whole_dur=${span},atrim=duration=${span}[a${index}]`
          : `anullsrc=r=${rate}:cl=${layout},atrim=duration=${span},asetpts=PTS-STARTPTS[a${index}]`);
        index++;
      }
      filters.push(`${audios.map((_, i) => `[a${firstAudioIndex + i}]`).join("")}concat=n=${audios.length}:v=0:a=1[aout]`);
      audioMap = "[aout]";
    }
    if (filters.length) args.push("-filter_complex", filters.join(";"));
    args.push("-map", videoMap, "-map", audioMap,
      ...(videoCopied ? ["-c:v", "copy"] : [...losslessVideoArgs(v.pix_fmt), ...colorArgs(v)]),
      ...(audioCopied ? ["-c:a", "copy"] : losslessAudioArgs()), "-movflags", "+faststart", input.outputPath);
    await execute(args);
    return { width, height, durationMs: videos.reduce((sum, s) => sum + s.durationMs, 0), videoCopied, audioCopied };
  } finally {
    if (dirname(resolve(workDir)) !== resolve(dirname(input.outputPath))) throw new Error("正式总装临时目录越界");
    await rm(workDir, { recursive: true, force: true });
  }
}
