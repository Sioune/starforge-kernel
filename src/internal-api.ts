import { internalToken } from "./auth/service.ts";

/** 内核内部 HTTP 自调用：带上内部令牌，避免被公网传输令牌或登录校验拦住。 */
export function internalApiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = internalToken();
  return { ...(token ? { "x-starforge-session": token } : {}), ...extra };
}
