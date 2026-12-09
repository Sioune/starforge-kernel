#!/usr/bin/env node
/**
 * 额度恢复后自动续跑：找出因为 Codex 用量上限进入「需要处理」的剧集流水线，
 * 在错误信息里给出的恢复时间（try again at H:MM AM/PM）过去之后，自动调用续跑接口。
 *
 * 建议由计划任务每 30 分钟运行一次；只在“恢复时间已经过去”时动作，
 * 不会在额度仍然耗尽时反复提交。
 *
 * 用法：node scripts/resume-quota-pipelines.mjs
 * 环境：KERNEL_DATA_DIR（默认 C:\Starforge\shared\data）、KERNEL_API（默认 http://127.0.0.1:8788）
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import process from "node:process";

const DATA_DIR = process.env.KERNEL_DATA_DIR ?? "C:\\Starforge\\shared\\data";
const API = String(process.env.KERNEL_API ?? "http://127.0.0.1:8788").replace(/\/$/, "");
const RESET = /try again at (\d{1,2}):(\d{2})\s*(AM|PM)/i;

function token() {
  try { return readFileSync(join(DATA_DIR, "internal-token"), "utf8").trim(); } catch { return ""; }
}

function resetTime(message, now) {
  const match = RESET.exec(message ?? "");
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const pm = /PM/i.test(match[3]);
  if (pm && hour < 12) hour += 12;
  if (!pm && hour === 12) hour = 0;
  if (!Number.isInteger(hour) || hour > 23 || !Number.isInteger(minute) || minute > 59) return null;
  const reset = new Date(now);
  reset.setHours(hour, minute, 0, 0);
  return reset;
}

const now = new Date();
let db;
try {
  db = new DatabaseSync(join(DATA_DIR, "kernel.sqlite"), { readOnly: true });
} catch (error) {
  console.error("打不开内核数据库：", error.message);
  process.exit(1);
}
const rows = db.prepare("SELECT episode_id, error_json FROM episode_pipelines WHERE status='attention'").all();
db.close();

const auth = token();
if (!auth) { console.error("缺少内部令牌：", join(DATA_DIR, "internal-token")); process.exit(1); }

let resumed = 0;
for (const row of rows) {
  let error = {};
  try { error = JSON.parse(row.error_json ?? "{}"); } catch { continue; }
  if (error.code !== "CODEX_RUN_FAILED" || !/usage limit/i.test(error.message ?? "")) continue;
  const reset = resetTime(error.message, now);
  if (!reset) { console.log("跳过（读不到恢复时间）：", row.episode_id); continue; }
  const diff = now.getTime() - reset.getTime();
  if (diff < 0) { console.log("等待额度恢复：", row.episode_id, "→", reset.toLocaleString("zh-CN", { hour12: false })); continue; }
  if (diff > 12 * 3600_000) { console.log("跳过（恢复时间过久远，可能仍需人工确认）：", row.episode_id); continue; }
  try {
    const response = await fetch(`${API}/api/episodes/${encodeURIComponent(row.episode_id)}/pipeline/resume`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-starforge-session": auth },
      body: "{}",
    });
    console.log("续跑", row.episode_id, "→", response.status);
    if (response.ok) resumed += 1;
  } catch (error) {
    console.error("续跑请求失败：", row.episode_id, error.message);
  }
}
console.log(`完成：检查 ${rows.length} 条待处理流水线，续跑 ${resumed} 条`);
