import { get } from "../db.ts";
import {
  getDrama, getEpisode, listEpisodes, listShots, selectedAssets,
  type Drama, type Episode, type Shot,
} from "../domain.ts";
import { buildAssemblyPrevisReview } from "../assembly/previs-rework.ts";
import {
  getEpisodeCausality, type CausalityIssue,
} from "./story-causality.ts";
import {
  getDirectorMode, getSeriesCard, listSeriesCards,
  type DirectorMode, type SeriesCard,
} from "./series-director.ts";
import { getBlindAudienceReview } from "../review/blind-audience.ts";

export type DirectorStage = "story" | "video" | "assembly";

export type DirectorIssue = {
  stage: DirectorStage;
  code: string;
  severity: "warning" | "error";
  message: string;
  action: string;
  shotCode?: string;
  timeMs?: number;
};

export type DirectorReadiness = {
  episodeId: string;
  dramaId: string;
  mode: DirectorMode;
  card: SeriesCard;
  planStatus: string;
  shotCount: number;
  targetMs: number;
  plannedMs: number;
  keyframeCount: number;
  blindStatus: string;
  assemblyId: string | null;
  issues: DirectorIssue[];
  blocked: boolean;
};

const STAGE_INDEX: Record<DirectorStage, number> = { story: 0, video: 1, assembly: 2 };
const STAGE_LABEL: Record<DirectorStage, string> = { story: "剧情", video: "视频", assembly: "总装" };
const COMPRESSION_RATIO = 0.75;
const BRIEF_KEYS = [
  "goal", "opening", "turningPoint", "ending", "hook", "carryover", "intentionalBreak",
] as const;

function normalizeThrough(through?: DirectorStage): DirectorStage {
  return through === "story" || through === "video" || through === "assembly" ? through : "assembly";
}

function trimText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function issue(
  stage: DirectorStage,
  code: string,
  severity: DirectorIssue["severity"],
  message: string,
  action: string,
  location: { shotCode?: string; timeMs?: number } = {},
): DirectorIssue {
  return {
    stage, code, severity, message, action,
    ...(location.shotCode ? { shotCode: location.shotCode } : {}),
    ...(location.timeMs !== undefined ? { timeMs: location.timeMs } : {}),
  };
}

function relatedCode(issueItem: CausalityIssue): string {
  return `CAUSALITY_${issueItem.code}`;
}

function relatedLocation(issueItem: CausalityIssue): { shotCode?: string; timeMs?: number } {
  return {
    ...(issueItem.shotCode ? { shotCode: issueItem.shotCode } : {}),
    ...(typeof issueItem.timeSec === "number" ? { timeMs: Math.round(issueItem.timeSec * 1000) } : {}),
  };
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} 秒`;
}

/** 只读最近一次盲审的当前状态；只取最新记录 ID，经现成状态计算判断是否失效。 */
function readBlindStatus(episodeId: string, dramaId: string): string {
  const row = get<{ id: string }>(
    `SELECT id FROM blind_audience_reviews
      WHERE episode_id=? AND drama_id=?
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    episodeId, dramaId,
  );
  if (!row) return "none";
  try {
    const review = getBlindAudienceReview(row.id);
    if (!review || review.stale) return "stale";
    return trimText(review.status) || "draft";
  } catch {
    // 单条老记录异常只让该集盲审标为过期，不影响整个项目总览。
    return "stale";
  }
}

function readAssemblyId(episodeId: string, dramaId: string): string | null {
  const row = get<{ id: string }>(
    `SELECT a.id AS id
       FROM assemblies a
       JOIN episodes e ON e.id=a.episode_id
      WHERE a.episode_id=? AND e.drama_id=?
      LIMIT 1`,
    episodeId, dramaId,
  );
  return row?.id ?? null;
}

function pushCausalityIssues(issues: DirectorIssue[], causalityIssues: CausalityIssue[]): void {
  for (const item of causalityIssues) {
    if (item.code === "PLAN_STALE") continue;
    issues.push(issue(
      "story",
      relatedCode(item),
      item.severity === "error" ? "error" : "warning",
      item.message,
      item.suggestion ?? "请对照原剧本和当前分镜逐条核对并修正因果计划。",
      relatedLocation(item),
    ));
  }
}

