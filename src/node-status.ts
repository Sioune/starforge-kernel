import { createHash, timingSafeEqual } from "node:crypto";
import { accessSync, constants, existsSync } from "node:fs";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import {
  isBackgroundAutomationEnabled,
  isDistributionAutomationEnabled,
  isJimengAutoTakeoverEnabled,
  type RuntimeEnvironment,
} from "./runtime.ts";
import { inspectSystemTools } from "./system-tools.ts";

/** Phase 1 node bridge. Bump only when the status JSON shape changes. */
export const NODE_STATUS_PROTOCOL_VERSION = 1 as const;
/** In-process lease window. The control plane stores its own copy later. */
export const NODE_STATUS_LEASE_TTL_MS = 60_000;
const HEARTBEAT_BODY_LIMIT = 4_096;
const TOOL_CACHE_MS = 30_000;
const NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SPEECH_MODEL = new Set(["unconfigured", "present", "missing"]);
const BOOLEAN_CAPABILITIES = [
  "ffmpeg",
  "ffprobe",
  "python",
  "diskWritable",
  "backgroundAutomation",
  "distributionAutomation",
] as const;

export type SpeechModelPresence = "unconfigured" | "present" | "missing";

export type NodeStatusSnapshot = {
  protocolVersion: typeof NODE_STATUS_PROTOCOL_VERSION;
  nodeId: string | null;
  ok: true;
  at: string;
  lease: {
    refreshedAt: string | null;
    expiresAt: string | null;
    ttlMs: number;
    active: boolean;
  };
  capabilities: {
    ffmpeg: boolean;
    ffprobe: boolean;
    python: boolean;
    speechModel: SpeechModelPresence;
    diskWritable: boolean;
    backgroundAutomation: boolean;
    distributionAutomation: boolean;
    xiaohongshu: "assisted";
    jimeng: {
      autoTakeover: boolean;
      slots: { configured: number; busy: number; free: number };
    };
  };
};

export type NodeToolFlags = Pick<NodeStatusSnapshot["capabilities"], "ffmpeg" | "ffprobe" | "python">;

export type NodeStatusProbes = {
  now?: () => Date;
  tools?: (env: RuntimeEnvironment) => NodeToolFlags;
  speechModel?: (env: RuntimeEnvironment) => SpeechModelPresence;
  diskWritable?: (env: RuntimeEnvironment) => boolean;
  jimengBusySlots?: (env: RuntimeEnvironment, configured: number) => number;
};

export type NodeStatusOptions = {
  /** Read at request time so tests can swap the secret without remounting. */
  env?: RuntimeEnvironment;
  /** Data directory to probe for writability. The path itself is never returned. */
  dataDir?: string;
  probes?: NodeStatusProbes;
};

type Lease = { refreshedAt: string; expiresAt: string };

const UNAUTHORIZED = { ok: false, error: { code: "UNAUTHORIZED", message: "未授权" } };
const INVALID_BODY = {
  ok: false,
  error: { code: "INVALID_BODY", message: "状态心跳只接受布尔或小型枚举能力标志" },
};

/**
 * Opaque label only. A path, cookie, or secret stuffed into KERNEL_NODE_ID
 * becomes null instead of leaving the machine.
 */
export function readNodeId(env: RuntimeEnvironment): string | null {
  const value = env.KERNEL_NODE_ID?.trim() ?? "";
  return NODE_ID_PATTERN.test(value) ? value : null;
}

export function configuredJimengSlotCount(env: RuntimeEnvironment): number {
  const parsed = Number(env.KERNEL_JIMENG_WORKER_COUNT ?? 2);
  if (!Number.isFinite(parsed) || parsed < 1) return 2;
  return Math.min(2, Math.max(1, Math.floor(parsed)));
}

/** Count distinct A/B slots that are actually configured. Never reads profile paths. */
export function busyJimengSlotCount(slots: readonly string[], configured: number): number {
  const allowed = new Set(configured >= 2 ? ["A", "B"] : ["A"]);
  let busy = 0;
  for (const slot of new Set(slots)) if (allowed.has(slot)) busy += 1;
  return Math.min(configured, busy);
}

export function nodeTokenAccepted(authorization: string | undefined, env: RuntimeEnvironment): boolean {
  const expected = env.KERNEL_NODE_TOKEN?.trim() ?? "";
  const provided = bearerToken(authorization);
  const left = createHash("sha256").update(provided, "utf8").digest();
  const right = createHash("sha256").update(expected, "utf8").digest();
  return expected.length > 0 && timingSafeEqual(left, right);
}

