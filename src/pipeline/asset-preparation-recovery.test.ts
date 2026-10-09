import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-asset-repair-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, run, get, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset } = await import("../domain.ts");
const { createAssetItem, approveAssetItem, addRejection, unapproveAssetItem, getAssetItem, approveAssetDesignBrief } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { upsertProfile } = await import("../providers/registry.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
const { startEpisodePipeline, pauseEpisodePipeline, resumeEpisodePipeline, getEpisodePipeline, tickEpisodePipelines, repairableMountedAssets } = await import("./episode-pipeline.ts");

after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
upsertProfile({ id: "text-codex-local", label: "测试文本", capability: "text", adapter: "codex-agent", config: {} });
upsertProfile({ id: "image-codex-local", label: "测试图片", capability: "image", adapter: "codex-image-agent", config: {} });

function fixture(candidate = false) {
  const drama = createDrama({ title: "E33 资产闭环", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E33", title: "没有起落架的着陆" });
  const shot = createShot({ episodeId: episode.id, code: "SH004", title: "擦地滑行", prompt: "缓冲带上铺设蜂窝减震层。", keyframePrompt: "四格缓冲带与废船滑行" });
  const item = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "BUFFER", entityName: "缓冲带", itemType: "prop-master", title: "缓冲带形制锚点" });
  addShotAssetRef({ shotId: shot.id, itemId: item.id });
  let assetId: string | undefined;
  if (candidate) {
    const path = join(directory, `${item.id}.png`);
    writeFileSync(path, "candidate");
    const asset = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path, bytes: 9, sha256: item.id });
    run("UPDATE assets SET shot_id=NULL,asset_item_id=? WHERE id=?", item.id, asset.id);
    assetId = asset.id;
    approveAssetDesignBrief(item.id, { prompt: "缓冲带是由旧纤维和软塑料铺设的长条缓冲层，形制保持一致。" });
  }
  startEpisodePipeline(episode.id, { resplitPolicy: "continue", executionMode: "end-to-end", autoReviewEnabled: false });
  return { drama, episode, shot, item, assetId };
}

async function step() {
  await tickEpisodePipelines("http://127.0.0.1:1");
  await new Promise((resolve) => setTimeout(resolve, 50));
}

async function mocked(body: (url: string, init?: RequestInit) => Promise<Response>, work: () => Promise<void>) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => body(String(url), init);
  try { await work(); } finally { globalThis.fetch = original; }
}

test("实际就绪状态优先于历史 done；候选批准后回原检查点", async () => {
  const f = fixture(true);
  run("UPDATE episode_pipelines SET stage='generate-keyframes',state_json=? WHERE episode_id=?",
    toJson({ assetPhases: { [f.item.id]: "done" } }), f.episode.id);
  const calls: string[] = [];
  await mocked(async (url) => {
    calls.push(url);
    assert.ok(url.endsWith(`/asset-items/${f.item.id}/approve`), url);
    run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", f.assetId!, f.item.id);
    return Response.json({ ok: true });
  }, async () => {
    await step();
    assert.equal(getEpisodePipeline(f.episode.id)?.status, "running");
    assert.equal(getEpisodePipeline(f.episode.id)?.stage, "prepare-assets");
    await step();
    await step();
    assert.equal(getEpisodePipeline(f.episode.id)?.stage, "generate-keyframes");
  });
  assert.equal(calls.length, 1); // 复用现有候选，不重复生图。
  pauseEpisodePipeline(f.episode.id);
});

test("自动生产的旧资产缺口自行接回准备；不要求用户再次点续跑", async () => {
  const f = fixture();
  run("UPDATE episode_pipelines SET status='attention',stage='generate-keyframes',state_json=?,error_json=? WHERE episode_id=?",
    toJson({ propContinuityBlocks: { [f.shot.id]: { shotId: f.shot.id, shotCode: f.shot.code,
      reason: "视线落在缓冲带上误判", propNames: ["缓冲带"] } } }),
    toJson({ code: "KEYFRAME_ASSET_COVERAGE_BLOCKED", message: "缓冲带未就绪" }), f.episode.id);
  await mocked(async () => { throw new Error("原冲突复核及缺口迁移尚不派发供应商"); }, async () => { await step(); await step(); });
  assert.equal(getEpisodePipeline(f.episode.id)?.stage, "prepare-assets");
  assert.equal(getEpisodePipeline(f.episode.id)?.status, "running");
  assert.equal(getEpisodePipeline(f.episode.id)?.propContinuityBlocks.length, 0);
  pauseEpisodePipeline(f.episode.id);
});

