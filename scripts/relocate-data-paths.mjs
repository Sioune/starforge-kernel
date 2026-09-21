import { existsSync } from "node:fs";
import { resolve } from "node:path";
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
  throw new Error("Usage: npm run data:relocate -- --db <sqlite> --from <old-root> --to <new-root> [--apply]");
}

const dbPath = resolve(options.db);
if (!existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);

const from = String(options.from).replace(/[\\/]+$/, "");
const to = String(options.to).replace(/[\\/]+$/, "");
if (!from || !to || from === to) throw new Error("Source and destination roots must be non-empty and different.");

const escapedFrom = JSON.stringify(from).slice(1, -1);
const escapedTo = JSON.stringify(to).slice(1, -1);
const db = new DatabaseSync(dbPath);

function scan() {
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

const before = scan();
console.log(JSON.stringify({ dbPath, from, to, apply: options.apply, findings: before }, null, 2));

if (!options.apply) {
  db.close();
  console.log("Dry run only. Re-run with --apply after taking a verified backup and stopping the application.");
  process.exit(0);
}

db.exec("BEGIN IMMEDIATE");
try {
  for (const item of before) {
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

const remaining = scan();
const integrity = db.prepare("PRAGMA integrity_check").get()?.integrity_check;
db.close();
if (integrity !== "ok" || remaining.length > 0) {
  throw new Error(`Relocation verification failed: integrity=${String(integrity)}, remaining=${JSON.stringify(remaining)}`);
}
console.log(JSON.stringify({ ok: true, integrity, updated: before }, null, 2));
