import { Component, startTransition, useCallback, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import { type AssetNavOverview, type PipelineExecutionItem, currentApiBase } from "./api.ts";
import { pipelineTaskEntries, pipelineTaskPresentation } from "./pipeline-task-entries.ts";
import { pipelineAttentionNotices, readAttentionAcknowledgements, PIPELINE_ATTENTION_ACK_KEY } from "./pipeline-attention.ts";
import {PipelineMessage} from "./pipeline-message.tsx";
import { readTaskJobSnapshots } from "./task-job-snapshots.ts";
import { FloatingTaskCenter } from "./floating-task-center.tsx";
import { api, type AssetCategory, type EpisodeSummary, type Job, type AssemblyRenderFeedItem, type AssemblySubtitleFeedItem, type DistributionTaskSummary, type ShotNav } from "./api.ts";
import { requestAuthHeaders } from "./api.ts";
import { useCurrentUser, isAdmin } from "./current-user.ts";
import { clearStoredSession } from "./runtime-config.ts";
import { APP_ENVIRONMENT, APP_ENVIRONMENT_LABEL, APP_ENVIRONMENT_LABEL_EN } from "./environment.ts";
import { AUTOMATION_MODE_DEFAULTS, resolveAutomationMode, type AutomationMode } from "../../src/shared/automation-mode.ts";
import { ProjectWriteFence } from "./project-write-fence.ts";
import { ASSET_NAV_PAGE_SIZE } from "./asset-nav-window.ts";
import { type Route, type JobNotice, type AssemblyNotice, type SubtitleNotice, collapseLogicalJobs, queuePriorityCompare, jobResultLabel, jobTargetHref, completedJobAction, useAsync, prefetchEpisodeNavigation, KIND_LABEL, CATEGORY_ORDER, categoryLabel, type ProjectScope, ProjectScopeContext } from "./app-shared.tsx";
import { distributionPlatformLabel, DISTRIBUTION_STATUS_LABEL, distributionTaskCenterStatus, distributionTaskProgress } from "./app-shared.tsx";
import { lazy, Suspense } from "react";
const DramaList=lazy(()=>import("./app-home.tsx").then(m=>({default:m.DramaList})));
const DramaView=lazy(()=>import("./app-home.tsx").then(m=>({default:m.DramaView})));
const AssetLibraryView=lazy(()=>import("./app-assets.tsx").then(m=>({default:m.AssetLibraryView})));
const EntityView=lazy(()=>import("./app-assets.tsx").then(m=>({default:m.EntityView})));
const AssetItemDetail=lazy(()=>import("./app-assets.tsx").then(m=>({default:m.AssetItemDetail})));
const EpisodeView=lazy(()=>import("./app-episode.tsx").then(m=>({default:m.EpisodeView})));
const ShotWorkbench=lazy(()=>import("./app-shots.tsx").then(m=>({default:m.ShotWorkbench})));
const ProfilesView=lazy(()=>import("./app-profiles.tsx").then(m=>({default:m.ProfilesView})));
const AdminView=lazy(()=>import("./app-admin.tsx").then(m=>({default:m.AdminView})));
const TaskCenterView=lazy(()=>import("./app-tasks.tsx").then(m=>({default:m.TaskCenterView})));
const AssemblyOverview=lazy(()=>import("./AssemblyView.tsx").then(m=>({default:m.AssemblyOverview})));
const AssemblyDetailView=lazy(()=>import("./AssemblyView.tsx").then(m=>({default:m.AssemblyDetailView})));
const DistributionCenter=lazy(()=>import("./DistributionCenter.tsx").then(m=>({default:m.DistributionCenter})));

function parseHash(): Route {
  const hash = location.hash.replace(/^#\/?/, "");
  const parts = hash.split("/").filter(Boolean);
  if (parts[0] === "drama" && parts[1] && parts[2] === "entity" && parts[3] && parts[4]) {
    return {
      name: "entity",
      dramaId: parts[1],
      kind: decodeURIComponent(parts[3]),
      code: decodeURIComponent(parts[4]),
    };
  }
  if (parts[0] === "tasks") return { name: "tasks" };
  if (parts[0] === "admin") return { name: "admin" };
  if (parts[0] === "profiles") return { name: "profiles" };
  if (parts[0] === "assembly" && parts[1]) return { name: "assemblyDetail", id: parts[1] };
  if (parts[0] === "assembly") return { name: "assembly" };
  if (parts[0] === "distribution") return { name: "distribution" };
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
    const onHash = () => startTransition(() => setRoute(parseHash()));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return route;
}

function sidebarRouteSelector(route: Route): string {
  switch (route.name) {
    case "drama": return ".sidebar-explorer .nav-group.active";
    case "episode": return ".sidebar-explorer .nav-entity.active";
    case "shot": return ".sidebar-explorer .nav-shot.active";
    case "asset":
    case "entity": return ".sidebar-explorer .nav-entity.active";
    default: return ".sidebar-primary > a.active";
  }
}

function sidebarRouteKey(route: Route): string {
  if (route.name === "entity") return `${route.name}:${route.dramaId ?? ""}:${route.kind}:${route.code}`;
  if ("id" in route) return `${route.name}:${route.id}:${"reviewJobId" in route ? route.reviewJobId ?? "" : ""}`;
  return route.name;
}

class AppErrorBoundary extends Component<{ children: ReactNode; resetKey: string }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[星火内核] 页面组件异常", error, info);
  }

  componentDidUpdate(previous: { resetKey: string }) {
    if (previous.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="card" style={{ margin: "24px auto", maxWidth: 760, borderColor: "#7a3d3d" }}>
        <h2 style={{ marginTop: 0 }}>当前页面加载失败，系统没有退出</h2>
        <p className="hint">侧边栏和工作区仍然保留。可以先重载此页；已保存的任务和素材不会受影响。</p>
        <pre style={{ whiteSpace: "pre-wrap", color: "#e8a0a0", fontSize: 12 }}>{this.state.error.message}</pre>
        <div className="row" style={{ marginTop: 14 }}>
          <button className="primary" onClick={() => this.setState({ error: null })}>重试当前页面</button>
          <button onClick={() => location.reload()}>重新加载工作台</button>
        </div>
      </div>
    );
  }
}

