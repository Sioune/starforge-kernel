/**
 * 恢复扫描：给一条"已付费提交但取不回视频"的即梦任务，自动找到它所在的私有会话，
 * 绑定回执并下载登记。全过程只做导航/读取/下载，不会重新提交、不会再次扣费。
 *
 * 用法：
 *   node tools/jimeng/scripts/recover-scan.mjs --jobId job_xxx [--apply]
 *   node tools/jimeng/scripts/recover-scan.mjs --all [--apply]
 *   node tools/jimeng/scripts/recover-scan.mjs --jobId job_xxx --workspace <会话地址> [--apply]
 *
 * 默认 dry-run（只报告找到哪个会话/哪条记录）；加 --apply 才写回执并下载。
 * 指定 --workspace 时跳过会话枚举，直接核对那个工作区里的记录。
 * 只用"提示词标记 + 最长公共片段 + 记录带视频"三项证据；拿不准就报 ambiguous，绝不猜。
 */
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { scoreRecordAgainstPrompt, RECOVER_MATCH_MIN_SCORE } from "./recover-scan-match.mjs";

const argv = process.argv.slice(2);
const option = name => {
  const prefix = `--${name}`;
  const index = argv.indexOf(prefix);
  if (index < 0) return undefined;
  const next = argv[index + 1];
  return next && !next.startsWith("--") ? next : "1";
};
const flag = name => option(name) !== undefined;

const kernelApi = option("kernelApi") ?? "http://127.0.0.1:8788";
const cdpUrl = option("cdp") ?? "http://127.0.0.1:9222";
const jobIds = option("jobId") ? [option("jobId")] : [];
const all = flag("all");
const apply = flag("apply");
const maxWorkspaces = Number(option("maxWorkspaces") ?? 40);
// 直接指定会话（操作者已知地址时的快速路径）。
const explicitWorkspace = option("workspace");

async function kernel(path, init) {
  const internalToken = process.env.KERNEL_INTERNAL_TOKEN;
  const workspaceKey = process.env.KERNEL_WORKSPACE_KEY;
  const response = await fetch(`${kernelApi}${path}`, { ...init, headers: { ...(internalToken ? { "x-starforge-session": internalToken } : {}), ...(workspaceKey ? { "x-starforge-workspace": workspaceKey } : {}), ...(init?.headers ?? {}) } });
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body };
}

async function loadCandidates() {
  if (jobIds.length) return jobIds;
  const { body } = await kernel("/api/browser-automation/jimeng/tasks?limit=200");
  const tasks = body.tasks ?? [];
  return tasks
    .filter(task => task.submissionAttempt && !task.resultSource
      && ["submitted", "awaiting_collection", "blocked_interference", "awaiting_manual"].includes(task.state))
    .map(task => task.id);
}

