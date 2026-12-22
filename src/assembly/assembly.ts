import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { all, fromJson, get, newId, nowIso, projectAssetDir, run, toJson } from "../db.ts";
import {
  getDrama, getEpisode, getShot, listDramas, listEpisodes, listShots, selectedAssets,
  type Asset, type Episode, type Shot,
} from "../domain.ts";
import { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE } from "../system-tools.ts";
import { captureObservedProcess, runObservedProcess } from "../runtime/process-watchdog.ts";
import { assertMediaWorkCurrent, withMediaWork } from "../runtime/media-work.ts";
import { captureMediaQueueOwner, reconcileMediaQueueOwners, settleMediaQueueControl, withQueuedMediaWork } from "../runtime/media-queue-owner.ts";
import { hasAssemblyQcReport } from "../shared/assembly-qc.ts";
import { assemblyRenderInputVersion, assemblyRenderInputCurrent } from "./render-input-version.ts";
import { assertAssemblyStreamCoverage } from "./render-coverage.ts";
import { assemblyDeliveryMode, episodeUsesSampleVideo, invalidateUpscaleUpload } from "./upscale-state.ts";
import { concatFileEntry, losslessVideoArgs, sourcePreservingCanvas, sourcePreservingPixelFormat } from "./video-quality.ts";
import { resizeAssemblyCanvas } from "./subtitle-layout.ts";
import { audioCopyCompatible, losslessAudioArgs, writeMediaConcat, type AudioStream } from "./audio-quality.ts";
import { defaultBgmVolumeDb } from "./bgm-preferences.ts";

/**
 * 剧集默认倍速变更后，把"整集都还是旧默认值"的总装同步到新倍速。
 * 只同步所有片段倍速都等于旧默认值（说明没人手工改过）的总装；混合倍速的一律不动。
 */
export function applyDramaDefaultSpeed(dramaId: string, from: number, to: number): string[] {
  if (!Number.isFinite(from) || !Number.isFinite(to) || Math.abs(from - to) < 1e-6) return [];
  const rows = all<{ id: string }>(
    "SELECT a.id FROM assemblies a JOIN episodes e ON e.id = a.episode_id WHERE e.drama_id = ?", dramaId);
  const updated: string[] = [];
  for (const row of rows) {
    const assembly = getAssembly(row.id);
    if (!assembly?.clips.length) continue;
    const untouched = assembly.clips.every(clip => Math.abs(Number(clip.speed ?? 1) - from) < 1e-6);
    if (!untouched) continue;
    const clips = assembly.clips.map(clip => ({ ...clip, speed: to }));
    const result = saveAssemblySnapshot(row.id, { clips, historyReason: `剧集默认倍速 ${from}× → ${to}×` });
    if (result.ok) updated.push(row.id);
  }
  return updated;
}
export type AssemblyStatus = "draft" | "ready" | "rendering" | "rendered" | "failed";
export type AssemblyRenderStatus = "queued" | "running" | "succeeded" | "failed" | "paused" | "cancelled";
export type AssemblyTransition = { type: "hard-cut" | "fade"; durationMs: number };

/** 快节奏漫剧的总装基准速度；只用于新进入 EDL 的片段，不回写历史成片。 */
export const DEFAULT_ASSEMBLY_SPEED = 1.2;

export type AssemblyClip = {
  id: string;
  shotId: string;
  assetId: string;
  sourceInMs: number;
  sourceOutMs: number;
  transitionIn: AssemblyTransition;
  audioEnabled: boolean;
  /** 1 = 原速，1.2 = 快放，0.8 = 慢放。 */
  speed: number;
};

export type AssemblyEdl = {
  version: 1;
  clips: AssemblyClip[];
  /** 用户明确从总装中排除的分镜；不同于素材缺失。 */
  excludedShotIds?: string[];
};

export type AssemblyQcIssue = {
  level: "error" | "warning";
  code: string;
  message: string;
  shotId?: string;
  clipId?: string;
};

export type AssemblyQcReport = {
  ok: boolean;
  generatedAt: string;
  totalDurationMs: number;
  clipCount: number;
  missingShots: { id: string; code: string; title: string }[];
  excludedShots?: { id: string; code: string; title: string }[];
  issues: AssemblyQcIssue[];
};

export type AssemblySpeechConflict = {
  kind: "dialogue" | "narration";
  speaker: string;
  text: string;
  startSourceMs: number;
  endSourceMs: number;
};

type AssemblyRow = {
  id: string; episode_id: string; title: string; status: AssemblyStatus;
  canvas_width: number; canvas_height: number; fps: number;
  edl_json: string; qc_json: string; created_at: string; updated_at: string;
};

type RenderRow = {
  id: string; assembly_id: string; status: AssemblyRenderStatus; progress: number | null;
  output_path: string | null; width: number | null; height: number | null; duration_ms: number | null;
  source_edl_hash: string; source_input_version: string; priority: number; prioritized_at: string | null;
  error_json: string | null; created_at: string; started_at: string | null; finished_at: string | null;
};

type Probe = {
  ok: boolean;
  durationMs?: number;
  width?: number;
  height?: number;
  fps?: number;
  nominalFps?: number;
  pixelFormat?: string;
  streamSignature?: string;
  hasAudio?: boolean;
  videoCodec?: string;
  audioCodec?: string;
  videoDurationMs?: number;
  audioDurationMs?: number;
  audioStream?: AudioStream;
  error?: string;
};

function readEdl(row: AssemblyRow): AssemblyEdl {
  const parsed = fromJson<AssemblyEdl>(row.edl_json, { version: 1, clips: [], excludedShotIds: [] });
  return {
    version: 1,
    clips: Array.isArray(parsed.clips) ? parsed.clips : [],
    excludedShotIds: [...new Set(Array.isArray(parsed.excludedShotIds) ? parsed.excludedShotIds.filter((id): id is string => typeof id === "string" && Boolean(id)) : [])],
  };
}

async function probeMedia(filePath: string): Promise<Probe> {
  if (!existsSync(filePath)) return { ok: false, error: "文件不存在" };
  try {
  const result = await captureObservedProcess(
    FFPROBE_EXECUTABLE,
    [
      "-v", "error", "-show_streams", "-show_data_hash", "sha256", "-show_format", "-of", "json", filePath,
    ],
    { timeoutMs: 30_000 },
  );
    const parsed = JSON.parse(result.stdout || "{}") as {
      streams?: (AudioStream & { codec_type?: string; width?: number; height?: number; avg_frame_rate?: string; r_frame_rate?: string; duration?: string; pix_fmt?: string; profile?: string })[];
      format?: { duration?: string };
    };
    const video = parsed.streams?.find((stream) => stream.codec_type === "video");
    const audio = parsed.streams?.find((stream) => stream.codec_type === "audio");
    const durationSec = Number(parsed.format?.duration ?? "");
    if (!video?.width || !video.height || !Number.isFinite(durationSec) || durationSec <= 0)
      return { ok: false, error: "媒体缺少有效视频流、画幅或时长" };
    const rate = video?.avg_frame_rate && video.avg_frame_rate !== "0/0" ? video.avg_frame_rate : video?.r_frame_rate;
    const [num, den] = (rate ?? "").split("/").map(Number);
    return {
      ok: true,
      durationMs: Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : undefined,
      width: video?.width,
      height: video?.height,
      fps: Number.isFinite(num) && Number.isFinite(den) && den ? num / den : undefined,
      nominalFps: (() => { const [n, d] = (video.r_frame_rate ?? "0/0").split("/").map(Number); return d ? n / d : undefined; })(),
      pixelFormat: video.pix_fmt,
      streamSignature: toJson([video, audio].map(s => s ? { codec: s.codec_name, profile: s.profile, width: s.width, height: s.height, pixel: s.pix_fmt, timeBase: s.time_base, extra: s.extradata_hash, sampleRate: s.sample_rate, channels: s.channels, layout: s.channel_layout } : null)),
      hasAudio: Boolean(audio),
      videoCodec: video?.codec_name,
      audioCodec: audio?.codec_name,
      audioStream: audio,
      videoDurationMs: Number(video?.duration) > 0 ? Number(video?.duration) * 1000 : undefined,
      audioDurationMs: Number(audio?.duration) > 0 ? Number(audio?.duration) * 1000 : undefined,
    };
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "PROCESS_CANCELLED" || code?.startsWith("MEDIA_WORK_")) throw error;
    return { ok: false, error: String(error) };
  }
}

function buildClip(shot: Shot, asset: Asset, speed = DEFAULT_ASSEMBLY_SPEED): AssemblyClip {
  return {
    id: newId("acl"),
    shotId: shot.id,
    assetId: asset.id,
    sourceInMs: 0,
    sourceOutMs: Math.max(500, asset.durationMs ?? 0),
    transitionIn: { type: "hard-cut", durationMs: 0 },
    audioEnabled: true,
    speed: Number.isFinite(speed) ? Math.max(0.25, Math.min(4, speed)) : DEFAULT_ASSEMBLY_SPEED,
  };
}

function clipSpeed(clip: AssemblyClip): number {
  const speed = Number(clip.speed ?? 1);
  return Number.isFinite(speed) ? Math.max(0.25, Math.min(4, speed)) : 1;
}

function effectiveClipDurationMs(clip: AssemblyClip): number {
  return Math.max(0, clip.sourceOutMs - clip.sourceInMs) / clipSpeed(clip);
}

function atempoFilter(speed: number): string {
  let remaining = speed;
  const parts: string[] = [];
  while (remaining > 2) {
    parts.push("atempo=2");
    remaining /= 2;
  }
  while (remaining < 0.5) {
    parts.push("atempo=0.5");
    remaining /= 0.5;
  }
  if (Math.abs(remaining - 1) > 0.0001) parts.push(`atempo=${remaining.toFixed(4)}`);
  return parts.length ? "," + parts.join(",") : "";
}