function GlobalJobNotifier({ hidden = false }: { hidden?: boolean }) {
  const [attentionAcknowledgements, setAttentionAcknowledgements] = useState<string[]>(() => {
    try { return readAttentionAcknowledgements(window.localStorage); } catch { return []; }
  });
  const deliveredAttentionRef = useRef(new Set<string>());
  const [notices, setNotices] = useState<JobNotice[]>([]);
  const [assemblyNotices, setAssemblyNotices] = useState<AssemblyNotice[]>([]);
  const [subtitleNotices, setSubtitleNotices] = useState<SubtitleNotice[]>([]);
  const [activeJobs, setActiveJobs] = useState<Job[]>([]);
  const [completedJobs, setCompletedJobs] = useState<Job[]>([]);
  const [jobSyncError, setJobSyncError] = useState("");
  const [activeAssemblyRenders, setActiveAssemblyRenders] = useState<AssemblyRenderFeedItem[]>([]);
  const [completedAssemblyRenders, setCompletedAssemblyRenders] = useState<AssemblyRenderFeedItem[]>([]);
  const [activeSubtitleTracks, setActiveSubtitleTracks] = useState<AssemblySubtitleFeedItem[]>([]);
  const [completedSubtitleTracks, setCompletedSubtitleTracks] = useState<AssemblySubtitleFeedItem[]>([]);
  const [activeDistributionTasks, setActiveDistributionTasks] = useState<DistributionTaskSummary[]>([]);
  const [pipelineWork, setPipelineWork] = useState<PipelineExecutionItem[]>([]);
  const [completedDistributionTasks, setCompletedDistributionTasks] = useState<DistributionTaskSummary[]>([]);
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
  const jobFeedKeyRef = useRef("");
  const jobSnapshotRef = useRef<Job[]>([]);
  const assemblyFeedKeyRef = useRef("");
  const subtitleFeedKeyRef = useRef("");
  const distributionFeedKeyRef = useRef("");
  const pipelineFeedKeyRef = useRef("");
  const attentionNotices = useMemo(() => pipelineAttentionNotices(pipelineWork), [pipelineWork]);
  const unreadAttention = attentionNotices.filter(notice => !attentionAcknowledgements.includes(notice.id));
  const dismissAttention = (id: string) => setAttentionAcknowledgements(current => {
    const next = [...current.filter(value => value !== id), id].slice(-200);
    try { window.localStorage.setItem(PIPELINE_ATTENTION_ACK_KEY, JSON.stringify(next)); } catch { /* In-memory acknowledgement still works. */ }
    return next;
  });
  useEffect(() => {
    for (const notice of unreadAttention) {
      if (deliveredAttentionRef.current.has(notice.id)) continue;
      deliveredAttentionRef.current.add(notice.id);
      if (typeof Notification !== "undefined" && Notification.permission === "granted") {
        try { const message = new Notification(`${notice.target} 需要人工介入`, { body: notice.message, tag: notice.id });
          message.onclick = () => { window.focus(); window.location.hash = notice.href.slice(1); message.close(); }; }
        catch { /* The persistent workbench alert remains available. */ }
      }
    }
  }, [unreadAttention]);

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
    const readController = new AbortController();
    let timer = 0;

    const poll = async () => {
      try {
        const options = { signal: AbortSignal.any([readController.signal, AbortSignal.timeout(30_000)]) };
        await Promise.allSettled([
          api.pipelineFeed(undefined, options).then(result => {
            if (stopped) return;
            const key = JSON.stringify(result.pipelines);
            if (key !== pipelineFeedKeyRef.current) {
              pipelineFeedKeyRef.current = key;
              setPipelineWork(result.pipelines);
            }
          }),
          readTaskJobSnapshots(jobSnapshotRef.current,
            () => api.jobSummaries(100, "active", undefined, options),
            () => api.jobSummaries(25, "completed", undefined, options))
            .then(result => {
          if (stopped) return;
          setJobSyncError(result.activeReadFailed ? "执行状态暂未同步，正在自动重连。"
            : result.historyReadFailed ? "完成记录暂未同步，执行状态继续更新。" : "");
          if (result.activeReadFailed && result.historyReadFailed) return;
          jobSnapshotRef.current = result.jobs;
          // 同时追踪剧集、分镜和资产任务，避免切页后错过 Codex 分镜拆解、资产挂载及生成任务。
          const relevantJobs = result.jobs
            .filter((job) => job.targetType === "episode" || job.targetType === "shot" || job.targetType === "asset-item");
          // 先把首轮任务与自动修正子任务合成一条业务任务，再判断完成状态。
          // 否则父任务刚结束、子任务仍在运行时，父任务会错误进入“已完成”。
          const logicalJobs = collapseLogicalJobs(relevantJobs);
          const nextStatuses = new Map(logicalJobs.map((job) => [job.id, job.status]));
          for (const job of logicalJobs) {
            const previous = knownStatusRef.current.get(job.id);
            const terminal = job.status === "succeeded" || job.status === "failed" || job.status === "cancelled";
            const becameTerminal = terminal && previous !== job.status;
            if (becameTerminal && job.status !== "cancelled" && (!initializedRef.current ? previous !== undefined : true)) pushNotice(job);
          }
          knownStatusRef.current = nextStatuses;
          initializedRef.current = true;
          const nextActiveJobs = collapseLogicalJobs(
            logicalJobs.filter((job) => job.status === "queued" || job.status === "running"),
            true,
          );
          const nextCompletedJobs = collapseLogicalJobs(
            logicalJobs.filter((job) => job.status === "succeeded" || job.status === "failed" || job.status === "cancelled"),
          );
          const nextFeedKey = [...nextActiveJobs, ...nextCompletedJobs]
            .map((job) => `${job.id}:${job.status}:${job.progress ?? ""}:${job.pinned ? 1 : 0}:${job.browserAttention ? 1 : 0}:${job.browserError ?? ''}`)
            .join("|");
          if (nextFeedKey !== jobFeedKeyRef.current) {
            jobFeedKeyRef.current = nextFeedKey;
            setActiveJobs(nextActiveJobs);
            setCompletedJobs(nextCompletedJobs);
          }
          }),
          api.assemblyRenderFeed(50, undefined, options).then(assemblyResult => {
          if (stopped) return;
          const renders = assemblyResult.renders;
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
          const nextActiveRenders = renders.filter((render) => render.status === "queued" || render.status === "running");
          const nextCompletedRenders = renders.filter((render) => render.status === "succeeded" || render.status === "failed");
          const nextAssemblyKey = [...nextActiveRenders, ...nextCompletedRenders]
            .map((render) => `${render.id}:${render.status}:${render.progress ?? ""}`)
            .join("|");
          if (nextAssemblyKey !== assemblyFeedKeyRef.current) {
            assemblyFeedKeyRef.current = nextAssemblyKey;
            setActiveAssemblyRenders(nextActiveRenders);
            setCompletedAssemblyRenders(nextCompletedRenders);
          }
          }),
          api.assemblySubtitleFeed(50, undefined, options).then(subtitleResult => {
          if (stopped) return;
          const tracks = subtitleResult.tracks;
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
          const nextActiveTracks = tracks.filter((track) => track.status === "queued" || track.status === "running");
          const nextCompletedTracks = tracks.filter((track) => track.status === "draft" || track.status === "succeeded" || track.status === "failed");
          const nextSubtitleKey = [...nextActiveTracks, ...nextCompletedTracks]
            .map((track) => `${track.id}:${track.status}:${track.progress ?? ""}`)
            .join("|");
          if (nextSubtitleKey !== subtitleFeedKeyRef.current) {
            subtitleFeedKeyRef.current = nextSubtitleKey;
            setActiveSubtitleTracks(nextActiveTracks);
            setCompletedSubtitleTracks(nextCompletedTracks);
          }
          }),
          api.distributionTaskFeed(options).then(distributionResult => {
          if (stopped) return;
          const tasks = distributionResult.tasks;
          const activeStatuses = new Set(["awaiting_manual_publish", "queued_prepare", "preparing", "awaiting_confirmation", "queued_publish", "publishing", "queued_reconcile", "reconciling", "platform_reviewing", "platform_scheduled", "rejected", "needs_revision"]);
          const nextActive = tasks.filter((task) => activeStatuses.has(task.status));
          const nextCompleted = tasks.filter((task) => task.status === "published" || task.status === "failed" || task.status === "cancelled");
          const nextKey = [...nextActive, ...nextCompleted]
            .map((task) => `${task.id}:${task.status}:${task.updatedAt}`)
            .join("|");
          if (nextKey !== distributionFeedKeyRef.current) {
            distributionFeedKeyRef.current = nextKey;
            setActiveDistributionTasks(nextActive);
            setCompletedDistributionTasks(nextCompleted);
          }
          }),
        ]);
      } catch {
        // 后台监视不能影响主工作流；下一次轮询自动重试。
      } finally {
        if (!stopped) {
          const delay = document.visibilityState === "hidden" ? 15_000 : 5_000;
          timer = window.setTimeout(() => void poll(), delay);
        }
      }
    };

    const refreshPipeline = () => {
      void api.pipelineFeed(undefined, { signal: readController.signal }).then(result => {
        if (stopped) return;
        pipelineFeedKeyRef.current = JSON.stringify(result.pipelines);
        setPipelineWork(result.pipelines);
      }).catch(() => {});
    };
    window.addEventListener("starforge:pipeline-changed", refreshPipeline);
    void poll();
    return () => {
      stopped = true;
      readController.abort();
      window.clearTimeout(timer);
      window.removeEventListener("starforge:job-created", onJobCreated);
      window.removeEventListener("starforge:assembly-render-created", onAssemblyRenderCreated);
      window.removeEventListener("starforge:assembly-subtitle-created", onSubtitleCreated);
      window.removeEventListener("starforge:pipeline-changed", refreshPipeline);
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

  const checkpointWork = useMemo(() => pipelineTaskEntries(pipelineWork, new Set(activeJobs.map(job => job.id))), [pipelineWork, activeJobs]);
  const checkpointGroups = useMemo(() => ({
    attention: checkpointWork.filter(checkpoint => pipelineTaskPresentation(checkpoint).kind === "attention"),
    gate: checkpointWork.filter(checkpoint => pipelineTaskPresentation(checkpoint).kind === "keyframe-gate"),
    normal: checkpointWork.filter(checkpoint => pipelineTaskPresentation(checkpoint).kind === "normal"),
  }), [checkpointWork]);
  const problemCount = checkpointGroups.attention.length + activeJobs.filter(job => job.browserAttention).length;
  const activeCount = activeJobs.length + activeAssemblyRenders.length + activeSubtitleTracks.length + activeDistributionTasks.length + checkpointWork.length;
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
      action: completedJobAction(job),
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
      meta: `${track.assemblyTitle} · ${(track.cueCount ?? track.cues?.length ?? 0)} 条字幕`,
      status: (track.status === "draft" ? "succeeded" : track.status) as "succeeded" | "failed",
      finishedAt: track.finishedAt ?? track.updatedAt,
      href: `#/assembly/${track.assemblyId}`,
      action: track.status === "failed" ? "查看原因" : track.status === "draft" ? "校对字幕" : "查看字幕版",
      error: track.error?.message ?? null,
    })),
    ...completedDistributionTasks.map((task) => ({
      id: `distribution:${task.id}`,
      title: `${distributionPlatformLabel(task)}平台发行`,
      target: `${task.dramaTitle} · ${task.episodeCode} ${task.episodeTitle}`,
      taskNumber: task.id,
      meta: DISTRIBUTION_STATUS_LABEL[task.status],
      status: (task.status === "published" ? "succeeded" : task.status) as "succeeded" | "failed" | "cancelled",
      finishedAt: task.publishedAt ?? task.updatedAt,
      href: "#/distribution",
      action: task.status === "failed" ? "查看原因" : "查看发行记录",
      error: task.error?.message ?? null,
    })),
  ].sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt)).slice(0, 50), [completedJobs, completedAssemblyRenders, completedDistributionTasks, completedSubtitleTracks]);
  const completedCount = completedTasks.length;

  useEffect(() => {
    if (activeCount > 0) {
      setTaskCenterTab("active");
    } else if (completedCount > 0) {
      setTaskCenterTab("completed");
    }
  }, [activeCount, completedCount]);

  const renderActiveJob = (job: Job) => {
    const href = jobTargetHref(job);
    return (
      <div key={job.id} className={`job-running-item${job.browserAttention ? " is-attention" : ""}`}>
        <div className="job-running-main">
          <div className="job-running-item-head">
            <strong>{jobResultLabel(job)}</strong>
            {job.pinned && <span className="job-priority-badge">已置顶</span>}
            <span className={`job-running-status ${job.browserAttention ? "failed" : job.queuePending ? "queued" : job.status}`} title={job.browserError}>{job.browserAttention ? '需要处理' : job.queuePending ? (job.queueLabel ?? "排队中") : job.status === "queued" ? "排队中" : "执行中"}</span>
          </div>
          <div className="job-running-target">{job.targetLabel ?? `任务目标 ${job.targetId}`}</div>
          <div className="job-running-meta">
            <span className="job-task-id" title={job.id}>任务编号 {job.id}</span>
            <span>{job.workerLaneLabel}</span>
            <span>{job.profileLabel || job.adapter}</span>
            {job.progress !== null && !job.browserAttention && <span>进度 {Math.round(job.progress * 100)}%</span>}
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
  };

  if ((hidden && unreadAttention.length === 0) || (!jobSyncError && unreadAttention.length === 0 && notices.length === 0 && assemblyNotices.length === 0 && subtitleNotices.length === 0 && activeCount === 0 && completedCount === 0)) return null;

  return (
    <div className="job-notifier" aria-live="assertive" aria-atomic="false">
      {unreadAttention.slice(0, 1).map(notice => (
        <div key={notice.id} className="job-toast failed" role="alert">
          <div className="job-toast-main">
            <div className="job-toast-kicker">自动化需要人工介入 · {unreadAttention.length} 条待处理</div>
            <strong>{notice.target}</strong>
            <div className="job-toast-target">{notice.message}</div>
            {notice.reason !== notice.message && <details className="job-toast-error"><summary>查看原因</summary>{notice.reason}</details>}
          </div>
          <div className="job-toast-actions">
            <a className="job-toast-action" href={notice.href} onClick={() => dismissAttention(notice.id)}>{notice.actionLabel ?? "查看并处理"}</a>
            <button className="job-toast-close" aria-label="已知晓，关闭提醒" onClick={() => dismissAttention(notice.id)}>×</button>
          </div>
        </div>
      ))}
      <FloatingTaskCenter attentionCount={problemCount}>
      <div className={`job-running-panel${activePanelOpen ? " is-open" : ""}`}>
        <button
          type="button"
          className="job-running-pill"
          aria-expanded={activePanelOpen}
          aria-controls="global-task-center"
          title="单击查看记录，长按后拖动；拖到右侧边缘可收起"
          onClick={() => setActivePanelOpen((open) => !open)}
        >
          <span className={`job-running-dot${activeCount === 0 ? " is-idle" : ""}`} />
          <span className="job-running-title">后台任务中心</span>
          {problemCount > 0 && <span className="job-center-count attention">{problemCount} 需要处理</span>}
          {checkpointGroups.gate.length > 0 && <span className="job-center-count gate">{checkpointGroups.gate.length} 待整集确认</span>}
          {activeCount > 0 && <span className="job-center-count active">{activeCount} 未完成</span>}
          {completedCount > 0 && <span className="job-center-count completed">{completedCount} 已完成</span>}
          <span className="job-running-hint">{activePanelOpen ? "收起" : "查看记录"}</span>
          <span className="job-running-chevron" aria-hidden="true">⌄</span>
        </button>
        {activePanelOpen && (
          <div id="global-task-center" className="job-center-body">
            {jobSyncError && <div className="hint" role="status">{jobSyncError}</div>}
            <div className="job-center-tabs" role="tablist" aria-label="后台任务分类">
              <button
                type="button"
                role="tab"
                aria-selected={taskCenterTab === "active"}
                className={taskCenterTab === "active" ? "active" : ""}
                onClick={() => setTaskCenterTab("active")}
              >
                未完成 <span>{activeCount}</span>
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
              {taskCenterTab === "active" && ([
                { kind: "attention", title: "需要处理", entries: checkpointGroups.attention },
                { kind: "keyframe-gate", title: "待整集确认", entries: checkpointGroups.gate },
                { kind: "normal", title: "其他未完成任务", entries: checkpointGroups.normal },
              ]).filter(group => group.entries.length > 0 || group.kind === "attention" && problemCount > 0).map(group => (
                <section key={group.kind} className={`job-checkpoint-group ${group.kind}`} aria-label={group.title}>
                  <h3 className="job-checkpoint-group-title">{group.title}<span>{group.kind === "attention" ? problemCount : group.entries.length}</span></h3>
                  {group.entries.map(checkpoint => {
                    const presentation = pipelineTaskPresentation(checkpoint);
                    return <div key={`checkpoint:${checkpoint.id}`} data-checkpoint-id={checkpoint.id} className={`job-running-item is-${presentation.kind}`}>
                  <div className="job-running-main">
                    <div className="job-running-item-head">
                      <strong>{checkpoint.episodeCode} {checkpoint.episodeTitle} · {checkpoint.stageLabel}</strong>
                      <span className={`job-running-status ${presentation.kind === "normal" ? checkpoint.status === "attention" ? "waiting" : checkpoint.status : presentation.kind}`}>{presentation.label}</span>
                    </div>
                    <div className="job-running-target">{checkpoint.dramaTitle}</div>
                    <PipelineMessage text={presentation.message} info={presentation.kind === "keyframe-gate" || presentation.aggregateSummary ? undefined : checkpoint.messageInfo} onNavigate={()=>setActivePanelOpen(false)}/>
                    {!checkpoint.messageInfo && checkpoint.error && !presentation.aggregateSummary && <PipelineMessage text={checkpoint.error.message}/>}
                  </div>
                  <div className="job-running-actions"><a className="job-running-action" href={presentation.href} onClick={() => setActivePanelOpen(false)}>{presentation.action}</a></div>
                </div>;
                  })}
                  {group.kind === "attention" && activeJobs.filter(job => job.browserAttention).map(renderActiveJob)}
                </section>
              ))}
              {taskCenterTab === "active" && activeCount === 0 && (
                <div className="job-center-empty">当前没有正在运行的任务</div>
              )}
              {taskCenterTab === "active" && activeJobs.filter(job => !job.browserAttention).map(renderActiveJob)}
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
                      <span>{(track.cueCount ?? track.cues?.length ?? 0)} 条字幕</span>
                      {track.progress !== null && <span>进度 {Math.round(track.progress * 100)}%</span>}
                    </div>
                  </div>
                  <div className="job-running-actions">
                    {track.status === "queued" && <button type="button" className={`job-priority-action${track.pinned ? " is-pinned" : ""}`} disabled={prioritizingTaskIds.has(`subtitle:${track.id}`)} onClick={() => void toggleQueuedPriority("subtitle", track)}>{prioritizingTaskIds.has(`subtitle:${track.id}`) ? "调整中…" : track.pinned ? "取消置顶" : "置顶优先"}</button>}
                    <a className="job-running-action" href={`#/assembly/${track.assemblyId}`} onClick={() => setActivePanelOpen(false)}>查看任务</a>
                  </div>
                </div>
              ))}
              {taskCenterTab === "active" && activeDistributionTasks.map((task) => (
                <div key={task.id} className="job-running-item">
                  <div className="job-running-main">
                    <div className="job-running-item-head">
                      <strong>{distributionPlatformLabel(task)}平台发行</strong>
                      <span className={`job-running-status ${distributionTaskCenterStatus(task)}`}>{DISTRIBUTION_STATUS_LABEL[task.status]}</span>
                    </div>
                    <div className="job-running-target">{task.dramaTitle} · {task.episodeCode} {task.episodeTitle}</div>
                    <div className="job-running-meta">
                      <span className="job-task-id" title={task.id}>任务编号 {task.id}</span>
                      <span>字幕成片</span>
                      <span>{task.platform === "bilibili"
                        ? task.coverBound && task.coverLandscapeBound ? "双封面已绑定，详情中复核" : "双封面待处理"
                        : task.coverBound ? "封面已绑定，详情中复核" : "封面待处理"}</span>
                      {distributionTaskProgress(task) !== null && <span>进度 {Math.round(distributionTaskProgress(task)! * 100)}%</span>}
                    </div>
                  </div>
                  <div className="job-running-actions">
                    <a className="job-running-action" href="#/distribution" onClick={() => setActivePanelOpen(false)}>{task.status === "awaiting_manual_publish" ? "查看人工发布材料" : task.status === "awaiting_confirmation" ? "查看自动复核" : task.status === "platform_scheduled" ? "查看定时状态" : task.status === "platform_reviewing" ? "查看审核状态" : task.status === "rejected" || task.status === "needs_revision" ? "查看退回要求" : "查看任务"}</a>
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
              <span>{taskCenterTab === "completed" ? `这里展示最近 ${completedCount} 条完成记录` : "任务状态定期自动同步 · 置顶仅提升同类队列优先级"}</span>
              <a href="#/tasks" onClick={() => setActivePanelOpen(false)}>进入完整任务中心</a>
            </div>
          </div>
        )}
      </div>
      </FloatingTaskCenter>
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
              <div className="job-toast-kicker">{failed ? "任务失败" : job.reviewKind === "asset-brief" ? "任务完成，已自动批准" : "任务完成，等待审核"}</div>
              <strong>{jobResultLabel(job)}{failed ? "生成失败" : "已生成"}</strong>
              <div className="job-toast-target">{job.targetLabel ?? `任务目标 ${job.targetId}`}</div>
              <div className="job-task-id" title={job.id}>任务编号 {job.id}</div>
              {failed && job.error?.message && <div className="job-toast-error">{job.error.message}</div>}
            </div>
            <div className="job-toast-actions">
              {jobTargetHref(job) && (
                <a className="job-toast-action" href={jobTargetHref(job)!} onClick={() => dismiss(noticeId)}>
                  {completedJobAction(job)}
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

function DramaNavTree({ route }: { route: Route }) {
  const dramas = useAsync(() => api.dramas(), []);
  const [expandedDramas, setExpandedDramas] = useState<Set<string>>(new Set());
  const [expandedEpisodes, setExpandedEpisodes] = useState<Set<string>>(new Set());
  const [episodesByDrama, setEpisodesByDrama] = useState<Record<string, EpisodeSummary[]>>({});
  const [shotsByEpisode, setShotsByEpisode] = useState<Record<string, ShotNav[]>>({});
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
      const result = await api.episodeNav(episodeId);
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

  // 关键帧/视频优选或驳回后，左侧导航已加载的剧集立即重取状态点。
  useEffect(() => {
    const refresh = async () => {
      const episodeIds = loadedEpisodeIdsRef.current;
      if (episodeIds.length === 0) return;
      try {
        const results = await Promise.all(episodeIds.map((episodeId) => api.episodeNav(episodeId)));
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
    const refresh = (event: Event) => {
      const dramaId = (event as CustomEvent<{ dramaId?: string }>).detail?.dramaId;
      dramas.reload();
      if (!dramaId) return;
      setEpisodesByDrama((prev) => {
        const next = { ...prev };
        delete next[dramaId];
        return next;
      });
      setExpandedDramas((prev) => {
        const next = new Set(prev);
        next.delete(dramaId);
        return next;
      });
    };
    window.addEventListener("starforge:drama-list-changed", refresh);
    return () => window.removeEventListener("starforge:drama-list-changed", refresh);
  }, [dramas.reload]);

  // 管理页重置或删除剧集后，同步左侧树，避免仍显示已经失效的分镜或剧集。
  useEffect(() => {
    const refresh = async (event: Event) => {
      const detail = (event as CustomEvent<{
        dramaId?: string; episodeId?: string; operation?: "reset" | "delete";
      }>).detail;
      if (!detail?.dramaId || !episodesByDrama[detail.dramaId]) return;
      try {
        const result = await api.drama(detail.dramaId);
        setEpisodesByDrama((prev) => ({ ...prev, [detail.dramaId!]: result.episodes }));
        if (detail.episodeId) {
          setShotsByEpisode((prev) => {
            const next = { ...prev };
            delete next[detail.episodeId!];
            return next;
          });
          setExpandedEpisodes((prev) => {
            const next = new Set(prev);
            next.delete(detail.episodeId!);
            return next;
          });
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    };
    window.addEventListener("starforge:episode-list-changed", refresh);
    return () => window.removeEventListener("starforge:episode-list-changed", refresh);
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
          const result = await api.episodeNav(route.id);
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
          const shot = await api.shotNav(route.id);
          const episodeId = shot.shot.episodeId;
          const episode = await api.episodeNav(episodeId);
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
                            onMouseEnter={() => prefetchEpisodeNavigation(episode.id)}
                            onFocus={() => prefetchEpisodeNavigation(episode.id)}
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
                                title={shot.hasPreferredVideo ? "该分镜已有优选视频" : shot.hasPreferredKeyframe ? "该分镜已有优选关键帧总图，尚无优选视频" : undefined}
                                className={`nav-shot${shot.hasPreferredVideo ? " has-video" : shot.hasPreferredKeyframe ? " has-keyframe" : ""}${route.name === "shot" && route.id === shot.id ? " active" : ""}`}>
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

function AssetNavEntities({ entityCount, activeCode, dramaId, kind, category }: {
  entityCount: number; activeCode: string; dramaId: string; kind: string; category: string;
}) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<number | undefined>();
  useEffect(() => {
    setQuery(""); setPage(undefined);
  }, [activeCode]);
  const { data, error, loading, reload } = useAsync(() => api.assetNavigationPage(dramaId,
    { kind, category, q: query, page, activeKey: activeCode || undefined }), [dramaId, kind, category, query, page, activeCode]);
  const window = !loading && data?.dramaId === dramaId && data.kind === kind && data.category === category && data.query === query ? data : null;
  const label = categoryLabel(category);
  return <div className="nav-entity-list">
    {entityCount > ASSET_NAV_PAGE_SIZE && <div className="nav-entity-tools">
      <input aria-label={`搜索${label}实体`} placeholder="搜索名称或编号" value={query}
        onChange={event => { setQuery(event.target.value); setPage(0); }} />
      <div className="nav-entity-pages">
        <button aria-label={`${label}实体上一页`} disabled={!window || window.page === 0} onClick={() => window && setPage(window.page - 1)}>‹</button>
        <span>{window ? `${window.filteredTotal} 项 · ${window.page + 1}/${window.pages}` : "读取中…"}</span>
        <button aria-label={`${label}实体下一页`} disabled={!window || window.page + 1 >= window.pages} onClick={() => window && setPage(window.page + 1)}>›</button>
      </div>
    </div>}
    {window?.entities.map(row => <a key={row.entityKey} href={`#/drama/${dramaId}/entity/${encodeURIComponent(kind)}/${encodeURIComponent(row.entityKey)}`}
      title={row.approved > 0 ? "已有优选结果" : undefined}
      className={`nav-entity${row.approved > 0 ? " has-preferred" : ""}${activeCode === row.entityKey ? " active" : ""}`}>
      <span className="nav-entity-name">
        {row.approved > 0 && <span className="asset-complete-dot" aria-label="已有优选结果" />}
        <span>{row.entityName}</span>
      </span>
      <span className="hint">{row.approved}/{row.total}</span>
    </a>)}
    {window?.filteredTotal === 0 && <div className="hint">没有匹配的实体</div>}
    {loading && <div className="hint">正在读取实体…</div>}
    {error && <div className="hint">{error} <button onClick={() => void reload()}>重新读取实体</button></div>}
  </div>;
}

function AssetNavTree({ route, dramaId }: { route: Route; dramaId: string }) {
  const activeKind = route.name === "entity" && (!route.dramaId || route.dramaId === dramaId) ? route.kind : undefined;
  const activeKey = activeKind && route.name === "entity" ? route.code : undefined;
  const activeItemId = route.name === "asset" ? route.id : undefined;
  const { data, error, reload } = useAsync(
    () => (dramaId ? api.assetNavigationOverview(dramaId, { kind: activeKind, activeKey, activeItemId })
      : Promise.resolve({ dramaId, branches: [], active: [] } as AssetNavOverview)),
    [dramaId, activeKind, activeKey, activeItemId],
  );

  const [expanded, setExpanded] = useState<Set<string>>(() => new Set([
    "character", "character:character-main", "character:character-supporting",
  ]));

  const tree = useMemo(() => {
    const result = new Map<string, Map<string, AssetNavOverview["branches"][number]>>();
    if (data?.dramaId !== dramaId) return result;
    for (const branch of data.branches) {
      const categories = result.get(branch.kind) ?? new Map(); categories.set(branch.category, branch); result.set(branch.kind, categories);
    }
    return result;
  }, [data, dramaId]);

  useEffect(() => {
    if (data?.dramaId !== dramaId || !data.active.length) return;
    setExpanded((current) => new Set([...current, ...data.active.flatMap(item => [item.kind, `${item.kind}:${item.category}`])]));
  }, [data, route, dramaId]);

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
        {error && <div className="hint">{error} <button onClick={() => void reload()}>重新读取分类</button></div>}
        {kindOrder.filter((k) => tree.has(k)).map((kind) => {
          const categories = tree.get(kind)!;
          const total = [...categories.values()].reduce((sum, branch) => sum + branch.total, 0);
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
                    .map(([categoryKey, branch]) => {
                    const branchKey = `${kind}:${categoryKey}`;
                    const categoryOpen = expanded.has(branchKey);
                    const activeCode = activeKind === kind ? activeKey ?? "" : route.name === "asset"
                      ? data?.active.find(item => item.kind === kind && item.category === categoryKey)?.entityKey ?? "" : "";
                    return (
                      <div className="nav-category-branch" key={categoryKey}>
                        <button className="nav-category" onClick={() => toggle(branchKey)}>
                          <span>{categoryOpen ? "▾" : "▸"} {categoryLabel(categoryKey)}</span><b>{branch.total}</b>
                        </button>
                        {categoryOpen && (
                          <AssetNavEntities key={`${dramaId}:${branchKey}`} entityCount={branch.entityCount} activeCode={activeCode}
                            dramaId={dramaId} kind={kind} category={categoryKey} />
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

function UserChip() {
  const [me, setMe] = useState<{ email: string; displayName?: string | null; role?: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void fetch("/api/auth/me", { headers: requestAuthHeaders() })
      .then((response) => (response.ok ? response.json() : null))
      .then((body) => { if (!cancelled && body?.ok) setMe(body.user); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  if (!me) return null;
  const label = (me.displayName ?? "").trim() || me.email;
  return (
    <div className="workspace-user" title={me.email}>
      <span className="workspace-user-label">{label}{me.role === "admin" ? " · 管理员" : ""}</span>
      <button type="button" className="workspace-user-logout" onClick={() => {
        void fetch("/api/auth/logout", { method: "POST", headers: requestAuthHeaders() }).catch(() => undefined)
          .finally(() => { clearStoredSession(); window.location.reload(); });
      }}>退出</button>
    </div>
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
    case "distribution": return "发行中心";
    case "tasks": return "后台任务中心";
    case "assets": return "资产库";
    case "asset": return "资产审核";
    case "entity": return "资产实体";
    case "admin": return "管理后台";
    case "profiles": return "供应商组合";
  }
}

export default function App() {
  const route = useRoute();
  const { user: currentUser } = useCurrentUser();
  const sidebarRef = useRef<HTMLElement>(null);
  const routeLocatorKey = sidebarRouteKey(route);
  const runtimeHealth = useAsync(() => api.health(), []);
  const unavailableSystemTools = Object.entries(runtimeHealth.data?.systemTools ?? {})
    .filter(([, diagnostic]) => !diagnostic.available)
    .map(([name]) => name);
  // 项目列表不能只在 App 首次挂载时读取：创建新项目后进入其路由，顶部选择器
  // 必须同步刷新。否则旧缓存会把 activeDramaId 拉回旧项目，而深链接解析又会
  // 拉回新项目，形成持续重绘的更新死循环。
  const routeProjectKey = route.name === "drama"
    ? route.id
    : route.name === "entity"
      ? route.dramaId ?? "entity"
      : "shared";
  const projects = useAsync(() => api.dramas(), [routeProjectKey]);
  const [activeDramaId, setActiveDramaId] = useState(() => localStorage.getItem("kernel.dramaId") ?? "");
  const [projectPreferences, setProjectPreferences] = useState<{ dramaId: string; values: Record<string, string> }>({ dramaId: "", values: {} });
  const enginePreferences = projectPreferences.dramaId === activeDramaId ? projectPreferences.values
    : projects.data?.dramas.find(project => project.id === activeDramaId)?.enginePreferences ?? {};
  const [modeSaveState, setModeSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const preferenceWrites = useRef(new ProjectWriteFence());
  const inAssets = route.name === "assets" || route.name === "asset" || route.name === "entity";
  const inStory = route.name === "dramas" || route.name === "drama" || route.name === "episode" || route.name === "shot";
  const inAssembly = route.name === "assembly" || route.name === "assemblyDetail";
  const inDistribution = route.name === "distribution";
  const inTasks = route.name === "tasks";
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => localStorage.getItem("kernel.sidebarCollapsed") === "1");
  const activateDrama = useCallback((id: string) => {
    if (preferenceWrites.current.activate(id)) setModeSaveState("idle");
    setActiveDramaId(id);
    try { localStorage.setItem("kernel.dramaId", id); } catch { /* 项目真相仍在服务端 */ }
  }, []);

  useEffect(() => {
    preferenceWrites.current.activate(activeDramaId);
    return () => preferenceWrites.current.close();
  }, [activeDramaId]);

  useEffect(() => {
    const list = projects.data?.dramas ?? [];
    if (list.length === 0) return;
    const active = list.find((item) => item.id === activeDramaId);
    if (active) {
      if (!preferenceWrites.current.busy()) setProjectPreferences({ dramaId: active.id, values: active.enginePreferences ?? {} });
      return;
    }

    // URL 已明确指定项目时，项目列表可能仍是上一请求的缓存；等待本次重新加载，
    // 不允许旧列表覆盖路由真相。新项目创建后的闪跳正是由这里的抢写造成的。
    const routedDramaId = route.name === "drama"
      ? route.id
      : route.name === "entity"
        ? route.dramaId ?? ""
        : "";
    if (routedDramaId) return;

    const fallback = list[0];
    activateDrama(fallback.id);
    setProjectPreferences({ dramaId: fallback.id, values: fallback.enginePreferences ?? {} });
  }, [projects.data, activeDramaId, activateDrama, route.name, route.name === "drama" ? route.id : route.name === "entity" ? route.dramaId : ""]);

  // 从深链接进入剧集、分镜、资产或总装时，以服务端父链纠正当前项目，
  // 绝不依赖上一次浏览器 localStorage 猜测归属。
  useEffect(() => {
    let cancelled = false;
    const resolveRouteDrama = async () => {
      try {
        let id = "";
        if (route.name === "drama") id = route.id;
        else if (route.name === "episode") id = (await api.episodeNav(route.id)).episode.dramaId;
        else if (route.name === "shot") {
          const shot = await api.shotNav(route.id);
          id = (await api.episodeNav(shot.shot.episodeId)).episode.dramaId;
        } else if (route.name === "asset") id = (await api.assetItem(route.id)).item.dramaId ?? "";
        else if (route.name === "assemblyDetail") id = (await api.assembly(route.id)).assembly.dramaId;
        else if (route.name === "entity" && route.dramaId) id = route.dramaId;
        if (!cancelled && id) {
          activateDrama(id);
        }
      } catch {
        // 具体页面会显示资源不存在；这里不覆盖当前有效项目。
      }
    };
    void resolveRouteDrama();
    return () => { cancelled = true; };
  }, [route.name, "id" in route ? route.id : route.name === "entity" ? route.dramaId ?? "" : "", activateDrama]);

  const setEnginePreference = useCallback((key: string, value: string) => {
    const token = preferenceWrites.current.begin(activeDramaId, key);
    if (!token) return;
    const previous = enginePreferences[key];
    setProjectPreferences(current => ({ dramaId: activeDramaId,
      values: { ...(current.dramaId === activeDramaId ? current.values : enginePreferences), [key]: value } }));
    setModeSaveState("saving");
    // An explicit user action sends exactly one write, outside React state updaters.
    void api.updateDramaEnginePreferences(token.dramaId, { [key]: value }).then(() => {
      if (!preferenceWrites.current.finish(token)) return;
      setModeSaveState(preferenceWrites.current.busy() ? "saving" : "saved");
      projects.reload();
    }).catch(() => {
      if (!preferenceWrites.current.finish(token)) return;
      setProjectPreferences(current => {
        if (current.dramaId !== token.dramaId) return current;
        const values = { ...current.values };
        if (previous === undefined) delete values[key]; else values[key] = previous;
        return { dramaId: token.dramaId, values };
      });
      setModeSaveState("error");
      projects.reload();
    });
  }, [activeDramaId, enginePreferences, projects.reload]);
  const automationMode = resolveAutomationMode(enginePreferences);
  const changeAutomationMode = async (mode: AutomationMode) => {
    const token = preferenceWrites.current.begin(activeDramaId, "*");
    if (!token) return;
    const previous = enginePreferences;
    const optimistic = {
      ...enginePreferences,
      ...AUTOMATION_MODE_DEFAULTS[mode],
      automationMode: mode,
    };
    setProjectPreferences({ dramaId: token.dramaId, values: optimistic });
    setModeSaveState("saving");
    try {
      const result = await api.updateDramaAutomationMode(token.dramaId, mode);
      if (!preferenceWrites.current.finish(token)) return;
      setProjectPreferences({ dramaId: token.dramaId, values: result.drama.enginePreferences ?? optimistic });
      setModeSaveState("saved");
      projects.reload();
    } catch {
      if (!preferenceWrites.current.finish(token)) return;
      setProjectPreferences({ dramaId: token.dramaId, values: previous });
      setModeSaveState("error");
    }
  };

  // Opening, hydrating and switching projects are read-only. Mode defaults are
  // persisted only by changeAutomationMode, after an explicit user selection.
  const activeDrama = (projects.data?.dramas ?? []).find((item) => item.id === activeDramaId);
  const projectScope = useMemo<ProjectScope>(() => ({
    dramaId: activeDramaId,
    enginePreferences,
    productionContract: activeDrama?.productionContract ?? null,
    setEnginePreference,
  }), [activeDramaId, enginePreferences, activeDrama?.productionContract, setEnginePreference]);
  const lastDramaId = activeDramaId;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.matches("input, textarea, select")) return;
      const destinations: Record<string, string> = {
        "1": "#/dramas", "2": "#/assets", "3": "#/assembly", "4": "#/profiles", "5": "#/tasks", "6": "#/distribution",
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

  // 深链接（尤其是“已完成任务 → 查看结果”）先切换主内容，导航树再异步加载父链。
  // 监听树的展开/高亮变化，等目标节点真正出现后把它滚进左侧可视区。
  useEffect(() => {
    const sidebar = sidebarRef.current;
    if (!sidebar) return;
    const selector = sidebarRouteSelector(route);
    let stopped = false;
    let clearPulseTimer = 0;
    let stopObserverTimer = 0;

    const locate = () => {
      if (stopped) return false;
      const target = sidebar.querySelector<HTMLElement>(selector);
      if (!target) return false;
      target.scrollIntoView({
        block: target.closest(".sidebar-explorer") ? "center" : "nearest",
        inline: "nearest",
        behavior: "smooth",
      });
      target.classList.add("sidebar-route-located");
      clearPulseTimer = window.setTimeout(() => target.classList.remove("sidebar-route-located"), 900);
      return true;
    };

    const observer = new MutationObserver(() => {
      if (locate()) observer.disconnect();
    });
    observer.observe(sidebar, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    const frame = window.requestAnimationFrame(() => {
      if (locate()) observer.disconnect();
    });
    stopObserverTimer = window.setTimeout(() => observer.disconnect(), 5000);

    return () => {
      stopped = true;
      observer.disconnect();
      window.cancelAnimationFrame(frame);
      window.clearTimeout(clearPulseTimer);
      window.clearTimeout(stopObserverTimer);
    };
  }, [routeLocatorKey]);

  return (
    <ProjectScopeContext.Provider value={projectScope}>
    <div className={`app${sidebarCollapsed ? " sidebar-is-collapsed" : ""}`}>
      <aside ref={sidebarRef} className="sidebar">
        <header className="sidebar-brand-row">
          <a className="brand" href="#/dramas" title="返回项目首页">
            <img className="brand-mark" src="/logo.svg" alt="" width={44} height={44} aria-hidden="true" />
            <span className="brand-copy">
              <span>星火内核 <b className={`environment-badge ${APP_ENVIRONMENT}`}>{APP_ENVIRONMENT_LABEL}</b></span>
              <small>STARFORGE KERNEL · {APP_ENVIRONMENT_LABEL_EN}</small>
            </span>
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
                        {isAdmin(currentUser) && (
              <a href="#/admin" className={route.name === "admin" ? "active" : ""} title="管理后台 · Alt+7">
                <span className="nav-glyph">管</span><span className="nav-copy"><strong>管理后台</strong><small>用户与制作统计</small></span><kbd>Alt+7</kbd>
              </a>
            )}
<a href="#/distribution" className={inDistribution ? "active" : ""} title="发行中心 · Alt+6">
              <span className="nav-glyph">发</span><span className="nav-copy"><strong>发行中心</strong><small>平台发布与回执</small></span><kbd>Alt+6</kbd>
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
            {inAssets && <AssetNavTree route={route} dramaId={activeDramaId} />}
            {!inStory && !inAssets && (
              <div className="sidebar-context-links">
                <a href="#/dramas">查看制作项目</a>
                <a href="#/assets">处理待审资产</a>
                <a href="#/tasks">查看后台任务</a>
                <a href="#/distribution">管理平台发行</a>
              </div>
            )}
          </nav>
        </section>

        <footer className="sidebar-footer">
          {lastDramaId && <a href={`#/drama/${lastDramaId}`}><span>↗</span><span>继续上次漫剧</span></a>}
          <span className="sidebar-local-status"><i />{currentApiBase() ? "已连接执行机" : "本机工作区已连接"}</span>
        </footer>
      </aside>
      <main className="main">
        <GlobalJobNotifier hidden={route.name === "tasks"} />
        <header className="workspace-header">
          <div>
            <span className="workspace-kicker">制作工作台</span>
            <strong>{workspaceTitle(route)}</strong>
          </div>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            {(projects.data?.dramas.length ?? 0) > 0 && (
              <label className="workspace-mode-switcher">
                <span>运行模式</span>
                <select value={automationMode} disabled={modeSaveState === "saving"}
                  onChange={(event) => void changeAutomationMode(event.target.value as "codex" | "deepseek" | "gemini")}>
                  <option value="codex">Codex 纯血</option>
                  <option value="gemini">Gemini纯血</option>
                  <option value="deepseek">DeepSeek 模式</option>
                </select>
                {modeSaveState === "saving" && <small>保存中…</small>}
                {modeSaveState === "saved" && <small>已保存</small>}
                {modeSaveState === "error" && <small className="error-text">保存失败，请重试</small>}
              </label>
            )}
            {(projects.data?.dramas.length ?? 0) > 0 && (
              <label className="workspace-project-switcher">
                <span>当前漫剧</span>
                <select value={activeDramaId} onChange={(event) => {
                  activateDrama(event.target.value);
                  location.hash = `#/drama/${event.target.value}`;
                }}>
                  {(projects.data?.dramas ?? []).map((drama) => <option key={drama.id} value={drama.id}>{drama.title}</option>)}
                </select>
              </label>
            )}
            <UserChip />
            <div className="workspace-status"><span />{activeDrama?.title ?? (currentApiBase() ? "远程执行机" : "本机内核")}</div>
          </div>
        </header>
        {unavailableSystemTools.length > 0 && (
          <div className="worker-disabled-banner" role="alert">
            <strong>生产外部运行时不完整</strong>
            <span>缺少 {unavailableSystemTools.join(" / ")}；生图视频、质检、字幕、总装或浏览器任务可能失败。</span>
            <a href="#/profiles">检查运行环境</a>
          </div>
        )}
        {runtimeHealth.data?.runtime.backgroundAutomationEnabled === false && (
          <div className="worker-disabled-banner" role="status">
            <strong>后台任务 worker 已关闭</strong>
            <span>新提交的生成、渲染和流水线任务只会进入排队，不会自动执行。</span>
            <a href="#/tasks">查看后台任务</a>
          </div>
        )}
        {runtimeHealth.data?.runtime.backgroundAutomationEnabled === true
          && runtimeHealth.data.runtime.jimengAutoTakeoverEnabled === false && (
          <div className="worker-disabled-banner" role="status">
            <strong>即梦浏览器接管已关闭</strong>
            <span>即梦视频任务不会上传或提交；请先启用生产接管 worker。</span>
            <a href="#/tasks">查看后台任务</a>
          </div>
        )}
        {runtimeHealth.data?.runtime.backgroundAutomationEnabled === true
          && runtimeHealth.data.runtime.distributionAutomationEnabled === false && (
          <div className="worker-disabled-banner" role="status">
            <strong>平台发行接管已关闭</strong>
            <span>快手、抖音和哔哩哔哩任务会停在等待接管；小红书人工辅助发行不受影响。</span>
            <a href="#/distribution">查看发行任务</a>
          </div>
        )}
        <section className="page-content">
          <AppErrorBoundary resetKey={route.name + ":" + ("id" in route ? route.id : "")}><Suspense fallback={<div className="empty">正在加载此工作台…</div>}>
          {route.name === "dramas" && <DramaList />}
          {route.name === "drama" && <DramaView key={route.id} dramaId={route.id} />}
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
          {route.name === "assembly" && <AssemblyOverview dramaId={activeDramaId || undefined} />}
          {route.name === "assemblyDetail" && <AssemblyDetailView assemblyId={route.id} automationMode={automationMode} defaultDirectorProfileId={AUTOMATION_MODE_DEFAULTS[automationMode]["kernel.engine.assembly-director.text"]} />}
          {route.name === "distribution" && <DistributionCenter dramaId={activeDramaId || undefined} />}
          {route.name === "profiles" && <ProfilesView />}
            {route.name === "admin" && <AdminView />}
          {route.name === "tasks" && <TaskCenterView dramaId={activeDramaId || undefined} />}
          {route.name === "assets" && <AssetLibraryView dramaId={activeDramaId} onDramaChange={activateDrama} />}
          {route.name === "asset" && (
            <AssetItemDetail key={`${route.id}:${route.reviewJobId ?? ""}`} itemId={route.id} reviewJobId={route.reviewJobId} />
          )}
          {route.name === "entity" && <EntityView kind={route.kind} code={route.code} dramaId={activeDramaId} />}
          </Suspense></AppErrorBoundary>
        </section>
      </main>
    </div>
    </ProjectScopeContext.Provider>
  );
}
