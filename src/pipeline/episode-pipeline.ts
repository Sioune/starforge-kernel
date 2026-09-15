import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { all, fromJson, get, newId, nowIso, run, toJson } from "../db.ts";
import { getEpisode, getShot, listShots, selectedAssets } from "../domain.ts";
import { getAssetItem, listAssetsByItem } from "../assets/asset-items.ts";
import { listShotAssetRefs } from "../assets/shot-refs.ts";
import {
  autoTrimAssembly,
  createAssemblyFromEpisode,
  getAssembly,
  getAssemblyRender,
  queueAssemblyRender,
  resyncAssembly,
  runQc,
} from "../assembly/assembly.ts";
import { runSafeAssemblyDirector } from "../assembly/advisor.ts";
import {
  generateAssemblySubtitles,
  getAssemblySubtitleTrack,
  queueAssemblySubtitleRender,
} from "../assembly/subtitles.ts";

export type EpisodePipelineStatus = "running" | "paused" | "attention" | "completed";
export type EpisodePipelineStage =
  | "resplit"
  | "mount-assets"
  | "prepare-assets"
  | "write-keyframe-prompts"
  | "generate-keyframes"
  | "write-video-prompts"
  | "generate-videos"
  | "create-assembly"
  | "technical-trim"
  | "director-review"
  | "assembly-qc"
  | "render-master"
  | "generate-subtitles"
  | "render-subtitles"
  | "delivery-qc"
  | "completed";

export type EpisodePipelineConfig = {
  textProfileId: string;
  imageProfileId: string;
  videoProfileId: string;
  jimengModel: "Seedance 2.0 mini" | "Seedance 2.5";
  minSeconds: number;
  maxSeconds: number;
  targetSeconds: number;
  narrativeEnhancement: true;
  autoApproveAssets: true;
  finishTarget: "subtitled-final";
  assemblyMode: "safe-auto";
  autoSubtitles: true;
};

type AssetPhase = "brief" | "image" | "done";
type PipelineResumeAudit = {
  scannedAt: string;
  mode: "fresh" | "continue";
  entryStage: EpisodePipelineStage;
  preserved: string[];
  missing: string[];
  counts: {
    shots: number;
    referencedShots: number;
    approvedAssets: number;
    referencedAssets: number;
    keyframePrompts: number;
    keyframes: number;
    videoPrompts: number;
    videos: number;
  };
};
type PipelineState = {
  activeAction?: string;
  activeTargetId?: string;
  assetPhases?: Record<string, AssetPhase>;
  assemblyId?: string;
  directorRunKey?: string;
  directorApplied?: number;
  directorSkipped?: number;
  masterRenderId?: string;
  subtitleTrackId?: string;
  deliveryQc?: {
    checkedAt: string;
    masterReady: boolean;
    subtitleReady: boolean;
    subtitleStale: boolean;
  };
  completionTarget?: "videos" | "subtitled-final";
  resumeAudit?: PipelineResumeAudit;
};

type PipelineRow = {
  id: string;
  episode_id: string;
  status: EpisodePipelineStatus;
  stage: EpisodePipelineStage;
  config_json: string;
  state_json: string;
  active_job_id: string | null;
  progress: number;
  message: string;
  error_json: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
};

const STAGE_LABELS: Record<EpisodePipelineStage, string> = {
  resplit: "正式重拆分镜",
  "mount-assets": "分析并挂载资产",
  "prepare-assets": "补齐并批准资产",
  "write-keyframe-prompts": "编写关键帧提示词",
  "generate-keyframes": "生成并优选关键帧",
  "write-video-prompts": "编写视频提示词",
  "generate-videos": "生成并优选视频",
  "create-assembly": "建立并同步总装",
  "technical-trim": "安全技术修剪",
  "director-review": "AI 总装导演审片",
  "assembly-qc": "总装质量检查",
  "render-master": "渲染无字幕母版",
  "generate-subtitles": "生成字幕底稿",
  "render-subtitles": "渲染字幕成片",
  "delivery-qc": "成片交付终检",
  completed: "字幕成片完成",
};

const BASE_PROGRESS: Record<EpisodePipelineStage, number> = {
  resplit: 0.03,
  "mount-assets": 0.10,
  "prepare-assets": 0.18,
  "write-keyframe-prompts": 0.36,
  "generate-keyframes": 0.52,
  "write-video-prompts": 0.68,
  "generate-videos": 0.82,
  "create-assembly": 0.88,
  "technical-trim": 0.90,
  "director-review": 0.92,
  "assembly-qc": 0.94,
  "render-master": 0.955,
  "generate-subtitles": 0.975,
  "render-subtitles": 0.985,
  "delivery-qc": 0.995,
  completed: 1,
};

const DEFAULT_CONFIG: EpisodePipelineConfig = {
  textProfileId: "text-codex-local",
  imageProfileId: "image-codex-local",
  videoProfileId: "video-jimeng-browser",
  jimengModel: "Seedance 2.0 mini",
  minSeconds: 10,
  maxSeconds: 15,
  targetSeconds: 90,
  narrativeEnhancement: true,
  autoApproveAssets: true,
  finishTarget: "subtitled-final",
  assemblyMode: "safe-auto",
  autoSubtitles: true,
};

function rowForEpisode(episodeId: string): PipelineRow | undefined {
  return get<PipelineRow>("SELECT * FROM episode_pipelines WHERE episode_id=?", episodeId);
}

function runningRow(): PipelineRow | undefined {
  return get<PipelineRow>(
    "SELECT * FROM episode_pipelines WHERE status='running' ORDER BY updated_at ASC LIMIT 1",
  );
}

function pipelineConfig(row: PipelineRow): EpisodePipelineConfig {
  return { ...DEFAULT_CONFIG, ...fromJson<Partial<EpisodePipelineConfig>>(row.config_json, {}) };
}

function pipelineState(row: PipelineRow): PipelineState {
  return fromJson<PipelineState>(row.state_json, {});
}

function updatePipeline(row: PipelineRow, patch: {
  status?: EpisodePipelineStatus;
  stage?: EpisodePipelineStage;
  state?: PipelineState;
  activeJobId?: string | null;
  progress?: number;
  message?: string;
  error?: { code: string; message: string } | null;
  finishedAt?: string | null;
}): void {
  run(
    `UPDATE episode_pipelines
        SET status=?, stage=?, state_json=?, active_job_id=?, progress=?, message=?, error_json=?,
            updated_at=?, finished_at=?
      WHERE id=?`,
    patch.status ?? row.status,
    patch.stage ?? row.stage,
    toJson(patch.state ?? pipelineState(row)),
    patch.activeJobId === undefined ? row.active_job_id : patch.activeJobId,
    patch.progress ?? row.progress,
    patch.message ?? row.message,
    patch.error === undefined ? row.error_json : patch.error ? toJson(patch.error) : null,
    nowIso(),
    patch.finishedAt === undefined ? row.finished_at : patch.finishedAt,
    row.id,
  );
}

