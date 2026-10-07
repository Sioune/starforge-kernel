import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { buildShotMediaPath } from "../assets/shot-media-naming.ts";
import { all, ensureProjectDirectories, fromJson, get, newId, nowIso, projectAssetDir, run, toJson } from "../db.ts";
import { createShotAsset, getAsset, getDrama, getEpisode, getShot, listAssets, type Asset } from "../domain.ts";
import { FFMPEG_EXECUTABLE, FFPROBE_EXECUTABLE } from "../system-tools.ts";
import { captureObservedProcess, runObservedProcess } from "../runtime/process-watchdog.ts";
import { assertMediaWorkCurrent, withMediaWork } from "../runtime/media-work.ts";
import { concatFileEntry, losslessVideoArgs, sourcePreservingPixelFormat } from "../assembly/video-quality.ts";

const MANUAL_EDIT_POLICY = "source-pixels-lossless-v1";

export type ManualVideoSegment = { assetId: string; startMs: number; endMs: number };
export type ManualVideoEditStatus = "queued" | "running" | "succeeded" | "failed";
export type ManualVideoEdit = {
  id: string;
  shotId: string | null;
  status: ManualVideoEditStatus;
  segments: ManualVideoSegment[];
  outputAssetId: string;
  progressText: string;
  errorText: string;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

type EditRow = {
  id: string; shot_id: string | null; status: string; segments_json: string; output_asset_id: string;
  progress_text: string; error_text: string; created_at: string; updated_at: string;
  started_at: string | null; finished_at: string | null;
};

export class ManualVideoEditError extends Error {
  code: string;
  httpStatus: number;
  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function toEdit(row: EditRow): ManualVideoEdit {
  return {
    id: row.id, shotId: row.shot_id, status: row.status as ManualVideoEditStatus,
    segments: fromJson<ManualVideoSegment[]>(row.segments_json, []), outputAssetId: row.output_asset_id,
    progressText: row.progress_text, errorText: row.error_text, createdAt: row.created_at,
    updatedAt: row.updated_at, startedAt: row.started_at, finishedAt: row.finished_at,
  };
}

export function getManualVideoEdit(id: string): ManualVideoEdit | undefined {
  const row = get<EditRow>("SELECT * FROM shot_video_edits WHERE id=?", id);
  return row ? toEdit(row) : undefined;
}

export function listManualVideoEdits(shotId: string, limit = 20): ManualVideoEdit[] {
  return all<EditRow>(
    "SELECT * FROM shot_video_edits WHERE shot_id=? ORDER BY created_at DESC LIMIT ?",
    shotId, Math.max(1, Math.min(100, Math.floor(limit))),
  ).map(toEdit);
}

type EditMedia = { width: number; height: number; durationMs: number; hasAudio: boolean;
  pixelFormat: string; sampleAspectRatio: string; streamSignature: string; sampleRate: number; channels: number;
  colorArgs: string[] };
async function probeVideo(path: string): Promise<EditMedia> {
  try {
  const result = await captureObservedProcess(FFPROBE_EXECUTABLE, [
    "-v", "error", "-show_streams", "-show_data_hash", "sha256", "-show_entries", "format=duration", "-of", "json", path,
  ], { timeoutMs: 30_000 });
    const parsed = JSON.parse(result.stdout || "{}") as {
      streams?: Record<string, unknown>[];
      format?: { duration?: string };
    };
    const video = parsed.streams?.find((stream) => stream.codec_type === "video");
    const width = Number(video?.width ?? 0);
    const height = Number(video?.height ?? 0);
    const durationMs = Math.round(Number(parsed.format?.duration ?? 0) * 1000);
    if (!(width > 0 && height > 0 && durationMs > 0)) throw new Error("缺少有效画面或时长");
    const audio = parsed.streams?.find((stream) => stream.codec_type === "audio");
    const signatureKeys = ["codec_name", "codec_tag_string", "profile", "level", "width", "height", "pix_fmt",
      "sample_aspect_ratio", "time_base", "r_frame_rate", "sample_rate", "channels", "channel_layout",
      "color_range", "color_space", "color_transfer", "color_primaries", "extradata_hash"];
    const signature = (stream: Record<string, unknown> | undefined) => stream
      ? Object.fromEntries(signatureKeys.map(key => [key, stream[key] ?? null])) : null;
    const colorArgs = [["color_range", "-color_range"], ["color_space", "-colorspace"],
      ["color_transfer", "-color_trc"], ["color_primaries", "-color_primaries"]]
      .flatMap(([key, flag]) => video?.[key] && video[key] !== "unknown" ? [flag, String(video[key])] : []);
    return { width, height, durationMs, hasAudio: Boolean(audio), pixelFormat: String(video?.pix_fmt ?? ""),
      sampleAspectRatio: String(video?.sample_aspect_ratio ?? "1:1").replace("N/A", "1:1"),
      streamSignature: JSON.stringify([signature(video), signature(audio)]),
      sampleRate: Number(audio?.sample_rate ?? 48000), channels: Number(audio?.channels ?? 2), colorArgs };
  } catch (error) {
    throw new ManualVideoEditError("VIDEO_PROBE_FAILED", `视频媒体信息无效，无法精剪：${error instanceof Error ? error.message : String(error)}`, 422);
  }
}

async function validateSegments(shotId: string, input: unknown): Promise<ManualVideoSegment[]> {
  if (!Array.isArray(input) || input.length < 1 || input.length > 12) {
    throw new ManualVideoEditError("SEGMENTS_INVALID", "请选择 1–12 段保留区间");
  }
  const candidates = new Map(listAssets(shotId).filter((asset) => asset.kind === "video").map((asset) => [asset.id, asset]));
  let totalMs = 0;
  const segments: ManualVideoSegment[] = [];
  for (const [index, value] of input.entries()) {
    const raw = value as Partial<ManualVideoSegment> | null;
    const assetId = typeof raw?.assetId === "string" ? raw.assetId : "";
    const startMs = Number(raw?.startMs);
    const endMs = Number(raw?.endMs);
    const asset = candidates.get(assetId);
    if (!asset || !existsSync(asset.path)) {
      throw new ManualVideoEditError("SOURCE_NOT_FOUND", `第 ${index + 1} 段视频不存在、丢失或不属于当前分镜`, 422);
    }
    if (!Number.isInteger(startMs) || !Number.isInteger(endMs) || startMs < 0 || endMs - startMs < 200) {
      throw new ManualVideoEditError("SEGMENT_RANGE_INVALID", `第 ${index + 1} 段须至少保留 0.2 秒，起止时间以毫秒计`);
    }
    const durationMs = asset.durationMs ?? (await probeVideo(asset.path)).durationMs;
    if (endMs > durationMs + 100) {
      throw new ManualVideoEditError("SEGMENT_OUT_OF_BOUNDS", `第 ${index + 1} 段终点超过源视频时长`, 422);
    }
    totalMs += endMs - startMs;
    segments.push({ assetId, startMs, endMs });
  }
  if (totalMs > 120_000) throw new ManualVideoEditError("EDIT_TOO_LONG", "合成时长最多 120 秒");
  return segments;
}

export async function queueManualVideoEdit(shotId: string, input: unknown): Promise<ManualVideoEdit> {
  const shot = getShot(shotId);
  if (!shot) throw new ManualVideoEditError("SHOT_NOT_FOUND", "分镜不存在", 404);
  const segments = await validateSegments(shotId, input);
  const active = get<{ id: string }>(
    "SELECT id FROM shot_video_edits WHERE shot_id=? AND status IN ('queued','running') LIMIT 1", shotId,
  );
  if (active) throw new ManualVideoEditError("EDIT_IN_PROGRESS", "本镜已有精剪合成任务，请等待完成后再提交", 409);
  const id = newId("vcut");
  const now = nowIso();
  run(`INSERT INTO shot_video_edits
    (id,shot_id,status,segments_json,output_asset_id,progress_text,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`, id, shotId, "queued", toJson(segments), newId("ast"), "等待本机精剪", now, now);
  return getManualVideoEdit(id)!;
}

export function recoverInterruptedManualVideoEdits(): number {
  return Number(run(
    `UPDATE shot_video_edits SET status='queued', started_at=NULL, progress_text='执行器结束后恢复原精剪任务', updated_at=? WHERE status='running'
      AND NOT EXISTS (SELECT 1 FROM media_work_runs m WHERE m.status='running'
        AND m.kind='manual-video-edit' AND m.target_id=COALESCE(shot_video_edits.shot_id,shot_video_edits.id))`,
    nowIso(),
  ).changes);
}

function safeWorkDir(dramaId: string, editId: string): string {
  if (!/^vcut_[A-Za-z0-9_-]+$/.test(editId)) throw new Error("精剪任务 ID 无效");
  const parent = resolve(ensureProjectDirectories(dramaId).temp, "manual-video-edits");
  const dir = resolve(parent, editId);
  if (!relative(parent, dir) || relative(parent, dir).startsWith("..") || relative(parent, dir).includes(sep)) {
    throw new Error("精剪临时路径越界");
  }
  return dir;
}

function ffmpeg(args: string[], timeoutMs = 180_000): Promise<void> {
  return runObservedProcess(FFMPEG_EXECUTABLE, ["-hide_banner", "-nostdin", "-loglevel", "error", "-progress", "pipe:1", "-y", ...args],
    { timeoutMs, idleTimeoutMs: 60_000 });
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function progress(id: string, message: string): void {
  run("UPDATE shot_video_edits SET progress_text=?, updated_at=? WHERE id=?", message, nowIso(), id);
}

async function renderEdit(edit: ManualVideoEdit): Promise<Asset> {
  if (!edit.shotId) throw new Error("原分镜已删除，无法继续精剪");
  const shot = getShot(edit.shotId);
  const episode = shot ? getEpisode(shot.episodeId) : undefined;
  const drama = episode ? getDrama(episode.dramaId) : undefined;
  if (!shot || !episode || !drama) throw new Error("分镜、剧集或项目已删除");
  const existing = getAsset(edit.outputAssetId);
  if (existing && existing.shotId === shot.id && existing.kind === "video" && existsSync(existing.path)) return existing;

  const segments = await validateSegments(shot.id, edit.segments);
  const sources: { asset: Asset; media: Awaited<ReturnType<typeof probeVideo>> }[] = [];
  for (const segment of segments) {
    const asset = getAsset(segment.assetId)!;
    sources.push({ asset, media: await probeVideo(asset.path) });
  }
  const first = sources[0]!.media;
  // A cut must never resize or discard frames. Different canvases get padding only.
  const width = Math.ceil(Math.max(...sources.map(source => source.media.width)) / 2) * 2;
  const height = Math.ceil(Math.max(...sources.map(source => source.media.height)) / 2) * 2;
  const pixelFormat = sourcePreservingPixelFormat(sources.map(source => source.media.pixelFormat));
  if (sources.some(source => source.media.sampleAspectRatio !== first.sampleAspectRatio
    || JSON.stringify(source.media.colorArgs) !== JSON.stringify(first.colorArgs)))
    throw new Error("源视频的像素比例或色彩信息不一致，无法直接无损拼接；不会自动缩放或改变色彩");
  const streamCopy = sources.every((source, index) => source.media.streamSignature === first.streamSignature
    && segments[index]!.startMs === 0 && Math.abs(segments[index]!.endMs - source.media.durationMs) <= 1);
  const workDir = safeWorkDir(drama.id, `${edit.id}_${newId("attempt")}`);
  await mkdir(workDir, { recursive: true });
  try {
    const tempOutput = join(workDir, "combined.mp4");
    if (streamCopy) {
      const listPath = join(workDir, "segments.ffconcat");
      await writeFile(listPath, ["ffconcat version 1.0", ...sources.map(source => concatFileEntry(source.asset.path)), ""].join("\n"), "utf8");
      progress(edit.id, "直接复制原始音视频并拼接（无损）");
      await ffmpeg(["-f", "concat", "-safe", "0", "-auto_convert", "0", "-i", listPath, "-map", "0:v:0", "-map", "0:a:0?",
        "-c", "copy", "-movflags", "+faststart", tempOutput]);
    } else {
      const inputs: string[] = [], filters: string[] = [], labels: string[] = [];
      const audio = sources.filter(source => source.media.hasAudio).map(source => source.media);
      const sampleRate = audio.length ? Math.max(...audio.map(media => media.sampleRate)) : 48000;
      const channels = audio.length ? Math.max(...audio.map(media => media.channels)) : 2;
      const channelLayout = channels === 1 ? "mono" : `${channels}c`;
      for (const [index, segment] of segments.entries()) {
        const source = sources[index]!;
        if (segment.endMs > source.media.durationMs + 100) throw new Error(`第 ${index + 1} 段超出源文件真实时长`);
        progress(edit.id, `准备第 ${index + 1}/${segments.length} 段无损精剪`);
        const duration = ((segment.endMs - segment.startMs) / 1000).toFixed(3);
        const start = (segment.startMs / 1000).toFixed(3);
        inputs.push("-i", source.asset.path);
        filters.push(`[${index}:v:0]trim=start=${start}:end=${(segment.endMs / 1000).toFixed(3)},setpts=PTS-STARTPTS,` +
          `format=${pixelFormat},pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,setsar=${first.sampleAspectRatio},settb=AVTB[v${index}]`);
        // AAC sources have already been compressed. Do not apply another AAC
        // compression round. Only reconcile genuinely different audio formats.
        const audioFormat = (source.media.sampleRate !== sampleRate ? `,aresample=${sampleRate}` : "")
          + (source.media.channels !== channels ? `,aformat=channel_layouts=${channelLayout}` : "");
        filters.push(source.media.hasAudio
          ? `[${index}:a:0]atrim=start=${start}:end=${(segment.endMs / 1000).toFixed(3)},asetpts=PTS-STARTPTS${audioFormat},apad=whole_dur=${duration},atrim=duration=${duration}[a${index}]`
          : `anullsrc=r=${sampleRate}:cl=${channelLayout},atrim=duration=${duration},asetpts=PTS-STARTPTS[a${index}]`);
        labels.push(`[v${index}][a${index}]`);
      }
      filters.push(`${labels.join("")}concat=n=${segments.length}:v=1:a=1[vout][aout]`);
      progress(edit.id, "无损精剪与拼接：保留原始画面及帧率");
      await ffmpeg([...inputs, "-filter_complex", filters.join(";"), "-map", "[vout]", "-map", "[aout]",
        ...losslessVideoArgs(pixelFormat), ...first.colorArgs, "-c:a", "flac", "-sample_fmt", "s32", "-strict", "-2",
        "-movflags", "+faststart", tempOutput], 600_000);
      }
    const media = await probeVideo(tempOutput);
    const expectedMs = segments.reduce((sum, segment) => sum + segment.endMs - segment.startMs, 0);
    if (Math.abs(media.durationMs - expectedMs) > Math.max(120, segments.length * 80)) {
      throw new Error(`成片时长 ${media.durationMs}ms 与计划 ${expectedMs}ms 偏差过大`);
    }
    const bytes = (await stat(tempOutput)).size;
    if (bytes < 1024) throw new Error("合成文件过小，未产生有效视频");
    const digest = await fileSha256(tempOutput);
    const destination = buildShotMediaPath({
      assetDir: projectAssetDir(drama.id), dramaId: drama.id, dramaTitle: drama.title,
      seasonNo: episode.seasonNo, episodeCode: episode.code, shotCode: shot.code,
      assetType: "VEDIT", createdAt: edit.createdAt, sha256: digest, assetId: edit.outputAssetId, path: "manual-edit.mp4",
    });
    await mkdir(dirname(destination), { recursive: true });
    assertMediaWorkCurrent();
    await rename(tempOutput, destination);
    try {
      assertMediaWorkCurrent();
      const current = getManualVideoEdit(edit.id);
      if (current?.status !== "running" || current.startedAt !== edit.startedAt || JSON.stringify(current.segments) !== JSON.stringify(edit.segments)
        || !getShot(shot.id) || sources.some(({ asset }) => getAsset(asset.id)?.path !== asset.path))
        throw new Error("MANUAL_EDIT_INPUT_CHANGED：精剪期间任务或素材已变化，旧结果不会回写");
      return createShotAsset({
        id: edit.outputAssetId, dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4",
        path: destination, bytes, width: media.width, height: media.height, durationMs: media.durationMs, sha256: digest,
      });
    } catch (error) {
      await rm(destination, { force: true }).catch(() => undefined);
      throw error;
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 仅执行人工提交的本地剪辑清单；不调用 AI 或任何视频生成网站。 */
export async function tickManualVideoEdits(): Promise<boolean> {
  const row = get<EditRow>(`SELECT * FROM shot_video_edits WHERE status='queued'
    AND NOT EXISTS (SELECT 1 FROM media_work_runs m WHERE m.status='running'
      AND m.kind='manual-video-edit' AND m.target_id=COALESCE(shot_video_edits.shot_id,shot_video_edits.id))
    ORDER BY created_at ASC LIMIT 1`);
  if (!row) return false;
  const startedAt = nowIso();
  try {
    return await withMediaWork("manual-video-edit", row.shot_id ?? row.id, JSON.stringify([MANUAL_EDIT_POLICY, row.segments_json]),
      async (mark) => {
        const claimed = run(`UPDATE shot_video_edits SET status='running', progress_text='准备片段', started_at=?, updated_at=?
          WHERE id=? AND status='queued' AND segments_json=?`, startedAt, startedAt, row.id, row.segments_json);
        if (!claimed.changes) return false;
        mark("按人工清单精剪与合并");
        const asset = await renderEdit(toEdit({ ...row, status: "running", started_at: startedAt }));
        assertMediaWorkCurrent();
        const saved = run(`UPDATE shot_video_edits SET status='succeeded', output_asset_id=?, progress_text='已生成候选，等待人工预览和优选',
          error_text='', finished_at=?, updated_at=? WHERE id=? AND status='running' AND started_at=?`, asset.id, nowIso(), nowIso(), row.id, startedAt);
        if (Number(saved.changes) !== 1) throw new Error("精剪任务已变更，未回写旧执行结果");
        return true;
      });
  } catch (error) {
    if ((error as { code?: string }).code === "MEDIA_WORK_BUSY") {
      run("UPDATE shot_video_edits SET status='queued',started_at=NULL,progress_text='等待原本地媒体执行结束' WHERE id=? AND status='running' AND started_at=?", row.id, startedAt);
      return true;
    }
    run(`UPDATE shot_video_edits SET status='failed', error_text=?, progress_text='精剪失败', finished_at=?, updated_at=? WHERE id=? AND status='running' AND started_at=?`,
      error instanceof Error ? error.message.slice(0, 2000) : String(error).slice(0, 2000), nowIso(), nowIso(), row.id, startedAt);
  }
  return true;
}