async function scanOne(page, jobId) {
  const { ok, body } = await kernel(`/api/browser-automation/jimeng/tasks/${encodeURIComponent(jobId)}`);
  if (!ok || !body.task) return { jobId, status: "missing" };
  const task = body.task;
  if (!task.submissionAttempt) return { jobId, status: "no-submission" };
  // dry-run 时即使已经取回过也允许核对（不写任何状态）；--apply 才必须未取回。\n  if (task.resultSource && apply) return { jobId, status: "already-collected" };

  // On bare /home the first sidebar click only mounts the generator and
  // discards the chosen row. Start from a saved real workspace URL when one
  // exists so sidebar selection is hydrated; we still enumerate every row.
  let startUrl = "https://jimeng.jianying.com/ai-tool/home?type=video";
  if (!explicitWorkspace) {
    try {
      const listing = await kernel("/api/browser-automation/jimeng/tasks?active=false&limit=100");
      const saved = (listing.body?.tasks ?? [])
        .map(task => task.automation?.conversationLocator?.pageUrl)
        .find(value => typeof value === "string" && value.includes("/ai-tool/generate?workspace="));
      if (saved) startUrl = saved;
    } catch { /* fall back to the home route */ }
  }
  await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(2500);
  // Expand the sidebar so older unbound submissions are not hidden.
  for (let expanded = 0; expanded < 4; expanded += 1) {
    const more = page.locator('button[class*="show-more-"]:visible');
    const hit = await more.count() === 1 ? more : page.getByText('更多', { exact: true }).and(page.locator(':visible'));
    if (await hit.count() !== 1 || !await hit.isVisible().catch(() => false)) break;
    await hit.click({ timeout: 8000, noWaitAfter: true }).catch(() => {});
    await page.waitForTimeout(450);
  }

  const rows = page.locator('[class*="workspace-row-"]:visible');
  const total = Math.min(await rows.count().catch(() => 0), maxWorkspaces);
  const seen = new Map();
  // 指定了会话地址就直接用；否则命名会话（以任务号结尾）优先，再逐个打开。
  const order = [];
  if (explicitWorkspace) {
    order.push({ index: -1, name: "workspace", url: explicitWorkspace, preferred: true });
  } else {
    for (let index = 0; index < total; index += 1) {
      const name = (await rows.nth(index).innerText().catch(() => "")).replace(/\s+/g, " ").trim();
      order.push({ index, name, preferred: name.includes(`· ${jobId}`) || name.includes(jobId) });
    }
    order.sort((left, right) => Number(right.preferred) - Number(left.preferred));
  }

  const matches = [];
  for (const entry of order) {
    if (entry.url) await page.goto(entry.url, { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
    else {
      // Jimeng nests conversations under collapsible project-section headers.
      // Playwright's hit-target check gets intercepted by those headers; a
      // real DOM click activates the row's React handler without hit-testing.
      const exact = rows.filter({ has: page.getByText(entry.name, { exact: true }) });
      if (await exact.count() === 1) await exact.first().evaluate(element => element.click()).catch(() => {});
      else await rows.nth(entry.index).evaluate(element => element.click()).catch(() => {});
    }
    // 记录卡片和其中的 <video> 都是异步挂载的，等到真的出现视频再打分。
    let info = null;
    for (let attempt = 0; attempt < 7; attempt += 1) {
      await page.waitForTimeout(1000);
      try {
        info = await page.evaluate(() => ({
          url: location.href,
          records: [...document.querySelectorAll("[data-generated-record-key]")].map(element => ({
            key: element.getAttribute("data-generated-record-key") || "",
            videos: element.querySelectorAll("video").length,
            text: String(element.innerText ?? "").replace(/\s+/g, " ").slice(0, 20000),
          })),
        }));
      } catch (error) {
        // A sidebar click triggers a client-side route change; keep polling
        // through the navigation instead of aborting the whole scan.
        if (!/Execution context was destroyed|Cannot find context|Target closed|navigation/iu.test(String(error?.message ?? error))) throw error;
        info = null;
        continue;
      }
      if (info.records.some(record => record.videos > 0)) break;
    }
    if (!info?.url.includes("workspace=") || seen.has(info.url)) continue;
    seen.set(info.url, true);
    for (const record of info.records) {
      if (!record.key) continue;
      const scored = scoreRecordAgainstPrompt(task.prompt, record.text, { recordHasVideo: record.videos > 0 });
      if (!scored) continue;
      matches.push({ workspaceUrl: info.url, recordKey: record.key, row: entry.name, ...scored });
    }
  }

  matches.sort((left, right) => right.score - left.score);
  const best = matches[0];
  const runnerUp = matches.find(match => match.recordKey !== best?.recordKey);
  if (!best) return { jobId, status: "not-found", scanned: order.length };
  const unique = !runnerUp || best.score - runnerUp.score >= 8;
  const result = { jobId, status: unique ? "matched" : "ambiguous", best, runnerUp: runnerUp ?? null, scanned: order.length };
  if (!unique || !apply) return result;

  const bound = await kernel(`/api/browser-automation/jimeng/tasks/${encodeURIComponent(jobId)}/recover-workspace`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pageUrl: best.workspaceUrl, recordKey: best.recordKey, by: `recover-scan:${process.pid}` }),
  });
  result.bound = { ok: bound.ok, status: bound.status, error: bound.body?.error ?? null };
  if (!bound.ok) return result;
  result.download = await runWatch(jobId, task.workerSlot);
  return result;
}

function runWatch(jobId, workerSlot) {
  const script = join(dirname(fileURLToPath(import.meta.url)), "chrome-takeover.mjs");
  const profileDir = `C:\\Starforge\\shared\\browser-profiles\\jimeng-${workerSlot === "B" ? "b" : "a"}`;
  const port = workerSlot === "B" ? 9223 : 9222;
  return new Promise(resolve => {
    const child = spawn(process.execPath, [script, "watch", "--jobId", jobId, "--kernelApi", kernelApi,
      "--cdpUrl", `http://127.0.0.1:${port}`, "--workerSlot", workerSlot ?? "A", "--profileDir", profileDir,
      "--trust-record-workspace"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output = "";
    child.stdout.on("data", chunk => { output += String(chunk); });
    child.stderr.on("data", chunk => { output += String(chunk); });
    child.on("close", code => resolve({ code, tail: output.trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 600) }));
    child.on("error", error => resolve({ code: -1, error: String(error).slice(0, 200) }));
  });
}

const { default: playwright } = await import("playwright-core").catch(() =>
  import(pathToFileURL("C:/Users/赵元章/node_modules/playwright-core/index.js").href));
const browser = await playwright.chromium.connectOverCDP(cdpUrl);
const context = browser.contexts()[0];
const page = context.pages().find(candidate => candidate.url().includes("jimeng.jianying.com")) ?? context.pages()[0];

const candidates = await loadCandidates();
const results = [];
for (const jobId of candidates) results.push(await scanOne(page, jobId));
console.log(JSON.stringify({ dryRun: !apply, results }, null, 1));
process.exit(0);