/**
 * Shared Phase 1–2 gate. Sets no-store before the token check so both the
 * denial and the later handler keep the same cache header.
 * Returns the Phase 1 401 response, or undefined when the bearer token matches.
 */
export function rejectUnauthorizedNode(c: Context, env: RuntimeEnvironment): Response | undefined {
  c.header("cache-control", "no-store");
  if (nodeTokenAccepted(c.req.header("authorization"), env)) return undefined;
  c.header("www-authenticate", "Bearer");
  return c.json(UNAUTHORIZED, 401);
}

function bearerToken(header: string | undefined): string {
  if (!header || header.length > 1024) return "";
  const match = /^Bearer\s+(\S+)$/iu.exec(header.trim());
  const token = match?.[1] ?? "";
  return token.length > 512 ? "" : token;
}

function finiteSlotCount(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2;
}

/** Heartbeat bodies are optional. Flags are validated and then discarded. */
export function heartbeatBodyAccepted(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => key !== "capabilities")) return false;
  if (body.capabilities === undefined) return true;
  const capabilities = body.capabilities;
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) return false;
  for (const [key, item] of Object.entries(capabilities as Record<string, unknown>)) {
    if ((BOOLEAN_CAPABILITIES as readonly string[]).includes(key)) {
      if (typeof item !== "boolean") return false;
      continue;
    }
    if (key === "speechModel") {
      if (typeof item !== "string" || !SPEECH_MODEL.has(item)) return false;
      continue;
    }
    if (key === "xiaohongshu") {
      if (item !== "assisted") return false;
      continue;
    }
    if (key === "jimeng") {
      if (!jimengCapabilityAccepted(item)) return false;
      continue;
    }
    return false;
  }
  return true;
}

