import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-scene-continuity-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { db, get, run, toJson } = await import("../db.ts");
const { upsertProfile } = await import("../providers/registry.ts");
const { createAssetItem } = await import("../assets/asset-items.ts");
const { addShotAssetRef } = await import("../assets/shot-refs.ts");
const { classifySceneRelation, sceneRelation, setSceneRelation } = await import("./scene-continuity.ts");
const { keyframeContinuitySignature } = await import("./keyframe-image-qc.ts");
const { api } = await import("../api.ts");

after(() => { db.close(); rmSync(testDataDir, { recursive: true, force: true }); });

test("E53 型同场景状态承接被判为无缝，缺上一镜优选图时阻止生图", async () => {
  const drama = createDrama({ title: "场景链测试" });
  const episode = createEpisode({ dramaId: drama.id, code: "E53", title: "测试" });
  const previous = createShot({ episodeId: episode.id, code: "SH001", title: "三比三", specJson: JSON.stringify({
    firstFrame: "会议室内，六名密钥持有人分坐长桌两侧。",
    lastFrame: "林见星仍坐在长桌尽头，面对密钥；六名密钥持有人看着她，表决状态保持三比三。",
  }) });
  const current = createShot({ episodeId: episode.id, code: "SH002", title: "拒绝代决", keyframePrompt: "会议室内六名持有人和林见星，四格呈现三比三表决至公投开放。", specJson: JSON.stringify({
    firstFrame: "会议室的三比三表决状态仍在显示，林见星面对密钥，六名密钥持有人维持注视。",
    lastFrame: "林见星站在会议室控制台前，居民公投已开放。",
  }) });
  assert.equal(classifySceneRelation(previous, current).mode, "continuous");
  assert.equal(sceneRelation(current.id)?.ready, false);
  const response = await api.request(new Request(`http://localhost/shots/${current.id}/generate`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capability: "image" }),
  }));
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { error: { code: string } }).error.code, "KEYFRAME_CONTINUITY_WAITING");

  const source = join(testDataDir, "prior.png");
  copyFileSync(new URL("../../web/public/starforge-hero.png", import.meta.url), source);
  const asset = createShotAsset({ dramaId: drama.id, shotId: previous.id, kind: "image", mime: "image/png", path: source, bytes: 1, sha256: "scene-handoff-test" });
  selectAsset(previous.id, asset.id);
  upsertProfile({ id: "image-codex-local", label: "测试生图", capability: "image", adapter: "codex-image-agent",
    transfer: { dataClasses: ["prompt", "referenceImage"], payloadShape: "multipart" },
    features: { supportsMultiReference: true, maxReferences: 5, aspectRatios: ["3:4"] } });
  const now = new Date().toISOString();
  run(`INSERT INTO keyframe_image_qc (asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)`, asset.id, previous.id, "passed", toJson({ version: "keyframe-image-qc-v3",
      continuitySignature: keyframeContinuitySignature(previous.id, asset.id) }), "[]", "text-codex-local", now, now);
  const queued = await api.request(new Request(`http://localhost/shots/${current.id}/generate`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capability: "image", profileId: "image-codex-local" }),
  }));
  assert.equal(queued.status, 202, await queued.clone().text());
  const body = await queued.json() as { job: { id: string } };
  const job = get<{ input_json: string }>("SELECT input_json FROM jobs WHERE id=?", body.job.id);
  const input = JSON.parse(job!.input_json) as { referenceImages: { role: string; path: string }[]; prompt: string };
  assert.equal(input.referenceImages[0].role, "scene-handoff");
  assert.equal(existsSync(input.referenceImages[0].path), true);
  assert.match(input.prompt, /无缝承接硬约束/);

  const extra = createAssetItem({ dramaId: drama.id, kind: "character", entityName: "居民", entityCode: "RES", itemType: "identity-face", title: "居民面部" });
  const extraAssetId = "ast_scene_extra";
  run(`INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, extraAssetId, drama.id, extra.id, "image", "image/png", source, 1, "extra", 1, now);
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", extraAssetId, extra.id);
  const outfit = createAssetItem({ dramaId: drama.id, kind: "character", entityName: "居民", entityCode: "RES", itemType: "stage-outfit", title: "居民全身" });
  const outfitAssetId = "ast_scene_extra_outfit";
  run(`INSERT INTO assets (id,drama_id,asset_item_id,kind,mime,path,bytes,sha256,selected,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, outfitAssetId, drama.id, outfit.id, "image", "image/png", source, 1, "extra-outfit", 1, now);
  run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", outfitAssetId, outfit.id);
  assert.equal(addShotAssetRef({ shotId: current.id, itemId: extra.id }).ok, true);
  assert.equal(addShotAssetRef({ shotId: current.id, itemId: outfit.id }).ok, true);
  const extraResponse = await api.request(new Request(`http://localhost/shots/${current.id}/generate`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capability: "image", profileId: "image-codex-local" }),
  }));
  assert.equal(extraResponse.status, 409, await extraResponse.clone().text());
  assert.equal((await extraResponse.json() as { error: { code: string } }).error.code, "KEYFRAME_UNDECLARED_NEW_CAST");
});

