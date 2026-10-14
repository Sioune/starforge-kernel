import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateBindings, disabledEnvironment, parkedOwner, dormantVideo, assertTwoIdle, recoveryAction, verifySnapshot,
  expiredUnownedText, taskPackageActive, releaseHelperNames, assertHelperHashes, digest, disableEnvironmentFiles, restoreEnvironmentFiles, withFinalStopFence, provenSupervisorStop, confirmIdleExecution, dormantShotPipeline, leaseOwnerAlive, environmentChangePending } from './performance-release-guard.mjs';
const revision = 'a'.repeat(40), baseRevision = 'b'.repeat(40);
const plan = () => ({ schema: 1, revision, baseRevision, candidate: 'C:/Starforge/releases/performance-recovery-candidate', previous: 'C:/Starforge/releases/old-release',
  current: 'C:/Starforge/current', backup: `C:/Starforge/shared/backups/performance-recovery-${revision}`, rollback: `C:/Starforge/current-before-performance-recovery-${revision}`,
  env: 'C:/Starforge/shared/production.env', config: 'C:/Starforge/shared/service-supervisor.json', configSha256: 'c'.repeat(64),
  database: 'C:/Starforge/shared/data/kernel.sqlite', tasks: 'C:/Starforge/shared/data/assets/jimeng-browser/tasks', node: 'C:/Program Files/nodejs/node.exe',
  origin: 'http://127.0.0.1:8788', taskName: 'StarforgeKernelProduction', helperHashes: Object.fromEntries(releaseHelperNames.map(name => [name, 'e'.repeat(64)])), sourceFingerprint: { algorithm: 'sha256', revision, digest: 'd'.repeat(64), files: 500 } });
