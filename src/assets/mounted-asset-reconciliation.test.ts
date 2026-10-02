import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
const directory = mkdtempSync(join(tmpdir(), "starforge-mounted-reconciliation-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, all, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, getShot, updateShot, createShotAsset, selectAsset } = await import("../domain.ts");
const { createAssetItem, getAssetItem } = await import("./asset-items.ts");
const { addShotAssetRef, listShotAssetRefs } = await import("./shot-refs.ts");
const { assetDiscoveryInput, assetDiscoveryRequest } = await import("./runtime-asset-discovery.ts");
const { createJob } = await import("../engine/runner.ts");
const { mountedReconciliationContext, mountedReconciliationCurrent, mountedReconciliationRequest,
  mountedReconciliationAuditRequest, parseMountedReconciliation, parseMountedReconciliationAudit,
  applyMountedReconciliation, mountedReconciliationBindings } = await import("./mounted-asset-reconciliation.ts");
const { localSceneAliases } = await import("./scene-asset-binding.ts");
const { propAssetPreparationIssue, inspectPropContinuity } = await import("../shots/prop-continuity.ts");
const { assetCoverageBasis, recordAssetCoverageBasis } = await import("./asset-coverage-basis.ts");
const { shotSchedulingDependencies } = await import("../pipeline/scheduling-dependencies.ts");
const { codexOutputSchemaIssues } = await import("../providers/codex-output-schema.ts");
const { assetOutputDiagnostic, assetOutputRepairRequest } = await import("./asset-discovery-output-repair.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
function job(shotId: string, request: any, output: unknown) {
  const created = createJob({ capability: "text", targetType: "shot", targetId: shotId, profileId: "text-codex-local", request });
  assert.ok(created.ok); run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson(output) }), created.job.id);
  return created.job.id;
}
function fixture() {
  const drama = createDrama({ title: "两纸非同物" }), episode = createEpisode({ dramaId: drama.id, code: "E06", title: "旧字" });
  const first = "苏昭宁刚写完的纸放在桌案上，旧纸片仍在谢沉渊手中。";
  const last = "苏昭宁刚写完的纸与旧纸片并排放在桌案上，旧纸片带半个昭字与十年前烧痕。";
  const shot = createShot({ episodeId: episode.id, code: "SH007", title: "两纸", prompt: first,
    specJson: toJson({ firstFrame: first, lastFrame: last, beats: [{ action: "旧纸片带半个昭字与十年前烧痕，苏昭宁刚写完的纸在旁对照。" }] }) });
  const next = createShot({ episodeId: episode.id, code: "SH008", title: "接续", prompt: last, specJson: toJson({ firstFrame: last, lastFrame: last }) });
  const names = ["苏昭宁新写纸页", "十年前旧纸片", "苏昭宁刚写完的纸", "旧纸片", "桌案"];
  const items = names.map((entityName, index) => createAssetItem({ dramaId: drama.id, kind: "prop", entityCode: `P${index}`,
    entityName, itemType: "prop-master", title: entityName, specJson: toJson({ provenance: { source: "shot-asset-mounting", createdAs: "draft" } }) }));
  items.forEach(item => assert.ok(addShotAssetRef({ shotId: shot.id, itemId: item.id }).ok));
  items.slice(0, 2).forEach(item => assert.ok(addShotAssetRef({ shotId: next.id, itemId: item.id }).ok));
  const inventory: any = { decision: "covered", reason: "实际两张不同的纸与一张桌案，各别名重复，不应补建", corrections: [],
    entities: [items[2]!, items[3]!, items[4]!].map(item => ({ kind: "prop", name: item.entityName, quote: first,
      visual: "按确认剧情展示该物件", reason: "画面中明确出现" })) };
  const input = assetDiscoveryInput(shot.id, "完整清点", "inventory"), inventoryJobId = job(shot.id, assetDiscoveryRequest(input), inventory);
  const context = mountedReconciliationContext(shot.id, inventory, inventoryJobId)!; assert.ok(context);
  const proposal: any = { decision: "reconcile", reason: "两组名称各对应一张纸，两纸不同", groups: [
    { name: names[2], keepItemId: items[0]!.id, duplicateItemIds: [items[2]!.id], quote: first, reason: "现场苏昭宁刚写的同一新纸，保留跨镜 ID" },
    { name: names[3], keepItemId: items[1]!.id, duplicateItemIds: [items[3]!.id], quote: first, reason: "谢沉渊手中同一旧纸，十年前残字烧痕，区别新纸" },
    { name: names[4], keepItemId: items[4]!.id, duplicateItemIds: [], quote: first, reason: "两纸承载面，桌案不是纸" },
  ] };
  return { drama, episode, shot, next, first, last, items, inventory, inventoryJobId, context, proposal };
}
function audited(f: ReturnType<typeof fixture>, approved = true) {
  const proposalJobId = job(f.shot.id, mountedReconciliationRequest(f.context), f.proposal);
  const report = { approved, reason: approved ? "确为两个物件，各自名称重复" : "物件来源存在歧义，不能合并", checks: f.proposal.groups.filter((group: any) => group.duplicateItemIds.length).map((group: any) => ({
    name: group.name, valid: approved, evidence: `依据本镜持有人与年代确认${group.name}的全部 ID 对应，且和其他组物件不同。` })) };
  const auditJobId = job(f.shot.id, mountedReconciliationAuditRequest(f.context, f.proposal), report);
  return { proposalJobId, auditJobId, report };
}

