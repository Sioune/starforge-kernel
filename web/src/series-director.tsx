import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type DirectorIssue,
  type DirectorMode,
  type DirectorReadiness,
  type DirectorReadinessOverview,
  type DirectorStage,
  type EpisodeSummary,
  type SeriesBrief,
  type SeriesCard,
} from "./api.ts";
import { ErrorLine } from "./app-shared.tsx";
import "./series-director.css";

const EMPTY_BRIEF: SeriesBrief = {
  goal: "",
  opening: "",
  turningPoint: "",
  ending: "",
  hook: "",
  carryover: "",
  intentionalBreak: "",
};

const BRIEF_FIELDS: ReadonlyArray<{
  key: keyof SeriesBrief;
  label: string;
  placeholder: string;
  wide?: boolean;
}> = [
  { key: "goal", label: "目标", placeholder: "本集要推进的核心目标、冲突或揭示" },
  { key: "opening", label: "开场", placeholder: "本集开场画面/状态；承接上集或独立起势" },
  { key: "turningPoint", label: "转折", placeholder: "本集关键转折、反转或决定" },
  { key: "ending", label: "结尾", placeholder: "本集结束在什么状态或结果" },
  { key: "hook", label: "留给下集", placeholder: "结尾抛给下一集的悬念、未完成动作或信息差" },
  { key: "carryover", label: "本集承接", placeholder: "明确承接上集留下的哪个人物状态、事实、物件或悬念" },
  {
    key: "intentionalBreak",
    label: "有意跳时空/独立篇说明",
    placeholder: "若有意跳时空、换主角或独立成篇，用一句话说明；无意断点请留空并修正承接",
    wide: true,
  },
];

const HANDOFF_META: Record<SeriesCard["handoff"], {
  label: string;
  mark: string;
  tone: "ok" | "warn" | "err" | "accent";
  explanation: string;
}> = {
  first: {
    label: "全剧开篇",
    mark: "启",
    tone: "ok",
    explanation: "本集是全剧开场，没有上集承接。",
  },
  missing: {
    label: "承接缺失",
    mark: "断",
    tone: "err",
    explanation: "找不到上一集或上一集结尾信息；请补明本集承接，或说明有意跳时空/独立篇。",
  },
  stale: {
    label: "承接待复核",
    mark: "待",
    tone: "warn",
    explanation: "本集剧本、梗概、上一集结尾/悬念或剧集顺序已变化，需复核后保存。",
  },
  linked: {
    label: "承接已对齐",
    mark: "承",
    tone: "ok",
    explanation: "已承接上一集的结尾与悬念。",
  },
  intentional: {
    label: "主动跳转",
    mark: "转",
    tone: "accent",
    explanation: "已标注有意跳时空/独立篇，不按无意断点处理。",
  },
  unplanned: {
    label: "无意断点",
    mark: "断",
    tone: "err",
    explanation: "本集尚未填写导演意图，或尚未说明如何承接上一集。",
  },
};

const STAGE_LABEL: Record<DirectorStage, string> = {
  story: "故事与承接",
  video: "分镜与视频",
  assembly: "总装与母版",
};
const STAGE_ORDER: DirectorStage[] = ["story", "video", "assembly"];

type EpisodeFilter = "all" | "attention" | "handoff" | "review";
type DraftEntry = {
  brief: SeriesBrief;
  baseRevision: number;
  dirty: boolean;
  saving: boolean;
  error: string;
  note: string;
  conflict: boolean;
};

function normalizeBrief(input: Partial<SeriesBrief> | undefined | null): SeriesBrief {
  return {
    goal: typeof input?.goal === "string" ? input.goal : "",
    opening: typeof input?.opening === "string" ? input.opening : "",
    turningPoint: typeof input?.turningPoint === "string" ? input.turningPoint : "",
    ending: typeof input?.ending === "string" ? input.ending : "",
    hook: typeof input?.hook === "string" ? input.hook : "",
    carryover: typeof input?.carryover === "string" ? input.carryover : "",
    intentionalBreak: typeof input?.intentionalBreak === "string" ? input.intentionalBreak : "",
  };
}

function cloneBrief(brief: SeriesBrief): SeriesBrief {
  return { ...brief };
}

function briefFingerprint(brief: SeriesBrief): string {
  return JSON.stringify(normalizeBrief(brief));
}

function normalizeReadiness(readiness: DirectorReadiness): DirectorReadiness {
  const card = readiness.card;
  return {
    ...readiness,
    card: {
      ...card,
      brief: normalizeBrief(card?.brief),
      previousCode: card?.previousCode ?? "",
      previousEnding: typeof card?.previousEnding === "string" ? card.previousEnding : "",
      previousHook: typeof card?.previousHook === "string" ? card.previousHook : "",
      handoffMessage: typeof card?.handoffMessage === "string" ? card.handoffMessage : "",
    },
    issues: Array.isArray(readiness.issues) ? readiness.issues : [],
  };
}

function planStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    missing: "未建立",
    pending: "待确认",
    confirmed: "已确认",
    stale: "已过期待复核",
  };
  return labels[status] ?? "未记录";
}

function planStatusHelp(status: string): string {
  const labels: Record<string, string> = {
    missing: "尚未建立因果计划",
    pending: "待人工核对确认",
    confirmed: "已确认，可用于核对",
    stale: "剧本或分镜已变化，待复核",
  };
  return labels[status] ?? "尚无记录";
}

function blindStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    none: "未创建",
    missing: "未创建",
    draft: "草稿",
    "awaiting-retelling": "待复述",
    retelling: "复述中",
    compared: "已比对",
    stale: "已过期待复核",
  };
  return labels[status] ?? "未记录";
}

function blindStatusHelp(status: string): string {
  const labels: Record<string, string> = {
    none: "尚未创建盲审",
    missing: "尚未创建盲审",
    draft: "草稿阶段",
    "awaiting-retelling": "等待人工复述",
    retelling: "正在复述",
    compared: "已完成复述与比对",
    stale: "材料已变化，待复核",
  };
  return labels[status] ?? "尚无记录";
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 秒";
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
}

function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0 秒";
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)} 秒`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
}

function episodeTitle(card: Pick<SeriesCard, "title">): string {
  return typeof card.title === "string" && card.title.trim() ? card.title : "未命名剧集";
}

/** 后端提示偶尔带有字段英文标识；展示时统一换成中文，保留原因原文。 */
function readableMessage(value: string | undefined | null): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/\bcarryover\b/gu, "本集承接")
    .replace(/\bintentionalBreak\b/gu, "有意跳时空/独立篇说明")
    .replace(/\bopening\b/gu, "开场")
    .replace(/\bstrict\b/giu, "严格模式")
    .replace(/\badvisory\b/giu, "提示模式")
    .replace(/仅提示不阻断/gu, "仅提示")
    .replace(/不阻断/gu, "仅提示")
    .replace(/阻断/gu, "暂停")
    .replace(/\berror\b/giu, "严重问题")
    .replace(/\bwarning\b/giu, "提醒");
}

function handoffMessage(card: SeriesCard, meta: { explanation: string }): string {
  return readableMessage(card.handoffMessage).trim() || meta.explanation;
}

function hasHandoffIssue(readiness: DirectorReadiness): boolean {
  return readiness.card.handoff === "missing"
    || readiness.card.handoff === "stale";
}

function needsReview(readiness: DirectorReadiness): boolean {
  const statuses = [readiness.planStatus, readiness.blindStatus].map((value) => String(value ?? "").toLowerCase());
  return readiness.card.stale
    || readiness.card.handoff === "stale"
    || statuses.some((value) => value.includes("stale") || value.includes("复核"));
}

function needsAttention(readiness: DirectorReadiness): boolean {
  return readiness.blocked
    || readiness.issues.some((item) => item.severity === "error")
    || needsReview(readiness);
}

function matchesFilter(readiness: DirectorReadiness, filter: EpisodeFilter): boolean {
  if (filter === "attention") return needsAttention(readiness);
  if (filter === "handoff") return hasHandoffIssue(readiness);
  if (filter === "review") return needsReview(readiness);
  return true;
}

function isConflictError(cause: unknown): boolean {
  const error = cause as { code?: unknown; message?: unknown } | null;
  const code = typeof error?.code === "string" ? error.code : "";
  const message = typeof error?.message === "string" ? error.message : String(cause ?? "");
  return /CONFLICT|REVISION|STALE|409/iu.test(code)
    || /冲突|修订|版本已变化|已被修改|expectedRevision/iu.test(message);
}

function useSeriesOverview(dramaId: string, refreshKey: string) {
  const [data, setData] = useState<DirectorReadinessOverview | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const requestRef = useRef(0);
  const dramaRef = useRef(dramaId);
  const loadedDramaRef = useRef(dramaId);
  dramaRef.current = dramaId;

  const load = useCallback(async () => {
    const requestId = ++requestRef.current;
    const targetDrama = dramaId;
    setLoading(true);
    try {
      const response = await api.directorReadiness(targetDrama);
      if (requestId !== requestRef.current || dramaRef.current !== targetDrama) return null;
      const overview = response.overview;
      const normalized: DirectorReadinessOverview = {
        dramaId: overview?.dramaId ?? targetDrama,
        mode: overview?.mode === "strict" ? "strict" : "advisory",
        episodes: Array.isArray(overview?.episodes) ? overview.episodes.map(normalizeReadiness) : [],
      };
      setData(normalized);
      setError("");
      return normalized;
    } catch (cause) {
      if (requestId === requestRef.current && dramaRef.current === targetDrama) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
      return null;
    } finally {
      if (requestId === requestRef.current && dramaRef.current === targetDrama) setLoading(false);
    }
  }, [dramaId]);

  useEffect(() => {
    const dramaChanged = loadedDramaRef.current !== dramaId;
    loadedDramaRef.current = dramaId;
    if (dramaChanged) {
      setData(null);
      setError("");
    }
    void load();
    return () => { requestRef.current += 1; };
  }, [dramaId, refreshKey, load]);

  return { data, error, loading, reload: load };
}

export function SeriesDirectorPanel({ dramaId, episodes }: {
  dramaId: string;
  episodes?: EpisodeSummary[];
}) {
  const episodesSignature = useMemo(
    () => (episodes ?? []).map((episode) => `${episode.id}:${episode.ord}:${episode.updatedAt}:${episode.title}`).join("|"),
    [episodes],
  );
  const { data: overview, error: loadError, loading, reload } = useSeriesOverview(dramaId, episodesSignature);
  const [selectedId, setSelectedId] = useState("");
  const [filter, setFilter] = useState<EpisodeFilter>("all");
  const [stageFilter, setStageFilter] = useState<"all" | DirectorStage>("all");
  const [drafts, setDrafts] = useState<Record<string, DraftEntry>>({});
  const [modeBusy, setModeBusy] = useState(false);
  const [modeError, setModeError] = useState("");
  const [modeNote, setModeNote] = useState("");
  const mountedRef = useRef(true);
  const dramaIdRef = useRef(dramaId);
  const draftsDramaRef = useRef(dramaId);
  dramaIdRef.current = dramaId;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (draftsDramaRef.current === dramaId) return;
    draftsDramaRef.current = dramaId;
    setDrafts({});
    setSelectedId("");
    setFilter("all");
    setStageFilter("all");
    setModeError("");
    setModeNote("");
  }, [dramaId]);

  useEffect(() => {
    const onEpisodeListChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ dramaId?: string } | undefined>).detail;
      if (!detail?.dramaId || detail.dramaId === dramaId) void reload();
    };
    const onAssemblyChanged = () => { void reload(); };
    window.addEventListener("starforge:episode-list-changed", onEpisodeListChanged);
    window.addEventListener("starforge:assembly-status-changed", onAssemblyChanged);
    return () => {
      window.removeEventListener("starforge:episode-list-changed", onEpisodeListChanged);
      window.removeEventListener("starforge:assembly-status-changed", onAssemblyChanged);
    };
  }, [dramaId, reload]);

  const ordered = useMemo(() => {
    return [...(overview?.episodes ?? [])].sort((left, right) =>
      (left.card.ord ?? 0) - (right.card.ord ?? 0)
      || String(left.card.code ?? "").localeCompare(String(right.card.code ?? ""), "zh-CN"));
  }, [overview]);
  const orderedIndexById = useMemo(
    () => new Map(ordered.map((readiness, index) => [readiness.episodeId, index])),
    [ordered],
  );
  const mode: DirectorMode = overview?.mode === "strict" ? "strict" : "advisory";

  useEffect(() => {
    if (!overview) return;
    setDrafts((previous) => {
      let changed = false;
      const next = { ...previous };
      for (const readiness of ordered) {
        const episodeId = readiness.card.episodeId;
        const entry = previous[episodeId];
        // 未保存草稿和保存中的内容只能由主创自己处理，服务端刷新不得覆盖。
        if (!entry || entry.dirty || entry.saving) continue;
        const serverBrief = normalizeBrief(readiness.card.brief);
        if (entry.baseRevision !== readiness.card.revision
          || briefFingerprint(entry.brief) !== briefFingerprint(serverBrief)) {
          next[episodeId] = {
            ...entry,
            brief: serverBrief,
            baseRevision: readiness.card.revision,
            conflict: false,
          };
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [overview, ordered]);

  useEffect(() => {
    if (!overview) return;
    if (ordered.length === 0) {
      if (selectedId) setSelectedId("");
      return;
    }
    if (!ordered.some((readiness) => readiness.episodeId === selectedId)) {
      setSelectedId(ordered[0].episodeId);
    }
  }, [overview, ordered, selectedId]);

  const attentionCount = ordered.filter(needsAttention).length;
  const handoffCount = ordered.filter(hasHandoffIssue).length;
  const reviewCount = ordered.filter(needsReview).length;
  const blockedCount = ordered.filter((readiness) => readiness.blocked).length;
  const filtered = ordered.filter((readiness) => matchesFilter(readiness, filter));
  const selected = ordered.find((readiness) => readiness.episodeId === selectedId) ?? ordered[0] ?? null;
  const selectedEpisodeId = selected?.episodeId ?? "";
  const selectedIndex = selectedEpisodeId
    ? ordered.findIndex((readiness) => readiness.episodeId === selectedEpisodeId)
    : -1;
  const nextReadiness = selectedIndex >= 0 && selectedIndex < ordered.length - 1 ? ordered[selectedIndex + 1] : null;
  const selectedCard = selected?.card ?? null;
  const draftEntry = selectedCard ? drafts[selectedCard.episodeId] : undefined;
  const currentBrief = draftEntry?.brief ?? (selectedCard ? normalizeBrief(selectedCard.brief) : EMPTY_BRIEF);
  const draftDirty = draftEntry?.dirty ?? false;
  const draftSaving = draftEntry?.saving ?? false;
  const baseRevision = draftEntry?.baseRevision ?? selectedCard?.revision ?? 0;
  const revisionConflict = Boolean(
    draftEntry && draftEntry.dirty && selectedCard && draftEntry.baseRevision !== selectedCard.revision,
  );
  const conflictLocked = revisionConflict || Boolean(draftEntry?.conflict);
  const selectedStale = Boolean(selectedCard && (selectedCard.stale || selectedCard.handoff === "stale"));
  const selectedTargetMs = selected?.targetMs ?? 0;
  const selectedPlannedMs = selected?.plannedMs ?? 0;
  const durationPercent = selectedTargetMs > 0
    ? Math.min(100, Math.max(0, Math.round((selectedPlannedMs / selectedTargetMs) * 100)))
    : 0;
  const selectedIssues = selected?.issues ?? [];
  const issueErrorCount = selectedIssues.filter((issue) => issue.severity === "error").length;
  const visibleIssues = selectedIssues.filter((issue) =>
    stageFilter === "all" || issue.stage === stageFilter);

  const changeFilter = (next: EpisodeFilter) => {
    setFilter(next);
    const matching = ordered.filter((readiness) => matchesFilter(readiness, next));
    if (matching.length > 0 && !matching.some((readiness) => readiness.episodeId === selectedId)) {
      setSelectedId(matching[0].episodeId);
    }
  };

  const updateBriefField = (field: keyof SeriesBrief, value: string) => {
    if (!selectedCard) return;
    const episodeId = selectedCard.episodeId;
    const serverCard = selectedCard;
    setDrafts((previous) => {
      const existing = previous[episodeId];
      const base = existing ?? {
        brief: normalizeBrief(serverCard.brief),
        baseRevision: serverCard.revision,
        dirty: false,
        saving: false,
        error: "",
        note: "",
        conflict: false,
      };
      return {
        ...previous,
        [episodeId]: {
          ...base,
          brief: { ...base.brief, [field]: value },
          dirty: true,
          error: "",
          note: "",
          conflict: base.conflict,
        },
      };
    });
  };

  const discardDraft = (episodeId: string) => {
    setDrafts((previous) => {
      const entry = previous[episodeId];
      if (!entry || entry.saving) return previous;
      const next = { ...previous };
      delete next[episodeId];
      return next;
    });
  };

  const adoptLatestRevision = () => {
    if (!selectedCard) return;
    const episodeId = selectedCard.episodeId;
    const latestRevision = selectedCard.revision;
    setDrafts((previous) => {
      const entry = previous[episodeId];
      if (!entry || entry.saving) return previous;
      return {
        ...previous,
        [episodeId]: { ...entry, baseRevision: latestRevision, conflict: false, error: "" },
      };
    });
  };

  const saveBrief = async (options: { preserveIntent?: boolean } = {}) => {
    if (!selectedCard || draftSaving) return;
    const preserveIntent = Boolean(options.preserveIntent);
    const currentEntry = drafts[selectedCard.episodeId];
    if (!preserveIntent && (!currentEntry || !currentEntry.dirty)) return;
    if (currentEntry && (currentEntry.saving || (currentEntry.dirty && currentEntry.baseRevision !== selectedCard.revision))) {
      return;
    }
    const episodeId = selectedCard.episodeId;
    const startedDramaId = dramaIdRef.current;
    const submittedBrief = cloneBrief(currentEntry?.brief ?? normalizeBrief(selectedCard.brief));
    const submittedRevision = currentEntry?.baseRevision ?? selectedCard.revision;
    const submittedFingerprint = briefFingerprint(submittedBrief);
    setDrafts((previous) => {
      const entry = previous[episodeId];
      if (!entry) {
        if (!preserveIntent) return previous;
        return {
          ...previous,
          [episodeId]: {
            brief: submittedBrief,
            baseRevision: submittedRevision,
            dirty: false,
            saving: true,
            error: "",
            note: "",
            conflict: false,
          },
        };
      }
      return {
        ...previous,
        [episodeId]: { ...entry, saving: true, error: "", note: "", conflict: false },
      };
    });
    try {
      const response = await api.saveSeriesBrief(episodeId, submittedBrief, submittedRevision);
      if (!mountedRef.current || dramaIdRef.current !== startedDramaId) return;
      const savedCard = response.card;
      setDrafts((previous) => {
        const entry = previous[episodeId];
        if (!entry) return previous;
        const changedDuringSave = briefFingerprint(entry.brief) !== submittedFingerprint;
        if (changedDuringSave) {
          return {
            ...previous,
            [episodeId]: {
              ...entry,
              saving: false,
              dirty: true,
              baseRevision: savedCard?.revision ?? submittedRevision + 1,
              note: preserveIntent
                ? "已复核并保存提交时的内容；保存期间的新修改已保留，请再次保存。"
                : "已保存提交时的版本；保存期间的新修改已保留，请再次保存。",
              error: "",
              conflict: false,
            },
          };
        }
        return {
          ...previous,
          [episodeId]: {
            brief: normalizeBrief(savedCard?.brief ?? submittedBrief),
            baseRevision: savedCard?.revision ?? submittedRevision + 1,
            dirty: false,
            saving: false,
            error: "",
            note: preserveIntent ? "已复核并保存本集导演意图。" : "已保存本集导演意图。",
            conflict: false,
          },
        };
      });
      const refreshed = await reload();
      if (!mountedRef.current || dramaIdRef.current !== startedDramaId) return;
      const nextEpisode = refreshed?.episodes.find((readiness) => readiness.card.previousEpisodeId === episodeId);
      setDrafts((previous) => {
        const entry = previous[episodeId];
        if (!entry || entry.dirty || entry.saving) return previous;
        const savedNote = preserveIntent ? "已复核并保存本集导演意图" : "已保存本集导演意图";
        return {
          ...previous,
          [episodeId]: {
            ...entry,
            note: nextEpisode
              ? `${savedNote}，并已刷新下集 ${nextEpisode.card.code} 的承接状态。`
              : `${savedNote}。`,
          },
        };
      });
    } catch (cause) {
      if (!mountedRef.current || dramaIdRef.current !== startedDramaId) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      const conflictError = isConflictError(cause);
      setDrafts((previous) => {
        const entry = previous[episodeId];
        if (!entry) return previous;
        return {
          ...previous,
          [episodeId]: {
            ...entry,
            saving: false,
            error: message,
            conflict: conflictError,
          },
        };
      });
      if (conflictError) void reload();
    }
  };

  const changeMode = async (nextMode: DirectorMode) => {
    if (modeBusy || nextMode === mode) return;
    const startedDramaId = dramaIdRef.current;
    setModeBusy(true);
    setModeError("");
    setModeNote("");
    try {
      const response = await api.setDirectorMode(startedDramaId, nextMode);
      if (!mountedRef.current || dramaIdRef.current !== startedDramaId) return;
      setModeNote(response.mode === "strict"
        ? "已切换为严格模式：存在严重问题的剧集会暂停自动视频与总装 / 母版环节。"
        : "已切换为提示模式：问题只提示，不暂停自动视频与总装 / 母版。");
      await reload();
    } catch (cause) {
      if (!mountedRef.current || dramaIdRef.current !== startedDramaId) return;
      setModeError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mountedRef.current) setModeBusy(false);
    }
  };

  const refresh = () => {
    setModeError("");
    void reload();
  };

  const handoffMeta = selectedCard ? (HANDOFF_META[selectedCard.handoff] ?? HANDOFF_META.unplanned) : null;
  const nextHandoffMeta = nextReadiness
    ? (HANDOFF_META[nextReadiness.card.handoff] ?? HANDOFF_META.unplanned)
    : null;
  const selectedHandoffText = selectedCard && handoffMeta
    ? handoffMessage(selectedCard, handoffMeta)
    : "";
  const nextHandoffText = nextReadiness && nextHandoffMeta
    ? handoffMessage(nextReadiness.card, nextHandoffMeta)
    : "";

  return (
    <section className="card series-director-panel" aria-label="全剧导演台" data-drama-id={dramaId}>
      <div className="series-director-head">
        <div className="series-director-title">
          <span className="series-director-kicker">全剧统筹</span>
          <h2>全剧导演台</h2>
          <p className="hint">
            跨集意图、承接关系与分镜、视频、总装就绪检查；覆盖本剧全部剧集。本页只检查与保存，不自动生成。
          </p>
        </div>
        <div className="series-director-head-side">
          <button type="button" className="ghost" onClick={refresh} disabled={loading}>
            {loading ? "刷新中…" : "刷新检查"}
          </button>
          <div className="series-director-mode" role="group" aria-label="导演模式">
            <button
              type="button"
              className={mode === "advisory" ? "active" : ""}
              aria-pressed={mode === "advisory"}
              disabled={modeBusy || loading}
              onClick={() => void changeMode("advisory")}
            >
              提示模式
            </button>
            <button
              type="button"
              className={mode === "strict" ? "active" : ""}
              aria-pressed={mode === "strict"}
              disabled={modeBusy || loading}
              onClick={() => void changeMode("strict")}
            >
              严格模式
            </button>
          </div>
        </div>
      </div>

      <p className={`series-director-mode-effect is-${mode}`}>
        <span className={`series-director-pill is-${mode === "strict" ? "warn" : "ok"}`}>
          {mode === "strict" ? "严格模式" : "提示模式"}
        </span>
        <span>
          {mode === "strict"
            ? "仅当某集存在严重问题时，才暂停该集自动视频生成与总装 / 母版环节；提醒仍只提示。"
            : "所有问题只提示，不暂停自动视频生成与总装 / 母版环节；切为严格模式后，严重问题才会暂停。"}
        </span>
        <span className="series-director-mode-impact">影响环节：自动视频生成、总装 / 母版</span>
      </p>
      {(modeNote || modeBusy) && <p className="hint series-director-note" role="status">{modeBusy ? "正在切换导演模式…" : modeNote}</p>}
      <ErrorLine text={modeError} />
      <ErrorLine text={loadError} />

      {!overview && loading && <p className="hint">正在读取全剧导演台…</p>}
      {!overview && !loading && !loadError && <div className="empty">暂无全剧导演台数据。</div>}

      {overview && ordered.length === 0 && (
        <div className="empty series-director-empty">
          <strong>这部剧还没有剧集</strong>
          <span>新建或导入剧集后，全剧导演台会自动刷新；当前为{mode === "strict" ? "严格模式" : "提示模式"}，不会触发生成。</span>
        </div>
      )}

      {overview && ordered.length > 0 && (
        <>
          <div className="series-director-stats" aria-label="全剧导演台概览">
            <div>
              <span>全剧集数</span>
              <strong>{ordered.length}</strong>
              <small>集</small>
            </div>
            <div className={attentionCount > 0 ? "is-warn" : ""}>
              <span>需处理集数</span>
              <strong>{attentionCount}</strong>
              <small>集</small>
            </div>
            <div className={reviewCount > 0 ? "is-warn" : ""}>
              <span>待复核</span>
              <strong>{reviewCount}</strong>
              <small>集</small>
            </div>
            <div className={blockedCount > 0 ? "is-err" : ""}>
              <span>严格模式暂停</span>
              <strong>{blockedCount}</strong>
              <small>集</small>
            </div>
          </div>

          <div className="series-director-filters" role="group" aria-label="筛选剧集">
            {([
              ["all", `全部 ${ordered.length}`],
              ["attention", `需处理 ${attentionCount}`],
              ["handoff", `承接断点 ${handoffCount}`],
              ["review", `待复核 ${reviewCount}`],
            ] as Array<[EpisodeFilter, string]>).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={filter === key ? "active" : ""}
                aria-pressed={filter === key}
                onClick={() => changeFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          {filtered.length === 0 ? (
            <div className="series-director-filter-empty">
              <span>当前筛选没有匹配的剧集。</span>
              <button type="button" className="ghost" onClick={() => changeFilter("all")}>查看全部</button>
            </div>
          ) : (
            <div className="series-director-chain" role="list" aria-label="按剧集顺序的承接连线">
              {filtered.map((readiness, index) => {
                const card = readiness.card;
                const meta = HANDOFF_META[card.handoff] ?? HANDOFF_META.unplanned;
                const warnings = readiness.issues.filter((issue) => issue.severity === "warning").length;
                const errors = readiness.issues.filter((issue) => issue.severity === "error").length;
                const isSelected = readyIsSelected(readiness, selected);
                const statusTone = readiness.blocked ? "err" : needsAttention(readiness) ? "warn" : "ok";
                const orderedIndex = orderedIndexById.get(readiness.episodeId) ?? -1;
                const previousDisplayed = index > 0 ? filtered[index - 1] : null;
                const previousOrderedIndex = previousDisplayed
                  ? (orderedIndexById.get(previousDisplayed.episodeId) ?? -1)
                  : -1;
                const adjacent = Boolean(
                  previousDisplayed
                  && orderedIndex === previousOrderedIndex + 1
                  && card.previousEpisodeId === previousDisplayed.episodeId,
                );
                const gapCount = previousDisplayed && !adjacent
                  ? Math.max(0, orderedIndex - previousOrderedIndex - 1)
                  : 0;
                return (
                  <div className="series-director-chain-item" role="listitem" key={readiness.episodeId}>
                    {index > 0 && (adjacent ? (
                      <span
                        className={`series-director-connector is-${meta.tone}`}
                        title={handoffMessage(card, meta)}
                      >
                        <i aria-hidden="true">{meta.mark}</i>
                        <b>{meta.label}</b>
                      </span>
                    ) : (
                      <span
                        className="series-director-connector is-gap"
                        title="筛选后两集在实际剧集顺序中并不相邻，未绘制真实承接关系。"
                      >
                        <i aria-hidden="true">⋯</i>
                        <b>{gapCount > 0 ? `中间省略 ${gapCount} 集` : "非相邻剧集"}</b>
                      </span>
                    ))}
                    <button
                      type="button"
                      className={`series-director-node${isSelected ? " selected" : ""}`}
                      aria-pressed={isSelected}
                      onClick={() => setSelectedId(readiness.episodeId)}
                    >
                      <span className="series-director-node-head">
                        <span className="series-director-node-code">{card.code}</span>
                        <span className={`series-director-status-dot is-${statusTone}`} aria-hidden="true" />
                      </span>
                      <strong className="series-director-node-title">{episodeTitle(card)}</strong>
                      <span className="series-director-node-meta">
                        {readiness.shotCount > 0
                          ? `${readiness.shotCount} 镜 · 关键帧 ${readiness.keyframeCount}`
                          : "尚无分镜"}
                      </span>
                      <span className="series-director-node-tags">
                        <span className={`series-director-pill is-${meta.tone}`}>
                          <span aria-hidden="true">{meta.mark}</span>{meta.label}
                        </span>
                        {card.stale && card.handoff !== "stale" && (
                          <span className="series-director-pill is-warn">待复核</span>
                        )}
                        {readiness.blocked && <span className="series-director-pill is-err">严格模式暂停</span>}
                        {!readiness.blocked && errors > 0 && (
                          <span className="series-director-pill is-warn">{errors} 项待处理</span>
                        )}
                        {warnings > 0 && <span className="series-director-pill is-warn">{warnings} 条提醒</span>}
                        {!readiness.blocked && errors === 0 && !needsReview(readiness) && !hasHandoffIssue(readiness) && (
                          warnings > 0
                            ? <span className="series-director-pill is-ok">无阻断</span>
                            : <span className="series-director-pill is-ok">就绪</span>
                        )}
                      </span>
                      {card.brief.hook && (
                        <span className="series-director-node-hook" title={card.brief.hook}>留给下集：{card.brief.hook}</span>
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {selected && selectedCard && handoffMeta && (
            <div className="series-director-detail">
              <div className="series-director-detail-head">
                <div>
                  <span className="series-director-kicker">单集导演意图</span>
                  <div className="series-director-detail-title">
                    <span className="series-director-node-code">{selectedCard.code}</span>
                    <h3>{episodeTitle(selectedCard)}</h3>
                    <span className="series-director-muted">
                      {selectedCard.revision > 0 ? `第 ${selectedCard.revision} 版` : "尚未保存"}
                    </span>
                    {selectedStale && <span className="series-director-pill is-warn">待复核</span>}
                    {!selected.blocked && selectedIssues.length === 0 && <span className="series-director-pill is-ok">检查通过</span>}
                  </div>
                </div>
                <div className="series-director-detail-actions">
                  <a className="series-director-action-link" href={`#/episode/${selected.episodeId}`}>去单集</a>
                  {selected.assemblyId
                    ? <a className="series-director-action-link" href={`#/assembly/${selected.assemblyId}`}>去总装</a>
                    : <span className="series-director-disabled-link">暂无总装</span>}
                </div>
              </div>

              {selected.blocked && (
                <div className="series-director-blocked" role="alert">
                  严格模式已暂停：本集存在严重问题，自动视频生成与总装 / 母版环节已暂停。修复下列问题或切回提示模式后再继续。
                </div>
              )}
              {selectedStale && (
                <div className="series-director-stale" role="status">
                  <strong>本集导演意图待复核：</strong>
                  <span>{selectedHandoffText}</span>
                  <span>核对后保存即可更新版本；文字无需改动时，点击“已复核，保留原意图”。</span>
                </div>
              )}

              <div className="series-director-readiness-grid">
                <div className="series-director-duration-card">
                  <span>实际分镜时长 / 项目目标</span>
                  <div className="series-director-duration-line">
                    <strong>{formatDuration(selectedPlannedMs)}</strong>
                    <small>/ 目标 {selectedTargetMs > 0 ? formatDuration(selectedTargetMs) : "未设置"}</small>
                  </div>
                  <div className="series-director-duration-bar" aria-hidden="true">
                    <span style={{ width: `${durationPercent}%` }} />
                  </div>
                  <small>
                    {selected.shotCount > 0 ? (
                      <>
                        {selected.shotCount} 个分镜
                        {selectedTargetMs > 0 && ` · ${selectedPlannedMs > selectedTargetMs ? "超出" : "剩余"} ${formatDuration(Math.abs(selectedPlannedMs - selectedTargetMs))}`}
                        {` · 关键帧 ${selected.keyframeCount} 张`}
                      </>
                    ) : "尚无分镜"}
                  </small>
                </div>
                <div>
                  <span>因果计划</span>
                  <strong className={`is-status-${selected.planStatus || "unknown"}`}>{planStatusLabel(selected.planStatus)}</strong>
                  <small>{planStatusHelp(selected.planStatus)}</small>
                </div>
                <div>
                  <span>盲审状态</span>
                  <strong className={`is-status-${selected.blindStatus || "unknown"}`}>{blindStatusLabel(selected.blindStatus)}</strong>
                  <small>{blindStatusHelp(selected.blindStatus)}</small>
                </div>
                <div>
                  <span>关键帧 / 待处理</span>
                  <strong>{selected.keyframeCount} <small>张</small></strong>
                  <small>
                    {issueErrorCount > 0 ? `${issueErrorCount} 项待处理` : "暂无待处理问题"}
                  </small>
                </div>
              </div>

              <div className="series-director-continuity-grid">
                <article className="series-director-continuity-card">
                  <span className="series-director-card-kicker">上集留下什么</span>
                  {selectedCard.previousEpisodeId ? (
                    <>
                      <div className="series-director-continuity-source">
                        <span className="series-director-node-code">{selectedCard.previousCode || "上一集"}</span>
                        <span className={`series-director-pill is-${handoffMeta.tone}`}>
                          <span aria-hidden="true">{handoffMeta.mark}</span>{handoffMeta.label}
                        </span>
                      </div>
                      {selectedCard.previousEnding.trim() && (
                        <p><b>上集结尾：</b>{selectedCard.previousEnding}</p>
                      )}
                      {selectedCard.previousHook.trim() && (
                        <p><b>上集悬念：</b>{selectedCard.previousHook}</p>
                      )}
                      {!selectedCard.previousEnding.trim() && !selectedCard.previousHook.trim() && (
                        <p className="series-director-muted">上一集暂未填写结尾与悬念。</p>
                      )}
                    </>
                  ) : (
                    <p className="series-director-muted">全剧开篇，没有上集承接。</p>
                  )}
                </article>

                <article className="series-director-continuity-card">
                  <span className="series-director-card-kicker">本集如何接</span>
                  {currentBrief.opening.trim() && (
                    <p><b>开场：</b>{currentBrief.opening}</p>
                  )}
                  {currentBrief.carryover.trim() && (
                    <p><b>本集承接：</b>{currentBrief.carryover}</p>
                  )}
                  {currentBrief.intentionalBreak.trim() && (
                    <p><b>有意跳时空/独立篇：</b>{currentBrief.intentionalBreak}</p>
                  )}
                  {!currentBrief.opening.trim() && !currentBrief.carryover.trim() && !currentBrief.intentionalBreak.trim() && (
                    <p className="series-director-muted">尚未填写开场、承接或独立篇说明。</p>
                  )}
                  <div className={`series-director-handoff is-${handoffMeta.tone}`}>
                    <span className={`series-director-pill is-${handoffMeta.tone}`}>
                      <span aria-hidden="true">{handoffMeta.mark}</span>{handoffMeta.label}
                    </span>
                    <span>{selectedHandoffText}</span>
                  </div>
                </article>

                <article className="series-director-continuity-card">
                  <span className="series-director-card-kicker">结尾给下集什么</span>
                  {currentBrief.ending.trim() && (
                    <p><b>本集结尾：</b>{currentBrief.ending}</p>
                  )}
                  {currentBrief.hook.trim() && (
                    <p><b>留给下集：</b>{currentBrief.hook}</p>
                  )}
                  {!currentBrief.ending.trim() && !currentBrief.hook.trim() && (
                    <p className="series-director-muted">尚未填写本集结尾与留给下集的信息。</p>
                  )}
                  {nextReadiness ? (
                    <div className="series-director-next-handoff">
                      <div className="series-director-continuity-source">
                        <span className="series-director-node-code">{nextReadiness.card.code}</span>
                        <span className={`series-director-pill is-${nextHandoffMeta?.tone ?? "warn"}`}>
                          {nextHandoffMeta && <span aria-hidden="true">{nextHandoffMeta.mark}</span>}
                          {nextHandoffMeta?.label ?? "待检查"}
                        </span>
                      </div>
                      <p>{nextHandoffText || "下集承接状态待检查。"}</p>
                    </div>
                  ) : (
                    <p className="series-director-muted">当前是最后一集。</p>
                  )}
                </article>
              </div>

              <div className="series-director-issues">
                <div className="series-director-section-head">
                  <div>
                    <h3>阶段问题与修复</h3>
                    <span className="hint">按故事、分镜与视频、总装与母版列出待处理项与修复动作。</span>
                  </div>
                  <div className="series-director-stage-filter" role="group" aria-label="按阶段筛选问题">
                    <button
                      type="button"
                      className={stageFilter === "all" ? "active" : ""}
                      aria-pressed={stageFilter === "all"}
                      onClick={() => setStageFilter("all")}
                    >
                      全部阶段 {selectedIssues.length}
                      </button>
                    {STAGE_ORDER.map((stage) => {
                      const count = selectedIssues.filter((issue) => issue.stage === stage).length;
                      return (
                        <button
                          key={stage}
                          type="button"
                          className={stageFilter === stage ? "active" : ""}
                          aria-pressed={stageFilter === stage}
                          onClick={() => setStageFilter(stage)}
                        >
                          {STAGE_LABEL[stage]} {count}
                        </button>
                      );
                    })}
                  </div>
                </div>
                {visibleIssues.length === 0 ? (
                  <p className="hint series-director-issues-empty">
                    {stageFilter === "all"
                      ? "当前没有发现需要处理的问题。"
                      : `${STAGE_LABEL[stageFilter]}阶段没有问题。`}
                  </p>
                ) : (
                  <div className="series-director-issue-list">
                    {visibleIssues.map((issue, index) => (
                      <DirectorIssueRow key={`${issue.stage}-${issue.code}-${index}`} issue={issue} mode={mode} />
                    ))}
                  </div>
                )}
              </div>

              <div className="series-director-editor">
                <div className="series-director-section-head">
                  <div>
                    <h3>导演意图</h3>
                    <span className="hint">
                      {baseRevision > 0 ? `当前基于第 ${baseRevision} 版` : "尚未保存"}
                      {draftEntry?.baseRevision === selectedCard.revision ? "" : `（服务端已是第 ${selectedCard.revision} 版）`}
                      {" "}· 保存只更新本集，不触发生成。
                    </span>
                  </div>
                  <span className={`series-director-pill is-${draftDirty ? "warn" : "ok"}`}>
                    {draftDirty ? "有未保存修改" : "已与存档一致"}
                  </span>
                </div>

                {conflictLocked && (
                  <div className="series-director-conflict" role="alert">
                    <strong>检测到版本冲突，草稿已保留：</strong>
                    <span>
                      当前草稿基于第 {baseRevision} 版，服务端已是第 {selectedCard.revision} 版。请核对后选择以最新版本继续编辑，或放弃草稿并载入最新版本。
                    </span>
                    <div className="series-director-conflict-actions">
                      <button type="button" className="ghost" disabled={draftSaving} onClick={adoptLatestRevision}>
                        以最新版本继续编辑
                      </button>
                      <button type="button" className="ghost danger" disabled={draftSaving} onClick={() => discardDraft(selectedEpisodeId)}>
                        放弃草稿并载入最新版本
                      </button>
                    </div>
                  </div>
                )}

                <div className="series-director-form">
                  {BRIEF_FIELDS.map((field) => (
                    <label
                      key={field.key}
                      className={field.wide ? "series-director-field is-wide" : "series-director-field"}
                    >
                      <span>{field.label}</span>
                      <textarea
                        aria-label={field.label}
                        data-brief-field={field.key}
                        rows={2}
                        maxLength={1000}
                        value={currentBrief[field.key]}
                        placeholder={field.placeholder}
                        disabled={draftSaving}
                        onChange={(event) => updateBriefField(field.key, event.target.value.slice(0, 1000))}
                      />
                    </label>
                  ))}
                </div>

                <div className="series-director-editor-actions">
                  <button
                    type="button"
                    className={!draftDirty && selectedStale ? "ghost" : "primary"}
                    disabled={!draftDirty || draftSaving || conflictLocked}
                    onClick={() => void saveBrief()}
                  >
                    {draftSaving ? "保存中…" : "保存本集导演意图"}
                  </button>
                  {selectedStale && (
                    <button
                      type="button"
                      className={draftDirty ? "ghost" : "primary"}
                      disabled={draftSaving || conflictLocked}
                      onClick={() => void saveBrief({ preserveIntent: true })}
                    >
                      {draftSaving ? "保存中…" : "已复核，保留原意图"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="ghost"
                    disabled={draftSaving || !draftDirty}
                    onClick={() => discardDraft(selectedEpisodeId)}
                  >
                    撤销未保存修改
                  </button>
                  <span className="hint">保存后刷新整剧承接关系，并更新下一集的待复核状态。</span>
                </div>
                <ErrorLine text={draftEntry?.error ?? ""} />
                {draftEntry?.note && <p className="hint series-director-note" role="status">{draftEntry.note}</p>}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function readyIsSelected(readiness: DirectorReadiness, selected: DirectorReadiness | null): boolean {
  return Boolean(selected && selected.episodeId === readiness.episodeId);
}

function DirectorIssueRow({ issue, mode }: { issue: DirectorIssue; mode: DirectorMode }) {
  const error = issue.severity === "error";
  const severityLabel = error
    ? (mode === "strict" ? "暂停" : "待处理")
    : "提醒";
  return (
    <div className={`series-director-issue is-${issue.severity}`}>
      <div className="series-director-issue-head">
        <span className={`series-director-pill is-${error && mode === "strict" ? "err" : "warn"}`}>{severityLabel}</span>
        <span className={`series-director-pill is-stage-${issue.stage}`}>{STAGE_LABEL[issue.stage] ?? issue.stage}</span>
        {issue.shotCode && <span className="series-director-issue-token">镜号 {issue.shotCode}</span>}
        {typeof issue.timeMs === "number" && (
          <span className="series-director-issue-token">时间 {formatTime(issue.timeMs)}</span>
        )}
      </div>
      <p>{readableMessage(issue.message)}</p>
      <p className="series-director-issue-action"><b>修复：</b>{readableMessage(issue.action) || "请人工核对并修复。"}</p>
    </div>
  );
}
