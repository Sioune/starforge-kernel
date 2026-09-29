import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-reference-choice-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, run } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createUploadedAsset, getShot } = await import("../domain.ts");
const { createAssetItem } = await import("./asset-items.ts");
const { addShotAssetRef, resolveShotReferenceImages, repairCharacterAssetRefPairs, listShotAssetRefs } = await import("./shot-refs.ts");
const { planShotReferences } = await import("../shots/reference-plan.ts");
const { keyframeAssetCoverageIssue } = await import("../pipeline/episode-pipeline.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const drama = createDrama({ title: "参考选择" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "镜头" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "人物出场" });
  function item(type: "identity-face" | "stage-outfit", variant: string, approved = true, name = "清禾", code = "QH") {
    const value = createAssetItem({ dramaId: drama.id, kind: "character", entityName: name, entityCode: code,
      itemType: type, variant, title: `${name}${type}${variant}` });
    const path = join(directory, `${value.id}.png`); writeFileSync(path, "fixture");
    const asset = createUploadedAsset({ dramaId: drama.id, kind: "image", path, mime: "image/png", bytes: 7, sha256: value.id });
    run("UPDATE assets SET asset_item_id=? WHERE id=?", value.id, asset.id);
    if (approved) run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", asset.id, value.id);
    return value;
  }
  const mount = (...ids: string[]) => ids.forEach(itemId => assert.ok(addShotAssetRef({ shotId: shot.id, itemId }).ok));
  return { drama, episode, shot, item, mount };
}
const ids = (shotId: string) => resolveShotReferenceImages(shotId).references.map(r => r.logicalId).sort();
function preflight(shotId: string) {
  run("UPDATE shots SET prompt=? WHERE id=?", "清禾走入客舱。", shotId);
  return keyframeAssetCoverageIssue(getShot(shotId)!);
}

test("显式面部与显式全身跨变体组合不再被旧版配套污染，挂载顺序不影响结果", () => {
  for (const reverse of [false, true]) {
    const f = fixture(), faceA = f.item("identity-face", "A"), faceB = f.item("identity-face", "B");
    const outfitA = f.item("stage-outfit", "A"), outfitB = f.item("stage-outfit", "B");
    f.mount(...(reverse ? [outfitB.id, faceA.id] : [faceA.id, outfitB.id]));
    assert.equal(preflight(f.shot.id), null);
    assert.deepEqual(listShotAssetRefs(f.shot.id).map(ref => ref.itemId).sort(), [faceA.id, outfitB.id].sort());
    assert.deepEqual(ids(f.shot.id), [faceA.id, outfitB.id].sort());
    assert.deepEqual(resolveShotReferenceImages(f.shot.id).blocked, []);
    for (const capability of ["image", "video"] as const) {
      const plan = planShotReferences(f.shot.id, capability);
      const selected = plan.references.map(r => r.logicalId);
      assert.ok(!selected.includes(outfitA.id) && !selected.includes(faceB.id));
      assert.ok(selected.includes(faceA.id) && selected.includes(outfitB.id));
    }
  }
});

test("已挂载但未就绪或已作废的配套不能被旧正式版悄悄替代", () => {
  for (const status of ["draft", "archived"]) {
    const f = fixture(), face = f.item("identity-face", "A"), old = f.item("stage-outfit", "A"), chosen = f.item("stage-outfit", "B", false);
    run("UPDATE asset_items SET status=? WHERE id=?", status, chosen.id);
    f.mount(face.id, chosen.id);
    assert.match(preflight(f.shot.id)!, /尚未就绪/);
    const resolved = resolveShotReferenceImages(f.shot.id);
    assert.ok(!resolved.references.some(ref => ref.logicalId === old.id));
    assert.ok(resolved.blocked.some(ref => ref.uid === chosen.uid));
  }
});

