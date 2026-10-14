import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, copyFileSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const arg = name => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
assert.ok(arg('--tasks'), 'Explicit read-only source task directory is required');
const source = resolve(arg('--tasks')), work = mkdtempSync(join(tmpdir(), 'starforge-task-discovery-'));
const directory = join(work, 'private-frozen-tasks'); mkdirSync(directory);
const files = readdirSync(source).filter(name => /^job_[A-Za-z0-9_-]+\.json$/u.test(name));
for (const name of files) copyFileSync(join(source, name), join(directory, name));
const { FileTaskIndex } = await import(pathToFileURL(join(resolve(arg('--root') ?? join(import.meta.dirname, '..')), 'src/performance/file-task-index.ts')).href);
let loads = 0;
const index = new FileTaskIndex(directory, id => { loads++; return JSON.parse(readFileSync(join(directory, id + '.json'), 'utf8')); });
const terminal = ['completed', 'failed', 'cancelled', 'paused', 'awaiting_manual'];
const active = task => Boolean(task.automation?.lease && Date.parse(task.automation.lease.expiresAt) > Date.now()) || !terminal.includes(task.state);
const sample = (fresh, predicate) => { const beforeLoads = loads, start = performance.now(), rows = index.list(fresh, predicate);
  return { ms: +(performance.now() - start).toFixed(3), filesLoaded: loads - beforeLoads, returned: rows.length }; };
const cold = sample(false, active);
const original = Array.from({ length: 4 }, () => sample(true));
const incremental = Array.from({ length: 4 }, () => sample(false, active));
// No admission/submission call is made. Exercise only the still-fresh read path.
const executionFresh = sample(true);
assert.ok(incremental.every(row => row.filesLoaded === 0));
assert.equal(executionFresh.filesLoaded, files.length);
index.close();
const report = { at: new Date().toISOString(), sourceReadOnly: true, privateFrozenCopy: true,
  providerCalls: 0, productionWrites: 0, files: files.length, bytes: files.reduce((n, file) => n + statSync(join(directory, file)).size, 0),
  cold, original, incremental, executionFresh };
const output = resolve(arg('--out') ?? join(work, 'report.json')); writeFileSync(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report)); console.log('Report: ' + output);
