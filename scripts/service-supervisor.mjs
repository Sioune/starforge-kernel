import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, appendFileSync, existsSync, renameSync, openSync, closeSync, statSync, realpathSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';

const exec = promisify(execFile);
export const delay = ms => new Promise(r => setTimeout(r, ms));

export function loadConfig(path) {
  const c = JSON.parse(readFileSync(path, 'utf8'));
  for (const k of ['stateDir', 'cwd', 'node', 'powershell']) {
    if (!c[k] || !/^(?:[A-Za-z]:[\\/]|\/)/.test(c[k])) throw new Error(`Absolute ${k} required`);
  }
  if (!Array.isArray(c.args) || !c.args.length || !Number.isInteger(c.port)) throw new Error('args/port required');
  const url = new URL(c.healthUrl);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || Number(url.port) !== c.port) throw new Error('Local health URL must match port');
  c.marker = `--starforge-service-owner=${createHash('sha256').update(resolve(c.stateDir).toLowerCase()).digest('hex')}`;
  return c;
}

export function store(c) {
  mkdirSync(c.stateDir, { recursive: true });
  const db = new DatabaseSync(join(c.stateDir, 'control.sqlite'));
  db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare("INSERT OR IGNORE INTO state VALUES ('desired', ?)").run(JSON.stringify({ mode: 'stopped', revision: 0 }));
  return {
    db,
    get: k => { const row = db.prepare('SELECT value FROM state WHERE key=?').get(k); return row ? JSON.parse(row.value) : null; },
    set: (k, v) => db.prepare('INSERT INTO state VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, JSON.stringify(v)),
  };
}

// Only local OS metadata is inspected. Never read business DB, env secrets or task payloads.
export function netstatListenerPids(table, port) {
  const found=new Set();
  for(const line of table.split(/\r?\n/u)) {
    const fields=line.trim().split(/\s+/u);
    if(fields[0]!== 'TCP') continue;
    if(fields.length!==5 || !/:\d+$/u.test(fields[1]) || !/^\d+$/u.test(fields[4])) throw new Error('Unrecognized TCP ownership row');
    if(fields[3]==='LISTENING' && Number(fields[1].match(/:(\d+)$/u)[1])===port) found.add(Number(fields[4]));
  }
  return [...found];
}

export async function probe(c, pids = [], includeOwned = false) {
  const script = `
$ErrorActionPreference='Stop'
$wanted=@(($env:SF_PROBE_PIDS -split ',') | Where-Object { $_ } | ForEach-Object { [int]$_ })
$filters=@($wanted | ForEach-Object { 'ProcessId=' + $_ })
if ($env:SF_PROBE_OWNED -eq '1') { $filters += "(Name='node.exe' AND CommandLine LIKE '%$env:SF_PROBE_MARKER%')" }
$all=if ($filters.Count) { @(Get-CimInstance Win32_Process -Filter ($filters -join ' OR ')) } else { @() }
$rows=@($all | ForEach-Object { @{pid=[int]$_.ProcessId; birth=$_.CreationDate.ToUniversalTime().Ticks.ToString(); command=$_.CommandLine} })
@{processes=$rows} | ConvertTo-Json -Compress -Depth 4
`;
  // NetTCPIP's CIM provider can hang even while the kernel's TCP table is healthy.
  // Native netstat supplies listener PIDs; birth+complete-command proof stays CIM.
  const ownerScript = fileURLToPath(new URL('./tcp-listener-owners.ps1', import.meta.url));
  const [{ stdout }, { stdout: owners }] = await Promise.all([exec(c.powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: c.probeTimeoutMs ?? 30000, maxBuffer: 512000,
    env: { ...process.env, SF_PROBE_PIDS: pids.join(','), SF_PROBE_OWNED: includeOwned ? '1' : '0', SF_PROBE_MARKER: c.marker, SF_PROBE_PORT: String(c.port) },
  }), exec(c.powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ownerScript, '-Port', String(c.port)], { windowsHide: true, timeout: 10000, maxBuffer: 512000 })]);
  const listeners = JSON.parse(owners.replace(/^\uFEFF/, '').trim());
  if (!Array.isArray(listeners) || listeners.some(pid => !Number.isInteger(pid) || pid <= 0)) throw new Error('Unverifiable TCP listener owners');
  return {...JSON.parse(stdout.replace(/^\uFEFF/, '').trim()),listeners};
}

