// Real built workbench and backend commands, private fresh fixtures only.
// Analysis text/preview responses are explicit model substitutes; application,
// uploads, references and shot creation are forwarded to the actual backend.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const arg = key => { const at = process.argv.indexOf(key); return at < 0 ? undefined : process.argv[at + 1]; };
const root = resolve(import.meta.dirname, "..");
const names = ["resplit-pending-settings", "resplit-apply-settings", "resplit-force-settings", "resplit-leave",
  "mount-selection", "mount-leave", "mount-analysis-route", "mount-mode-snapshot", "reference-role", "reference-leave",
  "reference-next-role", "create-title", "create-leave", "picker-pages", "picker-filter-race", "picker-apply-filter", "picker-leave", "picker-retry"];
const hash = value => createHash("sha256").update(value).digest("hex");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const isolated = value => {
  const path = resolve(value), local = relative(resolve(tmpdir()), path);
  assert.match(local, /^starforge-episode-actions-[^/\\]+$/, "Fresh OS Temp fixture only"); return path;
};

if (arg("--child")) {
  const directory = isolated(arg("--data")), port = Number(arg("--port")); assert.ok(port >= 8920 && port <= 8929);
  Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory, KERNEL_MEDIA_RESOURCE_DB: join(directory, "resources.sqlite"),
    KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0",
    KERNEL_SERVE_WEB: "1", KERNEL_WEB_DIST_DIR: join(root, "dist/web"), HOST: "127.0.0.1", PORT: String(port) });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    assert.equal(url.origin, `http://127.0.0.1:${port}`, "No model/platform request permitted"); return originalFetch(input, init);
  };
  const { db } = await import("../src/db.ts");
  if (arg("--child") === "prepare") {
    (await import("../src/providers/seed.ts")).seedProfilesIfEmpty();
    const { createDrama, createEpisode, createShot, createShotAsset } = await import("../src/domain.ts");
    const { createAssetItem } = await import("../src/assets/asset-items.ts");
    const { planEpisodeMountingFromOutput } = await import("../src/assets/asset-mounting.ts");
    const { validateResplitPlan } = await import("../src/import/shot-resplit.ts");
    const fixtures = {};
    for (const [index, name] of [...names, "protected-control"].entries()) {
      const drama = createDrama({ title: `深层操作隔离 ${name}`, enginePreferences: { automationMode: "deepseek",
        "kernel.engine.asset-mount.text": name === "mount-mode-snapshot" ? "text-codex-local" : "text-deepseek",
        "kernel.engine.episode-resplit.text": "text-deepseek" } });
      const episode = createEpisode({ dramaId: drama.id, code: "TEST", title: name,
        synopsis: "控制台的指示灯由暗转亮。", sourceScript: "控制台的指示灯由暗转亮。" });
      const shot = createShot({ episodeId: episode.id, code: "SH001", title: name, prompt: "控制台的指示灯保持熄灭，操作杆锁定在中央位置。" });
      const items = ["控制台", "指示灯"].map((entityName, i) => createAssetItem({ dramaId: drama.id, kind: "prop", itemType: "prop-master",
        category: "prop-key", entityCode: `ACTION${index}_${i}`, entityName, title: entityName, prompt: `${entityName}固定形制。` }));
      const mount = planEpisodeMountingFromOutput(episode.id, JSON.stringify({ shots: [{ index: 1, characters: [], locations: [],
        props: items.map(x => x.entityName) }], newEntities: [] }), "模型结果替身");
      assert.ok(mount.ok, JSON.stringify(mount)); assert.equal(mount.plan.shots[0].entities.length, 2);
      const validated = validateResplitPlan({ shots: [{ title: "指示灯亮起", durationSec: 10, logline: "控制台的指示灯由暗转亮，操作杆仍保持锁定。",
        firstFrame: "控制台的指示灯保持熄灭，操作杆固定在中央位置。",
        beats: [{ startSec: 0, endSec: 10, action: "指示灯在控制台上逐渐亮起并持续保持明亮，操作杆全程保持中央锁定位置。" }],
        performance: "画面内没有人物，控制台的指示灯由暗转亮并持续保持明亮。",
        camera: "固定机位中景，始终同时容纳控制台、指示灯与锁定的操作杆。",
        dialogue: [], narration: [], lastFrame: "控制台的指示灯保持明亮，操作杆仍锁定在中央位置。", focusCharacters: [], cognitionTasks: [] }] },
        { minSeconds: 10, maxSeconds: 15, targetSeconds: 90, narrativeEnhancement: true });
      assert.deepEqual(validated.problems, []);
      const plan = { shots: validated.shots, totalSeconds: 10, warnings: validated.advisories, profileLabel: "模型结果替身" };
      let oldAssetId;
      if (name === "resplit-force-settings") {
        const image = join(directory, `${name}.png`); writeFileSync(image, png);
        oldAssetId = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path: image,
          bytes: png.length, width: 1, height: 1, sha256: hash(png) }).id;
      }
      if (name.startsWith("picker-")) {
        for (let i = 0; i < 153; i++) createAssetItem({ dramaId: drama.id, kind: "prop", itemType: "prop-master",
          category: i < 150 ? "prop-key" : "prop-one-off", entityCode: `PICKER${index}_${i}`,
          entityName: `分页道具${String(i).padStart(3, "0")}`, title: `分页道具${String(i).padStart(3, "0")}`, prompt: "测试固定形制。" });
        // Explicit approval fixture, NOT a model or quality-review success claim.
        const image = join(directory, `${name}.png`); writeFileSync(image, png);
        const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path: image,
          bytes: png.length, width: 1, height: 1, sha256: hash(png) });
        db.prepare("UPDATE assets SET shot_id=NULL,asset_item_id=?,selected=1 WHERE id=?").run(items[0].id, asset.id);
        db.prepare("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?").run(asset.id, items[0].id);
      }
      fixtures[name] = { dramaId: drama.id, episodeId: episode.id, shotId: shot.id, itemIds: items.map(x => x.id), oldAssetId,
        title: name, mountPlan: mount.plan, resplitPlan: plan };
    }
    writeFileSync(join(directory, "fixture.json"), JSON.stringify(fixtures, null, 2)); db.close(); process.disconnect?.();
  } else await import("../src/server.ts");
} else {
  assert.ok(arg("--out"), "Explicit evidence directory required");
  const output = resolve(arg("--out")); mkdirSync(output, { recursive: true });
  const directory = mkdtempSync(join(tmpdir(), "starforge-episode-actions-"));
  const port = Number(arg("--port") ?? 8924); assert.ok(port >= 8920 && port <= 8929);
  await new Promise((ok, fail) => { const listener = createServer(); listener.once("error", fail); listener.listen(port, "127.0.0.1", () => listener.close(ok)); });
  const launch = mode => fork(import.meta.filename, ["--child", mode, "--data", directory, "--port", String(port)],
    { cwd: root, windowsHide: true, execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const origin = `http://127.0.0.1:${port}`;
  let server, browser, db, log = "", report;
  const record = child => { for (const stream of [child.stdout, child.stderr]) stream.on("data", x => { log = (log + x).slice(-16000); }); };
  try {
    const prepare = launch("prepare"); record(prepare);
    await new Promise((ok, fail) => { prepare.once("error", fail); prepare.once("exit", code => code === 0 ? ok() : fail(new Error(log))); });
    const fixtures = JSON.parse(readFileSync(join(directory, "fixture.json"), "utf8")); server = launch("serve"); record(server);
    let ready = false;
    for (let n = 0; n < 100; n++) {
      assert.equal(server.exitCode, null, log);
      try { const response = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(1000) }), data = await response.json();
        assert.deepEqual(data.runtime, { backgroundAutomationEnabled: false, distributionAutomationEnabled: false, jimengAutoTakeoverEnabled: false }); ready = true; break;
      } catch { await delay(200); }
    }
    assert.ok(ready, log); db = new DatabaseSync(join(directory, "kernel.sqlite"), { readOnly: true }); db.exec("PRAGMA query_only=ON");
    const rowsHash = (table, where = "", params = []) => {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all(), pk = columns.filter(x => x.pk).sort((a, b) => a.pk - b.pk);
      assert.ok(columns.length, `Missing guard table ${table}`);
      return hash(JSON.stringify(db.prepare(`SELECT * FROM ${table} ${where} ORDER BY ${(pk.length ? pk : columns).map(x => `"${x.name}"`).join(",")}`).all(...params)));
    };
    const outside = f => ({ dramas: rowsHash("dramas"), episodes: rowsHash("episodes", "WHERE id<>?", [f.episodeId]),
      shots: rowsHash("shots", "WHERE episode_id<>?", [f.episodeId]), asset_items: rowsHash("asset_items", "WHERE drama_id<>?", [f.dramaId]),
      assets: rowsHash("assets", "WHERE drama_id<>?", [f.dramaId]),
      shot_references: rowsHash("shot_references", "WHERE shot_id NOT IN (SELECT id FROM shots WHERE episode_id=?)", [f.episodeId]),
      shot_asset_refs: rowsHash("shot_asset_refs", "WHERE shot_id NOT IN (SELECT id FROM shots WHERE episode_id=?)", [f.episodeId]),
      jobs: rowsHash("jobs"), pipelines: rowsHash("episode_pipelines"), dependencies: rowsHash("asset_dependencies"), profiles: rowsHash("provider_profiles"), settings: rowsHash("app_settings") });
    const runtime = process.env.STARFORGE_TEST_PLAYWRIGHT ?? "C:/Users/赵元章/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs";
    const executablePath = process.env.STARFORGE_TEST_CHROMIUM ?? "C:/Users/赵元章/AppData/Local/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-win64/chrome-headless-shell.exe";
    const { chromium } = await import(pathToFileURL(resolve(runtime))); browser = await chromium.launch({ headless: true, executablePath });
    const results = [], commands = [], modelSubstitutes = [], reads = [], denied = [], errors = [];
    const runCase = async (name, test) => {
      const fixture = fixtures[name], before = outside(fixture), writes = [], modelCalls = [];
      const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
      await context.addInitScript(({ id, stale }) => { localStorage.setItem("kernel.dramaId", id);
        localStorage.setItem("kernel.engine.asset-mount.text", stale ? "text-codex-local" : "text-deepseek");
        localStorage.setItem("kernel.engine.episode-resplit.text", "text-deepseek"); }, { id: fixture.dramaId, stale: name === "mount-mode-snapshot" });
      const page = await context.newPage(); page.setDefaultTimeout(5000);
      const allowed = new Set(), holds = [], readHolds = [], readFaults = [], gates = [];
      const ep = `/api/episodes/${fixture.episodeId}`, sh = `/api/shots/${fixture.shotId}`;
      const wait = async (condition, label) => { const start = Date.now(); while (!await condition()) { assert.ok(Date.now() - start < 12000, label); await delay(25); } };
      page.on("pageerror", error => errors.push({ name, error: error.message }));
      await context.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url()), method = request.method(), key = `${method} ${url.pathname}`;
        if (url.origin !== origin) { denied.push({ name, origin: url.origin }); return route.abort(); }
        const model = method === "POST" && [ep + "/resplit/preview", ep + "/mount-assets/preview"].includes(url.pathname);
        if (!["GET", "HEAD"].includes(method) && !model && !allowed.has(key)) {
          denied.push({ name, key }); return route.fulfill({ status: 403, json: { ok: false, error: { message: "范围外操作已阻止" } } });
        }
        if (["GET", "HEAD"].includes(method)) {
          if (url.pathname !== "/api/asset-items" || url.searchParams.get("view") !== "summary") return route.continue();
          const entry = { name, path: url.pathname, query: Object.fromEntries(url.searchParams) }; reads.push(entry);
          if (name.startsWith("picker-")) {
            assert.equal(url.searchParams.get("limit"), "60", "Picker must use bounded pages");
            assert.notEqual(url.searchParams.get("paged"), "false", "Whole-category reads forbidden");
          }
          const fault = readFaults.findIndex(match => match(url));
          if (fault >= 0) { readFaults.splice(fault, 1); return route.fulfill({ status: 503, json: { ok: false, error: { message: "测试注入：资产列表暂不可用" } } }); }
          const at = readHolds.findIndex(x => x.match(url)), held = at < 0 ? null : readHolds.splice(at, 1)[0];
          if (!held) return route.continue();
          const response = await route.fetch();
          await new Promise(release => gates.push({ name: held.name, release }));
          try { await route.fulfill({ response }); } catch { /* Old scope intentionally cancelled. */ }
          return;
        }
        const heldAt = holds.findIndex(x => x.key === key), held = heldAt < 0 ? null : holds.splice(heldAt, 1)[0];
        let response;
        if (model) {
          const entry = { name, path: url.pathname, body: request.postDataJSON() }; modelSubstitutes.push(entry); modelCalls.push(entry);
        } else {
          response = await route.fetch();
          const entry = { name, method, path: url.pathname, status: response.status(),
            body: url.pathname === "/api/uploads" ? { multipart: true } : request.postDataJSON(), result: await response.json() };
          commands.push(entry); writes.push(entry);
        }
        if (held) await new Promise(release => gates.push({ name: held.name, release }));
        try {
          if (model) await route.fulfill({ json: { ok: true, plan: url.pathname.includes("resplit") ? fixture.resplitPlan : fixture.mountPlan } });
          else await route.fulfill({ response });
        } catch { /* Deliberately left/closed UI; server commit remains authoritative. */ }
      });
      const allow = path => allowed.add(`POST ${path}`);
      const hold = (path, name) => holds.push({ key: `POST ${path}`, name });
      const holdRead = (name, match) => readHolds.push({ name, match });
      const failRead = match => readFaults.push(match);
      const committed = async name => { await wait(() => gates.some(x => x.name === name), `Held actual response ${name}`); return gates.find(x => x.name === name); };
      const release = async name => (await committed(name)).release();
      const button = text => page.getByRole("button", { name: text, exact: true });
      const card = title => page.locator(".card").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
      const open = async (target = fixture, kind = /^(reference|picker)-/.test(name) ? "shot" : "episode") => {
        await page.goto(`${origin}/#/${kind}/${kind === "shot" ? target.shotId : target.episodeId}`);
        await page.getByRole("heading", { name: kind === "shot" ? /^SH001/ : /^TEST/ }).waitFor();
        if (kind === "episode") await card("AI 分析并挂载资产").waitFor(); else await card("临时参考图").waitFor();
      };
      const split = () => card("AI 重新拆分镜"), mount = () => card("AI 分析并挂载资产"), reference = () => card("临时参考图");
      const picker = () => card("资产引用");
      const pickerRows = () => picker().locator(".job");
      const openPicker = async () => {
        await picker().getByRole("button", { name: "+ 引用资产", exact: true }).click();
        await picker().getByRole("combobox", { name: "引用资产种类" }).selectOption("prop");
        await wait(async () => await pickerRows().count() === 60 && await picker().getByRole("button", { name: "下一页", exact: true }).isEnabled(), "First bounded prop page");
      };
      const target = () => split().locator('input[placeholder="90"]');
      const startSplit = async () => { await button("AI 重新拆分镜").click(); await split().getByRole("button", { name: "生成正式拆镜方案", exact: true }).click(); };
      const applySplit = () => split().getByRole("button", { name: /^应用到本集/ });
      const analyze = async () => { await mount().getByRole("button", { name: "分析本集", exact: true }).click(); await mount().getByRole("button", { name: /^确认挂载/ }).waitFor(); };
      const shotRows = () => db.prepare("SELECT id,title FROM shots WHERE episode_id=? ORDER BY ord").all(fixture.episodeId);
      const refRows = () => db.prepare("SELECT role,asset_id FROM shot_references WHERE shot_id=? ORDER BY created_at").all(fixture.shotId);
      const upload = async (many = false) => reference().locator('input[type="file"]').setInputFiles((many ? [1, 2] : [1]).map(i => ({ name: `ref${i}.png`, mimeType: "image/png", buffer: png })));
      try {
        await open(); assert.deepEqual(outside(fixture), before, "Page read changed data");
        await test({ fixture, page, ep, sh, wait, allow, hold, holdRead, failRead, committed, release, button, open, split, mount, reference, target,
          startSplit, applySplit, analyze, shotRows, refRows, upload, writes, modelCalls, picker, pickerRows, openPicker });
        assert.deepEqual(outside(fixture), before, "Command changed another project, job, dependency or settings");
        assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get().n, 0, "Generated model jobs forbidden");
        results.push({ name, passed: true, actualCommands: writes.length, modelSubstitutes: modelCalls.length });
      } catch (error) {
        results.push({ name, passed: false, error: String(error), actualCommands: writes.length, modelSubstitutes: modelCalls.length });
        await page.screenshot({ path: join(output, `${name}-failed.png`), fullPage: true }).catch(() => {});
      } finally { for (const gate of gates) gate.release(); await context.close(); }
      console.log(JSON.stringify(results.at(-1)));
    };
    await runCase("resplit-pending-settings", async c => {
      c.allow(c.ep + "/resplit/apply"); c.hold(c.ep + "/resplit/preview", "preview"); await c.startSplit(); await c.committed("preview");
      await c.target().fill("120"); await c.release("preview"); await c.button("载入原方案及原设置").waitFor();
      assert.equal(await c.target().inputValue(), "120"); assert.equal(await c.applySplit().count(), 0);
      await c.button("载入原方案及原设置").click(); assert.equal(await c.target().inputValue(), "90"); await c.applySplit().click();
      await c.wait(() => c.writes.length === 1 && c.writes[0].result.applied === true, "Actual resplit applied");
      assert.equal(c.writes[0].body.targetSeconds, 90); assert.equal(c.shotRows()[0].title, "指示灯亮起");
    });
    await runCase("resplit-apply-settings", async c => {
      c.allow(c.ep + "/resplit/apply"); c.hold(c.ep + "/resplit/apply", "apply"); await c.startSplit(); await c.applySplit().click(); await c.committed("apply");
      await c.target().fill(""); await c.release("apply"); await c.page.getByText("已应用提交时的拆镜方案；应用期间的新设置已保留，尚未应用。", { exact: true }).waitFor();
      assert.equal(await c.target().inputValue(), ""); assert.equal(c.shotRows()[0].title, "指示灯亮起"); assert.equal(c.writes.length, 1);
    });
    await runCase("resplit-force-settings", async c => {
      c.allow(c.ep + "/resplit/apply"); await c.startSplit(); await c.applySplit().click(); await c.split().getByRole("button", { name: /^我确认，强制替换/ }).waitFor();
      assert.equal(c.writes[0].result.applied, false); await c.target().fill("100");
      assert.equal(await c.split().getByRole("button", { name: /^我确认，强制替换/ }).count(), 0, "Old force consent invalidated");
      await c.button("载入原方案及原设置").click(); await c.applySplit().click(); await c.split().getByRole("button", { name: /^我确认，强制替换/ }).click();
      await c.wait(() => c.writes.length === 3 && c.writes[2].result.applied === true, "Explicit actual force applied");
      const old = db.prepare("SELECT shot_id,path FROM assets WHERE id=?").get(c.fixture.oldAssetId); assert.equal(old.shot_id, null); assert.ok(old.path);
      assert.equal(c.writes.filter(x => x.body.force).length, 1);
    });
    await runCase("resplit-leave", async c => {
      c.hold(c.ep + "/resplit/preview", "preview"); await c.startSplit(); await c.committed("preview"); await c.open(fixtures["protected-control"]); await c.release("preview");
      await delay(150); assert.equal(await c.page.getByText("指示灯亮起", { exact: true }).count(), 0); assert.equal(c.writes.length, 0);
    });
    await runCase("mount-selection", async c => {
      c.allow(c.ep + "/mount-assets/apply"); await c.analyze(); const checks = c.mount().getByRole("checkbox"); await checks.nth(1).uncheck();
      c.hold(c.ep + "/mount-assets/apply", "apply"); await c.mount().getByRole("button", { name: /^确认挂载/ }).click(); await c.committed("apply");
      await checks.nth(0).uncheck(); await checks.nth(1).check(); await c.release("apply");
      await c.page.getByText(/已按提交时的勾选完成挂载；等待期间的新勾选已保留/).waitFor();
      assert.equal(await checks.nth(0).isChecked(), false); assert.equal(await checks.nth(1).isChecked(), true);
      assert.equal(c.writes[0].body.plan.shots[0].entities.length, 1); await c.analyze();
      assert.equal(await checks.nth(0).isChecked(), false); await c.mount().getByRole("button", { name: /^确认挂载/ }).click();
      await c.wait(() => c.writes.length === 2, "Second actual mount applied");
      assert.deepEqual(db.prepare("SELECT item_id FROM shot_asset_refs WHERE shot_id=? ORDER BY item_id").all(c.fixture.shotId).map(x => x.item_id), [...c.fixture.itemIds].sort());
      assert.equal(c.writes[1].result.result.addedRefs, 1);
    });
    await runCase("mount-leave", async c => {
      c.allow(c.ep + "/mount-assets/apply"); await c.analyze(); c.hold(c.ep + "/mount-assets/apply", "apply");
      await c.mount().getByRole("button", { name: /^确认挂载/ }).click(); await c.committed("apply"); await c.open(fixtures["protected-control"]); await c.release("apply");
      await delay(150); assert.equal(await c.page.getByText(/挂载完成：/).count(), 0); assert.equal(c.writes.length, 1);
    });
    await runCase("mount-analysis-route", async c => {
      c.hold(c.ep + "/mount-assets/preview", "preview"); await c.mount().getByRole("button", { name: "分析本集", exact: true }).click(); await c.committed("preview");
      await c.open(fixtures["protected-control"]); await c.release("preview"); await delay(150);
      assert.equal(await c.mount().getByRole("button", { name: /^确认挂载/ }).count(), 0); assert.equal(c.writes.length, 0);
    });
    await runCase("mount-mode-snapshot", async c => {
      await c.analyze(); assert.equal(c.modelCalls.length, 1); assert.equal(c.modelCalls[0].body.profileId, "text-deepseek");
      assert.equal(c.writes.length, 0);
    });
    await runCase("reference-role", async c => {
      c.allow("/api/uploads"); c.allow(c.sh + "/references"); c.hold("/api/uploads", "upload"); await c.upload(); await c.committed("upload");
      await c.reference().getByRole("combobox").selectOption("prop"); await c.release("upload");
      await c.page.getByText(/图片已上传并保留；参考用途已变化/).waitFor(); assert.equal(c.refRows().length, 0); assert.equal(c.writes.length, 1);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM assets WHERE drama_id=?").get(c.fixture.dramaId).n, 1);
    });
    await runCase("reference-leave", async c => {
      c.allow("/api/uploads"); c.allow(c.sh + "/references"); c.hold("/api/uploads", "upload"); await c.upload(); await c.committed("upload");
      await c.open(fixtures["protected-control"], "shot"); await c.release("upload"); await delay(250);
      assert.equal(c.refRows().length, 0); assert.equal(c.writes.length, 1);
    });
    await runCase("reference-next-role", async c => {
      c.allow("/api/uploads"); c.allow(c.sh + "/references"); c.hold(c.sh + "/references", "reference"); await c.upload(true); await c.committed("reference");
      await c.reference().getByRole("combobox").selectOption("prop"); await c.release("reference");
      await c.page.getByText(/新用途已保留，剩余图片未继续上传/).waitFor(); assert.equal(c.writes.length, 2); assert.equal(c.refRows().length, 1);
      assert.equal(c.refRows()[0].role, "first_frame"); assert.equal(await c.reference().getByRole("combobox").inputValue(), "prop");
    });
    await runCase("create-title", async c => {
      c.allow(c.ep + "/shots"); c.hold(c.ep + "/shots", "create"); const title = c.page.getByPlaceholder("一句话描述这一镜");
      await title.fill("提交的新镜头"); await c.button("创建").click(); await c.committed("create"); await title.fill("下一镜待创建"); await title.press("Enter");
      await c.release("create"); await c.page.getByText("已创建提交时的分镜；等待期间的新标题已保留，尚未创建。", { exact: true }).waitFor();
      assert.equal(await title.inputValue(), "下一镜待创建"); assert.equal(c.writes.length, 1); await c.button("创建").click();
      await c.wait(() => c.writes.length === 2 && c.shotRows().length === 3, "Second actual shot created");
      assert.deepEqual(c.shotRows().slice(1).map(x => x.title), ["提交的新镜头", "下一镜待创建"]);
    });
    await runCase("create-leave", async c => {
      c.allow(c.ep + "/shots"); c.hold(c.ep + "/shots", "create"); await c.page.getByPlaceholder("一句话描述这一镜").fill("提交的新镜头");
      await c.button("创建").click(); await c.committed("create"); await c.open(fixtures["protected-control"]); await c.release("create"); await delay(150);
      assert.equal(c.shotRows().length, 2); assert.equal(await c.page.getByText("提交的新镜头", { exact: true }).count(), 0);
    });
    await runCase("picker-pages", async c => {
      await c.openPicker(); const seen = new Set(); let pages = 0;
      while (true) {
        const rows = await c.pickerRows().locator(".mono").allTextContents(); assert.ok(rows.length > 0 && rows.length <= 60);
        for (const uid of rows) { assert.ok(!seen.has(uid), "Page duplicated an asset"); seen.add(uid); }
        pages++; const next = c.picker().getByRole("button", { name: "下一页", exact: true });
        if (!await next.isEnabled()) break;
        await next.click(); await c.wait(async () => (await c.pickerRows().locator(".mono").allTextContents())[0] !== rows[0] && await c.pickerRows().count() > 0, "Next bounded page");
      }
      assert.equal(pages, 3); assert.equal(seen.size, 155);
      await c.picker().getByRole("textbox", { name: "搜索引用资产" }).fill("分页道具152");
      await c.wait(async () => await c.pickerRows().count() === 1, "Search finds last-page item"); assert.match(await c.pickerRows().textContent(), /分页道具152/);
      assert.ok(await c.picker().getByRole("button", { name: "上一页", exact: true }).isDisabled());
      await c.picker().getByRole("textbox", { name: "搜索引用资产" }).fill("");
      await c.wait(async () => await c.pickerRows().count() === 60, "Cleared search restarts first page");
      await c.picker().getByRole("combobox", { name: "引用资产分类" }).selectOption("prop-one-off");
      await c.wait(async () => await c.pickerRows().count() === 3, "Category pagination resets");
      assert.ok(await c.picker().getByRole("button", { name: "上一页", exact: true }).isDisabled()); assert.equal(c.writes.length, 0);
    });
    await runCase("picker-filter-race", async c => {
      await c.openPicker(); c.holdRead("old-page", url => url.searchParams.has("cursor"));
      await c.picker().getByRole("button", { name: "下一页", exact: true }).click(); await c.committed("old-page");
      await c.picker().getByRole("combobox", { name: "引用资产分类" }).selectOption("prop-one-off");
      await c.wait(async () => await c.pickerRows().count() === 3, "New filter loads before old response");
      const current = await c.pickerRows().allTextContents(); await c.release("old-page"); await delay(150);
      assert.deepEqual(await c.pickerRows().allTextContents(), current); assert.equal(c.writes.length, 0);
    });
    await runCase("picker-apply-filter", async c => {
      c.allow(c.sh + "/asset-refs"); await c.openPicker();
      await c.picker().getByRole("textbox", { name: "搜索引用资产" }).fill("控制台"); await c.wait(async () => await c.pickerRows().count() === 1, "Approved fixture found");
      c.hold(c.sh + "/asset-refs", "add"); await c.pickerRows().getByRole("button", { name: "引用", exact: true }).click(); await c.committed("add");
      await c.picker().getByRole("textbox", { name: "搜索引用资产" }).fill("分页道具152");
      await c.wait(async () => await c.pickerRows().count() === 1 && /分页道具152/.test(await c.pickerRows().textContent()), "New search while committed response waits");
      await c.release("add"); await c.page.getByText("已引用提交时的资产；等待期间的新筛选或展开状态已保留。", { exact: true }).waitFor();
      assert.equal(await c.picker().getByRole("textbox", { name: "搜索引用资产" }).inputValue(), "分页道具152");
      const refs = db.prepare("SELECT item_id,role FROM shot_asset_refs WHERE shot_id=?").all(c.fixture.shotId);
      assert.deepEqual(refs.map(x => ({ ...x })), [{ item_id: c.fixture.itemIds[0], role: "prop" }]); assert.equal(c.writes.length, 1);
    });
    await runCase("picker-leave", async c => {
      c.allow(c.sh + "/asset-refs"); await c.openPicker();
      await c.picker().getByRole("textbox", { name: "搜索引用资产" }).fill("控制台"); await c.wait(async () => await c.pickerRows().count() === 1, "Approved fixture found");
      c.hold(c.sh + "/asset-refs", "add"); await c.pickerRows().getByRole("button", { name: "引用", exact: true }).click(); await c.committed("add");
      await c.open(fixtures["protected-control"], "shot"); await c.release("add"); await delay(150);
      assert.equal(await c.page.getByText(/已引用提交时的资产/).count(), 0);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM shot_asset_refs WHERE shot_id=?").get(fixtures["protected-control"].shotId).n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM shot_asset_refs WHERE shot_id=?").get(c.fixture.shotId).n, 1);
    });
    await runCase("picker-retry", async c => {
      c.failRead(url => url.searchParams.get("kind") === "prop");
      await c.picker().getByRole("button", { name: "+ 引用资产", exact: true }).click();
      await c.picker().getByRole("combobox", { name: "引用资产种类" }).selectOption("prop");
      await c.page.getByText("测试注入：资产列表暂不可用", { exact: true }).waitFor(); assert.equal(await c.pickerRows().count(), 0);
      await c.picker().getByRole("button", { name: "重试资产列表", exact: true }).click();
      await c.wait(async () => await c.pickerRows().count() === 60, "Real page recovers after injected GET failure"); assert.equal(c.writes.length, 0);
    });
    report = { at: new Date().toISOString(), source: root, directory, passed: results.every(x => x.passed) && !denied.length && !errors.length,
      productionTouched: false, externalCalls: 0, generatedJobs: 0, realBackendCommands: true, modelOutputSubstituted: true,
      outsideProjectUnchanged: results.every(x => x.passed), approvalFixtureSubstituted: true, results, commands, modelSubstitutes, reads, denied, errors };
    writeFileSync(join(output, "result.json"), JSON.stringify(report, null, 2) + "\n"); assert.ok(report.passed, "See preserved episode action report");
  } finally {
    if (!report) writeFileSync(join(output, "setup-failed.json"), JSON.stringify({ at: new Date().toISOString(), directory, log }, null, 2));
    await browser?.close(); db?.close();
    if (server?.exitCode === null) { const exited = new Promise(ok => server.once("exit", ok)); server.kill(); await exited; }
  }
}