test('release bindings reject another checkout, current path, shared data, backup reuse identity or commit', () => {
  validateBindings(plan());
  for (const patch of [{ candidate: 'C:/Starforge/shared/data' }, { current: 'C:/Starforge/current/../shared' },
    { backup: 'C:/Starforge/shared/backups/old' }, { rollback: 'C:/Starforge/releases/old-release' }, { revision: 'a'.repeat(7) },
    { candidate: 'C:/Starforge/releases/old-release' }, { config: 'C:/Users/user/config.json' }, { origin: 'https://external.invalid' }]) assert.throws(() => validateBindings({ ...plan(), ...patch }));
});
test('maintenance changes exactly three flags and preserves UTF-8 secret bytes, BOM and line endings', () => {
  for (const newline of ['\n', '\r\n']) {
    const text = '\uFEFFKERNEL_BACKGROUND_AUTOMATION_ENABLED=1' + newline + 'SECRET=\"秘密 $literal `literal\"' + newline
      + 'KERNEL_DISTRIBUTION_AUTOMATION_ENABLED=0' + newline + 'KERNEL_JIMENG_AUTO_TAKEOVER=1' + newline;
    const original = Buffer.from(text), result = disabledEnvironment(original);
    assert(result.bytes.equals(Buffer.from(text.replace('BACKGROUND_AUTOMATION_ENABLED=1', 'BACKGROUND_AUTOMATION_ENABLED=0').replace('JIMENG_AUTO_TAKEOVER=1', 'JIMENG_AUTO_TAKEOVER=0'))));
    assert.equal(result.originalFlags.KERNEL_BACKGROUND_AUTOMATION_ENABLED, true); assert.equal(result.originalFlags.KERNEL_DISTRIBUTION_AUTOMATION_ENABLED, false);
    assert(Buffer.from(text).equals(original), 'Original bytes remain a restore source');
  }
  assert.throws(() => disabledEnvironment(Buffer.from('KERNEL_BACKGROUND_AUTOMATION_ENABLED=1\n')));
  assert.throws(() => disabledEnvironment(Buffer.from([0xff, 0xfe])));
});
const owner = { pipelineId: 'pipe_original', runId: 'run_original', shotNodeId: 'shot_original' };
const parent = { id: owner.pipelineId, run_id: owner.runId, status: 'attention', active_job_id: null };
const child = { id: owner.shotNodeId, parent_pipeline_id: owner.pipelineId, run_id: owner.runId, scope_shot_id: 'shot_target', status: 'attention', active_job_id: null };
const job = { id: 'job_original', status: 'running', capability: 'video', target_type: 'shot', target_id: 'shot_target', remote_task_id: 'job_original', cost_micros: 0, output_json: null };
const task = { id: job.id, jobId: job.id, state: 'awaiting_browser', automation: { checkpoint: 'prompt_filled' } };
test('a never paid dormant browser request needs exact parked parent, run and shot ownership', () => {
  assert(dormantVideo(job, task, { adapter: 'jimeng-browser' }, owner, parent, child));
  for (const patch of [{ submissionAttempt: {} }, { submittedAt: '2026-01-01' }, { boundRecord: {} }, { resultPath: 'paid.mp4' },
    { automation: { lease: { expiresAt: '9999-01-01' } } }, { automation: { lease: { expiresAt: 'invalid' } } },
    ...['submitted', 'conversation_renamed', 'result_watch_installed', 'result_detected', 'result_collected'].map(checkpoint => ({ automation: { checkpoint } })), { state: 'filling' }]) {
    assert.equal(dormantVideo(job, { ...task, ...patch }, { adapter: 'jimeng-browser' }, owner, parent, child), false);
  }
  assert.equal(dormantVideo({ ...job, cost_micros: 1 }, task, { adapter: 'jimeng-browser' }, owner, parent, child), false);
  assert.equal(parkedOwner(job, owner, { ...parent, status: 'running' }, child), false);
  assert.equal(parkedOwner(job, owner, parent, { ...child, active_job_id: job.id }), false);
  assert.equal(parkedOwner(job, owner, { ...parent, run_id: 'new-run' }, child), false);
  assert.equal(parkedOwner(job, owner, parent, { ...child, scope_shot_id: 'other' }), false);
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'starforge-release-guard-'));
  return { directory, cleanup: () => { const local = relative(resolve(tmpdir()), resolve(directory)); assert.match(local, /^starforge-release-guard-[^/\\]+$/u); rmSync(directory, { recursive: true, force: true }); } };
}
test('all standalone non-terminal, unknown and mislinked task packages block maintenance', () => {
  assert.equal(taskPackageActive(task, null, false), true);
  assert.equal(taskPackageActive(task, job, true), false);
  assert.equal(taskPackageActive({ ...task, jobId: 'other' }, { ...job, id: 'other' }, true), true);
  assert.equal(taskPackageActive({ ...task, automation: { checkpoint: 'submitted' } }, job, true), true);
  assert.equal(taskPackageActive({ ...task, state: 'completed', automation: { lease: {} } }, job, false), true);
});
const historicalChild = () => ({ id: 'child_old', parent_pipeline_id: 'parent_old', episode_id: 'episode_old', run_id: 'run_old',
  scope_shot_id: 'shot_old', status: 'running', stage: 'generate-videos', active_job_id: null, updated_at: '2026-10-01T02:00:00Z' });
const historicalParent = () => ({ id: 'parent_old', episode_id: 'episode_old', run_id: 'run_old', status: 'completed', stage: 'completed', active_job_id: null,
  started_at: '2026-10-01T00:00:00Z', finished_at: '2026-10-01T03:00:00Z', updated_at: '2026-10-01T03:00:00Z' });