function jimengCapabilityAccepted(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const jimeng = value as Record<string, unknown>;
  for (const [key, item] of Object.entries(jimeng)) {
    if (key === "autoTakeover") {
      if (typeof item !== "boolean") return false;
      continue;
    }
    if (key === "slots") {
      if (!item || typeof item !== "object" || Array.isArray(item)) return false;
      for (const [slotKey, slotValue] of Object.entries(item as Record<string, unknown>)) {
        if (slotKey !== "configured" && slotKey !== "busy" && slotKey !== "free") return false;
        if (!finiteSlotCount(slotValue)) return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

function readProbe<T>(read: () => T, fallback: T): T {
  try { return read(); } catch { return fallback; }
}

function defaultTools(env: RuntimeEnvironment): NodeToolFlags {
  try {
    const tools = inspectSystemTools(env);
    return { ffmpeg: tools.ffmpeg.available, ffprobe: tools.ffprobe.available, python: tools.python.available };
  } catch {
    return { ffmpeg: false, ffprobe: false, python: false };
  }
}

function defaultSpeechModel(env: RuntimeEnvironment): SpeechModelPresence {
  const model = env.KERNEL_SPEECH_MODEL_PATH?.trim();
  if (!model) return "unconfigured";
  try {
    return existsSync(join(model, "model.bin")) ? "present" : "missing";
  } catch {
    return "missing";
  }
}

function defaultDiskWritable(dataDir: string | undefined, env: RuntimeEnvironment): boolean {
  const directory = dataDir ?? env.KERNEL_DATA_DIR?.trim();
  if (!directory) return false;
  try {
    accessSync(directory, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function snapshotStringsAllowed(snapshot: NodeStatusSnapshot): boolean {
  const allowed = new Set<string>(["unconfigured", "present", "missing", "assisted"]);
  if (snapshot.nodeId) allowed.add(snapshot.nodeId);
  const walk = (value: unknown): boolean => {
    if (typeof value === "string") {
      return allowed.has(value) || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value);
    }
    if (typeof value === "boolean" || typeof value === "number" || value === null) return true;
    if (Array.isArray(value) || !value || typeof value !== "object") return false;
    return Object.values(value).every(walk);
  };
  return walk(snapshot);
}

export function buildNodeStatusSnapshot(input: {
  env: RuntimeEnvironment;
  now: Date;
  lease: Lease | null;
  dataDir?: string;
  probes?: NodeStatusProbes;
}): NodeStatusSnapshot | undefined {
  const { env, now, lease, dataDir, probes } = input;
  const configured = configuredJimengSlotCount(env);
  let reportedBusy = 0;
  try {
    reportedBusy = probes?.jimengBusySlots?.(env, configured) ?? 0;
  } catch {
    reportedBusy = configured;
  }
  const busy = Math.min(configured, Math.max(0, Math.floor(Number.isFinite(reportedBusy) ? reportedBusy : configured)));
  const slots = { configured, busy, free: configured - busy };
  const tools = readProbe(() => probes?.tools?.(env) ?? defaultTools(env), { ffmpeg: false, ffprobe: false, python: false });
  const speechModel = readProbe(() => probes?.speechModel?.(env) ?? defaultSpeechModel(env), "missing" as const);
  const diskWritable = readProbe(() => probes?.diskWritable?.(env) ?? defaultDiskWritable(dataDir, env), false);
  const snapshot: NodeStatusSnapshot = {
    protocolVersion: NODE_STATUS_PROTOCOL_VERSION,
    nodeId: readNodeId(env),
    ok: true,
    at: now.toISOString(),
    lease: {
      refreshedAt: lease?.refreshedAt ?? null,
      expiresAt: lease?.expiresAt ?? null,
      ttlMs: NODE_STATUS_LEASE_TTL_MS,
      active: Boolean(lease && Date.parse(lease.expiresAt) > now.getTime()),
    },
    capabilities: {
      ffmpeg: tools.ffmpeg,
      ffprobe: tools.ffprobe,
      python: tools.python,
      speechModel,
      diskWritable,
      backgroundAutomation: isBackgroundAutomationEnabled(env),
      distributionAutomation: isDistributionAutomationEnabled(env),
      xiaohongshu: "assisted",
      jimeng: {
        autoTakeover: isJimengAutoTakeoverEnabled(env),
        slots,
      },
    },
  };
  return snapshotStringsAllowed(snapshot) ? snapshot : undefined;
}

/**
 * Mount token-gated node status on an API app. Paths are `/node/*` so the
 * kernel's `/api` prefix exposes `/api/node/status` only.
 * One shared KERNEL_NODE_TOKEN stands for this machine. Cloud pairing issues
 * a different credential on `/api/v1` and does not replace this local token.
 */
export function mountNodeStatus(app: Hono, options: NodeStatusOptions = {}): void {
  let lease: Lease | null = null;
  let toolCache: { at: number; key: string; flags: NodeToolFlags } | null = null;
  const envOf = () => options.env ?? process.env;
  const nowOf = () => options.probes?.now?.() ?? new Date();
  const probes: NodeStatusProbes = {
    ...options.probes,
    tools: options.probes?.tools ?? ((env) => {
      const key = [env.KERNEL_FFMPEG_PATH, env.KERNEL_FFPROBE_PATH, env.KERNEL_PYTHON_PATH].map((value) => value ?? "").join("\0");
      const now = nowOf().getTime();
      if (toolCache && toolCache.key === key && now - toolCache.at < TOOL_CACHE_MS && now >= toolCache.at) return toolCache.flags;
      const flags = defaultTools(env);
      toolCache = { at: now, key, flags };
      return flags;
    }),
  };

  app.use("/node/*", async (c, next) => {
    const denied = rejectUnauthorizedNode(c, envOf());
    if (denied) return denied;
    await next();
  });

  const respond = (c: Context, refreshed: Lease | null) => {
    try {
      const snapshot = buildNodeStatusSnapshot({
        env: envOf(),
        now: nowOf(),
        lease: refreshed,
        dataDir: options.dataDir,
        probes,
      });
      if (!snapshot) return c.json({ ok: false, error: { code: "STATUS_UNAVAILABLE", message: "节点状态暂不可用" } }, 500);
      return c.json(snapshot);
    } catch {
      return c.json({ ok: false, error: { code: "STATUS_UNAVAILABLE", message: "节点状态暂不可用" } }, 500);
    }
  };

  app.get("/node/status", (c) => respond(c, lease));
  app.post("/node/status", async (c) => {
    const length = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(length) && length > HEARTBEAT_BODY_LIMIT) return c.json(INVALID_BODY, 400);
    let parsed: unknown;
    try {
      const raw = await c.req.text();
      if (raw.length > HEARTBEAT_BODY_LIMIT) return c.json(INVALID_BODY, 400);
      parsed = raw.trim() ? JSON.parse(raw) as unknown : undefined;
    } catch {
      return c.json(INVALID_BODY, 400);
    }
    if (!heartbeatBodyAccepted(parsed)) return c.json(INVALID_BODY, 400);
    const now = nowOf();
    lease = { refreshedAt: now.toISOString(), expiresAt: new Date(now.getTime() + NODE_STATUS_LEASE_TTL_MS).toISOString() };
    return respond(c, lease);
  });
}
