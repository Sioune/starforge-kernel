import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "starforge-mount-atomic-"));
process.env.KERNEL_DATA_DIR = directory;
const { db, run } = await import("../db.ts");
const { createDrama, createEpisode, createShot, updateShot } = await import("../domain.ts");
const { createAssetItem, listAssetItems } = await import("./asset-items.ts");
const { listShotAssetRefs } = await import("./shot-refs.ts");
const { recordShotAssetRefExclusion } = await import("./asset-ref-exclusions.ts");
const { writeAssetContinuity } = await import("./continuity-contract.ts");
const { applyEpisodeMounting, planEpisodeMountingFromOutput, episodeMountingInputSignature } = await import("./asset-mounting.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const drama = createDrama({ title: "动态补挂验证" });
  const episode = createEpisode({ dramaId: drama.id, code: "E01", title: "患者走入诊室" });
  const shot = createShot({ episodeId: episode.id, code: "SH001", title: "相见", prompt: "患者走入诊室，握着门禁卡" });
  return { drama, episode, shot };
}
function output(character = "患者") {
  return JSON.stringify({ shots: [{ index: 1, characters: [character], locations: [], props: [] }], newEntities: [] });
}
function plan(id: string, text = output()) {
  const result = planEpisodeMountingFromOutput(id, text);
  if (!result.ok) assert.fail(result.error.message);
  return result.plan;
}

test("两集分析到同一新角色：首集建草稿，后集复用；重复回执不新增资产或挂载", () => {
  const { drama, episode, shot } = fixture();
  const next = createEpisode({ dramaId: drama.id, code: "E02", title: "患者再次出现" });
  const nextShot = createShot({ episodeId: next.id, code: "SH001", title: "复诊", prompt: "患者复诊" });
  const first = plan(episode.id), second = plan(next.id), snapshot = structuredClone(second);
  assert.equal(applyEpisodeMounting(first).createdItems, 2);
  const applied = applyEpisodeMounting(second);
  assert.equal(applied.createdItems, 0); assert.equal(applied.addedRefs, 2);
  assert.deepEqual(listShotAssetRefs(shot.id).map(r => r.itemId).sort(), listShotAssetRefs(nextShot.id).map(r => r.itemId).sort());
  assert.deepEqual(second, snapshot, "preserve original preview");
  assert.equal(applyEpisodeMounting(second).addedRefs, 0);
  assert.equal(listAssetItems({ dramaId: drama.id }).length, 2);
  assert.ok(listAssetItems({ dramaId: drama.id }).every(item => item.status === "draft"));
});

test("已有草稿和已登记别名直接复用，缺少的全身条目可单独补建", () => {
  const { drama, episode, shot } = fixture();
  const face = createAssetItem({ dramaId: drama.id, kind: "character", entityName: "病人", entityCode: "PAT",
    itemType: "identity-face", title: "面部", specJson: writeAssetContinuity("{}", { aliases: ["患者"], distinctFrom: [], locks: [] }) });
  const applied = applyEpisodeMounting(plan(episode.id));
  assert.equal(applied.createdItems, 1); assert.equal(applied.addedRefs, 2);
  assert.ok(listShotAssetRefs(shot.id).some(ref => ref.itemId === face.id));
  assert.ok(listAssetItems({ dramaId: drama.id }).every(item => item.entityName === "病人"));
});

test("确认剧情变化令旧计划失效；衍生提示词/QC变化不无故重跑挂载分析", () => {
  const { drama, episode, shot } = fixture();
  const preview = plan(episode.id), signature = episodeMountingInputSignature(episode.id);
  updateShot(shot.id, { keyframePrompt: "新画图描述", specJson: JSON.stringify({ autoReview: { result: "pending" } }) });
  assert.equal(episodeMountingInputSignature(episode.id), signature);
  updateShot(shot.id, { prompt: "医生独自留在房间，患者不出镜" });
  const parsed = planEpisodeMountingFromOutput(episode.id, output(), undefined, signature);
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.equal(parsed.error.code, "MOUNTING_INPUT_CHANGED");
  assert.throws(() => applyEpisodeMounting(preview), { code: "MOUNTING_INPUT_CHANGED" });
  assert.equal(listAssetItems({ dramaId: drama.id }).length, 0);
  assert.equal(listShotAssetRefs(shot.id).length, 0);
});

test("跨集分镜、跨剧资产、作废条目不得由挂载方案复活或越界写入", () => {
  const a = fixture(), b = fixture();
  const preview = plan(a.episode.id);
  const other = createAssetItem({ dramaId: b.drama.id, kind: "character", entityName: "患者", entityCode: "PAT", itemType: "identity-face", title: "另剧" });
  const foreignShot = structuredClone(preview); foreignShot.shots[0]!.shotId = b.shot.id;
  assert.throws(() => applyEpisodeMounting(foreignShot), { code: "MOUNTING_SHOT_MISMATCH" });
  const foreignAsset = structuredClone(preview); foreignAsset.shots[0]!.entities[0]!.matchedItemId = other.id;
  assert.throws(() => applyEpisodeMounting(foreignAsset), { code: "MOUNTING_ASSET_MISMATCH" });
  const archived = createAssetItem({ dramaId: a.drama.id, kind: "character", entityName: "患者", entityCode: "PAT", itemType: "identity-face", title: "已作废" });
  run("UPDATE asset_items SET status='archived' WHERE id=?", archived.id);
  assert.throws(() => applyEpisodeMounting(preview), { code: "MOUNTING_ASSET_ARCHIVED" });
  assert.equal(listShotAssetRefs(a.shot.id).length, 0);
  assert.equal(listAssetItems({ dramaId: a.drama.id }).length, 1);
});

test("挂载中途失败时撤回本次全部草稿和依赖，不留下半份可误判完成的结果", () => {
  const { drama, episode, shot } = fixture();
  const preview = plan(episode.id);
  db.exec(`CREATE TRIGGER reject_test_mount BEFORE INSERT ON shot_asset_refs
    WHEN NEW.shot_id='${shot.id}' BEGIN SELECT RAISE(ABORT, 'injected-mount-failure'); END`);
  try { assert.throws(() => applyEpisodeMounting(preview), /injected-mount-failure/); }
  finally { db.exec("DROP TRIGGER reject_test_mount"); }
  assert.equal(listAssetItems({ dramaId: drama.id }).length, 0);
  assert.equal(listShotAssetRefs(shot.id).length, 0);
  assert.equal(applyEpisodeMounting(preview).createdItems, 2);
});

test("人工删除后旧整集挂载回执失效，重新分析也不能补回或创建替代草稿", () => {
  const f = fixture(), item = createAssetItem({ dramaId: f.drama.id, kind: "character", entityCode: "PAT", entityName: "患者", itemType: "identity-face", title: "面部" });
  const original = plan(f.episode.id), before = listAssetItems({ dramaId: f.drama.id }).map(item => item.id);
  recordShotAssetRefExclusion(f.shot.id, item);
  assert.throws(() => applyEpisodeMounting(original), { code: "MOUNTING_INPUT_CHANGED" });
  const fresh = plan(f.episode.id);
  assert.throws(() => applyEpisodeMounting(fresh), { code: "REF_MANUALLY_REMOVED" });
  assert.deepEqual(listAssetItems({ dramaId: f.drama.id }).map(item => item.id), before);
  assert.equal(listShotAssetRefs(f.shot.id).length, 0);
});
