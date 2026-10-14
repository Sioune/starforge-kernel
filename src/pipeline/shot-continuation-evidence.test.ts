import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-continuation-evidence-"));
process.env.KERNEL_DATA_DIR = directory;
process.env.KERNEL_MEDIA_RESOURCE_DB = join(directory, "resources.sqlite");
const { db, all, get, run, newId, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot } = await import("../domain.ts");
const { createJob, getJobExecution } = await import("../engine/runner.ts");
const { assetDiscoveryInput, assetDiscoveryRequest } = await import("../assets/runtime-asset-discovery.ts");
const { seedProfilesIfEmpty } = await import("../providers/seed.ts");
const { startEpisodePipeline, getEpisodePipeline, reconcileAutomaticShotContinuations, tickEpisodePipelines } = await import("./episode-pipeline.ts");
seedProfilesIfEmpty();
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

for (const mode of ["keyframe-gated", "end-to-end"] as const)
for (const evidence of ["cancelled", "missing", "foreign-run", "foreign-child", "foreign-input"] as const)
test(`${mode}: signature drift without a resumable original discovery cannot wake only the parent (${evidence})`, async () => {
  run("UPDATE episode_pipelines SET status='paused'");
  const drama = createDrama({ title: "停点证据" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "原检查点" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "空景", prompt: "室内空景。" });
  startEpisodePipeline(episode.id, { executionMode: mode, textProfileId: "text-codex-local", autoReviewEnabled: false });
  run("UPDATE episode_pipelines SET state_json=? WHERE episode_id=?", toJson({ shotSchedulerVersion: 1 }), episode.id);
  getEpisodePipeline(episode.id);
  const parent = get<any>("SELECT * FROM episode_pipelines WHERE episode_id=?", episode.id)!;
  const childId = newId("spipe"), input = assetDiscoveryInput(shot.id, "完整清点", "inventory");
  const owner = { pipelineId: parent.id, runId: evidence === "foreign-run" ? "different-run" : parent.run_id,
    shotNodeId: evidence === "foreign-child" ? "different-child" : childId };
  const request = assetDiscoveryRequest(input);
  const created = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: "text-codex-local",
    request: { ...request, options: { ...request.options, pipelineOwner: owner } } });
  assert.ok(created.ok);
  run("UPDATE jobs SET status=?,finished_at=? WHERE id=?", evidence === "cancelled" ? "cancelled" : "failed",
    "2026-01-01T00:00:01.000Z", created.job.id);
  const job = getJobExecution(created.job.id)!.job;
  const blockedSignature = "0".repeat(64), key = `prepare-assets:${shot.id}:blocked`;
  const state = { activeAction: "asset-discovery", activeTargetId: shot.id,
    assetDiscovery: { input: evidence === "foreign-input" ? { ...input, shotId: "different-shot" } : input },
    blockedInputSignature: blockedSignature, blockedJobReceipt: { jobId: created.job.id,
      signature: createHash("sha256").update(toJson([job.status, job.finishedAt, job.output, job.error])).digest("hex") },
    retryAttempts: { original: { technical: 2, content: 1, paid: 0 } }, keyframeRounds: {}, activeRecoveryKey: key,
    recoveryIssues: { [key]: { key, runId: parent.run_id, inputVersion: blockedSignature, code: "ASSET_DISCOVERY_FAILED",
      category: "decision", action: "request-decision", status: "needs_decision", attempts: { technical: 2, content: 1, paid: 0 } } } };
  const error = toJson({ code: "ASSET_DISCOVERY_FAILED", message: "原清点停点需要决定" });
  run(`INSERT INTO episode_shot_pipelines
    (id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,error_json,created_at,updated_at)
    VALUES(?,?,?,?,?,'attention','prepare-assets',?,?,?,?,?,?,?,?)`, childId, parent.id, shot.id, episode.id, parent.run_id,
    parent.config_json, toJson(state), evidence === "missing" ? newId("missing") : created.job.id, 20, "原停点", error,
    "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:02.000Z");
  run("UPDATE episode_pipelines SET status='attention',stage='prepare-assets',state_json=?,error_json=? WHERE id=?",
    toJson({ shotSchedulerVersion: 1 }), error, parent.id);
  const beforeParent = get("SELECT * FROM episode_pipelines WHERE id=?", parent.id);
  const beforeChild = get("SELECT * FROM episode_shot_pipelines WHERE id=?", childId);
  const beforeJobs = all("SELECT * FROM jobs ORDER BY id");
  const events = all("SELECT * FROM automation_runtime_events WHERE run_id=? ORDER BY id", parent.run_id);
  const revision = all("SELECT * FROM recovery_input_revision");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => assert.fail("a non-runnable original checkpoint cannot submit or fetch a provider");
  try {
    for (let round = 0; round < 10; round++) {
      reconcileAutomaticShotContinuations(episode.id);
      assert.equal((await tickEpisodePipelines("http://fixture.invalid")).did, false);
    }
  } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(get("SELECT * FROM episode_pipelines WHERE id=?", parent.id), beforeParent);
  assert.deepEqual(get("SELECT * FROM episode_shot_pipelines WHERE id=?", childId), beforeChild);
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), beforeJobs);
  assert.deepEqual(all("SELECT * FROM automation_runtime_events WHERE run_id=? ORDER BY id", parent.run_id), events);
  assert.deepEqual(all("SELECT * FROM recovery_input_revision"), revision);
});