function advance(row: PipelineRow, stage: EpisodePipelineStage, message: string, state?: PipelineState): void {
  const nextState = clearActiveState(row, { ...pipelineState(row), ...(state ?? {}) });
  updatePipeline(row, {
    stage,
    state: nextState,
    activeJobId: null,
    progress: BASE_PROGRESS[stage],
    message,
    error: null,
  });
}

class PipelineApiError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

async function apiCall<T>(baseUrl: string, method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null) as {
    ok?: boolean;
    error?: { code?: string; message?: string };
  } | null;
  if (!response.ok || payload?.ok === false) {
    throw new PipelineApiError(
      payload?.error?.code ?? `HTTP_${response.status}`,
      payload?.error?.message ?? `流水线请求失败（${response.status}）`,
    );
  }
  return payload as T;
}

function activeJobIdFrom(payload: { job?: { id?: string } }): string {
  const id = payload.job?.id;
  if (!id) throw new PipelineApiError("PIPELINE_JOB_MISSING", "任务已提交，但没有取得后台任务编号");
  return id;
}

function setActiveJob(row: PipelineRow, jobId: string, action: string, targetId: string, message: string): void {
  updatePipeline(row, {
    activeJobId: jobId,
    state: { ...pipelineState(row), activeAction: action, activeTargetId: targetId },
    progress: Math.max(row.progress, BASE_PROGRESS[row.stage]),
    message,
    error: null,
  });
}

function clearActiveState(row: PipelineRow, state: PipelineState): PipelineState {
  const next = { ...state };
  delete next.activeAction;
  delete next.activeTargetId;
  return next;
}

type PipelineJob = {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  progress?: number | null;
  output?: { assetId?: string | null } | null;
  error?: { code?: string; message?: string } | null;
};

function ensureSucceededJob(job: PipelineJob): void {
  if (job.status === "cancelled") {
    throw new PipelineApiError("PIPELINE_JOB_CANCELLED", "流水线等待的后台任务已被取消，流水线已暂停等待处理");
  }
  if (job.status === "failed") {
    throw new PipelineApiError(job.error?.code ?? "PIPELINE_JOB_FAILED", job.error?.message ?? "后台任务失败");
  }
}

function usableSelectedAsset(shotId: string, kind: "image" | "video") {
  const asset = selectedAssets(shotId, kind);
  return asset && asset.path && existsSync(asset.path) ? asset : undefined;
}

function approvedAssetItemReady(item: NonNullable<ReturnType<typeof getAssetItem>>): boolean {
  if (item.status !== "approved" || !item.approvedAssetId) return false;
  const approved = listAssetsByItem(item.id).find((asset) => asset.id === item.approvedAssetId);
  return Boolean(approved?.path && existsSync(approved.path));
}

function uniqueReferencedItems(episodeId: string, shotIds?: Set<string>) {
  const byId = new Map<string, NonNullable<ReturnType<typeof getAssetItem>>>();
  for (const shot of listShots(episodeId)) {
    if (shotIds && !shotIds.has(shot.id)) continue;
    for (const ref of listShotAssetRefs(shot.id)) {
      const item = getAssetItem(ref.itemId);
      if (item) byId.set(item.id, item);
    }
  }
  const rank: Record<string, number> = {
    "identity-face": 0,
    "location-master": 1,
    "prop-master": 2,
    "style-master": 3,
    "stage-outfit": 4,
  };
  return [...byId.values()].sort((a, b) => (rank[a.itemType] ?? 9) - (rank[b.itemType] ?? 9));
}

function shotsNeedingVideo(episodeId: string) {
  return listShots(episodeId).filter((shot) => !usableSelectedAsset(shot.id, "video"));
}

function progressFor(stage: EpisodePipelineStage, complete: number, total: number): number {
  if (total <= 0) return BASE_PROGRESS[stage];
  const nextStageBase = stage === "prepare-assets" ? BASE_PROGRESS["write-keyframe-prompts"]
    : stage === "write-keyframe-prompts" ? BASE_PROGRESS["generate-keyframes"]
    : stage === "generate-keyframes" ? BASE_PROGRESS["write-video-prompts"]
    : stage === "write-video-prompts" ? BASE_PROGRESS["generate-videos"]
    : stage === "generate-videos" ? BASE_PROGRESS["create-assembly"]
    : BASE_PROGRESS[stage];
  return Math.min(nextStageBase, BASE_PROGRESS[stage] + (nextStageBase - BASE_PROGRESS[stage]) * (complete / total));
}

