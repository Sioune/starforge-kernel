// Real built React pages against an isolated API. Only exact GET/status fixtures
// and exact write acknowledgements are substituted inside the browser;
// no business write or external origin is forwarded to the server.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export async function verifySystemAssemblyPages({ origin, assemblyIds, emptyDramaId, output, onlyCases }) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:892[0-9]$/);
  assert.equal(assemblyIds.length, 2);
  mkdirSync(output, { recursive: true });
  const runtime = process.env.STARFORGE_TEST_PLAYWRIGHT ?? "C:/Users/赵元章/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs";
  const executablePath = process.env.STARFORGE_TEST_CHROMIUM ?? "C:/Users/赵元章/AppData/Local/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-win64/chrome-headless-shell.exe";
  const { chromium } = await import(pathToFileURL(resolve(runtime)));
  const browser = await chromium.launch({ headless: true, executablePath });
  const originals = await Promise.all(assemblyIds.map(async id => {
    const read = async suffix => {
      const response = await fetch(`${origin}/api/assemblies/${id}${suffix}`);
      assert.equal(response.status, 200); return response.json();
    };
    return { detail: await read(""), recaps: await read("/recaps"), status: await read("/status") };
  }));
  const [a, b] = assemblyIds, dramaId = originals[0].detail.assembly.dramaId;
  const results = [], writes = [], mocks = [], errors = [];
  const caseRun = async (name, test) => {
    if (onlyCases && !onlyCases.includes(name)) return;
    const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
    await context.addInitScript(id => localStorage.setItem("kernel.dramaId", id), dramaId);
    const page = await context.newPage(), gates = [], aborted = [];
    const state = { counts: {}, active: {}, maxActive: {}, hold: new Set(), failed: new Set(),
      running: false, handler: null, writeHandler: null, tracks: {}, options: { includeBgm: false, bgmVolumeDb: -20, bgmMode: "default" }, patchHold: false, failPatch: false };
    page.on("pageerror", error => errors.push({ name, message: error.message }));
    page.on("requestfailed", request => aborted.push(request.url()));
    const wait = async (ready, label, timeout = 20000) => {
      const started = Date.now();
      while (!ready()) { assert.ok(Date.now() - started < timeout, label); await page.waitForTimeout(25); }
    };
    const hold = async key => { await new Promise(done => gates.push({ key, release: done })); };
    const path = suffix => `/api/assemblies/${a}${suffix}`;
    await context.route("**/*", async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (request.method() === "PATCH" && url.pathname === path("/recap-options")) {
        const patch = request.postDataJSON(); mocks.push({ name, method: "PATCH", path: url.pathname, patch });
        if (state.patchHold) { state.patchHold = false; await hold("patch"); }
        if (state.failPatch) { state.failPatch = false; return route.fulfill({ status: 503, json: { ok: false, error: { message: "隔离配置保存失败" } } }); }
        Object.assign(state.options, patch);
        try { return await route.fulfill({ json: { ok: true } }); } catch { return; }
      }
      if (!["GET", "HEAD"].includes(request.method())) {
        if (state.writeHandler && await state.writeHandler(route, url, hold, value => mocks.push({ name, ...value }))) return;
        writes.push({ name, method: request.method(), path: url.pathname });
        return route.fulfill({ status: 403, json: { ok: false, error: { message: "Read-only acceptance" } } });
      }
      if (!url.pathname.startsWith("/api/")) return route.continue();
      if (state.handler && await state.handler(route, url, hold)) return;
      const index = assemblyIds.findIndex(id => url.pathname.startsWith(`/api/assemblies/${id}`));
      if (index < 0) return route.continue();
      const id = assemblyIds[index], suffix = url.pathname.slice(`/api/assemblies/${id}`.length);
      if (!["", "/status", "/recaps", "/character-labels", "/ai-messages"].includes(suffix)) return route.continue();
      const key = `${id}${suffix}`;
      state.counts[key] = (state.counts[key] ?? 0) + 1;
      state.active[key] = (state.active[key] ?? 0) + 1;
      state.maxActive[key] = Math.max(state.maxActive[key] ?? 0, state.active[key]);
      try {
        if (state.failed.delete(key)) return await route.fulfill({ status: 503, json: { ok: false, error: { message: `验收暂时不可用${suffix || "/总装"}` } } });
        let value;
        if (suffix === "") {
          value = structuredClone(originals[index].detail);
          // A distinct queued receipt is a display fixture, not a new render.
          if (state.running) value.assembly.renders = [{ id: `rnd_ui_${id}`, status: "queued", progress: 0, createdAt: "2026-01-01T00:00:00Z" }];
        } else if (suffix === "/status") {
          value = { ok: true, upscale: originals[index].status.upscale, subtitles: { id: `str_ui_${id}`, assemblyId: id, status: state.running ? "queued" : "draft",
            cues: [{ id: `cue_${id}`, kind: "dialogue", text: `隔离字幕${index}`, speaker: "测试人物", startMs: 0, endMs: 1000, shotId: "", shotCode: "SH001" }],
            style: { fontName: "Microsoft YaHei", fontSize: 46, primaryColor: "#FFFFFF", narrationColor: "#FFE0B2", outlineColor: "#11151A", outlineWidth: 3, marginBottom: 116, maxCharsPerLine: 16, showSpeaker: false },
            files: {}, alignmentMode: "structured" } };
          state.tracks[id] = structuredClone(value.subtitles);
        } else if (suffix === "/recaps") {
          value = structuredClone(originals[index].recaps);
          Object.assign(value, state.options); Object.assign(value.bgm, { mode: state.options.bgmMode });
          if (state.running) value.segments = [{ id: `rec_ui_${id}`, kind: "recap", status: "queued", sourceEpisodeCode: "TEST", sourceEpisodeTitle: "隔离状态夹具", frameCount: 1, durationMs: 1000, exists: false }];
        } else if (suffix === "/character-labels") value = { ok: true, labels: [{ id: `lbl_${id}`, dramaId, characterName: `隔离角色${index}`, subtitle: "原始职务", enabled: true, styleId: "card-dark", anchor: "bottom-left", holdMs: 2000, fadeMs: 400, sortOrder: 0, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }] };
        else value = { ok: true, messages: [] };
        if (state.hold.delete(key)) await hold(key);
        try { await route.fulfill({ json: value }); } catch { /* Expected cancelled old read. */ }
      } finally { state.active[key]--; }
    });
    const open = async id => {
      await page.goto(`${origin}/#/assembly/${id}`);
      await page.getByRole("heading", { name: `${originals[assemblyIds.indexOf(id)].detail.assembly.episodeCode} ${originals[assemblyIds.indexOf(id)].detail.assembly.episodeTitle}`, exact: true }).waitFor();
    };
    try { await test({ page, state, gates, aborted, wait, hold, open, path }); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, error: String(error) }); await page.screenshot({ path: join(output, `${name}-failed.png`), fullPage: true }); }
    finally { for (const gate of gates) gate.release(); await context.close(); }
  };
  try {
    await caseRun("overview-retry", async ({ page, state }) => {
      let fail = true;
      state.handler = async (route, url) => {
        if (fail && url.pathname === "/api/assemblies/candidates") { fail = false; await route.fulfill({ status: 503, json: { ok: false, error: { message: "总装概览暂时不可用" } } }); return true; }
        return false;
      };
      await page.goto(`${origin}/#/assembly`); await page.getByText("总装概览暂时不可用", { exact: true }).waitFor();
      await page.getByRole("button", { name: "重新读取总装概览", exact: true }).click({ timeout: 2000 });
      await page.locator(".assembly-list-item").first().waitFor();
      assert.equal(await page.getByText("总装概览暂时不可用", { exact: true }).count(), 0);
    });
    await caseRun("overview-switch", async ({ page, state, wait, hold, gates, aborted }) => {
      let armed = true;
      state.handler = async (route, url) => {
        if (armed && url.pathname === "/api/assemblies" && url.searchParams.get("dramaId") === dramaId) {
          armed = false; const response = await route.fetch(); await hold("overview");
          try { await route.fulfill({ response }); } catch {} return true;
        } return false;
      };
      await page.goto(`${origin}/#/assembly`); await wait(() => gates.length > 0, "held overview");
      await page.locator(".workspace-project-switcher select").selectOption(emptyDramaId);
      await page.getByText("还没有可用素材。至少为一个分镜优选视频后，这里会出现剧集。", { exact: true }).waitFor();
      gates[0].release(); await page.waitForTimeout(350);
      assert.equal(await page.locator(".assembly-list-item").count(), 0, "Old project assemblies returned");
      assert.ok(aborted.some(url => url.includes("/api/assemblies?") && url.includes(dramaId)), "Old overview read was not aborted");
    });
    await caseRun("detail-retry", async ({ page, state }) => {
      let unavailable = true;
      state.handler = async (route, url) => {
        if (unavailable && url.pathname === `/api/assemblies/${a}`) { await route.fulfill({ status: 503, json: { ok: false, error: { message: "验收暂时不可用/总装" } } }); return true; }
        return false;
      };
      await page.goto(`${origin}/#/assembly/${a}`);
      await page.getByText("验收暂时不可用/总装", { exact: true }).waitFor();
      unavailable = false;
      await page.getByRole("button", { name: "重新读取总装", exact: true }).click({ timeout: 2000 });
      await page.locator(".assembly-clip-row").first().waitFor();
    });
    await caseRun("detail-switch", async ({ page, state, open, gates, wait, aborted }) => {
      for (const suffix of ["/status", "/recaps", "/ai-messages", "/character-labels"]) state.hold.add(a + suffix);
      await open(a); await wait(() => gates.length >= 4, "held detail resources");
      state.hold.add(b);
      await page.evaluate(id => { location.hash = `#/assembly/${id}`; }, b);
      await wait(() => gates.some(gate => gate.key === b), "new detail read");
      assert.equal(await page.locator(".assembly-clip-row").count(), 0, "Old timeline remains actionable under new route");
      gates.find(gate => gate.key === b).release();
      await page.getByRole("heading", { name: `${originals[1].detail.assembly.episodeCode} ${originals[1].detail.assembly.episodeTitle}`, exact: true }).waitFor();
      await page.locator('.assembly-subtitle-cue textarea').waitFor();
      for (const gate of gates.filter(gate => gate.key.startsWith(a))) gate.release();
      await page.waitForTimeout(350);
      assert.equal(await page.locator('.assembly-subtitle-cue textarea').inputValue(), "隔离字幕1");
      assert.equal(await page.getByLabel("入点（毫秒）", { exact: true }).count(), 1, "New clip did not become selected");
      for (const suffix of ["/status", "/recaps", "/ai-messages", "/character-labels"]) assert.ok(aborted.some(url => url.endsWith(`/api/assemblies/${a}${suffix}`)), `${suffix} old read was not aborted`);
    });
    await caseRun("draft-refresh", async ({ page, state, open, gates, wait }) => {
      await open(a); await page.locator('.assembly-subtitle-cue textarea').waitFor();
      state.hold.add(a); state.hold.add(a + "/status");
      await page.getByRole("button", { name: "重新读取总装", exact: true }).click({ timeout: 2000 });
      await page.getByRole("button", { name: "重新读取字幕", exact: true }).click({ timeout: 2000 });
      await wait(() => gates.length >= 2, "held refresh");
      await page.getByLabel("入点（毫秒）", { exact: true }).fill("321");
      await page.locator('.assembly-subtitle-cue textarea').fill("");
      for (const gate of gates) gate.release(); await page.waitForTimeout(350);
      assert.equal(await page.getByLabel("入点（毫秒）", { exact: true }).inputValue(), "321");
      assert.equal(await page.locator('.assembly-subtitle-cue textarea').inputValue(), "");
      assert.ok(await page.getByRole("button", { name: "保存剪辑", exact: true }).isEnabled());
      assert.ok(await page.getByRole("button", { name: "保存字幕", exact: true }).isEnabled());
    });
    await caseRun("save-response-keeps-new-edit", async ({ page, state, open, gates, wait, path }) => {
      state.writeHandler = async (route, url, hold, record) => {
        if (route.request().method() !== "PATCH" || url.pathname !== path("")) return false;
        const body = route.request().postDataJSON(), value = structuredClone(originals[0].detail);
        value.assembly.clips = body.clips; value.assembly.excludedShotIds = body.excludedShotIds;
        record({ method: "PATCH", path: url.pathname, firstInMs: body.clips[0].sourceInMs });
        await hold("save"); await route.fulfill({ json: value }); return true;
      };
      await open(a); await page.getByLabel("入点（毫秒）", { exact: true }).fill("111");
      await page.getByRole("button", { name: "保存剪辑", exact: true }).click();
      await wait(() => gates.some(gate => gate.key === "save"), "held timeline save");
      await page.getByLabel("入点（毫秒）", { exact: true }).fill("222");
      gates.find(gate => gate.key === "save").release(); await page.waitForTimeout(300);
      assert.equal(await page.getByLabel("入点（毫秒）", { exact: true }).inputValue(), "222", "Saved old snapshot overwrote a newer edit");
      assert.ok(await page.getByRole("button", { name: "保存剪辑", exact: true }).isEnabled());
    });
    await caseRun("subtitle-save-keeps-new-edit", async ({ page, state, open, gates, wait, path }) => {
      state.writeHandler = async (route, url, hold, record) => {
        if (route.request().method() !== "PATCH" || url.pathname !== path("/subtitles")) return false;
        const body = route.request().postDataJSON(), track = { ...state.tracks[a], ...body };
        record({ method: "PATCH", path: url.pathname, text: body.cues[0].text });
        await hold("subtitle-save"); await route.fulfill({ json: { ok: true, track } }); return true;
      };
      await open(a); const cue = page.locator('.assembly-subtitle-cue textarea'); await cue.fill("先保存的文字");
      await page.getByRole("button", { name: "保存字幕", exact: true }).click();
      await wait(() => gates.some(gate => gate.key === "subtitle-save"), "held subtitle save"); await cue.fill("");
      gates.find(gate => gate.key === "subtitle-save").release(); await page.waitForTimeout(300);
      assert.equal(await cue.inputValue(), "", "Subtitle save overwrote a newer deletion");
      assert.ok(await page.getByRole("button", { name: "保存字幕", exact: true }).isEnabled());
    });
    await caseRun("subtitle-render-stale-autosave", async ({ page, state, open, gates, wait, path }) => {
      let renderCalls = 0;
      state.writeHandler = async (route, url, hold, record) => {
        if (route.request().method() === "PATCH" && url.pathname === path("/subtitles")) {
          const body = route.request().postDataJSON(), track = { ...state.tracks[a], ...body };
          record({ method: "PATCH", path: url.pathname }); await hold("subtitle-save");
          await route.fulfill({ json: { ok: true, track } }); return true;
        }
        if (route.request().method() === "POST" && url.pathname === path("/subtitles/render")) {
          renderCalls++; record({ method: "POST", path: url.pathname });
          await route.fulfill({ json: { ok: true, track: { ...state.tracks[a], status: "queued" } } }); return true;
        } return false;
      };
      await open(a); const cue = page.locator('.assembly-subtitle-cue textarea'); await cue.fill("保存后才可烧录");
      await page.getByRole("button", { name: "生成字幕版成片", exact: true }).click();
      await wait(() => gates.some(gate => gate.key === "subtitle-save"), "held render autosave"); await cue.fill("新修改尚未保存");
      gates.find(gate => gate.key === "subtitle-save").release(); await page.waitForTimeout(400);
      assert.equal(renderCalls, 0, "A stale autosave must not dispatch rendering");
      assert.equal(await cue.inputValue(), "新修改尚未保存");
      assert.ok(await page.getByRole("button", { name: "保存字幕", exact: true }).isEnabled());
    });
    await caseRun("save-accepts-snapshot-and-isolates-old-read", async ({ page, state, open, gates, wait, path }) => {
      state.writeHandler = async (route, url, hold, record) => {
        if (route.request().method() !== "PATCH" || url.pathname !== path("")) return false;
        const body = route.request().postDataJSON(), value = structuredClone(originals[0].detail);
        value.assembly.clips = body.clips; value.assembly.excludedShotIds = body.excludedShotIds;
        record({ method: "PATCH", path: url.pathname, firstInMs: body.clips[0].sourceInMs });
        await hold("save"); await route.fulfill({ json: value }); return true;
      };
      await open(a); state.hold.add(a);
      await page.getByRole("button", { name: "重新读取总装", exact: true }).click();
      await wait(() => gates.some(gate => gate.key === a), "held pre-edit read");
      await page.getByLabel("入点（毫秒）", { exact: true }).fill("123");
      await page.getByRole("button", { name: "保存剪辑", exact: true }).click();
      await wait(() => gates.some(gate => gate.key === "save"), "held normal save");
      gates.find(gate => gate.key === "save").release();
      await page.waitForFunction(() => [...document.querySelectorAll("button")].some(button => button.textContent === "保存剪辑" && button.disabled));
      gates.find(gate => gate.key === a).release(); await page.waitForTimeout(350);
      assert.equal(await page.getByLabel("入点（毫秒）", { exact: true }).inputValue(), "123", "Pre-save read replaced the committed snapshot");
      assert.ok(await page.getByRole("button", { name: "保存剪辑", exact: true }).isDisabled(), "Unchanged save was falsely kept dirty");
    });
    await caseRun("subtitle-save-accepts-snapshot-and-isolates-old-read", async ({ page, state, open, gates, wait, path }) => {
      state.writeHandler = async (route, url, hold, record) => {
        if (route.request().method() !== "PATCH" || url.pathname !== path("/subtitles")) return false;
        const body = route.request().postDataJSON(), track = { ...state.tracks[a], ...body };
        record({ method: "PATCH", path: url.pathname }); await hold("save");
        await route.fulfill({ json: { ok: true, track } }); return true;
      };
      await open(a); const cue = page.locator('.assembly-subtitle-cue textarea'); await cue.waitFor();
      state.hold.add(a + "/status"); await page.getByRole("button", { name: "重新读取字幕", exact: true }).click();
      await wait(() => gates.some(gate => gate.key === a + "/status"), "held pre-edit subtitle read");
      await cue.fill("正常保存的字幕"); await page.getByRole("button", { name: "保存字幕", exact: true }).click();
      await wait(() => gates.some(gate => gate.key === "save"), "held normal subtitle save");
      gates.find(gate => gate.key === "save").release();
      await page.getByText("字幕保存成功：文本、时间、样式及 SRT/ASS 文件已更新，并已绑定当前母版。", { exact: true }).waitFor();
      gates.find(gate => gate.key === a + "/status").release(); await page.waitForTimeout(350);
      assert.equal(await cue.inputValue(), "正常保存的字幕");
      assert.ok(await page.getByRole("button", { name: "保存字幕", exact: true }).isDisabled());
    });
    await caseRun("subtitle-render-after-unchanged-autosave", async ({ page, state, open, gates, wait, path }) => {
      let renderCalls = 0, committed, finished = false;
      state.handler = async (route, url) => {
        if (!finished || url.pathname !== path("/status")) return false;
        await route.fulfill({ json: { ok: true, subtitles: { ...committed, status: "succeeded" }, upscale: originals[0].status.upscale } }); return true;
      };
      state.writeHandler = async (route, url, hold, record) => {
        if (route.request().method() === "PATCH" && url.pathname === path("/subtitles")) {
          committed = { ...state.tracks[a], ...route.request().postDataJSON() };
          record({ method: "PATCH", path: url.pathname }); await hold("save");
          await route.fulfill({ json: { ok: true, track: committed } }); return true;
        }
        if (route.request().method() === "POST" && url.pathname === path("/subtitles/render")) {
          renderCalls++; assert.equal(committed.cues[0].text, "本版字幕正常生成");
          record({ method: "POST", path: url.pathname }); await hold("render");
          finished = true;
          await route.fulfill({ json: { ok: true, track: { ...committed, status: "queued" } } }); return true;
        } return false;
      };
      await open(a); const cue = page.locator('.assembly-subtitle-cue textarea'); await cue.fill("本版字幕正常生成");
      await page.getByRole("button", { name: "生成字幕版成片", exact: true }).click();
      await wait(() => gates.some(gate => gate.key === "save"), "held normal render autosave");
      gates.find(gate => gate.key === "save").release();
      await wait(() => gates.some(gate => gate.key === "render"), "normal render was not dispatched");
      await cue.fill("烧录期间的新字幕"); gates.find(gate => gate.key === "render").release();
      await page.getByText("已按提交时保存的字幕开始烧录；提交期间的新修改已保留，尚未保存，将在下一版生效。", { exact: true }).waitFor();
      assert.equal(renderCalls, 1); assert.equal(await cue.inputValue(), "烧录期间的新字幕");
      // Active burn-in intentionally locks saving. The next completed receipt
      // must unlock it without accepting the older saved cues over this draft.
      await page.waitForFunction(() => [...document.querySelectorAll("button")].some(button => button.textContent === "保存字幕" && !button.disabled));
      assert.equal(await cue.inputValue(), "烧录期间的新字幕");
      assert.ok(await page.getByRole("button", { name: "保存字幕", exact: true }).isEnabled());
    });
    await caseRun("label-ensure-preserves-new-edit-and-adds-new-person", async ({ page, state, open, gates, wait, path }) => {
      state.writeHandler = async (route, url, hold, record) => {
        if (route.request().method() !== "POST" || url.pathname !== path("/character-labels/ensure")) return false;
        record({ method: "POST", path: url.pathname }); await hold("ensure");
        const label = { id: `lbl_${a}`, characterName: "隔离角色0", subtitle: "旧角色说明", enabled: true, styleId: "card-dark", anchor: "bottom-left", holdMs: 2000 };
        await route.fulfill({ json: { ok: true, created: 1, labels: [label, { ...label, id: "lbl_new", characterName: "新增角色", subtitle: "新增说明" }] } }); return true;
      };
      await open(a); const label = page.locator('.assembly-character-label-row input[placeholder="职务或一句话简介"]'); await label.waitFor();
      await page.getByRole("button", { name: "从角色圣经补齐", exact: true }).click();
      await wait(() => gates.some(gate => gate.key === "ensure"), "held label ensure"); await label.fill("");
      gates.find(gate => gate.key === "ensure").release(); await page.getByLabel("人物姓名", { exact: true }).nth(1).waitFor();
      assert.equal(await page.getByLabel("人物姓名", { exact: true }).nth(1).inputValue(), "新增角色");
      assert.equal(await label.first().inputValue(), ""); assert.equal(await label.count(), 2);
      assert.equal(await label.nth(1).inputValue(), "新增说明");
    });
    await caseRun("label-save-keeps-new-edit", async ({ page, state, open, gates, wait, path }) => {
      let committed;
      state.handler = async (route, url) => {
        if (committed && url.pathname === path("/character-labels")) { await route.fulfill({ json: { ok: true, labels: [committed] } }); return true; }
        return false;
      };
      state.writeHandler = async (route, url, hold, record) => {
        if (route.request().method() !== "PATCH" || url.pathname !== path("/character-labels/batch")) return false;
        const body = route.request().postDataJSON(); assert.equal(body.labels.length, 1);
        assert.equal(body.expectedUpdatedAt[body.labels[0].id], "2026-01-01T00:00:00Z");
        committed = { ...body.labels[0], updatedAt: "2026-01-02T00:00:00Z" }; record({ method: "PATCH", path: url.pathname }); await hold("label-save");
        await route.fulfill({ json: { ok: true, saved: 1, labels: [committed] } }); return true;
      };
      await open(a); const label = page.locator('.assembly-character-label-row input[placeholder="职务或一句话简介"]'); await label.fill("已提交的说明");
      await page.getByRole("button", { name: "保存标注", exact: true }).click();
      await wait(() => gates.some(gate => gate.key === "label-save"), "held label save"); await label.fill("新说明待保存");
      gates.find(gate => gate.key === "label-save").release();
      await page.getByText("已保存提交时的人物标注；保存期间的新修改已保留，尚未保存。", { exact: true }).waitFor();
      assert.equal(await label.inputValue(), "新说明待保存"); assert.equal(committed.subtitle, "已提交的说明");
    });
    await caseRun("apply-labels-preserves-subtitle-draft", async ({ page, state, open, gates, wait, path }) => {
      state.writeHandler = async (route, url, hold, record) => {
        if (route.request().method() !== "POST" || url.pathname !== path("/subtitles/sync-character-labels")) return false;
        record({ method: "POST", path: url.pathname }); await hold("apply-labels");
        await route.fulfill({ json: { ok: true, added: 1, track: state.tracks[a] } }); return true;
      };
      await open(a); const cue = page.locator('.assembly-subtitle-cue textarea'); await cue.fill("已有字幕草稿");
      await page.getByRole("button", { name: "应用到字幕", exact: true }).click();
      await wait(() => gates.some(gate => gate.key === "apply-labels"), "held label sync"); await cue.fill("");
      gates.find(gate => gate.key === "apply-labels").release();
      await page.getByText("已把 1 条人物标注写入已保存字幕轨；当前未保存的字幕修改已保留，请先处理这些修改再生成成片。", { exact: true }).waitFor();
      assert.equal(await cue.inputValue(), ""); assert.ok(await page.getByRole("button", { name: "保存字幕", exact: true }).isEnabled());
    });
    await caseRun("advice-save-failure-does-not-rollback-new-edit", async ({ page, state, open, gates, wait, path }) => {
      const clip = originals[0].detail.assembly.clips[0];
      state.handler = async (route, url) => {
        if (url.pathname !== path("/ai-messages")) return false;
        await route.fulfill({ json: { ok: true, messages: [{ id: "msg_ui_advice", role: "assistant", message: "建议调整转场", createdAt: "2026-01-01T00:00:00Z",
          payload: { reply: "建议调整转场", severity: "info", suggestions: [{ clipId: clip.id, shotId: clip.shotId, shotCode: clip.shotCode, action: "transition", instruction: "验收转场", reason: "隔离夹具", parameters: { type: "fade", durationMs: 250 } }] } }] } }); return true;
      };
      state.writeHandler = async (route, url, hold, record) => {
        if (route.request().method() !== "PATCH" || url.pathname !== path("")) return false;
        record({ method: "PATCH", path: url.pathname }); await hold("advice-save");
        await route.fulfill({ status: 503, json: { ok: false, error: { message: "隔离建议保存失败" } } }); return true;
      };
      await open(a); await page.getByRole("button", { name: "应用建议", exact: true }).click();
      await wait(() => gates.some(gate => gate.key === "advice-save"), "held advice save");
      await page.getByLabel("入点（毫秒）", { exact: true }).fill("222"); gates.find(gate => gate.key === "advice-save").release();
      await page.getByText("隔离建议保存失败", { exact: true }).waitFor();
      assert.equal(await page.getByLabel("入点（毫秒）", { exact: true }).inputValue(), "222");
      assert.ok(await page.getByRole("button", { name: "保存剪辑", exact: true }).isEnabled());
    });
    await caseRun("resource-errors-and-label-draft", async ({ page, state, open, gates, wait }) => {
      for (const suffix of ["/status", "/recaps", "/character-labels", "/ai-messages"]) state.failed.add(a + suffix);
      await open(a);
      for (const [suffix, button] of [["/status", "重新读取字幕"], ["/recaps", "重新读取片头片尾"], ["/character-labels", "重新读取人物标注"], ["/ai-messages", "重新读取导演记录"]]) {
        await page.getByText(`验收暂时不可用${suffix}`, { exact: true }).waitFor();
        await page.getByRole("button", { name: button, exact: true }).click();
        await page.getByText(`验收暂时不可用${suffix}`, { exact: true }).waitFor({ state: "detached" });
      }
      const label = page.locator('.assembly-character-label-row input[placeholder="职务或一句话简介"]');
      await label.waitFor(); state.hold.add(a + "/character-labels");
      await page.getByRole("button", { name: "重新读取人物标注", exact: true }).click();
      await wait(() => gates.length > 0, "held character label refresh"); await label.fill("");
      gates[0].release(); await page.waitForTimeout(300); assert.equal(await label.inputValue(), "");
    });
    await caseRun("recap-pending-options", async ({ page, state, open, wait, gates }) => {
      state.running = true; await open(a); await page.getByText("默认 BGM 文件夹：", { exact: false }).waitFor();
      state.hold.add(a + "/recaps"); await wait(() => gates.some(gate => gate.key.endsWith("/recaps")), "held recap poll");
      state.patchHold = true;
      await page.locator('.assembly-recap-bgm input[type="checkbox"]').first().check();
      await wait(() => gates.some(gate => gate.key === "patch"), "held options commit");
      gates.find(gate => gate.key.endsWith("/recaps")).release(); await page.waitForTimeout(300);
      assert.ok(await page.locator('.assembly-recap-bgm input[type="checkbox"]').first().isChecked(), "Old polling response reverted pending user option");
      // Slider changes while a commit is waiting must coalesce, not start N PATCHes.
      const before = mocks.filter(item => item.name === "recap-pending-options").length;
      for (const value of ["-19", "-18", "-17", "-16"]) await page.locator('.assembly-recap-bgm input[type="range"]').fill(value);
      assert.equal(mocks.filter(item => item.name === "recap-pending-options").length, before);
      gates.find(gate => gate.key === "patch").release();
      await wait(() => state.options.bgmVolumeDb === -16, "latest slider value saved");
      assert.equal(mocks.filter(item => item.name === "recap-pending-options").length, before + 1);
    });
    await caseRun("recap-save-failure-and-leave", async ({ page, state, open, wait, gates }) => {
      await open(a); await page.getByLabel("正片 BGM 模式", { exact: true }).waitFor();
      state.failPatch = true;
      await page.getByLabel("正片 BGM 模式", { exact: true }).selectOption("custom");
      await page.getByText("设置保存失败，将重新读取实际配置：隔离配置保存失败", { exact: true }).waitFor();
      await wait(() => state.options.bgmMode === "default", "server retained old mode");
      await page.waitForFunction(() => document.querySelector('[aria-label="正片 BGM 模式"]')?.value === "default");
      state.patchHold = true;
      await page.getByLabel("正片 BGM 模式", { exact: true }).selectOption("custom");
      await wait(() => gates.some(gate => gate.key === "patch"), "held mode commit");
      await page.locator('.assembly-recap-bgm input[type="checkbox"]').first().check();
      await page.evaluate(() => { location.hash = "#/profiles"; });
      gates.find(gate => gate.key === "patch").release();
      await wait(() => state.options.includeBgm && state.options.bgmMode === "custom", "captured old scope options finish after leaving");
      assert.equal(mocks.filter(item => item.name === "recap-save-failure-and-leave").length, 3);
    });
    await caseRun("three-pollers-lifecycle", async ({ page, state, open, wait, gates, aborted }) => {
      state.running = true; await open(a); await page.locator('.assembly-subtitle-rendering').waitFor();
      for (const suffix of ["", "/status", "/recaps"]) state.hold.add(a + suffix);
      await wait(() => [a, a + "/status", a + "/recaps"].every(key => gates.some(gate => gate.key === key)), "three delayed resources under one scheduler");
      const count = { ...state.counts };
      await page.evaluate(() => Object.defineProperty(document, "hidden", { configurable: true, get: () => true }));
      await page.waitForTimeout(6500);
      for (const key of [a, a + "/status", a + "/recaps"]) { assert.equal(state.counts[key], count[key]); assert.equal(state.maxActive[key], 1); }
      for (const gate of gates) gate.release(); await page.waitForTimeout(6200);
      for (const key of [a, a + "/status", a + "/recaps"]) assert.equal(state.counts[key], count[key], "Hidden page kept fast polling");
      await page.evaluate(() => { delete document.hidden; });
      const oldLength = gates.length; for (const suffix of ["", "/status", "/recaps"]) state.hold.add(a + suffix);
      await wait(() => gates.length >= oldLength + 3, "visible pollers resume");
      await page.evaluate(() => { location.hash = "#/profiles"; });
      await wait(() => ["", "/status", "/recaps"].every(suffix => aborted.some(url => url.endsWith(`/api/assemblies/${a}${suffix}`))), "poll cancellation on leave");
      const end = { ...state.counts }; for (const gate of gates) gate.release(); await page.waitForTimeout(4000);
      for (const key of [a, a + "/status", a + "/recaps"]) assert.equal(state.counts[key], end[key], "Polling continued after leaving");
    });
    assert.ok(results.length, "No requested assembly cases ran");
    const result = { at: new Date().toISOString(), passed: results.every(item => item.passed) && !errors.length && !writes.length, results, errors, forwardedWrites: writes,
      locallyAcknowledgedOptions: mocks.filter(item => item.path.endsWith("/recap-options")), locallyAcknowledgedWrites: mocks };
    writeFileSync(join(output, "result.json"), JSON.stringify(result, null, 2)); return result;
  } finally { await browser.close(); }
}
