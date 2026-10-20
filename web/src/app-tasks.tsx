import { type TaskCenterStatus, DISTRIBUTION_STATUS_LABEL, distributionPlatformLabel, distributionTaskCenterStatus, distributionTaskProgress } from "./app-shared.tsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type EpisodePipeline, type PipelineExecutionItem, type PipelineExecutionLane, type Job, type AssemblyRenderFeedItem, type AssemblySubtitleFeedItem, type DistributionTask } from "./api.ts";
import { pipelineTaskEntries, pipelineTaskPresentation } from "./pipeline-task-entries.ts";
import {PipelineMessage} from "./pipeline-message.tsx";
import type {CheckpointMessageInfo} from "../../src/pipeline/checkpoint-messages.ts";
import { mergeTaskJobSnapshots } from "./task-job-snapshots.ts";
import { createProgressiveFeed, feedTask } from "./progressive-feed.ts";
import { RuntimeWorkPanel } from "./runtime-work.tsx";
import { nativeImageRetryPresentation } from "./native-image-retry.ts";
import { collapseLogicalJobs, jobResultLabel, jobTargetHref, completedJobAction, queuePriorityCompare, Crumbs } from "./app-shared.tsx";

export type TaskCenterCategory = "planning" | "assets" | "prompts" | "keyframes" | "video" | "assembly" | "distribution" | "other";

export type TaskCenterEntry = {
  key: string;
  id: string;
  title: string;
  target: string;
  category: TaskCenterCategory;
  status: TaskCenterStatus;
  statusLabel?: string;
  pipelineKind?: ReturnType<typeof pipelineTaskPresentation>["kind"];
  progress: number | null;
  createdAt: string;
  finishedAt: string | null;
  meta: string[];
  href: string | null;
  action: string;
  error: string | null;
  errorLabel?: string;
  messageInfo?:CheckpointMessageInfo;
  pinned: boolean;
  prioritizedAt: string | null;
  priorityKind?: "job" | "render" | "subtitle" | "distribution";
  job?: Job;
  distributionTask?: DistributionTask;
};

export const TASK_CENTER_CATEGORIES: { id: TaskCenterCategory; label: string; short: string }[] = [
  { id: "planning", label: "分镜规划", short: "分镜" },
  { id: "assets", label: "资产设定与挂载", short: "资产" },
  { id: "prompts", label: "提示词编写", short: "提示词" },
  { id: "keyframes", label: "关键帧生图", short: "生图" },
  { id: "video", label: "视频生成", short: "视频" },
  { id: "assembly", label: "总装出片", short: "总装" },
  { id: "distribution", label: "平台发行", short: "发行" },
  { id: "other", label: "其他任务", short: "其他" },
];

export function taskCenterCategory(job: Job): TaskCenterCategory {
  if (job.reviewKind === "episode-resplit" || job.workerLane === "codex-episode-resplit") return "planning";
  if (
    job.reviewKind === "asset-brief"
    || job.reviewKind === "asset-mount"
    || job.targetType === "asset-item"
    || job.workerLane === "codex-asset-brief"
    || job.workerLane === "codex-asset-mount"
    || job.workerLane === "codex-asset-image"
  ) return "assets";
  if (
    job.reviewKind === "keyframe-prompt"
    || job.reviewKind === "video-prompt"
    || job.workerLane === "codex-keyframe-prompt"
    || job.workerLane === "codex-video-prompt"
    || job.workerLane === "codex-prompt-writing"
  ) return "prompts";
  if (job.workerLane === "codex-keyframe-image" || (job.capability === "image" && job.targetType === "shot")) return "keyframes";
  if (job.capability === "video" || job.workerLane === "browser-automation") return "video";
  return "other";
}

export function taskCenterCategoryForPipeline(stage: EpisodePipeline["stage"]): TaskCenterCategory {
  if (stage === "resplit") return "planning";
  if (stage === "mount-assets" || stage === "prepare-assets") return "assets";
  if (stage === "write-keyframe-prompts" || stage === "write-video-prompts") return "prompts";
  if (stage === "generate-keyframes" || stage === "keyframe-review") return "keyframes";
  if (stage === "generate-videos") return "video";
  if (["create-assembly", "technical-trim", "director-review", "assembly-qc", "render-master", "generate-subtitles", "render-subtitles", "delivery-qc", "await-upscale"].includes(stage)) return "assembly";
  return "other";
}

