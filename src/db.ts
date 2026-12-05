import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import { measuredSql, memoHit } from "./performance/metrics.ts";
import { installInputRevision, installPendingAuditIndex } from "./performance/input-revision.ts";
import { installPromptHandoffIndex } from "./performance/prompt-handoff-index.ts";
import { installRecoveryRevision } from "./performance/recovery-recheck.ts";
import { installCostRevision } from "./performance/cost-revision.ts";
import { installAssetNavigationRevision } from "./performance/asset-navigation-revision.ts";
import { installClosedWaitRevision } from "./performance/closed-wait-revision.ts";
import { installEpisodeContentRevision } from "./performance/episode-content-revision.ts";
import { DEFAULT_BGM_VOLUME_DB } from "./shared/bgm-volume.ts";

const here = dirname(fileURLToPath(import.meta.url));

/** 项目根目录 */
export const ROOT = resolve(here, "..");
if (process.env.NODE_ENV === "production" && !process.env.KERNEL_DATA_DIR?.trim()) {
  throw new Error("生产模式必须显式设置 KERNEL_DATA_DIR，且该目录必须位于 release 目录之外");
}
/** 数据目录：SQLite、产物文件都放这里，便于整体备份/搬迁 */
export const DATA_DIR = process.env.KERNEL_DATA_DIR ?? join(ROOT, "data");
export const ASSET_DIR = join(DATA_DIR, "assets");
export const PROJECTS_DIR = join(DATA_DIR, "projects");

mkdirSync(ASSET_DIR, { recursive: true });
mkdirSync(PROJECTS_DIR, { recursive: true });

function checkedDramaId(dramaId: string): string {
  if (!/^dra_[A-Za-z0-9_-]+$/.test(dramaId)) throw new Error(`非法项目 ID：${dramaId}`);
  return dramaId;
}

/** 第二阶段起的新产物按项目物理隔离；历史 data/assets 仍保持可读。 */
export function projectDataDir(dramaId: string): string {
  return join(currentWorkspace().dataDir, "projects", checkedDramaId(dramaId));
}

export function projectAssetDir(dramaId: string): string {
  return join(projectDataDir(dramaId), "assets");
}

export function ensureProjectDirectories(dramaId: string) {
  const root = projectDataDir(dramaId);
  const paths = {
    root,
    assets: join(root, "assets"),
    uploads: join(root, "assets", "uploads"),
    generated: join(root, "assets", "generated"),
    assembly: join(root, "assets", "assembly"),
    subtitles: join(root, "assets", "subtitles"),
    temp: join(root, "temp"),
  };
  Object.values(paths).forEach((path) => mkdirSync(path, { recursive: true }));
  return paths;
}

const schemaSql = readFileSync(join(here, "schema.sql"), "utf8");

/**
 * 一个工作区 = 一套独立的 SQLite 与数据目录。
 * 请求级通过 runInWorkspace 切换；后台任务按工作区逐个执行。
 * 没有工作区上下文时回落到默认工作区（旧版单用户数据），保证既有行为不变。
 */
export type WorkspaceState = {
  key: string;
  dataDir: string;
  db: DatabaseSync;
  statements: Map<string, ReturnType<DatabaseSync["prepare"]>>;
};

const workspaceScope = new AsyncLocalStorage<WorkspaceState>();

