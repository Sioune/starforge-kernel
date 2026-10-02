import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { serve } from "@hono/node-server";

const directory = mkdtempSync(join(tmpdir(), "starforge-delivery-chain-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, run, get } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { FFMPEG_EXECUTABLE } = await import("../system-tools.ts");
const { captureObservedProcess } = await import("../runtime/process-watchdog.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { getAssembly, getAssemblyRender, tickAssemblyRender } = await import("../assembly/assembly.ts");
const { getAssemblySubtitleTrack, tickAssemblySubtitleRender } = await import("../assembly/subtitles.ts");
const { startEpisodePipeline, getEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("./episode-pipeline.ts");
seedProfilesIfEmpty();
const adapter = getAdapter("codex-agent")!, original = adapter.run;
after(() => { adapter.run = original; db.close(); rmSync(directory, { recursive: true, force: true }); });

async function exerciseDeliveryChain(failureCodes: string[], requireIndependentCompletion = false) {
  const video = join(directory, "fixture.mp4");
  if (!existsSync(video)) await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=192x256:r=12:d=2",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:v", "libx264", "-c:a", "aac", "-shortest", video], { timeoutMs: 30_000 });
  const ids: string[] = [], seen = new Map<string, Set<string>>();
  let directorCalls = 0;
  let faultedAssembly: string | undefined, independentCompletedBeforeRecovery = false;
  const attemptsByAssembly = new Map<string, number>(), originalRunKeys = new Map<string, string>();
  const recovered = new Set<string>();
  adapter.run = async (_context, request) => {
    directorCalls++;
    const assemblyId = JSON.parse(request.prompt).assembly.id as string;
    faultedAssembly ??= assemblyId;
    const attempts = (attemptsByAssembly.get(assemblyId) ?? 0) + 1; attemptsByAssembly.set(assemblyId, attempts);
    if (assemblyId === faultedAssembly && attempts <= failureCodes.length)
      return { ok: false, error: { code: failureCodes[attempts - 1]!, message: "故障注入：原导演审核暂不可用", retryable: true } };
    return { ok: true, output: { kind: "text", text: JSON.stringify({ reply: "隔离测试：按指定建议进行轻微剪辑", severity: "info",
      reviewCoverage: { continuity: { checked: true, checkedClipCount: 2, checkedBoundaryCount: 1, summary: "两镜均检查" },
        paceAndRepetition: { checked: true, checkedClipCount: 2, summary: "检查节奏和重复" } },
      suggestions: [{ action: "trim", shotCode: "SH001", instruction: "保留主内容，去掉末尾200ms", parameters: { sourceInMs: 0, sourceOutMs: 1800, confidence: 0.99 } }],
    }) } };
  };
  for (let d = 0; d < 2; d++) {
    const drama = createDrama({ title: `交付链隔离${d}`, enginePreferences: { automationMode: "codex" } });
    for (let e = 0; e < 2; e++) {
      const episode = createEpisode({ dramaId: drama.id, code: `E0${e + 1}`, title: "端到端本地交付" });
      for (let s = 0; s < 2; s++) {
        const shot = createShot({ episodeId: episode.id, code: `SH00${s + 1}`, title: "动态测试画面", durationMs: 2000,
          specJson: JSON.stringify({ dialogue: [{ speaker: "角色", line: "测试字幕", startSec: 0.3, endSec: 1.3 }] }) });
        const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "video", mime: "video/mp4", path: video,
          bytes: statSync(video).size, sha256: `fixture-${shot.id}`, width: 192, height: 256, durationMs: 2000 });
        assert.equal(selectAsset(shot.id, asset.id), true);
      }
      startEpisodePipeline(episode.id, { executionMode: "end-to-end", autoReviewEnabled: false,
        includeRecap: false, includePreview: false, includeBgm: false, includeCharacterLabels: false });
      // Recovery checkpoint starts where external video collection has completed.
      run("UPDATE episode_pipelines SET stage='generate-videos' WHERE episode_id=?", episode.id);
      ids.push(episode.id); seen.set(episode.id, new Set());
    }
  }
  let pulseCount = 0;
  const pulse = setInterval(() => pulseCount++, 10);
  try {
    for (let round = 0; round < 90 && ids.some(id => !getEpisodePipeline(id, true)?.finalComplete); round++) {
      await tickEpisodePipelines("http://fixture.invalid");
      for (let n = 0; n < 6000 && getPipelineExecutionSnapshot().lanes.some(lane => lane.active); n++)
        await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active), "local pipeline tick must settle");
      for (const id of ids) {
        const view = getEpisodePipeline(id, true)!; seen.get(id)!.add(view.stage);
        assert.notEqual(view.status, "attention", JSON.stringify({ id, stage: view.stage, error: view.error }));
        const checkpoint = get<{ state_json: string }>("SELECT state_json FROM episode_pipelines WHERE episode_id=?", id)!;
        const state = JSON.parse(checkpoint.state_json);
        const issue = state.recoveryIssues?.[state.activeRecoveryKey];
        if (issue && failureCodes.includes(issue.code)) {
          assert.equal(view.stage, "director-review");
          assert.equal(issue.attempts.technical, attemptsByAssembly.get(state.assemblyId));
          assert.deepEqual({ content: issue.attempts.content, paid: issue.attempts.paid }, { content: 0, paid: 0 });
          const persisted = get<{ error_json: string }>("SELECT error_json FROM assembly_automation_runs WHERE run_key=?", state.directorRunKey)!;
          assert.equal(JSON.parse(persisted.error_json).code, issue.code);
          assert.equal(JSON.parse(persisted.error_json).retryable, true);
          if (originalRunKeys.has(id)) assert.equal(state.directorRunKey, originalRunKeys.get(id));
          else originalRunKeys.set(id, state.directorRunKey);
          // Let other dramas reach actual subtitle delivery while this original
          // director receipt remains in low-frequency backoff. Not just a lane count.
          const othersCompleted = ids.filter(other => other !== id).every(other => getEpisodePipeline(other, true)?.finalComplete);
          if (requireIndependentCompletion && othersCompleted) independentCompletedBeforeRecovery = true;
          if (!requireIndependentCompletion || issue.attempts.technical < failureCodes.length || othersCompleted) {
            issue.nextCheckAt = "2000-01-01T00:00:00Z";
            run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?", JSON.stringify(state), id);
          }
          recovered.add(id);
        }
        if (view.outputs.assemblyId && view.stage === "technical-trim")
          run("UPDATE assemblies SET canvas_width=192,canvas_height=256,fps=12 WHERE id=?", view.outputs.assemblyId);
      }
      await tickAssemblyRender(); await tickAssemblySubtitleRender();
    }
    assert.equal(directorCalls, 4 + failureCodes.length, "four directors plus only the original receipt's technical retries, no repeated editing");
    assert.equal(recovered.size, 1);
    if (requireIndependentCompletion) assert.equal(independentCompletedBeforeRecovery, true);
    for (const id of ids) {
      const view = getEpisodePipeline(id, true)!;
      assert.equal(view.status, "completed", JSON.stringify({ stage: view.stage, error: view.error }));
      assert.equal(view.finalComplete, true); assert.equal(view.partialCompletion, false);
      assert.equal(view.outputs.directorApplied, 1);
      assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM assembly_automation_runs WHERE assembly_id=?", view.outputs.assemblyId)!.n, 1,
        "technical recovery keeps the same director run key");
      const assembly = getAssembly(view.outputs.assemblyId!)!;
      assert.equal(assembly.clips.length, 2); assert.equal(assembly.clips[0].sourceOutMs, 1800);
      assert.equal(assembly.qc?.ok, true);
      const master = getAssemblyRender(view.outputs.masterRenderId!)!;
      const subtitle = getAssemblySubtitleTrack(assembly.id)!;
      assert.equal(master.status, "succeeded"); assert.equal(subtitle.status, "succeeded");
      assert.equal(subtitle.stale, false); assert.equal(subtitle.files.video, true);
      assert.equal(subtitle.cues.length, 2); assert.ok(statSync(master.outputPath!).size > 1000);
      assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE drama_id=?", assembly.dramaId)!.n, 0,
        "assembled recovered videos never create new paid jobs");
      for (const stage of ["technical-trim", "director-review", "assembly-qc", "render-master", "generate-subtitles", "render-subtitles", "delivery-qc"])
        assert.ok(seen.get(id)!.has(stage), stage);
    }
    assert.ok(pulseCount > 20, "media operations keep event loop responsive");
    return { episodes: ids.length, directorCalls, restoredDirectors: recovered.size, originalRunKeys: [...originalRunKeys.values()],
      independentCompletedBeforeRecovery, pulseCount };
  } finally { clearInterval(pulse); }
}

