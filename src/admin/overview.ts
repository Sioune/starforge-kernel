/**
 * 管理后台总览：账号数量、每个账号的制作量、任务与媒体占用。
 *
 * 数据来源：
 * - 账号库 accounts.sqlite：用户、角色、会话（最近活跃）、邀请码；
 * - 每个账号自己的工作区库：漫剧 / 剧集 / 分镜 / 成片 / 资产 / 任务。
 *
 * 只返回计数，不回传任何内容正文；只有管理员能调用。
 */
import { accounts, activeWorkspaces } from "../auth/service.ts";
import { get, runInWorkspace } from "../db.ts";

export type WorkspaceCounts = {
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

const ZERO: WorkspaceCounts = {
  dramas: 0, episodes: 0, episodesWithAssembly: 0, shots: 0, assemblies: 0,
  assets: 0, mediaBytes: 0, jobsSucceeded: 0, jobsFailed: 0, jobsCancelled: 0, jobsRunning: 0, jobsQueued: 0,
};

function count(sql: string, ...params: unknown[]): number {
  try {
    return Number(get<{ n: number }>(sql, ...params)?.n ?? 0);
  } catch {
    // 新工作区尚未迁移到最新结构时，缺表按 0 计
    return 0;
  }
}

function countCurrentWorkspace(): WorkspaceCounts {
  const jobs = (status: string) => count("SELECT count(*) AS n FROM jobs WHERE status=?", status);
  return {
    dramas: count("SELECT count(*) AS n FROM dramas"),
    episodes: count("SELECT count(*) AS n FROM episodes"),
    episodesWithAssembly: count("SELECT count(DISTINCT episode_id) AS n FROM assemblies"),
    shots: count("SELECT count(*) AS n FROM shots"),
    assemblies: count("SELECT count(*) AS n FROM assemblies"),
    assets: count("SELECT count(*) AS n FROM assets"),
    mediaBytes: count("SELECT COALESCE(SUM(bytes), 0) AS n FROM assets"),
    jobsSucceeded: jobs("succeeded"),
    jobsFailed: jobs("failed"),
    jobsCancelled: jobs("cancelled"),
    jobsRunning: jobs("running"),
    jobsQueued: jobs("queued"),
  };
}

function addInto(target: WorkspaceCounts, value: WorkspaceCounts): void {
  for (const key of Object.keys(target) as (keyof WorkspaceCounts)[]) target[key] += value[key];
}

type AccountRow = {
  id: string;
  email: string;
  display_name: string;
  role: string;
  workspace: string;
  created_at: string;
};

export type AdminOverview = {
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
      counts: WorkspaceCounts;
    }>;
  };
  totals: WorkspaceCounts;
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

export function adminOverview(): AdminOverview {
  const database = accounts();
  const users = database.prepare("SELECT id, email, display_name, role, workspace, created_at FROM users ORDER BY created_at ASC").all() as AccountRow[];
  const sessions = database.prepare(
    "SELECT user_id, count(*) AS total, max(last_seen) AS last_seen FROM sessions GROUP BY user_id",
  ).all() as Array<{ user_id: string; total: number; last_seen: string | null }>;
  const sessionByUser = new Map(sessions.map(row => [row.user_id, row]));

  // 工作区状态按 key 去重：legacy 用户的 workspace 记为 ""，与默认工作区一致
  const workspaceStates = new Map(activeWorkspaces().map(state => [state.key, state]));
  const userCounts = new Map<string, WorkspaceCounts>();
  const workspaceCounts = new Map<string, WorkspaceCounts>();
  for (const user of users) {
    const key = user.workspace && user.workspace !== "legacy" ? user.workspace : "";
    const state = workspaceStates.get(key);
    if (!state) { userCounts.set(user.id, ZERO); continue; }
    let counts = workspaceCounts.get(key);
    if (!counts) {
      counts = runInWorkspace(state, countCurrentWorkspace);
      workspaceCounts.set(key, counts);
    }
    userCounts.set(user.id, counts);
  }

  const totals: WorkspaceCounts = { ...ZERO };
  for (const counts of workspaceCounts.values()) addInto(totals, counts);

  const now = Date.now();
  const within = (iso: string, days: number) => {
    const time = Date.parse(iso);
    return Number.isFinite(time) && now - time <= days * 86_400_000;
  };
  const onlineNow = sessions.filter(row => {
    const seen = Date.parse(String(row.last_seen ?? ""));
    return Number.isFinite(seen) && now - seen <= 15 * 60_000;
  }).length;

  const invites = database.prepare("SELECT role, used_by, expires_at FROM invites").all() as Array<{ role: string; used_by: string | null; expires_at: string | null }>;
  const inviteStats = {
    total: invites.length,
    unused: invites.filter(row => !row.used_by).length,
    used: invites.filter(row => Boolean(row.used_by)).length,
    expired: invites.filter(row => !row.used_by && Boolean(row.expires_at) && Date.parse(String(row.expires_at)) < now).length,
  };

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    accounts: {
      total: users.length,
      admins: users.filter(user => user.role === "admin").length,
      members: users.filter(user => user.role !== "admin").length,
      newLast7Days: users.filter(user => within(user.created_at, 7)).length,
      newLast30Days: users.filter(user => within(user.created_at, 30)).length,
      onlineNow,
      users: users.map(user => {
        const session = sessionByUser.get(user.id);
        return {
          id: user.id,
          email: user.email,
          displayName: user.display_name || "",
          role: user.role,
          createdAt: user.created_at,
          lastSeenAt: session?.last_seen ?? null,
          sessions: Number(session?.total ?? 0),
          counts: userCounts.get(user.id) ?? ZERO,
        };
      }),
    },
    totals,
    invites: inviteStats,
    system: {
      uptimeSeconds: Math.round(process.uptime()),
      nodeVersion: process.version,
      workspaces: workspaceStates.size,
      requireAuth: process.env.KERNEL_REQUIRE_AUTH === "1",
      backgroundAutomation: process.env.KERNEL_BACKGROUND_AUTOMATION_ENABLED !== "0",
      distributionAutomation: process.env.KERNEL_DISTRIBUTION_AUTOMATION_ENABLED !== "0",
      jimengTakeover: process.env.KERNEL_JIMENG_AUTO_TAKEOVER !== "0",
    },
  };
}
