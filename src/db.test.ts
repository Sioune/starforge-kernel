import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";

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

function isolatedWorker(source: string, dataDir = testDataDir) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source],
    { env: { ...process.env, KERNEL_DATA_DIR: dataDir }, windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = "";
  child.stderr!.on("data", value => { stderr += String(value); });
  const done = once(child, "exit").then(([code]) => code);
  const ready = Promise.race([once(child, "message"), done.then(code => { throw new Error(`worker exited ${code}: ${stderr}`); })]);
  return { child, done, ready, diagnostics: () => stderr, stop: async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done;
  } };
}

for (const legacy of [false, true]) test(legacy
  ? "首次分类迁移只归类空白旧条目，不覆盖已明确指定的分类"
  : "空库启动即结案分类迁移；首批新资产的手工分类在重启后保持", async () => {
  const directory = mkdtempSync(join(tmpdir(), "starforge-category-restart-"));
  const imports = `
    import assert from 'node:assert/strict';
    process.send('ready');
    const {db}=await import(${JSON.stringify(new URL("./db.ts", import.meta.url).href)});
  `;
  let prepare: ReturnType<typeof isolatedWorker> | undefined, restart: ReturnType<typeof isolatedWorker> | undefined;
  try {
    prepare = isolatedWorker(imports + `
      assert.ok(db.prepare("SELECT value_json FROM app_settings WHERE key='asset_category_v1'").get());
      const {createDrama}=await import(${JSON.stringify(new URL("./domain.ts", import.meta.url).href)});
      const {createAssetItem}=await import(${JSON.stringify(new URL("./assets/asset-items.ts", import.meta.url).href)});
      const drama=createDrama({title:'分类重启隔离'});
      for(const name of ['手工道具','旧道具']) createAssetItem({dramaId:drama.id,kind:'prop',itemType:'prop-master',
        category:'prop-key',entityCode:name==='手工道具'?'MANUAL':'LEGACY',entityName:name,title:name});
      ${legacy ? `db.exec("DELETE FROM app_settings WHERE key='asset_category_v1'; UPDATE asset_items SET category='' WHERE entity_code='LEGACY'");` : ""}
      db.close(); process.exit(0);
    `, directory);
    await prepare.ready; assert.equal(await prepare.done, 0, prepare.diagnostics());
    restart = isolatedWorker(imports + `
      assert.equal(db.prepare("SELECT category FROM asset_items WHERE entity_code='MANUAL'").get().category,'prop-key');
      assert.equal(db.prepare("SELECT category FROM asset_items WHERE entity_code='LEGACY'").get().category,${JSON.stringify(legacy ? "prop-one-off" : "prop-key")});
      assert.ok(db.prepare("SELECT value_json FROM app_settings WHERE key='asset_category_v1'").get());
      db.close();process.exit(0);
    `, directory);
    await restart.ready; assert.equal(await restart.done, 0, restart.diagnostics());
  } finally { await prepare?.stop(); await restart?.stop(); rmSync(directory, { recursive: true, force: true }); }
});

test("独立服务启动遇短暂 SQLite 写锁等待原事务提交，而非迁移半途退出", async () => {
  const locker = isolatedWorker(`
    import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync(${JSON.stringify(join(testDataDir, "kernel.sqlite"))});
    db.exec('BEGIN IMMEDIATE');
    process.on('message',()=>{db.exec('COMMIT');db.close();process.exit(0)});
    process.send('locked');
  `);
  let reader: ReturnType<typeof isolatedWorker> | undefined;
  try {
    await locker.ready;
    reader = isolatedWorker(`
      process.send('importing');
      const {db}=await import(${JSON.stringify(new URL("./db.ts", import.meta.url).href)});
      db.close();process.exit(0);
    `);
    await reader.ready;
    await new Promise(resolve => setTimeout(resolve, 200));
    locker.child.send("release"); await locker.done;
    assert.equal(await reader.done, 0, reader.diagnostics());
  } finally { await locker.stop(); await reader?.stop(); }
});

