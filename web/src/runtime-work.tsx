import { useEffect, useState } from "react";

type Invocation = { id: string; status: string; attempt: number; profile: { label: string };
  scope: { taskRole?: string; targetId?: string; targetType?: string }; createdAt: number; startedAt: number | null;
  heartbeatAt: number | null; retryAuthorizedAt?: number | null; supersededBy?: string | null; error?: { message: string } };
type Recovery = { key: string; code: string; message: string; status: string; action: string;
  episodeId: string; dramaTitle: string; episodeCode: string; nextCheckAt?: string;
  attempts: { technical: number; content: number; paid: number } };
const labels: Record<string, string> = { queued: "等待账号名额", running: "执行中", interrupted: "等待原工作恢复",
  failed: "调用失败", cancelled: "已取消", succeeded: "已完成", waiting_provider: "等待服务恢复",
  waiting_dependency: "等待依赖", retry_at: "退避后重试", repairing: "修复输入", needs_decision: "需要判断" };

type ExecutionMetrics = {
  observedAt: string; unattendedCompletionRate: number | null;
  completion: { eligible: number; unattended: number; assisted: number; notDelivered: number };
  interventions: Array<{ action: string; outcome: string; count: number }>;
  mediaProcessTime?: { processes: number; boundedProcesses: number; unmeasuredWorks: number;
    resourceWaitMs: number; startupMs: number; executionMs: number };
};

/** Historical aggregation is an explicit read, never part of the five-second
 * task poll. Closing or switching projects aborts the previous request. */
function ExecutionMetricsPanel({ dramaId }: { dramaId?: string }) {
  const [open, setOpen] = useState(false), [refresh, setRefresh] = useState(0);
  const [snapshot, setSnapshot] = useState<{ scope?: string; value: ExecutionMetrics }>();
  const [loading, setLoading] = useState(false), [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true); setError(""); setSnapshot(undefined);
    void (async () => {
      try {
        const response = await fetch(`/api/runtime/automation/metrics${dramaId ? `?dramaId=${encodeURIComponent(dramaId)}` : ""}`,
          { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]) });
        if (!response.ok) throw new Error("统计读取失败，请手动刷新；不会影响后台任务");
        const value: ExecutionMetrics = await response.json();
        if (!controller.signal.aborted) setSnapshot({ scope: dramaId, value });
      } catch (e) { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e)); }
      finally { if (!controller.signal.aborted) setLoading(false); }
    })();
    return () => controller.abort();
  }, [open, refresh, dramaId]);
  const metrics = snapshot?.scope === dramaId ? snapshot?.value : undefined;
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>自动化完成统计 · 按需读取</summary>
    {open && <>
      <button type="button" disabled={loading} onClick={() => setRefresh(value => value + 1)}>{loading ? "读取中…" : "刷新统计"}</button>
      {error && <p role="status">{error}</p>}
      {metrics && <>
        <p>无人介入完成率：{metrics.unattendedCompletionRate === null ? "暂无完整样本" : `${(metrics.unattendedCompletionRate * 100).toFixed(1)}%`}
          {` · 无人介入交付 ${metrics.completion.unattended} / 已结束完整运行 ${metrics.completion.eligible}`}</p>
        <p>介入后交付 {metrics.completion.assisted} · 尚未交付的结束运行 {metrics.completion.notDelivered}</p>
        {metrics.mediaProcessTime && <>
          <p>本地媒体进程：{metrics.mediaProcessTime.processes} 次 · 整机资源排队 {(metrics.mediaProcessTime.resourceWaitMs / 1000).toFixed(1)} 秒
            {` · 启动准备 ${(metrics.mediaProcessTime.startupMs / 1000).toFixed(1)} 秒 · 实际进程执行 ${(metrics.mediaProcessTime.executionMs / 1000).toFixed(1)} 秒`}</p>
          <small>仅统计本范围自动化归属的进程回执；并发进程时间累计，不是整集耗时或 CPU 时间。
            {` ${metrics.mediaProcessTime.boundedProcesses} 次为中断/心跳过期后的已观察下界；${metrics.mediaProcessTime.unmeasuredWorks} 项没有进程测量证据，不补算历史耗时。`}</small>
        </>}
        <small>仅统计新口径完整记录的一站到底运行；失败、取消计入分母。旧记录、分段模式、单独总装和进行中运行不混算。
          首次启动不算介入；中途改稿、换素材、特批、改配置、暂停或续跑等 API 处理尝试计入，拒绝和未结案也保留。
          不覆盖直接改库等未接入记录的操作。</small>
        <ul>{metrics.interventions.map(item => <li key={`${item.action}:${item.outcome}`}>
          {item.action} · {{ accepted: "请求已接受", rejected: "请求被拒绝", pending: "回执未结案" }[item.outcome] ?? item.outcome}：{item.count}
        </li>)}</ul>
        <small>介入明细包含当前范围内全部已记录运行；共享操作按受影响运行分别记录，不等于点击次数。快照时间：{new Date(metrics.observedAt).toLocaleString("zh-CN")}</small>
      </>}
    </>}
  </details>;
}

