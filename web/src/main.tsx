import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import { configureApi, configureSession, requestAuthHeaders } from "./api.ts";
import { AuthScreen } from "./AuthScreen.tsx";
import { ConnectionGate } from "./ConnectionGate.tsx";
import { APP_ENVIRONMENT, APP_PAGE_TITLE } from "./environment.ts";
import { clearStoredSession, fetchLocalToken, loadRuntimeConfig, readStoredSession, readStoredToken , storeTransportCookie } from "./runtime-config.ts";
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
  let transportToken = readStoredToken();
  // 只有在本机回环地址打开页面时才自动取传输令牌；公网页面由页面容器在服务端注入。
  const loopbackHost = /^(?:127\.0\.0\.1|localhost|\[::1\])$/u.test(window.location.hostname);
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
