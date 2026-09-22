#!/usr/bin/env node
/**
 * 按项目生产契约清理历史提示词里冲突的风格词（例如真人实拍剧集里的「国漫3D渲染」）。
 *
 * 用法：
 *   node scripts/repair-prompt-style.mjs                # 干跑，只报告将要修改的内容
 *   node scripts/repair-prompt-style.mjs --apply        # 真正写库（事务）
 *   KERNEL_DATA_DIR=... node scripts/repair-prompt-style.mjs --apply
 */
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { contractRequiresRealisticFootage, sanitizeStyleAgainstContract } from "../src/shots/style-guard.ts";

const apply = process.argv.includes("--apply");
const dataDir = process.env.KERNEL_DATA_DIR ?? join(process.cwd(), "data");
const db = new DatabaseSync(join(dataDir, "kernel.sqlite"));

const dramas = db.prepare("SELECT id,title,production_contract_json FROM dramas").all();
const realistic = new Map();
for (const drama of dramas) {
  let contract = {};
  try { contract = JSON.parse(drama.production_contract_json || "{}"); } catch { contract = {}; }
  const visualLanguage = String(contract.visualLanguage ?? "");
  if (contractRequiresRealisticFootage(visualLanguage)) realistic.set(drama.id, { title: drama.title, visualLanguage });
}
console.log(`需要清理的剧集（契约要求真人实拍）: ${realistic.size} / ${dramas.length}`);
for (const [id, info] of realistic) console.log(`  - ${id} ${info.title}`);

const targets = [
  {
    table: "shots",
    columns: ["prompt", "keyframe_prompt", "video_prompt"],
    selectSql: "SELECT s.id, s.prompt, s.keyframe_prompt, s.video_prompt FROM shots s JOIN episodes e ON e.id = s.episode_id WHERE e.drama_id = ?",
  },
  {
    table: "asset_items",
    columns: ["prompt", "negative_prompt"],
    selectSql: "SELECT id, prompt, negative_prompt FROM asset_items WHERE drama_id = ?",
  },
];

let totalChanged = 0;
const pending = [];
for (const [dramaId, info] of realistic) {
  for (const target of targets) {
    const rows = db.prepare(target.selectSql).all(dramaId);
    for (const row of rows) {
      const patch = {};
      for (const column of target.columns) {
        const original = String(row[column] ?? "");
        if (!original) continue;
        const cleaned = sanitizeStyleAgainstContract(
          original,
          { visualLanguage: info.visualLanguage },
          // 负向提示词不追加正向风格约束，清完为止。
          { appendHardConstraint: column !== "negative_prompt", mode: column === "negative_prompt" ? "negative" : "positive" },
        );
        if (cleaned.prompt !== original && cleaned.removed.length > 0) {
          patch[column] = cleaned.prompt;
          totalChanged += 1;
          if (pending.length < 6) {
            pending.push({ table: target.table, id: row.id, column, removed: cleaned.removed });
          }
        }
      }
      if (Object.keys(patch).length > 0) pending.push({ record: { table: target.table, id: row.id, dramaId }, patch, dryRunOnly: true });
    }
  }
}

const recordUpdates = pending.filter((item) => item.record);
console.log(`\n将修复的记录字段数: ${totalChanged}（涉及 ${recordUpdates.length} 条记录）`);
console.log("示例（被清掉的冲突分句）:");
for (const item of pending.filter((entry) => entry.table)) {
  console.log(`  ${item.table}/${item.id}/${item.column}: ${item.removed.join(" | ").slice(0, 120)}`);
}

if (!apply) {
  console.log("\n干跑结束。确认无误后加 --apply 写库。");
  process.exit(0);
}

db.exec("BEGIN IMMEDIATE");
try {
  let updated = 0;
  for (const item of recordUpdates) {
    const columns = Object.keys(item.patch);
    const assignments = columns.map((column) => `${column} = ?`).join(", ");
    const values = columns.map((column) => item.patch[column]);
    db.prepare(`UPDATE ${item.record.table} SET ${assignments} WHERE id = ?`).run(...values, item.record.id);
    updated += 1;
  }
  db.exec("COMMIT");
  console.log(`\n已修复 ${updated} 条记录。`);
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
}