function refusalFixture() {
  const f = fixture();
  const first = f.first + "军报誊抄小吏携纸入门，小吏站在桌案旁。";
  updateShot(f.shot.id, { specJson: toJson({ firstFrame: first, lastFrame: f.last }) });
  const people = ["军报誊抄小吏", "小吏"].flatMap((entityName, index) =>
    (["identity-face", "stage-outfit"] as const).map(itemType => {
      const item = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: `CLERK${index}`,
        entityName, itemType, title: entityName, specJson: toJson({
          provenance: { source: "shot-asset-mounting", createdAs: "draft" },
          一致性理由: "同一名携纸入门并停在桌旁的小吏" }) });
      assert.ok(addShotAssetRef({ shotId: f.shot.id, itemId: item.id }).ok);
      if (!index) run("UPDATE asset_items SET status='approved' WHERE id=?", item.id);
      return item;
    }));
  const inventory: any = { decision: "needs-decision", reason: "同一小吏和纸页存在重复挂载，无法唯一覆盖", entities: [], corrections: [] };
  const inventoryJobId = job(f.shot.id, assetDiscoveryRequest(assetDiscoveryInput(f.shot.id, "完整清点", "inventory")), inventory);
  const context = mountedReconciliationContext(f.shot.id, inventory, inventoryJobId)!;
  assert.ok(context, "空清单否决也应进入独立重复身份提案，而非永久等待人工");
  const proposal = { ...f.proposal, groups: [...f.proposal.groups.map((group: any) => ({ ...group, companionItemIds: [] })), {
    name: "小吏", keepItemId: people[0]!.id, companionItemIds: [people[1]!.id],
    duplicateItemIds: [people[2]!.id, people[3]!.id], quote: first, reason: "同一入门持纸者，保留原正式面部和全身，不混搭" }] };
  return { ...f, first, people, inventory, inventoryJobId, context, proposal };
}

test("空实体否决进入人物/道具整理；独立审核后成对撤下重复草稿，不伪造覆盖", () => {
  const f = refusalFixture(), proof = audited(f);
  for (const request of [mountedReconciliationRequest(f.context), mountedReconciliationAuditRequest(f.context, f.proposal)])
    assert.deepEqual(codexOutputSchemaIssues(request.options?.codexOutputSchema), []);
  assert.equal(mountedReconciliationCurrent(JSON.parse(toJson(f.context))), true);
  const before = all("SELECT * FROM asset_items ORDER BY id");
  assert.equal(applyMountedReconciliation(f.context, f.proposal, proof.proposalJobId, proof.auditJobId), 4);
  assert.deepEqual(all("SELECT * FROM asset_items ORDER BY id"), before);
  assert.equal(assetCoverageBasis(f.shot.id), "unknown", "整理不等于完整清点已覆盖");
  assert.deepEqual(localSceneAliases(f.shot.id, f.people[0]!.id), ["小吏"]);
  assert.deepEqual(localSceneAliases(f.shot.id, f.people[1]!.id), ["小吏"]);
  assert.deepEqual(localSceneAliases(f.next.id, f.people[0]!.id), []);
});

