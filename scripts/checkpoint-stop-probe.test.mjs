import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const guard = resolve(import.meta.dirname, 'performance-release-guard.mjs');
const fixture = (mode, status = 'attention') => {
  const directory = mkdtempSync(join(tmpdir(), 'starforge-checkpoint-probe-test-'));
  const source = join(directory, 'source'), database = join(directory, 'kernel.sqlite');
  for (const name of ['src/pipeline', 'src/shots', 'scripts']) mkdirSync(join(source, name), { recursive: true });
  writeFileSync(join(source, 'package.json'), '{"type":"module"}');
  copyFileSync(join(import.meta.dirname, 'background-isolation.mjs'), join(source, 'scripts/background-isolation.mjs'));
  writeFileSync(join(source, 'src/db.ts'), 'throw new Error("Writable application initializer must never execute");');
  writeFileSync(join(source, 'src/domain.ts'), `import { get } from './db.ts';
    export const getShot=id=>get('SELECT * FROM shots WHERE id=?',id);
    export const selectedAssets=()=>undefined;`);
  writeFileSync(join(source, 'src/shots/scene-continuity.ts'), `export const sceneRelation=()=>({mode:'continuous',ready:false,previousShotId:'predecessor',previousAssetId:null});`);
  writeFileSync(join(source, 'src/pipeline/episode-pipeline.ts'), `
    import { get, run, db, newId } from '../db.ts';
    import fs from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    import { execFileSync } from 'node:child_process';
    import { createHash } from 'node:crypto';
    const control=get('SELECT mode,path FROM probe_control');
    const swallow=work=>{try{work()}catch{}};
    function currentKeyframeRound(){return undefined}
    function keyframeImageLimit(round){return round.imageLimit??2}
    function shotFrontier(){if(control.mode==='caught_frontier_write')swallow(()=>run("UPDATE probe_control SET mode='tampered'"));return 'generate-keyframes'}
    if(control.mode==='caught_network') {try{await fetch('http://127.0.0.1:1/forbidden')}catch{}}
    if(control.mode==='caught_filehandle_write'||control.mode==='caught_filehandle_metadata') {
      const handle=await fs.promises.open(control.path,'r');
      try {try{if(control.mode==='caught_filehandle_write')await handle.writeFile('tampered');else await handle.utimes(1,1)}catch{}}
      finally {await handle.close()}
    }
    function shotCheckpointSignature(shot: { id: string }): string {
      if(control.mode==='caught_run')swallow(()=>run("UPDATE probe_control SET mode='tampered'"));
      if(control.mode==='caught_new_id')swallow(()=>newId('forbidden'));
      if(control.mode==='caught_sql_prepare')swallow(()=>db.prepare("UPDATE probe_control SET mode='tampered'").run());
      if(control.mode==='caught_sql_returning')swallow(()=>db.prepare("WITH v(x) AS (SELECT 1) UPDATE probe_control SET mode='tampered' RETURNING mode").all());
      if(control.mode==='caught_schema')swallow(()=>db.exec('CREATE TABLE IF NOT EXISTS unapproved_schema(id INTEGER)'));
      if(control.mode==='caught_pragma')swallow(()=>db.exec('PRAGMA query_only=OFF'));
      if(control.mode==='caught_fs_write')swallow(()=>fs.writeFileSync(control.path,'tampered'));
      if(control.mode==='caught_fs_metadata')swallow(()=>fs.utimesSync(control.path,1,1));
      if(control.mode==='caught_fs_lutimes')swallow(()=>fs.lutimesSync(control.path,1,1));
      if(control.mode==='caught_other_database')swallow(()=>new DatabaseSync(control.path+'.unauthorized.sqlite'));
      if(control.mode==='caught_subprocess')swallow(()=>execFileSync(process.execPath,['--version']));
      return createHash('sha256').update(fs.readFileSync(control.path)).update(shot.id).digest('hex');
    }`);
  const file = join(directory, 'original-asset.txt'); writeFileSync(file, 'unchanged input asset');
  const db = new DatabaseSync(database);
  try {
    db.exec('CREATE TABLE episode_shot_pipelines(id TEXT PRIMARY KEY,scope_shot_id TEXT,parent_pipeline_id TEXT,run_id TEXT,status TEXT,state_json TEXT); CREATE TABLE episode_pipelines(id TEXT PRIMARY KEY,state_json TEXT,config_json TEXT); CREATE TABLE shots(id TEXT PRIMARY KEY,episodeId TEXT,ord INTEGER); CREATE TABLE probe_control(mode TEXT,path TEXT)');
    db.prepare('INSERT INTO episode_shot_pipelines VALUES(?,?,?,?,?,?)').run('child', 'shot', 'parent', 'run', status, '{}');
    db.prepare('INSERT INTO episode_pipelines VALUES(?,?,?)').run('parent', '{}', '{}');
    db.prepare('INSERT INTO shots VALUES(?,?,?)').run('shot', 'episode', 2);
    db.prepare('INSERT INTO probe_control VALUES(?,?)').run(mode, file);
  } finally { db.close(); }
  return { directory, source, database, file, mode };
};

