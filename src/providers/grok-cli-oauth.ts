import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ProxyAgent, fetch as undiciFetch } from "undici";

/**
 * 个人本机 Grok CLI 订阅登录。
 *
 * 这不是 xAI 官方 API 密钥通路（那条仍是 grok-chat + XAI_API_KEY）。
 * 设备码、刷新令牌和访问令牌只允许经 HTTPS 发往 *.x.ai / *.grok.com。
 * 令牌落在内核数据目录，不写入供应商组合配置。
 *
 * CLI 代理与客户端身份头是非官方约定，xAI 可随时更改或按服务条款拒绝。
 *
 * Node 的全局 fetch 不读 Windows 系统代理。设置了 HTTPS_PROXY / HTTP_PROXY 时，
 * 这里改用 undici ProxyAgent，因此不依赖 NODE_USE_ENV_PROXY。这只服务本机个人订阅登录。
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const FILE_LIMIT = 65_536;
const REFRESH_LEAD_MS = 60_000;
const NETWORK_ATTEMPTS = 3;
const NETWORK_BACKOFF_MS = [0, 40, 120];
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT",
]);
const TRANSIENT_NETWORK_NAMES = new Set([
  "ConnectTimeoutError",
  "HeadersTimeoutError",
  "BodyTimeoutError",
  "SocketError",
]);

export const GROK_CLI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
export const GROK_CLI_SCOPE = "openid profile email offline_access grok-cli:access api:access conversations:read conversations:write";
export const GROK_CLI_DEVICE_CODE_URL = "https://auth.x.ai/oauth2/device/code";
export const GROK_CLI_TOKEN_URL = "https://auth.x.ai/oauth2/token";
export const GROK_CLI_DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const GROK_CLI_DEFAULT_BASE_URL = "https://cli-chat-proxy.grok.com/v1";
export const GROK_CLI_DEFAULT_CLIENT_VERSION = "1.0.46";
export const GROK_CLI_CLIENT_IDENTIFIER = "grok-shell";
export const GROK_CLI_TOKEN_AUTH = "xai-grok-cli";

export class GrokCliOAuthError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "GrokCliOAuthError";
    this.code = code;
    this.retryable = retryable;
  }
}

export type GrokCliDeviceLoginPublic = {
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  expiresIn: number;
  intervalSeconds: number;
  expiresAt: number;
};

export type GrokCliPollPublic =
  | { status: "authorization_pending" | "slow_down"; intervalSeconds: number }
  | { status: "authorized"; expiresAt: number }
  | { status: "access_denied" | "expired_token" }
  | { status: "error"; code: string; message: string; retryable: boolean };

type PendingDevice = {
  version: 1;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  intervalSeconds: number;
  expiresAt: number;
  createdAt: string;
};

type StoredOAuth = {
  version: 1;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  tokenType: "Bearer";
  scope: string;
  obtainedAt: string;
  updatedAt: string;
};

type LoginDeps = {
  fetch: typeof fetch;
  signal?: AbortSignal;
  storeDir?: string;
  now?: () => number;
  /** 显式代理。null 表示强制直连；省略时读取 HTTPS_PROXY / HTTP_PROXY。 */
  proxyUrl?: string | null;
};

let cachedProxy: { href: string; agent: ProxyAgent } | undefined;

function readProxyEnv(env: NodeJS.ProcessEnv, name: "HTTPS_PROXY" | "HTTP_PROXY"): string {
  for (const candidate of [env[name], env[name.toLowerCase()]]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return "";
}

function normalizeProxyUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new GrokCliOAuthError("GROK_CLI_PROXY_INVALID", "HTTP(S)_PROXY 不是合法的 http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new GrokCliOAuthError(
      "GROK_CLI_PROXY_INVALID",
      `Grok CLI 只接受 http 或 https 代理，当前协议是 ${url.protocol.replace(":", "")}`,
    );
  }
  if (!url.hostname) {
    throw new GrokCliOAuthError("GROK_CLI_PROXY_INVALID", "HTTP(S)_PROXY 缺少主机名");
  }
  return url.href;
}

/** HTTPS_PROXY 优先于 HTTP_PROXY；也接受小写变量名。未设置时返回 undefined。 */
export function grokCliProxyUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = readProxyEnv(env, "HTTPS_PROXY") || readProxyEnv(env, "HTTP_PROXY");
  if (!raw) return undefined;
  return normalizeProxyUrl(raw);
}

