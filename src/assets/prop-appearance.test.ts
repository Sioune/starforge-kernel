import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
const directory = mkdtempSync(join(tmpdir(), "starforge-prop-appearance-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, all, get, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, getShot, updateShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { createAssetItem, getAssetItem, approveAssetDesignBrief } = await import("./asset-items.ts");
const { addShotAssetRef, listShotAssetRefs, removeShotAssetRef } = await import("./shot-refs.ts");
const { createJob } = await import("../engine/runner.ts");
const { localSceneAliases } = await import("./scene-asset-binding.ts");
const { propAssetPreparationIssue, inspectPropContinuity } = await import("../shots/prop-continuity.ts");
const { assetCoverageBasis, recordAssetCoverageBasis } = await import("./asset-coverage-basis.ts");
const { shotSchedulingDependencies } = await import("../pipeline/scheduling-dependencies.ts");
const { propAppearanceContext, propAppearanceCurrent, propAppearanceRequest, propAppearanceAuditRequest,
  parsePropAppearance, parsePropAppearanceAudit, applyPropAppearance, propAppearanceBindings } = await import("./prop-appearance.ts");
const { propAppearanceFormOnlyAcrossScenes, propAppearanceDependencies } = await import("./prop-appearance.ts");
const { keyframeContinuityPreview } = await import("../shots/keyframe-image-qc.ts");
const { codexOutputSchemaIssues } = await import("../providers/codex-output-schema.ts");
const { assetOutputDiagnostic, assetOutputRepairRequest } = await import("./asset-discovery-output-repair.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
const owner = { pipelineId: "appearance-test", runId: "run-a", shotNodeId: "node-a" };
function job(shotId: string, request: any, output: unknown) {
  const created = createJob({ capability: "text", targetType: "shot", targetId: shotId, profileId: "text-codex-local",
    request: { ...request, options: { ...request.options, pipelineOwner: owner } } });
  assert.ok(created.ok); run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson(output) }), created.job.id);
  return created.job.id;
}
function fixture(consistency = "single-shot") {
  const drama = createDrama({ title: "两府同类家具" });
  const previousEpisode = createEpisode({ dramaId: drama.id, code: "E04", title: "侯府" });
  const episode = createEpisode({ dramaId: drama.id, code: "E06", title: "王府" });
  const source = createShot({ episodeId: previousEpisode.id, code: "SH006", title: "密报",
    prompt: "镇国侯府内室，苏靖坐在桌案后，密报展开在桌面。", specJson: toJson({ firstFrame: "镇国侯府内室，苏靖坐在桌案后，密报展开在桌面。" }) });
  const first = "摄政王府室内，苏昭宁和谢沉渊相对坐在桌案两侧，两张纸放在桌面。";
  const shot = createShot({ episodeId: episode.id, code: "SH007", title: "两纸", prompt: first, specJson: toJson({ firstFrame: first, lastFrame: first }) });
  const originalLocation = createAssetItem({ dramaId: drama.id, kind: "location", entityCode: "LOC1", entityName: "镇国侯府内室", itemType: "location-master", title: "侯府" });
  const location = createAssetItem({ dramaId: drama.id, kind: "location", entityCode: "LOC2", entityName: "摄政王府室内", itemType: "location-master", title: "王府" });
  const item = createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: "TABLE", entityName: "桌案", itemType: "prop-master", title: "桌案",
    prompt: "侯府深褐木宽案，四腿稳定，非皇室御案，无龙纹。",
    specJson: toJson({ 一致性: consistency, provenance: { source: "shot-asset-mounting", createdAs: "draft", firstShotId: source.id },
      aiDesignBrief: { usageContext: "侯府苏靖坐后苏昭宁立前，桌案支承密报。" }, continuity: { locks: ["不带金龙纹"], aliases: [], distinctFrom: [] } }) });
  addShotAssetRef({ shotId: source.id, itemId: originalLocation.id }); addShotAssetRef({ shotId: source.id, itemId: item.id });
  addShotAssetRef({ shotId: shot.id, itemId: location.id }); addShotAssetRef({ shotId: shot.id, itemId: item.id });
  const path = join(directory, item.id + ".png"); writeFileSync(path, Buffer.from("original-table-image"));
  const asset = createShotAsset({ dramaId: drama.id, shotId: source.id, kind: "image", mime: "image/png", path, bytes: 20, sha256: "original-table" });
  run("UPDATE assets SET asset_item_id=? WHERE id=?", item.id, asset.id); run("UPDATE asset_items SET status='approved',approved_asset_id=? WHERE id=?", asset.id, item.id);
  const context = propAppearanceContext(shot.id);
  return { drama, episode, source, shot, originalLocation, location, item, asset, path, context, first };
}
function plan(f: ReturnType<typeof fixture>, action: "reuse-form" | "scene-variant" = "reuse-form") {
  return { decision: "apply" as const, reason: "核对实物造型与当前用途，不推定两府是同一件桌案", actions: [{ itemId: f.item.id,
    action, mention: "桌案", quote: f.first, reason: action === "reuse-form" ? "两府均可采用相容的木案形制，不证明同一家具" : "当前确认两人相对坐，原窄深案接触面不能支持画面关系",
    visual: action === "reuse-form" ? "" : "摄政王府独立深褐木桌案，两侧座位和纸面接触关系可用，完整宽面四腿，不带金龙纹，不出现人物。" }] };
}
function audited(f: ReturnType<typeof fixture>, proposal = plan(f), approved = true) {
  const proposalJobId = job(f.shot.id, propAppearanceRequest(f.context!), proposal);
  const audit = { approved, reason: approved ? "当前用途与方案实质相容" : "原造型与当前剧情接触面仍有冲突", checks: proposal.actions.map(action => ({ itemId: action.itemId, valid: approved,
    evidence: "原实际木案形制、材质与当前两人对坐用途已经独立对照，不证明两府是同一件家具。" })) };
  const auditJobId = job(f.shot.id, propAppearanceAuditRequest(f.context!, proposal), audit);
  return { proposal, audit, proposalJobId, auditJobId };
}
test("不同地点的 single-shot 只是适用性检查输入；schema 有效并携带原实际图片", () => {
  const f = fixture(); assert.ok(f.context); assert.equal(propAppearanceCurrent(JSON.parse(toJson(f.context))), true);
  for (const request of [propAppearanceRequest(f.context), propAppearanceAuditRequest(f.context, plan(f))]) {
    assert.deepEqual(codexOutputSchemaIssues(request.options?.codexOutputSchema), []); assert.equal(request.referenceImages?.[0]?.path, f.path);
    assert.match(request.prompt, /不同宅院.*相容/u); assert.match(request.prompt, /不能只因地点名不同/u);
  }
  assert.deepEqual(propAppearanceBindings(f.shot.id), []);
});
test("相容造型复用不重画、不改正式版、不认证跨场景同一物件", () => {
  const f = fixture(), proof = audited(f), assets = all("SELECT * FROM assets"), items = all("SELECT * FROM asset_items"), refs = all("SELECT * FROM shot_asset_refs");
  assert.deepEqual(applyPropAppearance(f.context!, proof.proposal, proof.proposalJobId, proof.auditJobId, owner), []);
  assert.deepEqual(all("SELECT * FROM assets"), assets); assert.deepEqual(all("SELECT * FROM asset_items"), items); assert.deepEqual(all("SELECT * FROM shot_asset_refs"), refs);
  assert.equal(propAppearanceContext(f.shot.id), undefined); assert.match(propAppearanceBindings(f.shot.id)[0]!.reason, /不认证同一物件/u);
  const text = propAppearanceBindings(f.shot.id)[0]!.reason;
  updateShot(f.shot.id, { videoPrompt: "桌案坠落到地面。" }); assert.ok(inspectPropContinuity(f.shot.id).length); assert.ok(text);
});
test("实质冲突场景版只替换本镜引用，保留共享原条目、文件、其他镜头与锁定属性", () => {
  const f = fixture(), proof = audited(f, plan(f, "scene-variant")), original = getAssetItem(f.item.id), assets = all("SELECT * FROM assets"), refs = listShotAssetRefs(f.source.id);
  const ids = applyPropAppearance(f.context!, proof.proposal, proof.proposalJobId, proof.auditJobId, owner);
  assert.equal(ids.length, 1); assert.deepEqual(getAssetItem(f.item.id), original); assert.deepEqual(all("SELECT * FROM assets"), assets); assert.deepEqual(listShotAssetRefs(f.source.id), refs);
  const item = getAssetItem(ids[0]!)!, spec = JSON.parse(item.specJson);
  assert.equal(item.status, "draft"); assert.equal(item.approvedAssetId, null); assert.equal(spec.assetPreparationWorkflow.status, "brief-required");
  assert.equal(spec.aiDesignBrief, undefined); assert.deepEqual(spec.continuity.aliases, []); assert.deepEqual(spec.continuity.locks, ["不带金龙纹"]);
  assert.ok(item.entityName.startsWith("摄政王府室内·")); assert.equal(listShotAssetRefs(f.shot.id).some(ref => ref.itemId === f.item.id), false);
  assert.deepEqual(localSceneAliases(f.shot.id, item.id), ["桌案"]); assert.equal(propAssetPreparationIssue(item.id, new Set([f.shot.id])), null);
  assert.equal(propAppearanceContext(f.shot.id), undefined);
  recordAssetCoverageBasis(f.shot.id, "test-only-existing-inventory"); assert.equal(assetCoverageBasis(f.shot.id), "current");
  approveAssetDesignBrief(item.id, { prompt: "正常完成本场景独立木桌案形制，保留人工约束" });
  assert.deepEqual(localSceneAliases(f.shot.id, item.id), ["桌案"]); assert.equal(assetCoverageBasis(f.shot.id), "current");
  assert.ok(shotSchedulingDependencies(f.shot.id).includes(`row:jobs:${proof.auditJobId}`));
});
test("共享造型 ID 不把两府家具误纳入同一物件的跨镜状态审核；同场景真实接续保留", () => {
  const f = fixture(); selectAsset(f.source.id, f.asset.id);
  const proof = audited(f); applyPropAppearance(f.context!, proof.proposal, proof.proposalJobId, proof.auditJobId, owner);
  assert.equal(propAppearanceFormOnlyAcrossScenes(f.shot.id, f.source.id, f.item.id), true);
  assert.equal(keyframeContinuityPreview(f.shot.id)!.comparisons.some(anchor => anchor.entities.includes("桌案")), false);
  const previous = createShot({ episodeId: f.episode.id, code: "SH006", title: "王府前镜", prompt: f.first, specJson: toJson({ firstFrame: f.first }) });
  addShotAssetRef({ shotId: previous.id, itemId: f.location.id }); addShotAssetRef({ shotId: previous.id, itemId: f.item.id });
  assert.equal(propAppearanceFormOnlyAcrossScenes(f.shot.id, previous.id, f.item.id), false);
});
for (const fault of ["quote", "duplicate", "foreign-id", "reuse-mutates", "no-variant-brief"] as const) test(`提案 ${fault} 不得应用`, () => {
  const f = fixture(), proposal = plan(f, "scene-variant");
  if (fault === "quote") proposal.actions[0]!.quote = "派生提示词声称桌案是龙纹御案";
  if (fault === "duplicate") proposal.actions.push(proposal.actions[0]!);
  if (fault === "foreign-id") proposal.actions[0]!.itemId = "another-item";
  if (fault === "reuse-mutates") proposal.actions[0]!.action = "reuse-form";
  if (fault === "no-variant-brief") proposal.actions[0]!.visual = "";
  assert.throws(() => parsePropAppearance(toJson(proposal), f.context!));
});
test("有效否决不强制修成通过，也不偷偷创建新图", () => {
  const f = fixture(), proof = audited(f, plan(f), false), before = all("SELECT * FROM asset_items");
  assert.equal(parsePropAppearanceAudit(toJson(proof.audit), f.context!, proof.proposal).approved, false);
  assert.throws(() => applyPropAppearance(f.context!, proof.proposal, proof.proposalJobId, proof.auditJobId, owner), /未通过/u);
  assert.deepEqual(all("SELECT * FROM asset_items"), before);
});
for (const fault of ["story", "source-story", "shape", "file", "location", "manual-selection", "wrong-owner", "wrong-schema", "wrong-reference"] as const)
test(`在途 ${fault} 变化使旧方案失效，不触碰业务成果`, () => {
  const f = fixture(), proof = audited(f, plan(f, "scene-variant"));
  if (fault === "story") updateShot(f.shot.id, { prompt: "场景已改" });
  if (fault === "source-story") updateShot(f.source.id, { prompt: "原用途已改" });
  if (fault === "shape") run("UPDATE asset_items SET prompt='新造型' WHERE id=?", f.item.id);
  if (fault === "file") writeFileSync(f.path, Buffer.from("source image has been overwritten"));
  if (fault === "location") run("UPDATE asset_items SET entity_name='新地点' WHERE id=?", f.location.id);
  if (fault === "manual-selection") selectAsset(f.shot.id, createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path: f.path, bytes: 20, sha256: "manual" }).id);
  if (["wrong-owner", "wrong-schema", "wrong-reference"].includes(fault)) {
    const request = JSON.parse(get<any>("SELECT input_json FROM jobs WHERE id=?", proof.auditJobId)!.input_json);
    if (fault === "wrong-owner") request.options.pipelineOwner.runId = "another-run";
    if (fault === "wrong-schema") request.options.codexOutputSchema = {};
    if (fault === "wrong-reference") request.referenceImages = [];
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson(request), proof.auditJobId);
  }
  const refs = all("SELECT * FROM shot_asset_refs"), items = all("SELECT * FROM asset_items");
  assert.throws(() => applyPropAppearance(f.context!, proof.proposal, proof.proposalJobId, proof.auditJobId, owner));
  assert.deepEqual(all("SELECT * FROM shot_asset_refs"), refs); assert.deepEqual(all("SELECT * FROM asset_items"), items);
});
test("同地点与跨镜通用登记不增加检查；明确特殊角色引用不替换", () => {
  const cross = fixture("cross-shot"); assert.equal(cross.context, undefined);
  const same = fixture(); run("UPDATE shot_asset_refs SET item_id=? WHERE shot_id=? AND item_id=?", same.originalLocation.id, same.shot.id, same.location.id);
  assert.equal(propAppearanceContext(same.shot.id), undefined);
  const special = fixture(); run("UPDATE shot_asset_refs SET role='first_frame' WHERE shot_id=? AND item_id=?", special.shot.id, special.item.id);
  assert.equal(propAppearanceContext(special.shot.id), undefined);
});
test("有界格式反馈保留原造型图片、schema 和真实否决；原报告不改写", () => {
  const f = fixture(), request = propAppearanceRequest(f.context!);
  const diagnostic = assetOutputDiagnostic(request, f.context!.signature, "old-text", "缺少逐字用途引文", "错误输出");
  const repaired = assetOutputRepairRequest(request, diagnostic);
  assert.deepEqual(repaired.referenceImages, request.referenceImages); assert.deepEqual(repaired.options?.codexOutputSchema, request.options?.codexOutputSchema);
  assert.match(repaired.prompt, /缺少逐字用途引文/u); assert.match(repaired.prompt, /真实不成立/u);
});
for (const fault of ["null", "scalar-history", "empty", "invalid-sources", "invalid-applied", "invalid-plan"] as const)
test(`损坏旧证明 ${fault} 不使页面或依赖读取失败，也不沿用为有效审批`, () => {
  const f = fixture(), proof = audited(f);
  applyPropAppearance(f.context!, proof.proposal, proof.proposalJobId, proof.auditJobId, owner);
  const spec = JSON.parse(getShot(f.shot.id)!.specJson), saved = spec.propAppearance;
  const malformed = fault === "null" ? null : fault === "empty" ? {} : { ...saved,
    ...(fault === "invalid-sources" ? { context: { ...saved.context, sources: [null] } }
      : fault === "invalid-applied" ? { applied: [null] } : { plan: null }) };
  updateShot(f.shot.id, { specJson: toJson({ ...spec, propAppearance: malformed,
    propAppearanceHistory: fault === "scalar-history" ? "damaged" : [malformed] }) });
  assert.doesNotThrow(() => propAppearanceBindings(f.shot.id));
  assert.doesNotThrow(() => propAppearanceDependencies(f.shot.id));
  assert.deepEqual(propAppearanceBindings(f.shot.id), []); assert.ok(propAppearanceContext(f.shot.id));
});
for (const fault of ["source-map", "duplicate-map", "scene-visual", "scene-origin", "removed-ref-ledger"] as const)
test(`落地证明 ${fault} 被篡改后失效，真实成功回执不能认证不同的资产/落地结果`, () => {
  const f = fixture(), proof = audited(f, plan(f, "scene-variant"));
  const [id] = applyPropAppearance(f.context!, proof.proposal, proof.proposalJobId, proof.auditJobId, owner);
  const spec = JSON.parse(getShot(f.shot.id)!.specJson), saved = spec.propAppearance;
  if (fault === "source-map") saved.applied[0].sourceItemId = "different-source";
  if (fault === "duplicate-map") saved.applied.push(saved.applied[0]);
  if (fault === "removed-ref-ledger") saved.applied[0].removedRefIds = [];
  if (fault === "scene-visual" || fault === "scene-origin") {
    const itemSpec = JSON.parse(getAssetItem(id!)!.specJson);
    if (fault === "scene-visual") itemSpec.visualRequirement = "模型原先从未审核的另一个造型";
    else itemSpec.appearanceSource.sourceItemId = "different-source";
    run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson(itemSpec), id);
  }
  updateShot(f.shot.id, { specJson: toJson({ ...spec, propAppearance: saved, propAppearanceHistory: [saved] }) });
  assert.deepEqual(propAppearanceBindings(f.shot.id), []);
});
test("人工撤挂后重新挂载不得偷偷继承旧本镜复用审批", () => {
  const f = fixture(), proof = audited(f);
  applyPropAppearance(f.context!, proof.proposal, proof.proposalJobId, proof.auditJobId, owner);
  const ref = listShotAssetRefs(f.shot.id).find(ref => ref.itemId === f.item.id)!;
  assert.ok(removeShotAssetRef(f.shot.id, ref.id)); assert.ok(addShotAssetRef({ shotId: f.shot.id, itemId: f.item.id }).ok);
  assert.deepEqual(propAppearanceBindings(f.shot.id), []); assert.ok(propAppearanceContext(f.shot.id));
});
test("原正式图片不再是可读文件时，旧审批失效而非页面读取异常", () => {
  const f = fixture(), proof = audited(f);
  applyPropAppearance(f.context!, proof.proposal, proof.proposalJobId, proof.auditJobId, owner);
  unlinkSync(f.path); assert.doesNotThrow(() => propAppearanceBindings(f.shot.id));
  assert.deepEqual(propAppearanceBindings(f.shot.id), []);
});
