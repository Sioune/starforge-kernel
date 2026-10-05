import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { loadConfig, store, setDesired, sameProcess, delay, probe, ownedProcesses, netstatListenerPids } from './service-supervisor.mjs';

test('native TCP table matches exact IPv4/IPv6 listener ports and rejects malformed ownership',()=>{
  const rows=' TCP 127.0.0.1:8788 0.0.0.0:0 LISTENING 12\n TCP [::]:8788 [::]:0 LISTENING 13\n TCP 127.0.0.1:18788 0.0.0.0:0 LISTENING 14\n TCP 127.0.0.1:8788 127.0.0.1:55111 ESTABLISHED 12\n UDP 0.0.0.0:8788 *:* 15';
  assert.deepEqual(netstatListenerPids(rows,8788),[12,13]);
  assert.throws(()=>netstatListenerPids('TCP wrong row',8788));
  assert.throws(()=>netstatListenerPids('TCP 127.0.0.1:8788 0.0.0.0:0 LISTENING unknown',8788));
});

test('process identity requires PID + birth + complete command (no PID reuse)', () => {
  const a = { pid: 10, birth: '100', command: 'node server owner=1' };
  assert.ok(sameProcess(a, { ...a }));
  assert.ok(!sameProcess({ ...a, birth: '101' }, a));
  assert.ok(!sameProcess({ ...a, command: 'node other' }, a));
  assert.ok(!sameProcess(null, a));
});

async function until(fn, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { try { const result = await fn(); if (result) return result; } catch {} await delay(250); }
  throw new Error('Timed out waiting for service lifecycle');
}
async function fixture(t, behavior = '') {
  const directory = mkdtempSync(join(tmpdir(), 'starforge-host-test-'));
  const portServer = createServer();
  await new Promise(r => portServer.listen(0, '127.0.0.1', r));
  const port = portServer.address().port;
  await new Promise(r => portServer.close(r));
  const path = join(directory, 'config.json');
  writeFileSync(path, JSON.stringify({ stateDir: directory, cwd: import.meta.dirname, node: process.execPath,
    powershell: process.env.KERNEL_POWERSHELL_PATH || 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    args: [resolve(import.meta.dirname, 'fixtures/service-test-host.mjs'), String(port), behavior], port,
    healthUrl: `http://127.0.0.1:${port}/health`, intervalMs: 200, startupSettleMs: 100, healthTimeoutMs: 500, stableMs: 1000, minBackoffMs: 500, maxBackoffMs: 4000 }));
  const c = loadConfig(path), s = store(c), supervisors = [];
  const launch = (entry = resolve(import.meta.dirname, 'service-supervisor.mjs')) => {
    const child = spawn(process.execPath, [entry, path], { windowsHide: true, stdio: 'ignore' });
    supervisors.push(child); return child;
  };
  const health = async () => { const r = await fetch(c.healthUrl, { signal: AbortSignal.timeout(500) }); return await r.json(); };
  t.after(async () => {
    await setDesired(s, 'stopped');
    for (const p of supervisors) if (p.exitCode === null) { try { p.kill(); } catch {} }
    const snapshot = await probe(c, [], true);
    for (const p of ownedProcesses(snapshot, c)) { try { process.kill(p.pid); } catch {} }
    s.db.close();
    await delay(300);
    rmSync(directory, { recursive: true, force: true });
  });
  return { c, s, launch, health, path, directory };
}
const windows = { skip: process.platform !== 'win32', timeout: 90000 };

test('production junction path executes supervisor CLI rather than silently exiting', windows, async t => {
  const f = await fixture(t);
  const link = join(f.directory, 'current');
  symlinkSync(import.meta.dirname, link, 'junction');
  await setDesired(f.s, 'running'); f.launch(join(link, 'service-supervisor.mjs'));
  await until(f.health);
  await until(() => f.s.get('child')?.pid);
});