/**
 * override 为 null 时直连，即使 env 里有代理。
 * 非空字符串优先于 env。undefined 时读取 env。
 */
export function resolveGrokCliProxyUrl(
  override?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (override === null) return undefined;
  if (typeof override === "string" && override.trim()) return normalizeProxyUrl(override);
  return grokCliProxyUrl(env);
}

function proxyAgentFor(href: string): ProxyAgent {
  if (cachedProxy?.href === href) return cachedProxy.agent;
  if (cachedProxy) {
    const previous = cachedProxy.agent;
    cachedProxy = undefined;
    void previous.close().catch(() => {});
  }
  const agent = new ProxyAgent(href);
  cachedProxy = { href, agent };
  return agent;
}

/** 登录命令结束时关掉连接池，让进程能随 exitCode 正常退出。 */
export async function closeGrokCliProxyAgent(): Promise<void> {
  const current = cachedProxy;
  cachedProxy = undefined;
  if (!current) return;
  await current.agent.close();
}

/**
 * 全局 fetch 与 npm 上的 ProxyAgent 不是同一份 undici，instanceof 对不上。
 * 有代理且调用方传的是全局 fetch 时，改用这份 undici 的 fetch。
 * 测试注入的 fetch 保持不变，只额外带上 dispatcher。
 */
export function grokCliHttpFetch(fetchImpl: typeof fetch, dispatcher?: ProxyAgent): typeof fetch {
  if (dispatcher && fetchImpl === globalThis.fetch) return undiciFetch as unknown as typeof fetch;
  return fetchImpl;
}

export function isTransientGrokCliNetworkError(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  if (error instanceof Error && error.name === "AbortError") return false;
  const codeValue = (error as { code?: unknown }).code;
  if (typeof codeValue === "string" && TRANSIENT_NETWORK_CODES.has(codeValue)) return true;
  if (error instanceof Error && TRANSIENT_NETWORK_NAMES.has(error.name)) return true;
  if (error instanceof TypeError && /fetch failed/i.test(error.message)) return true;
  if (error instanceof Error && /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT)\b/.test(error.message)) {
    return true;
  }
  if (error instanceof AggregateError && error.errors.some((item) => isTransientGrokCliNetworkError(item, seen))) {
    return true;
  }
  if (error instanceof Error && error.cause !== undefined) return isTransientGrokCliNetworkError(error.cause, seen);
  return false;
}

export function formatErrorCauseChain(error: unknown): string {
  const lines: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown) => {
    if (value == null || lines.length >= 8) return;
    if (typeof value !== "object" && typeof value !== "function") {
      lines.push(String(value));
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    if (!(value instanceof Error)) {
      lines.push(String(value));
      return;
    }
    lines.push(describeError(value));
    if (value instanceof AggregateError) {
      for (const item of value.errors) visit(item);
    }
    visit(value.cause);
  };
  visit(error);
  if (lines.length === 0) return String(error);
  const bare = error instanceof Error && error.cause == null && !(error instanceof AggregateError && error.errors.length > 0);
  if (lines.length === 1 && bare) return error.message;
  return lines.join("\n");
}

function describeError(error: Error): string {
  const codeValue = (error as { code?: unknown }).code;
  const code = typeof codeValue === "string" && codeValue ? ` [${codeValue}]` : "";
  const named = error.name && error.name !== "Error";
  if (!named && !code) return error.message;
  return `${named ? error.name : "Error"}${code}: ${error.message}`;
}

function throwIfAborted(signal?: AbortSignal | null): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  const error = new Error(typeof reason === "string" && reason ? reason : "The operation was aborted");
  error.name = "AbortError";
  throw error;
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const refreshing = new Map<string, Promise<StoredOAuth>>();

export function defaultGrokCliStoreDir(): string {
  const fromEnv = process.env.KERNEL_DATA_DIR?.trim();
  return join(fromEnv || join(ROOT, "data"), "grok-cli");
}

export function grokCliStoreDir(config?: Record<string, unknown>): string {
  const override = config?.tokenDir;
  if (typeof override === "string" && override.trim()) return override.trim();
  return defaultGrokCliStoreDir();
}

