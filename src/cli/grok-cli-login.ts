import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  closeGrokCliProxyAgent,
  defaultGrokCliStoreDir,
  formatErrorCauseChain,
  grokCliLoginStatus,
  logoutGrokCli,
  pollGrokCliDeviceLogin,
  startGrokCliDeviceLogin,
  type GrokCliDeviceLoginPublic,
  type GrokCliPollPublic,
} from "../providers/grok-cli-oauth.ts";

const HELP = `个人本机 Grok CLI 订阅登录（实验，非官方 API 密钥通路）

用法：
  npm run grok:login           申请设备码，打印验证地址和用户码，授权后写入令牌库
  npm run grok:login status    查看是否已登录（不打印令牌）
  npm run grok:login poll      轮询一次已经开始的设备码登录
  npm run grok:login logout    删除本机令牌与未完成的设备码

令牌写入 $KERNEL_DATA_DIR/grok-cli/oauth.json（未设置时为 data/grok-cli/oauth.json）。
终端、日志和供应商组合配置都不会打印访问令牌或刷新令牌。
登录成功后，文本启用 text-grok-cli，生图启用 image-grok-cli。两条都默认停用，共用这一份令牌库。
多租户客户请使用官方 text-grok / XAI_API_KEY，不要启用这条通路。

本机 HTTP 代理（例如 Clash 的 http://127.0.0.1:7890）请设置 HTTPS_PROXY 和 HTTP_PROXY。
设置后 OAuth 与 CLI 代理请求会使用 ProxyAgent，不必再单独打开 NODE_USE_ENV_PROXY。`;

export type GrokCliLoginIo = {
  log: (message: string) => void;
  error: (message: string) => void;
  fetch?: typeof fetch;
  storeDir?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export async function runGrokCliLogin(argv: string[], io: GrokCliLoginIo): Promise<number> {
  const command = argv.find((item) => item && !item.startsWith("-")) ?? "login";
  if (argv.includes("-h") || argv.includes("--help") || command === "help") {
    io.log(HELP);
    return 0;
  }
  const storeDir = io.storeDir ?? defaultGrokCliStoreDir();
  const fetchImpl = io.fetch ?? fetch;
  const now = io.now ?? Date.now;
  try {
    if (command === "status") return printStatus(io, storeDir);
    if (command === "logout") {
      logoutGrokCli(storeDir);
      io.log("已清除本机 Grok CLI 令牌。");
      return 0;
    }
    if (command === "poll") return printPoll(await pollGrokCliDeviceLogin({ fetch: fetchImpl, storeDir, now }), io);
    if (command !== "login") {
      io.error(`未知命令 ${command}`);
      io.error(HELP);
      return 2;
    }
    const started = await startGrokCliDeviceLogin({ fetch: fetchImpl, storeDir, now });
    io.log(formatDeviceLogin(started));
    const sleep = io.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    let intervalSeconds = started.intervalSeconds;
    while (now() < started.expiresAt) {
      await sleep(intervalSeconds * 1000);
      const polled = await pollGrokCliDeviceLogin({ fetch: fetchImpl, storeDir, now });
      if (polled.status === "authorized") {
        io.log("登录成功。访问令牌与刷新令牌已写入本机令牌库，终端不打印令牌。");
        io.log(`令牌目录：${storeDir}`);
        io.log("下一步：在供应商组合中启用 text-grok-cli（文本）和 image-grok-cli（生图）。两条都默认停用，共用这一份令牌库，启用前不会改变自动选型。");
        return 0;
      }
      if (polled.status === "authorization_pending" || polled.status === "slow_down") {
        intervalSeconds = polled.intervalSeconds;
        continue;
      }
      return printPoll(polled, io);
    }
    io.error("设备码已过期。请重新运行 npm run grok:login");
    return 1;
  } catch (error) {
    io.error(formatErrorCauseChain(error));
    return 1;
  }
}

function printStatus(io: GrokCliLoginIo, storeDir: string): number {
  const status = grokCliLoginStatus(storeDir);
  if (!status.loggedIn) {
    io.log(status.problem ?? "未登录。");
    io.log("运行 npm run grok:login 开始设备码登录。");
    return 1;
  }
  const when = status.expiresAt ? new Date(status.expiresAt).toISOString() : "未知";
  io.log(`已登录。访问令牌过期时间 ${when}（到期前会自动刷新）。令牌目录：${storeDir}`);
  return 0;
}

function printPoll(result: GrokCliPollPublic, io: GrokCliLoginIo): number {
  if (result.status === "authorized") {
    io.log("登录成功。令牌已写入本机令牌库，终端不打印令牌。");
    return 0;
  }
  if (result.status === "authorization_pending" || result.status === "slow_down") {
    io.log(`仍在等待授权（${result.intervalSeconds} 秒后可再轮询）。`);
    return 2;
  }
  if (result.status === "access_denied") {
    io.error("授权被拒绝。");
    return 1;
  }
  if (result.status === "expired_token") {
    io.error("设备码已过期。请重新运行 npm run grok:login");
    return 1;
  }
  io.error(result.status === "error" ? result.message : "设备码登录失败");
  return 1;
}

export function formatDeviceLogin(login: GrokCliDeviceLoginPublic): string {
  const link = login.verificationUriComplete ?? login.verificationUri;
  return [
    "在浏览器打开下面的地址，并确认用户码与本机一致：",
    link,
    `用户码：${login.userCode}`,
    login.verificationUriComplete ? `若完整链接打不开，打开 ${login.verificationUri} 后手动输入用户码。` : "",
    "等待授权完成。这是个人本机实验通路，不供多租户客户使用。",
  ].filter(Boolean).join("\n");
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (invokedDirectly()) {
  // 用 exitCode 而不是 process.exit。Windows 上代理套接字还在关闭时，直接 exit 会触发 libuv UV_HANDLE_CLOSING。
  runGrokCliLogin(process.argv.slice(2), { log: (message) => console.log(message), error: (message) => console.error(message) })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(formatErrorCauseChain(error));
      process.exitCode = 1;
    })
    .finally(() => {
      closeGrokCliProxyAgent().catch((error: unknown) => {
        console.error(formatErrorCauseChain(error));
      });
    });
}