function openWorkspaceConnection(dataDir: string, cloneSchemaFrom?: DatabaseSync): DatabaseSync {
  mkdirSync(join(dataDir, "projects"), { recursive: true });
  mkdirSync(join(dataDir, "assets"), { recursive: true });
  const connection = new DatabaseSync(join(dataDir, "kernel.sqlite"));
  // Startup has not accepted requests yet. A second process may still be committing
  // a checkpoint: allow a bounded wait before treating migration as failed.
  connection.exec("PRAGMA busy_timeout = 5000");
  connection.exec("PRAGMA journal_mode = WAL");
  connection.exec("PRAGMA foreign_keys = ON");
  connection.exec(schemaSql);
  // 新工作区必须与主库结构一致：schema.sql 只是基线，运行期迁移/性能索引/触发器
  // 都只写进了主库的 sqlite_master，所以按对象类型逐个补齐。
  if (cloneSchemaFrom) {
    const sourceObjects = cloneSchemaFrom
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ type: string; name: string; sql: string }>;
    const hasObject = (type: string, name: string) => Boolean(connection
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type=? AND name=? LIMIT 1").get(type, name));
    // 1) 缺的表整表补建
    for (const object of sourceObjects) {
      if (object.type !== "table" || hasObject("table", object.name)) continue;
      try { connection.exec(object.sql); } catch { /* 依赖顺序导致的失败在下一轮补齐 */ }
    }
    // 2) 已存在的表补列
    for (const object of sourceObjects) {
      if (object.type !== "table") continue;
      const columns = cloneSchemaFrom.prepare(`PRAGMA table_info("${object.name}")`).all() as
        Array<{ name: string; type: string; notnull: number; dflt_value: string | null }>;
      const existing = new Set((connection.prepare(`PRAGMA table_info("${object.name}")`).all() as Array<{ name: string }>)
        .map(column => column.name));
      for (const column of columns) {
        if (existing.has(column.name)) continue;
        const ddl = `"${column.name}" ${column.type || "TEXT"}${column.notnull ? " NOT NULL" : ""}${column.dflt_value !== null ? ` DEFAULT ${column.dflt_value}` : ""}`;
        try { connection.exec(`ALTER TABLE "${object.name}" ADD COLUMN ${ddl}`); } catch { /* 保留基线定义 */ }
      }
    }
    // 3) 索引/触发器/视图
    for (const type of ["index", "trigger", "view"]) {
      for (const object of sourceObjects) {
        if (object.type !== type || hasObject(type, object.name)) continue;
        try { connection.exec(object.sql); } catch { /* 已有对象 */ }
      }
    }
  }
  return connection;
}

const defaultWorkspace: WorkspaceState = { key: "", dataDir: DATA_DIR, db: openWorkspaceConnection(DATA_DIR), statements: new Map() };

export function currentWorkspace(): WorkspaceState {
  return workspaceScope.getStore() ?? defaultWorkspace;
}

export function runInWorkspace<T>(workspace: WorkspaceState, work: () => T): T {
  return workspaceScope.run(workspace, work);
}

/** 打开（或复用）一个用户工作区；同一个 key 只保留一个连接。 */
const workspaceCache = new Map<string, WorkspaceState>();
export function openWorkspace(key: string, dataDir: string): WorkspaceState {
  const cached = workspaceCache.get(key);
  if (cached) return cached;
  const state: WorkspaceState = { key, dataDir, db: openWorkspaceConnection(dataDir, defaultWorkspace.db), statements: new Map() };
  workspaceCache.set(key, state);
  return state;
}

/** 所有既有 db.prepare/db.exec 调用都自动落到当前请求的工作区。 */
export const db = new Proxy({} as DatabaseSync, {
  get(_target, property) {
    const connection = currentWorkspace().db;
    const value = (connection as unknown as Record<string | symbol, unknown>)[property];
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(connection) : value;
  },
});

/**
 * 二进制产物与任务的项目归属回填。
 *
 * 项目被删除时会保留已生成素材作为恢复资料：`assets.drama_id` 置空，而
 * `asset_items` 里仍留着指向已删除项目的旧 ID（这些行没有外键约束，也不会被级联
 * 清理）。回填若原样采纳这些 ID，`assets.drama_id` 的外键会报
 * FOREIGN KEY constraint failed，整台服务在启动阶段直接退出——所以只采纳目标项目
 * 仍然存在的归属，找不到项目的素材就保持“未挂载恢复资料”的原有状态。
 */
function backfillTableOwnership(options: { table: "assets" | "jobs"; sourceSql: string }): number {
  const temp = `pending_owner_${options.table}`;
  db.exec(`CREATE TEMP TABLE ${temp} AS ${options.sourceSql}`);
  const changed = Number(db.prepare(
    `UPDATE ${options.table} SET drama_id = (SELECT drama_id FROM ${temp} p WHERE p.id = ${options.table}.id)
      WHERE drama_id IS NULL
        AND EXISTS (SELECT 1 FROM ${temp} p JOIN dramas d ON d.id = p.drama_id WHERE p.id = ${options.table}.id)`,
  ).run().changes);
  db.exec(`DROP TABLE ${temp}`);
  return changed;
}

export function backfillProjectOwnership(): void {
  backfillTableOwnership({
    table: "assets",
    sourceSql: `SELECT a.id AS id, COALESCE(
        (SELECT drama_id FROM jobs WHERE jobs.id=a.job_id),
        (SELECT e.drama_id FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE s.id=a.shot_id),
        (SELECT drama_id FROM asset_items WHERE asset_items.id=a.asset_item_id),
        (SELECT e.drama_id FROM shot_references sr JOIN shots s ON s.id=sr.shot_id JOIN episodes e ON e.id=s.episode_id WHERE sr.asset_id=a.id LIMIT 1)
      ) AS drama_id
      FROM assets a WHERE a.drama_id IS NULL`,
  });
}

