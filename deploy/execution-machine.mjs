#!/usr/bin/env node
/**
 * 执行机（Windows，在本机运行）：让「内核 ＋ 隧道」一直在线，并把隧道地址同步到服务器。
 *
 * 用法（在发布目录或仓库的 deploy/ 下；都可以带 --env <环境值文件>，默认 C:\Starforge\shared\production.env）：
 *   node deploy/execution-machine.mjs start    启动：在后台拉起内核和隧道，不开窗口
 *   node deploy/execution-machine.mjs status   看内核、隧道、服务器同步的状态
 *   node deploy/execution-machine.mjs stop     全部停止，并且记住停止状态：登录后也不再自动启动，直到再 start
 *   node deploy/execution-machine.mjs          守护运行本身（登录启动项调用的就是它，一般不用手动运行）
 *
 * 怎么工作：
 *   - 内核的启动、退出后重启、停止，都交给仓库自带的保活进程 scripts/service-supervisor.mjs（见 docs/SERVICE_LIVENESS.md）；
 *     本脚本只确认它在运行，没有心跳就用登录启动项的那个入口把它拉起来，不自己启动或结束内核；
 *   - 隧道是 cloudflared 的临时隧道，指向本机内核。临时隧道的地址在隧道进程每次重启后都会变，
 *     所以每拿到一个新地址就调用 deploy/server.sh upstream <地址>：它先从服务器上验证新地址，通过了才切换并冒烟；
 *   - 每 15 秒检查一次：保活进程没有心跳就拉起；隧道进程退出就重新启动；连续几分钟从外部访问不到就重启隧道。
 *
 * 用到的文件都在环境值文件所在的目录下（默认 C:\Starforge\shared）：service-supervisor.json（保活进程的配置）、
 * state\execution-machine.json（状态）、logs\execution-machine.log 和 logs\tunnel.log（日志）。
 * 这个脚本只认临时隧道的地址（*.trycloudflare.com）；换成固定地址的隧道后不需要它同步。
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import process from "node:process";

const TICK_MS = 15_000; // 检查间隔
const HEARTBEAT_MAX_AGE_MS = 2 * 60_000; // 保活进程的心跳超过这么久没更新，就认为它不在了
const RELAUNCH_GAP_MS = 60_000; // 拉起保活进程之后至少等这么久，再判断它在不在
const TUNNEL_QUICK_EXIT_MS = 30_000; // 隧道启动后这么快就退出多半是连不上：逐次拉长等待再启动，最长 15 分钟
const TUNNEL_PROBE_EVERY = 4; // 每 4 次检查（1 分钟）从外部访问一次隧道地址
const TUNNEL_DEAD_PROBES = 5; // 连续 5 次检查（5 分钟）都访问不到，就重新启动隧道
const ONLINE_CHECK = "https://www.cloudflare.com/cdn-cgi/trace"; // 用来区分「本机断了外网」和「隧道坏了」
const SYNC_TIMEOUT_MS = 10 * 60_000; // 一次同步最长等多久
const SYNC_RETRY_MS = 5 * 60_000; // 同步没有成功时，隔多久再试
const LOG_MAX_BYTES = 5 * 1024 * 1024;

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] && !args[index + 1].startsWith("--") ? args[index + 1] : fallback;
};
const MODE = args.filter((value, index) => !value.startsWith("--") && args[index - 1] !== "--env")[0] ?? "run";
const SELF = fileURLToPath(import.meta.url);

if (MODE === "help") {
  console.log(readFileSync(SELF, "utf8").split("\n").filter(line => line.startsWith(" *")).map(line => line.slice(3).trimEnd()).join("\n"));
  process.exit(0);
}

const ENV_PATH = resolve(arg("--env", process.env.STARFORGE_PRODUCTION_ENV ?? "C:\\Starforge\\shared\\production.env"));
if (!existsSync(ENV_PATH)) {
  console.error(`找不到环境值文件：${ENV_PATH}（用 --env <路径> 指定）`);
  process.exit(1);
}
const config = parseEnv(readFileSync(ENV_PATH, "utf8"));
if (!String(config.KERNEL_DATA_DIR ?? "").trim()) {
  console.error(`${ENV_PATH} 里没有 KERNEL_DATA_DIR：它决定数据目录，也是保活配置、状态和日志所在的目录`);
  process.exit(1);
}
const ROOT = resolve(dirname(SELF), "..");
const API = `http://${config.HOST || "127.0.0.1"}:${Number(config.PORT || 8788)}`;
const SHARED = dirname(resolve(config.KERNEL_DATA_DIR));
const STATE_FILE = join(SHARED, "state", "execution-machine.json");
const SERVICE_CONFIG = join(SHARED, "service-supervisor.json");
const LOG_FILE = join(SHARED, "logs", "execution-machine.log");
const TUNNEL_LOG = join(SHARED, "logs", "tunnel.log");
const CLOUDFLARED = resolve(config.KERNEL_CLOUDFLARED || join(SHARED, "tools", "cloudflared.exe"));
const BASH = [process.env.STARFORGE_BASH, "C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files (x86)\\Git\\bin\\bash.exe"]
  .find(path => path && existsSync(path)) || "bash";
const SUPERVISOR = join(ROOT, "scripts", "service-supervisor.mjs");
const SUPERVISOR_LAUNCHER = join(ROOT, "scripts", "start-production-supervisor.vbs");
// 系统程序用绝对路径：登录启动项启动的进程不继承终端的 PATH
const SYSTEM32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const WSCRIPT = join(SYSTEM32, "wscript.exe");
const POWERSHELL = join(SYSTEM32, "WindowsPowerShell", "v1.0", "powershell.exe");
const TASKKILL = join(SYSTEM32, "taskkill.exe");
const DAEMON_MARKER = "execution-machine.mjs";
// 隧道进程按「程序路径 ＋ 参数」认，不会误伤这台电脑上别的 cloudflared
const TUNNEL_MARKER = `${CLOUDFLARED} tunnel --url ${API}`;
// 临时隧道创建失败时日志里会出现 api.trycloudflare.com；只认真正的随机隧道域名
const TUNNEL_ADDRESS = /https:\/\/(?!(?:api|www)\.)[a-z0-9-]{6,}\.trycloudflare\.com/u;

mkdirSync(join(SHARED, "logs"), { recursive: true });
mkdirSync(join(SHARED, "state"), { recursive: true });

function log(message) {
  const line = `[${new Date().toISOString().replace("T", " ").slice(0, 19)}] ${message}\n`;
  try { appendFileSync(LOG_FILE, line); } catch { /* 日志目录不可写时至少还输出到控制台 */ }
  try { process.stdout.write(line); } catch { /* 没有控制台（登录启动项启动） */ }
}
// 日志超过 5MB 就改名为 .1，另起一份
function rotate(file) {
  try {
    if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.1`);
  } catch { /* 文件还不存在 */ }
}
const readState = () => {
  try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { return {}; }
};
const saveState = patch => {
  try { writeFileSync(STATE_FILE, `${JSON.stringify({ ...readState(), ...patch }, null, 2)}\n`); } catch (error) { log(`写状态文件失败：${error.message}`); }
};

// 进程号在重启之后可能被别的程序复用：动它之前先核对命令行里确实是本脚本启动的那个程序
function isOurs(pid, marker) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  const result = spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command",
    `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  return (result.stdout ?? "").includes(marker);
}
function endProcess(pid, marker) {
  if (!pid || pid === process.pid || !isOurs(pid, marker)) return false;
  spawnSync(TASKKILL, ["/PID", String(pid), "/F"], { windowsHide: true });
  return true;
}
const daemonPid = () => {
  const pid = Number(readState().daemon);
  return pid && pid !== process.pid && isOurs(pid, DAEMON_MARKER) ? pid : 0;
};

async function healthy(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    return response.ok && (await response.json())?.ok === true;
  } catch {
    return false;
  }
}
const online = async () => {
  try {
    return (await fetch(ONLINE_CHECK, { signal: AbortSignal.timeout(10_000) })).ok;
  } catch {
    return false;
  }
};

