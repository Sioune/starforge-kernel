/**
 * 公网访问控制：把本机内核通过隧道暴露给"只做界面"的外部页面时使用。
 *
 * 设计原则：
 *  - 只有显式配置 KERNEL_PUBLIC_TOKEN 才开启；没配置时行为与以前完全一致（本机/局域网直连）。
 *  - 令牌放在 Authorization: Bearer 或 x-starforge-token，比较用常量时间，避免时序泄露。
 *  - GET /api/health 允许匿名访问，仅用于页面判断"执行机是否可达"，不返回可操作能力。
 *  - 页面来源用 KERNEL_PUBLIC_ORIGINS 白名单（逗号分隔，支持 *）；不匹配直接 403。
 */

export type PublicAccessConfig = { token: string; origins: string[] };

export function resolvePublicAccess(env: Record<string, string | undefined> = process.env): PublicAccessConfig | null {
  const token = String(env.KERNEL_PUBLIC_TOKEN ?? "").trim();
  if (!token) return null;
  const origins = String(env.KERNEL_PUBLIC_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean);
  return { token, origins: origins.length ? origins : ["*"] };
}

/** 没有 Origin（同源/服务端请求）永远放行；有 Origin 才校验白名单。 */
export function originAllowed(origin: string, origins: string[]): boolean {
  if (!origin) return true;
  if (origins.includes("*")) return true;
  return origins.some(allowed => allowed === origin);
}

export function tokenMatches(headers: { authorization?: string | null; "x-starforge-token"?: string | null },
  token: string): boolean {
  const bearer = String(headers.authorization ?? "").replace(/^Bearer\s+/i, "").trim();
  const provided = bearer || String(headers["x-starforge-token"] ?? "").trim();
  if (!provided || provided.length !== token.length) return false;
  let diff = 0;
  for (let index = 0; index < token.length; index += 1) diff |= provided.charCodeAt(index) ^ token.charCodeAt(index);
  return diff === 0;
}

/** 匿名可访问的只有只读健康检查、本地令牌端点，以及自带令牌的即梦结果回调。 */
export function protectedApiPath(path: string, method: string): boolean {
  const normalized = String(path ?? "").replace(/\/+$/u, "").replace(/^\/api(?=\/|$)/u, "");
  if (method === "OPTIONS") return false;
  if (normalized === "/local-token") return false;
  // 即梦页面用任务自带的随机令牌回调；它无法携带内核访问令牌，由处理器自行校验。
  if (/^\/browser-automation\/jimeng\/tasks\/[^/]+\/result-callback$/u.test(normalized)) return false;
  const health = normalized === "/health";
  if (method === "HEAD") return health ? false : true;
  if (method === "GET" && health) return false;
  return true;
}

/**
 * 只有"在本机通过回环地址直接打开页面"才能取到令牌：
 * 浏览器访问隧道域名时 Host 是隧道域名，Origin 也是外部域名，两者都不满足。
 */
export function localTokenRequestAllowed(host: string | null | undefined, origin: string | null | undefined): boolean {
  const hostname = String(host ?? "").trim();
  const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/iu.test(hostname);
  if (!loopback) return false;
  const from = String(origin ?? "").trim();
  if (!from) return true;
  return from === `http://${hostname}` || from === `https://${hostname}`;
}
