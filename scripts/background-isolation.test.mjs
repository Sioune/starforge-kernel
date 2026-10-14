import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fork } from 'node:child_process';
import { installBackgroundIsolation, compareBackgroundBusiness } from './background-isolation.mjs';

if (process.argv.includes('--fixture-child')) {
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