function canvasForEpisode(episode: Episode, clips: AssemblyClip[]) {
  const drama = getDrama(episode.dramaId);
  const aspect = drama?.aspectRatio ?? "3:4";
  const [ar, br] = aspect.split(":").map(Number);
  const ratio = Number.isFinite(ar) && Number.isFinite(br) && br > 0 ? ar / br : 3 / 4;
  if (episodeUsesSampleVideo(episode.id)) return { width: ratio >= 1 ? Math.round(480 * ratio / 2) * 2 : 480,
    height: ratio >= 1 ? 480 : Math.round(480 / ratio / 2) * 2, fps: 24 };
  const existing = clips
    .map((clip) => selectedAssets(clip.shotId, "video"))
    .find((asset): asset is Asset => Boolean(asset));
  const sourceWidth = existing?.width ?? 834;
  const sourceHeight = existing?.height ?? 1112;
  // 以选中素材为基准，保证 3:4 等比例；没有素材时用剧集默认竖屏尺寸。
  if (sourceWidth > 0 && sourceHeight > 0 && Math.abs(sourceWidth / sourceHeight - ratio) < 0.02) {
    return { width: sourceWidth, height: sourceHeight, fps: 24 };
  }
  if (ratio >= 1) return { width: 1112, height: Math.round(1112 / ratio / 2) * 2, fps: 24 };
  return { width: 834, height: Math.round(834 / ratio / 2) * 2, fps: 24 };
}

export function listAssemblyCandidates(dramaId?: string) {
  const episodes = all<{
    dramaId: string; dramaTitle: string; episodeId: string; episodeCode: string; episodeTitle: string;
    episodeOrd: number; assemblyId: string | null; assemblyStatus: AssemblyStatus | null;
  }>(`SELECT d.id dramaId,d.title dramaTitle,e.id episodeId,e.code episodeCode,e.title episodeTitle,
    e.ord episodeOrd,a.id assemblyId,a.status assemblyStatus FROM episodes e JOIN dramas d ON d.id=e.drama_id
    LEFT JOIN assemblies a ON a.episode_id=e.id ${dramaId ? "WHERE d.id=?" : ""}
    ORDER BY d.updated_at DESC,e.ord`, ...(dramaId ? [dramaId] : []));
  const shots = all<{ episode_id: string; code: string; selected: number }>(`SELECT s.episode_id,s.code,
    EXISTS(SELECT 1 FROM assets a WHERE a.shot_id=s.id AND a.kind='video' AND a.selected=1) selected
    FROM shots s JOIN episodes e ON e.id=s.episode_id ${dramaId ? "WHERE e.drama_id=?" : ""} ORDER BY s.ord`, ...(dramaId ? [dramaId] : []));
  const byEpisode = new Map<string, typeof shots>();
  for (const shot of shots) { const list=byEpisode.get(shot.episode_id) ?? []; list.push(shot); byEpisode.set(shot.episode_id,list); }
  return episodes.map(episode => { const list=byEpisode.get(episode.episodeId) ?? [];
    return { ...episode, shotCount: list.length, selectedVideoCount: list.filter(s=>s.selected).length,
      missingCodes: list.filter(s=>!s.selected).map(s=>s.code) }; });
}

export function listAssemblies(dramaId?: string) {
  const where = dramaId ? "WHERE e.drama_id=?" : "";
  return all<AssemblyRow & { drama_title: string; episode_code: string; episode_title: string }>(
    `SELECT a.*, d.title AS drama_title, e.code AS episode_code, e.title AS episode_title
       FROM assemblies a
       JOIN episodes e ON e.id=a.episode_id
       JOIN dramas d ON d.id=e.drama_id
      ${where}
      ORDER BY a.updated_at DESC`,
    ...(dramaId ? [dramaId] : []),
  ).map((row) => {
    const clips = readEdl(row).clips;
    return {
      id: row.id,
      episodeId: row.episode_id,
      title: row.title,
      status: row.status,
      dramaTitle: row.drama_title,
      episodeCode: row.episode_code,
      episodeTitle: row.episode_title,
      clipCount: clips.length,
      totalDurationMs: clips.reduce((sum, clip) => sum + effectiveClipDurationMs(clip), 0),
      canvas: { width: row.canvas_width, height: row.canvas_height, fps: row.fps },
      updatedAt: row.updated_at,
    };
  });
}

