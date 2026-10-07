import { writeFileSync } from "node:fs";
import { concatFileEntry } from "./video-quality.ts";

/** Intermediate audio must not undergo another perceptual compression round. */
export function losslessAudioArgs(): string[] {
  return ["-c:a", "flac", "-sample_fmt", "s32", "-strict", "-2"];
}

export type AudioStream = {
  codec_name?: string; sample_fmt?: string; sample_rate?: string; channels?: number;
  channel_layout?: string; time_base?: string; extradata_hash?: string; bits_per_raw_sample?: string;
  profile?: string; bit_rate?: string;
};

/** MP4-compatible, matching audio can be remuxed independently of video filters. */
export function audioCopyCompatible(streams: (AudioStream | undefined)[]): boolean {
  if (!streams.length || streams.some(s => !s?.codec_name || !s.sample_rate || !s.channels)) return false;
  if (!streams.every(s => ["aac", "alac", "flac", "pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_f32le"].includes(s!.codec_name!))) return false;
  const signature = (s: AudioStream) => JSON.stringify([s.codec_name, s.sample_fmt, s.sample_rate, s.channels,
    s.channel_layout ?? null, s.time_base, s.bits_per_raw_sample ?? null,
    // FLAC STREAMINFO includes per-file duration/MD5, not codec configuration.
    s.codec_name === "flac" ? null : s.extradata_hash ?? null]);
  return streams.every(s => signature(s!) === signature(streams[0]!));
}

export function writeMediaConcat(path: string, segments: { path: string; durationMs: number }[]): void {
  writeFileSync(path, ["ffconcat version 1.0", ...segments.flatMap(s => [concatFileEntry(s.path),
    `duration ${(s.durationMs / 1000).toFixed(6)}`]), ""].join("\n"), "utf8");
}
