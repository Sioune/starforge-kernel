import { spawn } from "node:child_process";
import { acquireMediaResources, mediaProcessUnits } from "./media-resource-budget.ts";
import { mediaExecutionContext } from "./media-context.ts";
import { budgetMediaProcessArgs, lowerMediaProcessPriority } from "./media-process-budget.ts";

export class ProcessWatchdogError extends Error {
  code: "PROCESS_TIMEOUT" | "PROCESS_STALLED" | "PROCESS_CANCELLED";
  constructor(code: ProcessWatchdogError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

/** Keep slow media work off the API event loop; only release its slot after the child exits. */
export async function runObservedProcess(executable: string, args: string[], options: {
  timeoutMs: number;
  idleTimeoutMs: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onOutput?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  resourceUnits?: number;
}): Promise<void> {
  args = budgetMediaProcessArgs(executable, args);
  const context = mediaExecutionContext.getStore();
  const signal = context ? AbortSignal.any([context.signal, ...(options.signal ? [options.signal] : [])]) : options.signal;
  const units = options.resourceUnits ?? mediaProcessUnits(executable);
  context?.assertCurrent();
  if (units) context?.phase("waiting_resource");
  // OS identity probes also use this watchdog and can run inside an allocator's
  // async context. They are control work, not budgeted media: keep child fencing
  // but never overwrite the waiting renderer's phase or count a second process.
  const timing = units ? context?.beginProcess?.(executable, units) : undefined;
  let release: Awaited<ReturnType<typeof acquireMediaResources>> | undefined;
  try {
    release = await acquireMediaResources(units, signal);
    timing?.acquired();
    context?.assertCurrent();
    if (units) context?.phase("starting_process");
    options = { ...options, signal };
    await release.beginSpawn();
    context?.assertCurrent();
    await new Promise<void>((resolve, reject) => {
    if (options.signal?.aborted) { reject(new ProcessWatchdogError("PROCESS_CANCELLED", "媒体任务已取消")); return; }
    const child = spawn(executable, args, { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (child.pid) lowerMediaProcessPriority(executable, child.pid);
    let stderr = "";
    let lastOutputAt = Date.now();
    let failure: Error | undefined;
    let releaseChild = () => {};
    try { if (child.pid) { release!.childStarted(child.pid); timing?.started(); if (context) releaseChild = context.childStarted(child.pid); if (units) context?.phase("processing"); } }
    catch (e) { failure = e instanceof Error ? e : new Error(String(e)); child.kill("SIGKILL"); }
    const terminate = (code: ProcessWatchdogError["code"], message: string) => {
      if (failure) return;
      failure = new ProcessWatchdogError(code, message);
      child.kill("SIGKILL");
    };
    const deadline = setTimeout(() => terminate("PROCESS_TIMEOUT", "本地媒体处理超过执行时限，已停止该进程并保留任务检查点"), options.timeoutMs);
    const watchdog = setInterval(() => {
      if (Date.now() - lastOutputAt >= options.idleTimeoutMs)
        terminate("PROCESS_STALLED", "本地媒体处理持续没有进度，已停止该进程并保留任务检查点");
    }, Math.min(1000, Math.max(10, options.idleTimeoutMs / 4)));
    const aborted = () => terminate("PROCESS_CANCELLED", "媒体任务已取消，已停止本地处理进程");
    options.signal?.addEventListener("abort", aborted, { once: true });
    const cleanup = () => { clearTimeout(deadline); clearInterval(watchdog); options.signal?.removeEventListener("abort", aborted); };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      lastOutputAt = Date.now();
      try { options.onOutput?.(chunk); }
      catch (error) {
        failure ??= error instanceof Error ? error : new Error(String(error));
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (chunk: string) => {
      lastOutputAt = Date.now();
      stderr = (stderr + chunk).slice(-8000);
      try { options.onStderr?.(chunk); }
      catch (error) {
        failure ??= error instanceof Error ? error : new Error(String(error));
        child.kill("SIGKILL");
      }
    });
    // Even an error can occur after spawn (for example a failed kill). The slot
    // and child receipt belong to the live process until close, not to its caller.
    child.once("error", (error) => { failure ??= error; });
    child.once("close", (code) => {
      cleanup();
      release!.childExited();
      releaseChild();
      try {
        timing?.finished(failure && /CANCELLED|PAUSED|SUPERSEDED/u.test((failure as { code?: string }).code ?? "")
          ? "cancelled" : failure || code !== 0 ? "failed" : "succeeded");
      } catch (error) { failure ??= error instanceof Error ? error : new Error(String(error)); }
      if (failure) reject(failure);
      else if (code === 0) resolve();
      // Keep the bounded diagnostic buffer: encoder EOF messages can hide an earlier filter failure.
      else reject(new Error(stderr.trim().replace(/\r\n/gu, "\n") || `媒体进程退出码 ${code}`));
    });
    });
    context?.assertCurrent();
  } catch (error) {
    timing?.finished(signal?.aborted || /CANCELLED|PAUSED|SUPERSEDED/u.test((error as { code?: string }).code ?? "") ? "cancelled" : "failed");
    throw error;
  } finally { release?.(); }
}

export async function captureObservedProcess(executable: string, args: string[], options: {
  timeoutMs: number; idleTimeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; onActivity?: () => void;
}): Promise<{ stdout: string; stderr: string }> {
  let stdout = "", stderr = "";
  await runObservedProcess(executable, args, { ...options, idleTimeoutMs: options.idleTimeoutMs ?? options.timeoutMs,
    onOutput(chunk) { stdout = (stdout + chunk).slice(-1_000_000); options.onActivity?.(); },
    onStderr(chunk) { stderr = (stderr + chunk).slice(-1_000_000); options.onActivity?.(); } });
  return { stdout, stderr };
}
