/**
 * 媒体地址解析：页面在公网域名下打开时，视频/图片优先直连本机内核（127.0.0.1:8788），
 * 不再经过服务器反向代理，避免大文件被窄带宽拖慢。
 *
 * 浏览器对 127.0.0.1 的 http 请求按"可信来源"处理，所以 https 页面可以直接放本地视频；
 * 媒体元素发不了自定义请求头，会话令牌放在查询参数里（仅在 localhost 链路上出现）。
 */
import { readStoredSession } from "./runtime-config.ts";

const LOCAL_KERNEL = "http://127.0.0.1:8788";
let localKernelAvailable = false;

/** 启动时探测本机内核；不阻塞太久，失败就保持走同源代理。 */
export async function detectLocalMedia(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const response = await fetch(`${LOCAL_KERNEL}/api/health`, { signal: controller.signal, mode: "cors" });
    clearTimeout(timer);
    localKernelAvailable = response.ok;
  } catch {
    localKernelAvailable = false;
  }
  return localKernelAvailable;
}

export function localMediaActive(): boolean {
  return localKernelAvailable;
}

/** 把 /api/... 的媒体路径改写成直连本机内核的地址；不可用时原样返回（同源代理）。 */
export function mediaUrl(path: string): string {
  if (!localKernelAvailable) return path;
  if (!path.startsWith("/api/")) return path;
  const session = readStoredSession();
  if (!session) return path;
  const separator = path.includes("?") ? "&" : "?";
  return `${LOCAL_KERNEL}${path}${separator}session=${encodeURIComponent(session)}`;
}
