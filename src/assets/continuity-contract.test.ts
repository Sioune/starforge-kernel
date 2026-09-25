import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  assetContinuityLines, possibleRoleAlias, readAssetContinuity, resolveRegisteredEntityName,
  unresolvedPossibleRoleAlias, writeAssetContinuity,
} from "./continuity-contract.ts";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-continuity-"));
process.env.KERNEL_DATA_DIR = testDataDir;
const { createDrama, createEpisode, createShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { db, run, toJson } = await import("../db.ts");
const { createAssetItem, getAssetItem, listAssetItems } = await import("./asset-items.ts");
const { addShotAssetRef } = await import("./shot-refs.ts");
const { planEpisodeMountingFromOutput } = await import("./asset-mounting.ts");
const { getKeyframeImageQc, keyframeContinuityPreview } = await import("../shots/keyframe-image-qc.ts");
const { api } = await import("../api.ts");

after(() => { db.close(); rmSync(testDataDir, { recursive: true, force: true }); });

test("资产连续性契约保留旧设定，别名必须显式注册", () => {
  const spec = writeAssetContinuity('{"old":"keep"}', { aliases: ["患者", "患者"], distinctFrom: [], locks: ["剑长约 90 厘米"] });
  assert.equal(JSON.parse(spec).old, "keep");
  assert.deepEqual(readAssetContinuity(spec), { aliases: ["患者"], distinctFrom: [], locks: ["剑长约 90 厘米"] });
  assert.equal(possibleRoleAlias("病人", "患者"), true);
  assert.equal(possibleRoleAlias("灰肺病人", "患者"), true);
  assert.equal(possibleRoleAlias("病人甲", "患者乙"), false);
  const distinctSpec = writeAssetContinuity("{}", { aliases: [], distinctFrom: ["灰肺病人"], locks: [] });
  assert.equal(unresolvedPossibleRoleAlias([{ entityName: "患者", specJson: distinctSpec } as never], "患者", "灰肺病人"), false);

  const drama = createDrama({ title: "别名测试" });
  const face = createAssetItem({ dramaId: drama.id, kind: "character", entityName: "病人", entityCode: "PAT", itemType: "identity-face", title: "病人面部", specJson: spec });
  const outfit = createAssetItem({ dramaId: drama.id, kind: "character", entityName: "病人", entityCode: "PAT", itemType: "stage-outfit", title: "病人全身" });
  const library = listAssetItems({ dramaId: drama.id });
  assert.equal(resolveRegisteredEntityName(library, "character", "患者"), "病人");
  assert.equal(resolveRegisteredEntityName(library, "character", "另一人"), null);
  assert.ok(assetContinuityLines([face, outfit]).some((line) => line.includes("剑长约 90 厘米")));
  const designSpec = JSON.stringify({ aiDesignBrief: { consistencyRules: [
    "剑柄与剑身比例固定为一比四", "资产展示图采用1:1画幅、中性背景、完整机身可见的三分之四视角",
  ] } });
  const sword = createAssetItem({ dramaId: drama.id, kind: "prop", entityName: "佩剑", entityCode: "SWORD", itemType: "prop-master", title: "佩剑", specJson: designSpec });
  assert.ok(assetContinuityLines([sword]).some((line) => line.includes("剑柄与剑身比例")));
  assert.ok(!assetContinuityLines([sword]).some((line) => line.includes("1:1画幅")));
});

test("病人/患者未绑定别名时阻断重复人物资产；绑定后两镜复用同一实体", () => {
  const drama = createDrama({ title: "身份去重测试" });
  const episode = createEpisode({ dramaId: drama.id, title: "第一集" });
  createShot({ episodeId: episode.id, code: "SH001", title: "病人出现" });
  createShot({ episodeId: episode.id, code: "SH002", title: "患者回头" });
  const output = JSON.stringify({ shots: [
    { index: 1, characters: ["病人"], locations: [], props: [] },
    { index: 2, characters: ["患者"], locations: [], props: [] },
  ], newEntities: [
    { kind: "character", category: "character-supporting", name: "病人", visual: "病人", consistency: "cross-shot", reason: "同一角色" },
    { kind: "character", category: "character-supporting", name: "患者", visual: "患者", consistency: "cross-shot", reason: "同一角色" },
  ] });
  const blocked = planEpisodeMountingFromOutput(episode.id, output);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.error.code, "ALIAS_REVIEW_REQUIRED");
  const spec = writeAssetContinuity("{}", { aliases: ["患者"], distinctFrom: [], locks: [] });
  createAssetItem({ dramaId: drama.id, kind: "character", entityName: "病人", entityCode: "PAT", itemType: "identity-face", title: "病人面部", specJson: spec });
  createAssetItem({ dramaId: drama.id, kind: "character", entityName: "病人", entityCode: "PAT", itemType: "stage-outfit", title: "病人全身" });
  const resolved = planEpisodeMountingFromOutput(episode.id, output);
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.plan.newEntities.length, 0);
    assert.ok(resolved.plan.shots.every((shot) => shot.entities.every((entity) => entity.name === "病人" && !entity.needsCreate)));
  }
});

