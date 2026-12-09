#!/usr/bin/env node
/**
 * VideoSRStudio 桥接：把星火内核的「一键超分」接到本机 VideoSRStudio 的超分服务站。
 *
 * 内核以 KERNEL_UPSCALE_COMMAND 调用：
 *   node scripts/upscale-videosr.mjs --input "{input}" --output "{output}"
 *
 * 做的事：
 *   1. 读取 VideoSRStudio 的 station 配置（inbox / outbox）；
 *   2. 确保后台超分服务在跑（没跑就用 --station 拉起来）；
 *   3. 把待超分文件复制进 inbox，并写入 .ready 标记（与官方脚本同一格式）；
 *   4. 等 outbox 里出现 <文件名>_720p_*.mp4 和 .done.json；
 *   5. 把结果复制到 --output，清理本次的临时文件。
 *
 * 可用环境变量：VIDEO_SR_ROOT（默认 %LOCALAPPDATA%\VideoSRStudio）、
 * VIDEO_SR_EXE（VideoSRStudio.exe 路径）、VIDEO_SR_INBOX / VIDEO_SR_OUTBOX、
 * VIDEO_SR_TIMEOUT_MS（默认 2 小时）、VIDEO_SR_POLL_MS（默认 2000）。
 */
import { spawn } from "node:child_process";
import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import process from "node:process";

const args = process.argv.slice(2);
function arg(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}
const inputPath = arg("--input");
const outputPath = arg("--output");
if (!inputPath || !outputPath) {
  console.error("用法：node scripts/upscale-videosr.mjs --input <文件> --output <文件>");
  process.exit(64);
}
if (!existsSync(inputPath) || !statSync(inputPath).isFile()) {
  console.error(`输入文件不存在：${inputPath}`);
  process.exit(2);
}

const ROOT = process.env.VIDEO_SR_ROOT ?? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "VideoSRStudio");
const STATION = join(ROOT, "station");
const CONFIG = join(STATION, "config.json");
const STATUS = join(STATION, "status.json");
const EXE = process.env.VIDEO_SR_EXE ?? "";
const TIMEOUT_MS = Number(process.env.VIDEO_SR_TIMEOUT_MS ?? 2 * 60 * 60_000) || 2 * 60 * 60_000;
const POLL_MS = Number(process.env.VIDEO_SR_POLL_MS ?? 2000) || 2000;

const log = message => console.log(`[VideoSR] ${message}`);

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

const config = readJson(CONFIG);
if (!config) {
  console.error(`读不到 VideoSRStudio 配置：${CONFIG}（先在应用里保存一次「超分服务站」配置）`);
  process.exit(3);
}
const inbox = process.env.VIDEO_SR_INBOX ?? config.inbox;
const outbox = process.env.VIDEO_SR_OUTBOX ?? config.outbox;
if (!inbox || !outbox) {
  console.error("VideoSRStudio 配置里没有输入/输出目录");
  process.exit(3);
}
log(`inbox=${inbox}`);
log(`outbox=${outbox}`);

function stationHealthy() {
  const status = readJson(STATUS);
  if (!status || !status.pid) return false;
  try { process.kill(Number(status.pid), 0); } catch { return false; }
  const age = Date.now() / 1000 - Number(status.heartbeat ?? 0);
  return age < 60;
}

async function ensureStation() {
  if (stationHealthy()) return;
  if (!EXE || !existsSync(EXE)) {
    console.error("超分服务站没有运行，且没有配置 VIDEO_SR_EXE（VideoSRStudio.exe 路径）");
    process.exit(4);
  }
  log("启动 VideoSRStudio 后台服务（--station）…");
  const child = spawn(EXE, ["--station"], {
    cwd: join(EXE, ".."), windowsHide: true, detached: true, stdio: "ignore",
  });
  child.unref();
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await sleep(1000);
    if (stationHealthy()) { log("后台服务已就绪"); return; }
  }
  console.error("等了 60 秒后台服务仍未就绪；请看 station/logs/windows-worker.log");
  process.exit(4);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function sha256(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", chunk => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

await ensureStation();

const ext = extname(inputPath) || ".mp4";
const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14);
const stem = `starforge-${stamp}-${Math.random().toString(16).slice(2, 8)}`;
const inboxName = `${stem}${ext}`;
const inboxFile = join(inbox, inboxName);
const marker = `${inboxFile}.ready`;

log(`复制待超分文件到 inbox：${inboxName}`);
copyFileSync(inputPath, inboxFile);
const size = statSync(inboxFile).size;
writeFileSync(marker, JSON.stringify({ version: 1, file: inboxName, size, sha256: await sha256(inboxFile) }), "utf8");
log(`已写入 .ready 标记（${(size / 1024 / 1024).toFixed(1)} MB）`);

const deadline = Date.now() + TIMEOUT_MS;
let doneFile = null;
while (Date.now() < deadline) {
  await sleep(POLL_MS);
  const entries = readdirSync(outbox).filter(name => name.startsWith(stem));
  const done = entries.find(name => name.endsWith(".done.json"));
  const failed = entries.find(name => /\.(failed|error)\.json$/.test(name));
  if (failed) {
    const detail = readJson(join(outbox, failed));
    console.error(`超分失败：${detail?.error ?? failed}`);
    cleanup();
    process.exit(5);
  }
  if (done) {
    const mp4 = entries.find(name => !name.endsWith(".json") && /\.(mp4|mov|mkv|webm)$/i.test(name));
    if (mp4) { doneFile = join(outbox, mp4); break; }
  }
  if (Date.now() % 30_000 < POLL_MS) log("还在超分…");
}

function cleanup() {
  for (const path of [inboxFile, marker]) { try { rmSync(path, { force: true }); } catch { /* ignore */ } }
  try {
    for (const name of readdirSync(outbox)) {
      if (name.startsWith(stem)) rmSync(join(outbox, name), { force: true });
    }
  } catch { /* ignore */ }
}

if (!doneFile) {
  cleanup();
  console.error(`超时（${Math.round(TIMEOUT_MS / 60_000)} 分钟）仍未拿到超分结果`);
  process.exit(6);
}

log(`超分完成：${basename(doneFile)}（${(statSync(doneFile).size / 1024 / 1024).toFixed(1)} MB）`);
mkdirSync(dirname(outputPath), { recursive: true });
copyFileSync(doneFile, outputPath);
cleanup();
log(`已输出到 ${outputPath}`);
