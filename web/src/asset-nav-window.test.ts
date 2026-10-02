import assert from "node:assert/strict";
import { test } from "node:test";
import { api, type AssetNavEntity } from "./api.ts";
import { ASSET_NAV_PAGE_SIZE, buildAssetNavBranches, assetNavPageFor, assetNavWindow } from "./asset-nav-window.ts";

const fixture: AssetNavEntity[] = Array.from({ length: 10000 }, (_, i) => ({
  kind: "prop", category: "prop-key", entityCode: `P${i}`, entityName: `道具${String(i).padStart(6, "0")}`,
  total: 1, approved: i % 2, itemIds: [`ait_${i}`],
}));

test("10k navigation retains every identity/count without rendering an unbounded page", () => {
  const original = JSON.stringify(fixture), branch = buildAssetNavBranches(fixture).get("prop")!.get("prop-key")!;
  assert.equal(branch.total, 10000); assert.equal(branch.rows.length, 10000);
  const codes: string[] = [];
  for (let p = 0; p < 100; p++) {
    const result = assetNavWindow(branch.rows, "", p);
    assert.equal(result.pages, 100); assert.equal(result.rows.length, ASSET_NAV_PAGE_SIZE);
    codes.push(...result.rows.map(row => row.code));
  }
  assert.equal(codes.length, 10000); assert.equal(new Set(codes).size, 10000);
  assert.equal(JSON.stringify(fixture), original); assert.equal(branch.rows.reduce((sum, row) => sum + row.approved, 0), 5000);
});

test("search reaches off-page identities; deep links locate their page; shrinking filters clamp old pages", () => {
  const rows = buildAssetNavBranches(fixture).get("prop")!.get("prop-key")!.rows;
  assert.equal(assetNavPageFor(rows, "P9999"), 99);
  assert.equal(assetNavWindow(rows, "", assetNavPageFor(rows, "P9999")).rows.at(-1)?.code, "P9999");
  assert.equal(assetNavWindow(rows, "p9999", 99).rows[0].code, "P9999");
  assert.equal(assetNavWindow(rows, " 道具009999 ", 0).count, 1);
  assert.equal(assetNavWindow(rows, "not present", 70).count, 0);
  assert.equal(assetNavWindow(rows, "", NaN).page, 0);
  assert.equal(assetNavWindow(rows, "", -10).page, 0);
  assert.equal(assetNavWindow(rows, "", Infinity).rows.length, 100);
});

test("legacy names, literal special characters and duplicate rows preserve category/kind boundaries", () => {
  const entry: AssetNavEntity = { kind: "prop", category: "prop-key", entityCode: "", entityName: "木匣%_钥匙", total: 2, approved: 1, itemIds: ["a", "b"] };
  const tree = buildAssetNavBranches([entry, { ...entry, itemIds: ["c", "d"] }, { ...entry, kind: "character" }, { ...entry, category: "prop-recurring" }]);
  const branch = tree.get("prop")!.get("prop-key")!;
  assert.equal(branch.rows.length, 1); assert.equal(branch.total, 4); assert.equal(branch.rows[0].approved, 2);
  assert.deepEqual(branch.rows[0].itemIds, ["a", "b", "c", "d"]);
  assert.equal(assetNavWindow(branch.rows, "%_", 0).count, 1);
  assert.equal(tree.get("character")!.get("prop-key")!.total, 2);
  assert.equal(tree.get("prop")!.get("prop-recurring")!.total, 2);
});

test("entity page API sends exact encoded key with bounded pagination", async () => {
  const original = globalThis.fetch, urls: URL[] = [];
  globalThis.fetch = (async url => { urls.push(new URL(String(url), "http://local")); return new Response(JSON.stringify({ ok: true, items: [] })); }) as typeof fetch;
  try {
    await api.assetPage("dra_one", { kind: "prop", entityKey: "木匣%_钥匙 / 甲", cursor: "next-page" });
    const query = urls[0].searchParams;
    assert.equal(query.get("entityKey"), "木匣%_钥匙 / 甲"); assert.equal(query.get("limit"), "60");
    assert.equal(query.get("cursor"), "next-page"); assert.notEqual(query.get("paged"), "false");
  } finally { globalThis.fetch = original; }
});
