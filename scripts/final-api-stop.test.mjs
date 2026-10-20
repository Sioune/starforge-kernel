import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { probe, sameProcess, store, setDesired } from './service-supervisor.mjs';
import { openApiStopHandle, withFinalStopFence, withSupervisorStopFence, captureFencedBaseline, verifyFencedBaseline, snapshot, verifySnapshot } from './performance-release-guard.mjs';

const powershell = join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
const helper = join(import.meta.dirname, 'final-api-stop.ps1');
const execute = promisify(execFile);
const delay = ms => new Promise(done => setTimeout(done, ms));
const counter = file => readFileSync(file).length;
async function increased(file, previous, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (counter(file) <= previous) { assert(Date.now() < deadline, 'Fixture heartbeat did not resume'); await delay(30); }
}
async function fixture() {
  // The accepted supervisor uses Windows PowerShell's stdout encoding. Keep
  // this fixture command ASCII so its exact observed command survives that
  // existing transport; production's C:/Starforge command is likewise ASCII.
  const fixtureRoot = join(process.env.PUBLIC || 'C:/Users/Public', 'Documents');
  assert.match(fixtureRoot, /^[\x20-\x7e]+$/u);
  const directory = mkdtempSync(join(fixtureRoot, 'starforge-native-stop-'));
  const apiFile = join(directory, 'api.mjs'), peerFile = join(directory, 'browser-peer.mjs');
  const apiCounter = join(directory, 'api.counter'), peerCounter = join(directory, 'browser.counter');
  writeFileSync(apiCounter, ''); writeFileSync(peerCounter, '');
  writeFileSync(peerFile, `import { appendFileSync } from 'node:fs'; setInterval(() => appendFileSync(process.argv[2], 'x'), 20);`);
  writeFileSync(apiFile, `import { createServer } from 'node:http';import { spawn } from 'node:child_process';import { appendFileSync } from 'node:fs';
const peer=spawn(process.execPath,[process.argv[2],process.argv[4],'--starforge-fixture-browser'],{windowsHide:true,detached:true,stdio:'ignore'});peer.unref();
setInterval(()=>appendFileSync(process.argv[3],'x'),20);const server=createServer((req,res)=>res.end('{}'));
server.listen(0,'127.0.0.1',()=>process.stdout.write(JSON.stringify({port:server.address().port,peer:peer.pid})+'\\n'));`);
  const child = spawn(process.execPath, [apiFile, peerFile, apiCounter, peerCounter, '--starforge-fixture-api'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = await new Promise((resolve, reject) => {
    let line = ''; const timer = setTimeout(() => reject(new Error('Fixture startup timeout')), 10000);
    child.stdout.on('data', data => { line += data; if (line.includes('\n')) { clearTimeout(timer); resolve(JSON.parse(line.split('\n')[0])); } });
    child.once('error', reject);
  });
  const config = { powershell, port: ready.port, marker: '--starforge-fixture-api', stateDir: join(directory, 'control'), probeTimeoutMs: 20000 };
  const initial = await probe(config, [child.pid, ready.peer]);
  const owner = { ...initial.processes.find(row => row.pid === child.pid), port: ready.port };
  const peer = initial.processes.find(row => row.pid === ready.peer);
  assert(owner.command.includes(apiFile)); assert(peer.command.includes(peerFile)); assert.deepEqual(initial.listeners, [owner.pid]);
  await increased(apiCounter, 0); await increased(peerCounter, 0);
  const handles = [];
  return { directory, child, config, owner, peer, apiCounter, peerCounter,
    async handle(options = {}, hold = 5000, receipt) { const handle = await openApiStopHandle(powershell, helper, { ...owner, ...options }, hold, receipt); handles.push(handle); return handle; },
    async cleanup() {
      for (const handle of handles) await handle.resume();
      // Only exact fixture identities are terminated. No tree or production PID.
      const current = await probe(config, [owner.pid, peer.pid]);
      for (const identity of [owner, peer]) if (sameProcess(current.processes.find(row => row.pid === identity.pid), identity)) process.kill(identity.pid);
      if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
      const local = relative(resolve(fixtureRoot), resolve(directory)); assert.match(local, /^starforge-native-stop-[^/\\]+$/u);
      await delay(100); rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('Windows native API handle identity, bounded freeze and failure recovery use only self-owned fixtures', { skip: process.platform !== 'win32', timeout: 180000 }, async t => {
  const f = await fixture();
  try {
    await t.test('real supervisor CIM birth binds native ticks; wrong birth, command or listener refuses any freeze', async () => {
      for (const changed of [{ birth: (BigInt(f.owner.birth) + 10n).toString() }, { commandHash: 'f'.repeat(64) }, { port: f.owner.port === 65535 ? 65534 : f.owner.port + 1 }]) {
        const before = counter(f.apiCounter); await assert.rejects(f.handle(changed)); await increased(f.apiCounter, before);
      }
      const handle = await f.handle(); await handle.resume(); assert(handle.released()); assert(!handle.exited());
    });
    await t.test('freezing API leaves the browser peer running and explicit resume restores API', async () => {
      const handle = await f.handle(); await handle.freeze();
      const api = counter(f.apiCounter), peer = counter(f.peerCounter); await delay(150);
      assert.equal(counter(f.apiCounter), api); assert(counter(f.peerCounter) > peer);
      await handle.resume(); await increased(f.apiCounter, api); assert(!handle.exited());
    });
    await t.test('unfrozen snapshot preparation may exceed fifteen seconds before the bounded first command', async () => {
      const source = readFileSync(helper, 'utf8');
      assert.match(source, /\$command=Command 60000\r?\n\s*if\(\$command -eq 'FREEZE'\)/u);
      assert.match(source, /\[int\]\$MaxHoldMs=5000/u);
      const handle = await f.handle(), api = counter(f.apiCounter), peer = counter(f.peerCounter);
      await delay(16000);
      assert(counter(f.apiCounter) > api, 'API must keep running throughout pre-freeze preparation');
      assert(counter(f.peerCounter) > peer, 'Browser peer must keep running throughout preparation');
      assert(!handle.released()); assert(!handle.exited());
      await handle.freeze();
      const frozenApi = counter(f.apiCounter), runningPeer = counter(f.peerCounter); await delay(150);
      assert.equal(counter(f.apiCounter), frozenApi); assert(counter(f.peerCounter) > runningPeer);
      await handle.resume(); await increased(f.apiCounter, frozenApi);
      assert(handle.released()); assert(!handle.exited());
    });
    await t.test('parent stdin EOF restores a frozen API without touching its browser peer', async () => {
      const handle = await f.handle(); await handle.freeze(); const before = counter(f.apiCounter); handle.closeInput();
      await increased(f.apiCounter, before); await handle.resume(); assert(handle.released());
    });
    await t.test('freeze deadline expiry restores API and late termination is rejected', async () => {
      const handle = await f.handle({}, 200); await handle.freeze(); const before = counter(f.apiCounter);
      await delay(350); await increased(f.apiCounter, before); await assert.rejects(handle.terminate()); await handle.resume(); assert(handle.released());
    });
    await t.test('file-only claim after idle is detected while frozen, resumes API before either database lock is released', async () => {
      const database = join(f.directory, 'main.sqlite'), data = new DatabaseSync(database); data.exec('CREATE TABLE claims(id TEXT)');
      const competing = new DatabaseSync(database); competing.exec('PRAGMA busy_timeout=1');
      const control = store(f.config); await setDesired(control, 'running');
      const otherControl = new DatabaseSync(join(f.config.stateDir, 'control.sqlite')); otherControl.exec('PRAGMA busy_timeout=1');
      const task = join(f.directory, 'task.json'); writeFileSync(task, 'before');
      const handle = await f.handle(); let killed = false, resumed = false;
      try {
        await assert.rejects(withSupervisorStopFence(control, commit => withFinalStopFence(database, {
          prepare: async () => { await handle.freeze(); writeFileSync(task, 'new file-only browser lease'); },
          check: () => assert.equal(readFileSync(task, 'utf8'), 'before'),
          stop: async () => { killed = true; await handle.terminate(); commit(); }, exited: () => handle.exited(),
          resume: async () => { await handle.resume(); resumed = true; assert.throws(() => competing.exec("INSERT INTO claims VALUES('during')"), /locked/);
            assert.throws(() => otherControl.exec("UPDATE state SET value='{}' WHERE key='child'"), /locked/); },
        })));
        assert(!killed && resumed); assert.equal(control.get('desired').mode, 'running');
        const before = counter(f.apiCounter); await increased(f.apiCounter, before);
        competing.exec("INSERT INTO claims VALUES('after')");
      } finally { data.close(); competing.close(); control.db.close(); otherControl.close(); }
    });
    await t.test('slow final IPC cannot leave stopped desired mode that later kills an automatically resumed API', async () => {
      const database = join(f.directory, 'deadline.sqlite'), data = new DatabaseSync(database); data.exec('CREATE TABLE claims(id TEXT)');
      const control = store(f.config); await setDesired(control, 'running'); const handle = await f.handle({}, 200);
      try {
        await assert.rejects(withSupervisorStopFence(control, commit => withFinalStopFence(database, {
          prepare: () => handle.freeze(), check: () => {}, stop: async () => { await delay(350); await handle.terminate(); commit(); },
          exited: () => handle.exited(), resume: () => handle.resume(),
        })));
        assert.equal(control.get('desired').mode, 'running'); assert(!handle.exited());
        const before = counter(f.apiCounter); await increased(f.apiCounter, before);
      } finally { data.close(); control.db.close(); }
    });
    await t.test('full original capture happens while the API runs; dual writer fences and bounded native freeze preserve that latest baseline', async () => {
      const g = await fixture(), database = join(g.directory, 'frozen.sqlite'), data = new DatabaseSync(database), tasks = join(g.directory, 'tasks'); mkdirSync(tasks);
      data.exec("CREATE TABLE claims(id TEXT); CREATE TABLE original_choices(id TEXT,selected TEXT); INSERT INTO original_choices VALUES('original','before'); CREATE TABLE observations(id TEXT,n INTEGER); INSERT INTO observations VALUES('wait',1)");
      const plan = { database, tasks, backup: g.directory }, preflight = join(g.directory, 'preflight.json'); writeFileSync(preflight, JSON.stringify(snapshot(plan)), { flag: 'wx' });
      const original = readFileSync(preflight), old = JSON.parse(original); data.exec("UPDATE original_choices SET selected='latest-original-human-choice'; UPDATE observations SET n=2");
      const competing = new DatabaseSync(database); competing.exec('PRAGMA busy_timeout=1'); const control = store(g.config); await setDesired(control, 'running');
      const handle = await g.handle({}, 5000, preflight + '.api-exit.json'); let frozen;
      try {
        await withSupervisorStopFence(control, commit => withFinalStopFence(database, {
          prepare: async writer => {
            assert.throws(() => competing.exec("INSERT INTO claims VALUES('new execution')"), /locked/);
            frozen = captureFencedBaseline(plan, preflight, writer, { readIdle: () => ({ idle: data.prepare('SELECT COUNT(*) n FROM claims').get().n === 0 }) });
            const before = counter(g.apiCounter); await increased(g.apiCounter, before); await handle.freeze();
          }, check: writer => verifyFencedBaseline(plan, frozen, writer),
          stop: async () => { await handle.terminate(); commit(); }, exited: () => handle.exited(), resume: () => handle.resume(),
        }));
        assert(handle.exited()); assert(readFileSync(preflight).equals(original)); assert.notDeepEqual(frozen.value.fingerprints.original_choices, old.fingerprints.original_choices);
        assert.notDeepEqual(frozen.value.fingerprints.observations, old.fingerprints.observations); verifySnapshot(frozen.value, snapshot(plan));
        assert.equal(data.prepare('SELECT selected FROM original_choices').get().selected, 'latest-original-human-choice');
        const peer = counter(g.peerCounter); await increased(g.peerCounter, peer);
      } finally { data.close(); competing.close(); control.db.close(); await g.cleanup(); }
    });
    await t.test('confirmed same-handle termination writes exit receipt, commits supervisor stop and preserves browser process', async () => {
      const database = join(f.directory, 'stop.sqlite'), data = new DatabaseSync(database); data.exec('CREATE TABLE claims(id TEXT)');
      const control = store(f.config); await setDesired(control, 'running');
      const competitor = new DatabaseSync(join(f.config.stateDir, 'control.sqlite')); competitor.exec('PRAGMA busy_timeout=1');
      const receipt = join(f.directory, 'verified-exit.json'), handle = await f.handle({}, 5000, receipt);
      try {
        await withSupervisorStopFence(control, commit => withFinalStopFence(database, {
          prepare: () => handle.freeze(), check: () => assert.throws(() => competitor.exec("UPDATE state SET value='{}' WHERE key='child'"), /locked/),
          stop: async () => { await handle.terminate(); assert(handle.exited()); assert.equal(control.get('desired').mode, 'running'); commit(); },
          exited: () => handle.exited(), resume: () => handle.resume(),
        }));
        const proof = JSON.parse(readFileSync(receipt, 'utf8')); assert.equal(proof.exited, true); assert.equal(proof.pid, f.owner.pid); assert.equal(proof.birth, f.owner.birth);
        assert.equal(control.get('desired').mode, 'stopped');
        const before = counter(f.peerCounter); await increased(f.peerCounter, before);
        const remaining = await probe(f.config, [f.peer.pid]); assert(sameProcess(remaining.processes.find(row => row.pid === f.peer.pid), f.peer)); assert.deepEqual(remaining.listeners, []);
      } finally { data.close(); control.db.close(); competitor.close(); }
    });
    await t.test('control commit failure after actual exit preserves durable receipt and publisher enters full maintenance recovery', async () => {
      const separate = await fixture();
      const database = join(separate.directory, 'failed-control.sqlite'), data = new DatabaseSync(database); data.exec('CREATE TABLE claims(id TEXT)');
      const control = store(separate.config); await setDesired(control, 'running');
      const snapshot = join(separate.directory, 'failed-stop-snapshot.json'), receipt = snapshot + '.api-exit.json';
      const handle = await separate.handle({}, 5000, receipt);
      try {
        control.set = () => { throw new Error('simulated control commit failure'); };
        await assert.rejects(withSupervisorStopFence(control, commit => withFinalStopFence(database, {
          prepare: () => handle.freeze(), check: () => {}, stop: async () => { await handle.terminate(); commit(); },
          exited: () => handle.exited(), resume: () => handle.resume(),
        })), /control commit failure/);
        assert(handle.exited()); assert.equal(control.get('desired').mode, 'running');
        assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).exited, true);
        // Execute only the actual StopHost function with an isolated failing
        // Guard stub. The publisher entry point and production bindings never
        // run. This checks its finally recovery flag after real native exit.
        await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference='Stop';$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($env:SF_FIXTURE_PUBLISHER,[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'Publisher syntax invalid'}
$function=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'StopHost'},$false)
Invoke-Expression $function.Extent.Text
function Guard { throw 'simulated IPC failure after native exit' }
$script:maintenanceStarted=$false
try {StopHost $env:SF_FIXTURE_SNAPSHOT | Out-Null}catch{}
if(!$script:maintenanceStarted){throw 'Verified exit receipt did not trigger maintenance recovery'}
exit 0
`], { windowsHide: true, timeout: 10000, env: { ...process.env, SF_FIXTURE_PUBLISHER: join(import.meta.dirname, 'publish-performance-release.ps1'), SF_FIXTURE_SNAPSHOT: snapshot } });
        const peer = counter(separate.peerCounter); await increased(separate.peerCounter, peer);
      } finally { data.close(); control.db.close(); await separate.cleanup(); }
    });
    await t.test('actual exit followed by receipt write failure still marks maintenance and never claims restored running flags', async () => {
      const separate = await fixture();
      const database = join(separate.directory, 'failed-receipt.sqlite'), data = new DatabaseSync(database); data.exec('CREATE TABLE claims(id TEXT)');
      const control = store(separate.config); await setDesired(control, 'running');
      const receipt = join(separate.directory, 'nonexistent-receipt-directory', 'exit.json'), handle = await separate.handle({}, 5000, receipt);
      try {
        let failure;
        await assert.rejects(withSupervisorStopFence(control, commit => withFinalStopFence(database, {
          prepare: () => handle.freeze(), check: () => {}, stop: async () => { await handle.terminate(); commit(); },
          exited: () => handle.exited(), resume: () => handle.resume(),
        })), error => { failure = error; return true; });
        assert(handle.exited()); assert(!existsSync(receipt)); assert.equal(failure.verifiedApiExit.pid, separate.owner.pid);
        assert.equal(control.get('desired').mode, 'running');
        const fakeGuard = join(separate.directory, 'fixture-failing-guard.mjs'), planFile = join(separate.directory, 'plan.json');
        writeFileSync(planFile, '{}');
        const outcome = { stopped: true, verifiedApiExited: true, receiptPersisted: false, needsSafeRecovery: true, ...failure.verifiedApiExit };
        writeFileSync(fakeGuard, 'console.log(' + JSON.stringify(JSON.stringify(outcome)) + ');console.error("simulated receipt persistence failure");process.exitCode=1;');
        writeFileSync(join(separate.directory, 'original-flags.json'), JSON.stringify({ KERNEL_BACKGROUND_AUTOMATION_ENABLED: true, KERNEL_DISTRIBUTION_AUTOMATION_ENABLED: false, KERNEL_JIMENG_AUTO_TAKEOVER: false }));
        await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference='Stop';$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($env:SF_FIXTURE_PUBLISHER,[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'Publisher syntax invalid'}
foreach($name in @('FileSha256','Guard','OriginalRuntimeFlagsMatch')){
  $function=$ast.Find({param($syntaxNode) $syntaxNode -is [Management.Automation.Language.FunctionDefinitionAst] -and $syntaxNode.Name -eq $name},$false)
  Invoke-Expression $function.Extent.Text
}
$Plan=$env:SF_FIXTURE_PLAN;$planHash=FileSha256 $Plan
$guard=$env:SF_FIXTURE_GUARD;$node=$env:SF_FIXTURE_NODE
$binding=[pscustomobject]@{helperHashes=[pscustomobject]@{};backup=$env:SF_FIXTURE_BACKUP}
$script:maintenanceStarted=$false;$rejected=$false
try{Guard 'stop-verified-host' | Out-Null}catch{$rejected=$true}
if(!$rejected -or !$script:maintenanceStarted){throw 'Actual native exit was lost on receipt failure'}
$off=[pscustomobject]@{ok=$true;runtime=[pscustomobject]@{backgroundAutomationEnabled=$false;distributionAutomationEnabled=$false;jimengAutoTakeoverEnabled=$false}}
if(OriginalRuntimeFlagsMatch $off){throw 'An alive flags-off host must not claim original runtime restored'}
$off.runtime.backgroundAutomationEnabled=$true
if(!(OriginalRuntimeFlagsMatch $off)){throw 'Matching original runtime must be confirmed'}
exit 0
`], { windowsHide: true, timeout: 10000, env: { ...process.env, SF_FIXTURE_PUBLISHER: join(import.meta.dirname, 'publish-performance-release.ps1'),
          SF_FIXTURE_PLAN: planFile, SF_FIXTURE_GUARD: fakeGuard, SF_FIXTURE_NODE: process.execPath, SF_FIXTURE_BACKUP: separate.directory } });
        const peer = counter(separate.peerCounter); await increased(separate.peerCounter, peer);
      } finally { data.close(); control.db.close(); await separate.cleanup(); }
    });
  } finally { await f.cleanup(); }
});
