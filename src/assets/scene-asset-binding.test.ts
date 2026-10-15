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
const { mountedEvidenceAuditRequest, mountedEvidenceAuditReceiptMatches } = await import("./mounted-evidence-audit.ts");
const { recordMountedStoryEvidence, mountedPropIntroductionApproved, mountedStoryEvidenceDependencies, mountedStoryHistory } = await import("./mounted-story-evidence.ts");
const { shotSchedulingDependencies } = await import("../pipeline/scheduling-dependencies.ts");
(await import("../providers/seed.ts")).seedProfilesIfEmpty();
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

test("两个独立出场核验保留各自回执；后一个通过不能抹去前一个，通过记录不能跨改稿复用",()=>{
  const drama=createDrama({title:"独立资产出场"}),episode=createEpisode({dramaId:drama.id,code:"E09",title:"纸页与书架"});
  const quote="书架里的暗格被打开，旧布包里的信纸放在桌上。";
  const shot=createShot({episodeId:episode.id,code:"SH003",title:"暗格",prompt:quote,specJson:toJson({firstFrame:quote,lastFrame:quote})});
  const items=["暗格书架","侯府密报"].map((name,i)=>createAssetItem({dramaId:drama.id,kind:"prop",entityCode:`P${i}`,entityName:name,itemType:"prop-master",title:name}));
  for(const item of items)addShotAssetRef({shotId:shot.id,itemId:item.id});
  const ids:string[]=[];
  for(const item of items){
    const input=assetDiscoveryInput(shot.id,"独立出场核验","mounted",undefined,false,[item.id]);
    const proposal=parseAssetDiscovery(toJson({decision:"covered",reason:"只核验当前挂载",entities:[{kind:"prop",name:item.entityName,quote,
      visual:"原物件形制",reason:"本镜中可见"}],corrections:[],bindings:[]}),input,true);
    const created=createJob({capability:"text",targetType:"shot",targetId:shot.id,profileId:"text-codex-local",request:mountedEvidenceAuditRequest(input,proposal)});assert.ok(created.ok);
    run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",toJson({kind:"text",text:toJson({approved:true,reason:"局部实体已核验",
      checks:[{kind:"prop",name:item.entityName,valid:true,evidence:quote}]})}),created.job.id);
    recordMountedStoryEvidence(input,proposal,created.job.id);ids.push(created.job.id);
  }
  for(const item of items)assert.equal(mountedPropIntroductionApproved(shot.id,item.id),true);
  for(const id of ids)assert.ok(mountedStoryEvidenceDependencies(shot.id).includes(`row:jobs:${id}`));
  updateShot(shot.id,{specJson:toJson({...JSON.parse(getShot(shot.id)!.specJson),firstFrame:"书架已换，纸页来源不明。"})});
  for(const item of items)assert.equal(mountedPropIntroductionApproved(shot.id,item.id),false);
});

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
function receipt(f: ReturnType<typeof fixture>, approved = true, version: 1 | 2 = 2) {
  const request = sceneBindingAuditRequest(f.input.scene!, f.bindings, version);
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

test("复合固定陈设仅核验本镜可见部分，不要求整套同时入镜，仍保留实体/版本/剧情硬限制", () => {
  const f=fixture("prop"),current=sceneBindingAuditRequest(f.input.scene!,f.bindings),legacy=sceneBindingAuditRequest(f.input.scene!,f.bindings,1);
  assert.equal(current.options?.sceneBindingAuditVersion,2);assert.equal(legacy.options?.sceneBindingAuditVersion,undefined);
  assert.match(current.prompt,/不要求整套参考资产全部组件同时入镜/);
  assert.match(current.prompt,/未提及的其他组件不认定为本镜已出现/);
  assert.match(current.prompt,/明确移除、交换、毁坏、不同版本或 distinctFrom 仍应否决/);
  assert.doesNotMatch(legacy.prompt,/复合道具参考资产可以局部使用/);
});
test("新审核规则保留原 v1 成功绑定回执，不能因升级使历史同场景引用失效",()=>{
  const f=fixture("prop"),jobId=receipt(f,true,1);
  applyEpisodeMounting(plan(f,jobId));
  assert(listShotAssetRefs(f.shot.id).some(ref=>ref.itemId===f.items[0]!.id));
});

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

function skippedPropFixture() {
  const f = shortSourceFixture(); addShotAssetRef({ shotId: f.shot.id, itemId: f.items[0]!.id });
  const location = createAssetItem({ dramaId: f.drama.id, kind: "location", entityCode: "ROOM", entityName: "殿中",
    itemType: "location-master", title: "殿中" });
  for (const shot of [f.previous, f.shot]) addShotAssetRef({ shotId: shot.id, itemId: location.id });
  const input = assetDiscoveryInput(f.shot.id, "挂载出场", "inventory");
  const proposal = parseAssetDiscovery(toJson({ decision: "covered", reason: "匣子由同一太监继续托持", corrections: [], bindings: [],
    entities: [{ ...f.report.entities[0]!, name: f.name }] }), input, true);
  const job = createJob({ capability: "text", targetType: "shot", targetId: f.shot.id, profileId: "text-codex-local",
    request: mountedEvidenceAuditRequest(input, proposal) }); assert.ok(job.ok);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson({ approved: true,
    reason: "同一殿中同一匣子置于御前案面", checks: [{ kind: "prop", name: f.name, valid: true, evidence: `${f.first}；${f.current}` }] }) }), job.job.id);
  recordMountedStoryEvidence(input, proposal, job.job.id);
  const gapStory = "太监仍站在殿中御前案面旁，查看另一张信纸，案面其他物品位置不变。";
  const gap = createShot({ episodeId: f.episode.id, code: "SH005", title: "读信", prompt: gapStory,
    specJson: toJson({ firstFrame: gapStory, lastFrame: gapStory, sceneContinuity: { mode: "continuous", previousShotId: f.shot.id } }) });
  const lastStory = "太监仍站在殿中御前案面旁，从匣子下抽出一张拓印，案面其他物品位置不变。";
  const last = createShot({ episodeId: f.episode.id, code: "SH006", title: "隔镜取用", prompt: lastStory,
    specJson: toJson({ firstFrame: lastStory, lastFrame: lastStory, sceneContinuity: { mode: "continuous", previousShotId: gap.id } }) });
  for (const shot of [gap, last]) addShotAssetRef({ shotId: shot.id, itemId: location.id });
  addShotAssetRef({ shotId: last.id, itemId: f.items[0]!.id });
  return { ...f, gap, last, lastStory, sourceAuditId: job.job.id };
}

