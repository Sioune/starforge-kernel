import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "starforge-entity-summary-test-"));
process.env.KERNEL_DATA_DIR = directory;
for (const key of ["KERNEL_BACKGROUND_AUTOMATION_ENABLED", "KERNEL_DISTRIBUTION_AUTOMATION_ENABLED", "KERNEL_JIMENG_AUTO_TAKEOVER"]) process.env[key] = "0";
const { db } = await import("../db.ts");
const { createDrama } = await import("../domain.ts");
const { listAssetSummaries, AssetCursorError } = await import("../assets/asset-list.ts");
const { api } = await import("../api.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
const drama = createDrama({ title: "大库实体范围" }), other = createDrama({ title: "另一剧同名" });
const insert = db.prepare(`INSERT INTO asset_items(id,drama_id,kind,category,entity_code,entity_name,item_type,uid,title,status,created_at,updated_at)
  VALUES(?,?,?,'prop-key',?,?,'prop-master',?,?,?,'2026-01-01','2026-01-01')`);
db.exec("BEGIN");
for (let i = 0; i < 10000; i++) insert.run(`background_${i}`, drama.id, "prop", `BG${i}`, `背景${i}`, `BG-${i}`, `背景${i}`, "draft");
for (let i = 0; i < 145; i++) insert.run(`variant_${i}`, drama.id, "prop", "木匣%_钥匙 / 甲", "同一实体", `ENTITY-${i}`, `变体${i}`, i % 2 ? "approved" : "draft");
insert.run("legacy", drama.id, "prop", "", " 旧称%_ /乙 ", "LEGACY", "旧名称", "draft");
insert.run("foreign", other.id, "prop", "木匣%_钥匙 / 甲", "同一实体", "FOREIGN", "另一剧", "draft");
insert.run("other-kind", drama.id, "character", "木匣%_钥匙 / 甲", "同一实体", "OTHER-KIND", "不同种类", "draft");
db.exec("COMMIT");

test("exact entity paging returns all variants once, never a whole kind/other drama", () => {
  const ids: string[] = []; let cursor: string | undefined;
  do {
    const page = listAssetSummaries({ dramaId: drama.id, kind: "prop", entityKey: "木匣%_钥匙 / 甲", cursor });
    assert.equal(page.filteredTotal, 145); assert.equal(page.filteredApproved, 72); assert.ok(page.items.length <= 60);
    for (const item of page.items) { assert.equal(item.entityCode, "木匣%_钥匙 / 甲"); ids.push(item.id); }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  assert.equal(ids.length, 145); assert.equal(new Set(ids).size, 145);
  assert.equal(listAssetSummaries({ dramaId: other.id, kind: "prop", entityKey: "木匣%_钥匙 / 甲" }).items[0].id, "foreign");
});

test("old empty-code identity falls back to exact name; whitespace and wildcard characters are literal", () => {
  assert.equal(listAssetSummaries({ dramaId: drama.id, kind: "prop", entityKey: " 旧称%_ /乙 " }).items[0].id, "legacy");
  for (const key of ["旧称%_ /乙", "%", "木匣", ""]) assert.equal(listAssetSummaries({ dramaId: drama.id, kind: "prop", entityKey: key }).filteredTotal, 0);
});

test("entity cursors cannot cross identities/kinds and exact SQL uses entity index", () => {
  const cursor = listAssetSummaries({ dramaId: drama.id, kind: "prop", entityKey: "木匣%_钥匙 / 甲" }).nextCursor!;
  assert.throws(() => listAssetSummaries({ dramaId: drama.id, kind: "prop", entityKey: "BG0", cursor }), AssetCursorError);
  assert.throws(() => listAssetSummaries({ dramaId: drama.id, kind: "character", entityKey: "木匣%_钥匙 / 甲", cursor }), AssetCursorError);
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM asset_items i WHERE i.drama_id=? AND i.kind=? AND COALESCE(NULLIF(i.entity_code,''),i.entity_name)=?").all(drama.id, "prop", "木匣%_钥匙 / 甲");
  assert.match(JSON.stringify(plan), /idx_asset_items_entity_key/);
});

test("actual summary GET accepts encoded entity key and changes neither jobs nor business data", async () => {
  const before = db.prepare("SELECT total_changes() n").get()!.n;
  const path = `/asset-items?${new URLSearchParams({ dramaId: drama.id, kind: "prop", view: "summary", entityKey: "木匣%_钥匙 / 甲" })}`;
  const response = await api.request(path), result = await response.json();
  assert.equal(response.status, 200); assert.equal(result.items.length, 60); assert.equal(result.filteredTotal, 145);
  assert.equal(result.filteredApproved, 72); assert.ok(result.nextCursor);
  assert.equal(db.prepare("SELECT total_changes() n").get()!.n, before);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM jobs").get()!.n, 0);
});