test('maintenance defaults stopped and start/stop intent persists', windows, async t => {
  const f = await fixture(t);
  assert.equal(f.s.get('desired').mode, 'stopped');
  const p = f.launch();
  await until(() => p.exitCode !== null);
  assert.equal(f.s.get('child'), null);
  await setDesired(f.s, 'running'); f.launch();
  await until(f.health);
  await setDesired(f.s, 'stopped');
  await until(async () => (await probe(f.c, [], true)).listeners.length === 0);
  const retry = f.launch();
  await until(() => retry.exitCode !== null);
  assert.equal((await probe(f.c, [], true)).listeners.length, 0);
});

test('unexpected API kill recovers one new host, logs real exit code', windows, async t => {
  const f = await fixture(t); await setDesired(f.s, 'running'); f.launch();
  const original = await until(f.health); process.kill(original.pid);
  const recovered = await until(async () => { const h = await f.health(); return h.pid !== original.pid && h; });
  assert.notEqual(recovered.pid, original.pid);
  const snapshot = await probe(f.c, [], true);
  assert.equal(ownedProcesses(snapshot, f.c).length, 1);
  assert.match(readFileSync(join(f.directory, 'supervisor.jsonl'), 'utf8'), /child_exit_receipt/);
});

test('killed supervisor is replaced; original detached API is adopted not duplicated', windows, async t => {
  const f = await fixture(t); await setDesired(f.s, 'running'); const p = f.launch();
  const original = await until(f.health);
  process.kill(p.pid);
  await until(() => p.exitCode !== null);
  f.launch();
  await until(() => f.s.get('supervisor')?.pid !== p.pid && f.s.get('supervisor')?.pid);
  await until(() => f.s.get('child')?.pid === original.pid);
  assert.equal((await f.health()).pid, original.pid);
  assert.equal(ownedProcesses(await probe(f.c, [], true), f.c).length, 1);
});

test('two simultaneous watchdog entries contend for single lease and host', windows, async t => {
  const f = await fixture(t); await setDesired(f.s, 'running'); const a = f.launch(), b = f.launch();
  await until(f.health);
  await until(() => a.exitCode !== null || b.exitCode !== null);
  assert.equal(ownedProcesses(await probe(f.c, [], true), f.c).length, 1);
});

test('foreign port is never killed or overlapped and recovers when released', windows, async t => {
  const f = await fixture(t);
  const blocker = createServer();
  await new Promise(r => blocker.listen(f.c.port, '127.0.0.1', r));
  t.after(() => { if (blocker.listening) blocker.close(); });
  await setDesired(f.s, 'running'); f.launch();
  await until(() => readFileSync(join(f.directory, 'supervisor.jsonl'), 'utf8').includes('foreign_listener_blocked'));
  assert.equal(ownedProcesses(await probe(f.c, [], true), f.c).length, 0);
  assert.ok(blocker.listening);
  await new Promise(r => blocker.close(r));
  await until(f.health);
});

test('live unhealthy API is retained; no duplicate start for health timeout', windows, async t => {
  const f = await fixture(t, 'unhealthy'); await setDesired(f.s, 'running'); f.launch();
  const original = await until(f.health);
  await until(() => readFileSync(join(f.directory, 'supervisor.jsonl'), 'utf8').includes('health_degraded'));
  await delay(2000);
  assert.equal((await f.health()).pid, original.pid);
  assert.equal(ownedProcesses(await probe(f.c, [], true), f.c).length, 1);
});

test('crash loop is bounded by increasing backoff, remains recoverable', windows, async t => {
  const f = await fixture(t, 'exit'); await setDesired(f.s, 'running'); f.launch();
  const entries = () => readFileSync(join(f.directory, 'supervisor.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(x => x.event === 'host_spawned');
  await until(() => entries().length >= 3, 45000);
  const times = entries().map(x => Date.parse(x.at));
  assert.ok(times[1] - times[0] >= 500);
  assert.ok(times[2] - times[1] >= 1000);
  assert.ok(entries().length < 10);
});

test('missing child receipt is recovered by OS ownership marker', windows, async t => {
  const f = await fixture(t); await setDesired(f.s, 'running'); const p = f.launch();
  const original = await until(f.health); process.kill(p.pid);
  await until(() => p.exitCode !== null);
  f.s.set('child', null); f.launch();
  await until(() => f.s.get('child')?.pid === original.pid);
  assert.equal((await f.health()).pid, original.pid);
});
