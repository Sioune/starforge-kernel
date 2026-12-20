import { useEffect, useMemo, useRef, useState } from "react";
import { mediaUrl } from "./media-source.ts";
import { startPolling } from "./polling.ts";
import { useLatestRead } from "./use-latest-read.ts";
import { createDraftReadFence } from "./draft-read-fence.ts";
import { api, type DistributionCandidate, type DistributionChannel, type DistributionPlatform, type DistributionTask, type DistributionTaskStatus } from "./api.ts";

const STATUS_COPY: Record<DistributionTaskStatus, { label: string; tone: string; hint: string }> = {
  draft: { label: "待编排", tone: "neutral", hint: "完善文案与发布参数" },
  awaiting_manual_publish: { label: "等待人工发布", tone: "attention", hint: "辅助材料已就绪，等待人工上传并反馈结果" },
  queued_prepare: { label: "等待接管", tone: "working", hint: "已进入平台网页接管队列" },
  preparing: { label: "上传填写中", tone: "working", hint: "正在上传成片并填写表单" },
  awaiting_confirmation: { label: "自动复核", tone: "working", hint: "网页表单已准备，正在自动复核并提交" },
  queued_publish: { label: "等待发布", tone: "working", hint: "已确认，等待浏览器执行" },
  publishing: { label: "发布中", tone: "working", hint: "正在提交并核对平台回执" },
  queued_reconcile: { label: "等待平台核对", tone: "working", hint: "人工已处理，等待浏览器读取作品管理页" },
  reconciling: { label: "平台核对中", tone: "working", hint: "正在核对标题、远端状态与定时时间" },
  platform_reviewing: { label: "平台审核中", tone: "attention", hint: "B站已接收稿件，等待审核结果" },
  platform_scheduled: { label: "定时发布中", tone: "attention", hint: "平台已接收，将在定时时间后自动复核" },
  published: { label: "已发布", tone: "success", hint: "平台已返回成功结果" },
  rejected: { label: "平台退回", tone: "danger", hint: "查看平台退回原因后处理" },
  needs_revision: { label: "需要修改", tone: "danger", hint: "平台要求修改稿件后重新提交" },
  failed: { label: "需处理", tone: "danger", hint: "查看错误后可重新准备" },
  cancelled: { label: "已取消", tone: "neutral", hint: "任务不会继续执行" },
};

function localDateTime(value: string | null | undefined) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

