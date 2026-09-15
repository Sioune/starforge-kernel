/** 一条命令同时起内核 API 与前端开发服务器 */
import { spawn } from "node:child_process";

const children = [];
function start(name, command, args) {
  const child = spawn(command, args, { stdio: "inherit", shell: process.platform === "win32" });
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