export function grokTokenHostAllowed(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "x.ai" || host.endsWith(".x.ai") || host === "grok.com" || host.endsWith(".grok.com");
}

export function assertGrokTokenDestination(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new GrokCliOAuthError("GROK_CLI_HOST_REJECTED", "拒绝把 OAuth 令牌发往无法解析的地址");
  }
  if (url.protocol !== "https:") {
    throw new GrokCliOAuthError("GROK_CLI_HOST_REJECTED", "OAuth 令牌只通过 HTTPS 发往 *.x.ai 或 *.grok.com");
  }
  if (url.username || url.password) {
    throw new GrokCliOAuthError("GROK_CLI_HOST_REJECTED", "拒绝带有用户信息的令牌地址");
  }
  if (!grokTokenHostAllowed(url.hostname)) {
    throw new GrokCliOAuthError("GROK_CLI_HOST_REJECTED", `拒绝把 OAuth 令牌发往 ${url.hostname}`);
  }
  return url;
}

export function grokCliIdentityHeaders(options: { clientVersion?: string; userAgent?: string; model?: string } = {}): Record<string, string> {
  const version = options.clientVersion?.trim() || GROK_CLI_DEFAULT_CLIENT_VERSION;
  const headers: Record<string, string> = {
    "x-xai-token-auth": GROK_CLI_TOKEN_AUTH,
    "x-grok-client-identifier": GROK_CLI_CLIENT_IDENTIFIER,
    "x-grok-client-version": version,
    "user-agent": options.userAgent?.trim() || `grok-shell/${version}`,
  };
  if (options.model?.trim()) headers["x-grok-model-override"] = options.model.trim();
  return headers;
}

export async function grokCliFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit = {},
  options?: { proxyUrl?: string | null },
): Promise<Response> {
  assertGrokTokenDestination(url);
  const proxyHref = resolveGrokCliProxyUrl(options ? options.proxyUrl : undefined);
  const dispatcher = proxyHref ? proxyAgentFor(proxyHref) : undefined;
  const implementation = grokCliHttpFetch(fetchImpl, dispatcher);
  const nextInit: RequestInit & { dispatcher?: ProxyAgent } = { ...init, redirect: "manual" };
  if (dispatcher) nextInit.dispatcher = dispatcher;

  let lastError: unknown;
  for (let attempt = 1; attempt <= NETWORK_ATTEMPTS; attempt += 1) {
    try {
      throwIfAborted(init.signal);
      return await implementation(url, nextInit);
    } catch (error) {
      lastError = error;
      const giveUp = attempt >= NETWORK_ATTEMPTS
        || !isTransientGrokCliNetworkError(error)
        || init.signal?.aborted;
      if (giveUp) throw error;
      await delay(NETWORK_BACKOFF_MS[attempt] ?? 100);
    }
  }
  throw lastError;
}

export function grokCliCredentialProblem(storeDir?: string): string | null {
  const path = tokenPath(storeDir);
  if (!existsSync(path)) return "本机 Grok CLI 尚未登录（缺少 oauth 令牌库）";
  try {
    return readStored(path) ? null : "本机 Grok CLI 尚未登录（缺少 oauth 令牌库）";
  } catch (error) {
    return error instanceof GrokCliOAuthError ? error.message : "本机 Grok CLI 令牌库无法读取";
  }
}

export function grokCliLoginStatus(storeDir?: string): { loggedIn: boolean; expiresAt: number | null; problem?: string } {
  const problem = grokCliCredentialProblem(storeDir);
  if (problem) return { loggedIn: false, expiresAt: null, problem };
  const stored = readStored(tokenPath(storeDir));
  return { loggedIn: true, expiresAt: stored?.expiresAt ?? null };
}

export function logoutGrokCli(storeDir?: string): void {
  rmSync(tokenPath(storeDir), { force: true });
  rmSync(pendingPath(storeDir), { force: true });
}

