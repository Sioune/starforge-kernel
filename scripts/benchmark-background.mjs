import assert from 'node:assert/strict';
import { DatabaseSync, backup } from 'node:sqlite';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fork } from 'node:child_process';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';

const arg = name => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const delay = ms => new Promise(r => setTimeout(r, ms));
if (process.argv.includes('--child')) {
  process.env.KERNEL_DATA_DIR = arg('--data'); process.env.NODE_ENV = 'test';
  for (const key of ['KERNEL_BACKGROUND_AUTOMATION_ENABLED','KERNEL_DISTRIBUTION_AUTOMATION_ENABLED','KERNEL_JIMENG_AUTO_TAKEOVER']) process.env[key] = '0';
  for (const name of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) {
    childProcess[name] = () => { throw new Error('Diagnostic blocks all subprocesses, including model and browser runners'); };
  }
  syncBuiltinESMExports();
  const root = resolve(arg('--root'));
  const imp = name => import(pathToFileURL(join(root, name)).href);
  const { db } = await imp('src/db.ts');
  // All provider/network operations are stubs; never start server.ts or engine workers.
  const rejectedCalls = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    let result;
    const match = path.match(/^\/api\/jobs\/([^/]+)$/);
    if (match && (!init?.method || init.method === 'GET')) {
      const row = db.prepare('SELECT * FROM jobs WHERE id=?').get(match[1]);
      result = { job: row && { id: row.id, status: row.status,
        output: row.output_json ? JSON.parse(row.output_json) : null,
        error: row.error_json ? JSON.parse(row.error_json) : null } };
    } else if (/\/write-prompt\/codex\/[^/]+$/.test(path)) result = { status: 'running' };
    else { rejectedCalls.push([init?.method ?? 'GET', path]); throw new Error('Diagnostic blocks creation and all external calls'); }
    return Response.json({ ok: true, ...result });
  };
  const { tickEpisodePipelines, getPipelineExecutionSnapshot } = await imp('src/pipeline/episode-pipeline.ts');
  const { tickVideoPromptAudits } = await imp('src/shots/video-prompt-audit.ts');
  const { inspectPropContinuity } = await imp('src/shots/prop-continuity.ts');
  const { performanceSnapshot } = await imp('src/performance/metrics.ts');
  const originalJobs = db.prepare('SELECT COUNT(*) n FROM jobs').get().n;
  const businessHashes = () => Object.fromEntries(db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
    .filter(row => !/revision|cache/iu.test(row.name)).map(row => {
      const primary = db.prepare(`PRAGMA table_info("${row.name}")`).all().filter(column => column.pk).sort((a,b)=>a.pk-b.pk).map(column => `"${column.name}"`);
      const order = primary.length ? primary.join(',') : 'rowid';
      return [row.name, createHash('sha256').update(JSON.stringify(db.prepare(`SELECT * FROM "${row.name}" ORDER BY ${order}`).all())).digest('hex')];
    }));
  const hashesBefore = process.argv.includes('--assert-business-unchanged') ? businessHashes() : undefined;
  const beforePipelines = db.prepare("SELECT episode_id,status FROM episode_pipelines WHERE status='running'").all();
  const results = [];
  const server = createServer((req, res) => {
    db.prepare('SELECT 1').get();
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  process.send?.({ ready: true, port: server.address().port });
  await delay(300);
  const rounds = Math.max(1, Math.min(20, Number(arg('--rounds') ?? 4)));
  const gapMs = Math.max(0, Math.min(10_000, Number(arg('--gap-ms') ?? 250)));
  for (let i = 0; i < rounds; i++) {
    const start = performance.now();
    tickVideoPromptAudits(); await tickEpisodePipelines('http://diagnostic.invalid');
    while (getPipelineExecutionSnapshot().lanes.some(lane => lane.active)) await delay(5);
    results.push(+(performance.now() - start).toFixed(2));
    await delay(gapMs);
  }
  const target = db.prepare("SELECT s.id FROM shots s JOIN episodes e ON e.id=s.episode_id JOIN dramas d ON d.id=e.drama_id WHERE d.title=? AND e.code=? AND s.code=?").get('凤阙九死','E03','SH006');
  const start = performance.now(); const findings = target ? inspectPropContinuity(target.id) : [];
  const propMs = performance.now() - start;
  const jobDelta = db.prepare('SELECT COUNT(*) n FROM jobs').get().n - originalJobs;
  assert.equal(jobDelta, 0, 'diagnostic must not create production-like paid jobs');
  const hashesAfter = hashesBefore ? businessHashes() : undefined;
  const changedBusinessTables = hashesBefore ? Object.keys(hashesBefore).filter(table => hashesAfter[table] !== hashesBefore[table]) : [];
  if (hashesBefore) assert.deepEqual(changedBusinessTables, [], 'passive isolated replay must preserve every original business row');
  process.send?.({ done: true, results, beforePipelines, propMs, propFindings: findings.length,
    rejectedCalls, jobDelta, businessUnchangedVerified: Boolean(hashesBefore), changedBusinessTables, performance: performanceSnapshot() });
  await new Promise(r => server.close(r)); db.close();
} else {
  assert.ok(arg('--db'), 'Explicit --db is required');
  const work = mkdtempSync(join(tmpdir(), 'starforge-background-benchmark-'));
  const live = new DatabaseSync(resolve(arg('--db')), { readOnly: true });
  await backup(live, join(work, 'snapshot.sqlite')); live.close();
  const roots = [...(arg('--baseline-root') ? [['baseline', resolve(arg('--baseline-root'))]] : []),
    ['candidate', resolve(arg('--root') ?? join(import.meta.dirname, '..'))]];
  const report = { at: new Date().toISOString(), work, sourceReadOnly: true, externalCallsStubbed: true, measurements: [] };
  for (const [label, root] of roots) {
    const data = join(work, label); mkdirSync(data); copyFileSync(join(work, 'snapshot.sqlite'), join(data, 'kernel.sqlite'));
    const child = fork(import.meta.filename, ['--child', '--data', data, '--root', root,
      '--rounds', arg('--rounds') ?? '4', '--gap-ms', arg('--gap-ms') ?? '250',
      ...(process.argv.includes('--assert-business-unchanged') ? ['--assert-business-unchanged'] : [])], {
      silent: true, windowsHide: true,
      ...(process.argv.includes('--profile') ? { execArgv: [...process.execArgv,
        '--cpu-prof', `--cpu-prof-dir=${work}`, `--cpu-prof-name=${label}.cpuprofile`] } : {}),
    });
    let done = false, port, stats, errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    const ready = new Promise((resolveReady, reject) => {
      child.on('message', msg => {
        if (msg.ready) { port = msg.port; resolveReady(); }
        if (msg.done) { done = true; stats = msg; }
      });
      child.once('exit', code => { if (!port) reject(new Error(errors || `exit ${code}`)); });
    });
    const exited = new Promise((r, reject) => child.once('exit', code => code === 0 ? r() : reject(new Error(errors || `exit ${code}`))));
    await ready;
    const healthMs = [];
    while (!done) {
      const start = performance.now();
      try { await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(60000) })).text(); healthMs.push(performance.now() - start); }
      catch (e) { if (!done) throw e; }
      await delay(100);
    }
    await exited;
    healthMs.sort((a,b) => a-b);
    const measurement = { label, root, ...stats, health: { samples: healthMs.length,
      p95Ms: healthMs[Math.max(0,Math.ceil(healthMs.length*.95)-1)], maxMs: healthMs.at(-1) } };
    report.measurements.push(measurement); console.log(JSON.stringify(measurement));
  }
  const output = resolve(arg('--out') ?? join(work, 'report.json'));
  writeFileSync(output, JSON.stringify(report, null, 2)); console.log('Report: ' + output);
}
