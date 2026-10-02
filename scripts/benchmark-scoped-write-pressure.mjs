// Sustained committed *relevant* writes, not a clock-only load. Cache correctness
// is checked against actual video source signatures; no job/provider is invoked.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

const arg = name => { const n = process.argv.indexOf(name); return n < 0 ? undefined : process.argv[n + 1]; };
const root = resolve(import.meta.dirname, "..");
assert.ok(arg("--out"), "Explicit evidence output required");
const output = resolve(arg("--out")), seconds = Number(arg("--seconds") ?? 30);
assert.ok(Number.isSafeInteger(seconds) && seconds >= 2 && seconds <= 3600, "2–3600 seconds per phase");
mkdirSync(resolve(output, ".."), { recursive: true });
const directory = mkdtempSync(join(tmpdir(), "starforge-scoped-pressure-"));
Object.assign(process.env, { KERNEL_DATA_DIR: directory, KERNEL_MEDIA_RESOURCE_DB: join(directory, "resources.sqlite"), NODE_ENV: "test",
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
globalThis.fetch = () => { throw new Error("No HTTP/model/platform request permitted in scoped pressure fixture"); };
const { db, run } = await import("../src/db.ts");
const { createDrama, createEpisode, createShot, getShot, createUploadedAsset } = await import("../src/domain.ts");
const { createAssetItem } = await import("../src/assets/asset-items.ts");
const { addShotAssetRef } = await import("../src/assets/shot-refs.ts");
const { videoSourceSignature } = await import("../src/shots/video-prompt-contract.ts");
const { videoReadDependencies } = await import("../src/pipeline/scheduling-dependencies.ts");
const { schedulingRead, schedulingYield } = await import("../src/pipeline/scheduling-reads.ts");
const { measureBackground, performanceSnapshot } = await import("../src/performance/metrics.ts");
const external = new DatabaseSync(join(directory, "kernel.sqlite"));
const hash = value => createHash("sha256").update(value).digest("hex");
const percentile = (numbers, p) => [...numbers].sort((a, b) => a - b)[Math.max(0, Math.ceil(numbers.length * p) - 1)] ?? 0;
const phases = [], heartbeats = [];
let lastPulse = performance.now(), pulse = setInterval(() => { const now = performance.now(); heartbeats.push(Math.max(0, now - lastPulse - 10)); lastPulse = now; }, 10);
let failure;
try {
  const drama = createDrama({ title: "持续相关写入隔离" }), other = createDrama({ title: "无关剧隔离" });
  const episode = createEpisode({ dramaId: drama.id, code: "PRESSURE", title: "主范围" });
  const otherEpisode = createEpisode({ dramaId: other.id, code: "OTHER", title: "保护范围" });
  const item = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "CONSOLE", entityName: "控制台", itemType: "prop-master", title: "共享控制台" });
  const imagePath = join(directory, "fixture-reference.png"); writeFileSync(imagePath, "fixture: signatures only, not visual quality evidence");
  const asset = createUploadedAsset({ dramaId: drama.id, kind: "image", mime: "image/png", path: imagePath, bytes: 50, sha256: "version-0" });
  run("UPDATE assets SET asset_item_id=? WHERE id=?", item.id, asset.id);
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", asset.id, item.id);
  const makeReads = (parent, count, mount) => Array.from({ length: count }, (_, i) => {
    const shot = createShot({ episodeId: parent.id, title: `压力镜${i}`, code: `SH${String(i + (mount ? 1 : 101)).padStart(3, "0")}` });
    if (mount) addShotAssetRef({ shotId: shot.id, itemId: item.id, role: "prop" });
    let work = 0, subscriptions = 0;
    return { id: shot.id, work: () => work, subscriptions: () => subscriptions,
      direct: () => videoSourceSignature(getShot(shot.id)),
      read: () => schedulingRead(`pressure:${shot.id}`, () => { work++; return videoSourceSignature(getShot(shot.id)); },
        () => { subscriptions++; return videoReadDependencies(shot.id); }) };
  });
  const affected = makeReads(episode, 40, true), sameDrama = makeReads(episode, 20, false), protectedReads = makeReads(otherEpisode, 20, false);
  const unrelatedShot = createShot({ episodeId: otherEpisode.id, code: "SH999", title: "无关进度写入" });
  const all = [...affected, ...sameDrama, ...protectedReads];
  const protection = () => hash(JSON.stringify({ shots: db.prepare("SELECT * FROM shots WHERE id<>? ORDER BY id").all(unrelatedShot.id),
    episodes: db.prepare("SELECT * FROM episodes ORDER BY id").all(), dramas: db.prepare("SELECT * FROM dramas ORDER BY id").all(),
    refs: db.prepare("SELECT * FROM shot_asset_refs ORDER BY id").all(), jobs: db.prepare("SELECT * FROM jobs ORDER BY id").all(),
    otherItems: db.prepare("SELECT * FROM asset_items WHERE id<>? ORDER BY id").all(item.id),
    otherAssets: db.prepare("SELECT * FROM assets WHERE id<>? ORDER BY id").all(asset.id) }));
  const protectedBefore = protection();
  for (const phase of ["unrelated-writes", "relevant-commits", "reapproval-batches"]) {
    let previous = all.map(read => read.read());
    const before = all.map(read => ({ work: read.work(), subscriptions: read.subscriptions() }));
    const timings = [], memories = [], heartbeatStart = heartbeats.length, started = performance.now(), cpu = process.cpuUsage();
    let rounds = 0, checks = 0, nextMemory = started;
    while (performance.now() - started < seconds * 1000) {
      external.exec("BEGIN");
      try {
        external.prepare("UPDATE shots SET title=? WHERE id=?").run(`无关进度${phase}-${rounds}`, unrelatedShot.id);
        if (phase !== "unrelated-writes") {
          // Multiple intermediate statuses/designs are one committed revision.
          // Readers must only see and recompute the final public state once.
          if (phase === "reapproval-batches") external.prepare("UPDATE asset_items SET status='draft',approved_asset_id=NULL WHERE id=?").run(item.id);
          for (let n = 0; n < 5; n++) external.prepare("UPDATE asset_items SET prompt=?,spec_json=? WHERE id=?")
            .run(`形制${phase}-${rounds}-${n}`, JSON.stringify({ fixedAttributes: `确认形制${rounds}-${n}` }), item.id);
          external.prepare("UPDATE assets SET sha256=? WHERE id=?").run(`${phase}-${rounds}`, asset.id);
          if (phase === "reapproval-batches") external.prepare("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?").run(asset.id, item.id);
        }
        external.exec("COMMIT");
      } catch (error) { external.exec("ROLLBACK"); throw error; }
      const yieldRound = schedulingYield(15), roundStart = performance.now();
      await measureBackground(`pressure-${phase}`, async () => {
        for (let i = 0; i < all.length; i++) {
          const current = all[i].read(); checks++;
          if (phase !== "unrelated-writes" && i < affected.length) assert.notEqual(current, previous[i], "Committed relevant change was hidden by cache");
          else assert.equal(current, previous[i], "Unrelated change altered source signature");
          assert.equal(all[i].read(), current); assert.equal(all[i].read(), current); checks += 2;
          previous[i] = current; const pending = yieldRound(); if (pending) await pending;
        }
      });
      // Rotate an independent uncached oracle. It is not counted as cache work.
      const oracle = rounds % all.length; assert.equal(previous[oracle], all[oracle].direct());
      timings.push(performance.now() - roundStart); rounds++;
      if (performance.now() >= nextMemory) { memories.push({ elapsedMs: performance.now() - started, ...process.memoryUsage() }); nextMemory += 5000; }
      await delay(100);
    }
    const durationMs = performance.now() - started, counts = all.map((read, i) => ({ id: read.id, work: read.work() - before[i].work,
      subscriptions: read.subscriptions() - before[i].subscriptions }));
    for (let i = 0; i < counts.length; i++) {
      assert.equal(counts[i].work, counts[i].subscriptions, "Dynamic subscription collection must only happen on actual miss");
      if (phase !== "unrelated-writes" && i < affected.length) assert.equal(counts[i].work, rounds, "Recompute once per committed dependency version, not per field/read");
      else assert.ok(counts[i].work <= Math.ceil(durationMs / 5000) + 1, "Unrelated writes caused more than legitimate external-file TTL rechecks");
    }
    assert.equal(protection(), protectedBefore, "Pressure reads mutated source data, mounts or created jobs");
    const resource = process.cpuUsage(cpu), phaseHeartbeats = heartbeats.slice(heartbeatStart);
    const detail = { phase, durationMs, rounds, readChecks: checks, affectedCount: affected.length,
      unaffectedCount: sameDrama.length + protectedReads.length, recomputations: counts.reduce((n, x) => n + x.work, 0),
      subscriptions: counts.reduce((n, x) => n + x.subscriptions, 0), maximumUnaffectedRecomputations: Math.max(...counts.slice(phase === "unrelated-writes" ? 0 : affected.length).map(x => x.work)),
      roundP95Ms: percentile(timings, .95), roundMaxMs: Math.max(...timings), heartbeatDelayP95Ms: percentile(phaseHeartbeats, .95),
      cpuMs: (resource.user + resource.system) / 1000, memories, counts };
    phases.push(detail); writeFileSync(output + ".progress.json", JSON.stringify({ at: new Date().toISOString(), directory, complete: false, phases }, null, 2));
    console.log(JSON.stringify({ phase, rounds, checks, recomputations: detail.recomputations, roundP95Ms: detail.roundP95Ms,
      maximumUnaffectedRecomputations: detail.maximumUnaffectedRecomputations }));
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get().n, 0);
} catch (error) { failure = String(error); throw error; }
finally {
  clearInterval(pulse); pulse = undefined;
  writeFileSync(output, JSON.stringify({ at: new Date().toISOString(), directory, source: root, passed: !failure, failure,
    productionTouched: false, externalCalls: 0, generatedJobs: db.prepare("SELECT COUNT(*) n FROM jobs").get().n,
    scope: "Real committed dependency mutations and signature reads, not real model recognition or hours-long production", phases,
    diagnostics: performanceSnapshot() }, null, 2));
  external.close(); db.close(); console.log(`REPORT ${output}`);
}
