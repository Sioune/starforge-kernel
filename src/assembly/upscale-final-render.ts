import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE } from "../system-tools.ts";
import { captureObservedProcess, runObservedProcess } from "../runtime/process-watchdog.ts";
import { audioCopyCompatible, losslessAudioArgs, writeMediaConcat, type AudioStream } from "./audio-quality.ts";
import { losslessVideoArgs, sourcePreservingPixelFormat } from "./video-quality.ts";
import { declareAvcTrackRequirements } from "./avc-track-config.ts";

/** Final packaging changes must not invalidate a frozen external-upscale feature. */
export const UPSCALE_FINAL_POLICY = "returned-feature-bitstream-copy-v4-compatible-packaging";
type Segment = { path: string; durationMs: number };
type VideoStream = { codec_name?: string; profile?: string; level?: number; width: number; height: number; pix_fmt?: string;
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
function trackTimescale(v: VideoStream) {
  const parts = v.time_base?.split("/").map(Number);
  if (!parts || parts.length !== 2 || !parts.every(n => Number.isInteger(n) && n > 0) || parts[1] > 2_147_483_647)
    throw new Error("回传正片时间基准无法直接封装，不会通过重新编码正片来兜底");
  return parts[1];
}
function packagingH264Args(v: VideoStream, pixel: string): string[] {
  if (v.profile === "High 4:4:4 Predictive") return losslessVideoArgs(pixel);
  const profile = ({ "Constrained Baseline": "baseline", Baseline: "baseline", Main: "main", High: "high",
    "High 10": "high10", "High 4:2:2": "high422" } as Record<string, string>)[v.profile ?? ""];
  if (!profile) throw new Error(`回传正片 H.264 档位 ${v.profile ?? "未知"} 暂无法适配片头片尾`);
  // QP0 forces High444, even for 8-bit 4:2:0. Switching a High-only hardware
  // decoder to High444 at the seam freezes video while the audio keeps playing.
  // Encode only packaging at QP1 in the returned body's supported profile.
  // This is near-lossless packaging; the returned body remains bitstream copied.
  return ["-c:v", "libx264", "-preset", "medium", "-qp", "1", "-profile:v", profile,
    ...(Number.isInteger(v.level) && v.level! >= 10 && v.level! <= 62 ? ["-level:v", (v.level! / 10).toFixed(1)] : []),
    "-refs", "1", "-bf", "0", "-pix_fmt", pixel, "-enc_time_base", "filter", "-fps_mode", "vfr"];
}
/** Only packaging audio may be encoded to the returned feature's format. */
function packagingAudioArgs(target: AudioStream): string[] | null {
  const codec = target.codec_name;
  if (codec === "aac" && target.profile === "LC")
    return ["-c:a", "aac", "-profile:a", "aac_low", "-b:a", String(Math.max(192000, Number(target.bit_rate) || 192000))];
  if (codec === "flac") return losslessAudioArgs();
  if (codec === "alac") return ["-c:a", "alac", "-sample_fmt", target.sample_fmt ?? "s32p"];
  if (codec?.startsWith("pcm_")) return ["-c:a", codec];
  return null;
}

export async function renderUpscaledFinal(input: {
  uploadPath: string; featureAudioPath: string; lead: Segment | null; tail: Segment | null;
  soundtrackEdit?: {sourcePath:string;bgm:{path:string;volumeDb:number;ducking:boolean}|null};
  outputPath: string; onOutput?: (chunk: string) => void;
  /** 交付版（正式成片）必须用 AAC，保证 Windows/浏览器/手机都能出声；内部母版仍无损。 */
  audioCodec?: "aac";
}): Promise<{ width: number; height: number; durationMs: number; videoCopied: boolean; audioCopied: boolean }> {
  const body = await probe(input.uploadPath);
  // A returned feature with sound is authoritative. Silent upscales use the saved soundtrack.
  let soundtrack = input.soundtrackEdit ? await probe(input.soundtrackEdit.sourcePath)
    : body.audio ? body : await probe(input.featureAudioPath);
  if (!soundtrack.audio) throw new Error("正片对应的声音来源缺少音轨");
  if(input.soundtrackEdit && Math.abs(soundtrack.durationMs-body.durationMs)>200)
    throw new Error("BGM_SOURCE_DURATION_MISMATCH：原始对白与回传正片时长不符，不替换声音");
  const v = body.video, width = v.width, height = v.height, timescale = trackTimescale(v);
  if (v.side_data_list?.some(s => s.rotation)) throw new Error("回传正片含旋转信息，请先确认原画幅；正式总装不会擅自旋转或缩放正片");
  const workDir = await mkdtemp(join(dirname(input.outputPath), ".upscale-final-"));
  const execute = (args: string[]) => runObservedProcess(FFMPEG_EXECUTABLE,
    ["-hide_banner", "-nostdin", "-y", ...args, "-progress", "pipe:1", "-nostats"],
    { timeoutMs: 60 * 60_000, idleTimeoutMs: 2 * 60_000, onOutput: input.onOutput });
  try {
    if(input.soundtrackEdit?.bgm) {
      const bgm=input.soundtrackEdit.bgm,span=body.durationMs/1000,path=join(workDir,"body-soundtrack.mp4");
      const filters=[`[0:a:0]asetpts=PTS-STARTPTS,aresample=48000,apad=whole_dur=${span},atrim=duration=${span}[voice]`,
        `[1:a:0]atrim=duration=${span},asetpts=PTS-STARTPTS,aresample=48000,volume=${bgm.volumeDb}dB,afade=t=in:st=0:d=${Math.min(.8,span)},afade=t=out:st=${Math.max(0,span-1.5)}:d=${Math.min(1.5,span)}[music]`];
      if(bgm.ducking)filters.push("[voice]asplit=2[dialogue][sidechain]","[music][sidechain]sidechaincompress=threshold=0.03:ratio=6:attack=20:release=300[ducked]",
        "[dialogue][ducked]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95:level=false:latency=true[aout]");
      else filters.push("[voice][music]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95:level=false:latency=true[aout]");
      await execute(["-i",soundtrack.path,"-stream_loop","-1","-i",bgm.path,"-filter_complex",filters.join(";"),
        "-map","0:v:0","-map","[aout]","-c:v","copy",...losslessAudioArgs(),"-movflags","+faststart",path]);
      soundtrack=await probe(path);
    }
    const videos: Awaited<ReturnType<typeof probe>>[] = [], audios: { path: string; durationMs: number; stream?: AudioStream }[] = [];
    const addPackaging = async (segment: Segment | null, label: string) => {
      if (!segment) return;
      const media = await probe(segment.path);
      let normalized = media;
      if (videoSignature(media.video) !== videoSignature(v)) {
        // Encode only intro/outro. Keep its decoder profile and coded canvas
        // compatible with the returned body; parameter sets travel in-band.
        const nativePixel = sourcePreservingPixelFormat([v.pix_fmt]);
        const pixel = nativePixel;
        const sar = v.sample_aspect_ratio && v.sample_aspect_ratio !== "N/A" ? v.sample_aspect_ratio : "1:1";
        const videoArgs = v.codec_name === "h264" ? packagingH264Args(v, pixel)
          : v.codec_name === "hevc" ? ["-c:v", "libx265", "-preset", "medium", "-x265-params", "lossless=1:pools=1:frame-threads=1",
            "-pix_fmt", pixel, "-enc_time_base", "filter", "-fps_mode", "vfr"] : null;
        if (!videoArgs) throw new Error(`回传正片编码 ${v.codec_name ?? "未知"} 暂无法追加不同格式的预告；正片不会重新编码`);
        const path = join(workDir, `${label}.mp4`);
        await execute(["-i", segment.path, "-map", "0:v:0", "-an", "-vf",
          `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=${sar},format=${pixel}`,
          ...videoArgs, ...colorArgs(v), "-video_track_timescale", String(timescale), "-movflags", "+faststart", path]);
        normalized = await probe(path);
      }
      videos.push(normalized);
      let audio = { path: segment.path, durationMs: normalized.durationMs, stream: media.audio };
      if (!audioCopyCompatible([soundtrack.audio, media.audio])) {
        const encoder = packagingAudioArgs(soundtrack.audio!);
        if (encoder) {
          const path = join(workDir, `${label}-audio.mp4`), rate = Number(soundtrack.audio!.sample_rate), channels = soundtrack.audio!.channels!;
          const source = media.audio ? ["-i", segment.path] : ["-f", "lavfi", "-i", `anullsrc=r=${rate}:cl=${channels}c`];
          await execute([...source, "-vn", "-af", `aresample=${rate},aformat=channel_layouts=${channels}c,apad=whole_dur=${normalized.durationMs / 1000},atrim=duration=${normalized.durationMs / 1000}`,
            ...encoder, "-ar", String(rate), "-ac", String(channels), "-movflags", "+faststart", path]);
          const info = JSON.parse((await captureObservedProcess(FFPROBE_EXECUTABLE,
            ["-v", "error", "-show_streams", "-show_data_hash", "sha256", "-of", "json", path], { timeoutMs: 30_000 })).stdout);
          audio = { path, durationMs: normalized.durationMs, stream: info.streams?.find((s: {codec_type: string}) => s.codec_type === "audio") };
        }
      }
      audios.push(audio);
    };
    await addPackaging(input.lead, "lead");
    videos.push(body);
    audios.push({ path: soundtrack.path, durationMs: body.durationMs, stream: soundtrack.audio });
    await addPackaging(input.tail, "tail");
    const sameHeaders = videos.every(s => videoSignature(s.video) === videoSignature(v));
    if (!sameHeaders && !["h264", "hevc"].includes(v.codec_name!)) throw new Error("正片与预告编码不兼容；正片不会重新编码");
    const audioCopied = audioCopyCompatible(audios.map(s => s.stream));
    // Preserve negative AAC priming timestamps and the returned video clock.
    const args: string[] = ["-copyts"], filters: string[] = [];
    let index = 1, videoTag: string[] = [];
    if (videos.length === 1) args.push("-i", body.path);
    else {
      const normalized = [];
      for (let i = 0; i < videos.length; i++) {
        const media = videos[i], hevc = !sameHeaders && v.codec_name === "hevc";
        const path = join(workDir, `video-${i}.${hevc ? "ts" : "mp4"}`);
        await execute(["-i", media.path, "-map", "0:v:0", "-an", "-c:v", "copy",
          ...(hevc ? ["-bsf:v", "hevc_mp4toannexb", "-muxdelay", "0", "-muxpreload", "0", "-f", "mpegts"]
            : ["-video_track_timescale", String(timescale)]), path]);
        normalized.push({ path, durationMs: media.durationMs });
      }
      const path = join(workDir, "video.ffconcat"); writeMediaConcat(path, normalized);
      args.push("-f", "concat", "-safe", "0", "-auto_convert", sameHeaders ? "0" : "1", "-i", path);
      if (!sameHeaders) videoTag = ["-tag:v", v.codec_name === "hevc" ? "hev1" : "avc3"];
    }
    let audioMap: string;
    if (audioCopied) {
      if (audios.length === 1) args.push("-i", audios[0].path);
      else {
        // The concat demuxer pairs streams by index. Strip video first, so an
        // audio-only converted preview cannot pair with the body's video track.
        const normalized = [];
        for (let i = 0; i < audios.length; i++) {
          const path = join(workDir, `audio-${i}.mp4`);
          await execute(["-i", audios[i].path, "-map", "0:a:0", "-vn", "-c:a", "copy", "-strict", "-2", path]);
          normalized.push({ path, durationMs: audios[i].durationMs });
        }
        const path = join(workDir, "audio.ffconcat"); writeMediaConcat(path, normalized);
        args.push("-f", "concat", "-safe", "0", "-auto_convert", "0", "-i", path); }
      audioMap = `${index}:a:0`;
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
    // Final assembly has no video encoder fallback, including mismatched packaging headers.
    args.push("-map", "0:v:0", "-map", audioMap, "-c:v", "copy", ...videoTag,
      // 交付版必须是 AAC：即使外层能"兼容复制"FLAC，也要重新编码成 AAC。
      ...(input.audioCodec === "aac" && !audios.every(a => a.stream?.codec_name === "aac")
        ? ["-c:a", "aac", "-profile:a", "aac_low", "-b:a", "320k"]
        : audioCopied ? ["-c:a", "copy"] : losslessAudioArgs()),
      "-video_track_timescale", String(timescale),
      "-avoid_negative_ts", "disabled", "-movflags", "+faststart", input.outputPath);
    await execute(args);
    if (!sameHeaders && v.codec_name === "h264")
      await declareAvcTrackRequirements(input.outputPath, videos.map(segment => segment.path));
    return { width, height, durationMs: videos.reduce((sum, s) => sum + s.durationMs, 0), videoCopied: true, audioCopied };
  } finally {
    if (dirname(resolve(workDir)) !== resolve(dirname(input.outputPath))) throw new Error("正式总装临时目录越界");
    await rm(workDir, { recursive: true, force: true });
  }
}