function auditEpisodeProgress(episodeId: string, mode: PipelineResumeAudit["mode"]) {
  const shots = listShots(episodeId);
  const allItems = uniqueReferencedItems(episodeId);
  const keyframePrompts = shots.filter((shot) => shot.keyframePrompt.trim() && shot.keyframePanels.length === 4).length;
  const keyframes = shots.filter((shot) => Boolean(usableSelectedAsset(shot.id, "image"))).length;
  const videoPrompts = shots.filter((shot) => shot.videoPrompt.trim()).length;
  const videos = shots.filter((shot) => Boolean(usableSelectedAsset(shot.id, "video"))).length;
  const referencedShots = shots.filter((shot) => listShotAssetRefs(shot.id).some((ref) => Boolean(getAssetItem(ref.itemId)))).length;
  const approvedAssets = allItems.filter(approvedAssetItemReady).length;
  const preserved: string[] = [];
  const missing: string[] = [];
  if (shots.length) preserved.push(`${shots.length} 个已有分镜`);
  if (approvedAssets) preserved.push(`${approvedAssets} 个正式资产`);
  if (keyframePrompts) preserved.push(`${keyframePrompts} 份关键帧提示词`);
  if (keyframes) preserved.push(`${keyframes} 张优选关键帧`);
  if (videoPrompts) preserved.push(`${videoPrompts} 份视频提示词`);
  if (videos) preserved.push(`${videos} 条优选视频`);

  let entryStage: EpisodePipelineStage = "resplit";
  let state: PipelineState = { completionTarget: "videos" };
  let progress = BASE_PROGRESS.resplit;

  if (shots.length === 0) {
    missing.push("分镜拆分");
  } else {
    const pending = shots.filter((shot) => !usableSelectedAsset(shot.id, "video"));
    if (pending.length > 0) {
      const pendingIds = new Set(pending.map((shot) => shot.id));
      const pendingRefs = pending.flatMap((shot) => listShotAssetRefs(shot.id));
      const danglingRefs = pendingRefs.filter((ref) => !getAssetItem(ref.itemId));
      const unreferenced = pending.filter((shot) => !listShotAssetRefs(shot.id).some((ref) => Boolean(getAssetItem(ref.itemId))));
      const pendingItems = uniqueReferencedItems(episodeId, pendingIds);
      const readyPendingItems = pendingItems.filter(approvedAssetItemReady).length;
      const pendingKeyframes = pending.filter((shot) => !usableSelectedAsset(shot.id, "image"));
      const missingKeyframePrompts = pendingKeyframes.filter((shot) => !shot.keyframePrompt.trim() || shot.keyframePanels.length !== 4);
      const missingVideoPrompts = pending.filter((shot) => !shot.videoPrompt.trim());

      if (unreferenced.length > 0 || danglingRefs.length > 0) {
        entryStage = "mount-assets";
        progress = BASE_PROGRESS[entryStage];
        missing.push(`${unreferenced.length || danglingRefs.length} 个分镜的有效资产引用`);
      } else if (readyPendingItems < pendingItems.length) {
        entryStage = "prepare-assets";
        progress = progressFor(entryStage, readyPendingItems, pendingItems.length);
        missing.push(`${pendingItems.length - readyPendingItems} 个正式资产`);
      } else if (missingKeyframePrompts.length > 0) {
        entryStage = "write-keyframe-prompts";
        progress = progressFor(entryStage, pendingKeyframes.length - missingKeyframePrompts.length, pendingKeyframes.length);
        missing.push(`${missingKeyframePrompts.length} 份关键帧提示词`);
      } else if (pendingKeyframes.length > 0) {
        entryStage = "generate-keyframes";
        progress = progressFor(entryStage, shots.length - pendingKeyframes.length, shots.length);
        missing.push(`${pendingKeyframes.length} 张优选关键帧`);
      } else if (missingVideoPrompts.length > 0) {
        entryStage = "write-video-prompts";
        progress = progressFor(entryStage, pending.length - missingVideoPrompts.length, pending.length);
        missing.push(`${missingVideoPrompts.length} 份视频提示词`);
      } else {
        entryStage = "generate-videos";
        progress = progressFor(entryStage, videos, shots.length);
        missing.push(`${pending.length} 条优选视频`);
      }
    } else {
      const assemblyRow = get<{ id: string; edl_json: string }>("SELECT id, edl_json FROM assemblies WHERE episode_id=?", episodeId);
      if (!assemblyRow) {
        entryStage = "create-assembly";
        progress = BASE_PROGRESS[entryStage];
        missing.push("总装时间线");
      } else {
        const assembly = getAssembly(assemblyRow.id);
        state = { ...state, assemblyId: assemblyRow.id };
        const currentAssetByShot = new Map(shots.map((shot) => [shot.id, usableSelectedAsset(shot.id, "video")?.id]));
        const coveredShots = new Set(assembly?.clips.filter((clip) =>
          clip.assetExists && currentAssetByShot.get(clip.shotId) === clip.assetId
        ).map((clip) => clip.shotId) ?? []);
        const clipsCurrent = Boolean(assembly) && shots.every((shot) => coveredShots.has(shot.id));
        if (!clipsCurrent) {
          entryStage = "create-assembly";
          progress = BASE_PROGRESS[entryStage];
          missing.push("同步最新优选视频到总装");
        } else {
          preserved.push("现有总装 EDL");
          const assemblyUpdated = Date.parse(assembly!.updatedAt) || 0;
          const currentEdlHash = createHash("sha256").update(assemblyRow.edl_json).digest("hex");
          const currentRenders = assembly!.renders.filter((render) =>
            render.sourceEdlHash
              ? render.sourceEdlHash === currentEdlHash
              : (Date.parse(render.finishedAt ?? render.startedAt ?? render.createdAt) || 0) >= assemblyUpdated - 2_000
          );
          const activeRender = currentRenders.find((render) => render.status === "queued" || render.status === "running");
          const masterRender = currentRenders.find((render) =>
            render.status === "succeeded" && Boolean(render.outputPath && existsSync(render.outputPath))
          );
          if (activeRender) {
            entryStage = "render-master";
            state = { ...state, masterRenderId: activeRender.id };
            progress = BASE_PROGRESS[entryStage];
            missing.push("完成正在进行的无字幕母版");
          } else if (!masterRender) {
            entryStage = assembly!.qc?.ok ? "render-master" : "assembly-qc";
            progress = BASE_PROGRESS[entryStage];
            missing.push(assembly!.qc?.ok ? "无字幕母版" : "总装质量检查");
          } else {
            preserved.push("无字幕母版");
            state = { ...state, masterRenderId: masterRender.id };
            const subtitle = getAssemblySubtitleTrack(assemblyRow.id);
            const subtitleMatches = subtitle?.sourceRenderId === masterRender.id && !subtitle.stale;
            if (!subtitleMatches || !subtitle || subtitle.cues.length === 0) {
              entryStage = "generate-subtitles";
              progress = BASE_PROGRESS[entryStage];
              missing.push("当前母版对应的字幕稿");
            } else if (subtitle.status !== "succeeded" || !subtitle.files.video) {
              entryStage = "render-subtitles";
              state = { ...state, subtitleTrackId: subtitle.id };
              progress = BASE_PROGRESS[entryStage];
              preserved.push(`${subtitle.cues.length} 条字幕`);
              missing.push("字幕成片");
            } else {
              entryStage = "delivery-qc";
              state = { ...state, subtitleTrackId: subtitle.id };
              progress = BASE_PROGRESS[entryStage];
              preserved.push("字幕成片");
              missing.push("最终交付检查");
            }
          }
        }
      }
    }
  }

  const audit: PipelineResumeAudit = {
    scannedAt: nowIso(),
    mode,
    entryStage,
    preserved,
    missing,
    counts: {
      shots: shots.length,
      referencedShots,
      approvedAssets,
      referencedAssets: allItems.length,
      keyframePrompts,
      keyframes,
      videoPrompts,
      videos,
    },
  };
  state = { ...state, resumeAudit: audit };
  const preservedText = preserved.length ? `保留 ${preserved.join("、")}` : "未发现可继承的制作成果";
  const missingText = missing.length ? `将从「${STAGE_LABELS[entryStage]}」开始，只补 ${missing.join("、")}` : "没有缺失项";
  return { stage: entryStage, state, progress, audit, message: `进度扫描完成：${preservedText}；${missingText}` };
}

/** 只读预检：供启动前展示续跑入口，不写流水线或制作数据。 */
export function previewEpisodePipelineResume(episodeId: string) {
  if (!getEpisode(episodeId)) throw new PipelineApiError("EPISODE_NOT_FOUND", "剧集不存在");
  const scanned = auditEpisodeProgress(episodeId, listShots(episodeId).length > 0 ? "continue" : "fresh");
  return {
    audit: scanned.audit,
    stage: scanned.stage,
    stageLabel: STAGE_LABELS[scanned.stage],
    progress: scanned.progress,
    message: scanned.message,
  };
}