export async function startGrokCliDeviceLogin(options: LoginDeps): Promise<GrokCliDeviceLoginPublic> {
  const now = options.now?.() ?? Date.now();
  const result = await postForm(options.fetch, GROK_CLI_DEVICE_CODE_URL, {
    client_id: GROK_CLI_CLIENT_ID,
    scope: GROK_CLI_SCOPE,
  }, options.signal, options.proxyUrl);
  if (!result.json || result.status < 200 || result.status >= 300) {
    throw new GrokCliOAuthError(
      "GROK_CLI_DEVICE_FAILED",
      `设备码申请失败（HTTP ${result.status}）`,
      result.status === 429 || result.status >= 500,
    );
  }
  const deviceCode = requiredSecret(result.json.device_code, "device_code");
  const userCode = requiredUserCode(result.json.user_code);
  const verificationUri = requiredHttpsUrl(result.json.verification_uri, "verification_uri");
  const completeRaw = result.json.verification_uri_complete;
  const verificationUriComplete = completeRaw == null || completeRaw === ""
    ? null
    : requiredHttpsUrl(completeRaw, "verification_uri_complete");
  const expiresIn = positiveNumber(result.json.expires_in, "expires_in");
  const intervalSeconds = normalizeInterval(result.json.interval);
  const pending: PendingDevice = {
    version: 1,
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete,
    intervalSeconds,
    expiresAt: now + expiresIn * 1000,
    createdAt: new Date(now).toISOString(),
  };
  writePrivateJson(pendingPath(options.storeDir), pending);
  return {
    userCode,
    verificationUri,
    verificationUriComplete,
    expiresIn,
    intervalSeconds,
    expiresAt: pending.expiresAt,
  };
}

export async function pollGrokCliDeviceLogin(options: LoginDeps): Promise<GrokCliPollPublic> {
  const now = options.now?.() ?? Date.now();
  const path = pendingPath(options.storeDir);
  const pending = readPending(path);
  if (!pending) throw new GrokCliOAuthError("GROK_CLI_LOGIN_NOT_STARTED", "还没有进行中的设备码登录。请先开始登录。");
  if (pending.expiresAt <= now) {
    rmSync(path, { force: true });
    return { status: "expired_token" };
  }
  const result = await postForm(options.fetch, GROK_CLI_TOKEN_URL, {
    grant_type: GROK_CLI_DEVICE_GRANT,
    client_id: GROK_CLI_CLIENT_ID,
    device_code: pending.deviceCode,
  }, options.signal, options.proxyUrl);
  const errorCode = typeof result.json?.error === "string" ? result.json.error : "";
  if (errorCode === "authorization_pending") {
    return { status: "authorization_pending", intervalSeconds: pending.intervalSeconds };
  }
  if (errorCode === "slow_down") {
    const serverInterval = typeof result.json?.interval === "number" ? result.json.interval : 0;
    const intervalSeconds = Math.min(30, Math.max(pending.intervalSeconds + 5, normalizeInterval(serverInterval)));
    writePrivateJson(path, { ...pending, intervalSeconds });
    return { status: "slow_down", intervalSeconds };
  }
  if (errorCode === "access_denied" || errorCode === "authorization_denied") {
    rmSync(path, { force: true });
    return { status: "access_denied" };
  }
  if (errorCode === "expired_token") {
    rmSync(path, { force: true });
    return { status: "expired_token" };
  }
  if (errorCode) {
    return {
      status: "error",
      code: "GROK_CLI_DEVICE_FAILED",
      message: redact(`设备码登录失败：${errorCode}`, [pending.deviceCode]),
      retryable: false,
    };
  }
  if (result.status === 429 || result.status >= 500) {
    return {
      status: "error",
      code: `HTTP_${result.status}`,
      message: "授权服务器暂时不可用，可稍后再次轮询。",
      retryable: true,
    };
  }
  if (result.status < 200 || result.status >= 300 || !result.json) {
    return {
      status: "error",
      code: `HTTP_${result.status}`,
      message: redact(`设备码轮询失败（HTTP ${result.status}）`, [pending.deviceCode]),
      retryable: false,
    };
  }
  const stored = tokenFromJson(result.json, now);
  writePrivateJson(tokenPath(options.storeDir), stored);
  rmSync(path, { force: true });
  return { status: "authorized", expiresAt: stored.expiresAt };
}