export function getAssembly(id: string) {
  const row = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", id);
  if (!row) return null;
  const episode = getEpisode(row.episode_id);
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  const edl = readEdl(row);
  const clips = edl.clips.map((clip) => {
    const shot = getShot(clip.shotId);
    const asset = shot ? selectedAssets(shot.id, "video") : undefined;
    const assetPath = asset && asset.id === clip.assetId ? asset.path : null;
    return {
      ...clip,
      shotCode: shot?.code ?? "未知分镜",
      shotTitle: shot?.title ?? "已删除分镜",
      speed: clipSpeed(clip),
      assetPath,
      assetExists: Boolean(assetPath) && existsSync(assetPath!),
      sourceDurationMs: asset?.durationMs ?? null,
      width: asset?.width ?? null,
      height: asset?.height ?? null,
      effectiveDurationMs: effectiveClipDurationMs(clip),
    };
  });
  const storedQc = fromJson<AssemblyQcReport | null>(row.qc_json, null);
  const qc = hasAssemblyQcReport(storedQc) ? storedQc : null;
  const episodeShots = episode ? listShots(episode.id) : [];
  const excludedShots = (edl.excludedShotIds ?? []).flatMap((shotId) => {
    const shot = episodeShots.find((item) => item.id === shotId);
    return shot ? [{ id: shot.id, code: shot.code, title: shot.title }] : [];
  });
  const renders = all<RenderRow>(
    "SELECT * FROM assembly_renders WHERE assembly_id=? ORDER BY created_at DESC LIMIT 10",
    id,
  ).map(publicRender);
  const canUndo = Boolean(get<{ id: string }>(
    "SELECT id FROM assembly_edl_history WHERE assembly_id=? ORDER BY created_at DESC LIMIT 1",
    id,
  ));
  return {
    id: row.id,
    episodeId: row.episode_id,
    dramaId: drama?.id ?? "",
    deliveryMode: assemblyDeliveryMode(id),
    sampleVideo: episodeUsesSampleVideo(row.episode_id),
    dramaTitle: drama?.title ?? "未知漫剧",
    episodeCode: episode?.code ?? "",
    episodeTitle: episode?.title ?? row.title,
    title: row.title,
    status: row.status,
    canvas: { width: row.canvas_width, height: row.canvas_height, fps: row.fps },
    clips,
    excludedShotIds: edl.excludedShotIds ?? [],
    excludedShots,
    qc,
    renders,
    canUndo,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function createAssemblyFromEpisode(episodeId: string) {
  const episode = getEpisode(episodeId);
  if (!episode) return { ok: false as const, error: "剧集不存在" };
  const existing = get<AssemblyRow>("SELECT * FROM assemblies WHERE episode_id=?", episodeId);
  if (existing) {
    // 重新总装必须先从每个分镜的最新优选视频刷新剪辑；内容变化后旧的 720P 回传正片
    // 不再对应当前剪辑，撤销其权威性，让流水线按最新内容重新出片。
    const beforeEdl = existing.edl_json;
    await resyncAssembly(existing.id);
    const afterEdl = get<{ edl_json: string }>("SELECT edl_json FROM assemblies WHERE id=?", existing.id)?.edl_json;
    if (afterEdl && afterEdl !== beforeEdl) invalidateUpscaleUpload(existing.id);
    if (episodeUsesSampleVideo(episodeId)
      && !get("SELECT id FROM assembly_renders WHERE assembly_id=? AND status IN ('queued','running','succeeded') LIMIT 1", existing.id)
      && !get("SELECT id FROM assembly_subtitle_tracks WHERE assembly_id=? AND status IN ('queued','running','succeeded','paused','cancelled') LIMIT 1", existing.id)) {
      const clips = readEdl(existing).clips, canvas = canvasForEpisode(episode, clips);
      resizeAssemblyCanvas(existing.id, canvas.width, canvas.height);
      run("UPDATE assemblies SET delivery_mode='upscale',include_bgm=1 WHERE id=?",existing.id);
    }
    return { ok: true as const, assembly: getAssembly(existing.id)! };
  }

  const drama = getDrama(episode.dramaId);
  const defaultSpeed = drama?.productionContract.pacing.defaultAssemblySpeed ?? DEFAULT_ASSEMBLY_SPEED;
  const clips: AssemblyClip[] = [];
  for (const shot of listShots(episodeId)) {
    const asset = selectedAssets(shot.id, "video");
    if (asset) clips.push(buildClip(shot, asset, defaultSpeed));
  }
  const canvas = canvasForEpisode(episode, clips);
  const id = newId("asm");
  const now = nowIso();
  const title = `${drama?.title ?? "漫剧"} · ${episode.code} ${episode.title}`;
  run(
    `INSERT INTO assemblies
       (id, episode_id, title, status, canvas_width, canvas_height, fps, edl_json, qc_json, bgm_volume_db, created_at, updated_at)
     VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, '{}', ?, ?, ?)`,
    id, episodeId, title, canvas.width, canvas.height, canvas.fps,
    toJson({ version: 1, clips, excludedShotIds: [] } satisfies AssemblyEdl), defaultBgmVolumeDb(), now, now,
  );
  if (episodeUsesSampleVideo(episodeId)) run("UPDATE assemblies SET delivery_mode='upscale',include_bgm=1,include_recap=1,include_preview=1 WHERE id=?", id);
  await runQc(id);
  return { ok: true as const, assembly: getAssembly(id)! };
}

export async function resyncAssembly(id: string) {
  const row = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", id);
  if (!row) return null;
  const shots = listShots(row.episode_id);
  const old = readEdl(row);
  const episode = getEpisode(row.episode_id)!;
  const defaultSpeed = getDrama(episode.dramaId)?.productionContract.pacing.defaultAssemblySpeed ?? DEFAULT_ASSEMBLY_SPEED;
  const excludedShotIds = new Set(old.excludedShotIds ?? []);
  const currentShotIds = new Set(shots.map(shot => shot.id));
  const clips = old.clips.filter(clip => currentShotIds.has(clip.shotId) && !excludedShotIds.has(clip.shotId))
    .map(clip => ({ ...clip, assetId: selectedAssets(clip.shotId, "video")?.id ?? clip.assetId }));
  const included = new Set(clips.map(clip => clip.shotId));
  for (const shot of shots) {
    if (excludedShotIds.has(shot.id) || included.has(shot.id)) continue;
    const selected = selectedAssets(shot.id, "video");
    if (!selected) continue;
    clips.push(buildClip(shot, selected, defaultSpeed));
  }
  // A preferred video replacement does not authorize erasing manual edits or format.
  const canvas = old.clips.length ? { width: row.canvas_width, height: row.canvas_height, fps: row.fps } : canvasForEpisode(episode, clips);
  const nextEdl = toJson({ version: 1, clips, excludedShotIds: [...excludedShotIds] } satisfies AssemblyEdl);
  run("BEGIN IMMEDIATE");
  try {
    const current = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", id);
    if (!current || current.edl_json !== row.edl_json || current.canvas_width !== row.canvas_width
      || current.canvas_height !== row.canvas_height || current.fps !== row.fps) throw new Error("ASSEMBLY_INPUT_CHANGED：同步期间总装已修改，保留新剪辑");
    if (nextEdl !== row.edl_json || canvas.width !== row.canvas_width || canvas.height !== row.canvas_height || canvas.fps !== row.fps)
      run("INSERT INTO assembly_edl_history (id,assembly_id,title,edl_json,status,qc_json,reason,created_at) VALUES (?,?,?,?,?,?,?,?)",
        newId("aed"), id, row.title, row.edl_json, row.status, row.qc_json, "同步当前优选视频（保留原分段、速度及人工排除）", nowIso());
    resizeAssemblyCanvas(id, canvas.width, canvas.height);
    run("UPDATE assemblies SET edl_json=?,fps=?,updated_at=? WHERE id=?",nextEdl, canvas.fps, nowIso(), id);
    run("COMMIT");
  } catch (error) { run("ROLLBACK"); throw error; }
  await runQc(id);
  return getAssembly(id);
}

/**
 * A preferred-video replacement does not normally clear a manual exclusion.
 * But when the user explicitly selects a video for a production shot that an
 * older EDL had excluded, that shot can never satisfy the production assembly
 * gate until it is put back. Reinsert its new clip at the authored shot
 * position without changing any other manual clip edit. QC runs on the next
 * resync/tick.
 */
export function reincludeSelectedShotInAssembly(assemblyId: string, shotId: string, reason = "人工优选视频后重新纳入总装") {
  const row = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", assemblyId);
  if (!row) return { ok: false as const, error: "总装不存在" };
  const edl = readEdl(row);
  const shots = listShots(row.episode_id);
  const shot = shots.find(candidate => candidate.id === shotId);
  const selected = selectedAssets(shotId, "video");
  if (!shot || !selected || !existsSync(selected.path)) {
    return { ok: false as const, error: "本镜还没有可用的优选视频，不能重新纳入总装" };
  }
  if (edl.clips.some(clip => clip.shotId === shotId)) {
    if (!(edl.excludedShotIds ?? []).includes(shotId)) return { ok: true as const, assembly: getAssembly(assemblyId)! };
    const saved = saveAssemblySnapshot(assemblyId, {
      excludedShotIds: (edl.excludedShotIds ?? []).filter(id => id !== shotId), historyReason: reason,
    });
    return saved.ok ? { ok: true as const, assembly: saved.assembly } : saved;
  }
  const shotIndex = shots.findIndex(candidate => candidate.id === shotId);
  const laterShots = new Set(shots.slice(shotIndex + 1).map(candidate => candidate.id));
  const insertion = edl.clips.findIndex(clip => laterShots.has(clip.shotId));
  const clips = [...edl.clips];
  const episode = getEpisode(row.episode_id)!;
  const defaultSpeed = getDrama(episode.dramaId)?.productionContract.pacing.defaultAssemblySpeed ?? DEFAULT_ASSEMBLY_SPEED;
  clips.splice(insertion < 0 ? clips.length : insertion, 0, buildClip(shot, selected, defaultSpeed));
  const saved = saveAssemblySnapshot(assemblyId, {
    clips,
    excludedShotIds: (edl.excludedShotIds ?? []).filter(id => id !== shotId),
    historyReason: reason,
  });
  return saved.ok ? { ok: true as const, assembly: saved.assembly } : saved;
}

type DetectedTrim = {
  inMs: number;
  outMs: number;
  reasons: string[];
};

async function detectBoundaryTrims(filePath: string, sourceInMs: number, sourceOutMs: number): Promise<DetectedTrim> {
  const result = await captureObservedProcess(
    FFMPEG_EXECUTABLE,
    [
      "-hide_banner", "-nostats", "-i", filePath,
      "-vf", "blackdetect=d=0.15:pix_th=0.10,freezedetect=n=-60dB:d=0.45",
      "-an", "-f", "null", process.platform === "win32" ? "NUL" : "/dev/null",
    ],
    { timeoutMs: 60_000 },
  );
  const log = `${result.stderr ?? ""}\n${result.stdout ?? ""}`;
  const black = [...log.matchAll(/black_start:([0-9.]+)\s+black_end:([0-9.]+)/g)].map((match) => ({
    startMs: Number(match[1]) * 1000,
    endMs: Number(match[2]) * 1000,
  }));
  const freezeStarts = [...log.matchAll(/freeze_start:\s*([0-9.]+)/g)].map((match) => Number(match[1]) * 1000);
  const freezeEnds = [...log.matchAll(/freeze_end:\s*([0-9.]+)/g)].map((match) => Number(match[1]) * 1000);
  const freeze = freezeStarts.map((startMs, index) => ({ startMs, endMs: freezeEnds[index] ?? sourceOutMs }));

  let inMs = Math.max(0, sourceInMs);
  let outMs = Math.max(inMs + 400, sourceOutMs);
  const reasons: string[] = [];
  const headThresholdMs = 180;
  const tailThresholdMs = 220;

  for (const interval of [...black, ...freeze]) {
    if (interval.startMs <= inMs + headThresholdMs && interval.endMs > inMs) {
      const next = Math.min(outMs - 400, interval.endMs + 80);
      if (next > inMs + 40) {
        inMs = Math.round(next);
        reasons.push(`删除片头黑帧/冻结 ${Math.round(interval.startMs)}–${Math.round(interval.endMs)}ms`);
      }
    }
    if (interval.endMs >= outMs - tailThresholdMs && interval.startMs < outMs) {
      const next = Math.max(inMs + 400, interval.startMs - 80);
      if (next < outMs - 40) {
        outMs = Math.round(next);
        reasons.push(`删除片尾黑帧/冻结 ${Math.round(interval.startMs)}–${Math.round(interval.endMs)}ms`);
      }
    }
  }
  return { inMs, outMs, reasons };
}

export async function autoTrimAssembly(id: string) {
  const row = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", id);
  if (!row) return null;
  return withMediaWork("assembly-trim", id, row.edl_json, async (progress) => {
  const edl = readEdl(row);
  const changes: { clipId: string; shotId: string; beforeInMs: number; beforeOutMs: number; afterInMs: number; afterOutMs: number; reasons: string[] }[] = [];
  const clips: AssemblyClip[] = [];
  for (const clip of edl.clips) {
    progress(`分析片段 ${clips.length + 1}/${edl.clips.length}`, clips.length / Math.max(1, edl.clips.length));
    const shot = getShot(clip.shotId);
    const asset = shot ? selectedAssets(shot.id, "video") : undefined;
    if (!asset || asset.id !== clip.assetId || !existsSync(asset.path)) { clips.push(clip); continue; }
    const detected = await detectBoundaryTrims(asset.path, clip.sourceInMs, clip.sourceOutMs);
    if (detected.inMs === clip.sourceInMs && detected.outMs === clip.sourceOutMs) { clips.push(clip); continue; }
    changes.push({
      clipId: clip.id, shotId: clip.shotId,
      beforeInMs: clip.sourceInMs, beforeOutMs: clip.sourceOutMs,
      afterInMs: detected.inMs, afterOutMs: detected.outMs, reasons: detected.reasons,
    });
    clips.push({ ...clip, sourceInMs: detected.inMs, sourceOutMs: detected.outMs });
  }
  if (get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", id)?.edl_json !== row.edl_json)
    throw new Error("ASSEMBLY_INPUT_CHANGED：技术修剪期间总装已被修改；保留人工改动，请基于新版重新分析");
  if (changes.length > 0) {
    run("UPDATE assemblies SET edl_json=?, updated_at=? WHERE id=? AND edl_json=?", toJson({ version: 1, clips, excludedShotIds: edl.excludedShotIds ?? [] } satisfies AssemblyEdl), nowIso(), id, row.edl_json);
    await runQc(id);
  }
  return { assembly: getAssembly(id)!, changes };
  });
}

/** Only intersect existing edit ranges with measured source bounds; never re-trim/reorder/rebuild the EDL. */
export async function repairAssemblyOutOfRange(id: string) {
  const row = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", id);
  if (!row) return { ok: false as const, changed: false, reason: "总装不存在", changes: [] };
  return withMediaWork("assembly-boundary-repair", id, row.edl_json, async (progress) => {
    const edl = readEdl(row);
    const changes: { clipId: string; beforeInMs: number; beforeOutMs: number; afterInMs: number; afterOutMs: number; sourceDurationMs: number }[] = [];
    const measured = new Map<string, Probe>();
    const clips: AssemblyClip[] = [];
    for (const clip of edl.clips) {
      progress(`核对素材实际边界 ${clips.length + 1}/${edl.clips.length}`, clips.length / Math.max(1, edl.clips.length));
      const asset = selectedAssets(clip.shotId, "video");
      if (!asset || asset.id !== clip.assetId) return { ok: false as const, changed: false, changes: [], reason: "优选素材已改变，不能借边界修复替换人工剪辑" };
      let probe = measured.get(asset.id);
      if (!probe) { probe = await probeMedia(asset.path); measured.set(asset.id, probe); }
      if (!probe.ok || !probe.durationMs) return { ok: false as const, changed: false, changes: [], reason: `无法实测素材边界：${probe.error ?? clip.id}` };
      if (!Number.isFinite(clip.sourceInMs) || !Number.isFinite(clip.sourceOutMs))
        return { ok: false as const, changed: false, changes: [], reason: "剪辑区间不是有限数字，需要修正输入" };
      const start = Math.max(0, clip.sourceInMs), end = Math.min(clip.sourceOutMs, probe.durationMs);
      // Expanding to a different scene interval just to reach 400ms is editorial work, not a safe clamp.
      if (end - start < 400) return { ok: false as const, changed: false, changes: [], reason: "有效源片段不足 400ms，不能凭空扩展或移动人工选区" };
      if (start !== clip.sourceInMs || end !== clip.sourceOutMs) changes.push({ clipId: clip.id,
        beforeInMs: clip.sourceInMs, beforeOutMs: clip.sourceOutMs, afterInMs: start, afterOutMs: end, sourceDurationMs: probe.durationMs });
      clips.push({ ...clip, sourceInMs: start, sourceOutMs: end });
    }
    if (get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", id)?.edl_json !== row.edl_json
      || edl.clips.some((clip) => selectedAssets(clip.shotId, "video")?.id !== clip.assetId))
      throw new Error("ASSEMBLY_INPUT_CHANGED：边界核对期间剪辑或优选素材已变化，不覆盖人工改动");
    if (changes.length) {
      // The check and write are synchronous on the DB connection; preserve every non-boundary field verbatim.
      run("INSERT INTO assembly_edl_history (id,assembly_id,title,edl_json,status,qc_json,reason,created_at) VALUES (?,?,?,?,?,?,?,?)",
        newId("aed"), id, row.title, row.edl_json, row.status, row.qc_json, "按源视频实测时长修正越界入出点（其余剪辑保留）", nowIso());
      const saved = run("UPDATE assemblies SET edl_json=?,qc_json='{}',status='draft',updated_at=? WHERE id=? AND edl_json=?",
        toJson({ ...fromJson<AssemblyEdl>(row.edl_json, edl), clips }), nowIso(), id, row.edl_json);
      if (Number(saved.changes) !== 1) throw new Error("ASSEMBLY_INPUT_CHANGED：边界修复失去输入版本，不写回旧版");
      run(`DELETE FROM assembly_edl_history WHERE assembly_id=? AND id NOT IN
        (SELECT id FROM assembly_edl_history WHERE assembly_id=? ORDER BY created_at DESC LIMIT 30)`, id, id);
    }
    const qc = await runQc(id);
    return { ok: Boolean(qc?.ok), changed: changes.length > 0, changes, assembly: getAssembly(id)!, qc,
      reason: qc?.ok ? undefined : "边界已核对，但仍有其他 QC 错误，不能放行" };
  });
}

type AssemblyEditInput = { title?: string; clips?: AssemblyClip[]; excludedShotIds?: string[]; historyReason?: string };
/** Synchronous EDL transaction primitive; marks QC pending, never invokes media processing. */
export function saveAssemblySnapshot(id: string, input: AssemblyEditInput) {
  const row = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", id);
  if (!row) return { ok: false as const, error: "总装不存在" };
  const oldEdl = readEdl(row);
  const sourceClips = input.clips ?? oldEdl.clips;
  const clips: AssemblyClip[] = sourceClips.map((clip) => ({
    id: clip.id,
    shotId: clip.shotId,
    assetId: clip.assetId,
    sourceInMs: Math.max(0, Math.round(clip.sourceInMs)),
    sourceOutMs: Math.max(0, Math.round(clip.sourceOutMs)),
    transitionIn: {
      type: clip.transitionIn?.type === "fade" ? "fade" : "hard-cut",
      durationMs: clip.transitionIn?.type === "fade" ? Math.max(0, Math.round(clip.transitionIn.durationMs)) : 0,
    },
    audioEnabled: clip.audioEnabled !== false,
    speed: Number.isFinite(Number(clip.speed)) ? Math.max(0.25, Math.min(4, Number(clip.speed))) : 1,
  }));
  for (const clip of clips) {
    if (!clip.id || !clip.shotId || !clip.assetId) return { ok: false as const, error: "剪辑片段缺少必要字段" };
    if (!Number.isFinite(clip.sourceInMs) || !Number.isFinite(clip.sourceOutMs)) return { ok: false as const, error: "入点/出点必须是数字" };
    if (clip.sourceInMs < 0 || clip.sourceOutMs <= clip.sourceInMs) return { ok: false as const, error: "出点必须大于入点" };
    if (clip.sourceOutMs - clip.sourceInMs < 400) return { ok: false as const, error: "单片段至少保留 400ms" };
    if (!Number.isFinite(clip.speed) || clip.speed < 0.25 || clip.speed > 4) return { ok: false as const, error: "倍速必须在 0.25–4.0 之间" };
  }
  const episodeShotIds = new Set(listShots(row.episode_id).map((shot) => shot.id));
  const nextShotIds = new Set(clips.map((clip) => clip.shotId));
  const oldShotIds = new Set(oldEdl.clips.map((clip) => clip.shotId));
  const excludedShotIds = new Set(
    (input.excludedShotIds ?? oldEdl.excludedShotIds ?? []).filter((shotId) => episodeShotIds.has(shotId)),
  );
  // 兼容旧版界面和其他保存通路：整镜从 EDL 消失时，自动记为人工排除。
  if (input.excludedShotIds === undefined && input.clips !== undefined) {
    for (const shotId of oldShotIds) {
      if (!nextShotIds.has(shotId)) excludedShotIds.add(shotId);
    }
  }
  // 只要镜头重新进入 EDL，就不再视为人工排除。
  for (const shotId of nextShotIds) excludedShotIds.delete(shotId);
  const nextTitle = input.title?.trim() || row.title;
  const nextEdlJson = toJson({ version: 1, clips, excludedShotIds: [...excludedShotIds] } satisfies AssemblyEdl);
  if (nextTitle !== row.title || nextEdlJson !== row.edl_json) {
    run(
      "INSERT INTO assembly_edl_history (id, assembly_id, title, edl_json, status, qc_json, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      newId("aed"), id, row.title, row.edl_json, row.status, row.qc_json, input.historyReason?.trim() || "保存剪辑", nowIso(),
    );
    // 本机项目保留最近 30 版即可，避免长期试剪无限增长。
    run(
      `DELETE FROM assembly_edl_history WHERE assembly_id=? AND id NOT IN (
         SELECT id FROM assembly_edl_history WHERE assembly_id=? ORDER BY created_at DESC LIMIT 30
       )`,
      id, id,
    );
  }
  run(
    "UPDATE assemblies SET title=?, edl_json=?, qc_json='{}', status='draft', updated_at=? WHERE id=?",
    nextTitle,
    nextEdlJson,
    nowIso(), id,
  );
  return { ok: true as const, assembly: getAssembly(id)! };
}

export async function saveAssembly(id: string, input: AssemblyEditInput) {
  const saved = saveAssemblySnapshot(id, input);
  if (!saved.ok) return saved;
  await runQc(id);
  return { ok: true as const, assembly: getAssembly(id)! };
}

function speechConflictsForRange(shotId: string, startMs: number, endMs: number): AssemblySpeechConflict[] {
  const shot = getShot(shotId);
  if (!shot) return [];
  const spec = fromJson<Record<string, unknown>>(shot.specJson, {});
  return ([
    { kind: "dialogue" as const, items: Array.isArray(spec.dialogue) ? spec.dialogue : [] },
    { kind: "narration" as const, items: Array.isArray(spec.narration) ? spec.narration : [] },
  ]).flatMap(({ kind, items }) => items.flatMap((raw) => {
    const cue = raw as Record<string, unknown>;
    const cueStartMs = Math.round(Number(cue.startSec ?? 0) * 1000);
    const cueEndMs = Math.round(Number(cue.endSec ?? 0) * 1000);
    if (!Number.isFinite(cueStartMs) || !Number.isFinite(cueEndMs) || cueEndMs <= startMs || cueStartMs >= endMs) return [];
    return [{
      kind,
      speaker: String(cue.speaker ?? (kind === "narration" ? "旁白" : "角色")),
      text: String(cue.line ?? cue.text ?? "").trim(),
      startSourceMs: cueStartMs,
      endSourceMs: cueEndMs,
    }];
  }));
}

/** 人工区间切除：保留左右内容并用硬切相接，保存前一版 EDL 供撤销。 */
export async function removeAssemblyClipRange(
  assemblyId: string,
  clipId: string,
  startSourceMs: number,
  endSourceMs: number,
  confirmSpeech = false,
) {
  const assembly = getAssembly(assemblyId);
  if (!assembly) return { ok: false as const, error: "总装不存在" };
  const index = assembly.clips.findIndex((clip) => clip.id === clipId);
  const clip = assembly.clips[index];
  if (!clip) return { ok: false as const, error: "找不到要切除的片段" };
  const start = Math.round(startSourceMs);
  const end = Math.round(endSourceMs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < clip.sourceInMs || end > clip.sourceOutMs || end - start < 80) {
    return { ok: false as const, error: "切除区间必须位于当前片段内，且至少持续 80ms" };
  }
  const leftDuration = start - clip.sourceInMs;
  const rightDuration = clip.sourceOutMs - end;
  if (leftDuration > 0 && leftDuration < 400) return { ok: false as const, error: "切除起点距离片段入点不足 400ms；如需删掉开头，请把切除起点设为片段入点" };
  if (rightDuration > 0 && rightDuration < 400) return { ok: false as const, error: "切除终点距离片段出点不足 400ms；如需删掉结尾，请把切除终点设为片段出点" };
  if (leftDuration === 0 && rightDuration === 0) return { ok: false as const, error: "不能切除整个片段；如需删除整镜请使用“移出总装”" };

  const conflicts = speechConflictsForRange(clip.shotId, start, end);
  if (conflicts.length > 0 && !confirmSpeech) {
    return {
      ok: true as const,
      applied: false as const,
      requiresConfirmation: true as const,
      conflicts,
      removedDurationMs: end - start,
    };
  }

  const next = assembly.clips.map((item) => ({
    id: item.id,
    shotId: item.shotId,
    assetId: item.assetId,
    sourceInMs: item.sourceInMs,
    sourceOutMs: item.sourceOutMs,
    transitionIn: { ...item.transitionIn },
    audioEnabled: item.audioEnabled,
    speed: item.speed,
  }));
  const core = next[index]!;
  let mode: "head" | "tail" | "middle";
  if (leftDuration === 0) {
    mode = "head";
    next[index] = { ...core, sourceInMs: end };
  } else if (rightDuration === 0) {
    mode = "tail";
    next[index] = { ...core, sourceOutMs: start };
  } else {
    mode = "middle";
    const left: AssemblyClip = { ...core, sourceOutMs: start, transitionIn: { ...core.transitionIn } };
    const right: AssemblyClip = {
      ...core,
      id: newId("acl"),
      sourceInMs: end,
      transitionIn: { type: "hard-cut", durationMs: 0 },
    };
    next.splice(index, 1, left, right);
  }
  const saved = await saveAssembly(assemblyId, {
    clips: next,
    historyReason: `人工区间切除 · ${clip.shotCode} ${start}–${end}ms`,
  });
  if (!saved.ok) return saved;
  return {
    ok: true as const,
    applied: true as const,
    requiresConfirmation: false as const,
    assembly: saved.assembly,
    conflicts,
    removedDurationMs: end - start,
    mode,
  };
}

/** 在播放头位置把一个 EDL 片段拆成两段；不修改源视频，也不丢失任何画面。 */
export async function splitAssemblyClip(assemblyId: string, clipId: string, atSourceMs: number) {
  const assembly = getAssembly(assemblyId);
  if (!assembly) return { ok: false as const, error: "总装不存在" };
  const index = assembly.clips.findIndex((clip) => clip.id === clipId);
  const clip = assembly.clips[index];
  if (!clip) return { ok: false as const, error: "找不到要切割的片段" };
  const at = Math.round(atSourceMs);
  if (!Number.isFinite(at) || at <= clip.sourceInMs || at >= clip.sourceOutMs) {
    return { ok: false as const, error: "切割点必须位于当前片段内部" };
  }
  if (at - clip.sourceInMs < 400 || clip.sourceOutMs - at < 400) {
    return { ok: false as const, error: "切割点前后各至少保留 400ms；靠近片头或片尾时请直接调整入点/出点" };
  }
  const next = assembly.clips.map((item) => ({
    id: item.id,
    shotId: item.shotId,
    assetId: item.assetId,
    sourceInMs: item.sourceInMs,
    sourceOutMs: item.sourceOutMs,
    transitionIn: { ...item.transitionIn },
    audioEnabled: item.audioEnabled,
    speed: item.speed,
  }));
  const source = next[index]!;
  const left: AssemblyClip = { ...source, sourceOutMs: at, transitionIn: { ...source.transitionIn } };
  const right: AssemblyClip = {
    ...source,
    id: newId("acl"),
    sourceInMs: at,
    transitionIn: { type: "hard-cut", durationMs: 0 },
  };
  next.splice(index, 1, left, right);
  const saved = await saveAssembly(assemblyId, {
    clips: next,
    excludedShotIds: assembly.excludedShotIds,
    historyReason: `人工切割片段 · ${clip.shotCode} @ ${at}ms`,
  });
  if (!saved.ok) return saved;
  return { ok: true as const, assembly: saved.assembly, leftClipId: left.id, rightClipId: right.id, splitSourceMs: at };
}

/** 删除一个已切出的 EDL 片段；只有删掉该镜头最后一段时才将整镜记为人工排除。 */
export async function deleteAssemblyClip(assemblyId: string, clipId: string) {
  const assembly = getAssembly(assemblyId);
  if (!assembly) return { ok: false as const, error: "总装不存在" };
  const index = assembly.clips.findIndex((clip) => clip.id === clipId);
  const clip = assembly.clips[index];
  if (!clip) return { ok: false as const, error: "找不到要删除的片段" };
  const next = assembly.clips.filter((item) => item.id !== clipId).map((item) => ({
    id: item.id,
    shotId: item.shotId,
    assetId: item.assetId,
    sourceInMs: item.sourceInMs,
    sourceOutMs: item.sourceOutMs,
    transitionIn: { ...item.transitionIn },
    audioEnabled: item.audioEnabled,
    speed: item.speed,
  }));
  const removedLastShotFragment = !next.some((item) => item.shotId === clip.shotId);
  const excludedShotIds = removedLastShotFragment
    ? [...new Set([...(assembly.excludedShotIds ?? []), clip.shotId])]
    : (assembly.excludedShotIds ?? []).filter((shotId) => shotId !== clip.shotId);
  const saved = await saveAssembly(assemblyId, {
    clips: next,
    excludedShotIds,
    historyReason: `删除所选片段 · ${clip.shotCode} ${clip.sourceInMs}–${clip.sourceOutMs}ms`,
  });
  if (!saved.ok) return saved;
  const nextSelected = saved.assembly.clips[Math.min(index, Math.max(0, saved.assembly.clips.length - 1))] ?? null;
  return {
    ok: true as const,
    assembly: saved.assembly,
    removedClipId: clipId,
    removedDurationMs: clip.sourceOutMs - clip.sourceInMs,
    removedLastShotFragment,
    nextSelectedClipId: nextSelected?.id ?? null,
  };
}

export function undoAssemblyEdit(id: string) {
  const row = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", id);
  if (!row) return { ok: false as const, error: "总装不存在" };
  const history = get<{ id: string; title: string; edl_json: string; status: AssemblyStatus; qc_json: string; reason: string }>(
    "SELECT id, title, edl_json, status, qc_json, reason FROM assembly_edl_history WHERE assembly_id=? ORDER BY created_at DESC LIMIT 1",
    id,
  );
  if (!history) return { ok: false as const, error: "没有可撤销的剪辑版本" };
  run(
    "UPDATE assemblies SET title=?, edl_json=?, status=?, qc_json=?, updated_at=? WHERE id=?",
    history.title, history.edl_json, history.status, history.qc_json, nowIso(), id,
  );
  run("DELETE FROM assembly_edl_history WHERE id=?", history.id);
  return { ok: true as const, assembly: getAssembly(id)!, undoneReason: history.reason };
}

/** QC dependencies only: no model calls, media probes, EDL edits or QC approval.
 * File identity is included so a recovered/replaced file can wake a failed checkpoint. */
export function assemblyQcInputState(id: string): { episodeId: string; version: string; mediaReady: boolean } | undefined {
  const row = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", id);
  if (!row) return undefined;
  const edl = readEdl(row), excluded = new Set(edl.excludedShotIds ?? []);
  const episodeShots = listShots(row.episode_id);
  let mediaReady = episodeShots.length > 0 && (edl.clips.length > 0 || episodeShots.some(shot => !excluded.has(shot.id)));
  const shots = episodeShots.map(shot => {
    const asset = selectedAssets(shot.id, "video");
    let file: unknown = null, usable = false;
    if (asset) {
      try {
        const stat = statSync(asset.path);
        usable = stat.isFile() && stat.size > 0;
        file = [stat.isFile(), stat.size, stat.mtimeMs, stat.ctimeMs];
      } catch (error) { file = [(error as NodeJS.ErrnoException).code ?? "FILE_UNAVAILABLE"]; }
    }
    if (!excluded.has(shot.id) && !usable) mediaReady = false;
    return [shot.id, shot.code, shot.title, asset ? [asset.id, asset.path, asset.sha256, asset.durationMs, file] : null];
  });
  return { episodeId: row.episode_id, mediaReady,
    version: createHash("sha256").update(JSON.stringify([row.edl_json, row.canvas_width, row.canvas_height, row.fps, shots])).digest("hex") };
}

export async function runQc(id: string): Promise<AssemblyQcReport | null> {
  const row = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", id);
  if (!row) return null;
  return withMediaWork("assembly-qc", id, row.edl_json, async (progress) => {
  const shots = listShots(row.episode_id);
  const selectionVersion = shots.map((shot) => `${shot.id}:${selectedAssets(shot.id, "video")?.id ?? ""}`).join("|");
  const edl = readEdl(row);
  const clipsByShot = new Map<string, AssemblyClip[]>();
  for (const clip of edl.clips) {
    const group = clipsByShot.get(clip.shotId) ?? [];
    group.push(clip);
    clipsByShot.set(clip.shotId, group);
  }
  const issues: AssemblyQcIssue[] = [];
  const missingShots: { id: string; code: string; title: string }[] = [];
  const excludedShots: { id: string; code: string; title: string }[] = [];
  const excludedShotIds = new Set(edl.excludedShotIds ?? []);
  let totalDurationMs = 0;
  for (const shot of shots) {
    progress(`核验 ${shot.code}`, shots.indexOf(shot) / Math.max(1, shots.length));
    const shotClips = clipsByShot.get(shot.id) ?? [];
    if (shotClips.length === 0) {
      if (excludedShotIds.has(shot.id)) {
        excludedShots.push({ id: shot.id, code: shot.code, title: shot.title });
        continue;
      }
      missingShots.push({ id: shot.id, code: shot.code, title: shot.title });
      const selected = selectedAssets(shot.id, "video");
      issues.push({
        level: "error",
        code: selected ? "SHOT_NOT_IN_EDL" : "MISSING_SHOT",
        message: selected
          ? `${shot.code} 已有优选视频但未进入总装；请同步素材，或明确标记为“移出总装”`
          : `${shot.code} 还没有优选视频`,
        shotId: shot.id,
      });
      continue;
    }
    const asset = selectedAssets(shot.id, "video");
    if (!asset || shotClips.some((clip) => asset.id !== clip.assetId)) {
      issues.push({ level: "error", code: "ASSET_CHANGED", message: `${shot.code} 的优选视频已变化，请先同步素材`, shotId: shot.id, clipId: shotClips[0]?.id });
      continue;
    }
    const probe = await probeMedia(asset.path);
    if (!probe.ok) {
      issues.push({ level: "error", code: "MEDIA_UNREADABLE", message: `${shot.code} 视频无法读取：${probe.error ?? "未知错误"}`, shotId: shot.id, clipId: shotClips[0]?.id });
      continue;
    }
    for (const clip of shotClips) {
      if (probe.durationMs && clip.sourceOutMs > probe.durationMs + 50) {
        issues.push({ level: "error", code: "OUT_OF_RANGE", message: `${shot.code} 出点超出源视频时长`, shotId: shot.id, clipId: clip.id });
      }
      totalDurationMs += effectiveClipDurationMs(clip);
    }
    if (probe.width && probe.height && (probe.width !== row.canvas_width || probe.height !== row.canvas_height)) {
      issues.push({ level: "warning", code: "CANVAS_MISMATCH", message: `${shot.code} 原始画幅 ${probe.width}×${probe.height}，渲染时会等比适配到 ${row.canvas_width}×${row.canvas_height}`, shotId: shot.id, clipId: shotClips[0]?.id });
    }
    if (!probe.hasAudio) {
      issues.push({ level: "warning", code: "NO_AUDIO", message: `${shot.code} 没有音轨，将使用静音占位`, shotId: shot.id, clipId: shotClips[0]?.id });
    }
  }
  const report: AssemblyQcReport = {
    ok: issues.every((issue) => issue.level !== "error"),
    generatedAt: nowIso(),
    totalDurationMs,
    clipCount: edl.clips.length,
    missingShots,
    excludedShots,
    issues,
  };
  const currentSelectionVersion = listShots(row.episode_id).map((shot) => `${shot.id}:${selectedAssets(shot.id, "video")?.id ?? ""}`).join("|");
  if (currentSelectionVersion !== selectionVersion) throw new Error("ASSEMBLY_INPUT_CHANGED：QC 期间优选视频已更新，旧检查结果不写回新版");
  assertMediaWorkCurrent();
  const saved = run(
    "UPDATE assemblies SET qc_json=?, status=?, updated_at=? WHERE id=? AND edl_json=? AND canvas_width=? AND canvas_height=? AND fps=?",
    toJson(report), report.ok ? "ready" : "draft", nowIso(), id, row.edl_json, row.canvas_width, row.canvas_height, row.fps,
  );
  if (Number(saved.changes) !== 1) throw new Error("ASSEMBLY_INPUT_CHANGED：QC 期间总装已修改，旧检查结果不写回新版");
  return report;
  });
}

export async function queueAssemblyRender(id: string) {
  captureMediaQueueOwner();
  reconcileMediaQueueOwners("assembly-render");
  const assembly = getAssembly(id);
  if (!assembly) return { ok: false as const, error: "总装不存在" };
  const active = get<{ id: string }>(
    "SELECT id FROM assembly_renders WHERE assembly_id=? AND status IN ('queued','running','paused') LIMIT 1",
    id,
  );
  if (active) return { ok: true as const, render: get<RenderRow>("SELECT * FROM assembly_renders WHERE id=?", active.id)! };
  // Explicit new rendering applies the sample route, including an older assembly.
  // Merely opening historical delivery never rewrites its mode or outputs.
  if (assemblyDeliveryMode(id) === "direct" && episodeUsesSampleVideo(assembly.episodeId)) {
    if (get("SELECT id FROM assembly_subtitle_tracks WHERE assembly_id=? AND status IN ('queued','running','paused','cancelled')", id))
      return {ok:false as const,error:"原字幕合成仍在执行、暂停或取消，请先处理原任务再启用超分通道"};
    const canvas = canvasForEpisode(getEpisode(assembly.episodeId)!, assembly.clips);
    resizeAssemblyCanvas(id, canvas.width, canvas.height);
    run("UPDATE assemblies SET delivery_mode='upscale',include_bgm=1 WHERE id=?",id);
  }
  const qc = await runQc(id);
  if (!qc?.ok) return { ok: false as const, error: "QC 未通过：仍有缺失镜头或无效片段，不能正式渲染。" };
  const owner = captureMediaQueueOwner();
  const concurrentlyQueued = get<RenderRow>("SELECT * FROM assembly_renders WHERE assembly_id=? AND status IN ('queued','running','paused') LIMIT 1", id);
  if (concurrentlyQueued) return { ok: true as const, render: concurrentlyQueued };
  const renderId = newId("rnd");
  const source = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", id)!;
  const sourceEdlHash = createHash("sha256").update(source.edl_json).digest("hex");
  run(
    "INSERT INTO assembly_renders (id, assembly_id, status, source_edl_hash, source_input_version, created_at, business_owner_json) VALUES (?, ?, 'queued', ?, ?, ?, ?)",
    renderId, id, sourceEdlHash, assemblyRenderInputVersion(id), nowIso(), owner,
  );
  run("UPDATE assemblies SET status='rendering', updated_at=? WHERE id=?", nowIso(), id);
  return { ok: true as const, render: get<RenderRow>("SELECT * FROM assembly_renders WHERE id=?", renderId)! };
}

export function publicRender(row: RenderRow) {
  return {
    id: row.id,
    assemblyId: row.assembly_id,
    status: row.status,
    progress: row.progress,
    outputPath: row.output_path,
    fileName: row.output_path ? basename(row.output_path) : null,
    width: row.width,
    height: row.height,
    durationMs: row.duration_ms,
    sourceEdlHash: row.source_edl_hash || null,
    sourceInputVersion: row.source_input_version || null,
    pinned: row.status === "queued" && row.priority > 0,
    prioritizedAt: row.prioritized_at,
    error: fromJson<{ code: string; message: string } | null>(row.error_json, null),
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export function getAssemblyRender(id: string) {
  const row = get<RenderRow>("SELECT * FROM assembly_renders WHERE id=?", id);
  return row ? publicRender(row) : null;
}

export function listAssemblyRenderFeed(limit = 50, dramaId?: string) {
  const rows = all<RenderRow & {
    drama_id: string; assembly_title: string; drama_title: string; episode_code: string; episode_title: string;
  }>(
    `SELECT r.*, a.title AS assembly_title, d.id AS drama_id, d.title AS drama_title,
            e.code AS episode_code, e.title AS episode_title
       FROM assembly_renders r
       JOIN assemblies a ON a.id=r.assembly_id
       JOIN episodes e ON e.id=a.episode_id
       JOIN dramas d ON d.id=e.drama_id
      ${dramaId ? "WHERE d.id=?" : ""}
      ORDER BY CASE WHEN r.status='queued' AND r.priority>0 THEN 0 WHEN r.status='running' THEN 1 ELSE 2 END,
               r.prioritized_at DESC, r.created_at DESC
      LIMIT ?`,
    ...(dramaId ? [dramaId] : []), Math.max(1, Math.min(200, limit)),
  );
  return rows.map((row) => ({
    ...publicRender(row),
    dramaId: row.drama_id,
    assemblyTitle: row.assembly_title,
    dramaTitle: row.drama_title,
    episodeCode: row.episode_code,
    episodeTitle: row.episode_title,
  }));
}

export function listAssemblyRenders(assemblyId: string) {
  return all<RenderRow>(
    "SELECT * FROM assembly_renders WHERE assembly_id=? ORDER BY created_at DESC LIMIT 20",
    assemblyId,
  ).map(publicRender);
}

export function prioritizeQueuedAssemblyRender(id: string, pinned: boolean) {
  const before = get<RenderRow>("SELECT * FROM assembly_renders WHERE id=?", id);
  if (!before) return { ok: false as const, reason: "not_found" as const };
  if (before.status !== "queued") return { ok: false as const, reason: "not_queued" as const, render: publicRender(before) };
  const changed = run(
    "UPDATE assembly_renders SET priority=?, prioritized_at=? WHERE id=? AND status='queued'",
    pinned ? 1 : 0, pinned ? nowIso() : null, id,
  );
  const after = get<RenderRow>("SELECT * FROM assembly_renders WHERE id=?", id)!;
  if (Number(changed.changes) !== 1) return { ok: false as const, reason: "not_queued" as const, render: publicRender(after) };
  return { ok: true as const, render: publicRender(after) };
}

function safeName(value: string): string {
  return value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/\s+/g, "_").slice(0, 100) || "assembly";
}

function localTimestamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function fileSafeTitle(value: string): string {
  return value.normalize("NFC").replace(/[\s<>:"/\\|?*，。！？、·]+/g, "").slice(0, 70) || "漫剧";
}

function buildAssemblyFileName(input: {
  dramaTitle: string; seasonNo: number | null; episodeCode: string; version: number; createdAt: string; renderId: string;
}): string {
  const season = `S${String(input.seasonNo ?? 1).padStart(2, "0")}`;
  const version = `v${String(input.version).padStart(3, "0")}`;
  const hash = createHash("sha1").update(input.renderId).digest("hex").slice(0, 8);
  return `${fileSafeTitle(input.dramaTitle)}_${season}_${input.episodeCode}_成片_${version}_${localTimestamp(new Date(input.createdAt))}_${hash}.mp4`;
}

export function assemblyRenderDownloadName(renderId: string): string | null {
  const row = get<{
    id: string; assembly_id: string; created_at: string; drama_title: string;
    season_no: number | null; episode_code: string;
  }>(
    `SELECT r.id, r.assembly_id, r.created_at, d.title AS drama_title,
            e.season_no, e.code AS episode_code
       FROM assembly_renders r
       JOIN assemblies a ON a.id=r.assembly_id
       JOIN episodes e ON e.id=a.episode_id
       JOIN dramas d ON d.id=e.drama_id
      WHERE r.id=?`,
    renderId,
  );
  if (!row) return null;
  const version = get<{ v: number }>(
    "SELECT COUNT(*) AS v FROM assembly_renders WHERE assembly_id=? AND created_at<=?",
    row.assembly_id, row.created_at,
  )?.v ?? 1;
  return buildAssemblyFileName({
    dramaTitle: row.drama_title,
    seasonNo: row.season_no,
    episodeCode: row.episode_code,
    version,
    createdAt: row.created_at,
    renderId: row.id,
  });
}

function clipLabel(clip: AssemblyClip): string {
  const shot = getShot(clip.shotId);
  return shot ? `${shot.code} ${shot.title}` : clip.shotId;
}

async function renderAssembly(assemblyId: string, renderId: string, startedAt: string): Promise<void> {
  const assemblyRow = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", assemblyId);
  if (!assemblyRow) throw new Error("总装不存在");
  const sourceHash = createHash("sha256").update(assemblyRow.edl_json).digest("hex");
  const receipt = get<RenderRow>("SELECT * FROM assembly_renders WHERE id=?", renderId);
  if (receipt?.source_edl_hash !== sourceHash || !assemblyRenderInputCurrent(assemblyId, receipt?.source_input_version))
    throw new Error("ASSEMBLY_INPUT_CHANGED：排队后总装已修改，不将旧渲染任务悄悄改绑到新版");
  const edl = readEdl(assemblyRow);
  if (edl.clips.length === 0) throw new Error("没有可渲染片段");
  const episode = getEpisode(assemblyRow.episode_id);
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  if (!episode || !drama) throw new Error("总装所属项目不存在");
  const clips: { clip: AssemblyClip; asset: Asset; probe: Probe; sourceInMs: number; sourceOutMs: number; speed: number; durationMs: number }[] = [];
  for (const clip of edl.clips) {
    const shot = getShot(clip.shotId);
    const asset = shot ? selectedAssets(shot.id, "video") : undefined;
    if (!asset || asset.id !== clip.assetId) throw new Error(`${clipLabel(clip)} 的素材已经变化，请先同步素材`);
    if (!existsSync(asset.path)) throw new Error(`${clipLabel(clip)} 的视频文件不存在`);
    const probe = await probeMedia(asset.path);
    if (!probe.ok || !probe.durationMs) throw new Error(`${clipLabel(clip)} 无法读取：${probe.error ?? "未知错误"}`);
    const sourceInMs = Math.max(0, Math.min(clip.sourceInMs, probe.durationMs - 400));
    const sourceOutMs = Math.max(sourceInMs + 400, Math.min(clip.sourceOutMs, probe.durationMs));
    const speed = clipSpeed(clip);
    clips.push({ clip, asset, probe, sourceInMs, sourceOutMs, speed, durationMs: (sourceOutMs - sourceInMs) / speed });
  }

  const projectAssets = projectAssetDir(drama.id);
  const tempDir = join(projectAssets, "assembly", assemblyId, renderId);
  mkdirSync(tempDir, { recursive: true });
  const outputDir = join(projectAssets, "assembly-exports");
  mkdirSync(outputDir, { recursive: true });
  const version = get<{ v: number }>(
    "SELECT COUNT(*) AS v FROM assembly_renders WHERE assembly_id=?",
    assemblyId,
  )?.v ?? 1;
  const outputPath = join(outputDir, buildAssemblyFileName({
    dramaTitle: drama?.title ?? "漫剧",
    seasonNo: episode?.seasonNo ?? null,
    episodeCode: episode?.code ?? "E00",
    version,
    createdAt: nowIso(),
    renderId,
  }));

  const canvas = sourcePreservingCanvas(assemblyRow.canvas_width, assemblyRow.canvas_height, clips.map(c => c.probe));
  const pixelFormat = sourcePreservingPixelFormat(clips.map(c => c.probe.pixelFormat));
  const hasFade = clips.some((c, i) => i > 0 && c.clip.transitionIn?.type === "fade" && c.clip.transitionIn.durationMs >= 80);
  // Only xfade requires CFR. Use at least the fastest source time grid after speed,
  // never the nominal assembly 24fps which discarded original frames.
  const fadeFps = Math.max(assemblyRow.fps, ...clips.map(c => Math.ceil((c.probe.nominalFps ?? c.probe.fps ?? assemblyRow.fps) * c.speed)));
  const frameFilter = hasFade ? `,fps=${fadeFps}` : "";
  // Packet copy is safe for entire, matching clips. Arbitrary frame-exact cuts,
  // speed changes, padding and fades take the pixel-lossless filter path instead.
  const streamCopy = clips.every(c => c.speed === 1 && c.clip.audioEnabled && c.probe.hasAudio
    && c.sourceInMs === 0 && c.sourceOutMs === c.probe.durationMs
    && c.probe.width === canvas.width && c.probe.height === canvas.height
    && c.probe.streamSignature === clips[0].probe.streamSignature) && !hasFade;
  const audioCopy = !hasFade && clips.every(c => c.speed === 1 && c.clip.audioEnabled && c.probe.hasAudio
    && c.sourceInMs === 0 && c.sourceOutMs === c.probe.durationMs)
    && audioCopyCompatible(clips.map(c => c.probe.audioStream));
  const args: string[] = ["-hide_banner", "-nostdin", "-y"];
  for (const item of clips) args.push("-i", item.asset.path);
  const filters: string[] = [];
  clips.forEach((item, index) => {
    const start = (item.sourceInMs / 1000).toFixed(3);
    const end = (item.sourceOutMs / 1000).toFixed(3);
    filters.push(
      // Audio/container tails and fps rounding can outlive the last video frame.
      // Fill only that tail to the confirmed clip span before concat/xfade;
      // otherwise a fade offset can lie beyond EOF and discard every later shot.
      `[${index}:v]trim=start=${start}:end=${end},setpts=(PTS-STARTPTS)/${item.speed},scale=${canvas.width}:${canvas.height}:force_original_aspect_ratio=decrease,pad=${canvas.width}:${canvas.height}:(ow-iw)/2:(oh-ih)/2,setsar=1${frameFilter},format=${pixelFormat},tpad=stop_mode=clone:stop=-1,trim=duration=${(item.durationMs / 1000).toFixed(6)},settb=AVTB[v${index}]`,
    );
    if (audioCopy) return;
    if (item.probe.hasAudio && item.clip.audioEnabled) {
      filters.push(
        `[${index}:a]atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS${atempoFilter(item.speed)},aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${index}]`,
      );
    } else {
      const duration = item.durationMs / 1000;
      filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${duration},asetpts=PTS-STARTPTS[a${index}]`);
    }
  });

  let currentV = "v0";
  let currentA = "a0";
  let currentDuration = clips[0].durationMs / 1000;
  for (let index = 1; index < clips.length; index += 1) {
    const item = clips[index];
    const transition = item.clip.transitionIn ?? { type: "hard-cut", durationMs: 0 };
    const nextDuration = item.durationMs / 1000;
    const requested = transition.type === "fade" ? Math.max(0, transition.durationMs) / 1000 : 0;
    const fade = Math.min(requested, currentDuration / 2, nextDuration / 2);
    if (fade >= 0.08) {
      const offset = Math.max(0, currentDuration - fade);
      filters.push(`[${currentV}][v${index}]xfade=transition=fade:duration=${fade.toFixed(3)}:offset=${offset.toFixed(3)}[vx${index}]`);
      if (!audioCopy) filters.push(`[${currentA}][a${index}]acrossfade=d=${fade.toFixed(3)}:c1=tri:c2=tri[ax${index}]`);
      currentDuration = currentDuration + nextDuration - fade;
    } else {
      filters.push(`[${currentV}][v${index}]concat=n=2:v=1:a=0[vx${index}]`);
      if (!audioCopy) filters.push(`[${currentA}][a${index}]concat=n=2:v=0:a=1[ax${index}]`);
      currentDuration += nextDuration;
    }
    currentV = `vx${index}`;
    currentA = `ax${index}`;
  }

  const totalDuration = currentDuration;

  if (streamCopy) {
    const concatPath = join(tempDir, "source-clips.ffconcat");
    writeFileSync(concatPath, ["ffconcat version 1.0", ...clips.map(c => concatFileEntry(c.asset.path)), ""].join("\n"), "utf8");
    args.splice(3);
    args.push("-f", "concat", "-safe", "0", "-i", concatPath,
      "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-movflags", "+faststart",
      "-progress", "pipe:1", "-nostats", outputPath);
  } else {
    let audioMap = `[${currentA}]`;
    if (audioCopy) {
      const path = join(tempDir, "audio-clips.ffconcat");
      writeMediaConcat(path, clips.map(c => ({ path: c.asset.path, durationMs: c.durationMs })));
      args.push("-f", "concat", "-safe", "0", "-auto_convert", "0", "-i", path);
      audioMap = `${clips.length}:a:0`;
    }
    args.push(
    "-filter_complex", filters.join(";"),
    "-map", `[${currentV}]`, "-map", audioMap,
    ...losslessVideoArgs(pixelFormat),
    ...(audioCopy ? ["-c:a", "copy"] : losslessAudioArgs()),
    "-movflags", "+faststart",
    "-progress", "pipe:1", "-nostats",
    outputPath,
  );
  }

  let lastProgressUpdate = 0;
  await runObservedProcess(FFMPEG_EXECUTABLE, args, { timeoutMs: 60 * 60_000, idleTimeoutMs: 2 * 60_000,
  onOutput(chunk) {
    for (const line of chunk.split(/\r?\n/)) {
      const match = /^out_time_us=(\d+)/.exec(line.trim());
      if (!match) continue;
      const now = Date.now();
      if (now - lastProgressUpdate < 1000) continue;
      lastProgressUpdate = now;
      const seconds = Number(match[1]) / 1_000_000;
      run("UPDATE assembly_renders SET progress=? WHERE id=? AND status='running' AND started_at=?", Math.min(0.94, seconds / Math.max(0.1, totalDuration) * 0.94), renderId, startedAt);
    }
  },
  });
  const outputProbe = await probeMedia(outputPath);
  if (!outputProbe.ok) throw new Error(`成片校验失败：${outputProbe.error ?? "未知错误"}`);
  assertAssemblyStreamCoverage(outputProbe, totalDuration * 1000, assemblyRow.fps, clips.length);
  run("UPDATE assembly_renders SET progress=0.96 WHERE id=? AND status='running' AND started_at=?", renderId, startedAt);
  await captureObservedProcess(FFMPEG_EXECUTABLE, [
    "-v", "error", "-i", outputPath,
    "-map", "0:v:0", "-map", "0:a?", "-f", "null", process.platform === "win32" ? "NUL" : "/dev/null",
  ], { timeoutMs: 240_000 });
  if (!assemblyRenderInputCurrent(assemblyId, receipt.source_input_version))
    throw new Error("ASSEMBLY_INPUT_CHANGED：渲染期间剪辑或优选素材已改变；不将旧版输出标记为当前成果");
  const completed = run(
    `UPDATE assembly_renders
        SET status='succeeded', progress=1, output_path=?, width=?, height=?, duration_ms=?, error_json=NULL, finished_at=?
      WHERE id=? AND status='running' AND started_at=?`,
    outputPath, outputProbe.width ?? assemblyRow.canvas_width, outputProbe.height ?? assemblyRow.canvas_height,
    outputProbe.durationMs ?? null, nowIso(), renderId, startedAt,
  );
  if (Number(completed.changes) !== 1) throw new Error("ASSEMBLY_ATTEMPT_CHANGED：渲染执行权已变化，不覆盖新一轮结果");
  run("UPDATE assemblies SET status='rendered', updated_at=? WHERE id=? AND edl_json=?", nowIso(), assemblyId, assemblyRow.edl_json);
  // Speech work has its own durable queue; successful video is never invalidated
  // by a missing model or a subtitle edit. Existing authored cues stay intact.
  try {
    const {prepareRenderedAssemblySubtitles}=await import("./subtitles.ts");
    const {preserveLegacySubtitleRetryBasis}=await import("../pipeline/episode-pipeline.ts");
    preserveLegacySubtitleRetryBasis(assemblyId,renderId);
    prepareRenderedAssemblySubtitles(assemblyId,renderId);
  } catch(error) { console.error("[字幕时间校准] 总装已完成，字幕接续需处理",assemblyId,error); }
}

export async function tickAssemblyRender(): Promise<{ did: boolean; renderId?: string; status?: AssemblyRenderStatus }> {
  reconcileMediaQueueOwners("assembly-render");
  const queued = get<RenderRow>(
    `SELECT * FROM assembly_renders WHERE status='queued'
      AND NOT EXISTS (SELECT 1 FROM media_work_runs m WHERE m.status='running'
        AND m.kind='assembly-render' AND m.target_id=assembly_renders.assembly_id)
      ORDER BY priority DESC,
               CASE WHEN priority > 0 THEN prioritized_at END DESC,
               created_at ASC LIMIT 1`,
  );
  if (!queued) return { did: false };
  return executeAssemblyRender(queued);
}

async function executeAssemblyRender(queued: RenderRow): Promise<{ did: boolean; renderId?: string; status?: AssemblyRenderStatus }> {
  const startedAt = nowIso();
  try {
    const rendered = await withQueuedMediaWork("assembly-render", queued.id, queued.assembly_id, queued.source_input_version,
      async (progress) => {
        // Acquire the persistent execution lease before exposing a running business row.
        const claimed = run("UPDATE assembly_renders SET status='running', progress=0, started_at=? WHERE id=? AND status='queued' AND source_edl_hash=? AND source_input_version=?", startedAt, queued.id, queued.source_edl_hash, queued.source_input_version);
        if (Number(claimed.changes) !== 1) return false;
        progress("渲染与完整解码校验");
        await renderAssembly(queued.assembly_id, queued.id, startedAt);
        return true;
      });
    if (!rendered) return { did: false };
    return { did: true, renderId: queued.id, status: "succeeded" };
  } catch (error) {
    const controlled = settleMediaQueueControl("assembly-render", queued.id, startedAt, error);
    if (controlled) return { did: true, renderId: queued.id, status: controlled };
    if ((error as { code?: string }).code === "MEDIA_WORK_BUSY") {
      run("UPDATE assembly_renders SET status='queued',started_at=NULL WHERE id=? AND status='running' AND started_at=?", queued.id, startedAt);
      return { did: true, renderId: queued.id, status: "queued" };
    }
    const message = error instanceof Error ? error.message : String(error);
    const failed = run(
      "UPDATE assembly_renders SET status='failed', error_json=?, finished_at=? WHERE id=? AND status='running' AND started_at=?",
      toJson({ code: "RENDER_FAILED", message }), nowIso(), queued.id, startedAt,
    );
    const current = get<AssemblyRow>("SELECT * FROM assemblies WHERE id=?", queued.assembly_id);
    if (Number(failed.changes) === 1 && current && assemblyRenderInputCurrent(queued.assembly_id, queued.source_input_version))
      run("UPDATE assemblies SET status='failed', updated_at=? WHERE id=?", nowIso(), queued.assembly_id);
    return { did: true, renderId: queued.id, status: "failed" };
  }
}

/** Explicit feature export owns only this assembly's local render. It never
 * dispatches unrelated queues or generates replacement shots. */
export async function ensureAssemblyFeatureMaster(id: string): Promise<RenderRow> {
  const version=assemblyRenderInputVersion(id);
  if(!version)throw new Error("总装不存在");
  const current=()=>all<RenderRow>("SELECT * FROM assembly_renders WHERE assembly_id=? AND status='succeeded' AND source_input_version=? ORDER BY created_at DESC",id,version)
    .find(row=>row.output_path && existsSync(row.output_path));
  const existing=current();if(existing)return existing;
  const queued=await queueAssemblyRender(id);
  if(!queued.ok)throw new Error(queued.error);
  if(queued.render.source_input_version!==version)throw new Error("原母版任务使用不同的剪辑配置，请先处理该任务；未重置原任务");
  if(queued.render.status==="queued")await executeAssemblyRender(queued.render);
  const deadline=Date.now()+60*60_000;
  while(true){
    assertMediaWorkCurrent();
    const rendered=current();if(rendered)return rendered;
    const state=get<RenderRow>("SELECT * FROM assembly_renders WHERE id=?",queued.render.id);
    if(!state || !["queued","running"].includes(state.status))
      throw new Error(state?.error_json ? fromJson<{message?:string}>(state.error_json,{}).message ?? "当前母版未完成" : "当前母版任务已暂停、取消或失败；原任务保留");
    if(Date.now()>=deadline)throw new Error("等待当前母版超时；原任务保留，完成后可再次下载");
    await new Promise(resolve=>setTimeout(resolve,500));
  }
}

/**
 * 先由 recoverInterruptedMediaWork 核对执行器及子进程；仍有运行回执的目标不可重置。
 * 无持有者的业务记录按原编号接回，保留源视频、EDL、排队时间与优先级。
 */
export function recoverInterruptedAssemblyRenders(): number {
  const recovered = run(
    `UPDATE assembly_renders
        SET status='queued', progress=0, output_path=NULL, error_json=NULL,
            started_at=NULL, finished_at=NULL
      WHERE status='running'
        AND NOT EXISTS (SELECT 1 FROM media_work_runs m WHERE m.status='running'
          AND m.kind='assembly-render' AND m.target_id=assembly_renders.assembly_id)`,
  );
  run(
    `UPDATE assemblies
        SET status='ready', updated_at=?
      WHERE status='rendering'
        AND id NOT IN (SELECT assembly_id FROM assembly_renders WHERE status IN ('queued','running'))`,
    nowIso(),
  );
  return Number(recovered.changes);
}