const runProbe = input => {
  const before = readFileSync(input.file), beforeStat = statSync(input.file);
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', guard, '--checkpoint-probe', input.database, input.source, '["child"]'],
    { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 });
  assert.ifError(result.error);
  let value; try { value = JSON.parse(result.stdout); } catch { assert.fail(`No structured probe receipt: ${result.status} ${result.stderr.slice(-1000)}`); }
  const after = new DatabaseSync(input.database, { readOnly: true });
  try {
    assert.equal(after.prepare('SELECT mode FROM probe_control').get().mode, input.mode, 'Original business row changed');
    assert.equal(after.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='unapproved_schema'").get().n, 0, 'Read-only probe created a schema');
  } finally { after.close(); }
  assert(readFileSync(input.file).equals(before), 'Original file bytes changed');
  assert.equal(statSync(input.file).mtimeMs, beforeStat.mtimeMs, 'Original file metadata changed');
  assert.equal(existsSync(input.file + '.unauthorized.sqlite'), false, 'An unauthorized database was created');
  return { result, value };
};

test('cold checkpoint probe reads the original database without running its writable initializer', () => {
  const input = fixture('read'), { result, value } = runProbe(input);
  assert.equal(result.status, 0, JSON.stringify(value) + result.stderr);
  assert.equal(value.rows.length, 1); assert.equal(value.rows[0].id, 'child');
  assert.match(value.rows[0].signature, /^[a-f0-9]{64}$/);
  assert.equal(value.rows[0].relation.previousShotId, 'predecessor');
  const fact = value.files.find(fact => fact.path === input.file);
  assert(fact, 'Input file facts were not collected');
  assert.equal(fact.sha256, createHash('sha256').update(readFileSync(input.file)).digest('hex'), 'Exact input bytes must be bound');
  assert(Object.values(value.guards).every(count => count === 0));
});

test('running dependencies use the actual frontier reader inside the same read-only boundary', () => {
  const { result, value } = runProbe(fixture('read', 'running'));
  assert.equal(result.status, 0, JSON.stringify(value) + result.stderr);
  assert.equal(value.rows[0].frontier, 'generate-keyframes');
  const refused = runProbe(fixture('caught_frontier_write', 'running'));
  assert.notEqual(refused.result.status, 0);
  assert.equal(refused.value.unknown, true);
});

for (const mode of ['caught_run', 'caught_new_id', 'caught_sql_prepare', 'caught_sql_returning', 'caught_schema', 'caught_pragma',
  'caught_fs_write', 'caught_fs_metadata', 'caught_fs_lutimes', 'caught_filehandle_write', 'caught_filehandle_metadata',
  'caught_other_database', 'caught_network', 'caught_subprocess']) {
  test(`a reader that catches a forbidden operation still cannot qualify idle: ${mode}`, () => {
    const { result, value } = runProbe(fixture(mode));
    assert.notEqual(result.status, 0, 'A swallowed refusal was reported as a successful signature');
    assert.equal(value.unknown, true);
  });
}
