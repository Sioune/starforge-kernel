import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { codexRuntimeEnv } from "./codex-runtime-env.ts";

// This legacy absence proof is intentionally restricted to the deployed, audited
// 0.159.2 binary. A different runtime needs its own positive lifecycle evidence.
export const CODEX_TEXT_QUIESCENCE_EXECUTABLE_SHA256 = "34549ded6e2aee87c911c62d025e52e26c488683d0f489cd68f756baef1a6df6";
const SHA256 = /^[a-f0-9]{64}$/u;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const canonical = (value: string) => process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value);

export type CodexTextQuiescenceBinding = { jobId: string; attempt: number; executableKey: string };
export type CodexTextQuiescenceProof = CodexTextQuiescenceBinding & {
  version: 1; executableSha256: string; runtimeEnvironmentUnchanged: true; observedAt: string; inventoryDigest: string;
};
export type CodexTextQuiescenceError = "INELIGIBLE" | "RUNTIME_UNAVAILABLE" | "RUNTIME_CHANGED"
  | "INVENTORY_UNKNOWN" | "NATIVE_EXECUTION_PRESENT" | "PROOF_EXPIRED";
export type CodexTextQuiescenceResult = { ok: true; proof: CodexTextQuiescenceProof }
  | { ok: false; code: CodexTextQuiescenceError };

/** Eligibility is necessary, never sufficient: settled means iterator cleanup,
 * not native process exit. Only the separate OS absence proof supplies that. */
export function codexTextTimeoutQuiescenceEligible(error: unknown): boolean {
  const failure = record(error), execution = record(record(failure?.raw)?.codexTextExecution);
  if (failure?.code !== "CODEX_TIMEOUT" || execution?.version !== 1 || execution.attemptCount !== 1
    || !Array.isArray(execution.attempts) || execution.attempts.length !== 1) return false;
  const attempt = record(execution.attempts[0]);
  return Boolean(attempt && attempt.attempt === 1 && attempt.status === "aborted" && attempt.streamSettled === true
    && attempt.noOutput === true && attempt.assistantItems === 0 && attempt.reasoningItems === 0
    && attempt.toolItems === 0 && attempt.unknownEvents === 0 && attempt.executableMode === "explicit"
    && typeof attempt.executableKey === "string" && SHA256.test(attempt.executableKey)
    && typeof attempt.threadId === "string" && /^[a-z0-9-]{1,200}$/iu.test(attempt.threadId)
    && (attempt.terminalCode === null || attempt.terminalCode === "INTERRUPTED")
    && ["UNKNOWN", "INTERRUPTED"].includes(String(attempt.executionCode))
    && typeof attempt.otherItems === "number" && Number.isSafeInteger(attempt.otherItems) && attempt.otherItems >= 0
    && Array.isArray(attempt.reconnectCodes) && attempt.reconnectCodes.every(code => code === "UNKNOWN" || code === "INTERRUPTED"));
}

/** Pure persisted binding check. The caller must also recheck the original job,
 * attempt, owner, source and lack of another active execution at consumption. */
export function codexTextQuiescenceProofMatches(proof: unknown, binding: CodexTextQuiescenceBinding): proof is CodexTextQuiescenceProof {
  const value = record(proof);
  return Boolean(value && value.version === 1 && typeof binding.jobId === "string" && /^[\w-]{1,200}$/u.test(binding.jobId)
    && positive(binding.attempt) && SHA256.test(binding.executableKey)
    && value.jobId === binding.jobId && value.attempt === binding.attempt && value.executableKey === binding.executableKey
    && value.executableSha256 === CODEX_TEXT_QUIESCENCE_EXECUTABLE_SHA256
    && value.runtimeEnvironmentUnchanged === true
    && typeof value.inventoryDigest === "string" && SHA256.test(value.inventoryDigest)
    && typeof value.observedAt === "string" && Number.isFinite(Date.parse(value.observedAt)));
}

/** Only admission uses this short freshness window. An already committed,
 * same-execution receipt does not claim that all future Codex work is absent. */
