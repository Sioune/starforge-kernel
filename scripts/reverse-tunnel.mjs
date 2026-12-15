#!/usr/bin/env node
/**
 * 反向 SSH 隧道守护：把本机内核（127.0.0.1:8788）映射到服务器 Docker 网桥上的内网地址，
 * 页面容器直接反代那个地址。地址永久固定，不依赖第三方隧道服务。
 *
 * 用法：
 *   node scripts/reverse-tunnel.mjs run      守护运行（登录启动项/看门狗调用；已有实例会直接退出）
 *   node scripts/reverse-tunnel.mjs status   查看状态
 *   node scripts/reverse-tunnel.mjs stop     停止守护（不停止内核）
 *
 * 状态与日志：C:\Starforge\shared\state\reverse-tunnel.json、C:\Starforge\shared\logs\reverse-tunnel.log
 * 可用环境变量覆盖：KERNEL_REVERSE_HOST / KERNEL_REVERSE_USER / KERNEL_REVERSE_KEY /
 *   KERNEL_REVERSE_BIND / KERNEL_REVERSE_LOCAL_PORT / KERNEL_REVERSE_KNOWN_HOSTS
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

const SHARED = "C:\\Starforge\\shared";
const STATE_FILE = join(SHARED, "state", "reverse-tunnel.json");
const LOG_FILE = join(SHARED, "logs", "reverse-tunnel.log");
const SSH = "C:\\Windows\\System32\\OpenSSH\\ssh.exe";
const HOST = process.env.KERNEL_REVERSE_HOST ?? "3.70.172.160";
const USER = process.env.KERNEL_REVERSE_USER ?? "ubuntu";
const KEY = process.env.KERNEL_REVERSE_KEY ?? join(SHARED, "ssh", "semgravio-eu-1.pem");
const KNOWN_HOSTS = process.env.KERNEL_REVERSE_KNOWN_HOSTS ?? join(SHARED, "ssh", "known_hosts");
const BIND = process.env.KERNEL_REVERSE_BIND ?? "172.18.0.1:18788";
const LOCAL_PORT = process.env.KERNEL_REVERSE_LOCAL_PORT ?? "8788";
const MARKER = "reverse-tunnel.mjs";
const RETRY_MS = 5000;
const HEALTH_EVERY_MS = 60_000;

mkdirSync(dirname(LOG_FILE), { recursive: true });
mkdirSync(dirname(STATE_FILE), { recursive: true });

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  appendFileSync(LOG_FILE, line + "\n");
  console.log(line);
}

function readState() {
  try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { return {}; }
}

function saveState(patch) {
  const next = { ...readState(), ...patch, updatedAt: new Date().toISOString() };
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  renameSync(tmp, STATE_FILE);
}

const TUNNEL_MARKER = `-R ${BIND}`;
function isOurProcess(pid, marker = MARKER) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  const result = spawnSync("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`],
    { encoding: "utf8", windowsHide: true });
  return String(result.stdout ?? "").includes(marker);
}

const daemonPid = () => {
  const pid = Number(readState().daemon);
  return pid && pid !== process.pid && isOurProcess(pid) ? pid : 0;
};

function kernelHealthy() {
  try {
    const result = spawnSync("C:\\Windows\\System32\\curl.exe", ["-s", "-m", "5", "-o", "NUL", "-w", "%{http_code}", `http://127.0.0.1:${LOCAL_PORT}/api/health`], { encoding: "utf8", windowsHide: true });
    return String(result.stdout ?? "").trim() === "200";
  } catch { return false; }
}

if (process.argv[2] === "status") {
  const daemon = daemonPid();
  console.log(`反向隧道守护：${daemon ? `运行中（PID ${daemon}）` : "没有运行"}`);
  const state = readState();
  console.log(`隧道进程：${state.tunnel && isOurProcess(state.tunnel, TUNNEL_MARKER) ? `运行中（PID ${state.tunnel}）` : "没有运行"}`);
  console.log(`映射：服务器 ${BIND} → 本机 127.0.0.1:${LOCAL_PORT}`);
  console.log(`本机内核：${kernelHealthy() ? "健康" : "不可用"}`);
  process.exit(0);
}

if (process.argv[2] === "stop") {
  const state = readState();
  for (const [pid, marker] of [[state.daemon, MARKER], [state.tunnel, TUNNEL_MARKER]]) {
    if (pid && isOurProcess(pid, marker)) spawnSync("C:\\Windows\\System32\\taskkill.exe", ["/PID", String(pid), "/F"], { windowsHide: true });
  }
  console.log("反向隧道守护已停止（内核不受影响）");
  process.exit(0);
}

// run：单实例守护
const running = daemonPid();
if (running) {
  console.log(`反向隧道守护已经在运行（PID ${running}）`);
  process.exit(0);
}

if (!existsSync(KEY)) { console.error(`找不到密钥：${KEY}`); process.exit(1); }
if (!existsSync(KNOWN_HOSTS)) { console.error(`找不到 known_hosts：${KNOWN_HOSTS}`); process.exit(1); }

log(`守护进程启动（PID ${process.pid}）：${BIND} → 127.0.0.1:${LOCAL_PORT}`);
// 上一个守护异常结束时 ssh 可能还占着远端端口：先清掉，避免新隧道绑定失败
const staleTunnel = Number(readState().tunnel);
if (staleTunnel && isOurProcess(staleTunnel, TUNNEL_MARKER)) {
  spawnSync("C:\\Windows\\System32\\taskkill.exe", ["/PID", String(staleTunnel), "/F"], { windowsHide: true });
  log(`结束了上一个守护留下的隧道进程（PID ${staleTunnel}）`);
}
saveState({ daemon: process.pid, tunnel: null });

let tunnel = null;
let stopping = false;

/** 上一次隧道异常断开时，服务端的 sshd 可能仍占着远端端口，新隧道会一直报
 * remote port forwarding failed。用第二条 SSH 清掉那个残留监听者再重试。 */