export function RuntimeWorkPanel({ dramaId }: { dramaId?: string }) {
  const [calls, setCalls] = useState<Invocation[]>([]), [issues, setIssues] = useState<Recovery[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); let timer = 0;
    setCalls([]); setIssues([]);
    const poll = async () => {
      try {
        const suffix = dramaId ? `&dramaId=${encodeURIComponent(dramaId)}` : "";
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
        const [a, b] = await Promise.all([
          fetch(`/api/runtime/text-invocations?limit=30${suffix}`, { signal }),
          fetch(`/api/runtime/automation?view=summary${suffix}`, { signal }),
        ]);
        if (!a.ok || !b.ok) throw new Error("后台运行详情暂不可用，现有任务仍由服务调度");
        const [invocations, runtime] = await Promise.all([a.json(), b.json()]);
        if (!controller.signal.aborted) { setCalls(invocations.invocations); setIssues(runtime.issues); setError(""); }
      } catch (e) { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e)); }
      finally { if (!controller.signal.aborted) timer = window.setTimeout(poll, document.hidden ? 15000 : 5000); }
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [dramaId, epoch]);
  const cancel = async (id: string) => {
    setBusy(id);
    try {
      const response = await fetch(`/api/runtime/text-invocations/${encodeURIComponent(id)}/cancel`, { method: "POST" });
      if (!response.ok) throw new Error("取消未成功，请稍后再试");
      setEpoch(value => value + 1);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };
  const authorizeRetry = async (id: string) => {
    setBusy(id);
    try {
      const response = await fetch(`/api/runtime/text-invocations/${encodeURIComponent(id)}/retry`, { method: "POST" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message ?? "重试授权未成功");
      setNotice(result.note); setEpoch(value => value + 1);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };
  const active = calls.filter(call => ["queued", "running", "interrupted"].includes(call.status));
  return <section className="pipeline-lane-board" aria-label="审核与自动恢复">
    <div className="pipeline-lane-board-head"><strong>审核与自动恢复</strong>
      <span>{active.length} 个文本/审核调用 · {issues.length} 项待恢复问题（包含独立于生成队列的工作）</span></div>
    {error && <p role="status">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <ExecutionMetricsPanel dramaId={dramaId} />
    {issues.map(issue => <div className="pipeline-lane-card" key={`${issue.episodeId}:${issue.key}`}>
      <a href={`#/episode/${issue.episodeId}`}>{issue.dramaTitle} · {issue.episodeCode}</a>
      <strong>{labels[issue.status] ?? issue.status}</strong><p>{issue.message}</p>
      <small>技术恢复 {issue.attempts.technical} · 内容修复 {issue.attempts.content}
        {issue.nextCheckAt && ` · 下次检查 ${new Date(issue.nextCheckAt).toLocaleTimeString("zh-CN")}`}</small>
    </div>)}
    <details open={active.length > 0}><summary>调用记录 · 最近 {calls.length} 项</summary>
      {calls.length === 0 && <p>暂无独立审核调用记录</p>}
      {calls.map(call => <div className="pipeline-lane-card" key={call.id}>
        <span>{call.scope.taskRole ?? "文本/审核"} · {call.profile.label}</span>
        <strong>{labels[call.status] ?? call.status}</strong>
        <small>{call.scope.targetId ?? "未关联对象"} · 尝试 {call.attempt}
          {call.startedAt && ` · 排队 ${Math.round((call.startedAt - call.createdAt) / 1000)} 秒`}
          {call.heartbeatAt && ` · 最近心跳 ${new Date(call.heartbeatAt).toLocaleTimeString("zh-CN")}`}</small>
        {call.error && <p>{call.error.message}</p>}
        {["queued", "running", "interrupted"].includes(call.status) && <button type="button" disabled={busy === call.id}
          onClick={() => void cancel(call.id)}>取消本次调用</button>}
        {call.status === "cancelled" && !call.supersededBy && <button type="button"
          disabled={busy === call.id || Boolean(call.retryAuthorizedAt)} onClick={() => void authorizeRetry(call.id)}>
          {call.retryAuthorizedAt ? "已允许重试，请从原检查点继续" : "允许原业务重试"}</button>}
      </div>)}
    </details>
  </section>;
}
