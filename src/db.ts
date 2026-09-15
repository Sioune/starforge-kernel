import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** 项目根目录 */
export const ROOT = resolve(here, "..");
/** 数据目录：SQLite、产物文件都放这里，便于整体备份/搬迁 */
export const DATA_DIR = process.env.KERNEL_DATA_DIR ?? join(ROOT, "data");
export const ASSET_DIR = join(DATA_DIR, "assets");

mkdirSync(ASSET_DIR, { recursive: true });

export const db = new DatabaseSync(join(DATA_DIR, "kernel.sqlite"));
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");
db.exec(readFileSync(join(here, "schema.sql"), "utf8"));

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

// 资产库三级分类：旧数据按种类迁移到稳妥的默认分类，后续可在详情页调整。
ensureColumn("asset_items", "category", "category TEXT NOT NULL DEFAULT ''");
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

// 首次启用三级分类时，结合全剧剧本出现集数与实际分镜引用频率，
// 为旧资产做一次保守归类。只运行一次，之后尊重用户在详情页的手工调整。
const assetCategoryMigration = db.prepare(
  "SELECT value_json FROM app_settings WHERE key = 'asset_category_v1'",
).get() as { value_json: string } | undefined;
const existingAssetItems = db.prepare("SELECT COUNT(*) AS count FROM asset_items").get() as { count: number };
if (!assetCategoryMigration && existingAssetItems.count > 0) {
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
  END`);
  db.prepare(
    "INSERT INTO app_settings (key, value_json, updated_at) VALUES ('asset_category_v1', ?, ?)",
  ).run(JSON.stringify({ completed: true, strategy: "script-and-reference-frequency" }), new Date().toISOString());
}

// 一部漫剧统一一个画面比例（视频与关键帧总图都用它），默认 3:4 竖屏：
// 发布到短视频平台时上下留出评论/点赞等功能区。
ensureColumn("dramas", "aspect_ratio", "aspect_ratio TEXT NOT NULL DEFAULT '3:4'");
// 视频提交前是否对参考图做局部井字预处理，默认关闭。
ensureColumn("dramas", "face_grid_enabled", "face_grid_enabled INTEGER NOT NULL DEFAULT 0");

// 分镜的两类 AI 提示词：关键帧总图 与 生视频，用途不同不能混用。
// 关键帧固定拆成 2×2 四格，结构化面板单独保存，便于刷新后复核和重新组装。
ensureColumn("shots", "keyframe_prompt", "keyframe_prompt TEXT NOT NULL DEFAULT ''");
ensureColumn("shots", "keyframe_panels_json", "keyframe_panels_json TEXT NOT NULL DEFAULT '[]'");
ensureColumn("shots", "video_prompt", "video_prompt TEXT NOT NULL DEFAULT ''");
ensureColumn("shots", "video_prompt_model", "video_prompt_model TEXT NOT NULL DEFAULT ''");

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

// 排队任务可人工置顶；只影响尚未开始的同类任务，运行中的任务不抢占。
ensureColumn("jobs", "priority", "priority INTEGER NOT NULL DEFAULT 0");
ensureColumn("jobs", "prioritized_at", "prioritized_at TEXT");
ensureColumn("assembly_renders", "priority", "priority INTEGER NOT NULL DEFAULT 0");
ensureColumn("assembly_renders", "prioritized_at", "prioritized_at TEXT");
ensureColumn("assembly_subtitle_tracks", "priority", "priority INTEGER NOT NULL DEFAULT 0");
ensureColumn("assembly_subtitle_tracks", "prioritized_at", "prioritized_at TEXT");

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
export function all<T>(sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...(params as never[])) as T[];
}

/** 查询单行 */
export function get<T>(sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...(params as never[])) as T | undefined;
}

/** 执行写入，返回 changes 信息 */
export function run(sql: string, ...params: unknown[]) {
  return db.prepare(sql).run(...(params as never[]));
}
