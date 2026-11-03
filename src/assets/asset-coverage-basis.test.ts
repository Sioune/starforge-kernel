import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-coverage-basis-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, get, run } = await import("../db.ts");
const { createDrama, createEpisode, createShot, updateShot } = await import("../domain.ts");
const { createAssetItem } = await import("./asset-items.ts");
const { addShotAssetRef, removeShotAssetRef } = await import("./shot-refs.ts");
const { planEpisodeMountingFromOutput, applyEpisodeMounting } = await import("./asset-mounting.ts");
const { assetCoverageBasis, recordAssetCoverageBasis, assetCoverageBasisSignature, manualAssetRefConflict } = await import("./asset-coverage-basis.ts");
const { recordShotAssetRefExclusion } = await import("./asset-ref-exclusions.ts");
const { assetDiscoveryInput, assetDiscoveryPlan } = await import("./runtime-asset-discovery.ts");
const { writeAssetContinuity } = await import("./continuity-contract.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const drama = createDrama({ title: "清点证据范围" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "进入" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "相见", prompt: "林岚走进客舱。" });
  return { drama, episode, shot };
}
function fullPlan(episodeId: string) {
  const result = planEpisodeMountingFromOutput(episodeId, JSON.stringify({ shots: [
    { index: 1, characters: ["林岚"], props: [], locations: [] }], newEntities: [] }));
  assert.ok(result.ok); return result.plan;
}

test("完整清点回执不随衍生提示词、批准进度或其他镜头失效，实际叙事与身份改动必须失效", () => {
  const f = fixture();
  const item = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "LAN", entityName: "林岚",
    itemType: "identity-face", title: "林岚面部" });
  const ref = addShotAssetRef({ shotId: f.shot.id, itemId: item.id });
  assert.ok(ref.ok);
  assert.equal(assetCoverageBasis(f.shot.id), "unknown"); recordAssetCoverageBasis(f.shot.id, "test:inventory");
  const signature = assetDiscoveryInput(f.shot.id, "check", "inventory").inputSignature;
  updateShot(f.shot.id, { keyframePrompt: "润色图像描述", videoPrompt: "润色视频描述", specJson: '{"autoReview":{"pending":true}}' });
  run("UPDATE asset_items SET status='approved' WHERE id=?", item.id);
  createShot({ episodeId: f.episode.id, code: "SH002", title: "另一镜", prompt: "另一间房" });
  createAssetItem({ dramaId: f.drama.id, kind: "prop", entityCode: "B", entityName: "无关物品", itemType: "prop-master", title: "另一镜道具" });
  assert.equal(assetCoverageBasis(f.shot.id), "current");
  assert.equal(assetDiscoveryInput(f.shot.id, "check", "inventory").inputSignature, signature);
  for (const mutation of [
    () => updateShot(f.shot.id, { prompt: "林岚接过钥匙。" }),
    () => updateShot(f.shot.id, { specJson: '{"firstFrame":"林岚与医生站在窗前"}' }),
    () => run("UPDATE asset_items SET entity_name='医生' WHERE id=?", item.id),
    () => run("UPDATE asset_items SET spec_json=? WHERE id=?", writeAssetContinuity("{}", { aliases: ["老医生"], distinctFrom: [], locks: [] }), item.id),
    () => run("UPDATE asset_items SET status='archived' WHERE id=?", item.id),
    () => removeShotAssetRef(f.shot.id, ref.ref.id),
  ]) {
    mutation(); assert.equal(assetCoverageBasis(f.shot.id), "stale");
    recordAssetCoverageBasis(f.shot.id, "test:rechecked");
  }
});

test("另一镜改稿不废弃本镜在途完整清点，应用仅补当前镜且不认证其他镜", () => {
  const f = fixture();
  const next = createShot({ episodeId: f.episode.id, code: "SH002", title: "另一镜", prompt: "灯暗" });
  const input = assetDiscoveryInput(f.shot.id, "旧镜补全", "inventory");
  updateShot(next.id, { prompt: "灯亮" });
  const plan = assetDiscoveryPlan(input, { decision: "mount", reason: "人物明确出场", entities: [
    { kind: "character", name: "林岚", quote: "林岚走进客舱。", visual: "已确认人物形象", reason: "本镜可见" }] });
  assert.ok(plan.ok); applyEpisodeMounting(plan.plan);
  assert.equal(assetCoverageBasis(f.shot.id), "current");
  assert.equal(assetCoverageBasis(next.id), "unknown");
});

