import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
const directory = mkdtempSync(join(tmpdir(), "starforge-scene-binding-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, run, toJson } = await import("../db.ts");
const { createDrama, createEpisode, createShot, getShot, updateShot } = await import("../domain.ts");
const { createAssetItem, listAssetItems, getAssetItem } = await import("./asset-items.ts");
const { addShotAssetRef, listShotAssetRefs, removeShotAssetRef } = await import("./shot-refs.ts");
const { assetDiscoveryInput, assetDiscoveryPlan, parseAssetDiscovery, assetDiscoveryRequest } = await import("./runtime-asset-discovery.ts");
const { sceneAssetContext, sceneBindingAuditRequest, parseSceneBindingAudit, assertSceneBindingApproval,
  localSceneAliases, validateSceneBindings } = await import("./scene-asset-binding.ts");
const { applyEpisodeMounting } = await import("./asset-mounting.ts");
const { assetCoverageBasis } = await import("./asset-coverage-basis.ts");
const { propAssetStoryIssue, inspectPropContinuity } = await import("../shots/prop-continuity.ts");
const { codexOutputSchemaIssues } = await import("../providers/codex-output-schema.ts");
const { createJob } = await import("../engine/runner.ts");
const { schedulingRead } = await import("../pipeline/scheduling-reads.ts");
const { shotSchedulingDependencies } = await import("../pipeline/scheduling-dependencies.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

function fixture(kind: "location" | "character" | "prop" = "location") {
  const drama = createDrama({ title: "同场景局部命名" }), episode = createEpisode({ dramaId: drama.id, code: "E34", title: "空地对峙" });
  const name = kind === "location" ? "人群让出的空地" : kind === "character" ? "病人" : "侯府密报";
  const mention = kind === "location" ? "空地" : kind === "character" ? "患者" : "密报";
  const first = `${name}位于客舱中，林见星面朝段魁，石砾在她侧前半步处。`;
  const last = `${name}位于客舱中，林见星面朝段魁，石砾在她侧前半步处，右手半抬。`;
  const current = `${mention}仍位于客舱中，林见星面朝段魁，石砾在她侧前半步处，右手半抬。`;
  const previous = createShot({ episodeId: episode.id, code: "SH003", title: "建立实体", prompt: first,
    specJson: toJson({ firstFrame: first, lastFrame: last }) });
  const shot = createShot({ episodeId: episode.id, code: "SH004", title: "简称", prompt: current,
    specJson: toJson({ firstFrame: current, lastFrame: current }) });
  const types = kind === "character" ? ["identity-face", "stage-outfit"] as const : [kind === "location" ? "location-master" : "prop-master"] as const;
  const items = types.map(itemType => createAssetItem({ dramaId: drama.id, kind, entityCode: "ONE", entityName: name, itemType, title: name }));
  for (const item of items) assert.ok(addShotAssetRef({ shotId: previous.id, itemId: item.id }).ok);
  const input = assetDiscoveryInput(shot.id, "完整清点", "inventory"); assert.ok(input.scene);
  const bindings = [{ kind, mention, itemIds: items.map(i => i.id), sourceQuote: first, reason: "同一客舱、相同对峙站位中的称呼延续" }];
  const report = { decision: "mount", reason: "复用邻镜已挂载实体", entities: [{ kind, name: mention, quote: current, visual: "沿用原资产", reason: "本镜明确可见" }], corrections: [], bindings };
  return { drama, episode, previous, shot, items, input, bindings, report, first, current, name, mention, kind };
}
function receipt(f: ReturnType<typeof fixture>, approved = true) {
  const request = sceneBindingAuditRequest(f.input.scene!, f.bindings);
  const created = createJob({ capability: "text", targetType: "shot", targetId: f.shot.id, profileId: "text-codex-local", request });
  assert.ok(created.ok);
  const audit = { approved, reason: approved ? "两镜位置及关系一致" : "存在不同实体可能", checks: f.bindings.map(b => ({ kind: b.kind, mention: b.mention,
    valid: approved, evidence: "两镜均在客舱中，林见星面对段魁、石砾位于侧前半步，称呼指向同一位置和状态。" })) };
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson(audit) }), created.job.id);
  return created.job.id;
}
function plan(f: ReturnType<typeof fixture>, jobId: string) {
  const result = assetDiscoveryPlan(f.input, parseAssetDiscovery(toJson(f.report), f.input), jobId);
  assert.ok(result.ok, !result.ok ? result.message : ""); return result.plan;
}

