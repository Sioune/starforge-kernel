import { backup, DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";

function stamp(date = new Date()) {
  return date.toISOString().replaceAll(":", "-").replace(/\.\d{3}Z$/, "Z");
}

const root = resolve(import.meta.dirname, "..");
const dataDir = resolve(process.env.KERNEL_DATA_DIR ?? join(root, "data"));
const requestedBackupRoot = process.argv[2] ?? process.env.KERNEL_BACKUP_DIR;
if (!requestedBackupRoot) {
  throw new Error("Pass a backup directory or set KERNEL_BACKUP_DIR; refusing to guess a production destination.");
}

const backupRoot = resolve(requestedBackupRoot);
const sourceDb = join(dataDir, "kernel.sqlite");
if (!existsSync(sourceDb)) throw new Error(`Database not found: ${sourceDb}`);
if (!isAbsolute(backupRoot)) throw new Error("Backup directory must be absolute.");

const relation = relative(dataDir, backupRoot);
if (!relation || (!relation.startsWith("..") && !isAbsolute(relation))) {
  throw new Error(`Backup directory must be outside KERNEL_DATA_DIR: ${backupRoot}`);
}

const backupDir = join(backupRoot, stamp());
const destinationDb = join(backupDir, "kernel.sqlite");
mkdirSync(dirname(destinationDb), { recursive: true });

const db = new DatabaseSync(sourceDb, { readOnly: true });
try {
  await backup(db, destinationDb);
} finally {
  db.close();
}

const integrityDb = new DatabaseSync(destinationDb, { readOnly: true });
let integrity;
try {
  integrity = integrityDb.prepare("PRAGMA integrity_check").get()?.integrity_check;
} finally {
  integrityDb.close();
}
if (integrity !== "ok") throw new Error(`Backup integrity check failed: ${String(integrity)}`);

const manifest = {
  sourceDb,
  destinationDb,
  createdAt: new Date().toISOString(),
  integrity,
  note: "SQLite snapshot only. Project media and browser profiles require separate filesystem backup.",
};
writeFileSync(join(backupDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify(manifest, null, 2));