function buildStoryIssues(
  episode: Episode,
  card: SeriesCard,
  shots: Shot[],
  causality: ReturnType<typeof getEpisodeCausality>,
  plannedMs: number,
  targetMs: number,
): DirectorIssue[] {
  const issues: DirectorIssue[] = [];

  if (!episode.sourceScript.trim()) {
    issues.push(issue(
      "story", "SCRIPT_MISSING", "warning",
      "本集尚未导入原剧本文本，无法对照核验剧情因果与台词。",
      "导入本集原剧本文本；若暂用梗概，请明确人工核对范围。",
    ));
  }

  if (shots.length === 0) {
    issues.push(issue(
      "story", "NO_SHOTS", "error",
      "本集尚无分镜，无法进入导演检查。",
      "先导入原剧本并完成拆镜，再核对因果计划与导演意图。",
    ));
  }

  const brief = card.brief;
  const hasDirectorIntent = BRIEF_KEYS.some((key) => trimText(brief?.[key]).length > 0);
  if (!hasDirectorIntent) {
    issues.push(issue(
      "story", "DIRECTOR_BRIEF_EMPTY", "warning",
      "本集尚未填写任何系列导演意图（目标、开场、转折、结尾、钩子或承接），仅提示。",
      "在系列导演卡片中按本集需要填写关键意图；不要求所有字段全部填写。",
    ));
  }

  if (causality.status === "missing") {
    issues.push(issue(
      "story", "CAUSALITY_MISSING", "error",
      "本集缺少已确认的剧情因果计划，无法核对关键事实与人物反应是否完整覆盖。",
      "整理场次、因果节点、声画证据与前置关系并确认计划。",
    ));
  } else if (causality.status === "pending") {
    issues.push(issue(
      "story", "CAUSALITY_PENDING", "error",
      causality.derived
        ? "当前剧情因果计划由现有分镜自动派生，尚未与原剧本人工核对确认。"
        : "剧情因果计划尚未确认，不能作为导演放行依据。",
      "逐条核对镜头、时间、声画证据与人物反应后显式确认因果计划。",
    ));
  } else if (causality.status === "stale") {
    issues.push(issue(
      "story", "CAUSALITY_STALE", "error",
      `剧情因果计划已过期：${causality.staleReasons.join("；") || "原剧本或分镜已变化"}。`,
      "按最新原剧本与分镜重新核对并确认因果计划，不沿用旧判断。",
    ));
  }

  const related = causality.issues.filter((item) => {
    if (item.code === "PLAN_STALE") return false;
    if (item.code === "PENDING_REVIEW" && causality.status !== "confirmed") return false;
    return true;
  });
  pushCausalityIssues(issues, related);

  const previousLabel = trimText(card.previousCode) ? `上一集 ${trimText(card.previousCode)}` : "上一集";
  const standalone = card.handoff === "intentional" || Boolean(trimText(brief?.intentionalBreak));
  const hasPreviousInfo = Boolean(trimText(card.previousEnding) || trimText(card.previousHook));
  if (card.stale || card.handoff === "stale") {
    // 剧本/梗概或前集信息变化必须优先暴露；独立篇理由不能掩盖已过期草稿。
    issues.push(issue(
      "story", "SERIES_HANDOFF_STALE", "error",
      trimText(card.handoffMessage) || "前集结尾/钩子或本集承接已变化，原承接关系已过期。",
      "按最新前集结尾/钩子与本集剧本重新核对并保存本集承接；若为独立篇请手工声明独立篇。",
    ));
  } else if (card.handoff !== "first" && !standalone && card.handoff !== "linked") {
    if (!hasPreviousInfo) {
      const rawMessage = trimText(card.handoffMessage);
      const base = rawMessage && !/[A-Za-z]/u.test(rawMessage)
        ? rawMessage
        : "本集尚未规划与前集的承接关系。";
      issues.push(issue(
        "story", "SERIES_HANDOFF_UNPLANNED", "warning",
        `${base}${base.includes("仅提示") ? "" : "仅提示，不强制补全空白项。"}`,
        "可在系列导演卡片中补充前集承接信息或手工声明独立篇；不强制补全空白项。",
      ));
    } else {
      const message = card.handoff === "missing" && trimText(card.handoffMessage)
        && !/[A-Za-z]/u.test(trimText(card.handoffMessage))
        ? trimText(card.handoffMessage)
        : `${previousLabel}已有明确结尾/悬念，但本集尚未填写承接内容。`;
      issues.push(issue(
        "story", "SERIES_HANDOFF_MISSING", "error",
        message,
        "补充本集承接内容并对齐前集结尾/悬念；若确为独立篇，请在系列导演卡片中手工声明独立篇。",
      ));
    }
  }

  if (plannedMs > 0 && targetMs > 0 && plannedMs < targetMs * COMPRESSION_RATIO) {
    const ratio = Math.round((1 - plannedMs / targetMs) * 100);
    issues.push(issue(
      "story", "DURATION_BELOW_TARGET", "warning",
      `分镜总时长 ${seconds(plannedMs)} 明显短于项目目标 ${seconds(targetMs)}（约压缩 ${ratio}%），仅提示不阻断。`,
      "补足承载关键事实/反应的镜头，或核对项目时长目标是否适合本集。",
    ));
  }
  const scriptMs = Math.max(0, Math.round(Number(episode.durationMs) || 0));
  if (scriptMs > 0 && plannedMs > 0 && plannedMs < scriptMs * COMPRESSION_RATIO) {
    const ratio = Math.round((1 - plannedMs / scriptMs) * 100);
    issues.push(issue(
      "story", "DURATION_COMPRESSED_VS_SCRIPT", "warning",
      `分镜总时长 ${seconds(plannedMs)} 较原剧本标注时长 ${seconds(scriptMs)} 明显压缩（约 ${ratio}%），仅提示不阻断。`,
      "对照原剧本检查关键事实、台词和反应是否被压缩掉，必要时补镜。",
    ));
  } else if (scriptMs > 0 && targetMs > 0 && scriptMs < targetMs * COMPRESSION_RATIO
    && !(plannedMs > 0 && plannedMs < targetMs * COMPRESSION_RATIO)) {
    issues.push(issue(
      "story", "SCRIPT_BELOW_TARGET", "warning",
      `原剧本标注时长 ${seconds(scriptMs)} 明显短于项目目标 ${seconds(targetMs)}，仅提示不阻断。`,
      "核对本集原剧本是否被截短，或调整项目时长目标。",
    ));
  }

  return issues;
}

