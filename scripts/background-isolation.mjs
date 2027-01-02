// Private replay boundary. Install before importing any business modules.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import sqlite from 'node:sqlite';
import cp from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import http2 from 'node:http2';
import cluster from 'node:cluster';
import workers from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { dirname, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const rowsHash = rows => createHash('sha256').update(rows.map(row => JSON.stringify(row)).sort().join('\n')).digest('hex');
const revisionTables = new Set(['scheduling_input_revision', 'scheduling_scope_revision', 'recovery_input_revision',
  'cost_summary_revision', 'asset_navigation_branch_revision', 'closed_wait_summary_revision']);
const knownEmptySchemaTables = new Set(['shot_asset_ref_exclusions', 'blind_audience_reviews',
  'drama_director_modes', 'episode_causality_plans', 'episode_previs_manuals', 'episode_series_briefs']);
export function knownEmptySchemaMigration(before, name, rows) {
  return !Object.hasOwn(before, name) && knownEmptySchemaTables.has(name) && Array.isArray(rows) && rows.length === 0
    ? { table: name, rows: 0, reason: 'known-empty-schema-migration' } : null;
}
export function compareBackgroundBusiness(before, after, pid, startedAt) {
  const changedTables = [], allowances = [], fingerprints = {};
  for (const [name, original] of Object.entries(before)) {
    const current = after[name];
    fingerprints[name] = { beforeCount: original.length, afterCount: current?.length ?? null, beforeHash: rowsHash(original), afterHash: current ? rowsHash(current) : null };
    if (name !== 'provider_process_owners') { if (!current || rowsHash(original) !== rowsHash(current)) changedTables.push(name); continue; }
    if (!current) { changedTables.push(name); continue; }
    // A recycled PID cannot erase an existing original row. Only a genuinely
    // new exact private owner registration is transient metadata, not business.
    if (!Number.isSafeInteger(pid) || pid <= 0 || original.some(row => row.process_id === pid)) {
      if (rowsHash(original) !== rowsHash(current)) changedTables.push(name);
      continue;
    }
    if (rowsHash(original) !== rowsHash(current.filter(row => row.process_id !== pid))) changedTables.push(name);
    const owned = current.filter(row => row.process_id === pid);
    if (owned.length > 1 || owned.some(row => !Number.isFinite(row.registered_at) || row.registered_at < startedAt || row.registered_at > Date.now()
      || typeof row.process_token !== 'string' || !row.process_token)) changedTables.push(name);
    if (owned.length) allowances.push({ table: name, rows: owned.length, reason: 'New exact private replay PID registration only; parent requires child exit' });
  }
  for (const [name, rows] of Object.entries(after)) if (!Object.hasOwn(before, name)) {
    const migration = knownEmptySchemaMigration(before, name, rows);
    if (migration) allowances.push(migration);
    else if (!revisionTables.has(name) || rows.length > 1 || rows.some(row => row.id !== 1 || row.version !== 0)) changedTables.push(name);
    else allowances.push({ table: name, rows: rows.length, reason: 'New empty revision metadata or initial id=1/version=0 only' });
  }
  return { allBusinessRowsUnchanged: changedTables.length === 0, changedTables: [...new Set(changedTables)], allowances, fingerprints };
}

export function installBackgroundIsolation(privateDirectory, { readResponse } = {}) {
  const directory = fs.realpathSync(resolve(privateDirectory));
  const counts = { outsideWrites: 0, outsideDatabases: 0, network: 0, subprocesses: 0,
    workers: 0, destructiveSignals: 0, blockedReadOnlyIdentityProbes: 0, readOnlyPidChecks: 0, localStubReads: 0 };
  const nativeLstat = fs.lstatSync, nativeRealpath = fs.realpathSync;
  const existsLexically = path => { try { nativeLstat(path); return true; } catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false; throw error; } };
  const inside = path => {
    if (typeof path === 'number' || path == null) return false;
    let full;
    try {
      const value = path instanceof URL ? fileURLToPath(path) : Buffer.isBuffer(path) ? path.toString() : String(path);
      if (!value || /^file:/iu.test(value)) return false;
      full = resolve(value);
    }
    catch { return false; }
    const rel = relative(directory, full);
    if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) return false;
    let ancestor = full;
    while (!existsLexically(ancestor)) { const parent = dirname(ancestor); if (parent === ancestor) return false; ancestor = parent; }
    let physical;
    try { physical = relative(directory, nativeRealpath(ancestor)); } catch { return false; }
    if (physical === '..' || physical.startsWith('../') || physical.startsWith('..\\') || isAbsolute(physical)) return false;
    // A fresh copied fixture needs no file with an additional hard-link alias.
    const stat = fs.statSync(ancestor);
    return !stat.isFile() || stat.nlink === 1;
  };
  const denied = kind => { counts[kind]++; throw Object.assign(new Error('Private background replay refused an outside operation'), { code: 'BACKGROUND_ISOLATION', kind }); };
  const check = path => { if (!inside(path)) denied('outsideWrites'); };
  const writable = flags => typeof flags === 'number'
    ? Boolean(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND))
    : /[wa+]/u.test(String(flags));
  const descriptors = new Set();
  const remember = (path, fd) => { if (inside(path)) descriptors.add(fd); else descriptors.delete(fd); };
  const checkFd = fd => { if (!descriptors.has(fd)) denied('outsideWrites'); };
  for (const method of ['writeFile', 'appendFile', 'truncate', 'mkdir', 'mkdtemp', 'rm', 'rmdir', 'unlink', 'chmod', 'chown', 'lchown', 'utimes', 'lutimes']) {
    for (const binding of [fs, fsp]) if (typeof binding[method] === 'function') {
      const original = binding[method]; binding[method] = function(path, ...args) { check(path); return original.call(this, path, ...args); };
    }
    const sync = method + 'Sync';
    if (typeof fs[sync] === 'function') { const original = fs[sync]; fs[sync] = function(path, ...args) { check(path); return original.call(this, path, ...args); }; }
  }
  for (const method of ['copyFile', 'rename', 'link', 'symlink']) {
    for (const binding of [fs, fsp]) if (typeof binding[method] === 'function') {
      const original = binding[method]; binding[method] = function(from, to, ...args) {
        check(to); if (method !== 'copyFile') check(method === 'symlink' ? resolve(dirname(String(to)), String(from)) : from);
        return original.call(this, from, to, ...args);
      };
    }
    const sync = method + 'Sync';
    if (typeof fs[sync] === 'function') { const original = fs[sync]; fs[sync] = function(from, to, ...args) {
      check(to); if (method !== 'copyFile') check(method === 'symlink' ? resolve(dirname(String(to)), String(from)) : from);
      return original.call(this, from, to, ...args);
    }; }
  }
  // A recursive copy could follow redirected descendants. No replay needs it.
  for (const binding of [fs, fsp]) for (const method of ['cp', 'cpSync']) if (typeof binding[method] === 'function') binding[method] = () => denied('outsideWrites');
  const openSync = fs.openSync;
  fs.openSync = (path, flags, ...args) => { if (writable(flags)) check(path); const fd = openSync(path, flags, ...args); remember(path, fd); return fd; };
  const open = fs.open;
  fs.open = (path, flags, ...args) => {
    if (writable(flags)) check(path); const callback = args.pop(); assert.equal(typeof callback, 'function');
    return open(path, flags, ...args, (error, fd) => { if (!error) remember(path, fd); callback(error, fd); });
  };
  const promiseOpen = fsp.open;
  fsp.open = async (path, flags, ...args) => {
    if (writable(flags)) check(path); const handle = await promiseOpen(path, flags, ...args); remember(path, handle.fd);
    for (const method of ['write', 'writev', 'writeFile', 'appendFile', 'truncate', 'chmod', 'chown', 'utimes', 'createWriteStream']) if (typeof handle[method] === 'function') {
      const original = handle[method].bind(handle); handle[method] = (...values) => { check(path); return original(...values); };
    }
    const close = handle.close.bind(handle); handle.close = (...values) => { descriptors.delete(handle.fd); return close(...values); };
    return handle;
  };
  for (const method of ['write', 'writev', 'ftruncate', 'fchmod', 'fchown', 'futimes']) for (const name of [method, method + 'Sync']) if (typeof fs[name] === 'function') {
    const original = fs[name]; fs[name] = function(fd, ...args) { checkFd(fd); return original.call(this, fd, ...args); };
  }
  for (const name of ['close', 'closeSync']) { const original = fs[name]; fs[name] = function(fd, ...args) { descriptors.delete(fd); return original.call(this, fd, ...args); }; }
  const writeStream = fs.createWriteStream;
  fs.createWriteStream = (path, options) => { if (options?.fd !== undefined) checkFd(options.fd); else check(path); return writeStream(path, options); };

  const NativeDatabase = sqlite.DatabaseSync, nativeBackup = sqlite.backup;
  const sqlSafe = sql => {
    // SQLite performs these writes internally, outside the Node fs wrappers.
    if (/\b(?:ATTACH|VACUUM|LOAD_EXTENSION|TEMP_STORE|TEMP_STORE_DIRECTORY|DATA_STORE_DIRECTORY)\b/iu.test(sql)) denied('outsideDatabases');
  };
  sqlite.DatabaseSync = class PrivateBackgroundDatabase extends NativeDatabase {
    constructor(path, ...options) {
      if (path !== ':memory:' && !inside(path)) denied('outsideDatabases');
      if (options[0]?.allowExtension === true) denied('outsideDatabases');
      if (options[0] && typeof options[0] === 'object') options[0] = { ...options[0], allowExtension: false };
      super(path, ...options);
      if (this.isOpen) super.exec('PRAGMA temp_store=MEMORY');
    }
    open() { const result = super.open(); super.exec('PRAGMA temp_store=MEMORY'); return result; }
    exec(sql) { sqlSafe(sql); return super.exec(sql); }
    prepare(sql) { sqlSafe(sql); return super.prepare(sql); }
    enableLoadExtension(enable) { if (enable !== false) denied('outsideDatabases'); return super.enableLoadExtension(false); }
    loadExtension() { return denied('outsideDatabases'); }
  };
  sqlite.backup = (database, destination, ...args) => { if (!inside(destination)) denied('outsideDatabases'); return nativeBackup(database, destination, ...args); };
  // Node 24's SQLite named exports do not follow syncBuiltinESMExports.
  const key = Symbol.for('starforge.background-isolation.sqlite'); globalThis[key] = sqlite;
  const facade = `const binding=globalThis[Symbol.for('starforge.background-isolation.sqlite')];\n`
    + Object.keys(sqlite).filter(name => /^[A-Za-z_$][\w$]*$/u.test(name)).map(name => `export const ${name}=binding[${JSON.stringify(name)}];`).join('\n') + '\nexport default binding;';
  registerHooks({ resolve(specifier, context, next) { return specifier === 'node:sqlite' ? { url: 'starforge-background:sqlite', shortCircuit: true } : next(specifier, context); },
    load(url, context, next) { return url === 'starforge-background:sqlite' ? { format: 'module', source: facade, shortCircuit: true } : next(url, context); } });
  globalThis.fetch = (input, init) => {
    const response = readResponse?.(input, init);
    if (response !== undefined) { counts.localStubReads++; return Promise.resolve(response); }
    return denied('network');
  };
  for (const binding of [http, https]) for (const method of ['get', 'request']) binding[method] = () => denied('network');
  for (const method of ['connect', 'createConnection']) net[method] = () => denied('network');
  net.Socket.prototype.connect = () => denied('network'); tls.connect = () => denied('network'); http2.connect = () => denied('network');
  if (globalThis.WebSocket) globalThis.WebSocket = class { constructor() { denied('network'); } };
  workers.Worker = class { constructor() { denied('workers'); } }; cluster.fork = () => denied('workers');
  for (const method of ['spawn', 'spawnSync', 'fork', 'exec', 'execSync', 'execFile', 'execFileSync']) cp[method] = (file, args) => {
    // Identity probes are blocked too. Preserve unknown ownership instead of
    // pretending a live production owner is dead; none execute a subprocess.
    if (method === 'spawn' && /(?:^|[/\\])powershell\.exe$/iu.test(String(file)) && Array.isArray(args)
      && args.length === 5 && args.slice(0, 4).join('\0') === ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'].join('\0')
      && /^\$ErrorActionPreference = 'Stop'; \$started = \(Get-Process -Id \d+ -ErrorAction Stop\)\.StartTime\.ToUniversalTime\(\); /u.test(args[4])) {
      counts.blockedReadOnlyIdentityProbes++;
      throw Object.assign(new Error('Process birth is unknown inside private replay; retain original ownership'), { code: 'BACKGROUND_IDENTITY_UNKNOWN' });
    }
    return denied('subprocesses');
  };
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => { if (signal !== 0 || !Number.isSafeInteger(pid) || pid <= 0) denied('destructiveSignals'); counts.readOnlyPidChecks++; return kill(pid, 0); };
  syncBuiltinESMExports();
  return { counts, inside };
}
