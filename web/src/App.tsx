import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, type Asset, type AssetCandidate, type AssetCategory, type AssetDesignBrief, type AssetItem, type CostCurrencyAmount, type CostGroup, type CostMetrics, type Drama, type Episode, type EpisodePipeline, type ImportPreview, type ImportResult, type JimengBrowserTask, type Job, type Profile, type AssetEvent, type AssemblyRenderFeedItem, type AssemblySubtitleFeedItem, type EpisodeMountPlan, type MountedEntity, type PromptPanel, type ReferenceHostConfig, type ReferencePackingResponse, type ShotAssetRef, type Rejection, type ReplaceBlocked, type ResplitPlan, type ResplitShot, type Shot, type ShotReference } from "./api.ts";
import { AssemblyDetailView, AssemblyOverview } from "./AssemblyView.tsx";

// ── 极简 hash 路由 ────────────────────────────────────────────────
type Route =
  | { name: "dramas" }
  | { name: "drama"; id: string }
  | { name: "episode"; id: string; reviewJobId?: string }
  | { name: "shot"; id: string; reviewJobId?: string }
  | { name: "assembly" }
  | { name: "assemblyDetail"; id: string }
  | { name: "tasks" }
  | { name: "profiles" }
  | { name: "assets" }
  | { name: "asset"; id: string; reviewJobId?: string }
  | { name: "entity"; kind: string; code: string };

