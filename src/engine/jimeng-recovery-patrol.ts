import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { listJimengBrowserTasks } from "../providers/adapters/jimeng-browser.ts";
import { localKernelApiBaseUrl } from "../runtime.ts";

/**
 * 即梦恢复巡检：对"已付费提交、超过 10 分钟仍没有会话地址、也没有绑定结果"的任务，
 * 自动跑一次 recover-scan（只读匹配 → 绑定 → 下载登记），不重新提交、不重复扣费。
 *
 * 只在工作位空闲（没有任何有效租约）时执行，避免打断正在生成的页面。
 */

export const RECOVERY_PATROL_MIN_AGE_MS = 10 * 60_000;
export const RECOVERY_PATROL_COOLDOWN_MS = 30 * 60_000;
const PATROL_TIMEOUT_MS = 8 * 60_000;

let running = false;
const lastAttempt = new Map<string, number>();

export function jimengRecoveryPatrolCandidates(now = Date.now()) {
  return listJimengBrowserTasks(true, task => {
    if (task.resultPath || task.boundRecord) return false;
    if (!task.submissionAttempt || !task.submittedAt) return false;
    if (task.automation?.conversationLocator?.pageUrl) return false;
    if (!["submitted", "awaiting_collection", "blocked_interference"].includes(task.state)) return false;
    if (now - Date.parse(task.submittedAt) < RECOVERY_PATROL_MIN_AGE_MS) return false;
    const lease = task.automation?.lease;
    if (lease && Date.parse(lease.expiresAt) > now) return false;
    if (now - (lastAttempt.get(task.id) ?? 0) < RECOVERY_PATROL_COOLDOWN_MS) return false;
    return true;
  });
}

function activeLease(): boolean {
  const now = Date.now();
  return listJimengBrowserTasks(true, task => {
    const lease = task.automation?.lease;
    return Boolean(lease) && Date.parse(lease!.expiresAt) > now;
  }).length > 0;
}

export async function tickJimengRecoveryPatrol(log: (message: string) => void = message => console.log(message)) {
  if (running) return { did: false as const };
  const candidates = jimengRecoveryPatrolCandidates();
  if (!candidates.length) return { did: false as const };
  // 任一工作位有租约就跳过本轮，绝不抢占正在生成的页面。
  if (activeLease()) return { did: false as const };
  candidates.sort((left, right) => String(left.submittedAt).localeCompare(String(right.submittedAt)));
  const task = candidates[0]!;
  const script = fileURLToPath(new URL("../../tools/jimeng/scripts/recover-scan.mjs", import.meta.url));
  const cdp = task.workerSlot === "B" ? "http://127.0.0.1:9223" : "http://127.0.0.1:9222";
  running = true;
  lastAttempt.set(task.id, Date.now());
  try {
    const output = await new Promise<string>(resolve => {
      const child = spawn(process.execPath, [script, "--jobId", task.id, "--cdp", cdp,
        "--kernelApi", localKernelApiBaseUrl(), "--apply"],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let text = "";
      child.stdout.on("data", chunk => { text += String(chunk); });
      child.stderr.on("data", chunk => { text += String(chunk); });
      const timer = setTimeout(() => child.kill(), PATROL_TIMEOUT_MS);
      child.on("close", code => { clearTimeout(timer); resolve(`exit=${code}\n${text.slice(-1500)}`); });
      child.on("error", error => { clearTimeout(timer); resolve(`spawn-error: ${String(error)}`); });
    });
    log(`[即梦恢复巡检] ${task.id} ${output.split(/\r?\n/u).filter(Boolean).slice(0, 2).join(" | ").slice(0, 320)}`);
    return { did: true as const, jobId: task.id, output };
  } finally {
    running = false;
  }
}
