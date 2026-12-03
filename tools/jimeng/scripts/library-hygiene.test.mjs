import assert from "node:assert/strict";
import test from "node:test";
import { keepIdsForActiveTasks, REFERENCE_MATERIAL_NAME, selectStaleLibraryAssets } from "./library-hygiene.mjs";

const cards = [
  { assetId: "uploaded:1", name: "01-reference.jpg" },
  { assetId: "uploaded:2", name: "02-reference.jpg" },
  { assetId: "uploaded:3", name: "character-anchor.png" },
  { assetId: "uploaded:4", name: "03-reference.jpg" },
];

test("只挑逐镜参考副本，锚点图与其它素材不动", () => {
  const stale = selectStaleLibraryAssets(cards);
  assert.deepEqual(stale.map(item => item.assetId), ["uploaded:1", "uploaded:2", "uploaded:4"]);
});

test("被未完成任务引用的 id 必须保留", () => {
  const stale = selectStaleLibraryAssets(cards, { keepIds: ["uploaded:2"] });
  assert.deepEqual(stale.map(item => item.assetId), ["uploaded:1", "uploaded:4"]);
});

test("清理数量有上限，避免一次全删", () => {
  const stale = selectStaleLibraryAssets(cards, { limit: 1 });
  assert.equal(stale.length, 1);
  assert.equal(stale[0].assetId, "uploaded:1");
});

test("逐镜副本命名规则只认编号参考图", () => {
  assert.equal(REFERENCE_MATERIAL_NAME.test("01-reference.jpg"), true);
  assert.equal(REFERENCE_MATERIAL_NAME.test("15-REFERENCE.PNG"), true);
  assert.equal(REFERENCE_MATERIAL_NAME.test("preview.jpg"), false);
  assert.equal(REFERENCE_MATERIAL_NAME.test("01-reference.jpg.bak"), false);
});

test("已提交/取片中的任务，其参考素材 id 不能被清理", () => {
  const tasks = [
    { state: "submitted", submissionAttempt: { referenceAssetIds: ["uploaded:9"] } },
    { state: "awaiting_collection", submissionAttempt: { references: [{ assetId: "uploaded:10" }] } },
    { state: "completed", submissionAttempt: { referenceAssetIds: ["uploaded:11"] } },
    { state: "awaiting_browser" },
  ];
  assert.deepEqual(keepIdsForActiveTasks(tasks).sort(), ["uploaded:10", "uploaded:9"]);
});
