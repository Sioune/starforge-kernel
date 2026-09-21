/**
 * 启动自建图床的公网隧道，并把地址自动写入内核配置。
 *
 * 用法：node scripts/tunnel.mjs
 *
 * 背景：内核自己在 /ref/* 托管参考图，但本机地址对方下载不到，
 * 所以需要一条公网隧道。这里用 cloudflared 的免账号快速隧道。
 *
 * 注意：快速隧道的地址**每次启动都会变**，所以本脚本会把新地址
 * 自动写回 reference-host 配置，不需要手工改。
 * 如果你要固定地址，去看文件末尾的「固定地址方案」。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLOUDFLARED = resolve(ROOT, ".tools/cloudflared.exe");
const LOCAL_API = `http://127.0.0.1:${process.env.PORT ?? "8787"}`;
const API = process.env.KERNEL_API ?? LOCAL_API;
const TARGET = process.env.KERNEL_TUNNEL_TARGET ?? LOCAL_API;
// 部分网络会阻断或限速 QUIC/UDP；HTTP2 走稳定的 TCP 443/7844，更适合长期连接。
const PROTOCOL = process.env.KERNEL_TUNNEL_PROTOCOL ?? "http2";

if (!existsSync(CLOUDFLARED)) {
  console.error(`找不到 cloudflared：${CLOUDFLARED}`);
  console.error("请先下载免安装版到该路径，或用 winget install Cloudflare.cloudflared");
  process.exit(1);
}

// 先确认内核在跑
try {
  const health = await fetch(`${API}/api/health`, { signal: AbortSignal.timeout(5000) });
  if (!health.ok) throw new Error(String(health.status));
} catch (error) {
  console.error(`内核未响应（${API}）。请先运行 npm run dev:all。`);
  process.exit(1);
}

console.log(`[隧道] 正在建立 Cloudflare 快速隧道（协议：${PROTOCOL}）…`);
const child = spawn(CLOUDFLARED, ["tunnel", "--url", TARGET, "--no-autoupdate", "--protocol", PROTOCOL], {
  cwd: resolve(ROOT, ".tools"),
  windowsHide: true,
});

let published = "";
const handle = (chunk) => {
  const text = chunk.toString();
  process.stdout.write(text);
  const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
  if (match && !published) {
    published = match[0];
    applyUrl(published);
  }
};

async function applyUrl(url) {
  try {
    const res = await fetch(`${API}/api/reference-host`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ adapter: "self", publicBaseUrl: url }),
    });
    const parsed = await res.json();
    if (!res.ok) throw new Error(JSON.stringify(parsed).slice(0, 200));
    console.log(`\n[隧道] 公网地址：${url}`);
    console.log("[隧道] 已写入内核配置（adapter=self）");

    // 隧道刚建好时边缘节点还没接通，立刻自检必然失败。
    // 这里等到公网真正可达为止（最多约 60 秒），再跑自检。
    let reachable = false;
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      try {
        const ping = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(8000) });
        if (ping.ok) { reachable = true; break; }
      } catch {
        // 还没接通，继续等
      }
      process.stdout.write(`\r[隧道] 等待公网接通… ${attempt}/12`);
      await new Promise((r) => setTimeout(r, 5000));
    }
    process.stdout.write("\r" + " ".repeat(40) + "\r");

    if (!reachable) {
      console.error("[隧道] 公网地址 60 秒内仍不可达。地址已写入配置，但暂时不能用于生成。");
      console.error("[隧道] 常见原因：本地网络限制出站、隧道被中断。可重跑本脚本换一条隧道。");
      return;
    }
    console.log("[隧道] 公网已接通，开始自检…");

    const probe = await fetch(`${API}/api/reference-host/probe`, { method: "POST" });
    const pv = await probe.json();
    if (pv.result?.ok) {
      console.log(`[隧道] 自检通过 ✅  示例直链：${pv.result.url}`);
      console.log("\n[隧道] 自建图床已可用。保持本窗口运行；Ctrl+C 停止。");
    } else {
      console.error(`[隧道] 自检失败：${pv.result?.error?.message ?? "未知错误"}`);
    }
  } catch (error) {
    console.error(`[隧道] 写入配置失败：${String(error)}`);
  }
}

child.stdout.on("data", handle);
child.stderr.on("data", handle);
child.on("exit", (code) => {
  console.log(`\n[隧道] cloudflared 退出（代码 ${code}）`);
  process.exit(code ?? 0);
});
process.on("SIGINT", () => {
  child.kill();
  process.exit(0);
});

/**
 * 固定地址方案（以后需要时用）：
 *   1. cloudflared tunnel login
 *   2. cloudflared tunnel create starforge-ref
 *   3. cloudflared tunnel route dns starforge-ref ref.你的域名.com
 *   4. cloudflared tunnel run --url http://localhost:<PORT> starforge-ref
 * 然后把 publicBaseUrl 固定成 https://ref.你的域名.com 即可，不再需要本脚本。
 */
