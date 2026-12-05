import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import { configureApi } from "./api.ts";
import { ConnectionGate } from "./ConnectionGate.tsx";
import { APP_ENVIRONMENT, APP_PAGE_TITLE } from "./environment.ts";
import { fetchLocalToken, loadRuntimeConfig, readStoredToken } from "./runtime-config.ts";
import "./styles.css";

document.title = APP_PAGE_TITLE;
document.documentElement.dataset.environment = APP_ENVIRONMENT;

const root = createRoot(document.getElementById("root")!);

/**
 * 启动引导：先读 config.json 决定接口地址与令牌，再挂载界面。
 *  - 内核自己托管页面：没有 config.json → 同源 + 无需令牌；
 *  - 页面托管在外部：config.json 写 apiBase，首次访问先让用户粘贴令牌。
 */
async function bootstrap(): Promise<void> {
  const config = await loadRuntimeConfig();
  const remote = Boolean(config.apiBase?.trim());
  let token = readStoredToken();
  // 本机直接打开页面时自动取回环令牌；外部托管页面没有这个端点。
  if (!remote && !token) token = await fetchLocalToken();
  configureApi({ base: config.apiBase, token });
  const needsGate = remote && !token && config.requireToken !== false;

  root.render(
    <StrictMode>
      {needsGate
        ? <ConnectionGate apiBase={config.apiBase!} onConnected={() => window.location.reload()} />
        : <App />}
    </StrictMode>,
  );
}

void bootstrap();