export function backfillJobsProjectOwnership(): void {
  backfillTableOwnership({
    table: "jobs",
    sourceSql: `SELECT j.id AS id, CASE j.target_type
        WHEN 'episode' THEN (SELECT drama_id FROM episodes WHERE id=j.target_id)
        WHEN 'shot' THEN (SELECT e.drama_id FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE s.id=j.target_id)
        WHEN 'asset-item' THEN (SELECT drama_id FROM asset_items WHERE id=j.target_id)
        ELSE j.drama_id END AS drama_id
      FROM jobs j WHERE j.drama_id IS NULL`,
  });
}

/**
 * 极简列迁移：本地优先项目，新增列直接补齐，不需要完整迁移框架。
 * 已存在的库会原地补列，不丢数据。
 */
function ensureColumn(table: string, column: string, ddl: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

// 密钥可以直接在界面里填；明文只落在本机 data/kernel.sqlite（已 gitignore），
// 接口永不回传原值，只回传"是否已设置"和掩码。
ensureColumn("provider_profiles", "secret_value", "secret_value TEXT");
ensureColumn("automation_run_observations", "observation_version", "observation_version INTEGER NOT NULL DEFAULT 1");
ensureColumn("automation_recovery_observations", "resolution_job_id", "resolution_job_id TEXT");
ensureColumn("media_work_runs", "child_processes_json", "child_processes_json TEXT NOT NULL DEFAULT '[]'");
for (const table of ["assembly_renders", "assembly_subtitle_tracks", "assembly_recaps"]) {
  ensureColumn(table, "business_owner_json", "business_owner_json TEXT");
  db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_business_owner ON ${table}
    (CASE WHEN json_valid(business_owner_json) THEN json_extract(business_owner_json,'$.pipelineId') END, status)
    WHERE business_owner_json IS NOT NULL`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_owned_pending ON ${table}(status)
    WHERE business_owner_json IS NOT NULL AND status IN ('queued','running','paused')`);
}

// 剧集导入用到的来源字段：保留原始剧本与梗概，便于后续拆分镜和回溯
ensureColumn("episodes", "synopsis", "synopsis TEXT NOT NULL DEFAULT ''");
ensureColumn("episodes", "source_script", "source_script TEXT NOT NULL DEFAULT ''");
ensureColumn("episodes", "season_no", "season_no INTEGER");
ensureColumn("episodes", "season_label", "season_label TEXT NOT NULL DEFAULT ''");
ensureColumn("episodes", "source_key", "source_key TEXT NOT NULL DEFAULT ''");

// 参考图需要公网 URL 时，上传一次后把地址缓存下来，避免重复上传
ensureColumn("assets", "public_url", "public_url TEXT NOT NULL DEFAULT ''");
ensureColumn("assets", "public_url_expires_at", "public_url_expires_at TEXT");

// EP 拆镜产出的结构化结果（分段节拍、首末帧、摄影、台词）
ensureColumn("shots", "spec_json", "spec_json TEXT NOT NULL DEFAULT ''");

// 原集标注时长，用于 AI 重拆分镜时确定目标总时长
ensureColumn("episodes", "duration_ms", "duration_ms INTEGER NOT NULL DEFAULT 0");

// 标记"这张图是某个资产条目的候选产出"（与 shot_id 互斥）
ensureColumn("assets", "asset_item_id", "asset_item_id TEXT");
db.exec("CREATE INDEX IF NOT EXISTS idx_assets_item_history ON assets(asset_item_id, created_at DESC)");
db.exec("CREATE INDEX IF NOT EXISTS idx_assets_path_history ON assets(path, created_at DESC)");

// 资产库三级分类：旧数据按种类迁移到稳妥的默认分类，后续可在详情页调整。
ensureColumn("asset_items", "category", "category TEXT NOT NULL DEFAULT ''");
// Capture only legacy rows without an explicit category before filling defaults.
// A modern fresh database must finish this migration even while still empty;
// otherwise its first restart would reclassify newly authored/manual categories.
db.exec("CREATE TEMP TABLE pending_asset_categories AS SELECT id FROM asset_items WHERE category = ''");
db.exec(`UPDATE asset_items
  SET category = CASE kind
    WHEN 'character' THEN 'character-supporting'
    WHEN 'location' THEN 'location-recurring'
    WHEN 'prop' THEN 'prop-recurring'
    WHEN 'visual-system' THEN 'visual-system'
    ELSE ''
  END
  WHERE category = ''`);
