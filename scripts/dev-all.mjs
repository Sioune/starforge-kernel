/** 一条命令同时起内核 API 与前端开发服务器 */
import { spawn } from "node:child_process";

// Development must not contend with the production browser workers. A developer
// can opt in explicitly, but the default uses separate CDP ports and profiles.
const childEnv = {
  ...process.env,
  KERNEL_JIMENG_AUTO_TAKEOVER: process.env.KERNEL_JIMENG_AUTO_TAKEOVER ?? "0",
  KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: process.env.KERNEL_DISTRIBUTION_AUTOMATION_ENABLED ?? "0",
  KERNEL_JIMENG_CDP_PORT: process.env.KERNEL_JIMENG_CDP_PORT ?? "9322",
  KERNEL_JIMENG_PROFILE_A: process.env.KERNEL_JIMENG_PROFILE_A ?? "chrome-profile-dev-a",
  KERNEL_JIMENG_PROFILE_B: process.env.KERNEL_JIMENG_PROFILE_B ?? "chrome-profile-dev-b",
  KERNEL_KUAISHOU_CDP_PORT: process.env.KERNEL_KUAISHOU_CDP_PORT ?? "9331",
  KERNEL_KUAISHOU_PROFILE: process.env.KERNEL_KUAISHOU_PROFILE ?? "data\\browser-profiles\\dev-kuaishou",
  KERNEL_XIAOHONGSHU_CDP_PORT: process.env.KERNEL_XIAOHONGSHU_CDP_PORT ?? "9341",
  KERNEL_XIAOHONGSHU_PROFILE: process.env.KERNEL_XIAOHONGSHU_PROFILE ?? "data\\browser-profiles\\dev-xiaohongshu",
  KERNEL_DOUYIN_CDP_PORT: process.env.KERNEL_DOUYIN_CDP_PORT ?? "9351",
  KERNEL_DOUYIN_PROFILE_ROOT: process.env.KERNEL_DOUYIN_PROFILE_ROOT ?? "data\\browser-profiles\\dev-douyin",
  KERNEL_BILIBILI_CDP_PORT: process.env.KERNEL_BILIBILI_CDP_PORT ?? "9361",
  KERNEL_BILIBILI_PROFILE_ROOT: process.env.KERNEL_BILIBILI_PROFILE_ROOT ?? "data\\browser-profiles\\dev-bilibili",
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