test("E08 隔镜残信只补入仍有效前序核验和全部中间原文，必须再独立通过", () => {
  const f = skippedPropFixture(), input = assetDiscoveryInput(f.last.id, "完整清点", "inventory");
  assert.ok(input.mountedHistory); assert.equal(input.scene!.candidates.some(c => c.itemId === f.items[0]!.id), false);
  assert.deepEqual(input.mountedHistory.steps.map(s => s.shotId), [f.gap.id, f.shot.id]);
  assert.equal(input.mountedHistory.steps[1]!.proofs[0]!.auditJobId, f.sourceAuditId);
  run("UPDATE asset_items SET status='generated' WHERE id=?", f.items[0]!.id);
  assert.equal(assetDiscoveryInput(f.last.id, "完整清点", "inventory").inputSignature, input.inputSignature,
    "普通出图批准进度不会重新清点身份");
  run("UPDATE asset_items SET status='draft' WHERE id=?", f.items[0]!.id);
  assert.equal(mountedPropIntroductionApproved(f.last.id, f.items[0]!.id), false);
  const proposal = parseAssetDiscovery(toJson({ decision: "covered", reason: "隔镜取用原匣", corrections: [], bindings: [],
    entities: [{ ...f.report.entities[0]!, name: f.name, quote: f.lastStory }] }), input, true);
  const request = mountedEvidenceAuditRequest(input, proposal);
  assert.equal(request.options!.mountedEvidenceAuditVersion, 4);
  assert.deepEqual(codexOutputSchemaIssues(request.options!.codexOutputSchema), []);
  assert.equal(mountedEvidenceAuditReceiptMatches(request, input, proposal), true);
  assert.equal(mountedEvidenceAuditReceiptMatches(request, { ...input, mountedHistory: { ...input.mountedHistory, signature: "changed" } }, proposal), false);
  const job = createJob({ capability: "text", targetType: "shot", targetId: f.last.id, profileId: "text-codex-local", request }); assert.ok(job.ok);
  const finish = (approved: boolean) => run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson({ approved,
    reason: approved ? "核对原独立回执、案面未变及当前抽取动作" : "中间动作存在身份疑义", checks: [{ kind: "prop", name: f.name,
      valid: approved, evidence: `${f.sourceAuditId} 已核验案面匣子；中间物品未动；当前从匣子下抽取` }] }) }), job.job.id);
  finish(false); assert.throws(() => recordMountedStoryEvidence(input, proposal, job.job.id), /成功核验/);
  finish(true); recordMountedStoryEvidence(input, proposal, job.job.id);
  assert.equal(mountedPropIntroductionApproved(f.last.id, f.items[0]!.id), true);
  let calls = 0; const read = () => schedulingRead(`history-proof:${f.last.id}`, () => { calls++; return mountedPropIntroductionApproved(f.last.id, f.items[0]!.id); },
    () => mountedStoryEvidenceDependencies(f.last.id));
  assert.equal(read(), true); assert.equal(read(), true); assert.equal(calls, 1);
  updateShot(f.gap.id, { specJson: toJson({ firstFrame: "稍后回到殿中，匣子已换", lastFrame: "匣子已换" }) });
  assert.equal(read(), false); assert.equal(calls, 2);
  assert.equal(getAssetItem(f.items[0]!.id)!.status, "draft"); assert.deepEqual(localSceneAliases(f.last.id, f.items[0]!.id), []);
});