test("新出现的挂载草稿不能停死或直接付费生关键帧；回补先写资产设定", async () => {
  const f = fixture();
  run("UPDATE episode_pipelines SET stage='generate-keyframes',state_json='{}' WHERE episode_id=?", f.episode.id);
  await mocked(async () => { throw new Error("资产就绪前不应调用生成接口"); }, async () => { await step(); });
  assert.equal(getEpisodePipeline(f.episode.id)?.stage, "prepare-assets");
  assert.equal(getEpisodePipeline(f.episode.id)?.status, "running");
  await mocked(async (url) => {
    assert.ok(url.endsWith(`/asset-items/${f.item.id}/design-brief`), url);
    run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, "job_brief_return_test", f.drama.id, "text", "text-codex-local", "{}", "asset-item", f.item.id,
      '{"options":{"assetBriefTask":true}}', "queued", new Date().toISOString());
    return Response.json({ ok: true, job: { id: "job_brief_return_test" } });
  }, async () => { await step(); });
  assert.equal(getEpisodePipeline(f.episode.id)?.activeJobId, "job_brief_return_test");
  assert.equal(getEpisodePipeline(f.episode.id)?.stage, "prepare-assets");
  pauseEpisodePipeline(f.episode.id);
});

test("已经排队的资产任务自动接回，不重复创建；暂停和取消不自动恢复", async () => {
  const f = fixture();
  const id = "job_existing_asset_repair";
  run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, id, f.drama.id, "image", "image-codex-local", "{}", "asset-item", f.item.id, "{}", "running", new Date().toISOString());
  await mocked(async () => { throw new Error("已有任务时不得发新请求"); }, async () => { await step(); });
  assert.equal(getEpisodePipeline(f.episode.id)?.activeJobId, id);
  pauseEpisodePipeline(f.episode.id);
  const other = fixture();
  run("UPDATE episode_pipelines SET status='paused',stage='generate-keyframes',error_json=? WHERE episode_id=?",
    toJson({ code: "KEYFRAME_ASSET_COVERAGE_BLOCKED" }), other.episode.id);
  await step();
  assert.equal(getEpisodePipeline(other.episode.id)?.status, "paused");
  run("UPDATE episode_pipelines SET status='cancelled' WHERE episode_id=?", other.episode.id);
  await step();
  assert.equal(getEpisodePipeline(other.episode.id)?.status, "cancelled");
});

test("真实无来由道具与作废资产不进入自动补齐", () => {
  const f = fixture();
  run("UPDATE shots SET video_prompt='缓冲带突然坠地。' WHERE id=?", f.shot.id);
  assert.deepEqual(repairableMountedAssets({ ...f.shot, videoPrompt: "缓冲带突然坠地。" }), []);
  run("UPDATE shots SET video_prompt='' WHERE id=?", f.shot.id);
  run("UPDATE asset_items SET status='archived' WHERE id=?", f.item.id);
  assert.deepEqual(repairableMountedAssets(f.shot), []);
  pauseEpisodePipeline(f.episode.id);
});

test("明确不可重试的资产故障保留原错误，不跳过草稿或恢复到循环", async () => {
  const f = fixture();
  await mocked(async () => Response.json({ ok: false, error: { code: "TEST_UNAVAILABLE", message: "明确不可重试", retryable: false } }, { status: 503 }), async () => {
    for (let i = 0; i < 4; i++) await step();
  });
  assert.equal(getEpisodePipeline(f.episode.id)?.status, "attention");
  assert.equal(getEpisodePipeline(f.episode.id)?.error?.code, "TEST_UNAVAILABLE");
  assert.equal(getEpisodePipeline(f.episode.id)?.skippedTasks.length, 0);
  await step();
  assert.equal(getEpisodePipeline(f.episode.id)?.status, "attention");
});

test("资产桥接503缺少标记仍按技术故障有限恢复；三次后暂停，新批准设定接续但不重置次数",async()=>{
  const f=fixture();let calls=0;
  await mocked(async()=>{calls++;return Response.json({ok:false,error:{code:"LOCAL_BRIDGE_STARTING",message:"服务暂不可用"}},{status:503});},async()=>{
    for(let i=0;i<4;i++){
      const child=get<{id:string;state_json:string}>("SELECT id,state_json FROM episode_shot_pipelines WHERE episode_id=?",f.episode.id);
      if(child){const state=JSON.parse(child.state_json);if(state.activeRecoveryKey){state.recoveryIssues[state.activeRecoveryKey].nextCheckAt="2000-01-01T00:00:00Z";
        run("UPDATE episode_shot_pipelines SET state_json=? WHERE id=?",toJson(state),child.id);}}
      await step();
    }
  });
  const child=get<{id:string;status:string;state_json:string}>("SELECT id,status,state_json FROM episode_shot_pipelines WHERE episode_id=?",f.episode.id)!;
  const state=JSON.parse(child.state_json),issue=state.recoveryIssues[state.activeRecoveryKey];
  assert.equal(child.status,"attention");assert.equal(issue.status,"needs_decision");
  assert.equal(issue.attempts.technical,3);assert.equal(issue.attempts.content,0);assert.equal(issue.attempts.paid,0);
  assert.equal(calls,3);assert.equal(getEpisodePipeline(f.episode.id)?.error?.code,issue.code);
  await mocked(async()=>{throw new Error("耗尽后不得无限调用");},async()=>{await step();});
  approveAssetDesignBrief(f.item.id,{prompt:"缓冲带由旧纤维、泡沫和软塑料铺成宽长减震层，沿中线平贴地面，保持原形制。"});
  await mocked(async url=>{assert.ok(url.endsWith(`/asset-items/${f.item.id}/generate`));
    return Response.json({ok:true,job:{id:"job_new_approved_input"}});},async()=>{await step();});
  assert.equal(getEpisodePipeline(f.episode.id)?.status,"running");
  assert.equal(JSON.parse(get<{state_json:string}>("SELECT state_json FROM episode_shot_pipelines WHERE id=?",child.id)!.state_json).recoveryIssues[state.activeRecoveryKey].attempts.technical,3);
  assert.equal(JSON.parse(getAssetItem(f.item.id)!.specJson).assetPreparationWorkflow.status,"brief-approved");
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM jobs WHERE target_id=? AND capability='image'",f.item.id)!.n,0);
  pauseEpisodePipeline(f.episode.id);
});

