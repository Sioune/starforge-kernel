/**
 * 修复「关键帧提示词正文有规范四格、但 keyframe_panels_json 为空/不完整」的历史数据。
 *
 * 背景：人工在关键帧总图区直接改写提示词时，早期前端会提交空的面板数组，
 * 覆盖掉数据库里的四格结构，导致「AI 写视频提示词」与自动化流水线误判为缺提示词。
 * 本脚本按正文反解回填，默认只报告不写库，加 --apply 才真正更新。
 *
 * 用法：
 *   node scripts/repair-keyframe-panels.mjs            # 只看会改什么
 *   node scripts/repair-keyframe-panels.mjs --apply    # 真正写库
 *   KERNEL_DATA_DIR=... node scripts/repair-keyframe-panels.mjs --apply
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import process from "node:process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = process.env.KERNEL_DATA_DIR?.trim() || join(root, "data");
const dbPath = join(dataDir, "kernel.sqlite");
const apply = process.argv.includes("--apply");

if (!existsSync(dbPath)) {
  console.error(`找不到数据库：${dbPath}`);
  process.exit(1);
}

const { panelsFromKeyframePrompt } = await import(pathToFileURL(join(root, "src/shots/keyframe-panels.ts")).href);

function panelCount(json) {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.length : -1;
  } catch {
    return -1;
  }
}
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA busy_timeout=8000");
const rows = db.prepare(
  "SELECT id, code, title, keyframe_prompt, keyframe_panels_json FROM shots WHERE TRIM(keyframe_prompt) <> ''",
).all();

const repairable = [];
const skipped = [];
for (const row of rows) {
  if (panelCount(row.keyframe_panels_json) === 4) continue;
  const panels = panelsFromKeyframePrompt(row.keyframe_prompt);
  if (panels) repairable.push({ row, panels });
  else skipped.push(row);
}

console.log(`数据库：${dbPath}`);
console.log(`扫描带关键帧提示词的分镜：${rows.length}`);
console.log(`可回填四格结构：${repairable.length}`);
console.log(`正文不含规范四格、保持原样：${skipped.length}`);

for (const { row } of repairable.slice(0, 40)) {
  console.log(`  [修复] ${row.code} ${row.title} panels=${panelCount(row.keyframe_panels_json)} -> 4 (id=${row.id})`);
}
if (repairable.length > 40) console.log(`  ... 其余 ${repairable.length - 40} 条`);

if (!apply) {
  console.log("\n这是预览模式，没有写库。确认无误后加 --apply 执行。");
  db.close();
  process.exit(0);
}

const update = db.prepare("UPDATE shots SET keyframe_panels_json=?, updated_at=? WHERE id=?");
const now = new Date().toISOString();
let done = 0;
db.exec("BEGIN");
try {
  for (const { row, panels } of repairable) {
    update.run(JSON.stringify(panels), now, row.id);
    done += 1;
  }
  db.exec("COMMIT");
} catch (error) {
  db.exec("ROLLBACK");
  console.error("写库失败，已回滚：", error);
  db.close();
  process.exit(1);
}
db.close();
console.log(`\n已回填 ${done} 条。`);
