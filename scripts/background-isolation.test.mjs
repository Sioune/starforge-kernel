import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { installBackgroundIsolation, compareBackgroundBusiness } from './background-isolation.mjs';
import { compareStartupBusiness } from './verify-production-startup-shadow.mjs';
import { waitForFinalAuditPermission, observeReplayUntilDone, captureNaturallyIdleSnapshot } from './background-replay-protocol.mjs';

if (process.argv.includes('--protocol-fixture-child')) {
  let started = false;
  const server = createServer((_request, response) => {
    setTimeout(() => { response.end('ok'); }, 20);
    if (!started) {
      started = true;
      void (async () => {
        await waitForFinalAuditPermission(process);
        // A real synchronous audit deliberately exceeds the test health limit.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
        const observed = new Promise(done => process.once('message', done));
        process.send({ done: true, finalAuditAcknowledged: true, passed: false, changedTables: ['jobs'] });
        assert.equal((await observed).type, 'replay-observed');
        await new Promise(done => server.close(done)); process.disconnect();
      })().catch(error => { console.error(error); process.exitCode = 1; server.close(); process.disconnect(); });
    }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  process.send({ ready: true, port: server.address().port });
} else if (process.argv.includes('--fixture-child')) {
  const directory = process.argv[process.argv.indexOf('--fixture-child') + 1], outside = join(directory, '..', 'outside');
  const boundary = installBackgroundIsolation(directory);
  const refused = fn => assert.throws(fn, error => error.code === 'BACKGROUND_ISOLATION');
  const file = join(outside, 'original.txt');
  refused(() => fs.writeFileSync(file, 'changed'));
  refused(() => fs.renameSync(file, join(directory, 'stolen.txt')));
  refused(() => fs.copyFileSync(join(directory, 'local.txt'), file));
  refused(() => fs.writeFileSync(join(directory, 'redirect', 'original.txt'), 'changed'));
  refused(() => fs.writeFileSync(join(directory, 'dangling', 'new.txt'), 'changed'));
  refused(() => fs.mkdirSync(join(directory, 'dangling', 'new-directory'), { recursive: true }));
  await assert.rejects(async () => fsp.writeFile(file, 'changed'), error => error.code === 'BACKGROUND_ISOLATION');
  const readHandle = await fsp.open(file, 'r');
  await assert.rejects(async () => readHandle.appendFile('changed'), error => error.code === 'BACKGROUND_ISOLATION'); await readHandle.close();
  const descriptor = fs.openSync(file, 'r'); refused(() => fs.writeSync(descriptor, 'changed')); fs.closeSync(descriptor);
  fs.writeFileSync(join(directory, 'permitted.txt'), 'private');
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  const sqlite = await import('node:sqlite');
  const { createRequire } = await import('node:module');
  assert.equal(createRequire(import.meta.url)('node:sqlite').DatabaseSync, sqlite.DatabaseSync);
  assert.equal(process.getBuiltinModule('node:sqlite').DatabaseSync, sqlite.DatabaseSync);
  refused(() => new sqlite.DatabaseSync(join(outside, 'outside.sqlite')));
  refused(() => new sqlite.DatabaseSync('file:' + join(outside, 'outside.sqlite')));
  refused(() => new sqlite.DatabaseSync(':memory:', { allowExtension: true }));
  const db = new sqlite.DatabaseSync(':memory:'); db.exec('CREATE TABLE fixture(id INTEGER)');
  assert.equal(db.prepare('SELECT * FROM pragma_temp_store').get().temp_store, 2);
  refused(() => db.exec('ATTACH DATABASE \'outside.sqlite\' AS foreign_db'));
  refused(() => db.exec('VACUUM/**/INTO \'outside.sqlite\''));
  refused(() => db.exec('PRAGMA temp_store_directory=\'outside\''));
  refused(() => db.exec('PRAGMA temp_store=FILE'));
  refused(() => db.loadExtension('outside-native-extension'));
  refused(() => db.enableLoadExtension(true));
  refused(() => db.prepare('SELECT load_extension(?)'));
  refused(() => sqlite.backup(db, join(outside, 'export.sqlite')));
  await sqlite.backup(db, join(directory, 'permitted.sqlite')); db.close();
  refused(() => fetch('http://127.0.0.1:1/no-network'));
  const http = await import('node:http'), net = await import('node:net');
  refused(() => http.request('http://127.0.0.1:1/'));
  refused(() => net.createConnection({ port: 1 }));
  const cp = await import('node:child_process'); refused(() => cp.spawn(process.execPath, ['--version']));
  const workers = await import('node:worker_threads'); refused(() => new workers.Worker('process.exit()', { eval: true }));
  refused(() => process.kill(process.pid, 'SIGTERM')); process.kill(process.pid, 0);
  process.send?.({ passed: true, counts: boundary.counts }); process.disconnect?.();
} else {
  test('natural idle admission waits for real quiet and retries a captured race before accepting a separately rechecked snapshot', async () => {
    let clock = 0, observations = 0, captures = 0; const order = [], discarded = [];
    const result = await captureNaturallyIdleSnapshot({ budgetMs: 100, pollMs: 10, now: () => clock,
      wait: async ms => { clock += ms; order.push('wait'); },
      readLive: () => { order.push('live'); return { idle: ++observations > 1 }; },
      capture: () => { order.push('backup'); return { id: ++captures, valid: true }; },
      readCaptured: snapshot => { order.push('copy-check'); return { idle: snapshot.id === 2 }; },
      discard: snapshot => { order.push('discard'); discarded.push(snapshot.id); } });
    assert.equal(result.admitted, true); assert.equal(result.observations, 3); assert.equal(result.attempts, 2);
    assert.equal(result.rejectedCaptures, 1); assert.deepEqual(discarded, [1]); assert.equal(result.captured.id, 2);
    assert.deepEqual(order, ['live', 'wait', 'live', 'backup', 'copy-check', 'discard', 'wait', 'live', 'backup', 'copy-check']);
  });
  test('idle admission is bounded and cannot capture an unknown or continuously active source', async () => {
    for (const value of [{ idle: false }, {}, null]) {
      let clock = 0, captures = 0;
      const result = await captureNaturallyIdleSnapshot({ budgetMs: 25, pollMs: 10, now: () => clock, wait: async ms => { clock += ms; },
        readLive: () => value, capture: () => captures++, readCaptured: () => { throw Error('must not verify an absent capture'); },
        discard: () => { throw Error('must not delete an absent capture'); } });
      assert.equal(result.admitted, false); assert.equal(result.elapsedMs, 25); assert.equal(result.observations, 3); assert.equal(captures, 0);
    }
  });
  test('a mixed task copy or an expired capture is discarded, never admitted or silently replayed', async () => {
    let clock = 0, copies = 0, checks = 0, discarded = 0;
    const result = await captureNaturallyIdleSnapshot({ budgetMs: 20, pollMs: 10, now: () => clock, wait: async ms => { clock += ms; },
      readLive: () => ({ idle: true }), capture: () => { copies++; return { valid: false }; },
      readCaptured: () => { checks++; return { idle: true }; }, discard: () => { discarded++; } });
    assert.equal(result.admitted, false); assert.equal(copies, 2); assert.equal(discarded, 2); assert.equal(checks, 0);
    clock = 0; discarded = 0;
    const expired = await captureNaturallyIdleSnapshot({ budgetMs: 10, now: () => clock, readLive: () => ({ idle: true }),
      capture: () => { clock = 11; return { valid: true }; }, readCaptured: () => { throw Error('expired capture must not qualify'); },
      discard: () => { discarded++; } });
    assert.equal(expired.admitted, false); assert.equal(discarded, 1);
    await assert.rejects(captureNaturallyIdleSnapshot({ budgetMs: 100, readLive: () => { throw Error('unknown source read'); } }), /unknown source read/);
  });
  test('a real private child drains its in-flight health read before a long final audit and returns complete negative row proof', async () => {
    const child = fork(import.meta.filename, ['--protocol-fixture-child'], { windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const state = { done: false, auditReady: false, auditAcknowledged: false, exitObserved: false };
    let ready, proof, inFlight = false, healthReads = 0, errors = '';
    const readyPromise = new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error('Private protocol fixture did not become ready')), 5000);
      ready = port => { clearTimeout(timer); done(port); };
      child.once('error', error => { clearTimeout(timer); fail(error); });
      child.once('exit', () => { clearTimeout(timer); fail(new Error('Private protocol fixture exited before readiness')); });
    });
    child.on('message', message => { if (message.ready) ready(message.port); if (message.type === 'replay-audit-ready') state.auditReady = true;
      if (message.done) { state.done = true; proof = message; } });
    child.stderr.on('data', bytes => { errors += bytes; });
    const exited = new Promise((done, fail) => { child.once('error', fail); child.once('exit', code => { state.exitObserved = true; done(code); }); });
    try {
      const port = await readyPromise;
      await observeReplayUntilDone({ state, deadline: Date.now() + 5000,
        acknowledgeAudit: () => { assert.equal(inFlight, false, 'The health response must be consumed before audit permission'); child.send({ type: 'replay-audit-observed' }); },
        readHealth: async () => { healthReads++; inFlight = true;
          try { await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })).text(); }
          finally { inFlight = false; } } });
      assert.equal(healthReads, 1, 'No request may be issued during the synchronous preservation audit');
      assert.equal(proof.passed, false); assert.deepEqual(proof.changedTables, ['jobs'], 'The audit handshake must not turn business changes into success');
      assert.equal(proof.finalAuditAcknowledged, true); child.send({ type: 'replay-observed' }); assert.equal(await exited, 0, errors);
    } finally { if (!state.exitObserved) { child.kill(); await exited; } }
  });
  test('tick health failures remain fatal even when an audit-ready message arrives during the failed request', async () => {
    const state = { done: false, auditReady: false, auditAcknowledged: false, exitObserved: false }; let acknowledgements = 0;
    await assert.rejects(observeReplayUntilDone({ state, deadline: Date.now() + 1000, acknowledgeAudit: () => acknowledgements++,
      readHealth: async () => { state.auditReady = true; throw new DOMException('private fixture', 'TimeoutError'); } }), { name: 'TimeoutError' });
    assert.equal(acknowledgements, 0);
  });
  test('the unchanged replay deadline and explicit audit permission reject missing proofs, exits, missing ACKs and disconnects', async () => {
    let clock = 0, healthReads = 0;
    const state = { done: false, auditReady: true, auditAcknowledged: false, exitObserved: false };
    await assert.rejects(observeReplayUntilDone({ state, deadline: 180000, now: () => clock, wait: async () => { clock += 60000; },
      acknowledgeAudit: () => {}, readHealth: async () => healthReads++ }), /Private replay did not finish/);
    assert.equal(clock, 180000); assert.equal(healthReads, 0);
    await assert.rejects(observeReplayUntilDone({ state: { done: true }, deadline: Date.now() + 1000 }), /not acknowledged/);
    await assert.rejects(observeReplayUntilDone({ state: { done: false, exitObserved: true }, deadline: Date.now() + 1000 }), /did not finish/);
    const channel = new EventEmitter(); channel.send = () => {};
    await assert.rejects(waitForFinalAuditPermission(channel, 5), /permission timed out/);
    assert.equal(channel.listenerCount('message'), 0); assert.equal(channel.listenerCount('disconnect'), 0);
    const disconnected = waitForFinalAuditPermission(channel); channel.emit('disconnect');
    await assert.rejects(disconnected, /parent disconnected/); assert.equal(channel.listenerCount('message'), 0);
  });
  test('private row proof preserves empty original tables, recycled owner rows, cache-named business and strict metadata boundaries', () => {
    const now = Date.now(), oldOwner = { process_id: 5001, process_token: 'original', registered_at: 1 };
    assert.equal(compareBackgroundBusiness({ provider_process_owners: [] }, {}, 5001, now).allBusinessRowsUnchanged, false);
    assert.equal(compareBackgroundBusiness({ provider_process_owners: [oldOwner] }, { provider_process_owners: [{ ...oldOwner, process_token: 'changed', registered_at: now }] }, 5001, now).allBusinessRowsUnchanged, false);
    assert.equal(compareBackgroundBusiness({ provider_process_owners: [oldOwner] }, { provider_process_owners: [oldOwner] }, 5001, now).allBusinessRowsUnchanged, true);
    assert.equal(compareBackgroundBusiness({ provider_process_owners: [] }, { provider_process_owners: [{ process_id: 5001, process_token: 'private', registered_at: now }] }, 5001, now).allBusinessRowsUnchanged, true);
    assert.equal(compareBackgroundBusiness({ provider_process_owners: [] }, { provider_process_owners: [{ process_id: 0, process_token: 'unknown', registered_at: now }] }, 0, now).allBusinessRowsUnchanged, false);
    assert.equal(compareBackgroundBusiness({ character_cache: [{ id: 1, selected: true }] }, { character_cache: [{ id: 1, selected: false }] }, 5001, now).allBusinessRowsUnchanged, false);
    assert.equal(compareBackgroundBusiness({}, { scheduling_input_revision: [{ id: 1, version: 0 }] }, 5001, now).allBusinessRowsUnchanged, true);
    assert.equal(compareBackgroundBusiness({}, { scheduling_input_revision: [{ id: 1, version: 1 }] }, 5001, now).allBusinessRowsUnchanged, false);
    assert.equal(compareBackgroundBusiness({}, { unknown_new_business: [] }, 5001, now).allBusinessRowsUnchanged, false);
  });
  for (const [phase, compare] of [['startup', compareStartupBusiness], ['background', compareBackgroundBusiness]]) {
    test(`${phase} records only the new empty manual-reference exclusion schema and preserves every existing row/table`, () => {
      const now = Date.now(), name = 'shot_asset_ref_exclusions';
      const row = { shot_id: 'shot-original', item_id: 'item-original', kind: 'character', item_type: 'identity-face',
        entity_code: 'entity-original', entity_name: 'original', created_at: '2026-10-18T00:00:00.000Z' };
      const before = { jobs: [{ id: 'job-original', status: 'succeeded' }] };
      const added = compare(before, { ...before, [name]: [] }, 5001, now);
      assert.equal(added.allBusinessRowsUnchanged, true);
      assert.deepEqual(added.changedTables, []);
      assert.deepEqual(added.allowances, [{ table: name, rows: 0, reason: 'known-empty-schema-migration' }]);
      for (const [original, after, changed] of [
        [before, { ...before, [name]: [row] }, name],
        [{ ...before, [name]: [row] }, { ...before, [name]: [] }, name],
        [{ ...before, [name]: [] }, { ...before, [name]: [row] }, name],
        [{ ...before, [name]: [] }, before, name],
        [before, { ...before, unknown_new_business: [] }, 'unknown_new_business'],
        [before, { [name]: [] }, 'jobs'],
      ]) {
        const rejected = compare(original, after, 5001, now);
        assert.equal(rejected.allBusinessRowsUnchanged, false);
        assert(rejected.changedTables.includes(changed));
      }
      const unchanged = compare({ ...before, [name]: [row] }, { ...before, [name]: [{ ...row }] }, 5001, now);
      assert.equal(unchanged.allBusinessRowsUnchanged, true); assert.deepEqual(unchanged.allowances, []);
      const altered = compare({ ...before, [name]: [row] }, { ...before, [name]: [{ ...row, entity_name: 'changed' }] }, 5001, now);
      assert.equal(altered.allBusinessRowsUnchanged, false);
    });
  }
  for (const [phase, compare] of [['startup', compareStartupBusiness], ['background', compareBackgroundBusiness]]) {
    test(`${phase} records only the other known empty director-previs schema tables`, () => {
      const now = Date.now();
      const names = ['blind_audience_reviews', 'drama_director_modes', 'episode_causality_plans',
        'episode_previs_manuals', 'episode_series_briefs'];
      for (const name of names) {
        const before = { jobs: [{ id: 'job-original', status: 'succeeded' }] };
        const added = compare(before, { ...before, [name]: [] }, 5001, now);
        assert.equal(added.allBusinessRowsUnchanged, true);
        assert.deepEqual(added.allowances, [{ table: name, rows: 0, reason: 'known-empty-schema-migration' }]);
        const populated = compare(before, { ...before, [name]: [{ id: 'row-original' }] }, 5001, now);
        assert.equal(populated.allBusinessRowsUnchanged, false);
        assert(populated.changedTables.includes(name));
        const removed = compare({ ...before, [name]: [] }, before, 5001, now);
        assert.equal(removed.allBusinessRowsUnchanged, false);
        assert(removed.changedTables.includes(name));
      }
    });
  }
  test('private background replay fences real filesystem, redirected paths, SQLite exports, sockets, processes and workers', async () => {
    const root = fs.realpathSync(tmpdir()), directory = fs.mkdtempSync(join(root, 'starforge-background-isolation-fixture-'));
    const data = join(directory, 'private'), outside = join(directory, 'outside'), redirect = join(data, 'redirect'), dangling = join(data, 'dangling');
    fs.mkdirSync(data); fs.mkdirSync(outside); fs.writeFileSync(join(data, 'local.txt'), 'private'); fs.writeFileSync(join(outside, 'original.txt'), 'original');
    fs.symlinkSync(outside, redirect, process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(join(outside, 'not-created'), dangling, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const child = fork(import.meta.filename, ['--fixture-child', data], { windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
      let result, errors = ''; child.on('message', value => { result = value; }); child.stderr.on('data', value => { errors += value; });
      const exit = await new Promise((ok, fail) => { child.once('error', fail); child.once('exit', ok); }); assert.equal(exit, 0, errors);
      assert.equal(result.passed, true); assert(result.counts.outsideWrites >= 9); assert.equal(result.counts.outsideDatabases, 11);
      assert.equal(result.counts.network, 3); assert.equal(result.counts.subprocesses, 1); assert.equal(result.counts.workers, 1); assert.equal(result.counts.destructiveSignals, 1);
      assert.equal(fs.readFileSync(join(outside, 'original.txt'), 'utf8'), 'original'); assert(!fs.existsSync(join(outside, 'outside.sqlite')) && !fs.existsSync(join(outside, 'export.sqlite')));
    } finally {
      // Remove only the verified fixture link, then its physically private root.
      assert.equal(fs.realpathSync(redirect), outside); fs.unlinkSync(redirect);
      assert.equal(fs.readlinkSync(dangling).replace(/^\\\\\?\\/u, ''), join(outside, 'not-created')); fs.unlinkSync(dangling);
      assert.match(relative(root, fs.realpathSync(directory)), /^starforge-background-isolation-fixture-[^/\\]+$/u);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}