for (const change of ["new-scene", "time-jump", "source-story", "source-unmount", "source-negative", "source-cancelled", "archived"] as const)
test(`隔镜出场历史不跨 ${change} 借用旧证明`, () => {
  const f = skippedPropFixture(); assert.ok(mountedStoryHistory(f.last.id));
  if (change === "new-scene") updateShot(f.gap.id, { specJson: toJson({ firstFrame: "殿中空景", lastFrame: "殿中空景",
    sceneContinuity: { mode: "new-scene", previousShotId: f.shot.id } }) });
  if (change === "time-jump") updateShot(f.gap.id, { specJson: toJson({ firstFrame: "次日，太监回到殿中", lastFrame: "太监站在殿中",
    sceneContinuity: { mode: "continuous", previousShotId: f.shot.id } }) });
  if (change === "source-story") updateShot(f.shot.id, { prompt: "匣子被带离殿中" });
  if (change === "source-unmount") removeShotAssetRef(f.shot.id, listShotAssetRefs(f.shot.id).find(r => r.itemId === f.items[0]!.id)!.id);
  if (change === "source-negative") run("UPDATE jobs SET output_json=? WHERE id=?", toJson({ kind: "text", text: toJson({ approved: false, reason: "来源不成立",
    checks: [{ kind: "prop", name: f.name, valid: false, evidence: "不是同一只匣子" }] }) }), f.sourceAuditId);
  if (change === "source-cancelled") run("UPDATE jobs SET status='cancelled' WHERE id=?", f.sourceAuditId);
  if (change === "archived") run("UPDATE asset_items SET status='archived' WHERE id=?", f.items[0]!.id);
  assert.equal(mountedStoryHistory(f.last.id), undefined);
});

