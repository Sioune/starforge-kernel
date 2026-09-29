import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-formal-correction-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, run, get, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, createShotAsset, createUploadedAsset } = await import("../domain.ts");
const { createAssetItem, getAssetItem, listDependencies } = await import("./asset-items.ts");
const { addShotAssetRef, listShotAssetRefs } = await import("./shot-refs.ts");
const { formalCorrectionContext, formalCorrectionAuditRequest, applyFormalCorrections, validateFormalCorrections,
  parseFormalCorrectionAudit } = await import("./formal-correction.ts");
const { assetDiscoveryInput, parseAssetDiscovery, assetDiscoveryRequest } = await import("./runtime-asset-discovery.ts");
const { assetVisualNotes } = await import("./asset-review-contract.ts");
const { createJob } = await import("../engine/runner.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const drama = createDrama({ title: "正式纠形", enginePreferences: { automationMode: "codex" } });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "入场" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "入场", prompt: "清禾走入客舱" });
  const other = createShot({ episodeId: episode.id, code: "SH002", title: "后镜" });
  const originals = (["identity-face", "stage-outfit"] as const).map(itemType => {
    const item = createAssetItem({ dramaId: drama.id, kind: "character", entityName: "清禾", entityCode: "QH", itemType,
      title: itemType, prompt: "固定圆脸，黑色长发，白色长袍" });
    const path = join(directory, `${item.id}.png`); writeFileSync(path, "original image");
    const asset = createUploadedAsset({ dramaId: drama.id, kind: "image", path, mime: "image/png", bytes: 14, sha256: item.id });
    run("UPDATE assets SET asset_item_id=? WHERE id=?", item.id, asset.id);
    run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", asset.id, item.id);
    for (const s of [shot, other]) assert.ok(addShotAssetRef({ shotId: s.id, itemId: item.id }).ok);
    return getAssetItem(item.id)!;
  });
  const path = join(directory, `${shot.id}.png`); writeFileSync(path, "candidate");
  const candidate = createShotAsset({ dramaId: drama.id, shotId: shot.id, kind: "image", mime: "image/png", path, bytes: 9, sha256: shot.id });
  const context = formalCorrectionContext(shot.id, candidate.id, true)!;
  const corrections = context.assets.map(a => ({ itemId: a.itemId, assetId: a.assetId, ruleId: "ASSET_FORM" as const,
    quote: "固定圆脸", location: "原图面部", observation: "原图为细长脸", instruction: "恢复固定圆脸，不改变发型服装" }));
  const audit = (approved = true) => ({ approved, reason: approved ? "原图自身违背固定脸型" : "原图正确，是分镜没有遵循",
    checks: corrections.map(c => ({ itemId: c.itemId, assetId: c.assetId, valid: approved, evidence: "原图面部与契约逐项比较" })) });
  function receipt(approved = true) {
    const result = createJob({ capability: "text", targetType: "shot", targetId: shot.id, profileId: "text-codex-local",
      request: formalCorrectionAuditRequest(context, corrections) });
    assert.ok(result.ok);
    run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson(audit(approved)) }), result.job.id);
    return result.job.id;
  }
  return { drama, episode, shot, other, candidate, originals, context, corrections, audit, receipt };
}

test("正式资产修订先核对原图与契约，文字模式、伪造引文及跨镜候选不能发起", () => {
  const f = fixture();
  const input = assetDiscoveryInput(f.shot.id, "形制错误", "repair", f.candidate.id, true);
  const proposal = { decision: "correct-asset", reason: "确认原资产缺陷", entities: [], corrections: f.corrections };
  assert.equal(parseAssetDiscovery(toJson(proposal), input).decision, "correct-asset");
  assert.equal(assetDiscoveryRequest(input).referenceImages!.length, 3);
  assert.throws(() => parseAssetDiscovery(toJson(proposal), { ...input, formal: { ...f.context, visualAvailable: false } }), /视觉/);
  assert.throws(() => validateFormalCorrections(f.context, [{ ...f.corrections[0]!, quote: "不存在的确认脸型" }]), /逐字/);
  assert.equal(formalCorrectionContext(f.other.id, f.candidate.id, true), undefined);
  assert.throws(() => parseAssetDiscovery(toJson({ ...proposal, decision: "mount" }), input), /矛盾/);
});

test("双资产修订重连新面部依赖，只替换目标镜，原正式版和其他镜头保持不动", () => {
  const f = fixture();
  const oldDeps = listDependencies(f.originals[1]!.id);
  // Reverse proposal order to ensure this is two-phase, not input-order dependent.
  f.corrections.reverse();
  const ids = applyFormalCorrections(f.shot.id, f.context, f.corrections, f.receipt());
  const items = ids.map(id => getAssetItem(id)!);
  const face = items.find(i => i.itemType === "identity-face")!, outfit = items.find(i => i.itemType === "stage-outfit")!;
  assert.equal(listDependencies(outfit.id)[0]!.dependsOnId, face.id);
  assert.deepEqual(listDependencies(f.originals[1]!.id), oldDeps);
  assert.deepEqual(listShotAssetRefs(f.other.id).map(r => r.itemId).sort(), f.originals.map(i => i.id).sort());
  assert.deepEqual(listShotAssetRefs(f.shot.id).map(r => r.itemId).sort(), ids.sort());
  assert.ok(items.every(i => i.status === "draft" && !i.approvedAssetId));
  for (const old of f.originals) assert.deepEqual(getAssetItem(old.id), old);
  assert.equal(assetVisualNotes(face.specJson).formalAssetCorrection, undefined);
  assert.equal(assetVisualNotes(face.specJson)["视觉修订要求"], "恢复固定圆脸，不改变发型服装");
});