const noShotExecution = () => ({ jobs: [], leases: [], browserOwners: [], taskPackages: [] });
test('historical child metadata needs exact parent and episode identity plus nonexecuting completed, cancelled, paused or upload-wait proof', () => {
  const c = historicalChild(), p = historicalParent(), e = noShotExecution();
  assert.equal(dormantShotPipeline(c, p, undefined, e), 'parent_completed_same_run_no_execution');
  for (const patch of [{ status: 'cancelled', stage: 'director-review' }, { status: 'paused', stage: 'generate-videos', finished_at: null },
    { status: 'waiting-upload', stage: 'await-upscale', finished_at: null }]) assert(dormantShotPipeline(c, { ...p, ...patch }, undefined, e));
  const later = { ...p, run_id: 'new_run', started_at: '2026-10-02T00:00:00Z', finished_at: '2026-10-03T00:00:00Z', updated_at: '2026-10-03T00:00:00Z' };
  assert.equal(dormantShotPipeline(c, later, undefined, e), 'superseded_run_before_terminal_parent_no_execution');
  for (const patch of [{ status: 'running' }, { status: 'attention' }, { id: 'other' }, { episode_id: 'other' }, { active_job_id: 'active' },
    { status: 'waiting-upload', stage: 'unknown' }, { status: 'completed', stage: 'generate-videos' }, { finished_at: null }]) assert.equal(dormantShotPipeline(c, { ...p, ...patch }, undefined, e), false);
  assert.equal(dormantShotPipeline(c, null, undefined, e), false);
  assert.equal(dormantShotPipeline({ ...c, updated_at: 'invalid' }, p, undefined, e), false);
  assert.equal(dormantShotPipeline({ ...c, run_id: 'unknown_newer', updated_at: '2026-10-02T12:00:00Z' }, later, undefined, e), false);
});
test('active job references require a terminal exactly owned job; unknown, running and paid in-flight evidence never becomes dormant', () => {
  const c = { ...historicalChild(), status: 'cancelled', active_job_id: 'job_old' }, p = historicalParent(), e = noShotExecution();
  const j = { id: 'job_old', status: 'succeeded', target_type: 'shot', target_id: c.scope_shot_id, input_json: '{}' };
  assert(dormantShotPipeline(c, p, j, e));
  assert.equal(dormantShotPipeline(c, p, undefined, e), false);
  for (const patch of [{ id: 'other' }, { status: 'running' }, { status: 'queued' }, { status: 'unknown' }, { target_id: 'other' },
    { input_json: JSON.stringify({ options: { pipelineOwner: { pipelineId: p.id, runId: 'other', shotNodeId: c.id } } }) }]) assert.equal(dormantShotPipeline(c, p, { ...j, ...patch }, e), false);
  for (const category of Object.keys(e)) assert.equal(dormantShotPipeline(historicalChild(), p, undefined, { ...e, [category]: [{ id: 'real-in-flight' }] }), false);
  assert.equal(dormantShotPipeline(historicalChild(), p, undefined, {}), false);
});
test('historical metadata cannot clear actual global work and only a zero execution feed confirms its dormant qualification', async () => {
  const reason = dormantShotPipeline(historicalChild(), historicalParent(), undefined, noShotExecution()); assert(reason);
  const state = { idle: true, blocks: { jobs: [], leases: [], taskPackages: [], browserOwners: [], pipelines: [], shotPipelines: [] },
    dormantShotPipelines: [{ id: 'child_old', reason, executionFeedConfirmed: false }] };
  const busy = { ...state, idle: false, blocks: { ...state.blocks, jobs: Array.from({ length: 5 }, (_, id) => ({ id })), leases: [{ id: 'one' }, { id: 'two' }], pipelines: [{ id: 'current' }] } };
  const blocked = await confirmIdleExecution(busy, () => { throw new Error('Already busy must not request feed'); });
  assert.equal(blocked.idle, false); assert.equal(blocked.blocks.jobs.length, 5); assert.equal(blocked.blocks.leases.length, 2); assert.equal(blocked.blocks.pipelines.length, 1);
  assert.equal(blocked.dormantShotPipelines[0].executionFeedConfirmed, false);
  const active = await confirmIdleExecution(state, async () => ({ ok: true, json: async () => ({ ok: true, lanes: [{ id: 'video', active: 1 }] }) }));
  assert.equal(active.idle, false); assert.equal(active.dormantShotPipelines[0].executionFeedConfirmed, false);
  const confirmed = await confirmIdleExecution(state, async () => ({ ok: true, json: async () => ({ ok: true, lanes: [{ id: 'video', active: 0 }] }) }));
  assert.equal(confirmed.idle, true); assert.equal(confirmed.dormantShotPipelines[0].executionFeedConfirmed, true);
  assert.equal(state.dormantShotPipelines[0].executionFeedConfirmed, false);
});
test('only expired original queued text with zero execution attempts and every null execution field is dormant', () => {
  const now = Date.now(), row = { status: 'queued', attempt: 0, queue_deadline_at: now - 20000, deadline_at: now - 10000,
    owner_id: null, process_id: null, process_token: null, lease_id: null, started_at: null, heartbeat_at: null, execution_deadline_at: null, adapter_settled_at: null };
  assert(expiredUnownedText(row, now));
  for (const patch of [{ attempt: 1 }, { status: 'running' }, { deadline_at: now + 10000 }, { queue_deadline_at: NaN }, { owner_id: '' },
    { process_id: 0 }, { process_token: '' }, { lease_id: 'live' }, { started_at: now - 10 }, { heartbeat_at: now }, { execution_deadline_at: now - 10 }, { adapter_settled_at: now }]) assert.equal(expiredUnownedText({ ...row, ...patch }, now), false);
  const missing = { ...row }; delete missing.heartbeat_at; assert.equal(expiredUnownedText(missing, now), false);
});
test('unknown, negative, zero or missing lease process identity blocks idle and cannot authorize lease removal', () => {
  const absent = () => { const error = new Error('isolated absent PID'); error.code = 'ESRCH'; throw error; };
  for (const pid of [-1, 0, null, undefined, '42', NaN, 1.5]) {
    assert.equal(leaseOwnerAlive(pid, () => { throw new Error('Invalid PID must not reach OS probe'); }), true);
    const before = { fingerprints: {}, tasks: {}, leases: { original: { pid, hash: 'lease' } }, integrity: 'ok' };
    assert.throws(() => verifySnapshot(before, { ...before, leases: {} }), /valid original positive lease PID/);
  }
  assert.equal(leaseOwnerAlive(42, absent), false); assert.equal(leaseOwnerAlive(42, () => {}), true);
  assert.equal(leaseOwnerAlive(42, () => { const error = new Error('isolated denied proof'); error.code = 'EPERM'; throw error; }), true);
});
test('copied helpers are byte-identical to the candidate and replacement is rejected', () => {
  const f = fixture(); try {
    for (const name of releaseHelperNames) writeFileSync(join(f.directory, name), name);
    const bound = { helperHashes: Object.fromEntries(releaseHelperNames.map(name => [name, digest(Buffer.from(name))])) };
    assertHelperHashes(bound, f.directory); writeFileSync(join(f.directory, 'final-api-stop.ps1'), 'replaced');
    assert.throws(() => assertHelperHashes(bound, f.directory), /helper changed/);
  } finally { f.cleanup(); }
});
test('a partial environment write and an exception before returning still restore original bytes', () => {
  const f = fixture(); try {
    const env = join(f.directory, 'live.env'), backups = join(f.directory, 'backup'); mkdirSync(backups);
    const original = Buffer.from('\uFEFFKERNEL_BACKGROUND_AUTOMATION_ENABLED=1\r\nKERNEL_DISTRIBUTION_AUTOMATION_ENABLED=1\r\nKERNEL_JIMENG_AUTO_TAKEOVER=1\r\nSECRET=保留原字节\r\n');
    writeFileSync(env, original);
    assert.throws(() => disableEnvironmentFiles(env, backups, (path, bytes, options) => {
      if (path === env) { writeFileSync(path, bytes.subarray(0, 13)); throw new Error('simulated interrupted final write'); }
      writeFileSync(path, bytes, options);
    }), /interrupted/);
    assert(!readFileSync(env).equals(original)); restoreEnvironmentFiles(env, backups); assert(readFileSync(env).equals(original));
    writeFileSync(join(backups, 'production.env'), 'corrupted'); assert.throws(() => restoreEnvironmentFiles(env, backups), /backup changed/);
  } finally { f.cleanup(); }
});
test('a restored first attempt cannot overwrite external environment changes after a second prewrite rejection', () => {
  const f = fixture(); try {
    const env = join(f.directory, 'live.env'), backups = join(f.directory, 'backup'); mkdirSync(backups);
    const original = Buffer.from('KERNEL_BACKGROUND_AUTOMATION_ENABLED=1\r\nKERNEL_DISTRIBUTION_AUTOMATION_ENABLED=0\r\nKERNEL_JIMENG_AUTO_TAKEOVER=0\r\nUSER_SETTING=original\r\n');
    writeFileSync(env, original); disableEnvironmentFiles(env, backups); assert(environmentChangePending(backups));
    restoreEnvironmentFiles(env, backups); assert(!environmentChangePending(backups)); assert(readFileSync(env).equals(original));
    const external = Buffer.from(original.toString('utf8').replace('USER_SETTING=original', 'USER_SETTING=new-user-value'));
    writeFileSync(env, external);
    assert.throws(() => disableEnvironmentFiles(env, backups), /Original environment changed/);
    assert(!environmentChangePending(backups)); assert(readFileSync(env).equals(external));
    assert.equal(restoreEnvironmentFiles(env, backups).reason, 'no_pending_change'); assert(readFileSync(env).equals(external));
  } finally { f.cleanup(); }
});
test('an active intent also refuses unknown external bytes while an interrupted owned restore can recover its known prefix', () => {
  const f = fixture(); try {
    const env = join(f.directory, 'live.env'), backups = join(f.directory, 'backup'); mkdirSync(backups);
    const original = Buffer.from('KERNEL_BACKGROUND_AUTOMATION_ENABLED=1\nKERNEL_DISTRIBUTION_AUTOMATION_ENABLED=1\nKERNEL_JIMENG_AUTO_TAKEOVER=1\nUSER_SETTING=original\n');
    writeFileSync(env, original); disableEnvironmentFiles(env, backups);
    const external = Buffer.from('external-unknown-configuration'); writeFileSync(env, external);
    assert.throws(() => restoreEnvironmentFiles(env, backups), /preserving external bytes/); assert(readFileSync(env).equals(external));
    const intentFile = join(backups, 'environment-change-intent.json'), intent = JSON.parse(readFileSync(intentFile, 'utf8'));
    writeFileSync(intentFile, JSON.stringify({ ...intent, status: 'restoring' })); writeFileSync(env, original.subarray(0, 70));
    restoreEnvironmentFiles(env, backups); assert(readFileSync(env).equals(original)); assert(!environmentChangePending(backups));
  } finally { f.cleanup(); }
});
test('final fence refuses work admitted before locking; after locking new job, lease and submission claims cannot commit', async () => {
  const f = fixture(), file = join(f.directory, 'kernel.sqlite'), owner = new DatabaseSync(file), competing = new DatabaseSync(file);
  owner.exec('PRAGMA journal_mode=WAL;CREATE TABLE work(id TEXT PRIMARY KEY,kind TEXT);'); competing.exec('PRAGMA busy_timeout=1');
  let stopped = 0, resumed = 0;
  try {
    competing.prepare('INSERT INTO work VALUES(?,?)').run('before', 'job');
    await assert.rejects(withFinalStopFence(file, { check: () => assert.equal(owner.prepare('SELECT COUNT(*) n FROM work').get().n, 0), stop: () => stopped++, exited: () => true, resume: () => resumed++ }));
    assert.equal(stopped, 0); assert.equal(resumed, 1); owner.exec("DELETE FROM work WHERE id='before'");
    await withFinalStopFence(file, { check: () => { for (const kind of ['job', 'lease', 'submission']) assert.throws(() => competing.prepare('INSERT INTO work VALUES(?,?)').run(kind, kind), /locked/); }, stop: () => stopped++, exited: () => true });
    assert.equal(stopped, 1); competing.prepare('INSERT INTO work VALUES(?,?)').run('after', 'job');
    assert.equal(owner.prepare('SELECT COUNT(*) n FROM work').get().n, 1);
  } finally { owner.close(); competing.close(); f.cleanup(); }
});
test('file-only claim race or exit timeout restores the API before releasing the final database fence', async () => {
  const f = fixture(), file = join(f.directory, 'kernel.sqlite'), connection = new DatabaseSync(file); connection.exec('CREATE TABLE claims(id TEXT)');
  const competing = new DatabaseSync(file); competing.exec('PRAGMA busy_timeout=1'); let killed = 0, resumed = false;
  try {
    const packageFile = join(f.directory, 'task.json'); writeFileSync(packageFile, 'original');
    await assert.rejects(withFinalStopFence(file, { prepare: () => writeFileSync(packageFile, 'new file-only lease'),
      check: () => assert.equal(readFileSync(packageFile, 'utf8'), 'original'), stop: () => killed++, exited: () => true,
      resume: () => { assert.throws(() => competing.exec('INSERT INTO claims VALUES(1)'), /locked/); resumed = true; } }));
    assert.equal(killed, 0); assert(resumed); competing.exec('INSERT INTO claims VALUES(2)');
    await assert.rejects(withFinalStopFence(file, { check: () => {}, stop: () => {}, exited: () => false, timeoutMs: 10,
      resume: () => { assert.throws(() => competing.exec('INSERT INTO claims VALUES(3)'), /locked/); } }), /exit/);
    competing.exec('INSERT INTO claims VALUES(4)');
  } finally { connection.close(); competing.close(); f.cleanup(); }
});
test('two distinct recent natural idle checks are required and last-minute activity vetoes maintenance', () => {
  const now = Date.now(), first = { idle: true, at: new Date(now - 3500).toISOString(), baseRevision, previous: plan().previous }, second = { ...first, at: new Date(now).toISOString() };
  assertTwoIdle(first, second, now);
  assert.throws(() => assertTwoIdle(first, first, now)); assert.throws(() => assertTwoIdle(first, { ...second, idle: false }, now));
  assert.throws(() => assertTwoIdle(first, second, now + 6000)); assert.throws(() => assertTwoIdle(first, { ...second, baseRevision: revision }, now));
});
const idleState = () => ({ idle: true, at: new Date().toISOString(), blocks: { jobs: [], taskPackages: [], leases: [], browserOwners: [], pipelines: [], shotPipelines: [] } });
const feedResponse = lanes => ({ ok: true, json: async () => ({ ok: true, lanes }) });
test('confirmed durable work skips the execution feed and remains busy without changing source evidence', async () => {
  for (const category of Object.keys(idleState().blocks)) {
    const state = idleState(); state.idle = false; state.blocks[category] = [{ id: 'active' }]; const before = structuredClone(state);
    const result = await confirmIdleExecution(state, () => { throw new Error('Feed must not be requested'); });
    assert.equal(result.idle, false); assert.equal(result.laneEvidence.reason, 'durable_work_active'); assert.deepEqual(state, before);
    state.idle = true; assert.equal((await confirmIdleExecution(state, () => { throw new Error('Inconsistent state must not fetch'); })).idle, false);
  }
});
test('execution-feed timeout and transport or JSON failures are unconfirmed busy outcomes that keep waiting', async () => {
  for (const read of [async () => { throw new DOMException('isolated timeout', 'TimeoutError'); }, async () => { throw new Error('private failure text'); },
    async () => ({ ok: true, json: async () => { throw new SyntaxError('isolated malformed JSON'); } })]) {
    const result = await confirmIdleExecution(idleState(), read);
    assert.equal(result.idle, false); assert.equal(result.laneEvidence.confirmed, false); assert.equal(result.laneEvidence.reason, 'feed_read_failed');
    assert.equal(result.blocks.unconfirmedExecution.length, 1); assert(!JSON.stringify(result).includes('private failure text'));
  }
});
test('HTTP failures, unsuccessful payloads and missing or empty lane evidence cannot prove natural idle', async () => {
  for (const read of [async () => ({ ok: false }), async () => null,
    ...[null, {}, { ok: false, lanes: [{ id: 'lane', active: 0 }] }, { ok: true }, { ok: true, lanes: [] }].map(body => async () => ({ ok: true, json: async () => body }))]) {
    const result = await confirmIdleExecution(idleState(), read); assert.equal(result.idle, false); assert.equal(result.laneEvidence.confirmed, false);
    assert.equal(result.blocks.unconfirmedExecution.length, 1);
  }
});
test('negative, missing and nonnumeric execution active counts refuse idle even when other lanes are zero', async () => {
  for (const active of [-1, -0.1, NaN, Infinity, -Infinity, null, undefined, '0', false]) {
    const result = await confirmIdleExecution(idleState(), async () => feedResponse([{ id: 'text', active: 0 }, { id: 'video', active }]));
    assert.equal(result.idle, false); assert.equal(result.laneEvidence.reason, 'feed_active_count_invalid');
  }
  assert.equal((await confirmIdleExecution(idleState(), async () => feedResponse([null]))).idle, false);
});
test('only finite nonnegative zero execution counts confirm idle; positive counts remain confirmed busy', async () => {
  const clear = await confirmIdleExecution(idleState(), async () => feedResponse([{ id: 'text', active: 0 }, { id: 'video', active: 0 }]));
  assert.equal(clear.idle, true); assert.equal(clear.laneEvidence.confirmed, true); assert.deepEqual(clear.blocks.executingLanes, []);
  for (const active of [1, 0.5, 100]) {
    const busy = await confirmIdleExecution(idleState(), async () => feedResponse([{ id: 'text', active: 0 }, { id: 'video', active }]));
    assert.equal(busy.idle, false); assert.equal(busy.laneEvidence.confirmed, true); assert.deepEqual(busy.blocks.executingLanes, [{ id: 'video', active }]);
  }
});
test('failure recovery never stops a newly busy host before maintenance, and rolls the pointer back only after switching', () => {
  assert.deepEqual(recoveryAction({ environmentChanged: true, maintenanceStarted: false, switched: false }), { restoreEnvironment: true, stopVerifiedHost: false, restorePreviousPointer: false, startPreviousHost: false });
  assert.deepEqual(recoveryAction({ environmentChanged: true, maintenanceStarted: true, switched: true }), { restoreEnvironment: true, stopVerifiedHost: true, restorePreviousPointer: true, startPreviousHost: true });
});
test('an absent API never proves stopped unless a prior native exit matches the unchanged stopped supervisor revision and release', () => {
  const desired = { mode: 'stopped', revision: 3 }, receipt = { stopped: true, revision, desiredRevision: 3, observedRelease: plan().previous.toLowerCase().replaceAll('/', '\\') };
  const original = structuredClone(desired);
  assert(provenSupervisorStop(desired, [receipt], revision, plan().previous));
  for (const changed of [{ mode: 'running', revision: 3 }, { mode: 'stopped', revision: 4 }, { mode: 'stopped', revision: null }]) assert.equal(provenSupervisorStop(changed, [receipt], revision, plan().previous), false);
  for (const changed of [{ ...receipt, stopped: false }, { ...receipt, desiredRevision: 2 }, { ...receipt, revision: baseRevision }, { ...receipt, observedRelease: plan().candidate }, null]) assert.equal(provenSupervisorStop(desired, [changed], revision, plan().previous), false);
  assert.equal(provenSupervisorStop(desired, [], revision, plan().previous), false); assert.deepEqual(desired, original);
});
test('production verification preserves every original job, run, selection and package byte', () => {
  const before = { fingerprints: { jobs: { count: 2, hash: 'job/payment/paused/queued-original' }, assets: { count: 1, hash: 'selected' }, episode_pipelines: { count: 1, hash: 'original-run' } }, tasks: { 'job_original.json': 'original bytes' }, leases: {}, integrity: 'ok' };
  assert(verifySnapshot(before, structuredClone(before)));
  for (const table of ['jobs', 'assets', 'episode_pipelines']) { const after = structuredClone(before); after.fingerprints[table].hash = 'changed'; assert.throws(() => verifySnapshot(before, after)); }
  const changed = structuredClone(before); changed.tasks['job_original.json'] = 'changed'; assert.throws(() => verifySnapshot(before, changed));
});