export async function resolveGrokCliAccessToken(options: LoginDeps & { force?: boolean }): Promise<string> {
  const path = tokenPath(options.storeDir);
  const stored = readStored(path);
  if (!stored) {
    throw new GrokCliOAuthError("GROK_CLI_NOT_LOGGED_IN", "本机还没有 Grok CLI 登录。请先运行 npm run grok:login");
  }
  const now = options.now?.() ?? Date.now();
  if (!options.force && stored.expiresAt - now > REFRESH_LEAD_MS) return stored.accessToken;
  const next = await refreshStored(stored, options);
  return next.accessToken;
}

export function assertGrokCliLocalPeer(peerAddress?: string, forwardedFor?: string, forwarded?: string): void {
  if (forwarded?.trim()) {
    throw new GrokCliOAuthError("GROK_CLI_LOCAL_ONLY", "Grok CLI 登录接口不接受带 Forwarded 头的代理请求");
  }
  if (forwardedFor?.trim()) {
    const first = forwardedFor.split(",")[0]?.trim() ?? "";
    if (!isLoopbackAddress(first)) {
      throw new GrokCliOAuthError("GROK_CLI_LOCAL_ONLY", "Grok CLI 登录接口只接受本机访问，不向反向代理后的客户端开放");
    }
  }
  if (peerAddress && !isLoopbackAddress(peerAddress)) {
    throw new GrokCliOAuthError("GROK_CLI_LOCAL_ONLY", "Grok CLI 登录接口只接受本机回环访问");
  }
}

export function readRequestPeerAddress(env: unknown): string | undefined {
  if (!env || typeof env !== "object") return undefined;
  const record = env as {
    incoming?: { socket?: { remoteAddress?: string | null } };
    server?: { incoming?: { socket?: { remoteAddress?: string | null } } };
  };
  const address = (record.server?.incoming ?? record.incoming)?.socket?.remoteAddress;
  return typeof address === "string" && address ? address : undefined;
}

type HttpResult = { status: number; body: Record<string, unknown> };
type HttpDeps = LoginDeps & { peerAddress?: string; forwardedFor?: string; forwarded?: string };

function guardLocal(deps: HttpDeps): void {
  assertGrokCliLocalPeer(deps.peerAddress, deps.forwardedFor, deps.forwarded);
}

export function handleGrokCliLoginStatus(deps: HttpDeps): HttpResult {
  try {
    guardLocal(deps);
    const status = grokCliLoginStatus(deps.storeDir);
    return {
      status: 200,
      body: {
        ok: true,
        personalLocalOnly: true,
        experimental: true,
        loggedIn: status.loggedIn,
        expiresAt: status.expiresAt,
        problem: status.problem ?? null,
      },
    };
  } catch (error) {
    return httpError(error);
  }
}

export async function handleGrokCliLoginStart(deps: HttpDeps): Promise<HttpResult> {
  try {
    guardLocal(deps);
    const login = await startGrokCliDeviceLogin(deps);
    return { status: 200, body: { ok: true, personalLocalOnly: true, experimental: true, login } };
  } catch (error) {
    return httpError(error);
  }
}

export async function handleGrokCliLoginPoll(deps: HttpDeps): Promise<HttpResult> {
  try {
    guardLocal(deps);
    const login = await pollGrokCliDeviceLogin(deps);
    return { status: 200, body: { ok: true, personalLocalOnly: true, experimental: true, login } };
  } catch (error) {
    return httpError(error);
  }
}

export function handleGrokCliLogout(deps: HttpDeps): HttpResult {
  try {
    guardLocal(deps);
    logoutGrokCli(deps.storeDir);
    return { status: 200, body: { ok: true, personalLocalOnly: true, loggedIn: false } };
  } catch (error) {
    return httpError(error);
  }
}

async function refreshStored(stored: StoredOAuth, options: LoginDeps): Promise<StoredOAuth> {
  const path = tokenPath(options.storeDir);
  const existing = refreshing.get(path);
  if (existing) return existing;
  const task = refreshOnce(stored, options).finally(() => {
    if (refreshing.get(path) === task) refreshing.delete(path);
  });
  refreshing.set(path, task);
  return task;
}