for (const fault of ["half-pair", "mixed-identity", "formal-duplicate", "distinct", "new-job", "changed-selection", "audit-denial"] as const)
test(`人物成对整理保护 ${fault}，不撤挂或批准资产`, () => {
  const f = refusalFixture(), before = all("SELECT * FROM shot_asset_refs ORDER BY id");
  const proposal = structuredClone(f.proposal), group = proposal.groups.at(-1)!;
  if (fault === "half-pair") group.duplicateItemIds.pop();
  if (fault === "mixed-identity") {
    group.companionItemIds = [f.people[3]!.id]; group.duplicateItemIds = [f.people[2]!.id, f.people[1]!.id];
  }
  if (fault === "formal-duplicate" || fault === "distinct") {
    if (fault === "formal-duplicate") run("UPDATE asset_items SET status='approved' WHERE id=?", f.people[2]!.id);
    else run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ continuity: { distinctFrom: ["军报誊抄小吏"] } }), f.people[2]!.id);
    assert.equal(mountedReconciliationCurrent(f.context), false);
    const refreshed = mountedReconciliationContext(f.shot.id, f.inventory, f.inventoryJobId)!;
    assert.throws(() => parseMountedReconciliation(toJson(proposal), refreshed));
  } else if (fault === "new-job" || fault === "changed-selection" || fault === "audit-denial") {
    const proof = audited(f, fault !== "audit-denial");
    if (fault === "new-job") createJob({ capability: "text", targetType: "asset-item", targetId: f.people[2]!.id,
      profileId: "text-codex-local", request: { prompt: "开始准备资产" } });
    if (fault === "changed-selection") {
      const asset = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path: "fixture-only", bytes: 1, sha256: "new-choice" });
      selectAsset(f.shot.id, asset.id);
    }
    assert.throws(() => applyMountedReconciliation(f.context, proposal, proof.proposalJobId, proof.auditJobId));
  } else assert.throws(() => parseMountedReconciliation(toJson(proposal), f.context));
  assert.deepEqual(all("SELECT * FROM shot_asset_refs ORDER BY id"), before);
});

test("人物引用优先级按整对比较，不因脸和衣服各自引用数不同而强迫混搭", () => {
  const f = refusalFixture();
  f.people.forEach(item => run("UPDATE asset_items SET status='draft' WHERE id=?", item.id));
  const another = createShot({ episodeId: f.episode.id, code: "SH009", title: "另镜", prompt: f.first });
  for (const shotId of [f.next.id, another.id]) assert.ok(addShotAssetRef({ shotId, itemId: f.people[0]!.id }).ok);
  assert.ok(addShotAssetRef({ shotId: f.next.id, itemId: f.people[3]!.id }).ok);
  const context = mountedReconciliationContext(f.shot.id, f.inventory, f.inventoryJobId)!;
  assert.doesNotThrow(() => parseMountedReconciliation(toJson(f.proposal), context));
});
test("两个严格 schema 均有效；原覆盖文字不是整理授权", () => {
  const f = fixture();
  for (const request of [mountedReconciliationRequest(f.context), mountedReconciliationAuditRequest(f.context, f.proposal)])
    assert.deepEqual(codexOutputSchemaIssues(request.options?.codexOutputSchema), []);
  assert.equal(listShotAssetRefs(f.shot.id).length, 5); assert.deepEqual(mountedReconciliationBindings(f.shot.id), []);
  assert.match(mountedReconciliationAuditRequest(f.context, f.proposal).prompt, /同字迹|十年前/);
  assert.equal(mountedReconciliationRequest(f.context).prompt.includes('"inventoryRequest"'), false);
  assert.equal(mountedReconciliationAuditRequest(f.context, f.proposal).prompt.includes('"inventoryRequest"'), false);
  assert.match(mountedReconciliationRequest(f.context).prompt, /不能取 description/);
});

test("原登记用途进入待核证据，不能因没有造型图而隐藏身份来源", () => {
  const f = fixture();
  run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ provenance: { source: "shot-asset-mounting", createdAs: "draft" },
    来源: "AI 从确认分镜推导", 一致性: "cross-shot", 一致性理由: "现场刚写完并与十年前旧纸对照的新纸" }), f.items[0]!.id);
  assert.equal(mountedReconciliationCurrent(f.context), false);
  const context = mountedReconciliationContext(f.shot.id, f.inventory, f.inventoryJobId)!;
  assert.equal(context.candidates.find(item => item.itemId === f.items[0]!.id)!.registration.reason, "现场刚写完并与十年前旧纸对照的新纸");
  assert.match(mountedReconciliationAuditRequest(context, f.proposal).prompt, /原登记用途/);
});

