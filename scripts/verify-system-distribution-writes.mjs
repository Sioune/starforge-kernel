// Actual built UI and API; fresh private task/media fixtures, no platform worker.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, relative } from "node:path";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const arg = name => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
const root = resolve(import.meta.dirname, ".."), names = ["save-edit", "save-clear", "save-switch", "save-platform",
  "prepare-edit", "prepare-revert", "prepare-switch", "prepare-platform", "prepare-leave", "prepare-preset", "prepare-unchanged", "save-failure", "save-retry", "save-read-edit",
  "create-edit", "create-clear", "create-switch", "create-platform", "create-leave", "create-unchanged", "create-read-edit", "create-failure", "create-retry"];
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
if (arg("--child")) {
  const directory = resolve(arg("--data")), port = Number(arg("--port"));
  assert.match(relative(tmpdir(), directory), /^starforge-distribution-writes-[^/\\]+$/);
  assert.ok(port >= 8920 && port <= 8929);
  Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory, KERNEL_MEDIA_RESOURCE_DB: join(directory, "resources.sqlite"),
    KERNEL_DISTRIBUTION_POSTERS_DIR: join(directory, "posters"), KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0",
    KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0", KERNEL_SERVE_WEB: "1",
    KERNEL_WEB_DIST_DIR: join(root, "dist/web"), HOST: "127.0.0.1", PORT: String(port) });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    assert.equal(url.origin, `http://127.0.0.1:${port}`, "No external network permitted"); return originalFetch(input, init);
  };
  const { db } = await import("../src/db.ts");
  if (arg("--child") === "prepare") {
    (await import("../src/providers/seed.ts")).seedProfilesIfEmpty();
    await import("../src/distribution/distribution.ts");
    const { createDrama, createEpisode } = await import("../src/domain.ts");
    const fixtures = {}, now = new Date().toISOString();
    const media = join(directory, "fixture.mp4"), cover = join(directory, "fixture.png");
    writeFileSync(media, "fixture for file presence, not real media quality");
    const png = Buffer.alloc(24); png[0] = 0x89; png.write("PNG", 1); png.write("IHDR", 8);
    png.writeUInt32BE(1080, 16); png.writeUInt32BE(1440, 20); writeFileSync(cover, png);
    mkdirSync(join(directory, "posters"), { recursive: true });
    writeFileSync(join(directory, "posters", "E03_验证集3.png"), png);
    for (const name of names) {
      const drama = createDrama({ title: `发行隔离 ${name}` }), tasks = [];
      for (let i = 0; i < (name.startsWith("create-") ? 3 : 2); i++) {
        const episode = createEpisode({ dramaId: drama.id, code: `E0${i + 1}`, title: `验证集${i + 1}` });
        const assembly = `asm_${name}_${i}`, render = `rnd_${name}_${i}`, subtitle = `st_${name}_${i}`, id = `dst_${name}_${i}`;
        db.prepare("INSERT INTO assemblies(id,episode_id,title,created_at,updated_at) VALUES (?,?,?,?,?)").run(assembly, episode.id, name, now, now);
        db.prepare("INSERT INTO assembly_renders(id,assembly_id,status,output_path,created_at) VALUES (?,?,'succeeded',?,?)").run(render, assembly, media, now);
        db.prepare("INSERT INTO assembly_subtitle_tracks(id,assembly_id,source_render_id,source_edl_hash,alignment_mode,status,cues_json,output_path,created_at,updated_at,priority) VALUES (?,?,?,'fixture','auto','succeeded','[]',?,?,?,0)")
          .run(subtitle, assembly, render, media, now, now);
        if (i === 2) continue;
        db.prepare("INSERT INTO distribution_tasks(id,drama_id,platform,render_id,subtitle_track_id,media_kind,status,title,description,hashtags_json,cover_path,publish_mode,visibility,author_declaration,collection_name,interaction_json,browser_json,created_at,updated_at) VALUES (?,?,'kuaishou',?,?,'subtitle-burned','draft',?,'初始描述','[]',?,'immediate','public','ai-generated','','{}','{}',?,?)")
          .run(id, drama.id, render, subtitle, `初始标题${i}`, cover, now, now);
        tasks.push({ id, episodeId: episode.id });
      }
      fixtures[name] = { dramaId: drama.id, tasks, newRenderId: `rnd_${name}_2`, newTitle: drama.title.slice(0, 20) };
    }
    writeFileSync(join(directory, "fixture.json"), JSON.stringify(fixtures)); db.close(); process.disconnect?.();
  } else await import("../src/server.ts");
} else {
  assert.ok(arg("--out")); const output = resolve(arg("--out")); mkdirSync(output, { recursive: true });
  const directory = mkdtempSync(join(tmpdir(), "starforge-distribution-writes-")), port = 8926, origin = `http://127.0.0.1:${port}`;
  await new Promise((ok, fail) => { const s = createServer(); s.once("error", fail); s.listen(port, "127.0.0.1", () => s.close(ok)); });
  const launch = mode => fork(import.meta.filename, ["--child", mode, "--data", directory, "--port", String(port)],
    { cwd: root, windowsHide: true, execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let server, browser, db, log = ""; const results = [], commands = [], denied = [], errors = [];
  const record = child => { for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { log = (log + data).slice(-24000); }); };
  const wait = async (predicate, label) => { const start = Date.now(); while (!await predicate()) { assert.ok(Date.now() - start < 12000, label); await delay(25); } };
  try {
    const prepare = launch("prepare"); record(prepare);
    await new Promise((ok, fail) => { prepare.once("error", fail); prepare.once("exit", code => code === 0 ? ok() : fail(new Error(log))); });
    const fixtures = JSON.parse(readFileSync(join(directory, "fixture.json"), "utf8"));
    server = launch("serve"); record(server);
    await wait(async () => { assert.equal(server.exitCode, null, log); try {
      const response = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(1000) }); const data = await response.json();
      assert.deepEqual(data.runtime, { backgroundAutomationEnabled: false, distributionAutomationEnabled: false, jimengAutoTakeoverEnabled: false }); return true;
    } catch { return false; } }, "Private server ready");
    db = new DatabaseSync(join(directory, "kernel.sqlite"), { readOnly: true }); db.exec("PRAGMA query_only=ON");
    const immutable = () => hash(["dramas", "episodes", "assets", "jobs", "episode_pipelines", "assembly_renders", "assembly_subtitle_tracks"].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()));
    const baseline = immutable();
    const { chromium } = await import(pathToFileURL(resolve(process.env.STARFORGE_TEST_PLAYWRIGHT ?? "C:/Users/赵元章/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs")));
    browser = await chromium.launch({ headless: true, executablePath: process.env.STARFORGE_TEST_CHROMIUM ?? "C:/Users/赵元章/AppData/Local/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-win64/chrome-headless-shell.exe" });
    for (const name of names) {
      const f = fixtures[name], id = f.tasks[0].id, base = `/api/distribution/tasks/${id}`;
      const creating = name.startsWith("create-");
      const outside = () => hash(creating
        ? db.prepare("SELECT * FROM distribution_tasks WHERE render_id<>? ORDER BY id").all(f.newRenderId)
        : db.prepare("SELECT * FROM distribution_tasks WHERE id<>? ORDER BY id").all(id)); const protectedBefore = outside();
      const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
      await context.addInitScript(dramaId => localStorage.setItem("kernel.dramaId", dramaId), f.dramaId);
      const page = await context.newPage(); page.setDefaultTimeout(5000); page.on("dialog", dialog => dialog.accept());
      page.on("pageerror", error => errors.push({ name, message: error.message }));
      let release, held = false, holdNext = true, readRelease, readHeld = false, holdRead = false; const actual = [];
      await context.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url()), method = request.method();
        if (url.origin !== origin) { denied.push({ name, url: url.origin }); return route.abort(); }
        if (["GET", "HEAD"].includes(method)) {
          if (holdRead && url.pathname === "/api/distribution/tasks" && url.searchParams.get("dramaId") === f.dramaId) {
            holdRead = false; const response = await route.fetch(); readHeld = true;
            await new Promise(done => { readRelease = done; });
            try { await route.fulfill({ response }); } catch { /* older read cancelled */ } return;
          }
          return route.continue();
        }
        const allowed = creating ? method === "POST" && url.pathname === "/api/distribution/tasks"
          && request.postDataJSON()?.renderId === f.newRenderId && request.postDataJSON()?.dramaId === f.dramaId
          && request.postDataJSON()?.platform === "kuaishou"
          : method === "PATCH" && url.pathname === base || name === "prepare-unchanged" && method === "POST" && url.pathname === base + "/actions/queue-prepare";
        if (!allowed) { denied.push({ name, method, path: url.pathname }); return route.fulfill({ status: 403, json: { ok: false, error: { message: "Unconfirmed follow-up prohibited" } } }); }
        if (["save-failure", "save-retry", "create-failure", "create-retry"].includes(name) && holdNext) {
          holdNext = false; held = true; await new Promise(done => { release = done; });
          return route.fulfill({ status: 503, json: { ok: false, error: { message: "隔离网络失败" } } });
        }
        const response = await route.fetch(); const command = { name, method, path: url.pathname, status: response.status() };
        commands.push(command); actual.push(command);
        if (holdNext && (method === "PATCH" || creating)) { holdNext = false; held = true; await new Promise(done => { release = done; }); }
        try { await route.fulfill({ response }); } catch { /* route deliberately left */ }
      });
      try {
        await page.goto(origin + "/#/distribution");
        await page.locator(".distribution-task-row").filter({ hasText: id }).click();
        const title = page.getByRole("textbox", { name: "作品标题", exact: true }); await wait(async () => await title.inputValue() === "初始标题0", "Initial draft");
        if (creating) {
          const createButton = page.getByRole("button", { name: "创建快手任务", exact: true });
          await createButton.click(); await wait(() => held, "Held actual create response");
          if (["create-edit", "create-failure", "create-retry"].includes(name)) await title.fill("创建期间未保存");
          if (name === "create-clear") await title.fill("");
          if (name === "create-switch") {
            await page.locator(".distribution-task-row").filter({ hasText: f.tasks[1].id }).click(); await title.fill("另一任务未保存");
          }
          if (name === "create-platform") await page.getByRole("button", { name: "抖音", exact: true }).click();
          if (name === "create-leave") {
            await page.evaluate(episode => { location.hash = `#/episode/${episode}`; }, f.tasks[1].episodeId);
            await page.getByRole("heading", { name: "本集内容", exact: true }).waitFor();
          }
          if (name === "create-read-edit") holdRead = true;
          release();
          if (name === "create-read-edit") {
            await wait(() => readHeld, "Post-create read held"); await title.fill("新任务继续编辑"); readRelease();
          }
          if (!["create-platform", "create-leave"].includes(name))
            await wait(() => page.getByRole("button", { name: "保存参数", exact: true }).isEnabled(), "Create completed");
          else await delay(400);
          if (["create-edit", "create-clear", "create-switch", "create-failure", "create-retry", "create-read-edit"].includes(name)) {
            const expected = name === "create-clear" ? "" : name === "create-switch" ? "另一任务未保存" : name === "create-read-edit" ? "新任务继续编辑" : "创建期间未保存";
            assert.equal(await title.inputValue(), expected, "Create receipt preserves newer draft");
          }
          if (name === "create-platform") assert.equal(await page.locator(".distribution-platform-tabs .active").innerText(), "抖音");
          if (name === "create-retry") {
            await createButton.click(); await wait(() => actual.length === 1, "Retry actual creation");
            await wait(() => page.getByRole("button", { name: "保存参数", exact: true }).isEnabled(), "Retry completed");
          }
          const created = db.prepare("SELECT * FROM distribution_tasks WHERE render_id=?").all(f.newRenderId);
          assert.equal(created.length, name === "create-failure" ? 0 : 1);
          assert.equal(actual.length, created.length);
          assert.ok(actual.every(command => command.method === "POST" && command.status === 201));
          if (created.length) { assert.equal(created[0].status, "draft"); assert.equal(created[0].title, f.newTitle); }
          if (["create-unchanged", "create-retry", "create-read-edit"].includes(name)) {
            assert.match(await page.locator(".distribution-task-row.active").innerText(), new RegExp(created[0].id));
            assert.equal(await title.inputValue(), name === "create-read-edit" ? "新任务继续编辑" : f.newTitle);
          }
          if (["create-edit", "create-clear", "create-switch", "create-failure"].includes(name))
            assert.match(await page.locator(".distribution-task-row.active").innerText(), new RegExp(name === "create-switch" ? f.tasks[1].id : id));
          assert.equal(denied.filter(item => item.name === name).length, 0);
          assert.equal(outside(), protectedBefore); assert.equal(immutable(), baseline);
          results.push({ name, passed: true, realCommands: actual.length });
          console.log(JSON.stringify(results.at(-1)));
          continue;
        }
        await title.fill("提交标题");
        if (name === "prepare-preset") await page.locator(".distribution-form-grid label").filter({ hasText: "发布时间" }).locator("select").selectOption("scheduled");
        await page.getByRole("button", { name: name.startsWith("prepare") ? "准备到快手" : "保存参数", exact: true }).click();
        await wait(() => held, "Held actual save response");
        if (["save-edit", "prepare-edit", "save-failure", "save-retry"].includes(name)) await title.fill("最新未保存标题");
        if (name === "save-clear") await title.fill("");
        if (name === "prepare-revert") { await title.fill("中间修改"); await title.fill("提交标题"); }
        if (name === "prepare-preset") await page.getByRole("button", { name: "明天 12:00", exact: true }).click();
        if (["save-switch", "prepare-switch"].includes(name)) { await page.locator(".distribution-task-row").filter({ hasText: f.tasks[1].id }).click(); await title.fill("另一任务未保存"); }
        if (["save-platform", "prepare-platform"].includes(name)) await page.getByRole("button", { name: "抖音", exact: true }).click();
        if (name === "prepare-leave") { await page.evaluate(episode => { location.hash = `#/episode/${episode}`; }, f.tasks[1].episodeId); await page.getByRole("heading", { name: "本集内容", exact: true }).waitFor(); }
        if (name === "save-read-edit") holdRead = true;
        release();
        if (name === "save-read-edit") {
          await wait(() => readHeld, "Actual post-save read held"); await title.fill("最新未保存标题"); readRelease();
        }
        if (!["save-platform", "prepare-platform", "prepare-leave", "prepare-unchanged"].includes(name))
          await wait(() => page.getByRole("button", { name: "保存参数", exact: true }).isEnabled(), "Command finished");
        else await delay(400);
        if (["save-edit", "save-clear", "save-switch", "prepare-switch", "prepare-edit", "prepare-revert", "save-failure", "save-retry", "save-read-edit"].includes(name)) {
          const expected = name === "save-clear" ? "" : name.endsWith("switch") ? "另一任务未保存" : name === "prepare-revert" ? "提交标题" : "最新未保存标题";
          assert.equal(await title.inputValue(), expected, "Late save must preserve current draft");
        }
        if (["save-platform", "prepare-platform"].includes(name)) assert.equal(await page.locator(".distribution-platform-tabs .active").innerText(), "抖音");
        if (name === "save-retry") {
          await page.getByRole("button", { name: "保存参数", exact: true }).click();
          await wait(() => actual.length === 1, "Retry actual save");
          await wait(() => page.getByRole("button", { name: "保存参数", exact: true }).isEnabled(), "Retry completed");
          assert.equal(await title.inputValue(), "最新未保存标题");
        }
        if (name === "prepare-unchanged") await wait(() => actual.some(command => command.method === "POST"), "Confirmed unchanged follow-up");
        else assert.equal(actual.filter(command => command.method === "POST").length, 0);
        assert.equal(denied.filter(item => item.name === name).length, 0, "Old confirmation must not attempt another action");
        const saved = db.prepare("SELECT title,status FROM distribution_tasks WHERE id=?").get(id);
        assert.equal(saved.title, name === "save-failure" ? "初始标题0" : name === "save-retry" ? "最新未保存标题" : "提交标题");
        assert.equal(saved.status, name === "prepare-unchanged" ? "queued_prepare" : "draft");
        assert.ok(actual.every(command => command.status === 200)); assert.equal(outside(), protectedBefore); assert.equal(immutable(), baseline);
        results.push({ name, passed: true, realCommands: actual.length });
      } catch (error) { results.push({ name, passed: false, error: String(error) }); await page.screenshot({ path: join(output, `${name}.png`) }); }
      finally { release?.(); readRelease?.(); await context.close(); }
      console.log(JSON.stringify(results.at(-1)));
    }
    const report = { at: new Date().toISOString(), source: root, directory, passed: results.every(x => x.passed) && !errors.length && !denied.length,
      productionTouched: false, actualBackendWrites: true, platformWorkersEnabled: false, syntheticMediaFixture: true, results, commands, denied, errors };
    writeFileSync(join(output, "result.json"), JSON.stringify(report, null, 2)); assert.equal(report.passed, true);
  } finally {
    writeFileSync(join(output, "server.log"), log); await browser?.close(); db?.close();
    if (server && server.exitCode === null) { const exited = new Promise(done => server.once("exit", done)); server.kill(); await exited; }
  }
}
