// Actual built asset/shot pages and HTTP writes. Independent fresh SQLite
// fixtures, no production copy, platform calls, model jobs or fake success.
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
import { releaseSourceFingerprint, assertReleaseSourceUnchanged } from "./release-source-fingerprint.mjs";

const arg = key => { const at = process.argv.indexOf(key); return at < 0 ? undefined : process.argv[at + 1]; };
const root = resolve(import.meta.dirname, "..");
const names = ["asset-design", "asset-continuity", "asset-unrelated-edit", "asset-continuity-rejected",
  "shot-narrative", "shot-keyframe", "shot-video", "asset-route", "shot-route", "keyframe-changed-no-followup", "keyframe-leave-no-followup",
  "keyframe-prepare-read-changed", "keyframe-prepare-read-leave", "contract-save", "contract-route", "contract-image-limit-save", "contract-image-limit-route", "episode-save", "episode-route",
  "episode-shot-save", "episode-shot-close", "episode-content-refresh", "episode-content-reopen", "episode-content-null-reopen", "provider-save", "provider-secret-save", "provider-secret-superseded", "provider-route",
  "refhost-save", "refhost-probe-changed", "refhost-probe-leave"];
const keyframes = suffix => ["左上", "右上", "左下", "右下"].map(x => `${x}：控制台指示灯${suffix}。`).join("\n");
const hash = value => createHash("sha256").update(value).digest("hex");
const isolated = value => {
  const path = resolve(value), local = relative(resolve(tmpdir()), path);
  assert.match(local, /^starforge-workbench-writes-[^/\\]+$/, "Fresh OS Temp fixture only"); return path;
};