async function refreshOnce(stored: StoredOAuth, options: LoginDeps): Promise<StoredOAuth> {
  const now = options.now?.() ?? Date.now();
  let result: FormResult;
  try {
    result = await postForm(options.fetch, GROK_CLI_TOKEN_URL, {
      grant_type: "refresh_token",
      client_id: GROK_CLI_CLIENT_ID,
      refresh_token: stored.refreshToken,
    }, options.signal, options.proxyUrl);
  } catch (error) {
    if (error instanceof GrokCliOAuthError) throw error;
    throw new GrokCliOAuthError("GROK_CLI_REFRESH_FAILED", `刷新登录失败：${redact(String(error), [stored.refreshToken, stored.accessToken])}`, true);
  }
  const errorCode = typeof result.json?.error === "string" ? result.json.error : "";
  if (errorCode === "invalid_grant" || result.status === 401 || result.status === 403) {
    throw new GrokCliOAuthError("GROK_CLI_REFRESH_FAILED", "Grok CLI 登录已失效，请重新运行 npm run grok:login");
  }
  if (result.status === 429 || result.status >= 500 || !result.json) {
    throw new GrokCliOAuthError(
      "GROK_CLI_REFRESH_FAILED",
      `刷新登录失败（HTTP ${result.status}）`,
      result.status === 429 || result.status >= 500,
    );
  }
  if (result.status < 200 || result.status >= 300) {
    throw new GrokCliOAuthError("GROK_CLI_REFRESH_FAILED", redact(`刷新登录失败（HTTP ${result.status}）`, [stored.refreshToken, stored.accessToken]));
  }
  const next = tokenFromJson(result.json, now, stored.refreshToken);
  writePrivateJson(tokenPath(options.storeDir), next);
  return next;
}

type FormResult = { status: number; text: string; json: Record<string, unknown> | null };

async function postForm(
  fetchImpl: typeof fetch,
  url: string,
  fields: Record<string, string>,
  signal?: AbortSignal,
  proxyUrl?: string | null,
): Promise<FormResult> {
  const response = await grokCliFetch(fetchImpl, url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams(fields),
    signal,
  }, { proxyUrl });
  const text = await response.text();
  return { status: response.status, text, json: parseObject(text) };
}

function tokenFromJson(json: Record<string, unknown>, now: number, fallbackRefresh = ""): StoredOAuth {
  const accessToken = requiredSecret(json.access_token, "access_token");
  const explicitRefresh = typeof json.refresh_token === "string" ? json.refresh_token.trim() : "";
  const refreshToken = requiredSecret(explicitRefresh || fallbackRefresh, "refresh_token");
  if (json.token_type !== undefined && String(json.token_type).toLowerCase() !== "bearer") {
    throw new GrokCliOAuthError("GROK_CLI_TOKEN_INVALID", "授权服务器返回了不支持的 token_type");
  }
  const expiresIn = positiveNumber(json.expires_in, "expires_in");
  const scope = typeof json.scope === "string" && json.scope.trim() ? json.scope.trim() : GROK_CLI_SCOPE;
  return {
    version: 1,
    accessToken,
    refreshToken,
    expiresAt: now + expiresIn * 1000,
    tokenType: "Bearer",
    scope,
    obtainedAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  return null;
}

function tokenPath(storeDir?: string): string {
  return join(storeDir ?? defaultGrokCliStoreDir(), "oauth.json");
}

function pendingPath(storeDir?: string): string {
  return join(storeDir ?? defaultGrokCliStoreDir(), "pending-device.json");
}

function readStored(path: string): StoredOAuth | undefined {
  const parsed = readPrivateJson(path);
  if (!parsed || typeof parsed !== "object") return undefined;
  const record = parsed as Partial<StoredOAuth>;
  if (record.version !== 1 || typeof record.accessToken !== "string" || typeof record.refreshToken !== "string") return undefined;
  if (!record.accessToken.trim() || !record.refreshToken.trim() || !Number.isFinite(record.expiresAt)) return undefined;
  return {
    version: 1,
    accessToken: record.accessToken,
    refreshToken: record.refreshToken,
    expiresAt: Number(record.expiresAt),
    tokenType: "Bearer",
    scope: typeof record.scope === "string" ? record.scope : GROK_CLI_SCOPE,
    obtainedAt: typeof record.obtainedAt === "string" ? record.obtainedAt : "",
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
  };
}

function readPending(path: string): PendingDevice | undefined {
  const parsed = readPrivateJson(path);
  if (!parsed || typeof parsed !== "object") return undefined;
  const record = parsed as Partial<PendingDevice>;
  if (record.version !== 1 || typeof record.deviceCode !== "string" || typeof record.userCode !== "string") return undefined;
  if (!Number.isFinite(record.expiresAt) || !Number.isFinite(record.intervalSeconds)) return undefined;
  return record as PendingDevice;
}

function readPrivateJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  assertPrivateFile(path);
  const text = readFileSync(path, "utf8");
  if (text.length > FILE_LIMIT) throw new GrokCliOAuthError("GROK_CLI_TOKEN_INVALID", "令牌文件过大，已拒绝读取");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GrokCliOAuthError("GROK_CLI_TOKEN_INVALID", "令牌文件不是合法 JSON");
  }
}