db.exec("CREATE INDEX IF NOT EXISTS idx_asset_items_category ON asset_items (drama_id, kind, category, status)");
db.exec("CREATE INDEX IF NOT EXISTS idx_asset_items_entity_key ON asset_items (drama_id, kind, COALESCE(NULLIF(entity_code,''),entity_name))");

// 首次启用三级分类时，结合全剧剧本出现集数与实际分镜引用频率，
// 为旧资产做一次保守归类。只运行一次，之后尊重用户在详情页的手工调整。
const assetCategoryMigration = db.prepare(
  "SELECT value_json FROM app_settings WHERE key = 'asset_category_v1'",
).get() as { value_json: string } | undefined;
if (!assetCategoryMigration) {
  db.exec(`UPDATE asset_items SET category = CASE kind
    WHEN 'character' THEN CASE
      WHEN (SELECT COUNT(DISTINCT e.id) FROM episodes e
            WHERE instr(e.source_script, asset_items.entity_name) > 0
               OR instr(e.synopsis, asset_items.entity_name) > 0) >= 25
        THEN 'character-main'
      WHEN (SELECT COUNT(DISTINCT e.id) FROM episodes e
            WHERE instr(e.source_script, asset_items.entity_name) > 0
               OR instr(e.synopsis, asset_items.entity_name) > 0) <= 2
        THEN 'character-one-off'
      ELSE 'character-supporting'
    END
    WHEN 'location' THEN CASE
      WHEN (SELECT COUNT(DISTINCT e.id) FROM episodes e
            WHERE instr(e.source_script, asset_items.entity_name) > 0
               OR instr(e.synopsis, asset_items.entity_name) > 0) >= 5
        THEN 'location-core'
      WHEN (SELECT COUNT(DISTINCT e.id) FROM episodes e
            WHERE instr(e.source_script, asset_items.entity_name) > 0
               OR instr(e.synopsis, asset_items.entity_name) > 0) >= 2
        OR (SELECT COUNT(DISTINCT sar.shot_id) FROM shot_asset_refs sar
            WHERE sar.item_id = asset_items.id) >= 2
        THEN 'location-recurring'
      ELSE 'location-one-off'
    END
    WHEN 'prop' THEN CASE
      WHEN (SELECT COUNT(DISTINCT e.id) FROM episodes e
            WHERE instr(e.source_script, asset_items.entity_name) > 0
               OR instr(e.synopsis, asset_items.entity_name) > 0) >= 3
        OR (SELECT COUNT(DISTINCT s.episode_id) FROM shot_asset_refs sar
            JOIN shots s ON s.id = sar.shot_id WHERE sar.item_id = asset_items.id) >= 3
        THEN 'prop-key'
      WHEN (SELECT COUNT(DISTINCT e.id) FROM episodes e
            WHERE instr(e.source_script, asset_items.entity_name) > 0
               OR instr(e.synopsis, asset_items.entity_name) > 0) >= 2
        OR (SELECT COUNT(DISTINCT sar.shot_id) FROM shot_asset_refs sar
            WHERE sar.item_id = asset_items.id) >= 2
        THEN 'prop-recurring'
      ELSE 'prop-one-off'
    END
    WHEN 'visual-system' THEN 'visual-system'
    ELSE category
  END WHERE id IN (SELECT id FROM pending_asset_categories)`);
  db.prepare(
    "INSERT INTO app_settings (key, value_json, updated_at) VALUES ('asset_category_v1', ?, ?)",
  ).run(JSON.stringify({ completed: true, strategy: "script-and-reference-frequency" }), new Date().toISOString());
}
db.exec("DROP TABLE pending_asset_categories");

// 一部漫剧统一一个画面比例（视频与关键帧总图都用它），默认 3:4 竖屏：
// 发布到短视频平台时上下留出评论/点赞等功能区。
ensureColumn("dramas", "aspect_ratio", "aspect_ratio TEXT NOT NULL DEFAULT '3:4'");
// 视频提交前是否对参考图做局部井字预处理，默认关闭。
ensureColumn("dramas", "face_grid_enabled", "face_grid_enabled INTEGER NOT NULL DEFAULT 0");
// 各项目自己的默认 AI 路由；Provider 定义和密钥仍是本机公共能力。
ensureColumn("dramas", "engine_preferences_json", "engine_preferences_json TEXT NOT NULL DEFAULT '{}'");
// 项目生产契约是拆镜、生成、总装共同读取的版本化真值。
ensureColumn("dramas", "production_contract_json", "production_contract_json TEXT NOT NULL DEFAULT '{}'");
ensureColumn("dramas", "production_contract_version", "production_contract_version INTEGER NOT NULL DEFAULT 1");
ensureColumn("dramas", "production_contract_hash", "production_contract_hash TEXT NOT NULL DEFAULT ''");
ensureColumn("dramas", "template_source_drama_id", "template_source_drama_id TEXT");
// 包装模板独立于供应商偏好和剧情契约，全剧持久化。
ensureColumn("dramas", "recap_template_id", "recap_template_id TEXT NOT NULL DEFAULT 'original'");