export const sameProcess = (row, identity) => !!row && !!identity && row.pid === identity.pid && row.birth === identity.birth && row.command === identity.command;
export const ownedProcesses = (snapshot, c) => snapshot.processes.filter(p => p.command?.includes(c.marker));

export async function claim(s, c) {
  const old = s.get('supervisor');
  const snapshot = await probe(c, [process.pid, ...(old ? [old.pid] : [])]);
  if (old && sameProcess(snapshot.processes.find(p => p.pid === old.pid), old)) return null;
  const own = snapshot.processes.find(p => p.pid === process.pid);
  if (!own) throw new Error('Cannot prove supervisor OS identity');
  const identity = { ...own, token: randomUUID() };
  s.db.exec('BEGIN IMMEDIATE');
  try {
    if (JSON.stringify(s.get('supervisor')) !== JSON.stringify(old)) { s.db.exec('ROLLBACK'); return null; }
    s.set('supervisor', identity);
    s.db.exec('COMMIT');
    return identity;
  } catch (e) { s.db.exec('ROLLBACK'); throw e; }
}

function logger(c) {
  const file = join(c.stateDir, 'supervisor.jsonl');
  return (event, detail = {}) => {
    // Bound the host log; business/receipt logs remain untouched.
    try {
      if (existsSync(file) && statSync(file).size > 5 * 1024 * 1024) renameSync(file, `${file}.previous`);
      appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), event, ...detail })}\n`);
    } catch (e) { process.stderr.write(`Supervisor log failure: ${e.message}\n`); }
  };
}

export async function setDesired(s, mode) {
  if (!['running', 'stopped'].includes(mode)) throw new Error('Invalid desired mode');
  s.db.exec('BEGIN IMMEDIATE');
  try {
    const prior = s.get('desired');
    const desired = { mode, revision: prior.revision + 1, at: new Date().toISOString() };
    s.set('desired', desired);
    s.db.exec('COMMIT');
    return desired;
  } catch (e) { s.db.exec('ROLLBACK'); throw e; }
}

export async function run(c) {
  const s = store(c);
  const log = logger(c);
  let owner;
  try { owner = await claim(s, c); } catch (e) { log('ownership_probe_failed', { error: e.message }); s.db.close(); throw e; }
  if (!owner) { s.db.close(); return; }
  log('supervisor_started', { pid: process.pid });
  let stopHost = false, known = null, childHandle = null, failureCount = 0, nextStart = 0, healthySince = 0, healthFailures = 0;
  const signal = () => { stopHost = true; };
  process.on('SIGTERM', signal); process.on('SIGINT', signal);
  const interval = c.intervalMs ?? 15000;
  try {
    while (!stopHost) {
      if (s.get('supervisor')?.token !== owner.token) break;
      const desired = s.get('desired');
      try {
        const snapshot = await probe(c, known ? [known.pid] : [], true);
        const owned = ownedProcesses(snapshot, c);
        if (owned.length > 1) { log('multiple_owned_hosts_blocked', { pids: owned.map(p => p.pid) }); await delay(interval); continue; }
        const live = owned[0] ?? null;
        if (known && !sameProcess(live, known)) {
          log('host_exited', { pid: known.pid, expected: desired.mode === 'stopped' });
          failureCount++;
          nextStart = Date.now() + Math.min(c.maxBackoffMs ?? 30000, (c.minBackoffMs ?? 1000) * 2 ** Math.min(failureCount - 1, 10));
          healthySince = 0;
        }
        if (live && !sameProcess(live, known)) log('host_adopted', { pid: live.pid });
        known = live;
        if (live) s.set('child', live);
        else s.set('child', null);
        if (desired.mode === 'stopped') {
          if (live) {
            // Fresh birth+command match before killing one verified host. Never taskkill /T;
            // Chrome sessions and durable provider executors are independently owned.
            const current = await probe(c, [live.pid]);
            if (sameProcess(current.processes.find(p => p.pid === live.pid), live)) {
              process.kill(live.pid);
              log('host_stopped', { pid: live.pid, reason: 'maintenance', revision: desired.revision });
            }
          }
          break;
        }
        if (!live && Date.now() >= nextStart) {
          if (snapshot.listeners.length) {
            log('foreign_listener_blocked', { port: c.port, pids: snapshot.listeners });
          } else if (s.get('desired').mode === 'running' && s.get('supervisor')?.token === owner.token) {
            const fdOut = openSync(join(c.stateDir, 'host.out.log'), 'a');
            const fdErr = openSync(join(c.stateDir, 'host.err.log'), 'a');
            try {
              childHandle = spawn(c.node, [...c.args, c.marker], { cwd: c.cwd, windowsHide: true, detached: true, stdio: ['ignore', fdOut, fdErr] });
              childHandle.on('error', e => log('spawn_failed', { error: e.message }));
              childHandle.on('exit', (code, signal) => log('child_exit_receipt', { code, signal }));
              log('host_spawned', { pid: childHandle.pid, attempt: failureCount + 1 });
              // Marker-based adoption also recovers a spawn interrupted before PID persistence.
              await delay(c.startupSettleMs ?? 1000);
              const started = await probe(c, childHandle.pid ? [childHandle.pid] : [], true);
              known = ownedProcesses(started, c)[0] ?? null;
              s.set('child', known);
              if (!known) { failureCount++; nextStart = Date.now() + Math.min(c.maxBackoffMs ?? 30000, (c.minBackoffMs ?? 1000) * 2 ** Math.min(failureCount - 1, 10)); }
            } finally { closeSync(fdOut); closeSync(fdErr); }
          }
        }
        if (known) {
          try {
            const response = await fetch(c.healthUrl, { signal: AbortSignal.timeout(c.healthTimeoutMs ?? 5000) });
            const body = await response.json();
            if (!response.ok || body.ok !== true) throw new Error(`HTTP ${response.status}: unhealthy`);
            if (healthFailures || !healthySince) log('health_ready', { pid: known.pid });
            healthFailures = 0; healthySince ||= Date.now();
            if (Date.now() - healthySince >= (c.stableMs ?? 60000)) failureCount = 0;
          } catch (e) {
            healthySince = 0; healthFailures++;
            if (healthFailures === 1 || healthFailures % 8 === 0) log('health_degraded', { pid: known.pid, failures: healthFailures, error: e.message, action: 'retain_live_host_no_duplicate_submission' });
            // HTTP timeout alone cannot prove a provider lease is dead. Never overlap an alive host.
          }
        }
        s.set('heartbeat', { at: new Date().toISOString(), pid: process.pid, hostPid: known?.pid ?? null, healthFailures });
      } catch (e) { log('monitor_failed', { error: e.message, action: 'retain_unproven_process' }); }
      await delay(interval);
    }
  } finally {
    if (s.get('supervisor')?.token === owner.token) s.set('supervisor', null);
    log('supervisor_stopped', { desired: s.get('desired').mode });
    s.db.close();
    childHandle?.unref();
    process.off('SIGTERM', signal); process.off('SIGINT', signal);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  const c = loadConfig(resolve(process.argv[2]));
  const action = process.argv[3] ?? 'run';
  if (action === 'run') await run(c);
  else {
    const s = store(c);
    try {
      if (action === 'start' || action === 'stop') console.log(JSON.stringify(await setDesired(s, action === 'start' ? 'running' : 'stopped')));
      else if (action === 'status') console.log(JSON.stringify({ desired: s.get('desired'), supervisor: s.get('supervisor'), child: s.get('child'), heartbeat: s.get('heartbeat') }));
      else throw new Error('Use run/start/stop/status');
    } finally { s.db.close(); }
  }
}