function durationLabel(value: number | null) {
  if (!value) return "时长待读取";
  const seconds = Math.round(value / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

type EditorDraft = Pick<DistributionTask, "title" | "description" | "hashtags" | "publishMode" | "scheduledAt" | "visibility" | "collectionName" | "interaction" | "platformOptions">;

const PLATFORM_COPY: Record<DistributionPlatform, { label: string; short: string; markClass: string; publishUrl: string; declaration: string }> = {
  kuaishou: { label: "快手", short: "快", markClass: "kuaishou-mark", publishUrl: "https://cp.kuaishou.com/article/publish/video?tabType=1", declaration: "内容为 AI 生成" },
  xiaohongshu: { label: "小红书", short: "红", markClass: "xiaohongshu-mark", publishUrl: "https://creator.xiaohongshu.com/publish/publish?source=official&from=menu&target=video", declaration: "原创声明 + AI 合成内容" },
  douyin: { label: "抖音", short: "抖", markClass: "douyin-mark", publishUrl: "https://creator.douyin.com/creator-micro/content/upload?enter_from=dou_web", declaration: "内容由 AI 生成" },
  bilibili: { label: "哔哩哔哩", short: "B", markClass: "bilibili-mark", publishUrl: "https://member.bilibili.com/platform/upload-manager/article", declaration: "含AI生成内容" },
};

function prepareButtonText(platform: DistributionPlatform, status: DistributionTaskStatus, submitting: boolean) {
  const platformLabel = PLATFORM_COPY[platform].label;
  if (platform === "xiaohongshu") {
    if (submitting) return "正在整理辅助材料…";
    return status === "awaiting_manual_publish" ? "更新辅助材料" : "生成辅助材料";
  }
  if (submitting) return `正在提交到${platformLabel}…`;
  if (status === "awaiting_confirmation") return `重新同步到${platformLabel}`;
  return `准备到${platformLabel}`;
}

function canCancelTask(status: DistributionTaskStatus) {
  return status !== "published" && status !== "cancelled";
}

function cancelTaskWarning(task: DistributionTask) {
  const remoteMayContinue = Boolean(task.browser.submitClickedAt)
    || Boolean(task.platformPostId || task.platformPostUrl)
    || ["publishing", "queued_reconcile", "reconciling", "platform_reviewing", "platform_scheduled"].includes(task.status);
  if (remoteMayContinue) {
    return "该任务可能已经提交到平台。取消后 Starforge 会立即停止后续处理，但不会自动删除、撤回或取消平台端的作品/定时发布；请随后到对应平台确认并按需撤回。确定取消任务？";
  }
  if (task.platform === "xiaohongshu" && task.status === "awaiting_manual_publish") {
    return "取消后 Starforge 会停止跟踪此任务；如果你已经在小红书人工发布，平台上的内容不会被撤回。确定取消任务？";
  }
  return "取消后 Starforge 将停止上传、填写、提交和状态核对。确定取消任务？";
}

function padTimePart(value: number) {
  return String(value).padStart(2, "0");
}

function dateTimeParts(value: string | null) {
  const parsed = value ? new Date(value) : new Date();
  const date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  return {
    date: `${date.getFullYear()}-${padTimePart(date.getMonth() + 1)}-${padTimePart(date.getDate())}`,
    hour: date.getHours(),
    minute: date.getMinutes(),
  };
}

function scheduledIso(dateValue: string, hour: number, minute: number) {
  const [year, month, day] = dateValue.split("-").map(Number);
  return new Date(year, month - 1, day, hour, minute, 0, 0).toISOString();
}

function schedulePreset(daysAhead: number, hour: number, minute = 0) {
  const date = new Date();
  date.setDate(date.getDate() + daysAhead);
  date.setHours(hour, minute, 0, 0);
  if (date.getTime() <= Date.now() + 5 * 60_000) date.setDate(date.getDate() + 1);
  return date.toISOString();
}

function ScheduledDateTimePicker({ value, disabled, onChange }: { value: string | null; disabled: boolean; onChange: (value: string) => void }) {
  const parts = dateTimeParts(value ?? schedulePreset(1, 20));
  const minuteOptions = Array.from(new Set([...Array.from({ length: 12 }, (_, index) => index * 5), parts.minute])).sort((a, b) => a - b);
  return (
    <div className="distribution-schedule-card">
      <div className="distribution-schedule-head"><strong>定时发布</strong><span>{localDateTime(value)}</span></div>
      <div className="distribution-schedule-controls">
        <label>日期<input type="date" disabled={disabled} value={parts.date} onChange={(event) => onChange(scheduledIso(event.target.value, parts.hour, parts.minute))} /></label>
        <label>小时<select disabled={disabled} value={parts.hour} onChange={(event) => onChange(scheduledIso(parts.date, Number(event.target.value), parts.minute))}>{Array.from({ length: 24 }, (_, hour) => <option value={hour} key={hour}>{padTimePart(hour)} 时</option>)}</select></label>
        <label>分钟<select disabled={disabled} value={parts.minute} onChange={(event) => onChange(scheduledIso(parts.date, parts.hour, Number(event.target.value)))}>{minuteOptions.map((minute) => <option value={minute} key={minute}>{padTimePart(minute)} 分</option>)}</select></label>
      </div>
      <div className="distribution-schedule-presets">
        <span>快捷选择</span>
        <button type="button" disabled={disabled} onClick={() => onChange(schedulePreset(0, 20))}>今晚 20:00</button>
        <button type="button" disabled={disabled} onClick={() => onChange(schedulePreset(1, 12))}>明天 12:00</button>
        <button type="button" disabled={disabled} onClick={() => onChange(schedulePreset(1, 20))}>明天 20:00</button>
      </div>
    </div>
  );
}

function taskToDraft(task: DistributionTask): EditorDraft {
  return {
    title: task.title,
    description: task.description,
    hashtags: task.hashtags,
    publishMode: task.publishMode,
    scheduledAt: task.scheduledAt,
    visibility: task.visibility,
    collectionName: task.collectionName,
    interaction: task.interaction,
    platformOptions: task.platformOptions,
  };
}

export function DistributionCenter({ dramaId }: { dramaId?: string }) {
  const [platform, setPlatform] = useState<DistributionPlatform>("kuaishou");
  const [channels, setChannels] = useState<DistributionChannel[]>([]);
  const [candidates, setCandidates] = useState<DistributionCandidate[]>([]);
  const [tasks, setTasks] = useState<DistributionTask[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const [tab, setTab] = useState<"queue" | "published">("queue");
  const [candidateQuery, setCandidateQuery] = useState("");
  const [candidateFilter, setCandidateFilter] = useState<"all" | "ready" | "missing-cover" | "tasked">("all");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const [manualPostUrl, setManualPostUrl] = useState("");
  const [manualFeedback, setManualFeedback] = useState("");
  const [note, setNote] = useState("");
  const read = useLatestRead(`${dramaId}:${platform}`);
  const fence = useMemo(() => createDraftReadFence<"draft" | "selection">(), [dramaId, platform]);
  const commands = useMemo(() => ({ busy: false }), [dramaId, platform]);
  useEffect(() => { fence.open(); return () => fence.close(); }, [fence]);
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;

  const reload = async (preserveDraft = false, preferredSelectedId?: string, signal?: AbortSignal) => {
    if (!dramaId) return;
    const draftRead = fence.capture("draft", !preserveDraft), selectionRead = fence.capture("selection", true);
    await read.run(() => Promise.all([
        api.distributionChannels(dramaId), api.distributionCandidates(dramaId, platform), api.distributionTasks(dramaId, platform),
      ]), ([channelResult, candidateResult, taskResult]) => {
      setChannels(channelResult.channels);
      setCandidates(candidateResult.candidates);
      setTasks(taskResult.tasks);
      setError("");
      if (!fence.canApply(selectionRead)) return;
      const targetSelectedId = preferredSelectedId ?? selectedRef.current;
      // 请求切换平台时，旧请求可能比新请求更晚返回。即便发生这种竞态，也不
      // 允许旧平台任务进入当前平台编辑器并把按钮文案带回“快手”。
      const currentPlatformTasks = taskResult.tasks.filter((task) => task.platform === platform);
      const nextSelected = currentPlatformTasks.find((task) => task.id === targetSelectedId)
        ?? currentPlatformTasks.find((task) => task.status === "awaiting_manual_publish")
        ?? currentPlatformTasks.find((task) => task.status === "awaiting_confirmation")
        ?? currentPlatformTasks[0];
      if (nextSelected) {
        setSelectedId(nextSelected.id);
        if (fence.canApply(draftRead) && (!preserveDraft || nextSelected.id !== targetSelectedId)) setDraft(taskToDraft(nextSelected));
      }
    }, reason => {
      setError(reason instanceof Error ? reason.message : String(reason));
    }, signal);
  };

  useEffect(() => {
    setSelectedId(""); selectedRef.current = ""; setDraft(null);
    setTasks([]); setCandidates([]); setChannels([]); setError(""); setNote(""); setBusy("");
    return startPolling(signal => reload(true, undefined, signal), 5000);
  }, [dramaId, platform]);

  const platformTasks = useMemo(() => tasks.filter((task) => task.platform === platform), [platform, tasks]);
  const selected = platformTasks.find((task) => task.id === selectedId) ?? null;
  useEffect(() => {
    if (!selected || selected.platform !== "xiaohongshu") return;
    setManualPostUrl(selected.platformPostUrl ?? "");
    const feedback = selected.browser.manualFeedback;
    setManualFeedback(feedback && typeof feedback === "object" && "feedback" in feedback ? String((feedback as Record<string, unknown>).feedback ?? "") : "");
  }, [selected?.id]);
  const candidateCoversReady = (item: DistributionCandidate) => platform === "bilibili"
    ? Boolean(item.cover?.valid && item.coverLandscape?.valid)
    : Boolean(item.cover?.valid);
  const visibleTasks = useMemo(() => platformTasks.filter((task) => tab === "published" ? task.status === "published" : task.status !== "published" && task.status !== "cancelled"), [platformTasks, tab]);
  const visibleCandidates = useMemo(() => {
    const query = candidateQuery.trim().toLocaleLowerCase();
    return candidates.filter((item) => {
      if (query && !`${item.episodeCode} ${item.episodeTitle} ${item.fileName}`.toLocaleLowerCase().includes(query)) return false;
      if (candidateFilter === "ready") return Boolean(item.fileExists && candidateCoversReady(item) && !item.taskId);
      if (candidateFilter === "missing-cover") return !candidateCoversReady(item);
      if (candidateFilter === "tasked") return Boolean(item.taskId);
      return true;
    });
  }, [candidateFilter, candidateQuery, candidates, platform]);
  const counts = useMemo(() => ({
    ready: candidates.filter((item) => !item.taskId).length,
    active: platformTasks.filter((item) => !["published", "cancelled"].includes(item.status)).length,
    confirm: platformTasks.filter((item) => ["awaiting_confirmation", "awaiting_manual_publish"].includes(item.status)).length,
    published: platformTasks.filter((item) => item.status === "published").length,
  }), [candidates, platformTasks]);

  const run = async (key: string, action: (current: () => boolean) => Promise<unknown>) => {
    if (commands.busy || !fence.isOpen()) return;
    commands.busy = true;
    const submitted = fence.captureWrite(["draft", "selection"]);
    const current = () => fence.isCurrentWrite(submitted);
    setBusy(key);
    setError(""); setNote("");
    try {
      const result = await action(current);
      if (!fence.isActiveWrite(submitted)) return;
      if (!current()) {
        setNote(result === false
          ? "已保存提交时的内容；当前修改或选择已保留，未按旧确认继续准备发布。请核对后重新保存或确认。"
          : "已处理提交时的内容；当前修改或选择已保留。已发出的操作不会因改稿自动撤销，请核对原任务状态后继续。");
        await reload(true);
      } else await reload();
    }
    catch (reason) { if (fence.isActiveWrite(submitted) && current()) setError(reason instanceof Error ? reason.message : String(reason));
      else if (fence.isActiveWrite(submitted)) setNote("先前操作未完成；当前修改已保留，请核对原任务状态后重试。"); }
    finally { commands.busy = false; if (fence.isActiveWrite(submitted)) setBusy(""); }
  };

  const selectTask = (task: DistributionTask) => {
    fence.changed("selection"); fence.reset("draft"); setNote("");
    selectedRef.current = task.id;
    setSelectedId(task.id);
    setDraft(taskToDraft(task));
    setManualPostUrl(task.platformPostUrl ?? "");
    const feedback = task.browser.manualFeedback;
    setManualFeedback(feedback && typeof feedback === "object" && "feedback" in feedback ? String((feedback as Record<string, unknown>).feedback ?? "") : "");
  };

  const copyText = async (label: string, value: string | null | undefined) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      window.setTimeout(() => setCopied((current) => current === label ? "" : current), 1600);
    } catch {
      setError("复制失败，请手工选择文字复制。");
    }
  };

  const createTask = async (item: DistributionCandidate) => {
    if (commands.busy || !dramaId || !fence.isOpen()) return;
    commands.busy = true;
    const submitted = fence.captureWrite(["draft", "selection"]);
    setBusy(item.renderId);
    setError(""); setNote("");
    try {
      const result = await api.createDistributionTask({ dramaId, platform, renderId: item.renderId });
      if (!fence.isActiveWrite(submitted)) return;
      if (!fence.isCurrentWrite(submitted)) {
        setNote("发行任务已创建；当前选择与修改已保留，请在队列中查看新任务。");
        await reload(true); return;
      }
      // 显式把新任务 id 交给 reload，避免 React 本轮闭包仍持有旧 selectedId，
      // 导致第一次创建成功后编辑区又被刷新回旧任务。
      setSelectedId(result.task.id);
      selectedRef.current = result.task.id;
      setDraft(taskToDraft(result.task));
      await reload(false, result.task.id);
    } catch (reason) {
      if (fence.isCurrentWrite(submitted)) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      commands.busy = false;
      if (fence.isActiveWrite(submitted)) setBusy("");
    }
  };

  const platformCopy = PLATFORM_COPY[platform];
  const channel = channels.find((entry) => entry.platform === platform);
  if (!dramaId) return <div className="empty">请先在右上角选择一个漫剧项目。</div>;

  return (
    <div className="distribution-page">
      <header className="distribution-hero">
        <div>
          <span className="section-eyebrow">DISTRIBUTION DESK</span>
          <h1>发行中心</h1>
          <p>从内嵌字幕版成片进入平台发布；每项公开操作都保留任务、参数与平台回执。</p>
        </div>
        <div className="distribution-metrics" aria-label="发行概览">
          <span><strong>{counts.ready}</strong><small>可发行成片</small></span>
          <span><strong>{counts.active}</strong><small>进行中</small></span>
          <span className={counts.confirm ? "is-hot" : ""}><strong>{counts.confirm}</strong><small>{platform === "xiaohongshu" ? "待人工发布" : "自动复核"}</small></span>
          <span><strong>{counts.published}</strong><small>已发布</small></span>
        </div>
      </header>

      {error && <div className="error">{error}</div>}
      {note && <div className="hint" role="status">{note}</div>}

      <div className="distribution-platform-tabs" role="tablist" aria-label="发行平台">
        {(Object.keys(PLATFORM_COPY) as DistributionPlatform[]).map((item) => <button key={item} className={platform === item ? "active" : ""} onClick={() => { setPlatform(item); setSelectedId(""); setDraft(null); }}>{PLATFORM_COPY[item].label}</button>)}
      </div>

      <section className="distribution-platform-strip">
        <div className={`platform-mark ${platformCopy.markClass}`}>{platformCopy.short}</div>
        <div className="platform-copy">
          <strong>{platformCopy.label} · {platform === "xiaohongshu" ? "人工辅助发行" : "视频发布"}</strong>
          <span>{platform === "xiaohongshu" ? "本地仅整理文案与文件位置；上传、发布和结果确认均由人工完成" : `${channel?.accountLabel || "待连接账号"} · 默认声明“${platformCopy.declaration}” · 合集 ${String(channel?.config.collectionName ?? "未设置")}`}</span>
        </div>
        <span className={`distribution-channel-state ${channel?.enabled ? "online" : ""}`}><i />{platform === "xiaohongshu" ? "人工模式" : channel?.enabled ? "通道已启用" : "通道已停用"}</span>
        <a className="secondary" href={platformCopy.publishUrl} target="_blank" rel="noreferrer">{platform === "xiaohongshu" ? "人工打开发布页" : `打开${platformCopy.label}工作页`}</a>
      </section>

      <section className="distribution-source-section">
        <div className="distribution-section-head">
          <div><span>01</span><h2>选择待发行成片</h2><p>展示全部剧集的最新可发行字幕成片；同一集的历史渲染不会重复占位。</p></div>
        </div>
        <div className="distribution-candidate-toolbar">
          <input value={candidateQuery} onChange={(event) => setCandidateQuery(event.target.value)} placeholder="搜索集数、标题或文件名" />
          <select value={candidateFilter} onChange={(event) => setCandidateFilter(event.target.value as typeof candidateFilter)}>
            <option value="all">全部候选</option>
            <option value="ready">可创建任务</option>
            <option value="missing-cover">{platform === "bilibili" ? "缺少 4:3 / 16:9 封面" : "缺少 3:4 封面"}</option>
            <option value="tasked">已有发行任务</option>
          </select>
          <span>显示 {visibleCandidates.length} / {candidates.length} 集</span>
        </div>
        <div className="distribution-candidate-rail">
          {candidates.length === 0 && <div className="empty">当前项目还没有可发行的总装成片。</div>}
          {candidates.length > 0 && visibleCandidates.length === 0 && <div className="empty">没有符合当前筛选条件的成片。</div>}
          {visibleCandidates.map((item) => (
            <article className={`distribution-candidate ${item.taskId ? "is-linked" : ""}`} key={item.renderId}>
              <div className="candidate-poster">
                {candidateCoversReady(item)
                  ? platform === "bilibili"
                    ? <div className="candidate-poster-pair">
                        <img src={mediaUrl(`/api/distribution/renders/${item.renderId}/cover?platform=bilibili`)} alt={`${item.episodeCode} B站 4:3 封面`} />
                        <img src={mediaUrl(`/api/distribution/renders/${item.renderId}/cover?platform=bilibili&kind=16x9`)} alt={`${item.episodeCode} B站 16:9 封面`} />
                      </div>
                    : <img src={mediaUrl(`/api/distribution/renders/${item.renderId}/cover?platform=${platform}`)} alt={`${item.episodeCode} ${platformCopy.label}封面`} />
                  : <video src={mediaUrl(`/api/assembly-subtitles/${item.subtitleTrackId}/file?kind=video`)} muted preload="metadata" />}
                <span>{candidateCoversReady(item) ? platform === "bilibili" ? "B站双封面" : `${platformCopy.label} 3:4` : platform === "bilibili" ? "缺少双封面" : "缺少 3:4 封面"}</span>
              </div>
              <div className="candidate-body">
                <small>{item.episodeCode} · 内嵌字幕版</small>
                <strong>{item.episodeTitle}</strong>
                <p>{item.fileName}</p>
                <p>{candidateCoversReady(item)
                  ? platform === "bilibili"
                    ? `4:3 · ${item.cover?.fileName}；16:9 · ${item.coverLandscape?.fileName}`
                    : `封面 · ${item.cover?.fileName} · ${item.cover?.width}×${item.cover?.height}`
                  : platform === "bilibili" ? "必须同时匹配 4:3 与 16:9 正式封面" : "封面未匹配或比例不是 3:4"}</p>
              </div>
              {item.taskId ? (
                <button className="secondary" onClick={() => {
                  const task = platformTasks.find((entry) => entry.id === item.taskId); if (task) selectTask(task);
                }}>查看发行任务</button>
              ) : (
                <button className="primary" disabled={busy === item.renderId || !item.fileExists || !candidateCoversReady(item)}
                  onClick={() => void createTask(item)}>{busy === item.renderId ? "创建中…" : `创建${platformCopy.label}任务`}</button>
              )}
            </article>
          ))}
        </div>
      </section>

      <section className="distribution-workspace">
        <div className="distribution-queue">
          <div className="distribution-tabs" role="tablist">
            <button className={tab === "queue" ? "active" : ""} onClick={() => setTab("queue")}>发行队列 <span>{counts.active}</span></button>
            <button className={tab === "published" ? "active" : ""} onClick={() => setTab("published")}>已发布 <span>{counts.published}</span></button>
          </div>
          <div className="distribution-task-list">
            {visibleTasks.length === 0 && <div className="empty">此处暂无任务。</div>}
            {visibleTasks.map((task) => {
              const status = STATUS_COPY[task.status];
              return (
                <button className={`distribution-task-row ${task.id === selectedId ? "active" : ""}`} key={task.id} onClick={() => selectTask(task)}>
                  <span className={`task-state-dot ${status.tone}`} />
                  <span className="task-row-copy"><strong>{task.pinned ? "📌 " : ""}{task.episodeCode} · {task.episodeTitle}</strong><small>{task.id} · {task.media.fileName}</small></span>
                  <span className={`task-status-pill ${status.tone}`}>{status.label}</span>
                  <time>{localDateTime(task.updatedAt)}</time>
                </button>
              );
            })}
          </div>
        </div>

        <aside className="distribution-editor" onChangeCapture={() => fence.changed("draft")}>
          {!selected || !draft ? <div className="empty">选择左侧任务查看发布参数。</div> : (
            <>
              <header className="distribution-editor-head">
                <div><small>{PLATFORM_COPY[selected.platform].label}任务 · {selected.id}</small><h2>{selected.episodeCode} {selected.episodeTitle}</h2></div>
                <span className={`task-status-pill ${STATUS_COPY[selected.status].tone}`}>{STATUS_COPY[selected.status].label}</span>
              </header>
              <div className="distribution-media-line">
                <div><strong>{selected.media.fileName}</strong><small>{selected.media.exists ? "内嵌字幕版 · 本机文件已核对" : "内嵌字幕版文件缺失"}</small></div>
                {selected.subtitleTrackId
                  ? <a href={mediaUrl(`/api/assembly-subtitles/${selected.subtitleTrackId}/file?kind=video`)} target="_blank" rel="noreferrer">预览字幕成片</a>
                  : <span className="danger-text">字幕版不可预览</span>}
              </div>
              <div className="distribution-media-line distribution-cover-line">
                <div>
                  <strong>{selected.cover?.fileName ?? "未匹配封面"}</strong>
                  <small>{selected.cover?.valid ? `${PLATFORM_COPY[selected.platform].label} ${selected.platform === "bilibili" ? "4:3" : "3:4"} · ${selected.cover.width}×${selected.cover.height} · 本机文件已核对` : `${PLATFORM_COPY[selected.platform].label}发布必须提供 ${selected.platform === "bilibili" ? "4:3" : "3:4"} 封面`}</small>
                </div>
                {selected.cover?.valid
                  ? <a href={mediaUrl(`/api/distribution/tasks/${selected.id}/cover`)} target="_blank" rel="noreferrer">预览封面</a>
                  : <span className="danger-text">封面不可用</span>}
              </div>
              {selected.platform === "bilibili" && <div className="distribution-media-line distribution-cover-line">
                <div>
                  <strong>{selected.coverLandscape?.fileName ?? "未匹配 16:9 封面"}</strong>
                  <small>{selected.coverLandscape?.valid ? `哔哩哔哩 16:9 · ${selected.coverLandscape.width}×${selected.coverLandscape.height} · 本机文件已核对` : "哔哩哔哩发布必须再提供一张 16:9 封面"}</small>
                </div>
                {selected.coverLandscape?.valid
                  ? <a href={mediaUrl(`/api/distribution/tasks/${selected.id}/cover?kind=16x9`)} target="_blank" rel="noreferrer">预览 16:9 封面</a>
                  : <span className="danger-text">横版封面不可用</span>}
              </div>}
              {selected.platform === "xiaohongshu" && <section className="distribution-assist-card">
                <div className="distribution-assist-head">
                  <div><strong>人工发布参考材料</strong><span>系统只展示和复制本地材料，不会打开、填写或读取小红书网站。</span></div>
                  <span className="manual-only-badge">MANUAL ONLY</span>
                </div>
                <div className="distribution-assist-item">
                  <span>成片位置</span><code>{selected.media.outputPath ?? "文件不存在"}</code>
                  <button type="button" className="secondary" disabled={!selected.media.outputPath} onClick={() => void copyText(`video:${selected.id}`, selected.media.outputPath)}>{copied === `video:${selected.id}` ? "已复制" : "复制路径"}</button>
                </div>
                <div className="distribution-assist-item">
                  <span>封面位置</span><code>{selected.coverPath ?? "文件不存在"}</code>
                  <button type="button" className="secondary" disabled={!selected.coverPath} onClick={() => void copyText(`cover:${selected.id}`, selected.coverPath)}>{copied === `cover:${selected.id}` ? "已复制" : "复制路径"}</button>
                </div>
                <div className="distribution-assist-item distribution-assist-copy">
                  <span>标题</span><code>{draft.title}</code>
                  <button type="button" className="secondary" onClick={() => void copyText(`title:${selected.id}`, draft.title)}>{copied === `title:${selected.id}` ? "已复制" : "复制标题"}</button>
                </div>
                <div className="distribution-assist-item distribution-assist-copy">
                  <span>正文与话题</span><code className="is-multiline">{`${draft.description}\n\n${draft.hashtags.map((tag) => `#${tag.replace(/^#/, "")}`).join(" ")}`}</code>
                  <button type="button" className="secondary" onClick={() => void copyText(`body:${selected.id}`, `${draft.description}\n\n${draft.hashtags.map((tag) => `#${tag.replace(/^#/, "")}`).join(" ")}`)}>{copied === `body:${selected.id}` ? "已复制" : "复制正文"}</button>
                </div>
              </section>}
              {selected.error && <div className="error"><strong>{selected.error.code}</strong><br />{selected.error.message}</div>}
              {selected.platform !== "xiaohongshu" && typeof selected.browser.remoteStatus === "string" && <div className="distribution-safety-note">
                <strong>平台回执 · {selected.browser.remoteStatus}</strong>
                <span>{typeof selected.browser.scheduledText === "string" ? `${PLATFORM_COPY[selected.platform].label}定时：${selected.browser.scheduledText}` : `已从${PLATFORM_COPY[selected.platform].label}作品管理页核对`}</span>
              </div>}
              <label>{selected.platform === "bilibili" ? "标题" : "作品标题"}<input value={draft.title} disabled={!['draft','failed','awaiting_confirmation','awaiting_manual_publish','rejected','needs_revision'].includes(selected.status)} onChange={(event) => setDraft({ ...draft, title: event.target.value })} /></label>
              <label>{selected.platform === "bilibili" ? "当前集识别描述（任务与回执核对）" : "作品描述"}<textarea rows={selected.platform === "bilibili" ? 2 : 4} value={draft.description} disabled={!['draft','failed','awaiting_confirmation','awaiting_manual_publish','rejected','needs_revision'].includes(selected.status)} onChange={(event) => setDraft({ ...draft, description: event.target.value })} /></label>
              <label>{selected.platform === "bilibili" ? "普通标签（不含活动）" : "话题标签"}<input value={draft.hashtags.join(" ")} disabled={!['draft','failed','awaiting_confirmation','awaiting_manual_publish','rejected','needs_revision'].includes(selected.status)} onChange={(event) => setDraft({ ...draft, hashtags: event.target.value.split(/[\s#]+/).filter(Boolean) })} /></label>
              {selected.platform === "bilibili" && <>
                <label>B站简介<textarea rows={6} value={draft.platformOptions.synopsis ?? ""} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, synopsis: event.target.value } })} /></label>
                <label>粉丝动态<textarea rows={3} value={draft.platformOptions.fanDynamicText ?? ""} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, fanDynamicText: event.target.value } })} /></label>
              </>}
              <div className="distribution-form-grid">
                <label>加入合集<input value={draft.collectionName} onChange={(event) => setDraft({ ...draft, collectionName: event.target.value })} />{selected.platform === "bilibili" && <small>账号具备合集权限时自动选择；当前页面无入口则记录为“不支持”，不阻塞投稿。</small>}</label>
                {selected.platform === "douyin" && <label>合集策略<select value={draft.platformOptions.collectionPolicy ?? "required"} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, collectionPolicy: event.target.value as "required" | "omit" } })}>
                  <option value="required">必须加入正确集数；不可选就停止</option>
                  <option value="omit">明确不加入合集；发布后人工补入</option>
                </select><small>默认严格模式。只有明确选择“不加入合集”时，自动化才会跳过合集，不会静默选错集数。</small></label>}
                <label>{selected.platform === "bilibili" ? "创作声明" : "平台声明"}<input readOnly value={selected.platform === "douyin" ? "内容由 AI 生成（抖音自主声明为单选）" : selected.platform === "bilibili" ? (draft.platformOptions.creationStatement ?? "含AI生成内容") : selected.authorDeclaration} /></label>
                {selected.platform === "bilibili" && <>
                  <label>分区<input value={draft.platformOptions.partitionPrimary ?? "影视"} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, partitionPrimary: event.target.value } })} /></label>
                  <label className="distribution-required-check"><input type="checkbox" checked={Boolean(draft.platformOptions.activityName ?? draft.platformOptions.participatingTopic)} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, activityName: event.target.checked ? "影视未来星企划" : "", participatingTopic: undefined } })} />参与活动：影视未来星企划</label>
                </>}
                <label>{selected.platform === "bilibili" ? "可见范围" : "查看权限"}<select value={draft.visibility} onChange={(event) => setDraft({ ...draft, visibility: event.target.value as EditorDraft['visibility'] })}><option value="public">{selected.platform === "bilibili" ? "公开可见" : "所有人可见"}</option>{selected.platform !== "bilibili" && <option value="friends">好友可见</option>}<option value="private">仅自己可见</option></select></label>
                <label>发布时间<select value={draft.publishMode} onChange={(event) => {
                  const publishMode = event.target.value as EditorDraft['publishMode'];
                  setDraft({ ...draft, publishMode, scheduledAt: publishMode === "scheduled" ? (draft.scheduledAt ?? schedulePreset(1, 20)) : null });
                }}><option value="immediate">立即发布</option><option value="scheduled">定时发布</option></select></label>
                {draft.publishMode === "scheduled" && <ScheduledDateTimePicker value={draft.scheduledAt} disabled={!['draft','failed','awaiting_confirmation','awaiting_manual_publish','rejected','needs_revision'].includes(selected.status)} onChange={(scheduledAt) => {
                  // Preset buttons do not emit a form change event.
                  fence.changed("draft"); setDraft({ ...draft, scheduledAt });
                }} />}
              </div>
              {selected.platform === "bilibili" ? <><div className="distribution-safety-note"><strong>B站定时规则</strong><span>可选择距当前最早 5 分钟、最晚 15 天的时间；花火、预约、互动视频稿件可能无法修改或取消定时。</span></div><fieldset className="distribution-checks"><legend>B站投稿设置</legend>
                <label className="distribution-required-check"><input type="checkbox" checked={draft.platformOptions.coverIndependent !== false} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, coverIndependent: event.target.checked } })} />去除等比例关系（双封面独立上传）</label>
                <label><input type="checkbox" checked={Boolean(draft.platformOptions.commercialPromotion)} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, commercialPromotion: event.target.checked } })} />商业推广</label>
                <label><input type="checkbox" checked={Boolean(draft.platformOptions.addWatermark)} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, addWatermark: event.target.checked } })} />添加水印</label>
                <label><input type="checkbox" checked={Boolean(draft.platformOptions.cardEnabled)} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, cardEnabled: event.target.checked } })} />个性化卡片</label>
                <label><input type="checkbox" checked={Boolean(draft.platformOptions.chaptersEnabled)} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, chaptersEnabled: event.target.checked } })} />章节管理</label>
                <label><input type="checkbox" checked={Boolean(draft.platformOptions.externalSubtitles)} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, externalSubtitles: event.target.checked } })} />上传外挂字幕（当前使用内嵌字幕，默认关闭）</label>
                <label><input type="checkbox" checked={Boolean(draft.platformOptions.dolbyAudio)} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, dolbyAudio: event.target.checked } })} />杜比音效</label>
                <label><input type="checkbox" checked={Boolean(draft.platformOptions.hiResAudio)} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, hiResAudio: event.target.checked } })} />Hi-Res 无损音质</label>
                <label><input type="checkbox" checked={Boolean(draft.platformOptions.panorama)} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, panorama: event.target.checked } })} />启用全景</label>
                <label><input type="checkbox" checked={Boolean(draft.platformOptions.hideFromProfile)} onChange={(event) => setDraft({ ...draft, platformOptions: { ...draft.platformOptions, hideFromProfile: event.target.checked } })} />在个人空间投稿中隐藏</label>
              </fieldset></> : <fieldset className="distribution-checks"><legend>互动设置</legend>
                <label><input type="checkbox" checked={draft.interaction.allowDuet} onChange={(event) => setDraft({ ...draft, interaction: { ...draft.interaction, allowDuet: event.target.checked } })} />允许同框</label>
                <label><input type="checkbox" checked={draft.interaction.allowDownload} onChange={(event) => setDraft({ ...draft, interaction: { ...draft.interaction, allowDownload: event.target.checked } })} />允许下载</label>
                <label><input type="checkbox" checked={draft.interaction.showInLocal} onChange={(event) => setDraft({ ...draft, interaction: { ...draft.interaction, showInLocal: event.target.checked } })} />展示在同城页</label>
              </fieldset>}
              {selected.platform !== "xiaohongshu" && selected.browser.visibleAudit && typeof selected.browser.visibleAudit === "object" && <div className="distribution-safety-note"><strong>网页表单审计</strong><span>{Object.entries(selected.browser.visibleAudit as Record<string, unknown>).map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join("、") : String(value)}`).join(" · ")}</span></div>}
              {selected.platform === "xiaohongshu" ? <>
                <div className="distribution-safety-note"><strong>人工辅助边界</strong><span>Starforge 不会启动小红书浏览器、不填写或提交发布页，也不会在发布后访问作品管理页判断结果。任务结果只采用下方人工反馈。</span></div>
                {selected.status === "awaiting_manual_publish" && <section className="distribution-manual-feedback">
                  <div><strong>发布后人工反馈</strong><span>完成手机或网页端人工发布后，在这里记录结果。作品链接可选，备注用于留存实际审核反馈。</span></div>
                  <label>作品链接（可选）<input value={manualPostUrl} onChange={(event) => setManualPostUrl(event.target.value)} placeholder="https://www.xiaohongshu.com/explore/…" /></label>
                  <label>人工备注（可选）<textarea rows={3} value={manualFeedback} onChange={(event) => setManualFeedback(event.target.value)} placeholder="例如：人工发布成功；平台提示需修改标题；审核未通过原因……" /></label>
                  <div className="distribution-manual-actions">
                    <button className="primary" disabled={Boolean(busy)} onClick={() => void run(`manual-published:${selected.id}`, () => api.distributionTaskAction(selected.id, "manual-published", { platformPostUrl: manualPostUrl, feedback: manualFeedback }))}>{busy === `manual-published:${selected.id}` ? "记录中…" : "人工确认已发布"}</button>
                    <button className="secondary danger-text" disabled={Boolean(busy)} onClick={() => void run(`manual-rejected:${selected.id}`, () => api.distributionTaskAction(selected.id, "manual-rejected", { feedback: manualFeedback }))}>{busy === `manual-rejected:${selected.id}` ? "记录中…" : "人工反馈：平台未通过"}</button>
                    <button className="secondary" disabled={Boolean(busy)} onClick={() => void run(`manual-revision:${selected.id}`, () => api.distributionTaskAction(selected.id, "manual-needs-revision", { feedback: manualFeedback }))}>{busy === `manual-revision:${selected.id}` ? "记录中…" : "人工反馈：需要修改"}</button>
                  </div>
                </section>}
                {selected.browser.manualFeedback && typeof selected.browser.manualFeedback === "object" && <div className="distribution-manual-record"><strong>最近人工反馈</strong><span>{String((selected.browser.manualFeedback as Record<string, unknown>).feedback ?? "已记录")}</span><small>{localDateTime(String((selected.browser.manualFeedback as Record<string, unknown>).confirmedAt ?? ""))} · 未使用平台自动核对</small></div>}
              </> : <div className="distribution-safety-note"><strong>发布保护</strong><span>所有字段与封面审计通过后将自动提交；若已经在平台人工处理，请走平台核对，系统不会再次提交。</span></div>}
              <div className="distribution-editor-actions">
                {['draft','failed','awaiting_confirmation','awaiting_manual_publish','rejected','needs_revision'].includes(selected.status) && <button className="secondary" disabled={Boolean(busy)} onClick={() => void run(`save:${selected.id}`, () => api.updateDistributionTask(selected.id, draft))}>{busy === `save:${selected.id}` ? "保存中…" : selected.platform === "xiaohongshu" ? "保存参考材料" : "保存参数"}</button>}
                {['draft','failed','awaiting_confirmation','awaiting_manual_publish','rejected','needs_revision'].includes(selected.status) && <button className="primary" disabled={Boolean(busy) || !selected.media.exists || (selected.platform === "bilibili" && draft.platformOptions.coverIndependent === false)} onClick={() => {
                  const submitPlan = selected.platform === "xiaohongshu"
                    ? "保存小红书参考材料"
                    : `以【${draft.publishMode === "scheduled" ? `定时发布 ${draft.scheduledAt ? localDateTime(draft.scheduledAt) : "未设置时间"}` : "立即发布"}】提交到${platformCopy.label}`;
                  if (!window.confirm(`${submitPlan}。确认继续？`)) return;
                  void run(`prepare:${selected.id}`, async current => {
                    await api.updateDistributionTask(selected.id, draft);
                    if (!current()) return false;
                    await api.distributionTaskAction(selected.id, selected.platform === "xiaohongshu" ? "prepare-assisted" : "queue-prepare");
                  });
                }}>{prepareButtonText(platform, selected.status, busy === `prepare:${selected.id}`)}</button>}
                {selected.platform !== "xiaohongshu" && ['awaiting_confirmation','failed','platform_reviewing','platform_scheduled','rejected','needs_revision'].includes(selected.status) && <button className="secondary" disabled={Boolean(busy)} onClick={() => void run(`reconcile:${selected.id}`, () => api.distributionTaskAction(selected.id, "reconcile-manual"))}>
                  {busy === `reconcile:${selected.id}` ? "提交核对中…" : ['platform_reviewing','platform_scheduled'].includes(selected.status) ? "立即核对平台状态" : "已在平台处理，核对状态"}
                </button>}
                {selected.platform === 'douyin' && (selected.status === 'published' || (['failed','platform_scheduled'].includes(selected.status) && Boolean(selected.browser.submitClickedAt))) && <button className="secondary danger-text" disabled={Boolean(busy)} onClick={() => {
                  if (!window.confirm('仅当你已在抖音平台删除原作品时使用。任务会回到「草稿」并保留原任务编号与历史回执；请先确认发布时间，再点「准备并发布」，系统会重新上传字幕成片与本集正式封面。确认继续？')) return;
                  void run(`remote-deleted:${selected.id}`, () => api.distributionTaskAction(selected.id, "reset-remote-deleted", { reason: '用户在发行中心确认抖音平台原作品已删除' }));
                }}>{busy === `remote-deleted:${selected.id}` ? "重置中…" : "平台作品已删除，重置为草稿重发"}</button>}
                {canCancelTask(selected.status) && <button className="ghost danger-text" disabled={Boolean(busy)} onClick={() => {
                  if (!window.confirm(cancelTaskWarning(selected))) return;
                  void run(`cancel:${selected.id}`, () => api.distributionTaskAction(selected.id, "cancel", { reason: "用户在发行中心取消任务" }));
                }}>{busy === `cancel:${selected.id}` ? "取消中…" : "取消任务"}</button>}
                {selected.status === 'queued_prepare' && <button className="secondary" disabled={Boolean(busy)} onClick={() => void run(`pin:${selected.id}`, () => api.distributionTaskAction(selected.id, selected.pinned ? "unpin" : "pin"))}>{selected.pinned ? "取消置顶" : "置顶任务"}</button>}
              </div>
            </>
          )}
        </aside>
      </section>
    </div>
  );
}
