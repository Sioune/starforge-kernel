import assert from 'node:assert/strict';
import { DatabaseSync, backup } from 'node:sqlite';
import fs, { mkdtempSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';

const arg = name => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
if (process.argv.includes('--child')) {
  process.env.KERNEL_DATA_DIR = arg('--data');
  process.env.NODE_ENV = 'test';
  for (const name of ['KERNEL_BACKGROUND_AUTOMATION_ENABLED','KERNEL_DISTRIBUTION_AUTOMATION_ENABLED','KERNEL_JIMENG_AUTO_TAKEOVER']) process.env[name] = '0';
  globalThis.fetch = () => { throw new Error('Benchmark cannot call external services'); };
  const root = resolve(arg('--root'));
  const { db } = await import(pathToFileURL(join(root, 'src/db.ts')));
  db.exec('PRAGMA query_only=ON');
  let stats;
  const originalPrepare = db.prepare.bind(db);
  db.prepare = sql => {
    const statement = originalPrepare(sql);
    return new Proxy(statement, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (!['get','all','run','iterate'].includes(key)) return typeof value === 'function' ? value.bind(target) : value;
      return (...args) => { if (stats) stats.sql++; return value.apply(target, args); };
    } });
  };
  for (const name of ['mkdirSync', 'readFileSync', 'statSync', 'existsSync', 'readdirSync']) {
    const original = fs[name];
    fs[name] = (...args) => { if (stats) { stats.fs++; if (name === 'mkdirSync') stats.mkdir++; } return original(...args); };
  }
  syncBuiltinESMExports();
  const { api } = await import(pathToFileURL(join(root, 'src/api.ts')));
  const drama = db.prepare("SELECT id FROM dramas WHERE title LIKE '%流放%'").get() ?? db.prepare('SELECT id FROM dramas LIMIT 1').get();
  const routes = [
    ['history300', '/jobs?limit=300'],
    ['completed100', `/jobs?limit=100&scope=completed&dramaId=${drama.id}`],
    ['notification25', '/jobs?limit=25&scope=completed'],
    ['active100', '/jobs?limit=100&scope=active'],
  ];
  const summary = process.argv.includes('--summary');
  const results = [];
  const samples = Number(arg('--samples') || 30);
  for (const [name, path] of routes) {
    const timings = [];
    let first;
    for (let i=0;i<samples;i++) {
      stats = { sql:0, fs:0, mkdir:0 };
      const start = performance.now();
      const response = await api.request(path + (summary ? '&view=summary' : ''));
      const body = await response.text();
      const ms = performance.now() - start;
      assert.equal(response.status, 200, body.slice(0,300));
      timings.push(ms);
      if (i===0) first = { ...stats, bytes:Buffer.byteLength(body), count:JSON.parse(body).jobs.length };
      stats = undefined;
    }
    timings.sort((a,b)=>a-b);
    results.push({name, ...first, samples, medianMs:+timings[Math.floor(samples/2)].toFixed(2), p95Ms:+timings[Math.ceil(samples*0.95)-1].toFixed(2), maxMs:+timings.at(-1).toFixed(2)});
    console.error(`${arg('--label')}: ${name} done`);
  }
  // A lightweight request queued during the synchronous history read measures its spillover.
  const blocking = [];
  for (let i=0;i<10;i++) {
    const start = performance.now();
    const heavy = api.request('/jobs?limit=300' + (summary ? '&view=summary' : '')).then(r=>r.text());
    const light = new Promise(resolveLight => setTimeout(async () => {
      const response = await api.request('/health');
      assert.equal(response.status,200);
      resolveLight(performance.now()-start);
    }, 0));
    await heavy;
    blocking.push(await light);
  }
  blocking.sort((a,b)=>a-b);
  console.log(JSON.stringify({label:arg('--label'),results,healthQueuedBehindHistory:{samples:10,medianMs:+blocking[5].toFixed(2),maxMs:+blocking.at(-1).toFixed(2)}}));
  db.close();
} else {
  const sourcePath = arg('--db');
  const baselineRoot = arg('--baseline-root');
  assert.ok(sourcePath && baselineRoot, 'Explicit --db and --baseline-root are required');
  const workDir = mkdtempSync(join(tmpdir(),'starforge-task-feed-pilot-'));
  const source = new DatabaseSync(resolve(sourcePath), {readOnly:true});
  await backup(source,join(workDir,'snapshot.sqlite'));
  source.close();
  const candidates = [
    ['baseline',resolve(baselineRoot),false],
    ['optimized-full',resolve(import.meta.dirname,'..'),false],
    ['optimized-summary',resolve(import.meta.dirname,'..'),true],
  ];
  const measurements = [];
  for (const [label, root, summary] of candidates) {
    const data = join(workDir,label);
    fs.mkdirSync(data);
    copyFileSync(join(workDir,'snapshot.sqlite'),join(data,'kernel.sqlite'));
    const childArgs = [import.meta.filename,'--child','--data',data,'--root',root,'--label',label,'--samples',arg('--samples') || '30',...(summary?['--summary']:[])];
    const output = await new Promise((resolveChild,reject) => {
      const child = spawn(process.execPath,childArgs,{stdio:['ignore','pipe','inherit'],windowsHide:true});
      let text=''; child.stdout.on('data',chunk=>text+=chunk);
      child.on('error',reject); child.on('exit',code=>code===0?resolveChild(text):reject(new Error(`Benchmark exited ${code}`)));
    });
    const line = output.trim().split('\n').findLast(line=>line.startsWith('{"label":'));
    measurements.push(JSON.parse(line));
    console.log(line);
  }
  const report = {at:new Date().toISOString(),workDir,sourceReadOnly:true,externalCallsDisabled:true,measurements};
  const reportPath=resolve(arg('--out') || join(workDir,'results.json'));
  writeFileSync(reportPath,JSON.stringify(report,null,2)+'\n');
  console.log(`Report: ${reportPath}`);
}
