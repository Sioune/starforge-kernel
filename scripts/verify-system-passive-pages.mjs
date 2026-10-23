// Built pages against fresh private data. Passive navigation must never advance
// old results, approve an asset, or enqueue repair work. No external requests.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const arg = key => { const at = process.argv.indexOf(key); return at < 0 ? undefined : process.argv[at + 1]; };
const root = resolve(import.meta.dirname, "..");
const port = Number(arg("--port") ?? 8926);
assert.ok(port >= 8920 && port <= 8929);
const origin = `http://127.0.0.1:${port}`;
const hash = value => createHash("sha256").update(value).digest("hex");
if (arg("--child")) {
  const directory = resolve(arg("--data"));
  assert.match(relative(resolve(tmpdir()), directory), /^starforge-passive-pages-[^/\\]+$/);
  Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory, KERNEL_MEDIA_RESOURCE_DB: join(directory, "resources.sqlite"),
    KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0",
    KERNEL_SERVE_WEB: "1", KERNEL_WEB_DIST_DIR: join(root, "dist/web"), HOST: "127.0.0.1", PORT: String(port) });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    assert.equal(url.origin, origin, "No model/platform request permitted"); return originalFetch(input, init);
  };
  const { db, run, toJson } = await import("../src/db.ts");
  if (arg("--child") === "prepare") {
    (await import("../src/providers/seed.ts")).seedProfilesIfEmpty();
    const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../src/domain.ts");
    const { createAssetItem } = await import("../src/assets/asset-items.ts");
    const { createJob } = await import("../src/engine/runner.ts");
    const drama = createDrama({ title: "只读导航隔离项目", enginePreferences: { automationMode: "codex" } });
    const episode = createEpisode({ dramaId: drama.id, code: "TEST", title: "只读剧集", sourceScript: "静止的控制台。" });
    const shot = createShot({ episodeId: episode.id, code: "SH001", title: "只读分镜", prompt: "静止的控制台。" });
    const item = createAssetItem({ dramaId: drama.id, kind: "prop", itemType: "prop-master", entityCode: "CONSOLE",
      entityName: "控制台", title: "只读资产", prompt: "人工保留的设计" });
    const jobs = {};
    for (const [name, targetType, targetId, options] of [
      ["prompt", "shot", shot.id, { promptTarget: "keyframe", taskRole: "keyframe-prompt" }],
      ["brief", "asset-item", item.id, { assetBriefTask: true, taskRole: "asset-brief" }],
      ["mount", "episode", episode.id, { mountingAttempt: 0, taskRole: "asset-mount" }],
      ["resplit", "episode", episode.id, { resplit: {}, taskRole: "episode-resplit" }],
    ]) {
      const result = createJob({ capability: "text", profileId: "text-codex-local", targetType, targetId,
        request: { prompt: "只读测试，不得执行模型", options } });
      assert.equal(result.ok, true); jobs[name] = result.job.id;
      // Deliberately unreconciled output. Advancing it can create repair jobs;
      // GET must preserve it, not manufacture a successful receipt.
      run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=? WHERE id=?", toJson({ kind: "text", text: "{}" }), new Date().toISOString(), result.job.id);
    }
    const { FFMPEG_EXECUTABLE } = await import("../src/system-tools.ts");
    const { captureObservedProcess } = await import("../src/runtime/process-watchdog.ts");
    const video = join(directory, "source.mp4");
    await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=192x256:r=12:d=2", "-c:v", "libx264", video], { timeoutMs: 30000 });
    const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path: video,
      bytes: statSync(video).size, sha256: hash(readFileSync(video)), width: 192, height: 256, durationMs: 2000 });
    assert.equal(selectAsset(shot.id, asset.id), true);
    const assembly = await (await import("../src/assembly/assembly.ts")).createAssemblyFromEpisode(episode.id);
    assert.equal(assembly.ok, true);
    writeFileSync(join(directory, "fixture.json"), JSON.stringify({ dramaId: drama.id, episodeId: episode.id, shotId: shot.id, itemId: item.id, assemblyId: assembly.assembly.id, jobs }));
    db.close(); process.disconnect?.();
  } else {
    await import("../src/server.ts");
    // Controlled fixture transitions represent background completion. They are
    // never browser commands and never invoke a supplier or resume old work.
    const f = JSON.parse(readFileSync(join(directory, "fixture.json"), "utf8"));
    const { getJob } = await import("../src/engine/runner.ts");
    const { reconcileResultOnce } = await import("../src/engine/result-receipts.ts");
    process.on("message", async message => {
      try {
        assert.ok(Object.hasOwn(f.jobs, message.kind));
        const id = f.jobs[message.kind];
        assert.ok(["queued", "running", "failed", "cancelled", "pending", "receipt", "stale"].includes(message.state));
        const status = ["pending", "receipt", "stale"].includes(message.state) ? "succeeded" : message.state;
        run("UPDATE jobs SET status=?,error_json=NULL WHERE id=?", status, id);
        run("DELETE FROM job_result_receipts WHERE job_id=?", id);
        if (["receipt", "stale"].includes(message.state)) {
          const result = { ok: true, status: "succeeded", job: getJob(id), note: "后台结果已就绪" };
          if (message.kind === "prompt") Object.assign(result, { target: "keyframe", result: { target: "keyframe", prompt: "后台完成的当前关键帧提示词", panels: [] } });
          if (message.kind === "brief") Object.assign(result, { result: { prompt: "后台完成的当前资产设定", negativePrompt: "不要改变轮廓", profileLabel: "隔离回执" }, autoApproved: true });
          if (message.kind === "mount") result.plan = { episodeId: f.episodeId, episodeCode: "TEST", episodeTitle: "只读剧集", shots: [], newEntities: [], warnings: [],
            summary: { shots: 1, totalEntities: 0, matched: 0, toCreate: 0, newRefs: 0, skippedExistingRefs: 0 }, profileLabel: "后台完成的当前挂载方案" };
          if (message.kind === "resplit") result.plan = { shots: [], totalSeconds: 0, warnings: ["后台完成的当前拆镜方案"] };
          await reconcileResultOnce(id, async () => Response.json(result));
          if (message.state === "stale") run("UPDATE job_result_receipts SET version='obsolete-fixture-version' WHERE job_id=?", id);
        }
        process.send?.({ requestId: message.requestId, ok: true });
      } catch (error) { process.send?.({ requestId: message.requestId, error: String(error) }); }
    });
    // Health starts listening before asynchronous startup recovery completes.
    // Establish the baseline only after startup, not midway through migrations.
    process.send?.({ ready: true });
  }
} else {
  assert.ok(arg("--out"), "Explicit evidence directory required");
  const output = resolve(arg("--out")); mkdirSync(output, { recursive: true });
  await new Promise((ok, fail) => { const listener = createServer(); listener.once("error", fail); listener.listen(port, "127.0.0.1", () => listener.close(ok)); });
  const directory = mkdtempSync(join(tmpdir(), "starforge-passive-pages-"));
  const launch = mode => fork(import.meta.filename, ["--child", mode, "--data", directory, "--port", String(port)],
    { cwd: root, windowsHide: true, execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let server, browser, db, log = "";
  const results = [], writes = [], commands = [], external = [], errors = [], reads = [];
  let expectedCases = 0;
  const record = child => { for (const stream of [child.stdout, child.stderr]) stream.on("data", x => { log = (log + x).slice(-24000); }); };
  try {
    const prepare = launch("prepare"); record(prepare);
    await new Promise((ok, fail) => { prepare.once("error", fail); prepare.once("exit", code => code === 0 ? ok() : fail(new Error(log))); });
    const f = JSON.parse(readFileSync(join(directory, "fixture.json"), "utf8"));
    server = launch("serve"); record(server);
    await new Promise((ok, fail) => {
      const timeout = setTimeout(() => fail(new Error("Startup did not complete: " + log)), 30000);
      server.once("error", error => { clearTimeout(timeout); fail(error); });
      server.once("exit", code => { clearTimeout(timeout); fail(new Error(`Server exited ${code}: ${log}`)); });
      server.once("message", message => { clearTimeout(timeout); assert.equal(message.ready, true); ok(); });
    });
    let ready = false;
    for (let n = 0; n < 100; n++) {
      assert.equal(server.exitCode, null, log);
      try { const response = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(1000) });
        const data = await response.json(); assert.deepEqual(data.runtime,
          { backgroundAutomationEnabled: false, distributionAutomationEnabled: false, jimengAutoTakeoverEnabled: false }); ready = true; break;
      } catch { await delay(200); }
    }
    assert.ok(ready, log);
    let requestId = 0;
    const transition = (kind, state) => new Promise((ok, fail) => {
      const id = ++requestId;
      const timeout = setTimeout(() => { server.off("message", receive); fail(new Error("Fixture transition timed out")); }, 5000);
      const receive = message => {
        if (message.requestId !== id) return;
        clearTimeout(timeout); server.off("message", receive);
        message.error ? fail(new Error(message.error)) : ok();
      };
      server.on("message", receive); server.send({ requestId: id, kind, state });
    });
    db = new DatabaseSync(join(directory, "kernel.sqlite"), { readOnly: true }); db.exec("PRAGMA query_only=ON");
    const snapshot = () => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => {
      const quoted = '"' + name.replaceAll('"', '""') + '"';
      const rows = db.prepare(`SELECT * FROM ${quoted}`).all().map(row => JSON.stringify(row)).sort();
      return [name, hash(JSON.stringify(rows))];
    }));
    const baseline = snapshot();
    const { chromium } = await import(pathToFileURL(resolve(process.env.STARFORGE_TEST_PLAYWRIGHT ?? "C:/Users/赵元章/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs")));
    browser = await chromium.launch({ headless: true, executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? "C:/Users/赵元章/AppData/Local/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-win64/chrome-headless-shell.exe" });
    const routes = [
      ["home", "", "/api/dramas"], ["drama", `drama/${f.dramaId}`, `/api/dramas/${f.dramaId}`],
      ["episode", `episode/${f.episodeId}`, `/api/episodes/${f.episodeId}`],
      ["shot", `shot/${f.shotId}`, `/api/shots/${f.shotId}`],
      ["assets", "assets", "/api/asset-items"], ["entity", `drama/${f.dramaId}/entity/prop/CONSOLE`, "/api/asset-items"],
      ["asset", `asset/${f.itemId}`, `/api/asset-items/${f.itemId}`],
      ["tasks", "tasks", "/api/jobs"], ["profiles", "profiles", "/api/profiles"],
      ["assembly", "assembly", "/api/assemblies"], ["distribution", "distribution", "/api/distribution/tasks"],
      ["assembly-detail", `assembly/${f.assemblyId}`, `/api/assemblies/${f.assemblyId}`],
      ["review-prompt", `shot/${f.shotId}/review/${f.jobs.prompt}`, `/api/shots/${f.shotId}/write-prompt/codex/${f.jobs.prompt}`],
      ["review-brief", `asset/${f.itemId}/review/${f.jobs.brief}`, `/api/asset-items/${f.itemId}/design-brief/${f.jobs.brief}`],
      ["review-mount", `episode/${f.episodeId}/review/${f.jobs.mount}`, `/api/episodes/${f.episodeId}/mount-assets/codex/${f.jobs.mount}`],
      ["review-resplit", `episode/${f.episodeId}/review/${f.jobs.resplit}`, `/api/episodes/${f.episodeId}/resplit/codex/${f.jobs.resplit}`],
    ];
    const reviewRoutes = routes.filter(([name]) => name.startsWith("review-"));
    const stateCases = reviewRoutes.flatMap(([name, path, read]) => ["queued", "running", "failed", "cancelled", "receipt", "stale", "background", "background-cancelled", "late-route",
      ...(["review-prompt", "review-brief"].includes(name) ? ["background-edited"] : [])].map(state => [`${state}-${name}`, path, read, state, name.slice(7)]));
    const allCases = [...routes, ...reviewRoutes.map(([name, path, read]) => [`resume-${name}`, path, read]), ...stateCases]
      .filter(([name]) => !arg("--case") || new RegExp(arg("--case")).test(name));
    expectedCases = allCases.length; assert.ok(expectedCases > 0);
    for (const [name, routePath, expectedRead, state, kind] of allCases) {
      if (state) await transition(kind, state.startsWith("background") ? "pending" : state === "late-route" ? "receipt" : state);
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
      await context.addInitScript(id => localStorage.setItem("kernel.dramaId", id), f.dramaId);
      const page = await context.newPage(); page.setDefaultTimeout(7000);
      page.on("pageerror", error => errors.push({ name, error: error.message }));
      const startWrites = writes.length, startErrors = errors.length;
      const beforeCase = snapshot(), beforeJobIds = new Set(db.prepare("SELECT id FROM jobs").all().map(row => row.id));
      let allowAdvance = false;
      let releaseLate;
      const lateGate = new Promise(ok => { releaseLate = ok; });
      let lateHeld = false;
      await context.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin !== origin) { external.push({ name, origin: url.origin }); return route.abort(); }
        if (!["GET", "HEAD"].includes(request.method())) {
          const child = allowAdvance ? db.prepare("SELECT capability,target_id,input_json FROM jobs WHERE id=?").get(url.pathname.split("/").at(-1)) : null;
          const expectedParent = expectedRead.split("/").at(-1);
          const isOriginalRetry = child?.capability === "text" && JSON.parse(child.input_json).options?.retryOfJobId === expectedParent
            && url.pathname.slice(0, url.pathname.lastIndexOf("/")) === expectedRead.slice(0, expectedRead.lastIndexOf("/"));
          if (allowAdvance && request.method() === "POST" && (url.pathname === expectedRead || isOriginalRetry)) {
            const response = await route.fetch();
            commands.push({ name, path: url.pathname, status: response.status() });
            return route.fulfill({ response });
          }
          writes.push({ name, method: request.method(), path: url.pathname });
          return route.fulfill({ status: 403, json: { ok: false, error: { message: "只读页面不允许业务命令" } } });
        }
        if (url.pathname.startsWith("/api/")) reads.push({ name, path: url.pathname });
        if (state === "late-route" && url.pathname === expectedRead && !lateHeld) {
          const response = await route.fetch(); lateHeld = true;
          await lateGate; return route.fulfill({ response }).catch(() => {});
        }
        return route.continue();
      });
      try {
        await page.goto(`${origin}/#/${routePath}`);
        await page.locator(".workspace-project-switcher select").waitFor();
        // Cover automatic effects and a subsequent polling interval, not just
        // initial HTML. No click authorizes result advancement in this phase.
        await delay(2600);
        assert.equal(writes.length, startWrites, JSON.stringify(writes.slice(startWrites)));
        assert.ok(reads.some(r => r.name === name && r.path === expectedRead), `Missing expected read ${expectedRead}`);
        assert.equal(errors.length, startErrors, JSON.stringify(errors.slice(startErrors)));
        assert.equal(await page.getByText("当前页面加载失败，系统没有退出", { exact: true }).count(), 0);
        assert.deepEqual(snapshot(), beforeCase, `${name}: passive page modified business tables`);
        const continueButton = page.getByRole("button", { name: "继续处理原任务结果", exact: true });
        const promptPage = routePath.startsWith("shot/");
        if (promptPage) assert.equal(await continueButton.count(), 0, "Prompt handoff must not require a manual continue button");
        else if (name.startsWith("review-") || name.startsWith("resume-") || state === "stale" || state?.startsWith("background")) await continueButton.waitFor();
        const finishedResult = () => kind === "prompt" ? page.getByRole("textbox", { name: "关键帧生图提示词", exact: true })
          : kind === "brief" ? page.getByRole("textbox", { name: "正向生图提示词", exact: true }) : null;
        const expectedResult = kind === "prompt" ? "后台完成的当前关键帧提示词" : "后台完成的当前资产设定";
        const waitResult = async () => {
          if (finishedResult()) {
            const deadline = Date.now() + 7000;
            while (await finishedResult().inputValue() !== expectedResult) {
              assert.ok(Date.now() < deadline, "Background receipt was not displayed"); await delay(50);
            }
          }
          else await page.getByText(kind === "mount" ? "模型：后台完成的当前挂载方案" : "⚠ 后台完成的当前拆镜方案", { exact: true }).waitFor();
        };
        if (state === "receipt") { await waitResult(); assert.equal(await continueButton.count(), 0); }
        if (["queued", "running", "failed", "cancelled"].includes(state)) assert.equal(await continueButton.count(), 0, "No continuation of unfinished/cancelled work");
        if (state === "cancelled") await page.getByText("原任务已取消，不会自动恢复或重新提交。", { exact: true }).waitFor();
        if (state === "stale") {
          if (finishedResult()) assert.notEqual(await finishedResult().inputValue(), expectedResult, "Obsolete receipt must not become editable current result");
          else assert.equal(await page.getByText(kind === "mount" ? "模型：后台完成的当前挂载方案" : "⚠ 后台完成的当前拆镜方案", { exact: true }).count(), 0);
        }
        if (state?.startsWith("background")) {
          if (state === "background-edited") await finishedResult().fill("人工新输入必须保留");
          await transition(kind, state === "background-cancelled" ? "cancelled" : "receipt");
          const afterBackground = snapshot();
          if (state === "background-edited") {
            await page.getByText(kind === "prompt" ? "查看已完成的关键帧提示词（未覆盖手动修改）" : "查看已完成的资产设定（未覆盖手动修改）", { exact: true }).click();
            assert.equal(await page.getByRole("textbox", { name: kind === "prompt" ? "待载入的关键帧提示词" : "待载入的资产设定", exact: true }).inputValue(), expectedResult);
            assert.equal(await finishedResult().inputValue(), "人工新输入必须保留");
          } else if (state === "background-cancelled") await page.getByText("原任务已取消，不会自动恢复或重新提交。", { exact: true }).waitFor();
          else await waitResult();
          assert.equal(await continueButton.count(), 0, "Background result must retire the stale manual-continue notice");
          assert.deepEqual(snapshot(), afterBackground, "Observing background receipt must not advance work");
        }
        if (state === "late-route") {
          assert.ok(lateHeld, "Must hold an actual old response before leaving");
          await page.evaluate(() => { location.hash = "#/tasks"; });
          await delay(100); releaseLate(); await delay(500);
          assert.equal(await continueButton.count(), 0);
          assert.equal(await page.getByRole("textbox", { name: "关键帧生图提示词", exact: true }).count(), 0);
          assert.deepEqual(snapshot(), beforeCase);
        }
        if (name === "resume-review-prompt") {
          await transition("prompt", "receipt");
          const afterBackground = snapshot();
          await page.waitForFunction(() => document.querySelector('textarea[aria-label="关键帧生图提示词"]')?.value === "后台完成的当前关键帧提示词");
          assert.equal(await continueButton.count(), 0);
          assert.deepEqual(snapshot(), afterBackground, "Reading the background handoff must not write business data");
          assert.equal(commands.filter(command => command.name === name).length, 0, "Prompt page must not POST to continue");
        } else if (name.startsWith("resume-")) {
          allowAdvance = true;
          await page.getByRole("button", { name: "继续处理原任务结果", exact: true }).click();
          const started = Date.now();
          while (!commands.some(command => command.name === name)) {
            assert.ok(Date.now() - started < 10000, "Explicit continuation did not reach the original result endpoint"); await delay(25);
          }
          await delay(200);
          assert.equal(commands.filter(command => command.name === name && command.path === expectedRead).length, 1, "One click duplicated original advancement");
          assert.equal(await page.getByRole("button", { name: "继续处理原任务结果", exact: true }).count(), 0);
          for (const table of ["dramas", "episodes", "shots", "asset_items", "assets", "shot_asset_refs"])
            assert.equal(snapshot()[table], baseline[table], "Invalid old result must not overwrite confirmed sources: " + table);
          const newJobs = db.prepare("SELECT id,capability,target_id FROM jobs").all().filter(row => !beforeJobIds.has(row.id));
          assert.ok(newJobs.length <= 1, "An invalid result may at most queue its bounded text correction");
          assert.ok(newJobs.every(job => job.capability === "text" && [f.shotId, f.itemId, f.episodeId].includes(job.target_id)));
          assert.equal(writes.length, startWrites, "Continuation issued a non-authorized follow-up");
        }
        assert.equal(writes.length, startWrites, JSON.stringify(writes.slice(startWrites)));
        assert.equal(errors.length, startErrors, JSON.stringify(errors.slice(startErrors)));
        if (!name.startsWith("resume-") && !state?.startsWith("background")) assert.deepEqual(snapshot(), beforeCase);
        results.push({ name, passed: true });
      } catch (error) {
        results.push({ name, passed: false, error: String(error) });
        await page.screenshot({ path: join(output, `${name}-failed.png`) }).catch(() => {});
      } finally { releaseLate(); await context.close(); }
      console.log(JSON.stringify(results.at(-1)));
    }
    assert.equal(external.length, 0);
    assert.ok(results.every(r => r.passed), "Passive navigation failures; inspect result.json");
  } finally {
    const report = { verifiedAt: new Date().toISOString(), passed: results.length === expectedCases && results.every(r => r.passed), selectedPattern: arg("--case") ?? null, expectedCases, results, writes, commands, external, errors, reads, directory };
    writeFileSync(join(output, "result.json"), JSON.stringify(report, null, 2));
    writeFileSync(join(output, "server.log"), log);
    await browser?.close(); db?.close();
    if (server && server.exitCode === null) { const stopped = new Promise(ok => server.once("exit", ok)); server.kill(); await stopped; }
  }
}