test("E07 已挂载主名不因模型重复绑定被撤销，原两镜引文只交独立出场审核", () => {
  const f = shortSourceFixture();
  addShotAssetRef({ shotId: f.shot.id, itemId: f.items[0]!.id });
  const input = assetDiscoveryInput(f.shot.id, "完整清点", "inventory");
  const raw = { decision: "covered", reason: "已有主名资产，实际画面使用短称", corrections: [],
    entities: [{ ...f.report.entities[0]!, name: f.name }],
    bindings: [{ ...f.bindings[0]!, mention: f.name, sourceQuote: `本镜：「${f.current}」；上一镜：「${f.first}」` }] };
  assert.equal(input.confirmed.includes(f.name), false);
  const parsed = parseAssetDiscovery(toJson(raw), input, true);
  assert.deepEqual(parsed.bindings, []);
  assert.equal(parsed.entities[0]!.quote, f.current);
  assert.equal(raw.bindings.length, 1, "原报告未改写");
  assert.throws(() => parseAssetDiscovery(toJson(raw), input), /逐字出场/);
  const notApproved = assetDiscoveryPlan(input, parsed);
  assert.equal(notApproved.ok, false, "冗余绑定忽略不是身份或图片批准");
  const request = mountedEvidenceAuditRequest(input, parsed);
  assert.equal(request.options!.mountedEvidenceAuditVersion, 3);
  assert.ok(request.prompt.includes(JSON.stringify(input.scene)), "带入同集紧邻原文和实际 ID");
  assert.equal(mountedEvidenceAuditReceiptMatches(request, input, parsed), true);
  for (const version of [1, 2] as const) {
    const old = mountedEvidenceAuditRequest(input, parsed, version);
    assert.equal(mountedEvidenceAuditReceiptMatches(old, input, parsed), true, "旧回执可原样验证");
  }
  const altered = { ...input, scene: { ...input.scene!, previous: "换成另一只匣子", signature: "changed" } };
  assert.equal(mountedEvidenceAuditReceiptMatches(request, altered, parsed), false);
  assert.equal(listAssetItems({ dramaId: f.drama.id }).length, 1);
  assert.equal(listShotAssetRefs(f.shot.id).length, 1);
  assert.deepEqual(localSceneAliases(f.shot.id, f.items[0]!.id), []);
});

test("冗余挂载解码不接管外来 ID、不补挂缺失实体、不删身份冲突、不改伪造剧情引文", () => {
  const f = shortSourceFixture(), other = fixture("prop");
  const raw = { decision: "covered", reason: "已有主名资产", corrections: [],
    entities: [{ ...f.report.entities[0]!, name: f.name }],
    bindings: [{ ...f.bindings[0]!, mention: f.name, sourceQuote: `本镜：「${f.current}」；上一镜：「${f.first}」` }] };
  const proposed = parseAssetDiscovery(toJson(raw), f.input, true);
  assert.equal(proposed.decision, "mount", "尚未挂载时只能进入复用审核，不能宣称已覆盖");
  assert.equal(assetDiscoveryPlan(f.input, proposed).ok, false);
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
  addShotAssetRef({ shotId: f.shot.id, itemId: f.items[0]!.id });
  const input = assetDiscoveryInput(f.shot.id, "完整清点", "inventory");
  assert.throws(() => parseAssetDiscovery(toJson({ ...raw, bindings: [{ ...raw.bindings[0]!, itemIds: [other.items[0]!.id] }] }), input, true), /实际挂载/);
  assert.throws(() => parseAssetDiscovery(toJson({ ...raw, entities: [{ ...raw.entities[0]!, quote: "虚构的画面" }] }), input, true), /逐字出场/);
  run("UPDATE asset_items SET spec_json=? WHERE id=?", toJson({ continuity: { distinctFrom: ["匣子"] } }), f.items[0]!.id);
  assert.throws(() => parseAssetDiscovery(toJson(raw), assetDiscoveryInput(f.shot.id, "完整清点", "inventory"), true), /不同实体/);
});

