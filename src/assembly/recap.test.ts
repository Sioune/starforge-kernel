import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const testDataDir = mkdtempSync(join(tmpdir(), "starforge-recap-"));
process.env.KERNEL_DATA_DIR = testDataDir;
process.env.KERNEL_DISTRIBUTION_POSTERS_DIR = join(testDataDir, "assets", "posters");

const { db } = await import("../db.ts");
const { listRecapSegments, queueRecapRender, recapPlan, recoverInterruptedRecapRenders, resolveMergeInputs } = await import("./recap.ts");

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

test("重新生成会读取源集当前优选首镜作为封面兜底，并保留已有节拍配置", () => {
  const coverPath = join(testDataDir, "E02-current-keyframe.png");
  writeFileSync(coverPath, "image");
  db.exec(`
    INSERT INTO shots (id,episode_id,code,title,ord,created_at,updated_at)
      VALUES ('sh_rc2','ep_rc2','SH001','首镜',1,'${now}','${now}');
    INSERT INTO assets (id,shot_id,kind,mime,path,bytes,sha256,selected,created_at,public_url)
      VALUES ('ast_rc2','sh_rc2','image','image/png','${coverPath.replaceAll("'", "''")}',5,'sha',1,'${now}','');
  `);
  const first = queueRecapRender("ep_rc1", "preview", { beatMs: 720, coverMs: 1500 });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.segment.cover?.source, "keyframe");
  assert.equal(first.segment.cover?.fileName, "E02-current-keyframe.png");
  assert.equal(first.segment.durationMs, 2220);

  const regenerated = queueRecapRender("ep_rc1", "preview");
  assert.equal(regenerated.ok, true);
  if (!regenerated.ok) return;
  assert.equal(regenerated.segment.config.beatMs, 720, "重新生成不能重置既有节拍");
  assert.equal(regenerated.segment.config.coverMs, 1500, "重新生成不能重置既有封面时长");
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

test("重启遗留的回顾/预告running恢复为原任务排队，配置与成功产物保留", () => {
  const row = db.prepare("SELECT * FROM assembly_recaps WHERE episode_id='ep_rc1'").get()!;
  const id = String(row.id);
  db.prepare("UPDATE assembly_recaps SET status='running',progress=0.3,started_at=?,output_path=? WHERE id=?")
    .run(now, "preserved-old-output.mp4", id);
  assert.equal(recoverInterruptedRecapRenders(), 1);
  const recovered = db.prepare("SELECT * FROM assembly_recaps WHERE id=?").get(id)!;
  assert.equal(recovered.status, "queued");
  assert.equal(recovered.started_at, null);
  assert.equal(recovered.config_json, row.config_json);
  assert.equal(recovered.output_path, "preserved-old-output.mp4");
  assert.equal(recoverInterruptedRecapRenders(), 0, "重复恢复不能新建任务");
  db.prepare("UPDATE assembly_recaps SET status='succeeded' WHERE id=?").run(id);
  assert.equal(recoverInterruptedRecapRenders(), 0);
  assert.equal(db.prepare("SELECT output_path FROM assembly_recaps WHERE id=?").get(id)?.output_path, "preserved-old-output.mp4");
});