test("同场景短称以逐字来源和稳定 ID 提案；两个严格 schema 都有效，未复核不挂载", () => {
  const f = fixture(); assert.deepEqual(codexOutputSchemaIssues(assetDiscoveryRequest(f.input).options?.codexOutputSchema), []);
  assert.deepEqual(codexOutputSchemaIssues(sceneBindingAuditRequest(f.input.scene!, f.bindings).options?.codexOutputSchema), []);
  const result = assetDiscoveryPlan(f.input, parseAssetDiscovery(toJson(f.report), f.input));
  assert.equal(result.ok, false); if (!result.ok) assert.equal(result.code, "SCENE_BINDING_AUDIT_REQUIRED");
  assert.equal(listShotAssetRefs(f.shot.id).length, 0); assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 1);
});

function shortSourceFixture() {
  const f = fixture("prop");
  const previous = "太监站在殿中，双手托着封闭匣子。";
  const current = "太监仍托着匣子站在殿中，随后将匣子放在御前案面。";
  updateShot(f.previous.id, { prompt: previous, specJson: toJson({ firstFrame: previous, lastFrame: previous }) });
  updateShot(f.shot.id, { prompt: current, specJson: toJson({ firstFrame: current, lastFrame: current,
    sceneContinuity: { mode: "continuous", previousShotId: f.previous.id } }) });
  run("UPDATE asset_items SET entity_name='证物匣' WHERE id=?", f.items[0]!.id);
  const input = assetDiscoveryInput(f.shot.id, "全量清点", "inventory"); assert.ok(input.scene);
  const bindings = [{ kind: "prop" as const, mention: "匣子", itemIds: [f.items[0]!.id], sourceQuote: previous,
    reason: "同一殿中太监托持的封闭容器，提案仍需独立核验" }];
  const report = { decision: "mount", reason: "局部短称提案", corrections: [], bindings,
    entities: [{ kind: "prop" as const, name: "匣子", quote: current, visual: "沿用原容器", reason: "太监继续托持" }] };
  return { ...f, first: previous, current, name: "证物匣", mention: "匣子", input, bindings, report };
}

test("E06 匣子/证物匣：两镜逐字短称仅能进入独立审核，不要求引文先登记全名", () => {
  const f = shortSourceFixture();
  assert.equal(f.first.includes(f.name), false);
  const parsed = parseAssetDiscovery(toJson(f.report), f.input);
  assert.equal(parsed.bindings![0]!.sourceQuote, f.first, "不改写真实引文");
  const unaudited = assetDiscoveryPlan(f.input, parsed);
  assert.equal(unaudited.ok, false); if (!unaudited.ok) assert.equal(unaudited.code, "SCENE_BINDING_AUDIT_REQUIRED");
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  const id = receipt(f), applied = applyEpisodeMounting(plan(f, id));
  assert.equal(applied.createdItems, 0); assert.equal(listShotAssetRefs(f.shot.id)[0]!.itemId, f.items[0]!.id);
  assert.deepEqual(localSceneAliases(f.shot.id, f.items[0]!.id), ["匣子"]);
  assert.equal(getAssetItem(f.items[0]!.id)!.status, "draft");
  assert.equal(getAssetItem(f.items[0]!.id)!.specJson.includes('"aliases"'), false);
});

