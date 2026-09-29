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
        const [a, b] = await Promise.all([
          fetch(`/api/runtime/text-invocations?limit=30${suffix}`, { signal: controller.signal }),
          fetch(`/api/runtime/automation?view=summary${suffix}`, { signal: controller.signal }),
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