test("运行时 SQLite 写锁只作短暂有界等待：不假成功、不无限阻塞", async () => {
  assert.equal((db.prepare("PRAGMA busy_timeout").get() as {timeout: number}).timeout, 100);
  const locker = isolatedWorker(`
    import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync(${JSON.stringify(join(testDataDir, "kernel.sqlite"))});
    db.exec('BEGIN IMMEDIATE');
    process.on('message',()=>{db.exec('COMMIT');db.close();process.exit(0)});
    process.send('locked');
  `);
  try {
    await locker.ready;
    const started = performance.now();
    assert.throws(() => db.exec("UPDATE dramas SET title='should-not-write' WHERE id='dra_alive'"), /locked/);
    assert.ok(performance.now() - started < 800, "不能把运行时写锁等待扩大成秒级服务卡死");
    assert.notEqual((db.prepare("SELECT title FROM dramas WHERE id='dra_alive'").get() as {title:string}).title, "should-not-write");
    locker.child.send("release"); await locker.done;
    db.exec("UPDATE dramas SET title='已解锁' WHERE id='dra_alive'");
    assert.equal((db.prepare("SELECT title FROM dramas WHERE id='dra_alive'").get() as {title:string}).title, "已解锁");
  } finally { await locker.stop(); }
});

test("运行时另一进程的短事务提交后当前写入正常完成", async () => {
  const locker = isolatedWorker(`
    import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync(${JSON.stringify(join(testDataDir, "kernel.sqlite"))});
    db.exec('BEGIN IMMEDIATE');
    process.on('message',()=>setTimeout(()=>{db.exec('COMMIT');db.close();process.exit(0)},30));
    process.send('locked');
  `);
  try {
    await locker.ready;
    locker.child.send("release-soon");
    db.exec("UPDATE dramas SET title='短事务完成' WHERE id='dra_alive'");
    assert.equal((db.prepare("SELECT title FROM dramas WHERE id='dra_alive'").get() as {title:string}).title, "短事务完成");
    assert.equal(await locker.done, 0, locker.diagnostics());
  } finally { await locker.stop(); }
});

const schemaModule = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);

// 生产故障复现：调度、恢复与回执相关的表曾经是「用到时才创建」，后台自动化一开，
// 启动时的僵尸检查点修复就读不到表，服务直接起不来。这些表必须随启动建好。
test("全新库只启动、不经任何流水线或调用，业务表已建好且可直接读取", async () => {
  const directory = mkdtempSync(join(tmpdir(), "starforge-schema-fresh-"));
  let worker: ReturnType<typeof isolatedWorker> | undefined;
  try {
    worker = isolatedWorker(`
      import assert from 'node:assert/strict';
      process.send('ready');
      const {db}=await import(${schemaModule("./db.ts")});
      // 此时只加载了数据库模块：还没有任何流水线、文本调用、生图或浏览器接管发生过
      const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
      for(const table of ['episode_shot_pipelines','upstream_recovery','shot_identity_decisions','job_result_receipts',
        'automation_runtime_events','codex_image_receipts','durable_text_invocations','provider_account_leases',
        'provider_process_owners','provider_account_waiters','jimeng_takeover_attempts','jimeng_takeover_worker_health'])
        assert.ok(tables.has(table),table+' 必须随启动建好，而不是等某个业务模块第一次运行才建');
      const columns=(table)=>db.prepare('PRAGMA table_info('+table+')').all().map(row=>row.name);
      for(const column of ['account_key','process_token','retry_authorized_at','superseded_by','recovery_next_at'])
        assert.ok(columns('durable_text_invocations').includes(column),'durable_text_invocations.'+column);
      assert.ok(columns('codex_image_receipts').includes('reconnect_count'));
      assert.ok(columns('provider_account_leases').includes('process_token'));
      assert.ok(columns('provider_process_owners').includes('os_birth'));
      const {repairZombieShotPipelines}=await import(${schemaModule("./pipeline/episode-pipeline.ts")});
      assert.equal(repairZombieShotPipelines(),0,"启动时开启后台自动化会直接调用它");
      const {automationRuntimeSnapshot}=await import(${schemaModule("./pipeline/automation-observability.ts")});
      const snapshot=automationRuntimeSnapshot();
      assert.deepEqual(snapshot.pipelines,[]);assert.deepEqual(snapshot.shotCheckpoints,[]);assert.deepEqual(snapshot.recentEvents,[]);
      const {listDurableTextInvocations}=await import(${schemaModule("./engine/durable-invoke.ts")});
      const {upstreamRecoveryPending}=await import(${schemaModule("./engine/upstream-recovery.ts")});
      const {listJimengTakeoverOwners}=await import(${schemaModule("./providers/takeover-owner.ts")});
      assert.deepEqual(listDurableTextInvocations(),[]);assert.equal(upstreamRecoveryPending(),0);assert.deepEqual(listJimengTakeoverOwners(),[]);
      db.close();process.exit(0);
    `, directory);
    await worker.ready; assert.equal(await worker.done, 0, worker.diagnostics());
  } finally { await worker?.stop(); rmSync(directory, { recursive: true, force: true }); }
});