async function tickResplit(baseUrl: string, row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  if (!row.active_job_id) {
    const episode = getEpisode(row.episode_id);
    const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/episodes/${row.episode_id}/resplit/codex`, {
      minSeconds: config.minSeconds,
      maxSeconds: config.maxSeconds,
      targetSeconds: config.targetSeconds,
      narrativeEnhancement: true,
      profileId: config.textProfileId,
    });
    setActiveJob(row, activeJobIdFrom(queued), "resplit", row.episode_id, `Codex 正在按正式对白优先规则拆分${episode?.code ?? "本集"}`);
    return;
  }
  const task = await apiCall<any>(baseUrl, "GET", `/api/episodes/${row.episode_id}/resplit/codex/${row.active_job_id}`);
  if (task.status === "queued" || task.status === "running") {
    updatePipeline(row, { message: task.status === "queued" ? "正式拆镜任务排队中" : "正在生成正式拆镜方案" });
    return;
  }
  if (task.status === "retrying") {
    setActiveJob(row, activeJobIdFrom(task), "resplit", row.episode_id, task.note ?? "拆镜首轮未通过校验，正在自动修正");
    return;
  }
  if (task.status !== "succeeded" || !task.plan) {
    throw new PipelineApiError(task.error?.code ?? "RESPLIT_FAILED", task.error?.message ?? "拆镜没有返回可用方案");
  }
  const applied = await apiCall<any>(baseUrl, "POST", `/api/episodes/${row.episode_id}/resplit/apply`, {
    minSeconds: config.minSeconds,
    maxSeconds: config.maxSeconds,
    targetSeconds: config.targetSeconds,
    narrativeEnhancement: true,
    plan: task.plan,
    force: false,
  });
  if (applied.applied === false) {
    throw new PipelineApiError("RESPLIT_NEEDS_CONFIRMATION", applied.message ?? "已有分镜产物，自动流水线不会强制覆盖");
  }
  advance(row, "mount-assets", `正式拆镜已应用，共 ${applied.shots?.length ?? task.plan.shots.length} 镜；开始分析资产`);
}

async function tickMount(baseUrl: string, row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  if (!row.active_job_id) {
    const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/episodes/${row.episode_id}/mount-assets/codex`, {
      profileId: config.textProfileId,
    });
    setActiveJob(row, activeJobIdFrom(queued), "mount-assets", row.episode_id, "Codex 正在逐镜分析人物、场景和道具");
    return;
  }
  const task = await apiCall<any>(baseUrl, "GET", `/api/episodes/${row.episode_id}/mount-assets/codex/${row.active_job_id}`);
  if (task.status === "queued" || task.status === "running") {
    updatePipeline(row, { message: task.status === "queued" ? "资产挂载分析排队中" : "正在核对资产库与分镜实体" });
    return;
  }
  if (task.status === "retrying") {
    setActiveJob(row, activeJobIdFrom(task), "mount-assets", row.episode_id, task.note ?? "资产分析首轮未通过校验，正在自动修正");
    return;
  }
  if (task.status !== "succeeded" || !task.plan) {
    throw new PipelineApiError(task.error?.code ?? "MOUNT_FAILED", task.error?.message ?? "资产分析没有返回可用方案");
  }
  const applied = await apiCall<any>(baseUrl, "POST", `/api/episodes/${row.episode_id}/mount-assets/apply`, { plan: task.plan });
  advance(
    row,
    "prepare-assets",
    `资产挂载完成：新增 ${applied.result?.createdItems ?? 0} 个条目、${applied.result?.addedRefs ?? 0} 条引用；开始补齐缺失资产`,
    { assetPhases: {} },
  );
}

async function applyAssetBrief(baseUrl: string, itemId: string, result: any): Promise<void> {
  const item = getAssetItem(itemId);
  let currentSpec: Record<string, unknown> = {};
  try { currentSpec = JSON.parse(item?.specJson || "{}") as Record<string, unknown>; } catch { currentSpec = {}; }
  await apiCall(baseUrl, "PATCH", `/api/asset-items/${itemId}`, {
    prompt: result.prompt,
    negativePrompt: result.negativePrompt,
    specJson: JSON.stringify({
      ...currentSpec,
      aiDesignBrief: result,
      aiDesignProfile: result.profileLabel ?? "剧集自动流水线",
      aiDesignUpdatedAt: nowIso(),
    }),
  });
}