function cleanupStaleForward() {
  const result = spawnSync(SSH, [
    "-i", KEY, "-o", "BatchMode=yes", "-o", `UserKnownHostsFile=${KNOWN_HOSTS}`,
    "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=10",
    `${USER}@${HOST}`,
    `for p in $(sudo -n ss -ltnp 2>/dev/null | grep '${BIND}' | grep -o 'pid=[0-9]*' | cut -d= -f2); do sudo -n kill $p 2>/dev/null || true; done; true`,
  ], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
  log(`清理远端残留转发：${String(result.stdout ?? "").trim().slice(0, 200) || "完成"}`);
}

function startTunnel() {
  if (stopping) return;
  if (!kernelHealthy()) log("本机内核暂不可用，仍然建立映射（内核恢复后自动可用）");
  tunnel = spawn(SSH, [
    "-C",
    "-i", KEY,
    "-o", "BatchMode=yes",
    "-o", `UserKnownHostsFile=${KNOWN_HOSTS}`,
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-N",
    "-R", `${BIND}:127.0.0.1:${LOCAL_PORT}`,
    `${USER}@${HOST}`,
  ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });

  let output = "";
  const collect = chunk => { output = `${output}${chunk}`.slice(-4000); };
  tunnel.stdout?.on("data", collect);
  tunnel.stderr?.on("data", collect);
  tunnel.on("error", error => log(`启动 ssh 失败：${error.message}`));
  tunnel.on("exit", code => {
    if (stopping) return;
    saveState({ tunnel: null });
    log(`隧道进程退出（退出码 ${code ?? "unknown"}）：${output.trim().split("\n").slice(-2).join(" | ")}；${RETRY_MS / 1000}s 后重连`);
    if (/remote port forwarding failed/iu.test(output)) {
      try { cleanupStaleForward(); } catch (error) { log(`清理远端残留转发失败：${error.message}`); }
    }
    setTimeout(startTunnel, RETRY_MS);
  });
  saveState({ tunnel: tunnel.pid });
  log(`已建立映射（ssh PID ${tunnel.pid}）`);
}

startTunnel();

// 定期体检：本机内核长时间不可用时只记日志；ssh 进程没了由 exit 处理
setInterval(() => {
  if (stopping) return;
  if (!tunnel || tunnel.exitCode !== null) return;
  if (!kernelHealthy()) log("本机内核 60s 内不可用（映射保留，内核恢复后自动可用）");
}, HEALTH_EVERY_MS);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopping = true;
    try { tunnel?.kill(); } catch { /* 已退出 */ }
    saveState({ daemon: null, tunnel: null });
    process.exit(0);
  });
}