test("只挂一半时保留自动配套能力，同一身份多个显式造型全部保留但不再增添库中其他版本", () => {
  const f = fixture(), faceA = f.item("identity-face", "A"), faceB = f.item("identity-face", "B");
  const a = f.item("stage-outfit", "A"), b = f.item("stage-outfit", "B"), c = f.item("stage-outfit", "C");
  f.mount(faceA.id);
  assert.deepEqual(ids(f.shot.id), [faceA.id, a.id].sort());
  f.mount(b.id, c.id);
  assert.deepEqual(ids(f.shot.id), [faceA.id, b.id, c.id].sort());
  assert.ok(!ids(f.shot.id).includes(faceB.id));
});

test("相同角色编码的别名使用显式配套，另一人物不能冒充配套；历史跨剧挂载明确阻断", () => {
  const f = fixture(), face = f.item("identity-face", "A"), old = f.item("stage-outfit", "A");
  const alias = f.item("stage-outfit", "B", true, "小禾", "QH");
  const otherFace = f.item("identity-face", "A", true, "林舟", "LZ"), otherOutfit = f.item("stage-outfit", "A", true, "林舟", "LZ");
  f.mount(face.id, alias.id, otherFace.id);
  assert.equal(preflight(f.shot.id), null);
  assert.deepEqual(ids(f.shot.id), [face.id, alias.id, otherFace.id, otherOutfit.id].sort());
  assert.ok(!ids(f.shot.id).includes(old.id));
  const plan = planShotReferences(f.shot.id, "video");
  assert.deepEqual(plan.characterNames.sort(), ["林舟", "清禾"].sort(), "已登记为同一身份的别名不能被提示词算成第二个人");
  assert.equal(plan.characterIdentities.length, 2);
  assert.deepEqual(plan.characterIdentities.find(item => item.name === "清禾")!.sourceUids.sort(), [face.uid, alias.uid].sort());
  repairCharacterAssetRefPairs();
  assert.deepEqual(listShotAssetRefs(f.shot.id).map(ref => ref.itemId).sort(), [face.id, alias.id, otherFace.id, otherOutfit.id].sort(), "重启补挂也必须尊重显式别名造型");
  const foreign = fixture(), foreignItem = f.item("stage-outfit", "D");
  f.mount(foreignItem.id);
  // Simulate a legacy owner's later migration, without disabling normal insertion guards.
  run("UPDATE asset_items SET drama_id=? WHERE id=?", foreign.drama.id, foreignItem.id);
  const result = resolveShotReferenceImages(f.shot.id);
  assert.ok(!result.references.some(ref => ref.logicalId === foreignItem.id));
  assert.ok(result.blocked.some(ref => /其他漫剧/.test(ref.reason)));
  assert.ok(planShotReferences(f.shot.id, "image").characterIdentities.every(identity => !identity.sourceUids.includes(foreignItem.uid)));
});

test("生成前补齐单边角色时只补缺少类型，不为旧配套另加一张脸；重复检查保持选择", () => {
  const f = fixture(), oldFace = f.item("identity-face", "A"), oldOutfit = f.item("stage-outfit", "A");
  const chosenFace = f.item("identity-face", "B");
  f.mount(chosenFace.id);
  assert.equal(preflight(f.shot.id), null);
  assert.equal(preflight(f.shot.id), null);
  assert.deepEqual(listShotAssetRefs(f.shot.id).map(ref => ref.itemId).sort(), [chosenFace.id, oldOutfit.id].sort());
  assert.ok(!ids(f.shot.id).includes(oldFace.id));
});

test("身份计数与挂载先后无关；未登记同一编码的相近称呼仍为不同人物", () => {
  const f = fixture(), face = f.item("identity-face", "A"), alias = f.item("stage-outfit", "B", true, "小禾", "QH");
  f.mount(alias.id, face.id);
  assert.deepEqual(planShotReferences(f.shot.id, "video").characterNames, ["清禾"]);
  const patient = f.item("identity-face", "A", true, "患者", "PAT1");
  const other = f.item("identity-face", "A", true, "病人", "PAT2");
  f.mount(patient.id, other.id);
  assert.deepEqual(planShotReferences(f.shot.id, "video").characterNames.sort(), ["清禾", "患者", "病人"].sort());
});
