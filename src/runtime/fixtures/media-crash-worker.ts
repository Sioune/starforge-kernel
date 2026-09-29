// Isolated integration-test worker: never points at the application's normal DB.
import { withMediaWork } from "../media-work.ts";
import { mediaExecutionContext } from "../media-context.ts";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";

const stopFile = process.argv[2];
if (!stopFile || !process.env.KERNEL_DATA_DIR?.includes("starforge-media-leases-"))
  throw new Error("media crash fixture requires an isolated test directory");
// Exit without unwinding the active work's finally blocks. Windows child.kill()
// can terminate the process tree, which would not exercise the orphan case.
setInterval(() => { if (existsSync(`${stopFile}.crash`)) process.exit(77); }, 25).unref();
await withMediaWork("crash-fixture", "crash-target", "v1", async () => {
  // Detach only in this test fixture: Windows may tear down attached children
  // together with their parent. We need a real surviving registered process.
  const child = spawn(process.execPath, ["-e", `
    const fs = require('node:fs');
    const timer = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(stopFile)})) { clearInterval(timer); process.exit(0); }
    }, 25);
    setTimeout(() => process.exit(0), 15000).unref();
  `], { detached: true, windowsHide: true, stdio: "ignore" });
  const release = mediaExecutionContext.getStore()!.childStarted(child.pid!);
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => process.stdout.write(`CHILD_READY:${child.pid}\n`));
    child.once("error", reject);
    child.once("close", () => { release(); resolve(); });
  });
});
