// Built UI + actual HTTP commands + independent SQLite verification. Fresh
// disposable fixtures only; never copy, open, resume or submit production work.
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
import { releaseSourceFingerprint, assertReleaseSourceUnchanged } from "./release-source-fingerprint.mjs";

const arg = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const root = resolve(import.meta.dirname, "..");
const cases = ["timeline-save", "subtitle-save", "old-read-after-save", "label-save", "label-many-save", "label-conflict", "label-remote-delete", "label-unknown-result", "label-ensure", "label-apply",
  "label-generic-ensure", "label-generic-add-edit-delete", "label-apply-unsaved",
  "label-ancient-paper", "label-ancient-gold", "label-saved-timing", "label-draft-timing",
  "subtitle-autosave-changed", "subtitle-real-render", "recap-coalescing", "recap-failure-leave", "save-route-switch"];
const isolated = value => {
  const full = resolve(value), local = relative(resolve(tmpdir()), full);
  assert.match(local, /^starforge-ui-writes-[^/\\]+$/, "Fresh OS Temp fixture required"); return full;
};
const hash = value => createHash("sha256").update(value).digest("hex");

if (arg("--child")) {
  const directory = isolated(arg("--data"));
  const port = Number(arg("--port")); assert.ok((port >= 8920 && port <= 8929) || (port >= 18920 && port <= 18929));
  Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory, KERNEL_MEDIA_RESOURCE_DB: join(directory, "resources.sqlite"),
    KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0",
    KERNEL_SERVE_WEB: "1", KERNEL_WEB_DIST_DIR: join(root, "dist/web"), HOST: "127.0.0.1", PORT: String(port) });
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    assert.equal(url.origin, `http://127.0.0.1:${port}`, "External model/platform requests forbidden");
    return fetchOriginal(input, init);
  };
  const { db, run } = await import("../src/db.ts");
  if (arg("--child") === "prepare") {
    const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../src/domain.ts");
    const { FFMPEG_EXECUTABLE } = await import("../src/system-tools.ts");
    const { captureObservedProcess } = await import("../src/runtime/process-watchdog.ts");
    const { createAssemblyFromEpisode, queueAssemblyRender, tickAssemblyRender, getAssemblyRender } = await import("../src/assembly/assembly.ts");
    const { generateAssemblySubtitles } = await import("../src/assembly/subtitles.ts");
    const { upsertCharacterLabel } = await import("../src/assembly/character-labels.ts");
    const video = join(directory, "test-source.mp4");
    await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=192x256:r=12:d=2",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:v", "libx264", "-c:a", "aac", "-shortest", video], { timeoutMs: 30000 });
    const fixtures = {};
    for (const name of [...cases, "protected-control"]) {
      const costume = name.startsWith("label-generic") || name.startsWith("label-ancient");
      const firstName = costume ? "苏昭宁" : "林见星";
      const secondName = costume ? "谢沉渊" : "祁野";
      const drama = createDrama({ title: `真实后端页面隔离 ${name}`, enginePreferences: { automationMode: "codex" } });
      const episode = createEpisode({ dramaId: drama.id, code: "TEST", title: name });
      const shot = createShot({ episodeId: episode.id, code: "SH001", title: "纯本地测试", durationMs: 2000,
        focusCharacters: [firstName, secondName], specJson: JSON.stringify({ dialogue: [{ speaker: firstName, line: "初始字幕", startSec: .3, endSec: 1.3 }] }) });
      const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path: video,
        bytes: statSync(video).size, sha256: hash(readFileSync(video)), width: 192, height: 256, durationMs: 2000 });
      assert.equal(selectAsset(shot.id, asset.id), true);
      const created = await createAssemblyFromEpisode(episode.id); assert.equal(created.ok, true);
      const id = created.assembly.id;
      run("UPDATE assemblies SET canvas_width=192,canvas_height=256,fps=12,include_recap=0,include_preview=0,include_bgm=0 WHERE id=?", id);
      const queued = await queueAssemblyRender(id); assert.equal(queued.ok, true);
      await tickAssemblyRender(); assert.equal(getAssemblyRender(queued.render.id).status, "succeeded");
      const label = upsertCharacterLabel(drama.id, { characterName: firstName, subtitle: "初始人物说明", enabled: false }); assert.equal(label.ok, true);
      if(name==="label-remote-delete")assert.ok(upsertCharacterLabel(drama.id,{characterName:secondName,subtitle:"第二位原说明",sortOrder:1,enabled:false}).ok);
      if (name === "label-many-save") for (let index = 1; index < 68; index++) {
        assert.ok(upsertCharacterLabel(drama.id, { characterName: `其他人物${index}`, sortOrder: index }).ok);
      }
      const subtitles = generateAssemblySubtitles(id); assert.equal(subtitles.ok, true); assert.equal(subtitles.track.cues.length, 1);
      fixtures[name] = { assemblyId: id, dramaId: drama.id, episodeId: episode.id, labelId: label.label.id, renderId: queued.render.id };
    }
    writeFileSync(join(directory, "fixture.json"), JSON.stringify(fixtures, null, 2));
    db.close(); process.disconnect?.();
  } else {
    await import("../src/server.ts");
    // Background generation stays OFF. Only an explicitly requested local
    // subtitle tick for one of these private fixtures is permitted.
    let ticking = false;
    process.on("message", async message => {
      if (!message.tickSubtitles || ticking) return;
      ticking = true;
      try {
        const fixtures = JSON.parse(readFileSync(join(directory, "fixture.json"), "utf8"));
        assert(["subtitle-real-render", "label-generic-ensure", "label-ancient-paper", "label-ancient-gold"].some(name => fixtures[name].assemblyId === message.assemblyId));
        assert.deepEqual(db.prepare("SELECT assembly_id FROM assembly_subtitle_tracks WHERE status IN ('queued','running')").all().map(row => row.assembly_id), [message.assemblyId]);
        const { tickAssemblySubtitleRender } = await import("../src/assembly/subtitles.ts");
        const result = await tickAssemblySubtitleRender(); process.send?.({ tickSubtitles: true, result });
      } catch (error) { process.send?.({ tickSubtitles: true, error: String(error) }); }
      finally { ticking = false; }
    });
  }
} else {
  assert(arg("--out"), "Explicit evidence output required");
  const output = resolve(arg("--out")); mkdirSync(output, { recursive: true });
  const sourceFingerprint = releaseSourceFingerprint(root);
  const requestedPort = arg("--port");
  const candidates = requestedPort === undefined ? [8922, 8920, 8921, 8923, 8924, 8925, 8926, 8927, 8928, 8929, 18922, 18920, 18921, 18923, 18924, 18925, 18926, 18927, 18928, 18929] : [Number(requestedPort)];
  let port;
  for (const candidatePort of candidates) {
    assert.ok((candidatePort >= 8920 && candidatePort <= 8929) || (candidatePort >= 18920 && candidatePort <= 18929));
    try {
      await new Promise((ok, fail) => { const listener = createServer(); listener.once("error", fail);
        listener.listen(candidatePort, "127.0.0.1", () => listener.close(ok)); });
      port = candidatePort; break;
    } catch (error) {
      if (requestedPort !== undefined || !["EACCES", "EADDRINUSE"].includes(error.code)) throw error;
    }
  }
  assert.ok(port, "No private assembly test port is available");
  const directory = mkdtempSync(join(tmpdir(), "starforge-ui-writes-"));
  const launch = mode => fork(import.meta.filename, ["--child", mode, "--data", directory, "--port", String(port)],
    { cwd: root, windowsHide: true, execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let server, browser, db, log = "", result;
  const recordLog = child => { for (const stream of [child.stdout, child.stderr]) stream.on("data", x => { log = (log + x).slice(-24000); }); };
  const origin = `http://127.0.0.1:${port}`;
  try {
    const prep = launch("prepare"); recordLog(prep);
    await new Promise((ok, fail) => { prep.once("error", fail); prep.once("exit", code => code === 0 ? ok() : fail(new Error(log))); });
    const fixtures = JSON.parse(readFileSync(join(directory, "fixture.json"), "utf8"));
    server = launch("serve"); recordLog(server);
    let ready = false;
    for (let n = 0; n < 100; n++) {
      assert.equal(server.exitCode, null, log);
      try { const response = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(1000) });
        const data = await response.json(); assert.deepEqual(data.runtime, { backgroundAutomationEnabled: false,
          distributionAutomationEnabled: false, jimengAutoTakeoverEnabled: false }); ready = true; break;
      } catch { await delay(200); }
    }
    assert.ok(ready, log);
    db = new DatabaseSync(join(directory, "kernel.sqlite"), { readOnly: true }); db.exec("PRAGMA query_only=ON");
    const jsonRead = async path => { const response = await fetch(origin + path); assert.equal(response.status, 200, path); return response.json(); };
    const immutableTables = ["dramas", "episodes", "shots", "assets", "shot_assets", "shot_asset_refs", "asset_items", "jobs", "episode_pipelines"]
      .filter(name => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
    const tableHash = (name, clause = "", values = []) => {
      const columns = db.prepare(`PRAGMA table_info(${name})`).all(), primary = columns.filter(x => x.pk).sort((a, b) => a.pk - b.pk);
      const order = (primary.length ? primary : columns).map(x => `"${x.name}"`).join(",");
      return hash(JSON.stringify(db.prepare(`SELECT * FROM ${name} ${clause} ORDER BY ${order}`).all(...values)));
    };
    const immutable = () => Object.fromEntries(immutableTables.map(name => [name, tableHash(name)]));
    const immutableBefore = immutable();
    const outside = fixture => Object.fromEntries([["assemblies", "id", fixture.assemblyId], ["assembly_edl_history", "assembly_id", fixture.assemblyId],
      ["assembly_subtitle_tracks", "assembly_id", fixture.assemblyId], ["assembly_renders", "assembly_id", fixture.assemblyId],
      ["assembly_recaps", "episode_id", fixture.episodeId], ["character_labels", "drama_id", fixture.dramaId]]
      .map(([table, column, id]) => [table, tableHash(table, `WHERE ${column}<>?`, [id])]));
    const runtime = process.env.STARFORGE_TEST_PLAYWRIGHT ?? "C:/Users/赵元章/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs";
    const executablePath = process.env.STARFORGE_TEST_CHROMIUM ?? "C:/Users/赵元章/AppData/Local/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-win64/chrome-headless-shell.exe";
    const { chromium } = await import(pathToFileURL(resolve(runtime)));
    browser = await chromium.launch({ headless: true, executablePath });
    const results = [], commands = [], denied = [], errors = [];
    const runCase = async (name, test) => {
      const fixture = fixtures[name], protectedBefore = outside(fixture);
      const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
      await context.addInitScript(id => localStorage.setItem("kernel.dramaId", id), fixture.dramaId);
      const page = await context.newPage(); page.setDefaultTimeout(12000);
      const plans = [], gates = [], mutations = new Set(), expectedStatuses = new Map(), caseCommands = [], writeAttempts = [];
      const path = suffix => `/api/assemblies/${fixture.assemblyId}${suffix}`;
      const read = suffix => jsonRead(path(suffix));
      const wait = async (condition, label) => { const started = Date.now();
        while (!await condition()) { assert.ok(Date.now() - started < 20000, label); await delay(25); } };
      const hold = (method, suffix, key, failBeforeDispatch = false, dropResponse = false) => {
        plans.push({ method, path: path(suffix), key, failBeforeDispatch, dropResponse });
      };
      page.on("pageerror", error => errors.push({ name, error: error.message }));
      await context.route("**/*", async route => {
        const request = route.request(), url = new URL(request.url()), method = request.method();
        if (url.origin !== origin) { denied.push({ name, origin: url.origin }); return route.abort(); }
        const planIndex = plans.findIndex(p => p.method === method && p.path === url.pathname);
        const plan = planIndex < 0 ? null : plans.splice(planIndex, 1)[0];
        const writing = !["GET", "HEAD"].includes(method);
        if (writing) writeAttempts.push({ method, path: url.pathname });
        if (writing && !mutations.has(`${method} ${url.pathname}`)) {
          denied.push({ name, method, path: url.pathname }); return route.fulfill({ status: 403, json: { ok: false, error: { message: "Out-of-scope test command" } } });
        }
        if (plan?.failBeforeDispatch) return route.fulfill({ status: 503, json: { ok: false, error: { message: "测试：请求尚未提交后端" } } });
        if (!plan && !writing) return route.continue();
        const response = await route.fetch();
        if (writing) {
          const command = { name, method, path: url.pathname, body: request.postDataJSON(), status: response.status(), response: await response.json() };
          commands.push(command); caseCommands.push(command);
          const expected = expectedStatuses.get(`${method} ${url.pathname}`);
          assert.ok(expected ? response.status() === expected : response.ok(), JSON.stringify(command));
        }
        if (plan?.dropResponse) return route.abort("failed");
        if (plan) await new Promise(release => gates.push({ key: plan.key, release }));
        try { await route.fulfill({ response }); } catch { /* Deliberately cancelled late response. */ }
      });
      const allow = (method, suffix, expectedStatus) => {
        const key = `${method} ${path(suffix)}`; mutations.add(key);
        if (expectedStatus) expectedStatuses.set(key, expectedStatus); else expectedStatuses.delete(key);
      };
      const send = async (method, suffix, body) => {
        assert.ok(mutations.has(`${method} ${path(suffix)}`), "Second editor command must be explicitly allowed in this fixture");
        const response = await fetch(origin + path(suffix), { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        const data = await response.json();
        const command = { name, method, path: path(suffix), body, status: response.status, response: data, source: "isolated-second-editor" };
        commands.push(command); caseCommands.push(command); assert.ok(response.ok, JSON.stringify(command)); return data;
      };
      const committed = async key => { await wait(() => gates.some(g => g.key === key), `Real backend receipt ${key}`); return gates.find(g => g.key === key); };
      const release = async key => (await committed(key)).release();
      const timeline = () => page.getByLabel("入点（毫秒）", { exact: true });
      const cue = () => page.locator(".assembly-subtitle-cue.dialogue textarea");
      const label = () => page.locator('.assembly-character-label-row input[placeholder="职务或一句话简介"]').first();
      const button = name => page.getByRole("button", { name, exact: true });
      const open = async (target = fixture) => { await page.goto(`${origin}/#/assembly/${target.assemblyId}`);
        await page.getByRole("heading", { name: `TEST ${Object.entries(fixtures).find(([, x]) => x === target)[0]}`, exact: true }).waitFor();
        await page.locator(".assembly-subtitle-cue.dialogue textarea").waitFor(); await page.getByLabel("正片 BGM 模式", { exact: true }).waitFor(); };
      try {
        await open(); assert.deepEqual(outside(fixture), protectedBefore, "Opening UI mutated unrelated business data");
        await test({ fixture, page, path, read, allow, send, hold, committed, release, wait, timeline, cue, label, button, open, caseCommands, writeAttempts });
        assert.deepEqual(outside(fixture), protectedBefore, "Command mutated another assembly/project");
        assert.deepEqual(immutable(), immutableBefore, "UI commands created generation work or changed source data");
        results.push({ name, passed: true, realCommands: caseCommands.length });
      } catch (error) {
        results.push({ name, passed: false, error: String(error), realCommands: caseCommands.length });
        await page.screenshot({ path: join(output, `${name}-failed.png`), fullPage: true }).catch(() => {});
      } finally { for (const gate of gates) gate.release(); await context.close(); }
      console.log(JSON.stringify(results.at(-1)));
    };
    await runCase("timeline-save", async c => {
      c.allow("PATCH", ""); c.hold("PATCH", "", "save"); await c.timeline().fill("111"); await c.button("保存剪辑").click();
      await c.committed("save"); assert.equal((await c.read("")).assembly.clips[0].sourceInMs, 111);
      await c.timeline().fill("222"); await c.release("save");
      await c.page.getByText("已保存提交时的剪辑；保存期间的新修改已保留，尚未保存。", { exact: true }).waitFor();
      assert.equal(await c.timeline().inputValue(), "222"); await c.button("保存剪辑").click();
      await c.wait(async () => (await c.read("")).assembly.clips[0].sourceInMs === 222, "Latest timeline persisted");
      await c.page.getByText("总装已保存", { exact: true }).waitFor();
      assert.equal(c.caseCommands.length, 2);
    });
    await runCase("subtitle-save", async c => {
      c.allow("PATCH", "/subtitles"); c.hold("PATCH", "/subtitles", "save"); await c.cue().fill("提交时字幕"); await c.button("保存字幕").click();
      await c.committed("save"); assert.equal((await c.read("/subtitles")).track.cues[0].text, "提交时字幕");
      await c.cue().fill(""); await c.release("save");
      await c.page.getByText("已保存提交时的字幕；保存期间的新修改已保留，尚未保存。", { exact: true }).waitFor();
      assert.equal(await c.cue().inputValue(), ""); await c.button("保存字幕").click();
      await c.wait(async () => (await c.read("/subtitles")).track.cues.length === 0, "Manual deletion persisted");
      const row = db.prepare("SELECT srt_path FROM assembly_subtitle_tracks WHERE assembly_id=?").get(c.fixture.assemblyId);
      assert.equal(readFileSync(row.srt_path, "utf8").trim(), ""); assert.equal(c.caseCommands.length, 2);
    });
    await runCase("old-read-after-save", async c => {
      c.hold("GET", "", "old-read"); await c.button("重新读取总装").click(); await c.committed("old-read");
      c.allow("PATCH", ""); await c.timeline().fill("333"); await c.button("保存剪辑").click();
      await c.page.getByText("总装已保存", { exact: true }).waitFor(); await c.release("old-read"); await delay(250);
      assert.equal(await c.timeline().inputValue(), "333"); assert.equal((await c.read("")).assembly.clips[0].sourceInMs, 333);
    });
    await runCase("label-save", async c => {
      c.allow("PATCH", "/character-labels/batch"); c.hold("PATCH", "/character-labels/batch", "save"); await c.label().fill("已提交说明"); await c.button("保存标注").click();
      await c.committed("save"); assert.equal((await c.read("/character-labels")).labels[0].subtitle, "已提交说明");
      await c.label().fill("新说明待保存"); await c.release("save");
      await c.page.getByText("已保存提交时的人物标注；保存期间的新修改已保留，尚未保存。", { exact: true }).waitFor();
      assert.equal(await c.label().inputValue(), "新说明待保存"); await c.button("保存标注").click();
      await c.wait(async () => (await c.read("/character-labels")).labels[0].subtitle === "新说明待保存", "Latest label persisted");
      await c.page.getByText("已保存 1 条修改。点“应用到字幕”后重新生成字幕版成片即可看到名片。", { exact: true }).waitFor();
      assert.equal(c.caseCommands.length, 2);
    });
    await runCase("label-many-save", async c => {
      const before = (await c.read("/character-labels")).labels; assert.equal(before.length, 68);
      c.allow("PATCH", "/character-labels/batch"); await c.label().fill("只保存这一位"); await c.button("保存标注").click();
      await c.page.getByText("已保存 1 条修改。点“应用到字幕”后重新生成字幕版成片即可看到名片。", { exact: true }).waitFor();
      assert.equal(c.caseCommands.length, 1); assert.equal(c.caseCommands[0].body.labels.length, 1);
      const after = (await c.read("/character-labels")).labels;
      assert.deepEqual(after.filter(label => label.id !== c.fixture.labelId), before.filter(label => label.id !== c.fixture.labelId));
      await c.button("保存标注").click(); await c.page.getByText("人物标注没有未保存的修改。", { exact: true }).waitFor();
      assert.equal(c.caseCommands.length, 1, "No-change save must not emit another write");
    });
    await runCase("label-conflict", async c => {
      const original = (await c.read("/character-labels")).labels[0];
      await c.label().fill("本窗口保留的草稿"); c.allow("PATCH", "/character-labels/batch");
      await c.send("PATCH", "/character-labels/batch", { labels: [{ id: original.id, subtitle: "另一个窗口已保存" }],
        expectedUpdatedAt: { [original.id]: original.updatedAt } });
      c.allow("PATCH", "/character-labels/batch", 409); await c.button("保存标注").click();
      await c.button("核对已保存版本").waitFor();
      assert.equal((await c.read("/character-labels")).labels[0].subtitle, "另一个窗口已保存");
      assert.equal(await c.label().inputValue(), "本窗口保留的草稿");
      assert.equal(c.caseCommands.length, 2); assert.equal(c.caseCommands[1].status, 409);
      await c.button("核对已保存版本").click();
      await c.page.getByText("已核对服务器实际保存版本，当前修改已保留。请核对人物内容后再保存；没有自动重发保存请求。", { exact: true }).waitFor();
      assert.equal(c.caseCommands.length, 2); assert.equal(await c.label().inputValue(), "本窗口保留的草稿");
      c.allow("PATCH", "/character-labels/batch"); await c.button("保存标注").click();
      await c.page.getByText("已保存 1 条修改。点“应用到字幕”后重新生成字幕版成片即可看到名片。", { exact: true }).waitFor();
      assert.equal((await c.read("/character-labels")).labels[0].subtitle, "本窗口保留的草稿"); assert.equal(c.caseCommands.length, 3);
    });
    await runCase("label-remote-delete",async c=>{
      const rows=c.page.locator(".assembly-character-label-row"),original=(await c.read("/character-labels")).labels;
      assert.equal(original.length,2);
      await c.label().fill("被删除人物的本地草稿");await rows.nth(1).locator('input[placeholder="职务或一句话简介"]').fill("另一位的新修改");
      c.allow("DELETE","/character-labels/"+original[0].id);await c.send("DELETE","/character-labels/"+original[0].id);
      c.allow("PATCH","/character-labels/batch",409);await c.button("保存标注").click();await c.button("核对已保存版本").waitFor();
      await c.button("核对已保存版本").click();await c.button("舍弃此草稿").waitFor();
      assert.ok(await c.button("保存标注").isDisabled());assert.ok(await c.button("核对已保存版本").isVisible());
      const deletedRow=rows.filter({has:c.page.getByRole("button",{name:"舍弃此草稿",exact:true})});
      assert.equal(await deletedRow.locator('input[placeholder="职务或一句话简介"]').inputValue(),"被删除人物的本地草稿");assert.equal(c.caseCommands.length,2);
      await c.button("舍弃此草稿").click();assert.equal(await rows.count(),1);
      assert.equal(await c.label().inputValue(),"另一位的新修改");assert.equal(c.caseCommands.length,2,"Local discard must not send DELETE/POST or replay a save");
      await c.wait(async()=>await c.button("保存标注").isEnabled(),"Explicit discard unblocks remaining drafts");
      c.allow("PATCH","/character-labels/batch");await c.button("保存标注").click();
      await c.page.getByText("已保存 1 条修改。点“应用到字幕”后重新生成字幕版成片即可看到名片。",{exact:true}).waitFor();
      const after=(await c.read("/character-labels")).labels;assert.equal(after.length,1);assert.equal(after[0].id,original[1].id);assert.equal(after[0].subtitle,"另一位的新修改");
      assert.equal(c.caseCommands.length,3);assert.equal(c.caseCommands[2].body.labels.length,1);assert.equal(c.caseCommands[2].body.labels[0].id,original[1].id);
    });
    await runCase("label-unknown-result", async c => {
      c.allow("PATCH", "/character-labels/batch");
      // The actual backend commits first. Dropping only the receipt reproduces
      // the same uncertain outcome as a timeout without sleeping for 30 seconds.
      c.hold("PATCH", "/character-labels/batch", "lost-receipt", false, true);
      await c.label().fill("后端已经保存，回执丢失"); await c.button("保存标注").click();
      await c.button("核对已保存版本").waitFor();
      assert.equal((await c.read("/character-labels")).labels[0].subtitle, "后端已经保存，回执丢失");
      assert.equal(c.caseCommands.length, 1); assert.ok(await c.button("保存标注").isDisabled());
      await c.button("核对已保存版本").click();
      await c.page.getByText("已核对服务器实际保存版本，当前人物标注已保存。", { exact: true }).waitFor();
      assert.equal(c.caseCommands.length, 1, "Read confirmation must not replay the write");
      await c.button("保存标注").click(); await c.page.getByText("人物标注没有未保存的修改。", { exact: true }).waitFor();
      assert.equal(c.caseCommands.length, 1);
    });
    await runCase("label-ensure", async c => {
      c.allow("POST", "/character-labels/ensure"); c.hold("POST", "/character-labels/ensure", "ensure"); await c.button("从角色圣经补齐").click();
      await c.committed("ensure"); await c.label().fill(""); await c.release("ensure");
      await c.page.getByText("已从当前剧角色资料补齐 1 位人物。没有明确职务的仅显示姓名，可手动补充。", { exact: true }).waitFor();
      assert.equal(await c.label().inputValue(), ""); const labels = (await c.read("/character-labels")).labels;
      assert.equal(labels.length, 2); assert.equal(labels.find(x => x.characterName === "林见星").subtitle, "初始人物说明");
      assert.equal(await c.page.locator('.assembly-character-label-row input[placeholder="职务或一句话简介"]').count(), 2);
    });
    await runCase("label-apply", async c => {
      c.allow("PATCH", "/character-labels/batch"); const checkbox = c.page.locator('.assembly-character-label-row input[type="checkbox"]').first(); await checkbox.check();
      await c.button("保存标注").click(); await c.page.getByText("已保存 1 条修改。点“应用到字幕”后重新生成字幕版成片即可看到名片。", { exact: true }).waitFor();
      c.allow("POST", "/subtitles/sync-character-labels"); c.hold("POST", "/subtitles/sync-character-labels", "apply");
      await c.cue().fill("未保存草稿"); await c.button("应用到字幕").click(); await c.committed("apply");
      const track = (await c.read("/subtitles")).track; assert.ok(track.cues.some(x => x.kind === "character"));
      assert.equal(track.cues.find(x => x.kind === "dialogue").text, "初始字幕");
      await c.cue().fill(""); await c.release("apply");
      await c.page.getByText("已把 1 条人物标注写入已保存字幕轨；当前未保存的字幕修改已保留，请先处理这些修改再生成成片。", { exact: true }).waitFor();
      assert.equal(await c.cue().inputValue(), ""); assert.equal(await c.button("保存字幕").isEnabled(), true);
    });
    for (const name of ["label-saved-timing", "label-draft-timing"]) {
      await runCase(name, async c => {
        c.allow("PATCH", "/character-labels/batch"); c.allow("POST", "/subtitles/sync-character-labels"); c.allow("PATCH", "/subtitles");
        await c.page.locator('.assembly-character-label-row input[type="checkbox"]').check();
        await c.button("应用到字幕").click();
        const cardRow = c.page.locator(".assembly-subtitle-cue.character");
        await cardRow.waitFor();
        const cardTime = cardRow.locator('input[type="number"]');
        const dialogueTime = c.page.locator('.assembly-subtitle-cue.dialogue input[type="number"]');
        await cardTime.nth(0).fill("0.5"); await cardTime.nth(1).fill("1.1");
        await dialogueTime.nth(0).fill("0.4"); await dialogueTime.nth(1).fill("1.4");
        const firstCard = (await c.read("/subtitles")).track.cues.find(x=>x.kind==="character");
        if (name === "label-saved-timing") {
          await c.button("保存字幕").click();
          await c.wait(async()=> (await c.read("/subtitles")).track.cues.find(x=>x.kind==="character")?.startMs===500,"Saved authored card timing");
        }
        await c.label().fill("更新后的人物身份");
        c.hold("POST", "/subtitles/sync-character-labels", "timing-apply");
        await c.button("应用到字幕").click(); await c.committed("timing-apply");
        if (name === "label-draft-timing") {
          // An edit made after backend commit must win over its late response too.
          await cardTime.nth(0).fill("0.6"); await cardTime.nth(1).fill("1.2");
        }
        await c.release("timing-apply");
        await c.wait(async()=>await c.button("应用到字幕").isEnabled(),"Apply response merged");
        const expectedStart=name==="label-saved-timing"?"0.5":"0.6";
        const expectedEnd=name==="label-saved-timing"?"1.1":"1.2";
        assert.equal(await cardTime.nth(0).inputValue(),expectedStart); assert.equal(await cardTime.nth(1).inputValue(),expectedEnd);
        assert.equal(await dialogueTime.nth(0).inputValue(),"0.4"); assert.equal(await dialogueTime.nth(1).inputValue(),"1.4");
        assert.equal(await cardRow.locator("textarea").inputValue(),"更新后的人物身份");
        if(name==="label-draft-timing")await c.button("保存字幕").click();
        await c.wait(async()=> (await c.read("/subtitles")).track.cues.find(x=>x.kind==="character")?.startMs===Number(expectedStart)*1000,"Applied timing persisted");
        const saved=(await c.read("/subtitles")).track;
        assert.equal(saved.cues.find(x=>x.kind==="character").id,firstCard.id);
        assert.equal(saved.cues.find(x=>x.kind==="character").endMs,Number(expectedEnd)*1000);
        assert.equal(saved.cues.find(x=>x.kind==="dialogue").startMs,400);
        assert.equal(saved.cues.find(x=>x.kind==="dialogue").endMs,1400);
      });
    }
    await runCase("label-generic-ensure", async c => {
      c.allow("POST", "/character-labels/ensure"); await c.button("从角色圣经补齐").click();
      await c.wait(async () => (await c.read("/character-labels")).labels.length === 2, "Generic cast seeded");
      await c.page.getByText("已从当前剧角色资料补齐 1 位人物。没有明确职务的仅显示姓名，可手动补充。", { exact: true }).waitFor();
      const labels = (await c.read("/character-labels")).labels;
      assert.deepEqual(labels.map(l => l.characterName), ["苏昭宁", "谢沉渊"]);
      assert.equal(labels[1].subtitle, "");
      c.allow("POST", "/subtitles/sync-character-labels"); await c.button("应用到字幕").click();
      await c.wait(async () => (await c.read("/subtitles")).track.cues.some(cue => cue.kind === "character" && cue.speaker === "谢沉渊" && cue.text === ""), "Name-only label persisted into subtitle track");
      await c.page.getByText("已把 1 条人物标注写入字幕轨，重新生成字幕版成片即可看到。", { exact: true }).waitFor();
      await c.page.locator(".assembly-character-labels").screenshot({ path: join(output, "generic-cast-panel.png") });
      c.allow("PATCH", "/subtitles"); c.allow("POST", "/subtitles/render"); await c.button("生成字幕版成片").click();
      await c.page.getByText("字幕版成片已提交成功，正在后台烧录，可离开本页继续其他工作。", { exact: true }).waitFor();
      const done = new Promise((ok, fail) => { const timer = setTimeout(() => fail(new Error("Name-only local render timed out")), 30000);
        const receive = message => { if (!message.tickSubtitles) return; clearTimeout(timer); server.off("message", receive);
          if (message.error) fail(new Error(message.error)); else ok(message.result); }; server.on("message", receive); });
      server.send({ tickSubtitles: true, assemblyId: c.fixture.assemblyId }); await done;
      await c.wait(async () => (await c.read("/subtitles")).track.status === "succeeded", "Name-only card actually rendered");
      const row = db.prepare("SELECT output_path,ass_path FROM assembly_subtitle_tracks WHERE assembly_id=?").get(c.fixture.assemblyId);
      assert(statSync(row.output_path).size > 1000); assert.match(readFileSync(row.ass_path, "utf8"), /谢沉渊/u);
    });
    await runCase("label-generic-add-edit-delete", async c => {
      c.allow("POST", "/character-labels");
      c.allow("PATCH", "/character-labels/batch");
      await c.button("新增人物").click(); await c.page.getByLabel("新增人物姓名", { exact: true }).fill("谢沉渊");
      await c.button("添加人物").click(); await c.page.getByText("人物已新增。可继续调整样式，再点“应用到字幕”。", { exact: true }).waitFor();
      const row = c.page.locator(".assembly-character-label-row").nth(1);
      await row.getByLabel("人物姓名", { exact: true }).fill("谢沉渊改名"); await row.locator('input[placeholder="职务或一句话简介"]').fill("摄政王");
      await row.locator('input[type="number"]').fill("4.2"); await row.locator("select").nth(1).selectOption("top-right");
      await c.button("保存标注").click(); await c.page.getByText("已保存 1 条修改。点“应用到字幕”后重新生成字幕版成片即可看到名片。", { exact: true }).waitFor();
      let labels = (await c.read("/character-labels")).labels;
      const added = labels.find(l => l.characterName === "谢沉渊改名");
      assert(added); assert.equal(added.subtitle, "摄政王"); assert.equal(added.holdMs, 4200); assert.equal(added.anchor, "top-right");
      await c.button("新增人物").click(); await c.page.getByLabel("新增人物姓名", { exact: true }).fill("谢沉渊改名");
      await c.button("添加人物").click(); await c.page.getByText("该人物已有标注，请编辑已有记录。", { exact: true }).waitFor(); await c.button("取消").click();
      c.allow("DELETE", "/character-labels/" + added.id); await row.getByRole("button", { name: "删除标注", exact: true }).click();
      await c.wait(async () => (await c.read("/character-labels")).labels.length === 1, "Deleted through actual backend");
      await c.page.getByText("人物标注已删除。点“应用到字幕”更新当前集的名片。", { exact: true }).waitFor();
    });
    await runCase("label-apply-unsaved", async c => {
      c.allow("PATCH", "/character-labels/batch"); c.allow("POST", "/subtitles/sync-character-labels");
      await c.label().fill("最新职务待保存"); await c.page.locator('.assembly-character-label-row input[type="checkbox"]').check();
      await c.cue().fill("未保存的对白修改"); await c.button("应用到字幕").click();
      await c.page.getByText("已把 1 条人物标注写入已保存字幕轨；当前未保存的字幕修改已保留，请先处理这些修改再生成成片。", { exact: true }).waitFor();
      assert.equal((await c.read("/character-labels")).labels[0].subtitle, "最新职务待保存");
      assert.equal(await c.cue().inputValue(), "未保存的对白修改");
      c.allow("PATCH", "/subtitles"); await c.button("保存字幕").click();
      await c.wait(async () => (await c.read("/subtitles")).track.cues.find(x => x.kind === "dialogue")?.text === "未保存的对白修改", "Dialogue draft and label both saved");
      assert((await c.read("/subtitles")).track.cues.some(x => x.kind === "character" && x.text === "最新职务待保存"));
    });
    for (const [name, title, styleId] of [["label-ancient-paper", "宣纸墨韵", "ink-scroll"], ["label-ancient-gold", "墨金诏令", "imperial-gold"]]) {
      await runCase(name, async c => {
        c.allow("PATCH", "/character-labels/batch"); c.allow("POST", "/subtitles/sync-character-labels");
        await c.page.locator('.assembly-character-label-row input[type="checkbox"]').check(); await c.label().fill("镇国侯嫡女");
        await c.button("整组使用" + title).click();
        assert.equal(await c.page.locator('.assembly-character-label-row select').first().inputValue(), styleId);
        await c.button("应用到字幕").click();
        await c.page.getByText("已把 1 条人物标注写入字幕轨，重新生成字幕版成片即可看到。", { exact: true }).waitFor();
        assert.equal((await c.read("/character-labels")).labels[0].styleId, styleId);
        const video = c.page.locator('.assembly-video-stage video');
        await video.evaluate(element => { element.pause(); element.currentTime = 1; });
        await c.wait(async () => await c.page.locator('.assembly-character-label.is-ancient svg').count() === 1, "Ancient live preview appears");
        await c.page.locator('.assembly-ancient-style-samples').screenshot({ path: join(output, name + '-samples.png') });
        await c.page.locator('.assembly-video-stage').screenshot({ path: join(output, name + '-player.png') });
        const polygons = c.page.locator('.assembly-character-label.is-ancient polygon');
        const held = await polygons.first().getAttribute('opacity'); await delay(100);
        assert.equal(await polygons.first().getAttribute('opacity'), held, "Paused card animation must stop");
        await video.evaluate(element => { element.currentTime = 0; });
        await c.wait(async () => await c.page.locator('.assembly-character-label.is-ancient').count() === 0, "Before cue start no premature nameplate");
        c.allow("POST", "/subtitles/render"); c.allow("PATCH", "/subtitles"); await c.button("生成字幕版成片").click();
        await c.page.getByText("字幕版成片已提交成功，正在后台烧录，可离开本页继续其他工作。", { exact: true }).waitFor();
        const done = new Promise((ok, fail) => { const timer = setTimeout(() => fail(new Error("Ancient native render timed out")), 30000);
          const receive = message => { if (!message.tickSubtitles) return; clearTimeout(timer); server.off("message", receive);
            if (message.error) fail(new Error(message.error)); else ok(message.result); }; server.on("message", receive); });
        server.send({ tickSubtitles: true, assemblyId: c.fixture.assemblyId }); await done;
        await c.wait(async () => (await c.read("/subtitles")).track.status === "succeeded", "Ancient nameplate rendered by native queue");
        const row = db.prepare("SELECT output_path,ass_path FROM assembly_subtitle_tracks WHERE assembly_id=?").get(c.fixture.assemblyId);
        assert(statSync(row.output_path).size > 1000); assert.match(readFileSync(row.ass_path, "utf8"), /\\p1/u);
        assert(readFileSync(row.ass_path, "utf8").includes("Character-" + styleId));
      });
    }
    await runCase("subtitle-autosave-changed", async c => {
      c.allow("PATCH", "/subtitles"); c.hold("PATCH", "/subtitles", "autosave"); await c.cue().fill("旧提交字幕"); await c.button("生成字幕版成片").click();
      await c.committed("autosave"); await c.cue().fill("最新草稿字幕"); await c.release("autosave");
      await c.page.getByText("保存期间字幕又有修改，已保留新修改；未提交烧录，请先保存后再生成成片。", { exact: true }).waitFor();
      assert.equal((await c.read("/subtitles")).track.status, "draft"); assert.equal(await c.cue().inputValue(), "最新草稿字幕");
      assert.equal(c.caseCommands.length, 1); await c.button("保存字幕").click();
      await c.wait(async () => (await c.read("/subtitles")).track.cues[0].text === "最新草稿字幕", "Latest autosave draft persisted");
    });
    await runCase("subtitle-real-render", async c => {
      c.allow("PATCH", "/subtitles"); c.allow("POST", "/subtitles/render"); await c.cue().fill("真正落档并烧录的字幕"); await c.button("生成字幕版成片").click();
      await c.page.getByText("字幕版成片已提交成功，正在后台烧录，可离开本页继续其他工作。", { exact: true }).waitFor();
      assert.equal((await c.read("/subtitles")).track.status, "queued"); assert.equal(c.caseCommands.length, 2);
      assert.equal(await c.cue().isEnabled(), false, "Actual queued work must remain locked");
      const acknowledgement = new Promise((ok, fail) => { const timer = setTimeout(() => fail(new Error("Local subtitle tick timed out")), 30000);
        const receive = message => { if (!message.tickSubtitles) return; clearTimeout(timer); server.off("message", receive);
          if (message.error) fail(new Error(message.error)); else ok(message.result); }; server.on("message", receive); });
      server.send({ tickSubtitles: true, assemblyId: c.fixture.assemblyId }); await acknowledgement;
      await c.wait(async () => (await c.read("/subtitles")).track.status === "succeeded", "Actual FFmpeg subtitle output");
      const row = db.prepare("SELECT output_path,srt_path FROM assembly_subtitle_tracks WHERE assembly_id=?").get(c.fixture.assemblyId);
      assert.ok(statSync(row.output_path).size > 1000); assert.match(readFileSync(row.srt_path, "utf8").replace(/\r?\n/gu, ""), /真正落档并烧录的字幕/);
      await c.wait(async () => await c.cue().isEnabled(), "UI unlocks after real render completion");
    });
    await runCase("recap-coalescing", async c => {
      c.hold("GET", "/recaps", "old-read"); await c.button("重新读取片头片尾").click(); await c.committed("old-read");
      c.allow("PATCH", "/recap-options"); c.hold("PATCH", "/recap-options", "patch");
      const bgm = c.page.locator('.assembly-recap-bgm input[type="checkbox"]').first(); await bgm.check(); await c.committed("patch");
      assert.equal((await c.read("/recaps")).includeBgm, true); await c.release("old-read"); await delay(250); assert.equal(await bgm.isChecked(), true);
      for (const value of ["-19", "-18", "-17", "-16"]) await c.page.locator('.assembly-recap-bgm input[type="range"]').fill(value);
      assert.equal(c.caseCommands.length, 1); await c.release("patch");
      await c.wait(async () => (await c.read("/recaps")).bgmVolumeDb === -16, "Coalesced latest volume persisted");
      // The independent GET can see the commit before route.fetch() has
      // delivered and recorded the second real PATCH response.
      await c.wait(async () => c.caseCommands.length >= 2, "Second real coalesced PATCH response recorded");
      assert.equal(c.caseCommands.length, 2); assert.equal(await bgm.isChecked(), true);
    });
    await runCase("recap-failure-leave", async c => {
      c.allow("PATCH", "/recap-options"); c.hold("PATCH", "/recap-options", "fail", true);
      const mode = c.page.getByLabel("正片 BGM 模式", { exact: true }); await mode.selectOption("custom");
      // A gateway 503 cannot prove non-submission to the browser. It must show
      // an unknown result, then reconcile with a real read without replaying.
      const feedback = c.page.getByText(/^设置保存失败，将重新读取实际配置：请求未收到完整回执，结果尚未确认。/);
      await feedback.waitFor(); assert.match(await feedback.textContent(), /系统不会自动重放/);
      await c.wait(async () => await mode.inputValue() === "default", "Failed request restored actual mode");
      assert.equal((await c.read("/recaps")).bgm.mode, "default"); assert.equal(c.caseCommands.length, 0);
      assert.equal(c.writeAttempts.length, 1); await delay(250); assert.equal(c.writeAttempts.length, 1, "Unknown write must not auto-replay");
      c.hold("PATCH", "/recap-options", "patch"); await mode.selectOption("custom");
      await c.committed("patch"); await c.page.locator('.assembly-recap-bgm input[type="checkbox"]').first().check();
      await c.page.evaluate(() => { location.hash = "#/profiles"; });
      await c.page.getByRole("heading", { name: "供应商组合", exact: true }).waitFor(); await c.release("patch");
      await c.wait(async () => { const value = await c.read("/recaps"); return value.includeBgm && value.bgm.mode === "custom"; }, "Captured old scope finishes after leaving");
      assert.equal(c.caseCommands.length, 2); assert.equal(c.writeAttempts.length, 3);
      assert.ok(await c.page.getByRole("heading", { name: "供应商组合", exact: true }).isVisible(), "Late old-scope completion must not leave the new page");
    });
    await runCase("save-route-switch", async c => {
      c.allow("PATCH", ""); c.hold("PATCH", "", "save"); await c.timeline().fill("444"); await c.button("保存剪辑").click(); await c.committed("save");
      await c.open(fixtures["protected-control"]); await c.release("save"); await delay(300);
      assert.equal(await c.timeline().inputValue(), "0", "Old command response changed the new assembly UI");
      assert.equal((await c.read("")).assembly.clips[0].sourceInMs, 444);
    });
    assert.deepEqual(immutable(), immutableBefore);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM media_work_runs WHERE status='running'").get().n, 0);
    assertReleaseSourceUnchanged(root, sourceFingerprint);
    result = { at: new Date().toISOString(), source: root, sourceFingerprint, directory, origin, productionTouched: false, externalRequestsDisabled: true,
      realBackendWrites: true, locallyAcknowledgedWrites: 0, sourceAndGenerationTablesUnchanged: true,
      passed: results.every(x => x.passed) && !errors.length && !denied.length, results, commands, denied, errors };
    writeFileSync(join(output, "result.json"), JSON.stringify(result, null, 2)); console.log(`REPORT ${join(output, "result.json")}`);
    assert.equal(result.passed, true, "Actual-backend UI acceptance failed; failures are preserved");
  } finally {
    await browser?.close(); db?.close();
    if (server?.exitCode === null) { const exited = new Promise(ok => server.once("exit", ok)); server.kill(); await exited; }
    writeFileSync(join(output, "server.log"), log);
    if (!result) writeFileSync(join(output, "failed.json"), JSON.stringify({ at: new Date().toISOString(), directory, error: "See command/server log" }, null, 2));
  }
}
