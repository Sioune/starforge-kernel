/**
 * Browser calls for the account session and node pairing routes.
 *
 * Sends `X-Starforge-Protocol: 1`. The page keeps the session bearer in
 * sessionStorage and still sends cookies, so the HttpOnly `starforge_session`
 * cookie works when the bearer is absent. A stale bearer is dropped once on
 * 401 and the call is retried without it: the API does not fall back from a
 * bad Authorization header to the cookie. Passwords, bearers, and pairing
 * codes are not written to logs.
 */
export const CONTROL_SESSION_STORAGE_KEY = "starforge.control.session";

const SESSION_TOKEN = /^cst_[A-Za-z0-9_-]{43}$/u;
const PAIRING_CODE = /^cpc_[A-Za-z0-9_-]{24}$/u;
const PAIRING_ID = /^cnp_[A-Za-z0-9_-]{8}$/u;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const ERROR_CODE = /^[A-Z0-9_]{1,64}$/u;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;

export type ControlTokenStore = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export type ControlFetch = (url: string, init: RequestInit) => Promise<Response>;

export type ControlAccount = {
  userId: string;
  tenantId: string;
  email: string | null;
  auth: "session" | "bootstrap";
};

export type ControlSessionReceipt = {
  account: ControlAccount;
  session: { token: string; expiresAt: string; ttlMs: number };
};

export type ControlPairing = {
  id: string;
  code: string;
  origin: string;
  expiresAt: string;
  ttlMs: number;
  capabilities: string[];
};

export class ControlRequestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ControlRequestError";
    this.status = status;
    this.code = code;
  }
}

export function memoryTokenStore(): ControlTokenStore {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
}

export function acceptableControlPassword(value: string): boolean {
  return value.length >= 8 && value.length <= 128 && !value.includes("\0");
}

/** http(s) origin only. Paths, queries, hashes, and userinfo are rejected. */
export function controlOrigin(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200) return undefined;
  let url: URL;
  try { url = new URL(trimmed); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password) return undefined;
  if (url.pathname !== "/" || url.search || url.hash) return undefined;
  return url.origin;
}

/** Page origin, unless `?origin=` names another http(s) origin. */
export function initialControlOrigin(pageOrigin: string, search: string): string {
  const requested = new URLSearchParams(search).get("origin");
  if (requested) {
    const canonical = controlOrigin(requested);
    if (canonical) return canonical;
  }
  return controlOrigin(pageOrigin) ?? "";
}

/**
 * Pilot data directory. The 8790 pilot root is `C:\Starforge\pilot`, and
 * its `KERNEL_DATA_DIR` is `C:\Starforge\pilot\shared\data`. The copied
 * snippet uses this path as-is; the node writes `node-agent/credential.json`
 * under it.
 */
export const NODE_AGENT_PILOT_DATA_DIR = "C:\\Starforge\\pilot\\shared\\data";

export function nodeAgentEnvHint(origin: string, pairingCode: string): string {
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  return [
    `$env:KERNEL_CONTROL_BASE_URL = ${quote(origin)}`,
    `$env:KERNEL_CONTROL_ORIGIN = ${quote(origin)}`,
    `$env:KERNEL_DATA_DIR = ${quote(NODE_AGENT_PILOT_DATA_DIR)}`,
    `$env:KERNEL_CONTROL_PAIRING_CODE = ${quote(pairingCode)}`,
    // npm.cmd skips npm.ps1, so Restricted ExecutionPolicy does not block the paste.
    "npm.cmd run node:agent",
  ].join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function browserStore(): ControlTokenStore | null {
  try {
    if (typeof sessionStorage === "undefined") return null;
    const probe = "__starforge_control_probe__";
    sessionStorage.setItem(probe, "1");
    sessionStorage.removeItem(probe);
    return sessionStorage;
  } catch {
    return null;
  }
}

function readToken(storage: ControlTokenStore | null): string | null {
  if (!storage) return null;
  let value: string | null;
  try { value = storage.getItem(CONTROL_SESSION_STORAGE_KEY); } catch { return null; }
  if (value && SESSION_TOKEN.test(value)) return value;
  if (value) {
    try { storage.removeItem(CONTROL_SESSION_STORAGE_KEY); } catch { /* ignore unreadable stores */ }
  }
  return null;
}

function publicMessage(value: unknown, status: number): string {
  if (typeof value !== "string") return `控制面请求失败（${status}）`;
  const message = value.trim();
  if (!message || message.length > 200) return `控制面请求失败（${status}）`;
  return message;
}

function publicCode(value: unknown): string {
  return typeof value === "string" && ERROR_CODE.test(value) ? value : "REQUEST_FAILED";
}

async function readSuccess(response: Response): Promise<Record<string, unknown>> {
  if (response.headers.get("x-starforge-protocol") !== "1") {
    throw new ControlRequestError(response.status, "PROTOCOL_UPGRADE", "控制面协议不是 1，已停止");
  }
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try { parsed = JSON.parse(text) as unknown; } catch {
      throw new ControlRequestError(response.status, "INVALID_BODY", "控制面没有返回 JSON");
    }
  }
  if (!response.ok || !isRecord(parsed) || parsed.ok !== true) {
    const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
    throw new ControlRequestError(
      response.status,
      publicCode(error?.code),
      publicMessage(error?.message, response.status),
    );
  }
  if (parsed.protocolVersion !== 1) {
    throw new ControlRequestError(response.status, "PROTOCOL_UPGRADE", "控制面协议不是 1，已停止");
  }
  return parsed;
}