// 二进制产物显式记录项目所有权。旧文件不搬迁，仅补元数据，继续兼容原路径。
ensureColumn("assets", "drama_id", "drama_id TEXT REFERENCES dramas(id) ON DELETE CASCADE");
backfillProjectOwnership();
db.exec("CREATE INDEX IF NOT EXISTS idx_assets_drama_kind ON assets (drama_id, kind, created_at)");
db.exec(`CREATE TRIGGER IF NOT EXISTS trg_shot_references_project_insert
  BEFORE INSERT ON shot_references
  WHEN NEW.asset_id IS NOT NULL AND (
    SELECT drama_id FROM assets WHERE id=NEW.asset_id
  ) IS NOT (
    SELECT e.drama_id FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE s.id=NEW.shot_id
  )
  BEGIN SELECT RAISE(ABORT, 'CROSS_PROJECT_REFERENCE'); END`);
db.exec(`CREATE TRIGGER IF NOT EXISTS trg_shot_references_project_update
  BEFORE UPDATE OF shot_id,asset_id ON shot_references
  WHEN NEW.asset_id IS NOT NULL AND (
    SELECT drama_id FROM assets WHERE id=NEW.asset_id
  ) IS NOT (
    SELECT e.drama_id FROM shots s JOIN episodes e ON e.id=s.episode_id WHERE s.id=NEW.shot_id
  )
  BEGIN SELECT RAISE(ABORT, 'CROSS_PROJECT_REFERENCE'); END`);

// Job 固化所属项目，任务中心、成本和调度不再依赖 target_type 逐层猜测。
ensureColumn("jobs", "drama_id", "drama_id TEXT REFERENCES dramas(id) ON DELETE CASCADE");
backfillJobsProjectOwnership();
db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_drama_status ON jobs (drama_id, status, priority, created_at)");
db.exec("CREATE INDEX IF NOT EXISTS idx_jobs_target_pending ON jobs(target_type,target_id) WHERE status IN ('queued','running')");

