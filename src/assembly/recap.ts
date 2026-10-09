import { ASSEMBLY_VIDEO_POLICY, losslessVideoArgs } from "./video-quality.ts";
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { all, DATA_DIR, fromJson, get, newId, nowIso, projectAssetDir, run, toJson } from "../db.ts";
import { FFMPEG_EXECUTABLE } from "../system-tools.ts";
import { findRecapPoster } from "./recap-poster.ts";
import { BGM_DIR, assemblyBgmPath } from "./feature-bgm.ts";
import { DEFAULT_BGM_VOLUME_DB } from "../shared/bgm-volume.ts";
import { recapTemplate, type RecapTemplate, type RecapTemplateId } from "../shared/recap-template.ts";
import { dramaRecapTemplate } from "./recap-template.ts";
import { recapPackagingFilters } from "./recap-template-render.ts";
import { losslessAudioArgs } from "./audio-quality.ts";
import { mediaInputFileVersion } from "./render-input-version.ts";
import { ProcessWatchdogError, runObservedProcess } from "../runtime/process-watchdog.ts";
import { captureMediaQueueOwner, reconcileMediaQueueOwners, settleMediaQueueControl, withQueuedMediaWork } from "../runtime/media-queue-owner.ts";
export { BGM_DIR, resolveFeatureBgm } from "./feature-bgm.ts";

/** 片头片尾类型：前情回顾 / 下集预告。 */
export type RecapKind = "recap" | "preview";
export type RecapStatus = "draft" | "queued" | "running" | "succeeded" | "failed" | "paused" | "cancelled";

export type RecapConfig = {
  /** 每张关键帧停留时长（毫秒），也就是卡点节拍。 */
  beatMs: number;
  /** 片头封面停留时长（毫秒）；0 表示不插封面。 */
  coverMs: number;
  /** 封面淡入淡出时长（毫秒）。 */
  fadeMs: number;
  /** 排队时冻结的全剧模板；外部请求不能在单集覆盖。 */
  templateId: RecapTemplateId;
};

export const DEFAULT_RECAP_CONFIG: RecapConfig = { beatMs: 500, coverMs: 1100, fadeMs: 300, templateId: "original" };
export const RECAP_KINDS: readonly RecapKind[] = ["recap", "preview"];

type RecapRow = {
  id: string;
  drama_id: string;
  episode_id: string;
  kind: RecapKind;
  source_episode_id: string | null;
  status: RecapStatus;
  progress: number | null;
  config_json: string;
  output_path: string | null;
  error_json: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  source_manifest_json: string;
  duration_ms: number | null;
};

export type RecapSegment = {
  id: string;
  dramaId: string;
  episodeId: string;
  kind: RecapKind;
  sourceEpisodeId: string | null;
  sourceEpisodeCode: string;
  sourceEpisodeTitle: string;
  status: RecapStatus;
  progress: number | null;
  config: RecapConfig;
  template: RecapTemplate;
  /** 当前源集可用的封面；空值表示还没有可用封面。 */
  cover: { fileName: string; source: "poster" | "keyframe" } | null;
  frameCount: number;
  fileName: string | null;
  exists: boolean;
  durationMs: number;
  stale: boolean;
  sourceIssue: string | null;
  error: { code: string; message: string } | null;
  createdAt: string;
  updatedAt: string;
};

