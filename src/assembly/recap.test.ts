import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-recap-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { db } = await import("../db.ts");
const { listRecapSegments, queueRecapRender, recapPlan, resolveMergeInputs } = await import("./recap.ts");

const now = new Date().toISOString();
db.exec(`
  INSERT INTO dramas (id,title,created_at,updated_at) VALUES ('dra_rc','片头片尾测试','${now}','${now}');
  INSERT INTO episodes (id,drama_id,code,title,ord,created_at,updated_at)
    VALUES ('ep_rc1','dra_rc','E01','第一集',1,'${now}','${now}'),
           ('ep_rc2','dra_rc','E02','第二集',2,'${now}','${now}');
`);

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

test("第一集没有前情回顾的来源集", () => {
  const plan = recapPlan("ep_rc1", "recap");
  assert.equal(plan.ok, false);
  assert.match(plan.ok ? "" : plan.error, /第一集/u);
});

test("下一集还没有优选关键帧时拒绝生成并说明原因", () => {
  const result = queueRecapRender("ep_rc1", "preview");
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.error, /优选的关键帧/u);
  assert.equal(listRecapSegments("ep_rc1").length, 0, "被拒绝时不应留下任务记录");
});

test("未勾选时不附加任何片头片尾或 BGM", () => {
  const inputs = resolveMergeInputs('asm_none', 'ep_rc1', 1);
  assert.equal(inputs.lead, null);
  assert.equal(inputs.tail, null);
  assert.equal(inputs.bgmPath, null);
});

test("总装不存在时也安全返回空输入，不抛异常", () => {
  const inputs = resolveMergeInputs('asm_missing', 'ep_missing', 2);
  assert.equal(inputs.lead, null);
  assert.equal(inputs.tail, null);
});