function parseAccount(value: unknown, requireAuth: boolean): ControlAccount | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.userId !== "string" || !OPAQUE_ID.test(value.userId)) return undefined;
  if (typeof value.tenantId !== "string" || !OPAQUE_ID.test(value.tenantId)) return undefined;
  if (value.email !== null && typeof value.email !== "string") return undefined;
  if (value.auth === undefined && !requireAuth) {
    return { userId: value.userId, tenantId: value.tenantId, email: value.email, auth: "session" };
  }
  if (value.auth !== "session" && value.auth !== "bootstrap") return undefined;
  return { userId: value.userId, tenantId: value.tenantId, email: value.email, auth: value.auth };
}

function parseSession(value: Record<string, unknown>): ControlSessionReceipt {
  const account = parseAccount(value.account, false);
  const session = isRecord(value.session) ? value.session : null;
  if (!account || !session) {
    throw new ControlRequestError(200, "INVALID_BODY", "控制面没有返回会话");
  }
  if (typeof session.token !== "string" || !SESSION_TOKEN.test(session.token)) {
    throw new ControlRequestError(200, "INVALID_BODY", "控制面没有返回会话");
  }
  if (typeof session.expiresAt !== "string" || !ISO_TIME.test(session.expiresAt)) {
    throw new ControlRequestError(200, "INVALID_BODY", "控制面没有返回会话");
  }
  if (typeof session.ttlMs !== "number" || !Number.isFinite(session.ttlMs)) {
    throw new ControlRequestError(200, "INVALID_BODY", "控制面没有返回会话");
  }
  return {
    account,
    session: { token: session.token, expiresAt: session.expiresAt, ttlMs: session.ttlMs },
  };
}

function parsePairing(value: unknown): ControlPairing | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.id !== "string" || !PAIRING_ID.test(value.id)) return undefined;
  if (typeof value.code !== "string" || !PAIRING_CODE.test(value.code)) return undefined;
  const origin = typeof value.origin === "string" ? controlOrigin(value.origin) : undefined;
  if (!origin || origin !== value.origin) return undefined;
  if (typeof value.expiresAt !== "string" || !ISO_TIME.test(value.expiresAt)) return undefined;
  if (typeof value.ttlMs !== "number" || !Number.isFinite(value.ttlMs)) return undefined;
  if (!Array.isArray(value.capabilities) || value.capabilities.length !== 1 || value.capabilities[0] !== "intent:claim") {
    return undefined;
  }
  return {
    id: value.id,
    code: value.code,
    origin,
    expiresAt: value.expiresAt,
    ttlMs: value.ttlMs,
    capabilities: ["intent:claim"],
  };
}

export function createControlClient(options: {
  fetch?: ControlFetch;
  storage?: ControlTokenStore | null;
  baseUrl?: string;
} = {}) {
  const fetchImpl: ControlFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const storage = options.storage === undefined ? browserStore() : options.storage;
  const baseUrl = (options.baseUrl ?? "").replace(/\/$/u, "");
  let token = readToken(storage);

  function remember(next: string | null): void {
    token = next && SESSION_TOKEN.test(next) ? next : null;
    if (!storage) return;
    try {
      if (token) storage.setItem(CONTROL_SESSION_STORAGE_KEY, token);
      else storage.removeItem(CONTROL_SESSION_STORAGE_KEY);
    } catch { /* the in-memory bearer still follows this call */ }
  }

  async function request(
    method: string,
    path: string,
    body: unknown,
    auth: boolean,
    cookieFallback: boolean,
  ): Promise<Record<string, unknown>> {
    const bearer = auth ? token : null;
    const headers: Record<string, string> = { "X-Starforge-Protocol": "1" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        credentials: "same-origin",
        cache: "no-store",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ControlRequestError(0, "UNAVAILABLE", "控制面暂时不可达");
    }
    try {
      return await readSuccess(response);
    } catch (error) {
      if (cookieFallback && bearer && error instanceof ControlRequestError && error.status === 401) {
        remember(null);
        return request(method, path, body, true, false);
      }
      throw error;
    }
  }

  async function issue(path: "/api/v1/auth/register" | "/api/v1/auth/login", email: string, password: string): Promise<ControlSessionReceipt> {
    const parsed = await request("POST", path, { email: email.trim(), password }, false, false);
    const receipt = parseSession(parsed);
    remember(receipt.session.token);
    return receipt;
  }

  return {
    token: () => token,
    register(email: string, password: string): Promise<ControlSessionReceipt> {
      return issue("/api/v1/auth/register", email, password);
    },
    login(email: string, password: string): Promise<ControlSessionReceipt> {
      return issue("/api/v1/auth/login", email, password);
    },
    async logout(): Promise<void> {
      await request("POST", "/api/v1/auth/logout", undefined, true, true);
      remember(null);
    },
    async current(): Promise<ControlAccount> {
      const parsed = await request("GET", "/api/v1/me", undefined, true, true);
      const account = parseAccount(parsed.account, true);
      if (!account) throw new ControlRequestError(200, "INVALID_BODY", "控制面没有返回身份");
      return account;
    },
    async createPairing(origin: string): Promise<ControlPairing> {
      const canonical = controlOrigin(origin);
      if (!canonical) {
        throw new ControlRequestError(400, "INVALID_BODY", "origin 只能是 http 或 https 的源，不能带路径、查询或账号");
      }
      const parsed = await request("POST", "/api/v1/nodes/pairings", { origin: canonical }, true, true);
      const pairing = parsePairing(parsed.pairing);
      if (!pairing) throw new ControlRequestError(200, "INVALID_BODY", "控制面没有返回配对码");
      return pairing;
    },
    async revokePairing(id: string): Promise<void> {
      if (!PAIRING_ID.test(id)) throw new ControlRequestError(404, "NOT_FOUND", "配对不存在");
      await request("POST", `/api/v1/nodes/pairings/${id}/revoke`, undefined, true, true);
    },
  };
}

export type ControlClient = ReturnType<typeof createControlClient>;
