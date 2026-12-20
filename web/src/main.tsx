import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import { configureApi, configureSession, requestAuthHeaders } from "./api.ts";
import { AuthScreen } from "./AuthScreen.tsx";
import { ConnectionGate } from "./ConnectionGate.tsx";
import { APP_ENVIRONMENT, APP_PAGE_TITLE } from "./environment.ts";
import { clearStoredSession, fetchLocalToken, loadRuntimeConfig, readStoredSession, readStoredToken, storeSession, storeTransportCookie } from "./runtime-config.ts";
import { detectLocalMedia } from "./media-source.ts";
import "./styles.css";

document.title = APP_PAGE_TITLE;
document.documentElement.dataset.environment = APP_ENVIRONMENT;

const root = createRoot(document.getElementById("root")!);

type AuthStatus = { requireAuth: boolean; hasUsers: boolean; bootstrapInvite: string | null };

async function authStatus(): Promise<AuthStatus> {
  try {
    const response = await fetch("/api/auth/status", { cache: "no-store", headers: requestAuthHeaders() });
    const body = await response.json();
    return { requireAuth: Boolean(body?.requireAuth), hasUsers: Boolean(body?.hasUsers),
      bootstrapInvite: typeof body?.bootstrapInvite === "string" ? body.bootstrapInvite : null };
  } catch {
    return { requireAuth: false, hasUsers: true, bootstrapInvite: null };
  }
}

async function sessionValid(): Promise<boolean> {
  try {
    const response = await fetch("/api/auth/me", { cache: "no-store", headers: requestAuthHeaders() });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * 启动引导：
 *  1. 读取运行配置（外部托管时 apiBase 指向执行机）与令牌；
 *  2. 本机页面自动取回环令牌；外部页面需要手动粘贴一次；
 *  3. 需要登录时先渲染登录/邀请码注册，成功后进入工作台。
 */
async function bootstrap(): Promise<void> {
  const config = await loadRuntimeConfig();
  const remote = Boolean(config.apiBase?.trim());
  const loopbackHost = /^(?:127\.0\.0\.1|localhost|\[::1\])$/u.test(window.location.hostname);

  // 公网地址只保留一个跳转壳：本机可达时立刻转到私有的 127.0.0.1:8788，
  // 让页面、API、图片、视频和下载全部走本机，不再经过服务器/隧道。
  if (!loopbackHost && !remote) {
    if (await detectLocalMedia()) {
      const target = new URL(window.location.href);
      target.protocol = "http:";
      target.hostname = "127.0.0.1";
      target.port = "8788";
      const session = readStoredSession();
      if (session) target.searchParams.set("starforge_local_session", session);
      window.location.replace(target.toString());
      return;
    }
    root.render(<main style={{ padding: "48px", fontFamily: "sans-serif", lineHeight: 1.7 }}>
      <h1>Starforge · 仅限本机使用</h1>
      <p>系统已关闭公网页面和公网媒体转发。请在这台执行机上打开 <a href="http://127.0.0.1:8788/">http://127.0.0.1:8788/</a>。</p>
      <p>当前页面无法连接本机内核（127.0.0.1:8788），请先启动 Starforge 执行机。</p>
    </main>);
    return;
  }

  if (loopbackHost) {
    const incoming = new URL(window.location.href);
    const handoff = incoming.searchParams.get("starforge_local_session");
    if (handoff) {
      storeSession(handoff);
      // The login cookie was issued for the public origin. Mirror the session
      // to the local origin too, because native media elements and a few raw
      // fetch panels rely on the cookie instead of the session header.
      document.cookie = `starforge_session=${encodeURIComponent(handoff)}; Path=/; SameSite=Lax`;
      incoming.searchParams.delete("starforge_local_session");
      window.history.replaceState(null, "", incoming.pathname + incoming.search + incoming.hash);
    }
  }

  let transportToken = readStoredToken();
  if (!remote && loopbackHost && !transportToken) transportToken = await fetchLocalToken();
  storeTransportCookie(transportToken);
  configureApi({ base: config.apiBase, token: transportToken });
  configureSession(readStoredSession());
  const needsGate = remote && !transportToken && config.requireToken !== false;

  const status = await authStatus();
  let session = readStoredSession();
  if (session && !(await sessionValid())) {
    clearStoredSession();
    configureSession("");
    session = "";
  }

  const render = (node: React.ReactNode) => root.render(<StrictMode>{node}</StrictMode>);

  if (needsGate) {
    render(<ConnectionGate apiBase={config.apiBase!} onConnected={() => window.location.reload()} />);
    return;
  }
  if (status.requireAuth && !session) {
    render(<AuthScreen requireAuth={status.requireAuth} bootstrapInvite={status.bootstrapInvite}
      onSignedIn={() => window.location.reload()} />);
    return;
  }
  // 公网页面：探测本机内核，视频/图片直连本机，避免大文件走窄带宽
  if (!loopbackHost) await detectLocalMedia();
  render(<App />);
}

void bootstrap();
