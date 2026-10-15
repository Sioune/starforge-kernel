// Read-only source backup; business replay happens only behind a private fence.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import sqlite from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, dirname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fork } from 'node:child_process';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { installBackgroundIsolation, compareBackgroundBusiness as compareBusiness } from './background-isolation.mjs';
import { releaseSourceFingerprint, assertReleaseSourceUnchanged } from './release-source-fingerprint.mjs';
import { waitForFinalAuditPermission, observeReplayUntilDone, captureNaturallyIdleSnapshot } from './background-replay-protocol.mjs';
import { readIdleState } from './performance-release-guard.mjs';

const arg = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const delay = ms => new Promise(done => setTimeout(done, ms));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const manifestHash = files => digest(JSON.stringify(Object.keys(files).sort().map(name => [name, files[name]])));
const productionPath = path => /(?:^|[/\\])(?:current|shared|releases)(?:[/\\]|$)/iu.test(path);
function physicalDestination(path) {
  let parent = resolve(path);
  while (!fs.existsSync(parent)) { const next = dirname(parent); assert.notEqual(next, parent); parent = next; }
  return resolve(fs.realpathSync(parent), relative(parent, resolve(path)));
}
function privateDirectory(value) {
  const path = fs.realpathSync(resolve(value)), temp = fs.realpathSync(tmpdir()), name = relative(temp, path);
  assert(!productionPath(temp) && !productionPath(path));
  assert.match(name, /^starforge-background-benchmark-[^/\\]+(?:[/\\](?:baseline|candidate))?$/u, 'Only a private background fixture is allowed');
  return path;
}
function taskManifest(directory) {
  const result = {};
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }).filter(entry => /\.json$/iu.test(entry.name)).sort((a,b) => a.name.localeCompare(b.name))) {
    const file = join(directory, entry.name);
    assert(entry.isFile() && !fs.lstatSync(file).isSymbolicLink(), 'Every top-level task JSON must be a regular file');
    result[entry.name] = digest(fs.readFileSync(file));
  }
  return result;
}
function databaseRows(path) {
  const database = new sqlite.DatabaseSync(path, { readOnly: true });
  try {
    database.exec('PRAGMA query_only=ON; BEGIN'); const tables = {};
    for (const { name } of database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all())
      tables[name] = database.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
    assert.equal(database.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); return tables;
  } finally { if (database.isTransaction) database.exec('ROLLBACK'); database.close(); }
}
const unsafeCount = counts => ['outsideWrites', 'outsideDatabases', 'network', 'subprocesses', 'workers', 'destructiveSignals'].some(key => counts[key] !== 0);