// 内核保活进程的命令行入口：start、stop 改的是持久状态，status 读状态
function service(action) {
  if (!existsSync(SERVICE_CONFIG)) throw new Error(`找不到 ${SERVICE_CONFIG}`);
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", SUPERVISOR, SERVICE_CONFIG, action],
    { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  if (result.status !== 0) {
    throw new Error(result.error?.message ?? ((result.stderr ?? "").trim().split("\n")[0] || `退出码 ${result.status}`));
  }
  return result.stdout;
}
const kernelState = () => JSON.parse(service("status"));

let tunnel = null;
let tunnelPid = null;
let tunnelUrl = "";
let tunnelStartedAt = 0;
let tunnelRetryAt = 0;
let quickExits = 0;
let tunnelDisabled = false;
let syncedUrl = readState().syncedUrl || "";
let supervisorLaunchedAt = 0;

function launchSupervisor(reason) {
  // 和登录启动项用的是同一个入口：已经有保活进程在运行时，它核对之后会直接退出，不会出现第二个
  const child = spawn(WSCRIPT, ["/B", "/Nologo", SUPERVISOR_LAUNCHER, process.execPath, SERVICE_CONFIG],
    { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", error => log(`拉起内核保活进程失败：${error.message}`));
  child.unref();
  supervisorLaunchedAt = Date.now();
  log(reason);
}

function startTunnel() {
  if (!existsSync(CLOUDFLARED)) {
    log(`找不到 cloudflared：${CLOUDFLARED}（在环境值文件里用 KERNEL_CLOUDFLARED 指定路径）；不再启动隧道`);
    tunnelDisabled = true;
    return;
  }
  rotate(TUNNEL_LOG);
  const child = spawn(CLOUDFLARED, ["tunnel", "--url", API, "--no-autoupdate", "--protocol", "http2"],
    { cwd: dirname(CLOUDFLARED), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  // 隧道地址单独占一行，从 cloudflared 的输出里认出来
  let recent = "";
  const onData = chunk => {
    const text = chunk.toString();
    try { appendFileSync(TUNNEL_LOG, text); } catch { /* 日志目录不可写 */ }
    recent = `${recent}${text}`.slice(-8192);
    const match = TUNNEL_ADDRESS.exec(recent);
    if (match && match[0] !== tunnelUrl) {
      tunnelUrl = match[0];
      log(`隧道地址：${tunnelUrl}`);
      void syncWhenReady();
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("error", error => log(`隧道进程启动失败：${error.message}`));
  child.on("exit", code => {
    // 启动后很快就退出，多半是本机连不上，或者创建临时隧道太频繁被 Cloudflare 限流（429）：
    // 逐次拉长等待再试，最长 15 分钟，免得一直重启刷日志、还把限流时间拖长
    const quickExit = Date.now() - tunnelStartedAt < TUNNEL_QUICK_EXIT_MS;
    quickExits = quickExit ? Math.min(quickExits + 1, 7) : 0;
    tunnelRetryAt = Date.now() + (quickExit ? Math.min(TICK_MS * 2 ** quickExits, 15 * 60_000) : 0);
    log(`隧道进程退出（退出码 ${code ?? "-"}）；原因看 ${TUNNEL_LOG}`);
    if (tunnel === child) tunnel = null;
  });
  tunnel = child;
  tunnelPid = child.pid;
  tunnelStartedAt = Date.now();
  log(`已启动隧道（PID ${child.pid}）→ ${API}`);
}

let syncing = false;
let nextSyncAt = 0;
let waitingForKernel = false;
// 登录时内核和隧道差不多同时启动：隧道地址先到手时，要等本机内核能响应了再同步，否则服务器那边验证不过
async function syncWhenReady() {
  if (syncing || !tunnel || !tunnelUrl || tunnelUrl === syncedUrl || Date.now() < nextSyncAt) return;
  if (!(await healthy(`${API}/api/health`))) {
    if (!waitingForKernel) log("隧道地址已拿到，等本机内核的健康检查通过再同步到服务器");
    waitingForKernel = true;
    return;
  }
  waitingForKernel = false;
  syncTunnel();
}
function syncTunnel() {
  if (syncing || Date.now() < nextSyncAt) return;
  syncing = true;
  const url = tunnelUrl;
  log(`把隧道地址同步到服务器：deploy/server.sh upstream ${url}`);
  let output = "";
  const collect = chunk => { output = `${output}${chunk}`.slice(-1_000_000); };
  const child = spawn(BASH, ["deploy/server.sh", "upstream", url], { cwd: ROOT, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.on("error", error => { output += `\n${error.message}`; });
  const timer = setTimeout(() => child.kill(), SYNC_TIMEOUT_MS);
  child.on("close", code => {
    clearTimeout(timer);
    syncing = false;
    if (output.trim()) {
      try { appendFileSync(LOG_FILE, `${output.trim().split(/\r?\n/u).map(line => `    | ${line}`).join("\n")}\n`); } catch { /* 日志目录不可写 */ }
    }
    if (code === 0) {
      syncedUrl = url;
      nextSyncAt = 0;
      log(url === tunnelUrl ? "服务器已切到这个隧道地址，冒烟通过" : `服务器已切到 ${url}，冒烟通过；隧道地址在这期间又变了，接着同步新的`);
    } else {
      nextSyncAt = Date.now() + SYNC_RETRY_MS;
      log(`同步没有成功（${code ?? "被终止"}），${Math.round(SYNC_RETRY_MS / 60_000)} 分钟后重试；原因见上面 deploy/server.sh 的输出`);
    }
    saveState({ syncedUrl });
  });
}

// 保活进程正常退出时会把 supervisor 这一项清空，所以它为空就是肯定没在运行（光看心跳不行：刚停止完紧接着启动时，
// 上一个保活进程的心跳还新鲜）。它为空之外，还要心跳新鲜——保活进程被强行结束时这一项来不及清空，只能靠心跳发现
const supervisorAlive = kernel => Boolean(kernel.supervisor)
  && Date.now() - Date.parse(kernel.heartbeat?.at ?? "") < HEARTBEAT_MAX_AGE_MS;
const RELAUNCH_REASON = "内核保活进程没有在运行，已拉起";
const STOPPING_REASON = "内核处于维护停止状态，已拉起保活进程：它会结束还在运行的内核，然后自己退出";

let probes = 0;
let deadProbes = 0;
let lastError = "";
let errorCount = 0;
async function tick() {
  const kernel = kernelState();
  errorCount = 0;
  // stop 设下的是维护停止：由保活进程结束内核。保活进程不在（比如刚被结束、还没来得及重新拉起）时就没人来停内核，
  // 所以这里无条件再拉起一次：已经有保活进程在运行时，新拉起的这个核对之后直接退出。
  // 隧道跟着停，本进程退出
  if (kernel.desired?.mode !== "running") {
    launchSupervisor(STOPPING_REASON);
    tunnel?.kill();
    log("内核处于维护停止状态（默认就是停止，或者之前执行过 stop），本进程退出；恢复用 node deploy/execution-machine.mjs start");
    process.exit(0);
  }
  if (!supervisorAlive(kernel) && Date.now() - supervisorLaunchedAt >= RELAUNCH_GAP_MS) launchSupervisor(RELAUNCH_REASON);
  if (!tunnel && !tunnelDisabled && Date.now() >= tunnelRetryAt) startTunnel();
  await syncWhenReady();

  // 每分钟从外部经隧道地址访问一次，确认隧道真的通。访问不到时先看本机有没有外网：
  // 断网时重建隧道没有用（cloudflared 自己会在网络恢复后重连，地址不变），等它恢复就行
  if (tunnel && tunnelUrl && tunnelUrl === syncedUrl && ++probes % TUNNEL_PROBE_EVERY === 0) {
    if (await healthy(`${tunnelUrl}/api/health`) || !(await online())) {
      deadProbes = 0;
    } else {
      deadProbes += 1;
      if (deadProbes === 1) log("本机有外网，但经隧道地址访问不到内核，继续观察…");
      if (deadProbes >= TUNNEL_DEAD_PROBES) {
        log(`连续 ${TUNNEL_DEAD_PROBES} 次检查都经隧道访问不到内核，重新启动隧道`);
        tunnel.kill();
        tunnel = null;
        tunnelUrl = "";
        deadProbes = 0;
      }
    }
  }
  saveState({ daemon: process.pid, tunnel: tunnelPid, url: tunnelUrl, updatedAt: new Date().toISOString() });
}
function tickError(error) {
  const message = error?.message ?? String(error);
  errorCount += 1;
  if (message !== lastError || errorCount % 8 === 1) log(`检查出错：${message}`);
  lastError = message;
}

if (MODE === "status") {
  const state = readState();
  const daemon = daemonPid();
  console.log(`执行机守护进程：${daemon ? `运行中（PID ${daemon}）` : "没有运行"}`);
  try {
    const kernel = kernelState();
    const desired = { running: "运行", stopped: "维护停止" }[kernel.desired?.mode] ?? "未知";
    const alive = supervisorAlive(kernel);
    console.log(`内核保活进程：内核的期望状态是「${desired}」，保活进程${alive ? `运行中（PID ${kernel.heartbeat.pid}）` : "没有运行"}`);
  } catch (error) {
    console.log(`内核保活进程：读不到状态（${error.message}）`);
  }
  console.log(`内核 ${API}：${await healthy(`${API}/api/health`) ? "健康" : "没有响应"}`);
  const tunnelRunning = Boolean(state.tunnel) && isOurs(state.tunnel, TUNNEL_MARKER);
  console.log(`隧道地址：${tunnelRunning ? state.url || "（还没有拿到）" : "隧道没有在运行"}`);
  const stale = tunnelRunning && state.url && syncedUrl && state.url !== syncedUrl;
  console.log(`服务器已同步的地址：${syncedUrl || "（还没有）"}${stale ? "——和当前的隧道地址不一致" : ""}`);
  console.log(`日志：${LOG_FILE}`);
  process.exit(0);
}

if (MODE === "start") {
  service("start");
  console.log("内核：设为运行。保活进程会启动内核，或者接回已经在运行的内核");
  const running = daemonPid();
  if (running) {
    console.log(`执行机守护进程本来就在运行（PID ${running}），会自动跟上`);
  } else {
    const daemon = spawn(process.execPath, [SELF, "--env", ENV_PATH], { detached: true, stdio: "ignore", windowsHide: true });
    daemon.on("error", error => console.error(`启动执行机守护进程失败：${error.message}`));
    daemon.unref();
    console.log("执行机守护进程：已在后台启动，没有窗口");
  }
  process.exit(0);
}

if (MODE === "stop") {
  service("stop");
  // 保活进程不在时没有人来结束内核（光看心跳分不出「刚被结束」）：无条件再拉起一次，
  // 它会按停止状态结束内核然后自己退出；已经有保活进程在运行时，新拉起的这个直接退出
  launchSupervisor(STOPPING_REASON);
  console.log("内核：设为维护停止。保活进程会在十几秒内结束内核，登录后也不再自动启动");
  const state = readState();
  if (endProcess(state.daemon, DAEMON_MARKER)) console.log(`已结束执行机守护进程（PID ${state.daemon}）`);
  if (endProcess(state.tunnel, TUNNEL_MARKER)) console.log(`已结束隧道（PID ${state.tunnel}）`);
  saveState({ daemon: null, tunnel: null });
  console.log("已停止。恢复用 node deploy/execution-machine.mjs start");
  process.exit(0);
}

if (MODE !== "run") {
  console.error(`不认识的子命令：${MODE}（可用：start、status、stop）`);
  process.exit(64);
}
const initial = readState();
const running = daemonPid();
if (running) {
  console.log(`执行机守护进程已经在运行（PID ${running}）`);
  process.exit(0);
}
// 上一个守护进程留下的隧道没人盯着，重新建一条由本进程管理的
if (endProcess(initial.tunnel, TUNNEL_MARKER)) log(`结束了上一个守护进程留下的隧道（PID ${initial.tunnel}）`);
rotate(LOG_FILE);
log(`守护进程启动（PID ${process.pid}）：${ROOT}，环境值 ${ENV_PATH}`);
process.on("SIGINT", () => {
  tunnel?.kill();
  process.exit(0);
});
process.on("exit", () => {
  if (readState().daemon === process.pid) saveState({ daemon: null });
});
setInterval(() => { tick().catch(tickError); }, TICK_MS);
tick().catch(tickError);