test("短称来源独立否决、错回执及邻镜改稿不能挂载或登记全剧别名", () => {
  const f = shortSourceFixture();
  const denied = receipt(f, false);
  assert.throws(() => assertSceneBindingApproval({ context: f.input.scene!, bindings: f.bindings, auditJobId: denied }), /未通过/);
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  const id = receipt(f), p = plan(f, id);
  updateShot(f.previous.id, { prompt: "太监换了另一个匣子。" });
  assert.throws(() => applyEpisodeMounting(p), /变化|来源/);
  assert.equal(listShotAssetRefs(f.shot.id).length, 0); assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 1);
});

test("短称来源不能借台词、梗概、衍生提示词、另一物件引文或泛指绕过独立审核入口", () => {
  const f = shortSourceFixture(), context = f.input.scene!;
  for (const key of ["dialogue", "logline", "videoPrompt", "description"] as const) {
    const story = toJson({ narrative: { firstFrame: "殿中空景", [key]: f.first }, description: key === "description" ? f.first : "空景" });
    assert.throws(() => validateSceneBindings({ ...context, previous: story }, f.bindings), /未建立/);
    assert.throws(() => validateSceneBindings({ ...context, current: story }, f.bindings), /未建立/);
  }
  const unrelated = "苏昭宁停在殿侧前沿。";
  assert.throws(() => validateSceneBindings({ ...context, previous: toJson({ narrative: { firstFrame: unrelated } }) },
    [{ ...f.bindings[0]!, sourceQuote: unrelated }]), /未建立/);
  const vague = "太监托着东西站在殿中。";
  assert.throws(() => validateSceneBindings({ ...context, previous: toJson({ narrative: { firstFrame: vague } }),
    current: toJson({ narrative: { firstFrame: vague } }) }, [{ ...f.bindings[0]!, mention: "东西", sourceQuote: vague }]), /未建立/);
});

