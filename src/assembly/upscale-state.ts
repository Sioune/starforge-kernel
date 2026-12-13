import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ASSET_DIR, all, fromJson, get, run, toJson, nowIso } from "../db.ts";
import { mediaInputFileVersion } from "./render-input-version.ts";
import { resizeAssemblyCanvas } from "./subtitle-layout.ts";

export type AssemblyDeliveryMode = "direct" | "upscale";
export type FeatureSoundtrack = { source: { renderId: string; path: string; file: unknown; durationMs: number }; bgm: unknown };
export type FeatureReceipt = { id: string; inputVersion: string; path: string; file: unknown;
  width: number; height: number; durationMs: number; createdAt: string; soundtrack?: FeatureSoundtrack;
  /** Full current export configuration, independent of the returned 720P receipt. */
  exportVersion?: string; contentVersion?: string;
  /** Optional playback preview, never the source downloaded for super-resolution. */
  download?: {policy:"mp4-aac-v1"|"mp4-h264-aac-v2";path:string;file:unknown;sourceFile:unknown} };
export type UpscaleReceipt = { featureId: string; path: string; file: unknown; sha256: string;
  name: string; width: number; height: number; durationMs: number; createdAt: string; hasAudio?: boolean };
export type UpscaleState = { feature?: FeatureReceipt; upload?: UpscaleReceipt;
  /** The returned video's source stays frozen when the downloadable soundtrack is updated. */
  uploadFeature?: FeatureReceipt;
  soundtrackEdit?: { featureId: string; source?: FeatureSoundtrack["source"] } };

/** The selected video's frozen generation request, never today's model preference. */
export function episodeUsesSampleVideo(episodeId: string): boolean {
  return all<{ id: string; input_json: string; output_json: string | null; profile_snapshot_json: string }>(`SELECT j.id,j.input_json,j.output_json,j.profile_snapshot_json FROM shots s
    JOIN assets a ON a.shot_id=s.id AND a.kind='video' AND a.selected=1
    JOIN jobs j ON j.id=a.job_id WHERE s.episode_id=?`, episodeId).some(row => {
    const input = fromJson<{ options?: { browserModel?: string }; browserModel?: string }>(row.input_json, {});
    const output = fromJson<{ browserModel?: string; browserTask?: { browserModel?: string } }>(row.output_json ?? "{}", {});
    const profile = fromJson<{ config?: { model?: string } }>(row.profile_snapshot_json, {});
    let model = input.options?.browserModel ?? input.browserModel ?? output.browserTask?.browserModel ?? output.browserModel ?? profile.config?.model;
    if (!model && /^job_[A-Za-z0-9_-]+$/.test(row.id)) {
      try { model = JSON.parse(readFileSync(join(ASSET_DIR, "jimeng-browser", "tasks", row.id + ".json"), "utf8")).browserModel; }
      catch { /* Unknown historical origin is not evidence of sample generation. */ }
    }
    return model === "Seedance 2.5 (样片模式)";
  });
}
export function assemblyDeliveryMode(id: string): AssemblyDeliveryMode {
  return get<{ delivery_mode: string }>("SELECT delivery_mode FROM assemblies WHERE id=?", id)?.delivery_mode === "upscale" ? "upscale" : "direct";
}
/** Called only by explicit rendering or a running assembly checkpoint, never by GET/startup. */
export function ensureSampleAssemblyDeliveryRoute(id: string): boolean {
  const row=get<{episode_id:string;canvas_width:number;canvas_height:number}>("SELECT * FROM assemblies WHERE id=?",id);
  if(!row || assemblyDeliveryMode(id)==="upscale" || !episodeUsesSampleVideo(row.episode_id)) return false;
  if(get("SELECT id FROM assembly_renders WHERE assembly_id=? AND status IN ('queued','running','paused')",id)
    ||get("SELECT id FROM assembly_subtitle_tracks WHERE assembly_id=? AND status IN ('queued','running','paused','cancelled')",id)) return false;
  const ratio=row.canvas_width/row.canvas_height;
  resizeAssemblyCanvas(id, ratio>=1?Math.round(480*ratio/2)*2:480, ratio>=1?480:Math.round(480/ratio/2)*2);
  run("UPDATE assemblies SET delivery_mode='upscale',include_bgm=1,updated_at=? WHERE id=?",nowIso(),id);
  return true;
}
export function readUpscaleState(id: string): UpscaleState {
  return fromJson<UpscaleState>(get<{ upscale_json: string }>("SELECT upscale_json FROM assemblies WHERE id=?", id)?.upscale_json ?? "{}", {});
}
export function writeUpscaleState(id: string, state: UpscaleState) {
  run("UPDATE assemblies SET upscale_json=? WHERE id=?", toJson(state), id);
}
export function receiptFileCurrent(receipt: { path: string; file: unknown } | undefined): boolean {
  return Boolean(receipt && existsSync(receipt.path)
    && toJson(mediaInputFileVersion(receipt.path)) === toJson(receipt.file));
}
export function currentUpscaleFeature(id: string, featureVersion: string | undefined): FeatureReceipt | undefined {
  const feature = readUpscaleState(id).feature;
  return feature?.inputVersion === featureVersion && receiptFileCurrent(feature) ? feature : undefined;
}
export function currentUpscaleUpload(id: string, featureVersion: string | undefined): UpscaleReceipt | undefined {
  const feature = currentUpscaleFeature(id, featureVersion), upload = readUpscaleState(id).upload;
  return feature && upload?.featureId === feature.id && receiptFileCurrent(upload) ? upload : undefined;
}

/** A user's returned body is a frozen packaging input, independent of later
 * edits to shots, EDL, subtitles, BGM settings or the low-resolution master. */
export function acceptedUpscaleUpload(id: string): UpscaleReceipt | undefined {
  if (assemblyDeliveryMode(id) !== "upscale") return undefined;
  const { upload } = readUpscaleState(id), feature = upscaleUploadFeature(id);
  return feature && upload?.featureId === feature.id && receiptFileCurrent(upload) ? upload : undefined;
}

/** 重新自动总装会刷新分镜内容：旧的 720P 回传正片不再对应当前剪辑。
 * 保留文件便于追溯，但撤销其权威性，让流水线按最新内容重新出片并重新等待超分回传。 */
export function invalidateUpscaleUpload(id: string): boolean {
  if (assemblyDeliveryMode(id) !== "upscale" && !readUpscaleState(id).upload) return false;
  const state = readUpscaleState(id);
  writeUpscaleState(id, { ...state, upload: undefined, uploadFeature: undefined });
  run("UPDATE assemblies SET delivery_mode='direct', updated_at=? WHERE id=?", nowIso(), id);
  return true;
}

export function upscaleUploadFeature(id: string): FeatureReceipt | undefined {
  const state = readUpscaleState(id), feature = state.uploadFeature ?? state.feature;
  return feature?.id === state.upload?.featureId ? feature : undefined;
}
