import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { captureObservedProcess } from "../runtime/process-watchdog.ts";

/** OS creation identity, not merely a PID or an application registration token. */
export type ProcessBirth = { birth: string; startedAtMs: number };
let linuxClockTicks: Promise<number | null> | undefined;
const inFlight = new Map<number, Promise<ProcessBirth | null>>();
const waiters: Array<() => void> = [];
let running = 0;
const MAX_PROBES = 4;
function acquireProbeSlot(): Promise<void> {
  if (running < MAX_PROBES) { running++; return Promise.resolve(); }
  return new Promise((resolve) => waiters.push(resolve));
}
function releaseProbeSlot(): void {
  const next = waiters.shift();
  if (next) next(); else running--;
}

function validBirth(value: unknown): value is ProcessBirth {
  const candidate = value as Partial<ProcessBirth> | null;
  return Boolean(candidate && typeof candidate.birth === "string" && candidate.birth.length > 0
    && typeof candidate.startedAtMs === "number" && Number.isFinite(candidate.startedAtMs) && candidate.startedAtMs > 0);
}

async function readWindowsBirth(pid: number): Promise<ProcessBirth | null> {
  const executable = process.env.SystemRoot
    ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
  // pid is validated as an integer before interpolation; never interpolate command text from user input.
  // Ticks are emitted as a string because .NET's 64-bit count exceeds JavaScript's exact integer range.
  const script = `$ErrorActionPreference = 'Stop'; $started = (Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime(); `
    + `@{ birth = 'windows:' + $started.Ticks.ToString([System.Globalization.CultureInfo]::InvariantCulture); `
    + `startedAtMs = ([DateTimeOffset]$started).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress`;
  const output = await captureObservedProcess(executable,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { timeoutMs: 5_000 });
  const value: unknown = JSON.parse(output.stdout.trim().replace(/^\uFEFF/u, ""));
  return validBirth(value) ? value : null;
}

async function clockTicks(): Promise<number | null> {
  linuxClockTicks ??= captureObservedProcess("getconf", ["CLK_TCK"], { timeoutMs: 5_000 })
    .then(({ stdout }) => {
      const n = Number(stdout.trim());
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    }).catch(() => null);
  return linuxClockTicks;
}

async function readLinuxBirth(pid: number): Promise<ProcessBirth | null> {
  const [stat, systemStat, bootId, ticksPerSecond] = await Promise.all([
    readFile(`/proc/${pid}/stat`, "utf8"), readFile("/proc/stat", "utf8"),
    readFile("/proc/sys/kernel/random/boot_id", "utf8"), clockTicks(),
  ]);
  // comm is parenthesized and may itself contain spaces or ')'; fields after its final ')' start at field 3.
  const close = stat.lastIndexOf(")");
  if (close < 0 || ticksPerSecond === null) return null;
  const startTicksText = stat.slice(close + 1).trim().split(/\s+/u)[19]; // field 22: starttime
  const startTicks = Number(startTicksText), bootSeconds = Number(/^btime\s+(\d+)$/mu.exec(systemStat)?.[1]);
  const boot = bootId.trim();
  if (!/^\d+$/u.test(startTicksText ?? "") || !Number.isSafeInteger(startTicks) || startTicks < 0
    || !Number.isSafeInteger(bootSeconds) || bootSeconds <= 0 || !/^[\da-f-]+$/iu.test(boot)) return null;
  return { birth: `linux:${boot}:${startTicksText}`, startedAtMs: bootSeconds * 1000 + startTicks * 1000 / ticksPerSecond };
}

/** Read-only, asynchronous, bounded at five seconds per OS command; unknown is never proof of death. */
export function readProcessBirth(pid: number): Promise<ProcessBirth | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve(null);
  const existing = inFlight.get(pid);
  if (existing) return existing;
  const pending = Promise.resolve().then(async () => {
    await acquireProbeSlot();
    try {
      if (process.platform === "win32") return await readWindowsBirth(pid);
      if (process.platform === "linux") return await readLinuxBirth(pid);
      return null;
    } catch { return null; } // Exit races, access denied and timeout require conservative handling by the caller.
    finally { releaseProbeSlot(); }
  }).finally(() => { if (inFlight.get(pid) === pending) inFlight.delete(pid); });
  inFlight.set(pid, pending);
  return pending;
}

/** false is positive evidence of PID reuse; unknown must not release a live execution lease. */
export function birthMatches(
  expectedBirth: string | null,
  registeredAt: number,
  observed: ProcessBirth | null,
): boolean | "unknown" {
  if (!validBirth(observed)) return "unknown";
  if (expectedBirth?.trim()) return expectedBirth === observed.birth;
  // Legacy registration has no exact birth identity. A process born after that registration cannot own it.
  if (Number.isFinite(registeredAt) && registeredAt > 0 && observed.startedAtMs > registeredAt) return false;
  return "unknown";
}
