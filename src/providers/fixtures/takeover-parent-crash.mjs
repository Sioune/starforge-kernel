import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { powershellExecutable } from '../../system-tools.ts';
if (process.env.STARFORGE_TAKEOVER_TEST !== 'isolated' || !process.send) throw new Error('IPC test fixture only');
const [phase, jobId, apiUrl, port] = process.argv.slice(2);
const owner = await import('../takeover-owner.ts');
const { getJimengBrowserTask } = await import('../adapters/jimeng-browser.ts');
const { launchReservedJimengTakeover } = await import('../takeover-launch.ts');
const worker = { slot: 'A', cdpPort: Number(port), profileDir: 'crash-fixture-a' };
const task = getJimengBrowserTask(jobId);
const reserved = await owner.reserveJimengTakeover(task, worker);
if (!reserved.ok) throw new Error(reserved.detail);
const reservation = reserved.reservation;
async function crash(pids = []) {
  const identities = [];
  for (const pid of pids) {
    const probe = await owner.probeTakeoverProcess(pid);
    if (probe.state !== 'alive') throw new Error(`Fixture lost process ${pid}`);
    identities.push(probe.identity);
  }
  process.send({ phase, reservation, identities }, () => process.exit(77));
  await new Promise(() => {});
}
if (phase === 'reserved') await crash();
let child, output = '', reported = false;
await launchReservedJimengTakeover(reservation, {
  isCurrent: () => {
    const latest = getJimengBrowserTask(jobId);
    return Boolean(latest && latest.workerSlot === 'A' && owner.jimengTakeoverAction(latest));
  },
  spawn: () => {
    if (phase === 'survivor') {
      // An actual long-running process that survives its parent's exit. This
      // exercises ownership handoff, not PowerShell/Chrome process-tree isolation.
      child = spawn(process.execPath, ['-e', `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{if(!s.startsWith('STARFORGE_JIMENG_READY:'))process.exit(71);console.log(JSON.stringify({fixture:'tree',pid:process.pid}));setInterval(()=>{},1000);});`],
        { windowsHide: true, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      return child;
    }
    child = spawn(powershellExecutable('KERNEL_JIMENG_POWERSHELL'), ['-NoProfile', '-NonInteractive', '-File',
      fileURLToPath(new URL('../../../scripts/jimeng-takeover-owned.ps1', import.meta.url)),
      '-AttemptId', reservation.attemptId, '-TakeoverScript', fileURLToPath(new URL('./takeover/start-takeover.ps1', import.meta.url)),
      '-JobId', jobId, '-ControllerMode', 'DeepSeekCompatible', '-KernelApi', apiUrl,
      '-CdpPort', port, '-WorkerSlot', 'A', '-ProfileDir', worker.profileDir],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, STARFORGE_TEST_NODE: process.execPath, STARFORGE_TEST_WATCH_HOLD: '1' } });
    return child;
  },
  bind: async (reservation, pid) => {
    if (phase === 'spawned') await crash([pid]);
    const result = await owner.bindJimengTakeoverProcess(reservation, pid);
    if (phase === 'bound') { if (!result.ok) throw new Error(result.reason); await crash([pid]); }
    return result;
  },
  onOutput: (text, stderr) => {
    if (stderr) { process.stderr.write(text); return; }
    output += text + '\n';
    const line = output.split(/\r?\n/u).find(line => line.includes('"fixture":"tree"'));
    if (['ready', 'survivor'].includes(phase) && line && !reported) {
      reported = true; const tree = JSON.parse(line);
      const collectorLine = output.split(/\r?\n/u).find(line => line.includes('"fixture":"collect"'));
      const collectorPid = collectorLine ? JSON.parse(collectorLine).pid : undefined;
      void crash([...new Set([child.pid, collectorPid, tree.pid, tree.childPid].filter(Number.isSafeInteger))]);
    }
  },
  onError: error => { process.stderr.write(String(error)); },
});