async function tickPrepareAssets(baseUrl: string, row: PipelineRow, config: EpisodePipelineConfig): Promise<void> {
  const pendingShots = shotsNeedingVideo(row.episode_id);
  if (pendingShots.length === 0) {
    advance(row, "create-assembly", "现有优选视频已经覆盖全镜；跳过上游补全，继续安全自动总装");
    return;
  }
  const items = uniqueReferencedItems(row.episode_id, new Set(pendingShots.map((shot) => shot.id)));
  const ready = items.filter(approvedAssetItemReady).length;
  const state = pipelineState(row);
  const activeTarget = row.active_job_id && state.activeTargetId ? getAssetItem(state.activeTargetId) : undefined;
  const target = activeTarget ?? items.find((item) => !approvedAssetItemReady(item));
  updatePipeline(row, { progress: progressFor(row.stage, ready, items.length) });
  if (!target) {
    advance(row, "write-keyframe-prompts", `本集引用的 ${items.length} 个资产均已批准；开始逐镜编写关键帧提示词`);
    return;
  }

  const phases = { ...(state.assetPhases ?? {}) };
  const existingCandidate = listAssetsByItem(target.id).find((candidate) => candidate.path && existsSync(candidate.path));
  const phase = phases[target.id] ?? (target.prompt.trim() || existingCandidate ? "image" : "brief");
  if (phase === "brief") {
    if (!row.active_job_id) {
      const result = await apiCall<any>(baseUrl, "POST", `/api/asset-items/${target.id}/design-brief`, {
        profileId: config.textProfileId,
      });
      if (result.mode === "immediate" && result.result) {
        await applyAssetBrief(baseUrl, target.id, result.result);
        phases[target.id] = "image";
        updatePipeline(row, { state: { ...clearActiveState(row, state), assetPhases: phases }, message: `已完善「${target.title}」设定，准备生成候选图` });
        return;
      }
      setActiveJob(row, activeJobIdFrom(result), "asset-brief", target.id, `正在完善资产设定：${target.title}`);
      return;
    }
    const task = await apiCall<any>(baseUrl, "GET", `/api/asset-items/${target.id}/design-brief/${row.active_job_id}`);
    if (task.status === "queued" || task.status === "running") {
      updatePipeline(row, { message: `正在完善资产设定：${target.title}` });
      return;
    }
    if (task.status === "retrying") {
      setActiveJob(row, activeJobIdFrom(task), "asset-brief", target.id, task.note ?? `正在修正「${target.title}」资产设定`);
      return;
    }
    if (task.status !== "succeeded" || !task.result) {
      throw new PipelineApiError(task.error?.code ?? "ASSET_BRIEF_FAILED", task.error?.message ?? `「${target.title}」资产设定失败`);
    }
    await applyAssetBrief(baseUrl, target.id, task.result);
    phases[target.id] = "image";
    updatePipeline(row, {
      activeJobId: null,
      state: { ...clearActiveState(row, state), assetPhases: phases },
      message: `已完善「${target.title}」设定，准备生成候选图`,
    });
    return;
  }

  if (phase === "image") {
    if (!row.active_job_id) {
      if (existingCandidate?.id) {
        await apiCall(baseUrl, "POST", `/api/asset-items/${target.id}/approve`, { assetId: existingCandidate.id });
        phases[target.id] = "done";
        updatePipeline(row, { state: { ...clearActiveState(row, state), assetPhases: phases }, message: `已自动批准现有候选：${target.title}` });
        return;
      }
      const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/asset-items/${target.id}/generate`, {
        profileId: config.imageProfileId,
      });
      setActiveJob(row, activeJobIdFrom(queued), "asset-image", target.id, `正在生成资产候选：${target.title}`);
      return;
    }
    const { job } = await apiCall<{ job: PipelineJob }>(baseUrl, "GET", `/api/jobs/${row.active_job_id}`);
    ensureSucceededJob(job);
    if (job.status === "queued" || job.status === "running") {
      updatePipeline(row, { message: `正在生成资产候选：${target.title}` });
      return;
    }
    const assetId = job.output?.assetId;
    if (!assetId) throw new PipelineApiError("ASSET_OUTPUT_MISSING", `「${target.title}」生成完成但没有候选图编号`);
    await apiCall(baseUrl, "POST", `/api/asset-items/${target.id}/approve`, { assetId });
    phases[target.id] = "done";
    updatePipeline(row, {
      activeJobId: null,
      state: { ...clearActiveState(row, state), assetPhases: phases },
      message: `已生成并自动批准资产：${target.title}`,
    });
  }
}

async function tickPromptStage(
  baseUrl: string,
  row: PipelineRow,
  config: EpisodePipelineConfig,
  target: "keyframe" | "video",
): Promise<void> {
  const shots = listShots(row.episode_id);
  const relevantShots = shots.filter((shot) => !usableSelectedAsset(shot.id, "video") && (
    target === "video" || !usableSelectedAsset(shot.id, "image")
  ));
  const complete = relevantShots.filter((shot) => target === "keyframe"
    ? Boolean(shot.keyframePrompt.trim()) && shot.keyframePanels.length === 4
    : Boolean(shot.videoPrompt.trim())).length;
  updatePipeline(row, { progress: progressFor(row.stage, complete, shots.length) });
  const state = pipelineState(row);
  const activeShot = row.active_job_id && state.activeTargetId ? getShot(state.activeTargetId) : undefined;
  if (activeShot && !relevantShots.some((candidate) => candidate.id === activeShot.id)) {
    updatePipeline(row, {
      activeJobId: null,
      state: clearActiveState(row, state),
      message: `${activeShot.code} 已有更后序的有效成果，保留现有成果并跳过该补全任务`,
    });
    return;
  }
  const shot = activeShot ?? relevantShots.find((candidate) => target === "keyframe"
    ? !candidate.keyframePrompt.trim() || candidate.keyframePanels.length !== 4
    : !candidate.videoPrompt.trim());
  if (!shot) {
    advance(
      row,
      target === "keyframe" ? "generate-keyframes" : "generate-videos",
      target === "keyframe" ? "全镜关键帧提示词已写入；开始生成关键帧总图" : "全镜视频提示词已写入；开始逐镜生成视频",
    );
    return;
  }
  if (!row.active_job_id) {
    const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/shots/${shot.id}/write-prompt/codex`, {
      target,
      profileId: config.textProfileId,
    });
    setActiveJob(row, activeJobIdFrom(queued), `${target}-prompt`, shot.id, `正在编写 ${shot.code} ${target === "keyframe" ? "关键帧" : "视频"}提示词`);
    return;
  }
  const task = await apiCall<any>(baseUrl, "GET", `/api/shots/${shot.id}/write-prompt/codex/${row.active_job_id}`);
  if (task.status === "queued" || task.status === "running") {
    updatePipeline(row, { message: `正在编写 ${shot.code} ${target === "keyframe" ? "关键帧" : "视频"}提示词` });
    return;
  }
  if (task.status === "retrying") {
    setActiveJob(row, activeJobIdFrom(task), `${target}-prompt`, shot.id, task.note ?? `${shot.code} 提示词正在自动修正`);
    return;
  }
  if (task.status !== "succeeded" || !task.result?.prompt) {
    throw new PipelineApiError(task.error?.code ?? "PROMPT_FAILED", task.error?.message ?? `${shot.code} 提示词没有返回可用结果`);
  }
  await apiCall(baseUrl, "PATCH", `/api/shots/${shot.id}`, target === "keyframe"
    ? { keyframePrompt: task.result.prompt, keyframePanels: task.result.panels ?? [] }
    : { videoPrompt: task.result.prompt });
  updatePipeline(row, {
    activeJobId: null,
    state: clearActiveState(row, pipelineState(row)),
    message: `${shot.code} ${target === "keyframe" ? "关键帧" : "视频"}提示词已写入`,
  });
}

async function tickGenerationStage(
  baseUrl: string,
  row: PipelineRow,
  config: EpisodePipelineConfig,
  capability: "image" | "video",
): Promise<void> {
  const shots = listShots(row.episode_id);
  const relevantShots = capability === "image"
    ? shots.filter((shot) => !usableSelectedAsset(shot.id, "video") && !usableSelectedAsset(shot.id, "image"))
    : shots.filter((shot) => !usableSelectedAsset(shot.id, "video"));
  const complete = shots.length - relevantShots.length;
  updatePipeline(row, { progress: progressFor(row.stage, complete, shots.length) });
  const state = pipelineState(row);
  const activeShot = row.active_job_id && state.activeTargetId ? getShot(state.activeTargetId) : undefined;
  if (activeShot && !relevantShots.some((candidate) => candidate.id === activeShot.id)) {
    updatePipeline(row, {
      activeJobId: null,
      state: clearActiveState(row, state),
      message: `${activeShot.code} 已有有效${capability === "image" ? "关键帧" : "视频"}，保留并跳过重复生成`,
    });
    return;
  }
  const shot = activeShot ?? relevantShots[0];
  if (!shot) {
    if (capability === "image") {
      advance(row, "write-video-prompts", "全镜关键帧已生成并优选；开始编写视频提示词");
    } else {
      advance(row, "create-assembly", `本集 ${shots.length} 个分镜均已有优选视频；开始安全自动总装`);
    }
    return;
  }
  if (!row.active_job_id) {
    const options = capability === "video" && config.videoProfileId === "video-jimeng-browser"
      ? { browserModel: config.jimengModel }
      : {};
    const queued = await apiCall<{ job: { id: string } }>(baseUrl, "POST", `/api/shots/${shot.id}/generate`, {
      capability,
      profileId: capability === "image" ? config.imageProfileId : config.videoProfileId,
      options,
    });
    setActiveJob(
      row,
      activeJobIdFrom(queued),
      capability === "image" ? "keyframe-image" : "video",
      shot.id,
      capability === "image"
        ? `正在生成 ${shot.code} 关键帧总图`
        : `正在生成 ${shot.code} 视频（${config.jimengModel}）`,
    );
    return;
  }
  const { job } = await apiCall<{ job: PipelineJob }>(baseUrl, "GET", `/api/jobs/${row.active_job_id}`);
  ensureSucceededJob(job);
  if (job.status === "queued" || job.status === "running") {
    updatePipeline(row, {
      progress: Math.max(row.progress, progressFor(row.stage, complete + Math.max(0, Math.min(0.95, job.progress ?? 0)), shots.length)),
      message: capability === "image" ? `正在生成 ${shot.code} 关键帧总图` : `正在生成 ${shot.code} 视频（${config.jimengModel}）`,
    });
    return;
  }
  const assetId = job.output?.assetId;
  if (!assetId) throw new PipelineApiError("GENERATION_OUTPUT_MISSING", `${shot.code} 生成完成但没有产物编号`);
  await apiCall(baseUrl, "POST", `/api/shots/${shot.id}/assets/${assetId}/select`);
  updatePipeline(row, {
    activeJobId: null,
    state: clearActiveState(row, pipelineState(row)),
    message: `${shot.code} ${capability === "image" ? "关键帧" : "视频"}已自动优选`,
  });
}

