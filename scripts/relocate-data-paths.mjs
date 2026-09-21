import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";

function args(argv) {
  const result = { apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === "--apply") result.apply = true;
    else if (item.startsWith("--")) result[item.slice(2)] = argv[++index];
  }
  return result;
}

function quoteIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

const options = args(process.argv.slice(2));
if (!options.db || !options.from || !options.to) {
  throw new Error("Usage: npm run data:relocate -- --db <sqlite> --from <old-root> --to <new-root> [--json-root <dir> --backup-dir <dir>] [--apply]");
}

const dbPath = resolve(options.db);
if (!existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);
const jsonRoot = options["json-root"] ? resolve(options["json-root"]) : "";
const backupDir = options["backup-dir"] ? resolve(options["backup-dir"]) : "";
if (jsonRoot && !existsSync(jsonRoot)) throw new Error(`JSON root not found: ${jsonRoot}`);
if (options.apply && jsonRoot) {
  if (!backupDir || !isAbsolute(backupDir)) throw new Error("--backup-dir must be an absolute path when applying JSON relocation.");
  const relation = relative(jsonRoot, backupDir);
  if (!relation || (!relation.startsWith("..") && !isAbsolute(relation))) {
    throw new Error("JSON relocation backup directory must be outside --json-root.");
  }
}

const from = String(options.from).replace(/[\\/]+$/, "");
const to = String(options.to).replace(/[\\/]+$/, "");
if (!from || !to || from === to) throw new Error("Source and destination roots must be non-empty and different.");

const escapedFrom = JSON.stringify(from).slice(1, -1);
const escapedTo = JSON.stringify(to).slice(1, -1);
const db = new DatabaseSync(dbPath);

function scanDatabase() {
  const findings = [];
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  for (const { name } of tables) {
    for (const column of db.prepare(`PRAGMA table_info(${quoteIdentifier(name)})`).all()) {
      const tableName = quoteIdentifier(name);
      const columnName = quoteIdentifier(column.name);
      const row = db.prepare(
        `SELECT count(*) AS count FROM ${tableName} WHERE typeof(${columnName})='text' AND (instr(${columnName}, ?) > 0 OR instr(${columnName}, ?) > 0)`,
      ).get(from, escapedFrom);
      if (Number(row?.count) > 0) findings.push({ table: name, column: column.name, count: Number(row.count) });
    }
  }
  return findings;
}

function jsonFiles(root) {
  if (!root) return [];
  const found = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) found.push(path);
    }
  };
  visit(root);
  return found;
}

function replaceSerialized(value) {
  return value.replaceAll(escapedFrom, escapedTo).replaceAll(from, to);
}

function scanJson() {
  return jsonFiles(jsonRoot).flatMap((path) => {
    const raw = readFileSync(path, "utf8");
    const replacements = raw.split(escapedFrom).length - 1 + raw.split(from).length - 1;
    return replacements > 0 ? [{ path, replacements }] : [];
  });
}

const beforeDatabase = scanDatabase();
const beforeJson = scanJson();
console.log(JSON.stringify({ dbPath, jsonRoot: jsonRoot || null, from, to, apply: options.apply, databaseFindings: beforeDatabase, jsonFindings: beforeJson }, null, 2));

if (!options.apply) {
  db.close();
  console.log("Dry run only. Re-run with --apply after taking a verified backup and stopping the application.");
  process.exit(0);
}

db.exec("BEGIN IMMEDIATE");
try {
  for (const item of beforeDatabase) {
    const tableName = quoteIdentifier(item.table);
    const columnName = quoteIdentifier(item.column);
    db.prepare(
      `UPDATE ${tableName} SET ${columnName}=replace(replace(${columnName}, ?, ?), ?, ?) WHERE typeof(${columnName})='text' AND (instr(${columnName}, ?) > 0 OR instr(${columnName}, ?) > 0)`,
    ).run(escapedFrom, escapedTo, from, to, from, escapedFrom);
  }
  db.exec("COMMIT");
} catch (error) {
  db.exec("ROLLBACK");
  throw error;
}

for (const item of beforeJson) {
  const relativePath = relative(jsonRoot, item.path);
  const backupPath = join(backupDir, "json", relativePath);
  mkdirSync(dirname(backupPath), { recursive: true });
  if (!existsSync(backupPath)) copyFileSync(item.path, backupPath);
  const raw = readFileSync(item.path, "utf8");
  const temporaryPath = `${item.path}.relocating`;
  writeFileSync(temporaryPath, replaceSerialized(raw), "utf8");
  JSON.parse(readFileSync(temporaryPath, "utf8"));
  renameSync(temporaryPath, item.path);
}

const remainingDatabase = scanDatabase();
const remainingJson = scanJson();
const integrity = db.prepare("PRAGMA integrity_check").get()?.integrity_check;
db.close();
if (integrity !== "ok" || remainingDatabase.length > 0 || remainingJson.length > 0) {
  throw new Error(`Relocation verification failed: integrity=${String(integrity)}, database=${JSON.stringify(remainingDatabase)}, json=${JSON.stringify(remainingJson)}`);
}
console.log(JSON.stringify({ ok: true, integrity, databaseUpdated: beforeDatabase, jsonUpdated: beforeJson }, null, 2));
