// Fresh isolated browser against an already isolated performance server only.
// All server writes and external origins are denied before the first page opens.
// Exact synthetic read-only task-result GETs below are fulfilled locally.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
export async function verifySystemPages({ origin, fixture, output }) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:892[0-9]$/);
  mkdirSync(output, { recursive: true });
  const runtime = process.env.STARFORGE_TEST_PLAYWRIGHT ?? "C:/Users/赵元章/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs";
  const executablePath = process.env.STARFORGE_TEST_CHROMIUM ?? "C:/Users/赵元章/AppData/Local/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-win64/chrome-headless-shell.exe";
  const { chromium } = await import(pathToFileURL(resolve(runtime)));
  const browser = await chromium.launch({ headless: true, executablePath });
  const errors = [], writes = [], timings = [], checks = [], entityReads = [], aborted = [], mockedTaskReads = [];
  const navigationReads = [];
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  await context.addInitScript(id => localStorage.setItem("kernel.dramaId", id), fixture.dramaId);
  const page = await context.newPage(); page.on("pageerror", error => errors.push(error.message));
  page.on("requestfailed", request => aborted.push({ url: request.url(), error: request.failure()?.errorText }));
  let failAssetOnce = false;
  let holdEntityKey, entityReady, releaseEntity;
  let holdShot = false, shotReady = false, releaseShot;
  let holdNavQuery, navReady = false, releaseNav, failNavOnce = false;
  const mockedResults = new Map();
  const waitUntil = async (ready, label, timeout = 20000) => {
    const started = Date.now();
    while (!ready()) { assert.ok(Date.now() - started < timeout, `Timed out: ${label}`); await page.waitForTimeout(25); }
  };
  let distributionProbe = false, distributionStarted = 0, distributionActive = 0, distributionMaxActive = 0;
  const distributionGates = [];
  await context.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    const mocked = mockedResults.get(url.pathname);
    if (mocked && request.method() === "GET") {
      mockedTaskReads.push(url.pathname);
      await new Promise(done => { mocked.release = done; mocked.ready = true; });
      try { return await route.fulfill({ json: { ok: true, ...mocked.task } }); } catch { return; }
    }
    if (!["GET", "HEAD"].includes(request.method())) {
      writes.push({ method: request.method(), path: url.pathname });
      return route.fulfill({ status: 403, json: { ok: false, error: { message: "Read-only acceptance" } } });
    }
    if (url.pathname === "/api/asset-items" && (url.searchParams.get("view") ?? "").startsWith("nav")) {
      const view = url.searchParams.get("view");
      assert.notEqual(view, "nav", "UI requested the complete legacy entity directory");
      if (failNavOnce && view === "nav-page") {
        failNavOnce = false; return route.fulfill({ status: 503, json: { ok: false, error: { message: "实体目录测试暂时不可用" } } });
      }
      const response = await route.fetch(), bytes = await response.body(), value = JSON.parse(bytes.toString());
      navigationReads.push({ view, bytes: bytes.length, entities: value.entities?.length ?? 0 });
      if (view === "nav-overview") assert.ok(bytes.length < 4096, "Overview transferred a whole directory");
      if (view === "nav-page") assert.ok(value.entities.length <= 100, "Entity page payload is unbounded");
      if (holdNavQuery && url.searchParams.get("q") === holdNavQuery) {
        holdNavQuery = undefined; await new Promise(done => { releaseNav = done; navReady = true; });
      }
      try { return await route.fulfill({ response, body: bytes }); } catch { return; }
    }
    if (failAssetOnce && url.pathname === "/api/asset-items" && url.searchParams.get("view") === "summary") {
      failAssetOnce = false; return route.fulfill({ status: 503, json: { ok: false, error: { message: "测试暂时不可用" } } });
    }
    if (url.pathname === "/api/asset-items" && url.searchParams.has("entityKey")) entityReads.push(url.searchParams.get("entityKey"));
    if (holdShot && url.pathname === `/api/shots/${fixture.shotId}`) {
      holdShot = false;
      const response = await route.fetch();
      await new Promise(done => { releaseShot = done; shotReady = true; });
      try { return await route.fulfill({ response }); } catch { return; }
    }
    if (holdEntityKey && url.pathname === "/api/asset-items" && url.searchParams.get("entityKey") === holdEntityKey) {
      holdEntityKey = undefined;
      const response = await route.fetch();
      await new Promise(done => { releaseEntity = done; entityReady(); });
      try { return await route.fulfill({ response }); } catch { return; /* Expected aborted old page read. */ }
    }
    if (distributionProbe && url.pathname === "/api/distribution/tasks" && url.searchParams.get("dramaId") === fixture.dramaId && url.searchParams.has("platform")) {
      distributionStarted++; distributionActive++; distributionMaxActive = Math.max(distributionMaxActive, distributionActive);
      try {
        const response = await route.fetch();
        await new Promise(done => distributionGates.push(done));
        try { await route.fulfill({ response }); } catch { /* Page has left while a slow response was pending. */ }
      } finally { distributionActive--; }
      return;
    }
    return route.continue();
  });
  const settle = async () => {
    await page.locator(".workspace-project-switcher select").waitFor();
    await page.evaluate(() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok))));
  };
  const navigate = async (name, hash, visible) => {
    const start = performance.now(); await page.goto(`${origin}/#/${hash}`);
    await visible(); await settle();
    timings.push({ name, ms: performance.now() - start, domNodes: await page.locator("*").count() });
    assert.equal(await page.getByText("当前页面加载失败，系统没有退出", { exact: true }).count(), 0, name);
    await page.screenshot({ path: join(output, `${name}.png`) });
  };
  try {
    await navigate("assets", "assets", () => page.locator(".asset-row").first().waitFor());
    assert.equal(await page.locator(".asset-row").count(), 60); checks.push("asset page bounded at 60");
    const first = await page.locator(".asset-row").first().getAttribute("href");
    await page.getByRole("button", { name: "下一页", exact: true }).click();
    await page.waitForFunction(href => document.querySelector(".asset-row")?.getAttribute("href") !== href, first);
    assert.equal(await page.locator(".asset-row").count(), 60); checks.push("cursor page changes without growing DOM");
    // Force the large category open; record the actual React DOM/render cost.
    await page.locator(".nav-group").filter({ hasText: "道具" }).click();
    await page.locator(".nav-category").first().click();
    const opened = performance.now(); await page.locator(".nav-entity").first().waitFor(); await settle();
    timings.push({ name: "asset-category-expanded", ms: performance.now() - opened,
      domNodes: await page.locator("*").count(), entities: await page.locator(".nav-entity").count() });
    assert.equal(await page.locator(".nav-entity").count(), 100);
    assert.ok(await page.locator("*").count() < 2000, "Category opened unbounded DOM");
    const navFirst = await page.locator(".nav-entity").first().getAttribute("href");
    await page.getByRole("button", { name: /实体下一页$/ }).click();
    await page.waitForFunction(href => document.querySelector(".nav-entity")?.getAttribute("href") !== href, navFirst);
    assert.equal(await page.locator(".nav-entity").count(), 100);
    await page.getByRole("button", { name: /实体上一页$/ }).click();
    await page.waitForFunction(href => document.querySelector(".nav-entity")?.getAttribute("href") === href, navFirst);
    assert.equal(await page.locator(".nav-entity").first().getAttribute("href"), navFirst);
    await page.getByRole("textbox", { name: /^搜索.*实体$/ }).fill("P9999");
    await page.waitForFunction(() => document.querySelectorAll(".nav-entity").length === 1);
    assert.match(await page.locator(".nav-entity").first().getAttribute("href"), /P9999$/);
    checks.push("10k navigation bounded at 100; all-page search and paging preserve deep links");
    holdNavQuery = "P7777";
    await page.getByRole("textbox", { name: /^搜索.*实体$/ }).fill("P7777");
    await waitUntil(() => navReady, "slow entity directory search");
    await page.getByRole("textbox", { name: /^搜索.*实体$/ }).fill("P8888");
    await page.locator('.nav-entity[href$="/P8888"]').waitFor(); releaseNav(); await page.waitForTimeout(250);
    assert.equal(await page.locator('.nav-entity[href$="/P7777"]').count(), 0);
    assert.ok(aborted.some(request => request.url.includes("view=nav-page") && request.url.includes("q=P7777")), "Old directory query was not aborted");
    failNavOnce = true;
    await page.getByRole("textbox", { name: /^搜索.*实体$/ }).fill("P9998");
    await page.getByText("实体目录测试暂时不可用", { exact: false }).waitFor();
    await page.getByRole("button", { name: "重新读取实体", exact: true }).click();
    await page.locator('.nav-entity[href$="/P9998"]').waitFor();
    checks.push("navigation transfers only overview / bounded pages; slow searches abort and failed pages retry without writes");
    await page.screenshot({ path: join(output, "asset-category-expanded.png") });
    await navigate("entity", `drama/${fixture.dramaId}/entity/prop/P9999`, () => page.getByRole("heading", { name: "道具009999", exact: true }).waitFor());
    await page.locator('.nav-entity.active[href$="/P9999"]').waitFor();
    assert.equal(await page.locator(".nav-entity").count(), 100);
    assert.deepEqual(entityReads, ["P9999"]); checks.push("entity detail reads only exact identity; off-page active entity is visible");
    checks.push("entity deep link resolves under large library");
    // Keep React alive while changing routes, so this exercises cancellation
    // and stale-result fences rather than resetting the browser document.
    holdEntityKey = "P7777";
    const heldEntity = new Promise(done => { entityReady = done; });
    await page.evaluate(hash => { location.hash = hash; }, `#/drama/${fixture.dramaId}/entity/prop/P7777`);
    await Promise.race([heldEntity, waitUntil(() => Boolean(releaseEntity), "held entity read")]);
    await page.evaluate(hash => { location.hash = hash; }, `#/drama/${fixture.dramaId}/entity/prop/P8888`);
    await page.getByRole("heading", { name: "道具008888", exact: true }).waitFor();
    releaseEntity(); await page.waitForTimeout(250);
    assert.equal(await page.getByRole("heading", { name: "道具008888", exact: true }).count(), 1);
    assert.ok(aborted.some(request => request.url.includes("entityKey=P7777")), "Old entity read was not cancelled");
    checks.push("slow old entity read aborts on route change and cannot overwrite the new identity");
    await navigate("asset-detail", "asset/ait_perf_9999", () => page.getByRole("heading", { name: "合成道具 9999", exact: true }).waitFor());
    await page.locator('.nav-entity.active[href$="/P9999"]').waitFor();
    await navigate("tasks", "tasks", () => page.getByRole("heading", { name: "每一项后台工作，都有迹可循", exact: true }).waitFor());
    await navigate("projects", "", () => page.getByRole("heading", { name: "正在创作", exact: true }).waitFor());
    await navigate("episode", `episode/${fixture.episodeId}`, () => page.getByRole("heading", { name: "本集内容", exact: true }).waitFor());
    holdShot = true;
    await navigate("shot", `shot/${fixture.shotId}`, () => page.getByRole("textbox", { name: "分镜叙事提示词", exact: true }).waitFor());
    await waitUntil(() => shotReady, "delayed first shot response");
    const input = page.getByRole("textbox", { name: "分镜叙事提示词", exact: true });
    const keyframe = page.getByRole("textbox", { name: "关键帧生图提示词", exact: true });
    const video = page.getByRole("textbox", { name: "视频动态提示词", exact: true });
    await input.fill("未保存人工输入：页面读取不得覆盖");
    await keyframe.fill("先输入再清空，仍是人工修改"); await keyframe.fill("");
    await video.fill("未保存的视频动态修改");
    const hydrated = page.waitForResponse(response => new URL(response.url()).pathname === `/api/shots/${fixture.shotId}`);
    releaseShot(); await hydrated; await settle();
    await page.waitForTimeout(6500);
    assert.equal(await input.inputValue(), "未保存人工输入：页面读取不得覆盖");
    assert.equal(await keyframe.inputValue(), ""); assert.equal(await video.inputValue(), "未保存的视频动态修改");
    checks.push("delayed initial shot hydration preserves all three edited fields, including deletion");
    const mockJob = id => ({ id, adapter: "codex-agent", capability: "text", profileLabel: "隔离页面结果夹具", status: "succeeded" });
    const promptJob = "job_ui_draft_boundary";
    const promptResult = { ready: false, task: { status: "succeeded", target: "keyframe", job: mockJob(promptJob),
      result: { target: "keyframe", prompt: "隔离AI已完成结果：人工载入才替换", panels: [] } } };
    mockedResults.set(`/api/shots/${fixture.shotId}/write-prompt/codex/${promptJob}`, promptResult);
    await page.goto(`${origin}/#/shot/${fixture.shotId}/review/${promptJob}`);
    await waitUntil(() => promptResult.ready, "delayed prompt result fixture");
    await keyframe.fill("等待AI结果期间继续手动修改");
    promptResult.release();
    await page.getByText("查看已完成的关键帧提示词（未覆盖手动修改）", { exact: true }).waitFor();
    assert.equal(await keyframe.inputValue(), "等待AI结果期间继续手动修改");
    await page.getByText("查看已完成的关键帧提示词（未覆盖手动修改）", { exact: true }).click();
    await page.getByRole("button", { name: "载入关键帧结果（替换当前输入）", exact: true }).click();
    assert.equal(await keyframe.inputValue(), promptResult.task.result.prompt);
    checks.push("late prompt-result fixture preserves manual edits and can be explicitly loaded without regeneration");
    const briefJob = "job_ui_brief_boundary";
    const briefResult = { ready: false, task: { status: "succeeded", job: mockJob(briefJob),
      result: { prompt: "隔离资产设定结果", negativePrompt: "隔离资产负向结果" } } };
    mockedResults.set(`/api/asset-items/ait_perf_9999/design-brief/${briefJob}`, briefResult);
    await page.goto(`${origin}/#/asset/ait_perf_9999/review/${briefJob}`);
    await waitUntil(() => briefResult.ready, "delayed asset brief fixture");
    const assetPrompt = page.getByRole("textbox", { name: "正向生图提示词", exact: true });
    const aliases = page.getByRole("textbox", { name: /^同一实体的其他称呼/ });
    await assetPrompt.fill("尚未保存的资产形制修改"); await aliases.fill("人工输入别名");
    briefResult.release();
    await page.getByText("查看已完成的资产设定（未覆盖手动修改）", { exact: true }).waitFor();
    assert.equal(await assetPrompt.inputValue(), "尚未保存的资产形制修改");
    assert.equal(await aliases.inputValue(), "人工输入别名");
    await page.getByText("查看已完成的资产设定（未覆盖手动修改）", { exact: true }).click();
    await page.getByRole("button", { name: "载入资产设定（替换当前输入）", exact: true }).click();
    assert.equal(await assetPrompt.inputValue(), briefResult.task.result.prompt);
    assert.equal(await aliases.inputValue(), "人工输入别名");
    checks.push("late asset-brief fixture preserves design and alias edits; loading design leaves aliases untouched");
    for (const name of ["assembly", "distribution", "profiles"]) {
      await navigate(name, name, () => page.locator("h1").first().waitFor());
    }
    // Actual distribution page poller with controlled slow GETs. Hidden state
    // is a browser fixture, not a claim that headless tabs emulate OS focus.
    distributionProbe = true; await page.goto(`${origin}/#/distribution`);
    await page.waitForFunction(() => document.querySelector("h1"));
    await waitUntil(() => distributionGates.length > 0, "first distribution poll");
    await page.evaluate(() => Object.defineProperty(document, "hidden", { configurable: true, get: () => true }));
    await page.waitForTimeout(6500);
    assert.equal(distributionStarted, 1); assert.equal(distributionMaxActive, 1, "Slow page poll overlapped");
    distributionGates[0]();
    await waitUntil(() => distributionActive === 0, "distribution read completion");
    await page.waitForTimeout(6200);
    assert.equal(distributionStarted, 1, "Hidden page did not reduce polling");
    await page.evaluate(() => { delete document.hidden; });
    await waitUntil(() => distributionGates.length >= 2, "visible distribution second poll");
    await page.evaluate(() => { location.hash = "#/profiles"; });
    await page.getByRole("heading").first().waitFor();
    distributionGates[1](); await page.waitForTimeout(5500);
    assert.equal(distributionStarted, 2, "Distribution page kept polling after leaving");
    assert.ok(aborted.some(request => request.url.includes("/api/distribution/tasks?") && request.url.includes("platform=")), "In-flight page poll was not aborted");
    distributionProbe = false;
    checks.push("distribution slow poll never overlaps; hidden cadence decreases; leaving aborts and stops polling");
    // A genuine failed GET, followed by the page's normal refresh action.
    failAssetOnce = true; await page.goto(`${origin}/#/assets`);
    await page.getByText("测试暂时不可用", { exact: true }).waitFor();
    await page.getByTitle("刷新资产库", { exact: true }).click(); await page.locator(".asset-row").first().waitFor();
    checks.push("asset GET failure can recover without reload or write");
    assert.deepEqual(errors, [], "Browser runtime errors"); assert.deepEqual(writes, [], "Read pages attempted a business write");
    const report = { at: new Date().toISOString(), passed: true, timings, checks, errors, writes, mockedTaskReads, navigationReads };
    writeFileSync(join(output, "result.json"), JSON.stringify(report, null, 2)); return report;
  } catch (error) {
    await page.screenshot({ path: join(output, "failure.png"), fullPage: true });
    writeFileSync(join(output, "failed.json"), JSON.stringify({ at: new Date().toISOString(), error: String(error), timings, checks, errors, writes }, null, 2));
    throw error;
  } finally {
    releaseEntity?.(); releaseShot?.(); releaseNav?.();
    for (const mocked of mockedResults.values()) mocked.release?.();
    for (const release of distributionGates) release(); await browser.close();
  }
}
if (process.argv.includes("--origin")) {
  const arg = key => process.argv[process.argv.indexOf(key) + 1];
  await verifySystemPages({ origin: arg("--origin"), fixture: JSON.parse(readFileSync(arg("--fixture"), "utf8")), output: resolve(arg("--out")) });
}