async function tickCreateAssembly(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  const created = createAssemblyFromEpisode(row.episode_id);
  if (!created.ok) throw new PipelineApiError("ASSEMBLY_CREATE_FAILED", created.error);
  const synced = resyncAssembly(created.assembly.id);
  if (!synced) throw new PipelineApiError("ASSEMBLY_SYNC_FAILED", "总装建立后无法同步优选视频");
  const shots = listShots(row.episode_id);
  if (synced.clips.length < shots.length) {
    throw new PipelineApiError("ASSEMBLY_SHOTS_MISSING", `总装只有 ${synced.clips.length}/${shots.length} 个分镜片段`);
  }
  advance(
    row,
    "technical-trim",
    `总装已建立并同步 ${synced.clips.length} 个片段；开始检测片头片尾黑帧和冻结帧`,
    { ...state, assemblyId: synced.id },
  );
}

async function tickTechnicalTrim(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  const result = autoTrimAssembly(state.assemblyId);
  if (!result) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "总装不存在");
  advance(
    row,
    "director-review",
    result.changes.length > 0
      ? `已安全修剪 ${result.changes.length} 个片段；开始 AI 总装导演审片`
      : "未发现需要删除的片头片尾黑帧或冻结帧；开始 AI 总装导演审片",
    state,
  );
}

async function tickDirectorReview(row: PipelineRow): Promise<void> {
  let state = pipelineState(row);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  if (!state.directorRunKey || !state.directorRunKey.includes(":safe-director-v2:")) {
    // started_at 每次“重新启动整条流水线”都会更新；同一运行中断恢复时保持不变，
    // 因而既不会重复应用同一轮剪辑，也不会错误复用上一次生产运行的导演结果。
    state = { ...state, directorRunKey: `${row.id}:safe-director-v2:${row.started_at ?? row.created_at}` };
    updatePipeline(row, { state, message: "已建立幂等导演审片任务，等待 Codex 安全分析" });
    return;
  }
  updatePipeline(row, { message: "AI 总装导演正在逐镜检查连贯性、节奏拖沓、精神重复与语音保护" });
  const result = await runSafeAssemblyDirector(state.assemblyId, state.directorRunKey);
  if (!result.ok) throw new PipelineApiError("ASSEMBLY_DIRECTOR_FAILED", result.error);
  const nextState: PipelineState = {
    ...state,
    directorApplied: result.summary.applied.length,
    directorSkipped: result.summary.skipped.length,
  };
  advance(
    row,
    "assembly-qc",
    `AI 导演检查完成：安全执行 ${result.summary.applied.length} 项，保护性跳过 ${result.summary.skipped.length} 项；开始总装 QC`,
    nextState,
  );
}

async function tickAssemblyQc(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  const report = runQc(state.assemblyId);
  if (!report) throw new PipelineApiError("ASSEMBLY_NOT_FOUND", "总装不存在");
  if (!report.ok) {
    const errors = report.issues.filter((issue) => issue.level === "error").map((issue) => issue.message);
    throw new PipelineApiError("ASSEMBLY_QC_FAILED", errors.join("；") || "总装 QC 未通过");
  }
  const warnings = report.issues.filter((issue) => issue.level === "warning").length;
  advance(
    row,
    "render-master",
    `总装 QC 通过${warnings ? `（${warnings} 项警告已记录）` : ""}；准备渲染无字幕母版`,
    state,
  );
}

async function tickRenderMaster(row: PipelineRow): Promise<void> {
  let state = pipelineState(row);
  if (!state.assemblyId) throw new PipelineApiError("ASSEMBLY_ID_MISSING", "流水线缺少总装编号");
  if (!state.masterRenderId) {
    const queued = queueAssemblyRender(state.assemblyId);
    if (!queued.ok) throw new PipelineApiError("ASSEMBLY_RENDER_BLOCKED", queued.error);
    state = { ...state, masterRenderId: queued.render.id };
    updatePipeline(row, { state, message: `无字幕母版已进入渲染队列：${queued.render.id}` });
    return;
  }
  const render = getAssemblyRender(state.masterRenderId);
  if (!render) throw new PipelineApiError("ASSEMBLY_RENDER_MISSING", "无字幕母版渲染任务不存在");
  if (render.status === "failed") {
    throw new PipelineApiError(render.error?.code ?? "ASSEMBLY_RENDER_FAILED", render.error?.message ?? "无字幕母版渲染失败");
  }
  if (render.status === "queued" || render.status === "running") {
    const local = Math.max(0, Math.min(1, render.progress ?? 0));
    updatePipeline(row, {
      progress: BASE_PROGRESS["render-master"] + 0.018 * local,
      message: render.status === "queued" ? "无字幕母版排队中" : `正在渲染无字幕母版 ${Math.round(local * 100)}%`,
    });
    return;
  }
  if (!render.outputPath) throw new PipelineApiError("ASSEMBLY_RENDER_FILE_MISSING", "无字幕母版完成但文件没有落盘");
  advance(row, "generate-subtitles", "无字幕母版已生成并通过解码校验；开始生成字幕底稿", state);
}