test("非法引文诊断指明具体道具和可见字段，不以泛化错误反复重写", () => {
  const f = fixture(), proposal = structuredClone(f.proposal);
  proposal.groups[0].quote = "桌面上已有刚写完的纸。";
  assert.throws(() => parseMountedReconciliation(toJson(proposal), f.context), /苏昭宁刚写完的纸.*完整名称/u);
  proposal.groups[0].quote = "苏昭宁刚写完的纸出现在摄影描述。";
  assert.throws(() => parseMountedReconciliation(toJson(proposal), f.context), /苏昭宁刚写完的纸.*firstFrame.*description/u);
});

test("检查点 JSON 往返后仍可核验来源，不能因 SQLite 行原型丢失整理进度", () => {
  const f = fixture(), restored = JSON.parse(toJson(f.context));
  assert.equal(mountedReconciliationCurrent(restored), true);
  const proof = audited(f);
  assert.equal(applyMountedReconciliation(restored, f.proposal, proof.proposalJobId, proof.auditJobId), 2);
});
test("独立审核后只整理本镜重复挂载，保留跨镜稳定 ID、所有资产和原任务", () => {
  const f = fixture(), proof = audited(f), items = all("SELECT * FROM asset_items ORDER BY id"), jobs = all("SELECT * FROM jobs ORDER BY id"), next = listShotAssetRefs(f.next.id);
  assert.ok(propAssetPreparationIssue(f.items[0]!.id, new Set([f.shot.id])));
  assert.equal(applyMountedReconciliation(f.context, f.proposal, proof.proposalJobId, proof.auditJobId), 2);
  assert.deepEqual(listShotAssetRefs(f.shot.id).map(ref => ref.itemId).sort(), [f.items[0]!.id, f.items[1]!.id, f.items[4]!.id].sort());
  assert.deepEqual(listShotAssetRefs(f.next.id), next); assert.deepEqual(all("SELECT * FROM asset_items ORDER BY id"), items);
  assert.deepEqual(all("SELECT * FROM jobs ORDER BY id"), jobs); assert.equal(propAssetPreparationIssue(f.items[0]!.id, new Set([f.shot.id])), null);
  assert.deepEqual(localSceneAliases(f.shot.id, f.items[0]!.id), [f.items[2]!.entityName]);
  assert.deepEqual(localSceneAliases(f.next.id, f.items[0]!.id), []);
  assert.equal(getAssetItem(f.items[0]!.id)!.status, "draft"); assert.ok(listShotAssetRefs(f.shot.id).every(ref => !ref.ready));
  recordAssetCoverageBasis(f.shot.id, "test"); assert.equal(assetCoverageBasis(f.shot.id), "current");
  const spec = JSON.parse(getShot(f.shot.id)!.specJson); assert.equal(spec.mountedReconciliation.removedRefs.length, 2);
  assert.equal(spec.mountedReconciliationHistory.length, 1);
  assert.ok(shotSchedulingDependencies(f.shot.id).includes(`row:jobs:${proof.auditJobId}`));
});
for (const fault of ["unknown-id", "repeated-id", "missing-group", "missing-candidate", "dialogue-only", "wrong-keep", "distinct", "archived", "foreign", "variant"] as const)
test(`整理提案拒绝 ${fault}，无业务变化`, () => {
  const f = fixture(), proposal = structuredClone(f.proposal), context = structuredClone(f.context);
  if (fault === "unknown-id") proposal.groups[0].duplicateItemIds = ["unknown"];
  if (fault === "repeated-id") proposal.groups[1].duplicateItemIds = proposal.groups[0].duplicateItemIds;
  if (fault === "missing-group") proposal.groups.pop();
  if (fault === "missing-candidate") proposal.groups[0].duplicateItemIds = [];
  if (fault === "dialogue-only") proposal.groups[0].quote = "苏昭宁说：苏昭宁刚写完的纸在这里。";
  if (fault === "wrong-keep") { const group = proposal.groups[0]; [group.keepItemId, group.duplicateItemIds[0]] = [group.duplicateItemIds[0], group.keepItemId]; }
  if (fault === "distinct") context.candidates.find(item => item.itemId === f.items[0]!.id)!.distinctFrom = [f.items[2]!.entityName];
  if (fault === "archived") context.candidates[0]!.status = "archived";
  if (fault === "foreign") context.candidates[0]!.dramaId = "another-drama";
  if (fault === "variant") context.candidates.find(item => item.itemId === f.items[2]!.id)!.variant = "B";
  const before = all("SELECT * FROM shot_asset_refs ORDER BY id");
  assert.throws(() => parseMountedReconciliation(toJson(proposal), context)); assert.deepEqual(all("SELECT * FROM shot_asset_refs ORDER BY id"), before);
});
for (const occupation of ["image", "job", "manual", "approved", "reference-role"] as const) test(`已有 ${occupation} 的重复项不能撤挂`, () => {
  const f = fixture(), item = f.items[2]!;
  if (occupation === "image") { const asset = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path: "not-real", bytes: 1, sha256: "test-image" });
    run("UPDATE assets SET asset_item_id=? WHERE id=?", item.id, asset.id); }
  if (occupation === "job") { const created = createJob({ capability: "text", targetType: "asset-item", targetId: item.id, profileId: "text-codex-local", request: { prompt: "design" } }); assert.ok(created.ok); }
  if (occupation === "manual") run("UPDATE asset_items SET spec_json='{}' WHERE id=?", item.id);
  if (occupation === "approved") run("UPDATE asset_items SET status='approved' WHERE id=?", item.id);
  if (occupation === "reference-role") run("UPDATE shot_asset_refs SET role='first_frame' WHERE shot_id=? AND item_id=?", f.shot.id, item.id);
  assert.equal(mountedReconciliationCurrent(f.context), false);
  const context = mountedReconciliationContext(f.shot.id, f.inventory, f.inventoryJobId)!;
  assert.throws(() => parseMountedReconciliation(toJson(f.proposal), context));
});
test("有效否决保留全部挂载，不作为格式错误重试到通过", () => {
  const f = fixture(), proof = audited(f, false), before = all("SELECT * FROM shot_asset_refs ORDER BY id");
  assert.equal(parseMountedReconciliationAudit(toJson(proof.report), f.context, f.proposal).approved, false);
  assert.throws(() => applyMountedReconciliation(f.context, f.proposal, proof.proposalJobId, proof.auditJobId), /未通过/);
  assert.deepEqual(all("SELECT * FROM shot_asset_refs ORDER BY id"), before);
});
for (const fault of ["no-audit", "wrong-owner", "wrong-schema", "wrong-proposal", "old-inventory"] as const) test(`回执 ${fault} 不得应用`, () => {
  const f = fixture(), proof = audited(f), before = all("SELECT * FROM shot_asset_refs ORDER BY id");
  if (fault === "no-audit") proof.auditJobId = f.inventoryJobId;
  if (fault === "wrong-owner" || fault === "wrong-schema") {
    const request = mountedReconciliationAuditRequest(f.context, f.proposal);
    request.options![fault === "wrong-owner" ? "pipelineOwner" : "codexOutputSchema"] = { runId: "different-run" };
    run("UPDATE jobs SET input_json=? WHERE id=?", toJson(request), proof.auditJobId);
  }
  if (fault === "wrong-proposal") f.proposal.reason = "不是原成功提案";
  if (fault === "old-inventory") run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ kind: "text", text: toJson({ ...f.inventory, reason: "changed" }) }), f.inventoryJobId);
  assert.throws(() => applyMountedReconciliation(f.context, f.proposal, proof.proposalJobId, proof.auditJobId));
  assert.deepEqual(all("SELECT * FROM shot_asset_refs ORDER BY id"), before);
});
test("改稿或人工优选令在途提案过期；批准证据不会批准坠地动作", () => {
  const f = fixture(), proof = audited(f);
  const asset = createShotAsset({ dramaId: f.drama.id, shotId: f.shot.id, kind: "image", mime: "image/png", path: "not-real", bytes: 1, sha256: "test-image" });
  selectAsset(f.shot.id, asset.id); assert.equal(mountedReconciliationCurrent(f.context), false);
  assert.throws(() => applyMountedReconciliation(f.context, f.proposal, proof.proposalJobId, proof.auditJobId), /变化/);
  run("UPDATE assets SET selected=0 WHERE id=?", asset.id); applyMountedReconciliation(f.context, f.proposal, proof.proposalJobId, proof.auditJobId);
  updateShot(f.shot.id, { videoPrompt: "苏昭宁刚写完的纸坠落地面。" });
  assert.ok(inspectPropContinuity(f.shot.id).some(finding => finding.propName === f.items[0]!.entityName));
  updateShot(f.shot.id, { prompt: "纸张不再出现，人物离开。" }); assert.deepEqual(mountedReconciliationBindings(f.shot.id), []);
  assert.equal(assetCoverageBasis(f.shot.id), "unknown");
});
test("正常图片准备进度不撤销局部同一性；别名契约变化撤销证明及覆盖", () => {
  const f = fixture(), proof = audited(f); applyMountedReconciliation(f.context, f.proposal, proof.proposalJobId, proof.auditJobId);
  recordAssetCoverageBasis(f.shot.id, "test");
  run("UPDATE asset_items SET status='approved',spec_json=? WHERE id=?", toJson({ aiDesignBrief: { prompt: "normal preparation" } }), f.items[0]!.id);
  assert.equal(mountedReconciliationBindings(f.shot.id).length, 2); assert.equal(assetCoverageBasis(f.shot.id), "current");
  run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ continuity: { distinctFrom: [f.items[2]!.entityName] } }), f.items[0]!.id);
  assert.deepEqual(mountedReconciliationBindings(f.shot.id), []); assert.equal(assetCoverageBasis(f.shot.id), "stale");
});

