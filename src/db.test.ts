import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// 启动迁移会直接读写固定数据目录，必须先把数据目录指到临时目录。
const testDataDir = mkdtempSync(join(tmpdir(), "starforge-db-migration-"));
process.env.KERNEL_DATA_DIR = testDataDir;

const { db, backfillProjectOwnership, backfillJobsProjectOwnership } = await import("./db.ts");

after(() => {
  db.close();
  rmSync(testDataDir, { recursive: true, force: true });
});

const now = new Date().toISOString();

function insertDrama(id: string, title: string): void {
  db.exec(`INSERT INTO dramas (id,title,created_at,updated_at) VALUES ('${id}','${title}','${now}','${now}')`);
}

function insertAssetItem(id: string, dramaId: string, uid: string): void {
  db.exec(`INSERT INTO asset_items
    (id,drama_id,kind,category,entity_code,entity_name,item_type,variant,seq,uid,title,prompt,negative_prompt,aspect_ratio,spec_json,status,created_at,updated_at)
    VALUES ('${id}','${dramaId}','character','character-main','N1','测试角色','identity-face','A',0,'${uid}','测试角色面部身份锚点','','','3:4','{}','draft','${now}','${now}')`);
}

function insertDetachedAsset(id: string, itemId: string): void {
  db.exec(`INSERT INTO assets (id,drama_id,kind,mime,path,bytes,sha256,selected,created_at,asset_item_id)
    VALUES ('${id}',NULL,'image','image/png','C:/tmp/${id}.png',0,'',0,'${now}','${itemId}')`);
}

function assetDrama(id: string): string | null {
  return (db.prepare("SELECT drama_id FROM assets WHERE id=?").get(id) as { drama_id: string | null }).drama_id;
}

// 生产故障复现：删除整部剧后 assets.drama_id 已置空，而 asset_items 仍留着已删除
// 项目的 ID。旧回填会把这个失效 ID 写回 assets.drama_id，撞上外键后服务直接起不来。
test("删除项目后残留的资产条目不会让归属回填撞上外键", () => {
  insertDrama("dra_gone", "已删除项目");
  insertAssetItem("ait_orphan", "dra_gone", "P-N1ORPH-A-06");
  insertDetachedAsset("ast_orphan", "ait_orphan");
  db.exec("DELETE FROM dramas WHERE id='dra_gone'");

  backfillProjectOwnership();

  assert.equal(assetDrama("ast_orphan"), null, "找不到所属项目的素材必须保持未挂载，而不是写回失效项目");
});

test("所属项目仍存在时归属回填照常生效", () => {
  insertDrama("dra_alive", "在产项目");
  insertAssetItem("ait_live", "dra_alive", "P-N2LIVE-A-06");
  insertDetachedAsset("ast_live", "ait_live");

  backfillProjectOwnership();

  assert.equal(assetDrama("ast_live"), "dra_alive");
});

test("任务归属回填同样跳过已删除项目", () => {
  db.exec(`INSERT INTO jobs (id,capability,profile_id,profile_snapshot_json,target_type,target_id,status,input_json,created_at,drama_id)
    VALUES ('job_orphan','text','text-local','{}','asset-item','ait_orphan','succeeded','{}','${now}',NULL)`);
  backfillJobsProjectOwnership();
  const { drama_id: dramaId } = db.prepare("SELECT drama_id FROM jobs WHERE id='job_orphan'").get() as { drama_id: string | null };
  assert.equal(dramaId, null);

  db.exec(`INSERT INTO jobs (id,capability,profile_id,profile_snapshot_json,target_type,target_id,status,input_json,created_at,drama_id)
    VALUES ('job_live','text','text-local','{}','asset-item','ait_live','succeeded','{}','${now}',NULL)`);
  backfillJobsProjectOwnership();
  const live = db.prepare("SELECT drama_id FROM jobs WHERE id='job_live'").get() as { drama_id: string | null };
  assert.equal(live.drama_id, "dra_alive");
});