async function tickGenerateSubtitles(row: PipelineRow): Promise<void> {
  let state = pipelineState(row);
  if (!state.assemblyId || !state.masterRenderId) {
    throw new PipelineApiError("ASSEMBLY_OUTPUT_MISSING", "生成字幕前缺少总装或母版编号");
  }
  const assemblyId = state.assemblyId;
  const existing = getAssemblySubtitleTrack(assemblyId);
  if (existing && existing.sourceRenderId === state.masterRenderId && !existing.stale) {
    state = { ...state, subtitleTrackId: existing.id };
    updatePipeline(row, { state, message: `已恢复字幕轨 ${existing.id}` });
  } else {
    const generated = generateAssemblySubtitles(assemblyId, state.masterRenderId);
    if (!generated.ok) throw new PipelineApiError("SUBTITLE_GENERATE_BLOCKED", generated.error);
    state = { ...state, subtitleTrackId: generated.track.id };
    updatePipeline(row, { state, message: `字幕底稿已生成：${generated.track.cues.length} 条` });
  }
  const track = getAssemblySubtitleTrack(assemblyId);
  if (!track || track.cues.length === 0) {
    throw new PipelineApiError("SUBTITLE_CUES_EMPTY", "本集没有可烧录的结构化对白或旁白字幕");
  }
  advance(row, "render-subtitles", `字幕底稿已就绪，共 ${track.cues.length} 条；准备生成字幕成片`, state);
}

async function tickRenderSubtitles(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  if (!state.assemblyId || !state.subtitleTrackId) {
    throw new PipelineApiError("SUBTITLE_TRACK_MISSING", "流水线缺少字幕轨编号");
  }
  let track = getAssemblySubtitleTrack(state.assemblyId);
  if (!track || track.id !== state.subtitleTrackId) throw new PipelineApiError("SUBTITLE_TRACK_MISSING", "字幕轨不存在");
  if (track.stale) throw new PipelineApiError("SUBTITLE_TRACK_STALE", "总装 EDL 已变化，字幕轨需要重新生成");
  if (track.status === "draft" || track.status === "failed") {
    const queued = queueAssemblySubtitleRender(state.assemblyId);
    if (!queued.ok) throw new PipelineApiError("SUBTITLE_RENDER_BLOCKED", queued.error);
    track = queued.track;
    updatePipeline(row, { message: `字幕成片已进入渲染队列：${track.id}` });
    return;
  }
  if (track.status === "queued" || track.status === "running") {
    const local = Math.max(0, Math.min(1, track.progress ?? 0));
    updatePipeline(row, {
      progress: BASE_PROGRESS["render-subtitles"] + 0.009 * local,
      message: track.status === "queued" ? "字幕成片排队中" : `正在烧录字幕 ${Math.round(local * 100)}%`,
    });
    return;
  }
  if (track.status !== "succeeded" || !track.files.video) {
    throw new PipelineApiError("SUBTITLE_RENDER_FILE_MISSING", "字幕成片完成但文件没有落盘");
  }
  advance(row, "delivery-qc", "字幕成片已生成；开始最终交付校验", state);
}

async function tickDeliveryQc(row: PipelineRow): Promise<void> {
  const state = pipelineState(row);
  if (!state.assemblyId || !state.masterRenderId || !state.subtitleTrackId) {
    throw new PipelineApiError("DELIVERY_OUTPUT_MISSING", "交付终检缺少总装、母版或字幕成片编号");
  }
  const assembly = getAssembly(state.assemblyId);
  const master = getAssemblyRender(state.masterRenderId);
  const subtitle = getAssemblySubtitleTrack(state.assemblyId);
  const masterReady = master?.status === "succeeded" && Boolean(master.outputPath);
  const subtitleReady = subtitle?.id === state.subtitleTrackId && subtitle.status === "succeeded" && subtitle.files.video;
  const subtitleStale = subtitle?.stale ?? true;
  if (!assembly || !assembly.qc?.ok || !masterReady || !subtitleReady || subtitleStale) {
    throw new PipelineApiError(
      "DELIVERY_QC_FAILED",
      `终检未通过：总装QC=${Boolean(assembly?.qc?.ok)}，母版=${masterReady}，字幕成片=${subtitleReady}，字幕过期=${subtitleStale}`,
    );
  }
  const finishedAt = nowIso();
  updatePipeline(row, {
    status: "completed",
    stage: "completed",
    state: {
      ...state,
      deliveryQc: { checkedAt: finishedAt, masterReady, subtitleReady, subtitleStale },
      completionTarget: "subtitled-final",
    },
    activeJobId: null,
    progress: 1,
    message: `安全自动总装完成：无字幕母版与字幕成片均已落盘，${assembly.clips.length} 个片段通过终检`,
    error: null,
    finishedAt,
  });
}

export function startEpisodePipeline(
  episodeId: string,
  input: Partial<EpisodePipelineConfig> = {},
): ReturnType<typeof getEpisodePipeline> {
  const episode = getEpisode(episodeId);
  if (!episode) throw new PipelineApiError("EPISODE_NOT_FOUND", "剧集不存在");
  const current = rowForEpisode(episodeId);
  if (current?.status === "running") return getEpisodePipeline(episodeId);
  const config: EpisodePipelineConfig = {
    ...DEFAULT_CONFIG,
    ...input,
    minSeconds: Math.max(1, Number(input.minSeconds ?? DEFAULT_CONFIG.minSeconds)),
    maxSeconds: Math.max(Number(input.minSeconds ?? DEFAULT_CONFIG.minSeconds), Number(input.maxSeconds ?? DEFAULT_CONFIG.maxSeconds)),
    targetSeconds: Math.max(1, Number(input.targetSeconds ?? DEFAULT_CONFIG.targetSeconds)),
    narrativeEnhancement: true,
    autoApproveAssets: true,
    finishTarget: "subtitled-final",
    assemblyMode: "safe-auto",
    autoSubtitles: true,
  };
  if (config.jimengModel !== "Seedance 2.0 mini" && config.jimengModel !== "Seedance 2.5") {
    throw new PipelineApiError("JIMENG_MODEL_UNSUPPORTED", "即梦模型只能选择 Seedance 2.0 mini 或 Seedance 2.5");
  }
  const now = nowIso();
  const scanned = auditEpisodeProgress(episodeId, listShots(episodeId).length > 0 ? "continue" : "fresh");
  if (current) {
    run(
      `UPDATE episode_pipelines
          SET status='running', stage=?, config_json=?, state_json=?, active_job_id=NULL,
              progress=?, message=?, error_json=NULL, updated_at=?, started_at=?, finished_at=NULL
        WHERE id=?`,
      scanned.stage, toJson(config), toJson(scanned.state), scanned.progress, scanned.message, now, now, current.id,
    );
  } else {
    run(
      `INSERT INTO episode_pipelines
        (id,episode_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at,started_at,finished_at)
       VALUES (?,?,'running',?,?,?,NULL,?,?,NULL,?,?,?,NULL)`,
      newId("pipe"), episodeId, scanned.stage, toJson(config), toJson(scanned.state), scanned.progress, scanned.message, now, now, now,
    );
  }
  return getEpisodePipeline(episodeId);
}

