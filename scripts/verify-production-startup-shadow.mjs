// Boot the exact candidate on a private read-only production snapshot. Never run a publisher.
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import sqlite from 'node:sqlite';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import http2 from 'node:http2';
import cluster from 'node:cluster';
import workerThreads from 'node:worker_threads';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { releaseSourceFingerprint, assertReleaseSourceUnchanged } from './release-source-fingerprint.mjs';
import { knownEmptySchemaMigration } from './background-isolation.mjs';

const option = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const source = fs.realpathSync(resolve(import.meta.dirname, '..'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const revisionTables = new Set(['scheduling_input_revision', 'scheduling_scope_revision', 'recovery_input_revision',
  'cost_summary_revision', 'asset_navigation_branch_revision', 'closed_wait_summary_revision']);
const productionPath = path => /(?:^|[/\\])(?:current|shared|releases)(?:[/\\]|$)/iu.test(path);
function physicalDestination(path) {
  let parent = resolve(path);
  while (!fs.existsSync(parent)) { const next = dirname(parent); assert.notEqual(next, parent); parent = next; }
  return resolve(fs.realpathSync(parent), relative(parent, resolve(path)));
}
function privateDirectory(path) {
  const directory = resolve(path), name = relative(fs.realpathSync(tmpdir()), fs.realpathSync(directory));
  assert(!productionPath(fs.realpathSync(tmpdir())) && !productionPath(fs.realpathSync(directory)), 'Private temp cannot redirect into production');
  assert.match(name, /^starforge-production-startup-shadow-[^/\\]+$/u, 'Only a fresh private shadow directory is allowed');
  return directory;
}
function taskFiles(directory) {
  const files = {};
  // Same publisher contract: every top-level JSON package, without copying
  // upload media. Original absolute media paths may be read; writes are fenced.
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }).filter(entry => /\.json$/iu.test(entry.name)).sort((a,b) => a.name.localeCompare(b.name))) {
    const file = join(directory, entry.name);
    assert(!fs.lstatSync(file).isSymbolicLink() && entry.isFile(), 'Task packages cannot redirect or use unknown entry types');
    files[entry.name] = digest(fs.readFileSync(file));
  }
  return files;
}
const taskManifestHash = files => digest(JSON.stringify(Object.keys(files).sort().map(name => [name, files[name]])));
function databaseRows(path) {
  const db = new sqlite.DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    const tables = {};
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
      tables[name] = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
    }
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return tables;
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
}
const rowHash = rows => digest(rows.map(row => JSON.stringify(row)).sort().join('\n'));
export function compareStartupBusiness(before, after, shadowPid, startedAt) {
  const allowances = [], changedTables = [], tableCounts = {};
  for (const [name, original] of Object.entries(before)) {
    const current = after[name]; tableCounts[name] = { before: original.length, after: current?.length ?? null };
    if (name !== 'provider_process_owners') { if (!current || rowHash(original) !== rowHash(current)) changedTables.push(name); continue; }
    if (!current) { changedTables.push(name); continue; }
    // Reusing an original PID must not hide replacement of its owner row.
    if (original.some(row => row.process_id === shadowPid)) {
      if (rowHash(original) !== rowHash(current)) changedTables.push(name);
      continue;
    }
    const oldOther = original.filter(row => row.process_id !== shadowPid), newOther = current.filter(row => row.process_id !== shadowPid);
    if (rowHash(oldOther) !== rowHash(newOther)) changedTables.push(name);
    const owned = current.filter(row => row.process_id === shadowPid);
    if (owned.length > 1 || owned.some(row => !Number.isFinite(row.registered_at) || row.registered_at < startedAt || row.registered_at > Date.now() || typeof row.process_token !== 'string' || !row.process_token)) changedTables.push(name);
    if (owned.length) allowances.push({ table: name, rows: owned.length, reason: 'Exact private shadow PID registration only; child exit observed before comparison' });
  }
  for (const [name, rows] of Object.entries(after)) if (!Object.hasOwn(before, name)) {
    const migration = knownEmptySchemaMigration(before, name, rows);
    if (migration) allowances.push(migration);
    else if (!revisionTables.has(name) || rows.length > 1 || rows.some(row => row.id !== 1 || row.version !== 0)) changedTables.push(name);
    else allowances.push({ table: name, rows: rows.length, reason: 'New empty scope revision table or initial id=1/version=0 metadata only' });
  }
  return { allBusinessRowsUnchanged: changedTables.length === 0, allowances, changedTables, tableCounts };
}
function sourceFrames(error) {
  return [...String(error?.stack ?? '').matchAll(/(file:\/\/\/[^\s)]+):(\d+):(\d+)/gu)].flatMap(match => {
    try { const name = relative(source, fileURLToPath(match[1])); return /^(?:src|scripts)[/\\]/u.test(name)
      ? [{ file: name.replaceAll('\\', '/'), line: Number(match[2]), column: Number(match[3]) }] : []; } catch { return []; }
  });
}

