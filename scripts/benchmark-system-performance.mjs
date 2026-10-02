// Sustained, scaled, actual HTTP measurements. Production is only opened by the
// native SQLite backup API in read-only mode; all fixtures/writes stay in Temp.
import assert from "node:assert/strict";
import { DatabaseSync, backup } from "node:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fork } from "node:child_process";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const arg = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const root = resolve(arg("--source") ?? join(import.meta.dirname, ".."));
const count = (name, fallback) => { const n = Number(arg(name) ?? fallback); assert(Number.isSafeInteger(n) && n > 0 && n <= 200000, name); return n; };
const hash = value => createHash("sha256").update(value).digest("hex");
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)];
const isolated = path => {
  const full = resolve(path), base = resolve(tmpdir());
  assert(full.startsWith(base + "/") || full.startsWith(base + "\\"), "Isolated data must be in OS Temp");
  assert.match(full.slice(base.length + 1), /^starforge-system-performance-[^/\\]+$/);
  return full;
};

if (arg("--child")) {
  const directory = isolated(arg("--data"));
  Object.assign(process.env, { NODE_ENV: "test", KERNEL_DATA_DIR: directory,
    KERNEL_MEDIA_RESOURCE_DB: join(directory, "resources.sqlite"), HOST: "127.0.0.1",
    KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0",
    KERNEL_JIMENG_AUTO_TAKEOVER: "0", KERNEL_SERVE_WEB: "1", KERNEL_WEB_DIST_DIR: join(root, "dist", "web") });
  // Even if a future startup path accidentally invokes a provider, do not send it.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    assert.equal(url.origin, `http://127.0.0.1:${process.env.PORT}`, "External fetch forbidden");
    return realFetch(input, init);
  };
  const { db } = await import(pathToFileURL(join(root, "src/db.ts")));
  if (arg("--child") === "prepare") {
    for (const [table, states] of [["jobs", "'queued','running'"], ["shot_video_edits", "'queued','running'"],
      ["assembly_renders", "'queued','running'"], ["assembly_subtitle_tracks", "'queued','running'"],
      ["assembly_recaps", "'queued','running'"]]) {
      assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE status IN (${states})`).get().n, 0, `Snapshot contains live ${table}`);
    }
    const { createDrama, createEpisode, createShot } = await import(pathToFileURL(join(root, "src/domain.ts")));
    const drama = createDrama({ title: "隔离性能负载 · 非生产素材" });
    const episode = createEpisode({ dramaId: drama.id, code: "PERF", title: "合成负载" });
    const shot = createShot({ episodeId: episode.id, code: "SH001", title: "合成历史" });
    const stamp = "2026-01-01T00:00:00.000Z";
    const jobs = count("--jobs", 50000), items = count("--items", 10000), runs = count("--runs", 20000);
    const job = db.prepare(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,
      input_json,status,cost_micros,created_at,finished_at) VALUES(?,?,?,?,?,'shot',?,?,?,?,?,?)`);
    const item = db.prepare(`INSERT INTO asset_items(id,drama_id,kind,category,entity_code,entity_name,item_type,uid,title,prompt,
      spec_json,status,created_at,updated_at) VALUES(?,?,'prop','关键道具',?,?,'prop-master',?,?,?,?,'draft',?,?)`);
    const observation = db.prepare(`INSERT INTO automation_run_observations(run_id,episode_id,drama_id,coverage,observation_version,
      run_scope,execution_mode,observed_at,status,delivered,finished_at) VALUES(?,?,?,'from-start',2,'production','end-to-end',?,'completed',1,?)`);
    const wait = db.prepare(`INSERT INTO automation_wait_observations(run_id,target_key,level,category,since_at,totals_json)
      VALUES(?,?,'shot','closed',?,?)`);
    const recovery = db.prepare(`INSERT INTO automation_recovery_observations(run_id,issue_key,input_version,first_seen_at,category,action,
      status,observed_at,resolved_at,resolution_evidence) VALUES(?,'fixture','v1',?,'technical','retry-original','resolved',?,?,'stage-advanced')`);
    db.exec("BEGIN");
    try {
      for (let i = 0; i < jobs; i++) job.run(`job_perf_${i}`, drama.id, ["text", "image", "video"][i % 3], `profile_perf_${i % 12}`,
        JSON.stringify({ label: `合成通道 ${i % 12}`, pricing: { currency: ["CNY", "USD", ""][i % 3] } }), shot.id,
        JSON.stringify({ prompt: "隔离历史输入".repeat(700) }), i % 7 === 0 ? "failed" : "succeeded", i % 5 ? 123450 : 0, stamp, stamp);
      for (let i = 0; i < items; i++) item.run(`ait_perf_${i}`, drama.id, `P${i}`, `道具${String(i).padStart(6, "0")}`,
        `PERF-${i}`, `合成道具 ${i}`, "资产描述".repeat(180), JSON.stringify({ description: "固定属性".repeat(120) }), stamp, stamp);
      for (let i = 0; i < runs; i++) {
        const id = `perf_run_${i}`; observation.run(id, episode.id, drama.id, stamp, stamp);
        for (let j = 0; j < 3; j++) wait.run(id, `shot:${j}`, stamp, JSON.stringify({ "provider-wait": 1500, processing: 800, "resource-wait": 100 }));
        recovery.run(id, stamp, stamp, stamp);
      }
      db.exec("CREATE TABLE benchmark_clock(id INTEGER PRIMARY KEY,version INTEGER NOT NULL); INSERT INTO benchmark_clock VALUES(1,0); COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    const realEpisode = db.prepare("SELECT episode_id id FROM episode_pipelines ORDER BY updated_at DESC LIMIT 1").get();
    const realShot = realEpisode && db.prepare("SELECT id FROM shots WHERE episode_id=? ORDER BY ord LIMIT 1").get(realEpisode.id);
    const metadata = { dramaId: drama.id, episodeId: realEpisode?.id ?? episode.id, shotId: realShot?.id ?? shot.id,
      fixture: { jobs, items, runs, waits: runs * 3 }, counts: Object.fromEntries(["jobs", "asset_items", "automation_run_observations"]
        .map(table => [table, db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n])) };
    writeFileSync(join(directory, "fixture.json"), JSON.stringify(metadata, null, 2));
    db.close(); process.send?.({ prepared: true }); process.disconnect?.();
  } else {
    let timer; const started = process.cpuUsage();
    process.on("message", message => {
      if (message.phase) {
        clearInterval(timer); timer = undefined;
        if (message.phase === "writes") timer = setInterval(() => db.prepare("UPDATE benchmark_clock SET version=version+1 WHERE id=1").run(), 200);
        process.send?.({ phase: message.phase });
      }
      if (message.measure) process.send?.({ measure: true, cpu: process.cpuUsage(started), memory: process.memoryUsage() });
    });
    await import(pathToFileURL(join(root, "src/server.ts")));
  }
} else {
  assert(arg("--db") || arg("--snapshot"), "Explicit read-only --db or prepared --snapshot required");
  assert(arg("--out"), "Explicit --out required");
  const directory = arg("--snapshot") ? isolated(arg("--snapshot")) : mkdtempSync(join(tmpdir(), "starforge-system-performance-"));
  const output = resolve(arg("--out")); mkdirSync(resolve(output, ".."), { recursive: true });
  const childArgs = mode => ["--child", mode, "--data", directory, "--source", root,
    ...["--jobs", "--items", "--runs"].flatMap(name => arg(name) ? [name, arg(name)] : [])];
  const launch = mode => fork(import.meta.filename, childArgs(mode), { cwd: root, windowsHide: true,
    env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const port = count("--port", 8921), seconds = count("--seconds", 45);
  await new Promise((ok, fail) => { const server = createServer(); server.once("error", fail); server.listen(port, "127.0.0.1", () => server.close(ok)); });
  if (!arg("--snapshot")) {
    const source = new DatabaseSync(resolve(arg("--db")), { readOnly: true });
    try { await backup(source, join(directory, "kernel.sqlite")); } finally { source.close(); }
    const preparation = launch("prepare"); let log = "";
    for (const stream of [preparation.stdout, preparation.stderr]) stream.on("data", x => log += x);
    await new Promise((ok, fail) => { preparation.once("error", fail); preparation.once("exit", code => code === 0 ? ok() : fail(new Error(log.slice(-4000)))); });
  }
  const fixture = JSON.parse(readFileSync(join(directory, "fixture.json"), "utf8"));
  const child = launch("serve"); let serverLog = "", report;
  for (const stream of [child.stdout, child.stderr]) stream.on("data", x => { serverLog = (serverLog + x).slice(-16000); });
  const base = `http://127.0.0.1:${port}`;
  const ipc = message => new Promise((ok, fail) => {
    const timer = setTimeout(() => { child.off("message", receive); fail(new Error("Measurement IPC timeout")); }, 10000);
    const receive = response => { if (response.phase === message.phase && message.phase || response.measure && message.measure) {
      clearTimeout(timer); child.off("message", receive); ok(response); } };
    child.on("message", receive); child.send(message);
  });
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      assert.equal(child.exitCode, null, serverLog);
      try { const response = await fetch(base + "/api/health", { signal: AbortSignal.timeout(1000) });
        const value = await response.json(); assert.deepEqual(value.runtime, {
          backgroundAutomationEnabled: false, distributionAutomationEnabled: false, jimengAutoTakeoverEnabled: false }); ready = true; break;
      } catch { await delay(200); }
    }
    assert(ready, serverLog);
    const database = new DatabaseSync(join(directory, "kernel.sqlite"), { readOnly: true });
    const snapshot = () => Object.fromEntries(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'benchmark_clock'").all()
      .map(({ name }) => {
        const quoted = `"${name.replaceAll('"', '""')}"`, columns = database.prepare(`PRAGMA table_info(${quoted})`).all();
        const primary = columns.filter(column => column.pk).sort((a, b) => a.pk - b.pk);
        const order = (primary.length ? primary : columns).map(column => `"${column.name.replaceAll('"', '""')}"`).join(",");
        return [name, hash(JSON.stringify(database.prepare(`SELECT * FROM ${quoted} ORDER BY ${order}`).all()))];
      }));
    const before = snapshot();
    const navigationMode = process.argv.includes("--legacy-nav") ? "legacy-comparison" : "current-ui";
    const branch = database.prepare("SELECT kind,category FROM asset_items WHERE drama_id=? GROUP BY kind,category ORDER BY COUNT(*) DESC LIMIT 1").get(fixture.dramaId);
    assert.ok(branch, "No navigation branch in private fixture");
    const navigationScope = new URLSearchParams({ dramaId: fixture.dramaId, kind: branch.kind, category: branch.category });
    const navigationPaths = navigationMode === "legacy-comparison"
      ? [["assetNavigation", `/api/asset-items?dramaId=${fixture.dramaId}&view=nav`]]
      : [["assetNavigationOverview", `/api/asset-items?dramaId=${fixture.dramaId}&view=nav-overview`],
        ["assetNavigationPage", `/api/asset-items?${navigationScope}&view=nav-page&page=0`]];
    const paths = [["health", "/api/health"], ["projects", "/api/dramas"], ["dashboard", `/api/dramas/${fixture.dramaId}/dashboard`],
      ["navigation", `/api/episodes/${fixture.episodeId}/nav`], ["pipeline", `/api/episodes/${fixture.episodeId}/pipeline?view=summary`],
      ["shot", `/api/shots/${fixture.shotId}`], ["assets", `/api/asset-items?dramaId=${fixture.dramaId}&view=summary&limit=60`],
      ...navigationPaths, ["history", "/api/jobs?view=summary&limit=300"],
      ["candidates", "/api/assemblies/candidates"], ["assemblies", "/api/assemblies"], ["subtitles", "/api/assembly-subtitles?view=summary&limit=100"],
      ["distribution", "/api/distribution/tasks"], ["jimeng", "/api/browser-automation/jimeng/tasks"],
      ["costs", "/api/costs"], ["automation", "/api/runtime/automation"],
      ["metrics", `/api/runtime/automation/metrics?dramaId=${fixture.dramaId}`], ["media", "/api/runtime/media-work"]];
    const phases = [];
    for (const phase of ["idle", "writes"]) {
      await ipc({ phase }); const samples = new Map(paths.map(([name]) => [name, []]));
      const started = Date.now(), cpuBefore = await ipc({ measure: true }); let rounds = 0;
      const memorySamples = [{ elapsedMs: 0, ...cpuBefore.memory }]; let nextMemorySample = started + 5000;
      while (Date.now() - started < seconds * 1000) {
        await Promise.all(paths.map(async ([name, path]) => {
          const start = performance.now(), response = await fetch(base + path, { signal: AbortSignal.timeout(30000) });
          const bytes = await response.arrayBuffer(); assert.equal(response.status, 200, name);
          samples.get(name).push({ ms: performance.now() - start, bytes: bytes.byteLength });
        })); rounds++;
        if (Date.now() >= nextMemorySample) {
          const observation = await ipc({ measure: true }); memorySamples.push({ elapsedMs: Date.now() - started, ...observation.memory });
          nextMemorySample = Date.now() + 5000;
        }
        await delay(150);
      }
      await ipc({ phase: "idle" }); const resource = await ipc({ measure: true });
      memorySamples.push({ elapsedMs: Date.now() - started, ...resource.memory });
      const diagnostics = await (await fetch(base + "/api/diagnostics/performance")).json();
      const result = { phase, durationMs: Date.now() - started, rounds,
        cpuMs: (resource.cpu.user + resource.cpu.system - cpuBefore.cpu.user - cpuBefore.cpu.system) / 1000,
        memory: resource.memory, memorySamples,
        memoryPeak: Object.fromEntries(Object.keys(resource.memory).map(name => [name, Math.max(...memorySamples.map(sample => sample[name]))])), diagnostics,
        routes: [...samples].map(([name, rows]) => ({ name, samples: rows.length, p50Ms: percentile(rows.map(x => x.ms), .5),
          p95Ms: percentile(rows.map(x => x.ms), .95), maxMs: Math.max(...rows.map(x => x.ms)), bytes: rows[0].bytes })) };
      phases.push(result);
      writeFileSync(output + ".progress.json", JSON.stringify({ at: new Date().toISOString(), directory, fixture, navigationMode, phases, complete: false }, null, 2));
      console.log(JSON.stringify({ phase, rounds, slowest: [...result.routes].sort((a, b) => b.p95Ms - a.p95Ms).slice(0, 5) }));
    }
    let browser;
    if (process.argv.includes("--browser")) {
      const { verifySystemPages } = await import("./verify-system-pages-browser.mjs");
      browser = await verifySystemPages({ origin: base, fixture, output: output.replace(/\.json$/, "-browser") });
    }
    let assemblyBrowser;
    if (process.argv.includes("--assembly-browser")) {
      const assemblyIds = database.prepare("SELECT id FROM assemblies ORDER BY created_at LIMIT 2").all().map(row => row.id);
      const { verifySystemAssemblyPages } = await import("./verify-system-assembly-browser.mjs");
      assemblyBrowser = await verifySystemAssemblyPages({ origin: base, assemblyIds, emptyDramaId: fixture.dramaId,
        output: output.replace(/\.json$/, "-assembly-browser"), onlyCases: arg("--assembly-cases")?.split(",") });
    }
    assert.deepEqual(snapshot(), before, "GET load changed business data"); database.close();
    report = { at: new Date().toISOString(), source: root, directory, fixture, navigationMode, productionReadOnly: true,
      externalCallsDisabled: true, businessTablesUnchanged: true, phases, browser, assemblyBrowser };
    writeFileSync(output, JSON.stringify(report, null, 2) + "\n"); console.log(`REPORT ${output}\nSNAPSHOT ${directory}`);
    if (assemblyBrowser) assert.equal(assemblyBrowser.passed, true, "Assembly browser acceptance failed; see preserved report");
  } finally {
    if (child.exitCode === null) { const exited = new Promise(ok => child.once("exit", ok)); child.kill(); await exited; }
    if (!report) writeFileSync(output + ".failed.json", JSON.stringify({ at: new Date().toISOString(), directory, serverLog }, null, 2));
  }
}
