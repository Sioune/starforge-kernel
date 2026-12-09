/**
 * 管理后台：总管理员看账号数量、每个账号的制作量和系统状态。
 * 数据来自 /api/admin/overview（只含计数，不含内容正文）。
 */
import { useCallback, useEffect, useState } from "react";
import { requestAuthHeaders } from "./api.ts";
import { useCurrentUser, isAdmin } from "./current-user.ts";

type Counts = {
  dramas: number;
  episodes: number;
  episodesWithAssembly: number;
  shots: number;
  assemblies: number;
  assets: number;
  mediaBytes: number;
  jobsSucceeded: number;
  jobsFailed: number;
  jobsCancelled: number;
  jobsRunning: number;
  jobsQueued: number;
};

type Overview = {
  ok: true;
  generatedAt: string;
  accounts: {
    total: number;
    admins: number;
    members: number;
    newLast7Days: number;
    newLast30Days: number;
    onlineNow: number;
    users: Array<{
      id: string;
      email: string;
      displayName: string;
      role: string;
      createdAt: string;
      lastSeenAt: string | null;
      sessions: number;
      counts: Counts;
    }>;
  };
  totals: Counts;
  invites: { total: number; unused: number; used: number; expired: number };
  system: {
    uptimeSeconds: number;
    nodeVersion: string;
    workspaces: number;
    requireAuth: boolean;
    backgroundAutomation: boolean;
    distributionAutomation: boolean;
    jimengTakeover: boolean;
  };
};

const number = (value: number | undefined) => Number(value ?? 0).toLocaleString("zh-CN");

function bytes(value: number | undefined): string {
  const size = Number(value ?? 0);
  if (!size) return "0 MB";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0;
  let current = size;
  while (current >= 1024 && index < units.length - 1) { current /= 1024; index += 1; }
  return `${current.toFixed(index >= 3 ? 1 : 0)} ${units[index]}`;
}

function time(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("zh-CN", { hour12: false });
}

function duration(seconds: number): string {
  if (!seconds) return "—";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days) return `${days} 天 ${hours} 小时`;
  if (hours) return `${hours} 小时 ${minutes} 分`;
  return `${Math.max(1, minutes)} 分钟`;
}

export function AdminView() {
  const { user, loading: userLoading } = useCurrentUser();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const response = await fetch("/api/admin/overview", { headers: requestAuthHeaders() });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.ok) {
        setError(body?.error?.message ?? `请求失败（HTTP ${response.status}）`);
        setData(null);
        return;
      }
      setData(body as Overview);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (userLoading) return <div className="admin-view"><div className="hint">正在确认账号权限…</div></div>;
  if (!isAdmin(user)) {
    return (
      <div className="admin-view">
        <div className="admin-empty">
          <strong>只有总管理员能打开管理后台</strong>
          <span>当前账号没有管理员权限；需要查看全局数据请联系管理员。</span>
        </div>
      </div>
    );
  }

  return (
    <div className="admin-view">
      <div className="admin-toolbar">
        <div>
          <span className="admin-kicker">系统管理</span>
          <h2>管理后台</h2>
          <small>账号数量、每个账号的制作量、任务与系统状态（只含计数，不含内容正文）</small>
        </div>
        <button type="button" className="ghost" onClick={() => void load()} disabled={loading}>
          {loading ? "刷新中…" : "刷新"}
        </button>
      </div>

      {error && <div className="admin-error">{error}</div>}
      {loading && !data && <div className="hint">加载中…</div>}

      {data && (
        <>
          <section className="admin-cards">
            <div className="admin-card"><span>账号总数</span><strong>{number(data.accounts.total)}</strong><small>管理员 {number(data.accounts.admins)} · 成员 {number(data.accounts.members)}</small></div>
            <div className="admin-card"><span>近 7 天新增</span><strong>{number(data.accounts.newLast7Days)}</strong><small>近 30 天 {number(data.accounts.newLast30Days)}</small></div>
            <div className="admin-card"><span>15 分钟内活跃</span><strong>{number(data.accounts.onlineNow)}</strong><small>按会话最近使用时间</small></div>
            <div className="admin-card"><span>漫剧</span><strong>{number(data.totals.dramas)}</strong><small>全部账号合计</small></div>
            <div className="admin-card"><span>剧集</span><strong>{number(data.totals.episodes)}</strong><small>已完成总装 {number(data.totals.episodesWithAssembly)} 集</small></div>
            <div className="admin-card"><span>分镜</span><strong>{number(data.totals.shots)}</strong><small>成片 {number(data.totals.assemblies)} 部</small></div>
            <div className="admin-card"><span>任务</span><strong>{number(data.totals.jobsSucceeded)}</strong><small>失败 {number(data.totals.jobsFailed)} · 进行中 {number(data.totals.jobsRunning)} · 排队 {number(data.totals.jobsQueued)}</small></div>
            <div className="admin-card"><span>媒体占用</span><strong>{bytes(data.totals.mediaBytes)}</strong><small>资产 {number(data.totals.assets)} 个</small></div>
            <div className="admin-card"><span>邀请码</span><strong>{number(data.invites.unused)}</strong><small>未使用 · 已用 {number(data.invites.used)} · 过期 {number(data.invites.expired)}</small></div>
          </section>

          <section className="admin-table-wrap">
            <div className="admin-table-head">
              <h3>账号与制作量</h3>
              <small>统计时间 {time(data.generatedAt)} · 共 {number(data.accounts.users.length)} 个账号</small>
            </div>
            <table className="admin-table">
              <thead>
                <tr>
                  <th>账号</th><th>角色</th><th>注册时间</th><th>最近活跃</th>
                  <th className="num">漫剧</th><th className="num">剧集</th><th className="num">分镜</th><th className="num">成片</th>
                  <th className="num">任务成功</th><th className="num">任务失败</th><th className="num">媒体</th>
                </tr>
              </thead>
              <tbody>
                {data.accounts.users.map(row => (
                  <tr key={row.id}>
                    <td>
                      <div className="admin-user-cell">
                        <strong>{row.displayName || row.email}</strong>
                        <small>{row.email}</small>
                      </div>
                    </td>
                    <td><span className={`admin-role ${row.role === "admin" ? "admin" : ""}`}>{row.role === "admin" ? "管理员" : "成员"}</span></td>
                    <td>{time(row.createdAt)}</td>
                    <td>{time(row.lastSeenAt)}</td>
                    <td className="num">{number(row.counts.dramas)}</td>
                    <td className="num">{number(row.counts.episodes)}</td>
                    <td className="num">{number(row.counts.shots)}</td>
                    <td className="num">{number(row.counts.assemblies)}</td>
                    <td className="num">{number(row.counts.jobsSucceeded)}</td>
                    <td className="num">{number(row.counts.jobsFailed)}</td>
                    <td className="num">{bytes(row.counts.mediaBytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="admin-system">
            <h3>系统状态</h3>
            <div className="admin-system-grid">
              <div><span>运行时长</span><strong>{duration(data.system.uptimeSeconds)}</strong></div>
              <div><span>工作区</span><strong>{number(data.system.workspaces)}</strong></div>
              <div><span>Node</span><strong>{data.system.nodeVersion}</strong></div>
              <div><span>强制登录</span><strong>{data.system.requireAuth ? "开" : "关"}</strong></div>
              <div><span>后台自动化</span><strong>{data.system.backgroundAutomation ? "开" : "关"}</strong></div>
              <div><span>发行自动化</span><strong>{data.system.distributionAutomation ? "开" : "关"}</strong></div>
              <div><span>即梦接管</span><strong>{data.system.jimengTakeover ? "开" : "关"}</strong></div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
