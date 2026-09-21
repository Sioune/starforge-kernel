/** 一条命令同时起内核 API 与前端开发服务器 */
import { spawn } from "node:child_process";

// Development must not contend with the production browser workers. A developer
// can opt in explicitly, but the default uses separate CDP ports and profiles.
const childEnv = {
  ...process.env,
  KERNEL_JIMENG_AUTO_TAKEOVER: process.env.KERNEL_JIMENG_AUTO_TAKEOVER ?? "0",
  KERNEL_JIMENG_CDP_PORT: process.env.KERNEL_JIMENG_CDP_PORT ?? "9322",
  KERNEL_JIMENG_PROFILE_A: process.env.KERNEL_JIMENG_PROFILE_A ?? "chrome-profile-dev-a",
  KERNEL_JIMENG_PROFILE_B: process.env.KERNEL_JIMENG_PROFILE_B ?? "chrome-profile-dev-b",
};

const children = [];
function start(name, command, args) {
  const child = spawn(command, args, {
    stdio: "inherit",
    shell: process.platform === "win32",
    env: childEnv,
  });
  children.push(child);
  child.on("exit", (code) => {
    console.log(`[dev-all] ${name} 退出，代码 ${code}`);
    shutdown();
  });
}
function shutdown() {
  for (const child of children) {
    if (!child.killed) child.kill();
  }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

start("api", "node", ["--watch", "src/server.ts"]);
start("web", "npx", ["vite"]);