function writePrivateJson(path: string, value: unknown): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(directory, 0o700);
    } catch {
      // 父目录权限由数据目录自己管理；令牌文件仍会收成 0600。
    }
  }
  const temp = join(directory, `.${path.split(/[\\/]/).at(-1)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const encoded = Buffer.from(JSON.stringify(value), "utf8");
  const fd = openSync(temp, "w", 0o600);
  try {
    writeSync(fd, encoded);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(temp, { force: true });
    throw error;
  }
  closeSync(fd);
  if (process.platform !== "win32") chmodSync(temp, 0o600);
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

function assertPrivateFile(path: string): void {
  if (process.platform === "win32") return;
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new GrokCliOAuthError(
      "GROK_CLI_TOKEN_PERMISSIONS",
      `令牌文件权限过宽（${mode.toString(8)}），已拒绝读取。`,
    );
  }
}

function requiredSecret(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{8,8192}$/.test(value)) {
    throw new GrokCliOAuthError("GROK_CLI_TOKEN_INVALID", `授权响应缺少有效的 ${field}`);
  }
  return value;
}

function requiredUserCode(value: unknown): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{4,128}$/.test(value)) {
    throw new GrokCliOAuthError("GROK_CLI_DEVICE_FAILED", "授权服务器返回的 user_code 无法安全展示");
  }
  return value;
}

function requiredHttpsUrl(value: unknown, field: string): string {
  if (typeof value !== "string") throw new GrokCliOAuthError("GROK_CLI_DEVICE_FAILED", `授权响应缺少 ${field}`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new GrokCliOAuthError("GROK_CLI_DEVICE_FAILED", `${field} 不是合法 URL`);
  }
  if (url.protocol !== "https:" || !grokTokenHostAllowed(url.hostname)) {
    throw new GrokCliOAuthError("GROK_CLI_DEVICE_FAILED", `${field} 必须是 https://*.x.ai 或 https://*.grok.com`);
  }
  return url.href;
}

function positiveNumber(value: unknown, field: string): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new GrokCliOAuthError("GROK_CLI_TOKEN_INVALID", `授权响应缺少有效的 ${field}`);
  }
  return number;
}

function normalizeInterval(value: unknown): number {
  if (value == null || value === "") return 5;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new GrokCliOAuthError("GROK_CLI_DEVICE_FAILED", "授权响应的 interval 无效");
  }
  if (number === 0) return 5;
  return Math.min(60, Math.max(1, Math.round(number)));
}

function isLoopbackAddress(value: string): boolean {
  const host = value.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  return host === "127.0.0.1" || host === "::1" || host === "::ffff:127.0.0.1" || host === "localhost";
}

function redact(message: string, secrets: string[]): string {
  let text = message;
  for (const secret of secrets) {
    if (secret && secret.length >= 8) text = text.split(secret).join("[redacted]");
  }
  return text.slice(0, 600);
}

function httpError(error: unknown): HttpResult {
  if (error instanceof GrokCliOAuthError) {
    const status = error.code === "GROK_CLI_LOCAL_ONLY"
      ? 403
      : error.code === "GROK_CLI_LOGIN_NOT_STARTED" || error.code === "GROK_CLI_NOT_LOGGED_IN"
        ? 404
        : error.retryable ? 502 : 400;
    return { status, body: { ok: false, error: { code: error.code, message: error.message } } };
  }
  return { status: 500, body: { ok: false, error: { code: "GROK_CLI_LOGIN_FAILED", message: "Grok CLI 登录失败" } } };
}
