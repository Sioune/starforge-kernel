// 读取 SQLite 数据库：完整性、各表行数、库里保存的文件路径是否都落在容器内的数据目录下。
// 由 deploy/import-data-in-container.sh 在应用镜像里执行：
//   node /deploy/inspect-data.mjs <kernel.sqlite 路径> <数据目录>
// 退出码：0＝可用；2＝完整性检查不过；3＝有文件路径不在数据目录下（确认无碍后带 ALLOW_PATH_MISMATCH=1 重跑）。
import { DatabaseSync } from "node:sqlite";
import { dirname, resolve } from "node:path";
import process from "node:process";

const [dbArg = "", dataDirArg = ""] = process.argv.slice(2);
if (!dbArg) {
  console.error("用法：node inspect-data.mjs <kernel.sqlite> [数据目录]");
  process.exit(64);
}
const dbPath = resolve(dbArg);
const dataDir = resolve(dataDirArg || dirname(dbPath));
const allowPathMismatch = process.env.ALLOW_PATH_MISMATCH === "1";

// 媒体文件、成片、浏览器工作目录这类值在库里存的是绝对路径。只认这些常见的文件系统根；
// 以 / 开头的其它值（接口地址、正则等）不算文件路径，不参与判定。
const FILESYSTEM_ROOTS = new Set([
  "home", "root", "tmp", "mnt", "media", "data", "opt", "srv", "var", "usr", "etc", "www", "app", "workspace", "Users", "Volumes",
]);
// 嵌在文本中间的路径只找两类：Linux 家目录下的（数据目录之外的文件在容器里同样不存在）和 Windows 盘符路径（本机开发数据的旧路径）
const EMBEDDED_PATTERNS = [
  ["/home/", /\/home\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/g],
  [":\\", /(?<![A-Za-z])[A-Za-z]:[\\/]+[^\\/"'<>|:,]+(?:[\\/]+[^\\/"'<>|:,]+){0,2}/g],
];

const quote = (name) => `"${String(name).replaceAll('"', '""')}"`;

/** 文件路径值 → 前缀：POSIX 取前三段（如 /home/runner/starforge-data），Windows 取盘符加前三段；不是文件路径返回空串 */
function filesystemPrefix(value) {
  if (value.startsWith("/")) {
    const parts = value.split("/");
    if (!FILESYSTEM_ROOTS.has(parts[1])) return "";
    return parts.length > 3 ? `/${parts[1]}/${parts[2]}/${parts[3]}` : value;
  }
  const windows = /^([A-Za-z]:[\\/](?:[^\\/]+[\\/]?){1,3})/.exec(value);
  return windows ? windows[1].replaceAll("/", "\\").replace(/\\+$/, "") : "";
}

/** 取出文本中间的文件路径前缀（任务载荷、错误信息这类）：$1=值 $2=匹配模式 */
function* embeddedPrefixes(value, pattern) {
  for (const match of value.matchAll(pattern)) {
    // JSON 里的 Windows 路径是双反斜杠，统一成单反斜杠再计数
    yield match[0].replace(/\\{2,}/g, "\\");
  }
}

// SQLite 打开文件时不读内容，文件是不是真数据库要到第一条语句才报错，所以两步放在一起试
let db;
let integrity;
try {
  db = new DatabaseSync(dbPath);
  integrity = db.prepare("PRAGMA integrity_check").get()?.integrity_check;
} catch (error) {
  console.error(`   ✗ 打不开数据库（不是有效的 SQLite 文件，或路径不对）：${error.message}`);
  process.exit(2);
}
console.log(`   完整性：${String(integrity)}`);

const tables = db.prepare(
  "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
).all().map((row) => row.name);
let totalRows = 0;
const counts = [];
const prefixes = new Map();
const embedded = new Map();
let otherLeadingSlash = 0;
for (const table of tables) {
  const count = Number(db.prepare(`SELECT count(*) AS count FROM ${quote(table)}`).get().count);
  totalRows += count;
  if (count > 0) counts.push(`${table}: ${count}`);
  for (const column of db.prepare(`PRAGMA table_info(${quote(table)})`).all()) {
    const name = quote(column.name);
    const startScan = db.prepare(
      `SELECT ${name} AS value FROM ${quote(table)}
       WHERE typeof(${name})='text' AND (substr(${name},1,1)='/' OR substr(${name},2,2)=':\\')`,
    );
    for (const { value } of startScan.iterate()) {
      const prefix = filesystemPrefix(value);
      if (!prefix) {
        if (value.startsWith("/")) otherLeadingSlash += 1;
        continue;
      }
      if (value.startsWith(`${dataDir}/`)) continue;
      prefixes.set(prefix, (prefixes.get(prefix) ?? 0) + 1);
    }
    const embeddedScan = db.prepare(
      `SELECT ${name} AS value FROM ${quote(table)} WHERE typeof(${name})='text' AND instr(${name}, ?) > 0`,
    );
    for (const [needle, pattern] of EMBEDDED_PATTERNS) {
      for (const { value } of embeddedScan.iterate(needle)) {
        for (const prefix of embeddedPrefixes(value, pattern)) {
          // 数据目录自己的不算；以数据目录开头的值上面已经判定过
          if (prefix.startsWith(dataDir)) continue;
          embedded.set(prefix, (embedded.get(prefix) ?? 0) + 1);
        }
      }
    }
  }
}
db.close();

console.log(`   各表行数（${counts.length} 张非空表，共 ${totalRows} 行）：`);
for (const line of counts) console.log(`     ${line}`);

const line = (label, value) => console.log(`     ${label}：${value} 处`);
if (prefixes.size > 0) {
  console.log("   不在数据目录下的文件路径：");
  for (const [prefix, hits] of [...prefixes].sort((a, b) => b[1] - a[1])) line(prefix, hits);
} else {
  console.log(`   文件路径：都以数据目录 ${dataDir} 开头 ✓`);
}
if (embedded.size > 0) {
  console.log("   嵌在文本中间的其它路径（任务载荷等，仅供核对，不参与判定）：");
  for (const [prefix, hits] of [...embedded].sort((a, b) => b[1] - a[1])) line(prefix, hits);
}
if (otherLeadingSlash > 0) console.log(`   （另有 ${otherLeadingSlash} 处以 / 开头但不像文件路径的值，未计入）`);

if (integrity !== "ok") {
  console.error(`   ✗ 完整性检查不过：${String(integrity)}`);
  process.exit(2);
}
if (prefixes.size > 0 && !allowPathMismatch) {
  console.error(`   ✗ 上面这些路径在容器里不存在（容器内数据目录是 ${dataDir}），对应媒体会读不到。`);
  console.error("     确认不影响使用后可带 ALLOW_PATH_MISMATCH=1 重跑；否则先用 npm run data:relocate 改写路径再打包");
  process.exit(3);
}
if (prefixes.size > 0) console.log("   ⚠ 已按 ALLOW_PATH_MISMATCH=1 放行上面的路径");
console.log("   ✓ 数据库可用");
