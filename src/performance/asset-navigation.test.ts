import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAssetNavBranches } from "../../web/src/asset-nav-window.ts";
import type { AssetNavEntity } from "../../web/src/api.ts";

const directory = mkdtempSync(join(tmpdir(), "starforge-nav-page-"));
process.env.KERNEL_DATA_DIR = directory;
for (const key of ["KERNEL_BACKGROUND_AUTOMATION_ENABLED", "KERNEL_DISTRIBUTION_AUTOMATION_ENABLED", "KERNEL_JIMENG_AUTO_TAKEOVER"]) process.env[key] = "0";
const { db } = await import("../db.ts");
const { createDrama } = await import("../domain.ts");
const { assetNavigation } = await import("../assets/asset-list.ts");
const { assetNavigationOverview, assetNavigationPage } = await import("../assets/asset-navigation.ts");
const { measureApi, performanceSnapshot } = await import("./metrics.ts");
const { api } = await import("../api.ts");
after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
const drama = createDrama({ title: "大库侧栏" }), other = createDrama({ title: "同名另一剧" });
const insert = db.prepare(`INSERT INTO asset_items(id,drama_id,kind,category,entity_code,entity_name,item_type,title,created_at,updated_at)
  VALUES(?,?,?,'prop-key',?,?,'prop-master',?,'2026-01-01','2026-01-01')`);
db.exec("BEGIN");
for (let i = 0; i < 10000; i++) insert.run(`nav_${i}`, drama.id, "prop", `P${i}`, `道具${String(i).padStart(6, "0")}`, `道具${i}`);
insert.run("alias_a", drama.id, "prop", "ALIAS", "阿甲", "同一实体一");
insert.run("alias_b", drama.id, "prop", "ALIAS", "苏乙", "同一实体二");
insert.run("legacy", drama.id, "prop", "", " 旧称%_ /甲 ", "旧名称");
insert.run("foreign", other.id, "prop", "P9999", "道具009999", "另一剧");
db.exec("COMMIT");
const page = (filter: { q?: string; page?: number; activeKey?: string } = {}) => assetNavigationPage({ dramaId: drama.id, kind: "prop", category: "prop-key", ...filter });
const version = (id = drama.id) => db.prepare("SELECT SUM(version) version FROM asset_navigation_branch_revision WHERE drama_id=?").get(id)?.version ?? 0;

test("initial navigation transfers only branch counts; bounded pages preserve every legacy identity, name and Chinese sort", () => {
  const legacy = assetNavigation(drama.id), overview = assetNavigationOverview(drama.id);
  assert.ok(JSON.stringify(legacy).length > 1000000, "large fixture must reproduce the old all-entity payload");
  assert.ok(JSON.stringify(overview).length < 1000); assert.equal(overview.branches.length, 1);
  assert.equal(overview.branches[0].total, 10003); assert.equal(overview.branches[0].entityCount, 10002);
  const expected = buildAssetNavBranches(legacy as AssetNavEntity[]).get("prop")!.get("prop-key")!.rows
    .map(row => ({ entityKey: row.code, entityName: row.name, total: row.total, approved: row.approved }));
  const actual: ReturnType<typeof page>["entities"] = [];
  for (let i = 0; i < page().pages; i++) {
    const result = page({ page: i }); assert.ok(result.entities.length <= 100);
    assert.ok(result.entities.every(row => !("itemIds" in row))); actual.push(...result.entities);
  }
  assert.deepEqual(actual, expected); assert.equal(new Set(actual.map(row => row.entityKey)).size, 10002);
});

test("off-page deep links and literal search reach all identities; asset IDs resolve without transferring ID arrays", () => {
  const active = page({ activeKey: "P9999" }); assert.ok(active.page > 90);
  assert.ok(active.entities.some(row => row.entityKey === "P9999"));
  assert.equal(page({ q: " p9999 ", page: 80 }).entities[0].entityKey, "P9999");
  assert.equal(page({ q: "%_" }).entities[0].entityKey, " 旧称%_ /甲 ");
  assert.equal(page({ q: "missing", page: 80 }).filteredTotal, 0);
  assert.equal(page({ page: NaN }).page, 0); assert.equal(page({ page: -2 }).page, 0);
  assert.deepEqual(assetNavigationOverview(drama.id, { itemId: "nav_9999" }).active, [{ kind: "prop", category: "prop-key", entityKey: "P9999" }]);
  assert.equal(assetNavigationOverview(drama.id, { itemId: "foreign" }).active.length, 0);
});