// Read-side pilot: preserve completion-time semantics and fetch narrow rows before labels.
// Only additive indexes; original task bodies, submit markers and idempotency records are untouched.
db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_recent ON jobs (created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_jobs_drama_recent ON jobs (drama_id, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_jobs_target_recent ON jobs (target_id, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_jobs_completed_recent ON jobs (COALESCE(finished_at, created_at) DESC, id DESC)
    WHERE status IN ('succeeded','failed','cancelled');
  CREATE INDEX IF NOT EXISTS idx_jobs_drama_completed_recent ON jobs (drama_id, COALESCE(finished_at, created_at) DESC, id DESC)
    WHERE status IN ('succeeded','failed','cancelled');`);
installPromptHandoffIndex(db);

// 很早期的任务可能指向后来被“重拆分镜”替换掉的旧 target，无法再通过 JOIN 反查。
// 若升级时库里明确只有一部漫剧，这些历史记录仍属于该项目；只补所有权，不改任务结果。
const jobScopeMigration = db.prepare(
  "SELECT value_json FROM app_settings WHERE key='job_project_scope_v1'",
).get() as { value_json: string } | undefined;
if (!jobScopeMigration) {
  const dramas = db.prepare("SELECT id FROM dramas ORDER BY created_at ASC").all() as { id: string }[];
  let adopted = 0;
  if (dramas.length === 1) {
    adopted = Number(db.prepare("UPDATE jobs SET drama_id=? WHERE drama_id IS NULL").run(dramas[0]!.id).changes);
  }
  db.prepare("INSERT INTO app_settings (key,value_json,updated_at) VALUES ('job_project_scope_v1',?,?)")
    .run(JSON.stringify({ adopted, dramaCount: dramas.length }), new Date().toISOString());
}

// 旧版本把视觉母系统设为 NULL 并自动注入所有漫剧。首次迁移时若只有一部剧，
// 直接把这些条目归属到现有项目；保留 ID、审批和候选产物，不复制也不重建。
const projectScopeMigration = db.prepare(
  "SELECT value_json FROM app_settings WHERE key='project_scope_v1'",
).get() as { value_json: string } | undefined;
if (!projectScopeMigration) {
  const dramas = db.prepare("SELECT id FROM dramas ORDER BY created_at ASC").all() as { id: string }[];
  let adopted = 0;
  if (dramas.length === 1) {
    adopted = Number(db.prepare("UPDATE asset_items SET drama_id=? WHERE drama_id IS NULL").run(dramas[0]!.id).changes);
  }
  db.prepare("INSERT INTO app_settings (key,value_json,updated_at) VALUES ('project_scope_v1',?,?)")
    .run(JSON.stringify({ adopted, dramaCount: dramas.length }), new Date().toISOString());
}
db.exec("DROP INDEX IF EXISTS idx_asset_items_uid");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_items_drama_uid ON asset_items (drama_id, uid) WHERE drama_id IS NOT NULL AND uid <> ''");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_items_shared_uid ON asset_items (uid) WHERE drama_id IS NULL AND uid <> ''");

// 分镜的两类 AI 提示词：关键帧总图 与 生视频，用途不同不能混用。
// 关键帧固定拆成 2×2 四格，结构化面板单独保存，便于刷新后复核和重新组装。
ensureColumn("shots", "keyframe_prompt", "keyframe_prompt TEXT NOT NULL DEFAULT ''");
ensureColumn("shots", "keyframe_panels_json", "keyframe_panels_json TEXT NOT NULL DEFAULT '[]'");
ensureColumn("shots", "video_prompt", "video_prompt TEXT NOT NULL DEFAULT ''");
ensureColumn("shots", "video_prompt_model", "video_prompt_model TEXT NOT NULL DEFAULT ''");
// 人物认知字段只保存结构化元数据；旧分镜默认空数组，因此不会改变既有生产行为。
ensureColumn("shots", "focus_characters_json", "focus_characters_json TEXT NOT NULL DEFAULT '[]'");
ensureColumn("shots", "cognition_tasks_json", "cognition_tasks_json TEXT NOT NULL DEFAULT '[]'");

// 流水线重置以 run_id 隔离新旧执行回合。旧库用流水线自身 id 作为首个运行代次，
// 这样升级后正在等待的任务仍能安全完成，而后续重置会换成新的 run_id。
ensureColumn("episode_pipelines", "run_id", "run_id TEXT NOT NULL DEFAULT ''");
db.prepare("UPDATE episode_pipelines SET run_id=id WHERE run_id='' OR run_id IS NULL").run();

function cleanManagedVideoPrompt(prompt: string): string {
  let current = prompt;
  const manifest = /\n?【(?:实际参考附件映射|参考图上传顺序与作用)[^】]*】[\s\S]*?(?=\n【(?:必须优先规避|实际参考附件映射|参考图上传顺序与作用)|$)/gu;
  let next = current.replace(manifest, "");
  while (next !== current) {
    current = next;
    next = current.replace(manifest, "");
  }
  const avoidMarker = "【必须优先规避（历史驳回，逐条检查，违反即不合格）】";
  const avoidIndex = current.indexOf(avoidMarker);
  return (avoidIndex >= 0 ? current.slice(0, avoidIndex) : current).trim();
}

const videoPromptCleanup = db.prepare(
  "SELECT value_json FROM app_settings WHERE key = 'video_prompt_cleanup_v1'",
).get() as { value_json: string } | undefined;
if (!videoPromptCleanup) {
  const rows = db.prepare("SELECT id, video_prompt FROM shots WHERE video_prompt <> ''").all() as {
    id: string;
    video_prompt: string;
  }[];
  const update = db.prepare("UPDATE shots SET video_prompt = ?, updated_at = ? WHERE id = ?");
  let cleaned = 0;
  for (const row of rows) {
    const nextPrompt = cleanManagedVideoPrompt(row.video_prompt);
    if (nextPrompt !== row.video_prompt) {
      update.run(nextPrompt, new Date().toISOString(), row.id);
      cleaned += 1;
    }
  }
  db.prepare(
    "INSERT INTO app_settings (key, value_json, updated_at) VALUES ('video_prompt_cleanup_v1', ?, ?)",
  ).run(JSON.stringify({ cleaned }), new Date().toISOString());
  if (cleaned > 0) console.log(`[内核] 已清理 ${cleaned} 条视频提示词中的旧参考图清单`);
}

// 总装版本历史最初只保存 EDL；补齐状态与 QC 后，撤销才能完整回到“已出片”等原状态。
ensureColumn("assembly_edl_history", "status", "status TEXT NOT NULL DEFAULT 'draft'");
ensureColumn("assembly_edl_history", "qc_json", "qc_json TEXT NOT NULL DEFAULT '{}'");
// 新渲染记录绑定精确 EDL 指纹；旧记录在续跑扫描中用完成时间兼容判断。
ensureColumn("assembly_renders", "source_edl_hash", "source_edl_hash TEXT NOT NULL DEFAULT ''");
ensureColumn("assembly_renders", "source_input_version", "source_input_version TEXT NOT NULL DEFAULT ''");
ensureColumn("assembly_subtitle_tracks", "source_input_version", "source_input_version TEXT NOT NULL DEFAULT ''");

// 排队任务可人工置顶；只影响尚未开始的同类任务，运行中的任务不抢占。
ensureColumn("jobs", "priority", "priority INTEGER NOT NULL DEFAULT 0");
ensureColumn("jobs", "prioritized_at", "prioritized_at TEXT");
ensureColumn("assembly_renders", "priority", "priority INTEGER NOT NULL DEFAULT 0");
ensureColumn("assembly_renders", "prioritized_at", "prioritized_at TEXT");
ensureColumn("assembly_subtitle_tracks", "priority", "priority INTEGER NOT NULL DEFAULT 0");
ensureColumn("assemblies", "include_recap", "include_recap INTEGER NOT NULL DEFAULT 0");
// Preserve historical one-pass exports; new assemblies choose from actual video provenance.
ensureColumn("assemblies", "delivery_mode", "delivery_mode TEXT NOT NULL DEFAULT 'direct'");
ensureColumn("assemblies", "upscale_json", "upscale_json TEXT NOT NULL DEFAULT '{}'");
ensureColumn("assemblies", "include_preview", "include_preview INTEGER NOT NULL DEFAULT 0");
ensureColumn("assemblies", "include_bgm", "include_bgm INTEGER NOT NULL DEFAULT 0");
ensureColumn("assemblies", "bgm_volume_db", `bgm_volume_db REAL NOT NULL DEFAULT ${DEFAULT_BGM_VOLUME_DB}`);
ensureColumn("assemblies", "bgm_ducking", "bgm_ducking INTEGER NOT NULL DEFAULT 1");
ensureColumn("assemblies", "bgm_mode", "bgm_mode TEXT NOT NULL DEFAULT 'default'");
ensureColumn("assemblies", "bgm_custom_path", "bgm_custom_path TEXT");
ensureColumn("assemblies", "bgm_custom_name", "bgm_custom_name TEXT");
ensureColumn("assembly_recaps", "source_manifest_json", "source_manifest_json TEXT NOT NULL DEFAULT '{}'");
ensureColumn("assembly_recaps", "duration_ms", "duration_ms INTEGER");
ensureColumn("assembly_subtitle_tracks", "prioritized_at", "prioritized_at TEXT");

// 发行平台必须明确记录实际上传的是无字幕母版还是内嵌字幕版。
// 当前首个平台快手强制 subtitle-burned；旧任务升级后由发行模块做安全校验/修复。
ensureColumn("distribution_tasks", "subtitle_track_id", "subtitle_track_id TEXT REFERENCES assembly_subtitle_tracks(id) ON DELETE RESTRICT");
ensureColumn("distribution_tasks", "media_kind", "media_kind TEXT NOT NULL DEFAULT 'subtitle-burned'");
ensureColumn("distribution_tasks", "priority", "priority INTEGER NOT NULL DEFAULT 0");
ensureColumn("distribution_tasks", "prioritized_at", "prioritized_at TEXT");
ensureColumn("distribution_tasks", "cover_landscape_path", "cover_landscape_path TEXT");
ensureColumn("distribution_tasks", "platform_options_json", "platform_options_json TEXT NOT NULL DEFAULT '{}'");

// 调度、恢复与回执这几张表曾经是「用到时才创建」，现在随 schema.sql 在启动时建好。
// 旧版本建过的库可能缺后来补的列，启动时补齐；全新库直接就是最终结构。
for (const [column, ddl] of [
  ["tool_started", "INTEGER NOT NULL DEFAULT 0"], ["turn_status", "TEXT"], ["terminal_error", "TEXT"],
  ["runtime_key", "TEXT"], ["requested_model", "TEXT"], ["probe_at", "INTEGER"], ["execution_error", "TEXT"],
  ["last_stream_error", "TEXT"], ["reconnect_count", "INTEGER NOT NULL DEFAULT 0"],
] as const) ensureColumn("codex_image_receipts", column, `${column} ${ddl}`);
for (const [column, ddl] of [
  ["account_key", "TEXT"], ["process_token", "TEXT"], ["retry_authorized_at", "INTEGER"],
  ["superseded_by", "TEXT"], ["recovery_next_at", "INTEGER"],
] as const) ensureColumn("durable_text_invocations", column, `${column} ${ddl}`);
ensureColumn("provider_account_leases", "process_token", "process_token TEXT");
ensureColumn("provider_process_owners", "os_birth", "os_birth TEXT");

installInputRevision(db);
installRecoveryRevision(db);
installPendingAuditIndex(db);
installCostRevision(db);
installAssetNavigationRevision(db);
installClosedWaitRevision(db);
installEpisodeContentRevision(db);
// Do not retain the startup timeout on the synchronous request-path connection.
// Absorb brief cross-process commits, but surface persistent locks to callers.
db.exec("PRAGMA busy_timeout = 100");

export function nowIso(): string {
  return new Date().toISOString();
}

/** 短且可读的 id，例如 dra_x7Kd92mQ */
export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("base64url")}`;
}

export function toJson(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function fromJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** 查询多行 */
const readScope = new AsyncLocalStorage<Map<string, { version: string; value: unknown }>>();
/** A fresh read unit. SQL writes (including other connections) invalidate its entries. */
export function withRequestReads<T>(work: () => T): T {
  return readScope.run(new Map(), work);
}
/** Join the current read unit, or give a synchronous background check its own unit. */
export function withReadContext<T>(work: () => T): T {
  return readScope.getStore() ? work() : withRequestReads(work);
}
export function requestMemo<T>(key: string, work: () => T): T {
  const scope = readScope.getStore();
  if (!scope) return work();
  const version = databaseVersion();
  const hit = scope.get(`context:${key}`);
  if (hit?.version === version) { memoHit(); return structuredClone(hit.value) as T; }
  const value = work();
  scope.set(`context:${key}`, { version: databaseVersion(), value: structuredClone(value) });
  return value;
}
function statement(sql: string) {
  const workspace = currentWorkspace();
  let value = workspace.statements.get(sql);
  if (!value) {
    value = workspace.db.prepare(sql);
    if (workspace.statements.size >= 512) workspace.statements.delete(workspace.statements.keys().next().value!);
    workspace.statements.set(sql, value);
  }
  return value;
}
export function databaseVersion(): string {
  const version = statement("PRAGMA data_version").get() as { data_version: number };
  const changes = statement("SELECT total_changes() AS n").get() as { n: number };
  return `${version.data_version}:${changes.n}`;
}
/** SQLite result cells are immutable scalars or byte arrays, never nested parsed
 * JSON. Copy row containers and blobs; share immutable strings instead of
 * repeatedly serializing long prompt/spec cells on every intra-request hit.
 * requestMemo still deep-clones arbitrary business objects separately. */
function cloneSqlResult<T>(value: T): T {
  if (Array.isArray(value)) return value.map(row => cloneSqlResult(row)) as T;
  if (!value || typeof value !== "object") return value;
  const copy: Record<string, unknown> = {};
  for (const [column, cell] of Object.entries(value)) copy[column] = ArrayBuffer.isView(cell) ? structuredClone(cell) : cell;
  return copy as T;
}
function read<T>(mode: "all" | "get", sql: string, params: unknown[]): T {
  const scope = readScope.getStore();
  const key = `${mode}:${sql}:${JSON.stringify(params)}`;
  const hit = scope?.get(key);
  // Direct db.prepare(...).run() users also invalidate an intra-request hit.
  const version = scope ? databaseVersion() : "";
  if (hit?.version === version) { memoHit(); return cloneSqlResult(hit.value) as T; }
  const value = measuredSql(() => statement(sql)[mode](...(params as never[])), sql) as T;
  scope?.set(key, { version, value: cloneSqlResult(value) });
  return value;
}
export function all<T>(sql: string, ...params: unknown[]): T[] {
  return read<T[]>("all", sql, params);
}

/** 查询单行 */
export function get<T>(sql: string, ...params: unknown[]): T | undefined {
  return read<T | undefined>("get", sql, params);
}

/** 执行写入，返回 changes 信息 */
export function run(sql: string, ...params: unknown[]) {
  readScope.getStore()?.clear();
  return measuredSql(() => currentWorkspace().db.prepare(sql).run(...(params as never[])), sql);
}