export function pauseEpisodePipeline(episodeId: string): ReturnType<typeof getEpisodePipeline> {
  const row = rowForEpisode(episodeId);
  if (!row) return null;
  updatePipeline(row, { status: "paused", message: `已暂停在：${STAGE_LABELS[row.stage]}` });
  return getEpisodePipeline(episodeId);
}

export function resumeEpisodePipeline(episodeId: string): ReturnType<typeof getEpisodePipeline> {
  const row = rowForEpisode(episodeId);
  if (!row) return null;
  const state = pipelineState(row);
  const shouldAuditLegacy = row.stage === "completed" && state.completionTarget !== "subtitled-final";
  const scanned = shouldAuditLegacy ? auditEpisodeProgress(episodeId, "continue") : null;
  let activeJobId = row.active_job_id;
  if (activeJobId) {
    const active = get<{ status: string }>("SELECT status FROM jobs WHERE id=?", activeJobId);
    if (!active || active.status === "failed" || active.status === "cancelled") activeJobId = null;
  }
  updatePipeline(row, {
    status: shouldAuditLegacy ? "running" : row.stage === "completed" ? "completed" : "running",
    stage: scanned?.stage ?? row.stage,
    state: scanned?.state ?? state,
    activeJobId,
    progress: scanned?.progress ?? row.progress,
    message: scanned?.message ?? (row.stage === "completed" ? row.message : `从检查点继续：${STAGE_LABELS[row.stage]}`),
    error: null,
    finishedAt: shouldAuditLegacy ? null : row.finished_at,
  });
  return getEpisodePipeline(episodeId);
}

export function getEpisodePipeline(episodeId: string) {
  const row = rowForEpisode(episodeId);
  if (!row) return null;
  const shots = listShots(episodeId);
  const items = uniqueReferencedItems(episodeId);
  const keyframePrompts = shots.filter((shot) => shot.keyframePrompt.trim() && shot.keyframePanels.length === 4).length;
  const keyframes = shots.filter((shot) => usableSelectedAsset(shot.id, "image")).length;
  const videoPrompts = shots.filter((shot) => shot.videoPrompt.trim()).length;
  const videos = shots.filter((shot) => usableSelectedAsset(shot.id, "video")).length;
  const assetsReady = items.filter(approvedAssetItemReady).length;
  const state = pipelineState(row);
  const legacyVideoCompletion = row.stage === "completed" && state.completionTarget !== "subtitled-final";
  const allVideosReady = shots.length > 0 && videos >= shots.length;
  const reportedProgress = legacyVideoCompletion
    ? progressFor("generate-videos", videos, shots.length)
    : row.progress;
  return {
    id: row.id,
    episodeId: row.episode_id,
    status: row.status,
    stage: row.stage,
    stageLabel: legacyVideoCompletion
      ? allVideosReady ? "等待安全自动总装" : "等待补齐分镜视频"
      : STAGE_LABELS[row.stage],
    config: pipelineConfig(row),
    progress: reportedProgress,
    message: legacyVideoCompletion
      ? allVideosReady
        ? `已确认 ${videos}/${shots.length} 个分镜均有优选视频；继续后进入安全总装与字幕成片`
        : `历史流水线记录与当前素材不一致：仅找到 ${videos}/${shots.length} 个优选视频；继续后会先补齐缺失视频，不会直接进入总装`
      : row.message,
    error: fromJson<{ code: string; message: string } | null>(row.error_json, null),
    activeJobId: row.active_job_id,
    finalComplete: state.completionTarget === "subtitled-final",
    resumeAudit: state.resumeAudit ?? null,
    outputs: {
      assemblyId: state.assemblyId ?? null,
      masterRenderId: state.masterRenderId ?? null,
      subtitleTrackId: state.subtitleTrackId ?? null,
      directorApplied: state.directorApplied ?? 0,
      directorSkipped: state.directorSkipped ?? 0,
      deliveryQc: state.deliveryQc ?? null,
    },
    counts: {
      shots: shots.length,
      assetsReady,
      assetsTotal: items.length,
      keyframePrompts,
      keyframes,
      videoPrompts,
      videos,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

let pipelineTickBusy = false;

/** 每次只推进一个持久化检查点；耗时模型任务仍由既有分池 worker 并发执行。 */
export async function tickEpisodePipelines(baseUrl: string): Promise<{ did: boolean; pipelineId?: string; detail?: string }> {
  if (pipelineTickBusy) return { did: false, detail: "上一轮流水线检查仍在进行" };
  const row = runningRow();
  if (!row) return { did: false, detail: "没有运行中的剧集流水线" };
  pipelineTickBusy = true;
  try {
    const config = pipelineConfig(row);
    if (row.stage === "resplit") await tickResplit(baseUrl, row, config);
    else if (row.stage === "mount-assets") await tickMount(baseUrl, row, config);
    else if (row.stage === "prepare-assets") await tickPrepareAssets(baseUrl, row, config);
    else if (row.stage === "write-keyframe-prompts") await tickPromptStage(baseUrl, row, config, "keyframe");
    else if (row.stage === "generate-keyframes") await tickGenerationStage(baseUrl, row, config, "image");
    else if (row.stage === "write-video-prompts") await tickPromptStage(baseUrl, row, config, "video");
    else if (row.stage === "generate-videos") await tickGenerationStage(baseUrl, row, config, "video");
    else if (row.stage === "create-assembly") await tickCreateAssembly(row);
    else if (row.stage === "technical-trim") await tickTechnicalTrim(row);
    else if (row.stage === "director-review") await tickDirectorReview(row);
    else if (row.stage === "assembly-qc") await tickAssemblyQc(row);
    else if (row.stage === "render-master") await tickRenderMaster(row);
    else if (row.stage === "generate-subtitles") await tickGenerateSubtitles(row);
    else if (row.stage === "render-subtitles") await tickRenderSubtitles(row);
    else if (row.stage === "delivery-qc") await tickDeliveryQc(row);
    return { did: true, pipelineId: row.id, detail: row.stage };
  } catch (error) {
    const code = error instanceof PipelineApiError ? error.code : "PIPELINE_ERROR";
    const message = error instanceof Error ? error.message : String(error);
    updatePipeline(row, {
      status: "attention",
      message: `已停在「${STAGE_LABELS[row.stage]}」，处理后可从这里继续`,
      error: { code, message },
    });
    return { did: true, pipelineId: row.id, detail: `${code}: ${message}` };
  } finally {
    pipelineTickBusy = false;
  }
}

export function listRunningEpisodePipelines() {
  return all<PipelineRow>("SELECT * FROM episode_pipelines WHERE status='running' ORDER BY updated_at ASC")
    .map((row) => getEpisodePipeline(row.episode_id));
}