test("独立审核缺原图、非视觉适配器、未通过或矛盾证据均不能新建纠形版本", () => {
  for (const scenario of ["denied", "no-images", "wrong-profile", "contradiction"]) {
    const f = fixture(), id = f.receipt(scenario !== "denied");
    if (scenario === "no-images") run("UPDATE jobs SET input_json=json_remove(input_json,'$.referenceImages') WHERE id=?", id);
    if (scenario === "wrong-profile") run("UPDATE jobs SET profile_snapshot_json=? WHERE id=?", toJson({ adapter: "deepseek" }), id);
    if (scenario === "contradiction") assert.throws(() => parseFormalCorrectionAudit(toJson({ ...f.audit(false), approved: true }), f.context, f.corrections), /矛盾/);
    else assert.throws(() => applyFormalCorrections(f.shot.id, f.context, f.corrections, id), /回执|未通过/);
    assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM asset_items WHERE drama_id=?", f.drama.id)!.n, 2);
  }
});

test("人工改设定或原文件改变后旧审核不能应用；同一资产两代上限不会无穷派生", () => {
  for (const change of ["contract", "file"]) {
    const f = fixture(), receipt = f.receipt();
    if (change === "contract") run("UPDATE asset_items SET prompt='人工已确认的新设定' WHERE id=?", f.originals[0]!.id);
    else writeFileSync(f.context.assets[0]!.path, "changed original image with different length");
    assert.throws(() => applyFormalCorrections(f.shot.id, f.context, f.corrections, receipt), /已变化/);
  }
  const f = fixture();
  assert.throws(() => validateFormalCorrections({ ...f.context, assets: f.context.assets.map(a => ({ ...a, depth: 2 })) }, f.corrections), /两代/);
});

test("相同原资产及修订在另一镜复用同一草稿，已作废的修订不自动复活", () => {
  const f = fixture(), ids = applyFormalCorrections(f.shot.id, f.context, f.corrections, f.receipt());
  const path = join(directory, `${f.other.id}.png`); writeFileSync(path, "other candidate");
  const candidate = createShotAsset({ dramaId: f.drama.id, shotId: f.other.id, kind: "image", mime: "image/png", path, bytes: 15, sha256: f.other.id });
  const context = formalCorrectionContext(f.other.id, candidate.id, true)!;
  const result = createJob({ capability: "text", targetType: "shot", targetId: f.other.id, profileId: "text-codex-local",
    request: formalCorrectionAuditRequest(context, f.corrections) }); assert.ok(result.ok);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson(f.audit()) }), result.job.id);
  assert.deepEqual(applyFormalCorrections(f.other.id, context, f.corrections, result.job.id), ids);
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM asset_items WHERE drama_id=?", f.drama.id)!.n, 4);
  // Put originals back to emulate an explicit user rollback, not a repeated tick.
  run("DELETE FROM shot_asset_refs WHERE shot_id=?", f.other.id);
  for (const item of f.originals) assert.ok(addShotAssetRef({ shotId: f.other.id, itemId: item.id }).ok);
  run("UPDATE asset_items SET status='archived' WHERE id=?", ids[0]!);
  assert.throws(() => applyFormalCorrections(f.other.id, context, f.corrections, result.job.id), /作废/);
  run("DELETE FROM asset_items WHERE id=?", ids[0]!);
  assert.throws(() => applyFormalCorrections(f.other.id, context, f.corrections, result.job.id), /作废/);
});

test("挂载写入失败时修订、依赖和全部挂载一同回滚", () => {
  const f = fixture(), receipt = f.receipt();
  db.exec(`CREATE TRIGGER fail_formal_mount BEFORE INSERT ON shot_asset_refs WHEN NEW.shot_id='${f.shot.id}' BEGIN SELECT RAISE(ABORT,'fixture mount failure'); END`);
  try { assert.throws(() => applyFormalCorrections(f.shot.id, f.context, f.corrections, receipt), /fixture mount failure/); }
  finally { db.exec("DROP TRIGGER fail_formal_mount"); }
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM asset_items WHERE drama_id=?", f.drama.id)!.n, 2);
  assert.deepEqual(listShotAssetRefs(f.shot.id).map(r => r.itemId).sort(), f.originals.map(i => i.id).sort());
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM asset_correction_variants WHERE source_item_id=?", f.originals[0]!.id)!.n, 0);
});
