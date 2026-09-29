import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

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

test("两剧两集从已回收视频自动汇聚，真实总装/导演建议/母版/字幕/交付QC全部完成", { timeout: 180_000 }, async () => {
  const video = join(directory, "fixture.mp4");
  await captureObservedProcess(FFMPEG_EXECUTABLE, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=192x256:r=12:d=2",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:v", "libx264", "-c:a", "aac", "-shortest", video], { timeoutMs: 30_000 });
  const ids: string[] = [], seen = new Map<string, Set<string>>();
  let directorCalls = 0;
  const recovered = new Set<string>();
  adapter.run = async () => {
    directorCalls++;
    if (directorCalls === 1) return { ok: false, error: { code: "CODEX_TIMEOUT", message: "故障注入：导演审核超时", retryable: true } };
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
        if (issue?.code === "CODEX_TIMEOUT") {
          assert.equal(view.stage, "director-review");
          assert.deepEqual(issue.attempts, { technical: 1, content: 0, paid: 0 });
          const persisted = get<{ error_json: string }>("SELECT error_json FROM assembly_automation_runs WHERE run_key=?", state.directorRunKey)!;
          assert.equal(JSON.parse(persisted.error_json).code, "CODEX_TIMEOUT");
          assert.equal(JSON.parse(persisted.error_json).retryable, true);
          issue.nextCheckAt = "2000-01-01T00:00:00Z";
          run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?", JSON.stringify(state), id);
          recovered.add(id);
        }
        if (view.outputs.assemblyId && view.stage === "technical-trim")
          run("UPDATE assemblies SET canvas_width=192,canvas_height=256,fps=12 WHERE id=?", view.outputs.assemblyId);
      }
      await tickAssemblyRender(); await tickAssemblySubtitleRender();
    }
    assert.equal(directorCalls, 5, "four directors plus one retry of the failed review, no repeated editing");
    assert.equal(recovered.size, 1);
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
  } finally { clearInterval(pulse); }
});