function parseHash(): Route {
  const hash = location.hash.replace(/^#\/?/, "");
  const parts = hash.split("/").filter(Boolean);
  if (parts[0] === "tasks") return { name: "tasks" };
  if (parts[0] === "profiles") return { name: "profiles" };
  if (parts[0] === "assembly" && parts[1]) return { name: "assemblyDetail", id: parts[1] };
  if (parts[0] === "assembly") return { name: "assembly" };
  if (parts[0] === "entity" && parts[1] && parts[2]) {
    return { name: "entity", kind: decodeURIComponent(parts[1]), code: decodeURIComponent(parts[2]) };
  }
  if (parts[0] === "asset" && parts[1]) {
    return { name: "asset", id: parts[1], reviewJobId: parts[2] === "review" && parts[3] ? parts[3] : undefined };
  }
  if (parts[0] === "assets") return { name: "assets" };
  if (parts[0] === "drama" && parts[1]) return { name: "drama", id: parts[1] };
  if (parts[0] === "episode" && parts[1]) {
    return { name: "episode", id: parts[1], reviewJobId: parts[2] === "review" && parts[3] ? parts[3] : undefined };
  }
  if (parts[0] === "shot" && parts[1]) {
    return {
      name: "shot",
      id: parts[1],
      reviewJobId: parts[2] === "review" && parts[3] ? parts[3] : undefined,
    };
  }
  return { name: "dramas" };
}

function useRoute(): Route {
  const [route, setRoute] = useState<Route>(parseHash);
  useEffect(() => {
    const onHash = () => setRoute(parseHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return route;
}

function useAsync<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const reload = useCallback(() => {
    setLoading(true);
    load()
      .then((value) => { setData(value); setError(""); })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(reload, [reload]);
  return { data, error, loading, reload };
}

/**
 * 各工作流分别记住最后一次手动选择的 AI 通路。
 * 空字符串代表“自动选择”，它本身也是一个应被持久化的明确选择。
 */
function useEnginePreference(key: string, fallback = ""): [string, (value: string) => void] {
  const [value, setValue] = useState(() => {
    try { return localStorage.getItem(key) ?? fallback; }
    catch { return fallback; }
  });
  const update = useCallback((next: string) => {
    setValue(next);
    try { localStorage.setItem(key, next); } catch { /* 浏览器禁用存储时仍保留本次页面状态 */ }
  }, [key]);
  return [value, update];
}

type EngineTaskRole =
  | "episode-resplit"
  | "asset-mount"
  | "asset-brief"
  | "prompt-writing"
  | "keyframe-image"
  | "asset-candidate-image"
  | "video-generation";

const JIMENG_VIDEO_MODELS = ["Seedance 2.0 mini", "Seedance 2.5"] as const;

const ENGINE_TASK_ROLE_LABEL: Record<EngineTaskRole, string> = {
  "episode-resplit": "剧集拆镜智能体",
  "asset-mount": "资产挂载智能体",
  "asset-brief": "资产设定智能体",
  "prompt-writing": "提示词写作智能体",
  "keyframe-image": "关键帧总图智能体",
  "asset-candidate-image": "资产候选生图智能体",
  "video-generation": "视频生成通道",
};

/** 下拉框展示业务职责；Provider Profile 仍只负责模型、密钥与传输配置。 */
function engineProfileLabel(profile: Profile, role: EngineTaskRole): string {
  const isCodex = profile.adapter === "codex-agent" || profile.adapter === "codex-image-agent";
  if (isCodex) {
    const model = typeof profile.config.model === "string" && profile.config.model.trim()
      ? profile.config.model.trim()
      : "当前默认模型";
    return `Codex · ${ENGINE_TASK_ROLE_LABEL[role]}（${model}）`;
  }
  if (profile.adapter === "jimeng-browser") return `网页自动化 · ${profile.label}`;
  if (profile.adapter.startsWith("local-")) return profile.label;
  return `API · ${profile.label}`;
}

function ErrorLine({ text }: { text: string }) {
  if (!text) return null;
  return <div className="err-box">{text}</div>;
}

function stripClientReferenceManifests(prompt: string): string {
  let current = prompt;
  const pattern = /\n?【(?:实际参考附件映射|参考图上传顺序与作用)[^】]*】[\s\S]*?(?=\n【(?:必须优先规避|实际参考附件映射|参考图上传顺序与作用)|$)/gu;
  let next = current.replace(pattern, "");
  while (next !== current) {
    current = next;
    next = current.replace(pattern, "");
  }
  return current.trimEnd();
}

function ReferencePackingPreviewCard({ result, error }: {
  result: ReferencePackingResponse | null;
  error: string;
}) {
  if (error) return <div className="reference-packing-preview is-error">参考图编排暂不可用：{error}</div>;
  if (!result) return <div className="reference-packing-preview is-loading">正在计算参考图编排…</div>;
  const { preview, blocked } = result;
  const overBudget = preview.physicalCount > preview.maxReferences;
  return (
    <div className={`reference-packing-preview${overBudget || blocked.length > 0 ? " is-error" : ""}`}>
      <div className="reference-packing-head">
        <span className="reference-packing-kicker">REFERENCE PACK</span>
        <strong>{preview.logicalCount} 项逻辑资产 → {preview.physicalCount}/{preview.maxReferences} 张物理参考图 · {preview.strategy === "individual" ? "逐张直传" : "机械拼版"}</strong>
        <span>{preview.profileLabel}</span>
      </div>
      {preview.slots.length > 0 ? (
        <div className="reference-packing-slots">
          {preview.slots.map((slot, index) => (
            <span key={slot.key} className={`reference-packing-slot ${slot.kind}`} title={slot.members.map((item) => `${item.uid || item.label} ${item.title}`).join("\n")}>
              <b>{index + 1}</b>
              {slot.label}
              {slot.kind === "board" && <i>{slot.members.length} 项</i>}
            </span>
          ))}
        </div>
      ) : <div className="hint">当前没有可用参考资产，将按纯提示词生成。</div>}
      {blocked.length > 0 && <div className="reference-packing-warning">未就绪：{blocked.map((item) => item.uid || item.title).join("、")}</div>}
      {preview.warnings.map((warning) => <div key={warning} className="reference-packing-warning">{warning}</div>)}
    </div>
  );
}

type JobNotice = {
  noticeId: string;
  job: Job;
};

type AssemblyNotice = {
  noticeId: string;
  render: AssemblyRenderFeedItem;
};

type SubtitleNotice = {
  noticeId: string;
  track: AssemblySubtitleFeedItem;
};

function jobResultLabel(job: Job): string {
  if (job.reviewKind === "keyframe-prompt") return "Codex 关键帧提示词";
  if (job.reviewKind === "video-prompt") return "Codex 视频提示词";
  if (job.reviewKind === "asset-brief") return "AI 资产设定";
  if (job.reviewKind === "episode-resplit") return "正式分镜 · 对白优先";
  if (job.reviewKind === "asset-mount") return "AI 分析并挂载资产";
  if (job.targetType === "asset-item" && job.adapter === "codex-image-agent") return "Codex 资产候选";
  if (job.targetType === "asset-item") return "资产候选";
  if (job.adapter === "codex-image-agent") return "Codex 关键帧总图";
  if (job.adapter === "codex-agent") return "Codex 智能体方案";
  if (job.capability === "video") return "视频";
  if (job.capability === "image") return "关键帧总图";
  return "生成结果";
}

function jobTargetHref(job: Job): string | null {
  if (job.targetType === "shot" && job.reviewKind) return `#/shot/${job.targetId}/review/${job.id}`;
  if (job.targetType === "shot") return `#/shot/${job.targetId}`;
  if (job.targetType === "asset-item" && job.reviewKind === "asset-brief") return `#/asset/${job.targetId}/review/${job.id}`;
  if (job.targetType === "asset-item") return `#/asset/${job.targetId}`;
  if (job.targetType === "episode" && job.reviewKind) return `#/episode/${job.targetId}/review/${job.id}`;
  if (job.targetType === "episode") return `#/episode/${job.targetId}`;
  return null;
}

/**
 * 自动修正与首轮任务在界面上属于同一件事；旧版本产生的并发重复任务没有父子标记，
 * 因此进行中列表再按“目标 + 审核类型 + 专属通道”收拢一次。
 */
function collapseLogicalJobs(jobs: Job[], activeOnly = false): Job[] {
  const retryParents = new Set(jobs.map((job) => job.retryOfJobId).filter((id): id is string => Boolean(id)));
  const withoutParents = jobs.filter((job) => !retryParents.has(job.id));
  const latestRetries = new Map<string, Job>();
  const standalone: Job[] = [];
  for (const job of withoutParents) {
    if (!job.retryOfJobId) {
      standalone.push(job);
      continue;
    }
    const current = latestRetries.get(job.retryOfJobId);
    const jobTime = Date.parse(job.finishedAt ?? job.createdAt);
    const currentTime = current ? Date.parse(current.finishedAt ?? current.createdAt) : 0;
    if (!current || jobTime > currentTime) latestRetries.set(job.retryOfJobId, job);
  }
  const logicalJobs = [...standalone, ...latestRetries.values()];
  if (!activeOnly) return logicalJobs.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  const result: Job[] = [];
  const grouped = new Map<string, Job>();
  for (const job of logicalJobs) {
    if (!job.reviewKind) {
      result.push(job);
      continue;
    }
    const key = `${job.targetType}:${job.targetId}:${job.reviewKind}:${job.workerLane}`;
    const current = grouped.get(key);
    if (
      !current
      || (job.status === "running" && current.status !== "running")
      || (job.status === current.status && job.pinned && !current.pinned)
    ) grouped.set(key, job);
  }
  return [...result, ...grouped.values()].sort(queuePriorityCompare);
}

function queuePriorityCompare(
  a: { status: string; pinned: boolean; prioritizedAt: string | null; createdAt: string },
  b: { status: string; pinned: boolean; prioritizedAt: string | null; createdAt: string },
) {
  const rank = (item: typeof a) => item.pinned ? 0 : item.status === "running" ? 1 : 2;
  const rankDelta = rank(a) - rank(b);
  if (rankDelta !== 0) return rankDelta;
  if (a.pinned || b.pinned) {
    const priorityDelta = Date.parse(b.prioritizedAt ?? b.createdAt) - Date.parse(a.prioritizedAt ?? a.createdAt);
    if (priorityDelta !== 0) return priorityDelta;
  }
  return Date.parse(b.createdAt) - Date.parse(a.createdAt);
}

function GlobalJobNotifier({ hidden = false }: { hidden?: boolean }) {
  const [notices, setNotices] = useState<JobNotice[]>([]);
  const [assemblyNotices, setAssemblyNotices] = useState<AssemblyNotice[]>([]);
  const [subtitleNotices, setSubtitleNotices] = useState<SubtitleNotice[]>([]);
  const [activeJobs, setActiveJobs] = useState<Job[]>([]);
  const [completedJobs, setCompletedJobs] = useState<Job[]>([]);
  const [activeAssemblyRenders, setActiveAssemblyRenders] = useState<AssemblyRenderFeedItem[]>([]);
  const [completedAssemblyRenders, setCompletedAssemblyRenders] = useState<AssemblyRenderFeedItem[]>([]);
  const [activeSubtitleTracks, setActiveSubtitleTracks] = useState<AssemblySubtitleFeedItem[]>([]);
  const [completedSubtitleTracks, setCompletedSubtitleTracks] = useState<AssemblySubtitleFeedItem[]>([]);
  const [activePanelOpen, setActivePanelOpen] = useState(false);
  const [taskCenterTab, setTaskCenterTab] = useState<"active" | "completed">("completed");
  const [cancellingJobIds, setCancellingJobIds] = useState<Set<string>>(() => new Set());
  const [prioritizingTaskIds, setPrioritizingTaskIds] = useState<Set<string>>(() => new Set());
  const knownStatusRef = useRef(new Map<string, string>());
  const knownAssemblyStatusRef = useRef(new Map<string, string>());
  const knownSubtitleStatusRef = useRef(new Map<string, string>());
  const initializedRef = useRef(false);
  const assemblyInitializedRef = useRef(false);
  const subtitleInitializedRef = useRef(false);

  const dismiss = useCallback((noticeId: string) => {
    setNotices((current) => current.filter((notice) => notice.noticeId !== noticeId));
  }, []);

  const dismissAssembly = useCallback((noticeId: string) => {
    setAssemblyNotices((current) => current.filter((notice) => notice.noticeId !== noticeId));
  }, []);

  const dismissSubtitle = useCallback((noticeId: string) => {
    setSubtitleNotices((current) => current.filter((notice) => notice.noticeId !== noticeId));
  }, []);

  const pushNotice = useCallback((job: Job) => {
    const noticeId = `${job.id}:${job.status}`;
    setNotices((current) => {
      if (current.some((notice) => notice.noticeId === noticeId)) return current;
      return [{ noticeId, job }, ...current].slice(0, 4);
    });
    // 成功结果留足审核提醒时间；失败结果保留更久，避免错过具体错误。
    const ttlMs = job.status === "failed" ? 20000 : 12000;
    window.setTimeout(() => {
      setNotices((current) => current.filter((notice) => notice.noticeId !== noticeId));
    }, ttlMs);
  }, []);

  const pushAssemblyNotice = useCallback((render: AssemblyRenderFeedItem) => {
    const noticeId = `assembly:${render.id}:${render.status}`;
    setAssemblyNotices((current) => {
      if (current.some((notice) => notice.noticeId === noticeId)) return current;
      return [{ noticeId, render }, ...current].slice(0, 4);
    });
    const ttlMs = render.status === "failed" ? 30000 : 20000;
    window.setTimeout(() => {
      setAssemblyNotices((current) => current.filter((notice) => notice.noticeId !== noticeId));
    }, ttlMs);
  }, []);

  const pushSubtitleNotice = useCallback((track: AssemblySubtitleFeedItem) => {
    const noticeId = `subtitle:${track.id}:${track.status}`;
    setSubtitleNotices((current) => current.some((notice) => notice.noticeId === noticeId)
      ? current
      : [{ noticeId, track }, ...current].slice(0, 4));
    const ttlMs = track.status === "failed" ? 30000 : 20000;
    window.setTimeout(() => {
      setSubtitleNotices((current) => current.filter((notice) => notice.noticeId !== noticeId));
    }, ttlMs);
  }, []);

  useEffect(() => {
    const onJobCreated = (event: Event) => {
      const job = (event as CustomEvent<Job>).detail;
      if (job?.id) knownStatusRef.current.set(job.id, job.status);
    };
    const onAssemblyRenderCreated = (event: Event) => {
      const render = (event as CustomEvent<AssemblyRenderFeedItem>).detail;
      if (render?.id) knownAssemblyStatusRef.current.set(render.id, render.status);
    };
    const onSubtitleCreated = (event: Event) => {
      const track = (event as CustomEvent<AssemblySubtitleFeedItem>).detail;
      if (track?.id) knownSubtitleStatusRef.current.set(track.id, track.status);
    };
    window.addEventListener("starforge:job-created", onJobCreated);
    window.addEventListener("starforge:assembly-render-created", onAssemblyRenderCreated);
    window.addEventListener("starforge:assembly-subtitle-created", onSubtitleCreated);

    let stopped = false;
    let timer = 0;

    const poll = async () => {
      try {
        const [activeJobResult, completedJobResult, assemblyResult, subtitleResult] = await Promise.allSettled([
          api.jobs(undefined, 250, "active"),
          api.jobs(undefined, 100, "completed"),
          api.assemblyRenderFeed(50),
          api.assemblySubtitleFeed(50),
        ]);
        if (stopped) return;

        if (activeJobResult.status === "fulfilled" && completedJobResult.status === "fulfilled") {
          // 同时追踪剧集、分镜和资产任务，避免切页后错过 Codex 分镜拆解、资产挂载及生成任务。
          const relevantJobs = [...activeJobResult.value.jobs, ...completedJobResult.value.jobs]
            .filter((job) => job.targetType === "episode" || job.targetType === "shot" || job.targetType === "asset-item");
          const nextStatuses = new Map(relevantJobs.map((job) => [job.id, job.status]));
          for (const job of relevantJobs) {
            const previous = knownStatusRef.current.get(job.id);
            const terminal = job.status === "succeeded" || job.status === "failed" || job.status === "cancelled";
            const becameTerminal = terminal && previous !== job.status;
            if (becameTerminal && job.status !== "cancelled" && (!initializedRef.current ? previous !== undefined : true)) pushNotice(job);
          }
          knownStatusRef.current = nextStatuses;
          initializedRef.current = true;
          setActiveJobs(collapseLogicalJobs(
            relevantJobs.filter((job) => job.status === "queued" || job.status === "running"),
            true,
          ));
          setCompletedJobs(collapseLogicalJobs(
            relevantJobs.filter((job) => job.status === "succeeded" || job.status === "failed" || job.status === "cancelled"),
          ));
        }

        if (assemblyResult.status === "fulfilled") {
          const renders = assemblyResult.value.renders;
          const nextStatuses = new Map(renders.map((render) => [render.id, render.status]));
          for (const render of renders) {
            const previous = knownAssemblyStatusRef.current.get(render.id);
            const terminal = render.status === "succeeded" || render.status === "failed";
            const becameTerminal = terminal && previous !== render.status;
            const shouldNotify = becameTerminal && (!assemblyInitializedRef.current ? previous !== undefined : true);
            if (shouldNotify) {
              pushAssemblyNotice(render);
              window.dispatchEvent(new Event("starforge:assembly-status-changed"));
            }
          }
          knownAssemblyStatusRef.current = nextStatuses;
          assemblyInitializedRef.current = true;
          setActiveAssemblyRenders(renders.filter((render) => render.status === "queued" || render.status === "running"));
          setCompletedAssemblyRenders(renders.filter((render) => render.status === "succeeded" || render.status === "failed"));
        }

        if (subtitleResult.status === "fulfilled") {
          const tracks = subtitleResult.value.tracks;
          const nextStatuses = new Map(tracks.map((track) => [track.id, track.status]));
          for (const track of tracks) {
            const previous = knownSubtitleStatusRef.current.get(track.id);
            const terminal = track.status === "succeeded" || track.status === "failed";
            const becameTerminal = terminal && previous !== track.status;
            if (becameTerminal && (!subtitleInitializedRef.current ? previous !== undefined : true)) {
              pushSubtitleNotice(track);
            }
          }
          knownSubtitleStatusRef.current = nextStatuses;
          subtitleInitializedRef.current = true;
          setActiveSubtitleTracks(tracks.filter((track) => track.status === "queued" || track.status === "running"));
          setCompletedSubtitleTracks(tracks.filter((track) => track.status === "draft" || track.status === "succeeded" || track.status === "failed"));
        }
      } catch {
        // 后台监视不能影响主工作流；下一次轮询自动重试。
      } finally {
        if (!stopped) timer = window.setTimeout(() => void poll(), 2000);
      }
    };

    void poll();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.removeEventListener("starforge:job-created", onJobCreated);
      window.removeEventListener("starforge:assembly-render-created", onAssemblyRenderCreated);
      window.removeEventListener("starforge:assembly-subtitle-created", onSubtitleCreated);
    };
  }, [pushNotice, pushAssemblyNotice, pushSubtitleNotice]);

  const cancelQueuedJob = useCallback(async (job: Job) => {
    if (job.status !== "queued" && !job.queuePending) return;
    if (!window.confirm(`取消排队任务 ${job.id}？\n该任务尚未执行，取消后不会调用供应商或消耗积分。`)) return;
    setCancellingJobIds((current) => new Set(current).add(job.id));
    try {
      const result = await api.cancelJob(job.id);
      knownStatusRef.current.set(job.id, result.job.status);
      setActiveJobs((current) => current.filter((item) => item.id !== job.id));
      setCompletedJobs((current) => [result.job, ...current.filter((item) => item.id !== job.id)]);
      setTaskCenterTab("completed");
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error));
    } finally {
      setCancellingJobIds((current) => {
        const next = new Set(current);
        next.delete(job.id);
        return next;
      });
    }
  }, []);

  const toggleQueuedPriority = useCallback(async (
    kind: "job" | "render" | "subtitle",
    item: Job | AssemblyRenderFeedItem | AssemblySubtitleFeedItem,
  ) => {
    if (kind === "job" ? !(item as Job).queuePending && item.status !== "queued" : item.status !== "queued") return;
    const key = `${kind}:${item.id}`;
    setPrioritizingTaskIds((current) => new Set(current).add(key));
    try {
      if (kind === "job") {
        const result = await api.prioritizeJob(item.id, !item.pinned);
        setActiveJobs((current) => current.map((job) => job.id === item.id ? result.job : job).sort(queuePriorityCompare));
      } else if (kind === "render") {
        const result = await api.prioritizeAssemblyRender(item.id, !item.pinned);
        setActiveAssemblyRenders((current) => current.map((render) => render.id === item.id ? { ...render, ...result.render } : render).sort(queuePriorityCompare));
      } else {
        const result = await api.prioritizeAssemblySubtitle(item.id, !item.pinned);
        setActiveSubtitleTracks((current) => current.map((track) => track.id === item.id ? { ...track, ...result.track } : track).sort(queuePriorityCompare));
      }
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error));
    } finally {
      setPrioritizingTaskIds((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }, []);

  const activeCount = activeJobs.length + activeAssemblyRenders.length + activeSubtitleTracks.length;
  const completedTasks = useMemo(() => [
    ...completedJobs.map((job) => ({
      id: `job:${job.id}`,
      title: jobResultLabel(job),
      target: job.targetLabel ?? `任务目标 ${job.targetId}`,
      taskNumber: job.id,
      meta: [job.workerLaneLabel, job.profileLabel || job.adapter].filter(Boolean).join(" · "),
      status: job.status as "succeeded" | "failed" | "cancelled",
      finishedAt: job.finishedAt ?? job.createdAt,
      href: jobTargetHref(job),
      action: job.status === "failed" ? "查看原因" : job.reviewKind ? "去审核" : "查看结果",
      error: job.error?.message ?? null,
    })),
    ...completedAssemblyRenders.map((render) => ({
      id: `assembly:${render.id}`,
      title: "剧集成片渲染",
      target: `${render.dramaTitle} · ${render.episodeCode} ${render.episodeTitle}`,
      taskNumber: render.id,
      meta: render.assemblyTitle,
      status: render.status as "succeeded" | "failed",
      finishedAt: render.finishedAt ?? render.createdAt,
      href: `#/assembly/${render.assemblyId}`,
      action: render.status === "failed" ? "查看原因" : "查看成片",
      error: render.error?.message ?? null,
    })),
    ...completedSubtitleTracks.map((track) => ({
      id: `subtitle:${track.id}`,
      title: track.status === "draft" ? "剧集字幕底稿" : "字幕版成片渲染",
      target: `${track.dramaTitle} · ${track.episodeCode} ${track.episodeTitle}`,
      taskNumber: track.id,
      meta: `${track.assemblyTitle} · ${track.cues.length} 条字幕`,
      status: (track.status === "draft" ? "succeeded" : track.status) as "succeeded" | "failed",
      finishedAt: track.finishedAt ?? track.updatedAt,
      href: `#/assembly/${track.assemblyId}`,
      action: track.status === "failed" ? "查看原因" : track.status === "draft" ? "校对字幕" : "查看字幕版",
      error: track.error?.message ?? null,
    })),
  ].sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt)).slice(0, 50), [completedJobs, completedAssemblyRenders, completedSubtitleTracks]);
  const completedCount = completedTasks.length;

  useEffect(() => {
    if (activeCount > 0) {
      setActivePanelOpen(true);
      setTaskCenterTab("active");
    } else if (completedCount > 0) {
      setTaskCenterTab("completed");
    }
  }, [activeCount, completedCount]);

  if (hidden || (notices.length === 0 && assemblyNotices.length === 0 && subtitleNotices.length === 0 && activeCount === 0 && completedCount === 0)) return null;

  return (
    <div className="job-notifier" aria-live="assertive" aria-atomic="false">
      <div className={`job-running-panel${activePanelOpen ? " is-open" : ""}`}>
        <button
          type="button"
          className="job-running-pill"
          aria-expanded={activePanelOpen}
          aria-controls="global-task-center"
          onClick={() => setActivePanelOpen((open) => !open)}
        >
          <span className={`job-running-dot${activeCount === 0 ? " is-idle" : ""}`} />
          <span className="job-running-title">后台任务中心</span>
          {activeCount > 0 && <span className="job-center-count active">{activeCount} 进行中</span>}
          {completedCount > 0 && <span className="job-center-count completed">{completedCount} 已完成</span>}
          <span className="job-running-hint">{activePanelOpen ? "收起" : "查看记录"}</span>
          <span className="job-running-chevron" aria-hidden="true">⌄</span>
        </button>
        {activePanelOpen && (
          <div id="global-task-center" className="job-center-body">
            <div className="job-center-tabs" role="tablist" aria-label="后台任务分类">
              <button
                type="button"
                role="tab"
                aria-selected={taskCenterTab === "active"}
                className={taskCenterTab === "active" ? "active" : ""}
                onClick={() => setTaskCenterTab("active")}
              >
                进行中 <span>{activeCount}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={taskCenterTab === "completed"}
                className={taskCenterTab === "completed" ? "active" : ""}
                onClick={() => setTaskCenterTab("completed")}
              >
                已完成 <span>{completedCount}</span>
              </button>
            </div>
            <div className="job-running-list">
              {taskCenterTab === "active" && activeCount === 0 && (
                <div className="job-center-empty">当前没有正在运行的任务</div>
              )}
              {taskCenterTab === "active" && activeJobs.map((job) => {
                const href = jobTargetHref(job);
                return (
                  <div key={job.id} className="job-running-item">
                    <div className="job-running-main">
                      <div className="job-running-item-head">
                        <strong>{jobResultLabel(job)}</strong>
                        {job.pinned && <span className="job-priority-badge">已置顶</span>}
                        <span className={`job-running-status ${job.queuePending ? "queued" : job.status}`}>{job.queuePending ? (job.queueLabel ?? "排队中") : job.status === "queued" ? "排队中" : "执行中"}</span>
                      </div>
                      <div className="job-running-target">{job.targetLabel ?? `任务目标 ${job.targetId}`}</div>
                      <div className="job-running-meta">
                        <span className="job-task-id" title={job.id}>任务编号 {job.id}</span>
                        <span>{job.workerLaneLabel}</span>
                        <span>{job.profileLabel || job.adapter}</span>
                        {job.progress !== null && <span>进度 {Math.round(job.progress * 100)}%</span>}
                      </div>
                    </div>
                    <div className="job-running-actions">
                      {(job.status === "queued" || job.queuePending) && (
                        <button
                          type="button"
                          className={`job-priority-action${job.pinned ? " is-pinned" : ""}`}
                          disabled={prioritizingTaskIds.has(`job:${job.id}`)}
                          onClick={() => void toggleQueuedPriority("job", job)}
                        >
                          {prioritizingTaskIds.has(`job:${job.id}`) ? "调整中…" : job.pinned ? "取消置顶" : "置顶优先"}
                        </button>
                      )}
                      {(job.status === "queued" || job.queuePending) && (
                        <button
                          type="button"
                          className="job-cancel-action"
                          disabled={cancellingJobIds.has(job.id)}
                          onClick={() => void cancelQueuedJob(job)}
                        >
                          {cancellingJobIds.has(job.id) ? "取消中…" : "取消排队"}
                        </button>
                      )}
                      {href && <a className="job-running-action" href={href} onClick={() => setActivePanelOpen(false)}>查看任务</a>}
                    </div>
                  </div>
                );
              })}
              {taskCenterTab === "active" && activeAssemblyRenders.map((render) => (
                <div key={render.id} className="job-running-item">
                  <div className="job-running-main">
                    <div className="job-running-item-head">
                      <strong>剧集成片渲染</strong>
                      {render.pinned && <span className="job-priority-badge">已置顶</span>}
                      <span className={`job-running-status ${render.status}`}>{render.status === "queued" ? "排队中" : "执行中"}</span>
                    </div>
                    <div className="job-running-target">{render.dramaTitle} · {render.episodeCode} {render.episodeTitle}</div>
                    <div className="job-running-meta">
                      <span className="job-task-id" title={render.id}>任务编号 {render.id}</span>
                      <span>{render.assemblyTitle}</span>
                      {render.progress !== null && <span>进度 {Math.round(render.progress * 100)}%</span>}
                    </div>
                  </div>
                  <div className="job-running-actions">
                    {render.status === "queued" && <button type="button" className={`job-priority-action${render.pinned ? " is-pinned" : ""}`} disabled={prioritizingTaskIds.has(`render:${render.id}`)} onClick={() => void toggleQueuedPriority("render", render)}>{prioritizingTaskIds.has(`render:${render.id}`) ? "调整中…" : render.pinned ? "取消置顶" : "置顶优先"}</button>}
                    <a className="job-running-action" href={`#/assembly/${render.assemblyId}`} onClick={() => setActivePanelOpen(false)}>查看任务</a>
                  </div>
                </div>
              ))}
              {taskCenterTab === "active" && activeSubtitleTracks.map((track) => (
                <div key={track.id} className="job-running-item">
                  <div className="job-running-main">
                    <div className="job-running-item-head">
                      <strong>字幕版成片渲染</strong>
                      {track.pinned && <span className="job-priority-badge">已置顶</span>}
                      <span className={`job-running-status ${track.status}`}>{track.status === "queued" ? "排队中" : "执行中"}</span>
                    </div>
                    <div className="job-running-target">{track.dramaTitle} · {track.episodeCode} {track.episodeTitle}</div>
                    <div className="job-running-meta">
                      <span className="job-task-id" title={track.id}>任务编号 {track.id}</span>
                      <span>{track.cues.length} 条字幕</span>
                      {track.progress !== null && <span>进度 {Math.round(track.progress * 100)}%</span>}
                    </div>
                  </div>
                  <div className="job-running-actions">
                    {track.status === "queued" && <button type="button" className={`job-priority-action${track.pinned ? " is-pinned" : ""}`} disabled={prioritizingTaskIds.has(`subtitle:${track.id}`)} onClick={() => void toggleQueuedPriority("subtitle", track)}>{prioritizingTaskIds.has(`subtitle:${track.id}`) ? "调整中…" : track.pinned ? "取消置顶" : "置顶优先"}</button>}
                    <a className="job-running-action" href={`#/assembly/${track.assemblyId}`} onClick={() => setActivePanelOpen(false)}>查看任务</a>
                  </div>
                </div>
              ))}
              {taskCenterTab === "completed" && completedCount === 0 && (
                <div className="job-center-empty">还没有已完成的后台任务</div>
              )}
              {taskCenterTab === "completed" && completedTasks.map((task) => (
                <div key={task.id} className={`job-running-item job-completed-item ${task.status}`}>
                  <div className="job-running-main">
                    <div className="job-running-item-head">
                      <strong>{task.title}</strong>
                      <span className={`job-running-status ${task.status}`}>{task.status === "failed" ? "失败" : task.status === "cancelled" ? "已取消" : "已完成"}</span>
                    </div>
                    <div className="job-running-target">{task.target}</div>
                    <div className="job-running-meta">
                      <span className="job-task-id" title={task.taskNumber}>任务编号 {task.taskNumber}</span>
                      <span>{task.meta}</span>
                      <span>{new Date(task.finishedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })}</span>
                    </div>
                    {task.error && <div className="job-completed-error">{task.error}</div>}
                  </div>
                  {task.href && (
                    <a className="job-running-action" href={task.href} onClick={() => setActivePanelOpen(false)}>{task.action}</a>
                  )}
                </div>
              ))}
            </div>
            <div className="job-center-foot">
              <span>{taskCenterTab === "completed" ? `这里展示最近 ${completedCount} 条完成记录` : "任务状态每 2 秒自动同步 · 置顶仅提升同类队列优先级"}</span>
              <a href="#/tasks" onClick={() => setActivePanelOpen(false)}>进入完整任务中心</a>
            </div>
          </div>
        )}
      </div>
      {subtitleNotices.map(({ noticeId, track }) => {
        const failed = track.status === "failed";
        return (
          <div key={noticeId} className={`job-toast ${failed ? "failed" : "succeeded"}`} role="status">
            <div className="job-toast-main">
              <div className="job-toast-kicker">{failed ? "字幕渲染失败" : "字幕版已就绪"}</div>
              <strong>{failed ? "字幕版成片渲染失败" : "字幕版成片已生成"}</strong>
              <div className="job-toast-target">{track.dramaTitle} · {track.episodeCode} {track.episodeTitle}</div>
              <div className="job-task-id" title={track.id}>任务编号 {track.id}</div>
              {failed && track.error?.message && <div className="job-toast-error">{track.error.message}</div>}
            </div>
            <div className="job-toast-actions">
              <a className="job-toast-action" href={`#/assembly/${track.assemblyId}`} onClick={() => dismissSubtitle(noticeId)}>
                {failed ? "查看原因" : "查看字幕版"}
              </a>
              <button className="job-toast-close" aria-label="关闭通知" onClick={() => dismissSubtitle(noticeId)}>×</button>
            </div>
          </div>
        );
      })}
      {assemblyNotices.map(({ noticeId, render }) => {
        const failed = render.status === "failed";
        return (
          <div key={noticeId} className={`job-toast ${failed ? "failed" : "succeeded"}`} role="status">
            <div className="job-toast-main">
              <div className="job-toast-kicker">{failed ? "总装渲染失败" : "总装成片已就绪"}</div>
              <strong>{failed ? "剧集成片渲染失败" : "剧集成片已生成"}</strong>
              <div className="job-toast-target">{render.dramaTitle} · {render.episodeCode} {render.episodeTitle}</div>
              <div className="job-task-id" title={render.id}>任务编号 {render.id}</div>
              {failed && render.error?.message && <div className="job-toast-error">{render.error.message}</div>}
            </div>
            <div className="job-toast-actions">
              <a className="job-toast-action" href={`#/assembly/${render.assemblyId}`} onClick={() => dismissAssembly(noticeId)}>
                {failed ? "查看原因" : "查看成片"}
              </a>
              <button className="job-toast-close" aria-label="关闭通知" onClick={() => dismissAssembly(noticeId)}>×</button>
            </div>
          </div>
        );
      })}
      {notices.map(({ noticeId, job }) => {
        const failed = job.status === "failed";
        return (
          <div key={noticeId} className={`job-toast ${failed ? "failed" : "succeeded"}`} role="status">
            <div className="job-toast-main">
              <div className="job-toast-kicker">{failed ? "任务失败" : "任务完成，等待审核"}</div>
              <strong>{jobResultLabel(job)}{failed ? "生成失败" : "已生成"}</strong>
              <div className="job-toast-target">{job.targetLabel ?? `任务目标 ${job.targetId}`}</div>
              <div className="job-task-id" title={job.id}>任务编号 {job.id}</div>
              {failed && job.error?.message && <div className="job-toast-error">{job.error.message}</div>}
            </div>
            <div className="job-toast-actions">
              {jobTargetHref(job) && (
                <a className="job-toast-action" href={jobTargetHref(job)!} onClick={() => dismiss(noticeId)}>
                  {failed ? "查看原因" : "去审核"}
                </a>
              )}
              <button className="job-toast-close" aria-label="关闭通知" onClick={() => dismiss(noticeId)}>×</button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

type TaskCenterCategory = "planning" | "assets" | "prompts" | "keyframes" | "video" | "assembly" | "other";
type TaskCenterStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
type TaskCenterEntry = {
  key: string;
  id: string;
  title: string;
  target: string;
  category: TaskCenterCategory;
  status: TaskCenterStatus;
  progress: number | null;
  createdAt: string;
  finishedAt: string | null;
  meta: string[];
  href: string | null;
  action: string;
  error: string | null;
  pinned: boolean;
  prioritizedAt: string | null;
  priorityKind?: "job" | "render" | "subtitle";
  job?: Job;
};

const TASK_CENTER_CATEGORIES: { id: TaskCenterCategory; label: string; short: string }[] = [
  { id: "planning", label: "分镜规划", short: "分镜" },
  { id: "assets", label: "资产设定与挂载", short: "资产" },
  { id: "prompts", label: "提示词编写", short: "提示词" },
  { id: "keyframes", label: "关键帧生图", short: "生图" },
  { id: "video", label: "视频生成", short: "视频" },
  { id: "assembly", label: "总装出片", short: "总装" },
  { id: "other", label: "其他任务", short: "其他" },
];

function taskCenterCategory(job: Job): TaskCenterCategory {
  if (job.reviewKind === "episode-resplit" || job.workerLane === "codex-episode-resplit") return "planning";
  if (
    job.reviewKind === "asset-brief"
    || job.reviewKind === "asset-mount"
    || job.targetType === "asset-item"
    || job.workerLane === "codex-asset-brief"
    || job.workerLane === "codex-asset-mount"
    || job.workerLane === "codex-asset-image"
  ) return "assets";
  if (job.reviewKind === "keyframe-prompt" || job.reviewKind === "video-prompt" || job.workerLane === "codex-prompt-writing") return "prompts";
  if (job.workerLane === "codex-keyframe-image" || (job.capability === "image" && job.targetType === "shot")) return "keyframes";
  if (job.capability === "video" || job.workerLane === "browser-automation") return "video";
  return "other";
}

function taskCenterStatusLabel(status: TaskCenterStatus): string {
  switch (status) {
    case "queued": return "排队中";
    case "running": return "执行中";
    case "succeeded": return "已完成";
    case "failed": return "失败";
    case "cancelled": return "已取消";
  }
}

function taskCenterTime(value: string | null): string {
  if (!value) return "时间待定";
  return new Date(value).toLocaleString("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  });
}

function TaskCenterView() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [renders, setRenders] = useState<AssemblyRenderFeedItem[]>([]);
  const [subtitleTracks, setSubtitleTracks] = useState<AssemblySubtitleFeedItem[]>([]);
  const [tab, setTab] = useState<"active" | "completed">("active");
  const [category, setCategory] = useState<"all" | TaskCenterCategory>("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [syncedAt, setSyncedAt] = useState<Date | null>(null);
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(() => new Set());
  const [prioritizingIds, setPrioritizingIds] = useState<Set<string>>(() => new Set());
  const [copiedId, setCopiedId] = useState("");
  const mountedRef = useRef(true);

  const load = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const [activeJobResult, completedJobResult, renderResult, subtitleResult] = await Promise.all([
        api.jobs(undefined, 500, "active"),
        api.jobs(undefined, 500, "completed"),
        api.assemblyRenderFeed(200),
        api.assemblySubtitleFeed(200),
      ]);
      if (!mountedRef.current) return;
      setJobs([...activeJobResult.jobs, ...completedJobResult.jobs]);
      setRenders(renderResult.renders);
      setSubtitleTracks(subtitleResult.tracks);
      setSyncedAt(new Date());
      setError("");
    } catch (reason) {
      if (mountedRef.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (mountedRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    let timer = 0;
    const poll = async () => {
      await load();
      if (mountedRef.current) timer = window.setTimeout(() => void poll(), 3000);
    };
    void poll();
    return () => {
      mountedRef.current = false;
      window.clearTimeout(timer);
    };
  }, [load]);

  const entries = useMemo<TaskCenterEntry[]>(() => {
    const activeJobs = collapseLogicalJobs(jobs.filter((job) => job.status === "queued" || job.status === "running"), true);
    const completedJobs = collapseLogicalJobs(jobs.filter((job) => job.status === "succeeded" || job.status === "failed" || job.status === "cancelled"));
    const normalizedJobs = [...activeJobs, ...completedJobs].map((job): TaskCenterEntry => ({
      key: `job:${job.id}`,
      id: job.id,
      title: jobResultLabel(job),
      target: job.targetLabel ?? `任务目标 ${job.targetId}`,
      category: taskCenterCategory(job),
      status: job.queuePending ? "queued" : job.status,
      progress: job.progress,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
      meta: [job.workerLaneLabel, job.profileLabel || job.adapter, job.queuePending ? (job.queueLabel ?? "等待接管") : ""].filter(Boolean),
      href: jobTargetHref(job),
      action: job.status === "failed" ? "查看原因" : job.status === "succeeded" && job.reviewKind ? "去审核" : job.status === "succeeded" ? "查看结果" : "查看任务",
      error: job.error?.message ?? null,
      pinned: job.pinned,
      prioritizedAt: job.prioritizedAt,
      priorityKind: "job",
      job,
    }));
    const normalizedRenders = renders.map((render): TaskCenterEntry => ({
      key: `assembly:${render.id}`,
      id: render.id,
      title: "剧集成片渲染",
      target: `${render.dramaTitle} · ${render.episodeCode} ${render.episodeTitle}`,
      category: "assembly",
      status: render.status === "queued" || render.status === "running" || render.status === "succeeded" || render.status === "failed" || render.status === "cancelled"
        ? render.status
        : "running",
      progress: render.progress,
      createdAt: render.createdAt,
      finishedAt: render.finishedAt,
      meta: [render.assemblyTitle],
      href: `#/assembly/${render.assemblyId}`,
      action: render.status === "failed" ? "查看原因" : render.status === "succeeded" ? "查看成片" : "查看任务",
      error: render.error?.message ?? null,
      pinned: render.pinned,
      prioritizedAt: render.prioritizedAt,
      priorityKind: "render",
    }));
    const normalizedSubtitles = subtitleTracks.map((track): TaskCenterEntry => ({
      key: `subtitle:${track.id}`,
      id: track.id,
      title: track.status === "draft" ? "剧集字幕底稿" : "字幕版成片渲染",
      target: `${track.dramaTitle} · ${track.episodeCode} ${track.episodeTitle}`,
      category: "assembly",
      status: track.status === "draft" ? "succeeded" : track.status,
      progress: track.progress,
      createdAt: track.createdAt,
      finishedAt: track.finishedAt ?? (track.status === "draft" ? track.updatedAt : null),
      meta: [track.assemblyTitle, `${track.cues.length} 条字幕`, track.alignmentMode === "structured" ? "结构化对白" : "语音校准"],
      href: `#/assembly/${track.assemblyId}`,
      action: track.status === "failed" ? "查看原因" : track.status === "draft" ? "校对字幕" : track.status === "succeeded" ? "查看字幕版" : "查看任务",
      error: track.error?.message ?? null,
      pinned: track.pinned,
      prioritizedAt: track.prioritizedAt,
      priorityKind: "subtitle",
    }));
    return [...normalizedJobs, ...normalizedRenders, ...normalizedSubtitles].sort((a, b) => {
      const activeA = a.status === "queued" || a.status === "running";
      const activeB = b.status === "queued" || b.status === "running";
      if (activeA && activeB) return queuePriorityCompare(a, b);
      if (activeA !== activeB) return activeA ? -1 : 1;
      return Date.parse(b.finishedAt ?? b.createdAt) - Date.parse(a.finishedAt ?? a.createdAt);
    });
  }, [jobs, renders, subtitleTracks]);

  const activeCount = entries.filter((entry) => entry.status === "queued" || entry.status === "running").length;
  const completedCount = entries.length - activeCount;
  const failedCount = entries.filter((entry) => entry.status === "failed").length;
  const succeededCount = entries.filter((entry) => entry.status === "succeeded").length;
  const tabEntries = useMemo(() => entries.filter((entry) => (
    tab === "active"
      ? entry.status === "queued" || entry.status === "running"
      : entry.status === "succeeded" || entry.status === "failed" || entry.status === "cancelled"
  )), [entries, tab]);
  const categoryCounts = useMemo(() => {
    const counts = new Map<TaskCenterCategory, number>();
    for (const entry of tabEntries) counts.set(entry.category, (counts.get(entry.category) ?? 0) + 1);
    return counts;
  }, [tabEntries]);
  const filteredEntries = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase("zh-CN");
    return tabEntries.filter((entry) => {
      if (category !== "all" && entry.category !== category) return false;
      if (!keyword) return true;
      return [entry.id, entry.title, entry.target, ...entry.meta, entry.error ?? ""].some((value) => value.toLocaleLowerCase("zh-CN").includes(keyword));
    });
  }, [tabEntries, category, query]);
  const groupedEntries = useMemo(() => TASK_CENTER_CATEGORIES
    .map((item) => ({ ...item, entries: filteredEntries.filter((entry) => entry.category === item.id) }))
    .filter((item) => item.entries.length > 0), [filteredEntries]);

  const cancelJob = useCallback(async (job: Job) => {
    if (job.status !== "queued" && !job.queuePending) return;
    if (!window.confirm(`取消排队任务 ${job.id}？\n任务尚未执行，取消后不会调用供应商或消耗积分。`)) return;
    setCancellingIds((current) => new Set(current).add(job.id));
    try {
      await api.cancelJob(job.id);
      await load(true);
    } catch (reason) {
      window.alert(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setCancellingIds((current) => {
        const next = new Set(current);
        next.delete(job.id);
        return next;
      });
    }
  }, [load]);

  const togglePriority = useCallback(async (entry: TaskCenterEntry) => {
    if (entry.status !== "queued" || !entry.priorityKind) return;
    setPrioritizingIds((current) => new Set(current).add(entry.key));
    try {
      if (entry.priorityKind === "job") await api.prioritizeJob(entry.id, !entry.pinned);
      else if (entry.priorityKind === "render") await api.prioritizeAssemblyRender(entry.id, !entry.pinned);
      else await api.prioritizeAssemblySubtitle(entry.id, !entry.pinned);
      await load(true);
    } catch (reason) {
      window.alert(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPrioritizingIds((current) => {
        const next = new Set(current);
        next.delete(entry.key);
        return next;
      });
    }
  }, [load]);

  const copyTaskId = useCallback(async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((current) => current === id ? "" : current), 1500);
    } catch {
      window.prompt("复制任务编号", id);
    }
  }, []);

  return (
    <div className="task-center-page">
      <Crumbs items={[{ label: "后台任务中心" }]} />
      <section className="task-center-hero">
        <div className="task-center-heading">
          <span className="task-center-eyebrow">TASK OPERATIONS</span>
          <h1>每一项后台工作，都有迹可循</h1>
          <p>统一查看进度、完成记录与失败原因；排队任务可置顶，在所属任务池中优先处理。</p>
        </div>
        <div className="task-center-sync">
          <span>{syncedAt ? `最后同步 ${syncedAt.toLocaleTimeString("zh-CN", { hour12: false })}` : "正在连接任务队列"}</span>
          <button type="button" disabled={refreshing} onClick={() => void load(true)}>{refreshing ? "同步中…" : "立即刷新"}</button>
        </div>
        <div className="task-center-stats" aria-label="后台任务统计">
          <div className="task-center-stat is-active"><span>正在处理</span><strong>{activeCount}</strong><small>排队与执行中</small></div>
          <div className="task-center-stat is-done"><span>成功完成</span><strong>{succeededCount}</strong><small>可审核或查看结果</small></div>
          <div className="task-center-stat is-failed"><span>需要处理</span><strong>{failedCount}</strong><small>失败任务及原因</small></div>
          <div className="task-center-stat"><span>任务记录</span><strong>{entries.length}</strong><small>当前载入的历史记录</small></div>
        </div>
      </section>

      <section className="task-center-console">
        <div className="task-center-main-tabs" role="tablist" aria-label="任务状态">
          <button type="button" role="tab" aria-selected={tab === "active"} className={tab === "active" ? "active" : ""} onClick={() => { setTab("active"); setCategory("all"); }}>
            进行中 <span>{activeCount}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === "completed"} className={tab === "completed" ? "active" : ""} onClick={() => { setTab("completed"); setCategory("all"); }}>
            已完成 <span>{completedCount}</span>
          </button>
        </div>

        <div className="task-center-toolbar">
          <label className="task-center-search">
            <span>搜索</span>
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="任务编号、名称、剧集或分镜" />
            {query && <button type="button" aria-label="清除搜索" onClick={() => setQuery("")}>×</button>}
          </label>
          <div className="task-center-type-tabs" role="tablist" aria-label="任务类型">
            <button type="button" className={category === "all" ? "active" : ""} onClick={() => setCategory("all")}>全部 <span>{tabEntries.length}</span></button>
            {TASK_CENTER_CATEGORIES.map((item) => (
              <button key={item.id} type="button" className={category === item.id ? "active" : ""} disabled={!categoryCounts.get(item.id)} onClick={() => setCategory(item.id)}>
                {item.short} <span>{categoryCounts.get(item.id) ?? 0}</span>
              </button>
            ))}
          </div>
        </div>

        {error && <div className="task-center-error"><strong>任务数据同步失败</strong><span>{error}</span><button type="button" onClick={() => void load(true)}>重试</button></div>}
        {loading && entries.length === 0 && <div className="task-center-empty"><strong>正在读取后台任务</strong><span>稍候，正在连接本机任务队列。</span></div>}
        {!loading && groupedEntries.length === 0 && (
          <div className="task-center-empty">
            <strong>{query ? "没有匹配的任务" : tab === "active" ? "当前没有进行中的任务" : "还没有完成记录"}</strong>
            <span>{query ? "可尝试任务编号、剧集名称或任务类型。" : tab === "active" ? "新任务启动后会自动出现在这里。" : "任务完成、失败或取消后会保存在此页。"}</span>
          </div>
        )}

        <div className="task-center-groups">
          {groupedEntries.map((group) => (
            <section key={group.id} className="task-center-group">
              <header className="task-center-group-head">
                <div><span className={`task-center-category-mark ${group.id}`} /> <h2>{group.label}</h2></div>
                <span>{group.entries.length} 项</span>
              </header>
              <div className="task-center-list">
                {group.entries.map((entry) => (
                  <article key={entry.key} className={`task-center-row is-${entry.status}`}>
                    <div className="task-center-status-rail" aria-hidden="true" />
                    <div className="task-center-row-main">
                      <div className="task-center-row-head">
                        <strong>{entry.title}</strong>
                        {entry.pinned && <span className="job-priority-badge">已置顶优先</span>}
                        <span className={`task-center-status ${entry.status}`}>{taskCenterStatusLabel(entry.status)}</span>
                      </div>
                      <div className="task-center-target">{entry.target}</div>
                      <div className="task-center-row-meta">
                        <button className="task-center-id" type="button" title="复制任务编号" onClick={() => void copyTaskId(entry.id)}>
                          <span>任务编号</span> {entry.id} <i>{copiedId === entry.id ? "已复制" : "复制"}</i>
                        </button>
                        {entry.meta.map((value, index) => <span key={`${value}:${index}`}>{value}</span>)}
                        <time dateTime={entry.finishedAt ?? entry.createdAt}>{entry.finishedAt ? "完成 " : "创建 "}{taskCenterTime(entry.finishedAt ?? entry.createdAt)}</time>
                      </div>
                      {entry.progress !== null && (entry.status === "queued" || entry.status === "running") && (
                        <div className="task-center-progress"><span style={{ width: `${Math.max(2, Math.min(100, Math.round(entry.progress * 100)))}%` }} /><small>{Math.round(entry.progress * 100)}%</small></div>
                      )}
                      {entry.error && <div className="task-center-row-error"><strong>失败原因</strong><span>{entry.error}</span></div>}
                    </div>
                    <div className="task-center-row-actions">
                      {entry.status === "queued" && entry.priorityKind && (
                        <button type="button" className={`task-center-priority${entry.pinned ? " is-pinned" : ""}`} disabled={prioritizingIds.has(entry.key)} onClick={() => void togglePriority(entry)}>
                          {prioritizingIds.has(entry.key) ? "调整中…" : entry.pinned ? "取消置顶" : "置顶优先"}
                        </button>
                      )}
                      {(entry.job?.status === "queued" || entry.job?.queuePending) && (
                        <button type="button" className="task-center-cancel" disabled={cancellingIds.has(entry.id)} onClick={() => void cancelJob(entry.job!)}>
                          {cancellingIds.has(entry.id) ? "取消中…" : "取消排队"}
                        </button>
                      )}
                      {entry.href && <a href={entry.href}>{entry.action}<span aria-hidden="true">›</span></a>}
                    </div>
                  </article>
                ))}
              </div>
            </section>
          ))}
        </div>
      </section>
    </div>
  );
}

function Crumbs({ items }: { items: { label: string; href?: string }[] }) {
  return (
    <div className="crumbs">
      {items.map((item, i) => (
        <span key={i}>
          {i > 0 && " / "}
          {item.href ? <a href={item.href}>{item.label}</a> : <span>{item.label}</span>}
        </span>
      ))}
    </div>
  );
}

// ── 漫剧列表 ──────────────────────────────────────────────────────
function StudioHero() {
  return (
    <section className="studio-hero">
      <div className="studio-hero__copy">
        <span className="studio-hero__eyebrow">星火内核</span>
        <h1>从第一句剧情，<br />到每一帧宇宙。</h1>
        <p>剧本、分镜、资产、生成与总装，现在汇入同一条创作链路。</p>
        <div className="studio-hero__actions">
          <a className="primary hero-cta" href="#/assembly">查看总装成片</a>
          <a className="hero-link" href="#/assets">浏览资产库</a>
        </div>
      </div>
      <figure className="studio-hero__visual">
        <img src="/starforge-hero.png" alt="创作者在星舰蓝图与分镜画面前制作漫剧" />
      </figure>
    </section>
  );
}

function DramaList() {
  const { data, error, reload } = useAsync(() => api.dramas(), []);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");

  const create = async () => {
    if (!title.trim()) return;
    setBusy(true); setLocalError("");
    try { await api.createDrama(title.trim()); setTitle(""); reload(); }
    catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  return (
    <>
      <StudioHero />
      <section className="studio-projects">
        <div className="studio-section-title">
          <div>
            <h2>正在创作</h2>
            <p>选择一部漫剧，继续推进剧集、分镜与成片。</p>
          </div>
          <span>{data?.dramas.length ?? 0} 个项目</span>
        </div>
      <div className="project-create">
        <h3>开启一部新漫剧</h3>
        <div className="row">
          <input value={title} placeholder="漫剧标题" onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void create(); }} />
          <button className="primary" onClick={() => void create()} disabled={busy || !title.trim()}>创建</button>
        </div>
        <ErrorLine text={localError} />
      </div>
      <ErrorLine text={error} />
      {data && data.dramas.length === 0 && <div className="empty">还没有漫剧。从一个标题开始，让它长成完整的故事。</div>}
      <div className="project-grid">
        {data?.dramas.map((d) => (
          <a className="project-card" key={d.id} href={`#/drama/${d.id}`}>
            <span className="project-card__kicker">漫剧项目</span>
            <h3>{d.title}</h3>
            <p>{d.description || "还没有简介。进入项目后，从剧集和分镜开始构建。"}</p>
            <span className="project-card__meta">最近更新 {d.updatedAt.slice(0, 10)}</span>
          </a>
        ))}
      </div>
      </section>
    </>
  );
}

// ── 剧集导入 ──────────────────────────────────────────────────────
function EpisodeImportPanel({ dramaId, onDone }: { dramaId: string; onDone: () => void }) {
  const [fileName, setFileName] = useState("");
  const [document, setDocument] = useState<unknown>(null);
  const [createShots, setCreateShots] = useState(true);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const pickFile = async (file: File | undefined) => {
    if (!file) return;
    setError(""); setPreview(null); setResult(null);
    try {
      const text = await file.text();
      const parsed: unknown = JSON.parse(text);
      setDocument(parsed);
      setFileName(file.name);
    } catch (e) {
      setDocument(null);
      setFileName("");
      setError(`文件不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const runPreview = async () => {
    if (!document) return;
    setBusy("preview"); setError(""); setResult(null);
    try {
      const res = await api.previewEpisodeImport(dramaId, document, { createShots });
      setPreview(res.preview);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const runImport = async () => {
    if (!document) return;
    setBusy("import"); setError("");
    try {
      const res = await api.importEpisodes(dramaId, document, { createShots });
      setResult(res.result);
      setPreview(null);
      onDone();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const newOnes = preview?.episodes.filter((e) => !e.exists).length ?? 0;

  return (
    <div className="card" style={{ borderColor: "#3d4453" }}>
      <h2>导入剧集</h2>
      <p className="hint" style={{ marginBottom: 10 }}>
        选择剧集 JSON（例如“第一季80集剧情.json”），可以只导入剧集，也可以同时把剧本按段落拆成分镜。
      </p>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <input type="file" accept=".json,application/json" style={{ maxWidth: 320 }}
          onChange={(e) => void pickFile(e.target.files?.[0])} />
        <label className="hint" style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <input type="checkbox" checked={createShots} style={{ width: "auto" }}
            onChange={(e) => { setCreateShots(e.target.checked); setPreview(null); }} />
          同时按剧本创建分镜
        </label>
        <button disabled={!document || busy !== ""} onClick={() => void runPreview()}>
          {busy === "preview" ? "解析中…" : "预览"}
        </button>
        <button className="primary" disabled={!document || busy !== ""} onClick={() => void runImport()}>
          {busy === "import" ? "导入中…" : "确认导入"}
        </button>
      </div>

      {fileName && <p className="hint mono" style={{ marginTop: 6 }}>已选择：{fileName}</p>}
      <ErrorLine text={error} />

      {result && (
        <div className="err-box" style={{ background: "#12251c", borderColor: "#245c43", color: "#8ef0bf" }}>
          导入完成：新建 {result.episodesCreated} 集、{result.shotsCreated} 个分镜
          {result.skippedEpisodes.length > 0 && `；跳过已存在的 ${result.skippedEpisodes.length} 集`}
        </div>
      )}

      {preview && (
        <div style={{ marginTop: 12 }}>
          <div className="row" style={{ flexWrap: "wrap", gap: 14 }}>
            <span><strong>{newOnes}</strong> 集将新建</span>
            <span><strong>{preview.summary.shots}</strong> 个分镜</span>
            <span>总时长约 <strong>{Math.round(preview.summary.totalDurationMs / 60000)}</strong> 分钟</span>
            {preview.summary.alreadyExists.length > 0 && (
              <span className="tag warn">已存在 {preview.summary.alreadyExists.length} 集，将跳过</span>
            )}
          </div>
          {preview.summary.warnings.map((w, i) => (
            <p className="hint" key={i} style={{ color: "#e5b567", marginTop: 6 }}>⚠ {w}</p>
          ))}
          <div style={{ maxHeight: 220, overflowY: "auto", marginTop: 10, borderTop: "1px solid var(--line)" }}>
            {preview.episodes.slice(0, 30).map((e) => (
              <div className="job" key={e.code}>
                <span>
                  <span className="code">{e.code}</span>
                  {e.title}
                  <span className="hint" style={{ marginLeft: 8 }}>{e.seasonLabel}</span>
                </span>
                <span className="meta">
                  {e.shotCount} 镜 · {Math.round(e.durationMs / 1000)} 秒
                  {e.exists && <span className="tag warn" style={{ marginLeft: 8 }}>已存在</span>}
                </span>
              </div>
            ))}
            {preview.episodes.length > 30 && (
              <p className="hint" style={{ padding: "8px 0" }}>
                … 还有 {preview.episodes.length - 30} 集未显示
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ── 单部漫剧：剧集 ────────────────────────────────────────────────
function DramaView({ dramaId }: { dramaId: string }) {
  const { data, error, reload } = useAsync(() => api.drama(dramaId), [dramaId]);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  const [showImport, setShowImport] = useState(false);

  useEffect(() => {
    const refresh = () => reload();
    window.addEventListener("starforge:assembly-status-changed", refresh);
    return () => window.removeEventListener("starforge:assembly-status-changed", refresh);
  }, [reload]);

  const create = async () => {
    if (!title.trim()) return;
    setBusy(true); setLocalError("");
    try { await api.createEpisode(dramaId, title.trim()); setTitle(""); reload(); }
    catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  return (
    <>
      <Crumbs items={[{ label: "漫剧", href: "#/dramas" }, { label: data?.drama.title ?? "…" }]} />
      <h1>{data?.drama.title ?? "载入中"}</h1>
      <p className="sub">{data?.drama.description || "还没有简介"}</p>

      <div className="card">
        <div className="between" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>画面比例</h2>
          <span className="hint">全剧统一，视频与关键帧总图都用它</span>
        </div>
        <div className="row">
          <select value={data?.drama.aspectRatio ?? "3:4"} style={{ maxWidth: 200 }}
            disabled={!data}
            onChange={(e) => void api.updateDrama(dramaId, { aspectRatio: e.target.value }).then(reload)}>
            <option value="3:4">3:4 竖屏（推荐 · 给发布页功能区留空间）</option>
            <option value="9:16">9:16 竖屏（全屏竖版）</option>
            <option value="1:1">1:1 方形</option>
            <option value="4:3">4:3 横向</option>
            <option value="16:9">16:9 横向</option>
          </select>
          <span className="hint">
            发布到短视频平台时，3:4 比 9:16 更安全，上下会留出评论/点赞等 UI 的位置，
            9:16 容易被平台界面压掉内容。
          </span>
        </div>
        <label className="row" style={{ marginTop: 12, cursor: data ? "pointer" : "default" }}>
          <input type="checkbox" style={{ width: "auto" }}
            checked={data?.drama.faceGridEnabled ?? false}
            disabled={!data}
            onChange={(e) => void api.updateDrama(dramaId, { faceGridEnabled: e.target.checked }).then(reload)} />
          <span>
            <strong>生视频前启用人脸井字预处理</strong>
            <span className="hint" style={{ display: "block", marginTop: 2 }}>
              只处理送入视频 API 的临时参考图：正脸加局部井字，侧脸跳过；原始资产和界面图片不变。
            </span>
          </span>
        </label>
      </div>

      <div className="card">
        <div className="between" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>新建剧集</h2>
          <button className="ghost" onClick={() => setShowImport((v) => !v)}>
            {showImport ? "收起导入" : "导入剧集"}
          </button>
        </div>
        <div className="row">
          <input value={title} placeholder="例如：第一集" onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void create(); }} />
          <button className="primary" onClick={() => void create()} disabled={busy || !title.trim()}>创建</button>
        </div>
        <ErrorLine text={localError} />
      </div>

      {showImport && <EpisodeImportPanel dramaId={dramaId} onDone={reload} />}

      <ErrorLine text={error} />
      {data && data.episodes.length === 0 && <div className="empty">还没有剧集，可以手动新建，也可以导入。</div>}
      <div className="list">
        {data?.episodes.map((ep) => (
          <a className="item" key={ep.id} href={`#/episode/${ep.id}`}
            title={ep.assemblyComplete ? "该集总装已完成" : undefined}>
            <span className="episode-complete-label">
              {ep.assemblyComplete && <span className="asset-complete-dot" aria-label="总装已完成" />}
              <span><span className="code">{ep.code}</span>{ep.title}</span>
            </span>
            <span className="meta">
              {ep.seasonLabel && <span className="tag" style={{ marginRight: 8 }}>{ep.seasonLabel}</span>}
              第 {ep.ord} 集
              {ep.durationMs > 0 && ` · 原标注 ${Math.round(ep.durationMs / 1000)} 秒`}
            </span>
          </a>
        ))}
      </div>
    </>
  );
}
// ── 大图查看器 ────────────────────────────────────────────────────
/**
 * 点开看原图，方便做批准/驳回决策。
 * 缩略图网格为了排布整齐会限制宽度，但看细节必须看原图。
 * Esc 或点背景关闭。
 */
function Lightbox({ url, kind, title, meta, actions, onClose }: {
  url: string;
  kind: string;
  title: string;
  meta?: string;
  actions?: ReactNode;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="lightbox" onClick={onClose} role="dialog" aria-modal="true">
      {kind === "video" ? (
        <video className="lightbox-media" src={url} controls autoPlay loop
          onClick={(e) => e.stopPropagation()} />
      ) : (
        <img className="lightbox-media" src={url} alt={title}
          onClick={(e) => e.stopPropagation()} />
      )}
      <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox-meta">
          <strong>{title}</strong>
          {meta ? ` · ${meta}` : ""}
        </div>
        <div className="row" style={{ gap: 8 }}>
          {actions}
          <button className="ghost" onClick={onClose}>关闭（Esc）</button>
        </div>
      </div>
    </div>
  );
}

// ── 资产库 ────────────────────────────────────────────────────────
const KIND_LABEL: Record<string, string> = {
  "visual-system": "全局 · 视觉母系统",
  character: "人物",
  location: "场景",
  prop: "道具",
};
const ITEM_TYPE_LABEL: Record<string, string> = {
  "style-master": "视觉母系统",
  "identity-face": "面部身份锚点",
  "stage-outfit": "服装造型",
  "location-master": "空间身份锚点",
  "prop-master": "道具形制锚点",
};
const ASSET_CATEGORY_META: Record<AssetCategory, { label: string; description: string; kind: AssetItem["kind"] }> = {
  "visual-system": { label: "视觉母系统", description: "全剧共享的色彩、材质与风格基准", kind: "visual-system" },
  "character-main": { label: "主要角色", description: "贯穿主线，需要长期保持身份一致", kind: "character" },
  "character-supporting": { label: "剧情配角", description: "承担明确剧情功能，可能跨集复用", kind: "character" },
  "character-one-off": { label: "一次性角色", description: "只在少量镜头或单集短暂出现", kind: "character" },
  "location-core": { label: "核心场景", description: "故事主舞台，需要稳定空间规则", kind: "location" },
  "location-recurring": { label: "常驻场景", description: "多集或多个段落反复出现", kind: "location" },
  "location-one-off": { label: "临时场景", description: "只服务单集或单段剧情", kind: "location" },
  "prop-key": { label: "关键道具", description: "推动剧情或承载关键信息", kind: "prop" },
  "prop-recurring": { label: "常用道具", description: "跨镜头复用，需要统一形制", kind: "prop" },
  "prop-one-off": { label: "一次性道具", description: "仅在单个场景短暂出现", kind: "prop" },
};
const CATEGORY_ORDER = Object.keys(ASSET_CATEGORY_META) as AssetCategory[];
const categoryOptionsFor = (kind: string) => CATEGORY_ORDER.filter((category) => ASSET_CATEGORY_META[category].kind === kind);
const categoryLabel = (category: string | undefined) =>
  category && category in ASSET_CATEGORY_META ? ASSET_CATEGORY_META[category as AssetCategory].label : "未分类";
const STATUS_LABEL: Record<string, string> = {
  draft: "草稿",
  generating: "生成中",
  generated: "待审",
  approved: "已批准",
  archived: "已废弃",
};
const statusClass = (s: string) =>
  s === "approved" ? "ok" : s === "generated" ? "accent" : s === "generating" ? "warn" : s === "archived" ? "err" : "";

/** 资产库首页：按种类分组列出该漫剧的资产（含全局视觉母系统） */
function AssetLibraryView() {
  const dramas = useAsync(() => api.dramas(), []);
  const [dramaId, setDramaId] = useState(() => localStorage.getItem("kernel.dramaId") ?? "");
  const [kind, setKind] = useState("");
  const [category, setCategory] = useState("");
  const [onlyPending, setOnlyPending] = useState(false);
  const [query, setQuery] = useState("");

  // 记忆上次选的漫剧；若它已被删除则回落到第一个，避免选中不存在的 id 导致列表空白
  useEffect(() => {
    const list = dramas.data?.dramas ?? [];
    if (list.length === 0) return;
    const stillExists = list.some((d) => d.id === dramaId);
    if (!dramaId || !stillExists) {
      const next = list[0].id;
      setDramaId(next);
      localStorage.setItem("kernel.dramaId", next);
    }
  }, [dramas.data, dramaId]);

  const { data, error, reload } = useAsync(
    () => (dramaId ? api.assetItems(dramaId) : Promise.resolve({ items: [] as AssetItem[] })),
    [dramaId],
  );

  useEffect(() => {
    if (category && kind && ASSET_CATEGORY_META[category as AssetCategory]?.kind !== kind) setCategory("");
  }, [kind, category]);

  const filteredItems = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase("zh-CN");
    return (data?.items ?? []).filter((item) => {
      if (kind && item.kind !== kind) return false;
      if (category && item.category !== category) return false;
      if (onlyPending && item.status === "approved") return false;
      if (keyword && !`${item.uid} ${item.title} ${item.entityName}`.toLocaleLowerCase("zh-CN").includes(keyword)) return false;
      return true;
    });
  }, [data, kind, category, onlyPending, query]);

  const grouped = useMemo(() => {
    const map = new Map<string, Map<string, AssetItem[]>>();
    for (const item of filteredItems) {
      const categories = map.get(item.kind) ?? new Map<string, AssetItem[]>();
      const list = categories.get(item.category) ?? [];
      list.push(item);
      categories.set(item.category, list);
      map.set(item.kind, categories);
    }
    return map;
  }, [filteredItems]);

  const setDrama = (id: string) => {
    setDramaId(id);
    localStorage.setItem("kernel.dramaId", id);
  };

  const allItems = data?.items ?? [];
  const approvedCount = allItems.filter((item) => item.status === "approved").length;
  const pendingCount = allItems.length - approvedCount;
  const availableCategories = kind ? categoryOptionsFor(kind) : CATEGORY_ORDER;

  return (
    <>
      <header className="asset-library-head">
        <div>
          <span className="section-eyebrow">制作资产中枢</span>
          <h1>资产库</h1>
          <p className="sub">按种类、业务分类与实体维护视觉锚点。AI 挂载会沿用同一套分类，减少找错和重复创建。</p>
        </div>
        <div className="asset-library-metrics" aria-label="资产库统计">
          <span><strong>{allItems.length}</strong><small>资产条目</small></span>
          <span><strong>{approvedCount}</strong><small>已批准</small></span>
          <span className={pendingCount ? "needs-attention" : ""}><strong>{pendingCount}</strong><small>待处理</small></span>
        </div>
      </header>

      <section className="asset-filter-bar" aria-label="资产筛选">
        <label className="asset-filter-field asset-filter-field--project">
          <span>当前漫剧</span>
          <select value={dramaId} onChange={(e) => setDrama(e.target.value)}>
            {(dramas.data?.dramas ?? []).map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
          </select>
        </label>
        <label className="asset-filter-field">
          <span>二级分类</span>
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">全部种类</option>
            {Object.entries(KIND_LABEL).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </label>
        <label className="asset-filter-field">
          <span>三级分类</span>
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">全部业务分类</option>
            {availableCategories.map((value) => (
              <option key={value} value={value}>{ASSET_CATEGORY_META[value].label}</option>
            ))}
          </select>
        </label>
        <label className="asset-filter-field asset-filter-field--search">
          <span>快速查找</span>
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="名称、标题或 UID" />
        </label>
        <label className={`pending-toggle${onlyPending ? " active" : ""}`}>
          <input type="checkbox" checked={onlyPending} onChange={(e) => setOnlyPending(e.target.checked)} />
          <span>只看待处理</span>
        </label>
        <button className="asset-refresh" onClick={reload} title="刷新资产库">↻</button>
      </section>

      <div className="asset-taxonomy-strip" aria-label="三级分类概览">
        {availableCategories.map((value) => {
          const meta = ASSET_CATEGORY_META[value];
          const count = allItems.filter((item) => item.category === value).length;
          return (
            <button key={value} className={category === value ? "active" : ""}
              onClick={() => setCategory((current) => current === value ? "" : value)}>
              <span>{meta.label}</span><strong>{count}</strong>
            </button>
          );
        })}
      </div>

      <ErrorLine text={error} />
      {grouped.size === 0 && (
        <div className="empty">当前条件下没有资产。可以清除筛选，或从剧集页让 AI 分析并创建资产清单。</div>
      )}

      {[...grouped.entries()].map(([k, categories]) => (
        <section className="asset-kind-section" key={k}>
          <header>
            <div><span className="asset-kind-index">{String([...grouped.keys()].indexOf(k) + 1).padStart(2, "0")}</span><h2>{KIND_LABEL[k] ?? k}</h2></div>
            <span>{[...categories.values()].reduce((total, items) => total + items.length, 0)} 条</span>
          </header>
          <div className="asset-category-grid">
            {[...categories.entries()].sort((a, b) => CATEGORY_ORDER.indexOf(a[0] as AssetCategory) - CATEGORY_ORDER.indexOf(b[0] as AssetCategory)).map(([categoryKey, items]) => {
              const meta = ASSET_CATEGORY_META[categoryKey as AssetCategory];
              return (
                <article className="asset-category-panel" key={categoryKey}>
                  <div className="asset-category-title">
                    <div><h3>{meta?.label ?? categoryKey}</h3><p>{meta?.description ?? "业务分类"}</p></div>
                    <span>{items.length}</span>
                  </div>
                  <div className="asset-rows">
                    {items.map((item) => (
                      <a
                        className={`asset-row${item.approvedAssetId ? " has-preferred" : ""}`}
                        key={item.id}
                        href={`#/asset/${item.id}`}
                        title={item.approvedAssetId ? "已有优选结果" : undefined}
                      >
                        <span className="asset-row__identity">
                          <span className="code mono">{item.uid}</span>
                          <span className="asset-row__title">
                            {item.approvedAssetId && <span className="asset-complete-dot" aria-label="已有优选结果" />}
                            <strong>{item.title}</strong>
                          </span>
                          <small>{ITEM_TYPE_LABEL[item.itemType] ?? item.itemType}{item.variant !== "A" && ` · 变体 ${item.variant}`}</small>
                        </span>
                        <span className="asset-row__state">
                          {item.rejectionCount ? <span className="tag warn">规避 {item.rejectionCount} 条</span> : null}
                          <span className={`tag ${statusClass(item.status)}`}>{STATUS_LABEL[item.status] ?? item.status}</span>
                        </span>
                      </a>
                    ))}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      ))}
    </>
  );
}

/**
 * 实体视图：一个角色的全部资产集中在一页。
 * 林见星 → 面部锚点 + 全身造型 + 后续的表演边界等等。
 * 审批时不用在几十条平铺列表里翻找。
 */
function EntityView({ kind, code }: { kind: string; code: string }) {
  const dramas = useAsync(() => api.dramas(), []);
  const [dramaId] = useState(() => localStorage.getItem("kernel.dramaId") ?? "");
  const { data, error } = useAsync(
    () => (dramaId ? api.assetItems(dramaId, { kind }) : Promise.resolve({ items: [] as AssetItem[] })),
    [dramaId, kind],
  );

  const items = (data?.items ?? []).filter((i) => (i.entityCode || i.entityName) === code);
  const entityName = items[0]?.entityName ?? code;
  const approved = items.filter((i) => i.status === "approved").length;
  const entityCategory = items[0]?.category;

  return (
    <>
      <Crumbs items={[
        { label: "资产库", href: "#/assets" },
        { label: KIND_LABEL[kind] ?? kind, href: "#/assets" },
        ...(entityCategory ? [{ label: categoryLabel(entityCategory), href: "#/assets" }] : []),
        { label: entityName },
      ]} />
      <h1>{entityName}</h1>
      <p className="sub">
        {entityCategory ? `${categoryLabel(entityCategory)} · ` : ""}共 {items.length} 个条目 · 已批准 {approved} · 待处理 {items.length - approved}
      </p>
      <ErrorLine text={error} />

      {items.length === 0 && <div className="empty">该实体下没有资产条目。</div>}

      <div className="list">
        {items.map((i) => (
          <a className="item" key={i.id} href={`#/asset/${i.id}`} title={i.approvedAssetId ? "已有优选结果" : undefined}>
            <span>
              {i.approvedAssetId && <span className="asset-complete-dot asset-complete-dot--inline" aria-label="已有优选结果" />}
              <span className="code mono">{i.uid}</span>
              <span style={{ marginLeft: 8 }}>{i.title}</span>
              <span className="hint" style={{ marginLeft: 8 }}>
                {ITEM_TYPE_LABEL[i.itemType] ?? i.itemType}
                {i.variant !== "A" && ` · 变体 ${i.variant}`} · {i.aspectRatio}
              </span>
            </span>
            <span className="row" style={{ gap: 8 }}>
              {(i.dependencies ?? []).length > 0 && (
                <span className="hint">
                  依赖 {(i.dependencies ?? []).map((d) => d.upstream?.status === "approved" ? "✓" : "○").join("")}
                </span>
              )}
              {i.rejectionCount ? <span className="tag warn">规避 {i.rejectionCount} 条</span> : null}
              <span className={`tag ${statusClass(i.status)}`}>{STATUS_LABEL[i.status] ?? i.status}</span>
            </span>
          </a>
        ))}
      </div>
    </>
  );
}

/** 单个资产条目详情：依赖、候选图、批准/驳回、"需避免"清单 */
function AssetItemDetail({ itemId, reviewJobId }: { itemId: string; reviewJobId?: string }) {
  const { data, error, reload } = useAsync(() => api.assetItem(itemId), [itemId]);
  const imageProfiles = useAsync(() => api.profilesByCapability("image"), []);
  const textProfiles = useAsync(() => api.profilesByCapability("text"), []);
  const [prompt, setPrompt] = useState("");
  const [negativePrompt, setNegativePrompt] = useState("");
  const [assetCategory, setAssetCategory] = useState<AssetCategory>("character-supporting");
  const [imageProfileId, setImageProfileId] = useEnginePreference("kernel.engine.asset-candidate.image", "image-codex-local");
  const [briefProfileId, setBriefProfileId] = useEnginePreference("kernel.engine.asset-brief.text", "text-codex-local");
  const [assetBrief, setAssetBrief] = useState<AssetDesignBrief | null>(null);
  const [briefJob, setBriefJob] = useState<string | null>(null);
  const [briefNote, setBriefNote] = useState("");
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const [localError, setLocalError] = useState("");
  const [rejecting, setRejecting] = useState<AssetCandidate | null>(null);
  const [reason, setReason] = useState("");
  const [viewing, setViewing] = useState<AssetCandidate | null>(null);
  const [unapproving, setUnapproving] = useState(false);
  const [unapproveReason, setUnapproveReason] = useState("");
  const loaded = useRef("");
  const restoredBriefJob = useRef("");
  const briefReviewRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (data && loaded.current !== data.item.id) {
      setPrompt(data.item.prompt);
      setNegativePrompt(data.item.negativePrompt);
      setAssetCategory(data.item.category);
      setAssetBrief(null);
      setBriefJob(null);
      setBriefNote("");
      restoredBriefJob.current = "";
      loaded.current = data.item.id;
    }
  }, [data]);

  const item = data?.item;
  const selectedImageProfile = (imageProfiles.data?.profiles ?? []).find((profile) => profile.id === imageProfileId);
  const imageUsesCodex = selectedImageProfile?.adapter === "codex-image-agent" || imageProfileId === "image-codex-local";
  const selectedBriefProfile = (textProfiles.data?.profiles ?? []).find((profile) => profile.id === briefProfileId);
  const briefUsesCodex = selectedBriefProfile?.adapter === "codex-agent" || briefProfileId === "text-codex-local";
  const hasActiveJob = data?.candidates.some(() => false) ?? false;
  useEffect(() => {
    if (item?.status === "generating" || hasActiveJob) {
      const timer = setInterval(reload, 2000);
      return () => clearInterval(timer);
    }
  }, [item?.status, hasActiveJob, reload]);

  const save = async () => {
    setBusy("save"); setLocalError(""); setNote("");
    try {
      const patch: Record<string, unknown> = { prompt, negativePrompt, category: assetCategory };
      if (assetBrief && item) {
        let currentSpec: Record<string, unknown> = {};
        try { currentSpec = JSON.parse(item.specJson || "{}") as Record<string, unknown>; } catch { currentSpec = {}; }
        patch.specJson = JSON.stringify({
          ...currentSpec,
          aiDesignBrief: assetBrief,
          aiDesignProfile: assetBrief.profileLabel ?? selectedBriefProfile?.label ?? "自动选型",
          aiDesignUpdatedAt: new Date().toISOString(),
        });
      }
      await api.updateAssetItem(itemId, patch);
      setNote(assetBrief ? "AI 资产设定已审核并保存" : "已保存");
      setAssetBrief(null);
      reload();
    } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const acceptBriefResult = useCallback((result: AssetDesignBrief, message: string) => {
    setAssetBrief(result);
    setPrompt(result.prompt);
    setNegativePrompt(result.negativePrompt);
    setBriefNote(message);
    window.requestAnimationFrame(() => briefReviewRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }));
  }, []);

  const designBrief = async () => {
    setBusy("brief"); setLocalError(""); setBriefNote(""); setAssetBrief(null);
    try {
      const result = await api.designAssetBrief(itemId, briefProfileId || undefined);
      if (result.mode === "background") {
        setBriefJob(result.job.id);
        setBriefNote(`已交给「${result.job.profileLabel}」在后台完善资产设定。`);
        window.dispatchEvent(new CustomEvent<Job>("starforge:job-created", { detail: result.job }));
      } else {
        acceptBriefResult(result.result, `「${result.result.profileLabel ?? "AI 引擎"}」已生成资产设定，请审核后保存。`);
      }
    } catch (e) {
      setLocalError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  useEffect(() => {
    if (!briefJob) return;
    let active = true;
    const poll = async () => {
      try {
        const task = await api.assetBriefTask(itemId, briefJob);
        if (!active) return;
        if (task.status === "queued" || task.status === "running") {
          setBriefNote(task.status === "queued" ? "资产设定任务正在排队。" : "AI 正在结合视觉母系统、相关分镜与上游资产完善设定。 ");
          return;
        }
        if (task.status === "retrying") {
          setBriefJob(task.job.id);
          setBriefNote(task.note ?? "首轮结果未通过校验，正在自动修正。 ");
          return;
        }
        setBriefJob(null);
        if (task.status === "succeeded" && task.result) {
          acceptBriefResult(task.result, `「${task.result.profileLabel ?? task.job.profileLabel}」已生成资产设定，请审核后保存。`);
          return;
        }
        setLocalError(task.error?.message ?? "资产设定任务没有返回可用结果");
      } catch (e) {
        if (!active) return;
        setBriefJob(null);
        setLocalError(e instanceof Error ? e.message : String(e));
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, [briefJob, itemId, acceptBriefResult]);

  // “去审核”可能从任意页面进入。等资产基础数据完成初始化后，再直接恢复任务结果；
  // 否则首次加载时，上面的初始化 effect 会把刚恢复的审核 state 清空。
  useEffect(() => {
    if (!reviewJobId || !data?.item.id || restoredBriefJob.current === reviewJobId) return;
    restoredBriefJob.current = reviewJobId;
    let active = true;
    setBriefNote("正在恢复待审核的资产设定任务…");
    setLocalError("");

    api.assetBriefTask(itemId, reviewJobId)
      .then((task) => {
        if (!active) return;
        if (task.status === "queued" || task.status === "running" || task.status === "retrying") {
          setBriefJob(task.job.id);
          setBriefNote(task.note ?? "已恢复资产设定任务，正在等待最终结果。");
          return;
        }
        setBriefJob(null);
        if (task.status === "succeeded" && task.result) {
          acceptBriefResult(
            task.result,
            `已恢复「${task.result.profileLabel ?? task.job.profileLabel}」完成的资产设定。请审核后点击“保存设定”。`,
          );
          return;
        }
        setLocalError(task.error?.message ?? "资产设定任务没有返回可审核结果");
      })
      .catch((e: unknown) => {
        if (!active) return;
        setBriefJob(null);
        setLocalError(e instanceof Error ? e.message : String(e));
      });

    return () => { active = false; };
  }, [reviewJobId, data?.item.id, itemId, acceptBriefResult]);

  const generate = async () => {
    setBusy("gen"); setLocalError(""); setNote("");
    try {
      const res = await api.generateAssetItem(itemId, { profileId: imageProfileId || undefined });
      if (res.job) {
        window.dispatchEvent(new CustomEvent<Job>("starforge:job-created", { detail: res.job }));
      }
      if (res.error) {
        setLocalError(res.error.message);
        return;
      }
      setNote(
        `${res.job?.profileLabel ? `已通过「${res.job.profileLabel}」发起生成` : "已发起生成"}` +
          `${res.referenceCount ? `（自动引用 ${res.referenceCount} 张上游已批准资产）` : ""}` +
          `${res.avoidCount ? `，本次规避 ${res.avoidCount} 条历史问题` : ""}`,
      );
      reload();
    } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const approve = async (assetId: string) => {
    setLocalError(""); setNote("");
    try { await api.approveAssetItem(itemId, assetId); setNote("已批准为正式版"); reload(); }
    catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
  };

  const doReject = async () => {
    if (!rejecting) return;
    setLocalError("");
    try {
      await api.rejectAssetItem(itemId, rejecting.id, reason);
      setRejecting(null);
      setReason("");
      setNote("已驳回；理由已加入「需避免」，下次生成会自动带上");
      reload();
    } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
  };

  const cancelRejections = async (rejections: Rejection[]) => {
    if (rejections.length === 0) return;
    setLocalError("");
    setNote("");
    try {
      await Promise.all(rejections.map((rejection) => api.resolveRejection(rejection.id, true)));
      setNote("已取消驳回；候选恢复为可审核状态，原驳回理由保留在历史记录中");
      reload();
    } catch (e) {
      setLocalError(e instanceof Error ? e.message : String(e));
    }
  };

  const doUnapprove = async () => {
    setLocalError("");
    try {
      await api.unapproveAssetItem(itemId, unapproveReason);
      setUnapproving(false);
      setUnapproveReason("");
      setNote("已撤下正式版，回到待审；本次操作已记入审计时间线");
      reload();
    } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
  };

  const activeRejections = (data?.rejections ?? []).filter((r: Rejection) => !r.resolved);
  const resolvedRejections = (data?.rejections ?? []).filter((r: Rejection) => r.resolved);
  const activeRejectionsByAsset = useMemo(() => {
    const map = new Map<string, Rejection[]>();
    for (const rejection of activeRejections) {
      if (!rejection.assetId) continue;
      const list = map.get(rejection.assetId) ?? [];
      list.push(rejection);
      map.set(rejection.assetId, list);
    }
    return map;
  }, [activeRejections]);
  const viewingRejections = viewing ? activeRejectionsByAsset.get(viewing.id) ?? [] : [];

  if (!item) {
    return (
      <>
        <Crumbs items={[{ label: "资产库", href: "#/assets" }, { label: "载入中…" }]} />
        <ErrorLine text={error} />
      </>
    );
  }

  const genOk = data?.generation.ok ?? false;
  const blockedBy = data?.generation.error;
  const hasUnsavedDesign = prompt !== item.prompt || negativePrompt !== item.negativePrompt || assetCategory !== item.category || assetBrief !== null;

  return (
    <>
      <Crumbs items={[{ label: "资产库", href: "#/assets" }, { label: item.uid }]} />
      <div className="between">
        <h1 style={{ marginBottom: 4 }}>{item.title}</h1>
        <span className="row" style={{ gap: 8 }}>
          <span className={`tag ${statusClass(item.status)}`}>{STATUS_LABEL[item.status] ?? item.status}</span>
          {item.status === "approved" && (
            <button className="ghost" onClick={() => { setUnapproving(true); setUnapproveReason(""); }}>
              撤下正式版
            </button>
          )}
        </span>
      </div>
      <p className="sub">
        <span className="mono">{item.uid}</span> · {categoryLabel(item.category)} · {ITEM_TYPE_LABEL[item.itemType] ?? item.itemType} ·
        {" "}{item.entityName} · 变体 {item.variant} · {item.aspectRatio}
        {item.dramaId === null && <span className="tag" style={{ marginLeft: 8 }}>全局共享</span>}
      </p>
      <ErrorLine text={error} />
      <ErrorLine text={localError} />
      {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}

      {/* 依赖 */}
      <div className="card">
        <h2>上游依赖</h2>
        {item.kind === "character" && item.itemType === "stage-outfit" && (
          <p className="prompt-write-note" style={{ marginTop: 0 }}>
            全身造型必须继承同角色的面部锚点。生成时会保留全身造型提示词，并在其后追加面部身份提示词与批准图作为补充约束。
          </p>
        )}
        {data?.dependencies.length === 0 && <p className="hint">没有依赖（可作为根资产）</p>}
        {data?.dependencies.map((d) => (
          <div className="job" key={d.id}>
            <span>
              <span className="tag">{d.role}</span>{" "}
              <a href={`#/asset/${d.dependsOnId}`} style={{ marginLeft: 6 }}>
                <span className="mono">{d.upstream?.uid}</span> {d.upstream?.title}
              </a>
              {d.required && <span className="hint" style={{ marginLeft: 8 }}>必需</span>}
            </span>
            <span className={`tag ${statusClass(d.upstream?.status ?? "")}`}>
              {STATUS_LABEL[d.upstream?.status ?? ""] ?? d.upstream?.status}
            </span>
          </div>
        ))}
      </div>

      {/* 生成 */}
      <div className="card">
        <section ref={briefReviewRef} className={`asset-brief-workflow${assetBrief ? " has-result" : ""}`}>
          <div className="asset-brief-copy">
            <span className="prompt-engine-kicker">AI ASSET DIRECTION</span>
            <strong>AI 完善资产设定</strong>
            <span>统一读取视觉母系统、相关分镜、上游资产和历史驳回；结果先审核，再保存。</span>
          </div>
          <label className="asset-generation-engine asset-brief-engine">
            <span>资产设定引擎</span>
            <select value={briefProfileId} disabled={busy !== "" || briefJob !== null} onChange={(e) => setBriefProfileId(e.target.value)}>
              <option value="">自动选择资产设定引擎</option>
              {(textProfiles.data?.profiles ?? []).map((profile) => (
                <option key={profile.id} value={profile.id} disabled={!profile.enabled || profile.health?.ok === false}>
                  {engineProfileLabel(profile, "asset-brief")}
                  {!profile.enabled || profile.health?.ok === false ? "（不可用）" : ""}
                </option>
              ))}
            </select>
          </label>
          <button className="asset-brief-action" disabled={busy !== "" || briefJob !== null} onClick={() => void designBrief()}>
            {briefJob
              ? "后台完善中…"
              : busy === "brief"
                ? (briefUsesCodex ? "Codex 分析中…" : "AI 分析中…")
                : assetBrief ? "重新生成设定" : "AI 完善设定"}
          </button>
        </section>
        {briefNote && <div className="prompt-write-note">{briefNote}</div>}
        {assetBrief && (
          <div className="asset-brief-result">
            <div className="asset-brief-result-head">
              <strong>待审核资产设定</strong>
              <span>{assetBrief.profileLabel ?? selectedBriefProfile?.label ?? "AI 引擎"}</span>
            </div>
            <div className="asset-brief-grid">
              <div><span>稳定视觉身份</span><p>{assetBrief.visualIdentity}</p></div>
              <div><span>美术方向</span><p>{assetBrief.artDirection}</p></div>
              <div><span>材质与配色</span><p>{assetBrief.materialsAndPalette}</p></div>
              <div><span>氛围边界</span><p>{assetBrief.atmosphere}</p></div>
              <div><span>剧情使用语境</span><p>{assetBrief.usageContext}</p></div>
              <div><span>跨镜一致性</span><p>{assetBrief.consistencyRules.join("；") || "无额外规则"}</p></div>
            </div>
            {assetBrief.warnings.length > 0 && (
              <div className="asset-brief-warnings">{assetBrief.warnings.map((warning) => <span key={warning}>⚠ {warning}</span>)}</div>
            )}
            <p className="asset-brief-review-note">下方正向与负向提示词已填入审核区；确认无误后点击“保存设定”。</p>
          </div>
        )}
        <div className="asset-generation-head">
          <div>
            <span className="prompt-engine-kicker">ASSET GENERATION</span>
            <h2>资产候选生成</h2>
          </div>
          <div className="asset-generation-controls">
            <button disabled={busy !== "" || briefJob !== null || !hasUnsavedDesign} onClick={() => void save()}>
              {busy === "save" ? "保存中…" : assetBrief ? "保存设定" : "保存"}
            </button>
            <label className="asset-generation-engine">
              <span>候选图引擎</span>
              <select value={imageProfileId} disabled={busy !== "" || briefJob !== null || item.status === "generating"} onChange={(e) => setImageProfileId(e.target.value)}>
                <option value="">自动选择资产候选生图引擎</option>
                {!imageProfiles.data?.profiles.some((profile) => profile.id === "image-codex-local") && (
                  <option value="image-codex-local">Codex · 资产候选生图智能体</option>
                )}
                {(imageProfiles.data?.profiles ?? []).map((profile) => (
                  <option key={profile.id} value={profile.id} disabled={!profile.enabled || profile.health?.ok === false}>
                    {engineProfileLabel(profile, "asset-candidate-image")}
                    {!profile.enabled || profile.health?.ok === false ? "（不可用）" : ""}
                  </option>
                ))}
              </select>
            </label>
            <button className="primary" disabled={busy !== "" || briefJob !== null || !genOk || item.status === "generating" || hasUnsavedDesign} onClick={() => void generate()}>
              {item.status === "generating"
                ? (imageUsesCodex ? "Codex 任务执行中…" : "候选生成中…")
                : busy === "gen"
                ? (imageUsesCodex ? "Codex 生图中…" : "生成中…")
                : (imageUsesCodex ? "Codex 生成候选" : "生成候选（1 张）")}
            </button>
          </div>
        </div>
        <div className={`asset-generation-mode${imageUsesCodex ? " is-codex" : ""}`}>
          <span className="prompt-engine-pulse" />
          {imageUsesCodex
            ? "使用当前 Codex 登录态和内置生图能力，任务在本机后台执行，结果自动回写候选区。"
            : imageProfileId
              ? "使用指定 API 生图组合，原有参考图、历史规避与候选审核机制保持不变。"
              : "由系统按优先级自动选择可用生图组合，保持原有生成机制。"}
        </div>
        <label className="asset-category-editor">
          <span>三级分类</span>
          <select value={assetCategory} onChange={(e) => setAssetCategory(e.target.value as AssetCategory)}>
            {categoryOptionsFor(item.kind).map((value) => (
              <option key={value} value={value}>{ASSET_CATEGORY_META[value].label} · {ASSET_CATEGORY_META[value].description}</option>
            ))}
          </select>
        </label>
        <label className="asset-prompt-field">
          <span>正向生图提示词</span>
          <textarea value={prompt} onChange={(e) => {
            setPrompt(e.target.value);
            setAssetBrief((current) => current ? { ...current, prompt: e.target.value } : null);
          }}
            placeholder="描述这个资产的外观：年龄、发型、服装、材质、光线…" />
        </label>
        <label className="asset-prompt-field">
          <span>负向约束</span>
          <textarea className="asset-negative-prompt" value={negativePrompt} onChange={(e) => {
            setNegativePrompt(e.target.value);
            setAssetBrief((current) => current ? { ...current, negativePrompt: e.target.value } : null);
          }}
            placeholder="需要排除的风格、元素、结构错误和不希望出现的内容…" />
        </label>
        {hasUnsavedDesign && (
          <p className="hint" style={{ color: "#e5b567", marginTop: 7 }}>请先保存当前设定，再生成候选，确保实际提交的就是你审核过的版本。</p>
        )}
        {!genOk && blockedBy && (
          <p className="hint" style={{ color: "#e5b567", marginTop: 8 }}>⚠ 暂不能生成：{blockedBy}</p>
        )}
        <p className="hint" style={{ marginTop: 6 }}>
          生成时会自动把<strong>已批准的上游资产</strong>当参考图传入，并带上「需避免」清单。
        </p>
        {data?.isolationBlock && (
          <details style={{ marginTop: 8 }}>
            <summary className="hint" style={{ cursor: "pointer", color: "#e5b567" }}>
              ⚙ 系统会额外附加「画面隔离要求」（防止资产图混入无关内容），点击查看
            </summary>
            <pre className="hint" style={{
              marginTop: 6, paddingLeft: 10, borderLeft: "2px solid var(--line)",
              whiteSpace: "pre-wrap", fontFamily: "inherit", lineHeight: 1.7,
            }}>{data.isolationBlock.trim()}</pre>
          </details>
        )}
      </div>

      {/* 需避免 */}
      {(activeRejections.length > 0 || resolvedRejections.length > 0) && (
        <div className="card">
          <h2>需避免（{activeRejections.length} 条生效）</h2>
          <p className="hint" style={{ marginTop: 0 }}>
            驳回时填的理由。生效中的会在下次生成时追加到提示词末尾。
          </p>
          {activeRejections.map((r: Rejection) => (
            <div className="job" key={r.id}>
              <span>• {r.reason}</span>
              <span className="row" style={{ gap: 6 }}>
                <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                  onClick={() => void api.resolveRejection(r.id, true).then(reload)}>取消驳回</button>
                <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                  onClick={() => void api.deleteRejection(r.id).then(reload)}>删除</button>
              </span>
            </div>
          ))}
          {resolvedRejections.map((r: Rejection) => (
            <div className="job" key={r.id} style={{ opacity: 0.5 }}>
              <span>• {r.reason}（已解决，不再拼进提示词）</span>
              <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                onClick={() => void api.resolveRejection(r.id, false).then(reload)}>恢复驳回</button>
            </div>
          ))}
        </div>
      )}

      {/* 候选图 */}
      <h2>候选产出（{data?.candidates.length ?? 0}）</h2>
      {data?.candidates.length === 0 && <div className="empty">还没有产出，点上面的「生成候选」。</div>}
      {data && data.candidates.length > 0 && (
        <>
        <div className="assets">
          {data.candidates.map((c) => {
            const rejections = activeRejectionsByAsset.get(c.id) ?? [];
            const rejected = rejections.length > 0;
            return (
            <div className={`asset clickable${c.selected ? " selected" : ""}${rejected ? " rejected" : ""}`} key={c.id}>
              <img src={`/api/assets/${c.id}/file`} alt="" title="点击查看原图"
                onClick={() => setViewing(c)} />
              <div className="bar">
                <span>
                  {c.width}×{c.height}
                  {c.bytes ? ` · ${(c.bytes / 1024 / 1024).toFixed(2)}MB` : ""}
                </span>
                {rejected ? (
                  <span className="row" style={{ gap: 4 }}>
                    <span className="tag err">已驳回</span>
                    <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                      onClick={() => void cancelRejections(rejections)}>取消驳回</button>
                    <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                      onClick={() => setViewing(c)}>看原图</button>
                  </span>
                ) : c.selected ? <span>正式版</span> : (
                  <span className="row" style={{ gap: 4 }}>
                    <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                      onClick={() => setViewing(c)}>看原图</button>
                    <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                      onClick={() => void approve(c.id)}>批准</button>
                    <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                      onClick={() => { setRejecting(c); setReason(""); }}>驳回</button>
                  </span>
                )}
              </div>
              {rejected && (
                <div className="hint" style={{ padding: "0 9px 9px", color: "#e5b567", lineHeight: 1.6 }}>
                  驳回理由：{rejections.map((rejection) => rejection.reason).join("；")}
                </div>
              )}
            </div>
            );
          })}
        </div>

        {viewing && (
          <Lightbox
            url={`/api/assets/${viewing.id}/file`}
            kind="image"
            title={item.title}
            meta={`${viewing.width}×${viewing.height} · ${(viewing.bytes / 1024 / 1024).toFixed(2)}MB · ${viewing.selected ? "当前正式版" : "候选"}`}
            actions={viewingRejections.length > 0 ? (
              <button className="primary" onClick={() => void cancelRejections(viewingRejections).then(() => setViewing(null))}>
                取消驳回
              </button>
            ) : viewing.selected ? null : (
              <>
                <button className="primary" onClick={() => { void approve(viewing.id); setViewing(null); }}>
                  批准为正式版
                </button>
                <button onClick={() => { setRejecting(viewing); setReason(""); setViewing(null); }}>
                  驳回
                </button>
              </>
            )}
            onClose={() => setViewing(null)}
          />
        )}
        </>
      )}

      {/* 撤下正式版 */}
      {unapproving && (
        <div className="card" style={{ borderColor: "#5c4a24", marginTop: 12 }}>
          <h2 style={{ marginTop: 0 }}>撤下正式版</h2>
          <p className="hint" style={{ marginTop: 0 }}>
            该条目当前已批准。撤下后回到<strong>待审</strong>，不再被下游引用；
            <strong>理由必填</strong>，并会进入审计时间线。
          </p>
          <textarea value={unapproveReason} onChange={(e) => setUnapproveReason(e.target.value)}
            placeholder="例如：批错了版本 / 需要重新审核 / 与上游设定不符" />
          <div className="row" style={{ marginTop: 10 }}>
            <button className="primary" disabled={!unapproveReason.trim()} onClick={() => void doUnapprove()}>确认撤下</button>
            <button className="ghost" onClick={() => { setUnapproving(false); setUnapproveReason(""); }}>取消</button>
          </div>
        </div>
      )}

      {/* 审计时间线 */}
      {(data?.events?.length ?? 0) > 0 && (
        <div className="card">
          <h2>审计时间线（{data!.events.length}）</h2>
          <p className="hint" style={{ marginTop: 0 }}>
            正式版的每一次批准、撤下与驳回都记在这里，可追溯是谁在什么时候改的。
          </p>
          {data!.events.map((e: AssetEvent) => {
            const label: Record<string, string> = {
              approved: "批准为正式版",
              unapproved: "撤下正式版",
              rejected: "驳回候选",
              rejection_cancelled: "取消驳回",
              rejection_restored: "恢复驳回",
              candidate_deleted: "删除候选",
            };
            const cls = e.action === "approved" ? "ok" : e.action === "unapproved" ? "warn" : "err";
            return (
              <div className="job" key={e.id} style={{ alignItems: "flex-start" }}>
                <span style={{ flex: 1 }}>
                  <span className={`tag ${cls}`}>{label[e.action] ?? e.action}</span>
                  <span className="mono" style={{ marginLeft: 8, fontSize: 12 }}>
                    {e.createdAt.replace("T", " ").slice(0, 19)}
                  </span>
                  <span className="hint" style={{ marginLeft: 8 }}>{e.actor}</span>
                  {e.previousAssetId && e.previousAssetId !== e.assetId && (
                    <span className="hint" style={{ marginLeft: 8 }}>
                      （替换了 {e.previousAssetId}）
                    </span>
                  )}
                  {e.reason && <div className="hint" style={{ marginTop: 4 }}>{e.reason}</div>}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {/* 驳回弹层 */}
      {rejecting && (
        <div className="card" style={{ borderColor: "#5c4a24", marginTop: 12 }}>
          <h2 style={{ marginTop: 0 }}>驳回这张候选图</h2>
          <p className="hint" style={{ marginTop: 0 }}>
            <strong>理由必填</strong>。它会被追加到下次生成的提示词末尾（「需避免」区块），
            避免同一个毛病反复出现。
          </p>
          <textarea value={reason} onChange={(e) => setReason(e.target.value)}
            placeholder="例如：脸型偏圆，与角色设定不符；左手多出一根手指" />
          <div className="row" style={{ marginTop: 10 }}>
            <button className="primary" disabled={!reason.trim()} onClick={() => void doReject()}>确认驳回</button>
            <button className="ghost" onClick={() => { setRejecting(null); setReason(""); }}>取消</button>
          </div>
        </div>
      )}
    </>
  );
}

// ── 剧本原文查看 ──────────────────────────────────────────────────
/**
 * 渲染原始剧本。源数据用 **0-3秒｜冷开场** 这样的行做分段标题，
 * 这里把它还原成有层级的段落，方便和拆出的分镜逐段对照。
 */
function ScriptBody({ text }: { text: string }) {
  const blocks = useMemo(() => {
    const lines = String(text ?? "").split(/\r?\n/);
    const out: { header: string; body: string[] }[] = [];
    let current: { header: string; body: string[] } | null = null;
    for (const raw of lines) {
      const line = raw.trim();
      const m = /^\*\*(.+?)\*\*$/.exec(line);
      if (m) {
        if (current) out.push(current);
        current = { header: m[1], body: [] };
        continue;
      }
      if (!current) current = { header: "", body: [] };
      if (line) current.body.push(line);
    }
    if (current) out.push(current);
    return out;
  }, [text]);

  if (blocks.length === 0) return <p className="hint">（无剧本原文）</p>;
  return (
    <div>
      {blocks.map((b, i) => (
        <div key={i} style={{ marginBottom: 12 }}>
          {b.header && (
            <div className="mono" style={{ color: "var(--accent)", fontSize: 12, marginBottom: 4 }}>
              {b.header}
            </div>
          )}
          {b.body.map((line, j) => (
            <p key={j} style={{ margin: "0 0 3px", lineHeight: 1.75 }}>{line}</p>
          ))}
        </div>
      ))}
    </div>
  );
}

// ── 分镜详情（展开查看 EP 拆镜结果）────────────────────────────────
function ShotDetail({ shot, onSaved }: { shot: Shot; onSaved: () => void }) {
  const spec = useMemo(() => {
    if (!shot.specJson) return null;
    try {
      return JSON.parse(shot.specJson) as ResplitShot;
    } catch {
      return null;
    }
  }, [shot.specJson]);
  const [prompt, setPrompt] = useState(shot.prompt);
  const [keyframePrompt, setKeyframePrompt] = useState(shot.keyframePrompt || spec?.imagePrompt || "");
  const [videoPrompt, setVideoPrompt] = useState(stripClientReferenceManifests(shot.videoPrompt || spec?.videoPrompt || ""));
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    setPrompt(shot.prompt);
    setKeyframePrompt(shot.keyframePrompt || spec?.imagePrompt || "");
    setVideoPrompt(stripClientReferenceManifests(shot.videoPrompt || spec?.videoPrompt || ""));
    setNote("");
    setError("");
  }, [shot.id, shot.prompt, shot.keyframePrompt, shot.videoPrompt, spec?.imagePrompt, spec?.videoPrompt]);

  const dirty =
    prompt !== shot.prompt ||
    keyframePrompt !== (shot.keyframePrompt || spec?.imagePrompt || "") ||
    videoPrompt !== (shot.videoPrompt || spec?.videoPrompt || "");

  const save = async () => {
    setSaving(true); setError(""); setNote("");
    try {
      await api.updateShot(shot.id, { prompt, keyframePrompt, videoPrompt });
      setNote("已保存。后续生图、生视频和 AI 总装都会使用这份最新提示词。");
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ marginTop: 8, paddingLeft: 10, borderLeft: "2px solid var(--line)" }}>
      {spec ? (
        <>
          {spec.logline && (
            <p className="hint" style={{ marginTop: 0 }}><strong>剧情任务：</strong>{spec.logline}</p>
          )}
          {spec.beats?.length > 0 && (
            <div style={{ marginTop: 6 }}>
              <div className="mono" style={{ fontSize: 12, color: "var(--muted)", marginBottom: 3 }}>分段节拍</div>
              {spec.beats.map((b, i) => (
                <div key={i} className="row" style={{ alignItems: "flex-start", gap: 8, marginBottom: 3 }}>
                  <span className="tag" style={{ minWidth: 62, textAlign: "center" }}>{b.startSec}-{b.endSec}s</span>
                  <span style={{ flex: 1, lineHeight: 1.7 }}>{b.action}</span>
                </div>
              ))}
            </div>
          )}
          {spec.dialogue?.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <div className="mono" style={{ fontSize: 12, color: "var(--muted)", marginBottom: 3 }}>台词</div>
              {spec.dialogue.map((d, i) => (
                <p key={i} style={{ margin: "0 0 3px" }}>
                  <span className="tag accent" style={{ marginRight: 6 }}>{d.speaker}</span>
                  「{d.line}」
                  <span className="hint" style={{ marginLeft: 6 }}>{d.startSec}-{d.endSec}s</span>
                </p>
              ))}
            </div>
          )}
          <dl className="kv" style={{ marginTop: 8 }}>
            {spec.firstFrame && (<><dt>首帧</dt><dd>{spec.firstFrame}</dd></>)}
            {spec.performance && (<><dt>可见表演</dt><dd>{spec.performance}</dd></>)}
            {spec.camera && (<><dt>摄影</dt><dd>{spec.camera}</dd></>)}
            {spec.lastFrame && (<><dt>尾帧 / 交接</dt><dd>{spec.lastFrame}</dd></>)}
          </dl>
        </>
      ) : (
        <p className="hint" style={{ marginTop: 6 }}>这个分镜没有结构化拆镜结果，但仍可修改并保存提示词。</p>
      )}

      <div className="card" style={{ marginTop: 10, marginBottom: 0, background: "#12151b" }}>
        <div className="between" style={{ marginBottom: 8 }}>
          <strong>分镜提示词</strong>
          <button className="primary" disabled={saving || !dirty} onClick={() => void save()}>
            {saving ? "保存中…" : "保存并生效"}
          </button>
        </div>
        <label className="assembly-field">基础提示词
          <textarea rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)}
            placeholder="分镜的基础画面与内容描述" />
        </label>
        <label className="assembly-field">关键帧生图提示词
          <textarea rows={6} value={keyframePrompt} onChange={(e) => setKeyframePrompt(e.target.value)}
            placeholder="用于生成关键帧总图的完整提示词" />
        </label>
        <label className="assembly-field">生视频提示词
          <textarea rows={6} value={videoPrompt} onChange={(e) => setVideoPrompt(e.target.value)}
            placeholder="动作、运镜、台词和关键帧区域对应的完整提示词" />
        </label>
        <p className="hint">保存后，下一次生图、生视频会优先使用这里的关键帧/视频提示词；AI 总装导演也会读取最新版本。</p>
        {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}
        {error && <ErrorLine text={error} />}
      </div>
    </div>
  );
}

// ── AI 重新拆分镜（EP 方法论）────────────────────────────────────
function ResplitPanel({ episodeId, episodeLabel, targetSec, onApplied, initialReviewJobId }: {
  episodeId: string;
  episodeLabel: string;
  targetSec: number;
  onApplied: () => void;
  initialReviewJobId?: string;
}) {
  const [minSeconds, setMinSeconds] = useState("10");
  const [maxSeconds, setMaxSeconds] = useState("15");
  const [targetSeconds, setTargetSeconds] = useState("90");
  const [narrativeEnhancement, setNarrativeEnhancement] = useState(true);
  const [profileId, setProfileId] = useEnginePreference("kernel.engine.episode-resplit.text", "text-codex-local");
  const [plan, setPlan] = useState<ResplitPlan | null>(null);
  const [busy, setBusy] = useState(initialReviewJobId ? "codex" : "");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [blocked, setBlocked] = useState<ReplaceBlocked | null>(null);
  const [codexJobId, setCodexJobId] = useState<string | null>(initialReviewJobId ?? null);

  const profiles = useAsync(() => api.profilesByCapability("text"), []);
  const selectedProfile = (profiles.data?.profiles ?? []).find((profile) => profile.id === profileId);
  const usesCodex = selectedProfile?.adapter === "codex-agent";
  const effectiveTargetSeconds = targetSeconds.trim()
    ? Number(targetSeconds)
    : 90;

  const run = async () => {
    // 新生成任务一律进入已批准的正式规则；narrativeEnhancement=false 只用于忠实恢复历史审核稿。
    setNarrativeEnhancement(true);
    setBusy("preview");
    setError("");
    setNote("");
    setPlan(null);
    setCodexJobId(null);
    try {
      const body = {
        minSeconds: Number(minSeconds) || 10,
        maxSeconds: Number(maxSeconds) || 15,
        targetSeconds: effectiveTargetSeconds,
        profileId: profileId || undefined,
        narrativeEnhancement: true,
      };
      if (usesCodex) {
        const queued = await api.queueCodexResplit(episodeId, body);
        setCodexJobId(queued.job.id);
        setBusy("codex");
        setNote("已交给本机 Codex，任务正在后台队列中等待执行。你可以继续浏览页面。")
        return;
      }
      const res = await api.resplitPreview(episodeId, body);
      setPlan(res.plan);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!usesCodex) setBusy("");
    }
  };

  useEffect(() => {
    if (!codexJobId) return;
    let active = true;
    const poll = async () => {
      try {
        const task = await api.codexResplitTask(episodeId, codexJobId);
        if (!active) return;
        if (task.status === "queued" || task.status === "running") {
          setNote(task.status === "queued" ? "Codex 任务已入队，等待本机执行。" : "Codex 正在阅读剧本并按 EP 约束拆分镜。")
          return;
        }
        if (task.status === "retrying") {
          setCodexJobId(task.job.id);
          setNote(task.note ?? "Codex 正在根据校验结果修正拆镜方案。")
          return;
        }
        setBusy("");
        setCodexJobId(null);
        if (task.status === "succeeded" && task.plan) {
          if (task.options) {
            setMinSeconds(String(task.options.minSeconds));
            setMaxSeconds(String(task.options.maxSeconds));
            setTargetSeconds(String(task.options.targetSeconds));
            setNarrativeEnhancement(task.options.narrativeEnhancement === true);
          }
          setPlan(task.plan);
          setNote("拆镜审阅方案已从后台任务恢复并通过正式规则校验；当前分镜和既有素材均未改动。")
          return;
        }
        setError(task.error?.message ?? "Codex 拆镜任务没有返回可用方案");
      } catch (e) {
        if (!active) return;
        setBusy("");
        setCodexJobId(null);
        setError(e instanceof Error ? e.message : String(e));
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [codexJobId, episodeId]);

  /**
   * 应用拆镜结果。
   * 被"已有产出"拦下时不当作报错，这是需要用户明确决定的事，
   * 所以单独进入确认状态，而不是扔一句红字让人没路可走。
   */
  const apply = async (force = false) => {
    if (!plan) return;
    setBusy("apply");
    setError("");
    setNote("");
    try {
      const res = await api.resplitApply(episodeId, {
        minSeconds: Number(minSeconds) || 10,
        maxSeconds: Number(maxSeconds) || 15,
        targetSeconds: effectiveTargetSeconds,
        profileId: profileId || undefined,
        narrativeEnhancement,
        plan,
        force,
      });
      if (res.applied === false) {
        // 需要用户明确确认：进入确认态，而不是当成报错
        setBlocked(res.blocked);
        return;
      }
      const kept = res.result.detachedAssets ?? 0;
      setNote(
        `已替换：移除 ${res.result.removed} 个旧分镜，新建 ${res.result.created} 个` +
          (kept > 0 ? `；${kept} 张旧产出已从旧分镜上脱离并保留` : ""),
      );
      setPlan(null);
      setBlocked(null);
      onApplied();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="card" style={{ borderColor: "#3d4453" }}>
      <div className="between">
        <h2 style={{ margin: 0 }}>AI 重新拆分镜</h2>
        <span className={`tag ${narrativeEnhancement ? "ok" : "warn"}`}>
          {narrativeEnhancement ? "正式规则 · 对白优先" : "历史方案 · 旧版 EP"}
        </span>
      </div>
      <p className="hint" style={{ marginTop: 6 }}>
        按 EP 方法论重拆本集：<strong>单镜 {minSeconds}-{maxSeconds} 秒</strong>、
        一镜一个主视觉任务、至多一处情绪转折、至多一个主运镜；
        分段从 0 连续覆盖到镜头结束，台词逐字保留。
      </p>

      {narrativeEnhancement && (
        <p className="hint" style={{ margin: "8px 0 0", color: "var(--accent-bright)" }}>
          正式工作流默认执行：命令、计划、判断和风险由在场角色自然说出；只有角色无法表达的背景、跨场压缩与钩子才使用旁白。生成后仍先审核，不会直接覆盖现有分镜。
        </p>
      )}
      {!narrativeEnhancement && (
        <p className="hint" style={{ margin: "8px 0 0", color: "#e5b567" }}>
          当前正在查看按旧规则生成的历史方案；若重新生成，将自动使用正式“对白优先”规则。
        </p>
      )}

      <div className="grid cols-2" style={{ marginTop: 10 }}>
        <div>
          <div className="hint" style={{ marginBottom: 3 }}>单镜时长区间（秒）</div>
          <div className="row">
            <input value={minSeconds} onChange={(e) => setMinSeconds(e.target.value)} style={{ width: 80 }} />
            <span className="hint">-</span>
            <input value={maxSeconds} onChange={(e) => setMaxSeconds(e.target.value)} style={{ width: 80 }} />
          </div>
        </div>
        <div>
          <div className="hint" style={{ marginBottom: 3 }}>
            目标总时长（秒，硬上限；默认 90 秒）
          </div>
          <input value={targetSeconds} placeholder="90" onChange={(e) => setTargetSeconds(e.target.value)} />
        </div>
        <div>
          <div className="hint" style={{ marginBottom: 3 }}>执行引擎</div>
          <select value={profileId} onChange={(e) => setProfileId(e.target.value)}>
            <option value="">自动选择剧集拆镜引擎</option>
            {(profiles.data?.profiles ?? []).map((p) => (
              <option key={p.id} value={p.id} disabled={p.health ? !p.health.ok : false}>
                {engineProfileLabel(p, "episode-resplit")}{p.health && !p.health.ok ? "（未配置）" : ""}
              </option>
            ))}
          </select>
        </div>
      </div>

      {usesCodex && (
        <p className="hint" style={{ margin: "10px 0 0", color: "var(--accent-bright)" }}>
          将以本机 Codex 创建只读后台任务，输出先经过 EP 校验，再交由你决定是否应用。
        </p>
      )}

      <div className="row" style={{ marginTop: 12 }}>
        <button className="primary" disabled={busy !== ""} onClick={() => void run()}>
          {busy === "codex" ? "Codex 生成正式分镜中…" : busy === "preview" ? "生成正式分镜中…（可能需 1 分钟）" : "生成正式拆镜方案"}
        </button>
        {plan && blocked === null && (
          <button disabled={busy !== ""} onClick={() => void apply()}>
            {busy === "apply" ? "应用中…" : `应用到本集（${plan.shots.length} 镜）`}
          </button>
        )}
        {plan && <button className="ghost" disabled={busy !== ""} onClick={() => setPlan(null)}>放弃</button>}
      </div>

      {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}
      <ErrorLine text={error} />

      {blocked && (
        <div className="err-box" style={{ background: "#2a2418", borderColor: "#5c4a24", color: "#f0d9a8", marginTop: 12 }}>
          <strong>⚠ 这一集已有产出，需要你明确确认</strong>
          <div style={{ margin: "8px 0" }}>
            {blocked.shots.map((s) => (
              <div key={s.code} className="row" style={{ gap: 8 }}>
                <span className="tag" style={{ minWidth: 58, textAlign: "center" }}>{s.code}</span>
                <span style={{ flex: 1 }}>{s.title}</span>
                <span>{s.assets} 张</span>
              </div>
            ))}
          </div>
          <p style={{ margin: "8px 0", lineHeight: 1.7 }}>
            强制替换会移除这 {blocked.shots.length} 个旧分镜，但
            <strong>不会销毁那 {blocked.totalAssets} 张图</strong>，
            它们会从旧分镜上脱离、继续留在素材库里，只是暂时不挂在任何分镜上。
          </p>
          <div className="row">
            <button className="primary" disabled={busy !== ""} onClick={() => void apply(true)}>
              {busy === "apply" ? "应用中…" : `我确认，强制替换（${plan?.shots.length ?? 0} 镜）`}
            </button>
            <button className="ghost" disabled={busy !== ""} onClick={() => setBlocked(null)}>取消</button>
          </div>
        </div>
      )}

      {(busy === "preview" || busy === "codex") && (
        <p className="hint" style={{ marginTop: 8 }}>
          {busy === "codex"
            ? "Codex 在后台按 EP 规则重排分镜；首轮结果不合格时会自动修正一次。"
            : "正在调用模型按 EP 规则重排分镜，并校验时长与分段连续性；不合格会自动重试一次。"}
        </p>
      )}

      {plan && (
        <div style={{ marginTop: 14 }}>
          <div className="row" style={{ flexWrap: "wrap", gap: 14, marginBottom: 8 }}>
            <span><strong>{plan.shots.length}</strong> 个镜头</span>
            <span>合计 <strong>{plan.totalSeconds}</strong> 秒</span>
            {plan.variantLabel && <span className="tag accent">{plan.variantLabel}</span>}
            {effectiveTargetSeconds && (
              <span className={plan.totalSeconds > effectiveTargetSeconds ? "tag err" : "tag ok"}>
                硬上限 {effectiveTargetSeconds} 秒
              </span>
            )}
            <span className="hint">模型：{plan.profileLabel ?? "自动"}</span>
            <span className="hint">单镜：{plan.shots.map((s) => s.durationSec).join("/")} 秒</span>
          </div>
          {plan.narrativeAudit && (
            <div className="row" style={{ flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
              <span className="tag ok">有声覆盖 {plan.narrativeAudit.speechCoveragePercent}%</span>
              <span className="tag">对白 {plan.narrativeAudit.dialogueSeconds}s / 覆盖 {plan.narrativeAudit.dialogueCoveragePercent}%</span>
              <span className="tag accent">旁白 {plan.narrativeAudit.narrationSeconds}s / {plan.narrativeAudit.narrationCount} 段 · 有声占比 {plan.narrativeAudit.narrationSharePercent}%</span>
              {plan.narrativeAudit.silentShotCount > 0 && <span className="tag warn">全静默镜头 {plan.narrativeAudit.silentShotCount}</span>}
            </div>
          )}
          {plan.warnings.map((w, i) => (
            <p className="hint" key={i} style={{ color: "#e5b567" }}>⚠ {w}</p>
          ))}
          <div style={{ maxHeight: 460, overflowY: "auto", borderTop: "1px solid var(--line)" }}>
            {plan.shots.map((s: ResplitShot, i: number) => (
              <div key={i} style={{ padding: "10px 0", borderBottom: "1px solid var(--line)" }}>
                <div className="between">
                  <strong>
                    <span className="code">SH{String(i + 1).padStart(3, "0")}</span>
                    {s.title}
                  </strong>
                  <span className="tag accent">{s.durationSec} 秒</span>
                </div>
                <p className="hint" style={{ margin: "4px 0" }}>{s.logline}</p>
                <div className="hint" style={{ marginTop: 4 }}>
                  <strong>分段：</strong>
                  {s.beats.map((b, j) => (
                    <span key={j} style={{ marginRight: 10 }}>
                      {b.startSec}-{b.endSec}s {b.action}
                    </span>
                  ))}
                </div>
                {s.dialogue.length > 0 && (
                  <div className="hint" style={{ marginTop: 4 }}>
                    <strong>台词：</strong>
                    {s.dialogue.map((d, j) => (
                      <span key={j} style={{ marginRight: 12 }}>{d.speaker}「{d.line}」{d.startSec}-{d.endSec}s</span>
                    ))}
                  </div>
                )}
                {(s.narration ?? []).length > 0 && (
                  <div className="hint" style={{ marginTop: 4, color: "#c9b8ff" }}>
                    <strong>画外旁白：</strong>
                    {s.narration.map((n, j) => (
                      <span key={j} style={{ marginRight: 12 }}>「{n.line}」{n.startSec}-{n.endSec}s · {n.purpose}</span>
                    ))}
                  </div>
                )}
                <div className="hint" style={{ marginTop: 4 }}><strong>摄影：</strong>{s.camera}</div>
                <div className="hint" style={{ marginTop: 4 }}><strong>尾帧：</strong>{s.lastFrame}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

const PIPELINE_STEPS: { stage: EpisodePipeline["stage"]; label: string }[] = [
  { stage: "resplit", label: "重拆" },
  { stage: "mount-assets", label: "挂载" },
  { stage: "prepare-assets", label: "资产" },
  { stage: "write-keyframe-prompts", label: "帧提示词" },
  { stage: "generate-keyframes", label: "关键帧" },
  { stage: "write-video-prompts", label: "视频提示词" },
  { stage: "generate-videos", label: "视频" },
  { stage: "create-assembly", label: "建总装" },
  { stage: "technical-trim", label: "技术修剪" },
  { stage: "director-review", label: "导演审片" },
  { stage: "assembly-qc", label: "总装 QC" },
  { stage: "render-master", label: "母版" },
  { stage: "generate-subtitles", label: "字幕稿" },
  { stage: "render-subtitles", label: "字幕成片" },
  { stage: "delivery-qc", label: "终检" },
];

function EpisodePipelinePanel({ episodeId, onChanged }: { episodeId: string; onChanged: () => void }) {
  const pipelineResult = useAsync(() => api.episodePipeline(episodeId), [episodeId]);
  const previewResult = useAsync(() => api.episodePipelinePreview(episodeId), [episodeId]);
  const textProfiles = useAsync(() => api.profilesByCapability("text"), []);
  const imageProfiles = useAsync(() => api.profilesByCapability("image"), []);
  const videoProfiles = useAsync(() => api.profilesByCapability("video"), []);
  const [textProfileId, setTextProfileId] = useEnginePreference("kernel.engine.pipeline.text", "text-codex-local");
  const [imageProfileId, setImageProfileId] = useEnginePreference("kernel.engine.pipeline.image", "image-codex-local");
  const [videoProfileId, setVideoProfileId] = useEnginePreference("kernel.engine.pipeline.video", "video-jimeng-browser");
  const [jimengModel, setJimengModel] = useEnginePreference("kernel.engine.pipeline.jimeng-model", JIMENG_VIDEO_MODELS[0]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const pipeline = pipelineResult.data?.pipeline ?? null;
  const preview = previewResult.data?.preview ?? null;
  const running = pipeline?.status === "running";
  const chosenJimengModel = JIMENG_VIDEO_MODELS.find((model) => model === jimengModel) ?? JIMENG_VIDEO_MODELS[0];
  const selectedVideoProfile = (videoProfiles.data?.profiles ?? []).find((profile) => profile.id === videoProfileId);
  const usesJimeng = selectedVideoProfile?.adapter === "jimeng-browser" || videoProfileId === "video-jimeng-browser";

  useEffect(() => {
    if (!pipeline || (pipeline.status !== "running" && pipeline.status !== "attention")) return;
    const timer = window.setInterval(() => {
      pipelineResult.reload();
      onChanged();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [pipeline?.id, pipeline?.status, pipelineResult.reload, onChanged]);

  const start = async () => {
    setBusy("start"); setError("");
    try {
      await api.startEpisodePipeline(episodeId, {
        textProfileId: textProfileId || "text-codex-local",
        imageProfileId: imageProfileId || "image-codex-local",
        videoProfileId: videoProfileId || "video-jimeng-browser",
        jimengModel: chosenJimengModel,
        minSeconds: 10,
        maxSeconds: 15,
        targetSeconds: 90,
        finishTarget: "subtitled-final",
        assemblyMode: "safe-auto",
        autoSubtitles: true,
      });
      pipelineResult.reload();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const pause = async () => {
    setBusy("pause"); setError("");
    try { await api.pauseEpisodePipeline(episodeId); pipelineResult.reload(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const resume = async () => {
    setBusy("resume"); setError("");
    try { await api.resumeEpisodePipeline(episodeId); pipelineResult.reload(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const currentStep = pipeline
    ? PIPELINE_STEPS.findIndex((step) => step.stage === pipeline.stage)
    : preview ? PIPELINE_STEPS.findIndex((step) => step.stage === preview.stage) : -1;
  const videoStep = PIPELINE_STEPS.findIndex((step) => step.stage === "generate-videos");
  const legacyCompletion = pipeline?.status === "completed" && !pipeline.finalComplete;
  const legacyVideosReady = Boolean(pipeline && pipeline.counts.shots > 0 && pipeline.counts.videos >= pipeline.counts.shots);
  const visualStep = legacyCompletion ? (legacyVideosReady ? videoStep + 1 : videoStep) : currentStep;
  const statusLabel = pipeline?.status === "running" ? "自动运行中"
    : pipeline?.status === "attention" ? "需要处理"
    : pipeline?.status === "completed" ? (pipeline.finalComplete ? "字幕成片完成" : legacyVideosReady ? "待安全总装" : "待补齐视频")
    : pipeline ? "已暂停" : "尚未启动";

  return (
    <section className={`episode-pipeline-card${pipeline ? ` is-${pipeline.status}` : ""}`}>
      <div className="episode-pipeline-head">
        <div>
          <span className="prompt-engine-kicker">EPISODE AUTOPILOT · SAFE FINISH</span>
          <h2>剧集级持久化流水线</h2>
          <p>先识别并锁定已有成果，再从最早的真实缺口续跑到字幕成片；不会为了启动自动化而重做整集。</p>
        </div>
        <span className={`pipeline-status ${pipeline?.status ?? "idle"}`}><i />{statusLabel}</span>
      </div>

      <div className="pipeline-track" aria-label="流水线阶段">
        {PIPELINE_STEPS.map((step, index) => {
          const done = Boolean(pipeline?.finalComplete) || index < visualStep;
          const active = !pipeline?.finalComplete && index === visualStep;
          return <div key={step.stage} className={`pipeline-step${done ? " done" : ""}${active ? " active" : ""}`}>
            <span>{done ? "✓" : index + 1}</span><b>{step.label}</b>
          </div>;
        })}
      </div>

      {!pipeline && preview && (
        <div className="pipeline-live pipeline-preview">
          <div className="between"><strong>启动前续跑扫描</strong><span>{preview.stageLabel}</span></div>
          <p>{preview.message}</p>
          <div className="pipeline-resume-audit">
            <strong>点击启动后将锁定并继承这些成果</strong>
            <span><b>保留：</b>{preview.audit.preserved.length ? preview.audit.preserved.join("、") : "本集尚无可继承产物"}</span>
            <span><b>补缺：</b>{preview.audit.missing.length ? preview.audit.missing.join("、") : "无"}</span>
          </div>
        </div>
      )}

      {pipeline && (
        <div className="pipeline-live">
          <div className="pipeline-progress"><span style={{ width: `${Math.round(pipeline.progress * 100)}%` }} /></div>
          <div className="between">
            <strong>{pipeline.stageLabel}</strong>
            <span className="mono">{Math.round(pipeline.progress * 100)}%</span>
          </div>
          <p>{pipeline.message}</p>
          {pipeline.resumeAudit && (
            <div className="pipeline-resume-audit">
              <strong>续跑扫描 · 已保护现有成果</strong>
              <span><b>保留：</b>{pipeline.resumeAudit.preserved.length ? pipeline.resumeAudit.preserved.join("、") : "本集尚无可继承产物"}</span>
              <span><b>补缺：</b>{pipeline.resumeAudit.missing.length ? pipeline.resumeAudit.missing.join("、") : "无"}</span>
            </div>
          )}
          <div className="pipeline-counts">
            <span>分镜 <b>{pipeline.counts.shots}</b></span>
            <span>资产 <b>{pipeline.counts.assetsReady}/{pipeline.counts.assetsTotal}</b></span>
            <span>关键帧提示词 <b>{pipeline.counts.keyframePrompts}/{pipeline.counts.shots}</b></span>
            <span>关键帧 <b>{pipeline.counts.keyframes}/{pipeline.counts.shots}</b></span>
            <span>视频提示词 <b>{pipeline.counts.videoPrompts}/{pipeline.counts.shots}</b></span>
            <span>视频 <b>{pipeline.counts.videos}/{pipeline.counts.shots}</b></span>
            <span>无字幕母版 <b>{pipeline.outputs.masterRenderId ? "已建档" : "待生成"}</b></span>
            <span>字幕成片 <b>{pipeline.finalComplete ? "已完成" : pipeline.outputs.subtitleTrackId ? "处理中" : "待生成"}</b></span>
          </div>
          {pipeline.outputs.assemblyId && <a className="assembly-download" href={`#/assembly/${pipeline.outputs.assemblyId}`}>打开本集总装 ›</a>}
          {pipeline.error && <div className="pipeline-error"><b>{pipeline.error.code}</b>{pipeline.error.message}</div>}
        </div>
      )}

      {!running && pipeline?.status !== "completed" && (
        <div className="pipeline-config">
          <label><span>分析与提示词</span><select value={textProfileId} onChange={(event) => setTextProfileId(event.target.value)}>
            {(textProfiles.data?.profiles ?? []).map((profile) => <option key={profile.id} value={profile.id}>{engineProfileLabel(profile, "episode-resplit")}</option>)}
          </select></label>
          <label><span>资产与关键帧生图</span><select value={imageProfileId} onChange={(event) => setImageProfileId(event.target.value)}>
            {(imageProfiles.data?.profiles ?? []).map((profile) => <option key={profile.id} value={profile.id}>{engineProfileLabel(profile, "keyframe-image")}</option>)}
          </select></label>
          <label><span>视频生成</span><select value={videoProfileId} onChange={(event) => setVideoProfileId(event.target.value)}>
            {(videoProfiles.data?.profiles ?? []).map((profile) => <option key={profile.id} value={profile.id}>{engineProfileLabel(profile, "video-generation")}</option>)}
          </select></label>
          {usesJimeng && <label><span>即梦模型</span><select value={chosenJimengModel} onChange={(event) => setJimengModel(event.target.value)}>
            {JIMENG_VIDEO_MODELS.map((model) => <option key={model} value={model}>{model}</option>)}
          </select></label>}
        </div>
      )}

      <div className="pipeline-actions">
        {!pipeline && <button className="primary" disabled={busy !== ""} onClick={() => void start()}>{busy ? "扫描中…" : "扫描现有成果并续跑"}</button>}
        {running && <button className="ghost" disabled={busy !== ""} onClick={() => void pause()}>{busy ? "暂停中…" : "暂停流水线"}</button>}
        {pipeline && (pipeline.status === "paused" || pipeline.status === "attention") && (
          <button className="primary" disabled={busy !== ""} onClick={() => void resume()}>{busy ? "恢复中…" : "从检查点继续"}</button>
        )}
        {pipeline?.status === "completed" && !pipeline.finalComplete && (
          <button className="primary" disabled={busy !== ""} onClick={() => void resume()}>{busy ? "扫描中…" : legacyVideosReady ? "扫描并继续安全总装" : "扫描缺口并继续"}</button>
        )}
        <span className="hint">固定规则：单镜 10–15 秒 · 目标 90 秒 · 对白优先 · 安全总装 · 同时保留无字幕母版与字幕成片</span>
      </div>
      <ErrorLine text={error || pipelineResult.error} />
    </section>
  );
}

// ── 单集：分镜 ────────────────────────────────────────────────────
function EpisodeView({ episodeId, reviewJobId }: { episodeId: string; reviewJobId?: string }) {
  const { data, error, reload } = useAsync(() => api.episode(episodeId), [episodeId]);
  const reviewTask = useAsync(
    () => reviewJobId ? api.job(reviewJobId) : Promise.resolve({ job: null as Job | null }),
    [reviewJobId],
  );
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  const [showResplit, setShowResplit] = useState(false);
  const [showScript, setShowScript] = useState(true);
  const [compare, setCompare] = useState(false);
  const [openShots, setOpenShots] = useState<Record<string, boolean>>({});
  const [editingContent, setEditingContent] = useState(false);
  const [synopsisDraft, setSynopsisDraft] = useState("");
  const [scriptDraft, setScriptDraft] = useState("");
  const [savingContent, setSavingContent] = useState(false);
  const [contentNote, setContentNote] = useState("");
  const contentVersion = useRef("");

  const create = async () => {
    if (!title.trim()) return;
    setBusy(true);
    setLocalError("");
    try {
      await api.createShot(episodeId, title.trim());
      setTitle("");
      reload();
    } catch (e) {
      setLocalError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (id: string) => setOpenShots((prev) => ({ ...prev, [id]: !prev[id] }));

  const episode = data?.episode;
  const episodeReviewKind = reviewTask.data?.job?.reviewKind ?? null;
  const resplitReviewJobId = episodeReviewKind === "episode-resplit" ? reviewJobId : undefined;
  const mountReviewJobId = episodeReviewKind === "asset-mount" ? reviewJobId : undefined;

  useEffect(() => {
    if (resplitReviewJobId) setShowResplit(true);
  }, [resplitReviewJobId]);

  useEffect(() => {
    if (!episode) return;
    const version = `${episode.id}:${episode.updatedAt}`;
    if (contentVersion.current === version) return;
    contentVersion.current = version;
    setSynopsisDraft(episode.synopsis);
    setScriptDraft(episode.sourceScript);
    setEditingContent(false);
  }, [episode]);

  const saveContent = async () => {
    setSavingContent(true);
    setLocalError("");
    try {
      await api.updateEpisode(episodeId, { synopsis: synopsisDraft, sourceScript: scriptDraft });
      await reload();
      setEditingContent(false);
      setContentNote("已保存。后续 AI 重新拆分镜、资产挂载等解析都会使用本次保存的最新内容。");
    } catch (e) {
      setLocalError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingContent(false);
    }
  };

  const shots = data?.shots ?? [];
  const totalShotSec = Math.round(shots.reduce((sum, s) => sum + s.durationMs, 0) / 1000);
  const declaredSec = Math.round((episode?.durationMs ?? 0) / 1000);

  const scriptCard = (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="between">
        <h2 style={{ margin: 0 }}>本集内容</h2>
        <span className="row" style={{ gap: 6 }}>
          {editingContent ? (
            <>
              <button className="primary" disabled={savingContent} onClick={() => void saveContent()}>
                {savingContent ? "保存中…" : "保存"}
              </button>
              <button className="ghost" disabled={savingContent} onClick={() => {
                setSynopsisDraft(episode?.synopsis ?? "");
                setScriptDraft(episode?.sourceScript ?? "");
                setEditingContent(false);
                setLocalError("");
              }}>取消</button>
            </>
          ) : (
            <>
              <button className="ghost" onClick={() => {
                setEditingContent(true);
                setShowScript(true);
                setContentNote("");
              }}>编辑</button>
              <button className="ghost" onClick={() => setShowScript((v) => !v)}>
                {showScript ? "收起" : "展开"}
              </button>
            </>
          )}
        </span>
      </div>

      {editingContent ? (
        <div style={{ marginTop: 12 }}>
          <div className="mono" style={{ fontSize: 12, color: "var(--muted)", marginBottom: 5 }}>剧情梗概</div>
          <textarea value={synopsisDraft} onChange={(e) => setSynopsisDraft(e.target.value)}
            rows={4} placeholder="可修改本集梗概" />
          <div className="mono" style={{ fontSize: 12, color: "var(--muted)", margin: "14px 0 5px" }}>
            本集最新内容（后续 AI 解析使用）
          </div>
          <textarea value={scriptDraft} onChange={(e) => setScriptDraft(e.target.value)}
            rows={22} style={{ minHeight: 420, fontFamily: "inherit" }}
            placeholder="修改本集剧本内容；导入时的分段标题也会保留在这里" />
        </div>
      ) : (
        <>
          {episode?.synopsis && (
            <div style={{ marginTop: 10 }}>
              <div className="mono" style={{ fontSize: 12, color: "var(--muted)", marginBottom: 3 }}>剧情梗概</div>
              <p style={{ margin: 0, lineHeight: 1.8 }}>{episode.synopsis}</p>
            </div>
          )}
          {showScript && (
            <div style={{ marginTop: 14 }}>
              <div className="mono" style={{ fontSize: 12, color: "var(--muted)", marginBottom: 6 }}>
                本集内容（后续 AI 解析使用）
              </div>
              <ScriptBody text={episode?.sourceScript ?? ""} />
            </div>
          )}
        </>
      )}
      {contentNote && <p className="hint" style={{ color: "#3ecf8e", marginTop: 10 }}>{contentNote}</p>}
      <ErrorLine text={localError} />
    </div>
  );

  const shotsCard = (
    <>
      <div className="card">
        <div className="between" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>新建分镜</h2>
          <span style={{ display: "flex", gap: 6 }}>
            <button className="ghost" onClick={() => setCompare((v) => !v)}>
              {compare ? "取消并排对照" : "并排对照剧本"}
            </button>
            <button className="ghost" onClick={() => setShowResplit((v) => !v)}>
              {showResplit ? "收起重拆" : "AI 重新拆分镜"}
            </button>
          </span>
        </div>
        <div className="row">
          <input value={title} placeholder="一句话描述这一镜"
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void create(); }} />
          <button className="primary" onClick={() => void create()} disabled={busy || !title.trim()}>创建</button>
        </div>
        <ErrorLine text={localError} />
      </div>

      {data && <MountAssetsPanel episodeId={episodeId} onApplied={reload} initialReviewJobId={mountReviewJobId} />}

      {showResplit && data && (
        <ResplitPanel
          episodeId={episodeId}
          episodeLabel={`${data.episode.code}《${data.episode.title}》`}
          targetSec={declaredSec}
          onApplied={reload}
          initialReviewJobId={resplitReviewJobId}
        />
      )}

      <div className="between" style={{ marginBottom: 10 }}>
        <h2 style={{ margin: 0 }}>分镜（{shots.length}）</h2>
        <span className="hint">
          合计 {totalShotSec} 秒
          {declaredSec > 0 && ` · 原标注 ${declaredSec} 秒`}
          {declaredSec > 0 && Math.abs(totalShotSec - declaredSec) / declaredSec > 0.25 && (
            <span className="tag warn" style={{ marginLeft: 8 }}>与标注差 {Math.round(Math.abs(totalShotSec - declaredSec) / declaredSec * 100)}%</span>
          )}
        </span>
      </div>

      {shots.length === 0 && <div className="empty">还没有分镜，可以手动新建、导入或让 AI 重新拆。</div>}

      <div className="list">
        {shots.map((s, i) => (
          <div className="item" key={s.id} style={{ flexDirection: "column", alignItems: "stretch", cursor: "default" }}>
            <div className="between">
              <a href={`#/shot/${s.id}`} style={{ flex: 1 }}>
                <span className="code">{s.code}</span>
                {s.title}
                <span className="hint" style={{ marginLeft: 8 }}>第 {i + 1} 镜</span>
              </a>
              <span className="row" style={{ gap: 8 }}>
                <span className="tag accent">{Math.round(s.durationMs / 1000)} 秒</span>
                <button className="ghost" style={{ padding: "2px 9px", fontSize: 12 }}
                  onClick={() => toggle(s.id)}>
                  {openShots[s.id] ? "收起详情" : "展开详情"}
                </button>
              </span>
            </div>
            {openShots[s.id] && <ShotDetail shot={s} onSaved={reload} />}
          </div>
        ))}
      </div>
    </>
  );

  return (
    <>
      <Crumbs items={[
        { label: "漫剧", href: "#/dramas" },
        { label: "剧集", href: episode ? `#/drama/${episode.dramaId}` : undefined },
        { label: episode?.title ?? "…" },
      ]} />
      <h1>{episode ? `${episode.code}　${episode.title}` : "载入中"}</h1>
      <p className="sub">
        第 {episode?.ord ?? "?"} 集
        {episode?.seasonLabel && ` · ${episode.seasonLabel}`}
        {declaredSec > 0 && ` · 原标注 ${declaredSec} 秒`}
      </p>
      <ErrorLine text={error} />
      {data && <EpisodePipelinePanel episodeId={episodeId} onChanged={reload} />}

      {compare ? (
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 18, alignItems: "start" }}>
          <div style={{ position: "sticky", top: 0, maxHeight: "calc(100vh - 40px)", overflowY: "auto" }}>
            {scriptCard}
          </div>
          <div>{shotsCard}</div>
        </div>
      ) : (
        <>
          {scriptCard}
          {shotsCard}
        </>
      )}
    </>
  );
}

// ── AI 分析并挂载资产 ─────────────────────────────────────────────
const MOUNT_KIND_LABEL: Record<string, string> = { character: "人物", location: "场景", prop: "道具" };
const entityKey = (shotId: string, e: MountedEntity) => `${shotId}|${e.kind}|${e.name}|${e.itemType ?? ""}`;

/**
 * 从分镜内容推导需要哪些资产并挂载。
 * 已有的直接引用（允许占位）；没有的在库中增设（只补提示词，不生图）。
 * 分析结果逐条可勾选，误判的可以去掉。
 */
function MountAssetsPanel({ episodeId, onApplied, initialReviewJobId }: {
  episodeId: string;
  onApplied: () => void;
  initialReviewJobId?: string;
}) {
  const [plan, setPlan] = useState<EpisodeMountPlan | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [profileId, setProfileId] = useEnginePreference("kernel.engine.asset-mount.text", "text-codex-local");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [codexJobId, setCodexJobId] = useState<string | null>(null);
  const restoredJob = useRef<string | null>(null);
  const profiles = useAsync(() => api.profilesByCapability("text"), []);
  const selectedProfile = (profiles.data?.profiles ?? []).find((profile) => profile.id === profileId);
  const usesCodex = selectedProfile?.adapter === "codex-agent";

  // 审核链接必须从项目任务记录重建方案，不能依赖用户发起任务时所在页面的组件内存。
  useEffect(() => {
    if (!initialReviewJobId || restoredJob.current === initialReviewJobId) return;
    restoredJob.current = initialReviewJobId;
    setPlan(null);
    setExcluded(new Set());
    setError("");
    setBusy("codex");
    setCodexJobId(initialReviewJobId);
    setNote("正在从后台任务记录恢复资产分析结果…");
  }, [initialReviewJobId]);

  const analyze = async () => {
    setBusy("analyze"); setError(""); setNote(""); setPlan(null); setExcluded(new Set());
    setCodexJobId(null);
    try {
      if (usesCodex) {
        const queued = await api.queueCodexMount(episodeId, { profileId: profileId || undefined });
        setCodexJobId(queued.job.id);
        setBusy("codex");
        setNote("已交给本机 Codex 分析本集实体与资产库匹配关系。任务在后台执行，不会自动改动资产库。");
        return;
      }
      const res = await api.mountPreview(episodeId, { profileId: profileId || undefined });
      setPlan(res.plan);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { if (!usesCodex) setBusy(""); }
  };

  useEffect(() => {
    if (!codexJobId) return;
    let active = true;
    const poll = async () => {
      try {
        const task = await api.codexMountTask(episodeId, codexJobId);
        if (!active) return;
        if (task.status === "queued" || task.status === "running") {
          setNote(task.status === "queued"
            ? "Codex 资产分析任务已入队，等待本机执行。"
            : "Codex 正在读取本集分镜、核对资产库，并生成待确认的挂载方案。");
          return;
        }
        if (task.status === "retrying") {
          setCodexJobId(task.job.id);
          setNote(task.note ?? "Codex 正在修正资产分析结果。");
          return;
        }
        setBusy("");
        setCodexJobId(null);
        if (task.status === "succeeded" && task.plan) {
          setPlan(task.plan);
          setNote("Codex 资产分析已完成并通过校验。请逐项复核后，再确认挂载。");
          return;
        }
        setError(task.error?.message ?? "Codex 资产分析任务没有返回可用方案");
      } catch (e) {
        if (!active) return;
        setBusy("");
        setCodexJobId(null);
        setError(e instanceof Error ? e.message : String(e));
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [codexJobId, episodeId]);

  const toggle = (key: string) => {
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const apply = async () => {
    if (!plan) return;
    setBusy("apply"); setError(""); setNote("");
    try {
      // 把被取消勾选的实体剔除后再执行
      const filtered: EpisodeMountPlan = {
        ...plan,
        shots: plan.shots.map((s) => ({
          ...s,
          entities: s.entities.filter((e) => !excluded.has(entityKey(s.shotId, e))),
        })),
      };
      // 只保留仍被引用的新实体
      const keptNames = new Set(
        filtered.shots.flatMap((s) => s.entities.filter((e) => e.needsCreate).map((e) => `${e.kind}:${e.name}:${e.itemType ?? ""}`)),
      );
      filtered.newEntities = plan.newEntities.filter((e) => keptNames.has(`${e.kind}:${e.name}:${e.itemType}`));
      const res = await api.mountApply(episodeId, filtered);
      const skipped = res.result.skipped ?? [];
      setNote(
        `挂载完成：新建资产 ${res.result.createdItems} 条，新增引用 ${res.result.addedRefs} 条` +
          (skipped.length ? `；跳过 ${skipped.length} 条（${skipped.slice(0, 3).map((s) => s.name).join("、")}）` : ""),
      );
      setPlan(null);
      onApplied();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const selectedCount = plan
    ? plan.shots.reduce((n, s) => n + s.entities.filter((e) => !excluded.has(entityKey(s.shotId, e))).length, 0)
    : 0;

  return (
    <div className="card" style={{ borderColor: "#3d4453" }}>
      <div className="between">
        <h2 style={{ margin: 0 }}>AI 分析并挂载资产</h2>
        <button className="primary" disabled={busy !== ""} onClick={() => void analyze()}>
          {busy === "codex" ? "Codex 分析中…" : busy === "analyze" ? "分析中…" : "分析本集"}
        </button>
      </div>
      <p className="hint" style={{ marginTop: 6 }}>
        从分镜内容判断每一镜需要哪些<strong>人物 / 场景 / 道具</strong>，对照资产库挂载：
        已有的直接引用（<strong>可占位，图还没生成也行</strong>）；
        库里没有的在库中<strong>增设条目并补提示词，但不触发生图</strong>。
      </p>
      <div style={{ marginTop: 10, maxWidth: 360 }}>
        <div className="hint" style={{ marginBottom: 3 }}>分析引擎</div>
        <select value={profileId} disabled={busy !== ""} onChange={(e) => setProfileId(e.target.value)}>
          <option value="">自动选择资产挂载引擎</option>
          {(profiles.data?.profiles ?? []).map((p) => (
            <option key={p.id} value={p.id} disabled={p.health ? !p.health.ok : false}>
              {engineProfileLabel(p, "asset-mount")}{p.health && !p.health.ok ? "（未配置）" : ""}
            </option>
          ))}
        </select>
      </div>
      {usesCodex && (
        <p className="hint" style={{ margin: "8px 0 0", color: "var(--accent-bright)" }}>
          Codex 只会输出结构化的资产分析方案；新建资产和建立引用仍须由你确认。
        </p>
      )}

      <ErrorLine text={error} />
      {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}

      {plan && (
        <div style={{ marginTop: 12 }}>
          <div className="row" style={{ flexWrap: "wrap", gap: 14 }}>
            <span><strong>{plan.summary.shots}</strong> 镜</span>
            <span>识别实体 <strong>{plan.summary.totalEntities}</strong> 个</span>
            <span>命中已有 <strong>{plan.summary.matched}</strong></span>
            <span>需新建 <strong>{plan.summary.toCreate}</strong></span>
            <span>将新增引用 <strong>{selectedCount}</strong> 条</span>
            <span className="hint">模型：{plan.profileLabel ?? "自动"}</span>
          </div>
          {plan.warnings.map((w2, i) => (
            <p className="hint" key={i} style={{ color: "#e5b567", marginTop: 6 }}>⚠ {w2}</p>
          ))}

          <div style={{ maxHeight: 420, overflowY: "auto", marginTop: 10, borderTop: "1px solid var(--line)" }}>
            {plan.shots.map((s) => (
              <div key={s.shotId} style={{ padding: "10px 0", borderBottom: "1px solid var(--line)" }}>
                <div className="hint"><strong>{s.code}</strong> {s.title}</div>
                {s.entities.length === 0 && <div className="hint" style={{ marginTop: 4 }}>未识别到实体</div>}
                {s.entities.map((e) => {
                  const key = entityKey(s.shotId, e);
                  const on = !excluded.has(key);
                  return (
                    <label key={key} className="row" style={{ gap: 8, marginTop: 5, cursor: "pointer", opacity: on ? 1 : 0.45 }}>
                      <input type="checkbox" checked={on} style={{ width: "auto" }} onChange={() => toggle(key)} />
                      <span className="tag">{MOUNT_KIND_LABEL[e.kind] ?? e.kind}</span>
                      {e.category && <span className="tag category">{categoryLabel(e.category)}</span>}
                      <span>{e.name}</span>
                      {e.itemType && <span className="hint">{ITEM_TYPE_LABEL[e.itemType] ?? e.itemType}</span>}
                      {e.needsCreate
                        ? <span className="tag accent">新建条目</span>
                        : <span className="hint mono">{e.matchedUid} · {STATUS_LABEL[e.matchedStatus ?? ""] ?? e.matchedStatus}</span>}
                    </label>
                  );
                })}
              </div>
            ))}
          </div>

          {plan.newEntities.length > 0 && (
            <details style={{ marginTop: 10 }}>
              <summary className="hint" style={{ cursor: "pointer", color: "#e5b567" }}>
                将新建 {plan.newEntities.length} 个资产条目（只补提示词，不生图），点击查看
              </summary>
              {plan.newEntities.map((e) => (
                <div key={`${e.kind}:${e.name}:${e.itemType}`} style={{ marginTop: 8, paddingLeft: 10, borderLeft: "2px solid var(--line)" }}>
                  <div><span className="tag">{MOUNT_KIND_LABEL[e.kind] ?? e.kind}</span> <strong>{e.name}</strong>
                    <span className="tag category" style={{ marginLeft: 6 }}>{categoryLabel(e.category)}</span>
                    {e.consistency === "cross-shot" && <span className="tag warn" style={{ marginLeft: 6 }}>跨镜头一致性</span>}
                    <span className="hint" style={{ marginLeft: 8 }}>{e.itemType} · {e.aspectRatio}</span></div>
                  {e.reason && <p className="hint" style={{ margin: "4px 0 0", color: "#e5b567" }}>{e.reason}</p>}
                  <p className="hint" style={{ margin: "4px 0 0" }}>{e.prompt}</p>
                </div>
              ))}
            </details>
          )}

          <div className="row" style={{ marginTop: 12 }}>
            <button className="primary" disabled={busy !== "" || selectedCount === 0} onClick={() => void apply()}>
              {busy === "apply" ? "挂载中…" : `确认挂载（${selectedCount} 条）`}
            </button>
            <button className="ghost" disabled={busy !== ""} onClick={() => { setPlan(null); setExcluded(new Set()); }}>取消</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── 分镜引用资产（P2）────────────────────────────────────────────
const REF_ROLES = [
  { value: "character", label: "人物" },
  { value: "location", label: "场景" },
  { value: "prop", label: "道具" },
  { value: "first_frame", label: "首帧" },
  { value: "last_frame", label: "尾帧" },
  { value: "style", label: "风格" },
  { value: "reference", label: "其他" },
];
const ASSET_REF_ROLE_BY_KIND: Record<string, string> = {
  character: "character",
  location: "location",
  prop: "prop",
  "visual-system": "style",
};
const assetRefRole = (kind: string) => ASSET_REF_ROLE_BY_KIND[kind] ?? "reference";

/**
 * 分镜引用资产库里的条目（而不是某一张图）。
 * 换了正式版，所有引用它的分镜下次生成自动跟随，这是 P2 的核心价值。
 */
function AssetRefPanel({ shotId, onChanged }: { shotId: string; onChanged: () => void }) {
  const { data, error, reload } = useAsync(() => api.shot(shotId), [shotId]);
  const [picking, setPicking] = useState(false);
  const [kind, setKind] = useState("character");
  const [category, setCategory] = useState("");
  const [busy, setBusy] = useState("");
  const [localError, setLocalError] = useState("");
  // 与资产库页共用同一个"当前漫剧"，避免两边选的不一致
  const [dramaId] = useState(() => localStorage.getItem("kernel.dramaId") ?? "");
  const library = useAsync(
    () => (picking && dramaId ? api.assetItems(dramaId, { kind, category: category || undefined }) : Promise.resolve({ items: [] as AssetItem[] })),
    [picking, dramaId, kind, category],
  );

  const refs = data?.assetRefs ?? [];

  const add = async (item: AssetItem) => {
    setBusy(item.id); setLocalError("");
    try {
      // 角色必须跟资产种类一致：道具=prop，场景=location，视觉母系统=style。
      await api.addShotAssetRef(shotId, { itemId: item.id, role: assetRefRole(item.kind) });
      setPicking(false);
      reload();
      onChanged();
    } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const remove = async (refId: string) => {
    setLocalError("");
    try { await api.removeShotAssetRef(shotId, refId); reload(); onChanged(); }
    catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
  };

  return (
    <div className="card" style={{ borderColor: "#3d4453" }}>
      <div className="between">
        <h2 style={{ margin: 0 }}>资产引用</h2>
        <button className="primary" onClick={() => { setPicking(!picking); setLocalError(""); }}>
          {picking ? "收起" : "+ 引用资产"}
        </button>
      </div>
      <p className="hint" style={{ marginTop: 6 }}>
        引用资产库里的<strong>条目</strong>（不是某一张图）。生成时自动取其<strong>已批准正式版</strong>当参考图；
        以后换了正式版，本分镜下次生成自动跟随。<strong>双击资产卡片可打开详情。</strong>
      </p>

      <ErrorLine text={error} />
      <ErrorLine text={localError} />

      {refs.length === 0 && !picking && (
        <div className="empty" style={{ marginTop: 10 }}>还没有引用资产</div>
      )}

      {refs.length > 0 && (
        <div className="assets" style={{ marginTop: 12 }}>
          {refs.map((r: ShotAssetRef) => (
            <div
              className={`asset asset-ref-card${r.item ? " is-navigable" : ""}`}
              key={r.id}
              title={r.item ? `双击打开资产：${r.item.title}` : undefined}
              style={r.ready ? undefined : { borderColor: "#5c4a24" }}
              onDoubleClick={(event) => {
                if (!r.item || (event.target as HTMLElement).closest("button")) return;
                window.location.hash = `/asset/${r.itemId}`;
              }}
            >
              {r.resolvedAssetId
                ? <img src={`/api/assets/${r.resolvedAssetId}/file`} alt="" />
                : <div style={{ height: 120, background: "#1a1614", display: "flex", alignItems: "center",
                    justifyContent: "center", color: "#e5b567", fontSize: 12, padding: 8, textAlign: "center" }}>
                    ⚠ 未就绪
                  </div>}
              <div className="bar" style={{ flexDirection: "column", alignItems: "stretch", gap: 4 }}>
                <span className="row" style={{ justifyContent: "space-between" }}>
                  <span className="tag accent">{REF_ROLES.find((x) => x.value === r.role)?.label ?? r.role}</span>
                  <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
                    onDoubleClick={(event) => event.stopPropagation()}
                    onClick={() => void remove(r.id)}>移除</button>
                </span>
                 <span style={{ fontSize: 11.5, lineHeight: 1.4 }}>{r.item?.title ?? "（已删除）"}</span>
                 {r.item?.category && <span className="tag category" style={{ alignSelf: "flex-start" }}>{categoryLabel(r.item.category)}</span>}
                 <span className="mono" style={{ fontSize: 11 }}>{r.item?.uid}</span>
                {!r.ready && <span style={{ color: "#e5b567", fontSize: 11 }}>{r.blockedReason}</span>}
              </div>
            </div>
          ))}
        </div>
      )}

      {picking && (
        <div style={{ marginTop: 12, borderTop: "1px solid var(--line)", paddingTop: 12 }}>
          <div className="row" style={{ flexWrap: "wrap" }}>
            <select value={kind} onChange={(e) => { setKind(e.target.value); setCategory(""); }} style={{ maxWidth: 150 }}>
              {Object.entries(KIND_LABEL).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
            <select value={category} onChange={(e) => setCategory(e.target.value)} style={{ maxWidth: 170 }}>
              <option value="">全部三级分类</option>
              {categoryOptionsFor(kind).map((value) => <option key={value} value={value}>{ASSET_CATEGORY_META[value].label}</option>)}
            </select>
            <span className="hint">
              引用角色按资产种类自动归类：{KIND_LABEL[kind] ?? kind}
            </span>
          </div>
          <p className="hint" style={{ marginTop: 6 }}>只有已批准的资产可以引用；未批准的会显示为灰色不可点。</p>

          <div style={{ maxHeight: 300, overflowY: "auto", marginTop: 8 }}>
            {(library.data?.items ?? []).map((i) => {
              const approved = i.status === "approved";
              return (
                <div className="job" key={i.id}>
                  <span>
                    <span className="mono" style={{ fontSize: 12 }}>{i.uid}</span>
                     <span style={{ marginLeft: 8 }}>{i.title}</span>
                     <span className="hint" style={{ marginLeft: 8 }}>{categoryLabel(i.category)} · {i.entityName}</span>
                  </span>
                  <span className="row" style={{ gap: 8 }}>
                    <span className={`tag ${approved ? "ok" : ""}`}>{STATUS_LABEL[i.status] ?? i.status}</span>
                    <button className="ghost" style={{ padding: "2px 9px", fontSize: 12 }}
                      disabled={!approved || busy !== ""} onClick={() => void add(i)}>
                      {busy === i.id ? "引用中…" : approved ? "引用" : "未批准"}
                    </button>
                  </span>
                </div>
              );
            })}
            {(library.data?.items ?? []).length === 0 && <p className="hint">该种类下没有资产</p>}
          </div>
        </div>
      )}
    </div>
  );
}

// ── 分镜参考图 ────────────────────────────────────────────────────
const REFERENCE_ROLES = [
  { value: "first_frame", label: "首帧" },
  { value: "last_frame", label: "尾帧" },
  { value: "character", label: "人物" },
  { value: "scene", label: "环境" },
  { value: "prop", label: "设备 / 道具" },
  { value: "style", label: "风格" },
  { value: "reference", label: "其他参考" },
];
const roleLabel = (value: string) => REFERENCE_ROLES.find((r) => r.value === value)?.label ?? value;

function ReferencePanel({ shotId, onChanged }: { shotId: string; onChanged: () => void }) {
  const { data, error, reload } = useAsync(() => api.references(shotId), [shotId]);
  const [role, setRole] = useState("first_frame");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");

  const upload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setBusy(true);
    setLocalError("");
    try {
      for (const file of Array.from(files)) {
        const asset = await api.uploadImage(file);
        await api.addReference(shotId, { assetId: asset.id, role });
      }
      reload();
      onChanged();
    } catch (e) {
      setLocalError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (refId: string) => {
    setLocalError("");
    try {
      await api.removeReference(shotId, refId);
      reload();
      onChanged();
    } catch (e) {
      setLocalError(e instanceof Error ? e.message : String(e));
    }
  };

  const refs = data?.references ?? [];
  return (
    <div className="card">
      <div className="between">
        <h2 style={{ margin: 0 }}>临时参考图</h2>
        <span className="hint">手动上传，一次性使用</span>
      </div>
      <p className="hint" style={{ marginTop: 6 }}>
        这里上传的图只用于本分镜，不会进入资产库。要长期复用、跟随正式版更新，请用上面的「资产引用」。
      </p>
      <div className="row" style={{ marginTop: 10, flexWrap: "wrap" }}>
        <select value={role} onChange={(e) => setRole(e.target.value)} style={{ maxWidth: 160 }}>
          {REFERENCE_ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
        </select>
        <input type="file" accept="image/*" multiple disabled={busy}
          onChange={(e) => void upload(e.target.files)} style={{ maxWidth: 320 }} />
      </div>
      <ErrorLine text={localError} />
      <ErrorLine text={error} />
      {refs.length === 0 ? (
        <div className="empty" style={{ marginTop: 10 }}>还没有参考图</div>
      ) : (
        <div className="assets" style={{ marginTop: 12 }}>
          {refs.map((r: ShotReference) => (
            <div className="asset" key={r.id}>
              {r.assetId
                ? <img src={`/api/assets/${r.assetId}/file`} alt="" />
                : <div style={{ height: 160, background: "#0a0c10" }} />}
              <div className="bar">
                <span className="tag accent">{roleLabel(r.role)}</span>
                <button className="ghost" style={{ padding: "2px 8px" }} onClick={() => void remove(r.id)}>移除</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── 分镜工作台 ────────────────────────────────────────────────────
function ShotWorkbench({ shotId, reviewJobId }: { shotId: string; reviewJobId?: string }) {
  const { data, error, reload } = useAsync(() => api.shot(shotId), [shotId]);
  const [prompt, setPrompt] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyKind, setBusyKind] = useState("");
  const [promptError, setPromptError] = useState("");
  const [keyframeError, setKeyframeError] = useState("");
  const [videoError, setVideoError] = useState("");
  const [keyframeAssetError, setKeyframeAssetError] = useState("");
  const [videoAssetError, setVideoAssetError] = useState("");
  const [videoUploadBusy, setVideoUploadBusy] = useState(false);
  const [videoUploadNote, setVideoUploadNote] = useState("");
  const [selectUploadedVideo, setSelectUploadedVideo] = useState(true);
  const [rejectError, setRejectError] = useState("");
  const [textOutput, setTextOutput] = useState("");
  const [keyframePrompt, setKeyframePrompt] = useState("");
  const [videoPrompt, setVideoPrompt] = useState("");
  const [videoPromptModelDraft, setVideoPromptModelDraft] = useState("");
  const [panels, setPanels] = useState<PromptPanel[]>([]);
  const [promptProfileId, setPromptProfileId] = useEnginePreference("kernel.engine.shot-prompt.text", "text-codex-local");
  const [imageProfileId, setImageProfileId] = useEnginePreference("kernel.engine.keyframe.image", "image-codex-local");
  const [videoProfileId, setVideoProfileId] = useEnginePreference("kernel.engine.video.generate", "video-ark");
  const [jimengVideoModel, setJimengVideoModel] = useEnginePreference(
    "kernel.engine.video.jimeng-model",
    JIMENG_VIDEO_MODELS[0],
  );
  const [codexPromptJob, setCodexPromptJob] = useState<{ id: string; target: "keyframe" | "video"; videoModel?: string } | null>(null);
  const [keyframeWriteNote, setKeyframeWriteNote] = useState("");
  const [videoWriteNote, setVideoWriteNote] = useState("");
  const [jimengTask, setJimengTask] = useState<JimengBrowserTask | null>(null);
  const [jimengTaskPending, setJimengTaskPending] = useState(false);
  const [jimengTaskError, setJimengTaskError] = useState("");
  const [jimengControlBusy, setJimengControlBusy] = useState("");
  const [jimengManualResolveBusy, setJimengManualResolveBusy] = useState(false);
  const [jimengQueuePosition, setJimengQueuePosition] = useState<number | null>(null);
  const [jimengQueueDepth, setJimengQueueDepth] = useState<number | null>(null);
  const [activeReviewTarget, setActiveReviewTarget] = useState<"keyframe" | "video" | null>(null);
  const [videoCopied, setVideoCopied] = useState(false);
  const [rejectingAsset, setRejectingAsset] = useState<Asset | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [rejectBusy, setRejectBusy] = useState(false);
  const promptLoaded = useRef("");
  const restoredReviewJob = useRef("");
  const keyframeReviewRef = useRef<HTMLDivElement>(null);
  const videoReviewRef = useRef<HTMLDivElement>(null);
  const promptProfiles = useAsync(() => api.profilesByCapability("text"), []);
  const imageProfiles = useAsync(() => api.profilesByCapability("image"), []);
  const videoProfiles = useAsync(() => api.profilesByCapability("video"), []);
  const selectedPromptProfile = (promptProfiles.data?.profiles ?? []).find((profile) => profile.id === promptProfileId);
  const promptUsesCodex = selectedPromptProfile?.adapter === "codex-agent" || promptProfileId === "text-codex-local";
  const selectedImageProfile = (imageProfiles.data?.profiles ?? []).find((profile) => profile.id === imageProfileId);
  const imageUsesCodex = selectedImageProfile?.adapter === "codex-image-agent" || imageProfileId === "image-codex-local";
  const selectedVideoProfile = (videoProfiles.data?.profiles ?? []).find((profile) => profile.id === videoProfileId);
  const videoUsesJimeng = selectedVideoProfile?.adapter === "jimeng-browser" || videoProfileId === "video-jimeng-browser";
  const selectedJimengVideoModel = JIMENG_VIDEO_MODELS.find((model) => model === jimengVideoModel)
    ?? JIMENG_VIDEO_MODELS[0];
  const currentVideoModel = videoUsesJimeng
    ? selectedJimengVideoModel
    : String(selectedVideoProfile?.config.model ?? "");
  const videoPromptModelChanged = Boolean(
    videoPromptModelDraft && currentVideoModel && videoPromptModelDraft !== currentVideoModel,
  );
  const videoPromptModelUnknown = Boolean(videoPrompt.trim() && !videoPromptModelDraft && currentVideoModel);
  const latestJimengJob = data?.jobs.find((job) => job.adapter === "jimeng-browser");
  const activeJimengJob = data?.jobs.find((job) =>
    job.adapter === "jimeng-browser" && (job.status === "queued" || job.status === "running"),
  );
  const jimengTaskActive = Boolean(
    activeJimengJob
    || (jimengTask && jimengTask.state !== "completed" && jimengTask.state !== "failed" && jimengTask.state !== "cancelled"),
  );
  const referenceVersion = [
    ...(data?.assetRefs ?? []).map((ref) => `${ref.id}:${ref.resolvedAssetId ?? "blocked"}`),
    ...(data?.assets ?? []).filter((asset) => asset.selected).map((asset) => `${asset.id}:${asset.kind}`),
    ...(data?.references ?? []).map((ref) => ref.id),
  ].join("|");
  const imagePacking = useAsync(
    () => api.referencePacking(shotId, "image", imageProfileId || undefined, String(selectedImageProfile?.config.model ?? "")),
    [shotId, imageProfileId, selectedImageProfile?.config.model, referenceVersion],
  );
  const videoPacking = useAsync(
    () => api.referencePacking(
      shotId,
      "video",
      videoProfileId || undefined,
      videoUsesJimeng ? selectedJimengVideoModel : String(selectedVideoProfile?.config.model ?? ""),
    ),
    [shotId, videoProfileId, videoUsesJimeng, selectedJimengVideoModel, selectedVideoProfile?.config.model, referenceVersion],
  );
  const imageReferenceBlocked = imagePacking.loading || Boolean(
    imagePacking.data && (
      imagePacking.data.blocked.length > 0
      || imagePacking.data.preview.physicalCount > imagePacking.data.preview.maxReferences
    ),
  );
  const videoReferenceBlocked = videoPacking.loading || Boolean(
    videoPacking.data && (
      videoPacking.data.blocked.length > 0
      || videoPacking.data.preview.physicalCount > videoPacking.data.preview.maxReferences
    ),
  );

  useEffect(() => {
    if (data && promptLoaded.current !== data.shot.id) {
      setPrompt(data.shot.prompt);
      setKeyframePrompt(data.shot.keyframePrompt ?? "");
      setVideoPrompt(stripClientReferenceManifests(data.shot.videoPrompt ?? ""));
      setVideoPromptModelDraft(data.shot.videoPromptModel ?? "");
      setPanels(data.shot.keyframePanels ?? []);
      setPromptError("");
      setKeyframeError("");
      setVideoError("");
      setKeyframeAssetError("");
      setVideoAssetError("");
      setVideoUploadBusy(false);
      setVideoUploadNote("");
      setSelectUploadedVideo(true);
      setRejectError("");
      setRejectingAsset(null);
      setRejectReason("");
      setTextOutput("");
      setVideoCopied(false);
      setCodexPromptJob(null);
      setKeyframeWriteNote("");
      setVideoWriteNote("");
      setJimengTask(null);
      setJimengTaskPending(false);
      setJimengTaskError("");
      setJimengManualResolveBusy(false);
      setJimengQueuePosition(null);
      setJimengQueueDepth(null);
      setActiveReviewTarget(null);
      promptLoaded.current = data.shot.id;
    }
  }, [data]);

  // “去审核”可以从任意页面进入；用深链接里的 jobId 重新解析并恢复结果，不能依赖发起页的临时 state。
  useEffect(() => {
    if (!reviewJobId || !data?.shot.id || restoredReviewJob.current === reviewJobId) return;
    restoredReviewJob.current = reviewJobId;
    let active = true;
    setBusyKind("review-codex");
    setKeyframeError("");
    setVideoError("");

    api.codexPromptTask(shotId, reviewJobId)
      .then((task) => {
        if (!active) return;
        const target = task.target ?? task.result?.target;
        if (!target) throw new Error("该任务没有可恢复的提示词类型");
        setActiveReviewTarget(target);
        const setCurrentError = target === "keyframe" ? setKeyframeError : setVideoError;
        const setCurrentNote = target === "keyframe" ? setKeyframeWriteNote : setVideoWriteNote;
        const focusResult = () => window.requestAnimationFrame(() => {
          (target === "keyframe" ? keyframeReviewRef.current : videoReviewRef.current)
            ?.scrollIntoView({ behavior: "smooth", block: "center" });
        });

        if (task.status === "queued" || task.status === "running" || task.status === "retrying") {
          setCodexPromptJob({ id: task.job.id, target });
          setBusyKind(target === "keyframe" ? "write-kf" : "write-video");
          setCurrentNote(task.note ?? "已恢复 Codex 审核任务，正在等待最终结果。");
          focusResult();
          return;
        }

        setBusyKind("");
        if (task.status === "succeeded" && task.result) {
          if (target === "keyframe") {
            setKeyframePrompt(task.result.prompt);
            setPanels(task.result.panels ?? []);
          } else {
            setVideoPrompt(task.result.prompt);
          }
          setCurrentNote("已恢复 Codex 完成结果。请在下方复核，确认后点击“保存提示词”。");
          focusResult();
          return;
        }
        setCurrentError(task.error?.message ?? "Codex 提示词任务没有返回可审核结果");
        focusResult();
      })
      .catch((e: unknown) => {
        if (!active) return;
        setBusyKind("");
        setPromptError(e instanceof Error ? e.message : String(e));
      });

    return () => { active = false; };
  }, [reviewJobId, data?.shot.id, shotId]);

  // 有任务在跑时轮询刷新
  const hasActive = data?.jobs.some((j) => j.status === "queued" || j.status === "running") ?? false;
  useEffect(() => {
    if (!hasActive) return;
    const timer = setInterval(reload, 1500);
    return () => clearInterval(timer);
  }, [hasActive, reload]);

  // 即梦网页任务是独立于生成 Job 的浏览器状态机。页面重开后也要从任务包恢复，
  // 这样“等待接管 / 填写中 / 已提交”不会只存在于一次性的按钮反馈里。
  useEffect(() => {
    const jobId = latestJimengJob?.id;
    if (!jobId) return;
    let active = true;
    const load = async () => {
      try {
        const result = await api.jimengBrowserTask(jobId);
        if (!active) return;
        setJimengTask(result.task);
        setJimengTaskPending(result.pending);
        setJimengQueuePosition(result.queuePosition);
        setJimengQueueDepth(result.queueDepth);
        setJimengTaskError("");
      } catch (e) {
        if (!active) return;
        setJimengTaskPending(false);
        setJimengQueuePosition(null);
        setJimengQueueDepth(null);
        setJimengTaskError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
    if (!activeJimengJob) return () => { active = false; };
    const timer = window.setInterval(() => void load(), 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [latestJimengJob?.id, activeJimengJob?.id]);

  const save = async () => {
    setSaving(true); setPromptError("");
    try { await api.updateShot(shotId, { prompt }); reload(); }
    catch (e) { setPromptError(e instanceof Error ? e.message : String(e)); }
    finally { setSaving(false); }
  };

  // promptText 显式传入：用户看到的哪条提示词，就发哪条
  const generate = async (
    capability: string,
    promptText: string,
    options?: Record<string, unknown>,
    profileId?: string,
  ) => {
    const setCurrentError = capability === "image" ? setKeyframeError : capability === "video" ? setVideoError : setPromptError;
    setBusyKind(capability); setCurrentError("");
    try {
      const result = await api.generate(shotId, { capability, profileId, prompt: promptText, options });
      window.dispatchEvent(new CustomEvent<Job>("starforge:job-created", { detail: result.job }));
      if (result.job.adapter === "jimeng-browser") {
        setJimengTaskPending(true);
        setJimengTaskError("");
        try {
          const browserResult = await api.jimengBrowserTask(result.job.id);
          setJimengTask(browserResult.task);
          setJimengTaskPending(browserResult.pending);
          setJimengQueuePosition(browserResult.queuePosition);
          setJimengQueueDepth(browserResult.queueDepth);
          setJimengTaskError("");
        } catch (e) {
          setJimengTaskPending(false);
          setJimengQueuePosition(null);
          setJimengQueueDepth(null);
          setJimengTaskError(e instanceof Error ? e.message : String(e));
        }
      }
      reload();
    } catch (e) { setCurrentError(e instanceof Error ? e.message : String(e)); }
    finally { setBusyKind(""); }
  };

  const writePrompt = async (target: "keyframe" | "video") => {
    const setCurrentError = target === "keyframe" ? setKeyframeError : setVideoError;
    const setCurrentNote = target === "keyframe" ? setKeyframeWriteNote : setVideoWriteNote;
    setBusyKind(target === "keyframe" ? "write-kf" : "write-video");
    setCurrentError("");
    setCurrentNote("");
    setCodexPromptJob(null);
    try {
      if (promptUsesCodex) {
        const videoModel = target === "video" ? currentVideoModel : undefined;
        const queued = await api.queueCodexPrompt(
          shotId,
          target,
          promptProfileId || undefined,
          videoModel,
          target === "video" ? videoProfileId : undefined,
        );
        setCodexPromptJob({ id: queued.job.id, target, videoModel });
        setCurrentNote(`已交给本机 Codex 编写${target === "keyframe" ? "关键帧" : "视频"}提示词，正在后台执行。`);
        return;
      }
      const videoModel = target === "video" ? currentVideoModel : undefined;
      const res = await api.writePrompt(
        shotId,
        target,
        promptProfileId || undefined,
        videoModel,
        target === "video" ? videoProfileId : undefined,
      );
      if (target === "keyframe") {
        setKeyframePrompt(res.prompt);
        setPanels(res.panels ?? []);
      } else {
        setVideoPrompt(res.prompt);
        setVideoPromptModelDraft(videoModel ?? "");
      }
      reload();
    } catch (e) {
      setCurrentError(e instanceof Error ? e.message : String(e));
      setBusyKind("");
    }
    finally { if (!promptUsesCodex) setBusyKind(""); }
  };

  useEffect(() => {
    if (!codexPromptJob) return;
    let active = true;
    const poll = async () => {
      const target = codexPromptJob.target;
      const setCurrentError = target === "keyframe" ? setKeyframeError : setVideoError;
      const setCurrentNote = target === "keyframe" ? setKeyframeWriteNote : setVideoWriteNote;
      try {
        const task = await api.codexPromptTask(shotId, codexPromptJob.id);
        if (!active) return;
        if (task.status === "queued" || task.status === "running") {
          setCurrentNote(task.status === "queued"
            ? "Codex 提示词任务已入队，等待本机执行。"
            : `Codex 正在读取分镜、资产引用与历史驳回要求，编写${target === "keyframe" ? "关键帧" : "视频"}提示词。`);
          return;
        }
        if (task.status === "retrying") {
          setCodexPromptJob({ id: task.job.id, target, videoModel: codexPromptJob.videoModel });
          setCurrentNote(task.note ?? "Codex 正在根据校验结果修正提示词。");
          return;
        }
        setBusyKind("");
        setCodexPromptJob(null);
        if (task.status === "succeeded" && task.result) {
          if (target === "keyframe") {
            setKeyframePrompt(task.result.prompt);
            setPanels(task.result.panels ?? []);
          } else {
            setVideoPrompt(task.result.prompt);
            setVideoPromptModelDraft(codexPromptJob.videoModel ?? currentVideoModel);
          }
          setCurrentNote(`Codex 已完成并通过校验。请复核后点击“保存提示词”。`);
          return;
        }
        setCurrentError(task.error?.message ?? "Codex 提示词任务没有返回可用结果");
      } catch (e) {
        if (!active) return;
        setBusyKind("");
        setCodexPromptJob(null);
        setCurrentError(e instanceof Error ? e.message : String(e));
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [codexPromptJob, shotId]);

  const saveKeyframePrompt = async () => {
    setBusyKind("save-kf"); setKeyframeError("");
    try {
      await api.updateShot(shotId, {
        keyframePrompt,
        keyframePanels: panels.map((panel) => ({
          position: panel.position ?? "",
          role: panel.role ?? panel.label ?? "",
          description: panel.description,
        })),
      });
      reload();
    }
    catch (e) { setKeyframeError(e instanceof Error ? e.message : String(e)); }
    finally { setBusyKind(""); }
  };
  const saveVideoPrompt = async () => {
    setBusyKind("save-video"); setVideoError("");
    try {
      await api.updateShot(shotId, { videoPrompt, videoPromptModel: currentVideoModel });
      setVideoPromptModelDraft(currentVideoModel);
      reload();
    }
    catch (e) { setVideoError(e instanceof Error ? e.message : String(e)); }
    finally { setBusyKind(""); }
  };

  const copyVideoPrompt = async () => {
    if (!videoPrompt.trim()) return;
    const copyText = stripClientReferenceManifests(videoPrompt) + (videoPacking.data?.preview.manifest ?? "");
    try {
      await navigator.clipboard.writeText(copyText);
    } catch {
      // 某些本地浏览器上下文没有 Clipboard API，用临时 textarea 兜底。
      const area = document.createElement("textarea");
      area.value = copyText;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    setVideoCopied(true);
    window.setTimeout(() => setVideoCopied(false), 2000);
  };

  const pick = async (asset: Asset) => {
    const isVideo = asset.kind === "video";
    const setCurrentError = isVideo ? setVideoAssetError : setKeyframeAssetError;
    setCurrentError("");
    try {
      await api.selectAsset(shotId, asset.id);
      if (isVideo) window.dispatchEvent(new Event("starforge:shot-nav-changed"));
      reload();
    }
    catch (e) { setCurrentError(e instanceof Error ? e.message : String(e)); }
  };

  const uploadExternalVideo = async (file: File | null) => {
    if (!file) return;
    setVideoUploadBusy(true);
    setVideoAssetError("");
    setVideoUploadNote("");
    try {
      const result = await api.uploadShotVideo(shotId, file, selectUploadedVideo);
      setVideoUploadNote(result.duplicate
        ? `系统中已有相同视频，已${selectUploadedVideo ? "设为优选" : "保留原候选"}，没有重复入库。`
        : `《${file.name}》已回传并通过媒体校验${selectUploadedVideo ? "，已设为本镜优选，可进入总装" : "，已加入视频候选"}。`);
      if (selectUploadedVideo) window.dispatchEvent(new Event("starforge:shot-nav-changed"));
      reload();
    } catch (e) {
      setVideoAssetError(e instanceof Error ? e.message : String(e));
    } finally {
      setVideoUploadBusy(false);
    }
  };

  const reject = async () => {
    if (!rejectingAsset || !rejectReason.trim()) return;
    setRejectBusy(true); setRejectError("");
    try {
      await api.rejectShotAsset(shotId, rejectingAsset.id, rejectReason.trim());
      if (rejectingAsset.kind === "video") window.dispatchEvent(new Event("starforge:shot-nav-changed"));
      setRejectingAsset(null);
      setRejectReason("");
      reload();
    } catch (e) {
      setRejectError(e instanceof Error ? e.message : String(e));
    } finally {
      setRejectBusy(false);
    }
  };

  useEffect(() => {
    const textJob = data?.jobs.find((j) => j.capability === "text" && j.status === "succeeded" && j.output?.text);
    if (textJob?.output?.text) setTextOutput(textJob.output.text);
  }, [data]);

  const grouped = useMemo(() => {
    const assets = data?.assets ?? [];
    return {
      image: assets.filter((a) => a.kind === "image"),
      video: assets.filter((a) => a.kind === "video"),
    };
  }, [data]);
  const preferredKeyframe = data?.assets.find((a) => a.kind === "image" && a.selected);
  const preferredVideo = data?.assets.find((a) => a.kind === "video" && a.selected);
  const activeRejectionsByAsset = useMemo(() => {
    const map = new Map<string, Rejection[]>();
    for (const rejection of data?.rejections ?? []) {
      if (rejection.resolved || !rejection.assetId) continue;
      const list = map.get(rejection.assetId) ?? [];
      list.push(rejection);
      map.set(rejection.assetId, list);
    }
    return map;
  }, [data?.rejections]);
  const activeRejectionByAsset = useMemo(() => {
    const map = new Map<string, Rejection>();
    for (const [assetId, rejections] of activeRejectionsByAsset) {
      if (rejections[0]) map.set(assetId, rejections[0]);
    }
    return map;
  }, [activeRejectionsByAsset]);
  const activeShotRejections = (data?.rejections ?? []).filter((r) => !r.resolved);
  const activeKeyframeRejections = activeShotRejections.filter((r) => r.mediaKind !== "video");
  const activeVideoRejections = activeShotRejections.filter((r) => r.mediaKind === "video");
  const cancelRejections = async (asset: Asset) => {
    const rejections = activeRejectionsByAsset.get(asset.id) ?? [];
    if (rejections.length === 0) return;
    const setCurrentError = asset.kind === "video" ? setVideoAssetError : setKeyframeAssetError;
    setCurrentError("");
    try {
      await Promise.all(rejections.map((rejection) => api.resolveRejection(rejection.id, true)));
      if (asset.kind === "video") window.dispatchEvent(new Event("starforge:shot-nav-changed"));
      reload();
    } catch (e) {
      setCurrentError(e instanceof Error ? e.message : String(e));
    }
  };
  const rejectingLabel = rejectingAsset?.kind === "video" ? "视频" : "关键帧总图";
  const jimengStateCopy = jimengTask ? {
    awaiting_browser: {
      title: "即梦任务正在排队",
      detail: jimengQueuePosition && jimengQueueDepth
        ? `当前位于自动化队列第 ${jimengQueuePosition} 位（共 ${jimengQueueDepth} 个待处理任务）。轮到后 Codex 会自动接管，不会重复上传或提交。`
        : "任务正在等待 Codex 接管即梦页面。排队不会被误判为失败，也不会重复提交。",
    },
    filling: {
      title: "正在填写即梦任务",
      detail: "浏览器正在上传去重后的参考图，并填写提示词与生成参数。",
    },
    auto_confirming: {
      title: "积分已获自动放行",
      detail: `预计消耗 ${jimengTask.estimatedCredits ?? 0} 积分，未超过单视频 ${jimengTask.confirmationPolicy?.maxCreditsPerVideo ?? 300} 积分上限，系统正在自动确认。`,
    },
    awaiting_confirmation: {
      title: "需要确认积分消耗",
      detail: `预计消耗 ${jimengTask.estimatedCredits ?? "较多"} 积分，超过单视频 ${jimengTask.confirmationPolicy?.maxCreditsPerVideo ?? 300} 积分上限。请打开即梦人工确认后继续生成。`,
    },
    submitted: {
      title: "即梦已接收任务",
      detail: jimengTask.confirmationDecision === "auto_approved"
        ? `系统已自动确认 ${jimengTask.estimatedCredits ?? 0} 积分，${jimengTask.resultCallback?.installedAt ? "完成监听已启动" : "正在等待网页接管安装完成监听"}。`
        : `素材审计已通过，${jimengTask.resultCallback?.installedAt ? "完成监听已启动" : "正在等待网页接管安装完成监听"}。`,
    },
    awaiting_collection: {
      title: "等待回收即梦结果",
      detail: jimengTask.error || "即梦可能已经生成完成，浏览器接管程序需要重新检查并回收视频。",
    },
    collecting_result: {
      title: "正在下载并回传",
      detail: "已检测到即梦视频，内核正在下载、校验并归档到本镜候选。",
    },
    blocked_setup: {
      title: "等待即梦上传桥准备",
      detail: jimengTask.error || "浏览器尚未加载星火即梦上传桥。安装并刷新即梦页面后，任务会自动继续，不会重复提交。",
    },
    blocked_interference: {
      title: jimengTask.automation.interferenceDetectedAt
        ? "工作页异常，已安全暂停"
        : "网页自动化已暂停",
      detail: jimengTask.error || "工作页在接管后与任务检查点不一致。系统不会继续提交，会在安全校验后恢复。",
    },
    awaiting_manual: {
      title: "需要人工处理，已退出自动队列",
      detail: jimengTask.error || "该任务存在无法安全自动裁决的情况，已经隔离，不会阻塞后续视频任务。",
    },
    paused: {
      title: "网页自动化已暂停",
      detail: jimengTask.pausedAt
        ? `暂停于 ${jimengTask.pausedAt.replace("T", " ").slice(0, 19)}；恢复后会从原检查点继续，不会重复提交。`
        : "恢复后会从原检查点继续，不会重复提交。",
    },
    cancelled: {
      title: "网页自动化已取消",
      detail: jimengTask.cancelReason || "任务已终止；如远端已经提交，积分是否扣除以即梦账户为准。",
    },
    completed: {
      title: "即梦任务已完成",
      detail: jimengTask.manualResolution
        ? "人工选定并上传的视频已接管原任务，生成 Job 已结案，自动流水线将继续推进。"
        : "生成结果已下载并回传到本镜头的视频候选中。",
    },
    failed: {
      title: "即梦任务处理失败",
      detail: jimengTask.error || "网页自动化未完成，可检查页面后重新提交。",
    },
  }[jimengTask.state] : null;
  const jimengCanPause = Boolean(jimengTask && [
    "awaiting_browser", "filling", "auto_confirming", "awaiting_confirmation", "blocked_setup", "blocked_interference",
  ].includes(jimengTask.state));
  const jimengCanCancel = Boolean(jimengTask && !["completed", "failed", "cancelled"].includes(jimengTask.state));

  const resolveJimengManually = async () => {
    if (!jimengTask || jimengTask.state !== "awaiting_manual") return;
    setJimengTaskError("");
    if (!preferredVideo) {
      setJimengTaskError("请先在下方上传正确视频并将它设为优选，再确认已处理。");
      return;
    }
    const accepted = window.confirm(
      `确认用当前优选视频 ${preferredVideo.id} 完成 ${jimengTask.id}？\n\n确认后原即梦任务会结案，自动流水线将继续处理后续镜头。`,
    );
    if (!accepted) return;
    setJimengManualResolveBusy(true);
    try {
      const result = await api.resolveJimengManualTask(jimengTask.id, preferredVideo.id);
      setJimengTask(result.task);
      setJimengTaskPending(false);
      setJimengQueuePosition(null);
      setJimengQueueDepth(null);
      setVideoUploadNote(result.pipeline?.status === "running"
        ? `已用优选视频 ${result.asset.id} 完成人工结案；剧集自动流水线已从原检查点恢复。`
        : `已用优选视频 ${result.asset.id} 完成人工结案；原生成任务已结束，后续流程不再被它占用。`);
      window.dispatchEvent(new Event("starforge:shot-nav-changed"));
      reload();
    } catch (e) {
      setJimengTaskError(e instanceof Error ? e.message : String(e));
    } finally {
      setJimengManualResolveBusy(false);
    }
  };

  const pauseJimengTask = async () => {
    if (!jimengTask) return;
    setJimengControlBusy("pause");
    setJimengTaskError("");
    try {
      const result = await api.pauseJimengTask(jimengTask.id);
      setJimengTask(result.task);
    } catch (e) {
      setJimengTaskError(e instanceof Error ? e.message : String(e));
    } finally {
      setJimengControlBusy("");
    }
  };

  const resumeJimengTask = async () => {
    if (!jimengTask) return;
    setJimengControlBusy("resume");
    setJimengTaskError("");
    try {
      const result = await api.resumeJimengTask(jimengTask.id);
      setJimengTask(result.task);
      reload();
    } catch (e) {
      setJimengTaskError(e instanceof Error ? e.message : String(e));
    } finally {
      setJimengControlBusy("");
    }
  };

  const cancelJimengTask = async () => {
    if (!jimengTask) return;
    const submitted = Boolean(jimengTask.submittedAt || ["submitted", "awaiting_collection", "collecting_result"].includes(jimengTask.state));
    const accepted = window.confirm(
      submitted
        ? `取消 ${jimengTask.id}？\n\n远端任务可能已经提交并扣除积分，取消后系统不会继续回收该结果。`
        : `取消 ${jimengTask.id}？\n\n任务尚未提交到即梦，取消不会消耗积分。`,
    );
    if (!accepted) return;
    setJimengControlBusy("cancel");
    setJimengTaskError("");
    try {
      const result = await api.cancelJimengTask(jimengTask.id, "用户在自动化工作页取消了任务");
      setJimengTask(result.task);
      window.dispatchEvent(new Event("starforge:shot-nav-changed"));
      reload();
    } catch (e) {
      setJimengTaskError(e instanceof Error ? e.message : String(e));
    } finally {
      setJimengControlBusy("");
    }
  };

  return (
    <>
      <Crumbs items={[
        { label: "漫剧", href: "#/dramas" },
        { label: "分镜" },
      ]} />
      <h1>{data?.shot.code} {data?.shot.title}</h1>
      <p className="sub">分镜 #{data?.shot.ord} · 建议时长 {(data?.shot.durationMs ?? 0) / 1000} 秒</p>
      <ErrorLine text={error} />
      <ErrorLine text={promptError} />

      <div className="card">
        <div className="between"><h2>提示词</h2>
          <button onClick={() => void save()} disabled={saving || prompt === data?.shot.prompt}>
            {saving ? "保存中…" : "保存提示词"}
          </button>
        </div>
        <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)}
          placeholder="描述画面、主体、光线与镜头运动。这一条会被送去生成关键帧。" />
        <p className="hint">提示词会随任务快照一起存档；换供应商不会改变历史记录里当时发出去的内容。</p>
      </div>

      <AssetRefPanel shotId={shotId} onChanged={reload} />

      <ReferencePanel shotId={shotId} onChanged={reload} />

      <section className="prompt-engine-bar" aria-label="AI 提示词写作引擎">
        <div className="prompt-engine-copy">
          <span className="prompt-engine-kicker">AI WRITING ENGINE</span>
          <strong>提示词写作引擎</strong>
          <span>关键帧与视频提示词共用此选择；生成完成后先预览，再由你确认保存。</span>
        </div>
        <label className="prompt-engine-select">
          <span>当前引擎</span>
          <select
            value={promptProfileId}
            disabled={busyKind !== ""}
            onChange={(e) => {
              setPromptProfileId(e.target.value);
              setCodexPromptJob(null);
              setKeyframeWriteNote("");
              setVideoWriteNote("");
            }}
          >
            {!promptProfiles.data?.profiles.some((profile) => profile.id === "text-codex-local") && (
              <option value="text-codex-local">Codex · 提示词写作智能体</option>
            )}
            {(promptProfiles.data?.profiles ?? []).map((profile) => (
              <option key={profile.id} value={profile.id} disabled={!profile.enabled || profile.health?.ok === false}>
                {engineProfileLabel(profile, "prompt-writing")}
                {!profile.enabled || profile.health?.ok === false ? "（不可用）" : ""}
              </option>
            ))}
          </select>
        </label>
        <div className={`prompt-engine-mode ${promptUsesCodex ? "is-codex" : ""}`}>
          <span className="prompt-engine-pulse" />
          {promptUsesCodex ? "本机后台智能体 · 结构化校验" : "原有 API 通道 · 即时写入"}
        </div>
      </section>

      {/* 关键帧总图 */}
      <div ref={keyframeReviewRef} className={`card${activeReviewTarget === "keyframe" ? " prompt-review-card" : ""}`} style={{ borderColor: "#3d4453" }}>
        <div className="between" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>关键帧总图</h2>
          <button disabled={busyKind !== ""} onClick={() => void writePrompt("keyframe")}>
            {busyKind === "write-kf"
              ? (promptUsesCodex ? "Codex 写作中…" : "AI 写作中…")
              : (promptUsesCodex ? "Codex 写关键帧提示词" : "AI 写关键帧提示词")}
          </button>
        </div>
        <p className="hint" style={{ marginTop: 0 }}>
          由 AI 把整镜剧情按时间顺序拆成<strong>四段</strong>：左上 First、右上过渡1、左下过渡2、右下 Last，
          汇总成<strong>一张 2×2 四宫格总图</strong>的提示词。因为每格与成片同比例，四宫格拼合后的总图比例也与成片一致。
          生成时走<strong>参考图模式</strong>，传入的参考图就是本镜挂载的<strong>资产引用</strong>。
        </p>
        <ReferencePackingPreviewCard result={imagePacking.data} error={imagePacking.error} />
        <textarea value={keyframePrompt} onChange={(e) => { setKeyframePrompt(e.target.value); setPanels([]); }}
          placeholder="点右上角「AI 写关键帧提示词」，或直接手写整张总图的画面描述…" />
        {panels.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <div className="hint" style={{ marginBottom: 6 }}>
              AI 把这一镜按时间顺序拆成四段，对应 2×2 四宫格（每格与成片同比例，
              因此拼合后的总图比例也与成片一致）：
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              {panels.map((p, i) => (
                <div key={i} style={{ border: "1px solid var(--line)", borderRadius: 8, padding: "8px 10px" }}>
                  <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                    <span className="tag accent">{p.position ?? ["左上", "右上", "左下", "右下"][i]}</span>
                    <strong style={{ fontSize: 12.5 }}>{p.role ?? p.label}</strong>
                  </div>
                  <div className="hint" style={{ lineHeight: 1.6 }}>{p.description}</div>
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="row" style={{ marginTop: 10, flexWrap: "wrap" }}>
          <button disabled={busyKind !== "" || keyframePrompt === data?.shot.keyframePrompt}
            onClick={() => void saveKeyframePrompt()}>
            {busyKind === "save-kf" ? "保存中…" : "保存提示词"}
          </button>
          <label className="keyframe-generation-engine">
            <span>关键帧生图引擎</span>
            <select value={imageProfileId} disabled={busyKind !== ""} onChange={(e) => setImageProfileId(e.target.value)}>
              {!imageProfiles.data?.profiles.some((profile) => profile.id === "image-codex-local") && (
                <option value="image-codex-local">Codex · 关键帧总图智能体</option>
              )}
              {(imageProfiles.data?.profiles ?? []).map((profile) => (
                <option key={profile.id} value={profile.id} disabled={!profile.enabled || profile.health?.ok === false}>
                  {engineProfileLabel(profile, "keyframe-image")}{!profile.enabled || profile.health?.ok === false ? "（不可用）" : ""}
                </option>
              ))}
            </select>
          </label>
          <button className="primary" disabled={busyKind !== "" || !keyframePrompt.trim() || imageReferenceBlocked}
            onClick={() => void generate("image", keyframePrompt, { aspectRatio: data?.dramaAspect ?? "3:4" }, imageProfileId)}>
            {busyKind === "image"
              ? (imageUsesCodex ? "Codex 生图中…" : "生成中…")
              : (imageUsesCodex ? "Codex 生成关键帧总图" : "生成关键帧总图")}
          </button>
          <span className="hint">画幅 {data?.dramaAspect ?? "3:4"} · 2×2 四宫格 · 与成片同比例</span>
        </div>
        {keyframeWriteNote && <div className="prompt-write-note">{keyframeWriteNote}</div>}
        <ErrorLine text={keyframeError} />
      </div>

      {/* 视频 */}
      <div ref={videoReviewRef} className={`card${activeReviewTarget === "video" ? " prompt-review-card" : ""}`} style={{ borderColor: "#3d4453" }}>
        <div className="between" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>生视频</h2>
          <button disabled={busyKind !== ""} onClick={() => void writePrompt("video")}>
            {busyKind === "write-video"
              ? (promptUsesCodex ? "Codex 写作中…" : "AI 写作中…")
              : (promptUsesCodex ? "Codex 写视频提示词" : "AI 写视频提示词")}
          </button>
        </div>
        <p className="hint" style={{ marginTop: 0 }}>
          以<strong>动作过程与运镜</strong>为主，并且每个时间段都会标明对应关键帧总图的
          左上 First / 右上 过渡1 / 左下 过渡2 / 右下 Last 区域。与关键帧提示词是两回事，不要混用。
        </p>
        <ReferencePackingPreviewCard result={videoPacking.data} error={videoPacking.error} />
        <textarea value={videoPrompt} onChange={(e) => setVideoPrompt(e.target.value)}
          placeholder="点右上角「AI 写视频提示词」，或直接手写这一镜怎么动…" />
        {(videoPromptModelChanged || videoPromptModelUnknown) && (
          <div className="prompt-write-note" style={{ marginTop: 8 }}>
            {videoPromptModelChanged
              ? <>当前提示词保存于 <strong>{videoPromptModelDraft}</strong>，但当前选择的是 <strong>{currentVideoModel}</strong>。</>
              : <>这份旧提示词尚未记录所属模型，当前选择的是 <strong>{currentVideoModel}</strong>。</>}
            参考图会在提交时按当前模型重新编排；建议用当前模型重写提示词后再生成。
            <button className="ghost" style={{ marginLeft: 10, padding: "2px 8px", fontSize: 12 }}
              disabled={busyKind !== ""}
              onClick={() => void writePrompt("video")}>按当前模型重写</button>
          </div>
        )}
        <div className="row" style={{ marginTop: 10, flexWrap: "wrap" }}>
          <button disabled={busyKind !== "" || (videoPrompt === data?.shot.videoPrompt && videoPromptModelDraft === data?.shot.videoPromptModel)}
            onClick={() => void saveVideoPrompt()}>
            {busyKind === "save-video" ? "保存中…" : "保存提示词"}
          </button>
          <button disabled={!videoPrompt.trim()} onClick={() => void copyVideoPrompt()}>
            {videoCopied ? "已复制" : "复制提示词"}
          </button>
          <label className="keyframe-generation-engine">
            <span>视频生成引擎</span>
            <select value={videoProfileId} disabled={busyKind !== ""} onChange={(e) => setVideoProfileId(e.target.value)}>
              {(videoProfiles.data?.profiles ?? []).map((profile) => (
                <option key={profile.id} value={profile.id} disabled={!profile.enabled || profile.health?.ok === false}>
                  {engineProfileLabel(profile, "video-generation")}{!profile.enabled || profile.health?.ok === false ? "（不可用）" : ""}
                </option>
              ))}
            </select>
          </label>
          {videoUsesJimeng && (
            <label className="keyframe-generation-engine jimeng-model-selector">
              <span>即梦视频模型</span>
              <select
                value={selectedJimengVideoModel}
                disabled={busyKind !== "" || jimengTaskActive}
                onChange={(event) => setJimengVideoModel(event.target.value)}
              >
                {JIMENG_VIDEO_MODELS.map((model) => <option key={model} value={model}>{model}</option>)}
              </select>
            </label>
          )}
          <button className="primary" disabled={busyKind !== "" || !videoPrompt.trim() || !preferredKeyframe || videoReferenceBlocked || (videoUsesJimeng && jimengTaskActive)}
            onClick={() => void generate("video", videoPrompt, {
              aspectRatio: data?.dramaAspect ?? "3:4",
              durationSeconds: Math.round((data?.shot.durationMs ?? 5000) / 1000),
              ...(videoUsesJimeng ? { browserModel: selectedJimengVideoModel } : {}),
            }, videoProfileId)}>
            {busyKind === "video"
              ? "提交中…"
              : videoUsesJimeng && jimengTaskActive
                ? "即梦网页任务已创建"
                : videoUsesJimeng ? "提交即梦网页任务" : "生成视频"}
          </button>
          <span className="hint">
            画幅 {data?.dramaAspect ?? "3:4"} · {(data?.shot.durationMs ?? 0) / 1000} 秒 ·
            人脸井字预处理：{data?.dramaFaceGridEnabled ? "开" : "关"}
            {videoUsesJimeng ? ` · ${selectedJimengVideoModel} · 创建网页接管任务并回传候选` : ""}
          </span>
        </div>
        {jimengTask && jimengStateCopy && (
          <section className={`jimeng-task-card is-${jimengTask.state}`} aria-live="polite">
            <div className="jimeng-task-status-mark" aria-hidden="true"><span /></div>
            <div className="jimeng-task-copy">
              <div className="jimeng-task-kicker">JIMENG BROWSER TASK</div>
              <strong>{jimengStateCopy.title}</strong>
              <p>{jimengStateCopy.detail}</p>
              <div className="jimeng-task-meta">
                <span>{jimengTask.id}</span>
                <span>对话：{jimengTask.conversationTitle}</span>
                <span>模型：{jimengTask.browserModel}</span>
                <span>{jimengTask.referenceImages.length} 张唯一参考图</span>
                {jimengTask.uploadPolicy?.strategy === "clipboard-paste-prune-transient-duplicate" && (
                  <span>逐图上传 · 自动清理即梦重复副本</span>
                )}
                <span>检查点：{jimengTask.automation.checkpoint}</span>
                {jimengTask.state === "awaiting_browser" && jimengQueuePosition && jimengQueueDepth && (
                  <span>队列 {jimengQueuePosition}/{jimengQueueDepth}</span>
                )}
                {jimengTask.automation.uploadedReferenceCount > 0 && (
                  <span>已上传 {jimengTask.automation.uploadedReferenceCount}/{jimengTask.referenceImages.length}</span>
                )}
                {jimengTask.automation.lease && <span>自动化工作页已锁定</span>}
                {jimengTask.remoteProgressPercent != null && jimengTask.state !== "completed" && (
                  <span>即梦生成 {Math.round(jimengTask.remoteProgressPercent)}%</span>
                )}
                {jimengTask.estimatedCredits != null && <span>预计 {jimengTask.estimatedCredits} 积分</span>}
                {jimengTask.confirmationDecision === "auto_approved" && <span>系统自动确认</span>}
                {jimengTask.confirmationDecision === "manual_required" && <span>需人工确认</span>}
                {jimengTask.uploadAudit && <span>远端附件审计通过</span>}
                {jimengTask.manualResolution && <span>人工结案 · {jimengTask.manualResolution.assetId}</span>}
              </div>
            </div>
            <div className="jimeng-task-actions">
              {jimengTask.state === "awaiting_manual" && (
                <button
                  className="jimeng-task-resolve"
                  type="button"
                  disabled={jimengManualResolveBusy || !preferredVideo}
                  title={preferredVideo
                    ? `使用当前优选视频 ${preferredVideo.id} 完成本任务`
                    : "请先在下方上传正确视频并设为优选"}
                  onClick={() => void resolveJimengManually()}
                >
                  {jimengManualResolveBusy ? "正在核验并继续…" : preferredVideo ? "确认已人工处理" : "等待优选视频"}
                </button>
              )}
              {jimengTask.state === "paused" ? (
                <button
                  className="jimeng-task-pause"
                  type="button"
                  disabled={jimengControlBusy !== ""}
                  onClick={() => void resumeJimengTask()}
                >
                  {jimengControlBusy === "resume" ? "恢复中…" : "恢复自动化"}
                </button>
              ) : jimengCanPause && (
                <button
                  className="jimeng-task-pause"
                  type="button"
                  disabled={jimengControlBusy !== ""}
                  onClick={() => void pauseJimengTask()}
                >
                  {jimengControlBusy === "pause" ? "暂停中…" : "暂停自动化"}
                </button>
              )}
              {jimengCanCancel && (
                <button
                  className="jimeng-task-cancel"
                  type="button"
                  disabled={jimengControlBusy !== ""}
                  onClick={() => void cancelJimengTask()}
                >
                  {jimengControlBusy === "cancel" ? "取消中…" : "取消任务"}
                </button>
              )}
              <button
                className="jimeng-task-open"
                type="button"
                disabled={!["awaiting_confirmation", "blocked_setup", "blocked_interference", "awaiting_manual", "paused", "cancelled", "failed", "completed"].includes(jimengTask.state)}
                title={!["awaiting_confirmation", "blocked_setup", "blocked_interference", "awaiting_manual", "paused", "cancelled", "failed", "completed"].includes(jimengTask.state)
                  ? "自动执行期间工作页已锁定，避免人工操作破坏检查点"
                  : undefined}
                onClick={() => window.open(jimengTask.remoteUrl || jimengTask.pageUrl, "_blank", "noopener,noreferrer")}
              >
                {jimengTask.state === "awaiting_confirmation"
                  ? "打开即梦确认 ↗"
                  : jimengTask.state === "blocked_setup"
                    ? "打开即梦刷新 ↗"
                  : jimengTask.state === "blocked_interference"
                    ? "打开页面核对 ↗"
                    : jimengTask.state === "awaiting_manual"
                      ? "打开并人工处理 ↗"
                    : jimengTask.state === "paused"
                      ? "暂停中查看页面 ↗"
                    : jimengTask.state === "cancelled"
                      ? "查看已取消任务页 ↗"
                    : ["failed", "completed"].includes(jimengTask.state)
                      ? "查看即梦页面 ↗"
                      : "自动化工作页已锁定"}
              </button>
            </div>
          </section>
        )}
        {!jimengTask && jimengTaskPending && activeJimengJob && (
          <section className="jimeng-task-card is-initializing" aria-live="polite">
            <div className="jimeng-task-status-mark" aria-hidden="true"><span /></div>
            <div className="jimeng-task-copy">
              <div className="jimeng-task-kicker">JIMENG BROWSER TASK</div>
              <strong>正在创建即梦任务包</strong>
              <p>视频 Job 已进入网页自动化队列，任务包落盘后会自动接管；这不是任务丢失。</p>
              <div className="jimeng-task-meta"><span>{activeJimengJob.id}</span><span>初始化中</span></div>
            </div>
            <button className="jimeng-task-open" type="button" disabled>请稍候</button>
          </section>
        )}
        <ErrorLine text={jimengTaskError} />
        <div className="hint" style={{ marginTop: 8 }}>
          {preferredKeyframe
            ? `视频主参考：已优选关键帧 ${preferredKeyframe.width}×${preferredKeyframe.height}；手动模式请按提示词里的图号顺序上传到第三方平台，自动模式会按同一顺序传给 API。`
            : "生视频前请先在下方「关键帧图」生成并点击“优选”。未优选关键帧时不会提交视频任务。"}
        </div>
        {(videoPrompt.includes("【实际参考附件映射") || videoPrompt.includes("【参考图上传顺序与作用")) && (
          <div className="hint" style={{ marginTop: 4 }}>
            当前提示词已内置参考图编排作业单：关键帧、人物身份板、主要场景、道具板及板内编号都写在正文里。
          </div>
        )}
        {videoWriteNote && <div className="prompt-write-note">{videoWriteNote}</div>}
        <ErrorLine text={videoError} />
      </div>

      <div className="card">
        <h2>任务</h2>
        {!data?.jobs.length && <div className="empty">还没有任务。</div>}
        {data?.jobs.map((job) => <JobRow key={job.id} job={job} />)}
      </div>

      <h2>关键帧图</h2>
      <ErrorLine text={keyframeAssetError} />
      {grouped.image.length === 0 ? <div className="empty">还没有图。</div> : (
        <div className="assets" style={{ marginBottom: 20 }}>
          {grouped.image.map((a) => (
            <AssetCard
              key={a.id}
              asset={a}
              rejectedReason={activeRejectionByAsset.get(a.id)?.reason}
              onPick={() => void pick(a)}
              onReject={() => { setRejectingAsset(a); setRejectReason(""); setRejectError(""); }}
              onUnreject={() => void cancelRejections(a)}
            />
          ))}
        </div>
      )}

      <RejectionListCard
        title="关键帧必须规避"
        description="驳回理由会强制追加到下一次「AI 写关键帧提示词」和实际生图请求中。"
        rejections={activeKeyframeRejections}
        onChanged={reload}
      />

      <h2>视频</h2>
      <section className="external-video-upload">
        <div className="external-video-upload__copy">
          <span className="external-video-upload__kicker">EXTERNAL RETURN</span>
          <strong>系统外成片回传</strong>
          <span>反复生成仍不理想时，可把外部完成的视频直接归档到当前分镜。</span>
        </div>
        <div className="external-video-upload__actions">
          <label className={`external-video-upload__button${videoUploadBusy ? " is-busy" : ""}`}>
            <input
              type="file"
              accept=".mp4,.mov,.m4v,.webm,video/mp4,video/quicktime,video/webm"
              disabled={videoUploadBusy}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0] ?? null;
                event.currentTarget.value = "";
                void uploadExternalVideo(file);
              }}
            />
            {videoUploadBusy ? "正在校验并归档…" : "选择视频上传"}
          </label>
          <label className="external-video-upload__select">
            <input
              type="checkbox"
              checked={selectUploadedVideo}
              disabled={videoUploadBusy}
              onChange={(event) => setSelectUploadedVideo(event.target.checked)}
            />
            上传后直接优选
          </label>
        </div>
        <div className="external-video-upload__foot">
          支持 MP4 / MOV / M4V / WebM，单文件不超过 250MB；系统会校验尺寸、时长与内容指纹。
        </div>
      </section>
      {videoUploadNote && <div className="ok-box external-video-upload__note">{videoUploadNote}</div>}
      <ErrorLine text={videoAssetError} />
      {grouped.video.length === 0 ? <div className="empty">还没有视频。</div> : (
        <div className="assets">
          {grouped.video.map((a) => (
            <AssetCard
              key={a.id}
              asset={a}
              rejectedReason={activeRejectionByAsset.get(a.id)?.reason}
              onPick={() => void pick(a)}
              onReject={() => { setRejectingAsset(a); setRejectReason(""); setRejectError(""); }}
              onUnreject={() => void cancelRejections(a)}
            />
          ))}
        </div>
      )}

      <RejectionListCard
        title="视频必须规避"
        description="视频驳回理由会强制追加到下一次「AI 写视频提示词」和实际生视频请求中，确保返工时重点关注。"
        rejections={activeVideoRejections}
        onChanged={reload}
      />

      {rejectingAsset && (
        <div className="err-box" style={{ background: "#1f1a13", borderColor: "#6a5528", color: "var(--text)" }}>
          <h2 style={{ marginTop: 0 }}>驳回{rejectingLabel}候选</h2>
          <p className="hint" style={{ marginTop: 0 }}>
            必须填写驳回理由。理由会保存到本分镜，并在下一次「AI 写{rejectingLabel === "视频" ? "视频" : "关键帧"}提示词」和实际{rejectingLabel === "视频" ? "生视频" : "生图"}请求中作为硬性规避项。
          </p>
          <textarea value={rejectReason} onChange={(e) => setRejectReason(e.target.value)}
            rows={5} autoFocus placeholder={rejectingLabel === "视频"
              ? "例如：人物动作不符合分段节拍；镜头运动方向错误；末帧没有落到规定状态；不要出现字幕水印……"
              : "例如：左上 First 中人物脸型不一致；背景压缩墙结构错误；不要出现文字水印……"} />
          <div className="row" style={{ marginTop: 10 }}>
            <button className="primary" disabled={rejectBusy || !rejectReason.trim()} onClick={() => void reject()}>
              {rejectBusy ? "驳回中…" : "确认驳回"}
            </button>
            <button className="ghost" disabled={rejectBusy}
              onClick={() => { setRejectingAsset(null); setRejectReason(""); }}>取消</button>
          </div>
          <ErrorLine text={rejectError} />
        </div>
      )}
    </>
  );
}

function RejectionListCard({
  title, description, rejections, onChanged,
}: {
  title: string;
  description: string;
  rejections: Rejection[];
  onChanged: () => void;
}) {
  if (rejections.length === 0) return null;
  return (
    <div className="card" style={{ borderColor: "#5c4a24" }}>
      <h2>{title}（{rejections.length} 条生效）</h2>
      <p className="hint" style={{ marginTop: 0 }}>{description}</p>
      {rejections.map((r) => (
        <div className="job" key={r.id}>
          <span>• {r.reason}</span>
          <span className="row" style={{ gap: 6 }}>
            <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
              onClick={() => void api.resolveRejection(r.id, true).then(onChanged)}>取消驳回</button>
            <button className="ghost" style={{ padding: "2px 8px", fontSize: 12 }}
              onClick={() => void api.deleteRejection(r.id).then(onChanged)}>删除</button>
          </span>
        </div>
      ))}
    </div>
  );
}

function JobRow({ job }: { job: Job }) {
  const [currentJob, setCurrentJob] = useState(job);
  const [cancelling, setCancelling] = useState(false);
  useEffect(() => setCurrentJob(job), [job]);
  const tag = currentJob.status === "succeeded" ? "ok"
    : currentJob.status === "failed" ? "err"
    : currentJob.status === "running" ? "accent" : "warn";
  const cancel = async () => {
    if (currentJob.status !== "queued") return;
    if (!window.confirm(`取消排队任务 ${currentJob.id}？\n该任务尚未执行，不会调用供应商或消耗积分。`)) return;
    setCancelling(true);
    try {
      const result = await api.cancelJob(currentJob.id);
      setCurrentJob(result.job);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error));
    } finally {
      setCancelling(false);
    }
  };
  return (
    <div className="job">
      <span className="job-row-identity">
        <span>
          <span className="tag">{currentJob.capability}</span>{" "}
          <span style={{ marginLeft: 8 }}>{currentJob.profileLabel}</span>
        </span>
        <span className="job-task-id" title={currentJob.id}>任务编号 {currentJob.id}</span>
      </span>
      <span className="row">
        {currentJob.status === "queued" && (
          <button type="button" className="job-cancel-action" disabled={cancelling} onClick={() => void cancel()}>
            {cancelling ? "取消中…" : "取消排队"}
          </button>
        )}
        {currentJob.reviewKind && (currentJob.status === "succeeded" || currentJob.status === "failed") && (
          <a className="job-review-link" href={`#/shot/${currentJob.targetId}/review/${currentJob.id}`}>
            {currentJob.status === "failed" ? "查看原因" : "审核结果"}
          </a>
        )}
        {currentJob.status === "running" && currentJob.progress != null && (
          <span className="meta">{Math.round(currentJob.progress * 100)}%</span>
        )}
        <span className={`tag ${tag}`}>{currentJob.status}</span>
      </span>
      {currentJob.error && <span className="meta">{currentJob.error.message.slice(0, 120)}</span>}
    </div>
  );
}

function AssetCard({
  asset, onPick, rejectedReason, onReject, onUnreject,
}: {
  asset: Asset;
  onPick: () => void;
  rejectedReason?: string;
  onReject?: () => void;
  onUnreject?: () => void;
}) {
  const [viewing, setViewing] = useState(false);
  const url = `/api/assets/${asset.id}/file`;
  const rejected = Boolean(rejectedReason);
  return (
    <>
      <div className={`asset${asset.selected ? " selected" : ""}${asset.kind === "image" ? " clickable" : ""}`}>
        {asset.kind === "video"
          ? <video
              src={url}
              controls
              loop
              onLoadedMetadata={(event) => { event.currentTarget.muted = false; }}
            />
          : <img src={url} alt="" title="点击查看全图" onClick={() => setViewing(true)} />}
        <div className="bar">
          <span>
            {asset.kind} · {asset.width}×{asset.height}
            {asset.kind === "video" && asset.durationMs ? ` · ${(asset.durationMs / 1000).toFixed(1)} 秒` : ""}
            {asset.kind === "video" && !asset.jobId ? " · 外部回传" : ""}
          </span>
          <span className="row" style={{ gap: 4 }}>
            {rejected
              ? <span className="tag err">已驳回</span>
              : asset.selected
                ? <span>已优选</span>
                : <button className="ghost" style={{ padding: "2px 8px" }} onClick={onPick}>优选</button>}
            {!rejected && onReject && (
              <button className="ghost" style={{ padding: "2px 8px" }} onClick={onReject}>驳回</button>
            )}
            {rejected && onUnreject && (
              <button className="ghost" style={{ padding: "2px 8px" }} onClick={onUnreject}>取消驳回</button>
            )}
            {asset.kind === "image" && (
              <button className="ghost" style={{ padding: "2px 8px" }} onClick={() => setViewing(true)}>看全图</button>
            )}
          </span>
        </div>
        {rejectedReason && (
          <div className="hint" style={{ padding: "0 9px 9px", color: "#e5b567", lineHeight: 1.6 }}>
            驳回理由：{rejectedReason}
          </div>
        )}
      </div>
      {viewing && (
        <Lightbox
          url={url}
          kind={asset.kind}
          title={asset.kind === "image" ? "关键帧总图" : "视频"}
          meta={`${asset.width}×${asset.height}${asset.bytes ? ` · ${(asset.bytes / 1024 / 1024).toFixed(2)}MB` : ""}${asset.selected ? " · 已优选" : ""}`}
          actions={rejected && onUnreject ? (
            <button className="primary" onClick={() => { setViewing(false); onUnreject(); }}>取消驳回</button>
          ) : null}
          onClose={() => setViewing(false)}
        />
      )}
    </>
  );
}

// ── 供应商组合 ────────────────────────────────────────────────────
type TestState = { ok: boolean; message: string; note?: string } | null;

function formatMicros(micros: number, currency: string): string {
  const amount = micros / 1_000_000;
  try {
    return new Intl.NumberFormat("zh-CN", {
      style: "currency", currency, maximumFractionDigits: amount < 10 ? 2 : 0,
    }).format(amount);
  } catch {
    return `${amount.toFixed(amount < 10 ? 2 : 0)} ${currency}`;
  }
}

function costAmounts(amounts: CostCurrencyAmount[], key: keyof Omit<CostCurrencyAmount, "currency"> = "committedMicros") {
  if (amounts.length === 0) return "未计价";
  return amounts.map((amount) => formatMicros(amount[key], amount.currency)).join(" + ");
}

function CostMetric({ group, compact = false }: { group: CostMetrics | CostGroup; compact?: boolean }) {
  return (
    <div className="cost-metric">
      {"label" in group && <strong>{group.label}</strong>}
      <span className="cost-number">{costAmounts(group.amounts)}</span>
      <span className="hint">{group.jobs} 个任务 · 成功 {group.succeededJobs} · 失败 {group.failedJobs}</span>
      {!compact && (group.activeJobs > 0 || group.queuedJobs > 0) && (
        <span className="hint">进行中 {group.activeJobs} · 排队 {group.queuedJobs}</span>
      )}
      {group.unpricedJobs > 0 && <span className="hint">{group.unpricedJobs} 个本地/未定价任务未计入</span>}
    </div>
  );
}

function CostSummaryCard() {
  const { data, error, loading, reload } = useAsync(() => api.costs(), []);
  const summary = data?.summary;
  return (
    <div className="card cost-card">
      <div className="between">
        <div>
          <h2 style={{ margin: 0 }}>成本估算</h2>
          <p className="hint" style={{ marginBottom: 0 }}>来自任务创建时保存的供应商价格快照；是预算估算，不是供应商实际账单。</p>
        </div>
        <button className="ghost" disabled={loading} onClick={reload}>{loading ? "刷新中…" : "刷新"}</button>
      </div>
      <ErrorLine text={error} />
      {summary && (
        <>
          <div className="cost-overview">
            <CostMetric group={summary.overall} />
            <div className="cost-split">
              <span>成功已估：{costAmounts(summary.overall.amounts, "succeededMicros")}</span>
              {summary.overall.failedJobs > 0 && <span>失败可能消耗：{costAmounts(summary.overall.amounts, "failedMicros")}</span>}
              {(summary.overall.activeJobs > 0 || summary.overall.queuedJobs > 0) && <span>待执行预估：{costAmounts(summary.overall.amounts, "activeMicros")}</span>}
            </div>
          </div>
          {summary.byCapability.length > 0 && (
            <div className="cost-grid">
              {summary.byCapability.map((group) => <CostMetric key={group.key} group={group} compact />)}
            </div>
          )}
          {summary.byProfile.length > 0 && (
            <details className="cost-details">
              <summary>按供应商组合查看（{summary.byProfile.length}）</summary>
              <div className="cost-profile-list">
                {summary.byProfile.map((group) => <CostMetric key={group.key} group={group} compact />)}
              </div>
            </details>
          )}
        </>
      )}
    </div>
  );
}

function ProfileEditor({ profile, onSaved }: { profile: Profile; onSaved: () => void }) {
  const fields = profile.configFields ?? [];
  const [label, setLabel] = useState(profile.label);
  const [priority, setPriority] = useState(String(profile.priority));
  const [config, setConfig] = useState<Record<string, string>>({});
  const [secret, setSecret] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [manualModel, setManualModel] = useState(false);
  const [test, setTest] = useState<TestState>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const f of fields) {
      const v = profile.config[f.key];
      next[f.key] = v === undefined || v === null ? "" : String(v);
    }
    setConfig(next);
    setLabel(profile.label);
    setPriority(String(profile.priority));
    setSecret("");
    setModels([]);
    setTest(null);
    // 注意：这里不清空 note。保存后会触发重新加载，若在此清空，
    // 「已保存」提示会立刻消失，用户会以为没保存成功。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile.id, profile.adapter, JSON.stringify(profile.config), profile.label, profile.priority]);

  const health = profile.health;
  const usable = health?.ok ?? false;

  /** 模型下拉候选：测试取回的 + 适配器默认建议 + 当前值 */
  const modelOptions = useMemo(() => {
    const set = new Set<string>();
    for (const m of models) set.add(m);
    for (const m of profile.modelSuggestions ?? []) set.add(m);
    const current = config.model;
    if (current) set.add(current);
    return [...set];
  }, [models, profile.modelSuggestions, config.model]);

  /** 组装当前表单对应的 config */
  const buildConfig = useCallback(() => {
    const next: Record<string, unknown> = { ...profile.config };
    for (const f of fields) {
      const raw = (config[f.key] ?? "").trim();
      if (!raw) { delete next[f.key]; continue; }
      next[f.key] = f.kind === "number" ? Number(raw) : raw;
    }
    return next;
  }, [config, fields, profile.config]);

  const runTest = async () => {
    setBusy("test"); setError(""); setTest(null); setNote("");
    try {
      const res = await api.testConnection({
        adapter: profile.adapter,
        profileId: profile.id,
        capability: profile.capability,
        config: buildConfig(),
        secret: secret.trim() || undefined,
      });
      const r = res.result;
      if (r.ok) {
        setModels(r.models);
        setTest({
          ok: true,
          message: r.models.length ? `连接正常，取回 ${r.models.length} 个模型` : "连接正常",
          note: r.note,
        });
      } else {
        setTest({ ok: false, message: r.error?.message ?? "连接失败" });
      }
    } catch (e) {
      setTest({ ok: false, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy("");
    }
  };

  const saveAll = async () => {
    setBusy("save"); setError(""); setNote("");
    try {
      const patch: Partial<Profile> = {
        label: label.trim() || profile.label,
        priority: Number(priority) || profile.priority,
        config: buildConfig(),
      };
      await api.updateProfile(profile.id, patch);
      if (secret.trim()) await api.setProfileSecret(profile.id, secret.trim());
      setSecret("");
      setNote("已保存");
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const saveSecretOnly = async () => {
    if (!secret.trim()) return;
    setBusy("secret"); setError(""); setNote("");
    try {
      await api.setProfileSecret(profile.id, secret.trim());
      setSecret("");
      setNote("密钥已保存到本地库");
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const clearSecret = async () => {
    setBusy("secret"); setError(""); setNote("");
    try {
      await api.clearProfileSecret(profile.id);
      setNote("密钥已清除");
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const setEnabled = async (enabled: boolean) => {
    setBusy("toggle"); setError("");
    try { await api.updateProfile(profile.id, { enabled }); onSaved(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const setDefault = async () => {
    setBusy("toggle"); setError(""); setNote("");
    try {
      await api.updateProfile(profile.id, { priority: 1, enabled: true });
      setNote("已设为默认模式（优先级 1）");
      onSaved();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const duplicate = async () => {
    setBusy("dup"); setError(""); setNote("");
    try {
      const created = await api.createProfile({
        label: `${profile.label} 副本`,
        capability: profile.capability,
        adapter: profile.adapter,
        enabled: true,
        priority: profile.priority + 1,
        config: buildConfig(),
        secretRef: profile.secretRef,
        transfer: profile.transfer,
        features: profile.features,
        pricing: profile.pricing,
      });
      setNote(`已另存为新模式「${created.profile.label}」，可改名后保存`);
      onSaved();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const remove = async () => {
    const accepted = window.confirm(
      `确定删除配置方案「${profile.label}」？\n\n删除后不会在服务重启时自动恢复；已经创建的历史任务保留当时的配置快照，不受影响。`,
    );
    if (!accepted) return;
    setBusy("delete"); setError(""); setNote("");
    try {
      await api.deleteProfile(profile.id);
      // 当前浏览器若把它记成了某个工作流的默认通路，一并清掉陈旧选择。
      try {
        const staleKeys: string[] = [];
        for (let index = 0; index < localStorage.length; index += 1) {
          const key = localStorage.key(index);
          if (key?.startsWith("kernel.engine.") && localStorage.getItem(key) === profile.id) staleKeys.push(key);
        }
        staleKeys.forEach((key) => localStorage.removeItem(key));
      } catch { /* 浏览器禁用存储时无需额外处理 */ }
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy("");
    }
  };

  return (
    <div className={`card profile${profile.enabled ? " enabled" : ""}`} data-profile-id={profile.id}>
      <div className="between">
        <input value={label} onChange={(e) => setLabel(e.target.value)}
          style={{ fontWeight: 600, maxWidth: 260 }} />
        <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <span className={`tag ${usable ? "ok" : "warn"}`}>{usable ? "可执行" : "未配置"}</span>
          <button className="ghost" style={{ padding: "2px 9px", fontSize: 12 }}
            disabled={busy !== ""} onClick={() => void setEnabled(!profile.enabled)}>
            {profile.enabled ? "停用" : "启用"}
          </button>
        </span>
      </div>

      {!usable && health?.problems.length ? (
        <p className="hint" style={{ color: "#e5b567" }}>{health.problems.join("；")}</p>
      ) : null}

      {profile.secretRef && (
        <div style={{ marginTop: 12 }}>
          <label className="mono" style={{ fontSize: 12 }}>密钥（{profile.secretRef}）</label>
          <div className="row" style={{ marginTop: 5 }}>
            <input type="password" value={secret} autoComplete="off"
              placeholder={health?.secretSet ? `已设置 ${health.secretHint} · 输入新值可覆盖` : "粘贴密钥"}
              onChange={(e) => setSecret(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void saveSecretOnly(); }} />
            <button disabled={busy !== "" || !secret.trim()} onClick={() => void saveSecretOnly()}>只存密钥</button>
            {health?.secretSet && (
              <button disabled={busy !== ""} onClick={() => void clearSecret()}>清除</button>
            )}
          </div>
          {health?.secretSet && (
            <p className="hint" style={{ color: "#3ecf8e" }}>
              已设置 {health.secretHint} · 来源：{health.secretSource === "stored" ? "本地库（界面填写）" : "环境变量"}
            </p>
          )}
        </div>
      )}

      {fields.length > 0 && (
        <div style={{ marginTop: 14 }}>
          <div className="between">
            <label className="mono" style={{ fontSize: 12 }}>接入配置</label>
            <div className="row">
              <button disabled={busy !== ""} onClick={() => void runTest()}>
                {busy === "test" ? "测试中…" : "测试连接"}
              </button>
              <button className="primary" disabled={busy !== ""} onClick={() => void saveAll()}>
                {busy === "save" ? "保存中…" : "保存"}
              </button>
            </div>
          </div>

          {test && (
            <p className="hint" style={{ color: test.ok ? "#3ecf8e" : "#ef6b6b", marginTop: 6 }}>
              {test.ok ? "✓ " : "✕ "}{test.message}{test.note ? ` · ${test.note}` : ""}
            </p>
          )}

          <div className="grid cols-2" style={{ marginTop: 8 }}>
            {fields.map((f) => {
              const isModel = f.key === "model";
              return (
                <div key={f.key}>
                  <div className="between" style={{ marginBottom: 3 }}>
                    <span className="hint">{f.label}</span>
                    {isModel && modelOptions.length > 0 && (
                      <button className="ghost" style={{ padding: "0 6px", fontSize: 11 }}
                        onClick={() => setManualModel((v) => !v)}>
                        {manualModel ? "用下拉" : "手动输入"}
                      </button>
                    )}
                  </div>
                  {f.kind === "select" && f.options?.length ? (
                    <select value={config[f.key] ?? ""}
                      onChange={(e) => setConfig((prev) => ({ ...prev, [f.key]: e.target.value }))}>
                      {f.options.map((option) => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </select>
                  ) : isModel && modelOptions.length > 0 && !manualModel ? (
                    <select value={config[f.key] ?? ""}
                      onChange={(e) => setConfig((prev) => ({ ...prev, [f.key]: e.target.value }))}>
                      <option value="">（未选择）</option>
                      {modelOptions.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  ) : (
                    <input type={f.kind === "number" ? "number" : "text"}
                      value={config[f.key] ?? ""} placeholder={f.placeholder}
                      onChange={(e) => setConfig((prev) => ({ ...prev, [f.key]: e.target.value }))} />
                  )}
                  {f.help && <p className="hint" style={{ marginTop: 3 }}>{f.help}</p>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="row" style={{ marginTop: 12, flexWrap: "wrap" }}>
        <label className="hint" style={{ display: "flex", alignItems: "center", gap: 6 }}>
          优先级
          <input value={priority} onChange={(e) => setPriority(e.target.value)}
            style={{ width: 70, padding: "5px 8px" }} />
        </label>
        <button className="ghost" disabled={busy !== ""} onClick={() => void setDefault()}>设为默认模式</button>
        <button className="ghost" disabled={busy !== ""} onClick={() => void duplicate()}>另存为新模式</button>
        <button className="job-cancel-action" disabled={busy !== ""} onClick={() => void remove()}>
          {busy === "delete" ? "删除中…" : "删除方案"}
        </button>
      </div>

      <dl className="kv">
        <dt>适配器</dt><dd className="mono">{profile.adapter}</dd>
        <dt>外发内容</dt><dd>{profile.transfer.dataClasses.length ? profile.transfer.dataClasses.join("、") : "不外发"}</dd>
        <dt>传输形态</dt><dd className="mono">{profile.transfer.payloadShape}</dd>
        {profile.transfer.note && (<><dt>说明</dt><dd>{profile.transfer.note}</dd></>)}
      </dl>

      {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}
      <ErrorLine text={error} />
    </div>
  );
}

function ReferenceHostCard() {
  const { data, reload } = useAsync(() => api.referenceHost(), []);
  const [config, setConfig] = useState<ReferenceHostConfig>({ adapter: "tmpfiles" });
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (data?.config) setConfig(data.config);
  }, [data]);

  const save = async () => {
    setBusy("save"); setError(""); setNote("");
    try {
      await api.saveReferenceHost(config);
      setNote("已保存");
      reload();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const probe = async () => {
    setBusy("probe"); setError(""); setNote("");
    try {
      await api.saveReferenceHost(config);
      const res = await api.probeReferenceHost();
      if (res.result.ok) {
        setNote(`外链可用：${res.result.provider} · ${res.result.url}`);
        reload();
      } else {
        setError(`外链不可用：${res.result.error?.message ?? "未知错误"}`);
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  return (
    <div className="card" style={{ borderColor: "#3d4453" }}>
      <div className="between">
        <h2 style={{ margin: 0 }}>参考图外链（图床）</h2>
        <span className="tag accent">图生图必需</span>
      </div>
      <p className="hint" style={{ marginTop: 6 }}>
        部分生图/改图接口只接受<strong>公网可访问</strong>的图片地址。挂载在本机的参考图会先经由这里
        变成公网直链，再提交给模型。同一个文件只上传一次。
      </p>
      <p className="hint" style={{ marginTop: 4 }}>
        <strong>推荐用自建图床</strong>：文件存在你自己的磁盘上，经 Cloudflare 隧道暴露，
        不会被供应商的下载器限流（免费图床被限流是实际踩过的坑）。
        先 <code>npm run tunnel</code>，再回来点「自检」。
      </p>
      <div className="grid cols-2" style={{ marginTop: 10 }}>
        <div>
          <div className="hint" style={{ marginBottom: 3 }}>提供商</div>
          <select value={config.adapter}
            onChange={(e) => setConfig({ ...config, adapter: e.target.value as ReferenceHostConfig["adapter"] })}>
            <option value="self">自建图床（内核自己托管，最稳，推荐）</option>
            <option value="auto">自动切换免费图床（uguu → x0 → tmpfiles）</option>
            <option value="tmpfiles">tmpfiles.org（约 1 小时有效）</option>
            <option value="uguu">uguu.se（约 3 小时有效）</option>
            <option value="x0">x0.at</option>
            <option value="custom">自定义图床（POST 上传，返回 URL）</option>
            <option value="none">关闭（只接受已给好的公网 URL）</option>
          </select>
        </div>
        {config.adapter === "self" && (
          <div>
            <div className="hint" style={{ marginBottom: 3 }}>公网访问地址</div>
            <input value={config.publicBaseUrl ?? ""} placeholder="https://xxxx.trycloudflare.com"
              onChange={(e) => setConfig({ ...config, publicBaseUrl: e.target.value })} />
            <p className="hint" style={{ marginTop: 3 }}>
              跑 <code>npm run tunnel</code> 会自动建立隧道并填好这里
            </p>
          </div>
        )}
        {config.adapter === "custom" && (
          <>
            <div>
              <div className="hint" style={{ marginBottom: 3 }}>上传地址</div>
              <input value={config.customEndpoint ?? ""} placeholder="https://your-host.com/upload"
                onChange={(e) => setConfig({ ...config, customEndpoint: e.target.value })} />
            </div>
            <div>
              <div className="hint" style={{ marginBottom: 3 }}>表单字段名</div>
              <input value={config.customField ?? ""} placeholder="file"
                onChange={(e) => setConfig({ ...config, customField: e.target.value })} />
            </div>
          </>
        )}
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <button className="primary" disabled={busy !== ""} onClick={() => void save()}>
          {busy === "save" ? "保存中…" : "保存"}
        </button>
        <button disabled={busy !== "" || config.adapter === "none"} onClick={() => void probe()}>
          {busy === "probe" ? "自检中…" : "自检"}
        </button>
      </div>
      {note && <p className="hint" style={{ color: "#3ecf8e", wordBreak: "break-all" }}>{note}</p>}
      <ErrorLine text={error} />
    </div>
  );
}

function ProfilesView() {
  const { data, error, reload } = useAsync(() => api.profiles(), []);
  const byCapability = useMemo(() => {
    const map = new Map<string, Profile[]>();
    for (const p of data?.profiles ?? []) {
      const list = map.get(p.capability) ?? [];
      list.push(p);
      map.set(p.capability, list);
    }
    return map;
  }, [data]);

  const label: Record<string, string> = { text: "文本", image: "生图", video: "生视频", voice: "配音" };

  return (
    <>
      <h1>供应商组合</h1>
      <p className="sub">
        填好地址和密钥后点「测试连接」可以验证并拉取模型列表；保存下来就是一组固化模式，
        以后直接选用，不用再重填。同能力域可以存多组，优先级小的会被自动选中。
      </p>
      <ErrorLine text={error} />
      <CostSummaryCard />
      <ReferenceHostCard />
      {[...byCapability.entries()].map(([capability, profiles]) => (
        <div key={capability}>
          <h2>{label[capability] ?? capability}</h2>
          <div className="grid cols-2">
            {profiles.map((p) => <ProfileEditor key={p.id} profile={p} onSaved={reload} />)}
          </div>
        </div>
      ))}
    </>
  );
}
// ── 外壳 ──────────────────────────────────────────────────────────
/** 漫剧树形导航：漫剧 → 剧集 → 分镜，按需懒加载。 */
function DramaNavTree({ route }: { route: Route }) {
  const dramas = useAsync(() => api.dramas(), []);
  const [expandedDramas, setExpandedDramas] = useState<Set<string>>(new Set());
  const [expandedEpisodes, setExpandedEpisodes] = useState<Set<string>>(new Set());
  const [episodesByDrama, setEpisodesByDrama] = useState<Record<string, Episode[]>>({});
  const [shotsByEpisode, setShotsByEpisode] = useState<Record<string, Shot[]>>({});
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const [activePath, setActivePath] = useState<{ dramaId?: string; episodeId?: string }>({});
  const loadedEpisodeIdsRef = useRef<string[]>([]);

  const addTo = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, id: string) =>
    setter((prev) => new Set(prev).add(id));
  const markLoading = (id: string) => setLoading((prev) => new Set(prev).add(id));
  const clearLoading = (id: string) => setLoading((prev) => {
    const next = new Set(prev);
    next.delete(id);
    return next;
  });

  const loadDrama = async (dramaId: string) => {
    if (episodesByDrama[dramaId]) return;
    markLoading(dramaId);
    try {
      const result = await api.drama(dramaId);
      setEpisodesByDrama((prev) => ({ ...prev, [dramaId]: result.episodes }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      clearLoading(dramaId);
    }
  };

  const loadEpisode = async (episodeId: string) => {
    if (shotsByEpisode[episodeId]) return;
    markLoading(episodeId);
    try {
      const result = await api.episode(episodeId);
      setShotsByEpisode((prev) => ({ ...prev, [episodeId]: result.shots }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      clearLoading(episodeId);
    }
  };

  useEffect(() => {
    loadedEpisodeIdsRef.current = Object.keys(shotsByEpisode);
  }, [shotsByEpisode]);

  // 视频优选/驳回后，左侧导航已加载的剧集立即重取状态点，不要求刷新整页。
  useEffect(() => {
    const refresh = async () => {
      const episodeIds = loadedEpisodeIdsRef.current;
      if (episodeIds.length === 0) return;
      try {
        const results = await Promise.all(episodeIds.map((episodeId) => api.episode(episodeId)));
        setShotsByEpisode((prev) => {
          const next = { ...prev };
          results.forEach((result, index) => {
            const episodeId = episodeIds[index];
            if (next[episodeId]) next[episodeId] = result.shots;
          });
          return next;
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    };
    window.addEventListener("starforge:shot-nav-changed", refresh);
    return () => window.removeEventListener("starforge:shot-nav-changed", refresh);
  }, []);

  // 总装成片在后台渲染成功后，刷新已展开的剧集完成态圆点。
  useEffect(() => {
    const refresh = async () => {
      const dramaIds = Object.keys(episodesByDrama);
      if (dramaIds.length === 0) return;
      try {
        const results = await Promise.all(dramaIds.map((dramaId) => api.drama(dramaId)));
        setEpisodesByDrama((prev) => {
          const next = { ...prev };
          results.forEach((result, index) => { next[dramaIds[index]] = result.episodes; });
          return next;
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    };
    window.addEventListener("starforge:assembly-status-changed", refresh);
    return () => window.removeEventListener("starforge:assembly-status-changed", refresh);
  }, [episodesByDrama]);

  useEffect(() => {
    let cancelled = false;
    const reveal = async () => {
      try {
        if (route.name === "drama") {
          setActivePath({ dramaId: route.id });
          addTo(setExpandedDramas, route.id);
          if (!episodesByDrama[route.id]) {
            const result = await api.drama(route.id);
            if (!cancelled) setEpisodesByDrama((prev) => ({ ...prev, [route.id]: result.episodes }));
          }
        } else if (route.name === "episode") {
          const result = await api.episode(route.id);
          if (cancelled) return;
          const dramaId = result.episode.dramaId;
          setActivePath({ dramaId, episodeId: route.id });
          addTo(setExpandedDramas, dramaId);
          addTo(setExpandedEpisodes, route.id);
          setShotsByEpisode((prev) => ({ ...prev, [route.id]: result.shots }));
          if (!episodesByDrama[dramaId]) {
            const drama = await api.drama(dramaId);
            if (!cancelled) setEpisodesByDrama((prev) => ({ ...prev, [dramaId]: drama.episodes }));
          }
        } else if (route.name === "shot") {
          const shot = await api.shot(route.id);
          const episodeId = shot.shot.episodeId;
          const episode = await api.episode(episodeId);
          if (cancelled) return;
          const dramaId = episode.episode.dramaId;
          setActivePath({ dramaId, episodeId });
          addTo(setExpandedDramas, dramaId);
          addTo(setExpandedEpisodes, episodeId);
          setShotsByEpisode((prev) => ({ ...prev, [episodeId]: episode.shots }));
          if (!episodesByDrama[dramaId]) {
            const drama = await api.drama(dramaId);
            if (!cancelled) setEpisodesByDrama((prev) => ({ ...prev, [dramaId]: drama.episodes }));
          }
        } else {
          setActivePath({});
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void reveal();
    return () => { cancelled = true; };
  }, [route.name, "id" in route ? route.id : ""]);

  const toggleDrama = async (dramaId: string) => {
    const opening = !expandedDramas.has(dramaId);
    setExpandedDramas((prev) => {
      const next = new Set(prev);
      next.has(dramaId) ? next.delete(dramaId) : next.add(dramaId);
      return next;
    });
    if (opening) await loadDrama(dramaId);
  };

  const toggleEpisode = async (episodeId: string) => {
    const opening = !expandedEpisodes.has(episodeId);
    setExpandedEpisodes((prev) => {
      const next = new Set(prev);
      next.has(episodeId) ? next.delete(episodeId) : next.add(episodeId);
      return next;
    });
    if (opening) await loadEpisode(episodeId);
  };

  return (
    <>
      {error && <div className="hint" style={{ color: "#e5b567", padding: "2px 10px" }}>{error}</div>}
      <div className="nav-sub">
        {(dramas.data?.dramas ?? []).map((drama) => {
          const dramaOpen = expandedDramas.has(drama.id);
          const episodes = episodesByDrama[drama.id];
          return (
            <div key={drama.id}>
              <div className="nav-row">
                <a href={`#/drama/${drama.id}`}
                  className={`nav-group${activePath.dramaId === drama.id ? " active" : ""}`}>
                  <span>{drama.title}</span>
                </a>
                <button className="nav-toggle" onClick={() => void toggleDrama(drama.id)}>
                  {loading.has(drama.id) ? "…" : dramaOpen ? "▾" : "▸"}
                </button>
              </div>
              {dramaOpen && (
                <div className="nav-sub nav-sub-nested">
                  {episodes?.map((episode) => {
                    const episodeOpen = expandedEpisodes.has(episode.id);
                    const shots = shotsByEpisode[episode.id];
                    return (
                      <div key={episode.id}>
                        <div className="nav-row">
                          <a href={`#/episode/${episode.id}`}
                            title={episode.assemblyComplete ? "该集总装已完成" : undefined}
                            className={`nav-entity${episode.assemblyComplete ? " has-preferred" : ""}${activePath.episodeId === episode.id ? " active" : ""}`}>
                            <span className="nav-entity-name">
                              {episode.assemblyComplete && <span className="asset-complete-dot" aria-label="总装已完成" />}
                              <span>{episode.code} {episode.title}</span>
                            </span>
                          </a>
                          <button className="nav-toggle" onClick={() => void toggleEpisode(episode.id)}>
                            {loading.has(episode.id) ? "…" : episodeOpen ? "▾" : "▸"}
                          </button>
                        </div>
                        {episodeOpen && (
                          <div className="nav-sub nav-sub-nested">
                            {shots?.map((shot) => (
                              <a key={shot.id} href={`#/shot/${shot.id}`}
                                title={shot.hasPreferredVideo ? "该分镜已有优选视频" : undefined}
                                className={`nav-shot${shot.hasPreferredVideo ? " has-video" : ""}${route.name === "shot" && route.id === shot.id ? " active" : ""}`}>
                                <span className="nav-shot-label">{shot.code} {shot.title}</span>
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {!episodes && <div className="hint" style={{ padding: "4px 8px" }}>暂无剧集</div>}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

/** 资产库导航：二级=种类，三级=业务分类，再下钻到具体实体。 */
function AssetNavTree({ route }: { route: Route }) {
  const dramas = useAsync(() => api.dramas(), []);
  const [dramaId, setDramaId] = useState(() => localStorage.getItem("kernel.dramaId") ?? "");

  useEffect(() => {
    const list = dramas.data?.dramas ?? [];
    if (list.length === 0) return;
    if (!dramaId || !list.some((d) => d.id === dramaId)) {
      setDramaId(list[0].id);
      localStorage.setItem("kernel.dramaId", list[0].id);
    }
  }, [dramas.data, dramaId]);

  const { data } = useAsync(
    () => (dramaId ? api.assetItems(dramaId) : Promise.resolve({ items: [] as AssetItem[] })),
    [dramaId],
  );

  const [expanded, setExpanded] = useState<Set<string>>(() => new Set([
    "character", "character:character-main", "character:character-supporting",
  ]));

  // 种类 → 三级分类 → 实体 → 条目
  const tree = useMemo(() => {
    const byKind = new Map<string, Map<string, Map<string, AssetItem[]>>>();
    for (const item of data?.items ?? []) {
      const categories = byKind.get(item.kind) ?? new Map<string, Map<string, AssetItem[]>>();
      const entities = categories.get(item.category) ?? new Map<string, AssetItem[]>();
      const key = item.entityCode || item.entityName;
      const list = entities.get(key) ?? [];
      list.push(item);
      entities.set(key, list);
      categories.set(item.category, entities);
      byKind.set(item.kind, categories);
    }
    return byKind;
  }, [data]);

  useEffect(() => {
    const items = data?.items ?? [];
    const activeItem = route.name === "entity"
      ? items.find((item) => item.kind === route.kind && (item.entityCode || item.entityName) === route.code)
      : route.name === "asset"
        ? items.find((item) => item.id === route.id)
        : undefined;
    if (!activeItem) return;
    setExpanded((current) => new Set([...current, activeItem.kind, `${activeItem.kind}:${activeItem.category}`]));
  }, [data, route]);

  const toggle = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const kindOrder = ["character", "location", "prop", "visual-system"];

  return (
    <>
      <div className="nav-sub">
        {kindOrder.filter((k) => tree.has(k)).map((kind) => {
          const categories = tree.get(kind)!;
          const total = [...categories.values()].reduce(
            (kindTotal, entities) => kindTotal + [...entities.values()].reduce((entityTotal, list) => entityTotal + list.length, 0), 0,
          );
          const isOpen = expanded.has(kind);
          return (
            <div className="nav-tree-branch" key={kind}>
              <button className="nav-group" onClick={() => toggle(kind)}>
                <span><i>{isOpen ? "−" : "+"}</i>{KIND_LABEL[kind] ?? kind}</span>
                <b>{total}</b>
              </button>
              {isOpen && (
                <div className="nav-sub nav-sub-nested">
                  {[...categories.entries()]
                    .sort((a, b) => CATEGORY_ORDER.indexOf(a[0] as AssetCategory) - CATEGORY_ORDER.indexOf(b[0] as AssetCategory))
                    .map(([categoryKey, entities]) => {
                    const branchKey = `${kind}:${categoryKey}`;
                    const categoryOpen = expanded.has(branchKey);
                    const categoryTotal = [...entities.values()].reduce((sum, list) => sum + list.length, 0);
                    return (
                      <div className="nav-category-branch" key={categoryKey}>
                        <button className="nav-category" onClick={() => toggle(branchKey)}>
                          <span>{categoryOpen ? "▾" : "▸"} {categoryLabel(categoryKey)}</span><b>{categoryTotal}</b>
                        </button>
                        {categoryOpen && (
                          <div className="nav-entity-list">
                            {[...entities.entries()].sort((a, b) => (a[1][0]?.entityName ?? "").localeCompare(b[1][0]?.entityName ?? "", "zh")).map(([code, list]) => {
                              const active = route.name === "entity" && route.code === code;
                              const approved = list.filter((i) => Boolean(i.approvedAssetId)).length;
                              const hasPreferred = approved > 0;
                              return (
                                <a key={code} href={`#/entity/${encodeURIComponent(kind)}/${encodeURIComponent(code)}`}
                                  title={hasPreferred ? "已有优选结果" : undefined}
                                  className={`nav-entity${hasPreferred ? " has-preferred" : ""}${active ? " active" : ""}`}>
                                  <span className="nav-entity-name">
                                    {hasPreferred && <span className="asset-complete-dot" aria-label="已有优选结果" />}
                                    <span>{list[0]?.entityName ?? code}</span>
                                  </span>
                                  <span className="hint">{approved}/{list.length}</span>
                                </a>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

function workspaceTitle(route: Route): string {
  switch (route.name) {
    case "dramas": return "漫剧项目";
    case "drama": return "剧集管理";
    case "episode": return "剧集拆镜";
    case "shot": return "分镜工作台";
    case "assembly": return "总装工作区";
    case "assemblyDetail": return "成片精修";
    case "tasks": return "后台任务中心";
    case "assets": return "资产库";
    case "asset": return "资产审核";
    case "entity": return "资产实体";
    case "profiles": return "供应商组合";
  }
}

export default function App() {
  const route = useRoute();
  const inAssets = route.name === "assets" || route.name === "asset" || route.name === "entity";
  const inStory = route.name === "dramas" || route.name === "drama" || route.name === "episode" || route.name === "shot";
  const inAssembly = route.name === "assembly" || route.name === "assemblyDetail";
  const inTasks = route.name === "tasks";
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem("kernel.sidebarCollapsed") === "1");
  const lastDramaId = localStorage.getItem("kernel.dramaId") ?? "";

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.matches("input, textarea, select")) return;
      const destinations: Record<string, string> = {
        "1": "#/dramas", "2": "#/assets", "3": "#/assembly", "4": "#/profiles", "5": "#/tasks",
      };
      const destination = destinations[event.key];
      if (!destination) return;
      event.preventDefault();
      location.hash = destination;
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const toggleSidebar = () => {
    setSidebarCollapsed((current) => {
      const next = !current;
      localStorage.setItem("kernel.sidebarCollapsed", next ? "1" : "0");
      return next;
    });
  };

  return (
    <div className={`app${sidebarCollapsed ? " sidebar-is-collapsed" : ""}`}>
      <aside className="sidebar">
        <header className="sidebar-brand-row">
          <a className="brand" href="#/dramas" title="返回项目首页">
            <span className="brand-mark" aria-hidden="true">SF</span>
            <span className="brand-copy">星火内核<small>STARFORGE KERNEL</small></span>
          </a>
          <button className="sidebar-collapse" onClick={toggleSidebar}
            title={sidebarCollapsed ? "展开导航" : "收起导航"} aria-label={sidebarCollapsed ? "展开导航" : "收起导航"}>
            {sidebarCollapsed ? "›" : "‹"}
          </button>
        </header>

        <section className="sidebar-primary-section">
          <div className="sidebar-section-label">主工作区</div>
          <nav className="sidebar-primary" aria-label="主工作区">
            <a href="#/dramas" className={inStory ? "active" : ""} title="漫剧项目 · Alt+1">
              <span className="nav-glyph">片</span><span className="nav-copy"><strong>漫剧项目</strong><small>剧集与分镜</small></span><kbd>Alt+1</kbd>
            </a>
            <a href="#/assets" className={inAssets ? "active" : ""} title="资产库 · Alt+2">
              <span className="nav-glyph">资</span><span className="nav-copy"><strong>资产库</strong><small>分类、生成与审批</small></span><kbd>Alt+2</kbd>
            </a>
            <a href="#/assembly" className={inAssembly ? "active" : ""} title="总装 · Alt+3">
              <span className="nav-glyph">剪</span><span className="nav-copy"><strong>总装</strong><small>剪辑、质检与成片</small></span><kbd>Alt+3</kbd>
            </a>
            <a href="#/profiles" className={route.name === "profiles" ? "active" : ""} title="AI 引擎 · Alt+4">
              <span className="nav-glyph">算</span><span className="nav-copy"><strong>AI 引擎</strong><small>供应商与能力组合</small></span><kbd>Alt+4</kbd>
            </a>
            <a href="#/tasks" className={inTasks ? "active" : ""} title="后台任务 · Alt+5">
              <span className="nav-glyph">任</span><span className="nav-copy"><strong>后台任务</strong><small>进度、记录与审核</small></span><kbd>Alt+5</kbd>
            </a>
          </nav>
        </section>

        <section className="sidebar-explorer">
          <div className="sidebar-section-label">
            <span>{inAssets ? "资产分类" : inStory ? "项目结构" : "快捷入口"}</span>
            <small>{inAssets ? "二级 / 三级" : inStory ? "项目 / 剧集 / 分镜" : ""}</small>
          </div>
          <nav className="nav" aria-label={inAssets ? "资产分类树" : "项目结构树"}>
            {inStory && <DramaNavTree route={route} />}
            {inAssets && <AssetNavTree route={route} />}
            {!inStory && !inAssets && (
              <div className="sidebar-context-links">
                <a href="#/dramas">查看制作项目</a>
                <a href="#/assets">处理待审资产</a>
                <a href="#/tasks">查看后台任务</a>
              </div>
            )}
          </nav>
        </section>

        <footer className="sidebar-footer">
          {lastDramaId && <a href={`#/drama/${lastDramaId}`}><span>↗</span><span>继续上次漫剧</span></a>}
          <span className="sidebar-local-status"><i />本机工作区已连接</span>
        </footer>
      </aside>
      <main className="main">
        <GlobalJobNotifier hidden={route.name === "tasks"} />
        <header className="workspace-header">
          <div>
            <span className="workspace-kicker">制作工作台</span>
            <strong>{workspaceTitle(route)}</strong>
          </div>
          <div className="workspace-status"><span />本机内核</div>
        </header>
        <section className="page-content">
          {route.name === "dramas" && <DramaList />}
          {route.name === "drama" && <DramaView dramaId={route.id} />}
          {route.name === "episode" && (
            <EpisodeView key={`${route.id}:${route.reviewJobId ?? ""}`} episodeId={route.id} reviewJobId={route.reviewJobId} />
          )}
          {route.name === "shot" && (
            <ShotWorkbench
              key={`${route.id}:${route.reviewJobId ?? ""}`}
              shotId={route.id}
              reviewJobId={route.reviewJobId}
            />
          )}
          {route.name === "assembly" && <AssemblyOverview />}
          {route.name === "assemblyDetail" && <AssemblyDetailView assemblyId={route.id} />}
          {route.name === "profiles" && <ProfilesView />}
          {route.name === "tasks" && <TaskCenterView />}
          {route.name === "assets" && <AssetLibraryView />}
          {route.name === "asset" && (
            <AssetItemDetail key={`${route.id}:${route.reviewJobId ?? ""}`} itemId={route.id} reviewJobId={route.reviewJobId} />
          )}
          {route.name === "entity" && <EntityView kind={route.kind} code={route.code} />}
        </section>
      </main>
    </div>
  );
}