export function verifyCodexTextQuiescenceProof(proof: unknown, binding: CodexTextQuiescenceBinding,
  options: { now?: number; maxAgeMs?: number } = {}): proof is CodexTextQuiescenceProof {
  if (!codexTextQuiescenceProofMatches(proof, binding)) return false;
  const age = (options.now ?? Date.now()) - Date.parse(proof.observedAt), maximum = options.maxAgeMs ?? 5_000;
  return maximum > 0 && (maximum === Infinity || Number.isFinite(maximum) && maximum <= 30_000) && age >= 0 && age <= maximum;
}

export function codexTextQuiescenceRuntimeEnvironmentKey(env: NodeJS.ProcessEnv = process.env): string | null {
  try { return digest(Object.entries(codexRuntimeEnv(env) ?? env).filter((entry): entry is [string, string] => entry[1] !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))); }
  catch { return null; }
}

type FileIdentity = { physical: string; sha256: string; state: string };
async function fileIdentity(path: string, signal: AbortSignal): Promise<FileIdentity> {
  if (!isAbsolute(path)) throw new Error("unavailable");
  const physical = canonical(await realpath(path)), handle = await open(path, "r");
  try {
    const before = await handle.stat(), state = (value: typeof before) => JSON.stringify([value.dev, value.ino, value.size, value.mtimeMs, value.ctimeMs]);
    if (!before.isFile() || before.size <= 0 || before.size > 512 * 1024 * 1024) throw new Error("unavailable");
    const hash = createHash("sha256"); let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
      bytes += chunk.length; if (bytes > before.size) throw new Error("changed"); hash.update(chunk);
    }
    const after = await handle.stat();
    if (bytes !== before.size || state(before) !== state(after) || state(after) !== state(await stat(path))
      || canonical(await realpath(path)) !== physical) throw new Error("changed");
    return { physical, sha256: hash.digest("hex"), state: state(after) };
  } finally { await handle.close(); }
}