export function taskCenterStatusLabel(status: TaskCenterStatus): string {
  switch (status) {
    case "queued": return "排队中";
    case "running": return "执行中";
    case "paused": return "已暂停";
    case "waiting-upload": return "待上传超分正片";
    case "attention": return "需要处理";
    case "succeeded": return "已完成";
    case "failed": return "失败";
    case "cancelled": return "已取消";
  }
}

export function taskCenterTime(value: string | null): string {
  if (!value) return "时间待定";
  return new Date(value).toLocaleString("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  });
}

export function TaskCenterView({ dramaId }: { dramaId?: string }) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [olderJobs, setOlderJobs] = useState<Job[]>([]);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const historyRef = useRef({ expanded: false, controller: new AbortController() });
  const [renders, setRenders] = useState<AssemblyRenderFeedItem[]>([]);
  const [subtitleTracks, setSubtitleTracks] = useState<AssemblySubtitleFeedItem[]>([]);
  const [distributionTasks, setDistributionTasks] = useState<DistributionTask[]>([]);
  const [pipelines, setPipelines] = useState<PipelineExecutionItem[]>([]);
  const [lanes, setLanes] = useState<PipelineExecutionLane[]>([]);
  const [tab, setTab] = useState<"active" | "completed">("active");
  const [category, setCategory] = useState<"all" | TaskCenterCategory>("all");
  const [query, setQuery] = useState("");
  const [pageState, setPageState] = useState({ scope: "", index: 0 });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [syncedAt, setSyncedAt] = useState<Date | null>(null);
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(() => new Set());
  const [prioritizingIds, setPrioritizingIds] = useState<Set<string>>(() => new Set());
  const [copiedId, setCopiedId] = useState("");
  const feedRef = useRef<ReturnType<typeof createProgressiveFeed> | null>(null);

  const load = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    await feedRef.current?.refresh(manual);
  }, [dramaId]);

  useEffect(() => {
    let stopped = false;
    setJobs([]); setRenders([]); setSubtitleTracks([]); setDistributionTasks([]); setPipelines([]); setLanes([]);
    setOlderJobs([]); setHistoryCursor(null); setHistoryLoading(false);
    const history = { expanded: false, controller: new AbortController() };
    historyRef.current = history;
    setLoading(true); setError(""); setSyncedAt(null);
    const loaded = () => setLoading(false);
    const feed = createProgressiveFeed([
      feedTask("后台任务", async signal => {
        const [active, completed] = await Promise.allSettled([
          api.jobSummaries(100,"active",dramaId,{signal}),
          api.jobHistoryPage(dramaId,undefined,{signal}),
        ]);
        return { active, completed };
      }, ({ active, completed }) => {
        setJobs(current => mergeTaskJobSnapshots(current,
          active.status === 'fulfilled' ? active.value.jobs : undefined,
          completed.status === 'fulfilled' ? completed.value.jobs : undefined));
        loaded();
        if (completed.status === 'fulfilled') {
          if (!history.expanded) setHistoryCursor(completed.value.nextCursor);
          else setOlderJobs(current => [...new Map([...current,...completed.value.jobs].map(job => [job.id,job])).values()]);
        }
        const failures = [active,completed].filter(result => result.status === 'rejected');
        if (failures.length) throw new Error(failures.map(result => String(result.reason)).join('；'));
      }),
      feedTask("总装渲染", signal => api.assemblyRenderFeed(100,dramaId,{signal}), value => { setRenders(value.renders); loaded(); }),
      feedTask("字幕任务", signal => api.assemblySubtitleFeed(100,dramaId,{signal}), value => { setSubtitleTracks(value.tracks); loaded(); }),
      feedTask("流水线进度", signal => api.pipelineFeed(dramaId,{signal}), value => { setPipelines(value.pipelines); setLanes(value.lanes); loaded(); }),
      feedTask("平台发行", signal => api.distributionTasks(dramaId,undefined,{signal}), value => { setDistributionTasks(value.tasks); loaded(); }),
    ], failures => { setSyncedAt(new Date()); setError(failures.join("；")); setLoading(false); setRefreshing(false); });
    feedRef.current = feed;
    let timer = 0;
    const poll = async () => {
      await feed.refresh();
      if (!stopped) {
        const delay = document.visibilityState === "hidden" ? 15_000 : 5_000;
        timer = window.setTimeout(() => void poll(), delay);
      }
    };
    void poll();
    return () => {
      stopped = true;
      history.controller.abort();
      feed.dispose();
      if (feedRef.current === feed) feedRef.current = null;
      window.clearTimeout(timer);
    };
  }, [load]);

  const loadOlderHistory = async () => {
    if (!historyCursor || historyLoading) return;
    const history = historyRef.current;
    history.expanded = true;
    setHistoryLoading(true);
    setOlderJobs(current => [...new Map([...current,...jobs.filter(job => !["queued","running"].includes(job.status))].map(job => [job.id,job])).values()]);
    try {
      const page = await api.jobHistoryPage(dramaId,historyCursor,{signal:AbortSignal.any([history.controller.signal,AbortSignal.timeout(30_000)])});
      if (history.controller.signal.aborted) return;
      setOlderJobs(current => [...new Map([...current,...page.jobs].map(job => [job.id,job])).values()]);
      setHistoryCursor(page.nextCursor);
    } catch (failure) {
      if (!history.controller.signal.aborted) setError(`历史记录读取失败：${String(failure)}`);
    } finally { if (!history.controller.signal.aborted) setHistoryLoading(false); }
  };

  useEffect(() => {
    const refresh = () => void load(true);
    window.addEventListener("starforge:job-created", refresh);
    return () => window.removeEventListener("starforge:job-created", refresh);
  }, [load]);

  const entries = useMemo<TaskCenterEntry[]>(() => {
    // 必须先跨“进行中/已完成”两个接口合并重试链，再拆分 Tab。
    // 若分别合并，已结束的父任务会留在完成 Tab，同时修正子任务又出现在进行中 Tab。
    const loadedJobs = [...new Map([...olderJobs,...jobs].map(job => [job.id,job])).values()];
    const logicalJobs = collapseLogicalJobs(loadedJobs);
    const activeJobs = collapseLogicalJobs(logicalJobs.filter((job) => job.status === "queued" || job.status === "running"), true);
    const completedJobs = collapseLogicalJobs(logicalJobs.filter((job) => job.status === "succeeded" || job.status === "failed" || job.status === "cancelled"));
    const normalizedJobs = [...activeJobs, ...completedJobs].map((job): TaskCenterEntry => {
      const imageRetry = nativeImageRetryPresentation(job);
      return ({
      key: `job:${job.id}`,
      id: job.id,
      title: jobResultLabel(job),
      target: job.targetLabel ?? `任务目标 ${job.targetId}`,
      category: taskCenterCategory(job),
      status: ['queued','running'].includes(job.status)
        ? job.browserAttention ? "attention" : job.queuePending ? "queued" : job.status
        : job.status,
      statusLabel: imageRetry?.label,
      progress: imageRetry?.waiting ? null : job.progress,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
      meta: [job.workerLaneLabel, job.profileLabel || job.adapter, job.queuePending ? (job.queueLabel ?? "等待接管") : ""].filter(Boolean),
      href: jobTargetHref(job),
      action: job.status === "succeeded" || job.status === "failed" ? completedJobAction(job) : "查看任务",
      error: imageRetry?.message ?? job.browserError ?? job.error?.message ?? null,
      errorLabel: imageRetry?.waiting ? "等待说明" : imageRetry ? "处理说明" : undefined,
      pinned: job.pinned,
      prioritizedAt: job.prioritizedAt,
      priorityKind: "job",
      job,
      });
    });
    const jobIds = new Set(loadedJobs.filter(job => ["queued", "running"].includes(job.status)).map((job) => job.id));
    const normalizedPipelines = pipelineTaskEntries(pipelines, jobIds)
      .map((pipeline): TaskCenterEntry => {
        const presentation = pipelineTaskPresentation(pipeline);
        const showMessageInfo = presentation.kind !== "keyframe-gate" && !presentation.aggregateSummary;
        return {
        key: `pipeline:${pipeline.id}`,
        id: pipeline.id,
        title: `${pipeline.episodeCode} ${pipeline.episodeTitle} · ${pipeline.stageLabel}`,
        target: pipeline.dramaTitle || pipeline.episodeTitle,
        category: taskCenterCategoryForPipeline(pipeline.stage),
        status: presentation.kind === "attention" ? "attention" : pipeline.status === "attention" ? "paused" : pipeline.status,
        statusLabel: presentation.label,
        pipelineKind: presentation.kind,
        progress: pipeline.progress,
        createdAt: pipeline.updatedAt,
        finishedAt: null,
        meta: [
          pipeline.laneLabel,
          ...(showMessageInfo && pipeline.messageInfo ? [] : [presentation.message]),
          pipeline.retryCount > 0 ? `重试 ${pipeline.retryCount}` : "",
          pipeline.skippedCount > 0 ? `已跳过 ${pipeline.skippedCount}` : "",
        ].filter(Boolean),
        href: pipeline.status === "waiting-upload" && pipeline.assemblyId ? `#/assembly/${pipeline.assemblyId}` : presentation.href,
        action: pipeline.status === "waiting-upload" ? "上传超分正片" : presentation.action,
        error: presentation.aggregateSummary ? null : pipeline.error?.message ?? null,
        messageInfo: showMessageInfo ? pipeline.messageInfo : undefined,
        pinned: false,
        prioritizedAt: null,
      }; });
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
      meta: [track.assemblyTitle, `${(track.cueCount ?? track.cues?.length ?? 0)} 条字幕`, track.alignmentMode === "structured" ? "结构化对白" : "语音校准"],
      href: `#/assembly/${track.assemblyId}`,
      action: track.status === "failed" ? "查看原因" : track.status === "draft" ? "校对字幕" : track.status === "succeeded" ? "查看字幕版" : "查看任务",
      error: track.error?.message ?? null,
      pinned: track.pinned,
      prioritizedAt: track.prioritizedAt,
      priorityKind: "subtitle",
    }));
    const normalizedDistribution = distributionTasks.map((task): TaskCenterEntry => ({
      key: `distribution:${task.id}`,
      id: task.id,
      title: `${distributionPlatformLabel(task)}发行 · ${DISTRIBUTION_STATUS_LABEL[task.status]}`,
      target: `${task.dramaTitle} · ${task.episodeCode} ${task.episodeTitle}`,
      category: "distribution",
      status: distributionTaskCenterStatus(task),
      progress: distributionTaskProgress(task),
      createdAt: task.createdAt,
      finishedAt: ["published", "failed", "cancelled"].includes(task.status) ? (task.publishedAt ?? task.updatedAt) : null,
      meta: [
        distributionPlatformLabel(task),
        task.media.fileName,
        task.platform === "bilibili"
          ? task.cover?.valid && task.coverLandscape?.valid
            ? `双封面：${task.cover.fileName} / ${task.coverLandscape.fileName}`
            : "双封面待处理"
          : task.cover?.valid ? `3:4 封面：${task.cover.fileName}` : "封面待处理",
        task.publishMode === "scheduled" ? `定时：${taskCenterTime(task.scheduledAt)}` : "立即发布",
        DISTRIBUTION_STATUS_LABEL[task.status],
        typeof task.browser.remoteStatus === "string" ? `平台回执：${task.browser.remoteStatus}` : "",
      ].filter(Boolean) as string[],
      href: "#/distribution",
      action: task.status === "failed" ? "查看原因" : task.status === "awaiting_manual_publish" ? "查看人工发布材料" : task.status === "awaiting_confirmation" ? "查看自动复核" : task.status === "platform_scheduled" ? "查看定时状态" : task.status === "platform_reviewing" ? "查看审核状态" : task.status === "rejected" || task.status === "needs_revision" ? "查看退回要求" : "查看发行任务",
      error: task.error?.message ?? null,
      pinned: task.pinned,
      prioritizedAt: task.prioritizedAt,
      priorityKind: task.status === "queued_prepare" ? "distribution" : undefined,
      distributionTask: task,
    }));
    return [...normalizedJobs, ...normalizedPipelines, ...normalizedRenders, ...normalizedSubtitles, ...normalizedDistribution].sort((a, b) => {
      const rank = (status: TaskCenterStatus) => {
        if (status === "attention") return 0;
        if (status === "running" || status === "queued") return 1;
        if (status === "paused") return 2;
        return 3;
      };
      const rankDelta = rank(a.status) - rank(b.status);
      if (rankDelta !== 0) return rankDelta;
      if (["running", "queued"].includes(a.status) && a.priorityKind && b.priorityKind) return queuePriorityCompare(a, b);
      return Date.parse(b.finishedAt ?? b.createdAt) - Date.parse(a.finishedAt ?? a.createdAt);
    });
  }, [distributionTasks, jobs, olderJobs, pipelines, renders, subtitleTracks]);

  const activeCount = entries.filter((entry) => entry.status === "queued" || entry.status === "running" || entry.status === "paused" || entry.status === "attention" || entry.status === "waiting-upload").length;
  const completedCount = entries.length - activeCount;
  const failedCount = entries.filter((entry) => entry.status === "failed" || entry.status === "attention").length;
  const succeededCount = entries.filter((entry) => entry.status === "succeeded").length;
  const tabEntries = useMemo(() => entries.filter((entry) => (
    tab === "active"
      ? entry.status === "queued" || entry.status === "running" || entry.status === "paused" || entry.status === "attention" || entry.status === "waiting-upload"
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
      return [entry.id, entry.title, entry.target, ...entry.meta,entry.messageInfo?.summary??"", entry.error ?? ""].some((value) => value.toLocaleLowerCase("zh-CN").includes(keyword));
    });
  }, [tabEntries, category, query]);
  const pageScope = JSON.stringify([dramaId, tab, category, query]);
  const pageCount = Math.max(1, Math.ceil(filteredEntries.length / 50));
  const pageIndex = pageState.scope === pageScope ? Math.min(pageState.index, pageCount - 1) : 0;
  const groupedEntries = useMemo(() => {
    const visible = filteredEntries.slice(pageIndex * 50, (pageIndex + 1) * 50);
    const special = [
      { id: "attention", label: "需要处理", entries: visible.filter(entry => entry.status === "attention") },
      { id: "keyframe-gate", label: "待整集确认", entries: visible.filter(entry => entry.pipelineKind === "keyframe-gate") },
    ];
    return [...special, ...TASK_CENTER_CATEGORIES
      .map((item) => ({ ...item, entries: visible.filter((entry) => entry.category === item.id && entry.status !== "attention" && entry.pipelineKind !== "keyframe-gate") }))]
      .filter((item) => item.entries.length > 0);
  }, [filteredEntries, pageIndex]);

  const cancelJob = useCallback(async (job: Job) => {
    if (job.status !== "queued" && !job.queuePending) return;
    const note = nativeImageRetryPresentation(job)?.waiting
      ? "取消后不再自动重试，已发生的执行记录会保留。"
      : "任务尚未执行，取消后不会调用供应商或消耗积分。";
    if (!window.confirm(`取消排队任务 ${job.id}？\n${note}`)) return;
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
      else if (entry.priorityKind === "subtitle") await api.prioritizeAssemblySubtitle(entry.id, !entry.pinned);
      else await api.distributionTaskAction(entry.id, entry.pinned ? "unpin" : "pin");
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

  const cancelDistribution = useCallback(async (task: DistributionTask) => {
    if (task.status !== "queued_prepare") return;
    if (!window.confirm(`取消排队发行任务 ${task.id}？\n任务尚未接管抖音/快手网页，可以安全取消；小红书任务不会接管网页。`)) return;
    setCancellingIds((current) => new Set(current).add(task.id));
    try {
      await api.distributionTaskAction(task.id, "cancel");
      await load(true);
    } catch (reason) {
      window.alert(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setCancellingIds((current) => {
        const next = new Set(current); next.delete(task.id); return next;
      });
    }
  }, [load]);

  const copyTaskId = useCallback(async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((current) => current === id ? "" : current), 1500);
    } catch {
      const field = document.createElement("textarea");
      field.value = id;
      field.setAttribute("readonly", "");
      field.style.position = "fixed";
      field.style.opacity = "0";
      document.body.appendChild(field);
      field.select();
      document.execCommand("copy");
      field.remove();
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((current) => current === id ? "" : current), 1500);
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
          <div className="task-center-stat is-active"><span>未完成任务</span><strong>{activeCount}</strong><small>包含执行、等待确认和待处理</small></div>
          <div className="task-center-stat is-done"><span>成功完成</span><strong>{succeededCount}</strong><small>可审核或查看结果</small></div>
          <div className="task-center-stat is-failed"><span>需要处理</span><strong>{failedCount}</strong><small>失败任务及原因</small></div>
          <div className="task-center-stat"><span>任务记录</span><strong>{entries.length}</strong><small>当前载入的历史记录</small></div>
        </div>
      </section>

      {lanes.length > 0 && (
        <section className="pipeline-lane-board" aria-label="流水线通道并发状态">
          <div className="pipeline-lane-board-head">
            <strong>流水线通道</strong>
            <span>不同功能独立并行，数字表示 运行中 / 并发上限</span>
          </div>
          <div className="pipeline-lane-grid">
            {lanes.map((lane) => (
              <div key={lane.id} className={`pipeline-lane-card${lane.active >= lane.limit ? " is-full" : ""}`}>
                <span>{lane.label}</span>
                <strong>{lane.active}<small>/{lane.limit}</small></strong>
                {lane.waiting > 0 && <em>等待 {lane.waiting}</em>}
              </div>
            ))}
          </div>
        </section>
      )}

      <RuntimeWorkPanel dramaId={dramaId} />
      <section className="task-center-console">
        <div className="task-center-main-tabs" role="tablist" aria-label="任务状态">
          <button type="button" role="tab" aria-selected={tab === "active"} className={tab === "active" ? "active" : ""} onClick={() => { setTab("active"); setCategory("all"); }}>
            未完成 <span>{activeCount}</span>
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

        <div className="row" aria-label="任务分页">
          <span>匹配 {filteredEntries.length} 项 · 第 {pageIndex + 1}/{pageCount} 页 · 每页最多 50 项</span>
          <button type="button" disabled={pageIndex === 0} onClick={() => setPageState({scope: pageScope, index: pageIndex - 1})}>上一页</button>
          <button type="button" disabled={pageIndex + 1 >= pageCount} onClick={() => setPageState({scope: pageScope, index: pageIndex + 1})}>下一页</button>
          {tab === "completed" && historyCursor && <button type="button" disabled={historyLoading} onClick={() => void loadOlderHistory()}>{historyLoading ? "正在读取更早记录…" : "加载更早生成记录（100 条）"}</button>}
        </div>

        {error && <div className="task-center-error"><strong>任务数据同步失败</strong><span>{error}</span><button type="button" onClick={() => void load(true)}>重试</button></div>}
        {loading && entries.length === 0 && <div className="task-center-empty"><strong>正在读取后台任务</strong><span>稍候，正在连接本机任务队列。</span></div>}
        {!loading && groupedEntries.length === 0 && (
          <div className="task-center-empty">
            <strong>{query ? "没有匹配的任务" : tab === "active" ? "当前没有未完成的任务" : "还没有完成记录"}</strong>
            <span>{query ? "可尝试任务编号、剧集名称或任务类型。" : tab === "active" ? "新任务启动后会自动出现在这里。" : "任务完成、失败或取消后会保存在此页。"}</span>
          </div>
        )}

        <div className="task-center-groups">
          {groupedEntries.map((group) => (
            <section key={group.id} className={`task-center-group is-${group.id}`} aria-label={group.label}>
              <header className="task-center-group-head">
                <div><span className={`task-center-category-mark ${group.id}`} /> <h2>{group.label}</h2></div>
                <span>{group.entries.length} 项</span>
              </header>
              <div className="task-center-list">
                {group.entries.map((entry) => (
                  <article key={entry.key} data-task-id={entry.id} className={`task-center-row is-${entry.pipelineKind === "keyframe-gate" ? "keyframe-gate" : entry.status}`}>
                    <div className="task-center-status-rail" aria-hidden="true" />
                    <div className="task-center-row-main">
                      <div className="task-center-row-head">
                        <strong>{entry.title}</strong>
                        {entry.pinned && <span className="job-priority-badge">已置顶优先</span>}
                        <span className={`task-center-status ${entry.pipelineKind === "keyframe-gate" ? "keyframe-gate" : entry.status}`}>{entry.statusLabel ?? taskCenterStatusLabel(entry.status)}</span>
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
                      {entry.messageInfo&&<PipelineMessage text={entry.messageInfo.summary} info={entry.messageInfo}/>}
                      {!entry.messageInfo&&entry.error&&<div className="task-center-row-error"><strong>{entry.errorLabel ?? "失败原因"}</strong><PipelineMessage text={entry.error}/></div>}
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
                      {entry.distributionTask?.status === "queued_prepare" && (
                        <button type="button" className="task-center-cancel" disabled={cancellingIds.has(entry.id)} onClick={() => void cancelDistribution(entry.distributionTask!)}>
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
