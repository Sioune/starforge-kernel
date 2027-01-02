import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync, backup } from 'node:sqlite';
import { readFileSync, writeFileSync, readdirSync, existsSync, realpathSync, lstatSync, mkdirSync, copyFileSync } from 'node:fs';
import { join, resolve, dirname, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { releaseSourceFingerprint } from './release-source-fingerprint.mjs';

export const digest = value => createHash('sha256').update(value).digest('hex');
export const releaseHelperNames = ['performance-release-guard.mjs', 'release-source-fingerprint.mjs', 'publish-performance-release.ps1', 'final-api-stop.ps1', 'tcp-listener-owners.ps1'];
export function assertHelperHashes(plan, directory) {
  for (const name of releaseHelperNames) assert.equal(digest(readFileSync(join(directory, name))), plan.helperHashes[name], 'Verified publisher helper changed: ' + name);
}
const canonical = value => win32.normalize(value).replace(/[\\/]+$/u, '').toLowerCase();
const activeFinalWriters = new WeakMap();
const idleQualificationFiles = new WeakMap();
const knownEmptySchemaMigrations = new Set(['shot_asset_ref_exclusions', 'blind_audience_reviews',
  'drama_director_modes', 'episode_causality_plans', 'episode_previs_manuals', 'episode_series_briefs']);
function fileFact(path) {
  const absolute = resolve(path);
  try {
    const link = fs.lstatSync(absolute), stat = fs.statSync(absolute);
    assert(!stat.isFile() || stat.size <= 64 * 1024 * 1024, 'Qualification file is too large');
    return { path: absolute, real: fs.realpathSync(absolute), size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs,
      ino: stat.ino, dev: stat.dev, mode: stat.mode, link: link.isSymbolicLink(), ...(stat.isFile() ? { sha256: digest(fs.readFileSync(absolute)) } : {}) };
  } catch (error) {
    if (error.code === 'ENOENT') return { path: absolute, missing: true };
    throw error;
  }
}
function sameFileFacts(facts) { return Array.isArray(facts) && facts.every(value => JSON.stringify(fileFact(value.path)) === JSON.stringify(value)); }
function readerRevision(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE name IN ('scheduling_input_revision','recovery_input_revision')").all();
  if (names.length !== 2) return null;
  return JSON.stringify([db.prepare('SELECT version FROM scheduling_input_revision WHERE id=1').get()?.version,
    db.prepare('SELECT version FROM recovery_input_revision WHERE id=1').get()?.version]);
}

/** A cold probe imports the actual scheduling readers with a read-only db shim.
 * Its only database transaction is BEGIN, never the application's initializer. */
export async function checkpointReadOnlyProbe(database, source, ids) {
  const started = Date.now(), directory = fs.mkdtempSync(join(tmpdir(), 'starforge-stop-reader-'));
  const native = new DatabaseSync(database, { readOnly: true }); native.exec('PRAGMA query_only=ON; BEGIN');
  let deniedOperations = 0;
  const deny = () => { deniedOperations++; throw new Error('READ_ONLY_STOP_PROBE_REFUSED'); };
  const statement = sql => {
    try {
    if (!/^\s*(?:SELECT|WITH)\b/iu.test(sql)) deny();
    return new Proxy(native.prepare(sql), { get(target, key) {
      if (key === 'run') return deny;
      const value = Reflect.get(target, key, target); return typeof value === 'function' ? (...args) => {
        try { return value.apply(target, args); } catch (error) { deniedOperations++; throw error; }
      } : value;
    } });
    } catch (error) { deniedOperations++; throw error; }
  };
  const existingSchema = sql => {
    const normalize = value => value.replace(/\bIF\s+NOT\s+EXISTS\s+/giu, '').replace(/\s+/gu, ' ').trim().replace(/;$/u, '');
    const statements = sql.split(';').map(value => value.trim()).filter(Boolean);
    assert(statements.length > 0);
    for (const part of statements) {
      const match = /^CREATE\s+(TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\s+([A-Za-z0-9_]+)\b/iu.exec(part);
      assert(match, 'No schema initialization or mutation in a stop probe');
      const existing = native.prepare('SELECT sql FROM sqlite_master WHERE type=? AND name=?').get(match[1].toLowerCase(), match[2]);
      assert(existing && normalize(existing.sql) === normalize(part), 'Only already identical schema declarations may be observed');
    }
  };
  const readDb = new Proxy(native, { get(target, key) {
    if (key === 'prepare') return statement;
    if (key === 'exec') return sql => { try { return existingSchema(sql); } catch (error) { deniedOperations++; throw error; } };
    if (['open', 'close', 'loadExtension', 'enableLoadExtension', 'createSession', 'applyChangeset'].includes(key)) return deny;
    const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;
  } });
  const data = dirname(database), code = realpathSync(source), dbUrl = pathToFileURL(join(code, 'src/db.ts')).href;
  const pipelineUrl = pathToFileURL(join(code, 'src/pipeline/episode-pipeline.ts')).href;
  const { installBackgroundIsolation } = await import(pathToFileURL(join(code, 'scripts/background-isolation.mjs')).href);
  const boundary = installBackgroundIsolation(directory);
  const sqlite = globalThis[Symbol.for('starforge.background-isolation.sqlite')];
  sqlite.DatabaseSync = class { constructor() { deny(); } }; sqlite.backup = deny;
  // The production readers may read original asset files; no write, including
  // a private write or writable descriptor, is permitted in this probe.
  for (const name of ['writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'rm', 'rmdir', 'unlink', 'rename', 'copyFile', 'cp', 'truncate',
    'chmod', 'chown', 'utimes', 'lchmod', 'lchown', 'lutimes', 'link', 'symlink', 'createWriteStream', 'write', 'writev', 'ftruncate', 'fchmod', 'fchown', 'futimes']) {
    if (typeof fs[name] === 'function') fs[name] = deny;
    if (typeof fs[name + 'Sync'] === 'function') fs[name + 'Sync'] = deny;
    if (typeof fs.promises[name] === 'function') fs.promises[name] = deny;
  }
  // Import-time directory declarations may only observe an existing directory.
  // Never call the original mkdir, even for a recursive/no-op request.
  fs.mkdirSync = (path, options) => { try { if (options?.recursive === true && fs.statSync(path).isDirectory()) return; deny(); }
    catch (error) { deniedOperations++; throw error; } };
  fs.promises.mkdir = async (path, options) => fs.mkdirSync(path, options);
  for (const name of ['open', 'openSync']) {
    const open = fs[name]; fs[name] = (path, flags, ...args) => { if (flags !== 'r' && flags !== 0) deny(); return open(path, flags, ...args); };
  }
  const open = fs.promises.open; fs.promises.open = async (path, flags, ...args) => {
    if (flags !== 'r' && flags !== 0) deny(); const handle = await open(path, flags, ...args);
    for (const name of ['appendFile', 'chmod', 'chown', 'truncate', 'utimes', 'write', 'writeFile', 'writev', 'createWriteStream']) handle[name] = deny;
    return handle;
  };
  let collecting = false; const facts = new Map(), originalStat = fs.statSync,
    originalLstat = fs.lstatSync, originalRealpath = fs.realpathSync, originalRead = fs.readFileSync;
  const remember = path => {
    if (!collecting || typeof path !== 'string') return;
    const absolute = resolve(path); if (facts.has(absolute)) return;
    try { const link = originalLstat(absolute), stat = originalStat(absolute);
      if (stat.isFile() && stat.size > 64 * 1024 * 1024) deny();
      facts.set(absolute, { path: absolute, real: originalRealpath(absolute), size: stat.size, mtime: stat.mtimeMs,
        ctime: stat.ctimeMs, ino: stat.ino, dev: stat.dev, mode: stat.mode, link: link.isSymbolicLink(),
        ...(stat.isFile() ? { sha256: digest(originalRead(absolute)) } : {}) });
    } catch (error) { if (error.code !== 'ENOENT') throw error; facts.set(absolute, { path: absolute, missing: true }); }
  };
  for (const name of ['existsSync', 'statSync', 'lstatSync', 'realpathSync', 'readFileSync']) {
    const read = fs[name]; fs[name] = (path, ...args) => {
      try { remember(path); return read(path, ...args); } catch (error) { deniedOperations++; throw error; }
    };
  }
  syncBuiltinESMExports();
  const key = 'starforge.stop-reader.db'; globalThis[Symbol.for(key)] = readDb;
  globalThis[Symbol.for('starforge.stop-reader.deny')] = deny;
  const shim = `export const db=globalThis[Symbol.for(${JSON.stringify(key)})];
    export const ROOT=${JSON.stringify(code)},DATA_DIR=${JSON.stringify(data)},ASSET_DIR=${JSON.stringify(join(data, 'assets'))},PROJECTS_DIR=${JSON.stringify(join(data, 'projects'))};
    export const all=(sql,...params)=>db.prepare(sql).all(...params),get=(sql,...params)=>db.prepare(sql).get(...params);
    export const toJson=JSON.stringify,fromJson=(text,fallback)=>{try{return text?JSON.parse(text):fallback}catch{return fallback}};
    export const withReadContext=work=>work(),withRequestReads=work=>work(),requestMemo=(key,work)=>work();
    export const databaseVersion=()=>"readonly",nowIso=()=>new Date().toISOString();
    const deny=globalThis[Symbol.for("starforge.stop-reader.deny")];
    export const run=deny,newId=deny,ensureProjectDirectories=deny,backfillProjectOwnership=deny,backfillJobsProjectOwnership=deny;
    export const projectDataDir=id=>DATA_DIR+"/projects/"+id,projectAssetDir=id=>projectDataDir(id)+"/assets";`;
  registerHooks({ load(url, context, next) {
    if (url === dbUrl) return { format: 'module', source: shim, shortCircuit: true };
    const loaded = next(url, context);
    if (url === pipelineUrl) return { ...loaded, source: (typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8')) + '\nexport { shotCheckpointSignature as __stopSignature,currentKeyframeRound as __stopRound,keyframeImageLimit as __stopLimit,shotFrontier as __stopFrontier };\n' };
    return loaded;
  } });
  try {
    const domain = await import(pathToFileURL(join(code, 'src/domain.ts')).href);
    const pipeline = await import(pipelineUrl);
    const { sceneRelation } = await import(pathToFileURL(join(code, 'src/shots/scene-continuity.ts')).href);
    collecting = true;
    const rows = [], pending = [...ids], seen = new Set();
    for (const id of pending) {
      if (seen.has(id)) continue; seen.add(id); assert(seen.size <= 64, 'Bounded dependency graph only');
      const child = native.prepare('SELECT id,parent_pipeline_id,run_id,status,state_json,scope_shot_id FROM episode_shot_pipelines WHERE id=?').get(id);
      const shot = child && domain.getShot(child.scope_shot_id);
      if (!shot) { rows.push({ id, unknown: true }); continue; }
      const relation = sceneRelation(shot.id);
      const state = JSON.parse(child.state_json), saved = state.keyframeRounds?.[shot.id]?.at(-1), round = pipeline.__stopRound(state, shot.id);
      const parent = native.prepare('SELECT * FROM episode_pipelines WHERE id=?').get(child.parent_pipeline_id);
      rows.push({ id, signature: pipeline.__stopSignature(shot), shotId: shot.id, episodeId: shot.episodeId, ord: shot.ord,
        ...(child.status === 'running' && parent ? { frontier: pipeline.__stopFrontier(parent, shot, state) } : {}),
        selectedVideo: Boolean(domain.selectedAssets(shot.id, 'video')), relation: relation && {
          mode: relation.mode, ready: relation.ready, previousShotId: relation.previousShotId, previousAssetId: relation.previousAssetId },
        ...(saved && round ? { savedImageLimit: saved.imageLimit ?? 2, liveImageLimit: pipeline.__stopLimit(round) } : {}) });
      if (child.status === 'running' && relation?.mode === 'continuous' && !relation.ready && relation.previousShotId) {
        const prior = native.prepare('SELECT id FROM episode_shot_pipelines WHERE parent_pipeline_id=? AND run_id=? AND scope_shot_id=?').get(child.parent_pipeline_id, child.run_id, relation.previousShotId);
        if (prior) pending.push(prior.id);
      }
    }
    collecting = false;
    assert(Object.values(boundary.counts).every(value => value === 0), 'Read-only probe boundary must remain zero');
    assert.equal(deniedOperations, 0, 'Caught read/write failures invalidate qualification');
    return { rows, files: [...facts.values()], revision: readerRevision(native), elapsedMs: Date.now() - started, guards: { ...boundary.counts, deniedOperations } };
  } finally { native.exec('ROLLBACK'); native.close(); }
}

function currentCheckpointFacts(plan, ids) {
  if (!ids.length || !plan.previous) return undefined;
  const environment = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP']) if (process.env[key]) environment[key] = process.env[key];
  const observedSource = plan.current && existsSync(plan.current) ? realpathSync(plan.current) : plan.previous;
  const result = spawnSync(process.execPath, [import.meta.filename, '--checkpoint-probe', plan.database, observedSource, JSON.stringify(ids)],
    { encoding: 'utf8', windowsHide: true, timeout: 2500, maxBuffer: 1024 * 1024, env: environment });
  if (result.status !== 0) return undefined;
  const value = (() => { try { return JSON.parse(result.stdout); } catch { return null; } })();
  return value && Array.isArray(value.rows) && value.rows.length <= 64 && ids.every(id => value.rows.filter(row => row.id === id && !row.unknown).length === 1)
    && value.guards?.deniedOperations === 0 && Object.keys(value.guards).length >= 7
    && Object.values(value.guards).every(count => count === 0) && sameFileFacts(value.files) ? value : undefined;
}
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value);
export function validateBindings(plan) {
  assert.equal(plan.schema, 1); assert(sha(plan.revision) && sha(plan.baseRevision)); assert.notEqual(plan.revision, plan.baseRevision);
  assert.equal(canonical(plan.current), canonical('C:/Starforge/current'));
  assert.equal(canonical(plan.backup), canonical(`C:/Starforge/shared/backups/performance-recovery-${plan.revision}`));
  assert.equal(canonical(plan.rollback), canonical(`C:/Starforge/current-before-performance-recovery-${plan.revision}`));
  for (const key of ['candidate', 'previous']) {
    assert.equal(canonical(win32.dirname(plan[key])), canonical('C:/Starforge/releases'));
    assert(/^[a-zA-Z0-9_-]+$/u.test(win32.basename(plan[key]))); assert(!['.', '..'].includes(win32.basename(plan[key])));
  }
  assert.notEqual(canonical(plan.candidate), canonical(plan.previous));
  assert.equal(canonical(plan.env), canonical('C:/Starforge/shared/production.env'));
  assert.equal(canonical(plan.config), canonical('C:/Starforge/shared/service-supervisor.json'));
  assert(/^[a-f0-9]{64}$/u.test(plan.configSha256));
  assert.equal(canonical(plan.database), canonical('C:/Starforge/shared/data/kernel.sqlite'));
  assert.equal(canonical(plan.tasks), canonical('C:/Starforge/shared/data/assets/jimeng-browser/tasks'));
  assert.equal(plan.origin, 'http://127.0.0.1:8788'); assert.equal(plan.taskName, 'StarforgeKernelProduction');
  assert(win32.isAbsolute(plan.node) && /(?:^|[\\/])node\.exe$/iu.test(plan.node));
  assert.equal(plan.sourceFingerprint.revision, plan.revision); assert.equal(plan.sourceFingerprint.algorithm, 'sha256');
  assert(/^[a-f0-9]{64}$/u.test(plan.sourceFingerprint.digest)); assert(plan.sourceFingerprint.files > 0);
  assert.deepEqual(Object.keys(plan.helperHashes).sort(), releaseHelperNames.slice().sort());
  assert(Object.values(plan.helperHashes).every(value => /^[a-f0-9]{64}$/u.test(value)));
  return plan;
}
const flags = ['KERNEL_BACKGROUND_AUTOMATION_ENABLED', 'KERNEL_DISTRIBUTION_AUTOMATION_ENABLED', 'KERNEL_JIMENG_AUTO_TAKEOVER'];
export function disabledEnvironment(bytes) {
  const text = bytes.toString('utf8'); assert(Buffer.from(text, 'utf8').equals(bytes), 'Production environment must be losslessly UTF-8');
  const originalFlags = {};
  for (const key of flags) {
    const matches = [...text.matchAll(new RegExp(`^(?:\\uFEFF)?${key}=([01])\\r?$`, 'gm'))];
    assert.equal(matches.length, 1, 'Exactly one explicit value for each automation flag required'); originalFlags[key] = matches[0][1] === '1';
  }
  const disabled = text.replace(/^(\uFEFF?)(KERNEL_(?:BACKGROUND_AUTOMATION_ENABLED|DISTRIBUTION_AUTOMATION_ENABLED|JIMENG_AUTO_TAKEOVER))=([01])(?=\r?$)/gm, '$1$2=0');
  return { bytes: Buffer.from(disabled, 'utf8'), originalFlags };
}
export function disableEnvironmentFiles(env, directory, write = writeFileSync) {
  const original = readFileSync(env), target = join(directory, 'production.env'), disabled = disabledEnvironment(original);
  if (existsSync(target)) assert(readFileSync(target).equals(original), 'Original environment changed while waiting');
  else write(target, original, { flag: 'wx' });
  write(join(directory, 'original-flags.json'), JSON.stringify(disabled.originalFlags));
  write(join(directory, 'environment-change-intent.json'), JSON.stringify({ status: 'pending', originalSha256: digest(original), disabledSha256: digest(disabled.bytes) }));
  // The write intent and original bytes exist before the only production write.
  write(env, disabled.bytes);
}
export function environmentChangePending(directory) {
  const file = join(directory, 'environment-change-intent.json'); if (!existsSync(file)) return false;
  const intent = JSON.parse(readFileSync(file, 'utf8'));
  assert(['pending', 'restoring', 'restored'].includes(intent.status), 'Unknown environment change intent');
  return intent.status !== 'restored';
}
export function restoreEnvironmentFiles(env, directory) {
  const original = readFileSync(join(directory, 'production.env')), intent = join(directory, 'environment-change-intent.json');
  if (!existsSync(intent)) { assert(readFileSync(env).equals(original), 'No proven environment change intent'); return { restored: false, unchanged: true }; }
  const proof = JSON.parse(readFileSync(intent, 'utf8'));
  assert.equal(digest(original), proof.originalSha256, 'Original environment backup changed');
  assert(['pending', 'restoring', 'restored'].includes(proof.status), 'Unknown environment change intent');
  // A consumed intent never authorizes another write. In particular, another
  // user may change the environment during the next natural idle wait.
  if (proof.status === 'restored') return { restored: false, unchanged: true, reason: 'no_pending_change' };
  const current = readFileSync(env), disabled = disabledEnvironment(original).bytes;
  assert.equal(digest(disabled), proof.disabledSha256, 'Maintenance byte target changed');
  const partial = target => current.length < target.length && current.equals(target.subarray(0, current.length));
  assert(current.equals(original) || current.equals(disabled) || partial(disabled) || proof.status === 'restoring' && partial(original),
    'Current environment changed outside the proven maintenance write; preserving external bytes');
  writeFileSync(intent, JSON.stringify({ ...proof, status: 'restoring' }));
  if (!current.equals(original)) { writeFileSync(env, original); assert(readFileSync(env).equals(original)); }
  writeFileSync(intent, JSON.stringify({ ...proof, status: 'restored' }));
  return { restored: true, unchanged: current.equals(original) };
}
export function parkedOwner(job, owner, parent, child) {
  const parked = ['attention', 'paused', 'completed', 'cancelled', 'awaiting_keyframe_review'];
  return Boolean(owner?.pipelineId && owner.runId && owner.shotNodeId && job.target_type === 'shot'
    && parent?.id === owner.pipelineId && parent.run_id === owner.runId && parked.includes(parent.status) && !parent.active_job_id
    && child?.id === owner.shotNodeId && child.parent_pipeline_id === owner.pipelineId && child.run_id === owner.runId
    && child.scope_shot_id === job.target_id && parked.includes(child.status) && !child.active_job_id);
}
export function hasSubmissionEvidence(job, task) {
  return Boolean(task?.submissionAttempt || task?.submittedAt || task?.boundRecord || task?.resultPath || task?.resultSource
    || task?.remoteMediaUrl || task?.resultDetectedAt || task?.resultCollectionStartedAt || task?.remoteUrl
    || ['submitted', 'conversation_renamed', 'result_watch_installed', 'result_detected', 'result_collected'].includes(task?.automation?.checkpoint)
    || ['submitted', 'awaiting_collection', 'collecting_result', 'completed'].includes(task?.state)
    || (Number(job.cost_micros) > 0) || job.output_json && job.output_json !== 'null' && job.output_json !== '{}');
}
export function dormantVideo(job, task, profile, owner, parent, child, now = Date.now()) {
  const expiry = task?.automation?.lease?.expiresAt;
  return Boolean(job.capability === 'video' && job.status === 'running' && job.remote_task_id === job.id
    && profile?.adapter === 'jimeng-browser' && task?.id === job.id && task.jobId === job.id
    && !hasSubmissionEvidence(job, task) && (!task?.automation?.lease || Number.isFinite(Date.parse(expiry)) && Date.parse(expiry) <= now)
    && ['task_created', 'page_opened', 'model_selected', 'references_uploaded', 'prompt_filled'].includes(task?.automation?.checkpoint)
    && ['awaiting_browser', 'paused', 'cancelled', 'awaiting_manual', 'awaiting_confirmation', 'auto_confirming', 'blocked_interference'].includes(task.state)
    && parkedOwner(job, owner, parent, child));
}
export function assertTwoIdle(first, second, now = Date.now()) {
  assert(first.idle && second.idle, 'Two naturally idle observations required');
  const a = Date.parse(first.at), b = Date.parse(second.at);
  assert(Number.isFinite(a) && Number.isFinite(b) && b - a >= 2000 && b - a <= 15000, 'Idle observations must be distinct and recent');
  assert(now - b >= 0 && now - b <= 5000, 'Last idle proof expired');
  assert.equal(first.baseRevision, second.baseRevision); assert.equal(first.previous, second.previous);
  assert.equal(first.observedRelease, second.observedRelease); assert.equal(first.observedRevision, second.observedRevision);
}
export function taskPackageActive(task, linkedJob, provenDormant, now = Date.now()) {
  if (!task || typeof task.id !== 'string' || typeof task.state !== 'string') return true;
  const lease = task.automation?.lease;
  if (lease && (!Number.isFinite(Date.parse(lease.expiresAt)) || Date.parse(lease.expiresAt) > now)) return true;
  if (['completed', 'failed', 'cancelled', 'paused', 'awaiting_manual'].includes(task.state)) return false;
  if (provenDormant && linkedJob?.id === task.id && task.jobId === task.id && !hasSubmissionEvidence(linkedJob, task)) return false;
  return true;
}
export function expiredUnownedText(row, now = Date.now()) {
  return row.status === 'queued' && row.attempt === 0
    && ['owner_id', 'process_id', 'process_token', 'lease_id', 'started_at', 'heartbeat_at', 'execution_deadline_at', 'adapter_settled_at'].every(key => Object.hasOwn(row, key) && row[key] === null)
    && Number.isFinite(row.queue_deadline_at) && row.queue_deadline_at > 0 && row.queue_deadline_at <= now
    && Number.isFinite(row.deadline_at) && row.deadline_at > 0 && row.deadline_at <= now;
}
export function leaseOwnerAlive(pid, probe = value => process.kill(value, 0)) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try { probe(pid); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
function sealedAttentionShotStop(child, parent, job, evidence) {
  // These exact asset inventory outcomes await a decision. Other attention
  // codes can reopen automatically and need their own positive proof.
  const proof = evidence.qualification;
  if (!proof || proof.unknown || proof.id !== child.id || proof.shotId !== child.scope_shot_id || proof.episodeId !== child.episode_id
    || proof.selectedVideo !== false || proof.signature !== child.blocked_input_signature
    || parent.execution_mode !== 'keyframe-gated' || parent.run_scope !== 'production'
    || parent.stage !== 'prepare-assets' || parent.shot_scheduler_version !== 1
    || child.status !== 'attention' || child.stage !== 'prepare-assets'
    || child.active_action !== 'asset-discovery' || child.discovery_purpose !== 'inventory'
    || !/^[a-f0-9]{64}$/u.test(child.blocked_input_signature ?? '')
    || child.automatic_recovery_pending !== 0 || child.unresolved_issue_count !== 1 || child.sealed_decision_count !== 1
    || !job || job.id !== child.active_job_id || job.capability !== 'text' || job.cost_micros !== 0
    || ![null, ''].includes(job.remote_task_id) || job.target_type !== 'shot' || job.target_id !== child.scope_shot_id) return false;
  const expectedStatus = { ASSET_DISCOVERY_FAILED: 'cancelled', ASSET_DISCOVERY_STORY_CONFLICT: 'succeeded' }[child.error_code];
  if (!expectedStatus || job.status !== expectedStatus) return false;
  if (child.error_code === 'ASSET_DISCOVERY_STORY_CONFLICT' && child.discovery_proposal_type !== 'object') return false;
  const owner = parse(job.input_json)?.options?.pipelineOwner;
  if (owner?.pipelineId !== parent.id || owner.runId !== child.run_id || owner.shotNodeId !== child.id) return false;
  const times = [parent.started_at, child.created_at, job.created_at, job.finished_at, child.updated_at, parent.updated_at];
  if (times.some(value => typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
    || times.some((value, index) => index > 0 && Date.parse(value) < Date.parse(times[index - 1]))) return false;
  // A returned/changed successful receipt is an automatic wake-up condition.
  // Match the same receipt sealed when this original checkpoint was blocked.
  const output = parse(job.output_json), error = parse(job.error_json);
  if (job.status === 'succeeded' && output?.kind !== 'text') return false;
  if (child.blocked_job_id !== job.id || child.blocked_receipt_signature !== digest(JSON.stringify([job.status, job.finished_at, output, error]))) return false;
  const refs = [], known = value => typeof value === 'string' && value.length > 0;
  // An appearance plan or mounted audit can be a retained completed ancestor,
  // rather than new work. Never infer that from the object's presence alone.
  if (child.appearance_type === 'object') {
    if (child.appearance_plan_type !== 'object' || !known(child.appearance_proposal_job_id) || child.mounted_audit_job_id !== null) return false;
    refs.push(child.appearance_proposal_job_id);
  } else if (child.appearance_type !== null || child.appearance_proposal_job_id !== null) return false;
  if (child.mounted_audit_job_id !== null) {
    if (!known(child.mounted_audit_job_id) || child.discovery_proposal_type !== 'object') return false;
    refs.push(child.mounted_audit_job_id);
  }
  if (!Array.isArray(evidence.attentionReceipts) || evidence.attentionReceipts.length !== refs.length) return false;
  return refs.every(id => {
    const prior = evidence.attentionReceipts.find(receipt => receipt?.id === id), priorOwner = parse(prior?.input_json)?.options?.pipelineOwner;
    if (!prior || prior.status !== 'succeeded' || prior.capability !== 'text' || prior.cost_micros !== 0 || ![null, ''].includes(prior.remote_task_id)
      || prior.target_type !== 'shot' || prior.target_id !== child.scope_shot_id || parse(prior.output_json)?.kind !== 'text'
      || priorOwner?.pipelineId !== parent.id || priorOwner.runId !== child.run_id || priorOwner.shotNodeId !== child.id) return false;
    const created = Date.parse(prior.created_at), finished = Date.parse(prior.finished_at);
    return Number.isFinite(created) && Number.isFinite(finished) && created >= Date.parse(child.created_at)
      && created <= finished && finished <= Date.parse(job.created_at);
  });
}
function closedCheckpointDecision(child, parent, job, evidence) {
  const state = parse(child.qualification_state_json), proof = evidence.qualification;
  if (parent.execution_mode !== 'keyframe-gated' || parent.run_scope !== 'production' || parent.shot_scheduler_version !== 1
    || child.status !== 'attention' || !state || !proof || proof.unknown || proof.selectedVideo !== false
    || proof.id !== child.id || proof.shotId !== child.scope_shot_id || proof.episodeId !== child.episode_id
    || proof.signature !== child.blocked_input_signature || !/^[a-f0-9]{64}$/u.test(proof.signature ?? '')
    || state.activeRecoveryKey || state.independentAssetPreparation || state.assetRepair || state.keyframeRemediationJob
    || state.videoPromptTransportRetry || state.assetDiscoveryScopeRepair || state.episodeCancellation || state.manualShotHold) return false;
  const key = `${child.stage}:${child.scope_shot_id}:blocked`, issues = state.recoveryIssues;
  const current = issues && !Array.isArray(issues) && issues[key];
  const checkpointTimes = [parent.started_at, child.created_at, child.updated_at, parent.updated_at];
  if (checkpointTimes.some(value => typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
    || checkpointTimes.some((value, index) => index > 0 && Date.parse(value) < Date.parse(checkpointTimes[index - 1]))) return false;
  if (!current || current.key !== key || current.runId !== child.run_id || current.code !== child.error_code
    || current.status !== 'needs_decision' || current.nextCheckAt != null || current.inputVersion !== proof.signature
    || !Number.isFinite(Date.parse(current.updatedAt)) || Date.parse(current.updatedAt) > Date.parse(child.updated_at)) return false;
  for (const [name, issue] of Object.entries(issues)) {
    if (!issue || typeof issue !== 'object' || Array.isArray(issue)) return false;
    if (name === key || issue.status === 'resolved') continue;
    // This exact old malformed-inventory timer cannot dispatch: it is not the
    // active recovery and its own finite output-repair chain is already exhausted.
    const repair = state.assetDiscovery?.outputRepair;
    if (child.error_code !== 'ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED' || name !== `${child.stage}:asset-discovery:${child.scope_shot_id}`
      || issue.key !== name || issue.runId !== child.run_id || issue.code !== 'ASSET_DISCOVERY_INVALID' || issue.status !== 'waiting_provider'
      || issue.inputVersion !== state.assetDiscovery?.input?.inputSignature || !Number.isFinite(Date.parse(issue.updatedAt))
      || !Number.isFinite(Date.parse(issue.nextCheckAt)) || Date.parse(issue.nextCheckAt) > Date.parse(current.updatedAt)
      || Date.parse(issue.updatedAt) >= Date.parse(current.updatedAt) || repair?.attempt !== 3) return false;
  }
  const failures = state.assetPreparationFailures ?? {};
  if (Array.isArray(failures) || typeof failures !== 'object') return false;
  for (const [id, failure] of Object.entries(failures)) {
    if (!failure || typeof failure !== 'object' || Array.isArray(failure)) return false;
    if (Number.isFinite(Date.parse(failure.recoveredAt)) && failure.result === 'approved-asset-present'
      && Date.parse(failure.recoveredAt) >= Date.parse(failure.failedAt) && Date.parse(failure.recoveredAt) <= Date.parse(child.updated_at)) continue;
    if (child.error_code !== 'ASSET_BRIEF_REVIEW_FAILED' || id !== state.activeTargetId || failure.code !== child.error_code
      || failure.action !== 'asset-brief' || failure.jobId !== child.active_job_id
      || !/^[a-f0-9]{64}$/u.test(failure.inputVersion ?? '') || !Number.isFinite(Date.parse(failure.failedAt))
      || Date.parse(failure.failedAt) > Date.parse(child.updated_at)) return false;
  }
  if (child.error_code === 'KEYFRAME_IMAGE_ROUND_EXHAUSTED') return child.stage === 'generate-keyframes'
    && !child.active_job_id && !state.activeAction && Number.isSafeInteger(proof.savedImageLimit)
    && Number.isSafeInteger(proof.liveImageLimit) && proof.liveImageLimit > 0 && proof.savedImageLimit >= proof.liveImageLimit;
  if (!job || job.id !== child.active_job_id || job.status !== 'succeeded' || job.capability !== 'text' || job.cost_micros !== 0
    || ![null, ''].includes(job.remote_task_id) || parse(job.output_json)?.kind !== 'text') return false;
  const owner = parse(job.input_json)?.options?.pipelineOwner;
  if (owner?.pipelineId !== parent.id || owner.runId !== child.run_id || owner.shotNodeId !== child.id
    || state.blockedJobReceipt?.jobId !== job.id
    || state.blockedJobReceipt.signature !== digest(JSON.stringify([job.status, job.finished_at, parse(job.output_json), parse(job.error_json)]))) return false;
  const times = [parent.started_at, child.created_at, job.created_at, job.finished_at, child.updated_at, parent.updated_at];
  if (times.some(value => typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
    || times.some((value, index) => index > 0 && Date.parse(value) < Date.parse(times[index - 1]))) return false;
  if (child.error_code === 'ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED') {
    const pending = state.assetDiscovery, repair = pending?.outputRepair;
    return child.stage === 'generate-keyframes' && parent.stage === child.stage && state.activeAction === 'asset-discovery'
      && job.target_type === 'shot' && job.target_id === child.scope_shot_id && pending?.input?.shotId === child.scope_shot_id
      && pending.input.purpose === 'inventory' && !pending.proposal && !pending.appearance && !pending.reconciliation && !pending.input.formal
      && repair?.attempt === 3 && repair.inputSignature === pending.input.inputSignature && repair.sourceJobId === job.id;
  }
  if (child.error_code !== 'ASSET_BRIEF_REVIEW_FAILED' || child.stage !== 'prepare-assets' || parent.stage !== child.stage || state.activeAction !== 'asset-brief'
    || state.assetDiscovery || job.target_type !== 'asset-item' || job.target_id !== state.activeTargetId || !failures[state.activeTargetId]) return false;
  const attempt = state.retryAttempts?.[`prepare-assets:asset-brief:${state.activeTargetId}`];
  return attempt?.attempts === 3 && attempt.code === child.error_code && attempt.targetId === state.activeTargetId;
}
function blockedCheckpointDependency(child, parent, evidence, visited) {
  const state = parse(child.qualification_state_json), proof = evidence.qualification;
  if (parent.execution_mode !== 'keyframe-gated' || parent.run_scope !== 'production' || parent.shot_scheduler_version !== 1
    || child.status !== 'running' || child.stage !== 'generate-keyframes' || child.active_job_id || child.error_code
    || !state || state.activeAction || state.activeRecoveryKey || state.assetDiscovery || state.independentAssetPreparation
    || state.assetRepair || state.assetDiscoveryScopeRepair || state.keyframeRemediationJob || state.videoPromptTransportRetry || state.episodeCancellation || state.manualShotHold
    || !proof || proof.id !== child.id || proof.shotId !== child.scope_shot_id || proof.episodeId !== child.episode_id
    || proof.selectedVideo !== false || proof.frontier !== 'generate-keyframes' || proof.relation?.mode !== 'continuous' || proof.relation.ready !== false || !proof.relation.previousShotId
    || state.dependencyWait && state.dependencyWait.shotId !== proof.relation.previousShotId
    || typeof (state.recoveryIssues ?? {}) !== 'object' || Array.isArray(state.recoveryIssues)
    || Object.values(state.recoveryIssues ?? {}).some(issue => !issue || issue.status !== 'resolved')
    || typeof (state.assetPreparationFailures ?? {}) !== 'object' || Array.isArray(state.assetPreparationFailures)
    || Object.values(state.assetPreparationFailures ?? {}).some(failure => !failure || failure.result !== 'approved-asset-present'
      || !Number.isFinite(Date.parse(failure.recoveredAt)) || Date.parse(failure.recoveredAt) < Date.parse(failure.failedAt)
      || Date.parse(failure.recoveredAt) > Date.parse(child.updated_at))) return false;
  const entries = evidence.dependencyNodes?.filter(node => node.child.scope_shot_id === proof.relation.previousShotId);
  if (entries?.length !== 1) return false;
  const prior = entries[0], priorProof = prior.evidence.qualification;
  if (prior.child.parent_pipeline_id !== parent.id || prior.child.run_id !== child.run_id || prior.child.episode_id !== child.episode_id
    || !priorProof || !Number.isFinite(proof.ord) || !Number.isFinite(priorProof.ord) || priorProof.ord >= proof.ord) return false;
  return Boolean(dormantShotPipeline(prior.child, prior.parent, prior.job, prior.evidence, visited));
}
export function dormantShotPipeline(child, parent, attachedJob, evidence, visited = new Set()) {
  if (visited.has(child?.id)) return false; visited = new Set(visited).add(child?.id);
  const known = value => typeof value === 'string' && value.length > 0;
  const emptyJob = value => value === null || value === '';
  if (!child || !parent || ![child.id, child.parent_pipeline_id, child.episode_id, child.run_id, child.scope_shot_id, parent.id, parent.episode_id, parent.run_id].every(known)
    || child.parent_pipeline_id !== parent.id || child.episode_id !== parent.episode_id
    || !['running', 'cancelled', 'completed', 'paused', 'attention'].includes(child.status)
    || !['completed', 'cancelled', 'paused', 'waiting-upload', 'attention'].includes(parent.status) || !emptyJob(parent.active_job_id)
    || !evidence || !['jobs', 'leases', 'browserOwners', 'taskPackages'].every(key => Array.isArray(evidence[key]) && evidence[key].length === 0)) return false;
  const childUpdated = Date.parse(child.updated_at), parentUpdated = Date.parse(parent.updated_at), parentStarted = Date.parse(parent.started_at);
  if (!Number.isFinite(childUpdated) || !Number.isFinite(parentUpdated) || childUpdated > parentUpdated) return false;
  if (['completed', 'cancelled'].includes(parent.status)) {
    const finished = Date.parse(parent.finished_at);
    if (!Number.isFinite(finished) || finished > parentUpdated || Number.isFinite(parentStarted) && finished < parentStarted) return false;
  }
  const sameRun = child.run_id === parent.run_id;
  if (parent.status === 'attention' && (!sameRun || !(sealedAttentionShotStop(child, parent, attachedJob, evidence)
    || closedCheckpointDecision(child, parent, attachedJob, evidence) || blockedCheckpointDependency(child, parent, evidence, visited)))) return false;
  if (!sameRun && (!['completed', 'cancelled'].includes(parent.status) || !Number.isFinite(parentStarted) || childUpdated >= parentStarted || parentStarted > parentUpdated)) return false;
  if (parent.status === 'waiting-upload' && (!sameRun || parent.stage !== 'await-upscale')) return false;
  if (parent.status === 'completed' && parent.stage !== 'completed') return false;
  if (!emptyJob(child.active_job_id)) {
    if (!known(child.active_job_id) || attachedJob?.id !== child.active_job_id || !['succeeded', 'failed', 'cancelled'].includes(attachedJob.status)) return false;
    const owner = parse(attachedJob.input_json)?.options?.pipelineOwner;
    if (owner && (owner.pipelineId !== parent.id || owner.runId !== child.run_id || owner.shotNodeId !== child.id)) return false;
    if (!owner && !(attachedJob.target_type === 'shot' && attachedJob.target_id === child.scope_shot_id)) return false;
  }
  return !sameRun ? 'superseded_run_before_terminal_parent_no_execution'
    : `parent_${parent.status.replace('-', '_')}_same_run_no_execution`;
}
export function recoveryAction(state) {
  // A last-minute busy rejection must restore only the bytes changed for
  // maintenance, without stopping the host that just acquired new work.
  return { restoreEnvironment: state.environmentChanged, stopVerifiedHost: state.maintenanceStarted,
    restorePreviousPointer: state.switched, startPreviousHost: state.maintenanceStarted };
}
export function provenSupervisorStop(desired, receipts, revision, target) {
  return desired?.mode === 'stopped' && Number.isSafeInteger(desired.revision) && desired.revision > 0 && receipts.some(receipt =>
    receipt?.stopped === true && receipt.desiredRevision === desired.revision && receipt.revision === revision && receipt.observedRelease === canonical(target));
}
function stopReceipts(plan) {
  return readdirSync(plan.backup).filter(name => name.endsWith('.supervisor-stop.json')).map(name => {
    const receipt = parse(readFileSync(join(plan.backup, name), 'utf8'));
    const exitFile = join(plan.backup, name.replace(/\.supervisor-stop\.json$/u, '.api-exit.json'));
    const exited = existsSync(exitFile) && parse(readFileSync(exitFile, 'utf8'));
    return exited?.exited === true && Number.isInteger(exited.pid) && exited.pid > 0 && /^\d+$/u.test(exited.birth) && /^[a-f0-9]{64}$/u.test(exited.commandSha256) ? receipt : null;
  });
}
function git(root, args) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, 'Git release identity unavailable'); return r.stdout.trim();
}
export function assertBackgroundAcceptance(result, plan) {
  assert.equal(result.mode, 'candidate-preservation', 'Candidate-only original-row preservation required');
  for (const key of ['passed', 'candidateSourceUnchanged', 'sourceReadOnly', 'externalCallsDisabled', 'resourcesRedirected', 'allBusinessRowsUnchanged', 'taskPackagesUnchanged']) assert.equal(result[key], true, `Background evidence must prove ${key}`);
  assert.equal(result.productionTouched, false);
  assert.equal(canonical(result.source), canonical(plan.candidate)); assert.equal(canonical(result.candidateSource), canonical(plan.candidate));
  assert.deepEqual(result.sourceFingerprint, plan.sourceFingerprint);
  for (const key of ['baselineSource', 'baselineRevision', 'baselineSourceFingerprint']) assert.equal(Object.hasOwn(result, key), false, 'Candidate preservation must not fabricate a baseline result');
  assert(Array.isArray(result.measurements) && result.measurements.length === 1, 'Exactly one candidate preservation measurement required');
  const measurement = result.measurements[0]; assert.equal(measurement.label, 'candidate'); assert.equal(canonical(measurement.root), canonical(plan.candidate));
  for (const key of ['passed', 'privateProcessExited', 'afterImportTaskPackagesUnchanged', 'allBusinessRowsUnchanged', 'taskPackagesUnchanged']) assert.equal(measurement[key], true, `Background candidate must prove ${key}`);
  assert.equal(measurement.privateExitCode, 0, 'Private replay must exit successfully');
  assert.equal(measurement.afterImportProof?.allBusinessRowsUnchanged, true);
  assert.equal(measurement.rounds, 10); assert(Array.isArray(measurement.times) && measurement.times.length === 10 && measurement.times.every(value => Number.isFinite(value) && value >= 0));
  for (const key of ['outsideWrites', 'outsideDatabases', 'network', 'subprocesses', 'workers', 'destructiveSignals']) assert.equal(measurement.guards?.[key], 0, `Background boundary violation: ${key}`);
}
export function assertCandidate(plan) {
  validateBindings(plan); assert.equal(realpathSync(plan.candidate).toLowerCase(), resolve(plan.candidate).toLowerCase(), 'Candidate may not redirect');
  const manifest = JSON.parse(readFileSync(join(plan.candidate, 'dist/release-manifest.json'), 'utf8'));
  assert.equal(manifest.dirty, false); assert.equal(manifest.revision, plan.revision);
  assert.equal(git(plan.candidate, ['rev-parse', 'HEAD']), plan.revision);
  assert.equal(git(plan.candidate, ['status', '--porcelain']), '', 'Candidate must be clean');
  assert.deepEqual(releaseSourceFingerprint(plan.candidate), plan.sourceFingerprint);
  assert.deepEqual(manifest.sourceFingerprint, plan.sourceFingerprint);
  assertHelperHashes(plan, join(plan.candidate, 'scripts'));
  for (const key of ['actualBackendAssemblyUi', 'actualBackendWorkbenchUi', 'performanceRecovery', 'productionStartupShadow', 'productionBackgroundShadow']) assert.equal(manifest.systemAcceptance?.[key], 'passed', `${key} actual isolated acceptance required`);
  for (const evidence of plan.evidence) {
    const bytes = readFileSync(evidence.path); assert.equal(digest(bytes), evidence.sha256, 'Acceptance evidence changed');
    const result = JSON.parse(bytes); assert.equal(result.passed, true); assert.equal(result.productionTouched, false);
    assert(Number.isFinite(Date.parse(result.at)) && Date.now() - Date.parse(result.at) >= 0 && Date.now() - Date.parse(result.at) < 86400000, 'Fresh isolated acceptance required');
    if (Array.isArray(result.results)) assert(result.results.every(item => item.passed === true));
    assert.equal(canonical(evidence.kind === 'performance' ? result.candidateSource : result.source), canonical(plan.candidate), 'Acceptance must run on exact candidate');
    assert.deepEqual(result.sourceFingerprint, plan.sourceFingerprint, 'Exact tested source required');
    if (['assembly', 'workbench'].includes(evidence.kind)) { assert.equal(result.realBackendWrites, true); assert.equal(result.locallyAcknowledgedWrites, 0); }
    if (evidence.kind === 'startup') { assert.equal(result.allBusinessRowsUnchanged, true); assert.equal(result.taskPackagesUnchanged, true); }
    if (evidence.kind === 'background') assertBackgroundAcceptance(result, plan);
    if (evidence.kind === 'performance') {
      assert.deepEqual(result.sourceFingerprint, plan.sourceFingerprint); assert.equal(result.baselineRevision, plan.baseRevision);
      assert.equal(canonical(result.baselineSource), canonical(plan.previous));
      assert.deepEqual(result.baselineSourceFingerprint, JSON.parse(readFileSync(join(plan.previous, 'dist/release-manifest.json'), 'utf8')).sourceFingerprint);
    }
  }
  assert.deepEqual(plan.evidence.map(item => item.kind).sort(), ['assembly', 'workbench', 'performance', 'startup', 'background'].sort(), 'Every isolated gate must be bound exactly once');
}
export function assertCurrent(plan, expected = plan.previous) {
  assert(lstatSync(plan.current).isSymbolicLink(), 'Current must be a junction');
  assert.equal(canonical(realpathSync(plan.current)), canonical(expected), 'Current production pointer changed');
}
export function assertBaseline(plan) {
  assertCurrent(plan); assert.equal(git(plan.current, ['rev-parse', 'HEAD']), plan.baseRevision);
  const manifest = JSON.parse(readFileSync(join(plan.previous, 'dist/release-manifest.json'), 'utf8'));
  assert.equal(manifest.revision, plan.baseRevision); assert.equal(manifest.dirty, false);
  assert.equal(git(plan.previous, ['status', '--porcelain']), '', 'Accepted production source must remain clean');
  assert.deepEqual(releaseSourceFingerprint(plan.previous), manifest.sourceFingerprint, 'Accepted production source fingerprint changed');
  assert.equal(digest(readFileSync(plan.config)), plan.configSha256);
}
function openRead(plan) {
  const db = new DatabaseSync(plan.database, { readOnly: true }); db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000; BEGIN'); return db;
}
const parse = value => { try { return JSON.parse(value); } catch { return null; } };
export function readIdleState(plan, { readCheckpoints = currentCheckpointFacts } = {}) {
  const db = openRead(plan);
  const dataVersion = db.prepare('PRAGMA data_version').get().data_version;
  let qualifiedResult;
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    const statuses = (table, values) => tables.has(table) ? db.prepare(`SELECT id FROM "${table}" WHERE status IN (${values.map(() => '?').join(',')})`).all(...values).map(row => row.id) : [];
    const jobs = db.prepare("SELECT * FROM jobs WHERE status IN ('running','queued')").all();
    const ownerFor = job => {
      const owner = parse(job.input_json)?.options?.pipelineOwner;
      if (!owner?.shotNodeId) return [owner, null, null];
      return [owner, db.prepare('SELECT id,run_id,status,active_job_id FROM episode_pipelines WHERE id=?').get(owner.pipelineId),
        db.prepare('SELECT id,parent_pipeline_id,run_id,scope_shot_id,status,active_job_id FROM episode_shot_pipelines WHERE id=?').get(owner.shotNodeId)];
    };
    const activeJobs = [], dormantJobs = [];
    for (const job of jobs) {
      const [owner, parent, child] = ownerFor(job);
      const parked = job.status === 'queued' && job.attempt === 0 && !job.remote_task_id && !hasSubmissionEvidence(job, null) && parkedOwner(job, owner, parent, child);
      let dormant = false;
      if (job.capability === 'video' && /^job_[A-Za-z0-9_-]+$/u.test(job.id)) {
        const file = join(plan.tasks, `${job.id}.json`);
        if (existsSync(file)) dormant = dormantVideo(job, parse(readFileSync(file, 'utf8')), parse(job.profile_snapshot_json), owner, parent, child);
      }
      (parked || dormant ? dormantJobs : activeJobs).push({ id: job.id, capability: job.capability, status: job.status });
    }
    const textRows = db.prepare("SELECT id,status,attempt,owner_id,process_id,process_token,lease_id,started_at,heartbeat_at,execution_deadline_at,adapter_settled_at,queue_deadline_at,deadline_at FROM durable_text_invocations WHERE status IN ('queued','running')").all();
    // Keep complete status/target/payment metadata, without pulling every
    // historical prompt and result into Node. Actual checkpoint receipts are
    // fetched by ID; nonterminal/paid package owners are never skipped.
    const allJobs = new Map(db.prepare(`SELECT id,status,capability,target_type,target_id,cost_micros,remote_task_id,created_at,finished_at,
      CASE WHEN output_json IS NULL OR output_json IN ('','null','{}') THEN NULL ELSE 'present' END output_json FROM jobs`).all().map(row => [row.id, row]));
    const readOwner = db.prepare("SELECT CASE WHEN json_valid(input_json) THEN json_extract(input_json,'$.options.pipelineOwner') ELSE NULL END owner FROM jobs WHERE id=?");
    const jobOwners = new Map();
    const ownerForId = id => { if (!jobOwners.has(id)) jobOwners.set(id, parse(readOwner.get(id)?.owner)); return jobOwners.get(id); };
    for (const job of allJobs.values()) if (!['succeeded', 'failed', 'cancelled'].includes(job.status)) ownerForId(job.id);
    const readReceipt = db.prepare(`SELECT id,status,capability,target_type,target_id,cost_micros,remote_task_id,created_at,finished_at,output_json,error_json,
      CASE WHEN json_valid(input_json) THEN json_object('options',json_object('pipelineOwner',json_extract(input_json,'$.options.pipelineOwner'))) ELSE '{}' END input_json FROM jobs WHERE id=?`);
    const receiptFor = id => id ? readReceipt.get(id) : undefined;
    const dormantIds = new Set(dormantJobs.map(row => row.id)), packageBlocks = [], packageEvidence = [];
    for (const name of readdirSync(plan.tasks).filter(name => name.endsWith('.json'))) {
      const task = parse(readFileSync(join(plan.tasks, name), 'utf8'));
      const linked = task && allJobs.get(task.jobId ?? task.id);
      const blocking = task?.id !== name.slice(0, -5) || taskPackageActive(task, linked, dormantIds.has(task?.id));
      if (blocking) packageBlocks.push({ id: task?.id ?? name, state: task?.state ?? 'invalid' });
      const paidInFlight = hasSubmissionEvidence(linked ?? {}, task) && !(task?.state === 'completed' && task.automation?.checkpoint === 'result_collected' && linked?.status === 'succeeded');
      if ((blocking || paidInFlight) && linked) ownerForId(linked.id);
      packageEvidence.push({ task, linked, blocking: blocking || paidInFlight });
    }
    const leases = db.prepare('SELECT id,task_id,process_id FROM provider_account_leases').all().filter(row => leaseOwnerAlive(row.process_id));
    const browserOwners = db.prepare("SELECT task_id,slot,status FROM jimeng_takeover_attempts WHERE status IN ('reserved','running')").all();
    const parentColumns = new Set(db.prepare('PRAGMA table_info(episode_pipelines)').all().map(row => row.name));
    const parents = new Map(db.prepare(`SELECT id,episode_id,run_id,status,stage,active_job_id,started_at,finished_at,updated_at,
      json_extract(state_json,'$.shotSchedulerVersion') shot_scheduler_version,
      ${parentColumns.has('config_json') ? "json_extract(config_json,'$.executionMode')" : 'NULL'} execution_mode,
      ${parentColumns.has('config_json') ? "json_extract(config_json,'$.runScope')" : 'NULL'} run_scope FROM episode_pipelines`).all().map(row => [row.id, row]));
    const childProjection = `SELECT c.id,c.parent_pipeline_id,c.episode_id,c.run_id,c.scope_shot_id,c.status,c.stage,c.active_job_id,c.created_at,c.updated_at,
      c.state_json qualification_state_json,
      json_extract(c.error_json,'$.code') error_code,json_extract(c.state_json,'$.activeAction') active_action,
      json_extract(c.state_json,'$.assetDiscovery.input.purpose') discovery_purpose,
      json_type(c.state_json,'$.assetDiscovery.proposal') discovery_proposal_type,
      json_type(c.state_json,'$.assetDiscovery.appearance') appearance_type,json_type(c.state_json,'$.assetDiscovery.appearance.plan') appearance_plan_type,
      json_extract(c.state_json,'$.assetDiscovery.appearance.proposalJobId') appearance_proposal_job_id,
      json_extract(c.state_json,'$.assetDiscovery.mountedAuditJobId') mounted_audit_job_id,
      json_extract(c.state_json,'$.blockedInputSignature') blocked_input_signature,
      json_extract(c.state_json,'$.blockedJobReceipt.jobId') blocked_job_id,json_extract(c.state_json,'$.blockedJobReceipt.signature') blocked_receipt_signature,
      CASE WHEN json_extract(c.state_json,'$.independentAssetPreparation') IS NOT NULL
        OR json_extract(c.state_json,'$.assetPreparationFailures') IS NOT NULL OR json_extract(c.state_json,'$.assetRepair') IS NOT NULL
        OR json_extract(c.state_json,'$.keyframeRemediationJob') IS NOT NULL OR json_extract(c.state_json,'$.videoPromptTransportRetry') IS NOT NULL
        OR json_extract(c.state_json,'$.assetDiscovery.reconciliation') IS NOT NULL OR json_extract(c.state_json,'$.assetDiscoveryScopeRepair') IS NOT NULL
        THEN 1 ELSE 0 END automatic_recovery_pending,
      (SELECT COUNT(*) FROM json_each(c.state_json,'$.recoveryIssues') r
        WHERE json_extract(r.value,'$.status') IS NULL OR json_extract(r.value,'$.status')<>'resolved') unresolved_issue_count,
      (SELECT COUNT(*) FROM json_each(c.state_json,'$.recoveryIssues') r
        WHERE json_extract(r.value,'$.status')='needs_decision' AND json_extract(r.value,'$.nextCheckAt') IS NULL
          AND json_extract(r.value,'$.runId')=c.run_id AND json_extract(r.value,'$.code')=json_extract(c.error_json,'$.code')
          AND json_extract(r.value,'$.inputVersion')=json_extract(c.state_json,'$.blockedInputSignature')) sealed_decision_count
      FROM episode_shot_pipelines c`;
    const childRows = db.prepare(childProjection + " WHERE c.status='running' OR (c.active_job_id IS NOT NULL AND c.active_job_id<>'')").all();
    const needsQualification = childRows.filter(child => {
      const parent = parents.get(child.parent_pipeline_id);
      return parent?.status === 'attention' && parent.execution_mode === 'keyframe-gated' && parent.run_scope === 'production'
        && (child.status === 'running' && child.stage === 'generate-keyframes' && !child.active_job_id
          || ['ASSET_DISCOVERY_FAILED', 'ASSET_DISCOVERY_STORY_CONFLICT', 'ASSET_DISCOVERY_OUTPUT_REPAIR_EXHAUSTED', 'ASSET_BRIEF_REVIEW_FAILED'].includes(child.error_code));
    });
    const probe = readCheckpoints(plan, needsQualification.map(child => child.id));
    const current = probe?.revision && probe.revision === readerRevision(db) ? probe : undefined;
    const graphRows = new Map(childRows.map(child => [child.id, child]));
    for (const row of current?.rows ?? []) if (!graphRows.has(row.id)) {
      const child = db.prepare(childProjection + ' WHERE c.id=?').get(row.id); if (child) graphRows.set(row.id, child);
    }
    const shotPipelines = [], dormantShotPipelines = [];
    const dependencyNodes = [];
    const evidenceFor = child => {
      const associated = job => { const owner = jobOwners.get(job.id);
        return job.id === child.active_job_id || job.target_type === 'shot' && job.target_id === child.scope_shot_id
          || owner?.shotNodeId === child.id;
      };
      const associatedJobs = [...allJobs.values()].filter(associated), relatedIds = new Set(associatedJobs.map(job => job.id));
      return {
        jobs: associatedJobs.filter(job => !['succeeded', 'failed', 'cancelled'].includes(job.status)),
        leases: leases.filter(row => relatedIds.has(row.task_id) || !allJobs.has(row.task_id)),
        browserOwners: browserOwners.filter(row => relatedIds.has(row.task_id) || !allJobs.has(row.task_id)),
        taskPackages: packageEvidence.filter(row => row.blocking && (!row.linked || relatedIds.has(row.linked.id))),
        attentionReceipts: [child.appearance_proposal_job_id, child.mounted_audit_job_id].filter(id => id !== null && id !== undefined).map(receiptFor),
        qualification: current?.rows.find(row => row.id === child.id), dependencyNodes,
      };
    };
    for (const child of graphRows.values()) dependencyNodes.push({ child, parent: parents.get(child.parent_pipeline_id),
      job: receiptFor(child.active_job_id), evidence: evidenceFor(child) });
    for (const child of childRows) {
      const reason = dormantShotPipeline(child, parents.get(child.parent_pipeline_id), receiptFor(child.active_job_id), evidenceFor(child));
      if (reason) dormantShotPipelines.push({ id: child.id, parentPipelineId: child.parent_pipeline_id, runId: child.run_id, status: child.status,
        parentStatus: parents.get(child.parent_pipeline_id).status, reason, executionFeedConfirmed: false });
      else shotPipelines.push({ id: child.id });
    }
    const blocks = { jobs: activeJobs, taskPackages: packageBlocks,
      leases, browserOwners,
      text: textRows.filter(row => !expiredUnownedText(row)).map(row => ({ id: row.id, status: row.status })), media: statuses('media_work_runs', ['running']),
      render: statuses('assembly_renders', ['queued', 'running']), subtitle: statuses('assembly_subtitle_tracks', ['queued', 'running']),
      recaps: statuses('assembly_recaps', ['queued', 'running']), manualEdits: statuses('shot_video_edits', ['queued', 'running']),
      alignment: statuses('assembly_subtitle_alignments', ['queued', 'running']),
      pipelines: db.prepare("SELECT id FROM episode_pipelines WHERE status='running' OR (active_job_id IS NOT NULL AND active_job_id<>'')").all(),
      shotPipelines,
      imageQc: tables.has('keyframe_image_qc') ? db.prepare("SELECT asset_id FROM keyframe_image_qc WHERE status IN ('queued','running')").all() : [],
    };
    qualifiedResult = { at: new Date().toISOString(), baseRevision: plan.baseRevision, previous: plan.previous,
      idle: Object.values(blocks).every(rows => rows.length === 0), blocks, dormantJobs, dormantShotPipelines,
      dormantText: textRows.filter(row => expiredUnownedText(row)).map(row => ({ id: row.id, reason: 'unowned original deadlines already expired; never executed or rewritten' })) };
    if (current) {
      if (!sameFileFacts(current.files)) { qualifiedResult.idle = false; blocks.checkpointFactsChanged = [{ reason: 'checkpoint_files_changed' }]; }
      else idleQualificationFiles.set(qualifiedResult, current.files);
    }
    return qualifiedResult;
  } finally {
    db.exec('ROLLBACK');
    // data_version must be checked after releasing the read snapshot. A probe
    // from another committed view must never qualify rows from this one.
    if (qualifiedResult && idleQualificationFiles.has(qualifiedResult)
      && db.prepare('PRAGMA data_version').get().data_version !== dataVersion) {
      qualifiedResult.idle = false; qualifiedResult.blocks.checkpointFactsChanged = [{ reason: 'database_snapshot_changed' }];
      idleQualificationFiles.delete(qualifiedResult);
    }
    db.close();
  }
}
export async function confirmIdleExecution(state, readFeed) {
  const result = { ...state, blocks: { ...state.blocks }, idle: false };
  if (state.idle !== true || Object.values(result.blocks).some(rows => !Array.isArray(rows) || rows.length > 0)) {
    // Existing durable work already disproves idle. Do not add load or make
    // ordinary waiting depend on an HTTP request to the busy API.
    result.laneEvidence = { confirmed: false, reason: 'durable_work_active' };
    result.at = new Date().toISOString(); return result;
  }
  const unconfirmed = reason => {
    result.laneEvidence = { confirmed: false, reason };
    result.blocks.unconfirmedExecution = [{ reason }];
  };
  try {
    const response = await readFeed();
    if (response?.ok !== true) unconfirmed('feed_http_unavailable');
    else {
      const feed = await response.json();
      if (feed?.ok !== true || !Array.isArray(feed.lanes) || feed.lanes.length === 0) unconfirmed('feed_execution_state_unavailable');
      else if (feed.lanes.some(lane => !lane || !Number.isFinite(lane.active) || lane.active < 0)) unconfirmed('feed_active_count_invalid');
      else {
        result.blocks.executingLanes = feed.lanes.filter(lane => lane.active > 0).map(lane => ({ id: lane.id, active: lane.active }));
        result.laneEvidence = { confirmed: true };
        result.idle = result.blocks.executingLanes.length === 0;
        if (result.idle && Array.isArray(state.dormantShotPipelines)) result.dormantShotPipelines = state.dormantShotPipelines.map(row => ({ ...row, executionFeedConfirmed: true }));
      }
    }
  } catch {
    // Timeouts, malformed JSON and transport errors are unconfirmed execution
    // evidence, never idle and never a reason to consume the one-shot publisher.
    // Do not expose a response body, task payload or arbitrary exception text.
    unconfirmed('feed_read_failed');
  }
  result.at = new Date().toISOString(); return result;
}
export async function observeIdle(plan, expected = realpathSync(plan.current)) {
  assert([canonical(plan.previous), canonical(plan.candidate)].includes(canonical(expected)), 'Unexpected release for natural idle evidence');
  validateBindings(plan); assertCurrent(plan, expected);
  assert.equal(git(plan.current, ['rev-parse', 'HEAD']), canonical(expected) === canonical(plan.previous) ? plan.baseRevision : plan.revision);
  assert.equal(digest(readFileSync(plan.config)), plan.configSha256, 'Service configuration changed');
  const result = { ...readIdleState(plan), observedRelease: expected, observedRevision: canonical(expected) === canonical(plan.previous) ? plan.baseRevision : plan.revision };
  return confirmIdleExecution(result, () => fetch(`${plan.origin}/api/pipeline-feed`, { signal: AbortSignal.timeout(5000) }));
}
export async function withFinalStopFence(database, { prepare = () => {}, check, stop, exited, resume = () => {}, timeoutMs = 2000 }) {
  assert(existsSync(database), 'Final fence requires the existing database');
  const db = new DatabaseSync(database); db.exec('PRAGMA busy_timeout=100');
  try {
    // Enter only after natural idle and OS evidence, never to manufacture idle.
    // Kernel reservations, leases and submission writes cannot pass this fence.
    db.exec('BEGIN IMMEDIATE');
    activeFinalWriters.set(db, { path: canonical(realpathSync(database)), changes: db.prepare('SELECT total_changes() n').get().n });
    await prepare(db);
    const checked = check(db); assert(!checked || typeof checked.then !== 'function', 'Final locked check must be synchronous');
    await stop();
    const deadline = Date.now() + timeoutMs;
    while (!exited()) { assert(Date.now() < deadline, 'Verified API exit was not observed'); await new Promise(done => setTimeout(done, 20)); }
  } catch (error) { await resume(); throw error; }
  finally { activeFinalWriters.delete(db); if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
}
export async function withSupervisorStopFence(control, operation) {
  control.db.exec('BEGIN IMMEDIATE');
  try {
    const desired = control.get('desired'); assert.equal(desired?.mode, 'running', 'Supervisor must still accept work before final maintenance');
    let committed = false;
    const result = await operation(() => {
      assert(!committed, 'Supervisor stop already committed');
      const stopped = { mode: 'stopped', revision: desired.revision + 1, at: new Date().toISOString() };
      control.set('desired', stopped);
      control.db.exec('COMMIT'); committed = true; return stopped;
    });
    assert(committed, 'Verified API exit must commit supervisor stop'); return result;
  } finally { if (control.db.isTransaction) control.db.exec('ROLLBACK'); }
}
export async function openApiStopHandle(powershell, helper, owner, maxHoldMs = 5000, exitReceipt) {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper,
    '-ProcessId', String(owner.pid), '-ExpectedBirth', String(owner.birth), '-ExpectedCommandHash', owner.commandHash ?? digest(owner.command),
    '-ExpectedPort', String(owner.port ?? 8788), '-MaxHoldMs', String(maxHoldMs)];
  if (exitReceipt) args.push('-ExitReceipt', resolve(exitReceipt));
  const child = spawn(powershell, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '', errors = '', closed = false, released = false, terminated = false, frozen = false, receiptFailed = false; const lines = [], pending = [];
  const deliver = line => {
    if (line === 'API_FROZEN') frozen = true;
    if (line === 'API_RELEASED') { released = true; frozen = false; }
    if (line === 'API_EXITED') { terminated = true; frozen = false; }
    if (line === 'API_EXIT_RECEIPT_FAILED') {
      receiptFailed = true;
      const receiptIndex = pending.findIndex(item => item.expected === 'API_EXIT_RECEIPT_SAVED');
      if (receiptIndex >= 0) { const item = pending.splice(receiptIndex, 1)[0]; clearTimeout(item.timer); item.reject(new Error('Verified API exit receipt could not be persisted')); }
    }
    const index = pending.findIndex(item => item.expected === line); if (index < 0) lines.push(line);
    else { const item = pending.splice(index, 1)[0]; clearTimeout(item.timer); item.resolve(); } };
  child.stdout.on('data', data => { buffer += data; let end; while ((end = buffer.indexOf('\n')) >= 0) { deliver(buffer.slice(0, end).trim()); buffer = buffer.slice(end + 1); } });
  child.stderr.on('data', data => { errors = (errors + data).slice(-4000); });
  const fail = () => { closed = true; for (const item of pending.splice(0)) { clearTimeout(item.timer); item.reject(new Error('Verified API handle protocol failed: ' + errors)); } };
  child.once('error', fail); child.once('close', fail);
  const wait = expected => {
    if (expected === 'API_EXIT_RECEIPT_SAVED' && receiptFailed) return Promise.reject(new Error('Verified API exit receipt could not be persisted'));
    const index = lines.indexOf(expected); if (index >= 0) { lines.splice(index, 1); return Promise.resolve(); }
    if (closed) return Promise.reject(new Error('API handle helper exited without proof'));
    return new Promise((resolve, reject) => { const item = { expected, resolve, reject }; item.timer = setTimeout(() => {
      const index = pending.indexOf(item); if (index >= 0) pending.splice(index, 1); reject(new Error('API handle protocol timed out'));
    }, 20000); pending.push(item); });
  };
  const send = value => { assert(!closed, 'API handle is no longer available'); child.stdin.write(value + '\n'); };
  child.stdin.on('error', () => {});
  const result = {
    freeze: async () => { assert(!frozen && !released && !terminated); send('FREEZE'); await wait('API_FROZEN'); },
    terminate: async () => {
      try {
        assert(frozen && !released && !terminated, 'API is no longer frozen'); send('CHECK'); await wait('API_FROZEN_PROOF'); send('KILL'); await wait('API_EXITED');
        if (exitReceipt) await wait('API_EXIT_RECEIPT_SAVED');
      } catch (error) {
        if (terminated) error.verifiedApiExit = { pid: owner.pid, birth: owner.birth, commandSha256: owner.commandHash ?? digest(owner.command) };
        throw error;
      }
    },
    resume: async () => { if (released || terminated) return;
      if (!closed) child.stdin.end('RESUME\n');
      await wait('API_RELEASED'); assert(!frozen, 'API release proof missing'); },
    closeInput: () => child.stdin.end(),
    exited: () => terminated,
    released: () => released,
  };
  try { await wait('HANDLE_READY'); return result; } catch (error) { child.stdin.end(); throw error; }
}
export function snapshot(plan) {
  const db = openRead(plan), fingerprints = {}, tasks = {}, leases = {};
  try {
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'provider_process_owners' ORDER BY name").all()) {
      const rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
      fingerprints[name] = { count: rows.length, hash: digest(rows.map(row => JSON.stringify(row)).sort().join('\n')) };
      if (name === 'provider_account_leases') for (const row of rows) leases[row.id] = { hash: digest(JSON.stringify(row)), pid: row.process_id };
    }
    for (const name of readdirSync(plan.tasks).filter(name => name.endsWith('.json')).sort()) tasks[name] = digest(readFileSync(join(plan.tasks, name)));
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return { at: new Date().toISOString(), fingerprints, tasks, leases, integrity: 'ok' };
  } finally { db.exec('ROLLBACK'); db.close(); }
}
export function verifySnapshot(before, after, { allowances = [] } = {}) {
  assert.deepEqual(after.tasks, before.tasks, 'Original browser task bytes changed');
  const names = new Set([...Object.keys(before.fingerprints), ...Object.keys(after.fingerprints)]);
  for (const name of names) if (name !== 'provider_account_leases') {
    if (knownEmptySchemaMigrations.has(name) && !Object.hasOwn(before.fingerprints, name)) {
      assert.deepEqual(after.fingerprints[name], { count: 0, hash: digest('') }, `Business data changed: ${name}`);
      allowances.push({ table: name, rows: 0, reason: 'known-empty-schema-migration' });
    } else assert.deepEqual(after.fingerprints[name], before.fingerprints[name], `Business data changed: ${name}`);
  }
  for (const [id, row] of Object.entries(after.leases)) assert.deepEqual(row, before.leases[id], 'Provider lease added or altered');
  for (const [id, row] of Object.entries(before.leases)) if (!after.leases[id]) {
    assert(Number.isSafeInteger(row.pid) && row.pid > 0, 'Only a valid original positive lease PID can prove exit');
    try { process.kill(row.pid, 0); throw new Error('Live lease removed'); } catch (error) { assert.equal(error.code, 'ESRCH', 'Only definitely exited leases may disappear'); }
  }
  assert.equal(after.integrity, 'ok'); return true;
}
function assertFinalWriter(plan, writer) {
  const context = activeFinalWriters.get(writer);
  assert(writer?.isTransaction && context?.path === canonical(realpathSync(plan.database)), 'An active final BEGIN IMMEDIATE on this exact database is required');
  assert.equal(writer.prepare('SELECT total_changes() n').get().n, context.changes, 'Final kernel writer fence may not modify business rows');
  return context;
}
function taskHashes(plan) {
  return Object.fromEntries(readdirSync(plan.tasks).filter(name => name.endsWith('.json')).sort().map(name => [name, digest(readFileSync(join(plan.tasks, name)))]));
}
export function verifyFencedBaseline(plan, baseline, writer) {
  const context = assertFinalWriter(plan, writer);
  assert(context.baseline === baseline && context.dbIdle === true, 'Database idle facts must belong to this same continuous final writer fence');
  // No SQL writer can commit during this exact transaction. Keep external
  // bytes and OS ownership fresh instead of rereading all historical payloads.
  for (const lease of Object.values(baseline.value.leases)) assert.equal(leaseOwnerAlive(lease.pid), false, 'Original lease now has a live or unknown owner');
  assert.deepEqual(taskHashes(plan), baseline.value.tasks, 'Original browser task bytes changed');
  assert(sameFileFacts(context.qualificationFiles ?? []), 'Checkpoint input files changed after qualification');
  assert.equal(digest(readFileSync(baseline.file)), baseline.sha256, 'Fenced snapshot evidence changed');
}
export function captureFencedBaseline(plan, preflightFile, writer, { readIdle = readIdleState, takeSnapshot = snapshot, write = writeFileSync } = {}) {
  // Both writer fences are held after natural idle. The API is not frozen yet:
  // scan large tables once here, then perform only fresh small checks while frozen.
  const context = assertFinalWriter(plan, writer);
  assert.equal(canonical(dirname(resolve(preflightFile))), canonical(resolve(plan.backup)), 'Frozen evidence must stay in this release backup');
  assert(lstatSync(preflightFile).isFile() && !lstatSync(preflightFile).isSymbolicLink(), 'Original preflight snapshot must be a regular file');
  const original = readFileSync(preflightFile), file = preflightFile + '.fenced-snapshot.json';
  assert(!existsSync(file), 'Never replay a frozen snapshot');
  assert.equal(JSON.parse(original).integrity, 'ok', 'Original preflight integrity proof required');
  const initialTasks = taskHashes(plan);
  const idle = readIdle(plan);
  assert.equal(idle.idle, true, 'New work before fenced baseline');
  context.qualificationFiles = idleQualificationFiles.get(idle) ?? [];
  assert(sameFileFacts(context.qualificationFiles), 'Checkpoint input files changed before fenced baseline');
  context.dbIdle = true; context.dbIdleAt = Date.now();
  assert.deepEqual(taskHashes(plan), initialTasks, 'Original browser task bytes changed');
  const value = takeSnapshot(plan);
  assertFinalWriter(plan, writer);
  assert.deepEqual(value.tasks, initialTasks, 'Original browser task bytes changed');
  assert.deepEqual(taskHashes(plan), initialTasks, 'Original browser task bytes changed');
  assert(readFileSync(preflightFile).equals(original), 'Original preflight evidence changed');
  const bytes = JSON.stringify(value);
  write(file, bytes, { flag: 'wx' }); assert.equal(digest(readFileSync(file)), digest(bytes), 'Fenced snapshot write incomplete');
  const baseline = { file, sha256: digest(bytes), value }; context.baseline = baseline;
  return baseline;
}
async function command(plan, mode, file) {
  if (mode === 'preflight') { assertCandidate(plan); assertBaseline(plan); }
  else if (mode === 'begin') { writeFileSync(join(plan.backup, 'publisher-started.json'), JSON.stringify({ at: new Date().toISOString(), revision: plan.revision }), { flag: 'wx' }); }
  else if (mode === 'recovery-plan') return recoveryAction(JSON.parse(readFileSync(file, 'utf8')));
  else if (mode === 'restore-missing-pointer-proof') {
    assert(!existsSync(plan.current), 'Missing pointer recovery only');
    assert(lstatSync(plan.rollback).isSymbolicLink(), 'Rollback must be the verified junction');
    assert.equal(canonical(realpathSync(plan.rollback)), canonical(plan.previous));
    assert.equal(digest(readFileSync(plan.config)), plan.configSha256);
    const { loadConfig, store, probe, ownedProcesses } = await import(pathToFileURL(join(plan.candidate, 'scripts/service-supervisor.mjs')).href);
    const config = loadConfig(plan.config), control = store(config);
    try {
      assert(provenSupervisorStop(control.get('desired'), stopReceipts(plan), plan.revision, plan.previous), 'No original verified stop proof for missing pointer recovery');
      const observed = await probe(config, [], true); assert.deepEqual(observed.listeners, []); assert.equal(ownedProcesses(observed, config).length, 0);
      assert(provenSupervisorStop(control.get('desired'), stopReceipts(plan), plan.revision, plan.previous));
    } finally { control.db.close(); }
    return { restorePreviousPointer: true, stopped: true, processMutations: 0 };
  }
  else if (mode === 'idle') { const result = await observeIdle(plan); writeFileSync(file, JSON.stringify(result)); return result; }
  else if (mode === 'snapshot') { assert(!existsSync(file)); const result = snapshot(plan); writeFileSync(file, JSON.stringify(result)); return { tables: Object.keys(result.fingerprints).length, taskPackages: Object.keys(result.tasks).length, integrity: result.integrity }; }
  else if (mode === 'verify') {
    const allowances = [];
    verifySnapshot(JSON.parse(readFileSync(file, 'utf8')), snapshot(plan), { allowances }); return { passed: true, allowances };
  }
  else if (mode === 'two-idle') { assertTwoIdle(JSON.parse(readFileSync(join(plan.backup, 'idle-1.json'), 'utf8')), JSON.parse(readFileSync(join(plan.backup, 'idle-2.json'), 'utf8'))); }
  else if (mode === 'disable-env') {
    disableEnvironmentFiles(plan.env, plan.backup);
  } else if (mode === 'restore-env') {
    return { passed: true, mode, ...restoreEnvironmentFiles(plan.env, plan.backup) };
  } else if (mode === 'environment-change-state') {
    return { pending: environmentChangePending(plan.backup) };
  } else if (mode === 'backup') {
    const path = join(plan.backup, 'kernel.sqlite'); assert(!existsSync(path));
    const db = new DatabaseSync(plan.database, { readOnly: true }); try { await backup(db, path); } finally { db.close(); }
    const copied = new DatabaseSync(path, { readOnly: true }); try { assert.equal(copied.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); } finally { copied.close(); }
    const destination = join(plan.backup, 'jimeng-task-packages'); assert(!existsSync(destination)); mkdirSync(destination);
    for (const name of readdirSync(plan.tasks).filter(name => name.endsWith('.json'))) { copyFileSync(join(plan.tasks, name), join(destination, name)); assert.equal(digest(readFileSync(join(plan.tasks, name))), digest(readFileSync(join(destination, name)))); }
    return { integrity: 'ok', taskPackages: readdirSync(destination).length };
  } else if (mode === 'stop-verified-host') {
    const { loadConfig, probe, ownedProcesses, sameProcess, store } = await import(pathToFileURL(join(plan.candidate, 'scripts/service-supervisor.mjs')).href);
    assert.equal(digest(readFileSync(plan.config)), plan.configSha256, 'Service configuration changed');
    const config = loadConfig(plan.config);
    const target = canonical(realpathSync(plan.current));
    assert([canonical(plan.previous), canonical(plan.candidate)].includes(target), 'Unexpected release before stopping');
    const observed = await probe(config, [], true), owners = ownedProcesses(observed, config);
    if (!owners.length && !observed.listeners.length) {
      // An absent host alone is insufficient: the accepted supervisor's spawn
      // gate reads desired outside a writer transaction. A running supervisor
      // may still spawn after an absence probe. Only our prior confirmed stop
      // receipt with the unchanged stopped control revision proves maintenance.
      const control = store(config);
      try {
        const desired = control.get('desired');
        const proven = provenSupervisorStop(desired, stopReceipts(plan), plan.revision, target);
        if (!proven) return { stopped: false, busy: true, resumed: true, reason: 'Absent API has no atomic supervisor stop proof; retaining pointer' };
        assert(readIdleState(plan).idle); verifySnapshot(JSON.parse(readFileSync(file, 'utf8')), snapshot(plan));
        const fresh = await probe(config, [], true); assert.deepEqual(fresh.listeners, []); assert.equal(ownedProcesses(fresh, config).length, 0);
      } finally { control.db.close(); }
      return { stopped: true, alreadyExited: true, childrenStopped: 0 };
    }
    assert.equal(owners.length, 1); const owner = owners[0]; assert.deepEqual(observed.listeners, [owner.pid]);
    const expectedRelease = target === canonical(plan.previous) ? plan.previous : plan.candidate;
    // Preparing this same-PID handle never suspends the API. Do expensive native
    // setup before the final two natural observations, then reprove OS ownership.
    const receipt = file + '.api-exit.json'; let frozenBaseline, control;
    assert(!existsSync(receipt), 'Do not replay an API stop attempt');
    const handle = await openApiStopHandle(config.powershell, join(import.meta.dirname, 'final-api-stop.ps1'), { ...owner, port: config.port }, 5000, receipt);
    try {
    const first = await observeIdle(plan, expectedRelease);
    if (!first.idle) return { stopped: false, busy: true, resumed: true, reason: 'New work before final maintenance' };
    await new Promise(done => setTimeout(done, 3000));
    const idle = await observeIdle(plan, expectedRelease);
    if (!idle.idle) return { stopped: false, busy: true, resumed: true, reason: 'Work arrived between natural idle checks' };
    assertTwoIdle(first, idle);
    const fresh = await probe(config, [owner.pid], true); assert.deepEqual(fresh.listeners, [owner.pid]);
    assert(sameProcess(fresh.processes.find(row => row.pid === owner.pid), owner), 'API OS identity changed');
    assert.equal(ownedProcesses(fresh, config).length, 1);
    assert(Date.now() - Date.parse(idle.at) <= 5000, 'Idle evidence expired during OS ownership proof');
    control = store(config);
      await withSupervisorStopFence(control, commitStopped => withFinalStopFence(plan.database, {
        prepare: writer => {
          assert(Date.now() - Date.parse(idle.at) <= 5000, 'Natural idle evidence expired before final writer fence');
          frozenBaseline = captureFencedBaseline(plan, file, writer);
          assert(Date.now() - assertFinalWriter(plan, writer).dbIdleAt <= 15000, 'Locked idle evidence expired while capturing latest original data');
          return handle.freeze();
        },
        check: writer => verifyFencedBaseline(plan, frozenBaseline, writer),
        // The supervisor writer fence prevents restart while this same native
        // handle terminates. Only a confirmed exit changes desired to stopped.
        stop: async () => { await handle.terminate(); const desired = commitStopped();
          writeFileSync(file + '.supervisor-stop.json', JSON.stringify({ stopped: true, revision: plan.revision, observedRelease: target, desiredRevision: desired.revision }), { flag: 'wx' });
        }, exited: () => handle.exited(), resume: () => handle.resume(),
      }));
    } catch (error) {
      if (handle.released() && !handle.exited() && !existsSync(receipt)) return { stopped: false, busy: true, resumed: true, reason: 'Final qualification changed or expired; API release and supervisor rollback proved' };
      throw error;
    } finally { try { await handle.resume(); } finally { control?.db.close(); } }
    return { stopped: true, verifiedApiPid: owner.pid, childrenStopped: 0,
      fencedSnapshot: frozenBaseline.file, fencedSnapshotSha256: frozenBaseline.sha256 };
  } else if (mode === 'accept') {
    assertCurrent(plan, plan.candidate); const readings = [];
    for (const path of ['/api/health', '/api/diagnostics/performance', '/api/distribution/tasks?view=summary&limit=5', '/api/assemblies']) {
      const started = performance.now(), response = await fetch(plan.origin + path, { signal: AbortSignal.timeout(10000) });
      const value = await response.json(), elapsedMs = Math.round(performance.now() - started); assert(response.ok && value.ok); assert(elapsedMs < 5000, 'Read-only production acceptance too slow');
      if (path === '/api/health') { assert.equal(value.processPriority?.normal, true); assert(Object.values(value.runtime).every(enabled => enabled === false)); }
      readings.push({ route: path.split('?')[0], elapsedMs });
    }
    const allowances = [];
    verifySnapshot(JSON.parse(readFileSync(file, 'utf8')), snapshot(plan), { allowances });
    writeFileSync(join(plan.backup, 'readonly-acceptance.json'), JSON.stringify({ passed: true, at: new Date().toISOString(), readings, mutations: 0, allowances }));
    return { passed: true, readings, allowances };
  } else throw new Error('Unknown release guard mode');
  return { passed: true, mode };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href && process.argv[2] === '--checkpoint-probe') {
  try {
    const result = await checkpointReadOnlyProbe(process.argv[3], process.argv[4], JSON.parse(process.argv[5]));
    process.stdout.write(JSON.stringify(result));
  } catch (error) { process.stdout.write(JSON.stringify({ unknown: true, name: error.name, code: error.code,
    missingExport: /does not provide an export named '([A-Za-z0-9_]+)'/u.exec(String(error.message))?.[1],
    missingTable: /no such table: ([A-Za-z0-9_]+)/u.exec(String(error.message))?.[1],
    frames: String(error.stack).split('\n').slice(1, 5).map(line => line.match(/(?:src|scripts)\/[^ )]+/u)?.[0]).filter(Boolean) })); process.exitCode = 1; }
} else if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode, planFile, file] = process.argv.slice(2); const plan = validateBindings(JSON.parse(readFileSync(planFile, 'utf8')));
  try { assertHelperHashes(plan, import.meta.dirname); console.log(JSON.stringify(await command(plan, mode, file))); } catch (error) {
    if (error.verifiedApiExit) console.log(JSON.stringify({ stopped: true, verifiedApiExited: true, receiptPersisted: false, needsSafeRecovery: true, ...error.verifiedApiExit }));
    console.error(error.message); process.exitCode = 1;
  }
}