function normalizeConfig(value: Partial<RecapConfig> | null | undefined): RecapConfig {
  const clamp = (input: unknown, min: number, max: number, fallback: number) => {
    const n = Number(input);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  return {
    beatMs: clamp(value?.beatMs, 200, 2000, DEFAULT_RECAP_CONFIG.beatMs),
    coverMs: clamp(value?.coverMs, 0, 4000, DEFAULT_RECAP_CONFIG.coverMs),
    fadeMs: clamp(value?.fadeMs, 0, 1200, DEFAULT_RECAP_CONFIG.fadeMs),
    templateId: recapTemplate(value?.templateId).id,
  };
}

/** 约定式 BGM：放 data/assets/bgm/<kind>.(mp3|m4a|wav|aac) 即可自动取用。 */
export function resolveBgmPath(kind: RecapKind): string | null {
  if (!existsSync(BGM_DIR)) return null;
  const files = readdirSync(BGM_DIR);
  for (const ext of ["mp3", "m4a", "wav", "aac", "ogg"]) {
    const hit = files.find((name) => name.toLowerCase() === `${kind}.${ext}`);
    if (hit) return join(BGM_DIR, hit);
  }
  return null;
}

function episodeRow(id: string) {
  return get<{ id: string; drama_id: string; code: string; title: string; ord: number; season_no: number | null }>(
    "SELECT id, drama_id, code, title, ord, season_no FROM episodes WHERE id=?", id,
  );
}

/** 上一集（前情）或下一集（预告）；不存在时返回 null。 */
function sourceEpisodeFor(episodeId: string, kind: RecapKind) {
  const episode = episodeRow(episodeId);
  if (!episode) return null;
  const offset = kind === "recap" ? -1 : 1;
  const candidates = all<NonNullable<ReturnType<typeof episodeRow>>>(
    "SELECT id, drama_id, code, title, ord, season_no FROM episodes WHERE drama_id=? AND ord=? AND COALESCE(season_no,1)=?",
    episode.drama_id, episode.ord + offset, episode.season_no ?? 1);
  return candidates.length === 1 ? candidates[0] : null;
}

/** 取源集每个分镜的优选关键帧总图，按分镜顺序。 */
export function recapFrames(episodeId: string) {
  const rows = all<{ shot_code: string; title: string; asset_id: string; path: string }>(
    `SELECT s.code AS shot_code, s.title AS title, a.id AS asset_id, a.path AS path
       FROM shots s
       JOIN assets a ON a.shot_id = s.id AND a.kind='image' AND a.selected=1
       JOIN episodes e ON e.id=s.episode_id
      WHERE s.episode_id=? AND (a.drama_id IS NULL OR a.drama_id=e.drama_id)
      ORDER BY s.ord ASC`,
    episodeId,
  );
  return rows.filter((row) => row.path && existsSync(row.path));
}

type RecapCover = {
  path: string;
  fileName: string;
  /** 正式发行封面优先；没有时用源集首镜的当前优选关键帧兜底。 */
  source: "poster" | "keyframe";
};

/**
 * 片头片尾的封面必须随源集的当前产物重新解析，不能沿用上一次总装的快照。
 *
 * 正式 3:4 发行封面是首选。制作阶段常常只有已归档的优选关键帧，尚未导出
 * 发行封面；此时首镜优选关键帧就是可追溯、可复现的剧集封面兜底，避免“重新
 * 生成”仍然做出无封面的片段。
 */
function recapCover(source: { id: string; code: string; title: string }, frames = recapFrames(source.id)): RecapCover | null {
  const poster = findRecapPoster(source.id);
  if (poster?.exists) {
    return { path: poster.path, fileName: poster.fileName, source: "poster" };
  }
  const keyframe = frames[0];
  if (!keyframe?.path) return null;
  return {
    path: keyframe.path,
    fileName: keyframe.path.split(/[\\/]/u).pop() ?? "首镜优选关键帧",
    source: "keyframe",
  };
}

function canvasFor(episodeId: string): { width: number; height: number; fps: number } {
  const row = get<{ canvas_width: number; canvas_height: number; fps: number }>(
    `SELECT canvas_width, canvas_height, fps FROM assemblies WHERE episode_id=? ORDER BY updated_at DESC LIMIT 1`,
    episodeId,
  );
  return {
    width: row?.canvas_width && row.canvas_width > 0 ? row.canvas_width : 1080,
    height: row?.canvas_height && row.canvas_height > 0 ? row.canvas_height : 1440,
    fps: row?.fps && row.fps > 0 ? row.fps : 24,
  };
}

export function recapPlan(episodeId: string, kind: RecapKind) {
  const episode = episodeRow(episodeId);
  if (!episode) return { ok: false as const, error: "剧集不存在" };
  const source = sourceEpisodeFor(episodeId, kind);
  if (!source) {
    return { ok: false as const, error: kind === "recap" ? "本集是第一集，没有上一集可用于前情回顾" : "本集是最后一集，没有下一集可用于下集预告" };
  }
  const frames = recapFrames(source.id);
  const cover = recapCover(source, frames);
  return {
    ok: true as const,
    episode,
    source,
    frames,
    cover,
    bgmPath: resolveBgmPath(kind),
    kind,
    canvas: canvasFor(episode.id),
    template: dramaRecapTemplate(episode.drama_id),
  };
}

function rowToSegment(row: RecapRow): RecapSegment {
  const source = row.source_episode_id ? episodeRow(row.source_episode_id) : null;
  const config = normalizeConfig(fromJson<Partial<RecapConfig>>(row.config_json, {}));
  const frames = row.source_episode_id ? recapFrames(row.source_episode_id) : [];
  const cover = source ? recapCover(source, frames) : null;
  const coverMs = cover ? config.coverMs : 0;
  const renderedTemplate = recapTemplate(config.templateId);
  const durationMs = row.duration_ms ?? coverMs + frames.length * config.beatMs + renderedTemplate.transitionMs;
  const sourceIssue = recapSourceIssue(row);
  return {
    id: row.id,
    dramaId: row.drama_id,
    episodeId: row.episode_id,
    kind: row.kind,
    sourceEpisodeId: row.source_episode_id,
    sourceEpisodeCode: source?.code ?? "",
    sourceEpisodeTitle: source?.title ?? "",
    status: row.status,
    progress: row.progress,
    config,
    template: renderedTemplate,
    cover: cover ? { fileName: cover.fileName, source: cover.source } : null,
    frameCount: frames.length,
    fileName: row.output_path ? row.output_path.split(/[\\/]/u).pop() ?? null : null,
    exists: Boolean(row.status === "succeeded" && !sourceIssue && row.output_path && existsSync(row.output_path)),
    durationMs,
    stale: Boolean(sourceIssue),
    sourceIssue,
    error: fromJson<{ code: string; message: string } | null>(row.error_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function planManifest(plan: Extract<ReturnType<typeof recapPlan>, {ok:true}>, config: RecapConfig) {
  const packaging = recapPackagingFilters(plan.template, plan.kind, plan.canvas);
  return { version: 5, videoPolicy: ASSEMBLY_VIDEO_POLICY, dramaId: plan.episode.drama_id, episodeId: plan.episode.id, sourceEpisodeId: plan.source.id,
    assetIds: plan.frames.map(frame => frame.asset_id), coverPath: plan.cover?.path ?? null,
    template: { id: plan.template.id, version: plan.template.version }, canvas: plan.canvas, config,
    frames: plan.frames.map(frame => mediaInputFileVersion(frame.path)),
    cover: config.coverMs > 0 ? mediaInputFileVersion(plan.cover?.path) : null,
    bgm: mediaInputFileVersion(plan.bgmPath), packaging,
    background: mediaInputFileVersion(packaging?.backgroundPath) };
}
function recapSourceIssue(row: RecapRow): string | null {
  const expected = sourceEpisodeFor(row.episode_id, row.kind);
  const episode = episodeRow(row.episode_id);
  if (!expected || !episode || row.drama_id !== episode.drama_id || row.source_episode_id !== expected.id) {
    return "片头片尾的来源不是本项目同季的相邻剧集，请重新生成";
  }
  if (row.status !== "succeeded") return null;
  const plan = recapPlan(row.episode_id,row.kind);
  const manifest = fromJson<Record<string,unknown>>(row.source_manifest_json, {});
  const savedTemplate = manifest.template as { id?: unknown; version?: unknown } | undefined;
  if (plan.ok && ((savedTemplate?.id ?? "original") !== plan.template.id ||
    (savedTemplate && savedTemplate.version !== plan.template.version))) {
    return `全剧包装已切换为「${plan.template.label}」，请重新生成片头片尾；已有成片保持不变`;
  }
  let current: unknown;
  try { current = plan.ok ? planManifest(plan, normalizeConfig(fromJson(row.config_json, {}))) : null; }
  catch { return "包装资源不可用，请检查模板字体和底纹后重新生成"; }
  if (!plan.ok || JSON.stringify(manifest) !== JSON.stringify(current)) {
    return "素材归属未经新版核验，或源剧集封面/优选关键帧已更新，请重新生成片头片尾";
  }
  return null;
}

export function listRecapSegments(episodeId: string): RecapSegment[] {
  return all<RecapRow>(
    "SELECT * FROM assembly_recaps WHERE episode_id=? ORDER BY kind ASC", episodeId,
  ).map(rowToSegment);
}

export function getRecapSegment(episodeId: string, kind: RecapKind): RecapSegment | null {
  const row = get<RecapRow>("SELECT * FROM assembly_recaps WHERE episode_id=? AND kind=?", episodeId, kind);
  return row ? rowToSegment(row) : null;
}

/** 生成或更新一段片头片尾任务（排队渲染）。 */
export function queueRecapRender(episodeId: string, kind: RecapKind, config?: Partial<RecapConfig>) {
  const owner = captureMediaQueueOwner();
  reconcileMediaQueueOwners("recap-render");
  const plan = recapPlan(episodeId, kind);
  if (!plan.ok) return { ok: false as const, error: plan.error };
  if (plan.frames.length === 0) {
    return { ok: false as const, error: `《${plan.source.code} ${plan.source.title}》还没有优选的关键帧总图，无法生成` };
  }
  const existing = get<RecapRow>("SELECT * FROM assembly_recaps WHERE episode_id=? AND kind=?", episodeId, kind);
  if (existing?.status === "running") return {ok:false as const,error:"该片头片尾正在生成，请完成后再重新生成"};
  // 点击“重新生成”必须保留这段片头片尾已调过的节拍配置，只刷新上游封面/关键帧。
  const priorConfig = existing ? normalizeConfig(fromJson<Partial<RecapConfig>>(existing.config_json, {})) : DEFAULT_RECAP_CONFIG;
  const normalized = normalizeConfig({ ...priorConfig, ...config, templateId: plan.template.id });
  let manifest: string;
  try { manifest = toJson(planManifest(plan, normalized)); }
  catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error) }; }
  const now = nowIso();
  const id = existing?.id ?? newId("rcp");
  if (existing) {
    run(
      `UPDATE assembly_recaps SET drama_id=?,source_episode_id=?, status='queued', progress=0, config_json=?, error_json=NULL,
              output_path=NULL,source_manifest_json=?,duration_ms=NULL, updated_at=?, started_at=NULL, finished_at=NULL,business_owner_json=? WHERE id=?`,
      plan.episode.drama_id, plan.source.id, toJson(normalized), manifest, now, owner, id,
    );
  } else {
    run(
      `INSERT INTO assembly_recaps
         (id, drama_id, episode_id, kind, source_episode_id, status, progress, config_json, created_at, updated_at,business_owner_json,source_manifest_json)
       VALUES (?,?,?,?,?,'queued',0,?,?,?,?,?)`,
      id, plan.episode.drama_id, episodeId, kind, plan.source.id, toJson(normalized), now, now, owner, manifest,
    );
  }
  return { ok: true as const, segment: getRecapSegment(episodeId, kind)! };
}

export function clearRecapSegment(episodeId: string, kind: RecapKind) {
  run("DELETE FROM assembly_recaps WHERE episode_id=? AND kind=?", episodeId, kind);
  return { ok: true as const };
}

/** Call after execution recovery; live or uncertain persistent owners remain untouched. */
export function recoverInterruptedRecapRenders(): number {
  let recovered = 0;
  for (const row of all<RecapRow>("SELECT * FROM assembly_recaps WHERE status='running'")) {
    recovered += Number(run(`UPDATE assembly_recaps SET status='queued', progress=0, started_at=NULL,
      finished_at=NULL, error_json=NULL WHERE id=? AND status='running'
      AND NOT EXISTS (SELECT 1 FROM media_work_runs m WHERE m.status='running'
        AND m.kind='recap-render' AND m.target_id=assembly_recaps.id)`, row.id).changes);
  }
  return recovered;
}

function recapTimeout(key: string, fallback: number): number {
  const value = Number(process.env[key]);
  return Number.isFinite(value) && value >= 1000 ? Math.min(value, 60 * 60_000) : fallback;
}

async function renderRecap(row: RecapRow): Promise<void> {
  const plan = recapPlan(row.episode_id, row.kind);
  if (!plan.ok) throw new Error(plan.error);
  if (plan.episode.drama_id !== row.drama_id || plan.source.id !== row.source_episode_id) throw new Error("来源剧集发生变化，请重新生成");
  if (!plan.frames.length) throw new Error("源剧集没有可用的优选关键帧，已停止生成");
  const config = normalizeConfig(fromJson<Partial<RecapConfig>>(row.config_json, {}));
  if (config.templateId !== plan.template.id) throw new Error("全剧模板在排队后发生变化，请重新生成片头片尾");
  const manifest = toJson(planManifest(plan, config));
  if (manifest !== row.source_manifest_json) throw new Error("ASSEMBLY_INPUT_CHANGED：片头片尾排队后输入已变化，请按当前输入重新排队");
  const { width, height, fps } = plan.canvas;
  const packaging = recapPackagingFilters(plan.template, row.kind, plan.canvas);
  const beatSec = config.beatMs / 1000;
  const coverSec = plan.cover && config.coverMs > 0 ? config.coverMs / 1000 : 0;
  const fadeSec = Math.min(config.fadeMs / 1000, Math.max(0, coverSec / 2));

  const inputs: string[] = [];
  const filters: string[] = [];
  let index = 0;
  const sourceLabel = (i: number) => `[${i}:v]`;
  const template = (inLabel: string, outLabel: string, extra = "") =>
    `${inLabel}scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p${extra}${outLabel}`;

  if (coverSec > 0 && plan.cover) {
    inputs.push("-loop", "1", "-t", coverSec.toFixed(3), "-i", plan.cover.path);
    const extra = fadeSec > 0 ? `,fade=t=in:st=0:d=${fadeSec.toFixed(3)},fade=t=out:st=${(coverSec - fadeSec).toFixed(3)}:d=${fadeSec.toFixed(3)}` : "";
    filters.push(template(sourceLabel(index), `[v${index}]`, extra));
    index += 1;
  }
  for (const frame of plan.frames) {
    inputs.push("-loop", "1", "-t", beatSec.toFixed(3), "-i", frame.path);
    filters.push(template(sourceLabel(index), `[v${index}]`));
    index += 1;
  }
  const contentSec = coverSec + plan.frames.length * beatSec;
  filters.push(`${Array.from({ length: index }, (_, i) => `[v${i}]`).join("")}concat=n=${index}:v=1:a=0[content]`);
  const totalSec = contentSec + (packaging?.seconds ?? 0);
  if (packaging) {
    filters.push(`[content]${packaging.badge},fade=t=in:st=0:d=0.08,fade=t=out:st=${Math.max(0, contentSec - 0.08).toFixed(3)}:d=0.08[marked]`);
    // 独立的无字装饰底纹随代码发布，不含其他剧的场景、封面或剧情资产。
    inputs.push("-loop", "1", "-t", packaging.seconds.toFixed(3), "-i", packaging.backgroundPath);
    filters.push(`[${index}:v]${packaging.background},${packaging.card}[boundary]`);
    filters.push(`${row.kind === "recap" ? "[marked][boundary]" : "[boundary][marked]"}concat=n=2:v=1:a=0[vout]`);
  } else filters.push("[content]null[vout]");

  const outputDir = join(projectAssetDir(row.drama_id), "recaps");
  mkdirSync(outputDir, { recursive: true });
  const stamp = nowIso().replace(/[-:TZ.]/gu, "").slice(0, 14);
  const outputPath = join(outputDir, `${plan.source.code}_${row.kind}_${stamp}_${newId("pkg")}.mp4`);

  const bgmPath = plan.bgmPath;
  const audioIndex = index + (packaging ? 1 : 0);
  const args = ["-hide_banner", "-nostdin", "-y", "-filter_complex_threads", "2", ...inputs];
  if (bgmPath) args.push("-stream_loop", "-1", "-i", bgmPath);
  else args.push("-f","lavfi","-i","anullsrc=r=48000:cl=stereo");
  args.push("-filter_complex", filters.join(";"), "-map", "[vout]");
  if (bgmPath) {
    args.push("-map", `${audioIndex}:a`, "-t", totalSec.toFixed(3), "-af", `afade=t=out:st=${Math.max(0, totalSec - 0.5).toFixed(3)}:d=0.5`);
  } else {
    args.push("-map", `${audioIndex}:a`, "-t", totalSec.toFixed(3));
  }
  args.push(
    ...losslessVideoArgs(),
    ...losslessAudioArgs(), "-movflags", "+faststart", "-progress", "pipe:1", "-nostats", outputPath,
  );
  let lastProgressAt = 0;
  let progressBuffer = "";
  await runObservedProcess(FFMPEG_EXECUTABLE, args, {
    timeoutMs: recapTimeout("KERNEL_RECAP_RENDER_TIMEOUT_MS", 15 * 60_000),
    idleTimeoutMs: recapTimeout("KERNEL_RECAP_RENDER_IDLE_TIMEOUT_MS", 2 * 60_000),
    onOutput(chunk) {
      progressBuffer += chunk;
      const lines = progressBuffer.split(/\r?\n/u);
      progressBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const match = /^out_time_us=(\d+)$/u.exec(line);
        if (!match || Date.now() - lastProgressAt < 1000) continue;
        lastProgressAt = Date.now();
        run("UPDATE assembly_recaps SET progress=?,updated_at=? WHERE id=? AND status='running' AND started_at=?",
          Math.min(0.99, Number(match[1]) / 1_000_000 / Math.max(0.1, totalSec)), nowIso(), row.id, row.started_at);
      }
    },
  });
  const current = recapPlan(row.episode_id,row.kind);
  const currentRow = get<RecapRow>("SELECT * FROM assembly_recaps WHERE id=?", row.id);
  if (!current.ok || !currentRow || toJson(planManifest(current, normalizeConfig(fromJson(currentRow.config_json, {})))) !== manifest) {
    throw new Error("生成期间源剧集素材已变化，请重新生成；旧输出不会加入成片");
  }
  const saved = run(
    `UPDATE assembly_recaps SET status='succeeded', progress=1, output_path=?, source_manifest_json=?,duration_ms=?,error_json=NULL,
            updated_at=?, finished_at=? WHERE id=? AND status='running' AND started_at=?`,
    outputPath, manifest, Math.round(totalSec*1000), nowIso(), nowIso(), row.id, row.started_at,
  );
  if (Number(saved.changes) !== 1) throw new Error("回顾或预告任务已变更，未回写旧执行结果");
}