function buildVideoIssues(
  shots: Shot[],
  keyframes: Map<string, boolean>,
  videos: Map<string, boolean>,
  keyframeCount: number,
  blindStatus: string,
): DirectorIssue[] {
  const issues: DirectorIssue[] = [];
  for (const shot of shots) {
    if (keyframes.get(shot.id)) continue;
    const hasVideo = videos.get(shot.id) === true;
    if (hasVideo) {
      issues.push(issue(
        "video", "KEYFRAME_MISSING_LEGACY", "warning",
        `${shot.code} 已有优选成片视频但缺少优选关键帧（旧片沿用，不因此误封总装）。`,
        "如仍需修改该镜建议补齐关键帧；已有成片视频可继续进入总装检查。",
        { shotCode: shot.code },
      ));
    } else {
      issues.push(issue(
        "video", "KEYFRAME_MISSING", "error",
        `${shot.code} 尚未优选关键帧，预演与视频前检查不完整。`,
        "在关键帧工作台补齐并优选该镜关键帧。",
        { shotCode: shot.code },
      ));
    }
  }
  if (shots.length > 0) {
    issues.push(issue(
      "video", "PREVIS_REVIEW_ADVICE", "warning",
      `预演建议：当前 ${keyframeCount}/${shots.length} 镜已有优选关键帧，建议打开导演预演核对镜头顺序、关键事实与相邻切点。`,
      "在导演预演中查看画布与风险提示并人工复核；预演只读，不会生成、上传或收费。",
    ));
  }
  if (blindStatus !== "compared") {
    if (blindStatus === "none") {
      issues.push(issue(
        "video", "BLIND_REVIEW_NOT_RUN", "warning",
        "尚未进行独立观众盲审，观众能否看懂因果与动机尚无复述证据（仅提示）。",
        "在观众盲审中创建材料并完成复述/比对，不触发付费生成。",
      ));
    } else if (blindStatus === "stale") {
      issues.push(issue(
        "video", "BLIND_REVIEW_STALE", "warning",
        "最近一次独立观众盲审已过期，原复述与比对依据失效（仅提示）。",
        "对当前版本重新发起观众盲审并完成比对。",
      ));
    } else {
      issues.push(issue(
        "video", "BLIND_REVIEW_INCOMPLETE", "warning",
        `独立观众盲审尚未完成（当前状态：${blindStatus}），仅提示不阻断。`,
        "完成人工复述与规则比对后再判断合理误解与漏戏。",
      ));
    }
  }
  return issues;
}