test("旧版本延迟建表留下的库，启动时补齐后加的列和缺的表，原有数据保留", async () => {
  const directory = mkdtempSync(join(tmpdir(), "starforge-schema-upgrade-"));
  const legacy = new DatabaseSync(join(directory, "kernel.sqlite"));
  legacy.exec(`
    CREATE TABLE codex_image_receipts (job_id TEXT NOT NULL, attempt INTEGER NOT NULL, input_key TEXT NOT NULL, thread_id TEXT,
      started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, tool_completed INTEGER NOT NULL DEFAULT 0,
      turn_completed INTEGER NOT NULL DEFAULT 0, blocked_reason TEXT, output_json TEXT, PRIMARY KEY(job_id,attempt));
    CREATE TABLE durable_text_invocations (id TEXT PRIMARY KEY, request_key TEXT NOT NULL, idempotency_key TEXT, scope_json TEXT NOT NULL,
      profile_json TEXT NOT NULL, request_json TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
      owner_id TEXT, process_id INTEGER, lease_id TEXT, created_at INTEGER NOT NULL, started_at INTEGER,
      heartbeat_at INTEGER, finished_at INTEGER, queue_deadline_at INTEGER NOT NULL, execution_deadline_at INTEGER,
      deadline_at INTEGER NOT NULL, timeout_ms INTEGER NOT NULL, max_attempts INTEGER NOT NULL, result_json TEXT, adapter_settled_at INTEGER);
    CREATE TABLE provider_account_leases (id TEXT PRIMARY KEY, account_key TEXT NOT NULL, owner_id TEXT NOT NULL, task_id TEXT NOT NULL,
      process_id INTEGER NOT NULL, capacity INTEGER NOT NULL, acquired_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE provider_process_owners (process_id INTEGER PRIMARY KEY, process_token TEXT NOT NULL, registered_at INTEGER NOT NULL);
    INSERT INTO codex_image_receipts(job_id,attempt,input_key,thread_id,started_at,updated_at) VALUES ('job_legacy',1,'k','t',1,1);
    INSERT INTO durable_text_invocations(id,request_key,scope_json,profile_json,request_json,status,created_at,queue_deadline_at,deadline_at,timeout_ms,max_attempts)
      VALUES ('inv_legacy','k','{}','{}','{}','failed',0,0,0,1000,2);
  `);
  legacy.close();
  let worker: ReturnType<typeof isolatedWorker> | undefined;
  try {
    worker = isolatedWorker(`
      import assert from 'node:assert/strict';
      process.send('ready');
      const {db}=await import(${schemaModule("./db.ts")});
      const columns=(table)=>db.prepare('PRAGMA table_info('+table+')').all().map(row=>row.name);
      for(const column of ['tool_started','turn_status','terminal_error','runtime_key','requested_model','probe_at','execution_error','last_stream_error','reconnect_count'])
        assert.ok(columns('codex_image_receipts').includes(column),'codex_image_receipts.'+column);
      for(const column of ['account_key','process_token','retry_authorized_at','superseded_by','recovery_next_at'])
        assert.ok(columns('durable_text_invocations').includes(column),'durable_text_invocations.'+column);
      assert.ok(columns('provider_account_leases').includes('process_token'));
      assert.ok(columns('provider_process_owners').includes('os_birth'));
      for(const table of ['episode_shot_pipelines','upstream_recovery','shot_identity_decisions','job_result_receipts','automation_runtime_events',
        'provider_account_waiters','jimeng_takeover_attempts','jimeng_takeover_worker_health'])
        assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='"+table+"'").get(),table+' 缺失时应补建');
      assert.equal(db.prepare("SELECT job_id FROM codex_image_receipts").get().job_id,'job_legacy');
      assert.equal(db.prepare("SELECT status,recovery_next_at FROM durable_text_invocations WHERE id='inv_legacy'").get().status,'failed');
      db.close();process.exit(0);
    `, directory);
    await worker.ready; assert.equal(await worker.done, 0, worker.diagnostics());
  } finally { await worker?.stop(); rmSync(directory, { recursive: true, force: true }); }
});