if (process.argv.includes('--child')) {
  const data = privateDirectory(arg('--data')), code = fs.realpathSync(resolve(arg('--root'))), startedAt = Date.now();
  Object.assign(process.env, { NODE_ENV: 'test', KERNEL_DATA_DIR: data, KERNEL_MEDIA_RESOURCE_DB: join(data, 'resources.sqlite'),
    KERNEL_BACKGROUND_AUTOMATION_ENABLED: '0', KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: '0', KERNEL_JIMENG_AUTO_TAKEOVER: '0',
    KERNEL_BGM_DIR: join(data, 'bgm'), KERNEL_DISTRIBUTION_POSTERS_DIR: join(data, 'posters'), TEMP: join(data, 'tmp'), TMP: join(data, 'tmp'), TMPDIR: join(data, 'tmp'), SQLITE_TMPDIR: join(data, 'tmp') });
  let db;
  const boundary = installBackgroundIsolation(data, { readResponse(input, init) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.origin !== 'http://diagnostic.invalid' || (init?.method ?? 'GET').toUpperCase() !== 'GET') return undefined;
    const match = url.pathname.match(/^\/api\/jobs\/([^/]+)$/u);
    if (match && db) {
      const row = db.prepare('SELECT * FROM jobs WHERE id=?').get(match[1]);
      return Response.json({ ok: true, job: row && { id: row.id, status: row.status,
        output: row.output_json ? JSON.parse(row.output_json) : null, error: row.error_json ? JSON.parse(row.error_json) : null } });
    }
    if (/^\/write-prompt\/codex\/[^/]+$/u.test(url.pathname)) return Response.json({ ok: true, status: 'running' });
    return undefined;
  } });
  assert.equal((await import('node:sqlite')).DatabaseSync, sqlite.DatabaseSync);
  const before = databaseRows(join(data, 'kernel.sqlite')), taskDirectory = join(data, 'assets/jimeng-browser/tasks'), originalTasks = taskManifest(taskDirectory);
  const load = path => import(pathToFileURL(join(code, path)).href);
  ({ db } = await load('src/db.ts'));
  const { mediaResourceDatabasePath } = await load('src/runtime/machine-media-resources.ts');
  assert.equal(mediaResourceDatabasePath(), resolve(data, 'resources.sqlite'));
  const { tickEpisodePipelines, getPipelineExecutionSnapshot } = await load('src/pipeline/episode-pipeline.ts');
  const { tickVideoPromptAudits } = await load('src/shots/video-prompt-audit.ts');
  const { performanceSnapshot } = await load('src/performance/metrics.ts');
  const afterImportProof = compareBusiness(before, databaseRows(join(data, 'kernel.sqlite')), process.pid, startedAt);
  const afterImportTaskPackagesUnchanged = manifestHash(taskManifest(taskDirectory)) === manifestHash(originalTasks);
  const rounds = Math.max(1, Math.min(20, Number(arg('--rounds') ?? 10))), gap = Math.max(0, Math.min(10000, Number(arg('--gap-ms') ?? 250)));
  const times = [], runningPipelines = db.prepare("SELECT COUNT(*) n FROM episode_pipelines WHERE status='running'").get().n;
  const server = createServer((req, res) => { db.prepare('SELECT 1').get(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  await new Promise(done => server.listen(0, '127.0.0.1', done)); process.send?.({ ready: true, port: server.address().port });
  let failure = !afterImportProof.allBusinessRowsUnchanged || !afterImportTaskPackagesUnchanged ? 'IMPORT_CHANGED_BUSINESS_OR_TASKS' : undefined;
  try {
    await delay(300);
    for (let round = 0; !failure && round < rounds; round++) {
      const started = performance.now(); tickVideoPromptAudits(); await tickEpisodePipelines('http://diagnostic.invalid');
      const deadline = Date.now() + 30000;
      while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active)) { assert(Date.now() < deadline, 'Private replay did not settle'); await delay(5); }
      times.push(+(performance.now() - started).toFixed(2)); await delay(gap);
    }
  } catch (error) { failure = error?.code === 'BACKGROUND_ISOLATION' ? 'BOUNDARY_REFUSAL' : 'PRIVATE_REPLAY_FAILED'; }
  // This complete synchronous preservation audit can outlast a health request.
  // Drain that read while responsive, then audit behind the same overall deadline.
  await waitForFinalAuditPermission(process);
  const after = databaseRows(join(data, 'kernel.sqlite')), business = compareBusiness(before, after, process.pid, startedAt);
  const taskPackagesUnchanged = manifestHash(taskManifest(taskDirectory)) === manifestHash(originalTasks);
  if (!business.allBusinessRowsUnchanged || !taskPackagesUnchanged || unsafeCount(boundary.counts)) failure ??= 'BUSINESS_OR_BOUNDARY_CHANGED';
  const snapshot = performanceSnapshot();
  // Keep the listener alive until the parent consumes its final real response.
  assert.equal(typeof process.send, 'function', 'Private replay requires its owning IPC parent');
  const acknowledged = new Promise(resolve => {
    const finish = value => { clearTimeout(timer); process.off('message', receive); process.off('disconnect', disconnected); resolve(value); };
    const receive = message => { if (message?.type === 'replay-observed') finish(true); };
    const disconnected = () => finish(false);
    const timer = setTimeout(() => finish(false), 15000);
    process.on('message', receive); process.once('disconnect', disconnected);
  });
  // Reports contain hashes/counts/timings, never inputs, task payloads or errors.
  process.send({ done: true, finalAuditAcknowledged: true, passed: !failure && times.length === rounds, rounds, times, runningPipelines, ...business, taskPackagesUnchanged,
    afterImportProof, afterImportTaskPackagesUnchanged,
    originalTaskFiles: Object.keys(originalTasks).length, originalTaskManifestSha256: manifestHash(originalTasks),
    guards: { ...boundary.counts, productionTouched: false, resourcesRedirected: true },
    performance: { eventLoop: snapshot.eventLoop, background: snapshot.background, synchronousWork: snapshot.synchronousWork, sqlQueries: snapshot.sqlQueries },
    ...(failure ? { failure } : {}) });
  if (!await acknowledged) process.exitCode = 1;
  await new Promise(done => server.close(done)); db.close(); process.disconnect?.();
} else {
  assert(arg('--db') && arg('--tasks') && arg('--out'), 'Explicit --db, --tasks and --out required');
  const database = fs.realpathSync(resolve(arg('--db'))), tasks = fs.realpathSync(resolve(arg('--tasks'))), out = resolve(arg('--out'));
  assert(fs.statSync(database).isFile() && fs.statSync(tasks).isDirectory());
  assert(!productionPath(out) && !productionPath(physicalDestination(out)), 'Evidence cannot redirect into production');
  const candidateOnly = process.argv.includes('--candidate-only');
  assert(!candidateOnly || !arg('--baseline-root'), 'Candidate preservation must not claim a baseline comparison');
  const candidate = fs.realpathSync(resolve(arg('--root') ?? join(import.meta.dirname, '..')));
  const baseline = candidateOnly ? undefined : fs.realpathSync(resolve(arg('--baseline-root') ?? 'C:/Starforge/current'));
  const sourceFingerprint = releaseSourceFingerprint(candidate), baselineSourceFingerprint = baseline && releaseSourceFingerprint(baseline);
  const lanes = candidateOnly ? [['candidate', candidate]] : [['baseline', baseline], ['candidate', candidate]];
  const work = privateDirectory(fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'starforge-background-benchmark-'))), copiedTasks = join(work, 'source-tasks'); fs.mkdirSync(copiedTasks);
  const capture = async observation => {
    // The first operation after a positive natural observation is the native
    // read-only backup. No original row or task is ever changed for admission.
    const live = new sqlite.DatabaseSync(database, { readOnly: true });
    try { live.exec('PRAGMA query_only=ON'); await sqlite.backup(live, join(work, 'snapshot.sqlite')); } finally { live.close(); }
    const manifest = taskManifest(tasks);
    for (const name of Object.keys(manifest)) fs.copyFileSync(join(tasks, name), join(copiedTasks, name));
    return { manifest, observedSource: observation?.observedSource,
      valid: manifestHash(taskManifest(copiedTasks)) === manifestHash(manifest) && manifestHash(taskManifest(tasks)) === manifestHash(manifest) };
  };
  const discard = () => {
    // Only exact, newly created files in this one private workspace are removed.
    // Never recurse, follow a directory redirect, or touch a previous fixture.
    assert.equal(privateDirectory(work), work);
    assert.equal(fs.realpathSync(copiedTasks), join(work, 'source-tasks')); assert(!fs.lstatSync(copiedTasks).isSymbolicLink());
    const files = [join(work, 'snapshot.sqlite'), ...['-wal', '-shm', '-journal'].map(suffix => join(work, 'snapshot.sqlite' + suffix)),
      ...fs.readdirSync(copiedTasks).map(name => { assert(/\.json$/iu.test(name) && !/[\\/]/u.test(name)); return join(copiedTasks, name); })];
    for (const file of files) {
      let stat; try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      assert([work, copiedTasks].includes(dirname(resolve(file))), 'Discard stays in the exact private workspace');
      assert(stat.isFile() && !stat.isSymbolicLink()); assert.equal(fs.realpathSync(file), resolve(file)); fs.unlinkSync(file);
    }
  };
  const waitsForIdle = process.argv.includes('--wait-idle-minutes'), minutes = Number(arg('--wait-idle-minutes'));
  if (waitsForIdle) assert(Number.isSafeInteger(minutes) && minutes > 0 && minutes <= 1440, 'Idle admission requires 1–1440 minutes');
  let admission, captured;
  if (waitsForIdle) {
    admission = await captureNaturallyIdleSnapshot({ budgetMs: minutes * 60000, capture, discard,
      readLive: () => {
        const observedSource = fs.realpathSync('C:/Starforge/current');
        return { ...readIdleState({ database, tasks, current: observedSource, previous: observedSource }), observedSource };
      },
      readCaptured: value => readIdleState({ database: join(work, 'snapshot.sqlite'), tasks: copiedTasks,
        current: value.observedSource, previous: value.observedSource }),
      observed: value => console.log(JSON.stringify({ phase: 'read-only-natural-idle-admission', ...value })) });
    captured = admission.captured;
  } else { captured = await capture(); assert(captured.valid, 'Task bytes changed during copy; retry a fresh snapshot'); }
  const sourceTasksBefore = captured?.manifest;
  const cleanEnvironment = {};
  for (const name of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'COMSPEC', 'PATHEXT']) if (process.env[name]) cleanEnvironment[name] = process.env[name];
  const measurements = []; let failure = admission && !admission.admitted ? 'NATURAL_IDLE_ADMISSION_TIMEOUT' : undefined;
  for (const [label, root] of lanes) {
    if (failure) break;
    const data = join(work, label); fs.mkdirSync(join(data, 'assets/jimeng-browser/tasks'), { recursive: true }); fs.mkdirSync(join(data, 'tmp'));
    fs.copyFileSync(join(work, 'snapshot.sqlite'), join(data, 'kernel.sqlite'));
    for (const name of Object.keys(sourceTasksBefore)) fs.copyFileSync(join(copiedTasks, name), join(data, 'assets/jimeng-browser/tasks', name));
    const child = fork(import.meta.filename, ['--child', '--data', data, '--root', root, '--rounds', arg('--rounds') ?? '10', '--gap-ms', arg('--gap-ms') ?? '250'],
      { cwd: data, env: cleanEnvironment, execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let port, stats, stderr = '', privateExitCode, privateExitSignal, observerFailure;
    const state = { ready: false, done: false, auditReady: false, auditAcknowledged: false, exitObserved: false };
    child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-20000); });
    child.on('message', message => { if (message.ready) { state.ready = true; port = message.port; }
      if (message.type === 'replay-audit-ready') state.auditReady = true;
      if (message.done) { state.done = true; stats = message; } });
    const exited = new Promise(done => child.once('exit', (code, signal) => { state.exitObserved = true; privateExitCode = code; privateExitSignal = signal; done(code); })); child.once('error', () => { failure = 'PRIVATE_CHILD_FAILED'; });
    const health = [];
    try {
      const deadline = Date.now() + 45000;
      while (!state.ready) { assert(!state.exitObserved && child.exitCode === null && !failure && Date.now() < deadline, 'Private child not ready'); await delay(50); }
      const replayDeadline = Date.now() + 180000;
      await observeReplayUntilDone({ state, deadline: replayDeadline,
        acknowledgeAudit: () => child.send({ type: 'replay-audit-observed' }),
        readHealth: async () => { const started = performance.now();
          await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(10000) })).text(); health.push(performance.now() - started); } });
      assert.equal(stats?.finalAuditAcknowledged, true, 'Private worker must finish its acknowledged preservation audit');
      child.send({ type: 'replay-observed' });
      assert.equal(await exited, 0, 'Private child failed');
    } catch (error) { failure ??= 'PRIVATE_REPLAY_FAILED'; observerFailure = { phase: state.auditAcknowledged ? 'final-audit' : state.ready ? 'tick-replay' : 'startup', name: error.name, code: error.code }; }
    finally {
      if (!state.exitObserved) { child.kill(); await Promise.race([exited, delay(10000).then(() => { throw new Error('Private child did not exit'); })]); }
    }
    if (failure || !stats?.passed) fs.writeFileSync(join(data, 'private-replay-stderr.log'), stderr, { flag: 'wx' });
    health.sort((a,b) => a-b);
    measurements.push({ label, root, ...stats, privateProcessExited: state.exitObserved, privateExitCode, privateExitSignal,
      ...(observerFailure ? { observerFailure } : {}),
      health: { scope: 'tick-replay-before-final-preservation-audit', samples: health.length, p95Ms: health[Math.max(0, Math.ceil(health.length * .95) - 1)] ?? null, maxMs: health.at(-1) ?? null } });
    if (!stats?.passed || !state.exitObserved || privateExitCode !== 0) failure ??= 'PRIVATE_REPLAY_FAILED';
    if (failure) break;
  }
  let candidateSourceUnchanged = true, baselineSourceUnchanged = baseline ? true : undefined;
  try { assertReleaseSourceUnchanged(candidate, sourceFingerprint); } catch { candidateSourceUnchanged = false; }
  if (baseline) try { assertReleaseSourceUnchanged(baseline, baselineSourceFingerprint); } catch { baselineSourceUnchanged = false; }
  if (!candidateSourceUnchanged || baselineSourceUnchanged === false) failure ??= 'SOURCE_CHANGED';
  // Only initial copy freshness is required; independent live work is recorded.
  const sourceTaskSnapshotUnchanged = sourceTasksBefore ? manifestHash(taskManifest(tasks)) === manifestHash(sourceTasksBefore) : null;
  const report = { at: new Date().toISOString(), mode: candidateOnly ? 'candidate-preservation' : 'baseline-candidate-comparison',
    source: candidate, candidateSource: candidate, sourceFingerprint,
    ...(baseline ? { baselineSource: baseline, baselineRevision: baselineSourceFingerprint.revision, baselineSourceFingerprint, baselineSourceUnchanged } : {}),
    candidateSourceUnchanged, passed: !failure && measurements.length === lanes.length && measurements.every(value => value.passed),
    productionTouched: false, sourceReadOnly: true, externalCallsDisabled: true, resourcesRedirected: true,
    sourceTaskSnapshotUnchanged, sourceSnapshotChangesObserved: sourceTaskSnapshotUnchanged === null ? null : !sourceTaskSnapshotUnchanged,
    ...(admission ? { admission: { ...admission, captured: undefined, purpose: 'Read-only quiet snapshot admission; never host-stop permission' } } : {}),
    allBusinessRowsUnchanged: measurements.length === lanes.length && measurements.every(value => value.allBusinessRowsUnchanged),
    taskPackagesUnchanged: measurements.length === lanes.length && measurements.every(value => value.taskPackagesUnchanged), measurements,
    ...(failure ? { failure } : {}) };
  fs.mkdirSync(dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ passed: report.passed, productionTouched: false, allBusinessRowsUnchanged: report.allBusinessRowsUnchanged, taskPackagesUnchanged: report.taskPackagesUnchanged, out }));
  if (!report.passed) process.exitCode = 1;
}
