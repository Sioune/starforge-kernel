// Own isolated API/database and fresh headless browser; no production requests,
// profile reuse, CDP connection, model generation or external network access.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
const directory = mkdtempSync(join(tmpdir(), "starforge-media-metrics-browser-"));
const output = resolve(process.argv[2] ?? join(directory, "acceptance")); mkdirSync(output, { recursive: true });
Object.assign(process.env, { KERNEL_DATA_DIR: directory, KERNEL_MEDIA_RESOURCE_DB: join(directory, "resources.sqlite"),
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0",
  KERNEL_SERVE_WEB: "1", PORT: "8906", HOST: "127.0.0.1" });
assert(process.env.STARFORGE_TEST_PLAYWRIGHT, "Provide the installed Playwright index.mjs path");
const { chromium } = await import(pathToFileURL(resolve(process.env.STARFORGE_TEST_PLAYWRIGHT)).href);
const { db, get, run, toJson } = await import("../src/db.ts");
const { createDrama, createEpisode } = await import("../src/domain.ts");
const { startEpisodePipeline } = await import("../src/pipeline/episode-pipeline.ts");
const { beginMediaProcessTiming } = await import("../src/runtime/media-process-metrics.ts");
const base = Date.now() - 10000;
function fixture(name, intervals) {
  const drama = createDrama({ title: name }), episode = createEpisode({ dramaId: drama.id, code: "E01", title: "只读统计" });
  startEpisodePipeline(episode.id, { executionMode: "end-to-end" });
  const pipeline = get("SELECT id,run_id FROM episode_pipelines WHERE episode_id=?", episode.id);
  for (const [index, [wait, startup, execution]] of intervals.entries()) {
    const id = `${drama.id}:${index}`; let at = base;
    run(`INSERT INTO media_work_runs(id,work_key,kind,target_id,input_version,status,phase,owner_token,owner_pid,business_owner_json,created_at,heartbeat_at)
      VALUES(?,?,'browser-timing',?,'v1','running','processing','browser',?,?,?,?)`, id, id, id, process.pid,
      toJson({ pipelineId: pipeline.id, runId: pipeline.run_id }), new Date(base).toISOString(), new Date(base).toISOString());
    const timing = beginMediaProcessTiming(id, "browser", "ffmpeg", 2, () => at);
    at += wait; timing.acquired(); at += startup; timing.started(); at += execution; timing.finished("succeeded");
    run("UPDATE media_work_runs SET status='succeeded',finished_at=? WHERE id=?", new Date(at).toISOString(), id);
  }
  return drama.id;
}
const a = fixture("媒体统计 A", [[1000, 100, 2500]]), b = fixture("媒体统计 B", [[3000, 500, 2000], [4000, 500, 2000]]);
const changesBefore = get("SELECT total_changes() n").n;
const businessSnapshot = () => JSON.stringify(["dramas", "episodes", "episode_pipelines", "jobs", "media_work_runs",
  "media_process_observations", "automation_run_observations", "automation_wait_observations"].map(table =>
  [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
const businessBefore = businessSnapshot();
const server = spawn(process.execPath, ["src/server.ts"], { cwd: resolve("."), env: process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
let serverLog = ""; for (const stream of [server.stdout, server.stderr]) stream.on("data", bytes => { serverLog = (serverLog + bytes.toString()).slice(-20000); });
const origin = "http://127.0.0.1:8906", deadline = Date.now() + 15000;
let browser, delayedRelease, delayNext = false, failNext = false;
const errors = [], writes = [], metricsReads = [];
try {
  for (;;) {
    assert(server.exitCode === null, serverLog);
    try { const health = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(1000) }); if (health.ok) break; } catch {}
    assert(Date.now() < deadline, "Isolated server became healthy"); await new Promise(resolve => setTimeout(resolve, 100));
  }
  browser = await chromium.launch({ headless: true, ...(process.env.STARFORGE_TEST_CHROMIUM ? { executablePath: process.env.STARFORGE_TEST_CHROMIUM } : {}) });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } }); page.setDefaultTimeout(10000);
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/") && !["GET", "HEAD"].includes(request.method())) {
      writes.push({ path: url.pathname, method: request.method() }); return route.fulfill({ status: 403, json: { ok: false } });
    }
    if (url.pathname === "/api/runtime/automation/metrics") {
      metricsReads.push({ dramaId: url.searchParams.get("dramaId"), at: Date.now() });
      if (failNext) { failNext = false; return route.fulfill({ status: 503, json: { ok: false } }); }
      if (delayNext) {
        delayNext = false;
        const response = await route.fetch(); await new Promise(resolve => { delayedRelease = resolve; });
        try { return await route.fulfill({ response }); } catch { return; } // Request may have been correctly aborted on switch.
      }
    }
    return route.continue();
  });
  await page.goto(origin + "/#/tasks"); await page.getByRole("heading", { name: "每一项后台工作，都有迹可循", exact: true }).waitFor();
  const project = page.locator(".workspace-project-switcher select"); await project.selectOption(a);
  await page.waitForURL(origin + "/#/drama/" + a);
  await page.goto(origin + "/#/tasks"); await page.getByRole("heading", { name: "每一项后台工作，都有迹可循", exact: true }).waitFor();
  const summary = page.getByText("自动化完成统计 · 按需读取", { exact: true }); await summary.waitFor();
  await page.waitForTimeout(200); assert.equal(metricsReads.length, 0, "Closed statistics must not fetch historical aggregation");
  await summary.click(); await page.getByText(/本地媒体进程：1 次/).waitFor();
  await page.getByText(/整机资源排队 1.0 秒/).waitFor(); await page.getByText(/实际进程执行 2.5 秒/).waitFor();
  await page.screenshot({ path: join(output, "01-media-time.png"), fullPage: true });
  delayNext = true; await page.getByRole("button", { name: "刷新统计", exact: true }).click();
  await page.waitForFunction(() => Array.from(document.querySelectorAll("button")).some(x => x.textContent === "读取中…"));
  await project.selectOption(b); await page.waitForURL(origin + "/#/drama/" + b);
  await page.goto(origin + "/#/tasks"); await page.getByRole("heading", { name: "每一项后台工作，都有迹可循", exact: true }).waitFor();
  await summary.click(); await page.getByText(/本地媒体进程：2 次/).waitFor();
  delayedRelease?.(); await page.waitForTimeout(200);
  assert.equal(await page.getByText(/本地媒体进程：1 次/).count(), 0, "Late A result must not overwrite B");
  await page.getByText(/整机资源排队 7.0 秒/).waitFor(); await page.getByText(/实际进程执行 4.0 秒/).waitFor();
  failNext = true; await page.getByRole("button", { name: "刷新统计", exact: true }).click();
  await page.getByText("统计读取失败，请手动刷新；不会影响后台任务", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "刷新统计", exact: true }).isEnabled(), true);
  await page.getByRole("button", { name: "刷新统计", exact: true }).click(); await page.getByText(/本地媒体进程：2 次/).waitFor();
  const reads = metricsReads.length; await summary.click(); await page.waitForTimeout(300); assert.equal(metricsReads.length, reads);
  await summary.click(); await page.getByText(/本地媒体进程：2 次/).waitFor();
  await page.screenshot({ path: join(output, "02-failure-retry-scope.png"), fullPage: true });
  assert.deepEqual(errors, []); assert.deepEqual(writes, []);
  assert.equal(get("SELECT COUNT(*) n FROM jobs").n, 0); assert.equal(get("SELECT total_changes() n").n, changesBefore);
  assert.equal(businessSnapshot(), businessBefore, "Real API GETs must preserve business and metric rows across connections");
  const result = { passed: true, checkedAt: new Date().toISOString(), directory, errors, writes, metricsReads,
    checks: ["closed panel does not aggregate", "real API process time fields rendered", "A late response cannot overwrite B", "failure can retry", "closing stops reads", "business writes and model jobs zero"], productionWrites: 0 };
  writeFileSync(join(output, "result.json"), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2));
} finally {
  delayedRelease?.(); await browser?.close(); server.kill();
  if (server.exitCode === null) await new Promise(resolve => server.once("close", resolve));
  writeFileSync(join(output, "server.log"), serverLog); db.close();
}
