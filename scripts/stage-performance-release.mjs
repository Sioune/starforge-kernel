import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, copyFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { digest, validateBindings, assertCandidate, assertBaseline, releaseHelperNames, assertHelperHashes } from './performance-release-guard.mjs';
const args = process.argv.slice(2), option = name => { const i = args.indexOf(name); assert(i >= 0 && args[i + 1], `Required ${name}`); return args[i + 1]; };
const revision = option('--revision'), candidate = resolve(option('--candidate')), previous = resolve(option('--base-release'));
const evidence = ['assembly', 'workbench', 'performance', 'startup', 'background'].map(kind => {
  const path = resolve(option(`--${kind}-report`)); return { kind, path, sha256: digest(readFileSync(path)) };
});
const manifest = JSON.parse(readFileSync(join(candidate, 'dist/release-manifest.json'), 'utf8'));
assert.equal(digest(readFileSync(import.meta.filename)), digest(readFileSync(join(candidate, 'scripts/stage-performance-release.mjs'))), 'Stage tool must match the verified candidate');
const config = 'C:/Starforge/shared/service-supervisor.json';
const service = JSON.parse(readFileSync(config, 'utf8'));
assert.equal(resolve(service.node).toLowerCase(), resolve(process.execPath).toLowerCase(), 'Use the verified service Node executable to stage');
assert.equal(resolve(service.cwd).toLowerCase(), resolve('C:/Starforge/current').toLowerCase()); assert.equal(service.port, 8788);
const plan = validateBindings({ schema: 1, revision, baseRevision: option('--base-revision'), candidate, previous,
  current: 'C:/Starforge/current', node: process.execPath, backup: `C:/Starforge/shared/backups/performance-recovery-${revision}`,
  rollback: `C:/Starforge/current-before-performance-recovery-${revision}`, config, configSha256: digest(readFileSync(config)),
  env: 'C:/Starforge/shared/production.env', database: 'C:/Starforge/shared/data/kernel.sqlite',
  tasks: 'C:/Starforge/shared/data/assets/jimeng-browser/tasks', origin: 'http://127.0.0.1:8788', taskName: 'StarforgeKernelProduction',
  sourceFingerprint: manifest.sourceFingerprint, evidence, stagedAt: new Date().toISOString(),
  helperHashes: Object.fromEntries(releaseHelperNames.map(name => [name, digest(readFileSync(join(candidate, 'scripts', name)))])),
});
assertCandidate(plan); assertBaseline(plan); assert(!existsSync(plan.backup), 'Fresh backup directory required'); assert(!existsSync(plan.rollback), 'Fresh rollback junction name required');
mkdirSync(plan.backup);
for (const name of releaseHelperNames) copyFileSync(join(candidate, 'scripts', name), join(plan.backup, name));
assertHelperHashes(plan, plan.backup);
writeFileSync(join(plan.backup, 'plan.json'), JSON.stringify(plan, null, 2), { flag: 'wx' });
console.log(JSON.stringify({ staged: true, published: false, revision, backup: plan.backup, publisher: join(plan.backup, 'publish-performance-release.ps1') }));
