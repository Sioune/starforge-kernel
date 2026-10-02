// Real durable audit jobs and worker/account scheduling. The model is deliberately
// substituted; this does not measure real recognition, token cost or platform SLA.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

const arg = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
assert.ok(arg("--out"), "Explicit evidence output required");
const source = resolve(import.meta.dirname, ".."), output = resolve(arg("--out"));
// All application imports happen only after private runtime paths are configured.
mkdirSync(dirname(output), { recursive: true });
const directory = mkdtempSync(join(tmpdir(), "starforge-review-queue-evidence-"));
Object.assign(process.env, { KERNEL_DATA_DIR: directory, KERNEL_MEDIA_RESOURCE_DB: join(directory, "resources.sqlite"), NODE_ENV: "test",
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
let externalCalls = 0;
globalThis.fetch = () => { externalCalls++; throw new Error("No external request allowed in review queue verification"); };
const load = path => import(pathToFileURL(join(source, path)).href);
const { db, all, get, run, toJson } = await load("src/db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, createUploadedAsset, getShot, selectAsset } = await load("src/domain.ts");
const { createAssetItem } = await load("src/assets/asset-items.ts");
const { addShotAssetRef } = await load("src/assets/shot-refs.ts");
const { upsertProfile } = await load("src/providers/registry.ts");
const { getAdapter } = await load("src/providers/adapters/index.ts");
const { createJob, tick, configureWorkerLaneCapacity } = await load("src/engine/runner.ts");
const { videoSourceSignature } = await load("src/shots/video-prompt-contract.ts");
const { videoPromptAuditTask, tickVideoPromptAudits } = await load("src/shots/video-prompt-audit.ts");
const { performanceSnapshot } = await load("src/performance/metrics.ts");
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)] ?? 0;
const auditPredicate = "json_extract(input_json,'$.options.taskRole')='video-prompt-audit'";
const countAudits = () => get(`SELECT COUNT(*) n FROM jobs WHERE ${auditPredicate}`).n;
const phases = [], modelCalls = [], started = performance.now(), cpu = process.cpuUsage();
const profileId = "text-isolated-review-queue", adapter = getAdapter("codex-agent");
assert.ok(adapter?.run);
const originalRun = adapter.run;
let active = 0, peakActive = 0, failure, external;
adapter.run = async (ctx, request) => {
  assert.equal(ctx.profile.id, profileId);
  assert.equal(request.options?.taskRole, "video-prompt-audit");
  active++; peakActive = Math.max(active, peakActive);
  const callStarted = performance.now();
  try {
    await delay(10); // Controlled substitution, not a real provider duration.
    modelCalls.push({ id: ctx.jobId, requestBytes: Buffer.byteLength(request.prompt, "utf8"),
      references: request.referenceImages?.length ?? 0, syntheticExecutionMs: performance.now() - callStarted });
    return { ok: true, output: { kind: "text", text: toJson({ status: "pass", score: 100, issues: [], warnings: [], feedback: "", findings: [] }) },
      meta: { modelSubstituted: true } };
  } finally { active--; }
};
try {
  upsertProfile({ id: profileId, label: "隔离审核队列替身", capability: "text", adapter: "codex-agent", config: {
    accountConcurrency: 2, accountConcurrencyKey: "isolated-review-queue" }, features: { supportsVision: true } });
  configureWorkerLaneCapacity({ "codex-analysis": 4 });
  const first = createDrama({ title: "共享参考重审负载", enginePreferences: { automationMode: "codex" } });
  const second = createDrama({ title: "不相关并行范围", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: first.id, code: "E01", title: "队列验证" });
  const otherEpisode = createEpisode({ dramaId: second.id, code: "E01", title: "保护范围" });
  const shared = createAssetItem({ dramaId: first.id, kind: "prop", entityCode: "QUEUE-CONSOLE", entityName: "控制台",
    itemType: "prop-master", title: "共享控制台" });
  const imagePath = join(directory, "shared-reference.png");
  writeFileSync(imagePath, "fixture-not-visual-quality-evidence");
  const image = createUploadedAsset({ dramaId: first.id, kind: "image", mime: "image/png", path: imagePath, bytes: 34, sha256: "shared-v0" });
  run("UPDATE assets SET asset_item_id=? WHERE id=?", shared.id, image.id);
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", image.id, shared.id);
  const prompt = "【0-3秒｜查看】她看向控制台。\n【3-7秒｜操作】她按下按钮。\n【7-10秒｜确认】她松开手，指示灯保持亮起。";
  const writerFixture = id => {
    const created = createJob({ capability: "text", targetType: "shot", targetId: id, profileId,
      request: { prompt: "Pre-existing writer fixture, never sent to the model", options: { taskRole: "video-prompt-writing",
        videoSourceSignature: videoSourceSignature(getShot(id)) } } });
    assert.ok(created.ok, JSON.stringify(created));
    run("UPDATE jobs SET status='succeeded',output_json=?,finished_at=? WHERE id=?", toJson({ kind: "text", text: toJson({ prompt }) }), new Date().toISOString(), created.job.id);
    return created.job.id;
  };
  const make = (parent, number, mount) => Array.from({ length: number }, (_, i) => {
    const shot = createShot({ episodeId: parent.id, code: `SH${String(i + (mount ? 1 : 101)).padStart(3, "0")}`,
      title: "控制台操作", durationMs: 10000, prompt: "她查看控制台并按下按钮。",
      specJson: toJson({ firstFrame: "她站在控制台前", lastFrame: "指示灯亮起", camera: "固定中景" }) });
    const path = join(directory, `${shot.id}.png`); writeFileSync(path, "fixture-only");
    const keyframe = createShotAsset({ dramaId: parent.dramaId, shotId: shot.id, kind: "image", mime: "image/png", path, bytes: 12, sha256: shot.id });
    selectAsset(shot.id, keyframe.id);
    if (mount) addShotAssetRef({ shotId: shot.id, itemId: shared.id, role: "prop" });
    return { id: shot.id, parentId: writerFixture(shot.id) };
  });
  const affected = make(episode, 60, true), sameDrama = make(episode, 20, false), otherDrama = make(otherEpisode, 20, false);
  const scopes = [...affected, ...sameDrama, ...otherDrama], unaffected = [...sameDrama, ...otherDrama];
  const unrelated = createShot({ episodeId: otherEpisode.id, code: "SH999", title: "仅更新进度" });
  const sourceGuard = () => hash({ shots: all("SELECT * FROM shots WHERE id<>? ORDER BY id", unrelated.id),
    assets: all("SELECT * FROM assets WHERE id<>? ORDER BY id", image.id),
    refs: all("SELECT * FROM shot_asset_refs ORDER BY id"), items: all("SELECT * FROM asset_items WHERE id<>? ORDER BY id", shared.id),
    pipelines: all("SELECT * FROM episode_pipelines ORDER BY id"),
    // This explicit audit-only harness never starts a pipeline, so the lazy child
    // table may legitimately not exist. Creating it during reads would be wrong.
    children: get("SELECT name FROM sqlite_master WHERE type='table' AND name='episode_shot_pipelines'")
      ? all("SELECT * FROM episode_shot_pipelines ORDER BY id") : null });
  const beforeSources = sourceGuard();
  const auditAll = () => scopes.map(({ parentId, id }) => videoPromptAuditTask(parentId, id, prompt, profileId));
  const drain = async () => {
    const queueStarted = performance.now(); let executions = 0;
    while (get(`SELECT COUNT(*) n FROM jobs WHERE ${auditPredicate} AND status IN ('queued','running')`).n) {
      assert.ok(performance.now() - queueStarted < 60000, "Audit queue did not drain");
      const results = await Promise.all(Array.from({ length: 4 }, () => tick(() => {}, "codex-analysis")));
      executions += results.filter(result => result.did && result.status === "succeeded").length;
      assert.ok(results.some(result => result.did), JSON.stringify(results));
    }
    tickVideoPromptAudits();
    for (const result of auditAll()) {
      assert.equal(result.status, "completed", JSON.stringify(result));
      assert.equal(result.review?.status, "pass", "Terminal skipped/obsolete audits must not count as successful convergence");
    }
    return { executions, elapsedMs: performance.now() - queueStarted };
  };
  let begin = performance.now(); auditAll();
  assert.equal(countAudits(), 100);
  const baselineDrain = await drain();
  assert.equal(baselineDrain.executions, 100);
  phases.push({ phase: "baseline-real-audit-queue", audits: countAudits(), ...baselineDrain, totalMs: performance.now() - begin });
  const unaffectedGuard = () => hash(unaffected.map(({ id }) => all("SELECT * FROM jobs WHERE target_id=? ORDER BY id", id)));
  const protectedJobs = unaffectedGuard();
  external = new DatabaseSync(join(directory, "kernel.sqlite"));
  begin = performance.now(); const beforeCount = countAudits(), beforeCalls = modelCalls.length;
  for (let n = 0; n < 20; n++) {
    external.prepare("UPDATE shots SET title=? WHERE id=?").run(`不相关进度${n}`, unrelated.id);
    for (const result of auditAll()) assert.equal(result.status, "completed");
    tickVideoPromptAudits();
  }
  assert.equal(countAudits(), beforeCount); assert.equal(modelCalls.length, beforeCalls);
  assert.equal(unaffectedGuard(), protectedJobs);
  phases.push({ phase: "unrelated-commits", batches: 20, reads: 2000, newAudits: 0, newModelCalls: 0, elapsedMs: performance.now() - begin });
  for (const phase of ["reference-byte-version", "reapproval-batch", "second-reference-version"]) {
    begin = performance.now(); const countBefore = countAudits(), callsBefore = modelCalls.length;
    external.exec("BEGIN");
    if (phase === "reapproval-batch") external.prepare("UPDATE asset_items SET status='draft',approved_asset_id=NULL WHERE id=?").run(shared.id);
    for (let n = 0; n < 6; n++) external.prepare("UPDATE asset_items SET prompt=?,spec_json=? WHERE id=?")
      .run(`${phase} intermediate ${n}`, toJson({ fixedAttributes: `形制${phase}-${n}` }), shared.id);
    external.prepare("UPDATE assets SET sha256=? WHERE id=?").run(phase, image.id);
    external.prepare("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?").run(image.id, shared.id);
    external.exec("COMMIT");
    // A changed source requires a new writer snapshot, not re-auditing an
    // obsolete writer and mistaking its terminal retirement for a pass.
    // Writing is still a fixture here; the pipeline integration test executes it.
    for (const scope of affected) scope.parentId = writerFixture(scope.id);
    const enqueueStarted = performance.now();
    for (let pass = 0; pass < 10; pass++) auditAll();
    const enqueueMs = performance.now() - enqueueStarted;
    assert.equal(countAudits() - countBefore, 60, "One committed revision should queue exactly one audit per actual dependency");
    assert.equal(get(`SELECT COUNT(*) n FROM jobs WHERE ${auditPredicate} AND status='queued'`).n, 60);
    assert.equal(get(`SELECT MAX(n) n FROM (SELECT COUNT(*) n FROM jobs WHERE ${auditPredicate} AND status IN ('queued','running') GROUP BY target_id)`).n, 1);
    assert.equal(unaffectedGuard(), protectedJobs, "Unrelated audit history changed");
    const drained = await drain();
    assert.equal(drained.executions, 60); assert.equal(modelCalls.length - callsBefore, 60);
    assert.equal(countAudits() - countBefore, 60, "Audit convergence or polling duplicated jobs");
    assert.equal(unaffectedGuard(), protectedJobs);
    phases.push({ phase, intermediateChanges: 6, repeatedReads: 1000, newAudits: 60, newModelCalls: 60,
      enqueueMs, ...drained, totalMs: performance.now() - begin });
  }
  assert.equal(countAudits(), 280); assert.equal(modelCalls.length, 280);
  assert.equal(sourceGuard(), beforeSources); assert.equal(externalCalls, 0);
  assert.equal(get("SELECT COUNT(*) n FROM jobs WHERE capability IN ('image','video')").n, 0);
  assert.equal(get("SELECT COUNT(*) n FROM jobs WHERE status IN ('queued','running','failed','cancelled')").n, 0);
  assert.equal(get("SELECT COUNT(*) n FROM provider_account_leases").n, 0);
  assert.ok(peakActive <= 2, "Shared provider account capacity was exceeded");
} catch (error) { failure = error instanceof Error ? error.stack : String(error); process.exitCode = 1; }
finally {
  adapter.run = originalRun;
  const resources = process.cpuUsage(cpu);
  const completed = all(`SELECT created_at,started_at,finished_at,cost_micros FROM jobs WHERE ${auditPredicate} AND status='succeeded'`);
  const waitMs = completed.map(row => Date.parse(row.started_at) - Date.parse(row.created_at));
  const report = { at: new Date().toISOString(), source, directory, passed: !failure, failure,
    productionTouched: false, externalCalls, modelOutputSubstituted: true, writerFixtureSubstituted: true,
    approvalFixtureSubstituted: true, generatedImageOrVideoJobs: 0, actualAuditJobs: countAudits(), actualWorkerModelCalls: modelCalls.length,
    syntheticModelLatencyMs: 10, peakAccountExecutions: peakActive, durationMs: performance.now() - started,
    cpuMs: (resources.user + resources.system) / 1000, memory: process.memoryUsage(),
    queueWaitP95Ms: percentile(waitMs, .95), queueWaitMaxMs: Math.max(0, ...waitMs),
    requestTextBytes: modelCalls.reduce((n, call) => n + call.requestBytes, 0),
    maximumRequestTextBytes: Math.max(0, ...modelCalls.map(call => call.requestBytes)), phases, diagnostics: performanceSnapshot(),
    scope: "Actual durable video audit job queue, input version checks and account worker execution. Not a real model outcome, token billing, full pipeline invalidation or production load test." };
  writeFileSync(output, JSON.stringify(report, null, 2));
  external?.close(); db.close();
  console.log(JSON.stringify({ passed: report.passed, failure, actualAuditJobs: report.actualAuditJobs,
    modelCalls: report.actualWorkerModelCalls, phases: report.phases, report: output }));
}