export async function tickRecapRender(): Promise<{ did: boolean; id?: string; status?: RecapStatus }> {
  reconcileMediaQueueOwners("recap-render");
  const queued = get<RecapRow>(`SELECT * FROM assembly_recaps WHERE status='queued'
    AND NOT EXISTS (SELECT 1 FROM media_work_runs m WHERE m.status='running'
      AND m.kind='recap-render' AND m.target_id=assembly_recaps.id)
    ORDER BY updated_at ASC LIMIT 1`);
  if (!queued) return { did: false };
  const startedAt = nowIso();
  try {
    const rendered = await withQueuedMediaWork("recap-render", queued.id, queued.id, queued.source_manifest_json,
      async (progress) => {
        const claimed = run(`UPDATE assembly_recaps SET status='running', progress=0.15, started_at=?, updated_at=?
          WHERE id=? AND status='queued' AND updated_at=?`, startedAt, startedAt, queued.id, queued.updated_at);
        if (Number(claimed.changes) !== 1) return false;
        progress("渲染回顾或预告");
        await renderRecap({ ...queued, status: "running", started_at: startedAt });
        return true;
      });
    if (!rendered) return { did: false };
    return { did: true, id: queued.id, status: "succeeded" };
  } catch (error) {
    const controlled = settleMediaQueueControl("recap-render", queued.id, startedAt, error);
    if (controlled) return { did: true, id: queued.id, status: controlled };
    if ((error as { code?: string }).code === "MEDIA_WORK_BUSY") {
      run("UPDATE assembly_recaps SET status='queued',started_at=NULL WHERE id=? AND status='running' AND started_at=?", queued.id, startedAt);
      return { did: true, id: queued.id, status: "queued" };
    }
    const message = error instanceof Error ? error.message : String(error);
    run(
      "UPDATE assembly_recaps SET status='failed', error_json=?, updated_at=?, finished_at=? WHERE id=? AND status='running' AND started_at=?",
      toJson({ code: error instanceof ProcessWatchdogError ? `RECAP_${error.code}` : "RECAP_RENDER_FAILED", message }), nowIso(), nowIso(), queued.id, startedAt,
    );
    return { did: true, id: queued.id, status: "failed" };
  }
}