if (arg("--child")) {
  const directory = isolated(arg("--data")), port = Number(arg("--port"));
  assert.ok((port >= 8920 && port <= 8929) || (port >= 18920 && port <= 18929));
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
    // The real server deliberately skips seeding in read-only acceptance mode.
    // Seed only this fresh fixture; never turn on background work to obtain it.
    (await import("../src/providers/seed.ts")).seedProfilesIfEmpty();
    const { createDrama, createEpisode, createShot } = await import("../src/domain.ts");
    const { createAssetItem } = await import("../src/assets/asset-items.ts");
    const { addShotAssetRef } = await import("../src/assets/shot-refs.ts");
    const { upsertProfile } = await import("../src/providers/registry.ts");
    const fixtures = {};
    for (const [index, name] of [...names, "protected-control"].entries()) {
      const drama = createDrama({ title: `工作台真实保存隔离 ${name}`, enginePreferences: { automationMode: "codex" } });
      const episode = createEpisode({ dramaId: drama.id, code: "TEST", title: name, synopsis: "初始梗概", sourceScript: "初始剧本原文" });
      const shot = createShot({ episodeId: episode.id, code: "SH001", title: name, prompt: "控制台指示灯熄灭。",
        keyframePrompt: keyframes("熄灭"), videoPrompt: "固定机位，控制台指示灯由暗转亮。" });
      if (["episode-content-refresh", "episode-content-reopen"].includes(name)) {
        // Persisted display fixture only: no active job, provider lease or
        // generation; all automation remains disabled throughout acceptance.
        const at = new Date().toISOString();
        db.prepare("INSERT INTO episode_pipelines(id,episode_id,run_id,status,stage,config_json,state_json,message,created_at,updated_at) VALUES(?,?,?,'running','generate-videos','{}','{}','隔离内容刷新观察',?,?)")
          .run(`pip_refresh_${index}`, episode.id, `run_refresh_${index}`, at, at);
      }
      const item = createAssetItem({ dramaId: drama.id, kind: "prop", itemType: "prop-master", category: "prop-key",
        entityCode: `MAIN${index}`, entityName: "控制台", title: `资产 ${name}`, prompt: "初始控制台形制", negativePrompt: "初始负向约束",
        specJson: JSON.stringify({ continuity: { aliases: ["初始别名"], distinctFrom: [], locks: ["初始固定属性"] } }) });
      createAssetItem({ dramaId: drama.id, kind: "prop", itemType: "prop-master", entityCode: `OTHER${index}`,
        entityName: "对照台", title: "受保护的另一实体" });
      if (name.startsWith("keyframe-")) addShotAssetRef({ shotId: shot.id, itemId: item.id, role: "prop" });
      const profile = upsertProfile({ id: `text-test-${index}`, label: `隔离组合 ${name}`, capability: "text", adapter: "deepseek-chat",
        enabled: false, priority: 200 + index, config: { baseUrl: "https://example.invalid/v1", model: "test-old" },
        secretRef: `STARFORGE_DUMMY_ACCEPTANCE_${index}` });
      fixtures[name] = { dramaId: drama.id, episodeId: episode.id, shotId: shot.id, itemId: item.id, profileId: profile.id, title: name };
    }
    writeFileSync(join(directory, "fixture.json"), JSON.stringify(fixtures, null, 2)); db.close(); process.disconnect?.();
  } else await import("../src/server.ts");
} else {
  assert.ok(arg("--out"), "Explicit output directory required");
  const output = resolve(arg("--out")); mkdirSync(output, { recursive: true });
  const sourceFingerprint = releaseSourceFingerprint(root);
  const directory = mkdtempSync(join(tmpdir(), "starforge-workbench-writes-"));
  const port = Number(arg("--port") ?? 18923); assert.ok((port >= 8920 && port <= 8929) || (port >= 18920 && port <= 18929));
  await new Promise((ok, fail) => { const listener = createServer(); listener.once("error", fail);
    listener.listen(port, "127.0.0.1", () => listener.close(ok)); });
  const launch = mode => fork(import.meta.filename, ["--child", mode, "--data", directory, "--port", String(port)],
    { cwd: root, windowsHide: true, execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const origin = `http://127.0.0.1:${port}`;
  let server, browser, db, log = "", report;
  const record = child => { for (const stream of [child.stdout, child.stderr]) stream.on("data", x => { log = (log + x).slice(-24000); }); };
  try {
    const prepare = launch("prepare"); record(prepare);
    await new Promise((ok, fail) => { prepare.once("error", fail); prepare.once("exit", code => code === 0 ? ok() : fail(new Error(log))); });
    const fixtures = JSON.parse(readFileSync(join(directory, "fixture.json"), "utf8"));
    server = launch("serve"); record(server);
    let ready = false;
    for (let n = 0; n < 100; n++) {
      assert.equal(server.exitCode, null, log);
      try { const response = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(1000) }), data = await response.json();
        assert.deepEqual(data.runtime, { backgroundAutomationEnabled: false, distributionAutomationEnabled: false, jimengAutoTakeoverEnabled: false });
        ready = true; break;
      } catch { await delay(200); }
    }
    assert.ok(ready, log); db = new DatabaseSync(join(directory, "kernel.sqlite"), { readOnly: true }); db.exec("PRAGMA query_only=ON");
    const rowsHash = (table, clause = "", args = []) => {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all(), pk = columns.filter(x => x.pk).sort((a, b) => a.pk - b.pk);
      assert.ok(columns.length, `Required acceptance table missing: ${table}`);
      return hash(JSON.stringify(db.prepare(`SELECT * FROM ${table} ${clause} ORDER BY ${(pk.length ? pk : columns).map(x => `"${x.name}"`).join(",")}`).all(...args)));
    };
    const immutableTables = ["assets", "shot_asset_refs", "asset_dependencies", "jobs", "episode_pipelines"];
    const immutable = () => Object.fromEntries(immutableTables.map(table => [table, rowsHash(table)]));
    const original = immutable();
    const outside = (fixture, name) => {
      const scoped = (table, allowed, id) => allowed ? rowsHash(table, "WHERE id<>?", [id]) : rowsHash(table);
      return { shots: scoped("shots", name.startsWith("shot-") || name.startsWith("keyframe-") || name.startsWith("episode-shot-"), fixture.shotId),
        items: scoped("asset_items", name.startsWith("asset-"), fixture.itemId),
        dramas: scoped("dramas", name.startsWith("contract-"), fixture.dramaId),
        episodes: scoped("episodes", ["episode-save", "episode-route"].includes(name) || name.startsWith("episode-content-"), fixture.episodeId),
        profiles: scoped("provider_profiles", name.startsWith("provider-"), fixture.profileId),
        settings: name.startsWith("refhost-") ? rowsHash("app_settings", "WHERE key<>?", ["reference-host"]) : rowsHash("app_settings") };
    };
    const runtime = process.env.STARFORGE_TEST_PLAYWRIGHT ?? "C:/Users/赵元章/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs";
    const executablePath = process.env.STARFORGE_TEST_CHROMIUM ?? "C:/Users/赵元章/AppData/Local/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-win64/chrome-headless-shell.exe";
    const { chromium } = await import(pathToFileURL(resolve(runtime))); browser = await chromium.launch({ headless: true, executablePath });
    const results = [], commands = [], denied = [], errors = [];
    const runCase = async (name, test) => {
      const fixture = fixtures[name], protectedBefore = outside(fixture, name), before = immutable();
      const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
      await context.addInitScript(id => localStorage.setItem("kernel.dramaId", id), fixture.dramaId);
      const page = await context.newPage(); page.setDefaultTimeout(7000);
      const allowed = new Set(), plans = [], gates = [], caseCommands = [], pageReads = [];
      const base = name.startsWith("asset-") ? `/api/asset-items/${fixture.itemId}` : name.startsWith("contract-") ? `/api/dramas/${fixture.dramaId}`
        : name.startsWith("provider-") ? `/api/profiles/${fixture.profileId}` : name.startsWith("refhost-") ? "/api/reference-host"
        : ["episode-save", "episode-route"].includes(name) || name.startsWith("episode-content-") ? `/api/episodes/${fixture.episodeId}` : `/api/shots/${fixture.shotId}`;
      const path = suffix => base + suffix;
      const wait = async (condition, label) => { const start = Date.now(); while (!await condition()) { assert.ok(Date.now() - start < 15000, label); await delay(25); } };
      page.on("pageerror", error => errors.push({ name, error: error.message }));
      await context.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url()), method = request.method();
        if (url.origin !== origin) { denied.push({ name, origin: url.origin }); return route.abort(); }
        const writing = !["GET", "HEAD"].includes(method), key = `${method} ${url.pathname}`;
        if (method === "GET") pageReads.push({ path: url.pathname, at: Date.now() });
        if (writing && !allowed.has(key)) { denied.push({ name, key });
          return route.fulfill({ status: 403, json: { ok: false, error: { message: "禁止测试范围外操作" } } }); }
        const at = plans.findIndex(x => x.key === key), plan = at < 0 ? null : plans.splice(at, 1)[0];
        if (!writing && !plan) return route.continue();
        const response = await route.fetch();
        if (writing) {
          // Never write secret values or masked hints to acceptance evidence.
          const command = { name, method, path: url.pathname, body: url.pathname.endsWith("/secret") ? { value: "[redacted]" } : request.postDataJSON(),
            status: response.status(), result: url.pathname.endsWith("/secret") ? { accepted: response.ok() } : await response.json() };
          commands.push(command); caseCommands.push(command);
        }
        if (plan) await new Promise(release => gates.push({ name: plan.name, release }));
        try { await route.fulfill({ response }); } catch { /* Old route intentionally cancelled the response. */ }
      });
      const allow = (method, suffix = "") => allowed.add(`${method} ${path(suffix)}`);
      const hold = (method, suffix, name) => plans.push({ key: `${method} ${path(suffix)}`, name });
      const committed = async name => { await wait(() => gates.some(x => x.name === name), `Actual backend response ${name}`); return gates.find(x => x.name === name); };
      const release = async name => (await committed(name)).release();
      const read = suffix => fetch(origin + path(suffix ?? "")).then(async response => {
        const body = await response.json(); assert.equal(response.status, 200, JSON.stringify(body)); return body;
      });
      const send = async (method, suffix, body) => {
        assert(allowed.has(`${method} ${path(suffix)}`), "Second editor write must be explicitly allowed");
        const response = await fetch(origin + path(suffix), { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        const value = await response.json(), command = { name, method, path: path(suffix), body, status: response.status, result: value, source: "second-editor" };
        commands.push(command); caseCommands.push(command); assert.equal(response.status, 200); return value;
      };
      const button = text => page.getByRole("button", { name: text, exact: true });
      const assetPrompt = () => page.getByRole("textbox", { name: "正向生图提示词", exact: true });
      const negative = () => page.getByRole("textbox", { name: "负向约束", exact: true });
      const aliases = () => page.getByRole("textbox", { name: /^同一实体的其他称呼/ });
      const distinct = () => page.getByRole("textbox", { name: /^明确不是同一实体/ });
      const locks = () => page.getByRole("textbox", { name: /^不可随镜头漂移的属性/ });
      const shotPrompt = kind => page.getByLabel({ narrative: "分镜叙事提示词", keyframe: "关键帧生图提示词", video: "视频动态提示词" }[kind], { exact: true });
      const shotCard = kind => shotPrompt(kind).locator("xpath=ancestor::div[contains(concat(' ',normalize-space(@class),' '),' card ')][1]");
      const shotSave = kind => shotCard(kind).getByRole("button", { name: /^(?:保存提示词|重新保存提示词|确认并应用提示词)$/ });
      const open = async (target = fixture, kind = name.startsWith("asset-") ? "asset" : name.startsWith("contract-") ? "drama"
        : name.startsWith("provider-") || name.startsWith("refhost-") ? "profiles" : name.startsWith("episode-") ? "episode" : "shot") => {
        const id = { asset: target.itemId, shot: target.shotId, drama: target.dramaId, episode: target.episodeId }[kind];
        await page.goto(`${origin}/#/${kind}${id ? `/${id}` : ""}`);
        if (kind === "asset") { await page.getByRole("heading", { name: `资产 ${target.title}`, exact: true }).waitFor(); await assetPrompt().waitFor(); }
        else if (kind === "shot") { await shotPrompt("video").waitFor(); await wait(async () => await shotPrompt("narrative").inputValue() === "控制台指示灯熄灭。", "Initial actual shot loaded"); }
        else if (kind === "drama") await button("编辑基本信息与生产设置").waitFor();
        else if (kind === "episode") await page.getByRole("heading", { name: "本集内容", exact: true }).waitFor();
        else await page.locator(`[data-profile-id="${target.profileId}"]`).waitFor();
        // More than one real running display fixture expands the task center
        // over some page controls. Use its actual user-facing collapse action.
        const taskCenter = page.locator(".job-running-pill");
        await taskCenter.waitFor();
        if (await taskCenter.getAttribute("aria-expanded") === "true") await taskCenter.click();
        assert.equal(await taskCenter.getAttribute("aria-expanded"), "false");
      };
      const noGeneration = () => assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get().n, 0);
      try {
        await open(); assert.deepEqual(immutable(), before, "Opening pages changed data or created jobs");
        await test({ fixture, page, path, allow, hold, committed, release, read, wait, button, assetPrompt, negative, aliases, distinct, locks,
          shotPrompt, shotCard, shotSave, open, caseCommands, noGeneration, send, pageReads });
        assert.deepEqual(outside(fixture, name), protectedBefore, "A save changed outside its exact target");
        assert.deepEqual(immutable(), before, "Generation, sources or dependencies changed during manual save");
        results.push({ name, passed: true, realCommands: caseCommands.length });
      } catch (error) {
        results.push({ name, passed: false, error: String(error), realCommands: caseCommands.length });
        await page.screenshot({ path: join(output, `${name}-failed.png`), fullPage: true }).catch(() => {});
      } finally { for (const gate of gates) gate.release(); await context.close(); }
      console.log(JSON.stringify(results.at(-1)));
    };
    await runCase("asset-design", async c => {
      c.allow("PATCH"); c.hold("PATCH", "", "save");
      await c.assetPrompt().fill("提交的控制台"); await c.negative().fill("提交的负向约束");
      await c.page.locator(".asset-category-editor select").selectOption("prop-recurring"); await c.button("保存").click(); await c.committed("save");
      assert.equal((await c.read()).item.prompt, "提交的控制台");
      await c.assetPrompt().fill("新设计待保存"); await c.negative().fill("");
      await c.page.locator(".asset-category-editor select").selectOption("prop-one-off"); await c.release("save");
      await c.page.getByText("已保存提交时的资产设定；保存期间的新修改已保留，尚未保存。", { exact: true }).waitFor();
      assert.equal(await c.negative().inputValue(), ""); assert.equal((await c.read()).item.category, "prop-recurring");
      await c.button("保存").click(); await c.page.getByText("已保存", { exact: true }).waitFor();
      const saved = (await c.read()).item; assert.equal(saved.prompt, "新设计待保存"); assert.equal(saved.negativePrompt, ""); assert.equal(saved.category, "prop-one-off");
      assert.equal(c.caseCommands.length, 2);
    });
    await runCase("asset-continuity", async c => {
      c.allow("PATCH", "/continuity"); c.hold("PATCH", "/continuity", "save");
      await c.aliases().fill("提交别名"); await c.distinct().fill("对照台"); await c.locks().fill("提交的固定属性");
      await c.button("保存连续性契约").click(); await c.committed("save");
      await c.aliases().fill(""); await c.distinct().fill(""); await c.locks().fill(""); await c.release("save");
      await c.page.getByText("已保存提交时的连续性契约；保存期间的新修改已保留，尚未保存。", { exact: true }).waitFor();
      assert.deepEqual(JSON.parse((await c.read()).item.specJson).continuity.aliases, ["提交别名"]);
      assert.equal(await c.aliases().inputValue(), ""); await c.button("保存连续性契约").click();
      await c.page.getByText("实体别名与跨镜固定属性已保存，后续挂载和生成将使用这些约束。", { exact: true }).waitFor();
      assert.deepEqual(JSON.parse((await c.read()).item.specJson).continuity, { aliases: [], distinctFrom: [], locks: [] });
      assert.equal(c.caseCommands.length, 2);
    });
    await runCase("asset-unrelated-edit", async c => {
      c.allow("PATCH"); c.hold("PATCH", "", "save"); await c.assetPrompt().fill("只保存设计"); await c.button("保存").click(); await c.committed("save");
      await c.aliases().fill("尚未保存的别名"); await c.release("save"); await c.page.getByText("已保存", { exact: true }).waitFor();
      assert.equal(await c.aliases().inputValue(), "尚未保存的别名");
      assert.deepEqual(JSON.parse((await c.read()).item.specJson).continuity.aliases, ["初始别名"]);
      assert.equal(await c.button("保存连续性契约").isEnabled(), true);
    });
    await runCase("asset-continuity-rejected", async c => {
      c.allow("PATCH", "/continuity"); await c.aliases().fill("对照台"); await c.button("保存连续性契约").click();
      await c.page.getByText(/别名「对照台」已属于同剧/).waitFor(); assert.equal(c.caseCommands[0].status, 409);
      assert.deepEqual(JSON.parse((await c.read()).item.specJson).continuity.aliases, ["初始别名"]);
      await c.aliases().fill("修正后的别名"); await c.button("保存连续性契约").click();
      await c.page.getByText("实体别名与跨镜固定属性已保存，后续挂载和生成将使用这些约束。", { exact: true }).waitFor();
      assert.deepEqual(JSON.parse((await c.read()).item.specJson).continuity.aliases, ["修正后的别名"]);
    });
    for (const kind of ["narrative", "keyframe", "video"]) await runCase(`shot-${kind}`, async c => {
      const submitted = kind === "keyframe" ? keyframes("开始点亮") : "固定机位，控制台指示灯开始点亮。";
      const updated = kind === "keyframe" ? keyframes("完全点亮") : kind === "narrative" ? "" : "固定机位，控制台指示灯完全点亮。";
      const field = { narrative: "prompt", keyframe: "keyframePrompt", video: "videoPrompt" }[kind];
      c.allow("PATCH"); c.hold("PATCH", "", "save"); await c.shotPrompt(kind).fill(submitted); await c.shotSave(kind).click(); await c.committed("save");
      assert.equal((await c.read()).shot[field], submitted); await c.shotPrompt(kind).fill(updated); await c.release("save");
      const message = kind === "keyframe" ? "已保存提交时的关键帧提示词；保存期间的新修改已保留，尚未保存。未按旧回执启动资产准备。"
        : `已保存提交时的${kind === "narrative" ? "分镜叙事" : "视频"}提示词；保存期间的新修改已保留，尚未保存。`;
      await c.page.getByText(message, { exact: true }).waitFor(); assert.equal(await c.shotPrompt(kind).inputValue(), updated);
      await c.shotSave(kind).click(); await c.page.getByText({ narrative: "分镜叙事提示词已保存。", keyframe: "关键帧提示词已保存。", video: "视频提示词已保存。" }[kind], { exact: true }).waitFor();
      assert.equal((await c.read()).shot[field], updated); assert.equal(c.caseCommands.length, 2); c.noGeneration();
    });
    for (const kind of ["asset", "shot"]) await runCase(`${kind}-route`, async c => {
      c.allow("PATCH"); c.hold("PATCH", "", "save"); const input = kind === "asset" ? c.assetPrompt() : c.shotPrompt("narrative");
      await input.fill("只保存原页面"); await (kind === "asset" ? c.button("保存") : c.shotSave("narrative")).click(); await c.committed("save");
      const protectedFixture = fixtures["protected-control"];
      await c.page.evaluate(hash => { location.hash = hash; }, `#/${kind}/${kind === "asset" ? protectedFixture.itemId : protectedFixture.shotId}`);
      if (kind === "asset") await c.page.getByRole("heading", { name: "资产 protected-control", exact: true }).waitFor();
      else await c.wait(async () => await c.shotPrompt("narrative").inputValue() === "控制台指示灯熄灭。", "Protected shot loaded");
      await c.release("save"); await delay(200);
      assert.equal(await input.inputValue(), kind === "asset" ? "初始控制台形制" : "控制台指示灯熄灭。");
      assert.equal((await c.read())[kind === "asset" ? "item" : "shot"].prompt, "只保存原页面"); c.noGeneration();
    });
    for (const leave of [false, true]) await runCase(`keyframe-${leave ? "leave" : "changed"}-no-followup`, async c => {
      const source = await c.read(); assert.equal(source.assetRefs.length, 1); assert.equal(source.assetRefs[0].item.status, "draft");
      const packing = await c.read("/reference-packing?capability=image&profileId=image-codex-local");
      assert.ok(packing.blocked.length, "A real unready mounted asset is required, not a no-op setup");
      c.allow("PATCH"); c.hold("PATCH", "", "save"); const submitted = keyframes("开始点亮");
      await c.shotPrompt("keyframe").fill(submitted); await c.shotSave("keyframe").click(); await c.committed("save");
      if (leave) {
        await c.page.evaluate(hash => { location.hash = hash; }, `#/shot/${fixtures["protected-control"].shotId}`);
        await c.wait(async () => await c.shotPrompt("narrative").inputValue() === "控制台指示灯熄灭。", "Protected shot loaded before release");
      } else await c.shotPrompt("keyframe").fill(keyframes("完全点亮"));
      await c.release("save");
      if (!leave) await c.page.getByText("已保存提交时的关键帧提示词；保存期间的新修改已保留，尚未保存。未按旧回执启动资产准备。", { exact: true }).waitFor();
      await delay(250); assert.equal((await c.read()).shot.keyframePrompt, submitted); c.noGeneration();
      assert.equal(denied.filter(x => x.name === `keyframe-${leave ? "leave" : "changed"}-no-followup`).length, 0, "Old receipt attempted another command");
    });
    for (const leave of [false, true]) await runCase(`keyframe-prepare-read-${leave ? "leave" : "changed"}`, async c => {
      assert.equal((await c.read()).assetRefs[0].item.status, "draft");
      await c.page.waitForLoadState("networkidle");
      c.allow("PATCH"); c.hold("GET", "/reference-packing", "prepare"); const submitted = keyframes("开始点亮");
      await c.shotPrompt("keyframe").fill(submitted); await c.shotSave("keyframe").click(); await c.committed("prepare");
      assert.equal((await c.read()).shot.keyframePrompt, submitted);
      if (leave) {
        await c.page.evaluate(hash => { location.hash = hash; }, `#/shot/${fixtures["protected-control"].shotId}`);
        await c.wait(async () => await c.shotPrompt("narrative").inputValue() === "控制台指示灯熄灭。", "Protected route ready during preparation");
      } else await c.shotPrompt("keyframe").fill(keyframes("完全点亮"));
      await c.release("prepare");
      if (!leave) await c.page.getByText("已保存提交时的关键帧提示词；保存期间的新修改已保留，尚未保存。未按旧回执启动资产准备。", { exact: true }).waitFor();
      await delay(250); c.noGeneration(); assert.equal(c.caseCommands.length, 1);
      assert.equal(denied.filter(x => x.name === `keyframe-prepare-read-${leave ? "leave" : "changed"}`).length, 0, "Late preparation created a follow-up command");
    });
    for (const leave of [false, true]) await runCase(`contract-${leave ? "route" : "save"}`, async c => {
      const defaultWorldRules = (await c.read()).drama.productionContract.worldRules;
      c.allow("PATCH"); c.hold("PATCH", "", "save"); await c.button("编辑基本信息与生产设置").click();
      const genre = () => c.page.getByRole("textbox", { name: "题材与节奏", exact: true });
      await genre().fill("提交的科幻生产契约"); await c.page.getByRole("textbox", { name: "世界观与连续性", exact: true }).fill("提交的世界规则");
      await c.button("保存并发布新版本").click(); await c.committed("save");
      assert.equal((await c.read()).drama.productionContract.genre, "提交的科幻生产契约");
      if (leave) {
        await c.page.evaluate(id => { location.hash = `#/drama/${id}`; }, fixtures["protected-control"].dramaId);
        await c.button("编辑基本信息与生产设置").click(); await genre().waitFor();
      } else { await genre().fill("新古风契约待保存"); await c.page.getByRole("textbox", { name: "世界观与连续性", exact: true }).fill(""); }
      await c.release("save");
      if (leave) { await delay(250); assert.notEqual(await genre().inputValue(), "提交的科幻生产契约"); assert.equal(c.caseCommands.length, 1); }
      else {
        await c.page.getByText("已保存提交时的生产契约；保存期间的新修改已保留，尚未保存。", { exact: true }).waitFor();
        assert.equal(await genre().inputValue(), "新古风契约待保存"); await c.button("保存并发布新版本").click();
        await c.page.getByText("生产契约已保存并发布新版本。", { exact: true }).waitFor();
        const saved = (await c.read()).drama.productionContract; assert.equal(saved.genre, "新古风契约待保存");
        assert.equal(c.caseCommands[1].body.productionContract.worldRules, "", "The clear was submitted, not lost before saving");
        assert.equal(saved.worldRules, defaultWorldRules, "Required production rules retain the existing server normalization");
        await c.button("编辑基本信息与生产设置").click();
        assert.equal(await c.page.getByRole("textbox", { name: "世界观与连续性", exact: true }).inputValue(), defaultWorldRules);
        assert.equal(c.caseCommands.length, 2);
      } c.noGeneration();
    });
    for (const leave of [false, true]) await runCase(`contract-image-limit-${leave ? "route" : "save"}`, async c => {
      const key="kernel.engine.pipeline.image-attempt-limit",original=(await c.read()).drama;
      await c.button("编辑基本信息与生产设置").click();
      const input=()=>c.page.getByRole("spinbutton",{name:"自动生图上限",exact:true});
      assert.equal(await input().inputValue(),"4");
      for(const invalid of ["", "0", "13", "1.5"]) {
        await input().fill(invalid);assert.equal(await c.button("保存生图上限").isEnabled(),false);
        assert.equal(await c.button("保存并发布新版本").isEnabled(),false,"Do not close and discard the unsaved limit draft");
      }
      c.allow("PATCH","/engine-preferences");c.hold("PATCH","/engine-preferences","limit-save");
      await input().fill("2");await c.button("保存生图上限").click();await c.committed("limit-save");
      assert.equal((await c.read()).drama.enginePreferences[key],"2");
      if(leave) {
        await c.open(fixtures["protected-control"],"drama");await c.button("编辑基本信息与生产设置").click();
        assert.equal(await input().inputValue(),"4");await input().fill("5");
      } else await input().fill("6");
      await c.release("limit-save");
      if(leave) {
        await delay(200);assert.equal(await input().inputValue(),"5");assert.equal(c.caseCommands.length,1);
      } else {
        await c.page.getByText("已保存提交时的生图上限；保存期间的新修改已保留，请再次保存。",{exact:true}).waitFor();
        assert.equal(await input().inputValue(),"6");await c.button("保存生图上限").click();
        await c.wait(async()=>(await c.read()).drama.enginePreferences[key]==="6","Project image ceiling saved");
        await c.page.getByText("已保存：本剧每镜／每份资产每轮最多 6 张；已有次数保留，后续重试使用新上限。",{exact:true}).waitFor();
        assert.equal(c.caseCommands.length,2);
      }
      const saved=(await c.read()).drama;
      assert.equal(saved.productionContractHash,original.productionContractHash);
      for(const [k,v] of Object.entries(original.enginePreferences))assert.equal(saved.enginePreferences[k],v);
      c.noGeneration();
    });
    for (const leave of [false, true]) await runCase(`episode-${leave ? "route" : "save"}`, async c => {
      const card = () => c.page.getByRole("heading", { name: "本集内容", exact: true }).locator("xpath=ancestor::div[contains(concat(' ',normalize-space(@class),' '),' card ')][1]");
      const edit = () => card().getByRole("button", { name: "编辑", exact: true });
      const source = () => c.page.getByRole("textbox", { name: "本集最新内容", exact: true });
      c.allow("PATCH"); c.hold("PATCH", "", "save"); await edit().click();
      await source().fill("提交的科幻剧本"); await c.page.getByRole("textbox", { name: "剧情梗概", exact: true }).fill("提交的梗概");
      await card().getByRole("button", { name: "保存", exact: true }).click(); await c.committed("save");
      assert.equal((await c.read()).episode.sourceScript, "提交的科幻剧本");
      if (leave) {
        await c.page.evaluate(id => { location.hash = `#/episode/${id}`; }, fixtures["protected-control"].episodeId);
        await edit().click(); await source().waitFor();
      } else { await source().fill(""); await c.page.getByRole("textbox", { name: "剧情梗概", exact: true }).fill("新梗概待保存"); }
      await c.release("save");
      if (leave) { await delay(200); assert.equal(await source().inputValue(), "初始剧本原文"); assert.equal(c.caseCommands.length, 1); }
      else {
        await c.page.getByText("已保存提交时的本集内容；保存期间的新修改已保留，尚未保存。", { exact: true }).waitFor();
        assert.equal(await source().inputValue(), "");
        await card().getByRole("button", { name: "取消", exact: true }).click(); await edit().click();
        assert.equal(await source().inputValue(), "提交的科幻剧本"); // Explicit discard, not a background overwrite.
        await source().fill(""); await c.page.getByRole("textbox", { name: "剧情梗概", exact: true }).fill("新梗概待保存");
        await card().getByRole("button", { name: "保存", exact: true }).click();
        await c.page.getByText("已保存。后续 AI 重新拆分镜、资产挂载等解析都会使用本次保存的最新内容。", { exact: true }).waitFor();
        const saved = (await c.read()).episode; assert.equal(saved.sourceScript, ""); assert.equal(saved.synopsis, "新梗概待保存");
      } c.noGeneration();
    });
    await runCase("episode-content-refresh", async c => {
      await c.page.locator(".episode-pipeline-card.is-running").waitFor();
      const bodies = () => c.pageReads.filter(read => read.path === c.path(""));
      const statuses = () => c.pageReads.filter(read => read.path === c.path("/pipeline"));
      await c.wait(() => bodies().length === 2, "First pipeline status confirms a fresh body before tracking versions");
      const initialRead = bodies().at(-1).at;
      assert(Date.now() - initialRead < 2000, "Remote content edit must occur inside the existing 4-second cache window");
      c.allow("PATCH");
      await c.send("PATCH", "", { sourceScript: "另一个窗口在缓存期限内保存的新剧本" });
      await c.page.getByText("另一个窗口在缓存期限内保存的新剧本", { exact: true }).waitFor();
      assert.equal(bodies().length, 3, "New contentVersion must produce a fresh real body GET");
      assert(bodies()[2].at - initialRead < 4000, "Fresh body must arrive before the original cached receipt expires");

      const card = c.page.getByRole("heading", { name: "本集内容", exact: true }).locator("xpath=ancestor::div[contains(concat(' ',normalize-space(@class),' '),' card ')][1]");
      await card.getByRole("button", { name: "编辑", exact: true }).click();
      const draft = c.page.getByRole("textbox", { name: "本集最新内容", exact: true });
      await draft.fill("本地正在输入的新草稿");
      await c.send("PATCH", "", { sourceScript: "后台再次保存的新剧本" });
      await c.wait(() => bodies().length === 4, "Second real content change reloads the body");
      await delay(100); assert.equal(await draft.inputValue(), "本地正在输入的新草稿", "Fresh read cannot overwrite the local dirty script");
      assert.equal((await c.read()).episode.sourceScript, "后台再次保存的新剧本");
      const statusCount = statuses().length;
      await c.wait(() => statuses().length >= statusCount + 2, "Unchanged version still polls execution status");
      assert.equal(bodies().length, 4, "Same-version heartbeats must not keep rereading the body");
      assert.equal(c.caseCommands.length, 2); c.noGeneration();
    });
    for (const hasPipeline of [true, false]) await runCase(`episode-content-${hasPipeline ? "reopen" : "null-reopen"}`, async c => {
      const bodies = () => c.pageReads.filter(read => read.path === c.path(""));
      const statuses = () => c.pageReads.filter(read => read.path === c.path("/pipeline"));
      await c.wait(() => bodies().length === 2, "Initial status, including null, must confirm a fresh body");
      await delay(100); const cachedAt = bodies().at(-1).at;
      await c.page.evaluate(() => { location.hash = "#/profiles"; });
      await c.page.getByRole("heading", { name: "供应商组合", exact: true }).waitFor();
      c.allow("PATCH"); await c.send("PATCH", "", { sourceScript: "离页期间远端已更新的剧本", synopsis: "远端新梗概" });
      assert(Date.now() - cachedAt < 2000, "Remote edit and reopen must occur inside the ordinary body cache window");
      c.hold("GET", "", "first-fresh-reopen");
      await c.page.evaluate(id => { location.hash = `#/episode/${id}`; }, c.fixture.episodeId);
      await c.committed("first-fresh-reopen");
      assert.equal(bodies().length, 3, "Reopened status must request fresh content even though the first body was cached");
      assert(bodies().at(-1).at - cachedAt < 4000, "The old cached body must still be valid when fresh confirmation starts");
      const card = c.page.getByRole("heading", { name: "本集内容", exact: true }).locator("xpath=ancestor::div[contains(concat(' ',normalize-space(@class),' '),' card ')][1]");
      await card.getByRole("button", { name: "编辑", exact: true }).click();
      const draft = c.page.getByRole("textbox", { name: "本集最新内容", exact: true }); await draft.fill("重开后正在输入的本地草稿");
      const statusCount = statuses().length;
      await c.wait(() => statuses().length > statusCount, "A slow first confirmation shares the next same-version status poll");
      assert.equal(bodies().length, 3, "Same-version polling must not repeatedly abort and restart a slow body read");
      await c.release("first-fresh-reopen");
      await c.wait(async () => await c.page.getByRole("textbox", { name: "剧情梗概", exact: true }).inputValue() === "远端新梗概", "Fresh server snapshot reaches the editor");
      assert.equal(await draft.inputValue(), "重开后正在输入的本地草稿", "Fresh initial confirmation preserves local typing");
      await card.getByRole("button", { name: "取消", exact: true }).click();
      await c.page.getByText("离页期间远端已更新的剧本", { exact: true }).waitFor();
      if (hasPipeline) {
        const confirmedStatuses = statuses().length;
        await c.wait(() => statuses().length >= confirmedStatuses + 2, "Confirmed unchanged pipeline continues status-only heartbeats");
      } else await delay(250);
      assert.equal(bodies().length, 3); assert.equal(c.caseCommands.length, 1); c.noGeneration();
    });
    for (const close of [false, true]) await runCase(`episode-shot-${close ? "close" : "save"}`, async c => {
      await c.button("展开详情").click();
      const field = kind => c.page.getByRole("textbox", { name: { prompt: "基础提示词", keyframe: "关键帧生图提示词", video: "生视频提示词" }[kind], exact: true });
      await c.wait(async () => await field("prompt").inputValue() === "控制台指示灯熄灭。", "Inline editor latest snapshot");
      c.allow("PATCH"); c.hold("PATCH", "", "save"); await field("prompt").fill("提交的基础描述"); await field("video").fill("提交的动态描述");
      await c.button("保存并生效").click(); await c.committed("save");
      if (close) await c.button("收起详情").click();
      else { await field("prompt").fill(""); await field("keyframe").fill("新四格待保存"); }
      await c.release("save");
      if (close) {
        await delay(200); await c.button("展开详情").click();
        await c.wait(async () => await field("prompt").inputValue() === "提交的基础描述", "Reopening reads backend commit");
        assert.equal(c.caseCommands.length, 1);
      } else {
        await c.page.getByText("已保存提交时的分镜提示词；保存期间的新修改已保留，尚未保存。", { exact: true }).waitFor();
        assert.equal(await field("prompt").inputValue(), ""); assert.equal(await field("keyframe").inputValue(), "新四格待保存");
        await c.button("保存并生效").click(); await c.page.getByText("已保存。后续生图、生视频和 AI 总装都会使用这份最新提示词。", { exact: true }).waitFor();
        const saved = (await c.read()).shot; assert.equal(saved.prompt, ""); assert.equal(saved.keyframePrompt, "新四格待保存"); assert.equal(saved.videoPrompt, "提交的动态描述");
      } c.noGeneration();
    });
    for (const mode of ["save", "secret-save", "secret-superseded", "route"]) await runCase(`provider-${mode}`, async c => {
      const card = c.page.locator(`[data-profile-id="${c.fixture.profileId}"]`);
      const input = label => card.getByLabel(label, { exact: true });
      const stored = () => db.prepare("SELECT label, config_json, secret_value FROM provider_profiles WHERE id=?").get(c.fixture.profileId);
      const save = () => card.getByRole("button", { name: "保存", exact: true });
      if (mode === "secret-save") {
        c.allow("PUT", "/secret"); c.hold("PUT", "/secret", "secret");
        await input("密钥").fill("DUMMY-OLD-NOT-A-REAL-KEY"); await card.getByRole("button", { name: "只存密钥", exact: true }).click(); await c.committed("secret");
        await input("密钥").fill("DUMMY-NEW-NOT-A-REAL-KEY"); await c.release("secret");
        await card.getByText("已保存提交时的密钥；保存期间的新输入已保留，尚未保存。", { exact: true }).waitFor();
        assert.equal(await input("密钥").inputValue(), "DUMMY-NEW-NOT-A-REAL-KEY"); assert.equal(stored().secret_value, "DUMMY-OLD-NOT-A-REAL-KEY");
        await card.getByRole("button", { name: "只存密钥", exact: true }).click(); await card.getByText("密钥已保存到本地库", { exact: true }).waitFor();
        assert.equal(stored().secret_value, "DUMMY-NEW-NOT-A-REAL-KEY"); assert.equal(await input("密钥").inputValue(), "");
      } else {
        c.allow("PATCH"); c.hold("PATCH", "", "save");
        await input("组合名称").fill("提交的组合名称"); await input("接入地址").fill("https://example.invalid/submitted");
        if (mode !== "save") await input("密钥").fill("DUMMY-SKIPPED-NOT-A-REAL-KEY");
        await save().click(); await c.committed("save");
        if (mode === "route") {
          await c.page.evaluate(id => { location.hash = `#/episode/${id}`; }, fixtures["protected-control"].episodeId);
          await c.page.getByRole("heading", { name: "本集内容", exact: true }).waitFor();
        } else {
          await input("组合名称").fill("新名称待保存"); await input("接入地址").fill("");
          if (mode === "secret-superseded") await input("密钥").fill("");
        }
        await c.release("save");
        if (mode === "route") await delay(250);
        else {
          await card.getByText("已保存提交时的供应商配置；保存期间的新修改已保留，尚未保存。新的密钥输入未自动提交。", { exact: true }).waitFor();
          assert.equal(await input("组合名称").inputValue(), "新名称待保存"); assert.equal(await input("接入地址").inputValue(), "");
        }
        assert.equal(stored().label, "提交的组合名称"); assert.equal(stored().secret_value, null);
        assert.equal(c.caseCommands.length, 1, "Superseded/departed secret must not be submitted");
        if (mode === "save") {
          await save().click(); await card.getByText("已保存", { exact: true }).waitFor(); assert.equal(stored().label, "新名称待保存");
          assert.equal(JSON.parse(stored().config_json).baseUrl, undefined);
        }
      } c.noGeneration();
    });
    for (const mode of ["save", "probe-changed", "probe-leave"]) await runCase(`refhost-${mode}`, async c => {
      const card = c.page.getByRole("heading", { name: "参考图外链（图床）", exact: true }).locator("xpath=ancestor::div[contains(concat(' ',normalize-space(@class),' '),' card ')][1]");
      c.allow("PUT"); c.hold("PUT", "", "save");
      await c.page.getByLabel("图床提供商", { exact: true }).selectOption("self");
      await c.page.getByLabel("公网访问地址", { exact: true }).fill("https://example.invalid/old");
      await card.getByRole("button", { name: mode === "save" ? "保存" : "自检", exact: true }).click(); await c.committed("save");
      if (mode === "probe-leave") {
        await c.page.evaluate(id => { location.hash = `#/episode/${id}`; }, fixtures["protected-control"].episodeId);
        await c.page.getByRole("heading", { name: "本集内容", exact: true }).waitFor();
      } else await c.page.getByLabel("公网访问地址", { exact: true }).fill("");
      await c.release("save");
      if (mode === "probe-leave") await delay(250);
      else {
        await card.getByText(mode === "save" ? "已保存提交时的图床配置；保存期间的新修改已保留，尚未保存。"
          : "已保存提交时的图床配置；新修改尚未保存，未按旧回执继续自检。", { exact: true }).waitFor();
        assert.equal(await c.page.getByLabel("公网访问地址", { exact: true }).inputValue(), "");
      }
      assert.equal((await c.read()).config.publicBaseUrl, "https://example.invalid/old"); assert.equal(c.caseCommands.length, 1);
      if (mode === "save") {
        await card.getByRole("button", { name: "保存", exact: true }).click(); await card.getByText("已保存", { exact: true }).waitFor();
        assert.equal((await c.read()).config.publicBaseUrl, "");
      } c.noGeneration();
    });
    assert.deepEqual(immutable(), original);
    assertReleaseSourceUnchanged(root, sourceFingerprint);
    report = { at: new Date().toISOString(), source: root, sourceFingerprint, directory, passed: results.every(x => x.passed) && !errors.length && !denied.length,
      productionTouched: false, realBackendWrites: true, locallyAcknowledgedWrites: 0,
      generationAndDependencyTablesUnchanged: true, outsideTargetUnchanged: true, sourceWritesScoped: true, results, commands, denied, errors };
    writeFileSync(join(output, "result.json"), JSON.stringify(report, null, 2)); assert.equal(report.passed, true, JSON.stringify(results));
  } catch (error) {
    if (!report) writeFileSync(join(output, "failed.json"), JSON.stringify({ at: new Date().toISOString(), directory, error: String(error) }, null, 2));
    throw error;
  } finally {
    writeFileSync(join(output, "server.log"), log); if (browser) await browser.close(); db?.close();
    if (server && server.exitCode === null) { const exited = new Promise(done => server.once("exit", done)); server.kill(); await exited; }
  }
}