function buildAssemblyIssues(assemblyId: string | null): DirectorIssue[] {
  if (!assemblyId) {
    return [issue(
      "assembly", "ASSEMBLY_NOT_STARTED", "warning",
      "本集尚未创建总装，下一步需在确认分镜/关键帧/视频后建立总装。",
      "完成视频优选后创建总装，检查预演保护区与剪辑顺序，再渲染成片。",
    )];
  }
  const issues: DirectorIssue[] = [];
  const review = buildAssemblyPrevisReview(assemblyId);
  const seen = new Set<string>();
  for (const risk of review.risks) {
    const isProtectionLoss = risk.kind === "protection";
    const isCausalityError = risk.kind === "causality" && risk.severity === "error";
    const severity: DirectorIssue["severity"] = isProtectionLoss || isCausalityError ? "error" : "warning";
    const kindKey = String(risk.kind ?? "issue").toUpperCase().replace(/[^A-Z0-9]+/gu, "_");
    const code = isProtectionLoss
      ? "ASSEMBLY_PROTECTION_LOSS"
      : risk.kind === "causality"
        ? `ASSEMBLY_CAUSALITY_${String(risk.code ?? "ISSUE").toUpperCase().replace(/[^A-Z0-9]+/gu, "_")}`
        : `ASSEMBLY_${kindKey}`;
    const timeMs = typeof risk.assemblyStartMs === "number"
      ? Math.round(risk.assemblyStartMs)
      : typeof risk.timeSec === "number"
        ? Math.round(risk.timeSec * 1000)
        : undefined;
    const dedupeKey = `${code}:${risk.shotCode ?? ""}:${timeMs ?? ""}:${risk.message}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    issues.push(issue(
      "assembly", code, severity, risk.message,
      risk.suggestion ?? (isProtectionLoss
        ? "请人工复核并恢复受保护的剧情关键/无声反应时段；系统不会自动改 EDL。"
        : "请人工复核该切点并决定是否调整总装；系统不会自动改 EDL。"),
      {
        ...(risk.shotCode ? { shotCode: risk.shotCode } : {}),
        ...(timeMs !== undefined ? { timeMs } : {}),
      },
    ));
  }
  const current = review.versions.find((version) => version.isCurrent);
  if (current && current.clipCount === 0) {
    issues.push(issue(
      "assembly", "ASSEMBLY_EMPTY", "warning",
      "总装已创建但当前剪辑清单没有片段，下一步需加入已优选视频。",
      "确认各镜优选视频后重新同步总装，再检查保护区与成片。",
    ));
  }
  return issues;
}

function buildReadiness(
  episode: Episode,
  drama: Drama,
  mode: DirectorMode,
  card: SeriesCard,
  through?: DirectorStage,
): DirectorReadiness {
  const stage = normalizeThrough(through);
  const maxStage = STAGE_INDEX[stage];
  const shots = listShots(episode.id).sort((a, b) => a.ord - b.ord);
  const causality = getEpisodeCausality(episode.id);
  const keyframes = new Map<string, boolean>();
  const videos = new Map<string, boolean>();
  let keyframeCount = 0;
  for (const shot of shots) {
    const hasKeyframe = Boolean(selectedAssets(shot.id, "image"));
    keyframes.set(shot.id, hasKeyframe);
    videos.set(shot.id, Boolean(selectedAssets(shot.id, "video")));
    if (hasKeyframe) keyframeCount += 1;
  }
  const plannedMs = shots.reduce((sum, shot) => sum + Math.max(0, Math.round(Number(shot.durationMs) || 0)), 0);
  const targetMs = Math.round(Math.max(0, Number(drama.productionContract.pacing.targetEpisodeSeconds) || 0) * 1000);
  const blindStatus = maxStage >= STAGE_INDEX.video
    ? readBlindStatus(episode.id, drama.id)
    : "none";
  const assemblyId = readAssemblyId(episode.id, drama.id);

  const issues: DirectorIssue[] = [
    ...buildStoryIssues(episode, card, shots, causality, plannedMs, targetMs),
  ];
  if (maxStage >= STAGE_INDEX.video) {
    issues.push(...buildVideoIssues(shots, keyframes, videos, keyframeCount, blindStatus));
  }
  if (maxStage >= STAGE_INDEX.assembly) {
    issues.push(...buildAssemblyIssues(assemblyId));
  }
  return {
    episodeId: episode.id,
    dramaId: drama.id,
    mode,
    card,
    planStatus: causality.status,
    shotCount: shots.length,
    targetMs,
    plannedMs,
    keyframeCount,
    blindStatus,
    assemblyId,
    issues,
    blocked: mode === "strict" && issues.some((item) => item.severity === "error"),
  };
}

/** 单集导演检查：默认检查到 assembly；story 只查剧情，video 含 story+video。 */
export function getDirectorReadiness(episodeId: string, through?: DirectorStage): DirectorReadiness {
  const episode = getEpisode(episodeId);
  if (!episode) throw Object.assign(new Error("剧集不存在"), { code: "EPISODE_NOT_FOUND" });
  const drama = getDrama(episode.dramaId);
  if (!drama) throw Object.assign(new Error("项目不存在"), { code: "DRAMA_NOT_FOUND" });
  return buildReadiness(episode, drama, getDirectorMode(drama.id), getSeriesCard(episodeId), through);
}

/** 项目总览：一次读取项目模式与系列卡片，不读写媒体文件、不创建记录或触发任务。 */
export function getSeriesReadiness(dramaId: string): {
  dramaId: string; mode: DirectorMode; episodes: DirectorReadiness[];
} {
  const drama = getDrama(dramaId);
  if (!drama) throw Object.assign(new Error("项目不存在"), { code: "DRAMA_NOT_FOUND" });
  const mode = getDirectorMode(dramaId);
  const episodeById = new Map(listEpisodes(dramaId).map((episode) => [episode.id, episode]));
  const cards = [...listSeriesCards(dramaId)].sort((a, b) => a.ord - b.ord
    || (a.episodeId < b.episodeId ? -1 : a.episodeId > b.episodeId ? 1 : 0));
  const episodes = cards.flatMap((card) => {
    const episode = episodeById.get(card.episodeId);
    return episode ? [buildReadiness(episode, drama, mode, card, "assembly")] : [];
  });
  return { dramaId, mode, episodes };
}

/** 阶段门禁：只有 strict 模式存在 error 才阻断；advisory 永远只提示。 */
export function directorGate(episodeId: string, stage: DirectorStage): {
  blocked: boolean; message: string; issues: DirectorIssue[]; mode: DirectorMode;
} {
  const readiness = getDirectorReadiness(episodeId, stage);
  const issues = readiness.issues;
  const errors = issues.filter((item) => item.severity === "error");
  const blocked = readiness.mode === "strict" && errors.length > 0;
  const stageLabel = STAGE_LABEL[stage];
  let message: string;
  if (blocked) {
    message = `严格模式在${stageLabel}阶段阻断：有 ${errors.length} 个必须先处理的问题。${errors.slice(0, 3).map((item) => item.message).join("；")}`;
  } else if (errors.length > 0) {
    message = `提示模式不阻断：发现 ${errors.length} 个问题，请按需手动处理。${errors.slice(0, 3).map((item) => item.message).join("；")}`;
  } else if (issues.length > 0) {
    message = `${stageLabel}阶段未阻断：有 ${issues.length} 条提示可继续。`;
  } else {
    message = `${stageLabel}阶段通过，未发现问题。`;
  }
  return { blocked, message, issues, mode: readiness.mode };
}