/**
 * 按总装勾选，把前情回顾/下集预告拼到成片最前与最后。
 * 没有勾选或对应段落未生成时原样返回。
 */
/** 正片 BGM：单数集用 BGM1，双数集用 BGM2。 */

export type MergeInputs = {
  lead: { path: string; durationMs: number } | null;
  tail: { path: string; durationMs: number } | null;
  bgmPath: string | null;
  bgmVolumeDb: number;
  bgmDucking: boolean;
  bgmFadeInSec: number;
  bgmFadeOutSec: number;
};

/**
 * 组装交付版需要的额外输入（片头 / 片尾 / 正片 BGM）。
 * 只做解析，不启动 ffmpeg —— 调用方在同一次 ffmpeg 里完成拼接与混音。
 */
export function resolveMergeInputs(assemblyId: string, episodeId: string, episodeOrd: number, phase: "all" | "feature" | "packaging" = "all"): MergeInputs {
  const options = get<{ episode_id: string; include_recap: number; include_preview: number; include_bgm: number; bgm_volume_db: number; bgm_ducking: number }>(
    "SELECT episode_id,include_recap, include_preview, include_bgm, bgm_volume_db, bgm_ducking FROM assemblies WHERE id=?", assemblyId,
  );
  if (options && options.episode_id !== episodeId) throw new Error("总装与剧集归属不一致，已停止合成");
  const segment = (kind: RecapKind) => {
    const row = get<RecapRow>("SELECT * FROM assembly_recaps WHERE episode_id=? AND kind=?", episodeId, kind);
    if (!row?.output_path || row.status !== "succeeded" || !existsSync(row.output_path)) throw new Error("所选片头片尾未就绪，请生成后再合成");
    const info = rowToSegment(row);
    // Returned-body packaging consumes the saved segment itself. Changes to
    // the low-resolution workspace do not require another content/version review.
    if (phase !== "packaging" && info.sourceIssue) throw new Error(info.sourceIssue);
    return { path: row.output_path, durationMs: Math.max(1, info.durationMs) };
  };
  const bgmPath = phase !== "packaging" && options?.include_bgm ? assemblyBgmPath(assemblyId) : null;
  return {
    lead: phase !== "feature" && options?.include_recap ? segment("recap") : null,
    tail: phase !== "feature" && options?.include_preview ? segment("preview") : null,
    bgmPath,
    bgmVolumeDb: Number.isFinite(options?.bgm_volume_db) ? Number(options!.bgm_volume_db) : DEFAULT_BGM_VOLUME_DB,
    bgmDucking: options ? Boolean(options.bgm_ducking) : true,
    bgmFadeInSec: 0.8,
    bgmFadeOutSec: 1.5,
  };
}