test("短称来源仍拒绝不同身份、跨剧 ID、多造型及人工 distinctFrom", () => {
  const f = shortSourceFixture(), other = fixture("prop");
  assert.throws(() => validateSceneBindings(f.input.scene, [{ ...f.bindings[0]!, itemIds: [other.items[0]!.id] }]), /实际挂载/);
  const variant = createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "ONE", entityName: "证物匣",
    itemType: "prop-master", variant: "B", title: "另一版本" });
  addShotAssetRef({ shotId: f.previous.id, itemId: variant.id });
  assert.throws(() => validateSceneBindings(sceneAssetContext(f.shot.id), f.bindings), /多个造型/);
  removeShotAssetRef(f.previous.id, listShotAssetRefs(f.previous.id).find(ref => ref.itemId === variant.id)!.id);
  run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ continuity: { distinctFrom: ["匣子"] } }), f.items[0]!.id);
  assert.throws(() => validateSceneBindings(sceneAssetContext(f.shot.id), f.bindings), /不同实体/);
});
test("真实 E34 引文形态：后段短称引用可回到本镜 First 的确切全名，保留原文，不靠同义猜测放行", () => {
  const f = fixture("prop");
  const shortBeat = "林见星转回头重新面向段魁，脚前密报位置未动";
  const full = "侯府密报停在她脚前地面";
  updateShot(f.shot.id, { prompt: full, specJson: toJson({ firstFrame: full, lastFrame: shortBeat }) });
  const input = assetDiscoveryInput(f.shot.id, "完整清点", "inventory");
  const report = { decision: "mount", reason: "本镜可见", entities: [{ kind: "prop", name: "侯府密报", visual: "原造型", quote: shortBeat, reason: "实际可见" }] };
  const parsed = parseAssetDiscovery(toJson(report), input);
  assert.equal(parsed.entities[0]!.quote, full); assert.equal(parsed.evidenceRepairs?.[0]!.original, shortBeat);
  assert.equal(report.entities[0]!.quote, shortBeat, "原报告未被改写");
  updateShot(f.shot.id, { prompt: shortBeat, specJson: toJson({ firstFrame: shortBeat, dialogue: [{ line: full }] }) });
  assert.throws(() => parseAssetDiscovery(toJson(report), assetDiscoveryInput(f.shot.id, "清点", "inventory")), /逐字出场/);
  assert.throws(() => parseAssetDiscovery(toJson({ ...report, entities: [{ ...report.entities[0]!, quote: "凭空编写的画面" }] }), input), /逐字出场/);
});
test("独立确认后只复用既有草稿、不重复建库；局部称呼可撤销，不扩为全剧别名", () => {
  const f = fixture(), p = plan(f, receipt(f));
  assert.equal(p.newEntities.length, 0); assert.equal(p.shots[0]!.entities[0]!.matchedItemId, f.items[0]!.id);
  const applied = applyEpisodeMounting(p); assert.equal(applied.createdItems, 0); assert.equal(applied.addedRefs, 1);
  assert.deepEqual(localSceneAliases(f.shot.id, f.items[0]!.id), [f.mention]);
  assert.equal(getAssetItem(f.items[0]!.id)!.status, "draft"); assert.equal(getAssetItem(f.items[0]!.id)!.specJson.includes('"aliases"'), false);
  assert.equal(assetCoverageBasis(f.shot.id), "current"); assert.equal(applyEpisodeMounting(p).addedRefs, 0);
  const other = createShot({ episodeId: f.episode.id, code: "SH005", title: "另一处", prompt: "另一处空地" });
  assert.deepEqual(localSceneAliases(other.id, f.items[0]!.id), []);
  updateShot(f.shot.id, { prompt: "另一个地点的空地" }); assert.deepEqual(localSceneAliases(f.shot.id, f.items[0]!.id), []);
});
test("病人/患者绑定必须保留同一人物的面部和全身，不能创建第二身份", () => {
  const f = fixture("character"); validateSceneBindings(f.input.scene, f.bindings);
  assert.throws(() => validateSceneBindings(f.input.scene, [{ ...f.bindings[0]!, itemIds: [f.items[0]!.id] }]), /配对不完整/);
  assert.equal(applyEpisodeMounting(plan(f, receipt(f))).createdItems, 0);
  assert.equal(listShotAssetRefs(f.shot.id).length, 2); assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 2);
});
test("绑定指定邻镜实际 B 版，不取库中 A 版；预览身份和统计必须与最终挂载一致", () => {
  const f = fixture();
  const item = createAssetItem({ dramaId: f.drama.id, kind: "location", entityCode: "ONE", entityName: f.name,
    itemType: "location-master", variant: "B", title: "原镜选用的 B 版" });
  removeShotAssetRef(f.previous.id, listShotAssetRefs(f.previous.id)[0]!.id);
  addShotAssetRef({ shotId: f.previous.id, itemId: item.id });
  addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  const input = assetDiscoveryInput(f.shot.id, "完整清点", "inventory"), bindings = [{ ...f.bindings[0]!, itemIds: [item.id] }];
  const updated = { ...f, input, bindings, report: { ...f.report, bindings } };
  const p = plan(updated, receipt(updated));
  assert.equal(p.shots[0]!.entities[0]!.matchedItemId, item.id);
  assert.equal(p.shots[0]!.entities[0]!.matchedUid, item.uid);
  assert.equal(p.shots[0]!.entities[0]!.matchedTitle, item.title);
  assert.deepEqual(p.summary, { shots: 1, totalEntities: 1, matched: 1, toCreate: 0, newRefs: 0, skippedExistingRefs: 1 });
  assert.equal(applyEpisodeMounting(p).addedRefs, 0);
});
test("连续镜头可沿已复核局部称呼复用；上游真实改稿使下游绑定和完整清点一同失效", () => {
  const f = fixture(); applyEpisodeMounting(plan(f, receipt(f)));
  const current = f.current.replaceAll("空地", "这片地方");
  const next = createShot({ episodeId: f.episode.id, code: "SH005", title: "继续简称", prompt: current,
    specJson: toJson({ firstFrame: current, lastFrame: current }) });
  const input = assetDiscoveryInput(next.id, "完整清点", "inventory"); assert.ok(input.scene);
  const bindings = [{ ...f.bindings[0]!, mention: "这片地方", sourceQuote: f.current }];
  const second = { ...f, shot: next, input, current, mention: "这片地方", bindings,
    report: { ...f.report, bindings, entities: [{ ...f.report.entities[0]!, name: "这片地方", quote: current }] } };
  assert.equal(applyEpisodeMounting(plan(second, receipt(second))).createdItems, 0);
  assert.deepEqual(localSceneAliases(next.id, f.items[0]!.id), ["这片地方"]); assert.equal(assetCoverageBasis(next.id), "current");
  updateShot(f.previous.id, { prompt: "转到另一场景，人物站位已改变。" });
  assert.deepEqual(localSceneAliases(next.id, f.items[0]!.id), []); assert.equal(assetCoverageBasis(next.id), "stale");
});
test("道具简称合法出场不再误判为缺依据，但绑定不能授权无来源坠地", () => {
  const f = fixture("prop"); applyEpisodeMounting(plan(f, receipt(f)));
  assert.equal(propAssetStoryIssue(f.items[0]!.id), null);
  updateShot(f.shot.id, { videoPrompt: "密报突然掉落在地上。" });
  assert.ok(inspectPropContinuity(f.shot.id).some(issue => issue.propName === f.name), "局部同名不是持有/释放状态证据");
});
test("新场景、时间跳跃、跨集不提供绑定来源", () => {
  for (const marker of ["另一处", "翌日", "稍后", "闪回", "与此同时"]) {
    const f = fixture(); const spec = JSON.parse(f.shot.specJson); updateShot(f.shot.id, { specJson: toJson({ ...spec, firstFrame: marker + f.current }) });
    assert.equal(sceneAssetContext(f.shot.id), undefined);
  }
  const f = fixture(); const episode = createEpisode({ dramaId: f.drama.id, code: "E35", title: "下一集" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "首镜", prompt: f.current, specJson: f.shot.specJson });
  assert.equal(sceneAssetContext(shot.id), undefined);
});
test("假引文、跨剧 ID、同镜两个造型与 distinctFrom 不能被绑定", () => {
  const f = fixture();
  assert.throws(() => validateSceneBindings(f.input.scene, [{ ...f.bindings[0]!, sourceQuote: "凭空新增场景" }]), /逐字来源/);
  const other = fixture(); assert.throws(() => validateSceneBindings(f.input.scene, [{ ...f.bindings[0]!, itemIds: [other.items[0]!.id] }]), /实际挂载/);
  const duplicate = createAssetItem({ dramaId: f.drama.id, kind: "location", entityCode: "ONE", entityName: f.name, itemType: "location-master", variant: "B", title: "另一造型" });
  addShotAssetRef({ shotId: f.previous.id, itemId: duplicate.id });
  assert.throws(() => validateSceneBindings(sceneAssetContext(f.shot.id), f.bindings), /多个造型/);
  run("DELETE FROM shot_asset_refs WHERE item_id=?", duplicate.id);
  run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ continuity: { distinctFrom: [f.mention] } }), f.items[0]!.id);
  assert.throws(() => validateSceneBindings(sceneAssetContext(f.shot.id), f.bindings), /不同实体/);
});
test("邻镜改稿、撤挂或作废让旧复核失效；原批准进度变化不重做语义分析", () => {
  for (const action of ["edit", "unmount", "archive", "reorder"] as const) {
    const f = fixture(), p = plan(f, receipt(f));
    if (action === "edit") updateShot(f.previous.id, { prompt: "另一个空地" });
    if (action === "unmount") removeShotAssetRef(f.previous.id, listShotAssetRefs(f.previous.id)[0]!.id);
    if (action === "archive") run("UPDATE asset_items SET status='archived' WHERE id=?", f.items[0]!.id);
    if (action === "reorder") run("UPDATE shots SET ord=99 WHERE id=?", f.previous.id);
    assert.throws(() => applyEpisodeMounting(p), /变化|来源/); assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  }
  const f = fixture(), signature = f.input.scene!.signature;
  run("UPDATE asset_items SET status='generated' WHERE id=?", f.items[0]!.id);
  assert.equal(sceneAssetContext(f.shot.id)!.signature, signature);
});
test("独立否决、伪造回执、漏项及结论矛盾不能写入挂载", () => {
  const f = fixture(), id = receipt(f, false);
  assert.throws(() => assertSceneBindingApproval({ context: f.input.scene!, bindings: f.bindings, auditJobId: id }), /未通过/);
  const yes = receipt(f); run("UPDATE jobs SET target_id=? WHERE id=?", f.previous.id, yes);
  assert.throws(() => plan(f, yes), /匹配|复核/);
  assert.throws(() => parseSceneBindingAudit(toJson({ approved: true, reason: "通过", checks: [] }), f.input.scene!, f.bindings), /不完整/);
  assert.throws(() => parseSceneBindingAudit(toJson({ approved: true, reason: "通过", checks: [{ kind: f.kind, mention: f.mention,
    valid: false, evidence: "实际为另一处地点" }] }), f.input.scene!, f.bindings), /矛盾/);
});
test("绑定链缓存立即响应上游撤回/删除回执、改稿、撤挂；普通文本和心跳不使缓存失效", () => {
  const f = fixture("prop"), auditId = receipt(f); applyEpisodeMounting(plan(f, auditId));
  const current = f.current.replaceAll("密报", "该信件");
  const next = createShot({ episodeId: f.episode.id, code: "SH005", title: "第三镜", prompt: current,
    specJson: toJson({ firstFrame: current, lastFrame: current }) });
  const input = assetDiscoveryInput(next.id, "完整清点", "inventory"), bindings = [{ ...f.bindings[0]!, mention: "该信件", sourceQuote: f.current }];
  const second = { ...f, shot: next, input, current, mention: "该信件", bindings,
    report: { ...f.report, bindings, entities: [{ ...f.report.entities[0]!, name: "该信件", quote: current }] } };
  applyEpisodeMounting(plan(second, receipt(second)));
  let calls = 0;
  const read = () => schedulingRead(`binding-chain:${next.id}`, () => { calls++; return localSceneAliases(next.id, f.items[0]!.id); },
    () => shotSchedulingDependencies(next.id));
  assert.deepEqual(read(), ["该信件"]); assert.deepEqual(read(), ["该信件"]); assert.equal(calls, 1);
  run("UPDATE jobs SET progress=0.7 WHERE id=?", auditId); read(); assert.equal(calls, 1);
  const ordinary = createJob({ capability: "text", targetType: "shot", targetId: f.previous.id, profileId: "text-codex-local", request: { prompt: "无关文字" } });
  assert.ok(ordinary.ok); run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: "ok" }), ordinary.job.id);
  read(); assert.equal(calls, 1, "普通文字完成不污染绑定链");
  run("UPDATE jobs SET status='failed' WHERE id=?", auditId); assert.deepEqual(read(), []); assert.equal(calls, 2);
  run("UPDATE jobs SET status='succeeded' WHERE id=?", auditId); assert.deepEqual(read(), ["该信件"]); assert.equal(calls, 3);
  const original = getShot(f.previous.id)!.prompt;
  updateShot(f.previous.id, { prompt: "本镜确认剧情已改变" }); assert.deepEqual(read(), []);
  updateShot(f.previous.id, { prompt: original }); assert.deepEqual(read(), ["该信件"]);
  const ref = listShotAssetRefs(f.previous.id)[0]!;
  removeShotAssetRef(f.previous.id, ref.id); assert.deepEqual(read(), []);
  addShotAssetRef({ shotId: f.previous.id, itemId: ref.itemId }); assert.deepEqual(read(), ["该信件"]);
  run("DELETE FROM jobs WHERE id=?", auditId); assert.deepEqual(read(), []);
});
