import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-shared-text-account-"));
Object.assign(process.env, { KERNEL_DATA_DIR: directory, KERNEL_PIPELINE_PROMPT_CONCURRENCY: "16",
  KERNEL_BACKGROUND_AUTOMATION_ENABLED: "0", KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: "0", KERNEL_JIMENG_AUTO_TAKEOVER: "0" });
const { db, all, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, createUploadedAsset, getShot, selectAsset } = await import("../domain.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { getAdapter } = await import("../providers/adapters/index.ts");
const { tick: workerTick, configureWorkerLaneCapacity } = await import("../engine/runner.ts");
const { api } = await import("../api.ts");
const { startEpisodePipeline, tickEpisodePipelines, getPipelineExecutionSnapshot } = await import("./episode-pipeline.ts");
const { tickVideoPromptAudits } = await import("../shots/video-prompt-audit.ts");
const { videoPromptReadiness } = await import("../shots/video-prompt-contract.ts");
const { PENDING_VIDEO_AUDIT_PREDICATE } = await import("../performance/input-revision.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

const writerRole = "video-prompt-writing", auditRole = "video-prompt-audit";
type Job = { id: string; target_id: string; status: string; input_json: string; profile_id: string };
const jobs = (role?: string) => all<Job>(`SELECT id,target_id,status,input_json,profile_id FROM jobs
  WHERE json_extract(input_json,'$.options.taskRole') IN (?,?)
  ${role ? "AND json_extract(input_json,'$.options.taskRole')=?" : ""} ORDER BY created_at,id`,
  writerRole, auditRole, ...role ? [role] : []);
const delay = () => new Promise(resolve => setTimeout(resolve, 5));
async function pipelineStep() {
  await tickEpisodePipelines("http://shared-account.local");
  for (let n = 0; n < 400 && getPipelineExecutionSnapshot().lanes.some(lane => lane.active); n++) await delay();
  assert.ok(getPipelineExecutionSnapshot().lanes.every(lane => !lane.active));
}

test("同账号两剧四集：旧审核执行中变更共享参考，混合写作/审核公平推进，迟到否决不覆盖新版", async () => {
  const profileId = "text-codex-local";
  upsertProfile({ id: profileId, label: "同账号文字链测试替身", capability: "text", adapter: "codex-agent",
    config: { accountConcurrency: 2, accountConcurrencyKey: "shared-text-fixture" }, features: { supportsVision: true } });
  configureWorkerLaneCapacity({ "codex-video-prompt": 2, "codex-analysis": 2 });
  const dramas = [createDrama({ title: "共账号A", enginePreferences: { automationMode: "codex" } }),
    createDrama({ title: "共账号B", enginePreferences: { automationMode: "codex" } })];
  const item = createAssetItem({ dramaId: dramas[0].id, kind: "prop", entityCode: "DOOR", entityName: "房门",
    itemType: "prop-master", title: "共享房门" });
  const path = join(directory, "door.png"); writeFileSync(path, "fixture only, not visual evidence");
  const image = createUploadedAsset({ dramaId: dramas[0].id, kind: "image", path, mime: "image/png", bytes: 32, sha256: "door-v0" });
  run("UPDATE assets SET asset_item_id=? WHERE id=?", item.id, image.id);
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", image.id, item.id);
  const affected: string[] = [], unaffected: string[] = [];
  for (const [index, drama] of dramas.entries()) for (let ep = 1; ep <= 2; ep++) {
    const episode = createEpisode({ dramaId: drama.id, code: `E0${ep}`, title: "同账号文字依赖验收" });
    for (let sh = 1; sh <= 2; sh++) {
      const shot = createShot({ episodeId: episode.id, code: `SH00${sh}`, title: "开门", durationMs: 10000,
        prompt: "她打开门后离开。", specJson: toJson({ firstFrame: "门关着", lastFrame: "门打开", camera: "固定机位" }) });
      const referencePath = join(directory, `${shot.id}.png`); writeFileSync(referencePath, "fixture only");
      const reference = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", path: referencePath,
        mime: "image/png", bytes: 12, sha256: shot.id });
      selectAsset(shot.id, reference.id);
      if (index === 0 && sh === 1) { addShotAssetRef({ shotId: shot.id, itemId: item.id, role: "prop" }); affected.push(shot.id); }
      else unaffected.push(shot.id);
    }
    startEpisodePipeline(episode.id, { resplitPolicy: "continue", automationMode: "codex", textProfileId: profileId });
    // Enter at audited-keyframe -> text boundary. Do not alter mode-selected review
    // profile, scheduler, owner, lease, or any later result/checkpoint during the test.
    run("UPDATE episode_pipelines SET stage='write-video-prompts',state_json='{}',active_job_id=NULL WHERE episode_id=?", episode.id);
  }
  const prompt = "【0-3秒｜靠近】她走到门前。\n【3-7秒｜打开】她推开门，回头看一眼。\n【7-10秒｜离开】她迈出门口，门保持打开。";
  const adapter = getAdapter("codex-agent")!, originalRun = adapter.run, originalFetch = globalThis.fetch;
  let releaseOld!: () => void;
  const oldBoundary = new Promise<void>(resolve => { releaseOld = resolve; });
  let heldId = "", released = false, active = 0, peak = 0, externalCalls = 0, forbiddenGeneration = 0;
  const calls: Array<{ id: string; role: string }> = [], pending = new Set<Promise<void>>(), errors: unknown[] = [];
  const activeRoles = new Map<string, string>();
  let mixedOverlap = false;
  adapter.run = async (context, request) => {
    const role = String(request.options?.taskRole), id = context.jobId!;
    assert.ok(id && [writerRole, auditRole].includes(role));
    assert.equal(context.profile.id, profileId, "No separate review profile/account workaround");
    calls.push({ id, role }); active++; peak = Math.max(peak, active); activeRoles.set(id, role);
    if (new Set(activeRoles.values()).size === 2) mixedOverlap = true;
    assert.ok(active <= 2, "Both lanes share one account limit");
    const leases = all<{ account_key: string }>("SELECT account_key FROM provider_account_leases");
    assert.ok(leases.length <= 2); assert.equal(new Set(leases.map(row => row.account_key)).size, 1);
    const hold = role === auditRole && !heldId && affected.includes(get<Job>("SELECT * FROM jobs WHERE id=?", id)!.target_id);
    if (hold) heldId = id;
    try {
      if (hold) await oldBoundary; else await delay();
      return { ok: true, output: { kind: "text", text: toJson(role === writerRole ? { prompt }
        : hold ? { status: "fail", score: 0, issues: ["旧参考版本的迟到否决，不得作用于新版"], warnings: [], findings: [], feedback: "旧版否决" }
          : { status: "pass", score: 100, issues: [], warnings: [], findings: [], feedback: "" }) } };
    } finally { active--; activeRoles.delete(id); }
  };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (!url.startsWith("http://shared-account.local/api/")) { externalCalls++; throw new Error(`Unexpected network: ${url}`); }
    if (/\/generate(?:\?|$)/u.test(url)) { forbiddenGeneration++; throw new Error("Test must stop before generation"); }
    return api.request(url.replace("/api/", "/"), init);
  };
  function launch() {
    // Invoke both real worker lanes each cycle, as separate server lanes do. Never
    // pick a job manually or remove an account waiter to force progress.
    for (const lane of ["codex-video-prompt", "codex-analysis"] as const) {
      let task: Promise<void>;
      task = workerTick(() => {}, lane).then(result => {
        if (result.did) assert.equal(result.status, "succeeded", toJson(result));
      }).catch(error => { errors.push(error); }).finally(() => { pending.delete(task); });
      pending.add(task);
    }
  }
  async function until(condition: () => boolean) {
    for (let n = 0; n < 400 && !condition(); n++) { launch(); await delay(); assert.deepEqual(errors, []); }
    assert.ok(condition(), toJson({ jobs: jobs().map(({ input_json, ...job }) => job), heldId, active }));
  }
  const sourceGuard = () => ({ assets: all("SELECT * FROM assets WHERE id<>? ORDER BY id", image.id), refs: all("SELECT * FROM shot_asset_refs ORDER BY id") });
  const sources = sourceGuard();
  try {
    for (let n = 0; n < 5 && jobs(writerRole).length < 8; n++) await pipelineStep();
    assert.equal(jobs(writerRole).length, 8);
    await until(() => jobs(writerRole).every(job => job.status === "succeeded"));
    await pipelineStep(); assert.equal(jobs(auditRole).length, 8);
    await until(() => Boolean(heldId));
    assert.equal(get<Job>("SELECT * FROM jobs WHERE id=?", heldId)!.status, "running");
    const unaffectedIds = jobs().filter(job => unaffected.includes(job.target_id)).map(job => job.id).sort();
    run("UPDATE assets SET sha256='door-v1' WHERE id=?", image.id);
    tickVideoPromptAudits();
    assert.equal(get<Job>("SELECT * FROM jobs WHERE id=?", heldId)!.status, "running", "A live old audit keeps its real lease until completion");
    for (let n = 0; n < 5 && jobs(writerRole).length < 10; n++) await pipelineStep();
    assert.equal(jobs(writerRole).length, 10, toJson(all("SELECT scope_shot_id,status,stage,state_json,error_json FROM episode_shot_pipelines")));
    await until(() => !jobs().some(job => job.status === "queued" || (job.status === "running" && job.id !== heldId)));
    assert.ok(!released && active === 1, "Other work finishes while the old audit is still executing");
    tickVideoPromptAudits();
    await pipelineStep(); assert.equal(jobs(auditRole).length, 10, toJson(all("SELECT scope_shot_id,status,stage,state_json,error_json FROM episode_shot_pipelines")));
    await until(() => !jobs().some(job => job.status === "queued" || (job.status === "running" && job.id !== heldId)));
    tickVideoPromptAudits();
    for (const id of [...affected, ...unaffected]) assert.equal(videoPromptReadiness(getShot(id)!).ready, true, id);
    const currentText = [...affected, ...unaffected].map(id => getShot(id)!.videoPrompt);
    releaseOld(); released = true; await Promise.all(pending); tickVideoPromptAudits();
    for (const id of [...affected, ...unaffected]) assert.equal(videoPromptReadiness(getShot(id)!).ready, true, "Late old fail must not invalidate current pass");
    assert.deepEqual([...affected, ...unaffected].map(id => getShot(id)!.videoPrompt), currentText);
    assert.deepEqual(jobs().filter(job => unaffected.includes(job.target_id)).map(job => job.id).sort(), unaffectedIds);
    for (const id of [...affected, ...unaffected]) for (const role of [writerRole, auditRole])
      assert.equal(jobs(role).filter(job => job.target_id === id).length, affected.includes(id) ? 2 : 1);
    assert.ok(mixedOverlap); assert.equal(peak, 2); assert.equal(new Set(calls.map(call => call.id)).size, calls.length);
    assert.equal(get<{ n: number }>(`SELECT COUNT(*) n FROM jobs WHERE ${PENDING_VIDEO_AUDIT_PREDICATE}`)!.n, 0);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM provider_account_leases")!.n, 0);
    assert.equal(get<{ n: number }>("SELECT COUNT(*) n FROM jobs WHERE capability IN ('image','video')")!.n, 0);
    assert.deepEqual(sourceGuard(), sources); assert.deepEqual(errors, []); assert.equal(externalCalls, 0); assert.equal(forbiddenGeneration, 0);
  } finally {
    releaseOld(); await Promise.all(pending); configureWorkerLaneCapacity({}); adapter.run = originalRun; globalThis.fetch = originalFetch;
  }
});
