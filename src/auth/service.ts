/**
 * 账号服务：账号库、会话解析、工作区选择。
 *
 * 分层：
 *  1. 传输层：公网访问由 KERNEL_PUBLIC_TOKEN 把关（见 security/public-access）。
 *  2. 用户层：会话令牌放在 x-starforge-session（或本机直连时的 Authorization）。
 *  3. 数据层：每个用户一个独立 SQLite 工作区，请求内通过 AsyncLocalStorage 切换。
 *
 * 认证开关 KERNEL_REQUIRE_AUTH=1 打开后，除白名单外所有接口都要求会话；
 * 关闭时保持旧行为（本机单用户直接可用），但注册/登录接口始终存在。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { DATA_DIR, openWorkspace, runInWorkspace, type WorkspaceState } from "../db.ts";
import {
  createSession, ensureBootstrapInvite, openAccountsDatabase, resolveSession,
  type AccountDatabase, type UserRecord,
} from "./accounts.ts";

export type AuthenticatedUser = UserRecord & { workspaceKey: string };

const userScope = new AsyncLocalStorage<AuthenticatedUser | null>();
let accountsDb: AccountDatabase | null = null;
let internalTokenValue = "";

export function accounts(): AccountDatabase {
  accountsDb ??= openAccountsDatabase(DATA_DIR);
  return accountsDb;
}

export function authRequired(): boolean {
  return process.env.KERNEL_REQUIRE_AUTH === "1";
}

/** 内部令牌：本机 spawn 的子进程调用 API 用；未配置时生成并落盘，子进程继承环境变量。 */
export function internalToken(): string {
  if (internalTokenValue) return internalTokenValue;
  const fromEnv = process.env.KERNEL_INTERNAL_TOKEN?.trim();
  if (fromEnv) { internalTokenValue = fromEnv; return fromEnv; }
  const file = join(DATA_DIR, "internal-token");
  try {
    if (existsSync(file)) {
      const stored = readFileSync(file, "utf8").trim();
      if (stored) { internalTokenValue = stored; process.env.KERNEL_INTERNAL_TOKEN = stored; return stored; }
    }
    const generated = randomBytes(24).toString("base64url");
    writeFileSync(file, generated, "utf8");
    internalTokenValue = generated;
    process.env.KERNEL_INTERNAL_TOKEN = generated;
    return generated;
  } catch {
    internalTokenValue = randomBytes(24).toString("base64url");
    process.env.KERNEL_INTERNAL_TOKEN = internalTokenValue;
    return internalTokenValue;
  }
}

export function currentUser(): AuthenticatedUser | null {
  return userScope.getStore() ?? null;
}

export function isAdmin(): boolean {
  return currentUser()?.role === "admin";
}

/** 每个用户一个工作区：workspace 为空/legacy → 旧版默认数据目录。 */
export function workspaceForUser(user: UserRecord): WorkspaceState {
  const key = user.workspace && user.workspace !== "legacy" ? user.workspace : "";
  if (!key) return openWorkspace("", DATA_DIR);
  return openWorkspace(key, join(DATA_DIR, "users", key));
}

export function runAsUser<T>(user: AuthenticatedUser, work: () => T): T {
  const workspace = workspaceForUser(user);
  return runInWorkspace(workspace, () => userScope.run(user, work));
}

export function runAsSystem<T>(work: () => T): T {
  return runInWorkspace(openWorkspace("", DATA_DIR), () => userScope.run(null, work));
}

export type RequestAuth =
  | { kind: "system" }
  | { kind: "local" }
  | { kind: "user"; user: AuthenticatedUser }
  | { kind: "anonymous" };

export const SESSION_COOKIE_NAME = "starforge_session";