test("实际起止帧引文的展示标签可确定解码，原报告不改且独立审核仍必须通过", () => {
  const f = shortSourceFixture();
  const raw = { ...f.report, entities: [{ ...f.report.entities[0]!, quote: `起始画面：${f.current}` }],
    bindings: [{ ...f.bindings[0]!, sourceQuote: `起始画面：${f.first}`,
    currentQuote: `结束画面：${f.current}` }] };
  const original = toJson(raw), parsed = parseAssetDiscovery(original, f.input);
  assert.equal(parsed.bindings![0]!.sourceQuote, f.first);
  assert.equal(parsed.bindings![0]!.currentQuote, f.current);
  assert.equal(parsed.entities[0]!.quote, f.current);
  assert.equal(toJson(raw), original);
  assert.equal(assetDiscoveryPlan(f.input, parsed).ok, false);
  const created = createJob({ capability: "text", targetType: "shot", targetId: f.shot.id, profileId: "text-codex-local",
    request: sceneBindingAuditRequest(f.input.scene!, parsed.bindings!) });
  assert.ok(created.ok);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?", toJson({ kind: "text", text: toJson({ approved: false,
    reason: "同类型容器仍需确认", checks: [{ kind: "prop", mention: f.mention, valid: false, evidence: "原文未唯一证明对应" }] }) }), created.job.id);
  assert.throws(() => assertSceneBindingApproval({ context: f.input.scene!, bindings: parsed.bindings!, auditJobId: created.job.id }), /通过/);
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
});

test("展示标签解码不接受错帧、虚构内容、台词或非邻镜 ID", () => {
  const f = shortSourceFixture(), other = fixture("prop");
  const bindings = { ...f.bindings[0]!, sourceQuote: `起始画面：${f.first}`, currentQuote: `起始画面：${f.current}` };
  for (const changed of [
    { sourceQuote: "起始画面：他将另一只匣子拿进屋内。" },
    { sourceQuote: `结束画面：${f.first}多出来的改写` },
    { currentQuote: "起始画面：我说这就是同一只匣子。" },
    { itemIds: [other.items[0]!.id] },
  ]) assert.throws(() => parseAssetDiscovery(toJson({ ...f.report, bindings: [{ ...bindings, ...changed }] }), f.input));
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
});

test("描述中的时段标签只还原唯一完整可见动作，不借台词、错误时段或拼接正文", () => {
  const f = shortSourceFixture(), action = "太监将匣子平稳放在御前案面。";
  const labelled = "动作过程：1-3秒 太监将匣子平稳放在御前案面；";
  updateShot(f.shot.id, { prompt: labelled, specJson: toJson({ firstFrame: f.current, lastFrame: f.current,
    beats: [{ startSec: 1, endSec: 3, action }], dialogue: [{ speaker: "太监", line: "这只匣子是证物。", startSec: 3, endSec: 4 }],
    sceneContinuity: { mode: "continuous", previousShotId: f.previous.id } }) });
  const input = assetDiscoveryInput(f.shot.id, "完整清点", "inventory");
  const raw = { ...f.report, entities: [{ ...f.report.entities[0]!, quote: labelled }] };
  assert.equal(parseAssetDiscovery(toJson(raw), input).entities[0]!.quote, action);
  for (const quote of [labelled.replace("1-3", "2-3"), labelled + "又换了一只匣子", "3-4秒 这只匣子是证物；"])
    assert.throws(() => parseAssetDiscovery(toJson({ ...raw, entities: [{ ...raw.entities[0]!, quote }] }), input), /逐字出场/);
});

