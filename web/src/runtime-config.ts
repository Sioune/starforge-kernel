/**
 * 网页端运行配置。
 *
 * 生产部署有两种形态：
 *  1) 内核自己托管页面（默认）：config.json 不存在或 apiBase 为空 → 同源调用；
 *  2) 页面托管在外部（Cloudflare Pages / Vercel / 静态服务器），执行在本机内核：
 *     config.json 写 apiBase = 本机内核对外的隧道地址，页面用令牌调用。
 *
 * 令牌只存在浏览器 localStorage，不写进 config.json，避免静态托管把令牌公开。
 */
export type StarforgeRuntimeConfig = { apiBase?: string; requireToken?: boolean };

const CONFIG_URL = "config.json";
export const TOKEN_STORAGE_KEY = "starforge.publicToken";

export async function loadRuntimeConfig(baseUri: string = document.baseURI): Promise<StarforgeRuntimeConfig> {
  try {
    const url = new URL(CONFIG_URL, baseUri).href;
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) return {};
    const body: unknown = await response.json();
    if (!body || typeof body !== "object") return {};
    const record = body as Record<string, unknown>;
    return {
      apiBase: typeof record.apiBase === "string" ? record.apiBase.trim().replace(/\/+$/u, "") : undefined,
      requireToken: record.requireToken === false ? false : undefined,
    };
  } catch {
    return {};
  }
}

export function readStoredToken(): string {
  try { return localStorage.getItem(TOKEN_STORAGE_KEY) ?? ""; } catch { return ""; }
}

/**
 * 本机直接打开内核页面时，内核只会对回环地址返回同一个令牌；
 * 这样本地界面无需手动粘贴，而隧道域名来的请求拿不到令牌。
 */
export async function fetchLocalToken(): Promise<string> {
  try {
    const response = await fetch("/api/local-token", { cache: "no-store" });
    if (!response.ok) return "";
    const body: unknown = await response.json();
    const token = (body as { token?: unknown } | null)?.token;
    return typeof token === "string" ? token : "";
  } catch {
    return "";
  }
}

export function storeToken(token: string): void {
  try { localStorage.setItem(TOKEN_STORAGE_KEY, token.trim()); } catch { /* 隐私模式下仅本页有效 */ }
}

export function clearStoredToken(): void {
  try { localStorage.removeItem(TOKEN_STORAGE_KEY); } catch { /* 忽略 */ }
}

const SESSION_STORAGE_KEY = "starforge.session";

export function readStoredSession(): string {
  try { return localStorage.getItem(SESSION_STORAGE_KEY) ?? ""; } catch { return ""; }
}

/** 传输令牌也放一份 cookie：浏览器原生媒体请求带不了自定义头。 */
export function storeTransportCookie(token: string): void {
  try {
    if (!token.trim()) return;
    document.cookie = `starforge_token=${encodeURIComponent(token.trim())}; Path=/; SameSite=Lax`;
  } catch { /* 隐私模式忽略 */ }
}

export function storeSession(token: string): void {
  try { localStorage.setItem(SESSION_STORAGE_KEY, token.trim()); } catch { /* 隐私模式 */ }
}

export function clearStoredSession(): void {
  try { localStorage.removeItem(SESSION_STORAGE_KEY); } catch { /* 忽略 */ }
}