test("清点回执与资产挂载同事务：回执落库失败时草稿和引用全部回滚", () => {
  const f = fixture(), plan = fullPlan(f.episode.id);
  db.exec(`CREATE TRIGGER reject_inventory BEFORE INSERT ON shot_asset_coverage
    WHEN NEW.shot_id='${f.shot.id}' BEGIN SELECT RAISE(ABORT, 'inventory-write-failed'); END`);
  try { assert.throws(() => applyEpisodeMounting(plan), /inventory-write-failed/); }
  finally { db.exec("DROP TRIGGER reject_inventory"); }
  assert.equal(assetCoverageBasis(f.shot.id), "unknown");
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM asset_items WHERE drama_id=?", f.drama.id)!.n, 0);
  assert.equal(get<{n:number}>("SELECT COUNT(*) n FROM shot_asset_refs WHERE shot_id=?", f.shot.id)!.n, 0);
  applyEpisodeMounting(plan); assert.equal(assetCoverageBasis(f.shot.id), "current");
});

test("人工排除使无引用的旧清点及在途分析失效，时间戳变化不伪造新输入", () => {
  const f = fixture(), next = createShot({ episodeId: f.episode.id, code: "SH002", title: "另一镜", prompt: "空房" });
  const item = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "LAN", entityName: "林岚", itemType: "identity-face", title: "面部" });
  recordAssetCoverageBasis(f.shot.id, "original");
  const old = assetDiscoveryInput(f.shot.id, "完整清点", "inventory"), other = assetCoverageBasisSignature(next.id);
  recordShotAssetRefExclusion(f.shot.id, item);
  assert.equal(assetCoverageBasis(f.shot.id), "stale");
  const current = assetDiscoveryInput(f.shot.id, "完整清点", "inventory");
  assert.notEqual(current.inputSignature, old.inputSignature);
  assert.deepEqual(current.excluded?.map(value => value.itemId), [item.id]);
  assert.equal(assetCoverageBasisSignature(next.id), other);
  run("UPDATE shot_asset_ref_exclusions SET created_at='2100-01-01T00:00:00.000Z' WHERE shot_id=?", f.shot.id);
  assert.equal(assetDiscoveryInput(f.shot.id, "完整清点", "inventory").inputSignature, current.inputSignature);
});

test("已删人物只在旧focus或台词中提及不要求补挂，确认动作出场仍须人工解决", () => {
  const f = fixture(), item = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "LAN", entityName: "林岚", itemType: "identity-face", title: "面部" });
  recordShotAssetRefExclusion(f.shot.id, item);
  updateShot(f.shot.id, { focusCharacters: ["林岚"], specJson: JSON.stringify({ firstFrame: "无人空房。", lastFrame: "门关闭。", dialogue: [{ speaker: "旁白", text: "林岚已经离开" }] }) });
  assert.equal(manualAssetRefConflict(f.shot.id), null);
  updateShot(f.shot.id, { specJson: JSON.stringify({ firstFrame: "无人空房。", beats: [{ action: "林岚走入房间。" }] }) });
  assert.match(manualAssetRefConflict(f.shot.id)!, /人工移除/);
});

test("手动移除人物后，记录上的名字和台词比较不会误判为出场，但真正出场仍被阻止", () => {
  const f = fixture(), item = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "JH", entityName: "萧景衡", itemType: "identity-face", title: "面部" });
  recordShotAssetRefExclusion(f.shot.id, item);
  const spec = { firstFrame: "苏昭宁握笔指向记录中萧景衡的名字。", beats: [
    { action: "萧承煜的视线从萧景衡的名字移到苏昭宁脸上。" },
    { action: "萧承煜说苏昭宁越来越像萧景衡。" },
  ] };
  updateShot(f.shot.id, { specJson: JSON.stringify(spec) });
  assert.equal(manualAssetRefConflict(f.shot.id), null);
  spec.beats.push({ action: "萧景衡从门外走入。" });
  updateShot(f.shot.id, { specJson: JSON.stringify(spec) });
  assert.match(manualAssetRefConflict(f.shot.id)!, /人工移除/);
});