test("两镜引文格式解码不改原报告、剧情或 ID，必须独立审核才能复用且可撤销", () => {
  const f=shortSourceFixture();
  const report={decision:"covered",reason:"沿用邻镜道具",corrections:[],entities:[{...f.report.entities[0]!,name:f.name}],
    bindings:[{...f.bindings[0]!,mention:f.name,sourceQuote:`本镜：「${f.current}」；上一镜：「${f.first}」`}]};
  const original=toJson(report),parsed=parseAssetDiscovery(original,f.input,true);
  assert.equal(parsed.decision,"mount");
  assert.equal(parsed.bindings![0]!.currentQuote,f.current);assert.equal(parsed.bindings![0]!.sourceQuote,f.first);
  assert.equal(toJson(report),original);
  assert.equal(assetDiscoveryPlan(f.input,parsed).ok,false);
  const bindings=parsed.bindings!;
  const approved=createJob({capability:"text",targetType:"shot",targetId:f.shot.id,profileId:"text-codex-local",
    request:sceneBindingAuditRequest(f.input.scene!,bindings)});assert.ok(approved.ok);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",toJson({kind:"text",text:toJson({approved:true,reason:"连续同一太监托持",
    checks:[{kind:"prop",mention:f.name,valid:true,evidence:`前镜：${f.first}；本镜：${f.current}，同一托持位置与原 ID。`}]})}),approved.job.id);
  const plan=assetDiscoveryPlan(f.input,parsed,approved.job.id);assert.ok(plan.ok,plan.ok?"":plan.message);
  const result=applyEpisodeMounting(plan.plan);assert.equal(result.createdItems,0);assert.equal(result.addedRefs,1);
  assert.equal(propAssetStoryIssue(f.items[0]!.id)?.shotIds.includes(f.shot.id)??false,false,"独立批准只证明本镜出场，不能批准前镜或图片");
  assert.equal(getShot(f.shot.id)!.prompt,f.current);assert.equal(getAssetItem(f.items[0]!.id)!.status,"draft");
  assert.equal(getAssetItem(f.items[0]!.id)!.specJson.includes('"aliases"'),false);
  run("UPDATE jobs SET status='failed' WHERE id=?",approved.job.id);
  assert.ok(propAssetStoryIssue(f.items[0]!.id)?.shotIds.includes(f.shot.id));
});

test("E07 跨镜短称出场核验随前镜改稿、挂载变动失效，旧两版回执保持可核验", () => {
  const f=shortSourceFixture();addShotAssetRef({shotId:f.shot.id,itemId:f.items[0]!.id});
  const input=assetDiscoveryInput(f.shot.id,"挂载出场","inventory");
  const proposal=parseAssetDiscovery(toJson({decision:"covered",reason:"连续托持原匣子",corrections:[],bindings:[],
    entities:[{...f.report.entities[0]!,name:f.name}]}),input,true);
  const request=mountedEvidenceAuditRequest(input,proposal),job=createJob({capability:"text",targetType:"shot",targetId:f.shot.id,profileId:"text-codex-local",request});assert.ok(job.ok);
  run("UPDATE jobs SET status='succeeded',output_json=? WHERE id=?",toJson({kind:"text",text:toJson({approved:true,reason:"两镜同一太监连续托持",
    checks:[{kind:"prop",name:f.name,valid:true,evidence:`${f.first}；${f.current}`} ]})}),job.job.id);
  recordMountedStoryEvidence(input,proposal,job.job.id);
  let calls=0;const read=()=>schedulingRead(`adjacent-proof:${f.shot.id}`,()=>{calls++;return mountedPropIntroductionApproved(f.shot.id,f.items[0]!.id);},()=>mountedStoryEvidenceDependencies(f.shot.id));
  assert.equal(read(),true);assert.equal(read(),true);assert.equal(calls,1);
  updateShot(f.previous.id,{prompt:"太监换成另一只匣子",specJson:toJson({firstFrame:"太监换成另一只匣子",lastFrame:"太监换成另一只匣子"})});
  assert.equal(read(),false);assert.equal(calls,2);
  updateShot(f.previous.id,{prompt:f.first,specJson:toJson({firstFrame:f.first,lastFrame:f.first})});assert.equal(read(),true);
  const ref=listShotAssetRefs(f.previous.id)[0]!;removeShotAssetRef(f.previous.id,ref.id);assert.equal(read(),false);
  assert.equal(getAssetItem(f.items[0]!.id)!.status,"draft");
});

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
