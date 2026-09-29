import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { acquireMediaResources, mediaResourceSnapshot } from "../media-resource-budget.ts";
import { runObservedProcess } from "../process-watchdog.ts";

const [mode, executable, output] = process.argv.slice(2);
const send = (value: unknown) => new Promise<void>(resolve => process.send?.(value, () => resolve()));
const abort = new AbortController();
let command: (() => void) | undefined;
process.on("message", message => {
  if (message === "cancel") abort.abort();
  if (message === "release") command?.();
  if (message === "crash") process.exit(77);
});
try {
  if (mode === "hold" || mode.startsWith("crash-")) {
    const permit = await acquireMediaResources(2);
    if (mode === "crash-spawning") await permit.beginSpawn();
    let pid: number | undefined;
    if (mode === "crash-child") {
      await permit.beginSpawn();
      const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},2500)"],
        { detached: true, windowsHide: true, stdio: "ignore" });
      pid = child.pid!; permit.childStarted(pid); child.unref();
    }
    await send({ event: "held", pid, snapshot: mediaResourceSnapshot() });
    await new Promise<void>(resolve => { command = resolve; });
    permit();
  } else if (mode === "render") {
    let started = false;
    await runObservedProcess(executable, ["-hide_banner", "-loglevel", "error", "-progress", "pipe:1", "-re", "-f", "lavfi", "-i",
      "color=c=blue:s=64x64:r=8:d=0.8", "-threads", "1", "-y", output], {
      timeoutMs: 10000, idleTimeoutMs: 8000, signal: abort.signal,
      onOutput() { if (!started) { started = true; void send({ event: "started", at: Date.now(), snapshot: mediaResourceSnapshot() }); } },
    });
    await send({ event: "rendered", exists: existsSync(output), at: Date.now() });
  } else if (mode === "wait") {
    await runObservedProcess(process.execPath, ["-e", `require('node:fs').writeFileSync(${JSON.stringify(output)},'started')`],
      { timeoutMs: 3000, idleTimeoutMs: 3000, resourceUnits: 2, signal: abort.signal });
    await send({ event: "executed", at: Date.now() });
  }
} catch (e) { await send({ event: "error", code: (e as {code?:string}).code, message: String(e) }); }
process.disconnect?.();