test("别名冲突不能跨现有实体覆盖；明确不同实体可解除疑似重复拦截", async () => {
  const drama = createDrama({ title: "人工消歧测试" });
  const patient = createAssetItem({ dramaId: drama.id, kind: "character", entityName: "患者", entityCode: "PAT", itemType: "identity-face", title: "患者面部" });
  createAssetItem({ dramaId: drama.id, kind: "character", entityName: "灰肺病人", entityCode: "GRAY", itemType: "identity-face", title: "灰肺病人面部" });
  const makeRequest = (body: object) => api.request(new Request(`http://localhost/asset-items/${patient.id}/continuity`, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  const collision = await makeRequest({ aliases: ["灰肺病人"], distinctFrom: [], locks: [] });
  assert.equal(collision.status, 409);
  const distinct = await makeRequest({ aliases: [], distinctFrom: ["灰肺病人"], locks: ["额前一道浅疤位置固定"] });
  assert.equal(distinct.status, 200);
  assert.deepEqual(readAssetContinuity(getAssetItem(patient.id)!.specJson).distinctFrom, ["灰肺病人"]);
  assert.equal(unresolvedPossibleRoleAlias(listAssetItems({ dramaId: drama.id }), "患者", "灰肺病人"), false);
});

test("上一镜优选图变化后，已有关键帧质检变为待更新", () => {
  const drama = createDrama({ title: "跨镜质检过期测试" });
  const episode = createEpisode({ dramaId: drama.id, title: "第一集" });
  const first = createShot({ episodeId: episode.id, code: "SH001", title: "先前", specJson: JSON.stringify({ firstFrame: "会议室内苏昭宁持剑", lastFrame: "会议室内苏昭宁仍持剑" }) });
  const second = createShot({ episodeId: episode.id, code: "SH002", title: "随后", specJson: JSON.stringify({ firstFrame: "会议室内苏昭宁仍持剑", lastFrame: "会议室内苏昭宁收剑" }) });
  const face = createAssetItem({ dramaId: drama.id, kind: "character", entityName: "苏昭宁", entityCode: "SZN", itemType: "identity-face", title: "苏昭宁面部" });
  assert.equal(addShotAssetRef({ shotId: first.id, itemId: face.id }).ok, true);
  assert.equal(addShotAssetRef({ shotId: second.id, itemId: face.id }).ok, true);
  const path1 = join(testDataDir, "first.png");
  const path2 = join(testDataDir, "second.png");
  writeFileSync(path1, "first"); writeFileSync(path2, "second");
  const a = createShotAsset({ dramaId: drama.id, shotId: first.id, kind: "image", mime: "image/png", path: path1, bytes: 5, sha256: "first" });
  const b = createShotAsset({ dramaId: drama.id, shotId: second.id, kind: "image", mime: "image/png", path: path2, bytes: 6, sha256: "second" });
  selectAsset(first.id, a.id);
  const preview = keyframeContinuityPreview(second.id);
  assert.equal(preview?.previousAssetId, a.id);
  assert.equal(preview?.adjacent, true);
  assert.deepEqual(preview?.sharedEntities, ["苏昭宁"]);
  run(`INSERT INTO keyframe_image_qc (asset_id,shot_id,status,report_json,references_json,profile_id,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?)`, b.id, second.id, "passed", toJson({ version: "keyframe-image-qc-v3", continuitySignature: "old" }), "[]", "text-codex-local", new Date().toISOString(), new Date().toISOString());
  assert.equal(getKeyframeImageQc(b.id)?.status, "stale");
});

test("隔镜复现同一实体时仍找到上次已优选关键帧", () => {
  const drama = createDrama({ title: "隔镜连续性测试" });
  const episode = createEpisode({ dramaId: drama.id, title: "第一集" });
  const first = createShot({ episodeId: episode.id, code: "SH001", title: "苏昭宁持剑" });
  createShot({ episodeId: episode.id, code: "SH002", title: "空镜" });
  const third = createShot({ episodeId: episode.id, code: "SH003", title: "苏昭宁再次出现" });
  const face = createAssetItem({ dramaId: drama.id, kind: "character", entityName: "苏昭宁", entityCode: "SZN", itemType: "identity-face", title: "苏昭宁面部" });
  assert.equal(addShotAssetRef({ shotId: first.id, itemId: face.id }).ok, true);
  assert.equal(addShotAssetRef({ shotId: third.id, itemId: face.id }).ok, true);
  const imagePath = join(testDataDir, "earlier.png");
  writeFileSync(imagePath, "image");
  const image = createShotAsset({ dramaId: drama.id, shotId: first.id, kind: "image", mime: "image/png", path: imagePath, bytes: 5, sha256: "earlier" });
  selectAsset(first.id, image.id);
  const preview = keyframeContinuityPreview(third.id);
  assert.equal(preview?.previousAssetId, image.id);
  assert.equal(preview?.adjacent, false);
  assert.deepEqual(preview?.sharedEntities, ["苏昭宁"]);
});

test("跨集复现同一人物时可回溯上一集的正式关键帧", () => {
  const drama = createDrama({ title: "跨集连续性测试" });
  const episodeOne = createEpisode({ dramaId: drama.id, title: "第一集" });
  const episodeTwo = createEpisode({ dramaId: drama.id, title: "第二集" });
  const episodeThree = createEpisode({ dramaId: drama.id, title: "第三集" });
  const first = createShot({ episodeId: episodeOne.id, code: "SH001", title: "首次出现" });
  createShot({ episodeId: episodeTwo.id, code: "SH001", title: "无关镜头" });
  const later = createShot({ episodeId: episodeThree.id, code: "SH001", title: "再次出现" });
  const prop = createAssetItem({ dramaId: drama.id, kind: "prop", entityName: "佩剑", entityCode: "SWORD", itemType: "prop-master", title: "佩剑" });
  assert.equal(addShotAssetRef({ shotId: first.id, itemId: prop.id }).ok, true);
  assert.equal(addShotAssetRef({ shotId: later.id, itemId: prop.id }).ok, true);
  const imagePath = join(testDataDir, "episode-one.png");
  writeFileSync(imagePath, "image");
  const image = createShotAsset({ dramaId: drama.id, shotId: first.id, kind: "image", mime: "image/png", path: imagePath, bytes: 5, sha256: "episode-one" });
  selectAsset(first.id, image.id);
  const preview = keyframeContinuityPreview(later.id);
  assert.equal(preview?.previousAssetId, image.id);
  assert.equal(preview?.adjacent, false);
  assert.deepEqual(preview?.sharedEntities, ["佩剑"]);
});

test("人物和道具上次入镜不同，也分别提供对照图", () => {
  const drama = createDrama({ title: "多实体连续性测试" });
  const episode = createEpisode({ dramaId: drama.id, title: "第一集" });
  const first = createShot({ episodeId: episode.id, code: "SH001", title: "佩剑特写" });
  const second = createShot({ episodeId: episode.id, code: "SH002", title: "苏昭宁特写", specJson: JSON.stringify({ firstFrame: "会议室内苏昭宁看向镜头", lastFrame: "会议室内苏昭宁仍看向镜头" }) });
  const third = createShot({ episodeId: episode.id, code: "SH003", title: "持剑", specJson: JSON.stringify({ firstFrame: "会议室内苏昭宁仍看向镜头", lastFrame: "会议室内苏昭宁持剑" }) });
  const sword = createAssetItem({ dramaId: drama.id, kind: "prop", entityName: "佩剑", entityCode: "SWORD", itemType: "prop-master", title: "佩剑" });
  const face = createAssetItem({ dramaId: drama.id, kind: "character", entityName: "苏昭宁", entityCode: "SZN", itemType: "identity-face", title: "苏昭宁" });
  for (const [shotId, itemId] of [[first.id, sword.id], [second.id, face.id], [third.id, sword.id], [third.id, face.id]]) {
    assert.equal(addShotAssetRef({ shotId: shotId!, itemId: itemId! }).ok, true);
  }
  for (const shot of [first, second]) {
    const imagePath = join(testDataDir, `${shot.id}.png`);
    writeFileSync(imagePath, "image");
    const image = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path: imagePath, bytes: 5, sha256: shot.id });
    selectAsset(shot.id, image.id);
  }
  const preview = keyframeContinuityPreview(third.id);
  assert.equal(preview?.comparisons.length, 2);
  assert.deepEqual(preview?.comparisons.map((comparison) => comparison.entities), [["苏昭宁"], ["佩剑"]]);
  assert.deepEqual(preview?.comparisons.map((comparison) => comparison.adjacent), [true, false]);
});