test("两剧两集从已回收视频自动汇聚，真实总装/导演建议/母版/字幕/交付QC全部完成", { timeout: 180_000 }, async () => {
  await exerciseDeliveryChain(["CODEX_TIMEOUT"]);
});

test("一部剧原导演连续超时/限流/截断时其他三集交付，原键恢复后只应用一次且全部通过交付QC", { timeout: 180_000 }, async () => {
  await exerciseDeliveryChain(["CODEX_TIMEOUT", "HTTP_429", "OUTPUT_TRUNCATED"], true);
});

// Explicit private soak only; never lengthen the ordinary release regression or
// turn simulated director answers into a real-model effectiveness claim.
const soakSeconds = Number(process.env.STARFORGE_DELIVERY_SOAK_SECONDS ?? 0);
if (soakSeconds) {
  assert.ok(Number.isInteger(soakSeconds) && soakSeconds >= 10 && soakSeconds <= 7200);
  assert.ok(process.env.STARFORGE_DELIVERY_SOAK_OUT, "Explicit private evidence path required");
  test("持续多剧后段交付：真实母版字幕、连续导演技术故障、原键恢复与HTTP共同运行", { timeout: (soakSeconds + 240) * 1000 }, async t => {
    const { api } = await import("../api.ts");
    const { mediaResourceSnapshot } = await import("../runtime/media-resource-budget.ts");
    let listen!: () => void; const ready = new Promise<void>(resolve => { listen = resolve; });
    const server = serve({ fetch: api.fetch, hostname: "127.0.0.1", port: 0 }, listen); await ready;
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`, fetchBefore = globalThis.fetch;
    const started = Date.now(), cpuBefore = process.cpuUsage(), rounds: unknown[] = [], reads: number[] = [], memory: unknown[] = [];
    const failures: string[] = []; let reading = true, externalAttempts = 0, peakUsed = 0;
    globalThis.fetch = (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.origin !== origin) { externalAttempts++; throw new Error("Private delivery soak forbids model/platform calls"); }
      return fetchBefore(input, init);
    };
    const paths = ["/health", "/runtime/media-work", "/diagnostics/performance", "/runtime/automation"];
    const reader = (async () => {
      while (reading) {
        const at = performance.now();
        try {
          const response = await fetch(origin + paths[reads.length % paths.length], { signal: AbortSignal.timeout(5000) });
          assert.equal(response.status, 200); assert.equal((await response.json() as { ok: boolean }).ok, true);
          reads.push(performance.now() - at); const state = mediaResourceSnapshot(); peakUsed = Math.max(peakUsed, state.used);
          assert.ok(state.used <= state.limit, JSON.stringify(state));
        } catch (error) { failures.push(String(error)); }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    })();
    try {
      do {
        const result = await exerciseDeliveryChain(["CODEX_TIMEOUT", "HTTP_429", "OUTPUT_TRUNCATED"], true);
        rounds.push({ elapsedMs: Date.now() - started, ...result }); memory.push({ elapsedMs: Date.now() - started, ...process.memoryUsage() });
        assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs")!.n, 0);
        assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM episode_pipelines WHERE status<>'completed'")!.n, 0);
        assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM media_work_runs WHERE status='running'")!.n, 0);
        assert.equal(mediaResourceSnapshot().used, 0);
        console.log(JSON.stringify({ deliverySoak: true, rounds: rounds.length, episodes: rounds.length * 4, elapsedMs: Date.now() - started }));
        await new Promise(resolve => setTimeout(resolve, 250));
      } while (Date.now() - started < soakSeconds * 1000);
    } catch (error) { failures.push(`Delivery chain: ${String(error)}`); }
    finally {
      reading = false; await reader; globalThis.fetch = fetchBefore;
      if ("closeAllConnections" in server) server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    const sorted = [...reads].sort((a, b) => a - b), p95Ms = sorted[Math.ceil(sorted.length * .95) - 1]!;
    const report = { at: new Date().toISOString(), directory, durationMs: Date.now() - started, requestedSeconds: soakSeconds,
      productionTouched: false, externalAttempts, generatedJobs: 0, directorOutputSubstituted: true, actualMediaExecution: true,
      rounds, deliveredEpisodes: rounds.length * 4, apiReads: reads.length, apiP95Ms: p95Ms, apiMaxMs: sorted.at(-1),
      peakMediaUnits: peakUsed, cpu: process.cpuUsage(cpuBefore), memory, failures,
      passed: !externalAttempts && !failures.length && p95Ms < 300 && rounds.length >= 2 };
    writeFileSync(process.env.STARFORGE_DELIVERY_SOAK_OUT!, JSON.stringify(report, null, 2) + "\n");
    assert.deepEqual(failures, []); assert.equal(externalAttempts, 0); assert.ok(report.passed, JSON.stringify({ p95Ms, rounds: rounds.length }));
    t.diagnostic(JSON.stringify({ episodes: report.deliveredEpisodes, durationMs: report.durationMs, apiP95Ms: p95Ms }));
  });
}