test("已撤挂草稿的人工身份修改也撤销证明，调度跟踪全部来源条目", () => {
  const f = fixture(), proof = audited(f);
  applyMountedReconciliation(f.context, f.proposal, proof.proposalJobId, proof.auditJobId);
  recordAssetCoverageBasis(f.shot.id, "test");
  assert.ok(shotSchedulingDependencies(f.shot.id).includes(`item:${f.items[2]!.id}`));
  run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ continuity: { distinctFrom: [f.items[0]!.entityName] } }), f.items[2]!.id);
  assert.deepEqual(mountedReconciliationBindings(f.shot.id), []);
  assert.equal(assetCoverageBasis(f.shot.id), "stale");
});

for (const change of ["registration", "variant"] as const) test(`撤挂来源的 ${change} 变化撤销局部对应而不修改资产`, () => {
  const f = fixture(), proof = audited(f);
  applyMountedReconciliation(f.context, f.proposal, proof.proposalJobId, proof.auditJobId);
  if (change === "variant") run("UPDATE asset_items SET variant='B' WHERE id=?", f.items[2]!.id);
  else run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ 一致性理由: "这是另一张不同的纸，不是原来的现场新纸" }), f.items[2]!.id);
  assert.deepEqual(mountedReconciliationBindings(f.shot.id), []);
});
for (const audit of [false, true]) test(`整理 ${audit ? "审核" : "提案"} 可带诊断修复且匹配原成功回执`, () => {
  const f = fixture(); let request = audit ? mountedReconciliationAuditRequest(f.context, f.proposal) : mountedReconciliationRequest(f.context);
  const diagnostic = assetOutputDiagnostic(request, f.context.signature, "invalid-original", "遗漏旧纸组", "{bad");
  request = assetOutputRepairRequest(request, diagnostic);
  const proposalJobId = job(f.shot.id, audit ? mountedReconciliationRequest(f.context) : request, f.proposal);
  const report = { approved: true, reason: "独立具体核验身份", checks: f.proposal.groups.filter((group: any) => group.duplicateItemIds.length).map((group: any) => ({ name: group.name, valid: true, evidence: "两纸来源、年代和持有人对应，和其他组为不同物件。" })) };
  const auditJobId = job(f.shot.id, audit ? request : mountedReconciliationAuditRequest(f.context, f.proposal), report);
  assert.equal(applyMountedReconciliation(f.context, f.proposal, proposalJobId, auditJobId), 2);
});

test("只独立核验实际撤挂的两纸，不认证或重规划未改动的桌案", () => {
  const f = fixture(), proof = audited(f), extra = structuredClone(proof.report);
  assert.equal(proof.report.checks.length, 2);
  extra.checks.push({ name: "桌案", valid: false, evidence: "原桌案来自其他场景，需要单独核对，不是重复挂载整理动作。" });
  assert.throws(() => parseMountedReconciliationAudit(toJson(extra), f.context, f.proposal), /额外认证/u);
  const table = getAssetItem(f.items[4]!.id), refs = listShotAssetRefs(f.shot.id).filter(ref => ref.itemId === table!.id);
  applyMountedReconciliation(f.context, f.proposal, proof.proposalJobId, proof.auditJobId);
  assert.deepEqual(getAssetItem(f.items[4]!.id), table);
  assert.deepEqual(listShotAssetRefs(f.shot.id).filter(ref => ref.itemId === table!.id), refs);
  assert.ok(mountedReconciliationBindings(f.shot.id).every(binding => binding.mention !== "桌案"));
});