test("完整闭环：草稿→AI 设定审批→资产候选→批准→原生图检查点，无额外分镜任务", async () => {
  const f = fixture();
  const originalPrompt = f.shot.keyframePrompt;
  run("UPDATE episode_pipelines SET stage='generate-keyframes',state_json='{}' WHERE episode_id=?", f.episode.id);
  const calls: string[] = [];
  let assetId = "";
  const jobId = "job_asset_complete_repair";
  await mocked(async (url) => {
    calls.push(url);
    if (url.endsWith(`/asset-items/${f.item.id}/design-brief`)) {
      return Response.json({ ok: true, mode: "immediate", result: {
        prompt: "缓冲带是由旧纤维、泡沫、软塑料沿中线铺成的宽长缓冲层，平贴地面。",
        negativePrompt: "人物、文字、拼贴", warnings: [],
      } });
    }
    if (url.endsWith(`/asset-items/${f.item.id}/generate`)) {
      assert.equal(JSON.parse(getAssetItem(f.item.id)!.specJson).assetPreparationWorkflow.status, "brief-approved");
      const path = join(directory, "repaired-buffer.png"); writeFileSync(path, "generated");
      const asset = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path, bytes: 9, sha256: "buffer-generated" });
      run("UPDATE assets SET shot_id=NULL,asset_item_id=? WHERE id=?", f.item.id, asset.id); assetId = asset.id;
      run(`INSERT INTO jobs (id,drama_id,capability,profile_id,profile_snapshot_json,target_type,target_id,input_json,status,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, jobId, f.drama.id, "image", "image-codex-local", "{}", "asset-item", f.item.id, "{}", "succeeded", new Date().toISOString());
      return Response.json({ ok: true, job: { id: jobId } });
    }
    if (url.endsWith(`/jobs/${jobId}`)) return Response.json({ ok: true, job: { id: jobId, status: "succeeded", output: { assetId } } });
    if (url.endsWith(`/asset-items/${f.item.id}/approve`)) {
      assert.equal(approveAssetItem(f.item.id, assetId).ok, true);
      return Response.json({ ok: true });
    }
    throw new Error(`不允许额外调用：${url}`);
  }, async () => { for (let i = 0; i < 5; i++) await step(); });
  assert.equal(getAssetItem(f.item.id)?.status, "approved");
  assert.equal(getEpisodePipeline(f.episode.id)?.stage, "generate-keyframes");
  assert.equal(getEpisodePipeline(f.episode.id)?.status, "running");
  assert.equal(get<{ keyframe_prompt: string }>("SELECT keyframe_prompt FROM shots WHERE id=?", f.shot.id)?.keyframe_prompt, originalPrompt);
  assert.equal(calls.filter((url) => url.endsWith("/generate")).length, 1);
  assert.equal(calls.some((url) => url.includes("/shots/")), false);
  pauseEpisodePipeline(f.episode.id);
});

test("现有候选被驳回或正式版被人工撤下时，不自动重新批准旧图", async () => {
  for (const withdrawn of [false, true]) {
    const f = fixture(true);
    if (withdrawn) {
      approveAssetItem(f.item.id, f.assetId!);
      unapproveAssetItem(f.item.id, "缓冲带宽度应加倍");
    } else addRejection({ targetType: "asset-item", targetId: f.item.id, assetId: f.assetId!, reason: "缓冲带太窄" });
    const calls: string[] = [];
    await mocked(async (url) => {
      calls.push(url);
      return Response.json({ ok: false, error: { code: "TEST_CHANNEL_DISABLED", message: "测试不生图" } }, { status: 503 });
    }, async () => { await step(); });
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.endsWith(`/asset-items/${f.item.id}/design-brief`), calls[0]);
    assert.notEqual(getAssetItem(f.item.id)?.status, "approved");
    pauseEpisodePipeline(f.episode.id);
  }
});
