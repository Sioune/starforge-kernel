import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { newKeyframeRound, recordKeyframeGeneration } from "./keyframe-round.ts";
const dir = mkdtempSync(join(tmpdir(), "starforge-image-round-"));
process.env.KERNEL_DATA_DIR = dir;
const { db, get, run, toJson, newId, nowIso } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, getShot, updateShot } = await import("../domain.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { keyframeContinuitySignature } = await import("../shots/keyframe-image-qc.ts");
const { startEpisodePipeline, getEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot, keyframeInputSignature } = await import("./episode-pipeline.ts");
const originalFetch = globalThis.fetch;
after(() => { globalThis.fetch = originalFetch; db.close(); rmSync(dir, { recursive: true, force: true }); });
test("真实流水线首张失败继续方案修正；第二张质检失败立即给出人工介入检查点，不再空等或提交第三张", async () => {
  const drama = createDrama({ title: "两次图片质检", enginePreferences: { automationMode: "codex" } });
  const ep = createEpisode({ dramaId: drama.id, code: "E07", title: "SH007", sourceScript: "空房间，机位逐渐推进。" });
  const shot = createShot({ episodeId: ep.id, code: "SH007", title: "空景", prompt: "空房间，机位逐渐推进。", keyframePrompt: "等分四宫格，空房间。" });
  const p = startEpisodePipeline(ep.id, { executionMode: "end-to-end" })!;
  run("UPDATE episode_pipelines SET stage='generate-keyframes',state_json=? WHERE id=?", toJson({ shotSchedulerVersion: 1 }), p.id);
  getEpisodePipeline(ep.id, true);
  const childId = newId("spipe");
  let currentJob = "";
  const child = () => get<{ state_json: string; status: string; error_json: string | null; active_job_id: string | null }>("SELECT * FROM episode_shot_pipelines WHERE id=?", childId)!;
  globalThis.fetch = async (url, options) => {
    if (options?.method === "PATCH") { updateShot(shot.id, JSON.parse(String(options.body))); return Response.json({ ok: true }); }
    assert.equal(String(url), `http://fixture/api/jobs/${currentJob}`, "图片质检失败不应直接再次调用生图入口");
    const row = get<{ output_json: string }>("SELECT output_json FROM jobs WHERE id=?", currentJob)!;
    return Response.json({ job: { id: currentJob, status: "succeeded", output: JSON.parse(row.output_json) } });
  };
  function candidate(index: number, state?: Record<string, any>) {
    const jobId = newId("job"), path = join(dir, `candidate${index}.png`);
    copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), path);
    const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path, bytes: 1, sha256: newId("sha") });
    const at = nowIso();
    run(`INSERT INTO jobs(id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,output_json,created_at)
      VALUES(?,?,'image',?,'{}','shot',?,?,'succeeded',?,?)`, jobId, drama.id, p.config.imageProfileId, shot.id,
      toJson({ options: { keyframeSourceSignature: keyframeInputSignature(getShot(shot.id)!) } }), toJson({ assetId: asset.id }), at);
    run(`INSERT INTO keyframe_image_qc(asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at)
      VALUES(?,?,'failed',?,'[]',?,?,?)`, asset.id, shot.id, toJson({ version: "keyframe-image-qc-v3", overall: "fail", score: 50,
      summary: "空间构图不符", feedback: "调整机位", hardIssues: ["空间构图不符"], findings: [], continuitySignature: keyframeContinuitySignature(shot.id, asset.id) }), p.config.textProfileId, at, at);
    const round = recordKeyframeGeneration(state?.keyframeRounds[shot.id].at(-1) ?? newKeyframeRound("human-round", at, 2), jobId, keyframeInputSignature(getShot(shot.id)!));
    const next = { ...state, activeAction: "keyframe-image", activeTargetId: shot.id,
      keyframeRounds: { [shot.id]: [round] }, keyframeBlocks: {}, keyframeHardFailure: undefined,
      keyframeRemediationJob: undefined, keyframeRemediationAttempts: { [shot.id]: { attempts: index === 1 ? 2 : 3 } } };
    if (!state) run(`INSERT INTO episode_shot_pipelines(id,parent_pipeline_id,scope_shot_id,episode_id,run_id,status,stage,config_json,state_json,active_job_id,progress,message,created_at,updated_at)
      VALUES(?,?,?,?,?,'running','generate-keyframes',?,?,?,0.4,'真实生成已完成',?,?)`, childId,p.id,shot.id,ep.id,p.runId,toJson(p.config),toJson(next),jobId,at,at);
    else run("UPDATE episode_shot_pipelines SET status='running',active_job_id=?,state_json=? WHERE id=?", jobId, toJson(next), childId);
    currentJob = jobId;
  }
  async function tick() {
    await tickEpisodePipelines("http://fixture");
    for (let i=0; i<200 && getPipelineExecutionSnapshot().lanes.some(lane => lane.active); i++) await new Promise(resolve => setTimeout(resolve, 5));
  }
  candidate(1); await tick();
  let state = JSON.parse(child().state_json);
  assert.equal(child().status, "running"); assert.equal(state.keyframeRounds[shot.id][0].generations[0].qc, "failed");
  await tick();
  assert.ok(child().active_job_id, "旧的两次文字修正不能阻断本轮第二张候选之前的修正");
  assert.equal(get<{ capability: string }>("SELECT capability FROM jobs WHERE id=?", child().active_job_id)?.capability, "text");
  state = JSON.parse(child().state_json);
  updateShot(shot.id, { keyframePrompt: "已改为另一机位的四宫格" });
  candidate(2, state); await tick();
  state = JSON.parse(child().state_json);
  assert.equal(child().status, "attention");
  assert.equal(JSON.parse(child().error_json!).code, "KEYFRAME_IMAGE_ROUND_EXHAUSTED");
  assert.deepEqual(state.keyframeRounds[shot.id][0].generations.map((item: any) => item.qc), ["failed", "failed"]);
  assert.equal(getPipelineExecutionSnapshot().pipelines[0].checkpoints?.find(item => item.id === childId)?.shotId, shot.id);
  await tick();
  assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability='image' AND target_id=?", shot.id)?.n, 2);
});