test("讨论不能刺杀某人及其皇帝身份不要求人物出场，同段真实出场仍不能漏检", () => {
  const f = fixture(), item = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "JH", entityName: "萧景衡", itemType: "identity-face", title: "面部" });
  recordShotAssetRefExclusion(f.shot.id, item);
  const spec = { firstFrame: "苏昭宁面对顾长风。", beats: [
    { action: "顾长风示意苏昭宁不能直接刺杀萧景衡，并警告近卫可能点火。" },
    { action: "苏昭宁说明真正要先摧毁的是萧景衡的皇帝身份；众人开始拓印。" },
  ] };
  updateShot(f.shot.id, { specJson: JSON.stringify(spec) });
  assert.equal(manualAssetRefConflict(f.shot.id), null);
  spec.beats.push({ action: "萧景衡从门外走入。" });
  updateShot(f.shot.id, { specJson: JSON.stringify(spec) });
  assert.match(manualAssetRefConflict(f.shot.id)!, /人工移除/);
});

test("讲述因果或计划中的人物不必入镜，真正阻止人物的画面仍须引用", () => {
  const f = fixture(), item = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "JH", entityName: "萧景衡", itemType: "identity-face", title: "面部" });
  recordShotAssetRefExclusion(f.shot.id, item);
  const spec = { firstFrame: "苏昭宁站在桌旁。", beats: [
    { action: "苏昭宁拿起十年后的信，扫过尸检记录、地道图和货单，当众把争位与死亡之间的错误因果改为阻止萧景衡点火。" },
    { action: "苏昭宁讲清真正因果是阻止萧景衡点火；众人凝神听取。" },
  ] };
  updateShot(f.shot.id, { specJson: JSON.stringify(spec) });
  assert.equal(manualAssetRefConflict(f.shot.id), null);
  spec.beats.push({ action: "苏昭宁冲上前阻止萧景衡点火。" });
  updateShot(f.shot.id, { specJson: JSON.stringify(spec) });
  assert.match(manualAssetRefConflict(f.shot.id)!, /人工移除/);
});

test("人物资产移除后，不同措辞的叙述、假设、台词和所属道具不再伪装成出镜", () => {
  const f = fixture(), item = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "JH", entityName: "萧景衡", itemType: "identity-face", title: "面部" });
  recordShotAssetRefExclusion(f.shot.id, item);
  for (const action of [
    "苏昭宁当众解释必须抢在萧景衡之前行动。",
    "谢沉渊分析萧景衡可能已经派人埋伏。",
    "苏昭宁担心萧景衡走入城门以后会点火。",
    "顾长风说「萧景衡明日便会出现在殿中」。",
    "她指向萧景衡的信件和遗像。",
    "真正的目标是让萧景衡不能得逞。",
  ]) {
    updateShot(f.shot.id, { specJson: JSON.stringify({ firstFrame: "众人围桌。", beats: [{ action }] }) });
    assert.equal(manualAssetRefConflict(f.shot.id), null, action);
  }
  for (const action of ["萧景衡从门外走入。", "萧景衡站在苏昭宁身旁。", "苏昭宁拉住萧景衡。", "苏昭宁解释计划，萧景衡走入房间。", "萧景衡与苏昭宁并肩站在殿前。", "萧景衡身穿黑袍。", "萧景衡在画面右侧。", "苏昭宁和萧景衡对视。"] ) {
    updateShot(f.shot.id, { specJson: JSON.stringify({ firstFrame: action }) });
    assert.match(manualAssetRefConflict(f.shot.id)!, /人工移除/, action);
  }
});