function installShadowBoundaries(directory) {
  const counters = { externalNetwork: 0, unexpectedSubprocess: 0, externalWrite: 0, externalDatabase: 0,
    destructiveSignal: 0, versionProbes: 0, selfIdentityProbes: 0, blockedExternalIdentityProbes: 0,
    allowedReadOnlyStatsWorkers: 0, readOnlyPidChecks: 0, refusals: [] };
  const nativeRealpath = fs.realpathSync, nativeExists = fs.existsSync;
  const inside = path => {
    if (typeof path === 'number' || path === null || path === undefined) return false;
    let full;
    try { full = resolve(path instanceof URL ? fileURLToPath(path) : Buffer.isBuffer(path) ? path.toString() : String(path)); }
    catch { return false; }
    const rel = relative(directory, full);
    if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) return false;
    let existing = full;
    while (!nativeExists(existing)) { const parent = dirname(existing); if (parent === existing) return false; existing = parent; }
    const physical = relative(directory, nativeRealpath(existing));
    return physical !== '..' && !physical.startsWith('..\\') && !physical.startsWith('../') && !isAbsolute(physical);
  };
  const deny = kind => { counters[kind]++; const error = Object.assign(new Error('Startup shadow boundary refused an unsafe operation'), { code: 'SHADOW_BOUNDARY' });
    if (counters.refusals.length < 10) counters.refusals.push({ kind, frames: sourceFrames(error) });
    if (process.connected) process.send?.({ counters, pid: process.pid });
    throw error; };
  const check = path => { if (!inside(path)) deny('externalWrite'); };
  const writable = flags => typeof flags === 'number'
    ? Boolean(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND))
    : /[wa+]/u.test(String(flags));
  const privateDescriptors = new Set();
  const remember = (path, fd) => { if (inside(path)) privateDescriptors.add(fd); else privateDescriptors.delete(fd); };
  const checkDescriptor = fd => { if (!privateDescriptors.has(fd)) deny('externalWrite'); };
  for (const method of ['writeFile', 'appendFile', 'truncate', 'mkdir', 'mkdtemp', 'rm', 'rmdir', 'unlink', 'chmod', 'chown', 'lchown', 'utimes', 'lutimes']) {
    for (const target of [fs, fsp]) if (typeof target[method] === 'function') {
      const original = target[method]; target[method] = function(path, ...args) { check(path); return original.call(this, path, ...args); };
    }
    const sync = method + 'Sync';
    if (typeof fs[sync] === 'function') { const original = fs[sync]; fs[sync] = function(path, ...args) { check(path); return original.call(this, path, ...args); }; }
  }
  for (const method of ['rename', 'link', 'symlink', 'copyFile']) {
    for (const target of [fs, fsp]) if (typeof target[method] === 'function') {
      const original = target[method]; target[method] = function(from, to, ...args) {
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
  // Recursive copies can materialize redirected descendants; startup needs none.
  for (const target of [fs, fsp]) for (const method of ['cp', 'cpSync']) if (typeof target[method] === 'function') target[method] = () => deny('externalWrite');
  const originalOpenSync = fs.openSync;
  fs.openSync = (path, flags, ...args) => { if (writable(flags)) check(path); const fd = originalOpenSync(path, flags, ...args); remember(path, fd); return fd; };
  const originalOpen = fs.open;
  fs.open = (path, flags, ...args) => {
    if (writable(flags)) check(path);
    const callback = args.pop(); assert.equal(typeof callback, 'function');
    return originalOpen(path, flags, ...args, (error, fd) => { if (!error) remember(path, fd); callback(error, fd); });
  };
  const originalPromiseOpen = fsp.open;
  fsp.open = async (path, flags, ...args) => {
    if (writable(flags)) check(path);
    const handle = await originalPromiseOpen(path, flags, ...args); remember(path, handle.fd);
    for (const method of ['write', 'writev', 'writeFile', 'truncate', 'chmod', 'chown', 'utimes', 'createWriteStream']) if (typeof handle[method] === 'function') {
      const original = handle[method].bind(handle); handle[method] = (...values) => { check(path); return original(...values); };
    }
    const close = handle.close.bind(handle); handle.close = (...values) => { privateDescriptors.delete(handle.fd); return close(...values); };
    return handle;
  };
  for (const method of ['write', 'writev', 'ftruncate', 'fchmod', 'fchown', 'futimes']) for (const name of [method, method + 'Sync']) if (typeof fs[name] === 'function') {
    const original = fs[name]; fs[name] = function(fd, ...args) { checkDescriptor(fd); return original.call(this, fd, ...args); };
  }
  for (const name of ['close', 'closeSync']) { const original = fs[name]; fs[name] = function(fd, ...args) { privateDescriptors.delete(fd); return original.call(this, fd, ...args); }; }
  const originalWriteStream = fs.createWriteStream;
  fs.createWriteStream = (path, options) => { if (options?.fd !== undefined) checkDescriptor(options.fd); else check(path); return originalWriteStream(path, options); };
  const NativeDatabase = sqlite.DatabaseSync;
  const originalBackup = sqlite.backup;
  sqlite.backup = (database, destination, ...args) => { if (!inside(destination)) deny('externalDatabase'); return originalBackup(database, destination, ...args); };
  sqlite.DatabaseSync = class ShadowDatabase extends NativeDatabase {
    constructor(path, ...options) { if (path !== ':memory:' && !inside(path)) deny('externalDatabase'); super(path, ...options); }
    exec(sql) { if (/\b(?:ATTACH|VACUUM)\b/iu.test(sql)) deny('externalDatabase'); return super.exec(sql); }
    prepare(sql) { if (/\b(?:ATTACH|VACUUM)\b/iu.test(sql)) deny('externalDatabase'); return super.prepare(sql); }
  };
  // node:sqlite's experimental named exports are not updated by
  // syncBuiltinESMExports on the supported Node 24 runtime. Route later imports
  // to the same guarded object, rather than letting a constructor bypass fs.
  const sqliteKey = Symbol.for('starforge.production-startup-shadow.sqlite');
  globalThis[sqliteKey] = sqlite;
  const sqliteSource = `const binding=globalThis[Symbol.for('starforge.production-startup-shadow.sqlite')];\n`
    + Object.keys(sqlite).filter(key => /^[A-Za-z_$][\w$]*$/u.test(key)).map(key => `export const ${key}=binding[${JSON.stringify(key)}];`).join('\n')
    + '\nexport default binding;';
  registerHooks({
    resolve(specifier, context, nextResolve) { return specifier === 'node:sqlite' ? { url: 'starforge-shadow:sqlite', shortCircuit: true } : nextResolve(specifier, context); },
    load(url, context, nextLoad) { return url === 'starforge-shadow:sqlite' ? { format: 'module', source: sqliteSource, shortCircuit: true } : nextLoad(url, context); },
  });
  const originalKill = process.kill.bind(process);
  process.kill = (pid, signal) => { if (signal !== 0 || !Number.isSafeInteger(pid) || pid <= 0) deny('destructiveSignal'); counters.readOnlyPidChecks++; return originalKill(pid, 0); };
  globalThis.fetch = () => deny('externalNetwork');
  for (const target of [http, https]) for (const method of ['request', 'get']) target[method] = () => deny('externalNetwork');
  for (const method of ['connect', 'createConnection']) net[method] = () => deny('externalNetwork');
  net.Socket.prototype.connect = () => deny('externalNetwork'); tls.connect = () => deny('externalNetwork'); http2.connect = () => deny('externalNetwork');
  if (globalThis.WebSocket) globalThis.WebSocket = class { constructor() { deny('externalNetwork'); } };
  const NativeWorker = workerThreads.Worker;
  const samePath = (a,b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  workerThreads.Worker = class ShadowReadOnlyStatisticsWorker extends NativeWorker {
    constructor(entry, options) {
      let file; try { file = fs.realpathSync(entry instanceof URL ? fileURLToPath(entry) : resolve(entry)); } catch { deny('unexpectedSubprocess'); }
      const expected = fs.realpathSync(join(source, 'src/performance/statistics-worker.ts'));
      if (!samePath(file, expected) || !options || Object.keys(options).some(key => !['workerData', 'execArgv', 'resourceLimits'].includes(key))
        || !Array.isArray(options.execArgv) || options.execArgv.length || !options.workerData
        || Object.keys(options.workerData).length !== 1 || !Object.hasOwn(options.workerData, 'path') || !inside(options.workerData.path)
        || !samePath(fs.realpathSync(options.workerData.path), resolve(directory, 'kernel.sqlite'))
        || options.resourceLimits?.maxOldGenerationSizeMb !== 64 || options.resourceLimits?.maxYoungGenerationSizeMb !== 16) deny('unexpectedSubprocess');
      // Exact audited worker uses DatabaseSync(readOnly:true), query_only=ON,
      // and only the three fingerprinted pure statistics query modules.
      counters.allowedReadOnlyStatsWorkers++; super(pathToFileURL(file), options);
    }
  };
  cluster.fork = () => deny('unexpectedSubprocess');
  const originalSpawnSync = cp.spawnSync, originalSpawn = cp.spawn;
  const versions = new Set([JSON.stringify(['-version']), JSON.stringify(['--version']), JSON.stringify(['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'])]);
  cp.spawnSync = (file, args, options) => {
    if (!/(?:^|[/\\])(?:ffmpeg|ffprobe|python(?:\d+(?:\.\d+)*)?|pwsh|powershell)(?:\.exe)?$/iu.test(String(file)) || !versions.has(JSON.stringify(args)) || options?.shell) deny('unexpectedSubprocess');
    counters.versionProbes++; return originalSpawnSync(file, args, { ...options, windowsHide: true, timeout: Math.min(options?.timeout ?? 5000, 5000) });
  };
  const birthScript = pid => `$ErrorActionPreference = 'Stop'; $started = (Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime(); `
    + `@{ birth = 'windows:' + $started.Ticks.ToString([System.Globalization.CultureInfo]::InvariantCulture); `
    + `startedAtMs = ([DateTimeOffset]$started).ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress`;
  cp.spawn = (file, args, options) => {
    const pid = Number(args?.[4]?.match(/^\$ErrorActionPreference = 'Stop'; \$started = \(Get-Process -Id (\d+) -ErrorAction Stop\)/u)?.[1]);
    const exactBirth = Number.isSafeInteger(pid) && pid > 0 && JSON.stringify(args) === JSON.stringify(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', birthScript(pid)]);
    if (!/(?:^|[/\\])powershell\.exe$/iu.test(String(file)) || !exactBirth || options?.shell) deny('unexpectedSubprocess');
    if (pid !== process.pid) {
      counters.blockedExternalIdentityProbes++;
      throw Object.assign(new Error('External birth is unknown inside the private shadow; retain original ownership'), { code: 'SHADOW_EXTERNAL_IDENTITY_UNKNOWN' });
    }
    counters.selfIdentityProbes++; return originalSpawn(file, args, { ...options, windowsHide: true });
  };
  for (const method of ['fork', 'exec', 'execFile', 'execSync', 'execFileSync']) cp[method] = () => deny('unexpectedSubprocess');
  syncBuiltinESMExports();
  return counters;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly && process.argv.includes('--child')) {
  const directory = privateDirectory(option('--data')), port = Number(option('--port'));
  assert(port > 1024 && port < 65536 && port !== 8788, 'Private random loopback port required');
  Object.assign(process.env, { NODE_ENV: 'production', KERNEL_DATA_DIR: directory, KERNEL_MEDIA_RESOURCE_DB: join(directory, 'resources.sqlite'),
    KERNEL_BACKGROUND_AUTOMATION_ENABLED: '0', KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: '0', KERNEL_JIMENG_AUTO_TAKEOVER: '0',
    KERNEL_SERVE_WEB: '1', KERNEL_WEB_DIST_DIR: join(source, 'dist/web'), KERNEL_BGM_DIR: join(directory, 'bgm'),
    KERNEL_DISTRIBUTION_POSTERS_DIR: join(directory, 'posters'), HOST: '127.0.0.1', PORT: String(port),
    TEMP: join(directory, 'tmp'), TMP: join(directory, 'tmp'), TMPDIR: join(directory, 'tmp') });
  const counters = installShadowBoundaries(directory);
  assert.equal((await import('node:sqlite')).DatabaseSync, sqlite.DatabaseSync);
  assert.equal((await import('node:sqlite')).backup, sqlite.backup);
  assert.equal((await import('node:fs/promises')).writeFile, fsp.writeFile);
  assert.equal((await import('node:child_process')).spawn, cp.spawn);
  process.on('message', message => { if (message === 'counters') process.send?.({ counters, pid: process.pid }); });
  try { await import(pathToFileURL(join(source, 'src/server.ts')).href); process.send?.({ ready: true, pid: process.pid }); }
  catch (error) {
    const code = /^[A-Z_0-9]+$/u.test(String(error?.code)) ? String(error.code) : 'STARTUP_IMPORT_FAILED';
    const frames = sourceFrames(error);
    process.send?.({ failed: true, counters, pid: process.pid, failureCode: code, failureName: /^[A-Za-z]+$/u.test(String(error?.name)) ? error.name : 'Error',
      failureFrames: frames, privateDiagnostic: String(error?.stack ?? error) }); process.exitCode = 1; process.disconnect?.();
  }
} else if (invokedDirectly) {
  assert(option('--db') && option('--tasks') && option('--out'), 'Explicit --db, --tasks and --out required');
  const database = fs.realpathSync(resolve(option('--db'))), tasks = fs.realpathSync(resolve(option('--tasks'))), out = resolve(option('--out'));
  assert(fs.statSync(database).isFile() && fs.statSync(tasks).isDirectory());
  assert(!productionPath(out) && !productionPath(physicalDestination(out)), 'Evidence cannot be written or redirected inside production');
  assert(!relative(source, out).startsWith('..') ? /^dist[/\\]/u.test(relative(source, out)) : true, 'Private evidence or dist report required');
  const directory = privateDirectory(fs.mkdtempSync(join(tmpdir(), 'starforge-production-startup-shadow-'))), copiedTasks = join(directory, 'assets/jimeng-browser/tasks');
  fs.mkdirSync(copiedTasks, { recursive: true }); fs.mkdirSync(join(directory, 'tmp'));
  const beforeFingerprint = releaseSourceFingerprint(source);
  const live = new sqlite.DatabaseSync(database, { readOnly: true });
  try { live.exec('PRAGMA query_only=ON'); await sqlite.backup(live, join(directory, 'kernel.sqlite')); } finally { live.close(); }
  // Take the task-byte baseline immediately before their copy, after the larger
  // read-only database backup. Source changes between this baseline and copy
  // completion invalidate it; an earlier DB read must not lengthen that window.
  const sourceTasksBefore = taskFiles(tasks);
  for (const name of Object.keys(sourceTasksBefore)) { const target = join(copiedTasks, name); fs.mkdirSync(dirname(target), { recursive: true }); fs.copyFileSync(join(tasks, name), target); }
  assert.equal(taskManifestHash(taskFiles(copiedTasks)), taskManifestHash(sourceTasksBefore), 'Task bytes changed while copying; retry a fresh snapshot');
  assert.equal(taskManifestHash(taskFiles(tasks)), taskManifestHash(sourceTasksBefore), 'Source tasks changed while copying; retry a fresh snapshot');
  const before = databaseRows(join(directory, 'kernel.sqlite'));
  const port = await new Promise((ok, fail) => { const listener = net.createServer(); listener.once('error', fail); listener.listen(0, '127.0.0.1', () => { const value = listener.address().port; listener.close(() => ok(value)); }); });
  const env = {}; for (const name of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'COMSPEC', 'PATHEXT']) if (process.env[name]) env[name] = process.env[name];
  const startedAt = Date.now(), child = cp.fork(import.meta.filename, ['--child', '--data', directory, '--port', String(port)],
    { cwd: directory, env, windowsHide: true, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  // Console/error details stay only in this private fixture, never in evidence.
  child.stdout.resume(); let stderr = '', privateDiagnostic = '';
  child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-20000); });
  const shadowPid = child.pid; assert(Number.isSafeInteger(shadowPid) && shadowPid > 0);
  let ready = false, failed = false, exitObserved = false, counters, failure, health, childFailureCode, childFailureName, failureFrames;
  child.on('message', message => { if (message.ready) ready = true; if (message.failed) failed = true; if (message.counters) counters = message.counters;
    if (message.failureCode) childFailureCode = message.failureCode; if (message.failureName) childFailureName = message.failureName;
    if (message.failureFrames) failureFrames = message.failureFrames; if (message.privateDiagnostic) privateDiagnostic = message.privateDiagnostic; });
  const exited = new Promise(ok => child.once('exit', code => { exitObserved = true; ok(code); })); child.once('error', () => { failed = true; });
  try {
    const deadline = Date.now() + 45000;
    while (!ready) { assert(!failed && child.exitCode === null && Date.now() < deadline, 'Private startup did not become ready'); await delay(100); }
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(10000) }); health = await response.json();
    assert(response.ok && health.ok); assert.deepEqual(health.runtime, { backgroundAutomationEnabled: false, distributionAutomationEnabled: false, jimengAutoTakeoverEnabled: false });
    assert.equal(health.processPriority?.normal, true);
    await delay(5500); child.send('counters');
    const counterDeadline = Date.now() + 5000; while (!counters) { assert(Date.now() < counterDeadline); await delay(20); }
    for (const key of ['externalNetwork', 'unexpectedSubprocess', 'externalWrite', 'externalDatabase', 'destructiveSignal']) assert.equal(counters[key], 0, `Shadow boundary violation: ${key}`);
  } catch (error) { failure = error?.code === 'SHADOW_BOUNDARY' ? 'BOUNDARY_REFUSAL' : 'STARTUP_OR_INVARIANT_FAILED'; }
  finally {
    if (child.exitCode === null) child.kill();
    await Promise.race([exited, delay(10000).then(() => { throw new Error('Only the private child failed to exit'); })]);
  }
  const after = databaseRows(join(directory, 'kernel.sqlite'));
  if (failure) fs.writeFileSync(join(directory, 'private-startup-error.log'), stderr + '\n' + privateDiagnostic, { flag: 'wx' });
  const { allowances, changedTables, tableCounts } = compareStartupBusiness(before, after, shadowPid, startedAt);
  const taskPackagesUnchanged = taskManifestHash(taskFiles(copiedTasks)) === taskManifestHash(sourceTasksBefore);
  const sourceTasksAfter = taskFiles(tasks);
  const sourceTaskSnapshotUnchanged = taskManifestHash(sourceTasksAfter) === taskManifestHash(sourceTasksBefore);
  let fingerprintUnchanged = true; try { assertReleaseSourceUnchanged(source, beforeFingerprint); } catch { fingerprintUnchanged = false; }
  // This process proves the candidate's effects only on its private snapshot.
  // Freshness was mandatory around the initial copy. Subsequent live-source
  // changes are independent production work, observed here without stopping it;
  // the publisher separately requires fresh natural idle and a final snapshot.
  const unsafeBoundaryObserved = !counters || ['externalNetwork', 'unexpectedSubprocess', 'externalWrite', 'externalDatabase', 'destructiveSignal'].some(key => counters[key] !== 0);
  if (changedTables.length || !taskPackagesUnchanged || !fingerprintUnchanged || !exitObserved || unsafeBoundaryObserved) failure ??= 'STARTUP_OR_INVARIANT_FAILED';
  const result = { at: new Date().toISOString(), source, sourceFingerprint: beforeFingerprint, passed: !failure,
    productionTouched: false, sourceReadOnly: true, allBusinessRowsUnchanged: changedTables.length === 0,
    taskPackagesUnchanged, sourceTaskSnapshotUnchanged, sourceSnapshotChangesObserved: !sourceTaskSnapshotUnchanged,
    sourceReadOnlyBoundary: { databaseOpenedReadOnly: true, taskSourcesOnlyReadOrCopied: true,
      childWritesRestrictedToPrivateDirectory: true, outboundNetworkAndGenerationBlocked: true, externalDestructiveSignalsBlocked: true },
    sourceTaskSnapshotAfter: { count: Object.keys(sourceTasksAfter).length, hash: taskManifestHash(sourceTasksAfter) },
    candidateSourceUnchanged: fingerprintUnchanged, originalTables: Object.keys(before).length,
    originalTaskFiles: Object.keys(sourceTasksBefore).length, changedTables, tableCounts, allowances,
    originalFingerprints: Object.fromEntries(Object.entries(before).map(([name, rows]) => [name, { count: rows.length, hash: rowHash(rows) }])),
    originalTaskManifestSha256: taskManifestHash(sourceTasksBefore),
    guards: counters ?? null, privateProcessExited: exitObserved,
    ...(failure ? { failure, ...(childFailureCode ? { childFailureCode, childFailureName, failureFrames } : {}) } : {}) };
  fs.mkdirSync(dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ passed: result.passed, productionTouched: false, changedTables, taskPackagesUnchanged, originalTables: result.originalTables, originalTaskFiles: result.originalTaskFiles, out }));
  if (!result.passed) process.exitCode = 1;
}