/** 会话 cookie：<video>/<img> 这类浏览器原生请求带不了自定义头，只能靠 cookie。 */
export function sessionCookie(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`;
}

export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

function cookieValue(cookieHeader: string | null | undefined, name: string): string {
  for (const part of String(cookieHeader ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
  }
  return "";
}

export function sessionTokenFrom(headers: Record<string, string | null | undefined>): string {
  const explicit = String(headers["x-starforge-session"] ?? "").trim();
  if (explicit) return explicit;
  const fromCookie = cookieValue(headers.cookie, SESSION_COOKIE_NAME);
  if (fromCookie) return fromCookie;
  const bearer = String(headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
  // 公网传输令牌不能当会话令牌用
  if (bearer && bearer !== process.env.KERNEL_PUBLIC_TOKEN?.trim()) return bearer;
  return "";
}

/** 解析一个请求的身份；不修改状态。 */
export function resolveRequestAuth(headers: Record<string, string | null | undefined>, remoteAddress?: string | null): RequestAuth {
  const session = sessionTokenFrom(headers);
  if (session && session === internalToken()) return { kind: "system" };
  const user = session ? resolveSession(accounts(), session) : null;
  if (user) return { kind: "user", user: { ...user, workspaceKey: user.workspace || "" } };
  // 开启登录校验后，本机回环也不再自动受信：只有内部令牌能绕过。
  if (!authRequired()) {
    const origin = String(headers.origin ?? "").trim();
    const loopback = !remoteAddress || /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/u.test(remoteAddress);
    if (!origin && loopback) return { kind: "local" };
  }
  return { kind: "anonymous" };
}

/** 在对应身份的工作区里执行；anonymous 一律走系统工作区（调用方负责拒绝）。 */
export async function withRequestAuth<T>(auth: RequestAuth, work: () => Promise<T>): Promise<T> {
  if (auth.kind === "user") return runAsUser(auth.user, work);
  return runAsSystem(work);
}

/** 会话白名单：登录相关接口在匿名状态下也必须可达。 */
export function isAuthWhitelisted(path: string): boolean {
  const normalized = String(path ?? "").replace(/^\/api(?=\/|$)/u, "").replace(/\/+$/u, "");
  if (/^\/(?:health|local-token|auth\/(?:login|register|status|me|logout))$/u.test(normalized)) return true;
  // 即梦页面用任务自带随机令牌回调，浏览器里没有用户会话；处理器会校验任务令牌。
  return /^\/browser-automation\/jimeng\/tasks\/[^/]+\/result-callback$/u.test(normalized);
}

export function bootstrapAccounts(): void {
  const db = accounts();
  const invite = ensureBootstrapInvite(db);
  if (invite) console.log(`[账号] 还没有任何账号；首次注册请使用管理员邀请码：${invite}`);
  if (authRequired()) {
    internalToken();
    console.log("[账号] 已启用登录校验（KERNEL_REQUIRE_AUTH=1）");
  }
}

export function bootstrapInvite(): string | null {
  return ensureBootstrapInvite(accounts());
}

export { createSession };

/** 所有需要后台推进的工作区：默认工作区 + 每个账号（按 key 去重）。 */
export function activeWorkspaces(): WorkspaceState[] {
  const seen = new Map<string, WorkspaceState>();
  seen.set("", openWorkspace("", DATA_DIR));
  try {
    const rows = accounts().prepare("SELECT id, workspace FROM users").all() as Array<{ id: string; workspace: string }>;
    for (const row of rows) {
      const key = row.workspace && row.workspace !== "legacy" ? row.workspace : "";
      if (!key || seen.has(key)) continue;
      seen.set(key, openWorkspace(key, join(DATA_DIR, "users", key)));
    }
  } catch { /* 账号库暂不可用时只跑默认工作区 */ }
  return [...seen.values()];
}

/** 内部子进程用它声明自己属于哪个工作区；只接受系统生成的 key。 */
export function workspaceByKey(key: string | null | undefined): WorkspaceState {
  const clean = String(key ?? "").trim();
  if (!clean || clean === "legacy") return openWorkspace("", DATA_DIR);
  if (!/^usr_[a-z0-9]+$/u.test(clean)) throw Object.assign(new Error("工作区标识无效"), { code: "INVALID_WORKSPACE" });
  return openWorkspace(clean, join(DATA_DIR, "users", clean));
}