test("hot branch reads do not rescan/sort after prompts or unrelated-project writes; callers cannot corrupt retained rows", async () => {
  page(); const previous = version();
  db.prepare("UPDATE asset_items SET prompt='新提示词',status='generated' WHERE id='nav_9999'").run();
  db.prepare("UPDATE asset_items SET entity_name='另一剧新名称' WHERE id='foreign'").run();
  insert.run("same_drama_other_kind", drama.id, "character", "C_OTHER", "其他人物", "人物");
  db.prepare("DELETE FROM asset_items WHERE id='same_drama_other_kind'").run();
  assert.equal(db.prepare("SELECT version FROM asset_navigation_branch_revision WHERE drama_id=? AND kind='prop' AND category='prop-key'").get(drama.id)!.version, previous);
  const result = await measureApi("navigation-index-hot", async () => page({ q: "P9999" }));
  assert.equal(performanceSnapshot().api.find(row => row.route === "navigation-index-hot")!.sqlP95, 1);
  result.entities[0].entityName = "调用方乱改";
  assert.equal(page({ q: "P9999" }).entities[0].entityName, "道具009999");
});

test("external rename, selection, ownership move and deletion immediately invalidate only affected project display", () => {
  const external = new DatabaseSync(join(directory, "kernel.sqlite"));
  try {
    const previous = version(); external.prepare("UPDATE asset_items SET entity_name='改名道具',approved_asset_id='approved_image' WHERE id='nav_9999'").run();
    assert.ok(Number(version()) > Number(previous)); assert.equal(page({ q: "改名道具" }).entities[0].approved, 1);
    assert.equal(assetNavigationOverview(drama.id).branches[0].approved, 1);
    const selectedVersion = version(); external.prepare("UPDATE asset_items SET approved_asset_id='another_approved_image' WHERE id='nav_9999'").run();
    assert.equal(version(), selectedVersion, "Replacing a non-null selection does not change display counts");
    const oldOther = version(other.id);
    external.prepare("UPDATE asset_items SET drama_id=? WHERE id='nav_9999'").run(other.id);
    assert.equal(page({ q: "P9999" }).filteredTotal, 0); assert.ok(Number(version(other.id)) > Number(oldOther));
    assert.equal(assetNavigationOverview(other.id, { itemId: "nav_9999" }).active.length, 1);
    external.prepare("DELETE FROM asset_items WHERE id='alias_b'").run();
    assert.equal(page({ q: "ALIAS" }).entities[0].total, 1);
  } finally { external.close(); }
});

test("uncommitted and rolled-back facts never populate the shared index under a reused token", () => {
  const previous = version(); page();
  db.exec("BEGIN"); insert.run("transient_a", drama.id, "prop", "TEMP_A", "临时甲", "甲");
  assert.equal(page({ q: "TEMP_A" }).filteredTotal, 1); db.exec("ROLLBACK");
  db.exec("BEGIN"); insert.run("transient_b", drama.id, "prop", "TEMP_B", "临时乙", "乙");
  assert.equal(page({ q: "TEMP_A" }).filteredTotal, 0); assert.equal(page({ q: "TEMP_B" }).filteredTotal, 1); db.exec("ROLLBACK");
  assert.equal(version(), previous); assert.equal(page({ q: "TEMP_B" }).filteredTotal, 0);
});

test("actual overview/page GETs are bounded and read-only; missing page scope is rejected", async () => {
  const before = db.prepare("SELECT total_changes() n").get()!.n;
  const scope = new URLSearchParams({ dramaId: drama.id });
  const overview = await api.request(`/asset-items?${scope}&view=nav-overview`);
  assert.equal(overview.status, 200); assert.ok((await overview.text()).length < 1000);
  const result = await (await api.request(`/asset-items?${scope}&view=nav-page&kind=prop&category=prop-key`)).json();
  assert.equal(result.entities.length, 100); assert.ok(result.entityCount > 9990);
  assert.equal((await api.request(`/asset-items?${scope}&view=nav-page`)).status, 400);
  assert.equal(db.prepare("SELECT total_changes() n").get()!.n, before);
});

test("opened-branch index retention is bounded; evicted scopes rebuild without losing identities", async () => {
  for (let i = 0; i < 9; i++) {
    insert.run(`lru_${i}`, drama.id, "prop", `LRU${i}`, `分页${i}`, `分页${i}`);
    db.prepare("UPDATE asset_items SET category=? WHERE id=?").run(`lru-category-${i}`, `lru_${i}`);
  }
  const branch = (category: string) => assetNavigationPage({ dramaId: drama.id, kind: "prop", category });
  for (let i = 0; i < 9; i++) assert.equal(branch(`lru-category-${i}`).entities[0].entityKey, `LRU${i}`);
  await measureApi("navigation-index-retained", async () => branch("lru-category-8"));
  await measureApi("navigation-index-evicted", async () => branch("lru-category-0"));
  const metrics = performanceSnapshot().api;
  assert.equal(metrics.find(row => row.route === "navigation-index-retained")!.sqlP95, 1);
  assert.equal(metrics.find(row => row.route === "navigation-index-evicted")!.sqlP95, 2);
});