// No CommandLine, auth, environment, prompt or content is queried or emitted.
const INVENTORY_SCRIPT = `$ErrorActionPreference='Stop';[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);$OutputEncoding=[Console]::OutputEncoding;$rows=@(Get-CimInstance Win32_Process -Filter "Name='codex.exe'" -ErrorAction Stop | ForEach-Object { [pscustomobject]@{pid=[int]$_.ProcessId;name=[string]$_.Name;executablePath=$_.ExecutablePath} });[pscustomobject]@{version=1;complete=$true;processes=$rows}|ConvertTo-Json -Depth 4 -Compress`;
export function readCodexTextProcessInventory(powershell: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<unknown> {
  return new Promise((resolveValue, reject) => execFile(powershell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", INVENTORY_SCRIPT],
    { windowsHide: true, timeout: 6_000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8", env, signal }, (error, stdout) => {
      if (error) { reject(new Error("inventory unavailable")); return; }
      try { resolveValue(JSON.parse(stdout.replace(/^\uFEFF/u, "").trim())); }
      catch { reject(new Error("inventory malformed")); }
    }));
}

/** Complete all-system list, including orphan processes. Unreadable paths are
 * unknown, never proof of absence. Different known physical binaries are safe
 * to distinguish from this specific already-settled managed invocation. */
export async function inspectCodexTextProcessInventory(value: unknown, managedPhysical: string,
  canonicalize: (path: string) => Promise<string> = realpath): Promise<{ ok: true; inventoryDigest: string }
    | { ok: false; code: "INVENTORY_UNKNOWN" | "NATIVE_EXECUTION_PRESENT" }> {
  const inventory = record(value);
  if (inventory?.version !== 1 || inventory.complete !== true || !Array.isArray(inventory.processes)
    || inventory.processes.length > 10_000) return { ok: false, code: "INVENTORY_UNKNOWN" };
  const facts: Array<{ pid: number; physical: string }> = [], seen = new Set<number>();
  for (const input of inventory.processes) {
    const row = record(input);
    if (!row || !positive(row.pid) || seen.has(row.pid) || typeof row.name !== "string" || row.name.toLowerCase() !== "codex.exe"
      || typeof row.executablePath !== "string" || !isAbsolute(row.executablePath)) return { ok: false, code: "INVENTORY_UNKNOWN" };
    seen.add(row.pid);
    let physical: string;
    try { physical = canonical(await canonicalize(row.executablePath)); }
    catch { return { ok: false, code: "INVENTORY_UNKNOWN" }; }
    if (physical === canonical(managedPhysical)) return { ok: false, code: "NATIVE_EXECUTION_PRESENT" };
    facts.push({ pid: row.pid, physical });
  }
  return { ok: true, inventoryDigest: digest(facts.sort((a, b) => a.pid - b.pid)) };
}

type ProbeDependencies = {
  environment?: () => NodeJS.ProcessEnv; platform?: NodeJS.Platform; expectedExecutableSha256?: string;
  inventory?: typeof readCodexTextProcessInventory; now?: () => number;
};
/** Dependency factory is for isolated tests. Production uses only the fixed
 * exported probe below, never caller-supplied inventory, path or runtime hash. */
export function createCodexTextQuiescenceProbe(dependencies: ProbeDependencies = {}) {
  return async (binding: CodexTextQuiescenceBinding): Promise<CodexTextQuiescenceResult> => {
    if (!/^[\w-]{1,200}$/u.test(binding.jobId) || !positive(binding.attempt) || !SHA256.test(binding.executableKey))
      return { ok: false, code: "INELIGIBLE" };
    if ((dependencies.platform ?? process.platform) !== "win32") return { ok: false, code: "RUNTIME_UNAVAILABLE" };
    const environment = dependencies.environment ?? (() => process.env), env = { ...environment() }, now = dependencies.now ?? Date.now;
    const executable = env.KERNEL_CODEX_TEXT_EXECUTABLE?.trim(), powershell = env.KERNEL_POWERSHELL_PATH?.trim();
    const environmentKey = codexTextQuiescenceRuntimeEnvironmentKey(env);
    if (!executable || !powershell || !isAbsolute(executable) || basename(executable).toLowerCase() !== "codex.exe"
      || !isAbsolute(powershell) || !environmentKey
      || digest(executable) !== binding.executableKey) return { ok: false, code: "RUNTIME_UNAVAILABLE" };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000); timeout.unref();
    const work = async (): Promise<CodexTextQuiescenceResult> => {
      let before: FileIdentity;
      try {
        if (!(await stat(await realpath(powershell))).isFile()) throw new Error("unavailable");
        before = await fileIdentity(executable, controller.signal);
        if (before.sha256 !== (dependencies.expectedExecutableSha256 ?? CODEX_TEXT_QUIESCENCE_EXECUTABLE_SHA256))
          return { ok: false, code: "RUNTIME_UNAVAILABLE" };
      } catch { return { ok: false, code: "RUNTIME_UNAVAILABLE" }; }
      const observedAt = now();
      let inventory: Awaited<ReturnType<typeof inspectCodexTextProcessInventory>>;
      try { inventory = await inspectCodexTextProcessInventory(await (dependencies.inventory ?? readCodexTextProcessInventory)(powershell,
        codexRuntimeEnv(env) ?? env, controller.signal), before.physical); }
      catch { return { ok: false, code: "INVENTORY_UNKNOWN" }; }
      if (!inventory.ok) return inventory;
      try {
        const after = await fileIdentity(executable, controller.signal);
        if (JSON.stringify(before) !== JSON.stringify(after) || codexTextQuiescenceRuntimeEnvironmentKey(environment()) !== environmentKey)
          return { ok: false, code: "RUNTIME_CHANGED" };
      } catch { return { ok: false, code: "RUNTIME_CHANGED" }; }
      if (now() < observedAt || now() - observedAt > 5_000 || controller.signal.aborted) return { ok: false, code: "PROOF_EXPIRED" };
      return { ok: true, proof: { version: 1, ...binding, executableSha256: before.sha256,
        runtimeEnvironmentUnchanged: true, observedAt: new Date(observedAt).toISOString(), inventoryDigest: inventory.inventoryDigest } };
    };
    try {
      return await Promise.race([work(), new Promise<CodexTextQuiescenceResult>(resolveValue => {
        controller.signal.addEventListener("abort", () => resolveValue({ ok: false, code: "INVENTORY_UNKNOWN" }), { once: true });
      })]);
    } finally { clearTimeout(timeout); }
  };
}

export const probeCodexTextQuiescence = createCodexTextQuiescenceProbe();
