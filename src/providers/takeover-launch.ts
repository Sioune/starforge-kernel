import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { bindJimengTakeoverProcess, finishJimengTakeover, type TakeoverReservation } from "./takeover-owner.ts";

type Outcome = { exitCode: number | null; error?: string };
type Dependencies = {
  spawn: () => ChildProcessWithoutNullStreams;
  isCurrent: () => boolean;
  bind?: typeof bindJimengTakeoverProcess;
  finish?: typeof finishJimengTakeover;
  onFinished?: (outcome: Outcome) => void;
  onOutput?: (text: string, stderr: boolean) => void;
  onError?: (error: unknown) => void;
};

/** Own the entire reserved -> spawned -> bound -> READY lifecycle. A live child
 * is never released on an error event: only close (or later OS recovery) releases
 * its slot. Before READY, closing stdin makes even a failed kill harmless. */
export async function launchReservedJimengTakeover(reservation: TakeoverReservation, deps: Dependencies): Promise<boolean> {
  let child: ChildProcessWithoutNullStreams | undefined;
  let closed = false, ready = false;
  let launchError: string | undefined;
  let stderrTail = "";
  const report = (error: unknown) => { try { deps.onError?.(error); } catch { /* logging cannot change ownership */ } };
  const finish = (code: number | null) => {
    const structuredErrors = stderrTail.match(/\{\s*"ok"\s*:\s*false,\s*"error"\s*:\s*"(?:\\.|[^"\\])*"\s*\}/g);
    let controllerError: string | undefined;
    try { if (structuredErrors?.length) controllerError = String(JSON.parse(structuredErrors.at(-1)!).error).slice(0, 1200); } catch {}
    const error = launchError ?? (!ready ? "接管进程在READY握手前退出，未启动网页执行"
      : code !== 0 ? controllerError ?? `接管进程异常退出（代码 ${code ?? "未知"}）` : undefined);
    const outcome: Outcome = { exitCode: launchError || !ready ? null : code, ...(error ? { error } : {}) };
    try {
      if ((deps.finish ?? finishJimengTakeover)(reservation, outcome)) deps.onFinished?.(outcome);
    } catch (error) { report(error); } // OS-death recovery remains authoritative if persistence failed.
  };
  try {
    if (!deps.isCurrent()) throw new Error("原任务已暂停、取消、换位或不可接管，未启动控制器");
    child = deps.spawn(); // synchronous configuration/spawn failures also settle the reservation
    child.on("error", error => { launchError = error.message; report(error); });
    child.on("close", code => { closed = true; finish(code); });
    child.stdin.on("error", error => { launchError = error.message; report(error); });
    for (const [stream, stderr] of [[child.stdout, false], [child.stderr, true]] as const) {
      stream.on("data", chunk => {
        if (stderr) stderrTail = (stderrTail + String(chunk)).slice(-16384);
        try { deps.onOutput?.(String(chunk).trim(), stderr); } catch (error) { report(error); }
      });
    }
    if (!child.pid) throw new Error("没有取得接管子进程ID");
    const binding = await (deps.bind ?? bindJimengTakeoverProcess)(reservation, child.pid);
    if (closed) return false;
    if (!binding.ok) throw new Error(binding.reason);
    if (!deps.isCurrent()) throw new Error("绑定期间原任务已变化，不发送READY握手");
    child.stdin.end(binding.startupLine);
    ready = true;
    return true;
  } catch (error) {
    launchError = error instanceof Error ? error.message : String(error);
    report(error);
    if (!child) finish(null);
    else if (!closed) {
      try { child.stdin.end(); } catch (error) { report(error); }
      try { child.kill(); } catch (error) { report(error); }
      // Do not release a PID that may still be alive. The close listener or OS
      // recovery settles it, even if cancellation or kill failed during binding.
    }
    return false;
  }
}
