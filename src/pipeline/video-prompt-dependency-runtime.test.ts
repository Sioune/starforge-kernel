import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-prompt-dependency-runtime-"));
Object.assign(process.env, { KERNEL_DATA_DIR: directory, KERNEL_PIPELINE_PROMPT_CONCURRENCY: "16",
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
const { db, all, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, createUploadedAsset, getShot, selectAsset } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { tick: workerTick, getJobExecution } = await import("../engine/runner.ts");
const { api } = await import("../api.ts");
const { startEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("./episode-pipeline.ts");
const { tickVideoPromptAudits } = await import("../shots/video-prompt-audit.ts");
const { videoPromptReadiness } = await import("../shots/video-prompt-contract.ts");
const { PENDING_VIDEO_AUDIT_PREDICATE } = await import("../performance/input-revision.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

const writerRole = "video-prompt-writing", auditRole = "video-prompt-audit";
const jobs = (role: string, shotId?: string) => all<{ id: string; target_id: string; status: string; input_json: string }>(
  `SELECT id,target_id,status,input_json FROM jobs WHERE json_extract(input_json,'$.options.taskRole')=?
    ${shotId ? "AND target_id=?" : ""} ORDER BY created_at,id`, role, ...shotId ? [shotId] : []);
async function pipelineStep() {
  await tickEpisodePipelines("http://dependency-runtime.local");
  for (let n = 0; n < 400 && getPipelineExecutionSnapshot().lanes.some(lane => lane.active); n++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active), "All local pipeline commands must finish");
}
async function drain(role: string) {
  let executed = 0;
  while (jobs(role).some(job => job.status === "queued")) {
    assert.ok(executed < 100, "A fixed input must converge without unbounded work");
    const result = await workerTick(() => {}, role === writerRole ? "codex-video-prompt" : "codex-analysis");
    assert.ok(result.did, toJson({ result, jobs: jobs(role).map(({ input_json, ...job }) => ({ ...job, owner: JSON.parse(input_json).options?.pipelineOwner })),
      parents: all("SELECT id,status,stage,error_json FROM episode_pipelines"),
      children: all("SELECT id,parent_pipeline_id,status,stage,error_json FROM episode_shot_pipelines") }));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    executed++;
  }
  return executed;
}

test("两剧四集的真实调度/API/worker：共享参考成批变更只重写两个依赖镜并复审，无关镜不增派", async () => {
  const profileId = "text-codex-local";
  upsertProfile({ id: profileId, label: "独立依赖链测试替身", capability: "text", adapter: "codex-agent",
    config: { accountConcurrency: 2, accountConcurrencyKey: "dependency-runtime-fixture" }, features: { supportsVision: true } });
  // Hold the review queue at a controlled boundary while writers progress. Use the
  // product's separate configured review account; do not bypass shared-account FIFO.
  const reviewProfileId = "text-codex-dependency-review";
  upsertProfile({ id: reviewProfileId, label: "独立审核账号替身", capability: "text", adapter: "codex-agent",
    config: { accountConcurrency: 2, accountConcurrencyKey: "dependency-runtime-review" }, features: { supportsVision: true } });
  const dramas = [createDrama({ title: "依赖链A", enginePreferences: { automationMode: "codex" } }),
    createDrama({ title: "依赖链B", enginePreferences: { automationMode: "codex" } })];
  const shared = createAssetItem({ dramaId: dramas[0].id, kind: "prop", entityCode: "DOOR", entityName: "房门",
    itemType: "prop-master", title: "共享房门" });
  const path = join(directory, "door.png"); writeFileSync(path, "fixture, not visual quality evidence");
  const sharedImage = createUploadedAsset({ dramaId: dramas[0].id, kind: "image", path, mime: "image/png", bytes: 34, sha256: "door-v0" });
  run("UPDATE assets SET asset_item_id=? WHERE id=?", shared.id, sharedImage.id);
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", sharedImage.id, shared.id);
  const episodes: string[] = [], affected: string[] = [], unaffected: string[] = [];
  for (const [dramaIndex, drama] of dramas.entries()) for (let ep = 1; ep <= 2; ep++) {
    const episode = createEpisode({ dramaId: drama.id, code: `E0${ep}`, title: "独立文字链验收" }); episodes.push(episode.id);
    for (let sh = 1; sh <= 2; sh++) {
      const shot = createShot({ episodeId: episode.id, code: `SH00${sh}`, title: "开门", durationMs: 10000,
        prompt: "她打开门后离开。", specJson: toJson({ firstFrame: "门关着", lastFrame: "门打开", camera: "固定机位" }) });
      const imagePath = join(directory, `${shot.id}.png`); writeFileSync(imagePath, "fixture only");
      const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", path: imagePath, mime: "image/png", bytes: 12, sha256: shot.id });
      selectAsset(shot.id, image.id);
      if (dramaIndex === 0 && sh === 1) {
        addShotAssetRef({ shotId: shot.id, itemId: shared.id, role: "prop" }); affected.push(shot.id);
      } else unaffected.push(shot.id);
    }
    startEpisodePipeline(episode.id, { resplitPolicy: "continue", automationMode: "codex", textProfileId: profileId, reviewProfileId });
    // Fixture enters the writing stage with a separate review account. The public
    // start command resolves mode defaults, so install this controlled boundary
    // explicitly before any work is dispatched; account FIFO remains real.
    run("UPDATE episode_pipelines SET stage='write-video-prompts',state_json='{}',active_job_id=NULL,config_json=json_set(config_json,'$.reviewProfileId',?) WHERE episode_id=?", reviewProfileId, episode.id);
  }
  const shots = [...affected, ...unaffected];
  const adapter = getAdapter("codex-agent")!, originalRun = adapter.run, originalFetch = globalThis.fetch;
  const calls: Array<{ id: string; role: string }> = [];
  let externalCalls = 0;
  const prompt = "【0-3秒｜靠近】她走到门前。\n【3-7秒｜打开】她推开门，回头看一眼。\n【7-10秒｜离开】她迈出门口，门保持打开。";
  adapter.run = async (context, request) => {
    const role = String(request.options?.taskRole);
    assert.ok([writerRole, auditRole].includes(role), `Unexpected model role: ${role}`);
    assert.ok(context.jobId, "Execution must belong to a persisted job");
    calls.push({ id: context.jobId, role });
    return { ok: true, output: { kind: "text", text: toJson(role === writerRole ? { prompt }
      : { status: "pass", score: 100, issues: [], warnings: [], findings: [], feedback: "" }) } };
  };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (!url.startsWith("http://dependency-runtime.local/api/")) { externalCalls++; throw new Error(`Unexpected external request: ${url}`); }
    assert.doesNotMatch(url, /\/generate(?:\?|$)/u, "Verification stops at audited text, before generation");
    return api.request(url.replace("/api/", "/"), init);
  };
  const external = new DatabaseSync(join(directory, "kernel.sqlite"));
  try {
    for (let n = 0; n < 5 && jobs(writerRole).length < 8; n++) await pipelineStep();
    assert.equal(jobs(writerRole).length, 8); assert.equal(await drain(writerRole), 8);
    for (let n = 0; n < 5 && jobs(auditRole).length < 8; n++) await pipelineStep();
    assert.equal(jobs(auditRole).length, 8);
    const unchanged = () => unaffected.map(id => all("SELECT * FROM jobs WHERE target_id=? ORDER BY id", id));
    const originalUnaffected = unchanged();
    const sourceGuard = () => ({ assets: all("SELECT * FROM assets WHERE id<>? ORDER BY id", sharedImage.id),
      refs: all("SELECT * FROM shot_asset_refs ORDER BY id") });
    const originalSources = sourceGuard();
    for (let n = 0; n < 10; n++) {
      external.prepare("UPDATE episodes SET title=? WHERE id=?").run(`不相关标题${n}`, episodes[3]);
      tickVideoPromptAudits(); await pipelineStep();
    }
    assert.equal(jobs(writerRole).length, 8); assert.equal(jobs(auditRole).length, 8);
    assert.deepEqual(unchanged(), originalUnaffected);
    for (let revision = 1; revision <= 3; revision++) {
      const before = jobs(writerRole).length, auditBefore = jobs(auditRole).length;
      const oldAudits = jobs(auditRole).filter(job => affected.includes(job.target_id) && job.status === "queued");
      assert.equal(oldAudits.length, 2);
      external.exec("BEGIN");
      for (let field = 0; field < 6; field++) external.prepare("UPDATE assets SET sha256=? WHERE id=?")
        .run(`door-${revision}-${field}`, sharedImage.id);
      external.exec("COMMIT");
      tickVideoPromptAudits();
      for (const audit of oldAudits) assert.equal(getJobExecution(audit.id)!.job.status, "cancelled");
      for (let n = 0; n < 8 && jobs(writerRole).length < before + 2; n++) await pipelineStep();
      assert.equal(jobs(writerRole).length, before + 2, "One committed reference version creates one writer per affected shot");
      assert.equal(await drain(writerRole), 2);
      for (let n = 0; n < 8 && jobs(auditRole).length < auditBefore + 2; n++) await pipelineStep();
      for (let n = 0; n < 5; n++) { tickVideoPromptAudits(); await pipelineStep(); }
      assert.equal(jobs(writerRole).length, before + 2); assert.equal(jobs(auditRole).length, auditBefore + 2);
      assert.deepEqual(unchanged(), originalUnaffected, "Same-drama and other-drama unrelated shots retain the original jobs");
    }
    assert.equal(await drain(auditRole), 8);
    tickVideoPromptAudits(); await pipelineStep();
    for (const id of shots) {
      const shot = getShot(id)!;
      assert.equal(shot.videoPrompt, prompt);
      assert.deepEqual(videoPromptReadiness(shot), { ready: true, legacy: false, reason: "独立视频提示词与当前分镜、参考图版本一致" });
      assert.equal(jobs(writerRole, id).length, affected.includes(id) ? 4 : 1);
      assert.equal(jobs(auditRole, id).length, affected.includes(id) ? 4 : 1);
    }
    assert.equal(calls.filter(call => call.role === writerRole).length, 14);
    assert.equal(calls.filter(call => call.role === auditRole).length, 8, "Obsolete queued audits must not call the model");
    assert.equal(new Set(calls.map(call => call.id)).size, calls.length);
    for (const job of [...jobs(writerRole), ...jobs(auditRole)]) {
      const owner = JSON.parse(job.input_json).options.pipelineOwner;
      assert.ok(owner?.pipelineId && owner.runId && owner.shotNodeId, "Automatic jobs retain exact parent, run and shot owner");
    }
    assert.equal(get<{ n: number }>(`SELECT COUNT(*) n FROM jobs WHERE ${PENDING_VIDEO_AUDIT_PREDICATE}`)!.n, 0);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability IN ('image','video')")!.n, 0);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM provider_account_leases")!.n, 0);
    assert.deepEqual(sourceGuard(), originalSources); assert.equal(externalCalls, 0);
  } finally { external.close(); adapter.run = originalRun; globalThis.fetch = originalFetch; }
});