test("明确转场优先于共同人物；同地点缺状态承接只算同场景", () => {
  const drama = createDrama({ title: "非无缝判定测试" });
  const episode = createEpisode({ dramaId: drama.id, title: "测试" });
  const previous = createShot({ episodeId: episode.id, code: "SH001", title: "会议结束", specJson: JSON.stringify({
    firstFrame: "会议室内，众人入座。", lastFrame: "会议室内，林见星放下密钥。",
  }) });
  const sameLocation = createShot({ episodeId: episode.id, code: "SH002", title: "再次开会", specJson: JSON.stringify({
    firstFrame: "会议室内，林见星和新来的人讨论计划。", lastFrame: "会议室内，众人离开。",
  }) });
  const timeJump = createShot({ episodeId: episode.id, code: "SH003", title: "次日", specJson: JSON.stringify({
    firstFrame: "次日，会议室内，林见星再次出现。", lastFrame: "会议室内，林见星离开。",
  }) });
  assert.equal(classifySceneRelation(previous, sameLocation).mode, "same-location");
  assert.equal(classifySceneRelation(sameLocation, timeJump).mode, "same-location");
  const relocated = createShot({ episodeId: episode.id, code: "SH004", title: "离开会议室", specJson: JSON.stringify({
    firstFrame: "走廊内，林见星继续前行。", lastFrame: "走廊内，林见星停下。",
  }) });
  assert.equal(classifySceneRelation(timeJump, relocated).mode, "new-scene");
});

test("人工覆核可覆盖自动判断，恢复自动后保留原镜头内容", async () => {
  const drama = createDrama({ title: "人工覆核测试" });
  const episode = createEpisode({ dramaId: drama.id, title: "测试" });
  createShot({ episodeId: episode.id, code: "SH001", title: "上一镜", specJson: '{"firstFrame":"会议室内","lastFrame":"会议室内"}' });
  const current = createShot({ episodeId: episode.id, code: "SH002", title: "本镜", specJson: '{"firstFrame":"会议室内","lastFrame":"会议室内","custom":"preserve"}' });
  assert.equal(sceneRelation(current.id)?.mode, "same-location");
  const response = await api.request(new Request(`http://localhost/shots/${current.id}/scene-continuity`, {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "continuous", note: "导演确认无缝" }),
  }));
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { relation: { source: string } }).relation.source, "manual");
  assert.equal(sceneRelation(current.id)?.mode, "continuous");
  assert.equal(setSceneRelation(current.id, "auto")?.source, "inferred");
});

test("跨集相邻镜头也沿用稳定镜头 ID 判定承接", () => {
  const drama = createDrama({ title: "跨集承接测试" });
  const firstEpisode = createEpisode({ dramaId: drama.id, code: "E01", title: "上集" });
  const nextEpisode = createEpisode({ dramaId: drama.id, code: "E02", title: "下集" });
  const previous = createShot({ episodeId: firstEpisode.id, code: "SH009", title: "上集末镜", specJson: JSON.stringify({
    firstFrame: "会议室内，苏昭宁持剑。", lastFrame: "会议室内，苏昭宁仍持剑。",
  }) });
  const current = createShot({ episodeId: nextEpisode.id, code: "SH001", title: "下集首镜", specJson: JSON.stringify({
    firstFrame: "会议室内，苏昭宁仍持剑。", lastFrame: "会议室内，苏昭宁继续前行。",
  }) });
  assert.equal(sceneRelation(current.id)?.previousShotId, previous.id);
  assert.equal(sceneRelation(current.id)?.mode, "continuous");
});
