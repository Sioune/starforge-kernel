/**
 * 远程界面模式：页面托管在外部，执行仍在本机内核。
 *
 * 做三件事：
 *  1) 确认本机内核在运行（/api/health）；
 *  2) 用 cloudflared 建一条临时隧道指向本机内核；
 *  3) 把隧道地址写进静态页面目录的 config.json，页面打开即连回本机。
 *
 * 用法：
 *   node scripts/public-web.mjs --web-dir dist/web
 *   node scripts/public-web.mjs --web-dir dist/web --api http://127.0.0.1:8788
 *
 * 注意：令牌不写进 config.json。请在内核的 production.env 里设置
 *   KERNEL_PUBLIC_TOKEN=<随机长串>
 * 打开外部页面时在「连接执行机」里粘贴同一个令牌。
 */
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith("--") ? process.argv[index + 1] : fallback;
};
const API = arg("--api", `http://127.0.0.1:${process.env.PORT ?? "8788"}`);
const WEB_DIR = resolve(ROOT, arg("--web-dir", join("dist", "web")));
const CLOUDFLARED = resolve(ROOT, process.env.KERNEL_CLOUDFLARED ?? ".tools/cloudflared.exe");
const PROTOCOL = process.env.KERNEL_TUNNEL_PROTOCOL ?? "http2";

try {
  const health = await fetch(`${API}/api/health`, { signal: AbortSignal.timeout(5000) });
  if (!health.ok) throw new Error(String(health.status));
  console.log(`[远程界面] 本机内核在线：${API}`);
} catch (error) {
  console.error(`[远程界面] 本机内核未响应（${API}）：${error instanceof Error ? error.message : error}`);
  process.exit(1);
}

if (!existsSync(join(WEB_DIR, "index.html"))) {
  console.error(`[远程界面] 页面构建产物不存在：${WEB_DIR}；请先运行 npm run build:web`);
  process.exit(1);
}

const tokenConfigured = process.env.KERNEL_PUBLIC_TOKEN || process.env.KERNEL_PUBLIC_ORIGINS;
if (!process.env.KERNEL_PUBLIC_TOKEN) {
  console.warn("[远程界面] 提示：本机内核未设置 KERNEL_PUBLIC_TOKEN，外部页面将无法携带令牌访问。");
}

if (!existsSync(CLOUDFLARED)) {
  console.error(`[远程界面] 找不到 cloudflared：${CLOUDFLARED}`);
  console.error("  安装：winget install Cloudflare.cloudflared，或把 cloudflared.exe 放到 .tools/");
  process.exit(1);
}

console.log(`[远程界面] 建立隧道 → ${API}（协议 ${PROTOCOL}）`);
const child = spawn(CLOUDFLARED, ["tunnel", "--url", API, "--no-autoupdate", "--protocol", PROTOCOL], {
  cwd: resolve(ROOT, ".tools"), windowsHide: true,
});

let written = false;
const handle = chunk => {
  const text = chunk.toString();
  process.stdout.write(text);
  const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
  if (!match || written) return;
  written = true;
  const url = match[0];
  const configPath = join(WEB_DIR, "config.json");
  writeFileSync(configPath, JSON.stringify({ apiBase: url, requireToken: true }, null, 2) + "\n", "utf8");
  console.log(`\n[远程界面] 页面接口地址已写入：${configPath}`);
  console.log(`[远程界面] apiBase = ${url}`);
  console.log("[远程界面] 把该目录上传到静态托管后，打开页面并粘贴 KERNEL_PUBLIC_TOKEN 即可连回本机。");
  if (!tokenConfigured) console.log("[远程界面] 记得先给本机内核设置 KERNEL_PUBLIC_TOKEN 并重启服务。");
};
child.stdout?.on("data", handle);
child.stderr?.on("data", handle);
child.on("exit", code => {
  console.log(`[远程界面] 隧道进程结束（${code}）。注意：临时隧道地址每次启动都会变化，需要重新写入 config.json。`);
});
process.on("SIGINT", () => { child.kill(); process.exit(0); });
